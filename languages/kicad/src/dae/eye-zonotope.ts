// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Coupled PRBS Eye Diagram Simulation, STL Eye Verification,
 * and Continuous-Time Zonotope Corner Reachability.
 *
 * Part A (`evaluateBoardEyeDiagram`):
 *   Simulates a deterministic PRBS-7 victim + shifted aggressor bit stream over
 *   the coupled 2-net RLGC differential equations via unconditionally stable
 *   trapezoidal integration, extracts CDR-aligned eye height/width/jitter/
 *   overshoot/crosstalk metrics, and verifies eye opening and overshoot with
 *   `@modelscript/runtime`'s quantitative `StlMonitor` (`evaluateBoardStlSpecs`).
 *
 * Part B (`verifyBoardZonotopeReachability`):
 *   Propagates manufacturing tolerances (`erTolFrac`, `widthTolMm`, `heightTolFrac`)
 *   through `L(w,h,er)`, `C(w,h,er)`, `R(w)` sensitivity runs into a 3-generator
 *   `ZonotopeTensor`, extracts exact interval enclosures via `computeZonotopeBounds`
 *   augmented by a conservative 8-corner nonlinear Taylor remainder, and certifies
 *   worst-case overshoot and settled-tail voltage bounds.
 */

import { computeZonotopeBounds, type ZonotopeTensor } from "@modelscript/ml";
import { StlMonitor, type TrajectoryTrace } from "@modelscript/runtime";
import {
  computeTraceImpedance,
  extractAdjacentTraceCoupling,
  extractBoardParasitics,
  isGroundNet,
  stripKiCadNetDecorators,
  type BoardParasiticsReport,
  type NetParasiticSummary,
  type TraceCouplingEntry,
} from "../parasitics.js";
import type { KiCadBoard } from "../types.js";
import { evaluateBoardStlSpecs, type KiCadStlCheckResult, type KiCadStlCheckSpec } from "./si-thermal-stl.js";

const COPPER_RESISTIVITY_OHM_M = 1.68e-8;
const SPEED_OF_LIGHT_M_S = 2.99792458e8;
const DEFAULT_RX_LOAD_CAP_F = 2e-12;
const DEFAULT_SOURCE_IMPEDANCE_OHM = 50;

// ---------------------------------------------------------------------------
// Shared Net, Coupling & Stackup Resolution Helpers
// ---------------------------------------------------------------------------

function inferPowerRail(name: string): boolean {
  const upper = stripKiCadNetDecorators(name).toUpperCase();
  if (isGroundNet(upper)) return false;
  if (/(?:^|[^A-Z0-9])(\d+)V(\d+)(?:[^0-9]|$)/.test(upper)) return true;
  if (/(?:^|[^A-Z0-9])(\d+(?:\.\d+)?)V(?:[^A-Z0-9]|$|_)/.test(upper)) return true;
  if (/\b(VBUS|VCC|VDD|VBAT|PWR|AVCC|DVCC|AVDD|DVDD|VREG|VIN)\b/.test(upper)) return true;
  return upper.startsWith("+") && upper.includes("V");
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

function pickPrimarySignalSummary(parasitics: BoardParasiticsReport): NetParasiticSummary {
  const candidates: NetParasiticSummary[] = [];
  for (const [netName, sum] of Object.entries(parasitics.nets)) {
    if (netName === "__UNASSIGNED__" || !netName.trim()) continue;
    if (isGroundNet(netName) || sum.totalLengthMm <= 0) continue;
    candidates.push(sum);
  }
  const signalOnly = candidates.filter((c) => !inferPowerRail(c.net));
  const pool = signalOnly.length > 0 ? signalOnly : candidates;
  if (pool.length > 0 && pool[0] !== undefined) {
    return pool[0];
  }
  return {
    net: "SIG_REF",
    totalLengthMm: 50,
    totalResistanceOhm: 0.1,
    totalInductanceNH: 17.5,
    totalCapacitancePF: 7.0,
    minImpedanceOhm: 50,
    maxImpedanceOhm: 50,
    minMaxCurrentA: 0.75,
    segmentCount: 1,
  };
}

function pickAggressorCoupling(
  couplings: readonly TraceCouplingEntry[],
  victimNet: string,
  explicitAggressor?: string,
): { aggressorNet: string; entry: TraceCouplingEntry | undefined } | undefined {
  const victimNorm = stripKiCadNetDecorators(victimNet).toUpperCase();
  const explicitNorm =
    explicitAggressor !== undefined ? stripKiCadNetDecorators(explicitAggressor).toUpperCase() : undefined;

  let bestEntry: TraceCouplingEntry | undefined;
  let bestPartner: string | undefined;

  for (const c of couplings) {
    let partner: string | undefined;
    if (c.netA === victimNet || stripKiCadNetDecorators(c.netA).toUpperCase() === victimNorm) {
      partner = c.netB;
    } else if (c.netB === victimNet || stripKiCadNetDecorators(c.netB).toUpperCase() === victimNorm) {
      partner = c.netA;
    }
    if (!partner || isGroundNet(partner)) continue;
    if (explicitNorm !== undefined && stripKiCadNetDecorators(partner).toUpperCase() !== explicitNorm) {
      continue;
    }

    if (
      !bestEntry ||
      c.couplingCoeff > bestEntry.couplingCoeff ||
      (c.couplingCoeff === bestEntry.couplingCoeff && c.mutualInductanceNH > bestEntry.mutualInductanceNH)
    ) {
      bestEntry = c;
      bestPartner = partner;
    }
  }

  if (explicitAggressor !== undefined && explicitNorm !== victimNorm) {
    return { aggressorNet: bestPartner ?? explicitAggressor, entry: bestEntry };
  }
  if (bestPartner !== undefined) {
    return { aggressorNet: bestPartner, entry: bestEntry };
  }
  return undefined;
}

/**
 * Generates a deterministic PRBS-7 sequence (`x^7 + x^6 + 1`) of length `count`.
 */
function generatePrbs7(seed: number, count: number): number[] {
  let state = seed & 0x7f;
  if (state === 0) state = 0x5a;
  const bits = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    bits[i] = state & 1;
    const feedback = ((state >> 6) ^ (state >> 5)) & 1;
    state = ((state << 1) | feedback) & 0x7f;
  }
  return bits;
}

