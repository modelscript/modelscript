// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for SCPI / IEEE-488.2 GPIB.
 */

import type { ScpiDiagnosticTag } from "./errors.js";
import { lintScpi } from "./lints/index.js";
import { parseScpi } from "./parser/index.js";
import type { ScpiSpan } from "./types.js";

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
  tags?: ScpiDiagnosticTag[] | undefined;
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

const SCPI_REFERENCE_DOCS: Record<string, { title: string; doc: string }> = {
  "*IDN?": {
    title: "IEEE-488.2 Identification Query",
    doc: "Returns manufacturer, model, serial number, and firmware revision (`<mfg>,<model>,<serial>,<fw>`).",
  },
  "*RST": {
    title: "IEEE-488.2 Reset Command",
    doc: "Resets instrument settings to factory/known default state without clearing error or output queues.",
  },
  "*CLS": {
    title: "IEEE-488.2 Clear Status Command",
    doc: "Clears all event status registers and the instrument error queue.",
  },
  "*OPC?": {
    title: "IEEE-488.2 Operation Complete Query",
    doc: "Places `1` in the output queue once all pending overlapped operations complete.",
  },
  "*WAI": {
    title: "IEEE-488.2 Wait-to-Continue Command",
    doc: "Prevents execution of subsequent commands until all prior overlapped operations complete.",
  },
  "*TRG": {
    title: "IEEE-488.2 Trigger Command",
    doc: "Generates a software bus trigger equivalent to IEEE-488.1 GET.",
  },
  ":SOURCE:VOLTAGE": {
    title: "SCPI Source Voltage Setpoint",
    doc: "Sets the DC/AC output voltage amplitude setpoint (`VOLTage`).",
  },
  ":SOURCE:CURRENT:LIMIT": {
    title: "SCPI Source Current Compliance Limit",
    doc: "Sets the positive current compliance/protection limit (`CURRent:LIMit`).",
  },
  ":CONFIGURE:VOLTAGE:DC": {
    title: "SCPI Configure DC Voltage Measurement",
    doc: "Configures range and resolution for DC voltage measurement (`CONFigure:VOLTage:DC [<range>, <res>]`).",
  },
  ":MEASURE:VOLTAGE:DC?": {
    title: "SCPI Measure DC Voltage Query",
    doc: "Configures, triggers, and reads a DC voltage measurement (`MEASure:VOLTage:DC?`).",
  },
  ":TRIGGER:SOURCE": {
    title: "SCPI Trigger Source Selection",
    doc: "Selects trigger source (`IMMediate`, `EXTernal`, `BUS`).",
  },
  ":TRIGGER:EDGE:LEVEL": {
    title: "SCPI Edge Trigger Level",
    doc: "Sets the oscilloscope edge trigger threshold voltage.",
  },
  ":TIMEBASE:SCALE": {
    title: "SCPI Horizontal Timebase Scale",
    doc: "Sets oscilloscope horizontal scale in seconds/division (`TIMebase:SCALe`).",
  },
  ":CHANNEL1:SCALE": {
    title: "SCPI Channel 1 Vertical Scale",
    doc: "Sets vertical scale in volts/division for channel 1 (`CHANnel1:SCALe`).",
  },
  ":DIGITIZE": {
    title: "SCPI Waveform Acquisition",
    doc: "Captures waveform samples on the specified channel (`DIGitize CHANnel1`).",
  },
};

function spanToRange(span: ScpiSpan): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const length = Math.max(1, span.endOffset - span.startOffset);
  return {
    start: { line: startLine, character: startChar },
    end: { line: startLine, character: startChar + length },
  };
}

function severityToLsp(severity: "error" | "warning" | "info"): 1 | 2 | 3 {
  if (severity === "error") return 1;
  if (severity === "warning") return 2;
  return 3;
}

/**
 * Validates SCPI/IEEE-488.2 source text and returns LSP diagnostics.
 */
