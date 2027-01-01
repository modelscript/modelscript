// SPDX-License-Identifier: AGPL-3.0-or-later
// MIR Control-Flow If-Conversion Pass (`mir-ifconv.ms`):
// Flattens pure, trap-free diamond (`head -> {then, else} -> merge`) and
// half-diamond (`head -> then -> merge`, `head -> merge`) CFG regions into
// straight-line code using `MIR_OP_SELECT` (or `MIR_OP_SELECT_CT` when any
// hoisted instruction or branch condition carries `IF_CONST_TIME`).
// Runs up to 4 iterations to flatten nested diamonds.
// Zero generics, zero closures; Stage-0 bootstrap compatible.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  IF_CONST_TIME,
  instIsVolatile,
  instOvfMode,
  MIR_OP_ADD,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BARRIER,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_DIALECT_OP,
  MIR_OP_FENCE,
  MIR_OP_GC_GET,
  MIR_OP_GC_NEW,
  MIR_OP_GC_SET,
  MIR_OP_GHOST_ASSERT,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_LINEAR_CONSUME,
  MIR_OP_LINEAR_MAKE,
  MIR_OP_LOAD,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_MUL,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_NEG,
  MIR_OP_PROVED_GUARD,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  mirOpIsIntDivRem,
  mirOpIsSideEffecting,
  OVF_TRAP,
  TERM_BR,
  TERM_JMP,
  TERM_UNREACHABLE,
} from "../../ir/mir-types";
import { mirInitValMap, mirInsertInstBeforeEnd, mirReplaceAllUses, mirResolveVal } from "./mir-opt-util";

const IFCONV_MAX_ARM_INSTS: i32 = 6;
const IFCONV_MAX_ITERS: i32 = 4;

function isSafeIfConvInst(fn: MirFunc, ii: i32): bool {
  unsafe {
    let op = fn.instOp[ii] as i32;
    let flags = fn.instFlags[ii] as i32;
    if (instIsVolatile(flags)) return false;
    if (mirOpIsSideEffecting(op)) return false;
    if (
      op == MIR_OP_LOAD ||
      op == MIR_OP_STORE ||
      op == MIR_OP_STACK_SLOT ||
      op == MIR_OP_STACK_LOAD ||
      op == MIR_OP_STACK_STORE ||
      op == MIR_OP_GLOBAL_LOAD ||
      op == MIR_OP_GLOBAL_STORE ||
      op == MIR_OP_MEM_COPY ||
      op == MIR_OP_MEM_FILL ||
      op == MIR_OP_MEM_GROW ||
      op == MIR_OP_MEM_ZEROIZE ||
      op == MIR_OP_ND_LOAD ||
      op == MIR_OP_ND_STORE ||
      op == MIR_OP_BUILTIN ||
      op == MIR_OP_CALL ||
      op == MIR_OP_CALL_INDIRECT ||
      op == MIR_OP_GC_NEW ||
      op == MIR_OP_GC_GET ||
      op == MIR_OP_GC_SET ||
      op == MIR_OP_ATOMIC_LOAD ||
      op == MIR_OP_ATOMIC_STORE ||
      op == MIR_OP_ATOMIC_RMW ||
      op == MIR_OP_ATOMIC_CAS ||
      op == MIR_OP_FENCE ||
      op == MIR_OP_BARRIER ||
      op == MIR_OP_SUBGROUP_OP ||
      op == MIR_OP_LINEAR_MAKE ||
      op == MIR_OP_LINEAR_CONSUME ||
      op == MIR_OP_PROVED_GUARD ||
      op == MIR_OP_GHOST_ASSERT ||
      op == MIR_OP_DIALECT_OP
    ) {
      return false;
    }
    if (
      (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL || op == MIR_OP_NEG) &&
      instOvfMode(flags) == OVF_TRAP
    ) {
      return false;
    }
    if (mirOpIsIntDivRem(op)) {
      return false;
    }
  }
  return true;
}

