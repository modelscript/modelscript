// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";
import Parser from "rss-parser";

import type { LibraryDatabase } from "../../database.js";
import { requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { ComposerAIService, type ComposerDraftTone, type ComposerPolishMode } from "../../services/ai/composer-ai.js";
import type { FeatureFlagService } from "../../services/feature-flag-service.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { assertSafePublicUrl, safePublicFetch } from "../../util/ssrf.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { canAttachArtifactView, createFeedsGuard } from "./social-helpers.js";

const RSS_FEED_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    url: { type: "string", required: true },
    user_id: { type: "number", required: true },
    title: { type: "string", required: true, nullable: true },
    description: { type: "string", required: true, nullable: true },
    site_url: { type: "string", required: true, nullable: true },
    last_fetched_at: { type: "string", required: true, nullable: true },
    last_guid: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
    etag: { type: "string", nullable: true },
    last_modified: { type: "string", nullable: true },
    poll_interval_mins: { type: "number" },
    last_polled_at: { type: "string", nullable: true },
    username: { type: "string" },
    display_name: { type: "string", nullable: true },
    avatar_url: { type: "string", nullable: true },
  },
} as const;

const CONTENT_FILTER_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    user_id: { type: "number", nullable: true },
    title: { type: "string", required: true },
    context: {
      type: "array",
      required: true,
      items: {
        type: "string",
        enum: ["home", "notifications", "public", "thread", "account"] as const,
      },
    },
    contexts: {
      type: "array",
      items: {
        type: "string",
        enum: ["home", "notifications", "public", "thread", "account"] as const,
      },
    },
    filter_action: { type: "string", enum: ["warn", "hide", "drop"] as const, required: true },
    keywords: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          keyword: { type: "string", required: true },
          whole_word: { type: "boolean" },
        },
      },
    },
    expires_at: { type: "string", nullable: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
  },
} as const;

function mapFilterKeywords(
  rawKeywords: Array<{ keyword?: unknown; whole_word?: unknown } | string | unknown>,
): Array<{ keyword: string; whole_word: boolean }> {
  return rawKeywords.map((k) => {
    if (typeof k === "string") {
      return { keyword: k, whole_word: true };
    }
    const obj = (k && typeof k === "object" ? k : {}) as { keyword?: unknown; whole_word?: unknown };
    return { keyword: String(obj.keyword || ""), whole_word: obj.whole_word !== false };
  });
}

