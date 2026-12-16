// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Uncertainty Quantification, Digital Twin, System ID, Reduced-Order Modeling, & Bifurcation Analysis:
// - PCE (Hermite/Legendre orthonormal polynomials, OLS/Ridge regression, Sudret Sobol)
// - Sobol' sensitivity indices (Jansen 1999)
// - HMC leapfrog/MH & Bootstrap Particle Filter (SMC) with systematic resampling
// - FORM (iHLRF) & SORM (Breitung curvature correction)
// - DoE (LHS, Sobol sequence, Full Factorial, Central Composite)
// - Unscented Kalman Filter (UKF) & Moving Horizon Estimation (MHE)
// - CUSUM & Page-Hinkley Drift Detector + RUL Prognostics (Arrhenius, Miner, Linear Wear)
// - Subspace ID (DMD & N4SID via Jacobi SVD) & Vector Fitting
// - IRKA Model Order Reduction & Pseudo-Arclength Continuation (PALC)

import { ScratchPool } from "../alloc/scratch-pool";
import { choleskyFactorF64, choleskySolveF64, gemmF64, luFactorF64, luSolveF64, qrFactorF64 } from "../linalg/linalg";
import {
  cosF64,
  erfF64,
  expF64,
  fabs,
  fmax,
  fmin,
  isFiniteF64,
  log10F64,
  logF64,
  MATH_HALF_PI,
  MATH_PI,
  MATH_SQRT2,
  powF64,
  sinF64,
  sqrtF64,
} from "../math/elementary";
import { jacobiEigenSymmetricF64, OptimRng, rngBoundedKernel, rngInitKernel, rngNormalKernel, rngUniformKernel } from "./global-optim";

export newtype SampleIndex = i32;
export newtype ChannelId = i32;

export enum PceBasis {
  Hermite = 0,
  Legendre = 1
}

export enum DoeStrategy {
  FullFactorial = 0,
  LatinHypercube = 1,
  Sobol = 2,
  CentralComposite = 3
}

export enum DriftSeverity {
  None = 0,
  Low = 1,
  Medium = 2,
  High = 3,
  Critical = 4
}

export enum DamageLaw {
  Arrhenius = 0,
  FatigueMiner = 1,
  LinearWear = 2
}

// ============================================================================
// 1. Standard Normal CDF & Quantile + Polynomial Chaos Expansion (PCE)
// ============================================================================

@no_gc
export fn normalCdfF64(x: f64): f64 {
  return 0.5 * (1.0 + erfF64(x / MATH_SQRT2));
}

// Acklam's rational approximation for inverse standard normal CDF
@no_gc
export fn normalQuantileF64(p: f64): f64 {
  let q: f64 = p;
  if (q <= 1.0e-15) q = 1.0e-15;
  if (q >= 1.0 - 1.0e-15) q = 1.0 - 1.0e-15;
  let a1: f64 = -3.969683028665376e1;
  let a2: f64 = 2.209460984245205e2;
  let a3: f64 = -2.759285104469687e2;
  let a4: f64 = 1.383577518672690e2;
  let a5: f64 = -3.066479806614716e1;
  let a6: f64 = 2.506628277459239e0;
  let b1: f64 = -5.447609879822406e1;
  let b2: f64 = 1.615858368580409e2;
  let b3: f64 = -1.556989798598866e2;
  let b4: f64 = 6.680131188771972e1;
  let b5: f64 = -1.328068155288572e1;
  let c1: f64 = -7.784894002430293e-3;
  let c2: f64 = -3.223964580411365e-1;
  let c3: f64 = -2.400758277161838e0;
  let c4: f64 = -2.549732539343734e0;
  let c5: f64 = 4.374664141464968e0;
  let c6: f64 = 2.938163982698783e0;
  let d1: f64 = 7.784695709041462e-3;
  let d2: f64 = 3.224671290700398e-1;
  let d3: f64 = 2.445134137142996e0;
  let d4: f64 = 3.754408661907416e0;

  let pLo: f64 = 0.02425;
  let pHi: f64 = 1.0 - pLo;
  if (q < pLo) {
    let r: f64 = sqrtF64(-2.0 * logF64(q));
    return (((((c1 * r + c2) * r + c3) * r + c4) * r + c5) * r + c6) / ((((d1 * r + d2) * r + d3) * r + d4) * r + 1.0);
  }
  if (q > pHi) {
    let r: f64 = sqrtF64(-2.0 * logF64(1.0 - q));
    return -(((((c1 * r + c2) * r + c3) * r + c4) * r + c5) * r + c6) / ((((d1 * r + d2) * r + d3) * r + d4) * r + 1.0);
  }
  let r: f64 = q - 0.5;
  let s: f64 = r * r;
  return ((((((a1 * s + a2) * s + a3) * s + a4) * s + a5) * s + a6) * r) /
    ((((((b1 * s + b2) * s + b3) * s + b4) * s + b5) * s) + 1.0);
}

@no_gc
export fn evalOrthonormalPoly1D(basis: PceBasis, maxDegree: i32, xi: f64, out: ptr<f64>): void {
  out[0] = 1.0;
  if (maxDegree <= 0) return;
  let isHermite: bool = false;
  match (basis) {
    Hermite => { isHermite = true; },
    _ => { isHermite = false; }
  }
  if (isHermite) {
    out[1] = xi;
    for (let k: i32 = 1; k < maxDegree; k += 1) {
      out[k + 1] = (xi * out[k] - sqrtF64(k as f64) * out[k - 1]) / sqrtF64((k + 1) as f64);
    }
  } else {
    out[1] = xi;
    for (let k: i32 = 1; k < maxDegree; k += 1) {
      let kf: f64 = k as f64;
      out[k + 1] = ((2.0 * kf + 1.0) * xi * out[k] - kf * out[k - 1]) / (kf + 1.0);
    }
    for (let k: i32 = 0; k <= maxDegree; k += 1) {
      out[k] *= sqrtF64((2 * k + 1) as f64);
    }
  }
}

export struct PceModel {
  dim: i32;
  maxDegree: i32;
  numBasis: i32;
  basisTypes: ptr<i32>;   // dim (0=Hermite, 1=Legendre)
  multiIdx: ptr<i32>;     // numBasis * dim
  coeffs: ptr<f64>;       // numBasis
  mean: f64;
  variance: f64;

  fn create(pool: ptr<ScratchPool>, dim: i32, maxDegree: i32): ptr<PceModel> {
    let d: i32 = dim > 0 ? dim : 1;
    let p: i32 = maxDegree >= 0 ? maxDegree : 2;
    // Exact combinatorial count C(d + p, p)
    let numB: i32 = 1;
    for (let k: i32 = 1; k <= p; k += 1) {
      numB = (numB * (d + k)) / k;
    }
    let m: ptr<PceModel> = pool.allocBytes(sizeof(PceModel) as i32) as ptr<PceModel>;
    m.dim = d;
    m.maxDegree = p;
    m.numBasis = numB;
    m.basisTypes = pool.allocI32(d);
    m.multiIdx = pool.allocI32(numB * d);
    m.coeffs = pool.allocF64(numB);
    m.mean = 0.0;
    m.variance = 0.0;
    for (let j: i32 = 0; j < d; j += 1) m.basisTypes[j] = 0;
    for (let k: i32 = 0; k < numB; k += 1) m.coeffs[k] = 0.0;
    pceFillMultiIndices(d, p, numB, m.multiIdx);
    return m;
  }

  fn fitRegression(
    self: ptr<PceModel>,
    pool: ptr<ScratchPool>,
    nSamples: i32,
    xiSamples: ptr<f64>,
    yVals: ptr<f64>,
    ridgeLambda: f64
  ): bool {
    let ok: bool = false;
    with (pool.scope()) {
      let nb: i32 = self.numBasis;
      let psi: ptr<f64> = pool.allocF64(nSamples * nb);
      let ata: ptr<f64> = pool.allocF64(nb * nb);
      let aty: ptr<f64> = pool.allocF64(nb);
      let poly1d: ptr<f64> = pool.allocF64(self.maxDegree + 1);
      ok = pceFitKernel(self, nSamples, xiSamples, yVals, ridgeLambda, psi, ata, aty, poly1d);
    }
    return ok;
  }

  fn predict(self: ptr<PceModel>, pool: ptr<ScratchPool>, xi: ptr<f64>): f64 {
    let pred: f64 = 0.0;
    with (pool.scope()) {
      let poly1d: ptr<f64> = pool.allocF64((self.maxDegree + 1) * self.dim);
      pred = pcePredictKernel(self, xi, poly1d);
    }
    return pred;
  }

