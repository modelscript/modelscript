// SPDX-License-Identifier: AGPL-3.0-or-later

import { strToU8, unzipSync, zipSync } from "fflate";
import { escapeXml, extractXmlElements } from "./xml-utils.js";

/**
 * Official COMBINE Archive format URIs (`identifiers.org/combine.specifications`).
 */
export const COMBINE_FORMATS = {
  SBML: "https://identifiers.org/combine.specifications/sbml",
  CELLML: "https://identifiers.org/combine.specifications/cellml",
  SED_ML: "https://identifiers.org/combine.specifications/sed-ml",
  SBOL: "https://identifiers.org/combine.specifications/sbol",
  PETAB: "https://identifiers.org/combine.specifications/petab",
  OMEX: "https://identifiers.org/combine.specifications/omex",
  OMEX_MANIFEST: "https://identifiers.org/combine.specifications/omex-manifest",
} as const;

export type CombineFormatUri = (typeof COMBINE_FORMATS)[keyof typeof COMBINE_FORMATS] | (string & {});

export interface OmexManifestEntry {
  location: string;
  format: string;
  master?: boolean | undefined;
}

export interface OmexBundleEntry extends OmexManifestEntry {
  content?: Uint8Array | string | undefined;
}

export interface OmexBundle {
  manifest: OmexManifestEntry[];
  manifestXml: string;
  files: Record<string, Uint8Array | string>;
}

export interface OmexValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  location?: string | undefined;
}

export interface OmexValidationResult {
  valid: boolean;
  issues: OmexValidationIssue[];
}

const KNOWN_COMBINE_SPEC_PREFIX_RE = /^https?:\/\/identifiers\.org\/combine\.specifications\/[a-z0-9._-]+/i;
const COMPACT_COMBINE_SPEC_RE = /^identifiers\.org\/combine\.specifications:[a-z0-9._-]+/i;
const PURL_MEDIATYPE_RE = /^https?:\/\/purl\.org\/NET\/mediatypes\/[a-z0-9.+-]+\/[a-z0-9.+-]+/i;

export function isValidCombineFormatUri(format: string): boolean {
  const trimmed = format.trim();
  if (!trimmed) return false;
  return (
    KNOWN_COMBINE_SPEC_PREFIX_RE.test(trimmed) ||
    COMPACT_COMBINE_SPEC_RE.test(trimmed) ||
    PURL_MEDIATYPE_RE.test(trimmed)
  );
}

function normalizeArchiveLocation(location: string): string {
  return location.trim().replace(/^\.\//, "").replace(/^\/+/, "");
}

function isEmptyContent(data: Uint8Array | string | undefined): boolean {
  if (data === undefined) return true;
  if (typeof data === "string") return data.trim().length === 0;
  return data.byteLength === 0;
}

/**
 * Serialize COMBINE Archive `manifest.xml` from manifest entries.
 */
export function generateOmexManifestXml(entries: readonly OmexManifestEntry[]): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<omexManifest xmlns="http://identifiers.org/combine.specifications/omex-manifest">',
  ];

  for (const entry of entries) {
    const attrs: string[] = [`location="${escapeXml(entry.location)}"`, `format="${escapeXml(entry.format)}"`];
    if (entry.master !== undefined) {
      attrs.push(`master="${entry.master ? "true" : "false"}"`);
    }
    lines.push(`  <content ${attrs.join(" ")}/>`);
  }

  lines.push("</omexManifest>");
  return lines.join("\n");
}

/**
 * Parse COMBINE Archive `manifest.xml` into structured `OmexManifestEntry` records.
 */
export function parseOmexManifestXml(xml: string): OmexManifestEntry[] {
  const contentEls = extractXmlElements(xml, "content");
  const entries: OmexManifestEntry[] = [];

  for (const el of contentEls) {
    const location = el.attrs["location"] ?? "";
    const format = el.attrs["format"] ?? "";
    const masterAttr = el.attrs["master"];

    const entry: OmexManifestEntry = { location, format };
    if (masterAttr !== undefined) {
      const normalized = masterAttr.trim().toLowerCase();
      if (normalized === "true" || normalized === "1") {
        entry.master = true;
      } else if (normalized === "false" || normalized === "0") {
        entry.master = false;
      }
    }
    entries.push(entry);
  }

  return entries;
}

/**
 * Create an in-memory COMBINE `.omex` bundle descriptor from entries.
 */
export function createOmexBundle(entries: readonly OmexBundleEntry[]): OmexBundle {
  const manifest: OmexManifestEntry[] = entries.map((entry) => {
    const item: OmexManifestEntry = {
      location: entry.location,
      format: entry.format,
    };
    if (entry.master !== undefined) {
      item.master = entry.master;
    }
    return item;
  });

  const manifestXml = generateOmexManifestXml(manifest);
  const files: Record<string, Uint8Array | string> = {
    "manifest.xml": manifestXml,
  };

  for (const entry of entries) {
    if (entry.content !== undefined) {
      const norm = normalizeArchiveLocation(entry.location);
      if (norm && norm !== ".") {
        files[norm] = entry.content;
      }
    }
  }

  return {
    manifest,
    manifestXml,
    files,
  };
}

