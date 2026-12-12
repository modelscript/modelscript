// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Automated Fire Flow Analysis Engine.
 *
 * Evaluates each candidate hydrant/junction via bisection over added fire demand
 * to determine maximum available fire flow while maintaining:
 * 1. Minimum residual pressure at the flowing hydrant
 * 2. Minimum system-wide pressure at all other demand junctions
 * 3. Maximum allowable pipe velocity across distribution mains
 */

import type { EpanetNetwork } from "../types.js";
import { solveHydraulics } from "./todini-ggm.js";

export interface FireFlowOptions {
  /** Target junction IDs (defaults to all junctions with elevation). */
  nodeIds?: string[] | undefined;
  /** Needed fire flow [L/s] to test pass/fail against (default: 63.1 L/s ~ 1000 GPM). */
  neededFireFlowLps?: number | undefined;
  /** Minimum allowable residual pressure at hydrant [m] (default: 14.06 m ~ 20 psi). */
  minResidualPressureM?: number | undefined;
  /** Minimum allowable pressure at all other system junctions [m] (default: 14.06 m ~ 20 psi). */
  minSystemPressureM?: number | undefined;
  /** Maximum allowable pipe velocity [m/s] (default: 3.0 m/s). */
  maxPipeVelocityMps?: number | undefined;
  /** Upper bound for available fire flow search [L/s] (default: 250 L/s). */
  maxFireFlowLps?: number | undefined;
  /** Use WASM Sparse LDL^T kernel when available. */
  useWasm?: boolean | undefined;
}

export interface HydrantFireFlowResult {
  nodeId: string;
  availableFireFlowLps: number;
  neededFireFlowLps: number;
  passed: boolean;
  hydrantPressureM: number;
  minSystemPressureM: number;
  limitingNodeId: string;
  maxPipeVelocityMps: number;
  limitingConstraint: "RESIDUAL_PRESSURE" | "SYSTEM_PRESSURE" | "PIPE_VELOCITY" | "MAX_FLOW";
}

export interface FireFlowAnalysisResult {
  hydrants: HydrantFireFlowResult[];
  passedCount: number;
  failedCount: number;
  criticalHydrantId: string;
  minAvailableFireFlowLps: number;
}

export function solveFireFlowAnalysis(net: EpanetNetwork, options?: FireFlowOptions): FireFlowAnalysisResult {
  const needed = options?.neededFireFlowLps ?? 63.1;
  const minResid = options?.minResidualPressureM ?? 14.06;
  const minSysP = options?.minSystemPressureM ?? 14.06;
  const maxVel = options?.maxPipeVelocityMps ?? 3.0;
  const maxFlow = options?.maxFireFlowLps ?? 250.0;
  const useWasm = options?.useWasm ?? false;

  const targetIds = options?.nodeIds ?? net.junctions.map((j) => j.id);
  const baseDemands = new Map<string, number>();
  for (const j of net.junctions) {
    baseDemands.set(j.id.toLowerCase(), j.demand);
  }

  const results: HydrantFireFlowResult[] = [];

  for (const nodeId of targetIds) {
    const key = nodeId.toLowerCase();
    const baseDem = baseDemands.get(key) ?? 0.0;

    const evaluate = (fireLps: number) => {
      const demandOverrides = new Map<string, number>(baseDemands);
      demandOverrides.set(key, baseDem + fireLps);
      const res = solveHydraulics(net, { demandOverrides, useWasm, maxIterations: 30, tolerance: 1e-2 });
      const hydP = res.nodePressures.get(nodeId) ?? 0.0;
      let lowestSysP = Number.POSITIVE_INFINITY;
      let limitingNode = nodeId;
      for (const j of net.junctions) {
        if (j.id.toLowerCase() === key) continue;
        const p = res.nodePressures.get(j.id) ?? 0.0;
        if (p < lowestSysP) {
          lowestSysP = p;
          limitingNode = j.id;
        }
      }
      if (!Number.isFinite(lowestSysP)) lowestSysP = hydP;

      let peakVel = 0.0;
      for (const v of res.linkVelocities.values()) {
        const av = Math.abs(v);
        if (av > peakVel) peakVel = av;
      }

      let constraint: HydrantFireFlowResult["limitingConstraint"] = "MAX_FLOW";
      let feasible = res.converged;
      if (hydP < minResid) {
        feasible = false;
        constraint = "RESIDUAL_PRESSURE";
        limitingNode = nodeId;
      } else if (lowestSysP < minSysP) {
        feasible = false;
        constraint = "SYSTEM_PRESSURE";
      } else if (peakVel > maxVel) {
        feasible = false;
        constraint = "PIPE_VELOCITY";
      }
      return { feasible, hydP, lowestSysP, limitingNode, peakVel, constraint };
    };

    let lo = 0.0;
    let hi = maxFlow;
    let bestEval = evaluate(0.0);
    let lastConstraint: HydrantFireFlowResult["limitingConstraint"] = "MAX_FLOW";

    if (bestEval.feasible) {
      const topEval = evaluate(maxFlow);
      if (topEval.feasible) {
        lo = maxFlow;
        bestEval = topEval;
      } else {
        lastConstraint = topEval.constraint;
        for (let iter = 0; iter < 12; iter++) {
          const mid = 0.5 * (lo + hi);
          const ev = evaluate(mid);
          if (ev.feasible) {
            lo = mid;
            bestEval = ev;
          } else {
            hi = mid;
            lastConstraint = ev.constraint;
          }
          if (hi - lo < 0.25) break;
        }
      }
    } else {
      lastConstraint = bestEval.constraint;
    }

    results.push({
      nodeId,
      availableFireFlowLps: lo,
      neededFireFlowLps: needed,
      passed: lo >= needed,
      hydrantPressureM: bestEval.hydP,
      minSystemPressureM: bestEval.lowestSysP,
      limitingNodeId: bestEval.limitingNode,
      maxPipeVelocityMps: bestEval.peakVel,
      limitingConstraint: lo >= maxFlow - 0.5 ? "MAX_FLOW" : lastConstraint,
    });
  }

  let passedCount = 0;
  let minAvail = Number.POSITIVE_INFINITY;
  let criticalId = results[0]?.nodeId ?? "";
  for (const r of results) {
    if (r.passed) passedCount++;
    if (r.availableFireFlowLps < minAvail) {
      minAvail = r.availableFireFlowLps;
      criticalId = r.nodeId;
    }
  }

  return {
    hydrants: results,
    passedCount,
    failedCount: results.length - passedCount,
    criticalHydrantId: criticalId,
    minAvailableFireFlowLps: Number.isFinite(minAvail) ? minAvail : 0.0,
  };
}
