// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — Gross-Sadowski PC-SAFT EOS & Isochoric-Isoenergetic (UV) Flash.
 *
 * Implements:
 *   1. Gross-Sadowski (2001/2002) Perturbed-Chain Statistical Associating Fluid Theory
 *      (PC-SAFT) equation of state with hard-chain, dispersion, and optional 2B association
 *   2. Isochoric-Isoenergetic (UV) multiphase flash solver wrapping `solvePTFlash` and
 *      cubic EOS (PR/SRK) departure internal energy & molar volume
 */

import {
  solveCubicEos,
  solvePTFlash,
  type CubicEosComponent,
  type CubicEosType,
  type FlashComponent,
  type PTFlashOptions,
} from "./thermo-flash.js";

const R_GAS = 8.314462618; // J / (mol * K)
const K_BOLTZMANN = 1.380649e-23; // J / K
const PI = Math.PI;
const ANGSTROM3_TO_M3 = 1e-30;

// Gross & Sadowski (2001) universal dispersion constants (Tables 1 & 2)
const PCSAFT_A0 = [
  0.9105631445, 0.6361281449, 2.6861347891, -26.547362491, 97.759208784, -159.59154087, 91.297774084,
] as const;

const PCSAFT_A1 = [
  -0.3084016918, 0.1860531159, -2.5030047259, 21.419793629, -65.25588533, 83.318680481, -33.74692293,
] as const;

const PCSAFT_A2 = [
  -0.0906148351, 0.4527842806, 0.5962700728, -1.7241829131, -4.1302112531, 13.77663187, -8.6728470368,
] as const;

const PCSAFT_B0 = [
  0.7240946941, 2.2382791861, -4.0025849485, -21.003576815, 26.855641363, 206.55133841, -355.60235612,
] as const;

const PCSAFT_B1 = [
  -0.5755498075, 0.6995095521, 3.892567339, -17.215471648, 192.67226447, -161.82646165, -165.20769346,
] as const;

const PCSAFT_B2 = [
  0.0976883116, -0.2557574982, -9.155856153, 20.642075974, -38.804430052, 93.626774077, -29.666905585,
] as const;

function normalizeMoleFractions(composition: readonly number[] | Float64Array): Float64Array {
  const n = composition.length;
  if (n === 0) throw new Error("Composition must not be empty.");
  const x = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.max(0, composition[i]!);
    x[i] = v;
    sum += v;
  }
  if (sum <= 0) throw new Error("Composition sum must be positive.");
  for (let i = 0; i < n; i++) x[i] = x[i]! / sum;
  return x;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Gross-Sadowski PC-SAFT Equation of State
// ─────────────────────────────────────────────────────────────────────────────

export interface PcSaftComponent {
  readonly name?: string | undefined;
  /** Segment number m (-). */
  readonly m: number;
  /** Temperature-independent segment diameter sigma (Angstrom). */
  readonly sigma: number;
  /** Segment dispersion energy epsilon / k_B (K). */
  readonly epsilonK: number;
  /** Optional 2B association volume parameter kappa^{AB} (-). */
  readonly kappaAB?: number | undefined;
  /** Optional 2B association energy parameter epsilon^{AB} / k_B (K). */
  readonly epsABK?: number | undefined;
}

export interface PcSaftResult {
  /** Liquid-like compressibility factor (highest-density physical root). */
  readonly Z_L: number;
  /** Vapor-like compressibility factor (lowest-density physical root). */
  readonly Z_V: number;
  /** Liquid-like fugacity coefficients. */
  readonly phiL: Float64Array;
  /** Vapor-like fugacity coefficients. */
  readonly phiV: Float64Array;
  /** Molar departure enthalpy H - H^ig (J/mol) of the lower-Gibbs-energy root. */
  readonly H_dep: number;
  /** Molar departure enthalpy (J/mol) evaluated at Z_L. */
  readonly H_depL: number;
  /** Molar departure enthalpy (J/mol) evaluated at Z_V. */
  readonly H_depV: number;
  /** Liquid-like molar density (mol/m^3). */
  readonly densityL: number;
  /** Vapor-like molar density (mol/m^3). */
  readonly densityV: number;
  /** Liquid-like reduced segment packing fraction eta (-). */
  readonly etaL: number;
  /** Vapor-like reduced segment packing fraction eta (-). */
  readonly etaV: number;
}

interface PcSaftAssocPair {
  readonly compIdx: number;
  readonly kappaAB: number;
  readonly epsABK: number;
}

interface PcSaftStateEval {
  readonly aRes: number;
  readonly Z: number;
  readonly pressurePa: number;
  readonly muResRT: Float64Array;
  readonly phi: Float64Array;
  readonly gDepRT: number;
}

