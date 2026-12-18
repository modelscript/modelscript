// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-trap
struct FixedBuf {
  data: i32[4];
}

function readFixed(b: FixedBuf, i: i32): i32 {
  return b.data[i];
}

export function main(): i32 {
  let b = FixedBuf {};
  return readFixed(b, 4);
}
