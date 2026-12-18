// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Refinement predicate violated for 'Percent'

type Percent = i32 where self >= 0 && self <= 100;

export function main(): i32 {
  let bad: Percent = 150;
  return bad;
}
