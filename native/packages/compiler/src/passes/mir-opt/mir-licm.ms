// SPDX-License-Identifier: AGPL-3.0-or-later
// MIR Loop-Invariant Code Motion (LICM) & Induction-Variable Strength Reduction (IVSR):
//   1. Hoists pure, non-volatile, non-trapping instructions whose operands dominate
//      the loop header's unique preheader.
//   2. Hoists loop-invariant non-escaping STACK_LOADs when no store to that slot
//      occurs inside the loop.
//   3. Strength-reduces slot-IV multiplies by non-constant invariants (`k * n` -> `+= n`)
//      and affine `index.addr(base, inv + iv)` / `index.addr(base, inv + k*n)` into
//      header-carried pointer induction variables (preserving simple `index.addr(base, i)`
//      untouched for `mir-vectorize`).
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc, mirDominates } from "../../ir/mir-cfg";
import {
  BUILTIN_CLZ32,
  BUILTIN_CLZ64,
  BUILTIN_CTZ32,
  BUILTIN_CTZ64,
  BUILTIN_MIR_SP_RESTORE,
  BUILTIN_POPCNT32,
  BUILTIN_POPCNT64,
  BUILTIN_ROTL32,
  BUILTIN_ROTL64,
  BUILTIN_ROTR32,
  BUILTIN_ROTR64,
} from "../../ir/types";
import {
  CAST_BITCAST,
  CAST_SEXT,
  CAST_TRUNC,
  CAST_ZEXT,
  CC_KERNEL,
  instIsVolatile,
  instOvfMode,
  MIR_CC_SGT,
  MIR_CC_SLE,
  MIR_CC_SLT,
  MIR_CC_UGE,
  MIR_CC_UGT,
  MIR_CC_ULE,
  MIR_CC_ULT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_BUILTIN,
  MIR_OP_CAST,
  MIR_OP_CONST_INT,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_NOP,
  MIR_OP_OR,
  MIR_OP_SHL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_XOR,
  MIR_TY_INT,
  OVF_TRAP,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TY_MIR_BOOL,
  TY_MIR_VOID,
} from "../../ir/mir-types";
import { mirInitValMap, mirInsertInstBeforeEnd, mirIsPureHoistable, mirReplaceAllUses, mirUnlinkInst } from "./mir-opt-util";

function appendBlkParamContig(fn: MirFunc, bld: MirBuilder, blk: i32, ty: i32): i32 {
  unsafe {
    let oldCnt = fn.blkParamCount[blk];
    if (oldCnt > 0 && fn.blkParamStart[blk] + oldCnt != fn.argCount) {
      let oldStart = fn.blkParamStart[blk];
      let newStart = fn.argCount;
      for (let i = 0; i < oldCnt; i += 1) {
        fn.pushArg(fn.argPool[oldStart + i]);
      }
      fn.blkParamStart[blk] = newStart;
    }
    return bld.addBlockParam(blk, ty);
  }
}

function appendJmpArgContig(fn: MirFunc, blk: i32, argVal: i32): void {
  unsafe {
    let oldCnt = fn.blkArg0Count[blk];
    if (oldCnt == 0) {
      fn.blkArg0Start[blk] = fn.argCount;
    } else if (fn.blkArg0Start[blk] + oldCnt != fn.argCount) {
      let oldStart = fn.blkArg0Start[blk];
      let newStart = fn.argCount;
      for (let i = 0; i < oldCnt; i += 1) {
        fn.pushArg(fn.argPool[oldStart + i]);
      }
      fn.blkArg0Start[blk] = newStart;
    }
    fn.pushArg(argVal);
    fn.blkArg0Count[blk] = oldCnt + 1;
  }
}

function allUsesInLoop(fn: MirFunc, inLoop: u8*, val: i32): bool {
  if (val < 0 || val >= fn.valCount) return false;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe {
      if (inLoop[bi] != 0u8) continue;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let ac = fn.instArgCount[ii] as i32;
        let as0 = fn.instArgStart[ii];
        for (let ai = 0; ai < ac; ai += 1) {
          if (fn.argPool[as0 + ai] == val) return false;
        }
        ii = fn.instNext[ii];
      }
      let term = fn.blkTermOp[bi];
      if ((term == TERM_BR || term == TERM_SWITCH) && fn.blkCondVal[bi] == val) return false;
      if (term == TERM_RET && fn.blkRetVal[bi] == val) return false;
      for (let i = 0; i < fn.blkArg0Count[bi]; i += 1) {
        if (fn.argPool[fn.blkArg0Start[bi] + i] == val) return false;
      }
      for (let i = 0; i < fn.blkArg1Count[bi]; i += 1) {
        if (fn.argPool[fn.blkArg1Start[bi] + i] == val) return false;
      }
    }
  }
  return true;
}

function isNonConstDef(fn: MirFunc, v: i32): bool {
  if (v < 0 || v >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[v];
    if (di >= 0 && (fn.instOp[di] as i32) == MIR_OP_CONST_INT) return false;
  }
  return true;
}

function isInt32Or64(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe {
    return mod.tyKind[ty] == MIR_TY_INT && (mod.tyBits[ty] == 32 || mod.tyBits[ty] == 64);
  }
}

