// SPDX-License-Identifier: AGPL-3.0-or-later

import { AsmErrorCode } from "./lints/index.js";

/** Diagnostic rule metadata catalog for IWA Activated Sludge Models (`@modelscript/asm`). */
export const AsmLintRules = {
  INVALID_PLANT_NAME: {
    code: AsmErrorCode.INVALID_PLANT_NAME,
    rule: "invalid-plant-name",
    severity: "error" as const,
    message: () => "Wastewater plant must have a non-empty identifier name.",
  },
  NON_POSITIVE_VOLUME: {
    code: AsmErrorCode.NON_POSITIVE_VOLUME,
    rule: "non-positive-volume",
    severity: "error" as const,
    message: (reactorName: string, volumeM3: string) =>
      `Bioreactor '${reactorName}' has non-positive volume (${volumeM3} m3).`,
  },
  MISSING_AERATION: {
    code: AsmErrorCode.MISSING_AERATION,
    rule: "missing-aeration",
    severity: "warning" as const,
    message: (reactorName: string) =>
      `Aerobic bioreactor '${reactorName}' lacks positive aeration (kla <= 0 or do_target <= 0). Biomass may suffer oxygen starvation.`,
  },
  NEGATIVE_CONCENTRATION: {
    code: AsmErrorCode.NEGATIVE_CONCENTRATION,
    rule: "negative-concentration",
    severity: "error" as const,
    message: (component: string, value: string) =>
      `Influent component '${component}' has negative concentration (${value} g/m3).`,
  },
  INVALID_CLARIFIER_GEOMETRY: {
    code: AsmErrorCode.INVALID_CLARIFIER_GEOMETRY,
    rule: "invalid-clarifier-geometry",
    severity: "error" as const,
    message: (clarifierName: string, areaM2: string, heightM: string) =>
      `Clarifier '${clarifierName}' has non-positive dimensions (area=${areaM2} m2, depth=${heightM} m).`,
  },
};
