// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity, ModelScriptManifest } from "@modelscript/runtime";
import { validateUmpBinding } from "../compatibility.js";
import { executeUmp } from "../engine/ump-runner.js";
import { REFERENCE_MATERIALS, REFERENCE_TOOLS, REFERENCE_UMPS } from "../reference-catalog.js";
import type { UmpBinding, WorkpieceState } from "../types.js";
import { createWorkpieceState } from "../workpiece.js";
import type { AbstractProcessPlan, AbstractUmpStep } from "./capp-synthesizer.js";

/** Tier-1 process-agnostic ideal machine archetype describing nominal capability and cycle rate. */
export interface IdealMachineArchetype {
  archetypeId: string;
  label: string;
  nominalCycleTimeSec: number;
  idealToleranceMm: number;
}

/** Concrete Tier-2 station allocation binding an abstract UMP step to physical manifests, validation, and KPIs. */
export interface SpecializedStationAllocation {
  stepId: string;
  partId: string;
  umpKind: string;
  idealArchetype: IdealMachineArchetype;
  umpManifest: ModelScriptManifest;
  materialManifest: ModelScriptManifest;
  toolManifest: ModelScriptManifest;
  validationValid: boolean;
  cycleTimeSec: number;
  energyKwh: number;
  requiredMachines: number;
  footprintPowerKw: number;
}

/** Complete specialized factory plan with station counts, OEE sizing, and per-assembly energy. */
export interface SpecializedFactoryPlan {
  assemblyId: string;
  assemblyName: string;
  taktTimeSec: number;
  targetOee: number;
  allocations: readonly SpecializedStationAllocation[];
  totalMachines: number;
  totalEnergyKwhPerAssembly: number;
}

const IDEAL_ARCHETYPES: Record<string, IdealMachineArchetype> = {
  IdealVMC: {
    archetypeId: "IdealVMC",
    label: "Ideal 3-Axis Vertical Machining Center",
    nominalCycleTimeSec: 250,
    idealToleranceMm: 0.01,
  },
  IdealLPBF: {
    archetypeId: "IdealLPBF",
    label: "Ideal Laser Powder Bed Fusion System",
    nominalCycleTimeSec: 9200,
    idealToleranceMm: 0.05,
  },
  IdealFurnace: {
    archetypeId: "IdealFurnace",
    label: "Ideal Vacuum Heat Treatment Furnace",
    nominalCycleTimeSec: 16500,
    idealToleranceMm: 0.05,
  },
  IdealMoldingPress: {
    archetypeId: "IdealMoldingPress",
    label: "Ideal Electric Injection Molding Press",
    nominalCycleTimeSec: 25,
    idealToleranceMm: 0.05,
  },
  IdealServoPress: {
    archetypeId: "IdealServoPress",
    label: "Ideal Programmable Servo Stamping Press",
    nominalCycleTimeSec: 2.5,
    idealToleranceMm: 0.08,
  },
  IdealReflowOven: {
    archetypeId: "IdealReflowOven",
    label: "Ideal Multi-Zone SMT Reflow Oven",
    nominalCycleTimeSec: 256,
    idealToleranceMm: 0.05,
  },
  IdealInspectionCMM: {
    archetypeId: "IdealInspectionCMM",
    label: "Ideal QIF Coordinate Measuring Machine",
    nominalCycleTimeSec: 90,
    idealToleranceMm: 0.002,
  },
  IdealAssemblyStation: {
    archetypeId: "IdealAssemblyStation",
    label: "Ideal Torque-Controlled Assembly Cell",
    nominalCycleTimeSec: 24,
    idealToleranceMm: 0.05,
  },
};

const QIF_CMM_UMP: ModelScriptManifest = {
  name: "@mfg-process/qif-cmm-inspection",
  version: "0.1.0",
  description: "QIF 3.0 Coordinate Measuring Machine dimensional and surface inspection UMP",
  license: "AGPL-3.0-or-later",
  manufacturing: {
    kind: "ump",
    taxonomy: ["QIF:3.0", "ISO10360:CMM"],
    provides: ["DimensionalMetrology.QIF", "SurfaceInspection.Ra"],
    requires: {
      cmmMachine: {
        kind: "tool",
        traits: ["CoordinateMetrologyProbe"],
      },
    },
    envelope: {
      toleranceMinMm: 0.002,
      roughnessMinUm: 0.1,
    },
    fidelities: {
      "L0-dae": "./models/cmm_inspect_l0.mo",
    },
    targets: ["qif", "aasx"],
  },
};

