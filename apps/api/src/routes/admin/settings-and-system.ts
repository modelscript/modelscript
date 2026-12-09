// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Request, type Response, type Router } from "express";
import { getHttpRequestMetrics } from "../../app.js";
import { isEnterpriseEditionActive } from "../../ee-loader.js";
import { FEATURE_FLAGS } from "../../feature-flags.js";
import { defaultApiLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { allMigrations } from "../../migrations/index.js";
import { locationService } from "../../services/location.js";
import { defaultMailer } from "../../services/mailer.js";
import { getSharedSimWorkerPool } from "../../services/simulation/sim-worker-pool.js";
import { getClientIp } from "../../util/client-ip.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { adminAuth, auditorAuth, isFullAdminRequest, isValidHttpUrl, type AdminRouteContext } from "./admin-helpers.js";

const ALLOWED_FLAG_ROLES = new Set(["admin", "beta_tester", "user", "guest", "moderator", "auditor"]);

export function createSettingsAndSystemRouter({
  database,
  featureFlagService,
  verifyAdminSudo,
}: AdminRouteContext): Router {
  const router = express.Router();
  router.use(defaultApiLimiter);

  const AUDIT_METRICS_TTL_MS = 5 * 60 * 1000;
  let cachedAuditSummary: {
    valid: boolean;
    totalEntries: number;
    verifiedEntries: number;
    headHash: string | null;
    verifiedAt: number;
  } | null = null;
  let auditRefreshInFlight = false;

  const getCachedAuditSummary = () => {
    const now = Date.now();
    if (!cachedAuditSummary) {
      const audit = database.verifyAuditLogChain();
      cachedAuditSummary = {
        valid: audit.valid,
        totalEntries: audit.totalEntries,
        verifiedEntries: audit.verifiedEntries,
        headHash: audit.headHash,
        verifiedAt: now,
      };
      return cachedAuditSummary;
    }
    if (now - cachedAuditSummary.verifiedAt >= AUDIT_METRICS_TTL_MS && !auditRefreshInFlight) {
      auditRefreshInFlight = true;
      setImmediate(() => {
        try {
          if (database.isOpen()) {
            const refreshed = database.verifyAuditLogChain();
            cachedAuditSummary = {
              valid: refreshed.valid,
              totalEntries: refreshed.totalEntries,
              verifiedEntries: refreshed.verifiedEntries,
              headHash: refreshed.headHash,
              verifiedAt: Date.now(),
            };
          }
        } catch {
          // Retain last cached audit validity if background verification fails
        } finally {
          auditRefreshInFlight = false;
        }
      });
    }
    return cachedAuditSummary;
  };

  const getAuditValidityForMetrics = (): boolean => getCachedAuditSummary().valid;

  // ── Feature Flag Switchboard ──

  /**
   * GET /api/v1/admin/flags
   * Lists all feature flags with current database, environment, and computed state
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/flags",
      summary: "List all feature flags and their computed state",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      responses: {
        200: {
          description: "Feature flags list",
          schema: {
            type: "object",
            properties: {
              flags: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    key: { type: "string", required: true },
                    name: { type: "string", required: true },
                    description: { type: "string", required: true },
                    defaultValue: { type: "boolean", required: true },
                    category: {
                      type: "string",
                      enum: [
                        "core",
                        "compute",
                        "financial",
                        "social",
                        "iot",
                        "developer",
                        "experimental",
                        "languages",
                      ] as const,
                      required: true,
                    },
                    maturity: {
                      type: "string",
                      enum: ["production", "beta", "alpha", "internal"] as const,
                      required: true,
                    },
                    allowedRoles: {
                      type: "array",
                      items: { type: "string", enum: ["admin", "beta_tester", "user", "guest"] as const },
                    },
                    currentEnabled: { type: "boolean", required: true },
                    rolloutPercentage: { type: "number", required: true },
                    dbAllowedRoles: { type: "array", required: true, items: { type: "string" } },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        if (!featureFlagService) {
          res.status(503).json({ error: "FeatureFlagService not initialized" });
          return;
        }
        const flags = featureFlagService.listAllForAdmin();
        send(200, { flags });
      } catch (err: unknown) {
        logger.error("[AdminSettings] GET /admin/flags error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch feature flags") });
      }
    },
  );

  /**
   * PATCH /api/v1/admin/flags/:key
   * Toggles or updates a feature flag
   */
  registerTypedRoute(
    router,
    {
      method: "patch",
      mountPath: "/api/v1",
      path: "/admin/flags/:key",
      summary: "Toggle or update a feature flag",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      params: {
        type: "object",
        properties: {
          key: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          isEnabled: { type: "boolean", required: true },
          allowedRoles: { type: "string" },
          rolloutPercentage: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Feature flag updated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              key: { type: "string", required: true },
              isEnabled: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      try {
        if (!featureFlagService) {
          res.status(503).json({ error: "FeatureFlagService not initialized" });
          return;
        }
        const key = String(params.key || "").trim();
        if (!Object.prototype.hasOwnProperty.call(FEATURE_FLAGS, key)) {
          res.status(404).json({ error: `Unknown feature flag '${key}'` });
          return;
        }
        const { isEnabled, allowedRoles, rolloutPercentage } = body ?? {};

        if (typeof isEnabled !== "boolean") {
          res.status(400).json({ error: "isEnabled must be a boolean" });
          return;
        }
        if (rolloutPercentage !== undefined) {
          const pct = Number(rolloutPercentage);
          if (!Number.isInteger(pct) || pct < 0 || pct > 100) {
            res.status(400).json({ error: "rolloutPercentage must be an integer between 0 and 100" });
            return;
          }
        }
        if (allowedRoles !== undefined) {
          if (typeof allowedRoles !== "string") {
            res.status(400).json({ error: "allowedRoles must be a comma-separated string" });
            return;
          }
          const parsedRoles = allowedRoles
            .split(",")
            .map((r) => r.trim())
            .filter(Boolean);
          const invalidRole = parsedRoles.find((r) => !ALLOWED_FLAG_ROLES.has(r));
          if (invalidRole) {
            res.status(400).json({ error: `Invalid role '${invalidRole}' in allowedRoles` });
            return;
          }
        }

        featureFlagService.setFlag(key, isEnabled, allowedRoles, rolloutPercentage ?? 100);

        database.logAudit({
          actorId: req.user?.id || null,
          action: "update_feature_flag",
          resourceType: "feature_flag",
          resourceId: key,
          ipAddress: getClientIp(req),
          details: { key, isEnabled, allowedRoles, rolloutPercentage },
        });

        send(200, { success: true, key, isEnabled });
      } catch (err: unknown) {
        logger.error("[AdminSettings] PATCH /admin/flags/:key error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to update feature flag") });
      }
    },
  );

  // ── Instance Settings & System Health ──

  /**
   * GET /api/v1/admin/settings
   * Retrieves dynamic instance settings, federation/registration policy, and env lock state
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/settings",
      summary: "Get dynamic instance settings",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      responses: {
        200: {
          description: "Instance settings",
          schema: {
            type: "object",
            properties: {
              settings: { type: "object", required: true, properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const settings = database.getInstanceSettings();
        send(200, { settings });
      } catch (err: unknown) {
        logger.error("[AdminSettings] GET /admin/settings error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch instance settings") });
      }
    },
  );

  /**
   * GET /api/v1/admin/settings/export-env
   * Exports current instance settings as declarative .env and docker-compose.yml snippets for GitOps locking
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/settings/export-env",
      summary: "Export instance settings as .env and docker-compose snippets",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      responses: {
        200: {
          description: "Exported .env and docker-compose snippets",
          schema: {
            type: "object",
            properties: {
              envText: { type: "string", required: true },
              envSnippet: { type: "string", required: true },
              dockerComposeSnippet: { type: "string", required: true },
              generatedAt: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const exported = database.exportEnvConfigSnippet();
        database.logAudit({
          actorId: req.user?.id || null,
          action: "admin.settings_env_exported",
          resourceType: "instance_settings",
          resourceId: "export-env",
          ipAddress: getClientIp(req),
        });
        send(200, exported);
      } catch (err: unknown) {
        logger.error("[AdminSettings] GET /admin/settings/export-env error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to export .env configuration") });
      }
    },
  );

  /**
   * PATCH /api/v1/admin/settings
   * Updates dynamic instance settings and logs an audit entry
   */
  registerTypedRoute(
    router,
    {
      method: "patch",
      mountPath: "/api/v1",
      path: "/admin/settings",
      summary: "Update dynamic instance settings",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      body: {
        type: "object",
        properties: {
          maintenanceMode: { type: "boolean" },
          maintenanceLevel: { type: "string", enum: ["off", "scheduled", "read_only", "lockdown"] as const },
        },
        additionalProperties: true,
      } as const,
      responses: {
        200: {
          description: "Updated instance settings",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              settings: { type: "object", required: true, properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const patch = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
        for (const urlField of [
          "gitlabUrl",
          "brandLogoUrl",
          "brandLogoDarkUrl",
          "brandFaviconUrl",
          "docsBaseUrl",
        ] as const) {
          const val = patch[urlField];
          if (typeof val === "string" && val.trim() && !isValidHttpUrl(val.trim())) {
            res.status(400).json({ error: `${urlField} must use http: or https: protocol` });
            return;
          }
        }
        const settings = database.updateInstanceSettings(patch, req.user?.id ?? null);
        const sanitizedAuditDetails: Record<string, unknown> = { ...patch };
        delete sanitizedAuditDetails["sudoToken"];
        if ("tunnelToken" in sanitizedAuditDetails && sanitizedAuditDetails["tunnelToken"]) {
          sanitizedAuditDetails["tunnelToken"] = "[REDACTED]";
        }
        if ("cloudflareTunnelToken" in sanitizedAuditDetails && sanitizedAuditDetails["cloudflareTunnelToken"]) {
          sanitizedAuditDetails["cloudflareTunnelToken"] = "[REDACTED]";
        }
        if ("cloudflare_tunnel_token" in sanitizedAuditDetails && sanitizedAuditDetails["cloudflare_tunnel_token"]) {
          sanitizedAuditDetails["cloudflare_tunnel_token"] = "[REDACTED]";
        }
        if ("githubClientSecret" in sanitizedAuditDetails && sanitizedAuditDetails["githubClientSecret"]) {
          sanitizedAuditDetails["githubClientSecret"] = "[REDACTED]";
        }
        if ("gitlabClientSecret" in sanitizedAuditDetails && sanitizedAuditDetails["gitlabClientSecret"]) {
          sanitizedAuditDetails["gitlabClientSecret"] = "[REDACTED]";
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "instance_settings_updated",
          resourceType: "instance_settings",
          resourceId: "global",
          ipAddress: getClientIp(req),
          details: sanitizedAuditDetails,
        });

        send(200, { success: true, settings });
      } catch (err: unknown) {
        logger.error("[AdminSettings] PATCH /admin/settings error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to update instance settings") });
      }
    },
  );

  /**
   * GET /api/v1/admin/system
   * Returns comprehensive system diagnostics, storage breakdown, GeoIP/Mailer readiness, and active job queue summary
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/system",
      summary: "Get comprehensive system diagnostics and health summary",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [auditorAuth],
      responses: {
        200: {
          description: "System diagnostics and health summary",
          schema: {
            type: "object",
            properties: {
              edition: { type: "string", enum: ["ce", "ee", "fe"] as const, required: true },
              uptimeSeconds: { type: "number", required: true },
              nodeVersion: { type: "string", required: true },
              memoryUsage: {
                type: "object",
                required: true,
                properties: {
                  rss: { type: "number", required: true },
                  heapTotal: { type: "number", required: true },
                  heapUsed: { type: "number", required: true },
                  external: { type: "number", required: true },
                  arrayBuffers: { type: "number", required: true },
                },
              },
              geoipReady: { type: "boolean", required: true },
              geoIpReady: { type: "boolean", required: true },
              mailerConfigured: { type: "boolean", required: true },
              mailerDriver: { type: "string", required: true },
              airgapMode: { type: "boolean", required: true },
              auditChainValid: { type: "boolean", required: true },
              auditVerifiedEntries: { type: "number", required: true },
              schemaVersion: { type: "string", required: true, nullable: true },
              pendingMigrations: { type: "number", required: true },
              schema: {
                type: "object",
                required: true,
                properties: {
                  currentVersion: { type: "string", required: true, nullable: true },
                  targetVersion: { type: "string", required: true, nullable: true },
                  pendingCount: { type: "number", required: true },
                },
              },
              preflight: { type: "object", required: true, properties: {}, additionalProperties: true },
              dbSizeBytes: { type: "number", required: true },
              walSizeBytes: { type: "number", required: true },
              counts: { type: "object", required: true, properties: {}, additionalProperties: true },
              backups: { type: "object", required: true, properties: {}, additionalProperties: true },
              jobQueue: { type: "object", required: true, properties: {}, additionalProperties: true },
              diagnostics: { type: "object", required: true, properties: {}, additionalProperties: true },
              settings: { type: "object", required: true, properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        database.syncMailerFromDatabase();
        const diagnostics = database.getSystemDiagnostics();
        const settings = database.getInstanceSettings();
        const preflight = database.getPreflightChecks();
        const auditIntegrity = getCachedAuditSummary();
        const migrationStatus = database.migrationRunner.getStatus(allMigrations);
        const edition: "ce" | "ee" | "fe" = isPublicDbModeEnabled() ? "fe" : isEnterpriseEditionActive() ? "ee" : "ce";
        const geoReady = locationService.isReady();
        const isAdmin = isFullAdminRequest(req);
        const sanitizedPreflight = isAdmin
          ? preflight
          : {
              allPassed: preflight.allPassed,
              warningCount: preflight.warningCount,
              checks: preflight.checks.map(({ id, label, status }) => ({ id, label, status })),
            };

        send(200, {
          edition,
          uptimeSeconds: Math.floor(process.uptime()),
          nodeVersion: process.version,
          memoryUsage: process.memoryUsage(),
          geoipReady: geoReady,
          geoIpReady: geoReady,
          mailerConfigured: defaultMailer.isConfiguredForLiveDelivery(),
          mailerDriver: defaultMailer.getDriver(),
          airgapMode:
            process.env["AIRGAP_ENFORCED"] === "true" ||
            process.env["AIRGAP_MODE"] === "true" ||
            settings.federationMode === "disabled",
          auditChainValid: auditIntegrity.valid,
          auditVerifiedEntries: auditIntegrity.verifiedEntries,
          schemaVersion: migrationStatus.currentVersion,
          pendingMigrations: migrationStatus.pendingCount,
          schema: {
            currentVersion: migrationStatus.currentVersion,
            targetVersion: migrationStatus.targetVersion,
            pendingCount: migrationStatus.pendingCount,
          },
          preflight: sanitizedPreflight,
          ...diagnostics,
          diagnostics,
          settings: isAdmin
            ? settings
            : {
                instanceName: settings.instanceName,
                registrationMode: settings.registrationMode,
                federationMode: settings.federationMode,
              },
        });
      } catch (err: unknown) {
        logger.error("[AdminSettings] GET /admin/system error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch system diagnostics") });
      }
    },
  );

  /**
   * GET /api/v1/admin/system/support-bundle
   * Generates a secret-redacted JSON support diagnostics bundle for troubleshooting and SRE handoff
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/system/support-bundle",
      summary: "Generate a redacted JSON support diagnostics bundle",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      responses: {
        200: {
          description: "Redacted support diagnostics bundle",
          schema: {
            type: "object",
            properties: {
              bundleType: { type: "string", required: true },
              generatedAt: { type: "string", required: true },
              edition: { type: "string", required: true },
              runtime: {
                type: "object",
                required: true,
                properties: {
                  nodeVersion: { type: "string", required: true },
                  platform: { type: "string", required: true },
                  arch: { type: "string", required: true },
                  uptimeSeconds: { type: "number", required: true },
                  memoryUsage: { type: "object", required: true, properties: {}, additionalProperties: true },
                  mailerDriver: { type: "string", required: true },
                  geoIpReady: { type: "boolean", required: true },
                },
              },
              environment: {
                type: "object",
                required: true,
                properties: {
                  NODE_ENV: { type: "string", required: true },
                  PUBLIC_URL: { type: "string", required: true, nullable: true },
                  JWT_SECRET: { type: "string", required: true },
                  SMTP_PASS: { type: "string", required: true },
                  SENDGRID_API_KEY: { type: "string", required: true },
                  MSX_LICENSE_KEY: { type: "string", required: true, nullable: true },
                },
              },
              preflight: { type: "object", required: true, properties: {}, additionalProperties: true },
              database: {
                type: "object",
                required: true,
                properties: {
                  schemaVersion: { type: "string", required: true, nullable: true },
                  pendingMigrations: { type: "number", required: true },
                  integrity: {
                    type: "object",
                    required: true,
                    properties: {
                      foreignKeysOk: { type: "boolean", required: true },
                      integrityOk: { type: "boolean", required: true },
                    },
                  },
                  diagnostics: { type: "object", required: true, properties: {}, additionalProperties: true },
                },
              },
              schema: {
                type: "object",
                required: true,
                properties: {
                  currentVersion: { type: "string", required: true, nullable: true },
                  targetVersion: { type: "string", required: true, nullable: true },
                  pendingCount: { type: "number", required: true },
                  appliedCount: { type: "number", required: true },
                  integrityOk: { type: "boolean", required: true },
                  foreignKeysOk: { type: "boolean", required: true },
                },
              },
              auditIntegrity: {
                type: "object",
                required: true,
                properties: {
                  valid: { type: "boolean", required: true },
                  totalEntries: { type: "number", required: true },
                  verifiedEntries: { type: "number", required: true },
                  headHash: { type: "string", required: true, nullable: true },
                },
              },
              auditChain: {
                type: "object",
                required: true,
                properties: {
                  valid: { type: "boolean", required: true },
                  totalEntries: { type: "number", required: true },
                  verifiedEntries: { type: "number", required: true },
                  headHash: { type: "string", required: true, nullable: true },
                },
              },
              diagnostics: { type: "object", required: true, properties: {}, additionalProperties: true },
              federation: {
                type: "object",
                required: true,
                properties: {
                  queue: { type: "object", required: true, properties: {}, additionalProperties: true },
                  domainHealth: {
                    type: "array",
                    required: true,
                    items: { type: "object", properties: {}, additionalProperties: true },
                  },
                },
              },
              settings: { type: "object", required: true, properties: {}, additionalProperties: true },
              featureFlags: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const diagnostics = database.getSystemDiagnostics();
        const settings = database.getInstanceSettings();
        const preflight = database.getPreflightChecks();
        const auditIntegrity = getCachedAuditSummary();
        const schemaIntegrity = database.migrationRunner.verifyIntegrity();
        const migrationStatus = database.migrationRunner.getStatus(allMigrations);
        const federationQueue = database.getFederationQueueStats();
        const federationDomainsHealth = database.getFederationDomainHealth();

        const auditSummary = {
          valid: auditIntegrity.valid,
          totalEntries: auditIntegrity.totalEntries,
          verifiedEntries: auditIntegrity.verifiedEntries,
          headHash: auditIntegrity.headHash,
        };

        const bundle = {
          bundleType: "modelscript-support-diagnostics-v1",
          generatedAt: new Date().toISOString(),
          edition: isPublicDbModeEnabled() ? "fe" : isEnterpriseEditionActive() ? "ee" : "ce",
          runtime: {
            nodeVersion: process.version,
            platform: process.platform,
            arch: process.arch,
            uptimeSeconds: Math.floor(process.uptime()),
            memoryUsage: process.memoryUsage() as unknown as Record<string, unknown>,
            mailerDriver: defaultMailer.getDriver(),
            geoIpReady: locationService.isReady(),
          },
          environment: {
            NODE_ENV: process.env["NODE_ENV"] || "development",
            PUBLIC_URL: process.env["PUBLIC_URL"] || null,
            JWT_SECRET: "[REDACTED]",
            SMTP_PASS: "[REDACTED]",
            SENDGRID_API_KEY: "[REDACTED]",
            MSX_LICENSE_KEY: process.env["MSX_LICENSE_KEY"] ? "[REDACTED]" : null,
          },
          preflight,
          database: {
            schemaVersion: migrationStatus.currentVersion,
            pendingMigrations: migrationStatus.pendingCount,
            integrity: schemaIntegrity,
            diagnostics,
          },
          schema: {
            currentVersion: migrationStatus.currentVersion,
            targetVersion: migrationStatus.targetVersion,
            pendingCount: migrationStatus.pendingCount,
            appliedCount: migrationStatus.applied.length,
            integrityOk: schemaIntegrity.integrityOk,
            foreignKeysOk: schemaIntegrity.foreignKeysOk,
          },
          auditIntegrity: auditSummary,
          auditChain: auditSummary,
          diagnostics,
          federation: {
            queue: federationQueue,
            domainHealth: federationDomainsHealth.slice(0, 25),
          },
          settings: {
            ...settings,
            contactEmail: "[REDACTED_EMAIL]",
          },
          featureFlags: database.getFeatureFlags(),
        };

        database.logAudit({
          actorId: req.user?.id || null,
          action: "admin.support_bundle_exported",
          resourceType: "system",
          resourceId: "support-bundle",
          ipAddress: getClientIp(req),
        });

        send(200, bundle);
      } catch (err: unknown) {
        logger.error("[AdminSettings] GET /admin/system/support-bundle error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to generate support bundle") });
      }
    },
  );

  /**
   * GET /api/v1/admin/metrics
   * Prometheus text exposition endpoint (text/plain; version=0.0.4) for Grafana/Prometheus scraping
   */
  router.get("/admin/metrics", auditorAuth, (_req: Request, res: Response) => {
    try {
      const diag = database.getSystemDiagnostics();
      const fed = database.getFederationQueueStats();
      const auditChainValid = getAuditValidityForMetrics();
      const httpMetrics = getHttpRequestMetrics();
      const simWorkerStats = getSharedSimWorkerPool().getStats();
      const mem = process.memoryUsage();
      const uptime = Math.floor(process.uptime());

      const lines = [
        "# HELP modelscript_uptime_seconds Process uptime in seconds",
        "# TYPE modelscript_uptime_seconds gauge",
        `modelscript_uptime_seconds ${uptime}`,
        "# HELP modelscript_memory_rss_bytes Resident set size memory in bytes",
        "# TYPE modelscript_memory_rss_bytes gauge",
        `modelscript_memory_rss_bytes ${mem.rss}`,
        "# HELP modelscript_http_requests_total Total HTTP requests handled by the API server",
        "# TYPE modelscript_http_requests_total counter",
        `modelscript_http_requests_total ${httpMetrics.totalRequests}`,
        "# HELP modelscript_http_requests_errors_total Total HTTP error responses by class",
        "# TYPE modelscript_http_requests_errors_total counter",
        `modelscript_http_requests_errors_total{class="4xx"} ${httpMetrics.clientErrors4xx}`,
        `modelscript_http_requests_errors_total{class="5xx"} ${httpMetrics.serverErrors5xx}`,
        "# HELP modelscript_http_request_duration_ms_sum Cumulative HTTP request duration in milliseconds",
        "# TYPE modelscript_http_request_duration_ms_sum counter",
        `modelscript_http_request_duration_ms_sum ${httpMetrics.durationMsSum.toFixed(2)}`,
        "# HELP modelscript_http_request_duration_ms_count Total HTTP requests timed",
        "# TYPE modelscript_http_request_duration_ms_count counter",
        `modelscript_http_request_duration_ms_count ${httpMetrics.durationMsCount}`,
        "# HELP modelscript_http_request_duration_ms_avg Average HTTP request latency in milliseconds",
        "# TYPE modelscript_http_request_duration_ms_avg gauge",
        `modelscript_http_request_duration_ms_avg ${httpMetrics.avgLatencyMs.toFixed(2)}`,
        "# HELP modelscript_db_size_bytes SQLite main database file size in bytes",
        "# TYPE modelscript_db_size_bytes gauge",
        `modelscript_db_size_bytes ${diag.dbSizeBytes}`,
        "# HELP modelscript_wal_size_bytes SQLite WAL file size in bytes",
        "# TYPE modelscript_wal_size_bytes gauge",
        `modelscript_wal_size_bytes ${diag.walSizeBytes}`,
        "# HELP modelscript_users_total Total registered accounts",
        "# TYPE modelscript_users_total gauge",
        `modelscript_users_total ${diag.counts.users}`,
        "# HELP modelscript_posts_total Total social posts",
        "# TYPE modelscript_posts_total gauge",
        `modelscript_posts_total ${diag.counts.posts}`,
        "# HELP modelscript_packages_total Total published registry packages",
        "# TYPE modelscript_packages_total gauge",
        `modelscript_packages_total ${diag.counts.packages}`,
        "# HELP modelscript_moderation_pending_reports Pending moderation reports",
        "# TYPE modelscript_moderation_pending_reports gauge",
        `modelscript_moderation_pending_reports ${diag.counts.pendingReports}`,
        "# HELP modelscript_quarantined_resources_total Active quarantined resources",
        "# TYPE modelscript_quarantined_resources_total gauge",
        `modelscript_quarantined_resources_total ${diag.counts.quarantinedResources}`,
        "# HELP modelscript_jobs_total Simulation and compute jobs by status",
        "# TYPE modelscript_jobs_total gauge",
        `modelscript_jobs_total{status="pending"} ${diag.jobQueue.pending}`,
        `modelscript_jobs_total{status="running"} ${diag.jobQueue.running}`,
        `modelscript_jobs_total{status="completed"} ${diag.jobQueue.completed}`,
        `modelscript_jobs_total{status="failed"} ${diag.jobQueue.failed}`,
        "# HELP modelscript_federation_queue_total ActivityPub delivery queue items by status",
        "# TYPE modelscript_federation_queue_total gauge",
        `modelscript_federation_queue_total{status="pending"} ${fed.pending}`,
        `modelscript_federation_queue_total{status="processing"} ${fed.processing}`,
        `modelscript_federation_queue_total{status="completed"} ${fed.completed}`,
        `modelscript_federation_queue_total{status="failed"} ${fed.failed}`,
        "# HELP modelscript_backups_total Total stored SQLite hot backup snapshots",
        "# TYPE modelscript_backups_total gauge",
        `modelscript_backups_total ${diag.backups.count}`,
        "# HELP modelscript_audit_chain_valid Whether the SHA-256 tamper-evident audit chain is intact (1 = valid, 0 = broken)",
        "# TYPE modelscript_audit_chain_valid gauge",
        `modelscript_audit_chain_valid ${auditChainValid ? 1 : 0}`,
        "# HELP modelscript_sim_worker_active_tasks Number of currently active simulation worker tasks",
        "# TYPE modelscript_sim_worker_active_tasks gauge",
        `modelscript_sim_worker_active_tasks ${simWorkerStats.activeTasks}`,
        "# HELP modelscript_sim_worker_queued_tasks Number of queued simulation worker tasks",
        "# TYPE modelscript_sim_worker_queued_tasks gauge",
        `modelscript_sim_worker_queued_tasks ${simWorkerStats.queuedTasks}`,
        "# HELP modelscript_sim_worker_timeouts_total Total simulation worker tasks terminated due to timeout",
        "# TYPE modelscript_sim_worker_timeouts_total counter",
        `modelscript_sim_worker_timeouts_total ${simWorkerStats.timeouts}`,
        "# HELP modelscript_sim_worker_oom_total Total simulation worker out-of-memory failures",
        "# TYPE modelscript_sim_worker_oom_total counter",
        `modelscript_sim_worker_oom_total ${simWorkerStats.oomErrors}`,
        "# HELP modelscript_sim_worker_recycles_total Total simulation worker threads recycled after reaching task limit",
        "# TYPE modelscript_sim_worker_recycles_total counter",
        `modelscript_sim_worker_recycles_total ${simWorkerStats.recycles}`,
        "",
      ];

      res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
      res.send(lines.join("\n"));
    } catch (err: unknown) {
      logger.error("[AdminSettings] GET /admin/metrics error", { error: err });
      res.status(500).json({ error: publicErrorMessage(err, "Failed to export Prometheus metrics") });
    }
  });

  /**
   * GET /api/v1/admin/ee/posture
   * Enterprise-only Air-Gap, FERC CEII / NERC CIP, ITAR/EAR & Seat Utilization posture (gated in EE, 501 in CE)
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/ee/posture",
      summary: "Get Enterprise Edition compliance and seat utilization posture",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [auditorAuth],
      responses: {
        200: {
          description: "Enterprise compliance posture",
          schema: {
            type: "object",
            properties: {
              edition: { type: "string", required: true },
              airgapEnforced: { type: "boolean", required: true },
              ceiiHeadersActive: { type: "boolean", required: true },
              exportControlActive: { type: "boolean", required: true },
              activeSeats: { type: "number", required: true },
              repositoriesCount: { type: "number", required: true },
              quarantinedCount: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const diagnostics = database.getSystemDiagnostics();
        const settings = database.getInstanceSettings();
        const airgapEnforced =
          process.env["AIRGAP_ENFORCED"] === "true" ||
          process.env["AIRGAP_MODE"] === "true" ||
          settings.federationMode === "disabled";
        const eeActive = isEnterpriseEditionActive();
        send(200, {
          edition: isPublicDbModeEnabled() ? "fe" : eeActive ? "ee" : "ce",
          airgapEnforced,
          ceiiHeadersActive: eeActive || process.env["AIRGAP_ENFORCED"] === "true",
          exportControlActive: eeActive && process.env["EXPORT_CONTROL_DISABLED"] !== "true",
          activeSeats: diagnostics.counts.users,
          repositoriesCount: diagnostics.counts.repositories,
          quarantinedCount: diagnostics.counts.quarantinedResources,
        });
      } catch (err: unknown) {
        logger.error("[AdminSettings] GET /admin/ee/posture error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch EE compliance posture") });
      }
    },
  );

  return router;
}
