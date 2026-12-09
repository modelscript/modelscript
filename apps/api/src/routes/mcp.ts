// SPDX-License-Identifier: AGPL-3.0-or-later

import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  createModelScriptMcpServer,
  disposeServerContext,
  InvalidMcpProfileError,
  type ServerContext,
} from "@modelscript/mcp";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LibraryDatabase } from "../database.js";
import { extractTrustedClientIp, isAccountBlocked, verifySessionJwt } from "../middleware/auth-middleware.js";
import { aiChatRateLimiter, defaultApiLimiter } from "../middleware/rate-limiter.js";
import { checkComputeQuota, resolveRequestUserId } from "../services/hpc/quota-guard.js";
import { isIpInAllowlist } from "../util/cidr-matcher.js";

const MAX_MCP_SESSIONS = 200;
const MAX_MCP_SESSIONS_PER_USER = 10;
const ALLOWED_MCP_PAT_SCOPES = new Set(["*", "admin", "mcp", "mcp:use", "mcp:tools", "mcp:read", "mcp:write"]);

interface ActiveSession {
  transport: SSEServerTransport;
  server: ReturnType<typeof createModelScriptMcpServer>;
  ctx: ServerContext;
  userId: number;
}

interface McpAuthResult {
  userId: number | null;
  status?: 401 | 403;
  error?: string;
  requiredScopes?: string[];
  currentScopes?: string[];
}

function extractMcpProfile(req: Request): string | undefined {
  const q = req.query?.["profile"];
  if (typeof q === "string" && q.trim() !== "") return q.trim();
  const hdr = req.headers["x-modelscript-profile"];
  if (typeof hdr === "string" && hdr.trim() !== "") return hdr.trim();
  return undefined;
}