function solve2BAssociationFractions(
  n: number,
  x: Float64Array,
  rho: number,
  T: number,
  d: Float64Array,
  zeta2: number,
  zeta3: number,
  components: readonly PcSaftComponent[],
  assocComps: readonly PcSaftAssocPair[],
): {
  X: Float64Array;
  delta: number[][];
  gij: number[][];
  dgijDrho: number[][];
  expFactor: number[][];
} {
  const mAssoc = assocComps.length;
  const X = new Float64Array(n).fill(1);
  const delta: number[][] = Array.from({ length: mAssoc }, () => new Array<number>(mAssoc).fill(0));
  const gij: number[][] = Array.from({ length: mAssoc }, () => new Array<number>(mAssoc).fill(1));
  const dgijDrho: number[][] = Array.from({ length: mAssoc }, () => new Array<number>(mAssoc).fill(0));
  const expFactor: number[][] = Array.from({ length: mAssoc }, () => new Array<number>(mAssoc).fill(0));

  if (mAssoc === 0 || rho <= 0) {
    return { X, delta, gij, dgijDrho, expFactor };
  }

  const omz3 = 1 - zeta3;
  const omz3_2 = omz3 * omz3;
  const omz3_3 = omz3_2 * omz3;
  const omz3_4 = omz3_3 * omz3;

  for (let a = 0; a < mAssoc; a++) {
    const ca = assocComps[a]!;
    const compA = components[ca.compIdx]!;
    const da = d[ca.compIdx]!;
    for (let b = a; b < mAssoc; b++) {
      const cb = assocComps[b]!;
      const compB = components[cb.compIdx]!;
      const db = d[cb.compIdx]!;

      const dij = (da * db) / (da + db);
      const g = 1 / omz3 + (dij * 3 * zeta2) / omz3_2 + (dij * dij * 2 * zeta2 * zeta2) / omz3_3;
      const dg =
        zeta3 / omz3_2 +
        dij * ((3 * zeta2) / omz3_2 + (6 * zeta2 * zeta3) / omz3_3) +
        dij * dij * ((4 * zeta2 * zeta2) / omz3_3 + (6 * zeta2 * zeta2 * zeta3) / omz3_4);

      const sigmaAB = 0.5 * (compA.sigma + compB.sigma);
      const geom = Math.sqrt(compA.sigma * compB.sigma) / sigmaAB;
      const kappaAB = Math.sqrt(ca.kappaAB * cb.kappaAB) * geom * geom * geom;
      const epsAB = 0.5 * (ca.epsABK + cb.epsABK);
      const factor = Math.expm1(epsAB / T) * sigmaAB * sigmaAB * sigmaAB * kappaAB;
      const del = g * factor;

      gij[a]![b] = g;
      gij[b]![a] = g;
      dgijDrho[a]![b] = dg;
      dgijDrho[b]![a] = dg;
      expFactor[a]![b] = factor;
      expFactor[b]![a] = factor;
      delta[a]![b] = del;
      delta[b]![a] = del;
    }
  }

  // Solve X_a = 1 / (1 + rho * sum_b x_b * X_b * delta_{ab}) via damped fixed-point + Newton polish
  const xAssoc = new Float64Array(mAssoc);
  for (let a = 0; a < mAssoc; a++) xAssoc[a] = 0.5;

  for (let iter = 0; iter < 150; iter++) {
    let maxDiff = 0;
    for (let a = 0; a < mAssoc; a++) {
      let sum = 0;
      for (let b = 0; b < mAssoc; b++) {
        sum += x[assocComps[b]!.compIdx]! * xAssoc[b]! * delta[a]![b]!;
      }
      const xNew = 1 / (1 + rho * sum);
      const updated = 0.5 * xAssoc[a]! + 0.5 * xNew;
      const diff = Math.abs(updated - xAssoc[a]!);
      if (diff > maxDiff) maxDiff = diff;
      xAssoc[a] = updated;
    }
    if (maxDiff < 1e-14) break;
  }

  for (let a = 0; a < mAssoc; a++) {
    X[assocComps[a]!.compIdx] = xAssoc[a]!;
  }

  return { X, delta, gij, dgijDrho, expFactor };
}

