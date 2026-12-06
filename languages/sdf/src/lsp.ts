// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for IEEE 1497 Standard Delay Format (SDF).
 *
 * Provides diagnostics, document symbols, hover documentation, and completions.
 */

import type { SdfDiagnosticTag, SdfRelatedLocation } from "./errors.js";
import { lintSdf } from "./lints/index.js";
import { parseSdf } from "./parser/index.js";
import type { SdfSpan } from "./types.js";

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
  tags?: SdfDiagnosticTag[] | undefined;
  relatedInformation?: SdfRelatedLocation[] | undefined;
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

const SDF_KEYWORDS: Array<{ keyword: string; detail: string; doc: string; insertText?: string | undefined }> = [
  {
    keyword: "DELAYFILE",
    detail: "SDF root block",
    doc: "Top-level IEEE 1497 Standard Delay Format container.",
    insertText: '(DELAYFILE\n  (SDFVERSION "3.0")\n  (DESIGN "$1")\n  (TIMESCALE 1ns)\n)',
  },
  {
    keyword: "SDFVERSION",
    detail: "SDF version header",
    doc: 'Declares the IEEE 1497 SDF specification version (e.g., "3.0").',
  },
  { keyword: "DESIGN", detail: "Design name header", doc: "Specifies the top-level design module name." },
  {
    keyword: "TIMESCALE",
    detail: "Time unit scale",
    doc: "Defines the time unit and multiplier for all delay values (e.g., 1ns, 1ps).",
  },
  { keyword: "DATE", detail: "Timestamp header", doc: "Records the date the SDF file was generated." },
  { keyword: "VENDOR", detail: "Vendor header", doc: "Identifies the cell library or EDA vendor." },
  { keyword: "PROGRAM", detail: "Generator tool", doc: "Identifies the timing tool that wrote the SDF file." },
  { keyword: "VERSION", detail: "Tool version", doc: "Identifies the version of the generator tool." },
  {
    keyword: "DIVIDER",
    detail: "Hierarchy separator",
    doc: "Sets the hierarchical path divider character (`.` or `/`).",
  },
  { keyword: "VOLTAGE", detail: "Operating voltage", doc: "Specifies (min:typ:max) operating voltage in Volts." },
  { keyword: "PROCESS", detail: "Process corner", doc: "Specifies the silicon fabrication process corner." },
  {
    keyword: "TEMPERATURE",
    detail: "Operating temperature",
    doc: "Specifies (min:typ:max) ambient/junction temperature in degrees C.",
  },
  { keyword: "CELL", detail: "Cell timing block", doc: "Groups timing delays and checks for a cell type/instance." },
  {
    keyword: "CELLTYPE",
    detail: "Library cell name",
    doc: "Names the library cell definition for the enclosing CELL block.",
  },
  { keyword: "INSTANCE", detail: "Instance path", doc: "Specifies the hierarchical instance path (or `*` wildcard)." },
  { keyword: "DELAY", detail: "Delay section", doc: "Container for ABSOLUTE or INCREMENT path delay annotations." },
  {
    keyword: "ABSOLUTE",
    detail: "Absolute delays",
    doc: "Replaces cell timing values with the enclosed absolute delays.",
  },
  {
    keyword: "INCREMENT",
    detail: "Incremental delays",
    doc: "Adds enclosed delay values onto existing timing estimates.",
  },
  {
    keyword: "IOPATH",
    detail: "Input-to-output path delay",
    doc: "Specifies propagation delay triples from an input port to an output port.",
  },
  {
    keyword: "INTERCONNECT",
    detail: "Net interconnect delay",
    doc: "Specifies point-to-point wire delay between driver and load ports.",
  },
  { keyword: "PORT", detail: "Port delay", doc: "Specifies input port interconnect delay." },
  { keyword: "DEVICE", detail: "Device delay", doc: "Specifies lumped device timing delay." },
  {
    keyword: "TIMINGCHECK",
    detail: "Timing check section",
    doc: "Container for sequential setup, hold, width, and period checks.",
  },
  { keyword: "SETUP", detail: "Setup check", doc: "Minimum required data stability time prior to clock edge." },
  { keyword: "HOLD", detail: "Hold check", doc: "Minimum required data stability time after clock edge." },
  {
    keyword: "SETUPHOLD",
    detail: "Combined setup/hold",
    doc: "Combined setup and hold timing constraint around clock edge.",
  },
  {
    keyword: "RECOVERY",
    detail: "Recovery check",
    doc: "Minimum recovery time for asynchronous preset/clear release before clock.",
  },
  {
    keyword: "REMOVAL",
    detail: "Removal check",
    doc: "Minimum removal time for asynchronous preset/clear after clock.",
  },
  { keyword: "WIDTH", detail: "Pulse width check", doc: "Minimum high/low pulse width requirement." },
  { keyword: "PERIOD", detail: "Clock period check", doc: "Minimum clock cycle period requirement." },
  { keyword: "SKEW", detail: "Clock/signal skew check", doc: "Maximum allowable skew between two signal transitions." },
  {
    keyword: "NOCHANGE",
    detail: "No-change check",
    doc: "Specifies a window during which a signal must remain stable.",
  },
  {
    keyword: "posedge",
    detail: "Rising edge qualifier",
    doc: "Qualifies a port transition on a rising edge (0 -> 1).",
  },
  {
    keyword: "negedge",
    detail: "Falling edge qualifier",
    doc: "Qualifies a port transition on a falling edge (1 -> 0).",
  },
];

function spanToLspRange(span: SdfSpan): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const endLine = Math.max(startLine, (span.endLine ?? span.line) - 1);
  const endChar = Math.max(0, (span.endCol ?? span.col + 1) - 1);
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

