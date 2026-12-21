// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 1A: Hardware WASM scalar float, SIMD float math intrinsics, and core/math tests.
import { alloc } from "@modelscript/std/mem/arena";
import {
  E,
  LN2,
  PI,
  TAU,
  abs,
  absF32,
  acos,
  asin,
  atan,
  atan2,
  ceil,
  ceilF32,
  copysign,
  copysignF32,
  cos,
  cosh,
  exp,
  floor,
  floorF32,
  hypot,
  isNaN,
  log,
  log2,
  log10,
  max,
  maxF32,
  min,
  minF32,
  nearest,
  nearestF32,
  pow,
  powInteger,
  round,
  sin,
  sinh,
  sqrt,
  sqrtF32,
  tan,
  tanh,
  trunc,
  truncF32,
} from "@modelscript/std/core/math";

function isNegZeroF64(x: f64): bool {
  return x == 0.0 && f64Copysign(1.0, x) < 0.0;
}

function isPosZeroF64(x: f64): bool {
  return x == 0.0 && f64Copysign(1.0, x) > 0.0;
}

function isNegZeroF32(x: f32): bool {
  return x == 0.0f32 && f32Copysign(1.0f32, x) < 0.0f32;
}

function isPosZeroF32(x: f32): bool {
  return x == 0.0f32 && f32Copysign(1.0f32, x) > 0.0f32;
}

function nearF64(a: f64, b: f64, tol: f64): bool {
  return f64Abs(a - b) <= tol;
}

function nearF32(a: f32, b: f32, tol: f32): bool {
  return f32Abs(a - b) <= tol;
}

export function test_f64_scalar_intrinsics(): i32 {
  let nan = 0.0 / 0.0;
  let inf = 1.0 / 0.0;
  let ninf = -1.0 / 0.0;
  let nzero = -0.0;

  // f64Sqrt
  if (f64Sqrt(9.0) != 3.0) return 1;
  if (f64Sqrt(0.0) != 0.0 || !isPosZeroF64(f64Sqrt(0.0))) return 2;
  if (!isNegZeroF64(f64Sqrt(nzero))) return 3;
  if (f64Sqrt(inf) != inf) return 4;
  if (!isNaN(f64Sqrt(-1.0))) return 5;
  if (!isNaN(f64Sqrt(ninf))) return 6;
  if (!isNaN(f64Sqrt(nan))) return 7;

  // f64Floor / f64Ceil / f64Trunc
  if (f64Floor(2.7) != 2.0 || f64Floor(-2.1) != -3.0) return 8;
  if (!isNaN(f64Floor(nan)) || f64Floor(inf) != inf || f64Floor(ninf) != ninf) return 9;
  if (!isNegZeroF64(f64Floor(nzero))) return 10;

  if (f64Ceil(2.1) != 3.0 || f64Ceil(-2.7) != -2.0) return 11;
  if (!isNaN(f64Ceil(nan)) || f64Ceil(inf) != inf || f64Ceil(ninf) != ninf) return 12;
  if (!isNegZeroF64(f64Ceil(-0.5))) return 13;

  if (f64Trunc(2.9) != 2.0 || f64Trunc(-2.9) != -2.0) return 14;
  if (!isNegZeroF64(f64Trunc(-0.9))) return 15;
  if (!isNaN(f64Trunc(nan)) || f64Trunc(inf) != inf || f64Trunc(ninf) != ninf) return 16;

  // f64Nearest (IEEE-754 ties-to-even)
  if (f64Nearest(2.5) != 2.0 || f64Nearest(3.5) != 4.0) return 17;
  if (f64Nearest(-2.5) != -2.0 || f64Nearest(-3.5) != -4.0) return 18;
  if (!isNegZeroF64(f64Nearest(-0.5)) || !isPosZeroF64(f64Nearest(0.5))) return 19;
  if (!isNaN(f64Nearest(nan)) || f64Nearest(inf) != inf || f64Nearest(ninf) != ninf) return 20;

  // f64Abs
  if (f64Abs(-4.5) != 4.5 || f64Abs(4.5) != 4.5) return 21;
  if (!isPosZeroF64(f64Abs(nzero))) return 22;
  if (f64Abs(ninf) != inf || !isNaN(f64Abs(nan))) return 23;

  // f64Min / f64Max
  if (f64Min(3.0, -5.0) != -5.0 || f64Max(3.0, -5.0) != 3.0) return 24;
  if (!isNaN(f64Min(nan, 1.0)) || !isNaN(f64Min(1.0, nan))) return 25;
  if (!isNaN(f64Max(nan, 1.0)) || !isNaN(f64Max(1.0, nan))) return 26;
  if (!isNegZeroF64(f64Min(0.0, nzero)) || !isPosZeroF64(f64Max(0.0, nzero))) return 27;
  if (f64Min(ninf, 0.0) != ninf || f64Max(inf, 0.0) != inf) return 28;

  // f64Copysign
  if (f64Copysign(5.0, -2.0) != -5.0 || f64Copysign(-5.0, 2.0) != 5.0) return 29;
  if (!isNegZeroF64(f64Copysign(0.0, -1.0)) || !isPosZeroF64(f64Copysign(nzero, 1.0))) return 30;
  if (f64Copysign(inf, -1.0) != ninf) return 31;
  return 0;
}

