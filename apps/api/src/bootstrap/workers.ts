// SPDX-License-Identifier: AGPL-3.0-or-later

import { getStdlibsByPack, type StdlibPackId } from "@modelscript/exchange/catalog";
import type express from "express";

import type { LibraryDatabase } from "../database.js";
import { type JobQueue, reconcilePendingJobs } from "../jobs.js";
import { seedScriptsAndTemplates } from "../seed-scripts.js";
import { seedManufacturingCatalog, seedPolyglotSocialData, seedPolyglotUsers } from "../seed/index.js";
import { defaultArchiveQueue } from "../services/archive-queue.js";
import type { FeatureFlagService } from "../services/feature-flag-service.js";
import { FederationWorker } from "../services/federation-worker.js";
import { defaultGitHubSponsorsQuotaService } from "../services/hpc/github-sponsors-quota.js";
import { resolveOfacConfig, syncOfacFromTreasury } from "../services/ofac/index.js";
import { preloadOpenAlexS3Slice } from "../services/openalex.js";
import type { LibraryStorage } from "../storage.js";
import { logger } from "../util/logger.js";
import { PeriodicWorker } from "../util/periodic-worker.js";
import { isPublicDbModeEnabled, resolvePublicDbIntervalHours, verifyPublicDbSafety } from "../util/public-db-mode.js";
import { seedInitialAdmin } from "../util/seed-admin.js";
import { seedPrepackagedLibraries } from "../util/seed-examples.js";
import { seedMlArenaDemoData } from "../util/seed-ml-arena.js";
import { isFederationDisabled, isStrictAirgapEnv, resolveTierPreset } from "../util/tier-presets.js";

export interface BootstrapWorkersOptions {
  app: express.Express;
  database: LibraryDatabase;
  libraryStorage: LibraryStorage;
  jobQueue: JobQueue;
  featureFlagService: FeatureFlagService;
  seedStdlibOnBoot?: boolean | undefined;
  preloadOpenAlex?: boolean | undefined;
  enableWorkers?: boolean | undefined;
}

export interface BootstrapWorkersResult {
  federationWorker: FederationWorker;
  isProductionEnv: boolean;
  isExplicitDevOverride: boolean;
}

/**
 * Runs boot-time admin/stdlib/dev seeding, public-DB safety audit, job queue reconciliation,
 * OpenAlex S3 slice preloading, `/api/v1/dev/reset`, and registers the periodic background workers
 * (preserving `app.locals` worker stop hooks used by `main.ts`).
 */
