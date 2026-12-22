// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 13B: Zero-alloc Thomas tridiagonal solver, natural/clamped cubic splines,
// and L-stable stiff implicit Rosenbrock-23 (ode23s) ODE solver.
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { PI, abs, cos, exp, sin } from "@modelscript/std/core/math";
import {
  cubicSplineClamped,
  cubicSplineDeriv,
  cubicSplineEval,
  cubicSplineNatural,
  tridiagSolve,
} from "@modelscript/std/math/numeric";
import {
  OdeIntegrateResult,
  OdeStepResult,
  rosenbrock23Integrate,
  rosenbrock23Step,
} from "@modelscript/std/math/ode";

// -----------------------------------------------------------------------------
// Stiff ODE test systems
// -----------------------------------------------------------------------------

// 1. Stiff Prothero-Robinson: y' = -1000 * (y - cos(t)) - sin(t), y(0) = 1
//    Exact solution: y(t) = cos(t)
function odeProtheroRobinson(t: f64, y: f64*, dydt: f64*): void {
  unsafe { dydt[0] = -1000.0 * (y[0] - cos(t)) - sin(t); }
}

// 2. Stiff 2D coupled linear system with eigenvalues -1 and -1000:
//    A = [[-500.5, 499.5], [499.5, -500.5]], y(0) = [1, 0]
//    Exact solution:
//      y0(t) = 0.5 * (exp(-t) + exp(-1000*t))
//      y1(t) = 0.5 * (exp(-t) - exp(-1000*t))
function odeCoupledStiff2D(t: f64, y: f64*, dydt: f64*): void {
  unsafe {
    dydt[0] = -500.5 * y[0] + 499.5 * y[1];
    dydt[1] = 499.5 * y[0] - 500.5 * y[1];
  }
}

// 3. Stiff Robertson chemical kinetics (k1=0.04, k2=3e7, k3=1e4), y(0) = [1, 0, 0]
//    Conservation law: y0 + y1 + y2 = 1.0
function odeRobertson(t: f64, y: f64*, dydt: f64*): void {
  unsafe {
    let y0 = y[0];
    let y1 = y[1];
    let y2 = y[2];
    let r1 = 0.04 * y0;
    let r2 = 1.0e4 * y1 * y2;
    let r3 = 3.0e7 * y1 * y1;
    dydt[0] = -r1 + r2;
    dydt[1] = r1 - r2 - r3;
    dydt[2] = r3;
  }
}

// 4. Scalar exponential decay y' = -y (used for backward integration test)
function odeDecay(t: f64, y: f64*, dydt: f64*): void {
  unsafe { dydt[0] = -y[0]; }
}

// 5. NaN-producing ODE for failure-path guard check
function odeBlowupNaN(t: f64, y: f64*, dydt: f64*): void {
  unsafe { dydt[0] = 0.0 / 0.0; }
}

// -----------------------------------------------------------------------------
// Cubic polynomial helper: p(x) = 2x^3 - 3x^2 + 4x - 5
//                          p'(x) = 6x^2 - 6x + 4
// -----------------------------------------------------------------------------

@effects(no_alloc)
function polyVal(x: f64): f64 {
  return ((2.0 * x - 3.0) * x + 4.0) * x - 5.0;
}

@effects(no_alloc)
function polyDeriv(x: f64): f64 {
  return (6.0 * x - 6.0) * x + 4.0;
}

// -----------------------------------------------------------------------------
// Tridiagonal solver tests (zero-alloc)
// -----------------------------------------------------------------------------

