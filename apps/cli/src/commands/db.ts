// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import type { ApiPaths } from "../generated/api-types.js";
import { ApiError, apiRequest, normalizeApiUrl, verifyAdminSudo } from "../util/api-client.js";
import { getToken } from "../util/auth.js";

interface SupportPreflightCheck {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
  remediation?: string | undefined;
}

interface SupportPreflightReport {
  readyForProduction: boolean;
  checks: SupportPreflightCheck[];
}

interface DbArgs {
  action?: string | undefined;
  dryRun?: boolean | undefined;
  skipBackup?: boolean | undefined;
  label?: string | undefined;
  file?: string | undefined;
  keep?: number | undefined;
  apiUrl?: string | undefined;
  db?: string | undefined;
  sudoToken?: string | undefined;
  sudoPassword?: string | undefined;
}

interface MigrationRecord {
  name: string;
  applied_at: string;
  execution_ms: number;
}

interface MigrationRunnerInstance {
  getStatus: (migrations: unknown[]) => {
    currentVersion: string | null;
    applied: MigrationRecord[];
    pending: { name: string }[];
  };
  runPending: (
    migrations: unknown[],
    options?: { skipBackup?: boolean },
  ) => Promise<{
    appliedCount: number;
    backupPath?: string;
  }>;
  rollbackLast: (
    migrations: unknown[],
    options?: { skipBackup?: boolean },
  ) => Promise<{
    rolledBack?: string;
    backupPath?: string;
  }>;
  verifyIntegrity: () => {
    foreignKeysOk: boolean;
    integrityOk: boolean;
  };
}

interface MigrationModule {
  SqliteMigrationRunner: new (db: unknown, dbPath?: string) => MigrationRunnerInstance;
  allMigrations: Array<{ name: string }>;
}

function useColor(): boolean {
  return Boolean(process.stdout.isTTY && !process.env["NO_COLOR"]);
}

const c = {
  bold: (s: string) => (useColor() ? `\x1b[1m${s}\x1b[0m` : s),
  green: (s: string) => (useColor() ? `\x1b[32m${s}\x1b[0m` : s),
  red: (s: string) => (useColor() ? `\x1b[31m${s}\x1b[0m` : s),
  yellow: (s: string) => (useColor() ? `\x1b[33m${s}\x1b[0m` : s),
  blue: (s: string) => (useColor() ? `\x1b[34m${s}\x1b[0m` : s),
  dim: (s: string) => (useColor() ? `\x1b[2m${s}\x1b[0m` : s),
};

async function loadApiMigrations(): Promise<MigrationModule> {
  const candidates = [
    new URL("../../../api/src/migrations/index.js", import.meta.url).href,
    new URL("../../../api/dist/migrations/index.js", import.meta.url).href,
    path.resolve(process.cwd(), "apps/api/src/migrations/index.ts"),
    path.resolve(process.cwd(), "apps/api/dist/migrations/index.js"),
  ];

  for (const candidate of candidates) {
    try {
      const mod = (await import(candidate)) as Partial<MigrationModule>;
      if (mod && (mod.SqliteMigrationRunner || mod.allMigrations)) {
        return mod as MigrationModule;
      }
    } catch {
      // try next
    }
  }
  throw new Error("Unable to locate @modelscript/api migrations module.");
}