/**
 * Evaluates a smooth raised-cosine PRBS driver waveform with rise/fall time `trS`.
 */
function evalPrbsDriveVoltage(
  bits: readonly number[],
  tS: number,
  uiS: number,
  trS: number,
  driveVoltageV: number,
): number {
  if (tS < 0 || bits.length === 0) return 0;
  const idx = Math.min(bits.length - 1, Math.max(0, Math.floor(tS / uiS)));
  const cur = bits[idx] ?? 0;
  const prev = idx > 0 ? (bits[idx - 1] ?? 0) : 0;
  const tLocal = tS - idx * uiS;
  if (cur === prev || tLocal >= trS) {
    return cur * driveVoltageV;
  }
  const u = 0.5 * (1 - Math.cos((Math.PI * tLocal) / Math.max(trS, 1e-15)));
  return (prev + (cur - prev) * u) * driveVoltageV;
}

/**
 * Solves a 4x4 dense linear system `A x = b` via Gaussian elimination with partial pivoting.
 */
function solve4x4(a: readonly (readonly number[])[], b: readonly number[]): [number, number, number, number] {
  const m: number[][] = [
    [a[0]![0]!, a[0]![1]!, a[0]![2]!, a[0]![3]!, b[0]!],
    [a[1]![0]!, a[1]![1]!, a[1]![2]!, a[1]![3]!, b[1]!],
    [a[2]![0]!, a[2]![1]!, a[2]![2]!, a[2]![3]!, b[2]!],
    [a[3]![0]!, a[3]![1]!, a[3]![2]!, a[3]![3]!, b[3]!],
  ];

  for (let col = 0; col < 4; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(m[col]![col]!);
    for (let r = col + 1; r < 4; r++) {
      const candidate = Math.abs(m[r]![col]!);
      if (candidate > pivotAbs) {
        pivotAbs = candidate;
        pivotRow = r;
      }
    }
    if (pivotRow !== col) {
      const tmp = m[col]!;
      m[col] = m[pivotRow]!;
      m[pivotRow] = tmp;
    }
    const diag = m[col]![col]!;
    const invDiag = Math.abs(diag) > 1e-30 ? 1 / diag : 0;
    for (let j = col; j < 5; j++) {
      m[col]![j] = m[col]![j]! * invDiag;
    }
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const factor = m[r]![col]!;
      if (factor === 0) continue;
      for (let j = col; j < 5; j++) {
        m[r]![j] = m[r]![j]! - factor * m[col]![j]!;
      }
    }
  }

  return [m[0]![4]!, m[1]![4]!, m[2]![4]!, m[3]![4]!];
}

// ---------------------------------------------------------------------------
// Part A — Coupled PRBS Eye Diagram + StlMonitor
// ---------------------------------------------------------------------------

export interface KiCadEyeDiagramOptions {
  net?: string;
  aggressorNet?: string;
  dataRateGbps?: number;
  bits?: number;
  driveVoltageV?: number;
  samplesPerUi?: number;
  minEyeHeightV?: number;
  minEyeWidthUi?: number;
}

export interface KiCadEyeDiagramResult {
  net: string;
  aggressorNet?: string;
  dataRateGbps: number;
  uiNs: number;
  eyeHeightV: number;
  eyeWidthUi: number;
  eyeWidthNs: number;
  peakJitterNs: number;
  overshootV: number;
  crosstalkPeakV: number;
  eyeOpen: boolean;
  stlResults: KiCadStlCheckResult[];
  trace: TrajectoryTrace;
}

interface CoupledRlcParams {
  rVictimOhm: number;
  lVictimH: number;
  cVictimF: number;
  rAggressorOhm: number;
  lAggressorH: number;
  cAggressorF: number;
  lMutualH: number;
  cMutualF: number;
}

/**
 * Integrates the coupled 2-net RLC differential equations over `totalSamples`
 * samples using unconditionally stable trapezoidal steps with `subSteps` per sample:
 *   `C_eff * dV_v/dt - C_m * dV_a/dt = I_v`
 *   `L_v * dI_v/dt + L_m * dI_a/dt = V_drv_v - I_v*(R_src+R_tr) - V_v`
 */
