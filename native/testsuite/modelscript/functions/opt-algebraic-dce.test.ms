// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests algebraic identities, copy propagation, unused pure-local elimination,
// and preservation of side-effecting expressions in `passes/opt.ms`.

let gCounter: i32 = 0;

function incCounter(): i32 {
  gCounter += 1;
  return gCounter;
}

function computeAlgebraic(x: i32, flag: bool): i32 {
  let unusedPure = x + 100;
  let unusedChain = unusedPure * 2;
  let copyX = x;
  let aliasX = copyX;

  let a = (aliasX + 0) - 0;
  let b = (a * 1) | 0;
  let c = (b ^ 0) << 0;
  let d = (c >> 0) + (x * 0);
  let e = -(-d);

  let ok = (flag && true) || false;
  let cond = !(!ok);
  if (cond && true) {
    return e + 1;
  }
  return e;
}

export function test_opt_algebraic_and_dce(): i32 {
  gCounter = 0;
  if (computeAlgebraic(41, true) != 42) return 1;
  if (computeAlgebraic(41, false) != 41) return 2;

  // Impure operand in `* 0` must preserve side effect
  let z = incCounter() * 0;
  if (z != 0 || gCounter != 1) return 3;

  // `x && false` and `x || true` must preserve impure `x`
  let fImpure = (incCounter() > 0) && false;
  if (fImpure || gCounter != 2) return 4;
  let tImpure = (incCounter() < 0) || true;
  if (!tImpure || gCounter != 3) return 5;

  // Pure unused locals with pure exprs
  let a = 10;
  let b = a * 2;
  let c = b & 0;
  if (c != 0) return 6;
  return 0;
}
