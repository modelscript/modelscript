// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end Phase 4 Round 1 MIR auto-vectorization execution parity test:
// Tests f32 SAXPY, f64 dot-product reduction, and i32 elementwise add across
// tail lengths n = 0, 1, 3, 4, 7, 13, 64 on WASM-MIR and C23-MIR (--opt-mir=2 and --opt-mir=0).
import { alloc } from "@modelscript/std/mem/arena";

function saxpyF32(x: f32*, y: f32*, a: f32, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { y[i] = a * x[i] + y[i]; }
  }
}

function dotF64(x: f64*, y: f64*, n: i32): f64 {
  let acc: f64 = 0.0;
  for (let i = 0; i < n; i += 1) {
    unsafe { acc = acc + x[i] * y[i]; }
  }
  return acc;
}

function addI32(a: i32*, b: i32*, out: i32*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { out[i] = a[i] + b[i]; }
  }
}

function checkLen(n: i32): i32 {
  let cap = 64;
  unsafe {
    let xf = alloc((cap as usize) * 4) as f32*;
    let yf = alloc((cap as usize) * 4) as f32*;
    let xd = alloc((cap as usize) * 8) as f64*;
    let yd = alloc((cap as usize) * 8) as f64*;
    let ai = alloc((cap as usize) * 4) as i32*;
    let bi = alloc((cap as usize) * 4) as i32*;
    let oi = alloc((cap as usize) * 4) as i32*;

    let refDot: f64 = 0.0;
    for (let i = 0; i < n; i += 1) {
      xf[i] = (i + 1) as f32;
      yf[i] = (i * 2) as f32;
      xd[i] = (i + 1) as f64;
      yd[i] = (i + 3) as f64;
      refDot += ((i + 1) as f64) * ((i + 3) as f64);
      ai[i] = i * 3 + 1;
      bi[i] = i * 5 - 7;
      oi[i] = 0;
    }

    saxpyF32(xf, yf, 2.5 as f32, n);
    for (let i = 0; i < n; i += 1) {
      let want: f32 = (2.5 as f32) * ((i + 1) as f32) + ((i * 2) as f32);
      let diff: f32 = yf[i] - want;
      if (diff < (0.0 as f32)) diff = -diff;
      if (diff > (0.001 as f32)) return 10;
    }

    let gotDot = dotF64(xd, yd, n);
    let ddiff = gotDot - refDot;
    if (ddiff < 0.0) ddiff = -ddiff;
    if (ddiff > 0.0001) return 20;

    addI32(ai, bi, oi, n);
    for (let i = 0; i < n; i += 1) {
      if (oi[i] != (i * 3 + 1) + (i * 5 - 7)) return 30;
    }
  }
  return 0;
}

export function test_phase4_vectorize_tails(): i32 {
  let r0 = checkLen(0); if (r0 != 0) return r0 + 1;
  let r1 = checkLen(1); if (r1 != 0) return r1 + 2;
  let r3 = checkLen(3); if (r3 != 0) return r3 + 3;
  let r4 = checkLen(4); if (r4 != 0) return r4 + 4;
  let r7 = checkLen(7); if (r7 != 0) return r7 + 5;
  let r13 = checkLen(13); if (r13 != 0) return r13 + 6;
  let r64 = checkLen(64); if (r64 != 0) return r64 + 7;
  return 0;
}

// Verify O(1) preheader runtime non-overlap alias guard falls back to exact scalar semantics.
export function test_phase4_vectorize_aliased_overlap(): i32 {
  unsafe {
    let buf = alloc(32 * 4) as i32*;
    let ref = alloc(32 * 4) as i32*;
    let zeros = alloc(32 * 4) as i32*;
    for (let i = 0; i < 32; i += 1) {
      buf[i] = i + 1;
      ref[i] = i + 1;
      zeros[i] = 0;
    }
    // Overlapping destination out = buf + 1, source a = buf (prefix sum!)
    addI32(buf, zeros, (buf as usize + 4) as i32*, 16);
    for (let i = 0; i < 16; i += 1) {
      ref[i + 1] = ref[i] + zeros[i];
    }
    for (let i = 0; i < 17; i += 1) {
      if (buf[i] != ref[i]) return i + 1;
    }
  }
  return 0;
}
