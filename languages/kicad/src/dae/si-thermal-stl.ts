// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Touchstone S-Parameter Export, Coupled Electro-Thermal
 * Co-Simulation & Post-Layout STL Waveform Robustness Verification.
 *
 * Bridges layout-aware RLGC parasitics (`extractBoardParasitics`,
 * `extractAdjacentTraceCoupling`) to:
 *  1. Passive multi-port Touchstone (`.s2p` / `.s4p`) S-parameter generation
 *     with skin-effect conductor loss, dielectric loss tangent, and even/odd
 *     modal crosstalk coupling (NEXT / FEXT).
 *  2. Self-consistent 2D electro-thermal finite-volume co-simulation coupling
 *     copper Joule heating `P = I^2 * R(T)` with `R(T) = R_20 * (1 + alpha * (T - 20))`
 *     to lateral PCB heat conduction and convective cooling.
 *  3. Quantitative Signal Temporal Logic (STL) robustness verification via
 *     `@modelscript/runtime`'s `StlMonitor` over synthesized RLGC signal and
 *     PDN step/droop waveforms.
 */

import { StlMonitor, type StlFormula, type TrajectoryTrace } from "@modelscript/runtime";
import {
  extractAdjacentTraceCoupling,
  extractBoardParasitics,
  isGroundNet,
  stripKiCadNetDecorators,
  type BoardParasiticsReport,
  type NetParasiticSummary,
  type TraceCouplingEntry,
} from "../parasitics.js";
import type { KiCadBoard } from "../types.js";
import { parseEngineeringValue } from "./dae-lower.js";

const COPPER_RESISTIVITY_OHM_M = 1.68e-8;
const MU0_H_PER_M = 4 * Math.PI * 1e-7;
const COPPER_TEMP_COEFF_PER_K = 0.00393;

// ---------------------------------------------------------------------------
// 1. Touchstone .s2p / .s4p S-Parameter Export
// ---------------------------------------------------------------------------

export interface KiCadTouchstoneOptions {
  netA?: string;
  netB?: string;
  zRefOhm?: number;
  fStartHz?: number;
  fStopHz?: number;
  points?: number;
}

export interface KiCadTouchstoneResult {
  format: "s2p" | "s4p";
  netA: string;
  netB?: string;
  zRefOhm: number;
  frequenciesHz: number[];
  content: string;
  s21DbMin: number;
  s11DbMax: number;
  nextDbMax?: number;
  fextDbMax?: number;
}

type Complex = [re: number, im: number];

function cAdd(a: Complex, b: Complex): Complex {
  return [a[0] + b[0], a[1] + b[1]];
}

function cSub(a: Complex, b: Complex): Complex {
  return [a[0] - b[0], a[1] - b[1]];
}

function cMul(a: Complex, b: Complex): Complex {
  return [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
}

function cDiv(a: Complex, b: Complex): Complex {
  const denom = b[0] * b[0] + b[1] * b[1];
  if (denom === 0) return [0, 0];
  return [(a[0] * b[0] + a[1] * b[1]) / denom, (a[1] * b[0] - a[0] * b[1]) / denom];
}

function cScale(a: Complex, s: number): Complex {
  return [a[0] * s, a[1] * s];
}

function cAbs(a: Complex): number {
  return Math.hypot(a[0], a[1]);
}

function cExp(a: Complex): Complex {
  const er = Math.exp(a[0]);
  return [er * Math.cos(a[1]), er * Math.sin(a[1])];
}

function cSqrt(a: Complex): Complex {
  const [x, y] = a;
  const r = Math.hypot(x, y);
  if (r === 0) return [0, 0];
  if (x >= 0) {
    const u = Math.sqrt(0.5 * (r + x));
    const v = u > 0 ? (0.5 * y) / u : 0;
    return [u, v];
  }
  const v = (y >= 0 ? 1 : -1) * Math.sqrt(0.5 * (r - x));
  const u = v !== 0 ? (0.5 * y) / v : 0;
  return [u, v];
}

function toDb(c: Complex, floorMag = 1e-9): number {
  return 20 * Math.log10(Math.max(cAbs(c), floorMag));
}

function toDeg(c: Complex): number {
  return (Math.atan2(c[1], c[0]) * 180) / Math.PI;
}

function inferPowerRailVoltage(name: string): number | null {
  const upper = stripKiCadNetDecorators(name).toUpperCase();
  if (isGroundNet(upper)) return null;

  const vMatch = /(?:^|[^A-Z0-9])(\d+)V(\d+)(?:[^0-9]|$)/.exec(upper);
  if (vMatch && vMatch[1] !== undefined && vMatch[2] !== undefined) {
    const parsed = Number.parseFloat(`${vMatch[1]}.${vMatch[2]}`);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 60) return parsed;
  }
  const decMatch = /(?:^|[^A-Z0-9])(\d+(?:\.\d+)?)V(?:[^A-Z0-9]|$|_)/.exec(upper);
  if (decMatch && decMatch[1] !== undefined) {
    const parsed = Number.parseFloat(decMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 60) return parsed;
  }

  if (/\bVBUS\b/.test(upper)) return 5.0;
  if (/\b(VCC|VDD|VBAT|PWR|AVCC|DVCC|AVDD|DVDD|VREG|VIN)\b/.test(upper)) return 3.3;
  if (upper.startsWith("+") && upper.includes("V")) return 5.0;
  return null;
}

function resolveNetSummary(
  nets: Record<string, NetParasiticSummary>,
  requested: string,
): NetParasiticSummary | undefined {
  const direct = nets[requested];
  if (direct) return direct;
  const reqUpper = requested.trim().toUpperCase();
  const reqStripped = stripKiCadNetDecorators(reqUpper).toUpperCase();
  for (const [k, v] of Object.entries(nets)) {
    const ku = k.trim().toUpperCase();
    if (ku === reqUpper || stripKiCadNetDecorators(ku).toUpperCase() === reqStripped) {
      return v;
    }
  }
  return undefined;
}

