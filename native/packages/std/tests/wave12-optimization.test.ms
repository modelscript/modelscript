// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 12D: Zero-alloc numerical optimization (Golden Section, Brent 1D, Nelder-Mead, BFGS, L-BFGS).
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { abs, cos, sin } from "@modelscript/std/core/math";
import {
  MultiOptResult,
  OptResult,
  bfgsMinimize,
  brentMin1D,
  goldenSectionMin,
  lbfgsMinimize,
  nelderMead,
} from "@modelscript/std/math/opt";

// Context struct for 1D shifted quadratic: f(x) = (x - shift)^2 + offset.
struct QuadCtx1D {
  shift: f64;
  offset: f64;
}

function fQuad1D(x: f64, ctx: usize): f64 {
  unsafe {
    let c = ctx as QuadCtx1D*;
    let d = x - c.shift;
    return d * d + c.offset;
  }
}

// Smooth non-quadratic 1D objective: f(x) = x^2 - 4 * sin(x) on [0, 3].
// Unique minimizer satisfies 2x - 4*cos(x) = 0 -> x* ~= 1.0298665293222589.
const SIN_QUAD_X_STAR: f64 = 1.0298665293222589;

function fSinQuad1D(x: f64, ctx: usize): f64 {
  let _unused = ctx;
  return x * x - 4.0 * sin(x);
}

// 2D Rosenbrock: f(x, y) = (1 - x)^2 + 100 * (y - x^2)^2, minimum at (1, 1) with f* = 0.
function fRosenbrock2D(x: f64*, n: isize, ctx: usize): f64 {
  let _n = n;
  let _c = ctx;
  unsafe {
    let dx = 1.0 - x[0];
    let dy = x[1] - x[0] * x[0];
    return dx * dx + 100.0 * dy * dy;
  }
}

function fgRosenbrock2D(x: f64*, g: f64*, n: isize, ctx: usize): f64 {
  let _n = n;
  let _c = ctx;
  unsafe {
    let x0 = x[0];
    let x1 = x[1];
    let t1 = 1.0 - x0;
    let t2 = x1 - x0 * x0;
    g[0] = -2.0 * t1 - 400.0 * x0 * t2;
    g[1] = 200.0 * t2;
    return t1 * t1 + 100.0 * t2 * t2;
  }
}

// 3D shifted quadratic: (x0 - 1.5)^2 + 2*(x1 + 2.0)^2 + 3*(x2 - 0.5)^2.
function fShiftedQuad3D(x: f64*, n: isize, ctx: usize): f64 {
  let _n = n;
  let _c = ctx;
  unsafe {
    let d0 = x[0] - 1.5;
    let d1 = x[1] + 2.0;
    let d2 = x[2] - 0.5;
    return d0 * d0 + 2.0 * d1 * d1 + 3.0 * d2 * d2;
  }
}

// 4D ill-conditioned quadratic (condition number kappa = 1000):
// f(x) = 0.5 * sum_i w_i * (x_i - target_i)^2, w = [1, 10, 100, 1000].
function fgIllCondQuad4D(x: f64*, g: f64*, n: isize, ctx: usize): f64 {
  let _n = n;
  let _c = ctx;
  unsafe {
    let d0 = x[0] - 1.0;
    let d1 = x[1] + 2.0;
    let d2 = x[2] - 3.0;
    let d3 = x[3] + 4.0;
    g[0] = 1.0 * d0;
    g[1] = 10.0 * d1;
    g[2] = 100.0 * d2;
    g[3] = 1000.0 * d3;
    return 0.5 * (1.0 * d0 * d0 + 10.0 * d1 * d1 + 100.0 * d2 * d2 + 1000.0 * d3 * d3);
  }
}

// Extended 10D Rosenbrock (coupled pairs):
// f(x) = sum_{k=0}^{n/2-1} [ 100 * (x_{2k+1} - x_{2k}^2)^2 + (1 - x_{2k})^2 ].
// Global minimum at x* = (1, 1, ..., 1), f* = 0.
function fgExtRosenbrock(x: f64*, g: f64*, n: isize, ctx: usize): f64 {
  let _c = ctx;
  let fx = 0.0;
  let i: isize = 0;
  while (i + 1 < n) {
    unsafe {
      let x0 = x[i];
      let x1 = x[i + 1];
      let t1 = 1.0 - x0;
      let t2 = x1 - x0 * x0;
      g[i] = -2.0 * t1 - 400.0 * x0 * t2;
      g[i + 1] = 200.0 * t2;
      fx += t1 * t1 + 100.0 * t2 * t2;
    }
    i += 2;
  }
  return fx;
}

