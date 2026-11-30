// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Closed-Loop Verilog <-> GDSII Bridge & Post-Layout Transient Simulation for `@modelscript/gdsii`.
 *
 * Bridges digital switching activity (`alpha`, `f_sw`) into distributed RC dynamic power,
 * PDN IR-drop analysis, voltage-droop-derated Elmore delay back-annotation (SDF-lite),
 * and self-contained Level-1 Shichman-Hodges CMOS inverter transient waveform simulation.
 */

import {
  solveGdsiiIrDrop,
  type GdsiiIrDropCurrentSink,
  type GdsiiIrDropOptions,
  type GdsiiIrDropResult,
} from "../render/ir-drop.js";
import type { GdsiiLibrary } from "../types.js";
import {
  extractGdsiiDistributedRC,
  gdsiiToSpiceNetlist,
  type GdsiiDistributedRCResult,
  type GdsiiExtractedNet,
  type GdsiiExtractionOptions,
} from "./extraction.js";

export interface GdsiiNetActivity {
  /** Switching probability per cycle (`alpha` in `[0, 1]`). */
  toggleRate: number;
  /** Optional explicit switching frequency in Hz (overrides `defaultFreqHz`). */
  switchingFreqHz?: number | undefined;
}

export interface GdsiiClosedLoopOptions extends GdsiiExtractionOptions {
  /** Default switching frequency in Hz when not specified per net (default: `1e9` = 1 GHz). */
  defaultFreqHz?: number | undefined;
  /** Reference threshold voltage Vth in Volts for droop-derated delay scaling (default: `nmosVthVolts` or `0.45`). */
  vthVolts?: number | undefined;
  /** Optional PDN IR-drop solver options (`currentSinks` and `vddVolts` are populated automatically). */
  irDropOptions?: GdsiiIrDropOptions | undefined;
}

export interface GdsiiClosedLoopResult {
  topStructure: string;
  vddVolts: number;
  vthVolts: number;
  defaultFreqHz: number;
  distributedRc: GdsiiDistributedRCResult;
  totalDynamicPowerW: number;
  totalCurrentA: number;
  perNetPowerW: Record<string, number>;
  perNetCurrentA: Record<string, number>;
  perNetVoltageVolts: Record<string, number>;
  nominalDelaysPs: Record<string, number>;
  backAnnotatedDelaysPs: Record<string, number>;
  irDrop: GdsiiIrDropResult;
}

export interface GdsiiTransientOptions extends GdsiiExtractionOptions {
  /** Override total output load capacitance in Farads (defaults to extracted output net capacitance). */
  loadCapF?: number | undefined;
  /** Additional external load capacitance in Farads added on top of extracted/base load capacitance. */
  extraLoadCapF?: number | undefined;
  /** Override output interconnect resistance in Ohms (defaults to extracted output net resistance). */
  rOutOhm?: number | undefined;
  /** Total simulation stop time in seconds (defaults to an adaptive multiple of inverter RC time constant). */
  tStopSec?: number | undefined;
  /** Input rising edge duration in seconds (default: `10e-12`). */
  tRiseSec?: number | undefined;
  /** Input falling edge duration in seconds (default: `tRiseSec`). */
  tFallSec?: number | undefined;
  /** Number of output waveform samples (default: `200`). */
  numSteps?: number | undefined;
  /** Internal Backward-Euler sub-steps per recorded sample (default: `10`). */
  subSteps?: number | undefined;
}

export interface GdsiiTransientResult {
  topStructure: string;
  vddVolts: number;
  outputNetName: string;
  timesSec: number[];
  vIn: number[];
  vOut: number[];
  cLoadF: number;
  rOutOhm: number;
  propagationDelayHLPs: number;
  propagationDelayLHPs: number;
  spiceNetlist: string;
  mosfetCount: number;
}

