// SPDX-License-Identifier: AGPL-3.0-or-later

import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createModelScriptMcpServer, type ServerContext } from "@modelscript/mcp";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LibraryDatabase } from "../database.js";
import { JWT_SECRET, isAccountBlocked } from "../middleware/auth-middleware.js";
import { checkComputeQuota, resolveRequestUserId } from "../services/hpc/quota-guard.js";

const MAX_MCP_SESSIONS = 200;

interface ActiveSession {
  transport: SSEServerTransport;
  server: ReturnType<typeof createModelScriptMcpServer>;
  ctx: ServerContext;
  userId: number;
}

export function mcpRouter(database: LibraryDatabase): Router {
  const router = createRouter();
  const sessions = new Map<string, ActiveSession>();

  function resolveAuth(req: Request): number | null {
    let token: string | undefined;
    const authHeader = req.headers["authorization"];
    if (authHeader && authHeader.startsWith("Bearer ")) {
      token = authHeader.substring(7);
    } else if (req.query?.["token"] && typeof req.query["token"] === "string") {
      token = req.query["token"];
    }

    if (token) {
      if (token.startsWith("ms_pat_")) {
        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
        const tokenRecord = database.getApiTokenByHash(tokenHash);
        if (!tokenRecord) return null;
        if (tokenRecord.expires_at && new Date(tokenRecord.expires_at).getTime() < Date.now()) return null;
        const u = database.getUserById(tokenRecord.user_id);
        if (u && !isAccountBlocked(u.status)) return u.id;
        return null;
      }
      if (token.startsWith("ms_bot_")) {
        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
        const botUser = database.getUserByBotTokenHash(tokenHash);
        if (botUser && !isAccountBlocked(botUser.status)) return botUser.id;
        return null;
      }
      try {
        const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] }) as
          | {
              id?: number | undefined;
              scope?: string | undefined;
              purpose?: string | undefined;
              tokenVersion?: number | undefined;
            }
          | string;
        if (
          typeof decoded === "object" &&
          decoded !== null &&
          decoded.id &&
          decoded.scope !== "2fa_challenge" &&
          decoded.purpose !== "2fa_challenge"
        ) {
          const u = database.getUserById(decoded.id);
          if (u && !isAccountBlocked(u.status) && (decoded.tokenVersion ?? 1) === (u.token_version ?? 1)) {
            return u.id;
          }
        }
        return null;
      } catch {
        return null;
      }
    }

    return resolveRequestUserId(req, database);
  }

  function resolveTenantWorkspaceRoot(userId: number | null | undefined): string {
    const tenantTag = userId !== null && userId !== undefined && Number.isFinite(userId) ? String(userId) : "anon";
    const tenantRoot = path.join(os.tmpdir(), "modelscript-mcp-tenants", `user-${tenantTag}`);
    fs.mkdirSync(tenantRoot, { recursive: true, mode: 0o700 });
    return tenantRoot;
  }

  function buildServerContext(userId: number): ServerContext {
    return {
      current: null,
      userId,
      workspaceRoot: resolveTenantWorkspaceRoot(userId),
      checkQuota: async ({ profile = "standard" }) => {
        const q = checkComputeQuota(userId, profile, database);
        return {
          allowed: q.allowed,
          reason: q.reason,
          creditBalance: q.userBalance,
          required: q.estimatedCost,
          profileId: q.profileId,
        };
      },
      deductCredits: async ({ costCredits, toolName, details }) => {
        if (costCredits > 0) {
          const result = database.deductUserCredits(userId, costCredits, null, `Hosted MCP: ${toolName}`, details);
          if (!result.success) {
            const err = new Error(
              `Insufficient compute credits to cover ${costCredits} cr for MCP tool '${toolName}' (balance: ${result.newBalance} cr).`,
            ) as Error & { status?: number; statusCode?: number };
            err.status = 402;
            err.statusCode = 402;
            throw err;
          }
        }
      },
      socialBridge: {
        getPost: async (postId: number) => database.getPost(postId, userId),
        getReplies: async (postId: number) => database.getReplies(postId, userId),
        createPost: async (params) => {
          const requestedAuthorId = params.authorId !== undefined ? Number(params.authorId) : userId;
          if (requestedAuthorId !== userId) {
            const maybeBot = database.getBotById(requestedAuthorId);
            if (!maybeBot || maybeBot.owner_id !== userId) {
              throw new Error("Forbidden: Cannot create a post on behalf of another user");
            }
          }
          const user = database.getUserById(requestedAuthorId);
          if (user?.account_type === "bot") {
            const bot = database.getBotById(requestedAuthorId);
            const scopes = (bot?.bot_scopes || "").split(",").map((s) => s.trim());
            if (!scopes.includes("social:write")) {
              throw new Error("Bot lacks social:write scope");
            }
          }
          return database.createPost(requestedAuthorId, params.content, params.artifactViewId, params.replyToId);
        },
      },
    };
  }

  // POST /api/v1/mcp — Streamable HTTP MCP endpoint (stateless JSON-RPC / SSE)
  router.post("/mcp", async (req: Request, res: Response) => {
    const userId = resolveAuth(req);
    if (!userId) {
      res.status(401).json({
        error: "Unauthorized",
        message: "Valid authentication token required for Streamable HTTP MCP gateway.",
      });
      return;
    }

    const transport = new StreamableHTTPServerTransport({});
    const mcpServer = createModelScriptMcpServer(buildServerContext(userId));
    res.on("close", () => {
      void transport.close();
      void mcpServer.close();
    });
    try {
      await mcpServer.connect(transport as unknown as Parameters<typeof mcpServer.connect>[0]);
      await transport.handleRequest(req, res, req.body);
    } catch (err: unknown) {
      const status =
        (err as { status?: number; statusCode?: number } | null)?.status ??
        (err as { status?: number; statusCode?: number } | null)?.statusCode;
      if (!res.headersSent) {
        if (status === 402) {
          res.status(402).json({
            error: "Payment Required",
            message: err instanceof Error ? err.message : "Insufficient compute credits.",
          });
          return;
        }
        res.status(500).json({ error: "MCP request failed" });
      }
    }
  });

  // GET /api/v1/mcp/sse — SSE handshake for MCP clients (Cursor, Claude Desktop, autonomous agents)
  router.get("/mcp/sse", async (req: Request, res: Response) => {
    const userId = resolveAuth(req);
    if (!userId) {
      res.status(401).json({
        error: "Unauthorized",
        message:
          "Valid authentication token required to connect to hosted MCP gateway. Pass Authorization header or '?token=<token>'.",
      });
      return;
    }

    if (sessions.size >= MAX_MCP_SESSIONS) {
      res.status(429).json({
        error: "Too many active MCP sessions. Please close unused connections and try again.",
      });
      return;
    }

    const ctx = buildServerContext(userId);
    const transport = new SSEServerTransport("/api/v1/mcp/messages", res);
    const mcpServer = createModelScriptMcpServer(ctx);

    const sessionId = transport.sessionId;
    sessions.set(sessionId, { transport, server: mcpServer, ctx, userId });

    req.on("close", () => {
      sessions.delete(sessionId);
    });

    await mcpServer.connect(transport);
  });

  // POST /api/v1/mcp/messages — Incoming JSON-RPC calls for an active SSE session
  router.post("/mcp/messages", async (req: Request, res: Response) => {
    const sessionId = req.query["sessionId"] as string;
    if (!sessionId || !sessions.has(sessionId)) {
      res.status(404).json({ error: "Session not found or expired." });
      return;
    }

    const session = sessions.get(sessionId)!;
    const callerId = resolveAuth(req);
    if (callerId === null) {
      res.status(401).json({ error: "Authentication required for MCP session messages." });
      return;
    }
    if (callerId !== null && callerId !== session.userId) {
      res.status(403).json({ error: "Session belongs to a different user." });
      return;
    }
    const owner = database.getUserById(session.userId);
    if (!owner || isAccountBlocked(owner.status)) {
      sessions.delete(sessionId);
      res.status(403).json({ error: "Account is suspended or blocked." });
      return;
    }
    await session.transport.handlePostMessage(req, res);
  });

  return router;
}
