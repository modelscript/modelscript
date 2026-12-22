// SPDX-License-Identifier: AGPL-3.0-or-later
// GR(1) Reactive Game Fixed-Point Synthesizer (`verify/gr1-synth.ms`).
// Implements Piterman-Pnueli-Sa'ar 3-nested mu-calculus fixed-point synthesis:
//   nu Z . AND_j mu Y . OR_i nu X . (Goal_j /\ Cpre(Z)) \/ Cpre(Y) \/ (!Assump_i /\ Cpre(X))
// Produces a deterministic Mealy controller with winning-region query and trace playback.
// Stage-0 compatible: flat SoA linear-memory arenas, zero generics, strict `unsafe`.
import { alloc } from "@modelscript/std/mem/arena";

export class Gr1Game {
  numStates: i32;
  maxEnvMoves: i32;
  numAssumps: i32;
  numGoals: i32;
  initMask: u8*;    // numStates
  safeMask: u8*;    // numStates
  envJustice: u8*;  // numAssumps * numStates
  sysJustice: u8*;  // numGoals * numStates
  envCount: i32*;   // numStates
  transMask: u8*;   // numStates * maxEnvMoves * numStates

  constructor(numStatesIn: i32, maxEnvMovesIn: i32, numAssumpsIn: i32, numGoalsIn: i32) {
    let n = numStatesIn if numStatesIn > 0 else 1;
    let me = maxEnvMovesIn if maxEnvMovesIn > 0 else 1;
    let na = numAssumpsIn if numAssumpsIn > 0 else 1;
    let ng = numGoalsIn if numGoalsIn > 0 else 1;
    this.numStates = n;
    this.maxEnvMoves = me;
    this.numAssumps = na;
    this.numGoals = ng;
    unsafe {
      this.initMask = alloc(n as usize) as u8*;
      this.safeMask = alloc(n as usize) as u8*;
      this.envJustice = alloc((na * n) as usize) as u8*;
      this.sysJustice = alloc((ng * n) as usize) as u8*;
      this.envCount = alloc((n * 4) as usize) as i32*;
      this.transMask = alloc((n * me * n) as usize) as u8*;
      let i: i32 = 0;
      while (i < n) {
        this.initMask[i] = 0 as u8;
        this.safeMask[i] = 1 as u8;
        this.envCount[i] = 0;
        i += 1;
      }
      i = 0;
      while (i < na * n) {
        this.envJustice[i] = 0 as u8;
        i += 1;
      }
      i = 0;
      while (i < ng * n) {
        this.sysJustice[i] = 0 as u8;
        i += 1;
      }
      i = 0;
      while (i < n * me * n) {
        this.transMask[i] = 0 as u8;
        i += 1;
      }
    }
  }

  setInitial(q: i32): void {
    if (q >= 0 && q < this.numStates) {
      unsafe { this.initMask[q] = 1 as u8; }
    }
  }

  setSafe(q: i32, safe: bool): void {
    if (q >= 0 && q < this.numStates) {
      unsafe { this.safeMask[q] = (1 as u8) if safe else (0 as u8); }
    }
  }

  addMove(q: i32, envMoveIdx: i32, nextQ: i32): void {
    if (q < 0 || q >= this.numStates || envMoveIdx < 0 || envMoveIdx >= this.maxEnvMoves || nextQ < 0 || nextQ >= this.numStates) {
      return;
    }
    unsafe {
      if (envMoveIdx + 1 > this.envCount[q]) this.envCount[q] = envMoveIdx + 1;
      this.transMask[(q * this.maxEnvMoves + envMoveIdx) * this.numStates + nextQ] = 1 as u8;
    }
  }

  addEnvJustice(assumpIdx: i32, q: i32): void {
    if (assumpIdx >= 0 && assumpIdx < this.numAssumps && q >= 0 && q < this.numStates) {
      unsafe { this.envJustice[assumpIdx * this.numStates + q] = 1 as u8; }
    }
  }

  addSysJustice(goalIdx: i32, q: i32): void {
    if (goalIdx >= 0 && goalIdx < this.numGoals && q >= 0 && q < this.numStates) {
      unsafe { this.sysJustice[goalIdx * this.numStates + q] = 1 as u8; }
    }
  }

  isTransitionValid(q: i32, envMove: i32, nextQ: i32): bool {
    if (q < 0 || q >= this.numStates || envMove < 0 || envMove >= this.maxEnvMoves || nextQ < 0 || nextQ >= this.numStates) {
      return false;
    }
    unsafe {
      return this.transMask[(q * this.maxEnvMoves + envMove) * this.numStates + nextQ] != (0 as u8);
    }
  }
}

