// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/csound` (CSD1001–CSD4002).
 */

export const CsoundErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "CSD1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in Csound/MUSIC-N source: ${detail}.`,
  },
  UNCLOSED_INSTR: {
    code: 1002,
    id: "CSD1002",
    rule: "unclosed-instr",
    severity: "error" as const,
    message: (detail: string) => `Unmatched instr/endin instrument block: ${detail}.`,
  },
  DUPLICATE_INSTRUMENT: {
    code: 2001,
    id: "CSD2001",
    rule: "duplicate-instrument",
    severity: "error" as const,
    message: (id: string) => `Duplicate instrument definition 'instr ${id}'.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "CSD2002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string) => `Symbol '${name}' is referenced without being defined in scope.`,
  },
  INVALID_HEADER_CONSISTENCY: {
    code: 3001,
    id: "CSD3001",
    rule: "invalid-header-consistency",
    severity: "error" as const,
    message: (detail: string) => `Invalid Csound header configuration: ${detail}.`,
  },
  INVALID_OPCODE_ARITY: {
    code: 3002,
    id: "CSD3002",
    rule: "invalid-opcode-arity",
    severity: "error" as const,
    message: (opcode: string, expected: string, actual: number) =>
      `Unit generator '${opcode}' expects ${expected} argument(s), received ${actual}.`,
  },
  MISSING_OUTPUT: {
    code: 4001,
    id: "CSD4001",
    rule: "missing-output",
    severity: "warning" as const,
    message: (detail: string) => `Csound output or termination warning: ${detail}.`,
  },
  UNKNOWN_OPCODE: {
    code: 4002,
    id: "CSD4002",
    rule: "unknown-opcode",
    severity: "warning" as const,
    message: (opcode: string) => `Unknown Csound/MUSIC-N unit generator '${opcode}'.`,
  },
} as const;

export type CsoundErrorCodeEntry = (typeof CsoundErrorCode)[keyof typeof CsoundErrorCode];
