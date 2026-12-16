// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CleanroomModelSchema, CleanroomParameterSchema, DiagramPortSpec } from "@modelscript/runtime";

/**
 * RFD tNavigator cleanroom UQ / HM / Grid Arithmetic archetype IDs matching
 * `assets/tnavigator-std-lib/src/models.ts`.
 */
export const TNavigatorArchetypeId = {
  LHS_QUANTILE: 10,
  HM_RMSE: 11,
  ARITH_MULT: 12,
} as const;

export type TNavigatorArchetypeId = (typeof TNavigatorArchetypeId)[keyof typeof TNavigatorArchetypeId];

export type TNavigatorModelCategory = "Uncertainty Quantification" | "History Matching" | "Grid Arithmetic";

export interface TNavigatorModelSpec {
  modelType: string;
  aliases?: string[];
  label: string;
  category: TNavigatorModelCategory;
  archetypeId: TNavigatorArchetypeId;
  description: string;
  provenance: string;
  params: Array<[key: string, defaultValue: number, unit?: string, description?: string]>;
}

const CATEGORY_COLORS: Record<TNavigatorModelCategory, { fill: string; stroke: string; badge: string }> = {
  "Uncertainty Quantification": { fill: "#1e3a5f", stroke: "#38bdf8", badge: "UQ" },
  "History Matching": { fill: "#3b1f3a", stroke: "#e879f9", badge: "HM" },
  "Grid Arithmetic": { fill: "#1f3b2e", stroke: "#34d399", badge: "ARITH" },
};

/**
 * Generates a deterministic cleanroom parametric SVG block icon for a tNavigator UQ/HM/Arithmetic model.
 */
export function generateTNavigatorBlockSvg(modelType: string, category: TNavigatorModelCategory): string {
  const c = CATEGORY_COLORS[category];
  const label = modelType.toUpperCase().slice(0, 10);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 88 48" width="88" height="48">` +
    `<rect x="2" y="2" width="84" height="44" rx="6" fill="${c.fill}" stroke="${c.stroke}" stroke-width="1.8"/>` +
    `<rect x="6" y="6" width="32" height="12" rx="3" fill="${c.stroke}" fill-opacity="0.22"/>` +
    `<text x="22" y="15" text-anchor="middle" font-family="monospace" font-size="7.2" fill="${c.stroke}">${c.badge}</text>` +
    `<text x="44" y="34" text-anchor="middle" font-family="monospace" font-size="9.0" font-weight="bold" fill="#f8fafc">${label}</text>` +
    `</svg>`
  );
}

function defaultPortsForCategory(category: TNavigatorModelCategory): DiagramPortSpec[] {
  switch (category) {
    case "Uncertainty Quantification":
      return [
        { name: "u", kind: "signal", side: "left", dx: 0, dy: 24 },
        { name: "sample", kind: "signal", side: "right", dx: 88, dy: 16 },
        { name: "stats", kind: "signal", side: "right", dx: 88, dy: 32 },
      ];
    case "History Matching":
      return [
        { name: "simValue", kind: "signal", side: "left", dx: 0, dy: 14 },
        { name: "obsValue", kind: "signal", side: "left", dx: 0, dy: 34 },
        { name: "rmse", kind: "signal", side: "right", dx: 88, dy: 16 },
        { name: "residual", kind: "signal", side: "right", dx: 88, dy: 32 },
      ];
    case "Grid Arithmetic":
      return [
        { name: "baseValue", kind: "signal", side: "left", dx: 0, dy: 14 },
        { name: "multiplier", kind: "signal", side: "left", dx: 0, dy: 34 },
        { name: "value", kind: "signal", side: "right", dx: 88, dy: 24 },
      ];
  }
}

