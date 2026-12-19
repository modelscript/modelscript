// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: non-exhaustive

enum Color {
  Red,
  Green,
  Blue,
}

function badTuple(p: (bool, Color)): i32 {
  switch (p) {
    (true, Color.Red) => { return 1; }
    (true, Color.Green) => { return 2; }
    (true, Color.Blue) => { return 3; }
    (false, Color.Red) => { return 4; }
    (false, Color.Green) => { return 5; }
  }
  return 0;
}

export function test_main(): i32 {
  return badTuple((false, Color.Blue));
}
