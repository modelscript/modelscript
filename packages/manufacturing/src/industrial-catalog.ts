// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ModelScriptManifest } from "@modelscript/runtime";
import type { MachineFootprintSpec } from "./factory/layout-types.js";
import { REFERENCE_MATERIALS, REFERENCE_TOOLS, REFERENCE_UMPS } from "./reference-catalog.js";

/** Specification for a concrete industrial vendor machine/tool catalog entry. */
export interface IndustrialMachineSpec {
  packageName: string;
  vendor: string;
  model: string;
  description: string;
  provides: string[];
  targets: Array<"gcode" | "step-nc" | "plcopen" | "urdf" | "ros2" | "qif" | "aasx">;
  envelopeMm: [number, number, number];
  toleranceMm: number;
  roughnessRaUm: number;
  powerKw: number;
  maxTempK?: number | undefined;
  maxSpindleRpm?: number | undefined;
  capexUsd: number;
  hourlyRateUsd: number;
  footprintMm: [number, number, number];
  operatorClearanceMm: number;
  maintenanceClearanceMm: number;
  qualifiedMaterials: string[];
  compressedAirLpm?: number | undefined;
  exhaustCfm?: number | undefined;
  inertGas?: boolean | undefined;
  urdfAssetUri?: string | undefined;
  extraMetrics?: Record<string, number> | undefined;
}

const EXPANDED_UMPS: readonly ModelScriptManifest[] = [
  REFERENCE_UMPS.cnc3AxisMilling,
  {
    name: "@mfg-process/cnc-5axis-milling",
    version: "0.1.0",
    description: "5-axis simultaneous CNC contouring and impeller milling unit manufacturing process",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "ump",
      taxonomy: ["DIN8580:3.2", "ISO14649:Milling", "ISO14649:5AxisMilling"],
      provides: ["MaterialRemoval.Milling", "MultiAxisContouring", "SurfaceFinish.Ra"],
      requires: {
        workpieceMaterial: {
          kind: "material",
          traits: ["FlowStress.JohnsonCook", "ThermalConductivity"],
        },
        machineTool: {
          kind: "tool",
          traits: ["EndMillGeometry", "SpindleEnvelope", "FiveAxisKinematics"],
          constraints: {
            maxSpindleRpm: { min: 10000, unit: "rpm" },
          },
        },
      },
      envelope: {
        toleranceMinMm: 0.004,
        roughnessMinUm: 0.3,
      },
      fidelities: {
        "L0-dae": "./models/cnc_5axis_l0.mo",
        "L1-cosim": "./models/cnc_5axis_cosim.ssp",
      },
      targets: ["gcode", "step-nc", "qif"],
      qualification: {
        standards: ["AS9100", "ISO10791"],
        certified: true,
      },
    },
  },
  {
    name: "@mfg-process/cnc-turning-millturn",
    version: "0.1.0",
    description: "Multi-tasking CNC turning and live-tooling mill-turn unit manufacturing process",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "ump",
      taxonomy: ["DIN8580:3.2.1", "ISO14649:Turning", "ISO14649:MillTurn"],
      provides: ["MaterialRemoval.Turning", "LiveToolMilling", "SurfaceFinish.Ra"],
      requires: {
        workpieceMaterial: {
          kind: "material",
          traits: ["FlowStress.JohnsonCook", "ThermalConductivity"],
        },
        turningCenter: {
          kind: "tool",
          traits: ["TurningSpindleEnvelope", "LiveToolingEnvelope"],
          constraints: {
            maxPowerKw: { min: 15, unit: "kW" },
          },
        },
      },
      envelope: {
        toleranceMinMm: 0.004,
        roughnessMinUm: 0.3,
      },
      fidelities: {
        "L0-dae": "./models/cnc_turning_l0.mo",
        "L1-cosim": "./models/cnc_turning_cosim.ssp",
      },
      targets: ["gcode", "step-nc", "qif"],
      qualification: {
        standards: ["AS9100", "ISO13041"],
        certified: true,
      },
    },
  },
  {
    name: "@mfg-process/wire-edm",
    version: "0.1.0",
    description: "Submerged precision wire electrical discharge machining (WEDM) unit process",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "ump",
      taxonomy: ["DIN8580:3.4", "ISO14649:WireEDM"],
      provides: ["MaterialRemoval.WireEDM", "PrecisionContourCut", "SurfaceFinish.Ra"],
      requires: {
        workpieceMaterial: {
          kind: "material",
          traits: ["ElectricalConductivity", "ThermalConductivity"],
        },
        edmMachine: {
          kind: "tool",
          traits: ["WireEdmSparkEnvelope", "DielectricFlushing"],
          constraints: {
            toleranceMinMm: { max: 0.005, unit: "mm" },
          },
        },
      },
      envelope: {
        toleranceMinMm: 0.002,
        roughnessMinUm: 0.15,
      },
      fidelities: {
        "L0-dae": "./models/wire_edm_l0.mo",
      },
      targets: ["gcode", "qif"],
      qualification: {
        standards: ["AS9100"],
        certified: true,
      },
    },
  },
  {
    name: "@mfg-process/surface-grinding",
    version: "0.1.0",
    description: "Precision CNC surface and cylindrical abrasive grinding unit manufacturing process",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "ump",
      taxonomy: ["DIN8580:3.3", "ISO14649:Grinding"],
      provides: ["MaterialRemoval.Grinding", "UltraFineFinish.Ra"],
      requires: {
        workpieceMaterial: {
          kind: "material",
          traits: ["FlowStress.JohnsonCook", "ThermalConductivity"],
        },
        grinder: {
          kind: "tool",
          traits: ["GrindingWheelEnvelope", "PrecisionCoolant"],
          constraints: {
            roughnessMinUm: { max: 0.2, unit: "um" },
          },
        },
      },
      envelope: {
        toleranceMinMm: 0.0015,
        roughnessMinUm: 0.08,
      },
      fidelities: {
        "L0-dae": "./models/surface_grinding_l0.mo",
      },
      targets: ["gcode", "qif"],
      qualification: {
        standards: ["AS9100", "IATF16949"],
        certified: true,
      },
    },
  },
  REFERENCE_UMPS.lpbfAdditive,
  {
    name: "@mfg-process/ded-additive",
    version: "0.1.0",
    description: "Directed Energy Deposition (DED) blown-powder laser metal additive & repair process",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "ump",
      taxonomy: ["DIN8580:1.1.2", "ISO52900:DED-LB"],
      provides: ["DirectedEnergyDeposition", "CladdingAndRepair", "ResidualStressField"],
      requires: {
        feedstockMaterial: {
          kind: "material",
          traits: ["PowderBedAbsorptivity", "MeltPoolThermodynamics"],
        },
        dedMachine: {
          kind: "tool",
          traits: ["DirectedEnergyLaserEnvelope", "MultiAxisDepositionHead"],
          constraints: {
            maxPowerKw: { min: 1.0, unit: "kW" },
          },
        },
      },
      envelope: {
        toleranceMinMm: 0.15,
        roughnessMinUm: 12.5,
      },
      fidelities: {
        "L0-dae": "./models/ded_l0.mo",
        "L2-continuum": "./models/ded_thermal.fea",
      },
      targets: ["gcode", "qif", "aasx"],
      qualification: {
        standards: ["AMS7004", "NASA-STD-6030"],
        certified: true,
      },
    },
  },
  REFERENCE_UMPS.vacuumHeatTreat,
  REFERENCE_UMPS.injectionMolding,
  REFERENCE_UMPS.sheetMetalStamping,
  REFERENCE_UMPS.smtReflowSoldering,
  {
    name: "@mfg-process/robotic-laser-welding",
    version: "0.1.0",
    description: "6-axis robotic fiber-laser keyhole and seam welding unit manufacturing process",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "ump",
      taxonomy: ["DIN8580:4.5", "ISO15614:LaserWelding"],
      provides: ["KeyholeLaserJoining", "HermeticSeamWeld", "ThermalDistortionControl"],
      requires: {
        workpieceMaterial: {
          kind: "material",
          traits: ["ThermalConductivity", "PhaseTransformationKinetics"],
        },
        laserWeldingCell: {
          kind: "tool",
          traits: ["LaserWeldingOptics", "ArticulatedRobotKinematics"],
          constraints: {
            maxPowerKw: { min: 4.0, unit: "kW" },
          },
        },
      },
      envelope: {
        toleranceMinMm: 0.05,
        roughnessMinUm: 1.8,
      },
      fidelities: {
        "L0-dae": "./models/laser_weld_l0.mo",
        "L1-cosim": "./models/laser_weld_cosim.ssp",
      },
      targets: ["plcopen", "ros2", "qif", "aasx"],
      qualification: {
        standards: ["ISO13919", "IATF16949"],
        certified: true,
      },
    },
  },
];

