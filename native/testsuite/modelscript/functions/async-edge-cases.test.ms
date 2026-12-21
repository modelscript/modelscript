// SPDX-License-Identifier: AGPL-3.0-or-later
// Adversarial regression tests for `async` / `await` lowering:
// 1. `if (i == 2) continue;` and `if (i == 4) break;` inside an awaiting `while` loop
//    (plus nested non-awaiting `for` loop with its own `break`/`continue`)
// 2. Block-scoped shadowing (`let x = 10; { let x = 20; } return x;` -> 10), sibling
//    `if/else` blocks with differently typed same-name locals (`i32` vs `f64`), and
//    reserved local names (`__state`, `__done`, `__result`)
// 3. Short-circuit `&&`, `||`, and ternary expressions with `await`
// 4. Non-awaiting `for` loop inside an `async` function referencing hoisted locals
// 5. Type inference across `await` for `i64` literals, `GlobalLet`, `Binary` promotion,
//    `Index`, `Unary` deref/addr-of, `NewExpr`, and `extends` superclass fields/methods.
import { alloc } from "@modelscript/std/mem/arena";

struct DelayI32 {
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

struct DelayF64 {
  remaining: i32;
  __result: f64;

  poll(): bool {
    if (this.remaining > 0) {
      this.remaining -= 1;
      return false;
    }
    return true;
  }
}

struct DelayBool {
  remaining: i32;
  __result: bool;

  poll(): bool {
    if (this.remaining > 0) {
      this.remaining -= 1;
      return false;
    }
    return true;
  }
}

let gSideEffects: i32 = 0;
let gScaleF64: f64 = 2.5;

class BaseItem {
  baseVal: f64;

  constructor(v: f64) {
    this.baseVal = v;
  }

  getDouble(): f64 {
    return this.baseVal * 2.0;
  }
}

class DerivedItem extends BaseItem {
  extra: i32;