function evaluatePcSaftAtEta(
  components: readonly PcSaftComponent[],
  x: Float64Array,
  T: number,
  eta: number,
  kij: readonly (readonly number[])[] | undefined,
  assocComps: readonly PcSaftAssocPair[],
  evalChemPot: boolean,
): PcSaftStateEval {
  const n = components.length;
  const d = new Float64Array(n);
  let mBar = 0;
  let denomVol = 0;

  for (let i = 0; i < n; i++) {
    const c = components[i]!;
    const di = c.sigma * (1 - 0.12 * Math.exp((-3 * c.epsilonK) / T));
    d[i] = di;
    mBar += x[i]! * c.m;
    denomVol += x[i]! * c.m * di * di * di;
  }

  const rho = (6 * eta) / (PI * Math.max(1e-30, denomVol)); // number density in Angstrom^-3

  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  for (let i = 0; i < n; i++) {
    const xim = x[i]! * components[i]!.m;
    const di = d[i]!;
    s0 += xim;
    s1 += xim * di;
    s2 += xim * di * di;
    s3 += xim * di * di * di;
  }
  const pf = (PI / 6) * rho;
  const zeta0 = pf * s0;
  const zeta1 = pf * s1;
  const zeta2 = pf * s2;
  const zeta3 = pf * s3; // equals eta

  const omz3 = 1 - zeta3;
  const omz3_2 = omz3 * omz3;
  const omz3_3 = omz3_2 * omz3;
  const omz3_4 = omz3_3 * omz3;

  // Hard-sphere Helmholtz & Z with Taylor stabilization as zeta3 -> 0
  let aHs: number;
  let zHs: number;
  if (zeta3 < 1e-7) {
    // Series expansion avoiding zeta3^2 cancellation in ln(1 - zeta3)
    const lnSeries =
      zeta2 * zeta2 * zeta2 * (1.5 + (8 / 3) * zeta3 + 3.75 * zeta3 * zeta3 + 4.8 * zeta3 * zeta3 * zeta3);
    aHs = ((3 * zeta1 * zeta2) / omz3 + lnSeries - zeta0 * Math.log(omz3)) / zeta0;
    zHs =
      zeta3 / omz3 + (3 * zeta1 * zeta2) / (zeta0 * omz3_2) + ((3 - zeta3) * zeta2 * zeta2 * zeta2) / (zeta0 * omz3_3);
  } else {
    const lnOmz3 = Math.log(omz3);
    aHs =
      ((3 * zeta1 * zeta2) / omz3 +
        (zeta2 * zeta2 * zeta2) / (zeta3 * omz3_2) +
        ((zeta2 * zeta2 * zeta2) / (zeta3 * zeta3) - zeta0) * lnOmz3) /
      zeta0;
    zHs =
      zeta3 / omz3 + (3 * zeta1 * zeta2) / (zeta0 * omz3_2) + ((3 - zeta3) * zeta2 * zeta2 * zeta2) / (zeta0 * omz3_3);
  }

  // Hard-chain Helmholtz & Z
  const gii = new Float64Array(n);
  const dgiiDrho = new Float64Array(n);
  let sumChainA = 0;
  let sumChainZ = 0;
  for (let i = 0; i < n; i++) {
    const diHalf = 0.5 * d[i]!;
    const g = 1 / omz3 + (diHalf * 3 * zeta2) / omz3_2 + (diHalf * diHalf * 2 * zeta2 * zeta2) / omz3_3;
    const dg =
      zeta3 / omz3_2 +
      diHalf * ((3 * zeta2) / omz3_2 + (6 * zeta2 * zeta3) / omz3_3) +
      diHalf * diHalf * ((4 * zeta2 * zeta2) / omz3_3 + (6 * zeta2 * zeta2 * zeta3) / omz3_4);
    gii[i] = g;
    dgiiDrho[i] = dg;
    const xm1 = x[i]! * (components[i]!.m - 1);
    sumChainA += xm1 * Math.log(g);
    sumChainZ += xm1 * (dg / g);
  }
  const aHc = mBar * aHs - sumChainA;
  const zHc = mBar * zHs - sumChainZ;

  // Dispersion mixing sums
  let m2es3 = 0;
  let m2e2s3 = 0;
  const rowM1 = new Float64Array(n);
  const rowM2 = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const ci = components[i]!;
    let r1 = 0;
    let r2 = 0;
    for (let j = 0; j < n; j++) {
      const cj = components[j]!;
      const k = kij?.[i]?.[j] ?? 0;
      const sigmaij = 0.5 * (ci.sigma + cj.sigma);
      const epsijOverT = (Math.sqrt(ci.epsilonK * cj.epsilonK) * (1 - k)) / T;
      const s3ij = sigmaij * sigmaij * sigmaij;
      const base = ci.m * cj.m * epsijOverT * s3ij;
      const base2 = base * epsijOverT;
      r1 += x[j]! * base;
      r2 += x[j]! * base2;
      m2es3 += x[i]! * x[j]! * base;
      m2e2s3 += x[i]! * x[j]! * base2;
    }
    rowM1[i] = 2 * r1;
    rowM2[i] = 2 * r2;
  }

  const mFac1 = (mBar - 1) / mBar;
  const mFac2 = mFac1 * ((mBar - 2) / mBar);
  const aCoeff = new Float64Array(7);
  const bCoeff = new Float64Array(7);
  let i1 = 0;
  let i2 = 0;
  let di1Eta = 0;
  let di2Eta = 0;
  let etaPow = 1;
  for (let k = 0; k < 7; k++) {
    const ak = PCSAFT_A0[k]! + mFac1 * PCSAFT_A1[k]! + mFac2 * PCSAFT_A2[k]!;
    const bk = PCSAFT_B0[k]! + mFac1 * PCSAFT_B1[k]! + mFac2 * PCSAFT_B2[k]!;
    aCoeff[k] = ak;
    bCoeff[k] = bk;
    i1 += ak * etaPow;
    i2 += bk * etaPow;
    di1Eta += ak * (k + 1) * etaPow;
    di2Eta += bk * (k + 1) * etaPow;
    etaPow *= eta;
  }

  const eta2 = eta * eta;
  const eta3 = eta2 * eta;
  const eta4 = eta2 * eta2;
  const omEta = 1 - eta;
  const omEta2 = omEta * omEta;
  const omEta4 = omEta2 * omEta2;
  const omEta5 = omEta4 * omEta;
  const denom2m = omEta * (2 - eta);
  const denom2m2 = denom2m * denom2m;
  const denom2m3 = denom2m2 * denom2m;

  const f1 = (8 * eta - 2 * eta2) / omEta4;
  const f2 = (20 * eta - 27 * eta2 + 12 * eta3 - 2 * eta4) / denom2m2;
  const c1 = 1 / (1 + mBar * f1 + (1 - mBar) * f2);
  const c2 =
    -c1 *
    c1 *
    ((mBar * (-4 * eta2 + 20 * eta + 8)) / omEta5 + ((1 - mBar) * (2 * eta3 + 12 * eta2 - 48 * eta + 40)) / denom2m3);

  const aDisp = -2 * PI * rho * i1 * m2es3 - PI * rho * mBar * c1 * i2 * m2e2s3;
  const zDisp = -2 * PI * rho * di1Eta * m2es3 - PI * rho * mBar * (c1 * di2Eta + c2 * eta * i2) * m2e2s3;

  // 2B Association contribution
  const assoc = solve2BAssociationFractions(n, x, rho, T, d, zeta2, zeta3, components, assocComps);
  let aAssoc = 0;
  let zAssoc = 0;
  if (assocComps.length > 0) {
    for (let a = 0; a < assocComps.length; a++) {
      const idxA = assocComps[a]!.compIdx;
      const xa = assoc.X[idxA]!;
      aAssoc += x[idxA]! * (2 * Math.log(xa) - xa + 1);
      zAssoc -= x[idxA]! * (1 - xa);
    }
    let dgSum = 0;
    for (let a = 0; a < assocComps.length; a++) {
      const idxA = assocComps[a]!.compIdx;
      const xa = assoc.X[idxA]!;
      for (let b = 0; b < assocComps.length; b++) {
        const idxB = assocComps[b]!.compIdx;
        const xb = assoc.X[idxB]!;
        dgSum += x[idxA]! * x[idxB]! * xa * xb * assoc.expFactor[a]![b]! * assoc.dgijDrho[a]![b]!;
      }
    }
    zAssoc -= rho * dgSum;
  }

  const aRes = aHc + aDisp + aAssoc;
  const Z = 1 + zHc + zDisp + zAssoc;
  const pressurePa = (Z * rho * K_BOLTZMANN * T) / ANGSTROM3_TO_M3;

  const muResRT = new Float64Array(n);
  const phi = new Float64Array(n);

  if (evalChemPot) {
    const daResDx = new Float64Array(n);
    const dmuAssoc = new Float64Array(n);
    const lnOmz3 = Math.log(omz3);

    for (let k = 0; k < n; k++) {
      const ck = components[k]!;
      const dk = d[k]!;
      const z0k = pf * ck.m;
      const z1k = z0k * dk;
      const z2k = z1k * dk;
      const z3k = z2k * dk;

      // d(aHs)/dx_k
      let aHsK: number;
      if (zeta3 < 1e-7) {
        const numK =
          (3 * (z1k * zeta2 + zeta1 * z2k)) / omz3 +
          (3 * zeta1 * zeta2 * z3k) / omz3_2 +
          3 * zeta2 * zeta2 * z2k * (1.5 + (8 / 3) * zeta3 + 3.75 * zeta3 * zeta3) +
          zeta2 * zeta2 * zeta2 * z3k * (8 / 3 + 7.5 * zeta3) -
          z0k * lnOmz3 +
          (zeta0 * z3k) / omz3;
        aHsK = (-z0k / zeta0) * aHs + numK / zeta0;
      } else {
        const bracketK =
          (3 * (z1k * zeta2 + zeta1 * z2k)) / omz3 +
          (3 * zeta1 * zeta2 * z3k) / omz3_2 +
          (3 * zeta2 * zeta2 * z2k) / (zeta3 * omz3_2) +
          (zeta2 * zeta2 * zeta2 * z3k * (3 * zeta3 - 1)) / (zeta3 * zeta3 * omz3_3) +
          ((3 * zeta2 * zeta2 * z2k * zeta3 - 2 * zeta2 * zeta2 * zeta2 * z3k) / (zeta3 * zeta3 * zeta3) - z0k) *
            lnOmz3 +
          (zeta0 - (zeta2 * zeta2 * zeta2) / (zeta3 * zeta3)) * (z3k / omz3);
        aHsK = (-z0k / zeta0) * aHs + bracketK / zeta0;
      }

      // d(aHc)/dx_k
      let sumChainDk = 0;
      for (let j = 0; j < n; j++) {
        const djHalf = 0.5 * d[j]!;
        const dgjjDxk =
          z3k / omz3_2 +
          djHalf * ((3 * z2k) / omz3_2 + (6 * zeta2 * z3k) / omz3_3) +
          djHalf * djHalf * ((4 * zeta2 * z2k) / omz3_3 + (6 * zeta2 * zeta2 * z3k) / omz3_4);
        sumChainDk += (x[j]! * (components[j]!.m - 1) * dgjjDxk) / gii[j]!;
      }
      const aHcK = ck.m * aHs + mBar * aHsK - (ck.m - 1) * Math.log(gii[k]!) - sumChainDk;

      // d(aDisp)/dx_k
      const dm1 = ck.m / (mBar * mBar);
      const dm2 = (ck.m * (3 * mBar - 4)) / (mBar * mBar * mBar);
      let i1k = 0;
      let i2k = 0;
      let ePow = 1;
      let ePowPrev = 0;
      for (let p = 0; p < 7; p++) {
        const akDx = dm1 * PCSAFT_A1[p]! + dm2 * PCSAFT_A2[p]!;
        const bkDx = dm1 * PCSAFT_B1[p]! + dm2 * PCSAFT_B2[p]!;
        i1k += akDx * ePow + (p > 0 ? aCoeff[p]! * p * ePowPrev * z3k : 0);
        i2k += bkDx * ePow + (p > 0 ? bCoeff[p]! * p * ePowPrev * z3k : 0);
        ePowPrev = ePow;
        ePow *= eta;
      }
      const c1k = c2 * z3k - c1 * c1 * ck.m * (f1 - f2);
      const aDispK =
        -2 * PI * rho * (i1k * m2es3 + i1 * rowM1[k]!) -
        PI * rho * ((ck.m * c1 * i2 + mBar * c1k * i2 + mBar * c1 * i2k) * m2e2s3 + mBar * c1 * i2 * rowM2[k]!);

      daResDx[k] = aHcK + aDispK;

      // Exact mu_k^{assoc}/(RT) via Michelsen Q-function envelope theorem
      if (assocComps.length > 0) {
        let muA = 0;
        const xk = assoc.X[k]!;
        const compK = components[k]!;
        if (compK.kappaAB && compK.kappaAB > 0 && compK.epsABK && compK.epsABK > 0) {
          muA += 2 * Math.log(xk);
        }
        let dGAssocSum = 0;
        for (let a = 0; a < assocComps.length; a++) {
          const idxA = assocComps[a]!.compIdx;
          const xa = assoc.X[idxA]!;
          const da = d[idxA]!;
          for (let b = 0; b < assocComps.length; b++) {
            const idxB = assocComps[b]!.compIdx;
            const xb = assoc.X[idxB]!;
            const db = d[idxB]!;
            const dab = (da * db) / (da + db);
            const dgDxk =
              z3k / omz3_2 +
              dab * ((3 * z2k) / omz3_2 + (6 * zeta2 * z3k) / omz3_3) +
              dab * dab * ((4 * zeta2 * z2k) / omz3_3 + (6 * zeta2 * zeta2 * z3k) / omz3_4);
            dGAssocSum += x[idxA]! * x[idxB]! * xa * xb * assoc.expFactor[a]![b]! * dgDxk;
          }
        }
        dmuAssoc[k] = muA - rho * dGAssocSum;
      }
    }

    let xDotDa = 0;
    for (let k = 0; k < n; k++) xDotDa += x[k]! * daResDx[k]!;

    const aNonAssoc = aHc + aDisp;
    const zNonAssoc = zHc + zDisp;
    const safeZ = Math.max(1e-30, Z);
    const lnZ = Math.log(safeZ);

    for (let k = 0; k < n; k++) {
      const muNonAssoc = aNonAssoc + zNonAssoc + daResDx[k]! - xDotDa;
      const mu = muNonAssoc + dmuAssoc[k]!;
      muResRT[k] = mu;
      const lnPhi = mu - lnZ;
      phi[k] = Math.exp(Math.max(-100, Math.min(100, lnPhi)));
    }
  }

  let gDepRT = 0;
  if (evalChemPot) {
    for (let k = 0; k < n; k++) {
      gDepRT += x[k]! * Math.log(Math.max(1e-30, phi[k]!));
    }
  }

  return { aRes, Z, pressurePa, muResRT, phi, gDepRT };
}

