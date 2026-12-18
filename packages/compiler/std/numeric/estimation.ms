// SPDX-License-Identifier: AGPL-3.0-or-later
// State Estimation, Bayesian Calibration, & Pseudo-Arclength Continuation:
// - Unscented Kalman Filter (UkfState) with Cholesky sigma-point propagation
// - Bayesian Metropolis-Hastings Parameter Calibration (bayesCalibrate / bayesCalibrateModel)
// - Pseudo-Arclength Continuation around fold turning points (palcTraceBranch)

import { stdScratchAlloc as scratchAlloc, stdScratchMark as scratchMark, stdScratchReset as scratchReset } from "../alloc/arena";
import { stdAlloc } from "../alloc/arena";
import { choleskyFactorF64, choleskySolveF64, luFactorF64, luSolveF64 } from "../linalg/linalg";
import { cosF64, expF64, fabs, fmax, fmin, isFiniteF64, sqrtF64 } from "../math/elementary";
import { Pcg32, pcg32Init, pcg32NormalF64, pcg32UniformF64 } from "../rand/random";

// ============================================================================
// 1. Unscented Kalman Filter (UkfState)
// ============================================================================

export struct UkfState {
  nx: i32;
  nz: i32;
  alpha: f64;
  beta: f64;
  kappa: f64;
  lambda: f64;
  xPtr: ptr<f64>;     // nx
  pPtr: ptr<f64>;     // nx * nx
  sigmaPtr: ptr<f64>; // (2 * nx + 1) * nx
  wmPtr: ptr<f64>;    // 2 * nx + 1
  wcPtr: ptr<f64>;    // 2 * nx + 1
}

@inline
function zeroF64Buf(dst: ptr<f64>, len: i32): void {
  for (let i: i32 = 0; i < len; i += 1) {
    dst[i] = 0.0;
  }
}

@inline
function symmetrizeMatrix(n: i32, mat: ptr<f64>): void {
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = i + 1; j < n; j += 1) {
      let avg: f64 = 0.5 * (mat[i * n + j] + mat[j * n + i]);
      mat[i * n + j] = avg;
      mat[j * n + i] = avg;
    }
  }
}

export function ukfNew(nx: i32, nz: i32, alpha: f64, beta: f64, kappa: f64): usize {
  let n: i32 = nx if nx > 0 else 1;
  let m: i32 = nz if nz > 0 else 1;
  let up: usize = stdAlloc(sizeof(UkfState) as i32);
  let u: UkfState = (up as UkfState);
  u.nx = n;
  u.nz = m;
  let a: f64 = alpha if alpha > 0.0 else 1.0e-3;
  u.alpha = a;
  u.beta = beta;
  u.kappa = kappa;

  let nf: f64 = n as f64;
  let lam: f64 = a * a * (nf + kappa) - nf;
  let denom: f64 = nf + lam;
  if (fabs(denom) < 1.0e-12) {
    lam = 1.0 - nf;
    denom = 1.0;
  }
  u.lambda = lam;

  let nSig: i32 = 2 * n + 1;
  u.xPtr = stdAlloc(n * 8) as ptr<f64>;
  u.pPtr = stdAlloc(n * n * 8) as ptr<f64>;
  u.sigmaPtr = stdAlloc(nSig * n * 8) as ptr<f64>;
  u.wmPtr = stdAlloc(nSig * 8) as ptr<f64>;
  u.wcPtr = stdAlloc(nSig * 8) as ptr<f64>;

  zeroF64Buf(u.xPtr, n);
  zeroF64Buf(u.pPtr, n * n);
  zeroF64Buf(u.sigmaPtr, nSig * n);

  u.wmPtr[0] = lam / denom;
  u.wcPtr[0] = u.wmPtr[0] + (1.0 - a * a + beta);
  let w: f64 = 0.5 / denom;
  for (let i: i32 = 1; i < nSig; i += 1) {
    u.wmPtr[i] = w;
    u.wcPtr[i] = w;
  }
  for (let i: i32 = 0; i < n; i += 1) {
    u.pPtr[i * n + i] = 1.0;
  }
  return up;
}

export function ukfInitState(uPtr: usize, x0: ptr<f64>, p0Diag: ptr<f64>): void {
  if (uPtr == (0usize)) return;
  let u: UkfState = (uPtr as UkfState);
  let n: i32 = u.nx;
  zeroF64Buf(u.pPtr, n * n);
  for (let i: i32 = 0; i < n; i += 1) {
    u.xPtr[i] = x0[i] if (x0 as usize) != (0usize) else 0.0;
    let pv: f64 = p0Diag[i] if (p0Diag as usize) != (0usize) else 1.0;
    u.pPtr[i * n + i] = pv if pv > 1.0e-12 else 1.0e-12;
  }
}

