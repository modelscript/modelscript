// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2D tests: compile-time global `const` evaluation, inter-statement copy propagation,
// expanded LICM (`.len` & immutable struct field loads), and loop bounds-check elimination.

const C_BASE: i32 = 3 + 4;
const C_NEG: i32 = -C_BASE;
const C_ARITH: i32 = (C_BASE * 6 - 2) / 4 + (17 % 5);
const C_SHL: i32 = C_BASE << 2;
const C_SHR: i32 = C_SHL >> 1;
const C_BIT_AND: i32 = C_SHL & 0x1c;
const C_BIT_OR: i32 = C_BASE | 0x10;
const C_BIT_XOR: i32 = C_BIT_OR ^ 0x05;
const C_BIT_NOT: i32 = ~0;
const C_BOOL_CMP: bool = (C_SHL == 28) && (C_SHR == 14) && (C_BASE < C_SHL) && (C_NEG < 0);
const C_BOOL_LOGIC: bool = C_BOOL_CMP || false;
const C_BOOL_NOT: bool = !false && !(C_BASE > 100);
const C_TERN: i32 = 42 if C_BOOL_CMP else 99;
const C_TERN_FALSE: i32 = 1 if (C_BASE > 100) else (C_SHL + 2);
const C_F_A: f64 = 1.5 + 2.5;
const C_F_B: f64 = C_F_A * 3.0;
const C_F_C: f64 = C_F_B / 2.0 - 1.0;
const C_F_CMP: bool = C_F_C == 5.0;
const C_LUT = [C_BASE + 1, C_SHL, C_BIT_XOR, C_TERN];
const C_FWD: i32 = C_FWD_BASE * 2;
const C_FWD_BASE: i32 = 11;

struct Pair {
  x: i32;
  y: i32;
}

struct IntSlice {
  data: i32*;
  len: i32;
}

struct StrideMat {
  data: i32*;
  len: i32;
  cols: i32;
  stride: i32;

  @no_inline
  dotRow(row: i32): i32 {
    let acc: i32 = 0;
    let base = row * this.stride;
    for (let i = 0; i < this.cols; i += 1) {
      unsafe { acc += this.data[base + i]; }
    }
    return acc;
  }
}

struct LoopCfg {
  limit: i32;
  weight: i32;
}

@no_inline
function copyChainUntyped(a: i32): i32 {
  let b = a;
  let c = b;
  let d = c;
  return d + 1;
}

@no_inline
function copyChainTyped(a: i32): i32 {
  let b: i32 = a;
  let c: i32 = b;
  let d: i32 = c;
  return d * 2;
}

@no_inline
function copyChainFloat(a: f64): f64 {
  let b: f64 = a;
  let c: f64 = b;
  return c + 0.5;
}

@no_inline
function copyChainBool(a: bool): bool {
  let b: bool = a;
  let c: bool = b;
  return !c;
}

@no_inline
function copyShadowSafe(a: i32): i32 {
  let b = a;
  let inner: i32 = 0;
  {
    let a: i32 = 999;
    inner = a + b;
  }
  return inner;
}

@no_inline
function copyMutatedSafe(start: i32): i32 {
  let x = start;
  let y = x;
  x = 999;
  return y + x;
}

@no_inline
function copyCapturedSafe(a: i32): i32 {
  let b = a;
  let fn = (k: i32) => b + k;
  return fn(5);
}

@no_inline
function sumSliceFor(s: IntSlice, mat: StrideMat): i32 {
  let sum: i32 = 0;
  for (let i = 0; i < s.len; i += 1) {
    sum += s[i] * mat.stride;
  }
  return sum;
}

@no_inline
function sumSliceWhile(s: IntSlice, cfg: LoopCfg): i32 {
  let sum: i32 = 0;
  let i = 0;
  while (i < s.len) {
    sum += s[i] * cfg.weight;
    i += 1;
  }
  return sum;
}