function makeMetalMaterial(spec: {
  name: string;
  description: string;
  provides: string[];
  maxTempK: number;
  densityKgM3: number;
  machinabilityIndex: number;
  yieldStrengthMpa?: number | undefined;
  utsMpa?: number | undefined;
  elasticModulusGpa?: number | undefined;
  thermalConductivityWmK?: number | undefined;
}): ModelScriptManifest {
  const metrics: Record<string, number> = {
    densityKgM3: spec.densityKgM3,
    machinabilityIndex: spec.machinabilityIndex,
  };
  if (spec.yieldStrengthMpa !== undefined) metrics["yieldStrengthMpa"] = spec.yieldStrengthMpa;
  if (spec.utsMpa !== undefined) metrics["utsMpa"] = spec.utsMpa;
  if (spec.elasticModulusGpa !== undefined) metrics["elasticModulusGpa"] = spec.elasticModulusGpa;
  if (spec.thermalConductivityWmK !== undefined) {
    metrics["thermalConductivityWmK"] = spec.thermalConductivityWmK;
  }

  return {
    name: spec.name,
    version: "0.1.0",
    description: spec.description,
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "material",
      provides: spec.provides,
      envelope: {
        maxTempK: spec.maxTempK,
        metrics,
      },
    },
  };
}

function makePolymerMaterial(spec: {
  name: string;
  description: string;
  provides: string[];
  maxTempK: number;
  densityKgM3: number;
  meltTempK: number;
  moldTempK: number;
  shrinkageFraction: number;
}): ModelScriptManifest {
  return {
    name: spec.name,
    version: "0.1.0",
    description: spec.description,
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "material",
      provides: spec.provides,
      envelope: {
        maxTempK: spec.maxTempK,
        metrics: {
          densityKgM3: spec.densityKgM3,
          meltTempK: spec.meltTempK,
          moldTempK: spec.moldTempK,
          shrinkageFraction: spec.shrinkageFraction,
        },
      },
    },
  };
}

