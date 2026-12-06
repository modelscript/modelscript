// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for BibTeX / BibLaTeX (`@modelscript/bibtex`). */
export const BibtexErrorCode = {
  PARSE_ERROR: {
    code: 1001,
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `BibTeX syntax error near '${snippet}'.`,
  },
  DUPLICATE_CITATION_KEY: {
    code: 2001,
    rule: "duplicate-citation-key",
    severity: "error" as const,
    message: (key: string) => `Duplicate citation key '${key}'.`,
  },
  UNDEFINED_MACRO: {
    code: 2002,
    rule: "undefined-macro",
    severity: "error" as const,
    message: (macroName: string, fieldName: string) =>
      `Undefined @string macro '${macroName}' referenced in field '${fieldName}'.`,
  },
  MISSING_REQUIRED_FIELD: {
    code: 3001,
    rule: "missing-required-field",
    severity: "error" as const,
    message: (key: string, entryType: string, fieldDesc: string) =>
      `Entry '${key}' of type @${entryType} is missing required field '${fieldDesc}'.`,
  },
  INVALID_YEAR_OR_EDTF: {
    code: 3002,
    rule: "invalid-year-or-edtf",
    severity: "error" as const,
    message: (fieldName: string, value: string) =>
      `Invalid ${fieldName} value '${value}'; expected a valid year or ISO 8601-2 EDTF expression.`,
  },
};
