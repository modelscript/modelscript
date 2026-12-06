// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for Excellon NC Drill (`@modelscript/excellon`).
 *
 * Provides diagnostics, document symbols, hover documentation, and completions.
 */

import type { ExcellonDiagnosticSeverity } from "./errors.js";
import { lintExcellon } from "./lints/index.js";
import { parseExcellon } from "./parser/index.js";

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

const EXCELLON_DIRECTIVES: Array<{ keyword: string; detail: string; doc: string }> = [
  { keyword: "M48", detail: "Header start", doc: "Begins the Excellon NC Drill program header." },
  {
    keyword: "INCH",
    detail: "Imperial units",
    doc: "Selects inch coordinates and tool diameters (typically 2.4 format).",
  },
  {
    keyword: "METRIC",
    detail: "Metric units",
    doc: "Selects millimeter coordinates and tool diameters (typically 3.3 format).",
  },
  { keyword: "TZ", detail: "Trailing zeros kept", doc: "Preserves trailing zeros and omits leading zeros." },
  { keyword: "LZ", detail: "Leading zeros kept", doc: "Preserves leading zeros and omits trailing zeros." },
  { keyword: "FMAT", detail: "Format version", doc: "Specifies Excellon Format 1 (`FMAT,1`) or Format 2 (`FMAT,2`)." },
  { keyword: "G90", detail: "Absolute mode", doc: "Interprets X/Y coordinates relative to the board origin." },
  {
    keyword: "G91",
    detail: "Incremental mode",
    doc: "Interprets X/Y coordinates as offsets from the previous position.",
  },
  { keyword: "G05", detail: "Drill mode", doc: "Activates standard CNC drilling mode." },
  { keyword: "G00", detail: "Route mode", doc: "Moves spindle to position with cutter raised (no plunging)." },
  { keyword: "G01", detail: "Linear route", doc: "Linearly interpolates routed slot/contour at feed rate." },
  {
    keyword: "G85",
    detail: "Canned slot",
    doc: "Drills/mills a straight slot between start XY and end XY coordinates.",
  },
  { keyword: "M71", detail: "Metric mode (body)", doc: "Switches coordinate units to millimeters." },
  { keyword: "M72", detail: "Inch mode (body)", doc: "Switches coordinate units to inches." },
  { keyword: "M30", detail: "Program end", doc: "End of Excellon NC Drill program with rewind." },
  { keyword: "M02", detail: "End of program", doc: "Terminates Excellon NC Drill program execution." },
];

function toLspSeverity(sev: ExcellonDiagnosticSeverity): 1 | 2 | 3 {
  if (sev === "error") return 1;
  if (sev === "warning") return 2;
  return 3;
}

function makeRange(line: number, col: number, endLine?: number, endCol?: number): LspRange {
  const zeroLine = Math.max(0, line - 1);
  const zeroChar = Math.max(0, col - 1);
  const zeroEndLine = endLine !== undefined ? Math.max(zeroLine, endLine - 1) : zeroLine;
  const zeroEndChar = endCol !== undefined ? Math.max(0, endCol - 1) : zeroChar + 1;
  return {
    start: { line: zeroLine, character: zeroChar },
    end: {
      line: zeroEndLine,
      character: zeroEndLine === zeroLine ? Math.max(zeroChar + 1, zeroEndChar) : zeroEndChar,
    },
  };
}

function tokenAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  // First try sub-codes like T01, G85, X05000, Y08000, M48, INCH, METRIC
  const subCodeRegex = /[A-Z][+-]?\d+(?:\.\d+)?|[A-Za-z]+|\d+/gi;
  let match: RegExpExecArray | null;
  while ((match = subCodeRegex.exec(lineText)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (position.character >= start && position.character <= end) {
      return {
        word: match[0],
        range: {
          start: { line: position.line, character: start },
          end: { line: position.line, character: end },
        },
      };
    }
  }

  return null;
}

/**
 * Validates an Excellon NC Drill document and returns LSP diagnostics.
 */
