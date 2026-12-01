// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { resolveActiveEnterpriseLicense, type EnterpriseFeature, type LicenseVerificationResult } from "./verifier.js";

export interface RequireEnterpriseFeatureOptions {
  exemptPaths?: string[];
}

export interface AuthenticatedEnterpriseUser {
  id?: unknown;
  role?: string | undefined;
  accountType?: string | undefined;
}

const PRIVILEGED_AUDIT_ROLES = new Set(["admin", "auditor"]);

/**
 * Verifies that `req.user` is an authenticated user with `"admin"` or `"auditor"` role/accountType.
 * Writes a 401 or 403 JSON response and returns `false` if unauthorized.
 */
export function verifyAdminOrAuditorUser(
  req: Request,
  res: Response,
  actionDescription = "access this resource",
): boolean {
  const user = (req as Request & { user?: AuthenticatedEnterpriseUser | undefined }).user;
  if (
    !user ||
    user.id === undefined ||
    user.id === null ||
    user.id === "" ||
    (typeof user.id === "number" && Number.isNaN(user.id))
  ) {
    res.status(401).json({
      error: "Authentication Required",
      message: `An authenticated admin or auditor user is required to ${actionDescription}.`,
    });
    return false;
  }

  const hasPrivilegedRole =
    (typeof user.role === "string" && PRIVILEGED_AUDIT_ROLES.has(user.role)) ||
    (typeof user.accountType === "string" && PRIVILEGED_AUDIT_ROLES.has(user.accountType));
  if (!hasPrivilegedRole) {
    res.status(403).json({
      error: "Forbidden",
      message: `Admin or auditor privileges are required to ${actionDescription}.`,
    });
    return false;
  }

  return true;
}

/**
 * Express middleware requiring an authenticated `"admin"` or `"auditor"` user.
 * When `productionOnly` is true, enforcement applies only when `NODE_ENV === "production"`.
 */
export function requireAdminOrAuditor(options?: { productionOnly?: boolean; actionDescription?: string }) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (options?.productionOnly && process.env["NODE_ENV"] !== "production") {
      next();
      return;
    }
    if (!verifyAdminOrAuditorUser(req, res, options?.actionDescription)) {
      return;
    }
    next();
  };
}

/**
 * Express middleware that verifies an active Enterprise Edition license and checks
 * that the requested `feature` is included in the license grant.
 */
export function requireEnterpriseFeature(feature?: EnterpriseFeature, options?: RequireEnterpriseFeatureOptions) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (options?.exemptPaths && options.exemptPaths.length > 0) {
      const normalizePath = (p: string): string => {
        const trimmed = p.replace(/\/+$/, "");
        return trimmed || "/";
      };
      const normalizedPath = normalizePath(req.path || "");
      const normalizedOriginalPath = normalizePath((req.originalUrl || "").split("?")[0] || "");
      const isExempt = options.exemptPaths.some((exempt) => {
        const normalizedExempt = normalizePath(exempt);
        return normalizedPath === normalizedExempt || normalizedOriginalPath === normalizedExempt;
      });
      if (isExempt) {
        next();
        return;
      }
    }

    const status: LicenseVerificationResult = resolveActiveEnterpriseLicense();
    if (!status.valid || !status.claims) {
      const httpStatus = status.mode === "expired" ? 403 : 402;
      res.status(httpStatus).json({
        error: "Enterprise License Required",
        code: status.mode === "expired" ? "EE_LICENSE_EXPIRED" : "EE_LICENSE_INVALID",
        mode: status.mode,
        message:
          status.reason ||
          "A valid ModelScript Enterprise Edition license key (MSX_LICENSE_KEY) is required to access this feature.",
        pricingUrl: "https://modelscript.org/pricing",
      });
      return;
    }

    if (feature && !status.claims.features.includes(feature)) {
      res.status(403).json({
        error: "Enterprise Feature Not Licensed",
        code: "EE_FEATURE_NOT_ENTITLED",
        requiredFeature: feature,
        tier: status.claims.tier,
        message: `Your Enterprise license ('${status.claims.org}', tier '${status.claims.tier}') does not include the '${feature}' entitlement.`,
        pricingUrl: "https://modelscript.org/pricing",
      });
      return;
    }

    next();
  };
}

/**
 * Router exposing `/api/v1/ee/license/status` for appliance operators and compliance auditors.
 */
export function createEnterpriseLicenseRouter(): Router {
  const router = express.Router();

  router.get(
    "/ee/license/status",
    requireAdminOrAuditor({ productionOnly: true, actionDescription: "view enterprise license status" }),
    (_req: Request, res: Response) => {
      const result = resolveActiveEnterpriseLicense();
      res.status(result.valid ? 200 : 402).json({
        edition: "ee",
        licenseSpdx: "LicenseRef-ModelScript-Enterprise",
        valid: result.valid,
        mode: result.mode,
        reason: result.reason ?? null,
        claims: result.claims ?? null,
        timestamp: new Date().toISOString(),
      });
    },
  );

  return router;
}
