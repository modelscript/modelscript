// SPDX-License-Identifier: AGPL-3.0-or-later
// `struct` is a value type by default; `@reference struct` and `class` keep reference semantics.
import { alloc } from "@modelscript/std/mem/arena";

struct Meters {
  amount: i32;
}

@reference
struct Handle {
  id: i32;
}

function grow(m: Meters): i32 {
  m.amount += 1;
  return m.amount;
}

export function test_plain_struct_copies(): i32 {
  let a = Meters { amount: 3 };
  let b = a;
  b.amount = 10;
  if (a.amount != 3) return 1;
  if (grow(a) != 4) return 2;
  if (a.amount != 3) return 3;
  return 0;
}

export function test_reference_struct_aliases(): i32 {
  let a = Handle { id: 1 };
  let b = a;
  b.id = 2;
  if (a.id != 2) return 1;
  return 0;
}