@effects(no_alloc)
function run1DKernel(ctxPtr: usize): i32 {
  // 1) Shifted quadratic (x - 2)^2 + 1 on [0, 5]
  let gs1: OptResult = goldenSectionMin(fQuad1D, ctxPtr, 0.0, 5.0, 1e-8, 200);
  if (!gs1.converged) return 1;
  if (abs(gs1.x - 2.0) >= 1e-6 || abs(gs1.fx - 1.0) >= 1e-12) return 2;

  let br1: OptResult = brentMin1D(fQuad1D, ctxPtr, 0.0, 5.0, 1e-11, 100);
  if (!br1.converged) return 3;
  if (abs(br1.x - 2.0) >= 1e-10 || abs(br1.fx - 1.0) >= 1e-14) return 4;
  if (br1.iters >= gs1.iters) return 5;

  // 2) Reversed bounds [5, 0] swap automatically.
  let gsRev: OptResult = goldenSectionMin(fQuad1D, ctxPtr, 5.0, 0.0, 1e-8, 200);
  if (!gsRev.converged || abs(gsRev.x - 2.0) >= 1e-6) return 6;
  let brRev: OptResult = brentMin1D(fQuad1D, ctxPtr, 5.0, 0.0, 1e-11, 100);
  if (!brRev.converged || abs(brRev.x - 2.0) >= 1e-10) return 7;

  // 3) Smooth non-quadratic x^2 - 4*sin(x) on [0, 3].
  // Note: f(x*) ~= -2.3683 is non-zero, so IEEE-754 f64 quantization creates a flat floor
  // of width ~sqrt(2*eps*|f*|/f'') ~= 1.4e-8 for any derivative-free 1D minimizer.
  let gs2: OptResult = goldenSectionMin(fSinQuad1D, 0, 0.0, 3.0, 1e-8, 200);
  if (!gs2.converged || abs(gs2.x - SIN_QUAD_X_STAR) >= 1e-6) return 8;

  let br2: OptResult = brentMin1D(fSinQuad1D, 0, 0.0, 3.0, 1e-11, 100);
  if (!br2.converged || abs(br2.x - SIN_QUAD_X_STAR) >= 1e-7) return 9;
  if (abs(br2.fx - (-2.368296005111775)) >= 1e-14) return 22;
  let deriv = 2.0 * br2.x - 4.0 * cos(br2.x);
  if (abs(deriv) >= 1e-7) return 10;
  if (br2.iters >= gs2.iters) return 11;

  // 4) Edge cases: degenerate interval, invalid tol, invalid maxIter, non-finite bound.
  let eq1: OptResult = goldenSectionMin(fQuad1D, ctxPtr, 2.0, 2.0, 1e-8, 10);
  if (!eq1.converged || eq1.x != 2.0 || eq1.iters != 0) return 12;
  let eq2: OptResult = brentMin1D(fQuad1D, ctxPtr, 2.0, 2.0, 1e-8, 10);
  if (!eq2.converged || eq2.x != 2.0 || eq2.iters != 0) return 13;

  let nan = 0.0 / 0.0;
  if (goldenSectionMin(fQuad1D, ctxPtr, 0.0, 5.0, 0.0, 100).converged) return 14;
  if (goldenSectionMin(fQuad1D, ctxPtr, 0.0, 5.0, -1e-6, 100).converged) return 15;
  if (goldenSectionMin(fQuad1D, ctxPtr, 0.0, 5.0, 1e-6, 0).converged) return 16;
  if (goldenSectionMin(fQuad1D, ctxPtr, nan, 5.0, 1e-6, 100).converged) return 17;
  if (brentMin1D(fQuad1D, ctxPtr, 0.0, 5.0, 0.0, 100).converged) return 18;
  if (brentMin1D(fQuad1D, ctxPtr, 0.0, 5.0, -1e-6, 100).converged) return 19;
  if (brentMin1D(fQuad1D, ctxPtr, 0.0, 5.0, 1e-6, 0).converged) return 20;
  if (brentMin1D(fQuad1D, ctxPtr, 0.0, nan, 1e-6, 100).converged) return 21;

  return 0;
}

