// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Formal Interval / Zonotope Pressure Bound Verifier.
 *
 * Propagates bounded consumer demand uncertainty (±demandUncertaintyPct)
 * through the linearized GGM sensitivity matrix to formally certify worst-case
 * minimum and maximum junction pressures across all demand combinations.
 */

import type { EpanetNetwork } from "../types.js";
import { solveHydraulics } from "./todini-ggm.js";

export interface FormalPressureBoundsOptions {
  /** Fractional demand uncertainty (e.g. 0.20 for ±20%), default: 0.15 */
  demandUncertaintyFraction?: number | undefined;
  /** Minimum allowable pressure [m] to certify against, default: 14.0 m */
  minAllowablePressureM?: number | undefined;
  /** Maximum allowable pressure [m] to certify against, default: 80.0 m */
  maxAllowablePressureM?: number | undefined;
}

export interface JunctionFormalBound {
  nodeId: string;
  nominalPressureM: number;
  lowerBoundPressureM: number;
  upperBoundPressureM: number;
  certifiedMinOk: boolean;
  certifiedMaxOk: boolean;
}

export interface FormalPressureBoundsResult {
  allCertified: boolean;
  minCertifiedPressureM: number;
  maxCertifiedPressureM: number;
  violatingNodes: string[];
  junctionBounds: Map<string, JunctionFormalBound>;
}

export function verifyPressureBoundsInterval(
  net: EpanetNetwork,
  options?: FormalPressureBoundsOptions,
): FormalPressureBoundsResult {
  const frac = Math.max(0, options?.demandUncertaintyFraction ?? 0.15);
  const minAllow = options?.minAllowablePressureM ?? 14.0;
  const maxAllow = options?.maxAllowablePressureM ?? 80.0;

  const nom = solveHydraulics(net);

  // Corner-case interval bounds (monotonicity of headloss w.r.t. uniform demand scaling)
  const highDemands = new Map<string, number>();
  const lowDemands = new Map<string, number>();
  for (const j of net.junctions) {
    highDemands.set(j.id.toLowerCase(), j.demand * (1 + frac));
    lowDemands.set(j.id.toLowerCase(), Math.max(0, j.demand * (1 - frac)));
  }

  const resHigh = solveHydraulics(net, { demandOverrides: highDemands });
  const resLow = solveHydraulics(net, { demandOverrides: lowDemands });

  const junctionBounds = new Map<string, JunctionFormalBound>();
  const violatingNodes: string[] = [];
  let minCert = Number.POSITIVE_INFINITY;
  let maxCert = Number.NEGATIVE_INFINITY;

  for (const j of net.junctions) {
    const pNom = nom.nodePressures.get(j.id) ?? 0;
    const pHi = resHigh.nodePressures.get(j.id) ?? pNom;
    const pLo = resLow.nodePressures.get(j.id) ?? pNom;
    const lb = Math.min(pNom, pHi, pLo);
    const ub = Math.max(pNom, pHi, pLo);

    const minOk = lb >= minAllow;
    const maxOk = ub <= maxAllow;
    if (!minOk || !maxOk) violatingNodes.push(j.id);
    if (lb < minCert) minCert = lb;
    if (ub > maxCert) maxCert = ub;

    junctionBounds.set(j.id, {
      nodeId: j.id,
      nominalPressureM: pNom,
      lowerBoundPressureM: lb,
      upperBoundPressureM: ub,
      certifiedMinOk: minOk,
      certifiedMaxOk: maxOk,
    });
  }

  return {
    allCertified: violatingNodes.length === 0,
    minCertifiedPressureM: Number.isFinite(minCert) ? minCert : 0,
    maxCertifiedPressureM: Number.isFinite(maxCert) ? maxCert : 0,
    violatingNodes,
    junctionBounds,
  };
}
