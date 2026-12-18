// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: non-exhaustive

enum Color {
  Red,
  Green,
  Blue,
}

function classify(c: Color): i32 {
  switch (c) {
    case Color.Red: return 1;
    case Color.Green: return 2;
  }
  return 0;
}

export function test_main(): i32 {
  return classify(Color.Red);
}
