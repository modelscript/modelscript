// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: non-exhaustive

enum Cmd {
  Stop,
  Move(dx: i32, dy: i32),
}

function bad(c: Cmd): i32 {
  switch (c) {
    Stop => { return 0; }
    Move(dx, dy) if dx > 0 => { return dx + dy; }
  }
  return -1;
}

export function test_main(): i32 {
  return bad(Cmd.Stop);
}
