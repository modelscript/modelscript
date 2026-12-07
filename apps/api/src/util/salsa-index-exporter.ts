// SPDX-License-Identifier: AGPL-3.0-or-later

import { serializeMemo, stableMemoCacheKey, type QueryEngine } from "@modelscript/runtime";
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { logger } from "./logger.js";

/**
 * Serializes a QueryEngine's state (SymbolIndex and Memos) into a SQLite database.
 * This generated artifact can be served by the registry and hydrated by edge clients.
 */
export async function exportSalsaIndex(engine: QueryEngine, dbPath: string, libraryPath?: string): Promise<void> {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const tmpPath = `${dbPath}.${process.pid}.${Date.now()}.tmp`;
  if (fs.existsSync(tmpPath)) {
    fs.unlinkSync(tmpPath);
  }

  const db = new Database(tmpPath);
  try {
    db.pragma("page_size = 4096");
    db.pragma("journal_mode = DELETE");

    db.exec(`
      CREATE TABLE symbols (
        id INTEGER PRIMARY KEY,
        data TEXT NOT NULL
      );

      CREATE TABLE memos (
        key TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );

      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const insertSymbol = db.prepare(`INSERT OR REPLACE INTO symbols (id, data) VALUES (?, ?)`);
    const insertMemo = db.prepare(`INSERT OR REPLACE INTO memos (key, data) VALUES (?, ?)`);
    const insertMeta = db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`);
    const normLibPath = libraryPath ? libraryPath.replace(/\\/g, "/").replace(/\/?$/, "/") : null;

    const transaction = db.transaction(() => {
      // Schema version for forward compatibility
      insertMeta.run("schema_version", "1");
      insertMeta.run("created_at", new Date().toISOString());

      // Dump symbols (excluding hydrated cross-library dependency symbols)
      for (const [id, entry] of engine.index.symbols.entries()) {
        const resId = entry.resourceId || "";
        if (resId.startsWith("dep-bundle:/")) continue;
        if (path.basename(resId).startsWith("modelscript-") && resId.endsWith(".mo")) continue;
        let normalizedResId = entry.resourceId;
        if (normLibPath && resId) {
          const cleanPath = resId.replace(/\\/g, "/").replace(/^[a-z0-9+-]+:\/\//i, "");
          if (cleanPath.startsWith(normLibPath)) {
            normalizedResId = cleanPath.substring(normLibPath.length);
          } else if (cleanPath.startsWith("/") || /^[a-zA-Z]:\//.test(cleanPath)) {
            continue;
          }
        }
        const toStore = normalizedResId !== entry.resourceId ? { ...entry, resourceId: normalizedResId } : entry;
        insertSymbol.run(id, JSON.stringify(toStore));
      }

      // Dump memos — only those whose values survive JSON serialization.
      // Many queries produce live object instances (ModelicaClassInstance, etc.)
      // that contain circular references and closures.
      let exported = 0;
      let skipped = 0;
      for (const [key, memo] of engine.dumpMemos().entries()) {
        try {
          const stableKey =
            memo.queryName !== undefined && memo.symbolId !== undefined
              ? stableMemoCacheKey(memo.queryName, memo.symbolId, memo.argsHash)
              : key;
          const serialized = JSON.stringify(serializeMemo(memo));
          insertMemo.run(String(stableKey), serialized);
          exported++;
        } catch {
          skipped++;
        }
      }
      if (skipped > 0) {
        logger.info(`[salsa-export] Exported ${exported} memos, skipped ${skipped} non-serializable`);
      }
    });

    transaction();
    db.exec("VACUUM");
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close error on failure path
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  db.close();
  fs.renameSync(tmpPath, dbPath);
}
