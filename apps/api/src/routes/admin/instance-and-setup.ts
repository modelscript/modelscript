// SPDX-License-Identifier: AGPL-3.0-or-later

import bcrypt from "bcryptjs";
import express, { type Router } from "express";
import crypto from "node:crypto";
import type { LibraryDatabase } from "../../database.js";
import { isEnterpriseEditionActive } from "../../ee-loader.js";
import { isAccountBlocked, optionalAuth, signSessionJwtAsync } from "../../middleware/auth-middleware.js";
import { authRateLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { getClientIp } from "../../util/client-ip.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { SETUP_TIER_PRESETS, resolveTierPreset } from "../../util/tier-presets.js";
import { setSessionCookie } from "../auth/auth-helpers.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  adminAuth,
  isFullAdminRequest,
  isStaffRequest,
  parsePositiveIntId,
  staffAuth,
  type AdminRouteContext,
} from "./admin-helpers.js";

class SetupHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
  }
}

const setupMutexes = new WeakMap<LibraryDatabase, Promise<void>>();
const generatedSetupTokens = new WeakMap<LibraryDatabase, string>();

async function withSetupMutex<T>(db: LibraryDatabase, fn: () => Promise<T>): Promise<T> {
  const prev = setupMutexes.get(db) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  setupMutexes.set(
    db,
    prev.then(() => next),
  );
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

function timingSafeTokenEqual(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const INSTANCE_RULE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    text: { type: "string", required: true },
    hint: { type: "string", required: true, nullable: true },
    category: { type: "string", required: true },
    sort_order: { type: "number", required: true },
    priority: { type: "number" },
    enabled: { type: "number" as "number" | "boolean" },
    is_active: { type: "number" as "number" | "boolean" },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
  },
} as const;

const SETUP_TIER_PRESET_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    label: { type: "string", required: true },
    description: { type: "string", required: true },
    registrationMode: {
      type: "string",
      enum: ["open", "invite_only", "domain_allowlist", "closed"] as const,
      required: true,
    },
    federationMode: {
      type: "string",
      enum: ["disabled", "open", "mesh", "consortium"] as const,
      required: true,
    },
    waitlistEnabled: { type: "boolean" },
    userInvitesEnabled: { type: "boolean" },
    onboardingWizardEnabled: { type: "boolean" },
    academicFastTrackEnabled: { type: "boolean" },
    requireAdmin2FA: { type: "boolean" },
    autoQuarantineReportThreshold: { type: "number", required: true },
    backupRetentionCount: { type: "number", required: true },
    defaultInstanceName: { type: "string", required: true },
    defaultInstanceBadge: { type: "string", required: true },
    defaultDocsBaseUrl: { type: "string", required: true },
    defaultShowPoweredBy: { type: "boolean", required: true },
  },
} as const;

const SETUP_STATUS_PROPERTIES = {
  needsSetup: { type: "boolean", required: true },
  hasAdmin: { type: "boolean", required: true },
  setupCompleted: { type: "boolean", required: true },
  reopened: { type: "boolean", required: true },
  userCount: { type: "number" },
  settings: { type: "object", required: true, properties: {}, additionalProperties: true },
  preflight: { type: "object", required: true, properties: {}, additionalProperties: true },
  edition: { type: "string", enum: ["ce", "ee", "fe"] as const, required: true },
  airgapEnforced: { type: "boolean", required: true },
  presets: { type: "object", required: true, properties: {}, additionalProperties: SETUP_TIER_PRESET_SCHEMA },
} as const;

