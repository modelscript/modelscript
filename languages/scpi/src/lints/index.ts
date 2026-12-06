// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic and domain lints for SCPI / IEEE-488.2 GPIB command sequences.
 */

import { ScpiErrorCode } from "../errors.js";
import { parseScpi } from "../parser/index.js";
import type { ScpiCommand, ScpiProgram, ScpiSpan } from "../types.js";

export interface ScpiDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: ScpiSpan;
}

export const STANDARD_IEEE488_COMMON_COMMANDS = new Set([
  "*IDN",
  "*RST",
  "*CLS",
  "*OPC",
  "*ESE",
  "*ESR",
  "*SRE",
  "*STB",
  "*TST",
  "*WAI",
  "*TRG",
  "*SAV",
  "*RCL",
]);

const COMMAND_ONLY_COMMON = new Set(["*RST", "*CLS", "*WAI", "*TRG", "*SAV", "*RCL"]);
const QUERY_ONLY_NO_ARG_COMMON = new Set(["*IDN", "*OPC", "*ESR", "*STB", "*TST"]);
const INIT_COMMON_COMMANDS = new Set(["*RST", "*CLS", "*IDN?"]);
const SCPI_NUMERIC_KEYWORDS = new Set(["MIN", "MINIMUM", "MAX", "MAXIMUM", "DEF", "DEFAULT"]);

function isNumericRequiredSetpoint(cmd: ScpiCommand): boolean {
  if (cmd.isQuery || cmd.kind !== "subsystem") return false;
  const key = cmd.segments.join(":");
  if (
    key === "SOURCE:VOLTAGE" ||
    key === "SOURCE:VOLTAGE:LEVEL" ||
    key === "SOURCE:CURRENT" ||
    key === "SOURCE:CURRENT:LIMIT" ||
    key === "SOURCE:FREQUENCY" ||
    key === "TIMEBASE:SCALE" ||
    key === "TRIGGER:EDGE:LEVEL" ||
    key === "TRIGGER:LEVEL"
  ) {
    return true;
  }
  return /^CHANNEL[0-9]*:SCALE$/.test(key);
}

function requiresStrictlyPositive(cmd: ScpiCommand): boolean {
  const key = cmd.segments.join(":");
  if (key === "SOURCE:CURRENT:LIMIT" || key === "SOURCE:FREQUENCY" || key === "TIMEBASE:SCALE") {
    return true;
  }
  return /^CHANNEL[0-9]*:SCALE$/.test(key);
}

function isActionOrBarrierCommand(cmd: ScpiCommand): boolean {
  if (cmd.isQuery) return true;
  if (cmd.canonicalHeader === "*OPC" || cmd.canonicalHeader === "*WAI" || cmd.canonicalHeader === "*TRG") {
    return true;
  }
  const root = cmd.segments[0] ?? "";
  return root === "MEASURE" || root === "READ" || root === "FETCH" || root === "DIGITIZE" || root === "INITIATE";
}

/**
 * Runs SCPI / IEEE-488.2 syntax, command, range, and sequence hygiene checks.
 */
