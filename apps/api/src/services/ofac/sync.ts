// SPDX-License-Identifier: AGPL-3.0-or-later

import type Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../../util/logger.js";
import { type OfacConfig, resolveOfacConfig } from "./config.js";
import { normalizeEntityName, normalizeIdentifier } from "./normalize.js";
import { type ParsedOfacEntity, streamParseOfacZipBuffer } from "./xml-stream-parser.js";

export interface OfacSnapshotRecord {
  snapshot_id: string;
  sdn_sha256: string;
  cons_sha256: string;
  sdn_etag: string | null;
  sdn_last_modified: string | null;
  cons_etag: string | null;
  cons_last_modified: string | null;
  entity_count: number;
  fetched_at: string;
  status: string;
  is_active: number;
}

export interface OfacSyncResult {
  snapshotId: string | null;
  skipped: boolean;
  reason?: string;
  entityCount: number;
  sdnSha256?: string;
  consSha256?: string;
}

interface DownloadedArchive {
  buffer: Buffer;
  sha256: string;
  etag: string | null;
  lastModified: string | null;
  notModified: boolean;
}

export function getActiveOfacSnapshot(db: Database.Database): OfacSnapshotRecord | null {
  try {
    const row = db
      .prepare(
        "SELECT * FROM ofac_snapshots WHERE is_active = 1 AND status = 'active' ORDER BY fetched_at DESC LIMIT 1",
      )
      .get() as OfacSnapshotRecord | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isFts5Available(db: Database.Database): boolean {
  try {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ofac_names_fts'").get() as
      { name: string } | undefined;
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * Acquire an exclusive lockfile so overlapping cron/worker runs cannot collide.
 * Recovers stale locks older than 30 minutes.
 */
export function acquireOfacLock(lockFilePath: string, staleMs = 30 * 60 * 1000): () => void {
  fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });
  try {
    const fd = fs.openSync(lockFilePath, "wx");
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }), "utf8");
    fs.closeSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      try {
        const stat = fs.statSync(lockFilePath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockFilePath);
          const fd = fs.openSync(lockFilePath, "wx");
          fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }), "utf8");
          fs.closeSync(fd);
        } else {
          throw new Error(`OFAC sync lockfile already held: ${lockFilePath}`, { cause: err });
        }
      } catch (innerErr) {
        if ((innerErr as Error).message.includes("already held")) throw innerErr;
        throw new Error(`OFAC sync lockfile conflict: ${(innerErr as Error).message}`, { cause: innerErr });
      }
    } else {
      throw err;
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      fs.unlinkSync(lockFilePath);
    } catch {
      // ignore if already removed
    }
  };
}

