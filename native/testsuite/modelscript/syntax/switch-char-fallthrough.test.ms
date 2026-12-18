// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test for switch char literal arms and empty-body case fallthrough.

function classifyChar(ch: i32): i32 {
  switch (ch) {
    case 'a':
      return 1;
    case '\n':
    case '\r':
      return 2;
    case 'x':
    case 'y':
    case 'z':
      return 3;
    default:
      return 0;
  }
}

function classifyNum(n: i32): i32 {
  switch (n) {
    case 1:
    case 2:
      return 10;
    case 3:
    default:
      return 99;
  }
}

export function test_switch_char_and_fallthrough(): i32 {
  if (classifyChar('a') != 1) return 1;
  if (classifyChar('\n') != 2) return 2;
  if (classifyChar('\r') != 2) return 3;
  if (classifyChar('x') != 3) return 4;
  if (classifyChar('y') != 3) return 5;
  if (classifyChar('z') != 3) return 6;
  if (classifyChar('q') != 0) return 7;
  if (classifyNum(1) != 10) return 8;
  if (classifyNum(2) != 10) return 9;
  if (classifyNum(3) != 99) return 10;
  if (classifyNum(42) != 99) return 11;
  return 0;
}
