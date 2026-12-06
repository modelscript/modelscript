// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — Advanced Chemical Thermodynamics & Multiphase Flash Solvers.
 *
 * Implements:
 *   1. Multicomponent UNIQUAC liquid activity coefficient model (combinatorial + residual)
 *   2. UNIFAC group-contribution activity coefficients (CH3, CH2, OH, H2O, ACH, CO, COOH)
 *   3. IAPWS-IF97 Industrial Formulation for Water & Steam (Regions 1, 2, and 4)
 *   4. Isobaric-Isenthalpic (PH) & Isobaric-Isentropic (PS) Flash solvers wrapping `solvePTFlash`
 *   5. Three-Phase Vapor-Liquid-Liquid Equilibrium (VLLE) Flash with Michelsen TPD stability
 */

import {
  antoineVaporPressure,
  computeNrtlActivity,
  solveCubicEos,
  solvePTFlash,
  type CubicEosComponent,
  type CubicEosType,
  type FlashComponent,
  type PTFlashOptions,
  type PTFlashResult,
} from "./thermo-flash.js";

const R_GAS = 8.314462618; // J / (mol * K)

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
// 1. Multicomponent UNIQUAC Activity Coefficient Model
// ─────────────────────────────────────────────────────────────────────────────

export interface UniquacOptions {
  /** Lattice coordination number z (default: 10). */
  readonly z?: number | undefined;
  /** Optional modified surface area parameters q'_i (defaults to q_i). */
  readonly qPrime?: readonly number[] | undefined;
  /** Set true if `tau` holds interaction energies (u_ij - u_jj) in J/mol instead of dimensionless tau_ij. */
  readonly isEnergyMatrix?: boolean | undefined;
}

/**
 * Multicomponent UNIQUAC liquid activity coefficients (gamma_i):
 *   ln(gamma_i) = ln(gamma_i^C) + ln(gamma_i^R)
 */
export function computeUniquacActivity(
  composition: readonly number[] | Float64Array,
  T: number,
  r: readonly number[],
  q: readonly number[],
  tau: readonly (readonly number[])[],
  opts?: UniquacOptions,
): Float64Array {
  if (T <= 0) throw new Error("Temperature T (K) must be positive.");
  const x = normalizeMoleFractions(composition);
  const n = x.length;
  if (r.length !== n || q.length !== n) {
    throw new Error(`UNIQUAC parameter lengths r (${r.length}), q (${q.length}) must match composition (${n}).`);
  }

  const z = opts?.z ?? 10;
  const qPrime = opts?.qPrime ?? q;
  if (qPrime.length !== n) {
    throw new Error(`UNIQUAC qPrime length (${qPrime.length}) must match composition (${n}).`);
  }

  let rBar = 0;
  let qBar = 0;
  let qPBar = 0;
  let xLBar = 0;
  const lVec = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const ri = r[i]!;
    const qi = q[i]!;
    const qpi = qPrime[i]!;
    if (ri <= 0 || qi <= 0 || qpi <= 0) {
      throw new Error(`UNIQUAC r, q, qPrime must be positive for component ${i}.`);
    }
    const li = 0.5 * z * (ri - qi) - (ri - 1);
    lVec[i] = li;
    rBar += x[i]! * ri;
    qBar += x[i]! * qi;
    qPBar += x[i]! * qpi;
    xLBar += x[i]! * li;
  }

  const thetaPrime = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    thetaPrime[i] = (x[i]! * qPrime[i]!) / qPBar;
  }

  const tauMat: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(1));
  const isEnergy = opts?.isEnergyMatrix ?? false;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const raw = tau[i]?.[j] ?? (isEnergy ? 0 : 1);
      tauMat[i]![j] = isEnergy ? Math.exp(-raw / (R_GAS * T)) : raw;
    }
  }

  // S_j = sum_k theta'_k * tau_{kj}
  const S = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    let s = 0;
    for (let k = 0; k < n; k++) {
      s += thetaPrime[k]! * tauMat[k]![j]!;
    }
    S[j] = Math.max(1e-30, s);
  }

  const gamma = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const phiOverX = r[i]! / rBar;
    const thetaOverPhi = (q[i]! * rBar) / (r[i]! * qBar);
    const lnGammaC = Math.log(phiOverX) + 0.5 * z * q[i]! * Math.log(thetaOverPhi) + lVec[i]! - phiOverX * xLBar;

    let sumJ = 0;
    for (let j = 0; j < n; j++) {
      sumJ += (thetaPrime[j]! * tauMat[i]![j]!) / S[j]!;
    }
    const lnGammaR = qPrime[i]! * (1 - Math.log(S[i]!) - sumJ);
    gamma[i] = Math.exp(Math.max(-50, Math.min(50, lnGammaC + lnGammaR)));
  }

  return gamma;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. UNIFAC Group-Contribution Activity Coefficient Model
// ─────────────────────────────────────────────────────────────────────────────

interface UnifacSubgroupDef {
  readonly mainGroup: string;
  readonly R: number;
  readonly Q: number;
}

const UNIFAC_SUBGROUPS: Record<string, UnifacSubgroupDef> = {
  // Alkane main group (CH2)
  CH3: { mainGroup: "CH2", R: 0.9011, Q: 0.848 },
  CH2: { mainGroup: "CH2", R: 0.6744, Q: 0.54 },
  CH: { mainGroup: "CH2", R: 0.4469, Q: 0.228 },
  C: { mainGroup: "CH2", R: 0.2195, Q: 0.0 },
  // Aromatic carbon main group (ACH)
  ACH: { mainGroup: "ACH", R: 0.5313, Q: 0.4 },
  AC: { mainGroup: "ACH", R: 0.3652, Q: 0.12 },
  // Alcohol hydroxyl main group (OH)
  OH: { mainGroup: "OH", R: 1.0, Q: 1.2 },
  // Water main group (H2O)
  H2O: { mainGroup: "H2O", R: 0.92, Q: 1.4 },
  // Ketone main group (CO)
  CH3CO: { mainGroup: "CO", R: 1.6724, Q: 1.488 },
  CH2CO: { mainGroup: "CO", R: 1.4457, Q: 1.18 },
  CO: { mainGroup: "CO", R: 0.7713, Q: 0.64 },
  // Carboxylic acid main group (COOH)
  COOH: { mainGroup: "COOH", R: 1.3013, Q: 1.224 },
  HCOOH: { mainGroup: "COOH", R: 1.528, Q: 1.532 },
};

const UNIFAC_SUBGROUP_ALIASES: Record<string, string> = {
  "-CH3": "CH3",
  "-CH2-": "CH2",
  ">CH-": "CH",
  ">C<": "C",
  "=CH-(ring)": "ACH",
  "=C<(ring)": "AC",
  "-OH": "OH",
  "-OH(alcohol)": "OH",
  ">C=O": "CO",
  ">C=O(non-ring)": "CO",
  "-COOH": "COOH",
};

/** Original UNIFAC (Hansen et al. 1991) main-group interaction parameters a_{mn} in Kelvin. */
const UNIFAC_INTERACTIONS: Record<string, Record<string, number>> = {
  CH2: { CH2: 0, ACH: 61.13, OH: 986.5, H2O: 1318.0, CO: 476.4, COOH: 663.5 },
  ACH: { CH2: -11.12, ACH: 0, OH: 636.1, H2O: 903.8, CO: 25.77, COOH: 537.4 },
  OH: { CH2: 156.4, ACH: 89.6, OH: 0, H2O: 353.5, CO: 84.0, COOH: 199.0 },
  H2O: { CH2: 300.0, ACH: 362.3, OH: -229.1, H2O: 0, CO: -195.4, COOH: -14.09 },
  CO: { CH2: 26.76, ACH: 140.1, OH: 164.5, H2O: 472.5, CO: 0, COOH: 669.4 },
  COOH: { CH2: 315.3, ACH: 62.32, OH: -151.0, H2O: -66.17, CO: -297.8, COOH: 0 },
};

