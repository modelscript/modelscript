// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/strudl` (STR1001–STR4002).
 */

export type StrudlDiagnosticSeverity = "error" | "warning" | "info";

export const StrudlErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "STR1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in STRUDL deck: ${detail}.`,
  },
  DUPLICATE_JOINT: {
    code: 2001,
    id: "STR2001",
    rule: "duplicate-joint",
    severity: "error" as const,
    message: (jointId: string) => `Duplicate joint declaration for '${jointId}' in JOINT COORDINATES.`,
  },
  DUPLICATE_MEMBER: {
    code: 2002,
    id: "STR2002",
    rule: "duplicate-member",
    severity: "error" as const,
    message: (memberId: string) => `Duplicate member declaration for '${memberId}' in MEMBER INCIDENCES.`,
  },
  UNDEFINED_JOINT: {
    code: 2003,
    id: "STR2003",
    rule: "undefined-joint",
    severity: "error" as const,
    message: (jointId: string, context: string) => `Undefined joint '${jointId}' referenced in ${context}.`,
  },
  UNDEFINED_MEMBER: {
    code: 2004,
    id: "STR2004",
    rule: "undefined-member",
    severity: "error" as const,
    message: (memberId: string, context: string) => `Undefined member '${memberId}' referenced in ${context}.`,
  },
  INVALID_MATERIAL_CONSTANT: {
    code: 3001,
    id: "STR3001",
    rule: "invalid-material-constant",
    severity: "error" as const,
    message: (name: string, value: number) =>
      `Invalid material constant '${name}' value ${value}; expected a strictly positive value.`,
  },
  DEGENERATE_MEMBER: {
    code: 3002,
    id: "STR3002",
    rule: "degenerate-member",
    severity: "error" as const,
    message: (memberId: string, detail: string) => `Degenerate structural member '${memberId}': ${detail}.`,
  },
  NO_SUPPORTS: {
    code: 3003,
    id: "STR3003",
    rule: "no-supports",
    severity: "error" as const,
    message: () => "Structural model has no SUPPORT joints; stiffness matrix would be singular.",
  },
  MISSING_FINISH: {
    code: 4001,
    id: "STR4001",
    rule: "missing-finish",
    severity: "warning" as const,
    message: () => "STRUDL deck is missing a terminating FINISH command.",
  },
  MISSING_ANALYSIS: {
    code: 4002,
    id: "STR4002",
    rule: "missing-analysis",
    severity: "warning" as const,
    message: () => "STRUDL deck defines structural geometry without a STIFFNESS ANALYSIS command.",
  },
} as const;

export type StrudlErrorCodeKey = keyof typeof StrudlErrorCode;
