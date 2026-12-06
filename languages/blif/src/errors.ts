// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/blif` (BLIF1001–BLIF4002).
 */

export const BlifErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "BLIF1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `BLIF syntax error: ${detail}.`,
  },
  MISSING_END: {
    code: 1002,
    id: "BLIF1002",
    rule: "missing-end",
    severity: "error" as const,
    message: (modelName: string) => `Model '${modelName}' is missing a terminating '.end' directive.`,
  },
  MISSING_MODEL: {
    code: 1003,
    id: "BLIF1003",
    rule: "missing-model",
    severity: "error" as const,
    message: (directive: string) => `Directive '${directive}' appears outside of a '.model' block.`,
  },
  DUPLICATE_SIGNAL: {
    code: 2001,
    id: "BLIF2001",
    rule: "duplicate-signal",
    severity: "error" as const,
    message: (name: string, kind: string) => `Duplicate ${kind} declaration for signal '${name}'.`,
  },
  UNDEFINED_SIGNAL: {
    code: 2002,
    id: "BLIF2002",
    rule: "undefined-signal",
    severity: "error" as const,
    message: (name: string, context: string) =>
      `Signal '${name}' referenced in ${context} has no driver or '.inputs' declaration.`,
  },
  UNKNOWN_SUBCKT: {
    code: 2003,
    id: "BLIF2003",
    rule: "unknown-subckt",
    severity: "warning" as const,
    message: (modelName: string) => `Subcircuit model '${modelName}' is not defined in the current BLIF file.`,
  },
  CUBE_WIDTH_MISMATCH: {
    code: 3001,
    id: "BLIF3001",
    rule: "cube-width-mismatch",
    severity: "error" as const,
    message: (output: string, expected: number, actual: number) =>
      `PLA cube for '.names ... ${output}' has width ${actual}, expected ${expected} input literal(s).`,
  },
  INVALID_CUBE_CHAR: {
    code: 3002,
    id: "BLIF3002",
    rule: "invalid-cube-char",
    severity: "error" as const,
    message: (output: string, pattern: string) =>
      `Invalid PLA cube pattern '${pattern}' in '.names ... ${output}'; expected characters from {0, 1, -}.`,
  },
  INVALID_LATCH_SPEC: {
    code: 3003,
    id: "BLIF3003",
    rule: "invalid-latch-spec",
    severity: "error" as const,
    message: (output: string, detail: string) => `Invalid '.latch' specification for '${output}': ${detail}.`,
  },
  UNUSED_SIGNAL: {
    code: 4001,
    id: "BLIF4001",
    rule: "unused-signal",
    severity: "warning" as const,
    message: (name: string) => `Signal '${name}' is declared or driven but never consumed.`,
  },
  EMPTY_NAMES_COVER: {
    code: 4002,
    id: "BLIF4002",
    rule: "empty-names-cover",
    severity: "warning" as const,
    message: (output: string) => `Gate '.names ... ${output}' has an empty PLA cover (evaluates to constant 0).`,
  },
} as const;

export type BlifErrorCodeEntry = (typeof BlifErrorCode)[keyof typeof BlifErrorCode];
export type BlifDiagnosticSeverity = BlifErrorCodeEntry["severity"];