function mapSeverity(severity: "error" | "warning" | "info"): 1 | 2 | 3 | 4 {
  switch (severity) {
    case "error":
      return 1;
    case "warning":
      return 2;
    case "info":
      return 3;
  }
}

function getWordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const idx = Math.max(0, Math.min(position.character, lineText.length));
  let start = idx;
  let end = idx;
  while (start > 0 && /[A-Za-z0-9_.\-/[\]]/.test(lineText[start - 1]!)) {
    start--;
  }
  while (end < lineText.length && /[A-Za-z0-9_.\-/[\]]/.test(lineText[end]!)) {
    end++;
  }
  const word = lineText.slice(start, end);
  if (!word) return null;

  return {
    word,
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates SDF source text and returns LSP diagnostics.
 */
export function validateSdf(content: string, uri: string = "sample.sdf"): LspDiagnostic[] {
  const program = parseSdf(content, uri);
  const diags = lintSdf(program);
  return diags.map((d) => ({
    range: spanToLspRange(d.span),
    severity: mapSeverity(d.severity),
    code: d.code,
    rule: d.rule,
    source: "sdf",
    message: d.message,
    tags: d.tags,
    relatedInformation: d.relatedInformation,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for an SDF file.
 */
export function getSdfDocumentSymbols(content: string, uri: string = "sample.sdf"): LspDocumentSymbol[] {
  const program = parseSdf(content, uri);
  const rootRange = spanToLspRange(program.span);
  const cellChildren: LspDocumentSymbol[] = [];

  for (const cell of program.cells) {
    const cellRange = spanToLspRange(cell.span);
    const cellSelRange = spanToLspRange(cell.instanceSpan ?? cell.cellTypeSpan ?? cell.span);
    const members: LspDocumentSymbol[] = [];

    for (const block of cell.delays) {
      for (const spec of block.specs) {
        const specRange = spanToLspRange(spec.span);
        const name =
          spec.kind === "IOPATH"
            ? `IOPATH ${spec.inputPort.raw} -> ${spec.outputPort.raw}`
            : spec.kind === "INTERCONNECT"
              ? `INTERCONNECT ${spec.fromPort.raw} -> ${spec.toPort.raw}`
              : spec.kind === "PORT"
                ? `PORT ${spec.port.raw}`
                : `DEVICE ${spec.port?.raw ?? ""}`.trim();
        members.push({
          name,
          detail: spec.delays.map((d) => d.raw).join(" "),
          kind: LspSymbolKind.Property,
          range: specRange,
          selectionRange: specRange,
        });
      }
    }

    for (const chk of cell.timingChecks) {
      const chkRange = spanToLspRange(chk.span);
      const refPart = chk.refPort ? ` ${chk.refPort.raw}` : "";
      members.push({
        name: `${chk.kind} ${chk.dataPort.raw}${refPart}`,
        detail: chk.limits.map((l) => l.raw).join(" "),
        kind: LspSymbolKind.Function,
        range: chkRange,
        selectionRange: chkRange,
      });
    }

    cellChildren.push({
      name: cell.instance ?? cell.cellType ?? "CELL",
      detail: cell.cellType,
      kind: LspSymbolKind.Class,
      range: cellRange,
      selectionRange: cellSelRange,
      children: members,
    });
  }

  return [
    {
      name: program.header.design ?? "DELAYFILE",
      detail: program.header.timescale ? `TIMESCALE ${program.header.timescale.raw}` : undefined,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children: cellChildren,
    },
  ];
}

/**
 * Provides hover documentation for SDF keywords, cell instances, and timing paths.
 */
export function getSdfHover(content: string, position: LspPosition, uri: string = "sample.sdf"): LspHover | null {
  const token = getWordAtPosition(content, position);
  if (!token) return null;

  const upper = token.word.toUpperCase();
  const kw = SDF_KEYWORDS.find((k) => k.keyword.toUpperCase() === upper);
  if (kw) {
    return {
      contents: {
        kind: "markdown",
        value: `**\`${kw.keyword}\`** — *${kw.detail}*\n\n${kw.doc}`,
      },
      range: token.range,
    };
  }

  const program = parseSdf(content, uri);
  const cell = program.cells.find((c) => c.instance === token.word || c.cellType === token.word);
  if (cell) {
    const pathCount = cell.delays.reduce((acc, b) => acc + b.specs.length, 0);
    return {
      contents: {
        kind: "markdown",
        value:
          `**CELL** \`${cell.instance ?? "*"}\` (type \`${cell.cellType ?? "unknown"}\`)\n\n` +
          `- Delay paths: ${pathCount}\n` +
          `- Timing checks: ${cell.timingChecks.length}`,
      },
      range: token.range,
    };
  }

  return null;
}

/**
 * Returns SDF keyword and cell/port completion items.
 */
export function getSdfCompletions(
  content: string,
  _position: LspPosition,
  uri: string = "sample.sdf",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = SDF_KEYWORDS.map((kw) => ({
    label: kw.keyword,
    kind: 14,
    detail: kw.detail,
    documentation: kw.doc,
    insertText: kw.insertText,
  }));

  const program = parseSdf(content, uri);
  const seen = new Set<string>(items.map((i) => i.label));

  for (const cell of program.cells) {
    if (cell.instance && !seen.has(cell.instance)) {
      seen.add(cell.instance);
      items.push({
        label: cell.instance,
        kind: 6,
        detail: cell.cellType ? `Instance of ${cell.cellType}` : "CELL instance",
      });
    }
  }

  return items;
}
