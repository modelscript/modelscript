// SPDX-License-Identifier: AGPL-3.0-or-later

import type Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { SqliteMigrationRunner, allMigrations } from "../../migrations/index.js";
import type { AnalyticsBuffer } from "../../services/analytics-buffer.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import {
  attachSecondaryDbCloseHook,
  dropMultiDbAttachedViews as dropMultiDbAttachedViewsHelper,
  ensureOpenAlexDbFile,
  openOpenAlexDatabase,
  openPrimaryDatabase,
  openSecondaryDatabases,
  reconcileDatabaseSchema,
  resetDevDatabase,
  resolveDefaultDbDir,
  setupMultiDbAttached as setupMultiDbAttachedHelper,
} from "../init/index.js";
import type {
  ActivityPubPostRepository,
  AdminRepository,
  ApiTokenRepository,
  BackupRepository,
  BillingRepository,
  BotOAuthRepository,
  BtxRepository,
  DiscoveryFeedRepository,
  EmailConfigRepository,
  FederationRepository,
  InstanceAdminRepository,
  JobsRepository,
  LibraryRegistryRepository,
  ManufacturingCapabilityRepository,
  MemoryRepository,
  ModelsAndRunsRepository,
  ModerationSafetyRepository,
  PackageRepository,
  RecipeDebugRepository,
  ReferencesRepository,
  ReferralRepository,
  RlhfArenaRepository,
  ScholarlyCitationRepository,
  SocialRepository,
  SpaceRepository,
  Sysml2Repository,
  TwinTemplateRepository,
  UserLifecycleRepository,
  UserRepository,
} from "../repositories/index.js";

export function normalizeUtcTimestamp(ts?: string | number | Date | null): string {
  if (!ts) return new Date().toISOString();
  if (ts instanceof Date) return ts.toISOString();
  if (typeof ts === "number") return new Date(ts).toISOString();
  const trimmed = String(ts).trim();
  if (!trimmed) return new Date().toISOString();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(trimmed)) {
    return trimmed.replace(" ", "T") + "Z";
  }
  return trimmed;
}

/**
 * Core SQLite connection, multi-database partitioning, migration runner, and lifecycle management
 * for {@link LibraryDatabase}.
 */
export abstract class LibraryDatabaseCore {
  readonly #db: Database.Database;
  readonly #dbPath: string;
  #openalexDb: Database.Database | null = null;
  readonly #openalexDbPath: string;
  readonly #auditDb: Database.Database | null = null;
  readonly #auditDbPath: string | null = null;
  readonly #analyticsDb: Database.Database | null = null;
  readonly #analyticsDbPath: string | null = null;
  readonly #isMultiDb: boolean = false;
  readonly #runner: SqliteMigrationRunner;

  abstract readonly referrals: ReferralRepository;
  abstract readonly users: UserRepository;
  abstract readonly userLifecycle: UserLifecycleRepository;
  abstract readonly botOAuth: BotOAuthRepository;
  abstract readonly packages: PackageRepository;
  abstract readonly billing: BillingRepository;
  abstract readonly federation: FederationRepository;
  abstract readonly activityPubPosts: ActivityPubPostRepository;
  abstract readonly admin: AdminRepository;
  abstract readonly sysml2: Sysml2Repository;
  abstract readonly apiTokens: ApiTokenRepository;
  abstract readonly spaces: SpaceRepository;
  abstract readonly jobs: JobsRepository;
  abstract readonly twinTemplates: TwinTemplateRepository;
  abstract readonly moderationSafety: ModerationSafetyRepository;
  abstract readonly social: SocialRepository;
  abstract readonly discoveryFeed: DiscoveryFeedRepository;
  abstract readonly libraryRegistry: LibraryRegistryRepository;
  abstract readonly manufacturing: ManufacturingCapabilityRepository;
  abstract readonly instanceAdmin: InstanceAdminRepository;
  abstract readonly emailConfig: EmailConfigRepository;
  abstract readonly scholarlyCitations: ScholarlyCitationRepository;
  abstract readonly backups: BackupRepository;
  abstract readonly btx: BtxRepository;
  abstract readonly memory: MemoryRepository;
  abstract readonly recipeDebug: RecipeDebugRepository;
  abstract readonly modelsAndRuns: ModelsAndRunsRepository;
  abstract readonly references: ReferencesRepository;
  abstract readonly rlhfArena: RlhfArenaRepository;
  abstract readonly analyticsBuffer: AnalyticsBuffer;

