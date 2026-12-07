// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import type { LibraryDatabase } from "../../database.js";
import {
  JWT_SECRET,
  SESSION_JWT_AUDIENCE,
  SESSION_JWT_ISSUER,
  isAccountBlocked,
  requireAdmin,
  requireStaffRole,
  type StaffRole,
} from "../../middleware/auth-middleware.js";
import type { FeatureFlagService } from "../../services/feature-flag-service.js";
import type { FederationWorker } from "../../services/federation-worker.js";

export type AdminMiddleware = (req: Request, res: Response, next: express.NextFunction) => void;

export interface AdminRouteContext {
  database: LibraryDatabase;
  worker?: FederationWorker | undefined;
  featureFlagService?: FeatureFlagService | undefined;
  verifyAdminSudo: AdminMiddleware;
}

export function createStaffGuard(...roles: StaffRole[]) {
  const middleware = roles.length === 0 ? requireAdmin : requireStaffRole(...roles);
  return (req: Request, res: Response, next: express.NextFunction) => {
    return middleware(req, res, next);
  };
}

// Enforce staff privileges by tier
export const adminAuth = createStaffGuard();
export const moderatorAuth = createStaffGuard("admin", "moderator");
export const auditorAuth = createStaffGuard("admin", "auditor");
export const staffAuth = createStaffGuard("admin", "moderator", "auditor");

/**
 * Returns true only if the request is authenticated as an administrator AND
 * is not using a scoped PAT/bot token lacking `'admin'` or `'*'` scope.
 */
export function isFullAdminRequest(req: Request): boolean {
  const user = req.user;
  if (!user) return false;
  const isAdmin = user.role === "admin" || user.accountType === "admin" || user.account_type === "admin";
  if (!isAdmin) return false;
  if (req.tokenScopes && !req.tokenScopes.includes("*") && !req.tokenScopes.includes("admin")) {
    return false;
  }
  return true;
}

/**
 * Returns true if the request has one of the given staff roles AND (if token-scoped)
 * holds `'admin'` or `'*'` scope.
 */
export function isStaffRequest(req: Request, ...roles: StaffRole[]): boolean {
  const user = req.user;
  if (!user) return false;
  const allowed = new Set<string>(roles.length > 0 ? roles : ["admin", "moderator", "auditor"]);
  allowed.add("admin");
  const candidateRoles = [user.role, user.accountType, user.account_type].filter(
    (r): r is string => typeof r === "string" && r.length > 0,
  );
  if (!candidateRoles.some((r) => allowed.has(r))) return false;
  if (req.tokenScopes && !req.tokenScopes.includes("*") && !req.tokenScopes.includes("admin")) {
    return false;
  }
  return true;
}

/**
 * Parses a positive integer ID from route parameters or query values, returning null if invalid.
 */
export function parsePositiveIntId(raw: unknown): number | null {
  const str = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (!/^\d+$/.test(str)) return null;
  const n = Number(str);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Validates that a URL string uses http: or https: protocol.
 */
export function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validates a safe hex/named CSS color value (prevents CSS property injection via semicolons/quotes).
 */
export function isValidCssColor(raw: string): boolean {
  const trimmed = raw.trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(trimmed) || /^[a-zA-Z]{3,20}$/.test(trimmed);
}

export function createAdminSudoVerifier(database: LibraryDatabase): AdminMiddleware {
  return function verifyAdminSudo(req: Request, res: Response, next: express.NextFunction): void {
    const rawSudoToken =
      (req.headers["x-admin-sudo-token"] as string | undefined) ||
      (typeof req.body?.sudoToken === "string" ? req.body.sudoToken : undefined);
    const nodeEnv = process.env["NODE_ENV"];
    const isTestEnv = nodeEnv === "test";
    const isExplicitLocalDev =
      nodeEnv === "development" &&
      process.env["ALLOW_DEV_SEEDING"] === "true" &&
      process.env["REQUIRE_ADMIN_SUDO"] !== "true";
    const enforceSudo =
      process.env["REQUIRE_ADMIN_SUDO"] === "true" ||
      (isTestEnv && req.headers["x-enforce-sudo"] === "true") ||
      (!isTestEnv && !isExplicitLocalDev);

    if (!rawSudoToken) {
      if (enforceSudo) {
        res.status(403).json({
          error: "Administrator step-up sudo verification is required for this operation",
          code: "SUDO_REQUIRED",
        });
        return;
      }
      next();
      return;
    }

    try {
      const decoded = jwt.verify(rawSudoToken.trim(), JWT_SECRET, {
        algorithms: ["HS256"],
        issuer: SESSION_JWT_ISSUER,
        audience: SESSION_JWT_AUDIENCE,
      }) as {
        id?: number | undefined;
        sudo?: boolean | undefined;
        scope?: string | undefined;
        purpose?: string | undefined;
        tokenVersion?: number | undefined;
      };
      if (
        decoded.sudo !== true ||
        !decoded.id ||
        decoded.scope !== "admin_sudo" ||
        decoded.purpose !== "admin_sudo" ||
        !req.user?.id ||
        decoded.id !== req.user.id
      ) {
        res.status(403).json({ error: "Invalid administrator sudo token", code: "SUDO_INVALID" });
        return;
      }
      const user = database.getUserById(decoded.id);
      if (!user || isAccountBlocked(user.status) || user.account_type !== "admin") {
        res.status(403).json({ error: "Invalid administrator sudo token", code: "SUDO_INVALID" });
        return;
      }
      const currentTokenVersion = user.token_version ?? 1;
      const tokenVersion = decoded.tokenVersion ?? 1;
      if (tokenVersion !== currentTokenVersion) {
        res.status(403).json({ error: "Expired or invalid administrator sudo token", code: "SUDO_EXPIRED" });
        return;
      }
      next();
    } catch {
      res.status(403).json({ error: "Expired or invalid administrator sudo token", code: "SUDO_EXPIRED" });
    }
  };
}
