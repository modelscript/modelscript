// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: contract precondition violated

function positiveOnly(n: i32 where n > 0): i32 {
  return n;
}

export function main(): i32 {
  return positiveOnly(0);
}
