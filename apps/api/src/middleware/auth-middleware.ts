// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import {
  JWT_SECRET,
  SESSION_JWT_AUDIENCE,
  SESSION_JWT_ISSUER,
  SESSION_JWT_PURPOSE,
  authenticateIncomingHeaders,
  extractToken,
  extractTokenFromIncomingHeaders,
  extractTokenFromRequest,
  getAllowedSessionJwtAlgorithms,
  getAuthDatabase,
  getSessionJwtAlgorithm,
  isAccountBlocked,
  isEnterpriseHeaderAuthEnabled,
  isWeakSecret,
  parseCookieValue,
  setAuthDatabase,
  signSessionJwt,
  signSessionJwtAsync,
  signToken,
  validateSessionJwtClaims,
  verifySessionJwt,
  verifySessionJwtAsync,
  verifyToken,
  type AuthUser,
  type AuthenticateIncomingHeadersOptions,
  type DecodedSessionJwt,
  type IncomingHeaderAuthResult,
  type IncomingTokenRequest,
  type RequestWithDatabase,
  type SessionJwtAlgorithm,
  type VerifySessionJwtOptions,
} from "../auth/jwt.js";
import {
  canUserAccessPackage,
  isScopedApiToken,
  matchesPackagePattern,
  requireTokenScope,
} from "../auth/package-acl.js";
import {
  extractTrustedClientIp,
  isIpTrustedProxy,
  isTrustedProxyIp,
  resolveProxySourceIp,
  type ProxyAwareRequest,
} from "../auth/proxy-ip.js";
import { isBrokerEnabled } from "../broker/client.js";
import { LibraryDatabase } from "../database.js";
import { locationService } from "../services/location.js";
import { isIpInAllowlist } from "../util/cidr-matcher.js";
import { logger } from "../util/logger.js";
import { isPublicDbModeEnabled, makePublicPlaceholderEmail } from "../util/public-db-mode.js";

// Re-export split auth module symbols for full backward compatibility
export {
  JWT_SECRET,
  SESSION_JWT_AUDIENCE,
  SESSION_JWT_ISSUER,
  SESSION_JWT_PURPOSE,
  authenticateIncomingHeaders,
  canUserAccessPackage,
  extractToken,
  extractTokenFromIncomingHeaders,
  extractTokenFromRequest,
  extractTrustedClientIp,
  getAllowedSessionJwtAlgorithms,
  getAuthDatabase,
  getSessionJwtAlgorithm,
  isAccountBlocked,
  isEnterpriseHeaderAuthEnabled,
  isIpTrustedProxy,
  isScopedApiToken,
  isTrustedProxyIp,
  isWeakSecret,
  matchesPackagePattern,
  parseCookieValue,
  requireTokenScope,
  resolveProxySourceIp,
  setAuthDatabase,
  signSessionJwt,
  signSessionJwtAsync,
  signToken,
  validateSessionJwtClaims,
  verifySessionJwt,
  verifySessionJwtAsync,
  verifyToken,
};

export type {
  AuthUser,
  AuthenticateIncomingHeadersOptions,
  DecodedSessionJwt,
  IncomingHeaderAuthResult,
  IncomingTokenRequest,
  ProxyAwareRequest,
  RequestWithDatabase,
  SessionJwtAlgorithm,
  VerifySessionJwtOptions,
};

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser | undefined;
      tokenScopes?: string[] | undefined;
      tokenPackagePattern?: string | undefined;
      tokenIpAllowlist?: string | null | undefined;
      tokenId?: number | undefined;
      cookies?: Record<string, string> | undefined;
      rawBody?: Buffer | string | undefined;
      isDomainSilenced?: boolean | undefined;
      database?: LibraryDatabase | undefined;
      requestId?: string | undefined;
    }
  }
}

declare module "express-serve-static-core" {
  interface Request {
    user?: AuthUser | undefined;
    tokenScopes?: string[] | undefined;
    tokenPackagePattern?: string | undefined;
    tokenIpAllowlist?: string | null | undefined;
    tokenId?: number | undefined;
    rawBody?: Buffer | string | undefined;
    isDomainSilenced?: boolean | undefined;
    database?: LibraryDatabase | undefined;
    requestId?: string | undefined;
  }
}

