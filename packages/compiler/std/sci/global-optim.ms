// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Global, Multi-Objective, Bound-Constrained & Game-Theoretic Optimizers:
// - CMA-ES (Hansen 2016): CSA + rank-1/rank-mu covariance adaptation + Jacobi eigen
// - NSGA-II (Deb et al. 2002): Fast non-dominated sort + crowding distance + SBX/mutation
// - Self-Adaptive Differential Evolution (jDE, Brest et al. 2006)
// - Particle Swarm Optimization (Clerc-Kennedy constriction & inertia)
// - L-BFGS-B (Byrd-Lu-Nocedal-Zhu 1995): active-set + two-loop recursion
// - Bimatrix Nash Equilibrium solver (pure + mixed support enumeration)

import { ScratchPool } from "../alloc/scratch-pool";
import { dotF64, luFactorF64, luSolveF64 } from "../linalg/linalg";
import { cosF64, expF64, fabs, fmax, fmin, logF64, MATH_TWO_PI, powF64, sqrtF64 } from "../math/elementary";

export newtype AgentId = i32;

export enum OptimAlgo {
  CmaEs = 0,
  Nsga2 = 1,
  DifferentialEvolution = 2,
  Pso = 3,
  Lbfgsb = 4,
  NashBimatrix = 5
}

export enum DeStrategy {
  Rand1Bin = 0,
  Best1Bin = 1,
  CurrentToBest1 = 2
}

export struct OptimOutcome {
  algo: OptimAlgo;
  converged: bool;
  iterations: i32;
  evaluations: i32;
  bestFitness: f64;
  bestX: ptr<f64>;
}

// ============================================================================
// Deterministic @no_gc PCG32 PRNG (mutated in-place via ptr<OptimRng>)
// ============================================================================

export struct OptimRng {
  state: i64;
  inc: i64;

  fn seed(self: ptr<OptimRng>, seedVal: i64, seq: i64): void {
    rngInitKernel(self, seedVal, seq);
  }

  fn nextU32(self: ptr<OptimRng>): u32 {
    return rngNextU32Kernel(self);
  }

  fn uniform(self: ptr<OptimRng>): f64 {
    return rngUniformKernel(self);
  }

  fn normal(self: ptr<OptimRng>): f64 {
    return rngNormalKernel(self);
  }

  fn bounded(self: ptr<OptimRng>, bound: i32): i32 {
    return rngBoundedKernel(self, bound);
  }
}

@no_gc
export fn rngNextU32Kernel(p: ptr<OptimRng>): u32 {
  let oldstate: i64 = p.state;
  p.state = oldstate * (6364136223846793005 as i64) + p.inc;
  let xorshifted: u32 = ((((oldstate >> (18 as i64)) ^ oldstate) >> (27 as i64)) & (0xFFFFFFFF as i64)) as u32;
  let rot: u32 = ((oldstate >> (59 as i64)) & (31 as i64)) as u32;
  return (xorshifted >> rot) | (xorshifted << (((0 as u32) - rot) & (31 as u32)));
}

@no_gc
export fn rngInitKernel(p: ptr<OptimRng>, seedVal: i64, seq: i64): void {
  p.state = 0 as i64;
  p.inc = (seq << (1 as i64)) | (1 as i64);
  rngNextU32Kernel(p);
  p.state = p.state + seedVal;
  rngNextU32Kernel(p);
}

@no_gc
export fn rngUniformKernel(p: ptr<OptimRng>): f64 {
  let a: u32 = rngNextU32Kernel(p) >> (5 as u32);
  let b: u32 = rngNextU32Kernel(p) >> (6 as u32);
  return ((a as f64) * 67108864.0 + (b as f64)) * (1.0 / 9007199254740992.0);
}

@no_gc
export fn rngNormalKernel(p: ptr<OptimRng>): f64 {
  let u1: f64 = rngUniformKernel(p);
  if (u1 < 1.0e-15) u1 = 1.0e-15;
  let u2: f64 = rngUniformKernel(p);
  return sqrtF64(-2.0 * logF64(u1)) * cosF64(MATH_TWO_PI * u2);
}

@no_gc
export fn rngBoundedKernel(p: ptr<OptimRng>, bound: i32): i32 {
  if (bound <= 1) return 0;
  let b: u32 = bound as u32;
  let threshold: u32 = ((0 as u32) - b) % b;
  while (true) {
    let r: u32 = rngNextU32Kernel(p);
    if (r >= threshold) return (r % b) as i32;
  }
  return 0;
}

// ============================================================================
// 1. Symmetric Jacobi Eigendecomposition A = V * diag(d) * V^T (@no_gc)
// ============================================================================

@no_gc
export fn jacobiEigenSymmetricF64(
  n: i32,
  aIn: ptr<f64>,
  vOut: ptr<f64>,
  dOut: ptr<f64>,
  maxSweeps: i32,
  workA: ptr<f64>
): void {
  for (let i: i32 = 0; i < n * n; i += 1) {
    workA[i] = aIn[i];
    vOut[i] = 0.0;
  }
  for (let i: i32 = 0; i < n; i += 1) vOut[i * n + i] = 1.0;

  for (let sweep: i32 = 0; sweep < maxSweeps; sweep += 1) {
    let offSum: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = i + 1; j < n; j += 1) offSum += fabs(workA[i * n + j]);
    }
    if (offSum < 1.0e-14) break;

    for (let p: i32 = 0; p < n; p += 1) {
      for (let q: i32 = p + 1; q < n; q += 1) {
        let apq: f64 = workA[p * n + q];
        if (fabs(apq) < 1.0e-15) continue;
        let app: f64 = workA[p * n + p];
        let aqq: f64 = workA[q * n + q];
        let theta: f64 = (aqq - app) / (2.0 * apq);
        let sq: f64 = sqrtF64(theta * theta + 1.0);
        let t: f64 = theta >= 0.0 ? 1.0 / (theta + sq) : -1.0 / (-theta + sq);
        let c: f64 = 1.0 / sqrtF64(t * t + 1.0);
        let s: f64 = t * c;
        let tau: f64 = s / (1.0 + c);

        workA[p * n + p] = app - t * apq;
        workA[q * n + q] = aqq + t * apq;
        workA[p * n + q] = 0.0;
        workA[q * n + p] = 0.0;

        for (let r: i32 = 0; r < p; r += 1) {
          let arp: f64 = workA[r * n + p];
          let arq: f64 = workA[r * n + q];
          workA[r * n + p] = arp - s * (arq + tau * arp);
          workA[r * n + q] = arq + s * (arp - tau * arq);
        }
        for (let r: i32 = p + 1; r < q; r += 1) {
          let apr: f64 = workA[p * n + r];
          let arq: f64 = workA[r * n + q];
          workA[p * n + r] = apr - s * (arq + tau * apr);
          workA[r * n + q] = arq + s * (apr - tau * arq);
        }
        for (let r: i32 = q + 1; r < n; r += 1) {
          let apr: f64 = workA[p * n + r];
          let aqr: f64 = workA[q * n + r];
          workA[p * n + r] = apr - s * (aqr + tau * apr);
          workA[q * n + r] = aqr + s * (apr - tau * aqr);
        }
        for (let r: i32 = 0; r < n; r += 1) {
          let vrp: f64 = vOut[r * n + p];
          let vrq: f64 = vOut[r * n + q];
          vOut[r * n + p] = vrp - s * (vrq + tau * vrp);
          vOut[r * n + q] = vrq + s * (vrp - tau * vrq);
        }
      }
    }
  }
  for (let i: i32 = 0; i < n; i += 1) dOut[i] = workA[i * n + i];
}