export function ukfGenerateSigmas(uPtr: usize): bool {
  if (uPtr == (0usize)) return false;
  let u: UkfState = (uPtr as UkfState);
  let n: i32 = u.nx;
  let scaleArg: f64 = (n as f64) + u.lambda;
  if (scaleArg <= 0.0) return false;
  let scale: f64 = sqrtF64(scaleArg);

  let mark: usize = scratchMark();
  let lMat: ptr<f64> = scratchAlloc(n * n * 8) as ptr<f64>;
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      lMat[i * n + j] = 0.5 * (u.pPtr[i * n + j] + u.pPtr[j * n + i]);
    }
  }
  if (!choleskyFactorF64(n, lMat)) {
    let jitter: f64 = 1.0e-9;
    let ok: bool = false;
    for (let attempt: i32 = 0; attempt < 5; attempt += 1) {
      for (let i: i32 = 0; i < n; i += 1) {
        for (let j: i32 = 0; j < n; j += 1) {
          lMat[i * n + j] = 0.5 * (u.pPtr[i * n + j] + u.pPtr[j * n + i]);
        }
        lMat[i * n + i] += jitter;
      }
      if (choleskyFactorF64(n, lMat)) {
        ok = true;
        break;
      }
      jitter *= 100.0;
    }
    if (!ok) {
      scratchReset(mark);
      return false;
    }
  }

  for (let i: i32 = 0; i < n; i += 1) {
    u.sigmaPtr[i] = u.xPtr[i];
  }
  for (let c: i32 = 0; c < n; c += 1) {
    let pOff: i32 = (1 + c) * n;
    let mOff: i32 = (1 + n + c) * n;
    for (let r: i32 = 0; r < n; r += 1) {
      let d: f64 = scale * lMat[r * n + c];
      u.sigmaPtr[pOff + r] = u.xPtr[r] + d;
      u.sigmaPtr[mOff + r] = u.xPtr[r] - d;
    }
  }
  scratchReset(mark);
  return true;
}

export function ukfPredictAffine(uPtr: usize, aMat: ptr<f64>, bVec: ptr<f64>, qDiag: ptr<f64>, dt: f64): i32 {
  if (uPtr == (0usize)) return -1;
  if (!ukfGenerateSigmas(uPtr)) return -1;
  let u: UkfState = (uPtr as UkfState);
  let n: i32 = u.nx;
  let nSig: i32 = 2 * n + 1;

  let mark: usize = scratchMark();
  let xProp: ptr<f64> = scratchAlloc(nSig * n * 8) as ptr<f64>;
  let xMean: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;
  let pNew: ptr<f64> = scratchAlloc(n * n * 8) as ptr<f64>;
  zeroF64Buf(xMean, n);
  zeroF64Buf(pNew, n * n);

  for (let k: i32 = 0; k < nSig; k += 1) {
    let sOff: i32 = k * n;
    let w: f64 = u.wmPtr[k];
    for (let i: i32 = 0; i < n; i += 1) {
      let val: f64 = 0.0;
      if ((aMat as usize) != (0usize)) {
        let rowOff: i32 = i * n;
        for (let j: i32 = 0; j < n; j += 1) {
          val += aMat[rowOff + j] * u.sigmaPtr[sOff + j];
        }
      } else {
        val = u.sigmaPtr[sOff + i];
      }
      if ((bVec as usize) != (0usize)) {
        val += bVec[i];
      }
      xProp[sOff + i] = val;
      xMean[i] += w * val;
    }
  }

  for (let k: i32 = 0; k < nSig; k += 1) {
    let sOff: i32 = k * n;
    let wc: f64 = u.wcPtr[k];
    for (let i: i32 = 0; i < n; i += 1) {
      let dxi: f64 = xProp[sOff + i] - xMean[i];
      for (let j: i32 = 0; j <= i; j += 1) {
        pNew[i * n + j] += wc * dxi * (xProp[sOff + j] - xMean[j]);
      }
    }
  }
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = i + 1; j < n; j += 1) {
      pNew[i * n + j] = pNew[j * n + i];
    }
  }
  let qScale: f64 = dt if dt > 0.0 else 1.0;
  if ((qDiag as usize) != (0usize)) {
    for (let i: i32 = 0; i < n; i += 1) {
      pNew[i * n + i] += qScale * fmax(qDiag[i], 0.0);
    }
  }

  for (let i: i32 = 0; i < n; i += 1) {
    u.xPtr[i] = xMean[i];
  }
  for (let i: i32 = 0; i < n * n; i += 1) {
    u.pPtr[i] = pNew[i];
  }
  scratchReset(mark);
  return 1;
}

