// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Request, type Response, type Router } from "express";

import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { socialWriteLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import type { FeatureFlagService } from "../../services/feature-flag-service.js";
import type { FederationWorker } from "../../services/federation-worker.js";
import { verifyRestPostProof } from "../../services/git-sync/federation-signing.js";
import { locationService } from "../../services/location.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { isCorporateOrAirgapTier } from "../../util/tier-presets.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  BOT_USER_AGENT_RE,
  broadcastPostDeleteTombstone,
  canAttachArtifactView,
  canViewPost,
  escapeHtml,
  extractArtifactDirectiveIds,
  isBlockedBetween,
  isMentionedInContent,
  isPostLanguageAllowed,
  parseNotebookPayload,
  requireSocialWriteScope,
  requireVerifiedEmailForSocialWrite,
  schedulePostCreatedAsyncTasks,
  schedulePostUpdatedActivityBroadcast,
  SOCIAL_POST_SCHEMA,
  type RawNotebookCell,
  type RawNotebookInput,
} from "./social-helpers.js";

const DISALLOWED_POST_VISIBILITIES = new Set(["direct", "followers", "private"]);
const ALLOWED_POST_VISIBILITIES = new Set(["public", "unlisted"]);

function validateOpenCommonsPostVisibility(
  body: Record<string, unknown>,
  res: Response,
): "public" | "unlisted" | undefined | false {
  const rawVisibility = body["visibility"];
  const rawReplyVisibility = body["reply_visibility"] ?? body["replyVisibility"];
  const rawDirectRecipients = body["directRecipients"] ?? body["direct_recipients"];

  if (
    rawDirectRecipients !== undefined &&
    rawDirectRecipients !== null &&
    (!Array.isArray(rawDirectRecipients) || rawDirectRecipients.length > 0)
  ) {
    res.status(400).json({
      error: "Direct, followers-only, and private posts are not supported; all posts must be public or unlisted.",
    });
    return false;
  }

  if (typeof rawReplyVisibility === "string") {
    const normalizedReplyVis = rawReplyVisibility.trim().toLowerCase();
    if (DISALLOWED_POST_VISIBILITIES.has(normalizedReplyVis)) {
      res.status(400).json({
        error: "Direct, followers-only, and private posts are not supported; all posts must be public or unlisted.",
      });
      return false;
    }
  }

  if (rawVisibility !== undefined) {
    if (typeof rawVisibility !== "string") {
      res.status(400).json({
        error: "Direct, followers-only, and private posts are not supported; all posts must be public or unlisted.",
      });
      return false;
    }
    const normalizedVisibility = rawVisibility.trim().toLowerCase();
    if (
      DISALLOWED_POST_VISIBILITIES.has(normalizedVisibility) ||
      !ALLOWED_POST_VISIBILITIES.has(normalizedVisibility)
    ) {
      res.status(400).json({
        error: "Direct, followers-only, and private posts are not supported; all posts must be public or unlisted.",
      });
      return false;
    }
    if (isPublicDbModeEnabled() && normalizedVisibility !== "public") {
      res.status(403).json({ error: "Only public posts are allowed in Public-Database Mode." });
      return false;
    }
    return normalizedVisibility as "public" | "unlisted";
  }

  return undefined;
}

