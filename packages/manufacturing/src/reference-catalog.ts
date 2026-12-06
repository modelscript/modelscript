// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ModelScriptManifest } from "@modelscript/runtime";

/** Reference Unit Manufacturing Process manifests for CNC milling, LPBF additive, vacuum heat treatment, injection molding, sheet-metal stamping, and SMT reflow soldering. */
export const REFERENCE_UMPS: {
  cnc3AxisMilling: ModelScriptManifest;
  lpbfAdditive: ModelScriptManifest;
  vacuumHeatTreat: ModelScriptManifest;
  injectionMolding: ModelScriptManifest;
  sheetMetalStamping: ModelScriptManifest;
  smtReflowSoldering: ModelScriptManifest;
} = {
  cnc3AxisMilling: {
    name: "@mfg-process/cnc-3axis-milling",
    version: "0.1.0",
    description: "3-axis CNC end milling unit manufacturing process",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "ump",
      taxonomy: ["DIN8580:3.2", "ISO14649:Milling"],
      provides: ["MaterialRemoval.Milling", "SurfaceFinish.Ra"],
      requires: {
        workpieceMaterial: {
          kind: "material",
          traits: ["FlowStress.JohnsonCook", "ThermalConductivity"],
        },
        machineTool: {
          kind: "tool",
          traits: ["EndMillGeometry", "SpindleEnvelope"],
          constraints: {
            maxSpindleRpm: { min: 6000, unit: "rpm" },
          },
        },
      },
      envelope: {
        toleranceMinMm: 0.01,
        roughnessMinUm: 0.8,
      },
      fidelities: {
        "L0-dae": "./models/cnc_milling_l0.mo",
        "L1-cosim": "./models/cnc_milling_cosim.ssp",
      },
      targets: ["gcode", "step-nc", "qif"],
      qualification: {
        standards: ["AS9100"],
        certified: true,
      },
    },
  },
  lpbfAdditive: {
    name: "@mfg-process/lpbf-additive",
    version: "0.1.0",
    description: "Laser Powder Bed Fusion (LPBF) metal additive unit manufacturing process",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "ump",
      taxonomy: ["DIN8580:1.1", "ISO52900:PBF-LB"],
      provides: ["LayerwiseConsolidation.LPBF", "ResidualStressField"],
      requires: {
        powderMaterial: {
          kind: "material",
          traits: ["PowderBedAbsorptivity", "MeltPoolThermodynamics"],
        },
        lpbfMachine: {
          kind: "tool",
          traits: ["LaserOpticsEnvelope", "RecoaterKinematics"],
          constraints: {
            maxPowerKw: { min: 0.2, unit: "kW" },
          },
        },
      },
      envelope: {
        toleranceMinMm: 0.05,
        roughnessMinUm: 6.3,
      },
      fidelities: {
        "L0-dae": "./models/lpbf_l0.mo",
        "L2-continuum": "./models/lpbf_meltpool.fea",
      },
      targets: ["gcode", "qif", "aasx"],
      qualification: {
        standards: ["NASA-STD-6030"],
        certified: true,
      },
    },
  },
  vacuumHeatTreat: {
    name: "@mfg-process/vacuum-heat-treat",
    version: "0.1.0",
    description: "Vacuum stress-relief and solution heat treatment unit manufacturing process",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "ump",
      taxonomy: ["DIN8580:6.1", "AMS2801"],
      provides: ["StressRelief", "PhaseEvolution"],
      requires: {
        workpieceMaterial: {
          kind: "material",
          traits: ["PhaseTransformationKinetics"],
        },
        furnace: {
          kind: "tool",
          traits: ["ThermalChamberEnvelope"],
          constraints: {
            maxTempK: { min: 950, unit: "K" },
          },
        },
      },
      envelope: {
        maxTempK: 1473,
      },
      fidelities: {
        "L0-dae": "./models/vacuum_ht_l0.mo",
      },
      targets: ["plcopen", "qif", "aasx"],
      qualification: {
        standards: ["AMS2750"],
        certified: true,
      },
    },
  },
  injectionMolding: {
    name: "@mfg-process/injection-molding",
    version: "0.1.0",
    description: "Electric reciprocating-screw thermoplastic injection molding unit manufacturing process",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "ump",
      taxonomy: ["DIN8580:1.2", "ISO20430:InjectionMolding"],
      provides: ["PolymerMeltInjection", "CavityPackingAndCooling", "SurfaceFinish.Ra"],
      requires: {
        polymerMaterial: {
          kind: "material",
          traits: ["MeltViscosity.CrossWLF", "ThermalConductivity"],
        },
        moldingMachine: {
          kind: "tool",
          traits: ["ClampingUnitEnvelope", "InjectionBarrelEnvelope"],
          constraints: {
            maxTempK: { min: 620, unit: "K" },
          },
        },
      },
      envelope: {
        toleranceMinMm: 0.05,
        roughnessMinUm: 0.8,
        maxTempK: 720,
      },
      fidelities: {
        "L0-dae": "./models/injection_molding_l0.mo",
        "L1-cosim": "./models/injection_molding_cosim.ssp",
      },
      targets: ["plcopen", "qif", "aasx"],
      qualification: {
        standards: ["ISO13485", "IATF16949"],
        certified: true,
      },
    },
  },
  sheetMetalStamping: {
    name: "@mfg-process/sheet-metal-stamping",
    version: "0.1.0",
    description: "Servo-press sheet-metal forming and stamping unit manufacturing process",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "ump",
      taxonomy: ["DIN8580:2.2", "ISO16092:Stamping"],
      provides: ["SheetMetalDrawing", "SpringbackControl"],
      requires: {
        sheetMaterial: {
          kind: "material",
          traits: ["FlowStress.Hollomon", "FormingLimitCurve"],
        },
        stampingPress: {
          kind: "tool",
          traits: ["ServoRamKinematics", "DieCushionEnvelope"],
          constraints: {
            maxPowerKw: { min: 40, unit: "kW" },
          },
        },
      },
      envelope: {
        toleranceMinMm: 0.08,
        roughnessMinUm: 1.6,
      },
      fidelities: {
        "L0-dae": "./models/stamping_l0.mo",
        "L2-continuum": "./models/stamping_fea.fea",
      },
      targets: ["plcopen", "qif", "aasx"],
      qualification: {
        standards: ["IATF16949"],
        certified: true,
      },
    },
  },
  smtReflowSoldering: {
    name: "@mfg-process/smt-reflow-soldering",
    version: "0.1.0",
    description: "Forced-convection SMT lead-free reflow soldering unit manufacturing process",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "ump",
      taxonomy: ["DIN8580:4.7", "IPC-J-STD-001:ReflowSoldering"],
      provides: ["LiquidusReflowJoining", "IntermetallicFormation"],
      requires: {
        solderMaterial: {
          kind: "material",
          traits: ["SolidusLiquidusAlloy", "FluxActivationProfile"],
        },
        reflowOven: {
          kind: "tool",
          traits: ["ConvectionThermalZones"],
          constraints: {
            maxTempK: { min: 520, unit: "K" },
          },
        },
      },
      envelope: {
        maxTempK: 623,
      },
      fidelities: {
        "L0-dae": "./models/smt_reflow_l0.mo",
        "L1-cosim": "./models/smt_reflow_cosim.ssp",
      },
      targets: ["plcopen", "qif", "aasx"],
      qualification: {
        standards: ["IPC-A-610", "IPC-J-STD-001"],
        certified: true,
      },
    },
  },
};

