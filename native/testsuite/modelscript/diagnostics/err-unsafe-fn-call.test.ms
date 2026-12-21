// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: unsafe
unsafe function dangerous(addr: usize): i32 {
  let p = addr as i32*;
  return p[0];
}

export function main(): i32 {
  return dangerous(4096);
}
