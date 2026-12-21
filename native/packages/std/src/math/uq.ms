// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-dependency Stochastic & Uncertainty Quantification (UQ) library:
//   - Counter-based Philox4x32-10 PRNG (Salmon et al. SC11) + key splitting + Box-Muller
//   - Low-discrepancy Sobol QMC sequence (up to 4D, Gray-code direction numbers)
//   - Welford streaming mean/variance & Jansen (1999) first-order / total-effect Sobol indices
//   - Unscented Transform (Julier-Uhlmann sigma points via Cholesky)
//   - Polynomial Chaos Expansion (orthonormal Hermite & Legendre + Sudret Sobol indices)
//   - P-Box & Kushner-Dynkin stochastic barrier failure probability bound
import { abs, cos, isNaN, log, max, min, sin, sqrt, TAU } from "@modelscript/std/core/math";
import { alloc } from "@modelscript/std/mem/arena";
import { MonomialBasis } from "./reach";

// ─── 1. Counter-Based Philox4x32-10 PRNG ─────────────────────────────────────

const PHILOX_M0: u64 = 0xD2511F53u64;
const PHILOX_M1: u64 = 0xCD9E8D57u64;
const PHILOX_W0: u32 = 0x9E3779B9u32;
const PHILOX_W1: u32 = 0xBB67AE85u32;

export struct PhiloxKey {
  k0: u32;
  k1: u32;
}

export struct Philox4x32Out {
  r0: u32;
  r1: u32;
  r2: u32;
  r3: u32;
}

export function philox4x32_10(c0: u32, c1: u32, c2: u32, c3: u32, key: PhiloxKey): Philox4x32Out {
  let x0 = c0;
  let x1 = c1;
  let x2 = c2;
  let x3 = c3;
  let k0 = key.k0;
  let k1 = key.k1;
  for (let round = 0; round < 10; round += 1) {
    let p0: u64 = PHILOX_M0 * (x0 as u64);
    let p1: u64 = PHILOX_M1 * (x2 as u64);
    let lo0 = (p0 & 0xffffffffu64) as u32;
    let hi0 = (p0 >> 32u64) as u32;
    let lo1 = (p1 & 0xffffffffu64) as u32;
    let hi1 = (p1 >> 32u64) as u32;
    x0 = hi1 ^ x1 ^ k0;
    x1 = lo1;
    x2 = hi0 ^ x3 ^ k1;
    x3 = lo0;
    k0 = k0 + PHILOX_W0;
    k1 = k1 + PHILOX_W1;
  }
  return Philox4x32Out { r0: x0, r1: x1, r2: x2, r3: x3 };
}

export function philoxSplit(key: PhiloxKey, tag: u32): PhiloxKey {
  let h = philox4x32_10(tag, 0u32, 0x9e3779b9u32, 0x7f4a7c15u32, key);
  return PhiloxKey { k0: h.r0, k1: h.r1 };
}

// Strict open-interval uniform sample in (0, 1).
export function philoxUniformF64(u: u32): f64 {
  return ((u as f64) + 0.5) / 4294967296.0;
}

// Box-Muller transform producing two independent standard normal variates.
export function philoxBoxMuller(u0: u32, u1: u32, outZ: f64*): void {
  unsafe {
    let a = philoxUniformF64(u0);
    let b = philoxUniformF64(u1);
    let rad = sqrt(-2.0 * log(a));
    let theta = TAU * b;
    outZ[0] = rad * cos(theta);
    outZ[1] = rad * sin(theta);
  }
}

// ─── 2. Low-Discrepancy Sobol QMC Generator (up to 4D) ───────────────────────

// Bit-reversed Van der Corput base-2 radical inverse in [0, 1).
export function sobolSample1D(index: u32): f64 {
  let x = index;
  let v = 0u32;
  for (let bit = 0; bit < 32; bit += 1) {
    v = (v << 1u32) | (x & 1u32);
    x = x >> 1u32;
  }
  return (v as f64) / 4294967296.0;
}

