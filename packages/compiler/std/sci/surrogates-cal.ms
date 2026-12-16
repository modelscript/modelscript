// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Surrogates, Neural Graph Execution, Bayesian Calibration, Sensor Fusion & Explicit MPC:
// - Continuous-Time Echo State Network (CtesnModel)
// - POD-RBF Snapshot Surrogate (PodSurrogate)
// - World Action / Windowed Adaptive Model MLP (WamModel)
// - Physics-Informed Neural Network Collocation & Trainer (PinnCollocation)
// - Lightweight ONNX Graph Descriptor & Executor (OnnxGraph)
// - Metropolis-Hastings Bayesian Calibrator (BayesianCalibrator)
// - POD Virtual Sensor Fusion & Kalman Weighted Fusion (VirtualSensorFusion)
// - Explicit RBF/Affine & Piecewise-Affine MPC Lookup Table (ExplicitMpcTable)

import { ScratchPool } from "../alloc/scratch-pool";
import { dotF64, luFactorF64, luSolveF64 } from "../linalg/linalg";
import { floorF64 } from "../math/ad-dual-unboxed";
import {
  cosF64,
  expF64,
  fabs,
  fmax,
  fmin,
  logF64,
  MATH_PI,
  powF64,
  sigmoidF64,
  sinF64,
  sqrtF64,
  tanhF64,
} from "../math/elementary";
import {
  jacobiEigenSymmetricF64,
  OptimRng,
  rngInitKernel,
  rngNormalKernel,
  rngUniformKernel,
} from "./global-optim";

export newtype LayerId = i32;
export newtype SensorId = i32;
export newtype RegionId = i32;

export enum CollocationStrategy {
  Uniform = 0,
  Sobol = 1,
  Chebyshev = 2,
  LatinHypercube = 3,
  Halton = 4
}

export enum OnnxOpKind {
  Gemm = 0,
  MatMul = 1,
  Add = 2,
  Relu = 3,
  Tanh = 4,
  Sigmoid = 5,
  Silu = 6,
  LayerNorm = 7,
  Clip = 8
}

export enum WamActivation {
  WamLinear = 0,
  WamTanh = 1,
  WamRelu = 2,
  WamSigmoid = 3,
  WamSilu = 4
}

export enum SensorAlarmLevel {
  Normal = 0,
  Warning = 1,
  Critical = 2
}

const INF_POS: f64 = 1.0e300;

// ============================================================================
// 1. Continuous-Time Echo State Network (CtesnModel)
// ============================================================================

export struct CtesnModel {
  nr: i32;
  nu: i32;
  ny: i32;
  ridge: f64;
  spectralRadius: f64;
  wRes: ptr<f64>;  // nr * nr
  wIn: ptr<f64>;   // nr * nu
  wOut: ptr<f64>;  // ny * (nr + 1)
  trainRmse: f64;

  fn create(
    pool: ptr<ScratchPool>,
    reservoirSize: i32,
    inputDim: i32,
    outputDim: i32,
    spectralRadius: f64,
    ridgeLambda: f64,
    seedVal: i64
  ): ptr<CtesnModel> {
    let nr: i32 = reservoirSize > 0 ? reservoirSize : 16;
    let nu: i32 = inputDim > 0 ? inputDim : 1;
    let ny: i32 = outputDim > 0 ? outputDim : 1;
    let m: ptr<CtesnModel> = pool.allocBytes(sizeof(CtesnModel) as i32) as ptr<CtesnModel>;
    m.nr = nr;
    m.nu = nu;
    m.ny = ny;
    m.ridge = ridgeLambda > 0.0 ? ridgeLambda : 1.0e-5;
    m.spectralRadius = spectralRadius > 0.0 ? spectralRadius : 0.85;
    m.wRes = pool.allocF64(nr * nr);
    m.wIn = pool.allocF64(nr * nu);
    m.wOut = pool.allocF64(ny * (nr + 1));
    m.trainRmse = 0.0;

    with (pool.scope()) {
      let v: ptr<f64> = pool.allocF64(nr);
      let w: ptr<f64> = pool.allocF64(nr);
      let rng: ptr<OptimRng> = pool.allocBytes(sizeof(OptimRng) as i32) as ptr<OptimRng>;
      rngInitKernel(rng, seedVal, 1 as i64);
      ctesnInitKernel(m, rng, v, w);
    }
    return m;
  }

  // inputs: nSteps * nu, targets: nSteps * ny
  fn fit(self: ptr<CtesnModel>, pool: ptr<ScratchPool>, nSteps: i32, times: ptr<f64>, inputs: ptr<f64>, targets: ptr<f64>): f64 {
    let nr: i32 = self.nr;
    let p: i32 = nr + 1;
    let rmse: f64 = 0.0;
    with (pool.scope()) {
      let resStates: ptr<f64> = pool.allocF64(nSteps * nr);
      let r: ptr<f64> = pool.allocF64(nr);
      let rTmp: ptr<f64> = pool.allocF64(nr);
      let k1: ptr<f64> = pool.allocF64(nr);
      let k2: ptr<f64> = pool.allocF64(nr);
      let k3: ptr<f64> = pool.allocF64(nr);
      let k4: ptr<f64> = pool.allocF64(nr);
      let uMid: ptr<f64> = pool.allocF64(self.nu);
      let gMat: ptr<f64> = pool.allocF64(p * p);
      let rhs: ptr<f64> = pool.allocF64(p);
      let sol: ptr<f64> = pool.allocF64(p);
      let piv: ptr<i32> = pool.allocI32(p);
      rmse = ctesnFitKernel(self, nSteps, times, inputs, targets, resStates, r, rTmp, k1, k2, k3, k4, uMid, gMat, rhs, sol, piv);
    }
    self.trainRmse = rmse;
    return rmse;
  }

  fn predict(self: ptr<CtesnModel>, pool: ptr<ScratchPool>, nSteps: i32, times: ptr<f64>, inputs: ptr<f64>, outY: ptr<f64>): void {
    let nr: i32 = self.nr;
    with (pool.scope()) {
      let resStates: ptr<f64> = pool.allocF64(nSteps * nr);
      let r: ptr<f64> = pool.allocF64(nr);
      let rTmp: ptr<f64> = pool.allocF64(nr);
      let k1: ptr<f64> = pool.allocF64(nr);
      let k2: ptr<f64> = pool.allocF64(nr);
      let k3: ptr<f64> = pool.allocF64(nr);
      let k4: ptr<f64> = pool.allocF64(nr);
      let uMid: ptr<f64> = pool.allocF64(self.nu);
      ctesnPredictKernel(self, nSteps, times, inputs, outY, resStates, r, rTmp, k1, k2, k3, k4, uMid);
    }
  }
}

@no_gc
function ctesnInitKernel(m: ptr<CtesnModel>, rng: ptr<OptimRng>, v: ptr<f64>, w: ptr<f64>): void {
  let nr: i32 = m.nr;
  let nu: i32 = m.nu;
  for (let i: i32 = 0; i < nr * nr; i += 1) {
    let u: f64 = rngUniformKernel(rng) * 2.0 - 1.0;
    m.wRes[i] = u < 0.35 ? (rngUniformKernel(rng) * 2.0 - 1.0) : 0.0;
  }
  let invSqrt: f64 = 1.0 / sqrtF64(nr as f64);
  for (let i: i32 = 0; i < nr; i += 1) v[i] = invSqrt;
  let estRho: f64 = 1.0;
  for (let it: i32 = 0; it < 20; it += 1) {
    for (let i: i32 = 0; i < nr; i += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < nr; j += 1) s += m.wRes[i * nr + j] * v[j];
      w[i] = s;
    }
    let nrm: f64 = sqrtF64(dotF64(nr, w, w));
    if (nrm > 1.0e-12) {
      estRho = nrm;
      for (let i: i32 = 0; i < nr; i += 1) v[i] = w[i] / nrm;
    }
  }
  let scale: f64 = m.spectralRadius / (estRho > 1.0e-6 ? estRho : 1.0e-6);
  for (let i: i32 = 0; i < nr * nr; i += 1) m.wRes[i] *= scale;
  for (let i: i32 = 0; i < nr * nu; i += 1) m.wIn[i] = 0.5 * (rngUniformKernel(rng) * 2.0 - 1.0);
  for (let i: i32 = 0; i < m.ny * (nr + 1); i += 1) m.wOut[i] = 0.0;
}

@no_gc
function ctesnRhsKernel(m: ptr<CtesnModel>, r: ptr<f64>, u: ptr<f64>, drOut: ptr<f64>): void {
  let nr: i32 = m.nr;
  let nu: i32 = m.nu;
  for (let i: i32 = 0; i < nr; i += 1) {
    let s: f64 = 0.0;
    let rOff: i32 = i * nr;
    for (let j: i32 = 0; j < nr; j += 1) s += m.wRes[rOff + j] * r[j];
    let inOff: i32 = i * nu;
    for (let k: i32 = 0; k < nu; k += 1) s += m.wIn[inOff + k] * u[k];
    drOut[i] = tanhF64(s) - r[i];
  }
}

@no_gc
function ctesnIntegrateKernel(
  m: ptr<CtesnModel>,
  nSteps: i32,
  times: ptr<f64>,
  inputs: ptr<f64>,
  resStates: ptr<f64>,
  r: ptr<f64>,
  rTmp: ptr<f64>,
  k1: ptr<f64>,
  k2: ptr<f64>,
  k3: ptr<f64>,
  k4: ptr<f64>,
  uMid: ptr<f64>
): void {
  let nr: i32 = m.nr;
  let nu: i32 = m.nu;
  for (let i: i32 = 0; i < nr; i += 1) { r[i] = 0.0; resStates[i] = 0.0; }
  for (let step: i32 = 0; step < nSteps - 1; step += 1) {
    let dt: f64 = times[step + 1] - times[step];
    let u0: ptr<f64> = ((inputs as usize) + (((step * nu) as usize) * 8)) as ptr<f64>;
    let u1: ptr<f64> = ((inputs as usize) + ((((step + 1) * nu) as usize) * 8)) as ptr<f64>;
    for (let k: i32 = 0; k < nu; k += 1) uMid[k] = 0.5 * (u0[k] + u1[k]);

    ctesnRhsKernel(m, r, u0, k1);
    for (let i: i32 = 0; i < nr; i += 1) rTmp[i] = r[i] + 0.5 * dt * k1[i];
    ctesnRhsKernel(m, rTmp, uMid, k2);
    for (let i: i32 = 0; i < nr; i += 1) rTmp[i] = r[i] + 0.5 * dt * k2[i];
    ctesnRhsKernel(m, rTmp, uMid, k3);
    for (let i: i32 = 0; i < nr; i += 1) rTmp[i] = r[i] + dt * k3[i];
    ctesnRhsKernel(m, rTmp, u1, k4);

    let outOff: i32 = (step + 1) * nr;
    for (let i: i32 = 0; i < nr; i += 1) {
      let nxt: f64 = r[i] + (dt / 6.0) * (k1[i] + 2.0 * k2[i] + 2.0 * k3[i] + k4[i]);
      r[i] = nxt;
      resStates[outOff + i] = nxt;
    }
  }
}