  constructor(v: f64, e: i32) {
    this.baseVal = v;
    this.extra = e;
  }
}

async function stepI32(v: i32): i32 {
  let r = await DelayI32 { remaining: 1, __result: v * 10 };
  return r;
}

async function stepF64(v: f64): f64 {
  let r = await DelayF64 { remaining: 1, __result: v + 0.5 };
  return r;
}

async function shouldNotRunBool(retVal: bool): bool {
  gSideEffects += 1;
  let r = await DelayBool { remaining: 1, __result: retVal };
  return r;
}

async function shouldNotRunI32(retVal: i32): i32 {
  gSideEffects += 1;
  let r = await DelayI32 { remaining: 1, __result: retVal };
  return r;
}

// 1. `break` & `continue` inside non-awaiting `if` inside awaiting `while`
async function loopBreakContinue(limit: i32): i32 {
  let acc = 0;
  let i = 0;
  while (i < limit) {
    i += 1;
    if (i == 2) continue;
    if (i == 4) break;
    let v = await stepI32(i);
    acc += v;
  }
  // Must execute post-loop code cleanly after `break`
  return acc + 1000;
}

// Nested non-awaiting `for` inside an awaiting `while`: inner `break`/`continue` stay local
async function nestedLoopBreakContinue(outerLimit: i32): i32 {
  let total = 0;
  let i = 0;
  while (i < outerLimit) {
    i += 1;
    let innerSum = 0;
    for (let j = 0; j < 10; j += 1) {
      if (j == 2) continue;
      if (j == 5) break;
      innerSum += j; // 0 + 1 + 3 + 4 = 8
    }
    if (i == 2) continue;
    let v = await stepI32(innerSum + i);
    total += v;
  }
  return total;
}

// 2a. Block shadowing (sync inner block, async inner block, and RHS referencing outer local)
async function blockShadowSync(): i32 {
  let x = 10;
  {
    let x = 20;
    let _u = x;
  }
  let v = await stepI32(1);
  return x + v; // 10 + 10 = 20
}

async function blockShadowAsync(): i32 {
  let x = 10;
  let captured = 0;
  {
    let x = await stepI32(x); // RHS must read outer x = 10 -> 100
    captured = x;
  }
  return x * 1000 + captured; // 10 * 1000 + 100 = 10100
}

// 2b. Sibling `if/else` blocks with same-name locals of different types (`i32` vs `f64`)
async function siblingDifferentTypes(useInt: bool): i32 {
  let out = 0;
  if (useInt) {
    let x: i32 = await stepI32(3); // 30
    out = x + 1;
  } else {
    let x: f64 = await stepF64(4.0); // 4.5
    out = (x * 10.0) as i32; // 45
  }
  return out;
}

// 2c. Reserved local & parameter names (`__state`, `__done`, `__result`) must not collide with future fields
async function reservedLocalNames(__state: i32): i32 {
  let __done = 11;
  let __result = 13;
  let v = await stepI32(1); // 10
  return __state + __done + __result + v; // 7 + 11 + 13 + 10 = 41
}

// 3. Short-circuit `&&`, `||`, and ternary with `await` (including inside `while` condition)
async function shortCircuitAnd(lhs: bool): bool {
  let ok = lhs && (await shouldNotRunBool(true));
  return ok;
}

async function shortCircuitOr(lhs: bool): bool {
  let ok = lhs || (await shouldNotRunBool(false));
  return ok;
}

async function shortCircuitTernaryBool(cond: bool): bool {
  let ok = true if cond else (await shouldNotRunBool(false));
  return ok;
}

async function shortCircuitTernaryVal(cond: bool): i32 {
  let v = (await shouldNotRunI32(99)) if cond else 42;
  return v;
}

async function shortCircuitTernaryBoth(cond: bool): i32 {
  let v = (await stepI32(5)) if cond else (await shouldNotRunI32(99));
  return v;
}

async function shortCircuitWhileCond(limit: i32): i32 {
  let i = 0;
  let sum = 0;
  while (i < limit && (await shouldNotRunBool(true))) {
    sum += i + 1;
    i += 1;
  }
  return sum;
}

// 4. Non-awaiting `for` loop inside `async` referencing hoisted locals before and after `await`
async function nonAwaitingForHoisted(n: i32): i32 {
  let acc = 5;
  for (let i = 1; i <= n; i += 1) {
    acc += i;
  }
  let bonus = await stepI32(acc);
  let extra = 0;
  for (let k = 0; k < 3; k += 1) {
    extra += acc;
  }
  return bonus + extra;
}

// 5. Type inference across `await` (`i64`, `GlobalLet`, `Binary` promotion, `Index`, `*p`, `new Derived`, `extends`)
function readF64At(arr: f64*, idx: i32): f64 {
  let v = 0.0;
  unsafe { v = arr[idx]; }
  return v;
}

function derefF64(arr: f64*): f64 {
  let v = 0.0;
  unsafe { v = *arr; }
  return v;
}

async function inferTypesAcrossAwait(arr: f64*): i32 {
  let big = 5000000000;
  let mixed = 1 + gScaleF64; // 3.5 (f64 promoted from RHS GlobalLet)
  let elem = readF64At(arr, 1); // f64 from ptr<f64> indexing
  let derefVal = derefF64(arr); // f64 from Unary *
  let obj = new DerivedItem(3.0, 4);
  let bf = obj.baseVal; // 3.0 from superclass field
  let bm = obj.getDouble(); // 6.0 from superclass method

  let pause = await stepI32(1); // 10

  let bigOk = 1 if big == 5000000000i64 else 0;
  let sumF = mixed + elem + derefVal + bf + bm; // 3.5 + 2.0 + 1.5 + 3.0 + 6.0 = 16.0
  return bigOk * 100 + (sumF as i32) + pause; // 100 + 16 + 10 = 126
}

export function test_awaiting_while_break_and_continue(): i32 {
  // i = 1 -> stepI32(1) = 10 (1 pending poll)
  // i = 2 -> continue (0 pending polls)
  // i = 3 -> stepI32(3) = 30 (1 pending poll)
  // i = 4 -> break -> post-loop + 1000 => 1040
  let fut = loopBreakContinue(10);
  let polls = 0;
  while (!fut.poll()) {
    polls += 1;
  }
  if (polls != 2) return 1;
  if (!fut.__done) return 2;
  if (fut.__result != 1040) return 3;

  // Nested non-awaiting `for` inside awaiting `while`:
  // outer i=1: innerSum=8 -> stepI32(9)=90
  // outer i=2: innerSum=8 -> continue
  // outer i=3: innerSum=8 -> stepI32(11)=110
  // total = 200
  let r2 = nestedLoopBreakContinue(3).blockOn();
  if (r2 != 200) return 4;
  return 0;
}

export function test_block_shadowing_and_sibling_types(): i32 {
  if (blockShadowSync().blockOn() != 20) return 1;
  if (blockShadowAsync().blockOn() != 10100) return 2;
  if (siblingDifferentTypes(true).blockOn() != 31) return 3;
  if (siblingDifferentTypes(false).blockOn() != 45) return 4;
  if (reservedLocalNames(7).blockOn() != 41) return 5;
  return 0;
}

export function test_short_circuit_and_or_ternary_await(): i32 {
  gSideEffects = 0;
  if (shortCircuitAnd(false).blockOn()) return 1;
  if (gSideEffects != 0) return 2;

  if (!shortCircuitAnd(true).blockOn()) return 3;
  if (gSideEffects != 1) return 4;

  if (!shortCircuitOr(true).blockOn()) return 5;
  if (gSideEffects != 1) return 6;

  if (shortCircuitOr(false).blockOn()) return 7;
  if (gSideEffects != 2) return 8;

  if (!shortCircuitTernaryBool(true).blockOn()) return 9;
  if (gSideEffects != 2) return 10;

  if (shortCircuitTernaryVal(false).blockOn() != 42) return 11;
  if (gSideEffects != 2) return 12;

  if (shortCircuitTernaryVal(true).blockOn() != 99) return 13;
  if (gSideEffects != 3) return 14;

  if (shortCircuitTernaryBoth(true).blockOn() != 50) return 15;
  if (gSideEffects != 3) return 16;

  if (shortCircuitWhileCond(2).blockOn() != 3) return 17;
  if (gSideEffects != 5) return 18; // called twice (i=0, i=1), short-circuited on i=2

  return 0;
}

export function test_non_awaiting_for_and_infer_types(): i32 {
  // n=4: acc = 5 + 1 + 2 + 3 + 4 = 15, bonus = 150, extra = 45 -> 195
  if (nonAwaitingForHoisted(4).blockOn() != 195) return 1;

  unsafe {
    let buf = alloc(16) as f64*;
    buf[0] = 1.5;
    buf[1] = 2.0;
    if (inferTypesAcrossAwait(buf).blockOn() != 126) return 2;
  }
  return 0;
}