const EXPANDED_MATERIALS: readonly ModelScriptManifest[] = [
  {
    ...REFERENCE_MATERIALS.ti6Al4V,
    manufacturing: {
      ...REFERENCE_MATERIALS.ti6Al4V.manufacturing!,
      provides: [...(REFERENCE_MATERIALS.ti6Al4V.manufacturing?.provides ?? []), "ElectricalConductivity"],
    },
  },
  {
    ...REFERENCE_MATERIALS.al7075T6,
    manufacturing: {
      ...REFERENCE_MATERIALS.al7075T6.manufacturing!,
      provides: [...(REFERENCE_MATERIALS.al7075T6.manufacturing?.provides ?? []), "ElectricalConductivity"],
    },
  },
  makeMetalMaterial({
    name: "@mfg-material/al-6061-t6",
    description: "Aluminum 6061-T6 structural wrought and sheet alloy constitutive & thermal package",
    provides: [
      "FlowStress.JohnsonCook",
      "FlowStress.Hollomon",
      "FormingLimitCurve",
      "ThermalConductivity",
      "ElectricalConductivity",
      "PhaseTransformationKinetics",
      "PowderBedAbsorptivity",
      "MeltPoolThermodynamics",
    ],
    maxTempK: 855,
    densityKgM3: 2700,
    machinabilityIndex: 0.92,
    yieldStrengthMpa: 276,
    utsMpa: 310,
    elasticModulusGpa: 68.9,
    thermalConductivityWmK: 167,
  }),
  {
    ...REFERENCE_MATERIALS.al5052H32,
    manufacturing: {
      ...REFERENCE_MATERIALS.al5052H32.manufacturing!,
      provides: [...(REFERENCE_MATERIALS.al5052H32.manufacturing?.provides ?? []), "ElectricalConductivity"],
    },
  },
  {
    ...REFERENCE_MATERIALS.in718,
    manufacturing: {
      ...REFERENCE_MATERIALS.in718.manufacturing!,
      provides: [...(REFERENCE_MATERIALS.in718.manufacturing?.provides ?? []), "ElectricalConductivity"],
    },
  },
  makeMetalMaterial({
    name: "@mfg-material/ss-316l",
    description: "AISI 316L austenitic stainless steel (bar, sheet, and LPBF powder) package",
    provides: [
      "FlowStress.JohnsonCook",
      "FlowStress.Hollomon",
      "FormingLimitCurve",
      "ThermalConductivity",
      "ElectricalConductivity",
      "PowderBedAbsorptivity",
      "MeltPoolThermodynamics",
      "PhaseTransformationKinetics",
    ],
    maxTempK: 1673,
    densityKgM3: 7990,
    machinabilityIndex: 0.45,
    yieldStrengthMpa: 290,
    utsMpa: 580,
    elasticModulusGpa: 193,
    thermalConductivityWmK: 16.2,
  }),
  makeMetalMaterial({
    name: "@mfg-material/ss-17-4ph",
    description: "17-4PH (AMS 5643 / H900) precipitation-hardening stainless steel package",
    provides: [
      "FlowStress.JohnsonCook",
      "ThermalConductivity",
      "ElectricalConductivity",
      "PowderBedAbsorptivity",
      "MeltPoolThermodynamics",
      "PhaseTransformationKinetics",
    ],
    maxTempK: 1678,
    densityKgM3: 7780,
    machinabilityIndex: 0.42,
    yieldStrengthMpa: 1170,
    utsMpa: 1310,
    elasticModulusGpa: 196,
    thermalConductivityWmK: 18.4,
  }),
  makeMetalMaterial({
    name: "@mfg-material/steel-4140",
    description: "AISI 4140 chromium-molybdenum alloy steel constitutive & heat-treat package",
    provides: [
      "FlowStress.JohnsonCook",
      "FlowStress.Hollomon",
      "FormingLimitCurve",
      "ThermalConductivity",
      "ElectricalConductivity",
      "PhaseTransformationKinetics",
    ],
    maxTempK: 1690,
    densityKgM3: 7850,
    machinabilityIndex: 0.65,
    yieldStrengthMpa: 655,
    utsMpa: 1020,
    elasticModulusGpa: 205,
    thermalConductivityWmK: 42.6,
  }),
  makeMetalMaterial({
    name: "@mfg-material/tool-steel-d2",
    description: "AISI D2 high-carbon high-chromium cold-work die & tool steel package",
    provides: [
      "FlowStress.JohnsonCook",
      "ThermalConductivity",
      "ElectricalConductivity",
      "PhaseTransformationKinetics",
    ],
    maxTempK: 1695,
    densityKgM3: 7700,
    machinabilityIndex: 0.3,
    yieldStrengthMpa: 1450,
    utsMpa: 1750,
    elasticModulusGpa: 210,
    thermalConductivityWmK: 20.0,
  }),
  makeMetalMaterial({
    name: "@mfg-material/copper-c110",
    description: "C11000 Electrolytic Tough Pitch (ETP) high-conductivity copper package",
    provides: [
      "FlowStress.JohnsonCook",
      "FlowStress.Hollomon",
      "FormingLimitCurve",
      "ThermalConductivity",
      "ElectricalConductivity",
    ],
    maxTempK: 1356,
    densityKgM3: 8940,
    machinabilityIndex: 0.48,
    yieldStrengthMpa: 210,
    utsMpa: 260,
    elasticModulusGpa: 117,
    thermalConductivityWmK: 391,
  }),
  makeMetalMaterial({
    name: "@mfg-material/brass-c360",
    description: "C36000 Free-Machining Brass alloy constitutive & thermal package",
    provides: [
      "FlowStress.JohnsonCook",
      "FlowStress.Hollomon",
      "FormingLimitCurve",
      "ThermalConductivity",
      "ElectricalConductivity",
    ],
    maxTempK: 1173,
    densityKgM3: 8500,
    machinabilityIndex: 1.0,
    yieldStrengthMpa: 310,
    utsMpa: 400,
    elasticModulusGpa: 97,
    thermalConductivityWmK: 115,
  }),
  makeMetalMaterial({
    name: "@mfg-material/az91d-magnesium",
    description: "AZ91D lightweight magnesium-aluminum structural alloy package",
    provides: [
      "FlowStress.JohnsonCook",
      "ThermalConductivity",
      "ElectricalConductivity",
      "PhaseTransformationKinetics",
    ],
    maxTempK: 868,
    densityKgM3: 1810,
    machinabilityIndex: 0.95,
    yieldStrengthMpa: 160,
    utsMpa: 230,
    elasticModulusGpa: 45,
    thermalConductivityWmK: 72.7,
  }),
  REFERENCE_MATERIALS.peek450g,
  makePolymerMaterial({
    name: "@mfg-material/ultem-9085",
    description: "SABIC Ultem 9085 PEI aerospace FST high-temperature thermoplastic",
    provides: ["MeltViscosity.CrossWLF", "ThermalConductivity", "GlassTransitionKinetics"],
    maxTempK: 653,
    densityKgM3: 1340,
    meltTempK: 643,
    moldTempK: 423,
    shrinkageFraction: 0.007,
  }),
  makePolymerMaterial({
    name: "@mfg-material/pa12",
    description: "Polyamide 12 (Nylon 12) chemical-resistant engineering thermoplastic",
    provides: ["MeltViscosity.CrossWLF", "ThermalConductivity", "CrystallizationKinetics"],
    maxTempK: 523,
    densityKgM3: 1010,
    meltTempK: 483,
    moldTempK: 343,
    shrinkageFraction: 0.015,
  }),
  makePolymerMaterial({
    name: "@mfg-material/abs",
    description: "Acrylonitrile Butadiene Styrene (ABS) high-impact injection molding resin",
    provides: ["MeltViscosity.CrossWLF", "ThermalConductivity", "GlassTransitionKinetics"],
    maxTempK: 518,
    densityKgM3: 1050,
    meltTempK: 503,
    moldTempK: 333,
    shrinkageFraction: 0.006,
  }),
  makePolymerMaterial({
    name: "@mfg-material/polycarbonate",
    description: "Optical & impact-grade Polycarbonate (PC) amorphous thermoplastic",
    provides: ["MeltViscosity.CrossWLF", "ThermalConductivity", "GlassTransitionKinetics"],
    maxTempK: 573,
    densityKgM3: 1200,
    meltTempK: 563,
    moldTempK: 363,
    shrinkageFraction: 0.006,
  }),
  makePolymerMaterial({
    name: "@mfg-material/pom-delrin",
    description: "Polyoxymethylene (POM / Delrin acetal homopolymer) precision gear & bushing resin",
    provides: ["MeltViscosity.CrossWLF", "ThermalConductivity", "CrystallizationKinetics"],
    maxTempK: 493,
    densityKgM3: 1410,
    meltTempK: 478,
    moldTempK: 363,
    shrinkageFraction: 0.02,
  }),
  {
    ...REFERENCE_MATERIALS.sac305SolderPaste,
    description: "FR4 Tg170 PCB substrate with SAC305 (Sn96.5/Ag3.0/Cu0.5) lead-free solder paste",
  },
  {
    name: "@mfg-material/cfrp-prepreg",
    version: "0.1.0",
    description: "T800/Epoxy aerospace CFRP unidirectional prepreg laminate package",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "material",
      provides: ["FlowStress.JohnsonCook", "AnisotropicCompositeStiffness", "CureKinetics", "ThermalConductivity"],
      envelope: {
        maxTempK: 453,
        metrics: {
          densityKgM3: 1580,
          machinabilityIndex: 0.4,
          elasticModulusGpa: 162,
        },
      },
    },
  },
];

