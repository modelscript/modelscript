// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AssemblyJoinConstraint, ProductAssemblySpec, ProductPartSpec } from "./product-spec.js";

/** Process-agnostic DIN 8580 / QIF Unit Manufacturing Process step synthesized from part features. */
export interface AbstractUmpStep {
  stepId: string;
  partId: string;
  taxonomy: string;
  umpKind: "lpbf" | "heat-treat" | "cnc" | "molding" | "forming" | "joining" | "inspect";
  idealArchetypeId: string;
  requiredMaterialTraits: readonly string[];
  requiredToolTraits: readonly string[];
  targetToleranceMm: number;
  targetRoughnessRaUm: number;
  dependsOn: readonly string[];
}

/** Complete abstract multi-part process plan with production takt budget. */
export interface AbstractProcessPlan {
  assemblyId: string;
  assemblyName: string;
  targetUnitsPerYear: number;
  availableSecPerYear: number;
  taktTimeSec: number;
  steps: readonly AbstractUmpStep[];
}

function classifyPartRoute(part: ProductPartSpec): "lpbf-ht-cnc" | "molding" | "forming" | "smt-reflow" | "cnc" {
  const matLower = part.materialHint.toLowerCase();
  const hasOverhang = part.features.some((f) => f.kind === "overhang");
  const isTiOrIn718 = /ti[-_\s]?6al[-_\s]?4v|ti64|titanium|in718|inconel/.test(matLower);
  const isComplexTiOrIn718 =
    isTiOrIn718 && (hasOverhang || part.features.length > 1 || part.features.some((f) => f.kind !== "planar_face"));

  if (hasOverhang || isComplexTiOrIn718) {
    return "lpbf-ht-cnc";
  }

  const hasThinWallOrBoss = part.features.some((f) => f.kind === "thin_wall" || f.kind === "boss");
  const isPolymer = /peek|polymer|plastic|abs|nylon|pa12|polycarbonate|pom|delrin/.test(matLower);
  if (
    (hasThinWallOrBoss && isPolymer) ||
    (isPolymer && !part.features.some((f) => f.kind === "sheet_bend" || f.kind === "solder_pad"))
  ) {
    return "molding";
  }

  const hasSheetBend = part.features.some((f) => f.kind === "sheet_bend");
  if (hasSheetBend) {
    return "forming";
  }

  const hasSolderPad = part.features.some((f) => f.kind === "solder_pad");
  const isPcb = hasSolderPad || /fr4|pcb|sac305|solder/.test(matLower);
  if (isPcb) {
    return "smt-reflow";
  }

  return "cnc";
}

function makeInspectStep(part: ProductPartSpec, stepIndex: number, dependsOnStepId: string): AbstractUmpStep {
  return {
    stepId: `${part.partId}-op-${stepIndex}-inspect`,
    partId: part.partId,
    taxonomy: "QIF:3.0",
    umpKind: "inspect",
    idealArchetypeId: "IdealInspectionCMM",
    requiredMaterialTraits: [],
    requiredToolTraits: ["CoordinateMetrologyProbe"],
    targetToleranceMm: part.tightestToleranceMm,
    targetRoughnessRaUm: part.targetRoughnessRaUm,
    dependsOn: [dependsOnStepId],
  };
}

