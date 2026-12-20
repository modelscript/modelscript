// SPDX-License-Identifier: AGPL-3.0-or-later
@lang("ar")
دالة جمع(أ: i32, ب: i32): i32 {
  ارجع أ + ب;
}

export function test_arabic_directive(): i32 {
  if (جمع(19, 23) != 42) return 1;
  return 0;
}