function simulateCoupledPrbsRlc(
  params: CoupledRlcParams,
  victimBits: readonly number[],
  aggressorBits: readonly number[],
  totalSamples: number,
  dtS: number,
  uiS: number,
  trS: number,
  driveVoltageV: number,
  aggressorActive: boolean,
): { vVictim: Float64Array; vAggressor: Float64Array } {
  const subSteps = 8;
  const h = dtS / subSteps;
  const halfH = 0.5 * h;

  const cVV = params.cVictimF + params.cMutualF;
  const cAA = params.cAggressorF + params.cMutualF;
  const cM = params.cMutualF;
  const lV = params.lVictimH;
  const lA = params.lAggressorH;
  const lM = params.lMutualH;
  const rV = params.rVictimOhm;
  const rA = params.rAggressorOhm;

  const sysA: readonly (readonly number[])[] = [
    [cVV, -halfH, -cM, 0],
    [halfH, lV + halfH * rV, 0, lM],
    [-cM, 0, cAA, -halfH],
    [0, lM, halfH, lA + halfH * rA],
  ];

  const vVictim = new Float64Array(totalSamples);
  const vAggressor = new Float64Array(totalSamples);

  let vv = 0;
  let iv = 0;
  let va = 0;
  let ia = 0;

  for (let k = 0; k < totalSamples; k++) {
    vVictim[k] = vv;
    vAggressor[k] = va;
    if (k === totalSamples - 1) break;

    const tk = k * dtS;
    for (let s = 0; s < subSteps; s++) {
      const t0 = tk + s * h;
      const t1 = t0 + h;
      const uv =
        0.5 *
        (evalPrbsDriveVoltage(victimBits, t0, uiS, trS, driveVoltageV) +
          evalPrbsDriveVoltage(victimBits, t1, uiS, trS, driveVoltageV));
      const ua = aggressorActive
        ? 0.5 *
          (evalPrbsDriveVoltage(aggressorBits, t0, uiS, trS, driveVoltageV) +
            evalPrbsDriveVoltage(aggressorBits, t1, uiS, trS, driveVoltageV))
        : 0;

      const rhs: readonly number[] = [
        cVV * vv - cM * va + halfH * iv,
        lV * iv + lM * ia - halfH * (rV * iv + vv) + h * uv,
        -cM * vv + cAA * va + halfH * ia,
        lM * iv + lA * ia - halfH * (rA * ia + va) + h * ua,
      ];

      [vv, iv, va, ia] = solve4x4(sysA, rhs);
    }
  }

  return { vVictim, vAggressor };
}

/**
 * Simulates a coupled PRBS-7 eye diagram over post-layout RLGC parasitics,
 * extracts vertical eye opening, horizontal width, jitter, overshoot, and
 * aggressor crosstalk, and checks eye opening and overshoot with `StlMonitor`.
 */
