// SPDX-License-Identifier: AGPL-3.0-or-later
// MIR Mem2Reg: promotes non-address-taken STACK_SLOTs accessed exclusively via
// non-volatile STACK_LOAD/STACK_STORE to pure SSA values via:
//   1. Intra-block store->load forwarding & dead overwritten store elimination
//   2. Single-store dominating promotion across blocks
//   3. Full multi-store Cytron-Ferrante SSA promotion via Dominance Frontiers
//      and basic-block parameters (skipped when blkCount > 512)
//   4. Trivial empty jump forwarding & single-pred block merging
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc, mirDominates } from "../../ir/mir-cfg";
import { BUILTIN_SETJMP } from "../../ir/types";
import {
  instIsVolatile,
  MIR_OP_BUILTIN,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_TY_BOOL,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  MIR_TY_PTR,
  TERM_BR,
  TERM_JMP,
  TERM_SWITCH,
  TERM_UNREACHABLE,
} from "../../ir/mir-types";
import { mirInitValMap, mirInsertInstBeforeEnd, mirReplaceAllUses, mirUnlinkInst } from "./mir-opt-util";

function canPromoteMultiStoreTy(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe {
    let k = mod.tyKind[ty];
    return k == MIR_TY_INT || k == MIR_TY_BOOL || k == MIR_TY_F32 || k == MIR_TY_F64 || k == MIR_TY_PTR;
  }
}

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

function appendEdgeArgContig(fn: MirFunc, blk: i32, whichEdge: i32, argVal: i32): void {
  unsafe {
    if (whichEdge == 0) {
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
    } else {
      let oldCnt = fn.blkArg1Count[blk];
      if (oldCnt == 0) {
        fn.blkArg1Start[blk] = fn.argCount;
      } else if (fn.blkArg1Start[blk] + oldCnt != fn.argCount) {
        let oldStart = fn.blkArg1Start[blk];
        let newStart = fn.argCount;
        for (let i = 0; i < oldCnt; i += 1) {
          fn.pushArg(fn.argPool[oldStart + i]);
        }
        fn.blkArg1Start[blk] = newStart;
      }
      fn.pushArg(argVal);
      fn.blkArg1Count[blk] = oldCnt + 1;
    }
  }
}

function emitZeroInEntry(mod: MirModule, bld: MirBuilder, ty: i32): i32 {
  let k = 0;
  unsafe { k = mod.tyKind[ty]; }
  let op = MIR_OP_CONST_INT;
  if (k == MIR_TY_BOOL) op = MIR_OP_CONST_BOOL;
  else if (k == MIR_TY_F32 || k == MIR_TY_F64) op = MIR_OP_CONST_FLOAT;
  else if (k == MIR_TY_PTR) op = MIR_OP_CONST_NULL;
  bld.positionAtBlock(0);
  return bld.appendInst0(op, ty, 0, 0, 0 as i64, 0);
}

