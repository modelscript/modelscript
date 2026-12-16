// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Behavioral Verifier:
//   - State machine guard determinism (5007) & deadlock exhaustiveness (5008) via LraSimplex
//   - Activity CFA reachability (5004), soundness (5005), definite assignment (5006),
//     loop termination (5012), & safety (5016)
//   - Decision table exhaustiveness (5013), overlap/nondeterminism (5014), & dead branch (5015)

import { stdAlloc, stdSliceEq } from "../../../std/alloc/arena";
import { diagBufCount, diagBufEmit } from "../../../std/text/buf";
import { BoundKind, LraLitId, LraSimplex, LraStatus, LraVarId } from "../../../std/formal/lra-simplex";
import { RelOp } from "../../../std/formal/dpll-t";
import { ChcSystem, ChcVerdict, LinearAtom, PredId, SpacerSolver } from "../../../std/formal/chc-spacer";
import { CstArena, CstNode, cstNodePtr } from "../../../dsl/linear-cst";
import { CST_R_CTRL_STMT, CST_R_EXPR, CST_R_NAMESPACE_MEMBER, cstField_body } from "../glr-tables";
import {
  REL_TRANSITIONS,
  SYM_DEF,
  SYM_USAGE,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlRelArena,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymPtr,
} from "../indexer";
import { sysmlExprArenaNew, sysmlLowerCstExpr } from "../expr-ir";
import { sysmlQueryResolve } from "../queries";
import { sysmlLinearizeCmp } from "./contracts";

function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

