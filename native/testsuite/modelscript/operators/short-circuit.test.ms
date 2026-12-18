// SPDX-License-Identifier: AGPL-3.0-or-later
let gCalls: i32 = 0;
function bump(): bool { gCalls += 1; return true; }
export function test_short_circuit(): i32 {
  let f: bool = false;
  if (f && bump()) return 1;
  if (gCalls != 0) return 2;
  let t: bool = true;
  if (t || bump()) { }
  if (gCalls != 0) return 3;
  return 0;
}