// Phase 3: Full multi-store Cytron-Ferrante SSA promotion via Dominance Frontiers + block params.
function promoteMultiStoreSlots(
  mod: MirModule,
  fn: MirFunc,
  isSlot: u8*,
  slotBad: u8*,
  storeCount: i32*
): i32 {
  let nb = fn.blkCount;
  let vc = fn.valCount;
  if (nb <= 1 || nb > 512 || vc <= 0) return 0;

  let scMark = scratchMark();
  let promoted = 0;

  unsafe {
    let words = (nb + 31) >> 5;
    // Collect eligible multi-store slots (uniform scalar/ptr type, not read before store in bb0).
    let slotTy = scratchAlloc((vc as usize) * 4) as i32*;
    let slotEligible = scratchAlloc(vc as usize) as u8*;
    let eligList = scratchAlloc((vc as usize) * 4) as i32*;
    let eligCnt = 0;

    for (let v = 0; v < vc; v += 1) {
      slotTy[v] = -1;
      slotEligible[v] = 0u8;
      if (isSlot[v] != 0u8 && slotBad[v] == 0u8 && storeCount[v] >= 2) {
        slotEligible[v] = 1u8;
      }
    }

    let anyCand = false;
    for (let v = 0; v < vc; v += 1) {
      if (slotEligible[v] != 0u8) { anyCand = true; break; }
    }
    if (!anyCand) {
      scratchReset(scMark);
      return 0;
    }

    // Validate uniform promotable type across all reachable loads/stores.
    for (let ri = 0; ri < fn.rpoCount; ri += 1) {
      let bi = fn.rpo[ri];
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_STACK_STORE || op == MIR_OP_STACK_LOAD) {
          let s = fn.argPool[fn.instArgStart[ii]];
          if (s >= 0 && s < vc && slotEligible[s] != 0u8) {
            let valTy = fn.valTy[fn.argPool[fn.instArgStart[ii] + 1]] if op == MIR_OP_STACK_STORE else fn.instTy[ii];
            if (!canPromoteMultiStoreTy(mod, valTy)) {
              slotEligible[s] = 0u8;
            } else if (slotTy[s] < 0) {
              slotTy[s] = valTy;
            } else if (!mod.typeEquals(slotTy[s], valTy)) {
              slotEligible[s] = 0u8;
            }
          }
        }
        ii = fn.instNext[ii];
      }
    }

    // Also disqualify slots read in entry block bb0 before any store in bb0.
    let bb0SeenStore = scratchAlloc(vc as usize) as u8*;
    for (let v = 0; v < vc; v += 1) bb0SeenStore[v] = 0u8;
    let eii = fn.blkFirstInst[0];
    while (eii >= 0) {
      let op = fn.instOp[eii] as i32;
      if (op == MIR_OP_STACK_STORE) {
        let s = fn.argPool[fn.instArgStart[eii]];
        if (s >= 0 && s < vc) bb0SeenStore[s] = 1u8;
      } else if (op == MIR_OP_STACK_LOAD) {
        let s = fn.argPool[fn.instArgStart[eii]];
        if (s >= 0 && s < vc && slotEligible[s] != 0u8 && bb0SeenStore[s] == 0u8) {
          slotEligible[s] = 0u8;
        }
      }
      eii = fn.instNext[eii];
    }

    // Skip slots with any reachable load/store in unreachable blocks (avoid dangling slot refs).
    for (let bi = 0; bi < nb; bi += 1) {
      if (fn.rpoPos[bi] >= 0) continue;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_STACK_STORE || op == MIR_OP_STACK_LOAD) {
          let s = fn.argPool[fn.instArgStart[ii]];
          if (s >= 0 && s < vc && slotEligible[s] != 0u8) slotEligible[s] = 0u8;
        }
        ii = fn.instNext[ii];
      }
    }

    // Build compact list of candidate slots.
    let slotToElig = scratchAlloc((vc as usize) * 4) as i32*;
    for (let v = 0; v < vc; v += 1) {
      slotToElig[v] = -1;
      if (slotEligible[v] != 0u8 && slotTy[v] >= 0) {
        slotToElig[v] = eligCnt;
        eligList[eligCnt] = v;
        eligCnt += 1;
      }
    }
    if (eligCnt == 0) {
      scratchReset(scMark);
      return 0;
    }

    // Mark blocks that cannot accept new block parameters (entry, unreachable, switch targets).
    let noNewParam = scratchAlloc(nb as usize) as u8*;
    for (let b = 0; b < nb; b += 1) {
      noNewParam[b] = 1u8 if (b == 0 || fn.rpoPos[b] < 0) else 0u8;
    }
    for (let b = 0; b < nb; b += 1) {
      if (fn.rpoPos[b] < 0) continue;
      let top = fn.blkTermOp[b];
      if (top == TERM_SWITCH) {
        let defB = fn.blkSucc0[b];
        if (defB >= 0 && defB < nb) noNewParam[defB] = 1u8;
        let swS = fn.blkSwitchStart[b];
        let swC = fn.blkSwitchCount[b];
        for (let k = 0; k < swC; k += 1) {
          let tb = fn.switchTargets[swS + k];
          if (tb >= 0 && tb < nb) noNewParam[tb] = 1u8;
        }
      } else if (top != TERM_JMP && top != TERM_BR && top != TERM_UNREACHABLE) {
        // Yield or unknown terminator with outgoing edges.
        let s0 = fn.blkSucc0[b];
        let s1 = fn.blkSucc1[b];
        if (s0 >= 0 && s0 < nb) noNewParam[s0] = 1u8;
        if (s1 >= 0 && s1 < nb) noNewParam[s1] = 1u8;
      }
    }

    // Compute Dominance Frontier bitsets DF[b].
    let dfBits = scratchAlloc(((nb * words) as usize) * 4) as i32*;
    for (let i = 0; i < nb * words; i += 1) dfBits[i] = 0;
    for (let b = 0; b < nb; b += 1) {
      if (fn.rpoPos[b] < 0) continue;
      let pc = fn.blkPredCount[b];
      if (pc < 2) continue;
      let ps = fn.blkPredStart[b];
      let idomB = fn.blkIdom[b];
      let bw = b >> 5;
      let bm = 1 << (b & 31);
      for (let pi = 0; pi < pc; pi += 1) {
        let runner = fn.preds[ps + pi];
        if (runner < 0 || runner >= nb || fn.rpoPos[runner] < 0) continue;
        let guard = 0;
        while (runner >= 0 && runner != idomB && guard <= nb) {
          let row = runner * words;
          dfBits[row + bw] = dfBits[row + bw] | bm;
          let nextR = fn.blkIdom[runner];
          if (nextR == runner) break;
          runner = nextR;
          guard += 1;
        }
      }
    }

    // Per-block phi insertion list (collected across all finally-accepted slots).
    let phiBlkHead = scratchAlloc((nb as usize) * 4) as i32*;
    let phiBlkCnt = scratchAlloc((nb as usize) * 4) as i32*;
    for (let b = 0; b < nb; b += 1) {
      phiBlkHead[b] = -1;
      phiBlkCnt[b] = 0;
    }
    let maxPhis = eligCnt * nb + 16;
    if (maxPhis > 16384) maxPhis = 16384;
    let phiSlotArr = scratchAlloc((maxPhis as usize) * 4) as i32*;
    let phiValArr = scratchAlloc((maxPhis as usize) * 4) as i32*;
    let phiNextArr = scratchAlloc((maxPhis as usize) * 4) as i32*;
    let phiTotal = 0;

    let worklist = scratchAlloc((nb as usize) * 4) as i32*;
    let liveWork = scratchAlloc((nb as usize) * 4) as i32*;
    let inWork = scratchAlloc(nb as usize) as u8*;
    let hasPhi = scratchAlloc(nb as usize) as u8*;
    let defBlk = scratchAlloc(nb as usize) as u8*;
    let useBlk = scratchAlloc(nb as usize) as u8*;
    let liveIn = scratchAlloc(nb as usize) as u8*;
    let eligAccepted = scratchAlloc(eligCnt as usize) as u8*;
    let acceptedCnt = 0;

    let bld = new MirBuilder(mod, fn);

    for (let ei = 0; ei < eligCnt; ei += 1) {
      eligAccepted[ei] = 0u8;
      let s = eligList[ei];
      for (let b = 0; b < nb; b += 1) {
        inWork[b] = 0u8;
        hasPhi[b] = 0u8;
        defBlk[b] = 0u8;
        useBlk[b] = 0u8;
        liveIn[b] = 0u8;
      }

      // Collect defBlk (killed before load or stored) and useBlk (loaded before any store).
      let wlCnt = 0;
      for (let ri = 0; ri < fn.rpoCount; ri += 1) {
        let b = fn.rpo[ri];
        let seenStore = false;
        let ii = fn.blkFirstInst[b];
        while (ii >= 0) {
          let op = fn.instOp[ii] as i32;
          if (op == MIR_OP_STACK_LOAD && fn.argPool[fn.instArgStart[ii]] == s) {
            if (!seenStore) useBlk[b] = 1u8;
          } else if (op == MIR_OP_STACK_STORE && fn.argPool[fn.instArgStart[ii]] == s) {
            if (!seenStore) {
              seenStore = true;
              defBlk[b] = 1u8;
              if (inWork[b] == 0u8) {
                inWork[b] = 1u8;
                worklist[wlCnt] = b;
                wlCnt += 1;
              }
            }
          }
          ii = fn.instNext[ii];
        }
      }

      // Backward live-in analysis for slot s (avoids dead phis).
      let lwCnt = 0;
      for (let b = 0; b < nb; b += 1) {
        if (useBlk[b] != 0u8 && fn.rpoPos[b] >= 0) {
          liveIn[b] = 1u8;
          liveWork[lwCnt] = b;
          lwCnt += 1;
        }
      }
      while (lwCnt > 0) {
        lwCnt -= 1;
        let cur = liveWork[lwCnt];
        let ps = fn.blkPredStart[cur];
        let pc = fn.blkPredCount[cur];
        for (let pi = 0; pi < pc; pi += 1) {
          let p = fn.preds[ps + pi];
          if (p < 0 || p >= nb || fn.rpoPos[p] < 0) continue;
          if (defBlk[p] == 0u8 && liveIn[p] == 0u8) {
            liveIn[p] = 1u8;
            liveWork[lwCnt] = p;
            lwCnt += 1;
          }
        }
      }

      // Run IDF worklist; reject slot if any live IDF block refuses new params.
      let okSlot = true;
      let wlHead = 0;
      while (wlHead < wlCnt && okSlot) {
        let x = worklist[wlHead];
        wlHead += 1;
        let row = x * words;
        for (let w = 0; w < words; w += 1) {
          let mask = dfBits[row + w];
          if (mask == 0) continue;
          let base = w << 5;
          for (let bit = 0; bit < 32; bit += 1) {
            if ((mask & (1 << bit)) == 0) continue;
            let y = base + bit;
            if (y >= nb) break;
            if (liveIn[y] == 0u8) continue;
            if (hasPhi[y] == 0u8) {
              if (noNewParam[y] != 0u8) {
                okSlot = false;
                break;
              }
              hasPhi[y] = 1u8;
              if (inWork[y] == 0u8) {
                inWork[y] = 1u8;
                worklist[wlCnt] = y;
                wlCnt += 1;
              }
            }
          }
          if (!okSlot) break;
        }
      }
      if (!okSlot) continue;

      let neededPhis = 0;
      for (let b = 0; b < nb; b += 1) {
        if (hasPhi[b] != 0u8) neededPhis += 1;
      }
      if (phiTotal + neededPhis > maxPhis) continue;

      // Also skip if a reachable load could see an undef value before store? No, we emit zero in bb0 safely!
      eligAccepted[ei] = 1u8;
      acceptedCnt += 1;
      for (let b = 0; b < nb; b += 1) {
        if (hasPhi[b] == 0u8) continue;
        let idx = phiTotal;
        phiTotal += 1;
        phiSlotArr[idx] = ei;
        phiValArr[idx] = appendBlkParamContig(fn, bld, b, slotTy[s]);
        phiNextArr[idx] = phiBlkHead[b];
        phiBlkHead[b] = idx;
        phiBlkCnt[b] += 1;
      }
    }

    if (acceptedCnt == 0) {
      scratchReset(scMark);
      return 0;
    }

    // Build dominator-tree child linked lists from fn.idom.
    let domFirstChild = scratchAlloc((nb as usize) * 4) as i32*;
    let domNextSib = scratchAlloc((nb as usize) * 4) as i32*;
    for (let b = 0; b < nb; b += 1) {
      domFirstChild[b] = -1;
      domNextSib[b] = -1;
    }
    for (let b = 1; b < nb; b += 1) {
      if (fn.rpoPos[b] < 0) continue;
      let id = fn.blkIdom[b];
      if (id >= 0 && id < nb && id != b) {
        domNextSib[b] = domFirstChild[id];
        domFirstChild[id] = b;
      }
    }

    // Iterative dominator-tree SSA renaming.
    let curVal = scratchAlloc((eligCnt as usize) * 4) as i32*;
    let zeroVal = scratchAlloc((eligCnt as usize) * 4) as i32*;
    for (let ei = 0; ei < eligCnt; ei += 1) {
      curVal[ei] = -1;
      zeroVal[ei] = -1;
    }

    // Undo log for per-slot current values across DFS backtracking.
    let undoCap = fn.instCount + phiTotal + nb + 64;
    let undoElig = scratchAlloc((undoCap as usize) * 4) as i32*;
    let undoPrev = scratchAlloc((undoCap as usize) * 4) as i32*;
    let undoCnt = 0;

    // Explicit DFS stack.
    let dfsBlk = scratchAlloc(((nb + 4) as usize) * 4) as i32*;
    let dfsMark = scratchAlloc(((nb + 4) as usize) * 4) as i32*;
    let dfsChild = scratchAlloc(((nb + 4) as usize) * 4) as i32*;
    let revArr = scratchAlloc((eligCnt as usize) * 4) as i32*;
    let sp = 0;

    // Map old load dst -> replacement value (new allocVal calls may increase fn.valCount).
    let valMap = mirInitValMap(vc);

    dfsBlk[0] = 0;
    dfsMark[0] = 0;
    dfsChild[0] = -2; // -2 means "not yet visited body"
    sp = 1;

    while (sp > 0) {
      let topIdx = sp - 1;
      let b = dfsBlk[topIdx];
      let ch = dfsChild[topIdx];
      if (ch == -2) {
        let saveMark = undoCnt;
        dfsMark[topIdx] = saveMark;

        // 1. Push newly inserted block params for block b (phi definitions).
        let pNode = phiBlkHead[b];
        while (pNode >= 0) {
          let ei = phiSlotArr[pNode];
          let pv = phiValArr[pNode];
          if (undoCnt < undoCap) {
            undoElig[undoCnt] = ei;
            undoPrev[undoCnt] = curVal[ei];
            undoCnt += 1;
          }
          curVal[ei] = pv;
          pNode = phiNextArr[pNode];
        }

        // 2. Rename loads & stores in block b.
        let ii = fn.blkFirstInst[b];
        while (ii >= 0) {
          let nxt = fn.instNext[ii];
          let op = fn.instOp[ii] as i32;
          if (op == MIR_OP_STACK_LOAD) {
            let s = fn.argPool[fn.instArgStart[ii]];
            let ei = slotToElig[s] if (s >= 0 && s < vc) else -1;
            if (ei >= 0 && eligAccepted[ei] != 0u8) {
              let dst = fn.instDstVal[ii];
              let rep = curVal[ei];
              if (rep < 0) {
                if (zeroVal[ei] < 0) zeroVal[ei] = emitZeroInEntry(mod, bld, slotTy[s]);
                rep = zeroVal[ei];
              }
              if (dst >= 0 && dst < vc) valMap[dst] = rep;
              mirUnlinkInst(fn, ii);
              promoted += 1;
            }
          } else if (op == MIR_OP_STACK_STORE) {
            let s = fn.argPool[fn.instArgStart[ii]];
            let ei = slotToElig[s] if (s >= 0 && s < vc) else -1;
            if (ei >= 0 && eligAccepted[ei] != 0u8) {
              let sv = fn.argPool[fn.instArgStart[ii] + 1];
              // Follow already-renamed loads in valMap!
              let rsv = sv;
              let steps = 0;
              while (steps < 16 && rsv >= 0 && rsv < vc && valMap[rsv] != rsv) {
                rsv = valMap[rsv];
                steps += 1;
              }
              if (undoCnt < undoCap) {
                undoElig[undoCnt] = ei;
                undoPrev[undoCnt] = curVal[ei];
                undoCnt += 1;
              }
              curVal[ei] = rsv;
              mirUnlinkInst(fn, ii);
              promoted += 1;
            }
          }
          ii = nxt;
        }

        // 3. Populate outgoing edge args for newly inserted block params in successors.
        // IMPORTANT: push order MUST match blkParamStart order (reverse of linked list phiBlkHead).
        let top = fn.blkTermOp[b];
        for (let edge = 0; edge < 2; edge += 1) {
          let succ = -1;
          if (edge == 0 && (top == TERM_JMP || top == TERM_BR)) succ = fn.blkSucc0[b];
          else if (edge == 1 && top == TERM_BR) succ = fn.blkSucc1[b];
          if (succ < 0 || succ >= nb) continue;
          let pCnt = phiBlkCnt[succ];
          if (pCnt <= 0) continue;
          // Reverse linked list into temp buffer so edge arg order matches appended param order.
          let ri = pCnt - 1;
          let pn = phiBlkHead[succ];
          while (pn >= 0 && ri >= 0) {
            revArr[ri] = pn;
            ri -= 1;
            pn = phiNextArr[pn];
          }
          for (let k = 0; k < pCnt; k += 1) {
            let ei = phiSlotArr[revArr[k]];
            let s = eligList[ei];
            let av = curVal[ei];
            if (av < 0) {
              if (zeroVal[ei] < 0) zeroVal[ei] = emitZeroInEntry(mod, bld, slotTy[s]);
              av = zeroVal[ei];
            }
            appendEdgeArgContig(fn, b, edge, av);
          }
        }

        dfsChild[topIdx] = domFirstChild[b];
      } else if (ch >= 0) {
        dfsChild[topIdx] = domNextSib[ch];
        dfsBlk[sp] = ch;
        dfsMark[sp] = 0;
        dfsChild[sp] = -2;
        sp += 1;
      } else {
        // Restore undo log when exiting block b.
        let targetMark = dfsMark[topIdx];
        while (undoCnt > targetMark) {
          undoCnt -= 1;
          curVal[undoElig[undoCnt]] = undoPrev[undoCnt];
        }
        sp -= 1;
      }
    }

    // Apply value replacements (also rewrite new valCount? Only old values in valMap can be replaced).
    // Note: valMap covers 0..vc-1; any newly appended block param / edge arg only references
    // post-rename values (or zeroVal >= vc), so mirReplaceAllUses is completely safe if we resize or
    // run a direct safe walk over 0..fn.valCount.
    let fullVc = fn.valCount;
    let fullMap = valMap;
    if (fullVc > vc) {
      fullMap = mirInitValMap(fullVc);
      for (let v = 0; v < vc; v += 1) fullMap[v] = valMap[v];
    }
    mirReplaceAllUses(fn, fullMap);

    // Unlink dead STACK_SLOT instructions for accepted slots.
    for (let ei = 0; ei < eligCnt; ei += 1) {
      if (eligAccepted[ei] == 0u8) continue;
      let s = eligList[ei];
      let di = fn.valDefInst[s];
      if (di >= 0) mirUnlinkInst(fn, di);
    }

    fn.cfgDirty = 1;
    mirAnalyzeFunc(fn);
  }

  scratchReset(scMark);
  return promoted;
}

