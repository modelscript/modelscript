// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintLpfSource } from "./lints.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export enum LspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Object = 19,
  Key = 20,
  Struct = 23,
  Event = 24,
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: string;
  rule: string;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

export interface LspCompletionItem {
  label: string;
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

interface LpfFeatureRecord {
  "@id"?: unknown;
  type?: unknown;
  properties?: { title?: unknown; ccodes?: unknown } | undefined;
  geometry?: { type?: unknown; coordinates?: unknown } | undefined;
  when?: { timespans?: Array<{ start?: unknown; end?: unknown }> | undefined } | undefined;
}

interface LpfCollectionRecord {
  type?: unknown;
  features?: unknown;
}

function offsetToPosition(source: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let line = 0;
  let lastLineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lastLineStart = i + 1;
    }
  }
  return { line, character: clamped - lastLineStart };
}

function positionToOffset(source: string, posOrOffset: LspPosition | number): number {
  if (typeof posOrOffset === "number") {
    return Math.max(0, Math.min(posOrOffset, source.length));
  }
  const lines = source.split("\n");
  let offset = 0;
  const targetLine = Math.max(0, Math.min(posOrOffset.line, lines.length - 1));
  for (let i = 0; i < targetLine; i++) {
    offset += (lines[i]?.length ?? 0) + 1;
  }
  const lineText = lines[targetLine] ?? "";
  return offset + Math.max(0, Math.min(posOrOffset.character, lineText.length));
}

function findSubstringRange(source: string, needle: string, fromOffset = 0): LspRange | null {
  const idx = source.indexOf(needle, fromOffset);
  if (idx < 0) return null;
  return {
    start: offsetToPosition(source, idx),
    end: offsetToPosition(source, idx + needle.length),
  };
}

/**
 * Validates a Linked Places Format document and returns LSP diagnostics.
 */
