// SPDX-License-Identifier: AGPL-3.0-or-later
// MIR Tail-Recursion-to-Loop & Single-Block Function Inlining.
// Preserves region discipline, LocTable inlinedFrom chains, effect containment,
// linear resource balance, and constant-time security invariants.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { exit } from "@modelscript/std/sys/bootstrap/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { diagError, diagFlushStructured } from "../../diag";
import { MirFunc, MirModule } from "../../ir/mir";
import { MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  CC_KERNEL,
  MIR_OP_CALL,
  MIR_OP_LINEAR_CONSUME,
  MIR_OP_LINEAR_MAKE,
  MIR_OP_NOP,
  MIR_OP_STACK_SLOT,
  MIR_TY_LINEAR,
  SEC_SECRET,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TY_MIR_VOID,
  VF_LINEAR,
} from "../../ir/mir-types";
import { mirComputeAllBlockUseCounts, mirInitValMap, mirReplaceAllUses, mirUnlinkInst } from "./mir-opt-util";
import { mirVerifyUniformityPostInline } from "./mir-uniformity";

@alloc(ManualScratch)
export function mirRunTailRecToLoop(mod: MirModule, fn: MirFunc): i32 {
  unsafe { if (fn.blkCount <= 0 || fn.regCount != 1 || fn.blkParamCount[0] != 0) return 0; }
  // Bail if any block already has a linear value (loop edge would need linear balancing).
  for (let v = 0; v < fn.valCount; v += 1) {
    unsafe { if ((fn.getValFlags(v) & VF_LINEAR) != 0 || mod.tyKind[fn.valTy[v]] == MIR_TY_LINEAR) return 0; }
  }

  // Detect any self-recursive tail call: last inst of block is CALL(fn.id) followed by TERM_RET(callDst).
  let hasTail = false;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe { if (fn.blkTermOp[bi] != TERM_RET) continue;
    let last = fn.blkLastInst[bi];
    if (last < 0 || (fn.instOp[last] as i32) != MIR_OP_CALL) continue;
    if (fn.instExtra[last] != fn.id) continue;
    let dst = fn.instDstVal[last];
    if (fn.retTy == TY_MIR_VOID || fn.blkRetVal[bi] == dst) {
      hasTail = true;
      break;
    } }
  }
  if (!hasTail) return 0;

  let bld = new MirBuilder(mod, fn);
  let r0 = fn.rootRegion;
  let loopHdr = bld.addBlock(r0);

  // Move all instructions from bb0 into loopHdr (keeping STACK_SLOTs in preheader bb0 so they dominate all).
  unsafe { let cur = fn.blkFirstInst[0];
  let moveHead = -1;
  let moveTail = -1;
  let moveCnt = 0;
  let keepHead = -1;
  let keepTail = -1;
  let keepCnt = 0;
  while (cur >= 0) {
    let nxt = fn.instNext[cur];
    if ((fn.instOp[cur] as i32) == MIR_OP_STACK_SLOT) {
      fn.instPrev[cur] = keepTail;
      fn.instNext[cur] = -1;
      if (keepTail >= 0) fn.instNext[keepTail] = cur;
      else keepHead = cur;
      keepTail = cur;
      keepCnt += 1;
    } else {
      fn.instBlockId[cur] = loopHdr;
      fn.instPrev[cur] = moveTail;
      fn.instNext[cur] = -1;
      if (moveTail >= 0) fn.instNext[moveTail] = cur;
      else moveHead = cur;
      moveTail = cur;
      moveCnt += 1;
      let dst = fn.instDstVal[cur];
      if (dst >= 0 && dst < fn.valCount) fn.valDefBlock[dst] = loopHdr;
    }
    cur = nxt;
  }
  fn.blkFirstInst[0] = keepHead;
  fn.blkLastInst[0] = keepTail;
  fn.blkInstCount[0] = keepCnt;
  fn.blkFirstInst[loopHdr] = moveHead;
  fn.blkLastInst[loopHdr] = moveTail;
  fn.blkInstCount[loopHdr] = moveCnt;

  // Move bb0's terminator onto loopHdr.
  fn.blkTermOp[loopHdr] = fn.blkTermOp[0];
  fn.blkCondVal[loopHdr] = fn.blkCondVal[0];
  fn.blkRetVal[loopHdr] = fn.blkRetVal[0];
  fn.blkSucc0[loopHdr] = fn.blkSucc0[0];
  fn.blkSucc1[loopHdr] = fn.blkSucc1[0];
  fn.blkArg0Start[loopHdr] = fn.blkArg0Start[0];
  fn.blkArg0Count[loopHdr] = fn.blkArg0Count[0];
  fn.blkArg1Start[loopHdr] = fn.blkArg1Start[0];
  fn.blkArg1Count[loopHdr] = fn.blkArg1Count[0];
  fn.blkSwitchStart[loopHdr] = fn.blkSwitchStart[0];
  fn.blkSwitchCount[loopHdr] = fn.blkSwitchCount[0]; }

  // Add loopHdr block params matching entry params, and rewrite uses in all blocks EXCEPT preheader bb0.
  let scMark = scratchMark();
  let valMap = mirInitValMap(fn.valCount + fn.paramCount + 1);
  let preArgStart = fn.argCount;
  for (let p = 0; p < fn.paramCount; p += 1) {
    let ep = fn.paramValStart + p;
    unsafe { let bp = bld.addBlockParam(loopHdr, fn.valTy[ep]);
    valMap[ep] = bp; }
  }
  // Rebuild bb0 terminator args using the original entry params (before rewrite!).
  let oldArgStart = fn.argCount;
  for (let p = 0; p < fn.paramCount; p += 1) {
    fn.pushArg(fn.paramValStart + p);
  }
  let _unused = preArgStart;
  if (_unused < 0) {
    scratchReset(scMark);
    return 0;
  }

  let lim = fn.valCount;
  for (let bi = 1; bi < fn.blkCount; bi += 1) {
    unsafe { let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      for (let ai = 0; ai < ac; ai += 1) {
        let ov = fn.argPool[as0 + ai];
        if (ov >= 0 && ov < lim && valMap[ov] != ov) fn.argPool[as0 + ai] = valMap[ov];
      }
      ii = fn.instNext[ii];
    }
    let term = fn.blkTermOp[bi];
    if ((term == TERM_BR || term == TERM_SWITCH) && fn.blkCondVal[bi] >= 0 && fn.blkCondVal[bi] < lim) {
      fn.blkCondVal[bi] = valMap[fn.blkCondVal[bi]];
    }
    if (term == TERM_RET && fn.blkRetVal[bi] >= 0 && fn.blkRetVal[bi] < lim) {
      fn.blkRetVal[bi] = valMap[fn.blkRetVal[bi]];
    }
    if (term == TERM_JMP || term == TERM_BR) {
      for (let i = 0; i < fn.blkArg0Count[bi]; i += 1) {
        let ov = fn.argPool[fn.blkArg0Start[bi] + i];
        if (ov >= 0 && ov < lim && valMap[ov] != ov) fn.argPool[fn.blkArg0Start[bi] + i] = valMap[ov];
      }
    }
    if (term == TERM_BR) {
      for (let i = 0; i < fn.blkArg1Count[bi]; i += 1) {
        let ov = fn.argPool[fn.blkArg1Start[bi] + i];
        if (ov >= 0 && ov < lim && valMap[ov] != ov) fn.argPool[fn.blkArg1Start[bi] + i] = valMap[ov];
      }
    } }
  }
  scratchReset(scMark);

  bld.setTermJmp(0, loopHdr, oldArgStart, fn.paramCount);

  // Rewrite every self-recursive tail call + ret into jmp loopHdr(args...).
  let converted = 0;
  for (let bi = 1; bi < fn.blkCount; bi += 1) {
    unsafe { if (fn.blkTermOp[bi] != TERM_RET) continue;
    let last = fn.blkLastInst[bi];
    if (last < 0 || (fn.instOp[last] as i32) != MIR_OP_CALL) continue;
    if (fn.instExtra[last] != fn.id) continue;
    let dst = fn.instDstVal[last];
    if (fn.retTy != TY_MIR_VOID && fn.blkRetVal[bi] != dst) continue;
    let ac = fn.instArgCount[last] as i32;
    let as0 = fn.instArgStart[last];
    if (ac != fn.paramCount) continue;
    let jStart = fn.argCount;
    for (let ai = 0; ai < ac; ai += 1) fn.pushArg(fn.argPool[as0 + ai]);
    mirUnlinkInst(fn, last);
    bld.setTermJmp(bi, loopHdr, jStart, ac); }
    converted += 1;
  }

  fn.cfgDirty = 1;
  mirAnalyzeFunc(fn);
  return converted;
}