// Phase 4: Forward trivial empty jump blocks and merge single-pred linear chains.
export function mirSimplifyTrivialJumps(fn: MirFunc): i32 {
  let nb = fn.blkCount;
  if (nb <= 1) return 0;
  let changed = 0;
  let scMark = scratchMark();

  unsafe {
    // Pass A: Forward empty single-jump pass-through blocks (`pred -> mid -> succ`)
    // where `mid` has no instructions, no params, no outgoing args, same region, and no switch preds.
    if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
    let hasSwitchPred = scratchAlloc(nb as usize) as u8*;
    let predHead = scratchAlloc((nb as usize) * 4) as i32*;
    for (let b = 0; b < nb; b += 1) {
      hasSwitchPred[b] = 0u8;
      predHead[b] = -1;
    }
    // Upper bound on JMP/BR predecessor edges (initial <= 2*nb, plus <= 2*nb redirected edges).
    let edgeCap = nb * 4 + 8;
    let edgeBlk = scratchAlloc((edgeCap as usize) * 4) as i32*;
    let edgeNext = scratchAlloc((edgeCap as usize) * 4) as i32*;
    let edgeCnt = 0;
    for (let b = nb - 1; b >= 0; b -= 1) {
      if (fn.rpoPos[b] < 0) continue;
      let bTop = fn.blkTermOp[b];
      if (bTop == TERM_SWITCH) {
        let defB = fn.blkSucc0[b];
        if (defB >= 0 && defB < nb) hasSwitchPred[defB] = 1u8;
        let swS = fn.blkSwitchStart[b];
        let swC = fn.blkSwitchCount[b];
        for (let k = 0; k < swC; k += 1) {
          let tb = fn.switchTargets[swS + k];
          if (tb >= 0 && tb < nb) hasSwitchPred[tb] = 1u8;
        }
      } else if (bTop == TERM_JMP) {
        let s0 = fn.blkSucc0[b];
        if (s0 >= 0 && s0 < nb && edgeCnt < edgeCap) {
          edgeBlk[edgeCnt] = b;
          edgeNext[edgeCnt] = predHead[s0];
          predHead[s0] = edgeCnt;
          edgeCnt += 1;
        }
      } else if (bTop == TERM_BR) {
        let s0 = fn.blkSucc0[b];
        let s1 = fn.blkSucc1[b];
        if (s0 >= 0 && s0 < nb && edgeCnt < edgeCap) {
          edgeBlk[edgeCnt] = b;
          edgeNext[edgeCnt] = predHead[s0];
          predHead[s0] = edgeCnt;
          edgeCnt += 1;
        }
        if (s1 >= 0 && s1 < nb && s1 != s0 && edgeCnt < edgeCap) {
          edgeBlk[edgeCnt] = b;
          edgeNext[edgeCnt] = predHead[s1];
          predHead[s1] = edgeCnt;
          edgeCnt += 1;
        }
      }
    }

    for (let mid = 1; mid < nb; mid += 1) {
      if (fn.rpoPos[mid] < 0) continue;
      if (hasSwitchPred[mid] != 0u8) continue;
      if (fn.blkFirstInst[mid] >= 0) continue;
      if (fn.blkTermOp[mid] != TERM_JMP) continue;
      if (fn.blkParamCount[mid] != 0) continue;
      let succ = fn.blkSucc0[mid];
      if (succ < 0 || succ >= nb || succ == mid) continue;
      if (fn.blkRegionId[mid] != fn.blkRegionId[succ]) continue;
      let midArgC = fn.blkArg0Count[mid];
      let midArgS = fn.blkArg0Start[mid];

      // Redirect preds whose edge to `mid` has 0 args.
      let ei = predHead[mid];
      while (ei >= 0) {
        let p = edgeBlk[ei];
        let nextEi = edgeNext[ei];
        if (p != mid && fn.rpoPos[p] >= 0) {
          let top = fn.blkTermOp[p];
          let redirected = false;
          if (top == TERM_JMP && fn.blkSucc0[p] == mid && fn.blkArg0Count[p] == 0) {
            fn.blkSucc0[p] = succ;
            if (midArgC > 0) {
              let newS = fn.argCount;
              for (let k = 0; k < midArgC; k += 1) fn.pushArg(fn.argPool[midArgS + k]);
              fn.blkArg0Start[p] = newS;
              fn.blkArg0Count[p] = midArgC;
            }
            changed += 1;
            fn.cfgDirty = 1;
            redirected = true;
          } else if (top == TERM_BR) {
            if (fn.blkSucc0[p] == mid && fn.blkArg0Count[p] == 0 && fn.blkSucc1[p] != succ) {
              fn.blkSucc0[p] = succ;
              if (midArgC > 0) {
                let newS = fn.argCount;
                for (let k = 0; k < midArgC; k += 1) fn.pushArg(fn.argPool[midArgS + k]);
                fn.blkArg0Start[p] = newS;
                fn.blkArg0Count[p] = midArgC;
              }
              changed += 1;
              fn.cfgDirty = 1;
              redirected = true;
            }
            if (fn.blkSucc1[p] == mid && fn.blkArg1Count[p] == 0 && fn.blkSucc0[p] != succ) {
              fn.blkSucc1[p] = succ;
              if (midArgC > 0) {
                let newS = fn.argCount;
                for (let k = 0; k < midArgC; k += 1) fn.pushArg(fn.argPool[midArgS + k]);
                fn.blkArg1Start[p] = newS;
                fn.blkArg1Count[p] = midArgC;
              }
              changed += 1;
              fn.cfgDirty = 1;
              redirected = true;
            }
          }
          if (redirected && succ > mid) {
            if (edgeCnt >= edgeCap) {
              let newCap = edgeCap * 2;
              let nb1 = scratchAlloc((newCap as usize) * 4) as i32*;
              let nn1 = scratchAlloc((newCap as usize) * 4) as i32*;
              for (let c = 0; c < edgeCnt; c += 1) {
                nb1[c] = edgeBlk[c];
                nn1[c] = edgeNext[c];
              }
              edgeBlk = nb1;
              edgeNext = nn1;
              edgeCap = newCap;
            }
            edgeBlk[edgeCnt] = p;
            edgeNext[edgeCnt] = predHead[succ];
            predHead[succ] = edgeCnt;
            edgeCnt += 1;
          }
        }
        ei = nextEi;
      }
    }

    if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);

    // Pass B: Merge single-pred linear chains (`a -> b`, `blkPredCount[b] == 1`, `blkParamCount[b] == 0`).
    let merged = true;
    let iters = 0;
    while (merged && iters < 4) {
      merged = false;
      iters += 1;
      for (let a = 0; a < nb; a += 1) {
        if (fn.rpoPos[a] < 0) continue;
        if (fn.blkTermOp[a] != TERM_JMP) continue;
        if (fn.blkArg0Count[a] != 0) continue;
        let b = fn.blkSucc0[a];
        if (b <= 0 || b >= nb || b == a) continue;
        if (fn.rpoPos[b] < 0) continue;
        if (fn.blkTermOp[b] == TERM_UNREACHABLE) continue;
        if (fn.blkPredCount[b] != 1 || fn.preds[fn.blkPredStart[b]] != a) continue;
        if (fn.blkParamCount[b] != 0) continue;
        if (fn.blkRegionId[a] != fn.blkRegionId[b]) continue;

        // Splice all instructions of b onto end of a.
        let bFirst = fn.blkFirstInst[b];
        if (bFirst >= 0) {
          let ii = bFirst;
          while (ii >= 0) {
            fn.instBlockId[ii] = a;
            let d = fn.instDstVal[ii];
            if (d >= 0 && d < fn.valCount) fn.valDefBlock[d] = a;
            ii = fn.instNext[ii];
          }
          let aLast = fn.blkLastInst[a];
          if (aLast >= 0) {
            fn.instNext[aLast] = bFirst;
            fn.instPrev[bFirst] = aLast;
          } else {
            fn.blkFirstInst[a] = bFirst;
          }
          fn.blkLastInst[a] = fn.blkLastInst[b];
          fn.blkInstCount[a] = fn.blkInstCount[a] + fn.blkInstCount[b];
          fn.blkFirstInst[b] = -1;
          fn.blkLastInst[b] = -1;
          fn.blkInstCount[b] = 0;
        }

        // Move b's terminator & outgoing edge metadata onto a.
        fn.blkTermOp[a] = fn.blkTermOp[b];
        fn.blkCondVal[a] = fn.blkCondVal[b];
        fn.blkSucc0[a] = fn.blkSucc0[b];
        fn.blkSucc1[a] = fn.blkSucc1[b];
        fn.blkRetVal[a] = fn.blkRetVal[b];
        fn.blkArg0Start[a] = fn.blkArg0Start[b];
        fn.blkArg0Count[a] = fn.blkArg0Count[b];
        fn.blkArg1Start[a] = fn.blkArg1Start[b];
        fn.blkArg1Count[a] = fn.blkArg1Count[b];
        fn.blkSwitchStart[a] = fn.blkSwitchStart[b];
        fn.blkSwitchCount[a] = fn.blkSwitchCount[b];
        if (fn.blkIsThreaded(b)) fn.setBlkThreaded(a);
        if (fn.blkFlags != (0 as u8*) && b < fn.blkFlagsCap) {
          unsafe { fn.blkFlags[b] = 0u8; }
        }

        // Clear b to unreachable.
        fn.blkTermOp[b] = TERM_UNREACHABLE;
        fn.blkCondVal[b] = -1;
        fn.blkSucc0[b] = -1;
        fn.blkSucc1[b] = -1;
        fn.blkRetVal[b] = -1;
        fn.blkArg0Count[b] = 0;
        fn.blkArg1Count[b] = 0;
        fn.blkSwitchCount[b] = 0;
        fn.rpoPos[b] = -1;

        fn.cfgDirty = 1;
        merged = true;
        changed += 1;
      }
      if (merged) mirAnalyzeFunc(fn);
    }
  }

  scratchReset(scMark);
  return changed;
}

