// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/swmm — 1D Open-Channel & Pressurized Hydraulic Flow Routing Solver.
 *
 * Implements Manning's equation and node head continuity balance for open-channel
 * conduits, circular pipes, and outfall boundary stages.
 */

import { swmmConduitMomentumStepWasm } from "@modelscript/runtime";
import type {
  SwmmControlRule,
  SwmmCrossSection,
  SwmmDeck,
  SwmmOrifice,
  SwmmOutlet,
  SwmmPump,
  SwmmStorage,
  SwmmSubcatchment,
  SwmmWeir,
} from "../types.js";

export interface ConduitFlowResult {
  conduitId: string;
  flowRate: number; // m^3/s or cfs
  velocity: number; // m/s or ft/s
  depth: number; // water depth in conduit
  capacityFraction: number; // Q / Q_full
  status: "NORMAL" | "SURCHARGED" | "DRY";
}

export interface WeirFlowResult {
  weirId: string;
  flowRate: number; // m^3/s or cfs
  headAboveCrest: number; // m or ft
  status: "NORMAL" | "SURCHARGED" | "DRY" | "SUBMERGED";
}

export interface WeirHydraulicsEval {
  flow: number;
  dQdH: number;
  headAboveCrest: number;
  isSurcharged: boolean;
  isSubmerged: boolean;
}

export interface NodeHydraulicResult {
  nodeId: string;
  head: number; // Total hydraulic head
  depth: number; // Water depth
  inflow: number; // Total incoming flow
  overflow: number; // Flooding/surcharge rate
}

export interface OrificeFlowResult {
  orificeId: string;
  flowRate: number;
  headDiff: number;
  status: "NORMAL" | "SURCHARGED" | "DRY" | "SUBMERGED";
}

export interface PumpFlowResult {
  pumpId: string;
  flowRate: number;
  status: "ON" | "OFF";
}

export interface SwmmRoutingResult {
  conduits: Map<string, ConduitFlowResult>;
  weirs?: Map<string, WeirFlowResult> | undefined;
  orifices?: Map<string, OrificeFlowResult> | undefined;
  pumps?: Map<string, PumpFlowResult> | undefined;
  nodes: Map<string, NodeHydraulicResult>;
  totalInflow: number;
  totalOutflow: number;
  continuityErrorPct?: number | undefined;
  isFlooding: boolean;
  subcatchmentRunoff?: Map<string, number> | undefined;
}

export interface SwmmDynamicWaveStep {
  timeSeconds: number;
  nodeHeads: Record<string, number>;
  nodeDepths: Record<string, number>;
  conduitFlows: Record<string, number>;
  conduitVelocities: Record<string, number>;
  weirFlows?: Record<string, number> | undefined;
  subcatchmentRunoffs: Record<string, number>;
}

export interface SwmmDynamicWaveOptions {
  durationSeconds?: number | undefined; // default 300s
  timeStepSeconds?: number | undefined; // default 5s
  rainfallIntensityMmPerHr?: number | undefined; // default 36 mm/hr (1e-5 m/s)
  infiltrationRateMmPerHr?: number | undefined; // default 5 mm/hr
  surchargeWaveSpeed?: number | undefined; // Preissmann slot acoustic wave speed c_s (m/s, default 25 m/s)
  controlRules?: SwmmControlRule[] | undefined; // Inline RTC rules evaluated at each time step
}

export interface SwmmInlineRtcEvent {
  timeSeconds: number;
  ruleId: string;
  linkId: string;
  linkType: "PUMP" | "WEIR" | "ORIFICE";
  appliedSetting: number;
  triggeredByNode: string;
  measuredDepth: number;
  thresholdDepth: number;
}

export interface SwmmDynamicWaveResult extends SwmmRoutingResult {
  timeSeries: SwmmDynamicWaveStep[];
  peakConduitFlows: Record<string, number>;
  surchargedConduits: string[];
  subcatchmentRunoff: Map<string, number>;
  rtcEvents?: SwmmInlineRtcEvent[] | undefined;
}

/**
 * Computes nonlinear reservoir overland rainfall-runoff from a SWMM subcatchment:
 *   Q_runoff = W * (k_Manning / n) * max(0, d - d_p)^(5/3) * S^(1/2)
 */
export function computeSubcatchmentRunoff(
  subcatchment: SwmmSubcatchment,
  pondedDepth: number,
  options?: {
    depressionStorage?: number | undefined;
    manningN?: number | undefined;
    isUS?: boolean | undefined;
  },
): number {
  const isUS = options?.isUS ?? false;
  const kManning = isUS ? 1.486 : 1.0;

  const impervFrac = Math.max(0.0, Math.min(1.0, subcatchment.impervPct / 100.0));
  const nImperv = subcatchment.nImperv ?? 0.012;
  const nPerv = subcatchment.nPerv ?? 0.1;
  const nEff = Math.max(1e-4, options?.manningN ?? impervFrac * nImperv + (1.0 - impervFrac) * nPerv);

  const dpImperv = (subcatchment.dstoreImperv ?? 1.5) * (isUS ? 1.0 / 12.0 : 0.001);
  const dpPerv = (subcatchment.dstorePerv ?? 5.0) * (isUS ? 1.0 / 12.0 : 0.001);
  const dp = options?.depressionStorage ?? impervFrac * dpImperv + (1.0 - impervFrac) * dpPerv;

  const effectiveDepth = Math.max(0.0, pondedDepth - dp);
  if (effectiveDepth <= 0.0) return 0.0;

  const slope = Math.max(1e-5, subcatchment.slopePct / 100.0);
  const width = Math.max(0.0, subcatchment.width);

  return width * (kManning / nEff) * Math.pow(effectiveDepth, 5.0 / 3.0) * Math.sqrt(slope);
}

/**
 * Exact geometric wetted properties of a circular conduit of diameter D at water depth d.
 * Based on standard open-channel hydraulics (Chow, 1959; EPA SWMM 5.2).
 */
export function computeCircularSection(
  D: number,
  depth: number,
): {
  area: number;
  hydRadius: number;
  topWidth: number;
  wettedPerimeter: number;
} {
  const d = Math.max(0.0, Math.min(D, depth));
  if (d <= 0.0) {
    return { area: 0.0, hydRadius: 0.0, topWidth: 0.0, wettedPerimeter: 0.0 };
  }
  if (d >= D) {
    const area = (Math.PI * D * D) / 4.0;
    return { area, hydRadius: D / 4.0, topWidth: 0.0, wettedPerimeter: Math.PI * D };
  }
  // Subtended angle theta = 2 * acos(1 - 2 * d / D)
  const theta = 2.0 * Math.acos(1.0 - 2.0 * (d / D));
  const area = ((D * D) / 8.0) * (theta - Math.sin(theta));
  const wettedPerimeter = 0.5 * D * theta;
  const hydRadius = wettedPerimeter > 0.0 ? area / wettedPerimeter : 0.0;
  const topWidth = D * Math.sin(theta / 2.0);
  return { area, hydRadius, topWidth, wettedPerimeter };
}

/**
 * Computes conduit cross-section augmented with a narrow vertical Preissmann slot
 * above the pipe crown (d > 0.98 * D) so pressurized surcharged pipes can be solved seamlessly
 * with the free-surface 1D Saint-Venant equations:
 *   T_slot = g * A_full / c_s^2
 * Supports CIRCULAR, RECT_CLOSED, RECT_OPEN, TRAPEZOIDAL, TRIANGULAR, and PARABOLIC shapes.
 */