function getNetAverageSubstrate(
  board: KiCadBoard,
  parasitics: BoardParasiticsReport,
  netName: string,
): { lossTangent: number; copperMm: number } {
  let lossSum = 0;
  let lenSum = 0;
  for (const tr of parasitics.traces) {
    if (tr.net !== netName) continue;
    const w = Math.max(tr.lengthMm, 1e-3);
    lossSum += (tr.lossTangent ?? 0.02) * w;
    lenSum += w;
  }
  let copperMm = 0.035;
  for (const layer of board.stackup) {
    if (layer.type.toLowerCase().includes("copper") && layer.thicknessMm && layer.thicknessMm > 0) {
      copperMm = layer.thicknessMm;
      break;
    }
  }
  return {
    lossTangent: lenSum > 0 ? lossSum / lenSum : 0.02,
    copperMm,
  };
}

interface DistributedLineParams {
  rDcOhm: number;
  lH: number;
  cF: number;
  lossTangent: number;
  copperMm: number;
}

/**
 * Evaluates passive, reciprocal 2-port S-parameters `(S11, S21)` of a uniform
 * distributed RLGC line via overflow-free `tanh(gamma)` / `sech(gamma)` ABCD
 * transformation (equivalent to `A = D = cosh(gamma), B = Zc*sinh(gamma), C = sinh(gamma)/Zc`).
 */
function evalDistributedTwoPortS(
  line: DistributedLineParams,
  freqHz: number,
  zRefOhm: number,
): { s11: Complex; s21: Complex } {
  const omega = 2 * Math.PI * freqHz;
  const deltaM = Math.sqrt(COPPER_RESISTIVITY_OHM_M / (Math.PI * freqHz * MU0_H_PER_M));
  const skinRatio = (line.copperMm * 1e-3) / Math.max(2 * deltaM, 1e-12);
  const rAc = line.rDcOhm * Math.sqrt(1 + skinRatio * skinRatio);
  const gS = omega * line.cF * line.lossTangent;

  const zSer: Complex = [Math.max(rAc, 1e-6), omega * line.lH];
  const yShu: Complex = [Math.max(gS, 1e-12), omega * line.cF];

  const gamma = cSqrt(cMul(zSer, yShu));
  const zc = cSqrt(cDiv(zSer, yShu));

  const expNeg1 = cExp([-gamma[0], -gamma[1]]);
  const expNeg2 = cMul(expNeg1, expNeg1);
  const onePlus = cAdd([1, 0], expNeg2);
  const oneMinus = cSub([1, 0], expNeg2);
  const tanhG = cDiv(oneMinus, onePlus);
  const sechG = cDiv(cScale(expNeg1, 2), onePlus);

  const zcNorm = cScale(zc, 1 / zRefOhm);
  const zcInv = cDiv([zRefOhm, 0], zc);
  const sumZ = cAdd(zcNorm, zcInv);
  const diffZ = cSub(zcNorm, zcInv);

  const denom = cAdd([2, 0], cMul(sumZ, tanhG));
  const s11 = cDiv(cMul(diffZ, tanhG), denom);
  const s21 = cDiv(cScale(sechG, 2), denom);
  return { s11, s21 };
}

function pickPrimarySignalSummary(parasitics: BoardParasiticsReport): NetParasiticSummary {
  const candidates: NetParasiticSummary[] = [];
  for (const [netName, sum] of Object.entries(parasitics.nets)) {
    if (netName === "__UNASSIGNED__" || !netName.trim()) continue;
    if (isGroundNet(netName) || sum.totalLengthMm <= 0) continue;
    candidates.push(sum);
  }
  const signalOnly = candidates.filter((c) => inferPowerRailVoltage(c.net) === null);
  const pool = signalOnly.length > 0 ? signalOnly : candidates;
  if (pool.length > 0) {
    return pool[0] as NetParasiticSummary;
  }
  return {
    net: "NET_A",
    totalLengthMm: 50,
    totalResistanceOhm: 0.1,
    totalInductanceNH: 35,
    totalCapacitancePF: 4,
    minImpedanceOhm: 50,
    maxImpedanceOhm: 50,
    minMaxCurrentA: 0.75,
    segmentCount: 1,
  };
}

function pickStrongestCoupling(
  couplings: readonly TraceCouplingEntry[],
  netA: string,
  explicitNetB?: string,
): { partnerNet: string; entry: TraceCouplingEntry | undefined } | undefined {
  let bestEntry: TraceCouplingEntry | undefined;
  let bestPartner: string | undefined;

  for (const c of couplings) {
    let partner: string | undefined;
    if (c.netA === netA) partner = c.netB;
    else if (c.netB === netA) partner = c.netA;
    if (!partner || isGroundNet(partner)) continue;
    if (explicitNetB !== undefined && partner !== explicitNetB) continue;

    if (
      !bestEntry ||
      c.couplingCoeff > bestEntry.couplingCoeff ||
      (c.couplingCoeff === bestEntry.couplingCoeff && c.mutualInductanceNH > bestEntry.mutualInductanceNH)
    ) {
      bestEntry = c;
      bestPartner = partner;
    }
  }

  if (explicitNetB !== undefined && explicitNetB !== netA) {
    return { partnerNet: explicitNetB, entry: bestEntry };
  }
  if (bestPartner !== undefined) {
    return { partnerNet: bestPartner, entry: bestEntry };
  }
  return undefined;
}

function fmtTouchstonePair(c: Complex, floorMag = 1e-9): string {
  return `${toDb(c, floorMag).toFixed(4)} ${toDeg(c).toFixed(2)}`;
}

/**
 * Exports a Touchstone `.s2p` (single net) or `.s4p` (coupled aggressor/victim pair)
 * frequency-domain S-parameter file from a routed `KiCadBoard`.
 */