  constructor(dbDir?: string) {
    const dir = dbDir ?? resolveDefaultDbDir();
    const dbPath = dir.endsWith(".db") ? dir : path.join(dir, "modelscript.db");
    const parentDir = dir.endsWith(".db") ? path.dirname(dir) : dir;
    this.#dbPath = dbPath;

    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    this.#openalexDbPath = ensureOpenAlexDbFile(parentDir);

    this.#db = openPrimaryDatabase(dbPath, {
      onInvalidateAuditCache: () => this.instanceAdmin?.clearAuditChainCache(),
      onInvalidateSettingsCache: () => this.instanceAdmin?.clearInstanceSettingsCache(),
    });

    const disableSecondaryDbs = isPublicDbModeEnabled() && process.env["MSX_DISABLE_AUDIT_DB"] !== "false";
    const isMultiDb = !disableSecondaryDbs && process.env["MSX_MULTI_DB"] !== "false";
    this.#isMultiDb = isMultiDb;

    if (isMultiDb) {
      const secondary = openSecondaryDatabases({
        parentDir,
        onInvalidateAuditCache: () => this.instanceAdmin?.clearAuditChainCache(),
      });
      this.#auditDb = secondary.auditDb;
      this.#auditDbPath = secondary.auditDbPath;
      this.#analyticsDb = secondary.analyticsDb;
      this.#analyticsDbPath = secondary.analyticsDbPath;

      attachSecondaryDbCloseHook(this.#db, () => ({
        auditDb: this.#auditDb,
        analyticsDb: this.#analyticsDb,
        openalexDb: this.#openalexDb,
      }));
    }

    this.#runner = new SqliteMigrationRunner(this.#db, dbPath, {
      onBeforeMigration: () => this.dropMultiDbAttachedViews(),
      onAfterMigration: () => this.setupMultiDbAttached(),
    });
    this.#runner.runPendingSync(allMigrations);
  }

  invalidateLibraryDiscoveryCache(): void {
    this.libraryRegistry?.invalidateDiscoveryCache();
  }

  get db(): Database.Database {
    return this.#db;
  }

  transaction<T>(fn: () => T): T {
    return this.#db.transaction(fn)();
  }

  get dbPath(): string {
    return this.#dbPath;
  }

  #getOpenAlexDb(): Database.Database {
    if (!this.#openalexDb) {
      this.#openalexDb = openOpenAlexDatabase(this.#openalexDbPath);
    }
    return this.#openalexDb;
  }

  get openalexDb(): Database.Database {
    return this.#getOpenAlexDb();
  }

  get openalexDbPath(): string {
    return this.#openalexDbPath;
  }

  get auditDb(): Database.Database | null {
    return this.#auditDb;
  }

  get auditDbPath(): string | null {
    return this.#auditDbPath;
  }

  get analyticsDb(): Database.Database | null {
    return this.#analyticsDb;
  }

  get analyticsDbPath(): string | null {
    return this.#analyticsDbPath;
  }

  get isMultiDb(): boolean {
    return this.#isMultiDb;
  }

  get dbDir(): string {
    return path.dirname(this.#dbPath);
  }

  get migrationRunner(): SqliteMigrationRunner {
    return this.#runner;
  }

  isOpen(): boolean {
    return this.#db.open;
  }

  clearUserTopicsCache(): void {
    this.userLifecycle.clearUserTopicsCache();
  }

  dropMultiDbAttachedViews(): void {
    dropMultiDbAttachedViewsHelper(this.#db, this.#isMultiDb);
  }

  resetDevData() {
    resetDevDatabase({
      db: this.#db,
      openalexDb: this.#openalexDb,
      auditDb: this.#auditDb,
      analyticsDb: this.#analyticsDb,
      runner: this.#runner,
      onBeforeReset: () => {
        this.analyticsBuffer?.clear();
        this.instanceAdmin.clearCaches();
        this.invalidateLibraryDiscoveryCache();
        this.userLifecycle.clearUserTopicsCache();
        this.dropMultiDbAttachedViews();
      },
      onAfterMigrations: () => {
        this.reconcileSchema();
      },
    });
  }

  setupMultiDbAttached(): void {
    setupMultiDbAttachedHelper(this.#db, {
      isMultiDb: this.#isMultiDb,
      auditDbPath: this.#auditDbPath,
      analyticsDbPath: this.#analyticsDbPath,
    });
  }

  protected reconcileSchema(): void {
    reconcileDatabaseSchema(this.#db, {
      isMultiDb: this.#isMultiDb,
      setupMultiDbAttached: () => this.setupMultiDbAttached(),
      setDistTag: (packageId, tag, version) => this.libraryRegistry.setDistTag(packageId, tag, version),
    });
  }

  close(): void {
    if (this.analyticsBuffer) {
      this.analyticsBuffer.stop();
      this.analyticsBuffer.flushSync();
    }
    try {
      if (this.#openalexDb && this.#openalexDb.open) {
        this.#openalexDb.close();
      }
    } catch {
      // Best-effort OpenAlex DB close on shutdown
    }
    try {
      this.#auditDb?.close();
    } catch {
      // Best-effort audit DB close on shutdown
    }
    try {
      this.#analyticsDb?.close();
    } catch {
      // Best-effort analytics DB close on shutdown
    }
    this.#db.close();
  }
}
