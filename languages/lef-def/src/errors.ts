// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/lef-def` (LEFDEF1001–LEFDEF4001).
 */

export const LefDefErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "LEFDEF1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `LEF/DEF syntax error: ${detail}.`,
  },
  UNCLOSED_BLOCK: {
    code: 1002,
    id: "LEFDEF1002",
    rule: "unclosed-block",
    severity: "error" as const,
    message: (blockKind: string, name: string) => `Unclosed ${blockKind} block '${name}'; expected 'END'.`,
  },
  MISMATCHED_END: {
    code: 1003,
    id: "LEFDEF1003",
    rule: "mismatched-end",
    severity: "error" as const,
    message: (expected: string, actual: string) =>
      `Mismatched block terminator: expected 'END ${expected}', found 'END ${actual}'.`,
  },
  DUPLICATE_SYMBOL: {
    code: 2001,
    id: "LEFDEF2001",
    rule: "duplicate-symbol",
    severity: "error" as const,
    message: (kind: string, name: string) => `Duplicate ${kind} declaration '${name}'.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "LEFDEF2002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (kind: string, name: string, context: string) => `Undefined ${kind} '${name}' referenced in ${context}.`,
  },
  INVALID_GEOMETRY: {
    code: 3001,
    id: "LEFDEF3001",
    rule: "invalid-geometry",
    severity: "error" as const,
    message: (target: string, detail: string) => `Invalid physical geometry for '${target}': ${detail}.`,
  },
  COUNT_MISMATCH: {
    code: 3002,
    id: "LEFDEF3002",
    rule: "count-mismatch",
    severity: "error" as const,
    message: (section: string, declared: number, actual: number) =>
      `DEF section '${section}' declares ${declared} item(s), but ${actual} item(s) were parsed.`,
  },
  MISSING_TERMINATOR: {
    code: 4001,
    id: "LEFDEF4001",
    rule: "missing-terminator",
    severity: "warning" as const,
    message: (expected: string) => `LEF/DEF file is missing a terminating '${expected}' statement.`,
  },
} as const;

export type LefDefErrorCodeEntry = (typeof LefDefErrorCode)[keyof typeof LefDefErrorCode];
export type LefDefDiagnosticSeverity = LefDefErrorCodeEntry["severity"];
