// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: 'yield' can only be used inside a 'function*' generator

function bad(): i32 {
  yield 1;
  return 0;
}

export function test_err_yield_outside_generator(): i32 {
  return bad();
}
