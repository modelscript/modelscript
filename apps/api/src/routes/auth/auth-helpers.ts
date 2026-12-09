// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response } from "express";
import crypto from "node:crypto";
import { JWT_SECRET, isIpTrustedProxy } from "../../middleware/auth-middleware.js";
import { getSharedRedisClient, type MinimalRedisClient } from "../../middleware/redis-store.js";

export const DUMMY_BCRYPT_HASH = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

export const AUTH_USER_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    username: { type: "string", required: true },
    email: { type: "string", required: true },
    account_type: { type: "string" },
    role: { type: "string" },
    avatar_url: { type: "string", nullable: true },
    banner_url: { type: "string", nullable: true },
    display_name: { type: "string", nullable: true },
    bio: { type: "string", nullable: true },
    location: { type: "string", nullable: true },
    website: { type: "string", nullable: true },
    email_verified: { type: "number" },
    status: { type: "string" },
    credit_balance: { type: "number" },
    token_version: { type: "number" },
    totp_enabled: { type: "boolean", required: true },
    has_password: { type: "boolean", required: true },
    actor_url: { type: "string", nullable: true },
    inbox_url: { type: "string", nullable: true },
    outbox_url: { type: "string", nullable: true },
    remote_domain: { type: "string", nullable: true },
    also_known_as: { type: "string", nullable: true },
    moved_to_actor_url: { type: "string", nullable: true },
    profile_fields: { type: "string", nullable: true },
    default_post_visibility: { type: "string" },
    invites_remaining: { type: "number" },
    backup_codes_remaining: { type: "number" },
    require_admin_2fa_setup: { type: "boolean" },
    branch_tip_oid: { type: "string", nullable: true },
  },
} as const;

export const CSRF_COOKIE_NAME = "ms_csrf_token";
export const CSRF_HEADER_NAME = "x-csrf-token";

function getCsrfHmacKey(): Buffer {
  return crypto.createHmac("sha256", JWT_SECRET).update("modelscript-csrf-hmac-v1").digest();
}

export function signCsrfToken(sessionToken: string): string {
  const nonce = crypto.randomBytes(24).toString("base64url");
  const csrfKey = getCsrfHmacKey();
  const sessionDigest = crypto.createHmac("sha256", csrfKey).update(sessionToken).digest("hex");
  const mac = crypto.createHmac("sha256", csrfKey).update(`${nonce}.${sessionDigest}`).digest("base64url");
  return `${nonce}.${mac}`;
}

export function verifyCsrfTokenSignature(csrfToken: string, sessionToken: string): boolean {
  if (!csrfToken || !sessionToken) return false;
  const dotIdx = csrfToken.indexOf(".");
  if (dotIdx <= 0 || dotIdx === csrfToken.length - 1) return false;
  const nonce = csrfToken.slice(0, dotIdx);
  const mac = csrfToken.slice(dotIdx + 1);
  const csrfKey = getCsrfHmacKey();
  const sessionDigest = crypto.createHmac("sha256", csrfKey).update(sessionToken).digest("hex");
  const expectedMac = crypto.createHmac("sha256", csrfKey).update(`${nonce}.${sessionDigest}`).digest("base64url");
  const actualBuf = Buffer.from(mac, "utf8");
  const expectedBuf = Buffer.from(expectedMac, "utf8");
  return actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function setCsrfCookie(res: Response, sessionToken?: string): string {
  const isProd = process.env["NODE_ENV"] === "production";
  const csrfToken = sessionToken ? signCsrfToken(sessionToken) : crypto.randomBytes(32).toString("base64url");
  res.cookie(CSRF_COOKIE_NAME, csrfToken, {
    httpOnly: false,
    secure: isProd,
    sameSite: "lax",
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: "/",
  });
  return csrfToken;
}

export function setSessionCookie(res: Response, token: string): void {
  const isProd = process.env["NODE_ENV"] === "production";
  res.cookie("modelscript_token", token, {
    httpOnly: true,
    secure: isProd,
    sameSite: "lax",
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: "/",
  });
  setCsrfCookie(res, token);
}

export function clearSessionCookie(res: Response): void {
  const isProd = process.env["NODE_ENV"] === "production";
  res.clearCookie("modelscript_token", {
    httpOnly: true,
    secure: isProd,
    sameSite: "lax",
    path: "/",
  });
  res.clearCookie(CSRF_COOKIE_NAME, {
    httpOnly: false,
    secure: isProd,
    sameSite: "lax",
    path: "/",
  });
}

export function stripTrailingSlashes(str: string): string {
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === 47 /* '/' */) {
    end--;
  }
  return str.slice(0, end);
}

