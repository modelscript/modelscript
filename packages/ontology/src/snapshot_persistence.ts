// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Browser-safe and Node.js-capable persistence adapters for `MSOS` warm-start ontology snapshots.
 *
 * Uses dynamic `process.getBuiltinModule("node:fs")` and `process.getBuiltinModule("node:path")`
 * lookups so browser bundlers never fail on static Node.js built-in imports.
 */

import type * as fsType from "node:fs";
import type * as pathType from "node:path";

interface ProcessWithBuiltinModule {
  getBuiltinModule?: (id: string) => unknown;
}

interface OpfsWritableStreamLike {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

interface OpfsFileHandleLike {
  createWritable(): Promise<OpfsWritableStreamLike>;
  getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }>;
}

interface OpfsDirectoryHandleLike {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
  removeEntry?(name: string): Promise<void>;
}

interface OpfsStorageManagerLike {
  getDirectory?: () => Promise<OpfsDirectoryHandleLike>;
}

const FNV1A_64_OFFSET = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const FNV1A_64_MASK = 0xffffffffffffffffn;
const UTF8_ENCODER = new TextEncoder();

function getOpfsStorage(): OpfsStorageManagerLike | undefined {
  return (globalThis as { navigator?: { storage?: OpfsStorageManagerLike } }).navigator?.storage;
}

function getNodeFs(): typeof fsType {
  const proc = typeof process !== "undefined" ? (process as unknown as ProcessWithBuiltinModule) : undefined;
  const mod = proc?.getBuiltinModule?.("node:fs") as typeof fsType | undefined;
  if (!mod) {
    throw new Error("Node file snapshot storage requires Node.js node:fs");
  }
  return mod;
}

function getNodePath(): typeof pathType {
  const proc = typeof process !== "undefined" ? (process as unknown as ProcessWithBuiltinModule) : undefined;
  const mod = proc?.getBuiltinModule?.("node:path") as typeof pathType | undefined;
  if (!mod) {
    throw new Error("Node file snapshot storage requires Node.js node:path");
  }
  return mod;
}

function sanitizeSnapshotKey(key: string): string {
  const cleaned = key.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "snapshot";
}

function isNodeEnoent(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
}

/**
 * Storage backend contract for reading, writing, and deleting serialized `MSOS` snapshots.
 */
export interface SnapshotStorageAdapter {
  read(key: string): Promise<Uint8Array | null>;
  write(key: string, bytes: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Computes a deterministic 64-bit FNV-1a lowercase hex digest over sorted `[uri, hash]` pairs.
 */
export function computeWorkspaceSnapshotKey(fileHashes: ReadonlyMap<string, string>): string {
  const entries = Array.from(fileHashes.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let hash = FNV1A_64_OFFSET;

  const updateBytes = (bytes: Uint8Array): void => {
    for (let i = 0; i < bytes.byteLength; i++) {
      hash ^= BigInt(bytes[i] ?? 0);
      hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
    }
  };

  const sepZero = new Uint8Array([0]);
  const sepNewline = new Uint8Array([0x0a]);

  for (const [uri, fileHash] of entries) {
    updateBytes(UTF8_ENCODER.encode(uri));
    updateBytes(sepZero);
    updateBytes(UTF8_ENCODER.encode(fileHash));
    updateBytes(sepNewline);
  }

  return hash.toString(16).padStart(16, "0");
}

/**
 * Creates an in-memory `Map<string, Uint8Array>` snapshot storage adapter for tests and ephemeral workers.
 */
export function createMemorySnapshotStorage(): SnapshotStorageAdapter {
  const store = new Map<string, Uint8Array>();

  return {
    async read(key: string): Promise<Uint8Array | null> {
      const existing = store.get(key);
      return existing ? new Uint8Array(existing) : null;
    },
    async write(key: string, bytes: Uint8Array): Promise<void> {
      store.set(key, new Uint8Array(bytes));
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
  };
}

/**
 * Creates an Origin Private File System (OPFS) snapshot storage adapter for browser runtimes.
 * Returns `null` on `read` if the file does not exist or OPFS is unavailable.
 */
export function createOpfsSnapshotStorage(prefix: string = "msos-"): SnapshotStorageAdapter {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "_");
  const toFileName = (key: string): string => `${safePrefix}${sanitizeSnapshotKey(key)}.msos`;

  return {
    async read(key: string): Promise<Uint8Array | null> {
      const storage = getOpfsStorage();
      if (!storage || typeof storage.getDirectory !== "function") {
        return null;
      }
      try {
        const dir = await storage.getDirectory();
        const handle = await dir.getFileHandle(toFileName(key));
        const file = await handle.getFile();
        return new Uint8Array(await file.arrayBuffer());
      } catch {
        return null;
      }
    },
    async write(key: string, bytes: Uint8Array): Promise<void> {
      const storage = getOpfsStorage();
      if (!storage || typeof storage.getDirectory !== "function") {
        return;
      }
      const dir = await storage.getDirectory();
      const handle = await dir.getFileHandle(toFileName(key), { create: true });
      const writable = await handle.createWritable();
      try {
        await writable.write(bytes);
      } finally {
        await writable.close();
      }
    },
    async delete(key: string): Promise<void> {
      const storage = getOpfsStorage();
      if (!storage || typeof storage.getDirectory !== "function") {
        return;
      }
      try {
        const dir = await storage.getDirectory();
        if (typeof dir.removeEntry === "function") {
          await dir.removeEntry(toFileName(key));
        }
      } catch {
        // Ignore missing entries or unsupported OPFS operations
      }
    },
  };
}

/**
 * Creates a Node.js filesystem snapshot storage adapter storing sanitized `<safeKey>.msos` files under `cacheDir`.
 */
export function createNodeFileSnapshotStorage(cacheDir: string): SnapshotStorageAdapter {
  const resolveFilePath = (key: string): string => {
    const nodePath = getNodePath();
    return nodePath.join(cacheDir, `${sanitizeSnapshotKey(key)}.msos`);
  };

  return {
    async read(key: string): Promise<Uint8Array | null> {
      const nodeFs = getNodeFs();
      const filePath = resolveFilePath(key);
      try {
        const buf = await nodeFs.promises.readFile(filePath);
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      } catch (err) {
        if (isNodeEnoent(err)) {
          return null;
        }
        throw err;
      }
    },
    async write(key: string, bytes: Uint8Array): Promise<void> {
      const nodeFs = getNodeFs();
      const filePath = resolveFilePath(key);
      await nodeFs.promises.mkdir(cacheDir, { recursive: true });
      await nodeFs.promises.writeFile(filePath, bytes);
    },
    async delete(key: string): Promise<void> {
      const nodeFs = getNodeFs();
      const filePath = resolveFilePath(key);
      try {
        await nodeFs.promises.unlink(filePath);
      } catch (err) {
        if (!isNodeEnoent(err)) {
          throw err;
        }
      }
    },
  };
}
