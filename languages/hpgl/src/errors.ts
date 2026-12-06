// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/hpgl` (HPGL1001–HPGL4003).
 */

export type HpglDiagnosticSeverity = "error" | "warning" | "info";

export const HpglErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "HPGL1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in HP-GL stream: ${detail}.`,
  },
  MALFORMED_ARGUMENT: {
    code: 1002,
    id: "HPGL1002",
    rule: "malformed-argument",
    severity: "error" as const,
    message: (mnemonic: string, token: string) => `Malformed argument '${token}' in HP-GL command '${mnemonic}'.`,
  },
  UNKNOWN_COMMAND: {
    code: 2001,
    id: "HPGL2001",
    rule: "unknown-command",
    severity: "error" as const,
    message: (mnemonic: string) => `Unknown HP-GL / HP-GL/2 command mnemonic '${mnemonic}'.`,
  },
  EMPTY_PROGRAM: {
    code: 2002,
    id: "HPGL2002",
    rule: "empty-program",
    severity: "error" as const,
    message: () => "HP-GL document contains no plotter commands.",
  },
  ODD_COORDINATE_COUNT: {
    code: 3001,
    id: "HPGL3001",
    rule: "odd-coordinate-count",
    severity: "error" as const,
    message: (mnemonic: string, count: number) =>
      `HP-GL command '${mnemonic}' requires even (X, Y) coordinate pairs, received ${count} parameter(s).`,
  },
  INVALID_ARITY: {
    code: 3002,
    id: "HPGL3002",
    rule: "invalid-arity",
    severity: "error" as const,
    message: (mnemonic: string, expected: string, actual: number) =>
      `HP-GL command '${mnemonic}' expects ${expected} argument(s), received ${actual}.`,
  },
  INVALID_PEN_NUMBER: {
    code: 3003,
    id: "HPGL3003",
    rule: "invalid-pen-number",
    severity: "error" as const,
    message: (pen: number) => `Invalid pen carousel number '${pen}' in SP command; expected non-negative integer.`,
  },
  INVALID_PARAMETER_RANGE: {
    code: 3004,
    id: "HPGL3004",
    rule: "invalid-parameter-range",
    severity: "error" as const,
    message: (mnemonic: string, detail: string) => `Parameter out of valid range in '${mnemonic}': ${detail}.`,
  },
  INVALID_SCALING_WINDOW: {
    code: 3005,
    id: "HPGL3005",
    rule: "invalid-scaling-window",
    severity: "error" as const,
    message: (mnemonic: string, detail: string) => `Degenerate ${mnemonic} window: ${detail}.`,
  },
  PEN_NOT_PARKED: {
    code: 4001,
    id: "HPGL4001",
    rule: "pen-not-parked",
    severity: "warning" as const,
    message: (pen: number) => `Plotter stream terminates with pen ${pen} still selected; add 'SP0;' to park the pen.`,
  },
  MISSING_INITIALIZE: {
    code: 4002,
    id: "HPGL4002",
    rule: "missing-initialize",
    severity: "warning" as const,
    message: () => "HP-GL stream does not begin with an 'IN;' initialize command.",
  },
  DRAW_WITHOUT_PEN: {
    code: 4003,
    id: "HPGL4003",
    rule: "draw-without-pen",
    severity: "warning" as const,
    message: (mnemonic: string) =>
      `Drawing command '${mnemonic}' issued while pen 0 (no pen) is active; select a pen with 'SPn;' first.`,
  },
} as const;

export type HpglErrorCodeKey = keyof typeof HpglErrorCode;
