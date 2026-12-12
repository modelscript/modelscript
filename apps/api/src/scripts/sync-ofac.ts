// SPDX-License-Identifier: AGPL-3.0-or-later

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { allMigrations, SqliteMigrationRunner } from "../migrations/index.js";
import {
  acquireOfacLock,
  ingestOfacArchives,
  resolveOfacConfig,
  sha256Hex,
  streamParseOfacZipBuffer,
} from "../services/ofac/index.js";

function parseArgs(argv: string[]): {
  cacheDir?: string | undefined;
  dbPath?: string | undefined;
  allowStaleOnNetworkError: boolean;
} {
  let cacheDir: string | undefined;
  let dbPath: string | undefined;
  let allowStaleOnNetworkError = false;
  for (const arg of argv) {
    if (arg.startsWith("--cache-dir=")) cacheDir = arg.slice("--cache-dir=".length);
    else if (arg.startsWith("--db-path=")) dbPath = arg.slice("--db-path=".length);
    else if (arg === "--allow-stale-on-network-error") allowStaleOnNetworkError = true;
  }
  return { cacheDir, dbPath, allowStaleOnNetworkError };
}

async function fetchWithTimeoutAndRetry(
  url: string,
  opts: { timeoutMs: number; retries: number; etag?: string | null; lastModified?: string | null },
): Promise<{ buffer: Buffer; etag: string | null; lastModified: string | null; notModified: boolean }> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= opts.retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${opts.timeoutMs}ms`)), opts.timeoutMs);
    try {
      const headers: Record<string, string> = {
        "User-Agent": "ModelScript-OFAC-CI-Sync/1.0 (+https://modelscript.org)",
        Accept: "application/zip, application/octet-stream",
      };
      if (opts.etag) headers["If-None-Match"] = opts.etag;
      if (opts.lastModified) headers["If-Modified-Since"] = opts.lastModified;

      const res = await fetch(url, { headers, signal: controller.signal });
      if (res.status === 304) {
        return {
          buffer: Buffer.alloc(0),
          etag: res.headers.get("etag") ?? opts.etag ?? null,
          lastModified: res.headers.get("last-modified") ?? opts.lastModified ?? null,
          notModified: true,
        };
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      return {
        buffer,
        etag: res.headers.get("etag"),
        lastModified: res.headers.get("last-modified"),
        notModified: false,
      };
    } catch (err) {
      lastErr = err;
      if (attempt < opts.retries) {
        await new Promise((r) => setTimeout(r, Math.min(8000, 500 * 2 ** attempt)));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cfg = resolveOfacConfig();
  const cacheDir = args.cacheDir || cfg.cacheDir;
  fs.mkdirSync(cacheDir, { recursive: true });

  const sdnPath = path.join(cacheDir, "SDN_ENHANCED.ZIP");
  const consPath = path.join(cacheDir, "CONS_ENHANCED.ZIP");
  const manifestPath = path.join(cacheDir, "manifest.json");

  let prevManifest: {
    sdnEtag?: string | null;
    sdnLastModified?: string | null;
    consEtag?: string | null;
    consLastModified?: string | null;
    sdnSha256?: string;
    consSha256?: string;
  } = {};
  if (fs.existsSync(manifestPath)) {
    try {
      prevManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch {
      prevManifest = {};
    }
  }

  const release = acquireOfacLock(cfg.lockFilePath);
  try {
    let sdnZip: Buffer;
    let consZip: Buffer;
    let sdnEtag = prevManifest.sdnEtag ?? null;
    let sdnLastModified = prevManifest.sdnLastModified ?? null;
    let consEtag = prevManifest.consEtag ?? null;
    let consLastModified = prevManifest.consLastModified ?? null;

    try {
      const [sdnRes, consRes] = await Promise.all([
        fetchWithTimeoutAndRetry(cfg.sdnUrl, {
          timeoutMs: cfg.httpTimeoutMs,
          retries: cfg.httpRetries,
          etag: sdnEtag,
          lastModified: sdnLastModified,
        }),
        fetchWithTimeoutAndRetry(cfg.consUrl, {
          timeoutMs: cfg.httpTimeoutMs,
          retries: cfg.httpRetries,
          etag: consEtag,
          lastModified: consLastModified,
        }),
      ]);

      sdnEtag = sdnRes.etag;
      sdnLastModified = sdnRes.lastModified;
      consEtag = consRes.etag;
      consLastModified = consRes.lastModified;

      sdnZip = sdnRes.notModified ? fs.readFileSync(sdnPath) : sdnRes.buffer;
      consZip = consRes.notModified ? fs.readFileSync(consPath) : consRes.buffer;
    } catch (netErr) {
      if (args.allowStaleOnNetworkError && fs.existsSync(sdnPath) && fs.existsSync(consPath)) {
        process.stderr.write(
          `[OFAC Sync] WARNING: Treasury fetch failed (${(netErr as Error).message}); reusing cached snapshot in ${cacheDir}.\n`,
        );
        sdnZip = fs.readFileSync(sdnPath);
        consZip = fs.readFileSync(consPath);
      } else {
        throw netErr;
      }
    }

    // Stream-parse & validate XML integrity (fails loudly on corrupt/unparseable XML)
    const sdnParse = await streamParseOfacZipBuffer(sdnZip, "SDN", () => {});
    const consParse = await streamParseOfacZipBuffer(consZip, "CONS", () => {});
    if (sdnParse.entityCount === 0 && consParse.entityCount === 0) {
      throw new Error("OFAC XML validation failed: parsed 0 entities from both SDN and CONS archives");
    }

    const sdnSha256 = sha256Hex(sdnZip);
    const consSha256 = sha256Hex(consZip);

    fs.writeFileSync(sdnPath, sdnZip);
    fs.writeFileSync(consPath, consZip);
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          fetchedAt: new Date().toISOString(),
          sdnSha256,
          consSha256,
          sdnEtag,
          sdnLastModified,
          consEtag,
          consLastModified,
          sdnEntities: sdnParse.entityCount,
          consEntities: consParse.entityCount,
        },
        null,
        2,
      ),
      "utf8",
    );

    if (args.dbPath) {
      fs.mkdirSync(path.dirname(args.dbPath), { recursive: true });
      const db = new Database(args.dbPath);
      try {
        new SqliteMigrationRunner(db, args.dbPath).runPendingSync(allMigrations);
        const res = await ingestOfacArchives(db, {
          sdnZip,
          consZip,
          sdnEtag,
          sdnLastModified,
          consEtag,
          consLastModified,
        });
        process.stdout.write(
          `[OFAC Sync] DB snapshot=${res.snapshotId} skipped=${res.skipped} entities=${res.entityCount}\n`,
        );
      } finally {
        db.close();
      }
    }

    process.stdout.write(
      `[OFAC Sync] Ready: sdn=${sdnParse.entityCount} (${sdnSha256.slice(0, 12)}), cons=${consParse.entityCount} (${consSha256.slice(0, 12)})\n`,
    );
  } finally {
    release();
  }
}

main().catch((err) => {
  process.stderr.write(`[OFAC Sync] ERROR: ${(err as Error).message}\n`);
  process.exit(1);
});