export function exportBoardTouchstone(board: KiCadBoard, options?: KiCadTouchstoneOptions): KiCadTouchstoneResult {
  const parasitics = extractBoardParasitics(board);
  const zRefOhm = Math.max(1e-3, options?.zRefOhm ?? 50);
  const fStartHz = Math.max(1, options?.fStartHz ?? 1e6);
  const fStopHz = Math.max(fStartHz * 1.01, options?.fStopHz ?? 5e9);
  const points = Math.max(2, Math.min(2000, Math.floor(options?.points ?? 25)));

  const logStart = Math.log10(fStartHz);
  const logStop = Math.log10(fStopHz);
  const frequenciesHz: number[] = new Array<number>(points);
  for (let i = 0; i < points; i++) {
    frequenciesHz[i] = 10 ** (logStart + ((logStop - logStart) * i) / (points - 1));
  }

  const sumA =
    options?.netA !== undefined
      ? (resolveNetSummary(parasitics.nets, options.netA) ?? pickPrimarySignalSummary(parasitics))
      : pickPrimarySignalSummary(parasitics);
  const netA = sumA.net;

  const couplings = extractAdjacentTraceCoupling(board);
  const explicitBSummary = options?.netB !== undefined ? resolveNetSummary(parasitics.nets, options.netB) : undefined;
  const resolvedExplicitB = explicitBSummary?.net ?? options?.netB;
  const partnerInfo = pickStrongestCoupling(couplings, netA, resolvedExplicitB);

  const subA = getNetAverageSubstrate(board, parasitics, netA);
  const lineA: DistributedLineParams = {
    rDcOhm: Math.max(sumA.totalResistanceOhm, 1e-4),
    lH: Math.max(sumA.totalInductanceNH * 1e-9, 1e-11),
    cF: Math.max(sumA.totalCapacitancePF * 1e-12, 1e-13),
    lossTangent: subA.lossTangent,
    copperMm: subA.copperMm,
  };

  let s21DbMin = Infinity;
  let s11DbMax = -Infinity;

  if (!partnerInfo) {
    const lines: string[] = [
      `! Touchstone 2-port S-parameter file exported by @modelscript/kicad`,
      `! Net A: ${netA} (L=${sumA.totalInductanceNH.toFixed(2)} nH, C=${sumA.totalCapacitancePF.toFixed(2)} pF, R_dc=${sumA.totalResistanceOhm.toFixed(4)} Ohm)`,
      `# HZ S DB R ${zRefOhm}`,
    ];

    for (const f of frequenciesHz) {
      const { s11, s21 } = evalDistributedTwoPortS(lineA, f, zRefOhm);
      const s21Db = toDb(s21);
      const s11Db = toDb(s11);
      if (s21Db < s21DbMin) s21DbMin = s21Db;
      if (s11Db > s11DbMax) s11DbMax = s11Db;

      lines.push(
        `${f.toExponential(6)} ${fmtTouchstonePair(s11)} ${fmtTouchstonePair(s21)} ${fmtTouchstonePair(s21)} ${fmtTouchstonePair(s11)}`,
      );
    }

    return {
      format: "s2p",
      netA,
      zRefOhm,
      frequenciesHz,
      content: lines.join("\n"),
      s21DbMin,
      s11DbMax,
    };
  }

  const netB = partnerInfo.partnerNet;
  const sumB = resolveNetSummary(parasitics.nets, netB) ?? sumA;
  const subB = getNetAverageSubstrate(board, parasitics, netB);
  const lineB: DistributedLineParams = {
    rDcOhm: Math.max(sumB.totalResistanceOhm, 1e-4),
    lH: Math.max(sumB.totalInductanceNH * 1e-9, 1e-11),
    cF: Math.max(sumB.totalCapacitancePF * 1e-12, 1e-13),
    lossTangent: subB.lossTangent,
    copperMm: subB.copperMm,
  };

  const coupling = partnerInfo.entry;
  const lCoupledBase = Math.sqrt(lineA.lH * lineB.lH);
  const cCoupledBase = Math.sqrt(lineA.cF * lineB.cF);
  const mH = coupling ? coupling.mutualInductanceNH * 1e-9 : 0;
  const cmF = coupling ? coupling.mutualCapacitancePF * 1e-12 : 0;
  const kL = Math.min(0.9499, Math.max(0, mH / Math.max(lCoupledBase, 1e-15)));
  const kC = Math.min(0.9499, Math.max(0, cmF / Math.max(cCoupledBase, 1e-16)));

  const overlapFrac = coupling
    ? Math.min(
        1,
        Math.max(0.05, coupling.parallelLengthMm / Math.max(0.5 * (sumA.totalLengthMm + sumB.totalLengthMm), 1e-3)),
      )
    : 0;
  const lOverlap = lCoupledBase * overlapFrac;
  const cOverlap = cCoupledBase * overlapFrac;
  const rOverlap = 0.5 * (lineA.rDcOhm + lineB.rDcOhm) * overlapFrac;
  const tanAvg = 0.5 * (lineA.lossTangent + lineB.lossTangent);
  const cuAvg = 0.5 * (lineA.copperMm + lineB.copperMm);

  const evenLine: DistributedLineParams = {
    rDcOhm: Math.max(rOverlap, 1e-4),
    lH: Math.max(lOverlap * (1 + kL), 1e-12),
    cF: Math.max(cOverlap * (1 - kC), 1e-14),
    lossTangent: tanAvg,
    copperMm: cuAvg,
  };
  const oddLine: DistributedLineParams = {
    rDcOhm: Math.max(rOverlap, 1e-4),
    lH: Math.max(lOverlap * (1 - kL), 1e-12),
    cF: Math.max(cOverlap * (1 + kC), 1e-14),
    lossTangent: tanAvg,
    copperMm: cuAvg,
  };

  let nextDbMax = -Infinity;
  let fextDbMax = -Infinity;

  const lines: string[] = [
    `! Touchstone 4-port S-parameter file exported by @modelscript/kicad`,
    `! Ports 1-2: ${netA} | Ports 3-4: ${netB} | kL=${kL.toFixed(4)}, kC=${kC.toFixed(4)}`,
    `# HZ S DB R ${zRefOhm}`,
  ];

  for (const f of frequenciesHz) {
    const sA = evalDistributedTwoPortS(lineA, f, zRefOhm);
    const sB = evalDistributedTwoPortS(lineB, f, zRefOhm);

    let nextS: Complex = [0, 0];
    let fextS: Complex = [0, 0];
    if (overlapFrac > 0 && (kL > 0 || kC > 0)) {
      const sEven = evalDistributedTwoPortS(evenLine, f, zRefOhm);
      const sOdd = evalDistributedTwoPortS(oddLine, f, zRefOhm);
      nextS = cScale(cSub(sEven.s11, sOdd.s11), 0.5);
      fextS = cScale(cSub(sEven.s21, sOdd.s21), 0.5);
    }

    // Enforce column-wise passivity across ports when crosstalk power is extracted
    const xtalkEnergy = cAbs(nextS) ** 2 + cAbs(fextS) ** 2;
    const availEnergy = Math.max(0, 1 - xtalkEnergy);

    const energyA = cAbs(sA.s11) ** 2 + cAbs(sA.s21) ** 2;
    const scaleA = energyA > availEnergy && energyA > 0 ? Math.sqrt(availEnergy / energyA) : 1;
    const s11 = cScale(sA.s11, scaleA);
    const s21 = cScale(sA.s21, scaleA);

    const energyB = cAbs(sB.s11) ** 2 + cAbs(sB.s21) ** 2;
    const scaleB = energyB > availEnergy && energyB > 0 ? Math.sqrt(availEnergy / energyB) : 1;
    const s33 = cScale(sB.s11, scaleB);
    const s43 = cScale(sB.s21, scaleB);

    const s21Db = toDb(s21);
    const s11Db = toDb(s11);
    const nextDb = toDb(nextS);
    const fextDb = toDb(fextS);
    if (s21Db < s21DbMin) s21DbMin = s21Db;
    if (s11Db > s11DbMax) s11DbMax = s11Db;
    if (nextDb > nextDbMax) nextDbMax = nextDb;
    if (fextDb > fextDbMax) fextDbMax = fextDb;

    lines.push(
      `${f.toExponential(6)} ${fmtTouchstonePair(s11)} ${fmtTouchstonePair(s21)} ${fmtTouchstonePair(nextS)} ${fmtTouchstonePair(fextS)}`,
    );
    lines.push(
      `  ${fmtTouchstonePair(s21)} ${fmtTouchstonePair(s11)} ${fmtTouchstonePair(fextS)} ${fmtTouchstonePair(nextS)}`,
    );
    lines.push(
      `  ${fmtTouchstonePair(nextS)} ${fmtTouchstonePair(fextS)} ${fmtTouchstonePair(s33)} ${fmtTouchstonePair(s43)}`,
    );
    lines.push(
      `  ${fmtTouchstonePair(fextS)} ${fmtTouchstonePair(nextS)} ${fmtTouchstonePair(s43)} ${fmtTouchstonePair(s33)}`,
    );
  }

  return {
    format: "s4p",
    netA,
    netB,
    zRefOhm,
    frequenciesHz,
    content: lines.join("\n"),
    s21DbMin,
    s11DbMax,
    nextDbMax,
    fextDbMax,
  };
}

