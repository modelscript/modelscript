// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Topology-Preserving Network Skeletonizer (Skelebrator).
 *
 * Reduces large municipal water networks by:
 * 1. Trimming dead-end junctions/pipes (aggregating demands upstream)
 * 2. Merging series pipes at zero-demand degree-2 junctions (equivalent C_eq)
 * 3. Combining parallel pipes between identical endpoints
 */

import type { EpanetJunction, EpanetNetwork, EpanetPipe } from "../types.js";

export interface SkeletonizationOptions {
  trimDeadEnds?: boolean | undefined; // default: true
  mergeSeriesPipes?: boolean | undefined; // default: true
  mergeParallelPipes?: boolean | undefined; // default: true
  maxPasses?: number | undefined; // default: 5
}

export interface SkeletonizationResult {
  network: EpanetNetwork;
  deadEndsTrimmed: number;
  seriesMerged: number;
  parallelMerged: number;
}

export function skeletonizeNetwork(net: EpanetNetwork, options?: SkeletonizationOptions): SkeletonizationResult {
  const trimDead = options?.trimDeadEnds ?? true;
  const mergeSeries = options?.mergeSeriesPipes ?? true;
  const mergeParallel = options?.mergeParallelPipes ?? true;
  const maxPasses = options?.maxPasses ?? 5;

  let junctions: EpanetJunction[] = net.junctions.map((j) => ({ ...j }));
  let pipes: EpanetPipe[] = net.pipes.map((p) => ({ ...p }));

  const protectedNodes = new Set<string>([
    ...net.reservoirs.map((r) => r.id.toLowerCase()),
    ...net.tanks.map((t) => t.id.toLowerCase()),
  ]);
  for (const pu of net.pumps) {
    protectedNodes.add(pu.node1.toLowerCase());
    protectedNodes.add(pu.node2.toLowerCase());
  }
  for (const v of net.valves) {
    protectedNodes.add(v.node1.toLowerCase());
    protectedNodes.add(v.node2.toLowerCase());
  }

  let deadEndsTrimmed = 0;
  let seriesMerged = 0;
  let parallelMerged = 0;

  for (let pass = 0; pass < maxPasses; pass++) {
    let changed = false;

    const buildAdj = () => {
      const adj = new Map<string, EpanetPipe[]>();
      for (const p of pipes) {
        const k1 = p.node1.toLowerCase();
        const k2 = p.node2.toLowerCase();
        if (!adj.has(k1)) adj.set(k1, []);
        if (!adj.has(k2)) adj.set(k2, []);
        adj.get(k1)!.push(p);
        adj.get(k2)!.push(p);
      }
      return adj;
    };

    // 1. Dead-end trimming
    if (trimDead) {
      const adj = buildAdj();
      const removedPipes = new Set<string>();
      const removedJuncs = new Set<string>();
      const jMap = new Map(junctions.map((j) => [j.id.toLowerCase(), j]));

      for (const j of junctions) {
        const jKey = j.id.toLowerCase();
        if (protectedNodes.has(jKey)) continue;
        const inc = adj.get(jKey) ?? [];
        if (inc.length === 1) {
          const p = inc[0]!;
          if (removedPipes.has(p.id)) continue;
          const otherId = p.node1.toLowerCase() === jKey ? p.node2.toLowerCase() : p.node1.toLowerCase();
          const otherJ = jMap.get(otherId);
          if (!otherJ && Math.abs(j.demand) > 1e-6) continue;
          if (otherJ) otherJ.demand += j.demand;
          removedPipes.add(p.id);
          removedJuncs.add(jKey);
          deadEndsTrimmed++;
          changed = true;
        }
      }
      if (removedPipes.size > 0) {
        pipes = pipes.filter((p) => !removedPipes.has(p.id));
        junctions = junctions.filter((j) => !removedJuncs.has(j.id.toLowerCase()));
      }
    }

    // 2. Series pipe merging at zero-demand degree-2 junctions
    if (mergeSeries) {
      const adj = buildAdj();
      const removedPipes = new Set<string>();
      const removedJuncs = new Set<string>();
      const newPipes: EpanetPipe[] = [];

      for (const j of junctions) {
        const jKey = j.id.toLowerCase();
        if (protectedNodes.has(jKey) || Math.abs(j.demand) > 1e-6) continue;
        const inc = adj.get(jKey) ?? [];
        if (inc.length === 2) {
          const p1 = inc[0]!;
          const p2 = inc[1]!;
          if (removedPipes.has(p1.id) || removedPipes.has(p2.id)) continue;
          if (p1.status !== p2.status || p1.diameter !== p2.diameter) continue;
          const nA = p1.node1.toLowerCase() === jKey ? p1.node2 : p1.node1;
          const nB = p2.node1.toLowerCase() === jKey ? p2.node2 : p2.node1;
          if (nA.toLowerCase() === nB.toLowerCase()) continue;

          // Equivalent Hazen-Williams C for series pipes of equal diameter
          const lTot = p1.length + p2.length;
          const term = p1.length / Math.pow(p1.roughness, 1.852) + p2.length / Math.pow(p2.roughness, 1.852);
          const cEq = Math.pow(lTot / Math.max(1e-12, term), 1 / 1.852);

          removedPipes.add(p1.id);
          removedPipes.add(p2.id);
          removedJuncs.add(jKey);
          newPipes.push({
            ...p1,
            id: `${p1.id}_${p2.id}`,
            node1: nA,
            node2: nB,
            length: lTot,
            roughness: cEq,
            minorLoss: p1.minorLoss + p2.minorLoss,
          });
          seriesMerged++;
          changed = true;
        }
      }
      if (newPipes.length > 0) {
        pipes = [...pipes.filter((p) => !removedPipes.has(p.id)), ...newPipes];
        junctions = junctions.filter((j) => !removedJuncs.has(j.id.toLowerCase()));
      }
    }

    // 3. Parallel pipe merging
    if (mergeParallel) {
      const pairMap = new Map<string, EpanetPipe[]>();
      for (const p of pipes) {
        const a = p.node1.toLowerCase();
        const b = p.node2.toLowerCase();
        const key = a < b ? `${a}::${b}::${p.status}` : `${b}::${a}::${p.status}`;
        if (!pairMap.has(key)) pairMap.set(key, []);
        pairMap.get(key)!.push(p);
      }
      const nextPipes: EpanetPipe[] = [];
      for (const group of pairMap.values()) {
        if (group.length === 1) {
          nextPipes.push(group[0]!);
          continue;
        }
        const base = group[0]!;
        let kSum = 0.0;
        for (const p of group) {
          kSum += (p.roughness * Math.pow(p.diameter, 2.63)) / Math.pow(Math.max(1, p.length), 0.54);
        }
        const cEq = (kSum * Math.pow(Math.max(1, base.length), 0.54)) / Math.pow(base.diameter, 2.63);
        nextPipes.push({
          ...base,
          roughness: cEq,
        });
        parallelMerged += group.length - 1;
        changed = true;
      }
      pipes = nextPipes;
    }

    if (!changed) break;
  }

  return {
    network: {
      ...net,
      junctions,
      pipes,
    },
    deadEndsTrimmed,
    seriesMerged,
    parallelMerged,
  };
}