// Check arm block is single-entry pure and collect IF_CONST_TIME flag.
// Returns -1 if unsafe, 0 if safe without CT, 1 if safe with CT.
function checkArmSafety(fn: MirFunc, blk: i32, expectedPred: i32, expectedMerge: i32): i32 {
  unsafe {
    if (blk < 0 || blk >= fn.blkCount || fn.rpoPos[blk] < 0) return -1;
    if (fn.blkPredCount[blk] != 1 || fn.preds[fn.blkPredStart[blk]] != expectedPred) return -1;
    if (fn.blkTermOp[blk] != TERM_JMP || fn.blkSucc0[blk] != expectedMerge) return -1;
    if (fn.blkParamCount[blk] != 0) return -1;
    let count = 0;
    let hasCt = 0;
    let ii = fn.blkFirstInst[blk];
    while (ii >= 0) {
      count += 1;
      if (count > IFCONV_MAX_ARM_INSTS) return -1;
      if (!isSafeIfConvInst(fn, ii)) return -1;
      if (((fn.instFlags[ii] as i32) & IF_CONST_TIME) != 0) hasCt = 1;
      ii = fn.instNext[ii];
    }
    return hasCt;
  }
}

function hasExactTwoPreds(fn: MirFunc, blk: i32, pA: i32, pB: i32): bool {
  unsafe {
    if (fn.blkPredCount[blk] != 2) return false;
    let ps = fn.blkPredStart[blk];
    let q0 = fn.preds[ps];
    let q1 = fn.preds[ps + 1];
    return (q0 == pA && q1 == pB) || (q0 == pB && q1 == pA);
  }
}

function clearDeadBlock(fn: MirFunc, blk: i32): void {
  unsafe {
    fn.blkFirstInst[blk] = -1;
    fn.blkLastInst[blk] = -1;
    fn.blkInstCount[blk] = 0;
    fn.blkParamCount[blk] = 0;
    fn.blkTermOp[blk] = TERM_UNREACHABLE;
    fn.blkCondVal[blk] = -1;
    fn.blkRetVal[blk] = -1;
    fn.blkSucc0[blk] = -1;
    fn.blkSucc1[blk] = -1;
    fn.blkArg0Count[blk] = 0;
    fn.blkArg1Count[blk] = 0;
    fn.blkSwitchCount[blk] = 0;
  }
}

function hoistBlockInsts(fn: MirFunc, srcBlk: i32, dstBlk: i32): void {
  unsafe {
    let ii = fn.blkFirstInst[srcBlk];
    while (ii >= 0) {
      let nxt = fn.instNext[ii];
      mirInsertInstBeforeEnd(fn, dstBlk, ii);
      ii = nxt;
    }
  }
}