const METAL_CNC_QUALIFIED = [
  "@mfg-material/ti-6al-4v",
  "@mfg-material/al-7075-t6",
  "@mfg-material/al-6061-t6",
  "@mfg-material/al-5052-h32",
  "@mfg-material/in718",
  "@mfg-material/ss-316l",
  "@mfg-material/ss-17-4ph",
  "@mfg-material/steel-4140",
  "@mfg-material/tool-steel-d2",
  "@mfg-material/copper-c110",
  "@mfg-material/brass-c360",
  "@mfg-material/az91d-magnesium",
  "@mfg-material/cfrp-prepreg",
];

const POLYMER_QUALIFIED = [
  "@mfg-material/peek-450g",
  "@mfg-material/ultem-9085",
  "@mfg-material/pa12",
  "@mfg-material/abs",
  "@mfg-material/polycarbonate",
  "@mfg-material/pom-delrin",
];

const LPBF_POWDER_QUALIFIED = [
  "@mfg-material/ti-6al-4v",
  "@mfg-material/in718",
  "@mfg-material/ss-316l",
  "@mfg-material/ss-17-4ph",
  "@mfg-material/al-6061-t6",
];

const HEAT_TREAT_QUALIFIED = [
  "@mfg-material/ti-6al-4v",
  "@mfg-material/in718",
  "@mfg-material/ss-316l",
  "@mfg-material/ss-17-4ph",
  "@mfg-material/steel-4140",
  "@mfg-material/tool-steel-d2",
  "@mfg-material/al-7075-t6",
  "@mfg-material/al-6061-t6",
];

const SHEET_FORMING_QUALIFIED = [
  "@mfg-material/al-5052-h32",
  "@mfg-material/al-6061-t6",
  "@mfg-material/ss-316l",
  "@mfg-material/steel-4140",
  "@mfg-material/copper-c110",
  "@mfg-material/brass-c360",
];