  fn sobolIndices(self: ptr<PceModel>, outFirst: ptr<f64>, outTotal: ptr<f64>): void {
    pceSobolKernel(self, outFirst, outTotal);
  }
}

@no_gc
fn pceEnumDfs(
  dim: i32,
  maxDeg: i32,
  pos: i32,
  remDeg: i32,
  cur: ptr<i32>,
  outIdx: ptr<i32>,
  countPtr: ptr<i32>,
  cap: i32
): void {
  if (countPtr[0] >= cap) return;
  if (pos == dim) {
    let row: i32 = countPtr[0];
    for (let j: i32 = 0; j < dim; j += 1) outIdx[row * dim + j] = cur[j];
    countPtr[0] = row + 1;
    return;
  }
  for (let v: i32 = 0; v <= remDeg; v += 1) {
    cur[pos] = v;
    pceEnumDfs(dim, maxDeg, pos + 1, remDeg - v, cur, outIdx, countPtr, cap);
  }
}

fn pceFillMultiIndices(dim: i32, maxDeg: i32, cap: i32, outIdx: ptr<i32>): void {
  let cur: ptr<i32> = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] as ptr<i32>;
  let cnt: ptr<i32> = [0] as ptr<i32>;
  let dUse: i32 = dim <= 16 ? dim : 16;
  for (let deg: i32 = 0; deg <= maxDeg; deg += 1) {
    // Enumerate exact total degree `deg` by filtering pos==dUse && remDeg==0
    for (let j: i32 = 0; j < dUse; j += 1) cur[j] = 0;
    if (deg == 0) {
      for (let j: i32 = 0; j < dUse; j += 1) outIdx[j] = 0;
      cnt[0] = 1;
    } else {
      pceEnumExactDeg(dUse, 0, deg, cur, outIdx, cnt, cap);
    }
  }
}

@no_gc
fn pceEnumExactDeg(dim: i32, pos: i32, rem: i32, cur: ptr<i32>, outIdx: ptr<i32>, cnt: ptr<i32>, cap: i32): void {
  if (cnt[0] >= cap) return;
  if (pos == dim - 1) {
    cur[pos] = rem;
    let row: i32 = cnt[0];
    for (let j: i32 = 0; j < dim; j += 1) outIdx[row * dim + j] = cur[j];
    cnt[0] = row + 1;
    return;
  }
  for (let v: i32 = 0; v <= rem; v += 1) {
    cur[pos] = v;
    pceEnumExactDeg(dim, pos + 1, rem - v, cur, outIdx, cnt, cap);
  }
}

@no_gc
export fn pceFitKernel(
  m: ptr<PceModel>,
  nSamples: i32,
  xiSamples: ptr<f64>,
  yVals: ptr<f64>,
  ridgeLambda: f64,
  psi: ptr<f64>,
  ata: ptr<f64>,
  aty: ptr<f64>,
  poly1d: ptr<f64>
): bool {
  let d: i32 = m.dim;
  let nb: i32 = m.numBasis;
  let pMax: i32 = m.maxDegree;

  for (let i: i32 = 0; i < nSamples; i += 1) {
    for (let k: i32 = 0; k < nb; k += 1) psi[i * nb + k] = 1.0;
    for (let j: i32 = 0; j < d; j += 1) {
      let basis: PceBasis = m.basisTypes[j] == 0 ? PceBasis.Hermite : PceBasis.Legendre;
      evalOrthonormalPoly1D(basis, pMax, xiSamples[i * d + j], poly1d);
      for (let k: i32 = 0; k < nb; k += 1) {
        let deg: i32 = m.multiIdx[k * d + j];
        psi[i * nb + k] *= poly1d[deg];
      }
    }
  }

  for (let r: i32 = 0; r < nb; r += 1) {
    let sy: f64 = 0.0;
    for (let i: i32 = 0; i < nSamples; i += 1) sy += psi[i * nb + r] * yVals[i];
    aty[r] = sy;
    for (let c: i32 = 0; c <= r; c += 1) {
      let s: f64 = 0.0;
      for (let i: i32 = 0; i < nSamples; i += 1) s += psi[i * nb + r] * psi[i * nb + c];
      if (r == c) s += ridgeLambda;
      ata[r * nb + c] = s;
      ata[c * nb + r] = s;
    }
  }
  if (!choleskyFactorF64(nb, ata)) return false;
  choleskySolveF64(nb, ata, aty, m.coeffs);

  m.mean = m.coeffs[0];
  let vSum: f64 = 0.0;
  for (let k: i32 = 1; k < nb; k += 1) vSum += m.coeffs[k] * m.coeffs[k];
  m.variance = vSum;
  return true;
}

@no_gc
export fn pcePredictKernel(m: ptr<PceModel>, xi: ptr<f64>, poly1dAll: ptr<f64>): f64 {
  let d: i32 = m.dim;
  let stride: i32 = m.maxDegree + 1;
  for (let j: i32 = 0; j < d; j += 1) {
    let basis: PceBasis = m.basisTypes[j] == 0 ? PceBasis.Hermite : PceBasis.Legendre;
    let dst: ptr<f64> = ((poly1dAll as usize) + (((j * stride) as usize) * 8)) as ptr<f64>;
    evalOrthonormalPoly1D(basis, m.maxDegree, xi[j], dst);
  }
  let acc: f64 = 0.0;
  for (let k: i32 = 0; k < m.numBasis; k += 1) {
    let prod: f64 = 1.0;
    for (let j: i32 = 0; j < d; j += 1) {
      let deg: i32 = m.multiIdx[k * d + j];
      prod *= poly1dAll[j * stride + deg];
    }
    acc += m.coeffs[k] * prod;
  }
  return acc;
}

@no_gc
export fn pceSobolKernel(m: ptr<PceModel>, outFirst: ptr<f64>, outTotal: ptr<f64>): void {
  let d: i32 = m.dim;
  for (let j: i32 = 0; j < d; j += 1) {
    outFirst[j] = 0.0;
    outTotal[j] = 0.0;
  }
  if (m.variance <= 1.0e-30) return;
  for (let k: i32 = 1; k < m.numBasis; k += 1) {
    let c2: f64 = m.coeffs[k] * m.coeffs[k];
    let activeCount: i32 = 0;
    let onlyIdx: i32 = -1;
    for (let j: i32 = 0; j < d; j += 1) {
      if (m.multiIdx[k * d + j] > 0) {
        activeCount += 1;
        onlyIdx = j;
        outTotal[j] += c2;
      }
    }
    if (activeCount == 1 && onlyIdx >= 0) outFirst[onlyIdx] += c2;
  }
  for (let j: i32 = 0; j < d; j += 1) {
    outFirst[j] /= m.variance;
    outTotal[j] /= m.variance;
  }
}

// ============================================================================
// 2. Sobol' Sensitivity Indices (Saltelli/Jansen 1999 Estimator)
// ============================================================================

@no_gc
export fn sobolJansenIndices(
  nSamples: i32,
  d: i32,
  fA: ptr<f64>,
  fB: ptr<f64>,
  fABFlat: ptr<f64>, // d * nSamples
  outMean: ptr<f64>,
  outVar: ptr<f64>,
  outS1: ptr<f64>,
  outST: ptr<f64>
): void {
  if (nSamples <= 1 || d <= 0) return;
  let sum: f64 = 0.0;
  for (let k: i32 = 0; k < nSamples; k += 1) sum += fA[k] + fB[k];
  let mean: f64 = sum / (2.0 * (nSamples as f64));
  let varSum: f64 = 0.0;
  for (let k: i32 = 0; k < nSamples; k += 1) {
    let da: f64 = fA[k] - mean;
    let db: f64 = fB[k] - mean;
    varSum += da * da + db * db;
  }
  let variance: f64 = varSum / ((2 * nSamples - 1) as f64);
  outMean[0] = mean;
  outVar[0] = variance;
  if (variance <= 1.0e-30) {
    for (let i: i32 = 0; i < d; i += 1) { outS1[i] = 0.0; outST[i] = 0.0; }
    return;
  }
  let denom: f64 = 2.0 * (nSamples as f64) * variance;
  for (let i: i32 = 0; i < d; i += 1) {
    let off: i32 = i * nSamples;
    let sumS1: f64 = 0.0;
    let sumST: f64 = 0.0;
    for (let k: i32 = 0; k < nSamples; k += 1) {
      let yabi: f64 = fABFlat[off + k];
      let dB: f64 = fB[k] - yabi;
      let dA: f64 = fA[k] - yabi;
      sumS1 += dB * dB;
      sumST += dA * dA;
    }
    outS1[i] = 1.0 - sumS1 / denom;
    outST[i] = sumST / denom;
  }
}

