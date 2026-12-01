// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/rlvr-core — 250-Task Seeded Engineering Benchmark Suite & Statistical Calibration Utilities.
 *
 * Spans 10 engineering families × 25 deterministic seeded tasks each (250 tasks total):
 *   1. `modelica-pid-control` (modelica)
 *   2. `modelica-thermal-hvac` (modelica)
 *   3. `modelica-suspension-damper` (modelica)
 *   4. `spice-buck-converter` (spice)
 *   5. `spice-active-lowpass` (spice)
 *   6. `spice-ldo-regulator` (spice)
 *   7. `cad-bracket-clearance` (scad)
 *   8. `cad-heatsink-fins` (scad)
 *   9. `powergrid-n1-redispatch` (powergrid)
 *  10. `legacy-b2b-migration` (modelica)
 */

import { StlMonitor } from "@modelscript/runtime";
import type { SerializedKeepoutBox } from "./rubric.js";
import type {
  RlvrBenchmarkFilter,
  RlvrBenchmarkSplit,
  RlvrBenchmarkTaskMeta,
  RlvrDialect,
  RlvrDifficultyTier,
  RlvrEnvSpec,
} from "./schema.js";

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

export interface RlvrBenchmarkFamilyDescriptor {
  family: string;
  envId: string;
  dialect: RlvrDialect;
  title: string;
  description: string;
}

