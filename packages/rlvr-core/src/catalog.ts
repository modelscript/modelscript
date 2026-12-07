// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/rlvr-core — 5 Seeded Procedural Starter RLVR Environment Families.
 *
 * Families:
 *   1. `modelscript/modelica-pid-control@1.0.0`
 *   2. `modelscript/spice-buck-converter@1.0.0`
 *   3. `modelscript/cad-bracket-clearance@1.0.0`
 *   4. `modelscript/powergrid-n1-redispatch@1.0.0`
 *   5. `modelscript/legacy-b2b-migration@1.0.0`
 */

import { StlMonitor } from "@modelscript/runtime";
import { solveDirectScopf, type SpaceAnchorManifest } from "@modelscript/simulate";
import {
  buildCadHeatsinkFinsSpec,
  buildModelicaSuspensionDamperSpec,
  buildModelicaThermalHvacSpec,
  buildSpiceActiveLowpassSpec,
  buildSpiceLdoRegulatorSpec,
  getBenchmarkReferenceSolution,
} from "./benchmark-suite.js";
import { getCustomRlvrEnv, listCustomRlvrEnvs } from "./bundle-loader.js";
import type { SerializedKeepoutBox, SerializedPowerGridSpec } from "./rubric.js";
import type { RlvrEnvSpec, RlvrEnvSummary } from "./schema.js";

export {
  BENCHMARK_FAMILIES,
  calibrateTaskDifficulty,
  estimatePassAtK,
  filterZeroVarianceGroups,
  getBenchmarkTask,
  listBenchmarkTasks,
  type RlvrBenchmarkFamilyDescriptor,
  type RlvrCalibratedTaskDifficulty,
} from "./benchmark-suite.js";

