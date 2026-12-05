// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiStructure } from "@modelscript/gdsii";
import type { LibertyCell, LibertyLibrary } from "../formats/liberty.js";
import {
  decodeMsgdsCellChunk,
  decodeMslef,
  decodeMslibCellChunk,
  sha256HexSync,
  type PdkTrackFootprints,
} from "./binary-codecs.js";
import type { PdkByteRange, PdkManifest, PdkMirrorEndpoint } from "./manifest.js";
import type { PdkCacheStats, PdkProvider } from "./provider.js";

export interface PdkChunkCache {
  readonly backend: "memory" | "opfs" | "fs";
  get(key: string): Promise<Uint8Array | undefined>;
  set(key: string, data: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  stats(): Promise<{ cachedBytes: number; cachedChunks: number }>;
}

/** Bounded LRU in-memory chunk cache (default max 128 MB). */
export class MemoryPdkCache implements PdkChunkCache {
  public readonly backend = "memory" as const;
  private readonly entries = new Map<string, Uint8Array>();
  private totalBytes = 0;

  constructor(private readonly maxBytes: number = 128 * 1024 * 1024) {}

  public async get(key: string): Promise<Uint8Array | undefined> {
    const val = this.entries.get(key);
    if (!val) return undefined;
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, val);
    return val;
  }

  public async set(key: string, data: Uint8Array): Promise<void> {
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.byteLength;
      this.entries.delete(key);
    }
    this.entries.set(key, data);
    this.totalBytes += data.byteLength;

    while (this.totalBytes > this.maxBytes && this.entries.size > 1) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldest.byteLength;
    }
  }

  public async delete(key: string): Promise<void> {
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.byteLength;
      this.entries.delete(key);
    }
  }

  public async clear(): Promise<void> {
    this.entries.clear();
    this.totalBytes = 0;
  }

  public async stats(): Promise<{ cachedBytes: number; cachedChunks: number }> {
    return { cachedBytes: this.totalBytes, cachedChunks: this.entries.size };
  }
}

interface BuiltinFsLike {
  existsSync(p: string): boolean;
  mkdirSync(p: string, opts?: { recursive?: boolean }): void;
  readFileSync(p: string): Uint8Array;
  writeFileSync(p: string, data: Uint8Array): void;
  readdirSync(p: string, opts?: { withFileTypes?: boolean }): Array<{ name: string; isFile(): boolean }>;
  statSync(p: string): { size: number; mtimeMs: number };
  unlinkSync(p: string): void;
  rmSync(p: string, opts?: { recursive?: boolean; force?: boolean }): void;
}

interface BuiltinPathLike {
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
}

interface BuiltinOsLike {
  homedir(): string;
}

function getBuiltin<T>(specifier: string): T | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  return proc?.getBuiltinModule?.(specifier) as T | undefined;
}

