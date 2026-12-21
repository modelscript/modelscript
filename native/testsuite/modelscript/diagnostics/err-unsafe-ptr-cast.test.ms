// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: unsafe
export function main(): i32 {
  let addr: usize = 4096;
  let p = addr as i32*;
  return p[0];
}
