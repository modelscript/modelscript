// SPDX-License-Identifier: AGPL-3.0-or-later
// Nonlinear numerical optimization: Reverse-communication BFGS quasi-Newton minimizer
// and Brent / Golden-Section 1D bracketed root-finding / minimization.

import { stdAlloc } from "../alloc/arena";
import { choleskyFactorF64, choleskySolveF64, dotF64, gemvF64 } from "../linalg/linalg";
import { fabs } from "../math/elementary";

export enum OptimStatus {
  Running = 0,
  Converged = 1,
  Singular = 2,
  InvalidInput = 3
}

// ============================================================================
// Reverse-Communication BFGS Quasi-Newton Minimizer
// Minimizes f(x) given gradient g(x).
// work: caller-provided buffer of size (n*n + 4*n) f64s:
//   [H(n*n), xPrev(n), gPrev(n), p(n), s(n)]
// ============================================================================

export struct BfgsState {
  n: i32;
  iter: i32;
  alpha: f64;
  fPrev: f64;
  converged: bool;
  hInv: ptr<f64>;
  xPrev: ptr<f64>;
  gPrev: ptr<f64>;
  p: ptr<f64>;
  s: ptr<f64>;

  fn create(n: i32): ptr<BfgsState> {
    let dim: i32 = n > 0 ? n : 1;
    let st: ptr<BfgsState> = stdAlloc(sizeof(BfgsState) as i32) as ptr<BfgsState>;
    let work: ptr<f64> = stdAlloc((dim * dim + 4 * dim) * 8) as ptr<f64>;
    st.n = dim;
    let base: usize = work as usize;
    let nn: usize = (dim * dim * 8) as usize;
    let vn: usize = (dim * 8) as usize;
    st.hInv = work;
    st.xPrev = (base + nn) as ptr<f64>;
    st.gPrev = (base + nn + vn) as ptr<f64>;
    st.p = (base + nn + vn * (2 as usize)) as ptr<f64>;
    st.s = (base + nn + vn * (3 as usize)) as ptr<f64>;
    bfgsResetKernel(st);
    return st;
  }

  fn reset(self: ptr<BfgsState>): void {
    bfgsResetKernel(self);
  }

  fn step(self: ptr<BfgsState>, x: ptr<f64>, fx: f64, grad: ptr<f64>, tol: f64): OptimStatus {
    if (self.n <= 0) return OptimStatus.InvalidInput;
    if (bfgsStepKernel(self, x, fx, grad, tol)) return OptimStatus.Converged;
    return OptimStatus.Running;
  }

  fn status(self: ptr<BfgsState>): OptimStatus {
    return self.converged ? OptimStatus.Converged : OptimStatus.Running;
  }
}

@no_gc
export fn bfgsResetKernel(st: ptr<BfgsState>): void {
  let n: i32 = st.n;
  st.iter = 0;
  st.alpha = 1.0;
  st.fPrev = 0.0;
  st.converged = false;
  for (let i: i32 = 0; i < n * n; i += 1) st.hInv[i] = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    st.hInv[i * n + i] = 1.0;
    st.xPrev[i] = 0.0;
    st.gPrev[i] = 0.0;
    st.p[i] = 0.0;
    st.s[i] = 0.0;
  }
}

@no_gc
export fn bfgsStepKernel(st: ptr<BfgsState>, x: ptr<f64>, fx: f64, grad: ptr<f64>, tol: f64): bool {
  let n: i32 = st.n;
  let maxG: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let ag: f64 = fabs(grad[i]);
    if (ag > maxG) maxG = ag;
  }
  if (maxG <= tol) {
    st.converged = true;
    return true;
  }

  if (st.iter > 0) {
    for (let i: i32 = 0; i < n; i += 1) {
      st.s[i] = x[i] - st.xPrev[i];
      st.p[i] = grad[i] - st.gPrev[i];
    }
    let sy: f64 = dotF64(n, st.s, st.p);
    if (sy > 1.0e-14) {
      let rho: f64 = 1.0 / sy;
      gemvF64(n, n, 1.0, st.hInv, st.p, 0.0, st.xPrev);
      let yHy: f64 = dotF64(n, st.p, st.xPrev);
      let coeff: f64 = (1.0 + rho * yHy) * rho;
      for (let i: i32 = 0; i < n; i += 1) {
        let si: f64 = st.s[i];
        let hyi: f64 = st.xPrev[i];
        for (let j: i32 = 0; j < n; j += 1) {
          st.hInv[i * n + j] += coeff * si * st.s[j] - rho * (hyi * st.s[j] + si * st.xPrev[j]);
        }
      }
    }
  }

  gemvF64(n, n, -1.0, st.hInv, grad, 0.0, st.p);
  let slope: f64 = dotF64(n, grad, st.p);
  let stepLen: f64 = 1.0;
  if (slope >= 0.0) {
    for (let i: i32 = 0; i < n; i += 1) st.p[i] = -grad[i];
    stepLen = 0.1;
  }

  for (let i: i32 = 0; i < n; i += 1) {
    st.xPrev[i] = x[i];
    st.gPrev[i] = grad[i];
    x[i] += stepLen * st.p[i];
  }
  st.fPrev = fx;
  st.alpha = stepLen;
  st.iter += 1;
  return false;
}

