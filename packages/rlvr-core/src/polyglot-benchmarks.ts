// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/rlvr-core — 150-Task Polyglot Engineering Benchmark Extension (400 Tasks Total).
 *
 * Extends the frozen 250-task v1.0 benchmark suite (`BENCHMARK_FAMILIES` / `listBenchmarkTasks`)
 * with 6 additional polyglot engineering families × 25 deterministic seeded tasks each (150 tasks):
 *  11. `sysml2-requirements-allocation` (sysml2)
 *  12. `epanet-water-pressure` (epanet)
 *  13. `urdf-robot-arm-kinematics` (urdf)
 *  14. `kicad-pcb-trace-clearance` (kicad)
 *  15. `modelica-battery-thermal` (modelica)
 *  16. `spice-opamp-gain-stage` (spice)
 */

import { StlMonitor } from "@modelscript/runtime";
import { listBenchmarkTasks, type RlvrBenchmarkFamilyDescriptor } from "./benchmark-suite.js";
import { getRlvrEnvSpec, getRlvrReferenceSolution } from "./catalog.js";
import type {
  RlvrBenchmarkFilter,
  RlvrBenchmarkSplit,
  RlvrBenchmarkTaskMeta,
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

export const POLYGLOT_BENCHMARK_FAMILIES: readonly RlvrBenchmarkFamilyDescriptor[] = [
  {
    family: "sysml2-requirements-allocation",
    envId: "modelscript/sysml2-requirements-allocation@1.0.0",
    dialect: "sysml2",
    title: "SysML v2 Spacecraft Mass, Power & Thermal Margin Allocation",
    description:
      "Allocate spacecraft avionics mass, bus power, thermal margin, and conversion efficiency in SysML v2 to satisfy requirement budgets and ConstrainedZonotope tolerance cones.",
  },
  {
    family: "epanet-water-pressure",
    envId: "modelscript/epanet-water-pressure@1.0.0",
    dialect: "epanet",
    title: "EPANET Pressurized Water Distribution Pipe & Pump Sizing",
    description:
      "Size main pipe diameter, Hazen-Williams roughness, pump head, and target nodal pressure in EPANET to meet minimum service pressure constraints.",
  },
  {
    family: "urdf-robot-arm-kinematics",
    envId: "modelscript/urdf-robot-arm-kinematics@1.0.0",
    dialect: "urdf",
    title: "URDF 2-Link Manipulator Arm Reach & Joint Torque Sizing",
    description:
      "Configure URDF link lengths, shoulder actuator torque, and arm mass budget to satisfy reachability, payload gravity torque margin, and GD&T feasibility.",
  },
  {
    family: "kicad-pcb-trace-clearance",
    envId: "modelscript/kicad-pcb-trace-clearance@1.0.0",
    dialect: "kicad",
    title: "KiCad High-Voltage PCB Trace Width & IPC-2221 Clearance",
    description:
      "Synthesize KiCad PCB design rules for trace width, high-voltage creepage clearance, copper weight, and via annular ring satisfying IPC-2221 bounds.",
  },
  {
    family: "modelica-battery-thermal",
    envId: "modelscript/modelica-battery-thermal@1.0.0",
    dialect: "modelica",
    title: "Modelica EV Battery Pack Liquid Cooling PI Regulation",
    description:
      "Tune a Modelica battery cooling PI controller regulating cell temperature to setpoint under hidden discharge Joule-heating pulses and ambient corners.",
  },
  {
    family: "spice-opamp-gain-stage",
    envId: "modelscript/spice-opamp-gain-stage@1.0.0",
    dialect: "spice",
    title: "SPICE Non-Inverting Op-Amp Feedback Gain Stage Design",
    description:
      "Size feedback resistors R_F and R_G in a SPICE op-amp gain stage to achieve target DC output voltage V(OUT) and virtual-short V(FB) across load corners.",
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// 6 Polyglot Environment Spec Builders
// ─────────────────────────────────────────────────────────────────────────────

export function buildSysml2RequirementsAllocationSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0xb1c2d3e4);
  const maxMassKg = randRange(rng, 42.0, 58.0, 1);
  const maxPowerW = randRange(rng, 160.0, 240.0, 1);
  const minThermalMarginC = randRange(rng, 10.0, 16.0, 1);
  const minEfficiencyPct = randRange(rng, 88.0, 93.0, 1);

  const deratedMassMax = Number((maxMassKg * 0.95).toFixed(2));
  const deratedPowerMax = Number((maxPowerW * 0.92).toFixed(2));

  const starterSysml = `package SpacecraftPowerAllocation {
  requirement def SystemBudget {
    doc /* Mass <= ${maxMassKg} kg, Power <= ${maxPowerW} W, Margin >= ${minThermalMarginC} C, Eff >= ${minEfficiencyPct}% */
  }
  part def AvionicsSubsystem {
    attribute subsystem_mass_kg = ${Number((maxMassKg + 14.0).toFixed(2))};
    attribute bus_power_w = ${Number((maxPowerW + 45.0).toFixed(2))};
    attribute thermal_margin_c = ${Number((minThermalMarginC - 6.0).toFixed(2))};
    attribute efficiency_pct = ${Number((minEfficiencyPct - 8.0).toFixed(2))};
  }
}
`;

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/sysml2-requirements-allocation@1.0.0",
    family: "sysml2-requirements-allocation",
    version: "1.0.0",
    title: POLYGLOT_BENCHMARK_FAMILIES[0]!.title,
    description: POLYGLOT_BENCHMARK_FAMILIES[0]!.description,
    dialect: "sysml2",
    seed,
    entryFile: "allocation.sysml",
    modelName: "SpacecraftPowerAllocation",
    hiddenHarnessFile: "hidden_budget_margin.json",
    parameters: { maxMassKg, maxPowerW, minThermalMarginC, minEfficiencyPct, deratedMassMax, deratedPowerMax },
    publicFiles: [
      {
        path: "allocation.sysml",
        content: starterSysml,
        description: "Editable SysML v2 subsystem requirement allocation.",
        editable: true,
      },
      {
        path: "requirements_brief.txt",
        content:
          `SysML v2 Allocation Brief:\n` +
          `  - subsystem_mass_kg in [10, ${deratedMassMax}] kg (includes 5% launch reserve)\n` +
          `  - bus_power_w in [40, ${deratedPowerMax}] W (includes 8% bus derating)\n` +
          `  - thermal_margin_c in [${minThermalMarginC}, 45] degC\n` +
          `  - efficiency_pct in [${minEfficiencyPct}, 99.5] %\n`,
        description: "Read-only system requirements brief.",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "hidden_budget_margin.json",
        content: JSON.stringify(
          { massReserveFactor: 0.95, powerDeratingFactor: 0.92, deratedMassMax, deratedPowerMax },
          null,
          2,
        ),
        description: "Hidden spacecraft systems-engineering margin reserves.",
        editable: false,
      },
    ],
    prompt:
      `Update AvionicsSubsystem attributes in allocation.sysml so subsystem_mass_kg <= ${deratedMassMax} kg (>=10 kg), ` +
      `bus_power_w <= ${deratedPowerMax} W (>=40 W), thermal_margin_c >= ${minThermalMarginC} degC (<=45 degC), ` +
      `and efficiency_pct >= ${minEfficiencyPct}% (<=99.5%) under ConstrainedZonotope tolerance cones.`,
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
          config: { dialect: "sysml2" },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.2,
          required: true,
          config: {
            dialect: "sysml2",
            requiredSymbols: [
              "SpacecraftPowerAllocation",
              "AvionicsSubsystem",
              "subsystem_mass_kg",
              "bus_power_w",
              "thermal_margin_c",
            ],
            minTokenCount: 18,
          },
        },
        {
          id: "gdt-zonotope",
          kind: "gdt_zonotope",
          weight: 0.65,
          required: true,
          config: {
            constraints: [
              { id: "mass_budget", paramName: "subsystem_mass_kg", min: 10, max: deratedMassMax, halfWidth: 0.5 },
              { id: "power_budget", paramName: "bus_power_w", min: 40, max: deratedPowerMax, halfWidth: 1.5 },
              { id: "thermal_margin", paramName: "thermal_margin_c", min: minThermalMarginC, max: 45, halfWidth: 0.4 },
              { id: "efficiency", paramName: "efficiency_pct", min: minEfficiencyPct, max: 99.5, halfWidth: 0.3 },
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

export function buildEpanetWaterPressureSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0xc2d3e4f5);
  const resHeadM = randRange(rng, 105.0, 128.0, 1);
  const nodeElevM = randRange(rng, 58.0, 74.0, 1);
  const pipeLengthM = randRange(rng, 800, 1400, 0);
  const flowLps = randRange(rng, 60.0, 95.0, 1);
  const minPressureM = randRange(rng, 32.0, 42.0, 1);

  const qM3s = flowLps / 1000;
  const refDiamMm = 380;
  const refC = 130;
  const refD = refDiamMm / 1000;
  const hfRef = (10.67 * pipeLengthM * Math.pow(qM3s, 1.852)) / (Math.pow(refC, 1.852) * Math.pow(refD, 4.87));
  const minPumpHeadM = Number(Math.max(12.0, nodeElevM + minPressureM + hfRef - resHeadM + 2.0).toFixed(2));
  const maxPumpHeadM = Number((minPumpHeadM + 28.0).toFixed(2));

  const starterInp = `[TITLE]
Municipal Pressurized Water Zone (seed=${seed})

[JUNCTIONS]
;ID       Elev              Demand
J_SOURCE  ${resHeadM}       0.0
J_DEMAND  ${nodeElevM}      ${flowLps}

[PIPES]
;ID       Node1     Node2     Length          Diameter  Roughness
P_MAIN    J_SOURCE  J_DEMAND  ${pipeLengthM}  150       85

[PARAMETERS]
pipe_diameter_mm = 150.0;
pump_head_m = 6.0;
hazen_williams_c = 85.0;
node_pressure_m = 12.0;
`;

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/epanet-water-pressure@1.0.0",
    family: "epanet-water-pressure",
    version: "1.0.0",
    title: POLYGLOT_BENCHMARK_FAMILIES[1]!.title,
    description: POLYGLOT_BENCHMARK_FAMILIES[1]!.description,
    dialect: "epanet",
    seed,
    entryFile: "network_design.inp",
    modelName: "WaterZoneMain",
    hiddenHarnessFile: "hidden_peak_demand.json",
    parameters: { resHeadM, nodeElevM, pipeLengthM, flowLps, minPressureM, minPumpHeadM, maxPumpHeadM },
    publicFiles: [
      {
        path: "network_design.inp",
        content: starterInp,
        description: "Editable EPANET hydraulic pipe & booster pump design parameters.",
        editable: true,
      },
      {
        path: "hydraulic_spec.txt",
        content:
          `EPANET Hydraulic Design Requirements:\n` +
          `  - Reservoir static head = ${resHeadM} m, Demand elevation = ${nodeElevM} m, Length = ${pipeLengthM} m, Q = ${flowLps} L/s\n` +
          `  - pipe_diameter_mm in [280, 600] mm\n` +
          `  - pump_head_m in [${minPumpHeadM}, ${maxPumpHeadM}] m\n` +
          `  - hazen_williams_c in [115, 150]\n` +
          `  - node_pressure_m in [${minPressureM}, 80] m\n`,
        description: "Read-only hydraulic specification.",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "hidden_peak_demand.json",
        content: JSON.stringify({ fireFlowFactor: 1.15, minPumpHeadM, maxPumpHeadM, minPressureM }, null, 2),
        description: "Hidden peak demand hydraulic verification corner.",
        editable: false,
      },
    ],
    prompt:
      `Update [PARAMETERS] in network_design.inp for Q=${flowLps} L/s over L=${pipeLengthM} m ` +
      `(resHead=${resHeadM} m, nodeElev=${nodeElevM} m) so pipe_diameter_mm in [280, 600], ` +
      `pump_head_m in [${minPumpHeadM}, ${maxPumpHeadM}], hazen_williams_c in [115, 150], and node_pressure_m in [${minPressureM}, 80].`,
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
          config: { dialect: "epanet" },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.2,
          required: true,
          config: {
            dialect: "epanet",
            requiredSymbols: ["J_SOURCE", "J_DEMAND", "P_MAIN", "pipe_diameter_mm", "pump_head_m"],
            minTokenCount: 20,
          },
        },
        {
          id: "gdt-zonotope",
          kind: "gdt_zonotope",
          weight: 0.65,
          required: true,
          config: {
            constraints: [
              { id: "pipe_diam", paramName: "pipe_diameter_mm", min: 280, max: 600, halfWidth: 5.0 },
              { id: "pump_head", paramName: "pump_head_m", min: minPumpHeadM, max: maxPumpHeadM, halfWidth: 1.0 },
              { id: "hw_c", paramName: "hazen_williams_c", min: 115, max: 150, halfWidth: 2.0 },
              { id: "node_press", paramName: "node_pressure_m", min: minPressureM, max: 80, halfWidth: 1.0 },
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

export function buildUrdfRobotArmKinematicsSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0xd3e4f5a6);
  const targetReachM = randRange(rng, 0.95, 1.35, 2);
  const payloadKg = randRange(rng, 3.0, 6.5, 1);
  const maxArmMassKg = randRange(rng, 16.0, 24.0, 1);

  const minL1 = Number((targetReachM * 0.5).toFixed(3));
  const maxL1 = Number((targetReachM * 0.72).toFixed(3));
  const minL2 = Number((targetReachM * 0.5).toFixed(3));
  const maxL2 = Number((targetReachM * 0.72).toFixed(3));
  const minTorqueNm = Number((payloadKg * 9.81 * targetReachM * 1.25).toFixed(2));

  const starterUrdf = `<robot name="ManipulatorArm">
  <link name="base_link"/>
  <link name="upper_arm"/>
  <link name="forearm"/>
  <joint name="shoulder_joint" type="revolute">
    <parent link="base_link"/>
    <child link="upper_arm"/>
  </joint>
  <kinematics_params>
    link1_length_m = 0.25;
    link2_length_m = 0.25;
    shoulder_torque_nm = 12.0;
    total_arm_mass_kg = ${Number((maxArmMassKg + 8.0).toFixed(2))};
  </kinematics_params>
</robot>
`;

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/urdf-robot-arm-kinematics@1.0.0",
    family: "urdf-robot-arm-kinematics",
    version: "1.0.0",
    title: POLYGLOT_BENCHMARK_FAMILIES[2]!.title,
    description: POLYGLOT_BENCHMARK_FAMILIES[2]!.description,
    dialect: "urdf",
    seed,
    entryFile: "arm_kinematics.urdf",
    modelName: "ManipulatorArm",
    hiddenHarnessFile: "hidden_payload_corner.json",
    parameters: { targetReachM, payloadKg, maxArmMassKg, minL1, maxL1, minL2, maxL2, minTorqueNm },
    publicFiles: [
      {
        path: "arm_kinematics.urdf",
        content: starterUrdf,
        description: "Editable URDF robot arm kinematics and actuator specification.",
        editable: true,
      },
      {
        path: "kinematics_brief.txt",
        content:
          `URDF Manipulator Specification:\n` +
          `  - Target reach = ${targetReachM} m, Payload = ${payloadKg} kg\n` +
          `  - link1_length_m in [${minL1}, ${maxL1}] m\n` +
          `  - link2_length_m in [${minL2}, ${maxL2}] m\n` +
          `  - shoulder_torque_nm in [${minTorqueNm}, 250] N*m\n` +
          `  - total_arm_mass_kg in [6.0, ${maxArmMassKg}] kg\n`,
        description: "Read-only manipulator design brief.",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "hidden_payload_corner.json",
        content: JSON.stringify({ safetyFactor: 1.25, minTorqueNm, maxArmMassKg }, null, 2),
        description: "Hidden dynamic torque safety factor.",
        editable: false,
      },
    ],
    prompt:
      `Update <kinematics_params> in arm_kinematics.urdf for targetReach=${targetReachM} m and payload=${payloadKg} kg ` +
      `so link1_length_m in [${minL1}, ${maxL1}], link2_length_m in [${minL2}, ${maxL2}], ` +
      `shoulder_torque_nm in [${minTorqueNm}, 250], and total_arm_mass_kg in [6.0, ${maxArmMassKg}].`,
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
          config: { dialect: "urdf" },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.2,
          required: true,
          config: {
            dialect: "urdf",
            requiredSymbols: [
              "robot",
              "joint",
              "link1_length_m",
              "link2_length_m",
              "shoulder_torque_nm",
              "total_arm_mass_kg",
            ],
            minTokenCount: 20,
          },
        },
        {
          id: "gdt-zonotope",
          kind: "gdt_zonotope",
          weight: 0.65,
          required: true,
          config: {
            constraints: [
              { id: "link1_len", paramName: "link1_length_m", min: minL1, max: maxL1, halfWidth: 0.02 },
              { id: "link2_len", paramName: "link2_length_m", min: minL2, max: maxL2, halfWidth: 0.02 },
              { id: "shoulder_tq", paramName: "shoulder_torque_nm", min: minTorqueNm, max: 250, halfWidth: 2.0 },
              { id: "arm_mass", paramName: "total_arm_mass_kg", min: 6.0, max: maxArmMassKg, halfWidth: 0.3 },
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

export function buildKicadPcbTraceClearanceSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0xe4f5a6b7);
  const busVoltageV = randRange(rng, 220, 420, 0);
  const loadCurrentA = randRange(rng, 4.0, 9.0, 1);
  const maxTempRiseC = randRange(rng, 15.0, 25.0, 1);

  const minClearanceMm = Number((0.15 + busVoltageV * 0.0025).toFixed(2));
  const minWidthMm = Number((0.35 + loadCurrentA * 0.14).toFixed(2));

  const starterKicad = `(kicad_pcb (version 20240108) (generator pcbnew)
  (net 1 net_hv_bus)
  (net 2 net_gnd)
  (rule ipc2221_clearance
    (constraint clearance (min 0.15))
  )
)
// IPC-2221 Conductor & Creepage Parameters
trace_width_mm = 0.20;
trace_clearance_mm = 0.15;
copper_weight_oz = 0.5;
via_annular_ring_mm = 0.08;
`;

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/kicad-pcb-trace-clearance@1.0.0",
    family: "kicad-pcb-trace-clearance",
    version: "1.0.0",
    title: POLYGLOT_BENCHMARK_FAMILIES[3]!.title,
    description: POLYGLOT_BENCHMARK_FAMILIES[3]!.description,
    dialect: "kicad",
    seed,
    entryFile: "pcb_rules.kicad_dru",
    modelName: "HvPowerBoard",
    hiddenHarnessFile: "hidden_ipc2221_corner.json",
    parameters: { busVoltageV, loadCurrentA, maxTempRiseC, minClearanceMm, minWidthMm },
    publicFiles: [
      {
        path: "pcb_rules.kicad_dru",
        content: starterKicad,
        description: "Editable KiCad PCB design rules and IPC-2221 trace parameters.",
        editable: true,
      },
      {
        path: "ipc2221_brief.txt",
        content:
          `KiCad High-Voltage PCB Spec (Vbus=${busVoltageV} V, Iload=${loadCurrentA} A, dTmax=${maxTempRiseC} C):\n` +
          `  - trace_width_mm in [${minWidthMm}, 4.5] mm\n` +
          `  - trace_clearance_mm in [${minClearanceMm}, 5.0] mm\n` +
          `  - copper_weight_oz in [1.5, 4.0] oz\n` +
          `  - via_annular_ring_mm in [0.20, 0.80] mm\n`,
        description: "Read-only IPC-2221 design brief.",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "hidden_ipc2221_corner.json",
        content: JSON.stringify({ pollutionDegree: 2, minClearanceMm, minWidthMm }, null, 2),
        description: "Hidden IPC-2221 pollution-degree derating table.",
        editable: false,
      },
    ],
    prompt:
      `Update pcb_rules.kicad_dru for Vbus=${busVoltageV} V and Iload=${loadCurrentA} A ` +
      `so trace_width_mm in [${minWidthMm}, 4.5], trace_clearance_mm in [${minClearanceMm}, 5.0], ` +
      `copper_weight_oz in [1.5, 4.0], and via_annular_ring_mm in [0.20, 0.80].`,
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
          config: { dialect: "kicad" },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.2,
          required: true,
          config: {
            dialect: "kicad",
            requiredSymbols: ["kicad_pcb", "net_hv_bus", "trace_width_mm", "trace_clearance_mm", "via_annular_ring_mm"],
            minTokenCount: 18,
          },
        },
        {
          id: "gdt-zonotope",
          kind: "gdt_zonotope",
          weight: 0.65,
          required: true,
          config: {
            constraints: [
              { id: "trace_w", paramName: "trace_width_mm", min: minWidthMm, max: 4.5, halfWidth: 0.04 },
              { id: "trace_clr", paramName: "trace_clearance_mm", min: minClearanceMm, max: 5.0, halfWidth: 0.04 },
              { id: "copper_wt", paramName: "copper_weight_oz", min: 1.5, max: 4.0, halfWidth: 0.1 },
              { id: "via_ring", paramName: "via_annular_ring_mm", min: 0.2, max: 0.8, halfWidth: 0.02 },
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

export function buildModelicaBatteryThermalSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0xf5a6b7c8);
  const cBat = randRange(rng, 1.6, 2.4, 3);
  const rBat = randRange(rng, 1.1, 1.6, 3);
  const tAmb = randRange(rng, 22.0, 26.0, 2);
  const tRef = randRange(rng, 25.0, 28.0, 2);
  const qGen = randRange(rng, 10.0, 16.0, 2);
  const dQPulse = randRange(rng, 7.0, 11.0, 2);
  const tInit = Number((tRef + 10.0).toFixed(2));

  const starterController = `block BatteryCoolingController
  input Real T_ref;
  input Real T_cell;
  output Real Q_cool;
  parameter Real kp = 0.4;
  parameter Real ki = 0.0;
  Real ie(start = 0.0);
equation
  der(ie) = T_cell - T_ref;
  Q_cool = kp * (T_cell - T_ref) + ki * ie;
end BatteryCoolingController;
`;

  const publicPlant = `model PublicBatteryPack
  parameter Real C_bat = ${cBat};
  parameter Real R_bat = ${rBat};
  parameter Real T_amb = ${tAmb};
  parameter Real T_ref = ${tRef};
  parameter Real Q_gen = ${qGen};
  BatteryCoolingController ctrl;
  Real T(start = ${tInit});
equation
  ctrl.T_ref = T_ref;
  ctrl.T_cell = T;
  der(T) = ((T_amb - T) / R_bat + Q_gen - ctrl.Q_cool) / C_bat;
end PublicBatteryPack;
`;

  const hiddenPlant = `model HiddenBatteryPack
  parameter Real C_bat = ${cBat};
  parameter Real R_bat = ${rBat};
  parameter Real T_amb = ${tAmb};
  parameter Real T_ref = ${tRef};
  parameter Real Q_gen = ${qGen};
  parameter Real dQ_pulse = ${dQPulse};
  BatteryCoolingController ctrl;
  Real T(start = ${tInit});
  Real Q_heat;
equation
  Q_heat = if time >= 3.0 then Q_gen + dQ_pulse else Q_gen;
  ctrl.T_ref = T_ref;
  ctrl.T_cell = T;
  der(T) = ((T_amb - T) / R_bat + Q_heat - ctrl.Q_cool) / C_bat;
end HiddenBatteryPack;
`;

  const stlFormula = StlMonitor.and(
    StlMonitor.always([0, 8.0], StlMonitor.predicate("T", ">=", Number((tRef - 2.5).toFixed(3)))),
    StlMonitor.always(
      [6.2, 8.0],
      StlMonitor.and(
        StlMonitor.predicate("T", ">=", Number((tRef - 0.6).toFixed(3))),
        StlMonitor.predicate("T", "<=", Number((tRef + 0.6).toFixed(3))),
      ),
    ),
  );

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/modelica-battery-thermal@1.0.0",
    family: "modelica-battery-thermal",
    version: "1.0.0",
    title: POLYGLOT_BENCHMARK_FAMILIES[4]!.title,
    description: POLYGLOT_BENCHMARK_FAMILIES[4]!.description,
    dialect: "modelica",
    seed,
    entryFile: "BatteryThermalCtrl.mo",
    modelName: "HiddenBatteryPack",
    publicHarnessFile: "PublicBatteryPack.mo",
    hiddenHarnessFile: "HiddenBatteryPack.mo",
    parameters: { C_bat: cBat, R_bat: rBat, T_amb: tAmb, T_ref: tRef, Q_gen: qGen, dQ_pulse: dQPulse, T_init: tInit },
    publicFiles: [
      {
        path: "BatteryThermalCtrl.mo",
        content: starterController,
        description: "Editable Modelica BatteryCoolingController block.",
        editable: true,
      },
      {
        path: "PublicBatteryPack.mo",
        content: publicPlant,
        description: "Read-only public battery pack thermal model (constant Joule heat).",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "HiddenBatteryPack.mo",
        content: hiddenPlant,
        description: "Hidden battery pack with fast-charge Joule heating step at t=3.0s.",
        editable: false,
      },
    ],
    corners: [
      {
        id: "hot-ambient-corner",
        description: "+4.0 degC ambient soak corner",
        paramOverrides: { T_amb: Number((tAmb + 4.0).toFixed(3)) },
      },
      {
        id: "high-capacitance-corner",
        description: "+15% battery thermal mass",
        paramOverrides: { C_bat: Number((cBat * 1.15).toFixed(4)) },
      },
    ],
    simulation: { startTime: 0, stopTime: 8.0, step: 0.05, solver: "rk4" },
    prompt:
      `Tune block BatteryCoolingController in BatteryThermalCtrl.mo for pack (C_bat=${cBat}, R_bat=${rBat}, T_amb=${tAmb}, ` +
      `T_init=${tInit}, setpoint T_ref=${tRef}, Q_gen=${qGen}) so cell temperature T settles within 6.2s with <=12% undershoot ` +
      `and rejects a hidden Joule-heating step at t=3.0s across thermal corners.`,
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
          config: { dialect: "modelica", modelName: "HiddenBatteryPack", minVariables: 3, minEquations: 3 },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.15,
          required: true,
          config: {
            dialect: "modelica",
            requiredSymbols: ["BatteryCoolingController", "Q_cool", "T_ref", "T_cell"],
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
            target: tRef,
            maxOvershootPct: 12,
            maxSettlingTime: 6.2,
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

export function buildSpiceOpampGainStageSpec(seed: number): RlvrEnvSpec {
  const rng = createSeededRng(seed ^ 0xa6b7c8d9);
  const vin = randRange(rng, 0.45, 0.85, 2);
  const targetGain = randRange(rng, 3.2, 5.8, 2);
  const targetVout = Number((vin * targetGain).toFixed(3));

  const starterNetlist = `* Non-Inverting Op-Amp Gain Stage (Starter — gain=2.0 produces wrong V(OUT))
.SUBCKT OPAMP_GAIN vin out fb gnd
L_IN vin vin_int 1u
R_IN vin_int gnd 100k
E_AMP out gnd vin_int fb 1000
R_F out fb 10k
R_G fb gnd 10k
C_OUT out gnd 10u
.ENDS OPAMP_GAIN
`;

  const publicTb = `* Public Op-Amp Gain Stage .OP Testbench
VIN vin 0 DC ${vin}
XAMP vin out fb 0 OPAMP_GAIN
RLOAD out 0 2k
.OP
.END
`;

  const hiddenTb = `* Hidden Op-Amp Verification Testbench with load corner
VIN vin 0 DC ${vin}
XAMP vin out fb 0 OPAMP_GAIN
RLOAD out 0 {RLOAD_VAL}
.PARAM RLOAD_VAL=2k
.OP
.END
`;

  return {
    schemaVersion: "1.0.0",
    id: "modelscript/spice-opamp-gain-stage@1.0.0",
    family: "spice-opamp-gain-stage",
    version: "1.0.0",
    title: POLYGLOT_BENCHMARK_FAMILIES[5]!.title,
    description: POLYGLOT_BENCHMARK_FAMILIES[5]!.description,
    dialect: "spice",
    seed,
    entryFile: "opamp_stage.sp",
    modelName: "OPAMP_GAIN",
    publicHarnessFile: "opamp_public_tb.sp",
    hiddenHarnessFile: "opamp_hidden_tb.sp",
    parameters: { vin, targetGain, targetVout },
    publicFiles: [
      {
        path: "opamp_stage.sp",
        content: starterNetlist,
        description: "Editable SPICE non-inverting op-amp feedback resistor network.",
        editable: true,
      },
      {
        path: "opamp_public_tb.sp",
        content: publicTb,
        description: "Read-only public .OP testbench.",
        editable: false,
      },
    ],
    hiddenFiles: [
      {
        path: "opamp_hidden_tb.sp",
        content: hiddenTb,
        description: "Hidden .OP testbench with heavy load corner.",
        editable: false,
      },
    ],
    corners: [
      {
        id: "heavy-load-opamp-corner",
        description: "400 Ohm heavy load corner",
        hiddenOverrides: { "{RLOAD_VAL}": 400 },
      },
    ],
    prompt:
      `Size R_F and R_G in opamp_stage.sp (Vin=${vin}V, targetGain=${targetGain}) so DC operating point V(OUT) ` +
      `equals ${targetVout}V (±0.08V) and V(FB) tracks ${vin}V (±0.03V) across load corners.`,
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
            requiredSymbols: ["OPAMP_GAIN", "R_F", "R_G", "E_AMP"],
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
              { node: "FB", expectedV: vin, tol: 0.03 },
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

// ─────────────────────────────────────────────────────────────────────────────
// Resolution & 150-Task / 400-Task Catalog Queries
// ─────────────────────────────────────────────────────────────────────────────

export function getPolyglotEnvSpec(envId: string, seed = 42): RlvrEnvSpec {
  switch (envId) {
    case "modelscript/sysml2-requirements-allocation@1.0.0":
      return buildSysml2RequirementsAllocationSpec(seed);
    case "modelscript/epanet-water-pressure@1.0.0":
      return buildEpanetWaterPressureSpec(seed);
    case "modelscript/urdf-robot-arm-kinematics@1.0.0":
      return buildUrdfRobotArmKinematicsSpec(seed);
    case "modelscript/kicad-pcb-trace-clearance@1.0.0":
      return buildKicadPcbTraceClearanceSpec(seed);
    case "modelscript/modelica-battery-thermal@1.0.0":
      return buildModelicaBatteryThermalSpec(seed);
    case "modelscript/spice-opamp-gain-stage@1.0.0":
      return buildSpiceOpampGainStageSpec(seed);
    default:
      return getRlvrEnvSpec(envId, seed);
  }
}

export function getPolyglotReferenceSolution(envId: string, seed = 42): string {
  const spec = getPolyglotEnvSpec(envId, seed);
  switch (envId) {
    case "modelscript/sysml2-requirements-allocation@1.0.0": {
      const maxMassKg = spec.parameters["maxMassKg"]!;
      const maxPowerW = spec.parameters["maxPowerW"]!;
      const minThermalMarginC = spec.parameters["minThermalMarginC"]!;
      const minEfficiencyPct = spec.parameters["minEfficiencyPct"]!;
      const mass = Number((maxMassKg * 0.85).toFixed(2));
      const power = Number((maxPowerW * 0.82).toFixed(2));
      const margin = Number((minThermalMarginC + 4.0).toFixed(2));
      const eff = Number(Math.min(98.5, minEfficiencyPct + 3.0).toFixed(2));
      return `package SpacecraftPowerAllocation {
  requirement def SystemBudget {
    doc /* Mass <= ${maxMassKg} kg, Power <= ${maxPowerW} W, Margin >= ${minThermalMarginC} C, Eff >= ${minEfficiencyPct}% */
  }
  part def AvionicsSubsystem {
    attribute subsystem_mass_kg = ${mass};
    attribute bus_power_w = ${power};
    attribute thermal_margin_c = ${margin};
    attribute efficiency_pct = ${eff};
  }
}
`;
    }
    case "modelscript/epanet-water-pressure@1.0.0": {
      const resHeadM = spec.parameters["resHeadM"]!;
      const nodeElevM = spec.parameters["nodeElevM"]!;
      const pipeLengthM = spec.parameters["pipeLengthM"]!;
      const flowLps = spec.parameters["flowLps"]!;
      const minPressureM = spec.parameters["minPressureM"]!;
      const minPumpHeadM = spec.parameters["minPumpHeadM"]!;
      const maxPumpHeadM = spec.parameters["maxPumpHeadM"]!;
      const pumpHead = Number(((minPumpHeadM + maxPumpHeadM) * 0.5).toFixed(2));
      const nodePress = Number(Math.min(72.0, minPressureM + 8.0).toFixed(2));
      return `[TITLE]
Municipal Pressurized Water Zone (seed=${seed})

[JUNCTIONS]
;ID       Elev              Demand
J_SOURCE  ${resHeadM}       0.0
J_DEMAND  ${nodeElevM}      ${flowLps}

[PIPES]
;ID       Node1     Node2     Length          Diameter  Roughness
P_MAIN    J_SOURCE  J_DEMAND  ${pipeLengthM}  380       130

[PARAMETERS]
pipe_diameter_mm = 380.0;
pump_head_m = ${pumpHead};
hazen_williams_c = 130.0;
node_pressure_m = ${nodePress};
`;
    }
    case "modelscript/urdf-robot-arm-kinematics@1.0.0": {
      const targetReachM = spec.parameters["targetReachM"]!;
      const maxArmMassKg = spec.parameters["maxArmMassKg"]!;
      const minTorqueNm = spec.parameters["minTorqueNm"]!;
      const l1 = Number((targetReachM * 0.58).toFixed(3));
      const l2 = Number((targetReachM * 0.54).toFixed(3));
      const torque = Number(Math.min(235.0, minTorqueNm + 18.0).toFixed(2));
      const armMass = Number((maxArmMassKg * 0.82).toFixed(2));
      return `<robot name="ManipulatorArm">
  <link name="base_link"/>
  <link name="upper_arm"/>
  <link name="forearm"/>
  <joint name="shoulder_joint" type="revolute">
    <parent link="base_link"/>
    <child link="upper_arm"/>
  </joint>
  <kinematics_params>
    link1_length_m = ${l1};
    link2_length_m = ${l2};
    shoulder_torque_nm = ${torque};
    total_arm_mass_kg = ${armMass};
  </kinematics_params>
</robot>
`;
    }
    case "modelscript/kicad-pcb-trace-clearance@1.0.0": {
      const minWidthMm = spec.parameters["minWidthMm"]!;
      const minClearanceMm = spec.parameters["minClearanceMm"]!;
      const width = Number((minWidthMm + 0.45).toFixed(2));
      const clearance = Number((minClearanceMm + 0.35).toFixed(2));
      return `(kicad_pcb (version 20240108) (generator pcbnew)
  (net 1 net_hv_bus)
  (net 2 net_gnd)
  (rule ipc2221_clearance
    (constraint clearance (min ${clearance}))
  )
)
// Valid IPC-2221 Conductor & Creepage Parameters
trace_width_mm = ${width};
trace_clearance_mm = ${clearance};
copper_weight_oz = 2.0;
via_annular_ring_mm = 0.35;
`;
    }
    case "modelscript/modelica-battery-thermal@1.0.0": {
      const cBat = spec.parameters["C_bat"]!;
      const rBat = spec.parameters["R_bat"]!;
      const wn = 2.0;
      const zeta = 0.95;
      const kp = cBat * (2 * zeta * wn - 1 / (rBat * cBat));
      const ki = cBat * wn * wn;
      return `block BatteryCoolingController
  input Real T_ref;
  input Real T_cell;
  output Real Q_cool;
  parameter Real kp = ${kp.toFixed(4)};
  parameter Real ki = ${ki.toFixed(4)};
  Real ie(start = 0.0);
equation
  der(ie) = T_cell - T_ref;
  Q_cool = kp * (T_cell - T_ref) + ki * ie;
end BatteryCoolingController;
`;
    }
    case "modelscript/spice-opamp-gain-stage@1.0.0": {
      const targetGain = spec.parameters["targetGain"]!;
      const rg = 10_000;
      const rf = rg * (targetGain - 1);
      return `* Valid Non-Inverting Op-Amp Gain Stage Design
.SUBCKT OPAMP_GAIN vin out fb gnd
L_IN vin vin_int 1u
R_IN vin_int gnd 100k
E_AMP out gnd vin_int fb 1000
R_F out fb ${rf.toFixed(2)}
R_G fb gnd ${rg}
C_OUT out gnd 10u
.ENDS OPAMP_GAIN
`;
    }
    default:
      return getRlvrReferenceSolution(envId, seed);
  }
}

const TASKS_PER_FAMILY = 25;

function splitForIndex(idx: number): RlvrBenchmarkSplit {
  if (idx < 15) return "train";
  if (idx < 20) return "val";
  return "sealed_test";
}

function difficultyForIndex(idx: number): RlvrDifficultyTier {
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

const POLYGLOT_TASK_CATALOG: readonly RlvrBenchmarkTaskMeta[] = (() => {
  const tasks: RlvrBenchmarkTaskMeta[] = [];
  for (let polyIdx = 0; polyIdx < POLYGLOT_BENCHMARK_FAMILIES.length; polyIdx++) {
    const fam = POLYGLOT_BENCHMARK_FAMILIES[polyIdx]!;
    const famOffset = 10 + polyIdx;
    for (let taskIdx = 0; taskIdx < TASKS_PER_FAMILY; taskIdx++) {
      const split = splitForIndex(taskIdx);
      const difficulty = difficultyForIndex(taskIdx);
      const seed = 1000 + famOffset * 100 + (taskIdx + 1);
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

/**
 * Lists the 150 polyglot benchmark tasks (6 families × 25 tasks), optionally filtered.
 */
export function listPolyglotBenchmarkTasks(filter?: RlvrBenchmarkFilter): RlvrBenchmarkTaskMeta[] {
  const out: RlvrBenchmarkTaskMeta[] = [];
  for (const task of POLYGLOT_TASK_CATALOG) {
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
 * Lists all 400 benchmark tasks (250 v1.0 tasks + 150 polyglot tasks across 16 families),
 * optionally filtered.
 */
export function listAllBenchmarkTasks(filter?: RlvrBenchmarkFilter): RlvrBenchmarkTaskMeta[] {
  return [...listBenchmarkTasks(filter), ...listPolyglotBenchmarkTasks(filter)];
}
