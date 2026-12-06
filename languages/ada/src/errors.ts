// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/ada` (ADA1001–ADA4002).
 */

export const AdaErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "ADA1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Ada syntax error: ${detail}.`,
  },
  MISSING_SEMICOLON: {
    code: 1002,
    id: "ADA1002",
    rule: "missing-semicolon",
    severity: "error" as const,
    message: (context: string) => `Expected ';' after ${context}.`,
  },
  MISMATCHED_END_LABEL: {
    code: 1003,
    id: "ADA1003",
    rule: "mismatched-end-label",
    severity: "error" as const,
    message: (expected: string, actual: string) =>
      `Mismatched end identifier: expected '${expected}', found '${actual}'.`,
  },
  DUPLICATE_DECLARATION: {
    code: 2001,
    id: "ADA2001",
    rule: "duplicate-declaration",
    severity: "error" as const,
    message: (name: string, kind: string) => `Duplicate ${kind} declaration for '${name}'.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "ADA2002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string) => `Identifier '${name}' is undefined in the current Ada scope.`,
  },
  CONSTANT_ASSIGNMENT: {
    code: 3001,
    id: "ADA3001",
    rule: "constant-assignment",
    severity: "error" as const,
    message: (name: string, reason: string) => `Cannot assign to '${name}' because it is ${reason}.`,
  },
  INVALID_RANGE_BOUNDS: {
    code: 3002,
    id: "ADA3002",
    rule: "invalid-range-bounds",
    severity: "error" as const,
    message: (typeName: string, detail: string) => `Invalid numeric constraint on type '${typeName}': ${detail}.`,
  },
  MISSING_RETURN_TYPE: {
    code: 3003,
    id: "ADA3003",
    rule: "missing-return-type",
    severity: "error" as const,
    message: (name: string, detail: string) => `Subprogram '${name}' return mismatch: ${detail}.`,
  },
  UNUSED_DECLARATION: {
    code: 4001,
    id: "ADA4001",
    rule: "unused-declaration",
    severity: "warning" as const,
    message: (name: string) => `Declared Ada object '${name}' is never referenced.`,
  },
  EMPTY_UNIT: {
    code: 4002,
    id: "ADA4002",
    rule: "empty-unit",
    severity: "warning" as const,
    message: (name: string) => `Ada unit '${name}' contains no declarations or statements.`,
  },
} as const;

export type AdaErrorCodeEntry = (typeof AdaErrorCode)[keyof typeof AdaErrorCode];
