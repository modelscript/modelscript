// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AssemblyScript Biochemical & Thermodynamic Kernels (`@modelscript/simulate`).
 *
 * Implements zero-allocation WebAssembly linear-memory kernels for:
 *   - `solveCubicEosRootWasm`: Viète/Cardano physical root solver for Z^3 + c2*Z^2 + c1*Z + c0 = 0
 *   - `solveRachfordRiceWasm`: Pole-bracketed Newton/bisection Rachford-Rice flash solver
 *   - `prCompressibilityFactorWasm`: Peng-Robinson cubic EOS mixture compressibility factor (Z_L / Z_V)
 */

const R_GAS_WASM: f64 = 8.314462618;
const PR_OMEGA_A: f64 = 0.45724;
const PR_OMEGA_B: f64 = 0.0778;

@inline
function cbrtF64(x: f64): f64 {
  if (x == 0.0) return 0.0;
  return x < 0.0 ? -Math.pow(-x, 1.0 / 3.0) : Math.pow(x, 1.0 / 3.0);
}

/**
 * Solves monic cubic `Z^3 + c2 * Z^2 + c1 * Z + c0 = 0` for the physical compressibility root `Z > B`.
 * When `selectVapor == 0`, returns the liquid-like smallest physical root `Z_L`.
 * When `selectVapor != 0`, returns the vapor-like largest physical root `Z_V`.
 */
export function solveCubicEosRootWasm(
  c2: f64,
  c1: f64,
  c0: f64,
  B: f64,
  selectVapor: i32,
): f64 {
  const thirdC2 = c2 / 3.0;
  const p = c1 - c2 * thirdC2;
  const q = (2.0 * c2 * c2 * c2) / 27.0 - (c1 * c2) / 3.0 + c0;
  const disc = (q * q) / 4.0 + (p * p * p) / 27.0;

  let r0: f64 = 0.0;
  let r1: f64 = 0.0;
  let r2: f64 = 0.0;
  let nRoots: i32 = 0;

  if (disc <= 1e-15) {
    if (Math.abs(p) < 1e-15 && Math.abs(q) < 1e-15) {
      r0 = -thirdC2;
      nRoots = 1;
    } else {
      const r = 2.0 * Math.sqrt(Math.max(0.0, -p / 3.0));
      let arg: f64 = r > 1e-15 ? (3.0 * q) / (p * r) : 0.0;
      if (arg > 1.0) arg = 1.0;
      if (arg < -1.0) arg = -1.0;
      const phi = Math.acos(arg);
      r0 = r * Math.cos(phi / 3.0) - thirdC2;
      r1 = r * Math.cos((phi - 2.0 * Math.PI) / 3.0) - thirdC2;
      r2 = r * Math.cos((phi - 4.0 * Math.PI) / 3.0) - thirdC2;
      nRoots = 3;
    }
  } else {
    const sqrtDisc = Math.sqrt(disc);
    const u = cbrtF64(-q / 2.0 + sqrtDisc);
    const v = cbrtF64(-q / 2.0 - sqrtDisc);
    r0 = u + v - thirdC2;
    nRoots = 1;
  }

  const threshold = B + 1e-12;
  let minPhys: f64 = Infinity;
  let maxPhys: f64 = -Infinity;
  let maxAny: f64 = r0;
  let foundPhys = false;

  for (let i: i32 = 0; i < nRoots; i++) {
    const z = i == 0 ? r0 : i == 1 ? r1 : r2;
    if (z > maxAny) maxAny = z;
    if (z > threshold) {
      if (!foundPhys || z < minPhys) minPhys = z;
      if (!foundPhys || z > maxPhys) maxPhys = z;
      foundPhys = true;
    }
  }

  if (!foundPhys) {
    return Math.max(B + 1e-9, maxAny);
  }
  return selectVapor != 0 ? maxPhys : minPhys;
}

/**
 * Solves the isothermal Rachford-Rice equation:
 *   sum_{i=0}^{n-1} z_i * (K_i - 1) / (1 + beta * (K_i - 1)) = 0
 * returning vapor fraction `beta` in `[0, 1]`.
 */
