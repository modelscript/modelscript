// SPDX-License-Identifier: AGPL-3.0-or-later

@used
@section(".custom_test")
let gCustomMagic: i32 = 1337;

@weak
@visibility("hidden")
export function weakHelper(x: i32): i32 {
  return x + 10;
}

@used
@link_name("ms_custom_c_sym")
function aliasedFn(x: i32): i32 {
  return x * 2;
}

@noreturn
function neverReturns(): void {
  while (true) {}
}

@calling_conv("c")
export function cCallable(a: i32, b: i32): i32 {
  return a + b;
}

export function test_linker_attrs(): i32 {
  if (gCustomMagic != 1337) return 1;
  if (weakHelper(5) != 15) return 2;
  if (aliasedFn(21) != 42) return 3;
  if (cCallable(10, 32) != 42) return 4;
  return 0;
}