export function isHubModelscriptUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return parsed.hostname === "modelscript.net";
  } catch {
    return false;
  }
}

export function isScopedApiToken(req: Request): boolean {
  return Boolean(req.tokenScopes && !req.tokenScopes.includes("*") && !req.tokenScopes.includes("admin"));
}

const SAFE_HOST_REGEX = /^[a-zA-Z0-9._:-]+$/;
const SAFE_PROTO_SET = new Set(["http", "https"]);

export function resolvePublicBaseUrl(req: Request): string {
  const envPublicUrl = (process.env["PUBLIC_URL"] || "").trim().replace(/\/$/, "");
  if (envPublicUrl && envPublicUrl !== "http://localhost:3000") {
    return envPublicUrl;
  }

  if (process.env["NODE_ENV"] === "production") {
    if (envPublicUrl) {
      return envPublicUrl;
    }
    throw new Error("PUBLIC_URL must be explicitly configured in production");
  }

  const peerIp = req.socket?.remoteAddress || "";
  const trustForwarded = Boolean(peerIp) && isIpTrustedProxy(peerIp) && process.env["TRUST_PROXY"] !== "false";

  const forwardedHost =
    trustForwarded && typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"] : "";
  const rawHost = (forwardedHost.split(",")[0]?.trim() || req.get("host") || "").trim();
  const forwardedProto =
    trustForwarded && typeof req.headers["x-forwarded-proto"] === "string" ? req.headers["x-forwarded-proto"] : "";
  const rawProto = (forwardedProto.split(",")[0]?.trim() || req.protocol || "http").trim().toLowerCase();

  if (!SAFE_PROTO_SET.has(rawProto)) {
    throw new Error("Untrusted or invalid request protocol scheme");
  }
  if (rawHost && (!SAFE_HOST_REGEX.test(rawHost) || rawHost.includes(".."))) {
    throw new Error("Untrusted or malformed Host header");
  }

  const reqHost = rawHost;
  const reqProto = rawProto;
  if (reqHost && !reqHost.startsWith("localhost") && !reqHost.startsWith("127.0.0.1")) {
    return `${reqProto}://${reqHost}`;
  }
  return envPublicUrl || (reqHost ? `${reqProto}://${reqHost}` : "http://localhost:3000");
}

export function buildOAuthAuthorizeUrl(
  req: Request,
  provider: string,
  clientId: string,
  signedState: string,
  gitlabBaseUrl = "https://gitlab.com",
  codeChallenge?: string,
): string | null {
  const publicBase = resolvePublicBaseUrl(req);
  const redirectUri = `${publicBase.replace(/\/$/, "")}/api/v1/auth/callback/${provider}`;
  if (provider === "github") {
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "read:user user:email",
      state: signedState,
      ...(codeChallenge ? { code_challenge: codeChallenge, code_challenge_method: "S256" } : {}),
    });
    return `https://github.com/login/oauth/authorize?${params.toString()}`;
  }
  if (provider === "gitlab") {
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "read_user",
      state: signedState,
      ...(codeChallenge ? { code_challenge: codeChallenge, code_challenge_method: "S256" } : {}),
    });
    return `${gitlabBaseUrl.replace(/\/$/, "")}/oauth/authorize?${params.toString()}`;
  }
  return null;
}

const PKCE_TTL_MS = 10 * 60 * 1000;
const MAX_PKCE_ENTRIES = 5000;
const pkceVerifiers = new Map<string, { verifier: string; expiresAt: number; replicatedToRedis?: boolean }>();

/**
 * Generates a PKCE S256 verifier/challenge pair and stores the verifier keyed by a random ID.
 */