function sanitizeKey(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** Persistent Node.js filesystem LRU cache defaulting to `~/.cache/modelscript/pdk/`. */
export class FsPdkCache implements PdkChunkCache {
  public readonly backend = "fs" as const;
  public readonly cacheDir: string;
  private readonly fs: BuiltinFsLike;
  private readonly path: BuiltinPathLike;

  constructor(
    cacheDir?: string,
    private readonly maxBytes: number = 2 * 1024 * 1024 * 1024,
  ) {
    const fs = getBuiltin<BuiltinFsLike>("node:fs");
    const path = getBuiltin<BuiltinPathLike>("node:path");
    const os = getBuiltin<BuiltinOsLike>("node:os");
    if (!fs || !path) {
      throw new Error("FsPdkCache requires a Node.js host environment.");
    }
    this.fs = fs;
    this.path = path;
    this.cacheDir = path.resolve(cacheDir ?? path.join(os?.homedir() ?? ".", ".cache", "modelscript", "pdk"));
    this.fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  public async get(key: string): Promise<Uint8Array | undefined> {
    const file = this.path.join(this.cacheDir, sanitizeKey(key));
    if (!this.fs.existsSync(file)) return undefined;
    try {
      return new Uint8Array(this.fs.readFileSync(file));
    } catch {
      return undefined;
    }
  }

  public async set(key: string, data: Uint8Array): Promise<void> {
    this.fs.mkdirSync(this.cacheDir, { recursive: true });
    const file = this.path.join(this.cacheDir, sanitizeKey(key));
    this.fs.writeFileSync(file, data);
    await this.evictIfNeeded();
  }

  public async delete(key: string): Promise<void> {
    const file = this.path.join(this.cacheDir, sanitizeKey(key));
    if (this.fs.existsSync(file)) this.fs.unlinkSync(file);
  }

  public async clear(): Promise<void> {
    if (this.fs.existsSync(this.cacheDir)) {
      this.fs.rmSync(this.cacheDir, { recursive: true, force: true });
      this.fs.mkdirSync(this.cacheDir, { recursive: true });
    }
  }

  public async stats(): Promise<{ cachedBytes: number; cachedChunks: number }> {
    if (!this.fs.existsSync(this.cacheDir)) return { cachedBytes: 0, cachedChunks: 0 };
    let cachedBytes = 0;
    let cachedChunks = 0;
    for (const ent of this.fs.readdirSync(this.cacheDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      cachedChunks++;
      cachedBytes += this.fs.statSync(this.path.join(this.cacheDir, ent.name)).size;
    }
    return { cachedBytes, cachedChunks };
  }

  private async evictIfNeeded(): Promise<void> {
    const entries: Array<{ full: string; size: number; mtimeMs: number }> = [];
    let total = 0;
    for (const ent of this.fs.readdirSync(this.cacheDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const full = this.path.join(this.cacheDir, ent.name);
      const st = this.fs.statSync(full);
      entries.push({ full, size: st.size, mtimeMs: st.mtimeMs });
      total += st.size;
    }
    if (total <= this.maxBytes) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of entries) {
      if (total <= this.maxBytes) break;
      try {
        this.fs.unlinkSync(item.full);
        total -= item.size;
      } catch {
        // Ignore concurrent deletion
      }
    }
  }
}

interface OpfsFileHandleLike {
  getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; size: number; lastModified: number }>;
  createWritable(): Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void> }>;
}

interface OpfsDirHandleLike {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<OpfsDirHandleLike>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<OpfsFileHandleLike>;
  removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterableIterator<[string, { kind: "file" | "directory" } & OpfsFileHandleLike]>;
}

/** Browser Origin Private File System (OPFS) persistent cache with quota-aware eviction. */
export class OpfsPdkCache implements PdkChunkCache {
  public readonly backend = "opfs" as const;
  private readonly memFallback = new MemoryPdkCache();
  private readonly dirName = "modelscript-pdk-cache";

  constructor(private readonly maxBytes: number = 1024 * 1024 * 1024) {}

  private async getCacheDir(): Promise<OpfsDirHandleLike | null> {
    const nav = (
      globalThis as unknown as { navigator?: { storage?: { getDirectory?: () => Promise<OpfsDirHandleLike> } } }
    ).navigator;
    if (!nav?.storage?.getDirectory) return null;
    try {
      const root = await nav.storage.getDirectory();
      return await root.getDirectoryHandle(this.dirName, { create: true });
    } catch {
      return null;
    }
  }

  public async get(key: string): Promise<Uint8Array | undefined> {
    const memHit = await this.memFallback.get(key);
    if (memHit) return memHit;
    const dir = await this.getCacheDir();
    if (!dir) return undefined;
    try {
      const fh = await dir.getFileHandle(sanitizeKey(key), { create: false });
      const file = await fh.getFile();
      const bytes = new Uint8Array(await file.arrayBuffer());
      await this.memFallback.set(key, bytes);
      return bytes;
    } catch {
      return undefined;
    }
  }

  public async set(key: string, data: Uint8Array): Promise<void> {
    await this.memFallback.set(key, data);
    const dir = await this.getCacheDir();
    if (!dir) return;
    try {
      const fh = await dir.getFileHandle(sanitizeKey(key), { create: true });
      const wr = await fh.createWritable();
      await wr.write(Uint8Array.from(data));
      await wr.close();
      await this.enforceQuota(dir);
    } catch {
      // OPFS write unavailable; memory LRU already retains chunk
    }
  }

  public async delete(key: string): Promise<void> {
    await this.memFallback.delete(key);
    const dir = await this.getCacheDir();
    if (!dir) return;
    try {
      await dir.removeEntry(sanitizeKey(key));
    } catch {
      // Missing entry
    }
  }

  public async clear(): Promise<void> {
    await this.memFallback.clear();
    const nav = (
      globalThis as unknown as { navigator?: { storage?: { getDirectory?: () => Promise<OpfsDirHandleLike> } } }
    ).navigator;
    if (!nav?.storage?.getDirectory) return;
    try {
      const root = await nav.storage.getDirectory();
      await root.removeEntry(this.dirName, { recursive: true });
    } catch {
      // Directory absent
    }
  }

  public async stats(): Promise<{ cachedBytes: number; cachedChunks: number }> {
    const dir = await this.getCacheDir();
    if (!dir) return this.memFallback.stats();
    let cachedBytes = 0;
    let cachedChunks = 0;
    try {
      for await (const [, handle] of dir.entries()) {
        if (handle.kind !== "file") continue;
        const f = await handle.getFile();
        cachedBytes += f.size;
        cachedChunks++;
      }
      return { cachedBytes, cachedChunks };
    } catch {
      return this.memFallback.stats();
    }
  }

  private async enforceQuota(dir: OpfsDirHandleLike): Promise<void> {
    let budget = this.maxBytes;
    const nav = (
      globalThis as { navigator?: { storage?: { estimate?: () => Promise<{ quota?: number; usage?: number }> } } }
    ).navigator;
    try {
      const est = await nav?.storage?.estimate?.();
      if (est?.quota) {
        budget = Math.min(this.maxBytes, Math.floor(est.quota * 0.4));
      }
    } catch {
      // Ignore quota API error
    }

    const items: Array<{ name: string; size: number; lastModified: number }> = [];
    let total = 0;
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind !== "file") continue;
      const f = await handle.getFile();
      items.push({ name, size: f.size, lastModified: f.lastModified });
      total += f.size;
    }
    if (total <= budget) return;
    items.sort((a, b) => a.lastModified - b.lastModified);
    for (const item of items) {
      if (total <= budget) break;
      await dir.removeEntry(item.name);
      total -= item.size;
    }
  }
}