export function validateExcellon(content: string, uri: string = "sample.drl"): LspDiagnostic[] {
  const program = parseExcellon(content, uri);
  const diags = lintExcellon(program);

  return diags.map((d) => {
    const zeroLine = Math.max(0, d.line - 1);
    const startChar = Math.max(0, d.column - 1);
    const len = Math.max(1, d.endOffset - d.startOffset);
    return {
      range: {
        start: { line: zeroLine, character: startChar },
        end: { line: zeroLine, character: startChar + len },
      },
      severity: toLspSeverity(d.severity),
      code: d.id,
      rule: d.rule,
      source: "modelscript-excellon",
      message: d.message,
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols for an Excellon NC Drill file.
 */
export function getExcellonDocumentSymbols(content: string, uri: string = "sample.drl"): LspDocumentSymbol[] {
  const program = parseExcellon(content, uri);
  const children: LspDocumentSymbol[] = [];

  for (const tool of program.tools.values()) {
    const r = makeRange(tool.span.line, tool.span.col, tool.span.endLine, tool.span.endCol);
    const toolHits = program.hits.filter((h) => h.toolNumber === tool.toolNumber).length;
    const toolSlots = program.slots.filter((s) => s.toolNumber === tool.toolNumber).length;
    children.push({
      name: tool.name,
      detail: `C=${tool.diameter} (${tool.diameterMm.toFixed(3)} mm), ${toolHits} hits${toolSlots > 0 ? `, ${toolSlots} slots` : ""}`,
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  for (let i = 0; i < program.slots.length; i++) {
    const slot = program.slots[i]!;
    const r = makeRange(slot.span.line, slot.span.col, slot.span.endLine, slot.span.endCol);
    children.push({
      name: `Slot #${i + 1}`,
      detail: `T${String(slot.toolNumber).padStart(2, "0")} G85 length ${slot.lengthMm.toFixed(3)} mm`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  const fullRange = makeRange(program.span.line, program.span.col, program.span.endLine, program.span.endCol);
  const firstLineEnd = (content.split(/\r?\n/)[0] ?? "").length;

  return [
    {
      name: program.name,
      detail: `Excellon (${program.unit ?? "INCH"}, ${program.tools.size} tools, ${program.hits.length} hits, ${program.slots.length} slots)`,
      kind: LspSymbolKind.Module,
      range: fullRange,
      selectionRange: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: Math.max(1, firstLineEnd) },
      },
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for Excellon directives, G/M codes, and tool definitions.
 */
export function getExcellonHover(content: string, position: LspPosition, uri: string = "sample.drl"): LspHover | null {
  const hit = tokenAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();

  // 1. Check Excellon directives / G-codes / M-codes
  const dir = EXCELLON_DIRECTIVES.find((d) => d.keyword === upper);
  if (dir) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${dir.keyword}** — *${dir.detail}*\n\n${dir.doc}`,
      },
    };
  }

  // 2. Check tool code (T01, T02, ...)
  const toolMatch = /^T(\d+)$/.exec(upper);
  if (toolMatch) {
    const toolNum = Number.parseInt(toolMatch[1] ?? "0", 10);
    const program = parseExcellon(content, uri);
    const tool = program.tools.get(toolNum);
    if (tool) {
      const hitCount = program.hits.filter((h) => h.toolNumber === toolNum).length;
      const slotCount = program.slots.filter((s) => s.toolNumber === toolNum).length;
      const unitLabel = program.unit === "METRIC" ? "mm" : "in";
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: [
            `**Tool ${tool.name}**`,
            "",
            `- Diameter: \`${tool.diameter} ${unitLabel}\` (\`${tool.diameterMm.toFixed(3)} mm\`)`,
            `- Drill hits: \`${hitCount}\``,
            ...(slotCount > 0 ? [`- G85 slots: \`${slotCount}\``] : []),
          ].join("\n"),
        },
      };
    }
  }

  return null;
}

/**
 * Provides LSP completion items for Excellon directives and defined tool codes.
 */
export function getExcellonCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.drl",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];
  const hit = tokenAtPosition(content, position);
  const prefix = hit ? hit.word.toUpperCase() : "";
  const seen = new Set<string>();

  for (const dir of EXCELLON_DIRECTIVES) {
    if (!prefix || dir.keyword.startsWith(prefix)) {
      seen.add(dir.keyword);
      items.push({
        label: dir.keyword,
        kind: 14,
        detail: dir.detail,
        documentation: dir.doc,
      });
    }
  }

  const program = parseExcellon(content, uri);
  for (const tool of program.tools.values()) {
    if (!seen.has(tool.name) && (!prefix || tool.name.startsWith(prefix))) {
      seen.add(tool.name);
      items.push({
        label: tool.name,
        kind: 6,
        detail: `Drill tool C=${tool.diameter} (${tool.diameterMm.toFixed(3)} mm)`,
      });
    }
  }

  return items;
}
