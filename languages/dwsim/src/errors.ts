// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dwsim — Pre-flight Diagnostic Error Definitions.
 *
 * Conforms to OpenModelica-style diagnostic formatting (M9601 - M9608).
 */

import type { DwsimRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: DwsimRange | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?:
    | Array<{
        message: string;
        uri?: string | undefined;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
        line?: number | undefined;
        col?: number | undefined;
        endLine?: number | undefined;
        endCol?: number | undefined;
      }>
    | undefined;
}

export const DwsimErrorCode = {
  MISSING_SIMULATION_DATA: {
    code: 9601,
    rule: "missing-simulation-data",
    severity: "error" as DiagnosticSeverity,
    message: () => `DWSIM document is missing required <DWSIM_Simulation_Data> root element.`,
  },
  MISSING_PROPERTY_PACKAGE: {
    code: 9602,
    rule: "missing-property-package",
    severity: "error" as DiagnosticSeverity,
    message: () => `DWSIM flowsheet defines no <PropertyPackages> thermodynamic property package.`,
  },
  UNRESOLVED_PROPERTY_PACKAGE: {
    code: 9603,
    rule: "unresolved-property-package",
    severity: "error" as DiagnosticSeverity,
    message: (objName: string, pkgRef: string) =>
      `Simulation object '${objName}' references undefined property package '${pkgRef}'.`,
  },
  DANGLING_STREAM_CONNECTION: {
    code: 9604,
    rule: "dangling-stream-connection",
    severity: "error" as DiagnosticSeverity,
    message: (sourceName: string, direction: string, refId: string) =>
      `Connection on '${sourceName}' (${direction}) references undefined simulation object or stream '${refId}'.`,
  },
  INVALID_STREAM_TEMPERATURE: {
    code: 9605,
    rule: "invalid-stream-temperature",
    severity: "error" as DiagnosticSeverity,
    message: (streamName: string, value: number) =>
      `Material stream '${streamName}' specifies non-positive temperature (${value} K).`,
  },
  INVALID_STREAM_PRESSURE: {
    code: 9606,
    rule: "invalid-stream-pressure",
    severity: "error" as DiagnosticSeverity,
    message: (streamName: string, value: number) =>
      `Material stream '${streamName}' specifies non-positive pressure (${value} Pa).`,
  },
  DUPLICATE_OBJECT_ID: {
    code: 9607,
    rule: "duplicate-object-id",
    severity: "error" as DiagnosticSeverity,
    message: (id: string, kind: string) => `Duplicate ID or Name '${id}' declared on ${kind}.`,
  },
  NEGATIVE_MASS_FLOW: {
    code: 9608,
    rule: "negative-mass-flow",
    severity: "warning" as DiagnosticSeverity,
    message: (streamName: string, value: number) =>
      `Material stream '${streamName}' specifies negative mass flow (${value} kg/s).`,
  },
} as const;