export function bootstrapWorkersAndSeeding(opts: BootstrapWorkersOptions): BootstrapWorkersResult {
  const { app, database, libraryStorage, jobQueue, featureFlagService } = opts;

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
          logger.info(
            `Bootstrapped initial admin account '${res.username}'${
              res.presetApplied ? ` with preset '${res.presetApplied}'` : ""
            }.`,
            { component: "AdminSeed", username: res.username, presetApplied: res.presetApplied },
          );
          if (res.generatedPassword) {
            logger.warn(
              "NOTICE: Initial admin password was auto-generated because ADMIN_INIT_PASSWORD was not set (redacted from logs). Set ADMIN_INIT_PASSWORD on a fresh database or reset via admin recovery to obtain credentials.",
              { component: "AdminSeed" },
            );
          }
        }
      })
      .catch((err) => {
        logger.error("Failed to bootstrap admin", { component: "AdminSeed", error: err });
      });
  }

  const activePreset = resolveTierPreset(
    process.env["MODELSCRIPT_TIER"] || process.env["DEPLOYMENT_PRESET"] || process.env["MSX_SETUP_PRESET"],
  );

  if (isPublicDbModeEnabled()) {
    const publicDbReport = verifyPublicDbSafety(database.db);
    if (!publicDbReport.ok) {
      logger.error(`Boot schema/data audit failed with ${publicDbReport.violations.length} violation(s).`, {
        component: "PublicDbMode",
        violationCount: publicDbReport.violations.length,
      });
      for (const violation of publicDbReport.violations) {
        logger.error(`Boot schema/data audit violation: ${violation.reason}`, {
          component: "PublicDbMode",
          reason: violation.reason,
        });
      }
      if (process.env["MSX_PUBLIC_DB_STRICT"] === "true" || process.env["NODE_ENV"] === "production") {
        throw new Error(
          `Refusing to boot with MSX_EDITION=fe due to ${publicDbReport.violations.length} privacy/secret violation(s).`,
        );
      }
    } else {
      logger.info("Boot schema/data audit passed (0 violations).", { component: "PublicDbMode" });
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
      logger.error("Failed to pre-seed bundled standard libraries", { component: "StdlibSeed", error: err });
    });
  }

  // Boot-time reconciliation: re-enqueue any published package releases lacking indexed classes/symbols
  if (process.env["NODE_ENV"] !== "test" && shouldEnableWorkers) {
    void reconcilePendingJobs(database, libraryStorage, jobQueue)
      .then((res) => {
        if (res.enqueued.length > 0) {
          logger.info(
            `Boot reconciliation re-enqueued ${res.enqueued.length} unindexed package release(s): ${res.enqueued.join(", ")}`,
            { component: "JobQueue", enqueuedCount: res.enqueued.length, enqueued: res.enqueued },
          );
        }
      })
      .catch((err) => {
        logger.error("Boot reconciliation failed", { component: "JobQueue", error: err });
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
          logger.info(`Local catalog already populated (${res.totalWorks} works).`, {
            component: "OpenAlex",
            totalWorks: res.totalWorks,
          });
        } else {
          logger.info(
            `Preloaded first slice (${res.importedCount} works in ${res.durationMs}ms) from ${res.fromCache ? "cache" : "S3"}.`,
            {
              component: "OpenAlex",
              importedCount: res.importedCount,
              durationMs: res.durationMs,
              fromCache: res.fromCache,
            },
          );
        }
      })
      .catch((err) => {
        logger.warn("Failed to preload OpenAlex slice on boot", {
          component: "OpenAlex",
          error: err instanceof Error ? err.message : err,
        });
      });
  }

  if (allowDevSeeding || isExplicitDevSeed) {
    logger.info("Development mode detected. Running auto-seeding...", { component: "DevServer" });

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
          logger.error("Failed to seed dev catalog", { component: "DevServer", error: err });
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
      logger.info("Resetting database and re-seeding...", {
        component: "DevServer",
        requestId: _req.requestId,
      });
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
        logger.error("Failed to reset dev data", {
          component: "DevServer",
          requestId: _req.requestId,
          error: err,
        });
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
          const { processRssFeeds } = await import("../util/rss-worker.js");
          await processRssFeeds(database);
        },
      });
      rssWorker.start();
      periodicWorkers.push(rssWorker);

      const ofacConfig = resolveOfacConfig();
      if (ofacConfig.pollEnabled) {
        const ofacSyncWorker = new PeriodicWorker({
          name: "OfacSyncWorker",
          intervalMs: ofacConfig.pollIntervalMs,
          shouldSkip: isMaintenance,
          runImmediately: true,
          task: async () => {
            if (!database.isOpen()) return;
            await syncOfacFromTreasury(database.getRawSqliteDb(), {
              config: ofacConfig,
              throwOnError: false,
            });
          },
        });
        ofacSyncWorker.start();
        periodicWorkers.push(ofacSyncWorker);
      }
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
          logger.info(`Purged ${deletedCount} expired audit/operational log records (> 30 days retention policy).`, {
            component: "LogRetentionWorker",
            deletedCount,
          });
        }
        const { removedCount } = defaultArchiveQueue.cleanupExpiredArchives();
        if (removedCount > 0) {
          logger.info(`Cleaned up ${removedCount} expired data archive files (> 24h TTL).`, {
            component: "ArchiveRetentionWorker",
            removedCount,
          });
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
          logger.info(
            `Created scheduled SQLite snapshot '${snapshot.fileName}' (${snapshot.sizeBytes} bytes, pruned ${pruned.deletedCount} older backups).`,
            {
              component: "AutoBackupWorker",
              fileName: snapshot.fileName,
              sizeBytes: snapshot.sizeBytes,
              prunedCount: pruned.deletedCount,
            },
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
        shouldSkip: () => !database.isOpen() || !featureFlagService.isEnabled("public_open_data"),
        runImmediately:
          process.env["MSX_PUBLIC_DB_SNAPSHOT_ON_BOOT"] === "true" && featureFlagService.isEnabled("public_open_data"),
        task: async () => {
          const intervalHours = resolvePublicDbIntervalHours();
          const snapshots = database.listPublicDbSnapshots();
          const latestAt = snapshots[0]?.createdAt ? new Date(snapshots[0].createdAt).getTime() : 0;
          const elapsedHours = (Date.now() - latestAt) / (1000 * 60 * 60);
          if (!latestAt || elapsedHours >= intervalHours) {
            const snapshot = await database.createPublicDbSnapshotAsync("daily");
            logger.info(
              `Published verified public snapshot '${snapshot.fileName}' (${snapshot.sizeBytes} bytes, sha256=${snapshot.sha256.slice(0, 12)}...).`,
              {
                component: "PublicDbSnapshotWorker",
                fileName: snapshot.fileName,
                sizeBytes: snapshot.sizeBytes,
                sha256Prefix: snapshot.sha256.slice(0, 12),
              },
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
      import("../services/bot-mention-worker.js")
        .then(({ BotMentionWorker }) => {
          const botWorker = new BotMentionWorker(database);
          botWorker.start(2000);
          app.locals["botMentionWorker"] = botWorker;
        })
        .catch((err) => {
          logger.error("Failed to start BotMentionWorker", { component: "BotMentionWorker", error: err });
        });
    }
  }

  return {
    federationWorker,
    isProductionEnv,
    isExplicitDevOverride,
  };
}