/** Creates the best persistent PDK cache for the current runtime (`FsPdkCache` in Node, `OpfsPdkCache` in Browser). */
export function createDefaultPdkCache(cacheDir?: string): PdkChunkCache {
  if (getBuiltin("node:fs")) {
    return new FsPdkCache(cacheDir);
  }
  return new OpfsPdkCache();
}

export interface HttpRangePdkOptions {
  manifest: PdkManifest;
  mirrors?: PdkMirrorEndpoint[] | undefined;
  cache?: PdkChunkCache | undefined;
  /** Maximum byte gap merged into one coalesced HTTP Range request (default: 16 KB). */
  maxCoalesceGapBytes?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

interface CoalescedSpan {
  start: number;
  endInclusive: number;
  items: Array<{ name: string; range: PdkByteRange }>;
}

function coalesceRanges(
  namedRanges: Array<{ name: string; range: PdkByteRange }>,
  maxGapBytes: number,
): CoalescedSpan[] {
  if (namedRanges.length === 0) return [];
  const sorted = [...namedRanges].sort((a, b) => a.range.offset - b.range.offset);
  const first = sorted[0]!;
  const spans: CoalescedSpan[] = [
    {
      start: first.range.offset,
      endInclusive: first.range.offset + first.range.length - 1,
      items: [first],
    },
  ];

  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const curStart = cur.range.offset;
    const curEnd = cur.range.offset + cur.range.length - 1;
    const prev = spans[spans.length - 1]!;
    if (curStart <= prev.endInclusive + maxGapBytes + 1) {
      prev.endInclusive = Math.max(prev.endInclusive, curEnd);
      prev.items.push(cur);
    } else {
      spans.push({ start: curStart, endInclusive: curEnd, items: [cur] });
    }
  }
  return spans;
}

/**
 * Lazy HTTP Range PDK provider with S3 + GitHub Releases multi-mirror failover,
 * byte-range coalescing, SHA-256 verification, and persistent OPFS / Node filesystem caching.
 */
export class HttpRangePdkProvider implements PdkProvider {
  private readonly mirrors: PdkMirrorEndpoint[];
  private readonly cache: PdkChunkCache;
  private readonly maxCoalesceGapBytes: number;
  private readonly fetchFn: typeof fetch;
  private hits = 0;
  private misses = 0;

