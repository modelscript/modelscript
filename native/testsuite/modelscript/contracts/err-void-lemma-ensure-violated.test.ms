// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: postcondition 'ensure' violated

function badVoidLemma(x: i32 where x < 0): void {
  ensure x >= 0;
}

export function main(): i32 {
  badVoidLemma(-5);
  return 0;
}