const INDUSTRIAL_MACHINE_SPECS: readonly IndustrialMachineSpec[] = [
  {
    packageName: "@mfg-tool/dmg-mori-dmu50-5axis",
    vendor: "DMG MORI",
    model: "DMU 50 3rd Generation",
    description: "DMG MORI DMU 50 5-axis simultaneous vertical machining center (20,000 rpm)",
    provides: ["EndMillGeometry", "SpindleEnvelope", "FiveAxisKinematics", "TaylorWearModel"],
    targets: ["gcode", "step-nc"],
    envelopeMm: [500, 450, 400],
    toleranceMm: 0.004,
    roughnessRaUm: 0.3,
    powerKw: 35,
    maxSpindleRpm: 20000,
    capexUsd: 285000,
    hourlyRateUsd: 115,
    footprintMm: [2650, 2400, 2650],
    operatorClearanceMm: 1200,
    maintenanceClearanceMm: 600,
    qualifiedMaterials: METAL_CNC_QUALIFIED,
    compressedAirLpm: 280,
  },
  {
    packageName: "@mfg-tool/mazak-variaxis-i600",
    vendor: "Mazak",
    model: "VARIAXIS i-600",
    description: "Mazak VARIAXIS i-600 5-axis multi-surface simultaneous machining center",
    provides: ["EndMillGeometry", "SpindleEnvelope", "FiveAxisKinematics", "TaylorWearModel"],
    targets: ["gcode", "step-nc"],
    envelopeMm: [600, 510, 510],
    toleranceMm: 0.005,
    roughnessRaUm: 0.35,
    powerKw: 38,
    maxSpindleRpm: 18000,
    capexUsd: 340000,
    hourlyRateUsd: 125,
    footprintMm: [3100, 2800, 2900],
    operatorClearanceMm: 1200,
    maintenanceClearanceMm: 700,
    qualifiedMaterials: METAL_CNC_QUALIFIED,
    compressedAirLpm: 300,
  },
  {
    packageName: REFERENCE_TOOLS.haasVf2Carbide10mm.name,
    vendor: "Haas",
    model: "VF-2",
    description: REFERENCE_TOOLS.haasVf2Carbide10mm.description ?? "Haas VF-2 3-axis VMC",
    provides: ["EndMillGeometry", "SpindleEnvelope", "TaylorWearModel"],
    targets: ["gcode", "step-nc"],
    envelopeMm: [762, 406, 508],
    toleranceMm: 0.005,
    roughnessRaUm: 0.4,
    powerKw: 22.4,
    maxSpindleRpm: 8100,
    capexUsd: 78000,
    hourlyRateUsd: 65,
    footprintMm: [2400, 2100, 2600],
    operatorClearanceMm: 1100,
    maintenanceClearanceMm: 600,
    qualifiedMaterials: [
      "@mfg-material/al-7075-t6",
      "@mfg-material/al-6061-t6",
      "@mfg-material/ti-6al-4v",
      "@mfg-material/brass-c360",
      "@mfg-material/az91d-magnesium",
    ],
    compressedAirLpm: 220,
    urdfAssetUri: "package://mfg_tools/haas_vf2.urdf",
  },
  {
    packageName: "@mfg-tool/makino-a51nx-hmc",
    vendor: "Makino",
    model: "a51nx",
    description: "Makino a51nx high-rigidity 4/5-axis horizontal machining center with 14,000 rpm spindle",
    provides: [
      "EndMillGeometry",
      "SpindleEnvelope",
      "FiveAxisKinematics",
      "TaylorWearModel",
      "CoordinateMetrologyProbe",
    ],
    targets: ["gcode", "step-nc", "qif"],
    envelopeMm: [560, 640, 640],
    toleranceMm: 0.003,
    roughnessRaUm: 0.25,
    powerKw: 42,
    maxSpindleRpm: 14000,
    capexUsd: 395000,
    hourlyRateUsd: 135,
    footprintMm: [2950, 4200, 2850],
    operatorClearanceMm: 1200,
    maintenanceClearanceMm: 750,
    qualifiedMaterials: METAL_CNC_QUALIFIED,
    compressedAirLpm: 350,
  },
  {
    packageName: "@mfg-tool/hermle-c400-5axis",
    vendor: "Hermle",
    model: "C 400 U",
    description: "Hermle C 400 ultra-precision 5-axis gantry milling center with Renishaw OMP400 probe",
    provides: [
      "EndMillGeometry",
      "SpindleEnvelope",
      "FiveAxisKinematics",
      "TaylorWearModel",
      "CoordinateMetrologyProbe",
    ],
    targets: ["gcode", "step-nc", "qif"],
    envelopeMm: [850, 700, 500],
    toleranceMm: 0.0025,
    roughnessRaUm: 0.2,
    powerKw: 32,
    maxSpindleRpm: 18000,
    capexUsd: 460000,
    hourlyRateUsd: 150,
    footprintMm: [2900, 3200, 2950],
    operatorClearanceMm: 1200,
    maintenanceClearanceMm: 700,
    qualifiedMaterials: METAL_CNC_QUALIFIED,
    compressedAirLpm: 320,
  },
  {
    packageName: "@mfg-tool/okuma-multus-u3000",
    vendor: "Okuma",
    model: "MULTUS U3000",
    description: "Okuma MULTUS U3000 multi-tasking CNC turning & B-axis mill-turn center",
    provides: ["TurningSpindleEnvelope", "LiveToolingEnvelope", "EndMillGeometry", "SpindleEnvelope"],
    targets: ["gcode", "step-nc"],
    envelopeMm: [650, 650, 1500],
    toleranceMm: 0.004,
    roughnessRaUm: 0.3,
    powerKw: 36,
    maxSpindleRpm: 12000,
    capexUsd: 410000,
    hourlyRateUsd: 140,
    footprintMm: [4100, 2450, 2600],
    operatorClearanceMm: 1200,
    maintenanceClearanceMm: 700,
    qualifiedMaterials: METAL_CNC_QUALIFIED,
    compressedAirLpm: 260,
  },
  {
    packageName: "@mfg-tool/mitsubishi-mv1200r-wedm",
    vendor: "Mitsubishi EDM",
    model: "MV1200R",
    description: "Mitsubishi EDM MV1200R tubular linear-motor submerged wire EDM system",
    provides: ["WireEdmSparkEnvelope", "DielectricFlushing"],
    targets: ["gcode"],
    envelopeMm: [400, 300, 220],
    toleranceMm: 0.002,
    roughnessRaUm: 0.15,
    powerKw: 13.5,
    capexUsd: 165000,
    hourlyRateUsd: 85,
    footprintMm: [2150, 2400, 2100],
    operatorClearanceMm: 1000,
    maintenanceClearanceMm: 600,
    qualifiedMaterials: [
      "@mfg-material/ti-6al-4v",
      "@mfg-material/in718",
      "@mfg-material/ss-316l",
      "@mfg-material/ss-17-4ph",
      "@mfg-material/steel-4140",
      "@mfg-material/tool-steel-d2",
      "@mfg-material/copper-c110",
      "@mfg-material/brass-c360",
      "@mfg-material/al-7075-t6",
      "@mfg-material/al-6061-t6",
    ],
  },
  {
    packageName: "@mfg-tool/studer-s33-grinder",
    vendor: "Studer",
    model: "S33",
    description: "Studer S33 CNC universal precision cylindrical and surface grinding center",
    provides: ["GrindingWheelEnvelope", "PrecisionCoolant"],
    targets: ["gcode"],
    envelopeMm: [1000, 350, 350],
    toleranceMm: 0.0015,
    roughnessRaUm: 0.08,
    powerKw: 18,
    maxSpindleRpm: 9000,
    capexUsd: 320000,
    hourlyRateUsd: 120,
    footprintMm: [2800, 2100, 2150],
    operatorClearanceMm: 1100,
    maintenanceClearanceMm: 600,
    qualifiedMaterials: [
      "@mfg-material/steel-4140",
      "@mfg-material/tool-steel-d2",
      "@mfg-material/ss-316l",
      "@mfg-material/ss-17-4ph",
      "@mfg-material/ti-6al-4v",
      "@mfg-material/in718",
    ],
  },
  {
    packageName: REFERENCE_TOOLS.eosM290Lpbf.name,
    vendor: "EOS",
    model: "M 290",
    description: REFERENCE_TOOLS.eosM290Lpbf.description ?? "EOS M 290 400 W LPBF system",
    provides: ["LaserOpticsEnvelope", "RecoaterKinematics"],
    targets: ["gcode"],
    envelopeMm: [250, 250, 325],
    toleranceMm: 0.04,
    roughnessRaUm: 5.0,
    powerKw: 0.4,
    capexUsd: 680000,
    hourlyRateUsd: 165,
    footprintMm: [2500, 1500, 2190],
    operatorClearanceMm: 1100,
    maintenanceClearanceMm: 600,
    qualifiedMaterials: LPBF_POWDER_QUALIFIED,
    exhaustCfm: 400,
    inertGas: true,
    extraMetrics: { facilityPowerKw: 8.5 },
  },
  {
    packageName: "@mfg-tool/slm-280-twin-lpbf",
    vendor: "SLM Solutions",
    model: "SLM 280 2.0 Twin",
    description: "SLM Solutions SLM 280 2.0 dual-laser (2x700 W) metal LPBF additive system",
    provides: ["LaserOpticsEnvelope", "RecoaterKinematics"],
    targets: ["gcode"],
    envelopeMm: [280, 280, 365],
    toleranceMm: 0.04,
    roughnessRaUm: 5.2,
    powerKw: 1.4,
    capexUsd: 820000,
    hourlyRateUsd: 185,
    footprintMm: [2600, 1450, 2400],
    operatorClearanceMm: 1100,
    maintenanceClearanceMm: 600,
    qualifiedMaterials: LPBF_POWDER_QUALIFIED,
    exhaustCfm: 450,
    inertGas: true,
    extraMetrics: { facilityPowerKw: 11.5 },
  },
  {
    packageName: "@mfg-tool/renishaw-renam-500q-lpbf",
    vendor: "Renishaw",
    model: "RenAM 500Q",
    description: "Renishaw RenAM 500Q quad-laser (4x500 W) high-productivity metal LPBF machine",
    provides: ["LaserOpticsEnvelope", "RecoaterKinematics"],
    targets: ["gcode"],
    envelopeMm: [250, 250, 350],
    toleranceMm: 0.035,
    roughnessRaUm: 4.8,
    powerKw: 2.0,
    capexUsd: 950000,
    hourlyRateUsd: 210,
    footprintMm: [2400, 1750, 2350],
    operatorClearanceMm: 1100,
    maintenanceClearanceMm: 650,
    qualifiedMaterials: LPBF_POWDER_QUALIFIED,
    exhaustCfm: 500,
    inertGas: true,
    extraMetrics: { facilityPowerKw: 14.0 },
  },
  {
    packageName: "@mfg-tool/optomec-lens-850r-ded",
    vendor: "Optomec",
    model: "LENS 850-R",
    description: "Optomec LENS 850-R 5-axis blown-powder Directed Energy Deposition (DED) cell",
    provides: ["DirectedEnergyLaserEnvelope", "MultiAxisDepositionHead"],
    targets: ["gcode"],
    envelopeMm: [900, 1500, 900],
    toleranceMm: 0.15,
    roughnessRaUm: 12.5,
    powerKw: 2.0,
    capexUsd: 540000,
    hourlyRateUsd: 155,
    footprintMm: [3200, 2600, 2800],
    operatorClearanceMm: 1200,
    maintenanceClearanceMm: 700,
    qualifiedMaterials: LPBF_POWDER_QUALIFIED,
    exhaustCfm: 600,
    inertGas: true,
    extraMetrics: { facilityPowerKw: 18.0 },
  },
  {
    packageName: "@mfg-tool/ipsen-titan-h2-furnace",
    vendor: "IPSEN",
    model: "Titan H2",
    description: "IPSEN Titan H2 1315 C horizontal vacuum heat-treatment & stress-relief furnace",
    provides: ["ThermalChamberEnvelope"],
    targets: ["plcopen"],
    envelopeMm: [610, 610, 915],
    toleranceMm: 0.05,
    roughnessRaUm: 1.6,
    powerKw: 135,
    maxTempK: 1588,
    capexUsd: 420000,
    hourlyRateUsd: 95,
    footprintMm: [3400, 2400, 2550],
    operatorClearanceMm: 1200,
    maintenanceClearanceMm: 800,
    qualifiedMaterials: HEAT_TREAT_QUALIFIED,
    inertGas: true,
  },
  {
    packageName: "@mfg-tool/seco-warwick-vector-furnace",
    vendor: "Seco/Warwick",
    model: "Vector 600",
    description: "Seco/Warwick Vector high-pressure gas-quench vacuum heat-treat furnace",
    provides: ["ThermalChamberEnvelope"],
    targets: ["plcopen"],
    envelopeMm: [600, 600, 900],
    toleranceMm: 0.05,
    roughnessRaUm: 1.6,
    powerKw: 150,
    maxTempK: 1573,
    capexUsd: 460000,
    hourlyRateUsd: 105,
    footprintMm: [3600, 2500, 2650],
    operatorClearanceMm: 1200,
    maintenanceClearanceMm: 800,
    qualifiedMaterials: HEAT_TREAT_QUALIFIED,
    inertGas: true,
  },
  {
    packageName: REFERENCE_TOOLS.vacuumFurnace1200c.name,
    vendor: "Reference",
    model: "Vacuum Furnace 1200C",
    description: REFERENCE_TOOLS.vacuumFurnace1200c.description ?? "1200 C vacuum heat-treat furnace",
    provides: ["ThermalChamberEnvelope"],
    targets: ["plcopen"],
    envelopeMm: [600, 600, 900],
    toleranceMm: 0.05,
    roughnessRaUm: 1.6,
    powerKw: 120,
    maxTempK: 1473,
    capexUsd: 350000,
    hourlyRateUsd: 88,
    footprintMm: [3100, 2200, 2400],
    operatorClearanceMm: 1100,
    maintenanceClearanceMm: 700,
    qualifiedMaterials: ["@mfg-material/ti-6al-4v", "@mfg-material/in718", "@mfg-material/ss-316l"],
    inertGas: true,
  },
  {
    packageName: REFERENCE_TOOLS.arburgAllrounder470.name,
    vendor: "Arburg",
    model: "Allrounder 470 A",
    description: REFERENCE_TOOLS.arburgAllrounder470.description ?? "Arburg Allrounder 470 A molding press",
    provides: ["ClampingUnitEnvelope", "InjectionBarrelEnvelope"],
    targets: ["plcopen"],
    envelopeMm: [470, 470, 400],
    toleranceMm: 0.03,
    roughnessRaUm: 0.4,
    powerKw: 42,
    maxTempK: 723,
    capexUsd: 185000,
    hourlyRateUsd: 68,
    footprintMm: [4300, 1500, 2100],
    operatorClearanceMm: 1000,
    maintenanceClearanceMm: 600,
    qualifiedMaterials: POLYMER_QUALIFIED,
    extraMetrics: { maxClampForceKn: 1000 },
  },
  {
    packageName: "@mfg-tool/engel-victory-200-molding",
    vendor: "Engel",
    model: "victory 200",
    description: "Engel victory 200 tie-bar-less electric/servo-hydraulic injection molding press (2000 kN)",
    provides: ["ClampingUnitEnvelope", "InjectionBarrelEnvelope"],
    targets: ["plcopen"],
    envelopeMm: [600, 520, 450],
    toleranceMm: 0.025,
    roughnessRaUm: 0.35,
    powerKw: 48,
    maxTempK: 723,
    capexUsd: 245000,
    hourlyRateUsd: 78,
    footprintMm: [4900, 1650, 2200],
    operatorClearanceMm: 1100,
    maintenanceClearanceMm: 600,
    qualifiedMaterials: POLYMER_QUALIFIED,
    extraMetrics: { maxClampForceKn: 2000 },
  },
  {
    packageName: "@mfg-tool/amada-eg-6013-servo-press",
    vendor: "Amada",
    model: "EG-6013",
    description: "Amada EG-6013 dual-servo electric precision sheet-metal forming press brake",
    provides: ["ServoRamKinematics", "DieCushionEnvelope"],
    targets: ["plcopen"],
    envelopeMm: [1300, 400, 350],
    toleranceMm: 0.05,
    roughnessRaUm: 0.8,
    powerKw: 45,
    capexUsd: 195000,
    hourlyRateUsd: 72,
    footprintMm: [2600, 1950, 2350],
    operatorClearanceMm: 1200,
    maintenanceClearanceMm: 600,
    qualifiedMaterials: SHEET_FORMING_QUALIFIED,
    extraMetrics: { maxPressForceKn: 600 },
  },
  {
    packageName: "@mfg-tool/trumpf-trulaser-cell-3000",
    vendor: "Trumpf",
    model: "TruLaser Cell 3000",
    description: "Trumpf TruLaser Cell 3000 5-axis fiber-laser cutting and welding cell",
    provides: ["LaserWeldingOptics", "ArticulatedRobotKinematics"],
    targets: ["gcode", "plcopen"],
    envelopeMm: [800, 600, 400],
    toleranceMm: 0.02,
    roughnessRaUm: 1.2,
    powerKw: 18,
    capexUsd: 490000,
    hourlyRateUsd: 145,
    footprintMm: [3200, 2800, 2600],
    operatorClearanceMm: 1200,
    maintenanceClearanceMm: 700,
    qualifiedMaterials: [
      "@mfg-material/ti-6al-4v",
      "@mfg-material/in718",
      "@mfg-material/ss-316l",
      "@mfg-material/ss-17-4ph",
      "@mfg-material/al-6061-t6",
      "@mfg-material/al-5052-h32",
      "@mfg-material/steel-4140",
    ],
    inertGas: true,
  },
  {
    packageName: REFERENCE_TOOLS.schulerServoPress200t.name,
    vendor: "Schuler",
    model: "MSD2 200T",
    description: REFERENCE_TOOLS.schulerServoPress200t.description ?? "Schuler 200T servo stamping press",
    provides: ["ServoRamKinematics", "DieCushionEnvelope"],
    targets: ["plcopen"],
    envelopeMm: [1500, 1000, 500],
    toleranceMm: 0.05,
    roughnessRaUm: 0.8,
    powerKw: 85,
    capexUsd: 520000,
    hourlyRateUsd: 130,
    footprintMm: [3500, 2400, 3800],
    operatorClearanceMm: 1300,
    maintenanceClearanceMm: 800,
    qualifiedMaterials: SHEET_FORMING_QUALIFIED,
    compressedAirLpm: 350,
    extraMetrics: { maxPressForceKn: 2000 },
  },
  {
    packageName: REFERENCE_TOOLS.heller1913ReflowOven.name,
    vendor: "Heller",
    model: "1913 MK5",
    description: REFERENCE_TOOLS.heller1913ReflowOven.description ?? "Heller 1913 MK5 reflow oven",
    provides: ["ConvectionThermalZones"],
    targets: ["plcopen"],
    envelopeMm: [500, 450, 50],
    toleranceMm: 0.05,
    roughnessRaUm: 1.6,
    powerKw: 28,
    maxTempK: 623,
    capexUsd: 115000,
    hourlyRateUsd: 52,
    footprintMm: [4200, 1450, 1550],
    operatorClearanceMm: 900,
    maintenanceClearanceMm: 600,
    qualifiedMaterials: ["@mfg-material/sac305-solder-paste"],
    exhaustCfm: 350,
    inertGas: true,
  },
  {
    packageName: "@mfg-tool/asmpt-siplace-sx2-smt",
    vendor: "ASMPT",
    model: "SIPLACE SX2",
    description: "ASMPT SIPLACE SX2 high-speed SMT component placement and inline soldering module",
    provides: ["ConvectionThermalZones", "SmtPlacementEnvelope"],
    targets: ["plcopen"],
    envelopeMm: [550, 460, 40],
    toleranceMm: 0.022,
    roughnessRaUm: 1.2,
    powerKw: 14,
    maxTempK: 600,
    capexUsd: 380000,
    hourlyRateUsd: 95,
    footprintMm: [2500, 1900, 1650],
    operatorClearanceMm: 1000,
    maintenanceClearanceMm: 600,
    qualifiedMaterials: ["@mfg-material/sac305-solder-paste"],
    compressedAirLpm: 180,
  },
  {
    packageName: "@mfg-tool/fuji-nxt-iii-smt",
    vendor: "Fuji",
    model: "NXT III",
    description: "Fuji NXT III modular high-precision SMT placement and reflow assembly cell",
    provides: ["ConvectionThermalZones", "SmtPlacementEnvelope"],
    targets: ["plcopen"],
    envelopeMm: [534, 510, 40],
    toleranceMm: 0.025,
    roughnessRaUm: 1.2,
    powerKw: 12,
    maxTempK: 600,
    capexUsd: 360000,
    hourlyRateUsd: 90,
    footprintMm: [2400, 1850, 1600],
    operatorClearanceMm: 1000,
    maintenanceClearanceMm: 600,
    qualifiedMaterials: ["@mfg-material/sac305-solder-paste"],
    compressedAirLpm: 160,
  },
  {
    packageName: "@mfg-tool/kuka-kr60-laser-weld",
    vendor: "KUKA",
    model: "KR 60 L30",
    description: "KUKA KR 60 L30 6-axis industrial robotic fiber-laser welding & assembly cell",
    provides: ["LaserWeldingOptics", "ArticulatedRobotKinematics", "AssemblyTorqueEnvelope"],
    targets: ["plcopen", "urdf", "ros2"],
    envelopeMm: [2000, 2000, 1200],
    toleranceMm: 0.06,
    roughnessRaUm: 2.0,
    powerKw: 16,
    capexUsd: 265000,
    hourlyRateUsd: 88,
    footprintMm: [3000, 2600, 2500],
    operatorClearanceMm: 1200,
    maintenanceClearanceMm: 700,
    qualifiedMaterials: [
      "@mfg-material/al-6061-t6",
      "@mfg-material/al-5052-h32",
      "@mfg-material/ss-316l",
      "@mfg-material/ss-17-4ph",
      "@mfg-material/steel-4140",
      "@mfg-material/ti-6al-4v",
    ],
    inertGas: true,
    urdfAssetUri: "package://mfg_tools/kuka_kr60.urdf",
  },
  {
    packageName: "@mfg-tool/fanuc-m20id-laser-cell",
    vendor: "FANUC",
    model: "M-20iD/25",
    description: "FANUC M-20iD/25 6-axis high-speed robotic laser welding and machine-tending cell",
    provides: ["LaserWeldingOptics", "ArticulatedRobotKinematics", "AssemblyTorqueEnvelope"],
    targets: ["plcopen", "urdf", "ros2"],
    envelopeMm: [1813, 1813, 1100],
    toleranceMm: 0.05,
    roughnessRaUm: 1.8,
    powerKw: 14,
    capexUsd: 240000,
    hourlyRateUsd: 82,
    footprintMm: [2600, 2400, 2400],
    operatorClearanceMm: 1200,
    maintenanceClearanceMm: 650,
    qualifiedMaterials: [
      "@mfg-material/al-6061-t6",
      "@mfg-material/al-5052-h32",
      "@mfg-material/ss-316l",
      "@mfg-material/ss-17-4ph",
      "@mfg-material/steel-4140",
      "@mfg-material/ti-6al-4v",
    ],
    inertGas: true,
    urdfAssetUri: "package://mfg_tools/fanuc_m20id.urdf",
  },
];

