// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — 3D Full-Wave Via / Coaxial Discontinuity & Stub Resonance EM Solver.
 *
 * Models high-speed PCB via transitions across reference planes using:
 * - Return-via loop inductance L_via with high-frequency skin-effect internal impedance
 * - Multi-plane antipad coaxial & pad fringing capacitance C_anti with dielectric loss
 * - Open-circuit transmission-line stub admittance Y_stub = (1 / Z0_stub) * tanh(gamma_stub * L_stub)
 * - Symmetric passive 2-port ABCD cascade -> S-parameters (S11 = S22, S21 = S12)
 * - Causal synthetic TDR step-response profile from frequency-domain S11
 * - Touchstone v1 (.s2p) export and board-level high-speed via audit
 */

import { isGroundNet, stripKiCadNetDecorators } from "../parasitics.js";
import type { KiCadBoard, KiCadStackupLayer, KiCadVia } from "../types.js";

const EPS0 = 8.854187817e-12; // F/m
const MU0 = 4 * Math.PI * 1e-7; // H/m
const C0 = 2.99792458e8; // m/s

export interface Via3dGeometry {
  drillDiameterMm: number;
  padDiameterMm: number;
  antipadDiameterMm: number;
  boardThicknessMm: number;
  startLayerDepthMm?: number;
  endLayerDepthMm?: number;
  backdrillRemainingStubMm?: number | undefined;
  returnViaDistanceMm?: number;
  er?: number;
  lossTangent?: number;
  conductivitySPerM?: number;
  platingThicknessMm?: number;
  referenceImpedanceOhm?: number;
}

export interface Via3dSolveOptions {
  fStartGHz?: number;
  fStopGHz?: number;
  numPoints?: number;
  riseTimePs?: number;
}

export interface Via3dFrequencyPoint {
  freqGHz: number;
  s11Db: number;
  s21Db: number;
  s12Db: number;
  s22Db: number;
  s11Complex: [number, number];
  s21Complex: [number, number];
  passivitySum: number;
}

export interface Via3dEmResult {
  geometry: Required<Via3dGeometry>;
  inductanceNh: number;
  capacitancePf: number;
  z0ViaOhm: number;
  stubLengthMm: number;
  stubResonanceGHz: number | null;
  tdrPeakImpedanceOhm: number;
  tdrMinImpedanceOhm: number;
  tdrProfileOhm: Array<{ timePs: number; zOhm: number }>;
  sweep: Via3dFrequencyPoint[];
  maxPassivityViolation: number;
  minS21Db: number;
  s21At10GHzDb: number;
  s11At10GHzDb: number;
}

export interface BoardViaAnalysisEntry {
  netName: string;
  position: [number, number];
  startLayer: string;
  endLayer: string;
  returnViaDistanceMm: number;
  stubLengthMm: number;
  stubResonanceGHz: number | null;
  s21AtNyquistDb: number;
  backdrillRecommended: boolean;
  riskReason?: string;
}

export interface BoardViaEmOptions {
  nyquistGHz?: number;
  targetSignalNets?: string[];
  defaultTransitionEndLayerRatio?: number;
}

export interface BoardViaEmReport {
  boardName?: string;
  nyquistGHz: number;
  totalViasAnalyzed: number;
  criticalVias: BoardViaAnalysisEntry[];
  vias: BoardViaAnalysisEntry[];
  warnings: string[];
}

type Complex = readonly [number, number];
type AbcdMatrix = readonly [Complex, Complex, Complex, Complex]; // [A, B, C, D]

interface ViaPhysicalParams {
  rViaM: number;
  tPlateM: number;
  hSigM: number;
  stubLengthM: number;
  lExtH: number;
  lInt0H: number;
  rDcOhm: number;
  rStubDcPerM: number;
  cAntiF: number;
  z0ViaOhm: number;
  z0StubOhm: number;
}

function cAdd(a: Complex, b: Complex): Complex {
  return [a[0] + b[0], a[1] + b[1]];
}

function cSub(a: Complex, b: Complex): Complex {
  return [a[0] - b[0], a[1] - b[1]];
}

