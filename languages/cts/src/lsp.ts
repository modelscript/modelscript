// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for CITE/CTS Exchange `.cex` (`@modelscript/cts`):
 * diagnostics, document symbols, hover documentation, and completions.
 */

import { lintCtsModel, validateCtsUrn } from "./lints.js";
import { parseCex } from "./parser.js";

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

const CEX_BLOCK_DOCS: Array<{ header: string; detail: string; doc: string }> = [
  {
    header: "#!cexversion",
    detail: "CEX specification version",
    doc: "Declares the CITE Exchange format version (e.g., `3.0`).",
  },
  {
    header: "#!citelibrary",
    detail: "Library metadata block",
    doc: "Key#value metadata (`name`, `urn`, `license`) describing the CEX library.",
  },
  {
    header: "#!ctscatalog",
    detail: "CTS work catalog",
    doc: "Tabular `#`-delimited catalog of CTS works and citation schemes.",
  },
  {
    header: "#!ctsdata",
    detail: "CTS text passages",
    doc: "Two-column `<cts-urn>#<passage-text>` records for canonical text passages.",
  },
  {
    header: "#!citecollections",
    detail: "CITE collections catalog",
    doc: "Metadata definitions for discrete CITE object collections.",
  },
  {
    header: "#!citeproperties",
    detail: "CITE property definitions",
    doc: "Property schema definitions for CITE collections.",
  },
  { header: "#!citedata", detail: "CITE collection records", doc: "Tabular CITE object data records." },
  {
    header: "#!citerelationset",
    detail: "CITE/CTS relation triples",
    doc: "Three-column `subject#verb#object` scholarly relation triples.",
  },
  {
    header: "#!datamodels",
    detail: "CITE data models",
    doc: "Mappings from CITE collections to CITE data model extensions.",
  },
  { header: "#!imagedata", detail: "Image data block", doc: "Binary/IIIF image collection records." },
];

