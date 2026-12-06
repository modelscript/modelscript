// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CosimMqttClient, HistorianRecorder } from "@modelscript/exchange/cosim";
import { FmuStorage } from "@modelscript/exchange/fmu";
import express, { type Request } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

import { getStdlibsByPack, type StdlibPackId } from "@modelscript/exchange/catalog";
import { initializeArtifactSystem } from "./artifacts/index.js";
import { LibraryDatabase } from "./database.js";
import {
  createOptionalEnterpriseHeadersMiddleware,
  isEnterpriseEditionActive,
  mountEditionRoutes,
  type EnterprisePlugin,
} from "./ee-loader.js";
import { JobQueue, reconcilePendingJobs } from "./jobs.js";
import { isIpTrustedProxy, optionalAuth, setAuthDatabase } from "./middleware/auth-middleware.js";
import { responseCompressionMiddleware } from "./middleware/compression.js";
import { csrfProtectionMiddleware } from "./middleware/csrf.js";
import { requireFeatureFlag } from "./middleware/feature-flag-middleware.js";
import { defaultApiLimiter, simulateRateLimiter } from "./middleware/rate-limiter.js";
import { allMigrations } from "./migrations/index.js";
import { createApiRequestPolyglotContext } from "./polyglot-engine.js";
import { adminRouter } from "./routes/admin.js";
import { aiRouter } from "./routes/ai.js";
import { almRouter } from "./routes/alm.js";
import { artifactViewerRouter } from "./routes/artifact-viewer.js";
import { authRouter } from "./routes/auth.js";
import { billingRouter } from "./routes/billing.js";
import { biochemRouter } from "./routes/biochem.js";
import { btxRouter } from "./routes/btx.js";
import { caeRouter } from "./routes/cae.js";
import { canvasRouter } from "./routes/canvas.js";
import { cloudRouter } from "./routes/cloud.js";
import { cosimRouter, mqttParticipantsRouter } from "./routes/cosim.js";
import { diagramRouter } from "./routes/diagram.js";
import { federationRouter } from "./routes/federation.js";
import { fmuRouter } from "./routes/fmu.js";
import { gitServerRouter } from "./routes/git-server.js";
import { gitRouter } from "./routes/git.js";
import { graphqlRouter } from "./routes/graphql.js";
import { historianRouter } from "./routes/historian.js";
import { ideWorkbenchRouter } from "./routes/ide-workbench.js";
import { ifcRouter } from "./routes/ifc.js";
import { instancesRouter } from "./routes/instances.js";
import { markdownMirrorRouter } from "./routes/markdown-mirror.js";
import { mcpRouter } from "./routes/mcp.js";
import { memoryRouter } from "./routes/memory.js";
import { modelsRouter, runsRouter } from "./routes/models-and-runs.js";
import { npmCompatRouter } from "./routes/npm-compat.js";
import { oembedRouter, renderStandaloneEmbedBundle } from "./routes/oembed.js";
import { ogRouter } from "./routes/og.js";
import { openapiRouter } from "./routes/openapi.js";
import { organizationsRouter } from "./routes/organizations.js";
import { packagesRouter } from "./routes/packages.js";
import { registerPcbCollabRoutes } from "./routes/pcb-collab-ws.js";
import { physicsRouter } from "./routes/physics.js";
import { provisioningRouter } from "./routes/provisioning.js";
import { pscadRouter } from "./routes/pscad.js";
import { publicDbRouter } from "./routes/public-db.js";
import { publishRouter } from "./routes/publish.js";
import { pushRouter } from "./routes/push.js";
import { rdfRouter } from "./routes/rdf.js";
import { recipeDebugRouter } from "./routes/recipe-debug.js";
import { referencesRouter } from "./routes/references.js";
import { registryCatalogRouter } from "./routes/registry-catalog.js";
import { reposRouter } from "./routes/repos.js";
import { rfqRouter } from "./routes/rfq.js";
import { rlhfArenaRouter } from "./routes/rlhf-arena.js";
import { rlvrRouter } from "./routes/rlvr.js";
import { scadaRouter } from "./routes/scada.js";
import { scriptsRouter } from "./routes/scripts.js";
import { searchRouter } from "./routes/search.js";
import { createPostEvidenceRouter, createSigningKeysRouter } from "./routes/signing-keys.js";
import { simulateRouter } from "./routes/simulate.js";
import { sitemapsRouter } from "./routes/sitemaps.js";
import { socialRouter } from "./routes/social.js";
import { renderSolutionBundleHtml, solutionsRouter } from "./routes/solutions.js";
import { spacesRouter } from "./routes/spaces.js";
import { sparqlRouter } from "./routes/sparql.js";
import { storageRouter } from "./routes/storage.js";
import { supplyChainRouter } from "./routes/supply-chain.js";
import { sysml2OmgRouter } from "./routes/sysml2-omg.js";
import { threadRouter } from "./routes/thread.js";
import { twinsRouter } from "./routes/twins.js";
import { usersRouter } from "./routes/users.js";
import { waitlistRouter } from "./routes/waitlist.js";
import { webhooksRouter } from "./routes/webhooks.js";
import { seedScriptsAndTemplates } from "./seed-scripts.js";
import { seedManufacturingCatalog, seedPolyglotSocialData, seedPolyglotUsers } from "./seed/index.js";
import { defaultArchiveQueue } from "./services/archive-queue.js";
import { FeatureFlagService } from "./services/feature-flag-service.js";
import { FederationWorker } from "./services/federation-worker.js";
import { createLivePowerGridEvaluator } from "./services/gatekeeper-live-evaluator.js";
import { defaultGitHubSponsorsQuotaService } from "./services/hpc/github-sponsors-quota.js";
import { locationService } from "./services/location.js";
import { defaultMailer } from "./services/mailer.js";
import { preloadOpenAlexS3Slice } from "./services/openalex.js";
import { SysML2OmgService } from "./services/sysml2-omg-service.js";
import { LibraryStorage } from "./storage.js";
import { SANCTIONED_COUNTRIES, SANCTIONED_REGIONS } from "./util/compliance.js";
import { PeriodicWorker } from "./util/periodic-worker.js";
import { isPublicDbModeEnabled, resolvePublicDbIntervalHours, verifyPublicDbSafety } from "./util/public-db-mode.js";
import { seedInitialAdmin } from "./util/seed-admin.js";
import { seedPrepackagedLibraries } from "./util/seed-examples.js";
import { seedMlArenaDemoData } from "./util/seed-ml-arena.js";
import { injectSeoIntoHtml, resolveSeoMetadata } from "./util/seo-injector.js";
import { isFederationDisabled, isStrictAirgapEnv, resolveTierPreset } from "./util/tier-presets.js";

/** Options for creating the Express application. */
export interface AppOptions {
  /** Optional library storage override. */
  storage?: LibraryStorage | undefined;
  /** Optional database override. */
  database?: LibraryDatabase | undefined;
  /** MQTT client for co-simulation (null = no MQTT). */
  mqttClient?: CosimMqttClient | null | undefined;
  /** Optional job queue override. */
  jobQueue?: JobQueue | undefined;
  /** PostgreSQL pool for historian queries (null = stubs). */
  dbPool?: Pool | null | undefined;
  /** Optional TimescaleDB historian recorder for co-simulation sessions. */
  historianRecorder?: HistorianRecorder | null | undefined;
  /** Optional Enterprise Edition plugin override. */
  enterprisePlugin?: EnterprisePlugin | undefined;
  /** Explicit override to control standard library background seeding on boot. */
  seedStdlibOnBoot?: boolean | undefined;
  /** Explicit override to control OpenAlex S3 first slice background preloading on boot. */
  preloadOpenAlex?: boolean | undefined;
  /** Explicit override to control background periodic workers (decay, RSS, purge, auto-backup, bot mention). */
  enableWorkers?: boolean | undefined;
}

export interface HttpMetricsSnapshot {
  totalRequests: number;
  clientErrors4xx: number;
  serverErrors5xx: number;
  durationMsSum: number;
  durationMsCount: number;
  avgLatencyMs: number;
}

const httpMetrics = {
  totalRequests: 0,
  clientErrors4xx: 0,
  serverErrors5xx: 0,
  durationMsSum: 0,
  durationMsCount: 0,
};

/**
 * Returns cumulative HTTP request, error, and latency statistics recorded by the Express middleware.
 */
export function getHttpRequestMetrics(): HttpMetricsSnapshot {
  return {
    ...httpMetrics,
    avgLatencyMs: httpMetrics.durationMsCount > 0 ? httpMetrics.durationMsSum / httpMetrics.durationMsCount : 0,
  };
}

const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "password",
  "secret",
  "authorization",
  "cookie",
  "api_key",
  "apikey",
  "jwt",
]);

function sanitizeUrlForLog(rawUrl: string): string {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx === -1) return rawUrl;
  const base = rawUrl.slice(0, qIdx);
  const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
  for (const key of Array.from(params.keys())) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      params.set(key, "[REDACTED]");
    }
  }
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

function resolveRequestId(rawHeader: string | string[] | undefined): string {
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim().slice(0, 128);
    if (/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
      return trimmed;
    }
  }
  return crypto.randomUUID();
}

function isMetricsClientAllowed(rawIp: string): boolean {
  const normalized = rawIp.startsWith("::ffff:") ? rawIp.slice(7) : rawIp;
  if (normalized === "127.0.0.1" || normalized === "::1") {
    return true;
  }
  if (normalized.startsWith("10.") || normalized.startsWith("192.168.")) {
    return true;
  }
  const m172 = /^172\.(\d{1,3})\./.exec(normalized);
  if (m172) {
    const secondOctet = Number(m172[1]);
    return secondOctet >= 16 && secondOctet <= 31;
  }
  return false;
}