function cMul(a: Complex, b: Complex): Complex {
  return [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
}

function cScale(a: Complex, s: number): Complex {
  return [a[0] * s, a[1] * s];
}

function cDiv(a: Complex, b: Complex): Complex {
  const denom = Math.max(1e-30, b[0] * b[0] + b[1] * b[1]);
  return [(a[0] * b[0] + a[1] * b[1]) / denom, (a[1] * b[0] - a[0] * b[1]) / denom];
}

function cAbsSq(a: Complex): number {
  return a[0] * a[0] + a[1] * a[1];
}

function cAbs(a: Complex): number {
  return Math.hypot(a[0], a[1]);
}

function cTanh(re: number, im: number): Complex {
  const twoRe = 2 * re;
  if (twoRe > 40) {
    return [1, 0];
  }
  const twoIm = 2 * im;
  const denom = Math.max(1e-30, Math.cosh(twoRe) + Math.cos(twoIm));
  return [Math.sinh(twoRe) / denom, Math.sin(twoIm) / denom];
}

function abcdMul(m1: AbcdMatrix, m2: AbcdMatrix): AbcdMatrix {
  return [
    cAdd(cMul(m1[0], m2[0]), cMul(m1[1], m2[2])),
    cAdd(cMul(m1[0], m2[1]), cMul(m1[1], m2[3])),
    cAdd(cMul(m1[2], m2[0]), cMul(m1[3], m2[2])),
    cAdd(cMul(m1[2], m2[1]), cMul(m1[3], m2[3])),
  ];
}

function abcdToS(abcd: AbcdMatrix, z0: number): { s11: Complex; s21: Complex; s12: Complex; s22: Complex } {
  const [a, b, c, d] = abcd;
  const bOverZ0 = cScale(b, 1 / z0);
  const cTimesZ0 = cScale(c, z0);

  const denom = cAdd(cAdd(a, bOverZ0), cAdd(cTimesZ0, d));
  const num11 = cSub(cAdd(a, bOverZ0), cAdd(cTimesZ0, d));
  const num22 = cAdd(cSub(bOverZ0, a), cSub(d, cTimesZ0));
  // Every element in the passive shunt/series cascade has unit determinant (AD - BC = 1),
  // so computing S12 directly avoids floating-point cancellation near deep stub notches.
  const s21 = cDiv([2, 0], denom);

  return {
    s11: cDiv(num11, denom),
    s21,
    s12: s21,
    s22: cDiv(num22, denom),
  };
}

function toDb(mag: number): number {
  return 20 * Math.log10(Math.max(1e-15, mag));
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function resolveVia3dGeometry(geometry: Via3dGeometry): Required<Via3dGeometry> {
  if (!Number.isFinite(geometry.drillDiameterMm) || geometry.drillDiameterMm <= 0) {
    throw new Error(`Via3dGeometry.drillDiameterMm must be > 0, got ${geometry.drillDiameterMm}`);
  }
  if (!Number.isFinite(geometry.padDiameterMm) || geometry.padDiameterMm <= 0) {
    throw new Error(`Via3dGeometry.padDiameterMm must be > 0, got ${geometry.padDiameterMm}`);
  }
  if (!Number.isFinite(geometry.antipadDiameterMm) || geometry.antipadDiameterMm <= 0) {
    throw new Error(`Via3dGeometry.antipadDiameterMm must be > 0, got ${geometry.antipadDiameterMm}`);
  }
  if (!Number.isFinite(geometry.boardThicknessMm) || geometry.boardThicknessMm <= 0) {
    throw new Error(`Via3dGeometry.boardThicknessMm must be > 0, got ${geometry.boardThicknessMm}`);
  }

  const boardThicknessMm = geometry.boardThicknessMm;
  const startLayerDepthMm = clamp(geometry.startLayerDepthMm ?? 0, 0, boardThicknessMm);
  const endLayerDepthMm = clamp(geometry.endLayerDepthMm ?? boardThicknessMm * 0.5, 0, boardThicknessMm);
  const backdrillRemainingStubMm =
    geometry.backdrillRemainingStubMm !== undefined ? Math.max(0, geometry.backdrillRemainingStubMm) : undefined;

  return {
    drillDiameterMm: geometry.drillDiameterMm,
    padDiameterMm: Math.max(geometry.drillDiameterMm, geometry.padDiameterMm),
    antipadDiameterMm: Math.max(geometry.padDiameterMm * 1.05, geometry.antipadDiameterMm),
    boardThicknessMm,
    startLayerDepthMm,
    endLayerDepthMm,
    backdrillRemainingStubMm,
    returnViaDistanceMm: Math.max(geometry.drillDiameterMm * 1.05, geometry.returnViaDistanceMm ?? 1.2),
    er: Math.max(1.0, geometry.er ?? 4.2),
    lossTangent: Math.max(0, geometry.lossTangent ?? 0.02),
    conductivitySPerM: Math.max(1e3, geometry.conductivitySPerM ?? 5.8e7),
    platingThicknessMm: Math.max(1e-4, geometry.platingThicknessMm ?? 0.025),
    referenceImpedanceOhm: Math.max(1.0, geometry.referenceImpedanceOhm ?? 50),
  };
}

function computeViaStubLengthMm(resolved: Required<Via3dGeometry>): number {
  if (resolved.backdrillRemainingStubMm !== undefined) {
    return resolved.backdrillRemainingStubMm;
  }
  if (resolved.startLayerDepthMm <= resolved.endLayerDepthMm) {
    return Math.max(0, resolved.boardThicknessMm - resolved.endLayerDepthMm);
  }
  return Math.max(0, resolved.endLayerDepthMm);
}

function computeViaPhysicalParams(resolved: Required<Via3dGeometry>, stubLengthMm: number): ViaPhysicalParams {
  const rViaM = resolved.drillDiameterMm * 0.5e-3;
  const rPadM = resolved.padDiameterMm * 0.5e-3;
  const rAntiM = resolved.antipadDiameterMm * 0.5e-3;
  const dRetM = resolved.returnViaDistanceMm * 1e-3;
  const tPlateM = resolved.platingThicknessMm * 1e-3;
  const boardThicknessM = resolved.boardThicknessMm * 1e-3;
  const hSigM = Math.max(1e-6, Math.abs(resolved.endLayerDepthMm - resolved.startLayerDepthMm) * 1e-3);
  const stubLengthM = Math.max(0, stubLengthMm * 1e-3);

  // Two-wire / return-via loop external inductance
  const lExtH = ((MU0 * hSigM) / (2 * Math.PI)) * Math.max(0.1, Math.log((2 * dRetM) / rViaM));
  const lInt0H = (MU0 * hSigM) / (8 * Math.PI);

  // Plated barrel DC resistance
  const rInnerHollow = Math.max(0, rViaM - tPlateM);
  const copperAreaM2 = Math.max(1e-14, Math.PI * (rViaM * rViaM - rInnerHollow * rInnerHollow));
  const rDcOhm = hSigM / (resolved.conductivitySPerM * copperAreaM2);
  const rStubDcPerM = 1 / (resolved.conductivitySPerM * copperAreaM2);

  // Multi-plane antipad coaxial capacitance + pad fringing capacitance
  const rInnerAntiM = Math.max(rViaM * 1.05, rPadM);
  const rAntiEffM = Math.max(rAntiM, rInnerAntiM * 1.02);
  const tPlanesM = Math.max(2 * tPlateM, 0.2 * hSigM);
  const cCoaxF = (2 * Math.PI * EPS0 * resolved.er * tPlanesM) / Math.log(rAntiEffM / rInnerAntiM);
  const gapM = Math.max(0.05e-3, rAntiEffM - rPadM);
  const hPadM = Math.max(0.08e-3, Math.min(0.25e-3, 0.2 * boardThicknessM));
  const cPadFringeF = 2 * EPS0 * resolved.er * Math.PI * rPadM * Math.log(1 + (2 * hPadM) / gapM) * 0.45;
  const cAntiF = Math.max(1e-16, cCoaxF + cPadFringeF);

  const z0ViaOhm = Math.sqrt(lExtH / cAntiF);
  const stubRatio = Math.max(1.15, (2 * Math.min(dRetM, rAntiEffM)) / rViaM);
  const z0StubOhm = (60 / Math.sqrt(resolved.er)) * Math.log(stubRatio);

  return {
    rViaM,
    tPlateM,
    hSigM,
    stubLengthM,
    lExtH,
    lInt0H,
    rDcOhm,
    rStubDcPerM,
    cAntiF,
    z0ViaOhm,
    z0StubOhm,
  };
}

function evaluateViaAtFrequency(
  freqHz: number,
  resolved: Required<Via3dGeometry>,
  params: ViaPhysicalParams,
): {
  s11: Complex;
  s21: Complex;
  s12: Complex;
  s22: Complex;
  passivitySum: number;
} {
  const f = Math.max(1, freqHz);
  const omega = 2 * Math.PI * f;
  const sigma = resolved.conductivitySPerM;

  // Skin depth and frequency-dependent barrel impedance
  const deltaM = 1 / Math.sqrt(Math.PI * f * MU0 * sigma);
  const rSkinOhm = params.hSigM / (sigma * 2 * Math.PI * params.rViaM * deltaM);
  const rAcOhm = Math.hypot(params.rDcOhm, rSkinOhm);

  const tEff = Math.min(params.rViaM, 2 * params.tPlateM);
  const lIntH = params.lInt0H / Math.sqrt(1 + (tEff / (2 * deltaM)) ** 2);
  const zSerHalf: Complex = [0.5 * rAcOhm, 0.5 * omega * (params.lExtH + lIntH)];

  // Half-antipad shunt admittance with dielectric loss tangent
  const cHalf = 0.5 * params.cAntiF;
  const yCapHalf: Complex = [omega * cHalf * resolved.lossTangent, omega * cHalf];

  // Open-circuit stub admittance Y_stub = (1 / Z0_stub) * tanh(gamma_stub * L_stub)
  let yStub: Complex = [0, 0];
  if (params.stubLengthM > 0) {
    const betaStub = (omega * Math.sqrt(resolved.er)) / C0;
    const alphaDiel = (Math.PI * f * Math.sqrt(resolved.er) * resolved.lossTangent) / C0;
    const rStubAcPerM = Math.hypot(params.rStubDcPerM, 1 / (sigma * 2 * Math.PI * params.rViaM * deltaM));
    const alphaCond = rStubAcPerM / (2 * params.z0StubOhm);
    const alphaStub = alphaDiel + alphaCond;
    const tanhVal = cTanh(alphaStub * params.stubLengthM, betaStub * params.stubLengthM);
    yStub = cScale(tanhVal, 1 / params.z0StubOhm);
  }

  // Symmetric passive 2-port ABCD cascade:
  // shunt(C_anti/2) -> series(Z_via/2) -> shunt(Y_stub) -> series(Z_via/2) -> shunt(C_anti/2)
  const one: Complex = [1, 0];
  const zero: Complex = [0, 0];
  const mShuntCap: AbcdMatrix = [one, zero, yCapHalf, one];
  const mSeriesHalf: AbcdMatrix = [one, zSerHalf, zero, one];
  const mShuntStub: AbcdMatrix = [one, zero, yStub, one];

  const abcd = abcdMul(abcdMul(abcdMul(mShuntCap, mSeriesHalf), mShuntStub), abcdMul(mSeriesHalf, mShuntCap));
  const { s11, s21, s12, s22 } = abcdToS(abcd, resolved.referenceImpedanceOhm);
  const passivitySum = Math.max(cAbsSq(s11) + cAbsSq(s21), cAbsSq(s22) + cAbsSq(s12));

  return { s11, s21, s12, s22, passivitySum };
}

function interpolateSweepDb(
  sweep: readonly Via3dFrequencyPoint[],
  targetFreqGHz: number,
  field: "s11Db" | "s21Db",
): number {
  const first = sweep[0];
  const last = sweep[sweep.length - 1];
  if (!first || !last) return 0;
  if (targetFreqGHz <= first.freqGHz) return first[field];
  if (targetFreqGHz >= last.freqGHz) return last[field];

  for (let i = 1; i < sweep.length; i++) {
    const prev = sweep[i - 1]!;
    const curr = sweep[i]!;
    if (targetFreqGHz <= curr.freqGHz) {
      const span = curr.freqGHz - prev.freqGHz;
      if (span <= 0) return curr[field];
      const t = (targetFreqGHz - prev.freqGHz) / span;
      return prev[field] + t * (curr[field] - prev[field]);
    }
  }
  return last[field];
}

function interpolateS11Complex(sweep: readonly Via3dFrequencyPoint[], freqGHz: number, dcS11: number): Complex {
  const first = sweep[0];
  const last = sweep[sweep.length - 1];
  if (!first || !last) return [dcS11, 0];
  if (freqGHz <= 0) return [dcS11, 0];
  if (freqGHz < first.freqGHz) {
    const t = freqGHz / Math.max(1e-9, first.freqGHz);
    return [dcS11 + t * (first.s11Complex[0] - dcS11), t * first.s11Complex[1]];
  }
  if (freqGHz >= last.freqGHz) {
    return last.s11Complex;
  }

  let lo = 0;
  let hi = sweep.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (sweep[mid]!.freqGHz <= freqGHz) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const p0 = sweep[lo]!;
  const p1 = sweep[hi]!;
  const span = p1.freqGHz - p0.freqGHz;
  if (span <= 0) return p0.s11Complex;
  const t = (freqGHz - p0.freqGHz) / span;
  return [
    p0.s11Complex[0] + t * (p1.s11Complex[0] - p0.s11Complex[0]),
    p0.s11Complex[1] + t * (p1.s11Complex[1] - p0.s11Complex[1]),
  ];
}

function computeSyntheticTdrProfile(
  sweep: readonly Via3dFrequencyPoint[],
  rDcOhm: number,
  z0: number,
  riseTimePs: number,
): {
  tdrProfileOhm: Array<{ timePs: number; zOhm: number }>;
  tdrPeakImpedanceOhm: number;
  tdrMinImpedanceOhm: number;
} {
  const last = sweep[sweep.length - 1];
  const fStopGHz = last ? last.freqGHz : 40;
  const fStopHz = Math.max(1e9, fStopGHz * 1e9);
  const dcS11 = rDcOhm / (2 * z0 + rDcOhm);

  // Gaussian rise-time filter (10%-90% rise time = 2.5631 * sigma_t)
  const riseS = Math.max(5e-12, riseTimePs * 1e-12);
  const sigmaT = riseS / 2.5631;

  // Dense uniform frequency grid for alias-free impulse integration
  const numFreq = Math.max(201, Math.ceil(fStopGHz / 0.2) + 1);
  const dfHz = fStopHz / (numFreq - 1);
  const freqHz = new Float64Array(numFreq);
  const s11WinRe = new Float64Array(numFreq);
  const s11WinIm = new Float64Array(numFreq);
  const taperStartHz = 0.85 * fStopHz;

  for (let k = 0; k < numFreq; k++) {
    const f = k * dfHz;
    freqHz[k] = f;
    const s = interpolateS11Complex(sweep, f * 1e-9, dcS11);
    const gauss = Math.exp(-2 * (Math.PI * f * sigmaT) ** 2);
    let taper = 1;
    if (f > taperStartHz) {
      taper = 0.5 * (1 + Math.cos((Math.PI * (f - taperStartHz)) / (fStopHz - taperStartHz)));
    }
    const w = gauss * taper;
    // Trapezoidal weight (0.5 at endpoints)
    const trap = k === 0 || k === numFreq - 1 ? 0.5 : 1;
    s11WinRe[k] = s[0] * w * trap;
    s11WinIm[k] = s[1] * w * trap;
  }

  // Synthesize causal step reflection from tStart = -40 ps to 250 ps (incident edge at t0 = 60 ps)
  const t0Ps = 60;
  const minTimePs = -40;
  const maxTimePs = 250;
  const dtPs = 1;
  const dtS = dtPs * 1e-12;
  const totalSteps = maxTimePs - minTimePs + 1;

  const tdrProfileOhm: Array<{ timePs: number; zOhm: number }> = [];
  let tdrPeakImpedanceOhm = -Infinity;
  let tdrMinImpedanceOhm = Infinity;
  let rho = 0;
  let prevH = 0;

  for (let idx = 0; idx < totalSteps; idx++) {
    const timePs = minTimePs + idx * dtPs;
    const tauS = (timePs - t0Ps) * 1e-12;

    let sumRe = 0;
    for (let k = 0; k < numFreq; k++) {
      const phase = 2 * Math.PI * freqHz[k]! * tauS;
      const cosP = Math.cos(phase);
      const sinP = Math.sin(phase);
      sumRe += s11WinRe[k]! * cosP - s11WinIm[k]! * sinP;
    }
    const hVal = 2 * sumRe * dfHz;

    if (idx > 0) {
      rho += 0.5 * (prevH + hVal) * dtS;
    }
    prevH = hVal;

    if (timePs >= 0) {
      const rhoClamped = clamp(rho, -0.95, 0.95);
      const zOhm = z0 * ((1 + rhoClamped) / (1 - rhoClamped));
      tdrProfileOhm.push({ timePs, zOhm });
      if (zOhm > tdrPeakImpedanceOhm) tdrPeakImpedanceOhm = zOhm;
      if (zOhm < tdrMinImpedanceOhm) tdrMinImpedanceOhm = zOhm;
    }
  }

  return { tdrProfileOhm, tdrPeakImpedanceOhm, tdrMinImpedanceOhm };
}

/**
 * Solves a 3D PCB via discontinuity and unused barrel stub across frequency.
 */
export function solveVia3dDiscontinuity(geometry: Via3dGeometry, options?: Via3dSolveOptions): Via3dEmResult {
  const resolved = resolveVia3dGeometry(geometry);
  const fStartGHz = Math.max(1e-4, options?.fStartGHz ?? 0.1);
  const fStopGHz = Math.max(fStartGHz + 1e-3, options?.fStopGHz ?? 40);
  const numPoints = Math.max(2, Math.round(options?.numPoints ?? 201));
  const riseTimePs = Math.max(5, options?.riseTimePs ?? 35);

  const stubLengthMm = computeViaStubLengthMm(resolved);
  const params = computeViaPhysicalParams(resolved, stubLengthMm);

  const sweep: Via3dFrequencyPoint[] = [];
  let maxPassivityViolation = 0;
  let minS21Db = Infinity;

  for (let i = 0; i < numPoints; i++) {
    const frac = i / (numPoints - 1);
    const freqGHz = fStartGHz + frac * (fStopGHz - fStartGHz);
    const ev = evaluateViaAtFrequency(freqGHz * 1e9, resolved, params);

    const s11Db = toDb(cAbs(ev.s11));
    const s21Db = toDb(cAbs(ev.s21));
    const s12Db = toDb(cAbs(ev.s12));
    const s22Db = toDb(cAbs(ev.s22));

    const violation = Math.max(0, ev.passivitySum - 1);
    if (violation > maxPassivityViolation) maxPassivityViolation = violation;
    if (s21Db < minS21Db) minS21Db = s21Db;

    sweep.push({
      freqGHz,
      s11Db,
      s21Db,
      s12Db,
      s22Db,
      s11Complex: [ev.s11[0], ev.s11[1]],
      s21Complex: [ev.s21[0], ev.s21[1]],
      passivitySum: ev.passivitySum,
    });
  }

  const stubResonanceGHz = stubLengthMm > 1e-6 ? C0 / (4 * (stubLengthMm * 1e-3) * Math.sqrt(resolved.er)) / 1e9 : null;
  const s21At10GHzDb = interpolateSweepDb(sweep, 10, "s21Db");
  const s11At10GHzDb = interpolateSweepDb(sweep, 10, "s11Db");

  const { tdrProfileOhm, tdrPeakImpedanceOhm, tdrMinImpedanceOhm } = computeSyntheticTdrProfile(
    sweep,
    params.rDcOhm,
    resolved.referenceImpedanceOhm,
    riseTimePs,
  );

  return {
    geometry: resolved,
    inductanceNh: params.lExtH * 1e9,
    capacitancePf: params.cAntiF * 1e12,
    z0ViaOhm: params.z0ViaOhm,
    stubLengthMm,
    stubResonanceGHz,
    tdrPeakImpedanceOhm,
    tdrMinImpedanceOhm,
    tdrProfileOhm,
    sweep,
    maxPassivityViolation,
    minS21Db,
    s21At10GHzDb,
    s11At10GHzDb,
  };
}

/**
 * Exports a solved 2-port via discontinuity S-parameter sweep in Touchstone v1 `.s2p` format.
 */
export function exportViaTouchstoneS2p(result: Via3dEmResult): string {
  const g = result.geometry;
  const z0 = Number.isInteger(g.referenceImpedanceOhm)
    ? g.referenceImpedanceOhm.toFixed(0)
    : g.referenceImpedanceOhm.toFixed(2);
  const lines: string[] = [
    "! ModelScript KiCad 3D Via Discontinuity EM Solver Touchstone v1.0",
    `! Drill=${g.drillDiameterMm.toFixed(3)}mm Pad=${g.padDiameterMm.toFixed(3)}mm Antipad=${g.antipadDiameterMm.toFixed(3)}mm Stub=${result.stubLengthMm.toFixed(3)}mm Er=${g.er.toFixed(2)}`,
    `# GHZ S DB R ${z0}`,
  ];

  const radToDeg = 180 / Math.PI;
  for (const pt of result.sweep) {
    const s11Deg = Math.atan2(pt.s11Complex[1], pt.s11Complex[0]) * radToDeg;
    const s21Deg = Math.atan2(pt.s21Complex[1], pt.s21Complex[0]) * radToDeg;
    lines.push(
      [
        pt.freqGHz.toFixed(6),
        pt.s11Db.toFixed(4),
        s11Deg.toFixed(4),
        pt.s21Db.toFixed(4),
        s21Deg.toFixed(4),
        pt.s12Db.toFixed(4),
        s21Deg.toFixed(4),
        pt.s22Db.toFixed(4),
        s11Deg.toFixed(4),
      ].join(" "),
    );
  }

  return lines.join("\n") + "\n";
}

function isDielectricLayer(layer: KiCadStackupLayer): boolean {
  const t = layer.type.toLowerCase();
  return t.includes("core") || t.includes("prepreg") || t.includes("dielectric");
}

function isCopperStackupLayer(layer: KiCadStackupLayer): boolean {
  const t = layer.type.toLowerCase();
  return t.includes("copper") || t === "signal" || t === "power" || t === "mixed" || layer.name.endsWith(".Cu");
}

function extractBoardStackupGeometry(board: KiCadBoard): {
  boardThicknessMm: number;
  er: number;
  lossTangent: number;
  copperLayers: string[];
  layerDepthMap: Map<string, number>;
  defaultAntipadClearanceMm: number;
} {
  const layerDepthMap = new Map<string, number>();
  const copperLayers: string[] = [];

  let erSum = 0;
  let ltSum = 0;
  let dielWeight = 0;
  let boardThicknessMm = 0;

  if (board.stackup.length > 0) {
    const cuIndices: number[] = [];
    for (let i = 0; i < board.stackup.length; i++) {
      if (isCopperStackupLayer(board.stackup[i]!)) {
        cuIndices.push(i);
      }
    }

    const firstCu = cuIndices[0] ?? 0;
    const lastCu = cuIndices[cuIndices.length - 1] ?? board.stackup.length - 1;

    let totalSpanMm = 0;
    for (let i = firstCu; i <= lastCu; i++) {
      const s = board.stackup[i]!;
      totalSpanMm += s.thicknessMm ?? (isDielectricLayer(s) ? 0.2 : 0.035);
      if (isDielectricLayer(s)) {
        const w = Math.max(0.01, s.thicknessMm ?? 0.2);
        if (s.dielectricConstant !== undefined && s.dielectricConstant > 1) {
          erSum += s.dielectricConstant * w;
          ltSum += (s.lossTangent ?? 0.02) * w;
          dielWeight += w;
        }
      }
    }

    boardThicknessMm = totalSpanMm > 0 ? totalSpanMm : 1.6;

    // Assign copper layer depths relative to top surface (F.Cu = 0, B.Cu = boardThicknessMm)
    let cursor = 0;
    for (let i = firstCu; i <= lastCu; i++) {
      const s = board.stackup[i]!;
      const thick = s.thicknessMm ?? (isDielectricLayer(s) ? 0.2 : 0.035);
      if (isCopperStackupLayer(s)) {
        let depth: number;
        if (i === firstCu) {
          depth = 0;
        } else if (i === lastCu) {
          depth = boardThicknessMm;
        } else {
          depth = cursor + 0.5 * thick;
        }
        copperLayers.push(s.name);
        layerDepthMap.set(s.name, depth);
      }
      cursor += thick;
    }
  }

  if (copperLayers.length === 0) {
    for (const l of board.layers) {
      if (l.name.endsWith(".Cu") || l.type === "signal" || l.type === "power" || l.type === "mixed") {
        copperLayers.push(l.name);
      }
    }
    if (copperLayers.length === 0) {
      copperLayers.push("F.Cu", "B.Cu");
    }
    boardThicknessMm = 1.6;
    const denom = Math.max(1, copperLayers.length - 1);
    for (let i = 0; i < copperLayers.length; i++) {
      layerDepthMap.set(copperLayers[i]!, (i / denom) * boardThicknessMm);
    }
  }

  const er = dielWeight > 0 ? erSum / dielWeight : 4.2;
  const lossTangent = dielWeight > 0 ? ltSum / dielWeight : 0.02;

  let clearanceSum = 0;
  let clearanceCount = 0;
  for (const z of board.zones) {
    if (z.clearance !== undefined && z.clearance > 0) {
      clearanceSum += z.clearance;
      clearanceCount++;
    }
  }
  const defaultAntipadClearanceMm = clearanceCount > 0 ? clearanceSum / clearanceCount : 0.25;

  return {
    boardThicknessMm,
    er,
    lossTangent,
    copperLayers,
    layerDepthMap,
    defaultAntipadClearanceMm,
  };
}

function pointToSegmentDistMm(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-18) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function netsEquivalent(a: string, b: string, aId?: number, bId?: number): boolean {
  if (a.length > 0 && b.length > 0) {
    if (a === b) return true;
    const na = stripKiCadNetDecorators(a).toUpperCase();
    const nb = stripKiCadNetDecorators(b).toUpperCase();
    return na.length > 0 && na === nb;
  }
  return aId !== undefined && bId !== undefined && aId > 0 && aId === bId;
}

function resolveViaLayerTransition(
  via: KiCadVia,
  board: KiCadBoard,
  stackup: ReturnType<typeof extractBoardStackupGeometry>,
  defaultTransitionEndLayerRatio: number | undefined,
): {
  startLayer: string;
  endLayer: string;
  startDepthMm: number;
  endDepthMm: number;
  backdrillRemainingStubMm: number | undefined;
} {
  const { copperLayers, layerDepthMap, boardThicknessMm } = stackup;
  const tolMm = Math.max(via.size * 0.65, 0.25);
  const touchedSet = new Set<string>();

  for (const seg of board.segments) {
    if (!netsEquivalent(via.netName, seg.netName, via.netId, seg.netId)) continue;
    if (
      pointToSegmentDistMm(via.at[0], via.at[1], seg.start[0], seg.start[1], seg.end[0], seg.end[1]) <=
      tolMm + 0.5 * seg.width
    ) {
      if (layerDepthMap.has(seg.layer)) touchedSet.add(seg.layer);
    }
  }

  for (const arc of board.arcs) {
    if (!netsEquivalent(via.netName, arc.netName, via.netId, arc.netId)) continue;
    const dMin = Math.min(
      Math.hypot(via.at[0] - arc.start[0], via.at[1] - arc.start[1]),
      Math.hypot(via.at[0] - arc.mid[0], via.at[1] - arc.mid[1]),
      Math.hypot(via.at[0] - arc.end[0], via.at[1] - arc.end[1]),
    );
    if (dMin <= tolMm + 0.5 * arc.width && layerDepthMap.has(arc.layer)) {
      touchedSet.add(arc.layer);
    }
  }

  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (!netsEquivalent(via.netName, pad.netName, via.netId, pad.netId)) continue;
      if (Math.hypot(via.at[0] - pad.boardPos[0], via.at[1] - pad.boardPos[1]) <= tolMm) {
        for (const l of pad.layers) {
          if (layerDepthMap.has(l)) touchedSet.add(l);
        }
      }
    }
  }

  // Drill span bounds from via.layers (handles blind/buried vs through-hole)
  const viaLayerDepths = via.layers.map((l) => layerDepthMap.get(l)).filter((d): d is number => d !== undefined);
  const spanMinDepth = viaLayerDepths.length >= 2 ? Math.min(...viaLayerDepths) : 0;
  const spanMaxDepth = viaLayerDepths.length >= 2 ? Math.max(...viaLayerDepths) : boardThicknessMm;

  const touchedSorted = Array.from(touchedSet).sort(
    (a, b) => (layerDepthMap.get(a) ?? 0) - (layerDepthMap.get(b) ?? 0),
  );

  if (touchedSorted.length >= 2) {
    const shallowest = touchedSorted[0]!;
    const deepest = touchedSorted[touchedSorted.length - 1]!;
    const dShallow = clamp(layerDepthMap.get(shallowest) ?? 0, spanMinDepth, spanMaxDepth);
    const dDeep = clamp(layerDepthMap.get(deepest) ?? boardThicknessMm, spanMinDepth, spanMaxDepth);

    const topStub = Math.max(0, dShallow - spanMinDepth);
    const bottomStub = Math.max(0, spanMaxDepth - dDeep);

    // Orient signal entry at the outer/smaller-stub face so downstream stub matches physical unused tail
    if (topStub <= bottomStub) {
      return {
        startLayer: shallowest,
        endLayer: deepest,
        startDepthMm: dShallow,
        endDepthMm: dDeep,
        backdrillRemainingStubMm: bottomStub,
      };
    }
    return {
      startLayer: deepest,
      endLayer: shallowest,
      startDepthMm: dDeep,
      endDepthMm: dShallow,
      backdrillRemainingStubMm: topStub,
    };
  }

  const topLayer = copperLayers[0] ?? "F.Cu";
  const bottomLayer = copperLayers[copperLayers.length - 1] ?? "B.Cu";

  if (copperLayers.length <= 2) {
    return {
      startLayer: topLayer,
      endLayer: bottomLayer,
      startDepthMm: spanMinDepth,
      endDepthMm: spanMaxDepth,
      backdrillRemainingStubMm: 0,
    };
  }

  // 4+ layer board where exit layer wasn't explicitly traced at the via:
  // Pick inner transition layer using defaultTransitionEndLayerRatio (or first inner layer)
  const singleTouched = touchedSorted[0];
  const fromBottom = singleTouched !== undefined && singleTouched === bottomLayer;
  const ratio = clamp(defaultTransitionEndLayerRatio ?? 0.25, 0.05, 0.95);
  const targetDepth = fromBottom ? boardThicknessMm * (1 - ratio) : boardThicknessMm * ratio;

  let closestInner = copperLayers[1] ?? bottomLayer;
  let bestDelta = Infinity;
  for (let i = 1; i < copperLayers.length - 1; i++) {
    const name = copperLayers[i]!;
    const d = layerDepthMap.get(name) ?? 0;
    const delta = Math.abs(d - targetDepth);
    if (delta < bestDelta) {
      bestDelta = delta;
      closestInner = name;
    }
  }

  const endDepthMm =
    defaultTransitionEndLayerRatio !== undefined
      ? targetDepth
      : clamp(layerDepthMap.get(closestInner) ?? targetDepth, spanMinDepth, spanMaxDepth);
  const startLayer = fromBottom ? bottomLayer : topLayer;
  const startDepthMm = fromBottom ? spanMaxDepth : spanMinDepth;
  const stub = fromBottom ? Math.max(0, endDepthMm - spanMinDepth) : Math.max(0, spanMaxDepth - endDepthMm);

  return {
    startLayer,
    endLayer: closestInner,
    startDepthMm,
    endDepthMm,
    backdrillRemainingStubMm: stub,
  };
}

