// SPDX-License-Identifier: AGPL-3.0-or-later
// Throwing + non-throwing overload branches unified into a `throws` dispatcher.

struct ErrA { code: i32; }
struct OkVal { n: i32; }
struct BadVal { n: i32; }

function handle(x: OkVal): i32 throws ErrA {
  return x.n;
}

function handle(x: BadVal): i32 throws ErrA {
  if (x.n < 0) {
    throw ErrA { code: 99 };
  }
  return x.n + 1;
}

function runHandle(x: OkVal | BadVal): i32 {
  try {
    return handle(x);
  } catch (e) {
    return -e.code;
  }
}

export function test_overload_throws(): i32 {
  if (runHandle(OkVal { n: 5 }) != 5) return 1;
  if (runHandle(BadVal { n: 7 }) != 8) return 2;
  if (runHandle(BadVal { n: -1 }) != -99) return 3;
  return 0;
}