function offsetToPosition(content: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, content.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (content.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

function rangeFromOffsets(content: string, startOffset: number, endOffset: number): LspRange {
  return {
    start: offsetToPosition(content, startOffset),
    end: offsetToPosition(content, Math.max(startOffset, endOffset)),
  };
}

function tokenAtPosition(content: string, position: LspPosition): { token: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const line = lines[position.line];
  if (line === undefined) return null;

  const isTokenChar = (ch: string): boolean => !/[\s#]/.test(ch);
  let start = Math.min(position.character, line.length);
  while (start > 0 && isTokenChar(line[start - 1] ?? "")) start--;
  if (start > 0 && line[start - 1] === "#" && (line[start] === "!" || start === 1)) {
    start--;
  }
  let end = Math.min(position.character, line.length);
  while (end < line.length && isTokenChar(line[end] ?? "")) end++;

  if (end <= start) return null;
  return {
    token: line.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates a `.cex` document and returns LSP diagnostics.
 */
export function validateCts(content: string, _uri: string = "corpus.cex"): LspDiagnostic[] {
  const doc = parseCex(content);
  const diags = lintCtsModel(doc);
  return diags.map((d) => ({
    range: rangeFromOffsets(content, d.startOffset, d.endOffset),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-cts",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for CEX blocks and their CTS/CITE records.
 */
export function getCtsDocumentSymbols(content: string, _uri: string = "corpus.cex"): LspDocumentSymbol[] {
  const doc = parseCex(content);
  const symbols: LspDocumentSymbol[] = [];

  for (const block of doc.blocks) {
    const headerRange = rangeFromOffsets(content, block.startOffset, block.endOffset);
    const lastRec = block.records[block.records.length - 1];
    const blockEndOffset = lastRec ? lastRec.endOffset : block.endOffset;
    const blockRange = rangeFromOffsets(content, block.startOffset, blockEndOffset);

    const children: LspDocumentSymbol[] = [];
    for (const rec of block.records) {
      const firstField = rec.fields[0]?.trim() || "(empty)";
      if (
        (block.name.toLowerCase() === "ctscatalog" || block.name.toLowerCase() === "citecollections") &&
        firstField.toLowerCase() === "urn"
      ) {
        continue;
      }
      const recRange = rangeFromOffsets(content, rec.startOffset, rec.endOffset);
      const preview = rec.fields.length > 1 ? rec.fields[1]!.trim().slice(0, 48) : undefined;
      children.push({
        name: firstField,
        detail: preview,
        kind: block.name.toLowerCase() === "ctsdata" ? LspSymbolKind.String : LspSymbolKind.Property,
        range: recRange,
        selectionRange: recRange,
      });
    }

    symbols.push({
      name: block.rawHeader,
      detail: `${children.length} record(s)`,
      kind: LspSymbolKind.Namespace,
      range: blockRange,
      selectionRange: headerRange,
      children: children.length > 0 ? children : undefined,
    });
  }

  return symbols;
}

/**
 * Provides markdown hover documentation for CEX `#!` block headers and `urn:cts:` / `urn:cite2:` URNs.
 */
export function getCtsHover(content: string, position: LspPosition, _uri: string = "corpus.cex"): LspHover | undefined {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";
  const trimmed = lineText.trim();

  if (trimmed.startsWith("#!")) {
    const blockDoc = CEX_BLOCK_DOCS.find((b) => b.header.toLowerCase() === trimmed.toLowerCase());
    if (blockDoc) {
      return {
        range: {
          start: { line: position.line, character: 0 },
          end: { line: position.line, character: lineText.length },
        },
        contents: {
          kind: "markdown",
          value: `### CEX Block \`${blockDoc.header}\`\n- **Role**: ${blockDoc.detail}\n- ${blockDoc.doc}`,
        },
      };
    }
  }

  const hit = tokenAtPosition(content, position);
  if (!hit) return undefined;

  if (hit.token.startsWith("urn:cts:")) {
    const check = validateCtsUrn(hit.token, { requirePassage: false });
    if (check.valid && check.parsed) {
      const doc = parseCex(content);
      let passagePreview: string | undefined;
      for (const blk of doc.blocks) {
        if (blk.name.toLowerCase() === "ctsdata") {
          const match = blk.records.find((r) => r.fields[0]?.trim() === hit.token);
          if (match) {
            passagePreview = match.fields.slice(1).join("#").trim();
            break;
          }
        }
      }
      const linesMd = [
        `### CTS URN \`${hit.token}\``,
        `- **Namespace**: \`${check.parsed.namespace}\``,
        `- **Work Hierarchy**: \`${check.parsed.work}\``,
        `- **Passage**: \`${check.parsed.passage || "(work-level)"}\``,
      ];
      if (passagePreview) {
        linesMd.push(`- **Text**: ${passagePreview}`);
      }
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: linesMd.join("\n"),
        },
      };
    }
  }

  if (hit.token.startsWith("urn:cite2:")) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### CITE2 Object URN \`${hit.token}\`\nCanonical Identifier for Text/Image/Object collection resource.`,
      },
    };
  }

  return undefined;
}

/**
 * Provides LSP completion items for CEX block headers and CTS/CITE URNs in scope.
 */
export function getCtsCompletions(
  content: string,
  position: LspPosition,
  _uri: string = "corpus.cex",
): LspCompletionItem[] {
  const hit = tokenAtPosition(content, position);
  const prefix = hit ? hit.token.toLowerCase() : "";
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";
  const beforeCursor = lineText.slice(0, position.character).trimStart();

  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  if (beforeCursor.startsWith("#") || prefix === "") {
    for (const blk of CEX_BLOCK_DOCS) {
      if (prefix && !blk.header.toLowerCase().startsWith(prefix)) continue;
      seen.add(blk.header);
      items.push({
        label: blk.header,
        kind: 14,
        detail: blk.detail,
        documentation: blk.doc,
      });
    }
  }

  const doc = parseCex(content);
  for (const blk of doc.blocks) {
    for (const rec of blk.records) {
      for (const field of rec.fields) {
        const trimmed = field.trim();
        if (!trimmed.startsWith("urn:cts:") && !trimmed.startsWith("urn:cite2:")) continue;
        if (seen.has(trimmed) || (prefix && !trimmed.toLowerCase().startsWith(prefix))) continue;
        seen.add(trimmed);
        items.push({
          label: trimmed,
          kind: 21,
          detail: `URN from ${blk.rawHeader}`,
        });
      }
    }
  }

  if (!prefix || "urn:cts:".startsWith(prefix)) {
    items.push({
      label: "urn:cts:",
      kind: 15,
      detail: "Canonical Text Services URN prefix",
      insertText: "urn:cts:namespace:group.work.version:passage",
    });
  }

  return items;
}
