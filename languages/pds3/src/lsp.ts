// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for NASA PDS3 ODL (`@modelscript/pds3`).
 *
 * Provides diagnostics, hierarchical document symbols, markdown hover
 * documentation, and keyword/symbol completions.
 */

import { lintPds3 } from "./lints/index.js";
import { parsePds3 } from "./parser/index.js";
import type { Pds3Attribute, Pds3Block, Pds3DiagnosticSeverity, Pds3Value } from "./types.js";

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
  kind: number; // 3 = Function, 6 = Variable, 10 = Property, 14 = Keyword, 21 = Constant
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

interface Pds3KeywordDoc {
  keyword: string;
  detail: string;
  doc: string;
  completionKind: number;
}

const PDS3_KEYWORDS: Pds3KeywordDoc[] = [
  {
    keyword: "PDS_VERSION_ID",
    detail: "Label format version",
    doc: "Mandatory first statement in every PDS3 ODL label (`PDS_VERSION_ID = PDS3`).",
    completionKind: 14,
  },
  {
    keyword: "RECORD_TYPE",
    detail: "Physical record format",
    doc: "Specifies file record structure (`FIXED_LENGTH`, `VARIABLE_LENGTH`, `STREAM`, `UNDEFINED`).",
    completionKind: 10,
  },
  {
    keyword: "RECORD_BYTES",
    detail: "Physical record length",
    doc: "Number of bytes in a fixed-length physical file record.",
    completionKind: 10,
  },
  {
    keyword: "FILE_RECORDS",
    detail: "Total records in file",
    doc: "Total number of physical records contained in the labeled data file.",
    completionKind: 10,
  },
  {
    keyword: "LABEL_RECORDS",
    detail: "Attached label record count",
    doc: "Number of physical records occupied by an attached PDS3 ODL label.",
    completionKind: 10,
  },
  {
    keyword: "TARGET_NAME",
    detail: "Target body name",
    doc: "Astronomical target body observed (e.g., `MARS`, `MOON`, `VENUS`, `JUPITER`).",
    completionKind: 10,
  },
  {
    keyword: "SPACECRAFT_NAME",
    detail: "Spacecraft identifier",
    doc: "Full name of the spacecraft platform (e.g., `VIKING_ORBITER_1`, `MARS_GLOBAL_SURVEYOR`).",
    completionKind: 10,
  },
  {
    keyword: "INSTRUMENT_ID",
    detail: "Instrument identifier",
    doc: "Standard abbreviated identifier of the science instrument (e.g., `MOLA`, `VIS`, `ISSNA`).",
    completionKind: 10,
  },
  {
    keyword: "OBJECT",
    detail: "Object container start",
    doc: "Begins a PDS3 `OBJECT = <NAME>` data structure definition (closed by `END_OBJECT`).",
    completionKind: 14,
  },
  {
    keyword: "END_OBJECT",
    detail: "Object container end",
    doc: "Closes the innermost open `OBJECT` definition (`END_OBJECT = <NAME>`).",
    completionKind: 14,
  },
  {
    keyword: "GROUP",
    detail: "Group container start",
    doc: "Begins a PDS3 `GROUP = <NAME>` metadata grouping (closed by `END_GROUP`).",
    completionKind: 14,
  },
  {
    keyword: "END_GROUP",
    detail: "Group container end",
    doc: "Closes the innermost open `GROUP` container (`END_GROUP = <NAME>`).",
    completionKind: 14,
  },
  {
    keyword: "END",
    detail: "Label terminator",
    doc: "Terminates a PDS3 ODL label prior to EOF or attached binary data.",
    completionKind: 14,
  },
  {
    keyword: "PDS3",
    detail: "PDS3 version constant",
    doc: "Canonical value for `PDS_VERSION_ID` denoting Planetary Data System Version 3.",
    completionKind: 21,
  },
];

function toLspSeverity(severity: Pds3DiagnosticSeverity): 1 | 2 | 3 | 4 {
  if (severity === "error") return 1;
  if (severity === "warning") return 2;
  return 3;
}