async function handleOfflineDb(args: ArgumentsCamelCase<DbArgs>): Promise<void> {
  const dbFile = path.resolve(process.cwd(), args.db!);
  if (!fs.existsSync(dbFile) && args.action !== "upgrade") {
    console.error(c.red(`Database file not found: ${dbFile}`));
    process.exit(1);
  }

  if (args.action === "upgrade" && args.dryRun && !fs.existsSync(dbFile)) {
    const { allMigrations } = await loadApiMigrations();
    console.log(c.bold(`Performing offline database upgrade on ${dbFile}...`));
    console.log(c.yellow(`[Dry-Run] ${allMigrations.length} migration(s) are pending and would be applied:`));
    for (const m of allMigrations) {
      console.log(`  ${c.yellow("•")} ${m.name}`);
    }
    return;
  }

  const dbDir = path.dirname(dbFile);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const Database = (await import("better-sqlite3")).default;
  const db = new Database(dbFile);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  const { SqliteMigrationRunner, allMigrations } = await loadApiMigrations();
  const runner = new SqliteMigrationRunner(db, dbFile);
  const action = args.action;

  if (action === "status") {
    const status = runner.getStatus(allMigrations);
    console.log(c.bold(`\nModelScript Offline Database Status (${dbFile}):`));
    console.log(
      `  Current Schema Version: ${status.currentVersion ? c.green(status.currentVersion) : c.yellow("none (uninitialized)")}`,
    );
    console.log(`  Applied Migrations:     ${c.bold(String(status.applied.length))}`);
    console.log(
      `  Pending Migrations:     ${status.pending.length > 0 ? c.yellow(String(status.pending.length)) : c.green("0 (up to date)")}\n`,
    );

    if (status.applied.length > 0) {
      console.log(c.bold("Applied History:"));
      for (const m of status.applied) {
        console.log(`  ${c.green("✔")} ${m.name} ${c.dim(`(${m.applied_at}, ${m.execution_ms}ms)`)}`);
      }
      console.log("");
    }

    if (status.pending.length > 0) {
      console.log(c.bold("Pending Migrations to Apply:"));
      for (const m of status.pending) {
        console.log(`  ${c.yellow("⏳")} ${m.name}`);
      }
      console.log(c.dim(`\nRun 'msx db upgrade --db ${args.db}' to apply pending migrations.`));
    }
  } else if (action === "upgrade") {
    console.log(c.bold(`Performing offline database upgrade on ${dbFile}...`));
    if (args.dryRun) {
      const status = runner.getStatus(allMigrations);
      console.log(c.yellow(`[Dry-Run] ${status.pending.length} migration(s) are pending and would be applied:`));
      for (const m of status.pending) {
        console.log(`  ${c.yellow("•")} ${m.name}`);
      }
      return;
    }

    const result = await runner.runPending(allMigrations, {
      skipBackup: Boolean(args.skipBackup),
    });

    if (result.backupPath) {
      console.log(c.green(`[Backup] Automated pre-flight snapshot created at: ${result.backupPath}`));
    }
    console.log(c.green(`[Success] Applied ${result.appliedCount} migration(s). Database is fully upgraded.`));
  } else if (action === "rollback") {
    console.log(c.bold(`Performing offline rollback on ${dbFile}...`));
    const result = await runner.rollbackLast(allMigrations, {
      skipBackup: Boolean(args.skipBackup),
    });
    if (result.backupPath) {
      console.log(c.green(`[Backup] Automated pre-flight snapshot created at: ${result.backupPath}`));
    }
    if (result.rolledBack) {
      console.log(c.green(`[Success] Rolled back migration: ${result.rolledBack}`));
    } else {
      console.log(c.yellow("[Notice] No migrations to rollback."));
    }
  } else if (action === "verify") {
    console.log(c.bold(`Verifying physical & relational integrity of ${dbFile}...`));
    const check = runner.verifyIntegrity();
    console.log(`  Foreign Key Relations:  ${check.foreignKeysOk ? c.green("VALID") : c.red("INCONSISTENT")}`);
    console.log(`  Physical Table Storage: ${check.integrityOk ? c.green("HEALTHY") : c.red("CORRUPTED")}\n`);
  } else if (action === "plan") {
    const status = runner.getStatus(allMigrations);
    console.log(c.bold(`\nOffline Migration Plan for ${dbFile}:`));
    if (status.pending.length === 0) {
      console.log(c.green("  Database schema is fully up to date. No pending migrations.\n"));
      return;
    }
    console.log(c.yellow(`  Pending Migrations (${status.pending.length}):`));
    for (const m of status.pending) {
      console.log(`  ${c.yellow("⏳")} ${m.name}`);
    }
    console.log(c.dim(`\nExecute with 'msx db upgrade --db ${args.db}'.\n`));
  } else {
    console.error(
      c.red(
        `Action '${action}' is not supported in offline mode (--db). Supported: status, upgrade, rollback, plan, verify.`,
      ),
    );
    process.exit(1);
  }
}

