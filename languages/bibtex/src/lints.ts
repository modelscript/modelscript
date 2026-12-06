// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BUILTIN_BIBTEX_MACROS,
  buildMacroTable,
  cstToBibtexDatabase,
  parseBibtexSource,
  resolveFieldValue,
  spanOf,
  type BibtexDatabase,
  type GenericSyntaxNode,
} from "./ast.js";
import { BibtexErrorCode } from "./errors.js";

export interface BibtexLintDiagnostic {
  readonly code: number;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface BibtexLintOptions {
  /** Additional pre-defined `@string` macro names (case-insensitive). */
  extraMacros?: readonly string[] | undefined;
}

const REQUIRED_FIELDS_BY_TYPE: Readonly<Record<string, ReadonlyArray<readonly string[]>>> = {
  article: [["author"], ["title"], ["journal"], ["year"]],
  book: [["author", "editor"], ["title"], ["publisher"], ["year"]],
  inproceedings: [["author"], ["title"], ["booktitle"], ["year"]],
  conference: [["author"], ["title"], ["booktitle"], ["year"]],
  manuscript: [["title"]],
};

const DATE_FIELDS = new Set(["date", "urldate", "origdate", "eventdate"]);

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

function isValidEdtfSingleDate(raw: string): boolean {
  const s = raw.trim();
  if (!s || s === "..") return true;
  // Strip optional leading/trailing Level 1/2 qualifiers ?, ~, %
  const stripped = s.replace(/^[?~%]/, "").replace(/[?~%]$/, "");
  if (/[?~%]/.test(stripped.replace(/(\d)[?~%](?=-)/g, "$1"))) {
    // Allow component-level qualifier before '-' but disallow stacked ?? or ?~
    if (/[?~%]{2}/.test(s)) return false;
  }
  if (/[?~%]{2}/.test(s)) return false;

  // Match optional BCE '-', 4-char year (digits or X), optional -MM, optional -DD
  const clean = stripped.replace(/[?~%]/g, "");
  const m = /^(-?[0-9X]{4})(?:-([0-9X]{2})(?:-([0-9X]{2}))?)?(?:T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(
    clean,
  );
  if (!m) {
    // Also accept ISO 8601-2 long years Y-170000 / Y170000
    return /^Y-?\d{5,}$/.test(clean);
  }
  const yearStr = m[1]!;
  const monthStr = m[2];
  const dayStr = m[3];

  const yearNum = yearStr.includes("X") ? null : Number.parseInt(yearStr, 10);
  if (monthStr !== undefined) {
    if (!monthStr.includes("X")) {
      const monthNum = Number.parseInt(monthStr, 10);
      const isRegularMonth = monthNum >= 1 && monthNum <= 12;
      const isSeason = monthNum >= 21 && monthNum <= 24;
      if (!isRegularMonth && !isSeason) return false;
      if (isSeason && dayStr !== undefined) return false;
      if (dayStr !== undefined && !dayStr.includes("X")) {
        const dayNum = Number.parseInt(dayStr, 10);
        if (dayNum < 1 || dayNum > maxDaysInMonth(yearNum, monthNum)) return false;
      }
    } else if (dayStr !== undefined && !dayStr.includes("X")) {
      const dayNum = Number.parseInt(dayStr, 10);
      if (dayNum < 1 || dayNum > 31) return false;
    }
  }
  return true;
}

function compareEdtfBound(raw: string): number | null {
  const clean = raw.trim().replace(/[?~%]/g, "");
  if (!clean || clean === "..") return null;
  const m = /^(-?\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(clean);
  if (!m) return null;
  const y = Number.parseInt(m[1]!, 10);
  const mo = m[2] ? Number.parseInt(m[2], 10) : 1;
  const d = m[3] ? Number.parseInt(m[3], 10) : 1;
  return y * 10000 + mo * 100 + d;
}

function isValidEdtfExpression(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;

  // Set [...] or List {...}
  if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return false;
    const items = inner.split(",").map((p) => p.trim());
    return items.every((item) => {
      if (item.includes("..")) {
        const [a, b, ...rest] = item.split("..");
        if (rest.length > 0) return false;
        if (a && !isValidEdtfSingleDate(a)) return false;
        if (b && !isValidEdtfSingleDate(b)) return false;
        const ca = a ? compareEdtfBound(a) : null;
        const cb = b ? compareEdtfBound(b) : null;
        if (ca !== null && cb !== null && ca > cb) return false;
        return Boolean(a || b);
      }
      return isValidEdtfSingleDate(item);
    });
  }

  // Interval a/b
  if (trimmed.includes("/")) {
    const parts = trimmed.split("/");
    if (parts.length !== 2) return false;
    const [startRaw, endRaw] = parts as [string, string];
    if (!isValidEdtfSingleDate(startRaw) || !isValidEdtfSingleDate(endRaw)) return false;
    const ca = compareEdtfBound(startRaw);
    const cb = compareEdtfBound(endRaw);
    if (ca !== null && cb !== null && ca > cb) return false;
    return true;
  }

  return isValidEdtfSingleDate(trimmed);
}

function isValidYearValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^-?\d{1,5}$/.test(trimmed)) return true;
  return isValidEdtfExpression(trimmed);
}