function buildVendorToolManifest(spec: IndustrialMachineSpec): ModelScriptManifest {
  const metrics: Record<string, number> = {
    capexUsd: spec.capexUsd,
    hourlyRateUsd: spec.hourlyRateUsd,
    footprintWidthMm: spec.footprintMm[0],
    footprintDepthMm: spec.footprintMm[1],
    footprintHeightMm: spec.footprintMm[2],
    operatorClearanceMm: spec.operatorClearanceMm,
    maintenanceClearanceMm: spec.maintenanceClearanceMm,
    ...(spec.extraMetrics ?? {}),
  };

  return {
    name: spec.packageName,
    version: "0.1.0",
    description: spec.description,
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "tool",
      provides: spec.provides,
      envelope: {
        workVolumeMm: spec.envelopeMm,
        toleranceMinMm: spec.toleranceMm,
        roughnessMinUm: spec.roughnessRaUm,
        maxPowerKw: spec.powerKw,
        ...(spec.maxTempK !== undefined ? { maxTempK: spec.maxTempK } : {}),
        ...(spec.maxSpindleRpm !== undefined ? { maxSpindleRpm: spec.maxSpindleRpm } : {}),
        qualifiedMaterials: spec.qualifiedMaterials,
        metrics,
      },
      targets: spec.targets,
    },
  };
}

