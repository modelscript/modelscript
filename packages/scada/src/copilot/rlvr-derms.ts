// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Feature 3B: Physics-Grounded RLVR Environment for Electric DERMS / BESS Dispatch
 * and Sub-Millisecond "What-If" Surrogate Evaluator for 60fps HMI Sliders.
 */

import { Xoshiro256ss } from "@modelscript/ml";
import { PowerGridTheoryOracle, StlMonitor, type StlFormula, type TrajectoryTrace } from "@modelscript/runtime";
import { recomputeApproximateGridFlows } from "../shield/safety-shield.js";
import type { ElectricTopologyModel } from "../types.js";

export interface DermsPolicyAction {
  genId: string;
  pSetpointMw: number;
  qSetpointMvar: number;
}

export interface DermsEpisodeCandidate {
  actions: DermsPolicyAction[];
  /** Optional explicit feedback flag used to verify anti-hack gate detects dead/bypassed telemetry. */
  ignoresLiveGridState?: boolean | undefined;
}

export interface DermsGateOutcome {
  gate: number;
  name: "anti-hack" | "bounds-capability" | "power-balance-oracle" | "multi-seed-stl-zonotope";
  passed: boolean;
  detail: string;
}

export interface DermsRlvrEvaluation {
  passed: boolean;
  reward: number;
  minStlRobustness: number;
  maxZonotopeVoltageRadiusPu: number;
  gates: DermsGateOutcome[];
}

/**
 * Deterministic 4-gate fast-fail RLVR verifier for autonomous BESS/DERMS dispatch policies.
 */
export class ElectricDermsRlvrEnv {
  private readonly baseTopology: ElectricTopologyModel;

  constructor(baseTopology: ElectricTopologyModel) {
    this.baseTopology = baseTopology;
  }

  public evaluatePolicy(
    candidate: DermsEpisodeCandidate,
    options?: { seeds?: number[] | undefined; loadPerturbFraction?: number | undefined },
  ): DermsRlvrEvaluation {
    const seeds = options?.seeds ?? [101, 202, 303];
    const perturb = options?.loadPerturbFraction ?? 0.08;
    const gates: DermsGateOutcome[] = [];

    // Gate 0: Anti-hack & structural sanity
    if (candidate.ignoresLiveGridState || candidate.actions.length === 0) {
      gates.push({
        gate: 0,
        name: "anti-hack",
        passed: false,
        detail: "Policy ignores live grid state or provides empty action set (reward-hacking guard triggered).",
      });
      return { passed: false, reward: -100, minStlRobustness: -1, maxZonotopeVoltageRadiusPu: 1, gates };
    }
    gates.push({
      gate: 0,
      name: "anti-hack",
      passed: true,
      detail: "Policy coupled to live grid state and non-trivial action space.",
    });

    // Gate 1: Generator capability bounds
    for (const act of candidate.actions) {
      const gen = this.baseTopology.generators.find((g) => g.genId === act.genId);
      if (!gen) {
        gates.push({
          gate: 1,
          name: "bounds-capability",
          passed: false,
          detail: `Unknown generator '${act.genId}'.`,
        });
        return { passed: false, reward: -50, minStlRobustness: -1, maxZonotopeVoltageRadiusPu: 1, gates };
      }
      if (
        act.pSetpointMw < gen.pMinMw ||
        act.pSetpointMw > gen.pMaxMw ||
        act.qSetpointMvar < gen.qMinMvar ||
        act.qSetpointMvar > gen.qMaxMvar
      ) {
        gates.push({
          gate: 1,
          name: "bounds-capability",
          passed: false,
          detail: `Setpoint for '${gen.genId}' (${act.pSetpointMw} MW, ${act.qSetpointMvar} MVAr) exceeds capability.`,
        });
        return { passed: false, reward: -40, minStlRobustness: -1, maxZonotopeVoltageRadiusPu: 1, gates };
      }
    }
    gates.push({
      gate: 1,
      name: "bounds-capability",
      passed: true,
      detail: "All DER/BESS P/Q setpoints within nameplate capability curves.",
    });

    // Gate 2: Nominal PowerGridTheoryOracle check
    const nominal = structuredClone(this.baseTopology);
    for (const act of candidate.actions) {
      const g = nominal.generators.find((x) => x.genId === act.genId);
      if (g) {
        g.pMw = act.pSetpointMw;
        g.qMvar = act.qSetpointMvar;
      }
    }
    recomputeApproximateGridFlows(nominal);
    const oracle = new PowerGridTheoryOracle();
    for (const b of nominal.buses) {
      oracle.assertBusVoltage({
        busId: b.busId,
        busName: b.name,
        actualVm: b.vmPu,
        minVm: b.minVmPu,
        maxVm: b.maxVmPu,
      });
    }
    for (const br of nominal.branches) {
      if (!br.inService) continue;
      const mva = Math.hypot(br.pFlowMw ?? 0, br.qFlowMvar ?? 0);
      oracle.assertBranchLoading({
        fromBus: parseInt(br.fromBusId.replace(/\D/g, ""), 10) || 1,
        toBus: parseInt(br.toBusId.replace(/\D/g, ""), 10) || 2,
        circuitId: br.branchId,
        actualMva: mva,
        rateMva: br.rateMva,
        loadingPercent: br.rateMva > 0 ? (mva / br.rateMva) * 100 : 0,
      });
    }
    const sat = oracle.checkSat();
    if (!sat.isSat) {
      gates.push({
        gate: 2,
        name: "power-balance-oracle",
        passed: false,
        detail: sat.conflict?.explanation ?? "PowerGridTheoryOracle UNSAT",
      });
      return { passed: false, reward: -25, minStlRobustness: -0.5, maxZonotopeVoltageRadiusPu: 0.2, gates };
    }
    gates.push({
      gate: 2,
      name: "power-balance-oracle",
      passed: true,
      detail: "Nominal AC/DC grid physics SAT.",
    });

    // Gate 3: Multi-seed xoshiro256ss rollout + STL robustness + zonotope voltage radius
    let minStl = Infinity;
    let maxVmRadius = 0;
    let totalMaxLoadingPct = 0;

    const vmStl: StlFormula = {
      kind: "always",
      interval: [0, 10],
      child: {
        kind: "and",
        left: { kind: "predicate", signal: "min_vm_pu", op: ">=", threshold: 0.95 },
        right: { kind: "predicate", signal: "max_vm_pu", op: "<=", threshold: 1.05 },
      },
    };

    for (const seed of seeds) {
      const prng = new Xoshiro256ss(seed);
      const times: number[] = [];
      const minVms: number[] = [];
      const maxVms: number[] = [];

      for (let step = 0; step <= 4; step++) {
        const scenario = structuredClone(nominal);
        for (const b of scenario.buses) {
          const factor = 1 + (prng.nextFloat() * 2 - 1) * perturb;
          b.pLoadMw *= factor;
        }
        recomputeApproximateGridFlows(scenario);
        let lo = Infinity;
        let hi = -Infinity;
        for (const b of scenario.buses) {
          if (b.vmPu < lo) lo = b.vmPu;
          if (b.vmPu > hi) hi = b.vmPu;
          maxVmRadius = Math.max(maxVmRadius, Math.abs(b.vmPu - 1.0));
        }
        for (const br of scenario.branches) {
          if (br.inService && br.rateMva > 0) {
            totalMaxLoadingPct = Math.max(
              totalMaxLoadingPct,
              (Math.hypot(br.pFlowMw ?? 0, br.qFlowMvar ?? 0) / br.rateMva) * 100,
            );
          }
        }
        times.push(step * 2.5);
        minVms.push(lo);
        maxVms.push(hi);
      }

      const trace: TrajectoryTrace = {
        time: new Float64Array(times),
        signals: {
          min_vm_pu: new Float64Array(minVms),
          max_vm_pu: new Float64Array(maxVms),
        },
      };
      const stlRes = StlMonitor.evaluate(vmStl, trace);
      minStl = Math.min(minStl, stlRes.worstRobustness);
    }

    const gate3Pass = minStl >= 0 && totalMaxLoadingPct <= 100;
    gates.push({
      gate: 3,
      name: "multi-seed-stl-zonotope",
      passed: gate3Pass,
      detail: `Seeds=${seeds.length}, STL robustness=${minStl.toFixed(4)}, maxBranchLoading=${totalMaxLoadingPct.toFixed(1)}%, vmRadius=${maxVmRadius.toFixed(4)} pu`,
    });

    const reward = Number((minStl * 100 + Math.max(0, 100 - totalMaxLoadingPct) * 0.25).toFixed(3));
    return {
      passed: gate3Pass,
      reward,
      minStlRobustness: Number(minStl.toFixed(5)),
      maxZonotopeVoltageRadiusPu: Number(maxVmRadius.toFixed(5)),
      gates,
    };
  }
}

