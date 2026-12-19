// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Unknown branch target 'missing'
export function main(): i32 {
  outer: for (let i = 0; i < 3; i += 1) {
    break missing;
  }
  return 0;
}
