// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import net from "node:net";
import { LibraryDatabase } from "../database.js";
import { locationService } from "../services/location.js";
import { isIpInAllowlist } from "../util/cidr-matcher.js";
import { isPublicDbModeEnabled, makePublicPlaceholderEmail } from "../util/public-db-mode.js";

let sharedAuthDatabase: LibraryDatabase | null = null;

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

export function setAuthDatabase(database: LibraryDatabase) {
  sharedAuthDatabase = database;
}

export function getAuthDatabase(req?: Request): LibraryDatabase | null {
  const reqDb = req?.database;
  const appDb = req?.app?.locals?.["database"] as LibraryDatabase | undefined;
  return reqDb ?? appDb ?? sharedAuthDatabase;
}

export function extractTrustedClientIp(req: Request): string {
  const explicitDisable = process.env["TRUST_PROXY"] === "false";
  const remoteAddr = req.socket?.remoteAddress?.trim() || "";
  const isTest = process.env["NODE_ENV"] === "test";
  const peerIsTrustedProxy = !explicitDisable && (isTest || (Boolean(remoteAddr) && isIpTrustedProxy(remoteAddr)));
  if (peerIsTrustedProxy && typeof req.headers["x-forwarded-for"] === "string") {
    const parts = req.headers["x-forwarded-for"]
      .split(",")
      .map((s) => s.trim())
      .filter((s) => net.isIP(s) !== 0);
    if (parts.length > 0) {
      for (let i = parts.length - 1; i >= 0; i--) {
        if (!isIpTrustedProxy(parts[i]!)) {
          return parts[i]!;
        }
      }
      return parts[0]!;
    }
  }
  return (remoteAddr && net.isIP(remoteAddr) !== 0 ? remoteAddr : "") || "127.0.0.1";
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
if (!isTestEnv && !isExplicitLocalDev && isWeakSecret(envJwtSecret, 32)) {
  throw new Error(
    "FATAL: JWT_SECRET must be explicitly configured with a strong key (>= 32 chars, non-placeholder) outside test/local-dev mode.",
  );
}
const JWT_SECRET = envJwtSecret || "modelscript-dev-secret";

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
export { JWT_SECRET };

export function isAccountBlocked(status?: string | null): boolean {
  return (
    status === "suspended" ||
    status === "banned" ||
    status === "suspended_dispute" ||
    status === "frozen" ||
    status === "deleted"
  );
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

export function matchesPackagePattern(packageName: string, pattern?: string | null | undefined): boolean {
  if (!pattern || pattern === "*") return true;
  if (pattern.endsWith("*")) {
    const prefix = pattern.slice(0, -1);
    return packageName.startsWith(prefix);
  }
  return packageName === pattern;
}

export function isScopedApiToken(req: Request): boolean {
  return Boolean(req.tokenScopes && !req.tokenScopes.includes("*") && !req.tokenScopes.includes("admin"));
}

export function requireTokenScope(...allowedScopes: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    // If authenticated via user session / JWT (no tokenScopes restriction) or token has '*' or one of allowedScopes:
    if (
      !req.tokenScopes ||
      req.tokenScopes.includes("*") ||
      req.tokenScopes.includes("admin") ||
      allowedScopes.some((s) => req.tokenScopes!.includes(s))
    ) {
      next();
      return;
    }
    res.status(403).json({
      error: `Insufficient permissions: missing required token scope. Required one of: ${allowedScopes.join(", ")}`,
      requiredScopes: allowedScopes,
      currentScopes: req.tokenScopes,
    });
  };
}

export function extractTokenFromRequest(req: Request): string | undefined {
  const authHeader = req.headers["authorization"];
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.substring(7);
  }
  const cookies = req.cookies;
  if (cookies && typeof cookies["modelscript_token"] === "string" && cookies["modelscript_token"].length > 0) {
    return cookies["modelscript_token"];
  }
  const rawCookieHeader = req.headers["cookie"];
  if (rawCookieHeader) {
    const match = rawCookieHeader.match(/(?:^|;\s*)modelscript_token=([^;]+)/);
    if (match && match[1]) {
      try {
        return decodeURIComponent(match[1]);
      } catch {
        return match[1];
      }
    }
  }
  if (typeof req.query["token"] === "string" && req.query["token"].length > 0) {
    const isTest = process.env["NODE_ENV"] === "test";
    if (!isTest && process.env["ALLOW_QUERY_STRING_TOKEN"] !== "true") {
      return undefined;
    }
    const reqPath = (req.originalUrl || req.path || "").split("?")[0] || "";
    const isAllowedQueryTokenRoute =
      reqPath.endsWith("/stream") ||
      reqPath.endsWith("/events") ||
      reqPath.endsWith("/result") ||
      reqPath.endsWith("/results") ||
      reqPath.endsWith("/download") ||
      reqPath.endsWith("/sse") ||
      reqPath.includes("/logs/stream") ||
      isTest;
    if (isAllowedQueryTokenRoute) {
      return req.query["token"];
    }
  }
  return undefined;
}

