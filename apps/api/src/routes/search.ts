// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";
import type { LibraryDatabase } from "../database.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import type { FeatureFlagService } from "../services/feature-flag-service.js";

const SEARCH_COMPLETIONS_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    topics: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          id: { type: "number", required: true },
          display_name: { type: "string", required: true },
          current_score: { type: "number", required: true },
        },
        additionalProperties: true,
      },
    },
    users: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          id: { type: "number", required: true },
          username: { type: "string", required: true },
          display_name: { type: "string", nullable: true },
          avatar_url: { type: "string", nullable: true },
          bio: { type: "string", nullable: true },
        },
        additionalProperties: true,
      },
    },
    packages: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          id: { type: "number", required: true },
          name: { type: "string", required: true },
          description: { type: "string", nullable: true },
        },
        additionalProperties: true,
      },
    },
    repositories: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          id: { type: "number", required: true },
          provider: { type: "string", required: true },
          namespace: { type: "string", required: true },
          project: { type: "string", required: true },
          description: { type: "string", nullable: true },
          avatar_url: { type: "string", nullable: true },
        },
        additionalProperties: true,
      },
    },
    wikiArticles: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          slug: { type: "string", required: true },
          title: { type: "string", required: true },
          domain: { type: "string", required: true },
          tier: { type: "string", required: true },
        },
        additionalProperties: true,
      },
    },
    qaThreads: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
          title: { type: "string", required: true },
          domain: { type: "string", required: true },
          status: { type: "string", required: true },
          upvotes: { type: "number", required: true },
        },
        additionalProperties: true,
      },
    },
  },
} as const;

interface WikiArticleCompletion {
  slug: string;
  title: string;
  domain: string;
  tier: string;
}

interface QaThreadCompletion {
  id: string;
  title: string;
  domain: string;
  status: string;
  upvotes: number;
}

interface SearchCompletionsPayload {
  topics: Array<{ id: number; display_name: string; current_score: number }>;
  users: Array<{
    id: number;
    username: string;
    display_name?: string | null | undefined;
    avatar_url?: string | null | undefined;
    bio?: string | null | undefined;
  }>;
  packages: Array<{ id: number; name: string; description?: string | null | undefined }>;
  repositories: Array<{
    id: number;
    provider: string;
    namespace: string;
    project: string;
    description?: string | null | undefined;
    avatar_url?: string | null | undefined;
  }>;
  wikiArticles: WikiArticleCompletion[];
  qaThreads: QaThreadCompletion[];
}

function escapeSqlLike(input: string): string {
  return input.replace(/([%_\\])/g, "\\$1");
}

function tokenizeSearchQuery(rawQuery: string): string[] {
  return rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^#/, ""))
    .filter(Boolean)
    .slice(0, 10);
}

function searchWikiArticles(database: LibraryDatabase, rawQuery: string, limit: number): WikiArticleCompletion[] {
  const tokens = tokenizeSearchQuery(rawQuery);
  if (tokens.length === 0) return [];

  try {
    const escapedTokens = tokens.map((tok) => escapeSqlLike(tok.toLowerCase()));
    const primary = escapedTokens[0]!;
    const prefix = `${primary}%`;
    const clauses = escapedTokens
      .map(
        () =>
          `(LOWER(slug) LIKE ? ESCAPE '\\' OR LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(summary, '')) LIKE ? ESCAPE '\\' OR LOWER(domain) LIKE ? ESCAPE '\\')`,
      )
      .join(" AND ");
    const params = escapedTokens.flatMap((tok) => [`%${tok}%`, `%${tok}%`, `%${tok}%`, `%${tok}%`]);

    const rows = database.db
      .prepare(
        `SELECT slug, title, domain, tier
         FROM wiki_articles
         WHERE ${clauses}
         ORDER BY
           CASE
             WHEN LOWER(slug) = ? OR LOWER(title) = ? THEN 2
             WHEN LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(slug) LIKE ? ESCAPE '\\' THEN 1
             ELSE 0
           END DESC,
           updated_at DESC
         LIMIT ?`,
      )
      .all(...params, tokens[0]!.toLowerCase(), tokens[0]!.toLowerCase(), prefix, prefix, limit) as Array<
      Record<string, unknown>
    >;

    return rows.map((row) => ({
      slug: String(row["slug"] ?? ""),
      title: String(row["title"] ?? ""),
      domain: String(row["domain"] ?? "general"),
      tier: String(row["tier"] ?? "draft"),
    }));
  } catch {
    return [];
  }
}

