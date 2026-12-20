// SPDX-License-Identifier: AGPL-3.0-or-later
// Negative security test: @secret function branching on a secret local MUST be rejected.

@secret
export function bad_secret_branch(k: i32, a: i32, b: i32): i32 {
  let localKey = k;
  if (localKey > 0) {
    return a;
  }
  return b;
}
