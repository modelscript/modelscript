// SPDX-License-Identifier: AGPL-3.0-or-later
// Type arguments are inferred from nested calls, locals, fields, methods and the expected type.
import { alloc } from "@modelscript/std/mem/arena";

struct Box<T> {
  value: T;

  get(): T {
    return this.value;
  }
}

struct Holder {
  inner: Box<i32>;
  tag: i32;
}

function empty<T>(): Box<T> {
  return Box<T> { value: 0 };
}

function wrap<T>(v: T): Box<T> {
  return Box<T> { value: v };
}

function unwrap<T>(b: Box<T>): T {
  return b.value;
}

function identity<T>(v: T): T {
  return v;
}

function make(): i32 {
  return 3;
}

function takeBox(b: Box<i32>): i32 {
  return b.value;
}

function build(): Box<i32> {
  return empty();
}

export function test_infer_call_result(): i32 {
  let b = wrap(make());
  return b.value - 3;
}

export function test_infer_expected_let(): i32 {
  let a: Box<i32> = empty();
  return a.value;
}

export function test_infer_expected_return(): i32 {
  return build().value;
}

export function test_infer_expected_argument(): i32 {
  return takeBox(empty());
}

export function test_infer_nested_generic(): i32 {
  let x = identity(wrap(make()));
  return x.value - 3;
}

export function test_infer_through_fields_and_methods(): i32 {
  let h = Holder { inner: wrap(5), tag: 1 };
  let n = identity(h.inner.value);
  if (n != 5) return 1;
  let m = identity(h.inner.get());
  if (m != 5) return 2;
  let k = unwrap(wrap(7));
  if (k != 7) return 3;
  return 0;
}

export function test_infer_binary_and_ternary(): i32 {
  let x: i32 = 4;
  let a = identity(x + 1);
  if (a != 5) return 1;
  let b = identity(x < 9);
  if (!b) return 2;
  let c = identity(x if x > 2 else 0);
  if (c != 4) return 3;
  return 0;
}

let gGlobalInt: i32 = 12;

export function test_infer_assign_field_method_and_global(): i32 {
  let b: Box<i32> = wrap(1);
  b = empty();
  if (b.value != 0) return 1;
  let h = Holder { inner: empty(), tag: 2 };
  if (h.inner.value != 0) return 2;
  let g = identity(gGlobalInt);
  if (g != 12) return 3;
  return 0;
}
