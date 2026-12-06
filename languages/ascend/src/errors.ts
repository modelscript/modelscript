// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/ascend` (`ASC1001`–`ASC4001`).
 */

export const AscendErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "ASC1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in ASCEND source: ${detail}.`,
  },
  MISMATCHED_END: {
    code: 1002,
    id: "ASC1002",
    rule: "mismatched-end",
    severity: "error" as const,
    message: (expected: string, actual: string) =>
      actual
        ? `Mismatched END identifier '${actual}'; expected '${expected}'.`
        : `Unclosed block '${expected}' missing matching END statement.`,
  },
  UNCLOSED_COMMENT: {
    code: 1003,
    id: "ASC1003",
    rule: "unclosed-comment",
    severity: "error" as const,
    message: () => "Unclosed ASCEND block comment '(* ... *)'.",
  },
  DUPLICATE_SYMBOL: {
    code: 2001,
    id: "ASC2001",
    rule: "duplicate-symbol",
    severity: "error" as const,
    message: (name: string, kind: string) => `Duplicate ${kind} declaration for '${name}'.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "ASC2002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string, modelName: string) => `Symbol '${name}' is not declared in MODEL '${modelName}'.`,
  },
  INVALID_DOF_OPERATION: {
    code: 3001,
    id: "ASC3001",
    rule: "invalid-dof-operation",
    severity: "error" as const,
    message: (op: string, target: string, modelName: string) =>
      `Cannot apply '${op}' to undeclared variable '${target}' in MODEL '${modelName}'.`,
  },
  EMPTY_MODEL: {
    code: 3002,
    id: "ASC3002",
    rule: "empty-model",
    severity: "error" as const,
    message: (modelName: string) => `MODEL '${modelName}' has no variable declarations or equations.`,
  },
  UNUSED_VARIABLE: {
    code: 4001,
    id: "ASC4001",
    rule: "unused-variable",
    severity: "warning" as const,
    message: (name: string, modelName: string) =>
      `Declared variable '${name}' in MODEL '${modelName}' is never referenced in any equation or method.`,
  },
} as const;
