// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: domain violation: 'sqrt'
function sqrt(x: f64): f64 {
  return x;
}

@verified
function badSqrt(x: f64): f64 {
  require x < -1.0;
  return sqrt(x);
}

export function main(): i32 {
  let r = badSqrt(-4.0);
  return 0 if r < 0.0 else 1;
}