async function downloadArchiveWithRetry(
  url: string,
  opts: {
    timeoutMs: number;
    retries: number;
    etag?: string | null | undefined;
    lastModified?: string | null | undefined;
    fetchImpl?: typeof fetch | undefined;
  },
): Promise<DownloadedArchive> {
  const fetchFn = opts.fetchImpl ?? fetch;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= opts.retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${opts.timeoutMs}ms`)), opts.timeoutMs);
    try {
      const headers: Record<string, string> = {
        "User-Agent": "ModelScript-OFAC-Screener/1.0 (+https://modelscript.org)",
        Accept: "application/zip, application/octet-stream",
      };
      if (opts.etag) headers["If-None-Match"] = opts.etag;
      if (opts.lastModified) headers["If-Modified-Since"] = opts.lastModified;

      const res = await fetchFn(url, { headers, signal: controller.signal });
      if (res.status === 304) {
        return {
          buffer: Buffer.alloc(0),
          sha256: "",
          etag: res.headers.get("etag") ?? opts.etag ?? null,
          lastModified: res.headers.get("last-modified") ?? opts.lastModified ?? null,
          notModified: true,
        };
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText} fetching ${url}`);
      }
      const arrBuf = await res.arrayBuffer();
      const buffer = Buffer.from(arrBuf);
      return {
        buffer,
        sha256: sha256Hex(buffer),
        etag: res.headers.get("etag"),
        lastModified: res.headers.get("last-modified"),
        notModified: false,
      };
    } catch (err) {
      lastErr = err;
      if (attempt < opts.retries) {
        const delayMs = Math.min(8000, 500 * 2 ** attempt);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Atomically ingest `SDN_ENHANCED.ZIP` and `CONS_ENHANCED.ZIP` buffers into SQLite.
 * Skips re-indexing if both SHA-256 hashes match the latest active snapshot.
 * If any error occurs mid-import, rolls back cleanly so live checks never read partial data.
 */
export async function ingestOfacArchives(
  db: Database.Database,
  input: {
    sdnZip: Buffer;
    consZip: Buffer;
    sdnEtag?: string | null;
    sdnLastModified?: string | null;
    consEtag?: string | null;
    consLastModified?: string | null;
    /** Optional hook for testing mid-import failures before commit. */
    onBeforeCommit?: (snapshotId: string) => void;
  },
): Promise<OfacSyncResult> {
  const sdnSha256 = sha256Hex(input.sdnZip);
  const consSha256 = sha256Hex(input.consZip);

  const active = getActiveOfacSnapshot(db);
  if (active && active.sdn_sha256 === sdnSha256 && active.cons_sha256 === consSha256) {
    return {
      snapshotId: active.snapshot_id,
      skipped: true,
      reason: "unchanged_hash",
      entityCount: active.entity_count,
      sdnSha256,
      consSha256,
    };
  }

  // Stream-parse both archives before opening the write transaction so corrupt XML
  // fails loudly without touching the database.
  const entities: ParsedOfacEntity[] = [];
  await streamParseOfacZipBuffer(input.sdnZip, "SDN", (ent) => {
    entities.push(ent);
  });
  await streamParseOfacZipBuffer(input.consZip, "CONS", (ent) => {
    entities.push(ent);
  });

  const snapshotId = `ofac_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const fetchedAt = new Date().toISOString();
  const useFts5 = isFts5Available(db);

  const insertSnapshot = db.prepare(`
    INSERT INTO ofac_snapshots (
      snapshot_id, sdn_sha256, cons_sha256,
      sdn_etag, sdn_last_modified, cons_etag, cons_last_modified,
      entity_count, fetched_at, status, is_active
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'building', 0)
  `);

  const insertEntity = db.prepare(`
    INSERT INTO ofac_entities (
      snapshot_id, source, entity_id, entity_type,
      primary_name, primary_name_norm, programs_json,
      dob_years_json, nationalities_json, countries_json, addresses_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertName = db.prepare(`
    INSERT INTO ofac_names (
      snapshot_id, source, entity_id, name, name_norm, is_primary, alias_type, alias_quality
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertFts = useFts5
    ? db.prepare(`
        INSERT INTO ofac_names_fts (name_norm, snapshot_id, entity_id, source)
        VALUES (?, ?, ?, ?)
      `)
    : null;

  const insertIdentifier = db.prepare(`
    INSERT INTO ofac_identifiers (
      snapshot_id, source, entity_id, id_type, id_value, id_value_norm, country
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const deactivateOld = db.prepare(`
    UPDATE ofac_snapshots SET is_active = 0, status = 'superseded' WHERE is_active = 1
  `);

  const activateNew = db.prepare(`
    UPDATE ofac_snapshots SET is_active = 1, status = 'active' WHERE snapshot_id = ?
  `);

  const runAtomicSwap = db.transaction(() => {
    insertSnapshot.run(
      snapshotId,
      sdnSha256,
      consSha256,
      input.sdnEtag ?? null,
      input.sdnLastModified ?? null,
      input.consEtag ?? null,
      input.consLastModified ?? null,
      entities.length,
      fetchedAt,
    );

    for (const ent of entities) {
      const stripCorp = ent.entityType !== "individual";
      const primaryNorm = normalizeEntityName(ent.primaryName, stripCorp);
      insertEntity.run(
        snapshotId,
        ent.source,
        ent.entityId,
        ent.entityType,
        ent.primaryName,
        primaryNorm,
        JSON.stringify(ent.programs),
        JSON.stringify(ent.dobYears),
        JSON.stringify(ent.nationalities),
        JSON.stringify(ent.countries),
        JSON.stringify(ent.addresses),
      );

      const seenNorms = new Set<string>();
      for (const alias of ent.aliases) {
        const nameNorm = normalizeEntityName(alias.name, stripCorp);
        if (!nameNorm) continue;
        insertName.run(
          snapshotId,
          ent.source,
          ent.entityId,
          alias.name,
          nameNorm,
          alias.isPrimary ? 1 : 0,
          alias.aliasType ?? null,
          alias.aliasQuality ?? null,
        );
        if (insertFts && !seenNorms.has(nameNorm)) {
          seenNorms.add(nameNorm);
          insertFts.run(nameNorm, snapshotId, ent.entityId, ent.source);
        }
      }

      for (const ident of ent.identifiers) {
        const normVal = normalizeIdentifier(ident.idValue, ident.idType);
        if (!normVal) continue;
        insertIdentifier.run(
          snapshotId,
          ent.source,
          ent.entityId,
          ident.idType,
          ident.idValue,
          normVal,
          ident.country ?? null,
        );
      }
    }

    if (input.onBeforeCommit) {
      input.onBeforeCommit(snapshotId);
    }

    deactivateOld.run();
    activateNew.run(snapshotId);
  });

  runAtomicSwap();

  return {
    snapshotId,
    skipped: false,
    entityCount: entities.length,
    sdnSha256,
    consSha256,
  };
}

/**
 * Full download + lockfile + conditional ETag/Last-Modified + SHA-256 + atomic DB ingestion.
 * Never throws if a valid snapshot already exists and `throwOnError` is false (default for background polling).
 */
export async function syncOfacFromTreasury(
  db: Database.Database,
  options?: {
    config?: OfacConfig;
    fetchImpl?: typeof fetch;
    throwOnError?: boolean;
  },
): Promise<OfacSyncResult> {
  const cfg = options?.config ?? resolveOfacConfig();
  const release = acquireOfacLock(cfg.lockFilePath);

  try {
    const active = getActiveOfacSnapshot(db);
    const [sdnRes, consRes] = await Promise.all([
      downloadArchiveWithRetry(cfg.sdnUrl, {
        timeoutMs: cfg.httpTimeoutMs,
        retries: cfg.httpRetries,
        etag: active?.sdn_etag,
        lastModified: active?.sdn_last_modified,
        fetchImpl: options?.fetchImpl,
      }),
      downloadArchiveWithRetry(cfg.consUrl, {
        timeoutMs: cfg.httpTimeoutMs,
        retries: cfg.httpRetries,
        etag: active?.cons_etag,
        lastModified: active?.cons_last_modified,
        fetchImpl: options?.fetchImpl,
      }),
    ]);

    if (sdnRes.notModified && consRes.notModified && active) {
      return {
        snapshotId: active.snapshot_id,
        skipped: true,
        reason: "http_304_not_modified",
        entityCount: active.entity_count,
        sdnSha256: active.sdn_sha256,
        consSha256: active.cons_sha256,
      };
    }

    const sdnCachePath = path.join(cfg.cacheDir, "SDN_ENHANCED.ZIP");
    const consCachePath = path.join(cfg.cacheDir, "CONS_ENHANCED.ZIP");
    fs.mkdirSync(cfg.cacheDir, { recursive: true });

    const sdnZip = sdnRes.notModified ? fs.readFileSync(sdnCachePath) : sdnRes.buffer;
    const consZip = consRes.notModified ? fs.readFileSync(consCachePath) : consRes.buffer;

    const result = await ingestOfacArchives(db, {
      sdnZip,
      consZip,
      sdnEtag: sdnRes.etag,
      sdnLastModified: sdnRes.lastModified,
      consEtag: consRes.etag,
      consLastModified: consRes.lastModified,
    });

    if (!sdnRes.notModified) fs.writeFileSync(sdnCachePath, sdnZip);
    if (!consRes.notModified) fs.writeFileSync(consCachePath, consZip);

    logger.info(
      `[OFAC] Snapshot ${result.snapshotId} ${result.skipped ? `skipped (${result.reason})` : `activated (${result.entityCount} entities)`}.`,
      {
        component: "OfacSync",
        snapshotId: result.snapshotId,
        skipped: result.skipped,
        entityCount: result.entityCount,
      },
    );

    return result;
  } catch (err) {
    const active = getActiveOfacSnapshot(db);
    if (!options?.throwOnError && active) {
      logger.warn(`[OFAC] Refresh failed; retaining active snapshot ${active.snapshot_id}: ${(err as Error).message}`, {
        component: "OfacSync",
        snapshotId: active.snapshot_id,
      });
      return {
        snapshotId: active.snapshot_id,
        skipped: true,
        reason: "refresh_failed_retained_active",
        entityCount: active.entity_count,
        sdnSha256: active.sdn_sha256,
        consSha256: active.cons_sha256,
      };
    }
    throw err;
  } finally {
    release();
  }
}
