// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6: Outward-rounded f64 interval narrowing and constant expression discharge.
function invPos(x: f64): f64 {
  require x > 0.0;
  return 1.0 / x;
}

function divNonZero(a: f64, b: f64): f64 {
  require b != 0.0;
  return a / b;
}

@verified
function checkBranch(m: f64): f64 {
  if (m > 0.0) {
    return invPos(m);
  }
  return 0.0;
}

@verified
function checkConstSum(): f64 {
  let a = 2.0;
  let b = 3.0;
  return divNonZero(10.0, a + b);
}

export function test_prover_interval_float(): i32 {
  let r1 = checkBranch(4.0);
  if (r1 < 0.24 || r1 > 0.26) return 1;
  if (checkBranch(-1.0) != 0.0) return 2;
  let r2 = checkConstSum();
  if (r2 < 1.99 || r2 > 2.01) return 3;
  return 0;
}