export function test_f32_scalar_intrinsics(): i32 {
  let nan: f32 = 0.0f32 / 0.0f32;
  let inf: f32 = 1.0f32 / 0.0f32;
  let ninf: f32 = -1.0f32 / 0.0f32;
  let nzero: f32 = -0.0f32;

  // f32Sqrt
  if (f32Sqrt(16.0f32) != 4.0f32) return 1;
  if (!isPosZeroF32(f32Sqrt(0.0f32)) || !isNegZeroF32(f32Sqrt(nzero))) return 2;
  if (f32Sqrt(inf) != inf) return 3;
  let sqNeg = f32Sqrt(-1.0f32);
  let sqNan = f32Sqrt(nan);
  if (sqNeg == sqNeg || sqNan == sqNan) return 4;

  // f32Floor / f32Ceil / f32Trunc
  if (f32Floor(2.7f32) != 2.0f32 || f32Floor(-2.1f32) != -3.0f32) return 5;
  if (!isNegZeroF32(f32Floor(nzero))) return 6;
  if (f32Ceil(2.1f32) != 3.0f32 || f32Ceil(-2.7f32) != -2.0f32) return 7;
  if (!isNegZeroF32(f32Ceil(-0.5f32))) return 8;
  if (f32Trunc(2.9f32) != 2.0f32 || f32Trunc(-2.9f32) != -2.0f32) return 9;
  if (!isNegZeroF32(f32Trunc(-0.9f32))) return 10;

  // f32Nearest (ties-to-even)
  if (f32Nearest(2.5f32) != 2.0f32 || f32Nearest(3.5f32) != 4.0f32) return 11;
  if (f32Nearest(-2.5f32) != -2.0f32 || f32Nearest(-3.5f32) != -4.0f32) return 12;
  if (!isNegZeroF32(f32Nearest(-0.5f32)) || !isPosZeroF32(f32Nearest(0.5f32))) return 13;

  // f32Abs / f32Min / f32Max / f32Copysign
  if (f32Abs(-3.25f32) != 3.25f32 || !isPosZeroF32(f32Abs(nzero))) return 14;
  if (f32Abs(ninf) != inf) return 15;
  if (f32Min(2.0f32, -4.0f32) != -4.0f32 || f32Max(2.0f32, -4.0f32) != 2.0f32) return 16;
  let mnNan = f32Min(nan, 1.0f32);
  let mxNan = f32Max(1.0f32, nan);
  if (mnNan == mnNan || mxNan == mxNan) return 17;
  if (!isNegZeroF32(f32Min(0.0f32, nzero)) || !isPosZeroF32(f32Max(0.0f32, nzero))) return 18;
  if (f32Copysign(7.0f32, -3.0f32) != -7.0f32 || f32Copysign(-7.0f32, 3.0f32) != 7.0f32) return 19;
  if (!isNegZeroF32(f32Copysign(0.0f32, -1.0f32)) || f32Copysign(inf, -1.0f32) != ninf) return 20;
  // Float literal coercion for f32 builtins
  if (f32Sqrt(25.0) != 5.0f32 || f32Min(1.5, 2.5) != 1.5f32) return 21;
  return 0;
}

