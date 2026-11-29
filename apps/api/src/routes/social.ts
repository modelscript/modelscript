// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import fs from "fs";
import { fileURLToPath } from "node:url";
import path from "path";
import Parser from "rss-parser";
import type { LibraryDatabase, PostVisibility } from "../database.js";
import { FEATURE_FLAGS, getLanguageFeatureFlagKey } from "../feature-flags.js";
import { optionalAuth, requireAuth, requireTokenScope } from "../middleware/auth-middleware.js";
import { ComposerAIService, type ComposerDraftTone, type ComposerPolishMode } from "../services/ai/composer-ai.js";
import { pregenerateServerSvgThumbnail } from "../services/artifact-preprocessor.js";
import { getOrCreateDiskAnnService } from "../services/diskann-memory.js";
import type { FeatureFlagService } from "../services/feature-flag-service.js";
import type { FederationWorker } from "../services/federation-worker.js";
import { attachPostProofToNote, verifyRestPostProof } from "../services/git-sync/federation-signing.js";
import { locationService } from "../services/location.js";
import { assertSafePublicUrl, safePublicFetch } from "../util/ssrf.js";
import { isCorporateOrAirgapTier, isFederationDisabled } from "../util/tier-presets.js";
import { publicErrorMessage } from "../utils/http-error.js";
import { generateThumbnail } from "../workers/thumbnailWorker.js";
import { verifySignedEmbedToken } from "./oembed.js";

const ARTIFACT_DIRECTIVE_RE = /::artifact(?:\[([^[\]\r\n]*)\])?\{([^{}\r\n]*)\}/g;

/**
 * Best-effort, non-blocking DiskANN auto-indexer for newly created PUBLIC social posts.
 * Strictly skips non-public posts (`followers`, `direct`, `unlisted`, `private`, etc.).
 */
function indexPublicPostIntoDiskAnnBestEffort(
  database: LibraryDatabase,
  postId: number | string,
  content: string | null | undefined,
  effectiveVisibility: string,
  metadata: Record<string, unknown>,
  notebookDialect?: string | undefined,
  notebookTopics?: string[] | undefined,
): void {
  try {
    if (effectiveVisibility.trim().toLowerCase() !== "public") {
      return;
    }
    if (typeof content !== "string" || !content.trim() || !database.isOpen()) {
      return;
    }

    const rawDialect =
      (typeof metadata["dialect"] === "string" && metadata["dialect"].trim()) ||
      (typeof metadata["language"] === "string" && metadata["language"].trim()) ||
      (typeof notebookDialect === "string" && notebookDialect.trim()) ||
      "markdown";
    const dialect = rawDialect.toLowerCase();

    const metaTags = Array.isArray(metadata["symbolTags"])
      ? (metadata["symbolTags"] as unknown[]).filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      : [];
    const symbolTags =
      metaTags.length > 0
        ? metaTags
        : (notebookTopics ?? []).filter((t) => typeof t === "string" && t.trim().length > 0);

    const chunkPayload = {
      sourceKind: "social-post" as const,
      sourceUri: `social://post/${postId}`,
      dialect,
      content: content.trim(),
      ...(symbolTags.length > 0 ? { symbolTags } : {}),
      formalVerified: false,
      tenantScope: "public" as const,
      orgId: null,
    };

    if (process.env["EMBEDDING_API_URL"]?.trim()) {
      void getOrCreateDiskAnnService(database)
        .upsertChunkAsync(chunkPayload)
        .catch(() => {
          // Best-effort: never fail social post flow
        });
    } else {
      getOrCreateDiskAnnService(database).upsertChunk(chunkPayload);
    }
  } catch {
    // Best-effort auto-indexing: never harm social post creation reliability
  }
}

type NormalizedNotebookCell =
  | { id: string; type: "markdown"; content: string }
  | {
      id: string;
      type: "artifact";
      artifactId: number | string;
      title?: string | undefined;
      caption?: string | undefined;
    };

interface RawNotebookCell {
  id?: string | undefined;
  type?: string | undefined;
  content?: unknown;
  artifactId?: unknown;
  title?: unknown;
  caption?: unknown;
}

interface RawNotebookInput {
  isNotebook?: boolean | undefined;
  title?: unknown;
  summary?: unknown;
  difficulty?: unknown;
  series?: unknown;
  seriesPart?: unknown;
  dialect?: unknown;
  companionRepo?: unknown;
  topics?: unknown;
  estimatedReadMinutes?: unknown;
  cells?: RawNotebookCell[] | undefined;
}