export const extractToken = extractTokenFromRequest;

export function isEnterpriseHeaderAuthEnabled(): boolean {
  return process.env["ENTERPRISE_HEADER_AUTH"] === "true" || process.env["SAML_PROXY_AUTH"] === "true";
}

export function isIpTrustedProxy(ip: string): boolean {
  if (!ip) return false;
  const normalizedIp = ip
    .replace(/^::ffff:/i, "")
    .trim()
    .toLowerCase();
  const trustedList = process.env["TRUSTED_PROXY_IPS"];
  if (trustedList) {
    if (trustedList === "*" && process.env["NODE_ENV"] === "test") return true;
    const entries = trustedList
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const blockList = new net.BlockList();
    for (const entry of entries) {
      const lowerEntry = entry.toLowerCase();
      if (lowerEntry === normalizedIp || lowerEntry === ip.toLowerCase()) {
        return true;
      }
      if (entry.includes("/")) {
        const [subnetIp, prefixStr] = entry.split("/");
        const cleanSubnet = (subnetIp || "").replace(/^::ffff:/i, "").trim();
        const prefix = Number(prefixStr);
        const family = net.isIPv6(cleanSubnet) ? "ipv6" : net.isIPv4(cleanSubnet) ? "ipv4" : null;
        if (family && Number.isInteger(prefix) && prefix >= 0 && prefix <= (family === "ipv6" ? 128 : 32)) {
          try {
            blockList.addSubnet(cleanSubnet, prefix, family);
          } catch {
            // Ignore malformed CIDR entry
          }
        }
      } else {
        const cleanAddr = entry.replace(/^::ffff:/i, "").trim();
        const family = net.isIPv6(cleanAddr) ? "ipv6" : net.isIPv4(cleanAddr) ? "ipv4" : null;
        if (family) {
          try {
            blockList.addAddress(cleanAddr, family);
          } catch {
            // Ignore malformed address entry
          }
        }
      }
    }

    const ipFamily = net.isIPv6(normalizedIp) ? "ipv6" : net.isIPv4(normalizedIp) ? "ipv4" : null;
    if (ipFamily && blockList.check(normalizedIp, ipFamily)) {
      return true;
    }
    return false;
  }

  if (process.env["NODE_ENV"] !== "test" && process.env["NODE_ENV"] !== "development") {
    return false;
  }

  // If not explicitly configured, trust loopback and private container subnets in trust-proxy mode or tests
  return (
    normalizedIp === "127.0.0.1" ||
    normalizedIp === "::1" ||
    normalizedIp.startsWith("10.") ||
    normalizedIp.startsWith("172.16.") ||
    normalizedIp.startsWith("172.17.") ||
    normalizedIp.startsWith("172.18.") ||
    normalizedIp.startsWith("172.19.") ||
    normalizedIp.startsWith("172.20.") ||
    normalizedIp.startsWith("172.21.") ||
    normalizedIp.startsWith("172.22.") ||
    normalizedIp.startsWith("172.23.") ||
    normalizedIp.startsWith("172.24.") ||
    normalizedIp.startsWith("172.25.") ||
    normalizedIp.startsWith("172.26.") ||
    normalizedIp.startsWith("172.27.") ||
    normalizedIp.startsWith("172.28.") ||
    normalizedIp.startsWith("172.29.") ||
    normalizedIp.startsWith("172.30.") ||
    normalizedIp.startsWith("172.31.") ||
    normalizedIp.startsWith("192.168.")
  );
}

