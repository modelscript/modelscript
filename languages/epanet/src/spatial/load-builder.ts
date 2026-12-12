// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Spatial Customer Demand Allocation (LoadBuilder).
 *
 * Allocates geocoded customer meter billing records to the nearest hydraulic
 * junction using network `[COORDINATES]`.
 */

import type { EpanetNetwork } from "../types.js";

export interface CustomerMeterRecord {
  meterId: string;
  x: number;
  y: number;
  demandLps: number;
}

export interface DemandAllocationResult {
  network: EpanetNetwork;
  allocatedMeters: number;
  totalAllocatedDemandLps: number;
  junctionMeterCounts: Map<string, number>;
}

export function allocateCustomerDemands(net: EpanetNetwork, meters: CustomerMeterRecord[]): DemandAllocationResult {
  const coordMap = new Map<string, { x: number; y: number }>();
  for (const c of net.coordinates ?? []) {
    coordMap.set(c.nodeId.toLowerCase(), { x: c.x, y: c.y });
  }

  const nextJunctions = net.junctions.map((j) => ({ ...j }));
  const jByKey = new Map(nextJunctions.map((j) => [j.id.toLowerCase(), j]));
  const counts = new Map<string, number>();
  let totalLps = 0.0;
  let allocated = 0;

  for (const m of meters) {
    let bestId: string | null = null;
    let bestDistSq = Number.POSITIVE_INFINITY;

    for (const j of nextJunctions) {
      const pt = coordMap.get(j.id.toLowerCase());
      if (!pt) continue;
      const dx = m.x - pt.x;
      const dy = m.y - pt.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestId = j.id;
      }
    }

    if (bestId) {
      const j = jByKey.get(bestId.toLowerCase())!;
      j.demand += m.demandLps;
      counts.set(bestId, (counts.get(bestId) ?? 0) + 1);
      totalLps += m.demandLps;
      allocated++;
    }
  }

  return {
    network: { ...net, junctions: nextJunctions },
    allocatedMeters: allocated,
    totalAllocatedDemandLps: totalLps,
    junctionMeterCounts: counts,
  };
}
