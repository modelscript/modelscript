// SPDX-License-Identifier: AGPL-3.0-or-later

import { detectAndAdaptArchiveManifest, readZipTextEntries } from "@modelscript/exchange";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import yauzl from "yauzl";

const MAX_ZIP_ENTRIES = 50_000;
const MAX_SINGLE_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_TOTAL_UNCOMPRESSED_BYTES = 500 * 1024 * 1024; // 500 MB
const MAX_COMPRESSION_RATIO = 100;

function isUnixSymlinkEntry(entry: yauzl.Entry): boolean {
  const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
  return unixMode === 0o120000;
}

function validateEntryCompression(entry: yauzl.Entry, actualUncompressed?: number): Error | null {
  const uncompressed = actualUncompressed ?? entry.uncompressedSize;
  if (uncompressed > MAX_SINGLE_FILE_BYTES) {
    return new Error(`Zip entry "${entry.fileName}" exceeds maximum single-file size`);
  }
  if (uncompressed > 0) {
    if (entry.compressedSize === 0 || uncompressed / entry.compressedSize > MAX_COMPRESSION_RATIO) {
      return new Error(`Zip entry "${entry.fileName}" exceeds maximum compression ratio (${MAX_COMPRESSION_RATIO}x)`);
    }
  }
  return null;
}

function isWithinRealDir(realBaseDir: string, candidatePath: string): boolean {
  const baseWithSep = realBaseDir.endsWith(path.sep) ? realBaseDir : realBaseDir + path.sep;
  let probe = candidatePath;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (!fs.existsSync(probe)) {
    return false;
  }
  const realProbe = fs.realpathSync(probe);
  if (realProbe !== realBaseDir && !realProbe.startsWith(baseWithSep)) {
    return false;
  }
  if (fs.existsSync(candidatePath) && fs.lstatSync(candidatePath).isSymbolicLink()) {
    const realTarget = fs.realpathSync(candidatePath);
    if (realTarget !== realBaseDir && !realTarget.startsWith(baseWithSep)) {
      return false;
    }
  }
  return true;
}

/**
 * Extract the content of the root-level package.mo file from a zip buffer.
 *
 * The root package.mo is identified as the `package.mo` file at the shallowest
 * depth in the archive. Commonly this is either `package.mo` or
 * `<LibraryName>/package.mo` (i.e. the zip contains a single top-level folder).
 */
export async function extractPackageMoFromZip(buffer: Buffer, preferredName?: string): Promise<string> {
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

    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        fail(err ?? new Error("Failed to open zip file"));
        return;
      }

      let bestMatch: { depth: number; matchesName: boolean; entry: yauzl.Entry } | null = null;
      const cleanPref = preferredName ? preferredName.split("/").pop()!.toLowerCase() : "";
      let entryCount = 0;

      zipfile.readEntry();

      zipfile.on("entry", (entry: yauzl.Entry) => {
        if (settled) return;
        entryCount++;
        if (entryCount > MAX_ZIP_ENTRIES) {
          fail(new Error(`Zip archive exceeds maximum entry count (${MAX_ZIP_ENTRIES})`), zipfile);
          return;
        }
        if (isUnixSymlinkEntry(entry)) {
          fail(new Error(`Zip entry "${entry.fileName}" is a symbolic link, which is not permitted`), zipfile);
          return;
        }
        const ratioErr = validateEntryCompression(entry);
        if (ratioErr) {
          fail(ratioErr, zipfile);
          return;
        }

        const fileName = entry.fileName;

        // Skip directories
        if (fileName.endsWith("/")) {
          zipfile.readEntry();
          return;
        }

        // Check if this entry is a package.mo file
        const segments = fileName.split("/").filter((s) => s.length > 0);
        const baseName = segments[segments.length - 1] ?? "";

        if (
          baseName === "package.mo" ||
          (cleanPref && (baseName.toLowerCase() === `${cleanPref}.mo` || baseName.toLowerCase() === "package.mo"))
        ) {
          const depth = segments.length;
          const topFolder = (segments[0] || "").toLowerCase();
          const matchesName = Boolean(
            cleanPref &&
            (topFolder === cleanPref ||
              topFolder.startsWith(`${cleanPref} `) ||
              topFolder.startsWith(`${cleanPref}-`) ||
              baseName.toLowerCase() === `${cleanPref}.mo`),
          );
          if (
            !bestMatch ||
            depth < bestMatch.depth ||
            (depth === bestMatch.depth && matchesName && !bestMatch.matchesName)
          ) {
            bestMatch = { depth, matchesName, entry };
          }
        }

        zipfile.readEntry();
      });

      zipfile.on("end", () => {
        if (settled) return;
        if (!bestMatch) {
          fail(new Error("No package.mo file found in the zip archive"), zipfile);
          return;
        }

        const matchEntry = bestMatch.entry;
        // Read the best matching entry
        zipfile.openReadStream(matchEntry, (err, readStream) => {
          if (err || !readStream) {
            fail(err ?? new Error("Failed to read package.mo from zip"), zipfile);
            return;
          }

          const chunks: Buffer[] = [];
          let totalRead = 0;
          readStream.on("data", (chunk: Buffer) => {
            totalRead += chunk.length;
            const streamRatioErr = validateEntryCompression(matchEntry, totalRead);
            if (streamRatioErr) {
              readStream.destroy(streamRatioErr);
              return;
            }
            chunks.push(chunk);
          });
          readStream.on("end", () => {
            if (!settled) {
              settled = true;
              resolve(Buffer.concat(chunks).toString("utf-8"));
            }
          });
          readStream.on("error", (streamErr) => fail(streamErr, zipfile));
        });
      });

      zipfile.on("error", (zipErr) => fail(zipErr, zipfile));
    });
  });
}

