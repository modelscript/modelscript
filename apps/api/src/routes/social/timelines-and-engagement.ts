// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";

import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { socialEngageLimiter, socialWriteLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import type { FeatureFlagService } from "../../services/feature-flag-service.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { isFederationDisabled } from "../../util/tier-presets.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  canUserFileSpaceIssue,
  createSpaceIssueWithProvenance,
  normalizeIssueSeverity,
} from "../spaces/issues-and-jira.js";
import { isCallerAdmin, SPACE_ISSUE_SCHEMA } from "../spaces/space-helpers.js";
import {
  canViewPost,
  clampLimit,
  clampOffset,
  isBlockedBetween,
  isPostLanguageAllowed,
  parseNotificationBatchIds,
  requireVerifiedEmailForSocialWrite,
  SOCIAL_NOTIFICATION_SCHEMA,
  SOCIAL_POST_SCHEMA,
  SOCIAL_TRENDING_TOPIC_SCHEMA,
} from "./social-helpers.js";

const SOCIAL_POLL_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    post_id: { type: "number" as "number" | "string", required: true },
    options: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          title: { type: "string", required: true },
          votes_count: { type: "number", required: true },
        },
      },
    },
    expires_at: { type: "string", nullable: true },
    multiple: { type: "boolean", required: true },
    voters_count: { type: "number", required: true },
    votes_count: { type: "number", required: true },
    expired: { type: "boolean", required: true },
    voted: { type: "boolean" },
    own_votes: { type: "array", items: { type: "number" } },
  },
} as const;

const SOCIAL_RELATED_TOPIC_SCHEMA = {
  type: "object",
  properties: {
    concept: { type: "string", required: true },
    display_name: { type: "string", required: true },
    co_occurrence_count: { type: "number", required: true },
    post_count: { type: "number", required: true },
  },
} as const;

