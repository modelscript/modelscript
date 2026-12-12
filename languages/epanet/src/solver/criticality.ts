// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Isolation Valve Criticality & Segment Analysis Engine.
 *
 * Partitions a water distribution network into topological valve segments bounded
 * by pipe isolation valves, simulates single-segment shutdowns using PDD
 * hydraulics, and ranks critical segments and valves by customer shortfall.
 */

import type { EpanetIsolationValve, EpanetNetwork } from "../types.js";
import { solvePddHydraulics } from "./pdd-solver.js";

export interface NetworkSegment {
  segmentId: string;
  pipeIds: string[];
  nodeIds: string[];
  boundaryValveIds: string[];
}

export interface SegmentOutageImpact {
  segmentId: string;
  pipeIds: string[];
  boundaryValveIds: string[];
  unservedDemandPct: number;
  unsuppliedDemandLps: number;
  isolatedNodes: string[];
  unservedNodes: string[];
}

export interface CriticalityAnalysisResult {
  segments: NetworkSegment[];
  outages: SegmentOutageImpact[];
  mostCriticalSegmentId: string;
  maxUnservedDemandPct: number;
}

/**
 * Partitions the network into connected segments separated by isolation valves
 * and evaluates PDD demand shortfall for each single-segment shutdown.
 */
export function analyzeIsolationCriticality(
  net: EpanetNetwork,
  isolationValves: EpanetIsolationValve[],
  options?: { pMinM?: number; pReqM?: number; useWasm?: boolean },
): CriticalityAnalysisResult {
  // Group isolation valves by pipeId
  const pipeValves = new Map<string, EpanetIsolationValve[]>();
  for (const iv of isolationValves) {
    const k = iv.pipeId.toLowerCase();
    if (!pipeValves.has(k)) pipeValves.set(k, []);
    pipeValves.get(k)!.push(iv);
  }

  // Union-Find over junctions/reservoirs/tanks connected by un-valved pipes
  const nodeAdj = new Map<string, Array<{ pipeId: string; neighbor: string }>>();
  for (const p of net.pipes) {
    const pKey = p.id.toLowerCase();
    // A pipe with >= 1 isolation valve splits connectivity at the valve(s)
    if (pipeValves.has(pKey)) continue;
    const n1 = p.node1;
    const n2 = p.node2;
    if (!nodeAdj.has(n1)) nodeAdj.set(n1, []);
    if (!nodeAdj.has(n2)) nodeAdj.set(n2, []);
    nodeAdj.get(n1)!.push({ pipeId: p.id, neighbor: n2 });
    nodeAdj.get(n2)!.push({ pipeId: p.id, neighbor: n1 });
  }

  const visitedNodes = new Set<string>();
  const segments: NetworkSegment[] = [];
  const allNodes = [
    ...net.junctions.map((j) => j.id),
    ...net.reservoirs.map((r) => r.id),
    ...net.tanks.map((t) => t.id),
  ];

  // Build segments from un-valved node components
  for (const startNode of allNodes) {
    if (visitedNodes.has(startNode)) continue;
    const queue = [startNode];
    visitedNodes.add(startNode);
    const segNodes: string[] = [];
    const segPipes = new Set<string>();

    while (queue.length > 0) {
      const cur = queue.shift()!;
      segNodes.push(cur);
      for (const edge of nodeAdj.get(cur) ?? []) {
        segPipes.add(edge.pipeId);
        if (!visitedNodes.has(edge.neighbor)) {
          visitedNodes.add(edge.neighbor);
          queue.push(edge.neighbor);
        }
      }
    }

    // Collect isolation valves bordering any node in this segment
    const segNodeLower = new Set(segNodes.map((n) => n.toLowerCase()));
    const boundaryValves = new Set<string>();
    for (const p of net.pipes) {
      const ivs = pipeValves.get(p.id.toLowerCase());
      if (!ivs) continue;
      if (segNodeLower.has(p.node1.toLowerCase()) || segNodeLower.has(p.node2.toLowerCase())) {
        segPipes.add(p.id);
        for (const iv of ivs) boundaryValves.add(iv.id);
      }
    }

    segments.push({
      segmentId: `SEG_${segments.length + 1}`,
      pipeIds: Array.from(segPipes),
      nodeIds: segNodes,
      boundaryValveIds: Array.from(boundaryValves),
    });
  }

  // Evaluate PDD outage impact for each segment that contains at least 1 pipe
  const outages: SegmentOutageImpact[] = [];
  for (const seg of segments) {
    if (seg.pipeIds.length === 0) continue;
    const linkStatusOverrides = new Map<string, "OPEN" | "CLOSED">();
    for (const pid of seg.pipeIds) {
      linkStatusOverrides.set(pid.toLowerCase(), "CLOSED");
    }
    const pdd = solvePddHydraulics(
      net,
      { enabled: true, pMin: options?.pMinM ?? 0, pReq: options?.pReqM ?? 20 },
      { linkStatusOverrides, useWasm: options?.useWasm ?? false },
    );
    const unservedPct = (1.0 - pdd.satisfactionRatio) * 100.0;
    outages.push({
      segmentId: seg.segmentId,
      pipeIds: seg.pipeIds,
      boundaryValveIds: seg.boundaryValveIds,
      unservedDemandPct: unservedPct,
      unsuppliedDemandLps: pdd.unsuppliedDemandLps,
      isolatedNodes: pdd.isolatedNodes,
      unservedNodes: pdd.unservedNodes,
    });
  }

  outages.sort((a, b) => b.unservedDemandPct - a.unservedDemandPct);
  const top = outages[0];

  return {
    segments,
    outages,
    mostCriticalSegmentId: top?.segmentId ?? "",
    maxUnservedDemandPct: top?.unservedDemandPct ?? 0.0,
  };
}
