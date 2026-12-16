// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cmg — Pre-flight Diagnostic Error Definitions (M9401 - M9410).
 */

import type { CmgRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: CmgRange | undefined;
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

export const CmgErrorCode = {
  INVALID_GRID_DIMENSIONS: {
    code: 9401,
    rule: "invalid-grid-dimensions",
    severity: "error" as DiagnosticSeverity,
    message: (ni: number, nj: number, nk: number) =>
      `CMG grid dimensions must be strictly positive integers (got ${ni} x ${nj} x ${nk}).`,
  },
  POROSITY_OUT_OF_RANGE: {
    code: 9402,
    rule: "porosity-out-of-range",
    severity: "error" as DiagnosticSeverity,
    message: (val: number, label = "porosity") =>
      `CMG reservoir ${label} (${val}) must be strictly greater than 0.0 and less than 1.0.`,
  },
  NON_POSITIVE_PERMEABILITY: {
    code: 9403,
    rule: "non-positive-permeability",
    severity: "error" as DiagnosticSeverity,
    message: (prop: string, val: number) =>
      `CMG reservoir permeability '${prop}' (${val} mD) must be strictly positive.`,
  },
  MOLE_FRACTION_SUM_MISMATCH: {
    code: 9404,
    rule: "mole-fraction-sum-mismatch",
    severity: "error" as DiagnosticSeverity,
    message: (sum: number) => `GEM compositional global mole fractions must sum to 1.0 (got ${sum.toFixed(6)}).`,
  },
  MISSING_EOS_MODEL: {
    code: 9405,
    rule: "missing-eos-model",
    severity: "error" as DiagnosticSeverity,
    message: () => `GEM compositional simulation mode requires an Equation of State ('*MODEL *PR' or '*MODEL *SRK').`,
  },
  INVALID_THERMAL_CONDITION: {
    code: 9406,
    rule: "invalid-thermal-condition",
    severity: "error" as DiagnosticSeverity,
    message: (detail: string) => `STARS thermal condition is non-physical: ${detail}.`,
  },
  MISSING_FRACTURE_SPACING: {
    code: 9407,
    rule: "missing-fracture-spacing",
    severity: "error" as DiagnosticSeverity,
    message: () =>
      `Dual-porosity/dual-permeability reservoir ('*DUALPOR' / '*DUALPERM') requires fracture spacing ('*DIFRAC').`,
  },
  UNDEFINED_WELL_REFERENCE: {
    code: 9408,
    rule: "undefined-well-reference",
    severity: "error" as DiagnosticSeverity,
    message: (wellName: string, keyword: string) =>
      `Keyword '${keyword}' references undefined well '${wellName}' not declared via '*WELL', '*PRODUCER', or '*INJECTOR'.`,
  },
  PERFORATION_OUT_OF_BOUNDS: {
    code: 9409,
    rule: "perforation-out-of-bounds",
    severity: "error" as DiagnosticSeverity,
    message: (wellName: string, i: number, j: number, k1: number, k2: number, ni: number, nj: number, nk: number) =>
      `Well '${wellName}' perforation (${i}, ${j}, ${k1}:${k2}) exceeds grid bounds (${ni}, ${nj}, ${nk}).`,
  },
  INCOMPLETE_STARS_REACTION: {
    code: 9410,
    rule: "incomplete-stars-reaction",
    severity: "error" as DiagnosticSeverity,
    message: (reactionName: string, missing: string) => `STARS reaction '${reactionName}' is missing ${missing}.`,
  },
} as const;
