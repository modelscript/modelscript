// SPDX-License-Identifier: AGPL-3.0-or-later
// Forward-Mode Automatic Differentiation (Dual Numbers) for Exact Jacobians.
import { stdAlloc } from "../alloc/arena";

export struct Dual {
  val: f64;
  der: f64;
}

export function dualNew(v: f64, d: f64): usize {
  let p: usize = stdAlloc(sizeof(Dual));
  let x: Dual = changetype<Dual>(p);
  x.val = v;
  x.der = d;
  return p;
}

export function dualVal(p: usize): f64 {
  return p != 0 ? changetype<Dual>(p).val : 0.0;
}

export function dualDer(p: usize): f64 {
  return p != 0 ? changetype<Dual>(p).der : 0.0;
}

export function dualAdd(aPtr: usize, bPtr: usize): usize {
  let a: Dual = changetype<Dual>(aPtr);
  let b: Dual = changetype<Dual>(bPtr);
  return dualNew(a.val + b.val, a.der + b.der);
}

export function dualSub(aPtr: usize, bPtr: usize): usize {
  let a: Dual = changetype<Dual>(aPtr);
  let b: Dual = changetype<Dual>(bPtr);
  return dualNew(a.val - b.val, a.der - b.der);
}

export function dualMul(aPtr: usize, bPtr: usize): usize {
  let a: Dual = changetype<Dual>(aPtr);
  let b: Dual = changetype<Dual>(bPtr);
  return dualNew(a.val * b.val, a.der * b.val + a.val * b.der);
}

export function dualDiv(aPtr: usize, bPtr: usize): usize {
  let a: Dual = changetype<Dual>(aPtr);
  let b: Dual = changetype<Dual>(bPtr);
  let denom: f64 = b.val * b.val;
  return dualNew(a.val / b.val, (a.der * b.val - a.val * b.der) / denom);
}

function evalPolyDual(c0: f64, c1: f64, c2: f64, x: f64): usize {
  let xd: usize = dualNew(x, 1.0);
  let dc0: usize = dualNew(c0, 0.0);
  let dc1: usize = dualNew(c1, 0.0);
  let dc2: usize = dualNew(c2, 0.0);
  let x2: usize = dualMul(xd, xd);
  let t1: usize = dualMul(dc1, xd);
  let t2: usize = dualMul(dc2, x2);
  return dualAdd(dc0, dualAdd(t1, t2));
}

export function adEvalPolyVal(c0: f64, c1: f64, c2: f64, x: f64): f64 {
  return dualVal(evalPolyDual(c0, c1, c2, x));
}

export function adEvalPolyDer(c0: f64, c1: f64, c2: f64, x: f64): f64 {
  return dualDer(evalPolyDual(c0, c1, c2, x));
}
