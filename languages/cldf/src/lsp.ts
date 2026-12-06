// SPDX-License-Identifier: AGPL-3.0-or-later

import { extractCldfTables, parseCldfJsonSpanned } from "./ast.js";
import { lintCldfSource } from "./lints.js";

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
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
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
  code: string | number;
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
  kind: number;
  detail: string;
  insertText?: string | undefined;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function offsetToPosition(lineStarts: number[], offset: number): LspPosition {
  const clamped = Math.max(0, offset);
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lineStarts[mid] ?? 0) <= clamped) lo = mid + 1;
    else hi = mid - 1;
  }
  const line = Math.max(0, hi);
  return { line, character: Math.max(0, clamped - (lineStarts[line] ?? 0)) };
}

function positionToOffset(lineStarts: number[], pos: LspPosition, textLength: number): number {
  const lineIdx = Math.max(0, Math.min(pos.line, lineStarts.length - 1));
  return Math.max(0, Math.min(textLength, (lineStarts[lineIdx] ?? 0) + Math.max(0, pos.character)));
}

function spanToRange(lineStarts: number[], startOffset: number, endOffset: number): LspRange {
  return {
    start: offsetToPosition(lineStarts, startOffset),
    end: offsetToPosition(lineStarts, Math.max(startOffset, endOffset)),
  };
}

/**
 * Validates CLDF metadata JSON source and returns LSP diagnostics.
 */
export function validateCldf(text: string): LspDiagnostic[] {
  const lineStarts = buildLineStarts(text);
  return lintCldfSource(text).map((d) => ({
    range: spanToRange(lineStarts, d.startOffset, d.endOffset),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "modelscript-cldf",
    message: d.message,
  }));
}

/**
 * Returns hierarchical LSP document symbols for CLDF tables, columns, and foreign keys.
 */
export function getCldfDocumentSymbols(text: string): LspDocumentSymbol[] {
  try {
    const lineStarts = buildLineStarts(text);
    const root = parseCldfJsonSpanned(text);
    const tables = extractCldfTables(root);
    return tables.map((t) => {
      const colSymbols: LspDocumentSymbol[] = t.columns.map((c) => {
        const r = spanToRange(lineStarts, c.span.startOffset, c.span.endOffset);
        return {
          name: c.name,
          detail: [c.datatype, c.propertyUrl].filter((x): x is string => Boolean(x)).join(" · "),
          kind: LspSymbolKind.Field,
          range: r,
          selectionRange: r,
        };
      });
      const fkSymbols: LspDocumentSymbol[] = t.foreignKeys.map((fk) => {
        const r = spanToRange(lineStarts, fk.span.startOffset, fk.span.endOffset);
        return {
          name: `FK(${fk.localColumns.join(", ")})`,
          detail: `-> ${fk.targetResource ?? "?"}(${fk.targetColumns.join(", ")})`,
          kind: LspSymbolKind.Interface,
          range: r,
          selectionRange: r,
        };
      });
      const tableRange = spanToRange(lineStarts, t.span.startOffset, t.span.endOffset);
      return {
        name: t.url || "(table)",
        detail: t.conformsTo ?? `${t.columns.length} columns`,
        kind: LspSymbolKind.Class,
        range: tableRange,
        selectionRange: tableRange,
        children: [...colSymbols, ...fkSymbols],
      };
    });
  } catch {
    return [];
  }
}

/**
 * Provides markdown hover documentation for CLDF metadata keys, tables, columns, and foreignKeys.
 */
