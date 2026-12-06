// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for Classic MATLAB M-Files (`MAT1001`–`MAT4002`).
 */

export const MatlabErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "MAT1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `MATLAB syntax error: ${detail}.`,
  },
  UNCLOSED_BLOCK: {
    code: 1002,
    id: "MAT1002",
    rule: "unclosed-block",
    severity: "error" as const,
    message: (keyword: string) => `Unclosed '${keyword}' block: missing matching 'end'.`,
  },
  UNMATCHED_END: {
    code: 1003,
    id: "MAT1003",
    rule: "unmatched-end",
    severity: "error" as const,
    message: () => `Unexpected 'end' keyword with no matching 'for', 'while', 'if', or 'function' block.`,
  },
  UNCLOSED_BRACKET: {
    code: 1004,
    id: "MAT1004",
    rule: "unclosed-bracket",
    severity: "error" as const,
    message: (delimiter: string) => `Unclosed '${delimiter}' delimiter in MATLAB expression.`,
  },
  DUPLICATE_FUNCTION: {
    code: 2001,
    id: "MAT2001",
    rule: "duplicate-function",
    severity: "error" as const,
    message: (name: string) => `Duplicate function declaration '${name}' in M-file.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "MAT2002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string) => `Undefined variable or function '${name}' referenced in M-file.`,
  },
  INCONSISTENT_MATRIX_ROW: {
    code: 3001,
    id: "MAT3001",
    rule: "inconsistent-matrix-row",
    severity: "error" as const,
    message: (expectedCols: number, actualCols: number) =>
      `Matrix literal row dimension mismatch: expected ${expectedCols} column(s), found ${actualCols}.`,
  },
  INVALID_ODE_SOLVER_CALL: {
    code: 3002,
    id: "MAT3002",
    rule: "invalid-ode-call",
    severity: "error" as const,
    message: (solver: string, detail: string) => `Invalid '${solver}' solver invocation: ${detail}.`,
  },
  UNASSIGNED_FUNCTION_OUTPUT: {
    code: 4001,
    id: "MAT4001",
    rule: "unassigned-function-output",
    severity: "warning" as const,
    message: (outputName: string, functionName: string) =>
      `Output variable '${outputName}' of function '${functionName}' may not be assigned.`,
  },
  UNUSED_VARIABLE: {
    code: 4002,
    id: "MAT4002",
    rule: "unused-variable",
    severity: "warning" as const,
    message: (name: string) => `Variable '${name}' is assigned but never read.`,
  },
} as const;

export type MatlabErrorCodeKey = keyof typeof MatlabErrorCode;