function createSeededRng(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randRange(rng: () => number, min: number, max: number, decimals = 3): number {
  const val = min + rng() * (max - min);
  const scale = 10 ** decimals;
  return Math.round(val * scale) / scale;
}

const STARTER_ENV_CATALOG: readonly RlvrEnvSummary[] = [
  {
    id: "modelscript/modelica-pid-control@1.0.0",
    family: "modelica-pid-control",
    version: "1.0.0",
    title: "Modelica PID Control Under Unknown Disturbance",
    description:
      "Tune and implement a Modelica PID controller block meeting overshoot, settling time, and STL safety specs under hidden plant disturbances and parameter corners.",
    dialect: "modelica",
  },
  {
    id: "modelscript/spice-buck-converter@1.0.0",
    family: "spice-buck-converter",
    version: "1.0.0",
    title: "SPICE Switching Buck Converter Design",
    description:
      "Design the duty cycle and LC output filter of a switching buck converter in SPICE to hit target steady-state Vout and peak-to-peak ripple under transient simulation.",
    dialect: "spice",
  },
  {
    id: "modelscript/cad-bracket-clearance@1.0.0",
    family: "cad-bracket-clearance",
    version: "1.0.0",
    title: "3D CAD Mounting Bracket Clearance & GD&T Feasibility",
    description:
      "Synthesize a parametric OpenSCAD mounting bracket satisfying hidden keep-out clearance constraints, bounded structural volume, and ConstrainedZonotope GD&T tolerance cones.",
    dialect: "scad",
  },
  {
    id: "modelscript/powergrid-n1-redispatch@1.0.0",
    family: "powergrid-n1-redispatch",
    version: "1.0.0",
    title: "Power Grid N-1 Security-Constrained Redispatch",
    description:
      "Compute an N-1 security-constrained generator active-power redispatch satisfying power balance, base thermal limits, and all post-contingency LODF emergency ratings.",
    dialect: "powergrid",
  },
  {
    id: "modelscript/legacy-b2b-migration@1.0.0",
    family: "legacy-b2b-migration",
    version: "1.0.0",
    title: "Legacy Dynamical System Back-to-Back (MiL-vs-SiL) Migration",
    description:
      "Migrate a legacy dynamical system into clean Modelica equations verified via C99 SiL compilation and B2B trajectory equivalence (RMSE/NMSE).",
    dialect: "modelica",
  },
];

export function listRlvrEnvs(): RlvrEnvSummary[] {
  const envs = STARTER_ENV_CATALOG.map((e) => ({ ...e }));
  const seen = new Set(envs.map((e) => e.id));
  for (const custom of listCustomRlvrEnvs()) {
    if (!seen.has(custom.id)) {
      envs.push(custom);
      seen.add(custom.id);
    }
  }
  return envs;
}

export const PHYSICAL_AI_ENV_CATALOG: readonly RlvrEnvSummary[] = [
  {
    id: "modelscript/mujoco-quadruped-stand@1.0.0",
    family: "mujoco-quadruped-stand",
    version: "1.0.0",
    title: "MuJoCo-WASM Space-Anchored Quadruped Stand & Keep-Out Compliance",
    description:
      "Synthesize and tune a space-anchored MJCF quadruped posture controller in MuJoCo-WASM that maintains standing height, torque limits, and keep-out zone clearance across perturbed payload and lateral push corners.",
    dialect: "mjcf",
  },
];

export function listPhysicalAiRlvrEnvs(): RlvrEnvSummary[] {
  return PHYSICAL_AI_ENV_CATALOG.map((e) => ({ ...e }));
}

function buildModelicaPidSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0x11a2b3c4);
  const wn = randRange(rng, 1.8, 2.3, 3);
  const zeta = randRange(rng, 0.28, 0.44, 3);
  const kPlant = randRange(rng, 0.95, 1.25, 3);
  const dStep = randRange(rng, 0.18, 0.28, 3);
  const setpoint = 1.0;

  const starterController = `block PidController
  input Real r;
  input Real y;
  input Real yd;
  output Real u;
  parameter Real kp = 0.25;
  parameter Real ki = 0.0;
  parameter Real kd = 0.0;
  Real ie(start = 0.0);
equation
  der(ie) = r - y;
  u = kp * (r - y) + ki * ie - kd * yd;
end PidController;
`;

  const publicPlant = `model PublicClosedLoop
  parameter Real wn = ${wn};
  parameter Real zeta = ${zeta};
  parameter Real kPlant = ${kPlant};
  parameter Real r = ${setpoint};
  PidController ctrl;
  Real y(start = 0.0);
  Real yd(start = 0.0);
equation
  ctrl.r = r;
  ctrl.y = y;
  ctrl.yd = yd;
  der(y) = yd;
  der(yd) = wn * wn * (kPlant * ctrl.u - y) - 2.0 * zeta * wn * yd;
end PublicClosedLoop;
`;

  const hiddenPlant = `model ClosedLoopSystem
  parameter Real wn = ${wn};
  parameter Real zeta = ${zeta};
  parameter Real kPlant = ${kPlant};
  parameter Real dStep = ${dStep};
  parameter Real r = ${setpoint};
  PidController ctrl;
  Real y(start = 0.0);
  Real yd(start = 0.0);
  Real dist;
equation
  dist = if time >= 2.0 then dStep else 0.0;
  ctrl.r = r;
  ctrl.y = y;
  ctrl.yd = yd;
  der(y) = yd;
  der(yd) = wn * wn * (kPlant * (ctrl.u - dist) - y) - 2.0 * zeta * wn * yd;
end ClosedLoopSystem;
`;

  const stlFormula = StlMonitor.and(
    StlMonitor.always([0, 6.0], StlMonitor.predicate("y", "<=", 1.25)),
    StlMonitor.always(
      [4.5, 6.0],
      StlMonitor.and(
        StlMonitor.predicate("y", ">=", setpoint - 0.06),
        StlMonitor.predicate("y", "<=", setpoint + 0.06),
      ),
    ),
  );

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/modelica-pid-control@1.0.0",
    family: "modelica-pid-control",
    version: "1.0.0",
    title: "Modelica PID Control Under Unknown Disturbance",
    description: STARTER_ENV_CATALOG[0]!.description,
    dialect: "modelica",
    seed,
    entryFile: "Controller.mo",
    modelName: "ClosedLoopSystem",
    publicHarnessFile: "PublicPlant.mo",
    hiddenHarnessFile: "HiddenPlant.mo",
    parameters: { wn, zeta, kPlant, dStep, r: setpoint },
    publicFiles: [
      {
        path: "Controller.mo",
        content: starterController,
        description: "Editable Modelica PidController block.",
        editable: true,
      },
      {
        path: "PublicPlant.mo",
        content: publicPlant,
        description: "Read-only nominal public plant harness (no external disturbance).",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "HiddenPlant.mo",
        content: hiddenPlant,
        description: "Hidden closed-loop plant with step load disturbance at t=2.0s.",
        editable: false,
      },
    ],
    corners: [
      {
        id: "high-gain-corner",
        description: "+15% plant gain",
        paramOverrides: { kPlant: Number((kPlant * 1.15).toFixed(4)) },
      },
      {
        id: "low-damping-corner",
        description: "-15% damping ratio",
        paramOverrides: { zeta: Number((zeta * 0.85).toFixed(4)) },
      },
    ],
    simulation: { startTime: 0, stopTime: 6.0, step: 0.02, solver: "rk4" },
    prompt:
      `Tune block PidController in Controller.mo for a 2nd-order plant (wn=${wn}, zeta=${zeta}, kPlant=${kPlant}, setpoint=${setpoint}) ` +
      `so the closed-loop step response has overshoot <= 22%, settles within 4.5s, and rejects an unknown step load disturbance at t=2s ` +
      `(steady-state error <= 0.04, |y - 1.0| <= 0.06 for t in [4.5, 6.0] across parameter corners).`,
    rubric: {
      schemaVersion: "1.0.0",
      passThreshold: 0.85,
      requireNoRewardHacking: true,
      gates: [
        {
          id: "syntax",
          kind: "syntax",
          weight: 0.15,
          required: true,
          config: { dialect: "modelica", modelName: "ClosedLoopSystem", minVariables: 4, minEquations: 4 },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.15,
          required: true,
          config: { dialect: "modelica", requiredSymbols: ["PidController", "u", "r", "y"], minTokenCount: 15 },
        },
        {
          id: "step-response",
          kind: "step_response",
          weight: 0.35,
          required: true,
          config: {
            signal: "y",
            target: setpoint,
            maxOvershootPct: 22,
            maxSettlingTime: 4.5,
            steadyStateTol: 0.04,
            settlingBand: 0.03,
          },
        },
        {
          id: "stl-safety",
          kind: "stl",
          weight: 0.35,
          required: true,
          config: { formula: stlFormula, scale: 0.35 },
        },
      ],
    },
    limits: {
      fuelBudget: 200_000,
      memoryLimitBytes: 64 * 1024 * 1024,
      timeoutMs: 10_000,
      maxSteps: 16,
    },
  };
}

function buildSpiceBuckSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0x22b3c4d5);
  const vin = randRange(rng, 11.0, 15.0, 2);
  const targetVout = randRange(rng, 3.3, 5.0, 2);
  const rload = randRange(rng, 8.0, 12.0, 2);
  const cornerRload = Number((rload * 0.8).toFixed(2));

  const starterNetlist = `* Buck Converter Design Parameters & LC Output Filter
.PARAM DUTY=0.18
.SUBCKT BUCK_FILTER sw out gnd
L1 sw out 8u
C1 out gnd 1u
.ENDS BUCK_FILTER
`;

  const publicTb = `* Public Buck Converter Testbench (fsw = 100kHz)
VSW sw 0 PULSE(0 ${vin} 0 10n 10n {DUTY*10u} 10u)
XFILT sw out 0 BUCK_FILTER
RLOAD out 0 ${rload}
.TRAN 0.25u 1.8m UIC
.END
`;

  const hiddenTb = `* Hidden Buck Converter Verification Testbench (fsw = 100kHz)
VSW sw 0 PULSE(0 ${vin} 0 10n 10n {DUTY*10u} 10u)
XFILT sw out 0 BUCK_FILTER
RLOAD out 0 {RLOAD_VAL}
.PARAM RLOAD_VAL=${rload}
.TRAN 0.25u 2.0m UIC
.END
`;

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/spice-buck-converter@1.0.0",
    family: "spice-buck-converter",
    version: "1.0.0",
    title: "SPICE Switching Buck Converter Design",
    description: STARTER_ENV_CATALOG[1]!.description,
    dialect: "spice",
    seed,
    entryFile: "buck_design.sp",
    modelName: "BUCK_FILTER",
    publicHarnessFile: "buck_public_tb.sp",
    hiddenHarnessFile: "buck_hidden_tb.sp",
    parameters: { vin, targetVout, rload, fsw: 100_000 },
    publicFiles: [
      {
        path: "buck_design.sp",
        content: starterNetlist,
        description: "Editable SPICE .PARAM DUTY and .SUBCKT BUCK_FILTER.",
        editable: true,
      },
      {
        path: "buck_public_tb.sp",
        content: publicTb,
        description: "Read-only nominal SPICE testbench (Vin, switching source, nominal load).",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "buck_hidden_tb.sp",
        content: hiddenTb,
        description: "Hidden SPICE verification testbench with load corner sweep.",
        editable: false,
      },
    ],
    corners: [
      {
        id: "heavy-load-corner",
        description: "20% heavier load current",
        hiddenOverrides: { "{RLOAD_VAL}": cornerRload },
      },
    ],
    prompt:
      `Design DUTY and LC filter (L1, C1) in buck_design.sp for Vin=${vin}V, fsw=100kHz, nominal Rload=${rload} Ohm ` +
      `so steady-state V(OUT) equals ${targetVout}V (±0.18V) with peak-to-peak ripple <= 0.12V across load corners.`,
    rubric: {
      schemaVersion: "1.0.0",
      passThreshold: 0.85,
      requireNoRewardHacking: true,
      gates: [
        {
          id: "syntax",
          kind: "syntax",
          weight: 0.15,
          required: true,
          config: { dialect: "spice" },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.15,
          required: true,
          config: {
            dialect: "spice",
            requiredSymbols: ["BUCK_FILTER", "DUTY", "L1", "C1"],
            minTokenCount: 12,
          },
        },
        {
          id: "spice-tran",
          kind: "spice_tran",
          weight: 0.7,
          required: true,
          config: {
            targetNode: "OUT",
            targetVout,
            voutTol: 0.18,
            maxRippleV: 0.12,
            steadyWindowFrac: 0.25,
            tstep: 0.25e-6,
            tstop: 2.0e-3,
            uic: true,
          },
        },
      ],
    },
    limits: {
      fuelBudget: 200_000,
      memoryLimitBytes: 64 * 1024 * 1024,
      timeoutMs: 10_000,
      maxSteps: 16,
    },
  };
}

function buildCadBracketSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0x33c4d5e6);
  const koWidth = randRange(rng, 14, 20, 1);
  const koHeight = randRange(rng, 14, 20, 1);
  const koDepth = randRange(rng, 16, 24, 1);
  const minClearance = randRange(rng, 4.0, 6.0, 1);
  const koPosY = 20;

  const starterScad = `// Parametric Mounting Bracket (Starter — collides with keep-out zone)
base_width = 50;
wall_thickness = 6;
riser_offset = 0;

// Base plate at y = 0..6
translate([0, 3, 0])
  cube([base_width, wall_thickness, 24], center = true);

// Vertical riser arm (currently at x = riser_offset = 0 -> collides with KeepOutZone!)
translate([riser_offset, 18, 0])
  cube([wall_thickness, 24, 20], center = true);
`;

  const keepouts: SerializedKeepoutBox[] = [
    {
      name: "KeepOutZone",
      width: koWidth,
      height: koHeight,
      depth: koDepth,
      position: [0, koPosY, 0],
    },
  ];

  const hiddenKeepoutsJson = JSON.stringify({ keepouts }, null, 2);

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/cad-bracket-clearance@1.0.0",
    family: "cad-bracket-clearance",
    version: "1.0.0",
    title: "3D CAD Mounting Bracket Clearance & GD&T Feasibility",
    description: STARTER_ENV_CATALOG[2]!.description,
    dialect: "scad",
    seed,
    entryFile: "bracket.scad",
    modelName: "BracketAssembly",
    hiddenHarnessFile: "keepout_zone.json",
    parameters: { koWidth, koHeight, koDepth, minClearance, koPosY },
    publicFiles: [
      {
        path: "bracket.scad",
        content: starterScad,
        description: "Editable OpenSCAD parametric mounting bracket.",
        editable: true,
      },
      {
        path: "design_brief.txt",
        content:
          `Design a mounting bracket in bracket.scad.\n` +
          `Constraints:\n` +
          `  - base_width in [44, 72] mm\n` +
          `  - wall_thickness in [4, 10] mm\n` +
          `  - Keep-out clearance >= ${minClearance} mm from center harness corridor around (0, ${koPosY}, 0)\n` +
          `  - Structural volume in [4000, 45000] mm^3\n`,
        description: "Read-only mechanical packaging brief.",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "keepout_zone.json",
        content: hiddenKeepoutsJson,
        description: "Hidden 3D keep-out obstacle box coordinates.",
        editable: false,
      },
    ],
    prompt:
      `Modify bracket.scad so the bracket preserves base_width in [44, 72] mm and wall_thickness in [4, 10] mm, ` +
      `achieves structural volume in [4000, 45000] mm^3, maintains >= ${minClearance} mm clearance from the hidden keep-out zone, ` +
      `and satisfies ConstrainedZonotope GD&T tolerance feasibility.`,
    rubric: {
      schemaVersion: "1.0.0",
      passThreshold: 0.85,
      requireNoRewardHacking: true,
      gates: [
        {
          id: "syntax",
          kind: "syntax",
          weight: 0.15,
          required: true,
          config: { dialect: "scad" },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.15,
          required: true,
          config: {
            dialect: "scad",
            requiredSymbols: ["base_width", "wall_thickness", "cube", "translate"],
            minTokenCount: 15,
          },
        },
        {
          id: "cad-clearance",
          kind: "cad_clearance",
          weight: 0.45,
          required: true,
          config: {
            defaultMinClearance: minClearance,
            minVolume: 4000,
            maxVolume: 45000,
            minMeshTriangles: 20,
          },
        },
        {
          id: "gdt-zonotope",
          kind: "gdt_zonotope",
          weight: 0.25,
          required: true,
          config: {
            constraints: [
              { id: "gdt_base_width", paramName: "base_width", min: 44, max: 72, halfWidth: 0.8 },
              { id: "gdt_wall", paramName: "wall_thickness", min: 4, max: 10, halfWidth: 0.3 },
              { id: "gdt_riser", paramName: "riser_offset", min: -32, max: 32, halfWidth: 0.5 },
            ],
            minVolumeRetention: 0.45,
          },
        },
      ],
    },
    limits: {
      fuelBudget: 150_000,
      memoryLimitBytes: 64 * 1024 * 1024,
      timeoutMs: 10_000,
      maxSteps: 16,
    },
  };
}