// ============================================================================
// 2. CMA-ES (mu/mu_w, lambda) Ask/Tell Optimizer
// ============================================================================

export struct CmaEsState {
  n: i32;
  lambda: i32;
  mu: i32;
  gen: i32;
  sigma: f64;
  muEff: f64;
  cSigma: f64;
  dSigma: f64;
  cc: f64;
  c1: f64;
  cMu: f64;
  chiN: f64;
  bestFitness: f64;
  rng: ptr<OptimRng>;
  mean: ptr<f64>;
  pSigma: ptr<f64>;
  pC: ptr<f64>;
  cMat: ptr<f64>;    // n * n
  bMat: ptr<f64>;    // n * n
  dVec: ptr<f64>;    // n
  eigVals: ptr<f64>; // n
  weights: ptr<f64>; // mu
  popZ: ptr<f64>;    // lambda * n
  popY: ptr<f64>;    // lambda * n
  popX: ptr<f64>;    // lambda * n (clamped candidates)
  popPen: ptr<f64>;  // lambda
  popFit: ptr<f64>;  // lambda
  orderIdx: ptr<i32>; // lambda
  bestX: ptr<f64>;   // n
  lb: ptr<f64>;      // n
  ub: ptr<f64>;      // n
  workVec: ptr<f64>; // 4 * n
  workMat: ptr<f64>; // n * n

  fn create(
    pool: ptr<ScratchPool>,
    n: i32,
    lambdaIn: i32,
    lb: ptr<f64>,
    ub: ptr<f64>,
    x0: ptr<f64>,
    sigma0: f64,
    seedVal: i64
  ): ptr<CmaEsState> {
    let dim: i32 = n > 0 ? n : 1;
    let lam: i32 = lambdaIn > 3 ? lambdaIn : (4 + (3 * (logF64(dim as f64) as i32)));
    if (lam < 4) lam = 4;
    let mu: i32 = lam / 2;
    if (mu < 1) mu = 1;
    let st: ptr<CmaEsState> = pool.allocBytes(sizeof(CmaEsState) as i32) as ptr<CmaEsState>;
    st.n = dim;
    st.lambda = lam;
    st.mu = mu;
    st.gen = 0;
    st.bestFitness = 1.0e308;
    st.rng = pool.allocBytes(sizeof(OptimRng) as i32) as ptr<OptimRng>;
    st.mean = pool.allocF64(dim);
    st.pSigma = pool.allocF64(dim);
    st.pC = pool.allocF64(dim);
    st.cMat = pool.allocF64(dim * dim);
    st.bMat = pool.allocF64(dim * dim);
    st.dVec = pool.allocF64(dim);
    st.eigVals = pool.allocF64(dim);
    st.weights = pool.allocF64(mu);
    st.popZ = pool.allocF64(lam * dim);
    st.popY = pool.allocF64(lam * dim);
    st.popX = pool.allocF64(lam * dim);
    st.popPen = pool.allocF64(lam);
    st.popFit = pool.allocF64(lam);
    st.orderIdx = pool.allocI32(lam);
    st.bestX = pool.allocF64(dim);
    st.lb = pool.allocF64(dim);
    st.ub = pool.allocF64(dim);
    st.workVec = pool.allocF64(4 * dim);
    st.workMat = pool.allocF64(dim * dim);
    cmaEsInitKernel(st, lb, ub, x0, sigma0, seedVal);
    return st;
  }

  fn sampleGeneration(self: ptr<CmaEsState>): void {
    cmaEsSampleKernel(self);
  }

  fn tellGeneration(self: ptr<CmaEsState>, rawFitnesses: ptr<f64>): void {
    cmaEsTellKernel(self, rawFitnesses);
  }
}

@no_gc
export fn cmaEsInitKernel(
  st: ptr<CmaEsState>,
  lb: ptr<f64>,
  ub: ptr<f64>,
  x0: ptr<f64>,
  sigma0: f64,
  seedVal: i64
): void {
  let n: i32 = st.n;
  let mu: i32 = st.mu;
  rngInitKernel(st.rng, seedVal, 1 as i64);

  let wSum: f64 = 0.0;
  for (let i: i32 = 0; i < mu; i += 1) {
    let rw: f64 = logF64((mu as f64) + 0.5) - logF64((i + 1) as f64);
    st.weights[i] = rw;
    wSum += rw;
  }
  let sqSum: f64 = 0.0;
  for (let i: i32 = 0; i < mu; i += 1) {
    let w: f64 = st.weights[i] / wSum;
    st.weights[i] = w;
    sqSum += w * w;
  }
  let muEff: f64 = 1.0 / sqSum;
  st.muEff = muEff;
  let nf: f64 = n as f64;
  st.cSigma = (muEff + 2.0) / (nf + muEff + 5.0);
  let term: f64 = sqrtF64((muEff - 1.0) / (nf + 1.0)) - 1.0;
  st.dSigma = 1.0 + 2.0 * (term > 0.0 ? term : 0.0) + st.cSigma;
  st.cc = (4.0 + muEff / nf) / (nf + 4.0 + (2.0 * muEff) / nf);
  st.c1 = 2.0 / ((nf + 1.3) * (nf + 1.3) + muEff);
  let cMuCand: f64 = (2.0 * (muEff - 2.0 + 1.0 / muEff)) / ((nf + 2.0) * (nf + 2.0) + muEff);
  st.cMu = cMuCand < (1.0 - st.c1) ? cMuCand : (1.0 - st.c1);
  st.chiN = sqrtF64(nf) * (1.0 - 1.0 / (4.0 * nf) + 1.0 / (21.0 * nf * nf));

  let defSig: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    st.lb[i] = lb[i];
    st.ub[i] = ub[i];
    st.mean[i] = (x0 as usize) != 0 ? x0[i] : 0.5 * (lb[i] + ub[i]);
    st.bestX[i] = st.mean[i];
    st.pSigma[i] = 0.0;
    st.pC[i] = 0.0;
    st.dVec[i] = 1.0;
    st.eigVals[i] = 1.0;
    defSig += (ub[i] - lb[i]) / 3.0;
    for (let j: i32 = 0; j < n; j += 1) {
      st.cMat[i * n + j] = i == j ? 1.0 : 0.0;
      st.bMat[i * n + j] = i == j ? 1.0 : 0.0;
    }
  }
  st.sigma = sigma0 > 0.0 ? sigma0 : (defSig / nf > 0.0 ? defSig / nf : 1.0);
}

