// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for `@modelscript/gdsii`:
 * - Diagnostics (structural, semantic & geometric DRC)
 * - Document Symbols (library, structures, elements)
 * - Hover documentation (keywords, CMOS layers, structures)
 * - Completions (GDSII record keywords & cleanroom CMOS stdlib presets)
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { cstLineText, groupAllCstTokensByLine, type CstNodeLike } from "@modelscript/runtime";
import { createWasmParserSync } from "../src-gen/bindings.js";
import { DEFAULT_CMOS_LAYER_STACK, lowerGdsiiToGeometry } from "./cad/index.js";
import { getGdsiiSchemasFromLibraries, lookupGdsiiSchema } from "./catalog/library-package-adapter.js";
import {
  extractGdsiiDistributedRC,
  gdsiiToSpiceNetlist,
  runGdsiiClosedLoopAnalysis,
  simulateGdsiiInverterTransient,
  type GdsiiNetActivity,
} from "./dae/index.js";
import { lintGdsii, type GdsiiLintOptions } from "./lints/index.js";
import { parseGdsiiAscii } from "./parser/gdt-parser.js";
import {
  extractGdsiiRfSParameters,
  renderIrDropHeatmapSvg,
  renderLithographySvg,
  renderThermalHeatmapSvg,
  renderWaveguideFieldSvg,
  simulateGdsiiLithography,
  simulateGdsiiWaveguide2d,
  solveGdsiiIrDrop,
  solveGdsiiThermal,
} from "./render/index.js";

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
  Struct = 23,
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnosticRelatedInformation {
  message: string;
  uri?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: string;
  source: string;
  message: string;
  rule?: string | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?: LspDiagnosticRelatedInformation[] | undefined;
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
}

const GDSII_KEYWORD_DOCS: Record<string, string> = {
  HEADER: "**HEADER** `<version>` — GDSII stream format release version (e.g., `600` for v6.0).",
  BGNLIB: "**BGNLIB** — Marks the beginning of a GDSII library stream.",
  LIBNAME: "**LIBNAME** `<name>` — Declares the library identifier.",
  UNITS: "**UNITS** `<dbUnitInUserUnits> <dbUnitInMeters>` — Database unit scaling factors (typically `1e-3 1e-9`).",
  BGNSTR: "**BGNSTR** — Begins a structure (cell) definition.",
  STRNAME: "**STRNAME** `<name>` — Declares the structure (cell) name.",
  BOUNDARY: "**BOUNDARY** — Closed planar polygon element (minimum 4 vertices, first == last).",
  PATH: "**PATH** — Open polyline wire element with `WIDTH` and `PATHTYPE`.",
  SREF: "**SREF** — Single hierarchical structure instance reference (`SNAME`, optional `STRANS`/`MAG`/`ANGLE`, `XY`).",
  AREF: "**AREF** — 2D array structure instance reference (`SNAME`, `COLROW`, 3-point `XY`).",
  TEXT: "**TEXT** — Layer text label annotation (`LAYER`, `TEXTTYPE`, `XY`, `STRING`).",
  LAYER: "**LAYER** `<0..65535>` — GDSII mask layer number.",
  DATATYPE: "**DATATYPE** `<0..65535>` — GDSII layer datatype purpose.",
  WIDTH: "**WIDTH** `<dbUnits>` — Path wire width in database units.",
  XY: "**XY** `<x: y ...>` — Vertex coordinate list in database units.",
  SNAME: "**SNAME** `<cellName>` — Target structure name for `SREF` or `AREF`.",
  STRANS: "**STRANS** `<bitmask>` — Structure reflection/magnification/angle flags (bit 15 = X-reflection).",
  MAG: "**MAG** `<factor>` — Structure magnification scale factor.",
  ANGLE: "**ANGLE** `<degrees>` — Counter-clockwise rotation angle in degrees.",
  COLROW: "**COLROW** `<columns> <rows>` — Array reference dimensions.",
  ENDEL: "**ENDEL** — Terminates the current layout element.",
  ENDSTR: "**ENDSTR** — Terminates the current structure definition.",
  ENDLIB: "**ENDLIB** — Terminates the GDSII library stream.",
};

interface CstLineEntry {
  row: number;
  text: string;
  startCol: number;
  endCol: number;
}

interface GdsiiCstIndex {
  byRow: Map<number, CstLineEntry>;
  lastRow: number;
  lastEndCol: number;
}

