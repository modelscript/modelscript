// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";

class Box {
  value: i32;
}

function apply(f: (i32) => i32, x: i32): i32 {
  return f(x);
}

function predCheck(p: (i32) => bool, x: i32): bool {
  return p(x);
}

export function test_short_circuit_closure_hoist(): i32 {
  arenaInit(16);
  let called = 0;
  let bumpPred = (x: i32) => {
    called += 1;
    return x > 0;
  };
  let flag = false;
  if (flag && predCheck(bumpPred, 5)) return 1;
  if (called != 0) return 2;

  let t = true;
  if (!(t || predCheck(bumpPred, 5))) return 3;
  if (called != 0) return 4;

  // Taken RHS still evaluates normally
  if (!(t && predCheck(bumpPred, 5))) return 5;
  if (called != 1) return 6;
  if (flag || predCheck(bumpPred, -1)) return 7;
  if (called != 2) return 8;

  return 0;
}

export function test_ternary_closure_branch_lazy(): i32 {
  arenaInit(16);
  let aCalls = 0;
  let bCalls = 0;
  let fA = (x: i32) => {
    aCalls += 1;
    return x + 10;
  };
  let fB = (x: i32) => {
    bCalls += 1;
    return x + 20;
  };

  let pickA = true;
  let r1 = apply(fA, 3) if pickA else apply(fB, 3);
  if (r1 != 13 || aCalls != 1 || bCalls != 0) return 1;

  let r2 = apply(fA, 4) if !pickA else apply(fB, 4);
  if (r2 != 24 || aCalls != 1 || bCalls != 1) return 2;

  return 0;
}

export function test_short_circuit_nullable_narrowing(): i32 {
  arenaInit(16);
  let calls = 0;
  let bNull: Box? = null;
  let checkBox = (v: i32) => {
    calls += 1;
    return v > 5;
  };
  if (bNull != null && bNull.value > 5 && predCheck((d: i32) => {
    calls += 1;
    return d > 0;
  }, 1)) {
    return 1;
  }
  if (calls != 0) return 2;

  let bSome: Box? = Box { value: 9 };
  let sum = 0;
  if (bSome != null && bSome.value > 5 && predCheck((d: i32) => {
    calls += 1;
    return d > 0;
  }, 1)) {
    sum = bSome.value;
  }
  if (sum != 9 || calls != 1) return 3;

  // Also test captured variable in untaken closure branch
  if (bNull != null && predCheck((d: i32) => {
    calls += 1;
    return d + 5 > 0;
  }, 1)) {
    return 4;
  }
  if (calls != 1) return 5;

  return 0;
}

export function test_closure_frame_stack_loop(): i32 {
  arenaInit(16);
  let total: i64 = 0;
  let f = (x: i32) => x * 2 + 1;
  // Trigger allocation of closure frame inside 10,000 loop iterations;
  // `_cfr_*` uses `__stackAlloc` so arena heap must not grow inside the loop.
  let before = arenaAllocatedBytes();
  for (let i = 0; i < 10000; i += 1) {
    total += apply(f, i % 97) as i64;
  }
  let after = arenaAllocatedBytes();
  if (after != before) return 1;
  if (total == 0) return 2;
  return 0;
}