const QIF_CMM_TOOL: ModelScriptManifest = {
  name: "@mfg-tool/zeiss-contura-cmm",
  version: "0.1.0",
  description: "Bridge CMM equipped with tactile/optical scanning probe",
  license: "AGPL-3.0-or-later",
  manufacturing: {
    kind: "tool",
    provides: ["CoordinateMetrologyProbe"],
    envelope: {
      workVolumeMm: [1000, 1200, 600],
      toleranceMinMm: 0.0018,
      roughnessMinUm: 0.1,
      maxPowerKw: 1.8,
    },
    targets: ["qif"],
  },
};

const ASSEMBLY_JOINING_UMP: ModelScriptManifest = {
  name: "@mfg-process/assembly-fastening-joining",
  version: "0.1.0",
  description: "Automated mechanical fastening and assembly joining UMP",
  license: "AGPL-3.0-or-later",
  manufacturing: {
    kind: "ump",
    taxonomy: ["DIN8580:4.1", "VDI2860:Assembly"],
    provides: ["MechanicalFastening", "TorqueControl"],
    requires: {
      assemblyStation: {
        kind: "tool",
        traits: ["AssemblyTorqueEnvelope"],
      },
    },
    envelope: {
      toleranceMinMm: 0.05,
    },
    fidelities: {
      "L0-dae": "./models/assembly_joining_l0.mo",
    },
    targets: ["plcopen", "qif", "aasx"],
  },
};

const ASSEMBLY_JOINING_TOOL: ModelScriptManifest = {
  name: "@mfg-tool/atlas-copco-assembly-cell",
  version: "0.1.0",
  description: "Servo-electric DC nutrunner and automated assembly fixture cell",
  license: "AGPL-3.0-or-later",
  manufacturing: {
    kind: "tool",
    provides: ["AssemblyTorqueEnvelope"],
    envelope: {
      workVolumeMm: [800, 800, 500],
      toleranceMinMm: 0.02,
      maxPowerKw: 3.5,
    },
    targets: ["plcopen"],
  },
};

function resolveIdealArchetype(step: AbstractUmpStep): IdealMachineArchetype {
  const byId = IDEAL_ARCHETYPES[step.idealArchetypeId];
  if (byId) {
    return byId;
  }

  switch (step.umpKind) {
    case "lpbf":
      return IDEAL_ARCHETYPES["IdealLPBF"]!;
    case "heat-treat":
      return IDEAL_ARCHETYPES["IdealFurnace"]!;
    case "cnc":
      return IDEAL_ARCHETYPES["IdealVMC"]!;
    case "molding":
      return IDEAL_ARCHETYPES["IdealMoldingPress"]!;
    case "forming":
      return IDEAL_ARCHETYPES["IdealServoPress"]!;
    case "joining":
      return IDEAL_ARCHETYPES["IdealReflowOven"]!;
    case "inspect":
      return IDEAL_ARCHETYPES["IdealInspectionCMM"]!;
  }
}

function hasAllTraits(manifest: ModelScriptManifest, requiredTraits: readonly string[]): boolean {
  if (requiredTraits.length === 0) return true;
  const provided = new Set(manifest.manufacturing?.provides ?? []);
  return requiredTraits.every((t) => provided.has(t));
}

function satisfiesConstraints(
  tool: ModelScriptManifest,
  constraints: Record<string, { min?: number | undefined; max?: number | undefined }> | undefined,
): boolean {
  if (!constraints) return true;
  const env = tool.manufacturing?.envelope;
  if (!env) return false;

  for (const [key, range] of Object.entries(constraints)) {
    let val: number | undefined;
    switch (key) {
      case "toleranceMinMm":
        val = env.toleranceMinMm;
        break;
      case "roughnessMinUm":
        val = env.roughnessMinUm;
        break;
      case "maxPowerKw":
        val = env.maxPowerKw;
        break;
      case "maxTempK":
        val = env.maxTempK;
        break;
      case "maxSpindleRpm":
        val = env.maxSpindleRpm;
        break;
      default:
        val = env.metrics?.[key];
        break;
    }
    if (val === undefined) return false;
    if (range.min !== undefined && val < range.min) return false;
    if (range.max !== undefined && val > range.max) return false;
  }
  return true;
}