interface SimpleBBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function mergeSimpleBBox(acc: SimpleBBox | null, next: SimpleBBox | null): SimpleBBox | null {
  if (!next) return acc;
  if (!acc) return { ...next };
  const minX = Math.min(acc.minX, next.minX);
  const minY = Math.min(acc.minY, next.minY);
  const maxX = Math.max(acc.maxX, next.maxX);
  const maxY = Math.max(acc.maxY, next.maxY);
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

function lookupNetActivity(
  netName: string,
  netActivity: Record<string, GdsiiNetActivity>,
  lowerMap: ReadonlyMap<string, GdsiiNetActivity>,
): GdsiiNetActivity | undefined {
  const exact = netActivity[netName];
  if (exact !== undefined) return exact;
  return lowerMap.get(netName.toLowerCase());
}

function computeNetCentroid(net: GdsiiExtractedNet): { x: number; y: number } | null {
  if (net.polygons.length > 0) {
    let areaSum = 0;
    let cxSum = 0;
    let cySum = 0;
    for (const poly of net.polygons) {
      const a = Math.max(poly.areaUm2, 0);
      if (a <= 0) continue;
      const cx = 0.5 * (poly.bboxUm.minX + poly.bboxUm.maxX);
      const cy = 0.5 * (poly.bboxUm.minY + poly.bboxUm.maxY);
      areaSum += a;
      cxSum += a * cx;
      cySum += a * cy;
    }
    if (areaSum > 0) {
      return { x: cxSum / areaSum, y: cySum / areaSum };
    }
  }
  if (!net.bboxUm) return null;
  return {
    x: 0.5 * (net.bboxUm.minX + net.bboxUm.maxX),
    y: 0.5 * (net.bboxUm.minY + net.bboxUm.maxY),
  };
}

function computeReferencePdnBBox(
  distributedRc: GdsiiDistributedRCResult,
  explicitLayers: readonly number[] | undefined,
): SimpleBBox | null {
  const presentLayers = new Set<number>();
  for (const net of distributedRc.nets) {
    for (const poly of net.polygons) {
      if (poly.areaUm2 > 0) presentLayers.add(poly.layer);
    }
  }

  let targetLayers: number[];
  if (explicitLayers && explicitLayers.length > 0) {
    const filtered = explicitLayers.filter((l) => presentLayers.has(l));
    targetLayers = filtered.length > 0 ? filtered : [...presentLayers];
  } else {
    const defaultMetals = [5, 7].filter((l) => presentLayers.has(l));
    targetLayers = defaultMetals.length > 0 ? defaultMetals : [...presentLayers];
  }

  const layerSet = new Set<number>(targetLayers);
  let bbox: SimpleBBox | null = null;
  for (const net of distributedRc.nets) {
    for (const poly of net.polygons) {
      if (poly.areaUm2 > 0 && layerSet.has(poly.layer)) {
        bbox = mergeSimpleBBox(bbox, poly.bboxUm);
      }
    }
  }
  if (bbox) return bbox;

  for (const net of distributedRc.nets) {
    bbox = mergeSimpleBBox(bbox, net.bboxUm);
  }
  return bbox;
}

function findNearestGridCell(
  targetCol: number,
  targetRow: number,
  cols: number,
  rows: number,
  mask: Uint8Array,
  excludeMask?: Uint8Array,
): number {
  let bestIdx = -1;
  let bestDist2 = Infinity;
  for (let r = 0; r < rows; r++) {
    const dr = r - targetRow;
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      const idx = rowOff + c;
      if (mask[idx] !== 1) continue;
      if (excludeMask && excludeMask[idx] === 1) continue;
      const dc = c - targetCol;
      const dist2 = dc * dc + dr * dr;
      if (dist2 < bestDist2) {
        bestDist2 = dist2;
        bestIdx = idx;
      }
    }
  }
  return bestIdx;
}

function sampleLocalVoltage(
  centroid: { x: number; y: number } | null,
  netCurrentA: number,
  irDrop: GdsiiIrDropResult,
  hasNonPadConnected: boolean,
): number {
  if (!centroid || !irDrop.bboxUm || irDrop.occupiedCellCount === 0) {
    return irDrop.vddVolts;
  }
  const xNorm = clamp((centroid.x - irDrop.bboxUm.minX) / Math.max(irDrop.bboxUm.width, 1e-9), 0, 1);
  const yNorm = clamp((centroid.y - irDrop.bboxUm.minY) / Math.max(irDrop.bboxUm.height, 1e-9), 0, 1);
  const tc = xNorm * (irDrop.cols - 1);
  const tr = yNorm * (irDrop.rows - 1);
  const cExact = clamp(Math.round(tc), 0, irDrop.cols - 1);
  const rExact = clamp(Math.round(tr), 0, irDrop.rows - 1);
  const exactIdx = rExact * irDrop.cols + cExact;

  if (
    irDrop.connectedMask[exactIdx] === 1 &&
    (netCurrentA <= 0 || irDrop.padMask[exactIdx] === 0 || !hasNonPadConnected)
  ) {
    return irDrop.voltageGrid[exactIdx] ?? irDrop.vddVolts;
  }

  const nearestIdx =
    netCurrentA > 0 && hasNonPadConnected
      ? findNearestGridCell(tc, tr, irDrop.cols, irDrop.rows, irDrop.connectedMask, irDrop.padMask)
      : findNearestGridCell(tc, tr, irDrop.cols, irDrop.rows, irDrop.connectedMask);

  if (nearestIdx >= 0) {
    return irDrop.voltageGrid[nearestIdx] ?? irDrop.vddVolts;
  }

  const fallbackIdx = findNearestGridCell(tc, tr, irDrop.cols, irDrop.rows, irDrop.connectedMask);
  return fallbackIdx >= 0 ? (irDrop.voltageGrid[fallbackIdx] ?? irDrop.vddVolts) : irDrop.vddVolts;
}