@alloc(ManualScratch)
function runLoopIvStrengthReduction(
  mod: MirModule,
  fn: MirFunc,
  h: i32,
  pre: i32,
  inLoop: u8*,
  slotSafe: u8*,
  vcOrig: i32
): i32 {
  let n = fn.blkCount;
  unsafe {
    if (fn.blkParamCount[h] != 0 || fn.blkArg0Count[pre] != 0) return 0;
    // Require a unique backedge latch block with TERM_JMP -> h and 0 edge args.
    let latch = -1;
    let backCnt = 0;
    let ps = fn.blkPredStart[h];
    let pc = fn.blkPredCount[h];
    for (let pi = 0; pi < pc; pi += 1) {
      let p = fn.preds[ps + pi];
      if (mirDominates(fn, h, p)) {
        backCnt += 1;
        latch = p;
      }
    }
    if (backCnt != 1 || pc != 2 || latch < 0 || latch == h || latch == pre) return 0;
    if (fn.blkTermOp[latch] != TERM_JMP || fn.blkSucc0[latch] != h) return 0;
    if (fn.blkArg0Count[latch] != 0) return 0;
    if (fn.blkRegionId[latch] != fn.blkRegionId[h]) return 0;

    // Detect single-slot linear induction variable `ivSlot`:
    //   - initialized by last STACK_STORE(ivSlot, initVal) in `pre`
    //   - loaded by `ivLoad = STACK_LOAD(ivSlot)` in `h`
    //   - incremented exactly once inside the loop by `STACK_STORE(ivSlot, add(ivLoad, step))` in `latch`
    //   - `initVal` and `step` dominate `pre`
    let ivSlot = -1;
    let ivLoad = -1;
    let ivInit = -1;
    let ivStep = -1;
    let ivTy = -1;

    let stCand = -1;
    let stVal = -1;
    let li = fn.blkFirstInst[latch];
    while (li >= 0) {
      if ((fn.instOp[li] as i32) == MIR_OP_STACK_STORE && !instIsVolatile(fn.instFlags[li] as i32)) {
        let s = fn.argPool[fn.instArgStart[li]];
        let vv = fn.argPool[fn.instArgStart[li] + 1];
        if (s >= 0 && s < vcOrig && slotSafe[s] != 0u8) {
          // Ensure this is the only store to `s` inside the loop.
          let stCnt = 0;
          for (let bi = 0; bi < n; bi += 1) {
            if (inLoop[bi] == 0u8) continue;
            let k = fn.blkFirstInst[bi];
            while (k >= 0) {
              if ((fn.instOp[k] as i32) == MIR_OP_STACK_STORE && fn.argPool[fn.instArgStart[k]] == s) {
                stCnt += 1;
              }
              k = fn.instNext[k];
            }
          }
          if (stCnt == 1 && vv >= 0 && vv < fn.valCount) {
            let vdi = fn.valDefInst[vv];
            if (
              vdi >= 0 &&
              (fn.instOp[vdi] as i32) == MIR_OP_ADD &&
              instOvfMode(fn.instFlags[vdi] as i32) != OVF_TRAP &&
              isInt32Or64(mod, fn.instTy[vdi])
            ) {
              let a0 = fn.argPool[fn.instArgStart[vdi]];
              let a1 = fn.argPool[fn.instArgStart[vdi] + 1];
              let ldV = -1;
              let stepV = -1;
              let d0 = fn.valDefInst[a0] if (a0 >= 0 && a0 < fn.valCount) else -1;
              let d1 = fn.valDefInst[a1] if (a1 >= 0 && a1 < fn.valCount) else -1;
              if (
                d0 >= 0 &&
                (fn.instOp[d0] as i32) == MIR_OP_STACK_LOAD &&
                fn.instBlockId[d0] == h &&
                fn.argPool[fn.instArgStart[d0]] == s &&
                a1 >= 0 && a1 < fn.valCount &&
                fn.valDefBlock[a1] >= 0 && mirDominates(fn, fn.valDefBlock[a1], pre)
              ) {
                ldV = a0; stepV = a1;
              } else if (
                d1 >= 0 &&
                (fn.instOp[d1] as i32) == MIR_OP_STACK_LOAD &&
                fn.instBlockId[d1] == h &&
                fn.argPool[fn.instArgStart[d1]] == s &&
                a0 >= 0 && a0 < fn.valCount &&
                fn.valDefBlock[a0] >= 0 && mirDominates(fn, fn.valDefBlock[a0], pre)
              ) {
                ldV = a1; stepV = a0;
              }
              if (ldV >= 0) {
                // Find last store to `s` in `pre`.
                let initV = -1;
                let pi2 = fn.blkFirstInst[pre];
                while (pi2 >= 0) {
                  if (
                    (fn.instOp[pi2] as i32) == MIR_OP_STACK_STORE &&
                    fn.argPool[fn.instArgStart[pi2]] == s
                  ) {
                    let candInit = fn.argPool[fn.instArgStart[pi2] + 1];
                    if (
                      candInit >= 0 && candInit < fn.valCount &&
                      fn.valDefBlock[candInit] >= 0 &&
                      mirDominates(fn, fn.valDefBlock[candInit], pre)
                    ) {
                      initV = candInit;
                    } else {
                      initV = -1;
                    }
                  }
                  pi2 = fn.instNext[pi2];
                }
                if (initV >= 0 && fn.valTy[initV] == fn.valTy[ldV] && fn.valTy[stepV] == fn.valTy[ldV]) {
                  // Ensure no other load of `s` exists in the loop besides `ldV`.
                  let ldCnt = 0;
                  for (let bi = 0; bi < n; bi += 1) {
                    if (inLoop[bi] == 0u8) continue;
                    let k = fn.blkFirstInst[bi];
                    while (k >= 0) {
                      if ((fn.instOp[k] as i32) == MIR_OP_STACK_LOAD && fn.argPool[fn.instArgStart[k]] == s) {
                        ldCnt += 1;
                      }
                      k = fn.instNext[k];
                    }
                  }
                  if (ldCnt == 1) {
                    stCand = s;
                    stVal = vv;
                    ivSlot = s;
                    ivLoad = ldV;
                    ivInit = initV;
                    ivStep = stepV;
                    ivTy = fn.valTy[ldV];
                    break;
                  }
                }
              }
            }
          }
        }
      }
      li = fn.instNext[li];
    }
    if (ivSlot < 0 || stCand < 0 || stVal < 0) return 0;

    // Collect candidate `mul(ivLoad, nonConstInv)` instructions in the loop.
    let scIv = scratchMark();
    let maxMul = 8;
    let mulInsts = scratchAlloc((maxMul as usize) * 4) as i32*;
    let mulDsts = scratchAlloc((maxMul as usize) * 4) as i32*;
    let mulInvs = scratchAlloc((maxMul as usize) * 4) as i32*;
    let mulParams = scratchAlloc((maxMul as usize) * 4) as i32*;
    let mulInits = scratchAlloc((maxMul as usize) * 4) as i32*;
    let mulSteps = scratchAlloc((maxMul as usize) * 4) as i32*;
    let mulNextInsts = scratchAlloc((maxMul as usize) * 4) as i32*;
    let mulCnt = 0;

    for (let bi = 0; bi < n; bi += 1) {
      if (inLoop[bi] == 0u8) continue;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if (
          mulCnt < maxMul &&
          (fn.instOp[ii] as i32) == MIR_OP_MUL &&
          instOvfMode(fn.instFlags[ii] as i32) != OVF_TRAP &&
          fn.instTy[ii] == ivTy &&
          (fn.instArgCount[ii] as i32) == 2
        ) {
          let dst = fn.instDstVal[ii];
          let a0 = fn.argPool[fn.instArgStart[ii]];
          let a1 = fn.argPool[fn.instArgStart[ii] + 1];
          let inv = -1;
          if (a0 == ivLoad && a1 >= 0 && a1 < fn.valCount && isNonConstDef(fn, a1)) inv = a1;
          else if (a1 == ivLoad && a0 >= 0 && a0 < fn.valCount && isNonConstDef(fn, a0)) inv = a0;
          if (
            inv >= 0 &&
            fn.valDefBlock[inv] >= 0 &&
            mirDominates(fn, fn.valDefBlock[inv], pre) &&
            dst >= 0 && allUsesInLoop(fn, inLoop, dst)
          ) {
            mulInsts[mulCnt] = ii;
            mulDsts[mulCnt] = dst;
            mulInvs[mulCnt] = inv;
            mulCnt += 1;
          }
        }
        ii = fn.instNext[ii];
      }
    }

    if (mulCnt == 0) {
      scratchReset(scIv);
      return 0;
    }

    let bld = new MirBuilder(mod, fn);
    let changes = 0;
    let valMap = mirInitValMap(fn.valCount + 32);
    let mapLim = fn.valCount;

    // 1. Strength-reduce each `mul(ivLoad, inv)` to a loop-header carried accumulator.
    for (let mi = 0; mi < mulCnt; mi += 1) {
      let inv = mulInvs[mi];
      bld.positionAtBlock(pre);
      let mInit = bld.appendInst2(MIR_OP_MUL, ivTy, 0, 0, 0 as i64, 0, ivInit, inv);
      let mStep = bld.appendInst2(MIR_OP_MUL, ivTy, 0, 0, 0 as i64, 0, ivStep, inv);
      let mParam = appendBlkParamContig(fn, bld, h, ivTy);
      bld.positionAtBlock(latch);
      let mNext = bld.appendInst2(MIR_OP_ADD, ivTy, 0, 0, 0 as i64, 0, mParam, mStep);
      appendJmpArgContig(fn, pre, mInit);
      appendJmpArgContig(fn, latch, mNext);
      mulParams[mi] = mParam;
      mulInits[mi] = mInit;
      mulSteps[mi] = mStep;
      mulNextInsts[mi] = fn.valDefInst[mNext];
      let dst = mulDsts[mi];
      if (dst >= 0 && dst < mapLim) valMap[dst] = mParam;
      mirUnlinkInst(fn, mulInsts[mi]);
      changes += 1;
    }

    // Apply mul replacements before scanning affine `index.addr` instructions.
    mirReplaceAllUses(fn, valMap);

    // 2. Strength-reduce affine `index.addr(base, inv + ivLoad)` and `index.addr(base, inv + mulParam)`
    //    into header-carried pointer induction variables (stepped by `ivStep` or `mulStep`).
    let ptrValMap = mirInitValMap(fn.valCount + 32);
    let ptrMapLim = fn.valCount;
    let ptrChanges = 0;
    for (let bi = 0; bi < n && ptrChanges < 8; bi += 1) {
      if (inLoop[bi] == 0u8) continue;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0 && ptrChanges < 8) {
        let nxt = fn.instNext[ii];
        if ((fn.instOp[ii] as i32) == MIR_OP_INDEX_ADDR && (fn.instArgCount[ii] as i32) == 2) {
          let dst = fn.instDstVal[ii];
          let base = fn.argPool[fn.instArgStart[ii]];
          let idxV = fn.argPool[fn.instArgStart[ii] + 1];
          let elemSz = fn.instExtra[ii];
          let ptrTy = fn.instTy[ii];
          if (
            elemSz > 0 &&
            dst >= 0 &&
            base >= 0 && base < fn.valCount &&
            fn.valDefBlock[base] >= 0 &&
            mirDominates(fn, fn.valDefBlock[base], pre) &&
            idxV >= 0 && idxV < fn.valCount &&
            allUsesInLoop(fn, inLoop, dst)
          ) {
            let idi = fn.valDefInst[idxV];
            if (
              idi >= 0 &&
              (fn.instOp[idi] as i32) == MIR_OP_ADD &&
              instOvfMode(fn.instFlags[idi] as i32) != OVF_TRAP &&
              (fn.instArgCount[idi] as i32) == 2
            ) {
              let x0 = fn.argPool[fn.instArgStart[idi]];
              let x1 = fn.argPool[fn.instArgStart[idi] + 1];
              let invOff = -1;
              let pStep = -1;
              let pStartIdx = -1;

              // Check match against `ivLoad` or any `mulParams[mi]`
              for (let side = 0; side < 2 && pStep < 0; side += 1) {
                let candVar = x0 if side == 0 else x1;
                let candInv = x1 if side == 0 else x0;
                if (
                  candInv < 0 || candInv >= fn.valCount ||
                  fn.valTy[candInv] != ivTy ||
                  fn.valDefBlock[candInv] < 0 ||
                  !mirDominates(fn, fn.valDefBlock[candInv], pre)
                ) {
                  continue;
                }
                if (candVar == ivLoad) {
                  invOff = candInv;
                  pStep = ivStep;
                  pStartIdx = ivInit;
                } else {
                  for (let mi = 0; mi < mulCnt; mi += 1) {
                    if (candVar == mulParams[mi]) {
                      invOff = candInv;
                      pStep = mulSteps[mi];
                      pStartIdx = mulInits[mi];
                      break;
                    }
                  }
                }
              }

              if (invOff >= 0 && pStep >= 0 && pStartIdx >= 0) {
                bld.positionAtBlock(pre);
                let initIdx = bld.appendInst2(MIR_OP_ADD, ivTy, 0, 0, 0 as i64, 0, invOff, pStartIdx);
                let ptrInit = bld.appendInst2(MIR_OP_INDEX_ADDR, ptrTy, 0, elemSz, 0 as i64, 0, base, initIdx);
                let ptrParam = appendBlkParamContig(fn, bld, h, ptrTy);
                bld.positionAtBlock(latch);
                let ptrNext = bld.appendInst2(MIR_OP_INDEX_ADDR, ptrTy, 0, elemSz, 0 as i64, 0, ptrParam, pStep);
                appendJmpArgContig(fn, pre, ptrInit);
                appendJmpArgContig(fn, latch, ptrNext);
                if (dst < ptrMapLim) ptrValMap[dst] = ptrParam;
                mirUnlinkInst(fn, ii);
                // If the affine index `add` (`idxV`) now has zero uses, unlink it immediately so
                // dead `mulParams[mi]` pruning below can remove the unused stride IV (`k*n`).
                let idxUsed = false;
                for (let ub = 0; ub < n && !idxUsed; ub += 1) {
                  let ui = fn.blkFirstInst[ub];
                  while (ui >= 0) {
                    let uac = fn.instArgCount[ui] as i32;
                    let uas = fn.instArgStart[ui];
                    for (let ua = 0; ua < uac; ua += 1) {
                      if (fn.argPool[uas + ua] == idxV) { idxUsed = true; break; }
                    }
                    if (idxUsed) break;
                    ui = fn.instNext[ui];
                  }
                  let ut = fn.blkTermOp[ub];
                  if ((ut == TERM_BR || ut == TERM_SWITCH) && fn.blkCondVal[ub] == idxV) idxUsed = true;
                  if (ut == TERM_RET && fn.blkRetVal[ub] == idxV) idxUsed = true;
                }
                if (!idxUsed) mirUnlinkInst(fn, idi);
                ptrChanges += 1;
              }
            }
          }
        }
        ii = nxt;
      }
    }

    if (ptrChanges > 0) {
      mirReplaceAllUses(fn, ptrValMap);
      changes += ptrChanges;

      // Prune any `mulParams[mi]` that became dead after affine `index.addr` replaced it.
      for (let mi = 0; mi < mulCnt; mi += 1) {
        let mp = mulParams[mi];
        let mni = mulNextInsts[mi];
        let mnVal = fn.instDstVal[mni];
        let live = false;
        for (let bi = 0; bi < n && !live; bi += 1) {
          let ii = fn.blkFirstInst[bi];
          while (ii >= 0) {
            if (ii != mni) {
              let ac = fn.instArgCount[ii] as i32;
              let as0 = fn.instArgStart[ii];
              for (let ai = 0; ai < ac; ai += 1) {
                let av = fn.argPool[as0 + ai];
                if (av == mp || av == mnVal) { live = true; break; }
              }
            }
            if (live) break;
            ii = fn.instNext[ii];
          }
          let term = fn.blkTermOp[bi];
          if ((term == TERM_BR || term == TERM_SWITCH) && (fn.blkCondVal[bi] == mp || fn.blkCondVal[bi] == mnVal)) live = true;
          if (term == TERM_RET && (fn.blkRetVal[bi] == mp || fn.blkRetVal[bi] == mnVal)) live = true;
          for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
            let av = fn.argPool[fn.blkArg0Start[bi] + k];
            if (av == mp || (bi != latch && av == mnVal)) live = true;
          }
          for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
            let av = fn.argPool[fn.blkArg1Start[bi] + k];
            if (av == mp || av == mnVal) live = true;
          }
        }
        if (!live) {
          // Find param index in header `h` and compact h params + pre/latch args in place.
          let hpStart = fn.blkParamStart[h];
          let hpCnt = fn.blkParamCount[h];
          let pos = -1;
          for (let k = 0; k < hpCnt; k += 1) {
            if (fn.argPool[hpStart + k] == mp) { pos = k; break; }
          }
          if (pos >= 0 && hpCnt == fn.blkArg0Count[pre] && hpCnt == fn.blkArg0Count[latch]) {
            let prStart = fn.blkArg0Start[pre];
            let ltStart = fn.blkArg0Start[latch];
            for (let k = pos; k + 1 < hpCnt; k += 1) {
              fn.argPool[hpStart + k] = fn.argPool[hpStart + k + 1];
              fn.argPool[prStart + k] = fn.argPool[prStart + k + 1];
              fn.argPool[ltStart + k] = fn.argPool[ltStart + k + 1];
            }
            fn.blkParamCount[h] = hpCnt - 1;
            fn.blkArg0Count[pre] = hpCnt - 1;
            fn.blkArg0Count[latch] = hpCnt - 1;
            mirUnlinkInst(fn, mni);
          }
        }
      }

      // 3. Promote `ivSlot` itself (e.g. `k`) into a header block param if unused outside loop.
      {
        let ivUsedOut = false;
        for (let bi = 0; bi < n && !ivUsedOut; bi += 1) {
          if (inLoop[bi] != 0u8) continue;
          let ii = fn.blkFirstInst[bi];
          while (ii >= 0) {
            if ((fn.instOp[ii] as i32) == MIR_OP_STACK_LOAD && fn.argPool[fn.instArgStart[ii]] == ivSlot) {
              ivUsedOut = true;
              break;
            }
            ii = fn.instNext[ii];
          }
        }
        let ivStoreInst = -1;
        let ivLdInst = fn.valDefInst[ivLoad];
        let li2 = fn.blkFirstInst[latch];
        while (li2 >= 0) {
          if ((fn.instOp[li2] as i32) == MIR_OP_STACK_STORE &&
              fn.argPool[fn.instArgStart[li2]] == ivSlot &&
              fn.argPool[fn.instArgStart[li2] + 1] == stVal) {
            ivStoreInst = li2;
            break;
          }
          li2 = fn.instNext[li2];
        }
        if (!ivUsedOut && ivLdInst >= 0 && ivStoreInst >= 0) {
          let ivParam = appendBlkParamContig(fn, bld, h, ivTy);
          appendJmpArgContig(fn, pre, ivInit);
          appendJmpArgContig(fn, latch, stVal);
          let ivMap = mirInitValMap(fn.valCount + 4);
          if (ivLoad >= 0 && ivLoad < fn.valCount) ivMap[ivLoad] = ivParam;
          mirUnlinkInst(fn, ivLdInst);
          mirUnlinkInst(fn, ivStoreInst);
          mirReplaceAllUses(fn, ivMap);
          changes += 1;
        }
      }

      // 4. Promote single-update scalar accumulator slots (e.g. `sum`) into header block params
      //    when initialized in `pre`, loaded & stored exactly once in a loop body block
      //    that unconditionally reaches `latch`, and all outside loads are dominated by `h`.
      for (let bi = 0; bi < n; bi += 1) {
        if (inLoop[bi] == 0u8 || bi == h || bi == latch) continue;
        if (fn.blkTermOp[bi] != TERM_JMP || fn.blkSucc0[bi] != latch) continue;
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let nxt = fn.instNext[ii];
          if ((fn.instOp[ii] as i32) == MIR_OP_STACK_STORE && !instIsVolatile(fn.instFlags[ii] as i32)) {
            let aslot = fn.argPool[fn.instArgStart[ii]];
            let anext = fn.argPool[fn.instArgStart[ii] + 1];
            if (aslot >= 0 && aslot < vcOrig && aslot != ivSlot && slotSafe[aslot] != 0u8) {
              // Count stores and loads of `aslot` inside the loop.
              let stCnt = 0;
              let ldCnt = 0;
              let ldInst = -1;
              for (let lb = 0; lb < n; lb += 1) {
                if (inLoop[lb] == 0u8) continue;
                let k = fn.blkFirstInst[lb];
                while (k >= 0) {
                  let kop = fn.instOp[k] as i32;
                  if (kop == MIR_OP_STACK_STORE && fn.argPool[fn.instArgStart[k]] == aslot) stCnt += 1;
                  if (kop == MIR_OP_STACK_LOAD && fn.argPool[fn.instArgStart[k]] == aslot) { ldCnt += 1; ldInst = k; }
                  k = fn.instNext[k];
                }
              }
              if (stCnt == 1 && ldCnt == 1 && ldInst >= 0 && fn.instBlockId[ldInst] == bi) {
                let aLdVal = fn.instDstVal[ldInst];
                let aTy = fn.instTy[ldInst];
                // Find last store to `aslot` in `pre`.
                let aInit = -1;
                let pi3 = fn.blkFirstInst[pre];
                while (pi3 >= 0) {
                  if ((fn.instOp[pi3] as i32) == MIR_OP_STACK_STORE && fn.argPool[fn.instArgStart[pi3]] == aslot) {
                    let candA = fn.argPool[fn.instArgStart[pi3] + 1];
                    if (candA >= 0 && candA < fn.valCount && fn.valDefBlock[candA] >= 0 &&
                        mirDominates(fn, fn.valDefBlock[candA], pre) && fn.valTy[candA] == aTy) {
                      aInit = candA;
                    } else {
                      aInit = -1;
                    }
                  }
                  pi3 = fn.instNext[pi3];
                }
                // Check all outside loads of `aslot` are dominated by `h` and no other outside block
                // (besides `pre`) stores to `aslot` (guarantees `aParam` holds the exact final value).
                let outOk = aInit >= 0;
                if (outOk) {
                  for (let ob = 0; ob < n && outOk; ob += 1) {
                    if (inLoop[ob] != 0u8) continue;
                    let k = fn.blkFirstInst[ob];
                    while (k >= 0) {
                      let kop = fn.instOp[k] as i32;
                      if (kop == MIR_OP_STACK_LOAD && fn.argPool[fn.instArgStart[k]] == aslot) {
                        if (!mirDominates(fn, h, ob)) { outOk = false; break; }
                      } else if (kop == MIR_OP_STACK_STORE && fn.argPool[fn.instArgStart[k]] == aslot && ob != pre) {
                        outOk = false; break;
                      }
                      k = fn.instNext[k];
                    }
                  }
                }
                // Also verify `anext` is defined in `bi` and `bi` dominates `latch`.
                if (outOk && anext >= 0 && anext < fn.valCount && fn.valDefBlock[anext] == bi && mirDominates(fn, bi, latch)) {
                  let aParam = appendBlkParamContig(fn, bld, h, aTy);
                  appendJmpArgContig(fn, pre, aInit);
                  appendJmpArgContig(fn, latch, anext);
                  let aMap = mirInitValMap(fn.valCount + 4);
                  if (aLdVal >= 0 && aLdVal < fn.valCount) aMap[aLdVal] = aParam;
                  // Store final accumulated value into `aslot` right after loop exit? No — rewrite
                  // dominated outside loads directly to `aParam` (safe because `bi` is only entered
                  // from `h` and exits return to `h` before leaving the loop!).
                  for (let ob = 0; ob < n; ob += 1) {
                    if (inLoop[ob] != 0u8) continue;
                    let k = fn.blkFirstInst[ob];
                    while (k >= 0) {
                      let kn = fn.instNext[k];
                      if ((fn.instOp[k] as i32) == MIR_OP_STACK_LOAD && fn.argPool[fn.instArgStart[k]] == aslot) {
                        let od = fn.instDstVal[k];
                        if (od >= 0 && od < fn.valCount) aMap[od] = aParam;
                        mirUnlinkInst(fn, k);
                      }
                      k = kn;
                    }
                  }
                  mirUnlinkInst(fn, ldInst);
                  mirUnlinkInst(fn, ii);
                  mirReplaceAllUses(fn, aMap);
                  changes += 1;
                }
              }
            }
          }
          ii = nxt;
        }
      }
    }

    scratchReset(scIv);
    return changes;
  }
}