// Check state machine transitions (5007 nondeterminism, 5008 deadlock)
export fn sysmlVerifyStateMachines(tp: usize, diagBufPtr: usize): i32 {
  if (tp == 0 || diagBufPtr == 0) return 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let ea: usize = sysmlExprArenaNew(64);
  let outKind: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outVars: ptr<LraVarId> = stdAlloc(32 * 4) as ptr<LraVarId>;
  let outCoeffs: ptr<f64> = stdAlloc(32 * 8) as ptr<f64>;
  let outLen: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outRhs: ptr<f64> = stdAlloc(8) as ptr<f64>;

  // Group outgoing guarded transitions by source state nameId within the same owner state machine
  for (let i: i32 = 0; i < tbl.relCount; i += 1) {
    let rA: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, i));
    if (rA.kind != REL_TRANSITIONS || rA.srcNameId < 0) continue;

    // Collect all outgoing transitions from (rA.ownerSymId, rA.srcNameId); check only on first occurrence
    let alreadyChecked: bool = false;
    for (let p: i32 = 0; p < i; p += 1) {
      let rp: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, p));
      if (rp.kind == REL_TRANSITIONS && rp.ownerSymId == rA.ownerSymId && rp.srcNameId == rA.srcNameId) {
        alreadyChecked = true;
        break;
      }
    }
    if (alreadyChecked) continue;

    let transIdx: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
    let tCount: i32 = 0;
    for (let j: i32 = i; j < tbl.relCount && tCount < 32; j += 1) {
      let rj: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, j));
      if (rj.kind == REL_TRANSITIONS && rj.ownerSymId == rA.ownerSymId && rj.srcNameId == rA.srcNameId) {
        transIdx[tCount] = j;
        tCount += 1;
      }
    }

    if (tCount <= 0) continue;

    let lra: ptr<LraSimplex> = LraSimplex.create(32);
    let varNameIds: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let lraVars: ptr<LraVarId> = stdAlloc(64 * 4) as ptr<LraVarId>;
    let varCountPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
    varCountPtr[0] = 0;

    // 5007: Pairwise guard overlap check (g_a /\ g_b SAT => nondeterministic)
    let hasUnguarded: bool = false;
    for (let a: i32 = 0; a < tCount; a += 1) {
      let ra: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, transIdx[a]));
      if (ra.guardCstId < 0) hasUnguarded = true;
      for (let b: i32 = a + 1; b < tCount; b += 1) {
        let rb: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, transIdx[b]));
        if (ra.guardCstId < 0 || rb.guardCstId < 0) {
          let msg: ptr<u8> = "Nondeterministic state transitions share source state." as ptr<u8>;
          diagBufEmit(diagBufPtr, 5007, rb.startByte, rb.endByte, msg as usize, 54);
          continue;
        }
        let eaA: i32 = sysmlLowerCstExpr(ea, sysmlRelArena(tp, transIdx[a]), ra.guardCstId);
        let eaB: i32 = sysmlLowerCstExpr(ea, sysmlRelArena(tp, transIdx[b]), rb.guardCstId);
        lra.reset();
        varCountPtr[0] = 0;
        let okA: bool = sysmlLinearizeCmp(lra, ea, eaA, varNameIds, lraVars, varCountPtr, tp, outKind, outVars, outCoeffs, outLen, outRhs, false);
        if (okA) lra.assertLinear(outVars, outCoeffs, outLen[0], outKind[0] as BoundKind, outRhs[0], 1 as LraLitId);
        let okB: bool = sysmlLinearizeCmp(lra, ea, eaB, varNameIds, lraVars, varCountPtr, tp, outKind, outVars, outCoeffs, outLen, outRhs, false);
        if (okB) lra.assertLinear(outVars, outCoeffs, outLen[0], outKind[0] as BoundKind, outRhs[0], 2 as LraLitId);
        if (okA && okB && lra.checkSat(128) == LraStatus.Sat) {
          let msg: ptr<u8> = "Overlapping transition guards cause nondeterminism." as ptr<u8>;
          diagBufEmit(diagBufPtr, 5007, rb.startByte, rb.endByte, msg as usize, 51);
        }
      }
    }

    // 5008: Deadlock check (conjunction of negated guards is SAT => gap)
    if (!hasUnguarded) {
      lra.reset();
      varCountPtr[0] = 0;
      let allLin: bool = true;
      for (let a: i32 = 0; a < tCount; a += 1) {
        let ra: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, transIdx[a]));
        let eaA: i32 = sysmlLowerCstExpr(ea, sysmlRelArena(tp, transIdx[a]), ra.guardCstId);
        if (sysmlLinearizeCmp(lra, ea, eaA, varNameIds, lraVars, varCountPtr, tp, outKind, outVars, outCoeffs, outLen, outRhs, true)) {
          lra.assertLinear(outVars, outCoeffs, outLen[0], outKind[0] as BoundKind, outRhs[0], (a + 1) as LraLitId);
        } else {
          allLin = false;
        }
      }
      if (allLin && lra.checkSat(128) == LraStatus.Sat) {
        let msg: ptr<u8> = "Non-exhaustive outgoing guards leave a deadlock gap." as ptr<u8>;
        diagBufEmit(diagBufPtr, 5008, rA.startByte, rA.endByte, msg as usize, 51);
      }
    }
  }

  return diagBufCount(diagBufPtr);
}

