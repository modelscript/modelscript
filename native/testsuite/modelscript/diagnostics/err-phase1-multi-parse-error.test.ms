// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: unexpected
export function brokenA(): i32 {
  let x = ;
  return x;
}

export function brokenB(): i32 {
  let y = @@@;
  return y;
}
