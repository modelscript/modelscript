// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export const MAX_BUNDLE_FILES = 5000;
export const MAX_BUNDLE_UNCOMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_GUNZIP_OUTPUT_BYTES = 256 * 1024 * 1024; // Guard against zip bombs while permitting JSON escaping overhead
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export interface WorkspaceBundleFile {
  path: string;
  content: string;
}

export interface WorkspaceBundleMeta {
  bundleHash: string;
  fileCount: number;
  uncompressedBytes: number;
  compressedBytes: number;
  createdAt: string;
  files: string[];
}

function validateAndNormalizePath(rawPath: string): string {
  if (!rawPath || typeof rawPath !== "string") {
    throw new Error("Workspace file path must be a non-empty string.");
  }
  if (rawPath.includes("\0")) {
    throw new Error(`Invalid workspace file path (NUL byte): '${rawPath}'.`);
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\")) {
    throw new Error(`Workspace file path must be relative: '${rawPath}'.`);
  }
  if (/^[a-zA-Z]:/.test(rawPath)) {
    throw new Error(`Workspace file path must not contain a drive letter: '${rawPath}'.`);
  }

  const slashPath = rawPath.replace(/\\/g, "/");
  const rawSegments = slashPath.split("/");
  if (rawSegments.includes("..")) {
    throw new Error(`Workspace file path must not contain '..' segments: '${rawPath}'.`);
  }
  if (slashPath.endsWith("/")) {
    throw new Error(`Workspace file path must not end with '/': '${rawPath}'.`);
  }

  const normalized = path.posix.normalize(slashPath);
  if (
    !normalized ||
    normalized === "." ||
    normalized.startsWith("/") ||
    normalized.startsWith("../") ||
    normalized === ".."
  ) {
    throw new Error(`Invalid workspace file path: '${rawPath}'.`);
  }

  return normalized;
}