@no_gc
export fn cmaEsSampleKernel(st: ptr<CmaEsState>): void {
  let n: i32 = st.n;
  let lam: i32 = st.lambda;
  let rngPtr: ptr<OptimRng> = st.rng;
  for (let k: i32 = 0; k < lam; k += 1) {
    let off: i32 = k * n;
    for (let i: i32 = 0; i < n; i += 1) st.popZ[off + i] = rngNormalKernel(rngPtr);
    let pen: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let ySum: f64 = 0.0;
      for (let j: i32 = 0; j < n; j += 1) ySum += st.bMat[i * n + j] * (st.dVec[j] * st.popZ[off + j]);
      st.popY[off + i] = ySum;
      let xRaw: f64 = st.mean[i] + st.sigma * ySum;
      let lo: f64 = st.lb[i];
      let hi: f64 = st.ub[i];
      let rngLen: f64 = hi - lo;
      if (rngLen < 1.0e-12) rngLen = 1.0e-12;
      if (xRaw < lo) {
        st.popX[off + i] = lo;
        let d: f64 = (lo - xRaw) / rngLen;
        pen += d * d;
      } else if (xRaw > hi) {
        st.popX[off + i] = hi;
        let d: f64 = (xRaw - hi) / rngLen;
        pen += d * d;
      } else {
        st.popX[off + i] = xRaw;
      }
    }
    st.popPen[k] = pen * 1.0e4;
  }
}

@no_gc
export fn cmaEsTellKernel(st: ptr<CmaEsState>, rawFitnesses: ptr<f64>): void {
  let n: i32 = st.n;
  let lam: i32 = st.lambda;
  let mu: i32 = st.mu;
  for (let k: i32 = 0; k < lam; k += 1) {
    let rf: f64 = rawFitnesses[k];
    st.popFit[k] = rf + st.popPen[k];
    st.orderIdx[k] = k;
    if (rf < st.bestFitness) {
      st.bestFitness = rf;
      for (let i: i32 = 0; i < n; i += 1) st.bestX[i] = st.popX[k * n + i];
    }
  }
  // Insertion sort orderIdx by popFit ascending
  for (let i: i32 = 1; i < lam; i += 1) {
    let key: i32 = st.orderIdx[i];
    let keyFit: f64 = st.popFit[key];
    let j: i32 = i - 1;
    while (j >= 0 && st.popFit[st.orderIdx[j]] > keyFit) {
      st.orderIdx[j + 1] = st.orderIdx[j];
      j -= 1;
    }
    st.orderIdx[j + 1] = key;
  }

  let yW: ptr<f64> = st.workVec;
  let bTransYw: ptr<f64> = ((st.workVec as usize) + ((n * 8) as usize)) as ptr<f64>;
  let invDYw: ptr<f64> = ((st.workVec as usize) + ((2 * n * 8) as usize)) as ptr<f64>;
  let cInvSqrtYw: ptr<f64> = ((st.workVec as usize) + ((3 * n * 8) as usize)) as ptr<f64>;

  for (let i: i32 = 0; i < n; i += 1) {
    let sum: f64 = 0.0;
    for (let j: i32 = 0; j < mu; j += 1) {
      let idx: i32 = st.orderIdx[j];
      sum += st.weights[j] * st.popY[idx * n + i];
    }
    yW[i] = sum;
    st.mean[i] += st.sigma * sum;
  }

  for (let j: i32 = 0; j < n; j += 1) {
    let s: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) s += st.bMat[i * n + j] * yW[i];
    bTransYw[j] = s;
    let dj: f64 = st.dVec[j] > 1.0e-14 ? st.dVec[j] : 1.0e-14;
    invDYw[j] = s / dj;
  }
  let normPSigSq: f64 = 0.0;
  let facSig: f64 = sqrtF64(st.cSigma * (2.0 - st.cSigma) * st.muEff);
  for (let i: i32 = 0; i < n; i += 1) {
    let s: f64 = 0.0;
    for (let j: i32 = 0; j < n; j += 1) s += st.bMat[i * n + j] * invDYw[j];
    cInvSqrtYw[i] = s;
    st.pSigma[i] = (1.0 - st.cSigma) * st.pSigma[i] + facSig * s;
    normPSigSq += st.pSigma[i] * st.pSigma[i];
  }
  let normPSig: f64 = sqrtF64(normPSigSq);
  st.sigma *= expF64((st.cSigma / st.dSigma) * (normPSig / st.chiN - 1.0));

  st.gen += 1;
  let hSigThresh: f64 = (1.4 + 2.0 / ((n as f64) + 1.0)) * st.chiN;
  let hSigDenom: f64 = sqrtF64(1.0 - powF64(1.0 - st.cSigma, 2.0 * (st.gen as f64)));
  let hSig: f64 = (normPSig / hSigDenom) < hSigThresh ? 1.0 : 0.0;
  let facC: f64 = hSig * sqrtF64(st.cc * (2.0 - st.cc) * st.muEff);
  for (let i: i32 = 0; i < n; i += 1) {
    st.pC[i] = (1.0 - st.cc) * st.pC[i] + facC * yW[i];
  }

  let deltaHSig: f64 = (1.0 - hSig) * st.cc * (2.0 - st.cc);
  let cOldFac: f64 = 1.0 - st.c1 - st.cMu + st.c1 * deltaHSig;
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let rankMu: f64 = 0.0;
      for (let k: i32 = 0; k < mu; k += 1) {
        let idx: i32 = st.orderIdx[k];
        rankMu += st.weights[k] * st.popY[idx * n + i] * st.popY[idx * n + j];
      }
      st.cMat[i * n + j] = cOldFac * st.cMat[i * n + j] + st.c1 * st.pC[i] * st.pC[j] + st.cMu * rankMu;
    }
  }
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = i + 1; j < n; j += 1) {
      let avg: f64 = 0.5 * (st.cMat[i * n + j] + st.cMat[j * n + i]);
      st.cMat[i * n + j] = avg;
      st.cMat[j * n + i] = avg;
    }
  }
  jacobiEigenSymmetricF64(n, st.cMat, st.bMat, st.eigVals, 40, st.workMat);
  for (let i: i32 = 0; i < n; i += 1) {
    let ev: f64 = st.eigVals[i] > 1.0e-14 ? st.eigVals[i] : 1.0e-14;
    st.dVec[i] = sqrtF64(ev);
  }
}

// ============================================================================
// 3. NSGA-II Multi-Objective Evolutionary Optimizer (SoA)
// ============================================================================

export struct Nsga2Population {
  popSize: i32;
  n: i32;
  mObj: i32;
  points: ptr<f64>;      // popSize * n
  objectives: ptr<f64>;  // popSize * mObj
  ranks: ptr<i32>;       // popSize
  crowding: ptr<f64>;    // popSize
  domCount: ptr<i32>;    // popSize
  domAdj: ptr<i32>;      // popSize * popSize (flat adjacency list)
  domLen: ptr<i32>;      // popSize
  frontBuf: ptr<i32>;    // popSize
  nextFrontBuf: ptr<i32>; // popSize
  sortIdx: ptr<i32>;     // popSize
  rng: ptr<OptimRng>;

