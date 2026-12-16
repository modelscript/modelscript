// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CleanroomModelSchema, CleanroomParameterSchema, DiagramPortSpec } from "@modelscript/runtime";

/**
 * CMG cleanroom reservoir physics archetype IDs matching `assets/cmg-std-lib/src/models.ts`.
 */
export const CmgArchetypeId = {
  PR_EOS_Z: 10,
  STARS_ARRHENIUS: 11,
  WARREN_ROOT_TRANSFER: 12,
} as const;

export type CmgArchetypeId = (typeof CmgArchetypeId)[keyof typeof CmgArchetypeId];

export type CmgModelCategory = "GEM Compositional EOS" | "STARS Thermal Kinetics" | "Dual-Porosity Transfer";

export interface CmgModelSpec {
  modelType: string;
  aliases?: string[];
  label: string;
  category: CmgModelCategory;
  archetypeId: CmgArchetypeId;
  description: string;
  provenance: string;
  params: Array<[key: string, defaultValue: number, unit?: string, description?: string]>;
}

const CATEGORY_COLORS: Record<CmgModelCategory, { fill: string; stroke: string; badge: string }> = {
  "GEM Compositional EOS": { fill: "#1e3a5f", stroke: "#38bdf8", badge: "GEM" },
  "STARS Thermal Kinetics": { fill: "#431407", stroke: "#fb923c", badge: "STARS" },
  "Dual-Porosity Transfer": { fill: "#1f3b2e", stroke: "#34d399", badge: "DPOR" },
};

/**
 * Generates a deterministic cleanroom parametric SVG block icon for a CMG reservoir physics model.
 */
export function generateCmgBlockSvg(modelType: string, category: CmgModelCategory): string {
  const c = CATEGORY_COLORS[category];
  const label = modelType.toUpperCase().slice(0, 11);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 88 48" width="88" height="48">` +
    `<rect x="2" y="2" width="84" height="44" rx="6" fill="${c.fill}" stroke="${c.stroke}" stroke-width="1.8"/>` +
    `<rect x="6" y="6" width="32" height="12" rx="3" fill="${c.stroke}" fill-opacity="0.22"/>` +
    `<text x="22" y="15" text-anchor="middle" font-family="monospace" font-size="7.2" fill="${c.stroke}">${c.badge}</text>` +
    `<text x="44" y="34" text-anchor="middle" font-family="monospace" font-size="9.0" font-weight="bold" fill="#f8fafc">${label}</text>` +
    `</svg>`
  );
}

function defaultPortsForCategory(category: CmgModelCategory): DiagramPortSpec[] {
  switch (category) {
    case "GEM Compositional EOS":
      return [
        { name: "pressure", kind: "signal", side: "left", dx: 0, dy: 14 },
        { name: "temperature", kind: "signal", side: "left", dx: 0, dy: 34 },
        { name: "zFactor", kind: "signal", side: "right", dx: 88, dy: 24 },
      ];
    case "STARS Thermal Kinetics":
      return [
        { name: "temperature", kind: "signal", side: "left", dx: 0, dy: 14 },
        { name: "conc", kind: "signal", side: "left", dx: 0, dy: 34 },
        { name: "heatRate", kind: "thermal", side: "right", dx: 88, dy: 16 },
        { name: "muOil", kind: "signal", side: "right", dx: 88, dy: 32 },
      ];
    case "Dual-Porosity Transfer":
      return [
        { name: "pFracture", kind: "fluid", side: "left", dx: 0, dy: 24 },
        { name: "qTransfer", kind: "fluid", side: "right", dx: 88, dy: 16 },
        { name: "pMatrix", kind: "signal", side: "right", dx: 88, dy: 32 },
      ];
  }
}

