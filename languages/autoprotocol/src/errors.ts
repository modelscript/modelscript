// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/autoprotocol — Pre-flight Laboratory Protocol Diagnostic Definitions.
 */

import type { AutoprotocolRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: AutoprotocolRange | undefined;
}

export const AutoprotocolErrorCode = {
  UNDEFINED_CONTAINER_REF: {
    code: 9541,
    rule: "undefined-container-ref",
    severity: "error" as DiagnosticSeverity,
    message: (index: number, op: string, containerName: string) =>
      `Instruction #${index + 1} ('${op}') references undefined container '${containerName}' not declared in 'refs'.`,
  },
  NEGATIVE_VOLUME: {
    code: 9542,
    rule: "negative-volume",
    severity: "error" as DiagnosticSeverity,
    message: (index: number, op: string, volumeUl: number) =>
      `Instruction #${index + 1} ('${op}') specifies a negative volume (${volumeUl} uL).`,
  },
  NEGATIVE_DURATION: {
    code: 9543,
    rule: "negative-duration",
    severity: "error" as DiagnosticSeverity,
    message: (index: number, op: string, durationS: number) =>
      `Instruction #${index + 1} ('${op}') specifies a negative duration (${durationS} s).`,
  },
  TEMPERATURE_OUT_OF_RANGE: {
    code: 9544,
    rule: "temperature-out-of-range",
    severity: "error" as DiagnosticSeverity,
    message: (index: number, op: string, tempC: number, minC: number, maxC: number) =>
      `Instruction #${index + 1} ('${op}') temperature (${tempC} C) is outside valid range [${minC}, ${maxC}] C.`,
  },
  INVALID_THERMOCYCLE_CYCLES: {
    code: 9545,
    rule: "invalid-thermocycle-cycles",
    severity: "error" as DiagnosticSeverity,
    message: (index: number, cycles: number) =>
      `Thermocycle instruction #${index + 1} specifies an invalid cycle count (${cycles}).`,
  },
  EMPTY_PROTOCOL: {
    code: 9546,
    rule: "empty-protocol",
    severity: "warning" as DiagnosticSeverity,
    message: () => `Autoprotocol document defines no container 'refs' or 'instructions'.`,
  },
  JSON_PARSE_ERROR: {
    code: 9547,
    rule: "json-parse-error",
    severity: "error" as DiagnosticSeverity,
    message: (detail: string) => `Failed to parse Autoprotocol JSON: ${detail}.`,
  },
} as const;
