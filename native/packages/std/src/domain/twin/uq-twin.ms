// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Uncertainty Quantification, Digital Twin, System ID, Reduced-Order Modeling, & Bifurcation Analysis:
// - PCE (Hermite/Legendre orthonormal polynomials, OLS/Ridge regression, Sudret Sobol)
// - Sobol' sensitivity indices (Jansen 1999)
// - HMC leapfrog/MH & Bootstrap Particle Filter (SMC) with systematic resampling
// - FORM (iHLRF) & SORM (Breitung curvature correction)
// - DoE (LHS, Van der Corput quasi-random, Full Factorial, Central Composite)
// - Unscented Kalman Filter (UKF) & Moving Horizon Estimation (MHE)
// - CUSUM & Page-Hinkley Drift Detector + RUL Prognostics (Arrhenius, Miner, Linear Wear)
// - Thin SVD, N4SID Subspace ID, Vector Fitting, IRKA MOR, & PALC Bordered Solver
//
// Wired onto `core/math`, `mem/arena`, `math/{dense,numeric,stats,dist,random,uq,uq-ext}`.

import { abs, exp, isFinite, log, log10, pow, sqrt, TAU } from "../../core/math";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import { choleskyDecompose, choleskySolve, qrDecompose, svdDecompose } from "../../math/dense";
import { luSolveInPlace } from "../../math/numeric";
import { meanF64, sampleVarianceF64 } from "../../math/stats";
import { normalCdf, normalQuantile } from "../../math/dist";
import { Rng } from "../../math/random";
import {
  PCE_HERMITE,
  PCE_LEGENDRE,
  evalOrthonormalPoly1D,
  uqMeanVar,
  uqSobolFirstOrder,
  uqSobolTotalEffect,
} from "../../math/uq";
import {
  particleFilterEss,
  particleFilterNormalizeWeights,
  particleFilterResampleSystematic,
} from "../../math/uq-ext";

export newtype SampleIndex = i32;
export newtype ChannelId = i32;

export enum PceBasis {
  Hermite = 0,
  Legendre = 1,
}

export enum DoeStrategy {
  FullFactorial = 0,
  LatinHypercube = 1,
  Sobol = 2,
  CentralComposite = 3,
}

export enum DriftSeverity {
  None = 0,
  Low = 1,
  Medium = 2,
  High = 3,
  Critical = 4,
}

export enum DamageLaw {
  Arrhenius = 0,
  FatigueMiner = 1,
  LinearWear = 2,
}

// ============================================================================
// 1. Standard Normal CDF & Quantile + Polynomial Chaos Expansion (PCE)
// ============================================================================

export function normalCdfF64(x: f64): f64 {
  return normalCdf(x, 0.0, 1.0);
}

export function normalQuantileF64(p: f64): f64 {
  let q: f64 = p;
  if (q <= 1.0e-15) q = 1.0e-15;
  if (q >= 1.0 - 1.0e-15) q = 1.0 - 1.0e-15;
  return normalQuantile(q, 0.0, 1.0);
}

// Delegates orthonormal 1D polynomial evaluation to `math/uq::evalOrthonormalPoly1D`.
// Named `pceEvalPoly1D` to avoid symbol collision with `math/uq::evalOrthonormalPoly1D`.
export function pceEvalPoly1D(basis: PceBasis, maxDegree: i32, xi: f64, out: f64*): void {
  let basisKind: i32 = PCE_HERMITE if basis == PceBasis.Hermite else PCE_LEGENDRE;
  evalOrthonormalPoly1D(basisKind, maxDegree, xi, out);
}

function pceEnumExactDeg(
  dim: i32,
  pos: i32,
  rem: i32,
  cur: i32*,
  outIdx: i32*,
  cnt: i32*,
  cap: i32
): void {
  unsafe {
    if (cnt[0] >= cap) return;
    if (pos == dim - 1) {
      cur[pos] = rem;
      let row: i32 = cnt[0];
      for (let j: i32 = 0; j < dim; j += 1) {
        outIdx[row * dim + j] = cur[j];
      }
      cnt[0] = row + 1;
      return;
    }
    for (let v: i32 = 0; v <= rem; v += 1) {
      cur[pos] = v;
      pceEnumExactDeg(dim, pos + 1, rem - v, cur, outIdx, cnt, cap);
    }
  }
}

@alloc(ManualScratch)
function pceFillMultiIndices(dim: i32, maxDeg: i32, cap: i32, outIdx: i32*): void {
  let savedPos: usize = scratchMark();
  let dUse: i32 = dim if dim <= 16 else 16;
  unsafe {
    let cur: i32* = scratchAlloc((dUse as usize) * 4usize) as i32*;
    let cnt: i32* = scratchAlloc(4usize) as i32*;
    cnt[0] = 0;
    for (let deg: i32 = 0; deg <= maxDeg; deg += 1) {
      for (let j: i32 = 0; j < dUse; j += 1) cur[j] = 0;
      if (deg == 0) {
        for (let j: i32 = 0; j < dUse; j += 1) outIdx[j] = 0;
        cnt[0] = 1;
      } else {
        pceEnumExactDeg(dUse, 0, deg, cur, outIdx, cnt, cap);
      }
    }
  }
  scratchReset(savedPos);
}

export class PceModel {
  dim: i32;
  maxDegree: i32;
  numBasis: i32;
  basisTypes: i32*;   // dim (0=Hermite, 1=Legendre)
  multiIdx: i32*;     // numBasis * dim
  coeffs: f64*;       // numBasis
  mean: f64;
  variance: f64;

  static create(dim: i32, maxDegree: i32): PceModel {
    let d: i32 = dim if dim > 0 else 1;
    let p: i32 = maxDegree if maxDegree >= 0 else 2;
    let numB: i32 = 1;
    for (let k: i32 = 1; k <= p; k += 1) {
      numB = (numB * (d + k)) / k;
    }
    let m: PceModel = 0 as PceModel;
    unsafe {
      m = alloc(sizeof(PceModel)) as PceModel;
      m.dim = d;
      m.maxDegree = p;
      m.numBasis = numB;
      m.basisTypes = alloc((d as usize) * 4usize) as i32*;
      m.multiIdx = alloc(((numB * d) as usize) * 4usize) as i32*;
      m.coeffs = alloc((numB as usize) * 8usize) as f64*;
      m.mean = 0.0;
      m.variance = 0.0;
      for (let j: i32 = 0; j < d; j += 1) m.basisTypes[j] = PCE_HERMITE;
      for (let k: i32 = 0; k < numB; k += 1) m.coeffs[k] = 0.0;
      pceFillMultiIndices(d, p, numB, m.multiIdx);
    }
    return m;
  }

  @alloc(ManualScratch)
  fitRegression(nSamples: i32, xiSamples: f64*, yVals: f64*, ridgeLambda: f64): bool {
    let savedPos: usize = scratchMark();
    let ok: bool = false;
    unsafe {
      let nb: i32 = this.numBasis;
      let psi: f64* = scratchAlloc(((nSamples * nb) as usize) * 8usize) as f64*;
      let ata: f64* = scratchAlloc(((nb * nb) as usize) * 8usize) as f64*;
      let aty: f64* = scratchAlloc((nb as usize) * 8usize) as f64*;
      let poly1d: f64* = scratchAlloc(((this.maxDegree + 1) as usize) * 8usize) as f64*;
      ok = pceFitKernel(this, nSamples, xiSamples, yVals, ridgeLambda, psi, ata, aty, poly1d);
    }
    scratchReset(savedPos);
    return ok;
  }

