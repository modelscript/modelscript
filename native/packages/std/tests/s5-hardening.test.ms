// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave S5-StdHost regression tests: IEEE-754 math range, parseF64 subnormals & 0e400,
// String slicing/negative-len guards, Weak<T> copy safety, Heap coalescing/double-free,
// RC+container single-destructor, and introsort robustness.
import { alloc, allocAligned, arenaInit } from "@modelscript/std/mem/arena";
import { HeapAllocator } from "@modelscript/std/mem/heap";
import {
  Weak,
  rcAllocDtor,
  rcHasDtor,
  rcRelease,
  rcStrongCount,
  rcWeakCount,
} from "@modelscript/std/mem/rc";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { sortBy, sortSlice } from "@modelscript/std/coll/sort";
import { exp, isNaN, sqrt } from "@modelscript/std/core/math";
import { String } from "@modelscript/std/text/string";
import { parseF64 } from "@modelscript/std/text/parse";
import { assertEqual, assertFalse, assertNearF64, assertTrue } from "@modelscript/std/test/assert";

export function test_math_sqrt_and_exp_subnormal(): i32 {
  let sBig = sqrt(1e308);
  let relBig = (sBig - 1e154) / 1e154;
  if (relBig < 0.0) relBig = -relBig;
  if (assertTrue(relBig < 1e-14) != 0) return 1;

  let sSmall = sqrt(1e-300);
  let relSmall = (sSmall - 1e-150) / 1e-150;
  if (relSmall < 0.0) relSmall = -relSmall;
  if (assertTrue(relSmall < 1e-14) != 0) return 2;

  // Compute a subnormal input at runtime (1e-300 / 1e20 = 1e-320, ~11 bits of significand precision)
  let sSub = sqrt(1e-300 / 1e20);
  let relSub = (sSub - 1e-160) / 1e-160;
  if (relSub < 0.0) relSub = -relSub;
  if (assertTrue(sSub > 0.0 && !isNaN(sSub) && relSub < 1e-3) != 0) return 3;

  // Subnormal exp(-720.0) ~= 2.032230802418e-313 must not flush to 0.0
  let eSub = exp(-720.0);
  if (assertTrue(eSub > 0.0) != 0) return 4;
  let scaledExp = eSub * 1e300;
  let relExp = (scaledExp - 2.032230802418e-13) / 2.032230802418e-13;
  if (relExp < 0.0) relExp = -relExp;
  if (assertTrue(relExp < 1e-6) != 0) return 5;
  return 0;
}

export function test_parse_f64_zero_exp_and_subnormal(): i32 {
  let z = parseF64("0e400") catch (e) { return 1; };
  if (assertFalse(isNaN(z)) != 0) return 2;
  if (assertNearF64(z, 0.0, 0.0) != 0) return 3;

  let nz = parseF64("-0e400") catch (e) { return 4; };
  if (assertFalse(isNaN(nz)) != 0) return 5;
  if (assertNearF64(nz, 0.0, 0.0) != 0) return 6;

  let sub = parseF64("1e-320") catch (e) { return 7; };
  if (assertTrue(sub > 0.0) != 0) return 8;
  let scaled = sub * 1e300;
  let rel = (scaled - 1e-20) / 1e-20;
  if (rel < 0.0) rel = -rel;
  if (assertTrue(rel < 1e-3) != 0) return 9;
  return 0;
}

export function test_string_view_slice_and_guards(): i32 {
  arenaInit(4);
  let s: String = "hello";
  let outOfRange = s.slice(100, 200);
  if (assertEqual(outOfRange.len, 0 as isize) != 0) return 1;
  if (assertTrue((outOfRange.data as usize) == (s.data as usize) + 5usize) != 0) return 2;

  let reversed = s.slice(4, 2);
  if (assertEqual(reversed.len, 0 as isize) != 0) return 3;

  let neg = String.new(s.data as usize, -5);
  if (assertTrue(neg.equals("")) != 0) return 4;
  if (assertEqual(neg.compare(""), 0) != 0) return 5;
  if (assertTrue(neg.startsWith("")) != 0) return 6;
  if (assertTrue(neg.endsWith("")) != 0) return 7;
  if (assertEqual(neg.find("a"), -1 as isize) != 0) return 8;
  if (assertEqual(neg.add(neg).len, 0 as isize) != 0) return 9;
  return 0;
}

let gWeakNodeDtorCount: i32 = 0;

class WeakCopyNode {
  val: i32;
  parent: Weak<WeakCopyNode>?;