export function computePreissmannSection(
  D: number,
  depth: number,
  waveSpeed = 25.0,
  xsec?: SwmmCrossSection | undefined,
): {
  area: number;
  hydRadius: number;
  topWidth: number;
  wettedPerimeter: number;
  isSurcharged: boolean;
} {
  const g = 9.80665;
  const cs = Math.max(5.0, waveSpeed);
  const barrels = Math.max(1, xsec?.barrels ?? 1);
  const shape = xsec?.shape ?? "CIRCULAR";
  const yFull = Math.max(1e-4, xsec?.geom1 ?? D);

  if (shape === "RECT_CLOSED" || shape === "RECT_OPEN") {
    const W = Math.max(1e-4, xsec?.geom2 ?? yFull);
    const aFull = W * yFull;
    const pFull = shape === "RECT_CLOSED" ? 2.0 * (W + yFull) : W + 2.0 * yFull;
    const rFull = aFull / pFull;
    const tSlot = Math.max(1e-4 * W, (g * aFull) / (cs * cs));
    if (depth <= 0.0) {
      return { area: 0.0, hydRadius: 0.0, topWidth: tSlot * barrels, wettedPerimeter: 0.0, isSurcharged: false };
    }
    if (shape === "RECT_CLOSED" && depth >= yFull) {
      const sur = depth - yFull;
      return {
        area: (aFull + tSlot * sur) * barrels,
        hydRadius: rFull,
        topWidth: tSlot * barrels,
        wettedPerimeter: pFull * barrels,
        isSurcharged: true,
      };
    }
    const dClamped = shape === "RECT_OPEN" ? depth : Math.min(depth, yFull);
    const area = W * dClamped;
    const wp = W + 2.0 * dClamped;
    return {
      area: area * barrels,
      hydRadius: wp > 0 ? area / wp : 0.0,
      topWidth: W * barrels,
      wettedPerimeter: wp * barrels,
      isSurcharged: shape === "RECT_CLOSED" && depth >= 0.98 * yFull,
    };
  }

  if (shape === "TRAPEZOIDAL") {
    const b = Math.max(0.0, xsec?.geom2 ?? yFull);
    const z1 = Math.max(0.0, xsec?.geom3 ?? 1.0);
    const z2 = Math.max(0.0, xsec?.geom4 ?? z1);
    const zAvg = 0.5 * (z1 + z2);
    if (depth <= 0.0) {
      return {
        area: 0.0,
        hydRadius: 0.0,
        topWidth: Math.max(1e-3, b) * barrels,
        wettedPerimeter: 0.0,
        isSurcharged: false,
      };
    }
    const d = Math.min(depth, yFull * 2.0);
    const topW = b + (z1 + z2) * d;
    const area = (b + zAvg * d) * d;
    const wp = b + d * (Math.sqrt(1 + z1 * z1) + Math.sqrt(1 + z2 * z2));
    return {
      area: area * barrels,
      hydRadius: wp > 0 ? area / wp : 0.0,
      topWidth: topW * barrels,
      wettedPerimeter: wp * barrels,
      isSurcharged: depth > yFull,
    };
  }

  if (shape === "TRIANGULAR") {
    const topMax = Math.max(1e-4, xsec?.geom2 ?? yFull);
    const z = topMax / (2.0 * yFull);
    if (depth <= 0.0) {
      return { area: 0.0, hydRadius: 0.0, topWidth: 1e-3 * barrels, wettedPerimeter: 0.0, isSurcharged: false };
    }
    const d = Math.min(depth, yFull * 2.0);
    const topW = 2.0 * z * d;
    const area = z * d * d;
    const wp = 2.0 * d * Math.sqrt(1.0 + z * z);
    return {
      area: area * barrels,
      hydRadius: wp > 0 ? area / wp : 0.0,
      topWidth: topW * barrels,
      wettedPerimeter: wp * barrels,
      isSurcharged: depth > yFull,
    };
  }

  if (shape === "PARABOLIC") {
    const topMax = Math.max(1e-4, xsec?.geom2 ?? yFull);
    if (depth <= 0.0) {
      return { area: 0.0, hydRadius: 0.0, topWidth: 1e-3 * barrels, wettedPerimeter: 0.0, isSurcharged: false };
    }
    const d = Math.min(depth, yFull * 2.0);
    const topW = topMax * Math.sqrt(d / yFull);
    const area = (2.0 / 3.0) * topW * d;
    const xRatio = (4.0 * d) / topW;
    const wp = topW * (1.0 + (2.0 / 3.0) * xRatio * xRatio);
    return {
      area: area * barrels,
      hydRadius: wp > 0 ? area / wp : 0.0,
      topWidth: topW * barrels,
      wettedPerimeter: wp * barrels,
      isSurcharged: depth > yFull,
    };
  }

  if (shape === "ARCH" || shape === "HORSESHOE") {
    const W = Math.max(1e-4, xsec?.geom2 ?? yFull * 1.1);
    const aFull = 0.785 * W * yFull;
    const pFull = 2.0 * yFull + W;
    const tSlot = Math.max(1e-4 * W, (g * aFull) / (cs * cs));
    if (depth <= 0.0) {
      return { area: 0.0, hydRadius: 0.0, topWidth: tSlot * barrels, wettedPerimeter: 0.0, isSurcharged: false };
    }
    if (depth >= yFull) {
      return {
        area: (aFull + tSlot * (depth - yFull)) * barrels,
        hydRadius: aFull / pFull,
        topWidth: tSlot * barrels,
        wettedPerimeter: pFull * barrels,
        isSurcharged: true,
      };
    }
    const frac = depth / yFull;
    const area = aFull * Math.pow(frac, 1.35);
    const wp = pFull * Math.pow(frac, 0.7);
    const topW = W * Math.sin(Math.PI * Math.min(0.95, Math.max(0.05, frac)));
    return {
      area: area * barrels,
      hydRadius: wp > 0 ? area / wp : 0.0,
      topWidth: Math.max(tSlot, topW) * barrels,
      wettedPerimeter: wp * barrels,
      isSurcharged: depth >= 0.98 * yFull,
    };
  }

  // Default: CIRCULAR
  const aFull = (Math.PI * D * D) / 4.0;
  const pFull = Math.PI * D;
  const rFull = D / 4.0;
  const tSlot = Math.max(1e-4 * D, (g * aFull) / (cs * cs));

  if (depth <= 0.0) {
    return { area: 0.0, hydRadius: 0.0, topWidth: tSlot * barrels, wettedPerimeter: 0.0, isSurcharged: false };
  }
  if (depth >= D) {
    const surDepth = depth - D;
    return {
      area: (aFull + tSlot * surDepth) * barrels,
      hydRadius: rFull,
      topWidth: tSlot * barrels,
      wettedPerimeter: pFull * barrels,
      isSurcharged: true,
    };
  }
  const openSec = computeCircularSection(D, depth);
  return {
    area: openSec.area * barrels,
    hydRadius: openSec.hydRadius,
    topWidth: Math.max(tSlot, openSec.topWidth) * barrels,
    wettedPerimeter: openSec.wettedPerimeter * barrels,
    isSurcharged: depth >= 0.98 * D,
  };
}

/**
 * Evaluates EPA SWMM weir discharge and head derivative |dQ/dH| for a [WEIRS] link:
 *   - TRANSVERSE / SIDEFLOW / ROADWAY: Q = Cd * L_eff * H^(3/2)
 *   - TRAPEZOIDAL: Q = Cd * L * H^(3/2) + C_end * s * H^(5/2)
 *   - V-NOTCH: Q = Cd * s * H^(5/2)
 * Respects crest height offset (DEPTH or ELEVATION), [XSECTIONS] geom1/geom2 opening limits,
 * end contractions, flap gate, Villemonte tailwater submergence, and `setting` multiplier.
 */
export function computeWeirFlow(
  weir: SwmmWeir,
  xsec: SwmmCrossSection | undefined,
  headIn: number,
  headOut: number,
  elevIn: number,
  linkOffsets: "DEPTH" | "ELEVATION" = "DEPTH",
): WeirHydraulicsEval {
  const setting = weir.setting !== undefined ? Math.max(0.0, Math.min(1.0, weir.setting)) : 1.0;
  if (setting <= 0.0) {
    return { flow: 0.0, dQdH: 0.0, headAboveCrest: 0.0, isSurcharged: false, isSubmerged: false };
  }

  const crestElev = linkOffsets === "ELEVATION" ? weir.offset : elevIn + weir.offset;

  let dir = 1.0;
  let h1 = headIn;
  let h2 = headOut;
  if (headOut > headIn) {
    if (weir.flapGate) {
      return { flow: 0.0, dQdH: 0.0, headAboveCrest: 0.0, isSurcharged: false, isSubmerged: false };
    }
    dir = -1.0;
    h1 = headOut;
    h2 = headIn;
  }

  const headAboveCrest = h1 - crestElev;
  if (headAboveCrest <= 0.0) {
    return { flow: 0.0, dQdH: 0.0, headAboveCrest: 0.0, isSurcharged: false, isSubmerged: false };
  }

  const yFull = xsec && xsec.geom1 > 0.0 ? xsec.geom1 : 1.0;
  const width =
    xsec && xsec.geom2 !== undefined && xsec.geom2 > 0.0 ? xsec.geom2 : xsec && xsec.geom1 > 0.0 ? xsec.geom1 : 1.0;
  const isSurcharged = headAboveCrest > yFull;
  const hEff = Math.min(headAboveCrest, yFull);

  const cd = Math.max(0.0, weir.dischargeCoeff);
  const endCon = Math.max(0, weir.endContractions ?? 0);
  const weirType = weir.type.toUpperCase();

  let qFree = 0.0;
  let exp = 1.5;

  if (weirType === "V-NOTCH" || weirType === "V_NOTCH") {
    const vSlope = xsec && xsec.geom2 !== undefined && xsec.geom2 > 0.0 ? xsec.geom2 / (2.0 * yFull) : 1.0;
    qFree = cd * vSlope * Math.pow(hEff, 2.5);
    exp = 2.5;
  } else if (weirType === "TRAPEZOIDAL") {
    const trapSlope = xsec ? 0.5 * ((xsec.geom3 ?? 0.0) + (xsec.geom4 ?? 0.0)) : 0.0;
    const endCoeff = Math.max(0.0, weir.endCoeff ?? 0.0);
    qFree = cd * width * Math.pow(hEff, 1.5) + endCoeff * trapSlope * Math.pow(hEff, 2.5);
    exp = 1.5;
  } else {
    // TRANSVERSE, SIDEFLOW, ROADWAY
    const lEff = Math.max(0.0, width - 0.1 * endCon * hEff);
    qFree = cd * lEff * Math.pow(hEff, 1.5);
    exp = 1.5;
  }

  if (isSurcharged && weir.canSurcharge) {
    const hRatio = Math.max(1.0, (headAboveCrest - 0.5 * yFull) / (0.5 * yFull));
    qFree *= Math.sqrt(hRatio);
  }

  // Villemonte submergence factor when downstream head exceeds weir crest
  const hSub = h2 - crestElev;
  let isSubmerged = false;
  if (hSub > 0.0) {
    isSubmerged = true;
    const ratio = Math.min(1.0, hSub / headAboveCrest);
    const subFactor = Math.pow(Math.max(0.0, 1.0 - Math.pow(ratio, exp)), 0.385);
    qFree *= subFactor;
  }

  const flow = dir * qFree * setting;
  const absFlow = Math.abs(flow);

  let dQdH = 0.0;
  if (absFlow > 0.0) {
    if (isSurcharged && weir.canSurcharge) {
      dQdH = (0.5 * absFlow) / Math.max(headAboveCrest - 0.5 * yFull, 1e-6);
    } else if (isSurcharged && !weir.canSurcharge) {
      dQdH = 0.0;
    } else {
      dQdH = (exp * absFlow) / Math.max(headAboveCrest, 1e-6);
    }
    if (isSubmerged) {
      dQdH = Math.max(dQdH, absFlow / Math.max(h1 - h2, 1e-3));
    }
  }

  return { flow, dQdH, headAboveCrest, isSurcharged, isSubmerged };
}

function getLinkOffsetsMode(deck: SwmmDeck): "DEPTH" | "ELEVATION" {
  return String(deck.options["LINK_OFFSETS"] ?? "DEPTH").toUpperCase() === "ELEVATION" ? "ELEVATION" : "DEPTH";
}

function prepareWeirs(
  deck: SwmmDeck,
  nodeIdxMap: Map<string, number>,
): { weirList: SwmmWeir[]; wInletNode: Int32Array; wOutletNode: Int32Array } {
  const nWeirs = deck.weirs.size;
  const weirList: SwmmWeir[] = new Array(nWeirs);
  const wInletNode = new Int32Array(nWeirs);
  const wOutletNode = new Int32Array(nWeirs);

  let wIdx = 0;
  for (const [id, w] of deck.weirs) {
    const inNodeIdx = nodeIdxMap.get(w.inletNode);
    const outNodeIdx = nodeIdxMap.get(w.outletNode);
    if (inNodeIdx === undefined || outNodeIdx === undefined) {
      throw new Error(`Weir '${id}' references undefined node: inlet '${w.inletNode}', outlet '${w.outletNode}'`);
    }
    weirList[wIdx] = w;
    wInletNode[wIdx] = inNodeIdx;
    wOutletNode[wIdx] = outNodeIdx;
    wIdx++;
  }

  return { weirList, wInletNode, wOutletNode };
}