/**
 * Extract all files from a zip buffer into a target directory.
 */
export async function extractZipToDir(buffer: Buffer, targetDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const safeTargetDir = path.resolve(targetDir);
    fs.mkdirSync(safeTargetDir, { recursive: true });
    const realTargetDir = fs.realpathSync(safeTargetDir);
    const realTargetWithSep = realTargetDir.endsWith(path.sep) ? realTargetDir : realTargetDir + path.sep;
    let entryCount = 0;
    let totalBytesWritten = 0;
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

    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        fail(err ?? new Error("Failed to open zip"));
        return;
      }

      zipfile.readEntry();

      zipfile.on("entry", (entry: yauzl.Entry) => {
        if (settled) return;
        entryCount++;
        if (entryCount > MAX_ZIP_ENTRIES) {
          fail(new Error(`Zip archive exceeds maximum entry count (${MAX_ZIP_ENTRIES})`), zipfile);
          return;
        }
        if (entry.fileName.includes("\0")) {
          fail(new Error(`Zip Slip path traversal detected: illegal NUL byte in "${entry.fileName}"`), zipfile);
          return;
        }
        if (isUnixSymlinkEntry(entry)) {
          fail(new Error(`Zip entry "${entry.fileName}" is a symbolic link, which is not permitted`), zipfile);
          return;
        }
        const ratioErr = validateEntryCompression(entry);
        if (ratioErr) {
          fail(ratioErr, zipfile);
          return;
        }

        const entryPath = path.resolve(safeTargetDir, entry.fileName);
        if (!entryPath.startsWith(safeTargetDir + path.sep) && entryPath !== safeTargetDir) {
          fail(new Error(`Zip Slip path traversal detected: illegal entry "${entry.fileName}"`), zipfile);
          return;
        }
        if (!isWithinRealDir(realTargetDir, entryPath)) {
          fail(new Error(`Symlink escape detected for zip entry "${entry.fileName}"`), zipfile);
          return;
        }

        if (entry.fileName.endsWith("/")) {
          fs.mkdirSync(entryPath, { recursive: true });
          const realDir = fs.realpathSync(entryPath);
          if (realDir !== realTargetDir && !realDir.startsWith(realTargetWithSep)) {
            fail(new Error(`Symlink escape detected for zip directory "${entry.fileName}"`), zipfile);
            return;
          }
          zipfile.readEntry();
          return;
        }

        const parentDir = path.dirname(entryPath);
        fs.mkdirSync(parentDir, { recursive: true });
        const realParent = fs.realpathSync(parentDir);
        if (realParent !== realTargetDir && !realParent.startsWith(realTargetWithSep)) {
          fail(new Error(`Symlink escape detected for zip entry parent "${entry.fileName}"`), zipfile);
          return;
        }
        if (fs.existsSync(entryPath) && fs.lstatSync(entryPath).isSymbolicLink()) {
          fail(new Error(`Refusing to overwrite symbolic link at "${entry.fileName}"`), zipfile);
          return;
        }

        zipfile.openReadStream(entry, (err, readStream) => {
          if (err || !readStream) {
            fail(err ?? new Error("Failed to read entry"), zipfile);
            return;
          }

          const writeStream = fs.createWriteStream(entryPath);
          let entryBytesWritten = 0;
          readStream.on("data", (chunk: Buffer) => {
            entryBytesWritten += chunk.length;
            totalBytesWritten += chunk.length;
            const streamRatioErr = validateEntryCompression(entry, entryBytesWritten);
            if (streamRatioErr) {
              readStream.destroy(streamRatioErr);
              return;
            }
            if (totalBytesWritten > MAX_TOTAL_UNCOMPRESSED_BYTES) {
              readStream.destroy(new Error("Zip archive exceeds maximum total uncompressed size (500 MB)"));
            }
          });
          readStream.on("error", (streamErr) => {
            writeStream.destroy();
            fail(streamErr, zipfile);
          });
          writeStream.on("error", (writeErr) => {
            readStream.destroy();
            fail(writeErr, zipfile);
          });
          writeStream.on("close", () => {
            if (!settled) zipfile.readEntry();
          });
          readStream.pipe(writeStream);
        });
      });

      zipfile.on("end", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      zipfile.on("error", (zipErr) => fail(zipErr, zipfile));
    });
  });
}