export fn bfgsInit(st: BfgsState, n: i32, work: ptr<f64>): void {
  st.n = n;
  st.iter = 0;
  st.alpha = 1.0;
  st.fPrev = 0.0;
  st.converged = false;
  let base: usize = work as usize;
  let nn: usize = (n * n * 8) as usize;
  let vn: usize = (n * 8) as usize;
  st.hInv = work;
  st.xPrev = (base + nn) as ptr<f64>;
  st.gPrev = (base + nn + vn) as ptr<f64>;
  st.p = (base + nn + vn * (2 as usize)) as ptr<f64>;
  st.s = (base + nn + vn * (3 as usize)) as ptr<f64>;

  for (let i: i32 = 0; i < n * n; i += 1) st.hInv[i] = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    st.hInv[i * n + i] = 1.0;
    st.xPrev[i] = 0.0;
    st.gPrev[i] = 0.0;
    st.p[i] = 0.0;
    st.s[i] = 0.0;
  }
}

// Perform one BFGS update + Armijo-damped step given current x, f(x), grad(x).
// Returns true if converged (||grad||_inf <= tol), false otherwise.
export fn bfgsStep(st: BfgsState, x: ptr<f64>, fx: f64, grad: ptr<f64>, tol: f64): bool {
  let n: i32 = st.n;
  let maxG: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let ag: f64 = fabs(grad[i]);
    if (ag > maxG) maxG = ag;
  }
  if (maxG <= tol) {
    st.converged = true;
    return true;
  }

  if (st.iter > 0) {
    // s = x - xPrev, y (stored in st.s temporarily? no, use st.p as y) = grad - gPrev
    for (let i: i32 = 0; i < n; i += 1) {
      st.s[i] = x[i] - st.xPrev[i];
      st.p[i] = grad[i] - st.gPrev[i]; // p temporarily holds y
    }
    let sy: f64 = dotF64(n, st.s, st.p);
    if (sy > 1.0e-14) {
      let rho: f64 = 1.0 / sy;
      // Compute Hy = H * y into xPrev temporarily (we'll overwrite xPrev after)
      gemvF64(n, n, 1.0, st.hInv, st.p, 0.0, st.xPrev);
      let yHy: f64 = dotF64(n, st.p, st.xPrev);
      let coeff: f64 = (1.0 + rho * yHy) * rho;
      for (let i: i32 = 0; i < n; i += 1) {
        let si: f64 = st.s[i];
        let hyi: f64 = st.xPrev[i];
        for (let j: i32 = 0; j < n; j += 1) {
          st.hInv[i * n + j] += coeff * si * st.s[j] - rho * (hyi * st.s[j] + si * st.xPrev[j]);
        }
      }
    }
  }

  // Search direction p = -H * grad
  gemvF64(n, n, -1.0, st.hInv, grad, 0.0, st.p);
  let slope: f64 = dotF64(n, grad, st.p);
  let stepLen: f64 = 1.0;
  if (slope >= 0.0) {
    // Fallback to steepest descent if H lost positive definiteness
    for (let i: i32 = 0; i < n; i += 1) st.p[i] = -grad[i];
    stepLen = 0.1;
  }

  // Save current state and update x <- x + stepLen * p
  for (let i: i32 = 0; i < n; i += 1) {
    st.xPrev[i] = x[i];
    st.gPrev[i] = grad[i];
    x[i] += stepLen * st.p[i];
  }
  st.fPrev = fx;
  st.alpha = stepLen;
  st.iter += 1;
  return false;
}