function mirFuncHasRetSlot(f: MirFunc): bool {
  for (let bi = 0; bi < f.blkCount; bi += 1) {
    unsafe { let ii = f.blkFirstInst[bi];
    while (ii >= 0) {
      if ((f.instOp[ii] as i32) == MIR_OP_STACK_SLOT && f.instImm64[ii] == (3 as i64)) {
        return true;
      }
      ii = f.instNext[ii];
    } }
  }
  return false;
}

function bytesContains(hay: usize, hayLen: i32, needle: usize, needleLen: i32): bool {
  if (needleLen <= 0) return true;
  if (hayLen < needleLen) return false;
  let lim = hayLen - needleLen;
  for (let i = 0; i <= lim; i += 1) {
    if (bytesSliceEqual(hay + (i as usize), needleLen, needle, needleLen)) return true;
  }
  return false;
}

function canInlineCallee(caller: MirFunc, callee: MirFunc, mod: MirModule): bool {
  if (callee.id == caller.id) return false;
  if (
    bytesContains(callee.namePtr, callee.nameLen, "__vdisp_" as usize, 8) ||
    bytesContains(callee.namePtr, callee.nameLen, "__vtab_" as usize, 7)
  ) {
    return false;
  }
  if (callee.blkCount != 1 || callee.regCount != 1) return false;
  unsafe { if (callee.blkParamCount[0] != 0) return false;
  if (callee.blkTermOp[0] != TERM_RET) return false;
  if (callee.blkInstCount[0] > 16) return false; }
  if ((callee.effectMask & ~caller.effectMask) != 0) return false;
  unsafe { if (caller.regCount > 0 && (callee.effectMask & ~caller.regEffectMask[0]) != 0) return false; }
  // Bail on linear or secret values inside callee for simplicity/safety.
  for (let v = 0; v < callee.valCount; v += 1) {
    unsafe { if ((callee.getValFlags(v) & VF_LINEAR) != 0 || mod.tyKind[callee.valTy[v]] == MIR_TY_LINEAR) return false; }
    if (((callee.getValSecLabel(v) as i32) & SEC_SECRET) != 0) return false;
  }
  unsafe { let ii = callee.blkFirstInst[0];
  while (ii >= 0) {
    let op = callee.instOp[ii] as i32;
    if (op == MIR_OP_STACK_SLOT || op == MIR_OP_LINEAR_MAKE || op == MIR_OP_LINEAR_CONSUME) return false;
    if (op == MIR_OP_CALL) {
      let targetIdx = callee.instExtra[ii];
      if (targetIdx >= 0 && targetIdx < mod.fnCount && mirFuncHasRetSlot(mod.getFunc(targetIdx))) {
        return false; // Preserve callee shadow-stack reclamation boundary for callers with loops.
      }
    }
    ii = callee.instNext[ii];
  } }
  return true;
}

