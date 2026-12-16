// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CleanroomModelSchema, CleanroomParameterSchema, DiagramPortSpec } from "@modelscript/runtime";

/**
 * INTERSECT cleanroom physics & field-management archetype IDs matching
 * `assets/intersect-std-lib/src/models.ts`.
 */
export const IntersectArchetypeId = {
  IX_PEACEMAN_WI: 10,
  IX_FM_RATE_CLAMP: 11,
  IX_VFP_BHP_LIFT: 12,
} as const;

export type IntersectArchetypeId = (typeof IntersectArchetypeId)[keyof typeof IntersectArchetypeId];

export type IntersectModelCategory = "Wells & Completions" | "Field Management" | "Surface & VFP";

export interface IntersectModelSpec {
  modelType: string;
  aliases?: string[];
  label: string;
  category: IntersectModelCategory;
  archetypeId: IntersectArchetypeId;
  description: string;
  provenance: string;
  params: Array<[key: string, defaultValue: number, unit?: string, description?: string]>;
}

const CATEGORY_COLORS: Record<IntersectModelCategory, { fill: string; stroke: string; badge: string }> = {
  "Wells & Completions": { fill: "#3f2718", stroke: "#f59e0b", badge: "WELL" },
  "Field Management": { fill: "#1e3a5f", stroke: "#38bdf8", badge: "IXPY" },
  "Surface & VFP": { fill: "#1f3b2e", stroke: "#34d399", badge: "VFP" },
};

/**
 * Generates a deterministic cleanroom parametric SVG block icon for an INTERSECT model.
 */
export function generateIntersectBlockSvg(modelType: string, category: IntersectModelCategory): string {
  const c = CATEGORY_COLORS[category];
  const label = modelType.toUpperCase().slice(0, 9);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 84 48" width="84" height="48">` +
    `<rect x="2" y="2" width="80" height="44" rx="6" fill="${c.fill}" stroke="${c.stroke}" stroke-width="1.8"/>` +
    `<rect x="6" y="6" width="28" height="12" rx="3" fill="${c.stroke}" fill-opacity="0.22"/>` +
    `<text x="20" y="15" text-anchor="middle" font-family="monospace" font-size="7.2" fill="${c.stroke}">${c.badge}</text>` +
    `<text x="42" y="34" text-anchor="middle" font-family="monospace" font-size="9.5" font-weight="bold" fill="#f8fafc">${label}</text>` +
    `</svg>`
  );
}

function defaultPortsForCategory(category: IntersectModelCategory): DiagramPortSpec[] {
  switch (category) {
    case "Wells & Completions":
      return [
        { name: "reservoir", kind: "fluid", side: "left", dx: 0, dy: 24 },
        { name: "bhp", kind: "signal", side: "top", dx: 42, dy: 0 },
        { name: "rate", kind: "fluid", side: "right", dx: 84, dy: 24 },
      ];
    case "Field Management":
      return [
        { name: "pressure", kind: "signal", side: "left", dx: 0, dy: 14 },
        { name: "waterCut", kind: "signal", side: "left", dx: 0, dy: 34 },
        { name: "clampedRate", kind: "fluid", side: "right", dx: 84, dy: 16 },
        { name: "effBhp", kind: "signal", side: "right", dx: 84, dy: 32 },
      ];
    case "Surface & VFP":
      return [
        { name: "rateIn", kind: "fluid", side: "left", dx: 0, dy: 16 },
        { name: "thp", kind: "signal", side: "left", dx: 0, dy: 32 },
        { name: "bhpReq", kind: "signal", side: "right", dx: 84, dy: 24 },
      ];
  }
}

