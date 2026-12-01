// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Response, type Router } from "express";
import crypto from "node:crypto";

import type { LibraryDatabase } from "../../database.js";
import { requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { assertSafePublicUrl } from "../../util/ssrf.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { isSafeProfileUrl, requireAccountWriteScope } from "./user-helpers.js";

const BOT_ID_PARAM_SCHEMA = {
  type: "object",
  properties: {
    botId: { type: "string", required: true, description: "Bot user ID." },
  },
} as const;

const BOT_LIST_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    username: { type: "string", required: true },
    display_name: { type: "string", required: true },
    avatar_url: { type: "string", required: true },
    bio: { type: "string", required: true },
    bot_scopes: { type: "string" },
    bot_system_prompt: { type: "string" },
    bot_model: { type: "string" },
    bot_api_key: { type: "string", required: true, nullable: true },
    bot_endpoint_url: { type: "string" },
    bot_last_used_at: { type: "string" },
    created_at: { type: "string", required: true },
    has_bot_api_key: { type: "boolean", required: true },
  },
} as const;

const CREATED_BOT_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    username: { type: "string", required: true },
    display_name: { type: "string" },
    bio: { type: "string" },
    avatar_url: { type: "string" },
    bot_model: { type: "string" },
    bot_endpoint_url: { type: "string" },
    bot_system_prompt: { type: "string" },
    bot_scopes: { type: "string" },
    has_api_key: { type: "boolean" },
    has_bot_api_key: { type: "boolean" },
    bot_last_used_at: { type: "string", nullable: true },
    created_at: { type: "string" },
  },
} as const;

const UPDATED_BOT_SCHEMA = {
  type: "object",
  nullable: true,
  properties: {
    id: { type: "number", required: true },
    owner_id: { type: "number", required: true },
    username: { type: "string", required: true },
    display_name: { type: "string", required: true },
    avatar_url: { type: "string", required: true },
    bio: { type: "string", required: true },
    bot_scopes: { type: "string", required: true },
    bot_system_prompt: { type: "string", required: true },
    bot_model: { type: "string", required: true },
    bot_api_key: { type: "string", required: true, nullable: true },
    bot_endpoint_url: { type: "string", required: true, nullable: true },
    bot_last_used_at: { type: "string", required: true, nullable: true },
    has_bot_api_key: { type: "boolean", required: true },
  },
} as const;

function validateBotEndpointUrl(endpointUrl: unknown, res: Response): boolean {
  if (endpointUrl && typeof endpointUrl === "string" && endpointUrl.trim().length > 0) {
    try {
      if (process.env["NODE_ENV"] === "production") {
        assertSafePublicUrl(endpointUrl.trim());
      } else {
        new URL(endpointUrl.trim());
      }
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Invalid bot endpoint URL" });
      return false;
    }
  }
  return true;
}

const ALLOWED_BOT_SCOPES = new Set([
  "social:read",
  "social:write",
  "social:simulate",
  "modelica:validate",
  "repos:read",
  "repos:review",
  "packages:read",
]);

function sanitizeBotScopes(rawScopes: unknown): { valid: boolean; normalized: string; invalidScope?: string } {
  if (rawScopes === undefined || rawScopes === null || rawScopes === "") {
    return { valid: true, normalized: "social:read,social:write" };
  }
  const list = Array.isArray(rawScopes)
    ? rawScopes.map((s) => String(s).trim()).filter(Boolean)
    : typeof rawScopes === "string"
      ? rawScopes
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  if (list.length === 0) {
    return { valid: true, normalized: "social:read,social:write" };
  }
  for (const scope of list) {
    if (!ALLOWED_BOT_SCOPES.has(scope)) {
      return { valid: false, normalized: "", invalidScope: scope };
    }
  }
  return { valid: true, normalized: list.join(",") };
}

