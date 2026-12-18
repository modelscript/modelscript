// SPDX-License-Identifier: AGPL-3.0-or-later
// GR(1) Reactive Controller Synthesizer, Mealy Supervisor Codegen (Modelica / PLCopen ST / AUTOSAR C),
// Discrete fUML Token & Activity VM, & Run-to-Completion Hierarchical State Machine.
// Ported from packages/formal/src/synthesis/{gr1_synthesizer,gr1_codegen}.ts
// and packages/formal/src/statemachine/{fuml_engine,wasm_rtc_statemachine}.ts.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { fabs } from "../math/elementary";
import { StdBuf, stdBufByte, stdBufI32, stdBufLen, stdBufNew, stdBufStr } from "../text/buf";

export newtype Gr1StateId = i32;
export newtype Gr1GoalId = i32;
export newtype FumlNodeId = i32;
export newtype FumlEdgeId = i32;
export newtype FumlPinId = i32;
export newtype FumlTokenId = i32;
export newtype RtcStateId = i32;
export newtype RtcTransId = i32;
export newtype RtcEventId = i32;

// ============================================================================
// 1. GR(1) Reactive Controller Synthesizer (Piterman-Pnueli-Sa'ar)
// ============================================================================

export struct Gr1GameSpec {
  numStates: i32;
  maxEnvMoves: i32;
  numAssumps: i32;
  numGoals: i32;

  initMaskPtr: ptr<u8>;       // numStates
  safeMaskPtr: ptr<u8>;       // numStates
  envJusticePtr: ptr<u8>;     // numAssumps * numStates
  sysJusticePtr: ptr<u8>;     // numGoals * numStates

  // Transition relation: for (state q, envMove e), list of sys next states
  // Indexed by (q * maxEnvMoves + e) -> bitmask or flat list; we store bitmask + count
  envCountPtr: ptr<i32>;      // numStates: how many env moves at q
  transMaskPtr: ptr<u8>;      // numStates * maxEnvMoves * numStates (1 if q --(e, sys)--> nextQ)

  export create(numStates: i32, maxEnvMoves: i32, numAssumps: i32, numGoals: i32): ptr<Gr1GameSpec> {
    let n: i32 = numStates if numStates > 0 else 1;
    let me: i32 = maxEnvMoves if maxEnvMoves > 0 else 1;
    let na: i32 = numAssumps if numAssumps > 0 else 1;
    let ng: i32 = numGoals if numGoals > 0 else 1;
    let g: ptr<Gr1GameSpec> = stdAlloc(sizeof(Gr1GameSpec) as i32) as ptr<Gr1GameSpec>;
    g.numStates = n;
    g.maxEnvMoves = me;
    g.numAssumps = na;
    g.numGoals = ng;
    g.initMaskPtr = stdAlloc(n) as ptr<u8>;
    g.safeMaskPtr = stdAlloc(n) as ptr<u8>;
    g.envJusticePtr = stdAlloc(na * n) as ptr<u8>;
    g.sysJusticePtr = stdAlloc(ng * n) as ptr<u8>;
    g.envCountPtr = stdAlloc(n * 4) as ptr<i32>;
    g.transMaskPtr = stdAlloc(n * me * n) as ptr<u8>;

    for (let i: i32 = 0; i < n; i += 1) {
      g.initMaskPtr[i] = 0;
      g.safeMaskPtr[i] = 1;
      g.envCountPtr[i] = 0;
    }
    for (let i: i32 = 0; i < na * n; i += 1) g.envJusticePtr[i] = 0;
    for (let i: i32 = 0; i < ng * n; i += 1) g.sysJusticePtr[i] = 0;
    for (let i: i32 = 0; i < n * me * n; i += 1) g.transMaskPtr[i] = 0;
    return g;
  }

  export setInitial(q: Gr1StateId): void {
    let qi: i32 = q as i32;
    if (qi >= 0 && qi < this.numStates) this.initMaskPtr[qi] = 1;
  }

  export setSafe(q: Gr1StateId, safe: bool): void {
    let qi: i32 = q as i32;
    if (qi >= 0 && qi < this.numStates) this.safeMaskPtr[qi] = 1 if safe else 0;
  }

  export addMove(q: Gr1StateId, envMoveIdx: i32, nextQ: Gr1StateId): void {
    let qi: i32 = q as i32;
    let nq: i32 = nextQ as i32;
    if (qi < 0 || qi >= this.numStates || envMoveIdx < 0 || envMoveIdx >= this.maxEnvMoves || nq < 0 || nq >= this.numStates) return;
    if (envMoveIdx + 1 > this.envCountPtr[qi]) this.envCountPtr[qi] = envMoveIdx + 1;
    this.transMaskPtr[(qi * this.maxEnvMoves + envMoveIdx) * this.numStates + nq] = 1;
  }

  export addEnvJustice(assumpIdx: i32, q: Gr1StateId): void {
    let qi: i32 = q as i32;
    if (assumpIdx >= 0 && assumpIdx < this.numAssumps && qi >= 0 && qi < this.numStates) {
      this.envJusticePtr[assumpIdx * this.numStates + qi] = 1;
    }
  }

  export addSysJustice(goalIdx: Gr1GoalId, q: Gr1StateId): void {
    let gi: i32 = goalIdx as i32;
    let qi: i32 = q as i32;
    if (gi >= 0 && gi < this.numGoals && qi >= 0 && qi < this.numStates) {
      this.sysJusticePtr[gi * this.numStates + qi] = 1;
    }
  }
}

export struct Gr1SynthesisResult {
  realizable: bool;
  numStates: i32;
  numGoals: i32;
  maxEnvMoves: i32;
  fixedPointIterations: i32;
  winMaskPtr: ptr<u8>;      // numStates
  envCountPtr: ptr<i32>;    // numStates
  strategyPtr: ptr<i32>;    // (numGoals * numStates * maxEnvMoves), -1 if invalid

  export getAction(goalIdx: Gr1GoalId, q: Gr1StateId, envMove: i32): i32 {
    let gi: i32 = goalIdx as i32;
    let qi: i32 = q as i32;
    if (gi < 0 || gi >= this.numGoals || qi < 0 || qi >= this.numStates || envMove < 0 || envMove >= this.maxEnvMoves) return -1;
    return this.strategyPtr[(gi * this.numStates + qi) * this.maxEnvMoves + envMove];
  }

  export isWinningState(q: Gr1StateId): bool {
    let qi: i32 = q as i32;
    if (qi < 0 || qi >= this.numStates) return false;
    return this.winMaskPtr[qi] != 0;
  }
}

@no_gc
function gr1Cpre(spec: ptr<Gr1GameSpec>, target: ptr<u8>, out: ptr<u8>): void {
  let n: i32 = spec.numStates;
  let me: i32 = spec.maxEnvMoves;
  for (let q: i32 = 0; q < n; q += 1) {
    out[q] = 0;
    if (spec.safeMaskPtr[q] == 0) continue;
    let ec: i32 = spec.envCountPtr[q];
    if (ec <= 0) continue;
    let allHandled: bool = true;
    for (let e: i32 = 0; e < ec; e += 1) {
      let base: i32 = (q * me + e) * n;
      let hasWin: bool = false;
      for (let nq: i32 = 0; nq < n; nq += 1) {
        if (spec.transMaskPtr[base + nq] != 0 && spec.safeMaskPtr[nq] != 0 && target[nq] != 0) {
          hasWin = true;
          break;
        }
      }
      if (!hasWin) {
        allHandled = false;
        break;
      }
    }
    if (allHandled) out[q] = 1;
  }
}

