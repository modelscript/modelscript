// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Type mismatch
export function main(): i32 {
  let bad = 5.0 m + 2.0 s;
  return (bad as f64) as i32;
}
