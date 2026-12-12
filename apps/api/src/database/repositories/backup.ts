// SPDX-License-Identifier: AGPL-3.0-or-later

import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { brokerSignSnapshotManifest, isBrokerEnabled } from "../../broker/client.js";
import { isS3StorageEnabled } from "../../feature-flags.js";
import { allMigrations } from "../../migrations/index.js";
import { S3StorageDriver } from "../../storage/s3-driver.js";
import { signSnapshotManifest } from "../../util/commons-identity.js";
import { logger } from "../../util/logger.js";
import {
  assertPublicDbSafe,
  resolveGeoRegionMinCount,
  resolvePublicDbRetentionCount,
} from "../../util/public-db-mode.js";
import { createZipBuffer, type ZipInputEntry } from "../../util/zip-helpers.js";
import { BaseRepository } from "./base.js";

export interface PublicDbSnapshotEntry {
  fileName: string;
  sizeBytes: number;
  createdAt: string;
  sha256: string;
}

function computeFileSha256Sync(filePath: string): string {
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(filePath, "r");
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

async function readFileFromStream(filePath: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of fs.createReadStream(filePath)) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * Repository encapsulating online SQLite hot backups, SHA-256 verification,
 * S3 backup replication, pruning, uploaded snapshot intake, and atomic table restore.
 */
export class BackupRepository extends BaseRepository {
  #pendingBackupReplications = new Set<Promise<void>>();

  #readOrComputeBackupSha256(backupPath: string): string {
    const sidecarPath = `${backupPath}.sha256`;
    try {
      if (fs.existsSync(sidecarPath)) {
        const cached = fs.readFileSync(sidecarPath, "utf8").trim().split(/\s+/)[0] || "";
        if (/^[a-f0-9]{64}$/i.test(cached)) {
          return cached.toLowerCase();
        }
      }
      const computed = computeFileSha256Sync(backupPath);
      try {
        fs.writeFileSync(sidecarPath, computed, "utf8");
      } catch {
        // Ignore if directory is read-only
      }
      return computed;
    } catch {
      return "";
    }
  }

  async waitForPendingBackupReplications(): Promise<void> {
    await Promise.allSettled([...this.#pendingBackupReplications]);
  }

  async #replicateBackupToS3(backupPath: string, shaPath: string): Promise<void> {
    const bucket = process.env["S3_BUCKET"]?.trim();
    if (!bucket) return;
    try {
      const driver = new S3StorageDriver({
        bucket,
        region: process.env["S3_REGION"] || process.env["AWS_REGION"] || "us-east-1",
        endpoint: process.env["S3_ENDPOINT"] || undefined,
        accessKeyId: process.env["S3_ACCESS_KEY_ID"] || process.env["AWS_ACCESS_KEY_ID"] || undefined,
        secretAccessKey: process.env["S3_SECRET_ACCESS_KEY"] || process.env["AWS_SECRET_ACCESS_KEY"] || undefined,
        forcePathStyle: process.env["S3_FORCE_PATH_STYLE"] !== "false",
      });
      const fileName = path.basename(backupPath);
      const dbBuffer = await readFileFromStream(backupPath);
      await driver.write(`backups/${fileName}`, dbBuffer, { contentType: "application/x-sqlite3" });
      if (fs.existsSync(shaPath)) {
        const shaBuffer = await readFileFromStream(shaPath);
        await driver.write(`backups/${path.basename(shaPath)}`, shaBuffer, { contentType: "text/plain" });
      }
    } catch (err) {
      logger.warn(
        `[HotBackup] S3 backup replication failed for ${path.basename(backupPath)}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  createHotBackup(customLabel?: string): {
    fileName: string;
    backupPath: string;
    sizeBytes: number;
    createdAt: string;
    sha256: string;
  } {
    const backupDir = path.resolve(this.facade.dbDir, "backups");
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }
    const safeLabel = customLabel ? `-${customLabel.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32)}` : "";
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const fileName = `modelscript-backup-${timestamp}${safeLabel}.db`;
    const backupPath = path.resolve(backupDir, fileName);
    const rel = path.relative(backupDir, backupPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("Invalid backup path");
    }

    // Checkpoint WAL and perform online consistent snapshot using parameterized VACUUM INTO
    const hadTempViews = this.facade.isMultiDb;
    if (hadTempViews) {
      this.facade.dropMultiDbAttachedViews();
    }
    try {
      this.db.prepare("VACUUM INTO ?").run(backupPath);
    } finally {
      if (hadTempViews) {
        try {
          this.facade.setupMultiDbAttached();
        } catch {
          // Best-effort reattach after backup
        }
      }
    }

    const secondaryBackups: Array<{ backupPath: string; shaPath: string }> = [];

    if (this.facade.auditDb) {
      try {
        const auditFileName = path.basename(fileName.replace("modelscript-backup-", "audit-backup-"));
        const auditBackupPath = path.resolve(backupDir, auditFileName);
        const auditRel = path.relative(backupDir, auditBackupPath);
        if (
          auditRel &&
          !auditRel.startsWith("..") &&
          !path.isAbsolute(auditRel) &&
          auditBackupPath.startsWith(backupDir + path.sep)
        ) {
          this.facade.auditDb.prepare("VACUUM INTO ?").run(auditBackupPath);
          const auditSha = computeFileSha256Sync(auditBackupPath);
          const auditShaPath = `${auditBackupPath}.sha256`;
          if (auditShaPath.startsWith(backupDir + path.sep)) {
            fs.writeFileSync(auditShaPath, auditSha, "utf8");
          }
          secondaryBackups.push({ backupPath: auditBackupPath, shaPath: auditShaPath });
        }
      } catch {
        // Secondary audit DB backup is best-effort
      }
    }

    if (this.facade.analyticsDb) {
      try {
        const analyticsFileName = path.basename(fileName.replace("modelscript-backup-", "analytics-backup-"));
        const analyticsBackupPath = path.resolve(backupDir, analyticsFileName);
        const analyticsRel = path.relative(backupDir, analyticsBackupPath);
        if (
          analyticsRel &&
          !analyticsRel.startsWith("..") &&
          !path.isAbsolute(analyticsRel) &&
          analyticsBackupPath.startsWith(backupDir + path.sep)
        ) {
          this.facade.analyticsDb.prepare("VACUUM INTO ?").run(analyticsBackupPath);
          const analyticsSha = computeFileSha256Sync(analyticsBackupPath);
          const analyticsShaPath = `${analyticsBackupPath}.sha256`;
          if (analyticsShaPath.startsWith(backupDir + path.sep)) {
            fs.writeFileSync(analyticsShaPath, analyticsSha, "utf8");
          }
          secondaryBackups.push({ backupPath: analyticsBackupPath, shaPath: analyticsShaPath });
        }
      } catch {
        // Secondary analytics DB backup is best-effort
      }
    }

    const stats = fs.statSync(backupPath);
    const sha256 = computeFileSha256Sync(backupPath);
    const shaPath = `${backupPath}.sha256`;
    try {
      fs.writeFileSync(shaPath, sha256, "utf8");
    } catch {
      // Ignore sidecar write error
    }

    if (isS3StorageEnabled() && process.env["STORAGE_BACKEND"] === "s3" && process.env["S3_BUCKET"]?.trim()) {
      for (const entry of [{ backupPath, shaPath }, ...secondaryBackups]) {
        const p = this.#replicateBackupToS3(entry.backupPath, entry.shaPath).finally(() => {
          this.#pendingBackupReplications.delete(p);
        });
        this.#pendingBackupReplications.add(p);
      }
    }

    return {
      fileName,
      backupPath,
      sizeBytes: stats.size,
      createdAt: stats.mtime.toISOString(),
      sha256,
    };
  }

  listBackups(): {
    fileName: string;
    backupPath: string;
    sizeBytes: number;
    createdAt: string;
    sha256: string;
  }[] {
    const backupDir = path.join(this.facade.dbDir, "backups");
    if (!fs.existsSync(backupDir)) {
      return [];
    }
    return fs
      .readdirSync(backupDir)
      .filter((name) => name.endsWith(".db"))
      .map((fileName) => {
        const backupPath = path.join(backupDir, fileName);
        const stats = fs.statSync(backupPath);
        const sha256 = this.#readOrComputeBackupSha256(backupPath);
        return {
          fileName,
          backupPath,
          sizeBytes: stats.size,
          createdAt: stats.mtime.toISOString(),
          sha256,
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getBackupByFileName(fileName: string): {
    fileName: string;
    backupPath: string;
    sizeBytes: number;
    createdAt: string;
    sha256: string;
  } | null {
    const cleanName = path.basename(fileName.trim());
    if (!cleanName || cleanName !== fileName.trim() || !cleanName.endsWith(".db")) {
      return null;
    }
    const backupDir = path.resolve(this.facade.dbDir, "backups");
    const backupPath = path.resolve(backupDir, cleanName);
    const rel = path.relative(backupDir, backupPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(backupPath)) {
      return null;
    }
    const stats = fs.statSync(backupPath);
    const sha256 = this.#readOrComputeBackupSha256(backupPath);
    return {
      fileName: cleanName,
      backupPath,
      sizeBytes: stats.size,
      createdAt: stats.mtime.toISOString(),
      sha256,
    };
  }

  deleteBackup(fileName: string): boolean {
    const backup = this.getBackupByFileName(fileName);
    if (!backup) return false;
    try {
      fs.unlinkSync(backup.backupPath);
      const sidecarPath = `${backup.backupPath}.sha256`;
      if (fs.existsSync(sidecarPath)) {
        try {
          fs.unlinkSync(sidecarPath);
        } catch {
          // Ignore sidecar unlink error
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  pruneBackups(keepCount: number = 7): { deletedCount: number; deletedFiles: string[] } {
    const safeKeep = Math.max(1, Math.min(100, Math.floor(keepCount)));
    const all = this.listBackups();
    const byPrefix = new Map<string, typeof all>();
    for (const item of all) {
      const prefix = item.fileName.startsWith("audit-")
        ? "audit"
        : item.fileName.startsWith("analytics-")
          ? "analytics"
          : "modelscript";
      const list = byPrefix.get(prefix) ?? [];
      list.push(item);
      byPrefix.set(prefix, list);
    }

    const deletedFiles: string[] = [];
    for (const group of byPrefix.values()) {
      if (group.length <= safeKeep) continue;
      for (const item of group.slice(safeKeep)) {
        if (this.deleteBackup(item.fileName)) {
          deletedFiles.push(item.fileName);
        }
      }
    }
    return { deletedCount: deletedFiles.length, deletedFiles };
  }

  restoreFromBackup(fileName: string): {
    success: boolean;
    restoredFrom: string;
    preRestoreBackup: string;
    tablesRestored: number;
  } {
    const target = this.getBackupByFileName(fileName);
    if (!target) {
      throw new Error(`Backup snapshot '${fileName}' not found.`);
    }

    const siblingRestores: Array<{ db: Database.Database; backup: { fileName: string; backupPath: string } }> = [];
    if (this.facade.isMultiDb && target.fileName.startsWith("modelscript-")) {
      if (this.facade.auditDb && this.facade.auditDb.open) {
        const auditSibling = this.getBackupByFileName(target.fileName.replace(/^modelscript-/, "audit-"));
        if (auditSibling) {
          siblingRestores.push({ db: this.facade.auditDb, backup: auditSibling });
        }
      }
      if (this.facade.analyticsDb && this.facade.analyticsDb.open) {
        const analyticsSibling = this.getBackupByFileName(target.fileName.replace(/^modelscript-/, "analytics-"));
        if (analyticsSibling) {
          siblingRestores.push({ db: this.facade.analyticsDb, backup: analyticsSibling });
        }
      }
    }

    // 1. Verify integrity of the target backup snapshot (and any matching sibling snapshots) before touching live DBs
    const verifySnapshotIntegrity = (snapshotPath: string, snapshotName: string): void => {
      const verifyDb = new Database(snapshotPath, { readonly: true });
      try {
        const check = verifyDb.pragma("integrity_check") as { integrity_check: string }[];
        const isOk = check.length === 1 && check[0]?.integrity_check === "ok";
        if (!isOk) {
          throw new Error(`Backup snapshot '${snapshotName}' failed SQLite integrity_check.`);
        }
      } finally {
        verifyDb.close();
      }
    };
    verifySnapshotIntegrity(target.backupPath, fileName);
    for (const sibling of siblingRestores) {
      verifySnapshotIntegrity(sibling.backup.backupPath, sibling.backup.fileName);
    }

    // 2. Create an automatic pre-restore safety snapshot
    const preRestore = this.createHotBackup("pre-restore");

    // Clear in-memory analytics buffer and cached audit log state before replacing tables
    this.facade.analyticsBuffer?.clear();
    this.facade.instanceAdmin.clearAuditChainCache();

    // 3. Perform online atomic table restoration from the attached backup snapshot(s)
    const restoreDbTables = (db: Database.Database, snapshotPath: string): number => {
      db.pragma("foreign_keys = OFF");
      db.prepare(`ATTACH DATABASE ? AS restore_src`).run(snapshotPath);
      let restoredCount = 0;
      try {
        const mainTableRows = db
          .prepare(`SELECT name, sql FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
          .all() as { name: string; sql: string | null }[];
        const ftsShadowTables = new Set<string>();
        for (const row of mainTableRows) {
          if (row.sql && /\bUSING\s+fts[345]\b/i.test(row.sql)) {
            for (const suffix of [
              "_data",
              "_idx",
              "_content",
              "_docsize",
              "_config",
              "_segments",
              "_segdir",
              "_stat",
            ]) {
              ftsShadowTables.add(`${row.name}${suffix}`);
            }
          }
        }
        const mainTables = mainTableRows.map((r) => r.name).filter((name) => !ftsShadowTables.has(name));

        const srcTables = new Set(
          (
            db
              .prepare(`SELECT name FROM restore_src.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
              .all() as { name: string }[]
          ).map((r) => r.name),
        );

        const restoreTx = db.transaction(() => {
          for (const table of mainTables) {
            if (!/^[a-zA-Z0-9_]+$/.test(table)) continue;
            // Always clear main table even if it didn't exist in the older backup snapshot
            db.prepare(`DELETE FROM main."${table}"`).run();
            if (!srcTables.has(table)) continue;

            const mainCols = (db.prepare(`PRAGMA main.table_info("${table}")`).all() as { name: string }[]).map(
              (c) => c.name,
            );
            const srcCols = new Set(
              (db.prepare(`PRAGMA restore_src.table_info("${table}")`).all() as { name: string }[]).map((c) => c.name),
            );
            const sharedCols = mainCols.filter((c) => srcCols.has(c) && /^[a-zA-Z0-9_]+$/.test(c));
            if (sharedCols.length === 0) continue;

            const colList = sharedCols.map((c) => `"${c}"`).join(", ");
            db.prepare(`INSERT INTO main."${table}" (${colList}) SELECT ${colList} FROM restore_src."${table}"`).run();
            restoredCount++;
          }
        });
        restoreTx.immediate();
      } finally {
        try {
          db.prepare(`DETACH DATABASE restore_src`).run();
        } catch {
          // Ignore if already detached
        }
        db.pragma("foreign_keys = ON");
      }
      const fkViolations = db.pragma("foreign_key_check") as unknown[];
      if (fkViolations.length > 0) {
        throw new Error(`Restored snapshot failed foreign key integrity check (${fkViolations.length} violations)`);
      }
      return restoredCount;
    };

    let tablesRestored = restoreDbTables(this.db, target.backupPath);
    for (const sibling of siblingRestores) {
      tablesRestored += restoreDbTables(sibling.db, sibling.backup.backupPath);
    }

    // Re-run any migrations that were not yet applied in the restored snapshot
    this.facade.migrationRunner.runPendingSync(allMigrations, { silent: true, skipBackup: true });
    this.facade.instanceAdmin.clearAuditChainCache();
    this.facade.instanceAdmin.clearInstanceSettingsCache();
    this.facade.invalidateLibraryDiscoveryCache();
    this.facade.clearUserTopicsCache();

    return {
      success: true,
      restoredFrom: target.fileName,
      preRestoreBackup: preRestore.fileName,
      tablesRestored,
    };
  }

  saveUploadedBackup(
    fileBuffer: Buffer,
    customLabel?: string,
    restoreImmediately?: boolean,
  ): {
    backup: {
      fileName: string;
      backupPath: string;
      sizeBytes: number;
      createdAt: string;
      sha256: string;
    };
    restoreResult?: ReturnType<BackupRepository["restoreFromBackup"]> | undefined;
  } {
    if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length < 100) {
      throw new Error("Uploaded file is empty or too small to be a valid SQLite database.");
    }
    const headerStr = fileBuffer.subarray(0, 16).toString("utf8");
    if (headerStr !== "SQLite format 3\0") {
      throw new Error("Uploaded file does not have a valid SQLite 3 binary header ('SQLite format 3').");
    }

    const backupDir = path.resolve(this.facade.dbDir, "backups");
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }

    const cleanLabel = customLabel ? `-${customLabel.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 28)}` : "-uploaded";
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const fileName = `modelscript-backup-${timestamp}${cleanLabel}.db`;
    const backupPath = path.resolve(backupDir, fileName);
    const rel = path.relative(backupDir, backupPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("Invalid backup destination path.");
    }

    fs.writeFileSync(backupPath, fileBuffer);

    try {
      const verifyDb = new Database(backupPath, { readonly: true });
      try {
        const check = verifyDb.pragma("integrity_check") as { integrity_check: string }[];
        const isOk = check.length === 1 && check[0]?.integrity_check === "ok";
        if (!isOk) {
          throw new Error("Uploaded SQLite file failed PRAGMA integrity_check.");
        }
      } finally {
        verifyDb.close();
      }
    } catch (err) {
      try {
        if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
      } catch {
        // ignore unlink error
      }
      throw err instanceof Error ? err : new Error("Uploaded SQLite snapshot failed integrity verification.");
    }

    const stats = fs.statSync(backupPath);
    const sha256 = crypto.createHash("sha256").update(fileBuffer).digest("hex");
    try {
      fs.writeFileSync(`${backupPath}.sha256`, sha256, "utf8");
    } catch {
      // Ignore sidecar write error
    }
    const backup = {
      fileName,
      backupPath,
      sizeBytes: stats.size,
      createdAt: stats.mtime.toISOString(),
      sha256,
    };

    const restoreResult = restoreImmediately ? this.restoreFromBackup(fileName) : undefined;
    return {
      backup,
      restoreResult,
    };
  }

  // ── Public-Database Verified Snapshots ─────────────────────────

  async #replicatePublicSnapshotToS3(
    gzPath: string,
    shaPath: string,
    sigPath: string,
    entry: PublicDbSnapshotEntry,
  ): Promise<void> {
    const bucket = process.env["S3_BUCKET"]?.trim();
    if (!bucket) return;
    try {
      const driver = new S3StorageDriver({
        bucket,
        region: process.env["S3_REGION"] || process.env["AWS_REGION"] || "us-east-1",
        endpoint: process.env["S3_ENDPOINT"] || undefined,
        accessKeyId: process.env["S3_ACCESS_KEY_ID"] || process.env["AWS_ACCESS_KEY_ID"] || undefined,
        secretAccessKey: process.env["S3_SECRET_ACCESS_KEY"] || process.env["AWS_SECRET_ACCESS_KEY"] || undefined,
        forcePathStyle: process.env["S3_FORCE_PATH_STYLE"] !== "false",
      });
      const prefix = (process.env["MSX_PUBLIC_DB_S3_PREFIX"]?.trim() || "public-snapshots").replace(/^\/+|\/+$/g, "");
      const gzBuffer = await readFileFromStream(gzPath);
      await driver.write(`${prefix}/${entry.fileName}`, gzBuffer, { contentType: "application/gzip" });
      if (fs.existsSync(shaPath)) {
        const shaBuffer = await readFileFromStream(shaPath);
        await driver.write(`${prefix}/${entry.fileName}.sha256`, shaBuffer, { contentType: "text/plain" });
      }
      if (fs.existsSync(sigPath)) {
        const sigBuffer = await readFileFromStream(sigPath);
        await driver.write(`${prefix}/${entry.fileName}.sig`, sigBuffer, { contentType: "application/json" });
      }
      const latestMeta = Buffer.from(JSON.stringify({ ...entry, latestFileName: entry.fileName }, null, 2), "utf8");
      await driver.write(`${prefix}/latest.json`, latestMeta, { contentType: "application/json" });
    } catch (err) {
      logger.warn(
        `[PublicDbSnapshot] S3 replication failed for ${entry.fileName}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  createPublicDbSnapshot(customLabel?: string): PublicDbSnapshotEntry {
    const snapshotDir = path.resolve(this.facade.dbDir, "public-snapshots");
    if (!fs.existsSync(snapshotDir)) {
      fs.mkdirSync(snapshotDir, { recursive: true });
    }

    const safeLabel = customLabel ? `-${customLabel.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32)}` : "";
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const baseName = `modelscript-public-${timestamp}${safeLabel}`;
    const fileName = `${baseName}.db.gz`;
    const tempDbPath = path.resolve(snapshotDir, `.tmp-${baseName}-${crypto.randomBytes(4).toString("hex")}.db`);
    const gzPath = path.resolve(snapshotDir, fileName);

    for (const candidate of [tempDbPath, gzPath]) {
      const rel = path.relative(snapshotDir, candidate);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error("Invalid public snapshot path");
      }
    }

    this.facade.analyticsBuffer?.flushSync();

    const hadTempViews = this.facade.isMultiDb;
    if (hadTempViews) {
      this.facade.dropMultiDbAttachedViews();
    }
    try {
      this.db.prepare("VACUUM INTO ?").run(tempDbPath);
    } finally {
      if (hadTempViews) {
        try {
          this.facade.setupMultiDbAttached();
        } catch {
          // Best-effort reattach after snapshot
        }
      }
    }

    let gzBuffer: Buffer;
    try {
      const regionMinCount = resolveGeoRegionMinCount();
      if (regionMinCount > 1) {
        const kAnonDb = new Database(tempDbPath);
        try {
          kAnonDb.transaction(() => {
            const hasPageLoc = kAnonDb
              .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='page_location_stats_daily'")
              .get();
            if (hasPageLoc) {
              const subPageRows = kAnonDb
                .prepare(
                  `SELECT view_date, surface, country_code, region_code, views_count
                   FROM page_location_stats_daily
                   WHERE region_code != '' AND views_count < ?`,
                )
                .all(regionMinCount) as Array<{
                view_date: string;
                surface: string;
                country_code: string;
                region_code: string;
                views_count: number;
              }>;
              if (subPageRows.length > 0) {
                const upsertCountry = kAnonDb.prepare(`
                  INSERT INTO page_location_stats_daily (view_date, surface, country_code, region_code, views_count)
                  VALUES (?, ?, ?, '', ?)
                  ON CONFLICT(view_date, surface, country_code, region_code) DO UPDATE SET
                    views_count = page_location_stats_daily.views_count + excluded.views_count
                `);
                const delSub = kAnonDb.prepare(`
                  DELETE FROM page_location_stats_daily
                  WHERE view_date = ? AND surface = ? AND country_code = ? AND region_code = ?
                `);
                for (const r of subPageRows) {
                  upsertCountry.run(r.view_date, r.surface, r.country_code, r.views_count);
                  delSub.run(r.view_date, r.surface, r.country_code, r.region_code);
                }
              }
            }

            const hasPostLoc = kAnonDb
              .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='post_location_stats'")
              .get();
            if (hasPostLoc) {
              const subPostRows = kAnonDb
                .prepare(
                  `SELECT post_id, country_code, region_code, view_count
                   FROM post_location_stats
                   WHERE region_code IS NOT NULL AND region_code != '' AND view_count < ?`,
                )
                .all(regionMinCount) as Array<{
                post_id: string;
                country_code: string;
                region_code: string;
                view_count: number;
              }>;
              if (subPostRows.length > 0) {
                const upsertPostCountry = kAnonDb.prepare(`
                  INSERT INTO post_location_stats (post_id, country_code, region_code, view_count)
                  VALUES (?, ?, NULL, ?)
                  ON CONFLICT(post_id, country_code, COALESCE(region_code, '')) DO UPDATE SET
                    view_count = post_location_stats.view_count + excluded.view_count
                `);
                const delSubPost = kAnonDb.prepare(`
                  DELETE FROM post_location_stats
                  WHERE post_id = ? AND country_code = ? AND region_code = ?
                `);
                for (const r of subPostRows) {
                  upsertPostCountry.run(r.post_id, r.country_code, r.view_count);
                  delSubPost.run(r.post_id, r.country_code, r.region_code);
                }
              }
            }
          })();
        } finally {
          kAnonDb.close();
        }
      }

      const snapDb = new Database(tempDbPath, { readonly: true });
      try {
        assertPublicDbSafe(snapDb);
      } finally {
        snapDb.close();
      }
      const rawBytes = fs.readFileSync(tempDbPath);
      gzBuffer = zlib.gzipSync(rawBytes, { level: 6 });
    } finally {
      try {
        if (fs.existsSync(tempDbPath)) {
          fs.unlinkSync(tempDbPath);
        }
      } catch {
        // Ignore temp file cleanup errors
      }
    }

    fs.writeFileSync(gzPath, gzBuffer);
    const sha256 = crypto.createHash("sha256").update(gzBuffer).digest("hex");
    const shaPath = `${gzPath}.sha256`;
    try {
      fs.writeFileSync(shaPath, `${sha256}  ${fileName}\n`, "utf8");
    } catch {
      // Ignore sidecar write error
    }

    const stats = fs.statSync(gzPath);
    const createdAt = stats.mtime.toISOString();
    const sigPath = `${gzPath}.sig`;
    if (!isBrokerEnabled()) {
      try {
        const signedManifest = signSnapshotManifest(fileName, sha256, createdAt);
        fs.writeFileSync(sigPath, JSON.stringify(signedManifest, null, 2) + "\n", "utf8");
      } catch {
        // Ignore sidecar write error
      }
    }

    const entry: PublicDbSnapshotEntry = {
      fileName,
      sizeBytes: stats.size,
      createdAt,
      sha256,
    };

    if (isS3StorageEnabled() && process.env["S3_BUCKET"]?.trim()) {
      const p = this.#replicatePublicSnapshotToS3(gzPath, shaPath, sigPath, entry).finally(() => {
        this.#pendingBackupReplications.delete(p);
      });
      this.#pendingBackupReplications.add(p);
    }

    this.prunePublicDbSnapshots(resolvePublicDbRetentionCount());
    return entry;
  }

  async createPublicDbSnapshotAsync(customLabel?: string): Promise<PublicDbSnapshotEntry> {
    const entry = this.createPublicDbSnapshot(customLabel);
    const gzPath = this.resolvePublicDbSnapshotPath(entry.fileName);
    if (gzPath && isBrokerEnabled()) {
      const sigPath = `${gzPath}.sig`;
      const signedManifest = await brokerSignSnapshotManifest(entry.fileName, entry.sha256, entry.createdAt);
      fs.writeFileSync(sigPath, JSON.stringify(signedManifest, null, 2) + "\n", "utf8");
    }

    // Build full-data .zip archive (modelscript.db + canonical storage blobs + manifest.json)
    if (gzPath) {
      await this.#createFullPublicZipFromDbGz(gzPath, entry);
      this.#prunePublicZipSnapshots(resolvePublicDbRetentionCount());
    }
    return entry;
  }

  #collectCanonicalStorageFiles(rootDir: string): Array<{ absPath: string; relPath: string }> {
    const results: Array<{ absPath: string; relPath: string }> = [];
    if (!fs.existsSync(rootDir)) {
      return results;
    }
    const excludedTopDirs = new Set([".cache", "public-snapshots", "backups", "git-repos"]);
    const walk = (dir: string, relPrefix: string): void => {
      for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (dirent.name.startsWith(".tmp-")) continue;
        const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
        const topSegment = rel.split("/")[0] ?? "";
        if (excludedTopDirs.has(topSegment)) continue;
        const abs = path.join(dir, dirent.name);
        if (dirent.isDirectory()) {
          walk(abs, rel);
        } else if (dirent.isFile()) {
          if (/\.(db|db-wal|db-shm|db-journal)$/i.test(dirent.name)) continue;
          results.push({ absPath: abs, relPath: rel });
        }
      }
    };
    walk(rootDir, "");
    return results;
  }

  async #createFullPublicZipFromDbGz(gzPath: string, dbEntry: PublicDbSnapshotEntry): Promise<PublicDbSnapshotEntry> {
    const zipFileName = dbEntry.fileName.replace(/\.db\.gz$/, ".zip");
    const zipPath = path.join(path.dirname(gzPath), zipFileName);
    const dbBytes = zlib.gunzipSync(fs.readFileSync(gzPath));
    const dbSha256 = crypto.createHash("sha256").update(dbBytes).digest("hex");

    const dataDir = path.resolve(process.env["DATA_DIR"]?.trim() || this.facade.dbDir);
    const storageFiles = this.#collectCanonicalStorageFiles(dataDir);
    const manifestFiles: Array<{ path: string; sizeBytes: number; sha256: string }> = [
      { path: "modelscript.db", sizeBytes: dbBytes.length, sha256: dbSha256 },
    ];
    const entries: ZipInputEntry[] = [{ name: "modelscript.db", data: dbBytes }];

    for (const file of storageFiles) {
      const data = fs.readFileSync(file.absPath);
      const fileSha = crypto.createHash("sha256").update(data).digest("hex");
      const archivePath = `storage/${file.relPath}`;
      entries.push({ name: archivePath, data });
      manifestFiles.push({ path: archivePath, sizeBytes: data.length, sha256: fileSha });
    }

    const manifest = {
      version: 1,
      createdAt: dbEntry.createdAt,
      dbFile: "modelscript.db",
      dbSha256,
      storageFileCount: storageFiles.length,
      files: manifestFiles,
    };
    entries.push({ name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8") });

    const zipBuffer = await createZipBuffer(entries);
    fs.writeFileSync(zipPath, zipBuffer);

    const zipSha256 = crypto.createHash("sha256").update(zipBuffer).digest("hex");
    fs.writeFileSync(`${zipPath}.sha256`, `${zipSha256}  ${zipFileName}\n`, "utf8");

    const sigPath = `${zipPath}.sig`;
    if (isBrokerEnabled()) {
      const signedManifest = await brokerSignSnapshotManifest(zipFileName, zipSha256, dbEntry.createdAt);
      fs.writeFileSync(sigPath, JSON.stringify(signedManifest, null, 2) + "\n", "utf8");
    } else {
      try {
        const signedManifest = signSnapshotManifest(zipFileName, zipSha256, dbEntry.createdAt);
        fs.writeFileSync(sigPath, JSON.stringify(signedManifest, null, 2) + "\n", "utf8");
      } catch {
        // Ignore sidecar write error
      }
    }

    return {
      fileName: zipFileName,
      sizeBytes: zipBuffer.length,
      createdAt: dbEntry.createdAt,
      sha256: zipSha256,
    };
  }

  listPublicDbZipSnapshots(): PublicDbSnapshotEntry[] {
    const snapshotDir = path.resolve(this.facade.dbDir, "public-snapshots");
    if (!fs.existsSync(snapshotDir)) {
      return [];
    }
    return fs
      .readdirSync(snapshotDir)
      .filter((name) => /^modelscript-public-[a-zA-Z0-9_-]+\.zip$/.test(name))
      .map((fileName) => {
        const zipPath = path.join(snapshotDir, fileName);
        const stats = fs.statSync(zipPath);
        const sha256 = this.#readOrComputeBackupSha256(zipPath);
        return {
          fileName,
          sizeBytes: stats.size,
          createdAt: stats.mtime.toISOString(),
          sha256,
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.fileName.localeCompare(a.fileName));
  }

  #prunePublicZipSnapshots(keepCount: number): void {
    const safeKeep = Math.max(1, Math.min(100, Math.floor(keepCount)));
    const all = this.listPublicDbZipSnapshots();
    if (all.length <= safeKeep) return;
    for (const item of all.slice(safeKeep)) {
      const zipPath = this.resolvePublicDbSnapshotPath(item.fileName);
      if (!zipPath) continue;
      try {
        fs.unlinkSync(zipPath);
        for (const sidecarPath of [`${zipPath}.sha256`, `${zipPath}.sig`]) {
          if (fs.existsSync(sidecarPath)) {
            fs.unlinkSync(sidecarPath);
          }
        }
      } catch {
        // Ignore unlink errors during pruning
      }
    }
  }

  listPublicDbSnapshots(): PublicDbSnapshotEntry[] {
    const snapshotDir = path.resolve(this.facade.dbDir, "public-snapshots");
    if (!fs.existsSync(snapshotDir)) {
      return [];
    }
    return fs
      .readdirSync(snapshotDir)
      .filter((name) => /^modelscript-public-[a-zA-Z0-9_-]+\.db\.gz$/.test(name))
      .map((fileName) => {
        const gzPath = path.join(snapshotDir, fileName);
        const stats = fs.statSync(gzPath);
        const sha256 = this.#readOrComputeBackupSha256(gzPath);
        return {
          fileName,
          sizeBytes: stats.size,
          createdAt: stats.mtime.toISOString(),
          sha256,
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.fileName.localeCompare(a.fileName));
  }

  resolvePublicDbSnapshotPath(fileName: string): string | null {
    const trimmed = fileName.trim();
    if (!/^modelscript-public-[a-zA-Z0-9_-]+\.(db\.gz|zip)(\.sha256|\.sig)?$/.test(trimmed)) {
      return null;
    }
    const snapshotDir = path.resolve(this.facade.dbDir, "public-snapshots");
    const targetPath = path.resolve(snapshotDir, trimmed);
    const rel = path.relative(snapshotDir, targetPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(targetPath)) {
      return null;
    }
    return targetPath;
  }

  prunePublicDbSnapshots(keepCount: number = 7): { deletedCount: number; deletedFiles: string[] } {
    const safeKeep = Math.max(1, Math.min(100, Math.floor(keepCount)));
    const all = this.listPublicDbSnapshots();
    if (all.length <= safeKeep) {
      return { deletedCount: 0, deletedFiles: [] };
    }
    const deletedFiles: string[] = [];
    for (const item of all.slice(safeKeep)) {
      const gzPath = this.resolvePublicDbSnapshotPath(item.fileName);
      if (!gzPath) continue;
      try {
        fs.unlinkSync(gzPath);
        for (const sidecarPath of [`${gzPath}.sha256`, `${gzPath}.sig`]) {
          if (fs.existsSync(sidecarPath)) {
            try {
              fs.unlinkSync(sidecarPath);
            } catch {
              // Ignore sidecar unlink error
            }
          }
        }
        deletedFiles.push(item.fileName);
      } catch {
        // Ignore unlink errors during pruning
      }
    }
    return { deletedCount: deletedFiles.length, deletedFiles };
  }
}
