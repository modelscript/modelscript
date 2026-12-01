// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";
import type { LibraryDatabase } from "../database.js";
import { registerTypedRoute } from "../middleware/typed-route.js";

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
  },
} as const;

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
}

export function searchRouter(database: LibraryDatabase): Router {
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
    ({ query, res, send }) => {
      const q = query.q ?? "";
      const rawLimit = Number(query.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 50) : 3;

      if (!q || typeof q !== "string") {
        send(200, { topics: [], users: [], packages: [], repositories: [] });
        return;
      }

      try {
        const results = database.globalSearch(q.slice(0, 200), limit) as SearchCompletionsPayload;
        send(200, results);
      } catch {
        res.status(500).json({ error: "Search failed" });
      }
    },
  );

  return router;
}
