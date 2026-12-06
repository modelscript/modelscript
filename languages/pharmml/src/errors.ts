// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pharmml — Pre-flight Pharmacometrics Diagnostic Definitions.
 */

import type { PharmmlRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: PharmmlRange | undefined;
}

export const PharmmlErrorCode = {
  MISSING_STRUCTURAL_PARAMETER: {
    code: 9401,
    rule: "missing-structural-parameter",
    severity: "error" as DiagnosticSeverity,
    message: (variableId: string, symbolId: string) =>
      `Structural model variable '${variableId}' references undeclared parameter or symbol '${symbolId}'.`,
  },
  INVALID_VARIABILITY_LEVEL: {
    code: 9402,
    rule: "invalid-variability-level",
    severity: "error" as DiagnosticSeverity,
    message: (contextId: string, levelDetail: string) =>
      `Invalid variability level or model type '${levelDetail}' in '${contextId}'.`,
  },
  NEGATIVE_CLEARANCE_OR_VOLUME: {
    code: 9403,
    rule: "negative-clearance-or-volume",
    severity: "error" as DiagnosticSeverity,
    message: (paramId: string, kind: "clearance" | "volume", value: number) =>
      `Pharmacokinetic ${kind} parameter '${paramId}' specifies non-positive value (${value}).`,
  },
  UNDEFINED_OBSERVATION_OUTPUT: {
    code: 9404,
    rule: "undefined-observation-output",
    severity: "error" as DiagnosticSeverity,
    message: (obsId: string, outputId: string) =>
      `Observation model '${obsId}' references undefined structural output '${outputId}'.`,
  },
  NEGATIVE_DOSE_AMOUNT: {
    code: 9405,
    rule: "negative-dose-amount",
    severity: "error" as DiagnosticSeverity,
    message: (interventionId: string, amount: number) =>
      `Trial design intervention '${interventionId}' specifies non-positive dose amount (${amount}).`,
  },
  INVALID_ARM_SIZE: {
    code: 9406,
    rule: "invalid-arm-size",
    severity: "error" as DiagnosticSeverity,
    message: (armId: string, size: number) =>
      `Trial design arm '${armId}' specifies non-positive subject size (${size}).`,
  },
  EMPTY_STRUCTURAL_MODEL: {
    code: 9407,
    rule: "empty-structural-model",
    severity: "warning" as DiagnosticSeverity,
    message: (modelName: string) =>
      `PharmML model '${modelName}' does not define any structural variables or differential equations.`,
  },
} as const;