/**
 * Runs closed-loop post-layout power, PDN IR-drop, and droop-derated Elmore delay analysis
 * from per-net switching activity on a `GdsiiLibrary`.
 */
export function runGdsiiClosedLoopAnalysis(
  library: GdsiiLibrary,
  netActivity: Record<string, GdsiiNetActivity>,
  options?: GdsiiClosedLoopOptions,
): GdsiiClosedLoopResult {
  const vddVolts = Math.max(options?.vddVolts ?? 1.8, 0.1);
  const vthVolts = Math.max(0, options?.vthVolts ?? Math.abs(options?.nmosVthVolts ?? 0.45));
  const defaultFreqHz = Math.max(0, options?.defaultFreqHz ?? 1e9);

  const distributedRc = extractGdsiiDistributedRC(library, options);

  const lowerActivityMap = new Map<string, GdsiiNetActivity>();
  for (const [key, value] of Object.entries(netActivity)) {
    const lowerKey = key.toLowerCase();
    if (!lowerActivityMap.has(lowerKey)) {
      lowerActivityMap.set(lowerKey, value);
    }
  }

  const perNetPowerW: Record<string, number> = {};
  const perNetCurrentA: Record<string, number> = {};
  const netCentroids = new Map<string, { x: number; y: number } | null>();
  const refBBox = computeReferencePdnBBox(distributedRc, options?.irDropOptions?.layers);

  const currentSinks: GdsiiIrDropCurrentSink[] = [];
  let totalDynamicPowerW = 0;
  let totalCurrentA = 0;

  for (const net of distributedRc.nets) {
    const act = lookupNetActivity(net.name, netActivity, lowerActivityMap);
    const alpha = Math.max(0, act?.toggleRate ?? 0);
    const freqHz = Math.max(0, act?.switchingFreqHz ?? defaultFreqHz);
    const capF = Math.max(0, net.groundCapacitanceF);

    const powerW = alpha * capF * vddVolts * vddVolts * freqHz;
    const currentA = powerW / vddVolts;

    perNetPowerW[net.name] = powerW;
    perNetCurrentA[net.name] = currentA;
    totalDynamicPowerW += powerW;
    totalCurrentA += currentA;

    const centroid = computeNetCentroid(net);
    netCentroids.set(net.name, centroid);

    if (currentA > 0 && centroid && refBBox) {
      const xNorm = clamp((centroid.x - refBBox.minX) / Math.max(refBBox.width, 1e-9), 0, 1);
      const yNorm = clamp((centroid.y - refBBox.minY) / Math.max(refBBox.height, 1e-9), 0, 1);
      currentSinks.push({ xNorm, yNorm, currentA });
    }
  }

  const irDropOptions: GdsiiIrDropOptions = {
    ...options?.irDropOptions,
    currentSinks,
    vddVolts,
  };
  if (irDropOptions.topStructure === undefined && options?.topStructure !== undefined) {
    irDropOptions.topStructure = options.topStructure;
  }
  if (irDropOptions.maxDepth === undefined && options?.maxDepth !== undefined) {
    irDropOptions.maxDepth = options.maxDepth;
  }
  if (irDropOptions.layerStack === undefined && options?.layerStack !== undefined) {
    irDropOptions.layerStack = options.layerStack;
  }

  const irDrop = solveGdsiiIrDrop(library, irDropOptions);

  let hasNonPadConnected = false;
  for (let i = 0; i < irDrop.connectedMask.length; i++) {
    if (irDrop.connectedMask[i] === 1 && irDrop.padMask[i] === 0) {
      hasNonPadConnected = true;
      break;
    }
  }

  const perNetVoltageVolts: Record<string, number> = {};
  const nominalDelaysPs: Record<string, number> = {};
  const backAnnotatedDelaysPs: Record<string, number> = {};
  const vHeadroomNom = Math.max(vddVolts - vthVolts, 0.1);

  for (const net of distributedRc.nets) {
    const centroid = netCentroids.get(net.name) ?? null;
    const currentA = perNetCurrentA[net.name] ?? 0;
    const vLocal = sampleLocalVoltage(centroid, currentA, irDrop, hasNonPadConnected);
    const vHeadroomLocal = Math.max(vLocal - vthVolts, 0.1);

    const nomPs = net.elmoreDelaySec * 1e12;
    const effPs = nomPs * (vHeadroomNom / vHeadroomLocal);

    perNetVoltageVolts[net.name] = vLocal;
    nominalDelaysPs[net.name] = nomPs;
    backAnnotatedDelaysPs[net.name] = effPs;
  }

  return {
    topStructure: distributedRc.topStructure,
    vddVolts,
    vthVolts,
    defaultFreqHz,
    distributedRc,
    totalDynamicPowerW,
    totalCurrentA,
    perNetPowerW,
    perNetCurrentA,
    perNetVoltageVolts,
    nominalDelaysPs,
    backAnnotatedDelaysPs,
    irDrop,
  };
}

