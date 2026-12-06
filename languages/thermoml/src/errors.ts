// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/thermoml — Pre-flight Diagnostic Error Definitions.
 *
 * Conforms to OpenModelica-style diagnostic formatting (M9651 - M9658).
 */

import type { ThermoMLRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: ThermoMLRange | undefined;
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

export const ThermoMLErrorCode = {
  MISSING_DATA_REPORT: {
    code: 9651,
    rule: "missing-data-report",
    severity: "error" as DiagnosticSeverity,
    message: () => `ThermoML document is missing required <DataReport> root element.`,
  },
  DUPLICATE_COMPOUND_NUM: {
    code: 9652,
    rule: "duplicate-compound-num",
    severity: "error" as DiagnosticSeverity,
    message: (orgNum: number) => `Duplicate Compound RegNum nOrgNum '${orgNum}' declared in ThermoML document.`,
  },
  MISSING_COMPOUND_REF: {
    code: 9653,
    rule: "missing-compound-ref",
    severity: "error" as DiagnosticSeverity,
    message: (datasetNum: number, orgNum: number) =>
      `PureOrMixtureData dataset #${datasetNum} references undefined Compound nOrgNum '${orgNum}'.`,
  },
  NEGATIVE_TEMPERATURE: {
    code: 9654,
    rule: "negative-temperature",
    severity: "error" as DiagnosticSeverity,
    message: (datasetNum: number, pointIdx: number, value: number) =>
      `PureOrMixtureData dataset #${datasetNum} point #${pointIdx} specifies non-positive temperature (${value} K).`,
  },
  NEGATIVE_PRESSURE: {
    code: 9655,
    rule: "negative-pressure",
    severity: "error" as DiagnosticSeverity,
    message: (datasetNum: number, pointIdx: number, value: number) =>
      `PureOrMixtureData dataset #${datasetNum} point #${pointIdx} specifies negative pressure (${value}).`,
  },
  INVALID_MOLE_FRACTION_SUM: {
    code: 9656,
    rule: "invalid-mole-fraction-sum",
    severity: "error" as DiagnosticSeverity,
    message: (datasetNum: number, pointIdx: number, sum: number) =>
      `PureOrMixtureData dataset #${datasetNum} point #${pointIdx} has invalid mole fraction sum (${sum.toFixed(6)}).`,
  },
  UNDEFINED_VARIABLE_NUMBER: {
    code: 9657,
    rule: "undefined-variable-number",
    severity: "warning" as DiagnosticSeverity,
    message: (datasetNum: number, varNum: number) =>
      `PureOrMixtureData dataset #${datasetNum} NumValues references undefined Variable nVarNumber '${varNum}'.`,
  },
  UNDEFINED_PROPERTY_NUMBER: {
    code: 9658,
    rule: "undefined-property-number",
    severity: "warning" as DiagnosticSeverity,
    message: (datasetNum: number, propNum: number) =>
      `PureOrMixtureData dataset #${datasetNum} NumValues references undefined Property nPropNumber '${propNum}'.`,
  },
} as const;