function synthesizePartSteps(part: ProductPartSpec): {
  steps: AbstractUmpStep[];
  finalInspectStepId: string;
} {
  const route = classifyPartRoute(part);
  const steps: AbstractUmpStep[] = [];

  switch (route) {
    case "lpbf-ht-cnc": {
      const lpbfId = `${part.partId}-op-10-lpbf`;
      const htId = `${part.partId}-op-20-heat-treat`;
      const cncId = `${part.partId}-op-30-cnc`;
      steps.push(
        {
          stepId: lpbfId,
          partId: part.partId,
          taxonomy: "DIN8580:1.1",
          umpKind: "lpbf",
          idealArchetypeId: "IdealLPBF",
          requiredMaterialTraits: ["PowderBedAbsorptivity", "MeltPoolThermodynamics"],
          requiredToolTraits: ["LaserOpticsEnvelope", "RecoaterKinematics"],
          targetToleranceMm: Math.max(0.05, part.tightestToleranceMm),
          targetRoughnessRaUm: Math.max(6.3, part.targetRoughnessRaUm),
          dependsOn: [],
        },
        {
          stepId: htId,
          partId: part.partId,
          taxonomy: "DIN8580:6.1",
          umpKind: "heat-treat",
          idealArchetypeId: "IdealFurnace",
          requiredMaterialTraits: ["PhaseTransformationKinetics"],
          requiredToolTraits: ["ThermalChamberEnvelope"],
          targetToleranceMm: Math.max(0.05, part.tightestToleranceMm),
          targetRoughnessRaUm: Math.max(6.3, part.targetRoughnessRaUm),
          dependsOn: [lpbfId],
        },
        {
          stepId: cncId,
          partId: part.partId,
          taxonomy: "DIN8580:3.2",
          umpKind: "cnc",
          idealArchetypeId: "IdealVMC",
          requiredMaterialTraits: ["FlowStress.JohnsonCook", "ThermalConductivity"],
          requiredToolTraits: ["EndMillGeometry", "SpindleEnvelope"],
          targetToleranceMm: part.tightestToleranceMm,
          targetRoughnessRaUm: part.targetRoughnessRaUm,
          dependsOn: [htId],
        },
      );
      const inspectStep = makeInspectStep(part, 40, cncId);
      steps.push(inspectStep);
      return { steps, finalInspectStepId: inspectStep.stepId };
    }

    case "molding": {
      const moldId = `${part.partId}-op-10-molding`;
      steps.push({
        stepId: moldId,
        partId: part.partId,
        taxonomy: "DIN8580:1.2",
        umpKind: "molding",
        idealArchetypeId: "IdealMoldingPress",
        requiredMaterialTraits: ["MeltViscosity.CrossWLF", "ThermalConductivity"],
        requiredToolTraits: ["ClampingUnitEnvelope", "InjectionBarrelEnvelope"],
        targetToleranceMm: part.tightestToleranceMm,
        targetRoughnessRaUm: part.targetRoughnessRaUm,
        dependsOn: [],
      });
      const inspectStep = makeInspectStep(part, 20, moldId);
      steps.push(inspectStep);
      return { steps, finalInspectStepId: inspectStep.stepId };
    }

    case "forming": {
      const formId = `${part.partId}-op-10-forming`;
      steps.push({
        stepId: formId,
        partId: part.partId,
        taxonomy: "DIN8580:2.2",
        umpKind: "forming",
        idealArchetypeId: "IdealServoPress",
        requiredMaterialTraits: ["FlowStress.Hollomon", "FormingLimitCurve"],
        requiredToolTraits: ["ServoRamKinematics", "DieCushionEnvelope"],
        targetToleranceMm: part.tightestToleranceMm,
        targetRoughnessRaUm: part.targetRoughnessRaUm,
        dependsOn: [],
      });
      const inspectStep = makeInspectStep(part, 20, formId);
      steps.push(inspectStep);
      return { steps, finalInspectStepId: inspectStep.stepId };
    }

    case "smt-reflow": {
      const smtId = `${part.partId}-op-10-smt-reflow`;
      steps.push({
        stepId: smtId,
        partId: part.partId,
        taxonomy: "DIN8580:4.7",
        umpKind: "joining",
        idealArchetypeId: "IdealReflowOven",
        requiredMaterialTraits: ["SolidusLiquidusAlloy", "FluxActivationProfile"],
        requiredToolTraits: ["ConvectionThermalZones"],
        targetToleranceMm: part.tightestToleranceMm,
        targetRoughnessRaUm: part.targetRoughnessRaUm,
        dependsOn: [],
      });
      const inspectStep = makeInspectStep(part, 20, smtId);
      steps.push(inspectStep);
      return { steps, finalInspectStepId: inspectStep.stepId };
    }

    case "cnc": {
      const cncId = `${part.partId}-op-10-cnc`;
      steps.push({
        stepId: cncId,
        partId: part.partId,
        taxonomy: "DIN8580:3.2",
        umpKind: "cnc",
        idealArchetypeId: "IdealVMC",
        requiredMaterialTraits: ["FlowStress.JohnsonCook", "ThermalConductivity"],
        requiredToolTraits: ["EndMillGeometry", "SpindleEnvelope"],
        targetToleranceMm: part.tightestToleranceMm,
        targetRoughnessRaUm: part.targetRoughnessRaUm,
        dependsOn: [],
      });
      const inspectStep = makeInspectStep(part, 20, cncId);
      steps.push(inspectStep);
      return { steps, finalInspectStepId: inspectStep.stepId };
    }
  }
}

