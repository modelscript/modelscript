// SPDX-License-Identifier: AGPL-3.0-or-later

import { deflateRawSync, inflateRawSync } from "node:zlib";

export const LOCAL_FILE_HEADER_SIG = 0x04034b50;
export const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
export const EOCD_SIG = 0x06054b50;

export const ZIP_VERSION_NEEDED = 20;
export const ZIP_VERSION_MADE_BY = 20;
export const ZIP_FLAG_UTF8 = 0x0800;
export const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
export const ZIP_METHOD_STORE = 0;
export const ZIP_METHOD_DEFLATE = 8;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Computes the IEEE 802.3 CRC-32 checksum for a byte buffer. */
export function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Packages a `Map<string, Uint8Array>` into a standard PKZIP archive using
 * `DEFLATE` (method 8, RFC 1951 via `node:zlib`) or `STORE` (method 0),
 * with IEEE 802.3 CRC-32 checksums.
 */
export function buildZipArchive(
  files: ReadonlyMap<string, Uint8Array>,
  compression: "deflate" | "store" = "deflate",
): Uint8Array {
  const encoder = new TextEncoder();
  const sortedNames = Array.from(files.keys()).sort();
  const method = compression === "deflate" ? ZIP_METHOD_DEFLATE : ZIP_METHOD_STORE;

  interface CentralEntry {
    nameBytes: Uint8Array;
    crc: number;
    compressedSize: number;
    uncompressedSize: number;
    method: number;
    offset: number;
  }

  const localChunks: Uint8Array[] = [];
  const centralEntries: CentralEntry[] = [];
  let offset = 0;

  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (12 << 5) | 6;

  for (const name of sortedNames) {
    const raw = files.get(name)!;
    const nameBytes = encoder.encode(name);
    const crc = computeCrc32(raw);
    const uncompressedSize = raw.length;

    let payload = raw;
    let entryMethod = method;
    if (entryMethod === ZIP_METHOD_DEFLATE) {
      const deflated = deflateRawSync(raw);
      payload = new Uint8Array(deflated.buffer, deflated.byteOffset, deflated.byteLength);
    }
    const compressedSize = payload.length;

    const header = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(header.buffer);
    view.setUint32(0, LOCAL_FILE_HEADER_SIG, true);
    view.setUint16(4, ZIP_VERSION_NEEDED, true);
    view.setUint16(6, ZIP_FLAG_UTF8, true);
    view.setUint16(8, entryMethod, true);
    view.setUint16(10, dosTime, true);
    view.setUint16(12, dosDate, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, compressedSize, true);
    view.setUint32(22, uncompressedSize, true);
    view.setUint16(26, nameBytes.length, true);
    view.setUint16(28, 0, true);
    header.set(nameBytes, 30);

    centralEntries.push({ nameBytes, crc, compressedSize, uncompressedSize, method: entryMethod, offset });
    localChunks.push(header, payload);
    offset += header.length + payload.length;
  }

  const cdStart = offset;
  const centralChunks: Uint8Array[] = [];
  let cdSize = 0;

  for (const entry of centralEntries) {
    const rec = new Uint8Array(46 + entry.nameBytes.length);
    const view = new DataView(rec.buffer);
    view.setUint32(0, CENTRAL_DIR_HEADER_SIG, true);
    view.setUint16(4, ZIP_VERSION_MADE_BY, true);
    view.setUint16(6, ZIP_VERSION_NEEDED, true);
    view.setUint16(8, ZIP_FLAG_UTF8, true);
    view.setUint16(10, entry.method, true);
    view.setUint16(12, dosTime, true);
    view.setUint16(14, dosDate, true);
    view.setUint32(16, entry.crc, true);
    view.setUint32(20, entry.compressedSize, true);
    view.setUint32(24, entry.uncompressedSize, true);
    view.setUint16(28, entry.nameBytes.length, true);
    view.setUint16(30, 0, true);
    view.setUint16(32, 0, true);
    view.setUint16(34, 0, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, 0, true);
    view.setUint32(42, entry.offset, true);
    rec.set(entry.nameBytes, 46);

    centralChunks.push(rec);
    cdSize += rec.length;
  }

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, EOCD_SIG, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, centralEntries.length, true);
  eocdView.setUint16(10, centralEntries.length, true);
  eocdView.setUint32(12, cdSize, true);
  eocdView.setUint32(16, cdStart, true);
  eocdView.setUint16(20, 0, true);

  const archive = new Uint8Array(offset + cdSize + eocd.length);
  let cursor = 0;
  for (const chunk of localChunks) {
    archive.set(chunk, cursor);
    cursor += chunk.length;
  }
  for (const chunk of centralChunks) {
    archive.set(chunk, cursor);
    cursor += chunk.length;
  }
  archive.set(eocd, cursor);
  return archive;
}

export interface ParsedZipEntry {
  fileName: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  fromCentralDirectory: boolean;
}

function locateEocdOffset(zipBytes: Uint8Array, view: DataView): number {
  const minOffset = Math.max(0, zipBytes.byteLength - 22 - 0xffff);
  for (let pos = zipBytes.byteLength - 22; pos >= minOffset; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIG) {
      const commentLength = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLength === zipBytes.byteLength) {
        return pos;
      }
    }
  }
  return -1;
}

function parseCentralDirectoryEntries(zipBytes: Uint8Array, view: DataView, eocdOffset: number): ParsedZipEntry[] {
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Invalid ZIP archive: central directory extends past end-of-central-directory record.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: ParsedZipEntry[] = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error("Invalid ZIP archive: truncated central directory entry.");
    }
    const sig = view.getUint32(cursor, true);
    if (sig !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error(`Invalid ZIP archive: unexpected central directory signature 0x${sig.toString(16)}.`);
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdOffset + cdSize) {
      throw new Error("Invalid ZIP archive: central directory entry exceeds directory bounds.");
    }

    const rawName = decoder.decode(zipBytes.subarray(cursor + 46, cursor + 46 + nameLen));
    entries.push({
      fileName: rawName.replace(/\\/g, "/"),
      flags,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      fromCentralDirectory: true,
    });
    cursor = recordEnd;
  }

  return entries;
}

