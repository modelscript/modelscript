// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity } from "@modelscript/runtime";
import type { UmpExecutionResult, UmpWasteStream } from "../engine/types.js";
import { UmpExecutionEngine } from "../engine/ump-runner.js";
import type { UmpBinding, WorkpieceState } from "../types.js";
import { isWorkpieceInSpec, mergeWorkpieceKpis } from "../workpiece.js";

export type ProcessPlanNodeKind = "ump" | "inspect" | "join";

export interface ProcessPlanNode {
  id: string;
  kind: ProcessPlanNodeKind;
  binding?: UmpBinding | undefined;
  fidelity?: ManufacturingFidelity | undefined;
  parameters?: Record<string, number | string | boolean> | undefined;
  secondaryWorkpiece?: WorkpieceState | undefined;
  next?: string | undefined;
  onFailNext?: string | undefined;
  maxReworkLoops?: number | undefined;
}

export interface ProcessPlanDefinition {
  id: string;
  name: string;
  version: string;
  entryNodeId: string;
  nodes: readonly ProcessPlanNode[];
  carbonIntensityKgPerKwh?: number | undefined;
}

export interface ProcessPlanStepTrace {
  nodeId: string;
  kind: ProcessPlanNodeKind;
  iteration: number;
  result?: UmpExecutionResult | undefined;
  inSpec?: boolean | undefined;
}

export interface ProcessPlanExecutionResult {
  valid: boolean;
  errors: readonly string[];
  finalWorkpiece: WorkpieceState;
  steps: readonly ProcessPlanStepTrace[];
  reworkCount: number;
  totalWaste: UmpWasteStream;
}

export interface ExecuteProcessPlanOptions {
  engine?: UmpExecutionEngine | undefined;
  defaultFidelity?: ManufacturingFidelity | undefined;
  maxTotalSteps?: number | undefined;
}

/** Validates structural integrity of a composed `ProcessPlanDefinition` graph. */
export function validateProcessPlanGraph(plan: ProcessPlanDefinition): readonly string[] {
  const errors: string[] = [];
  const nodeMap = new Map<string, ProcessPlanNode>();

  for (const node of plan.nodes) {
    if (nodeMap.has(node.id)) {
      errors.push(`Duplicate node id '${node.id}' in process plan '${plan.id}'.`);
    } else {
      nodeMap.set(node.id, node);
    }
  }

  if (!nodeMap.has(plan.entryNodeId)) {
    errors.push(`Entry node '${plan.entryNodeId}' does not exist in process plan '${plan.id}'.`);
  }

  for (const node of plan.nodes) {
    if (node.next !== undefined && !nodeMap.has(node.next)) {
      errors.push(`Node '${node.id}' references unknown next node '${node.next}'.`);
    }
    if (node.onFailNext !== undefined && !nodeMap.has(node.onFailNext)) {
      errors.push(`Node '${node.id}' references unknown onFailNext node '${node.onFailNext}'.`);
    }
    if (node.kind === "ump" && !node.binding) {
      errors.push(`UMP node '${node.id}' is missing required 'binding'.`);
    }
    if (node.kind === "join" && !node.secondaryWorkpiece) {
      errors.push(`Join node '${node.id}' is missing required 'secondaryWorkpiece'.`);
    }
  }

  return errors;
}

function addWaste(acc: UmpWasteStream, delta: UmpWasteStream): UmpWasteStream {
  return {
    chipsMassKg: Number((acc.chipsMassKg + delta.chipsMassKg).toFixed(6)),
    powderWasteKg: Number((acc.powderWasteKg + delta.powderWasteKg).toFixed(6)),
    coolantLiters: Number((acc.coolantLiters + delta.coolantLiters).toFixed(6)),
    shieldGasLiters: Number((acc.shieldGasLiters + delta.shieldGasLiters).toFixed(6)),
    co2Kg: Number((acc.co2Kg + delta.co2Kg).toFixed(6)),
  };
}

/**
 * Executes a composed multi-step Process Plan graph, propagating `WorkpieceState`,
 * accumulating waste/KPIs, joining secondary workpieces, and handling bounded inspection rework loops.
 */