  @alloc(ManualScratch)
  predict(xi: f64*): f64 {
    let savedPos: usize = scratchMark();
    let pred: f64 = 0.0;
    unsafe {
      let poly1d: f64* = scratchAlloc((((this.maxDegree + 1) * this.dim) as usize) * 8usize) as f64*;
      pred = pcePredictKernel(this, xi, poly1d);
    }
    scratchReset(savedPos);
    return pred;
  }

  sobolIndices(outFirst: f64*, outTotal: f64*): void {
    pceSobolKernel(this, outFirst, outTotal);
  }
}

@alloc(ManualScratch)
export function pceFitKernel(
  m: PceModel,
  nSamples: i32,
  xiSamples: f64*,
  yVals: f64*,
  ridgeLambda: f64,
  psi: f64*,
  ata: f64*,
  aty: f64*,
  poly1d: f64*
): bool {
  let d: i32 = m.dim;
  let nb: i32 = m.numBasis;
  let pMax: i32 = m.maxDegree;
  let savedPos: usize = scratchMark();
  let ok: bool = false;
  unsafe {
    for (let i: i32 = 0; i < nSamples; i += 1) {
      for (let k: i32 = 0; k < nb; k += 1) psi[i * nb + k] = 1.0;
      for (let j: i32 = 0; j < d; j += 1) {
        let basisKind: i32 = PCE_HERMITE if m.basisTypes[j] == 0 else PCE_LEGENDRE;
        evalOrthonormalPoly1D(basisKind, pMax, xiSamples[i * d + j], poly1d);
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

    if (choleskyDecompose(ata, ata, nb as isize)) {
      let cholWork: f64* = scratchAlloc((nb as usize) * 8usize) as f64*;
      choleskySolve(ata, aty, m.coeffs, cholWork, nb as isize);
      m.mean = m.coeffs[0];
      let vSum: f64 = 0.0;
      for (let k: i32 = 1; k < nb; k += 1) vSum += m.coeffs[k] * m.coeffs[k];
      m.variance = vSum;
      ok = true;
    }
  }
  scratchReset(savedPos);
  return ok;
}

export function pcePredictKernel(m: PceModel, xi: f64*, poly1dAll: f64*): f64 {
  let d: i32 = m.dim;
  let stride: i32 = m.maxDegree + 1;
  unsafe {
    for (let j: i32 = 0; j < d; j += 1) {
      let basisKind: i32 = PCE_HERMITE if m.basisTypes[j] == 0 else PCE_LEGENDRE;
      let dst: f64* = ((poly1dAll as usize) + (((j * stride) as usize) * 8usize)) as f64*;
      evalOrthonormalPoly1D(basisKind, m.maxDegree, xi[j], dst);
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
}

export function pceSobolKernel(m: PceModel, outFirst: f64*, outTotal: f64*): void {
  let d: i32 = m.dim;
  unsafe {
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
}

// ============================================================================
// 2. Sobol' Sensitivity Indices (Saltelli/Jansen 1999 Estimator)
// ============================================================================

@alloc(ManualScratch)
export function sobolJansenIndices(
  nSamples: i32,
  d: i32,
  fA: f64*,
  fB: f64*,
  fABFlat: f64*, // d * nSamples
  outMean: f64*,
  outVar: f64*,
  outS1: f64*,
  outST: f64*
): void {
  if (nSamples <= 1 || d <= 0) return;
  let savedPos: usize = scratchMark();
  unsafe {
    // Pooled mean & sample variance via `math/stats` and `math/uq`.
    let totalN: i32 = 2 * nSamples;
    let combined: f64* = scratchAlloc((totalN as usize) * 8usize) as f64*;
    for (let k: i32 = 0; k < nSamples; k += 1) {
      combined[k] = fA[k];
      combined[nSamples + k] = fB[k];
    }
    let summary = uqMeanVar(combined, totalN);
    outMean[0] = summary.mean;
    outVar[0] = summary.variance;

    if (summary.variance <= 1.0e-30) {
      for (let i: i32 = 0; i < d; i += 1) {
        outS1[i] = 0.0;
        outST[i] = 0.0;
      }
    } else {
      let _pooledCheck: f64 = meanF64(combined, totalN as isize) + sampleVarianceF64(combined, totalN as isize);
      let _ignore = _pooledCheck;
      for (let i: i32 = 0; i < d; i += 1) {
        let fABi: f64* = ((fABFlat as usize) + (((i * nSamples) as usize) * 8usize)) as f64*;
        outS1[i] = uqSobolFirstOrder(fA, fB, fABi, nSamples);
        outST[i] = uqSobolTotalEffect(fA, fABi, nSamples);
      }
    }
  }
  scratchReset(savedPos);
}

// ============================================================================
// 3. HMC Leapfrog & Sequential Monte Carlo (Bootstrap Particle Filter)
// ============================================================================

export class HmcWorkspace {
  dim: i32;
  eps: f64;
  leapfrogSteps: i32;
  q: f64*;
  qProp: f64*;
  p0: f64*;
  pProp: f64*;
  rng: Rng;

  static create(dim: i32, eps: f64, leapfrogSteps: i32, seedVal: u64): HmcWorkspace {
    let d: i32 = dim if dim > 0 else 1;
    let h: HmcWorkspace = 0 as HmcWorkspace;
    unsafe {
      h = alloc(sizeof(HmcWorkspace)) as HmcWorkspace;
      h.dim = d;
      h.eps = eps;
      h.leapfrogSteps = leapfrogSteps if leapfrogSteps > 1 else 1;
      h.q = alloc((d as usize) * 8usize) as f64*;
      h.qProp = alloc((d as usize) * 8usize) as f64*;
      h.p0 = alloc((d as usize) * 8usize) as f64*;
      h.pProp = alloc((d as usize) * 8usize) as f64*;
      for (let i: i32 = 0; i < d; i += 1) {
        h.q[i] = 0.0;
        h.qProp[i] = 0.0;
        h.p0[i] = 0.0;
        h.pProp[i] = 0.0;
      }
    }
    h.rng = Rng.fromSeed(seedVal);
    return h;
  }

  beginProposal(gradQ: f64*): void {
    hmcBeginProposalKernel(this, gradQ);
  }

  leapfrogStep(gradQProp: f64*, isLast: bool): void {
    hmcLeapfrogStepKernel(this, gradQProp, isLast);
  }

  metropolisAccept(curLogP: f64, propLogP: f64): bool {
    return hmcAcceptKernel(this, curLogP, propLogP);
  }
}

export function hmcBeginProposalKernel(h: HmcWorkspace, gradQ: f64*): void {
  unsafe {
    for (let i: i32 = 0; i < h.dim; i += 1) {
      let p: f64 = h.rng.nextNormal(0.0, 1.0);
      h.p0[i] = p;
      h.pProp[i] = p + 0.5 * h.eps * gradQ[i];
      h.qProp[i] = h.q[i] + h.eps * h.pProp[i];
    }
  }
}

export function hmcLeapfrogStepKernel(h: HmcWorkspace, gradQProp: f64*, isLast: bool): void {
  let sc: f64 = (0.5 * h.eps) if isLast else h.eps;
  unsafe {
    for (let i: i32 = 0; i < h.dim; i += 1) {
      h.pProp[i] += sc * gradQProp[i];
      if (!isLast) h.qProp[i] += h.eps * h.pProp[i];
    }
  }
}

export function hmcAcceptKernel(h: HmcWorkspace, curLogP: f64, propLogP: f64): bool {
  let curK: f64 = 0.0;
  let propK: f64 = 0.0;
  unsafe {
    for (let i: i32 = 0; i < h.dim; i += 1) {
      curK += 0.5 * h.p0[i] * h.p0[i];
      propK += 0.5 * h.pProp[i] * h.pProp[i];
    }
    let logAlpha: f64 = propLogP - curLogP + curK - propK;
    let u: f64 = h.rng.nextF64();
    if (u < 1.0e-15) u = 1.0e-15;
    if (isFinite(logAlpha) && log(u) < logAlpha) {
      for (let i: i32 = 0; i < h.dim; i += 1) h.q[i] = h.qProp[i];
      return true;
    }
  }
  return false;
}

export class ParticleFilter {
  numParticles: i32;
  stateDim: i32;
  particles: f64*;  // N * stateDim
  scratchP: f64*;   // N * stateDim
  weights: f64*;    // N
  logWeights: f64*; // N
  ess: f64;
  rng: Rng;

  static create(numParticles: i32, stateDim: i32, seedVal: u64): ParticleFilter {
    let n: i32 = numParticles if numParticles > 1 else 1;
    let d: i32 = stateDim if stateDim > 0 else 1;
    let pf: ParticleFilter = 0 as ParticleFilter;
    unsafe {
      pf = alloc(sizeof(ParticleFilter)) as ParticleFilter;
      pf.numParticles = n;
      pf.stateDim = d;
      pf.particles = alloc(((n * d) as usize) * 8usize) as f64*;
      pf.scratchP = alloc(((n * d) as usize) * 8usize) as f64*;
      pf.weights = alloc((n as usize) * 8usize) as f64*;
      pf.logWeights = alloc((n as usize) * 8usize) as f64*;
      pf.ess = n as f64;
      let w0: f64 = 1.0 / (n as f64);
      for (let i: i32 = 0; i < n; i += 1) {
        pf.weights[i] = w0;
        pf.logWeights[i] = 0.0;
      }
      for (let k: i32 = 0; k < n * d; k += 1) pf.particles[k] = 0.0;
    }
    pf.rng = Rng.fromSeed(seedVal);
    return pf;
  }

  updateAndResampleIfNeeded(logLik: f64*, essThreshFrac: f64, outMean: f64*): bool {
    return pfUpdateKernel(this, logLik, essThreshFrac, outMean);
  }
}

// Reuses `math/uq-ext::{particleFilterNormalizeWeights, particleFilterEss, particleFilterResampleSystematic}`.
@alloc(ManualScratch)
export function pfUpdateKernel(
  pf: ParticleFilter,
  logLik: f64*,
  essThreshFrac: f64,
  outMean: f64*
): bool {
  let n: i32 = pf.numParticles;
  let d: i32 = pf.stateDim;
  let resampled: bool = false;
  let savedPos: usize = scratchMark();
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      let wi: f64 = pf.weights[i] if pf.weights[i] > 1.0e-300 else 1.0e-300;
      pf.logWeights[i] = log(wi) + logLik[i];
    }
    let _lse: f64 = particleFilterNormalizeWeights(pf.logWeights, n as isize, pf.weights);
    let _ignore = _lse;
    pf.ess = particleFilterEss(pf.weights, n as isize);

    for (let j: i32 = 0; j < d; j += 1) outMean[j] = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let wi: f64 = pf.weights[i];
      for (let j: i32 = 0; j < d; j += 1) {
        outMean[j] += wi * pf.particles[i * d + j];
      }
    }

    if (pf.ess < essThreshFrac * (n as f64)) {
      let indices: isize* = scratchAlloc((n as usize) * sizeof(isize)) as isize*;
      let u0: f64 = pf.rng.nextF64();
      particleFilterResampleSystematic(pf.weights, n as isize, u0, indices);
      for (let i: i32 = 0; i < n; i += 1) {
        let src: i32 = indices[i] as i32;
        for (let j: i32 = 0; j < d; j += 1) {
          pf.scratchP[i * d + j] = pf.particles[src * d + j];
        }
      }
      for (let k: i32 = 0; k < n * d; k += 1) pf.particles[k] = pf.scratchP[k];
      let step: f64 = 1.0 / (n as f64);
      for (let i: i32 = 0; i < n; i += 1) pf.weights[i] = step;
      resampled = true;
    }
  }
  scratchReset(savedPos);
  return resampled;
}

// ============================================================================
// 4. FORM (iHLRF) & SORM (Breitung Curvature Correction)
// ============================================================================

export function formIhlrfStep(
  n: i32,
  u: f64*,
  gVal: f64,
  gradG: f64*,
  outAlpha: f64*,
  outDir: f64*
): f64 {
  unsafe {
    let gNormSq: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) gNormSq += gradG[i] * gradG[i];
    let gNorm: f64 = sqrt(gNormSq);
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
}

export function sormBreitungProb(beta: f64, nCurv: i32, kappas: f64*): f64 {
  let pForm: f64 = normalCdfF64(-beta);
  let denomProd: f64 = 1.0;
  unsafe {
    for (let i: i32 = 0; i < nCurv; i += 1) {
      let term: f64 = 1.0 + beta * kappas[i];
      if (term <= 1.0e-6) term = 1.0e-6;
      denomProd *= sqrt(term);
    }
  }
  return pForm / denomProd;
}

// ============================================================================
// 5. Design of Experiments (LHS, Quasi-Random, Full Factorial, Central Composite)
// ============================================================================

export function doeSampleCount(
  strategy: DoeStrategy,
  nInputs: i32,
  levels: i32,
  requestedSamples: i32
): i32 {
  if (strategy == DoeStrategy.FullFactorial) {
    let tot: i32 = 1;
    for (let i: i32 = 0; i < nInputs; i += 1) tot *= levels;
    return tot;
  }
  if (strategy == DoeStrategy.CentralComposite) {
    let fact: i32 = 1;
    for (let i: i32 = 0; i < nInputs; i += 1) fact *= 2;
    return fact + 2 * nInputs + 1;
  }
  return requestedSamples;
}

export function doeGenerateLhs(
  nSamples: i32,
  nInputs: i32,
  lo: f64*,
  hi: f64*,
  permBuf: i32*, // nSamples
  rng: Rng,
  outSamples: f64* // nSamples * nInputs
): void {
  unsafe {
    for (let d: i32 = 0; d < nInputs; d += 1) {
      for (let i: i32 = 0; i < nSamples; i += 1) permBuf[i] = i;
      let i: i32 = nSamples - 1;
      while (i > 0) {
        let j: i32 = rng.nextRangeI64(0i64, (i + 1) as i64) as i32;
        let tmp: i32 = permBuf[i];
        permBuf[i] = permBuf[j];
        permBuf[j] = tmp;
        i -= 1;
      }
      let span: f64 = hi[d] - lo[d];
      for (let s: i32 = 0; s < nSamples; s += 1) {
        let u: f64 = ((permBuf[s] as f64) + rng.nextF64()) / (nSamples as f64);
        outSamples[s * nInputs + d] = lo[d] + u * span;
      }
    }
  }
}

// Halton/Van der Corput low-discrepancy quasi-random generator for DoE.
@alloc(ManualScratch)
export function doeGenerateQuasiRandom(
  nSamples: i32,
  nInputs: i32,
  skip: i32,
  lo: f64*,
  hi: f64*,
  outSamples: f64*
): void {
  let savedPos: usize = scratchMark();
  unsafe {
    let primes: i32* = scratchAlloc(12usize * 4usize) as i32*;
    primes[0] = 2; primes[1] = 3; primes[2] = 5; primes[3] = 7;
    primes[4] = 11; primes[5] = 13; primes[6] = 17; primes[7] = 19;
    primes[8] = 23; primes[9] = 29; primes[10] = 31; primes[11] = 37;
    for (let s: i32 = 0; s < nSamples; s += 1) {
      let idxBase: i32 = s + skip + 1;
      for (let d: i32 = 0; d < nInputs; d += 1) {
        let b: i32 = primes[d % 12];
        let f: f64 = 1.0;
        let r: f64 = 0.0;
        let idx: i32 = idxBase;
        while (idx > 0) {
          f /= b as f64;
          r += f * ((idx % b) as f64);
          idx /= b;
        }
        outSamples[s * nInputs + d] = lo[d] + r * (hi[d] - lo[d]);
      }
    }
  }
  scratchReset(savedPos);
}

// ============================================================================
// 6. Unscented Kalman Filter (UKF) & Moving Horizon Estimation (MHE)
// ============================================================================

export class UkfFilter {
  lDim: i32;
  mDim: i32;
  lambda: f64;
  wm: f64*;     // 2L + 1
  wc: f64*;     // 2L + 1
  state: f64*;  // L
  cov: f64*;    // L * L
  qMat: f64*;   // L * L
  rMat: f64*;   // M * M
  sigmas: f64*; // (2L + 1) * L
  sqrtL: f64*;  // L * L

  static create(lDim: i32, mDim: i32, alpha: f64, beta: f64, kappa: f64): UkfFilter {
    let l: i32 = lDim if lDim > 0 else 1;
    let m: i32 = mDim if mDim > 0 else 1;
    let nSig: i32 = 2 * l + 1;
    let u: UkfFilter = 0 as UkfFilter;
    unsafe {
      u = alloc(sizeof(UkfFilter)) as UkfFilter;
      u.lDim = l;
      u.mDim = m;
      let lf: f64 = l as f64;
      u.lambda = alpha * alpha * (lf + kappa) - lf;
      let denom: f64 = lf + u.lambda;
      u.wm = alloc((nSig as usize) * 8usize) as f64*;
      u.wc = alloc((nSig as usize) * 8usize) as f64*;
      u.wm[0] = u.lambda / denom;
      u.wc[0] = u.wm[0] + (1.0 - alpha * alpha + beta);
      let w: f64 = 0.5 / denom;
      for (let i: i32 = 1; i < nSig; i += 1) {
        u.wm[i] = w;
        u.wc[i] = w;
      }
      u.state = alloc((l as usize) * 8usize) as f64*;
      u.cov = alloc(((l * l) as usize) * 8usize) as f64*;
      u.qMat = alloc(((l * l) as usize) * 8usize) as f64*;
      u.rMat = alloc(((m * m) as usize) * 8usize) as f64*;
      u.sigmas = alloc(((nSig * l) as usize) * 8usize) as f64*;
      u.sqrtL = alloc(((l * l) as usize) * 8usize) as f64*;
      for (let i: i32 = 0; i < l; i += 1) u.state[i] = 0.0;
      for (let i: i32 = 0; i < l * l; i += 1) {
        u.cov[i] = 0.0;
        u.qMat[i] = 0.0;
        u.sqrtL[i] = 0.0;
      }
      for (let i: i32 = 0; i < m * m; i += 1) u.rMat[i] = 0.0;
      for (let i: i32 = 0; i < l; i += 1) {
        u.cov[i * l + i] = 1.0;
        u.qMat[i * l + i] = 1.0e-4;
      }
      for (let i: i32 = 0; i < m; i += 1) u.rMat[i * m + i] = 1.0e-2;
    }
    return u;
  }

  generateSigmas(): bool {
    return ukfGenSigmasKernel(this);
  }

  @alloc(ManualScratch)
  measurementUpdate(xSig: f64*, ySig: f64*, yMeas: f64*): bool {
    let savedPos: usize = scratchMark();
    let ok: bool = false;
    unsafe {
      let l: i32 = this.lDim;
      let m: i32 = this.mDim;
      let yMean: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
      let pYy: f64* = scratchAlloc(((m * m) as usize) * 8usize) as f64*;
      let pXy: f64* = scratchAlloc(((l * m) as usize) * 8usize) as f64*;
      let kGain: f64* = scratchAlloc(((l * m) as usize) * 8usize) as f64*;
      let rhs: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
      let sol: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
      let pyyCopy: f64* = scratchAlloc(((m * m) as usize) * 8usize) as f64*;
      ok = ukfMeasUpdateKernel(this, xSig, ySig, yMeas, yMean, pYy, pXy, kGain, rhs, sol, pyyCopy);
    }
    scratchReset(savedPos);
    return ok;
  }
}

export function ukfGenSigmasKernel(u: UkfFilter): bool {
  let l: i32 = u.lDim;
  unsafe {
    if (!choleskyDecompose(u.cov, u.sqrtL, l as isize)) return false;
    let scaleVal: f64 = (l as f64) + u.lambda;
    if (scaleVal <= 0.0) return false;
    let scale: f64 = sqrt(scaleVal);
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
}

export function ukfMeasUpdateKernel(
  u: UkfFilter,
  xSig: f64*,
  ySig: f64*,
  yMeas: f64*,
  yMean: f64*,
  pYy: f64*,
  pXy: f64*,
  kGain: f64*,
  rhs: f64*,
  sol: f64*,
  pyyCopy: f64*
): bool {
  let l: i32 = u.lDim;
  let m: i32 = u.mDim;
  let nSig: i32 = 2 * l + 1;
  unsafe {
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
        for (let i2: i32 = 0; i2 < l; i2 += 1) {
          u.cov[i * l + i2] += w * dxi * (xSig[k * l + i2] - u.state[i2]);
        }
        for (let j: i32 = 0; j < m; j += 1) {
          pXy[i * m + j] += w * dxi * (ySig[k * m + j] - yMean[j]);
        }
      }
      for (let j: i32 = 0; j < m; j += 1) {
        let dyj: f64 = ySig[k * m + j] - yMean[j];
        for (let j2: i32 = 0; j2 < m; j2 += 1) {
          pYy[j * m + j2] += w * dyj * (ySig[k * m + j2] - yMean[j2]);
        }
      }
    }

    for (let i: i32 = 0; i < l; i += 1) {
      for (let idx: i32 = 0; idx < m * m; idx += 1) pyyCopy[idx] = pYy[idx];
      for (let j: i32 = 0; j < m; j += 1) rhs[j] = pXy[i * m + j];
      if (!luSolveInPlace(pyyCopy, rhs, sol, m as isize)) return false;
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
          for (let j2: i32 = 0; j2 < m; j2 += 1) {
            sub += kGain[i * m + j] * pYy[j * m + j2] * kGain[i2 * m + j2];
          }
        }
        u.cov[i * l + i2] -= sub;
      }
    }
    return true;
  }
}