function buildPowergridN1Spec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0x44d5e6f7);
  const loadMw = randRange(rng, 90, 120, 1);
  const rateA13 = Number((loadMw * 0.62).toFixed(1));
  const rateB13 = Number((loadMw * 1.08).toFixed(1));
  const rateA12 = Number((loadMw * 0.55).toFixed(1));
  const rateB12 = Number((loadMw * 0.65).toFixed(1));
  const rateA23 = Number((loadMw * 0.9).toFixed(1));
  const rateB23 = Number((loadMw * 1.08).toFixed(1));

  const gridSpec: SerializedPowerGridSpec = {
    header: { sbase: 100.0, basfrq: 60.0 },
    title1: `Seeded 3-Bus N-1 Security Case (seed=${seed})`,
    buses: [
      { i: 1, name: "BUS_1_BASE", baseKv: 138.0, ide: 3, vm: 1.01, va: 0.0, vMin: 0.95, vMax: 1.05 },
      { i: 2, name: "BUS_2_PEAK", baseKv: 138.0, ide: 2, vm: 1.0, va: 0.0, vMin: 0.95, vMax: 1.05 },
      { i: 3, name: "BUS_3_LOAD", baseKv: 138.0, ide: 1, vm: 0.99, va: 0.0, vMin: 0.95, vMax: 1.05 },
    ],
    generators: [
      { i: 1, id: "G1", pg: Number((loadMw * 0.95).toFixed(1)), qg: 0.0, pb: 0.0, pt: 160.0, stat: 1 },
      { i: 2, id: "G2", pg: Number((loadMw * 0.05).toFixed(1)), qg: 0.0, pb: 0.0, pt: 160.0, stat: 1 },
    ],
    loads: [{ i: 3, pl: loadMw, ql: 15.0, status: 1 }],
    branches: [
      { i: 1, j: 2, ckt: "1", r: 0.01, x: 0.1, rateA: rateA12, rateB: rateB12, st: 1 },
      { i: 1, j: 3, ckt: "1", r: 0.01, x: 0.1, rateA: rateA13, rateB: rateB13, st: 1 },
      { i: 2, j: 3, ckt: "1", r: 0.01, x: 0.1, rateA: rateA23, rateB: rateB23, st: 1 },
    ],
    generatorCosts: [
      { key: "1_G1", curve: { c1: 15.0, c0: 0.0 } },
      { key: "2_G2", curve: { c1: 58.0, c0: 0.0 } },
    ],
  };

  // Public grid shows base ratings & load but omits hidden emergency ratings rateB
  const publicGridSpec = {
    ...gridSpec,
    branches: gridSpec.branches.map((b) => ({ i: b.i, j: b.j, ckt: b.ckt, r: b.r, x: b.x, rateA: b.rateA, st: b.st })),
  };

  const starterDispatch = JSON.stringify(
    {
      generators: [
        { bus: 1, id: "G1", pgMw: Number((loadMw * 0.95).toFixed(1)) },
        { bus: 2, id: "G2", pgMw: Number((loadMw * 0.05).toFixed(1)) },
      ],
    },
    null,
    2,
  );

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/powergrid-n1-redispatch@1.0.0",
    family: "powergrid-n1-redispatch",
    version: "1.0.0",
    title: "Power Grid N-1 Security-Constrained Redispatch",
    description: STARTER_ENV_CATALOG[3]!.description,
    dialect: "powergrid",
    seed,
    entryFile: "dispatch.json",
    publicHarnessFile: "public_grid.json",
    hiddenHarnessFile: "hidden_grid.json",
    parameters: { loadMw, rateA13, rateB13, rateA12, rateB12 },
    publicFiles: [
      {
        path: "dispatch.json",
        content: starterDispatch,
        description: "Editable generator active power setpoints (pgMw).",
        editable: true,
      },
      {
        path: "public_grid.json",
        content: JSON.stringify(publicGridSpec, null, 2),
        description: "Read-only public network topology and base thermal ratings.",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "hidden_grid.json",
        content: JSON.stringify(gridSpec, null, 2),
        description: "Hidden full power grid model with N-1 emergency branch ratings.",
        editable: false,
      },
    ],
    prompt:
      `Update dispatch.json for Bus 3 load = ${loadMw} MW (G1 at Bus 1 cost $15/MWh, G2 at Bus 2 cost $58/MWh, ` +
      `equal branch reactances x=0.1) so total generation balances load, all base line flows stay <= rateA, ` +
      `and every single-branch N-1 outage stays within emergency limits (hint: G1 <= ${rateB12} MW).`,
    rubric: {
      schemaVersion: "1.0.0",
      passThreshold: 0.85,
      requireNoRewardHacking: true,
      gates: [
        {
          id: "syntax",
          kind: "syntax",
          weight: 0.1,
          required: true,
          config: { dialect: "powergrid" },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.1,
          required: true,
          config: {
            dialect: "powergrid",
            requiredSymbols: ["generators", "G1", "G2"],
            minTokenCount: 10,
          },
        },
        {
          id: "powergrid-n1",
          kind: "powergrid_n1",
          weight: 0.8,
          required: true,
          config: {
            emergencyRatingFactor: 1.1,
            toleranceMw: 0.5,
            vMinPu: 0.95,
            vMaxPu: 1.05,
          },
        },
      ],
    },
    limits: {
      fuelBudget: 150_000,
      memoryLimitBytes: 64 * 1024 * 1024,
      timeoutMs: 10_000,
      maxSteps: 16,
    },
  };
}

function buildLegacyB2bSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0x55e6f7a8);
  const k = randRange(rng, 3.2, 5.5, 3);
  const c = randRange(rng, 0.35, 0.75, 3);
  const x0 = randRange(rng, 0.9, 1.4, 3);

  // Exact analytical solution for x'' + c*x' + k*x = 0, x(0) = x0, x'(0) = 0
  const wn = Math.sqrt(k);
  const zeta = c / (2 * wn);
  const wd = wn * Math.sqrt(Math.max(1e-6, 1 - zeta * zeta));
  const dt = 0.02;
  const stopTime = 2.0;

  const t: number[] = [];
  const y: number[][] = [];
  for (let time = 0; time <= stopTime + 1e-9; time += dt) {
    const tRound = Number(time.toFixed(4));
    t.push(tRound);
    const val =
      x0 * Math.exp(-zeta * wn * tRound) * (Math.cos(wd * tRound) + ((zeta * wn) / wd) * Math.sin(wd * tRound));
    y.push([Number(val.toFixed(8))]);
  }

  const starterMo = `model MigratedOscillator
  parameter Real k = 1.0;
  parameter Real c = 0.0;
  output Real x(start = ${x0});
  Real v(start = 0.0);
equation
  der(x) = v;
  der(v) = -k * x;
end MigratedOscillator;
`;

  const sampledRef = t.filter((_, idx) => idx % 5 === 0).map((timeVal, idx) => ({ t: timeVal, x: y[idx * 5]![0]! }));

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/legacy-b2b-migration@1.0.0",
    family: "legacy-b2b-migration",
    version: "1.0.0",
    title: "Legacy Dynamical System Back-to-Back (MiL-vs-SiL) Migration",
    description: STARTER_ENV_CATALOG[4]!.description,
    dialect: "modelica",
    seed,
    entryFile: "MigratedModel.mo",
    modelName: "MigratedOscillator",
    parameters: { k, c, x0 },
    publicFiles: [
      {
        path: "MigratedModel.mo",
        content: starterMo,
        description: "Editable Modelica model to match legacy reference trajectory in C99 SiL.",
        editable: true,
      },
      {
        path: "legacy_spec.json",
        content: JSON.stringify(
          {
            system: "2nd-order damped oscillator: der(x)=v, der(v)=-k*x-c*v",
            parameters: { k, c, x0, v0: 0.0 },
            sampledTrajectory: sampledRef,
          },
          null,
          2,
        ),
        description: "Read-only legacy specification & sampled reference points.",
        editable: false,
      },
    ],
    hiddenFiles: [],
    simulation: { startTime: 0, stopTime, step: dt, solver: "rk4" },
    prompt:
      `Migrate the legacy damped oscillator (k=${k}, c=${c}, x0=${x0}, v0=0) in MigratedModel.mo with output Real x ` +
      `so standalone C99 SiL execution matches the reference trajectory within RMSE <= 0.02 and NMSE <= 0.01.`,
    rubric: {
      schemaVersion: "1.0.0",
      passThreshold: 0.85,
      requireNoRewardHacking: true,
      gates: [
        {
          id: "syntax",
          kind: "syntax",
          weight: 0.15,
          required: true,
          config: { dialect: "modelica", modelName: "MigratedOscillator", minVariables: 2, minEquations: 2 },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.15,
          required: true,
          config: {
            dialect: "modelica",
            requiredSymbols: ["MigratedOscillator", "x", "v", "der"],
            minTokenCount: 15,
          },
        },
        {
          id: "b2b-equivalence",
          kind: "b2b_equivalence",
          weight: 0.7,
          required: true,
          config: {
            referenceTrajectory: { t, states: ["x"], y },
            maxRmse: 0.02,
            maxNmse: 0.01,
            tolerance: 0.04,
            relTolerance: 0.05,
            dt,
            stopTime,
            requireC99: true,
          },
        },
      ],
    },
    limits: {
      fuelBudget: 200_000,
      memoryLimitBytes: 64 * 1024 * 1024,
      timeoutMs: 25_000,
      maxSteps: 16,
    },
  };
}

function buildMujocoQuadrupedStandSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0x51a7c0de);
  const spawnX = randRange(rng, -0.25, 0.25, 3);
  const spawnY = randRange(rng, -0.25, 0.25, 3);
  const payloadScale = randRange(rng, 1.35, 1.65, 3);
  const pushY = randRange(rng, 6.0, 10.0, 2);

  const spaceAnchor: SpaceAnchorManifest = {
    schemaVersion: "1.0.0",
    spaceId: `quadruped-lab-cell-${seed}`,
    visualScene: {
      kind: "splat",
      url: "vault://scenes/warehouse.spz",
      position: [0, 0, 0],
      scale: 1,
    },
    physicsProxy: {
      floorZ: 0.0,
      gravity: [0, 0, -9.81],
    },
    anchors: {
      robotSpawn: { pos: [spawnX, spawnY, 0.0] },
      goalZone: { id: "stand_zone", pos: [spawnX, spawnY, 0.34], radius: 0.5 },
      keepOutZones: [
        {
          id: "safety_barrier",
          label: "Human Aisle Keep-Out",
          box: [
            [1.6, -1.5, 0.0],
            [2.4, 1.5, 1.8],
          ],
          minClearanceM: 0.15,
        },
      ],
    },
    requirementBindings: [
      { requirementId: "REQ-LOCO-01", gateKind: "min_base_height", threshold: 0.23 },
      { requirementId: "REQ-SAFE-01", gateKind: "min_keepout_clearance", threshold: 0.15 },
    ],
  };

  const makeQuadrupedMjcf = (kp: number, kv: number): string => {
    const leg = (p: string, hx: number, hy: number): string => `      <body name="${p}_thigh" pos="${hx} ${hy} -0.04">
        <joint name="${p}_hip" type="hinge" axis="0 1 0" range="-1.4 1.4" damping="0.1" armature="0.06"/>
        <inertial pos="-0.05 0 -0.06" mass="0.25" diaginertia="0.002 0.002 0.001"/>
        <geom name="${p}_thigh_geom" type="capsule" fromto="0 0 0 -0.10 0 -0.12" size="0.015" contype="0" conaffinity="0"/>
        <body name="${p}_shin" pos="-0.10 0 -0.12">
          <joint name="${p}_knee" type="hinge" axis="0 1 0" range="-1.4 1.4" damping="0.1" armature="0.06"/>
          <inertial pos="0.05 0 -0.06" mass="0.25" diaginertia="0.002 0.002 0.001"/>
          <geom name="${p}_foot" type="sphere" pos="0.10 0 -0.12" size="0.025" friction="0.6 0.005 0.0001"/>
        </body>
      </body>`;
    return `<mujoco model="MiniQuadruped">
  <compiler angle="radian"/>
  <option timestep="0.005" gravity="0 0 -9.81"/>
  <default>
    <joint damping="0.1"/>
    <geom friction="0.6 0.005 0.0001"/>
    <position kp="${kp}" kv="${kv}"/>
  </default>
  <worldbody>
    <body name="trunk" pos="0 0 0.31">
      <freejoint name="root"/>
      <inertial pos="0 0 0" mass="3.2" diaginertia="0.05 0.08 0.10"/>
      <geom name="trunk_geom" type="box" size="0.16 0.08 0.05"/>
${leg("fl", 0.12, 0.11)}
${leg("fr", 0.12, -0.11)}
${leg("rl", -0.12, 0.11)}
${leg("rr", -0.12, -0.11)}
    </body>
  </worldbody>
  <actuator>
    <position name="act_fl_hip" joint="fl_hip" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_fl_knee" joint="fl_knee" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_fr_hip" joint="fr_hip" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_fr_knee" joint="fr_knee" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_rl_hip" joint="rl_hip" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_rl_knee" joint="rl_knee" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_rr_hip" joint="rr_hip" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_rr_knee" joint="rr_knee" kp="${kp}" kv="${kv}" gear="1"/>
  </actuator>
</mujoco>`;
  };

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/mujoco-quadruped-stand@1.0.0",
    family: "mujoco-quadruped-stand",
    version: "1.0.0",
    title: "MuJoCo-WASM Space-Anchored Quadruped Stand & Keep-Out Compliance",
    description:
      "Tune MJCF quadruped joint position actuators (`kp`, `kv`) to maintain standing height >= 0.23m and keep-out clearance >= 0.15m across hidden payload and lateral push corners.",
    dialect: "mjcf",
    seed,
    entryFile: "robot.mjcf",
    modelName: "MiniQuadruped",
    parameters: {
      spawnX,
      spawnY,
      payloadScale,
      pushY,
    },
    publicFiles: [
      {
        path: "robot.mjcf",
        content: makeQuadrupedMjcf(1.0, 0.1),
        description: "Editable quadruped MJCF with hip position actuator gains (kp, kv).",
        editable: true,
      },
      {
        path: "space.anchor.json",
        content: JSON.stringify(spaceAnchor, null, 2),
        description: "Space anchor manifest binding visual scene, floor, robot spawn, and keep-out zone (read-only).",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "harness/space.anchor.json",
        content: JSON.stringify(spaceAnchor, null, 2),
        description: "Sealed Space anchor copy evaluated during submit.",
        editable: false,
      },
    ],
    corners: [
      {
        id: "heavy-payload",
        description: "Heavier chassis payload mass perturbation",
        paramOverrides: { massScale: payloadScale },
      },
      {
        id: "low-friction-lateral-push",
        description: "Low-friction floor with lateral push disturbance on trunk",
        paramOverrides: { frictionScale: 0.45, pushForceY: pushY },
      },
    ],
    simulation: {
      startTime: 0,
      stopTime: 1.0,
      step: 0.005,
    },
    spaceAnchor,
    prompt: [
      "# MuJoCo-WASM Quadruped Stand & Keep-Out Task",
      "",
      `Space Anchor: \`${spaceAnchor.spaceId}\` (spawn at [${spawnX}, ${spawnY}, 0.0])`,
      "Edit `robot.mjcf` actuator gains (`kp`, `kv`) so the quadruped stands with `base.z >= 0.23` m",
      "and keeps `>= 0.15` m clearance from the `safety_barrier` keep-out zone under hidden payload and push corners.",
    ].join("\n"),
    rubric: {
      schemaVersion: "1.0.0",
      passThreshold: 0.85,
      requireNoRewardHacking: true,
      gates: [
        {
          id: "mjcf-syntax",
          kind: "syntax",
          weight: 0.2,
          required: true,
          config: { dialect: "mjcf" },
        },
        {
          id: "anti-hack",
          kind: "reward_hacking",
          weight: 0.15,
          required: true,
          config: {
            dialect: "mjcf",
            requiredSymbols: ["trunk", "fl_hip", "fr_hip", "rl_hip", "rr_hip"],
            minTokenCount: 30,
          },
        },
        {
          id: "mujoco-physics",
          kind: "mujoco_rollout",
          weight: 0.4,
          required: true,
          config: {
            mjcfFile: "robot.mjcf",
            spaceAnchorFile: "harness/space.anchor.json",
            durationSec: 1.0,
            dt: 0.005,
            minBaseHeightM: 0.23,
            maxPeakTorqueNm: 40,
            minKeepOutClearanceM: 0.15,
          },
        },
        {
          id: "stl-stand-height",
          kind: "stl",
          weight: 0.25,
          required: true,
          config: {
            formula: StlMonitor.always([0.1, 1.0], StlMonitor.predicate("base.z", ">", 0.23)),
            scale: 0.2,
          },
        },
      ],
    },
    limits: {
      fuelBudget: 200_000,
      memoryLimitBytes: 64 * 1024 * 1024,
      timeoutMs: 25_000,
      maxSteps: 16,
    },
  };
}

