// SPDX-License-Identifier: AGPL-3.0-or-later
// Worker 1E end-to-end SIMD runtime regression tests (WASM-MIR & C23-MIR parity):
// - INT_MIN / negative loop bounds (no signed underflow OOB)
// - i32x4 wrapping overflow (add, sub, mul, neg, abs, auto-vectorized loops)
// - f32x4 / f64x2 / i32x4 vector math ops (signed-zero min/max, abs, sqrt, rounding)
// - FP reduction signed-zero (-0.0) & tail accuracy
// - CC_KERNEL under --opt-mir=2 compiles cleanly without vectorizing kernel loops
import { alloc } from "@modelscript/std/mem/arena";

function addI32From(a: i32*, b: i32*, out: i32*, start: i32, bound: i32): void {
  for (let i = start; i < bound; i += 1) {
    unsafe { out[i] = a[i] + b[i]; }
  }
}

function mulI32(a: i32*, b: i32*, out: i32*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { out[i] = a[i] * b[i]; }
  }
}

function sumI32(a: i32*, n: i32): i32 {
  let acc = 0;
  for (let i = 0; i < n; i += 1) {
    unsafe { acc = acc + a[i]; }
  }
  return acc;
}

function sumF64(a: f64*, n: i32, init: f64): f64 {
  let acc = init;
  for (let i = 0; i < n; i += 1) {
    unsafe { acc = acc + a[i]; }
  }
  return acc;
}

function sumF32(a: f32*, n: i32, init: f32): f32 {
  let acc = init;
  for (let i = 0; i < n; i += 1) {
    unsafe { acc = acc + a[i]; }
  }
  return acc;
}

function isNegZeroF64(x: f64): bool {
  if (x != 0.0) return false;
  return (1.0 / x) < 0.0;
}

function isNegZeroF32(x: f32): bool {
  if (x != (0.0 as f32)) return false;
  return ((1.0 as f32) / x) < (0.0 as f32);
}

@kernel
@workgroup_size(64)
export function kernel_loop_not_vectorized(a: i32*, b: i32*, out: i32*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { out[i] = a[i] + b[i]; }
  }
}

export function test_int_min_loop_bounds(): i32 {
  unsafe {
    let a = alloc(32 * 4) as i32*;
    let b = alloc(32 * 4) as i32*;
    let out = alloc(32 * 4) as i32*;
    for (let i = 0; i < 32; i += 1) {
      a[i] = 111;
      b[i] = 222;
      out[i] = 999;
    }
    let intMin: i32 = -2147483647 - 1;
    let intMax: i32 = 2147483647;
    // None of these should execute any iteration (no OOB writes, sentinel intact).
    addI32From(a, b, out, 0, intMin);
    addI32From(a, b, out, 1, intMin);
    addI32From(a, b, out, 10, intMin + 1);
    addI32From(a, b, out, intMax, intMin);
    addI32From(a, b, out, 0, -1);
    addI32From(a, b, out, 5, 2);
    for (let i = 0; i < 32; i += 1) {
      if (out[i] != 999) return 1;
    }
    // Positive tail sanity check.
    addI32From(a, b, out, 0, 13);
    for (let i = 0; i < 13; i += 1) {
      if (out[i] != 333) return 2;
    }
    if (out[13] != 999) return 3;
  }
  return 0;
}

export function test_i32x4_wrapping_overflow(): i32 {
  let intMax: i32 = 2147483647;
  let intMin: i32 = -2147483647 - 1;
  unsafe {
    let ab = alloc(16) as i32*;
    let bb = alloc(16) as i32*;
    ab[0] = intMax; ab[1] = intMin; ab[2] = 0x40000000; ab[3] = -1;
    bb[0] = 1;      bb[1] = -1;     bb[2] = 4;          bb[3] = intMin;
    let va = simdLoad128(ab);
    let vb = simdLoad128(bb);

    let vadd = i32x4Add(va, vb);
    if (i32x4Extract(vadd, 0) != intMin) return 1;
    if (i32x4Extract(vadd, 1) != intMax) return 2;

    let vsub = i32x4Sub(va, vb);
    if (i32x4Extract(vsub, 1) != (intMin + 1)) return 3;

    let vmul = i32x4Mul(va, vb);
    if (i32x4Extract(vmul, 2) != 0) return 4;

    let vneg = i32x4Neg(va);
    if (i32x4Extract(vneg, 1) != intMin) return 5;
    if (i32x4Extract(vneg, 3) != 1) return 6;

    let vabs = i32x4Abs(va);
    if (i32x4Extract(vabs, 1) != intMin) return 7;
    if (i32x4Extract(vabs, 3) != 1) return 8;

    // Auto-vectorized wrapping i32 loop & reduction.
    let xs = alloc(16 * 4) as i32*;
    let ys = alloc(16 * 4) as i32*;
    let os = alloc(16 * 4) as i32*;
    for (let i = 0; i < 16; i += 1) {
      xs[i] = intMax;
      ys[i] = 2;
      os[i] = 0;
    }
    mulI32(xs, ys, os, 16);
    if (os[0] != -2 || os[15] != -2) return 9;
    let s = sumI32(xs, 16);
    if (s != -16) return 10;
  }
  return 0;
}

