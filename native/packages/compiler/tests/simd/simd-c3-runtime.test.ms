// SPDX-License-Identifier: AGPL-3.0-or-later
// Worker 3C end-to-end runtime parity tests (WASM-MIR, C23-MIR, x64):
// - Aliasing / overlapping pointer params (must fall back to scalar, zero miscompile!)
// - If-converted diamond loops (if/else value blend + predicated single-arm store)
// - min & max reductions for i32, f32, f64 (odd tails, negative values, n=0/1)
// - i8, i16, i64, u32 element-wise loops (including wrapping & unsigned boundaries)
import { alloc } from "@modelscript/std/mem/arena";

function addAliasI32(a: i32*, b: i32*, out: i32*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { out[i] = a[i] + b[i]; }
  }
}

function copyShiftedI32(src: i32*, dst: i32*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { dst[i] = src[i] + 1; }
  }
}

function ifElseI32(a: i32*, out: i32*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe {
      let x = a[i];
      if (x > 0) {
        out[i] = x * 2;
      } else {
        out[i] = x + 1;
      }
    }
  }
}

function ifOnlyStoreI32(a: i32*, out: i32*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe {
      let x = a[i];
      if (x > 0) {
        out[i] = x * 3;
      }
    }
  }
}

function minI32(a: i32*, n: i32, init: i32): i32 {
  let m = init;
  for (let i = 0; i < n; i += 1) {
    unsafe {
      let x = a[i];
      if (x < m) m = x;
    }
  }
  return m;
}

function maxI32(a: i32*, n: i32, init: i32): i32 {
  let m = init;
  for (let i = 0; i < n; i += 1) {
    unsafe {
      let x = a[i];
      if (x > m) m = x;
    }
  }
  return m;
}

function minF32(a: f32*, n: i32, init: f32): f32 {
  let m = init;
  for (let i = 0; i < n; i += 1) {
    unsafe {
      let x = a[i];
      if (x < m) m = x;
    }
  }
  return m;
}

function maxF64(a: f64*, n: i32, init: f64): f64 {
  let m = init;
  for (let i = 0; i < n; i += 1) {
    unsafe {
      let x = a[i];
      if (x > m) m = x;
    }
  }
  return m;
}

function addI8(a: i8*, b: i8*, out: i8*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { out[i] = (a[i] + b[i]) as i8; }
  }
}

function addI16(a: i16*, b: i16*, out: i16*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { out[i] = (a[i] + b[i]) as i16; }
  }
}

function addI64(a: i64*, b: i64*, out: i64*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { out[i] = a[i] + b[i]; }
  }
}

function addU32(a: u32*, b: u32*, out: u32*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { out[i] = a[i] + b[i]; }
  }
}

export function test_aliasing_overlapping_pointers(): i32 {
  unsafe {
    let buf = alloc(40 * 4) as i32*;
    for (let i = 0; i < 40; i += 1) buf[i] = i + 1;

    // Forward overlap: dst = buf + 1, src = buf (MUST match sequential recurrence!).
    let dstFwd = ((buf as usize) + 4) as i32*;
    copyShiftedI32(buf, dstFwd, 21);
    // Expected: buf[0]=1, buf[1]=2, buf[2]=3, ..., buf[21]=22!
    for (let i = 0; i < 22; i += 1) {
      if (buf[i] != i + 1) return 1;
    }

    // Check out = buf + 2 aliasing with a = buf, b = buf + 1
    for (let i = 0; i < 40; i += 1) buf[i] = 1;
    let pB = ((buf as usize) + 4) as i32*;
    let pO = ((buf as usize) + 8) as i32*;
    addAliasI32(buf, pB, pO, 15);
    // Fibonacci-like: buf[0]=1, buf[1]=1, buf[2]=2, buf[3]=3, buf[4]=5, buf[5]=8...
    let f0 = 1; let f1 = 1;
    for (let i = 2; i < 17; i += 1) {
      let fn2 = f0 + f1;
      if (buf[i] != fn2) return 2;
      f0 = f1;
      f1 = fn2;
    }

    // Exact same pointer (in-place a[i] = a[i] + a[i]).
    for (let i = 0; i < 20; i += 1) buf[i] = i;
    addAliasI32(buf, buf, buf, 19);
    for (let i = 0; i < 19; i += 1) {
      if (buf[i] != i * 2) return 3;
    }
  }
  return 0;
}