/** Reference material packages with constitutive, thermal, powder, polymer, sheet, and solder traits. */
export const REFERENCE_MATERIALS: {
  al7075T6: ModelScriptManifest;
  ti6Al4V: ModelScriptManifest;
  in718: ModelScriptManifest;
  peek450g: ModelScriptManifest;
  al5052H32: ModelScriptManifest;
  sac305SolderPaste: ModelScriptManifest;
} = {
  al7075T6: {
    name: "@mfg-material/al-7075-t6",
    version: "0.1.0",
    description: "Aluminum 7075-T6 wrought alloy constitutive and thermal property package",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "material",
      provides: ["FlowStress.JohnsonCook", "ThermalConductivity", "PhaseTransformationKinetics"],
      envelope: {
        maxTempK: 750,
        metrics: {
          densityKgM3: 2810,
          machinabilityIndex: 0.9,
        },
      },
    },
  },
  ti6Al4V: {
    name: "@mfg-material/ti-6al-4v",
    version: "0.1.0",
    description: "Ti-6Al-4V (Grade 5 / AMS 4911 & powder) alloy package",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "material",
      provides: [
        "FlowStress.JohnsonCook",
        "ThermalConductivity",
        "PowderBedAbsorptivity",
        "MeltPoolThermodynamics",
        "PhaseTransformationKinetics",
      ],
      envelope: {
        maxTempK: 1933,
        metrics: {
          densityKgM3: 4430,
          machinabilityIndex: 0.35,
        },
      },
    },
  },
  in718: {
    name: "@mfg-material/in718",
    version: "0.1.0",
    description: "Inconel 718 nickel superalloy constitutive, melt-pool, and aging kinetics package",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "material",
      provides: [
        "FlowStress.JohnsonCook",
        "ThermalConductivity",
        "PowderBedAbsorptivity",
        "MeltPoolThermodynamics",
        "PhaseTransformationKinetics",
      ],
      envelope: {
        maxTempK: 1609,
        metrics: {
          densityKgM3: 8190,
          machinabilityIndex: 0.2,
        },
      },
    },
  },
  peek450g: {
    name: "@mfg-material/peek-450g",
    version: "0.1.0",
    description: "Victrex PEEK 450G semi-crystalline thermoplastic polymer feedstock",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "material",
      provides: ["MeltViscosity.CrossWLF", "ThermalConductivity", "CrystallizationKinetics"],
      envelope: {
        maxTempK: 673,
        metrics: {
          densityKgM3: 1300,
          meltTempK: 653,
          moldTempK: 453,
          shrinkageFraction: 0.012,
        },
      },
    },
  },
  al5052H32: {
    name: "@mfg-material/al-5052-h32",
    version: "0.1.0",
    description: "Aluminum 5052-H32 cold-rolled formable sheet alloy",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "material",
      provides: ["FlowStress.Hollomon", "FormingLimitCurve", "ThermalConductivity"],
      envelope: {
        maxTempK: 750,
        metrics: {
          densityKgM3: 2680,
          yieldStrengthMpa: 193,
          utsMpa: 228,
          elasticModulusGpa: 70.3,
          machinabilityIndex: 0.75,
        },
      },
    },
  },
  sac305SolderPaste: {
    name: "@mfg-material/sac305-solder-paste",
    version: "0.1.0",
    description: "SAC305 (Sn96.5/Ag3.0/Cu0.5) lead-free Type 4 solder paste",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "material",
      provides: ["SolidusLiquidusAlloy", "FluxActivationProfile", "ThermalConductivity"],
      envelope: {
        maxTempK: 540,
        metrics: {
          densityKgM3: 7380,
          liquidusTempK: 493.15,
          solidusTempK: 490.15,
        },
      },
    },
  },
};