function summarizeWeirResults(
  deck: SwmmDeck,
  weirList: SwmmWeir[],
  wInletNode: Int32Array,
  wOutletNode: Int32Array,
  heads: Float64Array,
  elevations: Float64Array,
  nJunctions: number,
  linkOffsets: "DEPTH" | "ELEVATION",
  nodeResults: Map<string, NodeHydraulicResult>,
): { weirResults: Map<string, WeirFlowResult>; addedInflow: number; addedOutflow: number } {
  const weirResults = new Map<string, WeirFlowResult>();
  let addedInflow = 0.0;
  let addedOutflow = 0.0;

  for (let w = 0; w < weirList.length; w++) {
    const weir = weirList[w]!;
    const inIdx = wInletNode[w]!;
    const outIdx = wOutletNode[w]!;
    const evalRes = computeWeirFlow(
      weir,
      deck.crossSections.get(weir.id),
      heads[inIdx]!,
      heads[outIdx]!,
      elevations[inIdx]!,
      linkOffsets,
    );
    const flow = evalRes.flow;
    const absFlow = Math.abs(flow);
    const status: WeirFlowResult["status"] =
      absFlow < 1e-6 ? "DRY" : evalRes.isSurcharged ? "SURCHARGED" : evalRes.isSubmerged ? "SUBMERGED" : "NORMAL";

    weirResults.set(weir.id, {
      weirId: weir.id,
      flowRate: flow,
      headAboveCrest: evalRes.headAboveCrest,
      status,
    });

    if (flow >= 0.0) {
      const inNode = nodeResults.get(weir.inletNode)!;
      inNode.inflow += flow;
      addedInflow += flow;
      if (outIdx >= nJunctions) {
        addedOutflow += flow;
      }
    } else {
      const outNode = nodeResults.get(weir.outletNode)!;
      outNode.inflow += -flow;
      addedInflow += -flow;
      if (inIdx >= nJunctions) {
        addedOutflow += -flow;
      }
    }
  }

  return { weirResults, addedInflow, addedOutflow };
}

/**
 * Evaluates EPA SWMM orifice discharge (orifice equation when submerged, weir approximation when partially full).
 */
export function computeOrificeFlow(
  orifice: SwmmOrifice,
  xsec: SwmmCrossSection | undefined,
  headIn: number,
  headOut: number,
  elevIn: number,
  g: number,
  linkOffsets: "DEPTH" | "ELEVATION" = "DEPTH",
): { flow: number; dQdH: number; headDiff: number; isSurcharged: boolean; isSubmerged: boolean } {
  const setting = orifice.setting !== undefined ? Math.max(0.0, Math.min(1.0, orifice.setting)) : 1.0;
  if (setting <= 0.0) {
    return { flow: 0.0, dQdH: 0.0, headDiff: 0.0, isSurcharged: false, isSubmerged: false };
  }

  const crestElev = linkOffsets === "ELEVATION" ? orifice.offset : elevIn + orifice.offset;
  let dir = 1.0;
  let h1 = headIn;
  let h2 = headOut;
  if (headOut > headIn) {
    if (orifice.flapGate) {
      return { flow: 0.0, dQdH: 0.0, headDiff: 0.0, isSurcharged: false, isSubmerged: false };
    }
    dir = -1.0;
    h1 = headOut;
    h2 = headIn;
  }

  const hAboveCrest = h1 - crestElev;
  if (hAboveCrest <= 0.0) {
    return { flow: 0.0, dQdH: 0.0, headDiff: 0.0, isSurcharged: false, isSubmerged: false };
  }

  const yFull = Math.max(1e-3, (xsec?.geom1 ?? 0.5) * setting);
  const shape = xsec?.shape ?? "CIRCULAR";
  const wFull = xsec?.geom2 && xsec.geom2 > 0 ? xsec.geom2 : yFull;
  const area = shape === "RECT_CLOSED" || shape === "RECT_OPEN" ? wFull * yFull : (Math.PI * yFull * yFull) / 4.0;
  const cd = Math.max(0.0, orifice.dischargeCoeff);

  const centerElev = orifice.type === "BOTTOM" ? crestElev : crestElev + 0.5 * yFull;
  const isSubmerged = h2 > centerElev;
  const effectiveHead = isSubmerged ? Math.max(0.0, h1 - h2) : Math.max(0.0, h1 - centerElev);
  const isSurcharged = hAboveCrest > yFull;

  let flowMag = 0.0;
  let dQdH = 0.0;
  if (hAboveCrest < yFull && !isSubmerged) {
    // Partially full orifice acts like a weir
    const f = Math.min(1.0, hAboveCrest / yFull);
    flowMag = cd * area * Math.sqrt(2.0 * g * yFull) * Math.pow(f, 1.5);
    dQdH = (1.5 * flowMag) / Math.max(hAboveCrest, 1e-4);
  } else {
    flowMag = cd * area * Math.sqrt(2.0 * g * Math.max(1e-6, effectiveHead));
    dQdH = (0.5 * flowMag) / Math.max(effectiveHead, 1e-3);
  }

  return { flow: dir * flowMag, dQdH, headDiff: effectiveHead, isSurcharged, isSubmerged };
}

/**
 * Evaluates EPA SWMM pump discharge from pump curve and startup/shutoff depths.
 */
export function computePumpFlow(
  pump: SwmmPump,
  deck: SwmmDeck,
  depthIn: number,
  headIn: number,
  headOut: number,
): { flow: number; isOn: boolean } {
  if (pump.initStatus === "OFF" || (pump.setting !== undefined && pump.setting <= 0.0)) {
    return { flow: 0.0, isOn: false };
  }
  if (pump.shutoffDepth !== undefined && depthIn <= pump.shutoffDepth) {
    return { flow: 0.0, isOn: false };
  }
  if (pump.startupDepth !== undefined && depthIn < pump.startupDepth && depthIn <= 0.05) {
    return { flow: 0.0, isOn: false };
  }
  if (depthIn <= 0.02) {
    return { flow: 0.0, isOn: false };
  }

  const setting = pump.setting !== undefined ? Math.max(0.0, pump.setting) : 1.0;
  const curve = pump.pumpCurve ? deck.curves?.get(pump.pumpCurve.toUpperCase()) : undefined;
  if (!curve || curve.points.length === 0) {
    return { flow: 0.1 * setting, isOn: true };
  }

  const dH = Math.max(0.0, headOut - headIn);
  const pts = [...curve.points].sort((a, b) => a.x - b.x);
  const xVal = curve.type === "PUMP1" || curve.type === "PUMP2" ? depthIn : dH;
  if (xVal <= pts[0]!.x) return { flow: pts[0]!.y * setting, isOn: true };
  if (xVal >= pts[pts.length - 1]!.x) return { flow: pts[pts.length - 1]!.y * setting, isOn: true };

  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i]!;
    const p1 = pts[i + 1]!;
    if (xVal >= p0.x && xVal <= p1.x) {
      const t = p1.x > p0.x ? (xVal - p0.x) / (p1.x - p0.x) : 0.0;
      return { flow: (p0.y + t * (p1.y - p0.y)) * setting, isOn: true };
    }
  }
  return { flow: pts[0]!.y * setting, isOn: true };
}

export function computeOutletFlow(
  outlet: SwmmOutlet,
  deck: SwmmDeck,
  headIn: number,
  headOut: number,
  elevIn: number,
  linkOffsets: "DEPTH" | "ELEVATION" = "DEPTH",
): { flow: number; dQdH: number } {
  const crestElev = linkOffsets === "ELEVATION" ? outlet.offset : elevIn + outlet.offset;
  if (headIn <= crestElev || (outlet.flapGate && headOut > headIn)) {
    return { flow: 0.0, dQdH: 0.0 };
  }
  const hDiff = outlet.type.endsWith("HEAD")
    ? Math.max(0.0, headIn - Math.max(crestElev, headOut))
    : headIn - crestElev;
  if (hDiff <= 0.0) return { flow: 0.0, dQdH: 0.0 };

  if (outlet.type.startsWith("TABULAR") && outlet.curveName) {
    const curve = deck.curves?.get(outlet.curveName.toUpperCase());
    if (curve && curve.points.length > 0) {
      const pts = [...curve.points].sort((a, b) => a.x - b.x);
      let q = pts[0]!.y;
      if (hDiff >= pts[pts.length - 1]!.x) {
        q = pts[pts.length - 1]!.y;
      } else {
        for (let i = 0; i < pts.length - 1; i++) {
          if (hDiff >= pts[i]!.x && hDiff <= pts[i + 1]!.x) {
            const span = pts[i + 1]!.x - pts[i]!.x;
            const t = span > 0 ? (hDiff - pts[i]!.x) / span : 0.0;
            q = pts[i]!.y + t * (pts[i + 1]!.y - pts[i]!.y);
            break;
          }
        }
      }
      return { flow: Math.max(0.0, q), dQdH: q / Math.max(hDiff, 1e-3) };
    }
  }

  const coeff = outlet.coeff ?? 1.0;
  const expon = outlet.expon ?? 0.5;
  const flow = Math.max(0.0, coeff * Math.pow(hDiff, expon));
  const dQdH = expon > 0 ? (expon * flow) / Math.max(hDiff, 1e-3) : 0.0;
  return { flow, dQdH };
}

function getStorageSurfaceArea(st: SwmmStorage, depth: number, deck: SwmmDeck): number {
  const d = Math.max(0.0, depth);
  if (st.shape === "TABULAR" && st.curveName) {
    const curve = deck.curves?.get(st.curveName.toUpperCase());
    if (curve && curve.points.length > 0) {
      const pts = [...curve.points].sort((a, b) => a.x - b.x);
      if (d <= pts[0]!.x) return Math.max(1.13, pts[0]!.y);
      if (d >= pts[pts.length - 1]!.x) return Math.max(1.13, pts[pts.length - 1]!.y);
      for (let i = 0; i < pts.length - 1; i++) {
        if (d >= pts[i]!.x && d <= pts[i + 1]!.x) {
          const span = pts[i + 1]!.x - pts[i]!.x;
          const t = span > 0 ? (d - pts[i]!.x) / span : 0.0;
          return Math.max(1.13, pts[i]!.y + t * (pts[i + 1]!.y - pts[i]!.y));
        }
      }
    }
  }
  // FUNCTIONAL: A(d) = A * d^B + C
  const a = st.funcA ?? 100.0;
  const b = st.funcB ?? 0.0;
  const c = st.funcC ?? 0.0;
  return Math.max(1.13, a * Math.pow(d, b) + c);
}