function evalShichmanHodgesCurrentAndDeriv(
  vgs: number,
  vds: number,
  vth: number,
  beta: number,
  lambda: number,
): { id: number; gds: number } {
  if (vgs <= vth || beta <= 0) {
    return { id: 0, gds: 0 };
  }
  const vov = vgs - vth;
  if (vds >= 0) {
    const mod = 1 + lambda * vds;
    if (vds < vov) {
      const core = vov * vds - 0.5 * vds * vds;
      const dCore = vov - vds;
      return {
        id: beta * core * mod,
        gds: beta * (dCore * mod + core * lambda),
      };
    }
    const core = 0.5 * vov * vov;
    return {
      id: beta * core * mod,
      gds: beta * core * lambda,
    };
  }
  // Symmetric reverse conduction if drain drops below source
  const vdsRev = -vds;
  const mod = 1 + lambda * vdsRev;
  if (vdsRev < vov) {
    const core = vov * vdsRev - 0.5 * vdsRev * vdsRev;
    const dCore = vov - vdsRev;
    return {
      id: -beta * core * mod,
      gds: beta * (dCore * mod + core * lambda),
    };
  }
  const core = 0.5 * vov * vov;
  return {
    id: -beta * core * mod,
    gds: beta * core * lambda,
  };
}

function evalInputPulse(
  tSec: number,
  vdd: number,
  tRiseStart: number,
  tRise: number,
  tFallStart: number,
  tFall: number,
): number {
  if (tSec <= tRiseStart) return 0;
  if (tSec < tRiseStart + tRise) {
    return vdd * ((tSec - tRiseStart) / Math.max(tRise, 1e-18));
  }
  if (tSec <= tFallStart) return vdd;
  if (tSec < tFallStart + tFall) {
    return vdd * (1 - (tSec - tFallStart) / Math.max(tFall, 1e-18));
  }
  return 0;
}

