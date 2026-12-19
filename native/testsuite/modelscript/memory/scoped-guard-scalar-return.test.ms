// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 2B: Verifies `@scoped` guards (`LockGuard<i32>`, `LockGuard<f64>`) do not trigger false
// `cannot escape @scoped` errors when returning or chaining primitive scalar values from `g.get()`.
import { arenaInit } from "@modelscript/std/mem/arena";
import { LockGuard, Locked } from "@modelscript/std/sync/mutex";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

function readLockedI32(cell: Locked<i32>): i32 {
  let g = new LockGuard<i32>(cell);
  return g.get();
}

function addAndReadI32(cell: Locked<i32>, delta: i32): i32 {
  let g = new LockGuard<i32>(cell);
  g.set(g.get() + delta);
  return g.get();
}

function readLockedF64(cell: Locked<f64>): f64 {
  let fg = new LockGuard<f64>(cell);
  return fg.get();
}

function bumpF64(cell: Locked<f64>, delta: f64): f64 {
  let fg = new LockGuard<f64>(cell);
  fg.set(fg.get() + delta);
  return fg.get();
}

export function test_scoped_guard_scalar_return(): i32 {
  arenaInit(16);

  let icell = new Locked<i32>(40);
  if (assertEqual(readLockedI32(icell), 40) != 0) return 1;
  if (assertFalse(icell.isLocked()) != 0) return 2;

  if (assertEqual(addAndReadI32(icell, 2), 42) != 0) return 3;
  if (assertFalse(icell.isLocked()) != 0) return 4;

  let fcell = new Locked<f64>(1.5);
  if (assertTrue(readLockedF64(fcell) == 1.5) != 0) return 5;
  if (assertFalse(fcell.isLocked()) != 0) return 6;

  let updated = bumpF64(fcell, 2.25);
  if (assertTrue(updated == 3.75) != 0) return 7;
  if (assertTrue(fcell.get() == 3.75) != 0) return 8;
  if (assertFalse(fcell.isLocked()) != 0) return 9;

  return 0;
}