// ============================================================================
// 3. HMC Leapfrog & Sequential Monte Carlo (Bootstrap Particle Filter)
// ============================================================================

export struct HmcWorkspace {
  dim: i32;
  eps: f64;
  leapfrogSteps: i32;
  q: ptr<f64>;
  qProp: ptr<f64>;
  p0: ptr<f64>;
  pProp: ptr<f64>;
  rng: ptr<OptimRng>;

  fn create(pool: ptr<ScratchPool>, dim: i32, eps: f64, leapfrogSteps: i32, seedVal: i64): ptr<HmcWorkspace> {
    let h: ptr<HmcWorkspace> = pool.allocBytes(sizeof(HmcWorkspace) as i32) as ptr<HmcWorkspace>;
    h.dim = dim;
    h.eps = eps;
    h.leapfrogSteps = leapfrogSteps > 1 ? leapfrogSteps : 1;
    h.q = pool.allocF64(dim);
    h.qProp = pool.allocF64(dim);
    h.p0 = pool.allocF64(dim);
    h.pProp = pool.allocF64(dim);
    h.rng = pool.allocBytes(sizeof(OptimRng) as i32) as ptr<OptimRng>;
    rngInitKernel(h.rng, seedVal, 5 as i64);
    return h;
  }

  fn beginProposal(self: ptr<HmcWorkspace>, gradQ: ptr<f64>): void {
    hmcBeginProposalKernel(self, gradQ);
  }

  fn leapfrogStep(self: ptr<HmcWorkspace>, gradQProp: ptr<f64>, isLast: bool): void {
    hmcLeapfrogStepKernel(self, gradQProp, isLast);
  }

  fn metropolisAccept(self: ptr<HmcWorkspace>, curLogP: f64, propLogP: f64): bool {
    return hmcAcceptKernel(self, curLogP, propLogP);
  }
}

@no_gc
export fn hmcBeginProposalKernel(h: ptr<HmcWorkspace>, gradQ: ptr<f64>): void {
  for (let i: i32 = 0; i < h.dim; i += 1) {
    let p: f64 = rngNormalKernel(h.rng);
    h.p0[i] = p;
    h.pProp[i] = p + 0.5 * h.eps * gradQ[i];
    h.qProp[i] = h.q[i] + h.eps * h.pProp[i];
  }
}

@no_gc
export fn hmcLeapfrogStepKernel(h: ptr<HmcWorkspace>, gradQProp: ptr<f64>, isLast: bool): void {
  let sc: f64 = isLast ? 0.5 * h.eps : h.eps;
  for (let i: i32 = 0; i < h.dim; i += 1) {
    h.pProp[i] += sc * gradQProp[i];
    if (!isLast) h.qProp[i] += h.eps * h.pProp[i];
  }
}

@no_gc
export fn hmcAcceptKernel(h: ptr<HmcWorkspace>, curLogP: f64, propLogP: f64): bool {
  let curK: f64 = 0.0;
  let propK: f64 = 0.0;
  for (let i: i32 = 0; i < h.dim; i += 1) {
    curK += 0.5 * h.p0[i] * h.p0[i];
    propK += 0.5 * h.pProp[i] * h.pProp[i];
  }
  let logAlpha: f64 = propLogP - curLogP + curK - propK;
  let u: f64 = rngUniformKernel(h.rng);
  if (u < 1.0e-15) u = 1.0e-15;
  if (isFiniteF64(logAlpha) && logF64(u) < logAlpha) {
    for (let i: i32 = 0; i < h.dim; i += 1) h.q[i] = h.qProp[i];
    return true;
  }
  return false;
}

export struct ParticleFilter {
  numParticles: i32;
  stateDim: i32;
  particles: ptr<f64>; // N * stateDim
  scratchP: ptr<f64>;  // N * stateDim
  weights: ptr<f64>;   // N
  logWeights: ptr<f64>; // N
  ess: f64;
  rng: ptr<OptimRng>;

  fn create(pool: ptr<ScratchPool>, numParticles: i32, stateDim: i32, seedVal: i64): ptr<ParticleFilter> {
    let n: i32 = numParticles > 1 ? numParticles : 1;
    let pf: ptr<ParticleFilter> = pool.allocBytes(sizeof(ParticleFilter) as i32) as ptr<ParticleFilter>;
    pf.numParticles = n;
    pf.stateDim = stateDim;
    pf.particles = pool.allocF64(n * stateDim);
    pf.scratchP = pool.allocF64(n * stateDim);
    pf.weights = pool.allocF64(n);
    pf.logWeights = pool.allocF64(n);
    pf.ess = n as f64;
    pf.rng = pool.allocBytes(sizeof(OptimRng) as i32) as ptr<OptimRng>;
    rngInitKernel(pf.rng, seedVal, 6 as i64);
    let w0: f64 = 1.0 / (n as f64);
    for (let i: i32 = 0; i < n; i += 1) pf.weights[i] = w0;
    return pf;
  }

  fn updateAndResampleIfNeeded(self: ptr<ParticleFilter>, logLik: ptr<f64>, essThreshFrac: f64, outMean: ptr<f64>): bool {
    return pfUpdateKernel(self, logLik, essThreshFrac, outMean);
  }
}

@no_gc
export fn pfUpdateKernel(pf: ptr<ParticleFilter>, logLik: ptr<f64>, essThreshFrac: f64, outMean: ptr<f64>): bool {
  let n: i32 = pf.numParticles;
  let d: i32 = pf.stateDim;
  let maxLw: f64 = -1.0e300;
  for (let i: i32 = 0; i < n; i += 1) {
    let lw: f64 = logF64(pf.weights[i] > 1.0e-300 ? pf.weights[i] : 1.0e-300) + logLik[i];
    pf.logWeights[i] = lw;
    if (lw > maxLw) maxLw = lw;
  }
  let wSum: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let w: f64 = expF64(pf.logWeights[i] - maxLw);
    pf.weights[i] = w;
    wSum += w;
  }
  let wSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    pf.weights[i] /= wSum;
    wSq += pf.weights[i] * pf.weights[i];
  }
  pf.ess = 1.0 / (wSq > 1.0e-30 ? wSq : 1.0e-30);
  for (let j: i32 = 0; j < d; j += 1) outMean[j] = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let wi: f64 = pf.weights[i];
    for (let j: i32 = 0; j < d; j += 1) outMean[j] += wi * pf.particles[i * d + j];
  }
  if (pf.ess < essThreshFrac * (n as f64)) {
    // Systematic resampling
    let step: f64 = 1.0 / (n as f64);
    let u0: f64 = rngUniformKernel(pf.rng) * step;
    let cdf: f64 = pf.weights[0];
    let idx: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      let target: f64 = u0 + (i as f64) * step;
      while (target > cdf && idx < n - 1) {
        idx += 1;
        cdf += pf.weights[idx];
      }
      for (let j: i32 = 0; j < d; j += 1) pf.scratchP[i * d + j] = pf.particles[idx * d + j];
    }
    for (let k: i32 = 0; k < n * d; k += 1) pf.particles[k] = pf.scratchP[k];
    for (let i: i32 = 0; i < n; i += 1) pf.weights[i] = step;
    return true;
  }
  return false;
}

// ============================================================================
// 4. FORM (iHLRF) & SORM (Breitung Curvature Correction)
// ============================================================================

@no_gc
export fn formIhlrfStep(
  n: i32,
  u: ptr<f64>,
  gVal: f64,
  gradG: ptr<f64>,
  outAlpha: ptr<f64>,
  outDir: ptr<f64>
): f64 {
  let gNormSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) gNormSq += gradG[i] * gradG[i];
  let gNorm: f64 = sqrtF64(gNormSq);
  if (gNorm < 1.0e-18) return 0.0;
  let alphaDotU: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let ai: f64 = -gradG[i] / gNorm;
    outAlpha[i] = ai;
    alphaDotU += ai * u[i];
  }
  let betaNew: f64 = alphaDotU + gVal / gNorm;
  for (let i: i32 = 0; i < n; i += 1) {
    outDir[i] = betaNew * outAlpha[i] - u[i];
  }
  return betaNew;
}

@no_gc
export fn sormBreitungProb(beta: f64, nCurv: i32, kappas: ptr<f64>): f64 {
  let pForm: f64 = normalCdfF64(-beta);
  let denomProd: f64 = 1.0;
  for (let i: i32 = 0; i < nCurv; i += 1) {
    let term: f64 = 1.0 + beta * kappas[i];
    if (term <= 1.0e-6) term = 1.0e-6;
    denomProd *= sqrtF64(term);
  }
  return pForm / denomProd;
}

