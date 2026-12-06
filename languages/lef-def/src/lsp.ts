// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for Cadence LEF / DEF
 * (Library Exchange Format & Design Exchange Format).
 */

import { lintLefDef } from "./lints/index.js";
import { parseLefDef } from "./parser/index.js";
import type { LefDefSpan } from "./types.js";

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
  rule?: string | undefined;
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
  kind: number; // 3 = Function, 6 = Variable, 14 = Keyword, 21 = Constant
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const LEFDEF_KEYWORDS: Array<{ keyword: string; detail: string; doc: string }> = [
  {
    keyword: "VERSION",
    detail: "Format version",
    doc: "Specifies the LEF/DEF specification version (e.g. `VERSION 5.8 ;`).",
  },
  {
    keyword: "UNITS",
    detail: "Database units",
    doc: "Defines database units per micron (`DATABASE MICRONS` in LEF, `DISTANCE MICRONS` in DEF).",
  },
  {
    keyword: "LAYER",
    detail: "Technology layer",
    doc: "Declares a process routing, cut, or masterslice layer with `WIDTH`, `PITCH`, and `SPACING`.",
  },
  { keyword: "VIA", detail: "Via rule/cell", doc: "Defines an inter-layer via geometry in LEF." },
  {
    keyword: "SITE",
    detail: "Placement site",
    doc: "Defines the unit placement grid tile (`WIDTH x HEIGHT`) for standard cells.",
  },
  {
    keyword: "MACRO",
    detail: "Cell abstract",
    doc: "Declares a standard cell or hard macro block (`CLASS`, `SIZE`, `PIN`, `OBS`).",
  },
  {
    keyword: "SIZE",
    detail: "Cell dimensions",
    doc: "Specifies macro or site dimensions: `SIZE <width> BY <height> ;`.",
  },
  {
    keyword: "PIN",
    detail: "Macro/design pin",
    doc: "Declares an external signal or power/ground pin (`DIRECTION`, `USE`, `PORT`).",
  },
  { keyword: "OBS", detail: "Routing obstruction", doc: "Declares internal metal blockages inside a `MACRO`." },
  {
    keyword: "DESIGN",
    detail: "DEF top design",
    doc: "Specifies the top-level IC design name in DEF (`DESIGN <name> ;`).",
  },
  {
    keyword: "DIEAREA",
    detail: "Floorplan boundary",
    doc: "Defines the chip bounding polygon/rectangle in DEF database units.",
  },
  {
    keyword: "COMPONENTS",
    detail: "Placed cell instances",
    doc: "Lists cell instances, macro bindings, and `PLACED`/`FIXED` coordinates in DEF.",
  },
  { keyword: "PINS", detail: "Top-level I/O pins", doc: "Lists primary I/O pins and physical shapes in DEF." },
  {
    keyword: "NETS",
    detail: "Signal connectivity",
    doc: "Lists logical/physical signal nets connecting component and I/O pins in DEF.",
  },
  {
    keyword: "END",
    detail: "Block terminator",
    doc: "Terminates a `LAYER`, `MACRO`, `PIN`, `OBS`, `UNITS`, `COMPONENTS`, `NETS`, `LIBRARY`, or `DESIGN` block.",
  },
];