/**
 * Validate an in-memory COMBINE `.omex` bundle descriptor.
 * Checks manifest presence, valid format URIs, and non-empty master entry.
 */
export function validateOmexBundle(bundle: OmexBundle): OmexValidationResult {
  const issues: OmexValidationIssue[] = [];

  const hasManifestFile =
    !isEmptyContent(bundle.files["manifest.xml"]) || !isEmptyContent(bundle.files["./manifest.xml"]);
  const hasManifestXml = bundle.manifestXml.trim().length > 0 && /<omexManifest\b/i.test(bundle.manifestXml);

  if (!hasManifestFile || !hasManifestXml) {
    issues.push({
      severity: "error",
      code: "OMEX_MISSING_MANIFEST",
      message: "COMBINE archive must include a valid non-empty manifest.xml.",
      location: "manifest.xml",
    });
  }

  if (bundle.manifest.length === 0) {
    issues.push({
      severity: "error",
      code: "OMEX_EMPTY_MANIFEST",
      message: "COMBINE manifest contains no <content> entries.",
      location: "manifest.xml",
    });
  }

  const seenLocations = new Set<string>();
  const nonManifestFileKeys = Object.keys(bundle.files).filter((k) => normalizeArchiveLocation(k) !== "manifest.xml");
  const hasPayloadFiles = nonManifestFileKeys.length > 0;
  let masterCount = 0;

  for (const entry of bundle.manifest) {
    const loc = entry.location.trim();
    if (!loc) {
      issues.push({
        severity: "error",
        code: "OMEX_EMPTY_LOCATION",
        message: "Manifest entry is missing a location attribute.",
      });
    } else {
      const norm = normalizeArchiveLocation(loc);
      if (seenLocations.has(norm)) {
        issues.push({
          severity: "error",
          code: "OMEX_DUPLICATE_LOCATION",
          message: `Duplicate manifest location '${entry.location}'.`,
          location: entry.location,
        });
      }
      seenLocations.add(norm);
    }

    if (!isValidCombineFormatUri(entry.format)) {
      issues.push({
        severity: "error",
        code: "OMEX_INVALID_FORMAT_URI",
        message: `Invalid COMBINE format URI '${entry.format}' for location '${entry.location}'.`,
        location: entry.location,
      });
    }

    if (entry.master === true) {
      masterCount++;
      const norm = normalizeArchiveLocation(loc);
      const fileContent = bundle.files[norm] ?? bundle.files[loc];
      if (fileContent !== undefined && isEmptyContent(fileContent)) {
        issues.push({
          severity: "error",
          code: "OMEX_EMPTY_MASTER_CONTENT",
          message: `Master entry '${entry.location}' has empty content.`,
          location: entry.location,
        });
      } else if (hasPayloadFiles && norm !== "." && fileContent === undefined) {
        issues.push({
          severity: "error",
          code: "OMEX_MISSING_MASTER_FILE",
          message: `Master entry '${entry.location}' is missing from archive files.`,
          location: entry.location,
        });
      }
    }
  }

  if (masterCount === 0) {
    issues.push({
      severity: "error",
      code: "OMEX_NO_MASTER_ENTRY",
      message: 'COMBINE manifest must designate at least one non-empty master entry (master="true").',
    });
  }

  return {
    valid: issues.every((i) => i.severity !== "error"),
    issues,
  };
}

/**
 * Pack an `OmexBundle` into compressed `.omex` ZIP bytes.
 */
export function packOmexArchive(bundle: OmexBundle): Uint8Array {
  const zipEntries: Record<string, Uint8Array> = {};
  for (const [path, data] of Object.entries(bundle.files)) {
    const clean = normalizeArchiveLocation(path);
    zipEntries[clean] = typeof data === "string" ? strToU8(data) : data;
  }
  if (!zipEntries["manifest.xml"]) {
    zipEntries["manifest.xml"] = strToU8(bundle.manifestXml);
  }
  return zipSync(zipEntries, { level: 6 });
}

/**
 * Unpack `.omex` ZIP bytes into an `OmexBundle`.
 */
export function unpackOmexArchive(omexBytes: Uint8Array): OmexBundle {
  const unzipped = unzipSync(omexBytes);
  const decoder = new TextDecoder();
  const files: Record<string, Uint8Array | string> = {};
  let manifestXml = "";

  for (const [path, bytes] of Object.entries(unzipped)) {
    const clean = normalizeArchiveLocation(path);
    files[clean] = bytes;
    if (clean === "manifest.xml") {
      manifestXml = decoder.decode(bytes);
    }
  }

  const manifest = manifestXml ? parseOmexManifestXml(manifestXml) : [];
  return { manifest, manifestXml, files };
}