// ============================================================================
// 5. Design of Experiments (LHS, Sobol, Full Factorial, Central Composite)
// ============================================================================

@no_gc
export fn doeSampleCount(strategy: DoeStrategy, nInputs: i32, levels: i32, requestedSamples: i32): i32 {
  let res: i32 = requestedSamples;
  match (strategy) {
    FullFactorial => {
      let tot: i32 = 1;
      for (let i: i32 = 0; i < nInputs; i += 1) tot *= levels;
      res = tot;
    },
    CentralComposite => {
      let fact: i32 = 1;
      for (let i: i32 = 0; i < nInputs; i += 1) fact *= 2;
      res = fact + 2 * nInputs + 1;
    },
    _ => { res = requestedSamples; }
  }
  return res;
}

@no_gc
export fn doeGenerateLhs(
  nSamples: i32,
  nInputs: i32,
  lo: ptr<f64>,
  hi: ptr<f64>,
  permBuf: ptr<i32>, // nSamples
  rng: ptr<OptimRng>,
  outSamples: ptr<f64> // nSamples * nInputs
): void {
  for (let d: i32 = 0; d < nInputs; d += 1) {
    for (let i: i32 = 0; i < nSamples; i += 1) permBuf[i] = i;
    let i: i32 = nSamples - 1;
    while (i > 0) {
      let j: i32 = rngBoundedKernel(rng, i + 1);
      let tmp: i32 = permBuf[i];
      permBuf[i] = permBuf[j];
      permBuf[j] = tmp;
      i -= 1;
    }
    let span: f64 = hi[d] - lo[d];
    for (let s: i32 = 0; s < nSamples; s += 1) {
      let u: f64 = ((permBuf[s] as f64) + rngUniformKernel(rng)) / (nSamples as f64);
      outSamples[s * nInputs + d] = lo[d] + u * span;
    }
  }
}

// Halton/Van der Corput low-discrepancy quasi-random generator for DoE
@no_gc
export fn doeGenerateQuasiRandom(
  nSamples: i32,
  nInputs: i32,
  skip: i32,
  lo: ptr<f64>,
  hi: ptr<f64>,
  outSamples: ptr<f64>
): void {
  let primes: ptr<i32> = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37] as ptr<i32>;
  for (let s: i32 = 0; s < nSamples; s += 1) {
    let idxBase: i32 = s + skip + 1;
    for (let d: i32 = 0; d < nInputs; d += 1) {
      let b: i32 = primes[d % 12];
      let f: f64 = 1.0;
      let r: f64 = 0.0;
      let idx: i32 = idxBase;
      while (idx > 0) {
        f /= (b as f64);
        r += f * ((idx % b) as f64);
        idx /= b;
      }
      outSamples[s * nInputs + d] = lo[d] + r * (hi[d] - lo[d]);
    }
  }
}

// ============================================================================
// 6. Unscented Kalman Filter (UKF) & Moving Horizon Estimation (MHE)
// ============================================================================

export struct UkfFilter {
  lDim: i32;
  mDim: i32;
  lambda: f64;
  wm: ptr<f64>;     // 2L + 1
  wc: ptr<f64>;     // 2L + 1
  state: ptr<f64>;  // L
  cov: ptr<f64>;    // L * L
  qMat: ptr<f64>;   // L * L
  rMat: ptr<f64>;   // M * M
  sigmas: ptr<f64>; // (2L + 1) * L
  sqrtL: ptr<f64>;  // L * L

  fn create(pool: ptr<ScratchPool>, lDim: i32, mDim: i32, alpha: f64, beta: f64, kappa: f64): ptr<UkfFilter> {
    let u: ptr<UkfFilter> = pool.allocBytes(sizeof(UkfFilter) as i32) as ptr<UkfFilter>;
    u.lDim = lDim;
    u.mDim = mDim;
    let nSig: i32 = 2 * lDim + 1;
    let lf: f64 = lDim as f64;
    u.lambda = alpha * alpha * (lf + kappa) - lf;
    let denom: f64 = lf + u.lambda;
    u.wm = pool.allocF64(nSig);
    u.wc = pool.allocF64(nSig);
    u.wm[0] = u.lambda / denom;
    u.wc[0] = u.wm[0] + (1.0 - alpha * alpha + beta);
    let w: f64 = 0.5 / denom;
    for (let i: i32 = 1; i < nSig; i += 1) { u.wm[i] = w; u.wc[i] = w; }
    u.state = pool.allocF64(lDim);
    u.cov = pool.allocF64(lDim * lDim);
    u.qMat = pool.allocF64(lDim * lDim);
    u.rMat = pool.allocF64(mDim * mDim);
    u.sigmas = pool.allocF64(nSig * lDim);
    u.sqrtL = pool.allocF64(lDim * lDim);
    for (let i: i32 = 0; i < lDim; i += 1) u.state[i] = 0.0;
    for (let i: i32 = 0; i < lDim * lDim; i += 1) { u.cov[i] = 0.0; u.qMat[i] = 0.0; u.sqrtL[i] = 0.0; }
    for (let i: i32 = 0; i < mDim * mDim; i += 1) u.rMat[i] = 0.0;
    for (let i: i32 = 0; i < lDim; i += 1) {
      u.cov[i * lDim + i] = 1.0;
      u.qMat[i * lDim + i] = 1.0e-4;
    }
    for (let i: i32 = 0; i < mDim; i += 1) u.rMat[i * mDim + i] = 1.0e-2;
    return u;
  }

  fn generateSigmas(self: ptr<UkfFilter>): bool {
    return ukfGenSigmasKernel(self);
  }

  fn measurementUpdate(self: ptr<UkfFilter>, pool: ptr<ScratchPool>, xSig: ptr<f64>, ySig: ptr<f64>, yMeas: ptr<f64>): bool {
    let ok: bool = false;
    with (pool.scope()) {
      let l: i32 = self.lDim;
      let m: i32 = self.mDim;
      let yMean: ptr<f64> = pool.allocF64(m);
      let pYy: ptr<f64> = pool.allocF64(m * m);
      let pXy: ptr<f64> = pool.allocF64(l * m);
      let kGain: ptr<f64> = pool.allocF64(l * m);
      let piv: ptr<i32> = pool.allocI32(m);
      let rhs: ptr<f64> = pool.allocF64(m);
      let sol: ptr<f64> = pool.allocF64(m);
      let pyyCopy: ptr<f64> = pool.allocF64(m * m);
      ok = ukfMeasUpdateKernel(self, xSig, ySig, yMeas, yMean, pYy, pXy, kGain, piv, rhs, sol, pyyCopy);
    }
    return ok;
  }
}

@no_gc
export fn ukfGenSigmasKernel(u: ptr<UkfFilter>): bool {
  let l: i32 = u.lDim;
  for (let i: i32 = 0; i < l * l; i += 1) u.sqrtL[i] = u.cov[i];
  if (!choleskyFactorF64(l, u.sqrtL)) return false;
  let scale: f64 = sqrtF64((l as f64) + u.lambda);
  for (let j: i32 = 0; j < l; j += 1) u.sigmas[j] = u.state[j];
  for (let c: i32 = 0; c < l; c += 1) {
    let pOff: i32 = (1 + c) * l;
    let mOff: i32 = (1 + l + c) * l;
    for (let r: i32 = 0; r < l; r += 1) {
      let d: f64 = scale * u.sqrtL[r * l + c];
      u.sigmas[pOff + r] = u.state[r] + d;
      u.sigmas[mOff + r] = u.state[r] - d;
    }
  }
  return true;
}

