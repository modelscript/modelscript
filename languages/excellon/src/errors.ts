// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/excellon` (`EXC1001`–`EXC4003`).
 */

export type ExcellonDiagnosticSeverity = "error" | "warning" | "info";

export const ExcellonErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "EXC1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in Excellon NC drill file: ${detail}.`,
  },
  DUPLICATE_TOOL: {
    code: 2001,
    id: "EXC2001",
    rule: "duplicate-tool",
    severity: "error" as const,
    message: (toolName: string) => `Duplicate tool definition for '${toolName}' in Excellon header.`,
  },
  UNDEFINED_TOOL: {
    code: 2002,
    id: "EXC2002",
    rule: "undefined-tool",
    severity: "error" as const,
    message: (toolName: string) => `Tool '${toolName}' is selected without a prior tool definition.`,
  },
  DRILL_BEFORE_TOOL_SELECT: {
    code: 3001,
    id: "EXC3001",
    rule: "drill-before-tool-select",
    severity: "error" as const,
    message: (detail: string) => `Drill operation (${detail}) executed before any tool was selected.`,
  },
  INVALID_TOOL_DIAMETER: {
    code: 3002,
    id: "EXC3002",
    rule: "invalid-tool-diameter",
    severity: "error" as const,
    message: (toolName: string, diameter: number) =>
      `Tool '${toolName}' specifies non-positive drill diameter (${diameter}).`,
  },
  MISSING_HEADER_END: {
    code: 3003,
    id: "EXC3003",
    rule: "missing-header-end",
    severity: "error" as const,
    message: () => "Excellon header started with 'M48' is missing a terminating '%' or 'M95' record.",
  },
  MISSING_PROGRAM_END: {
    code: 4001,
    id: "EXC4001",
    rule: "missing-program-end",
    severity: "warning" as const,
    message: () => "Excellon NC drill program is missing a terminating 'M30' (or 'M02') end-of-program command.",
  },
  MISSING_UNIT_SPEC: {
    code: 4002,
    id: "EXC4002",
    rule: "missing-unit-spec",
    severity: "warning" as const,
    message: () => "Excellon header does not specify 'INCH' or 'METRIC' units; defaulting to INCH.",
  },
  UNUSED_TOOL: {
    code: 4003,
    id: "EXC4003",
    rule: "unused-tool",
    severity: "warning" as const,
    message: (toolName: string) => `Defined tool '${toolName}' is never selected or used in the drill body.`,
  },
} as const;

export type ExcellonErrorCodeKey = keyof typeof ExcellonErrorCode;