export function ukfPredictLinearOrFn(uPtr: usize, aMat: ptr<f64>, qDiag: ptr<f64>, dt: f64): i32 {
  return ukfPredictAffine(uPtr, aMat, 0 as ptr<f64>, qDiag, dt);
}

export function ukfUpdateLinear(uPtr: usize, hMat: ptr<f64>, zVec: ptr<f64>, rDiag: ptr<f64>): i32 {
  if (uPtr == (0usize) || (hMat as usize) == (0usize) || (zVec as usize) == (0usize)) return -1;
  if (!ukfGenerateSigmas(uPtr)) return -1;
  let u: UkfState = (uPtr as UkfState);
  let nx: i32 = u.nx;
  let nz: i32 = u.nz;
  let nSig: i32 = 2 * nx + 1;

  let mark: usize = scratchMark();
  let zSig: ptr<f64> = scratchAlloc(nSig * nz * 8) as ptr<f64>;
  let zMean: ptr<f64> = scratchAlloc(nz * 8) as ptr<f64>;
  let pZz: ptr<f64> = scratchAlloc(nz * nz * 8) as ptr<f64>;
  let pZzWork: ptr<f64> = scratchAlloc(nz * nz * 8) as ptr<f64>;
  let pXz: ptr<f64> = scratchAlloc(nx * nz * 8) as ptr<f64>;
  let kGain: ptr<f64> = scratchAlloc(nx * nz * 8) as ptr<f64>;
  let rhs: ptr<f64> = scratchAlloc(nz * 8) as ptr<f64>;
  let sol: ptr<f64> = scratchAlloc(nz * 8) as ptr<f64>;
  let piv: ptr<i32> = scratchAlloc(nz * 4) as ptr<i32>;
  let pNew: ptr<f64> = scratchAlloc(nx * nx * 8) as ptr<f64>;

  zeroF64Buf(zMean, nz);
  zeroF64Buf(pZz, nz * nz);
  zeroF64Buf(pXz, nx * nz);

  for (let k: i32 = 0; k < nSig; k += 1) {
    let xOff: i32 = k * nx;
    let zOff: i32 = k * nz;
    let wm: f64 = u.wmPtr[k];
    for (let r: i32 = 0; r < nz; r += 1) {
      let acc: f64 = 0.0;
      let hOff: i32 = r * nx;
      for (let c: i32 = 0; c < nx; c += 1) {
        acc += hMat[hOff + c] * u.sigmaPtr[xOff + c];
      }
      zSig[zOff + r] = acc;
      zMean[r] += wm * acc;
    }
  }

  for (let k: i32 = 0; k < nSig; k += 1) {
    let xOff: i32 = k * nx;
    let zOff: i32 = k * nz;
    let wc: f64 = u.wcPtr[k];
    for (let r: i32 = 0; r < nz; r += 1) {
      let dzr: f64 = zSig[zOff + r] - zMean[r];
      for (let c: i32 = 0; c <= r; c += 1) {
        pZz[r * nz + c] += wc * dzr * (zSig[zOff + c] - zMean[c]);
      }
    }
    for (let i: i32 = 0; i < nx; i += 1) {
      let dxi: f64 = u.sigmaPtr[xOff + i] - u.xPtr[i];
      for (let j: i32 = 0; j < nz; j += 1) {
        pXz[i * nz + j] += wc * dxi * (zSig[zOff + j] - zMean[j]);
      }
    }
  }
  for (let r: i32 = 0; r < nz; r += 1) {
    for (let c: i32 = r + 1; c < nz; c += 1) {
      pZz[r * nz + c] = pZz[c * nz + r];
    }
    let rv: f64 = fmax(rDiag[r], 1.0e-12) if (rDiag as usize) != (0usize) else 1.0e-6;
    pZz[r * nz + r] += rv;
  }

  for (let i: i32 = 0; i < nz * nz; i += 1) {
    pZzWork[i] = pZz[i];
  }
  let useChol: bool = choleskyFactorF64(nz, pZzWork);
  if (!useChol) {
    for (let i: i32 = 0; i < nz * nz; i += 1) {
      pZzWork[i] = pZz[i];
    }
    if (!luFactorF64(nz, pZzWork, piv)) {
      scratchReset(mark);
      return -1;
    }
  }

  for (let i: i32 = 0; i < nx; i += 1) {
    for (let j: i32 = 0; j < nz; j += 1) {
      rhs[j] = pXz[i * nz + j];
    }
    if (useChol) {
      choleskySolveF64(nz, pZzWork, rhs, sol);
    } else {
      luSolveF64(nz, pZzWork, piv, rhs, sol);
    }
    for (let j: i32 = 0; j < nz; j += 1) {
      kGain[i * nz + j] = sol[j];
    }
  }

  for (let i: i32 = 0; i < nx; i += 1) {
    let corr: f64 = 0.0;
    for (let j: i32 = 0; j < nz; j += 1) {
      corr += kGain[i * nz + j] * (zVec[j] - zMean[j]);
    }
    u.xPtr[i] += corr;
  }

  for (let i: i32 = 0; i < nx; i += 1) {
    for (let j: i32 = 0; j <= i; j += 1) {
      let sub: f64 = 0.0;
      for (let a: i32 = 0; a < nz; a += 1) {
        let kia: f64 = kGain[i * nz + a];
        for (let b: i32 = 0; b < nz; b += 1) {
          sub += kia * pZz[a * nz + b] * kGain[j * nz + b];
        }
      }
      pNew[i * nx + j] = u.pPtr[i * nx + j] - sub;
    }
  }
  for (let i: i32 = 0; i < nx; i += 1) {
    for (let j: i32 = i + 1; j < nx; j += 1) {
      pNew[i * nx + j] = pNew[j * nx + i];
    }
    if (pNew[i * nx + i] < 1.0e-15) {
      pNew[i * nx + i] = 1.0e-15;
    }
  }
  for (let i: i32 = 0; i < nx * nx; i += 1) {
    u.pPtr[i] = pNew[i];
  }
  scratchReset(mark);
  return 1;
}