function selectUmpManifest(step: AbstractUmpStep, catalogUmps: readonly ModelScriptManifest[]): ModelScriptManifest {
  const validUmps = catalogUmps.filter((u) => u.manufacturing?.kind === "ump");
  let best = validUmps[0] ?? REFERENCE_UMPS.cnc3AxisMilling;
  let bestScore = -Infinity;

  for (const ump of validUmps) {
    let score = 0;
    const tax = ump.manufacturing?.taxonomy ?? [];
    const hint = `${tax.join(" ")} ${ump.name}`.toLowerCase();

    if (tax.includes(step.taxonomy)) {
      score += 50;
    } else if (tax.some((t) => t.startsWith(step.taxonomy.split(".")[0] ?? step.taxonomy))) {
      score += 20;
    }

    if (step.umpKind === "lpbf" && (hint.includes("lpbf") || hint.includes("din8580:1.1"))) score += 30;
    if (step.umpKind === "heat-treat" && (hint.includes("heat") || hint.includes("din8580:6"))) score += 30;
    if (step.umpKind === "cnc" && (hint.includes("milling") || hint.includes("din8580:3"))) score += 30;
    if (step.umpKind === "molding" && (hint.includes("molding") || hint.includes("din8580:1.2"))) score += 30;
    if (step.umpKind === "forming" && (hint.includes("stamping") || hint.includes("din8580:2"))) score += 30;
    if (step.umpKind === "joining" && hint.includes("din8580:4")) score += 30;
    if (step.umpKind === "inspect" && (hint.includes("qif") || hint.includes("inspect"))) score += 30;

    const reqs = Object.values(ump.manufacturing?.requires ?? {});
    const umpMatTraits = new Set(reqs.filter((r) => r.kind === "material").flatMap((r) => r.traits ?? []));
    const umpToolTraits = new Set(reqs.filter((r) => r.kind === "tool").flatMap((r) => r.traits ?? []));

    for (const mt of step.requiredMaterialTraits) {
      if (umpMatTraits.has(mt)) score += 10;
    }
    for (const tt of step.requiredToolTraits) {
      if (umpToolTraits.has(tt)) score += 10;
    }

    if (score > bestScore) {
      bestScore = score;
      best = ump;
    }
  }

  return best;
}

function selectMaterialAndTool(
  step: AbstractUmpStep,
  ump: ModelScriptManifest,
  catalogMaterials: readonly ModelScriptManifest[],
  catalogTools: readonly ModelScriptManifest[],
  partMaterialCache: ReadonlyMap<string, ModelScriptManifest>,
  allStepsForPart: readonly AbstractUmpStep[],
): { materialManifest: ModelScriptManifest; toolManifest: ModelScriptManifest } {
  const reqs = Object.values(ump.manufacturing?.requires ?? {});
  const reqMatTraits = Array.from(
    new Set([
      ...step.requiredMaterialTraits,
      ...reqs.filter((r) => r.kind === "material").flatMap((r) => r.traits ?? []),
    ]),
  );
  const reqToolTraits = Array.from(
    new Set([...step.requiredToolTraits, ...reqs.filter((r) => r.kind === "tool").flatMap((r) => r.traits ?? [])]),
  );
  const toolReqs = reqs.filter((r) => r.kind === "tool");

  const validMaterials = catalogMaterials.filter((m) => m.manufacturing?.kind === "material");
  const validTools = catalogTools.filter((t) => t.manufacturing?.kind === "tool");

  const matchingMaterials = validMaterials.filter((m) => hasAllTraits(m, reqMatTraits));
  const candidateMaterials = matchingMaterials.length > 0 ? matchingMaterials : validMaterials;

  const matchingTools = validTools.filter(
    (t) => hasAllTraits(t, reqToolTraits) && toolReqs.every((req) => satisfiesConstraints(t, req.constraints)),
  );
  const candidateTools = matchingTools.length > 0 ? matchingTools : validTools;

  const cachedMat = partMaterialCache.get(step.partId);
  let bestPair: { materialManifest: ModelScriptManifest; toolManifest: ModelScriptManifest } = {
    materialManifest: candidateMaterials[0] ?? REFERENCE_MATERIALS.al7075T6,
    toolManifest: candidateTools[0] ?? REFERENCE_TOOLS.haasVf2Carbide10mm,
  };
  let bestScore = -Infinity;

  for (const mat of candidateMaterials) {
    for (const tool of candidateTools) {
      let score = 0;
      const qualified = tool.manufacturing?.envelope?.qualifiedMaterials;
      const isQualified = !qualified || qualified.length === 0 || qualified.includes(mat.name);
      if (isQualified) {
        score += 100;
      }

      if (cachedMat && mat.name === cachedMat.name) {
        score += 50;
      }

      // Look ahead to prefer a material compatible with all other steps on the same part
      for (const peerStep of allStepsForPart) {
        if (peerStep.stepId !== step.stepId && hasAllTraits(mat, peerStep.requiredMaterialTraits)) {
          score += 5;
        }
      }

      // Bonus for meeting tolerance & roughness envelope
      const tolMin = tool.manufacturing?.envelope?.toleranceMinMm;
      if (tolMin !== undefined && tolMin <= step.targetToleranceMm) {
        score += 10;
      }
      const raMin = tool.manufacturing?.envelope?.roughnessMinUm;
      if (raMin !== undefined && raMin <= step.targetRoughnessRaUm) {
        score += 10;
      }

      if (score > bestScore) {
        bestScore = score;
        bestPair = { materialManifest: mat, toolManifest: tool };
      }
    }
  }

  return bestPair;
}

