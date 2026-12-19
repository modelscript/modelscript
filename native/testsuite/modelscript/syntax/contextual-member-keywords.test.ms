// SPDX-License-Identifier: AGPL-3.0-or-later
// Verifies `jump` and `process` are accepted as contextual member names in
// `method_decl` and `postfix_expr` without breaking `jump` statements.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Rng, BiquadFilter } from "@modelscript/std/math";

class Counter {
  val: i32;

  constructor(v: i32) {
    this.val = v;
  }

  jump(): void {
    this.val += 10;
  }

  process(x: i32): i32 {
    this.val += x;
    return this.val;
  }
}

function jumpStatementStillWorks(n: i32): i32 {
  jump entry(0, 0);
  entry(i: i32, acc: i32):
  if (i >= n) return acc;
  jump entry(i + 1, acc + i);
}

export function test_contextual_member_jump_and_process(): i32 {
  arenaInit(16);
  let c = new Counter(5);
  c.jump();
  if (c.val != 15) return 1;
  if (c.process(7) != 22) return 2;
  if (jumpStatementStillWorks(5) != 10) return 3;
  return 0;
}

export function test_stdlib_rng_jump_and_biquad_process(): i32 {
  arenaInit(16);
  let r1 = Rng.fromSeed(42u64);
  let r2 = Rng.fromSeed(42u64);
  r1.jump();
  r2.jumpStream();
  if (r1.nextU64() != r2.nextU64()) return 1;

  let f1 = BiquadFilter.lowPass(48000.0, 1000.0, 0.707);
  let f2 = BiquadFilter.lowPass(48000.0, 1000.0, 0.707);
  if (f1.process(1.0) != f2.processSample(1.0)) return 2;
  if (f1.process(0.5) != f2.processSample(0.5)) return 3;
  return 0;
}