function spanToRange(lineStarts: number[], startOffset: number, endOffset: number): LspRange {
  return {
    start: offsetToPosition(lineStarts, startOffset),
    end: offsetToPosition(lineStarts, Math.max(startOffset, endOffset)),
  };
}

function buildLineStarts(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToPosition(lineStarts: number[], offset: number): LspPosition {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = lineStarts[mid] ?? 0;
    if (start <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const line = Math.max(0, hi);
  const lineStart = lineStarts[line] ?? 0;
  return {
    line,
    character: Math.max(0, offset - lineStart),
  };
}

function formatValue(val: Pds3Value): string {
  if (val.kind === "number") {
    return val.unit ? `${val.raw} <${val.unit}>` : val.raw;
  }
  if (val.kind === "string") {
    const quoted = `${val.quoteChar}${val.value}${val.quoteChar}`;
    return val.unit ? `${quoted} <${val.unit}>` : quoted;
  }
  if (val.kind === "datetime") {
    return val.value;
  }
  if (val.kind === "identifier") {
    return val.unit ? `${val.value} <${val.unit}>` : val.value;
  }
  const open = val.delimiter;
  const close = open === "(" ? ")" : "}";
  return `${open}${val.items.map(formatValue).join(", ")}${close}`;
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isIdentChar = (c: string): boolean => /[A-Za-z0-9_.:^-]/.test(c);
  let start = Math.min(Math.max(0, position.character), lineText.length);
  let end = start;

  if (start > 0 && (start === lineText.length || !isIdentChar(lineText[start] ?? ""))) {
    if (isIdentChar(lineText[start - 1] ?? "")) {
      start--;
      end = start;
    }
  }

  if (start >= lineText.length || !isIdentChar(lineText[start] ?? "")) {
    return null;
  }

  while (start > 0 && isIdentChar(lineText[start - 1] ?? "")) {
    start--;
  }
  while (end < lineText.length && isIdentChar(lineText[end] ?? "")) {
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

function attributeToSymbol(attr: Pds3Attribute, lineStarts: number[]): LspDocumentSymbol {
  const displayName = attr.isPointer ? `^${attr.key}` : attr.key;
  return {
    name: displayName,
    detail: formatValue(attr.value),
    kind: attr.key === "PDS_VERSION_ID" ? LspSymbolKind.Constant : LspSymbolKind.Property,
    range: spanToRange(lineStarts, attr.span.startOffset, attr.span.endOffset),
    selectionRange: spanToRange(lineStarts, attr.keySpan.startOffset, attr.keySpan.endOffset),
  };
}

function blockToSymbol(block: Pds3Block, lineStarts: number[]): LspDocumentSymbol {
  const children: LspDocumentSymbol[] = [
    ...block.attributes.map((a) => attributeToSymbol(a, lineStarts)),
    ...block.children.map((c) => blockToSymbol(c, lineStarts)),
  ];
  return {
    name: block.name,
    detail: block.kind.toUpperCase(),
    kind: block.kind === "object" ? LspSymbolKind.Class : LspSymbolKind.Namespace,
    range: spanToRange(lineStarts, block.span.startOffset, block.span.endOffset),
    selectionRange: spanToRange(lineStarts, block.nameSpan.startOffset, block.nameSpan.endOffset),
    children,
  };
}

/**
 * Validates PDS3 ODL source content and returns LSP-formatted diagnostics.
 */
export function validatePds3(content: string, uri: string = "sample.lbl"): LspDiagnostic[] {
  const program = parsePds3(content, uri);
  const diags = lintPds3(program);
  const lineStarts = buildLineStarts(content);

  return diags.map((d) => ({
    range: spanToRange(lineStarts, d.startOffset, d.endOffset),
    severity: toLspSeverity(d.severity),
    code: d.id,
    rule: d.rule,
    source: "pds3",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols (`OBJECT` / `GROUP` blocks and attributes).
 */
export function getPds3DocumentSymbols(content: string, uri: string = "sample.lbl"): LspDocumentSymbol[] {
  const program = parsePds3(content, uri);
  const lineStarts = buildLineStarts(content);

  const children: LspDocumentSymbol[] = [
    ...program.attributes.map((a) => attributeToSymbol(a, lineStarts)),
    ...program.blocks.map((b) => blockToSymbol(b, lineStarts)),
  ];

  const cleanUri = uri.split(/[?#]/)[0] ?? uri;
  const slashIdx = Math.max(cleanUri.lastIndexOf("/"), cleanUri.lastIndexOf("\\"));
  const rootName = slashIdx >= 0 ? cleanUri.slice(slashIdx + 1) : cleanUri;
  const firstLineEnd = content.indexOf("\n");

  return [
    {
      name: rootName || "pds3.lbl",
      detail: `PDS3 ODL (${program.allAttributes.length} attributes, ${program.allBlocks.length} blocks)`,
      kind: LspSymbolKind.Module,
      range: spanToRange(lineStarts, 0, content.length),
      selectionRange: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: firstLineEnd >= 0 ? firstLineEnd : content.length },
      },
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for PDS3 keywords, attributes, and blocks.
 */
export function getPds3Hover(content: string, position: LspPosition, uri: string = "sample.lbl"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const kw = PDS3_KEYWORDS.find((k) => k.keyword === upper);
  const program = parsePds3(content, uri);

  const matchingAttr = program.allAttributes.find(
    (a) => (a.isPointer ? `^${a.key}` : a.key) === upper || a.path.toUpperCase() === upper,
  );
  if (matchingAttr) {
    const unitBadge = matchingAttr.unit ? ` \`<${matchingAttr.unit}>\`` : "";
    const kwSummary = kw ? `\n\n*${kw.detail}*: ${kw.doc}` : "";
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**\`${matchingAttr.path}\`** = \`${formatValue(matchingAttr.value)}\`${unitBadge}${kwSummary}`,
      },
    };
  }

  const matchingBlock = program.allBlocks.find((b) => b.name.toUpperCase() === upper || b.path.toUpperCase() === upper);
  if (matchingBlock) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${matchingBlock.kind.toUpperCase()} \`${matchingBlock.path}\`** (${matchingBlock.attributes.length} attributes, ${matchingBlock.children.length} nested blocks)`,
      },
    };
  }

  if (kw) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${kw.keyword}** — *${kw.detail}*\n\n${kw.doc}`,
      },
    };
  }

  return null;
}

/**
 * Provides LSP completion items for PDS3 ODL keywords and declared attributes/blocks.
 */
export function getPds3Completions(
  content: string,
  position: LspPosition,
  uri: string = "sample.lbl",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word.toUpperCase() : "";
  const seen = new Set<string>();

  for (const kw of PDS3_KEYWORDS) {
    if (!prefix || kw.keyword.startsWith(prefix)) {
      seen.add(kw.keyword);
      items.push({
        label: kw.keyword,
        kind: kw.completionKind,
        detail: kw.detail,
        documentation: kw.doc,
      });
    }
  }

  const program = parsePds3(content, uri);
  for (const attr of program.allAttributes) {
    const label = attr.isPointer ? `^${attr.key}` : attr.key;
    if (!seen.has(label) && (!prefix || label.startsWith(prefix))) {
      seen.add(label);
      items.push({
        label,
        kind: 10,
        detail: formatValue(attr.value),
        documentation: `PDS3 attribute at \`${attr.path}\``,
      });
    }
  }

  for (const block of program.allBlocks) {
    if (!seen.has(block.name) && (!prefix || block.name.toUpperCase().startsWith(prefix))) {
      seen.add(block.name);
      items.push({
        label: block.name,
        kind: 6,
        detail: `PDS3 ${block.kind.toUpperCase()}`,
        documentation: `Block \`${block.path}\``,
      });
    }
  }

  return items;
}