  fn create(pool: ptr<ScratchPool>, popSize: i32, n: i32, mObj: i32, seedVal: i64): ptr<Nsga2Population> {
    let ps: i32 = popSize > 4 ? popSize : 4;
    let p: ptr<Nsga2Population> = pool.allocBytes(sizeof(Nsga2Population) as i32) as ptr<Nsga2Population>;
    p.popSize = ps;
    p.n = n;
    p.mObj = mObj;
    p.points = pool.allocF64(ps * n);
    p.objectives = pool.allocF64(ps * mObj);
    p.ranks = pool.allocI32(ps);
    p.crowding = pool.allocF64(ps);
    p.domCount = pool.allocI32(ps);
    p.domAdj = pool.allocI32(ps * ps);
    p.domLen = pool.allocI32(ps);
    p.frontBuf = pool.allocI32(ps);
    p.nextFrontBuf = pool.allocI32(ps);
    p.sortIdx = pool.allocI32(ps);
    p.rng = pool.allocBytes(sizeof(OptimRng) as i32) as ptr<OptimRng>;
    rngInitKernel(p.rng, seedVal, 2 as i64);
    return p;
  }

  fn initUniform(self: ptr<Nsga2Population>, lb: ptr<f64>, ub: ptr<f64>): void {
    let rngPtr: ptr<OptimRng> = self.rng;
    for (let i: i32 = 0; i < self.popSize; i += 1) {
      for (let j: i32 = 0; j < self.n; j += 1) {
        self.points[i * self.n + j] = lb[j] + rngUniformKernel(rngPtr) * (ub[j] - lb[j]);
      }
    }
  }

  fn fastNonDominatedSortAndCrowding(self: ptr<Nsga2Population>): i32 {
    return nsga2SortKernel(self);
  }

  fn crowdedCompare(self: ptr<Nsga2Population>, a: i32, b: i32): i32 {
    if (self.ranks[a] != self.ranks[b]) return self.ranks[a] < self.ranks[b] ? -1 : 1;
    if (self.crowding[a] > self.crowding[b]) return -1;
    if (self.crowding[a] < self.crowding[b]) return 1;
    return 0;
  }

  fn generateOffspring(
    self: ptr<Nsga2Population>,
    lb: ptr<f64>,
    ub: ptr<f64>,
    pCross: f64,
    pMut: f64,
    etaC: f64,
    etaM: f64,
    outPts: ptr<f64>
  ): void {
    nsga2OffspringKernel(self, lb, ub, pCross, pMut, etaC, etaM, outPts);
  }
}

@no_gc
fn nsga2Dominates(mObj: i32, objs: ptr<f64>, a: i32, b: i32): bool {
  let better: bool = false;
  let offA: i32 = a * mObj;
  let offB: i32 = b * mObj;
  for (let m: i32 = 0; m < mObj; m += 1) {
    let va: f64 = objs[offA + m];
    let vb: f64 = objs[offB + m];
    if (va > vb) return false;
    if (va < vb) better = true;
  }
  return better;
}

@no_gc
fn nsga2AssignCrowding(p: ptr<Nsga2Population>, front: ptr<i32>, fLen: i32): void {
  if (fLen <= 0) return;
  for (let i: i32 = 0; i < fLen; i += 1) {
    p.crowding[front[i]] = 0.0;
    p.sortIdx[i] = front[i];
  }
  if (fLen <= 2) {
    for (let i: i32 = 0; i < fLen; i += 1) p.crowding[front[i]] = 1.0e14;
    return;
  }
  let mObj: i32 = p.mObj;
  for (let m: i32 = 0; m < mObj; m += 1) {
    for (let i: i32 = 1; i < fLen; i += 1) {
      let key: i32 = p.sortIdx[i];
      let kv: f64 = p.objectives[key * mObj + m];
      let j: i32 = i - 1;
      while (j >= 0 && p.objectives[p.sortIdx[j] * mObj + m] > kv) {
        p.sortIdx[j + 1] = p.sortIdx[j];
        j -= 1;
      }
      p.sortIdx[j + 1] = key;
    }
    p.crowding[p.sortIdx[0]] = 1.0e14;
    p.crowding[p.sortIdx[fLen - 1]] = 1.0e14;
    let oMin: f64 = p.objectives[p.sortIdx[0] * mObj + m];
    let oMax: f64 = p.objectives[p.sortIdx[fLen - 1] * mObj + m];
    let rng: f64 = oMax - oMin;
    if (rng > 1.0e-14) {
      for (let i: i32 = 1; i < fLen - 1; i += 1) {
        let id: i32 = p.sortIdx[i];
        if (p.crowding[id] < 1.0e14) {
          let prevV: f64 = p.objectives[p.sortIdx[i - 1] * mObj + m];
          let nextV: f64 = p.objectives[p.sortIdx[i + 1] * mObj + m];
          p.crowding[id] += (nextV - prevV) / rng;
        }
      }
    }
  }
}

@no_gc
export fn nsga2SortKernel(p: ptr<Nsga2Population>): i32 {
  let ps: i32 = p.popSize;
  let mObj: i32 = p.mObj;
  let fLen: i32 = 0;
  for (let i: i32 = 0; i < ps; i += 1) {
    p.domCount[i] = 0;
    p.domLen[i] = 0;
    for (let j: i32 = 0; j < ps; j += 1) {
      if (i == j) continue;
      if (nsga2Dominates(mObj, p.objectives, i, j)) {
        p.domAdj[i * ps + p.domLen[i]] = j;
        p.domLen[i] += 1;
      } else if (nsga2Dominates(mObj, p.objectives, j, i)) {
        p.domCount[i] += 1;
      }
    }
    if (p.domCount[i] == 0) {
      p.ranks[i] = 0;
      p.frontBuf[fLen] = i;
      fLen += 1;
    }
  }

  let frontRank: i32 = 0;
  while (fLen > 0) {
    nsga2AssignCrowding(p, p.frontBuf, fLen);
    let nextLen: i32 = 0;
    for (let k: i32 = 0; k < fLen; k += 1) {
      let i: i32 = p.frontBuf[k];
      let dLen: i32 = p.domLen[i];
      for (let d: i32 = 0; d < dLen; d += 1) {
        let q: i32 = p.domAdj[i * ps + d];
        p.domCount[q] -= 1;
        if (p.domCount[q] == 0) {
          p.ranks[q] = frontRank + 1;
          p.nextFrontBuf[nextLen] = q;
          nextLen += 1;
        }
      }
    }
    for (let k: i32 = 0; k < nextLen; k += 1) p.frontBuf[k] = p.nextFrontBuf[k];
    fLen = nextLen;
    frontRank += 1;
  }
  return frontRank;
}