export function createMeBotsRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/users/me/bots
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/bots",
      summary: "List authenticated user's bot accounts",
      tags: ["users", "bots"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "List of owned bot accounts",
          schema: {
            type: "object",
            properties: {
              bots: { type: "array", required: true, items: BOT_LIST_ITEM_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      const userId = req.user!.id;
      const bots = database.getUserBots(userId).map((b) => ({
        ...b,
        has_bot_api_key: Boolean(b.bot_api_key),
        bot_api_key: b.bot_api_key ? "••••••••" : null,
      }));
      send(200, { bots });
    },
  );

  /**
   * POST /api/v1/users/me/bots
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/bots",
      summary: "Create a new bot account",
      tags: ["users", "bots"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireAccountWriteScope],
      body: {
        type: "object",
        properties: {
          username: { type: "string", required: true },
          display_name: { type: "string", required: true },
          bio: { type: "string" },
          avatar_url: { type: "string" },
          scopes: { type: "string" },
          system_prompt: { type: "string" },
          model: { type: "string" },
          api_key: { type: "string" },
          endpoint_url: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Bot account created",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              bot: { ...CREATED_BOT_SCHEMA, required: true },
              token: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const userId = req.user!.id;
      const { username, display_name, bio, avatar_url, scopes, system_prompt, model, api_key, endpoint_url } =
        body ?? {};

      if (!username || !display_name) {
        res.status(400).json({ error: "Missing username or display_name" });
        return;
      }

      if (!isSafeProfileUrl(avatar_url)) {
        res.status(400).json({ error: "Bot avatar URL must use http://, https://, or a relative path" });
        return;
      }

      const scopeCheck = sanitizeBotScopes(scopes);
      if (!scopeCheck.valid) {
        res.status(400).json({
          error: `Invalid or forbidden bot scope '${scopeCheck.invalidScope}'. Allowed bot scopes: ${Array.from(ALLOWED_BOT_SCOPES).join(", ")}`,
        });
        return;
      }

      if (database.getUserByUsername(username)) {
        res.status(409).json({ error: "Username already taken" });
        return;
      }

      if (!validateBotEndpointUrl(endpoint_url, res)) {
        return;
      }

      // Generate a secure API token for the bot
      const rawToken = crypto.randomBytes(32).toString("hex");
      const tokenPrefix = "ms_bot_";
      const fullToken = `${tokenPrefix}${rawToken}`;

      // Hash the token before storing
      const tokenHash = crypto.createHash("sha256").update(fullToken).digest("hex");

      const bot = database.createBot(
        userId,
        username,
        display_name,
        bio || "",
        avatar_url || "",
        tokenHash,
        scopeCheck.normalized,
        system_prompt || "",
        model || "gemini-1.5-flash",
        api_key || "",
        endpoint_url || "",
      );

      send(200, { success: true, bot, token: fullToken });
    },
  );

  /**
   * PATCH /api/v1/users/me/bots/:botId
   */
  registerTypedRoute(
    router,
    {
      method: "patch",
      mountPath: "/api/v1/users",
      path: "/me/bots/:botId",
      summary: "Update bot settings",
      tags: ["users", "bots"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireAccountWriteScope],
      params: BOT_ID_PARAM_SCHEMA,
      body: {
        type: "object",
        properties: {
          display_name: { type: "string" },
          bio: { type: "string" },
          avatar_url: { type: "string" },
          scopes: { type: "string" },
          system_prompt: { type: "string" },
          model: { type: "string" },
          api_key: { type: "string" },
          endpoint_url: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Bot settings updated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              bot: { ...UPDATED_BOT_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, body, send }) => {
      const userId = req.user!.id;
      const botId = parseInt(params.botId, 10);

      if (isNaN(botId)) {
        res.status(400).json({ error: "Invalid bot ID" });
        return;
      }

      const bot = database.getBotById(botId);
      if (!bot || bot.owner_id !== userId) {
        res.status(404).json({ error: "Bot not found" });
        return;
      }

      const { display_name, bio, avatar_url, scopes, system_prompt, model, api_key, endpoint_url } = body ?? {};
      if (avatar_url !== undefined && !isSafeProfileUrl(avatar_url)) {
        res.status(400).json({ error: "Bot avatar URL must use http://, https://, or a relative path" });
        return;
      }
      let validatedScopes: string | undefined;
      if (scopes !== undefined) {
        const scopeCheck = sanitizeBotScopes(scopes);
        if (!scopeCheck.valid) {
          res.status(400).json({
            error: `Invalid or forbidden bot scope '${scopeCheck.invalidScope}'. Allowed bot scopes: ${Array.from(ALLOWED_BOT_SCOPES).join(", ")}`,
          });
          return;
        }
        validatedScopes = scopeCheck.normalized;
      }
      if (!validateBotEndpointUrl(endpoint_url, res)) {
        return;
      }
      database.updateBotSettings(userId, botId, {
        displayName: display_name,
        bio,
        avatarUrl: avatar_url,
        scopes: validatedScopes,
        systemPrompt: system_prompt,
        model,
        apiKey: api_key,
        endpointUrl: endpoint_url,
      });

      const updatedBot = database.getBotById(botId);
      send(200, {
        success: true,
        bot: updatedBot
          ? {
              ...updatedBot,
              has_bot_api_key: Boolean(updatedBot.bot_api_key),
              bot_api_key: updatedBot.bot_api_key ? "••••••••" : null,
            }
          : null,
      });
    },
  );

  /**
   * POST /api/v1/users/me/bots/:botId/rotate-token
   * Regenerates and hashes a fresh bearer token for the bot, invalidating the previous token.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/bots/:botId/rotate-token",
      summary: "Rotate bot API bearer token",
      tags: ["users", "bots"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireAccountWriteScope],
      params: BOT_ID_PARAM_SCHEMA,
      responses: {
        200: {
          description: "Bot token rotated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              token: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, send }) => {
      const userId = req.user!.id;
      const botId = parseInt(params.botId, 10);

      if (isNaN(botId)) {
        res.status(400).json({ error: "Invalid bot ID" });
        return;
      }

      const bot = database.getBotById(botId);
      if (!bot || bot.owner_id !== userId) {
        res.status(404).json({ error: "Bot not found" });
        return;
      }

      const rawToken = crypto.randomBytes(32).toString("hex");
      const fullToken = `ms_bot_${rawToken}`;
      const tokenHash = crypto.createHash("sha256").update(fullToken).digest("hex");

      const rotated = database.rotateBotToken(userId, botId, tokenHash);
      if (!rotated) {
        res.status(404).json({ error: "Bot not found" });
        return;
      }

      database.logAudit({
        actorId: userId,
        action: "bot_token_rotated",
        resourceType: "bot",
        resourceId: String(botId),
        details: { botUsername: bot.username },
      });

      send(200, { success: true, token: fullToken });
    },
  );

  /**
   * DELETE /api/v1/users/me/bots/:botId
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/users",
      path: "/me/bots/:botId",
      summary: "Delete a bot account",
      tags: ["users", "bots"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireAccountWriteScope],
      params: BOT_ID_PARAM_SCHEMA,
      responses: {
        200: {
          description: "Bot account deleted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, send }) => {
      const userId = req.user!.id;
      const botId = parseInt(params.botId, 10);

      if (isNaN(botId)) {
        res.status(400).json({ error: "Invalid bot ID" });
        return;
      }

      database.deleteBot(userId, botId);
      send(200, { success: true });
    },
  );

  return router;
}
