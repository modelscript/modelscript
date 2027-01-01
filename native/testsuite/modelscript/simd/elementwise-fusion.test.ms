// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6: Elementwise producer-consumer loop fusion in MIR (`mir-fusion.ms`).
// Verifies exact numerical correctness, zero-temp dead allocation elimination
// for fusable `a + b * 2.0 + c` patterns (f64, f32, i32 chains, in-place),
// and strict soundness for overlapping pointers and escaping temporaries.
import { alloc, arenaAllocatedBytes } from "@modelscript/std/mem/arena";

function absF64(x: f64): f64 {
  return -x if x < 0.0 else x;
}

function absF32(x: f32): f32 {
  return -x if x < 0.0f32 else x;
}

function checkF64Len(n: i32): i32 {
  let bytes: usize = ((n if n > 0 else 1) as usize) * 8;
  unsafe {
    let a = alloc(bytes) as f64*;
    let b = alloc(bytes) as f64*;
    let c = alloc(bytes) as f64*;
    let out = alloc(bytes) as f64*;
    for (let i = 0; i < n; i += 1) {
      a[i] = 1.5 + (i as f64) * 0.25;
      b[i] = 2.0 + (i as f64) * 0.5;
      c[i] = 3.0 - (i as f64) * 0.125;
      out[i] = 0.0;
    }

    let m0 = arenaAllocatedBytes();
    let tmp = alloc((n as usize) * 8) as f64*;
    for (let i = 0; i < n; i += 1) {
      tmp[i] = a[i] + b[i] * 2.0;
    }
    for (let i = 0; i < n; i += 1) {
      out[i] = tmp[i] + c[i];
    }
    let m1 = arenaAllocatedBytes();
    let delta = (m1 - m0) as i32;
    if (n > 0 && delta != 0) return 1;

    for (let i = 0; i < n; i += 1) {
      let want = (a[i] + b[i] * 2.0) + c[i];
      if (absF64(out[i] - want) > 1e-12) return 2;
    }
  }
  return 0;
}

function checkF32Len(n: i32): i32 {
  let bytes: usize = ((n if n > 0 else 1) as usize) * 4;
  unsafe {
    let a = alloc(bytes) as f32*;
    let b = alloc(bytes) as f32*;
    let c = alloc(bytes) as f32*;
    let out = alloc(bytes) as f32*;
    for (let i = 0; i < n; i += 1) {
      a[i] = 1.0f32 + (i as f32) * 0.25f32;
      b[i] = 2.0f32 + (i as f32) * 0.5f32;
      c[i] = 0.5f32 + (i as f32) * 0.125f32;
      out[i] = 0.0f32;
    }

    let m0 = arenaAllocatedBytes();
    let tmp = alloc((n as usize) * 4) as f32*;
    for (let i = 0; i < n; i += 1) {
      tmp[i] = a[i] + b[i] * 2.0f32;
    }
    for (let i = 0; i < n; i += 1) {
      out[i] = tmp[i] + c[i];
    }
    let m1 = arenaAllocatedBytes();
    let delta = (m1 - m0) as i32;
    if (n > 0 && delta != 0) return 1;

    for (let i = 0; i < n; i += 1) {
      let want = (a[i] + b[i] * 2.0f32) + c[i];
      if (absF32(out[i] - want) > 1e-5f32) return 2;
    }
  }
  return 0;
}

function overlapHelper(a: f64*, b: f64*, c: f64*, out: f64*, n: i32): void {
  unsafe {
    let tmp = alloc((n as usize) * 8) as f64*;
    for (let i = 0; i < n; i += 1) {
      tmp[i] = a[i] + b[i] * 2.0;
    }
    for (let i = 0; i < n; i += 1) {
      out[i] = tmp[i] + c[i];
    }
  }
}

export function test_elementwise_fusion_f64(): i32 {
  let r0 = checkF64Len(0); if (r0 != 0) return 10 + r0;
  let r1 = checkF64Len(1); if (r1 != 0) return 20 + r1;
  let r3 = checkF64Len(3); if (r3 != 0) return 30 + r3;
  let r4 = checkF64Len(4); if (r4 != 0) return 40 + r4;
  let r7 = checkF64Len(7); if (r7 != 0) return 50 + r7;
  let r13 = checkF64Len(13); if (r13 != 0) return 60 + r13;
  let r64 = checkF64Len(64); if (r64 != 0) return 70 + r64;
  return 0;
}

export function test_elementwise_fusion_f32(): i32 {
  let r0 = checkF32Len(0); if (r0 != 0) return 10 + r0;
  let r1 = checkF32Len(1); if (r1 != 0) return 20 + r1;
  let r3 = checkF32Len(3); if (r3 != 0) return 30 + r3;
  let r4 = checkF32Len(4); if (r4 != 0) return 40 + r4;
  let r7 = checkF32Len(7); if (r7 != 0) return 50 + r7;
  let r13 = checkF32Len(13); if (r13 != 0) return 60 + r13;
  let r64 = checkF32Len(64); if (r64 != 0) return 70 + r64;
  return 0;
}