function sampleDeckRainfallMmHr(deck: SwmmDeck, tSeconds: number, defaultRainMmHr: number, isUS: boolean): number {
  if (!deck.rainGages || deck.rainGages.size === 0 || !deck.timeSeries || deck.timeSeries.size === 0) {
    return defaultRainMmHr;
  }
  const firstGage = deck.rainGages.values().next().value;
  if (!firstGage?.tseries) return defaultRainMmHr;
  const pts = deck.timeSeries.get(firstGage.tseries.toUpperCase());
  if (!pts || pts.length === 0) return defaultRainMmHr;

  const tHr = tSeconds / 3600.0;
  let rawVal = pts[0]!.value;
  for (let i = 0; i < pts.length; i++) {
    if (tHr >= pts[i]!.timeHours) {
      rawVal = pts[i]!.value;
    } else {
      break;
    }
  }
  const ratePerHr = firstGage.format === "VOLUME" ? rawVal / Math.max(0.05, firstGage.intervalHours) : rawVal;
  const mmPerHr = isUS ? ratePerHr * 25.4 : ratePerHr;
  return Math.max(0.0, mmPerHr * (firstGage.scf ?? 1.0));
}

/**
 * Unsteady time-stepping 1D Saint-Venant Dynamic Wave (`DYNWAVE`) solver with Preissmann slot
 * surcharge pressurization and nonlinear reservoir subcatchment rainfall-runoff.
 *
 * Solves:
 *   - Subcatchment overland runoff: Q_runoff = W * (1/n) * (d - d_p)^(5/3) * S^(1/2)
 *   - Conduit 1D Saint-Venant momentum: dQ/dt + d(Q^2/A)/dx + g*A*dH/dx + g*A*S_f = 0
 *   - Nodal continuity with Preissmann slot: A_node * dH/dt = sum(Q_in) - sum(Q_out) + Q_runoff
 */
