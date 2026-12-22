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
  CC_KERNEL,
  instIsVolatile,
  instOvfMode,
  MIR_OP_ADD,
  MIR_OP_CONST_INT,
  MIR_OP_INDEX_ADDR,
  MIR_OP_MUL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_TY_INT,
  OVF_TRAP,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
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