function buildBinding(
  ump: ModelScriptManifest,
  materialManifest: ModelScriptManifest,
  toolManifest: ModelScriptManifest,
): UmpBinding {
  const materials: Record<string, ModelScriptManifest> = {};
  const tools: Record<string, ModelScriptManifest> = {};

  for (const [slot, req] of Object.entries(ump.manufacturing?.requires ?? {})) {
    if (req.kind === "material") {
      materials[slot] = materialManifest;
    } else if (req.kind === "tool") {
      tools[slot] = toolManifest;
    }
  }

  return { ump, materials, tools };
}

function buildStepParameters(step: AbstractUmpStep): Record<string, number | string | boolean> {
  switch (step.umpKind) {
    case "lpbf":
      return {
        laserPowerW: 280,
        scanSpeedMmS: 1200,
        hatchSpacingMm: 0.14,
        layerThicknessMm: 0.03,
        buildVolumeMm3: 44500,
      };
    case "heat-treat":
      return {
        soakTempK: 1003,
        soakTimeMin: 120,
        rampRateKMin: 10,
      };
    case "cnc":
      return {
        spindleRpm: 4500,
        feedMmMin: 600,
        axialDepthMm: 1.2,
        radialDepthMm: 4.0,
        volumeToRemoveMm3: 2500,
      };
    case "molding":
      return {
        projectedAreaCm2: 45,
        cavityPressureMpa: 65,
        shotVolumeCm3: 32,
        injectionRateCm3S: 35,
        wallThicknessMm: 2.0,
      };
    case "forming":
      return {
        blankAreaMm2: 12000,
        sheetThicknessMm: 2.0,
        bendLengthMm: 120,
        bendRadiusMm: 6.0,
        strokesPerMin: 24,
      };
    case "joining":
      if (step.idealArchetypeId === "IdealReflowOven") {
        return {
          conveyorSpeedMmMin: 750,
          heatedLengthMm: 3200,
          peakTempK: 518.15,
        };
      }
      return {
        conveyorSpeedMmMin: 1500,
        heatedLengthMm: 600,
        peakTempK: 485,
      };
    case "inspect":
      return {
        cycleTimeSec: 90,
        powerKw: 1.2,
      };
  }
}

function createStepWorkpiece(step: AbstractUmpStep, materialManifest: ModelScriptManifest): WorkpieceState {
  return createWorkpieceState({
    id: `wp-${step.partId}`,
    partNumber: step.partId.toUpperCase(),
    revision: "A",
    geometry: {
      format: "step",
      uri: `cad://${step.partId}.step`,
      boundingBoxMm: [100, 80, 40],
      volumeMm3: 32000,
      massKg: 0.14,
    },
    materialState: {
      materialPackage: materialManifest.name,
      alloyOrGrade: materialManifest.name,
      temperatureK: 293.15,
    },
    features: [
      {
        featureId: `${step.partId}-primary-tol`,
        nominalMm: 20,
        tolerancePlusMm: step.targetToleranceMm,
        toleranceMinusMm: step.targetToleranceMm,
      },
    ],
  });
}

/**
 * Specializes an `AbstractProcessPlan` across two tiers:
 * - Tier 1: resolves process-agnostic `IdealMachineArchetype` definitions (`IdealVMC`, `IdealLPBF`,
 *   `IdealFurnace`, `IdealMoldingPress`, `IdealServoPress`, `IdealReflowOven`, `IdealInspectionCMM`).
 * - Tier 2: selects concrete `(ump, material, tool)` manifests, validates OWL 2 / SHACL bindings via
 *   `validateUmpBinding()`, simulates cycle time & energy via `executeUmp()`, and sizes machine
 *   multiplicity against `taktTimeSec * targetOee`.
 */