export function mheWindowLoss(
  nTimes: i32,
  nCh: i32,
  nParams: i32,
  predTraj: f64*,
  measTraj: f64*,
  theta: f64*,
  priors: f64*,
  regWeights: f64*,
  regLambda: f64
): f64 {
  unsafe {
    let loss: f64 = 0.0;
    let totalMeas: i32 = nTimes * nCh;
    for (let i: i32 = 0; i < totalMeas; i += 1) {
      let d: f64 = predTraj[i] - measTraj[i];
      loss += d * d;
    }
    if (totalMeas > 0) loss /= totalMeas as f64;
    for (let p: i32 = 0; p < nParams; p += 1) {
      let dp: f64 = theta[p] - priors[p];
      loss += regLambda * regWeights[p] * dp * dp;
    }
    return loss;
  }
}

// ============================================================================
// 7. CUSUM & Page-Hinkley Drift Detector + RUL Prognostics
// ============================================================================

export class DriftDetector {
  numChannels: i32;
  expectedMean: f64*;
  expectedStd: f64*;
  minShift: f64*;
  threshold: f64*;
  sPos: f64*;
  sNeg: f64*;
  phSum: f64*;
  phMin: f64*;
  count: i32*;
  sumRes: f64*;

  static create(numChannels: i32, defaultStd: f64, defaultThreshold: f64): DriftDetector {
    let nc: i32 = numChannels if numChannels > 0 else 1;
    let d: DriftDetector = 0 as DriftDetector;
    unsafe {
      d = alloc(sizeof(DriftDetector)) as DriftDetector;
      d.numChannels = nc;
      d.expectedMean = alloc((nc as usize) * 8usize) as f64*;
      d.expectedStd = alloc((nc as usize) * 8usize) as f64*;
      d.minShift = alloc((nc as usize) * 8usize) as f64*;
      d.threshold = alloc((nc as usize) * 8usize) as f64*;
      d.sPos = alloc((nc as usize) * 8usize) as f64*;
      d.sNeg = alloc((nc as usize) * 8usize) as f64*;
      d.phSum = alloc((nc as usize) * 8usize) as f64*;
      d.phMin = alloc((nc as usize) * 8usize) as f64*;
      d.count = alloc((nc as usize) * 4usize) as i32*;
      d.sumRes = alloc((nc as usize) * 8usize) as f64*;
      for (let c: i32 = 0; c < nc; c += 1) {
        d.expectedMean[c] = 0.0;
        d.expectedStd[c] = defaultStd if defaultStd > 0.0 else 1.0;
        d.minShift[c] = 1.5 * d.expectedStd[c];
        d.threshold[c] = defaultThreshold if defaultThreshold > 0.0 else 5.0;
        d.sPos[c] = 0.0;
        d.sNeg[c] = 0.0;
        d.phSum[c] = 0.0;
        d.phMin[c] = 0.0;
        d.count[c] = 0;
        d.sumRes[c] = 0.0;
      }
    }
    return d;
  }

