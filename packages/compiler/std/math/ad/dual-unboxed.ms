// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation unboxed Forward-Mode AD (Dual & vectorized DualK) + pure-.ms math helpers.
// Zero calls to alloc() anywhere in this module; operates purely on f64 scalars or caller-owned ptr<f64> slots.

import {
  cosF64,
  expF64,
  fabs,
  floorF64 as elemFloorF64,
  sinF64,
} from "../elementary";

export function absF64(x: f64): f64 {
  return fabs(x);
}

export function floorF64(x: f64): f64 {
  return elemFloorF64(x);
}

export function sinApprox(x: f64): f64 {
  return sinF64(x);
}

export function cosApprox(x: f64): f64 {
  return cosF64(x);
}

export function expApprox(x: f64): f64 {
  return expF64(x);
}

// ---- Scalar Dual Slot Operations (slot layout: [val, der]) ----

export function dualSet(out: ptr<f64>, val: f64, der: f64): void {
  out[0] = val;
  out[1] = der;
}

export function dualValAt(slot: ptr<f64>): f64 {
  return slot[0];
}

export function dualDerAt(slot: ptr<f64>): f64 {
  return slot[1];
}

export function dualAddInto(out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  let bv: f64 = b[0];
  let bd: f64 = b[1];
  out[0] = av + bv;
  out[1] = ad + bd;
}

export function dualSubInto(out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  let bv: f64 = b[0];
  let bd: f64 = b[1];
  out[0] = av - bv;
  out[1] = ad - bd;
}

export function dualMulInto(out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  let bv: f64 = b[0];
  let bd: f64 = b[1];
  out[0] = av * bv;
  out[1] = ad * bv + av * bd;
}

export function dualDivInto(out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  let bv: f64 = b[0];
  let bd: f64 = b[1];
  out[0] = av / bv;
  out[1] = (ad * bv - av * bd) / (bv * bv);
}

export function dualNegInto(out: ptr<f64>, a: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  out[0] = -av;
  out[1] = -ad;
}

export function dualSinInto(out: ptr<f64>, a: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  out[0] = sinApprox(av);
  out[1] = cosApprox(av) * ad;
}

export function dualCosInto(out: ptr<f64>, a: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  out[0] = cosApprox(av);
  out[1] = -sinApprox(av) * ad;
}

export function dualExpInto(out: ptr<f64>, a: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  let e: f64 = expApprox(av);
  out[0] = e;
  out[1] = e * ad;
}

// Pure-register scalar AD derivative combinators (0 memory ops)
export function dualMulDer(av: f64, ad: f64, bv: f64, bd: f64): f64 {
  return ad * bv + av * bd;
}

export function dualDivDer(av: f64, ad: f64, bv: f64, bd: f64): f64 {
  return (ad * bv - av * bd) / (bv * bv);
}

export function dualSinDer(av: f64, ad: f64): f64 {
  return cosApprox(av) * ad;
}

export function dualCosDer(av: f64, ad: f64): f64 {
  return -sinApprox(av) * ad;
}

export function dualExpDer(av: f64, ad: f64): f64 {
  return expApprox(av) * ad;
}

// Unboxed quadratic polynomial evaluation: p(x) = c0 + c1*x + c2*x^2
// Writes [val, der] into `out` (if non-null) and returns primal value.
export function dualEvalPolyUnboxed(c0: f64, c1: f64, c2: f64, x: f64, out: ptr<f64>): f64 {
  let v: f64 = c0 + x * (c1 + c2 * x);
  let d: f64 = c1 + 2.0 * c2 * x;
  if ((out as usize) != 0) {
    out[0] = v;
    out[1] = d;
  }
  return v;
}

// Unboxed Horner polynomial evaluation for arbitrary degree: sum_{i=0}^{deg} coeffs[i] * x^i
export function dualEvalPolyHornerUnboxed(coeffs: ptr<f64>, deg: i32, x: f64, out: ptr<f64>): f64 {
  if (deg < 0) {
    if ((out as usize) != 0) {
      out[0] = 0.0;
      out[1] = 0.0;
    }
    return 0.0;
  }
  let v: f64 = coeffs[deg];
  let d: f64 = 0.0;
  let i: i32 = deg - 1;
  while (i >= 0) {
    d = d * x + v;
    v = v * x + coeffs[i];
    i -= 1;
  }
  if ((out as usize) != 0) {
    out[0] = v;
    out[1] = d;
  }
  return v;
}

// ---- Vectorized DualK Operations (buffer layout: [val, d0, d1, ..., d_{k-1}]) ----

export function dualKSet(k: i32, out: ptr<f64>, val: f64, ders: ptr<f64>): void {
  out[0] = val;
  let hasDers: bool = (ders as usize) != 0;
  for (let i: i32 = 0; i < k; i += 1) {
    out[i + 1] = ders[i] if hasDers else 0.0;
  }
}

export function dualKAdd(k: i32, out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  out[0] = a[0] + b[0];
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = a[i] + b[i];
  }
}

export function dualKSub(k: i32, out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  out[0] = a[0] - b[0];
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = a[i] - b[i];
  }
}

export function dualKMul(k: i32, out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  let av: f64 = a[0];
  let bv: f64 = b[0];
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = a[i] * bv + av * b[i];
  }
  out[0] = av * bv;
}

export function dualKDiv(k: i32, out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  let av: f64 = a[0];
  let bv: f64 = b[0];
  let denom: f64 = bv * bv;
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = (a[i] * bv - av * b[i]) / denom;
  }
  out[0] = av / bv;
}

export function dualKNeg(k: i32, out: ptr<f64>, a: ptr<f64>): void {
  for (let i: i32 = 0; i <= k; i += 1) {
    out[i] = -a[i];
  }
}

export function dualKSin(k: i32, out: ptr<f64>, a: ptr<f64>): void {
  let av: f64 = a[0];
  let ca: f64 = cosApprox(av);
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = ca * a[i];
  }
  out[0] = sinApprox(av);
}

export function dualKCos(k: i32, out: ptr<f64>, a: ptr<f64>): void {
  let av: f64 = a[0];
  let nsa: f64 = -sinApprox(av);
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = nsa * a[i];
  }
  out[0] = cosApprox(av);
}

export function dualKExp(k: i32, out: ptr<f64>, a: ptr<f64>): void {
  let e: f64 = expApprox(a[0]);
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = e * a[i];
  }
  out[0] = e;
}