const RECOGNIZED_NATIVE_MANIFEST_FILES = new Set([
  "modelscript.yaml",
  "package.json",
  "modelscript.json",
  "package.mo",
  ".meta.json",
  "impact.json",
  "ddp-manifest.json",
  "aas.json",
  "okh.json",
  "modelDescription.xml",
  "SystemStructure.ssd",
  "manifest.xml",
  "package.xml",
  "model.config",
  "fpm.toml",
  "datapackage.json",
  "component.xml",
  "workspace.xml",
]);

/**
 * Extract manifest (`modelscript.yaml`, `package.json`, `modelscript.json`, `package.mo`, or adapted native manifest
 * from `.kpar`, `.fmu`, `.ssp`, `.ddp`, `.aasx`, `.omex`, `.reqifz`, `.slx`, ROS `package.xml`, `fpm.toml`, etc.)
 * from a zip buffer.
 */
export async function extractManifestFromZip(
  buffer: Buffer,
  options?: { fallbackName?: string | undefined; fallbackVersion?: string | undefined },
): Promise<{ type: "json" | "mo"; content: string; format?: string | undefined }> {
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

    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        fail(err ?? new Error("Failed to open zip file"));
        return;
      }

      let bestYaml: { depth: number; entry: yauzl.Entry } | null = null;
      let bestJson: { depth: number; entry: yauzl.Entry } | null = null;
      let bestMo: { depth: number; entry: yauzl.Entry } | null = null;
      let hasNativeIndicator = false;
      let entryCount = 0;
      let totalUncompressedSize = 0;

      zipfile.readEntry();

      zipfile.on("entry", (entry: yauzl.Entry) => {
        if (settled) return;
        entryCount++;
        if (entryCount > MAX_ZIP_ENTRIES) {
          fail(new Error(`Zip archive exceeds maximum entry count (${MAX_ZIP_ENTRIES})`), zipfile);
          return;
        }
        if (isUnixSymlinkEntry(entry)) {
          fail(new Error(`Zip entry "${entry.fileName}" is a symbolic link, which is not permitted`), zipfile);
          return;
        }
        const ratioErr = validateEntryCompression(entry);
        if (ratioErr) {
          fail(ratioErr, zipfile);
          return;
        }
        totalUncompressedSize += entry.uncompressedSize;
        if (totalUncompressedSize > MAX_TOTAL_UNCOMPRESSED_BYTES) {
          fail(new Error("Zip archive exceeds maximum total uncompressed size (500 MB)"), zipfile);
          return;
        }

        const fileName = entry.fileName;
        if (fileName.endsWith("/")) {
          zipfile.readEntry();
          return;
        }

        const segments = fileName.split("/").filter((s) => s.length > 0);
        const baseName = segments[segments.length - 1] ?? "";
        const depth = segments.length;

        if (baseName === "modelscript.yaml") {
          if (!bestYaml || depth < bestYaml.depth) {
            bestYaml = { depth, entry };
          }
        } else if (baseName === "package.json" || baseName === "modelscript.json") {
          if (!bestJson || depth < bestJson.depth) {
            bestJson = { depth, entry };
          }
        } else if (baseName === "package.mo") {
          if (!bestMo || depth < bestMo.depth) {
            bestMo = { depth, entry };
          }
        } else if (
          RECOGNIZED_NATIVE_MANIFEST_FILES.has(baseName) ||
          baseName.endsWith(".reqif") ||
          baseName.endsWith(".ssd") ||
          baseName.endsWith(".pswx") ||
          baseName.endsWith(".pslx") ||
          fileName.endsWith("simulink/blockdiagram.xml")
        ) {
          hasNativeIndicator = true;
        }

        zipfile.readEntry();
      });

      zipfile.on("end", () => {
        if (settled) return;
        const target = bestYaml ?? bestJson ?? bestMo;
        if (!target) {
          if (hasNativeIndicator) {
            try {
              const { textFiles } = readZipTextEntries(
                new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
              );
              if (textFiles.size > 0) {
                const adapted = detectAndAdaptArchiveManifest(textFiles, options);
                settled = true;
                resolve({
                  type: "json",
                  content: JSON.stringify(adapted.packageJson, null, 2),
                  format: adapted.format,
                });
                return;
              }
            } catch {
              // Fall through to reject
            }
          }
          fail(
            new Error(
              "No modelscript.yaml, package.json, modelscript.json, package.mo, or supported native package manifest (.kpar, .fmu, .ssp, .ddp, .aasx, .omex, .reqifz, .slx, package.xml, fpm.toml) found in the zip archive",
            ),
            zipfile,
          );
          return;
        }

        const isYaml = Boolean(bestYaml);
        const manifestType: "json" | "mo" = bestYaml || bestJson ? "json" : "mo";
        const targetEntry = target.entry;

        zipfile.openReadStream(targetEntry, (err, readStream) => {
          if (err || !readStream) {
            fail(err ?? new Error("Failed to read manifest from zip"), zipfile);
            return;
          }

          const chunks: Buffer[] = [];
          let totalRead = 0;
          readStream.on("data", (chunk: Buffer) => {
            totalRead += chunk.length;
            const streamRatioErr = validateEntryCompression(targetEntry, totalRead);
            if (streamRatioErr) {
              readStream.destroy(streamRatioErr);
              return;
            }
            chunks.push(chunk);
          });
          readStream.on("end", () => {
            if (settled) return;
            const raw = Buffer.concat(chunks).toString("utf-8");
            if (isYaml) {
              try {
                const parsed = parseYaml(raw);
                settled = true;
                resolve({ type: "json", content: JSON.stringify(parsed ?? {}, null, 2), format: "modelscript.yaml" });
              } catch (yamlErr) {
                fail(yamlErr instanceof Error ? yamlErr : new Error(String(yamlErr)), zipfile);
              }
              return;
            }
            settled = true;
            resolve({ type: manifestType, content: raw });
          });
          readStream.on("error", (streamErr) => fail(streamErr, zipfile));
        });
      });

      zipfile.on("error", (zipErr) => fail(zipErr, zipfile));
    });
  });
}