@no_gc
function gr1MasksEqual(a: ptr<u8>, b: ptr<u8>, n: i32): bool {
  for (let i: i32 = 0; i < n; i += 1) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

export struct Gr1Synthesizer {
  pool: ptr<ScratchPool>;

  export create(): ptr<Gr1Synthesizer> {
    let s: ptr<Gr1Synthesizer> = stdAlloc(sizeof(Gr1Synthesizer) as i32) as ptr<Gr1Synthesizer>;
    s.pool = scratchPoolNew(16384);
    return s;
  }

  export synthesize(spec: ptr<Gr1GameSpec>): ptr<Gr1SynthesisResult> {
    let n: i32 = spec.numStates;
    let ng: i32 = spec.numGoals;
    let na: i32 = spec.numAssumps;
    let me: i32 = spec.maxEnvMoves;

    let res: ptr<Gr1SynthesisResult> = stdAlloc(sizeof(Gr1SynthesisResult) as i32) as ptr<Gr1SynthesisResult>;
    res.numStates = n;
    res.numGoals = ng;
    res.maxEnvMoves = me;
    res.winMaskPtr = stdAlloc(n) as ptr<u8>;
    res.envCountPtr = stdAlloc(n * 4) as ptr<i32>;
    for (let q: i32 = 0; q < n; q += 1) res.envCountPtr[q] = spec.envCountPtr[q];
    res.strategyPtr = stdAlloc(ng * n * me * 4) as ptr<i32>;
    for (let i: i32 = 0; i < ng * n * me; i += 1) res.strategyPtr[i] = -1;

    with (scratchScope(this.pool)) {
      // Ensure non-empty justice masks fallback to all states if user added none
      let sysJ: ptr<u8> = this.pool.allocU8(ng * n);
      for (let g: i32 = 0; g < ng; g += 1) {
        let any: bool = false;
        for (let q: i32 = 0; q < n; q += 1) {
          let v: u8 = spec.sysJusticePtr[g * n + q];
          sysJ[g * n + q] = v;
          if (v != 0) any = true;
        }
        if (!any) {
          for (let q: i32 = 0; q < n; q += 1) sysJ[g * n + q] = 1;
        }
      }
      let envJ: ptr<u8> = this.pool.allocU8(na * n);
      for (let a: i32 = 0; a < na; a += 1) {
        let any: bool = false;
        for (let q: i32 = 0; q < n; q += 1) {
          let v: u8 = spec.envJusticePtr[a * n + q];
          envJ[a * n + q] = v;
          if (v != 0) any = true;
        }
        if (!any) {
          for (let q: i32 = 0; q < n; q += 1) envJ[a * n + q] = 1;
        }
      }

      let Z: ptr<u8> = this.pool.allocU8(n);
      let Zprev: ptr<u8> = this.pool.allocU8(n);
      let cpreZ: ptr<u8> = this.pool.allocU8(n);
      let startSet: ptr<u8> = this.pool.allocU8(n);
      let Y: ptr<u8> = this.pool.allocU8(n);
      let Yprev: ptr<u8> = this.pool.allocU8(n);
      let cpreY: ptr<u8> = this.pool.allocU8(n);
      let nextY: ptr<u8> = this.pool.allocU8(n);
      let X: ptr<u8> = this.pool.allocU8(n);
      let Xprev: ptr<u8> = this.pool.allocU8(n);
      let cpreX: ptr<u8> = this.pool.allocU8(n);

      // Rank table: yRanks[g][q] = earliest Y-iteration rank where q enters Y (or maxRank)
      let maxRanks: i32 = n + 4;
      let yRankMatrix: ptr<i32> = this.pool.allocI32(ng * n);
      for (let i: i32 = 0; i < ng * n; i += 1) yRankMatrix[i] = maxRanks;

      for (let q: i32 = 0; q < n; q += 1) Z[q] = spec.safeMaskPtr[q];

      let maxIters: i32 = n * ng + 10;
      let iterations: i32 = 0;
      while (iterations < maxIters) {
        iterations += 1;
        for (let q: i32 = 0; q < n; q += 1) Zprev[q] = Z[q];
        for (let i: i32 = 0; i < ng * n; i += 1) yRankMatrix[i] = maxRanks;

        for (let j: i32 = 0; j < ng; j += 1) {
          gr1Cpre(spec, Z, cpreZ);
          for (let q: i32 = 0; q < n; q += 1) {
            startSet[q] = 1 if (sysJ[j * n + q] != 0 && cpreZ[q] != 0) else 0;
            Y[q] = 0;
          }

          let rIdx: i32 = 0;
          while (rIdx < maxRanks) {
            for (let q: i32 = 0; q < n; q += 1) {
              Yprev[q] = Y[q];
              nextY[q] = 0;
            }
            gr1Cpre(spec, Y, cpreY);

            for (let i: i32 = 0; i < na; i += 1) {
              for (let q: i32 = 0; q < n; q += 1) X[q] = Z[q];
              let xIter: i32 = 0;
              while (xIter < maxRanks) {
                xIter += 1;
                for (let q: i32 = 0; q < n; q += 1) Xprev[q] = X[q];
                gr1Cpre(spec, X, cpreX);
                for (let q: i32 = 0; q < n; q += 1) {
                  let inStartOrY: bool = startSet[q] != 0 || cpreY[q] != 0;
                  let stayAvoiding: bool = envJ[i * n + q] == 0 && cpreX[q] != 0;
                  X[q] = 1 if (Z[q] != 0 && (inStartOrY || stayAvoiding)) else 0;
                }
                if (gr1MasksEqual(X, Xprev, n)) break;
              }
              for (let q: i32 = 0; q < n; q += 1) {
                if (X[q] != 0) nextY[q] = 1;
              }
            }

            for (let q: i32 = 0; q < n; q += 1) {
              Y[q] = nextY[q];
              if (Y[q] != 0 && rIdx < yRankMatrix[j * n + q]) {
                yRankMatrix[j * n + q] = rIdx;
              }
            }
            rIdx += 1;
            if (gr1MasksEqual(Y, Yprev, n)) break;
          }

          for (let q: i32 = 0; q < n; q += 1) {
            Z[q] = 1 if (Z[q] != 0 && Y[q] != 0) else 0;
          }
        }

        if (gr1MasksEqual(Z, Zprev, n)) break;
      }

      res.fixedPointIterations = iterations;
      for (let q: i32 = 0; q < n; q += 1) res.winMaskPtr[q] = Z[q];

      let hasInit: bool = false;
      let allInitWin: bool = true;
      for (let q: i32 = 0; q < n; q += 1) {
        if (spec.initMaskPtr[q] != 0) {
          hasInit = true;
          if (Z[q] == 0) { allInitWin = false; break; }
        }
      }
      res.realizable = hasInit && allInitWin;

      if (res.realizable) {
        for (let g: i32 = 0; g < ng; g += 1) {
          for (let q: i32 = 0; q < n; q += 1) {
            if (Z[q] == 0) continue;
            let ec: i32 = spec.envCountPtr[q];
            for (let e: i32 = 0; e < ec; e += 1) {
              let base: i32 = (q * me + e) * n;
              let bestNext: i32 = -1;
              let bestRank: i32 = maxRanks + 1;
              for (let nq: i32 = 0; nq < n; nq += 1) {
                if (spec.transMaskPtr[base + nq] == 0 || Z[nq] == 0) continue;
                let rk: i32 = yRankMatrix[g * n + nq];
                if (rk < bestRank) {
                  bestRank = rk;
                  bestNext = nq;
                }
              }
              res.strategyPtr[(g * n + q) * me + e] = bestNext;
            }
          }
        }
      }

      return res;
    }
  }
}

// ============================================================================
// 2. GR(1) Mealy Supervisor Codegen (Modelica, PLCopen ST, AUTOSAR C)
// ============================================================================

export function emitGr1ToModelica(blockName: ptr<u8>, res: ptr<Gr1SynthesisResult>): ptr<StdBuf> {
  let bPtr: StdBuf = stdBufNew(1024);
  if (!res.realizable) {
    stdBufStr(bPtr, "// Unrealizable GR(1) specification\n" as ptr<u8>);
    return bPtr as ptr<StdBuf>;
  }
  let initState: i32 = 0;
  for (let q: i32 = 0; q < res.numStates; q += 1) {
    if (res.winMaskPtr[q] != 0) { initState = q; break; }
  }
  let ng: i32 = res.numGoals;
  stdBufStr(bPtr, "block " as ptr<u8>); stdBufStr(bPtr, blockName); stdBufByte(bPtr, 10);
  stdBufStr(bPtr, "  input Integer envMove(start = 0);\n" as ptr<u8>);
  stdBufStr(bPtr, "  output Integer state(start = " as ptr<u8>); stdBufI32(bPtr, initState); stdBufStr(bPtr, ");\n" as ptr<u8>);
  stdBufStr(bPtr, "  protected Integer goalIdx(start = 0);\nalgorithm\n  when sample(0, 0.01) then\n" as ptr<u8>);

  for (let g: i32 = 0; g < ng; g += 1) {
    stdBufStr(bPtr, ("    if goalIdx == " as ptr<u8>) if g == 0 else ("    elseif goalIdx == " as ptr<u8>));
    stdBufI32(bPtr, g);
    stdBufStr(bPtr, " then\n" as ptr<u8>);
    let firstState: bool = true;
    for (let q: i32 = 0; q < res.numStates; q += 1) {
      let ec: i32 = res.envCountPtr[q];
      if (res.winMaskPtr[q] == 0 || ec <= 0) continue;
      stdBufStr(bPtr, ("      if pre(state) == " as ptr<u8>) if firstState else ("      elseif pre(state) == " as ptr<u8>));
      firstState = false;
      stdBufI32(bPtr, q);
      stdBufStr(bPtr, " then\n" as ptr<u8>);
      for (let e: i32 = 0; e < ec; e += 1) {
        let act: i32 = res.getAction(g as Gr1GoalId, q as Gr1StateId, e);
        stdBufStr(bPtr, ("        if envMove == " as ptr<u8>) if e == 0 else ("        elseif envMove == " as ptr<u8>));
        stdBufI32(bPtr, e);
        stdBufStr(bPtr, " then state := " as ptr<u8>);
        stdBufI32(bPtr, act);
        stdBufStr(bPtr, ";\n" as ptr<u8>);
      }
      stdBufStr(bPtr, "        end if;\n" as ptr<u8>);
    }
    if (!firstState) stdBufStr(bPtr, "      end if;\n" as ptr<u8>);
    stdBufStr(bPtr, "      goalIdx := mod(goalIdx + 1, " as ptr<u8>); stdBufI32(bPtr, ng); stdBufStr(bPtr, ");\n" as ptr<u8>);
  }
  stdBufStr(bPtr, "    end if;\n  end when;\nend " as ptr<u8>); stdBufStr(bPtr, blockName); stdBufStr(bPtr, ";\n" as ptr<u8>);
  return bPtr as ptr<StdBuf>;
}

export function emitGr1ToPlcOpenSt(fbName: ptr<u8>, res: ptr<Gr1SynthesisResult>): ptr<StdBuf> {
  let bPtr: StdBuf = stdBufNew(1024);
  if (!res.realizable) {
    stdBufStr(bPtr, "(* Unrealizable GR(1) specification *)\n" as ptr<u8>);
    return bPtr as ptr<StdBuf>;
  }
  let initState: i32 = 0;
  for (let q: i32 = 0; q < res.numStates; q += 1) {
    if (res.winMaskPtr[q] != 0) { initState = q; break; }
  }
  let ng: i32 = res.numGoals;
  stdBufStr(bPtr, "FUNCTION_BLOCK " as ptr<u8>); stdBufStr(bPtr, fbName); stdBufByte(bPtr, 10);
  stdBufStr(bPtr, "VAR_INPUT\n  envMove : INT;\nEND_VAR\nVAR_OUTPUT\n  state : INT := " as ptr<u8>);
  stdBufI32(bPtr, initState);
  stdBufStr(bPtr, ";\nEND_VAR\nVAR\n  goalIdx : INT := 0;\nEND_VAR\nCASE goalIdx OF\n" as ptr<u8>);
  for (let g: i32 = 0; g < ng; g += 1) {
    stdBufStr(bPtr, "  " as ptr<u8>); stdBufI32(bPtr, g); stdBufStr(bPtr, ":\n    CASE state OF\n" as ptr<u8>);
    for (let q: i32 = 0; q < res.numStates; q += 1) {
      let ec: i32 = res.envCountPtr[q];
      if (res.winMaskPtr[q] == 0 || ec <= 0) continue;
      stdBufStr(bPtr, "      " as ptr<u8>); stdBufI32(bPtr, q); stdBufStr(bPtr, ":\n        CASE envMove OF\n" as ptr<u8>);
      for (let e: i32 = 0; e < ec; e += 1) {
        let act: i32 = res.getAction(g as Gr1GoalId, q as Gr1StateId, e);
        stdBufStr(bPtr, "          " as ptr<u8>); stdBufI32(bPtr, e); stdBufStr(bPtr, ": state := " as ptr<u8>);
        stdBufI32(bPtr, act); stdBufStr(bPtr, ";\n" as ptr<u8>);
      }
      stdBufStr(bPtr, "        END_CASE;\n" as ptr<u8>);
    }
    stdBufStr(bPtr, "    END_CASE;\n" as ptr<u8>);
  }
  stdBufStr(bPtr, "END_CASE;\ngoalIdx := (goalIdx + 1) MOD " as ptr<u8>); stdBufI32(bPtr, ng); stdBufStr(bPtr, ";\nEND_FUNCTION_BLOCK\n" as ptr<u8>);
  return bPtr as ptr<StdBuf>;
}

export function emitGr1ToAutosarC(runnableName: ptr<u8>, res: ptr<Gr1SynthesisResult>): ptr<StdBuf> {
  let bPtr: StdBuf = stdBufNew(1024);
  if (!res.realizable) {
    stdBufStr(bPtr, "/* Unrealizable GR(1) specification */\n" as ptr<u8>);
    return bPtr as ptr<StdBuf>;
  }
  let initState: i32 = 0;
  for (let q: i32 = 0; q < res.numStates; q += 1) {
    if (res.winMaskPtr[q] != 0) { initState = q; break; }
  }
  let ng: i32 = res.numGoals;
  stdBufStr(bPtr, "/* Auto-generated verified GR(1) AUTOSAR Runnable */\n#include <stdint.h>\n" as ptr<u8>);
  stdBufStr(bPtr, "static int32_t g_state = " as ptr<u8>); stdBufI32(bPtr, initState); stdBufStr(bPtr, ";\n" as ptr<u8>);
  stdBufStr(bPtr, "static int32_t g_goal_idx = 0;\nint32_t " as ptr<u8>); stdBufStr(bPtr, runnableName);
  stdBufStr(bPtr, "(int32_t env_move) {\n  switch (g_goal_idx) {\n" as ptr<u8>);
  for (let g: i32 = 0; g < ng; g += 1) {
    stdBufStr(bPtr, "    case " as ptr<u8>); stdBufI32(bPtr, g); stdBufStr(bPtr, ":\n      switch (g_state) {\n" as ptr<u8>);
    for (let q: i32 = 0; q < res.numStates; q += 1) {
      let ec: i32 = res.envCountPtr[q];
      if (res.winMaskPtr[q] == 0 || ec <= 0) continue;
      stdBufStr(bPtr, "        case " as ptr<u8>); stdBufI32(bPtr, q); stdBufStr(bPtr, ":\n" as ptr<u8>);
      for (let e: i32 = 0; e < ec; e += 1) {
        let act: i32 = res.getAction(g as Gr1GoalId, q as Gr1StateId, e);
        stdBufStr(bPtr, "          if (env_move == " as ptr<u8>); stdBufI32(bPtr, e);
        stdBufStr(bPtr, ") { g_state = " as ptr<u8>); stdBufI32(bPtr, act); stdBufStr(bPtr, "; }\n" as ptr<u8>);
      }
      stdBufStr(bPtr, "          break;\n" as ptr<u8>);
    }
    stdBufStr(bPtr, "      }\n      break;\n" as ptr<u8>);
  }
  stdBufStr(bPtr, "  }\n  g_goal_idx = (g_goal_idx + 1) % " as ptr<u8>); stdBufI32(bPtr, ng);
  stdBufStr(bPtr, ";\n  return g_state;\n}\n" as ptr<u8>);
  return bPtr as ptr<StdBuf>;
}

// ============================================================================
// 3. Discrete fUML Activity & Token-Flow VM (with Reversible Time-Travel)
// ============================================================================

export enum ActivityNodeKind {
  Initial = 0,
  Action = 1,
  Decision = 2,
  Merge = 3,
  Fork = 4,
  Join = 5,
  ActivityFinal = 6,
  FlowFinal = 7,
}

export enum PinDirection {
  Input = 0,
  Output = 1,
}

export enum ActivityEdgeKind {
  Control = 0,
  Object = 1,
}

export enum FumlStatus {
  Ready = 0,
  Running = 1,
  Suspended = 2,
  Completed = 3,
  Terminated = 4,
}

export enum FumlActionOp {
  None = 0,
  SetVar = 1,      // vars[targetVar] = paramVal
  AddVar = 2,      // vars[targetVar] += paramVal
  MulVar = 3,      // vars[targetVar] *= paramVal
  EmitPinAdd = 4,  // outPin[0] = inPin[0] + paramVal
  EmitPinVar = 5,  // outPin[0] = vars[targetVar]
}

export enum FumlGuardOp {
  Always = 0,
  VarLt = 1,
  VarLe = 2,
  VarEq = 3,
  VarGe = 4,
  VarGt = 5,
  TokenGe = 6,
  TokenLt = 7,
}

const FUML_MAX_TOK_Q: i32 = 16;
const FUML_MAX_HIST: i32 = 64;

export struct FumlEngine {
  numVars: i32;
  varsPtr: ptr<f64>;

  // Nodes SoA
  nodeCount: i32;
  nodeCap: i32;
  nodeKindPtr: ptr<i32>;
  nodeActionOpPtr: ptr<i32>;
  nodeTargetVarPtr: ptr<i32>;
  nodeParamValPtr: ptr<f64>;
  nodeTokCountPtr: ptr<i32>; // control tokens sitting at Initial nodes

  // Pins SoA
  pinCount: i32;
  pinCap: i32;
  pinNodePtr: ptr<i32>;
  pinDirPtr: ptr<i32>;
  pinTokCountPtr: ptr<i32>;
  pinTokValPtr: ptr<f64>; // pinCap * FUML_MAX_TOK_Q

  // Edges SoA
  edgeCount: i32;
  edgeCap: i32;
  edgeKindPtr: ptr<i32>;
  edgeSrcNodePtr: ptr<i32>;
  edgeDstNodePtr: ptr<i32>;
  edgeSrcPinPtr: ptr<i32>;
  edgeDstPinPtr: ptr<i32>;
  edgeGuardOpPtr: ptr<i32>;
  edgeGuardVarPtr: ptr<i32>;
  edgeGuardValPtr: ptr<f64>;
  edgeTokCountPtr: ptr<i32>;
  edgeTokIsObjPtr: ptr<u8>; // edgeCap * FUML_MAX_TOK_Q
  edgeTokValPtr: ptr<f64>;  // edgeCap * FUML_MAX_TOK_Q

  // Reversible step history snapshots
  histCount: i32;
  histStepPtr: ptr<i32>;
  histStatusPtr: ptr<i32>;
  histVarsPtr: ptr<f64>;      // FUML_MAX_HIST * numVars
  histNodeToksPtr: ptr<i32>;  // FUML_MAX_HIST * nodeCap
  histEdgeCntsPtr: ptr<i32>;  // FUML_MAX_HIST * edgeCap
  histEdgeValsPtr: ptr<f64>;  // FUML_MAX_HIST * edgeCap * FUML_MAX_TOK_Q
  histPinCntsPtr: ptr<i32>;   // FUML_MAX_HIST * pinCap

  stepCounter: i32;
  status: FumlStatus;
  lastFiredCount: i32;

  export create(numVars: i32): ptr<FumlEngine> {
    let nv: i32 = numVars if numVars > 0 else 1;
    let e: ptr<FumlEngine> = stdAlloc(sizeof(FumlEngine) as i32) as ptr<FumlEngine>;
    e.numVars = nv;
    e.varsPtr = stdAlloc(nv * 8) as ptr<f64>;
    for (let i: i32 = 0; i < nv; i += 1) e.varsPtr[i] = 0.0;

    e.nodeCount = 0; e.nodeCap = 32;
    e.nodeKindPtr = stdAlloc(e.nodeCap * 4) as ptr<i32>;
    e.nodeActionOpPtr = stdAlloc(e.nodeCap * 4) as ptr<i32>;
    e.nodeTargetVarPtr = stdAlloc(e.nodeCap * 4) as ptr<i32>;
    e.nodeParamValPtr = stdAlloc(e.nodeCap * 8) as ptr<f64>;
    e.nodeTokCountPtr = stdAlloc(e.nodeCap * 4) as ptr<i32>;

    e.pinCount = 0; e.pinCap = 32;
    e.pinNodePtr = stdAlloc(e.pinCap * 4) as ptr<i32>;
    e.pinDirPtr = stdAlloc(e.pinCap * 4) as ptr<i32>;
    e.pinTokCountPtr = stdAlloc(e.pinCap * 4) as ptr<i32>;
    e.pinTokValPtr = stdAlloc(e.pinCap * FUML_MAX_TOK_Q * 8) as ptr<f64>;

    e.edgeCount = 0; e.edgeCap = 64;
    e.edgeKindPtr = stdAlloc(e.edgeCap * 4) as ptr<i32>;
    e.edgeSrcNodePtr = stdAlloc(e.edgeCap * 4) as ptr<i32>;
    e.edgeDstNodePtr = stdAlloc(e.edgeCap * 4) as ptr<i32>;
    e.edgeSrcPinPtr = stdAlloc(e.edgeCap * 4) as ptr<i32>;
    e.edgeDstPinPtr = stdAlloc(e.edgeCap * 4) as ptr<i32>;
    e.edgeGuardOpPtr = stdAlloc(e.edgeCap * 4) as ptr<i32>;
    e.edgeGuardVarPtr = stdAlloc(e.edgeCap * 4) as ptr<i32>;
    e.edgeGuardValPtr = stdAlloc(e.edgeCap * 8) as ptr<f64>;
    e.edgeTokCountPtr = stdAlloc(e.edgeCap * 4) as ptr<i32>;
    e.edgeTokIsObjPtr = stdAlloc(e.edgeCap * FUML_MAX_TOK_Q) as ptr<u8>;
    e.edgeTokValPtr = stdAlloc(e.edgeCap * FUML_MAX_TOK_Q * 8) as ptr<f64>;

    e.histCount = 0;
    e.histStepPtr = stdAlloc(FUML_MAX_HIST * 4) as ptr<i32>;
    e.histStatusPtr = stdAlloc(FUML_MAX_HIST * 4) as ptr<i32>;
    e.histVarsPtr = stdAlloc(FUML_MAX_HIST * nv * 8) as ptr<f64>;
    e.histNodeToksPtr = stdAlloc(FUML_MAX_HIST * e.nodeCap * 4) as ptr<i32>;
    e.histEdgeCntsPtr = stdAlloc(FUML_MAX_HIST * e.edgeCap * 4) as ptr<i32>;
    e.histEdgeValsPtr = stdAlloc(FUML_MAX_HIST * e.edgeCap * FUML_MAX_TOK_Q * 8) as ptr<f64>;
    e.histPinCntsPtr = stdAlloc(FUML_MAX_HIST * e.pinCap * 4) as ptr<i32>;

    e.stepCounter = 0;
    e.status = FumlStatus.Ready;
    e.lastFiredCount = 0;
    return e;
  }

  export addNode(
    kind: ActivityNodeKind,
    actionOp: FumlActionOp,
    targetVar: i32,
    paramVal: f64,
  ): FumlNodeId {
    let id: i32 = this.nodeCount;
    if (id >= this.nodeCap) return -1 as FumlNodeId;
    this.nodeKindPtr[id] = kind as i32;
    this.nodeActionOpPtr[id] = actionOp as i32;
    this.nodeTargetVarPtr[id] = targetVar;
    this.nodeParamValPtr[id] = paramVal;
    this.nodeTokCountPtr[id] = 0;
    this.nodeCount += 1;
    return id as FumlNodeId;
  }

  export addPin(nodeId: FumlNodeId, dir: PinDirection): FumlPinId {
    let id: i32 = this.pinCount;
    if (id >= this.pinCap) return -1 as FumlPinId;
    this.pinNodePtr[id] = nodeId as i32;
    this.pinDirPtr[id] = dir as i32;
    this.pinTokCountPtr[id] = 0;
    this.pinCount += 1;
    return id as FumlPinId;
  }

  export addEdge(
    src: FumlNodeId,
    dst: FumlNodeId,
    kind: ActivityEdgeKind,
    srcPin: FumlPinId,
    dstPin: FumlPinId,
    guardOp: FumlGuardOp,
    guardVar: i32,
    guardVal: f64,
  ): FumlEdgeId {
    let id: i32 = this.edgeCount;
    if (id >= this.edgeCap) return -1 as FumlEdgeId;
    this.edgeKindPtr[id] = kind as i32;
    this.edgeSrcNodePtr[id] = src as i32;
    this.edgeDstNodePtr[id] = dst as i32;
    this.edgeSrcPinPtr[id] = srcPin as i32;
    this.edgeDstPinPtr[id] = dstPin as i32;
    this.edgeGuardOpPtr[id] = guardOp as i32;
    this.edgeGuardVarPtr[id] = guardVar;
    this.edgeGuardValPtr[id] = guardVal;
    this.edgeTokCountPtr[id] = 0;
    this.edgeCount += 1;
    return id as FumlEdgeId;
  }

  export setVar(idx: i32, val: f64): void {
    if (idx >= 0 && idx < this.numVars) this.varsPtr[idx] = val;
  }

  export getVar(idx: i32): f64 {
    if (idx >= 0 && idx < this.numVars) return this.varsPtr[idx];
    return 0.0;
  }

  export init(): void {
    for (let i: i32 = 0; i < this.edgeCount; i += 1) this.edgeTokCountPtr[i] = 0;
    for (let i: i32 = 0; i < this.pinCount; i += 1) this.pinTokCountPtr[i] = 0;
    for (let i: i32 = 0; i < this.nodeCount; i += 1) {
      this.nodeTokCountPtr[i] = 1 if (this.nodeKindPtr[i] == (ActivityNodeKind.Initial as i32)) else 0;
    }
    this.histCount = 0;
    this.stepCounter = 0;
    this.status = FumlStatus.Ready;
    this.lastFiredCount = 0;
  }

  export countActiveTokens(): i32 {
    let tot: i32 = 0;
    for (let i: i32 = 0; i < this.edgeCount; i += 1) tot += this.edgeTokCountPtr[i];
    for (let i: i32 = 0; i < this.pinCount; i += 1) tot += this.pinTokCountPtr[i];
    for (let i: i32 = 0; i < this.nodeCount; i += 1) tot += this.nodeTokCountPtr[i];
    return tot;
  }

  export isFinished(): bool {
    return this.status == FumlStatus.Completed || this.status == FumlStatus.Terminated;
  }

  evalGuard(edgeIdx: i32, tokVal: f64): bool {
    let op: FumlGuardOp = this.edgeGuardOpPtr[edgeIdx] as FumlGuardOp;
    let gv: i32 = this.edgeGuardVarPtr[edgeIdx];
    let c: f64 = this.edgeGuardValPtr[edgeIdx];
    let v: f64 = this.varsPtr[gv] if (gv >= 0 && gv < this.numVars) else 0.0;
    switch (op) {
      Always => { return true; },
      VarLt => { return v < c; },
      VarLe => { return v <= c; },
      VarEq => { return fabs(v - c) < 1.0e-9; },
      VarGe => { return v >= c; },
      VarGt => { return v > c; },
      TokenGe => { return tokVal >= c; },
      TokenLt => { return tokVal < c; },
      _ => { return true; }
    }
  }

  isNodeEnabled(nid: i32): bool {
    let k: ActivityNodeKind = this.nodeKindPtr[nid] as ActivityNodeKind;
    if (k == ActivityNodeKind.Initial) {
      return this.nodeTokCountPtr[nid] > 0;
    }
    if (k == ActivityNodeKind.Action) {
      let ctrlCount: i32 = 0;
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeDstNodePtr[e] == nid && this.edgeKindPtr[e] == (ActivityEdgeKind.Control as i32)) {
          ctrlCount += 1;
          if (this.edgeTokCountPtr[e] <= 0) return false;
        }
      }
      let inPinCount: i32 = 0;
      for (let p: i32 = 0; p < this.pinCount; p += 1) {
        if (this.pinNodePtr[p] == nid && this.pinDirPtr[p] == (PinDirection.Input as i32)) {
          inPinCount += 1;
          if (this.pinTokCountPtr[p] <= 0) {
            let hasEdgeTok: bool = false;
            let hasPinEdge: bool = false;
            for (let e: i32 = 0; e < this.edgeCount; e += 1) {
              if (this.edgeDstNodePtr[e] == nid && this.edgeDstPinPtr[e] == p) {
                hasPinEdge = true;
                if (this.edgeTokCountPtr[e] > 0) { hasEdgeTok = true; break; }
              }
            }
            if (hasPinEdge && !hasEdgeTok) return false;
          }
        }
      }
      if (ctrlCount == 0 && inPinCount == 0) return false;
      return true;
    }
    if (k == ActivityNodeKind.Decision) {
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeDstNodePtr[e] == nid && this.edgeTokCountPtr[e] > 0) {
          let tv: f64 = this.edgeTokValPtr[e * FUML_MAX_TOK_Q];
          for (let oe: i32 = 0; oe < this.edgeCount; oe += 1) {
            if (this.edgeSrcNodePtr[oe] == nid && this.evalGuard(oe, tv)) return true;
          }
        }
      }
      return false;
    }
    if (k == ActivityNodeKind.Merge || k == ActivityNodeKind.Fork || k == ActivityNodeKind.ActivityFinal || k == ActivityNodeKind.FlowFinal) {
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeDstNodePtr[e] == nid && this.edgeTokCountPtr[e] > 0) return true;
      }
      return false;
    }
    if (k == ActivityNodeKind.Join) {
      let inCnt: i32 = 0;
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeDstNodePtr[e] == nid) {
          inCnt += 1;
          if (this.edgeTokCountPtr[e] <= 0) return false;
        }
      }
      return inCnt > 0;
    }
    return false;
  }

  pushEdgeToken(e: i32, isObj: bool, val: f64): void {
    let cnt: i32 = this.edgeTokCountPtr[e];
    if (cnt >= FUML_MAX_TOK_Q) return;
    let off: i32 = e * FUML_MAX_TOK_Q + cnt;
    this.edgeTokIsObjPtr[off] = 1 if isObj else 0;
    this.edgeTokValPtr[off] = val;
    this.edgeTokCountPtr[e] = cnt + 1;
  }

  popEdgeToken(e: i32, outValPtr: ptr<f64>): bool {
    let cnt: i32 = this.edgeTokCountPtr[e];
    if (cnt <= 0) return false;
    let base: i32 = e * FUML_MAX_TOK_Q;
    outValPtr[0] = this.edgeTokValPtr[base];
    for (let i: i32 = 1; i < cnt; i += 1) {
      this.edgeTokIsObjPtr[base + i - 1] = this.edgeTokIsObjPtr[base + i];
      this.edgeTokValPtr[base + i - 1] = this.edgeTokValPtr[base + i];
    }
    this.edgeTokCountPtr[e] = cnt - 1;
    return true;
  }

  saveHistorySnap(): void {
    if (this.histCount >= FUML_MAX_HIST) return;
    let h: i32 = this.histCount;
    this.histStepPtr[h] = this.stepCounter;
    this.histStatusPtr[h] = this.status as i32;
    for (let v: i32 = 0; v < this.numVars; v += 1) {
      this.histVarsPtr[h * this.numVars + v] = this.varsPtr[v];
    }
    for (let n: i32 = 0; n < this.nodeCount; n += 1) {
      this.histNodeToksPtr[h * this.nodeCap + n] = this.nodeTokCountPtr[n];
    }
    for (let e: i32 = 0; e < this.edgeCount; e += 1) {
      this.histEdgeCntsPtr[h * this.edgeCap + e] = this.edgeTokCountPtr[e];
      for (let q: i32 = 0; q < this.edgeTokCountPtr[e]; q += 1) {
        this.histEdgeValsPtr[(h * this.edgeCap + e) * FUML_MAX_TOK_Q + q] = this.edgeTokValPtr[e * FUML_MAX_TOK_Q + q];
      }
    }
    for (let p: i32 = 0; p < this.pinCount; p += 1) {
      this.histPinCntsPtr[h * this.pinCap + p] = this.pinTokCountPtr[p];
    }
    this.histCount += 1;
  }

  export stepBack(): bool {
    if (this.histCount <= 0) return false;
    this.histCount -= 1;
    let h: i32 = this.histCount;
    this.stepCounter = this.histStepPtr[h];
    this.status = FumlStatus.Suspended;
    for (let v: i32 = 0; v < this.numVars; v += 1) {
      this.varsPtr[v] = this.histVarsPtr[h * this.numVars + v];
    }
    for (let n: i32 = 0; n < this.nodeCount; n += 1) {
      this.nodeTokCountPtr[n] = this.histNodeToksPtr[h * this.nodeCap + n];
    }
    for (let e: i32 = 0; e < this.edgeCount; e += 1) {
      this.edgeTokCountPtr[e] = this.histEdgeCntsPtr[h * this.edgeCap + e];
      for (let q: i32 = 0; q < this.edgeTokCountPtr[e]; q += 1) {
        this.edgeTokValPtr[e * FUML_MAX_TOK_Q + q] = this.histEdgeValsPtr[(h * this.edgeCap + e) * FUML_MAX_TOK_Q + q];
      }
    }
    for (let p: i32 = 0; p < this.pinCount; p += 1) {
      this.pinTokCountPtr[p] = this.histPinCntsPtr[h * this.pinCap + p];
    }
    return true;
  }

  fireNode(nid: i32): void {
    let k: ActivityNodeKind = this.nodeKindPtr[nid] as ActivityNodeKind;
    let tmpVal: f64 = 0.0;
    let tmpPtr: ptr<f64> = stdAlloc(8) as ptr<f64>;

    if (k == ActivityNodeKind.Initial) {
      if (this.nodeTokCountPtr[nid] > 0) this.nodeTokCountPtr[nid] -= 1;
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeSrcNodePtr[e] == nid) this.pushEdgeToken(e, false, 0.0);
      }
    } else if (k == ActivityNodeKind.Action) {
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeDstNodePtr[e] == nid && this.edgeKindPtr[e] == (ActivityEdgeKind.Control as i32)) {
          this.popEdgeToken(e, tmpPtr);
        }
      }
      let firstPinVal: f64 = 0.0;
      for (let p: i32 = 0; p < this.pinCount; p += 1) {
        if (this.pinNodePtr[p] == nid && this.pinDirPtr[p] == (PinDirection.Input as i32)) {
          for (let e: i32 = 0; e < this.edgeCount; e += 1) {
            if (this.edgeDstNodePtr[e] == nid && this.edgeDstPinPtr[e] == p && this.popEdgeToken(e, tmpPtr)) {
              firstPinVal = tmpPtr[0];
              break;
            }
          }
        }
      }
      let op: FumlActionOp = this.nodeActionOpPtr[nid] as FumlActionOp;
      let tv: i32 = this.nodeTargetVarPtr[nid];
      let pv: f64 = this.nodeParamValPtr[nid];
      let outPinVal: f64 = firstPinVal;
      if (op == FumlActionOp.SetVar && tv >= 0 && tv < this.numVars) this.varsPtr[tv] = pv;
      else if (op == FumlActionOp.AddVar && tv >= 0 && tv < this.numVars) this.varsPtr[tv] = this.varsPtr[tv] + pv;
      else if (op == FumlActionOp.MulVar && tv >= 0 && tv < this.numVars) this.varsPtr[tv] = this.varsPtr[tv] * pv;
      else if (op == FumlActionOp.EmitPinAdd) outPinVal = firstPinVal + pv;
      else if (op == FumlActionOp.EmitPinVar && tv >= 0 && tv < this.numVars) outPinVal = this.varsPtr[tv];

      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeSrcNodePtr[e] == nid) {
          let isObj: bool = this.edgeKindPtr[e] == (ActivityEdgeKind.Object as i32);
          this.pushEdgeToken(e, isObj, outPinVal if isObj else 0.0);
        }
      }
    } else if (k == ActivityNodeKind.Decision) {
      let got: bool = false;
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeDstNodePtr[e] == nid && this.popEdgeToken(e, tmpPtr)) {
          tmpVal = tmpPtr[0]; got = true; break;
        }
      }
      if (got) {
        for (let oe: i32 = 0; oe < this.edgeCount; oe += 1) {
          if (this.edgeSrcNodePtr[oe] == nid && this.evalGuard(oe, tmpVal)) {
            this.pushEdgeToken(oe, this.edgeKindPtr[oe] == (ActivityEdgeKind.Object as i32), tmpVal);
            break;
          }
        }
      }
    } else if (k == ActivityNodeKind.Merge) {
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeDstNodePtr[e] == nid && this.popEdgeToken(e, tmpPtr)) {
          for (let oe: i32 = 0; oe < this.edgeCount; oe += 1) {
            if (this.edgeSrcNodePtr[oe] == nid) this.pushEdgeToken(oe, false, tmpPtr[0]);
          }
          break;
        }
      }
    } else if (k == ActivityNodeKind.Fork) {
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeDstNodePtr[e] == nid && this.popEdgeToken(e, tmpPtr)) {
          for (let oe: i32 = 0; oe < this.edgeCount; oe += 1) {
            if (this.edgeSrcNodePtr[oe] == nid) this.pushEdgeToken(oe, this.edgeKindPtr[oe] == (ActivityEdgeKind.Object as i32), tmpPtr[0]);
          }
          break;
        }
      }
    } else if (k == ActivityNodeKind.Join) {
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeDstNodePtr[e] == nid) this.popEdgeToken(e, tmpPtr);
      }
      for (let oe: i32 = 0; oe < this.edgeCount; oe += 1) {
        if (this.edgeSrcNodePtr[oe] == nid) this.pushEdgeToken(oe, false, 0.0);
      }
    } else if (k == ActivityNodeKind.ActivityFinal) {
      for (let e: i32 = 0; e < this.edgeCount; e += 1) this.edgeTokCountPtr[e] = 0;
      for (let p: i32 = 0; p < this.pinCount; p += 1) this.pinTokCountPtr[p] = 0;
      for (let n: i32 = 0; n < this.nodeCount; n += 1) this.nodeTokCountPtr[n] = 0;
      this.status = FumlStatus.Completed;
    } else if (k == ActivityNodeKind.FlowFinal) {
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeDstNodePtr[e] == nid && this.popEdgeToken(e, tmpPtr)) break;
      }
    }
  }

  export step(): i32 {
    this.lastFiredCount = 0;
    if (this.isFinished()) return 0;

    this.status = FumlStatus.Running;
    let mark: usize = stdArenaMark();
    let enabled: ptr<i32> = stdAlloc(this.nodeCount * 4) as ptr<i32>;
    let eCnt: i32 = 0;
    for (let n: i32 = 0; n < this.nodeCount; n += 1) {
      if (this.isNodeEnabled(n)) {
        enabled[eCnt] = n;
        eCnt += 1;
      }
    }
    if (eCnt == 0) {
      this.status = FumlStatus.Completed if this.countActiveTokens() == 0 else FumlStatus.Suspended;
      stdArenaReset(mark);
      return 0;
    }

    this.saveHistorySnap();
    let fired: i32 = 0;
    for (let i: i32 = 0; i < eCnt; i += 1) {
      let nid: i32 = enabled[i];
      if (!this.isNodeEnabled(nid)) continue;
      this.fireNode(nid);
      fired += 1;
      if (this.isFinished()) break;
    }
    this.stepCounter += 1;
    this.lastFiredCount = fired;
    if (this.countActiveTokens() == 0 && !this.isFinished()) {
      this.status = FumlStatus.Completed;
    }
    stdArenaReset(mark);
    return fired;
  }

  export run(maxSteps: i32): i32 {
    let steps: i32 = 0;
    while (!this.isFinished() && steps < maxSteps) {
      let f: i32 = this.step();
      if (f == 0) break;
      steps += 1;
    }
    return this.stepCounter;
  }
}