@no_inline
function sumSliceWithExplicitHoist(s: IntSlice, mat: StrideMat): i32 {
  let sum: i32 = 0;
  for (let i = 0; i < s.len; i += 1) {
    let st = mat.stride;
    let c = mat.cols;
    sum += s[i] + st + c;
  }
  return sum;
}

@no_inline
function nullableLoopSafe(n: i32, cfg: LoopCfg?): i32 {
  let acc: i32 = 0;
  for (let i = 0; i < n; i += 1) {
    if (cfg != null) {
      acc += cfg.limit;
    }
  }
  return acc;
}

export function test_const_global_chains(): i32 {
  if (C_BASE != 7) return 1;
  if (C_NEG != -7) return 2;
  // (7 * 6 - 2) / 4 + (17 % 5) = 40 / 4 + 2 = 12
  if (C_ARITH != 12) return 4;
  if (C_SHL != 28) return 5;
  if (C_SHR != 14) return 6;
  if (C_BIT_AND != 28) return 7;
  if (C_BIT_OR != 23) return 8;
  // 23 ^ 5 = 18
  if (C_BIT_XOR != 18) return 9;
  if (C_BIT_NOT != -1) return 10;
  if (!C_BOOL_CMP) return 11;
  if (!C_BOOL_LOGIC) return 12;
  if (!C_BOOL_NOT) return 13;
  if (C_TERN != 42) return 14;
  if (C_TERN_FALSE != 30) return 15;
  if (C_F_A != 4.0) return 16;
  if (C_F_B != 12.0) return 17;
  if (C_F_C != 5.0) return 18;
  if (!C_F_CMP) return 19;
  if (C_FWD != 22) return 20;
  // Local shadowing of global const must preserve local value.
  let C_BASE: i32 = 555;
  if (C_BASE != 555) return 21;
  return 0;
}

export function test_const_global_lut(): i32 {
  if (C_LUT[0] != 8) return 1;
  if (C_LUT[1] != 28) return 2;
  if (C_LUT[2] != 18) return 3;
  if (C_LUT[3] != 42) return 4;
  return 0;
}

export function test_copy_propagation(): i32 {
  if (copyChainUntyped(41) != 42) return 1;
  if (copyChainTyped(21) != 42) return 2;
  if (copyChainFloat(1.5) != 2.0) return 3;
  if (!copyChainBool(false)) return 4;
  if (copyChainBool(true)) return 5;
  if (copyShadowSafe(10) != 1009) return 6;
  if (copyMutatedSafe(10) != 1009) return 7;
  if (copyCapturedSafe(37) != 42) return 8;

  // Value struct copy semantics must be preserved.
  let p1 = Pair { x: 2, y: 5 };
  let p2 = p1;
  p2.x = 77;
  if (p1.x != 2 || p1.y != 5) return 9;
  if (p2.x != 77 || p2.y != 5) return 10;
  return 0;
}

export function test_licm_and_bce_loops(): i32 {
  let raw = [1, 2, 3, 4, 5, 6];
  unsafe {
    let s = IntSlice { data: raw as i32*, len: 6 };
    let mat = StrideMat { data: raw as i32*, len: 6, cols: 3, stride: 3 };
    let cfg = LoopCfg { limit: 5, weight: 2 };

    // (1+2+3+4+5+6) * 3 = 63
    if (sumSliceFor(s, mat) != 63) return 1;
    // (1+2+3+4+5+6) * 2 = 42
    if (sumSliceWhile(s, cfg) != 42) return 2;
    // (1+2+3+4+5+6) + 6 * (3 + 3) = 21 + 36 = 57
    if (sumSliceWithExplicitHoist(s, mat) != 57) return 3;
    // row 1: raw[3] + raw[4] + raw[5] = 4 + 5 + 6 = 15
    if (mat.dotRow(1) != 15) return 4;
    // Nullable base with 0 iterations must not trap.
    if (nullableLoopSafe(0, null) != 0) return 5;
    if (nullableLoopSafe(3, cfg) != 15) return 6;
  }
  return 0;
}
