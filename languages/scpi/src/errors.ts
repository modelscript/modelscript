// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/scpi` (SCPI1001–SCPI4002).
 */

export type ScpiDiagnosticTag = "unnecessary" | "deprecated";

export const ScpiErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "SCPI1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in SCPI/IEEE-488.2 sequence: ${detail}.`,
  },
  UNCLOSED_STRING: {
    code: 1002,
    id: "SCPI1002",
    rule: "unclosed-string",
    severity: "error" as const,
    message: (line: number) => `Unterminated string literal on line ${line}.`,
  },
  UNKNOWN_COMMON_COMMAND: {
    code: 2001,
    id: "SCPI2001",
    rule: "unknown-common-command",
    severity: "error" as const,
    message: (cmd: string) => `Unknown IEEE-488.2 common command '${cmd}'.`,
  },
  INVALID_SUBSYSTEM_HEADER: {
    code: 2002,
    id: "SCPI2002",
    rule: "invalid-subsystem-header",
    severity: "error" as const,
    message: (header: string) => `Malformed SCPI subsystem header '${header}'.`,
  },
  OUT_OF_RANGE_SETPOINT: {
    code: 3001,
    id: "SCPI3001",
    rule: "out-of-range-setpoint",
    severity: "error" as const,
    message: (header: string, detail: string) => `Invalid setpoint for '${header}': ${detail}.`,
  },
  MISSING_ARGUMENT: {
    code: 3002,
    id: "SCPI3002",
    rule: "missing-argument",
    severity: "error" as const,
    message: (header: string) => `SCPI command '${header}' requires at least one parameter argument.`,
  },
  QUERY_WITH_VALUE: {
    code: 3003,
    id: "SCPI3003",
    rule: "query-with-value",
    severity: "error" as const,
    message: (header: string, detail: string) => `Invalid query usage for '${header}': ${detail}.`,
  },
  MISSING_INITIALIZATION: {
    code: 4001,
    id: "SCPI4001",
    rule: "missing-initialization",
    severity: "warning" as const,
    message: () =>
      "Instrument sequence modifies setpoints or performs measurements without an initial '*RST', '*CLS', or '*IDN?' command.",
  },
  REDUNDANT_SETPOINT: {
    code: 4002,
    id: "SCPI4002",
    rule: "redundant-setpoint",
    severity: "warning" as const,
    message: (header: string) =>
      `Redundant consecutive setpoint for '${header}' without an intervening measurement, trigger, or '*OPC'/'*WAI'.`,
  },
} as const;

export type ScpiErrorCodeKey = keyof typeof ScpiErrorCode;