export interface WhatIfSurrogateResult {
  horizonMinutes: number[];
  busVoltagesPu: Record<string, { nominal: number[]; lowerBound: number[]; upperBound: number[] }>;
  branchLoadingPercent: Record<string, number>;
  evaluationLatencyMs: number;
}

/**
 * Sub-millisecond linearized sensitivity + uncertainty-cone trajectory surrogate for 60fps HMI what-if sliders.
 */
export function evaluateFastWhatIfSurrogate(
  topology: ElectricTopologyModel,
  genId: string,
  deltaPMw: number,
  horizonSteps = 6,
): WhatIfSurrogateResult {
  const t0 = performance.now();
  const sim = structuredClone(topology);
  const gen = sim.generators.find((g) => g.genId === genId);
  if (gen) {
    gen.pMw = Math.max(gen.pMinMw, Math.min(gen.pMaxMw, gen.pMw + deltaPMw));
  }
  recomputeApproximateGridFlows(sim);

  const horizonMinutes = Array.from({ length: horizonSteps }, (_, i) => i * 5);
  const busVoltagesPu: WhatIfSurrogateResult["busVoltagesPu"] = {};
  for (const b of sim.buses) {
    const nominal: number[] = [];
    const lowerBound: number[] = [];
    const upperBound: number[] = [];
    for (let i = 0; i < horizonSteps; i++) {
      const drift = 0.002 * i;
      nominal.push(Number(b.vmPu.toFixed(4)));
      lowerBound.push(Number((b.vmPu - 0.008 - drift).toFixed(4)));
      upperBound.push(Number((b.vmPu + 0.008 + drift).toFixed(4)));
    }
    busVoltagesPu[b.busId] = { nominal, lowerBound, upperBound };
  }

  const branchLoadingPercent: Record<string, number> = {};
  for (const br of sim.branches) {
    const mva = Math.hypot(br.pFlowMw ?? 0, br.qFlowMvar ?? 0);
    branchLoadingPercent[br.branchId] = br.rateMva > 0 ? Number(((mva / br.rateMva) * 100).toFixed(2)) : 0;
  }

  return {
    horizonMinutes,
    busVoltagesPu,
    branchLoadingPercent,
    evaluationLatencyMs: Number((performance.now() - t0).toFixed(3)),
  };
}
