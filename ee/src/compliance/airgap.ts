// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import express, { type NextFunction, type Request, type Response, type Router } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createEnterpriseRateLimiter, requireAdminOrAuditor, requireEnterpriseFeature } from "../license/middleware.js";
import { resolveActiveEnterpriseLicense, type LicenseVerificationResult } from "../license/verifier.js";

export interface EnterpriseComplianceContext {
  isFeatureFlagEnabled(flagKey: string): boolean;
  hasAdminUser(): boolean;
  isDatabaseOpen(): boolean;
  isGeoIpReady(): boolean;
  isGeoIpFallbackActive?(): boolean;
  getMailerDriver(): string;
  sanctionedCountriesCount: number;
  sanctionedRegionsCount: number;
}

/**
 * Middleware that injects strict Air-Gap Content-Security-Policy (CSP),
 * `X-Airgap-Enforced`, and `X-CEII-Compliance: FERC-18-CFR-388.113` headers
 * when running in Enterprise Appliance / Air-Gap mode.
 */
export function createAirgapSecurityHeadersMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const isAirgap = process.env["AIRGAP_ENFORCED"] === "true" || process.env["ENTERPRISE_APPLIANCE"] === "true";
    if (!isAirgap) {
      next();
      return;
    }

    const isEmbedRoute =
      req.path === "/embed" ||
      req.path.startsWith("/embed/") ||
      req.path === "/static/embed.js" ||
      req.path === "/api/v1/oembed";
    const embedFrameAncestors = process.env["EMBED_FRAME_ANCESTORS"] || "*";
    const frameAncestorsDirective = isEmbedRoute
      ? `frame-ancestors ${embedFrameAncestors};`
      : "frame-ancestors 'self';";

    res.header(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; ${frameAncestorsDirective}`,
    );
    res.header("X-Airgap-Enforced", "true");
    res.header("X-CEII-Compliance", "FERC-18-CFR-388.113");
    res.header("X-Permitted-Cross-Domain-Policies", "none");
    res.header("Cross-Origin-Opener-Policy", "same-origin");
    if (!isEmbedRoute) {
      res.header("Cross-Origin-Resource-Policy", "same-origin");
    }
    next();
  };
}

export interface AirgapBundleFileMismatch {
  path: string;
  expectedSha256: string;
  actualSha256: string;
}

export interface AirgapBundleVerificationResult {
  configured: boolean;
  bundleDir: string | null;
  manifestPath: string | null;
  status: "pass" | "fail" | "skipped";
  totalEntries: number;
  verifiedCount: number;
  missingFiles: string[];
  tamperedFiles: string[];
  mismatches: AirgapBundleFileMismatch[];
  error: string | null;
}

export interface AirgapPostureChecks {
  airgapEnforced: { ok: boolean; airgapEnforcedEnv: boolean; enterpriseAppliance: boolean };
  telemetryDisabled: { ok: boolean; telemetryEnabled: boolean };
  externalCdnDisabled: { ok: boolean; externalCdnUrlConfigured: boolean };
  federationDisabled: { ok: boolean; federationActive: boolean };
  bundleIntegrity: { ok: boolean; status: "pass" | "fail" | "skipped" };
  licenseStatus: { ok: boolean; mode: LicenseVerificationResult["mode"]; reason: string | null };
}

export interface AirgapSelfTestReport {
  edition: "ee";
  ok: boolean;
  status: "pass" | "warn" | "fail";
  checks: AirgapPostureChecks;
  bundleVerification: AirgapBundleVerificationResult;
  licenseMode: LicenseVerificationResult["mode"];
  timestamp: string;
}

export interface VerifyAirgapRuntimePostureOptions {
  bundleDir?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  isFederationEnabled?: boolean | undefined;
}

interface NormalizedManifestEntry {
  path: string;
  sha256: string;
}

function parseBundleManifestEntries(raw: unknown): NormalizedManifestEntry[] | null {
  let rawItems: unknown[] | null = null;
  if (Array.isArray(raw)) {
    rawItems = raw;
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj["entries"])) {
      rawItems = obj["entries"];
    } else if (Array.isArray(obj["files"])) {
      rawItems = obj["files"];
    } else if (Array.isArray(obj["artifacts"])) {
      rawItems = obj["artifacts"];
    } else if (obj["files"] && typeof obj["files"] === "object") {
      const fileMap = obj["files"] as Record<string, unknown>;
      const entries: NormalizedManifestEntry[] = [];
      for (const [filePath, meta] of Object.entries(fileMap)) {
        if (typeof meta === "string") {
          entries.push({ path: filePath, sha256: meta });
        } else if (meta && typeof meta === "object") {
          const sha = (meta as Record<string, unknown>)["sha256"];
          if (typeof sha === "string") {
            entries.push({ path: filePath, sha256: sha });
          } else {
            return null;
          }
        } else {
          return null;
        }
      }
      return entries;
    }
  }

  if (!rawItems) {
    return null;
  }

  const normalized: NormalizedManifestEntry[] = [];
  for (const item of rawItems) {
    if (!item || typeof item !== "object") {
      return null;
    }
    const rec = item as Record<string, unknown>;
    const filePath = rec["path"] ?? rec["file"] ?? rec["name"] ?? rec["relativePath"];
    const sha256 = rec["sha256"] ?? rec["digest"] ?? rec["hash"];
    if (typeof filePath !== "string" || !filePath.trim() || typeof sha256 !== "string" || !sha256.trim()) {
      return null;
    }
    normalized.push({ path: filePath.trim(), sha256: sha256.trim() });
  }
  return normalized;
}

function verifyOfflineBundleManifest(bundleDir: string): AirgapBundleVerificationResult {
  const resolvedDir = path.resolve(bundleDir);
  const manifestPath = path.join(resolvedDir, "bundle-manifest.json");
  const missingFiles: string[] = [];
  const tamperedFiles: string[] = [];
  const mismatches: AirgapBundleFileMismatch[] = [];

  if (!fs.existsSync(resolvedDir)) {
    return {
      configured: true,
      bundleDir: resolvedDir,
      manifestPath,
      status: "fail",
      totalEntries: 0,
      verifiedCount: 0,
      missingFiles,
      tamperedFiles,
      mismatches,
      error: `Offline bundle directory does not exist: ${resolvedDir}`,
    };
  }

  if (!fs.existsSync(manifestPath)) {
    return {
      configured: true,
      bundleDir: resolvedDir,
      manifestPath,
      status: "fail",
      totalEntries: 0,
      verifiedCount: 0,
      missingFiles,
      tamperedFiles,
      mismatches,
      error: `Offline bundle manifest not found: ${manifestPath}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch (err) {
    return {
      configured: true,
      bundleDir: resolvedDir,
      manifestPath,
      status: "fail",
      totalEntries: 0,
      verifiedCount: 0,
      missingFiles,
      tamperedFiles,
      mismatches,
      error: `Failed to parse bundle-manifest.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const entries = parseBundleManifestEntries(parsed);
  if (!entries) {
    return {
      configured: true,
      bundleDir: resolvedDir,
      manifestPath,
      status: "fail",
      totalEntries: 0,
      verifiedCount: 0,
      missingFiles,
      tamperedFiles,
      mismatches,
      error: "Invalid bundle-manifest.json schema: expected entries/files array with path and sha256.",
    };
  }

  let verifiedCount = 0;
  for (const entry of entries) {
    const expectedSha256 = entry.sha256.replace(/^sha256:/i, "").toLowerCase();
    const targetPath = path.resolve(resolvedDir, entry.path);
    const relPath = path.relative(resolvedDir, targetPath);

    if (!relPath || relPath.startsWith("..") || path.isAbsolute(relPath)) {
      tamperedFiles.push(entry.path);
      mismatches.push({
        path: entry.path,
        expectedSha256,
        actualSha256: "INVALID_PATH_TRAVERSAL",
      });
      continue;
    }

    let isRegularFile = false;
    try {
      isRegularFile = fs.statSync(targetPath).isFile();
    } catch {
      isRegularFile = false;
    }

    if (!isRegularFile) {
      missingFiles.push(entry.path);
      continue;
    }

    const actualSha256 = crypto.createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex").toLowerCase();
    if (actualSha256 !== expectedSha256) {
      tamperedFiles.push(entry.path);
      mismatches.push({
        path: entry.path,
        expectedSha256,
        actualSha256,
      });
      continue;
    }

    verifiedCount += 1;
  }

  const ok = missingFiles.length === 0 && tamperedFiles.length === 0;
  return {
    configured: true,
    bundleDir: resolvedDir,
    manifestPath,
    status: ok ? "pass" : "fail",
    totalEntries: entries.length,
    verifiedCount,
    missingFiles,
    tamperedFiles,
    mismatches,
    error: ok
      ? null
      : `Bundle integrity check failed (${missingFiles.length} missing, ${tamperedFiles.length} tampered).`,
  };
}

/**
 * Verifies the Enterprise Appliance air-gap runtime posture, telemetry/CDN/federation isolation,
 * offline bundle SHA-256 integrity, and active offline Ed25519 license status.
 */
export function verifyAirgapRuntimePosture(options?: VerifyAirgapRuntimePostureOptions): AirgapSelfTestReport {
  const env = options?.env ?? process.env;
  const airgapEnforcedEnv = env["AIRGAP_ENFORCED"] === "true";
  const enterpriseAppliance = env["ENTERPRISE_APPLIANCE"] === "true";
  const airgapOk = airgapEnforcedEnv || enterpriseAppliance;

  const telemetryEnabled = env["TELEMETRY_ENABLED"] === "true";
  const telemetryOk = !telemetryEnabled;

  const externalCdnUrlConfigured = Boolean(env["EXTERNAL_CDN_URL"]?.trim());
  const externalCdnOk = !externalCdnUrlConfigured;

  const federationEnvEnabled = env["FEDERATION_MODE"] === "enabled" || env["MSX_FEDERATION_MODE"] === "enabled";
  const federationActive = Boolean(options?.isFederationEnabled) || federationEnvEnabled;
  const federationOk = !federationActive;

  const bundleDir = options?.bundleDir?.trim() || env["MSX_AIRGAP_OFFLINE_BUNDLE_DIR"]?.trim() || "";
  const bundleVerification: AirgapBundleVerificationResult = bundleDir
    ? verifyOfflineBundleManifest(bundleDir)
    : {
        configured: false,
        bundleDir: null,
        manifestPath: null,
        status: "skipped",
        totalEntries: 0,
        verifiedCount: 0,
        missingFiles: [],
        tamperedFiles: [],
        mismatches: [],
        error: null,
      };
  const bundleOk = bundleVerification.status !== "fail";

  const licenseResult = resolveActiveEnterpriseLicense();
  const licenseOk = licenseResult.valid;

  const ok = airgapOk && telemetryOk && externalCdnOk && federationOk && bundleOk && licenseOk;
  const status: "pass" | "warn" | "fail" = !ok ? "fail" : bundleVerification.status === "skipped" ? "warn" : "pass";

  return {
    edition: "ee",
    ok,
    status,
    checks: {
      airgapEnforced: {
        ok: airgapOk,
        airgapEnforcedEnv,
        enterpriseAppliance,
      },
      telemetryDisabled: {
        ok: telemetryOk,
        telemetryEnabled,
      },
      externalCdnDisabled: {
        ok: externalCdnOk,
        externalCdnUrlConfigured,
      },
      federationDisabled: {
        ok: federationOk,
        federationActive,
      },
      bundleIntegrity: {
        ok: bundleOk,
        status: bundleVerification.status,
      },
      licenseStatus: {
        ok: licenseOk,
        mode: licenseResult.mode,
        reason: licenseResult.reason ?? null,
      },
    },
    bundleVerification,
    licenseMode: licenseResult.mode,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Creates the Enterprise Compliance router mounting:
 * - `GET /api/v1/compliance/airgap` (NERC CIP & FERC CEII air-gap verification probe)
 * - `GET /api/v1/compliance/airgap/self-test` (Runtime posture & offline bundle SHA-256 self-test)
 * - `GET /api/v1/compliance/readiness` (Enterprise security, export control, and audit readiness probe)
 */
export function createEnterpriseComplianceRouter(ctx: EnterpriseComplianceContext): Router {
  const router = express.Router();
  router.use(createEnterpriseRateLimiter());

  router.get(
    "/compliance/airgap",
    requireEnterpriseFeature("airgap_compliance"),
    requireAdminOrAuditor({ productionOnly: true, actionDescription: "view air-gap compliance status" }),
    (_req: Request, res: Response) => {
      const isAppliance = process.env["ENTERPRISE_APPLIANCE"] === "true";
      const isAirgap = process.env["AIRGAP_ENFORCED"] === "true" || isAppliance;
      const externalTelemetry = !isAirgap && process.env["TELEMETRY_ENABLED"] === "true";
      const externalAssets = !isAirgap && Boolean(process.env["EXTERNAL_CDN_URL"]);
      const federationActive = !isAirgap && ctx.isFeatureFlagEnabled("activitypub_federation");
      const licenseStatus = resolveActiveEnterpriseLicense();

      res.json({
        edition: "ee",
        status: isAirgap ? "enforced" : "configurable",
        ceiiCompliant: !externalTelemetry,
        nercCipCompliant: !externalTelemetry && !externalAssets,
        outboundTrafficBlocked: isAirgap,
        telemetryDisabled: !externalTelemetry,
        localAssetsOnly: !externalAssets,
        federationOutboundActive: federationActive,
        applianceMode: isAppliance,
        licenseMode: licenseStatus.mode,
        timestamp: new Date().toISOString(),
      });
    },
  );

  router.get(
    "/compliance/airgap/self-test",
    requireEnterpriseFeature("airgap_compliance"),
    requireAdminOrAuditor({
      productionOnly: true,
      actionDescription: "run air-gap runtime posture self-test",
      allowedCiScope: "airgap:verify",
    }),
    (_req: Request, res: Response) => {
      const report = verifyAirgapRuntimePosture({
        isFederationEnabled: ctx.isFeatureFlagEnabled("activitypub_federation"),
      });
      res.status(report.ok ? 200 : 503).json(report);
    },
  );

  router.get(
    "/compliance/readiness",
    requireEnterpriseFeature("airgap_compliance"),
    requireAdminOrAuditor({ productionOnly: true, actionDescription: "view compliance readiness posture" }),
    (_req: Request, res: Response) => {
      const isProd = process.env["NODE_ENV"] === "production";
      const isAirgap = process.env["AIRGAP_ENFORCED"] === "true" || process.env["ENTERPRISE_APPLIANCE"] === "true";
      const envJwt = process.env["JWT_SECRET"];
      const jwtOk = Boolean(envJwt && envJwt !== "modelscript-dev-secret");
      const turnstileOk = Boolean(process.env["TURNSTILE_SECRET_KEY"]) || isAirgap;
      const hasAdmin = ctx.hasAdminUser();
      const geoIpLoaded = ctx.isGeoIpReady();
      const fallbackPrefixesActive =
        typeof ctx.isGeoIpFallbackActive === "function"
          ? ctx.isGeoIpFallbackActive()
          : process.env["DISABLE_GEOIP_FALLBACK"] === "true" || process.env["GEOIP_FALLBACK_PREFIXES"] === "false"
            ? false
            : process.env["GEOIP_FALLBACK_PREFIXES"] === "true" ||
              !geoIpLoaded ||
              process.env["GEOIP_FALLBACK_PREFIXES"] === undefined;

      const isDegraded = isProd && (!jwtOk || !turnstileOk || !hasAdmin);

      res.status(isDegraded ? 503 : 200).json({
        timestamp: new Date().toISOString(),
        edition: "ee",
        status: isDegraded ? "degraded" : "ready",
        environment: process.env["NODE_ENV"] || "development",
        checks: {
          exportControls: {
            status: "enforced",
            sanctionedCountriesCount: ctx.sanctionedCountriesCount,
            sanctionedRegionsCount: ctx.sanctionedRegionsCount,
            policy: "Overcompliance (24 countries + 5 occupied Ukrainian regions)",
          },
          secrets: {
            jwtSecretConfigured: Boolean(envJwt),
            jwtSecretIsSecure: jwtOk,
            turnstileConfigured: turnstileOk,
          },
          services: {
            geolocation: {
              dbLoaded: geoIpLoaded,
              fallbackPrefixesActive,
            },
            mailer: {
              driver: ctx.getMailerDriver(),
            },
            database: {
              connected: ctx.isDatabaseOpen(),
              hasAdminUser: hasAdmin,
            },
          },
          regulations: {
            ofacEarItar: "active",
            gdprArticle17Erasure: "active",
            gdprArticle20Portability: "active",
            rfc9116SecurityTxt: "active",
            agplv3Section13: "active",
          },
        },
      });
    },
  );

  return router;
}
