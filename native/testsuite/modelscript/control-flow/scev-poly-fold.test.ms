// SPDX-License-Identifier: AGPL-3.0-or-later
// Correctness tests for SCEV polynomial / affine induction-variable loop folding:
// step=1, step=3, signed & unsigned, negative/zero/small/large n, and 32-bit wrapping (n=70000).
import { alloc } from "@modelscript/std/mem/arena";

function polySum(n: i32): i32 {
  let acc = 0;
  for (let i = 0; i < n; i += 1) {
    acc = acc + (i * 3 + 7);
  }
  return acc;
}

function polySumStep3(n: i32): i32 {
  let acc = 0;
  for (let i = 0; i < n; i += 3) {
    acc = acc + (i * 2 + 5);
  }
  return acc;
}

function polySumU32(n: u32): u32 {
  let acc: u32 = 0 as u32;
  let i: u32 = 0 as u32;
  while (i < n) {
    acc = acc + (i * (3 as u32) + (7 as u32));
    i = i + (1 as u32);
  }
  return acc;
}

function refPolySum(n: i32): i32 {
  let acc = 0;
  let i = 0;
  while (i < n) {
    acc = acc + (i * 3 + 7);
    i += 1;
  }
  return acc;
}

function refPolySumStep3(n: i32): i32 {
  let acc = 0;
  let i = 0;
  while (i < n) {
    acc = acc + (i * 2 + 5);
    i += 3;
  }
  return acc;
}

export function test_scev_poly_fold_signed(): i32 {
  unsafe {
    let ns = alloc(8 * 4) as i32*;
    ns[0] = -5;
    ns[1] = 0;
    ns[2] = 1;
    ns[3] = 2;
    ns[4] = 3;
    ns[5] = 100;
    ns[6] = 10000;
    ns[7] = 70000; // Forces 32-bit wrap: sum_{i=0}^{69999} (3i+7) = 7,350,385,000 > 2^32
    for (let k = 0; k < 8; k += 1) {
      let n = ns[k];
      if (polySum(n) != refPolySum(n)) return k + 1;
      if (polySumStep3(n) != refPolySumStep3(n)) return k + 20;
    }
  }
  // Exact closed-form check for small values
  if (polySum(-5) != 0) return 41;
  if (polySum(0) != 0) return 42;
  if (polySum(1) != 7) return 43;
  if (polySum(2) != 17) return 44;
  if (polySum(3) != 30) return 45;
  if (polySum(100) != 15550) return 46;
  return 0;
}

export function test_scev_poly_fold_unsigned_wrap(): i32 {
  if (polySumU32(0 as u32) != (0 as u32)) return 1;
  if (polySumU32(1 as u32) != (7 as u32)) return 2;
  if (polySumU32(3 as u32) != (30 as u32)) return 3;
  if (polySumU32(100 as u32) != (15550 as u32)) return 4;
  let want10k = refPolySum(10000) as u32;
  if (polySumU32(10000 as u32) != want10k) return 5;
  let want70k = refPolySum(70000) as u32;
  if (polySumU32(70000 as u32) != want70k) return 6;
  return 0;
}
