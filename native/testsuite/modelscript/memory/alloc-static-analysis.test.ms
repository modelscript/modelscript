// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --explain-alloc
// expect-stderr: -> Stack [non-escaping local]
// expect-stderr: -> Scratch (zero-copy caller pool) [non-escaping local]
// expect-stderr: -> Arena [stored in global
// Tests whole-program static escape/alias analysis, zero-copy dual-scratch specialization,
// contextual `@alloc(...)` assertions, borrowed slices, global promotion, and O(1) arena growth in loops.
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { StringView } from "@modelscript/std/text/string-view";

class Pair {
  a: i32;
  b: i32;

  constructor(a: i32, b: i32) {
    this.a = a;
    this.b = b;
  }
}

let gSavedPair: Pair? = null;
let gSavedPathPtr: usize = 0;
let gSavedPathLen: isize = 0;

// Unannotated `joinPaths`: mixed escaping and non-escaping callers!
function joinPaths(dir: StringView, rel: StringView): StringView {
  let total = dir.len + 1 + rel.len;
  let out = alloc(total + 1) as u8*;
  if (dir.len > 0) copyBytes(out as usize, dir.data as usize, dir.len);
  out[dir.len] = 47u8; // '/'
  if (rel.len > 0) copyBytes((out as usize) + ((dir.len + 1) as usize), rel.data as usize, rel.len);
  out[total] = 0u8;
  return StringView.fromBytes(out, total);
}

// Borrowed slice: return aliases parameter `src` (no allocation).
@alloc(NoRetain)
function sliceTail(src: StringView, start: isize): StringView {
  return StringView.new((src.data as usize) + (start as usize), src.len - start);
}

// Non-retaining consumer of a path view.
@alloc(NoRetain)
function hashPath(p: StringView): i32 {
  let acc: i32 = 0;
  let i: isize = 0;
  while (i < p.len) {
    acc = acc + (p.data[i] as i32);
    i += 1;
  }
  return acc;
}

// Retaining setter: stores view bytes in global -> callers' arguments auto-promote to Arena.
function saveGlobalPath(p: StringView): void {
  gSavedPathPtr = p.data as usize;
  gSavedPathLen = p.len;
}

export function test_stack_local_and_guard(): i32 {
  arenaInit(4);
  let before = arenaAllocatedBytes();
  let sum = 0;
  for (let i = 0; i < 1000; i += 1) {
    @alloc(Stack) let p = new Pair(i, i + 1);
    let tmp = alloc(64) as i32*;
    tmp[0] = p.a;
    tmp[1] = p.b;
    sum += tmp[0] + tmp[1];
  }
  let after = arenaAllocatedBytes();
  if (after != before) return 1; // 0 arena bytes allocated across 1000 iterations!
  if (sum != 1000000) return 2;
  return 0;
}

export function test_zero_copy_dual_scratch_loop(): i32 {
  arenaInit(4);
  let dir = StringView.fromCString("/workspace/packages" as usize);
  let rel = StringView.fromCString("package.json" as usize);
  let before = arenaAllocatedBytes();
  let totalHash = 0;
  // 2000 iterations of unannotated `joinPaths` -> specialized to dual-scratch pool 1, 0 arena growth!
  for (let i = 0; i < 2000; i += 1) {
    let probe = joinPaths(dir, rel);
    let tail = sliceTail(probe, 10);
    totalHash += hashPath(tail);
  }
  let after = arenaAllocatedBytes();
  if (after != before) return 1;
  if (totalHash <= 0) return 2;
  return 0;
}

export function test_mixed_escape_promotes_to_arena(): i32 {
  arenaInit(4);
  // Global store must keep `saved` alive in Arena
  let saved = new Pair(42, 99);
  gSavedPair = saved;

  let dir = StringView.fromCString("/pkg" as usize);
  let rel = StringView.fromCString("index.ms" as usize);
  let kept = joinPaths(dir, rel);
  saveGlobalPath(kept);

  // Hammer scratch loop to confirm `kept` and `saved` were NOT in scratch/stack
  for (let i = 0; i < 500; i += 1) {
    let tmp = joinPaths(dir, rel);
    if (hashPath(tmp) <= 0) return 1;
  }

  let gp = gSavedPair;
  if (gp == null) return 2;
  if (gp.a != 42 || gp.b != 99) return 3;
  let gv = StringView.new(gSavedPathPtr, gSavedPathLen);
  if (!gv.equals(StringView.fromCString("/pkg/index.ms" as usize))) return 4;
  return 0;
}
