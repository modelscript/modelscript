// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Multi-node blob and shard storage abstraction (`BlobAndShardStore`) with
 * path-safe `LocalDiskBlobStore` and zero-dependency AWS SigV4
 * `S3CompatibleBlobStore` implementations.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { isS3StorageEnabled } from "../../feature-flags.js";

export interface BlobPutResult {
  key: string;
  bytes: number;
  etag?: string;
}

export interface BlobAndShardStore {
  putObject(
    key: string,
    data: Buffer | string,
    contentType?: string,
  ): Promise<{ key: string; bytes: number; etag?: string }>;
  getObject(key: string): Promise<Buffer | null>;
  deleteObject(key: string): Promise<boolean>;
  exists(key: string): Promise<boolean>;
  listPrefix(prefix: string): Promise<string[]>;
}

export interface S3CompatibleBlobStoreConfig {
  endpoint?: string | undefined;
  region?: string | undefined;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
  forcePathStyle?: boolean | undefined;
  prefix?: string | undefined;
}

function normalizeAndValidateKey(rawKey: string, allowEmpty = false): string {
  if (typeof rawKey !== "string") {
    throw new Error("Invalid blob key: expected string");
  }
  if (rawKey.includes("\0")) {
    throw new Error("Invalid blob key: NUL byte not permitted");
  }
  const normalized = rawKey.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Invalid blob key: escaping or absolute path '${rawKey}'`);
  }
  const trimmed = normalized.replace(/\/+$/, "");
  if (!allowEmpty && trimmed.length === 0) {
    throw new Error("Invalid blob key: key must not be empty");
  }
  if (trimmed.length > 0) {
    const segments = trimmed.split("/");
    for (const seg of segments) {
      if (seg === ".." || seg === ".") {
        throw new Error(`Invalid blob key: path traversal segment '${seg}' in '${rawKey}'`);
      }
      if (seg.length === 0) {
        throw new Error(`Invalid blob key: empty path segment in '${rawKey}'`);
      }
    }
  }
  return allowEmpty && normalized.endsWith("/") && trimmed.length > 0 ? `${trimmed}/` : trimmed;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3ObjectPath(key: string): string {
  if (!key) return "";
  return key
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

const XML_ENTITY_MAP: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

function decodeXmlEntities(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|apos);/g, (m) => XML_ENTITY_MAP[m] ?? m);
}

/**
 * Local filesystem implementation of `BlobAndShardStore` with strict root-directory
 * containment checks against `..`, NUL bytes, escaping paths, and symlinks.
 */
export class LocalDiskBlobStore implements BlobAndShardStore {
  readonly #rootDir: string;
  readonly #realRootDir: string;

  constructor(rootDir: string) {
    if (typeof rootDir !== "string" || rootDir.trim().length === 0 || rootDir.includes("\0")) {
      throw new Error("LocalDiskBlobStore requires a valid non-empty root directory");
    }
    this.#rootDir = path.resolve(rootDir);
    fs.mkdirSync(this.#rootDir, { recursive: true });
    this.#realRootDir = fs.realpathSync(this.#rootDir);
  }

  get rootDir(): string {
    return this.#rootDir;
  }

  async putObject(
    key: string,
    data: Buffer | string,
    _contentType?: string,
  ): Promise<{ key: string; bytes: number; etag?: string }> {
    const cleanKey = normalizeAndValidateKey(key, false);
    const targetPath = this.#resolveContainedPath(cleanKey);
    const parentDir = path.dirname(targetPath);
    await fsPromises.mkdir(parentDir, { recursive: true });
    this.#assertRealContainment(parentDir, key);

    const buf = typeof data === "string" ? Buffer.from(data, "utf-8") : data;
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      await fsPromises.writeFile(tmpPath, buf);
      await fsPromises.rename(tmpPath, targetPath);
    } catch (err) {
      await fsPromises.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }

    const etag = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 32);
    return { key: cleanKey, bytes: buf.length, etag };
  }

  async getObject(key: string): Promise<Buffer | null> {
    const cleanKey = normalizeAndValidateKey(key, false);
    const targetPath = this.#resolveContainedPath(cleanKey);
    try {
      const st = await fsPromises.lstat(targetPath);
      if (st.isSymbolicLink()) {
        this.#assertRealContainment(targetPath, key);
      }
      if (st.isDirectory()) {
        return null;
      }
      return await fsPromises.readFile(targetPath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  async deleteObject(key: string): Promise<boolean> {
    const cleanKey = normalizeAndValidateKey(key, false);
    const targetPath = this.#resolveContainedPath(cleanKey);
    try {
      const st = await fsPromises.lstat(targetPath);
      if (st.isSymbolicLink()) {
        this.#assertRealContainment(targetPath, key);
      }
      if (st.isDirectory()) {
        return false;
      }
      await fsPromises.unlink(targetPath);
      return true;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    const cleanKey = normalizeAndValidateKey(key, false);
    const targetPath = this.#resolveContainedPath(cleanKey);
    try {
      const st = await fsPromises.lstat(targetPath);
      if (st.isSymbolicLink()) {
        this.#assertRealContainment(targetPath, key);
      }
      return st.isFile();
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }

  async listPrefix(prefix: string): Promise<string[]> {
    const cleanPrefix = normalizeAndValidateKey(prefix, true);
    const results: string[] = [];

    // Narrow traversal start directory when prefix contains directory separators
    const lastSlash = cleanPrefix.lastIndexOf("/");
    const startRel = lastSlash >= 0 ? cleanPrefix.slice(0, lastSlash) : "";
    const startDir = startRel ? this.#resolveContainedPath(startRel) : this.#rootDir;

    let startExists = false;
    try {
      const st = await fsPromises.lstat(startDir);
      if (st.isDirectory()) {
        this.#assertRealContainment(startDir, prefix);
        startExists = true;
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }

    if (!startExists) {
      // Fallback to root if prefix is a partial filename at an intermediate path
      const walkRoot = async (dir: string): Promise<void> => {
        const entries = await fsPromises.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isSymbolicLink()) {
            this.#assertRealContainment(full, entry.name);
          }
          if (entry.isDirectory()) {
            await walkRoot(full);
          } else if (entry.isFile()) {
            const rel = path.relative(this.#rootDir, full).replace(/\\/g, "/");
            if (rel.startsWith(cleanPrefix)) {
              results.push(rel);
            }
          }
        }
      };
      if (!startRel) {
        await walkRoot(this.#rootDir);
      }
      return results.sort();
    }

    const walk = async (dir: string): Promise<void> => {
      const entries = await fsPromises.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          this.#assertRealContainment(full, entry.name);
        }
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const rel = path.relative(this.#rootDir, full).replace(/\\/g, "/");
          if (rel.startsWith(cleanPrefix)) {
            results.push(rel);
          }
        }
      }
    };

    await walk(startDir);
    return results.sort();
  }

  #resolveContainedPath(cleanKey: string): string {
    const resolved = path.resolve(this.#rootDir, cleanKey);
    if (resolved !== this.#rootDir && !resolved.startsWith(this.#rootDir + path.sep)) {
      throw new Error(`Path traversal detected: '${cleanKey}' escapes root directory`);
    }

    // Verify deepest existing ancestor is within realRootDir (blocks symlink traversal)
    let probe = resolved;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (fs.existsSync(probe)) {
      this.#assertRealContainment(probe, cleanKey);
    }

    return resolved;
  }

  #assertRealContainment(targetPath: string, originalKey: string): void {
    const realTarget = fs.realpathSync(targetPath);
    if (realTarget !== this.#realRootDir && !realTarget.startsWith(this.#realRootDir + path.sep)) {
      throw new Error(`Path traversal detected (symlink escape): '${originalKey}'`);
    }
  }
}

/**
 * Zero-dependency S3-compatible blob store using Node `crypto` + `fetch`
 * with AWS Signature Version 4 (SigV4) signing and ListObjectsV2 XML parsing.
 */
export class S3CompatibleBlobStore implements BlobAndShardStore {
  readonly #endpoint: string;
  readonly #region: string;
  readonly #bucket: string;
  readonly #accessKeyId: string;
  readonly #secretAccessKey: string;
  readonly #sessionToken: string | undefined;
  readonly #forcePathStyle: boolean;
  readonly #keyPrefix: string;

  constructor(config: S3CompatibleBlobStoreConfig) {
    if (!config.bucket || config.bucket.trim().length === 0) {
      throw new Error("S3CompatibleBlobStore requires a non-empty bucket name");
    }
    if (!config.accessKeyId || !config.secretAccessKey) {
      throw new Error("S3CompatibleBlobStore requires accessKeyId and secretAccessKey");
    }
    this.#bucket = config.bucket.trim();
    this.#region = (config.region ?? "us-east-1").trim() || "us-east-1";
    this.#endpoint = (config.endpoint ?? `https://s3.${this.#region}.amazonaws.com`).replace(/\/+$/, "");
    this.#accessKeyId = config.accessKeyId;
    this.#secretAccessKey = config.secretAccessKey;
    this.#sessionToken = config.sessionToken;
    this.#forcePathStyle = config.forcePathStyle ?? true;
    this.#keyPrefix = config.prefix ? normalizeAndValidateKey(config.prefix, false).replace(/\/+$/, "") + "/" : "";
  }

  async putObject(
    key: string,
    data: Buffer | string,
    contentType = "application/octet-stream",
  ): Promise<{ key: string; bytes: number; etag?: string }> {
    const cleanKey = normalizeAndValidateKey(key, false);
    const url = this.#buildObjectUrl(cleanKey);
    const body = typeof data === "string" ? Buffer.from(data, "utf-8") : data;
    const headers = this.#signRequest("PUT", url, body, { "content-type": contentType });

    const res = await fetch(url, {
      method: "PUT",
      headers,
      body: new Uint8Array(body),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`S3 PUT '${cleanKey}' failed: ${res.status} ${res.statusText} ${errBody}`.trim());
    }

    const rawEtag = res.headers.get("etag")?.replace(/^"|"$/g, "").trim();
    return {
      key: cleanKey,
      bytes: body.length,
      ...(rawEtag ? { etag: rawEtag } : {}),
    };
  }

  async getObject(key: string): Promise<Buffer | null> {
    const cleanKey = normalizeAndValidateKey(key, false);
    const url = this.#buildObjectUrl(cleanKey);
    const headers = this.#signRequest("GET", url, Buffer.alloc(0));

    const res = await fetch(url, { method: "GET", headers });
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new Error(`S3 GET '${cleanKey}' failed: ${res.status} ${res.statusText}`);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  async deleteObject(key: string): Promise<boolean> {
    const cleanKey = normalizeAndValidateKey(key, false);
    const url = this.#buildObjectUrl(cleanKey);
    const headers = this.#signRequest("DELETE", url, Buffer.alloc(0));

    const res = await fetch(url, { method: "DELETE", headers });
    if (res.status === 404) {
      return false;
    }
    if (res.status === 204 || res.ok) {
      return true;
    }
    throw new Error(`S3 DELETE '${cleanKey}' failed: ${res.status} ${res.statusText}`);
  }

  async exists(key: string): Promise<boolean> {
    const cleanKey = normalizeAndValidateKey(key, false);
    const url = this.#buildObjectUrl(cleanKey);
    const headers = this.#signRequest("HEAD", url, Buffer.alloc(0));

    const res = await fetch(url, { method: "HEAD", headers });
    if (res.status === 404) {
      return false;
    }
    if (!res.ok) {
      throw new Error(`S3 HEAD '${cleanKey}' failed: ${res.status} ${res.statusText}`);
    }
    return true;
  }

  async listPrefix(prefix: string): Promise<string[]> {
    const cleanPrefix = normalizeAndValidateKey(prefix, true);
    const fullPrefix = `${this.#keyPrefix}${cleanPrefix}`;
    const baseUrl = this.#buildBucketBaseUrl();
    const keys: string[] = [];
    let continuationToken: string | undefined;

    for (let page = 0; page < 1000; page++) {
      const queryParams: Array<[string, string]> = [
        ["list-type", "2"],
        ["prefix", fullPrefix],
      ];
      if (continuationToken) {
        queryParams.push(["continuation-token", continuationToken]);
      }
      queryParams.sort(([aKey, aVal], [bKey, bVal]) =>
        aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey),
      );
      const queryString = queryParams.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&");
      const url = `${baseUrl}?${queryString}`;
      const headers = this.#signRequest("GET", url, Buffer.alloc(0));

      const res = await fetch(url, { method: "GET", headers });
      if (!res.ok) {
        throw new Error(`S3 LIST prefix='${cleanPrefix}' failed: ${res.status} ${res.statusText}`);
      }

      const xml = await res.text();
      for (const match of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
        const rawKey = match[1];
        if (rawKey === undefined) continue;
        let parsedKey = decodeXmlEntities(rawKey);
        if (this.#keyPrefix && parsedKey.startsWith(this.#keyPrefix)) {
          parsedKey = parsedKey.slice(this.#keyPrefix.length);
        }
        keys.push(parsedKey);
      }

      const isTruncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
      const nextTokenMatch = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
      if (!isTruncated || !nextTokenMatch?.[1]) {
        break;
      }
      continuationToken = decodeXmlEntities(nextTokenMatch[1]);
    }

    return keys.sort();
  }

  #buildBucketBaseUrl(): string {
    if (this.#forcePathStyle) {
      return `${this.#endpoint}/${encodeRfc3986(this.#bucket)}`;
    }
    const parsed = new URL(this.#endpoint);
    return `${parsed.protocol}//${this.#bucket}.${parsed.host}`;
  }

  #buildObjectUrl(cleanKey: string): string {
    const fullKey = `${this.#keyPrefix}${cleanKey}`;
    const encodedKey = encodeS3ObjectPath(fullKey);
    if (this.#forcePathStyle) {
      return `${this.#endpoint}/${encodeRfc3986(this.#bucket)}/${encodedKey}`;
    }
    const parsed = new URL(this.#endpoint);
    return `${parsed.protocol}//${this.#bucket}.${parsed.host}/${encodedKey}`;
  }

  #signRequest(
    method: string,
    urlStr: string,
    payload: Buffer,
    extraHeaders: Record<string, string> = {},
  ): Record<string, string> {
    const url = new URL(urlStr);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = crypto.createHash("sha256").update(payload).digest("hex");

    const headersToSign: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      ...(this.#sessionToken ? { "x-amz-security-token": this.#sessionToken } : {}),
    };
    for (const [k, v] of Object.entries(extraHeaders)) {
      headersToSign[k.toLowerCase()] = v;
    }

    const sortedKeys = Object.keys(headersToSign).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headersToSign[k]!.trim()}\n`).join("");
    const signedHeaders = sortedKeys.join(";");

    const queryPairs: Array<[string, string]> = [];
    for (const [k, v] of url.searchParams.entries()) {
      queryPairs.push([k, v]);
    }
    queryPairs.sort(([aKey, aVal], [bKey, bVal]) =>
      aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey),
    );
    const canonicalQueryString = queryPairs.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&");

    const canonicalRequest = [
      method.toUpperCase(),
      url.pathname || "/",
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.#region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      crypto.createHash("sha256").update(canonicalRequest, "utf-8").digest("hex"),
    ].join("\n");

    const kDate = crypto.createHmac("sha256", `AWS4${this.#secretAccessKey}`).update(dateStamp, "utf-8").digest();
    const kRegion = crypto.createHmac("sha256", kDate).update(this.#region, "utf-8").digest();
    const kService = crypto.createHmac("sha256", kRegion).update("s3", "utf-8").digest();
    const kSigning = crypto.createHmac("sha256", kService).update("aws4_request", "utf-8").digest();
    const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf-8").digest("hex");

    const authorization = `AWS4-HMAC-SHA256 Credential=${this.#accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return {
      ...headersToSign,
      Authorization: authorization,
    };
  }
}

/**
 * Factory creating a `BlobAndShardStore` from environment variables.
 * Uses `S3CompatibleBlobStore` when `BLOB_STORE_BACKEND=s3` or `STORAGE_BACKEND=s3`,
 * otherwise defaults to `LocalDiskBlobStore`.
 */
export function createBlobAndShardStoreFromEnv(localRootDir?: string): BlobAndShardStore {
  const backend = (process.env["BLOB_STORE_BACKEND"] ?? process.env["STORAGE_BACKEND"] ?? "local").trim().toLowerCase();

  if (backend === "s3" && isS3StorageEnabled()) {
    const bucket = (process.env["BLOB_S3_BUCKET"] ?? process.env["S3_BUCKET"] ?? "").trim();
    const endpoint = (process.env["BLOB_S3_ENDPOINT"] ?? process.env["S3_ENDPOINT"])?.trim();
    const region = (
      process.env["BLOB_S3_REGION"] ??
      process.env["S3_REGION"] ??
      process.env["AWS_REGION"] ??
      "us-east-1"
    ).trim();
    const accessKeyId = (
      process.env["BLOB_S3_ACCESS_KEY_ID"] ??
      process.env["S3_ACCESS_KEY_ID"] ??
      process.env["AWS_ACCESS_KEY_ID"] ??
      ""
    ).trim();
    const secretAccessKey = (
      process.env["BLOB_S3_SECRET_ACCESS_KEY"] ??
      process.env["S3_SECRET_ACCESS_KEY"] ??
      process.env["AWS_SECRET_ACCESS_KEY"] ??
      ""
    ).trim();
    const sessionToken = (
      process.env["BLOB_S3_SESSION_TOKEN"] ??
      process.env["S3_SESSION_TOKEN"] ??
      process.env["AWS_SESSION_TOKEN"]
    )?.trim();
    const prefix = (process.env["BLOB_S3_PREFIX"] ?? process.env["S3_PREFIX"])?.trim();
    const forcePathStyleRaw = (process.env["BLOB_S3_FORCE_PATH_STYLE"] ?? process.env["S3_FORCE_PATH_STYLE"])
      ?.trim()
      .toLowerCase();
    const forcePathStyle = forcePathStyleRaw === "false" ? false : true;

    return new S3CompatibleBlobStore({
      bucket,
      endpoint: endpoint || undefined,
      region,
      accessKeyId,
      secretAccessKey,
      sessionToken: sessionToken || undefined,
      forcePathStyle,
      prefix: prefix || undefined,
    });
  }

  const rootDir =
    localRootDir ??
    process.env["BLOB_STORAGE_DIR"] ??
    process.env["STORAGE_DIR"] ??
    (process.env["DATA_DIR"] ? path.join(process.env["DATA_DIR"], "blobs") : path.resolve("data", "blobs"));

  return new LocalDiskBlobStore(rootDir);
}