function toMachineFootprintSpec(spec: IndustrialMachineSpec): MachineFootprintSpec {
  return {
    widthMm: spec.footprintMm[0],
    depthMm: spec.footprintMm[1],
    heightMm: spec.footprintMm[2],
    operatorClearanceMm: spec.operatorClearanceMm,
    maintenanceClearanceMm: spec.maintenanceClearanceMm,
    powerKw: spec.extraMetrics?.["facilityPowerKw"] ?? spec.powerKw,
    ...(spec.compressedAirLpm !== undefined ? { compressedAirLpm: spec.compressedAirLpm } : {}),
    ...(spec.exhaustCfm !== undefined ? { exhaustCfm: spec.exhaustCfm } : {}),
    ...(spec.inertGas !== undefined ? { inertGas: spec.inertGas } : {}),
    ...(spec.urdfAssetUri !== undefined ? { urdfAssetUri: spec.urdfAssetUri } : {}),
  };
}

const EXPANDED_TOOLS: readonly ModelScriptManifest[] = INDUSTRIAL_MACHINE_SPECS.map(buildVendorToolManifest);

const FOOTPRINT_BY_PACKAGE: ReadonlyMap<string, MachineFootprintSpec> = new Map<string, MachineFootprintSpec>([
  ...INDUSTRIAL_MACHINE_SPECS.map((spec): readonly [string, MachineFootprintSpec] => [
    spec.packageName,
    toMachineFootprintSpec(spec),
  ]),
  [
    "@mfg-tool/zeiss-contura-cmm",
    {
      widthMm: 1600,
      depthMm: 1400,
      heightMm: 2200,
      operatorClearanceMm: 1000,
      maintenanceClearanceMm: 500,
      powerKw: 1.8,
      compressedAirLpm: 120,
    },
  ],
  [
    "@mfg-tool/atlas-copco-assembly-cell",
    {
      widthMm: 1800,
      depthMm: 1600,
      heightMm: 2200,
      operatorClearanceMm: 1000,
      maintenanceClearanceMm: 500,
      powerKw: 3.5,
      compressedAirLpm: 140,
    },
  ],
  [
    "@mfg-tool/fanuc-m20id",
    {
      widthMm: 1600,
      depthMm: 1600,
      heightMm: 2100,
      operatorClearanceMm: 1100,
      maintenanceClearanceMm: 600,
      powerKw: 5.5,
      urdfAssetUri: "package://mfg_tools/fanuc_m20id.urdf",
    },
  ],
]);