  updateCusum(residuals: f64*, outTriggerChannel: i32*): DriftSeverity {
    return cusumUpdateKernel(this, residuals, outTriggerChannel);
  }

  updatePageHinkley(channel: ChannelId, val: f64, delta: f64, lambda: f64): bool {
    return pageHinkleyKernel(this, channel as i32, val, delta, lambda);
  }

  reset(): void {
    unsafe {
      for (let c: i32 = 0; c < this.numChannels; c += 1) {
        this.sPos[c] = 0.0;
        this.sNeg[c] = 0.0;
        this.phSum[c] = 0.0;
        this.phMin[c] = 0.0;
        this.count[c] = 0;
        this.sumRes[c] = 0.0;
      }
    }
  }
}

export function cusumUpdateKernel(
  d: DriftDetector,
  residuals: f64*,
  outTriggerChannel: i32*
): DriftSeverity {
  unsafe {
    let maxRatio: f64 = 0.0;
    let trigCh: i32 = -1;
    for (let c: i32 = 0; c < d.numChannels; c += 1) {
      let r: f64 = residuals[c];
      let std: f64 = d.expectedStd[c];
      let slack: f64 = d.minShift[c] / (2.0 * std);
      let z: f64 = (r - d.expectedMean[c]) / std;
      let sp: f64 = d.sPos[c] + z - slack;
      let sn: f64 = d.sNeg[c] - z - slack;
      d.sPos[c] = sp if sp > 0.0 else 0.0;
      d.sNeg[c] = sn if sn > 0.0 else 0.0;
      d.count[c] += 1;
      d.sumRes[c] += r;
      let score: f64 = d.sPos[c] if d.sPos[c] > d.sNeg[c] else d.sNeg[c];
      let th: f64 = d.threshold[c];
      if (score >= th) {
        let ratio: f64 = score / th;
        if (ratio > maxRatio) {
          maxRatio = ratio;
          trigCh = c;
        }
      }
    }
    if ((outTriggerChannel as usize) != 0) outTriggerChannel[0] = trigCh;
    if (trigCh < 0) return DriftSeverity.None;
    if (maxRatio >= 3.0) return DriftSeverity.Critical;
    if (maxRatio >= 2.0) return DriftSeverity.High;
    if (maxRatio >= 1.3) return DriftSeverity.Medium;
    return DriftSeverity.Low;
  }
}