export function validateLpf(source: string): LspDiagnostic[] {
  return lintLpfSource(source).map((d) => ({
    range: {
      start: offsetToPosition(source, d.startOffset),
      end: offsetToPosition(source, d.endOffset),
    },
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "lpf",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols (FeatureCollection -> Features).
 */
export function getLpfDocumentSymbols(source: string): LspDocumentSymbol[] {
  let parsed: LpfCollectionRecord | null = null;
  try {
    parsed = JSON.parse(source) as LpfCollectionRecord;
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];

  const fullRange: LspRange = {
    start: { line: 0, character: 0 },
    end: offsetToPosition(source, source.length),
  };

  const featuresArr = Array.isArray(parsed.features) ? (parsed.features as LpfFeatureRecord[]) : [];
  const children: LspDocumentSymbol[] = [];
  let searchOffset = 0;

  for (let i = 0; i < featuresArr.length; i++) {
    const feat = featuresArr[i];
    if (!feat || typeof feat !== "object") continue;
    const title = typeof feat.properties?.title === "string" ? feat.properties.title : `Feature[${i}]`;
    const id = typeof feat["@id"] === "string" ? feat["@id"] : "";
    const geomType = typeof feat.geometry?.type === "string" ? feat.geometry.type : "No geometry";
    const range = (id ? findSubstringRange(source, JSON.stringify(id), searchOffset) : null) ??
      (title ? findSubstringRange(source, JSON.stringify(title), searchOffset) : null) ?? {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 0 },
      };
    searchOffset = Math.max(searchOffset, positionToOffset(source, range.end));

    children.push({
      name: title,
      detail: id ? `${geomType} · ${id}` : geomType,
      kind: LspSymbolKind.Object,
      range,
      selectionRange: range,
    });
  }

  return [
    {
      name: typeof parsed.type === "string" ? parsed.type : "LPF Document",
      detail: `${children.length} feature(s)`,
      kind: LspSymbolKind.Module,
      range: fullRange,
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      children,
    },
  ];
}

const LPF_KEY_DOCS: Record<string, string> = {
  "@context": "JSON-LD context URI for Linked Places Format (e.g. `linkedplaces-context-v1.1.jsonld`).",
  "@id": "Persistent URI or identifier for this historical place Feature.",
  type: "GeoJSON / GeoJSON-T object type (`FeatureCollection`, `Feature`, `Point`, etc.).",
  features: "Array of GeoJSON-T Feature objects representing attested places.",
  properties: "Feature metadata including required `title`, country codes `ccodes`, and feature classes.",
  title: "Canonical modern or scholarly title for the place.",
  geometry:
    "GeoJSON geometry (`Point`, `Polygon`, `LineString`, or `GeometryCollection`) with WGS-84 `[lon, lat]` coordinates.",
  coordinates: "WGS-84 coordinate array `[longitude, latitude]` (`lon` in [-180, 180], `lat` in [-90, 90]).",
  when: "GeoJSON-T temporal attestation object containing `timespans` and optional `periods`.",
  timespans: "Array of `{ start, end }` temporal bounds using ISO dates or `{ in, earliest, latest }`.",
  names: "Toponym attestations with optional language codes and `when` timespans.",
  relations: "Linked Pasts semantic relations (`part_of`, `succeeds`, etc.) to other place URIs.",
};

/**
 * Returns Markdown hover information for an LPF key or feature value at the cursor position.
 */
export function getLpfHover(source: string, position: LspPosition | number): LspHover | null {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const lines = source.split(/\r?\n/);
  const lineText = lines[pos.line];
  if (lineText === undefined) return null;

  // Check if cursor is inside a quoted JSON string
  let qStart = pos.character;
  while (qStart > 0 && lineText[qStart] !== '"') qStart--;
  let qEnd = pos.character;
  while (qEnd < lineText.length && lineText[qEnd] !== '"') qEnd++;

  if (lineText[qStart] === '"' && lineText[qEnd] === '"' && qEnd > qStart) {
    const token = lineText.slice(qStart + 1, qEnd);
    const range: LspRange = {
      start: { line: pos.line, character: qStart },
      end: { line: pos.line, character: qEnd + 1 },
    };

    const doc = LPF_KEY_DOCS[token];
    if (doc) {
      return {
        contents: { kind: "markdown", value: `**LPF Field** \`"${token}"\`\n\n${doc}` },
        range,
      };
    }

    try {
      const parsed = JSON.parse(source) as LpfCollectionRecord;
      const features = Array.isArray(parsed.features) ? (parsed.features as LpfFeatureRecord[]) : [];
      const matching = features.find((f) => f["@id"] === token || f.properties?.title === token);
      if (matching) {
        const title = typeof matching.properties?.title === "string" ? matching.properties.title : "(untitled)";
        const id = typeof matching["@id"] === "string" ? matching["@id"] : "(no @id)";
        const geom = typeof matching.geometry?.type === "string" ? matching.geometry.type : "none";
        return {
          contents: {
            kind: "markdown",
            value: `**LPF Place Feature**: **${title}**\n\n- \`@id\`: \`${id}\`\n- Geometry: \`${geom}\``,
          },
          range,
        };
      }
    } catch {
      // Ignore parse failure during hover
    }
  }

  return null;
}

const LPF_COMPLETIONS: LspCompletionItem[] = [
  {
    label: '"type": "FeatureCollection"',
    kind: 14,
    detail: "GeoJSON-T collection root",
    documentation: "Required root type for an LPF document.",
  },
  {
    label: '"@context"',
    kind: 7,
    detail: "Linked Places JSON-LD context",
    documentation: "Standard Linked Places Format v1.1 context URL.",
  },
  {
    label: '"@id"',
    kind: 7,
    detail: "Place URI identifier",
    documentation: "Required persistent identifier on each LPF Feature.",
  },
  {
    label: '"properties"',
    kind: 7,
    detail: "Feature properties object",
    documentation: "Contains required `title` and optional `ccodes`.",
  },
  { label: '"title"', kind: 7, detail: "Canonical place title", documentation: "Required `properties.title` string." },
  {
    label: '"when"',
    kind: 7,
    detail: "GeoJSON-T temporal scope",
    documentation: "Temporal attestation block with `timespans`.",
  },
  {
    label: '"timespans"',
    kind: 7,
    detail: "Temporal intervals array",
    documentation: "Array of `{ start, end }` temporal bounds.",
  },
  {
    label: '"geometry"',
    kind: 7,
    detail: "GeoJSON geometry",
    documentation: "Spatial geometry with WGS-84 coordinates.",
  },
  { label: '"Point"', kind: 13, detail: "GeoJSON Point", documentation: "Single `[lon, lat]` coordinate." },
  { label: '"Polygon"', kind: 13, detail: "GeoJSON Polygon", documentation: "Closed linear ring coordinate arrays." },
  {
    label: '"GeometryCollection"',
    kind: 13,
    detail: "GeoJSON GeometryCollection",
    documentation: "Multiple geometries with optional per-geometry `when`.",
  },
  {
    label: '"names"',
    kind: 7,
    detail: "Historical toponyms",
    documentation: "Attested place names with optional `when` timespans.",
  },
  {
    label: '"relations"',
    kind: 7,
    detail: "Semantic place relations",
    documentation: "Links to related places (e.g. `part_of`).",
  },
];

/**
 * Returns Linked Places Format / GeoJSON-T completion items at the cursor position.
 */
export function getLpfCompletions(source: string, position: LspPosition | number): LspCompletionItem[] {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const lines = source.split(/\r?\n/);
  const lineText = lines[pos.line] ?? "";
  const before = lineText.slice(0, pos.character);
  const match = /("?[A-Za-z@_-]*)$/.exec(before);
  const prefix = (match?.[1] ?? "").replace(/^"/, "").toLowerCase();

  if (!prefix) return LPF_COMPLETIONS;
  return LPF_COMPLETIONS.filter((item) => item.label.replace(/^"/, "").toLowerCase().startsWith(prefix));
}