// ============================================================================
// 1D Bisection / Illinois Regula-Falsi Root Finder (Reverse-Communication)
// ============================================================================

export struct RootBracket {
  a: f64;
  b: f64;
  fa: f64;
  fb: f64;
  x: f64;
  converged: bool;

  fn create(a: f64, b: f64, fa: f64, fb: f64): ptr<RootBracket> {
    let rb: ptr<RootBracket> = stdAlloc(sizeof(RootBracket) as i32) as ptr<RootBracket>;
    rootBracketResetKernel(rb, a, b, fa, fb);
    return rb;
  }

  fn reset(self: ptr<RootBracket>, a: f64, b: f64, fa: f64, fb: f64): void {
    rootBracketResetKernel(self, a, b, fa, fb);
  }

  fn step(self: ptr<RootBracket>, fx: f64, tol: f64): OptimStatus {
    if (rootBracketUpdateKernel(self, fx, tol)) return OptimStatus.Converged;
    return OptimStatus.Running;
  }

  fn status(self: ptr<RootBracket>): OptimStatus {
    return self.converged ? OptimStatus.Converged : OptimStatus.Running;
  }
}

@no_gc
export fn rootBracketResetKernel(rb: ptr<RootBracket>, a: f64, b: f64, fa: f64, fb: f64): void {
  rb.a = a;
  rb.b = b;
  rb.fa = fa;
  rb.fb = fb;
  rb.x = 0.5 * (a + b);
  rb.converged = false;
}

@no_gc
export fn rootBracketUpdateKernel(rb: ptr<RootBracket>, fx: f64, tol: f64): bool {
  if (fabs(fx) <= tol || fabs(rb.b - rb.a) <= tol) {
    rb.converged = true;
    return true;
  }
  if ((rb.fa < 0.0 && fx < 0.0) || (rb.fa > 0.0 && fx > 0.0)) {
    rb.a = rb.x;
    rb.fa = fx;
  } else {
    rb.b = rb.x;
    rb.fb = fx;
  }
  rb.x = 0.5 * (rb.a + rb.b);
  return false;
}

export fn rootBracketInit(rb: RootBracket, a: f64, b: f64, fa: f64, fb: f64): void {
  rb.a = a;
  rb.b = b;
  rb.fa = fa;
  rb.fb = fb;
  rb.x = 0.5 * (a + b);
  rb.converged = false;
}

export fn rootBracketUpdate(rb: RootBracket, fx: f64, tol: f64): bool {
  if (fabs(fx) <= tol || fabs(rb.b - rb.a) <= tol) {
    rb.converged = true;
    return true;
  }
  if ((rb.fa < 0.0 && fx < 0.0) || (rb.fa > 0.0 && fx > 0.0)) {
    rb.a = rb.x;
    rb.fa = fx;
  } else {
    rb.b = rb.x;
    rb.fb = fx;
  }
  rb.x = 0.5 * (rb.a + rb.b);
  return false;
}

// ============================================================================
// Reverse-Communication L-BFGS (Limited-Memory BFGS, history m)
// work: caller buffer of size (2*m*n + 4*n + 3*m) f64s:
//   [sHist(m*n), yHist(m*n), xPrev(n), gPrev(n), q(n), r(n), rho(m), alpha(m), beta(m)]
// ============================================================================

export struct LbfgsState {
  n: i32;
  m: i32;
  iter: i32;
  histLen: i32;
  head: i32;
  sHist: ptr<f64>;
  yHist: ptr<f64>;
  xPrev: ptr<f64>;
  gPrev: ptr<f64>;
  q: ptr<f64>;
  r: ptr<f64>;
  rho: ptr<f64>;
  alpha: ptr<f64>;

