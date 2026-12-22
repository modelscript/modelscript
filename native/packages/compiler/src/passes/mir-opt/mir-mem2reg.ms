// SPDX-License-Identifier: AGPL-3.0-or-later
// MIR Mem2Reg: promotes non-address-taken STACK_SLOTs accessed exclusively via
// non-volatile STACK_LOAD/STACK_STORE to pure SSA values via:
//   1. Intra-block store->load forwarding & dead overwritten store elimination
//   2. Single-store dominating promotion across blocks
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { mirAnalyzeFunc, mirDominates } from "../../ir/mir-cfg";
import {
  instIsVolatile,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
} from "../../ir/mir-types";
import { mirInitValMap, mirReplaceAllUses, mirUnlinkInst } from "./mir-opt-util";

@alloc(ManualScratch)
export function mirRunMem2Reg(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 0 || fn.valCount <= 0) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
  let scMark = scratchMark();
  let vc = fn.valCount;

  unsafe { let isSlot = scratchAlloc(vc as usize) as u8*;
  let slotBad = scratchAlloc(vc as usize) as u8*;
  let storeCount = scratchAlloc((vc as usize) * 4) as i32*;
  let onlyStoreBlk = scratchAlloc((vc as usize) * 4) as i32*;
  let onlyStoreVal = scratchAlloc((vc as usize) * 4) as i32*;
  let onlyStoreInst = scratchAlloc((vc as usize) * 4) as i32*;

  for (let v = 0; v < vc; v += 1) {
    isSlot[v] = 0u8;
    slotBad[v] = 0u8;
    storeCount[v] = 0;
    onlyStoreBlk[v] = -1;
    onlyStoreVal[v] = -1;
    onlyStoreInst[v] = -1;
  }

  let anySlot = false;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      if ((fn.instOp[ii] as i32) == MIR_OP_STACK_SLOT) {
        let dst = fn.instDstVal[ii];
        if (dst >= 0 && dst < vc) {
          isSlot[dst] = 1u8;
          anySlot = true;
        }
      }
      ii = fn.instNext[ii];
    }
  }
  if (!anySlot) {
    scratchReset(scMark);
    return 0;
  }

  // Check every use of every STACK_SLOT: only non-volatile STACK_LOAD(s) or STACK_STORE(s, val) allowed.
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let flags = fn.instFlags[ii] as i32;
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      if (op == MIR_OP_STACK_LOAD && ac == 1 && !instIsVolatile(flags)) {
        // valid use
      } else if (op == MIR_OP_STACK_STORE && ac == 2 && !instIsVolatile(flags)) {
        let s = fn.argPool[as0];
        let val = fn.argPool[as0 + 1];
        if (val >= 0 && val < vc && isSlot[val] != 0u8) slotBad[val] = 1u8;
        if (s >= 0 && s < vc && isSlot[s] != 0u8) {
          storeCount[s] += 1;
          onlyStoreBlk[s] = bi;
          onlyStoreVal[s] = val;
          onlyStoreInst[s] = ii;
        }
      } else {
        for (let ai = 0; ai < ac; ai += 1) {
          let av = fn.argPool[as0 + ai];
          if (av >= 0 && av < vc && isSlot[av] != 0u8) slotBad[av] = 1u8;
        }
      }
      ii = fn.instNext[ii];
    }
    let cv = fn.blkCondVal[bi];
    if (cv >= 0 && cv < vc && isSlot[cv] != 0u8) slotBad[cv] = 1u8;
    let rv = fn.blkRetVal[bi];
    if (rv >= 0 && rv < vc && isSlot[rv] != 0u8) slotBad[rv] = 1u8;
    for (let i = 0; i < fn.blkArg0Count[bi]; i += 1) {
      let v = fn.argPool[fn.blkArg0Start[bi] + i];
      if (v >= 0 && v < vc && isSlot[v] != 0u8) slotBad[v] = 1u8;
    }
    for (let i = 0; i < fn.blkArg1Count[bi]; i += 1) {
      let v = fn.argPool[fn.blkArg1Start[bi] + i];
      if (v >= 0 && v < vc && isSlot[v] != 0u8) slotBad[v] = 1u8;
    }
  }

  let valMap = mirInitValMap(vc);
  let promoted = 0;

  // Phase 1: Intra-block store->load forwarding & dead overwritten store removal.
  let curVal = scratchAlloc((vc as usize) * 4) as i32*;
  let lastStoreInst = scratchAlloc((vc as usize) * 4) as i32*;
  for (let v = 0; v < vc; v += 1) {
    curVal[v] = -1;
    lastStoreInst[v] = -1;
  }

  let touched = scratchAlloc((vc as usize) * 4) as i32*;
  for (let ri = 0; ri < fn.rpoCount; ri += 1) {
    let bi = fn.rpo[ri];
    let tCnt = 0;
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let nxt = fn.instNext[ii];
      let op = fn.instOp[ii] as i32;
      let flags = fn.instFlags[ii] as i32;
      if (op == MIR_OP_STACK_STORE && !instIsVolatile(flags)) {
        let s = fn.argPool[fn.instArgStart[ii]];
        let val = fn.argPool[fn.instArgStart[ii] + 1];
        if (s >= 0 && s < vc && isSlot[s] != 0u8 && slotBad[s] == 0u8) {
          if (curVal[s] == -1 && lastStoreInst[s] == -1) {
            touched[tCnt] = s;
            tCnt += 1;
          } else if (lastStoreInst[s] >= 0) {
            // Previous store in same block was overwritten before any load!
            let prevSt = lastStoreInst[s];
            mirUnlinkInst(fn, prevSt);
            if (storeCount[s] > 0) storeCount[s] -= 1;
            promoted += 1;
          }
          curVal[s] = val;
          lastStoreInst[s] = ii;
        }
      } else if (op == MIR_OP_STACK_LOAD && !instIsVolatile(flags)) {
        let s = fn.argPool[fn.instArgStart[ii]];
        let dst = fn.instDstVal[ii];
        if (s >= 0 && s < vc && isSlot[s] != 0u8 && slotBad[s] == 0u8) {
          let fwd = curVal[s];
          if (fwd >= 0 && dst >= 0 && mod.typeEquals(fn.valTy[fwd], fn.valTy[dst])) {
            valMap[dst] = fwd;
            mirUnlinkInst(fn, ii);
            promoted += 1;
          } else {
            // Load observed the last store, so it can't be eliminated as overwritten.
            lastStoreInst[s] = -1;
          }
        }
      }
      ii = nxt;
    }
    for (let k = 0; k < tCnt; k += 1) {
      let s = touched[k];
      curVal[s] = -1;
      lastStoreInst[s] = -1;
    }
  }

  // Re-count surviving stores per slot before single-store global promotion.
  for (let v = 0; v < vc; v += 1) {
    storeCount[v] = 0;
    onlyStoreBlk[v] = -1;
    onlyStoreVal[v] = -1;
    onlyStoreInst[v] = -1;
  }
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      if ((fn.instOp[ii] as i32) == MIR_OP_STACK_STORE) {
        let s = fn.argPool[fn.instArgStart[ii]];
        if (s >= 0 && s < vc && isSlot[s] != 0u8 && slotBad[s] == 0u8) {
          storeCount[s] += 1;
          onlyStoreBlk[s] = bi;
          onlyStoreVal[s] = fn.argPool[fn.instArgStart[ii] + 1];
          onlyStoreInst[s] = ii;
        }
      }
      ii = fn.instNext[ii];
    }
  }

  // Build instruction positions for same-block dominance checks.
  let instPos = scratchAlloc(((fn.instCount + 1) as usize) * 4) as i32*;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let pos = 0;
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      instPos[ii] = pos;
      pos += 1;
      ii = fn.instNext[ii];
    }
  }

  // Phase 2: Single-store dominating slot promotion across blocks.
  for (let s = 0; s < vc; s += 1) {
    if (isSlot[s] == 0u8 || slotBad[s] != 0u8 || storeCount[s] != 1) continue;
    let stBlk = onlyStoreBlk[s];
    let stVal = onlyStoreVal[s];
    let stInst = onlyStoreInst[s];
    if (stBlk < 0 || fn.rpoPos[stBlk] < 0 || stVal < 0 || stVal >= vc) continue;
    let defBlk = fn.valDefBlock[stVal];
    if (defBlk < 0 || fn.rpoPos[defBlk] < 0) continue;

    // Verify every reachable load of s is strictly dominated by stInst (and stVal).
    let allDom = true;
    for (let ri = 0; ri < fn.rpoCount && allDom; ri += 1) {
      let bi = fn.rpo[ri];
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == MIR_OP_STACK_LOAD && fn.argPool[fn.instArgStart[ii]] == s) {
          let dst = fn.instDstVal[ii];
          if (dst < 0 || !mod.typeEquals(fn.valTy[stVal], fn.valTy[dst])) {
            allDom = false;
            break;
          }
          if (bi == stBlk) {
            if (instPos[stInst] >= instPos[ii]) {
              allDom = false;
              break;
            }
          } else if (!mirDominates(fn, stBlk, bi)) {
            allDom = false;
            break;
          }
        }
        ii = fn.instNext[ii];
      }
    }
    if (!allDom) continue;

    // Promote every reachable load of s to stVal.
    for (let ri = 0; ri < fn.rpoCount; ri += 1) {
      let bi = fn.rpo[ri];
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let nxt = fn.instNext[ii];
        if ((fn.instOp[ii] as i32) == MIR_OP_STACK_LOAD && fn.argPool[fn.instArgStart[ii]] == s) {
          let dst = fn.instDstVal[ii];
          valMap[dst] = stVal;
          mirUnlinkInst(fn, ii);
          promoted += 1;
        }
        ii = nxt;
      }
    }
    // Check if any unreachable block still loads s before removing store & slot.
    let stillUsed = false;
    for (let bi = 0; bi < fn.blkCount && !stillUsed; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == MIR_OP_STACK_LOAD && fn.argPool[fn.instArgStart[ii]] == s) {
          stillUsed = true;
          break;
        }
        ii = fn.instNext[ii];
      }
    }
    if (!stillUsed) {
      mirUnlinkInst(fn, stInst);
      let defInst = fn.valDefInst[s];
      if (defInst >= 0) mirUnlinkInst(fn, defInst);
    }
  }

  if (promoted > 0) {
    mirReplaceAllUses(fn, valMap);
  }
  scratchReset(scMark);
  return promoted; }
}
