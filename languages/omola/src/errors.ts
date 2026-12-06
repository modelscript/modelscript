// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/omola` (OML1001–OML4002).
 */

export const OmolaErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "OML1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in OMOLA model: ${detail}.`,
  },
  MISMATCHED_END_NAME: {
    code: 1002,
    id: "OML1002",
    rule: "mismatched-end-name",
    severity: "error" as const,
    message: (expected: string, actual: string) =>
      `END identifier '${actual}' does not match class name '${expected}'.`,
  },
  UNCLOSED_CLASS: {
    code: 1003,
    id: "OML1003",
    rule: "unclosed-class",
    severity: "error" as const,
    message: (className: string) => `Class '${className}' is missing a terminating END statement.`,
  },
  DUPLICATE_SYMBOL: {
    code: 2001,
    id: "OML2001",
    rule: "duplicate-symbol",
    severity: "error" as const,
    message: (name: string, kind: string) => `Duplicate ${kind} declaration for '${name}'.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "OML2002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string) => `Symbol '${name}' is referenced in an equation or event without being declared.`,
  },
  UNBALANCED_SYSTEM: {
    code: 3001,
    id: "OML3001",
    rule: "unbalanced-system",
    severity: "error" as const,
    message: (className: string, detail: string) => `Structural error in class '${className}': ${detail}.`,
  },
  DIFFERENTIAL_PARAMETER: {
    code: 3002,
    id: "OML3002",
    rule: "differential-parameter",
    severity: "error" as const,
    message: (name: string) =>
      `Cannot differentiate parameter '${name}' using prime notation; declare it as a VARIABLE.`,
  },
  UNUSED_SYMBOL: {
    code: 4001,
    id: "OML4001",
    rule: "unused-symbol",
    severity: "warning" as const,
    message: (name: string, kind: string) => `Declared ${kind} '${name}' is never referenced in equations or events.`,
  },
  EMPTY_MODEL: {
    code: 4002,
    id: "OML4002",
    rule: "empty-model",
    severity: "warning" as const,
    message: (className: string) => `Model '${className}' declares no equations or submodels.`,
  },
} as const;

export type OmolaErrorCodeKey = keyof typeof OmolaErrorCode;