export function mirRunIfConvert(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount < 3) return 0;
  let totalConverted = 0;
  let scMark = scratchMark();

  let iter = 0;
  while (iter < IFCONV_MAX_ITERS) {
    iter += 1;
    if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
    let nb = fn.blkCount;
    let iterConverted = 0;
    let mapCap = 0;
    let valMap: i32* = 0 as i32*;

    unsafe {
      let touched = scratchAlloc((nb + 1) as usize) as u8*;
      for (let i = 0; i <= nb; i += 1) touched[i] = 0u8;

      for (let ri = 0; ri < fn.rpoCount; ri += 1) {
        let head = fn.rpo[ri];
        if (head < 0 || head >= nb || touched[head] != 0u8) continue;
        if (fn.blkTermOp[head] != TERM_BR) continue;

        let s0 = fn.blkSucc0[head];
        let s1 = fn.blkSucc1[head];
        let cond = fn.blkCondVal[head];
        if (mapCap > 0) cond = mirResolveVal(valMap, cond, fn.valCount);
        if (s0 < 0 || s1 < 0 || s0 >= nb || s1 >= nb) continue;
        if (s0 == s1 || s0 == head || s1 == head) continue;
        if (fn.rpoPos[s0] < 0 || fn.rpoPos[s1] < 0) continue;
        if (cond < 0 || cond >= fn.valCount) continue;
        if (touched[s0] != 0u8 || touched[s1] != 0u8) continue;

        let headReg = fn.blkRegionId[head];
        let thenBlk = -1;
        let elseBlk = -1;
        let merge = -1;
        let isFull = false;
        let thenArgStart = 0;
        let thenArgCount = 0;
        let elseArgStart = 0;
        let elseArgCount = 0;
        let useCt = false;

        // Check condition definition for IF_CONST_TIME.
        let condDef = fn.valDefInst[cond];
        if (condDef >= 0 && ((fn.instFlags[condDef] as i32) & IF_CONST_TIME) != 0) {
          useCt = true;
        }

        // Case 1: Full diamond: head -> {s0, s1} -> merge.
        if (
          fn.blkTermOp[s0] == TERM_JMP &&
          fn.blkTermOp[s1] == TERM_JMP &&
          fn.blkSucc0[s0] == fn.blkSucc0[s1] &&
          fn.blkArg0Count[head] == 0 &&
          fn.blkArg1Count[head] == 0
        ) {
          let m = fn.blkSucc0[s0];
          if (m >= 0 && m < nb && m != head && m != s0 && m != s1 && touched[m] == 0u8) {
            if (
              fn.blkRegionId[s0] == headReg &&
              fn.blkRegionId[s1] == headReg &&
              fn.blkRegionId[m] == headReg &&
              hasExactTwoPreds(fn, m, s0, s1)
            ) {
              let ct0 = checkArmSafety(fn, s0, head, m);
              let ct1 = checkArmSafety(fn, s1, head, m);
              if (ct0 >= 0 && ct1 >= 0) {
                thenBlk = s0;
                elseBlk = s1;
                merge = m;
                isFull = true;
                thenArgStart = fn.blkArg0Start[s0];
                thenArgCount = fn.blkArg0Count[s0];
                elseArgStart = fn.blkArg0Start[s1];
                elseArgCount = fn.blkArg0Count[s1];
                if (ct0 != 0 || ct1 != 0) useCt = true;
              }
            }
          }
        }

        // Case 2a: Half-diamond: head -> s0 -> s1, head -> s1.
        if (merge < 0 && fn.blkTermOp[s0] == TERM_JMP && fn.blkSucc0[s0] == s1 && fn.blkArg0Count[head] == 0) {
          if (
            fn.blkRegionId[s0] == headReg &&
            fn.blkRegionId[s1] == headReg &&
            hasExactTwoPreds(fn, s1, s0, head)
          ) {
            let ct0 = checkArmSafety(fn, s0, head, s1);
            if (ct0 >= 0) {
              thenBlk = s0;
              elseBlk = -1;
              merge = s1;
              isFull = false;
              thenArgStart = fn.blkArg0Start[s0];
              thenArgCount = fn.blkArg0Count[s0];
              elseArgStart = fn.blkArg1Start[head];
              elseArgCount = fn.blkArg1Count[head];
              if (ct0 != 0) useCt = true;
            }
          }
        }

        // Case 2b: Half-diamond: head -> s0, head -> s1 -> s0.
        if (merge < 0 && fn.blkTermOp[s1] == TERM_JMP && fn.blkSucc0[s1] == s0 && fn.blkArg1Count[head] == 0) {
          if (
            fn.blkRegionId[s0] == headReg &&
            fn.blkRegionId[s1] == headReg &&
            hasExactTwoPreds(fn, s0, head, s1)
          ) {
            let ct1 = checkArmSafety(fn, s1, head, s0);
            if (ct1 >= 0) {
              thenBlk = -1;
              elseBlk = s1;
              merge = s0;
              isFull = false;
              thenArgStart = fn.blkArg0Start[head];
              thenArgCount = fn.blkArg0Count[head];
              elseArgStart = fn.blkArg0Start[s1];
              elseArgCount = fn.blkArg0Count[s1];
              if (ct1 != 0) useCt = true;
            }
          }
        }

        if (merge < 0) continue;
        let pCnt = fn.blkParamCount[merge];
        if (pCnt < 1) continue;
        if (thenArgCount != pCnt || elseArgCount != pCnt) continue;

        // Snapshot merge params and arm edge args before mutating blocks/argPool.
        let pStart = fn.blkParamStart[merge];
        let mParams = scratchAlloc((pCnt as usize) * 4) as i32*;
        let tArgs = scratchAlloc((pCnt as usize) * 4) as i32*;
        let eArgs = scratchAlloc((pCnt as usize) * 4) as i32*;
        let selVals = scratchAlloc((pCnt as usize) * 4) as i32*;
        let typesOk = true;
        for (let k = 0; k < pCnt; k += 1) {
          let pv = fn.argPool[pStart + k];
          let tv = fn.argPool[thenArgStart + k];
          let fv = fn.argPool[elseArgStart + k];
          if (mapCap > 0) {
            tv = mirResolveVal(valMap, tv, fn.valCount);
            fv = mirResolveVal(valMap, fv, fn.valCount);
          }
          if (pv < 0 || pv >= fn.valCount || tv < 0 || tv >= fn.valCount || fv < 0 || fv >= fn.valCount) {
            typesOk = false;
            break;
          }
          let pty = fn.valTy[pv];
          if (!mod.typeEquals(fn.valTy[tv], pty) || !mod.typeEquals(fn.valTy[fv], pty)) {
            typesOk = false;
            break;
          }
          mParams[k] = pv;
          tArgs[k] = tv;
          eArgs[k] = fv;
        }
        if (!typesOk) continue;

        // Snapshot merge terminator fields.
        let mTermOp = fn.blkTermOp[merge];
        let mCondVal = fn.blkCondVal[merge];
        let mRetVal = fn.blkRetVal[merge];
        let mSucc0 = fn.blkSucc0[merge];
        let mSucc1 = fn.blkSucc1[merge];
        let mArg0Start = fn.blkArg0Start[merge];
        let mArg0Count = fn.blkArg0Count[merge];
        let mArg1Start = fn.blkArg1Start[merge];
        let mArg1Count = fn.blkArg1Count[merge];
        let mSwitchStart = fn.blkSwitchStart[merge];
        let mSwitchCount = fn.blkSwitchCount[merge];

        // Hoist pure arm instructions into head.
        if (thenBlk >= 0) hoistBlockInsts(fn, thenBlk, head);
        if (elseBlk >= 0) hoistBlockInsts(fn, elseBlk, head);

        // Emit SELECT (or SELECT_CT) for each merge block parameter.
        let bld = new MirBuilder(mod, fn);
        bld.positionAtBlock(head);
        let selOp = MIR_OP_SELECT_CT if useCt else MIR_OP_SELECT;
        let selFlags = IF_CONST_TIME if useCt else 0;
        for (let k = 0; k < pCnt; k += 1) {
          let pty = fn.valTy[mParams[k]];
          selVals[k] = bld.appendInst3(selOp, pty, selFlags, 0, 0 as i64, 0, cond, tArgs[k], eArgs[k]);
        }

        // Splice merge body instructions onto head and adopt merge's terminator.
        hoistBlockInsts(fn, merge, head);
        fn.blkTermOp[head] = mTermOp;
        fn.blkCondVal[head] = mCondVal;
        fn.blkRetVal[head] = mRetVal;
        fn.blkSucc0[head] = mSucc0;
        fn.blkSucc1[head] = mSucc1;
        fn.blkArg0Start[head] = mArg0Start;
        fn.blkArg0Count[head] = mArg0Count;
        fn.blkArg1Start[head] = mArg1Start;
        fn.blkArg1Count[head] = mArg1Count;
        fn.blkSwitchStart[head] = mSwitchStart;
        fn.blkSwitchCount[head] = mSwitchCount;

        // Clear dead blocks cleanly.
        if (thenBlk >= 0) {
          clearDeadBlock(fn, thenBlk);
          touched[thenBlk] = 1u8;
        }
        if (elseBlk >= 0) {
          clearDeadBlock(fn, elseBlk);
          touched[elseBlk] = 1u8;
        }
        clearDeadBlock(fn, merge);
        touched[merge] = 1u8;
        touched[head] = 1u8;

        // Accumulate replacement map across all diamonds in this iteration and apply once after the RPO sweep.
        if (mapCap == 0) {
          mapCap = fn.valCount * 2 + 64;
          valMap = mirInitValMap(mapCap);
        } else if (fn.valCount >= mapCap) {
          let newCap = fn.valCount * 2 + 64;
          let newMap = scratchAlloc(((newCap + 1) as usize) * 4) as i32*;
          for (let mi = 0; mi <= mapCap; mi += 1) newMap[mi] = valMap[mi];
          for (let mi = mapCap + 1; mi <= newCap; mi += 1) newMap[mi] = mi;
          valMap = newMap;
          mapCap = newCap;
        }
        for (let k = 0; k < pCnt; k += 1) {
          valMap[mParams[k]] = selVals[k];
        }

        fn.cfgDirty = 1;
        iterConverted += 1;
        totalConverted += 1;
        if (isFull) {
          // Keeps variable live for readability / diagnostics.
        }
      }

      if (iterConverted > 0) {
        mirReplaceAllUses(fn, valMap);
      }
    }

    if (iterConverted == 0) break;
  }

  scratchReset(scMark);
  if (totalConverted > 0) mirAnalyzeFunc(fn);
  return totalConverted;
}
