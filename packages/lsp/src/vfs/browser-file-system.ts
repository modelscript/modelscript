// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Dirent, FileSystem, Stats } from "@modelscript/dsl/utils";
import { inflateSync, unzipSync } from "fflate";

export interface MemFile {
  content?: string | undefined;
  binary: Uint8Array;
}

interface LazyZipEntry {
  zip: Uint8Array;
  localHeaderOffset: number;
  compressedSize: number;
  uncompressedSize: number;
  method: number;
}

export interface MemDir {
  children: Map<string, boolean>; // name → isDirectory
}

export const MAX_LAZY_MATERIALIZED_FILES = 128;
export const MAX_LAZY_MATERIALIZED_BYTES = 16 * 1024 * 1024;

export class BrowserFileSystem implements FileSystem {
  static readonly #encoder = new TextEncoder();
  static readonly #decoder = new TextDecoder();
  readonly #files = new Map<string, MemFile>();
  readonly #lazyFiles = new Map<string, LazyZipEntry>();
  readonly #lazyMaterialized = new Map<string, MemFile>();
  #lazyMaterializedBytes = 0;
  readonly #dirs = new Map<string, MemDir>();

  /** Normalise a path: collapse double-slashes, remove trailing slash */
  #norm(p: string): string {
    return p.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
  }

  #deleteLazyMaterialized(p: string): void {
    const prev = this.#lazyMaterialized.get(p);
    if (prev) {
      this.#lazyMaterialized.delete(p);
      this.#lazyMaterializedBytes = Math.max(0, this.#lazyMaterializedBytes - prev.binary.byteLength);
    }
  }

  #getLazyMaterialized(p: string): MemFile | undefined {
    const entry = this.#lazyMaterialized.get(p);
    if (entry !== undefined) {
      this.#lazyMaterialized.delete(p);
      this.#lazyMaterialized.set(p, entry);
    }
    return entry;
  }

  #setLazyMaterialized(p: string, mem: MemFile): void {
    this.#deleteLazyMaterialized(p);
    this.#lazyMaterialized.set(p, mem);
    this.#lazyMaterializedBytes += mem.binary.byteLength;
    while (
      this.#lazyMaterialized.size > MAX_LAZY_MATERIALIZED_FILES ||
      this.#lazyMaterializedBytes > MAX_LAZY_MATERIALIZED_BYTES
    ) {
      const oldest = this.#lazyMaterialized.keys().next();
      if (oldest.done) break;
      this.#deleteLazyMaterialized(oldest.value);
    }
  }

  #ensureParents(p: string): void {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/") || "/";
      const child = parts[i]!;
      const isDir = i < parts.length - 1;
      let dirEntry = this.#dirs.get(dir);
      if (!dirEntry) {
        dirEntry = { children: new Map() };
        this.#dirs.set(dir, dirEntry);
      }
      if (!dirEntry.children.has(child)) {
        dirEntry.children.set(child, isDir);
      } else if (isDir) {
        dirEntry.children.set(child, true);
      }
    }
  }

  /** Add a file from zip decompression */
  addFile(path: string, data: Uint8Array): void {
    const p = this.#norm(path);
    this.#deleteLazyMaterialized(p);
    this.#lazyFiles.delete(p);
    this.#files.set(p, { binary: data });
    this.#ensureParents(p);
  }

  /** Write a non-lazy file (explicit user/workspace buffer, never LRU-evicted). */
  write(path: string, content: string | Uint8Array): void {
    const p = this.#norm(path);
    this.#deleteLazyMaterialized(p);
    this.#lazyFiles.delete(p);
    if (typeof content === "string") {
      this.#files.set(p, { content, binary: BrowserFileSystem.#encoder.encode(content) });
    } else {
      this.#files.set(p, { binary: content });
    }
    this.#ensureParents(p);
  }

  /** Delete a file from explicit, materialized, and lazy storage. */
  delete(path: string): boolean {
    const p = this.#norm(path);
    const existed = this.#files.has(p) || this.#lazyMaterialized.has(p) || this.#lazyFiles.has(p);
    this.#files.delete(p);
    this.#deleteLazyMaterialized(p);
    this.#lazyFiles.delete(p);
    if (existed && !this.#dirs.has(p) && p !== "/") {
      const lastSlash = p.lastIndexOf("/");
      const parentDir = lastSlash > 0 ? p.slice(0, lastSlash) : "/";
      const name = p.slice(lastSlash + 1);
      this.#dirs.get(parentDir)?.children.delete(name);
    }
    return existed;
  }

  /** Returns current count and byte size of bounded `#lazyMaterialized` cache entries. */
  get lazyMaterializedStats(): { count: number; bytes: number; lazyCount: number } {
    return {
      count: this.#lazyMaterialized.size,
      bytes: this.#lazyMaterializedBytes,
      lazyCount: this.#lazyFiles.size,
    };
  }

  /**
   * Lazily mount all entries from a ZIP archive by indexing only its Central Directory
   * (zero eager decompression). Individual entries are inflated on-demand in `read()` / `readBinary()`
   * and cached in a bounded LRU cache (`#lazyMaterialized`). Falls back to `unzipSync` for ZIP64 or non-standard archives.
   */
  mountZipArchive(prefix: string, zipBytes: Uint8Array): { fileCount: number; entryNames: string[] } {
    const normPrefix = this.#norm(prefix);
    const len = zipBytes.length;
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, len);

    // Locate End-of-Central-Directory record (signature 0x06054b50)
    const minPos = Math.max(0, len - 65557);
    let eocdPos = -1;
    for (let i = len - 22; i >= minPos; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocdPos = i;
        break;
      }
    }

    const mountEagerFallback = (): { fileCount: number; entryNames: string[] } => {
      const unzipped = unzipSync(zipBytes);
      const entryNames: string[] = [];
      let fileCount = 0;
      for (const [name, data] of Object.entries(unzipped)) {
        entryNames.push(name);
        if (name.endsWith("/")) {
          this.addDir(`${normPrefix}/${name.slice(0, -1)}`);
        } else {
          this.addFile(`${normPrefix}/${name}`, data);
          fileCount++;
        }
      }
      return { fileCount, entryNames };
    };

    if (eocdPos < 0) {
      return mountEagerFallback();
    }

    const totalEntries = view.getUint16(eocdPos + 10, true);
    const cdSize = view.getUint32(eocdPos + 12, true);
    const cdOffset = view.getUint32(eocdPos + 16, true);

    // Fallback to eager unzipSync for ZIP64 archives
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || cdOffset + cdSize > len) {
      return mountEagerFallback();
    }

    const entryNames: string[] = [];
    let fileCount = 0;
    let offset = cdOffset;
    const cdEnd = cdOffset + cdSize;

    for (let i = 0; i < totalEntries && offset + 46 <= cdEnd; i++) {
      if (view.getUint32(offset, true) !== 0x02014b50) {
        return mountEagerFallback();
      }
      const method = view.getUint16(offset + 10, true);
      const compressedSize = view.getUint32(offset + 20, true);
      const uncompressedSize = view.getUint32(offset + 24, true);
      const nameLen = view.getUint16(offset + 28, true);
      const extraLen = view.getUint16(offset + 30, true);
      const commentLen = view.getUint16(offset + 32, true);
      const localHeaderOffset = view.getUint32(offset + 42, true);

      const nameStart = offset + 46;
      const name = BrowserFileSystem.#decoder.decode(zipBytes.subarray(nameStart, nameStart + nameLen));
      offset = nameStart + nameLen + extraLen + commentLen;

      entryNames.push(name);
      if (name.endsWith("/")) {
        this.addDir(`${normPrefix}/${name.slice(0, -1)}`);
        continue;
      }

      const fullPath = this.#norm(`${normPrefix}/${name}`);
      this.#files.delete(fullPath);
      this.#deleteLazyMaterialized(fullPath);
      this.#lazyFiles.set(fullPath, {
        zip: zipBytes,
        localHeaderOffset,
        compressedSize,
        uncompressedSize,
        method,
      });
      this.#ensureParents(fullPath);
      fileCount++;
    }

    return { fileCount, entryNames };
  }

  #materializeLazy(p: string): MemFile | undefined {
    const existing = this.#files.get(p);
    if (existing) return existing;

    const materialized = this.#getLazyMaterialized(p);
    if (materialized) return materialized;

    const lazy = this.#lazyFiles.get(p);
    if (!lazy) return undefined;

    const { zip, localHeaderOffset, compressedSize, method } = lazy;
    if (localHeaderOffset + 30 > zip.length) return undefined;
    const view = new DataView(zip.buffer, zip.byteOffset, zip.length);
    if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) return undefined;
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressedSlice = zip.subarray(dataStart, dataStart + compressedSize);

    let binary: Uint8Array;
    if (method === 0) {
      binary = compressedSlice;
    } else if (method === 8) {
      binary = inflateSync(compressedSlice);
    } else {
      return undefined;
    }

    const mem: MemFile = { binary };
    // Keep #lazyFiles entry intact so evicted entries can always be re-inflated on demand.
    this.#setLazyMaterialized(p, mem);
    return mem;
  }

  /** Register a directory (for leaf directories that may have no files) */
  addDir(path: string): void {
    const p = this.#norm(path);
    if (!this.#dirs.has(p)) {
      this.#dirs.set(p, { children: new Map() });
    }
    // Ensure parent chain
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/") || "/";
      const child = parts[i]!;
      if (!this.#dirs.has(dir)) {
        this.#dirs.set(dir, { children: new Map() });
      }
      const dirEntry = this.#dirs.get(dir);
      if (dirEntry) dirEntry.children.set(child, true);
    }
  }

  basename(path: string): string {
    return path.split("/").pop() || path;
  }
  extname(path: string): string {
    const dot = path.lastIndexOf(".");
    return dot >= 0 ? path.substring(dot) : "";
  }
  join(...paths: string[]): string {
    const joined = paths.join("/");
    return this.#norm(joined);
  }
  exists(path: string): boolean {
    const p = this.#norm(path);
    return this.#files.has(p) || this.#lazyMaterialized.has(p) || this.#lazyFiles.has(p) || this.#dirs.has(p);
  }
  read(path: string): string {
    const p = this.#norm(path);
    const file = this.#materializeLazy(p);
    if (!file) return "";
    if (file.content !== undefined) return file.content;
    file.content = BrowserFileSystem.#decoder.decode(file.binary);
    return file.content;
  }
  readBinary(path: string): Uint8Array {
    const p = this.#norm(path);
    const file = this.#materializeLazy(p);
    if (file) return file.binary;
    return new Uint8Array();
  }
  readdir(path: string): Dirent[] {
    const p = this.#norm(path);
    const dir = this.#dirs.get(p);
    if (!dir) return [];
    const entries: Dirent[] = [];
    for (const [name, isDir] of dir.children) {
      entries.push({
        name,
        parentPath: p,
        isDirectory: () => isDir,
        isFile: () => !isDir,
      });
    }
    return entries;
  }
  resolve(...paths: string[]): string {
    return this.#norm(paths.join("/"));
  }
  readonly sep = "/";
  stat(path: string): Stats | null {
    const p = this.#norm(path);
    const epoch = new Date(0);
    const file = this.#files.get(p) ?? this.#getLazyMaterialized(p);
    if (file) {
      const size = file.binary.length;
      return {
        isDirectory: () => false,
        isFile: () => true,
        atime: epoch,
        ctime: epoch,
        mtime: epoch,
        size,
      };
    }
    const lazy = this.#lazyFiles.get(p);
    if (lazy) {
      return {
        isDirectory: () => false,
        isFile: () => true,
        atime: epoch,
        ctime: epoch,
        mtime: epoch,
        size: lazy.uncompressedSize,
      };
    }
    if (this.#dirs.has(p)) {
      return { isDirectory: () => true, isFile: () => false, atime: epoch, ctime: epoch, mtime: epoch, size: 0 };
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
//  IndexedDB helpers for MSL cache
// ---------------------------------------------------------------------------

export const MSL_DB_NAME = "modelscript-msl-cache";
export const MSL_DB_VERSION = 2;
export const MSL_STORE = "files";
export const MSL_VERSION_KEY = "ModelicaStandardLibrary_v4.1.0";
export const SALSA_STORE = "salsa_indices";
export const STDLIB_ZIP_CACHE_NAME = "modelscript-stdlib-v1";

/**
 * Retrieves a raw compressed standard library ZIP from browser Cache Storage API
 * (fast single-blob disk cache, zero structured-clone overhead), falling back to
 * single-blob IndexedDB cache, then local HTTP/FS fetch (100% local, no backend API).
 */
export async function readCachedStdlibZip(url: string, cacheKey: string): Promise<Uint8Array | null> {
  // 1. Try Cache Storage API (works in both Window and Web Worker contexts)
  if (
    typeof caches !== "undefined" &&
    (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("/"))
  ) {
    try {
      const cache = await caches.open(STDLIB_ZIP_CACHE_NAME);
      const cachedResp = await cache.match(url);
      if (cachedResp && cachedResp.ok) {
        const buf = await cachedResp.arrayBuffer();
        if (buf.byteLength > 22) {
          return new Uint8Array(buf);
        }
      }
    } catch {
      // Cache Storage may be unavailable in opaque/file contexts; fall through to IDB
    }
  }

  // 2. Try single-blob IndexedDB cache (`${cacheKey}::zip`)
  if (typeof indexedDB !== "undefined") {
    try {
      const db = await openMSLCache();
      try {
        const cachedBuf = await idbGet<ArrayBuffer>(db, `${cacheKey}::zip`);
        if (cachedBuf && cachedBuf.byteLength > 22) {
          return new Uint8Array(cachedBuf);
        }
      } finally {
        db.close();
      }
    } catch {
      // Ignore IDB errors
    }
  }

  // 3. Try Node.js user disk cache (~/.cache/modelscript/lsp-assets) on desktop
  if (typeof process !== "undefined" && Boolean(process.versions?.node)) {
    try {
      const fsMod = "node" + ":fs";
      const pathMod = "node" + ":path";
      const osMod = "node" + ":os";
      const fs = (await import(/* @vite-ignore */ fsMod)) as typeof import("node:fs");
      const path = (await import(/* @vite-ignore */ pathMod)) as typeof import("node:path");
      const os = (await import(/* @vite-ignore */ osMod)) as typeof import("node:os");
      const safeKey = cacheKey.replace(/[^a-zA-Z0-9._-]/g, "_");
      const cacheFile = path.join(os.homedir(), ".cache", "modelscript", "lsp-assets", safeKey);
      if (fs.existsSync(cacheFile)) {
        const bytes = fs.readFileSync(cacheFile);
        if (bytes.byteLength > 22) {
          return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        }
      }
    } catch {
      // Ignore desktop disk cache read failures
    }
  }

  return null;
}

/**
 * Persists a raw compressed standard library ZIP in Cache Storage API (preferred)
 * and/or single-blob IndexedDB in the background so subsequent loads are near-instant.
 */
export function writeCachedStdlibZip(
  url: string,
  cacheKey: string,
  zipBytes: Uint8Array,
  responseClone?: Response | null,
): void {
  if (typeof process !== "undefined" && Boolean(process.versions?.node)) {
    const fsMod = "node" + ":fs";
    const pathMod = "node" + ":path";
    const osMod = "node" + ":os";
    void Promise.all([
      import(/* @vite-ignore */ fsMod) as Promise<typeof import("node:fs")>,
      import(/* @vite-ignore */ pathMod) as Promise<typeof import("node:path")>,
      import(/* @vite-ignore */ osMod) as Promise<typeof import("node:os")>,
    ])
      .then(([fs, path, os]) => {
        const dir = path.join(os.homedir(), ".cache", "modelscript", "lsp-assets");
        fs.mkdirSync(dir, { recursive: true });
        const safeKey = cacheKey.replace(/[^a-zA-Z0-9._-]/g, "_");
        fs.writeFileSync(path.join(dir, safeKey), zipBytes);
      })
      .catch(() => {});
  }

  if (
    typeof caches !== "undefined" &&
    (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("/"))
  ) {
    void caches
      .open(STDLIB_ZIP_CACHE_NAME)
      .then((cache) => {
        const contentType = cacheKey.startsWith("wasm:") ? "application/wasm" : "application/zip";
        const resp =
          responseClone ??
          new Response(
            zipBytes.byteOffset === 0 && zipBytes.byteLength === zipBytes.buffer.byteLength
              ? (zipBytes.buffer as ArrayBuffer)
              : (zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength) as ArrayBuffer),
            { headers: { "Content-Type": contentType } },
          );
        return cache.put(url, resp);
      })
      .catch(() => {
        // Fallback to single-blob IndexedDB if Cache Storage write fails
        if (typeof indexedDB !== "undefined") {
          void openMSLCache()
            .then(async (db) => {
              try {
                const rawBuf =
                  zipBytes.byteOffset === 0 && zipBytes.byteLength === zipBytes.buffer.byteLength
                    ? (zipBytes.buffer as ArrayBuffer)
                    : (zipBytes.buffer.slice(
                        zipBytes.byteOffset,
                        zipBytes.byteOffset + zipBytes.byteLength,
                      ) as ArrayBuffer);
                await idbPut(db, `${cacheKey}::zip`, rawBuf);
              } finally {
                db.close();
              }
            })
            .catch(() => {});
        }
      });
    return;
  }

  if (typeof indexedDB !== "undefined") {
    void openMSLCache()
      .then(async (db) => {
        try {
          const rawBuf =
            zipBytes.byteOffset === 0 && zipBytes.byteLength === zipBytes.buffer.byteLength
              ? (zipBytes.buffer as ArrayBuffer)
              : (zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength) as ArrayBuffer);
          await idbPut(db, `${cacheKey}::zip`, rawBuf);
        } finally {
          db.close();
        }
      })
      .catch(() => {});
  }
}