function solveEtaRootOnBracket(
  components: readonly PcSaftComponent[],
  x: Float64Array,
  T: number,
  targetP: number,
  loInit: number,
  hiInit: number,
  kij: readonly (readonly number[])[] | undefined,
  assocComps: readonly PcSaftAssocPair[],
): number {
  let lo = loInit;
  let hi = hiInit;
  let fLo =
    Math.log(Math.max(1e-30, evaluatePcSaftAtEta(components, x, T, lo, kij, assocComps, false).pressurePa)) -
    Math.log(targetP);
  let fHi =
    Math.log(Math.max(1e-30, evaluatePcSaftAtEta(components, x, T, hi, kij, assocComps, false).pressurePa)) -
    Math.log(targetP);

  if (fLo === 0) return lo;
  if (fHi === 0) return hi;

  let eta = 0.5 * (lo + hi);
  for (let iter = 0; iter < 65; iter++) {
    const ev = evaluatePcSaftAtEta(components, x, T, eta, kij, assocComps, false);
    const f = Math.log(Math.max(1e-30, ev.pressurePa)) - Math.log(targetP);
    if (Math.abs(f) < 1e-12 || hi - lo < 1e-14 * Math.max(1, eta)) break;

    if (fLo * f <= 0) {
      hi = eta;
      fHi = f;
    } else {
      lo = eta;
      fLo = f;
    }

    // Secant / central-FD Newton step safeguarded inside (lo, hi)
    const h = Math.max(1e-10, 1e-5 * eta);
    const etaP = Math.min(hi, eta + h);
    const etaM = Math.max(lo, eta - h);
    let df = 0;
    if (etaP > etaM + 1e-15) {
      const pP = evaluatePcSaftAtEta(components, x, T, etaP, kij, assocComps, false).pressurePa;
      const pM = evaluatePcSaftAtEta(components, x, T, etaM, kij, assocComps, false).pressurePa;
      df = (Math.log(Math.max(1e-30, pP)) - Math.log(Math.max(1e-30, pM))) / (etaP - etaM);
    }

    const cand = Math.abs(df) > 1e-15 ? eta - f / df : 0.5 * (lo + hi);
    if (cand > lo && cand < hi) {
      eta = cand;
    } else {
      eta = 0.5 * (lo + hi);
    }
  }
  return eta;
}