// Standard Joe-Kuo Sobol direction numbers (32-bit scaled) for dims 1..3.
// dim 0: Van der Corput (x)
// dim 1: s=1, a=0 (x+1)        m_1 = [1]
// dim 2: s=2, a=1 (x^2+x+1)    m_1..2 = [1, 3]
// dim 3: s=3, a=1 (x^3+x+1)    m_1..3 = [1, 3, 1]
function sobolDirVal(dim: i32, bitIdx: i32): u32 {
  unsafe {
    if (dim == 0) {
      return 1u32 << ((31 - bitIdx) as u32);
    }
    // Compute direction numbers up to bitIdx (small <= 31).
    let v = alloc(32 * 4) as u32*;
    if (dim == 1) {
      v[0] = 1u32 << 31u32;
      for (let i = 1; i <= bitIdx; i += 1) {
        v[i] = v[i - 1] ^ (v[i - 1] >> 1u32);
      }
      return v[bitIdx];
    }
    if (dim == 2) {
      v[0] = 1u32 << 31u32;
      v[1] = 3u32 << 30u32;
      for (let i = 2; i <= bitIdx; i += 1) {
        v[i] = v[i - 1] ^ v[i - 2] ^ (v[i - 2] >> 2u32);
      }
      return v[bitIdx];
    }
    // dim == 3: s=3, a=1 (x^3 + x + 1)
    v[0] = 1u32 << 31u32;
    v[1] = 3u32 << 30u32;
    v[2] = 1u32 << 29u32;
    for (let i = 3; i <= bitIdx; i += 1) {
      v[i] = v[i - 2] ^ v[i - 3] ^ (v[i - 3] >> 3u32);
    }
    return v[bitIdx];
  }
}

export function sobolSampleND(index: u32, dim: i32, outPt: f64*): void {
  unsafe {
    let gray = index ^ (index >> 1u32);
    let dMax = dim if dim <= 4 else 4;
    for (let d = 0; d < dMax; d += 1) {
      let acc = 0u32;
      let g = gray;
      let b = 0;
      while (g != 0u32 && b < 32) {
        if ((g & 1u32) != 0u32) {
          acc = acc ^ sobolDirVal(d, b);
        }
        g = g >> 1u32;
        b += 1;
      }
      outPt[d] = (acc as f64) / 4294967296.0;
    }
    for (let d = dMax; d < dim; d += 1) {
      outPt[d] = sobolSample1D(index + (d as u32) * 2654435761u32);
    }
  }
}

// ─── 3. Welford Statistics & Jansen Sobol Sensitivity ────────────────────────

export struct UqSummary {
  count: i32;
  mean: f64;
  variance: f64;
  stdDev: f64;
}

export function uqMeanVar(vals: f64*, n: i32): UqSummary {
  unsafe {
    if (n <= 0) {
      return UqSummary { count: 0, mean: 0.0, variance: 0.0, stdDev: 0.0 };
    }
    let mean = 0.0;
    let m2 = 0.0;
    for (let i = 0; i < n; i += 1) {
      let k = (i + 1) as f64;
      let d = vals[i] - mean;
      mean += d / k;
      let d2 = vals[i] - mean;
      m2 += d * d2;
    }
    let v = (m2 / ((n - 1) as f64)) if n > 1 else 0.0;
    return UqSummary {
      count: n,
      mean: mean,
      variance: v,
      stdDev: sqrt(max(0.0, v)),
    };
  }
}

// Jansen (1999) First-Order Sobol Sensitivity Index:
//   S_i = 1 - (1/(2N) * sum((yB - yAB_i)^2)) / Var(yA)
export function uqSobolFirstOrder(yA: f64*, yB: f64*, yABi: f64*, n: i32): f64 {
  unsafe {
    if (n <= 1) return 0.0;
    let s = uqMeanVar(yA, n);
    if (s.variance <= 1e-18 || isNaN(s.variance)) return 0.0;
    let diffSq = 0.0;
    for (let k = 0; k < n; k += 1) {
      let d = yB[k] - yABi[k];
      diffSq += d * d;
    }
    let vEst = diffSq / (2.0 * (n as f64));
    return 1.0 - vEst / s.variance;
  }
}

