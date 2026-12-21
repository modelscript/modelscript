// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2D: Broadcast tree fusion and f64x2/f32x4 SIMD vectorization with zero intermediate allocations.
import { alloc, arenaAllocatedBytes } from "@modelscript/std/mem/arena";

function absF64(x: f64): f64 {
  return -x if x < 0.0 else x;
}

function absF32(x: f32): f32 {
  return -x if x < 0.0f32 else x;
}

function fillF64(p: f64*, n: i32, base: f64, step: f64): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { p[i] = base + (i as f64) * step; }
  }
}

function fillF32(p: f32*, n: i32, base: f32, step: f32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { p[i] = base + (i as f32) * step; }
  }
}

function checkF64Len(n: i32): i32 {
  unsafe {
    let aBuf = alloc(n * 8) as f64*;
    let bBuf = alloc(n * 8) as f64*;
    let cBuf = alloc(n * 8) as f64*;
    let dBuf = alloc(n * 8) as f64*;
    fillF64(aBuf, n, 1.5, 1.25);
    fillF64(bBuf, n, 2.0, 0.5);
    fillF64(cBuf, n, 3.0, 0.75);
    fillF64(dBuf, n, 0.5, 0.25);

    let sa: f64[] = aBuf[0..n];
    let sb: f64[] = bBuf[0..n];
    let sc: f64[] = cBuf[0..n];
    let sd: f64[] = dBuf[0..n];

    // (a .+ b) .* c
    let m0 = arenaAllocatedBytes();
    let r1 = (sa .+ sb) .* sc;
    let m1 = arenaAllocatedBytes();
    let delta1 = (m1 - m0) as i32;
    if (delta1 > n * 8 + 16) return 1;
    if (delta1 >= 2 * n * 8) return 2;
    for (let i = 0; i < n; i += 1) {
      let want = (aBuf[i] + bBuf[i]) * cBuf[i];
      if (absF64(r1[i] - want) > 1e-12) return 3;
    }

    // a .+ b .* 2.0
    let m2 = arenaAllocatedBytes();
    let r2 = sa .+ sb .* 2.0;
    let m3 = arenaAllocatedBytes();
    let delta2 = (m3 - m2) as i32;
    if (delta2 > n * 8 + 16) return 4;
    for (let i = 0; i < n; i += 1) {
      let want = aBuf[i] + bBuf[i] * 2.0;
      if (absF64(r2[i] - want) > 1e-12) return 5;
    }

    // (a .- b) ./ c
    let m4 = arenaAllocatedBytes();
    let r3 = (sa .- sb) ./ sc;
    let m5 = arenaAllocatedBytes();
    let delta3 = (m5 - m4) as i32;
    if (delta3 > n * 8 + 16) return 6;
    for (let i = 0; i < n; i += 1) {
      let want = (aBuf[i] - bBuf[i]) / cBuf[i];
      if (absF64(r3[i] - want) > 1e-12) return 7;
    }

    // (a .+ b) .- (c .* d)
    let m6 = arenaAllocatedBytes();
    let r4 = (sa .+ sb) .- (sc .* sd);
    let m7 = arenaAllocatedBytes();
    let delta4 = (m7 - m6) as i32;
    if (delta4 > n * 8 + 16) return 8;
    for (let i = 0; i < n; i += 1) {
      let want = (aBuf[i] + bBuf[i]) - (cBuf[i] * dBuf[i]);
      if (absF64(r4[i] - want) > 1e-12) return 9;
    }
  }

  return 0;
}

function checkF32Len(n: i32): i32 {
  unsafe {
    let aBuf = alloc(n * 4) as f32*;
    let bBuf = alloc(n * 4) as f32*;
    let cBuf = alloc(n * 4) as f32*;
    fillF32(aBuf, n, 1.0f32, 0.5f32);
    fillF32(bBuf, n, 2.0f32, 0.25f32);
    fillF32(cBuf, n, 4.0f32, 0.5f32);

    let sa: f32[] = aBuf[0..n];
    let sb: f32[] = bBuf[0..n];
    let sc: f32[] = cBuf[0..n];

    // (a .+ b) .* c
    let m0 = arenaAllocatedBytes();
    let r1 = (sa .+ sb) .* sc;
    let m1 = arenaAllocatedBytes();
    let delta1 = (m1 - m0) as i32;
    if (delta1 > n * 4 + 16) return 1;
    if (delta1 >= 2 * n * 4) return 2;
    for (let i = 0; i < n; i += 1) {
      let want = (aBuf[i] + bBuf[i]) * cBuf[i];
      if (absF32(r1[i] - want) > 1e-5f32) return 3;
    }

    // a .+ b .* 2.0f32
    let m2 = arenaAllocatedBytes();
    let r2 = sa .+ sb .* 2.0f32;
    let m3 = arenaAllocatedBytes();
    let delta2 = (m3 - m2) as i32;
    if (delta2 > n * 4 + 16) return 4;
    for (let i = 0; i < n; i += 1) {
      let want = aBuf[i] + bBuf[i] * 2.0f32;
      if (absF32(r2[i] - want) > 1e-5f32) return 5;
    }

    // (a .- b) ./ c
    let m4 = arenaAllocatedBytes();
    let r3 = (sa .- sb) ./ sc;
    let m5 = arenaAllocatedBytes();
    let delta3 = (m5 - m4) as i32;
    if (delta3 > n * 4 + 16) return 6;
    for (let i = 0; i < n; i += 1) {
      let want = (aBuf[i] - bBuf[i]) / cBuf[i];
      if (absF32(r3[i] - want) > 1e-5f32) return 7;
    }
  }

  return 0;
}

export function test_broadcast_fusion_f64(): i32 {
  let rc = checkF64Len(8);
  if (rc != 0) return 10 + rc;
  rc = checkF64Len(5);
  if (rc != 0) return 20 + rc;
  rc = checkF64Len(7);
  if (rc != 0) return 30 + rc;
  rc = checkF64Len(13);
  if (rc != 0) return 40 + rc;
  return 0;
}

export function test_broadcast_fusion_f32(): i32 {
  let rc = checkF32Len(8);
  if (rc != 0) return 10 + rc;
  rc = checkF32Len(5);
  if (rc != 0) return 20 + rc;
  rc = checkF32Len(7);
  if (rc != 0) return 30 + rc;
  rc = checkF32Len(13);
  if (rc != 0) return 40 + rc;
  return 0;
}

export function test_broadcast_fusion_array_lit(): i32 {
  let a = [1, 2, 3, 4, 5];
  let b = [10, 20, 30, 40, 50];
  let c = [2, 3, 1, 4, 5];

  let m0 = arenaAllocatedBytes();
  let r = (a .+ b) .* c;
  let m1 = arenaAllocatedBytes();
  let delta = (m1 - m0) as i32;
  // Single allocation for 5 i32 elements (20 B, <= 36 B with alignment), never 2x.
  if (delta >= 2 * 5 * 4) return 1;

  unsafe {
    if (r[0] != 22) return 2;
    if (r[1] != 66) return 3;
    if (r[2] != 33) return 4;
    if (r[3] != 176) return 5;
    if (r[4] != 275) return 6;
  }
  return 0;
}