export function pageHinkleyKernel(
  d: DriftDetector,
  c: i32,
  val: f64,
  delta: f64,
  lambda: f64
): bool {
  unsafe {
    d.count[c] += 1;
    d.sumRes[c] += val;
    let mean: f64 = d.sumRes[c] / (d.count[c] as f64);
    d.phSum[c] += val - mean - delta;
    if (d.phSum[c] < d.phMin[c]) d.phMin[c] = d.phSum[c];
    return (d.phSum[c] - d.phMin[c]) > lambda;
  }
}

export struct RulForecast {
  currentDamage: f64;
  healthScore: f64;
  rulP50: f64;
  rulP10: f64;
  rulP90: f64;
}

export class RulPredictor {
  law: DamageLaw;
  criticalDamage: f64;
  rateConstant: f64;
  activationEnergy: f64;
  boltzmannScale: f64;
  exponent: f64;

  static create(
    law: DamageLaw,
    criticalDamage: f64,
    rateConstant: f64,
    activationEnergy: f64,
    boltzmannScale: f64,
    exponent: f64
  ): RulPredictor {
    let r: RulPredictor = 0 as RulPredictor;
    unsafe {
      r = alloc(sizeof(RulPredictor)) as RulPredictor;
      r.law = law;
      r.criticalDamage = criticalDamage;
      r.rateConstant = rateConstant;
      r.activationEnergy = activationEnergy;
      r.boltzmannScale = boltzmannScale;
      r.exponent = exponent;
    }
    return r;
  }

  computeDamageRate(stress: f64): f64 {
    return rulRateKernel(this, stress);
  }

  predictRul(currentDamage: f64, dutyStress: f64, uncertaintyStd: f64): RulForecast {
    return rulPredictKernel(this, currentDamage, dutyStress, uncertaintyStd);
  }
}