export function issuePkceChallenge(): { pkceId: string; codeChallenge: string; codeVerifier: string } {
  const now = Date.now();
  if (pkceVerifiers.size >= MAX_PKCE_ENTRIES) {
    for (const [k, v] of pkceVerifiers) {
      if (v.expiresAt <= now) {
        pkceVerifiers.delete(k);
      }
    }
    while (pkceVerifiers.size >= MAX_PKCE_ENTRIES) {
      const oldestKey = pkceVerifiers.keys().next().value;
      if (oldestKey === undefined) break;
      pkceVerifiers.delete(oldestKey);
    }
  }

  const pkceId = crypto.randomBytes(16).toString("base64url");
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const entry: { verifier: string; expiresAt: number; replicatedToRedis?: boolean } = {
    verifier: codeVerifier,
    expiresAt: now + PKCE_TTL_MS,
  };
  pkceVerifiers.set(pkceId, entry);
  const client = getSharedRedisClient();
  if (client) {
    void client
      .sendCommand([
        "SET",
        `auth:pkce:${pkceId}`,
        JSON.stringify({ verifier: entry.verifier, expiresAt: entry.expiresAt }),
        "PX",
        String(PKCE_TTL_MS),
      ])
      .then(() => {
        entry.replicatedToRedis = true;
      })
      .catch(() => {
        // Fallback to local process Map if Redis is unavailable
      });
  }
  return { pkceId, codeChallenge, codeVerifier };
}

export async function issuePkceChallengeAsync(
  redisClient?: MinimalRedisClient,
): Promise<{ pkceId: string; codeChallenge: string; codeVerifier: string }> {
  const challenge = issuePkceChallenge();
  const entry = pkceVerifiers.get(challenge.pkceId);
  const client = redisClient ?? getSharedRedisClient();
  if (client && entry) {
    try {
      await client.sendCommand([
        "SET",
        `auth:pkce:${challenge.pkceId}`,
        JSON.stringify({ verifier: entry.verifier, expiresAt: entry.expiresAt }),
        "PX",
        String(PKCE_TTL_MS),
      ]);
      entry.replicatedToRedis = true;
    } catch {
      // Graceful fallback to local process Map if Redis is unavailable
    }
  }
  return challenge;
}

export function consumePkceVerifier(pkceId: string | undefined): string | undefined {
  if (!pkceId) return undefined;
  const entry = pkceVerifiers.get(pkceId);
  pkceVerifiers.delete(pkceId);
  if (!entry || entry.expiresAt <= Date.now()) {
    return undefined;
  }
  return entry.verifier;
}

export async function consumePkceVerifierAsync(
  pkceId: string | undefined,
  redisClient?: MinimalRedisClient,
): Promise<string | undefined> {
  if (!pkceId) return undefined;
  const localEntry = pkceVerifiers.get(pkceId);
  pkceVerifiers.delete(pkceId);
  const client = redisClient ?? getSharedRedisClient();
  if (client) {
    try {
      const raw = await client.sendCommand(["EVAL", OAUTH_EXCHANGE_CONSUME_LUA, "1", `auth:pkce:${pkceId}`]);
      if (typeof raw === "string" && raw.length > 0) {
        const parsed = JSON.parse(raw) as { verifier?: unknown; expiresAt?: unknown };
        if (
          parsed &&
          typeof parsed.verifier === "string" &&
          typeof parsed.expiresAt === "number" &&
          parsed.expiresAt > Date.now()
        ) {
          return parsed.verifier;
        }
        return undefined;
      }
      if (localEntry?.replicatedToRedis) {
        return undefined;
      }
    } catch {
      // Fall back to local entry if Redis is unreachable
    }
  }
  if (!localEntry || localEntry.expiresAt <= Date.now()) {
    return undefined;
  }
  return localEntry.verifier;
}

export function extractSessionCookieToken(req: Request): string {
  const cookieHeader = req.headers.cookie || "";
  const cookieMatch = cookieHeader.match(/(?:^|;\s*)modelscript_token=([^;]+)/);
  if (!cookieMatch?.[1]) {
    return "";
  }
  try {
    return decodeURIComponent(cookieMatch[1]);
  } catch {
    return cookieMatch[1];
  }
}

const OAUTH_EXCHANGE_CODE_TTL_MS = 60 * 1000;
const MAX_OAUTH_EXCHANGE_CODES = 5000;
const OAUTH_EXCHANGE_CONSUME_LUA =
  "local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]); end; return v";

