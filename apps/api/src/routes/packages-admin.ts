// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, RequestHandler, Response, Router } from "express";
import { Router as createRouter } from "express";

import type { LibraryDatabase } from "../database.js";
import { matchesPackagePattern, optionalAuth, requireAuth } from "../middleware/auth-middleware.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import type { LibraryStorage } from "../storage.js";
import { isValidFederatedPackageName } from "../util/federated-package.js";
import { AUTH_SECURITY } from "./openapi/schemas.js";
import { extractPkgAndVersion, isScopeInvalid } from "./packages-compliance.js";

const PACKAGE_MOUNT_PATHS = ["/api/v1/packages", "/api/v1/libraries"] as const;

const skipInvalidScope: RequestHandler = (req, _res, next) => {
  if (isScopeInvalid(req)) {
    next("route");
    return;
  }
  next();
};

const PACKAGE_TRANSFER_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    package_name: { type: "string", required: true },
    from_user_id: { type: "number", required: true },
    to_user_id: { type: "number", required: true },
    status: { type: "string", required: true },
    created_at: { type: "string", required: true },
    resolved_at: { type: "string", required: true, nullable: true },
    from_username: { type: "string", required: true },
    to_username: { type: "string", required: true },
  },
} as const;

const PACKAGE_COLLABORATOR_SCHEMA = {
  type: "object",
  properties: {
    library_name: { type: "string", required: true },
    user_id: { type: "number", required: true },
    username: { type: "string" },
    permission: { type: "string", enum: ["admin", "write", "read"] as const, required: true },
    created_at: { type: "string", required: true },
  },
} as const;

const SUCCESS_MESSAGE_SCHEMA = {
  type: "object",
  properties: {
    success: { type: "boolean", required: true },
    message: { type: "string", required: true },
  },
} as const;

export function isValidPackageName(name: string): boolean {
  return isValidFederatedPackageName(name);
}

export function checkPackageTokenAccess(
  req: Request,
  res: Response,
  packageName: string,
  allowedScopes: string[],
): boolean {
  if (req.tokenScopes) {
    const allowed =
      req.tokenScopes.includes("*") ||
      req.tokenScopes.includes("admin") ||
      allowedScopes.some((s) => req.tokenScopes!.includes(s));
    if (!allowed) {
      res.status(403).json({ error: "Insufficient permissions: token lacks required package scope" });
      return false;
    }
  }
  if (req.tokenPackagePattern && !matchesPackagePattern(packageName, req.tokenPackagePattern)) {
    res.status(403).json({
      error: `Insufficient permissions: token package pattern '${req.tokenPackagePattern}' does not permit access to '${packageName}'`,
    });
    return false;
  }
  return true;
}