export function createTimelinesAndEngagementRouter(
  database: LibraryDatabase,
  featureFlagService?: FeatureFlagService,
): Router {
  const router = createRouter();
  const requireVerifiedEmail = requireVerifiedEmailForSocialWrite(database);

  /**
   * GET /api/v1/social/timeline
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/timeline",
      summary: "Get authenticated user's home timeline",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of posts to return." },
          offset: { type: "string", description: "Pagination offset." },
          artifactType: { type: "string", description: "Filter by attached artifact type." },
          tag: { type: "string", description: "Filter by topic tag." },
        },
      } as const,
      responses: {
        200: {
          description: "Home timeline posts",
          schema: {
            type: "object",
            properties: {
              posts: { type: "array", required: true, items: SOCIAL_POST_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      const userId = req.user!.id;
      const limit = clampLimit(query.limit, 20, 100);
      const offset = clampOffset(query.offset);
      const artifactType = query.artifactType || undefined;
      const tag = query.tag || undefined;
      try {
        const posts = database.getHomeTimeline(userId, limit, offset, artifactType, tag);
        send(200, { posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
      } catch {
        res.status(500).json({ error: "Failed to get timeline" });
      }
    },
  );

  /**
   * GET /api/v1/social/timeline/following
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/timeline/following",
      summary: "Get timeline of posts from followed accounts",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of posts to return." },
          sort: { type: "string", description: "Sort order." },
          offset: { type: "string", description: "Pagination offset." },
          artifactType: { type: "string", description: "Filter by attached artifact type." },
          tag: { type: "string", description: "Filter by topic tag." },
        },
      } as const,
      responses: {
        200: {
          description: "Following timeline posts",
          schema: {
            type: "object",
            properties: {
              posts: { type: "array", required: true, items: SOCIAL_POST_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      const userId = req.user!.id;
      const limit = clampLimit(query.limit, 20, 100);
      const sort = query.sort;
      const offset = clampOffset(query.offset);
      const artifactType = query.artifactType || undefined;
      const tag = query.tag || undefined;
      try {
        const posts = database.getFollowingTimeline(userId, limit, sort, offset, artifactType, tag);
        send(200, { posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
      } catch {
        res.status(500).json({ error: "Failed to get following timeline" });
      }
    },
  );

  /**
   * GET /api/v1/social/timeline/federated
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/timeline/federated",
      summary: "Get federated timeline posts",
      tags: ["social"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of posts to return." },
          offset: { type: "string", description: "Pagination offset." },
          artifactType: { type: "string", description: "Filter by attached artifact type." },
          tag: { type: "string", description: "Filter by topic tag." },
        },
      } as const,
      responses: {
        200: {
          description: "Federated timeline posts",
          schema: {
            type: "object",
            properties: {
              posts: { type: "array", required: true, items: SOCIAL_POST_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      const currentUserId = req.user?.id;
      if (!database.getInstanceSettings().federatedTimelinePublic && !currentUserId) {
        res.status(401).json({ error: "Authentication required to view federated timeline on this instance" });
        return;
      }
      const limit = clampLimit(query.limit, 20, 100);
      const offset = clampOffset(query.offset);
      const artifactType = query.artifactType || undefined;
      const tag = query.tag || undefined;
      try {
        const posts = database.getFederatedTimeline(currentUserId, limit, offset, artifactType, tag);
        send(200, { posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
      } catch {
        res.status(500).json({ error: "Failed to get federated timeline" });
      }
    },
  );

  /**
   * GET /api/v1/social/explore
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/explore",
      summary: "Browse public explore timeline",
      tags: ["social"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of posts to return." },
          offset: { type: "string", description: "Pagination offset." },
          artifactType: { type: "string", description: "Filter by attached artifact type." },
          tag: { type: "string", description: "Filter by topic tag." },
          q: { type: "string", description: "Search query filter." },
        },
      } as const,
      responses: {
        200: {
          description: "Explore timeline posts",
          schema: {
            type: "object",
            properties: {
              posts: { type: "array", required: true, items: SOCIAL_POST_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      const currentUserId = req.user?.id;
      const limit = clampLimit(query.limit, 20, 100);
      const offset = clampOffset(query.offset);
      const artifactType = query.artifactType || undefined;
      const tag = query.tag || undefined;
      const q = query.q || undefined;
      try {
        const posts = database.getExploreTimeline(currentUserId, limit, offset, artifactType, tag, q);
        send(200, { posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
      } catch {
        res.status(500).json({ error: "Failed to get explore timeline" });
      }
    },
  );

  /**
   * GET /api/v1/social/users/:username/posts
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/users/:username/posts",
      summary: "List posts for a user profile",
      tags: ["social"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          username: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of posts to return (1-500)." },
          offset: { type: "string", description: "Pagination offset." },
          type: { type: "string", description: "Tab filter (posts, replies, reposts, artifacts, articles)." },
        },
      } as const,
      responses: {
        200: {
          description: "User timeline posts",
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
      const rawUsername = params.username;
      const username = rawUsername.startsWith("@") ? rawUsername.slice(1) : rawUsername;
      const currentUserId = req.user?.id;
      const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 500);
      const offset = clampOffset(query.offset);
      const type = query.type;

      const targetUser = database.getUserByUsername(username);
      if (targetUser && currentUserId && targetUser.id !== currentUserId) {
        if (isBlockedBetween(database, targetUser.id, currentUserId)) {
          send(200, { posts: [] });
          return;
        }
      }

      try {
        const posts = database.social.getUserTimeline(username, currentUserId, limit, type, offset);
        send(200, { posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
      } catch {
        res.status(500).json({ error: "Failed to get user timeline" });
      }
    },
  );

  /**
   * POST /api/v1/social/posts/:id/like
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/posts/:id/like",
      summary: "Toggle like on a social post",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialEngageLimiter],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Like state toggled",
          schema: {
            type: "object",
            properties: {
              liked: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const userId = req.user!.id;
      const postId = params.id;
      const post = database.getPost(postId);
      if (!post) {
        res.status(404).json({ error: "Post not found" });
        return;
      }
      if (!canViewPost(database, post, req)) {
        res.status(403).json({ error: "Forbidden: You do not have permission to view or like this post" });
        return;
      }
      if (isBlockedBetween(database, post.author_id, userId)) {
        res.status(403).json({ error: "Cannot interact with this post due to block relationship" });
        return;
      }
      try {
        const liked = database.toggleLike(userId, postId);
        send(200, { liked });
      } catch {
        res.status(500).json({ error: "Failed to toggle like" });
      }
    },
  );

  /**
   * POST /api/v1/social/posts/:id/bookmark
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/posts/:id/bookmark",
      summary: "Toggle bookmark on a social post",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialEngageLimiter],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Bookmark state toggled",
          schema: {
            type: "object",
            properties: {
              bookmarked: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      if (isPublicDbModeEnabled()) {
        res.status(403).json({
          error: "Server-side bookmarks are disabled in Public-Database Mode; store bookmarks client-side.",
        });
        return;
      }
      const userId = req.user!.id;
      const postId = params.id;
      const post = database.getPost(postId);
      if (!post) {
        res.status(404).json({ error: "Post not found" });
        return;
      }
      if (!canViewPost(database, post, req)) {
        res.status(403).json({ error: "Forbidden: You do not have permission to view or bookmark this post" });
        return;
      }
      if (isBlockedBetween(database, post.author_id, userId)) {
        res.status(403).json({ error: "Cannot interact with this post due to block relationship" });
        return;
      }
      try {
        const bookmarked = database.toggleBookmark(userId, postId);
        send(200, { bookmarked });
      } catch {
        res.status(500).json({ error: "Failed to toggle bookmark" });
      }
    },
  );

  /**
   * POST /api/v1/social/posts/:id/repost
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/posts/:id/repost",
      summary: "Toggle repost on a social post",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialEngageLimiter],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Repost state toggled",
          schema: {
            type: "object",
            properties: {
              reposted: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const userId = req.user!.id;
      const postId = params.id;
      const post = database.getPost(postId);
      if (!post) {
        res.status(404).json({ error: "Post not found" });
        return;
      }
      if (!canViewPost(database, post, req)) {
        res.status(403).json({ error: "Forbidden: You do not have permission to view or repost this post" });
        return;
      }
      if (post.visibility === "direct" || post.visibility === "followers") {
        res.status(403).json({ error: "Cannot publicly repost a private or direct post" });
        return;
      }
      if (isBlockedBetween(database, post.author_id, userId)) {
        res.status(403).json({ error: "Cannot interact with this post due to block relationship" });
        return;
      }
      try {
        const reposted = database.toggleRepost(userId, postId);
        send(200, { reposted });
      } catch {
        res.status(500).json({ error: "Failed to toggle repost" });
      }
    },
  );

  /**
   * POST /api/v1/social/posts/:id/report
   * Allows users to report abusive posts, illegal content, or copyright violations
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/posts/:id/report",
      summary: "Report an abusive or policy-violating post",
      tags: ["social", "moderation"],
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
          reason: { type: "string", required: true },
          details: { type: "string" },
          forwardFederatedFlag: { type: "boolean" },
          ruleIds: { type: "array", items: { type: "number" as "number" | "string" } },
          rule_ids: { type: "array", items: { type: "number" as "number" | "string" } },
          category: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Report submitted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              reportId: { type: "number", required: true },
              status: { type: "string", required: true },
              federatedFlagQueued: { type: "boolean", required: true },
              message: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      if (isPublicDbModeEnabled()) {
        res.status(403).json({
          error: "In-database moderation reports are disabled in Public-Database Mode.",
        });
        return;
      }
      const reporterId = req.user!.id;
      const postId = params.id;
      const { reason, details, forwardFederatedFlag, ruleIds, rule_ids, category } = body ?? {};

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
        if (!canViewPost(database, post, req)) {
          res.status(403).json({ error: "Forbidden: You do not have permission to view or report this post" });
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
            const baseUrl = process.env["PUBLIC_URL"] || "https://modelscript.net";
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

        send(201, {
          success: true,
          reportId: report.id,
          status: report.status,
          federatedFlagQueued,
          message: "Report submitted successfully. Content will be reviewed by moderation.",
        });
      } catch (err: unknown) {
        logger.error("POST /posts/:id/report error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to submit report") });
      }
    },
  );

  /**
   * POST /api/v1/social/posts/:id/escalate-issue
   * Escalates a social post into an engineering issue on a target Space.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/posts/:id/escalate-issue",
      summary: "Escalate a social post into a Space engineering issue",
      tags: ["social", "spaces"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          spaceNamespace: { type: "string", required: true },
          spaceSlug: { type: "string", required: true },
          title: { type: "string" },
          description: { type: "string" },
          severity: { type: "string", enum: ["minor", "standard", "major", "safety_critical"] as const },
          labels: { type: "array", items: { type: "string" } },
        },
      } as const,
      responses: {
        201: {
          description: "Created Space issue linked to the social post",
          schema: {
            type: "object",
            properties: {
              issue: { ...SPACE_ISSUE_SCHEMA, required: true },
              space: {
                type: "object",
                required: true,
                properties: {
                  id: { type: "string", required: true },
                  namespace: { type: "string", required: true },
                  slug: { type: "string", required: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const userId = req.user!.id;
      const postId = params.id;
      const spaceNamespace = String(body?.spaceNamespace ?? "")
        .trim()
        .replace(/^@/, "");
      const spaceSlug = String(body?.spaceSlug ?? "").trim();

      if (!spaceNamespace || !spaceSlug) {
        res.status(400).json({ error: "spaceNamespace and spaceSlug are required" });
        return;
      }

      const post = database.getPost(postId, userId);
      if (!post) {
        res.status(404).json({ error: "Post not found" });
        return;
      }
      if (!canViewPost(database, post, req)) {
        res.status(403).json({ error: "Forbidden: You do not have permission to view or escalate this post" });
        return;
      }

      const space = database.getSpaceByNamespaceAndSlug(spaceNamespace, spaceSlug);
      if (!space) {
        res.status(404).json({ error: "Target Space not found" });
        return;
      }

      if (!canUserFileSpaceIssue(database, space, userId, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have permission to escalate issues to this Space" });
        return;
      }

      const postContent = String(post.content || "");
      const derivedTitle =
        (typeof body?.title === "string" && body.title.trim()) ||
        postContent.replace(/[#*`]/g, "").split("\n")[0]?.slice(0, 72).trim() ||
        `Escalated from post #${post.id}`;
      const description =
        (typeof body?.description === "string" && body.description.trim()) ||
        postContent.trim() ||
        `Escalated from social post #${post.id}`;
      const labels = Array.isArray(body?.labels) ? body.labels.map(String) : ["from-post"];

      const issue = createSpaceIssueWithProvenance(database, {
        spaceId: space.id,
        title: derivedTitle,
        description,
        severity: normalizeIssueSeverity(body?.severity),
        authorId: userId,
        labels,
        sourceType: "post",
        sourceRefId: String(post.id),
        sourceUrl: `/posts/${post.id}`,
        sourceExcerpt: postContent.slice(0, 500),
      });

      send(201, {
        issue,
        space: {
          id: space.id,
          namespace: space.owner_namespace,
          slug: space.slug,
        },
      });
    },
  );

  /**
   * POST /api/v1/social/reports
   * Universal abuse/violation report intake for packages, repositories, posts, or users
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/reports",
      summary: "Submit an abuse or violation report for any resource",
      tags: ["social", "moderation"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialWriteLimiter, requireVerifiedEmail],
      body: {
        type: "object",
        properties: {
          targetType: { type: "string", enum: ["post", "user", "package", "repo"] as const },
          targetResourceId: { type: "string" as "string" | "number" },
          postId: { type: "number" },
          targetUserId: { type: "number" },
          reason: { type: "string", required: true },
          details: { type: "string" },
          ruleIds: { type: "array", items: { type: "number" as "number" | "string" } },
          rule_ids: { type: "array", items: { type: "number" as "number" | "string" } },
          category: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Resource report submitted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              reportId: { type: "number", required: true },
              status: { type: "string", required: true },
              targetType: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      if (isPublicDbModeEnabled()) {
        res.status(403).json({
          error: "In-database moderation reports are disabled in Public-Database Mode.",
        });
        return;
      }
      const reporterId = req.user!.id;
      const { targetType, targetResourceId, postId, targetUserId, reason, details, ruleIds, rule_ids, category } =
        body ?? {};

      if (!reason || typeof reason !== "string") {
        res.status(400).json({ error: "Report reason is required" });
        return;
      }

      const allowedTargetTypes = new Set(["post", "user", "package", "repo"]);
      const resolvedTargetType =
        typeof targetType === "string" && allowedTargetTypes.has(targetType) ? targetType : "package";

      try {
        if (resolvedTargetType === "post" && typeof postId === "number") {
          const targetPost = database.getPost(postId, reporterId);
          if (targetPost && !canViewPost(database, targetPost, req)) {
            res.status(403).json({ error: "Forbidden: You do not have permission to view or report this post" });
            return;
          }
        }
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

        send(201, {
          success: true,
          reportId: report.id,
          status: report.status,
          targetType: resolvedTargetType,
        });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to submit resource report") });
      }
    },
  );

  /**
   * GET /api/v1/social/posts/:id/quotes
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/posts/:id/quotes",
      summary: "List quote posts referencing a post",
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
          description: "Quote posts",
          schema: {
            type: "object",
            properties: {
              quotes: { type: "array", required: true, items: SOCIAL_POST_SCHEMA },
              posts: { type: "array", required: true, items: SOCIAL_POST_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const postId = params.id;
      const userId = req.user?.id;
      try {
        const targetPost = database.getPost(postId, userId);
        if (targetPost && !canViewPost(database, targetPost, req)) {
          res.status(403).json({ error: "Forbidden" });
          return;
        }
        const quotes = database
          .getQuotes(postId, userId)
          .filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user) && canViewPost(database, p, req));
        send(200, { quotes, posts: quotes });
      } catch (err: unknown) {
        logger.error("GET /posts/:id/quotes error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch quotes") });
      }
    },
  );

  /**
   * GET /api/v1/social/posts/:id/reposts
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/posts/:id/reposts",
      summary: "List reposts of a post",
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
          description: "Reposts",
          schema: {
            type: "object",
            properties: {
              reposts: { type: "array", required: true, items: SOCIAL_POST_SCHEMA },
              posts: { type: "array", required: true, items: SOCIAL_POST_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const postId = params.id;
      const userId = req.user?.id;
      try {
        const targetPost = database.getPost(postId, userId);
        if (targetPost && !canViewPost(database, targetPost, req)) {
          res.status(403).json({ error: "Forbidden" });
          return;
        }
        const reposts = database
          .getReposts(postId, userId)
          .filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user) && canViewPost(database, p, req));
        send(200, { reposts, posts: reposts });
      } catch (err: unknown) {
        logger.error("GET /posts/:id/reposts error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch reposts") });
      }
    },
  );

  /**
   * POST /api/v1/social/posts/:id/poll/vote
   * Casts a vote on a post poll (local or federated Question)
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/posts/:id/poll/vote",
      summary: "Cast a vote on a post poll",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialEngageLimiter],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          choices: { type: "array", items: { type: "number" as "number" | "string" } },
          choice: { type: "number" as "number" | "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Updated poll tallies",
          schema: {
            type: "object",
            properties: {
              poll: { ...SOCIAL_POLL_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const userId = req.user!.id;
      const postId = params.id;
      const safeBody = body ?? {};
      const rawChoices = safeBody.choices ?? (safeBody.choice !== undefined ? [safeBody.choice] : []);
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
        if (!canViewPost(database, post, req)) {
          res.status(403).json({ error: "Forbidden: You do not have permission to vote on this post" });
          return;
        }
        if (isBlockedBetween(database, post.author_id, userId)) {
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

        send(200, { poll });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to vote on poll" });
      }
    },
  );

  /**
   * GET /api/v1/social/bookmarks
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/bookmarks",
      summary: "List bookmarked posts",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of bookmarked posts to return." },
          offset: { type: "string", description: "Pagination offset." },
        },
      } as const,
      responses: {
        200: {
          description: "Bookmarked posts",
          schema: {
            type: "object",
            properties: {
              posts: { type: "array", required: true, items: SOCIAL_POST_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      const userId = req.user!.id;
      const limit = clampLimit(query.limit, 20, 100);
      const offset = clampOffset(query.offset);
      try {
        const posts = database.social.getBookmarks(userId, limit, offset);
        send(200, { posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
      } catch {
        res.status(500).json({ error: "Failed to fetch bookmarks" });
      }
    },
  );

  /**
   * GET /api/v1/social/notifications
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/notifications",
      summary: "List user notifications",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of notifications to return." },
          offset: { type: "string", description: "Pagination offset." },
          category: { type: "string", description: "Filter by notification category." },
        },
      } as const,
      responses: {
        200: {
          description: "User notifications and unread count",
          schema: {
            type: "object",
            properties: {
              notifications: { type: "array", required: true, items: SOCIAL_NOTIFICATION_SCHEMA },
              unreadCount: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      const userId = req.user!.id;
      const limit = clampLimit(query.limit, 50, 100);
      const offset = clampOffset(query.offset);
      const category = typeof query.category === "string" ? query.category : undefined;
      try {
        const notifications = database.social.getNotifications(userId, limit, category, offset);
        const unreadCount = database.getUnreadNotificationCount(userId);
        send(200, { notifications, unreadCount });
      } catch {
        res.status(500).json({ error: "Failed to fetch notifications" });
      }
    },
  );

  /**
   * GET /api/v1/social/notifications/unread-count
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/notifications/unread-count",
      summary: "Get unread notification count",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Unread notification count",
          schema: {
            type: "object",
            properties: {
              unreadCount: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const userId = req.user!.id;
      try {
        const unreadCount = database.getUnreadNotificationCount(userId);
        send(200, { unreadCount });
      } catch {
        res.status(500).json({ error: "Failed to fetch unread notification count" });
      }
    },
  );

  /**
   * POST /api/v1/social/notifications/read
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/notifications/read",
      summary: "Mark notifications as read",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialEngageLimiter],
      body: {
        type: "object",
        properties: {
          category: { type: "string" },
          id: { type: "number" as "number" | "string" },
          notification_id: { type: "number" as "number" | "string" },
          ids: { type: "array", items: { type: "number" as "number" | "string" } },
          notification_ids: { type: "array", items: { type: "number" as "number" | "string" } },
        },
      } as const,
      responses: {
        200: {
          description: "Notifications marked as read",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const userId = req.user!.id;
      const safeBody = body ?? {};
      const category = typeof safeBody.category === "string" ? safeBody.category : undefined;
      const parsedIds = parseNotificationBatchIds(safeBody);
      if (parsedIds.error) {
        res.status(400).json({ error: parsedIds.error });
        return;
      }
      try {
        database.markNotificationsRead(userId, category, parsedIds.ids);
        send(200, { success: true });
      } catch {
        res.status(500).json({ error: "Failed to mark notifications read" });
      }
    },
  );

  /**
   * POST /api/v1/social/notifications/triage
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/notifications/triage",
      summary: "Batch archive, star, or mark notifications read/unread",
      tags: ["social"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialEngageLimiter],
      body: {
        type: "object",
        properties: {
          category: { type: "string" },
          archived: { type: "boolean" },
          starred: { type: "boolean" },
          read: { type: "boolean" },
          id: { type: "number" as "number" | "string" },
          notification_id: { type: "number" as "number" | "string" },
          ids: { type: "array", items: { type: "number" as "number" | "string" } },
          notification_ids: { type: "array", items: { type: "number" as "number" | "string" } },
        },
      } as const,
      responses: {
        200: {
          description: "Notifications triaged",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const userId = req.user!.id;
      const safeBody = body ?? {};
      const category = typeof safeBody.category === "string" ? safeBody.category : undefined;
      const archived = typeof safeBody.archived === "boolean" ? safeBody.archived : undefined;
      const starred = typeof safeBody.starred === "boolean" ? safeBody.starred : undefined;
      const read = typeof safeBody.read === "boolean" ? safeBody.read : undefined;
      const parsedIds = parseNotificationBatchIds(safeBody);
      if (parsedIds.error) {
        res.status(400).json({ error: parsedIds.error });
        return;
      }
      try {
        database.triageNotifications(userId, { ids: parsedIds.ids, category, archived, starred, read });
        send(200, { success: true });
      } catch {
        res.status(500).json({ error: "Failed to triage notifications" });
      }
    },
  );

  /**
   * GET /api/v1/social/trending
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/trending",
      summary: "List trending engineering topics",
      tags: ["social"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of trending topics to return." },
        },
      } as const,
      responses: {
        200: {
          description: "Trending engineering topics",
          schema: {
            type: "object",
            properties: {
              topics: { type: "array", required: true, items: SOCIAL_TRENDING_TOPIC_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      const limit = clampLimit(query.limit, 10, 50);
      try {
        const topics = database.getTopTrendingTopics(limit);
        const isMsxEnabled = featureFlagService?.isEnabled("lang_modelscript", req.user);
        const filtered = isMsxEnabled ? topics : topics.filter((t) => t.concept?.toLowerCase() !== "modelscript");
        send(200, { topics: filtered });
      } catch {
        res.status(500).json({ error: "Failed to fetch trending topics" });
      }
    },
  );

  /**
   * GET /api/v1/social/topics/:concept/posts
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/topics/:concept/posts",
      summary: "List posts for an engineering topic",
      tags: ["social"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          concept: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of posts to return." },
          offset: { type: "string", description: "Pagination offset." },
          artifactType: { type: "string", description: "Filter by attached artifact type." },
          sort: { type: "string", description: "Sort order ('recent' or 'top')." },
        },
      } as const,
      responses: {
        200: {
          description: "Topic posts",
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
      const concept = params.concept;
      const currentUserId = req.user?.id;
      const isMsx = concept.toLowerCase() === "modelscript";
      const isMsxEnabled = featureFlagService?.isEnabled("lang_modelscript", req.user);
      if (isMsx && !isMsxEnabled) {
        send(200, { posts: [] });
        return;
      }
      const limit = Math.min(200, Math.max(1, Number(query.limit) || 20));
      const offset = Math.max(0, Number(query.offset) || 0);
      const artifactType = query.artifactType || undefined;
      const sort = query.sort || "recent";

      try {
        const posts = database.getTopicPosts(concept, currentUserId, limit, offset, artifactType, sort);
        send(200, { posts: posts.filter((p) => isPostLanguageAllowed(p, featureFlagService, req.user)) });
      } catch {
        res.status(500).json({ error: "Failed to get topic posts" });
      }
    },
  );

  /**
   * GET /api/v1/social/topics/:concept/related
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/topics/:concept/related",
      summary: "List related engineering topics",
      tags: ["social"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          concept: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of related topics to return (1-25)." },
        },
      } as const,
      responses: {
        200: {
          description: "Related engineering topics",
          schema: {
            type: "object",
            properties: {
              topics: { type: "array", required: true, items: SOCIAL_RELATED_TOPIC_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ params, query, res, send }) => {
      const concept = params.concept;
      const limit = Math.min(Math.max(1, Number(query.limit) || 8), 25);
      try {
        const topics = database.getRelatedTopics(concept, limit);
        send(200, { topics });
      } catch {
        res.status(500).json({ error: "Failed to get related topics" });
      }
    },
  );

  return router;
}