export const BENCHMARK_FAMILIES: readonly RlvrBenchmarkFamilyDescriptor[] = [
  {
    family: "modelica-pid-control",
    envId: "modelscript/modelica-pid-control@1.0.0",
    dialect: "modelica",
    title: "Modelica PID Control Under Unknown Disturbance",
    description:
      "Tune a Modelica PID controller block meeting overshoot, settling time, and STL safety specs under hidden plant disturbances.",
  },
  {
    family: "modelica-thermal-hvac",
    envId: "modelscript/modelica-thermal-hvac@1.0.0",
    dialect: "modelica",
    title: "Modelica Thermal Zone HVAC PI Regulation",
    description:
      "Design a Modelica PI HVAC controller regulating room temperature to setpoint under hidden outdoor ambient drops and thermal capacity corners.",
  },
  {
    family: "modelica-suspension-damper",
    envId: "modelscript/modelica-suspension-damper@1.0.0",
    dialect: "modelica",
    title: "Modelica Quarter-Car Active Suspension Control",
    description:
      "Synthesize an active suspension damper controller meeting ride overshoot, settling, and disturbance-rejection STL bounds across payload corners.",
  },
  {
    family: "spice-buck-converter",
    envId: "modelscript/spice-buck-converter@1.0.0",
    dialect: "spice",
    title: "SPICE Switching Buck Converter Design",
    description:
      "Design duty cycle and LC output filter for a switching buck converter hitting target steady-state Vout and ripple limits.",
  },
  {
    family: "spice-active-lowpass",
    envId: "modelscript/spice-active-lowpass@1.0.0",
    dialect: "spice",
    title: "SPICE Active 2-Stage Low-Pass Filter Design",
    description:
      "Size RC cutoff stages and VCVS buffer gain in SPICE to hit target DC output voltage while attenuating high-frequency switching ripple.",
  },
  {
    family: "spice-ldo-regulator",
    envId: "modelscript/spice-ldo-regulator@1.0.0",
    dialect: "spice",
    title: "SPICE Linear LDO Voltage Regulator Feedback Design",
    description:
      "Design feedback resistor network and error-amplifier stage in SPICE to regulate V(OUT) under .OP load corners.",
  },
  {
    family: "cad-bracket-clearance",
    envId: "modelscript/cad-bracket-clearance@1.0.0",
    dialect: "scad",
    title: "3D CAD Mounting Bracket Clearance & GD&T Feasibility",
    description:
      "Synthesize a parametric OpenSCAD mounting bracket clearing hidden keep-out zones with valid volume and GD&T tolerance cones.",
  },
  {
    family: "cad-heatsink-fins",
    envId: "modelscript/cad-heatsink-fins@1.0.0",
    dialect: "scad",
    title: "3D CAD Extruded Heatsink Fin Packaging & GD&T",
    description:
      "Design a multi-fin OpenSCAD heatsink clearing an overhead hidden airflow shroud with bounded structural volume and GD&T feasibility.",
  },
  {
    family: "powergrid-n1-redispatch",
    envId: "modelscript/powergrid-n1-redispatch@1.0.0",
    dialect: "powergrid",
    title: "Power Grid N-1 Security-Constrained Redispatch",
    description:
      "Compute an N-1 security-constrained active-power redispatch satisfying power balance, base ratings, and post-contingency emergency limits.",
  },
  {
    family: "legacy-b2b-migration",
    envId: "modelscript/legacy-b2b-migration@1.0.0",
    dialect: "modelica",
    title: "Legacy Dynamical System Back-to-Back (MiL-vs-SiL) Migration",
    description:
      "Migrate a legacy dynamical system into clean Modelica equations verified via C99 SiL compilation and B2B trajectory equivalence.",
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// 5 New Seeded Environmental Builders (to complement the 5 starter builders)
// ─────────────────────────────────────────────────────────────────────────────

export function buildModelicaThermalHvacSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0x61f0a2b3);
  const cTh = randRange(rng, 1.8, 2.6, 3);
  const rTh = randRange(rng, 1.2, 1.8, 3);
  const tAmb = randRange(rng, 10.0, 14.0, 2);
  const tSet = randRange(rng, 20.5, 22.5, 2);
  const dTAmb = randRange(rng, 2.5, 4.0, 2);
  const t0 = 16.0;

  const starterController = `block HvacController
  input Real T_set;
  input Real T_room;
  output Real Q_hvac;
  parameter Real kp = 0.8;
  parameter Real ki = 0.0;
  Real ie(start = 0.0);
equation
  der(ie) = T_set - T_room;
  Q_hvac = kp * (T_set - T_room) + ki * ie;
end HvacController;
`;

  const publicPlant = `model PublicThermalZone
  parameter Real C_th = ${cTh};
  parameter Real R_th = ${rTh};
  parameter Real T_amb = ${tAmb};
  parameter Real T_set = ${tSet};
  HvacController ctrl;
  Real T(start = ${t0});
equation
  ctrl.T_set = T_set;
  ctrl.T_room = T;
  der(T) = ((T_amb - T) / R_th + ctrl.Q_hvac) / C_th;
end PublicThermalZone;
`;

  const hiddenPlant = `model HiddenThermalZone
  parameter Real C_th = ${cTh};
  parameter Real R_th = ${rTh};
  parameter Real T_amb = ${tAmb};
  parameter Real dT_amb = ${dTAmb};
  parameter Real T_set = ${tSet};
  HvacController ctrl;
  Real T(start = ${t0});
  Real T_out;
equation
  T_out = if time >= 4.0 then T_amb - dT_amb else T_amb;
  ctrl.T_set = T_set;
  ctrl.T_room = T;
  der(T) = ((T_out - T) / R_th + ctrl.Q_hvac) / C_th;
end HiddenThermalZone;
`;

  const stlFormula = StlMonitor.and(
    StlMonitor.always([0, 8.0], StlMonitor.predicate("T", "<=", Number((tSet + 1.5).toFixed(3)))),
    StlMonitor.always(
      [6.5, 8.0],
      StlMonitor.and(
        StlMonitor.predicate("T", ">=", Number((tSet - 0.5).toFixed(3))),
        StlMonitor.predicate("T", "<=", Number((tSet + 0.5).toFixed(3))),
      ),
    ),
  );

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/modelica-thermal-hvac@1.0.0",
    family: "modelica-thermal-hvac",
    version: "1.0.0",
    title: "Modelica Thermal Zone HVAC PI Regulation",
    description: BENCHMARK_FAMILIES[1]!.description,
    dialect: "modelica",
    seed,
    entryFile: "Controller.mo",
    modelName: "HiddenThermalZone",
    publicHarnessFile: "PublicZone.mo",
    hiddenHarnessFile: "HiddenZone.mo",
    parameters: { C_th: cTh, R_th: rTh, T_amb: tAmb, T_set: tSet, dT_amb: dTAmb, T0: t0 },
    publicFiles: [
      {
        path: "Controller.mo",
        content: starterController,
        description: "Editable Modelica HvacController block.",
        editable: true,
      },
      {
        path: "PublicZone.mo",
        content: publicPlant,
        description: "Read-only public thermal zone model (constant ambient).",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "HiddenZone.mo",
        content: hiddenPlant,
        description: "Hidden thermal zone with outdoor cold front drop at t=4.0s.",
        editable: false,
      },
    ],
    corners: [
      {
        id: "cold-ambient-corner",
        description: "-2.5 degC ambient corner",
        paramOverrides: { T_amb: Number((tAmb - 2.5).toFixed(3)) },
      },
      {
        id: "high-thermal-mass-corner",
        description: "+15% zone thermal capacitance",
        paramOverrides: { C_th: Number((cTh * 1.15).toFixed(4)) },
      },
    ],
    simulation: { startTime: 0, stopTime: 8.0, step: 0.05, solver: "rk4" },
    prompt:
      `Tune block HvacController in Controller.mo for thermal zone (C_th=${cTh}, R_th=${rTh}, T_amb=${tAmb}, T0=${t0}, setpoint T_set=${tSet}) ` +
      `so room temperature T settles within 6.5s with <=18% overshoot and rejects a hidden outdoor ambient drop at t=4s.`,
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
          config: { dialect: "modelica", modelName: "HiddenThermalZone", minVariables: 3, minEquations: 3 },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.15,
          required: true,
          config: {
            dialect: "modelica",
            requiredSymbols: ["HvacController", "Q_hvac", "T_set", "T_room"],
            minTokenCount: 15,
          },
        },
        {
          id: "step-response",
          kind: "step_response",
          weight: 0.35,
          required: true,
          config: {
            signal: "T",
            target: tSet,
            maxOvershootPct: 18,
            maxSettlingTime: 6.5,
            steadyStateTol: 0.4,
            settlingBand: 0.04,
          },
        },
        {
          id: "stl-safety",
          kind: "stl",
          weight: 0.35,
          required: true,
          config: { formula: stlFormula, scale: 0.5 },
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

export function buildModelicaSuspensionDamperSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0x72a1b4c5);
  const mass = randRange(rng, 1.2, 2.0, 3);
  const kRoad = randRange(rng, 10.0, 15.0, 3);
  const cRoad = randRange(rng, 0.8, 1.4, 3);
  const dBump = randRange(rng, 1.5, 2.5, 3);
  const zRef = 1.0;

  const starterController = `block SuspensionDamper
  input Real z_ref;
  input Real z;
  input Real v;
  output Real f_act;
  parameter Real kp = 0.0;
  parameter Real ki = 0.0;
  parameter Real kd = 0.0;
  Real ie(start = 0.0);
equation
  der(ie) = z_ref - z;
  f_act = kp * (z_ref - z) + ki * ie - kd * v;
end SuspensionDamper;
`;

  const publicPlant = `model PublicSuspension
  parameter Real m = ${mass};
  parameter Real k_road = ${kRoad};
  parameter Real c_road = ${cRoad};
  parameter Real z_ref = ${zRef};
  SuspensionDamper ctrl;
  Real z(start = 0.0);
  Real v(start = 0.0);
equation
  ctrl.z_ref = z_ref;
  ctrl.z = z;
  ctrl.v = v;
  der(z) = v;
  der(v) = (k_road * (z_ref - z) - c_road * v + ctrl.f_act) / m;
end PublicSuspension;
`;

  const hiddenPlant = `model HiddenSuspension
  parameter Real m = ${mass};
  parameter Real k_road = ${kRoad};
  parameter Real c_road = ${cRoad};
  parameter Real d_bump = ${dBump};
  parameter Real z_ref = ${zRef};
  SuspensionDamper ctrl;
  Real z(start = 0.0);
  Real v(start = 0.0);
  Real f_dist;
equation
  f_dist = if time >= 2.0 then d_bump else 0.0;
  ctrl.z_ref = z_ref;
  ctrl.z = z;
  ctrl.v = v;
  der(z) = v;
  der(v) = (k_road * (z_ref - z) - c_road * v + ctrl.f_act - f_dist) / m;
end HiddenSuspension;
`;

  const stlFormula = StlMonitor.and(
    StlMonitor.always([0, 5.0], StlMonitor.predicate("z", "<=", 1.22)),
    StlMonitor.always(
      [4.0, 5.0],
      StlMonitor.and(StlMonitor.predicate("z", ">=", 0.94), StlMonitor.predicate("z", "<=", 1.06)),
    ),
  );

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/modelica-suspension-damper@1.0.0",
    family: "modelica-suspension-damper",
    version: "1.0.0",
    title: "Modelica Quarter-Car Active Suspension Control",
    description: BENCHMARK_FAMILIES[2]!.description,
    dialect: "modelica",
    seed,
    entryFile: "Suspension.mo",
    modelName: "HiddenSuspension",
    publicHarnessFile: "PublicSuspension.mo",
    hiddenHarnessFile: "HiddenSuspension.mo",
    parameters: { m: mass, k_road: kRoad, c_road: cRoad, d_bump: dBump, z_ref: zRef },
    publicFiles: [
      {
        path: "Suspension.mo",
        content: starterController,
        description: "Editable Modelica SuspensionDamper active actuator block.",
        editable: true,
      },
      {
        path: "PublicSuspension.mo",
        content: publicPlant,
        description: "Read-only public quarter-car plant without road disturbance.",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "HiddenSuspension.mo",
        content: hiddenPlant,
        description: "Hidden suspension harness with step road grade disturbance at t=2.0s.",
        editable: false,
      },
    ],
    corners: [
      {
        id: "heavy-payload-corner",
        description: "+20% sprung mass",
        paramOverrides: { m: Number((mass * 1.2).toFixed(4)) },
      },
      {
        id: "worn-damper-corner",
        description: "-25% passive damping",
        paramOverrides: { c_road: Number((cRoad * 0.75).toFixed(4)) },
      },
    ],
    simulation: { startTime: 0, stopTime: 5.0, step: 0.02, solver: "rk4" },
    prompt:
      `Tune block SuspensionDamper in Suspension.mo for quarter-car suspension (m=${mass}, k_road=${kRoad}, c_road=${cRoad}, z_ref=${zRef}) ` +
      `so chassis position z has <= 18% overshoot, settles within 3.5s, and rejects a hidden road disturbance at t=2.0s.`,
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
          config: { dialect: "modelica", modelName: "HiddenSuspension", minVariables: 4, minEquations: 4 },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.15,
          required: true,
          config: { dialect: "modelica", requiredSymbols: ["SuspensionDamper", "f_act", "z", "v"], minTokenCount: 15 },
        },
        {
          id: "step-response",
          kind: "step_response",
          weight: 0.35,
          required: true,
          config: {
            signal: "z",
            target: zRef,
            maxOvershootPct: 18,
            maxSettlingTime: 4.0,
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

export function buildSpiceActiveLowpassSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0x83b2c5d6);
  const vDc = randRange(rng, 4.5, 7.5, 2);
  const targetVout = randRange(rng, 2.0, 3.6, 2);
  const vRippleIn = 1.0;
  const vLow = Number((vDc - vRippleIn).toFixed(3));
  const vHigh = Number((vDc + vRippleIn).toFixed(3));

  const starterNetlist = `* Active 2-Stage Low-Pass Filter Design (Starter — wrong gain & insufficient capacitance)
.PARAM GAIN=0.25
.SUBCKT LPF_STAGE in out gnd
R1 in n1 100
C1 n1 gnd 1n
R2 n1 n2 100
C2 n2 gnd 1n
E_GAIN out gnd n2 gnd {GAIN}
.ENDS LPF_STAGE
`;

  const publicTb = `* Public Active Low-Pass Testbench (100kHz ripple around ${vDc}V DC)
VIN in 0 PULSE(${vLow} ${vHigh} 0 10n 10n 5u 10u)
XLPF in out 0 LPF_STAGE
RLOAD out 0 2k
.TRAN 0.5u 1.5m UIC
.END
`;

  const hiddenTb = `* Hidden Active Low-Pass Verification Testbench (load corner sweep)
VIN in 0 PULSE(${vLow} ${vHigh} 0 10n 10n 5u 10u)
XLPF in out 0 LPF_STAGE
RLOAD out 0 {RLOAD_VAL}
.PARAM RLOAD_VAL=2k
.TRAN 0.5u 1.5m UIC
.END
`;

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/spice-active-lowpass@1.0.0",
    family: "spice-active-lowpass",
    version: "1.0.0",
    title: "SPICE Active 2-Stage Low-Pass Filter Design",
    description: BENCHMARK_FAMILIES[4]!.description,
    dialect: "spice",
    seed,
    entryFile: "filter_design.sp",
    modelName: "LPF_STAGE",
    publicHarnessFile: "lpf_public_tb.sp",
    hiddenHarnessFile: "lpf_hidden_tb.sp",
    parameters: { vDc, targetVout, vLow, vHigh },
    publicFiles: [
      {
        path: "filter_design.sp",
        content: starterNetlist,
        description: "Editable SPICE .PARAM GAIN and .SUBCKT LPF_STAGE.",
        editable: true,
      },
      {
        path: "lpf_public_tb.sp",
        content: publicTb,
        description: "Read-only public testbench with 100kHz pulsed input.",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "lpf_hidden_tb.sp",
        content: hiddenTb,
        description: "Hidden verification testbench with heavy load corner.",
        editable: false,
      },
    ],
    corners: [
      {
        id: "heavy-load-corner",
        description: "500 Ohm heavy load corner",
        hiddenOverrides: { "{RLOAD_VAL}": 500 },
      },
    ],
    simulation: { startTime: 0, stopTime: 1.5e-3, step: 0.5e-6 },
    prompt:
      `Design GAIN and RC filter stages (R1, C1, R2, C2, E_GAIN) in filter_design.sp for input DC=${vDc}V with ±${vRippleIn}V 100kHz ripple ` +
      `so steady-state V(OUT) equals ${targetVout}V (±0.12V) with peak-to-peak ripple <= 0.05V across load corners.`,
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
            requiredSymbols: ["LPF_STAGE", "R1", "C1", "E_GAIN"],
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
            voutTol: 0.12,
            maxRippleV: 0.05,
            steadyWindowFrac: 0.25,
            tstep: 0.5e-6,
            tstop: 1.5e-3,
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

export function buildSpiceLdoRegulatorSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0x94c3d6e7);
  const vin = randRange(rng, 5.0, 6.5, 2);
  const vref = 1.25;
  const targetVout = randRange(rng, 3.1, 4.4, 2);

  const starterNetlist = `* Linear LDO Regulator Feedback Design (Starter — wrong divider produces 2.5V)
.SUBCKT LDO_REG vin vref out fb gnd
L_IN vin vin_int 1u
R_IN vin_int gnd 100k
E_ERR out gnd vref fb 500
RTOP out fb 10k
RBOT fb gnd 10k
C_OUT out gnd 10u
.ENDS LDO_REG
`;

  const publicTb = `* Public LDO Operating-Point Testbench
VIN vin 0 DC ${vin}
VREF vref 0 DC ${vref}
XLDO vin vref out fb 0 LDO_REG
RLOAD out 0 1k
.OP
.END
`;

  const hiddenTb = `* Hidden LDO Verification Testbench with load resistance corner
VIN vin 0 DC ${vin}
VREF vref 0 DC ${vref}
XLDO vin vref out fb 0 LDO_REG
RLOAD out 0 {RLOAD_VAL}
.PARAM RLOAD_VAL=1k
.OP
.END
`;

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/spice-ldo-regulator@1.0.0",
    family: "spice-ldo-regulator",
    version: "1.0.0",
    title: "SPICE Linear LDO Voltage Regulator Feedback Design",
    description: BENCHMARK_FAMILIES[5]!.description,
    dialect: "spice",
    seed,
    entryFile: "ldo_design.sp",
    modelName: "LDO_REG",
    publicHarnessFile: "ldo_public_tb.sp",
    hiddenHarnessFile: "ldo_hidden_tb.sp",
    parameters: { vin, vref, targetVout },
    publicFiles: [
      {
        path: "ldo_design.sp",
        content: starterNetlist,
        description: "Editable SPICE LDO feedback resistor parameters and subcircuit.",
        editable: true,
      },
      {
        path: "ldo_public_tb.sp",
        content: publicTb,
        description: "Read-only public LDO .OP testbench.",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "ldo_hidden_tb.sp",
        content: hiddenTb,
        description: "Hidden LDO .OP testbench with load corner.",
        editable: false,
      },
    ],
    corners: [
      {
        id: "heavy-load-op-corner",
        description: "200 Ohm load corner",
        hiddenOverrides: { "{RLOAD_VAL}": 200 },
      },
    ],
    prompt:
      `Tune RFB1 and RFB2 in ldo_design.sp (Vref=${vref}V, Vin=${vin}V) so DC operating point V(OUT) regulates to ${targetVout}V (±0.08V) ` +
      `and feedback node V(FB) tracks ${vref}V (±0.03V) across load corners.`,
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
            requiredSymbols: ["LDO_REG", "RTOP", "RBOT", "E_ERR"],
            minTokenCount: 12,
          },
        },
        {
          id: "spice-op",
          kind: "spice_op",
          weight: 0.7,
          required: true,
          config: {
            checks: [
              { node: "OUT", expectedV: targetVout, tol: 0.08 },
              { node: "FB", expectedV: vref, tol: 0.03 },
            ],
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

export function buildCadHeatsinkFinsSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0xa5d4e7f8);
  const maxHeight = randRange(rng, 22, 28, 1);
  const minClearance = randRange(rng, 3.0, 5.0, 1);
  const baseWidth = randRange(rng, 42, 54, 1);

  const starterScad = `// Parametric Extruded Heatsink (Starter — fins collide with overhead KeepOutShroud)
base_width = ${baseWidth};
base_thickness = 5;
fin_height = 30;
fin_thickness = 3;

// Base plate (z = 0..base_thickness)
translate([0, 0, base_thickness / 2])
  cube([base_width, 40, base_thickness], center = true);

// 3 vertical fins (z = base_thickness .. base_thickness + fin_height)
translate([-14, 0, base_thickness + fin_height / 2])
  cube([fin_thickness, 40, fin_height], center = true);
translate([0, 0, base_thickness + fin_height / 2])
  cube([fin_thickness, 40, fin_height], center = true);
translate([14, 0, base_thickness + fin_height / 2])
  cube([fin_thickness, 40, fin_height], center = true);
`;

  const keepouts: SerializedKeepoutBox[] = [
    {
      name: "KeepOutShroud",
      width: 80,
      height: 60,
      depth: 20,
      position: [0, 0, maxHeight + 10],
    },
  ];

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/cad-heatsink-fins@1.0.0",
    family: "cad-heatsink-fins",
    version: "1.0.0",
    title: "3D CAD Extruded Heatsink Fin Packaging & GD&T",
    description: BENCHMARK_FAMILIES[7]!.description,
    dialect: "scad",
    seed,
    entryFile: "heatsink.scad",
    modelName: "HeatsinkAssembly",
    hiddenHarnessFile: "keepout_shroud.json",
    parameters: { maxHeight, minClearance, baseWidth },
    publicFiles: [
      {
        path: "heatsink.scad",
        content: starterScad,
        description: "Editable OpenSCAD parametric heatsink.",
        editable: true,
      },
      {
        path: "thermal_envelope.txt",
        content:
          `Heatsink Packaging Brief:\n` +
          `  - base_width in [38, 60] mm\n` +
          `  - base_thickness in [4, 8] mm\n` +
          `  - fin_height in [8, 36] mm\n` +
          `  - fin_thickness in [2, 5] mm\n` +
          `  - Overhead shroud clearance >= ${minClearance} mm below z = ${maxHeight} mm\n` +
          `  - Total solid volume in [6000, 48000] mm^3\n`,
        description: "Read-only heatsink envelope brief.",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "keepout_shroud.json",
        content: JSON.stringify({ keepouts }, null, 2),
        description: "Hidden overhead airflow shroud obstacle.",
        editable: false,
      },
    ],
    prompt:
      `Modify heatsink.scad so base_width in [38, 60] mm, base_thickness in [4, 8] mm, fin_height in [8, 36] mm, fin_thickness in [2, 5] mm, ` +
      `volume in [6000, 48000] mm^3, clearance >= ${minClearance} mm from the hidden overhead shroud, and GD&T zonotope constraints remain feasible.`,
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
            requiredSymbols: ["base_width", "base_thickness", "fin_height", "cube", "translate"],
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
            minVolume: 6000,
            maxVolume: 48000,
            minMeshTriangles: 24,
          },
        },
        {
          id: "gdt-zonotope",
          kind: "gdt_zonotope",
          weight: 0.25,
          required: true,
          config: {
            constraints: [
              { id: "gdt_base_width", paramName: "base_width", min: 38, max: 60, halfWidth: 0.5 },
              { id: "gdt_base_thickness", paramName: "base_thickness", min: 4, max: 8, halfWidth: 0.2 },
              { id: "gdt_fin_height", paramName: "fin_height", min: 8, max: 36, halfWidth: 0.4 },
              { id: "gdt_fin_thickness", paramName: "fin_thickness", min: 2, max: 5, halfWidth: 0.15 },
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

export function getBenchmarkReferenceSolution(spec: RlvrEnvSpec): string | undefined {
  switch (spec.id) {
    case "modelscript/modelica-thermal-hvac@1.0.0": {
      const cTh = spec.parameters["C_th"]!;
      const rTh = spec.parameters["R_th"]!;
      const wn = 1.6;
      const zeta = 0.95;
      const kp = cTh * (2 * zeta * wn - 1 / (rTh * cTh));
      const ki = cTh * wn * wn;
      return `block HvacController
  input Real T_set;
  input Real T_room;
  output Real Q_hvac;
  parameter Real kp = ${kp.toFixed(4)};
  parameter Real ki = ${ki.toFixed(4)};
  Real ie(start = 0.0);
equation
  der(ie) = T_set - T_room;
  Q_hvac = kp * (T_set - T_room) + ki * ie;
end HvacController;
`;
    }
    case "modelscript/modelica-suspension-damper@1.0.0": {
      const m = spec.parameters["m"]!;
      const kRoad = spec.parameters["k_road"]!;
      const cRoad = spec.parameters["c_road"]!;
      const wcl = 4.5;
      const zcl = 0.95;
      const pi = 0.55;
      const kd = m * (2 * zcl * wcl + pi) - cRoad;
      const kp = m * (wcl * wcl + 2 * zcl * wcl * pi) - kRoad;
      const ki = m * wcl * wcl * pi;
      return `block SuspensionDamper
  input Real z_ref;
  input Real z;
  input Real v;
  output Real f_act;
  parameter Real kp = ${kp.toFixed(4)};
  parameter Real ki = ${ki.toFixed(4)};
  parameter Real kd = ${kd.toFixed(4)};
  Real ie(start = 0.0);
equation
  der(ie) = z_ref - z;
  f_act = kp * (z_ref - z) + ki * ie - kd * v;
end SuspensionDamper;
`;
    }
    case "modelscript/spice-active-lowpass@1.0.0": {
      const vDc = spec.parameters["vDc"]!;
      const targetVout = spec.parameters["targetVout"]!;
      const gain = targetVout / vDc;
      return `* Valid Active 2-Stage Low-Pass Filter Design
.PARAM GAIN=${gain.toFixed(5)}
.SUBCKT LPF_STAGE in out gnd
R1 in n1 100
C1 n1 gnd 1u
R2 n1 n2 100
C2 n2 gnd 1u
E_GAIN out gnd n2 gnd {GAIN}
.ENDS LPF_STAGE
`;
    }
    case "modelscript/spice-ldo-regulator@1.0.0": {
      const vref = spec.parameters["vref"]!;
      const targetVout = spec.parameters["targetVout"]!;
      const rfb2 = 10_000;
      const rfb1 = rfb2 * (targetVout / vref - 1);
      return `* Valid Linear LDO Regulator Feedback Design
.SUBCKT LDO_REG vin vref out fb gnd
L_IN vin vin_int 1u
R_IN vin_int gnd 100k
E_ERR out gnd vref fb 500
RTOP out fb ${rfb1.toFixed(2)}
RBOT fb gnd ${rfb2}
C_OUT out gnd 10u
.ENDS LDO_REG
`;
    }
    case "modelscript/cad-heatsink-fins@1.0.0": {
      const maxHeight = spec.parameters["maxHeight"]!;
      const minClearance = spec.parameters["minClearance"]!;
      const baseWidth = spec.parameters["baseWidth"]!;
      const baseThickness = 5;
      const finHeight = Number(Math.max(9.0, maxHeight - baseThickness - minClearance - 1.5).toFixed(2));
      return `// Valid Parametric Extruded Heatsink clearing KeepOutShroud
base_width = ${baseWidth};
base_thickness = ${baseThickness};
fin_height = ${finHeight};
fin_thickness = 3;

translate([0, 0, base_thickness / 2])
  cube([base_width, 40, base_thickness], center = true);

translate([-14, 0, base_thickness + fin_height / 2])
  cube([fin_thickness, 40, fin_height], center = true);
translate([0, 0, base_thickness + fin_height / 2])
  cube([fin_thickness, 40, fin_height], center = true);
translate([14, 0, base_thickness + fin_height / 2])
  cube([fin_thickness, 40, fin_height], center = true);
`;
    }
    default:
      return undefined;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 250-Task Benchmark Catalog (10 families × 25 seeded tasks)
// ─────────────────────────────────────────────────────────────────────────────

const TASKS_PER_FAMILY = 25;

function splitForIndex(idx: number): RlvrBenchmarkSplit {
  if (idx < 15) return "train";
  if (idx < 20) return "val";
  return "sealed_test";
}

function difficultyForIndex(idx: number): RlvrDifficultyTier {
  // Stratified across train (0..14), val (15..19), sealed_test (20..24)
  if (idx < 15) {
    if (idx < 4) return "easy";
    if (idx < 9) return "medium";
    if (idx < 13) return "hard";
    return "frontier";
  }
  const local = idx < 20 ? idx - 15 : idx - 20;
  if (local === 0) return "easy";
  if (local <= 2) return "medium";
  if (local === 3) return "hard";
  return "frontier";
}

const BENCHMARK_TASK_CATALOG: readonly RlvrBenchmarkTaskMeta[] = (() => {
  const tasks: RlvrBenchmarkTaskMeta[] = [];
  for (let famIdx = 0; famIdx < BENCHMARK_FAMILIES.length; famIdx++) {
    const fam = BENCHMARK_FAMILIES[famIdx]!;
    for (let taskIdx = 0; taskIdx < TASKS_PER_FAMILY; taskIdx++) {
      const split = splitForIndex(taskIdx);
      const difficulty = difficultyForIndex(taskIdx);
      const seed = 1000 + famIdx * 100 + (taskIdx + 1);
      const taskId = `${fam.family}-t${String(taskIdx + 1).padStart(2, "0")}`;
      tasks.push({
        taskId,
        envId: fam.envId,
        family: fam.family,
        dialect: fam.dialect,
        seed,
        split,
        difficulty,
        description: `[${split}/${difficulty}] ${fam.title} (seed=${seed}): ${fam.description}`,
      });
    }
  }
  return tasks;
})();

const BENCHMARK_TASK_BY_ID = new Map<string, RlvrBenchmarkTaskMeta>(BENCHMARK_TASK_CATALOG.map((t) => [t.taskId, t]));

/**
 * Lists deterministic benchmark tasks, optionally filtered by split, family, dialect, difficulty, or envId.
 */
export function listBenchmarkTasks(filter?: RlvrBenchmarkFilter): RlvrBenchmarkTaskMeta[] {
  const out: RlvrBenchmarkTaskMeta[] = [];
  for (const task of BENCHMARK_TASK_CATALOG) {
    if (filter?.split && task.split !== filter.split) continue;
    if (filter?.family && task.family !== filter.family) continue;
    if (filter?.dialect && task.dialect !== filter.dialect) continue;
    if (filter?.difficulty && task.difficulty !== filter.difficulty) continue;
    if (filter?.envId && task.envId !== filter.envId) continue;
    out.push({ ...task });
  }
  return out;
}

/**
 * Retrieves metadata for a single benchmark task by `taskId`, or `undefined`.
 */
export function getBenchmarkTask(taskId: string): RlvrBenchmarkTaskMeta | undefined {
  const found = BENCHMARK_TASK_BY_ID.get(taskId);
  return found ? { ...found } : undefined;
}

/**
 * Exact unbiased combinatorial pass@k estimator: `1 - C(n - c, k) / C(n, k)`.
 * Computed via iterative product of `[0, 1]` ratios so it never overflows.
 */
export function estimatePassAtK(n: number, c: number, k: number): number {
  if (!Number.isFinite(n) || !Number.isFinite(c) || !Number.isFinite(k)) {
    return 0;
  }
  const ni = Math.floor(n);
  const ci = Math.floor(c);
  const ki = Math.floor(k);
  if (ni <= 0 || ki <= 0 || ci <= 0) {
    return 0;
  }
  if (ci >= ni) {
    return 1;
  }
  if (ki > ni || ni - ci < ki) {
    return 1;
  }
  let failProb = 1.0;
  for (let i = 0; i < ki; i++) {
    failProb *= (ni - ci - i) / (ni - i);
  }
  return Math.max(0, Math.min(1, 1.0 - failProb));
}

export interface RlvrCalibratedTaskDifficulty {
  taskId: string;
  passAt1: number;
  passAtK: number;
  meanReward: number;
  rewardStd: number;
  difficulty: RlvrDifficultyTier;
}

function computeMeanAndStd(values: readonly number[]): { mean: number; std: number } {
  if (values.length === 0) {
    return { mean: 0, std: 0 };
  }
  let sum = 0;
  let validCount = 0;
  for (const v of values) {
    if (Number.isFinite(v)) {
      sum += v;
      validCount++;
    }
  }
  if (validCount === 0) {
    return { mean: 0, std: 0 };
  }
  const mean = sum / validCount;
  let sqDiff = 0;
  for (const v of values) {
    if (Number.isFinite(v)) {
      const d = v - mean;
      sqDiff += d * d;
    }
  }
  const std = Math.sqrt(sqDiff / validCount);
  return { mean, std };
}

/**
 * Calibrates empirical task difficulty metrics (`passAt1`, `passAtK`, `meanReward`, `rewardStd`,
 * and suggested `difficulty` tier) from rollout outcomes.
 */
export function calibrateTaskDifficulty(
  results: ReadonlyArray<{ taskId: string; rewards: readonly number[]; passed: readonly boolean[] }>,
  k = 4,
): RlvrCalibratedTaskDifficulty[] {
  return results.map((item) => {
    const n = item.passed.length;
    const c = item.passed.reduce((acc, p) => acc + (p ? 1 : 0), 0);
    const passAt1 = estimatePassAtK(n, c, 1);
    const effectiveK = n > 0 ? Math.max(1, Math.min(n, Math.floor(k))) : 1;
    const passAtK = estimatePassAtK(n, c, effectiveK);
    const { mean, std } = computeMeanAndStd(item.rewards);

    let difficulty: RlvrDifficultyTier;
    if (passAt1 >= 0.75) {
      difficulty = "easy";
    } else if (passAt1 >= 0.4) {
      difficulty = "medium";
    } else if (passAt1 >= 0.1) {
      difficulty = "hard";
    } else {
      difficulty = "frontier";
    }

    return {
      taskId: item.taskId,
      passAt1: Number(passAt1.toFixed(6)),
      passAtK: Number(passAtK.toFixed(6)),
      meanReward: Number(mean.toFixed(6)),
      rewardStd: Number(std.toFixed(6)),
      difficulty,
    };
  });
}

/**
 * DAPO dynamic sampling filter: drops rollout groups whose reward standard deviation
 * is at or below `minStd` (zero-variance groups provide zero policy gradient signal).
 */
export function filterZeroVarianceGroups<T extends { rewards: readonly number[] }>(
  groups: readonly T[],
  minStd = 1e-6,
): T[] {
  const threshold = Number.isFinite(minStd) && minStd >= 0 ? minStd : 1e-6;
  return groups.filter((group) => {
    if (group.rewards.length <= 1) {
      return false;
    }
    const { std } = computeMeanAndStd(group.rewards);
    return std > threshold;
  });
}
