// SPDX-License-Identifier: AGPL-3.0-or-later
// MIR Loop-Invariant Code Motion (LICM):
// Hoists pure, non-volatile, non-trapping instructions whose operands are all
// defined in blocks strictly dominating a loop header's unique preheader.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { mirAnalyzeFunc, mirDominates } from "../../ir/mir-cfg";
import { TERM_JMP } from "../../ir/mir-types";
import { mirInsertInstBeforeEnd, mirIsPureHoistable } from "./mir-opt-util";

@alloc(ManualScratch)
export function mirRunLicm(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 1 || fn.valCount <= 0) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);

  let scMark = scratchMark();
  let n = fn.blkCount;
  let hoisted = 0;
  unsafe { let inLoop = scratchAlloc(n as usize) as u8*;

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

    // Identify blocks belonging to this loop (dominated by h and same loop header or nested).
    for (let i = 0; i < n; i += 1) inLoop[i] = 0u8;
    for (let bi = 0; bi < n; bi += 1) {
      if (fn.rpoPos[bi] >= 0 && fn.blkLoopDepth[bi] >= fn.blkLoopDepth[h] && mirDominates(fn, h, bi)) {
        inLoop[bi] = 1u8;
      }
    }

    // Iterate to hoist chains of invariant instructions.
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
            if (allInv) {
              mirInsertInstBeforeEnd(fn, pre, ii);
              hoisted += 1;
              changed = true;
            }
          }
          ii = nxt;
        }
      }
    }
  } }
  scratchReset(scMark);
  if (mod.tyCount < 0) return 0;
  return hoisted;
}