// ============================================================================
// 4. Run-to-Completion (RTC) Hierarchical State Machine
// ============================================================================

export enum RtcStateKind {
  Initial = 0,
  Simple = 1,
  Composite = 2,
  Final = 3,
}

export enum RtcActionOp {
  None = 0,
  SetVar = 1,
  AddVar = 2,
}

export enum RtcGuardOp {
  Always = 0,
  VarLt = 1,
  VarLe = 2,
  VarEq = 3,
  VarGe = 4,
  VarGt = 5,
}

const RTC_MAX_HIST: i32 = 64;
const RTC_MAX_QUEUE: i32 = 64;

export struct RtcStateMachine {
  numVars: i32;
  varsPtr: ptr<f64>;

  // States SoA
  stateCount: i32;
  stateCap: i32;
  stateKindPtr: ptr<i32>;
  parentPtr: ptr<i32>;
  activeMaskPtr: ptr<u8>;
  entryOpPtr: ptr<i32>;
  entryVarPtr: ptr<i32>;
  entryValPtr: ptr<f64>;
  exitOpPtr: ptr<i32>;
  exitVarPtr: ptr<i32>;
  exitValPtr: ptr<f64>;

  // Transitions SoA
  transCount: i32;
  transCap: i32;
  trSrcPtr: ptr<i32>;
  trDstPtr: ptr<i32>;
  trTriggerPtr: ptr<i32>; // -1 = completion transition
  trGuardOpPtr: ptr<i32>;
  trGuardVarPtr: ptr<i32>;
  trGuardValPtr: ptr<f64>;
  trEffectOpPtr: ptr<i32>;
  trEffectVarPtr: ptr<i32>;
  trEffectValPtr: ptr<f64>;

