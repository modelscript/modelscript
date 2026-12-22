// SPDX-License-Identifier: AGPL-3.0-or-later
// MIR Dead Code Elimination (per-function) & Whole-Module Reachability DCE.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { MirFunc, MirModule } from "../../ir/mir";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  LINK_EXPORT,
  LINK_INTERNAL,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_FN_ADDR,
  MIR_OP_NOP,
  TERM_UNREACHABLE,
  mirOpIsSideEffecting,
  VF_LINEAR,
} from "../../ir/mir-types";
import { mirComputeUseCounts, mirUnlinkInst } from "./mir-opt-util";

@alloc(ManualScratch)
export function mirRunFuncDce(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 0) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
  let removed = 0;

  // Clear instructions and terminators in unreachable blocks (leaving block IDs intact).
  for (let bi = 1; bi < fn.blkCount; bi += 1) {
    unsafe { if (fn.rpoPos[bi] < 0) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let nxt = fn.instNext[ii];
        mirUnlinkInst(fn, ii);
        removed += 1;
        ii = nxt;
      }
      if (fn.blkTermOp[bi] != TERM_UNREACHABLE) {
        fn.blkTermOp[bi] = TERM_UNREACHABLE;
        fn.blkRetVal[bi] = -1;
        fn.blkCondVal[bi] = -1;
        fn.blkSucc0[bi] = -1;
        fn.blkSucc1[bi] = -1;
        fn.blkArg0Count[bi] = 0;
        fn.blkArg1Count[bi] = 0;
        fn.blkSwitchCount[bi] = 0;
        fn.cfgDirty = 1;
      }
    } }
  }

  let iter = 0;
  while (iter < 8) {
    iter += 1;
    let scMark = scratchMark();
    let uses = mirComputeUseCounts(fn);
    let passRemoved = 0;
    for (let ri = 0; ri < fn.rpoCount; ri += 1) {
      unsafe { let bi = fn.rpo[ri];
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let nxt = fn.instNext[ii];
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_NOP) {
          mirUnlinkInst(fn, ii);
          passRemoved += 1;
        } else if (!mirOpIsSideEffecting(op)) {
          let dst = fn.instDstVal[ii];
          if (dst >= 0 && dst < fn.valCount && uses[dst] == 0 && (fn.getValFlags(dst) & VF_LINEAR) == 0) {
            mirUnlinkInst(fn, ii);
            passRemoved += 1;
          }
        }
        ii = nxt;
      } }
    }
    scratchReset(scMark);
    removed += passRemoved;
    if (passRemoved == 0) break;
  }
  if (mod.tyCount < 0) return 0;
  return removed;
}

@alloc(ManualScratch)
export function mirRunModuleReachabilityDce(mod: MirModule): i32 {
  let n = mod.fnCount;
  if (n <= 0) return 0;

  // Conservatively skip pruning if any indirect call or fn.addr exists.
  for (let i = 0; i < n; i += 1) {
    let fn = mod.getFunc(i);
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      unsafe { let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_CALL_INDIRECT || op == MIR_OP_FN_ADDR) return 0;
        ii = fn.instNext[ii];
      } }
    }
  }

  let scMark = scratchMark();
  unsafe { let live = scratchAlloc(n as usize) as u8*;
  let queue = scratchAlloc((n as usize) * 4) as i32*;
  let qHead = 0;
  let qTail = 0;
  for (let i = 0; i < n; i += 1) {
    live[i] = 0u8;
    let fn = mod.getFunc(i);
    let isEntry = fn.linkage == LINK_EXPORT ||
      (fn.nameLen == 4 && bytesSliceEqual(fn.namePtr, 4, "main" as usize, 4)) ||
      (fn.nameLen == 6 && bytesSliceEqual(fn.namePtr, 6, "_start" as usize, 6));
    if (isEntry) {
      live[i] = 1u8;
      queue[qTail] = i;
      qTail += 1;
    }
  }

  while (qHead < qTail) {
    let fi = queue[qHead];
    qHead += 1;
    let fn = mod.getFunc(fi);
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == MIR_OP_CALL) {
          let ci = fn.instExtra[ii];
          if (ci >= 0 && ci < n && live[ci] == 0u8) {
            live[ci] = 1u8;
            queue[qTail] = ci;
            qTail += 1;
          }
        }
        ii = fn.instNext[ii];
      }
    }
  }

  let pruned = 0;
  for (let i = 0; i < n; i += 1) {
    let fn = mod.getFunc(i);
    if (live[i] == 0u8 && fn.linkage == LINK_INTERNAL && fn.blkCount > 0) {
      // Clear body while keeping slot index intact so CALL indices never shift.
      fn.blkCount = 0;
      fn.regCount = 0;
      fn.instCount = 0;
      fn.rootRegion = -1;
      pruned += 1;
    }
  }
  scratchReset(scMark);
  return pruned; }
}