@no_gc
export fn nsga2OffspringKernel(
  p: ptr<Nsga2Population>,
  lb: ptr<f64>,
  ub: ptr<f64>,
  pCross: f64,
  pMut: f64,
  etaC: f64,
  etaM: f64,
  outPts: ptr<f64>
): void {
  let ps: i32 = p.popSize;
  let n: i32 = p.n;
  let rngPtr: ptr<OptimRng> = p.rng;
  let i: i32 = 0;
  while (i + 1 < ps) {
    let a1: i32 = rngBoundedKernel(rngPtr, ps);
    let b1: i32 = rngBoundedKernel(rngPtr, ps);
    let p1: i32 = (p.ranks[a1] < p.ranks[b1] || (p.ranks[a1] == p.ranks[b1] && p.crowding[a1] >= p.crowding[b1])) ? a1 : b1;
    let a2: i32 = rngBoundedKernel(rngPtr, ps);
    let b2: i32 = rngBoundedKernel(rngPtr, ps);
    let p2: i32 = (p.ranks[a2] < p.ranks[b2] || (p.ranks[a2] == p.ranks[b2] && p.crowding[a2] >= p.crowding[b2])) ? a2 : b2;

    let doCross: bool = rngUniformKernel(rngPtr) < pCross;
    for (let j: i32 = 0; j < n; j += 1) {
      let x1: f64 = p.points[p1 * n + j];
      let x2: f64 = p.points[p2 * n + j];
      let c1: f64 = x1;
      let c2: f64 = x2;
      if (doCross && rngUniformKernel(rngPtr) <= 0.5) {
        let u: f64 = rngUniformKernel(rngPtr);
        let beta: f64 = u <= 0.5
          ? powF64(2.0 * u, 1.0 / (etaC + 1.0))
          : powF64(1.0 / (2.0 * (1.0 - u) + 1.0e-15), 1.0 / (etaC + 1.0));
        c1 = 0.5 * ((1.0 + beta) * x1 + (1.0 - beta) * x2);
        c2 = 0.5 * ((1.0 - beta) * x1 + (1.0 + beta) * x2);
      }
      // Polynomial mutation
      if (rngUniformKernel(rngPtr) < pMut) {
        let r: f64 = rngUniformKernel(rngPtr);
        let dq: f64 = r < 0.5
          ? powF64(2.0 * r, 1.0 / (etaM + 1.0)) - 1.0
          : 1.0 - powF64(2.0 * (1.0 - r), 1.0 / (etaM + 1.0));
        c1 += dq * (ub[j] - lb[j]);
      }
      if (rngUniformKernel(rngPtr) < pMut) {
        let r: f64 = rngUniformKernel(rngPtr);
        let dq: f64 = r < 0.5
          ? powF64(2.0 * r, 1.0 / (etaM + 1.0)) - 1.0
          : 1.0 - powF64(2.0 * (1.0 - r), 1.0 / (etaM + 1.0));
        c2 += dq * (ub[j] - lb[j]);
      }
      if (c1 < lb[j]) c1 = lb[j];
      if (c1 > ub[j]) c1 = ub[j];
      if (c2 < lb[j]) c2 = lb[j];
      if (c2 > ub[j]) c2 = ub[j];
      outPts[i * n + j] = c1;
      outPts[(i + 1) * n + j] = c2;
    }
    i += 2;
  }
}

// ============================================================================
// 4. Self-Adaptive Differential Evolution (jDE)
// ============================================================================

export struct DeState {
  popSize: i32;
  n: i32;
  strategy: DeStrategy;
  gen: i32;
  bestIdx: i32;
  bestFitness: f64;
  pop: ptr<f64>;     // popSize * n
  trials: ptr<f64>;  // popSize * n
  fit: ptr<f64>;     // popSize
  fVec: ptr<f64>;    // popSize
  crVec: ptr<f64>;   // popSize
  trialF: ptr<f64>;  // popSize
  trialCr: ptr<f64>; // popSize
  lb: ptr<f64>;      // n
  ub: ptr<f64>;      // n
  bestX: ptr<f64>;   // n
  rng: ptr<OptimRng>;

  fn create(
    pool: ptr<ScratchPool>,
    popSize: i32,
    n: i32,
    strategy: DeStrategy,
    lb: ptr<f64>,
    ub: ptr<f64>,
    seedVal: i64
  ): ptr<DeState> {
    let ps: i32 = popSize > 4 ? popSize : 4;
    let st: ptr<DeState> = pool.allocBytes(sizeof(DeState) as i32) as ptr<DeState>;
    st.popSize = ps;
    st.n = n;
    st.strategy = strategy;
    st.gen = 0;
    st.bestIdx = 0;
    st.bestFitness = 1.0e308;
    st.pop = pool.allocF64(ps * n);
    st.trials = pool.allocF64(ps * n);
    st.fit = pool.allocF64(ps);
    st.fVec = pool.allocF64(ps);
    st.crVec = pool.allocF64(ps);
    st.trialF = pool.allocF64(ps);
    st.trialCr = pool.allocF64(ps);
    st.lb = pool.allocF64(n);
    st.ub = pool.allocF64(n);
    st.bestX = pool.allocF64(n);
    st.rng = pool.allocBytes(sizeof(OptimRng) as i32) as ptr<OptimRng>;
    deInitKernel(st, lb, ub, seedVal);
    return st;
  }

  fn askTrials(self: ptr<DeState>): void {
    deAskKernel(self);
  }

  fn tellTrials(self: ptr<DeState>, trialFits: ptr<f64>, isInit: bool): void {
    deTellKernel(self, trialFits, isInit);
  }
}

@no_gc
export fn deInitKernel(st: ptr<DeState>, lb: ptr<f64>, ub: ptr<f64>, seedVal: i64): void {
  let rngPtr: ptr<OptimRng> = st.rng;
  rngInitKernel(rngPtr, seedVal, 3 as i64);
  for (let j: i32 = 0; j < st.n; j += 1) {
    st.lb[j] = lb[j];
    st.ub[j] = ub[j];
  }
  for (let i: i32 = 0; i < st.popSize; i += 1) {
    st.fVec[i] = 0.5;
    st.crVec[i] = 0.9;
    st.fit[i] = 1.0e308;
    for (let j: i32 = 0; j < st.n; j += 1) {
      st.pop[i * st.n + j] = lb[j] + rngUniformKernel(rngPtr) * (ub[j] - lb[j]);
    }
  }
}

@no_gc
export fn deAskKernel(st: ptr<DeState>): void {
  let ps: i32 = st.popSize;
  let n: i32 = st.n;
  let rngPtr: ptr<OptimRng> = st.rng;
  for (let i: i32 = 0; i < ps; i += 1) {
    let fVal: f64 = rngUniformKernel(rngPtr) < 0.1 ? (0.1 + rngUniformKernel(rngPtr) * 0.9) : st.fVec[i];
    let crVal: f64 = rngUniformKernel(rngPtr) < 0.1 ? rngUniformKernel(rngPtr) : st.crVec[i];
    st.trialF[i] = fVal;
    st.trialCr[i] = crVal;

    let r1: i32 = rngBoundedKernel(rngPtr, ps);
    while (r1 == i) r1 = rngBoundedKernel(rngPtr, ps);
    let r2: i32 = rngBoundedKernel(rngPtr, ps);
    while (r2 == i || r2 == r1) r2 = rngBoundedKernel(rngPtr, ps);
    let r3: i32 = rngBoundedKernel(rngPtr, ps);
    while (r3 == i || r3 == r1 || r3 == r2) r3 = rngBoundedKernel(rngPtr, ps);

    let jRand: i32 = rngBoundedKernel(rngPtr, n);
    let strat: i32 = st.strategy as i32;
    for (let j: i32 = 0; j < n; j += 1) {
      let targ: f64 = st.pop[i * n + j];
      if (rngUniformKernel(rngPtr) < crVal || j == jRand) {
        let x1: f64 = st.pop[r1 * n + j];
        let x2: f64 = st.pop[r2 * n + j];
        let x3: f64 = st.pop[r3 * n + j];
        let xBest: f64 = st.pop[st.bestIdx * n + j];
        let vj: f64 = strat == 1
          ? (xBest + fVal * (x1 - x2))
          : (strat == 2 ? (targ + fVal * (xBest - targ) + fVal * (x1 - x2)) : (x1 + fVal * (x2 - x3)));
        if (vj < st.lb[j]) vj = st.lb[j] + rngUniformKernel(rngPtr) * (targ - st.lb[j]);
        else if (vj > st.ub[j]) vj = st.ub[j] - rngUniformKernel(rngPtr) * (st.ub[j] - targ);
        st.trials[i * n + j] = vj;
      } else {
        st.trials[i * n + j] = targ;
      }
    }
  }
}

