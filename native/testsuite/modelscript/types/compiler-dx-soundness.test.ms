// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression suite for compiler soundness & DX fixes:
//   1. Returning a value struct containing a freshly created RC-managed Vector<i32>
//   2. Closure capturing both a String (32-bit value-struct ptr on WASM) and an i64
//   3. Implicit str (u8*) -> String coercion in overloaded functions & ternaries
//   4. Call-site generic return-type inference without explicit type annotation
//   5. Unimplemented exported interface referenced in function signature (0 implementors)
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";

// ── 1. Struct-literal RC field return elision ───────────────────────────────

struct IntListBox {
  tag: i32;
  items: Vector<i32>;
}

function makeIntListBox(tag: i32): IntListBox {
  let v = new Vector<i32>(4);
  v.push(10);
  v.push(20);
  v.push(30);
  return IntListBox { tag: tag, items: v };
}

export function test_struct_literal_rc_return(): i32 {
  let b = makeIntListBox(7);
  if (b.tag != 7) return 1;
  if (b.items.len != 3) return 2;
  if (b.items.get(0) != 10) return 3;
  if (b.items.get(1) != 20) return 4;
  if (b.items.get(2) != 30) return 5;
  return 0;
}

// ── 2. Mixed String + i64 closure capture ───────────────────────────────────

function makeMixedClosure(secret: String, epochSec: i64): (i32) => i64 {
  return (delta: i32): i64 => {
    return (secret.len as i64) + epochSec + (delta as i64);
  };
}

export function test_mixed_string_i64_closure_capture(): i32 {
  let s = String.fromCString("hunter2" as usize);
  let f = makeMixedClosure(s, 1700000000 as i64);
  let got = f(42);
  let want: i64 = (7 as i64) + (1700000000 as i64) + (42 as i64);
  if (got != want) return 1;
  return 0;
}

// ── 3. Implicit str -> String coercion in overloads & ternaries ─────────────

function greet(s: String): i32 {
  return s.len as i32;
}

function greet(n: i32): i32 {
  return n * 10;
}

function takeStrLen(s: String): i32 {
  return s.len as i32;
}

export function test_overload_and_ternary_str_to_string(): i32 {
  if (greet("hi") != 2) return 1;
  if (greet(5) != 50) return 2;
  let cond = true;
  let a = takeStrLen("alpha" if cond else "no");
  let b = takeStrLen("alpha" if !cond else "beta");
  if (a != 5) return 3;
  if (b != 4) return 4;
  let s: String = "yes" if cond else "nope";
  if (s.len != 3) return 5;
  return 0;
}

// ── 4. Call-site generic return-type inference ──────────────────────────────

class Box<T> {
  val: T;

  constructor(v: T) {
    this.val = v;
  }

  get(): T {
    return this.val;
  }
}

function makeBox<T>(v: T): Box<T> {
  return new Box<T>(v);
}

export function test_generic_return_type_inference(): i32 {
  let b = makeBox(42);
  let f = (): i32 => b.get();
  if (b.get() != 42) return 1;
  if (f() != 42) return 2;
  return 0;
}

// ── 5. Unimplemented exported interface retention ───────────────────────────

export interface UnusedHandler {
  handle(code: i32): i32;
}

function acceptHandler(h: UnusedHandler): i32 {
  return h.handle(1);
}

export function test_unimplemented_interface_retention(): i32 {
  // Referencing UnusedHandler in a helper signature must compile cleanly even with 0 implementors.
  let x = 1;
  if (x != 1) return 1;
  return 0;
}