export function rulRateKernel(r: RulPredictor, stress: f64): f64 {
  if (r.law == DamageLaw.Arrhenius) {
    let tK: f64 = stress if stress > 10.0 else 10.0;
    let arg: f64 = -r.activationEnergy / (r.boltzmannScale * tK);
    if (arg < -80.0) arg = -80.0;
    if (arg > 80.0) arg = 80.0;
    return r.rateConstant * exp(arg);
  }
  if (r.law == DamageLaw.FatigueMiner) {
    let s: f64 = stress if stress > 0.0 else 0.0;
    return r.rateConstant * pow(s, r.exponent);
  }
  let s: f64 = stress if stress > 0.0 else 0.0;
  return r.rateConstant * s;
}

export function rulPredictKernel(
  r: RulPredictor,
  currentDamage: f64,
  dutyStress: f64,
  uncertaintyStd: f64
): RulForecast {
  let dCrit: f64 = r.criticalDamage if r.criticalDamage > 0.0 else 1.0;
  let rem: f64 = dCrit - currentDamage;
  if (rem < 0.0) rem = 0.0;
  let health: f64 = (1.0 - currentDamage / dCrit) * 100.0;
  if (health < 0.0) health = 0.0;
  if (health > 100.0) health = 100.0;
  let rate: f64 = rulRateKernel(r, dutyStress);
  if (rate <= 1.0e-15 || rem <= 0.0) {
    let val: f64 = 0.0 if rem <= 0.0 else 1.0e300;
    return RulForecast {
      currentDamage: currentDamage,
      healthScore: 0.0 if rem <= 0.0 else health,
      rulP50: val,
      rulP10: val,
      rulP90: val,
    };
  }
  let nom: f64 = rem / rate;
  let p10: f64 = nom * exp(-1.28155 * uncertaintyStd);
  let p90: f64 = nom * exp(1.28155 * uncertaintyStd);
  return RulForecast {
    currentDamage: currentDamage,
    healthScore: health,
    rulP50: nom,
    rulP10: p10,
    rulP90: p90,
  };
}

// ============================================================================
// 8. Thin SVD, N4SID Subspace ID, Vector Fitting, IRKA MOR, & PALC
// ============================================================================

// Thin SVD A (m x n, m >= n) -> U (m x n), S (n), V (n x n) via `math/dense::svdDecompose`.
@alloc(ManualScratch)
export function svdThinJacobi(
  m: i32,
  n: i32,
  aMat: f64*,
  uOut: f64*,
  sOut: f64*,
  vOut: f64*
): void {
  if (m <= 0 || n <= 0 || m < n) return;
  let savedPos: usize = scratchMark();
  unsafe {
    let vtWork: f64* = scratchAlloc(((n * n) as usize) * 8usize) as f64*;
    let work: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
    let _ok: bool = svdDecompose(aMat, uOut, sOut, vtWork, work, m as isize, n as isize, 64);
    let _ignore = _ok;
    for (let r: i32 = 0; r < n; r += 1) {
      for (let c: i32 = 0; c < n; c += 1) {
        vOut[r * n + c] = vtWork[c * n + r];
      }
    }
  }
  scratchReset(savedPos);
}

function gemmLocalF64(
  rows: i32,
  cols: i32,
  inner: i32,
  alpha: f64,
  a: f64*,
  b: f64*,
  beta: f64,
  c: f64*
): void {
  unsafe {
    for (let i: i32 = 0; i < rows; i += 1) {
      for (let j: i32 = 0; j < cols; j += 1) {
        let acc: f64 = 0.0;
        for (let k: i32 = 0; k < inner; k += 1) {
          acc += a[i * inner + k] * b[k * cols + j];
        }
        let prev: f64 = 0.0 if beta == 0.0 else beta * c[i * cols + j];
        c[i * cols + j] = prev + alpha * acc;
      }
    }
  }
}

// Simplified N4SID Subspace ID from Hankel matrix Y_f (rowDim x jCols) -> (A: r x r, C: p x r).
@alloc(ManualScratch)
export function identifySubspaceN4sid(
  nOutputs: i32,
  pDim: i32,
  order: i32,
  outputsFlat: f64*, // nOutputs * pDim
  outA: f64*,        // order * order
  outC: f64*         // pDim * order
): bool {
  let iRows: i32 = order + 2;
  let jCols: i32 = nOutputs - 2 * iRows + 1;
  let rowDim: i32 = iRows * pDim;
  if (jCols < order) return false;
  let savedPos: usize = scratchMark();
  let ok: bool = false;
  unsafe {
    let kMin: i32 = rowDim if rowDim < jCols else jCols;
    let yf: f64* = scratchAlloc(((rowDim * jCols) as usize) * 8usize) as f64*;
    for (let blk: i32 = 0; blk < iRows; blk += 1) {
      for (let col: i32 = 0; col < jCols; col += 1) {
        let tIdx: i32 = iRows + blk + col;
        for (let oi: i32 = 0; oi < pDim; oi += 1) {
          yf[(blk * pDim + oi) * jCols + col] = outputsFlat[tIdx * pDim + oi];
        }
      }
    }
    let uMat: f64* = scratchAlloc(((rowDim * kMin) as usize) * 8usize) as f64*;
    let sVec: f64* = scratchAlloc((kMin as usize) * 8usize) as f64*;
    let vMat: f64* = scratchAlloc(((jCols * kMin) as usize) * 8usize) as f64*;
    if (rowDim >= jCols) {
      svdThinJacobi(rowDim, jCols, yf, uMat, sVec, vMat);
    } else {
      let yfT: f64* = scratchAlloc(((jCols * rowDim) as usize) * 8usize) as f64*;
      for (let r: i32 = 0; r < rowDim; r += 1) {
        for (let c: i32 = 0; c < jCols; c += 1) {
          yfT[c * rowDim + r] = yf[r * jCols + c];
        }
      }
      svdThinJacobi(jCols, rowDim, yfT, vMat, sVec, uMat);
    }
    let rOrd: i32 = order if order < kMin else kMin;
    let oi: f64* = scratchAlloc(((rowDim * rOrd) as usize) * 8usize) as f64*;
    for (let r: i32 = 0; r < rowDim; r += 1) {
      for (let c: i32 = 0; c < rOrd; c += 1) {
        let sv: f64 = sVec[c] if sVec[c] > 0.0 else 0.0;
        oi[r * rOrd + c] = uMat[r * kMin + c] * sqrt(sv);
      }
    }
    for (let r: i32 = 0; r < pDim * rOrd; r += 1) outC[r] = oi[r];

    let shiftRows: i32 = (iRows - 1) * pDim;
    let oUp: f64* = oi;
    let oDown: f64* = ((oi as usize) + (((pDim * rOrd) as usize) * 8usize)) as f64*;
    let uUp: f64* = scratchAlloc(((shiftRows * rOrd) as usize) * 8usize) as f64*;
    let sUp: f64* = scratchAlloc((rOrd as usize) * 8usize) as f64*;
    let vUp: f64* = scratchAlloc(((rOrd * rOrd) as usize) * 8usize) as f64*;
    svdThinJacobi(shiftRows, rOrd, oUp, uUp, sUp, vUp);

    let utOdown: f64* = scratchAlloc(((rOrd * rOrd) as usize) * 8usize) as f64*;
    for (let i: i32 = 0; i < rOrd; i += 1) {
      for (let j: i32 = 0; j < rOrd; j += 1) {
        let acc: f64 = 0.0;
        for (let row: i32 = 0; row < shiftRows; row += 1) {
          acc += uUp[row * rOrd + i] * oDown[row * rOrd + j];
        }
        let invS: f64 = (1.0 / sUp[i]) if sUp[i] > 1.0e-12 else 0.0;
        utOdown[i * rOrd + j] = invS * acc;
      }
    }
    gemmLocalF64(rOrd, rOrd, rOrd, 1.0, vUp, utOdown, 0.0, outA);
    ok = true;
  }
  scratchReset(savedPos);
  return ok;
}