export function mcpRouter(database: LibraryDatabase): Router {
  const router = createRouter();
  router.use(defaultApiLimiter);
  const sessions = new Map<string, ActiveSession>();

  function resolveAuth(req: Request): McpAuthResult {
    let token: string | undefined;
    const authHeader = req.headers["authorization"];
    if (authHeader && authHeader.startsWith("Bearer ")) {
      token = authHeader.substring(7);
    } else if (req.query?.["token"] && typeof req.query["token"] === "string") {
      const allowQueryToken =
        process.env["ALLOW_QUERY_STRING_TOKEN"] === "true" ||
        (process.env["NODE_ENV"] === "test" && process.env["ALLOW_QUERY_STRING_TOKEN"] !== "false");
      if (!allowQueryToken) {
        return { userId: null, status: 401, error: "Query string token authentication is disabled" };
      }
      token = req.query["token"];
    }

    if (token) {
      if (token.startsWith("ms_pat_")) {
        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
        const tokenRecord = database.getApiTokenByHash(tokenHash);
        if (!tokenRecord) {
          return { userId: null, status: 401, error: "Invalid API token" };
        }
        if (tokenRecord.expires_at && new Date(tokenRecord.expires_at).getTime() < Date.now()) {
          return { userId: null, status: 401, error: "API token has expired" };
        }
        const clientIp = extractTrustedClientIp(req);
        if (tokenRecord.ip_allowlist && !isIpInAllowlist(clientIp, tokenRecord.ip_allowlist)) {
          return {
            userId: null,
            status: 403,
            error: `Access denied: client IP address (${clientIp}) is not permitted by API token IP allowlist`,
          };
        }
        const scopes = Array.isArray(tokenRecord.scopes) ? tokenRecord.scopes : [];
        if (!scopes.some((s) => ALLOWED_MCP_PAT_SCOPES.has(s))) {
          return {
            userId: null,
            status: 403,
            error: "Insufficient permissions: missing required token scope for MCP gateway",
            requiredScopes: Array.from(ALLOWED_MCP_PAT_SCOPES),
            currentScopes: scopes,
          };
        }
        const u = database.getUserById(tokenRecord.user_id);
        if (u && !isAccountBlocked(u.status)) {
          database.touchApiToken(tokenRecord.id, clientIp);
          return { userId: u.id };
        }
        return { userId: null, status: 401, error: "User account inactive or not found" };
      }
      if (token.startsWith("ms_bot_")) {
        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
        const botUser = database.getUserByBotTokenHash(tokenHash);
        if (botUser && !isAccountBlocked(botUser.status)) {
          if (botUser.owner_id) {
            const owner = database.getUserById(botUser.owner_id);
            if (owner && isAccountBlocked(owner.status)) {
              return { userId: null, status: 403, error: `Bot owner account is ${owner.status}.` };
            }
          }
          return { userId: botUser.id };
        }
        return { userId: null, status: 401, error: "Invalid bot token" };
      }
      const decoded = verifySessionJwt(token, { database });
      return decoded ? { userId: decoded.id } : { userId: null, status: 401 };
    }

    return { userId: resolveRequestUserId(req, database) };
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
  router.post("/mcp", aiChatRateLimiter, async (req: Request, res: Response) => {
    const auth = resolveAuth(req);
    if (!auth.userId) {
      if (auth.status === 403) {
        res.status(403).json({
          error: auth.error || "Forbidden",
          ...(auth.requiredScopes ? { requiredScopes: auth.requiredScopes, currentScopes: auth.currentScopes } : {}),
        });
        return;
      }
      res.status(401).json({
        error: "Unauthorized",
        message: auth.error || "Valid authentication token required for Streamable HTTP MCP gateway.",
      });
      return;
    }
    const userId = auth.userId;

    const profileQuery = extractMcpProfile(req);
    const ctx = buildServerContext(userId);
    let mcpServer: ReturnType<typeof createModelScriptMcpServer>;
    try {
      mcpServer = createModelScriptMcpServer(ctx, profileQuery !== undefined ? { profile: profileQuery } : undefined);
    } catch (err: unknown) {
      ctx.jobManager?.cancelAll();
      void disposeServerContext(ctx);
      if (err instanceof InvalidMcpProfileError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }

    const transport = new StreamableHTTPServerTransport({});
    res.on("close", () => {
      ctx.jobManager?.cancelAll();
      void disposeServerContext(ctx);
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
  router.get("/mcp/sse", aiChatRateLimiter, async (req: Request, res: Response) => {
    const auth = resolveAuth(req);
    if (!auth.userId) {
      if (auth.status === 403) {
        res.status(403).json({
          error: auth.error || "Forbidden",
          ...(auth.requiredScopes ? { requiredScopes: auth.requiredScopes, currentScopes: auth.currentScopes } : {}),
        });
        return;
      }
      res.status(401).json({
        error: "Unauthorized",
        message:
          auth.error ||
          "Valid authentication token required to connect to hosted MCP gateway. Pass Authorization header or '?token=<token>'.",
      });
      return;
    }
    const userId = auth.userId;

    if (sessions.size >= MAX_MCP_SESSIONS) {
      res.status(429).json({
        error: "Too many active MCP sessions. Please close unused connections and try again.",
      });
      return;
    }
    let userSessionCount = 0;
    for (const s of sessions.values()) {
      if (s.userId === userId) userSessionCount++;
    }
    if (userSessionCount >= MAX_MCP_SESSIONS_PER_USER) {
      res.status(429).json({
        error: "Too many active MCP sessions for your account. Please close unused connections and try again.",
      });
      return;
    }

    const ctx = buildServerContext(userId);
    const profileQuery = extractMcpProfile(req);
    let mcpServer: ReturnType<typeof createModelScriptMcpServer>;
    try {
      mcpServer = createModelScriptMcpServer(ctx, profileQuery !== undefined ? { profile: profileQuery } : undefined);
    } catch (err: unknown) {
      ctx.jobManager?.cancelAll();
      void disposeServerContext(ctx);
      if (err instanceof InvalidMcpProfileError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }

    const transport = new SSEServerTransport("/api/v1/mcp/messages", res);
    const sessionId = transport.sessionId;
    sessions.set(sessionId, { transport, server: mcpServer, ctx, userId });

    req.on("close", () => {
      sessions.delete(sessionId);
      ctx.jobManager?.cancelAll();
      void disposeServerContext(ctx);
      void transport.close();
      void mcpServer.close();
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
    const callerAuth = resolveAuth(req);
    const callerId = callerAuth.userId;
    if (callerId === null) {
      if (callerAuth.status === 403) {
        res.status(403).json({
          error: callerAuth.error || "Forbidden",
          ...(callerAuth.requiredScopes
            ? { requiredScopes: callerAuth.requiredScopes, currentScopes: callerAuth.currentScopes }
            : {}),
        });
        return;
      }
      res.status(401).json({ error: callerAuth.error || "Authentication required for MCP session messages." });
      return;
    }
    if (callerId !== null && callerId !== session.userId) {
      res.status(403).json({ error: "Session belongs to a different user." });
      return;
    }
    const owner = database.getUserById(session.userId);
    if (!owner || isAccountBlocked(owner.status)) {
      sessions.delete(sessionId);
      session.ctx.jobManager?.cancelAll();
      void disposeServerContext(session.ctx);
      void session.transport.close();
      void session.server.close();
      res.status(403).json({ error: "Account is suspended or blocked." });
      return;
    }
    await session.transport.handlePostMessage(req, res);
  });

  return router;
}
