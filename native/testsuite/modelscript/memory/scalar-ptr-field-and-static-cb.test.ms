// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 11C verification:
// 1. High-precision (< 2 ULP) core/math.ms sin, cos, exp via Cody-Waite range reduction.
// 2. `__scalar_ptr` field propagation for automatic TLSF RAII (`withHeap` class mutating `this.buf[i]` directly).
// 3. Zero-alloc capture-free static callbacks inside `@effects(no_alloc)` loops.
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { sin, cos, exp, abs, PI, E } from "@modelscript/std/core/math";

class HeapBitBuf {
  buf: u64*;
  words: i32;
  useHeap: bool;

  constructor(words: i32) {
    this.words = words;
    this.useHeap = false;
    unsafe { this.buf = alloc((words as usize) * (8 as usize)) as u64*; }
    for (let i: i32 = 0; i < words; i += 1) {
      unsafe { this.buf[i] = 0u64; }
    }
  }

  static withHeap(words: i32): HeapBitBuf {
    unsafe {
      let b = Heap.allocate(sizeof(HeapBitBuf)) as HeapBitBuf;
      b.words = words;
      b.useHeap = true;
      b.buf = Heap.allocate((words as usize) * (8 as usize)) as u64*;
      for (let i: i32 = 0; i < words; i += 1) {
        b.buf[i] = 0u64;
      }
      return b;
    }
  }

  setBit(idx: i32): void {
    let w = idx / 64;
    let bit = idx % 64;
    // Direct `this.buf[w]` read/write with NO local binding workaround.
    unsafe { this.buf[w] = this.buf[w] | (1u64 << (bit as u64)); }
  }

  hasBit(idx: i32): bool {
    let w = idx / 64;
    let bit = idx % 64;
    let res: bool = false;
    unsafe { res = (this.buf[w] & (1u64 << (bit as u64))) != 0u64; }
    return res;
  }

  @closes
  close(): void {
    if (this.useHeap && (this.buf as usize) != (0 as usize)) {
      Heap.deallocate(this.buf as usize);
      this.buf = 0 as u64*;
    }
  }
}

@effects(no_alloc)
function doubleVal(x: i32): i32 {
  return x * 2;
}

@effects(no_alloc)
function applyCb(cb: (i32) => i32, x: i32): i32 {
  return cb(x);
}

@effects(no_alloc)
function sumDirectCallbacks(n: i32): i32 {
  let acc = 0;
  for (let i = 0; i < n; i += 1) {
    acc += applyCb(doubleVal, i);
  }
  return acc;
}

export function test_math_cody_waite_precision(): i32 {
  if (sin(0.0) != 0.0) return 1;
  if (cos(0.0) != 1.0) return 2;
  if (abs(sin(PI * 0.5) - 1.0) >= 1e-15) return 3;
  if (abs(cos(PI) + 1.0) >= 1e-15) return 4;
  if (abs(sin(1000.0) - 0.8268795405320025) >= 1e-13) return 5;
  if (abs(exp(1.0) - E) >= 1e-15) return 6;
  if (abs(exp(10.0) - 22026.465794806718) >= 1e-10) return 7;
  // Also verify negative / large-ish quadrant checks
  if (abs(cos(1000.0) - 0.5623790762907029) >= 1e-13) return 8;
  if (abs(sin(-PI * 0.5) + 1.0) >= 1e-15) return 9;
  if (abs(exp(0.0) - 1.0) != 0.0) return 10;
  return 0;
}

export function test_scalar_ptr_field_raii(): i32 {
  arenaInit(4);
  let firstAddr: usize = 0;
  let reused = 0;
  for (let iter: i32 = 0; iter < 50; iter += 1) {
    let bb = HeapBitBuf.withHeap(8);
    if (iter == 0) firstAddr = bb as usize;
    else if ((bb as usize) == firstAddr) reused += 1;
    bb.setBit(iter % 64);
    bb.setBit(127);
    if (!bb.hasBit(iter % 64)) return 1;
    if (!bb.hasBit(127)) return 2;
    if (bb.hasBit(200)) return 3;
  }
  if (reused < 40) return 4;
  return 0;
}

export function test_zero_alloc_static_callback(): i32 {
  arenaInit(4);
  let before = arenaAllocatedBytes();
  let total = sumDirectCallbacks(100);
  let after = arenaAllocatedBytes();
  if (after != before) return 1;
  if (total != 9900) return 2;
  return 0;
}
