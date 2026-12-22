// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 9B: Zero-alloc numerical methods & Dormand-Prince RK45 ODE solver.
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { PI, TAU, abs, cos, exp, log, sin } from "@modelscript/std/core/math";
import {
  RootResult,
  bisect,
  brent,
  gaussLegendre5,
  interp1DLinear,
  lerp,
  luSolveInPlace,
  newton1D,
  simpson,
} from "@modelscript/std/math/numeric";
import {
  OdeIntegrateResult,
  OdeStepResult,
  rk45Integrate,
  rk45Step,
  rk4Step,
} from "@modelscript/std/math/ode";

// x^3 - x - 2 = 0 (real root ~ 1.5213797068045676)
const CUBIC_ROOT: f64 = 1.5213797068045676;

function fCubic(x: f64): f64 {
  return x * x * x - x - 2.0;
}

function dfCubic(x: f64): f64 {
  return 3.0 * x * x - 1.0;
}

// cos(x) - x = 0 (Dottie number ~ 0.7390851332151607)
const DOTTIE: f64 = 0.7390851332151607;

function fDottie(x: f64): f64 {
  return cos(x) - x;
}

function dfDottie(x: f64): f64 {
  return -sin(x) - 1.0;
}

function fSin(x: f64): f64 {
  return sin(x);
}

function fPow8(x: f64): f64 {
  let x2 = x * x;
  let x4 = x2 * x2;
  return x4 * x4;
}

function fZeroDeriv(x: f64): f64 {
  return x * x - 1.0;
}

function dfZeroDeriv(x: f64): f64 {
  return 2.0 * x;
}

// ODE 1: Exponential decay y' = -y
function odeDecay(t: f64, y: f64*, dydt: f64*): void {
  unsafe { dydt[0] = -y[0]; }
}

// ODE 2: Harmonic oscillator y0' = y1, y1' = -y0
function odeHarmonic(t: f64, y: f64*, dydt: f64*): void {
  unsafe {
    dydt[0] = y[1];
    dydt[1] = -y[0];
  }
}

// ODE 3: Lotka-Volterra predator-prey (alpha=1.5, beta=1.0, gamma=3.0, delta=1.0)
const LV_ALPHA: f64 = 1.5;
const LV_BETA: f64 = 1.0;
const LV_GAMMA: f64 = 3.0;
const LV_DELTA: f64 = 1.0;

function odeLotkaVolterra(t: f64, y: f64*, dydt: f64*): void {
  unsafe {
    let prey = y[0];
    let pred = y[1];
    dydt[0] = LV_ALPHA * prey - LV_BETA * prey * pred;
    dydt[1] = LV_DELTA * prey * pred - LV_GAMMA * pred;
  }
}

function lvInvariant(prey: f64, pred: f64): f64 {
  return LV_DELTA * prey - LV_GAMMA * log(prey) + LV_BETA * pred - LV_ALPHA * log(pred);
}

@effects(no_alloc)
function runRootFindingKernel(
  fnCubic: (f64) => f64,
  dfnCubic: (f64) => f64,
  fnDottie: (f64) => f64,
  dfnDottie: (f64) => f64,
  fnZeroDeriv: (f64) => f64,
  dfnZeroDeriv: (f64) => f64
): i32 {
  let r1: RootResult = bisect(fnCubic, 1.0, 2.0, 1e-13, 100);
  if (!r1.converged || abs(r1.root - CUBIC_ROOT) >= 1e-11 || abs(r1.fVal) >= 1e-11) return 1;

  let r2: RootResult = bisect(fnDottie, 0.0, 1.0, 1e-13, 100);
  if (!r2.converged || abs(r2.root - DOTTIE) >= 1e-11 || abs(r2.fVal) >= 1e-11) return 2;

  let r3: RootResult = brent(fnCubic, 1.0, 2.0, 1e-13, 50);
  if (!r3.converged || abs(r3.root - CUBIC_ROOT) >= 1e-11 || abs(r3.fVal) >= 1e-11) return 3;
  if (r3.iters >= r1.iters) return 4;

  let r4: RootResult = brent(fnDottie, 0.0, 1.0, 1e-13, 50);
  if (!r4.converged || abs(r4.root - DOTTIE) >= 1e-11 || abs(r4.fVal) >= 1e-11) return 5;
  if (r4.iters >= r2.iters) return 6;

  let r5: RootResult = newton1D(fnCubic, dfnCubic, 1.5, 1e-13, 30);
  if (!r5.converged || abs(r5.root - CUBIC_ROOT) >= 1e-11 || abs(r5.fVal) >= 1e-11) return 7;

  let r6: RootResult = newton1D(fnDottie, dfnDottie, 0.7, 1e-13, 30);
  if (!r6.converged || abs(r6.root - DOTTIE) >= 1e-11 || abs(r6.fVal) >= 1e-11) return 8;

  // Invalid bracket & zero-derivative failure paths.
  let badBisect = bisect(fnCubic, 2.0, 3.0, 1e-12, 50);
  if (badBisect.converged) return 9;
  let badBrent = brent(fnCubic, 2.0, 3.0, 1e-12, 50);
  if (badBrent.converged) return 10;
  let badNewton = newton1D(fnZeroDeriv, dfnZeroDeriv, 0.0, 1e-12, 20);
  if (badNewton.converged) return 11;

  // Reversed bracket [2, 1] and exact endpoint root.
  let revBrent = brent(fnCubic, 2.0, 1.0, 1e-13, 50);
  if (!revBrent.converged || abs(revBrent.root - CUBIC_ROOT) >= 1e-11) return 12;
  let exactEnd = bisect(fnZeroDeriv, 1.0, 2.0, 1e-12, 10);
  if (!exactEnd.converged || exactEnd.root != 1.0 || exactEnd.iters != 0) return 13;

  return 0;
}

