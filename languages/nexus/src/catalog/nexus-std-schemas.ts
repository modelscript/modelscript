// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CleanroomModelSchema, CleanroomParameterSchema, DiagramPortSpec } from "@modelscript/runtime";

/**
 * Nexus cleanroom surface hydraulics & nodal physics archetype IDs matching
 * `assets/nexus-std-lib/src/models.ts`.
 */
export const NexusArchetypeId = {
  BEGGS_BRILL_DP: 10,
  CHOKE_GILBERT: 11,
  NODAL_RESIDUAL: 12,
} as const;

export type NexusArchetypeId = (typeof NexusArchetypeId)[keyof typeof NexusArchetypeId];

export type NexusModelCategory = "Surface Hydraulics" | "Choke & Flow Control" | "Nodal Network";

export interface NexusModelSpec {
  modelType: string;
  aliases?: string[];
  label: string;
  category: NexusModelCategory;
  archetypeId: NexusArchetypeId;
  description: string;
  provenance: string;
  params: Array<[key: string, defaultValue: number, unit?: string, description?: string]>;
}

const CATEGORY_COLORS: Record<NexusModelCategory, { fill: string; stroke: string; badge: string }> = {
  "Surface Hydraulics": { fill: "#1e3a5f", stroke: "#38bdf8", badge: "PIPE" },
  "Choke & Flow Control": { fill: "#3f2718", stroke: "#f59e0b", badge: "CHOKE" },
  "Nodal Network": { fill: "#1f3b2e", stroke: "#34d399", badge: "NODE" },
};

/**
 * Generates a deterministic cleanroom parametric SVG block icon for a Nexus surface network model.
 */
export function generateNexusBlockSvg(modelType: string, category: NexusModelCategory): string {
  const c = CATEGORY_COLORS[category];
  const label = modelType.toUpperCase().slice(0, 11);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 88 48" width="88" height="48">` +
    `<rect x="2" y="2" width="84" height="44" rx="6" fill="${c.fill}" stroke="${c.stroke}" stroke-width="1.8"/>` +
    `<rect x="6" y="6" width="34" height="12" rx="3" fill="${c.stroke}" fill-opacity="0.22"/>` +
    `<text x="23" y="15" text-anchor="middle" font-family="monospace" font-size="7.2" fill="${c.stroke}">${c.badge}</text>` +
    `<text x="44" y="34" text-anchor="middle" font-family="monospace" font-size="9.0" font-weight="bold" fill="#f8fafc">${label}</text>` +
    `</svg>`
  );
}

function defaultPortsForCategory(category: NexusModelCategory): DiagramPortSpec[] {
  switch (category) {
    case "Surface Hydraulics":
      return [
        { name: "inlet", kind: "fluid", side: "left", dx: 0, dy: 24 },
        { name: "outlet", kind: "fluid", side: "right", dx: 88, dy: 24 },
        { name: "dp", kind: "signal", side: "top", dx: 44, dy: 0 },
      ];
    case "Choke & Flow Control":
      return [
        { name: "upstream", kind: "fluid", side: "left", dx: 0, dy: 24 },
        { name: "downstream", kind: "fluid", side: "right", dx: 88, dy: 24 },
        { name: "rate", kind: "signal", side: "top", dx: 44, dy: 0 },
      ];
    case "Nodal Network":
      return [
        { name: "in1", kind: "fluid", side: "left", dx: 0, dy: 14 },
        { name: "in2", kind: "fluid", side: "left", dx: 0, dy: 34 },
        { name: "out", kind: "fluid", side: "right", dx: 88, dy: 24 },
      ];
  }
}