@no_gc
function ctesnFitKernel(
  m: ptr<CtesnModel>,
  nSteps: i32,
  times: ptr<f64>,
  inputs: ptr<f64>,
  targets: ptr<f64>,
  resStates: ptr<f64>,
  r: ptr<f64>,
  rTmp: ptr<f64>,
  k1: ptr<f64>,
  k2: ptr<f64>,
  k3: ptr<f64>,
  k4: ptr<f64>,
  uMid: ptr<f64>,
  gMat: ptr<f64>,
  rhs: ptr<f64>,
  sol: ptr<f64>,
  piv: ptr<i32>
): f64 {
  ctesnIntegrateKernel(m, nSteps, times, inputs, resStates, r, rTmp, k1, k2, k3, k4, uMid);
  let nr: i32 = m.nr;
  let ny: i32 = m.ny;
  let p: i32 = nr + 1;

  for (let i: i32 = 0; i < p * p; i += 1) gMat[i] = 0.0;
  for (let i: i32 = 0; i < p; i += 1) gMat[i * p + i] = m.ridge;

  for (let t: i32 = 0; t < nSteps; t += 1) {
    let rt: ptr<f64> = ((resStates as usize) + (((t * nr) as usize) * 8)) as ptr<f64>;
    for (let i: i32 = 0; i < p; i += 1) {
      let ri: f64 = i < nr ? rt[i] : 1.0;
      let rowOff: i32 = i * p;
      for (let j: i32 = 0; j < p; j += 1) {
        let rj: f64 = j < nr ? rt[j] : 1.0;
        gMat[rowOff + j] += ri * rj;
      }
    }
  }
  if (!luFactorF64(p, gMat, piv)) return INF_POS;

  for (let outIdx: i32 = 0; outIdx < ny; outIdx += 1) {
    for (let i: i32 = 0; i < p; i += 1) rhs[i] = 0.0;
    for (let t: i32 = 0; t < nSteps; t += 1) {
      let rt: ptr<f64> = ((resStates as usize) + (((t * nr) as usize) * 8)) as ptr<f64>;
      let yt: f64 = targets[t * ny + outIdx];
      for (let i: i32 = 0; i < nr; i += 1) rhs[i] += rt[i] * yt;
      rhs[nr] += yt;
    }
    luSolveF64(p, gMat, piv, rhs, sol);
    for (let i: i32 = 0; i < p; i += 1) m.wOut[outIdx * p + i] = sol[i];
  }

  let sqErr: f64 = 0.0;
  for (let t: i32 = 0; t < nSteps; t += 1) {
    let rt: ptr<f64> = ((resStates as usize) + (((t * nr) as usize) * 8)) as ptr<f64>;
    for (let outIdx: i32 = 0; outIdx < ny; outIdx += 1) {
      let pred: f64 = m.wOut[outIdx * p + nr];
      for (let i: i32 = 0; i < nr; i += 1) pred += m.wOut[outIdx * p + i] * rt[i];
      let d: f64 = pred - targets[t * ny + outIdx];
      sqErr += d * d;
    }
  }
  return sqrtF64(sqErr / ((nSteps * ny > 0 ? nSteps * ny : 1) as f64));
}

@no_gc
function ctesnPredictKernel(
  m: ptr<CtesnModel>,
  nSteps: i32,
  times: ptr<f64>,
  inputs: ptr<f64>,
  outY: ptr<f64>,
  resStates: ptr<f64>,
  r: ptr<f64>,
  rTmp: ptr<f64>,
  k1: ptr<f64>,
  k2: ptr<f64>,
  k3: ptr<f64>,
  k4: ptr<f64>,
  uMid: ptr<f64>
): void {
  ctesnIntegrateKernel(m, nSteps, times, inputs, resStates, r, rTmp, k1, k2, k3, k4, uMid);
  let nr: i32 = m.nr;
  let ny: i32 = m.ny;
  let p: i32 = nr + 1;
  for (let t: i32 = 0; t < nSteps; t += 1) {
    let rt: ptr<f64> = ((resStates as usize) + (((t * nr) as usize) * 8)) as ptr<f64>;
    for (let outIdx: i32 = 0; outIdx < ny; outIdx += 1) {
      let pred: f64 = m.wOut[outIdx * p + nr];
      for (let i: i32 = 0; i < nr; i += 1) pred += m.wOut[outIdx * p + i] * rt[i];
      outY[t * ny + outIdx] = pred;
    }
  }
}

// ============================================================================
// 2. Sirovich Snapshot POD-RBF Surrogate (PodSurrogate)
// ============================================================================

export struct PodSurrogate {
  numFeatures: i32;
  numModes: i32;
  paramDim: i32;
  numCenters: i32;
  numScalars: i32;
  capturedEnergy: f64;
  gamma: f64;
  meanField: ptr<f64>;    // numFeatures
  basisModes: ptr<f64>;   // numModes * numFeatures (col-major mode m at m*N)
  eigenvalues: ptr<f64>;  // numModes
  centers: ptr<f64>;      // numCenters * paramDim
  latentWeights: ptr<f64>;// numModes * (1 + paramDim + numCenters)
  scalarWeights: ptr<f64>;// numScalars * (1 + paramDim + numCenters)
  paramMin: ptr<f64>;     // paramDim
  paramMax: ptr<f64>;     // paramDim

  // snapshots: numSnapshots * numFeatures (col-major snapshot j at j*N)
  // params: numSnapshots * paramDim, scalarOutputs: numSnapshots * numScalars
  fn train(
    pool: ptr<ScratchPool>,
    numFeatures: i32,
    numSnapshots: i32,
    paramDim: i32,
    numScalars: i32,
    snapshots: ptr<f64>,
    params: ptr<f64>,
    scalarOutputs: ptr<f64>,
    energyThreshold: f64,
    maxModes: i32,
    ridgeLambda: f64
  ): ptr<PodSurrogate> {
    let n: i32 = numFeatures;
    let m: i32 = numSnapshots;
    let pd: i32 = paramDim;
    let ns: i32 = numScalars;
    let kMax: i32 = maxModes < m ? maxModes : m;
    if (kMax < 1) kMax = 1;

    let pod: ptr<PodSurrogate> = pool.allocBytes(sizeof(PodSurrogate) as i32) as ptr<PodSurrogate>;
    pod.numFeatures = n;
    pod.paramDim = pd;
    pod.numCenters = m;
    pod.numScalars = ns;
    pod.meanField = pool.allocF64(n);
    pod.centers = pool.allocF64(m * pd);
    pod.paramMin = pool.allocF64(pd);
    pod.paramMax = pool.allocF64(pd);

    for (let i: i32 = 0; i < m * pd; i += 1) pod.centers[i] = params[i];

    let nFeat: i32 = 1 + pd + m;
    pod.latentWeights = pool.allocF64(kMax * nFeat);
    pod.scalarWeights = pool.allocF64((ns > 0 ? ns : 1) * nFeat);
    pod.basisModes = pool.allocF64(kMax * n);
    pod.eigenvalues = pool.allocF64(kMax);

    with (pool.scope()) {
      let xFluc: ptr<f64> = pool.allocF64(n * m);
      let cMat: ptr<f64> = pool.allocF64(m * m);
      let eigVecs: ptr<f64> = pool.allocF64(m * m);
      let eigVals: ptr<f64> = pool.allocF64(m);
      let workA: ptr<f64> = pool.allocF64(m * m);
      let perm: ptr<i32> = pool.allocI32(m);
      let aLat: ptr<f64> = pool.allocF64(m * kMax);
      let phiMat: ptr<f64> = pool.allocF64(m * nFeat);
      let gMat: ptr<f64> = pool.allocF64(nFeat * nFeat);
      let rhs: ptr<f64> = pool.allocF64(nFeat);
      let sol: ptr<f64> = pool.allocF64(nFeat);
      let piv: ptr<i32> = pool.allocI32(nFeat);
      podTrainKernel(
        pod, n, m, pd, ns, kMax, energyThreshold, ridgeLambda,
        snapshots, params, scalarOutputs, xFluc, cMat, eigVecs, eigVals, workA, perm,
        aLat, phiMat, gMat, rhs, sol, piv
      );
    }
    return pod;
  }

  fn predict(
    self: ptr<PodSurrogate>,
    pool: ptr<ScratchPool>,
    params: ptr<f64>,
    outLatent: ptr<f64>,
    outScalars: ptr<f64>,
    outField: ptr<f64>
  ): bool {
    let inDomain: bool = true;
    for (let p: i32 = 0; p < self.paramDim; p += 1) {
      if (params[p] < self.paramMin[p] || params[p] > self.paramMax[p]) inDomain = false;
    }
    with (pool.scope()) {
      let phi: ptr<f64> = pool.allocF64(1 + self.paramDim + self.numCenters);
      podPredictKernel(self, params, phi, outLatent, outScalars, outField);
    }
    return inDomain;
  }
}