  fn create(n: i32, m: i32): ptr<LbfgsState> {
    let dim: i32 = n > 0 ? n : 1;
    let hist: i32 = m > 0 ? m : 8;
    let st: ptr<LbfgsState> = stdAlloc(sizeof(LbfgsState) as i32) as ptr<LbfgsState>;
    let work: ptr<f64> = stdAlloc((2 * hist * dim + 4 * dim + 3 * hist) * 8) as ptr<f64>;
    st.n = dim;
    st.m = hist;
    st.iter = 0;
    st.histLen = 0;
    st.head = 0;
    let base: usize = work as usize;
    let mn: usize = (hist * dim * 8) as usize;
    let vn: usize = (dim * 8) as usize;
    let vm: usize = (hist * 8) as usize;
    st.sHist = work;
    st.yHist = (base + mn) as ptr<f64>;
    st.xPrev = (base + mn * (2 as usize)) as ptr<f64>;
    st.gPrev = (base + mn * (2 as usize) + vn) as ptr<f64>;
    st.q = (base + mn * (2 as usize) + vn * (2 as usize)) as ptr<f64>;
    st.r = (base + mn * (2 as usize) + vn * (3 as usize)) as ptr<f64>;
    st.rho = (base + mn * (2 as usize) + vn * (4 as usize)) as ptr<f64>;
    st.alpha = (base + mn * (2 as usize) + vn * (4 as usize) + vm) as ptr<f64>;
    return st;
  }

  fn reset(self: ptr<LbfgsState>): void {
    self.iter = 0;
    self.histLen = 0;
    self.head = 0;
  }

  fn step(self: ptr<LbfgsState>, x: ptr<f64>, grad: ptr<f64>, stepSize: f64, tol: f64): OptimStatus {
    if (self.n <= 0) return OptimStatus.InvalidInput;
    if (lbfgsStepKernel(self, x, grad, stepSize, tol)) return OptimStatus.Converged;
    return OptimStatus.Running;
  }
}

@no_gc
export fn lbfgsStepKernel(st: ptr<LbfgsState>, x: ptr<f64>, grad: ptr<f64>, stepSize: f64, tol: f64): bool {
  let n: i32 = st.n;
  let m: i32 = st.m;
  let maxG: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let ag: f64 = fabs(grad[i]);
    if (ag > maxG) maxG = ag;
  }
  if (maxG <= tol) return true;

  if (st.iter > 0) {
    let slot: i32 = st.head;
    let sPtr: ptr<f64> = ((st.sHist as usize) + ((slot * n * 8) as usize)) as ptr<f64>;
    let yPtr: ptr<f64> = ((st.yHist as usize) + ((slot * n * 8) as usize)) as ptr<f64>;
    for (let i: i32 = 0; i < n; i += 1) {
      sPtr[i] = x[i] - st.xPrev[i];
      yPtr[i] = grad[i] - st.gPrev[i];
    }
    let sy: f64 = dotF64(n, sPtr, yPtr);
    if (sy > 1.0e-14) {
      st.rho[slot] = 1.0 / sy;
      st.head = (slot + 1) % m;
      if (st.histLen < m) st.histLen += 1;
    }
  }

  for (let i: i32 = 0; i < n; i += 1) st.q[i] = grad[i];

  let count: i32 = st.histLen;
  let k: i32 = 0;
  while (k < count) {
    let idx: i32 = (st.head - 1 - k + m * 2) % m;
    let sPtr: ptr<f64> = ((st.sHist as usize) + ((idx * n * 8) as usize)) as ptr<f64>;
    let yPtr: ptr<f64> = ((st.yHist as usize) + ((idx * n * 8) as usize)) as ptr<f64>;
    let a: f64 = st.rho[idx] * dotF64(n, sPtr, st.q);
    st.alpha[k] = a;
    for (let i: i32 = 0; i < n; i += 1) st.q[i] -= a * yPtr[i];
    k += 1;
  }

  let gamma: f64 = 1.0;
  if (count > 0) {
    let last: i32 = (st.head - 1 + m) % m;
    let sPtr: ptr<f64> = ((st.sHist as usize) + ((last * n * 8) as usize)) as ptr<f64>;
    let yPtr: ptr<f64> = ((st.yHist as usize) + ((last * n * 8) as usize)) as ptr<f64>;
    let yy: f64 = dotF64(n, yPtr, yPtr);
    if (yy > 1.0e-14) gamma = dotF64(n, sPtr, yPtr) / yy;
  }
  for (let i: i32 = 0; i < n; i += 1) st.r[i] = gamma * st.q[i];

  k = count - 1;
  while (k >= 0) {
    let idx: i32 = (st.head - 1 - k + m * 2) % m;
    let sPtr: ptr<f64> = ((st.sHist as usize) + ((idx * n * 8) as usize)) as ptr<f64>;
    let yPtr: ptr<f64> = ((st.yHist as usize) + ((idx * n * 8) as usize)) as ptr<f64>;
    let b: f64 = st.rho[idx] * dotF64(n, yPtr, st.r);
    let diff: f64 = st.alpha[k] - b;
    for (let i: i32 = 0; i < n; i += 1) st.r[i] += diff * sPtr[i];
    k -= 1;
  }

  for (let i: i32 = 0; i < n; i += 1) {
    st.xPrev[i] = x[i];
    st.gPrev[i] = grad[i];
    x[i] -= stepSize * st.r[i];
  }
  st.iter += 1;
  return false;
}