function parseLocalHeaderEntries(zipBytes: Uint8Array, view: DataView): ParsedZipEntry[] {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: ParsedZipEntry[] = [];
  let cursor = 0;

  while (cursor + 30 <= zipBytes.byteLength) {
    const sig = view.getUint32(cursor, true);
    if (sig !== LOCAL_FILE_HEADER_SIG) {
      break;
    }
    const flags = view.getUint16(cursor + 6, true);
    const method = view.getUint16(cursor + 8, true);
    const crc = view.getUint32(cursor + 14, true);
    const compressedSize = view.getUint32(cursor + 18, true);
    const uncompressedSize = view.getUint32(cursor + 22, true);
    const nameLen = view.getUint16(cursor + 26, true);
    const extraLen = view.getUint16(cursor + 28, true);

    if ((flags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0 && compressedSize === 0) {
      throw new Error("Invalid ZIP archive: local header uses data descriptor without central directory.");
    }

    const dataStart = cursor + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBytes.byteLength) {
      throw new Error("Invalid ZIP archive: local file entry exceeds archive bounds.");
    }

    const rawName = decoder.decode(zipBytes.subarray(cursor + 30, cursor + 30 + nameLen));
    entries.push({
      fileName: rawName.replace(/\\/g, "/"),
      flags,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset: cursor,
      fromCentralDirectory: false,
    });
    cursor = dataEnd;
  }

  return entries;
}

/**
 * Lists and decompresses a single entry from a parsed PKZIP buffer.
 */
export function extractZipEntryBytes(zipBytes: Uint8Array, view: DataView, entry: ParsedZipEntry): Uint8Array {
  if (entry.localHeaderOffset + 30 > zipBytes.byteLength) {
    throw new Error(`Invalid ZIP archive: local header offset out of bounds for '${entry.fileName}'.`);
  }
  const localSig = view.getUint32(entry.localHeaderOffset, true);
  if (localSig !== LOCAL_FILE_HEADER_SIG) {
    throw new Error(
      `Invalid ZIP archive: invalid local file header signature for '${entry.fileName}' (0x${localSig.toString(16)}).`,
    );
  }

  const localNameLen = view.getUint16(entry.localHeaderOffset + 26, true);
  const localExtraLen = view.getUint16(entry.localHeaderOffset + 28, true);
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > zipBytes.byteLength) {
    throw new Error(`Invalid ZIP archive: compressed payload truncated for '${entry.fileName}'.`);
  }

  const compressedPayload = zipBytes.subarray(dataStart, dataEnd);
  let rawBytes: Uint8Array;

  if (entry.method === ZIP_METHOD_STORE) {
    rawBytes = compressedPayload;
  } else if (entry.method === ZIP_METHOD_DEFLATE) {
    try {
      const inflated = inflateRawSync(compressedPayload);
      rawBytes = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid ZIP archive: failed to decompress DEFLATE entry '${entry.fileName}': ${reason}`, {
        cause: err,
      });
    }
  } else {
    throw new Error(`Unsupported ZIP compression method ${entry.method} for entry '${entry.fileName}'.`);
  }

  if (entry.crc !== 0 || entry.fromCentralDirectory) {
    const actualCrc = computeCrc32(rawBytes);
    if (actualCrc !== entry.crc) {
      throw new Error(
        `Invalid ZIP archive: CRC-32 checksum mismatch for '${entry.fileName}' (expected 0x${entry.crc.toString(16)}, got 0x${actualCrc.toString(16)}).`,
      );
    }
  }

  if (entry.uncompressedSize > 0 && rawBytes.length !== entry.uncompressedSize) {
    throw new Error(
      `Invalid ZIP archive: uncompressed size mismatch for '${entry.fileName}' (expected ${entry.uncompressedSize}, got ${rawBytes.length}).`,
    );
  }

  return rawBytes;
}

/**
 * Parses a PKZIP archive (`STORE` or `DEFLATE`) and returns its parsed entry headers.
 */
export function listZipEntries(zipBytes: Uint8Array): { view: DataView; entries: ParsedZipEntry[] } {
  if (!(zipBytes instanceof Uint8Array) || zipBytes.byteLength < 22) {
    throw new Error("Invalid ZIP archive: input buffer is empty or shorter than minimum ZIP size.");
  }

  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const eocdOffset = locateEocdOffset(zipBytes, view);

  let entries: ParsedZipEntry[];
  if (eocdOffset >= 0) {
    entries = parseCentralDirectoryEntries(zipBytes, view, eocdOffset);
  } else if (view.getUint32(0, true) === LOCAL_FILE_HEADER_SIG) {
    entries = parseLocalHeaderEntries(zipBytes, view);
  } else {
    throw new Error("Invalid ZIP archive: missing ZIP central directory and local file header signatures.");
  }

  return { view, entries };
}

/**
 * Extracts all non-directory entries from a PKZIP archive (`STORE` or `DEFLATE`).
 */
export function readZipArchive(zipBytes: Uint8Array): Map<string, Uint8Array> {
  const { view, entries } = listZipEntries(zipBytes);
  const result = new Map<string, Uint8Array>();
  for (const entry of entries) {
    if (entry.fileName.endsWith("/") || entry.fileName.length === 0) continue;
    result.set(entry.fileName, extractZipEntryBytes(zipBytes, view, entry));
  }
  return result;
}