export function solveRachfordRiceWasm(n: i32, zPtr: usize, kPtr: usize): f64 {
  if (n <= 0 || zPtr == 0 || kPtr == 0) return 0.0;

  let zSum: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    const zi = Math.max(0.0, load<f64>(zPtr + (<usize>i << 3)));
    zSum += zi;
  }
  if (zSum <= 0.0) return 0.0;

  let f0: f64 = 0.0;
  let f1: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    const zi = Math.max(0.0, load<f64>(zPtr + (<usize>i << 3))) / zSum;
    const ki = load<f64>(kPtr + (<usize>i << 3));
    const safeKi = ki > 1e-30 ? ki : 1e-30;
    f0 += zi * (ki - 1.0);
    f1 += (zi * (ki - 1.0)) / safeKi;
  }
  if (f0 <= 0.0) return 0.0;
  if (f1 >= 0.0) return 1.0;

  let betaMin: f64 = 0.0;
  let betaMax: f64 = 1.0;
  for (let i: i32 = 0; i < n; i++) {
    const ki = load<f64>(kPtr + (<usize>i << 3));
    if (ki > 1.0) {
      const pole = -1.0 / (ki - 1.0);
      if (pole > betaMin && pole < 1.0) {
        const cand = pole + 1e-12;
        if (cand > betaMin) betaMin = cand;
      }
    } else if (ki < 1.0) {
      const pole = 1.0 / (1.0 - ki);
      if (pole < betaMax && pole > 0.0) {
        const cand = pole - 1e-12;
        if (cand < betaMax) betaMax = cand;
      }
    }
  }

  let lo = betaMin;
  let hi = betaMax;
  let beta = 0.5 * (lo + hi);

  for (let iter: i32 = 0; iter < 60; iter++) {
    let f: f64 = 0.0;
    let df: f64 = 0.0;
    for (let i: i32 = 0; i < n; i++) {
      const zi = Math.max(0.0, load<f64>(zPtr + (<usize>i << 3))) / zSum;
      const km1 = load<f64>(kPtr + (<usize>i << 3)) - 1.0;
      const denom = 1.0 + beta * km1;
      f += (zi * km1) / denom;
      df -= (zi * km1 * km1) / (denom * denom);
    }
    if (Math.abs(f) < 1e-13) break;
    if (f > 0.0) lo = beta;
    else hi = beta;

    const newton = Math.abs(df) > 1e-30 ? beta - f / df : 0.5 * (lo + hi);
    if (newton > lo && newton < hi) {
      beta = newton;
    } else {
      beta = 0.5 * (lo + hi);
    }
    if (hi - lo < 1e-13) break;
  }

  return beta;
}

/**
 * Computes the Peng-Robinson (PR) cubic EOS mixture compressibility factor `Z`
 * (`selectVapor == 0` -> `Z_L`, `selectVapor != 0` -> `Z_V`) directly in linear memory.
 * `kijPtr` may be `0` to assume zero binary interaction parameters.
 */
export function prCompressibilityFactorWasm(
  n: i32,
  xPtr: usize,
  tcPtr: usize,
  pcPtr: usize,
  omegaPtr: usize,
  kijPtr: usize,
  T: f64,
  P: f64,
  selectVapor: i32,
): f64 {
  if (n <= 0 || T <= 0.0 || P <= 0.0 || xPtr == 0 || tcPtr == 0 || pcPtr == 0 || omegaPtr == 0) {
    return NaN;
  }

  let xSum: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    xSum += Math.max(0.0, load<f64>(xPtr + (<usize>i << 3)));
  }
  if (xSum <= 0.0) return NaN;

  const qPtr = heap.alloc(<usize>n << 3);
  const xNormPtr = heap.alloc(<usize>n << 3);
  let bMix: f64 = 0.0;

  for (let i: i32 = 0; i < n; i++) {
    const off = <usize>i << 3;
    const xi = Math.max(0.0, load<f64>(xPtr + off)) / xSum;
    store<f64>(xNormPtr + off, xi);

    const tc = load<f64>(tcPtr + off);
    const pc = load<f64>(pcPtr + off);
    const w = load<f64>(omegaPtr + off);
    if (tc <= 0.0 || pc <= 0.0) {
      heap.free(qPtr);
      heap.free(xNormPtr);
      return NaN;
    }

    const m =
      w > 0.49
        ? 0.379642 + 1.48503 * w - 0.164423 * w * w + 0.016666 * w * w * w
        : 0.37464 + 1.54226 * w - 0.26992 * w * w;
    const ac = (PR_OMEGA_A * R_GAS_WASM * R_GAS_WASM * tc * tc) / pc;
    const qi = Math.sqrt(ac) * (1.0 + m * (1.0 - Math.sqrt(T / tc)));
    store<f64>(qPtr + off, qi);

    const bi = (PR_OMEGA_B * R_GAS_WASM * tc) / pc;
    bMix += xi * bi;
  }

  let aMix: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    const xi = load<f64>(xNormPtr + (<usize>i << 3));
    const qi = load<f64>(qPtr + (<usize>i << 3));
    for (let j: i32 = 0; j < n; j++) {
      const xj = load<f64>(xNormPtr + (<usize>j << 3));
      const qj = load<f64>(qPtr + (<usize>j << 3));
      const k = kijPtr != 0 ? load<f64>(kijPtr + (<usize>(i * n + j) << 3)) : 0.0;
      aMix += xi * xj * qi * qj * (1.0 - k);
    }
  }

  heap.free(qPtr);
  heap.free(xNormPtr);

  const RT = R_GAS_WASM * T;
  const A = (aMix * P) / (RT * RT);
  const B = (bMix * P) / RT;

  const c2 = -(1.0 - B);
  const c1 = A - 3.0 * B * B - 2.0 * B;
  const c0 = -(A * B - B * B - B * B * B);

  return solveCubicEosRootWasm(c2, c1, c0, B, selectVapor);
}