export function createPostsCrudRouter(
  database: LibraryDatabase,
  worker?: FederationWorker,
  featureFlagService?: FeatureFlagService,
): Router {
  const router = createRouter();
  const requireVerifiedEmail = requireVerifiedEmailForSocialWrite(database);

  /**
   * POST /api/v1/social/posts
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/posts",
      summary: "Create a social post",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialWriteLimiter, requireVerifiedEmail, requireSocialWriteScope],
      body: {
        type: "object",
        properties: {
          content: { type: "string", nullable: true, description: "Markdown post content body." },
          artifact_view_id: { type: ["string", "number"] as const, nullable: true },
          artifactId: { type: ["string", "number"] as const, nullable: true },
          reply_to_id: { type: ["string", "number"] as const, nullable: true },
          quote_post_id: { type: ["string", "number"] as const, nullable: true },
          repost_of_id: { type: ["string", "number"] as const, nullable: true },
          client_signature: { type: "string" },
          key_id_string: { type: "string" },
          metadata: { type: "object", properties: {}, additionalProperties: true },
          reply_visibility: { type: "string" },
          visibility: {
            type: "string",
            description: "Post visibility scope (public or unlisted).",
          },
          poll: { type: "object", properties: {}, additionalProperties: true },
          content_warning: { type: "string" },
          notebook: { type: "object", properties: {}, additionalProperties: true },
          cells: { type: "array" },
          proof: { type: "object", properties: {}, additionalProperties: true },
          proof_payload: { type: "object", properties: {}, additionalProperties: true },
        },
      } as const,
      responses: {
        201: {
          description: "Post created",
          schema: {
            type: "object",
            properties: {
              post: { ...SOCIAL_POST_SCHEMA, nullable: true, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const authorId = req.user!.id;
      const safeBody = body ?? {};
      const {
        content: rawContent,
        artifact_view_id: raw_artifact_view_id,
        artifactId: rawArtifactId,
        reply_to_id: rawReplyToId,
        quote_post_id: rawQuotePostId,
        repost_of_id: rawRepostOfId,
        client_signature,
        key_id_string,
        metadata: rawMetadata,
        reply_visibility,
        poll: rawPoll,
        content_warning,
        notebook: topLevelNotebook,
        cells: topLevelCells,
        proof: rawProof,
        proof_payload: rawProofPayload,
      } = safeBody;

      const validatedVisibility = validateOpenCommonsPostVisibility(safeBody as Record<string, unknown>, res);
      if (validatedVisibility === false) {
        return;
      }

      const asId = (val: unknown): number | string | undefined =>
        typeof val === "string" || typeof val === "number" ? val : undefined;

      const reply_to_id = asId(rawReplyToId);
      const quote_post_id = asId(rawQuotePostId);
      const repost_of_id = asId(rawRepostOfId);
      const explicitArtifactId = asId(raw_artifact_view_id) ?? asId(rawArtifactId);
      const rawNotebookInput =
        (topLevelNotebook as RawNotebookInput | undefined) ||
        (Array.isArray(topLevelCells) ? { isNotebook: true, cells: topLevelCells as RawNotebookCell[] } : null) ||
        (typeof rawMetadata === "object" && rawMetadata !== null
          ? ((rawMetadata as Record<string, unknown>)["notebook"] as RawNotebookInput | undefined)
          : null);

      const { effectiveContent: content, notebookMeta } = parseNotebookPayload(
        rawContent,
        rawNotebookInput,
        explicitArtifactId,
      );

      const artifact_view_id = explicitArtifactId ?? notebookMeta?.artifactIds?.[0];
      const proof = rawProof && typeof rawProof === "object" ? (rawProof as Record<string, unknown>) : undefined;
      const proofPayload =
        rawProofPayload && typeof rawProofPayload === "object"
          ? (rawProofPayload as Record<string, unknown>)
          : undefined;
      const metadata: Record<string, unknown> = {
        ...(typeof rawMetadata === "object" && rawMetadata !== null ? (rawMetadata as Record<string, unknown>) : {}),
        ...(notebookMeta ? { notebook: notebookMeta } : {}),
        ...(content_warning ? { contentWarning: content_warning } : {}),
        ...(client_signature ? { clientSignature: client_signature, client_signature } : {}),
        ...(key_id_string ? { keyIdString: key_id_string, key_id_string } : {}),
        ...(proof ? { proof } : {}),
      };

      const pollInput =
        rawPoll && typeof rawPoll === "object"
          ? (rawPoll as {
              options?: unknown;
              expiresInSeconds?: number;
              expires_in?: number;
              multiple?: boolean;
            })
          : null;
      const pollOptions = Array.isArray(pollInput?.options)
        ? pollInput.options.map((o) => String(o).trim()).filter(Boolean)
        : [];

      if (!content && !repost_of_id && !artifact_view_id && !notebookMeta?.cells?.length && pollOptions.length < 2) {
        res.status(400).json({ error: "Content, artifact, poll, or repost target is required" });
        return;
      }

      let verifiedProofKeyId: number | undefined;
      let verifiedPayload: Record<string, unknown> | undefined;

      if (proof) {
        const ver = verifyRestPostProof(proof, content || "", authorId, database, proofPayload, {
          replyToId: reply_to_id,
          quotePostId: quote_post_id,
          artifactId: artifact_view_id,
        });
        if (!ver.valid) {
          res.status(400).json({ error: `Cryptographic proof verification failed: ${ver.error}` });
          return;
        }
        verifiedProofKeyId = ver.keyId;
        verifiedPayload = ver.payload;
      }

      const authorUser = database.getUserById(authorId);
      if (authorUser?.signing_policy_strict) {
        if (!client_signature && !verifiedProofKeyId) {
          res.status(400).json({
            error: "Strict signing policy enabled: all posts must carry a valid cryptographic signature or proof",
          });
          return;
        }
      }

      try {
        const customMetaArtifactIds = Array.isArray(metadata["artifactIds"])
          ? (metadata["artifactIds"] as (number | string)[])
          : [];
        const directiveArtifactIds = extractArtifactDirectiveIds(content);
        const candidateArtifactIds = Array.from(
          new Set(
            [
              ...(artifact_view_id !== undefined && artifact_view_id !== null ? [artifact_view_id] : []),
              ...(notebookMeta?.artifactIds ?? []),
              ...customMetaArtifactIds,
              ...directiveArtifactIds,
            ].map((id) => String(id)),
          ),
        );
        for (const aid of candidateArtifactIds) {
          if (!canAttachArtifactView(database, aid, authorId, req)) {
            res.status(403).json({ error: "Forbidden: Cannot attach another user's artifact view" });
            return;
          }
        }

        const candidatePost = {
          content,
          metadata,
          artifact_view_id,
          artifact_view: artifact_view_id ? database.getArtifactView(artifact_view_id) : undefined,
        };
        if (!isPostLanguageAllowed(candidatePost, featureFlagService, req.user)) {
          res.status(403).json({ error: "The language for this post is currently disabled by a feature flag" });
          return;
        }

        if (reply_to_id) {
          const parentPost = database.getPost(reply_to_id, authorId);
          if (!parentPost || !canViewPost(database, parentPost, req)) {
            res.status(404).json({ error: "Parent post not found" });
            return;
          }

          if (isBlockedBetween(database, parentPost.author_id, authorId)) {
            res.status(403).json({ error: "Cannot reply to this post due to a block relationship" });
            return;
          }

          const author = database.getUserById(authorId);

          if (parentPost.reply_visibility === "following") {
            if (parentPost.author_id !== authorId) {
              const isFollowedByAuthor = database.isFollowing(parentPost.author_id, authorId);
              if (!isFollowedByAuthor) {
                res.status(403).json({ error: "Only people the author follows can reply" });
                return;
              }
            }
          } else if (parentPost.reply_visibility === "mentioned") {
            if (parentPost.author_id !== authorId && author) {
              if (!isMentionedInContent(author.username, parentPost.content || "")) {
                res.status(403).json({ error: "Only accounts mentioned in the post can reply" });
                return;
              }
            }
          }
        }

        if (quote_post_id) {
          const quotedPost = database.getPost(quote_post_id, authorId);
          if (!quotedPost || !canViewPost(database, quotedPost, req)) {
            res.status(403).json({ error: "Cannot quote a private or restricted post" });
            return;
          }

          if (isBlockedBetween(database, quotedPost.author_id, authorId)) {
            res.status(403).json({ error: "Cannot quote this post due to a block relationship" });
            return;
          }
        }

        if (repost_of_id) {
          const repostedPost = database.getPost(repost_of_id, authorId);
          const canRepostTarget =
            Boolean(repostedPost) &&
            !(repostedPost!.visibility === "direct" && repostedPost!.author_id !== authorId) &&
            canViewPost(database, repostedPost!, req);
          if (!canRepostTarget) {
            res.status(403).json({ error: "Cannot repost a private or restricted post" });
            return;
          }
        }

        const created = database.createPost(
          authorId,
          content ?? null,
          artifact_view_id,
          reply_to_id,
          quote_post_id,
          repost_of_id,
          undefined,
          undefined,
          undefined,
          undefined,
          metadata ? JSON.stringify(metadata) : undefined,
          reply_visibility,
          undefined,
          undefined,
          undefined,
          validatedVisibility,
        );
        const { id } = created;
        database.social.propagatePostVisibilityToArtifacts(
          authorId,
          created.visibility ?? validatedVisibility,
          candidateArtifactIds,
        );
        if (pollOptions.length >= 2) {
          const expiresSec = Number(pollInput?.expiresInSeconds ?? pollInput?.expires_in ?? 86400);
          const expiresAt =
            Number.isFinite(expiresSec) && expiresSec > 0
              ? new Date(Date.now() + expiresSec * 1000).toISOString()
              : null;
          database.createPostPoll(id, pollOptions, expiresAt, Boolean(pollInput?.multiple));
        }
        if (content) {
          database.syncPostCitations(id, content);
        }

        if (proof && verifiedProofKeyId) {
          database.recordSignedPostEvidence({
            postId: String(id),
            rev: 1,
            payloadJson: JSON.stringify(verifiedPayload || { content, created_at: proof["created"] }),
            proofJson: JSON.stringify(proof),
            keyId: verifiedProofKeyId,
          });
        }

        const post = database.getPost(id, authorId);

        schedulePostCreatedAsyncTasks(database, worker, {
          postId: id,
          authorId,
          content,
          visibility: validatedVisibility,
          metadata,
          notebookMeta,
          replyToId: reply_to_id,
          artifactViewId: artifact_view_id,
          contentWarning: content_warning,
          clientSignature: client_signature,
          keyIdString: key_id_string,
          post,
        });

        send(201, { post });
      } catch (err) {
        logger.error("POST /posts error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to create post") });
      }
    },
  );

  /**
   * PUT /api/v1/social/posts/:id
   * PATCH /api/v1/social/posts/:id
   * Updates an existing post or long-form notebook tutorial.
   */
  const registerUpdatePostRoute = (method: "put" | "patch"): void => {
    registerTypedRoute(
      router,
      {
        method,
        mountPath: "/api/v1/social",
        path: "/posts/:id",
        summary: "Update an existing social post or notebook tutorial",
        tags: ["social"],
        security: AUTH_SECURITY,
        middleware: [requireAuth, socialWriteLimiter, requireVerifiedEmail],
        params: {
          type: "object",
          properties: {
            id: { type: "string", required: true },
          },
        } as const,
        body: {
          type: "object",
          properties: {
            content: { type: "string", nullable: true },
            artifact_view_id: { type: ["string", "number"] as const, nullable: true },
            artifactId: { type: ["string", "number"] as const, nullable: true },
            client_signature: { type: "string" },
            key_id_string: { type: "string" },
            metadata: { type: "object", properties: {}, additionalProperties: true },
            reply_visibility: { type: "string" },
            visibility: {
              type: "string",
              description: "Post visibility scope (public or unlisted).",
            },
            content_warning: { type: "string", nullable: true },
            notebook: { type: "object", properties: {}, additionalProperties: true },
            cells: { type: "array" },
            proof: { type: "object", properties: {}, additionalProperties: true },
            proof_payload: { type: "object", properties: {}, additionalProperties: true },
          },
        } as const,
        responses: {
          200: {
            description: "Updated post",
            schema: {
              type: "object",
              properties: {
                post: { ...SOCIAL_POST_SCHEMA, nullable: true, required: true },
              },
            } as const,
          },
        },
      },
      ({ req, params, body, res, send }) => {
        const postId = params.id;
        const userId = req.user!.id;

        try {
          const existingPost = database.getPost(postId, userId);
          if (!existingPost) {
            res.status(404).json({ error: "Post not found" });
            return;
          }

          if (existingPost.author_id !== userId && req.user!.role !== "admin") {
            res.status(403).json({ error: "You can only edit your own posts" });
            return;
          }

          const safeBody = body ?? {};
          const {
            content: rawContent,
            artifact_view_id: raw_artifact_view_id,
            artifactId: rawArtifactId,
            client_signature,
            key_id_string,
            metadata: rawMetadata,
            reply_visibility,
            content_warning,
            notebook: topLevelNotebook,
            cells: topLevelCells,
            proof,
            proof_payload,
          } = safeBody;

          const validatedVisibility = validateOpenCommonsPostVisibility(safeBody as Record<string, unknown>, res);
          if (validatedVisibility === false) {
            return;
          }

          const asNullableId = (val: unknown): number | string | null | undefined =>
            val === null ? null : typeof val === "string" || typeof val === "number" ? val : undefined;

          const explicitArtifactId =
            raw_artifact_view_id !== undefined
              ? asNullableId(raw_artifact_view_id)
              : rawArtifactId !== undefined
                ? asNullableId(rawArtifactId)
                : undefined;
          const rawNotebookInput =
            (topLevelNotebook as RawNotebookInput | undefined) ||
            (Array.isArray(topLevelCells) ? { isNotebook: true, cells: topLevelCells as RawNotebookCell[] } : null) ||
            (typeof rawMetadata === "object" && rawMetadata !== null
              ? ((rawMetadata as Record<string, unknown>)["notebook"] as RawNotebookInput | undefined)
              : null);

          const { effectiveContent: content, notebookMeta } = parseNotebookPayload(
            rawContent !== undefined ? rawContent : existingPost.content,
            rawNotebookInput,
            explicitArtifactId !== undefined
              ? (explicitArtifactId ?? undefined)
              : (existingPost.artifact_view_id ?? undefined),
          );

          const artifact_view_id: number | string | null | undefined =
            explicitArtifactId !== undefined
              ? explicitArtifactId
              : (notebookMeta?.artifactIds?.[0] ?? existingPost.artifact_view_id);

          const rawMetaArtifactIds =
            typeof rawMetadata === "object" &&
            rawMetadata !== null &&
            Array.isArray((rawMetadata as Record<string, unknown>)["artifactIds"])
              ? ((rawMetadata as Record<string, unknown>)["artifactIds"] as (number | string)[])
              : [];
          const directiveArtifactIds = extractArtifactDirectiveIds(content);
          const candidateArtifactIds = Array.from(
            new Set(
              [
                ...(artifact_view_id !== undefined && artifact_view_id !== null ? [artifact_view_id] : []),
                ...(notebookMeta?.artifactIds ?? []),
                ...rawMetaArtifactIds,
                ...directiveArtifactIds,
              ].map((id) => String(id)),
            ),
          );

          // Collect artifact IDs that were already attached to this post so they are exempt from cross-user checks
          const existingAttachedArtifactIds = new Set<string>();
          if (existingPost.artifact_view_id != null) {
            existingAttachedArtifactIds.add(String(existingPost.artifact_view_id));
          }
          let existingMetaObj: Record<string, unknown> = {};
          if (typeof existingPost.metadata === "string") {
            try {
              existingMetaObj = JSON.parse(existingPost.metadata) as Record<string, unknown>;
            } catch {
              // Fall back to empty metadata when stored post JSON is malformed
            }
          } else if (existingPost.metadata && typeof existingPost.metadata === "object") {
            existingMetaObj = existingPost.metadata as Record<string, unknown>;
          }
          const existingNotebookMeta = existingMetaObj["notebook"] as { artifactIds?: unknown[] } | undefined;
          if (Array.isArray(existingNotebookMeta?.artifactIds)) {
            for (const id of existingNotebookMeta.artifactIds) existingAttachedArtifactIds.add(String(id));
          }
          if (Array.isArray(existingMetaObj["artifactIds"])) {
            for (const id of existingMetaObj["artifactIds"]) existingAttachedArtifactIds.add(String(id));
          }

          for (const aid of candidateArtifactIds) {
            if (existingAttachedArtifactIds.has(String(aid))) {
              continue;
            }
            if (!canAttachArtifactView(database, aid, userId, req)) {
              res.status(403).json({ error: "Forbidden: Cannot attach another user's artifact view" });
              return;
            }
          }

          const existingMeta =
            typeof existingPost.metadata === "object" && existingPost.metadata !== null ? existingPost.metadata : {};

          const effectiveFinalContent = content ?? existingPost.content;
          const contentChanged =
            (content !== undefined && content !== existingPost.content) ||
            (artifact_view_id !== undefined && artifact_view_id !== existingPost.artifact_view_id);

          const authorUser = database.getUserById(existingPost.author_id);
          const isStrict = Boolean(authorUser?.signing_policy_strict);

          const effectiveContentWarning =
            content_warning !== undefined
              ? typeof content_warning === "string" && content_warning.trim()
                ? content_warning.trim()
                : null
              : (existingPost.content_warning ??
                (typeof existingMeta["contentWarning"] === "string" ? existingMeta["contentWarning"] : null));

          const mergedMetadata: Record<string, unknown> = {
            ...existingMeta,
            ...(typeof rawMetadata === "object" && rawMetadata !== null ? rawMetadata : {}),
            ...(notebookMeta ? { notebook: notebookMeta } : {}),
            ...(effectiveContentWarning ? { contentWarning: effectiveContentWarning } : {}),
            ...(client_signature ? { clientSignature: client_signature, client_signature } : {}),
            ...(key_id_string ? { keyIdString: key_id_string, key_id_string } : {}),
          };

          if (artifact_view_id === null) {
            delete mergedMetadata["artifactIds"];
          }

          if (proof) {
            const ver = verifyRestPostProof(
              proof,
              effectiveFinalContent || "",
              existingPost.author_id,
              database,
              proof_payload,
              {
                replyToId: existingPost.reply_to_id,
                quotePostId: existingPost.quote_post_id,
                artifactId: artifact_view_id ?? existingPost.artifact_view_id,
              },
            );
            if (!ver.valid) {
              res.status(400).json({ error: `Cryptographic proof verification failed on update: ${ver.error}` });
              return;
            }

            const oldEvidence = database.getSignedPostEvidence(postId);
            const nextRev = (oldEvidence?.rev || 1) + 1;

            database.recordSignedPostEvidence({
              postId: String(postId),
              rev: nextRev,
              payloadJson: JSON.stringify(
                ver.payload || { content: effectiveFinalContent, created_at: proof["created"] },
              ),
              proofJson: JSON.stringify(proof),
              keyId: ver.keyId ?? null,
            });

            mergedMetadata["proof"] = proof;
            mergedMetadata["proof_payload"] = ver.payload;
            mergedMetadata["signature_rev"] = nextRev;
            delete mergedMetadata["signature_invalidated"];
            delete mergedMetadata["edited_unverified"];
          } else if (contentChanged) {
            if (isStrict) {
              res.status(400).json({
                error: "Strict signing policy enabled: all post updates must carry a valid cryptographic proof",
              });
              return;
            }

            // Content modified without new cryptographic proof: strip stale signatures
            delete mergedMetadata["proof"];
            delete mergedMetadata["proof_payload"];
            delete mergedMetadata["clientSignature"];
            delete mergedMetadata["client_signature"];
            delete mergedMetadata["signature"];
            mergedMetadata["signature_invalidated"] = true;
            mergedMetadata["edited_unverified"] = true;
          }

          database.social.updatePost(postId, {
            content: content ?? existingPost.content,
            artifactViewId: artifact_view_id,
            metadata: mergedMetadata,
            replyVisibility: reply_visibility ?? existingPost.reply_visibility,
            contentWarning: effectiveContentWarning,
            ...(validatedVisibility !== undefined ? { visibility: validatedVisibility } : {}),
          });
          database.syncPostCitations(postId, content ?? existingPost.content);

          const effectivePostVisibility = validatedVisibility ?? existingPost.visibility;
          database.social.propagatePostVisibilityToArtifacts(existingPost.author_id, effectivePostVisibility, [
            ...candidateArtifactIds,
            ...existingAttachedArtifactIds,
          ]);

          const updatedPost = database.getPost(postId, userId) ?? null;

          schedulePostUpdatedActivityBroadcast(database, worker, {
            postId,
            existingPost,
            updatedPost,
            effectiveContentWarning,
            mergedMetadata,
            artifactViewId: artifact_view_id,
            notebookMeta,
          });

          send(200, { post: updatedPost });
        } catch (err: unknown) {
          logger.error(`${method.toUpperCase()} /posts/:id error`, { error: err });
          res.status(500).json({ error: publicErrorMessage(err, "Failed to update post") });
        }
      },
    );
  };

  registerUpdatePostRoute("put");
  registerUpdatePostRoute("patch");

  /**
   * GET /api/v1/social/posts/:id/revisions
   * Retrieves revision evidence history for a post.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/posts/:id/revisions",
      summary: "Get revision evidence history for a post",
      tags: ["social"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Post revision history",
          schema: {
            type: "object",
            properties: {
              postId: { type: "string", required: true },
              currentRev: { type: "number", required: true },
              revisions: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    rev: { type: "number", required: true },
                    key_id: { type: "number", nullable: true },
                    commit_oid: { type: "string", nullable: true },
                    received_at: { type: "string", required: true },
                    payload: { type: "object", nullable: true, properties: {}, additionalProperties: true },
                    proof: { type: "object", nullable: true, properties: {}, additionalProperties: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const postId = params.id;
      const post = database.getPost(postId, req.user?.id);
      if (!post) {
        res.status(404).json({ error: "Post not found" });
        return;
      }
      if (!canViewPost(database, post, req)) {
        res.status(403).json({ error: "Forbidden: You do not have permission to view this post's revisions" });
        return;
      }

      const revisions = database.listSignedPostEvidence(postId).map((r) => {
        let parsedPayload: Record<string, unknown> | null = null;
        let parsedProof: Record<string, unknown> | null = null;
        try {
          parsedPayload = JSON.parse(r.payload_json) as Record<string, unknown> | null;
        } catch {
          // Leave parsedPayload null when stored JSON is malformed
        }
        try {
          parsedProof = JSON.parse(r.proof_json) as Record<string, unknown> | null;
        } catch {
          // Leave parsedProof null when stored JSON is malformed
        }

        return {
          rev: r.rev,
          key_id: r.key_id,
          commit_oid: r.commit_oid,
          received_at: r.received_at,
          payload: parsedPayload,
          proof: parsedProof,
        };
      });

      send(200, {
        postId,
        currentRev: revisions.length > 0 ? revisions[revisions.length - 1]!.rev : 1,
        revisions,
      });
    },
  );

  /**
   * DELETE /api/v1/social/posts/:id
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/social",
      path: "/posts/:id",
      summary: "Delete a social post",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialWriteLimiter],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Post deleted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              postId: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, params, res, send }) => {
      const postId = params.id;
      const userId = req.user!.id;

      try {
        const existingPost = database.getPost(postId);
        if (!existingPost) {
          res.status(404).json({ error: "Post not found" });
          return;
        }

        if (existingPost.author_id !== userId && req.user!.role !== "admin") {
          res.status(403).json({ error: "You can only delete your own posts" });
          return;
        }

        const deleteResult = database.deletePost(postId);
        if (!deleteResult.success) {
          res.status(404).json({ error: "Failed to delete post" });
          return;
        }

        if (deleteResult.apId && deleteResult.authorId) {
          await broadcastPostDeleteTombstone(database, worker, deleteResult.apId, deleteResult.authorId);
        }

        send(200, { success: true, postId });
      } catch (err: unknown) {
        logger.error("DELETE /posts/:id error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to delete post") });
      }
    },
  );

  /**
   * GET /api/v1/social/posts/:id/card
   *
   * Renders dynamic OpenGraph and Twitter Card preview HTML with oEmbed discovery links.
   */
  router.get("/posts/:id/card", optionalAuth, (req: Request, res: Response): void => {
    const settings = database.getInstanceSettings();
    const isCorporateGated =
      (settings.federationMode === "disabled" && settings.registrationMode !== "open") ||
      (process.env["NODE_ENV"] === "production" && isCorporateOrAirgapTier(settings));
    if (isCorporateGated && !req.user) {
      res.status(401).json({ error: "Authentication required to view post cards on corporate air-gapped instances." });
      return;
    }

    const postId = String(req.params["id"] || "");
    const post = database.getPost(postId, req.user?.id);
    if (!post || !isPostLanguageAllowed(post, featureFlagService, req.user)) {
      res.status(404).send("Post not found");
      return;
    }
    if (!canViewPost(database, post, req)) {
      res.status(403).send("Forbidden: Post is not visible");
      return;
    }

    const brandName = settings.instanceName || "ModelScript Network";
    const host = `${req.protocol}://${req.get("host") || "modelscript.net"}`;
    const postUrl = `${host}/p/${encodeURIComponent(postId)}`;
    const oembedUrl = `${host}/api/v1/oembed?url=${encodeURIComponent(postUrl)}&format=json`;
    const title = post.title || post.content?.slice(0, 60) || `${brandName} Engineering Simulation`;
    const description =
      post.content?.slice(0, 200) ||
      `Interactive physical modeling and simulation on ${brandName} (powered by ModelScript)`;
    const author = post.display_name || post.username || `${brandName} Engineer`;
    const thumb = post.thumbnail_url || `${host}/api/v1/artifacts/default-thumb.webp`;

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <meta property="og:type" content="article">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:image" content="${escapeHtml(thumb)}">
  <meta property="og:url" content="${escapeHtml(postUrl)}">
  <meta property="og:site_name" content="${escapeHtml(brandName)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${escapeHtml(description)}">
  <meta name="twitter:image" content="${escapeHtml(thumb)}">
  <meta name="twitter:creator" content="@${escapeHtml(author)}">
  <link rel="alternate" type="application/json+oembed" href="${escapeHtml(oembedUrl)}" title="${escapeHtml(title)}">
</head>
<body style="font-family: system-ui, sans-serif; background: #0d1117; color: #c9d1d9; padding: 2rem;">
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(description)}</p>
  <a href="${escapeHtml(postUrl)}" style="color: #58a6ff;">View interactive model on ${escapeHtml(brandName)}</a>
</body>
</html>`;

    const isNonPublicPost = (post.visibility || "public") !== "public";
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader(
      "Cache-Control",
      isCorporateOrAirgapTier(settings) || isCorporateGated || isNonPublicPost
        ? "private, no-store"
        : "public, max-age=3600",
    );
    res.send(html);
  });

  /**
   * GET /api/v1/social/posts/:id
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/posts/:id",
      summary: "Get a single social post by ID",
      tags: ["social"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          format: { type: "string", description: "Set to 'html' to redirect to OpenGraph card preview." },
        },
      } as const,
      responses: {
        200: {
          description: "Social post",
          schema: {
            type: "object",
            properties: {
              post: { ...SOCIAL_POST_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, query, res, send }) => {
      const postId = params.id;
      const userAgent = req.headers["user-agent"] || "";
      const isBot = BOT_USER_AGENT_RE.test(userAgent);

      if (isBot || query.format === "html") {
        res.redirect(302, `/api/v1/social/posts/${encodeURIComponent(postId)}/card`);
        return;
      }

      const currentUserId = req.user?.id;
      try {
        const post = database.getPost(postId, currentUserId);
        if (!post || !isPostLanguageAllowed(post, featureFlagService, req.user)) {
          res.status(404).json({ error: "Post not found" });
          return;
        }

        if (!canViewPost(database, post, req)) {
          res.status(403).json({ error: "Forbidden: You do not have permission to view this post" });
          return;
        }

        if (post.visibility === "followers") {
          const isAllowed =
            currentUserId === post.author_id ||
            req.user?.role === "admin" ||
            Boolean(currentUserId && database.isFollowing(currentUserId, post.author_id));
          if (!isAllowed) {
            res.status(403).json({ error: "This post is only visible to followers" });
            return;
          }
        } else if (post.visibility === "direct") {
          const isMentioned = Boolean(
            req.user?.username && new RegExp(`@${req.user.username}\\b`, "i").test(post.content || ""),
          );
          const isAllowed = currentUserId === post.author_id || req.user?.role === "admin" || isMentioned;
          if (!isAllowed) {
            res.status(403).json({ error: "This direct post is only visible to mentioned recipients" });
            return;
          }
        }

        const filtered = database.applyContentFiltersToPosts([post], "thread", currentUserId);
        send(200, { post: filtered[0] ?? post });
      } catch {
        res.status(500).json({ error: "Failed to fetch post" });
      }
    },
  );

  /**
   * POST /api/v1/social/posts/:id/view
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/posts/:id/view",
      summary: "Record a view on a social post",
      tags: ["social"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "View recorded or deduplicated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              counted: { type: "boolean", required: true },
              ignored: { type: "string" },
              deduplicated: { type: "boolean" },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const postId = params.id;
      if (!postId || !postId.trim()) {
        res.status(400).json({ error: "Invalid post ID" });
        return;
      }
      try {
        const ua = req.headers["user-agent"] as string | undefined;
        if (locationService.isBotUserAgent(ua)) {
          send(200, { success: true, counted: false, ignored: "bot" });
          return;
        }

        if (!locationService.checkAndMarkUniqueHit(req, `post:${postId}`)) {
          send(200, { success: true, counted: false, deduplicated: true });
          return;
        }

        let profileLocation: string | undefined;
        if (req.user) {
          const user = database.getUserById(req.user.id);
          if (user) {
            const profile = database.getFullProfileByUsername(user.username);
            if (profile?.location) {
              profileLocation = profile.location;
            }
          }
        }

        const { countryCode, regionCode } = locationService.resolveRequestGeo(req, profileLocation);

        database.incrementPostView(postId, countryCode, regionCode);
        send(200, { success: true, counted: true });
      } catch {
        res.status(500).json({ error: "Failed to increment view" });
      }
    },
  );

  /**
   * GET /api/v1/social/posts/:id/analytics
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/posts/:id/analytics",
      summary: "Get engagement and geographic analytics for a post",
      tags: ["social"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Post analytics",
          schema: {
            type: "object",
            properties: {
              view_count: { type: "number" },
              like_count: { type: "number" },
              reply_count: { type: "number" },
              repost_count: { type: "number" },
              location_stats: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    country: { type: "string", required: true },
                    views: { type: "number", required: true },
                  },
                },
              },
              region_stats: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    country: { type: "string", required: true },
                    region: { type: "string", required: true },
                    views: { type: "number", required: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const postId = params.id;
      try {
        const post = database.getPost(postId, req.user?.id);
        if (!post) {
          res.status(404).json({ error: "Post not found" });
          return;
        }
        if (!canViewPost(database, post, req)) {
          res.status(403).json({ error: "Forbidden" });
          return;
        }
        const kAnonymize = isPublicDbModeEnabled();
        const locationStats = database.getPostLocationStats(postId, { kAnonymize });
        const regionStats = database.getPostRegionStats(postId, { kAnonymize });
        send(200, {
          view_count: post.view_count,
          like_count: post.like_count,
          reply_count: post.reply_count,
          repost_count: post.repost_count,
          location_stats: locationStats,
          region_stats: regionStats,
        });
      } catch {
        res.status(500).json({ error: "Failed to fetch analytics" });
      }
    },
  );

  /**
   * GET /api/v1/social/posts/:id/replies
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/posts/:id/replies",
      summary: "List replies to a social post",
      tags: ["social"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of replies to return (1-200)." },
        },
      } as const,
      responses: {
        200: {
          description: "List of reply posts",
          schema: {
            type: "object",
            properties: {
              posts: { type: "array", required: true, items: SOCIAL_POST_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, params, query, res, send }) => {
      const postId = params.id;
      const currentUserId = req.user?.id;
      const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
      try {
        const posts = database.getReplies(postId, currentUserId, limit);
        send(200, {
          posts: posts.filter(
            (p) => isPostLanguageAllowed(p, featureFlagService, req.user) && canViewPost(database, p, req),
          ),
        });
      } catch {
        res.status(500).json({ error: "Failed to fetch replies" });
      }
    },
  );

  /**
   * GET /api/v1/social/posts/:id/parents
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/posts/:id/parents",
      summary: "List ancestor posts in a reply thread",
      tags: ["social"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "List of parent posts",
          schema: {
            type: "object",
            properties: {
              posts: { type: "array", required: true, items: SOCIAL_POST_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const postId = params.id;
      const currentUserId = req.user?.id;
      try {
        const targetPost = database.getPost(postId, currentUserId);
        if (targetPost && !canViewPost(database, targetPost, req)) {
          res.status(403).json({ error: "Forbidden" });
          return;
        }
        const posts = database.getPostParents(postId, currentUserId);
        send(200, {
          posts: posts.filter(
            (p) => isPostLanguageAllowed(p, featureFlagService, req.user) && canViewPost(database, p, req),
          ),
        });
      } catch {
        res.status(500).json({ error: "Failed to fetch parents" });
      }
    },
  );

  return router;
}