// ---------------------------------------------------------------------------
// 2. Coupled Electro-Thermal Co-Simulation
// ---------------------------------------------------------------------------

export interface BoardElectroThermalOptions {
  ambientTempC?: number;
  netCurrentsA?: Record<string, number>;
  defaultCurrentA?: number;
  gridNx?: number;
  gridNy?: number;
  maxIterations?: number;
  convergenceTolC?: number;
}

export interface BoardElectroThermalNetResult {
  net: string;
  currentA: number;
  resistanceColdOhm: number;
  resistanceHotOhm: number;
  powerW: number;
  tempC: number;
  deltaTC: number;
}

export interface BoardElectroThermalResult {
  converged: boolean;
  iterations: number;
  ambientTempC: number;
  maxTempC: number;
  gridNx: number;
  gridNy: number;
  /** Row-major 2D temperature field `tempGridC[iy][ix]` in °C (`gridNy x gridNx`). */
  tempGridC: number[][];
  perNet: BoardElectroThermalNetResult[];
}

function computeBoardThermalBbox(board: KiCadBoard): {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
} {
  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;
  const includePt = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < xMin) xMin = x;
    if (x > xMax) xMax = x;
    if (y < yMin) yMin = y;
    if (y > yMax) yMax = y;
  };

  for (const pt of board.outline) includePt(pt[0], pt[1]);
  for (const seg of board.segments) {
    includePt(seg.start[0], seg.start[1]);
    includePt(seg.end[0], seg.end[1]);
  }
  for (const arc of board.arcs) {
    includePt(arc.start[0], arc.start[1]);
    includePt(arc.mid[0], arc.mid[1]);
    includePt(arc.end[0], arc.end[1]);
  }
  for (const via of board.vias) includePt(via.at[0], via.at[1]);
  for (const fp of board.footprints) {
    includePt(fp.at[0], fp.at[1]);
    for (const pad of fp.pads) includePt(pad.boardPos[0], pad.boardPos[1]);
  }

  if (!Number.isFinite(xMin) || !Number.isFinite(yMin)) {
    return { xMin: 0, xMax: 100, yMin: 0, yMax: 80 };
  }
  const pad = board.outline.length >= 3 ? 0.5 : 2.0;
  xMin -= pad;
  xMax += pad;
  yMin -= pad;
  yMax += pad;

  if (xMax - xMin < 10) {
    const cx = 0.5 * (xMin + xMax);
    xMin = cx - 5;
    xMax = cx + 5;
  }
  if (yMax - yMin < 10) {
    const cy = 0.5 * (yMin + yMax);
    yMin = cy - 5;
    yMax = cy + 5;
  }
  return { xMin, xMax, yMin, yMax };
}

interface ThermalSegmentMapping {
  net: string;
  rColdOhm: number;
  currentA: number;
  cellWeights: { cellIdx: number; weight: number }[];
}

function mapPointToCell(
  x: number,
  y: number,
  xMin: number,
  yMin: number,
  dxMm: number,
  dyMm: number,
  nx: number,
  ny: number,
): number {
  const ix = Math.max(0, Math.min(nx - 1, Math.floor((x - xMin) / dxMm)));
  const iy = Math.max(0, Math.min(ny - 1, Math.floor((y - yMin) / dyMm)));
  return iy * nx + ix;
}