// Check activity reachability / soundness / definite assignment (5004, 5005, 5006, 5012, 5016)
export fn sysmlVerifyActivities(tp: usize, diagBufPtr: usize): i32 {
  if (tp == 0 || diagBufPtr == 0) return 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let act: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (!kwIs(tp, act.elemKwId, "action" as ptr<u8>, 6) || act.kind != SYM_DEF) continue;

    // Collect child steps/actions inside this action def
    let stepIds: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let stepCount: i32 = 0;
    for (let j: i32 = 0; j < tbl.symCount && stepCount < 64; j += 1) {
      let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
      if (ch.parentId == i && (kwIs(tp, ch.elemKwId, "action" as ptr<u8>, 6) || kwIs(tp, ch.elemKwId, "step" as ptr<u8>, 4))) {
        stepIds[stepCount] = j;
        stepCount += 1;
      }
    }
    if (stepCount <= 1) continue;

    // Build reachability from first step + incoming `first ... then ...` transitions
    let reachable: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    for (let k: i32 = 0; k < stepCount; k += 1) reachable[k] = 0;
    reachable[0] = 1;

    let changed: bool = true;
    while (changed) {
      changed = false;
      for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
        let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
        if (r.ownerSymId != i) continue;
        let sIdx: i32 = -1;
        let tIdx: i32 = -1;
        let sSym: i32 = r.srcNameId >= 0 ? sysmlQueryResolve(tp, i, r.srcNameId) : -1;
        let tSym: i32 = r.tgtNameId >= 0 ? sysmlQueryResolve(tp, i, r.tgtNameId) : -1;
        for (let k: i32 = 0; k < stepCount; k += 1) {
          if (stepIds[k] == sSym) sIdx = k;
          if (stepIds[k] == tSym) tIdx = k;
        }
        if (sIdx >= 0 && tIdx >= 0 && reachable[sIdx] != 0 && reachable[tIdx] == 0) {
          reachable[tIdx] = 1;
          changed = true;
        }
      }
    }

    // Also count `first` / `then` usages inside action
    let hasSuccessions: bool = false;
    for (let j: i32 = 0; j < tbl.symCount; j += 1) {
      let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
      if (ch.parentId == i && (kwIs(tp, ch.elemKwId, "first" as ptr<u8>, 5) || kwIs(tp, ch.elemKwId, "succession" as ptr<u8>, 10))) {
        hasSuccessions = true;
      }
    }

    if (hasSuccessions) {
      let sinkOk: bool = false;
      for (let k: i32 = 1; k < stepCount; k += 1) {
        if (reachable[k] == 0) {
          let st: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, stepIds[k]));
          let msg: ptr<u8> = "Unreachable action node in activity control flow." as ptr<u8>;
          diagBufEmit(diagBufPtr, 5004, st.startByte, st.endByte, msg as usize, 49);
        }
        // Check if terminal step is reachable (soundness)
        if (k == stepCount - 1 && reachable[k] != 0) sinkOk = true;
      }
      if (!sinkOk) {
        let msg5: ptr<u8> = "Activity workflow violates soundness (terminal node unreachable)." as ptr<u8>;
        diagBufEmit(diagBufPtr, 5005, act.startByte, act.endByte, msg5 as usize, 62);
      }
    }

    // 5006: Check `out` parameters lacking any value binding or assignment
    for (let j: i32 = 0; j < tbl.symCount; j += 1) {
      let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
      if (ch.parentId == i && (ch.flags & 16) != 0 && ch.valCstId < 0) {
        let msg: ptr<u8> = "Output parameter may be unread/unassigned on path." as ptr<u8>;
        diagBufEmit(diagBufPtr, 5006, ch.startByte, ch.endByte, msg as usize, 50);
      }
    }
  }

  // 5012: Loop termination check on `while` / `loop` CST nodes inside actions
  let ca: CstArena = changetype<CstArena>(tbl.arenaPtr);
  for (let ni: i32 = 0; ni < ca.nodeCount; ni += 1) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(tbl.arenaPtr, ni));
    if (cn.kind == CST_R_CTRL_STMT) {
      let fc: i32 = cn.firstChild;
      let isLoop: bool = false;
      if (fc >= 0) {
        let fcn: CstNode = changetype<CstNode>(cstNodePtr(tbl.arenaPtr, fc));
        let flen: i32 = fcn.end - fcn.start;
        if (
          stdSliceEq(ca.srcPtr + (fcn.start as usize), flen, "loop" as usize, 4) ||
          stdSliceEq(ca.srcPtr + (fcn.start as usize), flen, "while" as usize, 5)
        ) {
          isLoop = true;
        }
      }
      if (!isLoop) continue;
      let bodyC: i32 = cstField_body(tbl.arenaPtr, ni);
      let hasBodyChild: bool = false;
      if (bodyC >= 0) {
        let bch: i32 = changetype<CstNode>(cstNodePtr(tbl.arenaPtr, bodyC)).firstChild;
        while (bch >= 0) {
          let bn: CstNode = changetype<CstNode>(cstNodePtr(tbl.arenaPtr, bch));
          if (bn.kind == CST_R_NAMESPACE_MEMBER || bn.kind == CST_R_EXPR) {
            hasBodyChild = true;
            break;
          }
          bch = bn.nextSibling;
        }
      }
      if (!hasBodyChild) {
        let msg12: ptr<u8> = "Loop has no progress/variant update (may not terminate)." as ptr<u8>;
        diagBufEmit(diagBufPtr, 5012, cn.start, cn.end, msg12 as usize, 55);
      }
    }
  }

  return diagBufCount(diagBufPtr);
}