export function executeProcessPlan(
  plan: ProcessPlanDefinition,
  initialWorkpiece: WorkpieceState,
  options?: ExecuteProcessPlanOptions,
): ProcessPlanExecutionResult {
  const errors = validateProcessPlanGraph(plan);
  let totalWaste: UmpWasteStream = {
    chipsMassKg: 0,
    powderWasteKg: 0,
    coolantLiters: 0,
    shieldGasLiters: 0,
    co2Kg: 0,
  };

  if (errors.length > 0) {
    return {
      valid: false,
      errors,
      finalWorkpiece: initialWorkpiece,
      steps: [],
      reworkCount: 0,
      totalWaste,
    };
  }

  const engine = options?.engine ?? new UmpExecutionEngine();
  const defaultFidelity = options?.defaultFidelity ?? "L0-dae";
  const maxTotalSteps = options?.maxTotalSteps ?? 64;

  const nodeMap = new Map<string, ProcessPlanNode>();
  for (const node of plan.nodes) {
    nodeMap.set(node.id, node);
  }

  const visitCounts = new Map<string, number>();
  const reworkCounts = new Map<string, number>();
  const traces: ProcessPlanStepTrace[] = [];

  let currentWorkpiece = initialWorkpiece;
  let currentId: string | undefined = plan.entryNodeId;
  let totalRework = 0;

  while (currentId !== undefined) {
    if (traces.length >= maxTotalSteps) {
      return {
        valid: false,
        errors: [`Process plan '${plan.id}' exceeded maxTotalSteps (${maxTotalSteps}).`],
        finalWorkpiece: currentWorkpiece,
        steps: traces,
        reworkCount: totalRework,
        totalWaste,
      };
    }

    const node = nodeMap.get(currentId);
    if (!node) break;

    const iter = (visitCounts.get(node.id) ?? 0) + 1;
    visitCounts.set(node.id, iter);

    if (node.kind === "ump") {
      const fidelity = node.fidelity ?? defaultFidelity;
      const result = engine.execute({
        stepId: iter > 1 ? `${node.id}#${iter}` : node.id,
        binding: node.binding!,
        workpiece: currentWorkpiece,
        fidelity,
        parameters: {
          ...(node.binding?.processParameters ?? {}),
          ...(node.parameters ?? {}),
        },
        carbonIntensityKgPerKwh: plan.carbonIntensityKgPerKwh,
      });
      currentWorkpiece = result.workpieceOut;
      totalWaste = addWaste(totalWaste, result.waste);
      traces.push({ nodeId: node.id, kind: node.kind, iteration: iter, result });
      currentId = node.next;
    } else if (node.kind === "join") {
      const secondary = node.secondaryWorkpiece!;
      const primaryVol = currentWorkpiece.geometry.volumeMm3 ?? 0;
      const secondaryVol = secondary.geometry.volumeMm3 ?? 0;
      const primaryMass = currentWorkpiece.geometry.massKg ?? 0;
      const secondaryMass = secondary.geometry.massKg ?? 0;

      currentWorkpiece = {
        ...currentWorkpiece,
        geometry: {
          ...currentWorkpiece.geometry,
          volumeMm3: Number((primaryVol + secondaryVol).toFixed(3)),
          massKg: Number((primaryMass + secondaryMass).toFixed(6)),
        },
        features: [...currentWorkpiece.features, ...secondary.features],
        genealogy: [...currentWorkpiece.genealogy, ...secondary.genealogy],
        kpis: mergeWorkpieceKpis(currentWorkpiece.kpis, secondary.kpis),
      };
      traces.push({ nodeId: node.id, kind: node.kind, iteration: iter });
      currentId = node.next;
    } else {
      const inSpec = isWorkpieceInSpec(currentWorkpiece);
      traces.push({ nodeId: node.id, kind: node.kind, iteration: iter, inSpec });
      if (!inSpec && node.onFailNext) {
        const usedRework = reworkCounts.get(node.id) ?? 0;
        const limit = node.maxReworkLoops ?? 2;
        if (usedRework < limit) {
          reworkCounts.set(node.id, usedRework + 1);
          totalRework += 1;
          currentId = node.onFailNext;
          continue;
        }
      }
      currentId = node.next;
    }
  }

  return {
    valid: true,
    errors: [],
    finalWorkpiece: currentWorkpiece,
    steps: traces,
    reworkCount: totalRework,
    totalWaste,
  };
}
