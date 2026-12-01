// SPDX-License-Identifier: AGPL-3.0-or-later

import { HmsErrorCode } from "./lints/index.js";

/** Diagnostic rule metadata catalog for USACE HEC-HMS basin models (`@modelscript/hec-hms`). */
export const HmsLintRules = {
  INVALID_AREA: {
    code: HmsErrorCode.INVALID_AREA,
    rule: "invalid-area",
    severity: "error" as const,
    message: (name: string, area: string) => `Subbasin '${name}' has invalid non-positive drainage area (${area}).`,
  },
  UNKNOWN_DOWNSTREAM: {
    code: HmsErrorCode.UNKNOWN_DOWNSTREAM,
    rule: "unknown-downstream",
    severity: "error" as const,
    message: (name: string, downstream: string) =>
      `Element '${name}' references unknown downstream element '${downstream}'.`,
  },
  TOPOLOGICAL_CYCLE: {
    code: HmsErrorCode.TOPOLOGICAL_CYCLE,
    rule: "topological-cycle",
    severity: "error" as const,
    message: (elementName: string) =>
      `Drainage network contains a topological cycle involving element '${elementName}'.`,
  },
  INVALID_CURVE_NUMBER: {
    code: HmsErrorCode.INVALID_CURVE_NUMBER,
    rule: "invalid-curve-number",
    severity: "error" as const,
    message: (name: string, curveNumber: string) =>
      `Subbasin '${name}' has out-of-bounds Curve Number (${curveNumber}). Must be in (0, 100].`,
  },
  INVALID_MUSKINGUM_X: {
    code: HmsErrorCode.INVALID_MUSKINGUM_X,
    rule: "invalid-muskingum-x",
    severity: "error" as const,
    message: (name: string, x: string) =>
      `Reach '${name}' has Muskingum X weighting factor (${x}) outside stable range [0.0, 0.5].`,
  },
  INVALID_MUSKINGUM_K: {
    code: HmsErrorCode.INVALID_MUSKINGUM_K,
    rule: "invalid-muskingum-k",
    severity: "error" as const,
    message: (name: string, k: string) => `Reach '${name}' has non-positive Muskingum travel time K (${k} hrs).`,
  },
};
