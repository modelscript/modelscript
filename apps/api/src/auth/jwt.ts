// SPDX-License-Identifier: AGPL-3.0-or-later

import jwt from "jsonwebtoken";
import type { IncomingMessage } from "node:http";
import { brokerSignSessionJwt, brokerVerifySessionJwt, isBrokerEnabled } from "../broker/client.js";
import type { LibraryDatabase } from "../database.js";
import { isIpTrustedProxy, resolveProxySourceIp, type ProxyAwareRequest } from "./proxy-ip.js";

let sharedAuthDatabase: LibraryDatabase | null = null;

/**
 * Minimal request shape accepted by {@link getAuthDatabase}.
 */
export interface RequestWithDatabase {
  database?: LibraryDatabase | undefined;
  app?: { locals?: Record<string, unknown> | undefined } | undefined;
}

export function setAuthDatabase(database: LibraryDatabase): void {
  sharedAuthDatabase = database;
}

export function getAuthDatabase(req?: RequestWithDatabase): LibraryDatabase | null {
  const reqDb = req?.database;
  const appDb = req?.app?.locals?.["database"] as LibraryDatabase | undefined;
  return reqDb ?? appDb ?? sharedAuthDatabase;
}

export function isWeakSecret(val: string | undefined, minLen = 32): boolean {
  const trimmed = val?.trim();
  if (!trimmed || trimmed.length < minLen) {
    return true;
  }
  if (/change[_-]?me|change-this|replace|example|placeholder/i.test(trimmed)) {
    return true;
  }
  if (
    /^(secret|changeme|password|modelscript|modelscript-dev-secret|12345678|default|msx-audit-chain-v1)$/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

const nodeEnv = process.env["NODE_ENV"];
const isTestEnv = nodeEnv === "test";
const isExplicitLocalDev =
  nodeEnv === "development" &&
  (process.env["ALLOW_DEV_SEEDING"] === "true" || process.env["ALLOW_INSECURE_DEV_SECRETS"] === "true");
const envJwtSecret = process.env["JWT_SECRET"];
if (!isTestEnv && !isExplicitLocalDev && !isBrokerEnabled() && isWeakSecret(envJwtSecret, 32)) {
  throw new Error(
    "FATAL: JWT_SECRET must be explicitly configured with a strong key (>= 32 chars, non-placeholder) outside test/local-dev mode.",
  );
}
export const JWT_SECRET = envJwtSecret || "modelscript-dev-secret";

export const SESSION_JWT_ISSUER = "modelscript-api";
export const SESSION_JWT_AUDIENCE = "modelscript-app";
export const SESSION_JWT_PURPOSE = "session";

export type SessionJwtAlgorithm = "HS256" | "HS384" | "HS512";

export function getAllowedSessionJwtAlgorithms(): SessionJwtAlgorithm[] {
  if (process.env["MSX_CNSA_2_MODE"] === "true") {
    return ["HS384", "HS512"];
  }
  return ["HS256", "HS384", "HS512"];
}

export function getSessionJwtAlgorithm(): SessionJwtAlgorithm {
  const cnsa2Mode = process.env["MSX_CNSA_2_MODE"] === "true";
  const configured = process.env["MSX_JWT_ALGORITHM"]?.trim().toUpperCase();
  if (cnsa2Mode) {
    if (configured === "HS512") return "HS512";
    return "HS384";
  }
  if (configured === "HS384" || configured === "HS512" || configured === "HS256") {
    return configured;
  }
  return "HS256";
}

export function signSessionJwt(
  payload: {
    id: number;
    username: string;
    email: string;
    tokenVersion?: number | undefined;
    accountType?: string | undefined;
    role?: string | undefined;
  },
  expiresIn: jwt.SignOptions["expiresIn"] = "7d",
): string {
  return jwt.sign(
    {
      ...payload,
      purpose: SESSION_JWT_PURPOSE,
    },
    JWT_SECRET,
    {
      algorithm: getSessionJwtAlgorithm(),
      expiresIn,
      issuer: SESSION_JWT_ISSUER,
      audience: SESSION_JWT_AUDIENCE,
    },
  );
}

export const signToken = signSessionJwt;

export async function signSessionJwtAsync(
  payload: {
    id: number;
    username: string;
    email: string;
    tokenVersion?: number | undefined;
    accountType?: string | undefined;
    role?: string | undefined;
  },
  expiresIn: string | number = "7d",
): Promise<string> {
  if (isBrokerEnabled()) {
    return brokerSignSessionJwt(payload, expiresIn);
  }
  return signSessionJwt(payload, expiresIn as jwt.SignOptions["expiresIn"]);
}

export interface AuthUser {
  id: number;
  username: string;
  email: string;
  role?: string | undefined;
  accountType?: string | undefined;
  account_type?: string | undefined;
  isBot?: boolean | undefined;
  tokenVersion?: number | undefined;
}

export function isAccountBlocked(status?: string | null): boolean {
  return (
    status === "suspended" ||
    status === "banned" ||
    status === "suspended_dispute" ||
    status === "frozen" ||
    status === "deleted"
  );
}

export function isEnterpriseHeaderAuthEnabled(): boolean {
  return process.env["ENTERPRISE_HEADER_AUTH"] === "true" || process.env["SAML_PROXY_AUTH"] === "true";
}

export type DecodedSessionJwt = AuthUser & {
  scope?: string | undefined;
  purpose?: string | undefined;
  sudo?: boolean | undefined;
  iss?: string | undefined;
  aud?: string | string[] | undefined;
};

export interface VerifySessionJwtOptions {
  database?: LibraryDatabase | null | undefined;
  allowBlocked?: boolean | undefined;
  allowMissingUserInTest?: boolean | undefined;
}

export function validateSessionJwtClaims(decoded: DecodedSessionJwt): { valid: boolean; reason?: string } {
  if (decoded.scope === "2fa_challenge" || decoded.purpose === "2fa_challenge") {
    return { valid: false, reason: "Two-factor authentication required" };
  }
  if (decoded.scope === "admin_sudo" || decoded.purpose === "admin_sudo" || decoded.sudo === true) {
    return { valid: false, reason: "Sudo tokens cannot be used for general session authentication" };
  }
  if (decoded.purpose !== undefined && decoded.purpose !== SESSION_JWT_PURPOSE) {
    return { valid: false, reason: "Invalid token purpose" };
  }
  if (decoded.iss !== undefined && decoded.iss !== SESSION_JWT_ISSUER) {
    return { valid: false, reason: "Invalid token issuer" };
  }
  if (decoded.aud !== undefined) {
    const audMatch = Array.isArray(decoded.aud)
      ? decoded.aud.includes(SESSION_JWT_AUDIENCE)
      : decoded.aud === SESSION_JWT_AUDIENCE;
    if (!audMatch) {
      return { valid: false, reason: "Invalid token audience" };
    }
  }
  if (typeof decoded.id !== "number" || !Number.isFinite(decoded.id)) {
    return { valid: false, reason: "Invalid or expired token" };
  }
  return { valid: true };
}

/**
 * Verifies a session JWT against allowed algorithms and canonical session claims,
 * and validates user status + tokenVersion when a database is available.
 */
export function verifySessionJwt(token: string, options?: VerifySessionJwtOptions): DecodedSessionJwt | null {
  if (!token || typeof token !== "string") {
    return null;
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET, {
      algorithms: getAllowedSessionJwtAlgorithms(),
    }) as DecodedSessionJwt;

    const claimCheck = validateSessionJwtClaims(decoded);
    if (!claimCheck.valid) {
      return null;
    }

    const db = options?.database !== undefined ? options.database : getAuthDatabase();
    if (db) {
      const user = db.getUserById(decoded.id);
      if (!user) {
        if (options?.allowMissingUserInTest && process.env["NODE_ENV"] === "test") {
          return decoded;
        }
        return null;
      }
      if (user.status === "deleted") {
        return null;
      }
      if (!options?.allowBlocked && isAccountBlocked(user.status)) {
        return null;
      }
      const currentTokenVersion = user.token_version ?? 1;
      const tokenVersion = decoded.tokenVersion ?? 1;
      if (tokenVersion !== currentTokenVersion) {
        return null;
      }
      const dbRole = user.account_type || "user";
      decoded.accountType = dbRole;
      decoded.account_type = dbRole;
      decoded.role = dbRole;
    }

    return decoded;
  } catch {
    return null;
  }
}

export const verifyToken = verifySessionJwt;

export async function verifySessionJwtAsync(
  token: string,
  options?: VerifySessionJwtOptions,
): Promise<DecodedSessionJwt | null> {
  if (!token || typeof token !== "string") {
    return null;
  }
  if (!isBrokerEnabled()) {
    return verifySessionJwt(token, options);
  }
  try {
    const res = await brokerVerifySessionJwt(token);
    if (!res.valid || !res.payload) {
      return null;
    }
    const decoded = res.payload as unknown as DecodedSessionJwt;
    const claimCheck = validateSessionJwtClaims(decoded);
    if (!claimCheck.valid) {
      return null;
    }
    const db = options?.database !== undefined ? options.database : getAuthDatabase();
    if (db) {
      const user = db.getUserById(decoded.id);
      if (!user) {
        if (options?.allowMissingUserInTest && process.env["NODE_ENV"] === "test") {
          return decoded;
        }
        return null;
      }
      if (user.status === "deleted") {
        return null;
      }
      if (!options?.allowBlocked && isAccountBlocked(user.status)) {
        return null;
      }
      const currentTokenVersion = user.token_version ?? 1;
      const tokenVersion = decoded.tokenVersion ?? 1;
      if (tokenVersion !== currentTokenVersion) {
        return null;
      }
      const dbRole = user.account_type || "user";
      decoded.accountType = dbRole;
      decoded.account_type = dbRole;
      decoded.role = dbRole;
    }
    return decoded;
  } catch {
    return null;
  }
}

/**
 * Request shape accepted by shared HTTP/WebSocket token & header auth extractors.
 */
export interface IncomingTokenRequest extends ProxyAwareRequest {
  url?: string | undefined;
  originalUrl?: string | undefined;
  path?: string | undefined;
  cookies?: Record<string, string> | undefined;
  query?: Record<string, unknown> | undefined;
}

/**
 * Parses a named cookie value from a raw `Cookie` header string.
 */
export function parseCookieValue(
  rawCookieHeader: string | string[] | undefined,
  cookieName: string,
): string | undefined {
  const headerStr = Array.isArray(rawCookieHeader) ? rawCookieHeader.join("; ") : rawCookieHeader;
  if (!headerStr) return undefined;
  for (const pair of headerStr.split(";")) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx === -1) continue;
    const k = pair.slice(0, eqIdx).trim();
    const v = pair.slice(eqIdx + 1).trim();
    if (k === cookieName && v) {
      try {
        return decodeURIComponent(v);
      } catch {
        return v;
      }
    }
  }
  return undefined;
}

