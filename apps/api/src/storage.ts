// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import semver from "semver";

const execFileAsync = promisify(execFile);
const MAX_CHECKED_COMPANIONS = 2_000;
const DEFAULT_STORAGE_CACHE_MAX_BYTES = 1024 * 1024 * 1024; // 1 GiB
const SAFE_VERSION_REGEX = /^[0-9]+(\.[0-9]+)*(-[a-zA-Z0-9.-]+)?$/;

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
    if (backend === "s3") {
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
  ensureCompanionPackage(pkgName: string, targetVersion?: string): boolean {
    if (pkgName !== "Complex" && pkgName !== "ModelicaServices") return false;
    if (targetVersion && (!SAFE_VERSION_REGEX.test(targetVersion) || semver.valid(targetVersion) === null)) {
      return false;
    }

    const cacheKey = targetVersion ? `${pkgName}:${targetVersion}` : `${pkgName}:*`;
    if (this.#checkedCompanions.has(cacheKey) || this.#checkedCompanions.has(`${pkgName}:*`)) {
      return false;
    }

    const modelicaDir = path.resolve(this.#dataDir, "Modelica");
    if (!fs.existsSync(modelicaDir)) {
      this.#markCompanionChecked(cacheKey);
      return false;
    }

    const versions = (
      targetVersion
        ? [targetVersion]
        : fs
            .readdirSync(modelicaDir)
            .filter((f) => f.endsWith(".zip"))
            .map((f) => f.replace(/\.zip$/, ""))
    ).filter((v) => SAFE_VERSION_REGEX.test(v) && semver.valid(v) !== null);

    let createdAny = false;
    for (const ver of versions) {
      const safeVer = this.#safe(ver);
      const verKey = `${pkgName}:${safeVer}`;
      if (this.#checkedCompanions.has(verKey)) {
        continue;
      }

      const targetZip = this.#filePath(pkgName, safeVer);
      if (fs.existsSync(targetZip)) {
        this.#markCompanionChecked(verKey);
        createdAny = true;
        continue;
      }

      const mslZip = path.resolve(modelicaDir, `${safeVer}.zip`);
      if (!mslZip.startsWith(modelicaDir + path.sep) || !fs.existsSync(mslZip)) {
        this.#markCompanionChecked(verKey);
        continue;
      }

      try {
        const pkgDir = path.dirname(targetZip);
        fs.mkdirSync(pkgDir, { recursive: true });
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `msx-${pkgName}-`));
        try {
          if (pkgName === "Complex") {
            try {
              const compMo = execFileSync("unzip", ["-q", "-p", mslZip, "Complex.mo"], {
                stdio: ["ignore", "pipe", "ignore"],
                maxBuffer: 20 * 1024 * 1024,
              });
              fs.writeFileSync(path.join(tmpDir, "Complex.mo"), compMo);
            } catch {
              continue;
            }
            try {
              const lic = execFileSync("unzip", ["-q", "-p", mslZip, "LICENSE"], {
                stdio: ["ignore", "pipe", "ignore"],
                maxBuffer: 5 * 1024 * 1024,
              });
              fs.writeFileSync(path.join(tmpDir, "LICENSE"), lic);
            } catch {
              // LICENSE file is optional inside the MSL archive
            }
            if (
              fs.existsSync(path.join(tmpDir, "Complex.mo")) &&
              fs.statSync(path.join(tmpDir, "Complex.mo")).size > 0
            ) {
              execFileSync("zip", ["-q", "-r", targetZip, "."], { cwd: tmpDir, stdio: "ignore" });
            }
          } else if (pkgName === "ModelicaServices") {
            const svcSubDir = path.join(tmpDir, "ModelicaServices");
            fs.mkdirSync(svcSubDir, { recursive: true });
            try {
              execFileSync("unzip", ["-q", "-j", mslZip, `ModelicaServices ${safeVer}/*`, "-d", svcSubDir], {
                stdio: "ignore",
              });
            } catch {
              try {
                execFileSync("unzip", ["-q", "-j", mslZip, "ModelicaServices/*", "-d", svcSubDir], {
                  stdio: "ignore",
                });
              } catch {
                continue;
              }
            }
            try {
              const lic = execFileSync("unzip", ["-q", "-p", mslZip, "LICENSE"], {
                stdio: ["ignore", "pipe", "ignore"],
                maxBuffer: 5 * 1024 * 1024,
              });
              fs.writeFileSync(path.join(tmpDir, "LICENSE"), lic);
            } catch {
              // LICENSE file is optional inside the MSL archive
            }
            const files = fs.readdirSync(svcSubDir);
            if (files.length > 0) {
              execFileSync("zip", ["-q", "-r", targetZip, "."], { cwd: tmpDir, stdio: "ignore" });
            }
          }

          if (fs.existsSync(targetZip) && fs.statSync(targetZip).size > 50) {
            const hash = crypto.createHash("sha256").update(fs.readFileSync(targetZip)).digest("hex");
            fs.writeFileSync(path.join(pkgDir, `${safeVer}.sha256`), hash, "utf-8");
            createdAny = true;
          }
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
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
   * Non-blocking variant of `ensureCompanionPackage` using promisified `execFile`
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
        const pkgDir = path.dirname(targetZip);
        await fsPromises.mkdir(pkgDir, { recursive: true });
        const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), `msx-${pkgName}-`));
        try {
          if (pkgName === "Complex") {
            try {
              const { stdout: compMo } = await execFileAsync("unzip", ["-q", "-p", mslZip, "Complex.mo"], {
                encoding: "buffer",
                maxBuffer: 20 * 1024 * 1024,
              });
              await fsPromises.writeFile(path.join(tmpDir, "Complex.mo"), compMo);
            } catch {
              continue;
            }
            try {
              const { stdout: lic } = await execFileAsync("unzip", ["-q", "-p", mslZip, "LICENSE"], {
                encoding: "buffer",
                maxBuffer: 5 * 1024 * 1024,
              });
              await fsPromises.writeFile(path.join(tmpDir, "LICENSE"), lic);
            } catch {
              // LICENSE file is optional inside the MSL archive
            }
            const compStat = await fsPromises.stat(path.join(tmpDir, "Complex.mo")).catch(() => null);
            if (compStat && compStat.size > 0) {
              await execFileAsync("zip", ["-q", "-r", targetZip, "."], { cwd: tmpDir });
            }
          } else if (pkgName === "ModelicaServices") {
            const svcSubDir = path.join(tmpDir, "ModelicaServices");
            await fsPromises.mkdir(svcSubDir, { recursive: true });
            try {
              await execFileAsync("unzip", ["-q", "-j", mslZip, `ModelicaServices ${safeVer}/*`, "-d", svcSubDir]);
            } catch {
              try {
                await execFileAsync("unzip", ["-q", "-j", mslZip, "ModelicaServices/*", "-d", svcSubDir]);
              } catch {
                continue;
              }
            }
            try {
              const { stdout: lic } = await execFileAsync("unzip", ["-q", "-p", mslZip, "LICENSE"], {
                encoding: "buffer",
                maxBuffer: 5 * 1024 * 1024,
              });
              await fsPromises.writeFile(path.join(tmpDir, "LICENSE"), lic);
            } catch {
              // LICENSE file is optional inside the MSL archive
            }
            const files = await fsPromises.readdir(svcSubDir);
            if (files.length > 0) {
              await execFileAsync("zip", ["-q", "-r", targetZip, "."], { cwd: tmpDir });
            }
          }

          const targetStat = await fsPromises.stat(targetZip).catch(() => null);
          if (targetStat && targetStat.size > 50) {
            const zipBuf = await fsPromises.readFile(targetZip);
            const hash = crypto.createHash("sha256").update(zipBuf).digest("hex");
            await fsPromises.writeFile(path.join(pkgDir, `${safeVer}.sha256`), hash, "utf-8");
            createdAny = true;
          }
        } finally {
          await fsPromises.rm(tmpDir, { recursive: true, force: true });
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
    if (!fs.existsSync(this.#filePath(name, version))) {
      if (name === "Complex" || name === "ModelicaServices") {
        this.ensureCompanionPackage(name, version);
      }
    }
    return fs.existsSync(this.#filePath(name, version));
  }

  /**
   * List all package names, optionally filtered by a case-insensitive query.
   */
  list(query?: string): string[] {
    if (!fs.existsSync(this.#dataDir)) {
      return [];
    }

    const modelicaDir = path.resolve(this.#dataDir, "Modelica");
    if (fs.existsSync(modelicaDir)) {
      this.ensureCompanionPackage("Complex");
      this.ensureCompanionPackage("ModelicaServices");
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
    if (!fs.existsSync(dir) || fs.readdirSync(dir).filter((f) => f.endsWith(".zip")).length === 0) {
      if (name === "Complex" || name === "ModelicaServices") {
        this.ensureCompanionPackage(name);
      } else {
        return [];
      }
    }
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
    let filePath = this.#filePath(name, version);
    if (!fs.existsSync(filePath)) {
      if (name === "Complex" || name === "ModelicaServices") {
        this.ensureCompanionPackage(name, version);
        filePath = this.#filePath(name, version);
      }
    }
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
            console.error(`[LibraryStorage] Failed to store S3 icon SVG ${safeName}/${safeVersion}/${safeClass}:`, err);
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
            console.error(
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
          console.error(`[LibraryStorage] Failed to store S3 icon SVG ${safeName}/${safeVersion}/${safeClass}:`, err);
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
          console.error(
            `[LibraryStorage] Failed to store S3 diagram SVG ${safeName}/${safeVersion}/${safeClass}:`,
            err,
          );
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
          console.error(`[LibraryStorage] Failed to store S3 AASX ${safeName}/${safeVersion}/package.aasx:`, err);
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
        console.error(`[LibraryStorage] Failed to store S3 AASX ${safeName}/${safeVersion}/package.aasx:`, err);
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
          console.error(`[LibraryStorage] Failed to store S3 CAD mesh ${key}:`, err);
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
        console.error(`[LibraryStorage] Failed to store S3 CAD mesh ${key}:`, err);
        throw err;
      }
    }
  }

  /**
   * Async S3-backed read-through: reads from local cache if present, otherwise fetches
   * from S3 object storage and populates the local cache.
   */
  async readAsync(name: string, version: string): Promise<{ buffer: Buffer; size: number } | null> {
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
        console.error(`[LibraryStorage] Failed to delete S3 archive ${safeName}/${safeVer}.zip:`, err);
      });
      this.#driver.deletePrefix(`${safeName}/${safeVer}/`).catch((err) => {
        console.error(`[LibraryStorage] Failed to delete S3 prefix ${safeName}/${safeVer}/:`, err);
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
        console.error(`[LibraryStorage] Failed to delete S3 data for ${safeName}/${safeVer}:`, err);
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
