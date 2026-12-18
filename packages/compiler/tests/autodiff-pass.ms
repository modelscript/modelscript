// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end test of compiler-level @autodiff pass (src/passes/autodiff.ms)
// over arbitrary .ms functions with let bindings, reassignments, loops, branches,
// transcendentals, nested @autodiff calls, and reverse-mode VJP (foo__vjp).

import { alloc } from "../stage0/arena";
import { atanF64, cosF64, expF64, logF64, sigmoidF64, sinF64, sqrtF64, tanhF64 } from "../std/math/elementary";

@autodiff
function poly(x: f64, y: f64): f64 {
  let z: f64 = x * x + y * 3.0;
  return z / y;
}

@autodiff
function loopPow(x: f64, n: i32): f64 {
  let acc: f64 = 1.0;
  for (let i: i32 = 0; i < n; i += 1) {
    acc = acc * x;
  }
  return acc;
}

@autodiff
function branchFn(x: f64): f64 {
  if (x > 0.0) {
    return x * x;
  } else {
    return -x;
  }
}

@autodiff
function transFn(x: f64, y: f64): f64 {
  return sinF64(x) * cosF64(y) + expF64(x - y) + logF64(y) + sqrtF64(x * x + 1.0) + tanhF64(x) + sigmoidF64(x) + atanF64(y);
}

@autodiff
function compFn(x: f64, y: f64): f64 {
  let z: f64 = x;
  z += y * x;
  return z;
}

@autodiff
function nestedFn(x: f64, y: f64): f64 {
  let p: f64 = poly(x, y);
  return p * p + x;
}

@autodiff
function reassignFn(x: f64, y: f64): f64 {
  let z: f64 = x + y;
  z = z * x;
  return z;
}

@autodiff
function vecEnergy(x: ptr<f64>, n: i32): f64 {
  let acc: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let xi: f64 = x[i];
    acc = acc + 0.5 * xi * xi;
  }
  return acc;
}

@autodiff
function odeRhs(y: ptr<f64>, p: ptr<f64>, dy: ptr<f64>): void {
  dy[0] = -p[0] * y[0] + p[1] * y[1];
  dy[1] = p[0] * y[0] - p[1] * y[1];
}

@autodiff
function vecQuad(x: ptr<f64>): f64 {
  return x[0] * x[0] + 3.0 * x[0] * x[1] + 2.0 * x[1] * x[1];
}

function fabs(x: f64): f64 {
  return -x if x < 0.0 else x;
}