function samplePolylineCellWeights(
  pts: readonly [number, number][],
  totalLenMm: number,
  xMin: number,
  yMin: number,
  dxMm: number,
  dyMm: number,
  nx: number,
  ny: number,
): { cellIdx: number; weight: number }[] {
  const stepMm = Math.max(0.25, 0.5 * Math.min(dxMm, dyMm));
  const counts = new Map<number, number>();
  let totalWeight = 0;

  for (let s = 0; s < pts.length - 1; s++) {
    const p0 = pts[s];
    const p1 = pts[s + 1];
    if (!p0 || !p1) continue;
    const segLen = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    const nSamples = Math.max(2, Math.ceil(Math.max(segLen, totalLenMm / (pts.length - 1)) / stepMm));
    const sampleWeight = segLen > 0 ? segLen / nSamples : 1 / nSamples;

    for (let k = 0; k < nSamples; k++) {
      const t = (k + 0.5) / nSamples;
      const x = p0[0] + t * (p1[0] - p0[0]);
      const y = p0[1] + t * (p1[1] - p0[1]);
      const cellIdx = mapPointToCell(x, y, xMin, yMin, dxMm, dyMm, nx, ny);
      counts.set(cellIdx, (counts.get(cellIdx) ?? 0) + sampleWeight);
      totalWeight += sampleWeight;
    }
  }

  const out: { cellIdx: number; weight: number }[] = [];
  const norm = totalWeight > 0 ? totalWeight : 1;
  for (const [cellIdx, w] of counts) {
    out.push({ cellIdx, weight: w / norm });
  }
  return out;
}

/**
 * Solves coupled 2D steady-state electro-thermal conduction + convection across
 * the board using temperature-dependent copper resistivity
 * `R(T) = R_20 * (1 + 0.00393 * (T - 20))`.
 */
