// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=realtime
// expect-error: violates 'target 'realtime'' (transitively throws)
function riskyOp(x: i32): i32 throws i32 {
  if (x < 0) throw 1;
  return x * 2;
}

function rtStep(x: i32): i32 {
  try {
    return riskyOp(x);
  } catch (e) {
    return e;
  }
}

export function main(): i32 {
  return rtStep(5);
}