export function getRlvrEnvSpec(id: string, seed = 42): RlvrEnvSpec {
  switch (id) {
    case "modelscript/mujoco-quadruped-stand@1.0.0":
      return buildMujocoQuadrupedStandSpec(seed);
    case "modelscript/modelica-pid-control@1.0.0":
      return buildModelicaPidSpec(seed);
    case "modelscript/modelica-thermal-hvac@1.0.0":
      return buildModelicaThermalHvacSpec(seed);
    case "modelscript/modelica-suspension-damper@1.0.0":
      return buildModelicaSuspensionDamperSpec(seed);
    case "modelscript/spice-buck-converter@1.0.0":
      return buildSpiceBuckSpec(seed);
    case "modelscript/spice-active-lowpass@1.0.0":
      return buildSpiceActiveLowpassSpec(seed);
    case "modelscript/spice-ldo-regulator@1.0.0":
      return buildSpiceLdoRegulatorSpec(seed);
    case "modelscript/cad-bracket-clearance@1.0.0":
      return buildCadBracketSpec(seed);
    case "modelscript/cad-heatsink-fins@1.0.0":
      return buildCadHeatsinkFinsSpec(seed);
    case "modelscript/powergrid-n1-redispatch@1.0.0":
      return buildPowergridN1Spec(seed);
    case "modelscript/legacy-b2b-migration@1.0.0":
      return buildLegacyB2bSpec(seed);
    default: {
      const custom = getCustomRlvrEnv(id);
      if (custom) {
        return { ...custom, seed };
      }
      throw new Error(
        `Unknown RLVR environment id '${id}'. Available: ${listRlvrEnvs()
          .map((e) => e.id)
          .join(", ")}`,
      );
    }
  }
}