export interface OAuthExchangePayload {
  token: string;
  requires2FA?: boolean;
  expiresAt: number;
  replicatedToRedis?: boolean;
}

const oauthExchangeCodes = new Map<string, OAuthExchangePayload>();

/**
 * Returns true when the client explicitly requests cookie-only session delivery
 * (e.g. browser SPA sending `X-Auth-Transport: cookie`), allowing auth endpoints
 * to omit the raw session JWT from JSON response bodies.
 */
export function shouldOmitTokenFromJsonBody(req: Pick<Request, "headers">): boolean {
  const raw = req.headers["x-auth-transport"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.trim().toLowerCase() === "cookie";
}

export function issueOAuthExchangeCode(payload: { token: string; requires2FA?: boolean }): string {
  const now = Date.now();
  if (oauthExchangeCodes.size >= MAX_OAUTH_EXCHANGE_CODES) {
    for (const [key, entry] of oauthExchangeCodes) {
      if (entry.expiresAt <= now) {
        oauthExchangeCodes.delete(key);
      }
    }
    while (oauthExchangeCodes.size >= MAX_OAUTH_EXCHANGE_CODES) {
      const oldestKey = oauthExchangeCodes.keys().next().value;
      if (oldestKey === undefined) break;
      oauthExchangeCodes.delete(oldestKey);
    }
  }

  const code = crypto.randomBytes(32).toString("base64url");
  oauthExchangeCodes.set(code, {
    token: payload.token,
    ...(payload.requires2FA ? { requires2FA: true } : {}),
    expiresAt: now + OAUTH_EXCHANGE_CODE_TTL_MS,
  });
  return code;
}

export function consumeOAuthExchangeCode(code: string): OAuthExchangePayload | undefined {
  const entry = oauthExchangeCodes.get(code);
  if (!entry) {
    return undefined;
  }
  // Delete atomically on first read (single-use)
  oauthExchangeCodes.delete(code);
  return entry;
}

/**
 * Issues a single-use OAuth exchange code and replicates it to Redis (with 60s TTL)
 * when `REDIS_URL` or an explicit `redisClient` is configured so `/oauth/exchange`
 * works across multiple API replicas.
 */
export async function issueOAuthExchangeCodeAsync(
  payload: { token: string; requires2FA?: boolean },
  redisClient?: MinimalRedisClient,
): Promise<string> {
  const code = issueOAuthExchangeCode(payload);
  const entry = oauthExchangeCodes.get(code);
  const client = redisClient ?? getSharedRedisClient();
  if (client && entry) {
    try {
      const redisEntry: OAuthExchangePayload = {
        token: entry.token,
        ...(entry.requires2FA ? { requires2FA: true } : {}),
        expiresAt: entry.expiresAt,
      };
      await client.sendCommand([
        "SET",
        `oauth:exchange:${code}`,
        JSON.stringify(redisEntry),
        "PX",
        String(OAUTH_EXCHANGE_CODE_TTL_MS),
      ]);
      entry.replicatedToRedis = true;
    } catch {
      // Graceful fallback to local process Map if Redis is unavailable
    }
  }
  return code;
}

/**
 * Atomically consumes a single-use OAuth exchange code from Redis (via Lua GET+DEL)
 * when configured, falling back to the local process Map.
 */
export async function consumeOAuthExchangeCodeAsync(
  code: string,
  redisClient?: MinimalRedisClient,
): Promise<OAuthExchangePayload | undefined> {
  const localEntry = consumeOAuthExchangeCode(code);
  const client = redisClient ?? getSharedRedisClient();
  if (client) {
    try {
      const raw = await client.sendCommand(["EVAL", OAUTH_EXCHANGE_CONSUME_LUA, "1", `oauth:exchange:${code}`]);
      if (typeof raw === "string" && raw.length > 0) {
        const parsed = JSON.parse(raw) as OAuthExchangePayload;
        if (parsed && typeof parsed.token === "string" && typeof parsed.expiresAt === "number") {
          return parsed;
        }
      }
      // If this code was replicated to Redis and Redis returned null, it was already consumed on another replica.
      if (localEntry?.replicatedToRedis) {
        return undefined;
      }
    } catch {
      // Fall back to local entry if Redis is unreachable
    }
  }
  return localEntry;
}