export function test_elementwise_fusion_i32_chain(): i32 {
  let n = 32;
  unsafe {
    let a = alloc((n as usize) * 4) as i32*;
    let b = alloc((n as usize) * 4) as i32*;
    let c = alloc((n as usize) * 4) as i32*;
    let out = alloc((n as usize) * 4) as i32*;
    for (let i = 0; i < n; i += 1) {
      a[i] = i + 1;
      b[i] = i * 3 - 2;
      c[i] = 7 - i;
      out[i] = 0;
    }

    let m0 = arenaAllocatedBytes();
    let t1 = alloc((n as usize) * 4) as i32*;
    let t2 = alloc((n as usize) * 4) as i32*;
    for (let i = 0; i < n; i += 1) {
      t1[i] = a[i] + b[i] * 2;
    }
    for (let i = 0; i < n; i += 1) {
      t2[i] = t1[i] + c[i];
    }
    for (let i = 0; i < n; i += 1) {
      out[i] = t2[i] - a[i];
    }
    let m1 = arenaAllocatedBytes();
    if (((m1 - m0) as i32) != 0) return 1;

    for (let i = 0; i < n; i += 1) {
      let want = ((a[i] + b[i] * 2) + c[i]) - a[i];
      if (out[i] != want) return 2;
    }
  }
  return 0;
}

export function test_elementwise_fusion_inplace(): i32 {
  let n = 16;
  unsafe {
    let a = alloc((n as usize) * 8) as f64*;
    let b = alloc((n as usize) * 8) as f64*;
    let c = alloc((n as usize) * 8) as f64*;
    let wantBuf = alloc((n as usize) * 8) as f64*;
    for (let i = 0; i < n; i += 1) {
      a[i] = (i as f64) + 1.0;
      b[i] = (i as f64) * 0.5;
      c[i] = 4.0;
      wantBuf[i] = (a[i] + b[i] * 2.0) + c[i];
    }

    let m0 = arenaAllocatedBytes();
    let tmp = alloc((n as usize) * 8) as f64*;
    for (let i = 0; i < n; i += 1) {
      tmp[i] = a[i] + b[i] * 2.0;
    }
    for (let i = 0; i < n; i += 1) {
      a[i] = tmp[i] + c[i];
    }
    let m1 = arenaAllocatedBytes();
    if (((m1 - m0) as i32) != 0) return 1;

    for (let i = 0; i < n; i += 1) {
      if (absF64(a[i] - wantBuf[i]) > 1e-12) return 2;
    }
  }
  return 0;
}

export function test_elementwise_fusion_overlap_safe(): i32 {
  let n = 16;
  unsafe {
    let buf = alloc(((n + 2) as usize) * 8) as f64*;
    let refBuf = alloc(((n + 2) as usize) * 8) as f64*;
    let b = alloc((n as usize) * 8) as f64*;
    let c = alloc((n as usize) * 8) as f64*;
    for (let i = 0; i < n + 2; i += 1) {
      buf[i] = (i + 1) as f64;
      refBuf[i] = (i + 1) as f64;
    }
    for (let i = 0; i < n; i += 1) {
      b[i] = (i as f64) * 0.5;
      c[i] = 1.25;
    }
    // Overlapping destination: out = buf + 1 aliases a = buf shifted by +1.
    overlapHelper(buf, b, c, (buf as usize + 8) as f64*, n);
    // Unfused reference: compute full snapshot before writing buf[i + 1].
    let snap = alloc((n as usize) * 8) as f64*;
    for (let i = 0; i < n; i += 1) {
      snap[i] = refBuf[i] + b[i] * 2.0;
    }
    for (let i = 0; i < n; i += 1) {
      refBuf[i + 1] = snap[i] + c[i];
    }
    for (let i = 0; i < n + 1; i += 1) {
      if (absF64(buf[i] - refBuf[i]) > 1e-12) return i + 1;
    }
  }
  return 0;
}

export function test_elementwise_fusion_escaped_tmp(): i32 {
  let n = 8;
  unsafe {
    let a = alloc((n as usize) * 8) as f64*;
    let b = alloc((n as usize) * 8) as f64*;
    let c = alloc((n as usize) * 8) as f64*;
    let out = alloc((n as usize) * 8) as f64*;
    let tmp = alloc((n as usize) * 8) as f64*;
    for (let i = 0; i < n; i += 1) {
      a[i] = (i + 1) as f64;
      b[i] = 3.0;
      c[i] = 0.5;
    }
    for (let i = 0; i < n; i += 1) {
      tmp[i] = a[i] + b[i] * 2.0;
    }
    for (let i = 0; i < n; i += 1) {
      out[i] = tmp[i] + c[i];
    }
    // `tmp` is read after the consumer loop, so fusion must NOT drop `tmp`.
    let checkTmp = tmp[0] + tmp[n - 1];
    if (absF64(checkTmp - 21.0) > 1e-12) return 1;
    for (let i = 0; i < n; i += 1) {
      let want = ((i + 1) as f64 + 6.0) + 0.5;
      if (absF64(out[i] - want) > 1e-12) return 2;
    }
  }
  return 0;
}