function buildGdsiiCstIndex(content: string): GdsiiCstIndex {
  const byRow = new Map<number, CstLineEntry>();
  let rootNode: unknown = null;
  try {
    rootNode =
      getOrLoadLanguageWasmParser("gdsii", import.meta.url, createWasmParserSync).parse(content)?.rootNode ?? null;
  } catch {
    rootNode = null;
  }

  let lastRow = 0;
  let lastEndCol = 0;
  if (rootNode) {
    for (const { row, tokens } of groupAllCstTokensByLine(rootNode as CstNodeLike)) {
      const lineText = cstLineText(content, tokens);
      const first = tokens[0] as (CstNodeLike & { endPosition?: { column: number } }) | undefined;
      const last = tokens[tokens.length - 1] as (CstNodeLike & { endPosition?: { column: number } }) | undefined;
      const startCol = first?.startPosition?.column ?? 0;
      const endCol = last?.endPosition?.column ?? startCol + lineText.length;
      byRow.set(row, { row, text: lineText, startCol, endCol });
      if (row >= lastRow) {
        lastRow = row;
        lastEndCol = endCol;
      }
    }
  } else {
    const rawLines = content.split(/\r?\n/);
    for (let i = 0; i < rawLines.length; i++) {
      const raw = rawLines[i] ?? "";
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const startCol = Math.max(0, raw.search(/\S/));
      const endCol = startCol + trimmed.length;
      byRow.set(i, { row: i, text: trimmed, startCol, endCol });
      lastRow = i;
      lastEndCol = endCol;
    }
  }
  return { byRow, lastRow, lastEndCol };
}

/**
 * Validates a GDSII GDT/ASCII layout document and returns LSP diagnostics.
 */
