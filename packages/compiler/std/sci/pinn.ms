// SPDX-License-Identifier: AGPL-3.0-or-later
// Physics-Informed Neural Network (PINN) building blocks:
// Quasi-random Halton & Latin Hypercube collocation samplers,
// canonical 1D PDE residual evaluators, and adaptive loss balancing.

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { Pcg32, pcg32UniformF64 } from "../rand/random";

export enum PinnPdeKind {
  Poisson1D = 0,
  Heat1D = 1,
  Burgers1D = 2,
  Wave1D = 3,
  Poisson2D = 4,
  Heat2D = 5,
  AdvDiff2D = 6
}

export enum PinnSamplerKind {
  Halton = 0,
  LatinHypercube = 1
}

export struct PinnModel {
  pde: PinnPdeKind;
  sampler: PinnSamplerKind;
  dim: i32;
  wRes: f64;
  wBc: f64;
  wIc: f64;
  diffusivity: f64;
  waveSpeed: f64;
  vx: f64;
  vy: f64;

  fn create(pde: PinnPdeKind, sampler: PinnSamplerKind, dim: i32): ptr<PinnModel> {
    let m: ptr<PinnModel> = stdAlloc(sizeof(PinnModel) as i32) as ptr<PinnModel>;
    m.pde = pde;
    m.sampler = sampler;
    m.dim = dim > 0 ? dim : 1;
    m.wRes = 1.0;
    m.wBc = 1.0;
    m.wIc = 1.0;
    m.diffusivity = 0.01;
    m.waveSpeed = 1.0;
    m.vx = 0.0;
    m.vy = 0.0;
    return m;
  }

  fn setWeights(self: ptr<PinnModel>, wRes: f64, wBc: f64, wIc: f64): void {
    self.wRes = wRes;
    self.wBc = wBc;
    self.wIc = wIc;
  }

  fn setPhysics(self: ptr<PinnModel>, diffusivity: f64, waveSpeed: f64, vx: f64, vy: f64): void {
    self.diffusivity = diffusivity;
    self.waveSpeed = waveSpeed;
    self.vx = vx;
    self.vy = vy;
  }

  fn sampleBox(
    self: ptr<PinnModel>,
    rng: Pcg32,
    nPts: i32,
    lo: ptr<f64>,
    hi: ptr<f64>,
    outPts: ptr<f64>
  ): bool {
    let ok: bool = false;
    match (self.sampler) {
      Halton => { ok = pinnSampleHaltonBox(nPts, self.dim, lo, hi, outPts); },
      LatinHypercube => { ok = pinnSampleLhsBox(rng, nPts, self.dim, lo, hi, outPts); }
    }
    return ok;
  }

  fn residual1D(
    self: ptr<PinnModel>,
    u: f64,
    u_t: f64,
    u_tt: f64,
    u_x: f64,
    u_xx: f64,
    f_x: f64
  ): f64 {
    let r: f64 = 0.0;
    match (self.pde) {
      Poisson1D => { r = pinnResidualPoisson1D(u_xx, f_x); },
      Heat1D => { r = pinnResidualHeat1D(u_t, u_xx, self.diffusivity); },
      Burgers1D => { r = pinnResidualBurgers1D(u_t, u, u_x, u_xx, self.diffusivity); },
      Wave1D => { r = pinnResidualWave1D(u_tt, u_xx, self.waveSpeed); },
      _ => { r = 0.0; }
    }
    return r;
  }

  fn residual2D(
    self: ptr<PinnModel>,
    u_t: f64,
    u_x: f64,
    u_y: f64,
    u_xx: f64,
    u_yy: f64,
    f_xy: f64
  ): f64 {
    let r: f64 = 0.0;
    match (self.pde) {
      Poisson2D => { r = pinnResidualPoisson2D(u_xx, u_yy, f_xy); },
      Heat2D => { r = pinnResidualHeat2D(u_t, u_xx, u_yy, self.diffusivity); },
      AdvDiff2D => { r = pinnResidualAdvDiff2D(u_t, self.vx, self.vy, u_x, u_y, self.diffusivity, u_xx, u_yy); },
      _ => { r = 0.0; }
    }
    return r;
  }

  fn computeLoss(
    self: ptr<PinnModel>,
    res: ptr<f64>,
    nRes: i32,
    bc: ptr<f64>,
    nBc: i32,
    ic: ptr<f64>,
    nIc: i32
  ): f64 {
    return pinnWeightedLoss(res, nRes, self.wRes, bc, nBc, self.wBc, ic, nIc, self.wIc);
  }

  fn balanceBcWeight(self: ptr<PinnModel>, gResNorm: f64, gBcNorm: f64, alpha: f64): f64 {
    self.wBc = pinnGradNormBalance(self.wBc, gResNorm, gBcNorm, alpha);
    return self.wBc;
  }
}

@no_gc
function haltonPrime(dim: i32): i32 {
  if (dim == 0) return 2;
  if (dim == 1) return 3;
  if (dim == 2) return 5;
  if (dim == 3) return 7;
  if (dim == 4) return 11;
  if (dim == 5) return 13;
  if (dim == 6) return 17;
  return 19;
}

@no_gc
export fn haltonPoint(index: i32, base: i32): f64 {
  let f: f64 = 1.0;
  let r: f64 = 0.0;
  let i: i32 = index + 1;
  let b: f64 = base as f64;
  while (i > 0) {
    f = f / b;
    r = r + f * ((i % base) as f64);
    i = i / base;
  }
  return r;
}

