// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, Response } from "express";
import type { LibraryDatabase } from "../database.js";
import type { AuthUser } from "./jwt.js";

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
