// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/forth` (FTH1001–FTH4001).
 */

export type ForthDiagnosticSeverity = "error" | "warning" | "info";

export const ForthErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "FTH1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in Forth source: ${detail}.`,
  },
  UNBALANCED_CONTROL_FLOW: {
    code: 1002,
    id: "FTH1002",
    rule: "unbalanced-control-flow",
    severity: "error" as const,
    message: (detail: string) => `Unbalanced control-flow structure: ${detail}.`,
  },
  DUPLICATE_SYMBOL: {
    code: 2001,
    id: "FTH2001",
    rule: "duplicate-symbol",
    severity: "error" as const,
    message: (name: string, kind: string) => `Duplicate ${kind} definition for '${name}'.`,
  },
  UNDEFINED_WORD: {
    code: 2002,
    id: "FTH2002",
    rule: "undefined-word",
    severity: "error" as const,
    message: (name: string) => `Undefined Forth word '${name}'.`,
  },
  INVALID_CONSTANT_VALUE: {
    code: 3001,
    id: "FTH3001",
    rule: "invalid-constant-value",
    severity: "error" as const,
    message: (name: string) => `CONSTANT '${name}' requires a preceding numeric literal on the stack.`,
  },
  STACK_UNDERFLOW: {
    code: 3002,
    id: "FTH3002",
    rule: "stack-underflow",
    severity: "error" as const,
    message: (wordName: string, op: string) =>
      `Potential data stack underflow in word '${wordName}' at operation '${op}'.`,
  },
  UNUSED_SYMBOL: {
    code: 4001,
    id: "FTH4001",
    rule: "unused-symbol",
    severity: "warning" as const,
    message: (name: string, kind: string) => `Declared ${kind} '${name}' is never referenced.`,
  },
} as const;

export type ForthErrorCodeKey = keyof typeof ForthErrorCode;