// O(1) bucketed free-arg-span allocator over dead unlinked instructions' argPool slices.
// tops[0] = b1Top (len==1), tops[1] = b2Top (len==2), tops[2] = b3Top (len>=3).
function tryAllocFreeArgSpan(
  cac: i32,
  spanStart: i32*,
  spanLen: i32*,
  b1: i32*,
  b2: i32*,
  b3: i32*,
  tops: i32*
): i32 {
  if (cac <= 0) return 0;
  if (cac == 1) {
    unsafe { if (tops[0] > 0) {
      tops[0] = tops[0] - 1;
      let idx = b1[tops[0]];
      let s = spanStart[idx];
      spanLen[idx] = 0;
      return s;
    }
    if (tops[1] > 0) {
      tops[1] = tops[1] - 1;
      let idx = b2[tops[1]];
      let s = spanStart[idx];
      spanStart[idx] = s + 1;
      spanLen[idx] = 1;
      b1[tops[0]] = idx;
      tops[0] = tops[0] + 1;
      return s;
    }
    if (tops[2] > 0) {
      let idx = b3[tops[2] - 1];
      let s = spanStart[idx];
      let rem = spanLen[idx] - 1;
      spanStart[idx] = s + 1;
      spanLen[idx] = rem;
      if (rem == 2) {
        tops[2] = tops[2] - 1;
        b2[tops[1]] = idx;
        tops[1] = tops[1] + 1;
      }
      return s;
    } }
    return -1;
  }
  if (cac == 2) {
    unsafe { if (tops[1] > 0) {
      tops[1] = tops[1] - 1;
      let idx = b2[tops[1]];
      let s = spanStart[idx];
      spanLen[idx] = 0;
      return s;
    }
    if (tops[2] > 0) {
      let idx = b3[tops[2] - 1];
      let s = spanStart[idx];
      let rem = spanLen[idx] - 2;
      spanStart[idx] = s + 2;
      spanLen[idx] = rem;
      if (rem == 2) {
        tops[2] = tops[2] - 1;
        b2[tops[1]] = idx;
        tops[1] = tops[1] + 1;
      } else if (rem == 1) {
        tops[2] = tops[2] - 1;
        b1[tops[0]] = idx;
        tops[0] = tops[0] + 1;
      }
      return s;
    } }
    return -1;
  }
  unsafe { let k = tops[2] - 1;
  while (k >= 0) {
    let idx = b3[k];
    if (spanLen[idx] >= cac) {
      let s = spanStart[idx];
      let rem = spanLen[idx] - cac;
      spanStart[idx] = s + cac;
      spanLen[idx] = rem;
      if (rem < 3) {
        tops[2] = tops[2] - 1;
        b3[k] = b3[tops[2]];
        if (rem == 2) {
          b2[tops[1]] = idx;
          tops[1] = tops[1] + 1;
        } else if (rem == 1) {
          b1[tops[0]] = idx;
          tops[0] = tops[0] + 1;
        }
      }
      return s;
    }
    k -= 1;
  } }
  return -1;
}