@alloc(ManualScratch)
export function mirRunLicm(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 1 || fn.valCount <= 0) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);

  let scMark = scratchMark();
  let n = fn.blkCount;
  let vc = fn.valCount;
  let hoisted = 0;
  unsafe {
    let inLoop = scratchAlloc(n as usize) as u8*;
    let worklist = scratchAlloc(((n + 1) as usize) * 4) as i32*;
    // Precompute non-escaping scalar STACK_SLOTs safe for invariant STACK_LOAD hoisting & IVSR.
    let slotSafe = scratchAlloc((vc + 1) as usize) as u8*;
    let slotStored = scratchAlloc((vc + 1) as usize) as u8*;
    for (let v = 0; v <= vc; v += 1) {
      slotSafe[v] = 0u8;
      slotStored[v] = 0u8;
    }
    let anySafeSlot = false;
    for (let bi = 0; bi < n; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == MIR_OP_STACK_SLOT && fn.instImm64[ii] == (0 as i64)) {
          let dst = fn.instDstVal[ii];
          if (dst >= 0 && dst < vc && !instIsVolatile(fn.instFlags[ii] as i32)) {
            slotSafe[dst] = 1u8;
            anySafeSlot = true;
          }
        }
        ii = fn.instNext[ii];
      }
    }
    if (anySafeSlot) {
      for (let bi = 0; bi < n; bi += 1) {
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let op = fn.instOp[ii] as i32;
          let flags = fn.instFlags[ii] as i32;
          let ac = fn.instArgCount[ii] as i32;
          let as0 = fn.instArgStart[ii];
          for (let ai = 0; ai < ac; ai += 1) {
            let av = fn.argPool[as0 + ai];
            if (av >= 0 && av < vc && slotSafe[av] != 0u8) {
              let ok = !instIsVolatile(flags) && (
                (op == MIR_OP_STACK_LOAD && ai == 0 && ac == 1) ||
                (op == MIR_OP_STACK_STORE && ai == 0 && ac == 2)
              );
              if (!ok) slotSafe[av] = 0u8;
            }
          }
          ii = fn.instNext[ii];
        }
        let term = fn.blkTermOp[bi];
        if (term == TERM_BR || term == TERM_SWITCH) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc) slotSafe[cv] = 0u8;
        } else if (term == TERM_RET) {
          let rv = fn.blkRetVal[bi];
          if (rv >= 0 && rv < vc) slotSafe[rv] = 0u8;
        }
        for (let i = 0; i < fn.blkArg0Count[bi]; i += 1) {
          let av = fn.argPool[fn.blkArg0Start[bi] + i];
          if (av >= 0 && av < vc) slotSafe[av] = 0u8;
        }
        for (let i = 0; i < fn.blkArg1Count[bi]; i += 1) {
          let av = fn.argPool[fn.blkArg1Start[bi] + i];
          if (av >= 0 && av < vc) slotSafe[av] = 0u8;
        }
      }
    }

    for (let hi = 0; hi < fn.rpoCount; hi += 1) {
      let h = fn.rpo[hi];
      if (fn.blkLoopDepth[h] <= 0) continue;

      // Collect outside predecessors of h (must be a unique preheader with TERM_JMP -> h).
      let pre = -1;
      let outsideCnt = 0;
      let ps = fn.blkPredStart[h];
      let pc = fn.blkPredCount[h];
      for (let pi = 0; pi < pc; pi += 1) {
        let p = fn.preds[ps + pi];
        if (mirDominates(fn, h, p)) continue; // backedge
        outsideCnt += 1;
        pre = p;
      }
      if (outsideCnt != 1 || pre < 0) continue;
      if (fn.blkTermOp[pre] != TERM_JMP || fn.blkSucc0[pre] != h) continue;
      if (fn.blkRegionId[pre] != fn.blkRegionId[h]) continue;

      // Identify exact natural loop blocks for header `h`: backward DFS from backedge preds stopping at `h`.
      for (let i = 0; i < n; i += 1) inLoop[i] = 0u8;
      inLoop[h] = 1u8;
      let wlTop = 0;
      for (let pi = 0; pi < pc; pi += 1) {
        let p = fn.preds[ps + pi];
        if (mirDominates(fn, h, p) && inLoop[p] == 0u8) {
          inLoop[p] = 1u8;
          worklist[wlTop] = p;
          wlTop += 1;
        }
      }
      while (wlTop > 0) {
        wlTop -= 1;
        let u = worklist[wlTop];
        let ups = fn.blkPredStart[u];
        let upc = fn.blkPredCount[u];
        for (let pi = 0; pi < upc; pi += 1) {
          let q = fn.preds[ups + pi];
          if (inLoop[q] == 0u8 && mirDominates(fn, h, q)) {
            inLoop[q] = 1u8;
            worklist[wlTop] = q;
            wlTop += 1;
          }
        }
      }

      // Mark non-escaping slots stored inside this loop.
      if (anySafeSlot) {
        for (let v = 0; v < vc; v += 1) slotStored[v] = 0u8;
        for (let bi = 0; bi < n; bi += 1) {
          if (inLoop[bi] == 0u8) continue;
          let ii = fn.blkFirstInst[bi];
          while (ii >= 0) {
            if ((fn.instOp[ii] as i32) == MIR_OP_STACK_STORE && (fn.instArgCount[ii] as i32) >= 1) {
              let s = fn.argPool[fn.instArgStart[ii]];
              if (s >= 0 && s < vc) slotStored[s] = 1u8;
            }
            ii = fn.instNext[ii];
          }
        }
      }

      // Iterate to hoist chains of invariant instructions & invariant non-escaping STACK_LOADs.
      let changed = true;
      let iters = 0;
      while (changed && iters < 8) {
        changed = false;
        iters += 1;
        for (let ri = 0; ri < fn.rpoCount; ri += 1) {
          let bi = fn.rpo[ri];
          if (inLoop[bi] == 0u8) continue;
          if (fn.blkRegionId[bi] != fn.blkRegionId[pre]) continue;
          let ii = fn.blkFirstInst[bi];
          while (ii >= 0) {
            let nxt = fn.instNext[ii];
            let op = fn.instOp[ii] as i32;
            let hoist = false;
            if (mirIsPureHoistable(fn, ii)) {
              let ac = fn.instArgCount[ii] as i32;
              let as0 = fn.instArgStart[ii];
              let allInv = true;
              for (let ai = 0; ai < ac; ai += 1) {
                let av = fn.argPool[as0 + ai];
                if (av < 0 || av >= fn.valCount) {
                  allInv = false;
                  break;
                }
                let defBlk = fn.valDefBlock[av];
                if (defBlk < 0 || !mirDominates(fn, defBlk, pre)) {
                  allInv = false;
                  break;
                }
              }
              if (allInv) hoist = true;
            } else if (
              anySafeSlot &&
              op == MIR_OP_STACK_LOAD &&
              !instIsVolatile(fn.instFlags[ii] as i32) &&
              (fn.instArgCount[ii] as i32) == 1
            ) {
              let s = fn.argPool[fn.instArgStart[ii]];
              if (
                s >= 0 && s < vc &&
                slotSafe[s] != 0u8 &&
                slotStored[s] == 0u8 &&
                fn.valDefBlock[s] >= 0 &&
                mirDominates(fn, fn.valDefBlock[s], pre)
              ) {
                hoist = true;
              }
            }
            if (hoist) {
              mirInsertInstBeforeEnd(fn, pre, ii);
              hoisted += 1;
              changed = true;
            }
            ii = nxt;
          }
        }
      }

      // Strength-reduce `mul(iv, nonConstInv)` and affine `index.addr` inside CPU loops
      // (GPU `CC_KERNEL` backends disallow loop-carried storage-buffer pointer phis).
      if (anySafeSlot && fn.cc != CC_KERNEL) {
        hoisted += runLoopIvStrengthReduction(mod, fn, h, pre, inLoop, slotSafe, vc);
      }
    }
  }
  scratchReset(scMark);
  if (mod.tyCount < 0) return 0;
  return hoisted;
}