function resolveUnifacSubgroup(name: string): { key: string; def: UnifacSubgroupDef } {
  const canonical = UNIFAC_SUBGROUPS[name] ? name : (UNIFAC_SUBGROUP_ALIASES[name] ?? name);
  const def = UNIFAC_SUBGROUPS[canonical];
  if (!def) {
    throw new Error(`Unknown UNIFAC subgroup '${name}'.`);
  }
  return { key: canonical, def };
}

function evalGroupLnGamma(groupCounts: Float64Array, Q: Float64Array, psi: number[][]): Float64Array {
  const mCount = groupCounts.length;
  let totalGroups = 0;
  for (let m = 0; m < mCount; m++) totalGroups += groupCounts[m]!;

  const theta = new Float64Array(mCount);
  let sumQX = 0;
  for (let m = 0; m < mCount; m++) {
    const xm = totalGroups > 0 ? groupCounts[m]! / totalGroups : 0;
    sumQX += Q[m]! * xm;
  }
  for (let m = 0; m < mCount; m++) {
    const xm = totalGroups > 0 ? groupCounts[m]! / totalGroups : 0;
    theta[m] = sumQX > 0 ? (Q[m]! * xm) / sumQX : 0;
  }

  // denom[m] = sum_n theta[n] * psi[n][m]
  const denom = new Float64Array(mCount);
  for (let m = 0; m < mCount; m++) {
    let s = 0;
    for (let n = 0; n < mCount; n++) {
      s += theta[n]! * psi[n]![m]!;
    }
    denom[m] = Math.max(1e-30, s);
  }

  const lnGamma = new Float64Array(mCount);
  for (let k = 0; k < mCount; k++) {
    let sumM = 0;
    for (let m = 0; m < mCount; m++) {
      sumM += (theta[m]! * psi[k]![m]!) / denom[m]!;
    }
    lnGamma[k] = Q[k]! * (1 - Math.log(denom[k]!) - sumM);
  }
  return lnGamma;
}

/**
 * UNIFAC group-contribution activity coefficients (gamma_i) supporting canonical subgroups
 * across `CH3`, `CH2`, `OH`, `H2O`, `ACH`, `CO` (`CH3CO`/`CH2CO`/`CO`), and `COOH`.
 */
export function computeUnifacActivity(
  composition: readonly number[] | Float64Array,
  T: number,
  subgroups: readonly Readonly<Record<string, number>>[],
): Float64Array {
  if (T <= 0) throw new Error("Temperature T (K) must be positive.");
  const x = normalizeMoleFractions(composition);
  const nComp = x.length;
  if (subgroups.length !== nComp) {
    throw new Error(`Subgroups array length (${subgroups.length}) must match composition (${nComp}).`);
  }

  const activeGroups: string[] = [];
  const groupIdx = new Map<string, number>();
  const compGroups: Array<Array<{ gIdx: number; nu: number }>> = [];
  const r = new Float64Array(nComp);
  const q = new Float64Array(nComp);

  for (let i = 0; i < nComp; i++) {
    const entries: Array<{ gIdx: number; nu: number }> = [];
    let ri = 0;
    let qi = 0;
    for (const [rawKey, count] of Object.entries(subgroups[i]!)) {
      if (!count || count <= 0) continue;
      const { key, def } = resolveUnifacSubgroup(rawKey);
      let idx = groupIdx.get(key);
      if (idx === undefined) {
        idx = activeGroups.length;
        groupIdx.set(key, idx);
        activeGroups.push(key);
      }
      entries.push({ gIdx: idx, nu: count });
      ri += count * def.R;
      qi += count * def.Q;
    }
    if (ri <= 0 || qi <= 0) {
      throw new Error(`Component ${i} must define at least one valid UNIFAC subgroup with positive R and Q.`);
    }
    compGroups.push(entries);
    r[i] = ri;
    q[i] = qi;
  }

  const nGroups = activeGroups.length;
  const Qvec = new Float64Array(nGroups);
  const mainGroups: string[] = new Array(nGroups);
  for (let g = 0; g < nGroups; g++) {
    const def = UNIFAC_SUBGROUPS[activeGroups[g]!]!;
    Qvec[g] = def.Q;
    mainGroups[g] = def.mainGroup;
  }

  const psi: number[][] = Array.from({ length: nGroups }, () => new Array<number>(nGroups).fill(1));
  for (let m = 0; m < nGroups; m++) {
    const gm = mainGroups[m]!;
    for (let n = 0; n < nGroups; n++) {
      const gn = mainGroups[n]!;
      const amn = UNIFAC_INTERACTIONS[gm]?.[gn] ?? 0;
      psi[m]![n] = Math.exp(-amn / T);
    }
  }

  // Combinatorial contribution (identical to UNIQUAC combinatorial with z = 10)
  const zCoord = 10;
  let rBar = 0;
  let qBar = 0;
  let xLBar = 0;
  const lVec = new Float64Array(nComp);
  for (let i = 0; i < nComp; i++) {
    const li = 0.5 * zCoord * (r[i]! - q[i]!) - (r[i]! - 1);
    lVec[i] = li;
    rBar += x[i]! * r[i]!;
    qBar += x[i]! * q[i]!;
    xLBar += x[i]! * li;
  }

  // Mixture group counts
  const mixCounts = new Float64Array(nGroups);
  for (let i = 0; i < nComp; i++) {
    for (const { gIdx, nu } of compGroups[i]!) {
      mixCounts[gIdx] = mixCounts[gIdx]! + x[i]! * nu;
    }
  }
  const lnGammaMix = evalGroupLnGamma(mixCounts, Qvec, psi);

  const gamma = new Float64Array(nComp);
  for (let i = 0; i < nComp; i++) {
    const phiOverX = r[i]! / rBar;
    const thetaOverPhi = (q[i]! * rBar) / (r[i]! * qBar);
    const lnGammaC = Math.log(phiOverX) + 0.5 * zCoord * q[i]! * Math.log(thetaOverPhi) + lVec[i]! - phiOverX * xLBar;

    const pureCounts = new Float64Array(nGroups);
    for (const { gIdx, nu } of compGroups[i]!) {
      pureCounts[gIdx] = nu;
    }
    const lnGammaPure = evalGroupLnGamma(pureCounts, Qvec, psi);

    let lnGammaR = 0;
    for (const { gIdx, nu } of compGroups[i]!) {
      lnGammaR += nu * (lnGammaMix[gIdx]! - lnGammaPure[gIdx]!);
    }

    gamma[i] = Math.exp(Math.max(-50, Math.min(50, lnGammaC + lnGammaR)));
  }

  return gamma;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. IAPWS-IF97 Industrial Formulation for Water & Steam
// ─────────────────────────────────────────────────────────────────────────────

const IF97_R = 461.526; // J / (kg * K)
const IF97_TC = 647.096; // K

const IF97_R4_N = [
  0.11670521452767e4, -0.72421316703206e6, -0.17073846940092e2, 0.1202082470247e5, -0.32325550322333e7,
  0.1491510861353e2, -0.48232657361591e4, 0.40511340542057e6, -0.23855557567849, 0.65017534844798e3,
] as const;

const IF97_R1_TERMS: ReadonlyArray<readonly [number, number, number]> = [
  [0, -2, 0.14632971213167],
  [0, -1, -0.84548187169114],
  [0, 0, -0.3756360367204e1],
  [0, 1, 0.33855169168385e1],
  [0, 2, -0.95791963387872],
  [0, 3, 0.15772038513228],
  [0, 4, -0.16616417199501e-1],
  [0, 5, 0.81214629983568e-3],
  [1, -9, 0.28319080123804e-3],
  [1, -7, -0.60706301565874e-3],
  [1, -1, -0.18990068218419e-1],
  [1, 0, -0.32529748770505e-1],
  [1, 1, -0.21841717175414e-1],
  [1, 3, -0.5283835796993e-4],
  [2, -3, -0.47184321073267e-3],
  [2, 0, -0.30001780793026e-3],
  [2, 1, 0.47661393906987e-4],
  [2, 3, -0.44141845330846e-5],
  [2, 17, -0.72694996297594e-15],
  [3, -4, -0.31679644845054e-4],
  [3, 0, -0.28270797985312e-5],
  [3, 6, -0.85205128120103e-9],
  [4, -5, -0.22425281908e-5],
  [4, -2, -0.65171222895601e-6],
  [4, 10, -0.14341729937924e-12],
  [5, -8, -0.40516996860117e-6],
  [8, -11, -0.12734301741641e-8],
  [8, -6, -0.17424871230634e-9],
  [21, -29, -0.68762131295531e-18],
  [23, -31, 0.14478307828521e-19],
  [29, -38, 0.26335781662795e-22],
  [30, -39, -0.11947622640071e-22],
  [31, -40, 0.18228094581404e-23],
  [32, -41, -0.93537087292458e-25],
];

const IF97_R2_IDEAL: ReadonlyArray<readonly [number, number]> = [
  [0, -0.96927686500217e1],
  [1, 0.10086655968018e2],
  [-5, -0.5608791128302e-2],
  [-4, 0.71452738081455e-1],
  [-3, -0.40710498223928],
  [-2, 0.14240819171444e1],
  [-1, -0.4383951131945e1],
  [2, -0.28408632460772],
  [3, 0.21268463753307e-1],
];

const IF97_R2_RESIDUAL: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, -0.17731742473213e-2],
  [1, 1, -0.17834862292358e-1],
  [1, 2, -0.45996013696365e-1],
  [1, 3, -0.57581259083432e-1],
  [1, 6, -0.5032527872793e-1],
  [2, 1, -0.33032641670203e-4],
  [2, 2, -0.18948987516315e-3],
  [2, 4, -0.39392777243355e-2],
  [2, 7, -0.43797295650573e-1],
  [2, 36, -0.26674547914087e-4],
  [3, 0, 0.20481737692309e-7],
  [3, 1, 0.43870667284435e-6],
  [3, 3, -0.3227767723857e-4],
  [3, 6, -0.15033924542148e-2],
  [3, 35, -0.40668253562649e-1],
  [4, 1, -0.78847309559367e-9],
  [4, 2, 0.12790717852285e-7],
  [4, 3, 0.48225372718507e-6],
  [5, 7, 0.22922076337661e-5],
  [6, 3, -0.16714766451061e-10],
  [6, 16, -0.21171472321355e-2],
  [6, 35, -0.23895741934104e2],
  [7, 0, -0.5905956432427e-17],
  [7, 11, -0.12621808899101e-5],
  [7, 25, -0.38946842435739e-1],
  [8, 8, 0.11256211360459e-10],
  [8, 36, -0.82311340897998e1],
  [9, 13, 0.19809712802088e-7],
  [10, 4, 0.10406965210174e-18],
  [10, 10, -0.10234747095929e-12],
  [10, 14, -0.10018179379511e-8],
  [16, 29, -0.80882908646985e-10],
  [16, 50, 0.10693031879409],
  [18, 57, -0.33662250574171],
  [20, 20, 0.89185845355421e-24],
  [20, 35, 0.30629316876232e-12],
  [20, 48, -0.42002467698208e-5],
  [21, 21, -0.59056029685639e-25],
  [22, 53, 0.37826947613457e-5],
  [23, 39, -0.12768608934681e-14],
  [24, 26, 0.73087610595061e-28],
  [24, 40, 0.55414715350778e-16],
  [24, 58, -0.9436970724121e-6],
];