export function evaluateBoardEyeDiagram(board: KiCadBoard, options?: KiCadEyeDiagramOptions): KiCadEyeDiagramResult {
  const parasitics = extractBoardParasitics(board);
  const couplings = extractAdjacentTraceCoupling(board);

  const victimSummary =
    options?.net !== undefined
      ? (resolveNetSummary(parasitics.nets, options.net) ?? pickPrimarySignalSummary(parasitics))
      : pickPrimarySignalSummary(parasitics);
  const net = victimSummary.net;

  const explicitAggressorSummary =
    options?.aggressorNet !== undefined ? resolveNetSummary(parasitics.nets, options.aggressorNet) : undefined;
  const resolvedExplicitAgg = explicitAggressorSummary?.net ?? options?.aggressorNet;
  const partnerInfo = pickAggressorCoupling(couplings, net, resolvedExplicitAgg);
  const aggressorNet = partnerInfo?.aggressorNet;

  const aggressorSummary =
    aggressorNet !== undefined ? (resolveNetSummary(parasitics.nets, aggressorNet) ?? victimSummary) : victimSummary;

  const dataRateGbps = Math.max(0.05, options?.dataRateGbps ?? 1.0);
  const bits = Math.max(8, Math.floor(options?.bits ?? 31));
  const driveVoltageV = Math.max(0.2, options?.driveVoltageV ?? 3.3);
  const samplesPerUi = Math.max(8, Math.floor(options?.samplesPerUi ?? 24));
  const minEyeHeightV = options?.minEyeHeightV ?? driveVoltageV * 0.4;
  const minEyeWidthUi = options?.minEyeWidthUi ?? 0.5;

  const uiNs = 1.0 / dataRateGbps;
  const uiS = uiNs * 1e-9;
  const trS = 0.2 * uiS;
  const dtS = uiS / samplesPerUi;
  const dtNs = uiNs / samplesPerUi;

  const lVictimH = Math.max(victimSummary.totalInductanceNH * 1e-9, 1e-11);
  const cVictimF = Math.max(victimSummary.totalCapacitancePF * 1e-12 + DEFAULT_RX_LOAD_CAP_F, 1e-12);
  const rVictimOhm = DEFAULT_SOURCE_IMPEDANCE_OHM + Math.max(victimSummary.totalResistanceOhm, 1e-4);

  const lAggressorH = Math.max(aggressorSummary.totalInductanceNH * 1e-9, 1e-11);
  const cAggressorF = Math.max(aggressorSummary.totalCapacitancePF * 1e-12 + DEFAULT_RX_LOAD_CAP_F, 1e-12);
  const rAggressorOhm = DEFAULT_SOURCE_IMPEDANCE_OHM + Math.max(aggressorSummary.totalResistanceOhm, 1e-4);

  const couplingEntry = partnerInfo?.entry;
  const rawLmH = couplingEntry ? couplingEntry.mutualInductanceNH * 1e-9 : 0;
  const rawCmF = couplingEntry ? couplingEntry.mutualCapacitancePF * 1e-12 : 0;
  const lMutualH = Math.min(0.9499 * Math.sqrt(lVictimH * lAggressorH), Math.max(0, rawLmH));
  const cMutualF = Math.min(0.9499 * Math.sqrt(cVictimF * cAggressorF), Math.max(0, rawCmF));

  // Simulate enough extra UIs to allow CDR delay alignment across propagation flight time
  const estDelayUi = Math.sqrt(lVictimH * cVictimF) / uiS;
  const maxSearchUi = Math.max(2, Math.min(4, Math.ceil(estDelayUi + 1.5)));
  const totalSimBits = bits + maxSearchUi + 1;
  const totalSimSamples = totalSimBits * samplesPerUi;

  const victimBits = generatePrbs7(0x5a, totalSimBits);
  const aggressorBits = generatePrbs7(0x33, totalSimBits);

  const rlcParams: CoupledRlcParams = {
    rVictimOhm,
    lVictimH,
    cVictimF,
    rAggressorOhm,
    lAggressorH,
    cAggressorF,
    lMutualH,
    cMutualF,
  };

  const hasCoupling = aggressorNet !== undefined && (lMutualH > 0 || cMutualF > 0);
  const coupledSim = simulateCoupledPrbsRlc(
    rlcParams,
    victimBits,
    aggressorBits,
    totalSimSamples,
    dtS,
    uiS,
    trS,
    driveVoltageV,
    hasCoupling,
  );

  const quietAggSim = hasCoupling
    ? simulateCoupledPrbsRlc(rlcParams, victimBits, aggressorBits, totalSimSamples, dtS, uiS, trS, driveVoltageV, false)
    : undefined;

  const activeSamples = bits * samplesPerUi;
  const vCrosstalk = new Float64Array(activeSamples);
  let crosstalkPeakV = 0;
  if (quietAggSim !== undefined) {
    for (let k = 0; k < activeSamples; k++) {
      const diff = (coupledSim.vVictim[k] ?? 0) - (quietAggSim.vVictim[k] ?? 0);
      vCrosstalk[k] = diff;
      const absDiff = Math.abs(diff);
      if (absDiff > crosstalkPeakV) crosstalkPeakV = absDiff;
    }
  }

  // CDR phase alignment: locate sample offset maximizing vertical eye separation after bit 2 warm-up
  const halfUiSamples = Math.floor(samplesPerUi / 2);
  const searchMinOff = halfUiSamples;
  const searchMaxOff = maxSearchUi * samplesPerUi + halfUiSamples;
  let bestCenterOff = searchMinOff;
  let bestCenterDiff = -Infinity;

  for (let off = searchMinOff; off <= searchMaxOff; off++) {
    let minOne = Infinity;
    let maxZero = -Infinity;
    for (let b = 2; b < bits; b++) {
      const sampleIdx = b * samplesPerUi + off;
      if (sampleIdx >= totalSimSamples) continue;
      const v = coupledSim.vVictim[sampleIdx] ?? 0;
      if ((victimBits[b] ?? 0) === 1) {
        if (v < minOne) minOne = v;
      } else {
        if (v > maxZero) maxZero = v;
      }
    }
    const diff = minOne - maxZero;
    if (diff > bestCenterDiff) {
      bestCenterDiff = diff;
      bestCenterOff = off;
    }
  }

  const startOff = bestCenterOff - halfUiSamples;

  // Fold post-warm-up unit intervals (b >= 2) across sample phase offsets phi in [0, samplesPerUi)
  const minOneEnv = new Float64Array(samplesPerUi);
  const maxZeroEnv = new Float64Array(samplesPerUi);
  const phaseOpening = new Float64Array(samplesPerUi);

  for (let phi = 0; phi < samplesPerUi; phi++) {
    let minOne = Infinity;
    let maxZero = -Infinity;
    for (let b = 2; b < bits; b++) {
      const idx = b * samplesPerUi + startOff + phi;
      if (idx < 0 || idx >= totalSimSamples) continue;
      const v = coupledSim.vVictim[idx] ?? 0;
      if ((victimBits[b] ?? 0) === 1) {
        if (v < minOne) minOne = v;
      } else {
        if (v > maxZero) maxZero = v;
      }
    }
    minOneEnv[phi] = Number.isFinite(minOne) ? minOne : 0;
    maxZeroEnv[phi] = Number.isFinite(maxZero) ? maxZero : 0;
    phaseOpening[phi] = (minOneEnv[phi] ?? 0) - (maxZeroEnv[phi] ?? 0);
  }

  const centerStartPhi = Math.max(0, Math.floor(0.35 * samplesPerUi));
  const centerEndPhi = Math.min(samplesPerUi - 1, Math.ceil(0.65 * samplesPerUi));
  let rawCenterHeight = Infinity;
  for (let phi = centerStartPhi; phi <= centerEndPhi; phi++) {
    const open = phaseOpening[phi] ?? 0;
    if (open < rawCenterHeight) rawCenterHeight = open;
  }
  const eyeHeightV = Math.max(0, Number.isFinite(rawCenterHeight) ? rawCenterHeight : 0);

  let openPhases = 0;
  for (let phi = 0; phi < samplesPerUi; phi++) {
    if ((phaseOpening[phi] ?? 0) > 0) {
      openPhases++;
    }
  }
  const eyeWidthUi = openPhases / samplesPerUi;
  const eyeWidthNs = eyeWidthUi * uiNs;

  // Threshold crossing spread at 0.5 * Vdd
  const vThresh = 0.5 * driveVoltageV;
  let minCrossUi = Infinity;
  let maxCrossUi = -Infinity;
  let crossCount = 0;
  const scanLo = -Math.floor(samplesPerUi / 3);
  const scanHi = Math.floor(samplesPerUi / 2);

  for (let b = 2; b < bits; b++) {
    const cur = victimBits[b] ?? 0;
    const prev = victimBits[b - 1] ?? 0;
    if (cur === prev) continue;
    const rising = cur === 1;
    for (let d = scanLo; d < scanHi; d++) {
      const idx = b * samplesPerUi + startOff + d;
      if (idx < 0 || idx + 1 >= totalSimSamples) continue;
      const v0 = coupledSim.vVictim[idx] ?? 0;
      const v1 = coupledSim.vVictim[idx + 1] ?? 0;
      const crossed = rising ? v0 <= vThresh && v1 >= vThresh : v0 >= vThresh && v1 <= vThresh;
      if (crossed) {
        const dv = v1 - v0;
        const frac = Math.abs(dv) > 1e-12 ? (vThresh - v0) / dv : 0.5;
        const crossUi = (d + frac) / samplesPerUi;
        if (crossUi < minCrossUi) minCrossUi = crossUi;
        if (crossUi > maxCrossUi) maxCrossUi = crossUi;
        crossCount++;
        break;
      }
    }
  }
  const peakJitterNs = crossCount >= 2 ? (maxCrossUi - minCrossUi) * uiNs : 0;

  let maxV = 0;
  for (let k = 0; k < activeSamples; k++) {
    const v = coupledSim.vVictim[k] ?? 0;
    if (v > maxV) maxV = v;
  }
  const overshootV = Math.max(0, maxV - driveVoltageV);

  // Build TrajectoryTrace over [0, bits * uiNs) and verify eye opening + overshoot via StlMonitor
  const time = new Float64Array(activeSamples);
  const vVictimTrace = new Float64Array(activeSamples);
  const vAggressorTrace = new Float64Array(activeSamples);
  const eyeOpeningTrace = new Float64Array(activeSamples);
  const eyeWidthTrace = new Float64Array(activeSamples);

  for (let k = 0; k < activeSamples; k++) {
    time[k] = k * dtNs;
    vVictimTrace[k] = coupledSim.vVictim[k] ?? 0;
    vAggressorTrace[k] = hasCoupling ? (coupledSim.vAggressor[k] ?? 0) : 0;

    // Map time step into CDR-aligned eye phase inside the center mask [0.35, 0.65]
    const rel = k - startOff;
    const phi = ((rel % samplesPerUi) + samplesPerUi) % samplesPerUi;
    const inCenterMask = phi >= centerStartPhi && phi <= centerEndPhi;
    eyeOpeningTrace[k] = inCenterMask ? Math.max(0, phaseOpening[phi] ?? 0) : eyeHeightV;
    eyeWidthTrace[k] = eyeWidthUi;
  }

  const trace: TrajectoryTrace = {
    time,
    signals: {
      V_victim: vVictimTrace,
      V_aggressor: vAggressorTrace,
      V_crosstalk: vCrosstalk,
      Eye_opening: eyeOpeningTrace,
      Eye_width_ui: eyeWidthTrace,
    },
  };

  const tWarmupNs = 2 * uiNs;
  const tEndNs = (activeSamples - 1) * dtNs;
  const maxAllowedV = driveVoltageV * 1.45;

  const specs: KiCadStlCheckSpec[] = [
    {
      id: "eye_height",
      description: `Net '${net}' eye opening >= ${minEyeHeightV.toFixed(2)}V in center mask [0.35, 0.65] UI`,
      formula: StlMonitor.always([tWarmupNs, tEndNs], StlMonitor.predicate("Eye_opening", ">=", minEyeHeightV)),
    },
    {
      id: "eye_width",
      description: `Net '${net}' horizontal eye width >= ${minEyeWidthUi.toFixed(2)} UI`,
      formula: StlMonitor.always([tWarmupNs, tEndNs], StlMonitor.predicate("Eye_width_ui", ">=", minEyeWidthUi)),
    },
    {
      id: "eye_overshoot",
      description: `Net '${net}' receiver peak <= ${maxAllowedV.toFixed(2)}V`,
      formula: StlMonitor.always([0, tEndNs], StlMonitor.predicate("V_victim", "<=", maxAllowedV)),
    },
  ];

  const stlResults = evaluateBoardStlSpecs(trace, specs);
  const eyeOpen = eyeHeightV > 0 && eyeHeightV >= minEyeHeightV && eyeWidthUi >= minEyeWidthUi;

  return {
    net,
    ...(aggressorNet !== undefined ? { aggressorNet } : {}),
    dataRateGbps,
    uiNs,
    eyeHeightV,
    eyeWidthUi,
    eyeWidthNs,
    peakJitterNs,
    overshootV,
    crosstalkPeakV,
    eyeOpen,
    stlResults,
    trace,
  };
}