  // Event FIFO queue
  queuePtr: ptr<i32>;
  qHead: i32;
  qTail: i32;
  qLen: i32;

  // Reversible history
  histCount: i32;
  histStepPtr: ptr<i32>;
  histActivePtr: ptr<u8>; // RTC_MAX_HIST * stateCap
  histVarsPtr: ptr<f64>;  // RTC_MAX_HIST * numVars
  histEventPtr: ptr<i32>;

  stepCounter: i32;
  isTerminated: bool;
  lastFiredTrans: i32;

  export create(numVars: i32): ptr<RtcStateMachine> {
    let nv: i32 = numVars if numVars > 0 else 1;
    let sm: ptr<RtcStateMachine> = stdAlloc(sizeof(RtcStateMachine) as i32) as ptr<RtcStateMachine>;
    sm.numVars = nv;
    sm.varsPtr = stdAlloc(nv * 8) as ptr<f64>;
    for (let i: i32 = 0; i < nv; i += 1) sm.varsPtr[i] = 0.0;

    sm.stateCount = 0; sm.stateCap = 32;
    sm.stateKindPtr = stdAlloc(sm.stateCap * 4) as ptr<i32>;
    sm.parentPtr = stdAlloc(sm.stateCap * 4) as ptr<i32>;
    sm.activeMaskPtr = stdAlloc(sm.stateCap) as ptr<u8>;
    sm.entryOpPtr = stdAlloc(sm.stateCap * 4) as ptr<i32>;
    sm.entryVarPtr = stdAlloc(sm.stateCap * 4) as ptr<i32>;
    sm.entryValPtr = stdAlloc(sm.stateCap * 8) as ptr<f64>;
    sm.exitOpPtr = stdAlloc(sm.stateCap * 4) as ptr<i32>;
    sm.exitVarPtr = stdAlloc(sm.stateCap * 4) as ptr<i32>;
    sm.exitValPtr = stdAlloc(sm.stateCap * 8) as ptr<f64>;

    sm.transCount = 0; sm.transCap = 64;
    sm.trSrcPtr = stdAlloc(sm.transCap * 4) as ptr<i32>;
    sm.trDstPtr = stdAlloc(sm.transCap * 4) as ptr<i32>;
    sm.trTriggerPtr = stdAlloc(sm.transCap * 4) as ptr<i32>;
    sm.trGuardOpPtr = stdAlloc(sm.transCap * 4) as ptr<i32>;
    sm.trGuardVarPtr = stdAlloc(sm.transCap * 4) as ptr<i32>;
    sm.trGuardValPtr = stdAlloc(sm.transCap * 8) as ptr<f64>;
    sm.trEffectOpPtr = stdAlloc(sm.transCap * 4) as ptr<i32>;
    sm.trEffectVarPtr = stdAlloc(sm.transCap * 4) as ptr<i32>;
    sm.trEffectValPtr = stdAlloc(sm.transCap * 8) as ptr<f64>;

    sm.queuePtr = stdAlloc(RTC_MAX_QUEUE * 4) as ptr<i32>;
    sm.qHead = 0; sm.qTail = 0; sm.qLen = 0;

    sm.histCount = 0;
    sm.histStepPtr = stdAlloc(RTC_MAX_HIST * 4) as ptr<i32>;
    sm.histActivePtr = stdAlloc(RTC_MAX_HIST * sm.stateCap) as ptr<u8>;
    sm.histVarsPtr = stdAlloc(RTC_MAX_HIST * nv * 8) as ptr<f64>;
    sm.histEventPtr = stdAlloc(RTC_MAX_HIST * 4) as ptr<i32>;

    sm.stepCounter = 0;
    sm.isTerminated = false;
    sm.lastFiredTrans = -1;
    return sm;
  }