@no_gc
export fn deTellKernel(st: ptr<DeState>, trialFits: ptr<f64>, isInit: bool): void {
  let ps: i32 = st.popSize;
  let n: i32 = st.n;
  for (let i: i32 = 0; i < ps; i += 1) {
    let tf: f64 = trialFits[i];
    if (isInit) {
      st.fit[i] = tf;
      if (tf < st.bestFitness) {
        st.bestFitness = tf;
        st.bestIdx = i;
        for (let j: i32 = 0; j < n; j += 1) st.bestX[j] = st.pop[i * n + j];
      }
    } else if (tf <= st.fit[i]) {
      st.fit[i] = tf;
      st.fVec[i] = st.trialF[i];
      st.crVec[i] = st.trialCr[i];
      for (let j: i32 = 0; j < n; j += 1) st.pop[i * n + j] = st.trials[i * n + j];
      if (tf < st.bestFitness) {
        st.bestFitness = tf;
        st.bestIdx = i;
        for (let j: i32 = 0; j < n; j += 1) st.bestX[j] = st.trials[i * n + j];
      }
    }
  }
  st.gen += 1;
}

// ============================================================================
// 5. Particle Swarm Optimization (Clerc-Kennedy Constriction / Inertia)
// ============================================================================

export struct PsoState {
  swarmSize: i32;
  n: i32;
  useConstriction: bool;
  chi: f64;
  w: f64;
  c1: f64;
  c2: f64;
  gBestFitness: f64;
  pos: ptr<f64>;      // swarmSize * n
  vel: ptr<f64>;      // swarmSize * n
  pBest: ptr<f64>;    // swarmSize * n
  pBestFit: ptr<f64>; // swarmSize
  gBest: ptr<f64>;    // n
  vMax: ptr<f64>;     // n
  lb: ptr<f64>;       // n
  ub: ptr<f64>;       // n
  rng: ptr<OptimRng>;

  fn create(
    pool: ptr<ScratchPool>,
    swarmSize: i32,
    n: i32,
    lb: ptr<f64>,
    ub: ptr<f64>,
    useConstriction: bool,
    seedVal: i64
  ): ptr<PsoState> {
    let ss: i32 = swarmSize > 4 ? swarmSize : 4;
    let st: ptr<PsoState> = pool.allocBytes(sizeof(PsoState) as i32) as ptr<PsoState>;
    st.swarmSize = ss;
    st.n = n;
    st.useConstriction = useConstriction;
    st.c1 = 2.05;
    st.c2 = 2.05;
    st.w = 0.7298;
    let phi: f64 = st.c1 + st.c2;
    st.chi = useConstriction && phi > 4.0 ? 2.0 / fabs(phi - 2.0 + sqrtF64(phi * phi - 4.0 * phi)) : 1.0;
    st.gBestFitness = 1.0e308;
    st.pos = pool.allocF64(ss * n);
    st.vel = pool.allocF64(ss * n);
    st.pBest = pool.allocF64(ss * n);
    st.pBestFit = pool.allocF64(ss);
    st.gBest = pool.allocF64(n);
    st.vMax = pool.allocF64(n);
    st.lb = pool.allocF64(n);
    st.ub = pool.allocF64(n);
    st.rng = pool.allocBytes(sizeof(OptimRng) as i32) as ptr<OptimRng>;
    psoInitKernel(st, lb, ub, seedVal);
    return st;
  }

  fn tellFitnesses(self: ptr<PsoState>, fits: ptr<f64>): void {
    psoTellKernel(self, fits);
  }

  fn stepVelocitiesAndPositions(self: ptr<PsoState>): void {
    psoStepKernel(self);
  }
}

@no_gc
export fn psoInitKernel(st: ptr<PsoState>, lb: ptr<f64>, ub: ptr<f64>, seedVal: i64): void {
  let rngPtr: ptr<OptimRng> = st.rng;
  rngInitKernel(rngPtr, seedVal, 4 as i64);
  for (let j: i32 = 0; j < st.n; j += 1) {
    st.lb[j] = lb[j];
    st.ub[j] = ub[j];
    st.vMax[j] = 0.5 * (ub[j] - lb[j]);
  }
  for (let i: i32 = 0; i < st.swarmSize; i += 1) {
    st.pBestFit[i] = 1.0e308;
    for (let j: i32 = 0; j < st.n; j += 1) {
      let x: f64 = lb[j] + rngUniformKernel(rngPtr) * (ub[j] - lb[j]);
      st.pos[i * st.n + j] = x;
      st.pBest[i * st.n + j] = x;
      st.vel[i * st.n + j] = (rngUniformKernel(rngPtr) - 0.5) * st.vMax[j];
    }
  }
}

@no_gc
export fn psoTellKernel(st: ptr<PsoState>, fits: ptr<f64>): void {
  for (let i: i32 = 0; i < st.swarmSize; i += 1) {
    let f: f64 = fits[i];
    if (f < st.pBestFit[i]) {
      st.pBestFit[i] = f;
      for (let j: i32 = 0; j < st.n; j += 1) st.pBest[i * st.n + j] = st.pos[i * st.n + j];
      if (f < st.gBestFitness) {
        st.gBestFitness = f;
        for (let j: i32 = 0; j < st.n; j += 1) st.gBest[j] = st.pos[i * st.n + j];
      }
    }
  }
}

@no_gc
export fn psoStepKernel(st: ptr<PsoState>): void {
  let rngPtr: ptr<OptimRng> = st.rng;
  let n: i32 = st.n;
  for (let i: i32 = 0; i < st.swarmSize; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let idx: i32 = i * n + j;
      let r1: f64 = rngUniformKernel(rngPtr);
      let r2: f64 = rngUniformKernel(rngPtr);
      let x: f64 = st.pos[idx];
      let v: f64 = st.vel[idx];
      let nv: f64 = st.useConstriction
        ? st.chi * (v + st.c1 * r1 * (st.pBest[idx] - x) + st.c2 * r2 * (st.gBest[j] - x))
        : (st.w * v + st.c1 * r1 * (st.pBest[idx] - x) + st.c2 * r2 * (st.gBest[j] - x));
      let mv: f64 = st.vMax[j];
      if (nv > mv) nv = mv;
      if (nv < -mv) nv = -mv;
      let np: f64 = x + nv;
      if (np < st.lb[j]) {
        np = st.lb[j];
        nv = -0.5 * nv;
      } else if (np > st.ub[j]) {
        np = st.ub[j];
        nv = -0.5 * nv;
      }
      st.vel[idx] = nv;
      st.pos[idx] = np;
    }
  }
}