function valUsedOutside3(fn: MirFunc, b0: i32, b1: i32, b2: i32, val: i32): bool {
  if (val < 0 || val >= fn.valCount) return false;
  unsafe {
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      if (bi == b0 || bi == b1 || bi == b2) continue;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let ac = fn.instArgCount[ii] as i32;
        let as0 = fn.instArgStart[ii];
        for (let ai = 0; ai < ac; ai += 1) {
          if (fn.argPool[as0 + ai] == val) return true;
        }
        ii = fn.instNext[ii];
      }
      let term = fn.blkTermOp[bi];
      if ((term == TERM_BR || term == TERM_SWITCH) && fn.blkCondVal[bi] == val) return true;
      if (term == TERM_RET && fn.blkRetVal[bi] == val) return true;
      let a0s = fn.blkArg0Start[bi];
      for (let i = 0; i < fn.blkArg0Count[bi]; i += 1) {
        if (fn.argPool[a0s + i] == val) return true;
      }
      let a1s = fn.blkArg1Start[bi];
      for (let i = 0; i < fn.blkArg1Count[bi]; i += 1) {
        if (fn.argPool[a1s + i] == val) return true;
      }
    }
  }
  return false;
}

function valUseCountInBlk(fn: MirFunc, blk: i32, val: i32): i32 {
  let cnt = 0;
  unsafe {
    let ii = fn.blkFirstInst[blk];
    while (ii >= 0) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      for (let ai = 0; ai < ac; ai += 1) {
        if (fn.argPool[as0 + ai] == val) cnt += 1;
      }
      ii = fn.instNext[ii];
    }
    let term = fn.blkTermOp[blk];
    if ((term == TERM_BR || term == TERM_SWITCH) && fn.blkCondVal[blk] == val) cnt += 1;
    if (term == TERM_RET && fn.blkRetVal[blk] == val) cnt += 1;
    let a0s = fn.blkArg0Start[blk];
    for (let i = 0; i < fn.blkArg0Count[blk]; i += 1) {
      if (fn.argPool[a0s + i] == val) cnt += 1;
    }
    let a1s = fn.blkArg1Start[blk];
    for (let i = 0; i < fn.blkArg1Count[blk]; i += 1) {
      if (fn.argPool[a1s + i] == val) cnt += 1;
    }
  }
  return cnt;
}

