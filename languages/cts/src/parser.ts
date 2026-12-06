// SPDX-License-Identifier: AGPL-3.0-or-later

import { CtsErrorCode } from "./errors.js";

export const KNOWN_CEX_BLOCKS = new Set([
  "cexversion",
  "citelibrary",
  "ctsdata",
  "ctscatalog",
  "citecollections",
  "citeproperties",
  "citedata",
  "citerelationset",
  "datamodels",
  "imagedata",
  "relations",
]);

export interface CexFieldSpan {
  readonly value: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface CexRecord {
  readonly fields: readonly string[];
  readonly fieldSpans: readonly CexFieldSpan[];
  readonly rawText: string;
  readonly line: number;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface CexBlock {
  readonly name: string;
  readonly rawHeader: string;
  readonly line: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly records: CexRecord[];
}

export interface CexParseDiagnostic {
  readonly code: number;
  readonly id: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface CexDocument {
  readonly blocks: readonly CexBlock[];
  readonly preambleRecords: readonly CexRecord[];
  readonly diagnostics: readonly CexParseDiagnostic[];
}

function splitHashFields(rawLine: string, lineStartOffset: number): { fields: string[]; fieldSpans: CexFieldSpan[] } {
  const fields: string[] = [];
  const fieldSpans: CexFieldSpan[] = [];
  let segStart = 0;
  for (let i = 0; i <= rawLine.length; i++) {
    if (i === rawLine.length || rawLine[i] === "#") {
      const value = rawLine.slice(segStart, i);
      fields.push(value);
      fieldSpans.push({
        value,
        startOffset: lineStartOffset + segStart,
        endOffset: lineStartOffset + i,
      });
      segStart = i + 1;
    }
  }
  return { fields, fieldSpans };
}

/**
 * Lossless line-oriented parser for CITE/CTS Exchange (`.cex`) documents.
 */
export function parseCex(source: string): CexDocument {
  const blocks: CexBlock[] = [];
  const preambleRecords: CexRecord[] = [];
  const diagnostics: CexParseDiagnostic[] = [];

  let currentBlock: CexBlock | null = null;
  let offset = 0;
  let lineNum = 1;

  while (offset <= source.length) {
    const nlIdx = source.indexOf("\n", offset);
    const lineEnd = nlIdx === -1 ? source.length : nlIdx;
    const rawWithCr = source.slice(offset, lineEnd);
    const rawLine = rawWithCr.endsWith("\r") ? rawWithCr.slice(0, -1) : rawWithCr;
    const trimmed = rawLine.trim();

    if (trimmed.length > 0 && !trimmed.startsWith("//")) {
      if (trimmed.startsWith("#!")) {
        const leadingSpaces = rawLine.length - rawLine.trimStart().length;
        const headerStart = offset + leadingSpaces;
        const headerEnd = headerStart + trimmed.length;
        const blockName = trimmed.slice(2).trim();
        if (!/^[A-Za-z0-9_-]+$/.test(blockName)) {
          diagnostics.push({
            code: CtsErrorCode.SYNTAX_ERROR.code,
            id: CtsErrorCode.SYNTAX_ERROR.id,
            rule: CtsErrorCode.SYNTAX_ERROR.rule,
            severity: CtsErrorCode.SYNTAX_ERROR.severity,
            message: CtsErrorCode.SYNTAX_ERROR.message(`invalid block header '${trimmed}'`),
            startOffset: headerStart,
            endOffset: headerEnd,
          });
        } else {
          currentBlock = {
            name: blockName,
            rawHeader: trimmed,
            line: lineNum,
            startOffset: headerStart,
            endOffset: headerEnd,
            records: [],
          };
          blocks.push(currentBlock);
        }
      } else if (trimmed.startsWith("#")) {
        diagnostics.push({
          code: CtsErrorCode.SYNTAX_ERROR.code,
          id: CtsErrorCode.SYNTAX_ERROR.id,
          rule: CtsErrorCode.SYNTAX_ERROR.rule,
          severity: CtsErrorCode.SYNTAX_ERROR.severity,
          message: CtsErrorCode.SYNTAX_ERROR.message(
            `unexpected '#' line '${trimmed.slice(0, 32)}' (block headers must start with '#!')`,
          ),
          startOffset: offset,
          endOffset: offset + rawLine.length,
        });
      } else {
        const { fields, fieldSpans } = splitHashFields(rawLine, offset);
        const rec: CexRecord = {
          fields,
          fieldSpans,
          rawText: rawLine,
          line: lineNum,
          startOffset: offset,
          endOffset: offset + rawLine.length,
        };
        if (currentBlock) {
          currentBlock.records.push(rec);
        } else {
          preambleRecords.push(rec);
        }
      }
    }

    if (nlIdx === -1) break;
    offset = nlIdx + 1;
    lineNum++;
  }

  return { blocks, preambleRecords, diagnostics };
}