export function solveSwmmDynamicWave(deck: SwmmDeck, options?: SwmmDynamicWaveOptions): SwmmDynamicWaveResult {
  const isUS = deck.flowUnits === "CFS" || deck.flowUnits === "GPM" || deck.flowUnits === "MGD";
  const kManning = isUS ? 1.486 : 1.0;
  const g = isUS ? 32.174 : 9.80665;

  const duration = options?.durationSeconds ?? 120.0;
  const dt = Math.max(0.1, options?.timeStepSeconds ?? 2.0);
  const nSteps = Math.max(1, Math.round(duration / dt));
  const waveSpeed = options?.surchargeWaveSpeed ?? 25.0;

  // Rainfall and infiltration rates in m/s (or ft/s)
  const rainMmHrDefault = options?.rainfallIntensityMmPerHr ?? 36.0;
  const infilMmHrDefault = options?.infiltrationRateMmPerHr ?? 5.0;

  const nRawJunctions = deck.junctions.size;
  const nStorage = deck.storage.size;
  const nJunctions = nRawJunctions + nStorage; // all dynamic-head nodes (junctions + storage)
  const nOutfalls = deck.outfalls.size;
  const totalNodes = nJunctions + nOutfalls;

  const nodeIdxMap = new Map<string, number>();
  const nodeIds: string[] = new Array(totalNodes);
  const elevations = new Float64Array(totalNodes);
  const maxDepths = new Float64Array(totalNodes);
  const surDepths = new Float64Array(totalNodes);
  const pondAreas = new Float64Array(totalNodes);
  const heads = new Float64Array(totalNodes);
  const depths = new Float64Array(totalNodes);
  const minDepths = new Float64Array(nJunctions);
  const storageNodes = new Map<number, SwmmStorage>();

  let jIdx = 0;
  for (const [id, j] of deck.junctions) {
    nodeIdxMap.set(id, jIdx);
    nodeIds[jIdx] = id;
    elevations[jIdx] = j.elevation;
    maxDepths[jIdx] = j.maxDepth > 0 ? j.maxDepth : 2.5;
    surDepths[jIdx] = j.surDepth ?? 0.0;
    pondAreas[jIdx] = j.aPond && j.aPond > 0 ? j.aPond : 1.13;
    const initD = j.initDepth && j.initDepth > 0 ? j.initDepth : maxDepths[jIdx]! * 0.2;
    minDepths[jIdx] = j.initDepth && j.initDepth > 0 ? j.initDepth * 0.5 : 0.02;
    depths[jIdx] = initD;
    heads[jIdx] = j.elevation + initD;
    jIdx++;
  }

  for (const [id, st] of deck.storage) {
    nodeIdxMap.set(id, jIdx);
    nodeIds[jIdx] = id;
    storageNodes.set(jIdx, st);
    elevations[jIdx] = st.elevation;
    maxDepths[jIdx] = st.maxDepth > 0 ? st.maxDepth : 3.0;
    surDepths[jIdx] = 0.0;
    const initD = st.initDepth !== undefined && st.initDepth >= 0 ? st.initDepth : 0.1;
    pondAreas[jIdx] = getStorageSurfaceArea(st, initD, deck);
    minDepths[jIdx] = 0.01;
    depths[jIdx] = initD;
    heads[jIdx] = st.elevation + initD;
    jIdx++;
  }

  let oIdx = nJunctions;
  for (const [id, o] of deck.outfalls) {
    nodeIdxMap.set(id, oIdx);
    nodeIds[oIdx] = id;
    elevations[oIdx] = o.elevation;
    maxDepths[oIdx] = 10.0;
    surDepths[oIdx] = 0.0;
    pondAreas[oIdx] = 10.0;
    const head = o.type === "FIXED" || o.type === "TIDAL" ? (o.stage ?? o.elevation) : o.elevation;
    const stageDepth = Math.max(0.0, head - o.elevation);
    depths[oIdx] = stageDepth;
    heads[oIdx] = head;
    oIdx++;
  }

  // Conduits setup
  const nConduits = deck.conduits.size;
  const conduitIds: string[] = new Array(nConduits);
  const cDiam = new Float64Array(nConduits);
  const cRoughness = new Float64Array(nConduits);
  const cLength = new Float64Array(nConduits);
  const cInletNode = new Int32Array(nConduits);
  const cOutletNode = new Int32Array(nConduits);
  const cFlows = new Float64Array(nConduits);
  const cVels = new Float64Array(nConduits);
  const cDepths = new Float64Array(nConduits);
  const cSurcharged = new Uint8Array(nConduits);
  const cPeakFlows = new Float64Array(nConduits);
  const peakConduitFlows: Record<string, number> = {};

  let cIdx = 0;
  for (const [id, c] of deck.conduits) {
    conduitIds[cIdx] = id;
    const inNodeIdx = nodeIdxMap.get(c.inletNode);
    const outNodeIdx = nodeIdxMap.get(c.outletNode);
    if (inNodeIdx === undefined || outNodeIdx === undefined) {
      throw new Error(
        `Conduit '${id}' references undefined junction: inlet '${c.inletNode}', outlet '${c.outletNode}'`,
      );
    }
    cInletNode[cIdx] = inNodeIdx;
    cOutletNode[cIdx] = outNodeIdx;

    const xsec = deck.crossSections.get(id);
    const D = xsec?.geom1 ?? 1.0;
    cDiam[cIdx] = D;
    const n = Math.max(c.roughness, 0.005);
    cRoughness[cIdx] = n;
    const L = Math.max(c.length, 1.0);
    cLength[cIdx] = L;

    // Initialize conduit flow from initial head gradient or initFlow
    const dH0 = heads[inNodeIdx]! - heads[outNodeIdx]!;
    const d0 = Math.max(0.05 * D, 0.5 * (depths[inNodeIdx]! + depths[outNodeIdx]!));
    const sec0 = computePreissmannSection(D, d0, waveSpeed, xsec);
    const qManning0 =
      (dH0 >= 0 ? 1.0 : -1.0) *
      (kManning / n) *
      sec0.area *
      Math.pow(Math.max(1e-4, sec0.hydRadius), 2.0 / 3.0) *
      Math.sqrt(Math.max(1e-6, Math.abs(dH0) / L));
    cFlows[cIdx] = c.initFlow && c.initFlow !== 0 ? c.initFlow : qManning0;
    cDepths[cIdx] = d0;
    cVels[cIdx] = sec0.area > 0 ? cFlows[cIdx]! / sec0.area : 0.0;
    const initAbsFlow = Math.abs(cFlows[cIdx]!);
    cPeakFlows[cIdx] = initAbsFlow;
    peakConduitFlows[id] = initAbsFlow;
    cIdx++;
  }

  const cXsecs: Array<SwmmCrossSection | undefined> = conduitIds.map((id) => deck.crossSections.get(id));
  const hasNonCircular = cXsecs.some((x) => x !== undefined && x.shape !== "CIRCULAR");

  // Weirs, Orifices, Pumps setup
  const linkOffsets = getLinkOffsetsMode(deck);
  const { weirList, wInletNode, wOutletNode } = prepareWeirs(deck, nodeIdxMap);
  const nWeirs = weirList.length;
  const wFlows = new Float64Array(nWeirs);

  const orificeList: SwmmOrifice[] = [];
  const oInletNode: number[] = [];
  const oOutletNode: number[] = [];
  for (const [id, o] of deck.orifices) {
    const inIdx = nodeIdxMap.get(o.inletNode);
    const outIdx = nodeIdxMap.get(o.outletNode);
    if (inIdx === undefined || outIdx === undefined) {
      throw new Error(`Orifice '${id}' references undefined node: inlet '${o.inletNode}', outlet '${o.outletNode}'`);
    }
    orificeList.push(o);
    oInletNode.push(inIdx);
    oOutletNode.push(outIdx);
  }
  const nOrifices = orificeList.length;
  const oFlows = new Float64Array(nOrifices);

  const pumpList: SwmmPump[] = [];
  const pInletNode: number[] = [];
  const pOutletNode: number[] = [];
  for (const [id, p] of deck.pumps) {
    const inIdx = nodeIdxMap.get(p.inletNode);
    const outIdx = nodeIdxMap.get(p.outletNode);
    if (inIdx === undefined || outIdx === undefined) {
      throw new Error(`Pump '${id}' references undefined node: inlet '${p.inletNode}', outlet '${p.outletNode}'`);
    }
    pumpList.push(p);
    pInletNode.push(inIdx);
    pOutletNode.push(outIdx);
  }
  const nPumps = pumpList.length;
  const pFlows = new Float64Array(nPumps);

  const outletList: SwmmOutlet[] = [];
  const olInletNode: number[] = [];
  const olOutletNode: number[] = [];
  for (const [id, ol] of deck.outlets ?? []) {
    const inIdx = nodeIdxMap.get(ol.inletNode);
    const outIdx = nodeIdxMap.get(ol.outletNode);
    if (inIdx === undefined || outIdx === undefined) {
      throw new Error(`Outlet '${id}' references undefined node: inlet '${ol.inletNode}', outlet '${ol.outletNode}'`);
    }
    outletList.push(ol);
    olInletNode.push(inIdx);
    olOutletNode.push(outIdx);
  }
  const nOutlets = outletList.length;
  const olFlows = new Float64Array(nOutlets);

  const activeRules = options?.controlRules ?? deck.controls ?? [];
  const rtcEvents: SwmmInlineRtcEvent[] = [];
  const linkSettings = new Map<string, number>();
  for (const r of activeRules) {
    linkSettings.set(r.linkId.toLowerCase(), 1.0);
  }
  const cSettings = new Float64Array(nConduits).fill(1.0);

  for (let w = 0; w < nWeirs; w++) {
    const weir = weirList[w]!;
    const inNodeIdx = wInletNode[w]!;
    const outNodeIdx = wOutletNode[w]!;
    wFlows[w] = computeWeirFlow(
      weir,
      deck.crossSections.get(weir.id),
      heads[inNodeIdx]!,
      heads[outNodeIdx]!,
      elevations[inNodeIdx]!,
      linkOffsets,
    ).flow;
  }

  // Subcatchment nonlinear reservoir state
  const subIds = Array.from(deck.subcatchments.keys());
  const subDepths = new Float64Array(subIds.length);
  const subRunoffs = new Float64Array(subIds.length);
  for (let s = 0; s < subIds.length; s++) {
    // Seed initial surface moisture above depression storage so active rainfall immediately generates overland flow
    subDepths[s] = isUS ? 0.015 : 0.004;
  }

  const timeSeries: SwmmDynamicWaveStep[] = [];
  const nodeExternalInflow = new Float64Array(totalNodes);
  if (deck.inflows) {
    for (const inflow of deck.inflows.values()) {
      if (inflow.constituent === "FLOW" && inflow.baseline > 0) {
        const nIdx = nodeIdxMap.get(inflow.nodeId);
        if (nIdx !== undefined) {
          nodeExternalInflow[nIdx] = (nodeExternalInflow[nIdx] ?? 0) + inflow.baseline;
        }
      }
    }
  }
  const nodeRunoffInflow = new Float64Array(totalNodes);

  let initStorageVol = 0.0;
  for (let j = 0; j < nJunctions; j++) {
    initStorageVol += pondAreas[j]! * depths[j]!;
  }
  let totalInflowVol = 0.0;
  let totalOutflowVol = 0.0;

  for (let step = 0; step <= nSteps; step++) {
    const t = step * dt;
    nodeRunoffInflow.set(nodeExternalInflow);
    const stepRainMmHr = sampleDeckRainfallMmHr(deck, t, rainMmHrDefault, isUS);

    // 1. Update subcatchment ponded depths & nonlinear reservoir runoff:
    //    Q_runoff = W * (1/n) * (d - d_p)^(5/3) * S^(1/2)
    for (let s = 0; s < subIds.length; s++) {
      const scId = subIds[s]!;
      const sc = deck.subcatchments.get(scId)!;
      // Convert catchment area (ha -> m^2, or acres -> ft^2)
      const areaM2 = Math.max(1.0, sc.area * (isUS ? 43560.0 : 10000.0));
      const qRunoff = computeSubcatchmentRunoff(sc, subDepths[s]!, { isUS });
      subRunoffs[s] = qRunoff;

      const outIdx = nodeIdxMap.get(sc.outlet);
      if (outIdx !== undefined) {
        nodeRunoffInflow[outIdx] = (nodeRunoffInflow[outIdx] ?? 0) + qRunoff;
      }

      if (step < nSteps) {
        const infil = deck.infiltration?.get(scId);
        const infilMmHr = infil
          ? infil.minRate + (infil.maxRate - infil.minRate) * Math.exp(-infil.decay * (t / 3600.0))
          : infilMmHrDefault;
        const impervFrac = Math.max(0.0, Math.min(1.0, sc.impervPct / 100.0));
        const effInfilMmHr = infilMmHr * (1.0 - impervFrac);
        const netRainRate = Math.max(0.0, (stepRainMmHr - effInfilMmHr) / (1000.0 * 3600.0)) * (isUS ? 3.28084 : 1.0);
        const dDepth = (netRainRate - qRunoff / areaM2) * dt;
        subDepths[s] = Math.max(0.0, subDepths[s]! + dDepth);
      }
    }

    if (step < nSteps) {
      for (let j = 0; j < nJunctions; j++) {
        totalInflowVol += nodeRunoffInflow[j]! * dt;
      }
    }

    // Evaluate inline RTC rules at time t
    if (activeRules.length > 0) {
      for (const rule of activeRules) {
        const nIdx = nodeIdxMap.get(rule.nodeId.toUpperCase());
        const measuredDepth = nIdx !== undefined ? (depths[nIdx] ?? 0.0) : 0.0;
        let triggered = false;
        switch (rule.operator) {
          case ">":
            triggered = measuredDepth > rule.thresholdDepth;
            break;
          case ">=":
            triggered = measuredDepth >= rule.thresholdDepth;
            break;
          case "<":
            triggered = measuredDepth < rule.thresholdDepth;
            break;
          case "<=":
            triggered = measuredDepth <= rule.thresholdDepth;
            break;
          case "=":
            triggered = Math.abs(measuredDepth - rule.thresholdDepth) < 1e-4;
            break;
        }
        if (triggered) {
          const lKey = rule.linkId.toLowerCase();
          if (linkSettings.get(lKey) !== rule.actionSetting) {
            linkSettings.set(lKey, rule.actionSetting);
            rtcEvents.push({
              timeSeconds: t,
              ruleId: rule.id,
              linkId: rule.linkId,
              linkType: rule.linkType,
              appliedSetting: rule.actionSetting,
              triggeredByNode: rule.nodeId,
              measuredDepth,
              thresholdDepth: rule.thresholdDepth,
            });
          }
        }
      }
      for (let c = 0; c < nConduits; c++) {
        const s = linkSettings.get(conduitIds[c]!.toLowerCase());
        if (s !== undefined) cSettings[c] = s;
      }
    }

    // Record snapshot
    const nodeHeadsSnap: Record<string, number> = {};
    const nodeDepthsSnap: Record<string, number> = {};
    for (let i = 0; i < totalNodes; i++) {
      nodeHeadsSnap[nodeIds[i]!] = heads[i]!;
      nodeDepthsSnap[nodeIds[i]!] = depths[i]!;
    }
    const conduitFlowsSnap: Record<string, number> = {};
    const conduitVelsSnap: Record<string, number> = {};
    for (let c = 0; c < nConduits; c++) {
      conduitFlowsSnap[conduitIds[c]!] = cFlows[c]!;
      conduitVelsSnap[conduitIds[c]!] = cVels[c]!;
    }
    const weirFlowsSnap: Record<string, number> = {};
    for (let w = 0; w < nWeirs; w++) {
      weirFlowsSnap[weirList[w]!.id] = wFlows[w]!;
    }
    const subRunoffSnap: Record<string, number> = {};
    for (let s = 0; s < subIds.length; s++) {
      subRunoffSnap[subIds[s]!] = subRunoffs[s]!;
    }

    timeSeries.push({
      timeSeconds: t,
      nodeHeads: nodeHeadsSnap,
      nodeDepths: nodeDepthsSnap,
      conduitFlows: conduitFlowsSnap,
      conduitVelocities: conduitVelsSnap,
      weirFlows: nWeirs > 0 ? weirFlowsSnap : undefined,
      subcatchmentRunoffs: subRunoffSnap,
    });

    if (step === nSteps) break;

    // 2. Sub-step 1D Saint-Venant momentum & nodal continuity with Courant CFL limit
    let minLen = 100.0;
    for (let c = 0; c < nConduits; c++) {
      if (cLength[c]! < minLen) minLen = cLength[c]!;
    }
    const maxWave = Math.max(5.0, waveSpeed * 0.4);
    const courantDt = Math.max(0.25, (0.7 * minLen) / maxWave);
    const nSub = Math.max(1, Math.ceil(dt / Math.min(1.0, courantDt)));
    const dtSub = dt / nSub;

    if (
      nWeirs === 0 &&
      nOrifices === 0 &&
      nPumps === 0 &&
      nOutlets === 0 &&
      !hasNonCircular &&
      storageNodes.size === 0 &&
      activeRules.length === 0
    ) {
      swmmConduitMomentumStepWasm({
        nConduits,
        nJunctions,
        totalNodes,
        cInlet: cInletNode,
        cOutlet: cOutletNode,
        cDiam,
        cRoughness,
        cLength,
        cFlows,
        cVels,
        cDepths,
        cSurcharged,
        cPeakFlows,
        elevations,
        pondAreas,
        minDepths,
        depths,
        heads,
        nodeRunoffInflow,
        dtSub,
        g,
        kManning,
        waveSpeed,
        nSub,
      });
      for (let c = 0; c < nConduits; c++) {
        peakConduitFlows[conduitIds[c]!] = cPeakFlows[c]!;
        if (cOutletNode[c]! >= nJunctions) {
          totalOutflowVol += Math.max(0.0, cFlows[c]!) * dt;
        }
      }
      continue;
    }

    const cAreas = new Float64Array(nConduits);
    const nodeInSum = new Float64Array(nJunctions);
    const nodeOutSum = new Float64Array(nJunctions);
    const nodeOutScale = new Float64Array(nJunctions);

    for (let sub = 0; sub < nSub; sub++) {
      const nodeNetQ = new Float64Array(totalNodes);
      const nodeSurfArea = new Float64Array(totalNodes);
      const nodeDqDh = new Float64Array(totalNodes);
      nodeInSum.fill(0.0);
      nodeOutSum.fill(0.0);

      for (let i = 0; i < nJunctions; i++) {
        const st = storageNodes.get(i);
        if (st) {
          pondAreas[i] = getStorageSurfaceArea(st, depths[i]!, deck);
        }
        nodeNetQ[i] = nodeRunoffInflow[i]!;
        nodeSurfArea[i] = pondAreas[i]!;
        nodeInSum[i] = nodeRunoffInflow[i]!;
      }

      // Conduit 1D Saint-Venant momentum update:
      //   dQ/dt + d(Q^2/A)/dx + g*A*dH/dx + g*A*S_f = 0
      for (let c = 0; c < nConduits; c++) {
        const inIdx = cInletNode[c]!;
        const outIdx = cOutletNode[c]!;
        const D = cDiam[c]!;
        const xsec = cXsecs[c];
        const n = cRoughness[c]!;
        const L = cLength[c]!;

        const dIn = Math.max(0.05 * D, depths[inIdx]!);
        const dOut = Math.max(0.05 * D, depths[outIdx]!);
        const dMid = 0.5 * (dIn + dOut);

        const secIn = computePreissmannSection(D, dIn, waveSpeed, xsec);
        const secOut = computePreissmannSection(D, dOut, waveSpeed, xsec);
        const secMid = computePreissmannSection(D, dMid, waveSpeed, xsec);

        if (secMid.isSurcharged || dIn >= D || dOut >= D) {
          cSurcharged[c] = 1;
        }

        const A = Math.max(1e-4, secMid.area);
        cAreas[c] = A;
        const Rh = Math.max(1e-4, secMid.hydRadius);
        const qOld = cFlows[c]!;
        const vOld = qOld / A;

        // Convective inertia term d(Q^2/A)/dx (suppressed when either end is near-dry to prevent artificial acceleration)
        const aIn = Math.max(1e-3, secIn.area);
        const aOut = Math.max(1e-3, secOut.area);
        const vIn = qOld / aIn;
        const vOut = qOld / aOut;
        const dConvDx =
          dIn > 0.15 * D && dOut > 0.15 * D
            ? Math.max(-0.5 * g * A, Math.min(0.5 * g * A, ((vOut - vIn) / L) * qOld))
            : 0.0;

        // Hydraulic head gradient term -g * A * dH/dx = g * A * (H_in - H_out) / L
        const dH = heads[inIdx]! - heads[outIdx]!;
        const pressureGradTerm = g * A * (dH / L);

        // Semi-implicit Manning friction coefficient: g * n^2 * |v| / (k_M^2 * R_h^(4/3))
        const fricDragCoeff =
          (g * n * n * Math.max(0.05, Math.abs(vOld))) / (kManning * kManning * Math.pow(Rh, 4.0 / 3.0));

        const qNew = ((qOld + dtSub * (pressureGradTerm - dConvDx)) / (1.0 + dtSub * fricDragCoeff)) * cSettings[c]!;
        cFlows[c] = qNew;
        cDepths[c] = dMid;

        // Contribute conduit surface width (open-channel top width or Preissmann slot width) to connected nodes
        const halfArea = 0.5 * secMid.topWidth * L;
        nodeSurfArea[inIdx] = (nodeSurfArea[inIdx] ?? 0) + halfArea;
        nodeSurfArea[outIdx] = (nodeSurfArea[outIdx] ?? 0) + halfArea;

        if (qNew >= 0.0) {
          if (inIdx < nJunctions) nodeOutSum[inIdx]! += qNew;
          if (outIdx < nJunctions) nodeInSum[outIdx]! += qNew;
        } else {
          if (outIdx < nJunctions) nodeOutSum[outIdx]! += -qNew;
          if (inIdx < nJunctions) nodeInSum[inIdx]! += -qNew;
        }
      }

      // Weir hydraulic routing with semi-implicit head derivative damping
      for (let w = 0; w < nWeirs; w++) {
        const weir = weirList[w]!;
        const liveSetting = linkSettings.get(weir.id.toLowerCase()) ?? weir.setting;
        const inIdx = wInletNode[w]!;
        const outIdx = wOutletNode[w]!;
        const evalRes = computeWeirFlow(
          liveSetting !== undefined ? { ...weir, setting: liveSetting } : weir,
          deck.crossSections.get(weir.id),
          heads[inIdx]!,
          heads[outIdx]!,
          elevations[inIdx]!,
          linkOffsets,
        );
        wFlows[w] = evalRes.flow;
        nodeDqDh[inIdx] = (nodeDqDh[inIdx] ?? 0) + evalRes.dQdH;
        nodeDqDh[outIdx] = (nodeDqDh[outIdx] ?? 0) + evalRes.dQdH;
        if (evalRes.flow >= 0.0) {
          if (inIdx < nJunctions) nodeOutSum[inIdx]! += evalRes.flow;
          if (outIdx < nJunctions) nodeInSum[outIdx]! += evalRes.flow;
        } else {
          if (outIdx < nJunctions) nodeOutSum[outIdx]! += -evalRes.flow;
          if (inIdx < nJunctions) nodeInSum[inIdx]! += -evalRes.flow;
        }
      }

      // Orifice hydraulic routing
      for (let oi = 0; oi < nOrifices; oi++) {
        const orf = orificeList[oi]!;
        const liveSetting = linkSettings.get(orf.id.toLowerCase()) ?? orf.setting;
        const inIdx = oInletNode[oi]!;
        const outIdx = oOutletNode[oi]!;
        const evalRes = computeOrificeFlow(
          liveSetting !== undefined ? { ...orf, setting: liveSetting } : orf,
          deck.crossSections.get(orf.id),
          heads[inIdx]!,
          heads[outIdx]!,
          elevations[inIdx]!,
          g,
          linkOffsets,
        );
        oFlows[oi] = evalRes.flow;
        nodeDqDh[inIdx] = (nodeDqDh[inIdx] ?? 0) + evalRes.dQdH;
        nodeDqDh[outIdx] = (nodeDqDh[outIdx] ?? 0) + evalRes.dQdH;
        if (evalRes.flow >= 0.0) {
          if (inIdx < nJunctions) nodeOutSum[inIdx]! += evalRes.flow;
          if (outIdx < nJunctions) nodeInSum[outIdx]! += evalRes.flow;
        } else {
          if (outIdx < nJunctions) nodeOutSum[outIdx]! += -evalRes.flow;
          if (inIdx < nJunctions) nodeInSum[inIdx]! += -evalRes.flow;
        }
      }

      // Pump hydraulic routing
      for (let pi = 0; pi < nPumps; pi++) {
        const pump = pumpList[pi]!;
        const liveSetting = linkSettings.get(pump.id.toLowerCase()) ?? pump.setting;
        const inIdx = pInletNode[pi]!;
        const outIdx = pOutletNode[pi]!;
        const evalRes = computePumpFlow(
          liveSetting !== undefined ? { ...pump, setting: liveSetting } : pump,
          deck,
          depths[inIdx]!,
          heads[inIdx]!,
          heads[outIdx]!,
        );
        pFlows[pi] = evalRes.flow;
        if (evalRes.flow > 0.0) {
          if (inIdx < nJunctions) nodeOutSum[inIdx]! += evalRes.flow;
          if (outIdx < nJunctions) nodeInSum[outIdx]! += evalRes.flow;
        }
      }

      // Outlet link routing
      for (let oli = 0; oli < nOutlets; oli++) {
        const ol = outletList[oli]!;
        const inIdx = olInletNode[oli]!;
        const outIdx = olOutletNode[oli]!;
        const evalRes = computeOutletFlow(ol, deck, heads[inIdx]!, heads[outIdx]!, elevations[inIdx]!, linkOffsets);
        olFlows[oli] = evalRes.flow;
        nodeDqDh[inIdx] = (nodeDqDh[inIdx] ?? 0) + evalRes.dQdH;
        if (evalRes.flow > 0.0) {
          if (inIdx < nJunctions) nodeOutSum[inIdx]! += evalRes.flow;
          if (outIdx < nJunctions) nodeInSum[outIdx]! += evalRes.flow;
        }
      }

      // Enforce mass-conserving outflow limit at dry junctions so empty nodes cannot generate phantom water
      for (let j = 0; j < nJunctions; j++) {
        const aNode = Math.max(1.13, nodeSurfArea[j]!);
        const availRate = Math.max(0.0, ((depths[j]! - minDepths[j]!) * aNode) / dtSub + nodeInSum[j]!);
        nodeOutScale[j] = nodeOutSum[j]! > availRate && nodeOutSum[j]! > 0.0 ? availRate / nodeOutSum[j]! : 1.0;
      }

      for (let c = 0; c < nConduits; c++) {
        const inIdx = cInletNode[c]!;
        const outIdx = cOutletNode[c]!;
        let qNew = cFlows[c]!;
        if (qNew >= 0.0 && inIdx < nJunctions) {
          qNew *= nodeOutScale[inIdx]!;
        } else if (qNew < 0.0 && outIdx < nJunctions) {
          qNew *= nodeOutScale[outIdx]!;
        }
        cFlows[c] = qNew;
        cVels[c] = qNew / cAreas[c]!;
        const id = conduitIds[c]!;
        if (Math.abs(qNew) > (peakConduitFlows[id] ?? 0)) {
          peakConduitFlows[id] = Math.abs(qNew);
        }
        nodeNetQ[inIdx] = (nodeNetQ[inIdx] ?? 0) - qNew;
        nodeNetQ[outIdx] = (nodeNetQ[outIdx] ?? 0) + qNew;
      }

      for (let w = 0; w < nWeirs; w++) {
        const inIdx = wInletNode[w]!;
        const outIdx = wOutletNode[w]!;
        let qWeir = wFlows[w]!;
        if (qWeir >= 0.0 && inIdx < nJunctions) {
          qWeir *= nodeOutScale[inIdx]!;
        } else if (qWeir < 0.0 && outIdx < nJunctions) {
          qWeir *= nodeOutScale[outIdx]!;
        }
        wFlows[w] = qWeir;
        nodeNetQ[inIdx] = (nodeNetQ[inIdx] ?? 0) - qWeir;
        nodeNetQ[outIdx] = (nodeNetQ[outIdx] ?? 0) + qWeir;
        if (outIdx >= nJunctions && qWeir > 0) totalOutflowVol += qWeir * dtSub;
      }

      for (let oi = 0; oi < nOrifices; oi++) {
        const inIdx = oInletNode[oi]!;
        const outIdx = oOutletNode[oi]!;
        let qOrf = oFlows[oi]!;
        if (qOrf >= 0.0 && inIdx < nJunctions) {
          qOrf *= nodeOutScale[inIdx]!;
        } else if (qOrf < 0.0 && outIdx < nJunctions) {
          qOrf *= nodeOutScale[outIdx]!;
        }
        oFlows[oi] = qOrf;
        nodeNetQ[inIdx] = (nodeNetQ[inIdx] ?? 0) - qOrf;
        nodeNetQ[outIdx] = (nodeNetQ[outIdx] ?? 0) + qOrf;
        if (outIdx >= nJunctions && qOrf > 0) totalOutflowVol += qOrf * dtSub;
      }

      for (let pi = 0; pi < nPumps; pi++) {
        const inIdx = pInletNode[pi]!;
        const outIdx = pOutletNode[pi]!;
        let qPump = pFlows[pi]!;
        if (qPump > 0.0 && inIdx < nJunctions) {
          qPump *= nodeOutScale[inIdx]!;
        }
        pFlows[pi] = qPump;
        nodeNetQ[inIdx] = (nodeNetQ[inIdx] ?? 0) - qPump;
        nodeNetQ[outIdx] = (nodeNetQ[outIdx] ?? 0) + qPump;
        if (outIdx >= nJunctions && qPump > 0) totalOutflowVol += qPump * dtSub;
      }

      for (let oli = 0; oli < nOutlets; oli++) {
        const inIdx = olInletNode[oli]!;
        const outIdx = olOutletNode[oli]!;
        let qOl = olFlows[oli]!;
        if (qOl > 0.0 && inIdx < nJunctions) {
          qOl *= nodeOutScale[inIdx]!;
        }
        olFlows[oli] = qOl;
        nodeNetQ[inIdx] = (nodeNetQ[inIdx] ?? 0) - qOl;
        nodeNetQ[outIdx] = (nodeNetQ[outIdx] ?? 0) + qOl;
        if (outIdx >= nJunctions && qOl > 0) totalOutflowVol += qOl * dtSub;
      }

      for (let c = 0; c < nConduits; c++) {
        if (cOutletNode[c]! >= nJunctions) {
          totalOutflowVol += Math.max(0.0, cFlows[c]!) * dtSub;
        }
      }

      // Nodal continuity update at junctions: (A_node + dt * sum|dQ/dH|) * dH = Q_net * dt
      for (let j = 0; j < nJunctions; j++) {
        const aNode = Math.max(1.13, nodeSurfArea[j]!);
        const denom = aNode + dtSub * nodeDqDh[j]!;
        const dH = (nodeNetQ[j]! * dtSub) / denom;
        const elev = elevations[j]!;
        const newDepth = Math.max(minDepths[j]!, depths[j]! + dH);
        depths[j] = newDepth;
        heads[j] = elev + newDepth;
      }
    }
  }

  // Build final SwmmRoutingResult compatible summary
  const nodeResults = new Map<string, NodeHydraulicResult>();
  const conduitResults = new Map<string, ConduitFlowResult>();
  const subcatchmentRunoffMap = new Map<string, number>();

  for (let s = 0; s < subIds.length; s++) {
    subcatchmentRunoffMap.set(subIds[s]!, subRunoffs[s]!);
  }

  let isFlooding = false;
  for (let i = 0; i < totalNodes; i++) {
    const id = nodeIds[i]!;
    const depth = depths[i]!;
    const maxCapDepth = maxDepths[i]! + surDepths[i]!;
    const overflow = i < nJunctions && depth > maxCapDepth ? depth - maxCapDepth : 0.0;
    if (overflow > 0) isFlooding = true;
    nodeResults.set(id, {
      nodeId: id,
      head: heads[i]!,
      depth,
      inflow: nodeRunoffInflow[i]!,
      overflow,
    });
  }

  let totalInflow = 0.0;
  let totalOutflow = 0.0;
  const surchargedConduits: string[] = [];

  for (let c = 0; c < nConduits; c++) {
    const id = conduitIds[c]!;
    const inIdx = cInletNode[c]!;
    const outIdx = cOutletNode[c]!;
    const D = cDiam[c]!;
    const n = cRoughness[c]!;
    const L = cLength[c]!;

    const flow = Math.max(0.0, cFlows[c]!);
    const dCond = cDepths[c]!;
    const sec = computePreissmannSection(D, dCond, waveSpeed);

    const slope = Math.max(1e-5, Math.abs(heads[inIdx]! - heads[outIdx]!) / L);
    const aFull = (Math.PI * D * D) / 4.0;
    const rFull = D / 4.0;
    const qFull = (kManning / n) * aFull * Math.pow(rFull, 2.0 / 3.0) * Math.sqrt(slope);

    const capFrac = qFull > 0 ? flow / qFull : 0.0;
    const isSur = cSurcharged[c] === 1 || sec.isSurcharged || capFrac >= 1.0;
    if (isSur) surchargedConduits.push(id);

    const status = isSur ? "SURCHARGED" : flow < 1e-4 ? "DRY" : "NORMAL";
    conduitResults.set(id, {
      conduitId: id,
      flowRate: flow,
      velocity: sec.area > 0 ? flow / sec.area : 0.0,
      depth: Math.min(D, dCond),
      capacityFraction: capFrac,
      status,
    });

    const inNodeRes = nodeResults.get(nodeIds[inIdx]!)!;
    inNodeRes.inflow += flow;
    totalInflow += flow;
    if (outIdx >= nJunctions) {
      totalOutflow += flow;
    }
  }

  const { weirResults, addedInflow, addedOutflow } = summarizeWeirResults(
    deck,
    weirList,
    wInletNode,
    wOutletNode,
    heads,
    elevations,
    nJunctions,
    linkOffsets,
    nodeResults,
  );
  totalInflow += addedInflow;
  totalOutflow += addedOutflow;

  const orificeResults = new Map<string, OrificeFlowResult>();
  for (let oi = 0; oi < nOrifices; oi++) {
    const orf = orificeList[oi]!;
    const inIdx = oInletNode[oi]!;
    const outIdx = oOutletNode[oi]!;
    const evalRes = computeOrificeFlow(
      orf,
      deck.crossSections.get(orf.id),
      heads[inIdx]!,
      heads[outIdx]!,
      elevations[inIdx]!,
      g,
      linkOffsets,
    );
    const flow = evalRes.flow;
    const status: OrificeFlowResult["status"] =
      Math.abs(flow) < 1e-6
        ? "DRY"
        : evalRes.isSurcharged
          ? "SURCHARGED"
          : evalRes.isSubmerged
            ? "SUBMERGED"
            : "NORMAL";
    orificeResults.set(orf.id, { orificeId: orf.id, flowRate: flow, headDiff: evalRes.headDiff, status });
  }

  const pumpResults = new Map<string, PumpFlowResult>();
  for (let pi = 0; pi < nPumps; pi++) {
    const pump = pumpList[pi]!;
    const inIdx = pInletNode[pi]!;
    const outIdx = pOutletNode[pi]!;
    const evalRes = computePumpFlow(pump, deck, depths[inIdx]!, heads[inIdx]!, heads[outIdx]!);
    pumpResults.set(pump.id, { pumpId: pump.id, flowRate: evalRes.flow, status: evalRes.isOn ? "ON" : "OFF" });
  }

  let finalStorageVol = 0.0;
  for (let j = 0; j < nJunctions; j++) {
    finalStorageVol += pondAreas[j]! * depths[j]!;
  }
  const volDenom = initStorageVol + totalInflowVol;
  const continuityErrorPct =
    volDenom > 1e-6 ? (Math.abs(volDenom - (finalStorageVol + totalOutflowVol)) / volDenom) * 100.0 : 0.0;

  return {
    conduits: conduitResults,
    weirs: weirResults,
    orifices: orificeResults.size > 0 ? orificeResults : undefined,
    pumps: pumpResults.size > 0 ? pumpResults : undefined,
    nodes: nodeResults,
    totalInflow,
    totalOutflow,
    continuityErrorPct,
    isFlooding,
    subcatchmentRunoff: subcatchmentRunoffMap,
    timeSeries,
    peakConduitFlows,
    surchargedConduits,
    rtcEvents: rtcEvents.length > 0 ? rtcEvents : undefined,
  };
}