function searchQaThreads(database: LibraryDatabase, rawQuery: string, limit: number): QaThreadCompletion[] {
  const tokens = tokenizeSearchQuery(rawQuery);
  if (tokens.length === 0) return [];

  try {
    const escapedTokens = tokens.map((tok) => escapeSqlLike(tok.toLowerCase()));
    const primary = escapedTokens[0]!;
    const prefix = `${primary}%`;
    const clauses = escapedTokens
      .map(
        () =>
          `(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(body_md) LIKE ? ESCAPE '\\' OR LOWER(domain) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(wiki_slug, '')) LIKE ? ESCAPE '\\')`,
      )
      .join(" AND ");
    const params = escapedTokens.flatMap((tok) => [`%${tok}%`, `%${tok}%`, `%${tok}%`, `%${tok}%`]);

    const rows = database.db
      .prepare(
        `SELECT id, title, domain, status, upvotes
         FROM qa_threads
         WHERE ${clauses}
         ORDER BY
           CASE
             WHEN LOWER(title) = ? THEN 2
             WHEN LOWER(title) LIKE ? ESCAPE '\\' THEN 1
             ELSE 0
           END DESC,
           upvotes DESC,
           updated_at DESC
         LIMIT ?`,
      )
      .all(...params, tokens[0]!.toLowerCase(), prefix, limit) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      id: String(row["id"] ?? ""),
      title: String(row["title"] ?? ""),
      domain: String(row["domain"] ?? "general"),
      status: String(row["status"] ?? "open"),
      upvotes: Number(row["upvotes"] ?? 0),
    }));
  } catch {
    return [];
  }
}

export function searchRouter(database: LibraryDatabase, featureFlagService?: FeatureFlagService): Router {
  const router = createRouter();

  /**
   * GET /api/v1/search/completions
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/search",
      path: "/completions",
      summary: "Get global search autocomplete completions",
      tags: ["search"],
      query: {
        type: "object",
        properties: {
          q: { type: "string", description: "Search query string." },
          limit: { type: "string", description: "Maximum number of completions per category (1-50)." },
        },
      } as const,
      responses: {
        200: {
          description: "Categorized search completions",
          schema: SEARCH_COMPLETIONS_RESPONSE_SCHEMA,
        },
      },
    },
    ({ req, query, res, send }) => {
      const q = query.q ?? "";
      const rawLimit = Number(query.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 50) : 3;

      if (!q || typeof q !== "string") {
        send(200, { topics: [], users: [], packages: [], repositories: [], wikiArticles: [], qaThreads: [] });
        return;
      }

      try {
        const safeQuery = q.slice(0, 200);
        const results = database.globalSearch(safeQuery, limit) as Omit<
          SearchCompletionsPayload,
          "wikiArticles" | "qaThreads"
        >;
        const allowEncyclopedia = !featureFlagService || featureFlagService.isEnabled("encyclopedia", req.user);
        const allowQa = !featureFlagService || featureFlagService.isEnabled("qa_portal", req.user);
        const wikiArticles = allowEncyclopedia ? searchWikiArticles(database, safeQuery, limit) : [];
        const qaThreads = allowQa ? searchQaThreads(database, safeQuery, limit) : [];
        send(200, {
          ...results,
          wikiArticles,
          qaThreads,
        });
      } catch {
        res.status(500).json({ error: "Search failed" });
      }
    },
  );

  return router;
}