function solveBackwardEulerStep(
  vIn: number,
  vDPrev: number,
  vOutPrev: number,
  dt: number,
  cDrain: number,
  cWire: number,
  rOut: number,
  vdd: number,
  nmosVth: number,
  pmosVth: number,
  betaN: number,
  betaP: number,
  lambda: number,
): { vD: number; vOut: number } {
  const gD = cDrain / dt;
  const gW = cWire / dt;
  const gR = 1 / Math.max(rOut, 1e-3);
  const gEff = (gR * gW) / (gR + gW);

  let lo = 0;
  let hi = vdd;
  let vD = clamp(vDPrev, 0, vdd);

  const evalResidual = (v: number): { f: number; df: number } => {
    const nmos = evalShichmanHodgesCurrentAndDeriv(vIn, v, nmosVth, betaN, lambda);
    const pmos = evalShichmanHodgesCurrentAndDeriv(vdd - vIn, vdd - v, pmosVth, betaP, lambda);
    const f = gD * (v - vDPrev) + gEff * (v - vOutPrev) + nmos.id - pmos.id;
    const df = gD + gEff + nmos.gds + pmos.gds;
    return { f, df };
  };

  for (let iter = 0; iter < 16; iter++) {
    const { f, df } = evalResidual(vD);
    if (Math.abs(f) < 1e-14) break;
    if (f < 0) lo = Math.max(lo, vD);
    else hi = Math.min(hi, vD);

    let vNext = df > 1e-18 ? vD - f / df : 0.5 * (lo + hi);
    if (vNext <= lo || vNext >= hi || !Number.isFinite(vNext)) {
      vNext = 0.5 * (lo + hi);
    }
    if (Math.abs(vNext - vD) < 1e-12) {
      vD = vNext;
      break;
    }
    vD = vNext;
  }

  const vOut = (gW * vOutPrev + gR * vD) / (gW + gR);
  return { vD, vOut };
}

function isSupplyNet(name: string): boolean {
  const u = name.toUpperCase();
  return u === "VDD" || u === "VSS" || u === "GND" || u === "0" || u === "FLOATING";
}

/**
 * Runs a self-contained Backward-Euler transient simulation of the extracted CMOS inverter stage
 * using Level-1 Shichman-Hodges MOSFET currents and extracted interconnect RC load over a
 * `0V -> Vdd -> 0V` input waveform.
 */