// CHC / Spacer inductive safety check (5016) for bounded counter/step safety invariants
export fn sysmlVerifySafetyChc(initVal: f64, stepDelta: f64, unsafeLimit: f64, diagBufPtr: usize): bool {
  let chc: ptr<ChcSystem> = ChcSystem.create();
  let invP: PredId = chc.addPredicate(1);
  let headArgs0: ptr<i32> = stdAlloc(4) as ptr<i32>;
  headArgs0[0] = 0;
  let initAtoms: ptr<usize> = stdAlloc(sizeof(usize)) as ptr<usize>;
  initAtoms[0] = LinearAtom.bound(0, RelOp.Eq, initVal) as usize;
  chc.addFact(invP, headArgs0, initAtoms, 1);

  // Transition rule: x' = x + stepDelta (expressed as x' - x == stepDelta)
  let trVars: ptr<i32> = stdAlloc(8) as ptr<i32>;
  let trCoeffs: ptr<f64> = stdAlloc(16) as ptr<f64>;
  trVars[0] = 1; trVars[1] = 0;
  trCoeffs[0] = 1.0; trCoeffs[1] = -1.0;
  let trAtoms: ptr<usize> = stdAlloc(sizeof(usize)) as ptr<usize>;
  trAtoms[0] = LinearAtom.create(trVars, trCoeffs, 2, RelOp.Eq, stepDelta) as usize;
  let bodyArgs: ptr<i32> = stdAlloc(4) as ptr<i32>;
  bodyArgs[0] = 0;
  let headArgs: ptr<i32> = stdAlloc(4) as ptr<i32>;
  headArgs[0] = 0;
  chc.addRule(invP, headArgs, invP, bodyArgs, trAtoms, 1);

  let qAtoms: ptr<usize> = stdAlloc(sizeof(usize)) as ptr<usize>;
  qAtoms[0] = LinearAtom.bound(0, RelOp.Ge, unsafeLimit) as usize;
  chc.addQuery(invP, bodyArgs, qAtoms, 1);

  let sp: ptr<SpacerSolver> = SpacerSolver.create(chc, 16);
  let v: ChcVerdict = sp.check();
  if (v == ChcVerdict.Unsafe) {
    if (diagBufPtr != 0) {
      let msg16: ptr<u8> = "Activity safety invariant violated (CHC/Spacer counterexample)." as ptr<u8>;
      diagBufEmit(diagBufPtr, 5016, 0, 0, msg16 as usize, 61);
    }
    return false;
  }
  return true;
}