export function solveBoardElectroThermal(
  board: KiCadBoard,
  options?: BoardElectroThermalOptions,
): BoardElectroThermalResult {
  const ambientTempC = options?.ambientTempC ?? 25;
  const defaultCurrentA = Math.max(0, options?.defaultCurrentA ?? 0.5);
  const gridNx = Math.max(2, Math.min(128, Math.floor(options?.gridNx ?? 16)));
  const gridNy = Math.max(2, Math.min(128, Math.floor(options?.gridNy ?? 12)));
  const maxIterations = Math.max(1, Math.min(2000, Math.floor(options?.maxIterations ?? 200)));
  const convergenceTolC = Math.max(1e-8, options?.convergenceTolC ?? 1e-4);

  const parasitics = extractBoardParasitics(board);
  const { xMin, xMax, yMin, yMax } = computeBoardThermalBbox(board);
  const dxMm = (xMax - xMin) / gridNx;
  const dyMm = (yMax - yMin) / gridNy;
  const dxM = dxMm * 1e-3;
  const dyM = dyMm * 1e-3;

  const resolveCurrentA = (net: string): number | undefined => {
    const trimmed = net.trim();
    if (!trimmed || trimmed === "__UNASSIGNED__") return undefined;
    const explicit = options?.netCurrentsA?.[net] ?? options?.netCurrentsA?.[trimmed];
    if (explicit !== undefined) return Math.max(0, explicit);
    if (isGroundNet(trimmed)) return undefined;
    return defaultCurrentA;
  };

  const mappings: ThermalSegmentMapping[] = [];

  for (let i = 0; i < board.segments.length; i++) {
    const seg = board.segments[i];
    const trace = parasitics.traces[i];
    if (!seg || !trace) continue;
    const currentA = resolveCurrentA(seg.netName);
    if (currentA === undefined) continue;
    mappings.push({
      net: seg.netName,
      rColdOhm: trace.resistanceOhm,
      currentA,
      cellWeights: samplePolylineCellWeights(
        [seg.start, seg.end],
        trace.lengthMm,
        xMin,
        yMin,
        dxMm,
        dyMm,
        gridNx,
        gridNy,
      ),
    });
  }

  for (let j = 0; j < board.arcs.length; j++) {
    const arc = board.arcs[j];
    const trace = parasitics.traces[board.segments.length + j];
    if (!arc || !trace) continue;
    const currentA = resolveCurrentA(arc.netName);
    if (currentA === undefined) continue;
    mappings.push({
      net: arc.netName,
      rColdOhm: trace.resistanceOhm,
      currentA,
      cellWeights: samplePolylineCellWeights(
        [arc.start, arc.mid, arc.end],
        trace.lengthMm,
        xMin,
        yMin,
        dxMm,
        dyMm,
        gridNx,
        gridNy,
      ),
    });
  }

  const vias = parasitics.vias ?? [];
  for (const via of vias) {
    const currentA = resolveCurrentA(via.net);
    if (currentA === undefined) continue;
    const cellIdx = mapPointToCell(via.at[0], via.at[1], xMin, yMin, dxMm, dyMm, gridNx, gridNy);
    mappings.push({
      net: via.net,
      rColdOhm: via.resistanceOhm,
      currentA,
      cellWeights: [{ cellIdx, weight: 1 }],
    });
  }

  const numCells = gridNx * gridNy;
  const temps = new Float64Array(numCells).fill(ambientTempC);
  const prevOuter = new Float64Array(numCells).fill(ambientTempC);
  const cellPowerW = new Float64Array(numCells);

  // Effective PCB sheet conductance (FR4 + copper planes) and two-sided natural convection
  const kEffWPerMK = 15.0;
  const boardThicknessM = 1.6e-3;
  const hConvTwoSidesWPerM2K = 20.0;

  const gx = kEffWPerMK * boardThicknessM * (dyM / dxM);
  const gy = kEffWPerMK * boardThicknessM * (dxM / dyM);
  const gAmb = hConvTwoSidesWPerM2K * dxM * dyM;

  // Precompute diagonal of SPD conduction-convection operator A
  const diagA = new Float64Array(numCells);
  for (let iy = 0; iy < gridNy; iy++) {
    const rowOff = iy * gridNx;
    for (let ix = 0; ix < gridNx; ix++) {
      let d = gAmb;
      if (ix > 0) d += gx;
      if (ix + 1 < gridNx) d += gx;
      if (iy > 0) d += gy;
      if (iy + 1 < gridNy) d += gy;
      diagA[rowOff + ix] = d;
    }
  }

  const applyA = (x: Float64Array, out: Float64Array) => {
    for (let iy = 0; iy < gridNy; iy++) {
      const rowOff = iy * gridNx;
      for (let ix = 0; ix < gridNx; ix++) {
        const idx = rowOff + ix;
        const xc = x[idx] ?? 0;
        let ax = (diagA[idx] ?? gAmb) * xc;
        if (ix > 0) ax -= gx * (x[idx - 1] ?? 0);
        if (ix + 1 < gridNx) ax -= gx * (x[idx + 1] ?? 0);
        if (iy > 0) ax -= gy * (x[idx - gridNx] ?? 0);
        if (iy + 1 < gridNy) ax -= gy * (x[idx + gridNx] ?? 0);
        out[idx] = ax;
      }
    }
  };

  const rhs = new Float64Array(numCells);
  const rVec = new Float64Array(numCells);
  const zVec = new Float64Array(numCells);
  const pVec = new Float64Array(numCells);
  const apVec = new Float64Array(numCells);

  let converged = false;
  let iterations = 0;

  if (mappings.length === 0) {
    converged = true;
    iterations = 1;
  } else {
    const maxCgSteps = Math.max(80, numCells * 2);
    for (let iter = 1; iter <= maxIterations; iter++) {
      iterations = iter;
      prevOuter.set(temps);
      cellPowerW.fill(0);

      for (const m of mappings) {
        let localTempC = 0;
        for (const cw of m.cellWeights) {
          localTempC += cw.weight * (temps[cw.cellIdx] ?? ambientTempC);
        }
        const factor = Math.max(0.1, 1 + COPPER_TEMP_COEFF_PER_K * (localTempC - 20));
        const rHot = m.rColdOhm * factor;
        const pW = m.currentA * m.currentA * rHot;
        for (const cw of m.cellWeights) {
          cellPowerW[cw.cellIdx] = (cellPowerW[cw.cellIdx] ?? 0) + cw.weight * pW;
        }
      }

      for (let c = 0; c < numCells; c++) {
        rhs[c] = gAmb * ambientTempC + (cellPowerW[c] ?? 0);
      }

      // Jacobi-preconditioned Conjugate Gradient (PCG) for SPD thermal grid
      applyA(temps, apVec);
      let rzOld = 0;
      let rNormSq = 0;
      for (let c = 0; c < numCells; c++) {
        const rc = (rhs[c] ?? 0) - (apVec[c] ?? 0);
        rVec[c] = rc;
        const zc = rc / (diagA[c] ?? 1);
        zVec[c] = zc;
        pVec[c] = zc;
        rzOld += rc * zc;
        rNormSq += rc * rc;
      }

      const cgTolSq = Math.max(1e-20, 1e-16 * numCells * gAmb * gAmb);
      if (rNormSq > cgTolSq) {
        for (let cg = 0; cg < maxCgSteps; cg++) {
          applyA(pVec, apVec);
          let pAp = 0;
          for (let c = 0; c < numCells; c++) {
            pAp += (pVec[c] ?? 0) * (apVec[c] ?? 0);
          }
          if (pAp <= 1e-30) break;
          const alphaCg = rzOld / pAp;

          let rzNew = 0;
          rNormSq = 0;
          for (let c = 0; c < numCells; c++) {
            temps[c] = (temps[c] ?? ambientTempC) + alphaCg * (pVec[c] ?? 0);
            const rc = (rVec[c] ?? 0) - alphaCg * (apVec[c] ?? 0);
            rVec[c] = rc;
            const zc = rc / (diagA[c] ?? 1);
            zVec[c] = zc;
            rzNew += rc * zc;
            rNormSq += rc * rc;
          }
          if (rNormSq <= cgTolSq) break;
          const betaCg = rzNew / rzOld;
          for (let c = 0; c < numCells; c++) {
            pVec[c] = (zVec[c] ?? 0) + betaCg * (pVec[c] ?? 0);
          }
          rzOld = rzNew;
        }
      }

      for (let c = 0; c < numCells; c++) {
        if ((temps[c] ?? ambientTempC) > 500) {
          temps[c] = 500;
        }
      }

      let maxOuterDelta = 0;
      for (let c = 0; c < numCells; c++) {
        const diff = Math.abs((temps[c] ?? ambientTempC) - (prevOuter[c] ?? ambientTempC));
        if (diff > maxOuterDelta) maxOuterDelta = diff;
      }
      if (maxOuterDelta <= convergenceTolC) {
        converged = true;
        break;
      }
    }
  }

  let maxTempC = ambientTempC;
  const tempGridC: number[][] = new Array<number[]>(gridNy);
  for (let iy = 0; iy < gridNy; iy++) {
    const row = new Array<number>(gridNx);
    const rowOff = iy * gridNx;
    for (let ix = 0; ix < gridNx; ix++) {
      const t = temps[rowOff + ix] ?? ambientTempC;
      row[ix] = t;
      if (t > maxTempC) maxTempC = t;
    }
    tempGridC[iy] = row;
  }

  const netAgg = new Map<
    string,
    { currentA: number; rColdSum: number; rHotSum: number; powerSum: number; rWeightedTempSum: number }
  >();

  for (const m of mappings) {
    let localTempC = 0;
    for (const cw of m.cellWeights) {
      localTempC += cw.weight * (temps[cw.cellIdx] ?? ambientTempC);
    }
    const factor = Math.max(0.1, 1 + COPPER_TEMP_COEFF_PER_K * (localTempC - 20));
    const rHot = m.rColdOhm * factor;
    const pW = m.currentA * m.currentA * rHot;

    const existing = netAgg.get(m.net);
    if (!existing) {
      netAgg.set(m.net, {
        currentA: m.currentA,
        rColdSum: m.rColdOhm,
        rHotSum: rHot,
        powerSum: pW,
        rWeightedTempSum: m.rColdOhm * localTempC,
      });
    } else {
      existing.rColdSum += m.rColdOhm;
      existing.rHotSum += rHot;
      existing.powerSum += pW;
      existing.rWeightedTempSum += m.rColdOhm * localTempC;
    }
  }

  const perNet: BoardElectroThermalNetResult[] = [];
  for (const [net, agg] of netAgg) {
    const tempC = agg.rColdSum > 0 ? agg.rWeightedTempSum / agg.rColdSum : ambientTempC;
    perNet.push({
      net,
      currentA: agg.currentA,
      resistanceColdOhm: agg.rColdSum,
      resistanceHotOhm: agg.rHotSum,
      powerW: agg.powerSum,
      tempC,
      deltaTC: tempC - ambientTempC,
    });
  }

  perNet.sort((a, b) => {
    if (b.powerW !== a.powerW) return b.powerW - a.powerW;
    return a.net < b.net ? -1 : a.net > b.net ? 1 : 0;
  });

  return {
    converged,
    iterations,
    ambientTempC,
    maxTempC,
    gridNx,
    gridNy,
    tempGridC,
    perNet,
  };
}