@no_gc
function podTrainKernel(
  pod: ptr<PodSurrogate>,
  n: i32,
  m: i32,
  pd: i32,
  ns: i32,
  kMax: i32,
  energyThreshold: f64,
  ridge: f64,
  snapshots: ptr<f64>,
  params: ptr<f64>,
  scalarOutputs: ptr<f64>,
  xFluc: ptr<f64>,
  cMat: ptr<f64>,
  eigVecs: ptr<f64>,
  eigVals: ptr<f64>,
  workA: ptr<f64>,
  perm: ptr<i32>,
  aLat: ptr<f64>,
  phiMat: ptr<f64>,
  gMat: ptr<f64>,
  rhs: ptr<f64>,
  sol: ptr<f64>,
  piv: ptr<i32>
): void {
  let invM: f64 = 1.0 / (m as f64);
  for (let i: i32 = 0; i < n; i += 1) pod.meanField[i] = 0.0;
  for (let j: i32 = 0; j < m; j += 1) {
    let off: i32 = j * n;
    for (let i: i32 = 0; i < n; i += 1) pod.meanField[i] += snapshots[off + i] * invM;
  }
  for (let j: i32 = 0; j < m; j += 1) {
    let off: i32 = j * n;
    for (let i: i32 = 0; i < n; i += 1) xFluc[off + i] = snapshots[off + i] - pod.meanField[i];
  }
  for (let j: i32 = 0; j < m; j += 1) {
    for (let k: i32 = j; k < m; k += 1) {
      let dot: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) dot += xFluc[j * n + i] * xFluc[k * n + i];
      let val: f64 = dot * invM;
      cMat[j * m + k] = val;
      cMat[k * m + j] = val;
    }
    perm[j] = j;
  }
  jacobiEigenSymmetricF64(m, cMat, eigVecs, eigVals, 50, workA);

  for (let i: i32 = 0; i < m - 1; i += 1) {
    for (let j: i32 = i + 1; j < m; j += 1) {
      if (eigVals[perm[j]] > eigVals[perm[i]]) {
        let t: i32 = perm[i]; perm[i] = perm[j]; perm[j] = t;
      }
    }
  }
  let totalE: f64 = 0.0;
  for (let i: i32 = 0; i < m; i += 1) {
    let ev: f64 = eigVals[perm[i]] > 0.0 ? eigVals[perm[i]] : 0.0;
    totalE += ev;
  }
  if (totalE < 1.0e-12) totalE = 1.0e-12;

  let cumE: f64 = 0.0;
  let kSel: i32 = 0;
  while (kSel < kMax && kSel < m) {
    let ev: f64 = eigVals[perm[kSel]] > 0.0 ? eigVals[perm[kSel]] : 0.0;
    pod.eigenvalues[kSel] = ev;
    cumE += ev;
    kSel += 1;
    if (cumE / totalE >= energyThreshold) break;
  }
  pod.numModes = kSel;
  pod.capturedEnergy = cumE / totalE;

  for (let mode: i32 = 0; mode < kSel; mode += 1) {
    let eigIdx: i32 = perm[mode];
    let lam: f64 = pod.eigenvalues[mode];
    let normFac: f64 = lam > 1.0e-14 ? (1.0 / sqrtF64((m as f64) * lam)) : 0.0;
    let mOff: i32 = mode * n;
    let normSq: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < m; j += 1) s += xFluc[j * n + i] * eigVecs[j * m + eigIdx];
      let v: f64 = s * normFac;
      pod.basisModes[mOff + i] = v;
      normSq += v * v;
    }
    let invN: f64 = normSq > 1.0e-14 ? (1.0 / sqrtF64(normSq)) : 0.0;
    for (let i: i32 = 0; i < n; i += 1) pod.basisModes[mOff + i] *= invN;
  }

  for (let j: i32 = 0; j < m; j += 1) {
    for (let mode: i32 = 0; mode < kSel; mode += 1) {
      let dot: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) dot += pod.basisModes[mode * n + i] * xFluc[j * n + i];
      aLat[j * kSel + mode] = dot;
    }
  }

  for (let p: i32 = 0; p < pd; p += 1) {
    let lo: f64 = INF_POS;
    let hi: f64 = -INF_POS;
    for (let j: i32 = 0; j < m; j += 1) {
      let v: f64 = params[j * pd + p];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    pod.paramMin[p] = lo;
    pod.paramMax[p] = hi;
  }
  let diagSq: f64 = 0.0;
  for (let p: i32 = 0; p < pd; p += 1) {
    let span: f64 = pod.paramMax[p] - pod.paramMin[p];
    diagSq += span * span;
  }
  let sig: f64 = fmax(1.0e-3, 0.35 * sqrtF64(diagSq));
  pod.gamma = 0.5 / (sig * sig);

  let nFeat: i32 = 1 + pd + m;
  for (let j: i32 = 0; j < m; j += 1) {
    let rowOff: i32 = j * nFeat;
    phiMat[rowOff] = 1.0;
    for (let p: i32 = 0; p < pd; p += 1) phiMat[rowOff + 1 + p] = params[j * pd + p];
    for (let c: i32 = 0; c < m; c += 1) {
      let d2: f64 = 0.0;
      for (let p: i32 = 0; p < pd; p += 1) {
        let df: f64 = params[j * pd + p] - pod.centers[c * pd + p];
        d2 += df * df;
      }
      phiMat[rowOff + 1 + pd + c] = expF64(-pod.gamma * d2);
    }
  }

  for (let i: i32 = 0; i < nFeat * nFeat; i += 1) gMat[i] = 0.0;
  for (let i: i32 = 0; i < nFeat; i += 1) gMat[i * nFeat + i] = ridge;
  for (let j: i32 = 0; j < m; j += 1) {
    let rowOff: i32 = j * nFeat;
    for (let r: i32 = 0; r < nFeat; r += 1) {
      let pr: f64 = phiMat[rowOff + r];
      for (let c: i32 = 0; c < nFeat; c += 1) gMat[r * nFeat + c] += pr * phiMat[rowOff + c];
    }
  }
  if (!luFactorF64(nFeat, gMat, piv)) return;

  for (let mode: i32 = 0; mode < kSel; mode += 1) {
    for (let r: i32 = 0; r < nFeat; r += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < m; j += 1) s += phiMat[j * nFeat + r] * aLat[j * kSel + mode];
      rhs[r] = s;
    }
    luSolveF64(nFeat, gMat, piv, rhs, sol);
    for (let r: i32 = 0; r < nFeat; r += 1) pod.latentWeights[mode * nFeat + r] = sol[r];
  }
  for (let q: i32 = 0; q < ns; q += 1) {
    for (let r: i32 = 0; r < nFeat; r += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < m; j += 1) s += phiMat[j * nFeat + r] * scalarOutputs[j * ns + q];
      rhs[r] = s;
    }
    luSolveF64(nFeat, gMat, piv, rhs, sol);
    for (let r: i32 = 0; r < nFeat; r += 1) pod.scalarWeights[q * nFeat + r] = sol[r];
  }
}

@no_gc
function podPredictKernel(
  pod: ptr<PodSurrogate>,
  params: ptr<f64>,
  phi: ptr<f64>,
  outLatent: ptr<f64>,
  outScalars: ptr<f64>,
  outField: ptr<f64>
): void {
  let pd: i32 = pod.paramDim;
  let m: i32 = pod.numCenters;
  let k: i32 = pod.numModes;
  let n: i32 = pod.numFeatures;
  let nFeat: i32 = 1 + pd + m;

  phi[0] = 1.0;
  for (let p: i32 = 0; p < pd; p += 1) phi[1 + p] = params[p];
  for (let c: i32 = 0; c < m; c += 1) {
    let d2: f64 = 0.0;
    for (let p: i32 = 0; p < pd; p += 1) {
      let df: f64 = params[p] - pod.centers[c * pd + p];
      d2 += df * df;
    }
    phi[1 + pd + c] = expF64(-pod.gamma * d2);
  }

  for (let mode: i32 = 0; mode < k; mode += 1) {
    outLatent[mode] = dotF64(nFeat, ((pod.latentWeights as usize) + (((mode * nFeat) as usize) * 8)) as ptr<f64>, phi);
  }
  if ((outScalars as usize) != 0) {
    for (let q: i32 = 0; q < pod.numScalars; q += 1) {
      outScalars[q] = dotF64(nFeat, ((pod.scalarWeights as usize) + (((q * nFeat) as usize) * 8)) as ptr<f64>, phi);
    }
  }
  if ((outField as usize) != 0) {
    for (let i: i32 = 0; i < n; i += 1) outField[i] = pod.meanField[i];
    for (let mode: i32 = 0; mode < k; mode += 1) {
      let am: f64 = outLatent[mode];
      let mOff: i32 = mode * n;
      for (let i: i32 = 0; i < n; i += 1) outField[i] += am * pod.basisModes[mOff + i];
    }
  }
}

// ============================================================================
// 3. World Action / Windowed Adaptive Model MLP (WamModel)
// ============================================================================

export struct WamModel {
  nJoints: i32;
  nControls: i32;
  inputDim: i32;
  outputDim: i32;
  numLayers: i32;
  totalWeights: i32;
  totalBiases: i32;
  maxLayerWidth: i32;
  layerIn: ptr<i32>;
  layerOut: ptr<i32>;
  layerAct: ptr<i32>;
  wOffsets: ptr<i32>;
  bOffsets: ptr<i32>;
  weights: ptr<f64>;
  biases: ptr<f64>;
  inputMean: ptr<f64>;
  inputStd: ptr<f64>;
  outputMean: ptr<f64>;
  outputStd: ptr<f64>;
  finalMse: f64;

  fn create(
    pool: ptr<ScratchPool>,
    nJoints: i32,
    nControls: i32,
    outputDim: i32,
    numHiddenLayers: i32,
    hiddenWidths: ptr<i32>,
    seedVal: i64
  ): ptr<WamModel> {
    let inDim: i32 = 2 * nJoints + nControls;
    let outDim: i32 = outputDim > 0 ? outputDim : nJoints;
    let nl: i32 = numHiddenLayers + 1;
    let w: ptr<WamModel> = pool.allocBytes(sizeof(WamModel) as i32) as ptr<WamModel>;
    w.nJoints = nJoints;
    w.nControls = nControls;
    w.inputDim = inDim;
    w.outputDim = outDim;
    w.numLayers = nl;
    w.layerIn = pool.allocI32(nl);
    w.layerOut = pool.allocI32(nl);
    w.layerAct = pool.allocI32(nl);
    w.wOffsets = pool.allocI32(nl);
    w.bOffsets = pool.allocI32(nl);
    w.inputMean = pool.allocF64(inDim);
    w.inputStd = pool.allocF64(inDim);
    w.outputMean = pool.allocF64(outDim);
    w.outputStd = pool.allocF64(outDim);
    w.finalMse = 0.0;

    let prevDim: i32 = inDim;
    let wTot: i32 = 0;
    let bTot: i32 = 0;
    let maxW: i32 = inDim > outDim ? inDim : outDim;
    for (let l: i32 = 0; l < nl; l += 1) {
      let curOut: i32 = l < numHiddenLayers ? hiddenWidths[l] : outDim;
      w.layerIn[l] = prevDim;
      w.layerOut[l] = curOut;
      w.layerAct[l] = l < numHiddenLayers ? 1 : 0; // Tanh hidden, Linear output
      w.wOffsets[l] = wTot;
      w.bOffsets[l] = bTot;
      wTot += curOut * prevDim;
      bTot += curOut;
      if (curOut > maxW) maxW = curOut;
      prevDim = curOut;
    }
    w.totalWeights = wTot;
    w.totalBiases = bTot;
    w.maxLayerWidth = maxW;
    w.weights = pool.allocF64(wTot);
    w.biases = pool.allocF64(bTot);

    for (let i: i32 = 0; i < inDim; i += 1) { w.inputMean[i] = 0.0; w.inputStd[i] = 1.0; }
    for (let i: i32 = 0; i < outDim; i += 1) { w.outputMean[i] = 0.0; w.outputStd[i] = 1.0; }

    with (pool.scope()) {
      let rng: ptr<OptimRng> = pool.allocBytes(sizeof(OptimRng) as i32) as ptr<OptimRng>;
      rngInitKernel(rng, seedVal, 1 as i64);
      for (let l: i32 = 0; l < nl; l += 1) {
        let scale: f64 = sqrtF64(2.0 / ((w.layerIn[l] + w.layerOut[l]) as f64));
        let off: i32 = w.wOffsets[l];
        let cnt: i32 = w.layerIn[l] * w.layerOut[l];
        for (let k: i32 = 0; k < cnt; k += 1) {
          w.weights[off + k] = (rngUniformKernel(rng) * 2.0 - 1.0) * scale;
        }
        let boff: i32 = w.bOffsets[l];
        for (let k: i32 = 0; k < w.layerOut[l]; k += 1) w.biases[boff + k] = 0.0;
      }
    }
    return w;
  }

  fn evaluate(self: ptr<WamModel>, pool: ptr<ScratchPool>, q: ptr<f64>, dq: ptr<f64>, u: ptr<f64>, outTau: ptr<f64>): void {
    with (pool.scope()) {
      let bufA: ptr<f64> = pool.allocF64(self.maxLayerWidth);
      let bufB: ptr<f64> = pool.allocF64(self.maxLayerWidth);
      wamForwardKernel(self, q, dq, u, bufA, bufB, outTau);
    }
  }

  // q: nSamples * nJoints, dq: nSamples * nJoints, u: nSamples * nControls, tauRes: nSamples * outputDim
  fn fit(
    self: ptr<WamModel>,
    pool: ptr<ScratchPool>,
    nSamples: i32,
    q: ptr<f64>,
    dq: ptr<f64>,
    u: ptr<f64>,
    tauRes: ptr<f64>,
    epochs: i32,
    lr: f64,
    l2Reg: f64
  ): f64 {
    let mse: f64 = 0.0;
    with (pool.scope()) {
      let xNorm: ptr<f64> = pool.allocF64(nSamples * self.inputDim);
      let yNorm: ptr<f64> = pool.allocF64(nSamples * self.outputDim);
      let acts: ptr<f64> = pool.allocF64((self.numLayers + 1) * self.maxLayerWidth);
      let deltas: ptr<f64> = pool.allocF64(self.maxLayerWidth);
      let nxtDeltas: ptr<f64> = pool.allocF64(self.maxLayerWidth);
      let gW: ptr<f64> = pool.allocF64(self.totalWeights);
      let gB: ptr<f64> = pool.allocF64(self.totalBiases);
      let mW: ptr<f64> = pool.allocF64(self.totalWeights);
      let vW: ptr<f64> = pool.allocF64(self.totalWeights);
      let mB: ptr<f64> = pool.allocF64(self.totalBiases);
      let vB: ptr<f64> = pool.allocF64(self.totalBiases);
      mse = wamTrainAdamKernel(self, nSamples, q, dq, u, tauRes, epochs, lr, l2Reg, xNorm, yNorm, acts, deltas, nxtDeltas, gW, gB, mW, vW, mB, vB);
    }
    self.finalMse = mse;
    return mse;
  }
}