export function ukfGetMean(uPtr: usize, outX: ptr<f64>): void {
  if (uPtr == (0usize) || (outX as usize) == (0usize)) return;
  let u: UkfState = (uPtr as UkfState);
  for (let i: i32 = 0; i < u.nx; i += 1) {
    outX[i] = u.xPtr[i];
  }
}

// ============================================================================
// 2. Bayesian Metropolis-Hastings Calibrator
// ============================================================================

export enum CalibModelKind {
  Linear = 0,
  ExpDecay = 1,
  DampedOsc = 2
}

@inline
function evalCalibModel(kind: CalibModelKind, nParams: i32, theta: ptr<f64>, t: f64): f64 {
  switch (kind) {
    Linear => {
      let y: f64 = theta[0] * t;
      if (nParams >= 2) y += theta[1];
      if (nParams >= 3) y += theta[2] * t * t;
      return y;
    },
    ExpDecay => {
      let rate: f64 = theta[1] if nParams >= 2 else 0.0;
      let offset: f64 = theta[2] if nParams >= 3 else 0.0;
      let arg: f64 = -rate * t;
      if (arg > 60.0) arg = 60.0;
      if (arg < -60.0) arg = -60.0;
      return theta[0] * expF64(arg) + offset;
    },
    DampedOsc => {
      let damp: f64 = theta[1] if nParams >= 2 else 0.0;
      let omega: f64 = theta[2] if nParams >= 3 else 1.0;
      let phase: f64 = theta[3] if nParams >= 4 else 0.0;
      let arg: f64 = -damp * t;
      if (arg > 60.0) arg = 60.0;
      if (arg < -60.0) arg = -60.0;
      return theta[0] * expF64(arg) * cosF64(omega * t + phase);
    },
    _ => {
      return theta[0] * t;
    }
  }
}

function evalCalibSse(
  kind: CalibModelKind,
  nParams: i32,
  theta: ptr<f64>,
  obsT: ptr<f64>,
  obsY: ptr<f64>,
  nObs: i32
): f64 {
  let sse: f64 = 0.0;
  for (let i: i32 = 0; i < nObs; i += 1) {
    let pred: f64 = evalCalibModel(kind, nParams, theta, obsT[i]);
    if (!isFiniteF64(pred)) return 1.0e300;
    let r: f64 = pred - obsY[i];
    sse += 0.5 * r * r;
  }
  return sse;
}