@no_gc
export fn ukfMeasUpdateKernel(
  u: ptr<UkfFilter>,
  xSig: ptr<f64>,
  ySig: ptr<f64>,
  yMeas: ptr<f64>,
  yMean: ptr<f64>,
  pYy: ptr<f64>,
  pXy: ptr<f64>,
  kGain: ptr<f64>,
  piv: ptr<i32>,
  rhs: ptr<f64>,
  sol: ptr<f64>,
  pyyCopy: ptr<f64>
): bool {
  let l: i32 = u.lDim;
  let m: i32 = u.mDim;
  let nSig: i32 = 2 * l + 1;
  for (let i: i32 = 0; i < l; i += 1) u.state[i] = 0.0;
  for (let j: i32 = 0; j < m; j += 1) yMean[j] = 0.0;
  for (let k: i32 = 0; k < nSig; k += 1) {
    let w: f64 = u.wm[k];
    for (let i: i32 = 0; i < l; i += 1) u.state[i] += w * xSig[k * l + i];
    for (let j: i32 = 0; j < m; j += 1) yMean[j] += w * ySig[k * m + j];
  }
  for (let i: i32 = 0; i < l * l; i += 1) u.cov[i] = u.qMat[i];
  for (let i: i32 = 0; i < m * m; i += 1) pYy[i] = u.rMat[i];
  for (let i: i32 = 0; i < l * m; i += 1) pXy[i] = 0.0;

  for (let k: i32 = 0; k < nSig; k += 1) {
    let w: f64 = u.wc[k];
    for (let i: i32 = 0; i < l; i += 1) {
      let dxi: f64 = xSig[k * l + i] - u.state[i];
      for (let i2: i32 = 0; i2 < l; i2 += 1) u.cov[i * l + i2] += w * dxi * (xSig[k * l + i2] - u.state[i2]);
      for (let j: i32 = 0; j < m; j += 1) pXy[i * m + j] += w * dxi * (ySig[k * m + j] - yMean[j]);
    }
    for (let j: i32 = 0; j < m; j += 1) {
      let dyj: f64 = ySig[k * m + j] - yMean[j];
      for (let j2: i32 = 0; j2 < m; j2 += 1) pYy[j * m + j2] += w * dyj * (ySig[k * m + j2] - yMean[j2]);
    }
  }
  for (let i: i32 = 0; i < m * m; i += 1) pyyCopy[i] = pYy[i];
  if (!luFactorF64(m, pyyCopy, piv)) return false;
  for (let i: i32 = 0; i < l; i += 1) {
    for (let j: i32 = 0; j < m; j += 1) rhs[j] = pXy[i * m + j];
    luSolveF64(m, pyyCopy, piv, rhs, sol);
    for (let j: i32 = 0; j < m; j += 1) kGain[i * m + j] = sol[j];
  }
  for (let i: i32 = 0; i < l; i += 1) {
    let corr: f64 = 0.0;
    for (let j: i32 = 0; j < m; j += 1) corr += kGain[i * m + j] * (yMeas[j] - yMean[j]);
    u.state[i] += corr;
  }
  for (let i: i32 = 0; i < l; i += 1) {
    for (let i2: i32 = 0; i2 < l; i2 += 1) {
      let sub: f64 = 0.0;
      for (let j: i32 = 0; j < m; j += 1) {
        for (let j2: i32 = 0; j2 < m; j2 += 1) sub += kGain[i * m + j] * pYy[j * m + j2] * kGain[i2 * m + j2];
      }
      u.cov[i * l + i2] -= sub;
    }
  }
  return true;
}

@no_gc
export fn mheWindowLoss(
  nTimes: i32,
  nCh: i32,
  nParams: i32,
  predTraj: ptr<f64>,
  measTraj: ptr<f64>,
  theta: ptr<f64>,
  priors: ptr<f64>,
  regWeights: ptr<f64>,
  regLambda: f64
): f64 {
  let loss: f64 = 0.0;
  let totalMeas: i32 = nTimes * nCh;
  for (let i: i32 = 0; i < totalMeas; i += 1) {
    let d: f64 = predTraj[i] - measTraj[i];
    loss += d * d;
  }
  if (totalMeas > 0) loss /= (totalMeas as f64);
  for (let p: i32 = 0; p < nParams; p += 1) {
    let dp: f64 = theta[p] - priors[p];
    loss += regLambda * regWeights[p] * dp * dp;
  }
  return loss;
}

// ============================================================================
// 7. CUSUM & Page-Hinkley Drift Detector + RUL Prognostics
// ============================================================================

export struct DriftDetector {
  numChannels: i32;
  expectedMean: ptr<f64>;
  expectedStd: ptr<f64>;
  minShift: ptr<f64>;
  threshold: ptr<f64>;
  sPos: ptr<f64>;
  sNeg: ptr<f64>;
  phSum: ptr<f64>;
  phMin: ptr<f64>;
  count: ptr<i32>;
  sumRes: ptr<f64>;

  fn create(pool: ptr<ScratchPool>, numChannels: i32, defaultStd: f64, defaultThreshold: f64): ptr<DriftDetector> {
    let nc: i32 = numChannels > 0 ? numChannels : 1;
    let d: ptr<DriftDetector> = pool.allocBytes(sizeof(DriftDetector) as i32) as ptr<DriftDetector>;
    d.numChannels = nc;
    d.expectedMean = pool.allocF64(nc);
    d.expectedStd = pool.allocF64(nc);
    d.minShift = pool.allocF64(nc);
    d.threshold = pool.allocF64(nc);
    d.sPos = pool.allocF64(nc);
    d.sNeg = pool.allocF64(nc);
    d.phSum = pool.allocF64(nc);
    d.phMin = pool.allocF64(nc);
    d.count = pool.allocI32(nc);
    d.sumRes = pool.allocF64(nc);
    for (let c: i32 = 0; c < nc; c += 1) {
      d.expectedMean[c] = 0.0;
      d.expectedStd[c] = defaultStd > 0.0 ? defaultStd : 1.0;
      d.minShift[c] = 1.5 * d.expectedStd[c];
      d.threshold[c] = defaultThreshold > 0.0 ? defaultThreshold : 5.0;
      d.sPos[c] = 0.0;
      d.sNeg[c] = 0.0;
      d.phSum[c] = 0.0;
      d.phMin[c] = 0.0;
      d.count[c] = 0;
      d.sumRes[c] = 0.0;
    }
    return d;
  }

  fn updateCusum(self: ptr<DriftDetector>, residuals: ptr<f64>, outTriggerChannel: ptr<i32>): DriftSeverity {
    return cusumUpdateKernel(self, residuals, outTriggerChannel);
  }

  fn updatePageHinkley(self: ptr<DriftDetector>, channel: ChannelId, val: f64, delta: f64, lambda: f64): bool {
    return pageHinkleyKernel(self, channel as i32, val, delta, lambda);
  }

  fn reset(self: ptr<DriftDetector>): void {
    for (let c: i32 = 0; c < self.numChannels; c += 1) {
      self.sPos[c] = 0.0;
      self.sNeg[c] = 0.0;
      self.phSum[c] = 0.0;
      self.phMin[c] = 0.0;
      self.count[c] = 0;
      self.sumRes[c] = 0.0;
    }
  }
}

@no_gc
export fn cusumUpdateKernel(d: ptr<DriftDetector>, residuals: ptr<f64>, outTriggerChannel: ptr<i32>): DriftSeverity {
  let maxRatio: f64 = 0.0;
  let trigCh: i32 = -1;
  for (let c: i32 = 0; c < d.numChannels; c += 1) {
    let r: f64 = residuals[c];
    let std: f64 = d.expectedStd[c];
    let slack: f64 = d.minShift[c] / (2.0 * std);
    let z: f64 = (r - d.expectedMean[c]) / std;
    let sp: f64 = d.sPos[c] + z - slack;
    let sn: f64 = d.sNeg[c] - z - slack;
    d.sPos[c] = sp > 0.0 ? sp : 0.0;
    d.sNeg[c] = sn > 0.0 ? sn : 0.0;
    d.count[c] += 1;
    d.sumRes[c] += r;
    let score: f64 = d.sPos[c] > d.sNeg[c] ? d.sPos[c] : d.sNeg[c];
    let th: f64 = d.threshold[c];
    if (score >= th) {
      let ratio: f64 = score / th;
      if (ratio > maxRatio) { maxRatio = ratio; trigCh = c; }
    }
  }
  if ((outTriggerChannel as usize) != 0) outTriggerChannel[0] = trigCh;
  if (trigCh < 0) return DriftSeverity.None;
  if (maxRatio >= 3.0) return DriftSeverity.Critical;
  if (maxRatio >= 2.0) return DriftSeverity.High;
  if (maxRatio >= 1.3) return DriftSeverity.Medium;
  return DriftSeverity.Low;
}

@no_gc
export fn pageHinkleyKernel(d: ptr<DriftDetector>, c: i32, val: f64, delta: f64, lambda: f64): bool {
  d.count[c] += 1;
  d.sumRes[c] += val;
  let mean: f64 = d.sumRes[c] / (d.count[c] as f64);
  d.phSum[c] += val - mean - delta;
  if (d.phSum[c] < d.phMin[c]) d.phMin[c] = d.phSum[c];
  return (d.phSum[c] - d.phMin[c]) > lambda;
}

export struct RulForecast {
  currentDamage: f64;
  healthScore: f64;
  rulP50: f64;
  rulP10: f64;
  rulP90: f64;
}

export struct RulPredictor {
  law: DamageLaw;
  criticalDamage: f64;
  rateConstant: f64;
  activationEnergy: f64;
  boltzmannScale: f64;
  exponent: f64;