@effects(no_alloc)
function runTridiagKernel(
  sub: f64*,
  diag: f64*,
  sup: f64*,
  rhs: f64*,
  xOut: f64*,
  scratch: f64*,
  singDiag: f64*
): i32 {
  // Invalid sizes
  if (tridiagSolve(sub, diag, sup, rhs, xOut, scratch, 0)) return 1;
  if (tridiagSolve(sub, diag, sup, rhs, xOut, scratch, -3)) return 2;

  // n = 1 solve
  if (!tridiagSolve(sub, diag, sup, rhs, xOut, scratch, 1)) return 3;
  unsafe { if (abs(xOut[0] - (rhs[0] / diag[0])) > 1e-14) return 4; }

  // 4x4 diagonally dominant system with exact solution x = [1, 2, 3, 4]
  //   4*1 - 1*2           = 2
  //  -1*1 + 4*2 - 1*3     = 4
  //        -1*2 + 4*3 - 4 = 6
  //              -1*3 + 4*4 = 13
  if (!tridiagSolve(sub, diag, sup, rhs, xOut, scratch, 4)) return 5;
  unsafe {
    if (abs(xOut[0] - 1.0) > 1e-13) return 6;
    if (abs(xOut[1] - 2.0) > 1e-13) return 7;
    if (abs(xOut[2] - 3.0) > 1e-13) return 8;
    if (abs(xOut[3] - 4.0) > 1e-13) return 9;
  }

  // Verify input arrays were not mutated.
  unsafe {
    if (sub[1] != -1.0 || sub[2] != -1.0 || sub[3] != -1.0) return 10;
    if (diag[0] != 4.0 || diag[1] != 4.0 || diag[2] != 4.0 || diag[3] != 4.0) return 11;
    if (sup[0] != -1.0 || sup[1] != -1.0 || sup[2] != -1.0) return 12;
    if (rhs[0] != 2.0 || rhs[1] != 4.0 || rhs[2] != 6.0 || rhs[3] != 13.0) return 13;
  }

  // Zero pivot rejected (diag[0] = 0).
  unsafe { singDiag[0] = 0.0; singDiag[1] = 4.0; singDiag[2] = 4.0; singDiag[3] = 4.0; }
  if (tridiagSolve(sub, singDiag, sup, rhs, xOut, scratch, 4)) return 14;

  // Mid-elimination zero pivot: diag[0]=1, sup[0]=-1, sub[1]=-1, diag[1]=1 -> denom = 1 - 1 = 0.
  unsafe { singDiag[0] = 1.0; singDiag[1] = 1.0; singDiag[2] = 4.0; singDiag[3] = 4.0; }
  if (tridiagSolve(sub, singDiag, sup, rhs, xOut, scratch, 4)) return 15;

  // NaN pivot rejected.
  unsafe { singDiag[0] = 0.0 / 0.0; }
  if (tridiagSolve(sub, singDiag, sup, rhs, xOut, scratch, 4)) return 16;

  // Non-finite pivot rejected (Inf).
  unsafe { singDiag[0] = 1.0 / 0.0; }
  if (tridiagSolve(sub, singDiag, sup, rhs, xOut, scratch, 4)) return 17;

  return 0;
}