/** Reference machine-tool, LPBF system, vacuum furnace, molding press, stamping press, and reflow oven manifests. */
export const REFERENCE_TOOLS: {
  haasVf2Carbide10mm: ModelScriptManifest;
  eosM290Lpbf: ModelScriptManifest;
  vacuumFurnace1200c: ModelScriptManifest;
  arburgAllrounder470: ModelScriptManifest;
  schulerServoPress200t: ModelScriptManifest;
  heller1913ReflowOven: ModelScriptManifest;
} = {
  haasVf2Carbide10mm: {
    name: "@mfg-tool/haas-vf2-carbide-10mm",
    version: "0.1.0",
    description: "Haas VF-2 3-axis VMC equipped with 10 mm TiAlN-coated carbide endmill",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "tool",
      provides: ["EndMillGeometry", "SpindleEnvelope", "TaylorWearModel"],
      envelope: {
        workVolumeMm: [762, 406, 508],
        toleranceMinMm: 0.005,
        roughnessMinUm: 0.4,
        maxPowerKw: 22.4,
        maxSpindleRpm: 8100,
        qualifiedMaterials: ["@mfg-material/al-7075-t6", "@mfg-material/ti-6al-4v"],
      },
      targets: ["gcode", "step-nc"],
    },
  },
  eosM290Lpbf: {
    name: "@mfg-tool/eos-m290-lpbf",
    version: "0.1.0",
    description: "EOS M 290 400 W Yb-fiber laser powder bed fusion system",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "tool",
      provides: ["LaserOpticsEnvelope", "RecoaterKinematics"],
      envelope: {
        workVolumeMm: [250, 250, 325],
        toleranceMinMm: 0.04,
        roughnessMinUm: 5.0,
        maxPowerKw: 0.4,
        qualifiedMaterials: ["@mfg-material/ti-6al-4v", "@mfg-material/in718"],
      },
      targets: ["gcode"],
    },
  },
  vacuumFurnace1200c: {
    name: "@mfg-tool/vacuum-furnace-1200c",
    version: "0.1.0",
    description: "1200 C high-vacuum stress-relief and solution heat treatment furnace",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "tool",
      provides: ["ThermalChamberEnvelope"],
      envelope: {
        workVolumeMm: [600, 600, 900],
        maxPowerKw: 120,
        maxTempK: 1473,
        qualifiedMaterials: ["@mfg-material/ti-6al-4v", "@mfg-material/in718"],
      },
      targets: ["plcopen"],
    },
  },
  arburgAllrounder470: {
    name: "@mfg-tool/arburg-allrounder-470",
    version: "0.1.0",
    description: "Arburg Allrounder 470 A electric injection molding press (1000 kN clamp)",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "tool",
      provides: ["ClampingUnitEnvelope", "InjectionBarrelEnvelope"],
      envelope: {
        workVolumeMm: [470, 470, 400],
        toleranceMinMm: 0.03,
        roughnessMinUm: 0.4,
        maxPowerKw: 42,
        maxTempK: 723,
        qualifiedMaterials: ["@mfg-material/peek-450g"],
        metrics: {
          maxClampForceKn: 1000,
        },
      },
      targets: ["plcopen"],
    },
  },
  schulerServoPress200t: {
    name: "@mfg-tool/schuler-servo-press-200t",
    version: "0.1.0",
    description: "Schuler 200-ton (2000 kN) programmable servo stamping press",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "tool",
      provides: ["ServoRamKinematics", "DieCushionEnvelope"],
      envelope: {
        workVolumeMm: [1500, 1000, 500],
        toleranceMinMm: 0.05,
        roughnessMinUm: 0.8,
        maxPowerKw: 85,
        qualifiedMaterials: ["@mfg-material/al-5052-h32", "@mfg-material/al-7075-t6"],
        metrics: {
          maxPressForceKn: 2000,
        },
      },
      targets: ["plcopen"],
    },
  },
  heller1913ReflowOven: {
    name: "@mfg-tool/heller-1913-reflow-oven",
    version: "0.1.0",
    description: "Heller 1913 MK5 10-zone nitrogen forced-convection SMT reflow oven",
    license: "AGPL-3.0-or-later",
    manufacturing: {
      kind: "tool",
      provides: ["ConvectionThermalZones"],
      envelope: {
        workVolumeMm: [500, 450, 50],
        maxPowerKw: 28,
        maxTempK: 623,
        qualifiedMaterials: ["@mfg-material/sac305-solder-paste"],
      },
      targets: ["plcopen"],
    },
  },
};

