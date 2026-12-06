// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/apl` (APL1001–APL4001).
 */

export type AplSeverity = "error" | "warning" | "info";

export const AplErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "APL1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string): string => `Syntax error in APL source: ${detail}.`,
  },
  UNCLOSED_TRADFN: {
    code: 1002,
    id: "APL1002",
    rule: "unclosed-tradfn",
    severity: "error" as const,
    message: (name: string): string => `Traditional function '∇ ${name}' is missing a closing '∇' delimiter.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2001,
    id: "APL2001",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string): string => `VALUE ERROR: symbol '${name}' is referenced before being defined.`,
  },
  DUPLICATE_TRADFN: {
    code: 2002,
    id: "APL2002",
    rule: "duplicate-tradfn",
    severity: "error" as const,
    message: (name: string): string => `Duplicate traditional function definition for '${name}'.`,
  },
  DOMAIN_ERROR: {
    code: 3001,
    id: "APL3001",
    rule: "domain-error",
    severity: "error" as const,
    message: (detail: string): string => `DOMAIN ERROR: ${detail}.`,
  },
  SHAPE_MISMATCH: {
    code: 3002,
    id: "APL3002",
    rule: "shape-mismatch",
    severity: "error" as const,
    message: (leftLen: number, rightLen: number): string =>
      `LENGTH ERROR: incompatible vector lengths (${leftLen} vs ${rightLen}).`,
  },
  UNUSED_VARIABLE: {
    code: 4001,
    id: "APL4001",
    rule: "unused-variable",
    severity: "warning" as const,
    message: (name: string): string => `Assigned symbol '${name}' is never referenced or output via '⎕'.`,
  },
} as const;