// Jansen (1999) Total-Effect Sobol Sensitivity Index:
//   S_Ti = (1/(2N) * sum((yA - yAB_i)^2)) / Var(yA)
export function uqSobolTotalEffect(yA: f64*, yABi: f64*, n: i32): f64 {
  unsafe {
    if (n <= 1) return 0.0;
    let s = uqMeanVar(yA, n);
    if (s.variance <= 1e-18 || isNaN(s.variance)) return 0.0;
    let diffSq = 0.0;
    for (let k = 0; k < n; k += 1) {
      let d = yA[k] - yABi[k];
      diffSq += d * d;
    }
    let vEst = diffSq / (2.0 * (n as f64));
    return vEst / s.variance;
  }
}

// ─── 4. Unscented Transform (Julier-Uhlmann Sigma Points) ────────────────────

function choleskyLower(a: f64*, n: i32, outL: f64*): bool {
  unsafe {
    for (let i = 0; i < n * n; i += 1) outL[i] = 0.0;
    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j <= i; j += 1) {
        let sum = a[i * n + j];
        for (let k = 0; k < j; k += 1) {
          sum -= outL[i * n + k] * outL[j * n + k];
        }
        if (i == j) {
          if (sum <= 0.0 || isNaN(sum)) return false;
          outL[i * n + i] = sqrt(sum);
        } else {
          outL[i * n + j] = sum / outL[j * n + j];
        }
      }
    }
    return true;
  }
}

export function utPropagate(
  f: (f64*, f64*, usize) => void,
  ctx: usize,
  muX: f64*,
  covX: f64*,
  nx: i32,
  ny: i32,
  alpha: f64,
  beta: f64,
  kappa: f64,
  outMuY: f64*,
  outCovY: f64*
): bool {
  unsafe {
    if (nx <= 0 || ny <= 0) return false;
    let nF = nx as f64;
    let lam = alpha * alpha * (nF + kappa) - nF;
    let scale = nF + lam;
    if (scale <= 0.0) return false;
    let sqrtScale = sqrt(scale);

    let L = alloc(((nx * nx) as usize) * 8) as f64*;
    if (!choleskyLower(covX, nx, L)) return false;

    let nSig = 2 * nx + 1;
    let wm0 = lam / scale;
    let wc0 = wm0 + (1.0 - alpha * alpha + beta);
    let wi = 0.5 / scale;

    let xPt = alloc((nx as usize) * 8) as f64*;
    let yPts = alloc(((nSig * ny) as usize) * 8) as f64*;

    // Sigma point 0: muX
    for (let i = 0; i < nx; i += 1) xPt[i] = muX[i];
    f(xPt, yPts, ctx);

    // Sigma points 1..nx (+col) and nx+1..2*nx (-col)
    for (let col = 0; col < nx; col += 1) {
      for (let i = 0; i < nx; i += 1) {
        xPt[i] = muX[i] + sqrtScale * L[i * nx + col];
      }
      f(xPt, (yPts as usize + (((1 + col) * ny * 8) as usize)) as f64*, ctx);
      for (let i = 0; i < nx; i += 1) {
        xPt[i] = muX[i] - sqrtScale * L[i * nx + col];
      }
      f(xPt, (yPts as usize + (((1 + nx + col) * ny * 8) as usize)) as f64*, ctx);
    }

    for (let j = 0; j < ny; j += 1) {
      let m = wm0 * yPts[j];
      for (let s = 1; s < nSig; s += 1) {
        m += wi * yPts[s * ny + j];
      }
      outMuY[j] = m;
    }

    for (let j = 0; j < ny * ny; j += 1) outCovY[j] = 0.0;
    for (let s = 0; s < nSig; s += 1) {
      let wc = wc0 if s == 0 else wi;
      let yRow = s * ny;
      for (let i = 0; i < ny; i += 1) {
        let di = yPts[yRow + i] - outMuY[i];
        for (let j = 0; j < ny; j += 1) {
          let dj = yPts[yRow + j] - outMuY[j];
          outCovY[i * ny + j] += wc * di * dj;
        }
      }
    }
    return true;
  }
}

// ─── 5. Polynomial Chaos Expansion (Hermite / Legendre + Sudret Sobol) ───────

export const PCE_HERMITE: i32 = 0;
export const PCE_LEGENDRE: i32 = 1;