export function test_if_converted_loops(): i32 {
  unsafe {
    let n = 23;
    let a = alloc((n as usize) * 4) as i32*;
    let out = alloc((n as usize) * 4) as i32*;
    for (let i = 0; i < n; i += 1) {
      a[i] = i - 10; // -10..12
      out[i] = 777;
    }
    ifElseI32(a, out, n);
    for (let i = 0; i < n; i += 1) {
      let x = i - 10;
      let exp = (x * 2) if x > 0 else (x + 1);
      if (out[i] != exp) return 1;
    }

    for (let i = 0; i < n; i += 1) out[i] = 555;
    ifOnlyStoreI32(a, out, n);
    for (let i = 0; i < n; i += 1) {
      let x = i - 10;
      let exp = (x * 3) if x > 0 else 555;
      if (out[i] != exp) return 2;
    }
  }
  return 0;
}

export function test_min_max_reductions_runtime(): i32 {
  unsafe {
    let n = 19;
    let ai = alloc((n as usize) * 4) as i32*;
    let af = alloc((n as usize) * 4) as f32*;
    let ad = alloc((n as usize) * 8) as f64*;
    for (let i = 0; i < n; i += 1) {
      ai[i] = (i * 7) % 23 - 11;
      af[i] = ((i * 5) % 19 - 9) as f32;
      ad[i] = ((i * 11) % 29 - 14) as f64;
    }
    ai[13] = -999;
    ai[17] = 888;
    af[9] = -42.5 as f32;
    ad[18] = 123.25;

    if (minI32(ai, n, 100000) != -999) return 1;
    if (maxI32(ai, n, -100000) != 888) return 2;
    if (minI32(ai, 0, 42) != 42) return 3;
    if (maxI32(ai, 1, -100) != ai[0]) return 4;
    if (minF32(af, n, 999.0 as f32) != (-42.5 as f32)) return 5;
    if (maxF64(ad, n, -999.0) != 123.25) return 6;
  }
  return 0;
}

export function test_extra_elem_types_runtime(): i32 {
  unsafe {
    let n = 35;
    let a8 = alloc(n as usize) as i8*;
    let b8 = alloc(n as usize) as i8*;
    let o8 = alloc(n as usize) as i8*;
    for (let i = 0; i < n; i += 1) { a8[i] = (i - 10) as i8; b8[i] = (i * 3) as i8; o8[i] = 0 as i8; }
    addI8(a8, b8, o8, n);
    for (let i = 0; i < n; i += 1) {
      let exp = (((i - 10) + (i * 3)) as i8);
      if (o8[i] != exp) return 1;
    }

    let a16 = alloc((n as usize) * 2) as i16*;
    let b16 = alloc((n as usize) * 2) as i16*;
    let o16 = alloc((n as usize) * 2) as i16*;
    for (let i = 0; i < n; i += 1) { a16[i] = (i * 100 - 500) as i16; b16[i] = (i * 50) as i16; }
    addI16(a16, b16, o16, n);
    for (let i = 0; i < n; i += 1) {
      let exp = ((i * 100 - 500 + i * 50) as i16);
      if (o16[i] != exp) return 2;
    }

    let a64 = alloc((n as usize) * 8) as i64*;
    let b64 = alloc((n as usize) * 8) as i64*;
    let o64 = alloc((n as usize) * 8) as i64*;
    for (let i = 0; i < n; i += 1) {
      a64[i] = (i as i64) * (1000000000 as i64);
      b64[i] = (-500000000 as i64) + (i as i64);
    }
    addI64(a64, b64, o64, n);
    for (let i = 0; i < n; i += 1) {
      let exp = (i as i64) * (1000000000 as i64) + (-500000000 as i64) + (i as i64);
      if (o64[i] != exp) return 3;
    }

    let au = alloc((n as usize) * 4) as u32*;
    let bu = alloc((n as usize) * 4) as u32*;
    let ou = alloc((n as usize) * 4) as u32*;
    for (let i = 0; i < n; i += 1) { au[i] = (0xfffffff0 as u32) + (i as u32); bu[i] = 32 as u32; }
    addU32(au, bu, ou, n);
    for (let i = 0; i < n; i += 1) {
      let exp = ((0xfffffff0 as u32) + (i as u32)) + (32 as u32);
      if (ou[i] != exp) return 4;
    }
  }
  return 0;
}