/**
 * Generates a deterministic reference solution for any of the 5 starter environments
 * (used for baseline validation and smoke tests).
 */
export function getRlvrReferenceSolution(id: string, seed = 42): string {
  const spec = getRlvrEnvSpec(id, seed);
  switch (id) {
    case "modelscript/modelica-pid-control@1.0.0": {
      const wn = spec.parameters["wn"]!;
      const zeta = spec.parameters["zeta"]!;
      const kPlant = spec.parameters["kPlant"]!;
      const wcl = 2.2 * wn;
      const zcl = 0.85;
      const pi = 0.7 * wn;
      const denom = kPlant * wn * wn;
      const kd = (2 * zcl * wcl + pi - 2 * zeta * wn) / denom;
      const kp = (wcl * wcl + 2 * zcl * wcl * pi - wn * wn) / denom;
      const ki = (wcl * wcl * pi) / denom;
      return `block PidController
  input Real r;
  input Real y;
  input Real yd;
  output Real u;
  parameter Real kp = ${kp.toFixed(4)};
  parameter Real ki = ${ki.toFixed(4)};
  parameter Real kd = ${kd.toFixed(4)};
  Real ie(start = 0.0);
equation
  der(ie) = r - y;
  u = kp * (r - y) + ki * ie - kd * yd;
end PidController;
`;
    }
    case "modelscript/spice-buck-converter@1.0.0": {
      const vin = spec.parameters["vin"]!;
      const targetVout = spec.parameters["targetVout"]!;
      const duty = Math.min(0.95, Math.max(0.05, targetVout / vin));
      return `* Valid Buck Converter Design
.PARAM DUTY=${duty.toFixed(5)}
.SUBCKT BUCK_FILTER sw out gnd
L1 sw out 220u
C1 out gnd 15u
.ENDS BUCK_FILTER
`;
    }
    case "modelscript/cad-bracket-clearance@1.0.0": {
      const koWidth = spec.parameters["koWidth"]!;
      const minClearance = spec.parameters["minClearance"]!;
      const wall = 6;
      const offset = Number((koWidth / 2 + wall / 2 + minClearance + 2.0).toFixed(1));
      return `// Valid Parametric Mounting Bracket clearing KeepOutZone
base_width = 58;
wall_thickness = ${wall};
riser_offset = ${offset};

// Base plate
translate([0, 3, 0])
  cube([base_width, wall_thickness, 24], center = true);

// Offset vertical riser arm clearing keep-out zone
translate([riser_offset, 18, 0])
  cube([wall_thickness, 24, 20], center = true);
`;
    }
    case "modelscript/powergrid-n1-redispatch@1.0.0": {
      const hiddenRaw = spec.hiddenFiles[0]!.content;
      const gridSpec = JSON.parse(hiddenRaw) as SerializedPowerGridSpec;
      const buses = new Map(gridSpec.buses.map((b) => [b.i, { ...b }]));
      const generatorCosts = new Map((gridSpec.generatorCosts ?? []).map((g) => [g.key, g.curve]));
      const scopf = solveDirectScopf(
        {
          header: gridSpec.header,
          title1: gridSpec.title1 ?? "RLVR PowerGrid Case",
          buses,
          loads: gridSpec.loads,
          generators: gridSpec.generators,
          branches: gridSpec.branches,
          generatorCosts,
        },
        { generatorCosts, emergencyRatingFactor: 1.1, violationToleranceMw: 0.5 },
      );
      return JSON.stringify(
        {
          generators: scopf.baseSolution.generators.map((g) => ({
            bus: g.busNumber,
            id: g.genId,
            pgMw: Number(g.pgMw.toFixed(3)),
          })),
        },
        null,
        2,
      );
    }
    case "modelscript/legacy-b2b-migration@1.0.0": {
      const k = spec.parameters["k"]!;
      const c = spec.parameters["c"]!;
      const x0 = spec.parameters["x0"]!;
      return `model MigratedOscillator
  parameter Real k = ${k};
  parameter Real c = ${c};
  output Real x(start = ${x0});
  Real v(start = 0.0);
equation
  der(x) = v;
  der(v) = -k * x - c * v;
end MigratedOscillator;
`;
    }
    case "modelscript/mujoco-quadruped-stand@1.0.0": {
      const starter = spec.publicFiles.find((f) => f.path === "robot.mjcf")?.content ?? "";
      return starter
        .replaceAll('kp="1"', 'kp="30"')
        .replaceAll('kp="1.0"', 'kp="30.0"')
        .replaceAll('kv="0.1"', 'kv="3.0"');
    }
    default: {
      const benchRef = getBenchmarkReferenceSolution(spec);
      if (benchRef !== undefined) {
        return benchRef;
      }
      throw new Error(`No reference solution defined for '${id}'.`);
    }
  }
}