export function lintScpi(textOrProgram: string | ScpiProgram): ScpiDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseScpi(textOrProgram) : textOrProgram;
  const diagnostics: ScpiDiagnostic[] = [];

  for (const pd of program.parseDiagnostics) {
    const isUnclosed = pd.code === ScpiErrorCode.UNCLOSED_STRING.id;
    const entry = isUnclosed ? ScpiErrorCode.UNCLOSED_STRING : ScpiErrorCode.SYNTAX_ERROR;
    diagnostics.push({
      code: entry.code,
      id: entry.id,
      rule: entry.rule,
      severity: pd.severity,
      message: pd.message,
      span: pd.span,
    });
  }

  let hasInitialization = false;
  let lastSetpointHeader: string | null = null;

  for (const cmd of program.commands) {
    if (INIT_COMMON_COMMANDS.has(cmd.canonicalHeader)) {
      hasInitialization = true;
    }

    if (cmd.kind === "common") {
      const base = cmd.canonicalHeader.endsWith("?") ? cmd.canonicalHeader.slice(0, -1) : cmd.canonicalHeader;

      if (!STANDARD_IEEE488_COMMON_COMMANDS.has(base)) {
        diagnostics.push({
          code: ScpiErrorCode.UNKNOWN_COMMON_COMMAND.code,
          id: ScpiErrorCode.UNKNOWN_COMMON_COMMAND.id,
          rule: ScpiErrorCode.UNKNOWN_COMMON_COMMAND.rule,
          severity: ScpiErrorCode.UNKNOWN_COMMON_COMMAND.severity,
          message: ScpiErrorCode.UNKNOWN_COMMON_COMMAND.message(cmd.rawHeader),
          span: cmd.span,
        });
        continue;
      }

      if (cmd.isQuery && COMMAND_ONLY_COMMON.has(base)) {
        diagnostics.push({
          code: ScpiErrorCode.QUERY_WITH_VALUE.code,
          id: ScpiErrorCode.QUERY_WITH_VALUE.id,
          rule: ScpiErrorCode.QUERY_WITH_VALUE.rule,
          severity: ScpiErrorCode.QUERY_WITH_VALUE.severity,
          message: ScpiErrorCode.QUERY_WITH_VALUE.message(cmd.rawHeader, "command does not support query form '?'"),
          span: cmd.span,
        });
      } else if (cmd.isQuery && QUERY_ONLY_NO_ARG_COMMON.has(base) && cmd.args.length > 0) {
        diagnostics.push({
          code: ScpiErrorCode.QUERY_WITH_VALUE.code,
          id: ScpiErrorCode.QUERY_WITH_VALUE.id,
          rule: ScpiErrorCode.QUERY_WITH_VALUE.rule,
          severity: ScpiErrorCode.QUERY_WITH_VALUE.severity,
          message: ScpiErrorCode.QUERY_WITH_VALUE.message(cmd.rawHeader, "query takes no parameter arguments"),
          span: cmd.span,
        });
      }

      if (isActionOrBarrierCommand(cmd)) {
        lastSetpointHeader = null;
      }
      continue;
    }

    // Subsystem command checks
    if (cmd.rawHeader.includes("::") || cmd.rawHeader.endsWith(":") || cmd.rawHeader.endsWith(":?")) {
      diagnostics.push({
        code: ScpiErrorCode.INVALID_SUBSYSTEM_HEADER.code,
        id: ScpiErrorCode.INVALID_SUBSYSTEM_HEADER.id,
        rule: ScpiErrorCode.INVALID_SUBSYSTEM_HEADER.rule,
        severity: ScpiErrorCode.INVALID_SUBSYSTEM_HEADER.severity,
        message: ScpiErrorCode.INVALID_SUBSYSTEM_HEADER.message(cmd.rawHeader),
        span: cmd.span,
      });
      continue;
    }

    if (cmd.isQuery && cmd.args.length > 0 && (cmd.segments[0] ?? "") !== "MEASURE") {
      diagnostics.push({
        code: ScpiErrorCode.QUERY_WITH_VALUE.code,
        id: ScpiErrorCode.QUERY_WITH_VALUE.id,
        rule: ScpiErrorCode.QUERY_WITH_VALUE.rule,
        severity: ScpiErrorCode.QUERY_WITH_VALUE.severity,
        message: ScpiErrorCode.QUERY_WITH_VALUE.message(
          cmd.rawHeader,
          "query header should not supply setpoint values",
        ),
        span: cmd.span,
      });
    }

    if (isNumericRequiredSetpoint(cmd)) {
      if (cmd.args.length === 0) {
        diagnostics.push({
          code: ScpiErrorCode.MISSING_ARGUMENT.code,
          id: ScpiErrorCode.MISSING_ARGUMENT.id,
          rule: ScpiErrorCode.MISSING_ARGUMENT.rule,
          severity: ScpiErrorCode.MISSING_ARGUMENT.severity,
          message: ScpiErrorCode.MISSING_ARGUMENT.message(cmd.rawHeader),
          span: cmd.span,
        });
      } else {
        const arg0 = cmd.args[0]!;
        const upperKw = arg0.raw.toUpperCase();
        if (arg0.kind !== "number" && !SCPI_NUMERIC_KEYWORDS.has(upperKw)) {
          diagnostics.push({
            code: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.code,
            id: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.id,
            rule: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.rule,
            severity: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.severity,
            message: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.message(
              cmd.rawHeader,
              `expected numeric value or MIN/MAX/DEF, received '${arg0.raw}'`,
            ),
            span: arg0.span,
          });
        } else if (arg0.numericValue !== undefined && requiresStrictlyPositive(cmd) && arg0.numericValue <= 0) {
          diagnostics.push({
            code: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.code,
            id: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.id,
            rule: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.rule,
            severity: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.severity,
            message: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.message(
              cmd.rawHeader,
              `value ${arg0.numericValue} must be strictly positive (> 0)`,
            ),
            span: arg0.span,
          });
        }
      }
    }

    if ((cmd.segments[0] ?? "") === "CONFIGURE" && !cmd.isQuery && cmd.args.length >= 2) {
      const resArg = cmd.args[1];
      if (resArg && resArg.numericValue !== undefined && resArg.numericValue <= 0) {
        diagnostics.push({
          code: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.code,
          id: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.id,
          rule: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.rule,
          severity: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.severity,
          message: ScpiErrorCode.OUT_OF_RANGE_SETPOINT.message(
            cmd.rawHeader,
            `resolution ${resArg.numericValue} must be strictly positive (> 0)`,
          ),
          span: resArg.span,
        });
      }
    }

    if (isActionOrBarrierCommand(cmd)) {
      lastSetpointHeader = null;
    } else if (!cmd.isQuery) {
      if (lastSetpointHeader !== null && lastSetpointHeader === cmd.canonicalHeader) {
        diagnostics.push({
          code: ScpiErrorCode.REDUNDANT_SETPOINT.code,
          id: ScpiErrorCode.REDUNDANT_SETPOINT.id,
          rule: ScpiErrorCode.REDUNDANT_SETPOINT.rule,
          severity: ScpiErrorCode.REDUNDANT_SETPOINT.severity,
          message: ScpiErrorCode.REDUNDANT_SETPOINT.message(cmd.rawHeader),
          span: cmd.span,
        });
      }
      lastSetpointHeader = cmd.canonicalHeader;
    }
  }

  if (
    !hasInitialization &&
    program.commands.length > 0 &&
    (program.setpoints.length > 0 || program.measurements.length > 0)
  ) {
    const firstCmd = program.commands[0]!;
    diagnostics.push({
      code: ScpiErrorCode.MISSING_INITIALIZATION.code,
      id: ScpiErrorCode.MISSING_INITIALIZATION.id,
      rule: ScpiErrorCode.MISSING_INITIALIZATION.rule,
      severity: ScpiErrorCode.MISSING_INITIALIZATION.severity,
      message: ScpiErrorCode.MISSING_INITIALIZATION.message(),
      span: firstCmd.span,
    });
  }

  return diagnostics;
}