export const CMG_MODEL_SPECS: CmgModelSpec[] = [
  {
    modelType: "pr_eos_z",
    aliases: ["PR_EOS_Z", "CMG_PR_EOS_Z", "GEM_PR_EOS"],
    label: "Peng-Robinson / SRK Cubic EOS Z-Factor",
    category: "GEM Compositional EOS",
    archetypeId: CmgArchetypeId.PR_EOS_Z,
    description:
      "Solves the Peng-Robinson (1976) or Soave-Redlich-Kwong (1972) cubic equation of state for real-gas compressibility factor Z, dimensionless A/B parameters, and molar density.",
    provenance: "Peng & Robinson (1976) Ind. Eng. Chem. Fundam. 15(1):59-64; Soave (1972) Chem. Eng. Sci. 27:1197",
    params: [
      ["pcKpa", 4600.0, "kPa", "Pseudo-critical pressure"],
      ["tcK", 304.2, "K", "Pseudo-critical temperature"],
      ["acentric", 0.225, "1", "Pitzer acentric factor"],
      ["eosType", 0.0, "1", "0 = Peng-Robinson, 1 = Soave-Redlich-Kwong"],
    ],
  },
  {
    modelType: "stars_arrhenius",
    aliases: ["STARS_ARRHENIUS", "CMG_STARS_ARRHENIUS", "ARRHENIUS_KINETICS"],
    label: "STARS Arrhenius Reaction & Thermal Viscosity",
    category: "STARS Thermal Kinetics",
    archetypeId: CmgArchetypeId.STARS_ARRHENIUS,
    description:
      "Computes Arrhenius thermal reaction rate constant, exothermic reaction heat generation rate, cumulative reaction extent, and Andrade temperature-dependent oil viscosity thinning.",
    provenance: "Arrhenius (1889) Z. Phys. Chem. 4:226; Andrade (1930) Nature 125:309; CMG STARS Technical Reference",
    params: [
      ["freqFactor", 1.0e5, "1/d", "Arrhenius pre-exponential frequency factor"],
      ["activationEnergy", 42000.0, "J/mol", "Activation energy Ea"],
      ["enthalpy", 180000.0, "J/mol", "Reaction enthalpy of combustion/cracking"],
      ["muBase", 25.0, "cP", "Reference oil viscosity at tRefK"],
      ["tRefK", 338.15, "K", "Reference reservoir temperature"],
      ["viscBeta", 2200.0, "K", "Andrade thermal viscosity thinning coefficient"],
    ],
  },
  {
    modelType: "warren_root_transfer",
    aliases: ["WARREN_ROOT_TRANSFER", "CMG_WARREN_ROOT", "DUALPOR_TRANSFER"],
    label: "Warren-Root Dual-Porosity Matrix-Fracture Transfer",
    category: "Dual-Porosity Transfer",
    archetypeId: CmgArchetypeId.WARREN_ROOT_TRANSFER,
    description:
      "Computes Kazemi 3D shape factor and implicit backward-Euler Warren-Root (1963) matrix-to-fracture fluid transfer rate in naturally fractured dual-porosity reservoirs.",
    provenance: "Warren & Root (1963) SPEJ 3(3):245-255; Kazemi et al. (1976) SPEJ 16(6):317-326",
    params: [
      ["kMatrix", 5.0, "mD", "Matrix block permeability"],
      ["dxFrac", 4.0, "m", "Fracture spacing in I direction"],
      ["dyFrac", 4.0, "m", "Fracture spacing in J direction"],
      ["dzFrac", 2.0, "m", "Fracture spacing in K direction"],
      ["muOil", 1.5, "cP", "Fluid viscosity"],
      ["vBulk", 6250.0, "m3", "Grid block bulk volume"],
      ["cDarcy", 8.527e-5, "1", "Darcy unit conversion factor"],
      ["vpMatCt", 0.002, "m3/kPa", "Matrix storage capacity Vp_m * ct"],
      ["pMatInit", 15000.0, "kPa", "Initial matrix pressure"],
    ],
  },
];

/**
 * Converts `CMG_MODEL_SPECS` into shared `@modelscript/runtime` `CleanroomModelSchema[]`
 * with cleanroom parametric SVG icons and port layouts.
 */
export function buildCmgSchemas(): CleanroomModelSchema[] {
  return CMG_MODEL_SPECS.map((spec) => {
    const parameters: CleanroomParameterSchema[] = spec.params.map(([key, defaultValue, unit, description]) => ({
      key,
      type: "real",
      defaultValue,
      unit,
      description,
    }));
    return {
      namePath: `cmg:${spec.modelType}`,
      name: spec.modelType,
      aliases: spec.aliases,
      label: spec.label,
      category: spec.category,
      domain: "subsurface",
      description: spec.description,
      provenance: spec.provenance,
      symbolKind: "cmg_physics_model",
      width: 88,
      height: 48,
      svg: generateCmgBlockSvg(spec.modelType, spec.category),
      ports: defaultPortsForCategory(spec.category),
      parameters,
      wasmKernel: spec.modelType,
      extra: {
        archetypeId: spec.archetypeId,
      },
    };
  });
}