export const INTERSECT_MODEL_SPECS: IntersectModelSpec[] = [
  {
    modelType: "ix_peaceman_wi",
    aliases: ["IX_PEACEMAN_WI", "PEACEMAN_WI", "WELL_COMPLETION_WI"],
    label: "INTERSECT Peaceman Completion Index",
    category: "Wells & Completions",
    archetypeId: IntersectArchetypeId.IX_PEACEMAN_WI,
    description:
      "Peaceman (1978, 1983) anisotropic well productivity index WI = unitFactor * 2*pi*sqrt(kx*ky)*h / (ln(r_o/r_w) + skin).",
    provenance: "Peaceman (1978) SPEJ 18(3):183-194; Peaceman (1983) SPEJ 23(3):531-543",
    params: [
      ["kx", 100.0, "mD", "Grid block permeability in X direction"],
      ["ky", 100.0, "mD", "Grid block permeability in Y direction"],
      ["h", 50.0, "ft", "Completion net pay thickness dz"],
      ["dx", 100.0, "ft", "Grid block dimension dx"],
      ["dy", 100.0, "ft", "Grid block dimension dy"],
      ["rw", 0.25, "ft", "Wellbore radius"],
      ["skin", 0.0, "1", "Formation damage skin factor"],
      ["unitFactor", 1.0, "1", "Unit conversion constant (1.0 canonical, 0.001127 FIELD)"],
    ],
  },
  {
    modelType: "ix_fm_rate_clamp",
    aliases: ["IX_FM_RATE_CLAMP", "FM_RATE_CLAMP", "WELL_CONSTRAINT"],
    label: "IxPy Field Management Rate & BHP Clamp",
    category: "Field Management",
    archetypeId: IntersectArchetypeId.IX_FM_RATE_CLAMP,
    description:
      "Evaluates IxPy / WELL_CONSTRAINT well operating limits (MAX_OIL_RATE, MIN_BHP, MAX_WATER_CUT, MAX_GAS_RATE, SHUT).",
    provenance: "Aziz & Settari (1979) Petroleum Reservoir Simulation; Peaceman (1978) SPEJ",
    params: [
      ["maxOilRate", 2000.0, "stb/d", "Maximum allowed oil rate (MAX_OIL_RATE)"],
      ["minBhp", 1500.0, "psia", "Minimum allowed bottom-hole pressure (MIN_BHP)"],
      ["maxWaterCut", 0.8, "1", "Maximum water cut trigger before shut-in (MAX_WATER_CUT)"],
      ["maxGasRate", 5000.0, "Mscf/d", "Maximum allowed gas rate (MAX_GAS_RATE)"],
      ["wellIndex", 10.0, "stb/(d*psi)", "Effective well productivity index"],
      ["shutFlag", 0.0, "1", "Forced shut-in trigger (1 = SHUT, 0 = OPEN)"],
    ],
  },
  {
    modelType: "ix_vfp_bhp_lift",
    aliases: ["IX_VFP_BHP_LIFT", "VFP_BHP_LIFT", "SURFACE_NETWORK_VFP"],
    label: "INTERSECT VFP Tubing Lift Curve",
    category: "Surface & VFP",
    archetypeId: IntersectArchetypeId.IX_VFP_BHP_LIFT,
    description:
      "Vertical Flow Performance tubing lift model combining hydrostatic head and quadratic friction drop (or 2D bilinear VFP table).",
    provenance: "Beggs & Brill (1973) JPT 25(5):607-617; OPM Flow Reference Manual (VFPPROD)",
    params: [
      ["depth", 8000.0, "ft", "Vertical tubing depth"],
      ["gradHydro", 0.35, "psi/ft", "Hydrostatic fluid pressure gradient"],
      ["fricCoeff", 1.5e-5, "psi/(stb/d)^2", "Quadratic tubing friction coefficient"],
      ["thpMin", 150.0, "psia", "Minimum tubing head pressure"],
    ],
  },
];

/**
 * Converts `INTERSECT_MODEL_SPECS` into shared `@modelscript/runtime` `CleanroomModelSchema[]`
 * with cleanroom parametric SVG icons and port layouts.
 */
export function buildIntersectSchemas(): CleanroomModelSchema[] {
  return INTERSECT_MODEL_SPECS.map((spec) => {
    const parameters: CleanroomParameterSchema[] = spec.params.map(([key, defaultValue, unit, description]) => ({
      key,
      type: "real",
      defaultValue,
      unit,
      description,
    }));
    return {
      namePath: `intersect:${spec.modelType}`,
      name: spec.modelType,
      aliases: spec.aliases,
      label: spec.label,
      category: spec.category,
      domain: "subsurface",
      description: spec.description,
      provenance: spec.provenance,
      symbolKind: "intersect_physics_model",
      width: 84,
      height: 48,
      svg: generateIntersectBlockSvg(spec.modelType, spec.category),
      ports: defaultPortsForCategory(spec.category),
      parameters,
      wasmKernel: spec.modelType,
      extra: {
        archetypeId: spec.archetypeId,
      },
    };
  });
}
