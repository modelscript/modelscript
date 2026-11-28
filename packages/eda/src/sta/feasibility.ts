// SPDX-License-Identifier: AGPL-3.0-or-later

import { Hc4Contractor, Interval, type NonlinearConstraint } from "@modelscript/runtime";

export interface EdaFeasibilitySpec {
  logicDepth: number;
  cellAreaUm2: number;
  /** Delay-voltage product per logic stage (V * ns, default: 0.22). */
  delayPerStageVNs?: number | undefined;
  /** Effective switched capacitance per cycle in pF (default: 8.0 pF). */
  switchCapPf?: number | undefined;
  /** Maximum allowed dynamic power in mW. */
  maxPowerMw: number;
  /** Maximum allowed core die area in um^2. */
  maxCoreAreaUm2: number;
  clockPeriodRangeNs: [number, number];
  vddRangeV: [number, number];
  utilizationRange: [number, number];
}

export interface EdaFeasibilityResult {
  feasible: boolean;
  iterations: number;
  clockPeriodNs: [number, number];
  vddV: [number, number];
  utilization: [number, number];
}

/**
 * Contracts the feasible `(clockPeriodNs, vddV, utilization)` chip design space against
 * nonlinear timing, dynamic power (`C * Vdd^2 / T`), and core-area constraints using
 * `@modelscript/runtime`'s `Hc4Contractor`.
 */
export function contractEdaDesignSpace(spec: EdaFeasibilitySpec): EdaFeasibilityResult {
  const kDelay = Math.max(0.01, spec.logicDepth * (spec.delayPerStageVNs ?? 0.22));
  const capPf = Math.max(0.01, spec.switchCapPf ?? 8.0);

  const box = new Map<string, Interval>([
    ["period", new Interval(spec.clockPeriodRangeNs[0], spec.clockPeriodRangeNs[1])],
    ["vdd", new Interval(spec.vddRangeV[0], spec.vddRangeV[1])],
    ["util", new Interval(spec.utilizationRange[0], spec.utilizationRange[1])],
  ]);

  const constraints: NonlinearConstraint[] = [
    // Timing: kDelay / vdd - period <= 0
    {
      expr: {
        kind: "sub",
        left: { kind: "div", left: { kind: "const", value: kDelay }, right: { kind: "var", name: "vdd" } },
        right: { kind: "var", name: "period" },
      },
      rel: "<=",
      rhs: 0,
    },
    // Dynamic power (mW): capPf * vdd^2 / period <= maxPowerMw
    {
      expr: {
        kind: "div",
        left: {
          kind: "mul",
          left: { kind: "const", value: capPf },
          right: { kind: "sqr", child: { kind: "var", name: "vdd" } },
        },
        right: { kind: "var", name: "period" },
      },
      rel: "<=",
      rhs: spec.maxPowerMw,
    },
    // Area: cellAreaUm2 / util <= maxCoreAreaUm2
    {
      expr: {
        kind: "div",
        left: { kind: "const", value: spec.cellAreaUm2 },
        right: { kind: "var", name: "util" },
      },
      rel: "<=",
      rhs: spec.maxCoreAreaUm2,
    },
  ];

  let feasible = true;
  let iterations = 0;
  for (let iter = 0; iter < 16; iter++) {
    iterations += 1;
    const prevWidth = box.get("period")!.width + box.get("vdd")!.width + box.get("util")!.width;

    for (const c of constraints) {
      if (!Hc4Contractor.revise(c, box)) {
        feasible = false;
        break;
      }
    }
    if (!feasible) break;

    for (const iv of box.values()) {
      if (Number.isNaN(iv.lo) || Number.isNaN(iv.hi) || iv.lo > iv.hi) {
        feasible = false;
        break;
      }
    }
    if (!feasible) break;

    const nextWidth = box.get("period")!.width + box.get("vdd")!.width + box.get("util")!.width;
    if (Math.abs(prevWidth - nextWidth) < 1e-6) break;
  }

  const pIv = box.get("period")!;
  const vIv = box.get("vdd")!;
  const uIv = box.get("util")!;

  return {
    feasible,
    iterations,
    clockPeriodNs: [Number(pIv.lo.toFixed(4)), Number(pIv.hi.toFixed(4))],
    vddV: [Number(vIv.lo.toFixed(4)), Number(vIv.hi.toFixed(4))],
    utilization: [Number(uIv.lo.toFixed(4)), Number(uIv.hi.toFixed(4))],
  };
}