function parseNotebookPayload(
  rawContent: string | null | undefined,
  rawNotebook: RawNotebookInput | null | undefined,
  fallbackArtifactId?: number | string,
): {
  effectiveContent: string | null | undefined;
  notebookMeta: {
    isNotebook: boolean;
    title?: string | undefined;
    summary?: string | undefined;
    difficulty?: string | undefined;
    series?: string | undefined;
    seriesPart?: number | undefined;
    dialect?: string | undefined;
    companionRepo?: string | undefined;
    topics?: string[] | undefined;
    estimatedReadMinutes?: number | undefined;
    cells: NormalizedNotebookCell[];
    artifactIds: (number | string)[];
  } | null;
} {
  const inputCells = Array.isArray(rawNotebook?.cells) ? rawNotebook.cells : null;
  const notebookTitle =
    typeof rawNotebook?.title === "string" && rawNotebook.title.trim() ? rawNotebook.title.trim() : undefined;
  const normalizedTopics: string[] = Array.isArray(rawNotebook?.topics)
    ? Array.from(
        new Set(
          (rawNotebook.topics as unknown[])
            .filter((t): t is string => typeof t === "string")
            .map((t) => t.trim().replace(/\s+/g, " ").toLowerCase().slice(0, 40))
            .filter(Boolean),
        ),
      ).slice(0, 8)
    : [];
  const extraTutorialFields = {
    ...(typeof rawNotebook?.summary === "string" && rawNotebook.summary.trim()
      ? { summary: rawNotebook.summary.trim() }
      : {}),
    ...(typeof rawNotebook?.difficulty === "string" && rawNotebook.difficulty.trim()
      ? { difficulty: rawNotebook.difficulty.trim() }
      : {}),
    ...(typeof rawNotebook?.series === "string" && rawNotebook.series.trim()
      ? { series: rawNotebook.series.trim() }
      : {}),
    ...(Number.isFinite(Number(rawNotebook?.seriesPart)) && Number(rawNotebook?.seriesPart) > 0
      ? { seriesPart: Number(rawNotebook?.seriesPart) }
      : {}),
    ...(typeof rawNotebook?.dialect === "string" && rawNotebook.dialect.trim()
      ? { dialect: rawNotebook.dialect.trim() }
      : {}),
    ...(typeof rawNotebook?.companionRepo === "string" && rawNotebook.companionRepo.trim()
      ? { companionRepo: rawNotebook.companionRepo.trim() }
      : {}),
    ...(normalizedTopics.length > 0 ? { topics: normalizedTopics } : {}),
    ...(Number.isFinite(Number(rawNotebook?.estimatedReadMinutes)) && Number(rawNotebook?.estimatedReadMinutes) > 0
      ? { estimatedReadMinutes: Number(rawNotebook?.estimatedReadMinutes) }
      : {}),
  };

  if (inputCells && inputCells.length > 0) {
    const normalizedCells: NormalizedNotebookCell[] = [];
    const artifactIds: (number | string)[] = [];

    inputCells.forEach((cell: RawNotebookCell, idx: number) => {
      if (cell?.type === "markdown") {
        normalizedCells.push({
          id: cell.id || `md-${idx}`,
          type: "markdown",
          content: typeof cell.content === "string" ? cell.content : "",
        });
      } else if (cell?.type === "artifact" && cell.artifactId != null && String(cell.artifactId).trim() !== "") {
        const aid = String(cell.artifactId);
        normalizedCells.push({
          id: cell.id || `art-${idx}`,
          type: "artifact",
          artifactId: aid,
          ...(cell.title ? { title: String(cell.title) } : {}),
          ...(cell.caption ? { caption: String(cell.caption) } : {}),
        });
        if (!artifactIds.includes(aid)) {
          artifactIds.push(aid);
        }
      }
    });

    let effectiveContent = rawContent;
    if (!effectiveContent || !effectiveContent.trim()) {
      const blocks: string[] = [];
      if (notebookTitle) {
        blocks.push(`# ${notebookTitle}`);
      }
      for (const c of normalizedCells) {
        if (c.type === "markdown" && c.content.trim()) {
          blocks.push(c.content.trim());
        } else if (c.type === "artifact") {
          const label = c.title ? `[${c.title.replace(/\]/g, "")}]` : "";
          const captionAttr = c.caption ? ` caption="${c.caption.replace(/"/g, "'")}"` : "";
          blocks.push(`::artifact${label}{id=${c.artifactId}${captionAttr}}`);
        }
      }
      effectiveContent = blocks.join("\n\n");
    }

    return {
      effectiveContent,
      notebookMeta: {
        isNotebook: Boolean(
          rawNotebook?.isNotebook ?? (normalizedCells.length > 1 || artifactIds.length > 1 || notebookTitle),
        ),
        ...(notebookTitle ? { title: notebookTitle } : {}),
        ...extraTutorialFields,
        cells: normalizedCells,
        artifactIds,
      },
    };
  }

  if (typeof rawContent === "string" && rawContent.includes("::artifact")) {
    ARTIFACT_DIRECTIVE_RE.lastIndex = 0;
    const cells: NormalizedNotebookCell[] = [];
    const artifactIds: (number | string)[] = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    let idx = 0;

    while ((match = ARTIFACT_DIRECTIVE_RE.exec(rawContent)) !== null) {
      const before = rawContent.slice(lastIndex, match.index).trim();
      if (before) {
        cells.push({ id: `md-${idx++}`, type: "markdown", content: before });
      }
      const bracketTitle = match[1]?.trim();
      const attrStr = match[2] || "";
      const idMatch = attrStr.match(/(?:^|\s)id\s*=\s*["']?(\d+)["']?/);
      const captionMatch = attrStr.match(/(?:^|\s)caption\s*=\s*(?:"([^"]*)"|'([^']*)')/);
      if (idMatch && idMatch[1]) {
        const aid = idMatch[1];
        const caption = captionMatch ? (captionMatch[1] ?? captionMatch[2]) : undefined;
        cells.push({
          id: `art-${idx++}`,
          type: "artifact",
          artifactId: aid,
          ...(bracketTitle ? { title: bracketTitle } : {}),
          ...(caption ? { caption } : {}),
        });
        if (!artifactIds.includes(aid)) {
          artifactIds.push(aid);
        }
      }
      lastIndex = match.index + match[0].length;
    }

    const tail = rawContent.slice(lastIndex).trim();
    if (tail) {
      cells.push({ id: `md-${idx++}`, type: "markdown", content: tail });
    }

    if (artifactIds.length > 0) {
      return {
        effectiveContent: rawContent,
        notebookMeta: {
          isNotebook: true,
          ...(notebookTitle ? { title: notebookTitle } : {}),
          ...extraTutorialFields,
          cells,
          artifactIds,
        },
      };
    }
  }

  if (fallbackArtifactId && rawNotebook?.isNotebook) {
    return {
      effectiveContent: rawContent,
      notebookMeta: {
        isNotebook: true,
        ...(notebookTitle ? { title: notebookTitle } : {}),
        ...extraTutorialFields,
        cells: [
          ...(rawContent ? [{ id: "md-0", type: "markdown" as const, content: rawContent }] : []),
          { id: "art-0", type: "artifact" as const, artifactId: fallbackArtifactId },
        ],
        artifactIds: [fallbackArtifactId],
      },
    };
  }

  return { effectiveContent: rawContent, notebookMeta: null };
}

function isPostLanguageAllowed(
  post: unknown,
  featureFlagService?: FeatureFlagService,
  user?: Parameters<FeatureFlagService["isEnabled"]>[1],
): boolean {
  if (!featureFlagService) return true;
  const p = (post && typeof post === "object" ? post : {}) as Record<string, unknown>;
  const meta =
    p["metadata"] && typeof p["metadata"] === "object" ? (p["metadata"] as Record<string, unknown>) : undefined;
  const artifactView =
    p["artifact_view"] && typeof p["artifact_view"] === "object"
      ? (p["artifact_view"] as Record<string, unknown>)
      : undefined;
  const metaLang = String(meta?.["language"] || p["language"] || "")
    .trim()
    .toLowerCase();
  const metaDialect = String(meta?.["dialect"] || "")
    .trim()
    .toLowerCase();
  const viewType = String(artifactView?.["view_type"] || p["view_type"] || "")
    .trim()
    .toLowerCase();
  const filename = String(meta?.["filename"] || artifactView?.["name"] || artifactView?.["title"] || "")
    .trim()
    .toLowerCase();
  const title = String(meta?.["artifactTitle"] || artifactView?.["title"] || "")
    .trim()
    .toLowerCase();
  const content = String(p["content"] || "").toLowerCase();

  const isMsx =
    metaLang === "modelscript" ||
    metaLang === "msx" ||
    metaDialect === "modelscript" ||
    metaDialect === "msx" ||
    viewType === "modelscript" ||
    viewType === "msx" ||
    filename.endsWith(".msx") ||
    filename.endsWith(".modelscript") ||
    title.includes(".msx") ||
    content.includes("tiltrotortransitioncontroller.msx") ||
    (content.includes("#modelscript") && (content.includes(".msx") || viewType === "modelscript"));

  if (isMsx) {
    return (
      featureFlagService.isEnabled("lang_modelscript", user) ||
      featureFlagService.isEnabled("lang_modelscript_msx", user)
    );
  }

  if (metaLang) {
    const flagKey = getLanguageFeatureFlagKey(metaLang);
    if (flagKey in FEATURE_FLAGS) {
      return featureFlagService.isEnabled(flagKey, user);
    }
  }

  return true;
}

export function socialRouter(
  database: LibraryDatabase,
  worker?: FederationWorker,
  featureFlagService?: FeatureFlagService,
): Router {
  const router = createRouter();

  const feedsGuard = (req: Request, res: Response, next: NextFunction): void => {
    if (
      featureFlagService &&
      !featureFlagService.isEnabled("feeds_page", req.user) &&
      !featureFlagService.isEnabled("rss_feeds", req.user)
    ) {
      res.status(404).json({
        error: "Not Found",
        message: "The RSS feeds feature is currently disabled or unavailable in this environment.",
      });
      return;
    }
    next();
  };

  const clampLimit = (val: unknown, fallback = 20, max = 100): number => {
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : fallback;
  };

  const clampOffset = (val: unknown): number => {
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };

  const canViewPost = (
    post: {
      visibility?: string | null | undefined;
      author_id?: number | undefined;
      content?: string | null | undefined;
    },
    req: Request,
  ): boolean => {
    const currentUserId = req.user?.id;
    const isAdmin = req.user?.role === "admin" || req.user?.accountType === "admin";
    if (
      !isAdmin &&
      currentUserId &&
      post.author_id &&
      currentUserId !== post.author_id &&
      (database.isUserBlocked(post.author_id, currentUserId) || database.isUserBlocked(currentUserId, post.author_id))
    ) {
      return false;
    }
    if (!post.visibility || post.visibility === "public" || post.visibility === "unlisted") return true;
    if (isAdmin || (currentUserId !== undefined && currentUserId === post.author_id)) return true;
    if (post.visibility === "followers") {
      return Boolean(currentUserId && post.author_id && database.isFollowing(currentUserId, post.author_id));
    }
    if (post.visibility === "direct") {
      if (!req.user?.username || !post.content) return false;
      const escaped = req.user.username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:^|[^a-zA-Z0-9_.-])@${escaped}(?:[^a-zA-Z0-9_.-]|$)`, "i").test(post.content);
    }
    return true;
  };

  const canAttachArtifactView = (artifactViewId: number | string, authorId: number, req: Request): boolean => {
    const artifactRow = database.getArtifactView(artifactViewId);
    if (!artifactRow) return true;
    const artifactOwnerId = artifactRow.creator_id ?? artifactRow.author_id;
    let isPrivateArtifact = false;
    try {
      const cfg =
        typeof artifactRow.view_config === "string"
          ? (JSON.parse(artifactRow.view_config) as Record<string, unknown>)
          : (artifactRow.view_config as Record<string, unknown> | undefined);
      if (cfg && (cfg["private"] === true || cfg["visibility"] === "private")) {
        isPrivateArtifact = true;
      }
    } catch {
      // Treat malformed view_config as non-private
    }
    if (
      artifactOwnerId &&
      artifactOwnerId !== authorId &&
      req.user?.role !== "admin" &&
      (isPrivateArtifact || process.env["NODE_ENV"] === "production")
    ) {
      return false;
    }
    return true;
  };

  /**
   * POST /api/v1/social/posts
   */
  router.post("/posts", requireAuth, requireTokenScope("social:write"), (req: Request, res: Response) => {
    const authorId = req.user!.id;
    const {
      content: rawContent,
      artifact_view_id: raw_artifact_view_id,
      artifactId,
      reply_to_id,
      quote_post_id,
      repost_of_id,
      client_signature,
      key_id_string,
      metadata: rawMetadata,
      reply_visibility,
      visibility,
      poll: rawPoll,
      content_warning,
      notebook: topLevelNotebook,
      cells: topLevelCells,
    } = req.body;

    const explicitArtifactId = raw_artifact_view_id ?? artifactId;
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
    const metadata: Record<string, unknown> = {
      ...(typeof rawMetadata === "object" && rawMetadata !== null ? (rawMetadata as Record<string, unknown>) : {}),
      ...(notebookMeta ? { notebook: notebookMeta } : {}),
      ...(content_warning ? { contentWarning: content_warning } : {}),
      ...(client_signature ? { clientSignature: client_signature, client_signature } : {}),
      ...(key_id_string ? { keyIdString: key_id_string, key_id_string } : {}),
      ...(req.body?.proof ? { proof: req.body.proof } : {}),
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

    if (req.body?.proof) {
      const ver = verifyRestPostProof(req.body.proof, content || "", authorId, database, req.body.proof_payload, {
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
      const candidateArtifactIds = [
        ...(artifact_view_id !== undefined && artifact_view_id !== null ? [artifact_view_id] : []),
        ...(notebookMeta?.artifactIds ?? []),
        ...customMetaArtifactIds,
      ];
      for (const aid of candidateArtifactIds) {
        if (!canAttachArtifactView(aid, authorId, req)) {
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
        if (!parentPost || !canViewPost(parentPost, req)) {
          res.status(404).json({ error: "Parent post not found" });
          return;
        }

        if (
          database.isUserBlocked(parentPost.author_id, authorId) ||
          database.isUserBlocked(authorId, parentPost.author_id)
        ) {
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
            const escaped = author.username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const mentionRegex = new RegExp(`(?:^|[^a-zA-Z0-9_.-])@${escaped}(?:[^a-zA-Z0-9_.-]|$)`, "i");
            if (!mentionRegex.test(parentPost.content || "")) {
              res.status(403).json({ error: "Only accounts mentioned in the post can reply" });
              return;
            }
          }
        }
      }

      if (quote_post_id) {
        const quotedPost = database.getPost(quote_post_id, authorId);
        if (!quotedPost || !canViewPost(quotedPost, req)) {
          res.status(403).json({ error: "Cannot quote a private or restricted post" });
          return;
        }

        if (
          database.isUserBlocked(quotedPost.author_id, authorId) ||
          database.isUserBlocked(authorId, quotedPost.author_id)
        ) {
          res.status(403).json({ error: "Cannot quote this post due to a block relationship" });
          return;
        }
      }

      if (repost_of_id) {
        const repostedPost = database.getPost(repost_of_id, authorId);
        if (!reportedOrVisible(repostedPost, req)) {
          res.status(403).json({ error: "Cannot repost a private or restricted post" });
          return;
        }
      }

      function reportedOrVisible(
        target:
          | {
              visibility?: string | null | undefined;
              author_id?: number | undefined;
              content?: string | null | undefined;
            }
          | null
          | undefined,
        r: Request,
      ): boolean {
        if (!target) return false;
        if (target.visibility === "direct" && target.author_id !== authorId) return false;
        return canViewPost(target, r);
      }

      const { id } = database.createPost(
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
        typeof visibility === "string" ? visibility : undefined,
      );
      if (pollOptions.length >= 2) {
        const expiresSec = Number(pollInput?.expiresInSeconds ?? pollInput?.expires_in ?? 86400);
        const expiresAt =
          Number.isFinite(expiresSec) && expiresSec > 0 ? new Date(Date.now() + expiresSec * 1000).toISOString() : null;
        database.createPostPoll(id, pollOptions, expiresAt, Boolean(pollInput?.multiple));
      }
      if (content) {
        database.syncPostCitations(id, content);
      }

      if (req.body?.proof && verifiedProofKeyId) {
        database.recordSignedPostEvidence({
          postId: String(id),
          rev: 1,
          payloadJson: JSON.stringify(verifiedPayload || { content, created_at: req.body.proof.created }),
          proofJson: JSON.stringify(req.body.proof),
          keyId: verifiedProofKeyId,
        });
      }

      const post = database.getPost(id, authorId);

      // Process tasks asynchronously so they don't block the request
      setTimeout(() => {
        try {
          // Best-effort DiskANN auto-indexing for public posts only (non-public posts are strictly skipped)
          const effectiveVisibility = String(
            post?.visibility ?? (typeof visibility === "string" ? visibility : "public"),
          );
          indexPublicPostIntoDiskAnnBestEffort(
            database,
            id,
            content,
            effectiveVisibility,
            metadata,
            notebookMeta?.dialect,
            notebookMeta?.topics,
          );

          // Create notification for reply
          if (reply_to_id) {
            const parentPost = database.getPost(reply_to_id);
            if (parentPost && parentPost.author_id) {
              database.createNotification(parentPost.author_id, authorId, "reply", id);
            }
          }

          // Extract mentions and create notifications
          const mentionRegex = /(?:^|\s)@([a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9_.-]+)?)/g;
          let match;
          const mentions = new Set<string>();
          if (content) {
            while ((match = mentionRegex.exec(content)) !== null) {
              if (match[1]) {
                mentions.add(match[1]);
              }
            }
          }

          // Broadcast to remote followers & mentioned actors via ActivityPub
          (async () => {
            try {
              const fullAuthor = database.getUserFederationInfo(authorId);

              if (fullAuthor && fullAuthor.actor_url && (content || post?.poll)) {
                // Find remote followers
                const remoteFollowers = database.getRemoteFollowersInboxes(authorId);
                const mentionTags: { type: "Mention"; href: string; name: string }[] = [];
                const additionalInboxes: {
                  inbox_url: string;
                  shared_inbox_url?: string | undefined;
                  remote_domain: string;
                }[] = [];

                for (const username of mentions) {
                  if (username.includes("@")) {
                    try {
                      const { resolveActorHandle } = await import("./federation.js");
                      const resolved = await resolveActorHandle(username, database);
                      if (resolved && resolved.user) {
                        database.createNotification(resolved.user.id, authorId, "mention", id);
                        if (resolved.actorUrl) {
                          mentionTags.push({
                            type: "Mention",
                            href: resolved.actorUrl,
                            name: `@${resolved.user.username}`,
                          });
                          const endpoints = resolved.actor?.["endpoints"] as
                            { sharedInbox?: string | undefined } | undefined;
                          const inbox =
                            endpoints?.sharedInbox ||
                            (resolved.actor?.["sharedInbox"] as string) ||
                            (resolved.actor?.["inbox"] as string) ||
                            `${resolved.actorUrl}/inbox`;
                          const domain = new URL(resolved.actorUrl).hostname;
                          additionalInboxes.push({
                            inbox_url: inbox,
                            shared_inbox_url:
                              endpoints?.sharedInbox || (resolved.actor?.["sharedInbox"] as string) || undefined,
                            remote_domain: domain,
                          });
                        }
                      }
                    } catch {
                      // Ignore lookup errors for unresolvable remote handles
                    }
                  } else {
                    const mentionedUser = database.getUserByUsername(username);
                    if (mentionedUser) {
                      database.createNotification(mentionedUser.id, authorId, "mention", id);
                      // If the mentioned account is an automated bot, enqueue for background LLM processing
                      if (mentionedUser.account_type === "bot") {
                        database.enqueueBotMention(mentionedUser.id, id, authorId);
                      }
                    }
                  }
                }

                const { buildAddressingForVisibility, serializeArtifactAttachment } = await import("./federation.js");
                const addressing = buildAddressingForVisibility(
                  (post?.visibility as PostVisibility) || "public",
                  fullAuthor.actor_url,
                  mentionTags.map((m) => m.href),
                );
                const activeRelays = database.listFederationRelays().filter((r) => r.state === "accepted");

                if (
                  remoteFollowers.length > 0 ||
                  additionalInboxes.length > 0 ||
                  (activeRelays.length > 0 && (post?.visibility || "public") === "public")
                ) {
                  const apPostId = `${fullAuthor.actor_url}/posts/${id}`;

                  const noteObject: Record<string, unknown> = {
                    id: apPostId,
                    type: post?.poll ? "Question" : "Note",
                    published: new Date().toISOString(),
                    attributedTo: fullAuthor.actor_url,
                    content: content || "",
                    to: addressing.to,
                    cc: addressing.cc,
                  };

                  if (post?.poll) {
                    const optionItems = post.poll.options.map((opt) => ({
                      type: "Note",
                      name: opt.title,
                      replies: {
                        type: "Collection",
                        totalItems: opt.votes_count,
                      },
                    }));
                    noteObject[post.poll.multiple ? "anyOf" : "oneOf"] = optionItems;
                    if (post.poll.expires_at) {
                      noteObject["endTime"] = post.poll.expires_at;
                    }
                  }

                  const metaCw =
                    typeof metadata["contentWarning"] === "string" ? metadata["contentWarning"] : undefined;
                  if (content_warning || metaCw) {
                    noteObject["summary"] = content_warning || metaCw;
                  }

                  if (mentionTags.length > 0) {
                    noteObject["tag"] = mentionTags;
                  }

                  if (client_signature && key_id_string) {
                    noteObject["proof"] = {
                      type: "RsaSignature2017",
                      creator: `${fullAuthor.actor_url}#${key_id_string}`,
                      created: new Date().toISOString(),
                      signatureValue: client_signature,
                    };
                  } else {
                    attachPostProofToNote(id, noteObject, database);
                  }

                  const allArtifactIds = Array.from(
                    new Set(
                      [artifact_view_id, ...(notebookMeta?.artifactIds || [])]
                        .filter(
                          (aid): aid is string | number =>
                            aid !== undefined && aid !== null && String(aid).trim().length > 0,
                        )
                        .map((aid) => String(aid).trim()),
                    ),
                  );
                  if (allArtifactIds.length > 0) {
                    const publicUrl = process.env["PUBLIC_URL"] || "https://hub.modelscript.org";
                    const attachments = allArtifactIds
                      .map((aid) => {
                        const artifact = database.getArtifactView(aid);
                        return serializeArtifactAttachment(artifact, publicUrl);
                      })
                      .filter(Boolean);
                    if (attachments.length > 0) {
                      noteObject["attachment"] = attachments;
                    }
                  }

                  const hasProof = Boolean(noteObject["proof"]);

                  const createActivity = {
                    "@context": [
                      "https://www.w3.org/ns/activitystreams",
                      ...(hasProof ? ["https://w3id.org/security/data-integrity/v1"] : []),
                      {
                        modelscript: "https://hub.modelscript.org/ns#",
                        viewType: "modelscript:viewType",
                        viewConfig: "modelscript:viewConfig",
                        sourceType: "modelscript:sourceType",
                      },
                    ],
                    id: `${apPostId}/activity`,
                    type: "Create",
                    actor: fullAuthor.actor_url,
                    published: new Date().toISOString(),
                    to: addressing.to,
                    cc: addressing.cc,
                    object: noteObject,
                  };

                  const { FederationWorker } = await import("../services/federation-worker.js");
                  const fedWorker = worker || new FederationWorker(database);
                  fedWorker.enqueueActivityBroadcast(createActivity, authorId, additionalInboxes);
                }
              }
            } catch (err) {
              console.error("Failed to broadcast ActivityPub post", err);
            }
          })();

          if (content) {
            const author = database.getUserById(authorId);
            if (author) {
              database.syncPostTopics(id);

              // Extract URLs for link previews (if no artifact exists)
              if (!artifact_view_id) {
                const urlRegex = /(https?:\/\/[^\s]+)/g;
                const urlMatch = urlRegex.exec(content);
                let safePreviewUrl: URL | null = null;
                if (urlMatch && urlMatch[1]) {
                  try {
                    safePreviewUrl = assertSafePublicUrl(urlMatch[1]);
                  } catch {
                    safePreviewUrl = null;
                  }
                }
                if (safePreviewUrl) {
                  const url = safePreviewUrl.href;
                  // Fire and forget
                  (async () => {
                    try {
                      const controller = new AbortController();
                      const timeoutId = setTimeout(() => controller.abort(), 3000);
                      const res = await safePublicFetch(url, {
                        signal: controller.signal,
                        headers: { "User-Agent": "ModelScriptBot/1.0" },
                      });
                      clearTimeout(timeoutId);
                      if (res.ok) {
                        const html = await res.text();

                        let title = "";
                        let description = "";
                        let image = "";

                        const titleMatch =
                          html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
                          html.match(/<title[^>]*>([^<]+)<\/title>/i);
                        if (titleMatch) title = titleMatch[1] || "";

                        const descMatch =
                          html.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i) ||
                          html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i);
                        if (descMatch) description = descMatch[1] || "";

                        const imgMatch = html.match(
                          /<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i,
                        );
                        if (imgMatch) image = imgMatch[1] || "";

                        if (title) {
                          const domain = new URL(url).hostname;
                          const viewConfig = JSON.stringify({ url, domain, title, description, image });
                          const newArtifactId = database.createArtifactView(
                            authorId,
                            "link-preview",
                            "url",
                            viewConfig,
                            title,
                          );
                          database.updatePostArtifactViewId(id, newArtifactId);
                        }
                      }
                    } catch {
                      // Ignore fetch errors
                    }
                  })();
                }
              }
            }
          }
        } catch (e) {
          console.error("Failed to process post tasks for post", id, e);
        }
      }, 0);

      res.status(201).json({ post });
    } catch (err) {
      console.error("POST /posts error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to create post") });
    }
  });

  /**
   * PUT /api/v1/social/posts/:id
   * Updates an existing post or long-form notebook tutorial.
   */
  const handleUpdatePost = (req: Request, res: Response) => {
    const postId = String(req.params["id"] || "");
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

      const {
        content: rawContent,
        artifact_view_id: raw_artifact_view_id,
        artifactId,
        client_signature,
        key_id_string,
        metadata: rawMetadata,
        reply_visibility,
        content_warning,
        notebook: topLevelNotebook,
        cells: topLevelCells,
      } = req.body;

      const explicitArtifactId = raw_artifact_view_id !== undefined ? raw_artifact_view_id : artifactId;
      const rawNotebookInput =
        (topLevelNotebook as RawNotebookInput | undefined) ||
        (Array.isArray(topLevelCells) ? { isNotebook: true, cells: topLevelCells as RawNotebookCell[] } : null) ||
        (typeof rawMetadata === "object" && rawMetadata !== null
          ? ((rawMetadata as Record<string, unknown>)["notebook"] as RawNotebookInput | undefined)
          : null);

      const { effectiveContent: content, notebookMeta } = parseNotebookPayload(
        rawContent !== undefined ? rawContent : existingPost.content,
        rawNotebookInput,
        explicitArtifactId !== undefined ? explicitArtifactId : (existingPost.artifact_view_id ?? undefined),
      );

      const artifact_view_id =
        explicitArtifactId !== undefined
          ? explicitArtifactId
          : (notebookMeta?.artifactIds?.[0] ?? existingPost.artifact_view_id);

      const candidateArtifactIds = [
        ...(artifact_view_id !== undefined && artifact_view_id !== null ? [artifact_view_id] : []),
        ...(notebookMeta?.artifactIds ?? []),
      ];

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
          continue; // Already attached to this post; exempt from cross-user check
        }
        if (!canAttachArtifactView(aid, userId, req)) {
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

      if (req.body?.proof) {
        const ver = verifyRestPostProof(
          req.body.proof,
          effectiveFinalContent || "",
          existingPost.author_id,
          database,
          req.body.proof_payload,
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
            ver.payload || { content: effectiveFinalContent, created_at: req.body.proof.created },
          ),
          proofJson: JSON.stringify(req.body.proof),
          keyId: ver.keyId ?? null,
        });

        mergedMetadata["proof"] = req.body.proof;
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

      database.updatePost(postId, {
        content: content ?? existingPost.content,
        artifactViewId: artifact_view_id,
        metadata: mergedMetadata,
        replyVisibility: reply_visibility ?? existingPost.reply_visibility,
        contentWarning: effectiveContentWarning,
      });
      database.syncPostCitations(postId, content ?? existingPost.content);

      const updatedPost = database.getPost(postId, userId);

      // Asynchronously broadcast ActivityPub Update to remote followers and relays
      setTimeout(() => {
        (async () => {
          try {
            if (isFederationDisabled(database.getInstanceSettings())) return;
            const fullAuthor = database.getUserFederationInfo(existingPost.author_id);
            if (!fullAuthor?.actor_url) return;

            const remoteFollowers = database.getRemoteFollowersInboxes(existingPost.author_id);
            const activeRelays = database.listFederationRelays().filter((r) => r.state === "accepted");
            const apPostId = existingPost.ap_id || `${fullAuthor.actor_url}/posts/${postId}`;

            const { buildAddressingForVisibility, serializeArtifactAttachment } = await import("./federation.js");
            const addressing = buildAddressingForVisibility(
              (updatedPost?.visibility as PostVisibility) || "public",
              fullAuthor.actor_url,
              [],
            );

            if (
              remoteFollowers.length > 0 ||
              (activeRelays.length > 0 && (updatedPost?.visibility || "public") === "public")
            ) {
              const noteObject: Record<string, unknown> = {
                id: apPostId,
                type: updatedPost?.poll ? "Question" : "Note",
                published: existingPost.created_at
                  ? new Date(existingPost.created_at).toISOString()
                  : new Date().toISOString(),
                updated: new Date().toISOString(),
                attributedTo: fullAuthor.actor_url,
                content: updatedPost?.content || "",
                to: addressing.to,
                cc: addressing.cc,
              };

              if (effectiveContentWarning) {
                noteObject["summary"] = effectiveContentWarning;
              }

              if (updatedPost?.poll) {
                const optionItems = updatedPost.poll.options.map((opt) => ({
                  type: "Note",
                  name: opt.title,
                  replies: {
                    type: "Collection",
                    totalItems: opt.votes_count,
                  },
                }));
                noteObject[updatedPost.poll.multiple ? "anyOf" : "oneOf"] = optionItems;
                if (updatedPost.poll.expires_at) {
                  noteObject["endTime"] = updatedPost.poll.expires_at;
                }
              }

              if (mergedMetadata["proof"]) {
                noteObject["proof"] = mergedMetadata["proof"];
              } else {
                attachPostProofToNote(postId, noteObject, database);
              }

              const allArtifactIds = Array.from(
                new Set(
                  [artifact_view_id, ...(notebookMeta?.artifactIds || [])]
                    .filter(
                      (aid): aid is string | number =>
                        aid !== undefined && aid !== null && String(aid).trim().length > 0,
                    )
                    .map((aid) => String(aid).trim()),
                ),
              );
              if (allArtifactIds.length > 0) {
                const publicUrl = process.env["PUBLIC_URL"] || "https://hub.modelscript.org";
                const attachments = allArtifactIds
                  .map((aid) => {
                    const artifact = database.getArtifactView(aid);
                    return serializeArtifactAttachment(artifact, publicUrl);
                  })
                  .filter(Boolean);
                if (attachments.length > 0) {
                  noteObject["attachment"] = attachments;
                }
              }

              const hasProof = Boolean(noteObject["proof"]);
              const updateActivity = {
                "@context": [
                  "https://www.w3.org/ns/activitystreams",
                  ...(hasProof ? ["https://w3id.org/security/data-integrity/v1"] : []),
                  {
                    modelscript: "https://hub.modelscript.org/ns#",
                    viewType: "modelscript:viewType",
                    viewConfig: "modelscript:viewConfig",
                    sourceType: "modelscript:sourceType",
                  },
                ],
                id: `${apPostId}#updates/${Date.now()}`,
                type: "Update",
                actor: fullAuthor.actor_url,
                published: new Date().toISOString(),
                to: addressing.to,
                cc: addressing.cc,
                object: noteObject,
              };

              const { FederationWorker } = await import("../services/federation-worker.js");
              const fedWorker = worker || new FederationWorker(database);
              fedWorker.enqueueActivityBroadcast(updateActivity, existingPost.author_id);
            }
          } catch (err) {
            console.error("Failed to broadcast ActivityPub update", err);
          }
        })();
      }, 0);

      res.json({ post: updatedPost });
    } catch (err: unknown) {
      console.error("PUT /posts/:id error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to update post") });
    }
  };

  router.put("/posts/:id", requireAuth, handleUpdatePost);
  router.patch("/posts/:id", requireAuth, handleUpdatePost);

  /**
   * GET /api/v1/social/posts/:id/revisions
   * Retrieves revision evidence history for a post.
   */
  router.get("/posts/:id/revisions", optionalAuth, (req: Request, res: Response): void => {
    const postId = String(req.params["id"] || "");
    const post = database.getPost(postId, req.user?.id);
    if (!post) {
      res.status(404).json({ error: "Post not found" });
      return;
    }
    if (!canViewPost(post, req)) {
      res.status(403).json({ error: "Forbidden: You do not have permission to view this post's revisions" });
      return;
    }

    const revisions = database.listSignedPostEvidence(postId).map((r) => {
      let parsedPayload: unknown = null;
      let parsedProof: unknown = null;
      try {
        parsedPayload = JSON.parse(r.payload_json);
      } catch {
        // Leave parsedPayload null when stored JSON is malformed
      }
      try {
        parsedProof = JSON.parse(r.proof_json);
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

    res.json({
      postId,
      currentRev: revisions.length > 0 ? revisions[revisions.length - 1]!.rev : 1,
      revisions,
    });
  });

  /**
   * DELETE /api/v1/social/posts/:id
   */
  router.delete("/posts/:id", requireAuth, async (req: Request, res: Response) => {
    const postId = String(req.params["id"] || "");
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

      // Outbound ActivityPub Delete Tombstone
      if (deleteResult.apId && deleteResult.authorId) {
        const fullAuthor = database.getUserFederationInfo(deleteResult.authorId);
        if (fullAuthor?.actor_url) {
          const tombstoneActivity = {
            "@context": "https://www.w3.org/ns/activitystreams",
            id: `${deleteResult.apId}#delete`,
            type: "Delete",
            actor: fullAuthor.actor_url,
            to: ["https://www.w3.org/ns/activitystreams#Public"],
            cc: [`${fullAuthor.actor_url}/followers`],
            object: {
              id: deleteResult.apId,
              type: "Tombstone",
            },
          };

          const { FederationWorker } = await import("../services/federation-worker.js");
          const fedWorker = worker || new FederationWorker(database);
          fedWorker.enqueueActivityBroadcast(tombstoneActivity, deleteResult.authorId);
        }
      }

      res.json({ success: true, postId });
    } catch (err: unknown) {
      console.error("DELETE /posts/:id error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to delete post") });
    }
  });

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
    if (!canViewPost(post, req)) {
      res.status(403).send("Forbidden: Post is not visible");
      return;
    }

    const brandName = settings.instanceName || "ModelScript Network";
    const host = `${req.protocol}://${req.get("host") || "modelscript.net"}`;
    const postUrl = `${host}/p/${postId}`;
    const oembedUrl = `${host}/api/v1/oembed?url=${encodeURIComponent(postUrl)}&format=json`;
    const title = post.title || post.content?.slice(0, 60) || `${brandName} Engineering Simulation`;
    const description =
      post.content?.slice(0, 200) ||
      `Interactive physical modeling and simulation on ${brandName} (powered by ModelScript)`;
    const author = post.display_name || post.username || `${brandName} Engineer`;
    const thumb = post.thumbnail_url || `${host}/api/v1/artifacts/default-thumb.webp`;

    const escapeHtml = (str: string) =>
      str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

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

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", isCorporateOrAirgapTier(settings) ? "private, no-store" : "public, max-age=3600");
    res.send(html);
  });

  /**
   * GET /api/v1/social/posts/:id
   */
  router.get("/posts/:id", optionalAuth, (req: Request, res: Response): void => {
    const postId = String(req.params["id"] || "");
    const userAgent = req.headers["user-agent"] || "";
    const isBot = /bot|spider|crawl|facebookexternalhit|whatsapp|slackbot|discordbot|twitterbot/i.test(userAgent);

    if (isBot || req.query["format"] === "html") {
      res.redirect(302, `/api/v1/social/posts/${postId}/card`);
      return;
    }

    const currentUserId = req.user?.id;
    try {
      const post = database.getPost(postId, currentUserId);
      if (!post || !isPostLanguageAllowed(post, featureFlagService, req.user)) {
        res.status(404).json({ error: "Post not found" });
        return;
      }

      if (!canViewPost(post, req)) {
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
      res.json({ post: filtered[0] ?? post });
    } catch {
      res.status(500).json({ error: "Failed to fetch post" });
    }
  });

  /**
   * POST /api/v1/social/posts/:id/view
   */
  router.post("/posts/:id/view", optionalAuth, (req: Request, res: Response) => {
    const postId = String(req.params["id"] || "");
    if (!postId || !postId.trim()) {
      res.status(400).json({ error: "Invalid post ID" });
      return;
    }
    try {
      const ua = req.headers["user-agent"] as string | undefined;
      if (locationService.isBotUserAgent(ua)) {
        res.json({ success: true, counted: false, ignored: "bot" });
        return;
      }

      if (!locationService.checkAndMarkUniqueHit(req, `post:${postId}`)) {
        res.json({ success: true, counted: false, deduplicated: true });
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
      res.json({ success: true, counted: true });
    } catch {
      res.status(500).json({ error: "Failed to increment view" });
    }
  });

  /**
   * GET /api/v1/social/posts/:id/analytics
   */
  router.get("/posts/:id/analytics", optionalAuth, (req: Request, res: Response) => {
    const postId = String(req.params["id"] || "");
    try {
      const post = database.getPost(postId, req.user?.id);
      if (!post) {
        res.status(404).json({ error: "Post not found" });
        return;
      }
      if (!canViewPost(post, req)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      const locationStats = database.getPostLocationStats(postId);
      const regionStats = database.getPostRegionStats(postId);
      res.json({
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
  });
  /**
   * GET /api/v1/social/posts/:id/replies
   */
  router.get("/posts/:id/replies", optionalAuth, (req: Request, res: Response) => {
    const postId = String(req.params["id"] || "");
    const currentUserId = req.user?.id;
    const limit = Math.min(200, Math.max(1, Number(req.query["limit"]) || 50));
    try {
      const posts = database.getReplies(postId, currentUserId, limit);
      res.json({
        posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user) && canViewPost(p, req)),
      });
    } catch {
      res.status(500).json({ error: "Failed to fetch replies" });
    }
  });

  /**
   * GET /api/v1/social/posts/:id/parents
   */
  router.get("/posts/:id/parents", optionalAuth, (req: Request, res: Response) => {
    const postId = String(req.params["id"] || "");
    const currentUserId = req.user?.id;
    try {
      const targetPost = database.getPost(postId, currentUserId);
      if (targetPost && !canViewPost(targetPost, req)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      const posts = database.getPostParents(postId, currentUserId);
      res.json({
        posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user) && canViewPost(p, req)),
      });
    } catch {
      res.status(500).json({ error: "Failed to fetch parents" });
    }
  });

  /**
   * GET /api/v1/social/timeline
   */
  router.get("/timeline", requireAuth, (req: Request, res: Response) => {
    const userId = req.user!.id;
    const limit = clampLimit(req.query["limit"], 20, 100);
    const offset = clampOffset(req.query["offset"]);
    const artifactType = (req.query["artifactType"] as string) || undefined;
    const tag = (req.query["tag"] as string) || undefined;
    try {
      const posts = database.getHomeTimeline(userId, limit, offset, artifactType, tag);
      res.json({ posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
    } catch {
      res.status(500).json({ error: "Failed to get timeline" });
    }
  });

  /**
   * GET /api/v1/social/timeline/following
   */
  router.get("/timeline/following", requireAuth, (req: Request, res: Response) => {
    const userId = req.user!.id;
    const limit = clampLimit(req.query["limit"], 20, 100);
    const sort = req.query["sort"] as string;
    const offset = clampOffset(req.query["offset"]);
    const artifactType = (req.query["artifactType"] as string) || undefined;
    const tag = (req.query["tag"] as string) || undefined;
    try {
      const posts = database.getFollowingTimeline(userId, limit, sort, offset, artifactType, tag);
      res.json({ posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
    } catch {
      res.status(500).json({ error: "Failed to get following timeline" });
    }
  });

  /**
   * GET /api/v1/social/timeline/federated
   */
  router.get("/timeline/federated", optionalAuth, (req: Request, res: Response) => {
    const currentUserId = req.user?.id;
    if (!database.getInstanceSettings().federatedTimelinePublic && !currentUserId) {
      res.status(401).json({ error: "Authentication required to view federated timeline on this instance" });
      return;
    }
    const limit = clampLimit(req.query["limit"], 20, 100);
    const offset = clampOffset(req.query["offset"]);
    const artifactType = (req.query["artifactType"] as string) || undefined;
    const tag = (req.query["tag"] as string) || undefined;
    try {
      const posts = database.getFederatedTimeline(currentUserId, limit, offset, artifactType, tag);
      res.json({ posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
    } catch {
      res.status(500).json({ error: "Failed to get federated timeline" });
    }
  });

  /**
   * GET /api/v1/social/explore
   */
  router.get("/explore", optionalAuth, (req: Request, res: Response) => {
    const currentUserId = req.user?.id;
    const limit = clampLimit(req.query["limit"], 20, 100);
    const offset = clampOffset(req.query["offset"]);
    const artifactType = (req.query["artifactType"] as string) || undefined;
    const tag = (req.query["tag"] as string) || undefined;
    const q = (req.query["q"] as string) || undefined;
    try {
      const posts = database.getExploreTimeline(currentUserId, limit, offset, artifactType, tag, q);
      res.json({ posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
    } catch {
      res.status(500).json({ error: "Failed to get explore timeline" });
    }
  });

  /**
   * GET /api/v1/social/users/:username/posts
   */
  router.get("/users/:username/posts", optionalAuth, (req: Request, res: Response) => {
    const rawUsername = req.params["username"] as string;
    const username = rawUsername?.startsWith("@") ? rawUsername.slice(1) : rawUsername;
    const currentUserId = req.user?.id;
    const limit = Math.min(Math.max(Number(req.query["limit"]) || 20, 1), 500);
    const type = req.query["type"] as string | undefined;

    const targetUser = database.getUserByUsername(username);
    if (targetUser && currentUserId && targetUser.id !== currentUserId) {
      if (
        database.isUserBlocked(targetUser.id, currentUserId) ||
        database.isUserBlocked(currentUserId, targetUser.id)
      ) {
        res.json({ posts: [] });
        return;
      }
    }

    try {
      const posts = database.getUserTimeline(username, currentUserId, limit, type);
      res.json({ posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
    } catch {
      res.status(500).json({ error: "Failed to get user timeline" });
    }
  });

  /**
   * POST /api/v1/social/posts/:id/like
   */
  router.post("/posts/:id/like", requireAuth, (req: Request, res: Response) => {
    const userId = req.user!.id;
    const postId = String(req.params["id"] || "");
    const post = database.getPost(postId);
    if (!post) {
      res.status(404).json({ error: "Post not found" });
      return;
    }
    if (!canViewPost(post, req)) {
      res.status(403).json({ error: "Forbidden: You do not have permission to view or like this post" });
      return;
    }
    if (database.isUserBlocked(post.author_id, userId) || database.isUserBlocked(userId, post.author_id)) {
      res.status(403).json({ error: "Cannot interact with this post due to block relationship" });
      return;
    }
    try {
      const liked = database.toggleLike(userId, postId);
      res.json({ liked });
    } catch {
      res.status(500).json({ error: "Failed to toggle like" });
    }
  });

  /**
   * POST /api/v1/social/posts/:id/bookmark
   */
  router.post("/posts/:id/bookmark", requireAuth, (req: Request, res: Response) => {
    const userId = req.user!.id;
    const postId = String(req.params["id"] || "");
    const post = database.getPost(postId);
    if (!post) {
      res.status(404).json({ error: "Post not found" });
      return;
    }
    if (!canViewPost(post, req)) {
      res.status(403).json({ error: "Forbidden: You do not have permission to view or bookmark this post" });
      return;
    }
    if (database.isUserBlocked(post.author_id, userId) || database.isUserBlocked(userId, post.author_id)) {
      res.status(403).json({ error: "Cannot interact with this post due to block relationship" });
      return;
    }
    try {
      const bookmarked = database.toggleBookmark(userId, postId);
      res.json({ bookmarked });
    } catch {
      res.status(500).json({ error: "Failed to toggle bookmark" });
    }
  });

  /**
   * POST /api/v1/social/posts/:id/repost
   */
  router.post("/posts/:id/repost", requireAuth, (req: Request, res: Response) => {
    const userId = req.user!.id;
    const postId = String(req.params["id"] || "");
    const post = database.getPost(postId);
    if (!post) {
      res.status(404).json({ error: "Post not found" });
      return;
    }
    if (!canViewPost(post, req)) {
      res.status(403).json({ error: "Forbidden: You do not have permission to view or repost this post" });
      return;
    }
    if (post.visibility === "direct" || post.visibility === "followers") {
      res.status(403).json({ error: "Cannot publicly repost a private or direct post" });
      return;
    }
    if (database.isUserBlocked(post.author_id, userId) || database.isUserBlocked(userId, post.author_id)) {
      res.status(403).json({ error: "Cannot interact with this post due to block relationship" });
      return;
    }
    try {
      const reposted = database.toggleRepost(userId, postId);
      res.json({ reposted });
    } catch {
      res.status(500).json({ error: "Failed to toggle repost" });
    }
  });

  /**
   * POST /api/v1/social/posts/:id/report
   * Allows users to report abusive posts, illegal content, or copyright violations
   */
  router.post("/posts/:id/report", requireAuth, (req: Request, res: Response) => {
    const reporterId = req.user!.id;
    const postId = String(req.params["id"] || "");
    const { reason, details, forwardFederatedFlag, ruleIds, rule_ids, category } = req.body;

    if (!reason || typeof reason !== "string") {
      res.status(400).json({ error: "Report reason is required" });
      return;
    }

    try {
      const post = database.getPost(postId, reporterId);
      if (!post) {
        res.status(404).json({ error: "Post not found" });
        return;
      }

      const rawRuleIds = Array.isArray(ruleIds) ? ruleIds : Array.isArray(rule_ids) ? rule_ids : undefined;

      const report = database.createContentReport(reporterId, {
        postId,
        targetUserId: post.author_id,
        targetType: "post",
        targetResourceId: String(postId),
        reason,
        details,
        ruleIds: rawRuleIds ? rawRuleIds.map(Number).filter(Number.isFinite) : undefined,
        category: typeof category === "string" ? category : undefined,
      });

      let federatedFlagQueued = false;
      if (forwardFederatedFlag && !isFederationDisabled(database.getInstanceSettings())) {
        const fedInfo = database.getUserFederationInfo(post.author_id);
        const remoteDomain =
          fedInfo?.remote_domain ||
          (post.username && post.username.includes("@") ? post.username.split("@").pop() : undefined);
        if (remoteDomain) {
          const baseUrl = process.env["PUBLIC_URL"] || "https://hub.modelscript.org";
          const flagId = `${baseUrl}/flags/${report.id}-${Date.now()}`;
          const targetInbox = fedInfo?.inbox_url || `https://${remoteDomain}/inbox`;
          const targetObjects: string[] = [];
          if (fedInfo?.actor_url) targetObjects.push(fedInfo.actor_url);
          if (post.ap_id) targetObjects.push(post.ap_id);
          const flagActivity = {
            "@context": "https://www.w3.org/ns/activitystreams",
            id: flagId,
            type: "Flag",
            actor: `${baseUrl}/actor`,
            object: targetObjects.length === 1 ? targetObjects[0] : targetObjects,
            content: `${reason}${details ? `: ${details}` : ""}`,
          };
          database.enqueueFederationDelivery("Flag", flagId, flagActivity, targetInbox, remoteDomain);
          federatedFlagQueued = true;
        }
      }

      database.logAudit({
        actorId: reporterId,
        action: "post_reported",
        resourceType: "post",
        resourceId: String(postId),
        ipAddress: (req.headers["x-forwarded-for"] as string) || req.ip,
        details: { reason, details, reportId: report.id, federatedFlagQueued },
      });

      res.status(201).json({
        success: true,
        reportId: report.id,
        status: report.status,
        federatedFlagQueued,
        message: "Report submitted successfully. Content will be reviewed by moderation.",
      });
    } catch (err: unknown) {
      console.error("POST /posts/:id/report error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to submit report") });
    }
  });

  /**
   * POST /api/v1/social/reports
   * Universal abuse/violation report intake for packages, repositories, posts, or users
   */
  router.post("/reports", requireAuth, (req: Request, res: Response) => {
    const reporterId = req.user!.id;
    const { targetType, targetResourceId, postId, targetUserId, reason, details, ruleIds, rule_ids, category } =
      req.body || {};

    if (!reason || typeof reason !== "string") {
      res.status(400).json({ error: "Report reason is required" });
      return;
    }

    const allowedTargetTypes = new Set(["post", "user", "package", "repo"]);
    const resolvedTargetType =
      typeof targetType === "string" && allowedTargetTypes.has(targetType) ? targetType : "package";

    try {
      const rawRuleIds = Array.isArray(ruleIds) ? ruleIds : Array.isArray(rule_ids) ? rule_ids : undefined;

      const report = database.createContentReport(reporterId, {
        postId: typeof postId === "number" ? postId : undefined,
        targetUserId: typeof targetUserId === "number" ? targetUserId : undefined,
        targetType: resolvedTargetType,
        targetResourceId: targetResourceId != null ? String(targetResourceId) : undefined,
        reason,
        details: typeof details === "string" ? details : undefined,
        ruleIds: rawRuleIds ? rawRuleIds.map(Number).filter(Number.isFinite) : undefined,
        category: typeof category === "string" ? category : undefined,
      });

      database.logAudit({
        actorId: reporterId,
        action: `${resolvedTargetType}_reported`,
        resourceType: resolvedTargetType,
        resourceId: targetResourceId != null ? String(targetResourceId) : String(postId ?? targetUserId ?? report.id),
        ipAddress: (req.headers["x-forwarded-for"] as string) || req.ip,
        details: { reason, details, targetType: resolvedTargetType, targetResourceId, reportId: report.id },
      });

      res.status(201).json({
        success: true,
        reportId: report.id,
        status: report.status,
        targetType: resolvedTargetType,
      });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to submit resource report") });
    }
  });

  /**
   * GET /api/v1/social/posts/:id/quotes
   */
  router.get("/posts/:id/quotes", optionalAuth, (req: Request, res: Response) => {
    const postId = String(req.params["id"] || "");
    const userId = req.user?.id;
    try {
      const targetPost = database.getPost(postId, userId);
      if (targetPost && !canViewPost(targetPost, req)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      const quotes = database
        .getQuotes(postId, userId)
        .filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user) && canViewPost(p, req));
      res.json({ quotes, posts: quotes });
    } catch (err: unknown) {
      console.error("GET /posts/:id/quotes error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch quotes") });
    }
  });

  /**
   * GET /api/v1/social/posts/:id/reposts
   */
  router.get("/posts/:id/reposts", optionalAuth, (req: Request, res: Response) => {
    const postId = String(req.params["id"] || "");
    const userId = req.user?.id;
    try {
      const targetPost = database.getPost(postId, userId);
      if (targetPost && !canViewPost(targetPost, req)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      const reposts = database
        .getReposts(postId, userId)
        .filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user) && canViewPost(p, req));
      res.json({ reposts, posts: reposts });
    } catch (err: unknown) {
      console.error("GET /posts/:id/reposts error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch reposts") });
    }
  });

  /**
   * GET /api/v1/social/artifact-views/:id
   */
  router.get("/artifact-views/:id", optionalAuth, (req: Request, res: Response) => {
    const id = String(req.params["id"] || "");
    try {
      const embedToken =
        (typeof req.query["embed_token"] === "string" ? req.query["embed_token"] : undefined) ||
        (typeof req.headers["x-embed-token"] === "string" ? req.headers["x-embed-token"] : undefined);

      if (embedToken) {
        const verification = verifySignedEmbedToken(embedToken, String(id), req.headers.origin);
        if (!verification.valid) {
          res.status(403).json({ error: verification.reason || "Invalid embed token" });
          return;
        }
      }

      const artifactView = database.getArtifactView(id);
      if (!artifactView) {
        res.status(404).json({ error: "Artifact view not found" });
        return;
      }

      const isMsx =
        artifactView.view_type?.toLowerCase() === "modelscript" ||
        artifactView.view_type?.toLowerCase() === "msx" ||
        artifactView.title?.toLowerCase().includes(".msx") ||
        (typeof artifactView.view_config === "string" &&
          (artifactView.view_config.includes('"language":"modelscript"') ||
            artifactView.view_config.includes('"dialect":"msx"')));
      if (
        isMsx &&
        featureFlagService &&
        !featureFlagService.isEnabled("lang_modelscript", req.user) &&
        !featureFlagService.isEnabled("lang_modelscript_msx", req.user)
      ) {
        res.status(404).json({ error: "Artifact view not found" });
        return;
      }

      // Enforce private artifact visibility unless owner, admin, or valid embed_token
      let isPrivate = false;
      try {
        const cfg =
          typeof artifactView.view_config === "string"
            ? (JSON.parse(artifactView.view_config) as Record<string, unknown>)
            : (artifactView.view_config as Record<string, unknown> | undefined);
        if (cfg && (cfg["private"] === true || cfg["visibility"] === "private")) {
          isPrivate = true;
        }
      } catch {
        // Treat malformed view_config as non-private
      }

      const ownerId = artifactView.creator_id ?? artifactView.author_id;
      const isOwnerOrAdmin = Boolean(req.user && (req.user.id === ownerId || req.user.role === "admin"));
      if (isPrivate && !isOwnerOrAdmin && !embedToken) {
        res.status(403).json({ error: "Forbidden: Private artifact requires authentication or a signed embed token" });
        return;
      }

      res.json({ artifactView });
    } catch {
      res.status(500).json({ error: "Failed to fetch artifact view" });
    }
  });

  /**
   * PUT /api/v1/social/artifact-views/:id/thumbnail
   */
  router.put("/artifact-views/:id/thumbnail", optionalAuth, async (req: Request, res: Response): Promise<void> => {
    const rawId = req.params["id"];
    const id = Number(Array.isArray(rawId) ? rawId[0] : rawId);
    if (!id || isNaN(id)) {
      res.status(400).json({ error: "Invalid artifact ID" });
      return;
    }

    const { dataUrl, image } = req.body;
    const rawData = dataUrl || image;
    if (!rawData || typeof rawData !== "string") {
      res.status(400).json({ error: "dataUrl or image string is required" });
      return;
    }
    if (rawData.length > 3 * 1024 * 1024) {
      res.status(413).json({ error: "Thumbnail payload exceeds maximum allowed size (2 MB)" });
      return;
    }

    try {
      if (!req.user && process.env["NODE_ENV"] === "production") {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const artifact = database.getArtifactView(id);
      if (!artifact) {
        res.status(404).json({ error: "Artifact view not found" });
        return;
      }

      const ownerId = artifact.creator_id ?? artifact.author_id;
      const isAdmin = req.user?.role === "admin" || req.user?.accountType === "admin";
      if (req.user && ownerId && ownerId !== req.user.id && !isAdmin) {
        res.status(403).json({ error: "Forbidden: Not the owner of this artifact view" });
        return;
      }

      // If the artifact already has an official vector SVG thumbnail, protect it from being clobbered by a raster canvas capture
      if (
        artifact.thumbnail_url &&
        typeof artifact.thumbnail_url === "string" &&
        artifact.thumbnail_url.endsWith(".svg")
      ) {
        res.json({
          success: true,
          thumbnailUrl: artifact.thumbnail_url,
          message: "Official vector SVG thumbnail preserved.",
        });
        return;
      }

      // Extract base64 and restrict extension to safe raster formats
      const matches = rawData.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
      const rawExt = matches ? (matches[1] === "jpeg" ? "jpg" : matches[1]!.toLowerCase()) : "webp";
      const allowedExts = new Set(["png", "jpg", "webp", "gif"]);
      const ext = allowedExts.has(rawExt) ? rawExt : "webp";
      const base64Data = matches ? matches[2]! : rawData.replace(/^data:.*?;base64,/, "");
      const buffer = Buffer.from(base64Data, "base64");
      if (buffer.length > 2 * 1024 * 1024) {
        res.status(413).json({ error: "Decoded thumbnail exceeds maximum allowed size (2 MB)" });
        return;
      }

      const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public/thumbnails");
      if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
      }

      const filename = `artifact_${id}_thumb_${Date.now()}.${ext}`;
      const filePath = path.join(outDir, filename);
      fs.writeFileSync(filePath, buffer);

      const thumbnailUrl = `/thumbnails/${filename}`;
      database.updateArtifactThumbnail(id, thumbnailUrl);

      res.json({ success: true, thumbnailUrl });
    } catch (err: unknown) {
      console.error("[socialRouter] Error saving artifact thumbnail:", err);
      res.status(500).json({ error: "Failed to save thumbnail" });
    }
  });

  async function enrichInlineArtifactConfig(
    artifactType: string,
    rawViewConfig: unknown,
    title?: string,
  ): Promise<{ viewConfigStr: string; thumbnailUrl?: string | undefined }> {
    let parsed: Record<string, unknown> = {};
    if (typeof rawViewConfig === "string") {
      try {
        parsed = JSON.parse(rawViewConfig) as Record<string, unknown>;
      } catch {
        return { viewConfigStr: rawViewConfig };
      }
    } else if (rawViewConfig && typeof rawViewConfig === "object") {
      parsed = { ...(rawViewConfig as Record<string, unknown>) };
    }

    const inlineCode =
      typeof parsed["code"] === "string"
        ? parsed["code"]
        : typeof parsed["modelicaCode"] === "string"
          ? parsed["modelicaCode"]
          : typeof parsed["source"] === "string"
            ? parsed["source"]
            : "";

    let thumbnailUrl: string | undefined =
      typeof parsed["thumbnailUrl"] === "string" ? parsed["thumbnailUrl"] : undefined;

    if (inlineCode.trim().length > 0 && !parsed["svg"] && artifactType) {
      const uploadDir =
        process.env["UPLOAD_DIR"] ||
        (process.env["DATA_DIR"]
          ? path.join(process.env["DATA_DIR"], "uploads")
          : path.resolve(process.cwd(), "data", "uploads"));
      try {
        if (!fs.existsSync(uploadDir)) {
          fs.mkdirSync(uploadDir, { recursive: true });
        }
        const tempName = `inline-${Date.now()}-${Math.round(Math.random() * 1e9)}.txt`;
        const tempPath = path.join(uploadDir, tempName);
        fs.writeFileSync(tempPath, inlineCode, "utf-8");
        try {
          const parsedTitle = typeof parsed["title"] === "string" ? parsed["title"] : undefined;
          const rawDialect = typeof parsed["dialect"] === "string" ? parsed["dialect"].toLowerCase().trim() : "";
          const effectiveType =
            artifactType === "modelscript" || artifactType === "polyglot-modelscript"
              ? !rawDialect || rawDialect === "modelica"
                ? "modelica-diagram"
                : rawDialect
              : artifactType;
          const preprocessed = await pregenerateServerSvgThumbnail(
            tempPath,
            effectiveType,
            title || parsedTitle || "model",
            uploadDir,
            {
              primaryClass: typeof parsed["primaryClass"] === "string" ? parsed["primaryClass"] : undefined,
              dependencies: Array.isArray(parsed["dependencies"])
                ? (parsed["dependencies"] as Array<{ name: string; version: string }>)
                : undefined,
            },
          );
          if (preprocessed.viewConfigAdditions) {
            parsed = { ...preprocessed.viewConfigAdditions, ...parsed };
          }
          if (preprocessed.svg) {
            parsed["svg"] = preprocessed.svg;
          }
          if (preprocessed.metadata) {
            const existingMeta =
              typeof parsed["metadata"] === "object" && parsed["metadata"] !== null
                ? (parsed["metadata"] as Record<string, unknown>)
                : {};
            parsed["metadata"] = { ...existingMeta, ...preprocessed.metadata };
          }
          if (preprocessed.thumbnailUrl) {
            thumbnailUrl = preprocessed.thumbnailUrl;
            parsed["thumbnailUrl"] = preprocessed.thumbnailUrl;
            parsed["thumbnail_url"] = preprocessed.thumbnailUrl;
          }
        } finally {
          try {
            if (fs.existsSync(tempPath)) {
              fs.unlinkSync(tempPath);
            }
          } catch {
            // ignore cleanup error
          }
        }
      } catch (err) {
        console.warn("[socialRouter] Inline SVG pre-generation skipped:", err);
      }
    }

    return {
      viewConfigStr: JSON.stringify(parsed),
      thumbnailUrl,
    };
  }

  /**
   * GET /api/v1/social/artifact-views?mine=1&types=cad-step,step&limit=50
   * Lists the caller's own artifact views (metadata only) so composers can link to them.
   */
  router.get("/artifact-views", requireAuth, (req: Request, res: Response): void => {
    try {
      const types =
        typeof req.query["types"] === "string"
          ? req.query["types"]
              .split(",")
              .map((t) => t.trim().toLowerCase())
              .filter(Boolean)
          : [];
      const rawLimit = Number(req.query["limit"] ?? 50);
      const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, rawLimit)) : 50;
      const rows = database.listArtifactViewsByCreator(req.user!.id, types, limit);
      res.json({ items: rows });
    } catch {
      res.status(500).json({ error: "Failed to list artifact views" });
    }
  });

  /**
   * POST /api/v1/social/artifact-views
   */
  router.post("/artifact-views", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const userId = req.user!.id;
    const { artifact_type, view_config, title } = req.body;
    try {
      const { viewConfigStr, thumbnailUrl } = await enrichInlineArtifactConfig(artifact_type, view_config, title);
      const id = database.createArtifactView(userId, artifact_type, "upload", viewConfigStr, title, thumbnailUrl);

      // Asynchronously trigger thumbnail generation if applicable
      if (["simulation-result", "fea-result", "cfd-result", "cad-step", "cad_step"].includes(artifact_type)) {
        generateThumbnail(id).catch((err) => console.error("Error triggering thumbnail generation:", err));
      }

      res.status(201).json({ id, thumbnail_url: thumbnailUrl || null });
    } catch {
      res.status(500).json({ error: "Failed to create artifact view" });
    }
  });

  /**
   * PUT /api/v1/social/artifact-views/:id
   */
  router.put("/artifact-views/:id", requireAuth, async (req: Request, res: Response): Promise<void> => {
    const rawId = req.params["id"];
    const id = Number(Array.isArray(rawId) ? rawId[0] : rawId);
    if (!id || isNaN(id)) {
      res.status(400).json({ error: "Invalid artifact ID" });
      return;
    }

    try {
      const existing = database.getArtifactView(id);
      if (!existing) {
        res.status(404).json({ error: "Artifact view not found" });
        return;
      }

      const ownerId = existing.creator_id ?? existing.author_id;
      if (req.user && ownerId && ownerId !== req.user.id && req.user.role !== "admin") {
        res.status(403).json({ error: "Forbidden: Not the owner of this artifact view" });
        return;
      }

      const { view_config, viewConfig, artifact_type, title } = req.body;
      const rawConfig = view_config !== undefined ? view_config : viewConfig;
      if (rawConfig === undefined) {
        res.status(400).json({ error: "view_config is required" });
        return;
      }

      const effectiveType = artifact_type || existing.view_type || "modelica-code";
      const effectiveTitle = title || existing.title || "Model";

      const { viewConfigStr, thumbnailUrl } = await enrichInlineArtifactConfig(
        effectiveType,
        rawConfig,
        effectiveTitle,
      );

      database.updateArtifactViewConfig(id, viewConfigStr, effectiveTitle);
      if (thumbnailUrl) {
        database.updateArtifactThumbnail(id, thumbnailUrl);
      }

      const updated = database.getArtifactView(id);
      res.json({ id, artifactView: updated });
    } catch (err) {
      console.error("[socialRouter] Error updating artifact view:", err);
      res.status(500).json({ error: "Failed to update artifact view" });
    }
  });

  /**
   * POST /api/v1/social/artifact-views/from-hpc-job
   */
  router.post("/artifact-views/from-hpc-job", optionalAuth, (req: Request, res: Response) => {
    if (!req.user && process.env["NODE_ENV"] === "production") {
      return res.status(401).json({ error: "Authentication required" });
    }
    const userId = req.user?.id || 1;
    const { jobId, colormap, activeField, title } = req.body;

    if (!jobId) {
      return res.status(400).json({ error: "Missing required jobId parameter" });
    }

    try {
      const job = database.getJob(Number(jobId));
      if (req.user && job && job.user_id && job.user_id !== req.user.id && req.user.role !== "admin") {
        return res.status(403).json({ error: "Forbidden: Job belongs to another user" });
      }

      const result = database.createArtifactViewFromJob(userId, Number(jobId), {
        colormap,
        activeField,
        title,
      });

      // Asynchronously trigger thumbnail generation
      generateThumbnail(result.artifactId).catch((err) => console.error("Error triggering thumbnail generation:", err));

      res.status(201).json({
        id: result.artifactId,
        artifactId: result.artifactId,
        suggestedCaption: result.suggestedCaption,
        viewConfig: result.viewConfig,
      });
    } catch (err: unknown) {
      console.error("[SocialRouter] POST /artifact-views/from-hpc-job error:", err);
      res.status(500).json({
        error: err instanceof Error ? err.message : "Failed to create artifact view from HPC job",
      });
    }
    return;
  });

  /**
   * GET /api/v1/social/bookmarks
   */
  router.get("/bookmarks", requireAuth, (req: Request, res: Response) => {
    const userId = req.user!.id;
    const limit = clampLimit(req.query["limit"], 20, 100);
    try {
      const posts = database.getBookmarks(userId, limit);
      res.json({ posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
    } catch {
      res.status(500).json({ error: "Failed to fetch bookmarks" });
    }
  });

  /**
   * GET /api/v1/social/notifications
   */
  router.get("/notifications", requireAuth, (req: Request, res: Response) => {
    const userId = req.user!.id;
    const limit = clampLimit(req.query["limit"], 50, 100);
    const category = typeof req.query["category"] === "string" ? req.query["category"] : undefined;
    try {
      const notifications = database.getNotifications(userId, limit, category);
      const unreadCount = database.getUnreadNotificationCount(userId);
      res.json({ notifications, unreadCount });
    } catch {
      res.status(500).json({ error: "Failed to fetch notifications" });
    }
  });

  /**
   * POST /api/v1/social/notifications/read
   */
  router.post("/notifications/read", requireAuth, (req: Request, res: Response) => {
    const userId = req.user!.id;
    const category = typeof req.body?.category === "string" ? req.body.category : undefined;
    const rawIds =
      req.body?.ids ??
      req.body?.notification_ids ??
      (req.body?.id !== undefined
        ? [req.body.id]
        : req.body?.notification_id !== undefined
          ? [req.body.notification_id]
          : undefined);

    if (Array.isArray(rawIds) && rawIds.length > 500) {
      res.status(400).json({ error: "Batch size exceeds maximum limit of 500 notifications" });
      return;
    }

    const ids = Array.isArray(rawIds)
      ? Array.from(
          new Set(
            rawIds
              .slice(0, 100)
              .map((v: unknown) => Number(v))
              .filter((n: number) => Number.isFinite(n)),
          ),
        )
      : undefined;
    try {
      database.markNotificationsRead(userId, category, ids);
      res.json({ success: true });
    } catch {
      res.status(500).json({ error: "Failed to mark notifications read" });
    }
  });

  /**
   * POST /api/v1/social/notifications/triage
   */
  router.post("/notifications/triage", requireAuth, (req: Request, res: Response) => {
    const userId = req.user!.id;
    const category = typeof req.body?.category === "string" ? req.body.category : undefined;
    const archived = typeof req.body?.archived === "boolean" ? req.body.archived : undefined;
    const starred = typeof req.body?.starred === "boolean" ? req.body.starred : undefined;
    const read = typeof req.body?.read === "boolean" ? req.body.read : undefined;
    const rawIds =
      req.body?.ids ??
      req.body?.notification_ids ??
      (req.body?.id !== undefined
        ? [req.body.id]
        : req.body?.notification_id !== undefined
          ? [req.body.notification_id]
          : undefined);

    if (Array.isArray(rawIds) && rawIds.length > 500) {
      res.status(400).json({ error: "Batch size exceeds maximum limit of 500 notifications" });
      return;
    }

    const ids = Array.isArray(rawIds)
      ? Array.from(
          new Set(
            rawIds
              .slice(0, 100)
              .map((v: unknown) => Number(v))
              .filter((n: number) => Number.isFinite(n)),
          ),
        )
      : undefined;
    try {
      database.triageNotifications(userId, { ids, category, archived, starred, read });
      res.json({ success: true });
    } catch {
      res.status(500).json({ error: "Failed to triage notifications" });
    }
  });

  /**
   * GET /api/v1/social/trending
   */
  router.get("/trending", optionalAuth, (req: Request, res: Response) => {
    const limit = clampLimit(req.query["limit"], 10, 50);
    try {
      const topics = database.getTopTrendingTopics(limit);
      const isMsxEnabled =
        featureFlagService?.isEnabled("lang_modelscript", req.user) ||
        featureFlagService?.isEnabled("lang_modelscript_msx", req.user);
      const filtered = isMsxEnabled ? topics : topics.filter((t) => t.concept?.toLowerCase() !== "modelscript");
      res.json({ topics: filtered });
    } catch {
      res.status(500).json({ error: "Failed to fetch trending topics" });
    }
  });

  /**
   * GET /api/v1/social/topics/:concept/posts
   */
  router.get("/topics/:concept/posts", optionalAuth, (req: Request, res: Response) => {
    const concept = req.params["concept"] as string;
    const currentUserId = req.user?.id;
    const isMsx = concept.toLowerCase() === "modelscript";
    const isMsxEnabled =
      featureFlagService?.isEnabled("lang_modelscript", req.user) ||
      featureFlagService?.isEnabled("lang_modelscript_msx", req.user);
    if (isMsx && !isMsxEnabled) {
      res.json({ posts: [] });
      return;
    }
    const limit = Math.min(200, Math.max(1, Number(req.query["limit"]) || 20));
    const offset = Math.max(0, Number(req.query["offset"]) || 0);
    const artifactType = (req.query["artifactType"] as string) || undefined;
    const sort = (req.query["sort"] as string) || "recent";

    try {
      const posts = database.getTopicPosts(concept, currentUserId, limit, offset, artifactType, sort);
      res.json({ posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
    } catch {
      res.status(500).json({ error: "Failed to get topic posts" });
    }
  });

  /**
   * GET /api/v1/social/topics/:concept/related
   */
  router.get("/topics/:concept/related", optionalAuth, (req: Request, res: Response) => {
    const concept = req.params["concept"] as string;
    const limit = Math.min(Math.max(1, Number(req.query["limit"]) || 8), 25);
    try {
      const topics = database.getRelatedTopics(concept, limit);
      res.json({ topics });
    } catch {
      res.status(500).json({ error: "Failed to get related topics" });
    }
  });

  /**
   * POST /api/v1/social/feeds/subscribe
   */
  router.post("/feeds/subscribe", requireAuth, feedsGuard, async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const { url } = req.body;

    if (!url) {
      res.status(400).json({ error: "URL is required" });
      return;
    }

    try {
      let targetUrl = url;
      let customUsername: string | undefined;

      // 1. Detect if user typed @handle@youtube.com
      const handleMatch = url.match(/^(@[a-zA-Z0-9_-]+)@youtube\.com$/i);
      if (handleMatch) {
        const handle = handleMatch[1];
        try {
          const ytRes = await safePublicFetch(`https://www.youtube.com/${encodeURIComponent(handle)}`);
          const ytHtml = await ytRes.text();
          const idMatch = ytHtml.match(/channel_id=([^"&']+)/);
          if (idMatch && idMatch[1]) {
            targetUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${idMatch[1]}`;
            customUsername = `yt:channel:${idMatch[1]}`;
          } else {
            res.status(400).json({ error: "Could not find YouTube channel for that handle" });
            return;
          }
        } catch {
          res.status(500).json({ error: "Error contacting YouTube" });
          return;
        }
      } else if (url.includes("youtube.com/feeds/videos.xml?channel_id=")) {
        // 2. If they gave the URL directly, use the channel ID for the username
        const channelIdMatch = url.match(/channel_id=([^&]+)/);
        if (channelIdMatch && channelIdMatch[1]) {
          customUsername = `yt:channel:${channelIdMatch[1]}`;
        }
      } else if (url.startsWith("yt:channel:")) {
        // 3. If they directly input yt:channel:ID
        let channelId = url.replace("yt:channel:", "");
        if (channelId) {
          if (channelId.length === 22 && !channelId.startsWith("UC")) {
            channelId = `UC${channelId}`;
          }
          targetUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
          customUsername = `yt:channel:${channelId}`;
        }
      }

      // Check if it exists globally
      let feed = database.getRssFeedByUrl(targetUrl);

      if (!feed) {
        // Fetch metadata via SSRF-safe client
        const rssRes = await safePublicFetch(targetUrl, {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36",
            Accept:
              "application/rss+xml, application/rdf+xml;q=0.8, application/atom+xml;q=0.6, application/xml;q=0.4, text/xml;q=0.4, text/html;q=0.2, */*;q=0.1",
          },
        });
        if (!rssRes.ok) {
          res.status(400).json({ error: `Failed to fetch RSS feed: HTTP ${rssRes.status}` });
          return;
        }
        const rssXml = await rssRes.text();
        const parser = new Parser();
        const parsed = await parser.parseString(rssXml);

        const title = parsed.title || "Unknown Feed";
        const description = parsed.description || "";
        const siteUrl = parsed.link || targetUrl;
        let avatarUrl = parsed.image?.url;
        let safeSiteUrl: URL | null = null;
        if (!avatarUrl && siteUrl) {
          try {
            safeSiteUrl = assertSafePublicUrl(siteUrl);
          } catch {
            safeSiteUrl = null;
          }
        }
        if (safeSiteUrl) {
          try {
            const htmlRes = await safePublicFetch(safeSiteUrl.href, {
              headers: {
                "User-Agent": "Mozilla/5.0 (compatible; ModelScript/1.0)",
              },
            });
            const html = await htmlRes.text();
            const match = html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i);
            if (match && match[1]) {
              avatarUrl = match[1];
            }
          } catch (e) {
            console.error("Failed to fetch og:image for RSS avatar", e);
          }
        }
        avatarUrl = avatarUrl || "";

        const feedId = database.createRssProfile(targetUrl, title, description, siteUrl, avatarUrl, customUsername);
        void feedId;
        feed = database.getRssFeedByUrl(targetUrl);
      }

      if (feed) {
        database.subscribeToRssFeed(userId, feed.id);
      }

      // Trigger RSS worker asynchronously to fetch items right away
      import("../util/rss-worker.js")
        .then(({ processRssFeeds }) => {
          void processRssFeeds(database);
        })
        .catch(console.error);

      res.status(200).json({ success: true, feed });
    } catch (err: unknown) {
      console.error(err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to subscribe to RSS feed") });
    }
  });

  /**
   * GET /api/v1/social/feeds
   */
  router.get("/feeds", requireAuth, feedsGuard, (req: Request, res: Response) => {
    const userId = req.user!.id;
    try {
      const feeds = database.getUserRssSubscriptions(userId);
      res.json({ feeds });
    } catch {
      res.status(500).json({ error: "Failed to fetch feeds" });
    }
  });

  /**
   * DELETE /api/v1/social/feeds/:id/unsubscribe
   */
  router.delete("/feeds/:id/unsubscribe", requireAuth, feedsGuard, (req: Request, res: Response) => {
    const userId = req.user!.id;
    const feedId = Number(req.params["id"]);
    try {
      database.unsubscribeFromRssFeed(userId, feedId);
      res.json({ success: true });
    } catch {
      res.status(500).json({ error: "Failed to unsubscribe from feed" });
    }
  });

  const composerAi = new ComposerAIService(database);

  /**
   * POST /api/v1/social/ai/draft
   * Automatically drafts a post or tutorial section from an attached artifact using remote AI / domain classification.
   */
  router.post("/ai/draft", requireAuth, async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const { artifactId, artifact_id, artifactIds, artifactMeta, artifact_view, existingText, tone, isNotebook } =
      req.body as {
        artifactId?: number | string | undefined;
        artifact_id?: number | string | undefined;
        artifactIds?: (number | string)[] | undefined;
        artifactMeta?: {
          viewType?: string | undefined;
          title?: string | undefined;
          viewConfig?: Record<string, unknown> | string | undefined;
        };
        artifact_view?: Record<string, unknown> | undefined;
        existingText?: string | undefined;
        tone?: string | undefined;
        isNotebook?: boolean | undefined;
      };

    const rawArtId = artifactId ?? artifact_id;
    const resolvedArtifactId =
      rawArtId !== undefined && rawArtId !== null && String(rawArtId).trim().length > 0
        ? typeof rawArtId === "number"
          ? rawArtId
          : String(rawArtId).trim()
        : undefined;

    const resolvedMeta =
      artifactMeta ||
      (artifact_view && typeof artifact_view === "object"
        ? {
            viewType: String(artifact_view["view_type"] || artifact_view["artifact_type"] || ""),
            title: typeof artifact_view["title"] === "string" ? artifact_view["title"] : undefined,
            viewConfig: (artifact_view["view_config"] as Record<string, unknown> | string | undefined) ?? artifact_view,
          }
        : undefined);

    if (
      resolvedArtifactId === undefined &&
      (!Array.isArray(artifactIds) || artifactIds.length === 0) &&
      !resolvedMeta
    ) {
      res.status(400).json({ error: "artifactId, artifactIds, or artifactMeta is required" });
      return;
    }

    const draftCandidateIds = [
      ...(resolvedArtifactId !== undefined ? [resolvedArtifactId] : []),
      ...(Array.isArray(artifactIds) ? artifactIds.map((id) => (typeof id === "number" ? id : String(id).trim())) : []),
    ];
    for (const aid of draftCandidateIds) {
      if (!canAttachArtifactView(aid, userId, req)) {
        res.status(403).json({ error: "Forbidden: Cannot draft from another user's private artifact view" });
        return;
      }
    }

    const mappedTone: ComposerDraftTone =
      tone === "concise"
        ? "concise"
        : tone === "expand" || tone === "tutorial"
          ? "expand"
          : tone === "hashtags"
            ? "hashtags"
            : "technical";

    try {
      const result = await composerAi.draftFromArtifact({
        userId,
        artifactId: resolvedArtifactId,
        artifactIds: Array.isArray(artifactIds)
          ? artifactIds.map((id) => (typeof id === "number" ? id : String(id).trim()))
          : undefined,
        artifactMeta: resolvedMeta,
        existingText: typeof existingText === "string" ? existingText : undefined,
        tone: mappedTone,
        isNotebook: Boolean(isNotebook || tone === "tutorial"),
      });
      res.json(result);
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to draft post from artifact") });
    }
  });

  /**
   * POST /api/v1/social/ai/polish
   * Polishes, condenses, expands, or tags existing composer text using remote AI / domain classification.
   */
  router.post("/ai/polish", requireAuth, async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const { content, text, mode, artifactId, artifact_id } = req.body as {
      content?: string | undefined;
      text?: string | undefined;
      mode?: ComposerPolishMode | undefined;
      artifactId?: number | string | undefined;
      artifact_id?: number | string | undefined;
    };

    const textContent = typeof content === "string" ? content : typeof text === "string" ? text : "";

    if (!textContent.trim() && artifactId === undefined && artifact_id === undefined) {
      res.status(400).json({ error: "Text content or attached artifactId is required to polish" });
      return;
    }

    const rawPolishArtId = artifactId ?? artifact_id;
    const resolvedArtifactId =
      rawPolishArtId !== undefined && rawPolishArtId !== null && String(rawPolishArtId).trim().length > 0
        ? typeof rawPolishArtId === "number"
          ? rawPolishArtId
          : String(rawPolishArtId).trim()
        : undefined;

    if (resolvedArtifactId !== undefined && !canAttachArtifactView(resolvedArtifactId, userId, req)) {
      res.status(403).json({ error: "Forbidden: Cannot polish using another user's private artifact view" });
      return;
    }

    const validMode: ComposerPolishMode =
      mode === "concise" || mode === "expand" || mode === "hashtags" || mode === "polish" ? mode : "polish";

    try {
      const result = await composerAi.polishContent({
        userId,
        content: textContent,
        mode: validMode,
        artifactId: resolvedArtifactId,
      });
      res.json(result);
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to polish post content") });
    }
  });

  /**
   * POST /api/v1/social/posts/:id/poll/vote
   * Casts a vote on a post poll (local or federated Question)
   */
  router.post("/posts/:id/poll/vote", requireAuth, (req: Request, res: Response) => {
    const userId = req.user!.id;
    const postId = String(req.params["id"] || "");
    const rawChoices = req.body?.choices ?? (req.body?.choice !== undefined ? [req.body.choice] : []);
    const choices = Array.isArray(rawChoices) ? rawChoices.map(Number).filter(Number.isFinite) : [];

    if (choices.length === 0) {
      res.status(400).json({ error: "At least one choice index is required" });
      return;
    }

    try {
      const post = database.getPost(postId, userId);
      if (!post) {
        res.status(404).json({ error: "Post not found" });
        return;
      }
      if (!canViewPost(post, req)) {
        res.status(403).json({ error: "Forbidden: You do not have permission to vote on this post" });
        return;
      }
      if (database.isUserBlocked(post.author_id, userId) || database.isUserBlocked(userId, post.author_id)) {
        res.status(403).json({ error: "Cannot interact with this post due to block settings" });
        return;
      }

      const poll = database.votePostPoll(postId, choices, userId);

      // If this poll belongs to a remote actor, federate the vote as a Create(Note) reply with `name`
      const voterFed = database.getUserFederationInfo(userId);
      const authorFed = post ? database.getUserFederationInfo(post.author_id) : undefined;
      if (
        post?.ap_id &&
        voterFed?.actor_url &&
        authorFed?.remote_domain &&
        authorFed?.inbox_url &&
        !isFederationDisabled(database.getInstanceSettings())
      ) {
        for (const choiceIdx of choices) {
          const opt = poll.options[choiceIdx];
          if (!opt) continue;
          const voteApId = `${voterFed.actor_url}/votes/${postId}-${choiceIdx}-${Date.now()}`;
          const voteActivity = {
            "@context": "https://www.w3.org/ns/activitystreams",
            id: `${voteApId}/activity`,
            type: "Create",
            actor: voterFed.actor_url,
            to: [authorFed.actor_url],
            object: {
              id: voteApId,
              type: "Note",
              attributedTo: voterFed.actor_url,
              inReplyTo: post.ap_id,
              name: opt.title,
              to: [authorFed.actor_url],
            },
          };
          database.enqueueFederationDelivery(
            "Create",
            `${voteApId}/activity`,
            voteActivity,
            authorFed.inbox_url,
            authorFed.remote_domain,
          );
        }
      }

      res.json({ poll });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to vote on poll" });
    }
  });

  /**
   * GET /api/v1/social/filters
   * Lists Mastodon v2-style keyword/phrase content filters for the authenticated user
   */
  router.get("/filters", requireAuth, (req: Request, res: Response) => {
    try {
      const filters = database.listContentFilters(req.user!.id);
      res.json({ filters });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to list content filters") });
    }
  });

  /**
   * POST /api/v1/social/filters
   * Creates a new personal content filter
   */
  router.post("/filters", requireAuth, (req: Request, res: Response) => {
    const { title, context, filter_action, filterAction, keywords, keywords_attributes, expires_at, expiresAt } =
      req.body || {};
    if (!title || typeof title !== "string") {
      res.status(400).json({ error: "Filter title is required" });
      return;
    }
    try {
      const rawKeywords = Array.isArray(keywords)
        ? keywords
        : Array.isArray(keywords_attributes)
          ? keywords_attributes
          : [];
      const filter = database.createContentFilter({
        userId: req.user!.id,
        title: title.trim(),
        context: Array.isArray(context)
          ? context.map(String)
          : ["home", "public", "notifications", "thread", "account"],
        filterAction: filter_action || filterAction || "warn",
        keywords: rawKeywords.map((k: { keyword?: string; whole_word?: boolean } | string) =>
          typeof k === "string"
            ? { keyword: k, whole_word: true }
            : { keyword: String(k.keyword || ""), whole_word: k.whole_word !== false },
        ),
        expiresAt: expires_at ?? expiresAt ?? null,
      });
      res.status(201).json({ filter });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to create content filter" });
    }
  });

  /**
   * PUT /api/v1/social/filters/:id
   */
  router.put("/filters/:id", requireAuth, (req: Request, res: Response) => {
    const filterId = Number(req.params["id"]);
    const { title, context, filter_action, filterAction, keywords, keywords_attributes, expires_at, expiresAt } =
      req.body || {};
    try {
      const rawKeywords = Array.isArray(keywords)
        ? keywords
        : Array.isArray(keywords_attributes)
          ? keywords_attributes
          : undefined;
      const filter = database.updateContentFilter(filterId, req.user!.id, {
        title: typeof title === "string" ? title.trim() : undefined,
        context: Array.isArray(context) ? context.map(String) : undefined,
        filterAction: filter_action || filterAction,
        keywords: rawKeywords
          ? rawKeywords.map((k: { keyword?: string; whole_word?: boolean } | string) =>
              typeof k === "string"
                ? { keyword: k, whole_word: true }
                : { keyword: String(k.keyword || ""), whole_word: k.whole_word !== false },
            )
          : undefined,
        expiresAt: expires_at !== undefined ? expires_at : expiresAt,
      });
      if (!filter) {
        res.status(404).json({ error: "Content filter not found" });
        return;
      }
      res.json({ filter });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to update content filter" });
    }
  });

  /**
   * DELETE /api/v1/social/filters/:id
   */
  router.delete("/filters/:id", requireAuth, (req: Request, res: Response) => {
    const filterId = Number(req.params["id"]);
    try {
      const deleted = database.deleteContentFilter(filterId, req.user!.id);
      if (!deleted) {
        res.status(404).json({ error: "Content filter not found" });
        return;
      }
      res.json({ success: true });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to delete content filter") });
    }
  });

  return router;
}
