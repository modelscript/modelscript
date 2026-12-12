// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Unidirectional Flushing (UDF) Sequence Planner.
 *
 * Sequences hydrant/pipe flushing runs to achieve scouring velocities (>= 1.5 m/s)
 * while maintaining minimum system pressures (>= 14.0 m) across customer junctions.
 */

import type { EpanetNetwork } from "../types.js";
import { solveHydraulics } from "./todini-ggm.js";

export interface FlushingOptions {
  targetScourVelocityMps?: number | undefined; // default: 1.5 m/s (~5 ft/s)
  minSystemPressureM?: number | undefined; // default: 14.0 m (~20 psi)
  flushFlowStepLps?: number | undefined; // default: 10.0 L/s
  maxFlushFlowLps?: number | undefined; // default: 150.0 L/s
  pipeIds?: string[] | undefined; // pipes to flush (defaults to all open pipes)
}

export interface FlushingStepResult {
  sequenceOrder: number;
  pipeId: string;
  hydrantNodeId: string;
  requiredFlushFlowLps: number;
  achievedVelocityMps: number;
  minSystemPressureM: number;
  scourAchieved: boolean;
  pressureCompliant: boolean;
}

export interface FlushingPlanResult {
  steps: FlushingStepResult[];
  compliantCount: number;
  totalFlushVolumeM3: number;
}

export function planUnidirectionalFlushing(net: EpanetNetwork, options?: FlushingOptions): FlushingPlanResult {
  const targetVel = options?.targetScourVelocityMps ?? 1.5;
  const minSysP = options?.minSystemPressureM ?? 14.0;
  const stepLps = options?.flushFlowStepLps ?? 10.0;
  const maxLps = options?.maxFlushFlowLps ?? 150.0;

  const targetPipes = options?.pipeIds
    ? net.pipes.filter((p) => options.pipeIds!.includes(p.id))
    : net.pipes.filter((p) => p.status !== "CLOSED");

  const steps: FlushingStepResult[] = [];
  let totalFlushVolumeM3 = 0.0;

  for (let i = 0; i < targetPipes.length; i++) {
    const pipe = targetPipes[i]!;
    const hydrantNodeId = pipe.node2;
    const baseDem = net.junctions.find((j) => j.id === hydrantNodeId)?.demand ?? 0.0;

    let bestFlow = 0.0;
    let bestVel = 0.0;
    let bestMinP = 0.0;
    let scourOk = false;
    let pressOk = true;

    for (let qFlush = stepLps; qFlush <= maxLps; qFlush += stepLps) {
      const demandOverrides = new Map<string, number>();
      demandOverrides.set(hydrantNodeId.toLowerCase(), baseDem + qFlush);
      const res = solveHydraulics(net, { demandOverrides, maxIterations: 30, tolerance: 1e-2 });
      const vel = Math.abs(res.linkVelocities.get(pipe.id) ?? 0.0);

      let minP = Number.POSITIVE_INFINITY;
      for (const j of net.junctions) {
        const p = res.nodePressures.get(j.id) ?? 0.0;
        if (p < minP) minP = p;
      }
      if (!Number.isFinite(minP)) minP = 0.0;

      bestFlow = qFlush;
      bestVel = vel;
      bestMinP = minP;
      scourOk = vel >= targetVel;
      pressOk = minP >= minSysP;
      if (scourOk || !pressOk) break;
    }

    // Assume 15-minute flush per segment to estimate water volume
    totalFlushVolumeM3 += (bestFlow / 1000.0) * 900.0;
    steps.push({
      sequenceOrder: i + 1,
      pipeId: pipe.id,
      hydrantNodeId,
      requiredFlushFlowLps: bestFlow,
      achievedVelocityMps: bestVel,
      minSystemPressureM: bestMinP,
      scourAchieved: scourOk,
      pressureCompliant: pressOk,
    });
  }

  return {
    steps,
    compliantCount: steps.filter((s) => s.scourAchieved && s.pressureCompliant).length,
    totalFlushVolumeM3,
  };
}
