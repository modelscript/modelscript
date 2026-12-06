// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Bidirectional IFCZIP (`.ifczip`) archive compiler for `@modelscript/ifc`.
 *
 * Packages ISO 10303-21 IFC STEP-21 Physical File (`SPF`) text into standard
 * deflate-compressed PKZIP archives (`.ifczip`) and extracts `.ifc` / `.ifcspf`
 * payloads from both DEFLATE (method 8) and STORE (method 0) ZIP archives with
 * IEEE 802.3 CRC-32 verification.
 */

import { deflateRawSync, inflateRawSync } from "node:zlib";

/** Result returned by {@link importIfcZipToSpf}. */
export interface IfcZipImportResult {
  /** Normalized entry file name inside the `.ifczip` archive. */
  fileName: string;
  /** Decompressed UTF-8 IFC STEP-21 SPF text. */
  spfText: string;
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const ZIP_VERSION_NEEDED = 20;
const ZIP_VERSION_MADE_BY = 20;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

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
function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Sanitizes a file name to a safe forward-slash basename for ZIP storage. */
function sanitizeZipFileName(fileName: string): string {
  const normalized = fileName.replace(/\0/g, "").replace(/\\/g, "/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0 && segment !== "." && segment !== "..");
  const base = segments.pop();
  return base && base.length > 0 ? base : "model.ifc";
}

/**
 * Exports an IFC STEP-21 (`SPF`) string into a standard deflate-compressed
 * `.ifczip` PKZIP archive (`Uint8Array`).
 *
 * Writes a `PK\x03\x04` local file header, raw RFC 1951 DEFLATE payload via
 * `node:zlib` (`deflateRawSync`), IEEE 802.3 CRC-32 checksum, `PK\x01\x02`
 * central directory header, and `PK\x05\x06` end-of-central-directory record.
 *
 * @param spfText - IFC STEP-21 SPF document text to archive.
 * @param fileName - Entry file name inside the archive (defaults to `"model.ifc"`).
 * @returns Binary `.ifczip` archive bytes.
 */
export function exportIfcToZip(spfText: string, fileName = "model.ifc"): Uint8Array {
  const safeName = sanitizeZipFileName(fileName);
  const encoder = new TextEncoder();
  const nameBytes = encoder.encode(safeName);
  const uncompressed = encoder.encode(spfText);
  const deflated = deflateRawSync(uncompressed);
  const compressed = new Uint8Array(deflated.buffer, deflated.byteOffset, deflated.byteLength);
  const crc = computeCrc32(uncompressed);

  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (12 << 5) | 6;

  // Local File Header (30 + nameBytes.length)
  const localHeader = new Uint8Array(30 + nameBytes.length);
  const localView = new DataView(localHeader.buffer);
  localView.setUint32(0, LOCAL_FILE_HEADER_SIG, true);
  localView.setUint16(4, ZIP_VERSION_NEEDED, true);
  localView.setUint16(6, ZIP_FLAG_UTF8, true);
  localView.setUint16(8, ZIP_METHOD_DEFLATE, true);
  localView.setUint16(10, dosTime, true);
  localView.setUint16(12, dosDate, true);
  localView.setUint32(14, crc, true);
  localView.setUint32(18, compressed.length, true);
  localView.setUint32(22, uncompressed.length, true);
  localView.setUint16(26, nameBytes.length, true);
  localView.setUint16(28, 0, true);
  localHeader.set(nameBytes, 30);

  const cdOffset = localHeader.length + compressed.length;

  // Central Directory File Header (46 + nameBytes.length)
  const centralHeader = new Uint8Array(46 + nameBytes.length);
  const cdView = new DataView(centralHeader.buffer);
  cdView.setUint32(0, CENTRAL_DIR_HEADER_SIG, true);
  cdView.setUint16(4, ZIP_VERSION_MADE_BY, true);
  cdView.setUint16(6, ZIP_VERSION_NEEDED, true);
  cdView.setUint16(8, ZIP_FLAG_UTF8, true);
  cdView.setUint16(10, ZIP_METHOD_DEFLATE, true);
  cdView.setUint16(12, dosTime, true);
  cdView.setUint16(14, dosDate, true);
  cdView.setUint32(16, crc, true);
  cdView.setUint32(20, compressed.length, true);
  cdView.setUint32(24, uncompressed.length, true);
  cdView.setUint16(28, nameBytes.length, true);
  cdView.setUint16(30, 0, true);
  cdView.setUint16(32, 0, true);
  cdView.setUint16(34, 0, true);
  cdView.setUint16(36, 0, true);
  cdView.setUint32(38, 0, true);
  cdView.setUint32(42, 0, true);
  centralHeader.set(nameBytes, 46);

  // End of Central Directory (22 bytes)
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, EOCD_SIG, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, 1, true);
  eocdView.setUint16(10, 1, true);
  eocdView.setUint32(12, centralHeader.length, true);
  eocdView.setUint32(16, cdOffset, true);
  eocdView.setUint16(20, 0, true);

  const archive = new Uint8Array(cdOffset + centralHeader.length + eocd.length);
  archive.set(localHeader, 0);
  archive.set(compressed, localHeader.length);
  archive.set(centralHeader, cdOffset);
  archive.set(eocd, cdOffset + centralHeader.length);
  return archive;
}

interface ParsedZipEntry {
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
    throw new Error("Invalid IFCZIP archive: central directory extends past end-of-central-directory record.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: ParsedZipEntry[] = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error("Invalid IFCZIP archive: truncated central directory entry.");
    }
    const sig = view.getUint32(cursor, true);
    if (sig !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error(`Invalid IFCZIP archive: unexpected central directory signature 0x${sig.toString(16)}.`);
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
      throw new Error("Invalid IFCZIP archive: central directory entry exceeds directory bounds.");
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
      throw new Error("Invalid IFCZIP archive: local header uses data descriptor without central directory.");
    }

