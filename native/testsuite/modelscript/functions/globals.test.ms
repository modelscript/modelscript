// SPDX-License-Identifier: AGPL-3.0-or-later
let gCounter: i32 = 40;
const KBase: i32 = 2;
export function test_globals(): i32 {
  gCounter += KBase;
  if (gCounter != 42) return 1;
  return 0;
}