export const Db: CommandModule<Record<string, unknown>, DbArgs> = {
  command: "db <action>",
  describe: "Database schema migration, health verification, hot WAL backup, and point-in-time restore",
  builder: (yargs: Argv) => {
    return yargs
      .positional("action", {
        type: "string",
        describe:
          "Action to perform: status | upgrade | rollback | plan | verify | doctor | support-bundle | backup | backups | restore | prune | export-bundle | import-bundle",
        choices: [
          "status",
          "upgrade",
          "rollback",
          "plan",
          "verify",
          "doctor",
          "support-bundle",
          "backup",
          "backups",
          "restore",
          "prune",
          "export-bundle",
          "import-bundle",
        ],
      })
      .option("db", {
        type: "string",
        describe: "Path to local SQLite database file for offline air-gapped maintenance",
      })
      .option("dry-run", {
        type: "boolean",
        describe: "Preview pending migrations without applying changes",
        default: false,
      })
      .option("skip-backup", {
        type: "boolean",
        describe: "Skip automated pre-flight hot snapshot (not recommended for production)",
        default: false,
      })
      .option("label", {
        type: "string",
        describe: "Optional snapshot label when creating a hot backup (`msx db backup --label pre-release`)",
      })
      .option("file", {
        type: "string",
        describe:
          "Backup snapshot or bundle file path (`msx db restore --file ...` / `msx db import-bundle --file ...`)",
      })
      .option("keep", {
        type: "number",
        describe: "Number of most recent snapshots to keep when pruning (`msx db prune --keep 7`)",
        default: 7,
      })
      .option("api-url", {
        type: "string",
        describe: "ModelScript API server URL",
      })
      .option("sudo-token", {
        type: "string",
        describe: "Admin step-up sudo token (or set MODELSCRIPT_SUDO_TOKEN)",
      })
      .option("sudo-password", {
        type: "string",
        describe: "Admin password for step-up sudo verification (or set MODELSCRIPT_SUDO_PASSWORD)",
      }) as unknown as Argv<DbArgs>;
  },
  handler: async (args: ArgumentsCamelCase<DbArgs>) => {
    if (args.db) {
      await handleOfflineDb(args);
      return;
    }

    const action = args.action;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const token = getToken();
    let sudoToken = (args.sudoToken || process.env["MODELSCRIPT_SUDO_TOKEN"] || "").trim() || undefined;
    const sudoPassword = (args.sudoPassword || process.env["MODELSCRIPT_SUDO_PASSWORD"] || "").trim() || undefined;

    if (!sudoToken && sudoPassword && token && (action === "restore" || action === "rollback")) {
      try {
        sudoToken = await verifyAdminSudo(apiUrl, token, { password: sudoPassword });
      } catch (err: unknown) {
        console.error(c.red(err instanceof Error ? err.message : String(err)));
        process.exit(1);
      }
    }

    if (action === "status") {
      try {
        const data = await apiRequest(apiUrl, "get", "/api/v1/admin/db/status", { token, sudoToken });

        console.log(c.bold("\nModelScript Database Status:"));
        console.log(
          `  Current Schema Version: ${data.currentVersion ? c.green(data.currentVersion) : c.yellow("none (uninitialized)")}`,
        );
        console.log(`  Applied Migrations:     ${c.bold(String(data.applied.length))}`);
        console.log(
          `  Pending Migrations:     ${data.pending.length > 0 ? c.yellow(String(data.pending.length)) : c.green("0 (up to date)")}\n`,
        );

        if (data.applied.length > 0) {
          console.log(c.bold("Applied History:"));
          for (const m of data.applied) {
            console.log(`  ${c.green("✔")} ${m.name} ${c.dim(`(${m.applied_at}, ${m.execution_ms}ms)`)}`);
          }
          console.log("");
        }

        if (data.pending.length > 0) {
          console.log(c.bold("Pending Migrations to Apply:"));
          for (const m of data.pending) {
            console.log(`  ${c.yellow("⏳")} ${m.name}`);
          }
          console.log(c.dim("\nRun 'msx db upgrade' to apply pending migrations."));
        }
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          console.error(c.red(`Failed to fetch database status: ${err.message}`));
          process.exit(1);
        }
        console.error(
          c.red(
            `Could not connect to ModelScript API at ${apiUrl}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        process.exit(1);
      }
    } else if (action === "upgrade") {
      try {
        console.log(c.bold(`Connecting to ${apiUrl} to initiate database upgrade...`));
        const data = await apiRequest(apiUrl, "post", "/api/v1/admin/db/upgrade", {
          token,
          sudoToken,
          body: {
            dryRun: Boolean(args.dryRun),
            skipBackup: Boolean(args.skipBackup),
          },
        });
        if (args.dryRun) {
          console.log(c.yellow(`[Dry-Run] ${data.appliedCount} migration(s) are pending and would be applied.`));
        } else {
          if (data.backupPath) {
            console.log(c.green(`[Backup] Automated pre-flight snapshot created at: ${data.backupPath}`));
          }
          console.log(c.green(`[Success] Applied ${data.appliedCount} migration(s). Database is fully upgraded.`));
        }
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          console.error(c.red(`Database upgrade failed: ${err.message}`));
          process.exit(1);
        }
        console.error(c.red(`Upgrade request failed: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
      }
    } else if (action === "verify") {
      try {
        const data = await apiRequest(apiUrl, "get", "/api/v1/admin/db/verify", { token, sudoToken });
        console.log(c.bold("\nDatabase Physical & Relational Integrity:"));
        console.log(`  Foreign Key Relations:  ${data.foreignKeysOk ? c.green("VALID") : c.red("INCONSISTENT")}`);
        console.log(`  Physical Table Storage: ${data.integrityOk ? c.green("HEALTHY") : c.red("CORRUPTED")}\n`);
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          console.error(c.red(`Integrity check failed: ${err.message}`));
          process.exit(1);
        }
        console.error(c.red(`Verify request failed: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
      }
    } else if (action === "backup") {
      try {
        console.log(c.bold(`Creating online SQLite WAL snapshot backup via ${apiUrl}...`));
        const data = await apiRequest(apiUrl, "post", "/api/v1/admin/backups", {
          token,
          sudoToken,
          body: { label: args.label },
        });
        console.log(c.green(`✔ Hot backup created: ${data.backup.fileName}`));
        console.log(`  Path:    ${data.backup.backupPath}`);
        console.log(`  Size:    ${(data.backup.sizeBytes / 1024).toFixed(1)} KB`);
        if (data.backup.sha256) {
          console.log(`  SHA-256: ${c.dim(data.backup.sha256)}`);
        }
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          console.error(c.red(`Hot backup failed: ${err.message}`));
          process.exit(1);
        }
        console.error(c.red(`Backup request failed: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
      }
    } else if (action === "backups") {
      try {
        const data = await apiRequest(apiUrl, "get", "/api/v1/admin/backups", { token, sudoToken });
        console.log(c.bold(`\nAvailable Hot Backups (${data.backups.length}):`));
        for (const b of data.backups) {
          const kb = (b.sizeBytes / 1024).toFixed(1);
          const hashPreview = b.sha256 ? ` [sha256:${b.sha256.slice(0, 12)}]` : "";
          console.log(`  • ${c.green(b.fileName)} (${kb} KB, ${b.createdAt})${c.dim(hashPreview)}`);
        }
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          console.error(c.red(`Failed to list backups: ${err.message}`));
          process.exit(1);
        }
        console.error(c.red(`Backups list failed: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
      }
    } else if (action === "restore") {
      if (!args.file) {
        console.error(c.red("Missing required --file <backupFileName.db> argument for restore."));
        process.exit(1);
      }
      try {
        console.log(c.yellow(`Restoring live database from snapshot '${args.file}'...`));
        const data = await apiRequest(apiUrl, "post", "/api/v1/admin/backups/{fileName}/restore", {
          token,
          sudoToken,
          params: { fileName: args.file },
        });
        console.log(c.green(`✔ Restored ${data.tablesRestored} table(s) from ${data.restoredFrom}.`));
        console.log(c.dim(`  Pre-restore safety snapshot saved as: ${data.preRestoreBackup}`));
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          console.error(c.red(`Restore failed: ${err.message}`));
          process.exit(1);
        }
        console.error(c.red(`Restore request failed: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
      }
    } else if (action === "prune") {
      try {
        const data = await apiRequest(apiUrl, "post", "/api/v1/admin/backups/prune", {
          token,
          sudoToken,
          body: { keepCount: args.keep ?? 7 },
        });
        console.log(c.green(`✔ Pruned ${data.deletedCount} old snapshot(s) (retaining latest ${data.keepCount}).`));
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          console.error(c.red(`Prune failed: ${err.message}`));
          process.exit(1);
        }
        console.error(c.red(`Prune request failed: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
      }
    } else if (action === "export-bundle") {
      try {
        const bundle = await apiRequest(apiUrl, "get", "/api/v1/admin/bundle/export", { token, sudoToken });
        if (args.file) {
          const fs = await import("node:fs");
          fs.writeFileSync(args.file, JSON.stringify(bundle, null, 2), "utf8");
          console.log(c.green(`✔ Exported instance migration bundle to ${args.file}`));
        } else {
          console.log(c.green(`✔ Exported instance migration bundle (${bundle.exportedAt})`));
        }
        console.log(
          `  Snapshot:      ${bundle.snapshot.fileName} (${(bundle.snapshot.sizeBytes / 1024).toFixed(1)} KB)`,
        );
        console.log(`  Bundle SHA256: ${c.dim(bundle.bundleSha256)}`);
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          console.error(c.red(`Bundle export failed: ${err.message}`));
          process.exit(1);
        }
        console.error(c.red(`Bundle export request failed: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
      }
    } else if (action === "import-bundle") {
      if (!args.file) {
        console.error(c.red("Missing required --file <bundle.json> argument for import-bundle."));
        process.exit(1);
      }
      try {
        const fs = await import("node:fs");
        const raw = fs.readFileSync(args.file, "utf8");
        const parsedBundle = JSON.parse(raw) as ApiPaths["/api/v1/admin/bundle/import"]["post"]["body"];
        const data = await apiRequest(apiUrl, "post", "/api/v1/admin/bundle/import", {
          token,
          sudoToken,
          body: parsedBundle,
        });
        console.log(
          c.green(
            `✔ Imported bundle (${data.importedDomains} federation domains, ${data.importedFlags} flags, ${data.importedQuarantines} quarantines).`,
          ),
        );
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          console.error(c.red(`Bundle import failed: ${err.message}`));
          process.exit(1);
        }
        console.error(c.red(`Bundle import request failed: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
      }
    } else if (action === "doctor" || action === "support-bundle") {
      try {
        const bundle = await apiRequest(apiUrl, "get", "/api/v1/admin/system/support-bundle", { token, sudoToken });

        if (args.file || action === "support-bundle") {
          const fs = await import("node:fs");
          const outPath = args.file || `modelscript-support-bundle-${Date.now()}.json`;
          fs.writeFileSync(outPath, JSON.stringify(bundle, null, 2), "utf8");
          console.log(c.green(`✔ Exported redacted support diagnostics bundle to ${outPath}`));
        }

        const preflight = bundle.preflight as unknown as SupportPreflightReport;
        console.log(c.bold(`\nModelScript Hub Doctor Report (${bundle.edition.toUpperCase()} Edition):`));
        console.log(
          `  Production Readiness: ${preflight.readyForProduction ? c.green("PASS") : c.yellow("WARNINGS / ACTION NEEDED")}`,
        );
        console.log(
          `  Database Schema:      ${bundle.database.schemaVersion || "none"} (${bundle.database.pendingMigrations} pending)`,
        );
        console.log(
          `  Relational Integrity: ${bundle.database.integrity.foreignKeysOk && bundle.database.integrity.integrityOk ? c.green("HEALTHY") : c.red("ISSUES DETECTED")}`,
        );
        console.log(
          `  Audit Hash Chain:     ${bundle.auditChain.valid ? c.green(`VALID (${bundle.auditChain.totalEntries} entries)`) : c.red("TAMPERED / BROKEN")}\n`,
        );
        console.log(c.bold("Preflight Checks:"));
        for (const chk of preflight.checks) {
          const badge =
            chk.status === "pass" ? c.green("✔ PASS") : chk.status === "warn" ? c.yellow("⚠ WARN") : c.red("✖ FAIL");
          console.log(`  ${badge}  ${c.bold(chk.label)}: ${chk.detail}`);
          if (chk.remediation) {
            console.log(`          ${c.dim(`Remediation: ${chk.remediation}`)}`);
          }
        }
        console.log("");
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          console.error(c.red(`Diagnostics check failed: ${err.message}`));
          process.exit(1);
        }
        console.error(c.red(`Doctor request failed: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
      }
    } else if (action === "plan") {
      try {
        const status = await apiRequest(apiUrl, "get", "/api/v1/admin/db/status", { token, sudoToken });
        if (status.pendingCount === 0) {
          console.log(c.green(`✔ Schema is up to date (${status.currentVersion ?? "Empty"}). Nothing to plan.`));
          return;
        }
        console.log(c.bold(`\nExecution Plan (${status.pendingCount} pending migrations):`));
        for (const [idx, m] of status.pending.entries()) {
          console.log(`  ${idx + 1}. ${c.blue(m.name)} (id: ${m.id})`);
        }
        console.log("");
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          console.error(c.red(`Failed to fetch migration plan: ${err.message}`));
          process.exit(1);
        }
        console.error(c.red(`Plan request failed: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
      }
    } else if (action === "rollback") {
      try {
        const result = await apiRequest(apiUrl, "post", "/api/v1/admin/db/rollback", {
          token,
          sudoToken,
          body: { skipBackup: args.skipBackup },
        });
        if (result.backupPath) {
          console.log(c.dim(`Created pre-flight snapshot: ${result.backupPath}`));
        }
        if (result.rolledBack) {
          console.log(c.green(`✔ Successfully rolled back migration: ${result.rolledBack}`));
        } else {
          console.log(c.yellow("No applied migrations to roll back."));
        }
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          console.error(c.red(`Rollback failed: ${err.message}`));
          process.exit(1);
        }
        console.error(c.red(`Rollback request failed: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
      }
    }
  },
};