export function bayesCalibrateModel(
  kind: CalibModelKind,
  nParams: i32,
  initTheta: ptr<f64>,
  lo: ptr<f64>,
  hi: ptr<f64>,
  obsT: ptr<f64>,
  obsY: ptr<f64>,
  nObs: i32,
  iters: i32,
  outBestTheta: ptr<f64>,
  outBestCost: ptr<f64>
): i32 {
  if (
    nParams <= 0 ||
    nObs <= 0 ||
    iters <= 0 ||
    (initTheta as usize) == (0usize) ||
    (lo as usize) == (0usize) ||
    (hi as usize) == (0usize) ||
    (obsT as usize) == (0usize) ||
    (obsY as usize) == (0usize) ||
    (outBestTheta as usize) == (0usize)
  ) {
    return -1;
  }

  let mark: usize = scratchMark();
  let cur: ptr<f64> = scratchAlloc(nParams * 8) as ptr<f64>;
  let prop: ptr<f64> = scratchAlloc(nParams * 8) as ptr<f64>;
  let step: ptr<f64> = scratchAlloc(nParams * 8) as ptr<f64>;
  let rngPtr: usize = scratchAlloc(sizeof(Pcg32) as i32);
  let rng: Pcg32 = (rngPtr as Pcg32);
  pcg32Init(rng, 20261216i64, 7i64);

  for (let j: i32 = 0; j < nParams; j += 1) {
    let span: f64 = hi[j] - lo[j];
    if (span < 0.0) {
      scratchReset(mark);
      return -1;
    }
    let v: f64 = initTheta[j];
    if (v < lo[j]) v = lo[j];
    if (v > hi[j]) v = hi[j];
    cur[j] = v;
    outBestTheta[j] = v;
    step[j] = 0.12 * span if span > 0.0 else 0.0;
  }

  let curCost: f64 = evalCalibSse(kind, nParams, cur, obsT, obsY, nObs);
  let bestCost: f64 = curCost;
  let accepted: i32 = 0;
  let windowAccepted: i32 = 0;
  let windowLen: i32 = 50;
  let tempBase: f64 = fmin(fmax(curCost / (nObs as f64), 1.0e-3), 1.0);

  for (let it: i32 = 0; it < iters; it += 1) {
    let prog: f64 = (it as f64) / (iters as f64);
    let temp: f64 = fmax(tempBase * expF64(-7.0 * prog), 1.0e-6);

    for (let j: i32 = 0; j < nParams; j += 1) {
      let cand: f64 = cur[j] + step[j] * pcg32NormalF64(rng);
      if (cand < lo[j]) cand = lo[j] + (lo[j] - cand);
      if (cand > hi[j]) cand = hi[j] - (cand - hi[j]);
      if (cand < lo[j]) cand = lo[j];
      if (cand > hi[j]) cand = hi[j];
      prop[j] = cand;
    }

    let propCost: f64 = evalCalibSse(kind, nParams, prop, obsT, obsY, nObs);
    let accept: bool = false;
    if (propCost <= curCost) {
      accept = true;
    } else {
      let dLog: f64 = -(propCost - curCost) / temp;
      if (dLog > -50.0) {
        let u: f64 = pcg32UniformF64(rng);
        if (u < expF64(dLog)) accept = true;
      }
    }

    if (accept) {
      for (let j: i32 = 0; j < nParams; j += 1) {
        cur[j] = prop[j];
      }
      curCost = propCost;
      accepted += 1;
      windowAccepted += 1;
      if (propCost < bestCost) {
        bestCost = propCost;
        for (let j: i32 = 0; j < nParams; j += 1) {
          outBestTheta[j] = prop[j];
        }
      }
    }

    if (((it + 1) % windowLen) == 0) {
      let rate: f64 = (windowAccepted as f64) / (windowLen as f64);
      let adj: f64 = 1.2 if rate > 0.40 else (0.72 if rate < 0.22 else 0.92);
      for (let j: i32 = 0; j < nParams; j += 1) {
        let span: f64 = hi[j] - lo[j];
        step[j] = fmin(fmax(step[j] * adj, 1.0e-7 * fmax(span, 1.0)), 0.5 * span);
      }
      windowAccepted = 0;
    }
  }

  if ((outBestCost as usize) != (0usize)) {
    outBestCost[0] = bestCost;
  }
  scratchReset(mark);
  return accepted;
}