  fn computeDamageRate(self: ptr<RulPredictor>, stress: f64): f64 {
    return rulRateKernel(self, stress);
  }

  fn predictRul(self: ptr<RulPredictor>, currentDamage: f64, dutyStress: f64, uncertaintyStd: f64): RulForecast {
    return rulPredictKernel(self, currentDamage, dutyStress, uncertaintyStd);
  }
}

@no_gc
export fn rulRateKernel(r: ptr<RulPredictor>, stress: f64): f64 {
  match (r.law) {
    Arrhenius => {
      let tK: f64 = stress > 10.0 ? stress : 10.0;
      let arg: f64 = -r.activationEnergy / (r.boltzmannScale * tK);
      if (arg < -80.0) arg = -80.0;
      if (arg > 80.0) arg = 80.0;
      return r.rateConstant * expF64(arg);
    },
    FatigueMiner => {
      let s: f64 = stress > 0.0 ? stress : 0.0;
      return r.rateConstant * powF64(s, r.exponent);
    },
    _ => {
      let s: f64 = stress > 0.0 ? stress : 0.0;
      return r.rateConstant * s;
    }
  }
  return 0.0;
}

@no_gc
export fn rulPredictKernel(r: ptr<RulPredictor>, currentDamage: f64, dutyStress: f64, uncertaintyStd: f64): RulForecast {
  let dCrit: f64 = r.criticalDamage > 0.0 ? r.criticalDamage : 1.0;
  let rem: f64 = dCrit - currentDamage;
  if (rem < 0.0) rem = 0.0;
  let health: f64 = (1.0 - currentDamage / dCrit) * 100.0;
  if (health < 0.0) health = 0.0;
  if (health > 100.0) health = 100.0;
  let rate: f64 = rulRateKernel(r, dutyStress);
  if (rate <= 1.0e-15 || rem <= 0.0) {
    let val: f64 = rem <= 0.0 ? 0.0 : 1.0e300;
    return RulForecast { currentDamage: currentDamage, healthScore: rem <= 0.0 ? 0.0 : health, rulP50: val, rulP10: val, rulP90: val };
  }
  let nom: f64 = rem / rate;
  let p10: f64 = nom * expF64(-1.28155 * uncertaintyStd);
  let p90: f64 = nom * expF64(1.28155 * uncertaintyStd);
  return RulForecast { currentDamage: currentDamage, healthScore: health, rulP50: nom, rulP10: p10, rulP90: p90 };
}

// ============================================================================
// 8. Jacobi SVD, N4SID Subspace ID, Vector Fitting, IRKA MOR, & PALC
// ============================================================================

// Thin SVD A (m x n, m >= n) -> U (m x n), S (n), V (n x n) via eigen(A^T A)
export fn svdThinJacobi(
  pool: ptr<ScratchPool>,
  m: i32,
  n: i32,
  aMat: ptr<f64>,
  uOut: ptr<f64>,
  sOut: ptr<f64>,
  vOut: ptr<f64>
): void {
  with (pool.scope()) {
    let ata: ptr<f64> = pool.allocF64(n * n);
    let workA: ptr<f64> = pool.allocF64(n * n);
    let eig: ptr<f64> = pool.allocF64(n);
    let perm: ptr<i32> = pool.allocI32(n);
    let vRaw: ptr<f64> = pool.allocF64(n * n);
    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = i; j < n; j += 1) {
        let s: f64 = 0.0;
        for (let r: i32 = 0; r < m; r += 1) s += aMat[r * n + i] * aMat[r * n + j];
        ata[i * n + j] = s;
        ata[j * n + i] = s;
      }
      perm[i] = i;
    }
    jacobiEigenSymmetricF64(n, ata, vRaw, eig, 50, workA);
    // Sort eigenvalues descending
    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = i + 1; j < n; j += 1) {
        if (eig[perm[j]] > eig[perm[i]]) {
          let t: i32 = perm[i]; perm[i] = perm[j]; perm[j] = t;
        }
      }
    }
    for (let c: i32 = 0; c < n; c += 1) {
      let src: i32 = perm[c];
      let ev: f64 = eig[src] > 0.0 ? eig[src] : 0.0;
      let sv: f64 = sqrtF64(ev);
      sOut[c] = sv;
      for (let r: i32 = 0; r < n; r += 1) vOut[r * n + c] = vRaw[r * n + src];
      if (sv > 1.0e-12) {
        for (let r: i32 = 0; r < m; r += 1) {
          let acc: f64 = 0.0;
          for (let k: i32 = 0; k < n; k += 1) acc += aMat[r * n + k] * vOut[k * n + c];
          uOut[r * n + c] = acc / sv;
        }
      } else {
        for (let r: i32 = 0; r < m; r += 1) uOut[r * n + c] = r == c ? 1.0 : 0.0;
      }
    }
  }
}

// Simplified N4SID Subspace ID from Hankel matrix Y_f (rowDim x jCols) -> (A: r x r, C: p x r)
export fn identifySubspaceN4sid(
  pool: ptr<ScratchPool>,
  nOutputs: i32,
  pDim: i32,
  order: i32,
  outputsFlat: ptr<f64>, // nOutputs * pDim
  outA: ptr<f64>,        // order * order
  outC: ptr<f64>         // pDim * order
): bool {
  let iRows: i32 = order + 2;
  let jCols: i32 = nOutputs - 2 * iRows + 1;
  let rowDim: i32 = iRows * pDim;
  if (jCols < order || rowDim < jCols) {
    // Allow rowDim >= jCols or jCols >= order; handle rowDim >= jCols or swap safely
    if (jCols < order) return false;
  }
  let ok: bool = false;
  with (pool.scope()) {
    let kMin: i32 = rowDim < jCols ? rowDim : jCols;
    let yf: ptr<f64> = pool.allocF64(rowDim * jCols);
    for (let blk: i32 = 0; blk < iRows; blk += 1) {
      for (let col: i32 = 0; col < jCols; col += 1) {
        let tIdx: i32 = iRows + blk + col;
        for (let oi: i32 = 0; oi < pDim; oi += 1) {
          yf[(blk * pDim + oi) * jCols + col] = outputsFlat[tIdx * pDim + oi];
        }
      }
    }
    let uMat: ptr<f64> = pool.allocF64(rowDim * kMin);
    let sVec: ptr<f64> = pool.allocF64(kMin);
    let vMat: ptr<f64> = pool.allocF64(jCols * kMin);
    if (rowDim >= jCols) {
      svdThinJacobi(pool, rowDim, jCols, yf, uMat, sVec, vMat);
    } else {
      // SVD of Yf^T (jCols x rowDim): U_t = V, V_t = U
      let yfT: ptr<f64> = pool.allocF64(jCols * rowDim);
      for (let r: i32 = 0; r < rowDim; r += 1) {
        for (let c: i32 = 0; c < jCols; c += 1) yfT[c * rowDim + r] = yf[r * jCols + c];
      }
      svdThinJacobi(pool, jCols, rowDim, yfT, vMat, sVec, uMat);
    }
    let rOrd: i32 = order < kMin ? order : kMin;
    let oi: ptr<f64> = pool.allocF64(rowDim * rOrd);
    for (let r: i32 = 0; r < rowDim; r += 1) {
      for (let c: i32 = 0; c < rOrd; c += 1) {
        oi[r * rOrd + c] = uMat[r * kMin + c] * sqrtF64(sVec[c] > 0.0 ? sVec[c] : 0.0);
      }
    }
    for (let r: i32 = 0; r < pDim * rOrd; r += 1) outC[r] = oi[r];

    let shiftRows: i32 = (iRows - 1) * pDim;
    let oUp: ptr<f64> = oi;
    let oDown: ptr<f64> = ((oi as usize) + (((pDim * rOrd) as usize) * 8)) as ptr<f64>;
    let uUp: ptr<f64> = pool.allocF64(shiftRows * rOrd);
    let sUp: ptr<f64> = pool.allocF64(rOrd);
    let vUp: ptr<f64> = pool.allocF64(rOrd * rOrd);
    svdThinJacobi(pool, shiftRows, rOrd, oUp, uUp, sUp, vUp);

    let utOdown: ptr<f64> = pool.allocF64(rOrd * rOrd);
    for (let i: i32 = 0; i < rOrd; i += 1) {
      for (let j: i32 = 0; j < rOrd; j += 1) {
        let acc: f64 = 0.0;
        for (let row: i32 = 0; row < shiftRows; row += 1) acc += uUp[row * rOrd + i] * oDown[row * rOrd + j];
        let invS: f64 = sUp[i] > 1.0e-12 ? (1.0 / sUp[i]) : 0.0;
        utOdown[i * rOrd + j] = invS * acc;
      }
    }
    gemmF64(rOrd, rOrd, rOrd, 1.0, vUp, utOdown, 0.0, outA);
    ok = true;
  }
  return ok;
}