export class VectorFitModel {
  order: i32;
  d: f64;
  rmsError: f64;
  maxMagnitude: f64;
  poles: f64*;
  residues: f64*;

  static create(order: i32): VectorFitModel {
    let ord: i32 = order if order > 0 else 1;
    let vf: VectorFitModel = 0 as VectorFitModel;
    unsafe {
      vf = alloc(sizeof(VectorFitModel)) as VectorFitModel;
      vf.order = ord;
      vf.d = 0.0;
      vf.rmsError = 0.0;
      vf.maxMagnitude = 0.0;
      vf.poles = alloc((ord as usize) * 8usize) as f64*;
      vf.residues = alloc((ord as usize) * 8usize) as f64*;
      for (let k: i32 = 0; k < ord; k += 1) {
        vf.poles[k] = 0.0;
        vf.residues[k] = 0.0;
      }
    }
    return vf;
  }

  evalResponse(omega: f64, outRe: f64*, outIm: f64*): void {
    unsafe {
      let re: f64 = this.d;
      let im: f64 = 0.0;
      for (let k: i32 = 0; k < this.order; k += 1) {
        let p: f64 = this.poles[k];
        let r: f64 = this.residues[k];
        let denom: f64 = p * p + omega * omega + 1.0e-30;
        re += (r * -p) / denom;
        im += (r * -omega) / denom;
      }
      outRe[0] = re;
      outIm[0] = im;
    }
  }

  @alloc(ManualScratch)
  fit(
    nFreq: i32,
    freqsHz: f64*,
    respRe: f64*,
    respIm: f64*,
    maxIter: i32,
    enforcePassivity: bool
  ): bool {
    let savedPos: usize = scratchMark();
    let ok: bool = false;
    unsafe {
      let ord: i32 = this.order;
      let m: i32 = 2 * ord + 1;
      let omegas: f64* = scratchAlloc((nFreq as usize) * 8usize) as f64*;
      let ata: f64* = scratchAlloc(((m * m) as usize) * 8usize) as f64*;
      let atb: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
      let rowRe: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
      let rowIm: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
      let sol: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
      ok = vectorFitKernel(
        this, nFreq, freqsHz, respRe, respIm, maxIter, enforcePassivity,
        omegas, ata, atb, rowRe, rowIm, sol
      );
    }
    scratchReset(savedPos);
    return ok;
  }
}

export function vectorFitKernel(
  vf: VectorFitModel,
  nFreq: i32,
  freqsHz: f64*,
  respRe: f64*,
  respIm: f64*,
  maxIter: i32,
  enforcePassivity: bool,
  omegas: f64*,
  ata: f64*,
  atb: f64*,
  rowRe: f64*,
  rowIm: f64*,
  sol: f64*
): bool {
  let ord: i32 = vf.order;
  unsafe {
    let fMin: f64 = 1.0e300;
    let fMax: f64 = 0.0;
    for (let i: i32 = 0; i < nFreq; i += 1) {
      let f: f64 = freqsHz[i] if freqsHz[i] > 1.0e-3 else 1.0e-3;
      omegas[i] = TAU * f;
      if (f < fMin) fMin = f;
      if (f > fMax) fMax = f;
    }
    let logMin: f64 = log10(fMin if fMin > 1.0e-3 else 1.0e-3);
    let logMax: f64 = log10(fMax if fMax > fMin * 10.0 else fMin * 10.0);
    for (let k: i32 = 0; k < ord; k += 1) {
      let frac: f64 = 0.5 if ord == 1 else (k as f64) / ((ord - 1) as f64);
      vf.poles[k] = -TAU * pow(10.0, logMin + frac * (logMax - logMin));
    }

    let m: i32 = 2 * ord + 1;
    for (let iter: i32 = 0; iter < maxIter; iter += 1) {
      for (let r: i32 = 0; r < m; r += 1) {
        atb[r] = 0.0;
        for (let c: i32 = 0; c < m; c += 1) ata[r * m + c] = 1.0e-10 if r == c else 0.0;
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
      if (!luSolveInPlace(ata, atb, sol, m as isize)) return false;
      let maxShift: f64 = 0.0;
      for (let k: i32 = 0; k < ord; k += 1) {
        let nextP: f64 = vf.poles[k] - 0.5 * sol[ord + 1 + k];
        if (nextP >= -1.0e-6) nextP = -abs(nextP) - 1.0e-3;
        let sh: f64 = abs(nextP - vf.poles[k]) / (abs(vf.poles[k]) + 1.0);
        if (sh > maxShift) maxShift = sh;
        vf.poles[k] = nextP;
      }
      if (maxShift < 1.0e-4) break;
    }

    let mRes: i32 = ord + 1;
    for (let r: i32 = 0; r < mRes; r += 1) {
      atb[r] = 0.0;
      for (let c: i32 = 0; c < mRes; c += 1) ata[r * mRes + c] = 1.0e-12 if r == c else 0.0;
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
        for (let c: i32 = 0; c < mRes; c += 1) {
          ata[r * mRes + c] += rowRe[r] * rowRe[c] + rowIm[r] * rowIm[c];
        }
      }
    }
    if (!luSolveInPlace(ata, atb, sol, mRes as isize)) return false;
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
      let mag: f64 = sqrt(re * re + im * im);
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
    vf.rmsError = sqrt(err2 / (nFreq as f64));
    return true;
  }
}