function hasDirectManifestInDir(dir: string, preferredName?: string): boolean {
  for (const name of RECOGNIZED_NATIVE_MANIFEST_FILES) {
    if (fs.existsSync(path.join(dir, name))) return true;
  }
  if (preferredName) {
    const cleanPref = path.basename(preferredName).replace(/[^a-zA-Z0-9_.-]/g, "");
    if (cleanPref && cleanPref !== "." && cleanPref !== "..") {
      const targetPath = path.resolve(dir, `${cleanPref}.mo`);
      if (targetPath.startsWith(path.resolve(dir) + path.sep)) {
        if (fs.existsSync(targetPath)) return true;
      }
    }
  }
  return false;
}

/**
 * Find the library root directory inside an extracted zip.
 * Looks for the shallowest `package.json`, `modelscript.json`, `package.mo`, or native manifest file.
 */
export function findLibraryRoot(dir: string, preferredName?: string): string | null {
  if (hasDirectManifestInDir(dir, preferredName)) {
    return dir;
  }

  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (preferredName) {
    const cleanPref = preferredName.split("/").pop()!.toLowerCase();
    const matchingDir = entries.find((e) => {
      const lower = e.name.toLowerCase();
      return lower === cleanPref || lower.startsWith(`${cleanPref} `) || lower.startsWith(`${cleanPref}-`);
    });
    if (matchingDir) {
      const matchPath = path.join(dir, matchingDir.name);
      if (hasDirectManifestInDir(matchPath, preferredName)) {
        return matchPath;
      }
      try {
        const subEntries = fs.readdirSync(matchPath, { withFileTypes: true }).filter((e) => e.isDirectory());
        const subMatch = subEntries.find((e) => {
          const lower = e.name.toLowerCase();
          return lower === cleanPref || lower.startsWith(`${cleanPref} `) || lower.startsWith(`${cleanPref}-`);
        });
        if (subMatch && hasDirectManifestInDir(path.join(matchPath, subMatch.name), preferredName)) {
          return path.join(matchPath, subMatch.name);
        }
      } catch {
        /* ignore */
      }
    }
  }

  for (const entry of entries) {
    const subDir = path.join(dir, entry.name);
    if (hasDirectManifestInDir(subDir, preferredName)) {
      return subDir;
    }
  }

  return null;
}