/** Reference end-to-end composed process plan: LPBF -> Vacuum Heat Treat -> Finish CNC Milling. */
export const REFERENCE_PROCESS_PLAN: {
  ti64BracketPlan: ModelScriptManifest;
} = {
  ti64BracketPlan: {
    name: "@mfg-plan/ti64-bracket-lpbf-ht-cnc",
    version: "0.1.0",
    description: "Ti-6Al-4V aerospace bracket process plan: LPBF build, vacuum stress relief, finish CNC milling",
    license: "AGPL-3.0-or-later",
    dependencies: {
      "@mfg-process/lpbf-additive": "^0.1.0",
      "@mfg-process/vacuum-heat-treat": "^0.1.0",
      "@mfg-process/cnc-3axis-milling": "^0.1.0",
      "@mfg-material/ti-6al-4v": "^0.1.0",
      "@mfg-tool/eos-m290-lpbf": "^0.1.0",
      "@mfg-tool/vacuum-furnace-1200c": "^0.1.0",
      "@mfg-tool/haas-vf2-carbide-10mm": "^0.1.0",
    },
    manufacturing: {
      kind: "process-plan",
      taxonomy: ["LPBF+HT+CNC"],
      targets: ["gcode", "plcopen", "qif", "aasx"],
      qualification: {
        standards: ["AS9100", "NASA-STD-6030"],
        certified: true,
      },
    },
  },
};