export function runAutodiffTest(): i32 {
  // d/dx (x^2 + 3y)/y = 2x/y; at (3, 2) -> 3.0
  let d1: f64 = poly__jvp(3.0, 2.0, 1.0, 0.0);
  if (fabs(d1 - 3.0) > 1.0e-12) return -1;

  // d/dy (x^2/y + 3) = -x^2/y^2; at (3, 2) -> -9/4 = -2.25
  let d2: f64 = poly__jvp(3.0, 2.0, 0.0, 1.0);
  if (fabs(d2 + 2.25) > 1.0e-12) return -2;

  // d/dx (x^3) at x=2 -> 3 * 4 = 12.0
  let d3: f64 = loopPow__jvp(2.0, 3, 1.0);
  if (fabs(d3 - 12.0) > 1.0e-12) return -3;

  // Branching: x > 0 -> 2x, x <= 0 -> -1
  let d4: f64 = branchFn__jvp(3.0, 1.0);
  if (fabs(d4 - 6.0) > 1.0e-12) return -4;
  let d5: f64 = branchFn__jvp(-3.0, 1.0);
  if (fabs(d5 + 1.0) > 1.0e-12) return -5;

  // Transcendentals JVP vs finite-difference check
  let tx: f64 = 0.7;
  let ty: f64 = 1.4;
  let eps: f64 = 1.0e-6;
  let fdTx: f64 = (transFn(tx + eps, ty) - transFn(tx - eps, ty)) / (2.0 * eps);
  let fdTy: f64 = (transFn(tx, ty + eps) - transFn(tx, ty - eps)) / (2.0 * eps);
  let jvpTx: f64 = transFn__jvp(tx, ty, 1.0, 0.0);
  let jvpTy: f64 = transFn__jvp(tx, ty, 0.0, 1.0);
  if (fabs(jvpTx - fdTx) > 1.0e-7) return -6;
  if (fabs(jvpTy - fdTy) > 1.0e-7) return -7;

  // Nested @autodiff call JVP: p = (x^2+3y)/y = 7.5 at (3,2), dp/dx = 3, dp/dy = -2.25
  // d/dx (p^2 + x) = 2*7.5*3 + 1 = 46.0; d/dy (p^2 + x) = 2*7.5*(-2.25) = -33.75
  let jvpNx: f64 = nestedFn__jvp(3.0, 2.0, 1.0, 0.0);
  let jvpNy: f64 = nestedFn__jvp(3.0, 2.0, 0.0, 1.0);
  if (fabs(jvpNx - 46.0) > 1.0e-11) return -8;
  if (fabs(jvpNy + 33.75) > 1.0e-11) return -9;

  // Reverse-mode VJP (foo__vjp) tests
  let g: ptr<f64> = alloc(16) as ptr<f64>;

  // poly__vjp(3, 2) -> primal = 7.5, grad = [3.0, -2.25]
  let pVal: f64 = poly__vjp(3.0, 2.0, g);
  if (fabs(pVal - 7.5) > 1.0e-12) return -10;
  if (fabs(g[0] - 3.0) > 1.0e-12) return -11;
  if (fabs(g[1] + 2.25) > 1.0e-12) return -12;

  // loopPow__vjp(2, 3) -> primal = 8.0, grad[0] = 12.0
  let lVal: f64 = loopPow__vjp(2.0, 3, g);
  if (fabs(lVal - 8.0) > 1.0e-12) return -13;
  if (fabs(g[0] - 12.0) > 1.0e-12) return -14;

  // branchFn__vjp(3) -> 9.0, grad[0] = 6.0; branchFn__vjp(-3) -> 3.0, grad[0] = -1.0
  let bVal1: f64 = branchFn__vjp(3.0, g);
  if (fabs(bVal1 - 9.0) > 1.0e-12) return -15;
  if (fabs(g[0] - 6.0) > 1.0e-12) return -16;
  let bVal2: f64 = branchFn__vjp(-3.0, g);
  if (fabs(bVal2 - 3.0) > 1.0e-12) return -17;
  if (fabs(g[0] + 1.0) > 1.0e-12) return -18;

  // transFn__vjp(tx, ty)
  let _tVal: f64 = transFn__vjp(tx, ty, g);
  if (fabs(g[0] - fdTx) > 1.0e-7) return -19;
  if (fabs(g[1] - fdTy) > 1.0e-7) return -20;

  // nestedFn__vjp(3, 2) -> [46.0, -33.75]
  let _nVal: f64 = nestedFn__vjp(3.0, 2.0, g);
  if (fabs(g[0] - 46.0) > 1.0e-11) return -21;
  if (fabs(g[1] + 33.75) > 1.0e-11) return -22;

  // reassignFn(x, y) = (x + y) * x = x^2 + x*y -> df/dx = 2x + y = 8, df/dy = x = 3 at (3, 2)
  let rVal: f64 = reassignFn__vjp(3.0, 2.0, g);
  if (fabs(rVal - 15.0) > 1.0e-12) return -23;
  if (fabs(g[0] - 8.0) > 1.0e-12) return -24;
  if (fabs(g[1] - 3.0) > 1.0e-12) return -25;

  // ptr<f64> buffer JVP with loop: d/dv (0.5 * sum(x^2)) = sum(x * v)
  let xBuf: ptr<f64> = alloc(24) as ptr<f64>;
  let vBuf: ptr<f64> = alloc(24) as ptr<f64>;
  xBuf[0] = 1.0; xBuf[1] = 2.0; xBuf[2] = 3.0;
  vBuf[0] = 4.0; vBuf[1] = -1.0; vBuf[2] = 2.0;
  let vj: f64 = vecEnergy__jvp(xBuf, 3, vBuf);
  if (fabs(vj - 8.0) > 1.0e-12) return -26; // 1*4 + 2*(-1) + 3*2 = 8

  // ptr<f64> void-returning ODE RHS JVP: dy0 = -p0*y0 + p1*y1, dy1 = p0*y0 - p1*y1
  let yBuf: ptr<f64> = alloc(16) as ptr<f64>;
  let dyBuf: ptr<f64> = alloc(16) as ptr<f64>;
  let pBuf: ptr<f64> = alloc(16) as ptr<f64>;
  let dYBuf: ptr<f64> = alloc(16) as ptr<f64>;
  let dPBuf: ptr<f64> = alloc(16) as ptr<f64>;
  let dDyBuf: ptr<f64> = alloc(16) as ptr<f64>;
  yBuf[0] = 2.0; yBuf[1] = 5.0;
  pBuf[0] = 3.0; pBuf[1] = 1.0;
  dYBuf[0] = 1.0; dYBuf[1] = 0.0;
  dPBuf[0] = 0.0; dPBuf[1] = 0.0;
  odeRhs__jvp(yBuf, pBuf, dyBuf, dYBuf, dPBuf, dDyBuf);
  if (fabs(dDyBuf[0] + 3.0) > 1.0e-12) return -27; // -p0 * 1.0 = -3.0
  if (fabs(dDyBuf[1] - 3.0) > 1.0e-12) return -28; // +p0 * 1.0 = +3.0

  // ptr<f64> buffer VJP: f(x0, x1) = x0^2 + 3*x0*x1 + 2*x1^2
  // At (2, 5): df/dx0 = 4 + 15 = 19, df/dx1 = 6 + 20 = 26
  let bXBuf: ptr<f64> = alloc(16) as ptr<f64>;
  bXBuf[0] = 0.0; bXBuf[1] = 0.0;
  xBuf[0] = 2.0; xBuf[1] = 5.0;
  let vqVal: f64 = vecQuad__vjp(xBuf, bXBuf);
  if (fabs(vqVal - 84.0) > 1.0e-12) return -29;
  if (fabs(bXBuf[0] - 19.0) > 1.0e-12) return -30;
  if (fabs(bXBuf[1] - 26.0) > 1.0e-12) return -31;

  // Higher-order Hessian-vector product (foo__hvp = JVP over VJP):
  // poly(x, y) = x^2/y + 3 -> H = [[2/y, -2x/y^2], [-2x/y^2, 2x^2/y^3]]
  // At (3, 2): H = [[1.0, -1.5], [-1.5, 2.25]]
  // For v = (2.0, -4.0): H*v = [1*2 + (-1.5)*(-4), -1.5*2 + 2.25*(-4)] = [8.0, -12.0]
  let hvpOut: ptr<f64> = alloc(16) as ptr<f64>;
  let dirDeriv: f64 = poly__hvp(3.0, 2.0, 2.0, -4.0, hvpOut);
  if (fabs(dirDeriv - 15.0) > 1.0e-12) return -32; // grad=(3, -2.25) . (2, -4) = 6 + 9 = 15
  if (fabs(hvpOut[0] - 8.0) > 1.0e-12) return -33;
  if (fabs(hvpOut[1] + 12.0) > 1.0e-12) return -34;

  // transFn__hvp vs finite-diff of transFn__vjp!
  let gPlus: ptr<f64> = alloc(16) as ptr<f64>;
  let gMinus: ptr<f64> = alloc(16) as ptr<f64>;
  let vx: f64 = 1.5;
  let vy: f64 = -0.5;
  let _tp: f64 = transFn__vjp(tx + eps * vx, ty + eps * vy, gPlus);
  let _tm: f64 = transFn__vjp(tx - eps * vx, ty - eps * vy, gMinus);
  let fdHvp0: f64 = (gPlus[0] - gMinus[0]) / (2.0 * eps);
  let fdHvp1: f64 = (gPlus[1] - gMinus[1]) / (2.0 * eps);
  let _hDir: f64 = transFn__hvp(tx, ty, vx, vy, hvpOut);
  if (fabs(hvpOut[0] - fdHvp0) > 1.0e-5) return -35;
  if (fabs(hvpOut[1] - fdHvp1) > 1.0e-5) return -36;

  // Loop HVP: loopPow(x, 3) = x^3 -> d^2/dx^2 = 6x -> at x=2, v=2 => H*v = 24.0
  let lHDir: f64 = loopPow__hvp(2.0, 3, 2.0, hvpOut);
  if (fabs(lHDir - 24.0) > 1.0e-10 || fabs(hvpOut[0] - 24.0) > 1.0e-6) return -37;

  // Compound assignment += : compFn(x, y) = x + y*x -> df/dx = 1 + y = 3, df/dy = x = 3 at (3, 2)
  let cVal: f64 = compFn__vjp(3.0, 2.0, g);
  if (fabs(cVal - 9.0) > 1.0e-12 || fabs(g[0] - 3.0) > 1.0e-12 || fabs(g[1] - 3.0) > 1.0e-12) return -38;

  return 0;
}
