// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/tnavigator — Pre-flight Diagnostic Error Definitions (M9301 - M9306).
 */

import type { DiagnosticItem, DiagnosticSeverity } from "@modelscript/eclipse";

export type { DiagnosticItem, DiagnosticSeverity };

export const TNavigatorErrorCode = {
  INVALID_UNCERTAINTY_BOUNDS: {
    code: 9301,
    rule: "invalid-uncertainty-bounds",
    severity: "error" as DiagnosticSeverity,
    message: (name: string, min: number, max: number) =>
      `Uncertainty parameter '${name}' has invalid bounds: min (${min}) must be strictly less than max (${max}).`,
  },
  INVALID_DISTRIBUTION_STDDEV: {
    code: 9302,
    rule: "invalid-distribution-stddev",
    severity: "error" as DiagnosticSeverity,
    message: (name: string, distribution: string, stdDev: number | undefined) =>
      `Uncertainty parameter '${name}' with distribution '${distribution}' requires strictly positive stdDev (got ${stdDev ?? "undefined"}).`,
  },
  NEGATIVE_HM_WEIGHT: {
    code: 9303,
    rule: "negative-hm-weight",
    severity: "error" as DiagnosticSeverity,
    message: (name: string, weight: number) =>
      `History matching objective '${name}' must have strictly positive weight (got ${weight}).`,
  },
  UNDEFINED_HM_WELL: {
    code: 9304,
    rule: "undefined-hm-well",
    severity: "error" as DiagnosticSeverity,
    message: (name: string, wellName: string) =>
      `HM_OBJECTIVE '${name}' targets well '${wellName}' not defined in WELSPECS.`,
  },
  EMPTY_ARITHMETIC_BLOCK: {
    code: 9305,
    rule: "empty-arithmetic-block",
    severity: "error" as DiagnosticSeverity,
    message: () => `ARITHMETIC block contains no assignment expressions.`,
  },
  UNCLOSED_PYTHON_WORKFLOW: {
    code: 9306,
    rule: "unclosed-python-workflow",
    severity: "error" as DiagnosticSeverity,
    message: () => `Unclosed PYTHON_SCRIPT workflow block: missing matching END_PYTHON_SCRIPT.`,
  },
} as const;