// ---------------------------------------------------------------------------
// Part B — Continuous-Time Zonotope Corner Reachability
// ---------------------------------------------------------------------------

export interface KiCadZonotopeReachOptions {
  net?: string;
  erTolFrac?: number;
  widthTolMm?: number;
  heightTolFrac?: number;
  driveVoltageV?: number;
  maxOvershootV?: number;
  minSettledV?: number;
  steps?: number;
}

export interface KiCadZonotopeReachResult {
  net: string;
  certified: boolean;
  timeNs: number[];
  nominalV: number[];
  lowerBoundV: number[];
  upperBoundV: number[];
  maxUpperOvershootV: number;
  minSettledLowerV: number;
  generatorCount: number;
}

interface NetTraceGeom {
  lengthMm: number;
  widthMm: number;
  dielectricMm: number;
  dielectricMm2?: number;
  er: number;
  copperMm: number;
  isExternal: boolean;
}

function isDielectricLayer(layer: { type: string }): boolean {
  const t = layer.type.toLowerCase();
  return t.includes("core") || t.includes("prepreg") || t.includes("dielectric");
}

function resolveLayerGeomParams(
  board: KiCadBoard,
  layer: string,
): {
  copperMm: number;
  dielectricMm: number;
  dielectricMm2?: number;
  er: number;
  isExternal: boolean;
} {
  const isExternal = layer === "F.Cu" || layer === "B.Cu" || layer === "TopCopper" || layer === "BottomCopper";
  let copperMm = 0.035;
  let dielectricMm = 1.53;
  let dielectricMm2: number | undefined;
  let er = 4.3;

  if (board.stackup.length > 0) {
    const cuIdx = board.stackup.findIndex((s) => s.name === layer);
    const cuLayer = cuIdx >= 0 ? board.stackup[cuIdx] : undefined;
    if (cuLayer?.thicknessMm && cuLayer.thicknessMm > 0) {
      copperMm = cuLayer.thicknessMm;
    }
    let belowDiel = undefined;
    let aboveDiel = undefined;
    if (cuIdx >= 0) {
      for (let i = cuIdx + 1; i < board.stackup.length; i++) {
        if (isDielectricLayer(board.stackup[i]!)) {
          belowDiel = board.stackup[i];
          break;
        }
      }
      for (let i = cuIdx - 1; i >= 0; i--) {
        if (isDielectricLayer(board.stackup[i]!)) {
          aboveDiel = board.stackup[i];
          break;
        }
      }
    } else {
      belowDiel = board.stackup.find(isDielectricLayer);
    }

    let primaryDiel = belowDiel ?? aboveDiel;
    if (aboveDiel && belowDiel) {
      const hA = aboveDiel.thicknessMm ?? Infinity;
      const hB = belowDiel.thicknessMm ?? Infinity;
      if (hA <= hB) {
        primaryDiel = aboveDiel;
        if (!isExternal && belowDiel.thicknessMm && belowDiel.thicknessMm > 0) {
          dielectricMm2 = belowDiel.thicknessMm;
        }
      } else {
        primaryDiel = belowDiel;
        if (!isExternal && aboveDiel.thicknessMm && aboveDiel.thicknessMm > 0) {
          dielectricMm2 = aboveDiel.thicknessMm;
        }
      }
    }

    if (primaryDiel) {
      if (primaryDiel.thicknessMm && primaryDiel.thicknessMm > 0) {
        dielectricMm = primaryDiel.thicknessMm;
      }
      if (primaryDiel.dielectricConstant && primaryDiel.dielectricConstant > 1) {
        er = primaryDiel.dielectricConstant;
      }
    }
  }

  return {
    copperMm,
    dielectricMm,
    ...(dielectricMm2 !== undefined ? { dielectricMm2 } : {}),
    er,
    isExternal,
  };
}