function isUnrollAllowedOp(op: i32, flags: i32, extra: i32): bool {
  if (op == MIR_OP_NOP) return true;
  if (op == MIR_OP_LOAD) return !instIsVolatile(flags);
  if (op == MIR_OP_INDEX_ADDR) return true;
  if (op == MIR_OP_CONST_INT) return true;
  if (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL ||
      op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR ||
      op == MIR_OP_SHL || op == MIR_OP_LSHR || op == MIR_OP_ASHR) {
    return instOvfMode(flags) != OVF_TRAP;
  }
  if (op == MIR_OP_CAST) {
    return extra == CAST_TRUNC || extra == CAST_SEXT || extra == CAST_ZEXT || extra == CAST_BITCAST;
  }
  if (op == MIR_OP_BUILTIN) {
    return (
      extra == BUILTIN_POPCNT32 || extra == BUILTIN_POPCNT64 ||
      extra == BUILTIN_CTZ32 || extra == BUILTIN_CTZ64 ||
      extra == BUILTIN_CLZ32 || extra == BUILTIN_CLZ64 ||
      extra == BUILTIN_ROTL32 || extra == BUILTIN_ROTL64 ||
      extra == BUILTIN_ROTR32 || extra == BUILTIN_ROTR64
    );
  }
  return false;
}

// 4x scalar unrolling for simple loop-invariant-stride single-store inner loops:
//   while (m < lim) / while (m <= lim) { base[m] = invVal; m += stride; }
// Handles u8/i16/i32/i64/f32/f64 element stores with overflow-safe signed/unsigned entry
// guards (`stride > 0`, `stride <= MAX/4`, `lim - 3*stride` no underflow, `lim + stride`
// no overflow) and falls back into the original scalar header `h` for cleanup tails.
@alloc(ManualScratch)
function tryUnrollStrideStoreLoop(mod: MirModule, fn: MirFunc, h: i32): bool {
  unsafe {
    let depth = fn.blkLoopDepth[h];
    if (depth <= 0 || fn.blkPredCount[h] != 2 || fn.blkParamCount[h] != 1) return false;
    let ps = fn.blkPredStart[h];
    let pre = -1;
    let latch = -1;
    for (let pi = 0; pi < 2; pi += 1) {
      let p = fn.preds[ps + pi];
      if (mirDominates(fn, h, p)) latch = p;
      else pre = p;
    }
    if (pre < 0 || latch < 0 || pre == latch || pre == h) return false;
    let regId = fn.blkRegionId[h];
    if (fn.blkRegionId[pre] != regId || fn.blkRegionId[latch] != regId) return false;
    let preIsSucc0 = true;
    let preTop = fn.blkTermOp[pre];
    if (preTop == TERM_JMP) {
      if (fn.blkSucc0[pre] != h || fn.blkArg0Count[pre] != 1) return false;
      preIsSucc0 = true;
    } else if (preTop == TERM_BR) {
      let s0 = fn.blkSucc0[pre];
      let s1 = fn.blkSucc1[pre];
      if (s0 == s1) return false;
      if (s0 == h && fn.blkArg0Count[pre] == 1) preIsSucc0 = true;
      else if (s1 == h && fn.blkArg1Count[pre] == 1) preIsSucc0 = false;
      else return false;
    } else {
      return false;
    }
    if (fn.blkTermOp[latch] != TERM_JMP || fn.blkSucc0[latch] != h || fn.blkArg0Count[latch] != 1) return false;
    if (fn.blkTermOp[h] != TERM_BR || fn.blkArg0Count[h] != 0 || fn.blkArg1Count[h] != 0) return false;

    let body = fn.blkSucc0[h];
    let exitBlk = fn.blkSucc1[h];
    if (body == h || body == pre || body == exitBlk) return false;
    if (exitBlk == h || exitBlk == body || exitBlk == latch || exitBlk == pre) return false;
    if (fn.blkPredCount[body] != 1 || fn.blkRegionId[body] != regId) return false;
    if (fn.blkLoopDepth[body] != depth || fn.blkLoopDepth[exitBlk] >= depth) return false;
    if (body != latch) {
      if (fn.blkTermOp[body] != TERM_JMP || fn.blkSucc0[body] != latch || fn.blkArg0Count[body] != 0) return false;
      if (fn.blkFirstInst[latch] >= 0 || fn.blkPredCount[latch] != 1 || fn.blkLoopDepth[latch] != depth) return false;
    }

    // Header must contain `icmp slt/sle/ult/ule (ivParam, bound)`, optionally preceded by SP_RESTORE.
    let cmpInst = fn.blkFirstInst[h];
    if (cmpInst < 0) return false;
    let headerSpRestoreVal = -1;
    if ((fn.instOp[cmpInst] as i32) == MIR_OP_BUILTIN && fn.instExtra[cmpInst] == BUILTIN_MIR_SP_RESTORE) {
      if ((fn.instArgCount[cmpInst] as i32) >= 1) {
        let spv = fn.argPool[fn.instArgStart[cmpInst]];
        if (spv < 0 || spv >= fn.valCount || fn.valDefBlock[spv] < 0 || !mirDominates(fn, fn.valDefBlock[spv], pre)) {
          return false;
        }
        headerSpRestoreVal = spv;
      }
      cmpInst = fn.instNext[cmpInst];
      if (cmpInst < 0) return false;
    }
    if (fn.instNext[cmpInst] >= 0 || (fn.instOp[cmpInst] as i32) != MIR_OP_ICMP) return false;
    let cmpCc = fn.instExtra[cmpInst];
    if (cmpCc != MIR_CC_SLT && cmpCc != MIR_CC_SLE && cmpCc != MIR_CC_ULT && cmpCc != MIR_CC_ULE) return false;
    let isUnsigned = cmpCc == MIR_CC_ULT || cmpCc == MIR_CC_ULE;
    let cmpDst = fn.instDstVal[cmpInst];
    if (cmpDst != fn.blkCondVal[h]) return false;
    if (valUsedOutside3(fn, h, body, latch, cmpDst) ||
        valUseCountInBlk(fn, h, cmpDst) != 1 ||
        valUseCountInBlk(fn, body, cmpDst) != 0 ||
        valUseCountInBlk(fn, latch, cmpDst) != 0) return false;

    let ivParam = fn.argPool[fn.blkParamStart[h]];
    let ivInit = fn.argPool[fn.blkArg0Start[pre] if preIsSucc0 else fn.blkArg1Start[pre]];
    let ivNext = fn.argPool[fn.blkArg0Start[latch]];
    let bound = fn.argPool[fn.instArgStart[cmpInst] + 1];
    if (fn.argPool[fn.instArgStart[cmpInst]] != ivParam) return false;
    if (ivParam < 0 || ivParam >= fn.valCount || ivInit < 0 || ivInit >= fn.valCount ||
        ivNext < 0 || ivNext >= fn.valCount || bound < 0 || bound >= fn.valCount) return false;
    let ivTy = fn.valTy[ivParam];
    if (!isInt32Or64(mod, ivTy) || fn.valTy[bound] != ivTy || fn.valTy[ivInit] != ivTy) return false;
    if (fn.valDefBlock[ivInit] < 0 || !mirDominates(fn, fn.valDefBlock[ivInit], pre)) return false;
    if (fn.valDefBlock[bound] < 0 || !mirDominates(fn, fn.valDefBlock[bound], pre)) return false;

    // Match single non-volatile `store(index.addr(base, ivParam), stVal)` and `ivNext = add(ivParam, stride)`.
    let storeInst = -1;
    let ptrInst = -1;
    let addInst = fn.valDefInst[ivNext];
    if (addInst < 0 || fn.instBlockId[addInst] != body) return false;
    if ((fn.instOp[addInst] as i32) != MIR_OP_ADD || instOvfMode(fn.instFlags[addInst] as i32) == OVF_TRAP ||
        (fn.instArgCount[addInst] as i32) != 2 || fn.instTy[addInst] != ivTy) return false;

    let aa0 = fn.argPool[fn.instArgStart[addInst]];
    let aa1 = fn.argPool[fn.instArgStart[addInst] + 1];
    let strideVal = -1;
    if (aa0 == ivParam) strideVal = aa1;
    else if (aa1 == ivParam) strideVal = aa0;
    else return false;
    if (strideVal < 0 || strideVal >= fn.valCount || fn.valTy[strideVal] != ivTy) return false;
    let strideDef = fn.valDefInst[strideVal];
    let strideIsBodyConst = strideDef >= 0 && fn.instBlockId[strideDef] == body && (fn.instOp[strideDef] as i32) == MIR_OP_CONST_INT;
    if (!strideIsBodyConst && (fn.valDefBlock[strideVal] < 0 || !mirDominates(fn, fn.valDefBlock[strideVal], pre))) {
      return false;
    }

    let baseVal = -1;
    let ptrTy = -1;
    let elemSz = 0;
    let stVal = -1;
    let stLoc = 0;
    let ptrLoc = 0;
    let bi = fn.blkFirstInst[body];
    while (bi >= 0) {
      let op = fn.instOp[bi] as i32;
      if (op == MIR_OP_NOP || bi == addInst) {
        bi = fn.instNext[bi];
        continue;
      }
      if (op == MIR_OP_CONST_INT && fn.instDstVal[bi] >= 0) {
        // Only allow body-local constants that feed store value or stride.
        bi = fn.instNext[bi];
        continue;
      }
      if (op == MIR_OP_INDEX_ADDR) {
        if (ptrInst >= 0 || (fn.instArgCount[bi] as i32) != 2 || fn.instExtra[bi] <= 0) return false;
        let b0 = fn.argPool[fn.instArgStart[bi]];
        let ix = fn.argPool[fn.instArgStart[bi] + 1];
        if (ix != ivParam || b0 < 0 || b0 >= fn.valCount) return false;
        if (fn.valDefBlock[b0] < 0 || !mirDominates(fn, fn.valDefBlock[b0], pre)) return false;
        let dPtr = fn.instDstVal[bi];
        if (dPtr < 0 || valUsedOutside3(fn, h, body, latch, dPtr)) return false;
        ptrInst = bi;
        baseVal = b0;
        ptrTy = fn.instTy[bi];
        elemSz = fn.instExtra[bi];
        ptrLoc = fn.getInstLocId(bi);
        bi = fn.instNext[bi];
        continue;
      }
      if (op == MIR_OP_STORE) {
        if (storeInst >= 0 || instIsVolatile(fn.instFlags[bi] as i32) || (fn.instArgCount[bi] as i32) != 2) return false;
        storeInst = bi;
        stVal = fn.argPool[fn.instArgStart[bi] + 1];
        stLoc = fn.getInstLocId(bi);
        bi = fn.instNext[bi];
        continue;
      }
      return false;
    }
    if (storeInst < 0 || ptrInst < 0) return false;
    if (fn.argPool[fn.instArgStart[storeInst]] != fn.instDstVal[ptrInst]) return false;
    if (stVal < 0 || stVal >= fn.valCount) return false;
    let stDef = fn.valDefInst[stVal];
    let stIsBodyConst = stDef >= 0 && fn.instBlockId[stDef] == body && (fn.instOp[stDef] as i32) == MIR_OP_CONST_INT;
    if (!stIsBodyConst && (fn.valDefBlock[stVal] < 0 || !mirDominates(fn, fn.valDefBlock[stVal], pre))) {
      return false;
    }
    if (valUsedOutside3(fn, h, body, latch, ivParam) || valUsedOutside3(fn, h, body, latch, ivNext)) return false;
    if (valUseCountInBlk(fn, body, ivNext) != (1 if body == latch else 0)) return false;
    if (valUseCountInBlk(fn, body, ivParam) != 2) return false;

    // Emit overflow-safe guard `preUnr` and bottom-tested 4x unrolled loop `uBody`,
    // falling back to original scalar `h` for tiny trips or remaining 0..3 elements.
    let bld = new MirBuilder(mod, fn);
    let preUnr = bld.addBlock(regId);
    let uBody = bld.addBlock(regId);
    let is64 = mod.tyBits[ivTy] == 64;
    let maxDiv4: i64 = (
      (0x3fffffffffffffff as i64) if (is64 && isUnsigned) else
      ((0x1fffffffffffffff as i64) if is64 else
      ((0x3fffffff as i64) if isUnsigned else (0x1fffffff as i64)))
    );
    let gtCc = MIR_CC_UGT if isUnsigned else MIR_CC_SGT;
    let leCc = MIR_CC_ULE if isUnsigned else MIR_CC_SLE;

    if (preTop == TERM_JMP) {
      bld.setTermJmp(pre, preUnr, fn.argCount, 0);
    } else if (preIsSucc0) {
      fn.blkSucc0[pre] = preUnr;
      fn.blkArg0Count[pre] = 0;
    } else {
      fn.blkSucc1[pre] = preUnr;
      fn.blkArg1Count[pre] = 0;
    }

    bld.positionAtBlock(preUnr);
    if (headerSpRestoreVal >= 0) {
      bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_VOID, 0, BUILTIN_MIR_SP_RESTORE, 0 as i64, 0, headerSpRestoreVal);
    }
    let sUse = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, fn.instImm64[strideDef], 0) if strideIsBodyConst else strideVal;
    let vUse = bld.appendInst0(MIR_OP_CONST_INT, fn.instTy[stDef], 0, 0, fn.instImm64[stDef], 0) if stIsBodyConst else stVal;
    let c0 = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, 0 as i64, 0);
    let cMaxDiv4 = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, maxDiv4, 0);
    let sPos = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, gtCc, 0 as i64, 0, sUse, c0);
    let sSafe = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, sUse, cMaxDiv4);
    let s2 = bld.appendInst2(MIR_OP_ADD, ivTy, 0, 0, 0 as i64, 0, sUse, sUse);
    let s3 = bld.appendInst2(MIR_OP_ADD, ivTy, 0, 0, 0 as i64, 0, s2, sUse);
    let s4 = bld.appendInst2(MIR_OP_ADD, ivTy, 0, 0, 0 as i64, 0, s2, s2);
    let u4Lim = bld.appendInst2(MIR_OP_SUB, ivTy, 0, 0, 0 as i64, 0, bound, s3);
    let noUnder = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, leCc, 0 as i64, 0, u4Lim, bound);
    let limPlusS = bld.appendInst2(MIR_OP_ADD, ivTy, 0, 0, 0 as i64, 0, bound, sUse);
    let noOver = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, gtCc, 0 as i64, 0, limPlusS, bound);
    let has4 = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, ivInit, u4Lim);
    let ok0 = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, sPos, sSafe);
    let ok1 = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, noUnder, noOver);
    let ok2 = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, ok0, ok1);
    let okAll = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, ok2, has4);
    let initPtr = bld.appendInst2(MIR_OP_INDEX_ADDR, ptrTy, 0, elemSz, 0 as i64, ptrLoc, baseVal, ivInit);
    let uInitStart = fn.argCount;
    fn.pushArg(ivInit);
    fn.pushArg(initPtr);
    let hInitStart = fn.argCount;
    fn.pushArg(ivInit);
    bld.setTermBr(preUnr, okAll, uBody, uInitStart, 2, h, hInitStart, 1);

    // Pointer-stepped 4x unrolled body: avoids recomputing `base + (m + k*stride)*elemSz` per store.
    let uM = bld.addBlockParam(uBody, ivTy);
    let curPtr = bld.addBlockParam(uBody, ptrTy);
    bld.positionAtBlock(uBody);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, stLoc, curPtr, vUse);
    let p1 = bld.appendInst2(MIR_OP_INDEX_ADDR, ptrTy, 0, elemSz, 0 as i64, ptrLoc, curPtr, sUse);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, stLoc, p1, vUse);
    let p2 = bld.appendInst2(MIR_OP_INDEX_ADDR, ptrTy, 0, elemSz, 0 as i64, ptrLoc, curPtr, s2);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, stLoc, p2, vUse);
    let p3 = bld.appendInst2(MIR_OP_INDEX_ADDR, ptrTy, 0, elemSz, 0 as i64, ptrLoc, curPtr, s3);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, stLoc, p3, vUse);
    let nextPtr = bld.appendInst2(MIR_OP_INDEX_ADDR, ptrTy, 0, elemSz, 0 as i64, ptrLoc, curPtr, s4);
    let m4 = bld.appendInst2(MIR_OP_ADD, ivTy, 0, 0, 0 as i64, 0, uM, s4);
    let uCond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, m4, u4Lim);
    let backStart = fn.argCount;
    fn.pushArg(m4);
    fn.pushArg(nextPtr);
    let exitStart = fn.argCount;
    fn.pushArg(m4);
    bld.setTermBr(uBody, uCond, uBody, backStart, 2, h, exitStart, 1);

    fn.cfgDirty = 1;
    return true;
  }
}

