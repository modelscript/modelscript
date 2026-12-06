// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/algol60` (ALG601001–ALG604002).
 */

export type Algol60DiagnosticSeverity = "error" | "warning" | "info";

export const Algol60ErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "ALG601001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in ALGOL 60 program: ${detail}.`,
  },
  UNBALANCED_BLOCK: {
    code: 1002,
    id: "ALG601002",
    rule: "unbalanced-block",
    severity: "error" as const,
    message: (detail: string) => `Unbalanced ALGOL 60 begin/end block: ${detail}.`,
  },
  DUPLICATE_SYMBOL: {
    code: 2001,
    id: "ALG602001",
    rule: "duplicate-symbol",
    severity: "error" as const,
    message: (name: string, kind: string) => `Duplicate ${kind} declaration for '${name}' in block scope.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "ALG602002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string) => `Identifier '${name}' is referenced without declaration in scope.`,
  },
  VALUE_SPEC_WITHOUT_PARAM: {
    code: 3001,
    id: "ALG603001",
    rule: "value-spec-without-param",
    severity: "error" as const,
    message: (paramName: string, procName: string) =>
      `Value specification '${paramName}' is not in the formal parameter list of procedure '${procName}'.`,
  },
  TYPE_SPEC_WITHOUT_PARAM: {
    code: 3002,
    id: "ALG603002",
    rule: "type-spec-without-param",
    severity: "error" as const,
    message: (paramName: string, procName: string) =>
      `Parameter type specification '${paramName}' is not in the formal parameter list of procedure '${procName}'.`,
  },
  UNUSED_VARIABLE: {
    code: 4001,
    id: "ALG604001",
    rule: "unused-variable",
    severity: "warning" as const,
    message: (name: string) => `Declared ALGOL 60 variable '${name}' is never referenced.`,
  },
  MISSING_PROGRAM_BLOCK: {
    code: 4002,
    id: "ALG604002",
    rule: "missing-program-block",
    severity: "warning" as const,
    message: () => "ALGOL 60 source does not contain an enclosing 'begin ... end' program block.",
  },
} as const;

export type Algol60ErrorCodeKey = keyof typeof Algol60ErrorCode;