function extractMetricsClientIp(req: Request): string {
  const remoteAddr = req.socket?.remoteAddress || "";
  if (
    process.env["TRUST_PROXY"] !== "false" &&
    isIpTrustedProxy(remoteAddr) &&
    typeof req.headers["x-forwarded-for"] === "string"
  ) {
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
  return remoteAddr;
}

/**
 * Creates and configures the ModelScript Cloud Express application, mounting all REST, GraphQL,
 * SPARQL, SysML v2 OMG, npm registry, ActivityPub federation, and simulation routers, along with
 * security/CORS headers, rate limiting, and background maintenance workers.
 */
export function createApp(options?: AppOptions): express.Express {
  const app = express();
  app.disable("x-powered-by");

  // Request correlation ID, lightweight HTTP metrics, and production structured access logging
  app.use((req, res, next) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    req.requestId = requestId;
    res.locals["requestId"] = requestId;
    res.setHeader("X-Request-Id", requestId);

    const startNs = process.hrtime.bigint();
    res.on("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      httpMetrics.totalRequests += 1;
      if (res.statusCode >= 500) {
        httpMetrics.serverErrors5xx += 1;
      } else if (res.statusCode >= 400) {
        httpMetrics.clientErrors4xx += 1;
      }
      httpMetrics.durationMsSum += durationMs;
      httpMetrics.durationMsCount += 1;

      if (process.env["NODE_ENV"] === "production") {
        console.log(
          JSON.stringify({
            level: res.statusCode >= 500 ? "error" : "info",
            type: "http_access",
            timestamp: new Date().toISOString(),
            requestId,
            method: req.method,
            path: sanitizeUrlForLog(req.originalUrl || req.url || req.path),
            statusCode: res.statusCode,
            durationMs: Math.round(durationMs * 100) / 100,
            userId: req.user?.id,
          }),
        );
      }
    });
    next();
  });

  const opts: AppOptions = options ?? {};

  const libraryStorage = opts.storage ?? LibraryStorage.fromEnv();
  const jobQueue = opts.jobQueue ?? new JobQueue();
  app.locals["jobQueue"] = jobQueue;

  const database = opts.database ?? new LibraryDatabase();
  app.locals["database"] = database;
  const mqttClient = opts.mqttClient ?? null;
  const dbPool = opts.dbPool ?? null;
  const historianRecorder = opts.historianRecorder ?? null;

  const featureFlagService = new FeatureFlagService(database);
  app.locals["featureFlagService"] = featureFlagService;

  const isStartupAirgap = isStrictAirgapEnv();
  const isTestEnv =
    process.env["NODE_ENV"] === "test" ||
    Boolean(process.env["CI"]) ||
    Boolean(process.env["TEST_TIMEOUT"]) ||
    Boolean(process.env["TEST_CONCURRENCY"]);
  const shouldEnableWorkers = opts.enableWorkers ?? (!isTestEnv && process.env["NODE_ENV"] !== "test");

  const federationWorker = new FederationWorker(database);
  const instanceSettings = database.isOpen() ? database.getInstanceSettings() : undefined;
  const isFederationActive =
    !isStartupAirgap &&
    !isFederationDisabled(instanceSettings) &&
    (instanceSettings?.federationMode === "open" || featureFlagService.isEnabled("activitypub_federation"));
  if (shouldEnableWorkers && isFederationActive) {
    federationWorker.start();
  }
  app.locals["federationWorker"] = federationWorker;
  app.locals["analyticsBuffer"] = database.analyticsBuffer;

  setAuthDatabase(database);

  // Initialize the extensible artifact system (FMU, Dataset, etc.)
  initializeArtifactSystem();

  // Initialize LocationService
  void locationService.init().catch((err) => {
    console.error("[LocationService] Error during init:", err);
  });

  // Seed initial admin if specified via env vars (ADMIN_INIT_USERNAME / ADMIN_INIT_PASSWORD / AUTO_SEED_ADMIN=true);
  // otherwise fresh deployments launch the interactive /setup First-Run Install Wizard.
  if (
    process.env["ADMIN_INIT_USERNAME"] ||
    process.env["ADMIN_INIT_PASSWORD"] ||
    process.env["AUTO_SEED_ADMIN"] === "true"
  ) {
    void seedInitialAdmin(database)
      .then((res) => {
        if (res.created) {
          console.log(
            `[AdminSeed] Bootstrapped initial admin account '${res.username}'${
              res.presetApplied ? ` with preset '${res.presetApplied}'` : ""
            }.`,
          );
          if (res.generatedPassword) {
            console.warn(
              `[AdminSeed] NOTICE: Initial admin password was auto-generated because ADMIN_INIT_PASSWORD was not set (redacted from logs). Set ADMIN_INIT_PASSWORD on a fresh database or reset via admin recovery to obtain credentials.`,
            );
          }
        }
      })
      .catch((err) => {
        console.error("[AdminSeed] Failed to bootstrap admin:", err);
      });
  }

  const activePreset = resolveTierPreset(
    process.env["MODELSCRIPT_TIER"] || process.env["DEPLOYMENT_PRESET"] || process.env["MSX_SETUP_PRESET"],
  );

  if (isPublicDbModeEnabled()) {
    const publicDbReport = verifyPublicDbSafety(database.db);
    if (!publicDbReport.ok) {
      console.error(
        `[PublicDbMode] Boot schema/data audit failed with ${publicDbReport.violations.length} violation(s):`,
      );
      for (const violation of publicDbReport.violations) {
        console.error(`[PublicDbMode]   - ${violation.reason}`);
      }
      if (process.env["MSX_PUBLIC_DB_STRICT"] === "true" || process.env["NODE_ENV"] === "production") {
        throw new Error(
          `Refusing to boot with MSX_EDITION=fe due to ${publicDbReport.violations.length} privacy/secret violation(s).`,
        );
      }
    } else {
      console.log("[PublicDbMode] Boot schema/data audit passed (0 violations).");
    }
  }
  const isFlagship = activePreset?.id === "flagship";
  const isProductionPreset =
    activePreset?.id === "flagship" || activePreset?.id === "federated" || activePreset?.id === "enterprise";
  const isProductionEnv = process.env["NODE_ENV"] === "production" || isProductionPreset;

  // Pre-seed bundled standard libraries (MSL for DigitalOcean flagship) in:
  // 1. DigitalOcean flagship deployment (isFlagship) ALWAYS — ensures flagship never has missing packages even after a database reset
  // 2. Airgapped production appliances
  // 3. Any production/staging node when SEED_STDLIB_ON_BOOT=true, when target standard libraries are missing, or when database has 0 packages
  const defaultStdlibPacks = "modelica,minlplib";
  const requestedStdlibPacks = (process.env["STDLIB_PACKS"] || defaultStdlibPacks)
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const targetStdlibs = requestedStdlibPacks.flatMap((p) => getStdlibsByPack(p as StdlibPackId | "all"));
  const hasMissingStdlibs = targetStdlibs.some((lib) => {
    if (lib.tier === "tier3_ondemand") return false;
    const pkg = database.getPackage(lib.packageName);
    if (!pkg) return true;
    const ver = database.getPackageVersion(pkg.id, lib.version);
    return !ver || database.getClassCount(lib.packageName, lib.version) === 0;
  });

  const shouldSeedStdlibs =
    opts.seedStdlibOnBoot ??
    (process.env["SEED_STDLIB_ON_BOOT"] === "true" ||
      (!isTestEnv &&
        (isFlagship ||
          (isStartupAirgap && process.env["SEED_STDLIB_ON_BOOT"] !== "false") ||
          hasMissingStdlibs ||
          (isProductionEnv && database.listPackages().length === 0))));

  if (shouldSeedStdlibs) {
    void seedPrepackagedLibraries(libraryStorage, database, jobQueue).catch((err) => {
      console.error("[StdlibSeed] Failed to pre-seed bundled standard libraries:", err);
    });
  }

  // Boot-time reconciliation: re-enqueue any published package releases lacking indexed classes/symbols
  if (process.env["NODE_ENV"] !== "test" && shouldEnableWorkers) {
    void reconcilePendingJobs(database, libraryStorage, jobQueue)
      .then((res) => {
        if (res.enqueued.length > 0) {
          console.log(
            `[JobQueue] Boot reconciliation re-enqueued ${res.enqueued.length} unindexed package release(s): ${res.enqueued.join(", ")}`,
          );
        }
      })
      .catch((err) => {
        console.error("[JobQueue] Boot reconciliation failed:", err);
      });
  }

  // Dev auto-seeding (mock personas, sample posts, synthetic repos, example jobs) MUST NEVER run on
  // the flagship node or production tiers. It only runs in local development/sandbox environments,
  // unless explicitly requested in non-production environments (e.g. dev:flagship with ALLOW_DEV_SEEDING=true).
  const isExplicitDevOverride =
    process.env["NODE_ENV"] !== "production" &&
    (process.env["ALLOW_DEV_SEEDING"] === "true" || process.env["FORCE_DEV_SEED"] === "true");

  const allowDevSeeding =
    (!isProductionEnv && !isTestEnv && process.env["SEED_DATA"] !== "false") ||
    (isExplicitDevOverride && process.env["SEED_DATA"] !== "false");

  const isExplicitDevSeed =
    (process.env["SEED_EXAMPLES"] === "true" && !isProductionEnv && !isFlagship) ||
    (isExplicitDevOverride && process.env["SEED_EXAMPLES"] !== "false");

  // Preload OpenAlex first slice from S3 into local openalex.db in flagship dev mode
  const shouldPreloadOpenAlex =
    opts.preloadOpenAlex ??
    (process.env["SEED_OPENALEX_ON_BOOT"] === "true" ||
      process.env["PRELOAD_OPENALEX_SLICE"] === "true" ||
      (!isTestEnv &&
        process.env["SEED_OPENALEX_ON_BOOT"] !== "false" &&
        isFlagship &&
        (allowDevSeeding || isExplicitDevOverride)));

  if (shouldPreloadOpenAlex) {
    void preloadOpenAlexS3Slice(database)
      .then((res) => {
        if (res.status === "already_loaded") {
          console.log(`[OpenAlex] Local catalog already populated (${res.totalWorks} works).`);
        } else {
          console.log(
            `[OpenAlex] Preloaded first slice (${res.importedCount} works in ${res.durationMs}ms) from ${res.fromCache ? "cache" : "S3"}.`,
          );
        }
      })
      .catch((err) => {
        console.warn("[OpenAlex] Failed to preload OpenAlex slice on boot:", err instanceof Error ? err.message : err);
      });
  }

  if (allowDevSeeding || isExplicitDevSeed) {
    console.log("[DevServer] Development mode detected. Running auto-seeding...");

    seedScriptsAndTemplates(database);
    seedManufacturingCatalog(database);
    seedPolyglotUsers(database);

    // Run asynchronously in the background after the HTTP listener binds
    const devSeedPromise = (async () => {
      try {
        await seedPolyglotSocialData(database);
        await seedMlArenaDemoData(database, libraryStorage.dataDir);
        if (isExplicitDevSeed) {
          if (!isTestEnv) {
            await seedPrepackagedLibraries(libraryStorage, database, jobQueue);
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("database connection is not open")) {
          console.error("[DevServer] Failed to seed dev catalog:", err);
        }
      }
    })();
    app.locals["devSeedPromise"] = devSeedPromise;
  }

  const isDevOrTestEnv = process.env["NODE_ENV"] === "development" || process.env["NODE_ENV"] === "test";
  const isDevResetAllowed =
    process.env["NODE_ENV"] !== "production" &&
    ((isDevOrTestEnv && (process.env["ENABLE_DEV_RESET"] === "true" || !isProductionPreset || isExplicitDevOverride)) ||
      process.env["ALLOW_DEV_RESET"] === "true");

  if (process.env["NODE_ENV"] === "production") {
    app.post("/api/v1/dev/reset", (_req, res) => {
      res.status(403).json({ success: false, error: "Forbidden: /api/v1/dev/reset is disabled in production." });
    });
  } else if (isDevResetAllowed) {
    app.post("/api/v1/dev/reset", async (_req, res) => {
      console.log("[DevServer] Resetting database and re-seeding...");
      try {
        jobQueue.clear();
        database.resetDevData();

        if (
          process.env["ADMIN_INIT_USERNAME"] ||
          process.env["ADMIN_INIT_PASSWORD"] ||
          process.env["AUTO_SEED_ADMIN"] === "true" ||
          process.env["NODE_ENV"] !== "production"
        ) {
          await seedInitialAdmin(database);
        }

        seedScriptsAndTemplates(database);
        seedManufacturingCatalog(database);
        seedPolyglotUsers(database);

        await seedPolyglotSocialData(database, { force: true });
        await seedMlArenaDemoData(database, libraryStorage.dataDir, { force: true });
        await seedPrepackagedLibraries(libraryStorage, database, jobQueue);
        res.json({ success: true });
      } catch (err) {
        console.error("[DevServer] Failed to reset dev data:", err);
        res.status(500).json({ success: false, error: String(err) });
      }
    });
  }

  // ── Periodic Workers (disabled in test environment) ──
  if (shouldEnableWorkers) {
    const isMaintenance = () => {
      try {
        return !database.isOpen() || database.getInstanceSettings().maintenanceMode;
      } catch {
        return false;
      }
    };

    const periodicWorkers: PeriodicWorker[] = [];

    const decayWorker = new PeriodicWorker({
      name: "DecayWorker",
      intervalMs: 15 * 60 * 1000,
      shouldSkip: isMaintenance,
      task: () => {
        database.decayTrendingTopics();
      },
    });
    decayWorker.start();
    periodicWorkers.push(decayWorker);

    if (!isStartupAirgap) {
      const rssWorker = new PeriodicWorker({
        name: "RssWorker",
        intervalMs: 15 * 60 * 1000,
        shouldSkip: isMaintenance,
        runImmediately: true,
        task: async () => {
          const { processRssFeeds } = await import("./util/rss-worker.js");
          await processRssFeeds(database);
        },
      });
      rssWorker.start();
      periodicWorkers.push(rssWorker);
    }

    // Automated GDPR / Security Log Retention Worker (Daily purge of expired logs > 30 days)
    const logPurgeWorker = new PeriodicWorker({
      name: "LogRetentionWorker",
      intervalMs: 24 * 60 * 60 * 1000,
      shouldSkip: isMaintenance,
      runImmediately: true,
      task: () => {
        const { deletedCount } = database.purgeExpiredLogs(30);
        if (deletedCount > 0) {
          console.log(
            `[LogRetentionWorker] Purged ${deletedCount} expired audit/operational log records (> 30 days retention policy).`,
          );
        }
        const { removedCount } = defaultArchiveQueue.cleanupExpiredArchives();
        if (removedCount > 0) {
          console.log(`[ArchiveRetentionWorker] Cleaned up ${removedCount} expired data archive files (> 24h TTL).`);
        }
      },
    });
    logPurgeWorker.start();
    periodicWorkers.push(logPurgeWorker);

    // Automated SQLite Hot Backup & Retention Pruning Worker (Checks hourly against autoBackupIntervalHours)
    const autoBackupWorker = new PeriodicWorker({
      name: "AutoBackupWorker",
      intervalMs: 60 * 60 * 1000,
      shouldSkip: () => !database.isOpen(),
      task: () => {
        const settings = database.getInstanceSettings();
        const intervalHours = settings.autoBackupIntervalHours;
        if (intervalHours <= 0) return;

        const backups = database.listBackups();
        const latestBackupAt = backups[0]?.createdAt ? new Date(backups[0].createdAt).getTime() : 0;
        const elapsedHours = (Date.now() - latestBackupAt) / (1000 * 60 * 60);
        if (!latestBackupAt || elapsedHours >= intervalHours) {
          const snapshot = database.createHotBackup("scheduled");
          const pruned = database.pruneBackups(settings.backupRetentionCount);
          console.log(
            `[AutoBackupWorker] Created scheduled SQLite snapshot '${snapshot.fileName}' (${snapshot.sizeBytes} bytes, pruned ${pruned.deletedCount} older backups).`,
          );
        }
      },
    });
    autoBackupWorker.start();
    periodicWorkers.push(autoBackupWorker);

    if (isPublicDbModeEnabled()) {
      const publicDbSnapshotWorker = new PeriodicWorker({
        name: "PublicDbSnapshotWorker",
        intervalMs: 60 * 60 * 1000,
        shouldSkip: () => !database.isOpen(),
        runImmediately: process.env["MSX_PUBLIC_DB_SNAPSHOT_ON_BOOT"] === "true",
        task: () => {
          const intervalHours = resolvePublicDbIntervalHours();
          const snapshots = database.listPublicDbSnapshots();
          const latestAt = snapshots[0]?.createdAt ? new Date(snapshots[0].createdAt).getTime() : 0;
          const elapsedHours = (Date.now() - latestAt) / (1000 * 60 * 60);
          if (!latestAt || elapsedHours >= intervalHours) {
            const snapshot = database.createPublicDbSnapshot("daily");
            console.log(
              `[PublicDbSnapshotWorker] Published verified public snapshot '${snapshot.fileName}' (${snapshot.sizeBytes} bytes, sha256=${snapshot.sha256.slice(0, 12)}...).`,
            );
          }
        },
      });
      publicDbSnapshotWorker.start();
      periodicWorkers.push(publicDbSnapshotWorker);

      if (process.env["GITHUB_SPONSORS_TOKEN"]?.trim()) {
        const sponsorsSyncWorker = new PeriodicWorker({
          name: "GitHubSponsorsSyncWorker",
          intervalMs: 15 * 60 * 1000,
          shouldSkip: () => !database.isOpen(),
          runImmediately: true,
          task: async () => {
            await defaultGitHubSponsorsQuotaService.syncFromGitHub();
          },
        });
        sponsorsSyncWorker.start();
        periodicWorkers.push(sponsorsSyncWorker);
      }
    }

    app.locals["periodicWorkers"] = periodicWorkers;

    // Automated Social Bot Mention Worker (Polls pending @bot mentions and synthesizes LLM responses)
    if (!isStartupAirgap || process.env["ALLOW_AIRGAP_BOTS"] === "true") {
      import("./services/bot-mention-worker.js")
        .then(({ BotMentionWorker }) => {
          const botWorker = new BotMentionWorker(database);
          botWorker.start(2000);
          app.locals["botMentionWorker"] = botWorker;
        })
        .catch((err) => {
          console.error("Failed to start BotMentionWorker:", err);
        });
    }
  }

  // Trust proxy configuration (must precede rate limiter and IP-dependent middleware)
  if (process.env["TRUST_PROXY"] === "false") {
    app.set("trust proxy", false);
  } else {
    const trustProxyHopsRaw = process.env["TRUST_PROXY_HOPS"]?.trim();
    const trustProxyIpsRaw = process.env["TRUSTED_PROXY_IPS"]?.trim();
    if (trustProxyHopsRaw) {
      const parsedHops = Number.parseInt(trustProxyHopsRaw, 10);
      app.set("trust proxy", Number.isFinite(parsedHops) && parsedHops >= 0 ? parsedHops : trustProxyHopsRaw);
    } else if (trustProxyIpsRaw) {
      app.set(
        "trust proxy",
        trustProxyIpsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (process.env["TRUST_PROXY"] === "true") {
      app.set("trust proxy", 1);
    }
  }

  // CORS & Security Defensive Headers (OWASP, SOC 2, ISO 27001, GDPR Art. 32)
  // Runs BEFORE rate limiting and JSON body parsers so preflight OPTIONS and error responses include CORS headers.
  const allowedOrigins = new Set(
    [process.env["PUBLIC_URL"], ...(process.env["CORS_ALLOWED_ORIGINS"] || "").split(",")]
      .map((o) => o?.trim())
      .filter((o): o is string => Boolean(o)),
  );
  app.use((req, res, next) => {
    const requestOrigin = req.headers.origin;
    const isEmbedRoute =
      req.path.startsWith("/embed") ||
      req.path.startsWith("/render-artifact") ||
      req.path.startsWith("/api/v1/oembed") ||
      req.path.startsWith("/api/v1/editor-snippets") ||
      req.path.startsWith("/static/solutions/") ||
      req.path === "/static/embed.js" ||
      req.path === "/api/v1/embed.js";
    const isPublicLibraryRead =
      (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") &&
      (req.path.startsWith("/api/v1/libraries") || req.path.startsWith("/api/v1/packages")) &&
      !req.headers.authorization;
    const federationDisabled = isFederationDisabled(database.isOpen() ? database.getInstanceSettings() : undefined);
    const isPublicFederationPath =
      isEmbedRoute ||
      (!federationDisabled &&
        (isPublicLibraryRead ||
          req.path.startsWith("/.well-known/") ||
          req.path.startsWith("/nodeinfo/") ||
          req.path.startsWith("/actor") ||
          req.path.startsWith("/users/")));

    if (process.env["NODE_ENV"] === "production" && !isPublicFederationPath) {
      if (allowedOrigins.size > 0) {
        if (requestOrigin && allowedOrigins.has(requestOrigin)) {
          res.header("Access-Control-Allow-Origin", requestOrigin);
          res.header("Access-Control-Allow-Credentials", "true");
          res.header("Vary", "Origin");
        } else if (!requestOrigin) {
          res.header("Access-Control-Allow-Origin", Array.from(allowedOrigins)[0]!);
        } else {
          res.header("Vary", "Origin");
        }
      } else {
        res.header("Vary", "Origin");
      }
    } else {
      res.header("Access-Control-Allow-Origin", "*");
    }
    res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, PATCH, OPTIONS");
    res.header(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-CSRF-Token, Idempotency-Key, X-Package-Signature, X-Package-Public-Key, X-Content-SHA256, X-Package-OIDC-Token, X-Admin-Sudo-Token, X-Request-Id, X-Auth-Transport",
    );
    res.header("Access-Control-Expose-Headers", "ETag, Content-Length, X-Content-SHA256");
    res.header("X-Content-Type-Options", "nosniff");
    const embedFrameAncestors = process.env["EMBED_FRAME_ANCESTORS"] || "*";
    if (!isEmbedRoute) {
      res.header("X-Frame-Options", "SAMEORIGIN");
    }
    res.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
    res.header("Referrer-Policy", "strict-origin-when-cross-origin");
    res.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");

    if (!res.getHeader("Content-Security-Policy")) {
      const customCsp = process.env["CUSTOM_CSP"];
      const defaultCsp =
        process.env["NODE_ENV"] === "production"
          ? "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob: https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline' https:; font-src 'self' data: https:; img-src 'self' data: blob: https:; connect-src 'self' https: wss: data: blob:; worker-src 'self' blob:; frame-src 'self' https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; frame-ancestors 'self';"
          : "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https:; font-src 'self' data: https:; img-src 'self' data: blob: https:; connect-src 'self' http: https: wss: ws:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self';";
      const baseCsp = customCsp || defaultCsp;
      if (isEmbedRoute) {
        const embedCsp = baseCsp.includes("frame-ancestors")
          ? baseCsp.replace(/frame-ancestors\s+[^;]+;/i, `frame-ancestors ${embedFrameAncestors};`)
          : `${baseCsp.replace(/;\s*$/, "")}; frame-ancestors ${embedFrameAncestors};`;
        res.header("Content-Security-Policy", embedCsp);
      } else {
        res.header("Content-Security-Policy", baseCsp);
      }
    }

    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }

    next();
  });

  // Enterprise Edition (ee/) & Air-Gap Security Headers
  app.use(createOptionalEnterpriseHeadersMiddleware());

  // HTTP response compression (gzip / deflate for JSON, HTML, SVG, text >= 1KB)
  app.use(responseCompressionMiddleware);

  // Rate Limiting (OWASP, DoS & Brute-force defense — placed BEFORE body parsers)
  app.use(defaultApiLimiter);

  // Cookie parser middleware (HttpOnly session cookies)
  app.use((req, _res, next) => {
    const cookieHeader = req.headers["cookie"];
    const cookies: Record<string, string> = {};
    if (cookieHeader) {
      for (const pair of cookieHeader.split(";")) {
        const idx = pair.indexOf("=");
        if (idx !== -1) {
          const key = pair.slice(0, idx).trim();
          const val = pair.slice(idx + 1).trim();
          try {
            cookies[key] = decodeURIComponent(val);
          } catch {
            cookies[key] = val;
          }
        }
      }
    }
    req.cookies = cookies;
    next();
  });

  // Shared rawBody capture for webhook & ActivityPub HTTP signature/digest verification
  const captureRawBody = (req: express.Request, _res: express.Response, buf: Buffer) => {
    const url = req.originalUrl || req.url || "";
    if (
      url.includes("/webhook") ||
      url.includes("/inbox") ||
      url.startsWith("/users/") ||
      req.headers["x-hub-signature-256"] !== undefined ||
      req.headers["x-modelscript-signature"] !== undefined ||
      req.headers["x-gitlab-token"] !== undefined ||
      req.headers["x-gitlab-event-token"] !== undefined ||
      req.headers["x-webhook-secret"] !== undefined ||
      req.headers["stripe-signature"] !== undefined ||
      req.headers["signature"] !== undefined ||
      req.headers["signature-input"] !== undefined
    ) {
      req.rawBody = buf;
    }
  };

  // Route-scoped JSON body parsers (fast Content-Length pre-check + streamed byte limit for chunked encoding)
  const authJsonParser = express.json({ limit: "256kb", verify: captureRawBody });
  const largeJsonParser = express.json({ limit: "50mb", verify: captureRawBody });
  const defaultJsonParser = express.json({ limit: "2mb", verify: captureRawBody });

  app.use((req, res, next) => {
    const isAuthRoute = req.path.startsWith("/api/v1/auth");
    const isLargePayloadRoute =
      req.path.includes("/admin/") ||
      req.path.includes("/backups") ||
      req.path.includes("/bundle/import") ||
      req.path.startsWith("/api/v1/packages") ||
      req.path.startsWith("/api/v1/libraries") ||
      req.path.startsWith("/api/v1/storage") ||
      req.path.startsWith("/api/v1/npm") ||
      req.path.startsWith("/api/v1/physics") ||
      req.path.startsWith("/api/v1/cae") ||
      req.path.startsWith("/api/v1/cloud") ||
      req.path.startsWith("/api/v1/recipes");

    const cl = req.headers["content-length"];
    const parsedLength = cl ? Number.parseInt(cl, 10) : NaN;
    const contentLength = Number.isFinite(parsedLength) ? parsedLength : null;

    if (isAuthRoute) {
      if (contentLength !== null && contentLength > 256 * 1024) {
        res.status(413).json({ error: "Payload too large for authentication endpoint (max 256KB)" });
        return;
      }
      authJsonParser(req, res, next);
      return;
    }

    if (isLargePayloadRoute) {
      optionalAuth(req, res, () => {
        if (req.user) {
          if (contentLength !== null && contentLength > 50 * 1024 * 1024) {
            res.status(413).json({ error: "Payload too large for API endpoint (max 50MB)" });
            return;
          }
          largeJsonParser(req, res, next);
          return;
        }
        if (contentLength !== null && contentLength > 2 * 1024 * 1024) {
          res.status(413).json({ error: "Payload too large for API endpoint (max 2MB)" });
          return;
        }
        defaultJsonParser(req, res, next);
      });
      return;
    }

    if (contentLength !== null && contentLength > 2 * 1024 * 1024) {
      res.status(413).json({ error: "Payload too large for API endpoint (max 2MB)" });
      return;
    }

    defaultJsonParser(req, res, next);
  });

  // Double-submit CSRF protection for cookie-authenticated mutations
  app.use(csrfProtectionMiddleware);

  // GraalVM-style Shared PolyglotEngine + Per-Request Sandboxed PolyglotContext Middleware
  app.use(optionalAuth, (req, res, next) => {
    const authUser = (req as Request).user;
    const tenantId = authUser?.id ? `user:${authUser.id}` : "public";
    const polyglotCtx = createApiRequestPolyglotContext(tenantId);
    res.locals["polyglotContext"] = polyglotCtx;
    res.once("close", () => {
      polyglotCtx.dispose();
    });
    next();
  });

  // Multi-Tiered Maintenance Mode Enforcement Middleware ('read_only' & 'lockdown')
  app.use((req, res, next) => {
    if (req.method === "OPTIONS" || req.method === "HEAD") {
      next();
      return;
    }
    // Always exempt core auth, admin control plane, health probes, legal, and public banner discovery
    if (
      req.path === "/health" ||
      req.path === "/health/ready" ||
      req.path === "/legal" ||
      req.path.startsWith("/.well-known/") ||
      req.path.startsWith("/nodeinfo/") ||
      req.path.startsWith("/api/v1/auth") ||
      req.path.startsWith("/api/v1/admin") ||
      req.path.startsWith("/api/v1/setup") ||
      req.path.startsWith("/api/v1/instance") ||
      req.path.startsWith("/api/v1/flags") ||
      req.path.startsWith("/api/v1/compliance") ||
      req.path.startsWith("/api/v1/dev/reset")
    ) {
      next();
      return;
    }

    let isMaintenance = false;
    let maintenanceLevel: "off" | "scheduled" | "read_only" | "lockdown" = "off";
    let maintenanceEta = "";
    let announcementBanner = "";
    try {
      const settings = database.getInstanceSettings();
      isMaintenance = settings.maintenanceMode;
      maintenanceLevel = settings.maintenanceLevel;
      maintenanceEta = settings.maintenanceEta;
      announcementBanner = settings.announcementBanner;
    } catch {
      isMaintenance = false;
    }

    if (req.path.startsWith("/api/v1/analytics/pageview") || req.path.startsWith("/api/v1/analytics/client-error")) {
      if (!isMaintenance || maintenanceLevel === "scheduled") {
        next();
        return;
      }
      res.status(202).json({ success: true, counted: false, ignored: "maintenance" });
      return;
    }

    if (!isMaintenance) {
      next();
      return;
    }

    const isReadRequest = req.method === "GET";
    const isApiOrGitOrNpm =
      req.path.startsWith("/api/") ||
      req.path.startsWith("/git/") ||
      req.path.startsWith("/-/") ||
      req.path.includes("/-/");

    // In 'read_only' mode, all GET requests pass through; in 'lockdown' mode, API GET requests are also blocked for non-admins
    if (isReadRequest && (maintenanceLevel !== "lockdown" || !isApiOrGitOrNpm)) {
      next();
      return;
    }

    optionalAuth(req as Request, res, () => {
      const authUser = (req as Request).user;
      if (authUser?.accountType === "admin" || authUser?.role === "admin") {
        res.setHeader("X-ModelScript-Admin-Bypass", "true");
        next();
        return;
      }

      let retryAfterSec = 300;
      if (maintenanceEta) {
        const etaMs = Date.parse(maintenanceEta);
        if (!Number.isNaN(etaMs) && etaMs > Date.now()) {
          retryAfterSec = Math.max(30, Math.min(86400, Math.ceil((etaMs - Date.now()) / 1000)));
        }
      }

      res.setHeader("Retry-After", String(retryAfterSec));
      res.setHeader("X-ModelScript-Maintenance", maintenanceLevel);
      if (maintenanceEta) {
        res.setHeader("X-ModelScript-Maintenance-ETA", maintenanceEta);
      }
      res.status(503).json({
        error:
          maintenanceLevel === "lockdown"
            ? "Instance is currently undergoing full-lockdown maintenance. Please try again shortly."
            : "Instance is currently in read-only maintenance mode. Please try again shortly.",
        maintenanceMode: true,
        maintenanceLevel,
        maintenanceEta: maintenanceEta || null,
        message: announcementBanner || null,
        retryAfterSeconds: retryAfterSec,
      });
    });
  });

  // Feature flags endpoint (evaluated for requesting user)
  app.get("/api/v1/flags", optionalAuth, (req, res) => {
    const reqWithUser = req as typeof req & {
      user?: Parameters<typeof featureFlagService.getAllFlagsForUser>[0];
    };
    res.json(featureFlagService.getAllFlagsForUser(reqWithUser.user));
  });

  // FMU storage & open-standard FMU registry routes
  const fmuStorageDir = path.resolve(database.dbDir, "fmus");
  const fmuStorage = new FmuStorage(fmuStorageDir);
  app.locals["fmuStorage"] = fmuStorage;
  app.locals["fmuStorageDir"] = fmuStorageDir;

  const sharedGitRouter = gitRouter(database);

  const caeFeatureGuard = requireFeatureFlag(() => featureFlagService, "cae_cloud_solver", {
    exemptPaths: ["/cluster/status", "/cae/cluster/status"],
  });
  const modelicaSimFeatureGuard = requireFeatureFlag(() => featureFlagService, "modelica_simulation");
  const modelScriptEditorFeatureGuard = requireFeatureFlag(() => featureFlagService, "modelscript_editor");
  const communitySocialFeatureGuard = requireFeatureFlag(() => featureFlagService, "community_social");
  const spacesHubFeatureGuard = requireFeatureFlag(() => featureFlagService, "spaces_hub");
  const referencesFeatureGuard = requireFeatureFlag(() => featureFlagService, "references");
  const gitRepositoriesFeatureGuard = requireFeatureFlag(() => featureFlagService, "git_repositories");
  const organizationsFeatureGuard = requireFeatureFlag(() => featureFlagService, "organizations");
  const invitesFeatureGuard = requireFeatureFlag(() => featureFlagService, "invites", {
    exemptPaths: ["/config", "/inquiry"],
  });
  const digitalTwinsFeatureGuard = requireFeatureFlag(() => featureFlagService, "digital_twins");
  const digitalThreadFeatureGuard = requireFeatureFlag(() => featureFlagService, "digital_thread_explorer");
  const publicOpenDataFeatureGuard = requireFeatureFlag(() => featureFlagService, "public_open_data");
  const heavyVscodeIdeFeatureGuard = requireFeatureFlag(() => featureFlagService, "heavy_vscode_ide");
  const userSignupFeatureGuard = requireFeatureFlag(() => featureFlagService, "user_signup");

  // ── Enterprise Edition (ee/) Subsystems (Batches A–I) ──
  // Mounted before authRouter so EE/CE guards on /api/v1/auth/oidc execute prior to auth routes.
  const omgRouter = sysml2OmgRouter(new SysML2OmgService(database));
  mountEditionRoutes(
    {
      app,
      isFeatureFlagEnabled: (flagKey) => featureFlagService.isEnabled(flagKey),
      hasAdminUser: () => database.hasAdminUser(),
      isDatabaseOpen: () => Boolean(database && database.isOpen()),
      isGeoIpReady: () => locationService.isReady(),
      getMailerDriver: () => defaultMailer.getDriver(),
      sanctionedCountriesCount: SANCTIONED_COUNTRIES.size,
      sanctionedRegionsCount: SANCTIONED_REGIONS.size,
      auth: {
        organizationsRouter: organizationsRouter(database),
        optionalAuthMiddleware: optionalAuth,
        organizationsFeatureGuard,
      },
      hpcBilling: {
        optionalAuthMiddleware: optionalAuth,
        caeFeatureGuard,
        billingFeatureGuard: requireFeatureFlag(() => featureFlagService, "billing_stripe_live"),
        caeRouter: caeRouter(jobQueue, database),
        cloudRouter: cloudRouter(libraryStorage, jobQueue, database),
        billingRouter: billingRouter(database),
        simulateRouter: simulateRouter(libraryStorage, jobQueue, database),
        physicsRouter: physicsRouter(jobQueue, database),
        scriptsRouter: scriptsRouter(database),
        simulateFeatureGuard: modelicaSimFeatureGuard,
        physicsFeatureGuard: caeFeatureGuard,
        scriptsFeatureGuard: caeFeatureGuard,
      },
      twins: {
        optionalAuthMiddleware: optionalAuth,
        cosimFeatureGuard: requireFeatureFlag(() => featureFlagService, "cosim_mqtt"),
        historianFeatureGuard: requireFeatureFlag(() => featureFlagService, "timescaledb_historian"),
        twinsFeatureGuard: digitalTwinsFeatureGuard,
        historianRouter: historianRouter(dbPool, mqttClient),
        instancesRouter: instancesRouter(database, dbPool),
        twinsRouter: twinsRouter(database),
        cosimRouter: cosimRouter(mqttClient, fmuStorage, historianRecorder),
        mqttParticipantsRouter: mqttParticipantsRouter(mqttClient),
      },
      interop: {
        optionalAuthMiddleware: optionalAuth,
        mcpFeatureGuard: requireFeatureFlag(() => featureFlagService, "mcp_gateway_sse"),
        sysml2FeatureGuard: requireFeatureFlag(() => featureFlagService, "sysml2_omg_api"),
        mcpRouter: mcpRouter(database),
        sysml2OmgRouter: omgRouter,
      },
      thread: {
        optionalAuthMiddleware: optionalAuth,
        threadFeatureGuard: digitalThreadFeatureGuard,
        threadRouter: threadRouter(undefined, database),
      },
      adminDevops: {
        optionalAuthMiddleware: optionalAuth,
        adminRouter: adminRouter(database, federationWorker, featureFlagService),
        webhooksRouter: webhooksRouter(database, jobQueue, libraryStorage),
        gitRouter: sharedGitRouter,
        gitFeatureGuard: gitRepositoriesFeatureGuard,
        sparqlFeatureGuard: requireFeatureFlag(() => featureFlagService, "sparql_rdf_endpoints"),
        sparqlRouter: sparqlRouter(database),
      },
      gatekeeperLiveEvaluator: createLivePowerGridEvaluator(),
    },
    opts.enterprisePlugin,
  );

  // Auth & Community routes
  app.use("/api/v1/auth/register", userSignupFeatureGuard);
  app.use("/api/v1/auth", authRouter(database));
  app.use("/api/v1/waitlist", invitesFeatureGuard, waitlistRouter(database));
  const mountedUsersRouter = usersRouter(database, federationWorker);
  app.use("/api/v1/users", mountedUsersRouter);
  app.use("/api/v1/users", createSigningKeysRouter(database));
  app.use("/api/v1/posts", communitySocialFeatureGuard, createPostEvidenceRouter(database));
  app.use("/api/v1/solutions", communitySocialFeatureGuard, solutionsRouter(database));
  app.use("/api/v1/canvas", modelScriptEditorFeatureGuard, canvasRouter());
  app.use("/api/v1/diagram", modelScriptEditorFeatureGuard, diagramRouter());
  registerPcbCollabRoutes(app);
  app.use("/api/v1/spaces", spacesHubFeatureGuard, spacesRouter(database));
  app.use("/api/v1/spaces", spacesHubFeatureGuard, rfqRouter(database));
  app.use("/api/v1/supply-chain", supplyChainRouter());
  app.use("/api/v1/provisioning", digitalTwinsFeatureGuard, provisioningRouter());
  app.use("/api/v1/scada", digitalTwinsFeatureGuard, scadaRouter());
  const mlArenaFeatureGuard = requireFeatureFlag(() => featureFlagService, "ml_arena");
  const modelScriptAiFeatureGuard = requireFeatureFlag(() => featureFlagService, "modelscript_ai");

  app.use("/api/v1/social", communitySocialFeatureGuard, socialRouter(database, federationWorker, featureFlagService));
  app.use("/api/v1/rlhf", mlArenaFeatureGuard, rlhfArenaRouter(database));
  app.use("/api/v1/memory", mlArenaFeatureGuard, memoryRouter(database, libraryStorage.dataDir));
  app.use("/api/v1/recipes", mlArenaFeatureGuard, recipeDebugRouter(database, libraryStorage.dataDir));
  app.use("/api/v1/models", mlArenaFeatureGuard, modelsRouter(database, libraryStorage.dataDir));
  app.use("/api/v1/runs", mlArenaFeatureGuard, runsRouter(database));
  app.use("/api/v1/btx", mlArenaFeatureGuard, btxRouter(database));
  const mountedReferencesRouter = referencesRouter(database);
  app.use("/api/v1/references", referencesFeatureGuard, mountedReferencesRouter);
  app.use("/api/v1/push", communitySocialFeatureGuard);
  app.use("/api/v1", pushRouter(database));

  app.use("/api/v1/repos", gitRepositoriesFeatureGuard, reposRouter(database));
  app.use("/api/v1/search", searchRouter(database));
  app.use("/api/v1/storage", storageRouter());
  app.use("/", federationRouter(database, federationWorker));

  // Mount the library & cross-registry streaming catalog routers
  const mountedRegistryCatalogRouter = registryCatalogRouter(libraryStorage, database);
  app.use("/api/v1", mountedRegistryCatalogRouter);
  const mountedRdfRouter = rdfRouter(database);
  const mountedGraphqlRouter = graphqlRouter(database);
  const mountedPackagesRouter = packagesRouter(libraryStorage, jobQueue, database);
  const mountedPublishRouter = publishRouter(libraryStorage, jobQueue, database, federationWorker);
  app.use("/api/v1/packages", mountedRdfRouter);
  app.use("/api/v1/packages", mountedGraphqlRouter);
  app.use("/api/v1/packages", mountedPackagesRouter);
  app.use("/api/v1/packages", mountedPublishRouter);
  app.use("/api/v1/libraries", mountedRdfRouter);
  app.use("/api/v1/libraries", mountedGraphqlRouter);
  app.use("/api/v1/libraries", mountedPackagesRouter);
  app.use("/api/v1/libraries", mountedPublishRouter);
  app.use("/api/v1/ai", modelScriptAiFeatureGuard);
  app.use("/api/v1", aiRouter(database, libraryStorage.dataDir));

  // Artifact viewer routes (query artifact metadata, viewer configs)
  app.use("/api/v1", artifactViewerRouter(database));

  // Universal oEmbed provider route (/api/v1/oembed) & standalone intranet SDK bundle (/static/embed.js)
  app.use("/api/v1/oembed", communitySocialFeatureGuard);
  app.use("/api/v1/editor-snippets", modelScriptEditorFeatureGuard);
  app.use("/api/v1", oembedRouter(database));

  // Public-Database Mode verified daily SQLite snapshot downloads (/api/v1/public-db/*)
  app.use("/api/v1/public-db", publicOpenDataFeatureGuard, publicDbRouter(database));

  // Dynamic OpenGraph image preview generation (/api/v1/og/post/:id, /api/v1/og/package/:name, /api/v1/og/class/:name/:version/:className)
  app.use("/api/v1/og", ogRouter(database));

  // Dynamic XML Sitemaps & robots.txt (/sitemap.xml, /sitemaps/packages.xml, /sitemaps/classes.xml, /sitemaps/posts.xml, /robots.txt)
  app.use("/", sitemapsRouter(database));

  // AI Bot Markdown Mirrors & llms.txt (/posts/:id.md, /package/:name.md, /package/:name/classes/:className.md, /packages/llms.txt)
  app.use("/", markdownMirrorRouter(database));
  const resolveEmbedOriginFromRequest = (req: express.Request): string => {
    const configuredPublicUrl = process.env["PUBLIC_URL"]?.trim();
    if (configuredPublicUrl) {
      try {
        const parsed = new URL(configuredPublicUrl);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          return parsed.origin;
        }
      } catch {
        // Ignore malformed PUBLIC_URL
      }
    }
    const remoteAddr = req.socket?.remoteAddress || "";
    const trustedProxy = isIpTrustedProxy(remoteAddr);
    const rawProto = trustedProxy ? req.headers["x-forwarded-proto"] || req.protocol : req.protocol;
    const rawHost = trustedProxy ? req.headers["x-forwarded-host"] || req.headers.host : req.headers.host;
    const proto = String(rawProto || "http")
      .split(",")[0]!
      .trim()
      .toLowerCase();
    const safeProto = proto === "https" ? "https" : "http";
    const hostCandidate = String(rawHost || "localhost:3001")
      .split(",")[0]!
      .trim();
    const safeHost = /^[a-zA-Z0-9._:-]+$/.test(hostCandidate) ? hostCandidate : "localhost:3001";
    return `${safeProto}://${safeHost}`;
  };

  const serveEmbedBundle = (
    req: express.Request,
    res: express.Response,
    options: { format: "esm" | "iife"; immutable: boolean },
  ): void => {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", options.immutable ? "public, max-age=31536000, immutable" : "public, max-age=3600");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");

    const origin = resolveEmbedOriginFromRequest(req);
    const fileName = options.format === "iife" ? "modelscript-embed.iife.js" : "modelscript-embed.browser.js";
    const bundleCandidates = [
      path.resolve(API_ROOT, `../../packages/embed/dist/${fileName}`),
      path.resolve(API_ROOT, `node_modules/@modelscript/embed/dist/${fileName}`),
    ];
    for (const candidate of bundleCandidates) {
      try {
        if (fs.existsSync(candidate)) {
          const bundleSource = fs.readFileSync(candidate, "utf8");
          if (bundleSource) {
            const originBootstrap = `if(typeof globalThis!=="undefined"){globalThis.__MODELSCRIPT_EMBED_ORIGIN__=${JSON.stringify(origin)};}\n`;
            res.send(`${originBootstrap}${bundleSource}`);
            return;
          }
        }
      } catch {
        // Fall through to next candidate or standalone bundle fallback
      }
    }

    res.send(renderStandaloneEmbedBundle(origin));
  };

  const isValidEmbedBundleVersion = (rawVersion: unknown): boolean =>
    typeof rawVersion === "string" && /^[0-9]+(?:\.[0-9]+){0,2}(?:-[0-9A-Za-z.-]+)?$/.test(rawVersion);

  app.get("/static/embed.js", communitySocialFeatureGuard, (req, res) => {
    serveEmbedBundle(req, res, { format: "esm", immutable: false });
  });
  app.get("/static/embed.iife.js", communitySocialFeatureGuard, (req, res) => {
    serveEmbedBundle(req, res, { format: "iife", immutable: false });
  });
  app.get("/static/embed@:version.iife.js", communitySocialFeatureGuard, (req, res) => {
    if (!isValidEmbedBundleVersion(req.params["version"])) {
      res.status(404).send("Invalid embed bundle version");
      return;
    }
    serveEmbedBundle(req, res, { format: "iife", immutable: true });
  });
  app.get("/static/embed@:version.js", communitySocialFeatureGuard, (req, res) => {
    if (!isValidEmbedBundleVersion(req.params["version"])) {
      res.status(404).send("Invalid embed bundle version");
      return;
    }
    serveEmbedBundle(req, res, { format: "esm", immutable: true });
  });
  app.get("/static/solutions/:slug/index.html", communitySocialFeatureGuard, (req, res) => {
    const slug = String(req.params["slug"] || "simulink-linter");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(renderSolutionBundleHtml(slug));
  });
  app.get("/embed/solution/:slug", communitySocialFeatureGuard, (req, res) => {
    const slug = String(req.params["slug"] || "simulink-linter");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(renderSolutionBundleHtml(slug));
  });

  app.use("/api/v1/fmus", modelicaSimFeatureGuard, fmuRouter(fmuStorage));
  app.use("/api/v1/ifc", defaultApiLimiter, ifcRouter());
  app.use("/api/v1/biochem", defaultApiLimiter, biochemRouter());
  app.use("/api/v1/pscad", modelicaSimFeatureGuard, simulateRateLimiter, pscadRouter());
  app.use(
    "/api/v1/rlvr",
    mlArenaFeatureGuard,
    rlvrRouter({ storageDataDir: libraryStorage.dataDir, database: database.db }),
  );
  app.use("/api/v1/alm", digitalThreadFeatureGuard, almRouter());
  app.use("/git", gitRepositoriesFeatureGuard, gitServerRouter(database));
  const webPublicRoot = path.resolve(API_ROOT, "../web/public");
  app.use("/thumbnails", express.static(path.resolve(API_ROOT, "public/thumbnails")));
  app.use("/avatars", express.static(path.resolve(API_ROOT, "public/avatars")));
  app.use("/avatars", express.static(path.resolve(webPublicRoot, "avatars")));
  app.use("/banners", express.static(path.resolve(API_ROOT, "public/banners")));
  app.use("/banners", express.static(path.resolve(webPublicRoot, "banners")));
  const setSplatStaticHeaders = (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  };
  app.use(
    "/splats",
    setSplatStaticHeaders,
    express.static(path.resolve(API_ROOT, "public/splats"), { fallthrough: true }),
  );
  app.use(
    "/splats",
    setSplatStaticHeaders,
    express.static(path.resolve(webPublicRoot, "splats"), { fallthrough: true }),
  );
  app.use(
    "/uploads",
    (req, res, next) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      const lowerBase = path.basename(req.path || "").toLowerCase();
      if (lowerBase.endsWith(".pdf")) {
        res.setHeader("Content-Disposition", "inline");
        res.setHeader(
          "Content-Security-Policy",
          "default-src 'none'; script-src 'none'; object-src 'none'; style-src 'unsafe-inline'",
        );
      } else {
        res.setHeader("Content-Security-Policy", "sandbox");
      }
      next();
    },
    express.static(path.resolve(API_ROOT, "uploads")),
  );

  if (!isProductionEnv || isExplicitDevOverride) {
    app.use("/static-examples", express.static(path.resolve(API_ROOT, "../../packages/examples")));
  }

  const resolvePublicOrigin = (fallbackOrigin: string): string => {
    const configuredPublicUrl = process.env["PUBLIC_URL"]?.trim();
    if (configuredPublicUrl) {
      try {
        const parsed = new URL(configuredPublicUrl);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          return parsed.origin;
        }
      } catch {
        // Fallback when PUBLIC_URL is malformed
      }
    }
    return fallbackOrigin;
  };

  // ── RFC 9116 Security Disclosure (security.txt) ──
  const securityTxtHandler = (_req: express.Request, res: express.Response) => {
    const settings = database.getInstanceSettings();
    const instanceContact = settings.contactEmail?.trim();
    const contacts = ["Contact: mailto:security@modelscript.org"];
    if (instanceContact && instanceContact.toLowerCase() !== "security@modelscript.org") {
      contacts.push(`Contact: mailto:${instanceContact}`);
    }
    const securityOrigin = resolvePublicOrigin("https://modelscript.org");
    res
      .type("text/plain")
      .send(
        [
          "# ModelScript Security Disclosure",
          `# ${securityOrigin}/.well-known/security.txt`,
          ...contacts,
          "Expires: 2027-12-31T23:59:59.000Z",
          "Preferred-Languages: en",
          `Canonical: ${securityOrigin}/.well-known/security.txt`,
          "Policy: https://github.com/modelscript/modelscript/blob/main/SECURITY.md",
        ].join("\n") + "\n",
      );
  };
  app.get("/.well-known/security.txt", securityTxtHandler);
  app.get("/security.txt", securityTxtHandler);

  // ── Legal, Privacy & AGPLv3 § 13 Source Disclosure ──
  const legalHandler = (_req: express.Request, res: express.Response) => {
    const settings = database.getInstanceSettings();
    const brandName = settings.instanceName || "ModelScript Network";
    const edition: "ce" | "ee" | "fe" = isPublicDbModeEnabled() ? "fe" : isEnterpriseEditionActive() ? "ee" : "ce";
    const policyOrigin = resolvePublicOrigin("https://modelscript.net");

    res.json({
      name: brandName,
      poweredBy: "ModelScript",
      edition,
      deploymentModel: edition === "fe" ? "flagship" : edition === "ee" ? "corporate" : "federated",
      ...(settings.contactEmail ? { contactEmail: settings.contactEmail } : {}),
      license: "AGPL-3.0-or-later",
      enterpriseLicense: "LicenseRef-ModelScript-Enterprise",
      termsOfService: `${policyOrigin}/terms`,
      privacyPolicy: `${policyOrigin}/privacy`,
      cookiesPolicy: `${policyOrigin}/cookies`,
      trademarkPolicy: "https://modelscript.org/trademark",
      exportPolicy: "https://modelscript.org/security",
      securityPolicy: "https://modelscript.org/.well-known/security.txt",
      sourceCode: "https://github.com/modelscript/modelscript",
      agplNotice:
        "In compliance with GNU AGPLv3 Section 13, users interacting with the open-core components of this instance over a network may obtain the Corresponding Source code at the sourceCode URL above. Enterprise Edition subsystems under ee/ are governed by LicenseRef-ModelScript-Enterprise.",
    });
  };
  app.get("/legal", legalHandler);
  app.get("/api/v1/compliance/policy", legalHandler);

  // OpenAPI 3.1.0 specification endpoint (/api/v1/openapi.json)
  app.use("/api/v1", openapiRouter(app));

  // Health check
  app.get("/health", (_req, res) => {
    const historianEnabled = featureFlagService.isEnabled("timescaledb_historian");
    res.json({
      status: "ok",
      edition: isEnterpriseEditionActive() ? "ee" : "ce",
      mqtt: mqttClient ? "connected" : "unavailable",
      ...(historianEnabled ? { historian: dbPool ? "connected" : "unavailable" } : {}),
    });
  });

  // Unauthenticated readiness probe (available in both CE and EE)
  app.get("/health/ready", (_req, res) => {
    try {
      const dbOpen = database.isOpen();
      let dbLive = false;
      if (dbOpen) {
        const probeRow = database.db.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
        dbLive = probeRow?.ok === 1;
      }
      const migStatus =
        dbOpen && dbLive
          ? database.migrationRunner.getStatus(allMigrations)
          : { currentVersion: null, pendingCount: 0, checksumMatch: false };
      const settings = dbOpen && dbLive ? database.getInstanceSettings() : null;
      const isReady = dbOpen && dbLive && migStatus.pendingCount === 0;
      const historianEnabled = featureFlagService.isEnabled("timescaledb_historian");
      res.status(isReady ? 200 : 503).json({
        status: isReady ? "ready" : dbOpen && dbLive ? "degraded" : "unavailable",
        ready: isReady,
        edition: isEnterpriseEditionActive() ? "ee" : "ce",
        instanceName: settings?.instanceName || "ModelScript Network",
        federationMode: settings?.federationMode || "open",
        maintenanceLevel: settings?.maintenanceLevel || "off",
        database: {
          open: dbOpen && dbLive,
          schemaVersion: migStatus.currentVersion,
          pendingMigrations: migStatus.pendingCount,
          checksumMatch: migStatus.checksumMatch,
        },
        mqtt: mqttClient ? "connected" : "unavailable",
        ...(historianEnabled ? { historian: dbPool ? "connected" : "unavailable" } : {}),
        timestamp: new Date().toISOString(),
      });
    } catch (err: unknown) {
      const safeError =
        process.env["NODE_ENV"] === "production"
          ? "Service unavailable"
          : err instanceof Error
            ? err.message
            : "Readiness check failed";
      res.status(503).json({
        status: "unavailable",
        ready: false,
        edition: isEnterpriseEditionActive() ? "ee" : "ce",
        error: safeError,
        timestamp: new Date().toISOString(),
      });
    }
  });

  // Prometheus scrape endpoint (/metrics)
  app.get("/metrics", (req, res) => {
    const metricsToken = (process.env["METRICS_TOKEN"] || "").trim();
    if (metricsToken.length > 0) {
      const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
      const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const expectedBuf = Buffer.from(metricsToken, "utf8");
      const providedBuf = Buffer.from(provided, "utf8");
      if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
    } else {
      const clientIp = extractMetricsClientIp(req);
      if (!isMetricsClientAllowed(clientIp)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
    }

    const mem = process.memoryUsage();
    let dbUp = 0;
    try {
      if (database.isOpen()) {
        const probeRow = database.db.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
        dbUp = probeRow?.ok === 1 ? 1 : 0;
      }
    } catch {
      dbUp = 0;
    }

    const lines = [
      "# HELP modelscript_http_requests_total Total number of HTTP requests handled.",
      "# TYPE modelscript_http_requests_total counter",
      `modelscript_http_requests_total ${httpMetrics.totalRequests}`,
      "# HELP modelscript_http_errors_4xx_total Total number of HTTP 4xx responses.",
      "# TYPE modelscript_http_errors_4xx_total counter",
      `modelscript_http_errors_4xx_total ${httpMetrics.clientErrors4xx}`,
      "# HELP modelscript_http_errors_5xx_total Total number of HTTP 5xx responses.",
      "# TYPE modelscript_http_errors_5xx_total counter",
      `modelscript_http_errors_5xx_total ${httpMetrics.serverErrors5xx}`,
      "# HELP modelscript_http_request_duration_ms_sum Cumulative HTTP request duration in milliseconds.",
      "# TYPE modelscript_http_request_duration_ms_sum counter",
      `modelscript_http_request_duration_ms_sum ${httpMetrics.durationMsSum}`,
      "# HELP modelscript_http_request_duration_ms_count Total count of timed HTTP requests.",
      "# TYPE modelscript_http_request_duration_ms_count counter",
      `modelscript_http_request_duration_ms_count ${httpMetrics.durationMsCount}`,
      "# HELP modelscript_process_uptime_seconds Process uptime in seconds.",
      "# TYPE modelscript_process_uptime_seconds gauge",
      `modelscript_process_uptime_seconds ${process.uptime()}`,
      "# HELP modelscript_process_resident_memory_bytes Resident set size in bytes.",
      "# TYPE modelscript_process_resident_memory_bytes gauge",
      `modelscript_process_resident_memory_bytes ${mem.rss}`,
      "# HELP modelscript_process_heap_used_bytes V8 heap used in bytes.",
      "# TYPE modelscript_process_heap_used_bytes gauge",
      `modelscript_process_heap_used_bytes ${mem.heapUsed}`,
      "# HELP modelscript_database_up Whether the SQLite library database is open and responsive (1 = up, 0 = down).",
      "# TYPE modelscript_database_up gauge",
      `modelscript_database_up ${dbUp}`,
      "",
    ];

    res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    res.status(200).send(lines.join("\n"));
  });

  // ── npm-compatible registry (mounted at /api/v1/npm and root fallback) ──
  const mountedNpmCompatRouter = npmCompatRouter(database, libraryStorage);
  app.use("/api/v1/npm", mountedNpmCompatRouter);

  // ── Integrated VS Code Web IDE Workbench, Extensions, Models & User Languages ──
  app.use(ideWorkbenchRouter(database, heavyVscodeIdeFeatureGuard));

  // ── Enterprise Intranet Appliance & Unified Static Web, Docs & IDE Serving ──
  const staticWebDir =
    process.env["STATIC_WEB_DIR"] ||
    (process.env["ENTERPRISE_APPLIANCE"] === "true" ? path.resolve(API_ROOT, "../web/dist") : undefined);
  const staticIdeDir =
    process.env["STATIC_IDE_DIR"] ||
    (process.env["ENTERPRISE_APPLIANCE"] === "true" ? path.resolve(API_ROOT, "../ide/dist") : undefined);
  const staticDocsDir = process.env["STATIC_DOCS_DIR"] || undefined;

  if (staticIdeDir && fs.existsSync(staticIdeDir)) {
    app.use("/studio", express.static(staticIdeDir));
  }

  if (staticDocsDir && fs.existsSync(staticDocsDir)) {
    const resolvedDocsRoot = path.resolve(staticDocsDir);
    app.use("/docs", express.static(resolvedDocsRoot, { extensions: ["html"] }));

    const docsPrefixes = [
      "/guide",
      "/architecture",
      "/algorithms",
      "/cli",
      "/languages",
      "/reference",
      "/industries",
      "/modelscript",
      "/pricing",
      "/trademark",
      "/llms.txt",
      "/llms-full.txt",
      "/sitemap.xml",
      "/hashmap.json",
      "/modelscript-reference-manual.pdf",
    ];

    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        next();
        return;
      }
      if (
        req.path === "/" &&
        (process.env["SERVE_DOCS_AT_ROOT"] === "true" || !staticWebDir || !fs.existsSync(staticWebDir))
      ) {
        const rootDocIndex = path.join(resolvedDocsRoot, "index.html");
        if (fs.existsSync(rootDocIndex)) {
          res.sendFile(rootDocIndex);
          return;
        }
      }
      const matchesDocRoute = docsPrefixes.some((p) => req.path === p || req.path.startsWith(p + "/"));
      const isDocAsset = req.path.startsWith("/assets/") || req.path.startsWith("/vp-icons/");
      if (!matchesDocRoute && !isDocAsset) {
        next();
        return;
      }

      const relReq = path
        .normalize(req.path)
        .replace(/^(\.\.[/\\])+/, "")
        .replace(/^[/\\]+/, "");
      const candidates = [
        path.resolve(resolvedDocsRoot, relReq),
        path.resolve(resolvedDocsRoot, `${relReq}.html`),
        path.resolve(resolvedDocsRoot, relReq, "index.html"),
      ];
      for (const candidate of candidates) {
        const rel = path.relative(resolvedDocsRoot, candidate);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
          continue;
        }
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          res.sendFile(candidate);
          return;
        }
      }
      if (isDocAsset && (!staticWebDir || !fs.existsSync(staticWebDir))) {
        res.status(404).end();
        return;
      }
      next();
    });
  }

  // Block automated credential/dotfile/PHP scanner probes (/.env, /.git/config, /live/.env, /.env.swp, /wp-login.php)
  // on non-API/non-Git routes so they receive an immediate 404 rather than falling through to SPA index.html (200 OK).
  const blockedScannerProbePattern =
    /(?:^|\/)\.(?!well-known(?:\/|$))[^/]*|\.(?:php|asp|aspx|jsp|cgi|env|swp|swo|bak)(?:\/|$)|^\/(?:wp-admin|wp-login(?:\.php)?|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma|adminer)(?:\/|$)/i;
  app.use((req, res, next) => {
    if (
      req.path.startsWith("/api/") ||
      req.path.startsWith("/git/") ||
      req.path.startsWith("/.well-known/") ||
      req.path.startsWith("/-/")
    ) {
      next();
      return;
    }
    let decodedPath = req.path;
    try {
      decodedPath = decodeURIComponent(req.path);
    } catch {
      res.status(400).json({ error: "Malformed request URI" });
      return;
    }
    if (blockedScannerProbePattern.test(decodedPath)) {
      res.status(404).end();
      return;
    }
    next();
  });

  if (staticWebDir && fs.existsSync(staticWebDir)) {
    app.use(express.static(staticWebDir, { dotfiles: "deny" }));

    const indexPath = path.join(staticWebDir, "index.html");
    let cachedIndexHtml: string | null = null;
    try {
      if (fs.existsSync(indexPath)) {
        cachedIndexHtml = fs.readFileSync(indexPath, "utf8");
      }
    } catch {
      cachedIndexHtml = null;
    }

    // Client-side SPA routing fallback for unmatched non-API routes
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        next();
        return;
      }
      if (
        req.path.startsWith("/assets/") ||
        req.path.startsWith("/vp-icons/") ||
        blockedScannerProbePattern.test(req.path)
      ) {
        res.status(404).end();
        return;
      }
      if (
        req.path.startsWith("/api") ||
        req.path.startsWith("/.well-known") ||
        req.path.startsWith("/git") ||
        req.path.startsWith("/thumbnails") ||
        req.path.startsWith("/avatars") ||
        req.path.startsWith("/banners") ||
        req.path.startsWith("/uploads") ||
        req.path.startsWith("/health") ||
        req.path.startsWith("/legal") ||
        req.path.startsWith("/projects") ||
        req.path.startsWith("/nodeinfo") ||
        req.path.startsWith("/actor") ||
        req.path.startsWith("/users/") ||
        req.path.startsWith("/vscode") ||
        req.path.startsWith("/static/") ||
        req.path.startsWith("/docs") ||
        req.path.startsWith("/-/") ||
        req.path.includes("/-/") ||
        (/^\/@[^/]+\/[^/]+(?:\/|$)/.test(req.path) && !/^\/@[^/]+\/(?:status|followers|following)\b/.test(req.path))
      ) {
        next();
        return;
      }
      if (cachedIndexHtml !== null) {
        try {
          const meta = resolveSeoMetadata(req, database);
          const injectedHtml = injectSeoIntoHtml(cachedIndexHtml, meta);
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.send(injectedHtml);
        } catch {
          res.sendFile(indexPath);
        }
      } else {
        next();
      }
    });
  }

  // Dynamic SEO & OpenGraph HTML fallback for SPA routes (e.g. in test environments without staticWebDir)
  const defaultBaseHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>ModelScript Network</title>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>`;

  if (!staticWebDir || !fs.existsSync(staticWebDir)) {
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      if (!req.accepts("html")) return next();
      const safePath = req.path || "";
      if (
        /^\/(?:posts|p)\/\d+/.test(safePath) ||
        /^\/packages?\/(@[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+|[a-zA-Z0-9_.-]+)/.test(safePath) ||
        /^\/(?:@|u\/)[a-zA-Z0-9_.-]+/.test(safePath) ||
        safePath === "/" ||
        safePath === ""
      ) {
        try {
          const meta = resolveSeoMetadata(req, database);
          const injectedHtml = injectSeoIntoHtml(defaultBaseHtml, meta);
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.send(injectedHtml);
          return;
        } catch {
          // fall through
        }
      }
      next();
    });
  }

  // ── Root npm registry fallback (for legacy npm clients using registry root) ──
  app.use("/", mountedNpmCompatRouter);

  // ── JSON 404 fallback for unmatched /api/* routes ──
  app.use("/api", (req, res) => {
    res.status(404).json({ error: `API route not found: ${req.method} ${req.originalUrl}` });
  });

  // ── Global Express 5 JSON Error Handler ──
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const errObj = err as { status?: number; statusCode?: number; type?: string; message?: string } | null;
    const status =
      typeof errObj?.status === "number"
        ? errObj.status
        : typeof errObj?.statusCode === "number"
          ? errObj.statusCode
          : errObj?.type === "entity.too.large"
            ? 413
            : errObj?.type === "entity.parse.failed"
              ? 400
              : 500;
    const isClientError = status >= 400 && status < 500;
    const message =
      isClientError && errObj?.message
        ? errObj.message
        : process.env["NODE_ENV"] === "production"
          ? "Internal server error"
          : errObj?.message || "Internal server error";

    const requestId = req.requestId || (res.locals["requestId"] as string | undefined);
    if (status >= 500) {
      if (process.env["NODE_ENV"] === "production") {
        console.error(
          JSON.stringify({
            level: "error",
            type: "http_error",
            timestamp: new Date().toISOString(),
            requestId,
            method: req.method,
            path: sanitizeUrlForLog(req.originalUrl || req.url || req.path),
            statusCode: status,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      } else {
        console.error(`[API Error] [${requestId ?? "-"}] ${req.method} ${req.originalUrl}:`, err);
      }
    }
    res.status(status).json({ error: message, ...(requestId ? { requestId } : {}) });
  });

  return app;
}
