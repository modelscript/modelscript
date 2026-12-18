// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";

function applyI32(f: () => i32): i32 {
  return f();
}

// 1. Mutated captured local with compound assignment `x *= 3` (must not double-box `x.val.val`)
export function test_mut_captured_local_compound_assign(): i32 {
  arenaInit(4);
  let x = 7;
  let readX = () => x;
  x *= 3;
  if (x != 21) return 1;
  if (readX() != 21) return 2;
  if (applyI32(readX) != 21) return 3;
  return 0;
}

// 2. Mutated captured parameter when the first statement in the function is `while`
function mutParamWithLeadingWhile(n: i32): i32 {
  while (n < 10) {
    n += 3;
  }
  let getN = () => n;
  n += 1;
  return getN() + applyI32(getN);
}

export function test_mut_captured_param_leading_while(): i32 {
  arenaInit(4);
  // 4 -> 7 -> 10, then n += 1 => 11; 11 + 11 = 22
  if (mutParamWithLeadingWhile(4) != 22) return 1;
  return 0;
}

// 3. `let it = 1; arr[it + 1]` must NOT be hijacked into a LINQ filter query
export function test_index_with_local_it_not_hijacked(): i32 {
  arenaInit(4);
  let arr = [10, 20, 30, 40];
  let it = 1;
  let v = arr[it + 1];
  if (v != 30) return 1;
  if (arr[it] != 20) return 2;
  return 0;
}

// 4. Destructuring `let (a, b) = fnReturningTupleWithHoist()` where RHS requires hoisting
function makeTupleFromFn(f: (i32) => i32, base: i32): (i32, i32) {
  return (f(base), f(base + 1));
}

export function test_destructure_tuple_with_hoist(): i32 {
  arenaInit(4);
  let scale = 5;
  let (a, b) = makeTupleFromFn((v: i32) => v * scale, 4);
  if (a != 20) return 1;
  if (b != 25) return 2;
  return 0;
}

// 5. `for (let x in fixedArr)` on fixed-size `i32[4]`
struct FixedArrBox {
  arr: i32[4];
}

export function test_for_in_fixed_array(): i32 {
  let box = FixedArrBox {};
  box.arr[0] = 3;
  box.arr[1] = 5;
  box.arr[2] = 7;
  box.arr[3] = 11;
  let sum = 0;
  for (let x in box.arr) {
    sum += x;
  }
  if (sum != 26) return 1;
  return 0;
}

// 6. `async` function with a template string local across `await` + destructuring `await`
struct StepFut {
  remaining: i32;
  __result: i32;

  poll(): bool {
    if (this.remaining > 0) {
      this.remaining -= 1;
      return false;
    }
    return true;
  }
}

async function pairAsync(x: i32): (i32, i32) {
  let v = await StepFut { remaining: 1, __result: x };
  return (v, v * 2);
}

async function asyncWithTemplateAcrossAwait(n: i32): i32 {
  let msg = `val=${n}`;
  let (a, b) = await pairAsync(n);
  if (!msg.equals(StringView.fromCString("val=12" as usize))) return -1;
  return a + b;
}

export function test_async_template_and_destructure(): i32 {
  arenaInit(4);
  let res = asyncWithTemplateAcrossAwait(12).blockOn();
  if (res != 36) return 1;
  return 0;
}

// 7. `Class extends Base` field access in elaboration (type inference through `decl.right`)
class BaseRecord {
  label: StringView;
  count: u32;

  constructor(label: StringView, count: u32) {
    this.label = label;
    this.count = count;
  }
}

class ChildRecord extends BaseRecord {
  extra: i32;

  constructor(label: StringView, count: u32, extra: i32) {
    super(label, count);
    this.extra = extra;
  }
}

export function test_class_extends_base_field_elab(): i32 {
  arenaInit(4);
  let bigU32: u32 = 3000000000 as u32;
  let c = new ChildRecord(StringView.fromCString("ok" as usize), bigU32, 9);
  // Template string elaboration must infer `c.label` as `StringView` and `c.count` as `u32` (not negative i32!)
  let formatted = `${c.label}:${c.count}`;
  if (!formatted.equals(StringView.fromCString("ok:3000000000" as usize))) return 1;
  return 0;
}