export function test_tridiag_solve_no_alloc(): i32 {
  arenaInit(4);
  unsafe {
    let sub = alloc(4 * 8) as f64*;
    let diag = alloc(4 * 8) as f64*;
    let sup = alloc(4 * 8) as f64*;
    let rhs = alloc(4 * 8) as f64*;
    let xOut = alloc(4 * 8) as f64*;
    let scratch = alloc(8 * 8) as f64*; // 2 * n for n = 4
    let singDiag = alloc(4 * 8) as f64*;

    sub[0] = 0.0; sub[1] = -1.0; sub[2] = -1.0; sub[3] = -1.0;
    diag[0] = 4.0; diag[1] = 4.0; diag[2] = 4.0; diag[3] = 4.0;
    sup[0] = -1.0; sup[1] = -1.0; sup[2] = -1.0; sup[3] = 0.0;
    rhs[0] = 2.0; rhs[1] = 4.0; rhs[2] = 6.0; rhs[3] = 13.0;

    let m0 = arenaAllocatedBytes();
    let rc = runTridiagKernel(sub, diag, sup, rhs, xOut, scratch, singDiag);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}

// -----------------------------------------------------------------------------
// Natural & clamped cubic spline tests (zero-alloc)
// -----------------------------------------------------------------------------

@effects(no_alloc)
function runCubicSplineKernel(
  xsPoly: f64*,
  ysPoly: f64*,
  coeffsPoly: f64*,
  xsSin: f64*,
  ysSin: f64*,
  coeffsSin: f64*,
  scratch: f64*,
  badXs: f64*,
  nSin: isize
): i32 {
  // 1) Clamped spline exactly reproduces cubic p(x) = 2x^3 - 3x^2 + 4x - 5
  //    on non-uniform knots [-1.5, -0.4, 0.3, 1.1, 2.5].
  unsafe {
    let dy0 = polyDeriv(xsPoly[0]);
    let dyN = polyDeriv(xsPoly[4]);
    if (!cubicSplineClamped(xsPoly, ysPoly, dy0, dyN, coeffsPoly, scratch, 5)) return 1;

    // Test interior, knot, and extrapolated points (< xs[0] and > xs[n-1]).
    let x = -2.0;
    while (x <= 3.0) {
      let ev = cubicSplineEval(xsPoly, coeffsPoly, 5, x);
      let dv = cubicSplineDeriv(xsPoly, coeffsPoly, 5, x);
      if (abs(ev - polyVal(x)) >= 1e-12) return 2;
      if (abs(dv - polyDeriv(x)) >= 1e-12) return 3;
      x += 0.25;
    }

    // Exact endpoint derivative check.
    if (abs(cubicSplineDeriv(xsPoly, coeffsPoly, 5, xsPoly[0]) - dy0) >= 1e-12) return 4;
    if (abs(cubicSplineDeriv(xsPoly, coeffsPoly, 5, xsPoly[4]) - dyN) >= 1e-12) return 5;
  }

  // 2) Natural spline on sin(x) over [0, pi] (sin''(0) = sin''(pi) = 0!).
  if (!cubicSplineNatural(xsSin, ysSin, coeffsSin, scratch, nSin)) return 6;

  // Exact knot interpolation.
  for (let i: isize = 0; i < nSin; i += 1) {
    unsafe {
      let ev = cubicSplineEval(xsSin, coeffsSin, nSin, xsSin[i]);
      if (abs(ev - ysSin[i]) >= 1e-13) return 7;
    }
  }

  // Interior accuracy < 1e-4 for both value and derivative.
  let samples: isize = 64;
  for (let s: isize = 1; s < samples; s += 1) {
    let xs = PI * (s as f64) / (samples as f64);
    let ev = cubicSplineEval(xsSin, coeffsSin, nSin, xs);
    if (abs(ev - sin(xs)) >= 1e-4) return 8;
    let dv = cubicSplineDeriv(xsSin, coeffsSin, nSin, xs);
    if (abs(dv - cos(xs)) >= 1e-3) return 9;
  }

  // Verify C^0, C^1, C^2 continuity across every interior knot.
  for (let i: isize = 1; i < nSin - 1; i += 1) {
    unsafe {
      let hLeft = xsSin[i] - xsSin[i - 1];
      let bL = (i - 1) * 4;
      let bR = i * 4;
      let aL = coeffsSin[bL];
      let biL = coeffsSin[bL + 1];
      let cL = coeffsSin[bL + 2];
      let dL = coeffsSin[bL + 3];

      let sLeft = aL + hLeft * (biL + hLeft * (cL + hLeft * dL));
      let sRight = coeffsSin[bR];
      if (abs(sLeft - sRight) >= 1e-13) return 10;

      let d1Left = biL + hLeft * (2.0 * cL + 3.0 * hLeft * dL);
      let d1Right = coeffsSin[bR + 1];
      if (abs(d1Left - d1Right) >= 1e-13) return 11;

      let d2Left = 2.0 * cL + 6.0 * hLeft * dL;
      let d2Right = 2.0 * coeffsSin[bR + 2];
      if (abs(d2Left - d2Right) >= 1e-12) return 12;
    }
  }

  // Natural boundary condition: S''(x_0) = 0 and S''(x_{n-1}) = 0.
  unsafe { if (abs(2.0 * coeffsSin[2]) >= 1e-13) return 13; }
  let lastSeg = nSin - 2;
  unsafe {
    let hLast = xsSin[nSin - 1] - xsSin[lastSeg];
    let bLast = lastSeg * 4;
    let d2End = 2.0 * coeffsSin[bLast + 2] + 6.0 * hLast * coeffsSin[bLast + 3];
    if (abs(d2End) >= 1e-12) return 14;
  }

  // 3) n = 2 minimal valid natural spline (exact linear segment) & clamped spline.
  if (!cubicSplineNatural(xsPoly, ysPoly, coeffsPoly, scratch, 2)) return 15;
  unsafe {
    let midX = 0.5 * (xsPoly[0] + xsPoly[1]);
    let midY = 0.5 * (ysPoly[0] + ysPoly[1]);
    if (abs(cubicSplineEval(xsPoly, coeffsPoly, 2, midX) - midY) >= 1e-13) return 16;
  }

  // 4) Error paths: n < 2 and non-strictly-increasing knots.
  if (cubicSplineNatural(xsPoly, ysPoly, coeffsPoly, scratch, 1)) return 17;
  if (cubicSplineClamped(xsPoly, ysPoly, 0.0, 0.0, coeffsPoly, scratch, 0)) return 18;
  unsafe { badXs[0] = 0.0; badXs[1] = 1.0; badXs[2] = 1.0; badXs[3] = 2.0; }
  if (cubicSplineNatural(badXs, ysPoly, coeffsPoly, scratch, 4)) return 19;
  unsafe { badXs[2] = 0.5; }
  if (cubicSplineClamped(badXs, ysPoly, 0.0, 0.0, coeffsPoly, scratch, 4)) return 20;

  return 0;
}

export function test_cubic_splines_no_alloc(): i32 {
  arenaInit(4);
  unsafe {
    let xsPoly = alloc(5 * 8) as f64*;
    let ysPoly = alloc(5 * 8) as f64*;
    let coeffsPoly = alloc(4 * 4 * 8) as f64*;
    xsPoly[0] = -1.5; xsPoly[1] = -0.4; xsPoly[2] = 0.3; xsPoly[3] = 1.1; xsPoly[4] = 2.5;
    for (let i: isize = 0; i < 5; i += 1) {
      ysPoly[i] = polyVal(xsPoly[i]);
    }

    let nSin: isize = 17; // 16 intervals over [0, pi]
    let xsSin = alloc(nSin * 8) as f64*;
    let ysSin = alloc(nSin * 8) as f64*;
    let coeffsSin = alloc((nSin - 1) * 4 * 8) as f64*;
    for (let i: isize = 0; i < nSin; i += 1) {
      let x = PI * (i as f64) / ((nSin - 1) as f64);
      xsSin[i] = x;
      ysSin[i] = sin(x);
    }

    let scratch = alloc(7 * nSin * 8) as f64*; // >= 7 * n
    let badXs = alloc(4 * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc = runCubicSplineKernel(
      xsPoly, ysPoly, coeffsPoly, xsSin, ysSin, coeffsSin, scratch, badXs, nSin
    );
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}

// -----------------------------------------------------------------------------
// Stiff implicit Rosenbrock-23 (ode23s) tests (zero-alloc)
// -----------------------------------------------------------------------------

@effects(no_alloc)
function runRosenbrock23Kernel(
  fnPr: (f64, f64*, f64*) => void,
  fnCoupled: (f64, f64*, f64*) => void,
  fnRob: (f64, f64*, f64*) => void,
  fnDecay: (f64, f64*, f64*) => void,
  fnNaN: (f64, f64*, f64*) => void,
  y: f64*,
  scratch: f64*
): i32 {
  // 1) Stiff Prothero-Robinson on [0, 1]: y(1) = cos(1), < 1e-4 error, < 200 steps.
  unsafe { y[0] = 1.0; }
  let resPr: OdeIntegrateResult = rosenbrock23Integrate(
    fnPr, 0.0, 1.0, 0.01, y, scratch, 1, 1e-4, 1e-6, 200
  );
  if (!resPr.converged || resPr.tEnd != 1.0) return 1;
  if (resPr.steps >= 200) return 2;
  unsafe { if (abs(y[0] - cos(1.0)) >= 1e-4) return 3; }

  // 2) Stiff 2D coupled linear system (eigenvalues -1 and -1000) on [0, 2].
  unsafe {
    y[0] = 1.0;
    y[1] = 0.0;
  }
  let res2D: OdeIntegrateResult = rosenbrock23Integrate(
    fnCoupled, 0.0, 2.0, 1e-3, y, scratch, 2, 1e-5, 1e-7, 1000
  );
  if (!res2D.converged || res2D.tEnd != 2.0) return 4;
  let exact0 = 0.5 * (exp(-2.0) + exp(-2000.0));
  let exact1 = 0.5 * (exp(-2.0) - exp(-2000.0));
  unsafe {
    if (abs(y[0] - exact0) >= 1e-4) return 5;
    if (abs(y[1] - exact1) >= 1e-4) return 6;
  }

  // 3) Stiff Robertson chemical kinetics on [0, 10].
  //    Reference: y0 ~ 0.8413699, y1 ~ 1.6234e-5, y2 ~ 0.1586138
  //    Conservation: y0 + y1 + y2 == 1.0 to < 1e-10.
  unsafe {
    y[0] = 1.0;
    y[1] = 0.0;
    y[2] = 0.0;
  }
  let resRob: OdeIntegrateResult = rosenbrock23Integrate(
    fnRob, 0.0, 10.0, 1e-6, y, scratch, 3, 1e-6, 1e-10, 2000
  );
  if (!resRob.converged || resRob.tEnd != 10.0) return 7;
  unsafe {
    let massSum = y[0] + y[1] + y[2];
    if (abs(massSum - 1.0) >= 1e-10) return 8;
    if (abs(y[0] - 0.84137) >= 5e-4) return 9;
    if (abs(y[1] - 1.623e-5) >= 1e-6) return 10;
    if (abs(y[2] - 0.15861) >= 5e-4) return 11;
  }

  // 4) Backward integration: y' = -y from t=1 back to t=0 with y(1) = exp(-1) -> y(0) = 1.
  unsafe { y[0] = exp(-1.0); }
  let resBack: OdeIntegrateResult = rosenbrock23Integrate(
    fnDecay, 1.0, 0.0, 0.05, y, scratch, 1, 1e-6, 1e-8, 500
  );
  if (!resBack.converged || resBack.tEnd != 0.0) return 12;
  unsafe { if (abs(y[0] - 1.0) >= 1e-4) return 13; }

  // 5) Reject NaN RHS without corrupting y.
  unsafe { y[0] = 2.5; }
  let badStep: OdeStepResult = rosenbrock23Step(fnNaN, 0.0, 0.01, y, y, scratch, 1, 1e-6, 1e-8);
  unsafe { if (badStep.accepted || y[0] != 2.5) return 14; }

  // 6) Reject NaN initial state and invalid parameters in rosenbrock23Integrate.
  unsafe { y[0] = 0.0 / 0.0; }
  let badInit: OdeIntegrateResult = rosenbrock23Integrate(
    fnDecay, 0.0, 1.0, 0.01, y, scratch, 1, 1e-6, 1e-8, 100
  );
  if (badInit.converged) return 15;

  unsafe { y[0] = 1.0; }
  let zeroInterval: OdeIntegrateResult = rosenbrock23Integrate(
    fnDecay, 3.0, 3.0, 0.1, y, scratch, 1, 1e-6, 1e-8, 10
  );
  if (!zeroInterval.converged || zeroInterval.steps != 0 || zeroInterval.tEnd != 3.0) return 16;

  let badTol: OdeIntegrateResult = rosenbrock23Integrate(
    fnDecay, 0.0, 1.0, 0.1, y, scratch, 1, 0.0, 0.0, 10
  );
  if (badTol.converged) return 17;

  return 0;
}

export function test_rosenbrock23_stiff_ode_no_alloc(): i32 {
  arenaInit(4);
  let fnPr: (f64, f64*, f64*) => void = odeProtheroRobinson;
  let fnCoupled: (f64, f64*, f64*) => void = odeCoupledStiff2D;
  let fnRob: (f64, f64*, f64*) => void = odeRobertson;
  let fnDecay: (f64, f64*, f64*) => void = odeDecay;
  let fnNaN: (f64, f64*, f64*) => void = odeBlowupNaN;

  unsafe {
    let y = alloc(3 * 8) as f64*;
    let scratch = alloc(36 * 8) as f64*; // n*n + 9*n = 9 + 27 = 36 for n = 3

    let m0 = arenaAllocatedBytes();
    let rc = runRosenbrock23Kernel(fnPr, fnCoupled, fnRob, fnDecay, fnNaN, y, scratch);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}