export function test_root_finding_no_alloc(): i32 {
  arenaInit(4);
  // Pre-wrap top-level function callbacks outside the @effects(no_alloc) region.
  let fnCubic: (f64) => f64 = fCubic;
  let dfnCubic: (f64) => f64 = dfCubic;
  let fnDottie: (f64) => f64 = fDottie;
  let dfnDottie: (f64) => f64 = dfDottie;
  let fnZeroDeriv: (f64) => f64 = fZeroDeriv;
  let dfnZeroDeriv: (f64) => f64 = dfZeroDeriv;

  let m0 = arenaAllocatedBytes();
  let rc = runRootFindingKernel(fnCubic, dfnCubic, fnDottie, dfnDottie, fnZeroDeriv, dfnZeroDeriv);
  let m1 = arenaAllocatedBytes();
  if (rc != 0) return rc;
  if (m1 != m0) return 99;
  return 0;
}

@effects(no_alloc)
function runQuadratureKernel(fnSin: (f64) => f64, fnPow8: (f64) => f64): i32 {
  // integral_0^pi sin(x) dx = 2
  let sSin = simpson(fnSin, 0.0, PI, 1201); // odd n rounds up to 1202 (error ~5.2e-13 < 1e-12)
  if (abs(sSin - 2.0) >= 1e-12) return 1;

  let gSin = gaussLegendre5(fnSin, 0.0, PI, 4);
  if (abs(gSin - 2.0) >= 1e-12) return 2;

  // integral_0^1 x^8 dx = 1/9 (GL5 is exact for degree <= 9 even with 1 panel!)
  let expectedPow8 = 1.0 / 9.0;
  let sPow8 = simpson(fnPow8, 0.0, 1.0, 2000);
  if (abs(sPow8 - expectedPow8) >= 1e-12) return 3;

  let gPow8 = gaussLegendre5(fnPow8, 0.0, 1.0, 1);
  if (abs(gPow8 - expectedPow8) >= 1e-12) return 4;

  // Degenerate zero-width interval.
  if (simpson(fnSin, 1.5, 1.5, 10) != 0.0) return 5;
  if (gaussLegendre5(fnSin, 1.5, 1.5, 2) != 0.0) return 6;

  // Reversed bounds negate the integral.
  let gRev = gaussLegendre5(fnSin, PI, 0.0, 4);
  if (abs(gRev + 2.0) >= 1e-12) return 7;

  return 0;
}

export function test_quadrature_no_alloc(): i32 {
  arenaInit(4);
  let fnSin: (f64) => f64 = fSin;
  let fnPow8: (f64) => f64 = fPow8;

  let m0 = arenaAllocatedBytes();
  let rc = runQuadratureKernel(fnSin, fnPow8);
  let m1 = arenaAllocatedBytes();
  if (rc != 0) return rc;
  if (m1 != m0) return 99;
  return 0;
}