export fn lbfgsInit(st: LbfgsState, n: i32, m: i32, work: ptr<f64>): void {
  st.n = n;
  st.m = m > 0 ? m : 8;
  st.iter = 0;
  st.histLen = 0;
  st.head = 0;
  let base: usize = work as usize;
  let mn: usize = (st.m * n * 8) as usize;
  let vn: usize = (n * 8) as usize;
  let vm: usize = (st.m * 8) as usize;
  st.sHist = work;
  st.yHist = (base + mn) as ptr<f64>;
  st.xPrev = (base + mn * (2 as usize)) as ptr<f64>;
  st.gPrev = (base + mn * (2 as usize) + vn) as ptr<f64>;
  st.q = (base + mn * (2 as usize) + vn * (2 as usize)) as ptr<f64>;
  st.r = (base + mn * (2 as usize) + vn * (3 as usize)) as ptr<f64>;
  st.rho = (base + mn * (2 as usize) + vn * (4 as usize)) as ptr<f64>;
  st.alpha = (base + mn * (2 as usize) + vn * (4 as usize) + vm) as ptr<f64>;
}

export fn lbfgsStep(st: LbfgsState, x: ptr<f64>, grad: ptr<f64>, stepSize: f64, tol: f64): bool {
  let n: i32 = st.n;
  let m: i32 = st.m;
  let maxG: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let ag: f64 = fabs(grad[i]);
    if (ag > maxG) maxG = ag;
  }
  if (maxG <= tol) return true;

  if (st.iter > 0) {
    let slot: i32 = st.head;
    let sPtr: ptr<f64> = ((st.sHist as usize) + ((slot * n * 8) as usize)) as ptr<f64>;
    let yPtr: ptr<f64> = ((st.yHist as usize) + ((slot * n * 8) as usize)) as ptr<f64>;
    for (let i: i32 = 0; i < n; i += 1) {
      sPtr[i] = x[i] - st.xPrev[i];
      yPtr[i] = grad[i] - st.gPrev[i];
    }
    let sy: f64 = dotF64(n, sPtr, yPtr);
    if (sy > 1.0e-14) {
      st.rho[slot] = 1.0 / sy;
      st.head = (slot + 1) % m;
      if (st.histLen < m) st.histLen += 1;
    }
  }

  for (let i: i32 = 0; i < n; i += 1) st.q[i] = grad[i];

  // Two-loop recursion
  let count: i32 = st.histLen;
  let k: i32 = 0;
  while (k < count) {
    let idx: i32 = (st.head - 1 - k + m * 2) % m;
    let sPtr: ptr<f64> = ((st.sHist as usize) + ((idx * n * 8) as usize)) as ptr<f64>;
    let yPtr: ptr<f64> = ((st.yHist as usize) + ((idx * n * 8) as usize)) as ptr<f64>;
    let a: f64 = st.rho[idx] * dotF64(n, sPtr, st.q);
    st.alpha[k] = a;
    for (let i: i32 = 0; i < n; i += 1) st.q[i] -= a * yPtr[i];
    k += 1;
  }

  let gamma: f64 = 1.0;
  if (count > 0) {
    let last: i32 = (st.head - 1 + m) % m;
    let sPtr: ptr<f64> = ((st.sHist as usize) + ((last * n * 8) as usize)) as ptr<f64>;
    let yPtr: ptr<f64> = ((st.yHist as usize) + ((last * n * 8) as usize)) as ptr<f64>;
    let yy: f64 = dotF64(n, yPtr, yPtr);
    if (yy > 1.0e-14) gamma = dotF64(n, sPtr, yPtr) / yy;
  }
  for (let i: i32 = 0; i < n; i += 1) st.r[i] = gamma * st.q[i];

  k = count - 1;
  while (k >= 0) {
    let idx: i32 = (st.head - 1 - k + m * 2) % m;
    let sPtr: ptr<f64> = ((st.sHist as usize) + ((idx * n * 8) as usize)) as ptr<f64>;
    let yPtr: ptr<f64> = ((st.yHist as usize) + ((idx * n * 8) as usize)) as ptr<f64>;
    let b: f64 = st.rho[idx] * dotF64(n, yPtr, st.r);
    let diff: f64 = st.alpha[k] - b;
    for (let i: i32 = 0; i < n; i += 1) st.r[i] += diff * sPtr[i];
    k -= 1;
  }

  for (let i: i32 = 0; i < n; i += 1) {
    st.xPrev[i] = x[i];
    st.gPrev[i] = grad[i];
    x[i] -= stepSize * st.r[i];
  }
  st.iter += 1;
  return false;
}