export function validateScpi(content: string, uri: string = "sample.scpi"): LspDiagnostic[] {
  const program = parseScpi(content, uri);
  return lintScpi(program).map((d) => ({
    range: spanToRange(d.span),
    severity: severityToLsp(d.severity),
    code: d.id,
    rule: d.rule,
    source: "scpi",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for a SCPI/IEEE-488.2 script.
 */
export function getScpiDocumentSymbols(content: string, uri: string = "sample.scpi"): LspDocumentSymbol[] {
  const program = parseScpi(content, uri);
  const lines = content.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = (lines[lastLineIdx] ?? "").length;
  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: lastLineLen },
  };

  const children: LspDocumentSymbol[] = [];

  for (const sp of program.setpoints) {
    const r = spanToRange(sp.span);
    const valStr = sp.value !== undefined ? String(sp.value) : (sp.keywordValue ?? "");
    children.push({
      name: sp.parameterName,
      detail: `${sp.header}${valStr ? ` = ${valStr}` : ""}`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const meas of program.measurements) {
    const r = spanToRange(meas.span);
    children.push({
      name: meas.header,
      detail: meas.quantity,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  for (const cmd of program.commands) {
    if (cmd.kind === "common") {
      const r = spanToRange(cmd.span);
      children.push({
        name: cmd.canonicalHeader,
        detail: cmd.isQuery ? "IEEE-488.2 query" : "IEEE-488.2 command",
        kind: LspSymbolKind.Constant,
        range: r,
        selectionRange: r,
      });
    }
  }

  return [
    {
      name: program.instrumentName,
      detail: `${program.commands.length} SCPI commands`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      children,
    },
  ];
}

/**
 * Provides hover documentation for the SCPI command under the cursor.
 */
export function getScpiHover(content: string, position: LspPosition, uri: string = "sample.scpi"): LspHover | null {
  const program = parseScpi(content, uri);
  const targetLine = position.line + 1;
  const targetCol = position.character + 1;

  const cmd = program.commands.find((c) => {
    if (c.span.line !== targetLine) return false;
    const cmdLen = Math.max(1, c.span.endOffset - c.span.startOffset);
    return targetCol >= c.span.col && targetCol <= c.span.col + cmdLen;
  });

  if (!cmd) return null;

  const ref = SCPI_REFERENCE_DOCS[cmd.canonicalHeader];
  const argsText = cmd.args.length > 0 ? `\n\n**Arguments:** \`${cmd.args.map((a) => a.raw).join(", ")}\`` : "";
  const body = ref
    ? `### ${ref.title}\n\n\`${cmd.canonicalHeader}\`\n\n${ref.doc}${argsText}`
    : `### SCPI ${cmd.kind === "common" ? "IEEE-488.2 Common" : "Subsystem"} Command\n\n\`${cmd.canonicalHeader}\`${argsText}`;

  return {
    contents: {
      kind: "markdown",
      value: body,
    },
    range: spanToRange(cmd.span),
  };
}

/**
 * Returns SCPI and IEEE-488.2 GPIB completion items.
 */
export function getScpiCompletions(
  _content: string,
  _position: LspPosition,
  _uri: string = "sample.scpi",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = [
    {
      label: "*IDN?",
      kind: 21,
      detail: "IEEE-488.2 Identification Query",
      documentation: "Queries instrument manufacturer, model, serial, and firmware.",
    },
    {
      label: "*RST",
      kind: 21,
      detail: "IEEE-488.2 Reset Command",
      documentation: "Resets instrument to known default state.",
    },
    {
      label: "*CLS",
      kind: 21,
      detail: "IEEE-488.2 Clear Status",
      documentation: "Clears status registers and error queue.",
    },
    {
      label: "*OPC?",
      kind: 21,
      detail: "IEEE-488.2 Operation Complete Query",
      documentation: "Returns 1 when pending operations finish.",
    },
    {
      label: "*WAI",
      kind: 21,
      detail: "IEEE-488.2 Wait-to-Continue",
      documentation: "Waits for all pending overlapped commands.",
    },
    { label: "*TRG", kind: 21, detail: "IEEE-488.2 Bus Trigger", documentation: "Triggers measurement or sweep." },
    { label: ":SOURce:VOLTage", kind: 3, detail: "Source voltage setpoint", insertText: ":SOURce:VOLTage " },
    { label: ":SOURce:CURRent:LIMit", kind: 3, detail: "Source current limit", insertText: ":SOURce:CURRent:LIMit " },
    { label: ":CONFigure:VOLTage:DC", kind: 3, detail: "Configure DC voltage", insertText: ":CONFigure:VOLTage:DC " },
    { label: ":MEASure:VOLTage:DC?", kind: 3, detail: "Measure DC voltage", insertText: ":MEASure:VOLTage:DC?" },
    { label: ":TRIGger:SOURce", kind: 3, detail: "Select trigger source", insertText: ":TRIGger:SOURce IMMediate" },
    { label: ":TRIGger:EDGE:LEVel", kind: 3, detail: "Edge trigger threshold", insertText: ":TRIGger:EDGE:LEVel " },
    { label: ":TIMebase:SCALe", kind: 3, detail: "Horizontal scale (s/div)", insertText: ":TIMebase:SCALe " },
    { label: ":CHANnel1:SCALe", kind: 3, detail: "Channel 1 vertical scale (V/div)", insertText: ":CHANnel1:SCALe " },
    { label: ":DIGitize", kind: 3, detail: "Capture waveform", insertText: ":DIGitize CHANnel1" },
    { label: "IMMediate", kind: 14, detail: "Immediate trigger keyword" },
    { label: "CHANnel1", kind: 6, detail: "Oscilloscope channel 1" },
    { label: "MINimum", kind: 14, detail: "Minimum valid parameter value" },
    { label: "MAXimum", kind: 14, detail: "Maximum valid parameter value" },
    { label: "DEFault", kind: 14, detail: "Default parameter value" },
  ];
  return items;
}