// ============================================================================
// 6. L-BFGS-B Limited-Memory BFGS with Box Constraints
// ============================================================================

export struct LbfgsbState {
  n: i32;
  m: i32;
  iter: i32;
  histLen: i32;
  head: i32;
  sHist: ptr<f64>;  // m * n
  yHist: ptr<f64>;  // m * n
  rho: ptr<f64>;    // m
  alpha: ptr<f64>;  // m
  q: ptr<f64>;      // n
  r: ptr<f64>;      // n
  d: ptr<f64>;      // n
  lb: ptr<f64>;     // n
  ub: ptr<f64>;     // n
  active: ptr<u8>;  // n

  fn create(pool: ptr<ScratchPool>, n: i32, m: i32, lb: ptr<f64>, ub: ptr<f64>): ptr<LbfgsbState> {
    let mem: i32 = m > 0 ? m : 8;
    let st: ptr<LbfgsbState> = pool.allocBytes(sizeof(LbfgsbState) as i32) as ptr<LbfgsbState>;
    st.n = n;
    st.m = mem;
    st.iter = 0;
    st.histLen = 0;
    st.head = 0;
    st.sHist = pool.allocF64(mem * n);
    st.yHist = pool.allocF64(mem * n);
    st.rho = pool.allocF64(mem);
    st.alpha = pool.allocF64(mem);
    st.q = pool.allocF64(n);
    st.r = pool.allocF64(n);
    st.d = pool.allocF64(n);
    st.lb = pool.allocF64(n);
    st.ub = pool.allocF64(n);
    st.active = pool.allocU8(n);
    for (let i: i32 = 0; i < n; i += 1) {
      st.lb[i] = (lb as usize) != 0 ? lb[i] : -1.0e300;
      st.ub[i] = (ub as usize) != 0 ? ub[i] : 1.0e300;
      st.q[i] = 0.0; st.r[i] = 0.0; st.d[i] = 0.0; st.active[i] = 0 as u8;
    }
    for (let i: i32 = 0; i < mem; i += 1) { st.rho[i] = 0.0; st.alpha[i] = 0.0; }
    for (let i: i32 = 0; i < mem * n; i += 1) { st.sHist[i] = 0.0; st.yHist[i] = 0.0; }
    return st;
  }

  fn projectedGradNorm(self: ptr<LbfgsbState>, x: ptr<f64>, grad: ptr<f64>): f64 {
    return lbfgsbProjGradKernel(self, x, grad);
  }

  fn computeDirection(self: ptr<LbfgsbState>, x: ptr<f64>, grad: ptr<f64>): f64 {
    return lbfgsbTwoLoopKernel(self, x, grad);
  }

  fn pushHistory(self: ptr<LbfgsbState>, xNew: ptr<f64>, gNew: ptr<f64>, xOld: ptr<f64>, gOld: ptr<f64>): void {
    lbfgsbPushHistoryKernel(self, xNew, gNew, xOld, gOld);
  }
}

@no_gc
export fn lbfgsbProjGradKernel(st: ptr<LbfgsbState>, x: ptr<f64>, grad: ptr<f64>): f64 {
  let maxNorm: f64 = 0.0;
  for (let i: i32 = 0; i < st.n; i += 1) {
    let p: f64 = x[i] - grad[i];
    if (p < st.lb[i]) p = st.lb[i];
    if (p > st.ub[i]) p = st.ub[i];
    let diff: f64 = fabs(p - x[i]);
    if (diff > maxNorm) maxNorm = diff;
  }
  return maxNorm;
}

@no_gc
export fn lbfgsbTwoLoopKernel(st: ptr<LbfgsbState>, x: ptr<f64>, grad: ptr<f64>): f64 {
  let n: i32 = st.n;
  let m: i32 = st.m;
  for (let i: i32 = 0; i < n; i += 1) {
    let act: bool = (x[i] <= st.lb[i] + 1.0e-12 && grad[i] > 0.0) || (x[i] >= st.ub[i] - 1.0e-12 && grad[i] < 0.0);
    st.active[i] = act ? (1 as u8) : (0 as u8);
    st.q[i] = act ? 0.0 : grad[i];
  }
  let cnt: i32 = st.histLen;
  for (let k: i32 = 0; k < cnt; k += 1) {
    let idx: i32 = (st.head - 1 - k + 2 * m) % m;
    let sOff: i32 = idx * n;
    let dotSq: f64 = 0.0;
    for (let j: i32 = 0; j < n; j += 1) {
      if ((st.active[j] as i32) == 0) dotSq += st.sHist[sOff + j] * st.q[j];
    }
    let a: f64 = st.rho[idx] * dotSq;
    st.alpha[k] = a;
    for (let j: i32 = 0; j < n; j += 1) {
      if ((st.active[j] as i32) == 0) st.q[j] -= a * st.yHist[sOff + j];
    }
  }
  let gamma: f64 = 1.0;
  if (cnt > 0) {
    let last: i32 = (st.head - 1 + m) % m;
    let lOff: i32 = last * n;
    let sy: f64 = 0.0;
    let yy: f64 = 0.0;
    for (let j: i32 = 0; j < n; j += 1) {
      sy += st.sHist[lOff + j] * st.yHist[lOff + j];
      yy += st.yHist[lOff + j] * st.yHist[lOff + j];
    }
    if (yy > 1.0e-14) {
      gamma = sy / yy;
      if (gamma < 1.0e-8) gamma = 1.0e-8;
      if (gamma > 1.0e8) gamma = 1.0e8;
    }
  }
  for (let j: i32 = 0; j < n; j += 1) {
    st.r[j] = (st.active[j] as i32) == 0 ? gamma * st.q[j] : 0.0;
  }
  let k: i32 = cnt - 1;
  while (k >= 0) {
    let idx: i32 = (st.head - 1 - k + 2 * m) % m;
    let sOff: i32 = idx * n;
    let dotYr: f64 = 0.0;
    for (let j: i32 = 0; j < n; j += 1) {
      if ((st.active[j] as i32) == 0) dotYr += st.yHist[sOff + j] * st.r[j];
    }
    let beta: f64 = st.rho[idx] * dotYr;
    let diff: f64 = st.alpha[k] - beta;
    for (let j: i32 = 0; j < n; j += 1) {
      if ((st.active[j] as i32) == 0) st.r[j] += diff * st.sHist[sOff + j];
    }
    k -= 1;
  }
  let gd: f64 = 0.0;
  for (let j: i32 = 0; j < n; j += 1) {
    let dj: f64 = (st.active[j] as i32) == 0 ? -st.r[j] : 0.0;
    st.d[j] = dj;
    gd += grad[j] * dj;
  }
  if (gd >= 0.0) {
    gd = 0.0;
    for (let j: i32 = 0; j < n; j += 1) {
      let dj: f64 = (st.active[j] as i32) == 0 ? -grad[j] : 0.0;
      st.d[j] = dj;
      gd += grad[j] * dj;
    }
  }
  return gd;
}

