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

  export fn create(numStates: i32, maxEnvMoves: i32, numAssumps: i32, numGoals: i32): ptr<Gr1GameSpec> {
    let n: i32 = numStates > 0 ? numStates : 1;
    let me: i32 = maxEnvMoves > 0 ? maxEnvMoves : 1;
    let na: i32 = numAssumps > 0 ? numAssumps : 1;
    let ng: i32 = numGoals > 0 ? numGoals : 1;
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

  export fn setInitial(self: ptr<Gr1GameSpec>, q: Gr1StateId): void {
    let qi: i32 = q as i32;
    if (qi >= 0 && qi < self.numStates) self.initMaskPtr[qi] = 1;
  }

  export fn setSafe(self: ptr<Gr1GameSpec>, q: Gr1StateId, safe: bool): void {
    let qi: i32 = q as i32;
    if (qi >= 0 && qi < self.numStates) self.safeMaskPtr[qi] = safe ? 1 : 0;
  }

  export fn addMove(self: ptr<Gr1GameSpec>, q: Gr1StateId, envMoveIdx: i32, nextQ: Gr1StateId): void {
    let qi: i32 = q as i32;
    let nq: i32 = nextQ as i32;
    if (qi < 0 || qi >= self.numStates || envMoveIdx < 0 || envMoveIdx >= self.maxEnvMoves || nq < 0 || nq >= self.numStates) return;
    if (envMoveIdx + 1 > self.envCountPtr[qi]) self.envCountPtr[qi] = envMoveIdx + 1;
    self.transMaskPtr[(qi * self.maxEnvMoves + envMoveIdx) * self.numStates + nq] = 1;
  }

  export fn addEnvJustice(self: ptr<Gr1GameSpec>, assumpIdx: i32, q: Gr1StateId): void {
    let qi: i32 = q as i32;
    if (assumpIdx >= 0 && assumpIdx < self.numAssumps && qi >= 0 && qi < self.numStates) {
      self.envJusticePtr[assumpIdx * self.numStates + qi] = 1;
    }
  }

  export fn addSysJustice(self: ptr<Gr1GameSpec>, goalIdx: Gr1GoalId, q: Gr1StateId): void {
    let gi: i32 = goalIdx as i32;
    let qi: i32 = q as i32;
    if (gi >= 0 && gi < self.numGoals && qi >= 0 && qi < self.numStates) {
      self.sysJusticePtr[gi * self.numStates + qi] = 1;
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

  export fn getAction(self: ptr<Gr1SynthesisResult>, goalIdx: Gr1GoalId, q: Gr1StateId, envMove: i32): i32 {
    let gi: i32 = goalIdx as i32;
    let qi: i32 = q as i32;
    if (gi < 0 || gi >= self.numGoals || qi < 0 || qi >= self.numStates || envMove < 0 || envMove >= self.maxEnvMoves) return -1;
    return self.strategyPtr[(gi * self.numStates + qi) * self.maxEnvMoves + envMove];
  }

  export fn isWinningState(self: ptr<Gr1SynthesisResult>, q: Gr1StateId): bool {
    let qi: i32 = q as i32;
    if (qi < 0 || qi >= self.numStates) return false;
    return self.winMaskPtr[qi] != 0;
  }
}

@no_gc
fn gr1Cpre(spec: ptr<Gr1GameSpec>, target: ptr<u8>, out: ptr<u8>): void {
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
fn gr1MasksEqual(a: ptr<u8>, b: ptr<u8>, n: i32): bool {
  for (let i: i32 = 0; i < n; i += 1) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

export struct Gr1Synthesizer {
  pool: ptr<ScratchPool>;

  export fn create(): ptr<Gr1Synthesizer> {
    let s: ptr<Gr1Synthesizer> = stdAlloc(sizeof(Gr1Synthesizer) as i32) as ptr<Gr1Synthesizer>;
    s.pool = scratchPoolNew(16384);
    return s;
  }

  export fn synthesize(self: ptr<Gr1Synthesizer>, spec: ptr<Gr1GameSpec>): ptr<Gr1SynthesisResult> {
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

    with (scratchScope(self.pool)) {
      // Ensure non-empty justice masks fallback to all states if user added none
      let sysJ: ptr<u8> = self.pool.allocU8(ng * n);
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
      let envJ: ptr<u8> = self.pool.allocU8(na * n);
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

      let Z: ptr<u8> = self.pool.allocU8(n);
      let Zprev: ptr<u8> = self.pool.allocU8(n);
      let cpreZ: ptr<u8> = self.pool.allocU8(n);
      let startSet: ptr<u8> = self.pool.allocU8(n);
      let Y: ptr<u8> = self.pool.allocU8(n);
      let Yprev: ptr<u8> = self.pool.allocU8(n);
      let cpreY: ptr<u8> = self.pool.allocU8(n);
      let nextY: ptr<u8> = self.pool.allocU8(n);
      let X: ptr<u8> = self.pool.allocU8(n);
      let Xprev: ptr<u8> = self.pool.allocU8(n);
      let cpreX: ptr<u8> = self.pool.allocU8(n);

      // Rank table: yRanks[g][q] = earliest Y-iteration rank where q enters Y (or maxRank)
      let maxRanks: i32 = n + 4;
      let yRankMatrix: ptr<i32> = self.pool.allocI32(ng * n);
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
            startSet[q] = (sysJ[j * n + q] != 0 && cpreZ[q] != 0) ? 1 : 0;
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
                  X[q] = (Z[q] != 0 && (inStartOrY || stayAvoiding)) ? 1 : 0;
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
            Z[q] = (Z[q] != 0 && Y[q] != 0) ? 1 : 0;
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

export fn emitGr1ToModelica(blockName: ptr<u8>, res: ptr<Gr1SynthesisResult>): ptr<StdBuf> {
  let bPtr: usize = stdBufNew(1024);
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
    stdBufStr(bPtr, g == 0 ? ("    if goalIdx == " as ptr<u8>) : ("    elseif goalIdx == " as ptr<u8>));
    stdBufI32(bPtr, g);
    stdBufStr(bPtr, " then\n" as ptr<u8>);
    let firstState: bool = true;
    for (let q: i32 = 0; q < res.numStates; q += 1) {
      let ec: i32 = res.envCountPtr[q];
      if (res.winMaskPtr[q] == 0 || ec <= 0) continue;
      stdBufStr(bPtr, firstState ? ("      if pre(state) == " as ptr<u8>) : ("      elseif pre(state) == " as ptr<u8>));
      firstState = false;
      stdBufI32(bPtr, q);
      stdBufStr(bPtr, " then\n" as ptr<u8>);
      for (let e: i32 = 0; e < ec; e += 1) {
        let act: i32 = res.getAction(g as Gr1GoalId, q as Gr1StateId, e);
        stdBufStr(bPtr, e == 0 ? ("        if envMove == " as ptr<u8>) : ("        elseif envMove == " as ptr<u8>));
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

export fn emitGr1ToPlcOpenSt(fbName: ptr<u8>, res: ptr<Gr1SynthesisResult>): ptr<StdBuf> {
  let bPtr: usize = stdBufNew(1024);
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

export fn emitGr1ToAutosarC(runnableName: ptr<u8>, res: ptr<Gr1SynthesisResult>): ptr<StdBuf> {
  let bPtr: usize = stdBufNew(1024);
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

  export fn create(numVars: i32): ptr<FumlEngine> {
    let nv: i32 = numVars > 0 ? numVars : 1;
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

  export fn addNode(
    self: ptr<FumlEngine>,
    kind: ActivityNodeKind,
    actionOp: FumlActionOp,
    targetVar: i32,
    paramVal: f64,
  ): FumlNodeId {
    let id: i32 = self.nodeCount;
    if (id >= self.nodeCap) return -1 as FumlNodeId;
    self.nodeKindPtr[id] = kind as i32;
    self.nodeActionOpPtr[id] = actionOp as i32;
    self.nodeTargetVarPtr[id] = targetVar;
    self.nodeParamValPtr[id] = paramVal;
    self.nodeTokCountPtr[id] = 0;
    self.nodeCount += 1;
    return id as FumlNodeId;
  }

  export fn addPin(self: ptr<FumlEngine>, nodeId: FumlNodeId, dir: PinDirection): FumlPinId {
    let id: i32 = self.pinCount;
    if (id >= self.pinCap) return -1 as FumlPinId;
    self.pinNodePtr[id] = nodeId as i32;
    self.pinDirPtr[id] = dir as i32;
    self.pinTokCountPtr[id] = 0;
    self.pinCount += 1;
    return id as FumlPinId;
  }

  export fn addEdge(
    self: ptr<FumlEngine>,
    src: FumlNodeId,
    dst: FumlNodeId,
    kind: ActivityEdgeKind,
    srcPin: FumlPinId,
    dstPin: FumlPinId,
    guardOp: FumlGuardOp,
    guardVar: i32,
    guardVal: f64,
  ): FumlEdgeId {
    let id: i32 = self.edgeCount;
    if (id >= self.edgeCap) return -1 as FumlEdgeId;
    self.edgeKindPtr[id] = kind as i32;
    self.edgeSrcNodePtr[id] = src as i32;
    self.edgeDstNodePtr[id] = dst as i32;
    self.edgeSrcPinPtr[id] = srcPin as i32;
    self.edgeDstPinPtr[id] = dstPin as i32;
    self.edgeGuardOpPtr[id] = guardOp as i32;
    self.edgeGuardVarPtr[id] = guardVar;
    self.edgeGuardValPtr[id] = guardVal;
    self.edgeTokCountPtr[id] = 0;
    self.edgeCount += 1;
    return id as FumlEdgeId;
  }

  export fn setVar(self: ptr<FumlEngine>, idx: i32, val: f64): void {
    if (idx >= 0 && idx < self.numVars) self.varsPtr[idx] = val;
  }

  export fn getVar(self: ptr<FumlEngine>, idx: i32): f64 {
    if (idx >= 0 && idx < self.numVars) return self.varsPtr[idx];
    return 0.0;
  }

  export fn init(self: ptr<FumlEngine>): void {
    for (let i: i32 = 0; i < self.edgeCount; i += 1) self.edgeTokCountPtr[i] = 0;
    for (let i: i32 = 0; i < self.pinCount; i += 1) self.pinTokCountPtr[i] = 0;
    for (let i: i32 = 0; i < self.nodeCount; i += 1) {
      self.nodeTokCountPtr[i] = (self.nodeKindPtr[i] == (ActivityNodeKind.Initial as i32)) ? 1 : 0;
    }
    self.histCount = 0;
    self.stepCounter = 0;
    self.status = FumlStatus.Ready;
    self.lastFiredCount = 0;
  }

  export fn countActiveTokens(self: ptr<FumlEngine>): i32 {
    let tot: i32 = 0;
    for (let i: i32 = 0; i < self.edgeCount; i += 1) tot += self.edgeTokCountPtr[i];
    for (let i: i32 = 0; i < self.pinCount; i += 1) tot += self.pinTokCountPtr[i];
    for (let i: i32 = 0; i < self.nodeCount; i += 1) tot += self.nodeTokCountPtr[i];
    return tot;
  }

  export fn isFinished(self: ptr<FumlEngine>): bool {
    return self.status == FumlStatus.Completed || self.status == FumlStatus.Terminated;
  }

  fn evalGuard(self: ptr<FumlEngine>, edgeIdx: i32, tokVal: f64): bool {
    let op: FumlGuardOp = self.edgeGuardOpPtr[edgeIdx] as FumlGuardOp;
    let gv: i32 = self.edgeGuardVarPtr[edgeIdx];
    let c: f64 = self.edgeGuardValPtr[edgeIdx];
    let v: f64 = (gv >= 0 && gv < self.numVars) ? self.varsPtr[gv] : 0.0;
    match (op) {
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

  fn isNodeEnabled(self: ptr<FumlEngine>, nid: i32): bool {
    let k: ActivityNodeKind = self.nodeKindPtr[nid] as ActivityNodeKind;
    if (k == ActivityNodeKind.Initial) {
      return self.nodeTokCountPtr[nid] > 0;
    }
    if (k == ActivityNodeKind.Action) {
      let ctrlCount: i32 = 0;
      for (let e: i32 = 0; e < self.edgeCount; e += 1) {
        if (self.edgeDstNodePtr[e] == nid && self.edgeKindPtr[e] == (ActivityEdgeKind.Control as i32)) {
          ctrlCount += 1;
          if (self.edgeTokCountPtr[e] <= 0) return false;
        }
      }
      let inPinCount: i32 = 0;
      for (let p: i32 = 0; p < self.pinCount; p += 1) {
        if (self.pinNodePtr[p] == nid && self.pinDirPtr[p] == (PinDirection.Input as i32)) {
          inPinCount += 1;
          if (self.pinTokCountPtr[p] <= 0) {
            let hasEdgeTok: bool = false;
            let hasPinEdge: bool = false;
            for (let e: i32 = 0; e < self.edgeCount; e += 1) {
              if (self.edgeDstNodePtr[e] == nid && self.edgeDstPinPtr[e] == p) {
                hasPinEdge = true;
                if (self.edgeTokCountPtr[e] > 0) { hasEdgeTok = true; break; }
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
      for (let e: i32 = 0; e < self.edgeCount; e += 1) {
        if (self.edgeDstNodePtr[e] == nid && self.edgeTokCountPtr[e] > 0) {
          let tv: f64 = self.edgeTokValPtr[e * FUML_MAX_TOK_Q];
          for (let oe: i32 = 0; oe < self.edgeCount; oe += 1) {
            if (self.edgeSrcNodePtr[oe] == nid && self.evalGuard(oe, tv)) return true;
          }
        }
      }
      return false;
    }
    if (k == ActivityNodeKind.Merge || k == ActivityNodeKind.Fork || k == ActivityNodeKind.ActivityFinal || k == ActivityNodeKind.FlowFinal) {
      for (let e: i32 = 0; e < self.edgeCount; e += 1) {
        if (self.edgeDstNodePtr[e] == nid && self.edgeTokCountPtr[e] > 0) return true;
      }
      return false;
    }
    if (k == ActivityNodeKind.Join) {
      let inCnt: i32 = 0;
      for (let e: i32 = 0; e < self.edgeCount; e += 1) {
        if (self.edgeDstNodePtr[e] == nid) {
          inCnt += 1;
          if (self.edgeTokCountPtr[e] <= 0) return false;
        }
      }
      return inCnt > 0;
    }
    return false;
  }

  fn pushEdgeToken(self: ptr<FumlEngine>, e: i32, isObj: bool, val: f64): void {
    let cnt: i32 = self.edgeTokCountPtr[e];
    if (cnt >= FUML_MAX_TOK_Q) return;
    let off: i32 = e * FUML_MAX_TOK_Q + cnt;
    self.edgeTokIsObjPtr[off] = isObj ? 1 : 0;
    self.edgeTokValPtr[off] = val;
    self.edgeTokCountPtr[e] = cnt + 1;
  }

  fn popEdgeToken(self: ptr<FumlEngine>, e: i32, outValPtr: ptr<f64>): bool {
    let cnt: i32 = self.edgeTokCountPtr[e];
    if (cnt <= 0) return false;
    let base: i32 = e * FUML_MAX_TOK_Q;
    outValPtr[0] = self.edgeTokValPtr[base];
    for (let i: i32 = 1; i < cnt; i += 1) {
      self.edgeTokIsObjPtr[base + i - 1] = self.edgeTokIsObjPtr[base + i];
      self.edgeTokValPtr[base + i - 1] = self.edgeTokValPtr[base + i];
    }
    self.edgeTokCountPtr[e] = cnt - 1;
    return true;
  }

  fn saveHistorySnap(self: ptr<FumlEngine>): void {
    if (self.histCount >= FUML_MAX_HIST) return;
    let h: i32 = self.histCount;
    self.histStepPtr[h] = self.stepCounter;
    self.histStatusPtr[h] = self.status as i32;
    for (let v: i32 = 0; v < self.numVars; v += 1) {
      self.histVarsPtr[h * self.numVars + v] = self.varsPtr[v];
    }
    for (let n: i32 = 0; n < self.nodeCount; n += 1) {
      self.histNodeToksPtr[h * self.nodeCap + n] = self.nodeTokCountPtr[n];
    }
    for (let e: i32 = 0; e < self.edgeCount; e += 1) {
      self.histEdgeCntsPtr[h * self.edgeCap + e] = self.edgeTokCountPtr[e];
      for (let q: i32 = 0; q < self.edgeTokCountPtr[e]; q += 1) {
        self.histEdgeValsPtr[(h * self.edgeCap + e) * FUML_MAX_TOK_Q + q] = self.edgeTokValPtr[e * FUML_MAX_TOK_Q + q];
      }
    }
    for (let p: i32 = 0; p < self.pinCount; p += 1) {
      self.histPinCntsPtr[h * self.pinCap + p] = self.pinTokCountPtr[p];
    }
    self.histCount += 1;
  }

  export fn stepBack(self: ptr<FumlEngine>): bool {
    if (self.histCount <= 0) return false;
    self.histCount -= 1;
    let h: i32 = self.histCount;
    self.stepCounter = self.histStepPtr[h];
    self.status = FumlStatus.Suspended;
    for (let v: i32 = 0; v < self.numVars; v += 1) {
      self.varsPtr[v] = self.histVarsPtr[h * self.numVars + v];
    }
    for (let n: i32 = 0; n < self.nodeCount; n += 1) {
      self.nodeTokCountPtr[n] = self.histNodeToksPtr[h * self.nodeCap + n];
    }
    for (let e: i32 = 0; e < self.edgeCount; e += 1) {
      self.edgeTokCountPtr[e] = self.histEdgeCntsPtr[h * self.edgeCap + e];
      for (let q: i32 = 0; q < self.edgeTokCountPtr[e]; q += 1) {
        self.edgeTokValPtr[e * FUML_MAX_TOK_Q + q] = self.histEdgeValsPtr[(h * self.edgeCap + e) * FUML_MAX_TOK_Q + q];
      }
    }
    for (let p: i32 = 0; p < self.pinCount; p += 1) {
      self.pinTokCountPtr[p] = self.histPinCntsPtr[h * self.pinCap + p];
    }
    return true;
  }

  fn fireNode(self: ptr<FumlEngine>, nid: i32): void {
    let k: ActivityNodeKind = self.nodeKindPtr[nid] as ActivityNodeKind;
    let tmpVal: f64 = 0.0;
    let tmpPtr: ptr<f64> = stdAlloc(8) as ptr<f64>;

    if (k == ActivityNodeKind.Initial) {
      if (self.nodeTokCountPtr[nid] > 0) self.nodeTokCountPtr[nid] -= 1;
      for (let e: i32 = 0; e < self.edgeCount; e += 1) {
        if (self.edgeSrcNodePtr[e] == nid) self.pushEdgeToken(e, false, 0.0);
      }
    } else if (k == ActivityNodeKind.Action) {
      for (let e: i32 = 0; e < self.edgeCount; e += 1) {
        if (self.edgeDstNodePtr[e] == nid && self.edgeKindPtr[e] == (ActivityEdgeKind.Control as i32)) {
          self.popEdgeToken(e, tmpPtr);
        }
      }
      let firstPinVal: f64 = 0.0;
      for (let p: i32 = 0; p < self.pinCount; p += 1) {
        if (self.pinNodePtr[p] == nid && self.pinDirPtr[p] == (PinDirection.Input as i32)) {
          for (let e: i32 = 0; e < self.edgeCount; e += 1) {
            if (self.edgeDstNodePtr[e] == nid && self.edgeDstPinPtr[e] == p && self.popEdgeToken(e, tmpPtr)) {
              firstPinVal = tmpPtr[0];
              break;
            }
          }
        }
      }
      let op: FumlActionOp = self.nodeActionOpPtr[nid] as FumlActionOp;
      let tv: i32 = self.nodeTargetVarPtr[nid];
      let pv: f64 = self.nodeParamValPtr[nid];
      let outPinVal: f64 = firstPinVal;
      if (op == FumlActionOp.SetVar && tv >= 0 && tv < self.numVars) self.varsPtr[tv] = pv;
      else if (op == FumlActionOp.AddVar && tv >= 0 && tv < self.numVars) self.varsPtr[tv] = self.varsPtr[tv] + pv;
      else if (op == FumlActionOp.MulVar && tv >= 0 && tv < self.numVars) self.varsPtr[tv] = self.varsPtr[tv] * pv;
      else if (op == FumlActionOp.EmitPinAdd) outPinVal = firstPinVal + pv;
      else if (op == FumlActionOp.EmitPinVar && tv >= 0 && tv < self.numVars) outPinVal = self.varsPtr[tv];

      for (let e: i32 = 0; e < self.edgeCount; e += 1) {
        if (self.edgeSrcNodePtr[e] == nid) {
          let isObj: bool = self.edgeKindPtr[e] == (ActivityEdgeKind.Object as i32);
          self.pushEdgeToken(e, isObj, isObj ? outPinVal : 0.0);
        }
      }
    } else if (k == ActivityNodeKind.Decision) {
      let got: bool = false;
      for (let e: i32 = 0; e < self.edgeCount; e += 1) {
        if (self.edgeDstNodePtr[e] == nid && self.popEdgeToken(e, tmpPtr)) {
          tmpVal = tmpPtr[0]; got = true; break;
        }
      }
      if (got) {
        for (let oe: i32 = 0; oe < self.edgeCount; oe += 1) {
          if (self.edgeSrcNodePtr[oe] == nid && self.evalGuard(oe, tmpVal)) {
            self.pushEdgeToken(oe, self.edgeKindPtr[oe] == (ActivityEdgeKind.Object as i32), tmpVal);
            break;
          }
        }
      }
    } else if (k == ActivityNodeKind.Merge) {
      for (let e: i32 = 0; e < self.edgeCount; e += 1) {
        if (self.edgeDstNodePtr[e] == nid && self.popEdgeToken(e, tmpPtr)) {
          for (let oe: i32 = 0; oe < self.edgeCount; oe += 1) {
            if (self.edgeSrcNodePtr[oe] == nid) self.pushEdgeToken(oe, false, tmpPtr[0]);
          }
          break;
        }
      }
    } else if (k == ActivityNodeKind.Fork) {
      for (let e: i32 = 0; e < self.edgeCount; e += 1) {
        if (self.edgeDstNodePtr[e] == nid && self.popEdgeToken(e, tmpPtr)) {
          for (let oe: i32 = 0; oe < self.edgeCount; oe += 1) {
            if (self.edgeSrcNodePtr[oe] == nid) self.pushEdgeToken(oe, self.edgeKindPtr[oe] == (ActivityEdgeKind.Object as i32), tmpPtr[0]);
          }
          break;
        }
      }
    } else if (k == ActivityNodeKind.Join) {
      for (let e: i32 = 0; e < self.edgeCount; e += 1) {
        if (self.edgeDstNodePtr[e] == nid) self.popEdgeToken(e, tmpPtr);
      }
      for (let oe: i32 = 0; oe < self.edgeCount; oe += 1) {
        if (self.edgeSrcNodePtr[oe] == nid) self.pushEdgeToken(oe, false, 0.0);
      }
    } else if (k == ActivityNodeKind.ActivityFinal) {
      for (let e: i32 = 0; e < self.edgeCount; e += 1) self.edgeTokCountPtr[e] = 0;
      for (let p: i32 = 0; p < self.pinCount; p += 1) self.pinTokCountPtr[p] = 0;
      for (let n: i32 = 0; n < self.nodeCount; n += 1) self.nodeTokCountPtr[n] = 0;
      self.status = FumlStatus.Completed;
    } else if (k == ActivityNodeKind.FlowFinal) {
      for (let e: i32 = 0; e < self.edgeCount; e += 1) {
        if (self.edgeDstNodePtr[e] == nid && self.popEdgeToken(e, tmpPtr)) break;
      }
    }
  }

  export fn step(self: ptr<FumlEngine>): i32 {
    self.lastFiredCount = 0;
    if (self.isFinished()) return 0;

    self.status = FumlStatus.Running;
    let mark: usize = stdArenaMark();
    let enabled: ptr<i32> = stdAlloc(self.nodeCount * 4) as ptr<i32>;
    let eCnt: i32 = 0;
    for (let n: i32 = 0; n < self.nodeCount; n += 1) {
      if (self.isNodeEnabled(n)) {
        enabled[eCnt] = n;
        eCnt += 1;
      }
    }
    if (eCnt == 0) {
      self.status = self.countActiveTokens() == 0 ? FumlStatus.Completed : FumlStatus.Suspended;
      stdArenaReset(mark);
      return 0;
    }

    self.saveHistorySnap();
    let fired: i32 = 0;
    for (let i: i32 = 0; i < eCnt; i += 1) {
      let nid: i32 = enabled[i];
      if (!self.isNodeEnabled(nid)) continue;
      self.fireNode(nid);
      fired += 1;
      if (self.isFinished()) break;
    }
    self.stepCounter += 1;
    self.lastFiredCount = fired;
    if (self.countActiveTokens() == 0 && !self.isFinished()) {
      self.status = FumlStatus.Completed;
    }
    stdArenaReset(mark);
    return fired;
  }

  export fn run(self: ptr<FumlEngine>, maxSteps: i32): i32 {
    let steps: i32 = 0;
    while (!self.isFinished() && steps < maxSteps) {
      let f: i32 = self.step();
      if (f == 0) break;
      steps += 1;
    }
    return self.stepCounter;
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

  export fn create(numVars: i32): ptr<RtcStateMachine> {
    let nv: i32 = numVars > 0 ? numVars : 1;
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

  export fn addState(self: ptr<RtcStateMachine>, kind: RtcStateKind, parent: RtcStateId): RtcStateId {
    let id: i32 = self.stateCount;
    if (id >= self.stateCap) return -1 as RtcStateId;
    self.stateKindPtr[id] = kind as i32;
    self.parentPtr[id] = parent as i32;
    self.activeMaskPtr[id] = 0;
    self.entryOpPtr[id] = 0; self.entryVarPtr[id] = 0; self.entryValPtr[id] = 0.0;
    self.exitOpPtr[id] = 0; self.exitVarPtr[id] = 0; self.exitValPtr[id] = 0.0;
    self.stateCount += 1;
    return id as RtcStateId;
  }

  export fn setStateEntryAction(self: ptr<RtcStateMachine>, s: RtcStateId, op: RtcActionOp, varIdx: i32, val: f64): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < self.stateCount) {
      self.entryOpPtr[si] = op as i32; self.entryVarPtr[si] = varIdx; self.entryValPtr[si] = val;
    }
  }

  export fn setStateExitAction(self: ptr<RtcStateMachine>, s: RtcStateId, op: RtcActionOp, varIdx: i32, val: f64): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < self.stateCount) {
      self.exitOpPtr[si] = op as i32; self.exitVarPtr[si] = varIdx; self.exitValPtr[si] = val;
    }
  }

  export fn addTransition(
    self: ptr<RtcStateMachine>,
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
    let id: i32 = self.transCount;
    if (id >= self.transCap) return -1 as RtcTransId;
    self.trSrcPtr[id] = src as i32;
    self.trDstPtr[id] = dst as i32;
    self.trTriggerPtr[id] = trigger as i32;
    self.trGuardOpPtr[id] = guardOp as i32;
    self.trGuardVarPtr[id] = guardVar;
    self.trGuardValPtr[id] = guardVal;
    self.trEffectOpPtr[id] = effectOp as i32;
    self.trEffectVarPtr[id] = effectVar;
    self.trEffectValPtr[id] = effectVal;
    self.transCount += 1;
    return id as RtcTransId;
  }

  export fn postEvent(self: ptr<RtcStateMachine>, ev: RtcEventId): void {
    if (self.qLen >= RTC_MAX_QUEUE) return;
    self.queuePtr[self.qTail] = ev as i32;
    self.qTail = (self.qTail + 1) % RTC_MAX_QUEUE;
    self.qLen += 1;
  }

  export fn isStateActive(self: ptr<RtcStateMachine>, s: RtcStateId): bool {
    let si: i32 = s as i32;
    if (si < 0 || si >= self.stateCount) return false;
    return self.activeMaskPtr[si] != 0;
  }

  export fn getVar(self: ptr<RtcStateMachine>, idx: i32): f64 {
    if (idx >= 0 && idx < self.numVars) return self.varsPtr[idx];
    return 0.0;
  }

  export fn isFinished(self: ptr<RtcStateMachine>): bool {
    if (self.isTerminated) return true;
    for (let s: i32 = 0; s < self.stateCount; s += 1) {
      if (self.activeMaskPtr[s] != 0 && self.stateKindPtr[s] == (RtcStateKind.Final as i32)) return true;
    }
    return false;
  }

  fn getDepth(self: ptr<RtcStateMachine>, s: i32): i32 {
    let d: i32 = 0;
    let cur: i32 = self.parentPtr[s];
    while (cur >= 0 && d < self.stateCount) {
      d += 1;
      cur = self.parentPtr[cur];
    }
    return d;
  }

  export fn findLca(self: ptr<RtcStateMachine>, s1: RtcStateId, s2: RtcStateId): RtcStateId {
    let p1: i32 = s1 as i32;
    let p2: i32 = s2 as i32;
    if (p1 < 0 || p2 < 0) return -1 as RtcStateId;
    let cur1: i32 = self.parentPtr[p1];
    while (cur1 >= 0) {
      let cur2: i32 = self.parentPtr[p2];
      while (cur2 >= 0) {
        if (cur1 == cur2) return cur1 as RtcStateId;
        cur2 = self.parentPtr[cur2];
      }
      cur1 = self.parentPtr[cur1];
    }
    return -1 as RtcStateId;
  }

  fn execAction(self: ptr<RtcStateMachine>, op: RtcActionOp, varIdx: i32, val: f64): void {
    if (varIdx < 0 || varIdx >= self.numVars) return;
    if (op == RtcActionOp.SetVar) self.varsPtr[varIdx] = val;
    else if (op == RtcActionOp.AddVar) self.varsPtr[varIdx] = self.varsPtr[varIdx] + val;
  }

  fn evalGuard(self: ptr<RtcStateMachine>, tid: i32): bool {
    let op: RtcGuardOp = self.trGuardOpPtr[tid] as RtcGuardOp;
    let gv: i32 = self.trGuardVarPtr[tid];
    let c: f64 = self.trGuardValPtr[tid];
    let v: f64 = (gv >= 0 && gv < self.numVars) ? self.varsPtr[gv] : 0.0;
    match (op) {
      Always => { return true; },
      VarLt => { return v < c; },
      VarLe => { return v <= c; },
      VarEq => { return fabs(v - c) < 1.0e-9; },
      VarGe => { return v >= c; },
      VarGt => { return v > c; },
      _ => { return true; }
    }
  }

  fn fireTransition(self: ptr<RtcStateMachine>, tid: i32): void {
    let src: i32 = self.trSrcPtr[tid];
    let dst: i32 = self.trDstPtr[tid];
    let lca: i32 = self.findLca(src as RtcStateId, dst as RtcStateId) as i32;

    let mark: usize = stdArenaMark();
    let list: ptr<i32> = stdAlloc(self.stateCount * 4) as ptr<i32>;
    let depths: ptr<i32> = stdAlloc(self.stateCount * 4) as ptr<i32>;

    // 1. Collect active states up to LCA & exit innermost first
    let exitCnt: i32 = 0;
    for (let s: i32 = 0; s < self.stateCount; s += 1) {
      if (self.activeMaskPtr[s] == 0) continue;
      let cur: i32 = s;
      while (cur >= 0 && cur != lca) {
        let seen: bool = false;
        for (let k: i32 = 0; k < exitCnt; k += 1) { if (list[k] == cur) { seen = true; break; } }
        if (!seen) {
          list[exitCnt] = cur;
          depths[exitCnt] = self.getDepth(cur);
          exitCnt += 1;
        }
        cur = self.parentPtr[cur];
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
      self.execAction(self.exitOpPtr[sid] as RtcActionOp, self.exitVarPtr[sid], self.exitValPtr[sid]);
      self.activeMaskPtr[sid] = 0;
    }

    // 2. Execute transition effect
    self.execAction(self.trEffectOpPtr[tid] as RtcActionOp, self.trEffectVarPtr[tid], self.trEffectValPtr[tid]);

    // 3. Enter states from LCA down to dst (ancestors first)
    let enterCnt: i32 = 0;
    let curE: i32 = dst;
    while (curE >= 0 && curE != lca) {
      list[enterCnt] = curE;
      depths[enterCnt] = self.getDepth(curE);
      enterCnt += 1;
      curE = self.parentPtr[curE];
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
      self.execAction(self.entryOpPtr[sid] as RtcActionOp, self.entryVarPtr[sid], self.entryValPtr[sid]);
      self.activeMaskPtr[sid] = 1;
    }

    // 4. If dst is Composite, enter child Initial state & fire its initial transition
    if (self.stateKindPtr[dst] == (RtcStateKind.Composite as i32)) {
      for (let s: i32 = 0; s < self.stateCount; s += 1) {
        if (self.parentPtr[s] == dst && self.stateKindPtr[s] == (RtcStateKind.Initial as i32)) {
          self.activeMaskPtr[s] = 1;
          for (let t: i32 = 0; t < self.transCount; t += 1) {
            if (self.trSrcPtr[t] == s) {
              self.fireTransition(t);
              break;
            }
          }
          break;
        }
      }
    }
    stdArenaReset(mark);
  }

  export fn init(self: ptr<RtcStateMachine>): void {
    for (let s: i32 = 0; s < self.stateCount; s += 1) self.activeMaskPtr[s] = 0;
    self.qHead = 0; self.qTail = 0; self.qLen = 0;
    self.histCount = 0;
    self.stepCounter = 0;
    self.isTerminated = false;
    self.lastFiredTrans = -1;

    for (let s: i32 = 0; s < self.stateCount; s += 1) {
      if (self.stateKindPtr[s] == (RtcStateKind.Initial as i32) && self.parentPtr[s] < 0) {
        self.activeMaskPtr[s] = 1;
        for (let t: i32 = 0; t < self.transCount; t += 1) {
          if (self.trSrcPtr[t] == s) {
            self.fireTransition(t);
            break;
          }
        }
        break;
      }
    }
  }

  export fn step(self: ptr<RtcStateMachine>): bool {
    self.lastFiredTrans = -1;
    if (self.isFinished()) return false;

    let chosenTid: i32 = -1;
    let dispatchedEv: i32 = -1;

    // 1. Completion transitions (trigger < 0) from innermost active states
    let bestDepth: i32 = -1;
    for (let s: i32 = 0; s < self.stateCount; s += 1) {
      if (self.activeMaskPtr[s] == 0) continue;
      let d: i32 = self.getDepth(s);
      for (let t: i32 = 0; t < self.transCount; t += 1) {
        if (self.trSrcPtr[t] == s && self.trTriggerPtr[t] < 0 && self.evalGuard(t)) {
          if (d > bestDepth) { bestDepth = d; chosenTid = t; }
        }
      }
    }

    // 2. Otherwise dequeue next event
    if (chosenTid < 0 && self.qLen > 0) {
      dispatchedEv = self.queuePtr[self.qHead];
      self.qHead = (self.qHead + 1) % RTC_MAX_QUEUE;
      self.qLen -= 1;

      bestDepth = -1;
      for (let s: i32 = 0; s < self.stateCount; s += 1) {
        if (self.activeMaskPtr[s] == 0) continue;
        let d: i32 = self.getDepth(s);
        for (let t: i32 = 0; t < self.transCount; t += 1) {
          if (self.trSrcPtr[t] == s && self.trTriggerPtr[t] == dispatchedEv && self.evalGuard(t)) {
            if (d > bestDepth) { bestDepth = d; chosenTid = t; }
          }
        }
      }
    }

    if (chosenTid < 0) return false;

    // Save history snapshot
    if (self.histCount < RTC_MAX_HIST) {
      let h: i32 = self.histCount;
      self.histStepPtr[h] = self.stepCounter;
      self.histEventPtr[h] = dispatchedEv;
      for (let s: i32 = 0; s < self.stateCount; s += 1) {
        self.histActivePtr[h * self.stateCap + s] = self.activeMaskPtr[s];
      }
      for (let v: i32 = 0; v < self.numVars; v += 1) {
        self.histVarsPtr[h * self.numVars + v] = self.varsPtr[v];
      }
      self.histCount += 1;
    }

    self.fireTransition(chosenTid);
    self.stepCounter += 1;
    self.lastFiredTrans = chosenTid;
    return true;
  }

  export fn stepBack(self: ptr<RtcStateMachine>): bool {
    if (self.histCount <= 0) return false;
    self.histCount -= 1;
    let h: i32 = self.histCount;
    self.stepCounter = self.histStepPtr[h];
    for (let s: i32 = 0; s < self.stateCount; s += 1) {
      self.activeMaskPtr[s] = self.histActivePtr[h * self.stateCap + s];
    }
    for (let v: i32 = 0; v < self.numVars; v += 1) {
      self.varsPtr[v] = self.histVarsPtr[h * self.numVars + v];
    }
    let ev: i32 = self.histEventPtr[h];
    if (ev >= 0 && self.qLen < RTC_MAX_QUEUE) {
      self.qHead = (self.qHead - 1 + RTC_MAX_QUEUE) % RTC_MAX_QUEUE;
      self.queuePtr[self.qHead] = ev;
      self.qLen += 1;
    }
    self.isTerminated = false;
    return true;
  }

  export fn run(self: ptr<RtcStateMachine>, maxCycles: i32): i32 {
    let cycles: i32 = 0;
    while (!self.isFinished() && cycles < maxCycles) {
      if (!self.step()) break;
      cycles += 1;
    }
    return cycles;
  }
}