export function validateGdsii(content: string, options?: GdsiiLintOptions): LspDiagnostic[] {
  const library = parseGdsiiAscii(content);
  const diags = lintGdsii(library, options);
  const cstIndex = buildGdsiiCstIndex(content);
  const rawLines = content.split(/\r?\n/);

  return diags.map((d) => {
    const lineIdx = d.line ? Math.max(0, Math.min(Math.max(0, rawLines.length - 1), d.line - 1)) : 0;
    const entry = cstIndex.byRow.get(lineIdx);
    const rawLine = rawLines[lineIdx] ?? "";
    const firstNonWs = rawLine.search(/\S/);
    const trimmedEnd = rawLine.trimEnd().length;
    const startChar = d.column ? Math.max(0, d.column - 1) : (entry?.startCol ?? (firstNonWs >= 0 ? firstNonWs : 0));
    const offsetSpanEnd =
      d.startOffset !== undefined && d.endOffset !== undefined && d.endOffset > d.startOffset
        ? startChar + (d.endOffset - d.startOffset)
        : trimmedEnd;
    const endChar = Math.max(
      startChar + 1,
      entry?.endCol ?? (trimmedEnd > startChar ? Math.min(trimmedEnd, offsetSpanEnd) : offsetSpanEnd),
    );
    const severity: 1 | 2 | 3 = d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3;

    return {
      range: {
        start: { line: lineIdx, character: startChar },
        end: { line: lineIdx, character: endChar },
      },
      severity,
      code: d.id,
      source: "gdsii",
      message: d.message,
      ...(d.rule !== undefined ? { rule: d.rule } : {}),
      ...(d.tags !== undefined && d.tags.length > 0 ? { tags: d.tags } : {}),
      ...(d.relatedInformation !== undefined && d.relatedInformation.length > 0
        ? { relatedInformation: d.relatedInformation }
        : {}),
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols for a GDSII GDT/ASCII document.
 */
export function getGdsiiDocumentSymbols(content: string): LspDocumentSymbol[] {
  const library = parseGdsiiAscii(content);
  const cstIndex = buildGdsiiCstIndex(content);
  const fullRange: LspRange = {
    start: { line: 0, character: cstIndex.byRow.get(0)?.startCol ?? 0 },
    end: { line: cstIndex.lastRow, character: cstIndex.lastEndCol },
  };

  const structSymbols: LspDocumentSymbol[] = library.structures.map((struct) => {
    const startLine = Math.max(0, (struct.line ?? 1) - 1);
    const sEntry = cstIndex.byRow.get(startLine);
    const range: LspRange = {
      start: { line: startLine, character: sEntry?.startCol ?? 0 },
      end: { line: startLine, character: sEntry?.endCol ?? 0 },
    };

    const children: LspDocumentSymbol[] = struct.elements.map((el, idx) => {
      const elLine = Math.max(0, (el.line ?? struct.line ?? 1) - 1);
      const eEntry = cstIndex.byRow.get(elLine);
      const elRange: LspRange = {
        start: { line: elLine, character: eEntry?.startCol ?? 0 },
        end: { line: elLine, character: eEntry?.endCol ?? 0 },
      };
      let name = `${el.kind.toUpperCase()} #${idx + 1}`;
      let detail: string | undefined;
      if (el.kind === "boundary" || el.kind === "path") {
        detail = `layer ${el.layer}:${el.datatype}`;
      } else if (el.kind === "sref") {
        name = `SREF ${el.sname}`;
        detail = `(${el.xy.x}, ${el.xy.y})`;
      } else if (el.kind === "aref") {
        name = `AREF ${el.sname}`;
        detail = `${el.columns}x${el.rows}`;
      } else if (el.kind === "text") {
        name = `TEXT "${el.string}"`;
        detail = `layer ${el.layer}`;
      }
      return {
        name,
        detail,
        kind: el.kind === "sref" || el.kind === "aref" ? LspSymbolKind.Field : LspSymbolKind.Property,
        range: elRange,
        selectionRange: elRange,
      };
    });

    return {
      name: struct.name,
      detail: `${struct.elements.length} element(s)`,
      kind: LspSymbolKind.Struct,
      range,
      selectionRange: range,
      children,
    };
  });

  const firstEntry = cstIndex.byRow.get(0);
  return [
    {
      name: library.name,
      detail: `GDSII v${library.version} (${library.structures.length} structures)`,
      kind: LspSymbolKind.Package,
      range: fullRange,
      selectionRange: {
        start: { line: 0, character: firstEntry?.startCol ?? 0 },
        end: { line: 0, character: firstEntry?.endCol ?? 0 },
      },
      children: structSymbols,
    },
  ];
}

/**
 * Provides Markdown hover documentation for keywords, layer numbers, structures, or stdlib schemas.
 */
export function getGdsiiHover(content: string, position: LspPosition): LspHover | null {
  const cstIndex = buildGdsiiCstIndex(content);
  const entry = cstIndex.byRow.get(position.line);
  if (!entry) return null;

  const line = entry.text;
  const relChar = position.character - entry.startCol;
  if (relChar < 0 || relChar > line.length) return null;

  // Find token under cursor
  const tokenRegex = /[A-Za-z0-9_]+/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(line)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (relChar >= start && relChar <= end) {
      const token = match[0];
      const upper = token.toUpperCase();
      const range: LspRange = {
        start: { line: position.line, character: entry.startCol + start },
        end: { line: position.line, character: entry.startCol + end },
      };

      // 1. Keyword documentation
      const kwDoc = GDSII_KEYWORD_DOCS[upper];
      if (kwDoc) {
        return { contents: { kind: "markdown", value: kwDoc }, range };
      }

      // 2. Structure in current library
      const lib = parseGdsiiAscii(content);
      const foundStruct = lib.structures.find((s) => s.name === token);
      if (foundStruct) {
        const flat = lowerGdsiiToGeometry(lib, { topStructure: foundStruct.name });
        const areaStr = flat.totalAreaUm2.toFixed(4);
        return {
          contents: {
            kind: "markdown",
            value: `**Structure \`${foundStruct.name}\`**\n\n- Elements: ${foundStruct.elements.length}\n- Flattened Polygons: ${flat.polygons.length}\n- Total Area: ${areaStr} μm²`,
          },
          range,
        };
      }

      // 3. Layer number lookup if on a LAYER line
      if (/^\s*LAYER\b/i.test(line) && /^\d+$/.test(token)) {
        const layerNum = Number.parseInt(token, 10);
        const layerMeta = DEFAULT_CMOS_LAYER_STACK.find((l) => l.layer === layerNum);
        if (layerMeta) {
          return {
            contents: {
              kind: "markdown",
              value: `**Layer ${layerMeta.layer} — ${layerMeta.name}**\n\n- Z: ${layerMeta.zMinUm} μm, Thickness: ${layerMeta.thicknessUm} μm\n- Sheet Resistance: ${layerMeta.sheetResistanceOhmSq} Ω/sq`,
            },
            range,
          };
        }
      }

      // 4. Cleanroom stdlib schema lookup
      const schema = lookupGdsiiSchema(token);
      if (schema) {
        return {
          contents: {
            kind: "markdown",
            value: `**${schema.label}** (\`${schema.namePath}\`)\n\n${schema.description}`,
          },
          range,
        };
      }

      return null;
    }
  }
  return null;
}

/**
 * Provides LSP completion items for GDSII keywords and cleanroom CMOS stdlib presets.
 */
export function getGdsiiCompletions(): LspCompletionItem[] {
  const items: LspCompletionItem[] = Object.entries(GDSII_KEYWORD_DOCS).map(([kw, doc]) => ({
    label: kw,
    kind: 14, // Keyword
    detail: "GDSII record",
    documentation: doc,
  }));

  for (const schema of getGdsiiSchemasFromLibraries()) {
    items.push({
      label: schema.name,
      kind: 7, // Class
      detail: `${schema.category} (${schema.provenance})`,
      documentation: schema.description,
    });
  }

  return items;
}

/**
 * Executes domain analysis and physical simulation actions on a GDSII ASCII document.
 */
export async function executeGdsiiAction(action: string, args: Record<string, unknown>): Promise<unknown> {
  const content = typeof args["content"] === "string" ? args["content"] : "";
  const topStructure = typeof args["topStructure"] === "string" ? args["topStructure"] : undefined;
  const lib = parseGdsiiAscii(content);

  switch (action) {
    case "extract_netlist": {
      const rc = extractGdsiiDistributedRC(lib, { topStructure });
      return {
        topStructure: rc.topStructure,
        netCount: rc.nets.length,
        mosfetCount: rc.mosfets.length,
        segmentCount: rc.segments.length,
        couplingCapCount: rc.couplingCaps.length,
        nets: rc.nets.map((n) => ({
          name: n.name,
          layers: n.layers,
          elmoreDelaySec: n.elmoreDelaySec,
        })),
        mosfets: rc.mosfets,
      };
    }

    case "to_spice":
      return gdsiiToSpiceNetlist(lib, { topStructure });

    case "ir_drop": {
      const vddVolts = typeof args["vddVolts"] === "number" ? args["vddVolts"] : undefined;
      const totalCurrentA = typeof args["totalCurrentA"] === "number" ? args["totalCurrentA"] : undefined;
      const result = solveGdsiiIrDrop(lib, { topStructure, vddVolts, totalCurrentA });
      return {
        maxIrDropVolts: result.maxIrDropVolts,
        maxIrDropPercent: result.maxIrDropPercent,
        avgIrDropVolts: result.avgIrDropVolts,
        maxCurrentDensityAPerUm2: result.maxCurrentDensityAPerUm2,
        converged: result.converged,
        svg: renderIrDropHeatmapSvg(result),
      };
    }

    case "lithography": {
      const wavelengthNm = typeof args["wavelengthNm"] === "number" ? args["wavelengthNm"] : undefined;
      const na = typeof args["na"] === "number" ? args["na"] : undefined;
      const defocusNm = typeof args["defocusNm"] === "number" ? args["defocusNm"] : undefined;
      const result = simulateGdsiiLithography(lib, { topStructure, wavelengthNm, na, defocusNm });
      return {
        contrast: result.contrast,
        nils: result.nils,
        hotspotCount: result.hotspots.length,
        hotspots: result.hotspots,
        svg: renderLithographySvg(result),
      };
    }

    case "thermal": {
      const totalPowerW = typeof args["totalPowerW"] === "number" ? args["totalPowerW"] : undefined;
      const ambientC = typeof args["ambientC"] === "number" ? args["ambientC"] : undefined;
      const result = solveGdsiiThermal(lib, { topStructure, totalPowerW, ambientC });
      return {
        maxTempC: result.maxTempC,
        avgTempC: result.avgTempC,
        minTempC: result.minTempC,
        converged: result.converged,
        svg: renderThermalHeatmapSvg(result),
      };
    }

    case "rf_sparam":
      return extractGdsiiRfSParameters(lib, { topStructure });

    case "waveguide": {
      const result = simulateGdsiiWaveguide2d(lib, { topStructure });
      return {
        coreConfinementRatio: result.coreConfinementRatio,
        transmissionRatio: result.transmissionRatio,
        maxIntensity: result.maxIntensity,
        svg: renderWaveguideFieldSvg(result),
      };
    }

    case "closed_loop": {
      const netActivity =
        args["netActivity"] && typeof args["netActivity"] === "object"
          ? (args["netActivity"] as Record<string, GdsiiNetActivity>)
          : {};
      const result = runGdsiiClosedLoopAnalysis(lib, netActivity, { topStructure });
      return {
        totalDynamicPowerW: result.totalDynamicPowerW,
        totalCurrentA: result.totalCurrentA,
        backAnnotatedDelaysPs: result.backAnnotatedDelaysPs,
        maxIrDropVolts: result.irDrop.maxIrDropVolts,
      };
    }

    case "transient":
      return simulateGdsiiInverterTransient(lib, { topStructure });

    default:
      throw new Error(`Unknown GDSII action: ${action}`);
  }
}