export const TNAVIGATOR_MODEL_SPECS: TNavigatorModelSpec[] = [
  {
    modelType: "lhs_quantile",
    aliases: ["LHS_QUANTILE", "TNAV_LHS_QUANTILE", "UNCERTAINTY_QUANTILE", "UNCERTAINTY"],
    label: "LHS Quantile Sampler (UNCERTAINTY)",
    category: "Uncertainty Quantification",
    archetypeId: TNavigatorArchetypeId.LHS_QUANTILE,
    description:
      "Latin Hypercube Sampling inverse-CDF quantile transformer supporting Uniform (0), Triangular (1), Normal (2), and Lognormal (3) parameter distributions with online ensemble mean/stdDev tracking.",
    provenance:
      "McKay, Beckman & Conover (1979) Technometrics 21(2):239-245; Acklam (2003) Inverse Normal CDF Rational Approximation",
    params: [
      ["distKind", 0.0, "1", "Distribution code: 0=UNIFORM, 1=TRIANGULAR, 2=NORMAL, 3=LOGNORMAL"],
      ["minVal", 0.5, "1", "Lower truncation bound"],
      ["maxVal", 1.5, "1", "Upper truncation bound"],
      ["meanOrMode", 1.0, "1", "Distribution mode (Triangular) or mean (Normal/Lognormal)"],
      ["stdDev", 0.15, "1", "Standard deviation (Normal/Lognormal)"],
    ],
  },
  {
    modelType: "hm_rmse",
    aliases: ["HM_RMSE", "TNAV_HM_RMSE", "HM_OBJECTIVE_RMSE", "HM_OBJECTIVE"],
    label: "History Matching RMSE Evaluator (HM_OBJECTIVE)",
    category: "History Matching",
    archetypeId: TNavigatorArchetypeId.HM_RMSE,
    description:
      "Weighted history-matching root-mean-square error and chi-squared residual accumulator across well/field production and pressure observations.",
    provenance:
      "Oliver, Reynolds & Liu (2008) Inverse Theory for Petroleum Reservoir Characterization and History Matching; Tarantola (2005)",
    params: [
      ["observedValue", 1800.0, "1", "Default observed target value when IO obsValue is omitted"],
      ["weight", 1.0, "1", "Default objective weight when IO weight is omitted"],
      ["obsSigma", 100.0, "1", "Observation error standard deviation for normalized chi-squared error"],
      ["singleStep", 0.0, "1", "0=accumulate across evaluations, 1=reset state on each evaluation"],
    ],
  },
  {
    modelType: "arith_mult",
    aliases: ["ARITH_MULT", "TNAV_ARITH_MULT", "ARITHMETIC_MULTIPLIER", "ARITHMETIC"],
    label: "Grid Arithmetic Multiplier (ARITHMETIC)",
    category: "Grid Arithmetic",
    archetypeId: TNavigatorArchetypeId.ARITH_MULT,
    description:
      "Bounded affine-power grid array arithmetic evaluator computing clamp(scale * multiplier * x^exponent + offset, minBound, maxBound) for PORO/PERMX/PERMY/PERMZ blocks.",
    provenance: "Standard Reservoir Grid Array Algebra & Box-Constrained Property Scaling (Aziz & Settari 1979)",
    params: [
      ["scale", 1.0, "1", "Static ARITHMETIC multiplier scale factor"],
      ["offset", 0.0, "1", "Additive shift term"],
      ["exponent", 1.0, "1", "Power exponent applied to baseValue"],
      ["minBound", 1.0e-4, "1", "Physical lower clamping bound"],
      ["maxBound", 1.0e6, "1", "Physical upper clamping bound"],
    ],
  },
];

/**
 * Converts `TNAVIGATOR_MODEL_SPECS` into shared `@modelscript/runtime` `CleanroomModelSchema[]`
 * with cleanroom parametric SVG icons and port layouts.
 */
export function buildTNavigatorSchemas(): CleanroomModelSchema[] {
  return TNAVIGATOR_MODEL_SPECS.map((spec) => {
    const parameters: CleanroomParameterSchema[] = spec.params.map(([key, defaultValue, unit, description]) => ({
      key,
      type: "real",
      defaultValue,
      unit,
      description,
    }));
    return {
      namePath: `tnavigator:${spec.modelType}`,
      name: spec.modelType,
      aliases: spec.aliases,
      label: spec.label,
      category: spec.category,
      domain: "subsurface",
      description: spec.description,
      provenance: spec.provenance,
      symbolKind: "tnavigator_uq_model",
      width: 88,
      height: 48,
      svg: generateTNavigatorBlockSvg(spec.modelType, spec.category),
      ports: defaultPortsForCategory(spec.category),
      parameters,
      wasmKernel: spec.modelType,
      extra: {
        archetypeId: spec.archetypeId,
      },
    };
  });
}
