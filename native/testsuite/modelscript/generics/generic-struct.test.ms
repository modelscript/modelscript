// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

struct Box<T> { value: T; }

function pick<T>(x: T): T { return x; }

export function test_generic_struct(): i32 {
  unsafe {
    let b: Box<i32> = alloc(16) as Box<i32>;
    b.value = 41;
    if (b.value + 1 != 42) return 1;
    let d: Box<f64> = alloc(16) as Box<f64>;
    d.value = 2.5;
    if (d.value != 2.5) return 2;
  }
  return 0;
}

export function test_generic_two_instantiations(): i32 {
  if (pick<i32>(7) != 7) return 1;
  if (pick<f64>(1.5) != 1.5) return 2;
  return 0;
}