// ============================================================================
// Levenberg-Marquardt Nonlinear Least Squares Step:
// Solves (J^T * J + lambda * diag(J^T * J)) * dx = -J^T * r
// `work` must have size >= (n*n + 2*n) f64s.
// ============================================================================

export struct LmSolver {
  m: i32;
  n: i32;
  stepsTaken: i32;
  lastStatus: OptimStatus;
  work: ptr<f64>;

  fn create(m: i32, n: i32): ptr<LmSolver> {
    let dimN: i32 = n > 0 ? n : 1;
    let s: ptr<LmSolver> = stdAlloc(sizeof(LmSolver) as i32) as ptr<LmSolver>;
    s.m = m;
    s.n = n;
    s.stepsTaken = 0;
    s.lastStatus = OptimStatus.Running;
    s.work = stdAlloc((dimN * dimN + 2 * dimN) * 8) as ptr<f64>;
    return s;
  }

  fn reset(self: ptr<LmSolver>): void {
    self.stepsTaken = 0;
    self.lastStatus = OptimStatus.Running;
  }

  fn step(self: ptr<LmSolver>, x: ptr<f64>, rVec: ptr<f64>, jac: ptr<f64>, lambda: f64): OptimStatus {
    if (self.m <= 0 || self.n <= 0) {
      self.lastStatus = OptimStatus.InvalidInput;
      return self.lastStatus;
    }
    if (!lmStepF64(self.m, self.n, x, rVec, jac, lambda, self.work)) {
      self.lastStatus = OptimStatus.Singular;
      return self.lastStatus;
    }
    self.stepsTaken += 1;
    self.lastStatus = OptimStatus.Running;
    return self.lastStatus;
  }

  fn status(self: ptr<LmSolver>): OptimStatus {
    return self.lastStatus;
  }
}

export fn lmStepF64(
  m: i32,
  n: i32,
  x: ptr<f64>,
  rVec: ptr<f64>,
  jac: ptr<f64>,
  lambda: f64,
  work: ptr<f64>
): bool {
  if (m <= 0 || n <= 0) return false;
  let jtj: ptr<f64> = work;
  let rhs: ptr<f64> = ((work as usize) + ((n * n * 8) as usize)) as ptr<f64>;
  let dx: ptr<f64> = ((work as usize) + (((n * n + n) * 8) as usize)) as ptr<f64>;

  for (let i: i32 = 0; i < n; i += 1) {
    let accR: f64 = 0.0;
    for (let row: i32 = 0; row < m; row += 1) {
      accR -= jac[row * n + i] * rVec[row];
    }
    rhs[i] = accR;

    for (let j: i32 = 0; j <= i; j += 1) {
      let acc: f64 = 0.0;
      for (let row: i32 = 0; row < m; row += 1) {
        acc += jac[row * n + i] * jac[row * n + j];
      }
      if (i == j) acc += lambda * (acc > 1.0e-12 ? acc : 1.0);
      jtj[i * n + j] = acc;
      jtj[j * n + i] = acc;
    }
  }

  if (!choleskyFactorF64(n, jtj)) return false;
  choleskySolveF64(n, jtj, rhs, dx);
  for (let i: i32 = 0; i < n; i += 1) x[i] += dx[i];
  return true;
}
