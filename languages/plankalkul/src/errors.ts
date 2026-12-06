// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/plankalkul` (PLK1001-PLK4002).
 */

export type PlankalkulDiagnosticSeverity = "error" | "warning" | "info";

export const PlankalkulErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "PLK1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in Plankalkul plan: ${detail}.`,
  },
  UNCLOSED_PLAN: {
    code: 1002,
    id: "PLK1002",
    rule: "unclosed-plan",
    severity: "error" as const,
    message: (planName: string) => `Plankalkul plan '${planName}' is missing its terminating 'Fin' keyword.`,
  },
  DUPLICATE_PARAMETER: {
    code: 2001,
    id: "PLK2001",
    rule: "duplicate-parameter",
    severity: "error" as const,
    message: (name: string, kind: string) => `Duplicate ${kind} declaration for '${name}' in plan signature.`,
  },
  UNDEFINED_VARIABLE: {
    code: 2002,
    id: "PLK2002",
    rule: "undefined-variable",
    severity: "error" as const,
    message: (name: string) => `Plankalkul variable '${name}' is referenced without declaration or prior assignment.`,
  },
  INVALID_TYPE_ANNOTATION: {
    code: 3001,
    id: "PLK3001",
    rule: "invalid-type-annotation",
    severity: "error" as const,
    message: (rawType: string, detail: string) => `Invalid Plankalkul type annotation '${rawType}': ${detail}.`,
  },
  READ_ONLY_INPUT_TARGET: {
    code: 3002,
    id: "PLK3002",
    rule: "read-only-input-target",
    severity: "error" as const,
    message: (name: string) =>
      `Cannot assign to input Vorwert variable '${name}'; assign to intermediate 'Z' or result 'R' variables instead.`,
  },
  UNUSED_VARIABLE: {
    code: 4001,
    id: "PLK4001",
    rule: "unused-variable",
    severity: "warning" as const,
    message: (name: string) => `Plankalkul variable '${name}' is declared or computed but never read.`,
  },
  UNASSIGNED_RESULT: {
    code: 4002,
    id: "PLK4002",
    rule: "unassigned-result",
    severity: "warning" as const,
    message: (name: string) =>
      `Result variable '${name}' declared in plan signature is never assigned via '=> ${name}'.`,
  },
} as const;

export type PlankalkulErrorCodeKey = keyof typeof PlankalkulErrorCode;