const EXPANDED_CATALOG: readonly ModelScriptManifest[] = [...EXPANDED_UMPS, ...EXPANDED_MATERIALS, ...EXPANDED_TOOLS];

/** Summary counts of UMPs, materials, tools, and total manifests in the expanded industrial catalog. */
export const INDUSTRIAL_CATALOG_SUMMARY: {
  umpCount: number;
  materialCount: number;
  toolCount: number;
  totalCount: number;
} = {
  umpCount: EXPANDED_UMPS.length,
  materialCount: EXPANDED_MATERIALS.length,
  toolCount: EXPANDED_TOOLS.length,
  totalCount: EXPANDED_CATALOG.length,
};

/**
 * Returns the expanded industrial MPDK catalog containing 12 Unit Manufacturing Processes,
 * 20 industrial engineering materials, and 25 concrete vendor machine/tool manifests.
 */
export function getExpandedIndustrialCatalog(): readonly ModelScriptManifest[] {
  return EXPANDED_CATALOG;
}

/**
 * Resolves the physical factory floor `MachineFootprintSpec` for an industrial catalog tool package.
 * Throws if `packageName` is not registered in the industrial catalog.
 */
export function getIndustrialMachineFootprint(packageName: string): MachineFootprintSpec {
  const footprint = FOOTPRINT_BY_PACKAGE.get(packageName);
  if (!footprint) {
    throw new Error(`Unknown industrial machine package: '${packageName}'.`);
  }
  return { ...footprint };
}