/**
 * Runs static semantic lints over a parsed `BibtexDatabase` AST.
 */
export function lintBibtexModel(db: BibtexDatabase, options: BibtexLintOptions = {}): BibtexLintDiagnostic[] {
  const diagnostics: BibtexLintDiagnostic[] = [];

  for (const err of db.parseErrors) {
    diagnostics.push({
      code: BibtexErrorCode.PARSE_ERROR.code,
      rule: BibtexErrorCode.PARSE_ERROR.rule,
      severity: BibtexErrorCode.PARSE_ERROR.severity,
      message: err.message,
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  const definedMacros = new Set<string>(Object.keys(BUILTIN_BIBTEX_MACROS));
  if (options.extraMacros) {
    for (const m of options.extraMacros) {
      definedMacros.add(m.toLowerCase());
    }
  }
  for (const s of db.strings) {
    for (const p of s.parts) {
      if (p.kind === "macro" && !definedMacros.has(p.text.toLowerCase())) {
        diagnostics.push({
          code: BibtexErrorCode.UNDEFINED_MACRO.code,
          rule: BibtexErrorCode.UNDEFINED_MACRO.rule,
          severity: BibtexErrorCode.UNDEFINED_MACRO.severity,
          message: BibtexErrorCode.UNDEFINED_MACRO.message(p.text, s.name),
          startOffset: p.startOffset,
          endOffset: p.endOffset,
        });
      }
    }
    definedMacros.add(s.normalizedName);
  }

  const macroTable = buildMacroTable(db);
  const seenKeys = new Set<string>();

  for (const entry of db.entries) {
    const normKey = entry.key.toLowerCase();
    if (normKey.length > 0) {
      if (seenKeys.has(normKey)) {
        diagnostics.push({
          code: BibtexErrorCode.DUPLICATE_CITATION_KEY.code,
          rule: BibtexErrorCode.DUPLICATE_CITATION_KEY.rule,
          severity: BibtexErrorCode.DUPLICATE_CITATION_KEY.severity,
          message: BibtexErrorCode.DUPLICATE_CITATION_KEY.message(entry.key),
          startOffset: entry.keyStartOffset,
          endOffset: entry.keyEndOffset,
        });
      } else {
        seenKeys.add(normKey);
      }
    }

    const presentFields = new Set<string>();
    for (const field of entry.fields) {
      presentFields.add(field.normalizedName);

      // Check undefined @string macro references
      for (const part of field.parts) {
        if (part.kind === "macro" && !definedMacros.has(part.text.toLowerCase())) {
          diagnostics.push({
            code: BibtexErrorCode.UNDEFINED_MACRO.code,
            rule: BibtexErrorCode.UNDEFINED_MACRO.rule,
            severity: BibtexErrorCode.UNDEFINED_MACRO.severity,
            message: BibtexErrorCode.UNDEFINED_MACRO.message(part.text, field.name),
            startOffset: part.startOffset,
            endOffset: part.endOffset,
          });
        }
      }

      const resolvedVal = resolveFieldValue(field.parts, macroTable);
      if (field.normalizedName === "year") {
        if (!isValidYearValue(resolvedVal)) {
          diagnostics.push({
            code: BibtexErrorCode.INVALID_YEAR_OR_EDTF.code,
            rule: BibtexErrorCode.INVALID_YEAR_OR_EDTF.rule,
            severity: BibtexErrorCode.INVALID_YEAR_OR_EDTF.severity,
            message: BibtexErrorCode.INVALID_YEAR_OR_EDTF.message(field.name, resolvedVal),
            startOffset: field.valueStartOffset,
            endOffset: field.valueEndOffset,
          });
        }
      } else if (DATE_FIELDS.has(field.normalizedName)) {
        if (!isValidEdtfExpression(resolvedVal)) {
          diagnostics.push({
            code: BibtexErrorCode.INVALID_YEAR_OR_EDTF.code,
            rule: BibtexErrorCode.INVALID_YEAR_OR_EDTF.rule,
            severity: BibtexErrorCode.INVALID_YEAR_OR_EDTF.severity,
            message: BibtexErrorCode.INVALID_YEAR_OR_EDTF.message(field.name, resolvedVal),
            startOffset: field.valueStartOffset,
            endOffset: field.valueEndOffset,
          });
        }
      }
    }

    const requiredGroups = REQUIRED_FIELDS_BY_TYPE[entry.normalizedType];
    if (requiredGroups) {
      for (const group of requiredGroups) {
        if (!group.some((reqName) => presentFields.has(reqName))) {
          diagnostics.push({
            code: BibtexErrorCode.MISSING_REQUIRED_FIELD.code,
            rule: BibtexErrorCode.MISSING_REQUIRED_FIELD.rule,
            severity: BibtexErrorCode.MISSING_REQUIRED_FIELD.severity,
            message: BibtexErrorCode.MISSING_REQUIRED_FIELD.message(entry.key, entry.entryType, group.join("|")),
            startOffset: entry.startOffset,
            endOffset: entry.keyEndOffset,
          });
        }
      }
    }
  }

  return diagnostics;
}

/**
 * Runs static semantic lints over a parsed `@modelscript/bibtex` WASM GLR CST:
 * - `B1001`: BibTeX syntax error
 * - `B2001`: Duplicate citation key
 * - `B2002`: Undefined `@string` macro reference
 * - `B3001`: Missing required field for entry type
 * - `B3002`: Invalid `year` or EDTF `date` field value
 */
export function lintBibtexDocument(
  rootNode: GenericSyntaxNode,
  sourceText?: string,
  options: BibtexLintOptions = {},
): BibtexLintDiagnostic[] {
  const db = cstToBibtexDatabase(rootNode, sourceText);
  const diagnostics = lintBibtexModel(db, options);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === BibtexErrorCode.PARSE_ERROR.code)) {
    diagnostics.unshift({
      code: BibtexErrorCode.PARSE_ERROR.code,
      rule: BibtexErrorCode.PARSE_ERROR.rule,
      severity: BibtexErrorCode.PARSE_ERROR.severity,
      message: "BibTeX syntax error in document.",
      ...spanOf(rootNode),
    });
  }

  return diagnostics;
}

/**
 * Convenience wrapper that parses raw `.bib` source and runs `lintBibtexModel`.
 */
export function lintBibtexSource(source: string, options: BibtexLintOptions = {}): BibtexLintDiagnostic[] {
  return lintBibtexModel(parseBibtexSource(source), options);
}