export function createInstanceAndSetupRouter({
  database,
  featureFlagService,
  verifyAdminSudo,
}: AdminRouteContext): Router {
  const router = express.Router();

  const nodeEnv = process.env["NODE_ENV"];
  const isTestEnvBoot = nodeEnv === "test";
  const isExplicitLocalDevBoot = nodeEnv === "development" && process.env["ALLOW_DEV_SEEDING"] === "true";
  if (
    !isTestEnvBoot &&
    !isExplicitLocalDevBoot &&
    !process.env["MSX_SETUP_TOKEN"]?.trim() &&
    !isPublicDbModeEnabled() &&
    !database.isInstanceInitialized()
  ) {
    const oneTimeToken = crypto.randomBytes(24).toString("hex");
    generatedSetupTokens.set(database, oneTimeToken);
    logger.info(`[Setup] One-time first-boot setup token (MSX_SETUP_TOKEN): ${oneTimeToken}`);
  }

  // ── Public Instance Banner & First-Run Setup Wizard ──

  /**
   * GET /api/v1/instance/banner & GET /api/v1/instance/branding
   * Public endpoint returning non-sensitive instance identity, white-label branding, announcement banner, registration/federation modes, and first-run setup state
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: ["/instance/banner", "/instance/branding"],
      summary: "Get public instance branding, banner, policy modes, and subsystem status",
      tags: ["instance"],
      responses: {
        200: {
          description: "Public instance banner and branding configuration",
          schema: {
            type: "object",
            properties: {
              instanceName: { type: "string", required: true },
              instanceBadge: { type: "string", required: true },
              instanceTagline: { type: "string", required: true },
              instanceDescription: { type: "string", required: true },
              contactEmail: { type: "string", required: true },
              brandLogoUrl: { type: "string", required: true },
              brandLogoDarkUrl: { type: "string", required: true },
              brandFaviconUrl: { type: "string", required: true },
              brandAccentColor: { type: "string", required: true },
              docsBaseUrl: { type: "string", required: true },
              showPoweredBy: { type: "boolean", required: true },
              buildVersion: { type: "string", required: true },
              ingressMode: { type: "string", enum: ["direct", "cloudflare"] as const, required: true },
              cloudflareTunnelConfigured: { type: "boolean", required: true },
              maintenanceMode: { type: "boolean", required: true },
              maintenanceLevel: {
                type: "string",
                enum: ["off", "scheduled", "read_only", "lockdown"] as const,
                required: true,
              },
              maintenanceEta: { type: "string", required: true },
              maintenanceStartedAt: { type: "string", required: true },
              announcementBanner: { type: "string", required: true },
              announcementLevel: { type: "string", enum: ["info", "warning", "critical"] as const, required: true },
              registrationMode: {
                type: "string",
                enum: ["open", "invite_only", "domain_allowlist", "closed"] as const,
                required: true,
              },
              federationMode: {
                type: "string",
                enum: ["open", "allowlist", "disabled", "mesh", "consortium"] as const,
                required: true,
              },
              waitlistEnabled: { type: "boolean", required: true },
              userInvitesEnabled: { type: "boolean", required: true },
              academicFastTrackEnabled: { type: "boolean", required: true },
              academicDomainPatterns: { type: "array", required: true, items: { type: "string" } },
              onboardingWizardEnabled: { type: "boolean", required: true },
              customTermsMarkdown: { type: "string", required: true },
              customPrivacyMarkdown: { type: "string", required: true },
              customCookiesMarkdown: { type: "string", required: true },
              legalPolicyMode: { type: "string", enum: ["append", "override"] as const, required: true },
              legalJurisdiction: { type: "string", required: true },
              legalEffectiveDate: { type: "string", required: true },
              remoteContentRetentionDays: { type: "number", required: true },
              remoteMediaCacheRetentionDays: { type: "number", required: true },
              autoFilterAction: { type: "string", enum: ["cw", "silence", "quarantine"] as const, required: true },
              autoQuarantineReportThreshold: { type: "number", required: true },
              authorizedFetchEnabled: { type: "boolean", required: true },
              federatedTimelinePublic: { type: "boolean", required: true },
              domainBlocksPublic: { type: "boolean", required: true },
              rules: { type: "array", required: true, items: INSTANCE_RULE_SCHEMA },
              needsSetup: { type: "boolean", required: true },
              setupCompleted: { type: "boolean", required: true },
              subsystems: {
                type: "object",
                required: true,
                properties: {
                  coreApi: {
                    type: "string",
                    enum: ["operational", "read_only", "maintenance"] as const,
                    required: true,
                  },
                  packageRegistry: {
                    type: "string",
                    enum: ["operational", "read_only", "maintenance"] as const,
                    required: true,
                  },
                  cloudSolvers: { type: "string", enum: ["operational", "paused"] as const, required: true },
                  federationQueue: {
                    type: "string",
                    enum: ["operational", "paused", "disabled"] as const,
                    required: true,
                  },
                  wasmSandbox: { type: "string", enum: ["operational"] as const, required: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const setupStatus = database.getSetupStatus();
        const { settings } = setupStatus;
        const isDown = settings.maintenanceLevel === "lockdown";
        const isReadOnly = settings.maintenanceLevel === "read_only";
        const buildVersion = process.env["MSX_BUILD_SHA"] || process.env["IMAGE_TAG"] || "0.1.0";
        send(200, {
          instanceName: settings.instanceName,
          instanceBadge: settings.instanceBadge,
          instanceTagline: settings.instanceTagline,
          instanceDescription: settings.instanceDescription,
          contactEmail: settings.contactEmail,
          brandLogoUrl: settings.brandLogoUrl,
          brandLogoDarkUrl: settings.brandLogoDarkUrl,
          brandFaviconUrl: settings.brandFaviconUrl,
          brandAccentColor: settings.brandAccentColor,
          docsBaseUrl: settings.docsBaseUrl,
          showPoweredBy: settings.showPoweredBy,
          buildVersion,
          ingressMode: settings.ingressMode,
          cloudflareTunnelConfigured: settings.cloudflareTunnelConfigured,
          maintenanceMode: settings.maintenanceMode,
          maintenanceLevel: settings.maintenanceLevel,
          maintenanceEta: settings.maintenanceEta,
          maintenanceStartedAt: settings.maintenanceStartedAt,
          announcementBanner: settings.announcementBanner,
          announcementLevel: settings.announcementLevel,
          registrationMode: settings.registrationMode,
          federationMode: settings.federationMode,
          waitlistEnabled: settings.waitlistEnabled ?? false,
          userInvitesEnabled: settings.userInvitesEnabled ?? false,
          academicFastTrackEnabled: settings.academicFastTrackEnabled ?? false,
          academicDomainPatterns: settings.academicFastTrackEnabled ? settings.academicDomainPatterns : [],
          onboardingWizardEnabled: settings.onboardingWizardEnabled ?? false,
          customTermsMarkdown: settings.customTermsMarkdown,
          customPrivacyMarkdown: settings.customPrivacyMarkdown,
          customCookiesMarkdown: settings.customCookiesMarkdown,
          legalPolicyMode: settings.legalPolicyMode,
          legalJurisdiction: settings.legalJurisdiction,
          legalEffectiveDate: settings.legalEffectiveDate,
          remoteContentRetentionDays: settings.remoteContentRetentionDays,
          remoteMediaCacheRetentionDays: settings.remoteMediaCacheRetentionDays,
          autoFilterAction: settings.autoFilterAction,
          autoQuarantineReportThreshold: settings.autoQuarantineReportThreshold,
          authorizedFetchEnabled: settings.authorizedFetchEnabled ?? false,
          federatedTimelinePublic: settings.federatedTimelinePublic ?? true,
          domainBlocksPublic: settings.domainBlocksPublic ?? true,
          rules: database.listInstanceRules(),
          needsSetup: setupStatus.needsSetup,
          setupCompleted: setupStatus.setupCompleted,
          subsystems: {
            coreApi: isDown ? "maintenance" : isReadOnly ? "read_only" : "operational",
            packageRegistry: isDown ? "maintenance" : isReadOnly ? "read_only" : "operational",
            cloudSolvers: isDown || isReadOnly ? "paused" : "operational",
            federationQueue:
              settings.federationMode === "disabled" ? "disabled" : isDown || isReadOnly ? "paused" : "operational",
            wasmSandbox: "operational",
          },
        });
      } catch (err: unknown) {
        logger.error("[AdminInstance] GET /instance/banner error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch instance banner") });
      }
    },
  );

  /**
   * GET /api/v1/instance/rules
   * Public endpoint listing structured instance moderation rules
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/instance/rules",
      summary: "List public instance moderation rules",
      tags: ["instance"],
      responses: {
        200: {
          description: "Instance rules list",
          schema: {
            type: "object",
            properties: {
              rules: { type: "array", required: true, items: INSTANCE_RULE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        send(200, { rules: database.listInstanceRules() });
      } catch (err: unknown) {
        logger.error("[AdminInstance] GET /instance/rules error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list instance rules") });
      }
    },
  );

  /**
   * GET /api/v1/instance/domain-blocks
   * Public transparency endpoint listing moderated federation domains (with optional obfuscation)
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/instance/domain-blocks",
      summary: "List public federation domain blocks",
      tags: ["instance"],
      middleware: [optionalAuth],
      responses: {
        200: {
          description: "Public federation domain blocks",
          schema: {
            type: "object",
            properties: {
              domainBlocks: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    domain: { type: "string", required: true },
                    digest: { type: "string", required: true },
                    severity: { type: "string", enum: ["silence", "suspend"] as const, required: true },
                    comment: { type: "string", required: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const settings = database.getInstanceSettings();
        const isStaff = isStaffRequest(req, "admin", "moderator", "auditor");
        if (!settings.domainBlocksPublic && !isStaff) {
          res.status(403).json({ error: "Domain block list is not publicly shared on this instance" });
          return;
        }
        send(200, { domainBlocks: database.listPublicDomainBlocks() });
      } catch (err: unknown) {
        logger.error("[AdminInstance] GET /instance/domain-blocks error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch public domain blocks") });
      }
    },
  );

  /**
   * GET /api/v1/instance/peers
   * Public endpoint listing known federated peer domains
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/instance/peers",
      summary: "List known federated peer domains",
      tags: ["instance"],
      responses: {
        200: {
          description: "Known federated peer domains",
          schema: {
            type: "object",
            properties: {
              peers: { type: "array", required: true, items: { type: "string" } },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        send(200, { peers: database.listKnownPeers() });
      } catch (err: unknown) {
        logger.error("[AdminInstance] GET /instance/peers error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list federated peers") });
      }
    },
  );

  /**
   * GET /api/v1/instance/capabilities
   * Public endpoint declaring active deployment tier and granular platform capability flags
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/instance/capabilities",
      summary: "Get active deployment tier and platform capabilities",
      tags: ["instance"],
      responses: {
        200: {
          description: "Instance tier and capability flags",
          schema: {
            type: "object",
            properties: {
              tier: { type: "string", required: true },
              edition: { type: "string", enum: ["ce", "ee", "fe"] as const, required: true },
              airgapEnforced: { type: "boolean", required: true },
              capabilities: {
                type: "object",
                required: true,
                properties: {
                  userInvites: { type: "boolean", required: true },
                  waitlist: { type: "boolean", required: true },
                  onboardingWizard: { type: "boolean", required: true },
                  academicFastTrack: { type: "boolean", required: true },
                  activityPubFederation: { type: "boolean", required: true },
                  cloudSolvers: { type: "boolean", required: true },
                  offlineSandbox: { type: "boolean", required: true },
                  airgapEnforced: { type: "boolean", required: true },
                  billing: { type: "boolean", required: true },
                  caeCompute: { type: "boolean", required: true },
                  cosimMqtt: { type: "boolean", required: true },
                  timescaleHistorian: { type: "boolean", required: true },
                  botAccounts: { type: "boolean", required: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const setupStatus = database.getSetupStatus();
        const { settings } = setupStatus;
        const airgapEnforced =
          process.env["AIRGAP_ENFORCED"] === "true" || process.env["ENTERPRISE_APPLIANCE"] === "true";
        const edition: "ce" | "ee" | "fe" = isPublicDbModeEnabled() ? "fe" : isEnterpriseEditionActive() ? "ee" : "ce";
        const rawTier = (settings as { profileTier?: string }).profileTier || process.env["MODELSCRIPT_TIER"];
        const tier =
          rawTier ||
          (airgapEnforced
            ? "enterprise"
            : settings.federationMode === "disabled" && !settings.waitlistEnabled && !settings.userInvitesEnabled
              ? "local"
              : settings.waitlistEnabled
                ? "flagship"
                : "federated");
        const isDown = settings.maintenanceLevel === "lockdown";
        const isReadOnly = settings.maintenanceLevel === "read_only";

        const capabilities = {
          userInvites: settings.userInvitesEnabled ?? false,
          waitlist: settings.waitlistEnabled ?? false,
          onboardingWizard: settings.onboardingWizardEnabled ?? false,
          academicFastTrack: settings.academicFastTrackEnabled ?? false,
          activityPubFederation: settings.federationMode !== "disabled",
          cloudSolvers: !isDown && !isReadOnly && Boolean(featureFlagService?.isEnabled("cae_cloud_solver")),
          offlineSandbox: true,
          airgapEnforced,
          billing: tier === "flagship",
          caeCompute: Boolean(featureFlagService?.isEnabled("cae_cloud_solver")),
          cosimMqtt: featureFlagService ? featureFlagService.isEnabled("cosim_mqtt") : false,
          timescaleHistorian: featureFlagService ? featureFlagService.isEnabled("timescaledb_historian") : false,
          botAccounts: !airgapEnforced,
        };

        send(200, {
          tier,
          edition,
          airgapEnforced,
          capabilities,
        });
      } catch (err: unknown) {
        logger.error("[AdminInstance] GET /instance/capabilities error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to load instance capabilities") });
      }
    },
  );

  /**
   * GET /api/v1/setup/status
   * Public endpoint returning first-boot install wizard status and deployment tier presets
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/setup/status",
      summary: "Get first-run setup wizard status and tier presets",
      tags: ["setup"],
      middleware: [optionalAuth],
      responses: {
        200: {
          description: "Instance setup status and deployment tier presets",
          schema: {
            type: "object",
            properties: SETUP_STATUS_PROPERTIES,
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const status = database.getSetupStatus();
        const isAdmin = isFullAdminRequest(req);
        const edition = isPublicDbModeEnabled() ? "fe" : isEnterpriseEditionActive() ? "ee" : "ce";
        const airgapEnforced =
          process.env["AIRGAP_ENFORCED"] === "true" || process.env["ENTERPRISE_APPLIANCE"] === "true";

        if (isAdmin) {
          send(200, {
            ...status,
            edition,
            airgapEnforced,
            presets: SETUP_TIER_PRESETS,
          });
          return;
        }

        const sanitizedChecks = status.preflight.checks
          .filter((c) => !(status.setupCompleted && c.id === "jwt_secret"))
          .map(({ id, label, status: checkStatus }) => ({
            id,
            label,
            status: checkStatus,
          }));
        const sanitizedSettings = status.setupCompleted
          ? {
              instanceName: status.settings.instanceName,
              instanceDescription: status.settings.instanceDescription,
              registrationMode: status.settings.registrationMode,
              federationMode: status.settings.federationMode,
              ingressMode: status.settings.ingressMode,
            }
          : {
              instanceName: status.settings.instanceName,
              instanceDescription: status.settings.instanceDescription,
              registrationMode: status.settings.registrationMode,
              federationMode: status.settings.federationMode,
              ingressMode: status.settings.ingressMode,
            };

        send(200, {
          needsSetup: status.needsSetup,
          hasAdmin: status.hasAdmin,
          setupCompleted: status.setupCompleted,
          reopened: status.reopened,
          ...(status.setupCompleted ? {} : { userCount: status.userCount }),
          settings: sanitizedSettings,
          preflight: {
            allPassed: status.preflight.allPassed,
            warningCount: status.preflight.warningCount,
            checks: sanitizedChecks,
          },
          edition,
          airgapEnforced,
          presets: SETUP_TIER_PRESETS,
        });
      } catch (err: unknown) {
        logger.error("[AdminInstance] GET /setup/status error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch setup status") });
      }
    },
  );

  /**
   * POST /api/v1/setup/reset
   * Re-opens the First-Run Install Wizard for developer testing or administrator re-configuration.
   * Permitted in non-production environments or when authenticated as an administrator.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/setup/reset",
      summary: "Re-open the first-run setup wizard",
      tags: ["setup"],
      middleware: [optionalAuth],
      responses: {
        200: {
          description: "Setup wizard re-opened",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              ...SETUP_STATUS_PROPERTIES,
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        if (isPublicDbModeEnabled()) {
          res.status(403).json({
            error: "First-run password setup wizard is disabled in Flagship Edition (MSX_EDITION=fe).",
          });
          return;
        }
        // Reject authenticated non-admin or scoped PAT/bot callers lacking full 'admin' / '*' scope
        if (req.user && !isFullAdminRequest(req)) {
          res.status(403).json({
            error: "Insufficient privileges: full administrator permissions are required to re-open setup.",
          });
          return;
        }
        const callerIsAdmin = isFullAdminRequest(req);
        const envPreset = resolveTierPreset(
          process.env["MODELSCRIPT_TIER"] || process.env["DEPLOYMENT_PRESET"] || process.env["MSX_SETUP_PRESET"],
        );
        const isProductionOrPreset =
          process.env["NODE_ENV"] === "production" || (Boolean(envPreset) && process.env["DEV_AUTO_AUTH"] !== "true");
        const isTestEnv = process.env["NODE_ENV"] === "test" && !isProductionOrPreset;
        const isExplicitLocalDev =
          process.env["NODE_ENV"] === "development" &&
          process.env["ALLOW_DEV_SEEDING"] === "true" &&
          !isProductionOrPreset;

        if (!callerIsAdmin && (isProductionOrPreset || (!isTestEnv && !isExplicitLocalDev))) {
          res.status(403).json({
            error: "Only an administrator or development mode session can re-open the setup wizard.",
          });
          return;
        }

        const finishReset = () => {
          database.resetSetupWizard(req.user?.id ?? null);
          database.logAudit({
            actorId: req.user?.id ?? null,
            action: "instance.setup_reopened",
            resourceType: "instance_settings",
            resourceId: "setup",
            ipAddress: getClientIp(req),
            details: { reopenedBy: req.user?.username || "dev-toolbar" },
          });

          const status = database.getSetupStatus();
          send(200, {
            success: true,
            ...status,
            edition: isEnterpriseEditionActive() ? "ee" : "ce",
            airgapEnforced: process.env["AIRGAP_ENFORCED"] === "true" || process.env["ENTERPRISE_APPLIANCE"] === "true",
            presets: SETUP_TIER_PRESETS,
          });
        };

        if (callerIsAdmin) {
          verifyAdminSudo(req, res, finishReset);
          return;
        }
        finishReset();
      } catch (err: unknown) {
        logger.error("[AdminInstance] POST /setup/reset error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to reset setup wizard") });
      }
    },
  );

  /**
   * POST /api/v1/setup/complete
   * Self-locking First-Run Install Wizard endpoint.
   * Once an admin user exists and setup is marked completed, this endpoint permanently rejects requests with 403 Forbidden.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/setup/complete",
      summary: "Complete first-run instance setup and lock the setup wizard",
      tags: ["setup"],
      middleware: [authRateLimiter, optionalAuth, express.json()],
      body: {
        type: "object",
        properties: {
          setupToken: { type: "string" },
          profileTier: { type: "string" },
          admin: {
            type: "object",
            properties: {
              username: { type: "string", required: true },
              email: { type: "string", required: true },
              password: { type: "string", required: true },
              displayName: { type: "string" },
            },
          },
          settings: { type: "object", properties: {}, additionalProperties: true },
          ingressMode: { type: "string", enum: ["direct", "cloudflare"] as const },
          tunnelToken: { type: "string" },
          cloudflareTunnelConfigured: { type: "boolean" },
          initialInvitesCount: { type: "number" },
          initialInviteMaxUses: { type: "number" },
          initialInviteCredits: { type: "number" },
          initialInviteRole: { type: "string", enum: ["user", "moderator", "auditor"] as const },
          createInitialBackup: { type: "boolean" },
          migrationBundle: { type: "object", nullable: true, properties: {}, additionalProperties: true },
        },
      } as const,
      responses: {
        201: {
          description: "Instance setup completed",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              setupCompleted: { type: "boolean", required: true },
              token: { type: "string", required: true },
              user: {
                type: "object",
                required: true,
                properties: {
                  id: { type: "number", required: true },
                  username: { type: "string", required: true },
                  email: { type: "string", required: true },
                  display_name: { type: "string", required: true, nullable: true },
                  account_type: { type: "string", required: true },
                  status: { type: "string", required: true },
                  credit_balance: { type: "number", required: true },
                  onboarding_completed: { type: "boolean", required: true },
                },
              },
              settings: { type: "object", required: true, properties: {}, additionalProperties: true },
              invites: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    code: { type: "string", required: true },
                    createdBy: { type: "number", required: true, nullable: true },
                    maxUses: { type: "number", required: true },
                    usedCount: { type: "number", required: true },
                    usesCount: { type: "number", required: true },
                    initialCredits: { type: "number", required: true },
                    assignedRole: { type: "string", required: true },
                    note: { type: "string", required: true, nullable: true },
                    expiresAt: { type: "string", required: true, nullable: true },
                    revoked: { type: "boolean", required: true },
                    createdAt: { type: "string", required: true },
                  },
                },
              },
              backupSnapshot: {
                type: "object",
                nullable: true,
                required: true,
                properties: {
                  fileName: { type: "string", required: true },
                  sizeBytes: { type: "number", required: true },
                  createdAt: { type: "string", required: true },
                  sha256: { type: "string", required: true },
                },
              },
              importedBundle: {
                type: "object",
                nullable: true,
                required: true,
                properties: {
                  success: { type: "boolean", required: true },
                  settingsUpdated: { type: "boolean", required: true },
                  importedDomains: { type: "number", required: true },
                  importedFlags: { type: "number", required: true },
                  importedQuarantines: { type: "number", required: true },
                },
              },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      try {
        if (isPublicDbModeEnabled()) {
          res.status(403).json({
            error: "First-run password setup wizard is disabled in Flagship Edition (MSX_EDITION=fe).",
          });
          return;
        }
        const status = database.getSetupStatus();
        if (req.user && !isFullAdminRequest(req)) {
          res.status(403).json({
            error: "Insufficient privileges: full administrator permissions are required to complete setup.",
          });
          return;
        }
        const callerIsAdmin = isFullAdminRequest(req);
        if (callerIsAdmin) {
          let sudoPassed = false;
          verifyAdminSudo(req, res, () => {
            sudoPassed = true;
          });
          if (!sudoPassed) return;
        }
        const envPreset = resolveTierPreset(
          process.env["MODELSCRIPT_TIER"] || process.env["DEPLOYMENT_PRESET"] || process.env["MSX_SETUP_PRESET"],
        );
        const isProductionOrPreset =
          process.env["NODE_ENV"] === "production" || (Boolean(envPreset) && process.env["DEV_AUTO_AUTH"] !== "true");
        const isTestEnv = process.env["NODE_ENV"] === "test" && !isProductionOrPreset;

        // Lock out unauthenticated callers if an admin already exists, or anyone if setup was already completed
        if (status.setupCompleted && (!callerIsAdmin || database.isSetupCompleted())) {
          res.status(403).json({
            error: "Instance setup has already been completed and is permanently locked.",
          });
          return;
        }

        if ((status.hasAdmin || (!isTestEnv && database.hasAdminUser())) && !callerIsAdmin) {
          res.status(403).json({
            error:
              "An administrator account already exists on this instance. Sign in as administrator to complete setup.",
          });
          return;
        }

        const {
          setupToken: bodySetupToken,
          profileTier,
          admin,
          settings: rawSettings,
          ingressMode: topLevelIngressMode,
          tunnelToken: topLevelTunnelToken,
          initialInvitesCount,
          initialInviteMaxUses,
          initialInviteCredits,
          initialInviteRole,
          createInitialBackup,
          migrationBundle,
        } = body ?? {};

        if (!callerIsAdmin) {
          const envSetupToken = (process.env["MSX_SETUP_TOKEN"] || "").trim();
          const oneTimeToken = generatedSetupTokens.get(database) || "";
          const requiredSetupToken = envSetupToken || oneTimeToken;
          if (requiredSetupToken) {
            const rawProvided =
              (req.headers["x-setup-token"] as string | undefined) ||
              (req.headers["x-msx-setup-token"] as string | undefined) ||
              (typeof bodySetupToken === "string" ? bodySetupToken : "");
            const providedSetupToken = rawProvided.trim();
            if (!providedSetupToken || !timingSafeTokenEqual(requiredSetupToken, providedSetupToken)) {
              res.status(403).json({
                error: "Invalid or missing setup token",
                code: "SETUP_TOKEN_INVALID",
              });
              return;
            }
          }
        }

        const willCreateOrUpdateAdmin = !status.hasAdmin && (!callerIsAdmin || Boolean(admin?.username));
        let validatedAdminInput:
          { username: string; email: string; passwordHash: string; displayName?: string | undefined } | undefined;

        if (willCreateOrUpdateAdmin) {
          const username = String(admin?.username ?? "").trim();
          const email = String(admin?.email ?? "")
            .trim()
            .toLowerCase();
          const password = String(admin?.password ?? "");
          const displayName = admin?.displayName ? String(admin.displayName).trim() : undefined;

          if (!username || !/^[a-zA-Z0-9_-]{2,32}$/.test(username)) {
            res.status(400).json({
              error:
                "Founding administrator username must be 2–32 characters (letters, numbers, underscores, or hyphens).",
            });
            return;
          }
          if (!email || !email.includes("@")) {
            res.status(400).json({
              error: "A valid founding administrator email address is required.",
            });
            return;
          }
          if (!password || password.length < 8) {
            res.status(400).json({
              error: "Founding administrator password must be at least 8 characters.",
            });
            return;
          }
          if (Buffer.byteLength(password, "utf8") > 72) {
            res.status(400).json({
              error: "Founding administrator password must not exceed 72 bytes.",
            });
            return;
          }

          // Compute expensive bcrypt hash before acquiring SQLite write lock
          const passwordHash = await bcrypt.hash(password, 10);
          validatedAdminInput = { username, email, passwordHash, displayName };
        }

        const clientIp = getClientIp(req);

        const setupResult = await withSetupMutex(database, async () => {
          const txResult = database.db
            .transaction(() => {
              // Re-check setup state atomically inside BEGIN IMMEDIATE transaction
              const txStatus = database.getSetupStatus();
              if (txStatus.setupCompleted && (!callerIsAdmin || database.isSetupCompleted())) {
                throw new SetupHttpError(403, "Instance setup has already been completed and is permanently locked.");
              }
              if ((txStatus.hasAdmin || (!isTestEnv && database.hasAdminUser())) && !callerIsAdmin) {
                throw new SetupHttpError(
                  403,
                  "An administrator account already exists on this instance. Sign in as administrator to complete setup.",
                );
              }

              let adminUserId: number;
              let adminUserRecord: {
                id: number;
                username: string;
                email: string;
                account_type?: string | undefined;
                display_name?: string | null | undefined;
              };
              let updatedExistingAdminAudit: { userId: number; username: string; previousRole: string } | null = null;

              if (!txStatus.hasAdmin && (!callerIsAdmin || admin?.username)) {
                if (!validatedAdminInput) {
                  throw new SetupHttpError(400, "Founding administrator details are required.");
                }
                const { username, email, passwordHash, displayName } = validatedAdminInput;
                const existingUser = database.getUserByUsername(username) || database.getUserByEmail(email);

                if (existingUser) {
                  if (!callerIsAdmin && !isTestEnv) {
                    throw new SetupHttpError(
                      409,
                      "An account with this username or email already exists. Sign in as administrator to reconfigure.",
                    );
                  }
                  if (isAccountBlocked(existingUser.status)) {
                    throw new SetupHttpError(403, "Target administrator account is blocked.");
                  }
                  if (callerIsAdmin && req.user?.id && existingUser.id !== req.user.id && database.hasAdminUser()) {
                    throw new SetupHttpError(403, "Cannot overwrite another user's credentials via setup/complete.");
                  }
                  const previousRole = existingUser.account_type || "user";
                  database.setUserAccountType(existingUser.id, "admin");
                  database.updatePassword(existingUser.id, passwordHash);
                  if (displayName) {
                    database.updateProfile(existingUser.id, { display_name: displayName });
                  }
                  updatedExistingAdminAudit = {
                    userId: existingUser.id,
                    username: existingUser.username,
                    previousRole,
                  };
                  adminUserId = existingUser.id;
                  adminUserRecord = {
                    id: existingUser.id,
                    username: existingUser.username,
                    email: existingUser.email,
                    account_type: "admin",
                    display_name: displayName ?? existingUser.display_name ?? null,
                  };
                } else {
                  const created = database.createUser(username, email, passwordHash, {
                    accountType: "admin",
                    emailVerified: true,
                    initialCredits: 1000.0,
                    status: "active",
                    termsAcceptedAt: new Date().toISOString(),
                    registrationIp: clientIp,
                  });
                  if (displayName) {
                    database.updateProfile(created.id, { display_name: displayName });
                  }
                  adminUserId = created.id;
                  adminUserRecord = {
                    id: created.id,
                    username: created.username,
                    email: created.email,
                    account_type: "admin",
                    display_name: displayName ?? null,
                  };
                }

                // Provision instance Ed25519 keys & founding admin RSA federation keys immediately
                database.getInstanceKeys();
                database.ensureUserRSAKeys(adminUserId);
              } else {
                adminUserId = req.user!.id;
                const existingAdmin = database.getUserById(adminUserId);
                adminUserRecord = {
                  id: adminUserId,
                  username: existingAdmin?.username || req.user!.username,
                  email: existingAdmin?.email || req.user!.email,
                  account_type: "admin",
                  display_name: existingAdmin?.display_name ?? null,
                };
              }

              // Apply tier preset + explicit settings overrides
              const preset = resolveTierPreset(profileTier);

              const mergedSettingsPatch: Record<string, unknown> = {};
              if (preset) {
                mergedSettingsPatch["registrationMode"] = preset.registrationMode;
                mergedSettingsPatch["federationMode"] = preset.federationMode;
                mergedSettingsPatch["autoQuarantineReportThreshold"] = preset.autoQuarantineReportThreshold;
                mergedSettingsPatch["backupRetentionCount"] = preset.backupRetentionCount;
                mergedSettingsPatch["instanceName"] = preset.defaultInstanceName;
                mergedSettingsPatch["instanceBadge"] = preset.defaultInstanceBadge;
                mergedSettingsPatch["docsBaseUrl"] = preset.defaultDocsBaseUrl;
                mergedSettingsPatch["showPoweredBy"] = preset.defaultShowPoweredBy;
                if ("waitlistEnabled" in preset) mergedSettingsPatch["waitlistEnabled"] = preset.waitlistEnabled;
                if ("userInvitesEnabled" in preset)
                  mergedSettingsPatch["userInvitesEnabled"] = preset.userInvitesEnabled;
                if ("onboardingWizardEnabled" in preset)
                  mergedSettingsPatch["onboardingWizardEnabled"] = preset.onboardingWizardEnabled;
                if ("academicFastTrackEnabled" in preset)
                  mergedSettingsPatch["academicFastTrackEnabled"] = preset.academicFastTrackEnabled;
                if ("requireAdmin2FA" in preset && preset.requireAdmin2FA !== undefined)
                  mergedSettingsPatch["requireAdmin2FA"] = preset.requireAdmin2FA;
              }
              if (rawSettings && typeof rawSettings === "object") {
                for (const [k, v] of Object.entries(rawSettings)) {
                  if (v !== undefined) {
                    mergedSettingsPatch[k] = v;
                  }
                }
              }
              if (topLevelIngressMode !== undefined) {
                mergedSettingsPatch["ingressMode"] = topLevelIngressMode;
              }
              if (topLevelTunnelToken !== undefined) {
                mergedSettingsPatch["tunnelToken"] = topLevelTunnelToken;
              }
              if (!mergedSettingsPatch["contactEmail"] && adminUserRecord.email) {
                mergedSettingsPatch["contactEmail"] = adminUserRecord.email;
              }
              if (
                mergedSettingsPatch["registrationMode"] === "domain_allowlist" &&
                mergedSettingsPatch["allowedEmailDomains"] === undefined &&
                adminUserRecord.email
              ) {
                const emailDomain = adminUserRecord.email.split("@")[1]?.trim().toLowerCase();
                if (emailDomain && emailDomain !== "modelscript.org" && emailDomain !== "example.com") {
                  mergedSettingsPatch["allowedEmailDomains"] = [emailDomain];
                }
              }

              let updatedSettings = database.updateInstanceSettings(mergedSettingsPatch, adminUserId);

              // Optional migration bundle import during first-boot wizard
              let importedBundleResult: ReturnType<LibraryDatabase["importInstanceBundle"]> | null = null;
              if (migrationBundle && typeof migrationBundle === "object") {
                importedBundleResult = database.importInstanceBundle(
                  migrationBundle as Parameters<LibraryDatabase["importInstanceBundle"]>[0],
                  adminUserId,
                );
                updatedSettings = database.getInstanceSettings();
              }

              // Optional starter invite code generation
              const inviteCount = Math.min(25, Math.max(0, Number(initialInvitesCount) || 0));
              const generatedInvites: ReturnType<LibraryDatabase["createInstanceInvite"]>[] = [];
              for (let i = 0; i < inviteCount; i++) {
                generatedInvites.push(
                  database.createInstanceInvite({
                    createdBy: adminUserId,
                    maxUses: Number(initialInviteMaxUses) || 5,
                    initialCredits: initialInviteCredits !== undefined ? Number(initialInviteCredits) : 100,
                    assignedRole: typeof initialInviteRole === "string" ? initialInviteRole : "user",
                    note: "Starter invite generated by First-Run Setup Wizard",
                    expiresInDays: 30,
                  }),
                );
              }

              // Mark setup completed so the wizard self-locks permanently
              database.markSetupCompleted(adminUserId);
              if (updatedSettings.federationMode === "open") {
                database.setFeatureFlag("activitypub_federation", true, "admin,beta_tester,user,guest", 100);
              } else if (updatedSettings.federationMode === "disabled") {
                database.setFeatureFlag("activitypub_federation", false, "admin", 100);
              }
              try {
                database.completeUserOnboarding(adminUserId, "physical_systems");
              } catch {
                // Ignore if onboarding columns are not yet present
              }

              return {
                adminUserId,
                adminUserRecord,
                updatedSettings,
                importedBundleResult,
                generatedInvites,
                updatedExistingAdminAudit,
              };
            })
            .immediate();

          // Invalidate one-time setup token once setup transaction commits
          generatedSetupTokens.delete(database);

          if (txResult.updatedExistingAdminAudit) {
            database.logAudit({
              actorId: req.user?.id ?? txResult.updatedExistingAdminAudit.userId,
              action: "setup_admin_updated",
              resourceType: "user",
              resourceId: String(txResult.updatedExistingAdminAudit.userId),
              ipAddress: clientIp,
              details: {
                username: txResult.updatedExistingAdminAudit.username,
                previousRole: txResult.updatedExistingAdminAudit.previousRole,
                newRole: "admin",
                passwordReset: true,
              },
            });
          }

          // Optional initial baseline hot backup (VACUUM INTO cannot run inside a transaction)
          let backupSnapshot: ReturnType<LibraryDatabase["createHotBackup"]> | null = null;
          if (createInitialBackup !== false) {
            backupSnapshot = database.createHotBackup("first-boot-baseline");
          }

          database.logAudit({
            actorId: txResult.adminUserId,
            action: "instance.setup_completed",
            resourceType: "instance_settings",
            resourceId: "setup",
            ipAddress: clientIp,
            details: {
              profileTier: profileTier || "custom",
              adminUsername: txResult.adminUserRecord.username,
              registrationMode: txResult.updatedSettings.registrationMode,
              federationMode: txResult.updatedSettings.federationMode,
              ingressMode: txResult.updatedSettings.ingressMode,
              cloudflareTunnelConfigured: txResult.updatedSettings.cloudflareTunnelConfigured,
              generatedInvites: txResult.generatedInvites.length,
              backupCreated: Boolean(backupSnapshot),
              migrationBundleImported: Boolean(txResult.importedBundleResult),
            },
          });

          const fullAdmin = database.getUserById(txResult.adminUserId);

          return {
            ...txResult,
            backupSnapshot,
            fullAdmin,
          };
        });

        const token = await signSessionJwtAsync({
          id: setupResult.adminUserId,
          username: setupResult.adminUserRecord.username,
          email: setupResult.adminUserRecord.email,
          tokenVersion: setupResult.fullAdmin?.token_version ?? 1,
        });

        setSessionCookie(res, token);

        send(201, {
          success: true,
          setupCompleted: true,
          token,
          user: {
            id: setupResult.adminUserRecord.id,
            username: setupResult.adminUserRecord.username,
            email: setupResult.adminUserRecord.email,
            display_name: setupResult.adminUserRecord.display_name ?? null,
            account_type: "admin",
            status: "active",
            credit_balance: setupResult.fullAdmin?.credit_balance ?? 1000,
            onboarding_completed: true,
          },
          settings: setupResult.updatedSettings,
          invites: setupResult.generatedInvites,
          backupSnapshot: setupResult.backupSnapshot
            ? {
                fileName: setupResult.backupSnapshot.fileName,
                sizeBytes: setupResult.backupSnapshot.sizeBytes,
                createdAt: setupResult.backupSnapshot.createdAt,
                sha256: setupResult.backupSnapshot.sha256,
              }
            : null,
          importedBundle: setupResult.importedBundleResult,
        });
      } catch (err: unknown) {
        if (err instanceof SetupHttpError) {
          res.status(err.status).json({
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
          });
          return;
        }
        logger.error("[AdminInstance] POST /setup/complete error", { error: err });
        res.status(500).json({
          error: publicErrorMessage(err, "Failed to complete instance setup"),
        });
      }
    },
  );

  /**
   * GET /api/v1/admin/overview
   * Returns pending counts for moderation, DMCA, federation delivery queue, and user governance
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/overview",
      summary: "Get pending administrative badge counts",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [staffAuth],
      responses: {
        200: {
          description: "Pending admin overview counts",
          schema: {
            type: "object",
            properties: {
              pendingReports: { type: "number", required: true },
              pendingDmca: { type: "number", required: true },
              failedDeliveries: { type: "number", required: true },
              suspendedDomains: { type: "number", required: true },
              restrictedUsers: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const counts = database.getAdminPendingCounts();
        send(200, counts);
      } catch (err: unknown) {
        logger.error("[AdminInstance] GET /admin/overview error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch admin overview") });
      }
    },
  );

  /**
   * GET /api/v1/admin/stats
   * Enterprise governance summary endpoint (gated by airgap_compliance in EE, 501 in CE)
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/stats",
      summary: "Get administrative governance summary and diagnostics",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [staffAuth],
      responses: {
        200: {
          description: "Governance counts and system diagnostics",
          schema: {
            type: "object",
            properties: {
              edition: { type: "string", enum: ["ce", "ee", "fe"] as const, required: true },
              counts: {
                type: "object",
                required: true,
                properties: {
                  pendingReports: { type: "number", required: true },
                  pendingDmca: { type: "number", required: true },
                  failedDeliveries: { type: "number", required: true },
                  suspendedDomains: { type: "number", required: true },
                  restrictedUsers: { type: "number", required: true },
                },
              },
              diagnostics: { type: "object", required: true, properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const counts = database.getAdminPendingCounts();
        const diagnostics = database.getSystemDiagnostics();
        send(200, {
          edition: isPublicDbModeEnabled() ? "fe" : isEnterpriseEditionActive() ? "ee" : "ce",
          counts,
          diagnostics,
        });
      } catch (err: unknown) {
        logger.error("[AdminInstance] GET /admin/stats error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch enterprise admin stats") });
      }
    },
  );

  // ── Structured Instance Rules ──

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/rules",
      summary: "List structured instance rules for staff",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [staffAuth],
      responses: {
        200: {
          description: "Instance rules list",
          schema: {
            type: "object",
            properties: {
              rules: { type: "array", required: true, items: INSTANCE_RULE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ send }) => {
      send(200, { rules: database.listInstanceRules() });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/rules",
      summary: "Create a structured instance rule",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          text: { type: "string", required: true },
          hint: { type: "string", nullable: true },
          position: { type: "number" },
          priority: { type: "number" },
        },
      } as const,
      responses: {
        201: {
          description: "Created instance rule",
          schema: {
            type: "object",
            properties: {
              rule: { ...INSTANCE_RULE_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const text = String(body?.text || "").trim();
        const hint = typeof body?.hint === "string" ? body.hint.trim() : null;
        const rawPos = body?.position !== undefined ? body.position : body?.priority;
        const position = rawPos !== undefined ? Number(rawPos) : undefined;
        if (!text || text.length > 1000) {
          res.status(400).json({ error: "Rule text is required and must be at most 1000 characters" });
          return;
        }
        if (hint && hint.length > 2000) {
          res.status(400).json({ error: "Rule hint must be at most 2000 characters" });
          return;
        }
        if (position !== undefined && !Number.isFinite(position)) {
          res.status(400).json({ error: "Invalid rule position/priority" });
          return;
        }
        const rule = database.createInstanceRule(text, hint, position);
        database.logAudit({
          actorId: req.user?.id || null,
          action: "instance_rule_created",
          resourceType: "instance_rule",
          resourceId: String(rule.id),
          ipAddress: getClientIp(req),
          details: { text, hint },
        });
        send(201, { rule });
      } catch (err: unknown) {
        logger.error("[AdminInstance] POST /admin/rules error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to create instance rule") });
      }
    },
  );

  registerTypedRoute(
    router,
    {
      method: "put",
      mountPath: "/api/v1",
      path: "/admin/rules/:id",
      summary: "Update an instance rule",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          text: { type: "string" },
          hint: { type: "string", nullable: true },
          position: { type: "number" },
          priority: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Updated instance rule",
          schema: {
            type: "object",
            properties: {
              rule: { ...INSTANCE_RULE_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      try {
        const ruleId = parsePositiveIntId(params.id);
        if (!ruleId) {
          res.status(400).json({ error: "Invalid rule ID" });
          return;
        }
        const text = typeof body?.text === "string" ? body.text.trim() : undefined;
        if (text !== undefined && (!text || text.length > 1000)) {
          res.status(400).json({ error: "Rule text must be 1–1000 characters" });
          return;
        }
        if (typeof body?.hint === "string" && body.hint.length > 2000) {
          res.status(400).json({ error: "Rule hint must be at most 2000 characters" });
          return;
        }
        const rawPriority = body?.priority !== undefined ? body.priority : body?.position;
        const priority = rawPriority !== undefined ? Number(rawPriority) : undefined;
        if (priority !== undefined && !Number.isFinite(priority)) {
          res.status(400).json({ error: "Invalid rule priority/position" });
          return;
        }
        const rule = database.updateInstanceRule(ruleId, {
          text,
          hint: body?.hint !== undefined ? body.hint : undefined,
          priority,
        });
        if (!rule) {
          res.status(404).json({ error: "Rule not found" });
          return;
        }
        database.logAudit({
          actorId: req.user?.id || null,
          action: "instance_rule_updated",
          resourceType: "instance_rule",
          resourceId: String(ruleId),
          ipAddress: getClientIp(req),
          details: { text: rule.text, hint: rule.hint, priority: rule.priority },
        });
        send(200, { rule });
      } catch (err: unknown) {
        logger.error("[AdminInstance] PUT /admin/rules/:id error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to update instance rule") });
      }
    },
  );

  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/admin/rules/:id",
      summary: "Delete an instance rule",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Instance rule deleted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      try {
        const ruleId = parsePositiveIntId(params.id);
        if (!ruleId) {
          res.status(400).json({ error: "Invalid rule ID" });
          return;
        }
        const deleted = database.deleteInstanceRule(ruleId);
        if (!deleted) {
          res.status(404).json({ error: "Rule not found" });
          return;
        }
        database.logAudit({
          actorId: req.user?.id || null,
          action: "instance_rule_deleted",
          resourceType: "instance_rule",
          resourceId: String(ruleId),
          ipAddress: getClientIp(req),
        });
        send(200, { success: true });
      } catch (err: unknown) {
        logger.error("[AdminInstance] DELETE /admin/rules/:id error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to delete instance rule") });
      }
    },
  );

  return router;
}