function findPcSaftEtaRoots(
  components: readonly PcSaftComponent[],
  x: Float64Array,
  T: number,
  targetP: number,
  kij: readonly (readonly number[])[] | undefined,
  assocComps: readonly PcSaftAssocPair[],
): { etaL: number; etaV: number } {
  const n = components.length;
  let denomVol = 0;
  for (let i = 0; i < n; i++) {
    const c = components[i]!;
    const di = c.sigma * (1 - 0.12 * Math.exp((-3 * c.epsilonK) / T));
    denomVol += x[i]! * c.m * di * di * di;
  }
  const rhoIg = (targetP * ANGSTROM3_TO_M3) / (K_BOLTZMANN * T);
  const etaIg = (PI / 6) * rhoIg * denomVol;

  const etaMin = Math.max(1e-16, Math.min(1e-12, 0.05 * etaIg));
  const etaMax = 0.72;

  // Build log-spaced grid from etaMin to 0.08, and dense linear grid from 0.08 to 0.72
  const grid: number[] = [];
  const nLog = 60;
  const splitEta = Math.min(0.08, Math.max(etaMin * 10, 0.05));
  const logMin = Math.log(etaMin);
  const logMax = Math.log(splitEta);
  for (let i = 0; i <= nLog; i++) {
    grid.push(Math.exp(logMin + ((logMax - logMin) * i) / nLog));
  }
  const nLin = 64;
  for (let i = 1; i <= nLin; i++) {
    grid.push(splitEta + ((etaMax - splitEta) * i) / nLin);
  }

  const pVals = new Float64Array(grid.length);
  for (let i = 0; i < grid.length; i++) {
    pVals[i] = evaluatePcSaftAtEta(components, x, T, grid[i]!, kij, assocComps, false).pressurePa;
  }

  const stableRoots: number[] = [];
  const allRoots: number[] = [];

  for (let i = 0; i < grid.length - 1; i++) {
    const f0 = pVals[i]! - targetP;
    const f1 = pVals[i + 1]! - targetP;
    if (f0 === 0) {
      allRoots.push(grid[i]!);
      if (i + 1 < grid.length && pVals[i + 1]! > pVals[i]!) stableRoots.push(grid[i]!);
    } else if (f0 * f1 < 0) {
      const root = solveEtaRootOnBracket(components, x, T, targetP, grid[i]!, grid[i + 1]!, kij, assocComps);
      allRoots.push(root);
      if (f0 < 0 && f1 > 0) {
        stableRoots.push(root);
      }
    }
  }

  if (stableRoots.length === 0) {
    if (allRoots.length > 0) {
      const r0 = allRoots[0]!;
      const rN = allRoots[allRoots.length - 1]!;
      return { etaL: rN, etaV: r0 };
    }
    // Fallback: clamp to boundary closest to targetP
    const pLow = pVals[0]!;
    const fallback =
      Math.abs(pLow - targetP) < Math.abs(pVals[grid.length - 1]! - targetP)
        ? Math.min(etaMax, Math.max(etaMin, etaIg))
        : 0.55;
    return { etaL: fallback, etaV: fallback };
  }

  return {
    etaV: stableRoots[0]!,
    etaL: stableRoots[stableRoots.length - 1]!,
  };
}

function computePcSaftDepartureEnthalpy(
  components: readonly PcSaftComponent[],
  x: Float64Array,
  T: number,
  eta: number,
  Z: number,
  kij: readonly (readonly number[])[] | undefined,
  assocComps: readonly PcSaftAssocPair[],
): number {
  const n = components.length;
  let denomVol = 0;
  for (let i = 0; i < n; i++) {
    const c = components[i]!;
    const di = c.sigma * (1 - 0.12 * Math.exp((-3 * c.epsilonK) / T));
    denomVol += x[i]! * c.m * di * di * di;
  }
  const rho = (6 * eta) / (PI * Math.max(1e-30, denomVol));

  // Evaluate aRes(T +/- h, fixed rho) -> eta(T') = (PI/6)*rho * sum x_i m_i d_i(T')^3
  const hT = Math.max(1e-4, 1e-5 * T);
  const etaAtTemp = (temp: number): number => {
    let dv = 0;
    for (let i = 0; i < n; i++) {
      const c = components[i]!;
      const di = c.sigma * (1 - 0.12 * Math.exp((-3 * c.epsilonK) / temp));
      dv += x[i]! * c.m * di * di * di;
    }
    return Math.min(0.73, Math.max(1e-16, (PI / 6) * rho * dv));
  };

  const aPlus = evaluatePcSaftAtEta(components, x, T + hT, etaAtTemp(T + hT), kij, assocComps, false).aRes;
  const aMinus = evaluatePcSaftAtEta(components, x, T - hT, etaAtTemp(T - hT), kij, assocComps, false).aRes;
  const daResDT = (aPlus - aMinus) / (2 * hT);
  const uDepOverRT = -T * daResDT;
  return R_GAS * T * (uDepOverRT + (Z - 1));
}

/**
 * Solves the Gross-Sadowski PC-SAFT equation of state (hard-chain, dispersion,
 * and optional 2B association) at temperature `T` (K) and pressure `P` (Pa).
 */