/**
 * Unified hydraulic solver entry point: dispatches to unsteady 1D Saint-Venant Dynamic Wave
 * when `deck.routingModel === "DYNWAVE"` and steady/kinematic routing otherwise.
 */
export function solveSwmmHydraulics(deck: SwmmDeck, options?: SwmmDynamicWaveOptions): SwmmRoutingResult {
  if (deck.routingModel === "DYNWAVE") {
    return solveSwmmDynamicWave(deck, options);
  }
  return routeNetworkFlow(deck);
}

export function routeNetworkFlow(deck: SwmmDeck): SwmmRoutingResult {
  const isUS = deck.flowUnits === "CFS" || deck.flowUnits === "GPM" || deck.flowUnits === "MGD";
  const kManning = isUS ? 1.486 : 1.0;

  const nodeResults = new Map<string, NodeHydraulicResult>();
  const conduitResults = new Map<string, ConduitFlowResult>();
  const subcatchmentRunoff = new Map<string, number>();

  // Map nodes to contiguous integer indices: junctions + storage first [0, nJunctions-1], then outfalls [nJunctions, totalNodes-1]
  const nJunctions = deck.junctions.size + deck.storage.size;
  const nOutfalls = deck.outfalls.size;
  const totalNodes = nJunctions + nOutfalls;

  const nodeIdxMap = new Map<string, number>();
  const junctionIds: string[] = new Array(nJunctions);
  const elevations = new Float64Array(totalNodes);
  const initDepths = new Float64Array(nJunctions);
  const heads = new Float64Array(totalNodes);
  const depths = new Float64Array(totalNodes);
  const extInflows = new Float64Array(totalNodes);

  let jIdx = 0;
  for (const [id, j] of deck.junctions) {
    nodeIdxMap.set(id, jIdx);
    junctionIds[jIdx] = id;
    elevations[jIdx] = j.elevation;
    initDepths[jIdx] = j.initDepth ?? 0.0;
    const depth = j.initDepth ?? j.maxDepth * 0.2;
    depths[jIdx] = depth;
    const head = j.elevation + depth;
    heads[jIdx] = head;
    nodeResults.set(id, {
      nodeId: id,
      head,
      depth,
      inflow: 0.0,
      overflow: 0.0,
    });
    jIdx++;
  }

  for (const [id, st] of deck.storage) {
    nodeIdxMap.set(id, jIdx);
    junctionIds[jIdx] = id;
    elevations[jIdx] = st.elevation;
    initDepths[jIdx] = st.initDepth ?? 0.0;
    const depth = st.initDepth ?? 0.1;
    depths[jIdx] = depth;
    const head = st.elevation + depth;
    heads[jIdx] = head;
    nodeResults.set(id, {
      nodeId: id,
      head,
      depth,
      inflow: 0.0,
      overflow: 0.0,
    });
    jIdx++;
  }

  let oIdx = nJunctions;
  for (const [id, o] of deck.outfalls) {
    nodeIdxMap.set(id, oIdx);
    elevations[oIdx] = o.elevation;
    const stage = o.stage ?? (o.type === "FREE" ? 0.0 : 0.5);
    depths[oIdx] = stage;
    const head = o.elevation + stage;
    heads[oIdx] = head;
    nodeResults.set(id, {
      nodeId: id,
      head,
      depth: stage,
      inflow: 0.0,
      overflow: 0.0,
    });
    oIdx++;
  }

  // Evaluate subcatchment nonlinear reservoir runoff into outlet junctions
  for (const [scId, sc] of deck.subcatchments) {
    const nominalPondedDepth = isUS ? 0.015 : 0.004;
    const qRunoff = computeSubcatchmentRunoff(sc, nominalPondedDepth, { isUS });
    subcatchmentRunoff.set(scId, qRunoff);
    const outIdx = nodeIdxMap.get(sc.outlet);
    if (outIdx !== undefined && outIdx < nJunctions) {
      extInflows[outIdx] = (extInflows[outIdx] ?? 0) + qRunoff;
    }
  }

  // Pre-extract conduit parameters into contiguous arrays
  const nConduits = deck.conduits.size;
  const conduitIds: string[] = new Array(nConduits);
  const cDiam = new Float64Array(nConduits);
  const cRoughness = new Float64Array(nConduits);
  const cLength = new Float64Array(nConduits);
  const cInletNode = new Int32Array(nConduits);
  const cOutletNode = new Int32Array(nConduits);

  let cIdx = 0;
  for (const [id, c] of deck.conduits) {
    conduitIds[cIdx] = id;
    const inNodeIdx = nodeIdxMap.get(c.inletNode);
    const outNodeIdx = nodeIdxMap.get(c.outletNode);
    if (inNodeIdx === undefined || outNodeIdx === undefined) {
      throw new Error(
        `Conduit '${id}' references undefined junction: inlet '${c.inletNode}', outlet '${c.outletNode}'`,
      );
    }
    cInletNode[cIdx] = inNodeIdx;
    cOutletNode[cIdx] = outNodeIdx;

    const xsec = deck.crossSections.get(id);
    cDiam[cIdx] = xsec?.geom1 ?? 1.0;
    cRoughness[cIdx] = Math.max(c.roughness, 0.005);
    cLength[cIdx] = Math.max(c.length, 1.0);
    cIdx++;
  }

  // Pre-extract weir parameters into contiguous arrays
  const linkOffsets = getLinkOffsetsMode(deck);
  const { weirList, wInletNode, wOutletNode } = prepareWeirs(deck, nodeIdxMap);
  const nWeirs = weirList.length;

  let totalInflow = 0.0;
  let totalOutflow = 0.0;
  let isFlooding = false;

  // Maximum Picard iterations for junction head continuity balance
  const maxIters = nWeirs > 0 ? 100 : 25;
  const omega = 0.5; // Relaxation factor
  const dt = 30.0; // Nominal routing time step (s)

  // Pre-allocated contiguous working arrays for zero-allocation Picard iterations
  const netFlows = new Float64Array(nJunctions);
  const flowDerivs = new Float64Array(nJunctions);

  for (let iter = 0; iter < maxIters; iter++) {
    for (let j = 0; j < nJunctions; j++) {
      netFlows[j] = extInflows[j]!;
      flowDerivs[j] = 0.0;
    }

    let maxNetError = 0.0;

    // Evaluate conduit flows
    for (let c = 0; c < nConduits; c++) {
      const inIdx = cInletNode[c]!;
      const outIdx = cOutletNode[c]!;
      const L = cLength[c]!;
      const D = cDiam[c]!;
      const n = cRoughness[c]!;

      const deltaH = heads[inIdx]! - heads[outIdx]!;
      const absDeltaH = Math.max(Math.abs(deltaH), 1e-6);
      const slope = absDeltaH / L;
      const flowSign = deltaH >= 0 ? 1.0 : -1.0;

      // Exact circular geometry with Preissmann slot for pressurized surcharge
      const inDepth = Math.max(0.05 * D, depths[inIdx]!);
      const { area, hydRadius } = computePreissmannSection(D, inDepth);
      const flow = flowSign * (kManning / n) * area * Math.pow(Math.max(1e-4, hydRadius), 2.0 / 3.0) * Math.sqrt(slope);
      const dqdH = Math.max(1e-4, Math.abs(flow) / (2.0 * absDeltaH));

      if (inIdx < nJunctions) {
        netFlows[inIdx] = (netFlows[inIdx] ?? 0) - flow;
        flowDerivs[inIdx] = (flowDerivs[inIdx] ?? 0) + dqdH;
      }
      if (outIdx < nJunctions) {
        netFlows[outIdx] = (netFlows[outIdx] ?? 0) + flow;
        flowDerivs[outIdx] = (flowDerivs[outIdx] ?? 0) + dqdH;
      }
    }

    // Evaluate weir flows
    for (let w = 0; w < nWeirs; w++) {
      const weir = weirList[w]!;
      const inIdx = wInletNode[w]!;
      const outIdx = wOutletNode[w]!;
      const evalRes = computeWeirFlow(
        weir,
        deck.crossSections.get(weir.id),
        heads[inIdx]!,
        heads[outIdx]!,
        elevations[inIdx]!,
        linkOffsets,
      );
      if (inIdx < nJunctions) {
        netFlows[inIdx] = (netFlows[inIdx] ?? 0) - evalRes.flow;
        flowDerivs[inIdx] = (flowDerivs[inIdx] ?? 0) + evalRes.dQdH;
      }
      if (outIdx < nJunctions) {
        netFlows[outIdx] = (netFlows[outIdx] ?? 0) + evalRes.flow;
        flowDerivs[outIdx] = (flowDerivs[outIdx] ?? 0) + evalRes.dQdH;
      }
    }

    // Update junction heads using Newton/Picard step
    const surfArea = 1.13; // Standard 1.2m diameter manhole surface area
    for (let j = 0; j < nJunctions; j++) {
      const netQ = netFlows[j]!;
      const dQdH = flowDerivs[j]! > 0 ? flowDerivs[j]! : 1e-3;
      const absNetQ = Math.abs(netQ);
      if (absNetQ > maxNetError) {
        maxNetError = absNetQ;
      }

      const rawDh = (netQ / (dQdH + surfArea / dt)) * omega;
      const dH = nWeirs > 0 ? Math.max(-1.0, Math.min(1.0, rawDh)) : rawDh;
      const elev = elevations[j]!;
      const newHead = Math.max(elev, heads[j]! + dH);
      heads[j] = newHead;
      depths[j] = Math.max(initDepths[j]! ? initDepths[j]! * 0.5 : 0.0, newHead - elev);
    }

    if (maxNetError < 1e-4) {
      break;
    }
  }

  // Update node results from final contiguous vectors
  for (let j = 0; j < nJunctions; j++) {
    const id = junctionIds[j]!;
    const node = nodeResults.get(id)!;
    node.head = heads[j]!;
    node.depth = depths[j]!;
  }

  // Compute final conduit hydraulics and check flooding
  for (let c = 0; c < nConduits; c++) {
    const id = conduitIds[c]!;
    const inIdx = cInletNode[c]!;
    const outIdx = cOutletNode[c]!;
    const L = cLength[c]!;
    const D = cDiam[c]!;
    const n = cRoughness[c]!;

    const inNode = nodeResults.get(deck.conduits.get(id)!.inletNode)!;

    const deltaH = heads[inIdx]! - heads[outIdx]!;
    const absDeltaH = Math.max(Math.abs(deltaH), 1e-6);
    const slope = absDeltaH / L;

    const inDepth = Math.max(0.05 * D, depths[inIdx]!);
    const { area, hydRadius, isSurcharged } = computePreissmannSection(D, inDepth);
    const flow = Math.max(
      0.0,
      (kManning / n) * area * Math.pow(Math.max(1e-4, hydRadius), 2.0 / 3.0) * Math.sqrt(slope),
    );

    const aFull = (Math.PI * D * D) / 4.0;
    const rFull = D / 4.0;
    const qFull = (kManning / n) * aFull * Math.pow(rFull, 2.0 / 3.0) * Math.sqrt(slope);

    const velocity = area > 0 ? flow / area : 0.0;
    const capFrac = qFull > 0 ? flow / qFull : 0.0;

    const status = isSurcharged || capFrac >= 1.0 ? "SURCHARGED" : flow < 1e-4 ? "DRY" : "NORMAL";

    conduitResults.set(id, {
      conduitId: id,
      flowRate: flow,
      velocity,
      depth: Math.min(D, inDepth),
      capacityFraction: capFrac,
      status,
    });

    inNode.inflow += flow;
    totalInflow += flow;
    if (outIdx >= nJunctions) {
      totalOutflow += flow;
    }
  }

  const { weirResults, addedInflow, addedOutflow } = summarizeWeirResults(
    deck,
    weirList,
    wInletNode,
    wOutletNode,
    heads,
    elevations,
    nJunctions,
    linkOffsets,
    nodeResults,
  );
  totalInflow += addedInflow;
  totalOutflow += addedOutflow;

  // Check surcharge and flooding
  for (const [id, j] of deck.junctions) {
    const res = nodeResults.get(id);
    if (res && res.depth > j.maxDepth) {
      res.overflow = res.depth - j.maxDepth;
      isFlooding = true;
    }
  }

  return {
    conduits: conduitResults,
    weirs: weirResults,
    nodes: nodeResults,
    totalInflow,
    totalOutflow,
    isFlooding,
    subcatchmentRunoff,
  };
}
