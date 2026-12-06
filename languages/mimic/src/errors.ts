// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/mimic` (MIMIC1001–MIMIC4002).
 */

export const MimicErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "MIMIC1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in MIMIC/MIDAS deck: ${detail}.`,
  },
  DUPLICATE_SYMBOL: {
    code: 2001,
    id: "MIMIC2001",
    rule: "duplicate-symbol",
    severity: "error" as const,
    message: (name: string, kind: string) => `Duplicate ${kind} declaration for '${name}'.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "MIMIC2002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string) => `Symbol '${name}' is referenced without being declared or defined.`,
  },
  INVALID_BLOCK_ARITY: {
    code: 3001,
    id: "MIMIC3001",
    rule: "invalid-block-arity",
    severity: "error" as const,
    message: (opcode: string, expected: string, actual: number) =>
      `MIMIC block '${opcode}' expects ${expected} argument(s), received ${actual}.`,
  },
  INVALID_FIN_LIMIT: {
    code: 3002,
    id: "MIMIC3002",
    rule: "invalid-fin-limit",
    severity: "error" as const,
    message: (variable: string, limit: number) =>
      `Invalid FIN(${variable}, ${limit}) termination specification: limit must be finite and positive for time.`,
  },
  MISSING_END: {
    code: 4001,
    id: "MIMIC4001",
    rule: "missing-end",
    severity: "warning" as const,
    message: () => "MIMIC/MIDAS deck is missing a terminating END card.",
  },
  UNUSED_SYMBOL: {
    code: 4002,
    id: "MIMIC4002",
    rule: "unused-symbol",
    severity: "warning" as const,
    message: (name: string) => `Declared constant or parameter '${name}' is never referenced in equations.`,
  },
} as const;

export type MimicErrorCodeEntry = (typeof MimicErrorCode)[keyof typeof MimicErrorCode];