function collectNetTraceGeometry(
  board: KiCadBoard,
  netName: string,
  parasitics: BoardParasiticsReport,
): {
  geoms: NetTraceGeom[];
  viaROhm: number;
  viaLH: number;
  viaCF: number;
} {
  const norm = stripKiCadNetDecorators(netName).toUpperCase();
  const geoms: NetTraceGeom[] = [];

  for (const seg of board.segments) {
    if (seg.netName !== netName && stripKiCadNetDecorators(seg.netName).toUpperCase() !== norm) continue;
    const len = Math.hypot(seg.end[0] - seg.start[0], seg.end[1] - seg.start[1]);
    if (len <= 1e-6) continue;
    const p = resolveLayerGeomParams(board, seg.layer);
    geoms.push({
      lengthMm: len,
      widthMm: seg.width,
      dielectricMm: p.dielectricMm,
      ...(p.dielectricMm2 !== undefined ? { dielectricMm2: p.dielectricMm2 } : {}),
      er: p.er,
      copperMm: p.copperMm,
      isExternal: p.isExternal,
    });
  }

  for (const arc of board.arcs) {
    if (arc.netName !== netName && stripKiCadNetDecorators(arc.netName).toUpperCase() !== norm) continue;
    const len =
      Math.hypot(arc.mid[0] - arc.start[0], arc.mid[1] - arc.start[1]) +
      Math.hypot(arc.end[0] - arc.mid[0], arc.end[1] - arc.mid[1]);
    if (len <= 1e-6) continue;
    const p = resolveLayerGeomParams(board, arc.layer);
    geoms.push({
      lengthMm: len,
      widthMm: arc.width,
      dielectricMm: p.dielectricMm,
      ...(p.dielectricMm2 !== undefined ? { dielectricMm2: p.dielectricMm2 } : {}),
      er: p.er,
      copperMm: p.copperMm,
      isExternal: p.isExternal,
    });
  }

  if (geoms.length === 0) {
    geoms.push({
      lengthMm: 50,
      widthMm: 0.25,
      dielectricMm: 0.2,
      er: 4.3,
      copperMm: 0.035,
      isExternal: true,
    });
  }

  let viaROhm = 0;
  let viaLH = 0;
  let viaCF = 0;
  if (parasitics.vias) {
    for (const v of parasitics.vias) {
      if (v.net === netName || stripKiCadNetDecorators(v.net).toUpperCase() === norm) {
        viaROhm += v.resistanceOhm;
        viaLH += v.inductanceNH * 1e-9;
        viaCF += v.capacitancePF * 1e-12;
      }
    }
  }

  return { geoms, viaROhm, viaLH, viaCF };
}