/**
 * Extracts a bearer, session cookie (`modelscript_token`), or permitted query-string token
 * from either an Express `Request` or a raw Node HTTP `IncomingMessage`.
 */
export function extractTokenFromIncomingHeaders(
  req: IncomingTokenRequest,
  options?: { allowQueryToken?: boolean | undefined },
): string | undefined {
  const authHeader = req.headers["authorization"];
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) {
      return bearer;
    }
  }

  const cookies = req.cookies;
  if (cookies && typeof cookies["modelscript_token"] === "string" && cookies["modelscript_token"].length > 0) {
    return cookies["modelscript_token"];
  }

  const cookieToken = parseCookieValue(req.headers["cookie"], "modelscript_token");
  if (cookieToken) {
    return cookieToken;
  }

  let queryAllowed = options?.allowQueryToken;
  if (queryAllowed === undefined) {
    const isTest = process.env["NODE_ENV"] === "test";
    if (!isTest && process.env["ALLOW_QUERY_STRING_TOKEN"] !== "true") {
      return undefined;
    }
    const reqPath = (req.originalUrl || req.path || req.url || "").split("?")[0] || "";
    queryAllowed =
      reqPath.endsWith("/stream") ||
      reqPath.endsWith("/events") ||
      reqPath.endsWith("/result") ||
      reqPath.endsWith("/results") ||
      reqPath.endsWith("/download") ||
      reqPath.endsWith("/sse") ||
      reqPath.includes("/logs/stream") ||
      isTest;
  }

  if (!queryAllowed) {
    return undefined;
  }

  const expressQueryToken = req.query?.["token"];
  if (typeof expressQueryToken === "string" && expressQueryToken.length > 0) {
    return expressQueryToken;
  }

  if (req.url) {
    try {
      const parsedReqUrl = new URL(req.url, "http://localhost");
      const urlToken = parsedReqUrl.searchParams.get("token");
      if (urlToken) {
        return urlToken;
      }
    } catch {
      // Ignore malformed request URLs
    }
  }

  return undefined;
}