export struct VectorFitModel {
  order: i32;
  d: f64;
  rmsError: f64;
  maxMagnitude: f64;
  poles: ptr<f64>;
  residues: ptr<f64>;

  fn create(pool: ptr<ScratchPool>, order: i32): ptr<VectorFitModel> {
    let ord: i32 = order > 0 ? order : 1;
    let vf: ptr<VectorFitModel> = pool.allocBytes(sizeof(VectorFitModel) as i32) as ptr<VectorFitModel>;
    vf.order = ord;
    vf.d = 0.0;
    vf.poles = pool.allocF64(ord);
    vf.residues = pool.allocF64(ord);
    return vf;
  }

  fn evalResponse(self: ptr<VectorFitModel>, omega: f64, outRe: ptr<f64>, outIm: ptr<f64>): void {
    let re: f64 = self.d;
    let im: f64 = 0.0;
    for (let k: i32 = 0; k < self.order; k += 1) {
      let p: f64 = self.poles[k];
      let r: f64 = self.residues[k];
      let denom: f64 = p * p + omega * omega + 1.0e-30;
      re += (r * -p) / denom;
      im += (r * -omega) / denom;
    }
    outRe[0] = re;
    outIm[0] = im;
  }

  fn fit(
    self: ptr<VectorFitModel>,
    pool: ptr<ScratchPool>,
    nFreq: i32,
    freqsHz: ptr<f64>,
    respRe: ptr<f64>,
    respIm: ptr<f64>,
    maxIter: i32,
    enforcePassivity: bool
  ): bool {
    let ok: bool = false;
    with (pool.scope()) {
      let ord: i32 = self.order;
      let m: i32 = 2 * ord + 1;
      let omegas: ptr<f64> = pool.allocF64(nFreq);
      let ata: ptr<f64> = pool.allocF64(m * m);
      let atb: ptr<f64> = pool.allocF64(m);
      let rowRe: ptr<f64> = pool.allocF64(m);
      let rowIm: ptr<f64> = pool.allocF64(m);
      let sol: ptr<f64> = pool.allocF64(m);
      let piv: ptr<i32> = pool.allocI32(m);
      ok = vectorFitKernel(self, nFreq, freqsHz, respRe, respIm, maxIter, enforcePassivity, omegas, ata, atb, rowRe, rowIm, sol, piv);
    }
    return ok;
  }
}

@no_gc
export fn vectorFitKernel(
  vf: ptr<VectorFitModel>,
  nFreq: i32,
  freqsHz: ptr<f64>,
  respRe: ptr<f64>,
  respIm: ptr<f64>,
  maxIter: i32,
  enforcePassivity: bool,
  omegas: ptr<f64>,
  ata: ptr<f64>,
  atb: ptr<f64>,
  rowRe: ptr<f64>,
  rowIm: ptr<f64>,
  sol: ptr<f64>,
  piv: ptr<i32>
): bool {
  let ord: i32 = vf.order;
  let fMin: f64 = 1.0e300;
  let fMax: f64 = 0.0;
  for (let i: i32 = 0; i < nFreq; i += 1) {
    let f: f64 = freqsHz[i] > 1.0e-3 ? freqsHz[i] : 1.0e-3;
    omegas[i] = MATH_TWO_PI * f;
    if (f < fMin) fMin = f;
    if (f > fMax) fMax = f;
  }
  let logMin: f64 = log10F64(fMin > 1.0e-3 ? fMin : 1.0e-3);
  let logMax: f64 = log10F64(fMax > fMin * 10.0 ? fMax : fMin * 10.0);
  for (let k: i32 = 0; k < ord; k += 1) {
    let frac: f64 = ord == 1 ? 0.5 : (k as f64) / ((ord - 1) as f64);
    vf.poles[k] = -MATH_TWO_PI * powF64(10.0, logMin + frac * (logMax - logMin));
  }

  let m: i32 = 2 * ord + 1;
  for (let iter: i32 = 0; iter < maxIter; iter += 1) {
    for (let r: i32 = 0; r < m; r += 1) {
      atb[r] = 0.0;
      for (let c: i32 = 0; c < m; c += 1) ata[r * m + c] = r == c ? 1.0e-10 : 0.0;
    }
    for (let i: i32 = 0; i < nFreq; i += 1) {
      let w: f64 = omegas[i];
      let hr: f64 = respRe[i];
      let hi: f64 = respIm[i];
      for (let k: i32 = 0; k < ord; k += 1) {
        let p: f64 = vf.poles[k];
        let denom: f64 = p * p + w * w + 1.0e-30;
        let br: f64 = -p / denom;
        let bi: f64 = -w / denom;
        rowRe[k] = br;
        rowIm[k] = bi;
        rowRe[ord + 1 + k] = -(hr * br - hi * bi);
        rowIm[ord + 1 + k] = -(hr * bi + hi * br);
      }
      rowRe[ord] = 1.0;
      rowIm[ord] = 0.0;
      for (let r: i32 = 0; r < m; r += 1) {
        atb[r] += rowRe[r] * hr + rowIm[r] * hi;
        for (let c: i32 = 0; c < m; c += 1) {
          ata[r * m + c] += rowRe[r] * rowRe[c] + rowIm[r] * rowIm[c];
        }
      }
    }
    if (!luFactorF64(m, ata, piv)) return false;
    luSolveF64(m, ata, piv, atb, sol);
    let maxShift: f64 = 0.0;
    for (let k: i32 = 0; k < ord; k += 1) {
      let nextP: f64 = vf.poles[k] - 0.5 * sol[ord + 1 + k];
      if (nextP >= -1.0e-6) nextP = -fabs(nextP) - 1.0e-3;
      let sh: f64 = fabs(nextP - vf.poles[k]) / (fabs(vf.poles[k]) + 1.0);
      if (sh > maxShift) maxShift = sh;
      vf.poles[k] = nextP;
    }
    if (maxShift < 1.0e-4) break;
  }

  let mRes: i32 = ord + 1;
  for (let r: i32 = 0; r < mRes; r += 1) {
    atb[r] = 0.0;
    for (let c: i32 = 0; c < mRes; c += 1) ata[r * mRes + c] = r == c ? 1.0e-12 : 0.0;
  }
  for (let i: i32 = 0; i < nFreq; i += 1) {
    let w: f64 = omegas[i];
    for (let k: i32 = 0; k < ord; k += 1) {
      let p: f64 = vf.poles[k];
      let denom: f64 = p * p + w * w + 1.0e-30;
      rowRe[k] = -p / denom;
      rowIm[k] = -w / denom;
    }
    rowRe[ord] = 1.0;
    rowIm[ord] = 0.0;
    for (let r: i32 = 0; r < mRes; r += 1) {
      atb[r] += rowRe[r] * respRe[i] + rowIm[r] * respIm[i];
      for (let c: i32 = 0; c < mRes; c += 1) ata[r * mRes + c] += rowRe[r] * rowRe[c] + rowIm[r] * rowIm[c];
    }
  }
  if (!luFactorF64(mRes, ata, piv)) return false;
  luSolveF64(mRes, ata, piv, atb, sol);
  for (let k: i32 = 0; k < ord; k += 1) vf.residues[k] = sol[k];
  vf.d = sol[ord];

  let err2: f64 = 0.0;
  let maxMag: f64 = 0.0;
  for (let i: i32 = 0; i < nFreq; i += 1) {
    let re: f64 = vf.d;
    let im: f64 = 0.0;
    let w: f64 = omegas[i];
    for (let k: i32 = 0; k < ord; k += 1) {
      let p: f64 = vf.poles[k];
      let denom: f64 = p * p + w * w + 1.0e-30;
      re += (vf.residues[k] * -p) / denom;
      im += (vf.residues[k] * -w) / denom;
    }
    let mag: f64 = sqrtF64(re * re + im * im);
    if (mag > maxMag) maxMag = mag;
    let dr: f64 = re - respRe[i];
    let di: f64 = im - respIm[i];
    err2 += dr * dr + di * di;
  }
  if (enforcePassivity && maxMag > 1.0) {
    let sc: f64 = 0.9999 / maxMag;
    for (let k: i32 = 0; k < ord; k += 1) vf.residues[k] *= sc;
    vf.d *= sc;
    maxMag = 0.9999;
  }
  vf.maxMagnitude = maxMag;
  vf.rmsError = sqrtF64(err2 / (nFreq as f64));
  return true;
}