// ---------------------------------------------------------------------------
// 3. Post-Layout STL Waveform Robustness Verification
// ---------------------------------------------------------------------------

export interface KiCadStlCheckSpec {
  id: string;
  description: string;
  formula: StlFormula;
}

export interface KiCadStlCheckResult {
  id: string;
  description: string;
  satisfied: boolean;
  robustness: number;
}

export interface KiCadBoardSiPiStlOptions {
  driveVoltageV?: number;
  minHighV?: number;
  maxOvershootV?: number;
  powerVoltageV?: number;
  maxDroopV?: number;
  netCurrentA?: number;
}

export interface KiCadBoardSiPiStlResult {
  trace: TrajectoryTrace;
  results: KiCadStlCheckResult[];
  allSatisfied: boolean;
  minRobustness: number;
}

/**
 * Evaluates a list of STL specifications against a `TrajectoryTrace` using
 * `@modelscript/runtime`'s quantitative `StlMonitor`.
 */
export function evaluateBoardStlSpecs(
  trace: TrajectoryTrace,
  specs: readonly KiCadStlCheckSpec[],
): KiCadStlCheckResult[] {
  return specs.map((spec) => {
    const res = StlMonitor.evaluate(spec.formula, trace);
    return {
      id: spec.id,
      description: spec.description,
      satisfied: res.isSatisfied,
      robustness: res.robustness,
    };
  });
}

function findDecouplingCapF(board: KiCadBoard, powerNet: string): number {
  let totalCapF = 0;
  for (const fp of board.footprints) {
    if (!/^C\d/i.test(fp.refDes) || fp.pads.length !== 2) continue;
    const n1 = fp.pads[0]?.netName ?? "";
    const n2 = fp.pads[1]?.netName ?? "";
    const touchesPower = n1 === powerNet || n2 === powerNet;
    const touchesGround = (n1 !== powerNet && isGroundNet(n1)) || (n2 !== powerNet && isGroundNet(n2));
    if (!touchesPower || !touchesGround) continue;
    const parsed = parseEngineeringValue(fp.value);
    if (parsed !== null && parsed > 0 && parsed < 1) {
      totalCapF += parsed;
    }
  }
  return totalCapF;
}

/**
 * Closed-form integral `g(tau) = int_0^tau u(x) dx` of the unit step response
 * `u(x)` for a second-order system with natural frequency `omega0` (rad/ns)
 * and damping ratio `zeta`.
 */
function secondOrderRampIntegral(tauNs: number, omega0RadPerNs: number, zeta: number): number {
  if (tauNs <= 0) return 0;
  if (zeta < 1 - 1e-6) {
    const sq = Math.sqrt(1 - zeta * zeta);
    const omegaD = omega0RadPerNs * sq;
    const sigma = zeta * omega0RadPerNs;
    const decay = Math.exp(-sigma * tauNs);
    const c1 = (2 * zeta) / omega0RadPerNs;
    const c2 = (2 * zeta * zeta - 1) / omegaD;
    return tauNs - c1 + decay * (c1 * Math.cos(omegaD * tauNs) + c2 * Math.sin(omegaD * tauNs));
  }
  if (zeta > 1 + 1e-6) {
    const sq = Math.sqrt(zeta * zeta - 1);
    const gamma1 = omega0RadPerNs * (zeta - sq);
    const gamma2 = omega0RadPerNs * (zeta + sq);
    const term =
      (gamma2 * (1 - Math.exp(-gamma1 * tauNs))) / gamma1 - (gamma1 * (1 - Math.exp(-gamma2 * tauNs))) / gamma2;
    return tauNs - term / (gamma2 - gamma1);
  }
  const decay = Math.exp(-omega0RadPerNs * tauNs);
  return tauNs - 2 / omega0RadPerNs + decay * (2 / omega0RadPerNs + tauNs);
}

function evalSecondOrderRampStep(
  tNs: number,
  tStartNs: number,
  tRiseNs: number,
  omega0RadPerNs: number,
  zeta: number,
): number {
  const tau = tNs - tStartNs;
  if (tau <= 0) return 0;
  const tr = Math.max(tRiseNs, 1e-3);
  const val =
    (secondOrderRampIntegral(tau, omega0RadPerNs, zeta) - secondOrderRampIntegral(tau - tr, omega0RadPerNs, zeta)) / tr;
  return Math.max(0, val);
}

/**
 * Synthesizes deterministic RLGC transient step (`V_sig`) and PDN droop (`V_pdn`)
 * waveforms over `t ∈ [0, 50]` ns from board parasitics and verifies signal
 * settling, overshoot, and power-rail droop margins via `StlMonitor`.
 */