function writeFileAtomic(targetPath: string, data: Buffer | string): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    if (typeof data === "string") {
      fs.writeFileSync(tmpPath, data, "utf8");
    } else {
      fs.writeFileSync(tmpPath, data);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

function parseBufferPayload(buf: Buffer): unknown {
  if (typeof buf === "string" || Array.isArray(buf) || !Buffer.isBuffer(buf)) {
    throw new TypeError("Expected Buffer workspace bundle payload.");
  }
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  if (bytes.byteLength === 0) {
    throw new Error("Empty workspace bundle payload.");
  }

  const isGzip = bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  let jsonText: string;
  if (isGzip) {
    try {
      const decompressed = gunzipSync(buf, { maxOutputLength: MAX_GUNZIP_OUTPUT_BYTES });
      jsonText = decompressed.toString("utf8");
    } catch (err) {
      throw new Error(
        `Failed to gunzip workspace bundle payload: ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
        },
      );
    }
  } else {
    jsonText = buf.toString("utf8");
  }

  try {
    return JSON.parse(jsonText) as unknown;
  } catch (err) {
    throw new Error(`Invalid workspace bundle JSON: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
}

/**
 * Content-addressed gzipped workspace bundle store.
 * Stores deduplicated bundles under `<baseDir>/bundles/<sha256>.json.gz`
 * alongside `<baseDir>/bundles/<sha256>.meta.json`.
 */
export class WorkspaceBundleStore {
  private readonly bundlesDir: string;

  constructor(baseDir: string) {
    this.bundlesDir = path.join(baseDir, "bundles");
  }

  /**
   * Validates, hashes, and atomically stores a workspace bundle if not already present.
   */
  public putBundle(payload: { files: WorkspaceBundleFile[] } | Buffer): WorkspaceBundleMeta {
    const rawPayload = Buffer.isBuffer(payload) ? parseBufferPayload(payload) : (payload as unknown);
    if (!rawPayload || typeof rawPayload !== "object") {
      throw new Error("Workspace bundle payload must be a JSON object with a 'files' array.");
    }

    const rawFiles = (rawPayload as { files?: unknown }).files;
    if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
      throw new Error("Workspace bundle 'files' must be a non-empty array.");
    }
    if (rawFiles.length > MAX_BUNDLE_FILES) {
      throw new Error(`Workspace bundle exceeds maximum of ${MAX_BUNDLE_FILES} files.`);
    }

    const seenPaths = new Set<string>();
    const normalizedFiles: WorkspaceBundleFile[] = [];
    let uncompressedBytes = 0;

    for (const entry of rawFiles) {
      if (!entry || typeof entry !== "object") {
        throw new Error("Each workspace bundle file entry must be an object.");
      }
      const { path: rawPath, content } = entry as { path?: unknown; content?: unknown };
      if (typeof rawPath !== "string" || typeof content !== "string") {
        throw new Error("Each workspace bundle file must have string 'path' and 'content'.");
      }

      const normalizedPath = validateAndNormalizePath(rawPath);
      if (seenPaths.has(normalizedPath)) {
        throw new Error(`Duplicate workspace file path in bundle: '${normalizedPath}'.`);
      }
      seenPaths.add(normalizedPath);

      uncompressedBytes += Buffer.byteLength(content, "utf8");
      if (uncompressedBytes > MAX_BUNDLE_UNCOMPRESSED_BYTES) {
        throw new Error(
          `Workspace bundle exceeds maximum uncompressed size of ${MAX_BUNDLE_UNCOMPRESSED_BYTES} bytes.`,
        );
      }

      normalizedFiles.push({ path: normalizedPath, content });
    }

    normalizedFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const hasher = createHash("sha256");
    for (const file of normalizedFiles) {
      hasher.update(file.path, "utf8");
      hasher.update("\0", "utf8");
      hasher.update(String(Buffer.byteLength(file.content, "utf8")), "utf8");
      hasher.update("\0", "utf8");
      hasher.update(file.content, "utf8");
      hasher.update("\0", "utf8");
    }
    const bundleHash = hasher.digest("hex");

    const gzPath = path.join(this.bundlesDir, `${bundleHash}.json.gz`);
    const metaPath = path.join(this.bundlesDir, `${bundleHash}.meta.json`);

    if (fs.existsSync(gzPath) && fs.existsSync(metaPath)) {
      const existing = this.getBundleMeta(bundleHash);
      if (existing) {
        return existing;
      }
    }

    fs.mkdirSync(this.bundlesDir, { recursive: true });

    const serialized = Buffer.from(JSON.stringify({ files: normalizedFiles }), "utf8");
    const compressed = gzipSync(serialized);
    const meta: WorkspaceBundleMeta = {
      bundleHash,
      fileCount: normalizedFiles.length,
      uncompressedBytes,
      compressedBytes: compressed.byteLength,
      createdAt: new Date().toISOString(),
      files: normalizedFiles.map((f) => f.path),
    };

    if (!fs.existsSync(gzPath)) {
      writeFileAtomic(gzPath, compressed);
    }
    writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));

    return meta;
  }

  /**
   * Returns metadata for a stored bundle hash, or `undefined` if invalid or absent.
   */
  public getBundleMeta(bundleHash: string): WorkspaceBundleMeta | undefined {
    if (typeof bundleHash !== "string" || !SHA256_HEX_RE.test(bundleHash)) {
      return undefined;
    }
    const safeHash = bundleHash.toLowerCase();
    const resolvedBase = path.resolve(this.bundlesDir);
    const metaPath = path.resolve(resolvedBase, `${safeHash}.meta.json`);
    if (!metaPath.startsWith(resolvedBase + path.sep)) {
      return undefined;
    }
    if (!fs.existsSync(metaPath)) {
      return undefined;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<WorkspaceBundleMeta>;
      if (!parsed || typeof parsed !== "object" || typeof parsed.bundleHash !== "string") {
        return undefined;
      }
      return parsed as WorkspaceBundleMeta;
    } catch {
      return undefined;
    }
  }

  /**
   * Reads and decompresses the files for a stored bundle hash, or `undefined` if invalid or absent.
   */
  public readBundleFiles(bundleHash: string): WorkspaceBundleFile[] | undefined {
    if (typeof bundleHash !== "string" || !SHA256_HEX_RE.test(bundleHash)) {
      return undefined;
    }
    const safeHash = bundleHash.toLowerCase();
    const resolvedBase = path.resolve(this.bundlesDir);
    const gzPath = path.resolve(resolvedBase, `${safeHash}.json.gz`);
    if (!gzPath.startsWith(resolvedBase + path.sep)) {
      return undefined;
    }
    if (!fs.existsSync(gzPath)) {
      return undefined;
    }

    try {
      const compressed = fs.readFileSync(gzPath);
      const decompressed = gunzipSync(compressed, { maxOutputLength: MAX_GUNZIP_OUTPUT_BYTES });
      const parsed = JSON.parse(decompressed.toString("utf8")) as { files?: unknown };
      if (!parsed || !Array.isArray(parsed.files)) {
        return undefined;
      }
      return parsed.files as WorkspaceBundleFile[];
    } catch {
      return undefined;
    }
  }
}
