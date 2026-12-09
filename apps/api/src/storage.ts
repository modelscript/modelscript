// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import semver from "semver";
import yauzl from "yauzl";
import yazl from "yazl";
import { logger } from "./util/logger.js";

const MAX_CHECKED_COMPANIONS = 2_000;
const DEFAULT_STORAGE_CACHE_MAX_BYTES = 1024 * 1024 * 1024; // 1 GiB
const SAFE_VERSION_REGEX = /^[0-9]+(\.[0-9]+)*(-[a-zA-Z0-9.-]+)?$/;
const MAX_COMPANION_ZIP_ENTRIES = 50_000;
const MAX_COMPANION_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_COMPANION_TOTAL_BYTES = 250 * 1024 * 1024; // 250 MB
const MAX_COMPANION_COMPRESSION_RATIO = 100;

function isUnixSymlinkAttr(externalFileAttributes: number): boolean {
  return ((externalFileAttributes >>> 16) & 0o170000) === 0o120000;
}

function validateCompanionEntryPath(rawName: string): string {
  if (rawName.includes("\0")) {
    throw new Error(`Zip Slip path traversal detected: illegal NUL byte in "${rawName}"`);
  }
  const normalized = rawName.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Zip Slip path traversal detected: absolute entry "${rawName}"`);
  }
  if (normalized.split("/").some((segment) => segment === "..")) {
    throw new Error(`Zip Slip path traversal detected: illegal entry "${rawName}"`);
  }
  return normalized;
}

function validateCompanionCompression(name: string, compressedSize: number, uncompressedSize: number): void {
  if (uncompressedSize > MAX_COMPANION_FILE_BYTES) {
    throw new Error(`Companion zip entry "${name}" exceeds maximum single-file size`);
  }
  if (
    uncompressedSize > 0 &&
    (compressedSize === 0 || uncompressedSize / compressedSize > MAX_COMPANION_COMPRESSION_RATIO)
  ) {
    throw new Error(
      `Companion zip entry "${name}" exceeds maximum compression ratio (${MAX_COMPANION_COMPRESSION_RATIO}x)`,
    );
  }
}

function selectCompanionArchiveTarget(
  pkgName: "Complex" | "ModelicaServices",
  safeVer: string,
  normalizedName: string,
): { bucket: "primary" | "fallback" | "license"; targetName: string } | null {
  if (!normalizedName || normalizedName.endsWith("/")) {
    return null;
  }
  if (normalizedName === "LICENSE") {
    return { bucket: "license", targetName: "LICENSE" };
  }
  if (pkgName === "Complex") {
    return normalizedName === "Complex.mo" ? { bucket: "primary", targetName: "Complex.mo" } : null;
  }

  const primaryPrefix = `ModelicaServices ${safeVer}/`;
  const fallbackPrefix = "ModelicaServices/";
  const isPrimary = normalizedName.startsWith(primaryPrefix);
  const isFallback = !isPrimary && normalizedName.startsWith(fallbackPrefix);
  if (!isPrimary && !isFallback) {
    return null;
  }

  // Flatten matched ModelicaServices entries into ModelicaServices/<basename> (equivalent to `unzip -j`).
  const baseName = path.posix.basename(normalizedName);
  if (
    !baseName ||
    baseName === "." ||
    baseName === ".." ||
    baseName.includes("/") ||
    baseName.includes("\\") ||
    baseName.includes("\0")
  ) {
    throw new Error(`Zip Slip path traversal detected in companion entry "${normalizedName}"`);
  }
  const targetName = `ModelicaServices/${baseName}`;
  const virtualResolved = path.posix.resolve("/companion", targetName);
  if (!virtualResolved.startsWith("/companion/ModelicaServices/")) {
    throw new Error(`Zip Slip path traversal detected in companion entry "${normalizedName}"`);
  }
  return { bucket: isPrimary ? "primary" : "fallback", targetName };
}

function assembleCompanionFiles(
  pkgName: "Complex" | "ModelicaServices",
  primary: Map<string, Buffer>,
  fallback: Map<string, Buffer>,
  licenseBuf: Buffer | null,
): Map<string, Buffer> | null {
  const result = new Map<string, Buffer>();
  if (pkgName === "Complex") {
    const complexMo = primary.get("Complex.mo");
    if (!complexMo || complexMo.length === 0) {
      return null;
    }
    result.set("Complex.mo", complexMo);
  } else {
    const selected = primary.size > 0 ? primary : fallback;
    if (selected.size === 0) {
      return null;
    }
    for (const [entryName, data] of selected) {
      result.set(entryName, data);
    }
  }
  if (licenseBuf !== null) {
    result.set("LICENSE", licenseBuf);
  }
  return result;
}

function readYauzlEntryBuffer(zipfile: yauzl.ZipFile, entry: yauzl.Entry): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, readStream) => {
      if (err || !readStream) {
        reject(err ?? new Error(`Failed to open read stream for "${entry.fileName}"`));
        return;
      }
      const chunks: Buffer[] = [];
      let readBytes = 0;
      let settled = false;
      const fail = (streamErr: Error) => {
        if (settled) return;
        settled = true;
        readStream.destroy();
        reject(streamErr);
      };

      readStream.on("data", (chunk: Buffer) => {
        readBytes += chunk.length;
        try {
          validateCompanionCompression(entry.fileName, entry.compressedSize, readBytes);
        } catch (validationErr) {
          fail(validationErr instanceof Error ? validationErr : new Error(String(validationErr)));
          return;
        }
        chunks.push(chunk);
      });
      readStream.on("end", () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks));
      });
      readStream.on("error", fail);
    });
  });
}

async function extractCompanionEntries(
  mslZip: string,
  pkgName: "Complex" | "ModelicaServices",
  safeVer: string,
): Promise<Map<string, Buffer> | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: Error, zipfile?: yauzl.ZipFile) => {
      if (settled) return;
      settled = true;
      try {
        zipfile?.close();
      } catch {
        // Ignore close error
      }
      reject(err);
    };

    yauzl.open(mslZip, { lazyEntries: true, autoClose: false }, (err, zipfile) => {
      if (err || !zipfile) {
        fail(err ?? new Error("Failed to open MSL zip archive"));
        return;
      }

      const primary = new Map<string, Buffer>();
      const fallback = new Map<string, Buffer>();
      let licenseBuf: Buffer | null = null;
      let entryCount = 0;
      let totalBytes = 0;

      zipfile.readEntry();

      zipfile.on("entry", (entry: yauzl.Entry) => {
        if (settled) return;
        entryCount++;
        if (entryCount > MAX_COMPANION_ZIP_ENTRIES) {
          fail(new Error(`Companion zip archive exceeds maximum entry count (${MAX_COMPANION_ZIP_ENTRIES})`), zipfile);
          return;
        }

        let target: { bucket: "primary" | "fallback" | "license"; targetName: string } | null;
        try {
          const normalized = validateCompanionEntryPath(entry.fileName);
          target = selectCompanionArchiveTarget(pkgName, safeVer, normalized);
          if (target) {
            if (isUnixSymlinkAttr(entry.externalFileAttributes)) {
              throw new Error(`Companion zip entry "${entry.fileName}" is a symbolic link, which is not permitted`);
            }
            validateCompanionCompression(entry.fileName, entry.compressedSize, entry.uncompressedSize);
          }
        } catch (validationErr) {
          fail(validationErr instanceof Error ? validationErr : new Error(String(validationErr)), zipfile);
          return;
        }

        if (!target) {
          zipfile.readEntry();
          return;
        }

        void readYauzlEntryBuffer(zipfile, entry)
          .then((data) => {
            if (settled) return;
            totalBytes += data.length;
            if (totalBytes > MAX_COMPANION_TOTAL_BYTES) {
              fail(new Error("Companion zip extraction exceeds maximum total uncompressed size"), zipfile);
              return;
            }
            if (target.bucket === "license") {
              licenseBuf = data;
            } else if (target.bucket === "primary") {
              primary.set(target.targetName, data);
            } else {
              fallback.set(target.targetName, data);
            }
            zipfile.readEntry();
          })
          .catch((streamErr) => {
            fail(streamErr instanceof Error ? streamErr : new Error(String(streamErr)), zipfile);
          });
      });

      zipfile.on("end", () => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // Ignore close error
        }
        resolve(assembleCompanionFiles(pkgName, primary, fallback, licenseBuf));
      });

      zipfile.on("error", (zipErr) => fail(zipErr, zipfile));
    });
  });
}

function buildZipBufferWithYazl(files: Map<string, Buffer>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const outZip = new yazl.ZipFile();
    const chunks: Buffer[] = [];
    outZip.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk));
    outZip.outputStream.on("end", () => resolve(Buffer.concat(chunks)));
    outZip.outputStream.on("error", reject);

    for (const [entryName, data] of files) {
      outZip.addBuffer(data, entryName);
    }
    outZip.end();
  });
}

import { isS3StorageEnabled } from "./feature-flags.js";
import type { StorageDriver } from "./storage/driver.js";
import { FilesystemStorageDriver } from "./storage/filesystem-driver.js";
import { S3StorageDriver } from "./storage/s3-driver.js";
import { extractZipToDir, findLibraryRoot } from "./util/zip.js";

export * from "./storage/driver.js";
export * from "./storage/filesystem-driver.js";
export * from "./storage/s3-driver.js";

function resolveDefaultDataDir(): string {
  const envDir =
    process.env["STORAGE_DIR"] ||
    (process.env["DATA_DIR"] ? path.join(process.env["DATA_DIR"], "libraries") : undefined);
  if (envDir) {
    return envDir;
  }
  try {
    const repoRootLibDir = path.resolve(import.meta.dirname, "../../../data/libraries");
    if (fs.existsSync(repoRootLibDir)) {
      return repoRootLibDir;
    }
    const applianceDataDir = "/app/apps/api/data";
    if (fs.existsSync(applianceDataDir)) {
      return path.join(applianceDataDir, "libraries");
    }
  } catch {
    // fallback
  }
  return "data/libraries";
}

/**
 * Storage manager for ModelScript libraries, supporting pluggable drivers
 * (Filesystem or S3/MinIO) and local extracted caching.
 */
export class LibraryStorage {
  readonly #dataDir: string;
  readonly #driver: StorageDriver;
  readonly #checkedCompanions = new Set<string>();

  constructor(dataDirOrDriver?: string | StorageDriver, cacheDir?: string) {
    if (typeof dataDirOrDriver === "object" && dataDirOrDriver !== null && "driverName" in dataDirOrDriver) {
      this.#driver = dataDirOrDriver;
      this.#dataDir = path.resolve(cacheDir ?? resolveDefaultDataDir());
    } else {
      this.#dataDir = path.resolve(dataDirOrDriver ?? resolveDefaultDataDir());
      this.#driver = new FilesystemStorageDriver(this.#dataDir);
    }
  }

  /**
   * Factory method creating a LibraryStorage instance from environment variables.
   * Supports `STORAGE_BACKEND=s3` with S3 / MinIO / R2 configurations.
   */
  static fromEnv(defaultDir?: string): LibraryStorage {
    const backend = process.env["STORAGE_BACKEND"] || "filesystem";
    if (backend === "s3" && isS3StorageEnabled()) {
      const bucket = process.env["S3_BUCKET"] || "modelscript-packages";
      const endpoint = process.env["S3_ENDPOINT"];
      const region = process.env["S3_REGION"] || "us-east-1";
      const accessKeyId = process.env["S3_ACCESS_KEY_ID"] || process.env["AWS_ACCESS_KEY_ID"];
      const secretAccessKey = process.env["S3_SECRET_ACCESS_KEY"] || process.env["AWS_SECRET_ACCESS_KEY"];
      const sessionToken = process.env["S3_SESSION_TOKEN"] || process.env["AWS_SESSION_TOKEN"];
      const forcePathStyle = process.env["S3_FORCE_PATH_STYLE"] === "true";
      const prefix = process.env["S3_PREFIX"];

      const driver = new S3StorageDriver({
        bucket,
        endpoint,
        region,
        accessKeyId,
        secretAccessKey,
        sessionToken,
        forcePathStyle,
        prefix,
      });
      return new LibraryStorage(driver, defaultDir);
    }
    return new LibraryStorage(defaultDir ?? resolveDefaultDataDir());
  }

  get dataDir(): string {
    return this.#dataDir;
  }

  get driver(): StorageDriver {
    return this.#driver;
  }

  #markCompanionChecked(key: string): void {
    if (!this.#checkedCompanions.has(key) && this.#checkedCompanions.size >= MAX_CHECKED_COMPANIONS) {
      const oldest = this.#checkedCompanions.values().next().value;
      if (oldest !== undefined) {
        this.#checkedCompanions.delete(oldest);
      }
    }
    this.#checkedCompanions.add(key);
  }

  /**
   * Automatically ensure MSL companion packages (Complex, ModelicaServices)
   * exist in storage by extracting them from Modelica's zip if available.
   */
  async ensureCompanionPackage(pkgName: string, targetVersion?: string): Promise<boolean> {
    return this.ensureCompanionPackageAsync(pkgName, targetVersion);
  }

  /**
   * Non-blocking variant of `ensureCompanionPackage` using `yauzl`/`yazl`
   * and async filesystem operations for request handlers and background tasks.
   */
  async ensureCompanionPackageAsync(pkgName: string, targetVersion?: string): Promise<boolean> {
    if (pkgName !== "Complex" && pkgName !== "ModelicaServices") return false;
    if (targetVersion && (!SAFE_VERSION_REGEX.test(targetVersion) || semver.valid(targetVersion) === null)) {
      return false;
    }

    const cacheKey = targetVersion ? `${pkgName}:${targetVersion}` : `${pkgName}:*`;
    if (this.#checkedCompanions.has(cacheKey) || this.#checkedCompanions.has(`${pkgName}:*`)) {
      return false;
    }

    const modelicaDir = path.resolve(this.#dataDir, "Modelica");
    const hasModelicaDir = await fsPromises.access(modelicaDir).then(
      () => true,
      () => false,
    );
    if (!hasModelicaDir) {
      this.#markCompanionChecked(cacheKey);
      return false;
    }

    const rawVersions = targetVersion
      ? [targetVersion]
      : (await fsPromises.readdir(modelicaDir)).filter((f) => f.endsWith(".zip")).map((f) => f.replace(/\.zip$/, ""));
    const versions = rawVersions.filter((v) => SAFE_VERSION_REGEX.test(v) && semver.valid(v) !== null);

    let createdAny = false;
    for (const ver of versions) {
      const safeVer = this.#safe(ver);
      const verKey = `${pkgName}:${safeVer}`;
      if (this.#checkedCompanions.has(verKey)) {
        continue;
      }

      const targetZip = this.#filePath(pkgName, safeVer);
      const hasTargetZip = await fsPromises.access(targetZip).then(
        () => true,
        () => false,
      );
      if (hasTargetZip) {
        this.#markCompanionChecked(verKey);
        createdAny = true;
        continue;
      }

      const mslZip = path.resolve(modelicaDir, `${safeVer}.zip`);
      const hasMslZip =
        mslZip.startsWith(modelicaDir + path.sep) &&
        (await fsPromises.access(mslZip).then(
          () => true,
          () => false,
        ));
      if (!hasMslZip) {
        this.#markCompanionChecked(verKey);
        continue;
      }

      try {
        const filesToWrite = await extractCompanionEntries(mslZip, pkgName, safeVer);
        if (filesToWrite && filesToWrite.size > 0) {
          const zipBuf = await buildZipBufferWithYazl(filesToWrite);
          if (zipBuf.length > 50) {
            const pkgDir = path.dirname(targetZip);
            await fsPromises.mkdir(pkgDir, { recursive: true });
            const tmpTargetZip = path.join(pkgDir, `.${safeVer}.zip.tmp.${process.pid}.${Date.now()}`);
            try {
              await fsPromises.writeFile(tmpTargetZip, zipBuf);
              await fsPromises.rename(tmpTargetZip, targetZip);
            } finally {
              await fsPromises.rm(tmpTargetZip, { force: true });
            }
            const hash = crypto.createHash("sha256").update(zipBuf).digest("hex");
            await fsPromises.writeFile(path.join(pkgDir, `${safeVer}.sha256`), hash, "utf-8");
            createdAny = true;
          }
        }
      } catch {
        // Skip extraction failure for this version
      } finally {
        this.#markCompanionChecked(verKey);
      }
    }

    this.#markCompanionChecked(cacheKey);
    return createdAny;
  }

  /**
   * Check if a library version already exists.
   */
  exists(name: string, version: string): boolean {
    return fs.existsSync(this.#filePath(name, version));
  }

  /**
   * List all package names, optionally filtered by a case-insensitive query.
   */
  list(query?: string): string[] {
    if (!fs.existsSync(this.#dataDir)) {
      return [];
    }

    let names = fs
      .readdirSync(this.#dataDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => {
        if (d.name.startsWith("@") && d.name.includes("__")) {
          return "@" + d.name.slice(1).replace(/__/g, "/");
        }
        return d.name;
      })
      .filter((name) => this.versions(name).length > 0);

    if (query) {
      const lower = query.toLowerCase();
      names = names.filter((n) => n.toLowerCase().includes(lower));
    }

    return names.sort();
  }

  /**
   * List all versions for a given package, sorted descending by semver.
   */
  versions(name: string): string[] {
    const dir = path.resolve(this.#dataDir, this.#safe(name));
    if (!fs.existsSync(dir)) {
      return [];
    }

    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".zip"))
      .map((f) => f.replace(/\.zip$/, ""))
      .filter((v) => semver.valid(v) !== null)
      .sort((a, b) => semver.rcompare(a, b));
  }

  /**
   * Read the zip buffer for a specific library version.
   * Returns null if the file does not exist.
   */
  read(name: string, version: string): { buffer: Buffer; size: number } | null {
    const filePath = this.#filePath(name, version);
    if (!fs.existsSync(filePath)) {
      return null;
    }

    const buffer = fs.readFileSync(filePath);
    return { buffer, size: buffer.length };
  }

  /**
   * Store a library zip file. Throws ConflictError if the version already exists (unless overwrite is true).
   */
  async store(
    name: string,
    version: string,
    buffer: Buffer,
    options?: { overwrite?: boolean | undefined },
  ): Promise<string> {
    const overwrite = options?.overwrite ?? false;
    const filePath = this.#filePath(name, version);
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });

    const s3Key = `${this.#safe(name)}/${this.#safe(version)}.zip`;

    if (overwrite) {
      if (this.#driver.driverName === "s3") {
        await this.#driver.write(s3Key, buffer, { contentType: "application/zip" });
      }
      fs.writeFileSync(filePath, buffer);
    } else {
      try {
        fs.writeFileSync(filePath, buffer, { flag: "wx" });
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
          throw new ConflictError(`Library ${name}@${version} already exists`);
        }
        throw err;
      }

      if (this.#driver.driverName === "s3") {
        try {
          if (await this.#driver.exists(s3Key)) {
            throw new ConflictError(`Library ${name}@${version} already exists in S3 storage`);
          }
          const writeMeta: { contentType: string; ifNoneMatch?: string } = {
            contentType: "application/zip",
            ifNoneMatch: "*",
          };
          await this.#driver.write(s3Key, buffer, writeMeta);
        } catch (err: unknown) {
          fs.rmSync(filePath, { force: true });
          if (err instanceof ConflictError) {
            throw err;
          }
          if ((err as { status?: number })?.status === 412) {
            throw new ConflictError(`Library ${name}@${version} already exists in S3 storage`);
          }
          throw err;
        }
      }
    }

    const hash = crypto.createHash("sha256").update(buffer).digest("hex");
    fs.writeFileSync(path.join(dir, `${this.#safe(version)}.sha256`), hash, "utf-8");

    this.#checkedCompanions.clear();
    if (this.#driver.driverName === "s3") {
      this.#evictLocalCacheIfNeeded(filePath);
    }

    return filePath;
  }

  /**
   * Retrieves the cryptographic SHA-256 content hash of a stored library version.
   */
  getContentHash(name: string, version: string): string | null {
    const shaFile = path.resolve(this.#dataDir, this.#safe(name), `${this.#safe(version)}.sha256`);
    if (fs.existsSync(shaFile)) {
      return `sha256:${fs.readFileSync(shaFile, "utf-8").trim()}`;
    }
    const file = this.read(name, version);
    if (!file) return null;
    const hash = crypto.createHash("sha256").update(file.buffer).digest("hex");
    try {
      fs.writeFileSync(shaFile, hash, "utf-8");
    } catch {
      // ignore
    }
    return `sha256:${hash}`;
  }

  /**
   * Async S3-aware content hash lookup.
   */
  async getContentHashAsync(name: string, version: string): Promise<string | null> {
    const shaFile = path.resolve(this.#dataDir, this.#safe(name), `${this.#safe(version)}.sha256`);
    if (fs.existsSync(shaFile)) {
      return `sha256:${fs.readFileSync(shaFile, "utf-8").trim()}`;
    }
    const file = await this.readAsync(name, version);
    if (!file) return null;
    const hash = crypto.createHash("sha256").update(file.buffer).digest("hex");
    try {
      fs.mkdirSync(path.dirname(shaFile), { recursive: true });
      fs.writeFileSync(shaFile, hash, "utf-8");
    } catch {
      // ignore
    }
    return `sha256:${hash}`;
  }

  /**
   * Writes an SVG string into the content-addressable store (`.cas/svg/<prefix>/<sha256>.svg`)
   * and links `targetPath` to the CAS blob so identical SVGs across versions take zero extra disk space.
   */
  #writeCasSvg(targetPath: string, svgContent: string): void {
    const hash = crypto.createHash("sha256").update(svgContent, "utf-8").digest("hex");
    const casFile = path.join(this.#dataDir, ".cas", "svg", hash.slice(0, 2), `${hash}.svg`);
    if (!fs.existsSync(casFile)) {
      fs.mkdirSync(path.dirname(casFile), { recursive: true });
      fs.writeFileSync(casFile, svgContent, "utf-8");
    }
    try {
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
      }
      fs.linkSync(casFile, targetPath);
    } catch {
      fs.writeFileSync(targetPath, svgContent, "utf-8");
    }
  }

  /**
   * Copies an extracted directory tree into `destDir` while deduplicating regular files
   * through `<dataDir>/.cas/files/<prefix>/<sha256>` hardlinks.
   */
  #copyTreeViaCas(srcDir: string, destDir: string): void {
    fs.mkdirSync(destDir, { recursive: true });
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);
      if (entry.isDirectory()) {
        this.#copyTreeViaCas(srcPath, destPath);
      } else if (entry.isFile()) {
        const buf = fs.readFileSync(srcPath);
        const hash = crypto.createHash("sha256").update(buf).digest("hex");
        const casFile = path.join(this.#dataDir, ".cas", "files", hash.slice(0, 2), hash);
        if (!fs.existsSync(casFile)) {
          fs.mkdirSync(path.dirname(casFile), { recursive: true });
          fs.writeFileSync(casFile, buf);
        }
        try {
          if (fs.existsSync(destPath)) {
            fs.unlinkSync(destPath);
          }
          fs.linkSync(casFile, destPath);
        } catch {
          fs.copyFileSync(srcPath, destPath);
        }
      }
    }
  }

  /**
   * Store SVGs for a single class (deduplicated via Content-Addressable Storage).
   */
  storeSvg(name: string, version: string, className: string, icon: string | null, diagram: string | null): void {
    const dir = this.#svgDir(name, version, className);
    fs.mkdirSync(dir, { recursive: true });
    const safeName = this.#safe(name);
    const safeVersion = this.#safe(version);
    const safeClass = this.#safe(className);

    if (icon) {
      this.#writeCasSvg(path.join(dir, "icon.svg"), icon);
      if (this.#driver.driverName === "s3") {
        void this.#driver
          .write(`${safeName}/${safeVersion}/svgs/${safeClass}/icon.svg`, Buffer.from(icon, "utf-8"), {
            contentType: "image/svg+xml",
          })
          .catch((err) => {
            logger.error(`[LibraryStorage] Failed to store S3 icon SVG ${safeName}/${safeVersion}/${safeClass}:`, err);
          });
      }
    }
    if (diagram) {
      this.#writeCasSvg(path.join(dir, "diagram.svg"), diagram);
      if (this.#driver.driverName === "s3") {
        void this.#driver
          .write(`${safeName}/${safeVersion}/svgs/${safeClass}/diagram.svg`, Buffer.from(diagram, "utf-8"), {
            contentType: "image/svg+xml",
          })
          .catch((err) => {
            logger.error(
              `[LibraryStorage] Failed to store S3 diagram SVG ${safeName}/${safeVersion}/${safeClass}:`,
              err,
            );
          });
      }
    }
  }

  /**
   * Async S3-aware variant of `storeSvg` that awaits S3 writes and propagates errors.
   */
  async storeSvgAsync(
    name: string,
    version: string,
    className: string,
    icon: string | null,
    diagram: string | null,
  ): Promise<void> {
    const dir = this.#svgDir(name, version, className);
    fs.mkdirSync(dir, { recursive: true });
    const safeName = this.#safe(name);
    const safeVersion = this.#safe(version);
    const safeClass = this.#safe(className);

    if (icon) {
      this.#writeCasSvg(path.join(dir, "icon.svg"), icon);
      if (this.#driver.driverName === "s3") {
        try {
          await this.#driver.write(
            `${safeName}/${safeVersion}/svgs/${safeClass}/icon.svg`,
            Buffer.from(icon, "utf-8"),
            {
              contentType: "image/svg+xml",
            },
          );
        } catch (err) {
          logger.error(`[LibraryStorage] Failed to store S3 icon SVG ${safeName}/${safeVersion}/${safeClass}:`, err);
          throw err;
        }
      }
    }
    if (diagram) {
      this.#writeCasSvg(path.join(dir, "diagram.svg"), diagram);
      if (this.#driver.driverName === "s3") {
        try {
          await this.#driver.write(
            `${safeName}/${safeVersion}/svgs/${safeClass}/diagram.svg`,
            Buffer.from(diagram, "utf-8"),
            { contentType: "image/svg+xml" },
          );
        } catch (err) {
          logger.error(`[LibraryStorage] Failed to store S3 diagram SVG ${safeName}/${safeVersion}/${safeClass}:`, err);
          throw err;
        }
      }
    }
  }

  /**
   * Store generated SVG files for all classes in a library version.
   */
  storeSvgs(name: string, version: string, svgs: Map<string, { icon: string | null; diagram: string | null }>): void {
    for (const [className, { icon, diagram }] of svgs) {
      this.storeSvg(name, version, className, icon, diagram);
    }
  }

  /**
   * Read a single SVG file for a class.
   */
  readSvg(name: string, version: string, className: string, type: "icon" | "diagram"): string | null {
    const filePath = path.join(this.#svgDir(name, version, className), `${type}.svg`);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    return fs.readFileSync(filePath, "utf-8");
  }

  /**
   * Read a single SVG file for a class with S3 storage driver fallback.
   */
  async readSvgAsync(
    name: string,
    version: string,
    className: string,
    type: "icon" | "diagram",
  ): Promise<string | null> {
    const local = this.readSvg(name, version, className, type);
    if (local !== null) return local;
    const key = `${this.#safe(name)}/${this.#safe(version)}/svgs/${this.#safe(className)}/${type}.svg`;
    const buf = await this.#driver.read(key);
    return buf ? buf.toString("utf-8") : null;
  }

  /**
   * List class names that have generated SVGs for a library version.
   */
  listClasses(name: string, version: string): string[] {
    const dir = path.resolve(this.#dataDir, this.#safe(name), this.#safe(version), "svgs");
    if (!fs.existsSync(dir)) {
      return [];
    }

    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  }

  /**
   * Extract the library zip to an extracted folder inside storage.
   * Returns the path to the root of the extracted library (the folder containing package.mo).
   * Throws if the zip is missing or invalid.
   */
  async extractLibrary(name: string, version: string): Promise<string> {
    const extPath = this.getExtractedPath(name, version);
    if (fs.existsSync(extPath)) {
      return extPath;
    }

    const zipData = await this.readAsync(name, version);
    if (!zipData) {
      throw new Error(`Library ${name}@${version} not found`);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "modelscript-extract-"));
    try {
      await extractZipToDir(zipData.buffer, tmpDir);

      let libraryRoot = findLibraryRoot(tmpDir, name);
      if (!libraryRoot) {
        // Fallback for data-only packages (like drone-chassis)
        const entries = fs.readdirSync(tmpDir, { withFileTypes: true });
        const firstEntry = entries[0];
        if (entries.length === 1 && firstEntry && firstEntry.isDirectory()) {
          libraryRoot = path.join(tmpDir, firstEntry.name);
        } else {
          libraryRoot = tmpDir;
        }
      }

      if (fs.existsSync(extPath)) {
        return extPath;
      }

      const stagingPath = `${extPath}.tmp.${process.pid}.${Date.now()}`;
      try {
        this.#copyTreeViaCas(libraryRoot, stagingPath);
        if (!fs.existsSync(extPath)) {
          fs.renameSync(stagingPath, extPath);
        } else {
          fs.rmSync(stagingPath, { recursive: true, force: true });
        }
      } catch (err) {
        fs.rmSync(stagingPath, { recursive: true, force: true });
        if (!fs.existsSync(extPath)) {
          throw err;
        }
      }

      return extPath;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /**
   * Get the persistent path where the library is extracted.
   * Format: `<dataDir>/<name>/<version>/extracted/<name>`
   */
  getExtractedPath(name: string, version: string): string {
    return path.join(this.#dataDir, this.#safe(name), this.#safe(version), "extracted", this.#safe(name));
  }

  /**
   * Get the path to the pre-computed salsa-index.db for this library version.
   */
  getIndexPath(name: string, version: string): string {
    return path.join(this.#dataDir, this.#safe(name), this.#safe(version), "salsa-index.db");
  }

  /**
   * Get the path to the pre-computed relocatable binary package index (index.msidx).
   */
  getBinaryIndexPath(name: string, version: string): string {
    return path.join(this.#dataDir, this.#safe(name), this.#safe(version), "index.msidx");
  }

  /**
   * Get the path to the cached .aasx container for this library version.
   */
  getCachedAasxPath(name: string, version: string): string {
    return path.join(this.#dataDir, this.#safe(name), this.#safe(version), "package.aasx");
  }

  /**
   * Read the cached .aasx buffer if available.
   */
  readCachedAasx(name: string, version: string): Buffer | null {
    const p = this.getCachedAasxPath(name, version);
    if (!fs.existsSync(p)) return null;
    return fs.readFileSync(p);
  }

  /**
   * Read the cached .aasx buffer with S3 storage driver fallback.
   */
  async readCachedAasxAsync(name: string, version: string): Promise<Buffer | null> {
    const local = this.readCachedAasx(name, version);
    if (local !== null) return local;
    const key = `${this.#safe(name)}/${this.#safe(version)}/package.aasx`;
    return this.#driver.read(key);
  }

  /**
   * Store a generated .aasx container into cache.
   */
  storeCachedAasx(name: string, version: string, buffer: Buffer): void {
    const p = this.getCachedAasxPath(name, version);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, buffer);
    if (this.#driver.driverName === "s3") {
      const safeName = this.#safe(name);
      const safeVersion = this.#safe(version);
      void this.#driver
        .write(`${safeName}/${safeVersion}/package.aasx`, buffer, {
          contentType: "application/asset-administration-shell-package",
        })
        .catch((err) => {
          logger.error(`[LibraryStorage] Failed to store S3 AASX ${safeName}/${safeVersion}/package.aasx:`, err);
        });
    }
  }

  /**
   * Async S3-aware variant of `storeCachedAasx` that awaits S3 writes and propagates errors.
   */
  async storeCachedAasxAsync(name: string, version: string, buffer: Buffer): Promise<void> {
    const p = this.getCachedAasxPath(name, version);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, buffer);
    if (this.#driver.driverName === "s3") {
      const safeName = this.#safe(name);
      const safeVersion = this.#safe(version);
      try {
        await this.#driver.write(`${safeName}/${safeVersion}/package.aasx`, buffer, {
          contentType: "application/asset-administration-shell-package",
        });
      } catch (err) {
        logger.error(`[LibraryStorage] Failed to store S3 AASX ${safeName}/${safeVersion}/package.aasx:`, err);
        throw err;
      }
    }
  }

  /**
   * Get the path to the cached pre-tessellated CAD mesh file.
   */
  getCadMeshPath(name: string, version: string, relPath: string): string {
    const cleanRel = relPath.replace(/^(\.\/|\/)+/, "").replace(/[^a-zA-Z0-9_.-]/g, "_");
    return path.join(this.#dataDir, this.#safe(name), this.#safe(version), "cad-meshes", `${cleanRel}.mesh.json`);
  }

  /**
   * Read the cached CAD mesh JSON if available.
   */
  readCadMesh(name: string, version: string, relPath: string): string | null {
    const p = this.getCadMeshPath(name, version, relPath);
    if (!fs.existsSync(p)) return null;
    return fs.readFileSync(p, "utf-8");
  }

  /**
   * Read the cached CAD mesh JSON with S3 storage driver fallback.
   */
  async readCadMeshAsync(name: string, version: string, relPath: string): Promise<string | null> {
    const local = this.readCadMesh(name, version, relPath);
    if (local !== null) return local;
    const cleanRel = relPath.replace(/^(\.\/|\/)+/, "").replace(/[^a-zA-Z0-9_.-]/g, "_");
    const key = `${this.#safe(name)}/${this.#safe(version)}/cad-meshes/${cleanRel}.mesh.json`;
    const buf = await this.#driver.read(key);
    return buf ? buf.toString("utf-8") : null;
  }

  /**
   * Store pre-tessellated CAD mesh JSON.
   */
  storeCadMesh(name: string, version: string, relPath: string, meshContent: string): void {
    const p = this.getCadMeshPath(name, version, relPath);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, meshContent, "utf-8");
    if (this.#driver.driverName === "s3") {
      const cleanRel = relPath.replace(/^(\.\/|\/)+/, "").replace(/[^a-zA-Z0-9_.-]/g, "_");
      const key = `${this.#safe(name)}/${this.#safe(version)}/cad-meshes/${cleanRel}.mesh.json`;
      void this.#driver
        .write(key, Buffer.from(meshContent, "utf-8"), { contentType: "application/json" })
        .catch((err) => {
          logger.error(`[LibraryStorage] Failed to store S3 CAD mesh ${key}:`, err);
        });
    }
  }

  /**
   * Async S3-aware variant of `storeCadMesh` that awaits S3 writes and propagates errors.
   */
  async storeCadMeshAsync(name: string, version: string, relPath: string, meshContent: string): Promise<void> {
    const p = this.getCadMeshPath(name, version, relPath);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, meshContent, "utf-8");
    if (this.#driver.driverName === "s3") {
      const cleanRel = relPath.replace(/^(\.\/|\/)+/, "").replace(/[^a-zA-Z0-9_.-]/g, "_");
      const key = `${this.#safe(name)}/${this.#safe(version)}/cad-meshes/${cleanRel}.mesh.json`;
      try {
        await this.#driver.write(key, Buffer.from(meshContent, "utf-8"), { contentType: "application/json" });
      } catch (err) {
        logger.error(`[LibraryStorage] Failed to store S3 CAD mesh ${key}:`, err);
        throw err;
      }
    }
  }

  /**
   * Async S3-backed read-through: reads from local cache if present, otherwise fetches
   * from S3 object storage and populates the local cache.
   */
  async readAsync(name: string, version: string): Promise<{ buffer: Buffer; size: number } | null> {
    if ((name === "Complex" || name === "ModelicaServices") && !fs.existsSync(this.#filePath(name, version))) {
      await this.ensureCompanionPackageAsync(name, version);
    }
    const local = this.read(name, version);
    if (local) return local;

    if (this.#driver.driverName === "s3") {
      const safeName = this.#safe(name);
      const safeVer = this.#safe(version);
      const remoteBuf = await this.#driver.read(`${safeName}/${safeVer}.zip`);
      if (remoteBuf) {
        const filePath = this.#filePath(name, version);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, remoteBuf);
        this.#evictLocalCacheIfNeeded(filePath);
        return { buffer: remoteBuf, size: remoteBuf.length };
      }
    }
    return null;
  }

  /**
   * Async existence check that falls back to S3 object storage when local cache misses.
   */
  async existsAsync(name: string, version: string): Promise<boolean> {
    if ((name === "Complex" || name === "ModelicaServices") && !fs.existsSync(this.#filePath(name, version))) {
      await this.ensureCompanionPackageAsync(name, version);
    }
    if (this.exists(name, version)) return true;
    if (this.#driver.driverName === "s3") {
      const safeName = this.#safe(name);
      const safeVer = this.#safe(version);
      return this.#driver.exists(`${safeName}/${safeVer}.zip`);
    }
    return false;
  }

  /**
   * Async S3-aware list of all package names, optionally filtered by a case-insensitive query.
   */
  async listAsync(query?: string): Promise<string[]> {
    if (fs.existsSync(path.resolve(this.#dataDir, "Modelica"))) {
      await this.ensureCompanionPackageAsync("Complex");
      await this.ensureCompanionPackageAsync("ModelicaServices");
    }
    const nameSet = new Set<string>(this.list(query));

    if (this.#driver.driverName === "s3") {
      const keys = await this.#driver.list("");
      const lowerQuery = query?.toLowerCase();
      for (const key of keys) {
        const match = key.match(/^([^/]+)\/([^/]+)\.zip$/);
        if (!match) continue;
        const rawDir = match[1]!;
        const rawVer = match[2]!;
        if (rawDir.startsWith(".") || semver.valid(rawVer) === null) continue;
        const decodedName =
          rawDir.startsWith("@") && rawDir.includes("__") ? "@" + rawDir.slice(1).replace(/__/g, "/") : rawDir;
        if (lowerQuery && !decodedName.toLowerCase().includes(lowerQuery)) continue;
        nameSet.add(decodedName);
      }
    }

    return Array.from(nameSet).sort();
  }

  /**
   * Async S3-aware list of versions for a package, sorted descending by semver.
   */
  async versionsAsync(name: string): Promise<string[]> {
    if (name === "Complex" || name === "ModelicaServices") {
      await this.ensureCompanionPackageAsync(name);
    }
    const versionSet = new Set<string>(this.versions(name));

    if (this.#driver.driverName === "s3") {
      const safeName = this.#safe(name);
      const prefix = `${safeName}/`;
      const keys = await this.#driver.list(prefix);
      for (const key of keys) {
        if (!key.startsWith(prefix) || !key.endsWith(".zip")) continue;
        const rest = key.slice(prefix.length, -4);
        if (!rest || rest.includes("/")) continue;
        if (semver.valid(rest) !== null) {
          versionSet.add(rest);
        }
      }
    }

    return Array.from(versionSet).sort((a, b) => semver.rcompare(a, b));
  }

  /**
   * Delete a specific library version synchronously (local + fire-and-forget S3 cleanup).
   * Prefer `deleteAsync()` in async request handlers so S3 deletes are awaited.
   */
  delete(name: string, version: string): boolean {
    const localExisted = this.#deleteLocalVersion(name, version);

    if (this.#driver.driverName === "s3") {
      const safeName = this.#safe(name);
      const safeVer = this.#safe(version);
      this.#driver.delete(`${safeName}/${safeVer}.zip`).catch((err) => {
        logger.error(`[LibraryStorage] Failed to delete S3 archive ${safeName}/${safeVer}.zip:`, err);
      });
      this.#driver.deletePrefix(`${safeName}/${safeVer}/`).catch((err) => {
        logger.error(`[LibraryStorage] Failed to delete S3 prefix ${safeName}/${safeVer}/:`, err);
      });
    }

    this.#checkedCompanions.clear();

    return localExisted || this.#driver.driverName === "s3";
  }

  /**
   * Delete a specific library version asynchronously, awaiting S3 deletion and propagating errors.
   */
  async deleteAsync(name: string, version: string): Promise<boolean> {
    const localExisted = this.#deleteLocalVersion(name, version);
    let remoteExisted = false;

    if (this.#driver.driverName === "s3") {
      const safeName = this.#safe(name);
      const safeVer = this.#safe(version);
      const zipKey = `${safeName}/${safeVer}.zip`;
      const prefix = `${safeName}/${safeVer}/`;
      try {
        const hadZip = await this.#driver.exists(zipKey);
        const deletedZip = await this.#driver.delete(zipKey);
        const deletedPrefixCount = await this.#driver.deletePrefix(prefix);
        remoteExisted = hadZip || (deletedZip && deletedPrefixCount > 0) || deletedPrefixCount > 0;
      } catch (err) {
        logger.error(`[LibraryStorage] Failed to delete S3 data for ${safeName}/${safeVer}:`, err);
        throw err;
      }
    }

    this.#checkedCompanions.clear();

    return localExisted || remoteExisted || this.#driver.driverName === "s3";
  }

  #deleteLocalVersion(name: string, version: string): boolean {
    const zipPath = this.#filePath(name, version);
    const localExisted = fs.existsSync(zipPath);

    if (localExisted) {
      // Remove the zip file and its sha256 sidecar
      fs.rmSync(zipPath, { force: true });
      const shaPath = path.resolve(this.#dataDir, this.#safe(name), `${this.#safe(version)}.sha256`);
      fs.rmSync(shaPath, { force: true });

      // Remove the version data directory (svgs, extracted, etc.)
      const versionDir = path.resolve(this.#dataDir, this.#safe(name), this.#safe(version));
      if (fs.existsSync(versionDir)) {
        fs.rmSync(versionDir, { recursive: true, force: true });
      }

      // Clean up the library directory if no more versions exist
      const libraryDir = path.resolve(this.#dataDir, this.#safe(name));
      if (fs.existsSync(libraryDir)) {
        if (this.versions(name).length === 0) {
          fs.rmSync(libraryDir, { recursive: true, force: true });
        }
      }
    }

    return localExisted;
  }

  #evictLocalCacheIfNeeded(excludePath?: string): void {
    if (this.#driver.driverName !== "s3" || !fs.existsSync(this.#dataDir)) {
      return;
    }

    const rawMax = process.env["STORAGE_CACHE_MAX_BYTES"];
    const maxBytes = rawMax !== undefined ? Number(rawMax) : DEFAULT_STORAGE_CACHE_MAX_BYTES;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      return;
    }

    const cachedZips: { filePath: string; size: number; mtimeMs: number }[] = [];
    let totalBytes = 0;

    try {
      const pkgDirs = fs.readdirSync(this.#dataDir, { withFileTypes: true });
      for (const entry of pkgDirs) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const pkgDir = path.join(this.#dataDir, entry.name);
        const files = fs.readdirSync(pkgDir, { withFileTypes: true });
        for (const f of files) {
          if (!f.isFile() || !f.name.endsWith(".zip")) continue;
          const filePath = path.join(pkgDir, f.name);
          try {
            const st = fs.statSync(filePath);
            totalBytes += st.size;
            cachedZips.push({ filePath, size: st.size, mtimeMs: st.mtimeMs });
          } catch {
            // Ignore transiently removed cache file
          }
        }
      }
    } catch {
      return;
    }

    if (totalBytes <= maxBytes) {
      return;
    }

    cachedZips.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const resolvedExclude = excludePath ? path.resolve(excludePath) : undefined;

    for (const item of cachedZips) {
      if (totalBytes <= maxBytes) break;
      if (resolvedExclude && path.resolve(item.filePath) === resolvedExclude) {
        continue;
      }
      try {
        fs.rmSync(item.filePath, { force: true });
        const shaPath = item.filePath.replace(/\.zip$/, ".sha256");
        fs.rmSync(shaPath, { force: true });
        totalBytes -= item.size;
      } catch {
        // Ignore eviction errors
      }
    }
  }

  #safe(val: string): string {
    if (typeof val !== "string") {
      throw new Error("Invalid path component: expected string");
    }
    const normalized = val.startsWith("@") ? "@" + val.slice(1).replace(/[/\\]/g, "__") : val;
    const clean = path.basename(normalized).replace(/[^@a-zA-Z0-9_.-]/g, "_");
    if (!clean || clean === "." || clean === "..") {
      throw new Error(`Invalid path component: ${val}`);
    }
    const resolved = path.resolve(this.#dataDir, clean);
    if (!resolved.startsWith(this.#dataDir + path.sep) && resolved !== this.#dataDir) {
      throw new Error(`Path traversal detected: ${val}`);
    }
    return clean;
  }

  #svgDir(name: string, version: string, className: string): string {
    return path.join(this.#dataDir, this.#safe(name), this.#safe(version), "svgs", this.#safe(className));
  }

  #filePath(name: string, version: string): string {
    return path.join(this.#dataDir, this.#safe(name), `${this.#safe(version)}.zip`);
  }
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}
