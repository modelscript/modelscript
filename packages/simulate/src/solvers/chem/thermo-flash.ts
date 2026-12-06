// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — Chemical Engineering Thermodynamics & Phase Equilibrium Solvers.
 *
 * Implements canonical property & phase-equilibrium kernels:
 *   1. Peng-Robinson (PR) & Soave-Redlich-Kwong (SRK) Cubic EOS with VdW mixing rules
 *   2. Multicomponent NRTL & Wilson Liquid Activity Coefficient models
 *   3. Antoine Vapor Pressure correlation
 *   4. Isothermal Rachford-Rice PT Flash (PR / SRK / NRTL / Wilson / ideal)
 *   5. Joback Group-Contribution Critical & Ideal-Gas Property Estimator (groups or SMILES)
 */

const R_GAS = 8.314462618; // J / (mol * K)
const SQRT2 = Math.SQRT2;

export type CubicEosType = "PR" | "SRK";

export interface CubicEosComponent {
  readonly name?: string | undefined;
  /** Critical temperature (K). */
  readonly Tc: number;
  /** Critical pressure (Pa). */
  readonly Pc: number;
  /** Acentric factor (-). */
  readonly omega: number;
}

export interface CubicEosResult {
  readonly eos: CubicEosType;
  /** Liquid-like compressibility factor (smallest physical root Z > B). */
  readonly Z_L: number;
  /** Vapor-like compressibility factor (largest physical root Z > B). */
  readonly Z_V: number;
  /** Fugacity coefficients at Z_L. */
  readonly phiL: Float64Array;
  /** Fugacity coefficients at Z_V. */
  readonly phiV: Float64Array;
  /** Departure enthalpy H - H^ig (J/mol) of the lower-Gibbs-energy root. */
  readonly H_dep: number;
  /** Departure enthalpy (J/mol) evaluated at Z_L. */
  readonly H_depL: number;
  /** Departure enthalpy (J/mol) evaluated at Z_V. */
  readonly H_depV: number;
  /** Dimensionless EOS attraction parameter A = a*P/(R*T)^2. */
  readonly A: number;
  /** Dimensionless EOS covolume parameter B = b*P/(R*T). */
  readonly B: number;
  /** All physical real roots Z > B sorted ascending. */
  readonly roots: number[];
}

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

/**
 * Exact real-root solver for depressed/general monic cubic:
 *   Z^3 + c2 * Z^2 + c1 * Z + c0 = 0
 * using Viète's trigonometric solution (3 real roots) and Cardano's formula (1 real root).
 */
function solveCubicRoots(c2: number, c1: number, c0: number): number[] {
  const thirdC2 = c2 / 3;
  const p = c1 - c2 * thirdC2;
  const q = (2 * c2 * c2 * c2) / 27 - (c1 * c2) / 3 + c0;
  const disc = (q * q) / 4 + (p * p * p) / 27;

  const roots: number[] = [];
  if (disc <= 1e-15) {
    if (Math.abs(p) < 1e-15 && Math.abs(q) < 1e-15) {
      roots.push(-thirdC2);
    } else {
      const r = 2 * Math.sqrt(Math.max(0, -p / 3));
      const arg = r > 1e-15 ? Math.max(-1, Math.min(1, (3 * q) / (p * r))) : 0;
      const phi = Math.acos(arg);
      for (let k = 0; k < 3; k++) {
        roots.push(r * Math.cos((phi - 2 * Math.PI * k) / 3) - thirdC2);
      }
    }
  } else {
    const sqrtDisc = Math.sqrt(disc);
    const u = Math.cbrt(-q / 2 + sqrtDisc);
    const v = Math.cbrt(-q / 2 - sqrtDisc);
    roots.push(u + v - thirdC2);
  }

  roots.sort((a, b) => a - b);
  return roots;
}

/**
 * Solves the Peng-Robinson (PR) or Soave-Redlich-Kwong (SRK) cubic equation of state
 * with quadratic van der Waals mixing rules.
 */