export function mirRunMem2Reg(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 0 || fn.valCount <= 0) return 0;
  // Do not promote stack slots to SSA registers in functions that call setjmp.
  for (let bi0 = 0; bi0 < fn.blkCount; bi0 += 1) {
    unsafe {
      let ii0 = fn.blkFirstInst[bi0];
      while (ii0 >= 0) {
        if ((fn.instOp[ii0] as i32) == MIR_OP_BUILTIN && fn.instExtra[ii0] == BUILTIN_SETJMP) {
          return 0;
        }
        ii0 = fn.instNext[ii0];
      }
    }
  }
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
    let jChg = mirSimplifyTrivialJumps(fn);
    scratchReset(scMark);
    return jChg;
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

  // Re-count surviving stores & index loads per slot before single-store global promotion.
  let slotFirstLoad = scratchAlloc((vc as usize) * 4) as i32*;
  let slotLastLoad = scratchAlloc((vc as usize) * 4) as i32*;
  let ic = fn.instCount;
  let loadNext = scratchAlloc(((ic + 1) as usize) * 4) as i32*;
  let instPos = scratchAlloc(((ic + 1) as usize) * 4) as i32*;
  let instBlk = scratchAlloc(((ic + 1) as usize) * 4) as i32*;
  for (let v = 0; v < vc; v += 1) {
    storeCount[v] = 0;
    onlyStoreBlk[v] = -1;
    onlyStoreVal[v] = -1;
    onlyStoreInst[v] = -1;
    slotFirstLoad[v] = -1;
    slotLastLoad[v] = -1;
  }
  for (let i = 0; i <= ic; i += 1) {
    loadNext[i] = -1;
    instBlk[i] = -1;
  }
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let pos = 0;
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      instPos[ii] = pos;
      instBlk[ii] = bi;
      pos += 1;
      let op = fn.instOp[ii] as i32;
      if (op == MIR_OP_STACK_STORE) {
        let s = fn.argPool[fn.instArgStart[ii]];
        if (s >= 0 && s < vc && isSlot[s] != 0u8 && slotBad[s] == 0u8) {
          storeCount[s] += 1;
          onlyStoreBlk[s] = bi;
          onlyStoreVal[s] = fn.argPool[fn.instArgStart[ii] + 1];
          onlyStoreInst[s] = ii;
        }
      } else if (op == MIR_OP_STACK_LOAD) {
        let s = fn.argPool[fn.instArgStart[ii]];
        if (s >= 0 && s < vc && isSlot[s] != 0u8 && slotBad[s] == 0u8) {
          let pl = slotLastLoad[s];
          if (pl < 0) slotFirstLoad[s] = ii;
          else loadNext[pl] = ii;
          slotLastLoad[s] = ii;
        }
      }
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
    let stillUsed = false;
    let lii = slotFirstLoad[s];
    while (lii >= 0) {
      let bi = instBlk[lii];
      if (bi >= 0 && fn.rpoPos[bi] >= 0) {
        let dst = fn.instDstVal[lii];
        if (dst < 0 || !mod.typeEquals(fn.valTy[stVal], fn.valTy[dst])) {
          allDom = false;
          break;
        }
        if (bi == stBlk) {
          if (instPos[stInst] >= instPos[lii]) {
            allDom = false;
            break;
          }
        } else if (!mirDominates(fn, stBlk, bi)) {
          allDom = false;
          break;
        }
      } else {
        stillUsed = true;
      }
      lii = loadNext[lii];
    }
    if (!allDom) continue;

    // Promote every reachable load of s to stVal.
    let pii = slotFirstLoad[s];
    while (pii >= 0) {
      let bi = instBlk[pii];
      if (bi >= 0 && fn.rpoPos[bi] >= 0) {
        let dst = fn.instDstVal[pii];
        valMap[dst] = stVal;
        mirUnlinkInst(fn, pii);
        promoted += 1;
      }
      pii = loadNext[pii];
    }
    if (!stillUsed) {
      mirUnlinkInst(fn, stInst);
      let defInst = fn.valDefInst[s];
      if (defInst >= 0) mirUnlinkInst(fn, defInst);
      storeCount[s] = 0;
    }
  }

  if (promoted > 0) {
    mirReplaceAllUses(fn, valMap);
  }

  // Phase 3: Full multi-store Cytron-Ferrante SSA promotion via DF + block params.
  promoted += promoteMultiStoreSlots(mod, fn, isSlot, slotBad, storeCount);

  // Phase 4: Forward trivial empty jump blocks and merge single-pred linear chains.
  promoted += mirSimplifyTrivialJumps(fn);

  scratchReset(scMark);
  return promoted; }
}