// IRKA (Iterative Rational Krylov Algorithm) for SISO LTI (A, b, c) -> (Ar, Br, Cr).
@alloc(ManualScratch)
export function runIrkaMor(
  n: i32,
  targetOrder: i32,
  aMat: f64*,
  bVec: f64*,
  cVec: f64*,
  maxIter: i32,
  tol: f64,
  outAr: f64*,
  outBr: f64*,
  outCr: f64*
): bool {
  let r: i32 = targetOrder if targetOrder < n else n;
  if (r <= 0 || n <= 0) return false;
  let converged: bool = false;
  let savedPos: usize = scratchMark();
  unsafe {
    let shifts: f64* = scratchAlloc((r as usize) * 8usize) as f64*;
    let vRaw: f64* = scratchAlloc(((n * r) as usize) * 8usize) as f64*;
    let wRaw: f64* = scratchAlloc(((n * r) as usize) * 8usize) as f64*;
    let qFull: f64* = scratchAlloc(((n * n) as usize) * 8usize) as f64*;
    let rMat: f64* = scratchAlloc(((n * r) as usize) * 8usize) as f64*;
    let qrWork: f64* = scratchAlloc((n as usize) * 8usize) as f64*;
    let vQ: f64* = scratchAlloc(((n * r) as usize) * 8usize) as f64*;
    let wQ: f64* = scratchAlloc(((n * r) as usize) * 8usize) as f64*;
    let sIminusA: f64* = scratchAlloc(((n * n) as usize) * 8usize) as f64*;
    let sIminusAT: f64* = scratchAlloc(((n * n) as usize) * 8usize) as f64*;
    let rhsB: f64* = scratchAlloc((n as usize) * 8usize) as f64*;
    let rhsC: f64* = scratchAlloc((n as usize) * 8usize) as f64*;
    let vk: f64* = scratchAlloc((n as usize) * 8usize) as f64*;
    let wk: f64* = scratchAlloc((n as usize) * 8usize) as f64*;
    let wtv: f64* = scratchAlloc(((r * r) as usize) * 8usize) as f64*;
    let wtvCopy: f64* = scratchAlloc(((r * r) as usize) * 8usize) as f64*;
    let wtvInv: f64* = scratchAlloc(((r * r) as usize) * 8usize) as f64*;
    let rhsR: f64* = scratchAlloc((r as usize) * 8usize) as f64*;
    let colR: f64* = scratchAlloc((r as usize) * 8usize) as f64*;
    let wBiorthT: f64* = scratchAlloc(((r * n) as usize) * 8usize) as f64*;
    let avMat: f64* = scratchAlloc(((n * r) as usize) * 8usize) as f64*;

    for (let k: i32 = 0; k < r; k += 1) {
      let frac: f64 = ((k as f64) / ((r - 1) as f64)) if r > 1 else 0.0;
      shifts[k] = pow(10.0, -0.5 + frac * 2.0);
    }

    for (let iter: i32 = 0; iter < maxIter; iter += 1) {
      let stepOk: bool = true;
      for (let k: i32 = 0; k < r; k += 1) {
        let s: f64 = shifts[k];
        for (let i: i32 = 0; i < n; i += 1) {
          rhsB[i] = bVec[i];
          rhsC[i] = cVec[i];
          for (let j: i32 = 0; j < n; j += 1) {
            let d: f64 = s if i == j else 0.0;
            sIminusA[i * n + j] = d - aMat[i * n + j];
            sIminusAT[i * n + j] = d - aMat[j * n + i];
          }
        }
        if (!luSolveInPlace(sIminusA, rhsB, vk, n as isize)) {
          stepOk = false;
          break;
        }
        if (!luSolveInPlace(sIminusAT, rhsC, wk, n as isize)) {
          stepOk = false;
          break;
        }
        for (let i: i32 = 0; i < n; i += 1) {
          vRaw[i * r + k] = vk[i];
          wRaw[i * r + k] = wk[i];
        }
      }
      if (!stepOk) break;

      if (!qrDecompose(vRaw, qFull, rMat, qrWork, n as isize, r as isize)) break;
      for (let row: i32 = 0; row < n; row += 1) {
        for (let col: i32 = 0; col < r; col += 1) vQ[row * r + col] = qFull[row * n + col];
      }
      if (!qrDecompose(wRaw, qFull, rMat, qrWork, n as isize, r as isize)) break;
      for (let row: i32 = 0; row < n; row += 1) {
        for (let col: i32 = 0; col < r; col += 1) wQ[row * r + col] = qFull[row * n + col];
      }

      for (let i: i32 = 0; i < r; i += 1) {
        for (let j: i32 = 0; j < r; j += 1) {
          let acc: f64 = 0.0;
          for (let row: i32 = 0; row < n; row += 1) acc += wQ[row * r + i] * vQ[row * r + j];
          wtv[i * r + j] = acc;
        }
      }
      let invOk: bool = true;
      for (let j: i32 = 0; j < r; j += 1) {
        for (let idx: i32 = 0; idx < r * r; idx += 1) wtvCopy[idx] = wtv[idx];
        for (let i: i32 = 0; i < r; i += 1) rhsR[i] = 1.0 if i == j else 0.0;
        if (!luSolveInPlace(wtvCopy, rhsR, colR, r as isize)) {
          invOk = false;
          break;
        }
        for (let i: i32 = 0; i < r; i += 1) wtvInv[i * r + j] = colR[i];
      }
      if (!invOk) break;

      for (let i: i32 = 0; i < r; i += 1) {
        for (let j: i32 = 0; j < n; j += 1) {
          let acc: f64 = 0.0;
          for (let k: i32 = 0; k < r; k += 1) acc += wtvInv[i * r + k] * wQ[j * r + k];
          wBiorthT[i * n + j] = acc;
        }
      }

      gemmLocalF64(n, r, n, 1.0, aMat, vQ, 0.0, avMat);
      gemmLocalF64(r, r, n, 1.0, wBiorthT, avMat, 0.0, outAr);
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
        let diff: f64 = abs(nextS - shifts[k]) / (abs(shifts[k]) + 1.0e-6);
        if (diff > maxDiff) maxDiff = diff;
        shifts[k] = nextS;
      }
      if (maxDiff < tol) {
        converged = true;
        break;
      }
    }
  }
  scratchReset(savedPos);
  return converged;
}

// ============================================================================
// 9. Pseudo-Arclength Continuation (PALC) Bordered Solver & Tangent
// ============================================================================

@alloc(ManualScratch)
export function palcBorderedSolve(
  n: i32,
  jx: f64*,   // n * n
  jp: f64*,   // n
  tx: f64*,   // n
  tp: f64,
  fRes: f64*, // n
  arcRes: f64,
  outDeltaX: f64*, // n
  outDeltaP: f64*  // 1
): bool {
  let m: i32 = n + 1;
  let ok: bool = false;
  let savedPos: usize = scratchMark();
  unsafe {
    let bMat: f64* = scratchAlloc(((m * m) as usize) * 8usize) as f64*;
    let rhs: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
    let sol: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) bMat[i * m + j] = jx[i * n + j];
      bMat[i * m + n] = jp[i];
      rhs[i] = -fRes[i];
    }
    for (let j: i32 = 0; j < n; j += 1) bMat[n * m + j] = tx[j];
    bMat[n * m + n] = tp;
    rhs[n] = -arcRes;
    if (luSolveInPlace(bMat, rhs, sol, m as isize)) {
      for (let i: i32 = 0; i < n; i += 1) outDeltaX[i] = sol[i];
      outDeltaP[0] = sol[n];
      ok = true;
    }
  }
  scratchReset(savedPos);
  return ok;
}

@alloc(ManualScratch)
export function palcComputeUnitTangent(
  n: i32,
  jx: f64*,
  jp: f64*,
  prevTx: f64*,
  prevTp: f64,
  outTx: f64*,
  outTp: f64*
): bool {
  let ok: bool = false;
  let savedPos: usize = scratchMark();
  unsafe {
    let m: i32 = n + 1;
    let bMat: f64* = scratchAlloc(((m * m) as usize) * 8usize) as f64*;
    let rhs: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
    let sol: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) bMat[i * m + j] = jx[i * n + j];
      bMat[i * m + n] = jp[i];
      rhs[i] = 0.0;
    }
    for (let j: i32 = 0; j < n; j += 1) bMat[n * m + j] = prevTx[j];
    bMat[n * m + n] = prevTp;
    rhs[n] = 1.0;
    if (luSolveInPlace(bMat, rhs, sol, m as isize)) {
      let nSq: f64 = sol[n] * sol[n];
      for (let i: i32 = 0; i < n; i += 1) nSq += sol[i] * sol[i];
      let invN: f64 = 1.0 / sqrt(nSq if nSq > 1.0e-30 else 1.0);
      for (let i: i32 = 0; i < n; i += 1) outTx[i] = sol[i] * invN;
      outTp[0] = sol[n] * invN;
      ok = true;
    }
  }
  scratchReset(savedPos);
  return ok;
}