export function solveCubicEos(
  eos: CubicEosType,
  components: readonly CubicEosComponent[],
  composition: readonly number[] | Float64Array,
  T: number,
  P: number,
  kij?: readonly (readonly number[])[],
): CubicEosResult {
  if (T <= 0 || P <= 0) throw new Error("Temperature T (K) and pressure P (Pa) must be positive.");
  const n = components.length;
  if (composition.length !== n) {
    throw new Error(`Component count (${n}) does not match composition length (${composition.length}).`);
  }
  const x = normalizeMoleFractions(composition);

  const isPr = eos === "PR";
  const omegaA = isPr ? 0.45724 : 0.42748;
  const omegaB = isPr ? 0.0778 : 0.08664;

  const q = new Float64Array(n); // signed sqrt(a_i) = sqrt(a_ci) * (1 + m_i*(1 - sqrt(Tr)))
  const dq = new Float64Array(n); // d(q_i)/dT
  const b_i = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const comp = components[i]!;
    const Tc = comp.Tc;
    const Pc = comp.Pc;
    const w = comp.omega;
    if (Tc <= 0 || Pc <= 0) throw new Error(`Component ${i} must have positive Tc and Pc.`);

    const m = isPr
      ? w > 0.49
        ? 0.379642 + 1.48503 * w - 0.164423 * w * w + 0.016666 * w * w * w
        : 0.37464 + 1.54226 * w - 0.26992 * w * w
      : 0.48 + 1.574 * w - 0.176 * w * w;

    const ac = (omegaA * R_GAS * R_GAS * Tc * Tc) / Pc;
    const sqrtAc = Math.sqrt(ac);
    const sqrtTr = Math.sqrt(T / Tc);

    q[i] = sqrtAc * (1 + m * (1 - sqrtTr));
    dq[i] = (-sqrtAc * m) / (2 * Math.sqrt(T * Tc));
    b_i[i] = (omegaB * R_GAS * Tc) / Pc;
  }

  let bMix = 0;
  for (let i = 0; i < n; i++) bMix += x[i]! * b_i[i]!;

  let aMix = 0;
  let daMix = 0;
  const rowSumA = new Float64Array(n); // sum_j x_j a_ij

  for (let i = 0; i < n; i++) {
    let sAi = 0;
    for (let j = 0; j < n; j++) {
      const k = kij?.[i]?.[j] ?? 0;
      const oneMinusK = 1 - k;
      const aij = q[i]! * q[j]! * oneMinusK;
      const daij = (q[i]! * dq[j]! + q[j]! * dq[i]!) * oneMinusK;
      sAi += x[j]! * aij;
      aMix += x[i]! * x[j]! * aij;
      daMix += x[i]! * x[j]! * daij;
    }
    rowSumA[i] = sAi;
  }

  const RT = R_GAS * T;
  const A = (aMix * P) / (RT * RT);
  const B = (bMix * P) / RT;

  const c2 = isPr ? -(1 - B) : -1;
  const c1 = isPr ? A - 3 * B * B - 2 * B : A - B - B * B;
  const c0 = isPr ? -(A * B - B * B - B * B * B) : -A * B;

  const allRoots = solveCubicRoots(c2, c1, c0);
  const physicalRoots = allRoots.filter((z) => z > B + 1e-12);
  if (physicalRoots.length === 0) {
    const fallback = Math.max(B + 1e-9, allRoots[allRoots.length - 1] ?? B + 1e-6);
    physicalRoots.push(fallback);
  }

  const Z_L = physicalRoots[0]!;
  const Z_V = physicalRoots[physicalRoots.length - 1]!;

  const evalPhase = (Z: number): { phi: Float64Array; H_dep: number; G_depRT: number } => {
    const phi = new Float64Array(n);
    const logZMinusB = Math.log(Math.max(1e-30, Z - B));
    const logTerm = isPr
      ? Math.log(Math.max(1e-30, (Z + (1 + SQRT2) * B) / (Z + (1 - SQRT2) * B)))
      : Math.log(Math.max(1e-30, 1 + B / Z));
    const denomFactor = isPr ? 2 * SQRT2 : 1;
    const AoverB = B > 1e-30 ? A / (denomFactor * B) : 0;

    let gDepRT = 0;
    for (let i = 0; i < n; i++) {
      const biRatio = bMix > 1e-30 ? b_i[i]! / bMix : 0;
      const aiRatio = Math.abs(aMix) > 1e-30 ? (2 * rowSumA[i]!) / aMix : 0;
      const lnPhi = biRatio * (Z - 1) - logZMinusB - AoverB * (aiRatio - biRatio) * logTerm;
      phi[i] = Math.exp(Math.max(-100, Math.min(100, lnPhi)));
      gDepRT += x[i]! * lnPhi;
    }

    const H_dep = RT * (Z - 1) + (bMix > 1e-30 ? ((T * daMix - aMix) / (denomFactor * bMix)) * logTerm : 0);

    return { phi, H_dep, G_depRT: gDepRT };
  };

  const liq = evalPhase(Z_L);
  const vap = Z_V === Z_L ? liq : evalPhase(Z_V);
  const H_dep = liq.G_depRT <= vap.G_depRT ? liq.H_dep : vap.H_dep;

  return {
    eos,
    Z_L,
    Z_V,
    phiL: liq.phi,
    phiV: vap.phi,
    H_dep,
    H_depL: liq.H_dep,
    H_depV: vap.H_dep,
    A,
    B,
    roots: physicalRoots,
  };
}

/**
 * Multicomponent Non-Random Two-Liquid (NRTL) liquid activity coefficients (gamma_i).
 *
 * @param composition Mole fractions (length N)
 * @param T Temperature (K)
 * @param tau Dimensionless binary interaction matrix tau_ij
 * @param alpha Non-randomness parameter matrix alpha_ij
 */
export function computeNrtlActivity(
  composition: readonly number[] | Float64Array,
  T: number,
  tau: readonly (readonly number[])[],
  alpha: readonly (readonly number[])[],
): Float64Array {
  if (T <= 0) throw new Error("Temperature T (K) must be positive.");
  const x = normalizeMoleFractions(composition);
  const n = x.length;

  const G: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(1));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const tij = tau[i]?.[j] ?? 0;
      const aij = alpha[i]?.[j] ?? 0;
      G[i]![j] = Math.exp(-aij * tij);
    }
  }

  const num = new Float64Array(n); // sum_m x_m * tau_mj * G_mj
  const den = new Float64Array(n); // sum_k x_k * G_kj
  for (let j = 0; j < n; j++) {
    let s1 = 0;
    let s2 = 0;
    for (let m = 0; m < n; m++) {
      const t = tau[m]?.[j] ?? 0;
      const g = G[m]![j]!;
      s1 += x[m]! * t * g;
      s2 += x[m]! * g;
    }
    num[j] = s1;
    den[j] = Math.max(1e-30, s2);
  }

  const gamma = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let lnGamma = num[i]! / den[i]!;
    for (let j = 0; j < n; j++) {
      const tij = tau[i]?.[j] ?? 0;
      lnGamma += ((x[j]! * G[i]![j]!) / den[j]!) * (tij - num[j]! / den[j]!);
    }
    gamma[i] = Math.exp(lnGamma);
  }
  return gamma;
}

/**
 * Multicomponent Wilson liquid activity coefficients (gamma_i).
 *
 * Accepts either:
 *   - Dimensionless Wilson matrix Lambda_ij (diagonal ~ 1.0), or
 *   - Energy difference matrix (lambda_ij - lambda_ii) in J/mol (diagonal == 0),
 *     converting via Lambda_ij = (V_j / V_i) * exp(-deltaLambda_ij / (R * T)).
 */
export function computeWilsonActivity(
  composition: readonly number[] | Float64Array,
  T: number,
  lambda: readonly (readonly number[])[],
  molarVolumes?: readonly number[],
): Float64Array {
  if (T <= 0) throw new Error("Temperature T (K) must be positive.");
  const x = normalizeMoleFractions(composition);
  const n = x.length;

  let isEnergyMatrix = true;
  for (let i = 0; i < n; i++) {
    if (Math.abs(lambda[i]?.[i] ?? 0) > 1e-12) {
      isEnergyMatrix = false;
      break;
    }
  }

  const L: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(1));
  for (let i = 0; i < n; i++) {
    const vi = molarVolumes?.[i] ?? 1;
    for (let j = 0; j < n; j++) {
      if (isEnergyMatrix) {
        const vj = molarVolumes?.[j] ?? 1;
        const dE = lambda[i]?.[j] ?? 0;
        L[i]![j] = (vj / vi) * Math.exp(-dE / (R_GAS * T));
      } else {
        L[i]![j] = lambda[i]?.[j] ?? (i === j ? 1 : 0);
      }
    }
  }

  const denom = new Float64Array(n); // sum_j x_j * L_ij
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) s += x[j]! * L[i]![j]!;
    denom[i] = Math.max(1e-30, s);
  }

  const gamma = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sumK = 0;
    for (let k = 0; k < n; k++) {
      sumK += (x[k]! * L[k]![i]!) / denom[k]!;
    }
    const lnGamma = 1 - Math.log(denom[i]!) - sumK;
    gamma[i] = Math.exp(lnGamma);
  }
  return gamma;
}