@no_gc
export fn wamForwardKernel(
  w: ptr<WamModel>,
  q: ptr<f64>,
  dq: ptr<f64>,
  u: ptr<f64>,
  bufA: ptr<f64>,
  bufB: ptr<f64>,
  outTau: ptr<f64>
): void {
  let nj: i32 = w.nJoints;
  let nc: i32 = w.nControls;
  for (let i: i32 = 0; i < nj; i += 1) {
    bufA[i] = (q[i] - w.inputMean[i]) / w.inputStd[i];
    bufA[nj + i] = (dq[i] - w.inputMean[nj + i]) / w.inputStd[nj + i];
  }
  for (let i: i32 = 0; i < nc; i += 1) {
    bufA[2 * nj + i] = (u[i] - w.inputMean[2 * nj + i]) / w.inputStd[2 * nj + i];
  }

  let cur: ptr<f64> = bufA;
  let nxt: ptr<f64> = bufB;
  for (let l: i32 = 0; l < w.numLayers; l += 1) {
    let inD: i32 = w.layerIn[l];
    let outD: i32 = w.layerOut[l];
    let wOff: i32 = w.wOffsets[l];
    let bOff: i32 = w.bOffsets[l];
    let actKind: i32 = w.layerAct[l];
    for (let o: i32 = 0; o < outD; o += 1) {
      let s: f64 = w.biases[bOff + o];
      let rowOff: i32 = wOff + o * inD;
      for (let i: i32 = 0; i < inD; i += 1) s += w.weights[rowOff + i] * cur[i];
      if (actKind == 1) nxt[o] = tanhF64(s);
      else if (actKind == 2) nxt[o] = s > 0.0 ? s : 0.0;
      else if (actKind == 3) nxt[o] = sigmoidF64(s);
      else nxt[o] = s;
    }
    let tmp: ptr<f64> = cur;
    cur = nxt;
    nxt = tmp;
  }
  for (let o: i32 = 0; o < w.outputDim; o += 1) {
    outTau[o] = cur[o] * w.outputStd[o] + w.outputMean[o];
  }
}

@no_gc
function wamTrainAdamKernel(
  w: ptr<WamModel>,
  nSamples: i32,
  q: ptr<f64>,
  dq: ptr<f64>,
  u: ptr<f64>,
  tauRes: ptr<f64>,
  epochs: i32,
  lr: f64,
  l2Reg: f64,
  xNorm: ptr<f64>,
  yNorm: ptr<f64>,
  acts: ptr<f64>,
  deltas: ptr<f64>,
  nxtDeltas: ptr<f64>,
  gW: ptr<f64>,
  gB: ptr<f64>,
  mW: ptr<f64>,
  vW: ptr<f64>,
  mB: ptr<f64>,
  vB: ptr<f64>
): f64 {
  let nj: i32 = w.nJoints;
  let nc: i32 = w.nControls;
  let inD: i32 = w.inputDim;
  let outD: i32 = w.outputDim;
  let mw: i32 = w.maxLayerWidth;
  let nl: i32 = w.numLayers;
  let invN: f64 = 1.0 / (nSamples > 0 ? (nSamples as f64) : 1.0);

  // Normalization stats
  for (let j: i32 = 0; j < inD; j += 1) { w.inputMean[j] = 0.0; w.inputStd[j] = 0.0; }
  for (let j: i32 = 0; j < outD; j += 1) { w.outputMean[j] = 0.0; w.outputStd[j] = 0.0; }
  for (let s: i32 = 0; s < nSamples; s += 1) {
    for (let i: i32 = 0; i < nj; i += 1) {
      w.inputMean[i] += q[s * nj + i] * invN;
      w.inputMean[nj + i] += dq[s * nj + i] * invN;
    }
    for (let i: i32 = 0; i < nc; i += 1) w.inputMean[2 * nj + i] += u[s * nc + i] * invN;
    for (let i: i32 = 0; i < outD; i += 1) w.outputMean[i] += tauRes[s * outD + i] * invN;
  }
  for (let s: i32 = 0; s < nSamples; s += 1) {
    for (let i: i32 = 0; i < nj; i += 1) {
      let d1: f64 = q[s * nj + i] - w.inputMean[i];
      let d2: f64 = dq[s * nj + i] - w.inputMean[nj + i];
      w.inputStd[i] += d1 * d1 * invN;
      w.inputStd[nj + i] += d2 * d2 * invN;
    }
    for (let i: i32 = 0; i < nc; i += 1) {
      let d3: f64 = u[s * nc + i] - w.inputMean[2 * nj + i];
      w.inputStd[2 * nj + i] += d3 * d3 * invN;
    }
    for (let i: i32 = 0; i < outD; i += 1) {
      let dy: f64 = tauRes[s * outD + i] - w.outputMean[i];
      w.outputStd[i] += dy * dy * invN;
    }
  }
  for (let j: i32 = 0; j < inD; j += 1) {
    let sd: f64 = sqrtF64(w.inputStd[j]);
    w.inputStd[j] = sd > 1.0e-8 ? sd : 1.0;
  }
  for (let j: i32 = 0; j < outD; j += 1) {
    let sd: f64 = sqrtF64(w.outputStd[j]);
    w.outputStd[j] = sd > 1.0e-8 ? sd : 1.0;
  }

  for (let s: i32 = 0; s < nSamples; s += 1) {
    for (let i: i32 = 0; i < nj; i += 1) {
      xNorm[s * inD + i] = (q[s * nj + i] - w.inputMean[i]) / w.inputStd[i];
      xNorm[s * inD + nj + i] = (dq[s * nj + i] - w.inputMean[nj + i]) / w.inputStd[nj + i];
    }
    for (let i: i32 = 0; i < nc; i += 1) {
      xNorm[s * inD + 2 * nj + i] = (u[s * nc + i] - w.inputMean[2 * nj + i]) / w.inputStd[2 * nj + i];
    }
    for (let i: i32 = 0; i < outD; i += 1) {
      yNorm[s * outD + i] = (tauRes[s * outD + i] - w.outputMean[i]) / w.outputStd[i];
    }
  }

  for (let i: i32 = 0; i < w.totalWeights; i += 1) { mW[i] = 0.0; vW[i] = 0.0; }
  for (let i: i32 = 0; i < w.totalBiases; i += 1) { mB[i] = 0.0; vB[i] = 0.0; }

  let beta1: f64 = 0.9;
  let beta2: f64 = 0.999;
  let b1t: f64 = 1.0;
  let b2t: f64 = 1.0;
  let lastMse: f64 = 0.0;
  let scaleOut: f64 = 2.0 / ((nSamples * outD > 0 ? nSamples * outD : 1) as f64);

  for (let ep: i32 = 1; ep <= epochs; ep += 1) {
    for (let i: i32 = 0; i < w.totalWeights; i += 1) gW[i] = 0.0;
    for (let i: i32 = 0; i < w.totalBiases; i += 1) gB[i] = 0.0;
    let mseNorm: f64 = 0.0;

    for (let s: i32 = 0; s < nSamples; s += 1) {
      for (let i: i32 = 0; i < inD; i += 1) acts[i] = xNorm[s * inD + i];
      for (let l: i32 = 0; l < nl; l += 1) {
        let lIn: i32 = w.layerIn[l];
        let lOut: i32 = w.layerOut[l];
        let wOff: i32 = w.wOffsets[l];
        let bOff: i32 = w.bOffsets[l];
        let aKind: i32 = w.layerAct[l];
        let aPrev: ptr<f64> = ((acts as usize) + (((l * mw) as usize) * 8)) as ptr<f64>;
        let aCur: ptr<f64> = ((acts as usize) + ((((l + 1) * mw) as usize) * 8)) as ptr<f64>;
        for (let o: i32 = 0; o < lOut; o += 1) {
          let sum: f64 = w.biases[bOff + o];
          let rowOff: i32 = wOff + o * lIn;
          for (let i: i32 = 0; i < lIn; i += 1) sum += w.weights[rowOff + i] * aPrev[i];
          aCur[o] = aKind == 1 ? tanhF64(sum) : sum;
        }
      }
      let outAct: ptr<f64> = ((acts as usize) + (((nl * mw) as usize) * 8)) as ptr<f64>;
      for (let o: i32 = 0; o < outD; o += 1) {
        let diff: f64 = outAct[o] - yNorm[s * outD + o];
        mseNorm += diff * diff;
        deltas[o] = diff * scaleOut;
      }

      let l: i32 = nl - 1;
      while (l >= 0) {
        let lIn: i32 = w.layerIn[l];
        let lOut: i32 = w.layerOut[l];
        let wOff: i32 = w.wOffsets[l];
        let bOff: i32 = w.bOffsets[l];
        let aPrev: ptr<f64> = ((acts as usize) + (((l * mw) as usize) * 8)) as ptr<f64>;
        for (let i: i32 = 0; i < lIn; i += 1) nxtDeltas[i] = 0.0;
        for (let o: i32 = 0; o < lOut; o += 1) {
          let d: f64 = deltas[o];
          gB[bOff + o] += d;
          let rowOff: i32 = wOff + o * lIn;
          for (let i: i32 = 0; i < lIn; i += 1) {
            gW[rowOff + i] += d * aPrev[i];
            nxtDeltas[i] += d * w.weights[rowOff + i];
          }
        }
        if (l > 0) {
          let prevActKind: i32 = w.layerAct[l - 1];
          for (let i: i32 = 0; i < lIn; i += 1) {
            let av: f64 = aPrev[i];
            deltas[i] = prevActKind == 1 ? (nxtDeltas[i] * (1.0 - av * av)) : nxtDeltas[i];
          }
        }
        l -= 1;
      }
    }

    b1t *= beta1;
    b2t *= beta2;
    let invB1: f64 = 1.0 / (1.0 - b1t);
    let invB2: f64 = 1.0 / (1.0 - b2t);
    for (let i: i32 = 0; i < w.totalWeights; i += 1) {
      let g: f64 = gW[i] + l2Reg * w.weights[i];
      mW[i] = beta1 * mW[i] + (1.0 - beta1) * g;
      vW[i] = beta2 * vW[i] + (1.0 - beta2) * g * g;
      w.weights[i] -= lr * (mW[i] * invB1) / (sqrtF64(vW[i] * invB2) + 1.0e-8);
    }
    for (let i: i32 = 0; i < w.totalBiases; i += 1) {
      let g: f64 = gB[i];
      mB[i] = beta1 * mB[i] + (1.0 - beta1) * g;
      vB[i] = beta2 * vB[i] + (1.0 - beta2) * g * g;
      w.biases[i] -= lr * (mB[i] * invB1) / (sqrtF64(vB[i] * invB2) + 1.0e-8);
    }
    lastMse = mseNorm / ((nSamples * outD > 0 ? nSamples * outD : 1) as f64);
  }
  return lastMse;
}

// ============================================================================
// 4. PINN Collocation Generators & Trainer (PinnCollocation)
// ============================================================================

@no_gc
export fn vanDerCorput(n: i32, base: i32): f64 {
  let q: f64 = 0.0;
  let bk: f64 = 1.0 / (base as f64);
  let k: i32 = n;
  while (k > 0) {
    let rem: i32 = k % base;
    q += (rem as f64) * bk;
    k = k / base;
    bk /= (base as f64);
  }
  return q;
}

