// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests local CSE, loop-invariant code motion (LICM), and post-terminator pruning in `passes/opt.ms`.

@external("wasi_snapshot_preview1", "clock_time_get")
declare function deadHostProbeAfterReturn(id: i32, precision: i64, out: usize): i32;

let gCounter: i32 = 0;
let gShared: i32 = 10;

function bumpCounter(): i32 {
  gCounter += 1;
  return gCounter;
}

function bumpShared(): void {
  gShared += 5;
}

function checkCseReuseAndInvalidation(x: i32, y: i32): i32 {
  // Pure CSE across multiple uses in a block
  let a = x * 3;
  let b = y * 2;
  let s1 = a + b;
  let s2 = (x * 3) + (y * 2);
  let s3 = (x * 3) + (y * 2) + 1;
  if (s1 != (x * 3 + y * 2)) return 1;
  if (s2 != s1 || s3 != s1 + 1) return 2;

  // CSE with comparison (bool) and bitwise ops
  let cmp1 = x < y;
  let cmp2 = x < y;
  if (cmp1 != cmp2) return 3;
  let bw1 = (x ^ 7) + (y & 3);
  let bw2 = (x ^ 7) + (y & 3);
  if (bw1 != bw2) return 4;

  // Mutated LHS variable must NOT be reused as a CSE target
  let mutT = x * 3;
  mutT = 999;
  let afterMutT = x * 3;
  if (mutT != 999 || afterMutT != x * 3) return 5;

  // Shadowing must invalidate CSE entries referencing the shadowed name (both nested and same-block)
  let vx = x + 1;
  let p = vx * 3;
  let shadowSum = 0;
  {
    let vx = vx + 10;
    let q = vx * 3;
    shadowSum = p + q;
  }
  if (shadowSum != ((x + 1) * 3) + ((x + 11) * 3)) return 6;
  let sameBlk1 = vx * 3;
  let vx = vx + 5;
  let sameBlk2 = vx * 3;
  if (sameBlk1 != ((x + 1) * 3) || sameBlk2 != ((x + 6) * 3)) return 10;

  // Invalidation across `if`, `while`, and `call`
  gCounter = 0;
  let c1 = x * 3;
  if (y > 0) {
    let _tmp = bumpCounter();
  }
  let c2 = x * 3;
  if (c2 != c1) return 7;

  let m = 0;
  let w1 = y * 2;
  while (m < 2) {
    m += 1;
  }
  let w2 = y * 2;
  if (w1 != w2) return 8;

  let prevCount = gCounter;
  let k1 = x * 3;
  let callRes = bumpCounter();
  let k2 = x * 3;
  if (k1 != k2 || gCounter != prevCount + 1 || callRes != prevCount + 1) return 9;

  return 0;
}

export function test_cse_entry(): i32 {
  if (checkCseReuseAndInvalidation(4, 5) != 0) return 1;
  if (checkCseReuseAndInvalidation(-3, 2) != 0) return 2;
  return 0;
}

function sumWhileLicm(x: i32, y: i32, n: i32): i32 {
  let sum = 0;
  let i = 0;
  while (i < n) {
    let inv1 = x * 3;
    let inv2 = y * 2;
    let invSum = inv1 + inv2;
    sum += invSum + i;
    i += 1;
  }
  return sum;
}

function sumForLicm(x: i32, y: i32, n: i32): i32 {
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    let invFor = (x * 3) + (y * 2);
    sum += invFor + i;
  }
  return sum;
}

function loopWithMutatedLocalAndGlobal(n: i32): i32 {
  gShared = 10;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    let resetEachIter = 0;
    resetEachIter = resetEachIter + i + 1;
    let dynGlobal = gShared * 2;
    bumpShared();
    sum += resetEachIter + dynGlobal;
  }
  return sum;
}

function loopWithOuterShadowing(x: i32, n: i32): i32 {
  let inv = 77;
  let acc = 0;
  let i = 0;
  while (i < n) {
    let inv = x * 3;
    acc += inv;
    i += 1;
  }
  return acc + inv;
}

export function test_licm_while_for_and_zero_iters(): i32 {
  // While LICM: (4*3 + 5*2) = 22; n=3 => (22+0)+(22+1)+(22+2) = 69
  if (sumWhileLicm(4, 5, 3) != 69) return 1;
  // For LICM: n=4 => 4*22 + (0+1+2+3) = 94
  if (sumForLicm(4, 5, 4) != 94) return 2;

  // Soundness when loop runs 0 iterations (while(false) and runtime n=0)
  if (sumWhileLicm(4, 5, 0) != 0) return 3;
  if (sumForLicm(4, 5, 0) != 0) return 4;
  let zeroCheck = 10;
  while (false) {
    let invDead = zeroCheck * 3;
    zeroCheck = invDead + 1;
  }
  if (zeroCheck != 10) return 5;

  // Mutated local reset per iteration and global modified by call inside loop must stay accurate
  // iter 0: reset=1, dynGlobal=20 => 21, gShared=15
  // iter 1: reset=2, dynGlobal=30 => 32, gShared=20
  if (loopWithMutatedLocalAndGlobal(2) != 53) return 6;

  // Outer shadowing must preserve outer `inv = 77`
  // iter 0,1: inv=12 => acc=24; return 24+77 = 101
  if (loopWithOuterShadowing(4, 2) != 101) return 7;
  if (loopWithOuterShadowing(4, 0) != 77) return 8;

  return 0;
}

function earlyReturnHelper(): i32 {
  return 42;
  let _dead = bumpCounter();
  let _probe: i32 = 0;
  unsafe { _probe = deadHostProbeAfterReturn(0, 0 as i64, 0 as usize); }
  return _dead + _probe;
}

function foldedBranchEarlyReturn(x: i32): i32 {
  let k = 1;
  if (k == 1) {
    return x + 10;
  }
  bumpCounter();
  let _probe: i32 = 0;
  unsafe { _probe = deadHostProbeAfterReturn(0, 0 as i64, 0 as usize); }
  return _probe;
}

function loopBreakContinuePruning(): i32 {
  let sum = 0;
  for (let i = 0; i < 4; i += 1) {
    if (i == 1) {
      continue;
      bumpCounter();
      unsafe {
        let _p1 = deadHostProbeAfterReturn(0, 0 as i64, 0 as usize);
        sum += _p1;
      }
    }
    if (i == 3) {
      break;
      bumpCounter();
      unsafe {
        let _p2 = deadHostProbeAfterReturn(0, 0 as i64, 0 as usize);
        sum += _p2;
      }
    }
    sum += i + 1;
  }
  return sum;
}

export function test_post_terminator_pruning(): i32 {
  gCounter = 0;
  if (earlyReturnHelper() != 42) return 1;
  if (gCounter != 0) return 2;

  if (foldedBranchEarlyReturn(5) != 15) return 3;
  if (gCounter != 0) return 4;

  // i=0 -> sum += 1; i=1 -> continue; i=2 -> sum += 3; i=3 -> break => sum = 4
  if (loopBreakContinuePruning() != 4) return 5;
  if (gCounter != 0) return 6;

  return 0;
}
