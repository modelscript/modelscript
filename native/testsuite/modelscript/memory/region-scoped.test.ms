// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --explain-alloc
// expect-stderr: -> Region [
// Wave 2B: Nested `@region` bump arenas in a 500-iteration loop.
// Verifies `regionActiveDepth() == 0`, `regionAllocatedBytes() == 0` after exit,
// and `arenaAllocatedBytes()` delta == 0.
import { arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import {
  regionActiveDepth,
  regionAlloc,
  regionAllocatedBytes,
  regionEnter,
  regionExit,
} from "@modelscript/std/mem/region";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";

class WorkItem {
  a: i32;
  b: i32;
  c: i32;
  d: i32;

  constructor(a: i32, b: i32) {
    this.a = a;
    this.b = b;
    this.c = a + b;
    this.d = a * b;
  }
}

function sumItem(w: WorkItem): i32 {
  return w.a + w.b + w.c + w.d;
}

@region
function innerStep(x: i32): i32 {
  let w = new WorkItem(x, 3);
  if (regionActiveDepth() != 2) return -1;
  if (regionAllocatedBytes() == 0) return -2;
  return sumItem(w);
}

@region
function outerStep(x: i32): i32 {
  let outer = new WorkItem(x, 2);
  if (regionActiveDepth() != 1) return -10;
  let bytesBefore = regionAllocatedBytes();
  if (bytesBefore == 0) return -11;
  let inner = innerStep(x + 1);
  // After inner @region exits, depth is back to 1 and live bytes rewound to outer's bytes.
  if (regionActiveDepth() != 1) return -12;
  if (regionAllocatedBytes() != bytesBefore) return -13;
  return sumItem(outer) + inner;
}

export function test_nested_region_loop(): i32 {
  arenaInit(16);
  // Prime region pool once before measuring arena delta.
  let warm = regionEnter();
  regionExit(warm);

  if (assertEqual(regionActiveDepth(), 0) != 0) return 1;
  if (assertEqual(regionAllocatedBytes() as i32, 0) != 0) return 2;

  let arenaBefore = arenaAllocatedBytes();
  let acc: i32 = 0;
  for (let i = 0; i < 500; i += 1) {
    let r = outerStep(i % 17);
    if (assertTrue(r >= 0) != 0) return 3;
    acc += r;
  }
  let arenaAfter = arenaAllocatedBytes();

  if (assertEqual(regionActiveDepth(), 0) != 0) return 4;
  if (assertEqual(regionAllocatedBytes() as i32, 0) != 0) return 5;
  if (assertTrue(arenaAfter == arenaBefore) != 0) return 6;
  if (assertTrue(acc > 0) != 0) return 7;
  return 0;
}