export function evaluateBoardSiPiStl(board: KiCadBoard, options?: KiCadBoardSiPiStlOptions): KiCadBoardSiPiStlResult {
  const parasitics = extractBoardParasitics(board);

  let signalSum: NetParasiticSummary | undefined;
  let powerSum: NetParasiticSummary | undefined;
  let inferredPowerV: number | undefined;

  for (const [netName, sum] of Object.entries(parasitics.nets)) {
    if (netName === "__UNASSIGNED__" || !netName.trim()) continue;
    if (isGroundNet(netName) || sum.totalLengthMm <= 0) continue;
    const pwrV = inferPowerRailVoltage(netName);
    if (pwrV !== null) {
      if (!powerSum) {
        powerSum = sum;
        inferredPowerV = pwrV;
      }
    } else if (!signalSum) {
      signalSum = sum;
    }
  }

  const effSignal: NetParasiticSummary = signalSum ??
    powerSum ?? {
      net: "SIG_REF",
      totalLengthMm: 40,
      totalResistanceOhm: 0.08,
      totalInductanceNH: 28,
      totalCapacitancePF: 3.2,
      minImpedanceOhm: 50,
      maxImpedanceOhm: 50,
      minMaxCurrentA: 0.75,
      segmentCount: 1,
    };

  const effPower: NetParasiticSummary = powerSum ?? {
    net: "PWR_REF",
    totalLengthMm: 35,
    totalResistanceOhm: 0.05,
    totalInductanceNH: 24,
    totalCapacitancePF: 3.0,
    minImpedanceOhm: 45,
    maxImpedanceOhm: 45,
    minMaxCurrentA: 1.5,
    segmentCount: 1,
  };

  const driveVoltageV = options?.driveVoltageV ?? 3.3;
  const minHighV = options?.minHighV ?? driveVoltageV * 0.8;
  const maxOvershootV = options?.maxOvershootV ?? driveVoltageV * 1.45;
  const powerVoltageV = options?.powerVoltageV ?? inferredPowerV ?? 3.3;
  const maxDroopV = options?.maxDroopV ?? powerVoltageV * 0.1;
  const netCurrentA = Math.max(0, options?.netCurrentA ?? 0.5);

  // Signal RLC parameters
  const rSrcOhm = 25;
  const rTrOhm = Math.max(effSignal.totalResistanceOhm, 1e-3);
  const lSigH = Math.max(effSignal.totalInductanceNH * 1e-9, 1e-11);
  const cSigF = Math.max(effSignal.totalCapacitancePF * 1e-12 + 5e-12, 1e-12);

  const zChar = Math.sqrt(lSigH / cSigF);
  const zetaSig = (rSrcOhm + rTrOhm) / (2 * zChar);
  const omega0SigPerNs = 1e-9 / Math.sqrt(lSigH * cSigF);
  const tDelayNs = 2.0;
  const tRiseSigNs = Math.max(0.8, Math.min(2.0, 0.4e9 * Math.sqrt(lSigH * cSigF)));

  // PDN RLC parameters
  const rPdnOhm = Math.max(effPower.totalResistanceOhm, 5e-3);
  const lPdnH = Math.max(effPower.totalInductanceNH * 1e-9, 1e-10);
  const boardDecapF = powerSum ? findDecouplingCapF(board, powerSum.net) : 0;
  const cDecapF = boardDecapF > 0 ? boardDecapF : 100e-9;
  const rEsrOhm = 0.02;

  const numSteps = 201;
  const tStopNs = 50;
  const dtNs = tStopNs / (numSteps - 1);
  const time = new Float64Array(numSteps);
  const vSig = new Float64Array(numSteps);
  const vPdn = new Float64Array(numSteps);

  const loadCurrentAtNs = (tNs: number): number => {
    const iInit = 0.1 * netCurrentA;
    if (tNs <= tDelayNs) return iInit;
    const ramp = Math.min(1, (tNs - tDelayNs) / 2.0);
    return iInit + (netCurrentA - iInit) * ramp;
  };

  // Initial DC steady state at t = 0 for PDN
  const i0 = loadCurrentAtNs(0);
  let pdnIL = i0;
  let pdnVc = powerVoltageV - i0 * rPdnOhm;

  const subSteps = 10;
  const hSec = (dtNs / subSteps) * 1e-9;

  const pdnDerivs = (vc: number, il: number, iLoad: number): [number, number] => {
    const iCap = il - iLoad;
    const vRail = vc + rEsrOhm * iCap;
    const dvc = iCap / cDecapF;
    const dil = (powerVoltageV - vRail - rPdnOhm * il) / lPdnH;
    return [dvc, dil];
  };

  for (let i = 0; i < numSteps; i++) {
    const tNs = i * dtNs;
    time[i] = tNs;
    vSig[i] = driveVoltageV * evalSecondOrderRampStep(tNs, tDelayNs, tRiseSigNs, omega0SigPerNs, zetaSig);

    const iLoadNow = loadCurrentAtNs(tNs);
    vPdn[i] = pdnVc + rEsrOhm * (pdnIL - iLoadNow);

    if (i < numSteps - 1) {
      for (let s = 0; s < subSteps; s++) {
        const ts = tNs + (s * dtNs) / subSteps;
        const i1 = loadCurrentAtNs(ts);
        const iMid = loadCurrentAtNs(ts + 0.5 * (dtNs / subSteps));
        const i2 = loadCurrentAtNs(ts + dtNs / subSteps);

        const [k1v, k1i] = pdnDerivs(pdnVc, pdnIL, i1);
        const [k2v, k2i] = pdnDerivs(pdnVc + 0.5 * hSec * k1v, pdnIL + 0.5 * hSec * k1i, iMid);
        const [k3v, k3i] = pdnDerivs(pdnVc + 0.5 * hSec * k2v, pdnIL + 0.5 * hSec * k2i, iMid);
        const [k4v, k4i] = pdnDerivs(pdnVc + hSec * k3v, pdnIL + hSec * k3i, i2);

        pdnVc += (hSec / 6) * (k1v + 2 * k2v + 2 * k3v + k4v);
        pdnIL += (hSec / 6) * (k1i + 2 * k2i + 2 * k3i + k4i);
      }
    }
  }

  const trace: TrajectoryTrace = {
    time,
    signals: {
      V_sig: vSig,
      V_pdn: vPdn,
    },
  };

  const tSettleNs = 25;
  const specs: KiCadStlCheckSpec[] = [
    {
      id: "si_settling",
      description: `Signal '${effSignal.net}' settles above ${minHighV.toFixed(2)}V for t >= ${tSettleNs}ns`,
      formula: StlMonitor.always([tSettleNs, tStopNs], StlMonitor.predicate("V_sig", ">=", minHighV)),
    },
    {
      id: "si_overshoot",
      description: `Signal '${effSignal.net}' peak stays below ${maxOvershootV.toFixed(2)}V`,
      formula: StlMonitor.always([0, tStopNs], StlMonitor.predicate("V_sig", "<=", maxOvershootV)),
    },
    {
      id: "pdn_droop",
      description: `PDN '${effPower.net}' rail stays above ${(powerVoltageV - maxDroopV).toFixed(2)}V (max droop ${maxDroopV.toFixed(2)}V)`,
      formula: StlMonitor.always([0, tStopNs], StlMonitor.predicate("V_pdn", ">=", powerVoltageV - maxDroopV)),
    },
  ];

  const results = evaluateBoardStlSpecs(trace, specs);
  const allSatisfied = results.every((r) => r.satisfied);
  const minRobustness = results.reduce((m, r) => Math.min(m, r.robustness), Infinity);

  return {
    trace,
    results,
    allSatisfied,
    minRobustness,
  };
}