function evalPerturbedRlc(
  geoms: readonly NetTraceGeom[],
  viaROhm: number,
  viaLH: number,
  viaCF: number,
  xiEr: number,
  xiW: number,
  xiH: number,
  erTolFrac: number,
  widthTolMm: number,
  heightTolFrac: number,
): { rTotOhm: number; lH: number; cF: number } {
  let rTr = viaROhm;
  let lSum = viaLH;
  let cSum = viaCF;

  for (const g of geoms) {
    const erPert = Math.max(1.01, g.er * (1 + xiEr * erTolFrac));
    const wPert = Math.max(0.02, g.widthMm + xiW * widthTolMm);
    const hPert = Math.max(0.01, g.dielectricMm * (1 + xiH * heightTolFrac));
    const h2Pert =
      g.dielectricMm2 !== undefined ? Math.max(0.01, g.dielectricMm2 * (1 + xiH * heightTolFrac)) : undefined;

    const { z0Ohm, erEff } = computeTraceImpedance(wPert, hPert, g.copperMm, erPert, g.isExternal, h2Pert);
    const lenM = g.lengthMm * 1e-3;
    const delayS = lenM / (SPEED_OF_LIGHT_M_S / Math.sqrt(erEff));
    lSum += delayS * z0Ohm;
    cSum += delayS / z0Ohm;
    rTr += (COPPER_RESISTIVITY_OHM_M * lenM) / Math.max(wPert * 1e-3 * (g.copperMm * 1e-3), 1e-15);
  }

  return {
    rTotOhm: 35 + Math.max(rTr, 1e-4),
    lH: Math.max(lSum, 1e-11),
    cF: Math.max(cSum + DEFAULT_RX_LOAD_CAP_F, 1e-12),
  };
}

function simulateRlcStepResponse(
  rTotOhm: number,
  lH: number,
  cF: number,
  driveVoltageV: number,
  steps: number,
  tStopS: number,
): Float64Array {
  const tStartS = 0.5e-9;
  const tRiseS = 0.5e-9;
  const dtS = tStopS / (steps - 1);
  const subSteps = 10;
  const h = dtS / subSteps;
  const halfH = 0.5 * h;

  const evalStep = (t: number): number => {
    if (t <= tStartS) return 0;
    if (t >= tStartS + tRiseS) return driveVoltageV;
    return driveVoltageV * 0.5 * (1 - Math.cos((Math.PI * (t - tStartS)) / tRiseS));
  };

  const out = new Float64Array(steps);
  let v = 0;
  let iCur = 0;

  for (let k = 0; k < steps; k++) {
    out[k] = v;
    if (k === steps - 1) break;
    const tk = k * dtS;
    for (let s = 0; s < subSteps; s++) {
      const t0 = tk + s * h;
      const t1 = t0 + h;
      const u = 0.5 * (evalStep(t0) + evalStep(t1));

      // Trapezoidal 2x2 RLC step
      const a11 = cF;
      const a12 = -halfH;
      const b1 = cF * v + halfH * iCur;
      const a21 = halfH;
      const a22 = lH + halfH * rTotOhm;
      const b2 = lH * iCur - halfH * (rTotOhm * iCur + v) + h * u;
      const det = a11 * a22 - a12 * a21;
      v = (b1 * a22 - a12 * b2) / det;
      iCur = (a11 * b2 - b1 * a21) / det;
    }
  }

  return out;
}

/**
 * Verifies continuous-time signal integrity reachability under manufacturing
 * tolerances (`ε_r`, trace width `w`, dielectric height `h`) using a
 * 3-generator `ZonotopeTensor` evaluated via `computeZonotopeBounds` with
 * conservative 8-corner nonlinear Taylor remainder bounds.
 */
