// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for CLDF Frictionless Table Schema (`@modelscript/cldf`). */
export const CldfErrorCode = {
  PARSE_ERROR: {
    code: "CLDF1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `CLDF JSON syntax error near '${snippet}'.`,
  },
  MISSING_CONTEXT: {
    code: "CLDF2001",
    rule: "missing-context",
    severity: "error" as const,
    message: (detail: string) => `CLDF '@context' error: ${detail}`,
  },
  MISSING_CONFORMS_TO: {
    code: "CLDF2002",
    rule: "missing-conforms-to",
    severity: "error" as const,
    message: (detail: string) => `CLDF 'dc:conformsTo' error: ${detail}`,
  },
  MISSING_TABLES: {
    code: "CLDF2003",
    rule: "missing-tables",
    severity: "error" as const,
    message: () => "CLDF metadata is missing required 'tables' array property.",
  },
  INVALID_FOREIGN_KEY: {
    code: "CLDF3001",
    rule: "invalid-foreign-key",
    severity: "error" as const,
    message: (detail: string) => `Invalid CLDF foreignKeys reference: ${detail}`,
  },
} as const;