declare module "express" {
  interface Request {
    user?: AuthUser | undefined;
    tokenScopes?: string[] | undefined;
    tokenPackagePattern?: string | undefined;
    tokenIpAllowlist?: string | null | undefined;
    tokenId?: number | undefined;
    cookies?: Record<string, string> | undefined;
    rawBody?: Buffer | string | undefined;
    isDomainSilenced?: boolean | undefined;
    database?: LibraryDatabase | undefined;
    requestId?: string | undefined;
  }
}

export type AuthenticatedRequest = Request;

const TOUCH_THROTTLE_MS = 60_000;
const MAX_THROTTLE_ENTRIES = 5_000;
const dbTouchTimestamps = new WeakMap<LibraryDatabase, Map<string, number>>();

function shouldThrottleDbTouch(db: LibraryDatabase, key: string): boolean {
  let map = dbTouchTimestamps.get(db);
  const now = Date.now();
  if (!map) {
    map = new Map<string, number>();
    dbTouchTimestamps.set(db, map);
  }
  const prev = map.get(key);
  if (prev !== undefined && now - prev < TOUCH_THROTTLE_MS) {
    return true;
  }
  if (map.size >= MAX_THROTTLE_ENTRIES) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) {
      map.delete(firstKey);
    }
  }
  map.set(key, now);
  return false;
}

export function trackUserLocationFromRequest(req: Request, userId: number): void {
  const authDb = getAuthDatabase(req);
  if (!authDb || !userId || locationService.isBotUserAgent(req.headers["user-agent"])) {
    return;
  }
  try {
    const geo = locationService.resolveRequestGeo(req);
    if (geo?.countryCode) {
      if (process.env["NODE_ENV"] !== "test") {
        const key = `loc:${userId}:${geo.countryCode}:${geo.regionCode || ""}`;
        if (shouldThrottleDbTouch(authDb, key)) {
          return;
        }
      }
      const thresholdN = Number(process.env["ACCOUNT_LOCATION_THRESHOLD_N"]) || 5;
      authDb.recordUserLocationRequest(userId, geo.countryCode, geo.regionCode, thresholdN);
    }
  } catch {
    // Ignore location tracking errors
  }
}

function parseBotScopes(rawScopes?: string | null): string[] {
  if (!rawScopes || typeof rawScopes !== "string") return [];
  const trimmed = rawScopes.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((s) => String(s).trim()).filter(Boolean);
      }
    } catch {
      // fall back to comma split
    }
  }
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function tryEnterpriseProxyAuth(req: Request): boolean {
  const authDb = getAuthDatabase(req);
  if (!isEnterpriseHeaderAuthEnabled() || !authDb) {
    return false;
  }

  const rawUserHeader =
    (req.headers["x-forwarded-user"] as string | undefined) ||
    (req.headers["x-remote-user"] as string | undefined) ||
    (req.headers["x-webauth-user"] as string | undefined);

  if (!rawUserHeader || typeof rawUserHeader !== "string") {
    return false;
  }

  // Validate proxy source IP (only consult x-forwarded-for in test mode to prevent spoofing in production)
  const clientIp = resolveProxySourceIp(req);
  if (!clientIp || !isIpTrustedProxy(clientIp)) {
    logger.warn(`Rejected header auth from untrusted IP: ${clientIp}`, {
      component: "EnterpriseAuth",
      clientIp,
      requestId: req.requestId,
    });
    return false;
  }

  const cleanUsername = rawUserHeader
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, "_");
  if (!cleanUsername) return false;

  const rawEmailHeader = (req.headers["x-forwarded-email"] as string | undefined)?.trim();
  const email = rawEmailHeader || `${cleanUsername}@enterprise.internal`;

  const rawGroups =
    (req.headers["x-forwarded-groups"] as string | undefined) ||
    (req.headers["x-forwarded-roles"] as string | undefined) ||
    "";
  const groups = rawGroups
    .split(/[,;]/)
    .map((g) => g.trim().toLowerCase())
    .filter(Boolean);

  const configuredAdminGroups = (
    process.env["ENTERPRISE_ADMIN_GROUPS"] ||
    process.env["OIDC_ADMIN_GROUP"] ||
    "Engineering-Admins,AD-Transmission-Planning-Admins,Admins"
  )
    .split(/[,;]/)
    .map((g) => g.trim().toLowerCase())
    .filter(Boolean);

  const isAdmin = groups.some((g) => configuredAdminGroups.includes(g));

  let user = authDb.getUserByUsername(cleanUsername);
  if (!user && rawEmailHeader) {
    const userByEmail = authDb.getUserByEmail(email);
    if (userByEmail) user = userByEmail;
  }

  if (user && isAccountBlocked(user.status)) {
    return false;
  }

  if (!user) {
    // JIT auto-provisioning
    const created = authDb.createUser(cleanUsername, email, null, {
      emailVerified: true,
      accountType: isAdmin ? "admin" : "user",
      status: "active",
    });
    user = {
      id: created.id,
      username: created.username,
      email: created.email,
      account_type: created.account_type || (isAdmin ? "admin" : "user"),
      status: "active",
    };
  } else {
    // Prevent account pre-hijacking: if an existing account had a local password (or was unverified),
    // revoke local password and rotate token_version before trusting SAML/proxy identity or elevating to admin.
    const hasLocalPassword = Boolean(user.password_hash && !user.password_hash.startsWith("!"));
    if (hasLocalPassword && (user.email_verified === 0 || (isAdmin && user.account_type !== "admin"))) {
      authDb.updatePassword(user.id, "!enterprise_header_sso_no_local_password");
      authDb.incrementTokenVersion(user.id);
    }
    if (isAdmin && user.account_type !== "admin") {
      authDb.setUserAccountType(user.id, "admin");
      user.account_type = "admin";
    }
  }

  if (isAccountBlocked(user.status)) {
    return false;
  }

  req.user = {
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.account_type || (isAdmin ? "admin" : "user"),
    accountType: user.account_type || (isAdmin ? "admin" : "user"),
    account_type: user.account_type || (isAdmin ? "admin" : "user"),
  };

  trackUserLocationFromRequest(req, user.id);
  return true;
}