export const NEXUS_MODEL_SPECS: NexusModelSpec[] = [
  {
    modelType: "beggs_brill_dp",
    aliases: ["BEGGS_BRILL_DP", "BEGGS_BRILL", "FLOWLINE_DP"],
    label: "Beggs & Brill Multiphase Pipe Drop",
    category: "Surface Hydraulics",
    archetypeId: NexusArchetypeId.BEGGS_BRILL_DP,
    description:
      "Beggs & Brill (1973) multiphase inclined pipeline pressure drop computing horizontal liquid holdup, inclination correction, two-phase friction multiplier, and outlet pressure.",
    provenance: "Beggs & Brill (1973) JPT 25(5):607-617; Brill & Mukherjee (1999) Multiphase Flow in Wells",
    params: [
      ["diameter", 0.5, "ft", "Internal pipe diameter"],
      ["length", 1500.0, "ft", "Measured pipe length"],
      ["inclinationDeg", 0.0, "deg", "Pipe inclination angle (-90 to +90 deg)"],
      ["roughness", 0.00015, "ft", "Pipe wall absolute roughness"],
      ["rhoLiquid", 50.0, "lb/ft3", "Liquid phase density"],
      ["rhoGas", 5.0, "lb/ft3", "Gas phase density at line conditions"],
      ["muMix", 1.2, "cP", "Effective mixture viscosity"],
    ],
  },
  {
    modelType: "choke_gilbert",
    aliases: ["CHOKE_GILBERT", "GILBERT_CHOKE", "CHOKE"],
    label: "Gilbert Critical/Subcritical Wellhead Choke",
    category: "Choke & Flow Control",
    archetypeId: NexusArchetypeId.CHOKE_GILBERT,
    description:
      "Gilbert (1954) empirical wellhead choke correlation computing critical liquid throughput and smooth subcritical transition for high downstream pressure ratios.",
    provenance: "Gilbert (1954) API Drilling & Production Practice, pp. 126-142; Sachdeva et al. (1986)",
    params: [
      ["chokeDiam64", 32.0, "1/64 in", "Choke bean diameter in 64ths of an inch"],
      ["glr", 600.0, "scf/stb", "Producing gas-liquid ratio"],
      ["coeffA", 10.0, "1", "Gilbert empirical constant A"],
      ["expB", 0.546, "1", "Gilbert GLR exponent B"],
      ["expC", 1.89, "1", "Gilbert choke diameter exponent C"],
      ["critRatio", 0.55, "1", "Critical downstream-to-upstream pressure ratio"],
    ],
  },
  {
    modelType: "nodal_residual",
    aliases: ["NODAL_RESIDUAL", "MANIFOLD_NODE", "JUNCTION_BALANCE"],
    label: "Surface Nodal Mass Balance & Jacobian",
    category: "Nodal Network",
    archetypeId: NexusArchetypeId.NODAL_RESIDUAL,
    description:
      "Nonlinear Darcy-Forchheimer surface gathering junction evaluator computing nodal mass balance residual F = sum(q_in) - sum(q_out), analytical Jacobian dF/dP, and Newton step.",
    provenance: "Halliburton Landmark Nexus Network Hydraulics; Todini & Pilati (1988) Gradient Algorithm",
    params: [
      ["r1", 0.02, "psi/(stb/d)", "Upstream branch 1 base resistance"],
      ["r2", 0.02, "psi/(stb/d)", "Upstream branch 2 base resistance"],
      ["rOut", 0.01, "psi/(stb/d)", "Downstream trunk base resistance"],
      ["alphaTurb", 0.0015, "1/(stb/d)", "Quadratic turbulent resistance multiplier"],
    ],
  },
];

/**
 * Converts `NEXUS_MODEL_SPECS` into shared `@modelscript/runtime` `CleanroomModelSchema[]`
 * with cleanroom parametric SVG icons and port layouts.
 */
export function buildNexusSchemas(): CleanroomModelSchema[] {
  return NEXUS_MODEL_SPECS.map((spec) => {
    const parameters: CleanroomParameterSchema[] = spec.params.map(([key, defaultValue, unit, description]) => ({
      key,
      type: "real",
      defaultValue,
      unit,
      description,
    }));
    return {
      namePath: `nexus:${spec.modelType}`,
      name: spec.modelType,
      aliases: spec.aliases,
      label: spec.label,
      category: spec.category,
      domain: "surface_network",
      description: spec.description,
      provenance: spec.provenance,
      symbolKind: "nexus_physics_model",
      width: 88,
      height: 48,
      svg: generateNexusBlockSvg(spec.modelType, spec.category),
      ports: defaultPortsForCategory(spec.category),
      parameters,
      wasmKernel: spec.modelType,
      extra: {
        archetypeId: spec.archetypeId,
      },
    };
  });
}