function synthesizeJoinStep(
  join: AssemblyJoinConstraint,
  idx: number,
  inspectStepByPart: ReadonlyMap<string, string>,
): AbstractUmpStep {
  const dependsOn: string[] = [];
  const parentInspect = inspectStepByPart.get(join.parentPartId);
  const childInspect = inspectStepByPart.get(join.childPartId);
  if (parentInspect !== undefined) dependsOn.push(parentInspect);
  if (childInspect !== undefined && childInspect !== parentInspect) dependsOn.push(childInspect);

  if (join.joinKind === "solder") {
    return {
      stepId: `assy-join-${idx + 1}-${join.joinId}`,
      partId: join.joinId,
      taxonomy: "DIN8580:4.7",
      umpKind: "joining",
      idealArchetypeId: "IdealReflowOven",
      requiredMaterialTraits: ["SolidusLiquidusAlloy", "FluxActivationProfile"],
      requiredToolTraits: ["ConvectionThermalZones"],
      targetToleranceMm: 0.05,
      targetRoughnessRaUm: 1.6,
      dependsOn,
    };
  }

  return {
    stepId: `assy-join-${idx + 1}-${join.joinId}`,
    partId: join.joinId,
    taxonomy: "DIN8580:4.1",
    umpKind: "joining",
    idealArchetypeId: "IdealAssemblyStation",
    requiredMaterialTraits: [],
    requiredToolTraits: ["AssemblyTorqueEnvelope"],
    targetToleranceMm: 0.05,
    targetRoughnessRaUm: 1.6,
    dependsOn,
  };
}

/**
 * Synthesizes a DIN 8580 / QIF abstract process plan from a `ProductAssemblySpec`:
 * - Overhang or complex Ti/IN718 -> `lpbf` -> `heat-treat` -> `cnc` -> `inspect`
 * - Thin-wall / boss polymer -> `molding` -> `inspect`
 * - Sheet bend -> `forming` -> `inspect`
 * - Solder pad PCB -> `joining` (SMT reflow) -> `inspect`
 * - Prismatic metal -> `cnc` -> `inspect`
 * plus assembly `joining` steps depending on the joined parts' `inspect` steps.
 */
export function synthesizeAbstractProcessPlan(assembly: ProductAssemblySpec): AbstractProcessPlan {
  const targetUnitsPerYear = Math.max(1, assembly.targetUnitsPerYear);
  const shiftsPerDay = Math.max(1, assembly.shiftsPerDay);
  const operatingDaysPerYear = Math.max(1, assembly.operatingDaysPerYear);
  const availableSecPerYear = shiftsPerDay * 8 * 3600 * operatingDaysPerYear;
  const taktTimeSec = availableSecPerYear / targetUnitsPerYear;

  const steps: AbstractUmpStep[] = [];
  const inspectStepByPart = new Map<string, string>();

  for (const part of assembly.parts) {
    const synthesized = synthesizePartSteps(part);
    steps.push(...synthesized.steps);
    inspectStepByPart.set(part.partId, synthesized.finalInspectStepId);
  }

  assembly.joins.forEach((join, idx) => {
    steps.push(synthesizeJoinStep(join, idx, inspectStepByPart));
  });

  return {
    assemblyId: assembly.assemblyId,
    assemblyName: assembly.name,
    targetUnitsPerYear,
    availableSecPerYear,
    taktTimeSec,
    steps,
  };
}