export function tryLocalDevAutoAuth(req: Request): boolean {
  if (
    !isPublicDbModeEnabled() ||
    process.env["DEPLOYMENT_PRESET"] !== "local" ||
    process.env["NODE_ENV"] === "production" ||
    process.env["NODE_ENV"] === "test"
  ) {
    return false;
  }
  const authDb = getAuthDatabase(req);
  if (!authDb) return false;

  let user = authDb.getUserByUsername("local_dev");
  if (!user) {
    try {
      const placeholderEmail = makePublicPlaceholderEmail("local", "dev");
      const created = authDb.registerFederatedUser("local_dev", placeholderEmail, "local", "dev", {
        accountType: "admin",
        displayName: "Local Developer",
      });
      user = authDb.getUserById(created.id);
    } catch {
      user = authDb.getUserByUsername("local_dev");
    }
  }
  if (!user || isAccountBlocked(user.status)) {
    return false;
  }
  req.user = {
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.account_type || "admin",
    accountType: user.account_type || "admin",
    account_type: user.account_type || "admin",
    tokenVersion: user.token_version ?? 1,
  };
  return true;
}

function authenticatePatToken(
  req: Request,
  authDb: LibraryDatabase,
  token: string,
  options: { touchUsage: boolean },
): { ok: true } | { ok: false; status: 401 | 403; error: string } {
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const tokenRecord = authDb.getApiTokenByHash(tokenHash);

  if (!tokenRecord) {
    return { ok: false, status: 401, error: "Invalid API token" };
  }

  if (tokenRecord.expires_at) {
    const expires = new Date(tokenRecord.expires_at).getTime();
    if (!Number.isNaN(expires) && expires < Date.now()) {
      return { ok: false, status: 401, error: "API token has expired" };
    }
  }

  const user = authDb.getUserById(tokenRecord.user_id);
  if (!user || isAccountBlocked(user.status)) {
    return { ok: false, status: 401, error: "User account inactive or not found" };
  }

  const tokenClientIp = extractTrustedClientIp(req);
  if (tokenRecord.ip_allowlist && !isIpInAllowlist(tokenClientIp, tokenRecord.ip_allowlist)) {
    return {
      ok: false,
      status: 403,
      error: `Access denied: client IP address (${tokenClientIp}) is not permitted by API token IP allowlist`,
    };
  }

  if (
    options.touchUsage &&
    (!tokenRecord.last_used_at ||
      tokenRecord.last_used_ip !== (tokenClientIp ?? null) ||
      !shouldThrottleDbTouch(authDb, `pat:${tokenRecord.id}:${tokenClientIp || ""}`))
  ) {
    authDb.touchApiToken(tokenRecord.id, tokenClientIp);
  }

  req.user = {
    ...user,
    role: user.account_type || "user",
    accountType: user.account_type || "user",
  };
  req.tokenScopes = tokenRecord.scopes;
  req.tokenPackagePattern = tokenRecord.package_pattern;
  req.tokenIpAllowlist = tokenRecord.ip_allowlist ?? null;
  req.tokenId = tokenRecord.id;
  return { ok: true };
}

