// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S6A positive tests: strict casts, f32 literals, definite init, default bounds checks, and loop BCE.
import { alloc } from "@modelscript/std/mem/arena";

class Leaf {
  v: i32;
  constructor(v: i32) {
    this.v = v;
  }
}

class Holder {
  leaf: Leaf;
  opt: Leaf?;
  constructor(v: i32, flag: bool) {
    if (flag) {
      this.leaf = new Leaf(v);
    } else {
      this.leaf = new Leaf(v + 1);
    }
    this.opt = null;
  }
}

class BoxWithHelper {
  leaf: Leaf;
  constructor(v: i32) {
    this.init(v);
  }
  init(v: i32): void {
    this.leaf = new Leaf(v);
  }
}

struct HolderRec {
  leaf: Leaf;
  opt: Leaf?;
}

struct IntSlice {
  data: i32*;
  len: i32;

  sumFor(): i32 {
    let total = 0;
    for (let i = 0; i < this.len; i += 1) {
      unsafe {
        total += this.data[i];
      }
    }
    return total;
  }

  sumWhile(): i32 {
    let total = 0;
    let i = 0;
    while (i < this.len) {
      unsafe {
        total += this.data[i];
      }
      i += 1;
    }
    return total;
  }
}

function sumSlice(s: IntSlice): i32 {
  let total = 0;
  for (let i = 0; i < s.len; i += 1) {
    total += s[i];
  }
  return total;
}

function takeF32(x: f32): f32 {
  return x;
}

function mutate(h: Holder): void {
  h.opt = null;
}

export function test_f32_literal_and_explicit_cast(): i32 {
  let a: f32 = 1.5;
  let b: f32 = -2.5;
  let d: f64 = 3.25;
  let c: f32 = d as f32;
  if (a + b != -1.0) return 1;
  if (c != 3.25) return 2;
  if (takeF32(0.5) != 0.5) return 3;
  return 0;
}

export function test_explicit_usize_class_and_str_casts(): i32 {
  let l = new Leaf(42);
  let addr: usize = l;
  unsafe {
    let back = addr as Leaf;
    if (back.v != 42) return 1;
  }
  let s = "hello";
  let sp: usize = s as usize;
  let su: u8* = s as u8*;
  if (sp == 0 || (su as usize) != sp) return 2;
  return 0;
}

export function test_definite_init_and_narrow_renarrow(): i32 {
  let h = new Holder(10, true);
  let h2 = new Holder(10, false);
  let bh = new BoxWithHelper(7);
  let rec = HolderRec { leaf: new Leaf(5) };
  if (h.leaf.v != 10 || h2.leaf.v != 11 || bh.leaf.v != 7 || rec.leaf.v != 5) return 1;
  h.opt = new Leaf(9);
  if (h.opt != null) {
    mutate(h);
    // Must re-check h.opt after call; doing so compiles and behaves safely.
    if (h.opt != null) return 2;
  }
  return 0;
}

struct FixedBuf {
  data: i32[4];
}

export function test_fixed_array_slice_and_bce(): i32 {
  let fixed = FixedBuf {};
  fixed.data[0] = 10;
  fixed.data[1] = 20;
  fixed.data[2] = 30;
  fixed.data[3] = 40;
  let fsum = 0;
  for (let i = 0; i < 4; i += 1) {
    fsum += fixed.data[i];
  }
  if (fsum != 100) return 1;

  unsafe {
    let buf = alloc(16) as i32*;
    buf[0] = 1;
    buf[1] = 2;
    buf[2] = 3;
    buf[3] = 4;
    let s = IntSlice { data: buf, len: 4 };
    if (sumSlice(s) != 10) return 2;
    if (s.sumFor() != 10) return 3;
    if (s.sumWhile() != 10) return 4;
  }
  return 0;
}