@effects(no_alloc)
function runInterpAndLuKernel(
  xs: f64*,
  ys: f64*,
  a: f64*,
  b: f64*,
  x: f64*,
  singA: f64*,
  singB: f64*
): i32 {
  // lerp checks
  if (abs(lerp(10.0, 20.0, 0.0) - 10.0) > 1e-15) return 1;
  if (abs(lerp(10.0, 20.0, 1.0) - 20.0) > 1e-15) return 2;
  if (abs(lerp(10.0, 20.0, 0.25) - 12.5) > 1e-15) return 3;

  // interp1DLinear: knots, interior, boundary clamping
  // xs = [0, 1, 3, 6, 10], ys = [0, 2, 10, 4, 12]
  if (interp1DLinear(xs, ys, 5, -5.0) != 0.0) return 4;
  if (interp1DLinear(xs, ys, 5, 0.0) != 0.0) return 5;
  if (abs(interp1DLinear(xs, ys, 5, 0.5) - 1.0) > 1e-14) return 6;
  if (interp1DLinear(xs, ys, 5, 1.0) != 2.0) return 7;
  if (abs(interp1DLinear(xs, ys, 5, 2.0) - 6.0) > 1e-14) return 8;
  if (abs(interp1DLinear(xs, ys, 5, 4.5) - 7.0) > 1e-14) return 9;
  if (interp1DLinear(xs, ys, 5, 6.0) != 4.0) return 10;
  if (abs(interp1DLinear(xs, ys, 5, 9.0) - 10.0) > 1e-14) return 11;
  if (interp1DLinear(xs, ys, 5, 10.0) != 12.0) return 12;
  if (interp1DLinear(xs, ys, 5, 25.0) != 12.0) return 13;
  if (interp1DLinear(xs, ys, 1, 99.0) != 0.0) return 14;

  // 4x4 linear system requiring partial pivoting (a[0,0] = 0).
  // Exact solution: x = [1, 2, -1, 3]
  if (!luSolveInPlace(a, b, x, 4)) return 15;
  unsafe {
    if (abs(x[0] - 1.0) > 1e-12) return 16;
    if (abs(x[1] - 2.0) > 1e-12) return 17;
    if (abs(x[2] - (-1.0)) > 1e-12) return 18;
    if (abs(x[3] - 3.0) > 1e-12) return 19;
  }

  // Singular 4x4 matrix (row 3 = row 0 + row 1) must return false.
  if (luSolveInPlace(singA, singB, x, 4)) return 20;
  if (luSolveInPlace(singA, singB, x, 0)) return 21;
  if (luSolveInPlace(singA, singB, x, -2)) return 22;

  return 0;
}

