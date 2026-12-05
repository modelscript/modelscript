// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import crypto from "node:crypto";
import type { LibraryDatabase } from "../database.js";
import { optionalAuth, requireAuth } from "../middleware/auth-middleware.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import { RepoBotReviewer } from "../services/ai/repo-bot-reviewer.js";
import { sanitizeGitRef } from "../services/local-git-vault.js";
import { publicErrorMessage } from "../util/http-error.js";
import { AUTH_SECURITY } from "./openapi/schemas.js";

const LINKED_REPO_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    user_id: { type: "number", required: true },
    provider: { type: "string", required: true },
    namespace: { type: "string", required: true },
    project: { type: "string", required: true },
    external_id: { type: "string", required: true, nullable: true },
    description: { type: "string", required: true, nullable: true },
    avatar_url: { type: "string", required: true, nullable: true },
    pinned: { type: "number", required: true },
    created_at: { type: "string", required: true },
    username: { type: "string" },
    display_name: { type: "string", nullable: true },
    repo_full_name: { type: "string" },
    name: { type: "string" },
    default_branch: { type: "string" },
    visibility: { type: "string" },
  },
} as const;

const REPO_WEBHOOK_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    repo_id: { type: "number", required: true },
    provider: { type: "string", enum: ["github", "gitlab", "local", "custom"] as const, required: true },
    secret: { type: "string", required: true },
    events: { type: "string", required: true },
    auto_publish: { type: "number", required: true },
    tag_pattern: { type: "string", required: true },
    is_active: { type: "number", required: true },
    created_at: { type: "string", required: true },
  },
} as const;