/**
 * Antoine vapor pressure equation:
 *   log10(P_sat) = A - B / (T + C)   (default base "10")
 *   ln(P_sat)    = A - B / (T + C)   (when base === "e")
 */
export function antoineVaporPressure(
  A: number,
  B: number,
  C: number,
  T: number,
  opts?: { readonly base?: "10" | "e" | undefined },
): number {
  const denom = T + C;
  if (Math.abs(denom) < 1e-12) {
    throw new Error("Antoine equation singularity: T + C must not be zero.");
  }
  const exponent = A - B / denom;
  return opts?.base === "e" ? Math.exp(exponent) : Math.pow(10, exponent);
}

export interface AntoineCoeffs {
  readonly A: number;
  readonly B: number;
  readonly C: number;
  readonly base?: "10" | "e" | undefined;
}

export interface FlashComponent {
  readonly name?: string | undefined;
  readonly Tc?: number | undefined;
  readonly Pc?: number | undefined;
  readonly omega?: number | undefined;
  readonly antoine?: AntoineCoeffs | undefined;
  readonly Psat?: number | undefined;
}

export interface PTFlashOptions {
  readonly model?: "PR" | "SRK" | "NRTL" | "Wilson" | "ideal" | undefined;
  readonly kij?: readonly (readonly number[])[] | undefined;
  readonly tau?: readonly (readonly number[])[] | undefined;
  readonly alpha?: readonly (readonly number[])[] | undefined;
  readonly lambda?: readonly (readonly number[])[] | undefined;
  readonly molarVolumes?: readonly number[] | undefined;
  readonly maxIterations?: number | undefined;
  readonly tolerance?: number | undefined;
}

export interface PTFlashResult {
  readonly vaporFraction: number;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly K: Float64Array;
  readonly converged: boolean;
  readonly iterations: number;
  readonly phase: "liquid" | "vapor" | "two-phase";
}

function solveRachfordRice(
  z: Float64Array,
  K: Float64Array,
): {
  beta: number;
  phase: "liquid" | "vapor" | "two-phase";
} {
  const n = z.length;
  let f0 = 0;
  let f1 = 0;
  for (let i = 0; i < n; i++) {
    const ki = K[i]!;
    f0 += z[i]! * (ki - 1);
    f1 += (z[i]! * (ki - 1)) / Math.max(1e-30, ki);
  }
  if (f0 <= 0) return { beta: 0, phase: "liquid" };
  if (f1 >= 0) return { beta: 1, phase: "vapor" };

  // Find tighter monotonic bracket [betaMin, betaMax] inside [0, 1] avoiding poles
  let betaMin = 0;
  let betaMax = 1;
  for (let i = 0; i < n; i++) {
    const ki = K[i]!;
    if (ki > 1) {
      const pole = -1 / (ki - 1);
      if (pole > betaMin && pole < 1) betaMin = Math.max(betaMin, pole + 1e-12);
    } else if (ki < 1) {
      const pole = 1 / (1 - ki);
      if (pole < betaMax && pole > 0) betaMax = Math.min(betaMax, pole - 1e-12);
    }
  }

  let lo = betaMin;
  let hi = betaMax;
  let beta = 0.5 * (lo + hi);

  for (let iter = 0; iter < 60; iter++) {
    let f = 0;
    let df = 0;
    for (let i = 0; i < n; i++) {
      const km1 = K[i]! - 1;
      const denom = 1 + beta * km1;
      f += (z[i]! * km1) / denom;
      df -= (z[i]! * km1 * km1) / (denom * denom);
    }
    if (Math.abs(f) < 1e-13) break;
    if (f > 0) lo = beta;
    else hi = beta;

    const newton = Math.abs(df) > 1e-30 ? beta - f / df : 0.5 * (lo + hi);
    if (newton > lo && newton < hi) {
      beta = newton;
    } else {
      beta = 0.5 * (lo + hi);
    }
    if (hi - lo < 1e-13) break;
  }

  return { beta, phase: "two-phase" };
}

function getPsat(comp: FlashComponent, T: number): number {
  if (comp.Psat !== undefined) return comp.Psat;
  if (comp.antoine !== undefined) {
    return antoineVaporPressure(comp.antoine.A, comp.antoine.B, comp.antoine.C, T, {
      base: comp.antoine.base,
    });
  }
  if (comp.Tc !== undefined && comp.Pc !== undefined && comp.omega !== undefined) {
    // Wilson correlation estimate when only critical constants are provided
    return comp.Pc * Math.exp(5.373 * (1 + comp.omega) * (1 - comp.Tc / T));
  }
  throw new Error("Component must provide either antoine, Psat, or (Tc, Pc, omega).");
}

/**
 * Isothermal Rachford-Rice PT Flash solver with Wilson K-value initialization
 * and successive-substitution / damped-Wegstein updates.
 */
