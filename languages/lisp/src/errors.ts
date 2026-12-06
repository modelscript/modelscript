// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/lisp` (LISP1001–LISP4002).
 */

export type LispDiagnosticSeverity = "error" | "warning" | "info";

export const LispErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "LISP1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in LISP/Macsyma source: ${detail}.`,
  },
  UNBALANCED_PARENS: {
    code: 1002,
    id: "LISP1002",
    rule: "unbalanced-parens",
    severity: "error" as const,
    message: (detail: string) => `Unbalanced parentheses: ${detail}.`,
  },
  UNTERMINATED_COMMENT: {
    code: 1003,
    id: "LISP1003",
    rule: "unterminated-comment",
    severity: "error" as const,
    message: () => "Unterminated Macsyma block comment '/* ... */'.",
  },
  DUPLICATE_SYMBOL: {
    code: 2001,
    id: "LISP2001",
    rule: "duplicate-symbol",
    severity: "error" as const,
    message: (name: string, kind: string) => `Duplicate ${kind} definition for '${name}'.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "LISP2002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string) => `Symbol '${name}' is referenced without a binding in scope.`,
  },
  INVALID_SPECIAL_FORM: {
    code: 3001,
    id: "LISP3001",
    rule: "invalid-special-form",
    severity: "error" as const,
    message: (form: string, detail: string) => `Malformed LISP special form '${form}': ${detail}.`,
  },
  ARITY_MISMATCH: {
    code: 3002,
    id: "LISP3002",
    rule: "arity-mismatch",
    severity: "error" as const,
    message: (callee: string, expected: string, actual: number) =>
      `Function '${callee}' expects ${expected} argument(s), received ${actual}.`,
  },
  UNUSED_SYMBOL: {
    code: 4001,
    id: "LISP4001",
    rule: "unused-symbol",
    severity: "warning" as const,
    message: (name: string) => `Local binding '${name}' is never referenced.`,
  },
  IMPLICIT_SOLVE_TARGET: {
    code: 4002,
    id: "LISP4002",
    rule: "implicit-solve-target",
    severity: "info" as const,
    message: (name: string) => `Symbolic indeterminate '${name}' is treated as a free unknown.`,
  },
} as const;

export type LispErrorCodeKey = keyof typeof LispErrorCode;