export function createFeedsAiAndFiltersRouter(
  database: LibraryDatabase,
  featureFlagService?: FeatureFlagService,
): Router {
  const router = createRouter();
  const feedsGuard = createFeedsGuard(featureFlagService);
  const composerAi = new ComposerAIService(database);

  /**
   * POST /api/v1/social/feeds/subscribe
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/feeds/subscribe",
      summary: "Subscribe to an RSS or YouTube feed",
      tags: ["social", "feeds"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, feedsGuard],
      body: {
        type: "object",
        properties: {
          url: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Feed subscribed",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              feed: RSS_FEED_SCHEMA,
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      const userId = req.user!.id;
      const { url } = body ?? {};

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
          const handle = handleMatch[1]!;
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
              logger.error("Failed to fetch og:image for RSS avatar", { error: e });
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
        import("../../util/rss-worker.js")
          .then(({ processRssFeeds }) => {
            void processRssFeeds(database);
          })
          .catch((rssErr: unknown) => logger.error("Failed to trigger RSS worker", { error: rssErr }));

        send(200, { success: true, feed });
      } catch (err: unknown) {
        logger.error("Failed to subscribe to RSS feed", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to subscribe to RSS feed") });
      }
    },
  );

  /**
   * GET /api/v1/social/feeds
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/feeds",
      summary: "List user's RSS feed subscriptions",
      tags: ["social", "feeds"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, feedsGuard],
      responses: {
        200: {
          description: "Subscribed feeds",
          schema: {
            type: "object",
            properties: {
              feeds: { type: "array", required: true, items: RSS_FEED_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const userId = req.user!.id;
      try {
        const feeds = database.getUserRssSubscriptions(userId);
        send(200, { feeds });
      } catch {
        res.status(500).json({ error: "Failed to fetch feeds" });
      }
    },
  );

  /**
   * DELETE /api/v1/social/feeds/:id/unsubscribe
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/social",
      path: "/feeds/:id/unsubscribe",
      summary: "Unsubscribe from an RSS feed",
      tags: ["social", "feeds"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, feedsGuard],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Unsubscribed from feed",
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
      const userId = req.user!.id;
      const feedId = Number(params.id);
      try {
        database.unsubscribeFromRssFeed(userId, feedId);
        send(200, { success: true });
      } catch {
        res.status(500).json({ error: "Failed to unsubscribe from feed" });
      }
    },
  );

  /**
   * POST /api/v1/social/ai/draft
   * Automatically drafts a post or tutorial section from an attached artifact using remote AI / domain classification.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/ai/draft",
      summary: "Draft a social post or tutorial from attached artifacts using AI",
      tags: ["social", "ai"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          artifactId: { type: ["number", "string"] as const, nullable: true },
          artifact_id: { type: ["number", "string"] as const, nullable: true },
          artifactIds: { type: "array", items: { type: ["number", "string"] as const } },
          artifactMeta: {
            type: "object",
            properties: {
              viewType: { type: "string" },
              title: { type: "string" },
              viewConfig: { type: ["object", "string"] as const, properties: {}, additionalProperties: true },
            },
          },
          artifact_view: { type: "object", properties: {}, additionalProperties: true },
          existingText: { type: "string" },
          tone: { type: "string" },
          isNotebook: { type: "boolean" },
        },
      } as const,
      responses: {
        200: {
          description: "AI-generated post draft",
          schema: {
            type: "object",
            properties: {
              draft: { type: "string", required: true },
              notebookTitle: { type: "string", required: true },
              notebookSummary: { type: "string", required: true },
              domain: { type: "string", required: true },
              highlights: { type: "array", required: true, items: { type: "string" } },
              hashtags: { type: "array", required: true, items: { type: "string" } },
              suggestedHashtags: { type: "array", required: true, items: { type: "string" } },
              source: { type: "string", enum: ["remote-llm", "remote-deterministic"] as const, required: true },
              provider: { type: "string", enum: ["remote-llm", "remote-deterministic"] as const, required: true },
              model: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      const userId = req.user!.id;
      const { artifactId, artifact_id, artifactIds, artifactMeta, artifact_view, existingText, tone, isNotebook } =
        body ?? {};

      const rawArtId = artifactId ?? artifact_id;
      const resolvedArtifactId =
        rawArtId !== undefined && rawArtId !== null && String(rawArtId).trim().length > 0
          ? typeof rawArtId === "number"
            ? rawArtId
            : String(rawArtId).trim()
          : undefined;

      const resolvedMeta = artifactMeta
        ? {
            viewType: artifactMeta.viewType,
            title: artifactMeta.title,
            viewConfig:
              typeof artifactMeta.viewConfig === "string" ||
              (artifactMeta.viewConfig && typeof artifactMeta.viewConfig === "object")
                ? (artifactMeta.viewConfig as string | Record<string, unknown>)
                : undefined,
          }
        : artifact_view && typeof artifact_view === "object"
          ? {
              viewType: String(artifact_view["view_type"] || artifact_view["artifact_type"] || ""),
              title: typeof artifact_view["title"] === "string" ? artifact_view["title"] : undefined,
              viewConfig:
                (artifact_view["view_config"] as Record<string, unknown> | string | undefined) ?? artifact_view,
            }
          : undefined;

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
        ...(Array.isArray(artifactIds)
          ? artifactIds.map((id) => (typeof id === "number" ? id : String(id).trim()))
          : []),
      ];
      for (const aid of draftCandidateIds) {
        if (!canAttachArtifactView(database, aid, userId, req)) {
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
        send(200, result);
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to draft post from artifact") });
      }
    },
  );

  /**
   * POST /api/v1/social/ai/polish
   * Polishes, condenses, expands, or tags existing composer text using remote AI / domain classification.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/ai/polish",
      summary: "Polish or transform composer text using AI",
      tags: ["social", "ai"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          content: { type: "string" },
          text: { type: "string" },
          mode: { type: "string", enum: ["polish", "concise", "expand", "hashtags"] as const },
          artifactId: { type: ["number", "string"] as const },
          artifact_id: { type: ["number", "string"] as const },
        },
      } as const,
      responses: {
        200: {
          description: "Polished post text",
          schema: {
            type: "object",
            properties: {
              polished: { type: "string", required: true },
              mode: { type: "string", enum: ["polish", "concise", "expand", "hashtags"] as const, required: true },
              domain: { type: "string", required: true },
              hashtags: { type: "array", required: true, items: { type: "string" } },
              suggestedHashtags: { type: "array", required: true, items: { type: "string" } },
              source: { type: "string", enum: ["remote-llm", "remote-deterministic"] as const, required: true },
              provider: { type: "string", enum: ["remote-llm", "remote-deterministic"] as const, required: true },
              model: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      const userId = req.user!.id;
      const { content, text, mode, artifactId, artifact_id } = body ?? {};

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

      if (resolvedArtifactId !== undefined && !canAttachArtifactView(database, resolvedArtifactId, userId, req)) {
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
        send(200, result);
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to polish post content") });
      }
    },
  );

  /**
   * GET /api/v1/social/filters
   * Lists Mastodon v2-style keyword/phrase content filters for the authenticated user
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/filters",
      summary: "List personal content filters",
      tags: ["social", "filters"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "User content filters",
          schema: {
            type: "object",
            properties: {
              filters: { type: "array", required: true, items: CONTENT_FILTER_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const filters = database.listContentFilters(req.user!.id);
        send(200, { filters });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list content filters") });
      }
    },
  );

  /**
   * POST /api/v1/social/filters
   * Creates a new personal content filter
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/filters",
      summary: "Create a personal content filter",
      tags: ["social", "filters"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          title: { type: "string", required: true },
          context: { type: "array", items: { type: "string" } },
          filter_action: { type: "string", enum: ["warn", "hide", "drop"] as const },
          filterAction: { type: "string", enum: ["warn", "hide", "drop"] as const },
          keywords: { type: "array" },
          keywords_attributes: { type: "array" },
          expires_at: { type: "string", nullable: true },
          expiresAt: { type: "string", nullable: true },
        },
      } as const,
      responses: {
        201: {
          description: "Content filter created",
          schema: {
            type: "object",
            properties: {
              filter: { ...CONTENT_FILTER_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      if (isPublicDbModeEnabled()) {
        res.status(403).json({ error: "Server-side content filters are disabled in Public-Database Mode." });
        return;
      }
      const { title, context, filter_action, filterAction, keywords, keywords_attributes, expires_at, expiresAt } =
        body ?? {};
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
          keywords: mapFilterKeywords(rawKeywords),
          expiresAt: expires_at ?? expiresAt ?? null,
        });
        send(201, { filter });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to create content filter" });
      }
    },
  );

  /**
   * PUT /api/v1/social/filters/:id
   */
  registerTypedRoute(
    router,
    {
      method: "put",
      mountPath: "/api/v1/social",
      path: "/filters/:id",
      summary: "Update a personal content filter",
      tags: ["social", "filters"],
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
          title: { type: "string" },
          context: { type: "array", items: { type: "string" } },
          filter_action: { type: "string", enum: ["warn", "hide", "drop"] as const },
          filterAction: { type: "string", enum: ["warn", "hide", "drop"] as const },
          keywords: { type: "array" },
          keywords_attributes: { type: "array" },
          expires_at: { type: "string", nullable: true },
          expiresAt: { type: "string", nullable: true },
        },
      } as const,
      responses: {
        200: {
          description: "Content filter updated",
          schema: {
            type: "object",
            properties: {
              filter: { ...CONTENT_FILTER_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const filterId = Number(params.id);
      const { title, context, filter_action, filterAction, keywords, keywords_attributes, expires_at, expiresAt } =
        body ?? {};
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
          keywords: rawKeywords ? mapFilterKeywords(rawKeywords) : undefined,
          expiresAt: expires_at !== undefined ? expires_at : expiresAt,
        });
        if (!filter) {
          res.status(404).json({ error: "Content filter not found" });
          return;
        }
        send(200, { filter });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to update content filter" });
      }
    },
  );

  /**
   * DELETE /api/v1/social/filters/:id
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/social",
      path: "/filters/:id",
      summary: "Delete a personal content filter",
      tags: ["social", "filters"],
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
          description: "Content filter deleted",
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
      const filterId = Number(params.id);
      try {
        const deleted = database.deleteContentFilter(filterId, req.user!.id);
        if (!deleted) {
          res.status(404).json({ error: "Content filter not found" });
          return;
        }
        send(200, { success: true });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to delete content filter") });
      }
    },
  );

  return router;
}
