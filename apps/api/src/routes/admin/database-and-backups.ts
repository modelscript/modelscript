// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";
import fs from "node:fs";
import { defaultApiLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { allMigrations } from "../../migrations/index.js";
import { getClientIp } from "../../util/client-ip.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { adminAuth, type AdminRouteContext } from "./admin-helpers.js";

const BACKUP_ENTRY_SCHEMA = {
  type: "object",
  properties: {
    fileName: { type: "string", required: true },
    backupPath: { type: "string", required: true },
    sizeBytes: { type: "number", required: true },
    createdAt: { type: "string", required: true },
    sha256: { type: "string", required: true },
  },
} as const;

export function createDatabaseAndBackupsRouter({
  database,
  featureFlagService,
  verifyAdminSudo,
}: AdminRouteContext): Router {
  const router = express.Router();
  router.use(defaultApiLimiter);

  // ── Database Operations & Migration Management ──

  /**
   * GET /api/v1/admin/db/status
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/db/status",
      summary: "Get database schema migration status",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      responses: {
        200: {
          description: "Database migration status",
          schema: {
            type: "object",
            properties: {
              applied: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    name: { type: "string", required: true },
                    checksum: { type: "string", required: true },
                    applied_at: { type: "string", required: true },
                    execution_ms: { type: "number", required: true },
                    checksumMatch: { type: "boolean" },
                  },
                },
              },
              pending: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", required: true },
                    name: { type: "string", required: true },
                  },
                },
              },
              currentVersion: { type: "string", required: true, nullable: true },
              targetVersion: { type: "string", required: true, nullable: true },
              pendingCount: { type: "number", required: true },
              checksumMatch: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const runner = database.migrationRunner;
        const status = runner.getStatus(allMigrations);
        send(200, status);
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch migration status") });
      }
    },
  );

  /**
   * POST /api/v1/admin/db/upgrade
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/db/upgrade",
      summary: "Run pending database migrations",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      body: {
        type: "object",
        properties: {
          dryRun: { type: "boolean" },
          skipBackup: { type: "boolean" },
        },
      } as const,
      responses: {
        200: {
          description: "Database upgrade result",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              appliedCount: { type: "number", required: true },
              backupPath: { type: "string", required: true, nullable: true },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      try {
        const dryRun = Boolean(body?.dryRun);
        const skipBackup = Boolean(body?.skipBackup);
        const runner = database.migrationRunner;
        const result = await runner.runPending(allMigrations, { dryRun, skipBackup });
        database.logAudit({
          actorId: req.user?.id || null,
          action: "database_migration_upgrade",
          resourceType: "database",
          resourceId: "migrations",
          ipAddress: getClientIp(req),
          details: { dryRun, skipBackup, appliedCount: result.appliedCount },
        });
        send(200, { success: true, ...result });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to execute database upgrade") });
      }
    },
  );

  /**
   * POST /api/v1/admin/db/rollback
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/db/rollback",
      summary: "Rollback the last applied database migration",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      body: {
        type: "object",
        properties: {
          skipBackup: { type: "boolean" },
        },
      } as const,
      responses: {
        200: {
          description: "Database rollback result",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              rolledBack: { type: "string", required: true, nullable: true },
              backupPath: { type: "string", required: true, nullable: true },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      try {
        const skipBackup = Boolean(body?.skipBackup);
        const runner = database.migrationRunner;
        const result = await runner.rollbackLast(allMigrations, { skipBackup });
        database.logAudit({
          actorId: req.user?.id || null,
          action: "database_migration_rollback",
          resourceType: "database",
          resourceId: result.rolledBack || "none",
          ipAddress: getClientIp(req),
          details: result,
        });
        send(200, { success: true, ...result });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/db/rollback error", { error: err });
        res.status(400).json({ error: publicErrorMessage(err, "Failed to rollback database migration") });
      }
    },
  );

  /**
   * GET /api/v1/admin/db/verify
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/db/verify",
      summary: "Verify database physical and foreign-key integrity",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      responses: {
        200: {
          description: "Database integrity check results",
          schema: {
            type: "object",
            properties: {
              foreignKeysOk: { type: "boolean", required: true },
              integrityOk: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const runner = database.migrationRunner;
        const check = runner.verifyIntegrity();
        send(200, check);
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to verify database integrity") });
      }
    },
  );

  // ── Hot SQLite WAL Snapshot Backups, Restore & Retention ──

  /**
   * POST /api/v1/admin/backup
   * Performs an online consistent SQLite WAL snapshot backup via VACUUM INTO
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: ["/admin/backup", "/admin/backups"],
      summary: "Create an online SQLite WAL snapshot backup",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      body: {
        type: "object",
        properties: {
          label: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Hot backup created",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              backup: { ...BACKUP_ENTRY_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const label = typeof body?.label === "string" ? body.label : undefined;
        const backup = database.createHotBackup(label);

        database.logAudit({
          actorId: req.user?.id || null,
          action: "database_hot_backup_created",
          resourceType: "database",
          resourceId: backup.fileName,
          ipAddress: getClientIp(req),
          details: backup,
        });

        send(201, {
          success: true,
          backup,
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/backup error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to create hot database backup") });
      }
    },
  );

  /**
   * GET /api/v1/admin/backups
   * Lists available online SQLite backups stored in the appliance data volume
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/backups",
      summary: "List available database backup snapshots",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      responses: {
        200: {
          description: "Available database backups",
          schema: {
            type: "object",
            properties: {
              backups: { type: "array", required: true, items: BACKUP_ENTRY_SCHEMA },
              count: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const backups = database.listBackups();
        send(200, { backups, count: backups.length });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list database backups") });
      }
    },
  );

  /**
   * GET /api/v1/admin/backups/:fileName/download
   * Streams a hot SQLite snapshot file with SHA-256 verification header
   */
  router.get(
    "/admin/backups/:fileName/download",
    adminAuth,
    verifyAdminSudo,
    (req: express.Request, res: express.Response) => {
      try {
        const fileName = req.params["fileName"] as string;
        const backup = database.getBackupByFileName(fileName);
        if (!backup) {
          res.status(404).json({ error: "Backup snapshot not found" });
          return;
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "database_backup_downloaded",
          resourceType: "database",
          resourceId: backup.fileName,
          ipAddress: getClientIp(req),
          details: { fileName: backup.fileName, sizeBytes: backup.sizeBytes, sha256: backup.sha256 },
        });

        res.setHeader("Content-Type", "application/vnd.sqlite3");
        res.setHeader("Content-Length", String(backup.sizeBytes));
        res.setHeader("Content-Disposition", `attachment; filename="${backup.fileName}"`);
        res.setHeader("X-Backup-SHA256", backup.sha256);
        const stream = fs.createReadStream(backup.backupPath);
        stream.on("error", (streamErr) => {
          logger.error("[AdminRouter] Backup download stream error", { error: streamErr, fileName: backup.fileName });
          if (!res.headersSent) {
            res.status(500).json({ error: "Failed to stream backup snapshot" });
          } else {
            res.destroy(streamErr);
          }
        });
        stream.pipe(res);
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to download backup snapshot") });
      }
    },
  );

  /**
   * DELETE /api/v1/admin/backups/:fileName
   * Deletes a specific SQLite backup snapshot
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/admin/backups/:fileName",
      summary: "Delete a database backup snapshot",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, verifyAdminSudo],
      params: {
        type: "object",
        properties: {
          fileName: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Backup snapshot deleted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              fileName: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      try {
        const fileName = params.fileName;
        const deleted = database.deleteBackup(fileName);
        if (!deleted) {
          res.status(404).json({ error: "Backup snapshot not found" });
          return;
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "database_backup_deleted",
          resourceType: "database",
          resourceId: fileName,
          ipAddress: getClientIp(req),
        });

        send(200, { success: true, fileName });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to delete backup snapshot") });
      }
    },
  );

  /**
   * POST /api/v1/admin/backups/prune
   * Prunes older SQLite backup snapshots, retaining the most recent keepCount snapshots
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/backups/prune",
      summary: "Prune older database backup snapshots",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      query: {
        type: "object",
        properties: {
          keepCount: { type: "string" },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          keepCount: { type: "number" },
          keepLatest: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Backup prune summary",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              keepCount: { type: "number", required: true },
              deletedCount: { type: "number", required: true },
              deletedFiles: { type: "array", required: true, items: { type: "string" } },
            },
          } as const,
        },
      },
    },
    ({ req, query, body, res, send }) => {
      try {
        const settings = database.getInstanceSettings();
        const rawKeep = body?.keepCount ?? body?.keepLatest ?? query.keepCount;
        let keepCount = settings.backupRetentionCount || 7;
        if (rawKeep !== undefined) {
          const parsed = typeof rawKeep === "number" ? rawKeep : Number(String(rawKeep).trim());
          if (String(rawKeep).trim() === "" || !Number.isInteger(parsed) || parsed < 1) {
            res.status(400).json({ error: "keepCount must be an integer >= 1" });
            return;
          }
          keepCount = parsed;
        }
        const result = database.pruneBackups(keepCount);

        database.logAudit({
          actorId: req.user?.id || null,
          action: "database_backups_pruned",
          resourceType: "database",
          resourceId: `keep:${keepCount}`,
          ipAddress: getClientIp(req),
          details: { keepCount, ...result },
        });

        send(200, { success: true, keepCount, ...result });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to prune backup snapshots") });
      }
    },
  );

  /**
   * POST /api/v1/admin/backups/:fileName/restore
   * Verifies snapshot integrity, takes an automatic pre-restore backup, and performs an online point-in-time restore
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/backups/:fileName/restore",
      summary: "Restore the live database from a backup snapshot",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      params: {
        type: "object",
        properties: {
          fileName: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Database restore result",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              restoredFrom: { type: "string", required: true },
              preRestoreBackup: { type: "string", required: true },
              tablesRestored: { type: "number", required: true },
              restoredTables: { type: "number", required: true },
              preRestoreSnapshot: {
                type: "object",
                required: true,
                properties: {
                  fileName: { type: "string", required: true },
                  filePath: { type: "string", required: true },
                  sizeBytes: { type: "number", required: true },
                  createdAt: { type: "string", required: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      try {
        const fileName = params.fileName;
        const result = database.restoreFromBackup(fileName);

        database.logAudit({
          actorId: req.user?.id || null,
          action: "database_backup_restored",
          resourceType: "database",
          resourceId: result.restoredFrom,
          ipAddress: getClientIp(req),
          details: result,
        });

        send(200, {
          ...result,
          restoredTables: result.tablesRestored,
          preRestoreSnapshot: {
            fileName: result.preRestoreBackup,
            filePath: result.preRestoreBackup,
            sizeBytes: 0,
            createdAt: new Date().toISOString(),
          },
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "";
        logger.error("[AdminRouter] POST /admin/backups/:fileName/restore error", { error: err });
        res.status(msg.includes("not found") ? 404 : 400).json({
          error: msg.includes("not found")
            ? "Backup snapshot not found"
            : publicErrorMessage(err, "Failed to restore database from backup"),
        });
      }
    },
  );

  /**
   * POST /api/v1/admin/backups/upload
   * Uploads an external SQLite .db snapshot (base64), verifies PRAGMA integrity_check, stores it in the backup catalog, and optionally restores immediately
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/backups/upload",
      summary: "Upload an external SQLite database backup snapshot",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json({ limit: "50mb" }), verifyAdminSudo],
      body: {
        type: "object",
        properties: {
          fileBase64: { type: "string", required: true },
          label: { type: "string" },
          restoreImmediately: { type: "boolean" },
        },
      } as const,
      responses: {
        201: {
          description: "Uploaded backup snapshot stored and verified",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              backup: { ...BACKUP_ENTRY_SCHEMA, required: true },
              restored: { type: "boolean", required: true },
              restoreResult: {
                type: "object",
                properties: {
                  restoredFrom: { type: "string", required: true },
                  preRestoreBackup: { type: "string", required: true },
                  tablesRestored: { type: "number", required: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const rawBase64 = typeof body?.fileBase64 === "string" ? body.fileBase64.trim() : "";
        if (!rawBase64) {
          res.status(400).json({ error: "fileBase64 is required" });
          return;
        }
        const cleanBase64 = rawBase64.includes(",") ? rawBase64.split(",").pop()! : rawBase64;
        const buffer = Buffer.from(cleanBase64, "base64");
        const label = typeof body?.label === "string" ? body.label : undefined;
        const restoreImmediately = Boolean(body?.restoreImmediately);

        const result = database.saveUploadedBackup(buffer, label, restoreImmediately);

        database.logAudit({
          actorId: req.user?.id || null,
          action: restoreImmediately ? "database_backup_uploaded_and_restored" : "database_backup_uploaded",
          resourceType: "database",
          resourceId: result.backup.fileName,
          ipAddress: getClientIp(req),
          details: {
            fileName: result.backup.fileName,
            sizeBytes: result.backup.sizeBytes,
            sha256: result.backup.sha256,
            restoreImmediately,
            tablesRestored: result.restoreResult?.tablesRestored,
          },
        });

        send(201, {
          success: true,
          backup: result.backup,
          restored: Boolean(result.restoreResult),
          restoreResult: result.restoreResult,
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/backups/upload error", { error: err });
        res.status(400).json({
          error: publicErrorMessage(err, "Failed to upload and verify SQLite backup snapshot"),
        });
      }
    },
  );

  // ── Portable Instance Migration Bundles ──

  /**
   * GET / POST /api/v1/admin/bundle/export
   * Creates an online SQLite snapshot and exports a portable instance migration bundle with SHA-256 manifest
   */
  for (const method of ["get", "post"] as const) {
    registerTypedRoute(
      router,
      {
        method,
        mountPath: "/api/v1",
        path: "/admin/bundle/export",
        summary: "Export a portable instance migration bundle",
        tags: ["admin"],
        security: AUTH_SECURITY,
        middleware: [adminAuth, verifyAdminSudo],
        responses: {
          200: {
            description: "Portable instance migration bundle",
            schema: {
              type: "object",
              properties: {
                formatVersion: { type: "number", required: true },
                exportedAt: { type: "string", required: true },
                snapshot: {
                  type: "object",
                  required: true,
                  properties: {
                    fileName: { type: "string", required: true },
                    sizeBytes: { type: "number", required: true },
                    sha256: { type: "string", required: true },
                  },
                },
                settings: { type: "object", required: true, properties: {}, additionalProperties: true },
                federationDomains: {
                  type: "array",
                  required: true,
                  items: { type: "object", properties: {}, additionalProperties: true },
                },
                quarantinedResources: {
                  type: "array",
                  required: true,
                  items: { type: "object", properties: {}, additionalProperties: true },
                },
                featureFlags: {
                  type: "array",
                  required: true,
                  items: { type: "object", properties: {}, additionalProperties: true },
                },
                packageCount: { type: "number", required: true },
                userCount: { type: "number", required: true },
                bundleSha256: { type: "string", required: true },
              },
            } as const,
          },
        },
      },
      ({ req, res, send }) => {
        try {
          const bundle = database.exportInstanceBundle();
          database.logAudit({
            actorId: req.user?.id || null,
            action: "instance_bundle_exported",
            resourceType: "database",
            resourceId: bundle.snapshot.fileName,
            ipAddress: getClientIp(req),
            details: {
              snapshotFile: bundle.snapshot.fileName,
              bundleSha256: bundle.bundleSha256,
              federationDomains: bundle.federationDomains.length,
              featureFlags: bundle.featureFlags.length,
            },
          });
          send(200, bundle);
        } catch (err: unknown) {
          res.status(500).json({ error: publicErrorMessage(err, "Failed to export instance migration bundle") });
        }
      },
    );
  }

  /**
   * POST /api/v1/admin/bundle/import
   * Imports an instance migration bundle (settings, federation domain rules, feature flags, quarantined resources)
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/bundle/import",
      summary: "Import a portable instance migration bundle",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json({ limit: "10mb" }), verifyAdminSudo],
      body: {
        type: "object",
        properties: {
          settings: { type: "object", properties: {}, additionalProperties: true },
          federationDomains: {
            type: "array",
            items: {
              type: "object",
              properties: {
                domain: { type: "string", required: true },
                tier: { type: "string", enum: ["allow", "silence", "suspend"] as const },
                reason: { type: "string", nullable: true },
              },
            },
          },
          featureFlags: {
            type: "array",
            items: {
              type: "object",
              properties: {
                flag_key: { type: "string", required: true },
                is_enabled: { type: "boolean", required: true },
                allowed_roles: { type: "string" },
                rollout_percentage: { type: "number" },
              },
            },
          },
          quarantinedResources: {
            type: "array",
            items: {
              type: "object",
              properties: {
                resource_type: { type: "string", required: true },
                resource_id: { type: "string", required: true },
                reason: { type: "string", required: true },
              },
            },
          },
        },
        additionalProperties: true,
      } as const,
      responses: {
        200: {
          description: "Instance bundle import summary",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              settingsUpdated: { type: "boolean", required: true },
              importedDomains: { type: "number", required: true },
              importedFlags: { type: "number", required: true },
              importedQuarantines: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const bundleInput = (body || {}) as Parameters<typeof database.importInstanceBundle>[0];
        const result = database.importInstanceBundle(bundleInput, req.user?.id || null);
        if (result.importedFlags > 0) {
          featureFlagService?.invalidateCache();
        }
        database.logAudit({
          actorId: req.user?.id || null,
          action: "instance_bundle_imported",
          resourceType: "database",
          resourceId: "bundle",
          ipAddress: getClientIp(req),
          details: result,
        });
        send(200, result);
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/bundle/import error", { error: err });
        res.status(400).json({ error: publicErrorMessage(err, "Failed to import instance migration bundle") });
      }
    },
  );

  return router;
}
