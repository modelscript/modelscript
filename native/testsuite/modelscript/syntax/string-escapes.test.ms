// SPDX-License-Identifier: AGPL-3.0-or-later
// String literal escapes must decode to single bytes.
export function test_escapes(): i32 {
  let s: usize = "a\nb\t\"\\" as usize;
  unsafe {
    if (load<u8>(s) != 97u8) return 1;
    if (load<u8>(s + 1) != 10u8) return 2;
    if (load<u8>(s + 2) != 98u8) return 3;
    if (load<u8>(s + 3) != 9u8) return 4;
    if (load<u8>(s + 4) != 34u8) return 5;
    if (load<u8>(s + 5) != 92u8) return 6;
  }
  return 0;
}