@no_gc
export fn pinnSampleHaltonBox(
  nPts: i32,
  dim: i32,
  lo: ptr<f64>,
  hi: ptr<f64>,
  outPts: ptr<f64>
): bool {
  if (nPts <= 0 || dim <= 0 || dim > 8) return false;
  for (let i: i32 = 0; i < nPts; i += 1) {
    for (let d: i32 = 0; d < dim; d += 1) {
      let u: f64 = haltonPoint(i, haltonPrime(d));
      outPts[i * dim + d] = lo[d] + u * (hi[d] - lo[d]);
    }
  }
  return true;
}

export fn pinnSampleLhsBox(
  rng: Pcg32,
  nPts: i32,
  dim: i32,
  lo: ptr<f64>,
  hi: ptr<f64>,
  outPts: ptr<f64>
): bool {
  if (nPts <= 0 || dim <= 0) return false;
  stdArenaInit(16);
  let mark: usize = stdArenaMark();
  let perm: ptr<i32> = stdAlloc(nPts * 4) as ptr<i32>;
  let invN: f64 = 1.0 / (nPts as f64);

  for (let d: i32 = 0; d < dim; d += 1) {
    for (let pIdx: i32 = 0; pIdx < nPts; pIdx += 1) perm[pIdx] = pIdx;
    let sIdx: i32 = nPts - 1;
    while (sIdx > 0) {
      let j: i32 = (pcg32UniformF64(rng) * ((sIdx + 1) as f64)) as i32;
      if (j < 0) j = 0;
      if (j > sIdx) j = sIdx;
      let tmp: i32 = perm[sIdx];
      perm[sIdx] = perm[j];
      perm[j] = tmp;
      sIdx -= 1;
    }
    let span: f64 = hi[d] - lo[d];
    for (let m: i32 = 0; m < nPts; m += 1) {
      let pm: i32 = perm[m];
      if (pm < 0 || pm >= nPts) { stdArenaReset(mark); return false; }
      let rv: f64 = pcg32UniformF64(rng);
      if (rv < 0.0 || rv >= 1.0) { stdArenaReset(mark); return false; }
      let u: f64 = ((pm as f64) + rv) * invN;
      outPts[m * dim + d] = lo[d] + u * span;
    }
  }

  stdArenaReset(mark);
  return true;
}

// ============================================================================
// PDE Residual Evaluators & Adaptive Loss Balancing
// ============================================================================

export fn pinnFiniteDiff2nd1D(uMinus: f64, u0: f64, uPlus: f64, h: f64): f64 {
  return (uPlus - 2.0 * u0 + uMinus) / (h * h);
}

// Poisson: -u_xx = f  =>  residual = u_xx + f
export fn pinnResidualPoisson1D(u_xx: f64, f_x: f64): f64 {
  return u_xx + f_x;
}

// Heat: u_t - alpha * u_xx = 0
export fn pinnResidualHeat1D(u_t: f64, u_xx: f64, alpha: f64): f64 {
  return u_t - alpha * u_xx;
}

// Viscous Burgers: u_t + u * u_x - nu * u_xx = 0
export fn pinnResidualBurgers1D(u_t: f64, u: f64, u_x: f64, u_xx: f64, nu: f64): f64 {
  return u_t + u * u_x - nu * u_xx;
}

// Wave: u_tt - c^2 * u_xx = 0
export fn pinnResidualWave1D(u_tt: f64, u_xx: f64, c: f64): f64 {
  return u_tt - c * c * u_xx;
}

// 2D Poisson: -(u_xx + u_yy) = f  =>  u_xx + u_yy + f = 0
export fn pinnResidualPoisson2D(u_xx: f64, u_yy: f64, f_xy: f64): f64 {
  return u_xx + u_yy + f_xy;
}

// 2D Heat: u_t - alpha * (u_xx + u_yy) = 0
export fn pinnResidualHeat2D(u_t: f64, u_xx: f64, u_yy: f64, alpha: f64): f64 {
  return u_t - alpha * (u_xx + u_yy);
}

// 2D Advection-Diffusion: u_t + vx * u_x + vy * u_y - nu * (u_xx + u_yy) = 0
export fn pinnResidualAdvDiff2D(
  u_t: f64,
  vx: f64,
  vy: f64,
  u_x: f64,
  u_y: f64,
  nu: f64,
  u_xx: f64,
  u_yy: f64
): f64 {
  return u_t + vx * u_x + vy * u_y - nu * (u_xx + u_yy);
}

@no_gc
export fn pinnMeanSquared(vals: ptr<f64>, n: i32): f64 {
  if (n <= 0) return 0.0;
  let acc: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let v: f64 = vals[i];
    acc += v * v;
  }
  return acc / (n as f64);
}

export fn pinnWeightedLoss(
  res: ptr<f64>,
  nRes: i32,
  wRes: f64,
  bc: ptr<f64>,
  nBc: i32,
  wBc: f64,
  ic: ptr<f64>,
  nIc: i32,
  wIc: f64
): f64 {
  return wRes * pinnMeanSquared(res, nRes) + wBc * pinnMeanSquared(bc, nBc) + wIc * pinnMeanSquared(ic, nIc);
}

// Wang et al. gradient-norm adaptive weight update: lambda_new = (1-alpha)*lambda + alpha*(|gRes|/|gBc|)
export fn pinnGradNormBalance(curWeight: f64, gResNorm: f64, gBcNorm: f64, alpha: f64): f64 {
  if (gBcNorm <= 1.0e-15) return curWeight;
  let ratio: f64 = gResNorm / gBcNorm;
  return (1.0 - alpha) * curWeight + alpha * ratio;
}