    const dataStart = cursor + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBytes.byteLength) {
      throw new Error("Invalid IFCZIP archive: local file entry exceeds archive bounds.");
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

function selectIfcEntry(entries: readonly ParsedZipEntry[]): ParsedZipEntry {
  const fileEntries = entries.filter((e) => !e.fileName.endsWith("/") && e.fileName.length > 0);
  if (fileEntries.length === 0) {
    throw new Error("Invalid IFCZIP archive: no file entries found in archive.");
  }

  const nonMetadata = fileEntries.filter(
    (e) => !e.fileName.startsWith("__MACOSX/") && !e.fileName.split("/").pop()?.startsWith("._"),
  );
  const candidates = nonMetadata.length > 0 ? nonMetadata : fileEntries;

  const ifcEntry = candidates.find((e) => /\.(ifc|ifcspf)$/i.test(e.fileName));
  return ifcEntry ?? candidates[0]!;
}

/**
 * Extracts and decompresses an IFC STEP-21 (`SPF`) model from a `.ifczip`
 * archive (`Uint8Array`).
 *
 * Locates the PKZIP end-of-central-directory and central directory (with
 * fallback to local file headers), prefers `.ifc` / `.ifcspf` entries (or the
 * first non-directory entry), supports DEFLATE (`8`) via `node:zlib`
 * (`inflateRawSync`) and STORE (`0`), verifies IEEE 802.3 CRC-32 when present,
 * and validates non-empty SPF content.
 *
 * @param zipBytes - Binary `.ifczip` archive bytes.
 * @returns The extracted entry `fileName` and UTF-8 `spfText`.
 */
export function importIfcZipToSpf(zipBytes: Uint8Array): IfcZipImportResult {
  if (!(zipBytes instanceof Uint8Array) || zipBytes.byteLength < 22) {
    throw new Error("Invalid IFCZIP archive: input buffer is empty or shorter than minimum ZIP size.");
  }

  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const eocdOffset = locateEocdOffset(zipBytes, view);

  let entries: ParsedZipEntry[];
  if (eocdOffset >= 0) {
    entries = parseCentralDirectoryEntries(zipBytes, view, eocdOffset);
  } else if (view.getUint32(0, true) === LOCAL_FILE_HEADER_SIG) {
    entries = parseLocalHeaderEntries(zipBytes, view);
  } else {
    throw new Error("Invalid IFCZIP archive: missing ZIP central directory and local file header signatures.");
  }

  const entry = selectIfcEntry(entries);

  if (entry.localHeaderOffset + 30 > zipBytes.byteLength) {
    throw new Error(`Invalid IFCZIP archive: local header offset out of bounds for '${entry.fileName}'.`);
  }
  const localSig = view.getUint32(entry.localHeaderOffset, true);
  if (localSig !== LOCAL_FILE_HEADER_SIG) {
    throw new Error(
      `Invalid IFCZIP archive: invalid local file header signature for '${entry.fileName}' (0x${localSig.toString(16)}).`,
    );
  }

  const localNameLen = view.getUint16(entry.localHeaderOffset + 26, true);
  const localExtraLen = view.getUint16(entry.localHeaderOffset + 28, true);
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > zipBytes.byteLength) {
    throw new Error(`Invalid IFCZIP archive: compressed payload truncated for '${entry.fileName}'.`);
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
      throw new Error(`Invalid IFCZIP archive: failed to decompress DEFLATE entry '${entry.fileName}': ${reason}`, {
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
        `Invalid IFCZIP archive: CRC-32 checksum mismatch for '${entry.fileName}' (expected 0x${entry.crc.toString(16)}, got 0x${actualCrc.toString(16)}).`,
      );
    }
  }

  if (entry.uncompressedSize > 0 && rawBytes.length !== entry.uncompressedSize) {
    throw new Error(
      `Invalid IFCZIP archive: uncompressed size mismatch for '${entry.fileName}' (expected ${entry.uncompressedSize}, got ${rawBytes.length}).`,
    );
  }

  let spfText: string;
  try {
    spfText = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid IFCZIP archive: entry '${entry.fileName}' is not valid UTF-8 text: ${reason}`, {
      cause: err,
    });
  }

  const trimmed = spfText.trim();
  if (trimmed.length === 0) {
    throw new Error(`Invalid IFCZIP archive: entry '${entry.fileName}' contains no SPF content.`);
  }
  if (!trimmed.includes("ISO-10303-21") && !/#\d+\s*=/.test(trimmed)) {
    throw new Error(
      `Invalid IFCZIP archive: entry '${entry.fileName}' does not contain valid IFC STEP-21 SPF content.`,
    );
  }

  return {
    fileName: entry.fileName,
    spfText,
  };
}