// Evaluates orthonormal 1D basis polynomials up to degree `maxDeg` at `xi`:
//   - PCE_HERMITE:  probabilists' He_k(xi) / sqrt(k!)  (orthonormal w.r.t. N(0, 1))
//   - PCE_LEGENDRE: sqrt(2k+1) * P_k(xi)               (orthonormal w.r.t. U(-1, 1))
export function evalOrthonormalPoly1D(basisKind: i32, maxDeg: i32, xi: f64, out: f64*): void {
  unsafe {
    out[0] = 1.0;
    if (maxDeg <= 0) return;
    if (basisKind == PCE_HERMITE) {
      let rawPrev = 1.0;
      let rawCur = xi;
      out[1] = xi;
      let fact = 1.0;
      for (let k = 2; k <= maxDeg; k += 1) {
        let kF = k as f64;
        let rawNext = xi * rawCur - (kF - 1.0) * rawPrev;
        fact *= kF;
        out[k] = rawNext / sqrt(fact);
        rawPrev = rawCur;
        rawCur = rawNext;
      }
    } else {
      let rawPrev = 1.0;
      let rawCur = xi;
      out[1] = sqrt(3.0) * xi;
      for (let k = 2; k <= maxDeg; k += 1) {
        let kF = k as f64;
        let rawNext = ((2.0 * kF - 1.0) * xi * rawCur - (kF - 1.0) * rawPrev) / kF;
        out[k] = sqrt(2.0 * kF + 1.0) * rawNext;
        rawPrev = rawCur;
        rawCur = rawNext;
      }
    }
  }
}

function solveDenseLinear(a: f64*, b: f64*, n: i32, outX: f64*): bool {
  unsafe {
    for (let col = 0; col < n; col += 1) {
      let pivRow = col;
      let best = abs(a[col * n + col]);
      for (let r = col + 1; r < n; r += 1) {
        let v = abs(a[r * n + col]);
        if (v > best) {
          best = v;
          pivRow = r;
        }
      }
      if (best < 1e-15 || isNaN(best)) return false;
      if (pivRow != col) {
        for (let c = col; c < n; c += 1) {
          let tmp = a[col * n + c];
          a[col * n + c] = a[pivRow * n + c];
          a[pivRow * n + c] = tmp;
        }
        let tb = b[col];
        b[col] = b[pivRow];
        b[pivRow] = tb;
      }
      let diag = a[col * n + col];
      for (let r = col + 1; r < n; r += 1) {
        let factor = a[r * n + col] / diag;
        a[r * n + col] = 0.0;
        for (let c = col + 1; c < n; c += 1) {
          a[r * n + c] -= factor * a[col * n + c];
        }
        b[r] -= factor * b[col];
      }
    }
    let r = n - 1;
    while (r >= 0) {
      let s = b[r];
      for (let c = r + 1; c < n; c += 1) s -= a[r * n + c] * outX[c];
      outX[r] = s / a[r * n + r];
      if (isNaN(outX[r])) return false;
      r -= 1;
    }
    return true;
  }
}

export class PceSurrogate {
  basis: MonomialBasis;
  basisKind: i32;
  coeffs: f64*;

  constructor(numVars: i32, order: i32, basisKind: i32) {
    unsafe {
      this.basis = new MonomialBasis(numVars, order);
      this.basisKind = basisKind;
      let m = this.basis.totalMonomials;
      this.coeffs = alloc((m as usize) * 8) as f64*;
      for (let i = 0; i < m; i += 1) this.coeffs[i] = 0.0;
    }
  }

  private evalBasisRow(x: f64*, polyBuf: f64*, outRow: f64*): void {
    unsafe {
      let nv = this.basis.numVars;
      let ord = this.basis.order;
      let stride = ord + 1;
      for (let v = 0; v < nv; v += 1) {
        evalOrthonormalPoly1D(this.basisKind, ord, x[v], (polyBuf as usize + ((v * stride * 8) as usize)) as f64*);
      }
      let m = this.basis.totalMonomials;
      for (let i = 0; i < m; i += 1) {
        let val = 1.0;
        let off = i * nv;
        for (let v = 0; v < nv; v += 1) {
          let deg = this.basis.exps[off + v];
          if (deg > 0) val *= polyBuf[v * stride + deg];
        }
        outRow[i] = val;
      }
    }
  }