function if97SaturationPressure(T: number): number {
  const n = IF97_R4_N;
  const theta = T + n[8]! / (T - n[9]!);
  const A = theta * theta + n[0]! * theta + n[1]!;
  const B = n[2]! * theta * theta + n[3]! * theta + n[4]!;
  const C = n[5]! * theta * theta + n[6]! * theta + n[7]!;
  const disc = Math.max(0, B * B - 4 * A * C);
  const ratio = (2 * C) / (-B + Math.sqrt(disc));
  return Math.pow(ratio, 4) * 1e6;
}

function if97Boundary23Pressure(T: number): number {
  const n1 = 0.34805185628969e3;
  const n2 = -0.11671859879975e1;
  const n3 = 0.10192970039326e-2;
  return (n1 + n2 * T + n3 * T * T) * 1e6;
}

function evalIf97Region1(T: number, P: number): { density: number; specificEnthalpy: number; specificEntropy: number } {
  const pi = P / 16.53e6;
  const tau = 1386 / T;
  const a = 7.1 - pi;
  const b = tau - 1.222;

  let gamma = 0;
  let gammaPi = 0;
  let gammaTau = 0;
  for (let k = 0; k < IF97_R1_TERMS.length; k++) {
    const [I, J, n] = IF97_R1_TERMS[k]!;
    const aPow = Math.pow(a, I);
    const bPow = Math.pow(b, J);
    gamma += n * aPow * bPow;
    if (I !== 0) gammaPi += -n * I * Math.pow(a, I - 1) * bPow;
    if (J !== 0) gammaTau += n * aPow * J * Math.pow(b, J - 1);
  }

  const v = ((IF97_R * T) / P) * pi * gammaPi;
  const h = IF97_R * T * tau * gammaTau;
  const s = IF97_R * (tau * gammaTau - gamma);
  return {
    density: 1 / v,
    specificEnthalpy: h,
    specificEntropy: s,
  };
}

function evalIf97Region2(T: number, P: number): { density: number; specificEnthalpy: number; specificEntropy: number } {
  const pi = P / 1e6;
  const tau = 540 / T;

  let gamma0 = Math.log(pi);
  const gamma0Pi = 1 / pi;
  let gamma0Tau = 0;
  for (let k = 0; k < IF97_R2_IDEAL.length; k++) {
    const [J, n] = IF97_R2_IDEAL[k]!;
    gamma0 += n * Math.pow(tau, J);
    if (J !== 0) gamma0Tau += n * J * Math.pow(tau, J - 1);
  }

  const tm = tau - 0.5;
  let gammaR = 0;
  let gammaRPi = 0;
  let gammaRTau = 0;
  for (let k = 0; k < IF97_R2_RESIDUAL.length; k++) {
    const [I, J, n] = IF97_R2_RESIDUAL[k]!;
    const piPow = Math.pow(pi, I);
    const tmPow = Math.pow(tm, J);
    gammaR += n * piPow * tmPow;
    gammaRPi += n * I * Math.pow(pi, I - 1) * tmPow;
    if (J !== 0) gammaRTau += n * piPow * J * Math.pow(tm, J - 1);
  }

  const v = ((IF97_R * T) / P) * pi * (gamma0Pi + gammaRPi);
  const h = IF97_R * T * tau * (gamma0Tau + gammaRTau);
  const s = IF97_R * (tau * (gamma0Tau + gammaRTau) - (gamma0 + gammaR));
  return {
    density: 1 / v,
    specificEnthalpy: h,
    specificEntropy: s,
  };
}