@no_gc
export fn generateCollocation1D(
  strategy: CollocationStrategy,
  t0: f64,
  t1: f64,
  count: i32,
  seedVal: i64,
  outPts: ptr<f64>
): i32 {
  let n: i32 = count >= 2 ? count : 2;
  let dur: f64 = t1 - t0;
  let mode: i32 = 0;
  match (strategy) {
    Sobol => { mode = 1; },
    Chebyshev => { mode = 2; },
    LatinHypercube => { mode = 3; },
    _ => { mode = 0; }
  }
  if (mode == 2) {
    for (let k: i32 = 0; k < n; k += 1) {
      let th: f64 = (MATH_PI * (k as f64)) / ((n - 1) as f64);
      let x: f64 = -cosF64(th);
      outPts[k] = t0 + 0.5 * (x + 1.0) * dur;
    }
    return n;
  }
  if (mode == 1) {
    for (let k: i32 = 0; k < n; k += 1) {
      outPts[k] = t0 + vanDerCorput(k + 1, 2) * dur;
    }
  } else if (mode == 3) {
    let st: u32 = ((seedVal as u32) == (0 as u32)) ? (42 as u32) : (seedVal as u32);
    let bin: f64 = dur / (n as f64);
    for (let k: i32 = 0; k < n; k += 1) {
      st = st * (1664525 as u32) + (1013904223 as u32);
      let u: f64 = (st as f64) / 4294967296.0;
      outPts[k] = t0 + ((k as f64) + u) * bin;
    }
  } else {
    let step: f64 = dur / ((n - 1) as f64);
    for (let k: i32 = 0; k < n; k += 1) outPts[k] = t0 + (k as f64) * step;
  }
  // Sort ascending
  for (let i: i32 = 0; i < n - 1; i += 1) {
    for (let j: i32 = i + 1; j < n; j += 1) {
      if (outPts[j] < outPts[i]) {
        let tmp: f64 = outPts[i]; outPts[i] = outPts[j]; outPts[j] = tmp;
      }
    }
  }
  return n;
}

export struct PinnCollocation {
  inDim: i32;
  outDim: i32;
  hiddenDim: i32;
  w1: ptr<f64>;  // hiddenDim * inDim
  b1: ptr<f64>;  // hiddenDim
  w2: ptr<f64>;  // outDim * hiddenDim
  b2: ptr<f64>;  // outDim
  lastLoss: f64;

  fn create(pool: ptr<ScratchPool>, inDim: i32, outDim: i32, hiddenDim: i32, seedVal: i64): ptr<PinnCollocation> {
    let id: i32 = inDim > 0 ? inDim : 1;
    let od: i32 = outDim > 0 ? outDim : 1;
    let hd: i32 = hiddenDim > 0 ? hiddenDim : 16;
    let p: ptr<PinnCollocation> = pool.allocBytes(sizeof(PinnCollocation) as i32) as ptr<PinnCollocation>;
    p.inDim = id;
    p.outDim = od;
    p.hiddenDim = hd;
    p.w1 = pool.allocF64(hd * id);
    p.b1 = pool.allocF64(hd);
    p.w2 = pool.allocF64(od * hd);
    p.b2 = pool.allocF64(od);
    p.lastLoss = 0.0;

    with (pool.scope()) {
      let rng: ptr<OptimRng> = pool.allocBytes(sizeof(OptimRng) as i32) as ptr<OptimRng>;
      rngInitKernel(rng, seedVal, 1 as i64);
      let s1: f64 = sqrtF64(2.0 / ((id + hd) as f64));
      let s2: f64 = sqrtF64(2.0 / ((hd + od) as f64));
      for (let i: i32 = 0; i < hd * id; i += 1) p.w1[i] = (rngUniformKernel(rng) * 2.0 - 1.0) * s1;
      for (let i: i32 = 0; i < hd; i += 1) p.b1[i] = 0.0;
      for (let i: i32 = 0; i < od * hd; i += 1) p.w2[i] = (rngUniformKernel(rng) * 2.0 - 1.0) * s2;
      for (let i: i32 = 0; i < od; i += 1) p.b2[i] = 0.0;
    }
    return p;
  }

  fn generatePoints(self: ptr<PinnCollocation>, strategy: CollocationStrategy, t0: f64, t1: f64, count: i32, seedVal: i64, outPts: ptr<f64>): i32 {
    return generateCollocation1D(strategy, t0, t1, count, seedVal, outPts);
  }

  fn eval(self: ptr<PinnCollocation>, x: ptr<f64>, hWork: ptr<f64>, outU: ptr<f64>): void {
    pinnEvalKernel(self, x, hWork, outU);
  }

  // Trains 1D ODE PINN for du/dt + decayK * u = 0, u(t0) = u0 on collocation points
  fn trainLinearDecayOde(
    self: ptr<PinnCollocation>,
    pool: ptr<ScratchPool>,
    nPts: i32,
    tPts: ptr<f64>,
    t0: f64,
    u0: f64,
    decayK: f64,
    lr: f64,
    epochs: i32
  ): f64 {
    let loss: f64 = 0.0;
    with (pool.scope()) {
      let h: ptr<f64> = pool.allocF64(self.hiddenDim);
      let dh: ptr<f64> = pool.allocF64(self.hiddenDim);
      let gw1: ptr<f64> = pool.allocF64(self.hiddenDim);
      let gb1: ptr<f64> = pool.allocF64(self.hiddenDim);
      let gw2: ptr<f64> = pool.allocF64(self.hiddenDim);
      let gb2: ptr<f64> = pool.allocF64(1);
      loss = pinnTrainDecayKernel(self, nPts, tPts, t0, u0, decayK, lr, epochs, h, dh, gw1, gb1, gw2, gb2);
    }
    self.lastLoss = loss;
    return loss;
  }
}

@no_gc
export fn pinnEvalKernel(p: ptr<PinnCollocation>, x: ptr<f64>, hWork: ptr<f64>, outU: ptr<f64>): void {
  let id: i32 = p.inDim;
  let hd: i32 = p.hiddenDim;
  let od: i32 = p.outDim;
  for (let i: i32 = 0; i < hd; i += 1) {
    let s: f64 = p.b1[i];
    for (let j: i32 = 0; j < id; j += 1) s += p.w1[i * id + j] * x[j];
    hWork[i] = tanhF64(s);
  }
  for (let o: i32 = 0; o < od; o += 1) {
    let s: f64 = p.b2[o];
    for (let i: i32 = 0; i < hd; i += 1) s += p.w2[o * hd + i] * hWork[i];
    outU[o] = s;
  }
}

@no_gc
function pinnTrainDecayKernel(
  p: ptr<PinnCollocation>,
  nPts: i32,
  tPts: ptr<f64>,
  t0: f64,
  u0: f64,
  decayK: f64,
  lr: f64,
  epochs: i32,
  h: ptr<f64>,
  dh: ptr<f64>,
  gw1: ptr<f64>,
  gb1: ptr<f64>,
  gw2: ptr<f64>,
  gb2: ptr<f64>
): f64 {
  let hd: i32 = p.hiddenDim;
  let invN: f64 = 1.0 / (nPts > 0 ? (nPts as f64) : 1.0);
  let lastLoss: f64 = 0.0;

  for (let ep: i32 = 0; ep < epochs; ep += 1) {
    for (let i: i32 = 0; i < hd; i += 1) { gw1[i] = 0.0; gb1[i] = 0.0; gw2[i] = 0.0; }
    gb2[0] = 0.0;
    let loss: f64 = 0.0;

    // Boundary condition loss at t0: (u(t0) - u0)^2
    let uInit: f64 = p.b2[0];
    for (let i: i32 = 0; i < hd; i += 1) {
      let th: f64 = tanhF64(p.w1[i] * t0 + p.b1[i]);
      h[i] = th;
      uInit += p.w2[i] * th;
    }
    let icErr: f64 = uInit - u0;
    loss += 5.0 * icErr * icErr;
    let dIc: f64 = 10.0 * icErr;
    gb2[0] += dIc;
    for (let i: i32 = 0; i < hd; i += 1) {
      gw2[i] += dIc * h[i];
      let dtanh: f64 = 1.0 - h[i] * h[i];
      let dPre: f64 = dIc * p.w2[i] * dtanh;
      gb1[i] += dPre;
      gw1[i] += dPre * t0;
    }

    // Collocation residual du/dt + decayK * u = 0
    for (let k: i32 = 0; k < nPts; k += 1) {
      let tk: f64 = tPts[k];
      let uVal: f64 = p.b2[0];
      let duDt: f64 = 0.0;
      for (let i: i32 = 0; i < hd; i += 1) {
        let th: f64 = tanhF64(p.w1[i] * tk + p.b1[i]);
        let dth: f64 = 1.0 - th * th;
        h[i] = th;
        dh[i] = dth;
        uVal += p.w2[i] * th;
        duDt += p.w2[i] * dth * p.w1[i];
      }
      let res: f64 = duDt + decayK * uVal;
      loss += invN * res * res;
      let gRes: f64 = 2.0 * invN * res;
      gb2[0] += gRes * decayK;
      for (let i: i32 = 0; i < hd; i += 1) {
        let th: f64 = h[i];
        let dth: f64 = dh[i];
        let d2th: f64 = -2.0 * th * dth;
        let w1i: f64 = p.w1[i];
        let w2i: f64 = p.w2[i];
        gw2[i] += gRes * (dth * w1i + decayK * th);
        let dResDz: f64 = gRes * w2i * (d2th * w1i + decayK * dth);
        gb1[i] += dResDz;
        gw1[i] += dResDz * tk + gRes * w2i * dth;
      }
    }

    for (let i: i32 = 0; i < hd; i += 1) {
      p.w1[i] -= lr * gw1[i];
      p.b1[i] -= lr * gb1[i];
      p.w2[i] -= lr * gw2[i];
    }
    p.b2[0] -= lr * gb2[0];
    lastLoss = loss;
  }
  return lastLoss;
}

// ============================================================================
// 5. Lightweight ONNX Graph Descriptor & Executor (OnnxGraph)
// ============================================================================

export struct OnnxGraph {
  maxNodes: i32;
  numNodes: i32;
  maxSlotDim: i32;
  numSlots: i32;
  weightCap: i32;
  biasCap: i32;
  weightLen: i32;
  biasLen: i32;
  opKind: ptr<i32>;
  inSlot0: ptr<i32>;
  inSlot1: ptr<i32>;
  outSlot: ptr<i32>;
  rows: ptr<i32>;
  cols: ptr<i32>;
  wOffset: ptr<i32>;
  bOffset: ptr<i32>;
  clipMin: ptr<f64>;
  clipMax: ptr<f64>;
  weights: ptr<f64>;
  biases: ptr<f64>;
  tensorBuf: ptr<f64>;

  fn create(
    pool: ptr<ScratchPool>,
    maxNodes: i32,
    numSlots: i32,
    maxSlotDim: i32,
    weightCap: i32,
    biasCap: i32
  ): ptr<OnnxGraph> {
    let mn: i32 = maxNodes > 0 ? maxNodes : 16;
    let ns: i32 = numSlots > 0 ? numSlots : 16;
    let msd: i32 = maxSlotDim > 0 ? maxSlotDim : 64;
    let wc: i32 = weightCap > 0 ? weightCap : 4096;
    let bc: i32 = biasCap > 0 ? biasCap : 256;
    let g: ptr<OnnxGraph> = pool.allocBytes(sizeof(OnnxGraph) as i32) as ptr<OnnxGraph>;
    g.maxNodes = mn;
    g.numNodes = 0;
    g.maxSlotDim = msd;
    g.numSlots = ns;
    g.weightCap = wc;
    g.biasCap = bc;
    g.weightLen = 0;
    g.biasLen = 0;
    g.opKind = pool.allocI32(mn);
    g.inSlot0 = pool.allocI32(mn);
    g.inSlot1 = pool.allocI32(mn);
    g.outSlot = pool.allocI32(mn);
    g.rows = pool.allocI32(mn);
    g.cols = pool.allocI32(mn);
    g.wOffset = pool.allocI32(mn);
    g.bOffset = pool.allocI32(mn);
    g.clipMin = pool.allocF64(mn);
    g.clipMax = pool.allocF64(mn);
    g.weights = pool.allocF64(wc);
    g.biases = pool.allocF64(bc);
    g.tensorBuf = pool.allocF64(ns * msd);
    return g;
  }