export function solvePcSaftEos(
  components: readonly PcSaftComponent[],
  composition: readonly number[] | Float64Array,
  T: number,
  P: number,
  kij?: readonly (readonly number[])[],
): PcSaftResult {
  if (T <= 0 || P <= 0) {
    throw new Error("Temperature T (K) and pressure P (Pa) must be positive.");
  }
  const n = components.length;
  if (composition.length !== n) {
    throw new Error(`Component count (${n}) does not match composition length (${composition.length}).`);
  }
  for (let i = 0; i < n; i++) {
    const c = components[i]!;
    if (c.m <= 0 || c.sigma <= 0 || c.epsilonK < 0) {
      throw new Error(`Component ${i} must have positive m, sigma and non-negative epsilonK.`);
    }
  }

  const x = normalizeMoleFractions(composition);
  const assocComps: PcSaftAssocPair[] = [];
  for (let i = 0; i < n; i++) {
    const c = components[i]!;
    if (c.kappaAB !== undefined && c.kappaAB > 0 && c.epsABK !== undefined && c.epsABK > 0) {
      assocComps.push({ compIdx: i, kappaAB: c.kappaAB, epsABK: c.epsABK });
    }
  }

  const { etaL, etaV } = findPcSaftEtaRoots(components, x, T, P, kij, assocComps);
  const liq = evaluatePcSaftAtEta(components, x, T, etaL, kij, assocComps, true);
  const vap =
    Math.abs(etaV - etaL) < 1e-12 * Math.max(1, etaL)
      ? liq
      : evaluatePcSaftAtEta(components, x, T, etaV, kij, assocComps, true);

  const H_depL = computePcSaftDepartureEnthalpy(components, x, T, etaL, liq.Z, kij, assocComps);
  const H_depV = vap === liq ? H_depL : computePcSaftDepartureEnthalpy(components, x, T, etaV, vap.Z, kij, assocComps);

  const H_dep = liq.gDepRT <= vap.gDepRT ? H_depL : H_depV;
  const densityL = P / (liq.Z * R_GAS * T);
  const densityV = P / (vap.Z * R_GAS * T);

  return {
    Z_L: liq.Z,
    Z_V: vap.Z,
    phiL: liq.phi,
    phiV: vap.phi,
    H_dep,
    H_depL,
    H_depV,
    densityL,
    densityV,
    etaL,
    etaV,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Isochoric-Isoenergetic (UV) Flash Solver
// ─────────────────────────────────────────────────────────────────────────────

export interface UVFlashComponent extends FlashComponent {
  /** Critical temperature (K). */
  readonly Tc: number;
  /** Critical pressure (Pa). */
  readonly Pc: number;
  /** Acentric factor (-). */
  readonly omega: number;
  /** Ideal-gas Cp polynomial coefficients [a0, a1, a2, a3] in J/(mol*K) for Cp(T) = sum a_k T^k. */
  readonly cpCoeffs?: readonly [number, number, number, number] | undefined;
  /** Reference ideal-gas enthalpy at T_ref (J/mol, default: 0). */
  readonly H_ig_ref?: number | undefined;
  /** Reference temperature (K, default: 298.15). */
  readonly T_ref?: number | undefined;
}

export interface UVFlashOptions {
  /** Cubic EOS model used for phase equilibrium and departure properties (default: "PR"). */
  readonly model?: CubicEosType | undefined;
  /** Binary interaction parameter matrix k_ij. */
  readonly kij?: readonly (readonly number[])[] | undefined;
  /** Optional initial temperature guess (K). */
  readonly TInitial?: number | undefined;
  /** Optional initial pressure guess (Pa). */
  readonly PInitial?: number | undefined;
  /** Minimum search temperature (K, default: 80). */
  readonly TMin?: number | undefined;
  /** Maximum search temperature (K, default: 2000). */
  readonly TMax?: number | undefined;
  /** Minimum search pressure (Pa, default: 100). */
  readonly PMin?: number | undefined;
  /** Maximum search pressure (Pa, default: 1e8). */
  readonly PMax?: number | undefined;
  /** Maximum outer Newton/nested iterations (default: 80). */
  readonly maxIterations?: number | undefined;
  /** Relative residual tolerance (default: 1e-6). */
  readonly tolerance?: number | undefined;
  /** Inner PT flash options override. */
  readonly ptFlashMaxIterations?: number | undefined;
  readonly ptFlashTolerance?: number | undefined;
}

export interface UVFlashResult {
  readonly T: number;
  readonly P: number;
  readonly vaporFraction: number;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly U: number;
  readonly V: number;
  readonly phase: "liquid" | "vapor" | "two-phase";
  readonly converged: boolean;
  readonly iterations: number;
}

interface UVStateEval {
  readonly U: number;
  readonly V: number;
  readonly U_L: number;
  readonly U_V: number;
  readonly V_L: number;
  readonly V_V: number;
  readonly vaporFraction: number;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly phase: "liquid" | "vapor" | "two-phase";
}

function getCpCoeffsUV(comp: UVFlashComponent): readonly [number, number, number, number] {
  return comp.cpCoeffs ?? [3.5 * R_GAS, 0, 0, 0];
}

function idealGasEnthalpyUV(comp: UVFlashComponent, T: number): number {
  const [a0, a1, a2, a3] = getCpCoeffsUV(comp);
  const Tref = comp.T_ref ?? 298.15;
  const href = comp.H_ig_ref ?? 0;
  return (
    href +
    a0 * (T - Tref) +
    0.5 * a1 * (T * T - Tref * Tref) +
    (1 / 3) * a2 * (T * T * T - Tref * Tref * Tref) +
    0.25 * a3 * (T * T * T * T - Tref * Tref * Tref * Tref)
  );
}

function evaluateUVState(
  components: readonly UVFlashComponent[],
  eosComponents: readonly CubicEosComponent[],
  z: Float64Array,
  T: number,
  P: number,
  model: CubicEosType,
  ptOpts: PTFlashOptions,
): UVStateEval {
  const n = components.length;
  const flash = solvePTFlash(components, z, T, P, ptOpts);
  const eosL = solveCubicEos(model, eosComponents, flash.x, T, P, ptOpts.kij);
  const eosV = solveCubicEos(model, eosComponents, flash.y, T, P, ptOpts.kij);

  const mixHig = (w: Float64Array): number => {
    let h = 0;
    for (let i = 0; i < n; i++) h += w[i]! * idealGasEnthalpyUV(components[i]!, T);
    return h;
  };

  const RT = R_GAS * T;
  const V_L = (eosL.Z_L * RT) / P;
  const V_V = (eosV.Z_V * RT) / P;
  const U_L = mixHig(flash.x) + eosL.H_depL - eosL.Z_L * RT;
  const U_V = mixHig(flash.y) + eosV.H_depV - eosV.Z_V * RT;

  const beta = flash.vaporFraction;
  const V = (1 - beta) * V_L + beta * V_V;
  const U = (1 - beta) * U_L + beta * U_V;

  return {
    U,
    V,
    U_L,
    U_V,
    V_L,
    V_V,
    vaporFraction: beta,
    x: flash.x,
    y: flash.y,
    phase: flash.phase,
  };
}

function solvePForTargetVAtFixedT(
  components: readonly UVFlashComponent[],
  eosComponents: readonly CubicEosComponent[],
  z: Float64Array,
  T: number,
  V_target: number,
  PMin: number,
  PMax: number,
  model: CubicEosType,
  ptOpts: PTFlashOptions,
): { P: number; state: UVStateEval } {
  let loLog = Math.log(PMin); // low P -> high V
  let hiLog = Math.log(PMax); // high P -> low V

  let stLo = evaluateUVState(components, eosComponents, z, T, Math.exp(loLog), model, ptOpts);
  let stHi = evaluateUVState(components, eosComponents, z, T, Math.exp(hiLog), model, ptOpts);
  let fLo = stLo.V - V_target; // expected >= 0
  let fHi = stHi.V - V_target; // expected <= 0

  if (Math.abs(fLo) <= 1e-10 * V_target) return { P: Math.exp(loLog), state: stLo };
  if (Math.abs(fHi) <= 1e-10 * V_target) return { P: Math.exp(hiLog), state: stHi };
  if (fLo < 0) return { P: Math.exp(loLog), state: stLo };
  if (fHi > 0) return { P: Math.exp(hiLog), state: stHi };

  let bestP = Math.exp(0.5 * (loLog + hiLog));
  let bestState = evaluateUVState(components, eosComponents, z, T, bestP, model, ptOpts);

  for (let iter = 0; iter < 50; iter++) {
    // Log-volume interpolation safeguarded inside [loLog, hiLog]
    const vLo = Math.log(Math.max(1e-30, stLo.V));
    const vHi = Math.log(Math.max(1e-30, stHi.V));
    const vTgt = Math.log(Math.max(1e-30, V_target));
    let midLog = 0.5 * (loLog + hiLog);
    if (Math.abs(vLo - vHi) > 1e-12) {
      const interp = loLog + ((vTgt - vLo) / (vHi - vLo)) * (hiLog - loLog);
      const margin = 0.08 * (hiLog - loLog);
      if (interp > loLog + margin && interp < hiLog - margin) {
        midLog = interp;
      }
    }

    const pMid = Math.exp(midLog);
    const stMid = evaluateUVState(components, eosComponents, z, T, pMid, model, ptOpts);
    const fMid = stMid.V - V_target;
    bestP = pMid;
    bestState = stMid;

    if (Math.abs(fMid) <= 1e-9 * V_target) {
      break;
    }

    if (fMid > 0) {
      loLog = midLog;
      stLo = stMid;
      fLo = fMid;
    } else {
      hiLog = midLog;
      stHi = stMid;
      fHi = fMid;
    }

    if (hiLog - loLog < 1e-8) {
      // Handle pure-component boiling discontinuity where V jumps across P_sat(T)
      if (stLo.V_V >= V_target && stHi.V_L <= V_target && stLo.V_V > stHi.V_L + 1e-12) {
        const beta = Math.max(0, Math.min(1, (V_target - stHi.V_L) / (stLo.V_V - stHi.V_L)));
        const U_sat = (1 - beta) * stHi.U_L + beta * stLo.U_V;
        const V_sat = (1 - beta) * stHi.V_L + beta * stLo.V_V;
        return {
          P: pMid,
          state: {
            U: U_sat,
            V: V_sat,
            U_L: stHi.U_L,
            U_V: stLo.U_V,
            V_L: stHi.V_L,
            V_V: stLo.V_V,
            vaporFraction: beta,
            x: new Float64Array(z),
            y: new Float64Array(z),
            phase: beta <= 1e-9 ? "liquid" : beta >= 1 - 1e-9 ? "vapor" : "two-phase",
          },
        };
      }
      break;
    }
  }

  return { P: bestP, state: bestState };
}

/**
 * Isochoric-Isoenergetic (UV) multiphase flash solver solving `U(T, P) = U_target`
 * and `V(T, P) = V_target` over `(T, P)` using damped Newton in `(T, ln P)` with a
 * thermodynamically monotone nested Brent fallback (`(dV/dP)_T < 0`, `(dU/dT)_V > 0`).
 */
export function solveUVFlash(
  components: readonly UVFlashComponent[],
  feedZ: readonly number[] | Float64Array,
  U_target: number,
  V_target: number,
  opts?: UVFlashOptions,
): UVFlashResult {
  if (!Number.isFinite(U_target) || !Number.isFinite(V_target) || V_target <= 0) {
    throw new Error("UV flash requires finite U_target (J/mol) and positive V_target (m^3/mol).");
  }
  const n = components.length;
  if (feedZ.length !== n) {
    throw new Error(`Component count (${n}) does not match feed length (${feedZ.length}).`);
  }
  const z = normalizeMoleFractions(feedZ);
  const model: CubicEosType = opts?.model ?? "PR";
  const TMin = opts?.TMin ?? 80;
  const TMax = opts?.TMax ?? 2000;
  const PMin = opts?.PMin ?? 100;
  const PMax = opts?.PMax ?? 1e8;
  const maxIter = opts?.maxIterations ?? 80;
  const tol = opts?.tolerance ?? 1e-6;

  const eosComponents: CubicEosComponent[] = components.map((c, idx) => {
    if (c.Tc <= 0 || c.Pc <= 0) {
      throw new Error(`Component ${idx} must have positive Tc and Pc.`);
    }
    return { name: c.name, Tc: c.Tc, Pc: c.Pc, omega: c.omega };
  });

  const ptOpts: PTFlashOptions = {
    model,
    kij: opts?.kij,
    maxIterations: opts?.ptFlashMaxIterations ?? 120,
    tolerance: opts?.ptFlashTolerance ?? 1e-10,
  };

  // Estimate initial (T, P)
  let T = opts?.TInitial ?? 300;
  if (opts?.TInitial === undefined) {
    let cp0Mix = 0;
    let hrefMix = 0;
    let trefMix = 0;
    for (let i = 0; i < n; i++) {
      const c = components[i]!;
      const cp = getCpCoeffsUV(c);
      cp0Mix += z[i]! * cp[0];
      hrefMix += z[i]! * (c.H_ig_ref ?? 0);
      trefMix += z[i]! * (c.T_ref ?? 298.15);
    }
    const cvEst = Math.max(10, cp0Mix - R_GAS);
    const tEst = trefMix + (U_target - hrefMix + R_GAS * trefMix) / cvEst;
    if (Number.isFinite(tEst)) T = tEst;
  }
  T = Math.max(TMin, Math.min(TMax, T));

  let P = opts?.PInitial ?? (R_GAS * T) / V_target;
  P = Math.max(PMin, Math.min(PMax, P));

  const uScale = Math.max(1000, Math.abs(U_target), R_GAS * T);
  const vScale = V_target;

  let curState = evaluateUVState(components, eosComponents, z, T, P, model, ptOpts);
  let rU = (curState.U - U_target) / uScale;
  let rV = (curState.V - V_target) / vScale;
  let norm = Math.hypot(rU, rV);
  let iterations = 0;

  let bestT = T;
  let bestP = P;
  let bestState = curState;
  let bestNorm = norm;

  // Phase 1: Damped 2D Newton in (T, ln P)
  const newtonLimit = Math.min(25, maxIter);
  for (let iter = 1; iter <= newtonLimit; iter++) {
    if (norm <= tol) {
      return {
        T,
        P,
        vaporFraction: curState.vaporFraction,
        x: curState.x,
        y: curState.y,
        U: curState.U,
        V: curState.V,
        phase: curState.phase,
        converged: true,
        iterations,
      };
    }
    iterations = iter;

    const dT = Math.max(1e-3, 1e-4 * T);
    const dLnP = 1e-4;
    const stT = evaluateUVState(components, eosComponents, z, Math.min(TMax, T + dT), P, model, ptOpts);
    const stP = evaluateUVState(components, eosComponents, z, T, Math.min(PMax, P * Math.exp(dLnP)), model, ptOpts);

    const j11 = (stT.U - curState.U) / (uScale * dT);
    const j12 = (stP.U - curState.U) / (uScale * dLnP);
    const j21 = (stT.V - curState.V) / (vScale * dT);
    const j22 = (stP.V - curState.V) / (vScale * dLnP);

    const det = j11 * j22 - j12 * j21;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-18) {
      break;
    }

    let stepT = -(j22 * rU - j12 * rV) / det;
    let stepLnP = -(-j21 * rU + j11 * rV) / det;

    // Trust-region step capping
    const maxStepT = 0.25 * T;
    const maxStepLnP = 1.5;
    const scaleT = Math.abs(stepT) > maxStepT ? maxStepT / Math.abs(stepT) : 1;
    const scaleP = Math.abs(stepLnP) > maxStepLnP ? maxStepLnP / Math.abs(stepLnP) : 1;
    const stepCap = Math.min(scaleT, scaleP);
    stepT *= stepCap;
    stepLnP *= stepCap;

    let accepted = false;
    let alpha = 1.0;
    const lnP = Math.log(P);
    for (let ls = 0; ls < 12; ls++) {
      const candT = Math.max(TMin, Math.min(TMax, T + alpha * stepT));
      const candP = Math.max(PMin, Math.min(PMax, Math.exp(lnP + alpha * stepLnP)));
      const candSt = evaluateUVState(components, eosComponents, z, candT, candP, model, ptOpts);
      const cRU = (candSt.U - U_target) / uScale;
      const cRV = (candSt.V - V_target) / vScale;
      const cNorm = Math.hypot(cRU, cRV);
      if (cNorm < norm * (1 - 1e-4 * alpha) || cNorm < tol) {
        T = candT;
        P = candP;
        curState = candSt;
        rU = cRU;
        rV = cRV;
        norm = cNorm;
        accepted = true;
        if (norm < bestNorm) {
          bestT = T;
          bestP = P;
          bestState = curState;
          bestNorm = norm;
        }
        break;
      }
      alpha *= 0.5;
    }

    if (!accepted) break;
  }

  if (bestNorm <= tol) {
    return {
      T: bestT,
      P: bestP,
      vaporFraction: bestState.vaporFraction,
      x: bestState.x,
      y: bestState.y,
      U: bestState.U,
      V: bestState.V,
      phase: bestState.phase,
      converged: true,
      iterations,
    };
  }

  // Phase 2: Thermodynamically monotone nested fallback:
  // Inner loop solves V(T, P) = V_target for P; outer loop solves U(T, P*(T)) = U_target for T.
  let tLo = TMin;
  let tHi = TMax;
  let rLo = solvePForTargetVAtFixedT(components, eosComponents, z, tLo, V_target, PMin, PMax, model, ptOpts);
  let rHi = solvePForTargetVAtFixedT(components, eosComponents, z, tHi, V_target, PMin, PMax, model, ptOpts);

  let fLo = rLo.state.U - U_target;
  let fHi = rHi.state.U - U_target;

  // Narrow bracket around bestT if available
  const rMid0 = solvePForTargetVAtFixedT(components, eosComponents, z, bestT, V_target, PMin, PMax, model, ptOpts);
  const fMid0 = rMid0.state.U - U_target;
  const mNorm0 = Math.hypot(fMid0 / uScale, (rMid0.state.V - V_target) / vScale);
  if (mNorm0 < bestNorm) {
    bestNorm = mNorm0;
    bestP = rMid0.P;
    bestState = rMid0.state;
  }
  if (fLo * fMid0 <= 0) {
    tHi = bestT;
    rHi = rMid0;
    fHi = fMid0;
  } else if (fMid0 * fHi <= 0) {
    tLo = bestT;
    rLo = rMid0;
    fLo = fMid0;
  }

  let converged = bestNorm <= tol;
  const remIter = Math.max(10, maxIter - iterations);
  for (let iter = 1; iter <= remIter && !converged; iter++) {
    iterations++;
    let tNext = 0.5 * (tLo + tHi);
    if (fLo * fHi < 0 && Math.abs(fHi - fLo) > 1e-12) {
      const sec = tLo - (fLo * (tHi - tLo)) / (fHi - fLo);
      const margin = 0.05 * (tHi - tLo);
      if (sec > tLo + margin && sec < tHi - margin) {
        tNext = sec;
      }
    }

    const res = solvePForTargetVAtFixedT(components, eosComponents, z, tNext, V_target, PMin, PMax, model, ptOpts);
    const fNext = res.state.U - U_target;
    const cNorm = Math.hypot(fNext / uScale, (res.state.V - V_target) / vScale);
    if (cNorm < bestNorm) {
      bestNorm = cNorm;
      bestT = tNext;
      bestP = res.P;
      bestState = res.state;
    }

    if (cNorm <= tol) {
      converged = true;
      break;
    }

    if (fLo * fHi < 0) {
      if (fLo * fNext <= 0) {
        tHi = tNext;
        rHi = res;
        fHi = fNext;
      } else {
        tLo = tNext;
        rLo = res;
        fLo = fNext;
      }
    } else {
      if (Math.abs(fLo) < Math.abs(fHi)) {
        tHi = tNext;
        rHi = res;
        fHi = fNext;
      } else {
        tLo = tNext;
        rLo = res;
        fLo = fNext;
      }
    }

    if (tHi - tLo < 1e-6 * Math.max(1, tHi)) {
      converged = bestNorm <= tol * 10;
      break;
    }
  }

  return {
    T: bestT,
    P: bestP,
    vaporFraction: bestState.vaporFraction,
    x: bestState.x,
    y: bestState.y,
    U: bestState.U,
    V: bestState.V,
    phase: bestState.phase,
    converged,
    iterations,
  };
}
