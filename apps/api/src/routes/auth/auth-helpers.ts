// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response } from "express";
import crypto from "node:crypto";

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

export function setCsrfCookie(res: Response): string {
  const isProd = process.env["NODE_ENV"] === "production";
  const csrfToken = crypto.randomBytes(32).toString("base64url");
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
  setCsrfCookie(res);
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

export function resolvePublicBaseUrl(req: Request): string {
  const envPublicUrl = (process.env["PUBLIC_URL"] || "").trim().replace(/\/$/, "");
  const forwardedHost = typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"] : "";
  const reqHost = (forwardedHost.split(",")[0]?.trim() || req.get("host") || "").trim();
  const forwardedProto = typeof req.headers["x-forwarded-proto"] === "string" ? req.headers["x-forwarded-proto"] : "";
  const reqProto = (forwardedProto.split(",")[0]?.trim() || req.protocol || "http").trim();
  if (envPublicUrl && envPublicUrl !== "http://localhost:3000") {
    return envPublicUrl;
  }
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
): string | null {
  const publicBase = resolvePublicBaseUrl(req);
  const redirectUri = `${publicBase.replace(/\/$/, "")}/api/v1/auth/callback/${provider}`;
  if (provider === "github") {
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "read:user user:email",
      state: signedState,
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
    });
    return `${gitlabBaseUrl.replace(/\/$/, "")}/oauth/authorize?${params.toString()}`;
  }
  return null;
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

export interface OAuthExchangePayload {
  token: string;
  requires2FA?: boolean;
  expiresAt: number;
}

const oauthExchangeCodes = new Map<string, OAuthExchangePayload>();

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