export function packagesAdminRouter(_storage: LibraryStorage, database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/libraries/transfers/pending
   *
   * List pending transfers for the authenticated user.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: PACKAGE_MOUNT_PATHS,
      path: "/transfers/pending",
      summary: "List pending package ownership transfers",
      tags: ["packages", "admin"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Pending package ownership transfers",
          schema: {
            type: "object",
            properties: {
              transfers: { type: "array", required: true, items: PACKAGE_TRANSFER_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      const transfers = database.getPendingTransfers(req.user!.id);
      send(200, { transfers });
    },
  );

  /**
   * POST /api/v1/libraries/transfers/:id/accept
   *
   * Accept an incoming package transfer.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: PACKAGE_MOUNT_PATHS,
      path: "/transfers/:id/accept",
      summary: "Accept an incoming package ownership transfer",
      tags: ["packages", "admin"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Ownership transfer accepted",
          schema: SUCCESS_MESSAGE_SCHEMA,
        },
      },
    },
    ({ req, res, params, send }) => {
      const transferId = Number(params.id);
      if (!transferId) {
        res.status(400).json({ error: "Valid transfer ID is required" });
        return;
      }

      const accepted = database.acceptPackageTransfer(transferId, req.user!.id);
      if (!accepted) {
        res.status(404).json({ error: "Transfer request not found or not pending for your account" });
        return;
      }

      send(200, { success: true, message: "Package ownership transferred successfully" });
    },
  );

  /**
   * POST /api/v1/libraries/transfers/:id/cancel
   *
   * Cancel an outgoing package transfer.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: PACKAGE_MOUNT_PATHS,
      path: "/transfers/:id/cancel",
      summary: "Cancel an outgoing package ownership transfer",
      tags: ["packages", "admin"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Ownership transfer canceled",
          schema: SUCCESS_MESSAGE_SCHEMA,
        },
      },
    },
    ({ req, res, params, send }) => {
      const transferId = Number(params.id);
      if (!transferId) {
        res.status(400).json({ error: "Valid transfer ID is required" });
        return;
      }

      const canceled = database.cancelPackageTransfer(transferId, req.user!.id);
      if (!canceled) {
        res.status(404).json({ error: "Transfer request not found or not initiated by you" });
        return;
      }

      send(200, { success: true, message: "Transfer canceled" });
    },
  );

  /**
   * GET /api/v1/libraries/:name/collaborators
   * GET /api/v1/libraries/:scope/:name/collaborators
   *
   * List all registered collaborators for a package.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: PACKAGE_MOUNT_PATHS,
      path: ["/:name/collaborators", "/:scope/:name/collaborators"],
      summary: "List package collaborators",
      tags: ["packages", "admin"],
      middleware: [optionalAuth, skipInvalidScope],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "List of package collaborators",
          schema: {
            type: "object",
            properties: {
              package: { type: "string", required: true },
              collaborators: { type: "array", required: true, items: PACKAGE_COLLABORATOR_SCHEMA },
              canManage: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const { name } = extractPkgAndVersion(req);
      if (!name || !isValidPackageName(name)) {
        res.status(400).json({ error: "Valid package name is required" });
        return;
      }

      const collaborators = database.getPackageCollaborators(name);
      const canManage = Boolean(req.user && database.canUserManagePackage(name, req.user.id));
      send(200, { package: name, collaborators, canManage });
    },
  );

  /**
   * POST /api/v1/libraries/:name/collaborators
   * POST /api/v1/libraries/:scope/:name/collaborators
   *
   * Add or update a collaborator for a package.
   * Requires package management permission (owner / org maintainer / collaborator with admin).
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: PACKAGE_MOUNT_PATHS,
      path: ["/:name/collaborators", "/:scope/:name/collaborators"],
      summary: "Add or update a package collaborator",
      tags: ["packages", "admin"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, skipInvalidScope],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          username: { type: "string" },
          userId: { type: "number" },
          permission: { type: "string", enum: ["admin", "write", "read"] as const },
        },
      } as const,
      responses: {
        200: {
          description: "Collaborator updated",
          schema: SUCCESS_MESSAGE_SCHEMA,
        },
      },
    },
    ({ req, res, body, send }) => {
      const { name } = extractPkgAndVersion(req);
      if (!name || !isValidPackageName(name)) {
        res.status(400).json({ error: "Valid package name is required" });
        return;
      }

      if (!checkPackageTokenAccess(req, res, name, ["packages:manage"])) {
        return;
      }

      if (!database.canUserAdministerPackage(name, req.user!.id)) {
        res.status(403).json({ error: "You do not have permission to manage collaborators for this package" });
        return;
      }

      const permission = (body?.permission ?? "write") as "admin" | "write" | "read";
      if (!["admin", "write", "read"].includes(permission)) {
        res.status(400).json({ error: "Permission must be 'admin', 'write', or 'read'" });
        return;
      }

      let targetUserId = Number(body?.userId);
      if (!targetUserId && body?.username) {
        const targetUser = database.getUserByUsername(String(body.username).trim());
        if (targetUser) targetUserId = targetUser.id;
      }

      if (!targetUserId) {
        res.status(400).json({ error: "Valid target userId or username is required" });
        return;
      }

      database.addPackageCollaborator(name, targetUserId, permission);
      send(200, { success: true, message: `Collaborator permission set to '${permission}'` });
    },
  );

  /**
   * DELETE /api/v1/libraries/:name/collaborators/:userId
   * DELETE /api/v1/libraries/:scope/:name/collaborators/:userId
   *
   * Remove a collaborator from a package.
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: PACKAGE_MOUNT_PATHS,
      path: ["/:name/collaborators/:userId", "/:scope/:name/collaborators/:userId"],
      summary: "Remove a package collaborator",
      tags: ["packages", "admin"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, skipInvalidScope],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          userId: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Collaborator removed",
          schema: SUCCESS_MESSAGE_SCHEMA,
        },
      },
    },
    ({ req, res, params, send }) => {
      const { name } = extractPkgAndVersion(req);
      const targetUserId = Number(params.userId);

      if (!name || !isValidPackageName(name) || !targetUserId) {
        res.status(400).json({ error: "Valid package name and target userId are required" });
        return;
      }

      if (!checkPackageTokenAccess(req, res, name, ["packages:manage"])) {
        return;
      }

      if (!database.canUserAdministerPackage(name, req.user!.id)) {
        res.status(403).json({ error: "You do not have permission to remove collaborators for this package" });
        return;
      }

      const removed = database.removePackageCollaborator(name, targetUserId);
      if (!removed) {
        res.status(404).json({ error: "Collaborator not found for this package" });
        return;
      }

      send(200, { success: true, message: "Collaborator removed successfully" });
    },
  );

  /**
   * POST /api/v1/libraries/:name/:version/deprecate
   * POST /api/v1/libraries/:scope/:name/:version/deprecate
   *
   * Deprecate a package release with an explanation message.
   * Requires maintainer/owner/admin authentication.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: PACKAGE_MOUNT_PATHS,
      path: ["/:name/:version/deprecate", "/:scope/:name/:version/deprecate"],
      summary: "Deprecate a package release",
      tags: ["packages", "admin"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, skipInvalidScope],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Release deprecated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              name: { type: "string", required: true },
              version: { type: "string", required: true },
              isDeprecated: { type: "boolean", required: true },
              deprecationReason: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, query, body, send }) => {
      const { name, version } = extractPkgAndVersion(req);
      const reason = String(body?.reason || query.reason || "This version has been deprecated by the author.");

      if (!name || !version || !isValidPackageName(name)) {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      if (!checkPackageTokenAccess(req, res, name, ["packages:manage", "packages:yank", "packages:publish"])) {
        return;
      }

      if (!database.canUserManagePackage(name, req.user!.id)) {
        res.status(403).json({ error: "You do not have permission to deprecate this package" });
        return;
      }

      const updated = database.deprecateLibraryRelease(name, version, reason);
      if (!updated) {
        res.status(404).json({ error: `Release "${name}@${version}" not found` });
        return;
      }

      send(200, {
        success: true,
        name,
        version,
        isDeprecated: true,
        deprecationReason: reason,
      });
    },
  );

  /**
   * DELETE /api/v1/libraries/:name/:version/deprecate
   * DELETE /api/v1/libraries/:scope/:name/:version/deprecate
   *
   * Clear deprecation status for a package release.
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: PACKAGE_MOUNT_PATHS,
      path: ["/:name/:version/deprecate", "/:scope/:name/:version/deprecate"],
      summary: "Clear deprecation status for a package release",
      tags: ["packages", "admin"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, skipInvalidScope],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Deprecation status cleared",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              name: { type: "string", required: true },
              version: { type: "string", required: true },
              isDeprecated: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const { name, version } = extractPkgAndVersion(req);

      if (!name || !version || !isValidPackageName(name)) {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      if (!checkPackageTokenAccess(req, res, name, ["packages:manage", "packages:yank", "packages:publish"])) {
        return;
      }

      if (!database.canUserManagePackage(name, req.user!.id)) {
        res.status(403).json({ error: "You do not have permission to manage this package" });
        return;
      }

      const updated = database.deprecateLibraryRelease(name, version, null);
      if (!updated) {
        res.status(404).json({ error: `Release "${name}@${version}" not found` });
        return;
      }

      send(200, {
        success: true,
        name,
        version,
        isDeprecated: false,
      });
    },
  );

  /**
   * POST /api/v1/libraries/:name/:version/yank
   * POST /api/v1/libraries/:scope/:name/:version/yank
   *
   * Yank a package release (tombstones download while keeping metadata for reproducibility).
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: PACKAGE_MOUNT_PATHS,
      path: ["/:name/:version/yank", "/:scope/:name/:version/yank"],
      summary: "Yank a package release",
      tags: ["packages", "admin"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, skipInvalidScope],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Release yanked",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              name: { type: "string", required: true },
              version: { type: "string", required: true },
              isYanked: { type: "boolean", required: true },
              yankReason: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, query, body, send }) => {
      const { name, version } = extractPkgAndVersion(req);
      const reason = String(body?.reason || query.reason || "This release has been yanked.");

      if (!name || !version || !isValidPackageName(name)) {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      if (!checkPackageTokenAccess(req, res, name, ["packages:manage", "packages:yank"])) {
        return;
      }

      if (!database.canUserManagePackage(name, req.user!.id)) {
        res.status(403).json({ error: "You do not have permission to yank this package" });
        return;
      }

      const updated = database.yankLibraryRelease(name, version, reason);
      if (!updated) {
        res.status(404).json({ error: `Release "${name}@${version}" not found` });
        return;
      }

      if (reason.toLowerCase().match(/vulnerab|security|cve|exploit|compromise/)) {
        database.createNotification(req.user!.id, req.user!.id, "security_alert", null, {
          packageName: name,
          packageVersion: version,
          reason,
          severity: "critical",
        });
      }

      send(200, {
        success: true,
        name,
        version,
        isYanked: true,
        yankReason: reason,
      });
    },
  );

  /**
   * POST /api/v1/libraries/:name/:version/unyank
   * POST /api/v1/libraries/:scope/:name/:version/unyank
   *
   * Restore a previously yanked package release.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: PACKAGE_MOUNT_PATHS,
      path: ["/:name/:version/unyank", "/:scope/:name/:version/unyank"],
      summary: "Restore (unyank) a package release",
      tags: ["packages", "admin"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, skipInvalidScope],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Release unyanked",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              name: { type: "string", required: true },
              version: { type: "string", required: true },
              isYanked: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const { name, version } = extractPkgAndVersion(req);

      if (!name || !version || !isValidPackageName(name)) {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      if (!checkPackageTokenAccess(req, res, name, ["packages:manage", "packages:yank"])) {
        return;
      }

      if (!database.canUserManagePackage(name, req.user!.id)) {
        res.status(403).json({ error: "You do not have permission to manage this package" });
        return;
      }

      const updated = database.unyankLibraryRelease(name, version);
      if (!updated) {
        res.status(404).json({ error: `Release "${name}@${version}" not found` });
        return;
      }

      send(200, {
        success: true,
        name,
        version,
        isYanked: false,
      });
    },
  );

  /**
   * POST /api/v1/libraries/:name/transfer-ownership
   * POST /api/v1/libraries/:scope/:name/transfer-ownership
   *
   * Initiate an ownership transfer of a package to another user.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: PACKAGE_MOUNT_PATHS,
      path: ["/:name/transfer-ownership", "/:scope/:name/transfer-ownership"],
      summary: "Initiate package ownership transfer",
      tags: ["packages", "admin"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, skipInvalidScope],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          targetUsername: { type: "string" },
          toUsername: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Ownership transfer initiated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              transferId: { type: "number", required: true },
              package: { type: "string", required: true },
              toUser: { type: "string", required: true },
              status: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const { name } = extractPkgAndVersion(req);
      const targetUsername = String(body?.targetUsername || body?.toUsername || "");

      if (!name || !targetUsername) {
        res.status(400).json({ error: "Package name and target username are required" });
        return;
      }

      if (!checkPackageTokenAccess(req, res, name, ["packages:manage"])) {
        return;
      }

      if (!database.canUserAdministerPackage(name, req.user!.id)) {
        res.status(403).json({ error: "You do not have permission to transfer this package" });
        return;
      }

      const targetUser = database.getUserByUsername(targetUsername);
      if (!targetUser) {
        res.status(404).json({ error: `Target user "${targetUsername}" not found` });
        return;
      }

      if (targetUser.id === req.user!.id) {
        res.status(400).json({ error: "Cannot transfer package to yourself" });
        return;
      }

      const transferId = database.createPackageTransfer(name, req.user!.id, targetUser.id);
      send(201, {
        success: true,
        transferId,
        package: name,
        toUser: targetUsername,
        status: "pending",
      });
    },
  );

  return router;
}