  constructor(private readonly options: HttpRangePdkOptions) {
    this.mirrors = [...(options.mirrors ?? options.manifest.mirrors)].sort(
      (a, b) => (a.priority ?? 10) - (b.priority ?? 10),
    );
    this.cache = options.cache ?? createDefaultPdkCache();
    this.maxCoalesceGapBytes = options.maxCoalesceGapBytes ?? 16 * 1024;
    this.fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  public async getManifest(): Promise<PdkManifest> {
    return this.options.manifest;
  }

  private async fetchFromMirrors(
    relFile: string,
    range?: { start: number; endInclusive: number },
  ): Promise<Uint8Array> {
    if (this.mirrors.length === 0) {
      throw new Error(`PDK '${this.options.manifest.id}' has no remote mirror endpoints configured.`);
    }
    const cleanRel = relFile.replace(/^\/+/, "");
    let lastErr: unknown;

    for (const mirror of this.mirrors) {
      const url = `${mirror.baseUrl.replace(/\/+$/, "")}/${cleanRel}`;
      const headers: Record<string, string> = {};
      if (range) {
        headers["Range"] = `bytes=${range.start}-${range.endInclusive}`;
      }
      try {
        const resp = await this.fetchFn(url, { headers });
        if (!resp.ok) {
          lastErr = new Error(`HTTP ${resp.status} fetching ${url}`);
          continue;
        }
        const full = new Uint8Array(await resp.arrayBuffer());
        // Handle servers ignoring Range (200 OK instead of 206 Partial Content) cleanly
        if (range && resp.status === 200 && full.length > range.endInclusive + 1) {
          return full.subarray(range.start, range.endInclusive + 1);
        }
        return full;
      } catch (err) {
        lastErr = err;
      }
    }

    throw new Error(
      `All mirrors failed for '${cleanRel}': ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    );
  }

  private verifyDigestIfReal(bytes: Uint8Array, expected?: string): void {
    if (!expected || expected === "builtin" || expected === "pending-publish" || expected.length !== 64) {
      return;
    }
    const actual = sha256HexSync(bytes);
    if (actual !== expected) {
      throw new Error(`PDK integrity check failed: expected sha256=${expected}, got ${actual}.`);
    }
  }

  public async getFootprints(trackId: string): Promise<PdkTrackFootprints> {
    const track = this.options.manifest.tracks.find((t) => t.id === trackId) ?? this.options.manifest.tracks[0];
    if (!track) throw new Error(`No tracks declared in PDK '${this.options.manifest.id}'.`);

    const cacheKey = `${this.options.manifest.id}_${track.id}_mslef_${track.mslefSha256}`;
    let bytes = await this.cache.get(cacheKey);
    if (bytes) {
      this.hits++;
    } else {
      this.misses++;
      bytes = await this.fetchFromMirrors(track.mslefFile);
      this.verifyDigestIfReal(bytes, track.mslefSha256);
      await this.cache.set(cacheKey, bytes);
    }
    return decodeMslef(bytes);
  }

  private async fetchNamedCellChunks(
    fileKeyPrefix: string,
    relFile: string,
    wholeFileSha: string,
    allRanges: Record<string, PdkByteRange>,
    requestedNames: readonly string[],
  ): Promise<Map<string, Uint8Array>> {
    const out = new Map<string, Uint8Array>();
    const fullKey = `${fileKeyPrefix}_full_${wholeFileSha}`;
    const wholeCached = await this.cache.get(fullKey);
    const missing: Array<{ name: string; range: PdkByteRange }> = [];
    const targetNames = requestedNames.length > 0 ? requestedNames : Object.keys(allRanges);

    for (const name of targetNames) {
      const range = allRanges[name];
      if (!range) continue;
      if (wholeCached) {
        this.hits++;
        out.set(name, wholeCached.subarray(range.offset, range.offset + range.length));
        continue;
      }
      const chunkKey = `${fileKeyPrefix}_cell_${name}_${range.sha256 ?? `${range.offset}_${range.length}`}`;
      const hit = await this.cache.get(chunkKey);
      if (hit) {
        this.hits++;
        out.set(name, hit);
      } else {
        this.misses++;
        missing.push({ name, range });
      }
    }

    if (missing.length > 0) {
      const spans = coalesceRanges(missing, this.maxCoalesceGapBytes);
      for (const span of spans) {
        const spanBytes = await this.fetchFromMirrors(relFile, {
          start: span.start,
          endInclusive: span.endInclusive,
        });
        for (const item of span.items) {
          const localStart = item.range.offset - span.start;
          const slice = spanBytes.subarray(localStart, localStart + item.range.length);
          this.verifyDigestIfReal(slice, item.range.sha256);
          out.set(item.name, slice);
          const chunkKey = `${fileKeyPrefix}_cell_${item.name}_${item.range.sha256 ?? `${item.range.offset}_${item.range.length}`}`;
          await this.cache.set(chunkKey, slice);
        }
      }
    }
    return out;
  }

  public async getCellTiming(trackId: string, cornerId: string, cellNames: readonly string[]): Promise<LibertyLibrary> {
    const track = this.options.manifest.tracks.find((t) => t.id === trackId) ?? this.options.manifest.tracks[0];
    if (!track) throw new Error(`No tracks declared in PDK '${this.options.manifest.id}'.`);
    const corner = track.corners.find((c) => c.id === cornerId) ?? track.corners[0];
    if (!corner) throw new Error(`No corners declared in track '${track.id}'.`);

    const chunks = await this.fetchNamedCellChunks(
      `${this.options.manifest.id}_${track.id}_${corner.id}_mslib`,
      corner.mslibFile,
      corner.sha256,
      corner.cellRanges,
      cellNames,
    );

    const cells: Record<string, LibertyCell> = {};
    for (const [name, chunk] of chunks) {
      cells[name] = decodeMslibCellChunk(chunk);
    }

    return {
      name: `${this.options.manifest.id}_${track.id}_${corner.id}`,
      timeUnitNs: 1,
      capUnitFf: 1,
      nominalVoltageV: corner.voltageV,
      nominalTempC: corner.tempC,
      cells,
    };
  }

  public async getCellGdsMacros(
    trackId: string,
    cellNames: readonly string[],
  ): Promise<Record<string, GdsiiStructure>> {
    const track = this.options.manifest.tracks.find((t) => t.id === trackId) ?? this.options.manifest.tracks[0];
    if (!track) throw new Error(`No tracks declared in PDK '${this.options.manifest.id}'.`);

    const chunks = await this.fetchNamedCellChunks(
      `${this.options.manifest.id}_${track.id}_msgds`,
      track.msgdsFile,
      track.msgdsSha256,
      track.cellGdsRanges,
      cellNames,
    );

    const out: Record<string, GdsiiStructure> = {};
    for (const [name, chunk] of chunks) {
      out[name] = decodeMsgdsCellChunk(chunk);
    }
    return out;
  }

  /** Prefetches an entire track's `.mslef`, `.msgds`, and active corner `.mslib` blobs into local persistent cache. */
  public async pinTrackOffline(
    trackId: string,
    cornerId?: string,
  ): Promise<{ downloadedBytes: number; chunks: number }> {
    const track = this.options.manifest.tracks.find((t) => t.id === trackId) ?? this.options.manifest.tracks[0];
    if (!track) throw new Error(`No tracks declared in PDK '${this.options.manifest.id}'.`);
    const corner = track.corners.find((c) => c.id === cornerId) ?? track.corners[0];
    let downloadedBytes = 0;
    let chunks = 0;

    const mslefKey = `${this.options.manifest.id}_${track.id}_mslef_${track.mslefSha256}`;
    if (!(await this.cache.get(mslefKey))) {
      const b = await this.fetchFromMirrors(track.mslefFile);
      this.verifyDigestIfReal(b, track.mslefSha256);
      await this.cache.set(mslefKey, b);
      downloadedBytes += b.byteLength;
      chunks++;
    }

    const msgdsFullKey = `${this.options.manifest.id}_${track.id}_msgds_full_${track.msgdsSha256}`;
    if (!(await this.cache.get(msgdsFullKey))) {
      const b = await this.fetchFromMirrors(track.msgdsFile);
      this.verifyDigestIfReal(b, track.msgdsSha256);
      await this.cache.set(msgdsFullKey, b);
      downloadedBytes += b.byteLength;
      chunks++;
    }

    if (corner) {
      const mslibFullKey = `${this.options.manifest.id}_${track.id}_${corner.id}_mslib_full_${corner.sha256}`;
      if (!(await this.cache.get(mslibFullKey))) {
        const b = await this.fetchFromMirrors(corner.mslibFile);
        this.verifyDigestIfReal(b, corner.sha256);
        await this.cache.set(mslibFullKey, b);
        downloadedBytes += b.byteLength;
        chunks++;
      }
    }

    return { downloadedBytes, chunks };
  }

  public async getCacheStats(): Promise<PdkCacheStats> {
    const s = await this.cache.stats();
    return {
      cachedBytes: s.cachedBytes,
      remoteBytes: this.options.manifest.totalRemoteBytes,
      cachedChunks: s.cachedChunks,
      hits: this.hits,
      misses: this.misses,
      backend: this.cache.backend,
    };
  }

  public async clearCache(): Promise<void> {
    this.hits = 0;
    this.misses = 0;
    await this.cache.clear();
  }
}