/**
 * Audits all high-speed signal vias on a parsed KiCadBoard for stub resonance
 * and return-via discontinuity loss.
 */
export function analyzeBoardHighSpeedVias(board: KiCadBoard, options?: BoardViaEmOptions): BoardViaEmReport {
  const nyquistGHz = Math.max(0.5, options?.nyquistGHz ?? 20);
  const stackup = extractBoardStackupGeometry(board);
  const warnings: string[] = [];

  const targetFilter =
    options?.targetSignalNets && options.targetSignalNets.length > 0
      ? new Set(options.targetSignalNets.map((n) => stripKiCadNetDecorators(n).toUpperCase()))
      : null;

  const gndVias = board.vias.filter((v) => v.netName.length > 0 && isGroundNet(v.netName));
  if (gndVias.length === 0) {
    warnings.push("No ground return vias found on board; using conservative 2.5 mm fallback return-via distance.");
  }

  const fStopGHz = Math.max(40, nyquistGHz * 2);
  const entries: BoardViaAnalysisEntry[] = [];

  for (const via of board.vias) {
    if (!via.netName || isGroundNet(via.netName)) continue;
    if (targetFilter !== null) {
      const norm = stripKiCadNetDecorators(via.netName).toUpperCase();
      if (!targetFilter.has(norm)) continue;
    }

    const drillMm = via.drill > 0 ? via.drill : 0.25;
    const padMm = via.size > drillMm ? via.size : drillMm + 0.2;
    const antipadMm = Math.max(padMm * 1.5, padMm + 2 * stackup.defaultAntipadClearanceMm);

    let returnViaDistanceMm = 2.5;
    if (gndVias.length > 0) {
      let minDist = Infinity;
      for (const gv of gndVias) {
        const d = Math.hypot(via.at[0] - gv.at[0], via.at[1] - gv.at[1]);
        if (d < minDist) minDist = d;
      }
      if (Number.isFinite(minDist)) {
        returnViaDistanceMm = Math.max(drillMm * 1.1, minDist);
      }
    }

    const transition = resolveViaLayerTransition(via, board, stackup, options?.defaultTransitionEndLayerRatio);

    const emResult = solveVia3dDiscontinuity(
      {
        drillDiameterMm: drillMm,
        padDiameterMm: padMm,
        antipadDiameterMm: antipadMm,
        boardThicknessMm: stackup.boardThicknessMm,
        startLayerDepthMm: transition.startDepthMm,
        endLayerDepthMm: transition.endDepthMm,
        backdrillRemainingStubMm: transition.backdrillRemainingStubMm,
        returnViaDistanceMm,
        er: stackup.er,
        lossTangent: stackup.lossTangent,
      },
      {
        fStartGHz: 0.1,
        fStopGHz,
        numPoints: 201,
      },
    );

    const s21AtNyquistDb = interpolateSweepDb(emResult.sweep, nyquistGHz, "s21Db");
    const resonanceRisk = emResult.stubResonanceGHz !== null && emResult.stubResonanceGHz <= 1.5 * nyquistGHz;
    const insertionLossRisk = s21AtNyquistDb < -3;
    const flagged = resonanceRisk || insertionLossRisk;
    const backdrillRecommended = flagged && emResult.stubLengthMm > 0.1;

    const reasons: string[] = [];
    if (resonanceRisk && emResult.stubResonanceGHz !== null) {
      reasons.push(
        `Quarter-wave stub resonance (${emResult.stubResonanceGHz.toFixed(2)} GHz) <= 1.5x Nyquist (${(1.5 * nyquistGHz).toFixed(2)} GHz)`,
      );
    }
    if (insertionLossRisk) {
      reasons.push(`Insertion loss S21=${s21AtNyquistDb.toFixed(2)} dB at ${nyquistGHz.toFixed(2)} GHz (< -3 dB)`);
    }
    const riskReason = reasons.length > 0 ? reasons.join("; ") : undefined;

    entries.push({
      netName: via.netName,
      position: [via.at[0], via.at[1]],
      startLayer: transition.startLayer,
      endLayer: transition.endLayer,
      returnViaDistanceMm,
      stubLengthMm: emResult.stubLengthMm,
      stubResonanceGHz: emResult.stubResonanceGHz,
      s21AtNyquistDb,
      backdrillRecommended,
      ...(riskReason !== undefined ? { riskReason } : {}),
    });
  }

  const criticalVias = entries
    .filter((e) => e.backdrillRecommended || e.riskReason !== undefined)
    .sort((a, b) => a.s21AtNyquistDb - b.s21AtNyquistDb);

  return {
    nyquistGHz,
    totalViasAnalyzed: entries.length,
    criticalVias,
    vias: entries,
    warnings,
  };
}