export function test_simd_math_intrinsics(): i32 {
  let inf32: f32 = 1.0f32 / 0.0f32;
  unsafe {
    let f32Buf = alloc(16) as f32*;
    f32Buf[0] = 4.0f32;
    f32Buf[1] = -9.0f32;
    f32Buf[2] = -0.0f32;
    f32Buf[3] = inf32;
    let vf32 = simdLoad128(f32Buf);

    let v32Abs = f32x4Abs(vf32);
    if (f32x4Extract(v32Abs, 0) != 4.0f32) return 1;
    if (f32x4Extract(v32Abs, 1) != 9.0f32) return 2;
    if (!isPosZeroF32(f32x4Extract(v32Abs, 2))) return 3;
    if (f32x4Extract(v32Abs, 3) != inf32) return 4;

    let v32Neg = f32x4Neg(vf32);
    if (f32x4Extract(v32Neg, 0) != -4.0f32) return 5;
    if (f32x4Extract(v32Neg, 1) != 9.0f32) return 6;
    if (!isPosZeroF32(f32x4Extract(v32Neg, 2))) return 7;
    if (f32x4Extract(v32Neg, 3) != -inf32) return 8;

    let v32Sqrt = f32x4Sqrt(vf32);
    if (f32x4Extract(v32Sqrt, 0) != 2.0f32) return 9;
    let s1 = f32x4Extract(v32Sqrt, 1);
    if (s1 == s1) return 10; // sqrt(-9) must be NaN
    if (!isNegZeroF32(f32x4Extract(v32Sqrt, 2))) return 11;
    if (f32x4Extract(v32Sqrt, 3) != inf32) return 12;

    let f64Buf = alloc(16) as f64*;
    f64Buf[0] = -16.0;
    f64Buf[1] = 25.0;
    let vf64 = simdLoad128(f64Buf);

    let v64Abs = f64x2Abs(vf64);
    if (f64x2Extract(v64Abs, 0) != 16.0 || f64x2Extract(v64Abs, 1) != 25.0) return 13;

    let v64Neg = f64x2Neg(vf64);
    if (f64x2Extract(v64Neg, 0) != 16.0 || f64x2Extract(v64Neg, 1) != -25.0) return 14;

    let v64Sqrt = f64x2Sqrt(vf64);
    if (!isNaN(f64x2Extract(v64Sqrt, 0))) return 15;
    if (f64x2Extract(v64Sqrt, 1) != 5.0) return 16;

    // -0.0 sign preservation on f64x2Neg / f64x2Abs / f64x2Sqrt
    let zBuf = alloc(16) as f64*;
    zBuf[0] = 0.0;
    zBuf[1] = -0.0;
    let vz = simdLoad128(zBuf);
    if (!isNegZeroF64(f64x2Extract(f64x2Neg(vz), 0))) return 17;
    if (!isPosZeroF64(f64x2Extract(f64x2Neg(vz), 1))) return 18;
    if (!isPosZeroF64(f64x2Extract(f64x2Abs(vz), 1))) return 19;
    if (!isNegZeroF64(f64x2Extract(f64x2Sqrt(vz), 1))) return 20;
  }
  return 0;
}

export function test_core_math_wrappers(): i32 {
  if (!nearF64(TAU, 2.0 * PI, 1e-14)) return 1;
  if (floor(2.9) != 2.0 || ceil(2.1) != 3.0) return 2;
  // round uses floor(x + 0.5); nearest uses IEEE ties-to-even.
  if (round(2.5) != 3.0 || nearest(2.5) != 2.0) return 3;
  if (trunc(-3.8) != -3.0 || abs(-3.8) != 3.8) return 4;
  if (min(1.0, 2.0) != 1.0 || max(1.0, 2.0) != 2.0) return 5;
  if (copysign(3.0, -1.0) != -3.0) return 6;
  if (sqrt(49.0) != 7.0 || powInteger(2.0, -3) != 0.125) return 7;
  if (!nearF64(sin(PI * 0.5), 1.0, 1e-10) || !nearF64(cos(PI), -1.0, 1e-10) || !nearF64(tan(PI * 0.25), 1.0, 1e-10)) return 8;
  if (!nearF64(exp(1.0), E, 1e-10) || !nearF64(log(2.0), LN2, 1e-10)) return 9;

  // f32 wrappers
  if (sqrtF32(9.0f32) != 3.0f32) return 10;
  if (floorF32(-1.2f32) != -2.0f32 || ceilF32(-1.2f32) != -1.0f32) return 11;
  if (nearestF32(2.5f32) != 2.0f32 || truncF32(-2.9f32) != -2.0f32) return 12;
  if (absF32(-5.5f32) != 5.5f32) return 13;
  if (minF32(-1.0f32, 2.0f32) != -1.0f32 || maxF32(-1.0f32, 2.0f32) != 2.0f32) return 14;
  if (!nearF32(copysignF32(4.0f32, -1.0f32), -4.0f32, 0.0f32)) return 15;
  return 0;
}