export function test_1d_golden_and_brent_no_alloc(): i32 {
  arenaInit(4);
  unsafe {
    let ctx = alloc(16) as QuadCtx1D*;
    ctx.shift = 2.0;
    ctx.offset = 1.0;

    let m0 = arenaAllocatedBytes();
    let rc = run1DKernel(ctx as usize);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}

@effects(no_alloc)
function runNelderMeadKernel(
  x2: f64*,
  s2: f64*,
  f2: f64*,
  w2: f64*,
  x3: f64*,
  s3: f64*,
  f3: f64*,
  w3: f64*
): i32 {
  // 1) 2D Rosenbrock from (-1.2, 1.0)
  unsafe {
    x2[0] = -1.2;
    x2[1] = 1.0;
  }
  let r1: MultiOptResult = nelderMead(fRosenbrock2D, 0, x2, s2, f2, w2, 2, 0.25, 1e-10, 2000);
  if (!r1.converged) return 1;
  if (r1.fx >= 1e-12) return 2;
  unsafe { if (abs(x2[0] - 1.0) >= 1e-6 || abs(x2[1] - 1.0) >= 1e-6) return 3; }

  // 2) 3D shifted quadratic with default step (0.0 -> 0.05)
  unsafe {
    x3[0] = 0.0;
    x3[1] = 0.0;
    x3[2] = 0.0;
  }
  let r2: MultiOptResult = nelderMead(fShiftedQuad3D, 0, x3, s3, f3, w3, 3, 0.0, 1e-10, 2000);
  if (!r2.converged) return 4;
  if (r2.fx >= 1e-12) return 5;
  unsafe { if (abs(x3[0] - 1.5) >= 1e-6 || abs(x3[1] + 2.0) >= 1e-6 || abs(x3[2] - 0.5) >= 1e-6) return 6; }

  // 3) Starting already at minimum converges cleanly.
  unsafe {
    x2[0] = 1.0;
    x2[1] = 1.0;
  }
  let rMin: MultiOptResult = nelderMead(fRosenbrock2D, 0, x2, s2, f2, w2, 2, 0.05, 1e-10, 500);
  if (!rMin.converged || rMin.fx >= 1e-16) return 7;

  // 4) Invalid dimensions / parameters return converged == false.
  if (nelderMead(fRosenbrock2D, 0, x2, s2, f2, w2, 0, 0.1, 1e-8, 100).converged) return 8;
  if (nelderMead(fRosenbrock2D, 0, x2, s2, f2, w2, -1, 0.1, 1e-8, 100).converged) return 9;
  if (nelderMead(fRosenbrock2D, 0, x2, s2, f2, w2, 2, 0.1, 0.0, 100).converged) return 10;
  if (nelderMead(fRosenbrock2D, 0, x2, s2, f2, w2, 2, 0.1, 1e-8, 0).converged) return 11;

  return 0;
}

export function test_nelder_mead_no_alloc(): i32 {
  arenaInit(4);
  unsafe {
    let x2 = alloc(2 * 8) as f64*;
    let s2 = alloc(3 * 2 * 8) as f64*;
    let f2 = alloc(3 * 8) as f64*;
    let w2 = alloc(4 * 2 * 8) as f64*;

    let x3 = alloc(3 * 8) as f64*;
    let s3 = alloc(4 * 3 * 8) as f64*;
    let f3 = alloc(4 * 8) as f64*;
    let w3 = alloc(4 * 3 * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc = runNelderMeadKernel(x2, s2, f2, w2, x3, s3, f3, w3);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}

@effects(no_alloc)
function runBfgsKernel(
  x2: f64*,
  h2: f64*,
  w2: f64*,
  x4: f64*,
  h4: f64*,
  w4: f64*
): i32 {
  // 1) 2D Rosenbrock from (-1.2, 1.0)
  unsafe {
    x2[0] = -1.2;
    x2[1] = 1.0;
  }
  let r1: MultiOptResult = bfgsMinimize(fgRosenbrock2D, 0, x2, h2, w2, 2, 1e-10, 500);
  if (!r1.converged) return 1;
  if (r1.fx >= 1e-12) return 2;
  if (r1.gradNorm > 1e-10) return 3;
  unsafe { if (abs(x2[0] - 1.0) >= 1e-7 || abs(x2[1] - 1.0) >= 1e-7) return 4; }

  // 2) 4D ill-conditioned quadratic (kappa = 1000)
  unsafe {
    x4[0] = -5.0;
    x4[1] = 4.0;
    x4[2] = -3.0;
    x4[3] = 2.0;
  }
  let r2: MultiOptResult = bfgsMinimize(fgIllCondQuad4D, 0, x4, h4, w4, 4, 1e-10, 500);
  if (!r2.converged) return 5;
  if (r2.fx >= 1e-16) return 6;
  if (r2.gradNorm > 1e-10) return 7;
  unsafe {
    if (abs(x4[0] - 1.0) >= 1e-8) return 8;
    if (abs(x4[1] + 2.0) >= 1e-8) return 9;
    if (abs(x4[2] - 3.0) >= 1e-8) return 10;
    if (abs(x4[3] + 4.0) >= 1e-8) return 11;
  }

  // 3) Already at minimum returns immediately with iters == 0.
  unsafe {
    x2[0] = 1.0;
    x2[1] = 1.0;
  }
  let rMin: MultiOptResult = bfgsMinimize(fgRosenbrock2D, 0, x2, h2, w2, 2, 1e-10, 100);
  if (!rMin.converged || rMin.iters != 0 || rMin.evals != 1) return 12;

  // 4) Invalid dimensions / parameters return converged == false.
  if (bfgsMinimize(fgRosenbrock2D, 0, x2, h2, w2, 0, 1e-8, 100).converged) return 13;
  if (bfgsMinimize(fgRosenbrock2D, 0, x2, h2, w2, -3, 1e-8, 100).converged) return 14;
  if (bfgsMinimize(fgRosenbrock2D, 0, x2, h2, w2, 2, 0.0, 100).converged) return 15;
  if (bfgsMinimize(fgRosenbrock2D, 0, x2, h2, w2, 2, 1e-8, 0).converged) return 16;

  return 0;
}

export function test_bfgs_no_alloc(): i32 {
  arenaInit(4);
  unsafe {
    let x2 = alloc(2 * 8) as f64*;
    let h2 = alloc(2 * 2 * 8) as f64*;
    let w2 = alloc(6 * 2 * 8) as f64*;

    let x4 = alloc(4 * 8) as f64*;
    let h4 = alloc(4 * 4 * 8) as f64*;
    let w4 = alloc(6 * 4 * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc = runBfgsKernel(x2, h2, w2, x4, h4, w4);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}

@effects(no_alloc)
function runLbfgsKernel(x: f64*, work: f64*): i32 {
  let n: isize = 10;
  let m: isize = 6;

  // 1) 10D extended Rosenbrock from standard (-1.2, 1.0, -1.2, 1.0, ...)
  let i: isize = 0;
  while (i < n) {
    unsafe {
      x[i] = -1.2;
      x[i + 1] = 1.0;
    }
    i += 2;
  }
  let r1: MultiOptResult = lbfgsMinimize(fgExtRosenbrock, 0, x, work, n, m, 1e-9, 1000);
  if (!r1.converged) return 1;
  if (r1.fx >= 1e-10) return 2;
  if (r1.gradNorm > 1e-9) return 3;
  for (let k: isize = 0; k < n; k += 1) {
    unsafe { if (abs(x[k] - 1.0) >= 1e-6) return 4; }
  }

  // 2) Already at minimum returns immediately with iters == 0.
  for (let k: isize = 0; k < n; k += 1) {
    unsafe { x[k] = 1.0; }
  }
  let rMin: MultiOptResult = lbfgsMinimize(fgExtRosenbrock, 0, x, work, n, m, 1e-9, 100);
  if (!rMin.converged || rMin.iters != 0 || rMin.evals != 1) return 5;

  // 3) Invalid dimensions / memory / tolerances return converged == false.
  if (lbfgsMinimize(fgExtRosenbrock, 0, x, work, 0, m, 1e-8, 100).converged) return 6;
  if (lbfgsMinimize(fgExtRosenbrock, 0, x, work, n, 0, 1e-8, 100).converged) return 7;
  if (lbfgsMinimize(fgExtRosenbrock, 0, x, work, n, -2, 1e-8, 100).converged) return 8;
  if (lbfgsMinimize(fgExtRosenbrock, 0, x, work, n, m, 0.0, 100).converged) return 9;
  if (lbfgsMinimize(fgExtRosenbrock, 0, x, work, n, m, 1e-8, 0).converged) return 10;

  return 0;
}

export function test_lbfgs_no_alloc(): i32 {
  arenaInit(4);
  let n: isize = 10;
  let m: isize = 6;
  unsafe {
    let x = alloc(n * 8) as f64*;
    let workLen = 2 * m * n + 2 * m + 5 * n;
    let work = alloc(workLen * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc = runLbfgsKernel(x, work);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}