export function test_interp_and_lu_no_alloc(): i32 {
  arenaInit(4);
  unsafe {
    let xs = alloc(5 * 8) as f64*;
    let ys = alloc(5 * 8) as f64*;
    xs[0] = 0.0; xs[1] = 1.0; xs[2] = 3.0; xs[3] = 6.0; xs[4] = 10.0;
    ys[0] = 0.0; ys[1] = 2.0; ys[2] = 10.0; ys[3] = 4.0; ys[4] = 12.0;

    // A * [1, 2, -1, 3]^T = b, with A[0,0] = 0 to force pivoting.
    let a = alloc(16 * 8) as f64*;
    let b = alloc(4 * 8) as f64*;
    let x = alloc(4 * 8) as f64*;
    // Row 0: [0, 2, 1, -1] -> 0 + 4 - 1 - 3 = 0
    a[0] = 0.0; a[1] = 2.0; a[2] = 1.0; a[3] = -1.0; b[0] = 0.0;
    // Row 1: [1, -1, 2, 3] -> 1 - 2 - 2 + 9 = 6
    a[4] = 1.0; a[5] = -1.0; a[6] = 2.0; a[7] = 3.0; b[1] = 6.0;
    // Row 2: [2, 1, -1, 1] -> 2 + 2 + 1 + 3 = 8
    a[8] = 2.0; a[9] = 1.0; a[10] = -1.0; a[11] = 1.0; b[2] = 8.0;
    // Row 3: [3, 2, 4, -2] -> 3 + 4 - 4 - 6 = -3
    a[12] = 3.0; a[13] = 2.0; a[14] = 4.0; a[15] = -2.0; b[3] = -3.0;

    // Singular matrix: row 2 = row 0 + row 1
    let singA = alloc(16 * 8) as f64*;
    let singB = alloc(4 * 8) as f64*;
    singA[0] = 1.0; singA[1] = 2.0; singA[2] = 3.0; singA[3] = 4.0; singB[0] = 1.0;
    singA[4] = 2.0; singA[5] = -1.0; singA[6] = 0.0; singA[7] = 3.0; singB[1] = 2.0;
    singA[8] = 3.0; singA[9] = 1.0; singA[10] = 3.0; singA[11] = 7.0; singB[2] = 3.0;
    singA[12] = 0.0; singA[13] = 1.0; singA[14] = -2.0; singA[15] = 1.0; singB[3] = 4.0;

    let m0 = arenaAllocatedBytes();
    let rc = runInterpAndLuKernel(xs, ys, a, b, x, singA, singB);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}

@effects(no_alloc)
function runOdeKernels(
  fnDecay: (f64, f64*, f64*) => void,
  fnHarmonic: (f64, f64*, f64*) => void,
  fnLv: (f64, f64*, f64*) => void,
  y: f64*,
  yOut: f64*,
  scratch: f64*
): i32 {
  // 1) Fixed-step RK4 on exponential decay y' = -y, y(0) = 1 -> y(2) = exp(-2)
  unsafe { y[0] = 1.0; }
  let dt = 0.02;
  let t = 0.0;
  for (let i: i32 = 0; i < 100; i += 1) {
    rk4Step(fnDecay, t, dt, y, yOut, scratch, 1);
    unsafe { y[0] = yOut[0]; }
    t += dt;
  }
  let exactDecay = exp(-2.0);
  unsafe { if (abs(y[0] - exactDecay) >= 1e-8) return 1; }

  // 2a) Single rk45Step with too-large dt at tight tolerance is rejected and leaves y untouched.
  unsafe { y[0] = 1.0; }
  let rejRes: OdeStepResult = rk45Step(fnDecay, 0.0, 0.1, y, y, scratch, 1, 1e-10, 1e-12);
  unsafe { if (rejRes.accepted || rejRes.dtNext >= 0.1 || y[0] != 1.0) return 2; }

  // 2b) Single rk45Step with appropriate dt is accepted and aliasing yOut == y is safe.
  unsafe { y[0] = 1.0; }
  let stepRes: OdeStepResult = rk45Step(fnDecay, 0.0, 0.02, y, y, scratch, 1, 1e-10, 1e-12);
  unsafe { if (!stepRes.accepted || abs(y[0] - exp(-0.02)) >= 1e-10) return 11; }

  // 3) Adaptive RK45 integrate on exponential decay [0, 2]
  unsafe { y[0] = 1.0; }
  let resDecay: OdeIntegrateResult = rk45Integrate(
    fnDecay, 0.0, 2.0, 0.25, y, scratch, 1, 1e-10, 1e-12, 1000
  );
  if (!resDecay.converged || resDecay.tEnd != 2.0) return 3;
  unsafe { if (abs(y[0] - exactDecay) >= 1e-9) return 4; }

  // 4) Harmonic oscillator [0, 2*pi]: y(0) = [1, 0] -> y(2*pi) = [1, 0], energy = 1
  unsafe {
    y[0] = 1.0;
    y[1] = 0.0;
  }
  let resOsc: OdeIntegrateResult = rk45Integrate(
    fnHarmonic, 0.0, TAU, 0.2, y, scratch, 2, 1e-10, 1e-12, 2000
  );
  if (!resOsc.converged || resOsc.tEnd != TAU) return 5;
  unsafe {
    if (abs(y[0] - 1.0) >= 1e-7 || abs(y[1]) >= 1e-7) return 6;
    let energy = y[0] * y[0] + y[1] * y[1];
    if (abs(energy - 1.0) >= 1e-7) return 7;
  }

  // 5) Lotka-Volterra nonlinear 2D ODE [0, 10]: positivity & conserved invariant
  let prey0 = 10.0;
  let pred0 = 5.0;
  let v0 = lvInvariant(prey0, pred0);
  unsafe {
    y[0] = prey0;
    y[1] = pred0;
  }
  let resLv: OdeIntegrateResult = rk45Integrate(
    fnLv, 0.0, 10.0, 0.1, y, scratch, 2, 1e-10, 1e-12, 5000
  );
  if (!resLv.converged || resLv.tEnd != 10.0) return 8;
  unsafe {
    if (y[0] <= 0.0 || y[1] <= 0.0) return 9;
    let v1 = lvInvariant(y[0], y[1]);
    if (abs(v1 - v0) >= 1e-6) return 10;
  }

  return 0;
}

export function test_ode_rk4_and_rk45_no_alloc(): i32 {
  arenaInit(4);
  let fnDecay: (f64, f64*, f64*) => void = odeDecay;
  let fnHarmonic: (f64, f64*, f64*) => void = odeHarmonic;
  let fnLv: (f64, f64*, f64*) => void = odeLotkaVolterra;
  unsafe {
    let y = alloc(2 * 8) as f64*;
    let yOut = alloc(2 * 8) as f64*;
    let scratch = alloc(16 * 8) as f64*; // 8 * n for n = 2

    let m0 = arenaAllocatedBytes();
    let rc = runOdeKernels(fnDecay, fnHarmonic, fnLv, y, yOut, scratch);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}