export function verifyBoardZonotopeReachability(
  board: KiCadBoard,
  options?: KiCadZonotopeReachOptions,
): KiCadZonotopeReachResult {
  const parasitics = extractBoardParasitics(board);
  const targetSummary =
    options?.net !== undefined
      ? (resolveNetSummary(parasitics.nets, options.net) ?? pickPrimarySignalSummary(parasitics))
      : pickPrimarySignalSummary(parasitics);
  const net = targetSummary.net;

  const erTolFrac = Math.max(0, options?.erTolFrac ?? 0.05);
  const widthTolMm = Math.max(0, options?.widthTolMm ?? 0.025);
  const heightTolFrac = Math.max(0, options?.heightTolFrac ?? 0.08);
  const driveVoltageV = Math.max(0.2, options?.driveVoltageV ?? 3.3);
  const maxOvershootV = options?.maxOvershootV ?? driveVoltageV * 1.45;
  const minSettledV = options?.minSettledV ?? driveVoltageV * 0.85;
  const steps = Math.max(11, Math.floor(options?.steps ?? 101));

  const { geoms, viaROhm, viaLH, viaCF } = collectNetTraceGeometry(board, net, parasitics);
  const nomRlc = evalPerturbedRlc(geoms, viaROhm, viaLH, viaCF, 0, 0, 0, erTolFrac, widthTolMm, heightTolFrac);

  // Select simulation horizon long enough for settled tail t >= 0.7 * T_stop
  const zChar = Math.sqrt(nomRlc.lH / nomRlc.cF);
  const zeta = nomRlc.rTotOhm / (2 * zChar);
  const omega0PerNs = 1e-9 / Math.sqrt(nomRlc.lH * nomRlc.cF);
  const rcNs = nomRlc.rTotOhm * nomRlc.cF * 1e9;
  const tSettleEstNs = Math.max(4 / Math.max(zeta * omega0PerNs, 0.15), 6 * rcNs);
  const tStopNs = Math.max(20, Math.min(80, Math.ceil(tSettleEstNs * 1.8)));
  const tStopS = tStopNs * 1e-9;

  const runWithXi = (xiEr: number, xiW: number, xiH: number): Float64Array => {
    const rlc = evalPerturbedRlc(geoms, viaROhm, viaLH, viaCF, xiEr, xiW, xiH, erTolFrac, widthTolMm, heightTolFrac);
    return simulateRlcStepResponse(rlc.rTotOhm, rlc.lH, rlc.cF, driveVoltageV, steps, tStopS);
  };

  const nominalArr = runWithXi(0, 0, 0);
  const erPlus = runWithXi(1, 0, 0);
  const erMinus = runWithXi(-1, 0, 0);
  const wPlus = runWithXi(0, 1, 0);
  const wMinus = runWithXi(0, -1, 0);
  const hPlus = runWithXi(0, 0, 1);
  const hMinus = runWithXi(0, 0, -1);

  const numGenerators = 3;
  const generators = new Float64Array(numGenerators * steps);
  for (let k = 0; k < steps; k++) {
    generators[k] = 0.5 * ((erPlus[k] ?? 0) - (erMinus[k] ?? 0));
    generators[steps + k] = 0.5 * ((wPlus[k] ?? 0) - (wMinus[k] ?? 0));
    generators[2 * steps + k] = 0.5 * ((hPlus[k] ?? 0) - (hMinus[k] ?? 0));
  }

  const zono: ZonotopeTensor = {
    seqLen: 1,
    dim: steps,
    m: numGenerators,
    center: nominalArr,
    generators,
    groupIds: new Int32Array([1, 2, 3]),
  };

  const { lo, hi } = computeZonotopeBounds(zono);

  // Conservative nonlinear Taylor remainder over all 8 hypercube corners xi in {-1, +1}^3
  const remainder = new Float64Array(steps);
  const signs: readonly number[] = [-1, 1];
  for (const se of signs) {
    for (const sw of signs) {
      for (const sh of signs) {
        const corner = runWithXi(se, sw, sh);
        for (let k = 0; k < steps; k++) {
          const lin =
            (nominalArr[k] ?? 0) +
            se * (generators[k] ?? 0) +
            sw * (generators[steps + k] ?? 0) +
            sh * (generators[2 * steps + k] ?? 0);
          const err = 1.05 * Math.abs((corner[k] ?? 0) - lin);
          if (err > (remainder[k] ?? 0)) {
            remainder[k] = err;
          }
        }
      }
    }
  }

  const timeNs: number[] = new Array<number>(steps);
  const nominalV: number[] = new Array<number>(steps);
  const lowerBoundV: number[] = new Array<number>(steps);
  const upperBoundV: number[] = new Array<number>(steps);

  let maxUpperOvershootV = -Infinity;
  let minSettledLowerV = Infinity;
  const settledStartNs = 0.7 * tStopNs;

  for (let k = 0; k < steps; k++) {
    const t = (tStopNs * k) / (steps - 1);
    const nom = nominalArr[k] ?? 0;
    const rem = remainder[k] ?? 0;
    const loBound = (lo[k] ?? nom) - rem;
    const hiBound = (hi[k] ?? nom) + rem;

    timeNs[k] = t;
    nominalV[k] = nom;
    lowerBoundV[k] = loBound;
    upperBoundV[k] = hiBound;

    if (hiBound > maxUpperOvershootV) maxUpperOvershootV = hiBound;
    if (t >= settledStartNs && loBound < minSettledLowerV) {
      minSettledLowerV = loBound;
    }
  }

  const certified = maxUpperOvershootV <= maxOvershootV && minSettledLowerV >= minSettledV;

  return {
    net,
    certified,
    timeNs,
    nominalV,
    lowerBoundV,
    upperBoundV,
    maxUpperOvershootV,
    minSettledLowerV,
    generatorCount: numGenerators,
  };
}
