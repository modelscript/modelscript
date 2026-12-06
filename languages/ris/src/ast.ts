// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CST traversal helpers and RIS bibliographic record AST representation.
 */

export interface GenericSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: GenericSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => GenericSyntaxNode | null) | undefined;
}

export const RIS_REFERENCE_TYPES = [
  "ABST",
  "ADVS",
  "AGGR",
  "ANCIENT",
  "ART",
  "BILL",
  "BLOG",
  "BOOK",
  "CASE",
  "CHAP",
  "CHART",
  "CLSWK",
  "COMP",
  "CONF",
  "CPAPER",
  "CTLG",
  "DATA",
  "DBASE",
  "DICT",
  "EBOOK",
  "ECHAP",
  "EDBOOK",
  "EJOUR",
  "ELEC",
  "ENCYC",
  "EQUA",
  "FIGURE",
  "GEN",
  "GOVDOC",
  "GRANT",
  "HEAR",
  "ICOMM",
  "INPR",
  "JFULL",
  "JOUR",
  "LEGAL",
  "MANSCPT",
  "MAP",
  "MGZN",
  "MPCT",
  "MULTI",
  "MUSIC",
  "NEWS",
  "PAMP",
  "PAT",
  "PCOMM",
  "RPRT",
  "SER",
  "SLIDE",
  "SOUND",
  "STAND",
  "STAT",
  "THES",
  "UNBILL",
  "UNPB",
  "VIDEO",
] as const;

export interface RisTagField {
  readonly tag: string;
  readonly value: string;
  readonly line: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly valueStartOffset: number;
  readonly valueEndOffset: number;
}

export interface RisRecord {
  readonly refType?: string | undefined;
  readonly hasTy: boolean;
  readonly hasEr: boolean;
  readonly fields: readonly RisTagField[];
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface RisMalformedLine {
  readonly line: number;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface RisDatabase {
  readonly records: readonly RisRecord[];
  readonly malformedLines: readonly RisMalformedLine[];
  readonly parseErrors: ReadonlyArray<{ message: string; startOffset: number; endOffset: number }>;
}

export function getChildren(node: GenericSyntaxNode): GenericSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: GenericSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

export function spanOf(node: GenericSyntaxNode): { startOffset: number; endOffset: number } {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

export function getText(node: GenericSyntaxNode, sourceText?: string): string {
  if (node.text !== undefined) return node.text;
  const { startOffset, endOffset } = spanOf(node);
  if (sourceText !== undefined && endOffset >= startOffset) {
    return sourceText.slice(startOffset, endOffset);
  }
  return getChildren(node)
    .map((c) => getText(c, sourceText))
    .join("");
}

function groupFieldsIntoRecords(fields: readonly RisTagField[]): RisRecord[] {
  const records: RisRecord[] = [];
  let current: {
    refType?: string | undefined;
    hasTy: boolean;
    fields: RisTagField[];
    startOffset: number;
  } | null = null;

  for (const field of fields) {
    if (field.tag === "TY") {
      if (current) {
        const last = current.fields[current.fields.length - 1]!;
        records.push({
          refType: current.refType,
          hasTy: current.hasTy,
          hasEr: false,
          fields: current.fields,
          startOffset: current.startOffset,
          endOffset: last.endOffset,
        });
      }
      current = {
        refType: field.value || undefined,
        hasTy: true,
        fields: [field],
        startOffset: field.startOffset,
      };
      continue;
    }

    if (field.tag === "ER") {
      if (current) {
        current.fields.push(field);
        records.push({
          refType: current.refType,
          hasTy: current.hasTy,
          hasEr: true,
          fields: current.fields,
          startOffset: current.startOffset,
          endOffset: field.endOffset,
        });
        current = null;
      } else {
        records.push({
          refType: undefined,
          hasTy: false,
          hasEr: true,
          fields: [field],
          startOffset: field.startOffset,
          endOffset: field.endOffset,
        });
      }
      continue;
    }

    if (!current) {
      current = {
        refType: undefined,
        hasTy: false,
        fields: [field],
        startOffset: field.startOffset,
      };
    } else {
      current.fields.push(field);
    }
  }

  if (current) {
    const last = current.fields[current.fields.length - 1]!;
    records.push({
      refType: current.refType,
      hasTy: current.hasTy,
      hasEr: false,
      fields: current.fields,
      startOffset: current.startOffset,
      endOffset: last.endOffset,
    });
  }

  return records;
}

function lineNumberAtOffset(source: string, offset: number): number {
  let line = 0;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Converts a parsed `@modelscript/ris` WASM GLR CST into a `RisDatabase`.
 */
export function cstToRisDatabase(rootNode: GenericSyntaxNode, sourceText?: string): RisDatabase {
  const fields: RisTagField[] = [];
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];

  const walk = (node: GenericSyntaxNode): void => {
    if (node.type === "ERROR" || node.isError) {
      const sp = spanOf(node);
      parseErrors.push({
        message: `RIS syntax error near '${getText(node, sourceText).slice(0, 32)}'.`,
        ...sp,
      });
      return;
    }
    if (node.type === "TagLine") {
      const sp = spanOf(node);
      const rawLine = getText(node, sourceText);
      const tag = rawLine.slice(0, 2);
      const valueStartOffset = Math.min(sp.endOffset, sp.startOffset + 6);
      const value = rawLine.length > 5 ? rawLine.slice(5).trim() : "";
      fields.push({
        tag,
        value,
        line: sourceText !== undefined ? lineNumberAtOffset(sourceText, sp.startOffset) : 0,
        startOffset: sp.startOffset,
        endOffset: sp.endOffset,
        valueStartOffset,
        valueEndOffset: sp.endOffset,
      });
      return;
    }
    for (const c of getChildren(node)) walk(c);
  };

  walk(rootNode);
  return {
    records: groupFieldsIntoRecords(fields),
    malformedLines: [],
    parseErrors,
  };
}

/**
 * Lossless pure-TS RIS parser preserving exact offsets and malformed line diagnostics.
 */
export function parseRisSource(source: string): RisDatabase {
  const fields: RisTagField[] = [];
  const malformedLines: RisMalformedLine[] = [];

  const len = source.length;
  let pos = 0;
  let lineIdx = 0;

  while (pos <= len) {
    if (pos === len) break;
    const nl = source.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    const rawLine = source.slice(pos, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const trimmedEnd = pos + line.length;

    if (line.trim().length > 0) {
      if (line === "ER  -") {
        fields.push({
          tag: "ER",
          value: "",
          line: lineIdx,
          startOffset: pos,
          endOffset: trimmedEnd,
          valueStartOffset: trimmedEnd,
          valueEndOffset: trimmedEnd,
        });
      } else if (/^[A-Z0-9]{2} {2}- /.test(line)) {
        const tag = line.slice(0, 2);
        const value = line.slice(6).trim();
        fields.push({
          tag,
          value,
          line: lineIdx,
          startOffset: pos,
          endOffset: trimmedEnd,
          valueStartOffset: Math.min(trimmedEnd, pos + 6),
          valueEndOffset: trimmedEnd,
        });
      } else {
        malformedLines.push({
          line: lineIdx,
          text: line,
          startOffset: pos,
          endOffset: trimmedEnd,
        });
      }
    }

    if (nl === -1) break;
    pos = nl + 1;
    lineIdx++;
  }

  return {
    records: groupFieldsIntoRecords(fields),
    malformedLines,
    parseErrors: [],
  };
}