// 4x scalar unrolling for tight single-block inner counted loops with unit counter step,
// invariant-stride pointer/index IVs, and at most one wrapping integer-add reduction
// accumulator (split into dual accumulators to break the loop-carried add dependency chain).
@alloc(ManualScratch)
export function mirRunUnroll(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 2 || fn.valCount <= 0 || fn.cc == CC_KERNEL) return 0;
  let unrolled = 0;
  let maxUnrolls = 4;

  for (let pass = 0; pass < maxUnrolls; pass += 1) {
    if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
    let didOne = false;
    let scUnr = scratchMark();
    unsafe {
      let maxParams = 8;
      let maxBody = 16;
      let origParam = scratchAlloc((maxParams as usize) * 4) as i32*;
      let initVal = scratchAlloc((maxParams as usize) * 4) as i32*;
      let nextVal = scratchAlloc((maxParams as usize) * 4) as i32*;
      let paramKind = scratchAlloc(maxParams as usize) as u8*; // 1=counter, 2=ptrIV, 3=acc
      let ptrStep = scratchAlloc((maxParams as usize) * 4) as i32*;
      let ptrElemSz = scratchAlloc((maxParams as usize) * 4) as i32*;
      let ptrTy = scratchAlloc((maxParams as usize) * 4) as i32*;
      let ptrNextInst = scratchAlloc((maxParams as usize) * 4) as i32*;
      let isConstStep = scratchAlloc(maxParams as usize) as u8*;
      let constStep = scratchAlloc((maxParams as usize) * 8) as i64*;
      let bodyInsts = scratchAlloc((maxBody as usize) * 4) as i32*;
      let uParam = scratchAlloc((maxParams as usize) * 4) as i32*;
      let curPtr = scratchAlloc((maxParams as usize) * 4) as i32*;
      let nextPtr = scratchAlloc((maxParams as usize) * 4) as i32*;

      for (let hi = 0; hi < fn.rpoCount && !didOne; hi += 1) {
        let h = fn.rpo[hi];
        let depth = fn.blkLoopDepth[h];
        if (depth <= 0) continue;
        let pc = fn.blkPredCount[h];
        if (pc != 2) continue;
        let pCount = fn.blkParamCount[h];
        if (pCount == 1) {
          if (tryUnrollStrideStoreLoop(mod, fn, h)) {
            unrolled += 1;
            didOne = true;
          }
          continue;
        }
        if (pCount < 2 || pCount > maxParams) continue;

        let ps = fn.blkPredStart[h];
        let pre = -1;
        let latch = -1;
        for (let pi = 0; pi < pc; pi += 1) {
          let p = fn.preds[ps + pi];
          if (mirDominates(fn, h, p)) latch = p;
          else pre = p;
        }
        if (pre < 0 || latch < 0 || pre == latch || pre == h) continue;
        let regId = fn.blkRegionId[h];
        if (fn.blkRegionId[pre] != regId || fn.blkRegionId[latch] != regId) continue;
        if (fn.blkTermOp[pre] != TERM_JMP || fn.blkSucc0[pre] != h || fn.blkArg0Count[pre] != pCount) continue;
        if (fn.blkTermOp[latch] != TERM_JMP || fn.blkSucc0[latch] != h || fn.blkArg0Count[latch] != pCount) continue;
        if (fn.blkTermOp[h] != TERM_BR || fn.blkArg0Count[h] != 0 || fn.blkArg1Count[h] != 0) continue;

        let body = fn.blkSucc0[h];
        let exitBlk = fn.blkSucc1[h];
        if (body == h || body == pre || body == exitBlk) continue;
        if (exitBlk == h || exitBlk == body || exitBlk == latch || exitBlk == pre) continue;
        if (fn.blkPredCount[body] != 1 || fn.blkRegionId[body] != regId) continue;
        if (fn.blkLoopDepth[body] != depth || fn.blkLoopDepth[exitBlk] >= depth) continue;

        if (body != latch) {
          if (fn.blkTermOp[body] != TERM_JMP || fn.blkSucc0[body] != latch || fn.blkArg0Count[body] != 0) continue;
          if (fn.blkFirstInst[latch] >= 0 || fn.blkPredCount[latch] != 1) continue;
          if (fn.blkLoopDepth[latch] != depth) continue;
        }

        // Header must contain `icmp slt/ult (ivParam, bound)`, optionally preceded by `BUILTIN_MIR_SP_RESTORE`.
        let cmpInst = fn.blkFirstInst[h];
        if (cmpInst < 0) continue;
        let headerSpRestoreVal = -1;
        if ((fn.instOp[cmpInst] as i32) == MIR_OP_BUILTIN && fn.instExtra[cmpInst] == BUILTIN_MIR_SP_RESTORE) {
          if ((fn.instArgCount[cmpInst] as i32) >= 1) {
            let spv = fn.argPool[fn.instArgStart[cmpInst]];
            if (spv < 0 || spv >= fn.valCount || fn.valDefBlock[spv] < 0 || !mirDominates(fn, fn.valDefBlock[spv], pre)) {
              continue;
            }
            headerSpRestoreVal = spv;
          }
          cmpInst = fn.instNext[cmpInst];
          if (cmpInst < 0) continue;
        }
        if (fn.instNext[cmpInst] >= 0) continue;
        if ((fn.instOp[cmpInst] as i32) != MIR_OP_ICMP) continue;
        let cmpCc = fn.instExtra[cmpInst];
        if (cmpCc != MIR_CC_SLT && cmpCc != MIR_CC_ULT) continue;
        let cmpDst = fn.instDstVal[cmpInst];
        if (cmpDst != fn.blkCondVal[h]) continue;
        if (valUsedOutside3(fn, h, body, latch, cmpDst) ||
            valUseCountInBlk(fn, h, cmpDst) != 1 ||
            valUseCountInBlk(fn, body, cmpDst) != 0 ||
            valUseCountInBlk(fn, latch, cmpDst) != 0) continue;

        let ivParam = fn.argPool[fn.instArgStart[cmpInst]];
        let bound = fn.argPool[fn.instArgStart[cmpInst] + 1];
        if (ivParam < 0 || ivParam >= fn.valCount || bound < 0 || bound >= fn.valCount) continue;
        let ivTy = fn.valTy[ivParam];
        if (!isInt32Or64(mod, ivTy) || fn.valTy[bound] != ivTy) continue;
        if (fn.valDefBlock[bound] < 0 || !mirDominates(fn, fn.valDefBlock[bound], pre)) continue;

        // Gather body instructions and check allowlist.
        let bCnt = 0;
        let okBody = true;
        let bi = fn.blkFirstInst[body];
        while (bi >= 0) {
          if (bCnt >= maxBody) { okBody = false; break; }
          let op = fn.instOp[bi] as i32;
          let fl = fn.instFlags[bi] as i32;
          if (!isUnrollAllowedOp(op, fl, fn.instExtra[bi])) { okBody = false; break; }
          if (op == MIR_OP_INDEX_ADDR && ((fn.instArgCount[bi] as i32) != 2 || fn.instExtra[bi] <= 0)) {
            okBody = false; break;
          }
          if ((fn.instArgCount[bi] as i32) > 2) {
            okBody = false; break;
          }
          bodyInsts[bCnt] = bi;
          bCnt += 1;
          bi = fn.instNext[bi];
        }
        if (!okBody || bCnt == 0) continue;

        let hpStart = fn.blkParamStart[h];
        let prStart = fn.blkArg0Start[pre];
        let ltStart = fn.blkArg0Start[latch];
        let ivIdx = -1;
        let ivNextInst = -1;
        let accIdx = -1;
        let accTerm = -1;
        let accAddInst = -1;
        let accTy = -1;
        let okParams = true;

        for (let pi = 0; pi < pCount; pi += 1) {
          let pv = fn.argPool[hpStart + pi];
          let iv0 = fn.argPool[prStart + pi];
          let nv = fn.argPool[ltStart + pi];
          origParam[pi] = pv;
          initVal[pi] = iv0;
          nextVal[pi] = nv;
          paramKind[pi] = 0u8;
          ptrStep[pi] = -1;
          ptrElemSz[pi] = 0;
          ptrTy[pi] = -1;
          ptrNextInst[pi] = -1;
          isConstStep[pi] = 0u8;
          constStep[pi] = 0 as i64;

          if (pv < 0 || pv >= fn.valCount || iv0 < 0 || iv0 >= fn.valCount || nv < 0 || nv >= fn.valCount) {
            okParams = false; break;
          }
          if (fn.valDefBlock[iv0] < 0 || !mirDominates(fn, fn.valDefBlock[iv0], pre)) {
            okParams = false; break;
          }
          let ndi = fn.valDefInst[nv];
          if (ndi < 0 || fn.instBlockId[ndi] != body) {
            okParams = false; break;
          }
          let nop = fn.instOp[ndi] as i32;
          let nfl = fn.instFlags[ndi] as i32;

          if (pv == ivParam) {
            // Primary unit-step counter IV.
            if (nop != MIR_OP_ADD || instOvfMode(nfl) == OVF_TRAP || (fn.instArgCount[ndi] as i32) != 2) {
              okParams = false; break;
            }
            let a0 = fn.argPool[fn.instArgStart[ndi]];
            let a1 = fn.argPool[fn.instArgStart[ndi] + 1];
            let stepV = -1;
            if (a0 == pv) stepV = a1;
            else if (a1 == pv) stepV = a0;
            if (stepV < 0 || stepV >= fn.valCount) { okParams = false; break; }
            let sdi = fn.valDefInst[stepV];
            if (sdi < 0 || (fn.instOp[sdi] as i32) != MIR_OP_CONST_INT || fn.instImm64[sdi] != (1 as i64)) {
              okParams = false; break;
            }
            if (valUsedOutside3(fn, h, body, latch, pv)) { okParams = false; break; }
            if (valUsedOutside3(fn, h, body, latch, nv)) { okParams = false; break; }
            if (valUseCountInBlk(fn, body, nv) != (1 if body == latch else 0)) { okParams = false; break; }
            paramKind[pi] = 1u8;
            ivIdx = pi;
            ivNextInst = ndi;
          } else if (nop == MIR_OP_INDEX_ADDR) {
            // Affine pointer/index IV stepped by a loop-invariant value.
            if ((fn.instArgCount[ndi] as i32) != 2 || fn.instExtra[ndi] <= 0) {
              okParams = false; break;
            }
            let base = fn.argPool[fn.instArgStart[ndi]];
            let stepV = fn.argPool[fn.instArgStart[ndi] + 1];
            if (base != pv || stepV < 0 || stepV >= fn.valCount) { okParams = false; break; }
            if (fn.valDefBlock[stepV] < 0 || !mirDominates(fn, fn.valDefBlock[stepV], pre)) {
              okParams = false; break;
            }
            if (valUsedOutside3(fn, h, body, latch, pv)) { okParams = false; break; }
            if (valUseCountInBlk(fn, h, pv) != 0) { okParams = false; break; }
            if (valUsedOutside3(fn, h, body, latch, nv)) { okParams = false; break; }
            if (valUseCountInBlk(fn, body, nv) != (1 if body == latch else 0)) { okParams = false; break; }
            if (valUseCountInBlk(fn, latch, nv) != 1) { okParams = false; break; }
            let sdi = fn.valDefInst[stepV];
            if (sdi >= 0 && (fn.instOp[sdi] as i32) == MIR_OP_CONST_INT) {
              let sv64 = fn.instImm64[sdi];
              if (sv64 >= (-268435456 as i64) && sv64 <= (268435455 as i64)) {
                isConstStep[pi] = 1u8;
                constStep[pi] = sv64;
              }
            }
            paramKind[pi] = 2u8;
            ptrStep[pi] = stepV;
            ptrElemSz[pi] = fn.instExtra[ndi];
            ptrTy[pi] = fn.instTy[ndi];
            ptrNextInst[pi] = ndi;
          } else if (nop == MIR_OP_ADD && accIdx < 0 && instOvfMode(nfl) != OVF_TRAP &&
                     isInt32Or64(mod, fn.valTy[pv]) && (fn.instArgCount[ndi] as i32) == 2) {
            // Single scalar wrapping-add reduction accumulator.
            let a0 = fn.argPool[fn.instArgStart[ndi]];
            let a1 = fn.argPool[fn.instArgStart[ndi] + 1];
            let tv = -1;
            if (a0 == pv && a1 != pv) tv = a1;
            else if (a1 == pv && a0 != pv) tv = a0;
            if (tv < 0 || tv >= fn.valCount) { okParams = false; break; }
            // Ensure accumulator param is only read by `accAddInst` inside the loop.
            if (valUseCountInBlk(fn, h, pv) != 0 ||
                valUseCountInBlk(fn, body, pv) != 1 ||
                (latch != body && valUseCountInBlk(fn, latch, pv) != 0)) {
              okParams = false; break;
            }
            if (valUsedOutside3(fn, h, body, latch, nv)) { okParams = false; break; }
            if (valUseCountInBlk(fn, body, nv) != (1 if body == latch else 0)) { okParams = false; break; }
            if (valUseCountInBlk(fn, latch, nv) != 1) { okParams = false; break; }
            paramKind[pi] = 3u8;
            accIdx = pi;
            accTerm = tv;
            accAddInst = ndi;
            accTy = fn.valTy[pv];
          } else {
            okParams = false; break;
          }
        }
        if (!okParams || ivIdx < 0) continue;

        // Verify no non-next instruction defined in `body` escapes the loop.
        let escapeOk = true;
        for (let k = 0; k < bCnt && escapeOk; k += 1) {
          let dst = fn.instDstVal[bodyInsts[k]];
          if (dst < 0) continue;
          if (valUsedOutside3(fn, h, body, latch, dst)) escapeOk = false;
        }
        if (!escapeOk) continue;

        let ivUsedInBody = valUseCountInBlk(fn, body, origParam[ivIdx]) > 1;
        let origValCount = fn.valCount;
        let valMap = mirInitValMap(origValCount + 4);
        let bld = new MirBuilder(mod, fn);

        // Create blocks in the same region as `h`.
        let guardBlk = bld.addBlock(regId);
        let guard2Blk = bld.addBlock(regId);
        let preUnr = bld.addBlock(regId);
        let ubody = bld.addBlock(regId);
        let uExit = bld.addBlock(regId);

        // Rewrite `pre` -> `guardBlk()`.
        bld.setTermJmp(pre, guardBlk, fn.argCount, 0);

        // `guardBlk`: if init_iv < bound goto guard2Blk else goto h(initVal...)
        bld.positionAtBlock(guardBlk);
        let ltCond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, initVal[ivIdx], bound);
        let g1FStart = fn.argCount;
        for (let pi = 0; pi < pCount; pi += 1) fn.pushArg(initVal[pi]);
        bld.setTermBr(guardBlk, ltCond, guard2Blk, g1FStart, 0, h, g1FStart, pCount);

        // `guard2Blk`: trip = bound - init_iv; has4 = uge(trip, 4); br has4, preUnr, h(initVal...)
        bld.positionAtBlock(guard2Blk);
        let c4 = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, 4 as i64, 0);
        let trip = bld.appendInst2(MIR_OP_SUB, ivTy, 0, 0, 0 as i64, 0, bound, initVal[ivIdx]);
        let has4 = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGE, 0 as i64, 0, trip, c4);
        let g2FStart = fn.argCount;
        for (let pi = 0; pi < pCount; pi += 1) fn.pushArg(initVal[pi]);
        bld.setTermBr(guard2Blk, has4, preUnr, g2FStart, 0, h, g2FStart, pCount);

        // `preUnr`: lim = init_iv + (trip & -4); jmp ubody(initVal..., [0])
        // Bottom-tested loop: `has4` guarantees `trip >= 4`, so `ubody` executes at least once.
        bld.positionAtBlock(preUnr);
        if (headerSpRestoreVal >= 0) {
          bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_VOID, 0, BUILTIN_MIR_SP_RESTORE, 0 as i64, 0, headerSpRestoreVal);
        }
        let cm4 = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, (-4 as i64), 0);
        let aligned = bld.appendInst2(MIR_OP_AND, ivTy, 0, 0, 0 as i64, 0, trip, cm4);
        let lim = bld.appendInst2(MIR_OP_ADD, ivTy, 0, 0, 0 as i64, 0, initVal[ivIdx], aligned);
        let c0Acc = bld.appendInst0(MIR_OP_CONST_INT, accTy, 0, 0, 0 as i64, 0) if (accIdx >= 0) else -1;
        let ubInStart = fn.argCount;
        for (let pi = 0; pi < pCount; pi += 1) fn.pushArg(initVal[pi]);
        if (accIdx >= 0) fn.pushArg(c0Acc);
        let ubParamCnt = pCount + (1 if accIdx >= 0 else 0);
        bld.setTermJmp(preUnr, ubody, ubInStart, ubParamCnt);

        // `ubody`: params uParam[0..pCount-1], [uAcc1]
        for (let pi = 0; pi < pCount; pi += 1) {
          uParam[pi] = bld.addBlockParam(ubody, fn.valTy[origParam[pi]]);
        }
        let uAcc1 = bld.addBlockParam(ubody, accTy) if (accIdx >= 0) else -1;
        bld.positionAtBlock(ubody);
        for (let pi = 0; pi < pCount; pi += 1) {
          curPtr[pi] = uParam[pi];
          nextPtr[pi] = uParam[pi];
        }
        let curA0 = uParam[accIdx] if (accIdx >= 0) else -1;
        let curA1 = uAcc1;

        for (let u = 0; u < 4; u += 1) {
          for (let v = 0; v < origValCount; v += 1) valMap[v] = -1;
          for (let pi = 0; pi < pCount; pi += 1) {
            if (paramKind[pi] == 2u8) {
              if (u > 0 && isConstStep[pi] != 0u8) {
                let cOff = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, constStep[pi] * (u as i64), 0);
                curPtr[pi] = bld.appendInst2(MIR_OP_INDEX_ADDR, ptrTy[pi], 0, ptrElemSz[pi], 0 as i64, 0, uParam[pi], cOff);
              }
              valMap[origParam[pi]] = curPtr[pi];
            }
          }
          if (u == 0) {
            valMap[origParam[ivIdx]] = uParam[ivIdx];
          } else if (ivUsedInBody) {
            let cu = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, u as i64, 0);
            valMap[origParam[ivIdx]] = bld.appendInst2(MIR_OP_ADD, ivTy, 0, 0, 0 as i64, 0, uParam[ivIdx], cu);
          }

          for (let k = 0; k < bCnt; k += 1) {
            let oi = bodyInsts[k];
            let op = fn.instOp[oi] as i32;
            if (op == MIR_OP_NOP || oi == ivNextInst || oi == accAddInst) continue;
            let isPtrStep = false;
            for (let pi = 0; pi < pCount; pi += 1) {
              if (paramKind[pi] == 2u8 && oi == ptrNextInst[pi]) { isPtrStep = true; break; }
            }
            if (isPtrStep) continue;

            let ty = fn.instTy[oi];
            let fl = fn.instFlags[oi] as i32;
            let ex = fn.instExtra[oi];
            let im = fn.instImm64[oi];
            let loc = fn.instLocId[oi];
            let ac = fn.instArgCount[oi] as i32;
            let as0 = fn.instArgStart[oi];
            let dst = -1;
            if (ac == 0) {
              dst = bld.appendInst0(op, ty, fl, ex, im, loc);
            } else if (ac == 1) {
              let a0 = fn.argPool[as0];
              if (a0 >= 0 && a0 < origValCount && valMap[a0] >= 0) a0 = valMap[a0];
              dst = bld.appendInst1(op, ty, fl, ex, im, loc, a0);
            } else {
              let a0 = fn.argPool[as0];
              let a1 = fn.argPool[as0 + 1];
              if (a0 >= 0 && a0 < origValCount && valMap[a0] >= 0) a0 = valMap[a0];
              if (a1 >= 0 && a1 < origValCount && valMap[a1] >= 0) a1 = valMap[a1];
              dst = bld.appendInst2(op, ty, fl, ex, im, loc, a0, a1);
            }
            let od = fn.instDstVal[oi];
            if (od >= 0 && od < origValCount && dst >= 0) valMap[od] = dst;
          }

          if (accIdx >= 0) {
            let termU = accTerm;
            if (termU >= 0 && termU < origValCount && valMap[termU] >= 0) termU = valMap[termU];
            if ((u & 1) == 0) curA0 = bld.appendInst2(MIR_OP_ADD, accTy, 0, 0, 0 as i64, 0, curA0, termU);
            else curA1 = bld.appendInst2(MIR_OP_ADD, accTy, 0, 0, 0 as i64, 0, curA1, termU);
          }

          // Advance non-const-stride pointer IVs right after their load so the old reg dies immediately.
          for (let pi = 0; pi < pCount; pi += 1) {
            if (paramKind[pi] == 2u8 && isConstStep[pi] == 0u8) {
              curPtr[pi] = bld.appendInst2(MIR_OP_INDEX_ADDR, ptrTy[pi], 0, ptrElemSz[pi], 0 as i64, 0, curPtr[pi], ptrStep[pi]);
            }
          }
        }

        // Advance counter and const-stride pointer IVs for the next unrolled iteration.
        let nextIv = bld.appendInst2(MIR_OP_ADD, ivTy, 0, 0, 0 as i64, 0, uParam[ivIdx], c4);
        for (let pi = 0; pi < pCount; pi += 1) {
          if (paramKind[pi] == 2u8) {
            if (isConstStep[pi] != 0u8) {
              let cOff4 = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, constStep[pi] * (4 as i64), 0);
              nextPtr[pi] = bld.appendInst2(MIR_OP_INDEX_ADDR, ptrTy[pi], 0, ptrElemSz[pi], 0 as i64, 0, uParam[pi], cOff4);
            } else {
              nextPtr[pi] = curPtr[pi];
            }
          }
        }

        let uCond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, nextIv, lim);
        let backStart = fn.argCount;
        for (let pi = 0; pi < pCount; pi += 1) {
          if (paramKind[pi] == 1u8) fn.pushArg(nextIv);
          else if (paramKind[pi] == 2u8) fn.pushArg(nextPtr[pi]);
          else fn.pushArg(curA0);
        }
        if (accIdx >= 0) fn.pushArg(curA1);
        bld.setTermBr(ubody, uCond, ubody, backStart, ubParamCnt, uExit, fn.argCount, 0);

        // `uExit`: uniquely dominated by `ubody`; merge dual accumulators and jump to scalar `h`.
        bld.positionAtBlock(uExit);
        let merged = bld.appendInst2(MIR_OP_ADD, accTy, 0, 0, 0 as i64, 0, curA0, curA1) if (accIdx >= 0) else -1;
        let exStart = fn.argCount;
        for (let pi = 0; pi < pCount; pi += 1) {
          if (paramKind[pi] == 1u8) fn.pushArg(nextIv);
          else if (paramKind[pi] == 2u8) fn.pushArg(nextPtr[pi]);
          else fn.pushArg(merged);
        }
        bld.setTermJmp(uExit, h, exStart, pCount);

        fn.cfgDirty = 1;
        unrolled += 1;
        didOne = true;
      }
    }
    scratchReset(scUnr);
    if (!didOne) break;
  }
  if (unrolled > 0) mirAnalyzeFunc(fn);
  return unrolled;
}