export function test_core_math_transcendentals(): i32 {
  let nan = 0.0 / 0.0;
  let inf = 1.0 / 0.0;
  let ninf = -1.0 / 0.0;
  let nzero = -0.0;

  // atan
  if (!isPosZeroF64(atan(0.0)) || !isNegZeroF64(atan(nzero))) return 1;
  if (!nearF64(atan(1.0), PI * 0.25, 1e-12)) return 2;
  if (!nearF64(atan(-1.0), -PI * 0.25, 1e-12)) return 3;
  if (!nearF64(atan(0.5), 0.4636476090008061, 1e-12)) return 4;
  if (!nearF64(atan(10.0), 1.4711276743037347, 1e-12)) return 5;
  if (!nearF64(atan(inf), PI * 0.5, 1e-12) || !nearF64(atan(ninf), -PI * 0.5, 1e-12)) return 6;
  if (!isNaN(atan(nan))) return 7;

  // atan2: all 4 quadrants + axes + signed zeros + infinities
  if (!nearF64(atan2(1.0, 1.0), PI * 0.25, 1e-12)) return 8;        // Q1
  if (!nearF64(atan2(1.0, -1.0), 3.0 * PI * 0.25, 1e-12)) return 9; // Q2
  if (!nearF64(atan2(-1.0, -1.0), -3.0 * PI * 0.25, 1e-12)) return 10; // Q3
  if (!nearF64(atan2(-1.0, 1.0), -PI * 0.25, 1e-12)) return 11;     // Q4
  if (!isPosZeroF64(atan2(0.0, 1.0)) || !isNegZeroF64(atan2(nzero, 1.0))) return 12;
  if (!nearF64(atan2(0.0, -1.0), PI, 1e-12) || !nearF64(atan2(nzero, -1.0), -PI, 1e-12)) return 13;
  if (!isPosZeroF64(atan2(0.0, 0.0)) || !isNegZeroF64(atan2(nzero, 0.0))) return 14;
  if (!nearF64(atan2(0.0, nzero), PI, 1e-12) || !nearF64(atan2(nzero, nzero), -PI, 1e-12)) return 15;
  if (!nearF64(atan2(1.0, 0.0), PI * 0.5, 1e-12) || !nearF64(atan2(-1.0, 0.0), -PI * 0.5, 1e-12)) return 16;
  if (!nearF64(atan2(inf, inf), PI * 0.25, 1e-12) || !nearF64(atan2(inf, ninf), 3.0 * PI * 0.25, 1e-12)) return 17;
  if (!nearF64(atan2(ninf, inf), -PI * 0.25, 1e-12) || !nearF64(atan2(ninf, ninf), -3.0 * PI * 0.25, 1e-12)) return 18;
  if (!isPosZeroF64(atan2(1.0, inf)) || !isNegZeroF64(atan2(-1.0, inf))) return 19;
  if (!nearF64(atan2(1.0, ninf), PI, 1e-12) || !nearF64(atan2(-1.0, ninf), -PI, 1e-12)) return 20;
  if (!isNaN(atan2(nan, 1.0)) || !isNaN(atan2(1.0, nan))) return 21;

  // asin / acos
  if (!isPosZeroF64(asin(0.0)) || !isNegZeroF64(asin(nzero))) return 22;
  if (!nearF64(asin(0.5), PI / 6.0, 1e-12) || !nearF64(asin(-0.5), -PI / 6.0, 1e-12)) return 23;
  if (!nearF64(asin(1.0), PI * 0.5, 1e-12) || !nearF64(asin(-1.0), -PI * 0.5, 1e-12)) return 24;
  if (!isNaN(asin(1.1)) || !isNaN(asin(-1.1)) || !isNaN(asin(nan))) return 25;

  if (acos(1.0) != 0.0 || acos(-1.0) != PI) return 26;
  if (!nearF64(acos(0.0), PI * 0.5, 1e-12) || !nearF64(acos(0.5), PI / 3.0, 1e-12)) return 27;
  if (!isNaN(acos(1.1)) || !isNaN(acos(-1.1)) || !isNaN(acos(nan))) return 28;

  // log2 / log10
  if (!nearF64(log2(1.0), 0.0, 1e-12) || !nearF64(log2(8.0), 3.0, 1e-11) || !nearF64(log2(0.25), -2.0, 1e-11)) return 29;
  if (log2(0.0) != ninf || log2(inf) != inf || !isNaN(log2(-1.0))) return 30;
  if (!nearF64(log10(1.0), 0.0, 1e-12) || !nearF64(log10(1000.0), 3.0, 1e-11) || !nearF64(log10(0.01), -2.0, 1e-11)) return 31;
  if (log10(0.0) != ninf || log10(inf) != inf || !isNaN(log10(-1.0))) return 32;

  // pow
  if (pow(2.0, 10.0) != 1024.0 || pow(9.0, 0.5) > 3.0 + 1e-11 || pow(9.0, 0.5) < 3.0 - 1e-11) return 33;
  if (pow(-2.0, 3.0) != -8.0 || pow(-2.0, 4.0) != 16.0) return 34;
  if (!isNaN(pow(-2.0, 0.5))) return 35;
  if (pow(0.0, 0.0) != 1.0 || pow(nan, 0.0) != 1.0 || pow(1.0, nan) != 1.0) return 36;
  if (pow(0.0, -2.0) != inf || pow(nzero, -3.0) != ninf || !isNegZeroF64(pow(nzero, 3.0))) return 37;
  if (pow(inf, 2.0) != inf || pow(inf, -2.0) != 0.0) return 38;
  if (pow(2.0, inf) != inf || pow(2.0, ninf) != 0.0 || pow(0.5, inf) != 0.0 || pow(0.5, ninf) != inf) return 39;

  // hypot (including overflow/underflow safety)
  if (!nearF64(hypot(3.0, 4.0), 5.0, 1e-12)) return 40;
  if (!nearF64(hypot(3e200, 4e200), 5e200, 1e188)) return 41;
  if (!nearF64(hypot(3e-200, 4e-200), 5e-200, 1e-212)) return 42;
  if (hypot(inf, nan) != inf || hypot(ninf, 1.0) != inf) return 43;
  if (!isNaN(hypot(nan, 1.0)) || hypot(0.0, 0.0) != 0.0) return 44;

  // sinh / cosh / tanh
  if (!isPosZeroF64(sinh(0.0)) || !isNegZeroF64(sinh(nzero))) return 45;
  if (cosh(0.0) != 1.0) return 46;
  if (!isPosZeroF64(tanh(0.0)) || !isNegZeroF64(tanh(nzero))) return 47;
  if (!nearF64(sinh(1.0), 1.1752011936438014, 1e-10)) return 48;
  if (!nearF64(cosh(1.0), 1.5430806348152437, 1e-10)) return 49;
  if (!nearF64(tanh(1.0), 0.7615941559557649, 1e-10)) return 50;
  // Identity cosh^2(x) - sinh^2(x) == 1
  let sx = sinh(2.5);
  let cx = cosh(2.5);
  if (!nearF64(cx * cx - sx * sx, 1.0, 1e-9)) return 51;
  if (tanh(100.0) != 1.0 || tanh(-100.0) != -1.0) return 52;
  if (!nearF64(sinh(1e-5), 1e-5, 1e-15) || !nearF64(tanh(1e-5), 1e-5, 1e-15)) return 53;
  if (!isNaN(sinh(nan)) || !isNaN(cosh(nan)) || !isNaN(tanh(nan))) return 54;
  return 0;
}