export interface IapwsIf97Result {
  readonly region: 1 | 2 | 4;
  /** Mass density (kg / m^3). */
  readonly density: number;
  /** Specific enthalpy (J / kg). */
  readonly specificEnthalpy: number;
  /** Specific entropy (J / (kg * K)). */
  readonly specificEntropy: number;
  /** Saturation pressure at T (Pa); NaN above Tc = 647.096 K. */
  readonly saturationPressure: number;
}

export interface IapwsIf97Options {
  /** Vapor quality x in [0, 1] when on the Region 4 saturation line (default: 0, saturated liquid). */
  readonly quality?: number | undefined;
}

/**
 * Computes IAPWS-IF97 water/steam properties for Region 4 (saturation pressure),
 * Region 1 (compressed liquid), and Region 2 (superheated vapor).
 *
 * @param T Temperature in Kelvin (K)
 * @param P Pressure in Pascals (Pa)
 */
export function computeIapwsIf97Water(T: number, P: number, opts?: IapwsIf97Options): IapwsIf97Result {
  if (T < 273.15 || T > 1073.15) {
    throw new Error(`IAPWS-IF97 temperature T=${T} K out of supported range [273.15, 1073.15] K.`);
  }
  if (P <= 0 || P > 100e6) {
    throw new Error(`IAPWS-IF97 pressure P=${P} Pa out of supported range (0, 1e8] Pa.`);
  }

  const saturationPressure = T <= IF97_TC ? if97SaturationPressure(T) : Number.NaN;

  // Region 4 saturation check (within 1e-6 relative pressure tolerance)
  if (T <= IF97_TC && Math.abs(P - saturationPressure) / saturationPressure <= 1e-6) {
    const x = Math.max(0, Math.min(1, opts?.quality ?? 0));
    const liq = evalIf97Region1(Math.min(T, 623.15), saturationPressure);
    const vap = evalIf97Region2(T, saturationPressure);
    const v = (1 - x) / liq.density + x / vap.density;
    return {
      region: 4,
      density: 1 / v,
      specificEnthalpy: (1 - x) * liq.specificEnthalpy + x * vap.specificEnthalpy,
      specificEntropy: (1 - x) * liq.specificEntropy + x * vap.specificEntropy,
      saturationPressure,
    };
  }

  // Region 1 vs Region 2 boundary
  const isRegion1 = T <= 623.15 ? P >= saturationPressure : T <= IF97_TC && P >= if97Boundary23Pressure(T);

  if (isRegion1) {
    const props = evalIf97Region1(Math.min(T, 623.15), P);
    return {
      region: 1,
      ...props,
      saturationPressure,
    };
  }

  const props = evalIf97Region2(T, P);
  return {
    region: 2,
    ...props,
    saturationPressure,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Isobaric-Isenthalpic (PH) & Isobaric-Isentropic (PS) Flash Solvers
// ─────────────────────────────────────────────────────────────────────────────

export interface ThermalFlashComponent extends FlashComponent {
  /** Ideal-gas Cp polynomial coefficients [a0, a1, a2, a3] in J/(mol*K) for Cp(T) = sum a_k T^k. */
  readonly cpCoeffs?: readonly [number, number, number, number] | undefined;
  /** Reference ideal-gas enthalpy at T_ref (J/mol, default: 0). */
  readonly H_ig_ref?: number | undefined;
  /** Reference ideal-gas entropy at (T_ref, P_ref) (J/(mol*K), default: 0). */
  readonly S_ig_ref?: number | undefined;
  /** Reference temperature (K, default: 298.15). */
  readonly T_ref?: number | undefined;
  /** Reference pressure (Pa, default: 101325). */
  readonly P_ref?: number | undefined;
  /** Molar enthalpy of vaporization (J/mol) used for non-EOS activity models. */
  readonly dH_vap?: number | undefined;
}

export interface ThermalFlashOptions extends PTFlashOptions {
  /** Minimum search temperature (K, default: 100). */
  readonly TMin?: number | undefined;
  /** Maximum search temperature (K, default: 1500). */
  readonly TMax?: number | undefined;
  /** Optional initial temperature guess (K). */
  readonly TInitial?: number | undefined;
  /** Maximum outer temperature iterations (default: 80). */
  readonly maxOuterIterations?: number | undefined;
  /** Relative/scaled outer convergence tolerance (default: 1e-6). */
  readonly outerTolerance?: number | undefined;
}

export interface ThermalFlashResult extends PTFlashResult {
  /** Converged equilibrium temperature (K). */
  readonly T: number;
  /** Mixture molar enthalpy (J/mol). */
  readonly enthalpy: number;
  /** Mixture molar entropy (J/(mol*K)). */
  readonly entropy: number;
  /** Outer temperature solver iterations. */
  readonly outerIterations: number;
}

function getCpCoeffs(comp: ThermalFlashComponent): readonly [number, number, number, number] {
  return comp.cpCoeffs ?? [3.5 * R_GAS, 0, 0, 0];
}

function idealGasEnthalpy(comp: ThermalFlashComponent, T: number): number {
  const [a0, a1, a2, a3] = getCpCoeffs(comp);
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

function idealGasEntropy(comp: ThermalFlashComponent, T: number, P: number): number {
  const [a0, a1, a2, a3] = getCpCoeffs(comp);
  const Tref = comp.T_ref ?? 298.15;
  const Pref = comp.P_ref ?? 101325;
  const sref = comp.S_ig_ref ?? 0;
  return (
    sref +
    a0 * Math.log(T / Tref) +
    a1 * (T - Tref) +
    0.5 * a2 * (T * T - Tref * Tref) +
    (1 / 3) * a3 * (T * T * T - Tref * Tref * Tref) -
    R_GAS * Math.log(P / Pref)
  );
}

function estimateDeltaHVap(comp: ThermalFlashComponent, T: number): number {
  if (comp.dH_vap !== undefined) return comp.dH_vap;
  if (comp.antoine !== undefined) {
    const denom = Math.max(10, T + comp.antoine.C);
    const scale = comp.antoine.base === "e" ? 1 : Math.LN10;
    return Math.max(5000, R_GAS * scale * comp.antoine.B * ((T * T) / (denom * denom)));
  }
  if (comp.Tc !== undefined) {
    return 10 * R_GAS * (0.7 * comp.Tc);
  }
  return 30000;
}

function computeCubicDepartureEntropy(
  eos: CubicEosType,
  components: readonly CubicEosComponent[],
  composition: Float64Array,
  T: number,
  P: number,
  Z: number,
  kij?: readonly (readonly number[])[],
): number {
  const eosRes = solveCubicEos(eos, components, composition, T, P, kij);
  const G_dep =
    R_GAS *
    T *
    Array.from(composition).reduce((acc, xi, i) => {
      const phi = Z <= eosRes.Z_L + 1e-12 ? eosRes.phiL[i]! : eosRes.phiV[i]!;
      return acc + xi * Math.log(Math.max(1e-30, phi));
    }, 0);
  const H_dep = Z <= eosRes.Z_L + 1e-12 ? eosRes.H_depL : eosRes.H_depV;
  return (H_dep - G_dep) / T;
}

function evaluateThermalFlashState(
  components: readonly ThermalFlashComponent[],
  z: Float64Array,
  T: number,
  P: number,
  opts?: PTFlashOptions,
): { flash: PTFlashResult; enthalpy: number; entropy: number; H_L: number; H_V: number; S_L: number; S_V: number } {
  const flash = solvePTFlash(components, z, T, P, opts);
  const n = components.length;

  const model =
    opts?.model ??
    (opts?.tau && opts?.alpha
      ? "NRTL"
      : opts?.lambda
        ? "Wilson"
        : components.every((c) => c.Tc !== undefined && c.Pc !== undefined && c.omega !== undefined)
          ? "PR"
          : "ideal");
  const isEos = model === "PR" || model === "SRK";

  const mixEnthalpyIg = (compVec: Float64Array): number => {
    let h = 0;
    for (let i = 0; i < n; i++) h += compVec[i]! * idealGasEnthalpy(components[i]!, T);
    return h;
  };

  const mixEntropyIg = (compVec: Float64Array): number => {
    let s = 0;
    for (let i = 0; i < n; i++) {
      const xi = compVec[i]!;
      if (xi > 1e-16) {
        s += xi * (idealGasEntropy(components[i]!, T, P) - R_GAS * Math.log(xi));
      }
    }
    return s;
  };

  let H_L = mixEnthalpyIg(flash.x);
  let H_V = mixEnthalpyIg(flash.y);
  let S_L = mixEntropyIg(flash.x);
  let S_V = mixEntropyIg(flash.y);

  if (isEos) {
    const eosComps: CubicEosComponent[] = components.map((c) => ({
      name: c.name,
      Tc: c.Tc!,
      Pc: c.Pc!,
      omega: c.omega!,
    }));
    const eosL = solveCubicEos(model, eosComps, flash.x, T, P, opts?.kij);
    const eosV = solveCubicEos(model, eosComps, flash.y, T, P, opts?.kij);
    H_L += eosL.H_depL;
    H_V += eosV.H_depV;
    S_L += computeCubicDepartureEntropy(model, eosComps, flash.x, T, P, eosL.Z_L, opts?.kij);
    S_V += computeCubicDepartureEntropy(model, eosComps, flash.y, T, P, eosV.Z_V, opts?.kij);
  } else {
    let dHvapMix = 0;
    let dSvapMix = 0;
    for (let i = 0; i < n; i++) {
      const dH = estimateDeltaHVap(components[i]!, T);
      dHvapMix += flash.x[i]! * dH;
      dSvapMix += (flash.x[i]! * dH) / T;
    }
    H_L -= dHvapMix;
    S_L -= dSvapMix;
  }

  const beta = flash.vaporFraction;
  const enthalpy = (1 - beta) * H_L + beta * H_V;
  const entropy = (1 - beta) * S_L + beta * S_V;
  return { flash, enthalpy, entropy, H_L, H_V, S_L, S_V };
}

function solveOuterTemperatureFlash(
  components: readonly ThermalFlashComponent[],
  feedZ: readonly number[] | Float64Array,
  targetValue: number,
  P: number,
  mode: "H" | "S",
  opts?: ThermalFlashOptions,
): ThermalFlashResult {
  if (P <= 0) throw new Error("Pressure P (Pa) must be positive.");
  const n = components.length;
  if (feedZ.length !== n) {
    throw new Error(`Component count (${n}) does not match feed length (${feedZ.length}).`);
  }
  const z = normalizeMoleFractions(feedZ);
  const TMin = opts?.TMin ?? 100;
  const TMax = opts?.TMax ?? 1500;
  const maxOuter = opts?.maxOuterIterations ?? 80;
  const tol = opts?.outerTolerance ?? 1e-6;
  const scaleTol = Math.max(1.0, Math.abs(targetValue)) * tol;

  const evalResidual = (T: number) => {
    const st = evaluateThermalFlashState(components, z, T, P, opts);
    const val = mode === "H" ? st.enthalpy : st.entropy;
    return { ...st, f: val - targetValue, val };
  };

  let a = TMin;
  let b = TMax;
  if (opts?.TInitial !== undefined) {
    const t0 = Math.max(TMin, Math.min(TMax, opts.TInitial));
    const s0 = evalResidual(t0);
    if (Math.abs(s0.f) <= scaleTol) {
      return {
        ...s0.flash,
        T: t0,
        enthalpy: s0.enthalpy,
        entropy: s0.entropy,
        outerIterations: 1,
      };
    }
    if (s0.f < 0) a = t0;
    else b = t0;
  }

  let sa = evalResidual(a);
  let sb = evalResidual(b);
  let outerIterations = 2;

  if (Math.abs(sa.f) <= scaleTol) {
    return { ...sa.flash, T: a, enthalpy: sa.enthalpy, entropy: sa.entropy, outerIterations };
  }
  if (Math.abs(sb.f) <= scaleTol) {
    return { ...sb.flash, T: b, enthalpy: sb.enthalpy, entropy: sb.entropy, outerIterations };
  }

  if (sa.f * sb.f > 0) {
    // Expand bounds if possible
    const origA = TMin;
    const origB = TMax;
    if (a !== origA) {
      a = origA;
      sa = evalResidual(a);
      outerIterations++;
    }
    if (sa.f * sb.f > 0 && b !== origB) {
      b = origB;
      sb = evalResidual(b);
      outerIterations++;
    }
  }

  // Hybrid Brent / Secant + Bisection
  let c = a;
  let sc = sa;
  let best = Math.abs(sa.f) < Math.abs(sb.f) ? { T: a, st: sa } : { T: b, st: sb };
  let converged = false;

  for (let iter = 1; iter <= maxOuter; iter++) {
    outerIterations++;
    if (Math.abs(best.st.f) <= scaleTol) {
      converged = true;
      break;
    }

    // Secant step between b and c, safeguarded inside (a, b)
    let tNext = 0.5 * (a + b);
    const denom = sb.f - sc.f;
    if (Math.abs(denom) > 1e-14 && sa.f * sb.f < 0) {
      const sec = b - (sb.f * (b - c)) / denom;
      const margin = 0.05 * (b - a);
      if (sec > a + margin && sec < b - margin) {
        tNext = sec;
      }
    }

    const sNext = evalResidual(tNext);
    if (Math.abs(sNext.f) < Math.abs(best.st.f)) {
      best = { T: tNext, st: sNext };
    }
    if (Math.abs(sNext.f) <= scaleTol) {
      best = { T: tNext, st: sNext };
      converged = true;
      break;
    }

    if (sa.f * sb.f < 0) {
      c = b;
      sc = sb;
      if (sa.f * sNext.f < 0) {
        b = tNext;
        sb = sNext;
      } else {
        a = tNext;
        sa = sNext;
      }
    } else {
      // Out-of-bracket fallback: move closer endpoint
      if (Math.abs(sa.f) < Math.abs(sb.f)) {
        b = tNext;
        sb = sNext;
      } else {
        a = tNext;
        sa = sNext;
      }
    }

    if (Math.abs(b - a) < 1e-7 * Math.max(1, Math.abs(b))) {
      // Check for pure-component phase-transition discontinuity at boiling point
      if (sa.f < 0 && sb.f > 0) {
        const lowProp = mode === "H" ? sa.H_L : sa.S_L;
        const highProp = mode === "H" ? sb.H_V : sb.S_V;
        if (highProp > lowProp + 1e-6 && targetValue >= lowProp && targetValue <= highProp) {
          const betaSat = Math.max(0, Math.min(1, (targetValue - lowProp) / (highProp - lowProp)));
          const tMid = 0.5 * (a + b);
          return {
            vaporFraction: betaSat,
            x: new Float64Array(z),
            y: new Float64Array(z),
            K: sa.flash.K,
            converged: true,
            iterations: sa.flash.iterations,
            phase: betaSat <= 1e-9 ? "liquid" : betaSat >= 1 - 1e-9 ? "vapor" : "two-phase",
            T: tMid,
            enthalpy: (1 - betaSat) * sa.H_L + betaSat * sb.H_V,
            entropy: (1 - betaSat) * sa.S_L + betaSat * sb.S_V,
            outerIterations,
          };
        }
      }
      converged = Math.abs(best.st.f) <= scaleTol * 10;
      break;
    }
  }

  return {
    ...best.st.flash,
    converged: converged && best.st.flash.converged,
    T: best.T,
    enthalpy: best.st.enthalpy,
    entropy: best.st.entropy,
    outerIterations,
  };
}

/**
 * Isobaric-Isenthalpic (PH) flash solver using bracketed Brent/secant-bisection
 * outer temperature iteration wrapping `solvePTFlash`.
 */
export function solvePHFlash(
  components: readonly ThermalFlashComponent[],
  feedZ: readonly number[] | Float64Array,
  H_target: number,
  P: number,
  opts?: ThermalFlashOptions,
): ThermalFlashResult {
  return solveOuterTemperatureFlash(components, feedZ, H_target, P, "H", opts);
}

/**
 * Isobaric-Isentropic (PS) flash solver using bracketed Brent/secant-bisection
 * outer temperature iteration wrapping `solvePTFlash`.
 */
export function solvePSFlash(
  components: readonly ThermalFlashComponent[],
  feedZ: readonly number[] | Float64Array,
  S_target: number,
  P: number,
  opts?: ThermalFlashOptions,
): ThermalFlashResult {
  return solveOuterTemperatureFlash(components, feedZ, S_target, P, "S", opts);
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Three-Phase Vapor-Liquid-Liquid Equilibrium (VLLE) Flash Solver
// ─────────────────────────────────────────────────────────────────────────────

export interface VLLEFlashOptions {
  readonly model?: "NRTL" | "UNIQUAC" | "UNIFAC" | "PR" | "SRK" | undefined;
  readonly tau?: readonly (readonly number[])[] | undefined;
  readonly alpha?: readonly (readonly number[])[] | undefined;
  readonly r?: readonly number[] | undefined;
  readonly q?: readonly number[] | undefined;
  readonly uniquacOpts?: UniquacOptions | undefined;
  readonly subgroups?: readonly Readonly<Record<string, number>>[] | undefined;
  readonly kij?: readonly (readonly number[])[] | undefined;
  readonly maxIterations?: number | undefined;
  readonly tolerance?: number | undefined;
}

export interface VLLEFlashResult {
  readonly vaporFraction: number;
  readonly liquid1Fraction: number;
  readonly liquid2Fraction: number;
  readonly x1: Float64Array;
  readonly x2: Float64Array;
  readonly y: Float64Array;
  readonly phase: "VLLE" | "LLE" | "VLE" | "liquid" | "vapor";
  readonly converged: boolean;
  readonly iterations: number;
}

function getPsatVlle(comp: FlashComponent, T: number): number {
  if (comp.Psat !== undefined) return comp.Psat;
  if (comp.antoine !== undefined) {
    return antoineVaporPressure(comp.antoine.A, comp.antoine.B, comp.antoine.C, T, {
      base: comp.antoine.base,
    });
  }
  if (comp.Tc !== undefined && comp.Pc !== undefined && comp.omega !== undefined) {
    return comp.Pc * Math.exp(5.373 * (1 + comp.omega) * (1 - comp.Tc / T));
  }
  throw new Error("VLLE component must provide either antoine, Psat, or (Tc, Pc, omega).");
}

function projectToPhaseSimplex(b2: number, bV: number): [number, number] {
  let u = Math.max(0, b2);
  let v = Math.max(0, bV);
  if (u + v > 1) {
    const excess = (u + v - 1) * 0.5;
    u = Math.max(0, u - excess);
    v = Math.max(0, v - excess);
    if (u + v > 1) {
      const s = u + v;
      u /= s;
      v /= s;
    }
  }
  return [u, v];
}

/**
 * Solves the 3-phase Rachford-Rice dual convex minimization over the phase-fraction simplex
 * { beta2 >= 0, betaV >= 0, beta2 + betaV <= 1 } via damped projected Newton.
 */
function solveThreePhaseRachfordRice(
  z: Float64Array,
  K_L2: Float64Array,
  K_V: Float64Array,
  initBeta2 = 0.25,
  initBetaV = 0.25,
): { beta1: number; beta2: number; betaV: number } {
  const n = z.length;
  let [b2, bV] = projectToPhaseSimplex(initBeta2, initBetaV);

  const evalDual = (
    u: number,
    v: number,
  ): { obj: number; g1: number; g2: number; h11: number; h12: number; h22: number; valid: boolean } => {
    let obj = 0;
    let g1 = 0;
    let g2 = 0;
    let h11 = 0;
    let h12 = 0;
    let h22 = 0;
    for (let i = 0; i < n; i++) {
      const a = K_L2[i]! - 1;
      const b = K_V[i]! - 1;
      const denom = 1 + u * a + v * b;
      if (denom <= 1e-14) {
        return { obj: Infinity, g1: 0, g2: 0, h11: 1, h12: 0, h22: 1, valid: false };
      }
      const zi = z[i]!;
      obj -= zi * Math.log(denom);
      g1 -= (zi * a) / denom;
      g2 -= (zi * b) / denom;
      const d2 = denom * denom;
      h11 += (zi * a * a) / d2;
      h12 += (zi * a * b) / d2;
      h22 += (zi * b * b) / d2;
    }
    return { obj, g1, g2, h11, h12, h22, valid: true };
  };

  // Ensure valid interior starting point if needed
  if (!evalDual(b2, bV).valid) {
    b2 = 0;
    bV = 0;
  }

  for (let iter = 0; iter < 50; iter++) {
    const st = evalDual(b2, bV);
    // Check KKT stationarity on simplex
    const projGrad = projectToPhaseSimplex(b2 - 1e-4 * st.g1, bV - 1e-4 * st.g2);
    if (Math.hypot(projGrad[0] - b2, projGrad[1] - bV) < 1e-13) break;

    const reg = 1e-12;
    let d1 = 0;
    let d2 = 0;
    if (bV <= 1e-13 && st.g2 >= 0) {
      d1 = -st.g1 / (st.h11 + reg);
    } else if (b2 <= 1e-13 && st.g1 >= 0) {
      d2 = -st.g2 / (st.h22 + reg);
    } else if (b2 + bV >= 1 - 1e-13 && st.g1 + st.g2 <= 0) {
      const gEdge = st.g1 - st.g2;
      const hEdge = Math.max(reg, st.h11 - 2 * st.h12 + st.h22);
      d1 = -gEdge / hEdge;
      d2 = -d1;
    } else {
      const h11 = st.h11 + reg;
      const h22 = st.h22 + reg;
      const det = h11 * h22 - st.h12 * st.h12;
      d1 = -st.g1;
      d2 = -st.g2;
      if (Math.abs(det) > 1e-24) {
        d1 = -(h22 * st.g1 - st.h12 * st.g2) / det;
        d2 = -(h11 * st.g2 - st.h12 * st.g1) / det;
      }
    }

    let alpha = 1.0;
    let accepted = false;
    for (let ls = 0; ls < 25; ls++) {
      const [c1, c2] = projectToPhaseSimplex(b2 + alpha * d1, bV + alpha * d2);
      const cand = evalDual(c1, c2);
      if (cand.valid && cand.obj <= st.obj + 1e-14) {
        b2 = c1;
        bV = c2;
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }
    if (!accepted) {
      // Projected steepest-descent fallback
      for (let ls = 0; ls < 20; ls++) {
        const [c1, c2] = projectToPhaseSimplex(b2 - alpha * st.g1, bV - alpha * st.g2);
        const cand = evalDual(c1, c2);
        if (cand.valid && cand.obj < st.obj) {
          b2 = c1;
          bV = c2;
          break;
        }
        alpha *= 0.5;
      }
    }
  }

  const beta1 = Math.max(0, 1 - b2 - bV);
  return { beta1, beta2: b2, betaV: bV };
}

/**
 * Three-phase Vapor-Liquid-Liquid Equilibrium (VLLE) flash solver with Michelsen
 * Tangent Plane Distance (TPD) liquid-phase splitting analysis and 3-phase
 * convex dual Rachford-Rice iteration.
 */
export function solveVLLEFlash(
  components: readonly FlashComponent[],
  feedZ: readonly number[] | Float64Array,
  T: number,
  P: number,
  opts?: VLLEFlashOptions,
): VLLEFlashResult {
  if (T <= 0 || P <= 0) throw new Error("Temperature T (K) and pressure P (Pa) must be positive.");
  const n = components.length;
  if (feedZ.length !== n) {
    throw new Error(`Component count (${n}) does not match feed length (${feedZ.length}).`);
  }
  const z = normalizeMoleFractions(feedZ);
  const maxIter = opts?.maxIterations ?? 200;
  const tol = opts?.tolerance ?? 1e-8;

  const model =
    opts?.model ??
    (opts?.tau && opts?.alpha
      ? "NRTL"
      : opts?.r && opts?.q && opts?.tau
        ? "UNIQUAC"
        : opts?.subgroups
          ? "UNIFAC"
          : "PR");

  const evalGamma = (x: Float64Array): Float64Array => {
    if (model === "NRTL") {
      if (!opts?.tau || !opts?.alpha) throw new Error("NRTL VLLE flash requires 'tau' and 'alpha'.");
      return computeNrtlActivity(x, T, opts.tau, opts.alpha);
    }
    if (model === "UNIQUAC") {
      if (!opts?.r || !opts?.q || !opts?.tau) {
        throw new Error("UNIQUAC VLLE flash requires 'r', 'q', and 'tau'.");
      }
      return computeUniquacActivity(x, T, opts.r, opts.q, opts.tau, opts.uniquacOpts);
    }
    if (model === "UNIFAC") {
      if (!opts?.subgroups) throw new Error("UNIFAC VLLE flash requires 'subgroups'.");
      return computeUnifacActivity(x, T, opts.subgroups);
    }
    const eosComps: CubicEosComponent[] = components.map((c, idx) => {
      if (c.Tc === undefined || c.Pc === undefined || c.omega === undefined) {
        throw new Error(`EOS VLLE flash (${model}) requires Tc, Pc, omega on component ${idx}.`);
      }
      return { name: c.name, Tc: c.Tc, Pc: c.Pc, omega: c.omega };
    });
    return solveCubicEos(model, eosComps, x, T, P, opts?.kij).phiL;
  };

  const isActivityModel = model === "NRTL" || model === "UNIQUAC" || model === "UNIFAC";

  const evalVaporK = (x1: Float64Array, y: Float64Array): Float64Array => {
    const K = new Float64Array(n);
    if (isActivityModel) {
      const g1 = evalGamma(x1);
      for (let i = 0; i < n; i++) {
        K[i] = Math.max(1e-12, Math.min(1e12, (g1[i]! * getPsatVlle(components[i]!, T)) / P));
      }
    } else {
      const eosComps: CubicEosComponent[] = components.map((c) => ({
        name: c.name,
        Tc: c.Tc!,
        Pc: c.Pc!,
        omega: c.omega!,
      }));
      const eosL = solveCubicEos(model as CubicEosType, eosComps, x1, T, P, opts?.kij);
      const eosV = solveCubicEos(model as CubicEosType, eosComps, y, T, P, opts?.kij);
      for (let i = 0; i < n; i++) {
        K[i] = Math.max(1e-12, Math.min(1e12, eosL.phiL[i]! / Math.max(1e-30, eosV.phiV[i]!)));
      }
    }
    return K;
  };

  // Step 1: Initial two-phase flash estimate to detect if all-vapor or locate candidate liquid
  const K_V = evalVaporK(z, z);
  const K_L2 = new Float64Array(n).fill(1);
  let x1 = new Float64Array(z);
  let x2 = new Float64Array(z);
  let y = new Float64Array(z);

  // Initial 2-phase VLE solve for reference liquid composition
  let betaV = 0;
  for (let pre = 0; pre < 30; pre++) {
    const rr2 = solveThreePhaseRachfordRice(z, K_L2, K_V, 0, betaV);
    betaV = rr2.betaV;
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < n; i++) {
      x1[i] = Math.max(1e-15, z[i]! / (1 + betaV * (K_V[i]! - 1)));
      y[i] = K_V[i]! * x1[i]!;
      sx += x1[i]!;
      sy += y[i]!;
    }
    for (let i = 0; i < n; i++) {
      x1[i] = x1[i]! / sx;
      y[i] = y[i]! / sy;
    }
    const nextKV = evalVaporK(x1, y);
    let maxDiff = 0;
    for (let i = 0; i < n; i++) {
      maxDiff = Math.max(maxDiff, Math.abs(nextKV[i]! / Math.max(1e-30, K_V[i]!) - 1));
      K_V[i] = nextKV[i]!;
    }
    if (maxDiff < 1e-7) break;
  }

  // If strictly all-vapor, return immediately
  if (betaV >= 1 - 1e-8) {
    return {
      vaporFraction: 1,
      liquid1Fraction: 0,
      liquid2Fraction: 0,
      x1: new Float64Array(z),
      x2: new Float64Array(z),
      y: new Float64Array(z),
      phase: "vapor",
      converged: true,
      iterations: 1,
    };
  }

  // Step 2: Michelsen TPD stability test on liquid x1 (and feed z) to detect liquid-liquid splitting
  let bestTpd = 0;
  let bestTrial: Float64Array<ArrayBuffer> | null = null;
  let bestRef: Float64Array<ArrayBuffer> | null = null;

  for (const refPhase of [x1, z]) {
    const gammaRef = evalGamma(refPhase);
    for (let k = 0; k < n; k++) {
      // Initialize near pure corner k
      const w = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        w[i] = i === k ? 0.98 : 0.02 / Math.max(1, n - 1);
      }
      // Michelsen stationary-point fixed-point iterations
      for (let it = 0; it < 30; it++) {
        const gw = evalGamma(w);
        let sw = 0;
        for (let i = 0; i < n; i++) {
          w[i] = Math.max(1e-15, (refPhase[i]! * gammaRef[i]!) / Math.max(1e-30, gw[i]!));
          sw += w[i]!;
        }
        for (let i = 0; i < n; i++) w[i] = w[i]! / sw;
      }
      const gw = evalGamma(w);
      let tpd = 0;
      let dist = 0;
      for (let i = 0; i < n; i++) {
        const wi = Math.max(1e-16, w[i]!);
        const ri = Math.max(1e-16, refPhase[i]!);
        tpd += wi * (Math.log(wi * gw[i]!) - Math.log(ri * gammaRef[i]!));
        dist = Math.max(dist, Math.abs(wi - ri));
      }
      if (tpd < bestTpd && dist > 1e-3) {
        bestTpd = tpd;
        bestTrial = new Float64Array(w);
        bestRef = new Float64Array(refPhase);
      }
    }
  }

  let hasSplit = bestTpd < -1e-6 && bestTrial !== null && bestRef !== null;
  if (hasSplit && bestTrial && bestRef) {
    x2 = new Float64Array(bestTrial);
    // Construct complementary liquid seed on the opposite side of bestRef from x2
    const xComp = new Float64Array(n);
    let sxComp = 0;
    for (let i = 0; i < n; i++) {
      xComp[i] = Math.max(1e-4, bestRef[i]! - 0.35 * (x2[i]! - bestRef[i]!));
      sxComp += xComp[i]!;
    }
    for (let i = 0; i < n; i++) xComp[i] = xComp[i]! / sxComp;
    x1 = xComp;

    // Warm-start K_L2 with a few pure LLE iterations (V=0) on z
    const zeroKV = new Float64Array(n);
    for (let lleIt = 0; lleIt < 15; lleIt++) {
      const g1 = evalGamma(x1);
      const g2 = evalGamma(x2);
      for (let i = 0; i < n; i++) {
        K_L2[i] = Math.max(1e-12, Math.min(1e12, g1[i]! / Math.max(1e-30, g2[i]!)));
      }
      const rrLle = solveThreePhaseRachfordRice(z, K_L2, zeroKV, 0.5, 0);
      if (rrLle.beta2 < 1e-6 || rrLle.beta1 < 1e-6) break;
      let sx1 = 0;
      let sx2 = 0;
      for (let i = 0; i < n; i++) {
        const v1 = Math.max(1e-16, z[i]! / (1 + rrLle.beta2 * (K_L2[i]! - 1)));
        x1[i] = v1;
        x2[i] = Math.max(1e-16, K_L2[i]! * v1);
        sx1 += x1[i]!;
        sx2 += x2[i]!;
      }
      for (let i = 0; i < n; i++) {
        x1[i] = x1[i]! / sx1;
        x2[i] = x2[i]! / sx2;
      }
    }
    const g1Init = evalGamma(x1);
    const g2Init = evalGamma(x2);
    for (let i = 0; i < n; i++) {
      K_L2[i] = Math.max(1e-12, Math.min(1e12, g1Init[i]! / Math.max(1e-30, g2Init[i]!)));
    }
    const kvInit = evalVaporK(x1, y);
    for (let i = 0; i < n; i++) K_V[i] = kvInit[i]!;
  }

  // Step 3: Three-phase simultaneous Rachford-Rice + damped Wegstein accelerated substitution
  let beta1 = 1 - betaV;
  let beta2 = hasSplit ? 0.25 * (1 - betaV) : 0;
  let converged = false;
  let iterations = 0;
  let prevLnKL2: Float64Array | null = null;
  let prevDeltaKL2: Float64Array | null = null;
  let prevLnKV: Float64Array | null = null;
  let prevDeltaKV: Float64Array | null = null;

  for (let iter = 1; iter <= maxIter; iter++) {
    iterations = iter;
    const rr = solveThreePhaseRachfordRice(z, K_L2, K_V, beta2, betaV);
    beta1 = rr.beta1;
    beta2 = rr.beta2;
    betaV = rr.betaV;

    let sx1 = 0;
    let sx2 = 0;
    let sy = 0;
    for (let i = 0; i < n; i++) {
      const denom = Math.max(1e-15, 1 + beta2 * (K_L2[i]! - 1) + betaV * (K_V[i]! - 1));
      const v1 = Math.max(1e-16, z[i]! / denom);
      x1[i] = v1;
      x2[i] = Math.max(1e-16, K_L2[i]! * v1);
      y[i] = Math.max(1e-16, K_V[i]! * v1);
      sx1 += x1[i]!;
      sx2 += x2[i]!;
      sy += y[i]!;
    }
    for (let i = 0; i < n; i++) {
      x1[i] = x1[i]! / sx1;
      x2[i] = x2[i]! / sx2;
      y[i] = y[i]! / sy;
    }

    const g1 = evalGamma(x1);
    const g2 = evalGamma(x2);
    const nextKV = evalVaporK(x1, y);
    const nextKL2Arr = new Float64Array(n);

    let maxErr = 0;
    for (let i = 0; i < n; i++) {
      const nextKL2 = Math.max(1e-12, Math.min(1e12, g1[i]! / Math.max(1e-30, g2[i]!)));
      nextKL2Arr[i] = nextKL2;
      const errL2 = beta2 > 1e-8 ? Math.abs(nextKL2 / Math.max(1e-30, K_L2[i]!) - 1) : 0;
      const errV = betaV > 1e-8 ? Math.abs(nextKV[i]! / Math.max(1e-30, K_V[i]!) - 1) : 0;
      maxErr = Math.max(maxErr, errL2, errV);
    }

    const curLnKL2 = new Float64Array(n);
    const curDeltaKL2 = new Float64Array(n);
    const curLnKV = new Float64Array(n);
    const curDeltaKV = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      curLnKL2[i] = Math.log(Math.max(1e-25, K_L2[i]!));
      curDeltaKL2[i] = Math.log(Math.max(1e-25, nextKL2Arr[i]!)) - curLnKL2[i]!;
      curLnKV[i] = Math.log(Math.max(1e-25, K_V[i]!));
      curDeltaKV[i] = Math.log(Math.max(1e-25, nextKV[i]!)) - curLnKV[i]!;
    }

    if (iter % 3 === 0 && prevLnKL2 && prevDeltaKL2 && prevLnKV && prevDeltaKV) {
      for (let i = 0; i < n; i++) {
        const dLn2 = curLnKL2[i]! - prevLnKL2[i]!;
        const dd2 = curDeltaKL2[i]! - prevDeltaKL2[i]!;
        if (Math.abs(dLn2) > 1e-12 && Math.abs(dd2) > 1e-12) {
          const s = dd2 / dLn2;
          const qWeg = Math.max(-2, Math.min(0.8, s / (s - 1)));
          K_L2[i] = Math.exp(Math.max(-25, Math.min(25, curLnKL2[i]! + (1 - qWeg) * curDeltaKL2[i]!)));
        } else {
          K_L2[i] = nextKL2Arr[i]!;
        }

        const dLnV = curLnKV[i]! - prevLnKV[i]!;
        const ddV = curDeltaKV[i]! - prevDeltaKV[i]!;
        if (Math.abs(dLnV) > 1e-12 && Math.abs(ddV) > 1e-12) {
          const s = ddV / dLnV;
          const qWeg = Math.max(-2, Math.min(0.8, s / (s - 1)));
          K_V[i] = Math.exp(Math.max(-25, Math.min(25, curLnKV[i]! + (1 - qWeg) * curDeltaKV[i]!)));
        } else {
          K_V[i] = nextKV[i]!;
        }
      }
    } else {
      for (let i = 0; i < n; i++) {
        K_L2[i] = nextKL2Arr[i]!;
        K_V[i] = nextKV[i]!;
      }
    }

    prevLnKL2 = curLnKL2;
    prevDeltaKL2 = curDeltaKL2;
    prevLnKV = curLnKV;
    prevDeltaKV = curDeltaKV;

    if (maxErr < tol) {
      converged = true;
      break;
    }
  }

  // Collapse identical liquid phases if x1 == x2
  let maxL2Diff = 0;
  for (let i = 0; i < n; i++) maxL2Diff = Math.max(maxL2Diff, Math.abs(x1[i]! - x2[i]!));
  if (maxL2Diff < 1e-4 || beta2 < 1e-7) {
    beta1 += beta2;
    beta2 = 0;
    x2 = new Float64Array(x1);
    hasSplit = false;
  }
  if (beta1 < 1e-7 && beta2 > 1e-7) {
    beta1 = beta2;
    beta2 = 0;
    x1 = new Float64Array(x2);
  }
  if (betaV < 1e-7) betaV = 0;

  const total = beta1 + beta2 + betaV;
  if (total > 0) {
    beta1 /= total;
    beta2 /= total;
    betaV /= total;
  }

  const hasV = betaV > 1e-6;
  const hasL1 = beta1 > 1e-6;
  const hasL2 = beta2 > 1e-6 && hasSplit;

  const phase: VLLEFlashResult["phase"] =
    hasV && hasL1 && hasL2 ? "VLLE" : hasL1 && hasL2 ? "LLE" : hasV && hasL1 ? "VLE" : hasV ? "vapor" : "liquid";

  return {
    vaporFraction: betaV,
    liquid1Fraction: beta1,
    liquid2Fraction: beta2,
    x1,
    x2,
    y,
    phase,
    converged,
    iterations,
  };
}
