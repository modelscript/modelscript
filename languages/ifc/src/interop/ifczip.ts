// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Bidirectional IFCZIP (`.ifczip`) archive compiler for `@modelscript/ifc`.
 *
 * Packages ISO 10303-21 IFC STEP-21 Physical File (`SPF`) text into standard
 * deflate-compressed PKZIP archives (`.ifczip`) and extracts `.ifc` / `.ifcspf`
 * payloads from both DEFLATE (method 8) and STORE (method 0) ZIP archives with
 * IEEE 802.3 CRC-32 verification.
 */

import { buildZipArchive, extractZipEntryBytes, listZipEntries, type ParsedZipEntry } from "./zip-utils.js";

/** Result returned by {@link importIfcZipToSpf}. */
export interface IfcZipImportResult {
  /** Normalized entry file name inside the `.ifczip` archive. */
  fileName: string;
  /** Decompressed UTF-8 IFC STEP-21 SPF text. */
  spfText: string;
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
 */
export function exportIfcToZip(spfText: string, fileName = "model.ifc"): Uint8Array {
  const safeName = sanitizeZipFileName(fileName);
  const encoder = new TextEncoder();
  const files = new Map<string, Uint8Array>([[safeName, encoder.encode(spfText)]]);
  return buildZipArchive(files, "deflate");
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
  const { view, entries } = listZipEntries(zipBytes);
  const entry = selectIfcEntry(entries);
  const rawBytes = extractZipEntryBytes(zipBytes, view, entry);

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