// IRKA (Iterative Rational Krylov Algorithm) for SISO LTI (A, b, c) -> (Ar, Br, Cr)
export fn runIrkaMor(
  pool: ptr<ScratchPool>,
  n: i32,
  targetOrder: i32,
  aMat: ptr<f64>,
  bVec: ptr<f64>,
  cVec: ptr<f64>,
  maxIter: i32,
  tol: f64,
  outAr: ptr<f64>,
  outBr: ptr<f64>,
  outCr: ptr<f64>
): bool {
  let r: i32 = targetOrder < n ? targetOrder : n;
  if (r <= 0) return false;
  let converged: bool = false;
  with (pool.scope()) {
    let shifts: ptr<f64> = pool.allocF64(r);
    let vRaw: ptr<f64> = pool.allocF64(n * r);
    let wRaw: ptr<f64> = pool.allocF64(n * r);
    let vQ: ptr<f64> = pool.allocF64(n * r);
    let wQ: ptr<f64> = pool.allocF64(n * r);
    let rMat: ptr<f64> = pool.allocF64(r * r);
    let sIminusA: ptr<f64> = pool.allocF64(n * n);
    let sIminusAT: ptr<f64> = pool.allocF64(n * n);
    let vk: ptr<f64> = pool.allocF64(n);
    let wk: ptr<f64> = pool.allocF64(n);
    let pivN: ptr<i32> = pool.allocI32(n);
    let wtv: ptr<f64> = pool.allocF64(r * r);
    let wtvInv: ptr<f64> = pool.allocF64(r * r);
    let pivR: ptr<i32> = pool.allocI32(r);
    let rhsR: ptr<f64> = pool.allocF64(r);
    let colR: ptr<f64> = pool.allocF64(r);
    let wBiorthT: ptr<f64> = pool.allocF64(r * n);
    let avMat: ptr<f64> = pool.allocF64(n * r);

    for (let k: i32 = 0; k < r; k += 1) {
      let frac: f64 = r > 1 ? (k as f64) / ((r - 1) as f64) : 0.0;
      shifts[k] = powF64(10.0, -0.5 + frac * 2.0);
    }

    for (let iter: i32 = 0; iter < maxIter; iter += 1) {
      for (let k: i32 = 0; k < r; k += 1) {
        let s: f64 = shifts[k];
        for (let i: i32 = 0; i < n; i += 1) {
          for (let j: i32 = 0; j < n; j += 1) {
            let d: f64 = i == j ? s : 0.0;
            sIminusA[i * n + j] = d - aMat[i * n + j];
            sIminusAT[i * n + j] = d - aMat[j * n + i];
          }
        }
        if (!luFactorF64(n, sIminusA, pivN)) break;
        luSolveF64(n, sIminusA, pivN, bVec, vk);
        if (!luFactorF64(n, sIminusAT, pivN)) break;
        luSolveF64(n, sIminusAT, pivN, cVec, wk);
        for (let i: i32 = 0; i < n; i += 1) {
          vRaw[i * r + k] = vk[i];
          wRaw[i * r + k] = wk[i];
        }
      }
      if (!qrFactorF64(n, r, vRaw, vQ, rMat)) break;
      if (!qrFactorF64(n, r, wRaw, wQ, rMat)) break;
      // WTV = wQ^T * vQ (r x r)
      for (let i: i32 = 0; i < r; i += 1) {
        for (let j: i32 = 0; j < r; j += 1) {
          let acc: f64 = 0.0;
          for (let row: i32 = 0; row < n; row += 1) acc += wQ[row * r + i] * vQ[row * r + j];
          wtv[i * r + j] = acc;
        }
      }
      if (!luFactorF64(r, wtv, pivR)) break;
      for (let j: i32 = 0; j < r; j += 1) {
        for (let i: i32 = 0; i < r; i += 1) rhsR[i] = i == j ? 1.0 : 0.0;
        luSolveF64(r, wtv, pivR, rhsR, colR);
        for (let i: i32 = 0; i < r; i += 1) wtvInv[i * r + j] = colR[i];
      }
      // wBiorthT = wtvInv * wQ^T (r x n)
      for (let i: i32 = 0; i < r; i += 1) {
        for (let j: i32 = 0; j < n; j += 1) {
          let acc: f64 = 0.0;
          for (let k: i32 = 0; k < r; k += 1) acc += wtvInv[i * r + k] * wQ[j * r + k];
          wBiorthT[i * n + j] = acc;
        }
      }
      gemmF64(n, r, n, 1.0, aMat, vQ, 0.0, avMat);
      gemmF64(r, r, n, 1.0, wBiorthT, avMat, 0.0, outAr);
      for (let i: i32 = 0; i < r; i += 1) {
        let sb: f64 = 0.0;
        let sc: f64 = 0.0;
        for (let row: i32 = 0; row < n; row += 1) {
          sb += wBiorthT[i * n + row] * bVec[row];
          sc += vQ[row * r + i] * cVec[row];
        }
        outBr[i] = sb;
        outCr[i] = sc;
      }
      let maxDiff: f64 = 0.0;
      for (let k: i32 = 0; k < r; k += 1) {
        let nextS: f64 = -outAr[k * r + k];
        if (nextS < 1.0e-3) nextS = 1.0e-3;
        let diff: f64 = fabs(nextS - shifts[k]) / (fabs(shifts[k]) + 1.0e-6);
        if (diff > maxDiff) maxDiff = diff;
        shifts[k] = nextS;
      }
      if (maxDiff < tol) { converged = true; break; }
    }
  }
  return converged;
}

// ============================================================================
// 9. Pseudo-Arclength Continuation (PALC) Bordered Solver & Tangent
// ============================================================================

export fn palcBorderedSolve(
  pool: ptr<ScratchPool>,
  n: i32,
  jx: ptr<f64>,   // n * n
  jp: ptr<f64>,   // n
  tx: ptr<f64>,   // n
  tp: f64,
  fRes: ptr<f64>, // n
  arcRes: f64,
  outDeltaX: ptr<f64>, // n
  outDeltaP: ptr<f64>  // 1
): bool {
  let m: i32 = n + 1;
  let ok: bool = false;
  with (pool.scope()) {
    let bMat: ptr<f64> = pool.allocF64(m * m);
    let rhs: ptr<f64> = pool.allocF64(m);
    let sol: ptr<f64> = pool.allocF64(m);
    let piv: ptr<i32> = pool.allocI32(m);
    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) bMat[i * m + j] = jx[i * n + j];
      bMat[i * m + n] = jp[i];
      rhs[i] = -fRes[i];
    }
    for (let j: i32 = 0; j < n; j += 1) bMat[n * m + j] = tx[j];
    bMat[n * m + n] = tp;
    rhs[n] = -arcRes;
    if (luFactorF64(m, bMat, piv)) {
      luSolveF64(m, bMat, piv, rhs, sol);
      for (let i: i32 = 0; i < n; i += 1) outDeltaX[i] = sol[i];
      outDeltaP[0] = sol[n];
      ok = true;
    }
  }
  return ok;
}

export fn palcComputeUnitTangent(
  pool: ptr<ScratchPool>,
  n: i32,
  jx: ptr<f64>,
  jp: ptr<f64>,
  prevTx: ptr<f64>,
  prevTp: f64,
  outTx: ptr<f64>,
  outTp: ptr<f64>
): bool {
  let ok: bool = false;
  with (pool.scope()) {
    let m: i32 = n + 1;
    let bMat: ptr<f64> = pool.allocF64(m * m);
    let rhs: ptr<f64> = pool.allocF64(m);
    let sol: ptr<f64> = pool.allocF64(m);
    let piv: ptr<i32> = pool.allocI32(m);
    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) bMat[i * m + j] = jx[i * n + j];
      bMat[i * m + n] = jp[i];
      rhs[i] = 0.0;
    }
    for (let j: i32 = 0; j < n; j += 1) bMat[n * m + j] = prevTx[j];
    bMat[n * m + n] = prevTp;
    rhs[n] = 1.0;
    if (luFactorF64(m, bMat, piv)) {
      luSolveF64(m, bMat, piv, rhs, sol);
      let nSq: f64 = sol[n] * sol[n];
      for (let i: i32 = 0; i < n; i += 1) nSq += sol[i] * sol[i];
      let invN: f64 = 1.0 / sqrtF64(nSq > 1.0e-30 ? nSq : 1.0);
      for (let i: i32 = 0; i < n; i += 1) outTx[i] = sol[i] * invN;
      outTp[0] = sol[n] * invN;
      ok = true;
    }
  }
  return ok;
}