export function simulateGdsiiInverterTransient(
  library: GdsiiLibrary,
  options?: GdsiiTransientOptions,
): GdsiiTransientResult {
  const vddVolts = Math.max(options?.vddVolts ?? 1.8, 0.2);
  const nmosVth = Math.abs(options?.nmosVthVolts ?? 0.45);
  const pmosVth = Math.abs(options?.pmosVthVolts ?? -0.45);
  const nmosKp = options?.nmosKp ?? 200e-6;
  const pmosKp = options?.pmosKp ?? 80e-6;
  const lambda = options?.lambda ?? 0.05;

  const rc = extractGdsiiDistributedRC(library, options);
  const spiceNetlist = gdsiiToSpiceNetlist(library, options);

  const pmosDevices = rc.mosfets.filter((m) => m.type === "PMOS");
  const nmosDevices = rc.mosfets.filter((m) => m.type === "NMOS");

  // Resolve primary output net shared by PMOS/NMOS drains, or fallback to OUT
  const pmosDrains = new Set(pmosDevices.map((m) => m.drainNet).filter((n) => !isSupplyNet(n)));
  let outputNetName: string | undefined;
  for (const m of nmosDevices) {
    if (!isSupplyNet(m.drainNet) && pmosDrains.has(m.drainNet)) {
      outputNetName = m.drainNet;
      break;
    }
  }
  if (!outputNetName) {
    outputNetName = rc.nets.find((n) => n.name.toUpperCase() === "OUT")?.name;
  }
  if (!outputNetName) {
    outputNetName =
      nmosDevices.find((m) => !isSupplyNet(m.drainNet))?.drainNet ??
      pmosDevices.find((m) => !isSupplyNet(m.drainNet))?.drainNet ??
      "OUT";
  }

  const outNet = rc.nets.find((n) => n.name === outputNetName);
  let outCouplingCapF = 0;
  for (const cc of rc.couplingCaps) {
    if (cc.netA === outputNetName || cc.netB === outputNetName) {
      outCouplingCapF += cc.capacitanceF;
    }
  }

  const extractedCapF = outNet ? outNet.groundCapacitanceF + outCouplingCapF : 0;
  const baseLoadCapF = options?.loadCapF ?? (extractedCapF > 0 ? extractedCapF : 5e-15);
  const cLoadF = Math.max(baseLoadCapF + Math.max(0, options?.extraLoadCapF ?? 0), 1e-18);
  const rOutOhm = Math.max(
    options?.rOutOhm ?? (outNet && outNet.totalResistanceOhm > 0 ? outNet.totalResistanceOhm : 50),
    1e-3,
  );

  let betaP = 0;
  for (const m of pmosDevices) {
    betaP += pmosKp * (m.widthUm / Math.max(m.lengthUm, 1e-4));
  }
  if (betaP <= 0) {
    betaP = pmosKp * (1.2 / 0.2);
  }

  let betaN = 0;
  for (const m of nmosDevices) {
    betaN += nmosKp * (m.widthUm / Math.max(m.lengthUm, 1e-4));
  }
  if (betaN <= 0) {
    betaN = nmosKp * (0.6 / 0.2);
  }

  const vovEff = Math.max(vddVolts - Math.max(nmosVth, pmosVth), 0.2);
  const rDriveEst = 1 / Math.max(Math.min(betaN, betaP) * vovEff, 1e-6);
  const tauEstSec = (rDriveEst + rOutOhm) * cLoadF;

  const halfPeriodSec = Math.max(200e-12, 25 * tauEstSec);
  const tStopSec = Math.max(options?.tStopSec ?? 2 * halfPeriodSec, 10e-12);
  const tRiseSec = Math.max(options?.tRiseSec ?? Math.min(10e-12, 0.05 * tStopSec), 1e-15);
  const tFallSec = Math.max(options?.tFallSec ?? tRiseSec, 1e-15);
  const tRiseStartSec = 0.05 * tStopSec;
  const tFallStartSec = 0.55 * tStopSec;

  const numSteps = Math.max(20, Math.floor(options?.numSteps ?? 200));
  const subSteps = Math.max(1, Math.floor(options?.subSteps ?? 10));
  const dtSample = tStopSec / numSteps;
  const dtSub = dtSample / subSteps;

  const cDrain = 0.2 * cLoadF;
  const cWire = 0.8 * cLoadF;
  const vHalf = 0.5 * vddVolts;

  const timesSec: number[] = [0];
  const vIn: number[] = [0];
  const vOut: number[] = [vddVolts];

  let curT = 0;
  let curIn = 0;
  let curD = vddVolts;
  let curOut = vddVolts;

  let tInRise50: number | null = null;
  let tOutFall50: number | null = null;
  let tInFall50: number | null = null;
  let tOutRise50: number | null = null;

  for (let step = 0; step < numSteps; step++) {
    for (let sub = 0; sub < subSteps; sub++) {
      const nextT = (step * subSteps + sub + 1) * dtSub;
      const nextIn = evalInputPulse(nextT, vddVolts, tRiseStartSec, tRiseSec, tFallStartSec, tFallSec);
      const solved = solveBackwardEulerStep(
        nextIn,
        curD,
        curOut,
        dtSub,
        cDrain,
        cWire,
        rOutOhm,
        vddVolts,
        nmosVth,
        pmosVth,
        betaN,
        betaP,
        lambda,
      );

      if (tInRise50 === null && curIn < vHalf && nextIn >= vHalf) {
        const frac = (vHalf - curIn) / Math.max(nextIn - curIn, 1e-18);
        tInRise50 = curT + frac * dtSub;
      }
      if (tOutFall50 === null && curOut > vHalf && solved.vOut <= vHalf) {
        const frac = (curOut - vHalf) / Math.max(curOut - solved.vOut, 1e-18);
        tOutFall50 = curT + frac * dtSub;
      }
      if (tInFall50 === null && curIn > vHalf && nextIn <= vHalf) {
        const frac = (curIn - vHalf) / Math.max(curIn - nextIn, 1e-18);
        tInFall50 = curT + frac * dtSub;
      }
      if (tOutRise50 === null && tInFall50 !== null && curOut < vHalf && solved.vOut >= vHalf) {
        const frac = (vHalf - curOut) / Math.max(solved.vOut - curOut, 1e-18);
        tOutRise50 = curT + frac * dtSub;
      }

      curT = nextT;
      curIn = nextIn;
      curD = solved.vD;
      curOut = solved.vOut;
    }

    timesSec.push(curT);
    vIn.push(curIn);
    vOut.push(curOut);
  }

  const propagationDelayHLPs =
    tInRise50 !== null && tOutFall50 !== null ? Math.max(0, (tOutFall50 - tInRise50) * 1e12) : 0;
  const propagationDelayLHPs =
    tInFall50 !== null && tOutRise50 !== null ? Math.max(0, (tOutRise50 - tInFall50) * 1e12) : 0;

  return {
    topStructure: rc.topStructure,
    vddVolts,
    outputNetName,
    timesSec,
    vIn,
    vOut,
    cLoadF,
    rOutOhm,
    propagationDelayHLPs,
    propagationDelayLHPs,
    spiceNetlist,
    mosfetCount: rc.mosfets.length,
  };
}
