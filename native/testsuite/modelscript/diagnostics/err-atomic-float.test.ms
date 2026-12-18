// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Type mismatch
// Verifies `Atomic<f64>` / `Atomic<f32>` are rejected with a type error instead of emitting invalid WASM.
import { Atomic } from "@modelscript/std/sync/atomic";

export function main(): i32 {
  let a: Atomic<f64> = new Atomic<f64>(1.5);
  return a.load() as i32;
}
