// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  cstToEdtfDocument,
  parseEdtfSource,
  spanOf,
  type EdtfBoundAst,
  type EdtfDateAst,
  type EdtfDateOrBound,
  type EdtfDocumentAst,
  type GenericSyntaxNode,
} from "./ast.js";
import { EdtfErrorCode } from "./errors.js";

export interface EdtfLintDiagnostic {
  readonly code: number;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function maxDaysInMonth(year: number | null, month: number): number {
  if (month === 2) {
    if (year === null) return 29;
    return isLeapYear(year) ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function dateBoundsNumeric(date: EdtfDateAst): { min: number; max: number } | null {
  if (date.isLongYear) {
    const y = Number.parseInt(date.yearText, 10);
    if (!Number.isFinite(y)) return null;
    return { min: y * 10000 + 101, max: y * 10000 + 1231 };
  }
  const minYear = Number.parseInt(date.yearText.replace(/X/g, date.negative ? "9" : "0"), 10);
  const maxYear = Number.parseInt(date.yearText.replace(/X/g, date.negative ? "0" : "9"), 10);
  if (!Number.isFinite(minYear) || !Number.isFinite(maxYear)) return null;

  let minMonth = 1;
  let maxMonth = 12;
  if (date.monthText !== undefined) {
    if (!date.monthText.includes("X")) {
      const m = Number.parseInt(date.monthText, 10);
      minMonth = m;
      maxMonth = m;
    } else {
      minMonth = Math.max(1, Number.parseInt(date.monthText.replace(/X/g, "0"), 10));
      maxMonth = Math.min(12, Number.parseInt(date.monthText.replace(/X/g, "9"), 10));
    }
  }

  let minDay = 1;
  let maxDay = 31;
  if (date.dayText !== undefined) {
    if (!date.dayText.includes("X")) {
      const d = Number.parseInt(date.dayText, 10);
      minDay = d;
      maxDay = d;
    } else {
      minDay = Math.max(1, Number.parseInt(date.dayText.replace(/X/g, "0"), 10));
      maxDay = Math.min(31, Number.parseInt(date.dayText.replace(/X/g, "9"), 10));
    }
  }

  return {
    min: minYear * 10000 + minMonth * 100 + minDay,
    max: maxYear * 10000 + maxMonth * 100 + maxDay,
  };
}

function validateQualifiers(
  qualifiers: ReadonlyArray<{ raw: string; startOffset: number; endOffset: number }>,
  onBound: boolean,
  diagnostics: EdtfLintDiagnostic[],
): void {
  for (const q of qualifiers) {
    if (onBound || q.raw.length > 1 || !/^[?~%]$/.test(q.raw)) {
      diagnostics.push({
        code: EdtfErrorCode.MALFORMED_QUALIFIER.code,
        rule: EdtfErrorCode.MALFORMED_QUALIFIER.rule,
        severity: EdtfErrorCode.MALFORMED_QUALIFIER.severity,
        message: EdtfErrorCode.MALFORMED_QUALIFIER.message(q.raw),
        startOffset: q.startOffset,
        endOffset: q.endOffset,
      });
    }
  }
}

function validateDateNode(date: EdtfDateAst, diagnostics: EdtfLintDiagnostic[]): void {
  validateQualifiers(date.qualifiers, false, diagnostics);

  if (date.isLongYear) return;

  const knownYear = date.yearText.includes("X") ? null : Number.parseInt(date.yearText, 10);

  if (date.monthText !== undefined) {
    let knownMonth: number | null = null;
    let isSeason = false;
    if (!date.monthText.includes("X")) {
      const m = Number.parseInt(date.monthText, 10);
      const regularMonth = m >= 1 && m <= 12;
      const season = m >= 21 && m <= 24;
      if (!regularMonth && !season) {
        diagnostics.push({
          code: EdtfErrorCode.INVALID_MONTH.code,
          rule: EdtfErrorCode.INVALID_MONTH.rule,
          severity: EdtfErrorCode.INVALID_MONTH.severity,
          message: EdtfErrorCode.INVALID_MONTH.message(date.monthText),
          startOffset: date.startOffset,
          endOffset: date.endOffset,
        });
        return;
      }
      isSeason = season;
      knownMonth = m;
    }

    if (date.dayText !== undefined) {
      if (isSeason) {
        diagnostics.push({
          code: EdtfErrorCode.INVALID_DAY.code,
          rule: EdtfErrorCode.INVALID_DAY.rule,
          severity: EdtfErrorCode.INVALID_DAY.severity,
          message: EdtfErrorCode.INVALID_DAY.message(date.dayText, date.raw),
          startOffset: date.startOffset,
          endOffset: date.endOffset,
        });
        return;
      }
      if (!date.dayText.includes("X")) {
        const d = Number.parseInt(date.dayText, 10);
        const maxDay = knownMonth !== null ? maxDaysInMonth(knownYear, knownMonth) : 31;
        if (d < 1 || d > maxDay) {
          diagnostics.push({
            code: EdtfErrorCode.INVALID_DAY.code,
            rule: EdtfErrorCode.INVALID_DAY.rule,
            severity: EdtfErrorCode.INVALID_DAY.severity,
            message: EdtfErrorCode.INVALID_DAY.message(date.dayText, date.raw),
            startOffset: date.startOffset,
            endOffset: date.endOffset,
          });
        }
      }
    }
  }
}

function validateBoundOrDate(item: EdtfDateOrBound, diagnostics: EdtfLintDiagnostic[]): void {
  if (item.kind === "date") {
    validateDateNode(item, diagnostics);
  } else {
    validateQualifiers((item as EdtfBoundAst).qualifiers, true, diagnostics);
  }
}

function validateIntervalBounds(
  start: EdtfDateOrBound,
  end: EdtfDateOrBound,
  startOffset: number,
  endOffset: number,
  diagnostics: EdtfLintDiagnostic[],
): void {
  if (start.kind === "date" && end.kind === "date") {
    const sNum = dateBoundsNumeric(start);
    const eNum = dateBoundsNumeric(end);
    if (sNum && eNum && sNum.min > eNum.max) {
      diagnostics.push({
        code: EdtfErrorCode.INVERTED_INTERVAL.code,
        rule: EdtfErrorCode.INVERTED_INTERVAL.rule,
        severity: EdtfErrorCode.INVERTED_INTERVAL.severity,
        message: EdtfErrorCode.INVERTED_INTERVAL.message(start.raw, end.raw),
        startOffset,
        endOffset,
      });
    }
  }
}

/**
 * Runs static chronological lints over a parsed `EdtfDocumentAst`.
 */
export function lintEdtfModel(doc: EdtfDocumentAst): EdtfLintDiagnostic[] {
  const diagnostics: EdtfLintDiagnostic[] = [];

  for (const err of doc.parseErrors) {
    diagnostics.push({
      code: EdtfErrorCode.PARSE_ERROR.code,
      rule: EdtfErrorCode.PARSE_ERROR.rule,
      severity: EdtfErrorCode.PARSE_ERROR.severity,
      message: err.message,
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  for (const item of doc.items) {
    if (item.kind === "date") {
      validateDateNode(item, diagnostics);
    } else if (item.kind === "interval") {
      validateBoundOrDate(item.start, diagnostics);
      validateBoundOrDate(item.end, diagnostics);
      validateIntervalBounds(item.start, item.end, item.startOffset, item.endOffset, diagnostics);
    } else {
      for (const m of item.members) {
        if (m.kind === "date") {
          validateDateNode(m, diagnostics);
        } else {
          validateBoundOrDate(m.start, diagnostics);
          validateBoundOrDate(m.end, diagnostics);
          validateIntervalBounds(m.start, m.end, m.startOffset, m.endOffset, diagnostics);
        }
      }
    }
  }

  return diagnostics;
}

/**
 * Runs static chronological lints over a parsed `@modelscript/edtf` WASM GLR CST:
 * - `E1001`: EDTF syntax error
 * - `E2001`: Inverted interval (`start > end`)
 * - `E3001`: Invalid month (`< 01` or `> 12`, excluding seasons `21`–`24`)
 * - `E3002`: Invalid day for month/year
 * - `E3003`: Malformed qualifiers
 */
export function lintEdtfDocument(rootNode: GenericSyntaxNode, sourceText?: string): EdtfLintDiagnostic[] {
  const doc = cstToEdtfDocument(rootNode, sourceText);
  const diagnostics = lintEdtfModel(doc);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === EdtfErrorCode.PARSE_ERROR.code)) {
    diagnostics.unshift({
      code: EdtfErrorCode.PARSE_ERROR.code,
      rule: EdtfErrorCode.PARSE_ERROR.rule,
      severity: EdtfErrorCode.PARSE_ERROR.severity,
      message: "EDTF syntax error in expression.",
      ...spanOf(rootNode),
    });
  }

  return diagnostics;
}

/**
 * Convenience wrapper that parses raw `.edtf` source and runs `lintEdtfModel`.
 */
export function lintEdtfSource(source: string): EdtfLintDiagnostic[] {
  return lintEdtfModel(parseEdtfSource(source));
}