  // Fits via ridge-regularized normal equations: (Phi^T Phi + ridge * I) c = Phi^T y.
  fit(samples: f64*, y: f64*, nSamples: i32, ridge: f64): bool {
    unsafe {
      let nv = this.basis.numVars;
      let m = this.basis.totalMonomials;
      let ord = this.basis.order;
      if (nSamples < m) return false;

      let polyBuf = alloc(((nv * (ord + 1)) as usize) * 8) as f64*;
      let row = alloc((m as usize) * 8) as f64*;
      let ata = alloc(((m * m) as usize) * 8) as f64*;
      let aty = alloc((m as usize) * 8) as f64*;
      for (let i = 0; i < m * m; i += 1) ata[i] = 0.0;
      for (let i = 0; i < m; i += 1) aty[i] = 0.0;

      for (let s = 0; s < nSamples; s += 1) {
        let sPtr = (samples as usize + ((s * nv * 8) as usize)) as f64*;
        this.evalBasisRow(sPtr, polyBuf, row);
        let ys = y[s];
        for (let i = 0; i < m; i += 1) {
          let ri = row[i];
          aty[i] += ri * ys;
          for (let j = 0; j < m; j += 1) {
            ata[i * m + j] += ri * row[j];
          }
        }
      }
      if (ridge > 0.0) {
        for (let i = 0; i < m; i += 1) ata[i * m + i] += ridge;
      }
      return solveDenseLinear(ata, aty, m, this.coeffs);
    }
  }

  eval(x: f64*): f64 {
    unsafe {
      let nv = this.basis.numVars;
      let m = this.basis.totalMonomials;
      let ord = this.basis.order;
      let polyBuf = alloc(((nv * (ord + 1)) as usize) * 8) as f64*;
      let row = alloc((m as usize) * 8) as f64*;
      this.evalBasisRow(x, polyBuf, row);
      let acc = 0.0;
      for (let i = 0; i < m; i += 1) acc += this.coeffs[i] * row[i];
      return acc;
    }
  }

  mean(): f64 {
    unsafe {
      return this.coeffs[0];
    }
  }

  variance(): f64 {
    unsafe {
      let m = this.basis.totalMonomials;
      let v = 0.0;
      for (let i = 1; i < m; i += 1) {
        v += this.coeffs[i] * this.coeffs[i];
      }
      return v;
    }
  }

  sobolFirstOrder(varIdx: i32): f64 {
    unsafe {
      let totVar = this.variance();
      if (totVar <= 1e-18) return 0.0;
      let nv = this.basis.numVars;
      let m = this.basis.totalMonomials;
      let acc = 0.0;
      for (let i = 1; i < m; i += 1) {
        let off = i * nv;
        if (this.basis.exps[off + varIdx] <= 0) continue;
        let onlyThis = true;
        for (let v = 0; v < nv; v += 1) {
          if (v != varIdx && this.basis.exps[off + v] != 0) {
            onlyThis = false;
            break;
          }
        }
        if (onlyThis) acc += this.coeffs[i] * this.coeffs[i];
      }
      return acc / totVar;
    }
  }

  sobolTotalOrder(varIdx: i32): f64 {
    unsafe {
      let totVar = this.variance();
      if (totVar <= 1e-18) return 0.0;
      let nv = this.basis.numVars;
      let m = this.basis.totalMonomials;
      let acc = 0.0;
      for (let i = 1; i < m; i += 1) {
        if (this.basis.exps[i * nv + varIdx] > 0) {
          acc += this.coeffs[i] * this.coeffs[i];
        }
      }
      return acc / totVar;
    }
  }
}

// ─── 6. P-Box & Kushner-Dynkin Stochastic Barrier ────────────────────────────

export struct PBox {
  meanLo: f64;
  meanHi: f64;
  varLo: f64;
  varHi: f64;
}

// Kushner-Dynkin supermartingale failure probability upper bound:
//   P(sup_{0 <= t <= T} V(x_t) >= gamma) <= (V(x_0) + max(0, c) * T) / gamma
export function kushnerDynkinFailureBound(
  v0: f64,
  driftBoundC: f64,
  horizonT: f64,
  thresholdGamma: f64
): f64 {
  if (thresholdGamma <= 0.0) return 1.0;
  let num = max(0.0, v0) + max(0.0, driftBoundC) * max(0.0, horizonT);
  return min(1.0, max(0.0, num / thresholdGamma));
}
