// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave S8-2 (S8E): End-to-end Wasm 128-bit SIMD (`0xfd`) codegen and runtime test.
import { alloc } from "@modelscript/std/mem/arena";

function helperDotF32(a: f32x4, b: f32x4): f32 {
  let prod = f32x4Mul(a, b);
  return f32x4Extract(prod, 0) + f32x4Extract(prod, 1) + f32x4Extract(prod, 2) + f32x4Extract(prod, 3);
}

export function test_simd_f32x4(): i32 {
  unsafe {
    let aBuf = alloc(16) as f32*;
    let bBuf = alloc(16) as f32*;
    let outBuf = alloc(16) as f32*;
    aBuf[0] = 1.0f32; aBuf[1] = 2.0f32; aBuf[2] = 3.0f32; aBuf[3] = 4.0f32;
    bBuf[0] = 2.0f32; bBuf[1] = 4.0f32; bBuf[2] = 6.0f32; bBuf[3] = 8.0f32;

    let va = simdLoad128(aBuf);
    let vb = simdLoad128(bBuf);

    let vadd = f32x4Add(va, vb);
    let vsub = f32x4Sub(vb, va);
    let vdiv = f32x4Div(vb, va);
    let vmin = f32x4Min(va, f32x4Splat(2.5f32));
    let vmax = f32x4Max(va, f32x4Splat(2.5f32));

    simdStore128(outBuf, vadd);
    if (outBuf[0] != 3.0f32 || outBuf[3] != 12.0f32) return 1;
    if (f32x4Extract(vsub, 2) != 3.0f32) return 2;
    if (f32x4Extract(vdiv, 1) != 2.0f32) return 3;
    if (f32x4Extract(vmin, 0) != 1.0f32 || f32x4Extract(vmin, 3) != 2.5f32) return 4;
    if (f32x4Extract(vmax, 0) != 2.5f32 || f32x4Extract(vmax, 3) != 4.0f32) return 5;
    // 1*2 + 2*4 + 3*6 + 4*8 = 2 + 8 + 18 + 32 = 60
    let fa = f32x4Add(va, f32x4Splat(0.0f32));
    let fb = f32x4Add(vb, f32x4Splat(0.0f32));
    if (helperDotF32(fa, fb) != 60.0f32) return 6;
  }
  return 0;
}

export function test_simd_f64x2(): i32 {
  unsafe {
    let aBuf = alloc(16) as f64*;
    let bBuf = alloc(16) as f64*;
    aBuf[0] = 3.0; aBuf[1] = 10.0;
    bBuf[0] = 1.5; bBuf[1] = 2.0;

    let va = simdLoad128(aBuf);
    let vb = simdLoad128(bBuf);
    let vs = f64x2Splat(4.0);

    let vadd = f64x2Add(va, vb);
    let vsub = f64x2Sub(va, vb);
    let vmul = f64x2Mul(vb, vs);
    let vdiv = f64x2Div(va, vb);

    if (f64x2Extract(vadd, 0) != 4.5 || f64x2Extract(vadd, 1) != 12.0) return 1;
    if (f64x2Extract(vsub, 0) != 1.5 || f64x2Extract(vsub, 1) != 8.0) return 2;
    if (f64x2Extract(vmul, 0) != 6.0 || f64x2Extract(vmul, 1) != 8.0) return 3;
    if (f64x2Extract(vdiv, 0) != 2.0 || f64x2Extract(vdiv, 1) != 5.0) return 4;
  }
  return 0;
}

export function test_simd_i32x4_and_v128(): i32 {
  unsafe {
    let aBuf = alloc(16) as i32*;
    let bBuf = alloc(16) as i32*;
    aBuf[0] = 10; aBuf[1] = 20; aBuf[2] = 30; aBuf[3] = 40;
    bBuf[0] = 3;  bBuf[1] = 4;  bBuf[2] = 5;  bBuf[3] = 6;

    let va = simdLoad128(aBuf);
    let vb = simdLoad128(bBuf);
    let vs = i32x4Splat(2);

    let vadd = i32x4Add(va, vb);
    let vsub = i32x4Sub(va, vb);
    let vmul = i32x4Mul(vb, vs);
    if (i32x4Extract(vadd, 0) != 13 || i32x4Extract(vadd, 3) != 46) return 1;
    if (i32x4Extract(vsub, 1) != 16 || i32x4Extract(vsub, 2) != 25) return 2;
    if (i32x4Extract(vmul, 0) != 6 || i32x4Extract(vmul, 3) != 12) return 3;

    let m1 = i32x4Splat(0x0f);
    let m2 = i32x4Splat(0x33);
    if (i32x4Extract(i32x4And(m1, m2), 0) != 0x03) return 4;
    if (i32x4Extract(i32x4Or(m1, m2), 1) != 0x3f) return 5;
    if (i32x4Extract(i32x4Xor(m1, m2), 2) != 0x3c) return 6;

    let v1 = v128And(m1, m2);
    let v2 = v128Or(m1, m2);
    let v3 = v128Xor(m1, m2);
    let v4 = v128Not(i32x4Splat(0));
    if (i32x4Extract(v1, 0) != 0x03) return 7;
    if (i32x4Extract(v2, 0) != 0x3f) return 8;
    if (i32x4Extract(v3, 0) != 0x3c) return 9;
    if (i32x4Extract(v4, 0) != -1 || i32x4Extract(v4, 3) != -1) return 10;
  }
  return 0;
}