export class Gr1Strategy {
  realizable: bool;
  numStates: i32;
  numGoals: i32;
  maxEnvMoves: i32;
  fixedPointIters: i32;
  winMask: u8*;
  envCount: i32*;
  strategyTable: i32*; // [goalIdx * numStates * maxEnvMoves + q * maxEnvMoves + envMove] -> nextQ or -1

  constructor(numStatesIn: i32, numGoalsIn: i32, maxEnvMovesIn: i32) {
    let n = numStatesIn if numStatesIn > 0 else 1;
    let ng = numGoalsIn if numGoalsIn > 0 else 1;
    let me = maxEnvMovesIn if maxEnvMovesIn > 0 else 1;
    this.realizable = false;
    this.numStates = n;
    this.numGoals = ng;
    this.maxEnvMoves = me;
    this.fixedPointIters = 0;
    unsafe {
      this.winMask = alloc(n as usize) as u8*;
      this.envCount = alloc((n * 4) as usize) as i32*;
      this.strategyTable = alloc((ng * n * me * 4) as usize) as i32*;
      let i: i32 = 0;
      while (i < n) {
        this.winMask[i] = 0 as u8;
        this.envCount[i] = 0;
        i += 1;
      }
      i = 0;
      while (i < ng * n * me) {
        this.strategyTable[i] = -1;
        i += 1;
      }
    }
  }

  isWinningState(q: i32): bool {
    if (q < 0 || q >= this.numStates) return false;
    unsafe { return this.winMask[q] != (0 as u8); }
  }

  getAction(goalIdx: i32, q: i32, envMove: i32): i32 {
    if (goalIdx < 0 || goalIdx >= this.numGoals || q < 0 || q >= this.numStates || envMove < 0 || envMove >= this.maxEnvMoves) {
      return -1;
    }
    unsafe {
      return this.strategyTable[(goalIdx * this.numStates + q) * this.maxEnvMoves + envMove];
    }
  }
}

function gr1ComputeCpre(game: Gr1Game, target: u8*, out: u8*): void {
  let n = game.numStates;
  let me = game.maxEnvMoves;
  unsafe {
    let q: i32 = 0;
    while (q < n) {
      out[q] = 0 as u8;
      if (game.safeMask[q] == (0 as u8)) {
        q += 1;
        continue;
      }
      let ec = game.envCount[q];
      if (ec <= 0) {
        q += 1;
        continue;
      }
      let allHandled = true;
      let e: i32 = 0;
      while (e < ec) {
        let base = (q * me + e) * n;
        let hasWin = false;
        let nq: i32 = 0;
        while (nq < n) {
          if (game.transMask[base + nq] != (0 as u8) && game.safeMask[nq] != (0 as u8) && target[nq] != (0 as u8)) {
            hasWin = true;
            break;
          }
          nq += 1;
        }
        if (!hasWin) {
          allHandled = false;
          break;
        }
        e += 1;
      }
      if (allHandled) out[q] = 1 as u8;
      q += 1;
    }
  }
}

function gr1U8Eq(a: u8*, b: u8*, n: i32): bool {
  let i: i32 = 0;
  unsafe {
    while (i < n) {
      if (a[i] != b[i]) return false;
      i += 1;
    }
  }
  return true;
}

