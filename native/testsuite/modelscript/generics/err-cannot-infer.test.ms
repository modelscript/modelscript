// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot infer the type arguments of 'empty'
struct Box<T> {
  value: T;
}
function empty<T>(): Box<T> {
  return Box<T> { value: 0 };
}
export function main(): i32 {
  let b = empty();
  return 0;
}
