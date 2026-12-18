// SPDX-License-Identifier: AGPL-3.0-or-later
// A record literal with a single field whose value is a call parses as a record literal (it used to be
// mis-parsed as a graph query).
struct Box<T> { value: T; }
struct Holder { inner: Box<i32>; }
function wrap<T>(v: T): Box<T> { return Box<T> { value: v }; }
function five(): i32 { return 5; }
export function test_single_field_call(): i32 {
  let h = Holder { inner: wrap(5) };
  return h.inner.value - 5;
}
export function test_single_field_plain(): i32 {
  let b = Box<i32> { value: five() };
  return b.value - 5;
}