export function reposRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  function hasRepoScope(req: Request, requiredScope: string): boolean {
    if (!req.tokenScopes) return true;
    return (
      req.tokenScopes.includes("*") || req.tokenScopes.includes("admin") || req.tokenScopes.includes(requiredScope)
    );
  }

  /**
   * GET /api/v1/repos/popular
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/repos",
      path: "/popular",
      summary: "List popular linked repositories",
      tags: ["repos"],
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of popular repositories to return (1-100)." },
        },
      } as const,
      responses: {
        200: {
          description: "List of popular repositories",
          schema: {
            type: "object",
            properties: {
              repos: { type: "array", required: true, items: LINKED_REPO_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      const limit = Math.min(Math.max(1, Number(query.limit) || 50), 100);
      try {
        const repos = database.getPopularRepos(limit);
        send(200, { repos });
      } catch {
        res.status(500).json({ error: "Failed to fetch popular repositories" });
      }
    },
  );

  /**
   * GET /api/v1/repos
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/repos",
      path: "/",
      summary: "List linked repositories",
      tags: ["repos"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          username: { type: "string", description: "Filter linked repositories by username." },
        },
      } as const,
      responses: {
        200: {
          description: "List of linked repositories",
          schema: {
            type: "object",
            properties: {
              repos: { type: "array", required: true, items: LINKED_REPO_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, res, query, send }) => {
      const queryUsername = typeof query.username === "string" ? query.username.trim() : "";
      if (queryUsername) {
        const targetUser = database.getUserByUsername(queryUsername);
        if (!targetUser) {
          res.status(404).json({ error: "User not found" });
          return;
        }
        try {
          const allRepos = database.getUserRepos(targetUser.id);
          const isAdmin =
            req.user?.role === "admin" || req.user?.accountType === "admin" || req.user?.account_type === "admin";
          const canViewPrivate = req.user?.id === targetUser.id || isAdmin;
          const repos = canViewPrivate
            ? allRepos
            : allRepos.filter(
                (r) => ((r as { visibility?: string | null | undefined }).visibility ?? "public") === "public",
              );
          send(200, { repos });
        } catch {
          res.status(500).json({ error: "Failed to fetch linked repositories" });
        }
        return;
      }

      if (!req.user) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const userId = req.user.id;
      try {
        const repos = database.getLinkedRepos(userId);
        send(200, { repos });
      } catch {
        res.status(500).json({ error: "Failed to fetch linked repositories" });
      }
    },
  );

  function isReservedActivityRepoName(value?: string | undefined): boolean {
    if (!value || typeof value !== "string") return false;
    const lastSegment = value
      .trim()
      .replace(/\.git$/i, "")
      .split("/")
      .pop()
      ?.toLowerCase();
    return lastSegment === "activity";
  }

  /**
   * POST /api/v1/repos
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/repos",
      path: "/",
      summary: "Link a Git repository",
      tags: ["repos"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          provider: { type: "string", required: true },
          external_repo_id: { type: "string", required: true },
          repo_full_name: { type: "string", required: true },
          default_branch: { type: "string" },
          description: { type: "string" },
          avatar_url: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Linked repository created",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              repo: { ...LINKED_REPO_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      if (!hasRepoScope(req, "repos:write")) {
        res.status(403).json({ error: "Insufficient token scope: requires 'repos:write'" });
        return;
      }
      const userId = req.user!.id;
      const { provider, external_repo_id, repo_full_name, default_branch, description, avatar_url } = body ?? {};

      if (!provider || !external_repo_id || !repo_full_name) {
        res.status(400).json({ error: "Missing required fields" });
        return;
      }

      if (isReservedActivityRepoName(String(repo_full_name)) || isReservedActivityRepoName(String(external_repo_id))) {
        res.status(400).json({ error: "Repository name 'activity' is reserved for the personal activity vault" });
        return;
      }

      try {
        const repo = database.linkRepo(
          userId,
          provider,
          external_repo_id,
          repo_full_name,
          sanitizeGitRef(default_branch, "main"),
          description,
          avatar_url,
        );
        if (!repo) {
          res.status(500).json({ error: "Failed to link repository" });
          return;
        }
        send(201, { success: true, repo });
      } catch {
        res.status(500).json({ error: "Failed to link repository" });
      }
    },
  );

  /**
   * PUT / PATCH /api/v1/repos/:id
   * Update linked repository settings (name, visibility, default_branch, social_preview_url).
   */
  const handleUpdateRepo = (req: Request, res: Response) => {
    if (!hasRepoScope(req, "repos:write")) {
      res.status(403).json({ error: "Insufficient token scope: requires 'repos:write'" });
      return;
    }
    const userId = req.user!.id;
    const rawId = String(req.params["id"] ?? "");
    const { name, repo_full_name, visibility, default_branch, social_preview_url, socialPreviewUrl, description } =
      (req.body ?? {}) as {
        name?: string | undefined;
        repo_full_name?: string | undefined;
        visibility?: string | undefined;
        default_branch?: string | undefined;
        social_preview_url?: string | undefined;
        socialPreviewUrl?: string | undefined;
        description?: string | undefined;
      };

    if (isReservedActivityRepoName(name) || isReservedActivityRepoName(repo_full_name)) {
      res.status(400).json({ error: "Repository name 'activity' is reserved for the personal activity vault" });
      return;
    }

    if (visibility === "private" || visibility === "internal") {
      res.status(400).json({
        error: "Private repositories are not supported; all repositories on this platform are public.",
      });
      return;
    }

    const resolvedPreviewUrl = social_preview_url !== undefined ? social_preview_url : socialPreviewUrl;
    const sanitizedDefaultBranch = default_branch !== undefined ? sanitizeGitRef(default_branch, "main") : undefined;

    try {
      const updated = database.updateLinkedRepo(userId, rawId, {
        name,
        repo_full_name,
        visibility,
        default_branch: sanitizedDefaultBranch,
        social_preview_url: resolvedPreviewUrl,
        description,
      });
      res.status(200).json({
        success: true,
        repo: updated ?? {
          id: rawId,
          name: name ?? rawId,
          repo_full_name: repo_full_name ?? (name ? `${req.user!.username || "user"}/${name}` : rawId),
          visibility: visibility || "public",
          default_branch: sanitizedDefaultBranch || "main",
          social_preview_url: resolvedPreviewUrl ?? null,
        },
      });
    } catch {
      res.status(500).json({ error: "Failed to update repository settings" });
    }
  };

  router.put("/:id", requireAuth, handleUpdateRepo);
  router.patch("/:id", requireAuth, handleUpdateRepo);

  /**
   * DELETE /api/v1/repos/:id
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/repos",
      path: "/:id",
      summary: "Unlink a linked repository",
      tags: ["repos"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Repository unlinked",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      if (!hasRepoScope(req, "repos:write")) {
        res.status(403).json({ error: "Insufficient token scope: requires 'repos:write'" });
        return;
      }
      const userId = req.user!.id;
      const repoId = String(params.id ?? "");

      try {
        database.unlinkRepo(userId, repoId);
        send(200, { success: true });
      } catch {
        res.status(500).json({ error: "Failed to unlink repository" });
      }
    },
  );

  /**
   * GET /api/v1/repos/:id/webhooks
   * List configured webhooks for a linked repository.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/repos",
      path: "/:id/webhooks",
      summary: "List configured webhooks for a repository",
      tags: ["repos"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Repository webhooks",
          schema: {
            type: "object",
            properties: {
              webhooks: { type: "array", required: true, items: REPO_WEBHOOK_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      if (!hasRepoScope(req, "repos:read") && !hasRepoScope(req, "repos:write")) {
        res.status(403).json({ error: "Insufficient token scope: requires 'repos:read'" });
        return;
      }
      const rawId = String(params.id ?? "");
      const repo = database.getLinkedRepoById(rawId, req.user!.id);
      if (!repo || (repo.user_id !== req.user!.id && req.user!.account_type !== "admin")) {
        res.status(404).json({ error: "Repository not found or access denied" });
        return;
      }

      const webhooks = database.getRepoWebhooks(repo.id).map((wh) => ({
        ...wh,
        secret: wh.secret ? "***" : "",
      }));
      send(200, { webhooks });
    },
  );

  /**
   * POST /api/v1/repos/:id/webhooks
   * Create a new webhook for automated CI/CD tag ingestion.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/repos",
      path: "/:id/webhooks",
      summary: "Create a webhook for CI/CD tag ingestion",
      tags: ["repos"],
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
          provider: { type: "string", enum: ["github", "gitlab", "local", "custom"] as const },
          secret: { type: "string" },
          events: { type: "array", items: { type: "string" } },
          autoPublish: { type: "boolean" },
          tagPattern: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Webhook created",
          schema: {
            type: "object",
            properties: {
              webhook: { ...REPO_WEBHOOK_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      if (!hasRepoScope(req, "repos:write")) {
        res.status(403).json({ error: "Insufficient token scope: requires 'repos:write'" });
        return;
      }
      const rawId = String(params.id ?? "");
      const repo = database.getLinkedRepoById(rawId, req.user!.id);
      if (!repo || (repo.user_id !== req.user!.id && req.user!.account_type !== "admin")) {
        res.status(404).json({ error: "Repository not found or access denied" });
        return;
      }

      const provider = (body?.provider || repo.provider || "github") as "github" | "gitlab" | "local" | "custom";
      const secret = body?.secret || crypto.randomUUID();
      const events = Array.isArray(body?.events) ? body.events : ["push", "release"];
      const autoPublish = body?.autoPublish !== false;
      const tagPattern = body?.tagPattern;

      try {
        const webhook = database.createRepoWebhook({
          repoId: repo.id,
          provider,
          secret,
          events,
          autoPublish,
          tagPattern,
        });
        send(201, { webhook });
      } catch (err: unknown) {
        console.error("[ReposRouter] Create webhook error:", err);
        res.status(500).json({ error: publicErrorMessage(err, "Failed to create webhook") });
      }
    },
  );

  /**
   * DELETE /api/v1/repos/:id/webhooks/:webhookId
   * Delete a webhook.
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/repos",
      path: "/:id/webhooks/:webhookId",
      summary: "Delete a repository webhook",
      tags: ["repos"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
          webhookId: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Webhook deleted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              message: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      if (!hasRepoScope(req, "repos:write")) {
        res.status(403).json({ error: "Insufficient token scope: requires 'repos:write'" });
        return;
      }
      const rawId = String(params.id ?? "");
      const webhookId = Number(params.webhookId);
      const repo = database.getLinkedRepoById(rawId, req.user!.id);
      if (!repo || (repo.user_id !== req.user!.id && req.user!.account_type !== "admin")) {
        res.status(404).json({ error: "Repository not found or access denied" });
        return;
      }

      const deleted = database.deleteRepoWebhook(webhookId, repo.id);
      if (!deleted) {
        res.status(404).json({ error: "Webhook not found" });
        return;
      }

      send(200, { success: true, message: "Webhook deleted successfully" });
    },
  );

  /**
   * POST /api/v1/repos/:id/reviews
   * Triggers an automated engineering model review by a bot.
   */
  router.post("/:id/reviews", requireAuth, async (req: Request, res: Response) => {
    if (!hasRepoScope(req, "repos:review") && !hasRepoScope(req, "repos:write")) {
      res.status(403).json({ error: "Insufficient token scope: requires 'repos:review'" });
      return;
    }
    const rawId = String(req.params["id"] ?? "");
    const repo = database.getLinkedRepoById(rawId, req.user!.id);
    if (!repo || (repo.user_id !== req.user!.id && req.user!.account_type !== "admin")) {
      res.status(404).json({ error: "Repository not found or access denied" });
      return;
    }

    const { bot_id, pr_number, commit_sha, title, diff_content, files } = req.body;
    const userBots = database.getUserBots(req.user!.id);
    const sysBot = database.getUserByUsername("dynamics_bot");
    let botId = Number(bot_id);
    if (botId) {
      const ownsBot = userBots.some((b) => b.id === botId);
      const isSystemBot = sysBot?.id === botId;
      if (!ownsBot && !isSystemBot && req.user!.account_type !== "admin") {
        res.status(403).json({ error: "Forbidden: Specified bot does not belong to you" });
        return;
      }
    } else {
      // Find user's first bot or default system bot
      if (userBots.length > 0) {
        botId = userBots[0]!.id;
      } else if (sysBot) {
        botId = sysBot.id;
      } else {
        res.status(400).json({ error: "No bot specified and no default bot found" });
        return;
      }
    }

    try {
      const reviewer = new RepoBotReviewer(database);
      const result = await reviewer.review({
        repoId: repo.id,
        botId,
        prNumber: pr_number ? Number(pr_number) : undefined,
        commitSha: commit_sha,
        title,
        diffContent: diff_content,
        files,
      });

      res.status(201).json({ success: true, review: result });
    } catch (err: unknown) {
      console.error("[ReposRouter] Run bot review error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to run bot review") });
    }
  });

  /**
   * GET /api/v1/repos/:id/reviews
   * List bot reviews for a repository.
   */
  router.get("/:id/reviews", requireAuth, (req: Request, res: Response) => {
    const rawId = String(req.params["id"] ?? "");
    const repo = database.getLinkedRepoById(rawId, req.user!.id);
    if (!repo || (repo.user_id !== req.user!.id && req.user!.account_type !== "admin")) {
      res.status(404).json({ error: "Repository not found or access denied" });
      return;
    }

    const reviews = database.getRepoBotReviews(repo.id);
    res.json({ reviews });
  });

  return router;
}
