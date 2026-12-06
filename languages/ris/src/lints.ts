// SPDX-License-Identifier: AGPL-3.0-or-later

import { cstToRisDatabase, parseRisSource, type GenericSyntaxNode, type RisDatabase } from "./ast.js";
import { RisErrorCode } from "./errors.js";

export interface RisLintDiagnostic {
  readonly code: number;
  readonly id: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

/**
 * Validates a RIS publication year / date tag (`PY` or `Y1`) value.
 * Expected format: `YYYY` or `YYYY/MM/DD/other` (empty month/day segments permitted).
 */
export function isValidRisYearValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return false;
  const parts = trimmed.split("/");
  const yearPart = parts[0] ?? "";
  if (!/^\d{4}$/.test(yearPart)) return false;

  const monthPart = parts[1];
  if (monthPart !== undefined && monthPart !== "") {
    if (!/^\d{1,2}$/.test(monthPart)) return false;
    const month = Number.parseInt(monthPart, 10);
    if (month < 1 || month > 12) return false;
  }

  const dayPart = parts[2];
  if (dayPart !== undefined && dayPart !== "") {
    if (!/^\d{1,2}$/.test(dayPart)) return false;
    const day = Number.parseInt(dayPart, 10);
    if (day < 1 || day > 31) return false;
  }

  return true;
}

/**
 * Core semantic linter operating on a `RisDatabase`.
 */
export function lintRisDatabase(db: RisDatabase): RisLintDiagnostic[] {
  const diagnostics: RisLintDiagnostic[] = [];

  for (const err of db.parseErrors) {
    diagnostics.push({
      code: RisErrorCode.PARSE_ERROR.code,
      id: RisErrorCode.PARSE_ERROR.id,
      rule: RisErrorCode.PARSE_ERROR.rule,
      severity: RisErrorCode.PARSE_ERROR.severity,
      message: err.message,
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  for (const bad of db.malformedLines) {
    diagnostics.push({
      code: RisErrorCode.MALFORMED_TAG_LINE.code,
      id: RisErrorCode.MALFORMED_TAG_LINE.id,
      rule: RisErrorCode.MALFORMED_TAG_LINE.rule,
      severity: RisErrorCode.MALFORMED_TAG_LINE.severity,
      message: RisErrorCode.MALFORMED_TAG_LINE.message(bad.text),
      startOffset: bad.startOffset,
      endOffset: bad.endOffset,
    });
  }

  for (const rec of db.records) {
    if (!rec.hasTy) {
      const firstField = rec.fields[0];
      diagnostics.push({
        code: RisErrorCode.MISSING_TY.code,
        id: RisErrorCode.MISSING_TY.id,
        rule: RisErrorCode.MISSING_TY.rule,
        severity: RisErrorCode.MISSING_TY.severity,
        message: RisErrorCode.MISSING_TY.message(),
        startOffset: firstField ? firstField.startOffset : rec.startOffset,
        endOffset: firstField ? firstField.endOffset : rec.endOffset,
      });
    }

    if (!rec.hasEr) {
      const lastField = rec.fields[rec.fields.length - 1];
      diagnostics.push({
        code: RisErrorCode.MISSING_ER.code,
        id: RisErrorCode.MISSING_ER.id,
        rule: RisErrorCode.MISSING_ER.rule,
        severity: RisErrorCode.MISSING_ER.severity,
        message: RisErrorCode.MISSING_ER.message(rec.refType),
        startOffset: lastField ? lastField.startOffset : rec.startOffset,
        endOffset: lastField ? lastField.endOffset : rec.endOffset,
      });
    }

    for (const field of rec.fields) {
      if ((field.tag === "PY" || field.tag === "Y1") && !isValidRisYearValue(field.value)) {
        diagnostics.push({
          code: RisErrorCode.INVALID_YEAR.code,
          id: RisErrorCode.INVALID_YEAR.id,
          rule: RisErrorCode.INVALID_YEAR.rule,
          severity: RisErrorCode.INVALID_YEAR.severity,
          message: RisErrorCode.INVALID_YEAR.message(field.tag, field.value),
          startOffset: field.startOffset,
          endOffset: field.endOffset,
        });
      }
    }
  }

  return diagnostics;
}

/**
 * Lints a parsed `@modelscript/ris` WASM GLR CST root node.
 */
export function lintRisDocument(rootNode: GenericSyntaxNode, sourceText?: string): RisLintDiagnostic[] {
  const cstDb = cstToRisDatabase(rootNode, sourceText);
  if (sourceText !== undefined) {
    const srcDb = parseRisSource(sourceText);
    if (srcDb.malformedLines.length > 0 && cstDb.parseErrors.length === 0) {
      return lintRisDatabase(srcDb);
    }
  }
  return lintRisDatabase(cstDb);
}

/**
 * Parses and lints raw RIS source text.
 */
export function lintRisSource(sourceText: string): RisLintDiagnostic[] {
  return lintRisDatabase(parseRisSource(sourceText));
}
