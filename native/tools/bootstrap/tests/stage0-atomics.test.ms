// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --shared-memory
// Verifies atomicExchange, threadYield, atomicWait32, and atomicNotify work under both stage0 and msc.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

export function test_stage0_atomics(): i32 {
  arenaInit(16);
  let p: i32* = alloc(16) as i32*;
  p[0] = 10;

  // atomicExchange<T>(ptr, val, order) returns old value and writes new value
  let old1 = atomicExchange<i32>(p, 42, 0);
  if (old1 != 10) return 1;
  if (atomicLoad<i32>(p, 0) != 42) return 2;

  let old2 = atomicExchange<i32>(p, 0, 0);
  if (old2 != 42) return 3;
  if (atomicLoad<i32>(p, 0) != 0) return 4;

  // threadYield() is a void no-op in single-threaded execution
  threadYield();

  // atomicWait32(ptr, expected, timeout):
  // - stage0 stub always returns 0
  // - msc real memory.atomic.wait32 returns 1 (not-equal) when *p != expected, 2 (timed-out) when timeout == 0
  atomicStore<i32>(p, 7, 0);
  let wMismatch = atomicWait32(p, 99, -1 as i64);
  if (wMismatch != 0 && wMismatch != 1) return 5;

  let wTimeout = atomicWait32(p, 7, 0 as i64);
  if (wTimeout != 0 && wTimeout != 2) return 6;

  // atomicNotify(ptr, count): no waiters are sleeping -> returns 0 in both stage0 and msc
  let woken = atomicNotify(p, 1);
  if (woken != 0) return 7;

  // Verify remapped atomicOr (-47) and atomicSub (-49) still work cleanly
  atomicStore<i32>(p, 5, 0);
  let prevOr = atomicOr<i32>(p, 2, 0);
  if (prevOr != 5 || atomicLoad<i32>(p, 0) != 7) return 8;

  let prevSub = atomicSub<i32>(p, 3, 0);
  if (prevSub != 7 || atomicLoad<i32>(p, 0) != 4) return 9;

  return 0;
}