function authenticateBotToken(
  req: Request,
  authDb: LibraryDatabase,
  token: string,
): { ok: true } | { ok: false; status: 401 | 403; error: string } {
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const botUser = authDb.getUserByBotTokenHash(tokenHash);

  if (!botUser || isAccountBlocked(botUser.status)) {
    return { ok: false, status: 401, error: "Invalid bot token" };
  }

  if (botUser.owner_id) {
    const owner = authDb.getUserById(botUser.owner_id);
    if (owner && isAccountBlocked(owner.status)) {
      return { ok: false, status: 403, error: `Bot owner account is ${owner.status}.` };
    }
  }

  if (!shouldThrottleDbTouch(authDb, `bot:${botUser.id}`)) {
    authDb.touchBotLastUsed(botUser.id);
  }

  req.user = {
    ...botUser,
    role: botUser.account_type || "user",
    accountType: botUser.account_type,
  };
  req.tokenScopes = parseBotScopes(botUser.bot_scopes);
  return { ok: true };
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  // 1. Try enterprise reverse proxy / SAML header authentication first
  if (tryEnterpriseProxyAuth(req)) {
    next();
    return;
  }

  const authDb = getAuthDatabase(req);
  const token = extractTokenFromRequest(req);

  if (!token) {
    if (tryLocalDevAutoAuth(req)) {
      next();
      return;
    }
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  // Check if it's a granular personal access token (PAT)
  if (token.startsWith("ms_pat_") && authDb) {
    const patResult = authenticatePatToken(req, authDb, token, { touchUsage: true });
    if (!patResult.ok) {
      res.status(patResult.status).json({ error: patResult.error });
      return;
    }
    next();
    return;
  }

  // Check if it's a bot token
  if (token.startsWith("ms_bot_") && authDb) {
    const botResult = authenticateBotToken(req, authDb, token);
    if (!botResult.ok) {
      res.status(botResult.status).json({ error: botResult.error });
      return;
    }
    next();
    return;
  }

  // Otherwise, handle as a JWT
  if (isBrokerEnabled()) {
    verifySessionJwtAsync(token, { database: authDb })
      .then((decoded) => {
        if (!decoded) {
          res.status(401).json({ error: "Invalid or expired token" });
          return;
        }
        req.user = decoded;
        trackUserLocationFromRequest(req, decoded.id);
        next();
      })
      .catch(() => {
        res.status(401).json({ error: "Invalid or expired token" });
      });
    return;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET, {
      algorithms: getAllowedSessionJwtAlgorithms(),
    }) as DecodedSessionJwt;

    const claimCheck = validateSessionJwtClaims(decoded);
    if (!claimCheck.valid) {
      res.status(401).json({ error: claimCheck.reason || "Invalid or expired token" });
      return;
    }

    // Fast path check to ensure the user exists, isn't suspended, and session is not revoked
    if (authDb) {
      const user = authDb.getUserById(decoded.id);
      if (!user) {
        res.status(401).json({ error: "User no longer exists" });
        return;
      }

      if (user.status === "deleted") {
        res.status(401).json({ error: "User account has been deleted" });
        return;
      }

      if (isAccountBlocked(user.status)) {
        res.status(403).json({ error: `Account is ${user.status}. Please contact support.` });
        return;
      }

      const currentTokenVersion = user.token_version ?? 1;
      const tokenVersion = decoded.tokenVersion ?? 1;
      if (tokenVersion !== currentTokenVersion) {
        res.status(401).json({ error: "Session has expired or was revoked. Please log in again." });
        return;
      }

      const dbRole = user.account_type;
      decoded.accountType = dbRole || decoded.accountType || decoded.role || "user";
      decoded.account_type = decoded.accountType;
      decoded.role =
        dbRole && dbRole !== "user"
          ? dbRole
          : process.env["NODE_ENV"] === "test"
            ? decoded.role || decoded.accountType
            : decoded.accountType;
    }

    req.user = decoded;
    trackUserLocationFromRequest(req, decoded.id);
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

export type StaffRole = "admin" | "moderator" | "auditor";

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    const user = req.user;
    if (!user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const isAdmin = user.role === "admin" || user.accountType === "admin" || user.account_type === "admin";

    if (!isAdmin) {
      res.status(403).json({ error: "Access denied: Administrator privileges required" });
      return;
    }

    if (req.tokenScopes && !req.tokenScopes.includes("*") && !req.tokenScopes.includes("admin")) {
      res.status(403).json({
        error: "Insufficient permissions: missing required token scope 'admin' or '*'",
        requiredScopes: ["admin", "*"],
        currentScopes: req.tokenScopes,
      });
      return;
    }

    next();
  });
}

