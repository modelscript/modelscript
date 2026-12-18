// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests character literals ('a', '/', '\n', '\t', '\r', '\\', '\'', '\0').
const SLASH: u8 = '/';
const NEWLINE: u8 = '\n';

export function test_char_literals(): i32 {
  if ('a' != 97) return 1;
  if ('Z' != 90) return 2;
  if (SLASH != 47u8) return 3;
  if (NEWLINE != 10u8) return 4;
  if ('\t' != 9) return 5;
  if ('\r' != 13) return 6;
  if ('\0' != 0) return 7;
  if ('\\' != 92) return 8;
  if ('\'' != 39) return 9;
  let ch: u8 = '/';
  if (ch != '/') return 10;
  return 0;
}
