// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import yauzl from "yauzl";
import yazl from "yazl";

const DEFAULT_MAX_ZIP_ENTRIES = 50_000;
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
const DEFAULT_MAX_TOTAL_BYTES = 500 * 1024 * 1024; // 500 MB
const DEFAULT_MAX_COMPRESSION_RATIO = 100;

export interface ZipEntryBuffer {
  entryName: string;
  data: Buffer;
  isDirectory: boolean;
}

export interface ZipInputEntry {
  name: string;
  data: Buffer;
}

export interface ReadZipOptions {
  maxEntries?: number | undefined;
  maxFileBytes?: number | undefined;
  maxTotalBytes?: number | undefined;
  maxCompressionRatio?: number | undefined;
}

function isUnixSymlinkEntry(entry: yauzl.Entry): boolean {
  return ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000;
}

/**
 * Normalizes a zip entry path to POSIX slashes and rejects NUL bytes,
 * absolute paths, Windows drive prefixes, and `..` traversal segments.
 */
export function normalizeZipEntryPath(rawName: string): string {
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

function validateEntryCompression(
  entryName: string,
  compressedSize: number,
  uncompressedSize: number,
  maxFileBytes: number,
  maxCompressionRatio: number,
): void {
  if (uncompressedSize > maxFileBytes) {
    throw new Error(`Zip entry "${entryName}" exceeds maximum single-file size`);
  }
  if (uncompressedSize > 0) {
    if (compressedSize === 0 || uncompressedSize / compressedSize > maxCompressionRatio) {
      throw new Error(`Zip entry "${entryName}" exceeds maximum compression ratio (${maxCompressionRatio}x)`);
    }
  }
}

function readYauzlEntryStream(
  zipfile: yauzl.ZipFile,
  entry: yauzl.Entry,
  maxFileBytes: number,
  maxCompressionRatio: number,
): Promise<Buffer> {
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
          validateEntryCompression(entry.fileName, entry.compressedSize, readBytes, maxFileBytes, maxCompressionRatio);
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

function iterateYauzlArchive<T>(
  openZip: (cb: (err: Error | null, zipfile?: yauzl.ZipFile) => void) => void,
  options: ReadZipOptions | undefined,
  onEntry: (
    entryName: string,
    isDirectory: boolean,
    entry: yauzl.Entry,
    readData: () => Promise<Buffer>,
  ) => Promise<void>,
  finalize: () => T,
): Promise<T> {
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const maxFileBytes = options?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxCompressionRatio = options?.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO;

  return new Promise((resolve, reject) => {
    let settled = false;

    const fail = (err: Error, zipfile?: yauzl.ZipFile) => {
      if (settled) return;
      settled = true;
      try {
        zipfile?.close();
      } catch {
        // Ignore close errors during failure cleanup
      }
      reject(err);
    };

    openZip((err, zipfile) => {
      if (err || !zipfile) {
        fail(err ?? new Error("Failed to open zip archive"));
        return;
      }

      let entryCount = 0;
      let totalBytes = 0;

      zipfile.readEntry();

      zipfile.on("entry", (entry: yauzl.Entry) => {
        if (settled) return;
        entryCount++;
        if (entryCount > maxEntries) {
          fail(new Error(`Zip archive exceeds maximum entry count (${maxEntries})`), zipfile);
          return;
        }

        let entryName: string;
        let isDirectory = false;
        try {
          entryName = normalizeZipEntryPath(entry.fileName);
          isDirectory = entryName.endsWith("/");
          if (isUnixSymlinkEntry(entry)) {
            throw new Error(`Zip entry "${entry.fileName}" is a symbolic link, which is not permitted`);
          }
          if (!isDirectory) {
            validateEntryCompression(
              entry.fileName,
              entry.compressedSize,
              entry.uncompressedSize,
              maxFileBytes,
              maxCompressionRatio,
            );
          }
        } catch (validationErr) {
          fail(validationErr instanceof Error ? validationErr : new Error(String(validationErr)), zipfile);
          return;
        }

        const readData = async (): Promise<Buffer> => {
          if (isDirectory) {
            return Buffer.alloc(0);
          }
          const data = await readYauzlEntryStream(zipfile, entry, maxFileBytes, maxCompressionRatio);
          totalBytes += data.length;
          if (totalBytes > maxTotalBytes) {
            throw new Error(`Zip archive exceeds maximum total uncompressed size (${maxTotalBytes} bytes)`);
          }
          return data;
        };

        void onEntry(entryName, isDirectory, entry, readData)
          .then(() => {
            if (!settled) {
              zipfile.readEntry();
            }
          })
          .catch((entryErr) => {
            fail(entryErr instanceof Error ? entryErr : new Error(String(entryErr)), zipfile);
          });
      });

      zipfile.on("end", () => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // Ignore close errors after reading all entries
        }
        resolve(finalize());
      });

      zipfile.on("error", (zipErr) => fail(zipErr, zipfile));
    });
  });
}

