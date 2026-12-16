// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/reservoir — Surface Gathering Network Bottleneck & Uplift Coupling.
 *
 * Couples the 3D TPFA subsurface & damped Newton-Raphson surface gathering network
 * solver (`solveCoupledNexus` from `@modelscript/nexus`) to rank choked/undersized
 * flowlines, headers, and trunklines by pressure drop & hydraulic utilization, and
 * quantifies production uplift from debottlenecking the primary restriction.
 */

import { solveCoupledNexus, type NexusConnection, type NexusDeck } from "@modelscript/nexus";
import type { NetworkBottleneckReport } from "../types.js";

function cloneNexusDeck(deck: NexusDeck): NexusDeck {
  const nodes = new Map(Array.from(deck.network.nodes.entries()).map(([k, v]) => [k, { ...v }]));
  const wells = new Map(
    Array.from(deck.wells.entries()).map(([k, v]) => [k, { ...v, completions: v.completions.map((c) => ({ ...c })) }]),
  );
  return {
    ...deck,
    fcsFiles: { ...deck.fcsFiles },
    grid: { ...deck.grid },
    wells,
    network: {
      nodes,
      connections: deck.network.connections.map((c) => ({ ...c })),
      wellheads: new Map(deck.network.wellheads.entries()),
      constraints: deck.network.constraints.map((c) => ({ ...c })),
    },
    timeSteps: [...deck.timeSteps],
    rawKeywords: [...deck.rawKeywords],
  };
}

/**
 * Estimates physical hydraulic rate capacity (BPD or sm3/d) for a pipe/choke
 * connection using erosional/design velocity limits on the controlling diameter
 * and any explicit `CONSTRAINTS` maxRate.
 */
function estimateConnectionCapacityBpd(deck: NexusDeck, conn: NexusConnection): number {
  const isEnglish = deck.units === "ENGLISH";
  let hydraulicCap: number;

  if (isEnglish) {
    const dPipeIn = conn.diameter > 1.5 ? conn.diameter : conn.diameter * 12.0;
    const dChokeIn =
      conn.chokeDiameter !== undefined && conn.chokeDiameter > 0
        ? conn.chokeDiameter > 1.5
          ? conn.chokeDiameter
          : conn.chokeDiameter * 12.0
        : dPipeIn;
    const dEffFt = Math.max(0.02, Math.min(dPipeIn, dChokeIn) / 12.0);
    const areaFt2 = (Math.PI * dEffFt * dEffFt) / 4.0;
    const designVelocityFtS = 15.0;
    hydraulicCap = (areaFt2 * designVelocityFtS * 86400.0) / 5.614583;
  } else {
    const dPipeM = conn.diameter > 2.0 ? conn.diameter / 1000.0 : Math.max(0.02, conn.diameter);
    const dChokeM =
      conn.chokeDiameter !== undefined && conn.chokeDiameter > 0
        ? conn.chokeDiameter > 2.0
          ? conn.chokeDiameter / 1000.0
          : Math.max(0.005, conn.chokeDiameter)
        : dPipeM;
    const dEffM = Math.max(0.005, Math.min(dPipeM, dChokeM));
    const areaM2 = (Math.PI * dEffM * dEffM) / 4.0;
    const designVelocityMS = 4.5;
    hydraulicCap = areaM2 * designVelocityMS * 86400.0;
  }

  let explicitMaxRate = Number.POSITIVE_INFINITY;
  for (const con of deck.network.constraints) {
    if (con.maxRate !== undefined && con.maxRate > 0) {
      if (con.target === conn.name || con.target === conn.fromNode) {
        explicitMaxRate = Math.min(explicitMaxRate, con.maxRate);
      }
    }
  }

  return Math.max(1e-3, Math.min(hydraulicCap, explicitMaxRate));
}

/**
 * Analyzes coupled subsurface-surface bottlenecks across a `NexusDeck` gathering
 * network, sorts `bottleneckConnections` by pressure drop / utilization descending,
 * and computes `upliftPotentialBpd` by debottlenecking the top restriction.
 */
export function analyzeSurfaceNetworkBottlenecks(
  nexusDeck: NexusDeck,
  options?: { totalDays?: number; stepDays?: number },
): NetworkBottleneckReport {
  const sim = solveCoupledNexus(nexusDeck, options);
  const lastStep = sim.trajectory[sim.trajectory.length - 1];
  const totalOilRateBpd = lastStep ? lastStep.totalOilRate : 0.0;
  const converged = sim.maxNodalResidual <= 1e-4;

  const bottleneckConnections = nexusDeck.network.connections.map((conn) => {
    const pFrom = sim.finalNodePressures[conn.fromNode] ?? 0.0;
    const pTo = sim.finalNodePressures[conn.toNode] ?? 0.0;
    const pressureDropPsi = pFrom - pTo;
    const flowRateBpd = Math.abs(sim.finalConnectionFlows[conn.name] ?? 0.0);
    const capacityBpd = estimateConnectionCapacityBpd(nexusDeck, conn);
    const utilizationRatio = flowRateBpd / capacityBpd;

    return {
      name: conn.name,
      fromNode: conn.fromNode,
      toNode: conn.toNode,
      pressureDropPsi,
      flowRateBpd,
      utilizationRatio,
    };
  });

  bottleneckConnections.sort((a, b) => {
    const dpDiff = b.pressureDropPsi - a.pressureDropPsi;
    if (Math.abs(dpDiff) > 1e-6) return dpDiff;
    return b.utilizationRatio - a.utilizationRatio;
  });

  let upliftPotentialBpd = 0.0;
  const topBottleneck = bottleneckConnections[0];
  if (topBottleneck && topBottleneck.pressureDropPsi > 0.0) {
    const debottlenecked = cloneNexusDeck(nexusDeck);
    const targetConn = debottlenecked.network.connections.find((c) => c.name === topBottleneck.name);
    if (targetConn) {
      // Remove choke restriction if choked, or upsize pipe diameter by 2x
      if (targetConn.chokeDiameter !== undefined && targetConn.chokeDiameter > 0) {
        delete targetConn.chokeDiameter;
        targetConn.diameter = Math.max(targetConn.diameter, targetConn.diameter * 1.5);
      } else {
        targetConn.diameter = targetConn.diameter * 2.0;
      }

      const debottleneckedSim = solveCoupledNexus(debottlenecked, options);
      const debottleneckedLast = debottleneckedSim.trajectory[debottleneckedSim.trajectory.length - 1];
      const debottleneckedRate = debottleneckedLast ? debottleneckedLast.totalOilRate : totalOilRateBpd;
      upliftPotentialBpd = Math.max(0.0, debottleneckedRate - totalOilRateBpd);
    }
  }

  return {
    converged,
    maxNodalResidual: sim.maxNodalResidual,
    totalOilRateBpd,
    bottleneckConnections,
    upliftPotentialBpd,
  };
}