export function specializeProcessPlan(
  abstractPlan: AbstractProcessPlan,
  options?: {
    catalogMaterials?: readonly ModelScriptManifest[] | undefined;
    catalogTools?: readonly ModelScriptManifest[] | undefined;
    catalogUmps?: readonly ModelScriptManifest[] | undefined;
    targetOee?: number | undefined;
    fidelity?: ManufacturingFidelity | undefined;
  },
): SpecializedFactoryPlan {
  const catalogUmps: readonly ModelScriptManifest[] = options?.catalogUmps ?? [
    ...Object.values(REFERENCE_UMPS),
    QIF_CMM_UMP,
    ASSEMBLY_JOINING_UMP,
  ];
  const catalogMaterials: readonly ModelScriptManifest[] =
    options?.catalogMaterials ?? Object.values(REFERENCE_MATERIALS);
  const catalogTools: readonly ModelScriptManifest[] = options?.catalogTools ?? [
    ...Object.values(REFERENCE_TOOLS),
    QIF_CMM_TOOL,
    ASSEMBLY_JOINING_TOOL,
  ];

  const targetOee = Math.max(0.05, Math.min(1, options?.targetOee ?? 0.85));
  const fidelity: ManufacturingFidelity = options?.fidelity ?? "L0-dae";
  const partMaterialCache = new Map<string, ModelScriptManifest>();

  const stepsByPart = new Map<string, AbstractUmpStep[]>();
  for (const step of abstractPlan.steps) {
    const list = stepsByPart.get(step.partId) ?? [];
    list.push(step);
    stepsByPart.set(step.partId, list);
  }

  const allocations: SpecializedStationAllocation[] = [];
  let totalMachines = 0;
  let totalEnergyKwhPerAssembly = 0;

  for (const step of abstractPlan.steps) {
    const idealArchetype = resolveIdealArchetype(step);
    const umpManifest = selectUmpManifest(step, catalogUmps);
    const { materialManifest, toolManifest } = selectMaterialAndTool(
      step,
      umpManifest,
      catalogMaterials,
      catalogTools,
      partMaterialCache,
      stepsByPart.get(step.partId) ?? [step],
    );

    if (!partMaterialCache.has(step.partId) && step.requiredMaterialTraits.length > 0) {
      partMaterialCache.set(step.partId, materialManifest);
    }

    const binding = buildBinding(umpManifest, materialManifest, toolManifest);
    const report = validateUmpBinding(binding);
    const validationValid = report.valid;

    let cycleTimeSec = idealArchetype.nominalCycleTimeSec;
    let energyKwh = 0;
    let peakTelemetryPowerKw = 5;

    if (validationValid) {
      const execResult = executeUmp({
        stepId: step.stepId,
        binding,
        workpiece: createStepWorkpiece(step, materialManifest),
        fidelity,
        parameters: buildStepParameters(step),
        skipValidation: true,
      });
      cycleTimeSec = execResult.kpiDelta.cycleTimeSec;
      energyKwh = execResult.kpiDelta.energyKwh;
      peakTelemetryPowerKw = execResult.telemetry.reduce((maxP, sample) => Math.max(maxP, sample.powerKw), 0);
    }

    const requiredMachines = Math.max(
      1,
      Math.ceil(cycleTimeSec / (Math.max(1e-6, abstractPlan.taktTimeSec) * targetOee)),
    );
    const footprintPowerKw = toolManifest.manufacturing?.envelope?.maxPowerKw ?? Math.max(0.1, peakTelemetryPowerKw);

    totalMachines += requiredMachines;
    totalEnergyKwhPerAssembly += energyKwh;

    allocations.push({
      stepId: step.stepId,
      partId: step.partId,
      umpKind: step.umpKind,
      idealArchetype,
      umpManifest,
      materialManifest,
      toolManifest,
      validationValid,
      cycleTimeSec: Number(cycleTimeSec.toFixed(3)),
      energyKwh: Number(energyKwh.toFixed(5)),
      requiredMachines,
      footprintPowerKw: Number(footprintPowerKw.toFixed(3)),
    });
  }

  return {
    assemblyId: abstractPlan.assemblyId,
    assemblyName: abstractPlan.assemblyName,
    taktTimeSec: Number(abstractPlan.taktTimeSec.toFixed(3)),
    targetOee,
    allocations,
    totalMachines,
    totalEnergyKwhPerAssembly: Number(totalEnergyKwhPerAssembly.toFixed(5)),
  };
}