export function synthesizeGr1(game: Gr1Game): Gr1Strategy {
  let n = game.numStates;
  let ng = game.numGoals;
  let na = game.numAssumps;
  let me = game.maxEnvMoves;
  let res = new Gr1Strategy(n, ng, me);

  unsafe {
    let q: i32 = 0;
    while (q < n) {
      res.envCount[q] = game.envCount[q];
      q += 1;
    }

    // Default empty justice rows to trivially true (all states).
    let sysJ = alloc((ng * n) as usize) as u8*;
    let g: i32 = 0;
    while (g < ng) {
      let any = false;
      q = 0;
      while (q < n) {
        let v = game.sysJustice[g * n + q];
        sysJ[g * n + q] = v;
        if (v != (0 as u8)) any = true;
        q += 1;
      }
      if (!any) {
        q = 0;
        while (q < n) { sysJ[g * n + q] = 1 as u8; q += 1; }
      }
      g += 1;
    }

    let envJ = alloc((na * n) as usize) as u8*;
    let a: i32 = 0;
    while (a < na) {
      let any = false;
      q = 0;
      while (q < n) {
        let v = game.envJustice[a * n + q];
        envJ[a * n + q] = v;
        if (v != (0 as u8)) any = true;
        q += 1;
      }
      if (!any) {
        q = 0;
        while (q < n) { envJ[a * n + q] = 1 as u8; q += 1; }
      }
      a += 1;
    }

    let zSet = alloc(n as usize) as u8*;
    let zPrev = alloc(n as usize) as u8*;
    let cpreZ = alloc(n as usize) as u8*;
    let startSet = alloc(n as usize) as u8*;
    let ySet = alloc(n as usize) as u8*;
    let yPrev = alloc(n as usize) as u8*;
    let cpreY = alloc(n as usize) as u8*;
    let nextY = alloc(n as usize) as u8*;
    let xSet = alloc(n as usize) as u8*;
    let xPrev = alloc(n as usize) as u8*;
    let cpreX = alloc(n as usize) as u8*;

    let maxRanks = n + 4;
    let yRanks = alloc((ng * n * 4) as usize) as i32*;
    let i: i32 = 0;
    while (i < ng * n) { yRanks[i] = maxRanks; i += 1; }
    q = 0;
    while (q < n) { zSet[q] = game.safeMask[q]; q += 1; }

    let maxIters = n * ng + 10;
    let iters: i32 = 0;
    while (iters < maxIters) {
      iters += 1;
      q = 0;
      while (q < n) { zPrev[q] = zSet[q]; q += 1; }
      i = 0;
      while (i < ng * n) { yRanks[i] = maxRanks; i += 1; }

      g = 0;
      while (g < ng) {
        gr1ComputeCpre(game, zSet, cpreZ);
        q = 0;
        while (q < n) {
          startSet[q] = (1 as u8) if (sysJ[g * n + q] != (0 as u8) && cpreZ[q] != (0 as u8)) else (0 as u8);
          ySet[q] = 0 as u8;
          q += 1;
        }

        let rIdx: i32 = 0;
        while (rIdx < maxRanks) {
          q = 0;
          while (q < n) {
            yPrev[q] = ySet[q];
            nextY[q] = 0 as u8;
            q += 1;
          }
          gr1ComputeCpre(game, ySet, cpreY);

          a = 0;
          while (a < na) {
            q = 0;
            while (q < n) { xSet[q] = zSet[q]; q += 1; }
            let xIter: i32 = 0;
            while (xIter < maxRanks) {
              xIter += 1;
              q = 0;
              while (q < n) { xPrev[q] = xSet[q]; q += 1; }
              gr1ComputeCpre(game, xSet, cpreX);
              q = 0;
              while (q < n) {
                let inStartOrY = startSet[q] != (0 as u8) || cpreY[q] != (0 as u8);
                let stayAvoid = envJ[a * n + q] == (0 as u8) && cpreX[q] != (0 as u8);
                xSet[q] = (1 as u8) if (zSet[q] != (0 as u8) && (inStartOrY || stayAvoid)) else (0 as u8);
                q += 1;
              }
              if (gr1U8Eq(xSet, xPrev, n)) break;
            }
            q = 0;
            while (q < n) {
              if (xSet[q] != (0 as u8)) nextY[q] = 1 as u8;
              q += 1;
            }
            a += 1;
          }

          q = 0;
          while (q < n) {
            ySet[q] = nextY[q];
            if (ySet[q] != (0 as u8) && rIdx < yRanks[g * n + q]) {
              yRanks[g * n + q] = rIdx;
            }
            q += 1;
          }
          rIdx += 1;
          if (gr1U8Eq(ySet, yPrev, n)) break;
        }

        q = 0;
        while (q < n) {
          zSet[q] = (1 as u8) if (zSet[q] != (0 as u8) && ySet[q] != (0 as u8)) else (0 as u8);
          q += 1;
        }
        g += 1;
      }

      if (gr1U8Eq(zSet, zPrev, n)) break;
    }

    res.fixedPointIters = iters;
    q = 0;
    while (q < n) { res.winMask[q] = zSet[q]; q += 1; }

    let hasInit = false;
    let allInitWin = true;
    q = 0;
    while (q < n) {
      if (game.initMask[q] != (0 as u8)) {
        hasInit = true;
        if (zSet[q] == (0 as u8)) {
          allInitWin = false;
          break;
        }
      }
      q += 1;
    }
    res.realizable = hasInit && allInitWin;

    if (res.realizable) {
      g = 0;
      while (g < ng) {
        q = 0;
        while (q < n) {
          if (zSet[q] != (0 as u8)) {
            let ec = game.envCount[q];
            let e: i32 = 0;
            while (e < ec) {
              let base = (q * me + e) * n;
              let bestNext: i32 = -1;
              let bestRank = maxRanks + 1;
              let nq: i32 = 0;
              while (nq < n) {
                if (game.transMask[base + nq] != (0 as u8) && zSet[nq] != (0 as u8)) {
                  let rk = yRanks[g * n + nq];
                  if (rk < bestRank) {
                    bestRank = rk;
                    bestNext = nq;
                  }
                }
                nq += 1;
              }
              res.strategyTable[(g * n + q) * me + e] = bestNext;
              e += 1;
            }
          }
          q += 1;
        }
        g += 1;
      }
    }
  }
  return res;
}

