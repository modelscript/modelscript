// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: calling a 'throws' function requires 'catch', a 'try { } catch' block, or an enclosing 'throws' function
function risky(): i32 throws i32 {
  throw 1;
}

export function main(): i32 {
  return risky();
}