export function openMSLCache(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(MSL_DB_NAME, MSL_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(MSL_STORE)) {
        db.createObjectStore(MSL_STORE);
      }
      if (!db.objectStoreNames.contains(SALSA_STORE)) {
        db.createObjectStore(SALSA_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function idbGet<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MSL_STORE, "readonly");
    const req = tx.objectStore(MSL_STORE).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

export function idbPut(db: IDBDatabase, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MSL_STORE, "readwrite");
    tx.objectStore(MSL_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function getSalsaIndexCache(key: string): Promise<ArrayBuffer | undefined> {
  return openMSLCache().then((db) => {
    return new Promise<ArrayBuffer | undefined>((resolve, reject) => {
      try {
        const tx = db.transaction(SALSA_STORE, "readonly");
        const req = tx.objectStore(SALSA_STORE).get(key);
        req.onsuccess = () => {
          resolve(req.result as ArrayBuffer | undefined);
          db.close();
        };
        req.onerror = () => {
          reject(req.error);
          db.close();
        };
      } catch (err) {
        db.close();
        reject(err);
      }
    });
  });
}

export function putSalsaIndexCache(key: string, buffer: ArrayBuffer): Promise<void> {
  return openMSLCache().then((db) => {
    return new Promise<void>((resolve, reject) => {
      try {
        const tx = db.transaction(SALSA_STORE, "readwrite");
        tx.objectStore(SALSA_STORE).put(buffer, key);
        tx.oncomplete = () => {
          resolve();
          db.close();
        };
        tx.onerror = () => {
          reject(tx.error);
          db.close();
        };
      } catch (err) {
        db.close();
        reject(err);
      }
    });
  });
}

export interface LspAssetHashManifest {
  version: string;
  assets: Record<string, string>;
}

const EMPTY_ASSET_MANIFEST: LspAssetHashManifest = { version: "0.1.0", assets: {} };
const assetManifestCache = new Map<string, Promise<LspAssetHashManifest>>();

/**
 * Performs `fetch(url)` with an explicit `AbortController` timeout (default 15s)
 * so firewalled or blackholed networks fail fast instead of hanging.
 */
export async function fetchWithTimeout(url: string, timeoutMs = 15_000): Promise<Response> {
  if (typeof AbortController === "undefined") {
    return fetch(url);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export const REMOTE_LSP_CDN_ORIGIN = "https://modelscript.org";

/**
 * Returns true when `url` points to a local development host (`localhost`,
 * `127.0.0.1`, `[::1]`, or `*.localhost`).
 */
export function isLocalOriginUrl(url: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|[^/]+\.localhost)(:|\/|$)/i.test(url.trim());
}

/**
 * Returns ordered Cloudflare-cached CDN URLs for an LSP asset:
 * 1. Immutable versioned path (`https://modelscript.org/lsp/v<version>/server/dist/<filename>`)
 * 2. Latest fallback path (`https://modelscript.org/lsp/server/dist/<filename>`)
 */
export function getRemoteLspCdnUrls(filename: string, version?: string): string[] {
  const cleanFile = filename.replace(/^\/+/, "");
  const urls: string[] = [];
  if (version && /^\d+\.\d+\.\d+$/.test(version)) {
    urls.push(`${REMOTE_LSP_CDN_ORIGIN}/lsp/v${version}/server/dist/${cleanFile}`);
  }
  urls.push(`${REMOTE_LSP_CDN_ORIGIN}/lsp/server/dist/${cleanFile}`);
  return urls;
}

export function hasAssetHashManifest(manifest: LspAssetHashManifest): boolean {
  return Object.keys(manifest.assets).length > 0;
}

/**
 * Verifies `bytes` against an expected lowercase hex SHA-256 digest when provided.
 * When `failClosed` is true and `expectedHex` is missing, returns `false`.
 */
export async function verifySha256(
  bytes: Uint8Array,
  expectedHex: string | undefined,
  failClosed = false,
): Promise<boolean> {
  if (!expectedHex) return !failClosed;
  const normalizedExpected = expectedHex.trim().toLowerCase();
  try {
    if (typeof globalThis.crypto?.subtle?.digest === "function") {
      const buf =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? (bytes.buffer as ArrayBuffer)
          : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
      const hashBuf = await globalThis.crypto.subtle.digest("SHA-256", buf);
      const actual = Array.from(new Uint8Array(hashBuf))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      return actual === normalizedExpected;
    }
    if (typeof process !== "undefined" && Boolean(process.versions?.node)) {
      const cryptoMod = "node" + ":crypto";
      const crypto = (await import(/* @vite-ignore */ cryptoMod)) as typeof import("node:crypto");
      const actual = crypto.createHash("sha256").update(bytes).digest("hex").toLowerCase();
      return actual === normalizedExpected;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Loads `server/dist/asset-hashes.json` (generated at VSIX build time) once per base URL
 * for SHA-256 integrity checks and versioned cache keys.
 */
export function loadAssetHashes(serverDistBase: string): Promise<LspAssetHashManifest> {
  const cleanBase = serverDistBase.replace(/\/+$/, "");
  const existing = assetManifestCache.get(cleanBase);
  if (existing) return existing;

  const promise = (async (): Promise<LspAssetHashManifest> => {
    if (!cleanBase) return EMPTY_ASSET_MANIFEST;
    try {
      let rawText: string | null = null;
      if (
        cleanBase.startsWith("file://") ||
        (!cleanBase.startsWith("http://") &&
          !cleanBase.startsWith("https://") &&
          !cleanBase.startsWith("vscode-file://"))
      ) {
        const filePath = cleanBase.startsWith("file://") ? cleanBase.replace(/^file:\/\//, "") : cleanBase;
        const fsMod = "node" + ":fs";
        const nodeFs = (await import(/* @vite-ignore */ fsMod)) as typeof import("node:fs");
        const target = `${filePath}/asset-hashes.json`;
        if (nodeFs.existsSync(target)) {
          rawText = nodeFs.readFileSync(target, "utf-8");
        }
      } else if (typeof fetch === "function") {
        const resp = await fetchWithTimeout(`${cleanBase}/asset-hashes.json`, 5_000);
        if (resp.ok) {
          rawText = await resp.text();
        }
      }
      if (!rawText) return EMPTY_ASSET_MANIFEST;
      const parsed = JSON.parse(rawText) as Partial<LspAssetHashManifest>;
      return {
        version: typeof parsed.version === "string" && parsed.version ? parsed.version : "0.1.0",
        assets: parsed.assets && typeof parsed.assets === "object" ? parsed.assets : {},
      };
    } catch {
      return EMPTY_ASSET_MANIFEST;
    }
  })();

  assetManifestCache.set(cleanBase, promise);
  return promise;
}