// Deterministic Mealy controller trace playback:
// Given an environment input sequence `envMoves[0..steps-1]`, executes the synthesized strategy
// starting from `initState` at goal mode 0, advancing `goalIdx = (goalIdx + 1) % numGoals`
// whenever the current goal justice predicate holds.
// Returns true iff every transition is legal, safe, and stays inside the winning region.
export function simulateGr1Trace(
  game: Gr1Game,
  strat: Gr1Strategy,
  initState: i32,
  envMoves: i32*,
  steps: i32,
  outStates: i32*,
  outGoals: i32*
): bool {
  if (!strat.realizable || steps < 0) return false;
  if (!strat.isWinningState(initState)) return false;
  let q = initState;
  let goalIdx: i32 = 0;
  let k: i32 = 0;
  unsafe {
    outStates[0] = q;
    outGoals[0] = goalIdx;
    while (k < steps) {
      let em = envMoves[k];
      let nextQ = strat.getAction(goalIdx, q, em);
      if (nextQ < 0 || nextQ >= game.numStates) return false;
      if (!game.isTransitionValid(q, em, nextQ)) return false;
      if (game.safeMask[nextQ] == (0 as u8)) return false;
      if (!strat.isWinningState(nextQ)) return false;
      if (game.sysJustice[goalIdx * game.numStates + nextQ] != (0 as u8)) {
        goalIdx = goalIdx + 1;
        if (goalIdx >= game.numGoals) goalIdx = 0;
      }
      q = nextQ;
      outStates[k + 1] = q;
      outGoals[k + 1] = goalIdx;
      k += 1;
    }
  }
  return true;
}

// Build a canonical 2-client mutual-exclusion reactive arbiter GR(1) game.
// Safe states 0..11 encode `(envReq, grant)` where:
//   envReq: 0 = (0,0), 1 = (1,0), 2 = (0,1), 3 = (1,1)
//   grant:  0 = IDLE,  1 = GRANT_0, 2 = GRANT_1
//   stateId = envReq * 3 + grant
// Unsafe state 12 = MUTEX_BAD (g0=1 && g1=1).
// System safety: never enter state 12.
// System justice (no-starvation):
//   goal 0: GF(r0 -> g0)  i.e. states where r0 == 0 or grant == 1
//   goal 1: GF(r1 -> g1)  i.e. states where r1 == 0 or grant == 2
export function buildTwoClientArbiterGame(): Gr1Game {
  let g = new Gr1Game(13, 4, 1, 2);
  g.setInitial(0); // (r0=0, r1=0, IDLE)
  let s: i32 = 0;
  while (s < 12) {
    g.setSafe(s, true);
    s += 1;
  }
  g.setSafe(12, false); // Mutual exclusion violation state (g0=1 && g1=1)

  let q: i32 = 0;
  while (q < 12) {
    // Env move 0 (no req): sys may idle or grant either
    g.addMove(q, 0, 0 * 3 + 0);
    g.addMove(q, 0, 0 * 3 + 1);
    g.addMove(q, 0, 0 * 3 + 2);
    // Env move 1 (r0=1, r1=0): sys may idle or grant client 0
    g.addMove(q, 1, 1 * 3 + 0);
    g.addMove(q, 1, 1 * 3 + 1);
    // Env move 2 (r0=0, r1=1): sys may idle or grant client 1
    g.addMove(q, 2, 2 * 3 + 0);
    g.addMove(q, 2, 2 * 3 + 2);
    // Env move 3 (both req): sys may grant 0, grant 1, or (dangerously!) both (state 12)
    g.addMove(q, 3, 3 * 3 + 1);
    g.addMove(q, 3, 3 * 3 + 2);
    g.addMove(q, 3, 12);
    q += 1;
  }

  s = 0;
  while (s < 12) {
    let req = s / 3;
    let gr = s % 3;
    let r0 = req == 1 || req == 3;
    let r1 = req == 2 || req == 3;
    if (!r0 || gr == 1) g.addSysJustice(0, s);
    if (!r1 || gr == 2) g.addSysJustice(1, s);
    g.addEnvJustice(0, s);
    s += 1;
  }
  return g;
}