function spanToRange(span: LefDefSpan): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const length = Math.max(1, span.endOffset - span.startOffset);
  return {
    start: { line: startLine, character: startChar },
    end: { line: startLine, character: startChar + length },
  };
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isTokenChar = (c: string): boolean => /[A-Za-z0-9_/.$<>[\]-]/.test(c);
  let start = Math.min(position.character, lineText.length);
  while (start > 0 && isTokenChar(lineText[start - 1] ?? "")) {
    start--;
  }
  let end = Math.min(position.character, lineText.length);
  while (end < lineText.length && isTokenChar(lineText[end] ?? "")) {
    end++;
  }

  const word = lineText.slice(start, end);
  if (word.length === 0) return null;

  return {
    word,
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates LEF/DEF source text and returns LSP diagnostics.
 */
export function validateLefDef(content: string, uri: string = "sample.lef"): LspDiagnostic[] {
  const program = parseLefDef(content, uri);
  const diags = lintLefDef(program);
  return diags.map((d) => ({
    range: spanToRange(d.span),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-lef-def",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for a LEF or DEF file.
 */
export function getLefDefDocumentSymbols(content: string, uri: string = "sample.lef"): LspDocumentSymbol[] {
  const program = parseLefDef(content, uri);
  const symbols: LspDocumentSymbol[] = [];

  for (const layer of program.layers) {
    const startRange = spanToRange(layer.span);
    const endPos = layer.endSpan ? spanToRange(layer.endSpan).end : startRange.end;
    const details: string[] = [];
    if (layer.type) details.push(layer.type);
    if (layer.width !== undefined) details.push(`W=${layer.width}`);
    if (layer.pitch !== undefined) details.push(`P=${layer.pitch}`);
    symbols.push({
      name: layer.name,
      detail: details.length > 0 ? `LAYER (${details.join(", ")})` : "LAYER",
      kind: LspSymbolKind.Property,
      range: { start: startRange.start, end: endPos },
      selectionRange: startRange,
    });
  }

  for (const via of program.vias) {
    const startRange = spanToRange(via.span);
    const endPos = via.endSpan ? spanToRange(via.endSpan).end : startRange.end;
    symbols.push({
      name: via.name,
      detail: `VIA (${via.layers.length} layer(s))`,
      kind: LspSymbolKind.Property,
      range: { start: startRange.start, end: endPos },
      selectionRange: startRange,
    });
  }

  for (const site of program.sites) {
    const startRange = spanToRange(site.span);
    const endPos = site.endSpan ? spanToRange(site.endSpan).end : startRange.end;
    symbols.push({
      name: site.name,
      detail: site.size ? `SITE (${site.size.width} x ${site.size.height})` : "SITE",
      kind: LspSymbolKind.Class,
      range: { start: startRange.start, end: endPos },
      selectionRange: startRange,
    });
  }

  for (const macro of program.macros) {
    const startRange = spanToRange(macro.span);
    const endPos = macro.endSpan ? spanToRange(macro.endSpan).end : startRange.end;
    const children: LspDocumentSymbol[] = macro.pins.map((pin) => {
      const pStart = spanToRange(pin.span);
      const pEnd = pin.endSpan ? spanToRange(pin.endSpan).end : pStart.end;
      return {
        name: pin.name,
        detail: pin.direction ? `PIN (${pin.direction})` : "PIN",
        kind: LspSymbolKind.Field,
        range: { start: pStart.start, end: pEnd },
        selectionRange: pStart,
      };
    });
    symbols.push({
      name: macro.name,
      detail: macro.size ? `MACRO (${macro.size.width} x ${macro.size.height})` : "MACRO",
      kind: LspSymbolKind.Class,
      range: { start: startRange.start, end: endPos },
      selectionRange: startRange,
      ...(children.length > 0 ? { children } : {}),
    });
  }

  if (program.designName !== undefined) {
    const dRange = program.designSpan
      ? spanToRange(program.designSpan)
      : { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
    const children: LspDocumentSymbol[] = [];
    for (const comp of program.components) {
      const r = spanToRange(comp.span);
      children.push({
        name: comp.instanceName,
        detail: `${comp.macroName}${comp.placementStatus ? ` (${comp.placementStatus})` : ""}`,
        kind: LspSymbolKind.Variable,
        range: r,
        selectionRange: r,
      });
    }
    for (const pin of program.designPins) {
      const r = spanToRange(pin.span);
      children.push({
        name: pin.name,
        detail: pin.direction ? `PIN (${pin.direction})` : "PIN",
        kind: LspSymbolKind.Property,
        range: r,
        selectionRange: r,
      });
    }
    for (const net of program.nets) {
      const r = spanToRange(net.span);
      children.push({
        name: net.name,
        detail: `NET (${net.connections.length} connection(s))`,
        kind: LspSymbolKind.Variable,
        range: r,
        selectionRange: r,
      });
    }
    symbols.push({
      name: program.designName,
      detail: `DESIGN (Components: ${program.components.length}, Nets: ${program.nets.length})`,
      kind: LspSymbolKind.Module,
      range: dRange,
      selectionRange: dRange,
      ...(children.length > 0 ? { children } : {}),
    });
  }

  return symbols;
}

/**
 * Provides markdown hover documentation for LEF/DEF keywords and declared symbols.
 */
export function getLefDefHover(content: string, position: LspPosition, uri: string = "sample.lef"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const kw = LEFDEF_KEYWORDS.find((k) => k.keyword === upper);
  if (kw) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### LEF/DEF Keyword \`${kw.keyword}\`\n*${kw.detail}*\n\n${kw.doc}`,
      },
    };
  }

  const program = parseLefDef(content, uri);

  const layer = program.layers.find((l) => l.name === hit.word);
  if (layer) {
    const lines = [
      `### LEF Layer \`${layer.name}\``,
      layer.type ? `- **Type**: \`${layer.type}\`` : "",
      layer.width !== undefined ? `- **Width**: ${layer.width}` : "",
      layer.pitch !== undefined ? `- **Pitch**: ${layer.pitch}` : "",
    ].filter(Boolean);
    return {
      range: hit.range,
      contents: { kind: "markdown", value: lines.join("\n") },
    };
  }

  const macro = program.macros.find((m) => m.name === hit.word);
  if (macro) {
    const lines = [
      `### LEF Macro \`${macro.name}\``,
      macro.className ? `- **Class**: \`${macro.className}\`` : "",
      macro.size ? `- **Size**: ${macro.size.width} x ${macro.size.height}` : "",
      `- **Pins**: ${macro.pins.length}`,
    ].filter(Boolean);
    return {
      range: hit.range,
      contents: { kind: "markdown", value: lines.join("\n") },
    };
  }

  const comp = program.components.find((c) => c.instanceName === hit.word);
  if (comp) {
    const loc = comp.location ? ` at (${comp.location.x}, ${comp.location.y})` : "";
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### DEF Component \`${comp.instanceName}\`\n- **Macro**: \`${comp.macroName}\`\n- **Placement**: ${comp.placementStatus ?? "UNPLACED"}${loc}`,
      },
    };
  }

  const net = program.nets.find((n) => n.name === hit.word);
  if (net) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### DEF Net \`${net.name}\`\n- **Connections**: ${net.connections.length}`,
      },
    };
  }

  return null;
}

/**
 * Provides LSP completion items for LEF/DEF keywords and declared layers, macros, components, and nets.
 */
export function getLefDefCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.lef",
): LspCompletionItem[] {
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word.toUpperCase() : "";
  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const kw of LEFDEF_KEYWORDS) {
    if (!prefix || kw.keyword.startsWith(prefix)) {
      seen.add(kw.keyword);
      items.push({
        label: kw.keyword,
        kind: 14,
        detail: kw.detail,
        documentation: kw.doc,
      });
    }
  }

  const program = parseLefDef(content, uri);
  const addSymbol = (name: string, kind: number, detail: string): void => {
    if (seen.has(name)) return;
    if (prefix && !name.toUpperCase().startsWith(prefix)) return;
    seen.add(name);
    items.push({ label: name, kind, detail });
  };

  for (const layer of program.layers) addSymbol(layer.name, 21, "LEF Layer");
  for (const macro of program.macros) addSymbol(macro.name, 3, "LEF Macro");
  for (const comp of program.components) addSymbol(comp.instanceName, 6, `DEF Component (${comp.macroName})`);
  for (const net of program.nets) addSymbol(net.name, 6, "DEF Net");

  return items;
}
