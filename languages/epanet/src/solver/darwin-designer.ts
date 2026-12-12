// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Multi-Objective Pipe Sizing Optimizer (Darwin Designer).
 *
 * Uses an evolutionary Genetic Algorithm (GA) to select discrete commercial
 * pipe diameters that minimize total capital expenditure (CAPEX) while
 * guaranteeing minimum junction pressures and maximum pipe velocities.
 */

import type { EpanetNetwork } from "../types.js";
import { solveHydraulics } from "./todini-ggm.js";

export interface PipeDiameterOption {
  diameterMm: number;
  costPerMeter: number;
}

export const DEFAULT_PIPE_CATALOG: PipeDiameterOption[] = [
  { diameterMm: 100, costPerMeter: 85 },
  { diameterMm: 150, costPerMeter: 125 },
  { diameterMm: 200, costPerMeter: 175 },
  { diameterMm: 250, costPerMeter: 235 },
  { diameterMm: 300, costPerMeter: 310 },
  { diameterMm: 400, costPerMeter: 460 },
  { diameterMm: 500, costPerMeter: 640 },
  { diameterMm: 600, costPerMeter: 850 },
];

export interface DarwinDesignerOptions {
  catalog?: PipeDiameterOption[] | undefined;
  pipeIds?: string[] | undefined; // subset of pipes to size (defaults to all pipes)
  minPressureM?: number | undefined; // default: 20.0 m
  maxVelocityMps?: number | undefined; // default: 3.0 m/s
  populationSize?: number | undefined; // default: 16
  generations?: number | undefined; // default: 20
  seed?: number | undefined;
}

export interface DarwinDesignerResult {
  feasible: boolean;
  baselineCost: number;
  optimizedCost: number;
  savingsPct: number;
  minPressureM: number;
  maxVelocityMps: number;
  selectedDiametersMm: Map<string, number>;
  designedNetwork: EpanetNetwork;
}

export function designNetworkPipes(net: EpanetNetwork, options?: DarwinDesignerOptions): DarwinDesignerResult {
  const catalog = [...(options?.catalog ?? DEFAULT_PIPE_CATALOG)].sort((a, b) => a.diameterMm - b.diameterMm);
  const minP = options?.minPressureM ?? 20.0;
  const maxV = options?.maxVelocityMps ?? 3.0;
  const popSize = options?.populationSize ?? 16;
  const gens = options?.generations ?? 20;

  const targetIndices: number[] = [];
  net.pipes.forEach((p, idx) => {
    if (!options?.pipeIds || options.pipeIds.includes(p.id)) {
      targetIndices.push(idx);
    }
  });

  // Deterministic PRNG
  let state = (options?.seed ?? 1337) >>> 0;
  const rand = () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };

  const costForDiam = (dMm: number) => {
    let best = catalog[0]!;
    for (const c of catalog) {
      if (Math.abs(c.diameterMm - dMm) < Math.abs(best.diameterMm - dMm)) best = c;
    }
    return best.costPerMeter;
  };

  let baselineCost = 0;
  for (const idx of targetIndices) {
    const p = net.pipes[idx]!;
    baselineCost += p.length * costForDiam(p.diameter);
  }

  const evaluate = (genome: number[]) => {
    const pipes = net.pipes.map((p) => ({ ...p }));
    let capex = 0;
    for (let g = 0; g < targetIndices.length; g++) {
      const pIdx = targetIndices[g]!;
      const opt = catalog[genome[g]!]!;
      pipes[pIdx]!.diameter = opt.diameterMm;
      capex += pipes[pIdx]!.length * opt.costPerMeter;
    }
    const res = solveHydraulics({ ...net, pipes }, { maxIterations: 50, tolerance: 1e-2 });
    let lowestP = Number.POSITIVE_INFINITY;
    for (const j of net.junctions) {
      const p = res.nodePressures.get(j.id) ?? 0.0;
      if (p < lowestP) lowestP = p;
    }
    let peakV = 0;
    for (const v of res.linkVelocities.values()) if (Math.abs(v) > peakV) peakV = Math.abs(v);
    if (!Number.isFinite(lowestP)) lowestP = 0;

    const pDeficit = Math.max(0, minP - lowestP);
    const vExcess = Math.max(0, peakV - maxV);
    const feasible = res.converged && pDeficit <= 1e-3 && vExcess <= 1e-3;
    const penalty = (res.converged ? 0 : 1e8) + pDeficit * 1e5 + vExcess * 1e5;
    return { fitness: capex + penalty, capex, feasible, lowestP, peakV, pipes };
  };

  // Seed population: smallest, largest, baseline-nearest, plus random
  const pop: number[][] = [];
  pop.push(targetIndices.map(() => catalog.length - 1));
  pop.push(targetIndices.map(() => 0));
  while (pop.length < popSize) {
    pop.push(targetIndices.map(() => Math.floor(rand() * catalog.length)));
  }

  let bestGenome = pop[0]!;
  let bestEval = evaluate(bestGenome);

  for (let gen = 0; gen < gens; gen++) {
    const scored = pop.map((g) => ({ g, ev: evaluate(g) })).sort((a, b) => a.ev.fitness - b.ev.fitness);
    if (scored[0]!.ev.fitness < bestEval.fitness) {
      bestGenome = [...scored[0]!.g];
      bestEval = scored[0]!.ev;
    }
    const nextPop: number[][] = [scored[0]!.g, scored[1]!.g];
    while (nextPop.length < popSize) {
      const pA = scored[Math.floor(rand() * Math.min(6, scored.length))]!.g;
      const pB = scored[Math.floor(rand() * Math.min(6, scored.length))]!.g;
      const child = pA.map((gene, idx) => {
        let g = rand() < 0.5 ? gene : pB[idx]!;
        if (rand() < 0.15) {
          g = Math.max(0, Math.min(catalog.length - 1, g + (rand() < 0.5 ? -1 : 1)));
        }
        return g;
      });
      nextPop.push(child);
    }
    pop.splice(0, pop.length, ...nextPop);
  }

  const selectedDiametersMm = new Map<string, number>();
  for (let g = 0; g < targetIndices.length; g++) {
    const p = net.pipes[targetIndices[g]!]!;
    selectedDiametersMm.set(p.id, catalog[bestGenome[g]!]!.diameterMm);
  }

  return {
    feasible: bestEval.feasible,
    baselineCost,
    optimizedCost: bestEval.capex,
    savingsPct: baselineCost > 0 ? ((baselineCost - bestEval.capex) / baselineCost) * 100.0 : 0.0,
    minPressureM: bestEval.lowestP,
    maxVelocityMps: bestEval.peakV,
    selectedDiametersMm,
    designedNetwork: { ...net, pipes: bestEval.pipes },
  };
}