export function extractTokenFromRequest(req: IncomingTokenRequest): string | undefined {
  return extractTokenFromIncomingHeaders(req);
}

export const extractToken = extractTokenFromRequest;

export interface AuthenticateIncomingHeadersOptions {
  database?: LibraryDatabase | null | undefined;
  allowEnterpriseHeader?: boolean | undefined;
  allowQueryToken?: boolean | undefined;
  allowMissingUserInTest?: boolean | undefined;
  requireTrustProxyForForwardedForInTest?: boolean | undefined;
}

export type IncomingHeaderAuthResult =
  | {
      ok: true;
      method: "enterprise_header" | "jwt";
      user: AuthUser;
      token?: string | undefined;
    }
  | {
      ok: false;
      statusCode: 401;
      reason: string;
    };

/**
 * Reusable authentication helper for raw HTTP/WebSocket upgrade handlers and Express bridges.
 * Evaluates trusted enterprise proxy headers first, then falls back to Bearer/cookie/query JWT auth.
 */
export function authenticateIncomingHeaders(
  req: IncomingMessage | IncomingTokenRequest,
  options?: AuthenticateIncomingHeadersOptions,
): IncomingHeaderAuthResult {
  const db = options?.database !== undefined ? options.database : getAuthDatabase();

  if (options?.allowEnterpriseHeader !== false && isEnterpriseHeaderAuthEnabled()) {
    const checkIp = resolveProxySourceIp(req, {
      requireTrustProxyEnvInTest: options?.requireTrustProxyForForwardedForInTest,
    });
    const rawProxyUser =
      req.headers["x-forwarded-user"] || req.headers["x-remote-user"] || req.headers["x-webauth-user"];
    const proxyUser = Array.isArray(rawProxyUser) ? rawProxyUser[0] : rawProxyUser;
    if (proxyUser && isIpTrustedProxy(checkIp)) {
      const cleanUsername = String(proxyUser)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_.-]/g, "_");
      if (cleanUsername) {
        if (!db) {
          return {
            ok: true,
            method: "enterprise_header",
            user: {
              id: 0,
              username: cleanUsername,
              email: `${cleanUsername}@enterprise.internal`,
              role: "user",
              accountType: "user",
            },
          };
        }
        const dbUser = db.getUserByUsername(cleanUsername);
        if (dbUser && !isAccountBlocked(dbUser.status)) {
          const role = dbUser.account_type || "user";
          return {
            ok: true,
            method: "enterprise_header",
            user: {
              id: dbUser.id,
              username: dbUser.username,
              email: dbUser.email,
              role,
              accountType: role,
              account_type: role,
              tokenVersion: dbUser.token_version ?? 1,
            },
          };
        }
        if (!dbUser && process.env["NODE_ENV"] === "test") {
          return {
            ok: true,
            method: "enterprise_header",
            user: {
              id: 0,
              username: cleanUsername,
              email: `${cleanUsername}@enterprise.internal`,
              role: "user",
              accountType: "user",
            },
          };
        }
      }
    }
  }

  const token = extractTokenFromIncomingHeaders(req, { allowQueryToken: options?.allowQueryToken });
  if (!token) {
    return { ok: false, statusCode: 401, reason: "Authentication required" };
  }

  const decoded = verifySessionJwt(token, {
    database: db,
    allowMissingUserInTest: options?.allowMissingUserInTest,
  });
  if (!decoded) {
    return { ok: false, statusCode: 401, reason: "Invalid or expired authentication token" };
  }

  return { ok: true, method: "jwt", user: decoded, token };
}