@alloc(ManualScratch)
export function mirRunInline(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 0) return 0;

  // Pre-count exact instructions, values, and args to append across all inlineable call sites
  // so we can recycle dead unlinked slots from earlier passes and grow SoA tables at most once.
  let addInsts = 0;
  let addVals = 0;
  let addArgs = 0;
  let anyInlineable = false;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe { let regEff = fn.regEffectMask[fn.blkRegionId[bi]] if fn.blkRegionId[bi] >= 0 else fn.effectMask;
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      if ((fn.instOp[ii] as i32) == MIR_OP_CALL) {
        let calleeIdx = fn.instExtra[ii];
        if (calleeIdx >= 0 && calleeIdx < mod.fnCount) {
          let callee = mod.getFunc(calleeIdx);
          if (
            canInlineCallee(fn, callee, mod) &&
            (callee.effectMask & ~regEff) == 0 &&
            (fn.instArgCount[ii] as i32) == callee.paramCount
          ) {
            anyInlineable = true;
            let ci = callee.blkFirstInst[0];
            while (ci >= 0) {
              if ((callee.instOp[ci] as i32) != MIR_OP_NOP) {
                addInsts += 1;
                addArgs += callee.instArgCount[ci] as i32;
                if (callee.instTy[ci] != TY_MIR_VOID) addVals += 1;
              }
              ci = callee.instNext[ci];
            }
          }
        }
      }
      ii = fn.instNext[ii];
    } }
  }
  if (!anyInlineable) return 0;

  let scMark = scratchMark();
  let origInstCount = fn.instCount;
  let maxValOrig = fn.valCount;

  // Harvest free instruction slots, free value slots, and free argPool slices from already-unlinked insts.
  unsafe { let freeInsts = scratchAlloc(((origInstCount + 1) as usize) * 4) as i32*;
  let freeInstCnt = 0;
  let freeSpanStart = scratchAlloc(((origInstCount + 1) as usize) * 4) as i32*;
  let freeSpanLen = scratchAlloc(((origInstCount + 1) as usize) * 4) as i32*;
  let freeSpanCnt = 0;
  for (let u = 0; u < origInstCount; u += 1) {
    if (fn.instBlockId[u] < 0) {
      freeInsts[freeInstCnt] = u;
      freeInstCnt += 1;
      let uac = fn.instArgCount[u] as i32;
      if (uac > 0) {
        let uas = fn.instArgStart[u];
        if (uas >= 0 && uas + uac <= fn.argCount) {
          freeSpanStart[freeSpanCnt] = uas;
          freeSpanLen[freeSpanCnt] = uac;
          freeSpanCnt += 1;
        }
        fn.instArgCount[u] = 0 as u16;
      }
    }
  }

  let freeVals = scratchAlloc(((maxValOrig + 1) as usize) * 4) as i32*;
  let freeValCnt = 0;
  if (addVals > 0 && fn.hasVerifyMeta == 0 && fn.hasUncertMeta == 0) {
    let uses = mirComputeAllBlockUseCounts(fn);
    for (let v = 0; v < maxValOrig; v += 1) {
      if (fn.valIsParam[v] == 0u8 && uses[v] == 0) {
        let di = fn.valDefInst[v];
        if (di < 0 || di >= origInstCount || fn.instBlockId[di] < 0) {
          freeVals[freeValCnt] = v;
          freeValCnt += 1;
        }
      }
    }
  }

  // Bucket free arg spans and compute exact argPool overflow via simulation on scratch copy.
  let b1 = scratchAlloc(((freeSpanCnt + 1) as usize) * 4) as i32*;
  let b2 = scratchAlloc(((freeSpanCnt + 1) as usize) * 4) as i32*;
  let b3 = scratchAlloc(((freeSpanCnt + 1) as usize) * 4) as i32*;
  let tops = scratchAlloc(12 as usize) as i32*;
  tops[0] = 0;
  tops[1] = 0;
  tops[2] = 0;
  for (let si = 0; si < freeSpanCnt; si += 1) {
    let sl = freeSpanLen[si];
    if (sl == 1) {
      b1[tops[0]] = si;
      tops[0] = tops[0] + 1;
    } else if (sl == 2) {
      b2[tops[1]] = si;
      tops[1] = tops[1] + 1;
    } else if (sl >= 3) {
      b3[tops[2]] = si;
      tops[2] = tops[2] + 1;
    }
  }

  let needExtraArgs = 0;
  if (addArgs > 0) {
    if (freeSpanCnt == 0) {
      needExtraArgs = addArgs;
    } else {
      let simScMark = scratchMark();
      let simStart = scratchAlloc(((freeSpanCnt + 1) as usize) * 4) as i32*;
      let simLen = scratchAlloc(((freeSpanCnt + 1) as usize) * 4) as i32*;
      let simB1 = scratchAlloc(((freeSpanCnt + 1) as usize) * 4) as i32*;
      let simB2 = scratchAlloc(((freeSpanCnt + 1) as usize) * 4) as i32*;
      let simB3 = scratchAlloc(((freeSpanCnt + 1) as usize) * 4) as i32*;
      let simTops = scratchAlloc(12 as usize) as i32*;
      for (let si = 0; si < freeSpanCnt; si += 1) {
        simStart[si] = freeSpanStart[si];
        simLen[si] = freeSpanLen[si];
      }
      for (let k = 0; k < tops[0]; k += 1) simB1[k] = b1[k];
      for (let k = 0; k < tops[1]; k += 1) simB2[k] = b2[k];
      for (let k = 0; k < tops[2]; k += 1) simB3[k] = b3[k];
      simTops[0] = tops[0];
      simTops[1] = tops[1];
      simTops[2] = tops[2];
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let regEff = fn.regEffectMask[fn.blkRegionId[bi]] if fn.blkRegionId[bi] >= 0 else fn.effectMask;
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          if ((fn.instOp[ii] as i32) == MIR_OP_CALL) {
            let calleeIdx = fn.instExtra[ii];
            if (calleeIdx >= 0 && calleeIdx < mod.fnCount) {
              let callee = mod.getFunc(calleeIdx);
              if (
                canInlineCallee(fn, callee, mod) &&
                (callee.effectMask & ~regEff) == 0 &&
                (fn.instArgCount[ii] as i32) == callee.paramCount
              ) {
                let ci = callee.blkFirstInst[0];
                while (ci >= 0) {
                  if ((callee.instOp[ci] as i32) != MIR_OP_NOP) {
                    let cac = callee.instArgCount[ci] as i32;
                    if (cac > 0 && tryAllocFreeArgSpan(cac, simStart, simLen, simB1, simB2, simB3, simTops) < 0) {
                      needExtraArgs += cac;
                    }
                  }
                  ci = callee.instNext[ci];
                }
              }
            }
          }
          ii = fn.instNext[ii];
        }
      }
      scratchReset(simScMark);
    }
  }

  let needExtraInsts = addInsts - freeInstCnt;
  let needExtraVals = addVals - freeValCnt;
  if (needExtraInsts > 0) fn.ensureInstCapExact(fn.instCount + needExtraInsts);
  if (needExtraVals > 0) fn.ensureValCapExact(fn.valCount + needExtraVals);
  if (needExtraArgs > 0) fn.ensureArgCapExact(fn.argCount + needExtraArgs);

  let freeInstPos = 0;
  let freeValPos = 0;
  let inlined = 0;
  let valMap = mirInitValMap(maxValOrig);
  let replacedAny = false;

  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let regEff = fn.regEffectMask[fn.blkRegionId[bi]] if fn.blkRegionId[bi] >= 0 else fn.effectMask;
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let nxt = fn.instNext[ii];
      if ((fn.instOp[ii] as i32) != MIR_OP_CALL) {
        ii = nxt;
        continue;
      }
      let calleeIdx = fn.instExtra[ii];
      if (calleeIdx < 0 || calleeIdx >= mod.fnCount) {
        ii = nxt;
        continue;
      }
      let callee = mod.getFunc(calleeIdx);
      if (!canInlineCallee(fn, callee, mod) || (callee.effectMask & ~regEff) != 0) {
        ii = nxt;
        continue;
      }
      let callAc = fn.instArgCount[ii] as i32;
      if (callAc != callee.paramCount) {
        ii = nxt;
        continue;
      }

      let callLoc = fn.getInstLocId(ii);
      let callDst = fn.instDstVal[ii];
      let callAs0 = fn.instArgStart[ii];

      let cValMap = scratchAlloc(((callee.valCount + 1) as usize) * 4) as i32*;
      for (let v = 0; v <= callee.valCount; v += 1) cValMap[v] = -1;
      for (let p = 0; p < callee.paramCount; p += 1) {
        cValMap[callee.paramValStart + p] = fn.argPool[callAs0 + p];
      }

      // Clone every callee instruction immediately before ii in caller block bi.
      let ci = callee.blkFirstInst[0];
      while (ci >= 0) {
        let cop = callee.instOp[ci] as i32;
        if (cop != MIR_OP_NOP) {
          let cty = callee.instTy[ci];
          let cflags = callee.instFlags[ci] as i32;
          let cextra = callee.instExtra[ci];
          let cimm = callee.instImm64[ci];
          let cloc = callee.getInstLocId(ci);
          let newLoc = mod.addLoc(mod.locFileId[cloc], mod.locLine[cloc], mod.locCol[cloc], callLoc) if cloc > 0 else callLoc;
          let cac = callee.instArgCount[ci] as i32;
          let cas0 = callee.instArgStart[ci];
          let newArgStart = 0;
          if (cac > 0) {
            let reusedArg = tryAllocFreeArgSpan(cac, freeSpanStart, freeSpanLen, b1, b2, b3, tops);
            if (reusedArg >= 0) {
              newArgStart = reusedArg;
              for (let ai = 0; ai < cac; ai += 1) {
                let oldAv = callee.argPool[cas0 + ai];
                let mapped = cValMap[oldAv] if (oldAv >= 0 && oldAv < callee.valCount) else oldAv;
                fn.argPool[reusedArg + ai] = mapped;
              }
            } else {
              newArgStart = fn.argCount;
              for (let ai = 0; ai < cac; ai += 1) {
                let oldAv = callee.argPool[cas0 + ai];
                let mapped = cValMap[oldAv] if (oldAv >= 0 && oldAv < callee.valCount) else oldAv;
                fn.pushArg(mapped);
              }
            }
          }
          let nIdx = 0;
          if (freeInstPos < freeInstCnt) {
            nIdx = freeInsts[freeInstPos];
            freeInstPos += 1;
            let oldDeadDst = fn.instDstVal[nIdx];
            if (oldDeadDst >= 0 && oldDeadDst < fn.valCount && fn.valDefInst[oldDeadDst] == nIdx) {
              fn.valDefInst[oldDeadDst] = -1;
            }
          } else {
            nIdx = fn.instCount;
            fn.ensureInstCap(nIdx + 1);
            fn.instCount = nIdx + 1;
          }
          let nDst = -1;
          if (cty != TY_MIR_VOID) {
            if (freeValPos < freeValCnt) {
              nDst = freeVals[freeValPos];
              freeValPos += 1;
            } else {
              nDst = fn.valCount;
              fn.ensureValCap(nDst + 1);
              fn.valCount = nDst + 1;
            }
            let oldDst = callee.instDstVal[ci];
            fn.valTy[nDst] = cty;
            fn.valDefInst[nDst] = nIdx;
            fn.valDefBlock[nDst] = bi;
            fn.valIsParam[nDst] = 0u8;
            if (oldDst >= 0 && callee.hasValMeta != 0) {
              fn.setValMetaAll(
                nDst,
                callee.getValAliasRegion(oldDst),
                callee.getValAddrSpace(oldDst),
                callee.getValUniformity(oldDst),
                callee.getValSecLabel(oldDst),
                callee.getValFlags(oldDst)
              );
            } else if (fn.hasValMeta != 0) {
              fn.valAliasRegion[nDst] = 0;
              fn.valAddrSpace[nDst] = 0u8;
              fn.valUniformity[nDst] = 0u8;
              fn.valSecLabel[nDst] = 0u8;
              fn.valFlags[nDst] = 0;
            }
            if (oldDst >= 0 && oldDst < callee.valCount) cValMap[oldDst] = nDst;
          }
          fn.instOp[nIdx] = cop as u16;
          fn.instFlags[nIdx] = cflags as u16;
          fn.instTy[nIdx] = cty;
          fn.instDstVal[nIdx] = nDst;
          fn.instArgStart[nIdx] = newArgStart;
          fn.instArgCount[nIdx] = cac as u16;
          fn.instExtra[nIdx] = cextra;
          fn.setInstLocId(nIdx, newLoc);
          fn.instImm64[nIdx] = cimm;
          fn.instBlockId[nIdx] = bi;
          let prev = fn.instPrev[ii];
          fn.instPrev[nIdx] = prev;
          fn.instNext[nIdx] = ii;
          if (prev >= 0) fn.instNext[prev] = nIdx;
          else fn.blkFirstInst[bi] = nIdx;
          fn.instPrev[ii] = nIdx;
          fn.blkInstCount[bi] += 1;
        }
        ci = callee.instNext[ci];
      }

      if (callDst >= 0 && callDst < maxValOrig) {
        let retV = callee.blkRetVal[0];
        let mappedRet = cValMap[retV] if (retV >= 0 && retV < callee.valCount) else -1;
        if (mappedRet >= 0) {
          valMap[callDst] = mappedRet;
          replacedAny = true;
        }
      }
      mirUnlinkInst(fn, ii);
      inlined += 1;
      ii = nxt;
    }
  }

  if (replacedAny) {
    // Grow valMap cleanly if new values were added
    let fullMap = mirInitValMap(fn.valCount);
    for (let v = 0; v < maxValOrig; v += 1) fullMap[v] = valMap[v];
    mirReplaceAllUses(fn, fullMap);
  }
  scratchReset(scMark);
  if (inlined > 0 && fn.cc == CC_KERNEL) {
    let unifErr = new ByteBuffer(256);
    if (mirVerifyUniformityPostInline(mod, fn, unifErr) > 0) {
      unifErr.writeByte(0);
      diagError(unifErr.data as u8*);
      diagFlushStructured();
      exit(2);
    }
  }
  return inlined; }
}
