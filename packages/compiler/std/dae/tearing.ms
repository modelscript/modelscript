// SPDX-License-Identifier: AGPL-3.0-or-later
// Algebraic Tearing for Coupled Nonlinear BLT Strongly Connected Components.

import { stdAlloc } from "../alloc/arena";

// Given an n x n bipartite incidence matrix (inc[eq * n + var] != 0) for a BLT SCC,
// greedily selects a minimal set of tearing variables so remaining equations become lower-triangular.
// outIsTearVar[v] = 1 for torn variables, 0 for causalized variables; outEqOrder[0..n-1] gives order.
// Returns number of tearing variables selected.
export fn tearSccGreedy(
  n: i32,
  incMat: ptr<i32>,
  outIsTearVar: ptr<i32>,
  outEqOrder: ptr<i32>
): i32 {
  if (n <= 0) return 0;
  let eqDone: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let varDone: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i += 1) outIsTearVar[i] = 0;

  let orderPos: i32 = 0;
  let tearCount: i32 = 0;
  let remaining: i32 = n;

  while (remaining > 0) {
    let progressed: bool = false;
    // Causalize any equation with exactly 1 remaining unsolved variable
    for (let eq: i32 = 0; eq < n; eq += 1) {
      if (eqDone[eq] != 0) continue;
      let deg: i32 = 0;
      let lastV: i32 = -1;
      for (let v: i32 = 0; v < n; v += 1) {
        if (varDone[v] == 0 && incMat[eq * n + v] != 0) {
          deg += 1;
          lastV = v;
        }
      }
      if (deg <= 1) {
        eqDone[eq] = 1;
        if (lastV >= 0) varDone[lastV] = 1;
        outEqOrder[orderPos] = eq;
        orderPos += 1;
        remaining -= 1;
        progressed = true;
      }
    }
    if (progressed) continue;

    // Pick highest-degree remaining variable as tearing variable to break cycles
    let bestV: i32 = -1;
    let bestDeg: i32 = -1;
    for (let v: i32 = 0; v < n; v += 1) {
      if (varDone[v] != 0) continue;
      let deg: i32 = 0;
      for (let eq: i32 = 0; eq < n; eq += 1) {
        if (eqDone[eq] == 0 && incMat[eq * n + v] != 0) deg += 1;
      }
      if (deg > bestDeg) {
        bestDeg = deg;
        bestV = v;
      }
    }
    if (bestV < 0) break;
    varDone[bestV] = 1;
    outIsTearVar[bestV] = 1;
    tearCount += 1;
  }
  return tearCount;
}

export newtype TearVarIdx = i32;
export newtype TearEqIdx = i32;

export enum TearingStrategy {
  Greedy = 0,
}

export enum VarCausalityRole {
  Causalized = 0,
  Torn = 1,
}

export struct TearingEngine {
  dim: i32;
  incMat: ptr<i32>;
  isTearVar: ptr<i32>;
  eqOrder: ptr<i32>;
  tearCount: i32;
  strategy: i32;

  fn create(n: i32): ptr<TearingEngine> {
    let dim: i32 = n > 0 ? n : 1;
    let p: usize = stdAlloc(sizeof(TearingEngine));
    let t: ptr<TearingEngine> = p as ptr<TearingEngine>;
    t.dim = n > 0 ? n : 0;
    t.incMat = stdAlloc(dim * dim * 4) as ptr<i32>;
    t.isTearVar = stdAlloc(dim * 4) as ptr<i32>;
    t.eqOrder = stdAlloc(dim * 4) as ptr<i32>;
    t.tearCount = 0;
    t.strategy = TearingStrategy.Greedy as i32;
    return t;
  }

  fn setIncidence(self: ptr<TearingEngine>, eq: TearEqIdx, varIdx: TearVarIdx, present: bool): void {
    let e: i32 = eq as i32;
    let v: i32 = varIdx as i32;
    if ((self as usize) == 0 || e < 0 || v < 0 || e >= self.dim || v >= self.dim) return;
    self.incMat[e * self.dim + v] = present ? 1 : 0;
  }

  fn getIncidence(self: ptr<TearingEngine>, eq: TearEqIdx, varIdx: TearVarIdx): bool {
    let e: i32 = eq as i32;
    let v: i32 = varIdx as i32;
    if ((self as usize) == 0 || e < 0 || v < 0 || e >= self.dim || v >= self.dim) return false;
    return self.incMat[e * self.dim + v] != 0;
  }

  fn solveGreedy(self: ptr<TearingEngine>): i32 {
    if ((self as usize) == 0 || self.dim <= 0) return 0;
    self.tearCount = tearSccGreedy(self.dim, self.incMat, self.isTearVar, self.eqOrder);
    return self.tearCount;
  }

  fn solve(self: ptr<TearingEngine>, strategy: TearingStrategy): i32 {
    self.strategy = strategy as i32;
    let res: i32 = 0;
    match (strategy) {
      Greedy => {
        res = self.solveGreedy();
      },
      _ => {
        res = self.solveGreedy();
      },
    }
    return res;
  }

  fn varRole(self: ptr<TearingEngine>, varIdx: TearVarIdx): VarCausalityRole {
    let v: i32 = varIdx as i32;
    if ((self as usize) == 0 || v < 0 || v >= self.dim) return VarCausalityRole.Causalized;
    return self.isTearVar[v] != 0 ? VarCausalityRole.Torn : VarCausalityRole.Causalized;
  }

  fn eqAtOrder(self: ptr<TearingEngine>, pos: i32): TearEqIdx {
    if ((self as usize) == 0 || pos < 0 || pos >= self.dim) return (-1) as TearEqIdx;
    return self.eqOrder[pos] as TearEqIdx;
  }
}
