// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2D: Push-based query & comprehension fusion with zero intermediate buffer allocations.
import { arenaAllocatedBytes } from "@modelscript/std/mem/arena";

export function test_query_fusion_2stage(): i32 {
  // Stage 1: x in 0..10 where x % 2 == 0 select x + 1  -> [1, 3, 5, 7, 9]
  // Stage 2: y in stage1 where y > 4 select y * 2       -> [10, 14, 18]
  let m0 = arenaAllocatedBytes();
  let res = [y * 2 for y in [x + 1 for x in 0..10 if x % 2 == 0] if y > 4];
  let m1 = arenaAllocatedBytes();
  let delta = (m1 - m0) as i32;

  // Exactly 1 output buffer of 10 * 4 = 40 B (never 2 * 40 B = 80 B).
  if (delta >= 80) return 1;
  unsafe {
    if (res[0] != 10) return 2;
    if (res[1] != 14) return 3;
    if (res[2] != 18) return 4;
  }
  return 0;
}

export function test_query_fusion_3stage(): i32 {
  // Stage 1: x in 0..12 where x % 2 == 0 select x + 1 -> [1, 3, 5, 7, 9, 11]
  // Stage 2: y in stage1 where y > 4 select y * 2     -> [10, 14, 18, 22]
  // Stage 3: z in stage2 where z < 20 select z + 10   -> [20, 24, 28]
  let m0 = arenaAllocatedBytes();
  let res = [z + 10 for z in [y * 2 for y in [x + 1 for x in 0..12 if x % 2 == 0] if y > 4] if z < 20];
  let m1 = arenaAllocatedBytes();
  let delta = (m1 - m0) as i32;

  // Exactly 1 output buffer of 12 * 4 = 48 B (never 2 * 48 B = 96 B or 3 * 48 B = 144 B).
  if (delta >= 96) return 1;
  unsafe {
    if (res[0] != 20) return 2;
    if (res[1] != 24) return 3;
    if (res[2] != 28) return 4;
  }
  return 0;
}

export function test_query_fusion_filter_index_chain(): i32 {
  // Chained filter-index queries compile to nested NodeKind.Query nodes.
  // Inner: [x for x in 0..10] -> [0..9]
  // Mid:   [it > 2]           -> [3, 4, 5, 6, 7, 8, 9]
  // Outer: [it < 8]           -> [3, 4, 5, 6, 7]
  let m0 = arenaAllocatedBytes();
  let res = ([x for x in 0..10])[it > 2][it < 8];
  let m1 = arenaAllocatedBytes();
  let delta = (m1 - m0) as i32;

  // Exactly 1 output buffer (10 * 4 = 40 B; unfused would allocate 40 + 256 + 256 = 552 B).
  if (delta >= 80) return 1;
  unsafe {
    if (res[0] != 3) return 2;
    if (res[1] != 4) return 3;
    if (res[2] != 5) return 4;
    if (res[3] != 6) return 5;
    if (res[4] != 7) return 6;
  }
  return 0;
}

export function test_query_fusion_local_array(): i32 {
  let xs = [1, 4, 9, 2, 7, 6, 3, 8];
  let m0 = arenaAllocatedBytes();
  let res = xs[it > 2][it < 8];
  let m1 = arenaAllocatedBytes();
  let delta = (m1 - m0) as i32;

  // Exactly 1 output buffer of 8 * 4 = 32 B (unfused would allocate 256 + 256 = 512 B).
  if (delta >= 64) return 1;
  unsafe {
    if (res[0] != 4) return 2;
    if (res[0] != 4) return 100 + res[0];
    if (res[1] != 7) return 3;
    if (res[2] != 6) return 4;
    if (res[3] != 3) return 5;
  }
  return 0;
}
