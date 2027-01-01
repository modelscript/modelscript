// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=realtime
// expect-error: requires a 'decreases' measure
function spinWait(x: i32): i32 {
  let v = x;
  while (v > 0) {
    v = v - 1;
  }
  return v;
}

export function main(): i32 {
  return spinWait(5);
}