/**
 * Reads all entries from an in-memory `.zip` buffer with Zip-Slip and zip-bomb checks.
 */
export function readZipBufferEntries(buf: Buffer, options?: ReadZipOptions): Promise<ZipEntryBuffer[]> {
  const results: ZipEntryBuffer[] = [];
  return iterateYauzlArchive(
    (cb) => yauzl.fromBuffer(buf, { lazyEntries: true, autoClose: false }, cb),
    options,
    async (entryName, isDirectory, _entry, readData) => {
      const data = isDirectory ? Buffer.alloc(0) : await readData();
      results.push({ entryName, data, isDirectory });
    },
    () => results,
  );
}

/**
 * Streams entries from an on-disk `.zip` file into a `Map<entryName, Buffer>`,
 * skipping directories and entries rejected by the optional `filter`.
 */
export function readZipFileEntries(
  filePath: string,
  filter?: (fileName: string) => boolean,
  options?: ReadZipOptions,
): Promise<Map<string, Buffer>> {
  const results = new Map<string, Buffer>();
  return iterateYauzlArchive(
    (cb) => yauzl.open(filePath, { lazyEntries: true, autoClose: false }, cb),
    options,
    async (entryName, isDirectory, _entry, readData) => {
      if (isDirectory || !entryName) return;
      if (filter && !filter(entryName)) return;
      const data = await readData();
      results.set(entryName, data);
    },
    () => results,
  );
}

function collectYazlZipBuffer(build: (zipfile: yazl.ZipFile) => Promise<void> | void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zipfile = new yazl.ZipFile();
    const chunks: Buffer[] = [];
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    zipfile.on("error", fail);
    zipfile.outputStream.on("error", fail);
    zipfile.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk));
    zipfile.outputStream.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    Promise.resolve()
      .then(() => build(zipfile))
      .then(() => {
        if (!settled) {
          zipfile.end();
        }
      })
      .catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}

/**
 * Builds an in-memory `.zip` buffer from named entry buffers using `yazl`.
 */
export function createZipBuffer(entries: ReadonlyArray<ZipInputEntry>): Promise<Buffer> {
  return collectYazlZipBuffer((zipfile) => {
    for (const entry of entries) {
      const cleanName = normalizeZipEntryPath(entry.name);
      if (!cleanName || cleanName.endsWith("/")) {
        throw new Error(`Invalid zip file entry name "${entry.name}"`);
      }
      zipfile.addBuffer(entry.data, cleanName);
    }
  });
}

async function addDirectoryEntriesToYazl(
  zipfile: yazl.ZipFile,
  currentDir: string,
  prefix: string,
  filter?: (relativePath: string) => boolean,
): Promise<void> {
  const dirEntries = await fs.promises.readdir(currentDir, { withFileTypes: true });
  dirEntries.sort((a, b) => a.name.localeCompare(b.name));

  for (const dirent of dirEntries) {
    if (dirent.isSymbolicLink()) continue;
    const relPath = prefix ? `${prefix}/${dirent.name}` : dirent.name;
    if (filter && !filter(relPath)) continue;

    const fullPath = path.join(currentDir, dirent.name);
    if (dirent.isDirectory()) {
      await addDirectoryEntriesToYazl(zipfile, fullPath, relPath, filter);
    } else if (dirent.isFile()) {
      zipfile.addFile(fullPath, relPath);
    }
  }
}

/**
 * Recursively packages a local directory into an in-memory `.zip` buffer using `yazl`.
 */
export function createZipBufferFromDir(dirPath: string, filter?: (relativePath: string) => boolean): Promise<Buffer> {
  return collectYazlZipBuffer((zipfile) => addDirectoryEntriesToYazl(zipfile, dirPath, "", filter));
}