export function bayesCalibrate(
  nParams: i32,
  initTheta: ptr<f64>,
  lo: ptr<f64>,
  hi: ptr<f64>,
  obsT: ptr<f64>,
  obsY: ptr<f64>,
  nObs: i32,
  iters: i32,
  outBestTheta: ptr<f64>,
  outBestCost: ptr<f64>
): i32 {
  let kind: CalibModelKind = CalibModelKind.Linear if nParams == 1 else (CalibModelKind.ExpDecay if nParams == 2 else CalibModelKind.DampedOsc);
  return bayesCalibrateModel(kind, nParams, initTheta, lo, hi, obsT, obsY, nObs, iters, outBestTheta, outBestCost);
}

// ============================================================================
// 3. Pseudo-Arclength Continuation (palcTraceBranch)
// ============================================================================

// Traces curve f(x, lam) = a*x^2 + b*x*lam + c*lam + d = 0 using predictor-corrector
// pseudo-arclength continuation, passing cleanly through fold turning points (df/dx = 0).
export function palcTraceBranch(
  a: f64,
  b: f64,
  c: f64,
  d: f64,
  x0: f64,
  lam0: f64,
  dirX: f64,
  dirLam: f64,
  ds: f64,
  maxSteps: i32,
  outX: ptr<f64>,
  outLam: ptr<f64>
): i32 {
  if (maxSteps <= 0 || ds <= 0.0 || (outX as usize) == (0usize) || (outLam as usize) == (0usize)) {
    return 0;
  }

  let x: f64 = x0;
  let lam: f64 = lam0;

  // Initial orthogonal projection onto f(x, lam) = 0 if starting slightly off-manifold
  for (let k: i32 = 0; k < 8; k += 1) {
    let fVal: f64 = a * x * x + b * x * lam + c * lam + d;
    if (fabs(fVal) <= 1.0e-12) break;
    let gx: f64 = 2.0 * a * x + b * lam;
    let glam: f64 = b * x + c;
    let g2: f64 = gx * gx + glam * glam;
    if (g2 <= 1.0e-18) break;
    x -= (fVal / g2) * gx;
    lam -= (fVal / g2) * glam;
  }

  // Initial unit tangent perpendicular to grad(f)
  let gx0: f64 = 2.0 * a * x + b * lam;
  let glam0: f64 = b * x + c;
  let gNorm0: f64 = sqrtF64(gx0 * gx0 + glam0 * glam0);
  if (gNorm0 <= 1.0e-15) return 0;

  let tx: f64 = -glam0 / gNorm0;
  let tlam: f64 = gx0 / gNorm0;
  let dX: f64 = dirX;
  let dLam: f64 = dirLam;
  if (dX == 0.0 && dLam == 0.0) dX = 1.0;
  if (tx * dX + tlam * dLam < 0.0) {
    tx = -tx;
    tlam = -tlam;
  }

  outX[0] = x;
  outLam[0] = lam;
  let count: i32 = 1;

  for (let stepIdx: i32 = 1; stepIdx < maxSteps; stepIdx += 1) {
    let xp: f64 = x + ds * tx;
    let lamp: f64 = lam + ds * tlam;
    let xc: f64 = xp;
    let lc: f64 = lamp;
    let converged: bool = false;

    for (let it: i32 = 0; it < 16; it += 1) {
      let f0: f64 = a * xc * xc + b * xc * lc + c * lc + d;
      let f1: f64 = tx * (xc - xp) + tlam * (lc - lamp);
      if (fabs(f0) + fabs(f1) <= 1.0e-11) {
        converged = true;
        break;
      }
      let dfdx: f64 = 2.0 * a * xc + b * lc;
      let dfdl: f64 = b * xc + c;
      let det: f64 = dfdx * tlam - dfdl * tx;
      if (fabs(det) <= 1.0e-15) break;

      let dx: f64 = (tlam * f0 - dfdl * f1) / det;
      let dlam: f64 = (-tx * f0 + dfdx * f1) / det;
      xc -= dx;
      lc -= dlam;
      if (!isFiniteF64(xc) || !isFiniteF64(lc)) break;
    }

    if (!converged) break;

    x = xc;
    lam = lc;
    outX[count] = x;
    outLam[count] = lam;
    count += 1;

    let gx: f64 = 2.0 * a * x + b * lam;
    let glam: f64 = b * x + c;
    let gn: f64 = sqrtF64(gx * gx + glam * glam);
    if (gn <= 1.0e-15) break;
    let ntx: f64 = -glam / gn;
    let ntlam: f64 = gx / gn;
    if (ntx * tx + ntlam * tlam < 0.0) {
      ntx = -ntx;
      ntlam = -ntlam;
    }
    tx = ntx;
    tlam = ntlam;
  }

  return count;
}