export const isTrustedProxyIp = isIpTrustedProxy;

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
  const clientIp =
    (process.env["NODE_ENV"] === "test"
      ? (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim()
      : undefined) ||
    req.socket?.remoteAddress ||
    "";
  if (!clientIp || !isIpTrustedProxy(clientIp)) {
    console.warn(`[EnterpriseAuth] Rejected header auth from untrusted IP: ${clientIp}`);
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

function validateSessionJwtClaims(decoded: DecodedSessionJwt): { valid: boolean; reason?: string } {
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

/**
 * Authorizes read access to a package/library across quarantine controls,
 * Space visibility, organization membership, and manifest visibility.
 */
export function canUserAccessPackage(
  database: LibraryDatabase,
  packageName: string,
  user?: AuthUser | null,
  version?: string,
): boolean {
  try {
    if (
      database.isResourceQuarantined("package", packageName) ||
      database.isResourceQuarantined("library", packageName) ||
      (version ? database.isResourceQuarantined("package_version", `${packageName}@${version}`) : false)
    ) {
      return false;
    }
  } catch {
    return false;
  }

  let pkgRow:
    | {
        id: number;
        space_id?: string | null;
        is_quarantined?: number | null;
        quarantine_status?: string | null;
      }
    | undefined;
  try {
    pkgRow = database.db
      .prepare(`SELECT id, space_id, is_quarantined, quarantine_status FROM packages WHERE name = ?`)
      .get(packageName) as typeof pkgRow;
  } catch {
    pkgRow = undefined;
  }

  if (pkgRow && (pkgRow.is_quarantined === 1 || pkgRow.quarantine_status === "quarantined")) {
    return false;
  }

  const userId = user?.id;
  const isAdmin = Boolean(
    user && (user.role === "admin" || user.accountType === "admin" || user.account_type === "admin"),
  );

  if (pkgRow?.space_id) {
    const space = database.getSpaceById(pkgRow.space_id);
    if (!space) {
      return false;
    }
    return database.canUserViewSpace(space, userId, isAdmin);
  }

  if (packageName.startsWith("@")) {
    const slashIdx = packageName.indexOf("/");
    if (slashIdx > 1 && slashIdx < packageName.length - 1) {
      const rawNs = packageName.slice(1, slashIdx).trim();
      const localNs = rawNs.includes("@") ? rawNs.slice(0, rawNs.indexOf("@")) : rawNs;
      const cleanSlug = packageName
        .slice(slashIdx + 1)
        .trim()
        .replace(/^@+/, "");
      if (localNs && cleanSlug && !cleanSlug.includes("/")) {
        const space = database.getSpaceByNamespaceAndSlug(localNs, cleanSlug);
        if (space) {
          return database.canUserViewSpace(space, userId, isAdmin);
        }
      }
    }
  }

  if (pkgRow) {
    try {
      const verRow = version
        ? database.getPackageVersion(pkgRow.id, version)
        : database.getPackageVersions(pkgRow.id)[0];
      if (verRow?.manifest) {
        const parsed = JSON.parse(verRow.manifest) as Record<string, unknown>;
        const msx =
          parsed["modelscript"] && typeof parsed["modelscript"] === "object"
            ? (parsed["modelscript"] as Record<string, unknown>)
            : undefined;
        const rawVis =
          typeof parsed["visibility"] === "string"
            ? parsed["visibility"]
            : typeof msx?.["visibility"] === "string"
              ? msx["visibility"]
              : undefined;
        const vis = rawVis?.trim().toLowerCase();
        if (vis === "private" || vis === "internal") {
          if (isAdmin) return true;
          if (!userId) return false;
          if (
            database.canUserManagePackage(packageName, userId) ||
            database.getPackageCollaborators(packageName).some((c) => c.user_id === userId)
          ) {
            return true;
          }
          if (vis === "internal" && packageName.startsWith("@")) {
            const scope = packageName.split("/")[0]!.slice(1).toLowerCase();
            const org = database.getOrganizationBySlug(scope);
            if (org && database.getOrganizationMemberRole(org.id, userId)) {
              return true;
            }
          }
          return false;
        }
      }
    } catch {
      // Ignore malformed manifest JSON
    }
  }

  return true;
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
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const tokenRecord = authDb.getApiTokenByHash(tokenHash);

    if (!tokenRecord) {
      res.status(401).json({ error: "Invalid API token" });
      return;
    }

    if (tokenRecord.expires_at) {
      const expires = new Date(tokenRecord.expires_at).getTime();
      if (!Number.isNaN(expires) && expires < Date.now()) {
        res.status(401).json({ error: "API token has expired" });
        return;
      }
    }

    const user = authDb.getUserById(tokenRecord.user_id);
    if (!user || isAccountBlocked(user.status)) {
      res.status(401).json({ error: "User account inactive or not found" });
      return;
    }

    const tokenClientIp = extractTrustedClientIp(req);

    if (tokenRecord.ip_allowlist && !isIpInAllowlist(tokenClientIp, tokenRecord.ip_allowlist)) {
      res.status(403).json({
        error: `Access denied: client IP address (${tokenClientIp}) is not permitted by API token IP allowlist`,
      });
      return;
    }

    if (
      !tokenRecord.last_used_at ||
      tokenRecord.last_used_ip !== (tokenClientIp ?? null) ||
      !shouldThrottleDbTouch(authDb, `pat:${tokenRecord.id}:${tokenClientIp || ""}`)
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
    next();
    return;
  }

  // Check if it's a bot token
  if (token.startsWith("ms_bot_") && authDb) {
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const botUser = authDb.getUserByBotTokenHash(tokenHash);

    if (!botUser || isAccountBlocked(botUser.status)) {
      res.status(401).json({ error: "Invalid bot token" });
      return;
    }

    if (botUser.owner_id) {
      const owner = authDb.getUserById(botUser.owner_id);
      if (owner && isAccountBlocked(owner.status)) {
        res.status(403).json({ error: `Bot owner account is ${owner.status}.` });
        return;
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
    next();
    return;
  }

  // Otherwise, handle as a JWT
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
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const tokenRecord = authDb.getApiTokenByHash(tokenHash);
    if (tokenRecord) {
      let expired = false;
      if (tokenRecord.expires_at) {
        const expires = new Date(tokenRecord.expires_at).getTime();
        if (!Number.isNaN(expires) && expires < Date.now()) expired = true;
      }
      if (!expired) {
        const user = authDb.getUserById(tokenRecord.user_id);
        const tokenClientIp = extractTrustedClientIp(req);
        const ipAllowed = !tokenRecord.ip_allowlist || isIpInAllowlist(tokenClientIp, tokenRecord.ip_allowlist);

        if (user && !isAccountBlocked(user.status) && ipAllowed) {
          req.user = {
            ...user,
            role: user.account_type || "user",
            accountType: user.account_type || "user",
          };
          req.tokenScopes = tokenRecord.scopes;
          req.tokenPackagePattern = tokenRecord.package_pattern;
          req.tokenIpAllowlist = tokenRecord.ip_allowlist ?? null;
          req.tokenId = tokenRecord.id;
        }
      }
    }
    next();
    return;
  }

  // Check if it's a bot token
  if (token.startsWith("ms_bot_") && authDb) {
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const botUser = authDb.getUserByBotTokenHash(tokenHash);
    if (botUser && !isAccountBlocked(botUser.status)) {
      let ownerBlocked = false;
      if (botUser.owner_id) {
        const owner = authDb.getUserById(botUser.owner_id);
        if (owner && isAccountBlocked(owner.status)) {
          ownerBlocked = true;
        }
      }
      if (!ownerBlocked) {
        if (!shouldThrottleDbTouch(authDb, `bot:${botUser.id}`)) {
          authDb.touchBotLastUsed(botUser.id);
        }
        req.user = {
          ...botUser,
          role: botUser.account_type || "user",
          accountType: botUser.account_type,
        };
        req.tokenScopes = parseBotScopes(botUser.bot_scopes);
      }
    }
    next();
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