export function requireStaffRole(
  ...allowedRoles: StaffRole[]
): (req: Request, res: Response, next: NextFunction) => void {
  const effectiveRoles = new Set<string>(allowedRoles.length > 0 ? allowedRoles : ["admin"]);
  effectiveRoles.add("admin"); // Administrators always have access to staff endpoints

  return (req: Request, res: Response, next: NextFunction): void => {
    requireAuth(req, res, () => {
      const user = req.user;
      if (!user) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const candidateRoles = [user.role, user.accountType, user.account_type].filter(
        (r): r is string => typeof r === "string" && r.length > 0,
      );
      const hasRole = candidateRoles.some((r) => effectiveRoles.has(r));

      if (!hasRole) {
        res.status(403).json({
          error: `Access denied: Administrator privileges required (allowed roles: ${Array.from(effectiveRoles).join(", ")})`,
        });
        return;
      }

      if (req.tokenScopes && !req.tokenScopes.includes("*") && !req.tokenScopes.includes("admin")) {
        res.status(403).json({
          error: "Insufficient permissions: missing required token scope 'admin' or '*'",
          requiredScopes: ["admin", "*"],
          currentScopes: req.tokenScopes,
        });
        return;
      }

      next();
    });
  };
}

export function optionalAuth(req: Request, _res: Response, next: NextFunction): void {
  if (req.user) {
    next();
    return;
  }

  // 1. Try enterprise reverse proxy / SAML header authentication first
  if (tryEnterpriseProxyAuth(req)) {
    next();
    return;
  }

  const authDb = getAuthDatabase(req);
  const token = extractTokenFromRequest(req);

  if (!token) {
    tryLocalDevAutoAuth(req);
    next();
    return;
  }

  // Check if it's a granular personal access token (PAT)
  if (token.startsWith("ms_pat_") && authDb) {
    authenticatePatToken(req, authDb, token, { touchUsage: false });
    next();
    return;
  }

  // Check if it's a bot token
  if (token.startsWith("ms_bot_") && authDb) {
    authenticateBotToken(req, authDb, token);
    next();
    return;
  }

  if (isBrokerEnabled()) {
    verifySessionJwtAsync(token, { database: authDb })
      .then((decoded) => {
        if (decoded) {
          req.user = decoded;
          trackUserLocationFromRequest(req, decoded.id);
        }
        next();
      })
      .catch(() => {
        next();
      });
    return;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET, {
      algorithms: getAllowedSessionJwtAlgorithms(),
    }) as DecodedSessionJwt;
    if (!validateSessionJwtClaims(decoded).valid) {
      next();
      return;
    }
    if (authDb) {
      const user = authDb.getUserById(decoded.id);
      if (user && !isAccountBlocked(user.status) && (decoded.tokenVersion ?? 1) === (user.token_version ?? 1)) {
        const dbRole = user.account_type || "user";
        decoded.accountType = dbRole;
        decoded.account_type = dbRole;
        decoded.role = dbRole;
        req.user = decoded;
        trackUserLocationFromRequest(req, decoded.id);
      }
    } else {
      req.user = decoded;
      trackUserLocationFromRequest(req, decoded.id);
    }
  } catch {
    // Ignore invalid or expired token for optional auth
  }
  next();
}