  export addState(kind: RtcStateKind, parent: RtcStateId): RtcStateId {
    let id: i32 = this.stateCount;
    if (id >= this.stateCap) return -1 as RtcStateId;
    this.stateKindPtr[id] = kind as i32;
    this.parentPtr[id] = parent as i32;
    this.activeMaskPtr[id] = 0;
    this.entryOpPtr[id] = 0; this.entryVarPtr[id] = 0; this.entryValPtr[id] = 0.0;
    this.exitOpPtr[id] = 0; this.exitVarPtr[id] = 0; this.exitValPtr[id] = 0.0;
    this.stateCount += 1;
    return id as RtcStateId;
  }

  export setStateEntryAction(s: RtcStateId, op: RtcActionOp, varIdx: i32, val: f64): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < this.stateCount) {
      this.entryOpPtr[si] = op as i32; this.entryVarPtr[si] = varIdx; this.entryValPtr[si] = val;
    }
  }

  export setStateExitAction(s: RtcStateId, op: RtcActionOp, varIdx: i32, val: f64): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < this.stateCount) {
      this.exitOpPtr[si] = op as i32; this.exitVarPtr[si] = varIdx; this.exitValPtr[si] = val;
    }
  }

  export addTransition(
    src: RtcStateId,
    dst: RtcStateId,
    trigger: RtcEventId,
    guardOp: RtcGuardOp,
    guardVar: i32,
    guardVal: f64,
    effectOp: RtcActionOp,
    effectVar: i32,
    effectVal: f64,
  ): RtcTransId {
    let id: i32 = this.transCount;
    if (id >= this.transCap) return -1 as RtcTransId;
    this.trSrcPtr[id] = src as i32;
    this.trDstPtr[id] = dst as i32;
    this.trTriggerPtr[id] = trigger as i32;
    this.trGuardOpPtr[id] = guardOp as i32;
    this.trGuardVarPtr[id] = guardVar;
    this.trGuardValPtr[id] = guardVal;
    this.trEffectOpPtr[id] = effectOp as i32;
    this.trEffectVarPtr[id] = effectVar;
    this.trEffectValPtr[id] = effectVal;
    this.transCount += 1;
    return id as RtcTransId;
  }

  export postEvent(ev: RtcEventId): void {
    if (this.qLen >= RTC_MAX_QUEUE) return;
    this.queuePtr[this.qTail] = ev as i32;
    this.qTail = (this.qTail + 1) % RTC_MAX_QUEUE;
    this.qLen += 1;
  }

  export isStateActive(s: RtcStateId): bool {
    let si: i32 = s as i32;
    if (si < 0 || si >= this.stateCount) return false;
    return this.activeMaskPtr[si] != 0;
  }

  export getVar(idx: i32): f64 {
    if (idx >= 0 && idx < this.numVars) return this.varsPtr[idx];
    return 0.0;
  }

  export isFinished(): bool {
    if (this.isTerminated) return true;
    for (let s: i32 = 0; s < this.stateCount; s += 1) {
      if (this.activeMaskPtr[s] != 0 && this.stateKindPtr[s] == (RtcStateKind.Final as i32)) return true;
    }
    return false;
  }

  getDepth(s: i32): i32 {
    let d: i32 = 0;
    let cur: i32 = this.parentPtr[s];
    while (cur >= 0 && d < this.stateCount) {
      d += 1;
      cur = this.parentPtr[cur];
    }
    return d;
  }

  export findLca(s1: RtcStateId, s2: RtcStateId): RtcStateId {
    let p1: i32 = s1 as i32;
    let p2: i32 = s2 as i32;
    if (p1 < 0 || p2 < 0) return -1 as RtcStateId;
    let cur1: i32 = this.parentPtr[p1];
    while (cur1 >= 0) {
      let cur2: i32 = this.parentPtr[p2];
      while (cur2 >= 0) {
        if (cur1 == cur2) return cur1 as RtcStateId;
        cur2 = this.parentPtr[cur2];
      }
      cur1 = this.parentPtr[cur1];
    }
    return -1 as RtcStateId;
  }

  execAction(op: RtcActionOp, varIdx: i32, val: f64): void {
    if (varIdx < 0 || varIdx >= this.numVars) return;
    if (op == RtcActionOp.SetVar) this.varsPtr[varIdx] = val;
    else if (op == RtcActionOp.AddVar) this.varsPtr[varIdx] = this.varsPtr[varIdx] + val;
  }

  evalGuard(tid: i32): bool {
    let op: RtcGuardOp = this.trGuardOpPtr[tid] as RtcGuardOp;
    let gv: i32 = this.trGuardVarPtr[tid];
    let c: f64 = this.trGuardValPtr[tid];
    let v: f64 = this.varsPtr[gv] if (gv >= 0 && gv < this.numVars) else 0.0;
    switch (op) {
      Always => { return true; },
      VarLt => { return v < c; },
      VarLe => { return v <= c; },
      VarEq => { return fabs(v - c) < 1.0e-9; },
      VarGe => { return v >= c; },
      VarGt => { return v > c; },
      _ => { return true; }
    }
  }

  fireTransition(tid: i32): void {
    let src: i32 = this.trSrcPtr[tid];
    let dst: i32 = this.trDstPtr[tid];
    let lca: i32 = this.findLca(src as RtcStateId, dst as RtcStateId) as i32;

    let mark: usize = stdArenaMark();
    let list: ptr<i32> = stdAlloc(this.stateCount * 4) as ptr<i32>;
    let depths: ptr<i32> = stdAlloc(this.stateCount * 4) as ptr<i32>;

    // 1. Collect active states up to LCA & exit innermost first
    let exitCnt: i32 = 0;
    for (let s: i32 = 0; s < this.stateCount; s += 1) {
      if (this.activeMaskPtr[s] == 0) continue;
      let cur: i32 = s;
      while (cur >= 0 && cur != lca) {
        let seen: bool = false;
        for (let k: i32 = 0; k < exitCnt; k += 1) { if (list[k] == cur) { seen = true; break; } }
        if (!seen) {
          list[exitCnt] = cur;
          depths[exitCnt] = this.getDepth(cur);
          exitCnt += 1;
        }
        cur = this.parentPtr[cur];
      }
    }
    // Sort exit descending by depth
    for (let i: i32 = 0; i < exitCnt; i += 1) {
      for (let j: i32 = i + 1; j < exitCnt; j += 1) {
        if (depths[j] > depths[i]) {
          let td: i32 = depths[i]; depths[i] = depths[j]; depths[j] = td;
          let ts: i32 = list[i]; list[i] = list[j]; list[j] = ts;
        }
      }
    }
    for (let i: i32 = 0; i < exitCnt; i += 1) {
      let sid: i32 = list[i];
      this.execAction(this.exitOpPtr[sid] as RtcActionOp, this.exitVarPtr[sid], this.exitValPtr[sid]);
      this.activeMaskPtr[sid] = 0;
    }

    // 2. Execute transition effect
    this.execAction(this.trEffectOpPtr[tid] as RtcActionOp, this.trEffectVarPtr[tid], this.trEffectValPtr[tid]);

    // 3. Enter states from LCA down to dst (ancestors first)
    let enterCnt: i32 = 0;
    let curE: i32 = dst;
    while (curE >= 0 && curE != lca) {
      list[enterCnt] = curE;
      depths[enterCnt] = this.getDepth(curE);
      enterCnt += 1;
      curE = this.parentPtr[curE];
    }
    for (let i: i32 = 0; i < enterCnt; i += 1) {
      for (let j: i32 = i + 1; j < enterCnt; j += 1) {
        if (depths[j] < depths[i]) {
          let td: i32 = depths[i]; depths[i] = depths[j]; depths[j] = td;
          let ts: i32 = list[i]; list[i] = list[j]; list[j] = ts;
        }
      }
    }
    for (let i: i32 = 0; i < enterCnt; i += 1) {
      let sid: i32 = list[i];
      this.execAction(this.entryOpPtr[sid] as RtcActionOp, this.entryVarPtr[sid], this.entryValPtr[sid]);
      this.activeMaskPtr[sid] = 1;
    }

    // 4. If dst is Composite, enter child Initial state & fire its initial transition
    if (this.stateKindPtr[dst] == (RtcStateKind.Composite as i32)) {
      for (let s: i32 = 0; s < this.stateCount; s += 1) {
        if (this.parentPtr[s] == dst && this.stateKindPtr[s] == (RtcStateKind.Initial as i32)) {
          this.activeMaskPtr[s] = 1;
          for (let t: i32 = 0; t < this.transCount; t += 1) {
            if (this.trSrcPtr[t] == s) {
              this.fireTransition(t);
              break;
            }
          }
          break;
        }
      }
    }
    stdArenaReset(mark);
  }

  export init(): void {
    for (let s: i32 = 0; s < this.stateCount; s += 1) this.activeMaskPtr[s] = 0;
    this.qHead = 0; this.qTail = 0; this.qLen = 0;
    this.histCount = 0;
    this.stepCounter = 0;
    this.isTerminated = false;
    this.lastFiredTrans = -1;

    for (let s: i32 = 0; s < this.stateCount; s += 1) {
      if (this.stateKindPtr[s] == (RtcStateKind.Initial as i32) && this.parentPtr[s] < 0) {
        this.activeMaskPtr[s] = 1;
        for (let t: i32 = 0; t < this.transCount; t += 1) {
          if (this.trSrcPtr[t] == s) {
            this.fireTransition(t);
            break;
          }
        }
        break;
      }
    }
  }

  export step(): bool {
    this.lastFiredTrans = -1;
    if (this.isFinished()) return false;

    let chosenTid: i32 = -1;
    let dispatchedEv: i32 = -1;

    // 1. Completion transitions (trigger < 0) from innermost active states
    let bestDepth: i32 = -1;
    for (let s: i32 = 0; s < this.stateCount; s += 1) {
      if (this.activeMaskPtr[s] == 0) continue;
      let d: i32 = this.getDepth(s);
      for (let t: i32 = 0; t < this.transCount; t += 1) {
        if (this.trSrcPtr[t] == s && this.trTriggerPtr[t] < 0 && this.evalGuard(t)) {
          if (d > bestDepth) { bestDepth = d; chosenTid = t; }
        }
      }
    }

    // 2. Otherwise dequeue next event
    if (chosenTid < 0 && this.qLen > 0) {
      dispatchedEv = this.queuePtr[this.qHead];
      this.qHead = (this.qHead + 1) % RTC_MAX_QUEUE;
      this.qLen -= 1;

      bestDepth = -1;
      for (let s: i32 = 0; s < this.stateCount; s += 1) {
        if (this.activeMaskPtr[s] == 0) continue;
        let d: i32 = this.getDepth(s);
        for (let t: i32 = 0; t < this.transCount; t += 1) {
          if (this.trSrcPtr[t] == s && this.trTriggerPtr[t] == dispatchedEv && this.evalGuard(t)) {
            if (d > bestDepth) { bestDepth = d; chosenTid = t; }
          }
        }
      }
    }

    if (chosenTid < 0) return false;

    // Save history snapshot
    if (this.histCount < RTC_MAX_HIST) {
      let h: i32 = this.histCount;
      this.histStepPtr[h] = this.stepCounter;
      this.histEventPtr[h] = dispatchedEv;
      for (let s: i32 = 0; s < this.stateCount; s += 1) {
        this.histActivePtr[h * this.stateCap + s] = this.activeMaskPtr[s];
      }
      for (let v: i32 = 0; v < this.numVars; v += 1) {
        this.histVarsPtr[h * this.numVars + v] = this.varsPtr[v];
      }
      this.histCount += 1;
    }

    this.fireTransition(chosenTid);
    this.stepCounter += 1;
    this.lastFiredTrans = chosenTid;
    return true;
  }

  export stepBack(): bool {
    if (this.histCount <= 0) return false;
    this.histCount -= 1;
    let h: i32 = this.histCount;
    this.stepCounter = this.histStepPtr[h];
    for (let s: i32 = 0; s < this.stateCount; s += 1) {
      this.activeMaskPtr[s] = this.histActivePtr[h * this.stateCap + s];
    }
    for (let v: i32 = 0; v < this.numVars; v += 1) {
      this.varsPtr[v] = this.histVarsPtr[h * this.numVars + v];
    }
    let ev: i32 = this.histEventPtr[h];
    if (ev >= 0 && this.qLen < RTC_MAX_QUEUE) {
      this.qHead = (this.qHead - 1 + RTC_MAX_QUEUE) % RTC_MAX_QUEUE;
      this.queuePtr[this.qHead] = ev;
      this.qLen += 1;
    }
    this.isTerminated = false;
    return true;
  }

  export run(maxCycles: i32): i32 {
    let cycles: i32 = 0;
    while (!this.isFinished() && cycles < maxCycles) {
      if (!this.step()) break;
      cycles += 1;
    }
    return cycles;
  }
}