@no_gc
export fn lbfgsbPushHistoryKernel(
  st: ptr<LbfgsbState>,
  xNew: ptr<f64>,
  gNew: ptr<f64>,
  xOld: ptr<f64>,
  gOld: ptr<f64>
): void {
  let n: i32 = st.n;
  let m: i32 = st.m;
  let slot: i32 = st.head;
  let off: i32 = slot * n;
  let sy: f64 = 0.0;
  for (let j: i32 = 0; j < n; j += 1) {
    let sj: f64 = xNew[j] - xOld[j];
    let yj: f64 = gNew[j] - gOld[j];
    st.sHist[off + j] = sj;
    st.yHist[off + j] = yj;
    sy += sj * yj;
  }
  if (sy > 1.0e-10) {
    st.rho[slot] = 1.0 / sy;
    st.head = (slot + 1) % m;
    if (st.histLen < m) st.histLen += 1;
  }
  st.iter += 1;
}

// ============================================================================
// 7. Bimatrix Nash Equilibrium Solver (Support Enumeration)
// ============================================================================

@no_gc
fn nextComb(comb: ptr<i32>, k: i32, n: i32): bool {
  let i: i32 = k - 1;
  while (i >= 0) {
    if (comb[i] < n - (k - i)) {
      comb[i] += 1;
      for (let j: i32 = i + 1; j < k; j += 1) comb[j] = comb[j - 1] + 1;
      return true;
    }
    i -= 1;
  }
  return false;
}

export fn solveBimatrixNash(
  pool: ptr<ScratchPool>,
  m: i32,
  n: i32,
  payA: ptr<f64>,
  payB: ptr<f64>,
  outStratA: ptr<f64>,
  outStratB: ptr<f64>,
  outPayA: ptr<f64>,
  outPayB: ptr<f64>
): bool {
  if (m <= 0 || n <= 0) return false;
  // 1. Pure Nash Equilibria
  for (let i: i32 = 0; i < m; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let pijA: f64 = payA[i * n + j];
      let pijB: f64 = payB[i * n + j];
      let bestA: bool = true;
      for (let i2: i32 = 0; i2 < m; i2 += 1) {
        if (payA[i2 * n + j] > pijA + 1.0e-9) { bestA = false; break; }
      }
      if (!bestA) continue;
      let bestB: bool = true;
      for (let j2: i32 = 0; j2 < n; j2 += 1) {
        if (payB[i * n + j2] > pijB + 1.0e-9) { bestB = false; break; }
      }
      if (bestB) {
        for (let r: i32 = 0; r < m; r += 1) outStratA[r] = r == i ? 1.0 : 0.0;
        for (let c: i32 = 0; c < n; c += 1) outStratB[c] = c == j ? 1.0 : 0.0;
        outPayA[0] = pijA;
        outPayB[0] = pijB;
        return true;
      }
    }
  }

  // 2. Mixed Support Enumeration (k = 2 .. min(m, n, 6))
  let kMax: i32 = m < n ? m : n;
  if (kMax > 6) kMax = 6;
  let found: bool = false;
  with (pool.scope()) {
    let maxD: i32 = kMax + 1;
    let supA: ptr<i32> = pool.allocI32(kMax);
    let supB: ptr<i32> = pool.allocI32(kMax);
    let mat: ptr<f64> = pool.allocF64(maxD * maxD);
    let rhs: ptr<f64> = pool.allocF64(maxD);
    let solX: ptr<f64> = pool.allocF64(maxD);
    let solY: ptr<f64> = pool.allocF64(maxD);
    let piv: ptr<i32> = pool.allocI32(maxD);

    for (let k: i32 = 2; k <= kMax && !found; k += 1) {
      let dim: i32 = k + 1;
      for (let i: i32 = 0; i < k; i += 1) supA[i] = i;
      let moreA: bool = true;
      while (moreA && !found) {
        for (let i: i32 = 0; i < k; i += 1) supB[i] = i;
        let moreB: bool = true;
        while (moreB && !found) {
          // Solve for y (player B weights) & vA
          for (let r: i32 = 0; r < k; r += 1) {
            for (let c: i32 = 0; c < k; c += 1) mat[r * dim + c] = payA[supA[r] * n + supB[c]];
            mat[r * dim + k] = -1.0;
            rhs[r] = 0.0;
          }
          for (let c: i32 = 0; c < k; c += 1) mat[k * dim + c] = 1.0;
          mat[k * dim + k] = 0.0;
          rhs[k] = 1.0;
          let okY: bool = luFactorF64(dim, mat, piv);
          if (okY) {
            luSolveF64(dim, mat, piv, rhs, solY);
            // Solve for x (player A weights) & vB
            for (let r: i32 = 0; r < k; r += 1) {
              for (let c: i32 = 0; c < k; c += 1) mat[r * dim + c] = payB[supA[c] * n + supB[r]];
              mat[r * dim + k] = -1.0;
              rhs[r] = 0.0;
            }
            for (let c: i32 = 0; c < k; c += 1) mat[k * dim + c] = 1.0;
            mat[k * dim + k] = 0.0;
            rhs[k] = 1.0;
            if (luFactorF64(dim, mat, piv)) {
              luSolveF64(dim, mat, piv, rhs, solX);
              let valid: bool = true;
              for (let c: i32 = 0; c < k; c += 1) {
                if (solX[c] < -1.0e-7 || solY[c] < -1.0e-7) valid = false;
              }
              if (valid) {
                for (let i: i32 = 0; i < m; i += 1) outStratA[i] = 0.0;
                for (let j: i32 = 0; j < n; j += 1) outStratB[j] = 0.0;
                for (let c: i32 = 0; c < k; c += 1) {
                  outStratA[supA[c]] = solX[c] > 0.0 ? solX[c] : 0.0;
                  outStratB[supB[c]] = solY[c] > 0.0 ? solY[c] : 0.0;
                }
                let vA: f64 = solY[k];
                let vB: f64 = solX[k];
                for (let i: i32 = 0; i < m && valid; i += 1) {
                  let expA: f64 = 0.0;
                  for (let j: i32 = 0; j < n; j += 1) expA += payA[i * n + j] * outStratB[j];
                  if (expA > vA + 1.0e-6) valid = false;
                }
                for (let j: i32 = 0; j < n && valid; j += 1) {
                  let expB: f64 = 0.0;
                  for (let i: i32 = 0; i < m; i += 1) expB += outStratA[i] * payB[i * n + j];
                  if (expB > vB + 1.0e-6) valid = false;
                }
                if (valid) {
                  outPayA[0] = vA;
                  outPayB[0] = vB;
                  found = true;
                }
              }
            }
          }
          moreB = nextComb(supB, k, n);
        }
        moreA = nextComb(supA, k, m);
      }
    }
  }
  return found;
}