  constructor(v: i32) {
    this.val = v;
    this.parent = null;
  }

  @closes
  close(): void {
    gWeakNodeDtorCount += 1;
  }
}

let gWeakEscape: WeakCopyNode? = null;

function makeRcNode(v: i32): void {
  let n = new WeakCopyNode(v);
  gWeakEscape = n;
}

export function test_weak_copy_safety(): i32 {
  arenaInit(4);
  gWeakNodeDtorCount = 0;
  gWeakEscape = null;

  makeRcNode(42);
  let strong = gWeakEscape;
  if (strong == null) return 1;
  let strongPtr = strong as usize;
  if (assertEqual(rcStrongCount(strongPtr), 1) != 0) return 2;

  let w1 = Weak<WeakCopyNode>.downgrade(strong);
  if (assertEqual(rcWeakCount(strongPtr), 1) != 0) return 3;

  // Copying Weak<T> (now a class reference type) must NOT double-release weakCount.
  {
    let w2 = w1;
    if (assertTrue(w2.isAlive()) != 0) return 4;
    let up = w2.upgrade();
    if (up == null) return 5;
    if (assertEqual(up.val, 42) != 0) return 6;
  }
  // w1 must still be alive and weakCount must still be 1!
  if (assertEqual(rcWeakCount(strongPtr), 1) != 0) return 7;
  if (assertTrue(w1.isAlive()) != 0) return 8;

  gWeakEscape = null;
  rcRelease(strongPtr);
  if (assertEqual(gWeakNodeDtorCount, 1) != 0) return 9;
  if (assertFalse(w1.isAlive()) != 0) return 10;
  return 0;
}

export function test_heap_double_free_and_backward_coalesce(): i32 {
  arenaInit(4);
  let heap = new HeapAllocator();
  let a = heap.allocate(64);
  let b = heap.allocate(64);
  let c = heap.allocate(64);
  if (a == 0 || b == 0 || c == 0) return 1;

  // Free a, then b (triggers backward coalescing of b into a), then double-free b (must be safe no-op)
  heap.free(a);
  heap.free(b);
  heap.free(b);

  // Coalesced [a + b] should now satisfy a 128-byte allocation starting at `a`!
  let merged = heap.allocate(128);
  if (assertTrue(merged == a) != 0) return 2;

  heap.free(merged);
  heap.free(c);
  return 0;
}

let gRcDtorHits: i32 = 0;

export function test_rc_container_no_double_dtor(): i32 {
  arenaInit(4);
  gRcDtorHits = 0;
  let dtor: (usize) => void = (p: usize) => {
    gRcDtorHits += 1;
  };
  let p = rcAllocDtor(8, dtor as usize);
  if (assertTrue(rcHasDtor(p)) != 0) return 1;
  {
    let v = new Vector<usize>(4);
    v.ownRcElems();
    v.setElemDestructor(dtor);
    v.push(p);
    rcRelease(p); // container is now sole owner (strongCount == 1)
  }
  // Destructor must run exactly ONCE (via rcRelease), not twice!
  if (assertEqual(gRcDtorHits, 1) != 0) return 2;

  gRcDtorHits = 0;
  let p2 = rcAllocDtor(8, dtor as usize);
  {
    let m = new HashMap<i32, usize>(4);
    m.ownRcValues();
    m.setValueDestructor(dtor);
    m.put(1, p2);
    rcRelease(p2);
  }
  if (assertEqual(gRcDtorHits, 1) != 0) return 3;
  return 0;
}

export function test_introsort_and_bad_comparator(): i32 {
  arenaInit(4);
  let n: isize = 200;
  unsafe {
    let buf = alloc((n as usize) * 4usize) as i32*;
    for (let i: isize = 0; i < n; i += 1) {
      buf[i] = (n - i) as i32;
    }
    sortSlice<i32>(buf, n);
    for (let i: isize = 1; i < n; i += 1) {
      if (buf[i - 1] > buf[i]) return 1;
  }
  }

  // Adversarial inconsistent comparator (always returns -1): must NOT go out of bounds or overflow stack!
  unsafe {
    let small = alloc(40 * 4) as i32*;
    for (let i: isize = 0; i < 40; i += 1) small[i] = i as i32;
    sortBy<i32>(small, 40, (a: i32, b: i32): i32 => -1);
  }

  // Non-power-of-two alignment in allocAligned must round up safely
  let al = allocAligned(16, 24);
  if (assertEqual(al & 31usize, 0usize) != 0) return 2;
  return 0;
}