export function getCldfHover(text: string, position: LspPosition): LspHover | undefined {
  try {
    const lineStarts = buildLineStarts(text);
    const offset = positionToOffset(lineStarts, position, text.length);
    const root = parseCldfJsonSpanned(text);
    if (root.kind !== "object") return undefined;

    const tables = extractCldfTables(root);
    for (const table of tables) {
      if (offset >= table.span.startOffset && offset <= table.span.endOffset) {
        for (const col of table.columns) {
          if (offset >= col.span.startOffset && offset <= col.span.endOffset) {
            return {
              contents: {
                kind: "markdown",
                value: `**CLDF Column \`${col.name}\`** (in \`${table.url}\`)\n- **Datatype:** \`${col.datatype ?? "string"}\`${col.propertyUrl ? `\n- **Property URL:** ${col.propertyUrl}` : ""}`,
              },
              range: spanToRange(lineStarts, col.span.startOffset, col.span.endOffset),
            };
          }
        }
        for (const fk of table.foreignKeys) {
          if (offset >= fk.span.startOffset && offset <= fk.span.endOffset) {
            return {
              contents: {
                kind: "markdown",
                value: `**CLDF Foreign Key**\n- **Local Columns:** \`${fk.localColumns.join(", ")}\`\n- **Target Table:** \`${fk.targetResource ?? "unknown"}\`\n- **Target Columns:** \`${fk.targetColumns.join(", ")}\``,
              },
              range: spanToRange(lineStarts, fk.span.startOffset, fk.span.endOffset),
            };
          }
        }
        return {
          contents: {
            kind: "markdown",
            value: `**CLDF Table \`${table.url}\`**\n- **Conforms To:** ${table.conformsTo ?? "Generic Table"}\n- **Columns:** ${table.columns.length}\n- **Foreign Keys:** ${table.foreignKeys.length}`,
          },
          range: spanToRange(lineStarts, table.span.startOffset, table.span.endOffset),
        };
      }
    }

    const ctxEntry = root.entries.get("@context");
    if (ctxEntry && offset >= ctxEntry.pairSpan.startOffset && offset <= ctxEntry.pairSpan.endOffset) {
      return {
        contents: {
          kind: "markdown",
          value:
            "**CSVW `@context`**\nMust reference `http://www.w3.org/ns/csvw` for CLDF Frictionless Table Schema compliance.",
        },
        range: spanToRange(lineStarts, ctxEntry.pairSpan.startOffset, ctxEntry.pairSpan.endOffset),
      };
    }

    const confEntry = root.entries.get("dc:conformsTo");
    if (confEntry && offset >= confEntry.pairSpan.startOffset && offset <= confEntry.pairSpan.endOffset) {
      return {
        contents: {
          kind: "markdown",
          value:
            "**CLDF Module (`dc:conformsTo`)**\nIdentifies the CLDF dataset module (e.g. `Wordlist`, `StructureDataset`, `Dictionary`, `ParallelText`).",
        },
        range: spanToRange(lineStarts, confEntry.pairSpan.startOffset, confEntry.pairSpan.endOffset),
      };
    }

    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Provides CLDF module URIs, schema snippets, and declared table URL completions.
 */
export function getCldfCompletions(text = "", _position?: LspPosition): LspCompletionItem[] {
  const items: LspCompletionItem[] = [
    {
      label: "http://www.w3.org/ns/csvw",
      kind: 15,
      detail: "Standard CSV on the Web @context URI",
    },
    {
      label: "http://cldf.clld.org/v1.0/terms.rdf#Wordlist",
      kind: 12,
      detail: "CLDF Wordlist module URI",
    },
    {
      label: "http://cldf.clld.org/v1.0/terms.rdf#StructureDataset",
      kind: 12,
      detail: "CLDF StructureDataset module URI",
    },
    {
      label: "http://cldf.clld.org/v1.0/terms.rdf#Dictionary",
      kind: 12,
      detail: "CLDF Dictionary module URI",
    },
    {
      label: "http://cldf.clld.org/v1.0/terms.rdf#ParallelText",
      kind: 12,
      detail: "CLDF ParallelText module URI",
    },
    {
      label: "foreignKeys",
      kind: 10,
      detail: "CSVW / CLDF table foreignKey reference block",
      insertText:
        '"foreignKeys": [\n  {\n    "columnReference": "Language_ID",\n    "reference": {\n      "resource": "languages.csv",\n      "columnReference": "ID"\n    }\n  }\n]',
    },
  ];

  if (text.trim().length > 0) {
    try {
      const root = parseCldfJsonSpanned(text);
      for (const table of extractCldfTables(root)) {
        if (table.url) {
          items.push({
            label: table.url,
            kind: 5,
            detail: `CLDF table (${table.columns.length} columns)`,
          });
        }
      }
    } catch {
      // Ignore parse errors during completion
    }
  }

  return items;
}