export function test_extended_simd_builtins(): i32 {
  let nan64 = 0.0 / 0.0;
  let inf64 = 1.0 / 0.0;
  let ninf64 = -1.0 / 0.0;
  let nzero64 = -0.0;

  // f64x2Min / f64x2Max: negatives, -0.0, NaN, Inf
  unsafe {
    let a64 = alloc(16) as f64*;
    let b64 = alloc(16) as f64*;
    a64[0] = 0.0;
    a64[1] = -3.5;
    b64[0] = nzero64;
    b64[1] = 2.25;
    let va64 = simdLoad128(a64);
    let vb64 = simdLoad128(b64);
    let vMin64 = f64x2Min(va64, vb64);
    let vMax64 = f64x2Max(va64, vb64);
    if (!isNegZeroF64(f64x2Extract(vMin64, 0))) return 1;
    if (f64x2Extract(vMin64, 1) != -3.5) return 2;
    if (!isPosZeroF64(f64x2Extract(vMax64, 0))) return 3;
    if (f64x2Extract(vMax64, 1) != 2.25) return 4;

    // NaN propagation on f64x2Min / f64x2Max (both operand positions)
    let n64a = alloc(16) as f64*;
    let n64b = alloc(16) as f64*;
    n64a[0] = nan64;
    n64a[1] = 1.0;
    n64b[0] = 1.0;
    n64b[1] = nan64;
    let vnMin = f64x2Min(simdLoad128(n64a), simdLoad128(n64b));
    let vnMax = f64x2Max(simdLoad128(n64a), simdLoad128(n64b));
    if (!isNaN(f64x2Extract(vnMin, 0)) || !isNaN(f64x2Extract(vnMin, 1))) return 5;
    if (!isNaN(f64x2Extract(vnMax, 0)) || !isNaN(f64x2Extract(vnMax, 1))) return 6;

    // f64x2Floor / f64x2Ceil / f64x2Trunc / f64x2Nearest (negatives, ties-to-even, -0.0, NaN, Inf)
    let r64 = alloc(16) as f64*;
    r64[0] = 2.5;
    r64[1] = -2.5;
    let vr64 = simdLoad128(r64);
    let f64Fl = f64x2Floor(vr64);
    let f64Cl = f64x2Ceil(vr64);
    let f64Tr = f64x2Trunc(vr64);
    let f64Nr = f64x2Nearest(vr64);
    if (f64x2Extract(f64Fl, 0) != 2.0 || f64x2Extract(f64Fl, 1) != -3.0) return 7;
    if (f64x2Extract(f64Cl, 0) != 3.0 || f64x2Extract(f64Cl, 1) != -2.0) return 8;
    if (f64x2Extract(f64Tr, 0) != 2.0 || f64x2Extract(f64Tr, 1) != -2.0) return 9;
    if (f64x2Extract(f64Nr, 0) != 2.0 || f64x2Extract(f64Nr, 1) != -2.0) return 10;

    let r64b = alloc(16) as f64*;
    r64b[0] = 3.5;
    r64b[1] = -3.5;
    let f64NrB = f64x2Nearest(simdLoad128(r64b));
    if (f64x2Extract(f64NrB, 0) != 4.0 || f64x2Extract(f64NrB, 1) != -4.0) return 11;

    let r64z = alloc(16) as f64*;
    r64z[0] = -0.5;
    r64z[1] = nan64;
    let vr64z = simdLoad128(r64z);
    if (!isNegZeroF64(f64x2Extract(f64x2Ceil(vr64z), 0)) || !isNaN(f64x2Extract(f64x2Ceil(vr64z), 1))) return 12;
    if (!isNegZeroF64(f64x2Extract(f64x2Trunc(vr64z), 0)) || !isNaN(f64x2Extract(f64x2Trunc(vr64z), 1))) return 13;
    if (!isNegZeroF64(f64x2Extract(f64x2Nearest(vr64z), 0)) || !isNaN(f64x2Extract(f64x2Nearest(vr64z), 1))) return 14;
    if (f64x2Extract(f64x2Floor(vr64z), 0) != -1.0 || !isNaN(f64x2Extract(f64x2Floor(vr64z), 1))) return 15;

    let r64i = alloc(16) as f64*;
    r64i[0] = inf64;
    r64i[1] = ninf64;
    let vr64i = simdLoad128(r64i);
    if (f64x2Extract(f64x2Min(vr64i, f64x2Splat(0.0)), 0) != 0.0 || f64x2Extract(f64x2Min(vr64i, f64x2Splat(0.0)), 1) != ninf64) return 16;
    if (f64x2Extract(f64x2Max(vr64i, f64x2Splat(0.0)), 0) != inf64 || f64x2Extract(f64x2Max(vr64i, f64x2Splat(0.0)), 1) != 0.0) return 17;

    // f32x4Floor / f32x4Ceil / f32x4Trunc / f32x4Nearest
    let r32 = alloc(16) as f32*;
    r32[0] = 2.5f32;
    r32[1] = 3.5f32;
    r32[2] = -2.5f32;
    r32[3] = -3.5f32;
    let vr32 = simdLoad128(r32);

    let f32Fl = f32x4Floor(vr32);
    if (f32x4Extract(f32Fl, 0) != 2.0f32 || f32x4Extract(f32Fl, 1) != 3.0f32) return 18;
    if (f32x4Extract(f32Fl, 2) != -3.0f32 || f32x4Extract(f32Fl, 3) != -4.0f32) return 19;

    let f32Cl = f32x4Ceil(vr32);
    if (f32x4Extract(f32Cl, 0) != 3.0f32 || f32x4Extract(f32Cl, 1) != 4.0f32) return 20;
    if (f32x4Extract(f32Cl, 2) != -2.0f32 || f32x4Extract(f32Cl, 3) != -3.0f32) return 21;

    let f32Tr = f32x4Trunc(vr32);
    if (f32x4Extract(f32Tr, 0) != 2.0f32 || f32x4Extract(f32Tr, 1) != 3.0f32) return 22;
    if (f32x4Extract(f32Tr, 2) != -2.0f32 || f32x4Extract(f32Tr, 3) != -3.0f32) return 23;

    let f32Nr = f32x4Nearest(vr32);
    if (f32x4Extract(f32Nr, 0) != 2.0f32 || f32x4Extract(f32Nr, 1) != 4.0f32) return 24;
    if (f32x4Extract(f32Nr, 2) != -2.0f32 || f32x4Extract(f32Nr, 3) != -4.0f32) return 25;

    let r32z = alloc(16) as f32*;
    r32z[0] = -0.5f32;
    r32z[1] = 0.5f32;
    r32z[2] = -0.0f32;
    r32z[3] = 0.0f32 / 0.0f32;
    let vr32z = simdLoad128(r32z);
    if (!isNegZeroF32(f32x4Extract(f32x4Ceil(vr32z), 0)) || !isNegZeroF32(f32x4Extract(f32x4Trunc(vr32z), 0))) return 26;
    if (!isNegZeroF32(f32x4Extract(f32x4Nearest(vr32z), 0)) || !isPosZeroF32(f32x4Extract(f32x4Nearest(vr32z), 1))) return 27;
    let n32 = f32x4Extract(f32x4Floor(vr32z), 3);
    if (n32 == n32) return 28;

    // i32x4MinS / i32x4MaxS / i32x4Abs / i32x4Neg (including INT32_MIN = -2147483648)
    let intMin: i32 = -2147483647 - 1;
    let intMax: i32 = 2147483647;
    let ia = alloc(16) as i32*;
    let ib = alloc(16) as i32*;
    ia[0] = intMin;
    ia[1] = -7;
    ia[2] = 0;
    ia[3] = 42;
    ib[0] = -1;
    ib[1] = 5;
    ib[2] = -3;
    ib[3] = intMax;
    let via = simdLoad128(ia);
    let vib = simdLoad128(ib);

    let viMin = i32x4MinS(via, vib);
    if (i32x4Extract(viMin, 0) != intMin || i32x4Extract(viMin, 1) != -7) return 29;
    if (i32x4Extract(viMin, 2) != -3 || i32x4Extract(viMin, 3) != 42) return 30;

    let viMax = i32x4MaxS(via, vib);
    if (i32x4Extract(viMax, 0) != -1 || i32x4Extract(viMax, 1) != 5) return 31;
    if (i32x4Extract(viMax, 2) != 0 || i32x4Extract(viMax, 3) != intMax) return 32;

    let viAbs = i32x4Abs(via);
    if (i32x4Extract(viAbs, 0) != intMin) return 33; // wrapping two's complement
    if (i32x4Extract(viAbs, 1) != 7 || i32x4Extract(viAbs, 2) != 0 || i32x4Extract(viAbs, 3) != 42) return 34;

    let viNeg = i32x4Neg(via);
    if (i32x4Extract(viNeg, 0) != intMin) return 35; // wrapping two's complement
    if (i32x4Extract(viNeg, 1) != 7 || i32x4Extract(viNeg, 2) != 0 || i32x4Extract(viNeg, 3) != -42) return 36;
  }

  return 0;
}