export function test_vec_math_ops(): i32 {
  unsafe {
    let fa = alloc(16) as f32*;
    let fb = alloc(16) as f32*;
    let pz: f32 = 0.0 as f32;
    let nz: f32 = -pz;
    fa[0] = nz;   fa[1] = 4.0 as f32;   fa[2] = -2.75 as f32; fa[3] = 2.5 as f32;
    fb[0] = pz;   fb[1] = 9.0 as f32;   fb[2] = 1.25 as f32;  fb[3] = 3.5 as f32;
    let vfa = simdLoad128(fa);
    let vfb = simdLoad128(fb);

    let fmin = f32x4Min(vfa, vfb);
    let fmax = f32x4Max(vfa, vfb);
    if (!isNegZeroF32(f32x4Extract(fmin, 0))) return 1;
    if (isNegZeroF32(f32x4Extract(fmax, 0))) return 2;

    let fabs = f32x4Abs(vfa);
    if (isNegZeroF32(f32x4Extract(fabs, 0))) return 3;
    if (f32x4Extract(fabs, 2) != (2.75 as f32)) return 4;

    let fsq = f32x4Sqrt(vfb);
    if (f32x4Extract(fsq, 1) != (3.0 as f32)) return 5;
    if (f32x4Extract(f32x4Floor(vfa), 2) != (-3.0 as f32)) return 6;
    if (f32x4Extract(f32x4Ceil(vfa), 2) != (-2.0 as f32)) return 7;
    if (f32x4Extract(f32x4Trunc(vfa), 2) != (-2.0 as f32)) return 8;
    if (f32x4Extract(f32x4Nearest(vfa), 3) != (2.0 as f32)) return 9; // ties-to-even

    let da = alloc(16) as f64*;
    let db = alloc(16) as f64*;
    let dz: f64 = 0.0;
    let dnz: f64 = -dz;
    da[0] = dnz; da[1] = -3.75;
    db[0] = dz;  db[1] = 16.0;
    let vda = simdLoad128(da);
    let vdb = simdLoad128(db);
    if (!isNegZeroF64(f64x2Extract(f64x2Min(vda, vdb), 0))) return 10;
    if (isNegZeroF64(f64x2Extract(f64x2Max(vda, vdb), 0))) return 11;
    if (isNegZeroF64(f64x2Extract(f64x2Abs(vda), 0))) return 12;
    if (f64x2Extract(f64x2Sqrt(vdb), 1) != 4.0) return 13;
    if (f64x2Extract(f64x2Floor(vda), 1) != -4.0) return 14;
    if (f64x2Extract(f64x2Ceil(vda), 1) != -3.0) return 15;
    if (f64x2Extract(f64x2Trunc(vda), 1) != -3.0) return 16;

    let ia = alloc(16) as i32*;
    let ib = alloc(16) as i32*;
    ia[0] = -10; ia[1] = 20; ia[2] = -3; ia[3] = 4;
    ib[0] = -5;  ib[1] = 15; ib[2] = 3;  ib[3] = -4;
    let via = simdLoad128(ia);
    let vib = simdLoad128(ib);
    let imn = i32x4MinS(via, vib);
    let imx = i32x4MaxS(via, vib);
    if (i32x4Extract(imn, 0) != -10 || i32x4Extract(imn, 1) != 15) return 17;
    if (i32x4Extract(imx, 0) != -5 || i32x4Extract(imx, 1) != 20) return 18;
  }
  return 0;
}

export function test_fp_reduction_signed_zero(): i32 {
  unsafe {
    let xd = alloc(16 * 8) as f64*;
    let xf = alloc(16 * 4) as f32*;
    let dz: f64 = 0.0;
    let dnz: f64 = -dz;
    let fz: f32 = 0.0 as f32;
    let fnz: f32 = -fz;
    for (let i = 0; i < 16; i += 1) {
      xd[i] = dnz;
      xf[i] = fnz;
    }
    if (!isNegZeroF64(sumF64(xd, 0, dnz))) return 1;
    if (!isNegZeroF64(sumF64(xd, 8, dnz))) return 2;
    if (!isNegZeroF64(sumF64(xd, 13, dnz))) return 3;
    if (isNegZeroF64(sumF64(xd, 8, dz))) return 4;

    if (!isNegZeroF32(sumF32(xf, 0, fnz))) return 5;
    if (!isNegZeroF32(sumF32(xf, 8, fnz))) return 6;
    if (!isNegZeroF32(sumF32(xf, 13, fnz))) return 7;
    if (isNegZeroF32(sumF32(xf, 8, fz))) return 8;
  }
  return 0;
}