  // Gemm: out = W * in + b (W is fanOut x fanIn row-major)
  fn addGemmNode(
    self: ptr<OnnxGraph>,
    inSlot: i32,
    outSlot: i32,
    fanIn: i32,
    fanOut: i32,
    wData: ptr<f64>,
    bData: ptr<f64>
  ): i32 {
    if (self.numNodes >= self.maxNodes) return -1;
    let wSz: i32 = fanIn * fanOut;
    if (self.weightLen + wSz > self.weightCap || self.biasLen + fanOut > self.biasCap) return -1;
    let idx: i32 = self.numNodes;
    self.opKind[idx] = 0;
    self.inSlot0[idx] = inSlot;
    self.inSlot1[idx] = -1;
    self.outSlot[idx] = outSlot;
    self.rows[idx] = fanOut;
    self.cols[idx] = fanIn;
    self.wOffset[idx] = self.weightLen;
    self.bOffset[idx] = self.biasLen;
    self.clipMin[idx] = -INF_POS;
    self.clipMax[idx] = INF_POS;
    for (let i: i32 = 0; i < wSz; i += 1) self.weights[self.weightLen + i] = wData[i];
    if ((bData as usize) != 0) {
      for (let i: i32 = 0; i < fanOut; i += 1) self.biases[self.biasLen + i] = bData[i];
    } else {
      for (let i: i32 = 0; i < fanOut; i += 1) self.biases[self.biasLen + i] = 0.0;
    }
    self.weightLen += wSz;
    self.biasLen += fanOut;
    self.numNodes = idx + 1;
    return idx;
  }

  fn addActivationNode(self: ptr<OnnxGraph>, op: OnnxOpKind, inSlot: i32, outSlot: i32, dim: i32): i32 {
    if (self.numNodes >= self.maxNodes) return -1;
    let idx: i32 = self.numNodes;
    let code: i32 = 4;
    match (op) {
      Relu => { code = 3; },
      Tanh => { code = 4; },
      Sigmoid => { code = 5; },
      Silu => { code = 6; },
      _ => { code = 4; }
    }
    self.opKind[idx] = code;
    self.inSlot0[idx] = inSlot;
    self.inSlot1[idx] = -1;
    self.outSlot[idx] = outSlot;
    self.rows[idx] = dim;
    self.cols[idx] = dim;
    self.wOffset[idx] = 0;
    self.bOffset[idx] = 0;
    self.numNodes = idx + 1;
    return idx;
  }

  fn addClipNode(self: ptr<OnnxGraph>, inSlot: i32, outSlot: i32, dim: i32, lo: f64, hi: f64): i32 {
    if (self.numNodes >= self.maxNodes) return -1;
    let idx: i32 = self.numNodes;
    self.opKind[idx] = 8;
    self.inSlot0[idx] = inSlot;
    self.inSlot1[idx] = -1;
    self.outSlot[idx] = outSlot;
    self.rows[idx] = dim;
    self.cols[idx] = dim;
    self.clipMin[idx] = lo;
    self.clipMax[idx] = hi;
    self.numNodes = idx + 1;
    return idx;
  }

  fn execute(self: ptr<OnnxGraph>, inDim: i32, inputVec: ptr<f64>, outDim: i32, outVec: ptr<f64>): void {
    onnxExecuteKernel(self, inDim, inputVec, outDim, outVec);
  }
}

@no_gc
export fn onnxExecuteKernel(g: ptr<OnnxGraph>, inDim: i32, inputVec: ptr<f64>, outDim: i32, outVec: ptr<f64>): void {
  let stride: i32 = g.maxSlotDim;
  for (let i: i32 = 0; i < inDim && i < stride; i += 1) g.tensorBuf[i] = inputVec[i];
  let lastOutSlot: i32 = 0;

  for (let idx: i32 = 0; idx < g.numNodes; idx += 1) {
    let op: i32 = g.opKind[idx];
    let sIn: i32 = g.inSlot0[idx] * stride;
    let sOut: i32 = g.outSlot[idx] * stride;
    lastOutSlot = g.outSlot[idx];
    let rows: i32 = g.rows[idx];
    let cols: i32 = g.cols[idx];

    if (op == 0) {
      // Gemm
      let wOff: i32 = g.wOffset[idx];
      let bOff: i32 = g.bOffset[idx];
      for (let r: i32 = 0; r < rows; r += 1) {
        let acc: f64 = g.biases[bOff + r];
        let rOff: i32 = wOff + r * cols;
        for (let c: i32 = 0; c < cols; c += 1) acc += g.weights[rOff + c] * g.tensorBuf[sIn + c];
        g.tensorBuf[sOut + r] = acc;
      }
    } else if (op == 3) {
      for (let i: i32 = 0; i < rows; i += 1) {
        let v: f64 = g.tensorBuf[sIn + i];
        g.tensorBuf[sOut + i] = v > 0.0 ? v : 0.0;
      }
    } else if (op == 4) {
      for (let i: i32 = 0; i < rows; i += 1) g.tensorBuf[sOut + i] = tanhF64(g.tensorBuf[sIn + i]);
    } else if (op == 5) {
      for (let i: i32 = 0; i < rows; i += 1) g.tensorBuf[sOut + i] = sigmoidF64(g.tensorBuf[sIn + i]);
    } else if (op == 6) {
      for (let i: i32 = 0; i < rows; i += 1) {
        let v: f64 = g.tensorBuf[sIn + i];
        g.tensorBuf[sOut + i] = v * sigmoidF64(v);
      }
    } else if (op == 8) {
      let lo: f64 = g.clipMin[idx];
      let hi: f64 = g.clipMax[idx];
      for (let i: i32 = 0; i < rows; i += 1) {
        let v: f64 = g.tensorBuf[sIn + i];
        if (v < lo) v = lo;
        if (v > hi) v = hi;
        g.tensorBuf[sOut + i] = v;
      }
    }
  }

  let resOff: i32 = lastOutSlot * stride;
  for (let i: i32 = 0; i < outDim && i < stride; i += 1) outVec[i] = g.tensorBuf[resOff + i];
}

// ============================================================================
// 6. Metropolis-Hastings Bayesian Calibrator (BayesianCalibrator)
// ============================================================================

export struct BayesianCalibrator {
  paramDim: i32;
  maxSamples: i32;
  numAccepted: i32;
  numCollected: i32;
  curLogProb: f64;
  curTheta: ptr<f64>;
  propTheta: ptr<f64>;
  nominal: ptr<f64>;
  priorStd: ptr<f64>;
  lb: ptr<f64>;
  ub: ptr<f64>;
  samples: ptr<f64>;  // maxSamples * paramDim
  mean: ptr<f64>;
  stdDev: ptr<f64>;
  ci95Lo: ptr<f64>;
  ci95Hi: ptr<f64>;
  rng: ptr<OptimRng>;

  fn create(pool: ptr<ScratchPool>, paramDim: i32, maxSamples: i32, seedVal: i64): ptr<BayesianCalibrator> {
    let pd: i32 = paramDim > 0 ? paramDim : 1;
    let ms: i32 = maxSamples > 0 ? maxSamples : 512;
    let bc: ptr<BayesianCalibrator> = pool.allocBytes(sizeof(BayesianCalibrator) as i32) as ptr<BayesianCalibrator>;
    bc.paramDim = pd;
    bc.maxSamples = ms;
    bc.numAccepted = 0;
    bc.numCollected = 0;
    bc.curLogProb = -INF_POS;
    bc.curTheta = pool.allocF64(pd);
    bc.propTheta = pool.allocF64(pd);
    bc.nominal = pool.allocF64(pd);
    bc.priorStd = pool.allocF64(pd);
    bc.lb = pool.allocF64(pd);
    bc.ub = pool.allocF64(pd);
    bc.samples = pool.allocF64(ms * pd);
    bc.mean = pool.allocF64(pd);
    bc.stdDev = pool.allocF64(pd);
    bc.ci95Lo = pool.allocF64(pd);
    bc.ci95Hi = pool.allocF64(pd);
    bc.rng = pool.allocBytes(sizeof(OptimRng) as i32) as ptr<OptimRng>;
    rngInitKernel(bc.rng, seedVal, 1 as i64);
    for (let i: i32 = 0; i < pd; i += 1) {
      bc.nominal[i] = 0.0;
      bc.priorStd[i] = 1.0;
      bc.lb[i] = -1.0e9;
      bc.ub[i] = 1.0e9;
      bc.curTheta[i] = 0.0;
      bc.propTheta[i] = 0.0;
    }
    return bc;
  }

  fn setPrior(self: ptr<BayesianCalibrator>, idx: i32, nominalVal: f64, priorStdVal: f64, lower: f64, upper: f64): void {
    if (idx < 0 || idx >= self.paramDim) return;
    self.nominal[idx] = nominalVal;
    self.priorStd[idx] = priorStdVal > 1.0e-12 ? priorStdVal : 1.0;
    self.lb[idx] = lower;
    self.ub[idx] = upper;
    self.curTheta[idx] = nominalVal;
  }

  fn propose(self: ptr<BayesianCalibrator>, proposalStepScale: f64): ptr<f64> {
    for (let i: i32 = 0; i < self.paramDim; i += 1) {
      self.propTheta[i] = self.curTheta[i] + proposalStepScale * self.priorStd[i] * rngNormalKernel(self.rng);
    }
    return self.propTheta;
  }

  fn stepAcceptReject(self: ptr<BayesianCalibrator>, propLogLikelihood: f64, recordSample: bool): bool {
    return bayesMhAcceptKernel(self, propLogLikelihood, recordSample);
  }

  // Calibrate linear observation model y = X * theta + noise with Gaussian prior via MH MCMC
  fn calibrateLinearModel(
    self: ptr<BayesianCalibrator>,
    nObs: i32,
    xMat: ptr<f64>, // nObs * paramDim
    yObs: ptr<f64>,
    noiseSigma: f64,
    burnIn: i32,
    numKeep: i32,
    proposalScale: f64
  ): f64 {
    let pd: i32 = self.paramDim;
    let invSig2: f64 = 1.0 / (noiseSigma * noiseSigma + 1.0e-15);
    self.numAccepted = 0;
    self.numCollected = 0;
    self.curLogProb = bayesEvalLinearLogLik(nObs, pd, xMat, yObs, invSig2, self.curTheta);
    let totalIters: i32 = burnIn + (numKeep < self.maxSamples ? numKeep : self.maxSamples);

    for (let it: i32 = 0; it < totalIters; it += 1) {
      let prop: ptr<f64> = self.propose(proposalScale);
      let ll: f64 = bayesEvalLinearLogLik(nObs, pd, xMat, yObs, invSig2, prop);
      bayesMhAcceptKernel(self, ll, it >= burnIn);
    }
    self.summarize();
    return (self.numAccepted as f64) / ((totalIters > 0 ? totalIters : 1) as f64);
  }

  fn summarize(self: ptr<BayesianCalibrator>): void {
    bayesSummarizeKernel(self);
  }
}