export function solvePTFlash(
  components: readonly FlashComponent[],
  feedZ: readonly number[] | Float64Array,
  T: number,
  P: number,
  opts?: PTFlashOptions,
): PTFlashResult {
  if (T <= 0 || P <= 0) throw new Error("Temperature T (K) and pressure P (Pa) must be positive.");
  const n = components.length;
  if (feedZ.length !== n) {
    throw new Error(`Component count (${n}) does not match feed length (${feedZ.length}).`);
  }
  const z = normalizeMoleFractions(feedZ);
  const maxIter = opts?.maxIterations ?? 120;
  const tol = opts?.tolerance ?? 1e-9;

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
  let eosComponents: CubicEosComponent[] | undefined;
  if (isEos) {
    eosComponents = components.map((c, idx) => {
      if (c.Tc === undefined || c.Pc === undefined || c.omega === undefined) {
        throw new Error(`EOS flash (${model}) requires Tc, Pc, and omega on component ${idx}.`);
      }
      return { name: c.name, Tc: c.Tc, Pc: c.Pc, omega: c.omega };
    });
  }

  // Wilson K-value initialization (or Raoult Psat/P for activity models)
  const K = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const c = components[i]!;
    if (isEos && c.Tc !== undefined && c.Pc !== undefined && c.omega !== undefined) {
      K[i] = (c.Pc / P) * Math.exp(5.373 * (1 + c.omega) * (1 - c.Tc / T));
    } else {
      K[i] = getPsat(c, T) / P;
    }
    K[i] = Math.max(1e-12, Math.min(1e12, K[i]!));
  }

  let x = new Float64Array(z);
  let y = new Float64Array(z);
  let beta = 0;
  let phase: "liquid" | "vapor" | "two-phase" = "two-phase";
  let converged = false;
  let iterations = 0;

  let prevLnK: Float64Array | null = null;
  let prevDeltaLnK: Float64Array | null = null;

  for (let iter = 1; iter <= maxIter; iter++) {
    iterations = iter;
    const rr = solveRachfordRice(z, K);
    beta = rr.beta;
    phase = rr.phase;

    if (phase === "liquid") {
      x = new Float64Array(z);
      let sumY = 0;
      for (let i = 0; i < n; i++) {
        y[i] = z[i]! * K[i]!;
        sumY += y[i]!;
      }
      if (sumY > 0) for (let i = 0; i < n; i++) y[i] = y[i]! / sumY;
    } else if (phase === "vapor") {
      y = new Float64Array(z);
      let sumX = 0;
      for (let i = 0; i < n; i++) {
        x[i] = z[i]! / Math.max(1e-30, K[i]!);
        sumX += x[i]!;
      }
      if (sumX > 0) for (let i = 0; i < n; i++) x[i] = x[i]! / sumX;
    } else {
      let sumX = 0;
      let sumY = 0;
      for (let i = 0; i < n; i++) {
        const xi = z[i]! / (1 + beta * (K[i]! - 1));
        x[i] = Math.max(0, xi);
        y[i] = Math.max(0, K[i]! * x[i]!);
        sumX += x[i]!;
        sumY += y[i]!;
      }
      for (let i = 0; i < n; i++) {
        x[i] = x[i]! / sumX;
        y[i] = y[i]! / sumY;
      }
    }

    const Knew = new Float64Array(n);
    if (isEos && eosComponents) {
      const eosL = solveCubicEos(model, eosComponents, x, T, P, opts?.kij);
      const eosV = solveCubicEos(model, eosComponents, y, T, P, opts?.kij);
      for (let i = 0; i < n; i++) {
        Knew[i] = eosL.phiL[i]! / Math.max(1e-30, eosV.phiV[i]!);
      }

      // Check for trivial solution K -> 1 (single-phase region in cubic EOS)
      let trivialNorm = 0;
      for (let i = 0; i < n; i++) {
        const lk = Math.log(Math.max(1e-30, Knew[i]!));
        trivialNorm += lk * lk;
      }
      if (trivialNorm < 1e-10) {
        const eosFeed = solveCubicEos(model, eosComponents, z, T, P, opts?.kij);
        // Determine whether the single supercritical/subcooled phase is liquid-like or vapor-like
        let TcMix = 0;
        let PsatMix = 0;
        for (let i = 0; i < n; i++) {
          TcMix += z[i]! * eosComponents[i]!.Tc;
          PsatMix += z[i]! * getPsat(components[i]!, T);
        }
        const isLiquid = T < TcMix ? eosFeed.Z_L < 0.35 || P >= PsatMix : eosFeed.Z_L < 0.35;
        phase = isLiquid ? "liquid" : "vapor";
        beta = isLiquid ? 0 : 1;
        x = new Float64Array(z);
        y = new Float64Array(z);
        for (let i = 0; i < n; i++) K[i] = Knew[i]!;
        converged = true;
        break;
      }
    } else {
      let gamma: Float64Array;
      if (model === "NRTL") {
        if (!opts?.tau || !opts?.alpha) {
          throw new Error("NRTL flash requires 'tau' and 'alpha' matrices.");
        }
        gamma = computeNrtlActivity(x, T, opts.tau, opts.alpha);
      } else if (model === "Wilson") {
        if (!opts?.lambda) {
          throw new Error("Wilson flash requires 'lambda' matrix.");
        }
        gamma = computeWilsonActivity(x, T, opts.lambda, opts.molarVolumes);
      } else {
        gamma = new Float64Array(n).fill(1);
      }

      for (let i = 0; i < n; i++) {
        Knew[i] = (gamma[i]! * getPsat(components[i]!, T)) / P;
      }
    }

    let maxErr = 0;
    for (let i = 0; i < n; i++) {
      const rel = Math.abs(Knew[i]! / Math.max(1e-30, K[i]!) - 1);
      if (rel > maxErr) maxErr = rel;
    }

    // Damped Wegstein acceleration every 3rd step for two-phase EOS convergence
    const curLnK = new Float64Array(n);
    const curDelta = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const lnNew = Math.log(Math.max(1e-25, Knew[i]!));
      const lnOld = Math.log(Math.max(1e-25, K[i]!));
      curLnK[i] = lnOld;
      curDelta[i] = lnNew - lnOld;
    }

    if (iter % 3 === 0 && prevLnK && prevDeltaLnK) {
      for (let i = 0; i < n; i++) {
        const dLn = curLnK[i]! - prevLnK[i]!;
        const dd = curDelta[i]! - prevDeltaLnK[i]!;
        if (Math.abs(dLn) > 1e-12 && Math.abs(dd) > 1e-12) {
          const s = dd / dLn;
          const qWeg = Math.max(-2, Math.min(0.8, s / (s - 1)));
          const step = (1 - qWeg) * curDelta[i]!;
          K[i] = Math.exp(Math.max(-25, Math.min(25, curLnK[i]! + step)));
        } else {
          K[i] = Math.max(1e-12, Math.min(1e12, Knew[i]!));
        }
      }
    } else {
      for (let i = 0; i < n; i++) {
        K[i] = Math.max(1e-12, Math.min(1e12, Knew[i]!));
      }
    }

    prevLnK = curLnK;
    prevDeltaLnK = curDelta;

    if (maxErr < tol) {
      // Re-evaluate final RR at converged K
      const rrFinal = solveRachfordRice(z, K);
      beta = rrFinal.beta;
      phase = rrFinal.phase;
      if (phase === "liquid") {
        beta = 0;
        x = new Float64Array(z);
        y = new Float64Array(z);
      } else if (phase === "vapor") {
        beta = 1;
        x = new Float64Array(z);
        y = new Float64Array(z);
      } else {
        let sx = 0;
        let sy = 0;
        for (let i = 0; i < n; i++) {
          x[i] = z[i]! / (1 + beta * (K[i]! - 1));
          y[i] = K[i]! * x[i]!;
          sx += x[i]!;
          sy += y[i]!;
        }
        for (let i = 0; i < n; i++) {
          x[i] = x[i]! / sx;
          y[i] = y[i]! / sy;
        }
      }
      converged = true;
      break;
    }
  }

  return {
    vaporFraction: beta,
    x,
    y,
    K,
    converged,
    iterations,
    phase,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Joback Group-Contribution Estimator
// ─────────────────────────────────────────────────────────────────────────────

interface JobackGroupData {
  readonly dTb: number;
  readonly dTc: number;
  readonly dPc: number;
  readonly cp: readonly [number, number, number, number];
  readonly atoms: number;
}

const JOBACK_GROUPS: Record<string, JobackGroupData> = {
  // Non-ring hydrocarbon
  "-CH3": { dTb: 23.58, dTc: 0.0141, dPc: -0.0012, cp: [1.95e1, -8.08e-3, 1.53e-4, -9.67e-8], atoms: 4 },
  "-CH2-": { dTb: 22.88, dTc: 0.0189, dPc: 0.0, cp: [-9.09e-1, 9.5e-2, -5.44e-5, 1.19e-8], atoms: 3 },
  ">CH-": { dTb: 21.74, dTc: 0.0164, dPc: 0.002, cp: [-2.3e1, 2.04e-1, -2.65e-4, 1.2e-7], atoms: 2 },
  ">C<": { dTb: 18.25, dTc: 0.0067, dPc: 0.0043, cp: [-6.62e1, 4.27e-1, -6.41e-4, 3.01e-7], atoms: 1 },
  "=CH2": { dTb: 18.18, dTc: 0.0113, dPc: -0.0028, cp: [2.36e1, -3.81e-2, 1.72e-4, -1.03e-7], atoms: 3 },
  "=CH-": { dTb: 24.96, dTc: 0.0129, dPc: -0.0006, cp: [-8.0, 1.05e-1, -9.63e-5, 3.56e-8], atoms: 2 },
  "=C<": { dTb: 24.14, dTc: 0.0117, dPc: 0.0011, cp: [-2.81e1, 2.08e-1, -3.06e-4, 1.46e-7], atoms: 1 },
  "=C=": { dTb: 26.15, dTc: 0.0026, dPc: 0.0028, cp: [2.74e1, -5.57e-2, 1.01e-4, -5.02e-8], atoms: 1 },
  "#CH": { dTb: 9.2, dTc: 0.0027, dPc: -0.0008, cp: [2.45e1, -2.71e-2, 1.11e-4, -6.78e-8], atoms: 2 },
  "#C-": { dTb: 27.38, dTc: 0.002, dPc: 0.0016, cp: [7.87, 2.01e-2, -8.33e-6, 1.39e-9], atoms: 1 },
  // Ring hydrocarbon
  "-CH2-(ring)": { dTb: 27.15, dTc: 0.01, dPc: 0.0025, cp: [-6.03, 8.54e-2, -8.0e-6, -1.8e-8], atoms: 3 },
  ">CH-(ring)": { dTb: 21.78, dTc: 0.0122, dPc: 0.0004, cp: [-2.05e1, 1.62e-1, -1.6e-4, 6.24e-8], atoms: 2 },
  ">C<(ring)": { dTb: 21.32, dTc: 0.0042, dPc: 0.0061, cp: [-9.09e1, 5.57e-1, -9.0e-4, 4.69e-7], atoms: 1 },
  "=CH-(ring)": { dTb: 26.73, dTc: 0.0082, dPc: 0.0011, cp: [-2.14, 5.74e-2, -1.64e-6, -1.59e-8], atoms: 2 },
  "=C<(ring)": { dTb: 31.01, dTc: 0.0143, dPc: 0.0008, cp: [-8.25, 1.01e-1, -1.42e-4, 6.78e-8], atoms: 1 },
  // Halogens
  "-F": { dTb: -0.03, dTc: 0.0111, dPc: -0.0057, cp: [2.65e1, -9.13e-2, 1.91e-4, -1.03e-7], atoms: 1 },
  "-Cl": { dTb: 38.13, dTc: 0.0105, dPc: -0.0049, cp: [3.33e1, -9.63e-2, 1.87e-4, -9.96e-8], atoms: 1 },
  "-Br": { dTb: 66.86, dTc: 0.0133, dPc: 0.0057, cp: [2.86e1, -6.41e-2, 1.36e-4, -7.45e-8], atoms: 1 },
  "-I": { dTb: 93.84, dTc: 0.0068, dPc: -0.0034, cp: [3.21e1, -6.41e-2, 1.26e-4, -6.87e-8], atoms: 1 },
  // Oxygen
  "-OH(alcohol)": { dTb: 92.88, dTc: 0.0741, dPc: 0.0112, cp: [2.57e1, -6.91e-2, 1.77e-4, -9.88e-8], atoms: 2 },
  "-OH(phenol)": { dTb: 76.34, dTc: 0.024, dPc: 0.0184, cp: [-2.81, 1.11e-1, -1.16e-4, 4.94e-8], atoms: 2 },
  "-O-(non-ring)": { dTb: 22.42, dTc: 0.0168, dPc: 0.0015, cp: [2.55e1, -6.32e-2, 1.11e-4, -5.48e-8], atoms: 1 },
  "-O-(ring)": { dTb: 31.22, dTc: 0.0098, dPc: 0.0048, cp: [1.22e1, -1.26e-2, 6.03e-5, -3.86e-8], atoms: 1 },
  ">C=O(non-ring)": { dTb: 76.75, dTc: 0.038, dPc: 0.0031, cp: [6.45, 6.7e-2, -3.57e-5, 2.86e-9], atoms: 2 },
  ">C=O(ring)": { dTb: 94.97, dTc: 0.0284, dPc: 0.0028, cp: [3.04e1, -8.29e-2, 2.36e-4, -1.31e-7], atoms: 2 },
  "O=CH-": { dTb: 72.24, dTc: 0.0379, dPc: 0.003, cp: [3.09e1, -3.36e-2, 1.6e-4, -9.88e-8], atoms: 3 },
  "-COOH": { dTb: 169.09, dTc: 0.0791, dPc: 0.0077, cp: [2.41e1, 4.27e-2, 8.04e-5, -6.87e-8], atoms: 4 },
  "-COO-": { dTb: 81.1, dTc: 0.0481, dPc: 0.0005, cp: [2.45e1, 4.02e-2, 4.02e-5, -4.52e-8], atoms: 3 },
  "=O(other)": { dTb: -10.5, dTc: 0.0143, dPc: 0.0101, cp: [6.82, 1.96e-2, 1.27e-5, -1.78e-8], atoms: 1 },
  // Nitrogen
  "-NH2": { dTb: 73.23, dTc: 0.0243, dPc: 0.0109, cp: [2.69e1, -4.12e-2, 1.64e-4, -9.76e-8], atoms: 3 },
  ">NH(non-ring)": { dTb: 50.17, dTc: 0.0295, dPc: 0.0077, cp: [-1.21, 7.62e-2, -4.86e-5, 1.05e-8], atoms: 2 },
  ">NH(ring)": { dTb: 52.82, dTc: 0.013, dPc: 0.0114, cp: [1.18e1, -2.3e-2, 1.07e-4, -6.28e-8], atoms: 2 },
  ">N-(non-ring)": { dTb: 11.74, dTc: 0.0169, dPc: 0.0074, cp: [-3.11e1, 2.27e-1, -3.2e-4, 1.46e-7], atoms: 1 },
  "-N=(non-ring)": { dTb: 74.6, dTc: 0.0255, dPc: -0.0099, cp: [8.83, -3.84e-3, 4.35e-5, -2.6e-8], atoms: 1 },
  "-N=(ring)": { dTb: 57.55, dTc: 0.0085, dPc: 0.0076, cp: [8.83, -3.84e-3, 4.35e-5, -2.6e-8], atoms: 1 },
  "-CN": { dTb: 125.66, dTc: 0.0496, dPc: -0.0101, cp: [3.65e1, -7.33e-2, 1.84e-4, -1.03e-7], atoms: 2 },
  "-NO2": { dTb: 152.54, dTc: 0.0437, dPc: 0.0064, cp: [2.59e1, -3.74e-3, 1.29e-4, -8.88e-8], atoms: 3 },
  // Sulfur
  "-SH": { dTb: 63.56, dTc: 0.0031, dPc: 0.0084, cp: [3.53e1, -7.58e-2, 1.85e-4, -1.03e-7], atoms: 2 },
  "-S-(non-ring)": { dTb: 68.78, dTc: 0.0119, dPc: 0.0049, cp: [1.96e1, -5.61e-3, 4.02e-5, -2.76e-8], atoms: 1 },
  "-S-(ring)": { dTb: 52.1, dTc: 0.0019, dPc: 0.0051, cp: [1.67e1, 4.81e-3, 2.77e-5, -2.11e-8], atoms: 1 },
};

const JOBACK_ALIASES: Record<string, string> = {
  "-OH": "-OH(alcohol)",
  "=O": ">C=O(non-ring)",
  ">C=O": ">C=O(non-ring)",
  "-O-": "-O-(non-ring)",
  ">NH": ">NH(non-ring)",
  ">N-": ">N-(non-ring)",
  "-S-": "-S-(non-ring)",
  "O=CH-(aldehyde)": "O=CH-",
  "-COO-(ester)": "-COO-",
  cH: "=CH-(ring)",
  c: "=C<(ring)",
};

interface SmilesAtom {
  elem: string;
  aromatic: boolean;
  explicitH: number;
  charge: number;
  bonds: Array<{ to: number; order: number }>;
}

function tokenizeSmilesToJobackGroups(smiles: string): Record<string, number> {
  const atoms: SmilesAtom[] = [];
  const stack: number[] = [];
  const ringOpens = new Map<string, { atom: number; order: number }>();
  let prevAtom = -1;
  let pendingOrder = 0;

  let i = 0;
  while (i < smiles.length) {
    const ch = smiles[i]!;
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if (ch === "(") {
      stack.push(prevAtom);
      i++;
      continue;
    }
    if (ch === ")") {
      prevAtom = stack.pop() ?? -1;
      i++;
      continue;
    }
    if (ch === "-") {
      pendingOrder = 1;
      i++;
      continue;
    }
    if (ch === "=") {
      pendingOrder = 2;
      i++;
      continue;
    }
    if (ch === "#") {
      pendingOrder = 3;
      i++;
      continue;
    }
    if (ch === ":") {
      pendingOrder = 1.5;
      i++;
      continue;
    }
    if (ch === ".") {
      prevAtom = -1;
      pendingOrder = 0;
      i++;
      continue;
    }

    // Ring closure digit or %nn
    if ((ch >= "0" && ch <= "9") || ch === "%") {
      let tag = ch;
      if (ch === "%") {
        tag = smiles.slice(i + 1, i + 3);
        i += 3;
      } else {
        i++;
      }
      const open = ringOpens.get(tag);
      if (open !== undefined) {
        const order =
          pendingOrder > 0
            ? pendingOrder
            : atoms[open.atom]!.aromatic && atoms[prevAtom]!.aromatic
              ? 1.5
              : open.order > 0
                ? open.order
                : 1;
        atoms[open.atom]!.bonds.push({ to: prevAtom, order });
        atoms[prevAtom]!.bonds.push({ to: open.atom, order });
        ringOpens.delete(tag);
      } else {
        ringOpens.set(tag, { atom: prevAtom, order: pendingOrder });
      }
      pendingOrder = 0;
      continue;
    }

    // Bracket atom [...]
    let elem = "";
    let aromatic = false;
    let explicitH = -1;
    let charge = 0;
    if (ch === "[") {
      const end = smiles.indexOf("]", i + 1);
      if (end < 0) throw new Error(`Unclosed '[' in SMILES: ${smiles}`);
      const inner = smiles.slice(i + 1, end);
      const m = /^(\d*)([A-Za-z]{1,2})(H\d*)?([+-]\d*)?/.exec(inner);
      if (!m) throw new Error(`Invalid bracket atom '[${inner}]' in SMILES.`);
      elem = m[2]!;
      aromatic = elem[0]! >= "a" && elem[0]! <= "z";
      elem = elem[0]!.toUpperCase() + elem.slice(1);
      if (m[3]) explicitH = m[3].length === 1 ? 1 : Number(m[3].slice(1));
      else explicitH = 0;
      if (m[4]) {
        const sign = m[4][0] === "-" ? -1 : 1;
        const mag = m[4].length > 1 ? Number(m[4].slice(1)) : 1;
        charge = sign * mag;
      }
      i = end + 1;
    } else {
      // Organic subset
      if (ch === "C" && smiles[i + 1] === "l") {
        elem = "Cl";
        i += 2;
      } else if (ch === "B" && smiles[i + 1] === "r") {
        elem = "Br";
        i += 2;
      } else if ("cnopsb".includes(ch)) {
        elem = ch.toUpperCase();
        aromatic = true;
        i++;
      } else if ("CNOPSFIB".includes(ch)) {
        elem = ch;
        i++;
      } else {
        throw new Error(`Unsupported SMILES token '${ch}' in "${smiles}".`);
      }
    }

    const idx = atoms.length;
    atoms.push({ elem, aromatic, explicitH, charge, bonds: [] });
    if (prevAtom >= 0) {
      const order = pendingOrder > 0 ? pendingOrder : aromatic && atoms[prevAtom]!.aromatic ? 1.5 : 1;
      atoms[prevAtom]!.bonds.push({ to: idx, order });
      atoms[idx]!.bonds.push({ to: prevAtom, order });
    }
    prevAtom = idx;
    pendingOrder = 0;
  }

  // Compute implicit hydrogens and ring membership (any atom reachable back to itself via cycle)
  const inRing = new Array<boolean>(atoms.length).fill(false);
  const visited = new Array<number>(atoms.length).fill(0);
  const parent = new Array<number>(atoms.length).fill(-1);
  const dfsCycle = (u: number, p: number): void => {
    visited[u] = 1;
    parent[u] = p;
    for (const b of atoms[u]!.bonds) {
      if (b.to === p) continue;
      if (visited[b.to] === 1) {
        inRing[b.to] = true;
        let cur = u;
        while (cur >= 0 && cur !== b.to) {
          inRing[cur] = true;
          cur = parent[cur]!;
        }
      } else if (visited[b.to] === 0) {
        dfsCycle(b.to, u);
      }
    }
    visited[u] = 2;
  };
  for (let u = 0; u < atoms.length; u++) {
    if (visited[u] === 0) dfsCycle(u, -1);
  }

  const defaultValence = (el: string): number => {
    switch (el) {
      case "C":
        return 4;
      case "N":
      case "P":
        return 3;
      case "O":
      case "S":
        return 2;
      default:
        return 1;
    }
  };

  const hydrogens = atoms.map((a) => {
    if (a.explicitH >= 0) return a.explicitH;
    const bondSum = a.bonds.reduce((acc, b) => acc + b.order, 0);
    const val = defaultValence(a.elem) + (a.elem === "N" && a.charge > 0 ? 1 : 0);
    return Math.max(0, Math.round(val - bondSum));
  });

  const consumed = new Array<boolean>(atoms.length).fill(false);
  const groups: Record<string, number> = {};
  const addGroup = (g: string): void => {
    groups[g] = (groups[g] ?? 0) + 1;
  };

  // Multi-atom composite Joback groups first: -COOH, -COO-, O=CH-, -NO2, -CN
  for (let u = 0; u < atoms.length; u++) {
    if (consumed[u]) continue;
    const a = atoms[u]!;
    if (a.elem === "C" && !a.aromatic) {
      const dblO = a.bonds.find((b) => atoms[b.to]!.elem === "O" && b.order === 2 && !consumed[b.to]);
      const sglO = a.bonds.find((b) => atoms[b.to]!.elem === "O" && b.order === 1 && !consumed[b.to]);
      if (dblO && sglO) {
        const oSgl = atoms[sglO.to]!;
        if (hydrogens[sglO.to] === 1 && oSgl.bonds.length === 1) {
          addGroup("-COOH");
          consumed[u] = true;
          consumed[dblO.to] = true;
          consumed[sglO.to] = true;
          continue;
        }
        if (oSgl.bonds.length === 2 && hydrogens[sglO.to] === 0) {
          addGroup("-COO-");
          consumed[u] = true;
          consumed[dblO.to] = true;
          consumed[sglO.to] = true;
          continue;
        }
      }
      if (dblO && hydrogens[u] === 1 && !inRing[u]) {
        addGroup("O=CH-");
        consumed[u] = true;
        consumed[dblO.to] = true;
        continue;
      }
      if (dblO) {
        addGroup(inRing[u] ? ">C=O(ring)" : ">C=O(non-ring)");
        consumed[u] = true;
        consumed[dblO.to] = true;
        continue;
      }
      const trpN = a.bonds.find((b) => atoms[b.to]!.elem === "N" && b.order === 3 && !consumed[b.to]);
      if (trpN) {
        addGroup("-CN");
        consumed[u] = true;
        consumed[trpN.to] = true;
        continue;
      }
    }
    if (a.elem === "N") {
      const oxs = a.bonds.filter((b) => atoms[b.to]!.elem === "O" && atoms[b.to]!.bonds.length === 1);
      if (oxs.length === 2) {
        addGroup("-NO2");
        consumed[u] = true;
        consumed[oxs[0]!.to] = true;
        consumed[oxs[1]!.to] = true;
      }
    }
  }

  // Remaining single-heavy-atom groups
  for (let u = 0; u < atoms.length; u++) {
    if (consumed[u]) continue;
    const a = atoms[u]!;
    const h = hydrogens[u]!;
    const ring = inRing[u]!;

    if (a.elem === "C") {
      if (a.aromatic) {
        addGroup(h >= 1 ? "=CH-(ring)" : "=C<(ring)");
      } else {
        const hasTriple = a.bonds.some((b) => b.order === 3);
        const dblCount = a.bonds.filter((b) => b.order === 2).length;
        if (hasTriple) {
          addGroup(h >= 1 ? "#CH" : "#C-");
        } else if (dblCount >= 2) {
          addGroup("=C=");
        } else if (dblCount === 1) {
          if (ring) addGroup(h >= 1 ? "=CH-(ring)" : "=C<(ring)");
          else if (h === 2) addGroup("=CH2");
          else if (h === 1) addGroup("=CH-");
          else addGroup("=C<");
        } else {
          if (ring) {
            if (h >= 2) addGroup("-CH2-(ring)");
            else if (h === 1) addGroup(">CH-(ring)");
            else addGroup(">C<(ring)");
          } else {
            if (h >= 3) addGroup("-CH3");
            else if (h === 2) addGroup("-CH2-");
            else if (h === 1) addGroup(">CH-");
            else addGroup(">C<");
          }
        }
      }
    } else if (a.elem === "O") {
      if (h === 1) {
        const attachedArom = a.bonds.some((b) => atoms[b.to]!.aromatic);
        addGroup(attachedArom ? "-OH(phenol)" : "-OH(alcohol)");
      } else if (a.bonds.some((b) => b.order === 2)) {
        addGroup("=O(other)");
      } else {
        addGroup(ring ? "-O-(ring)" : "-O-(non-ring)");
      }
    } else if (a.elem === "N") {
      if (h >= 2) addGroup("-NH2");
      else if (h === 1) addGroup(ring ? ">NH(ring)" : ">NH(non-ring)");
      else if (a.bonds.some((b) => b.order >= 1.5)) addGroup(ring ? "-N=(ring)" : "-N=(non-ring)");
      else addGroup(">N-(non-ring)");
    } else if (a.elem === "S") {
      if (h >= 1) addGroup("-SH");
      else addGroup(ring ? "-S-(ring)" : "-S-(non-ring)");
    } else if (a.elem === "F" || a.elem === "Cl" || a.elem === "Br" || a.elem === "I") {
      addGroup(`-${a.elem}`);
    }
  }

  return groups;
}

export interface JobackPropertiesResult {
  /** Estimated normal boiling point (K). */
  readonly Tb: number;
  /** Estimated critical temperature (K). */
  readonly Tc: number;
  /** Estimated critical pressure (Pa). */
  readonly Pc: number;
  /** Estimated acentric factor (-) via Lee-Kesler correlation. */
  readonly omega: number;
  /** Ideal-gas heat capacity polynomial coefficients [a0, a1, a2, a3] in J/(mol*K) for Cp(T) = sum a_k T^k. */
  readonly cpCoeffs: readonly [number, number, number, number];
  /** Resolved Joback functional group counts used in estimation. */
  readonly groups: Record<string, number>;
}

/**
 * Estimates normal boiling point, critical properties (Tc, Pc), acentric factor (omega),
 * and ideal-gas Cp polynomial coefficients using the Joback group-contribution method.
 *
 * Accepts either explicit group counts (`Record<string, number>`) or a SMILES string.
 */
export function estimateJobackProperties(
  groupsOrSmiles: string | Readonly<Record<string, number>>,
): JobackPropertiesResult {
  const rawGroups = typeof groupsOrSmiles === "string" ? tokenizeSmilesToJobackGroups(groupsOrSmiles) : groupsOrSmiles;

  const resolvedGroups: Record<string, number> = {};
  let sumTb = 0;
  let sumTc = 0;
  let sumPc = 0;
  let nAtoms = 0;
  let cpA = -37.93;
  let cpB = 0.21;
  let cpC = -3.91e-4;
  let cpD = 2.06e-7;

  for (const [key, count] of Object.entries(rawGroups)) {
    if (!count || count <= 0) continue;
    const canonical = JOBACK_GROUPS[key] ? key : (JOBACK_ALIASES[key] ?? key);
    const data = JOBACK_GROUPS[canonical];
    if (!data) {
      throw new Error(`Unknown Joback functional group '${key}'.`);
    }
    resolvedGroups[canonical] = (resolvedGroups[canonical] ?? 0) + count;
    sumTb += count * data.dTb;
    sumTc += count * data.dTc;
    sumPc += count * data.dPc;
    nAtoms += count * data.atoms;
    cpA += count * data.cp[0];
    cpB += count * data.cp[1];
    cpC += count * data.cp[2];
    cpD += count * data.cp[3];
  }

  if (nAtoms === 0) {
    throw new Error("At least one valid Joback functional group is required.");
  }

  const Tb = 198.2 + sumTb;
  const tcDenom = 0.584 + 0.965 * sumTc - sumTc * sumTc;
  const Tc = Tb / Math.max(1e-6, tcDenom);
  const pcBarSqrtInv = Math.max(1e-4, 0.113 + 0.0032 * nAtoms - sumPc);
  const Pc = (1 / (pcBarSqrtInv * pcBarSqrtInv)) * 1e5; // Pa

  // Lee-Kesler correlation for acentric factor omega
  const Tbr = Math.min(0.99, Math.max(0.1, Tb / Tc));
  const lnPr = Math.log(101325 / Pc); // ln(P_atm / Pc)
  const f0 = lnPr - 5.92714 + 6.09648 / Tbr + 1.28862 * Math.log(Tbr) - 0.169347 * Math.pow(Tbr, 6);
  const f1 = 15.2518 - 15.6875 / Tbr - 13.4721 * Math.log(Tbr) + 0.43577 * Math.pow(Tbr, 6);
  const omega = Math.abs(f1) > 1e-8 ? f0 / f1 : 0.2;

  return {
    Tb,
    Tc,
    Pc,
    omega,
    cpCoeffs: [cpA, cpB, cpC, cpD],
    groups: resolvedGroups,
  };
}
