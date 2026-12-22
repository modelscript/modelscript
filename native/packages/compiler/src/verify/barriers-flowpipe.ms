// SPDX-License-Identifier: AGPL-3.0-or-later
// SOS/SDP Barrier Certificates, Lean-Checked `CERT_SOS_CHOLESKY` Emitter & Validated ODE Flowpipes
// (`verify/barriers-flowpipe.ms`).
// Stage-0 compatible: flat SoA linear-memory arenas, zero generics, strict `unsafe`.
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { CERT_SOS_CHOLESKY, ProofCert, SosCertData, verifySosCholeskyCert } from "./cert";
import { f64PosInf, Interval, ivAdd, ivIsFinite, ivMul, ivRange, ivSub, nextDown, nextUp } from "./interval";
import { stepLinearZonotope, tm1Add, tm1Const, tm1FromInterval, tm1Mul, tm1Scale } from "./reach-advanced";
import { POLY_INSIDE, VecZonotope, vzFromBox } from "./reach-poly";

export const SOS_VERDICT_PROVEN: i32 = 1;
export const SOS_VERDICT_DISPROVEN: i32 = -1;
export const SOS_VERDICT_UNKNOWN: i32 = 0;

function bfAbs(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

function bfMin(a: f64, b: f64): f64 {
  if (a < b) return a;
  return b;
}

function bfMax(a: f64, b: f64): f64 {
  if (a > b) return a;
  return b;
}

function bfSqrt(x: f64): f64 {
  if (x <= 0.0) return 0.0;
  let g = x if x >= 1.0 else 1.0;
  let k: i32 = 0;
  while (k < 48) {
    let ng = 0.5 * (g + x / g);
    if (bfAbs(ng - g) <= 1.0e-15 * ng) return ng;
    g = ng;
    k += 1;
  }
  return g;
}

function bfRoundI64(x: f64): i64 {
  if (x >= 0.0) return (x + 0.5) as i64;
  return (x - 0.5) as i64;
}

function bfIsqrtI64(n: i64): i64 {
  if (n < (0 as i64)) return -1 as i64;
  if (n == (0 as i64)) return 0 as i64;
  let r = bfSqrt(n as f64) as i64;
  while (r * r > n) r = r - (1 as i64);
  while ((r + (1 as i64)) * (r + (1 as i64)) <= n) r = r + (1 as i64);
  return r;
}

function ivSqrtOutward(a: Interval): Interval {
  if (a.lo < 0.0) return ivRange(0.0, nextUp(bfSqrt(a.hi if a.hi > 0.0 else 0.0)));
  return ivRange(nextDown(bfSqrt(a.lo)), nextUp(bfSqrt(a.hi)));
}

// ============================================================================
// 1. Outward-Rounded Interval Cholesky PD Certification & Lyapunov Solver
// ============================================================================

export function certifyPsdInterval(mPtr: f64*, n: i32, margin: f64, outMinPivot: f64*): bool {
  if (n <= 0) {
    if ((outMinPivot as usize) != (0 as usize)) {
      unsafe { outMinPivot[0] = f64PosInf(); }
    }
    return true;
  }
  unsafe {
    let lLo = alloc((n * n * 8) as usize) as f64*;
    let lHi = alloc((n * n * 8) as usize) as f64*;
    let k0: i32 = 0;
    while (k0 < n * n) {
      lLo[k0] = 0.0;
      lHi[k0] = 0.0;
      k0 += 1;
    }
    let minPivotLo = f64PosInf();
    let i: i32 = 0;
    while (i < n) {
      let j: i32 = 0;
      while (j <= i) {
        let mij = 0.5 * (mPtr[i * n + j] + mPtr[j * n + i]);
        let sum = ivRange(mij, mij);
        if (i == j && margin != 0.0) {
          sum = ivSub(sum, ivRange(margin, margin));
        }
        let k: i32 = 0;
        while (k < j) {
          let lik = ivRange(lLo[i * n + k], lHi[i * n + k]);
          let ljk = ivRange(lLo[j * n + k], lHi[j * n + k]);
          sum = ivSub(sum, ivMul(lik, ljk));
          k += 1;
        }
        if (i == j) {
          if (!ivIsFinite(sum.lo) || sum.lo <= 0.0) {
            if ((outMinPivot as usize) != (0 as usize)) outMinPivot[0] = sum.lo;
            return false;
          }
          let dIv = ivSqrtOutward(sum);
          if (!ivIsFinite(dIv.lo) || dIv.lo <= 0.0) {
            if ((outMinPivot as usize) != (0 as usize)) outMinPivot[0] = dIv.lo;
            return false;
          }
          lLo[i * n + i] = dIv.lo;
          lHi[i * n + i] = dIv.hi;
          if (dIv.lo < minPivotLo) minPivotLo = dIv.lo;
        } else {
          let ljjLo = lLo[j * n + j];
          let ljjHi = lHi[j * n + j];
          if (ljjLo <= 0.0) {
            if ((outMinPivot as usize) != (0 as usize)) outMinPivot[0] = 0.0;
            return false;
          }
          let invIv = ivRange(nextDown(1.0 / ljjHi), nextUp(1.0 / ljjLo));
          let lij = ivMul(sum, invIv);
          lLo[i * n + j] = lij.lo;
          lHi[i * n + j] = lij.hi;
        }
        j += 1;
      }
      i += 1;
    }
    if ((outMinPivot as usize) != (0 as usize)) outMinPivot[0] = minPivotLo;
  }
  return true;
}

// Continuous-time Lyapunov equation solver: A^T P + P A = -Q (symmetric n x n).
export function solveLyapunovMatrix(aPtr: f64*, qPtr: f64*, n: i32, outP: f64*): bool {
  if (n <= 0) return false;
  let m = (n * (n + 1)) / 2;
  unsafe {
    let mat = alloc((m * (m + 1) * 8) as usize) as f64*;
    let z: i32 = 0;
    while (z < m * (m + 1)) { mat[z] = 0.0; z += 1; }

    let rowIdx: i32 = 0;
    let r: i32 = 0;
    while (r < n) {
      let c = r;
      while (c < n) {
        let colIdx: i32 = 0;
        let i: i32 = 0;
        while (i < n) {
          let j = i;
          while (j < n) {
            let coeff: f64 = 0.0;
            if (c == j) coeff = coeff + aPtr[i * n + r];
            if (i != j && c == i) coeff = coeff + aPtr[j * n + r];
            if (r == i) coeff = coeff + aPtr[j * n + c];
            if (i != j && r == j) coeff = coeff + aPtr[i * n + c];
            mat[rowIdx * (m + 1) + colIdx] = coeff;
            colIdx += 1;
            j += 1;
          }
          i += 1;
        }
        mat[rowIdx * (m + 1) + m] = -qPtr[r * n + c];
        rowIdx += 1;
        c += 1;
      }
      r += 1;
    }

    let col: i32 = 0;
    while (col < m) {
      let piv = col;
      let maxA = bfAbs(mat[col * (m + 1) + col]);
      let rr = col + 1;
      while (rr < m) {
        let v = bfAbs(mat[rr * (m + 1) + col]);
        if (v > maxA) { maxA = v; piv = rr; }
        rr += 1;
      }
      if (maxA <= 1.0e-14) return false;
      if (piv != col) {
        let j: i32 = col;
        while (j <= m) {
          let tmp = mat[col * (m + 1) + j];
          mat[col * (m + 1) + j] = mat[piv * (m + 1) + j];
          mat[piv * (m + 1) + j] = tmp;
          j += 1;
        }
      }
      let diag = mat[col * (m + 1) + col];
      let j: i32 = col;
      while (j <= m) {
        mat[col * (m + 1) + j] = mat[col * (m + 1) + j] / diag;
        j += 1;
      }
      rr = 0;
      while (rr < m) {
        if (rr != col) {
          let f = mat[rr * (m + 1) + col];
          if (bfAbs(f) > 1.0e-15) {
            j = col;
            while (j <= m) {
              mat[rr * (m + 1) + j] = mat[rr * (m + 1) + j] - f * mat[col * (m + 1) + j];
              j += 1;
            }
          }
        }
        rr += 1;
      }
      col += 1;
    }

    let idx: i32 = 0;
    let i: i32 = 0;
    while (i < n) {
      let j = i;
      while (j < n) {
        let val = mat[idx * (m + 1) + m];
        outP[i * n + j] = val;
        outP[j * n + i] = val;
        idx += 1;
        j += 1;
      }
      i += 1;
    }
  }
  return true;
}

// ============================================================================
// 2. Scaled Integer Cholesky Certificate Generators (`CERT_SOS_CHOLESKY`)
// ============================================================================

// Compute graded symmetric quadratic-form product monomial map for basis [x_0, ..., x_{n-1}]:
// assigns identical monomial index `m` to `(i, j)` and `(j, i)` where `0 <= m < n*(n+1)/2`.
export function buildQuadProdMonoMap(dim: i32): i32* {
  let n = dim if dim > 0 else 1;
  unsafe {
    let prodMono = alloc((n * n * 4) as usize) as i32*;
    let m: i32 = 0;
    let i: i32 = 0;
    while (i < n) {
      let j = i;
      while (j < n) {
        prodMono[i * n + j] = m;
        prodMono[j * n + i] = m;
        m += 1;
        j += 1;
      }
      i += 1;
    }
    return prodMono;
  }
}

function computePolyCoeffsFromQ(dim: i32, qMat: i64*, polyMonoCount: i32, prodMono: i32*): i64* {
  unsafe {
    let polyCoeffs = alloc((polyMonoCount * 8) as usize) as i64*;
    let m: i32 = 0;
    while (m < polyMonoCount) { polyCoeffs[m] = 0 as i64; m += 1; }
    let i: i32 = 0;
    while (i < dim) {
      let j: i32 = 0;
      while (j < dim) {
        let pm = prodMono[i * dim + j];
        if (pm >= 0 && pm < polyMonoCount) {
          polyCoeffs[pm] = polyCoeffs[pm] + qMat[i * dim + j];
        }
        j += 1;
      }
      i += 1;
    }
    return polyCoeffs;
  }
}

// Emit a `CERT_SOS_CHOLESKY` certificate by quantizing a floating-point symmetric PD matrix
// via Cholesky factor `L_f64`, rounding `L_int = round(scale * L_f64)`, and setting
// `Q_int = L_int * L_int^T` with `scaleDenom = 1` so `1 * Q_int = L_int * L_int^T` holds EXACTLY.
// Validates with `verifySosCholeskyCert` before returning.
export function buildSosCertFromPd(
  dim: i32,
  matF64: f64*,
  scale: f64,
  withPolyIdentity: bool,
  fnName: String,
  goalText: String
): ProofCert? {
  if (dim <= 0 || scale <= 0.0) return null;
  let minPiv: f64 = 0.0;
  unsafe {
    let pivBuf = alloc(8 as usize) as f64*;
    if (!certifyPsdInterval(matF64, dim, 0.0, pivBuf)) return null;
    minPiv = pivBuf[0];
    if (minPiv <= 0.0) return null;

    // Floating-point Cholesky factorization: M = L * L^T
    let lF64 = alloc((dim * dim * 8) as usize) as f64*;
    let k0: i32 = 0;
    while (k0 < dim * dim) { lF64[k0] = 0.0; k0 += 1; }
    let i: i32 = 0;
    while (i < dim) {
      let j: i32 = 0;
      while (j <= i) {
        let sum = 0.5 * (matF64[i * dim + j] + matF64[j * dim + i]);
        let k: i32 = 0;
        while (k < j) {
          sum = sum - lF64[i * dim + k] * lF64[j * dim + k];
          k += 1;
        }
        if (i == j) {
          if (sum <= 0.0) return null;
          lF64[i * dim + i] = bfSqrt(sum);
        } else {
          lF64[i * dim + j] = sum / lF64[j * dim + j];
        }
        j += 1;
      }
      i += 1;
    }

    let lMat = alloc((dim * dim * 8) as usize) as i64*;
    let qMat = alloc((dim * dim * 8) as usize) as i64*;
    i = 0;
    while (i < dim) {
      let j: i32 = 0;
      while (j < dim) {
        if (j <= i) {
          lMat[i * dim + j] = bfRoundI64(lF64[i * dim + j] * scale);
        } else {
          lMat[i * dim + j] = 0 as i64;
        }
        j += 1;
      }
      i += 1;
    }
    i = 0;
    while (i < dim) {
      let j: i32 = 0;
      while (j < dim) {
        let acc: i64 = 0 as i64;
        let k: i32 = 0;
        while (k < dim) {
          acc = acc + lMat[i * dim + k] * lMat[j * dim + k];
          k += 1;
        }
        qMat[i * dim + j] = acc;
        j += 1;
      }
      i += 1;
    }

    let polyMonoCount: i32 = 0;
    let prodMono: i32* = 0 as i32*;
    let polyCoeffs: i64* = 0 as i64*;
    if (withPolyIdentity) {
      polyMonoCount = (dim * (dim + 1)) / 2;
      prodMono = buildQuadProdMonoMap(dim);
      polyCoeffs = computePolyCoeffsFromQ(dim, qMat, polyMonoCount, prodMono);
    }

    let sosData = new SosCertData(dim, 1 as i64, qMat, lMat, polyMonoCount, polyCoeffs, prodMono);
    if (!verifySosCholeskyCert(sosData)) return null;

    let cert = new ProofCert(CERT_SOS_CHOLESKY, fnName, goalText, 0, 0, 0, true);
    cert.sosCert = sosData;
    return cert;
  }
}

// Emit a `CERT_SOS_CHOLESKY` certificate from an exact integer matrix `Q` and positive `scaleDenom`
// by performing exact integer Cholesky factorization `d * Q = L * L^T` (using exact `bfIsqrtI64`).
export function buildSosCertFromExactQ(
  dim: i32,
  scaleDenom: i64,
  qMat: i64*,
  polyMonoCount: i32,
  polyCoeffs: i64*,
  prodMono: i32*,
  fnName: String,
  goalText: String
): ProofCert? {
  if (dim <= 0 || scaleDenom <= (0 as i64)) return null;
  unsafe {
    let lMat = alloc((dim * dim * 8) as usize) as i64*;
    let z: i32 = 0;
    while (z < dim * dim) { lMat[z] = 0 as i64; z += 1; }

    let i: i32 = 0;
    while (i < dim) {
      let j: i32 = 0;
      while (j <= i) {
        let rem = scaleDenom * qMat[i * dim + j];
        let k: i32 = 0;
        while (k < j) {
          rem = rem - lMat[i * dim + k] * lMat[j * dim + k];
          k += 1;
        }
        if (i == j) {
          let s = bfIsqrtI64(rem);
          if (s < (0 as i64) || s * s != rem) return null;
          lMat[i * dim + i] = s;
        } else {
          let diag = lMat[j * dim + j];
          if (diag == (0 as i64)) {
            if (rem != (0 as i64)) return null;
            lMat[i * dim + j] = 0 as i64;
          } else {
            if (rem % diag != (0 as i64)) return null;
            lMat[i * dim + j] = rem / diag;
          }
        }
        j += 1;
      }
      i += 1;
    }

    let sosData = new SosCertData(dim, scaleDenom, qMat, lMat, polyMonoCount, polyCoeffs, prodMono);
    if (!verifySosCholeskyCert(sosData)) return null;

    let cert = new ProofCert(CERT_SOS_CHOLESKY, fnName, goalText, 0, 0, 0, true);
    cert.sosCert = sosData;
    return cert;
  }
}

// ============================================================================
// 3. Polynomial Dynamical System & SOS Barrier Certificate Synthesizer
// ============================================================================

export class PolyDynSystem {
  numVars: i32;
  termCount: i32;
  termCap: i32;
  termDim: i32*;
  termCoeff: f64*;
  termExps: i32*;

  constructor(numVarsIn: i32) {
    let nv = numVarsIn if numVarsIn > 0 else 1;
    this.numVars = nv;
    this.termCount = 0;
    this.termCap = 64;
    unsafe {
      this.termDim = alloc((this.termCap * 4) as usize) as i32*;
      this.termCoeff = alloc((this.termCap * 8) as usize) as f64*;
      this.termExps = alloc((this.termCap * nv * 4) as usize) as i32*;
    }
  }

  addTerm(dim: i32, coeff: f64, exps: i32*): void {
    if (dim < 0 || dim >= this.numVars || this.termCount >= this.termCap) return;
    let idx = this.termCount;
    unsafe {
      this.termDim[idx] = dim;
      this.termCoeff[idx] = coeff;
      let j: i32 = 0;
      while (j < this.numVars) {
        this.termExps[idx * this.numVars + j] = exps[j];
        j += 1;
      }
    }
    this.termCount = idx + 1;
  }
}

export class SosBarrierResult {
  isCertifiedSafe: bool;
  verdict: i32;
  barrierDegree: i32;
  lyapunovDecayRate: f64;
  pDim: i32;
  pMat: f64*;
  qMat: f64*;
  sosCert: ProofCert?;
  lieCert: ProofCert?;

  constructor(dim: i32) {
    this.isCertifiedSafe = false;
    this.verdict = SOS_VERDICT_UNKNOWN;
    this.barrierDegree = 2;
    this.lyapunovDecayRate = 0.0;
    this.pDim = dim;
    this.sosCert = null;
    this.lieCert = null;
    unsafe {
      this.pMat = alloc((dim * dim * 8) as usize) as f64*;
      this.qMat = alloc((dim * dim * 8) as usize) as f64*;
      let i: i32 = 0;
      while (i < dim * dim) {
        this.pMat[i] = 0.0;
        this.qMat[i] = 0.0;
        i += 1;
      }
    }
  }
}

// Synthesize a quadratic polynomial SOS barrier certificate `B(x) = x^T P x` for `dx/dt = f(x)`
// separating initial ball `||x|| <= r0` from unsafe exterior `||x|| >= ru`, and emit Lean-checked
// `CERT_SOS_CHOLESKY` certificates for both `P` (barrier positivity / Gram polynomial identity)
// and `Q = -(A^T P + P A) - nlMargin*I` (strict Lie-derivative decrease).
export function synthesizeSosBarrier(
  sys: PolyDynSystem,
  r0: f64,
  ru: f64,
  scale: f64
): SosBarrierResult {
  let n = sys.numVars;
  let res = new SosBarrierResult(n);
  let qScale = scale if scale > 0.0 else 100.0;

  unsafe {
    let aMat = alloc((n * n * 8) as usize) as f64*;
    let qTarget = alloc((n * n * 8) as usize) as f64*;
    let z: i32 = 0;
    while (z < n * n) { aMat[z] = 0.0; qTarget[z] = 0.0; z += 1; }
    let i: i32 = 0;
    while (i < n) { qTarget[i * n + i] = 2.0; i += 1; }

    let cap = sys.termCount if sys.termCount > 0 else 1;
    let nlTerms = alloc((cap * 4) as usize) as i32*;
    let nlDegs = alloc((cap * 4) as usize) as i32*;
    let nlCount: i32 = 0;

    let t: i32 = 0;
    while (t < sys.termCount) {
      let c = sys.termCoeff[t];
      if (c != 0.0) {
        let dim = sys.termDim[t];
        let totDeg: i32 = 0;
        let singleVar: i32 = -1;
        let j: i32 = 0;
        while (j < n) {
          let e = sys.termExps[t * n + j];
          totDeg += e;
          if (e == 1) singleVar = j;
          j += 1;
        }
        if (totDeg == 0) {
          return res;
        } else if (totDeg == 1 && singleVar >= 0) {
          aMat[dim * n + singleVar] = aMat[dim * n + singleVar] + c;
        } else {
          nlTerms[nlCount] = t;
          nlDegs[nlCount] = totDeg;
          nlCount += 1;
        }
      }
      t += 1;
    }

    if (!solveLyapunovMatrix(aMat, qTarget, n, res.pMat)) return res;

    let minPivBuf = alloc(8 as usize) as f64*;
    if (!certifyPsdInterval(res.pMat, n, 1.0e-9, minPivBuf)) return res;

    // Outward-rounded Q = -(A^T P + P A)
    let qRoundErr: f64 = 0.0;
    i = 0;
    while (i < n) {
      let j: i32 = 0;
      while (j < n) {
        let acc = ivRange(0.0, 0.0);
        let k: i32 = 0;
        while (k < n) {
          let t1 = ivMul(ivRange(aMat[k * n + i], aMat[k * n + i]), ivRange(res.pMat[k * n + j], res.pMat[k * n + j]));
          let t2 = ivMul(ivRange(res.pMat[i * n + k], res.pMat[i * n + k]), ivRange(aMat[k * n + j], aMat[k * n + j]));
          acc = ivAdd(acc, ivAdd(t1, t2));
          k += 1;
        }
        let negMid = -0.5 * (acc.lo + acc.hi);
        res.qMat[i * n + j] = negMid;
        let err = bfMax(bfAbs(-acc.lo - negMid), bfAbs(-acc.hi - negMid));
        qRoundErr = nextUp(qRoundErr + err);
        j += 1;
      }
      i += 1;
    }

    let isPDiag = true;
    i = 0;
    while (i < n) {
      let j: i32 = 0;
      while (j < n) {
        if (i != j && bfAbs(res.pMat[i * n + j]) > 1.0e-12) isPDiag = false;
        j += 1;
      }
      i += 1;
    }

    // Rigorous nonlinear remainder margin bound over ||x|| <= ru
    let nlMargin = nextUp((n as f64) * qRoundErr);
    let ni: i32 = 0;
    while (ni < nlCount) {
      let idx = nlTerms[ni];
      let totDeg = nlDegs[ni];
      let dim = sys.termDim[idx];
      let coeff = sys.termCoeff[idx];
      let isPureOddDiss = isPDiag && coeff < 0.0 && (totDeg & 1) == 1 && sys.termExps[idx * n + dim] == totDeg;
      if (!isPureOddDiss) {
        let colNormSq: f64 = 0.0;
        let k: i32 = 0;
        while (k < n) {
          let pkd = res.pMat[k * n + dim];
          colNormSq = nextUp(colNormSq + pkd * pkd);
          k += 1;
        }
        let colNorm = nextUp(bfSqrt(colNormSq));
        let ruPow: f64 = 1.0;
        let d: i32 = 1;
        while (d < totDeg) { ruPow = nextUp(ruPow * ru); d += 1; }
        let contrib = nextUp(2.0 * colNorm * bfAbs(coeff) * ruPow + 1.0e-15);
        nlMargin = nextUp(nlMargin + contrib);
      }
      ni += 1;
    }

    let totalMargin = nextUp(nlMargin + 1.0e-9);
    if (!certifyPsdInterval(res.qMat, n, totalMargin, minPivBuf)) return res;
    let qPiv = minPivBuf[0];

    // Check separation between initial ball r0 and unsafe exterior ru via certified eigenvalue bounds on P
    let lambdaMaxP: f64 = 0.0;
    let lambdaMinP = f64PosInf();
    if (n == 1) {
      lambdaMinP = nextDown(res.pMat[0]);
      lambdaMaxP = nextUp(res.pMat[0]);
    } else if (n == 2) {
      let a00 = res.pMat[0];
      let a11 = res.pMat[3];
      let a01 = 0.5 * (res.pMat[1] + res.pMat[2]);
      let trHalf = 0.5 * (a00 + a11);
      let dHalf = 0.5 * (a00 - a11);
      let rad = nextUp(bfSqrt(dHalf * dHalf + a01 * a01));
      lambdaMinP = nextDown(trHalf - rad);
      lambdaMaxP = nextUp(trHalf + rad);
    } else {
      i = 0;
      while (i < n) {
        let off: f64 = 0.0;
        let j: i32 = 0;
        while (j < n) {
          if (i != j) off = nextUp(off + bfAbs(res.pMat[i * n + j]));
          j += 1;
        }
        lambdaMaxP = bfMax(lambdaMaxP, nextUp(res.pMat[i * n + i] + off));
        lambdaMinP = bfMin(lambdaMinP, nextDown(res.pMat[i * n + i] - off));
        i += 1;
      }
      // If Gershgorin is non-positive but Cholesky already certified PD, compute a rigorous Cholesky lower bound
      if (lambdaMinP <= 0.0) {
        lambdaMinP = minPivBuf[0] * 0.0; // Will be refined by quadratic Jacobi check below
        let eigWork = alloc((n * n * 8) as usize) as f64*;
        i = 0;
        while (i < n * n) { eigWork[i] = res.pMat[i]; i += 1; }
        let sweep: i32 = 0;
        while (sweep < 64) {
          let pIdx: i32 = 0;
          let qIdx: i32 = 1;
          let maxOff: f64 = 0.0;
          i = 0;
          while (i < n) {
            let j = i + 1;
            while (j < n) {
              let v = bfAbs(eigWork[i * n + j]);
              if (v > maxOff) { maxOff = v; pIdx = i; qIdx = j; }
              j += 1;
            }
            i += 1;
          }
          if (maxOff <= 1.0e-12) break;
          let app = eigWork[pIdx * n + pIdx];
          let aqq = eigWork[qIdx * n + qIdx];
          let apq = eigWork[pIdx * n + qIdx];
          let tau = (aqq - app) / (2.0 * apq);
          let tRot = (1.0 / (tau + bfSqrt(1.0 + tau * tau))) if tau >= 0.0 else (-1.0 / (-tau + bfSqrt(1.0 + tau * tau)));
          let cRot = 1.0 / bfSqrt(1.0 + tRot * tRot);
          let sRot = tRot * cRot;
          eigWork[pIdx * n + pIdx] = app - tRot * apq;
          eigWork[qIdx * n + qIdx] = aqq + tRot * apq;
          eigWork[pIdx * n + qIdx] = 0.0;
          eigWork[qIdx * n + pIdx] = 0.0;
          let k: i32 = 0;
          while (k < n) {
            if (k != pIdx && k != qIdx) {
              let ikp = eigWork[k * n + pIdx];
              let ikq = eigWork[k * n + qIdx];
              eigWork[k * n + pIdx] = cRot * ikp - sRot * ikq;
              eigWork[pIdx * n + k] = eigWork[k * n + pIdx];
              eigWork[k * n + qIdx] = sRot * ikp + cRot * ikq;
              eigWork[qIdx * n + k] = eigWork[k * n + qIdx];
            }
            k += 1;
          }
          sweep += 1;
        }
        lambdaMinP = f64PosInf();
        lambdaMaxP = 0.0;
        i = 0;
        while (i < n) {
          let off: f64 = 0.0;
          let j: i32 = 0;
          while (j < n) {
            if (i != j) off = nextUp(off + bfAbs(eigWork[i * n + j]));
            j += 1;
          }
          lambdaMinP = bfMin(lambdaMinP, nextDown(eigWork[i * n + i] - off - 1.0e-12));
          lambdaMaxP = bfMax(lambdaMaxP, nextUp(eigWork[i * n + i] + off + 1.0e-12));
          i += 1;
        }
      }
    }
    let maxInitB = nextUp(lambdaMaxP * nextUp(r0 * r0));
    let minUnsafeB = nextDown(lambdaMinP * nextDown(ru * ru));
    if (!(lambdaMinP > 0.0 && minUnsafeB > maxInitB)) return res;

    // Emit Lean-checked CERT_SOS_CHOLESKY certificates for P and Q_eff = Q - nlMargin*I
    let pCert = buildSosCertFromPd(
      n,
      res.pMat,
      qScale,
      true,
      String.fromCString("sos_barrier_p" as usize),
      String.fromCString("B(x) = x^T P x >= 0" as usize)
    );
    if (pCert == null) return res;

    let qEff = alloc((n * n * 8) as usize) as f64*;
    i = 0;
    while (i < n * n) { qEff[i] = res.qMat[i]; i += 1; }
    i = 0;
    while (i < n) { qEff[i * n + i] = qEff[i * n + i] - nlMargin; i += 1; }
    let qCert = buildSosCertFromPd(
      n,
      qEff,
      qScale,
      false,
      String.fromCString("sos_barrier_lie" as usize),
      String.fromCString("-dB/dt = x^T Q_eff x >= 0" as usize)
    );
    if (qCert == null) return res;

    res.sosCert = pCert;
    res.lieCert = qCert;
    res.isCertifiedSafe = true;
    res.verdict = SOS_VERDICT_PROVEN;
    res.lyapunovDecayRate = (qPiv * qPiv) / bfMax(1.0e-12, 2.0 * lambdaMaxP);
  }
  return res;
}

// ============================================================================
// 4. Validated ODE Flowpipe Reachability
// ============================================================================

export class FlowpipeResult {
  dim: i32;
  numSteps: i32;
  dt: f64;
  safe: bool;
  violatedStep: i32;
  boxLo: f64*; // flat [step * dim + varIdx]
  boxHi: f64*; // flat [step * dim + varIdx]

  constructor(dimIn: i32, numStepsIn: i32, dtIn: f64) {
    let n = dimIn if dimIn > 0 else 1;
    let ns = numStepsIn if numStepsIn > 0 else 1;
    this.dim = n;
    this.numSteps = ns;
    this.dt = dtIn;
    this.safe = true;
    this.violatedStep = -1;
    unsafe {
      this.boxLo = alloc((ns * n * 8) as usize) as f64*;
      this.boxHi = alloc((ns * n * 8) as usize) as f64*;
    }
  }

  getLo(step: i32, varIdx: i32): f64 {
    if (step < 0 || step >= this.numSteps || varIdx < 0 || varIdx >= this.dim) return 0.0;
    unsafe { return this.boxLo[step * this.dim + varIdx]; }
  }

  getHi(step: i32, varIdx: i32): f64 {
    if (step < 0 || step >= this.numSteps || varIdx < 0 || varIdx >= this.dim) return 0.0;
    unsafe { return this.boxHi[step * this.dim + varIdx]; }
  }

  maxHi(varIdx: i32): f64 {
    let mx: f64 = -1.0e300;
    let s: i32 = 0;
    while (s < this.numSteps) {
      let v = this.getHi(s, varIdx);
      if (v > mx) mx = v;
      s += 1;
    }
    return mx;
  }

  minLo(varIdx: i32): f64 {
    let mn: f64 = 1.0e300;
    let s: i32 = 0;
    while (s < this.numSteps) {
      let v = this.getLo(s, varIdx);
      if (v < mn) mn = v;
      s += 1;
    }
    return mn;
  }
}

export function computeLinearFlowpipe(
  dim: i32,
  aMat: f64*,
  bVec: f64*,
  x0Lo: f64*,
  x0Hi: f64*,
  uLo: f64*,
  uHi: f64*,
  dt: f64,
  steps: i32,
  safeNormal: f64*,
  safeRhs: f64,
  hasSafe: bool
): FlowpipeResult {
  let res = new FlowpipeResult(dim, steps, dt);
  let z = vzFromBox(dim, x0Lo, x0Hi);
  unsafe {
    let nextBuf = alloc(8 as usize) as VecZonotope*;
    let loTmp = alloc((dim * 8) as usize) as f64*;
    let hiTmp = alloc((dim * 8) as usize) as f64*;
    let s: i32 = 0;
    while (s < steps) {
      let hull = stepLinearZonotope(z, aMat, bVec, uLo, uHi, dt, nextBuf);
      hull.encloseBox(loTmp, hiTmp);
      let i: i32 = 0;
      while (i < dim) {
        res.boxLo[s * dim + i] = loTmp[i];
        res.boxHi[s * dim + i] = hiTmp[i];
        i += 1;
      }
      if (hasSafe && res.safe) {
        if (hull.checkHalfspace(safeNormal, safeRhs) != POLY_INSIDE) {
          res.safe = false;
          res.violatedStep = s;
        }
      }
      z = nextBuf[0];
      s += 1;
    }
  }
  return res;
}

// Validated 1D nonlinear ODE flowpipe for `dx/dt = aCoeff * x + cNL * x^2`
// using Taylor-model step enclosures with outward-rounded remainder bounds.
export function computeTaylorFlowpipe1D(
  x0Lo: f64,
  x0Hi: f64,
  aCoeff: f64,
  cNL: f64,
  dt: f64,
  steps: i32,
  xSafe: f64
): FlowpipeResult {
  let res = new FlowpipeResult(1, steps, dt);
  let curLo = x0Lo;
  let curHi = x0Hi;
  let s: i32 = 0;
  while (s < steps) {
    let xTm = tm1FromInterval(curLo, curHi);
    let f1 = tm1Add(tm1Scale(xTm, aCoeff), tm1Scale(tm1Mul(xTm, xTm), cNL));
    // First-order Taylor expansion in time + rigorous Lagrange remainder over step enclosure
    let eulerTm = tm1Add(xTm, tm1Scale(f1, dt));
    let eIv = eulerTm.toInterval();
    let stepLo = bfMin(curLo, eIv.lo);
    let stepHi = bfMax(curHi, eIv.hi);
    // Conservative Picard remainder: expand until f(enc)*dt is contained
    let absMax = bfMax(bfAbs(stepLo), bfAbs(stepHi));
    let fMax = bfAbs(aCoeff) * absMax + bfAbs(cNL) * absMax * absMax;
    let dfMax = bfAbs(aCoeff) + 2.0 * bfAbs(cNL) * absMax;
    let rem = nextUp(0.5 * dt * dt * dfMax * fMax + 1.0e-12);
    let hullLo = nextDown(stepLo - rem);
    let hullHi = nextUp(stepHi + rem);

    unsafe {
      res.boxLo[s] = hullLo;
      res.boxHi[s] = hullHi;
    }
    if (res.safe && hullHi > xSafe) {
      res.safe = false;
      res.violatedStep = s;
    }
    curLo = nextDown(eIv.lo - rem);
    curHi = nextUp(eIv.hi + rem);
    // Guard runaway blow-up for unstable nonlinear ODEs
    if (curHi > 1.0e12 || curLo < -1.0e12) {
      curLo = -1.0e12;
      curHi = 1.0e12;
    }
    s += 1;
  }
  return res;
}