@no_gc
function bayesEvalLinearLogLik(nObs: i32, pd: i32, xMat: ptr<f64>, yObs: ptr<f64>, invSig2: f64, theta: ptr<f64>): f64 {
  let sse: f64 = 0.0;
  for (let r: i32 = 0; r < nObs; r += 1) {
    let pred: f64 = 0.0;
    for (let c: i32 = 0; c < pd; c += 1) pred += xMat[r * pd + c] * theta[c];
    let diff: f64 = yObs[r] - pred;
    sse += diff * diff;
  }
  return -0.5 * sse * invSig2;
}

@no_gc
export fn bayesMhAcceptKernel(bc: ptr<BayesianCalibrator>, propLogLik: f64, recordSample: bool): bool {
  let pd: i32 = bc.paramDim;
  let inBounds: bool = true;
  let logPriorProp: f64 = 0.0;
  let logPriorCur: f64 = 0.0;
  for (let i: i32 = 0; i < pd; i += 1) {
    let pv: f64 = bc.propTheta[i];
    if (pv < bc.lb[i] || pv > bc.ub[i]) { inBounds = false; break; }
    let zp: f64 = (pv - bc.nominal[i]) / bc.priorStd[i];
    let zc: f64 = (bc.curTheta[i] - bc.nominal[i]) / bc.priorStd[i];
    logPriorProp += -0.5 * zp * zp;
    logPriorCur += -0.5 * zc * zc;
  }
  let accepted: bool = false;
  if (inBounds) {
    let propPost: f64 = propLogLik + logPriorProp;
    let curPost: f64 = bc.curLogProb + logPriorCur;
    let logAlpha: f64 = propPost - curPost;
    let u: f64 = rngUniformKernel(bc.rng);
    if (u < 1.0e-16) u = 1.0e-16;
    if (logAlpha >= 0.0 || logF64(u) < logAlpha) {
      for (let i: i32 = 0; i < pd; i += 1) bc.curTheta[i] = bc.propTheta[i];
      bc.curLogProb = propLogLik;
      bc.numAccepted += 1;
      accepted = true;
    }
  }
  if (recordSample && bc.numCollected < bc.maxSamples) {
    let off: i32 = bc.numCollected * pd;
    for (let i: i32 = 0; i < pd; i += 1) bc.samples[off + i] = bc.curTheta[i];
    bc.numCollected += 1;
  }
  return accepted;
}

@no_gc
export fn bayesSummarizeKernel(bc: ptr<BayesianCalibrator>): void {
  let n: i32 = bc.numCollected;
  let pd: i32 = bc.paramDim;
  if (n <= 0) return;
  let invN: f64 = 1.0 / (n as f64);
  for (let p: i32 = 0; p < pd; p += 1) {
    let s: f64 = 0.0;
    for (let k: i32 = 0; k < n; k += 1) s += bc.samples[k * pd + p];
    let mu: f64 = s * invN;
    bc.mean[p] = mu;
    let v: f64 = 0.0;
    for (let k: i32 = 0; k < n; k += 1) {
      let d: f64 = bc.samples[k * pd + p] - mu;
      v += d * d;
    }
    let sd: f64 = sqrtF64(v / ((n > 1 ? n - 1 : 1) as f64));
    bc.stdDev[p] = sd;
    bc.ci95Lo[p] = mu - 1.96 * sd;
    bc.ci95Hi[p] = mu + 1.96 * sd;
  }
}

// ============================================================================
// 7. Virtual Sensor Fusion (POD Modal Observer & Inverse-Variance Kalman Fusion)
// ============================================================================

export struct SensorFrameStats {
  peakValue: f64;
  peakNodeIndex: i32;
  minValue: f64;
  meanValue: f64;
  alarm: SensorAlarmLevel;
}

export struct VirtualSensorFusion {
  totalNodes: i32;
  numModes: i32;
  numSensors: i32;
  gamma: f64;
  warnThresh: f64;
  critThresh: f64;
  meanField: ptr<f64>;       // N
  basisModes: ptr<f64>;      // k * N (mode m at m * N)
  sensorNodes: ptr<i32>;     // S
  meanSensor: ptr<f64>;      // S
  estimatorMat: ptr<f64>;    // k * S = inv(M^T M + gamma I) M^T
  yDiff: ptr<f64>;           // S
  latentBuf: ptr<f64>;       // k
  fieldBuf: ptr<f64>;        // N

  fn create(
    pool: ptr<ScratchPool>,
    totalNodes: i32,
    numModes: i32,
    numSensors: i32,
    meanField: ptr<f64>,
    basisModes: ptr<f64>,
    sensorNodes: ptr<i32>,
    gamma: f64,
    warnThresh: f64,
    critThresh: f64
  ): ptr<VirtualSensorFusion> {
    let n: i32 = totalNodes > 0 ? totalNodes : 1;
    let k: i32 = numModes > 0 ? numModes : 1;
    let s: i32 = numSensors > 0 ? numSensors : 1;
    let vsf: ptr<VirtualSensorFusion> = pool.allocBytes(sizeof(VirtualSensorFusion) as i32) as ptr<VirtualSensorFusion>;
    vsf.totalNodes = n;
    vsf.numModes = k;
    vsf.numSensors = s;
    vsf.gamma = gamma > 0.0 ? gamma : 1.0e-6;
    vsf.warnThresh = warnThresh;
    vsf.critThresh = critThresh;
    vsf.meanField = pool.allocF64(n);
    vsf.basisModes = pool.allocF64(k * n);
    vsf.sensorNodes = pool.allocI32(s);
    vsf.meanSensor = pool.allocF64(s);
    vsf.estimatorMat = pool.allocF64(k * s);
    vsf.yDiff = pool.allocF64(s);
    vsf.latentBuf = pool.allocF64(k);
    vsf.fieldBuf = pool.allocF64(n);

    for (let i: i32 = 0; i < n; i += 1) vsf.meanField[i] = meanField[i];
    for (let i: i32 = 0; i < k * n; i += 1) vsf.basisModes[i] = basisModes[i];
    for (let i: i32 = 0; i < s; i += 1) vsf.sensorNodes[i] = sensorNodes[i];

    with (pool.scope()) {
      let mSensor: ptr<f64> = pool.allocF64(s * k);
      let gMat: ptr<f64> = pool.allocF64(k * k);
      let piv: ptr<i32> = pool.allocI32(k);
      let rhsCol: ptr<f64> = pool.allocF64(k);
      let solCol: ptr<f64> = pool.allocF64(k);
      vsfPrecomputeKernel(vsf, mSensor, gMat, piv, rhsCol, solCol);
    }
    return vsf;
  }

  fn observe(self: ptr<VirtualSensorFusion>, sparseReadings: ptr<f64>): SensorFrameStats {
    return vsfObserveKernel(self, sparseReadings);
  }
}

@no_gc
function vsfPrecomputeKernel(
  vsf: ptr<VirtualSensorFusion>,
  mSensor: ptr<f64>,
  gMat: ptr<f64>,
  piv: ptr<i32>,
  rhsCol: ptr<f64>,
  solCol: ptr<f64>
): void {
  let n: i32 = vsf.totalNodes;
  let k: i32 = vsf.numModes;
  let s: i32 = vsf.numSensors;

  for (let si: i32 = 0; si < s; si += 1) {
    let idx: i32 = vsf.sensorNodes[si];
    vsf.meanSensor[si] = vsf.meanField[idx];
    for (let m: i32 = 0; m < k; m += 1) {
      mSensor[si * k + m] = vsf.basisModes[m * n + idx];
    }
  }
  for (let r: i32 = 0; r < k; r += 1) {
    for (let c: i32 = 0; c < k; c += 1) {
      let sum: f64 = 0.0;
      for (let si: i32 = 0; si < s; si += 1) sum += mSensor[si * k + r] * mSensor[si * k + c];
      gMat[r * k + c] = sum + (r == c ? vsf.gamma : 0.0);
    }
  }
  if (!luFactorF64(k, gMat, piv)) return;
  for (let si: i32 = 0; si < s; si += 1) {
    for (let m: i32 = 0; m < k; m += 1) rhsCol[m] = mSensor[si * k + m];
    luSolveF64(k, gMat, piv, rhsCol, solCol);
    for (let m: i32 = 0; m < k; m += 1) vsf.estimatorMat[m * s + si] = solCol[m];
  }
}

@no_gc
export fn vsfObserveKernel(vsf: ptr<VirtualSensorFusion>, sparseReadings: ptr<f64>): SensorFrameStats {
  let n: i32 = vsf.totalNodes;
  let k: i32 = vsf.numModes;
  let s: i32 = vsf.numSensors;
  for (let si: i32 = 0; si < s; si += 1) vsf.yDiff[si] = sparseReadings[si] - vsf.meanSensor[si];
  for (let r: i32 = 0; r < k; r += 1) {
    let sum: f64 = 0.0;
    for (let si: i32 = 0; si < s; si += 1) sum += vsf.estimatorMat[r * s + si] * vsf.yDiff[si];
    vsf.latentBuf[r] = sum;
  }

  let peakVal: f64 = -INF_POS;
  let peakIdx: i32 = 0;
  let minVal: f64 = INF_POS;
  let sumField: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let v: f64 = vsf.meanField[i];
    for (let m: i32 = 0; m < k; m += 1) v += vsf.latentBuf[m] * vsf.basisModes[m * n + i];
    vsf.fieldBuf[i] = v;
    if (v > peakVal) { peakVal = v; peakIdx = i; }
    if (v < minVal) minVal = v;
    sumField += v;
  }
  let meanVal: f64 = sumField / (n as f64);
  let alm: SensorAlarmLevel = SensorAlarmLevel.Normal;
  if (peakVal >= vsf.critThresh) alm = SensorAlarmLevel.Critical;
  else if (peakVal >= vsf.warnThresh) alm = SensorAlarmLevel.Warning;

  return SensorFrameStats {
    peakValue: peakVal,
    peakNodeIndex: peakIdx,
    minValue: minVal,
    meanValue: meanVal,
    alarm: alm,
  };
}

@no_gc
export fn kalmanWeightedFuse(nSensors: i32, values: ptr<f64>, variances: ptr<f64>, outMean: ptr<f64>, outVar: ptr<f64>): void {
  let sumW: f64 = 0.0;
  let sumWV: f64 = 0.0;
  for (let i: i32 = 0; i < nSensors; i += 1) {
    let v: f64 = variances[i] > 1.0e-15 ? variances[i] : 1.0e-15;
    let w: f64 = 1.0 / v;
    sumW += w;
    sumWV += w * values[i];
  }
  outMean[0] = sumW > 0.0 ? (sumWV / sumW) : 0.0;
  outVar[0] = sumW > 0.0 ? (1.0 / sumW) : 1.0;
}

// ============================================================================
// 8. Explicit RBF/Affine & Piecewise-Affine MPC Lookup Table (ExplicitMpcTable)
// ============================================================================

export struct ExplicitMpcTable {
  nStates: i32;
  nControls: i32;
  numCenters: i32;
  gamma: f64;
  fitRmse: f64;
  uMin: ptr<f64>;     // nControls
  uMax: ptr<f64>;     // nControls
  centers: ptr<f64>;  // numCenters * nStates
  weights: ptr<f64>;  // nControls * (1 + nStates + numCenters)
  phiBuf: ptr<f64>;   // 1 + nStates + numCenters
  // Optional Piecewise-Affine (PWA) polytope regions: H_r x <= h_r => u = F_r x + g_r
  maxPwaRegions: i32;
  numPwaRegions: i32;
  maxPwaIneqs: i32;
  pwaIneqCount: ptr<i32>; // maxPwaRegions
  pwaH: ptr<f64>;         // maxPwaRegions * maxPwaIneqs * nStates
  pwaK: ptr<f64>;         // maxPwaRegions * maxPwaIneqs (RHS)
  pwaGainF: ptr<f64>;     // maxPwaRegions * nControls * nStates
  pwaBiasG: ptr<f64>;     // maxPwaRegions * nControls