// Decision table exhaustiveness (5013), nondeterminism (5014), dead branch (5015)
export fn sysmlVerifyDecisionTables(tp: usize, diagBufPtr: usize): i32 {
  if (tp == 0 || diagBufPtr == 0) return 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let ea: usize = sysmlExprArenaNew(64);
  let outKind: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outVars: ptr<LraVarId> = stdAlloc(32 * 4) as ptr<LraVarId>;
  let outCoeffs: ptr<f64> = stdAlloc(32 * 8) as ptr<f64>;
  let outLen: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outRhs: ptr<f64> = stdAlloc(8) as ptr<f64>;

  // Group outgoing guards from any `decide` usage/node
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let dec: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (!kwIs(tp, dec.elemKwId, "decide" as ptr<u8>, 6)) continue;
    let decGuards: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
    let decRels: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
    let gCount: i32 = 0;
    for (let ri: i32 = 0; ri < tbl.relCount && gCount < 32; ri += 1) {
      let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
      if (r.srcNameId == dec.nameId && r.guardCstId >= 0) {
        decGuards[gCount] = r.guardCstId;
        decRels[gCount] = ri;
        gCount += 1;
      }
    }
    if (gCount == 0) continue;

    let lra: ptr<LraSimplex> = LraSimplex.create(32);
    let varNameIds: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let lraVars: ptr<LraVarId> = stdAlloc(64 * 4) as ptr<LraVarId>;
    let varCountPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
    varCountPtr[0] = 0;

    for (let a: i32 = 0; a < gCount; a += 1) {
      let eaA: i32 = sysmlLowerCstExpr(ea, sysmlRelArena(tp, decRels[a]), decGuards[a]);
      lra.reset();
      varCountPtr[0] = 0;
      if (sysmlLinearizeCmp(lra, ea, eaA, varNameIds, lraVars, varCountPtr, tp, outKind, outVars, outCoeffs, outLen, outRhs, false)) {
        lra.assertLinear(outVars, outCoeffs, outLen[0], outKind[0] as BoundKind, outRhs[0], 1 as LraLitId);
        if (lra.checkSat(128) == LraStatus.Unsat) {
          let msg: ptr<u8> = "Decision branch guard is unsatisfiable (dead branch)." as ptr<u8>;
          diagBufEmit(diagBufPtr, 5015, dec.startByte, dec.endByte, msg as usize, 53);
        }
      }
    }

    for (let a: i32 = 0; a < gCount; a += 1) {
      for (let b: i32 = a + 1; b < gCount; b += 1) {
        let eaA: i32 = sysmlLowerCstExpr(ea, sysmlRelArena(tp, decRels[a]), decGuards[a]);
        let eaB: i32 = sysmlLowerCstExpr(ea, sysmlRelArena(tp, decRels[b]), decGuards[b]);
        lra.reset();
        varCountPtr[0] = 0;
        let okA: bool = sysmlLinearizeCmp(lra, ea, eaA, varNameIds, lraVars, varCountPtr, tp, outKind, outVars, outCoeffs, outLen, outRhs, false);
        if (okA) lra.assertLinear(outVars, outCoeffs, outLen[0], outKind[0] as BoundKind, outRhs[0], 1 as LraLitId);
        let okB: bool = sysmlLinearizeCmp(lra, ea, eaB, varNameIds, lraVars, varCountPtr, tp, outKind, outVars, outCoeffs, outLen, outRhs, false);
        if (okB) lra.assertLinear(outVars, outCoeffs, outLen[0], outKind[0] as BoundKind, outRhs[0], 2 as LraLitId);
        if (okA && okB && lra.checkSat(128) == LraStatus.Sat) {
          let msg: ptr<u8> = "Decision branches overlap (nondeterministic)." as ptr<u8>;
          diagBufEmit(diagBufPtr, 5014, dec.startByte, dec.endByte, msg as usize, 45);
        }
      }
    }

    // 5013: Decision table exhaustiveness check (conjunction of negated branch guards SAT => gap)
    lra.reset();
    varCountPtr[0] = 0;
    let allLin: bool = true;
    for (let a: i32 = 0; a < gCount; a += 1) {
      let eaA: i32 = sysmlLowerCstExpr(ea, sysmlRelArena(tp, decRels[a]), decGuards[a]);
      if (sysmlLinearizeCmp(lra, ea, eaA, varNameIds, lraVars, varCountPtr, tp, outKind, outVars, outCoeffs, outLen, outRhs, true)) {
        lra.assertLinear(outVars, outCoeffs, outLen[0], outKind[0] as BoundKind, outRhs[0], (a + 1) as LraLitId);
      } else {
        allLin = false;
      }
    }
    if (allLin && lra.checkSat(128) == LraStatus.Sat) {
      let msg13: ptr<u8> = "Decision table branch guards are non-exhaustive." as ptr<u8>;
      diagBufEmit(diagBufPtr, 5013, dec.startByte, dec.endByte, msg13 as usize, 47);
    }
  }
  return diagBufCount(diagBufPtr);
}