  fn create(
    pool: ptr<ScratchPool>,
    nStates: i32,
    nControls: i32,
    numCenters: i32,
    uMin: ptr<f64>,
    uMax: ptr<f64>,
    maxPwaRegions: i32,
    maxPwaIneqs: i32
  ): ptr<ExplicitMpcTable> {
    let nx: i32 = nStates > 0 ? nStates : 1;
    let nu: i32 = nControls > 0 ? nControls : 1;
    let nc: i32 = numCenters > 0 ? numCenters : 4;
    let mpr: i32 = maxPwaRegions > 0 ? maxPwaRegions : 8;
    let mpi: i32 = maxPwaIneqs > 0 ? maxPwaIneqs : 8;
    let m: ptr<ExplicitMpcTable> = pool.allocBytes(sizeof(ExplicitMpcTable) as i32) as ptr<ExplicitMpcTable>;
    m.nStates = nx;
    m.nControls = nu;
    m.numCenters = nc;
    m.gamma = 1.0;
    m.fitRmse = 0.0;
    m.uMin = pool.allocF64(nu);
    m.uMax = pool.allocF64(nu);
    m.centers = pool.allocF64(nc * nx);
    m.weights = pool.allocF64(nu * (1 + nx + nc));
    m.phiBuf = pool.allocF64(1 + nx + nc);
    for (let k: i32 = 0; k < nu; k += 1) {
      m.uMin[k] = uMin[k];
      m.uMax[k] = uMax[k];
    }
    m.maxPwaRegions = mpr;
    m.numPwaRegions = 0;
    m.maxPwaIneqs = mpi;
    m.pwaIneqCount = pool.allocI32(mpr);
    m.pwaH = pool.allocF64(mpr * mpi * nx);
    m.pwaK = pool.allocF64(mpr * mpi);
    m.pwaGainF = pool.allocF64(mpr * nu * nx);
    m.pwaBiasG = pool.allocF64(mpr * nu);
    return m;
  }

  fn fit(
    self: ptr<ExplicitMpcTable>,
    pool: ptr<ScratchPool>,
    nSamples: i32,
    xSamples: ptr<f64>,
    uSamples: ptr<f64>,
    xMin: ptr<f64>,
    xMax: ptr<f64>,
    ridgeLambda: f64
  ): f64 {
    let nx: i32 = self.nStates;
    let nu: i32 = self.nControls;
    let nc: i32 = self.numCenters;
    let nFeat: i32 = 1 + nx + nc;
    let rmse: f64 = 0.0;
    with (pool.scope()) {
      let phiAll: ptr<f64> = pool.allocF64(nSamples * nFeat);
      let gMat: ptr<f64> = pool.allocF64(nFeat * nFeat);
      let rhs: ptr<f64> = pool.allocF64(nFeat);
      let sol: ptr<f64> = pool.allocF64(nFeat);
      let piv: ptr<i32> = pool.allocI32(nFeat);
      rmse = explicitMpcFitKernel(self, nSamples, xSamples, uSamples, xMin, xMax, ridgeLambda, phiAll, gMat, rhs, sol, piv);
    }
    self.fitRmse = rmse;
    return rmse;
  }

  fn evaluate(self: ptr<ExplicitMpcTable>, x: ptr<f64>, outU: ptr<f64>): void {
    explicitMpcEvalKernel(self, x, outU);
  }

  fn addPwaRegion(
    self: ptr<ExplicitMpcTable>,
    nIneqs: i32,
    hMat: ptr<f64>,
    kVec: ptr<f64>,
    gainF: ptr<f64>,
    biasG: ptr<f64>
  ): i32 {
    if (self.numPwaRegions >= self.maxPwaRegions || nIneqs > self.maxPwaIneqs) return -1;
    let rid: i32 = self.numPwaRegions;
    let nx: i32 = self.nStates;
    let nu: i32 = self.nControls;
    self.pwaIneqCount[rid] = nIneqs;
    let hOff: i32 = rid * self.maxPwaIneqs * nx;
    let kOff: i32 = rid * self.maxPwaIneqs;
    for (let i: i32 = 0; i < nIneqs; i += 1) {
      self.pwaK[kOff + i] = kVec[i];
      for (let j: i32 = 0; j < nx; j += 1) self.pwaH[hOff + i * nx + j] = hMat[i * nx + j];
    }
    let fOff: i32 = rid * nu * nx;
    let gOff: i32 = rid * nu;
    for (let r: i32 = 0; r < nu; r += 1) {
      self.pwaBiasG[gOff + r] = biasG[r];
      for (let c: i32 = 0; c < nx; c += 1) self.pwaGainF[fOff + r * nx + c] = gainF[r * nx + c];
    }
    self.numPwaRegions = rid + 1;
    return rid;
  }

  fn evaluatePwa(self: ptr<ExplicitMpcTable>, x: ptr<f64>, outU: ptr<f64>): bool {
    return explicitMpcEvalPwaKernel(self, x, outU);
  }
}

@no_gc
function explicitMpcFitKernel(
  m: ptr<ExplicitMpcTable>,
  nSamples: i32,
  xSamples: ptr<f64>,
  uSamples: ptr<f64>,
  xMin: ptr<f64>,
  xMax: ptr<f64>,
  ridge: f64,
  phiAll: ptr<f64>,
  gMat: ptr<f64>,
  rhs: ptr<f64>,
  sol: ptr<f64>,
  piv: ptr<i32>
): f64 {
  let nx: i32 = m.nStates;
  let nu: i32 = m.nControls;
  let nc: i32 = m.numCenters;
  let nFeat: i32 = 1 + nx + nc;

  for (let c: i32 = 0; c < nc; c += 1) {
    let idx: i32 = (c * nSamples) / nc;
    for (let i: i32 = 0; i < nx; i += 1) m.centers[c * nx + i] = xSamples[idx * nx + i];
  }
  let diagSq: f64 = 0.0;
  for (let i: i32 = 0; i < nx; i += 1) {
    let sp: f64 = xMax[i] - xMin[i];
    diagSq += sp * sp;
  }
  let sig: f64 = fmax(1.0e-3, 0.35 * sqrtF64(diagSq));
  m.gamma = 0.5 / (sig * sig);

  for (let s: i32 = 0; s < nSamples; s += 1) {
    let rOff: i32 = s * nFeat;
    phiAll[rOff] = 1.0;
    for (let i: i32 = 0; i < nx; i += 1) phiAll[rOff + 1 + i] = xSamples[s * nx + i];
    for (let c: i32 = 0; c < nc; c += 1) {
      let d2: f64 = 0.0;
      for (let i: i32 = 0; i < nx; i += 1) {
        let df: f64 = xSamples[s * nx + i] - m.centers[c * nx + i];
        d2 += df * df;
      }
      phiAll[rOff + 1 + nx + c] = expF64(-m.gamma * d2);
    }
  }

  for (let i: i32 = 0; i < nFeat * nFeat; i += 1) gMat[i] = 0.0;
  for (let i: i32 = 0; i < nFeat; i += 1) gMat[i * nFeat + i] = ridge;
  for (let s: i32 = 0; s < nSamples; s += 1) {
    let rOff: i32 = s * nFeat;
    for (let i: i32 = 0; i < nFeat; i += 1) {
      let pi: f64 = phiAll[rOff + i];
      for (let j: i32 = 0; j < nFeat; j += 1) gMat[i * nFeat + j] += pi * phiAll[rOff + j];
    }
  }
  if (!luFactorF64(nFeat, gMat, piv)) return INF_POS;

  for (let k: i32 = 0; k < nu; k += 1) {
    for (let i: i32 = 0; i < nFeat; i += 1) {
      let sum: f64 = 0.0;
      for (let s: i32 = 0; s < nSamples; s += 1) sum += phiAll[s * nFeat + i] * uSamples[s * nu + k];
      rhs[i] = sum;
    }
    luSolveF64(nFeat, gMat, piv, rhs, sol);
    for (let i: i32 = 0; i < nFeat; i += 1) m.weights[k * nFeat + i] = sol[i];
  }

  let sqErr: f64 = 0.0;
  for (let s: i32 = 0; s < nSamples; s += 1) {
    let xPtr: ptr<f64> = ((xSamples as usize) + (((s * nx) as usize) * 8)) as ptr<f64>;
    explicitMpcEvalKernel(m, xPtr, sol); // reuse sol (size >= nu when nFeat >= nu)
    for (let k: i32 = 0; k < nu; k += 1) {
      let d: f64 = sol[k] - uSamples[s * nu + k];
      sqErr += d * d;
    }
  }
  return sqrtF64(sqErr / ((nSamples * nu > 0 ? nSamples * nu : 1) as f64));
}

@no_gc
export fn explicitMpcEvalKernel(m: ptr<ExplicitMpcTable>, x: ptr<f64>, outU: ptr<f64>): void {
  let nx: i32 = m.nStates;
  let nu: i32 = m.nControls;
  let nc: i32 = m.numCenters;
  let nFeat: i32 = 1 + nx + nc;
  m.phiBuf[0] = 1.0;
  for (let i: i32 = 0; i < nx; i += 1) m.phiBuf[1 + i] = x[i];
  for (let c: i32 = 0; c < nc; c += 1) {
    let d2: f64 = 0.0;
    for (let i: i32 = 0; i < nx; i += 1) {
      let df: f64 = x[i] - m.centers[c * nx + i];
      d2 += df * df;
    }
    m.phiBuf[1 + nx + c] = expF64(-m.gamma * d2);
  }
  for (let k: i32 = 0; k < nu; k += 1) {
    let acc: f64 = 0.0;
    for (let f: i32 = 0; f < nFeat; f += 1) acc += m.weights[k * nFeat + f] * m.phiBuf[f];
    if (acc < m.uMin[k]) acc = m.uMin[k];
    if (acc > m.uMax[k]) acc = m.uMax[k];
    outU[k] = acc;
  }
}

@no_gc
export fn explicitMpcEvalPwaKernel(m: ptr<ExplicitMpcTable>, x: ptr<f64>, outU: ptr<f64>): bool {
  let nx: i32 = m.nStates;
  let nu: i32 = m.nControls;
  for (let rid: i32 = 0; rid < m.numPwaRegions; rid += 1) {
    let nIneq: i32 = m.pwaIneqCount[rid];
    let hOff: i32 = rid * m.maxPwaIneqs * nx;
    let kOff: i32 = rid * m.maxPwaIneqs;
    let inside: bool = true;
    for (let i: i32 = 0; i < nIneq; i += 1) {
      let hx: f64 = 0.0;
      for (let j: i32 = 0; j < nx; j += 1) hx += m.pwaH[hOff + i * nx + j] * x[j];
      if (hx > m.pwaK[kOff + i] + 1.0e-9) { inside = false; break; }
    }
    if (inside) {
      let fOff: i32 = rid * nu * nx;
      let gOff: i32 = rid * nu;
      for (let r: i32 = 0; r < nu; r += 1) {
        let val: f64 = m.pwaBiasG[gOff + r];
        for (let c: i32 = 0; c < nx; c += 1) val += m.pwaGainF[fOff + r * nx + c] * x[c];
        if (val < m.uMin[r]) val = m.uMin[r];
        if (val > m.uMax[r]) val = m.uMax[r];
        outU[r] = val;
      }
      return true;
    }
  }
  return false;
}
