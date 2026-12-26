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
  instIsVolatile,
  instOvfMode,
  MIR_CC_SLE,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BARRIER,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_CONST_INT,
  MIR_OP_FENCE,
  MIR_OP_GC_GET,
  MIR_OP_GC_NEW,
  MIR_OP_GC_SET,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_LINEAR_CONSUME,
  MIR_OP_LINEAR_MAKE,
  MIR_OP_LOAD,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_NOP,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  MIR_TY_INT,
  MIR_TY_LINEAR,
  OVF_TRAP,
  SEC_SECRET,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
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
  if (!hasTail) {
    return mirRunAdditiveBinaryRecToLoop(mod, fn);
  }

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

function isPureForSelfBinaryRec(op: i32, flags: i32): bool {
  if (instIsVolatile(flags)) return false;
  if (
    op == MIR_OP_STACK_SLOT ||
    op == MIR_OP_STACK_LOAD ||
    op == MIR_OP_STACK_STORE ||
    op == MIR_OP_LOAD ||
    op == MIR_OP_STORE ||
    op == MIR_OP_GLOBAL_LOAD ||
    op == MIR_OP_GLOBAL_STORE ||
    op == MIR_OP_MEM_COPY ||
    op == MIR_OP_MEM_FILL ||
    op == MIR_OP_MEM_GROW ||
    op == MIR_OP_MEM_ZEROIZE ||
    op == MIR_OP_ND_LOAD ||
    op == MIR_OP_ND_STORE ||
    op == MIR_OP_CALL_INDIRECT ||
    op == MIR_OP_BUILTIN ||
    op == MIR_OP_ATOMIC_LOAD ||
    op == MIR_OP_ATOMIC_STORE ||
    op == MIR_OP_ATOMIC_RMW ||
    op == MIR_OP_ATOMIC_CAS ||
    op == MIR_OP_FENCE ||
    op == MIR_OP_BARRIER ||
    op == MIR_OP_SUBGROUP_OP ||
    op == MIR_OP_LINEAR_MAKE ||
    op == MIR_OP_LINEAR_CONSUME ||
    op == MIR_OP_GC_NEW ||
    op == MIR_OP_GC_GET ||
    op == MIR_OP_GC_SET
  ) {
    return false;
  }
  return true;
}

// Clones a sequence of pure instruction IDs into the current block of `bld`,
// mapping operands through `vMap` (and recording new destinations into `vMap`).
// Safe against `argPool` reallocation (copies args to scratch before appending).
@alloc(ManualScratch)
function clonePureInstList(
  bld: MirBuilder,
  fn: MirFunc,
  instIds: i32*,
  instCnt: i32,
  vMap: i32*,
  vMapCap: i32
): void {
  unsafe {
    let sc = scratchMark();
    let tmpArgs = scratchAlloc(64 * 4) as i32*;
    for (let k = 0; k < instCnt; k += 1) {
      let si = instIds[k];
      let op = fn.instOp[si] as i32;
      let ty = fn.instTy[si];
      let flags = fn.instFlags[si] as i32;
      let extra = fn.instExtra[si];
      let imm = fn.instImm64[si];
      let loc = fn.instLocId[si];
      let ac = fn.instArgCount[si] as i32;
      let ast = fn.instArgStart[si];
      let nArgs = ac if ac <= 64 else 64;
      for (let ai = 0; ai < nArgs; ai += 1) {
        let ov = fn.argPool[ast + ai];
        let nv = ov;
        if (ov >= 0 && ov < vMapCap && vMap[ov] >= 0) nv = vMap[ov];
        tmpArgs[ai] = nv;
      }
      let nd = -1;
      if (nArgs == 0) nd = bld.appendInst0(op, ty, flags, extra, imm, loc);
      else if (nArgs == 1) nd = bld.appendInst1(op, ty, flags, extra, imm, loc, tmpArgs[0]);
      else if (nArgs == 2) nd = bld.appendInst2(op, ty, flags, extra, imm, loc, tmpArgs[0], tmpArgs[1]);
      else nd = bld.appendInstN(op, ty, flags, extra, imm, loc, tmpArgs, nArgs);
      let od = fn.instDstVal[si];
      if (od >= 0 && od < vMapCap && nd >= 0) {
        vMap[od] = nd;
      }
    }
    scratchReset(sc);
  }
}

// Emits a base-case-guarded self-call into `accVal` starting from the current block:
//   if (base(callArgs)) accNext = accVal + baseVal(callArgs);
//   else                accNext = accVal + call fn(callArgs);
// Returns the new accumulator value and leaves `bld` positioned at the join block.
@alloc(ManualScratch)
function emitGuardedSelfCall(
  bld: MirBuilder,
  fn: MirFunc,
  r0: i32,
  paramCount: i32,
  hdrParams: i32*,
  mapCap: i32,
  hdrInsts: i32*,
  hdrCnt: i32,
  hdrCondVal: i32,
  baseIsS0: bool,
  baseInsts: i32*,
  baseCnt: i32,
  baseRetVal: i32,
  callArgs: i32*,
  accVal: i32
): i32 {
  let sc = scratchMark();
  unsafe {
    let scMap = scratchAlloc(((mapCap + 1) as usize) * 4) as i32*;
    for (let v = 0; v <= mapCap; v += 1) scMap[v] = -1;
    for (let p = 0; p < paramCount; p += 1) {
      let ep = fn.paramValStart + p;
      if (ep >= 0 && ep < mapCap) scMap[ep] = callArgs[p];
      let hp = hdrParams[p];
      if (hp >= 0 && hp < mapCap) scMap[hp] = callArgs[p];
    }
    clonePureInstList(bld, fn, hdrInsts, hdrCnt, scMap, mapCap);
    let condV = scMap[hdrCondVal] if (hdrCondVal >= 0 && hdrCondVal < mapCap && scMap[hdrCondVal] >= 0) else hdrCondVal;
    let curBlk = bld.curBlock;
    let baseChkBlk = bld.addBlock(r0);
    let slowChkBlk = bld.addBlock(r0);
    let joinBlk = bld.addBlock(r0);
    let accNext = bld.addBlockParam(joinBlk, fn.retTy);

    if (baseIsS0) {
      bld.setTermBr(curBlk, condV, baseChkBlk, 0, 0, slowChkBlk, 0, 0);
    } else {
      bld.setTermBr(curBlk, condV, slowChkBlk, 0, 0, baseChkBlk, 0, 0);
    }

    // baseChkBlk: accBase = accVal + baseVal(callArgs); jmp joinBlk(accBase)
    bld.positionAtBlock(baseChkBlk);
    clonePureInstList(bld, fn, baseInsts, baseCnt, scMap, mapCap);
    let bv = scMap[baseRetVal] if (baseRetVal >= 0 && baseRetVal < mapCap && scMap[baseRetVal] >= 0) else baseRetVal;
    let accBase = bld.appendInst2(MIR_OP_ADD, fn.retTy, 0, 0, 0 as i64, 0, accVal, bv);
    let a0s = fn.argCount;
    fn.pushArg(accBase);
    bld.setTermJmp(baseChkBlk, joinBlk, a0s, 1);

    // slowChkBlk: t = call fn(callArgs); accSlow = accVal + t; jmp joinBlk(accSlow)
    bld.positionAtBlock(slowChkBlk);
    let callRes = bld.appendInstN(MIR_OP_CALL, fn.retTy, 0, fn.id, 0 as i64, 0, callArgs, paramCount);
    let accSlow = bld.appendInst2(MIR_OP_ADD, fn.retTy, 0, 0, 0 as i64, 0, accVal, callRes);
    let a1s = fn.argCount;
    fn.pushArg(accSlow);
    bld.setTermJmp(slowChkBlk, joinBlk, a1s, 1);

    bld.positionAtBlock(joinBlk);
    scratchReset(sc);
    return accNext;
  }
}

// Converts pure self-additive binary recursion:
//   if (base) return baseVal;
//   return f(args1...) + f(args2...);
// into an accumulator-passing loop, and for small pure diamond functions also
// performs a 1-step base-case-guarded self-inline of the kept recursive call:
//   acc = 0; loop: if (base) return baseVal + acc; acc += f(args1...); args = args2...; goto loop;
// Cuts more than half of all recursive calls cleanly while keeping the ABI unchanged.
@alloc(ManualScratch)
function mirRunAdditiveBinaryRecToLoop(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount < 2 || fn.paramCount <= 0) return 0;
  if (fn.retTy < 0 || fn.retTy >= mod.tyCount) return 0;
  unsafe {
    if (mod.tyKind[fn.retTy] != MIR_TY_INT) return 0;
    let rbits = mod.tyBits[fn.retTy];
    if (rbits != 32 && rbits != 64) return 0;
    if (fn.regCount != 1 || fn.blkParamCount[0] != 0) return 0;
  }
  for (let v = 0; v < fn.valCount; v += 1) {
    unsafe {
      if ((fn.getValFlags(v) & VF_LINEAR) != 0 || mod.tyKind[fn.valTy[v]] == MIR_TY_LINEAR) return 0;
      if (((fn.getValSecLabel(v) as i32) & SEC_SECRET) != 0) return 0;
    }
  }

  // Verify the entire function is pure (only self-calls allowed) and find the single rec block.
  let recBlk = -1;
  let addInst = -1;
  let call1Inst = -1;
  let call2Inst = -1;
  let baseRetCnt = 0;

  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe {
      if (fn.blkParamCount[bi] != 0) return 0;
      if (fn.blkTermOp[bi] == TERM_SWITCH) return 0;
      let selfCalls = 0;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let flags = fn.instFlags[ii] as i32;
        if (!isPureForSelfBinaryRec(op, flags)) return 0;
        if (op == MIR_OP_CALL) {
          if (fn.instExtra[ii] != fn.id) return 0;
          if ((fn.instArgCount[ii] as i32) != fn.paramCount) return 0;
          selfCalls += 1;
        }
        ii = fn.instNext[ii];
      }
      if (selfCalls == 0) {
        if (fn.blkTermOp[bi] == TERM_RET) {
          if (bi == 0) return 0;
          let rv = fn.blkRetVal[bi];
          if (rv < 0 || rv >= fn.valCount || fn.valTy[rv] != fn.retTy) return 0;
          baseRetCnt += 1;
        }
      } else if (selfCalls == 2 && bi != 0 && fn.blkTermOp[bi] == TERM_RET && recBlk < 0) {
        let rv = fn.blkRetVal[bi];
        if (rv < 0 || rv >= fn.valCount || fn.valTy[rv] != fn.retTy) return 0;
        let di = fn.valDefInst[rv];
        if (di < 0 || fn.instBlockId[di] != bi) return 0;
        if ((fn.instOp[di] as i32) != MIR_OP_ADD) return 0;
        if (instOvfMode(fn.instFlags[di] as i32) == OVF_TRAP) return 0;
        if ((fn.instArgCount[di] as i32) != 2) return 0;
        let as0 = fn.instArgStart[di];
        let av = fn.argPool[as0];
        let bv = fn.argPool[as0 + 1];
        if (av < 0 || av >= fn.valCount || bv < 0 || bv >= fn.valCount || av == bv) return 0;
        let ca = fn.valDefInst[av];
        let cb = fn.valDefInst[bv];
        if (ca < 0 || cb < 0 || ca == cb) return 0;
        if (fn.instBlockId[ca] != bi || fn.instBlockId[cb] != bi) return 0;
        if ((fn.instOp[ca] as i32) != MIR_OP_CALL || (fn.instOp[cb] as i32) != MIR_OP_CALL) return 0;
        if (fn.instExtra[ca] != fn.id || fn.instExtra[cb] != fn.id) return 0;
        // Order call1Inst (kept recursive call) before call2Inst (converted to loop backedge).
        let posA = -1;
        let posB = -1;
        let pos = 0;
        let ci = fn.blkFirstInst[bi];
        while (ci >= 0) {
          if (ci == ca) posA = pos;
          if (ci == cb) posB = pos;
          pos += 1;
          ci = fn.instNext[ci];
        }
        if (posA < 0 || posB < 0) return 0;
        recBlk = bi;
        addInst = di;
        if (posA < posB) { call1Inst = ca; call2Inst = cb; }
        else { call1Inst = cb; call2Inst = ca; }
      } else {
        return 0;
      }
    }
  }

  if (recBlk < 0 || baseRetCnt <= 0) return 0;

  // Verify call1Dst, call2Dst, and addDst have no extra uses outside addInst / TERM_RET(recBlk).
  let scCheck = scratchMark();
  let uses = mirComputeAllBlockUseCounts(fn);
  unsafe {
    let c1Dst = fn.instDstVal[call1Inst];
    let c2Dst = fn.instDstVal[call2Inst];
    let addDst = fn.instDstVal[addInst];
    if (c1Dst < 0 || c2Dst < 0 || addDst < 0) { scratchReset(scCheck); return 0; }
    if (uses[c1Dst] != 1 || uses[c2Dst] != 1 || uses[addDst] != 1) {
      scratchReset(scCheck);
      return 0;
    }
  }
  scratchReset(scCheck);

  let origBlkCount = fn.blkCount;
  let origValCount = fn.valCount;
  let paramCount = fn.paramCount;

  // Fast, minimal 4-block constant-step base-widening + 1-step inline:
  // For pure 1-param recurrences:
  //   if (n <= B) return (n or C);
  //   return f(n - 1) + f(n - 2);
  // widens base to B+2 and expands f(n-1) = f(n-2) + f(n-3) directly inside the loop:
  //   if (n <= B) return base(n);
  //   if (n <= B+2) return ext(n);
  //   acc = 0; while (n > B+2) { acc += f(n-2); acc += f(n-3); n -= 2; } return acc + ext(n);
  // Cuts ~62% of recursive calls with zero extra branches inside the hot loop.
  if (origBlkCount == 3 && baseRetCnt == 1 && paramCount == 1) {
    let s2Ok = false;
    let s2B: i64 = 0 as i64;
    let s2BaseIsParam = false;
    let s2BaseConst: i64 = 0 as i64;
    let s2ExtIsConst = false;
    let s2ExtConst: i64 = 0 as i64;
    let s2ExtOff: i64 = 0 as i64;
    let s2BaseBlk = -1;
    unsafe {
      let p0 = fn.paramValStart;
      if (fn.blkTermOp[0] == TERM_BR) {
        let s0 = fn.blkSucc0[0];
        let s1 = fn.blkSucc1[0];
        if (s0 != s1 && (s0 == recBlk || s1 == recBlk)) {
          let baseIsS0 = s1 == recBlk;
          s2BaseBlk = s0 if baseIsS0 else s1;
          let condV = fn.blkCondVal[0];
          let ci = fn.valDefInst[condV] if (condV >= 0 && condV < origValCount) else -1;
          if (ci >= 0 && fn.instBlockId[ci] == 0 && (fn.instOp[ci] as i32) == MIR_OP_ICMP &&
              (fn.instArgCount[ci] as i32) == 2 && baseIsS0) {
            let cc = fn.instExtra[ci];
            let lv = fn.argPool[fn.instArgStart[ci]];
            let rv = fn.argPool[fn.instArgStart[ci] + 1];
            let rdi = fn.valDefInst[rv] if (rv >= 0 && rv < origValCount) else -1;
            if (lv == p0 && (cc == MIR_CC_SLE || cc == MIR_CC_SLT) &&
                rdi >= 0 && (fn.instOp[rdi] as i32) == MIR_OP_CONST_INT) {
              let bRaw = fn.instImm64[rdi];
              s2B = bRaw if cc == MIR_CC_SLE else (bRaw - (1 as i64));
              if (s2B >= (-1000 as i64) && s2B <= (1000 as i64)) {
                let rvBase = fn.blkRetVal[s2BaseBlk];
                if (rvBase == p0) {
                  s2BaseIsParam = true;
                  s2Ok = true;
                } else if (rvBase >= 0 && rvBase < origValCount) {
                  let bdi = fn.valDefInst[rvBase];
                  if (bdi >= 0 && (fn.instOp[bdi] as i32) == MIR_OP_CONST_INT) {
                    let bc = fn.instImm64[bdi];
                    if (bc >= (-1000 as i64) && bc <= (1000 as i64)) {
                      s2BaseConst = bc;
                      s2Ok = true;
                    }
                  }
                }
              }
            }
          }
          // Verify call1/call2 args are (p0 - 1) and (p0 - 2) (in either order) with no OVF_TRAP.
          if (s2Ok) {
            let a1v = fn.argPool[fn.instArgStart[call1Inst]];
            let a2v = fn.argPool[fn.instArgStart[call2Inst]];
            let d1 = fn.valDefInst[a1v] if (a1v >= 0 && a1v < origValCount) else -1;
            let d2 = fn.valDefInst[a2v] if (a2v >= 0 && a2v < origValCount) else -1;
            let step1: i64 = 0 as i64;
            let step2: i64 = 0 as i64;
            if (d1 >= 0 && (fn.instOp[d1] as i32) == MIR_OP_SUB && instOvfMode(fn.instFlags[d1] as i32) != OVF_TRAP &&
                fn.argPool[fn.instArgStart[d1]] == p0) {
              let k1 = fn.argPool[fn.instArgStart[d1] + 1];
              let kd1 = fn.valDefInst[k1] if (k1 >= 0 && k1 < origValCount) else -1;
              if (kd1 >= 0 && (fn.instOp[kd1] as i32) == MIR_OP_CONST_INT) step1 = fn.instImm64[kd1];
            }
            if (d2 >= 0 && (fn.instOp[d2] as i32) == MIR_OP_SUB && instOvfMode(fn.instFlags[d2] as i32) != OVF_TRAP &&
                fn.argPool[fn.instArgStart[d2]] == p0) {
              let k2 = fn.argPool[fn.instArgStart[d2] + 1];
              let kd2 = fn.valDefInst[k2] if (k2 >= 0 && k2 < origValCount) else -1;
              if (kd2 >= 0 && (fn.instOp[kd2] as i32) == MIR_OP_CONST_INT) step2 = fn.instImm64[kd2];
            }
            if (!((step1 == (1 as i64) && step2 == (2 as i64)) || (step1 == (2 as i64) && step2 == (1 as i64)))) {
              s2Ok = false;
            }
          }
          // Evaluate f(B+1) and f(B+2) at compile time; require slope 1 (p0 + extOff) or constant.
          if (s2Ok) {
            let fB = s2B if s2BaseIsParam else s2BaseConst;
            let fBm1 = (s2B - (1 as i64)) if s2BaseIsParam else s2BaseConst;
            let v1 = fB + fBm1;
            let v2 = v1 + fB;
            if (v2 == v1) {
              s2ExtIsConst = true;
              s2ExtConst = v1;
            } else if (v2 - v1 == (1 as i64)) {
              s2ExtIsConst = false;
              s2ExtOff = v1 - (s2B + (1 as i64));
            } else {
              s2Ok = false;
            }
          }
        }
      }
      if (s2Ok) {
        let bld2 = new MirBuilder(mod, fn);
        let r0s = fn.rootRegion;
        let retTy = fn.retTy;
        let p0 = fn.paramValStart;
        // Unlink all original instructions from blocks 0, 1, 2 cleanly.
        for (let bi = 0; bi < 3; bi += 1) {
          let cur = fn.blkFirstInst[bi];
          while (cur >= 0) {
            let nxt = fn.instNext[cur];
            mirUnlinkInst(fn, cur);
            cur = nxt;
          }
        }
        let chkBlk = recBlk;
        let baseBlk = s2BaseBlk;
        let extBlk = bld2.addBlock(r0s);
        let hdrBlk = bld2.addBlock(r0s);
        let bodyBlk = bld2.addBlock(r0s);
        let exitBlk = bld2.addBlock(r0s);
        let nParam = bld2.addBlockParam(hdrBlk, retTy);
        let accP = bld2.addBlockParam(hdrBlk, retTy);

        // bb0: if (n <= B) goto baseBlk else goto chkBlk  (shrink-wrapped directly by x64-mir!)
        bld2.positionAtBlock(0);
        let cB = bld2.appendInst0(MIR_OP_CONST_INT, retTy, 0, 0, s2B, 0);
        let cmpB = bld2.appendInst2(MIR_OP_ICMP, 1, 0, MIR_CC_SLE, 0 as i64, 0, p0, cB);
        bld2.setTermBr(0, cmpB, baseBlk, 0, 0, chkBlk, 0, 0);

        // baseBlk: return base(p0)
        bld2.positionAtBlock(baseBlk);
        let bRet = p0 if s2BaseIsParam else bld2.appendInst0(MIR_OP_CONST_INT, retTy, 0, 0, s2BaseConst, 0);
        bld2.setTermRet(baseBlk, bRet);

        // chkBlk: if (n <= B+2) goto extBlk else { acc = 0; goto hdrBlk(p0, 0); }
        bld2.positionAtBlock(chkBlk);
        let cB2 = bld2.appendInst0(MIR_OP_CONST_INT, retTy, 0, 0, s2B + (2 as i64), 0);
        let cmp2 = bld2.appendInst2(MIR_OP_ICMP, 1, 0, MIR_CC_SLE, 0 as i64, 0, p0, cB2);
        let acc0v = bld2.appendInst0(MIR_OP_CONST_INT, retTy, 0, 0, 0 as i64, 0);
        let preAs = fn.argCount;
        fn.pushArg(p0);
        fn.pushArg(acc0v);
        bld2.setTermBr(chkBlk, cmp2, extBlk, 0, 0, hdrBlk, preAs, 2);

        // extBlk: return ext(p0)
        bld2.positionAtBlock(extBlk);
        let eRet = 0;
        if (s2ExtIsConst) {
          eRet = bld2.appendInst0(MIR_OP_CONST_INT, retTy, 0, 0, s2ExtConst, 0);
        } else if (s2ExtOff == (0 as i64)) {
          eRet = p0;
        } else {
          let cOff = bld2.appendInst0(MIR_OP_CONST_INT, retTy, 0, 0, s2ExtOff, 0);
          eRet = bld2.appendInst2(MIR_OP_ADD, retTy, 0, 0, 0 as i64, 0, p0, cOff);
        }
        bld2.setTermRet(extBlk, eRet);

        // hdrBlk(nParam, accP): if (nParam <= B+2) goto exitBlk else goto bodyBlk
        bld2.positionAtBlock(hdrBlk);
        let cB2h = bld2.appendInst0(MIR_OP_CONST_INT, retTy, 0, 0, s2B + (2 as i64), 0);
        let cmpH = bld2.appendInst2(MIR_OP_ICMP, 1, 0, MIR_CC_SLE, 0 as i64, 0, nParam, cB2h);
        bld2.setTermBr(hdrBlk, cmpH, exitBlk, 0, 0, bodyBlk, 0, 0);

        // exitBlk: return accP + ext(nParam)
        bld2.positionAtBlock(exitBlk);
        let xTerm = 0;
        if (s2ExtIsConst) {
          xTerm = bld2.appendInst0(MIR_OP_CONST_INT, retTy, 0, 0, s2ExtConst, 0);
        } else if (s2ExtOff == (0 as i64)) {
          xTerm = nParam;
        } else {
          let cOff2 = bld2.appendInst0(MIR_OP_CONST_INT, retTy, 0, 0, s2ExtOff, 0);
          xTerm = bld2.appendInst2(MIR_OP_ADD, retTy, 0, 0, 0 as i64, 0, nParam, cOff2);
        }
        let xRet = bld2.appendInst2(MIR_OP_ADD, retTy, 0, 0, 0 as i64, 0, accP, xTerm);
        bld2.setTermRet(exitBlk, xRet);

        // bodyBlk: r1 = call f(n - 2); acc1 = accP + r1; r2 = call f(n - 3); acc2 = acc1 + r2; goto hdrBlk(n - 2, acc2)
        bld2.positionAtBlock(bodyBlk);
        let c2 = bld2.appendInst0(MIR_OP_CONST_INT, retTy, 0, 0, 2 as i64, 0);
        let c3 = bld2.appendInst0(MIR_OP_CONST_INT, retTy, 0, 0, 3 as i64, 0);
        let nM2 = bld2.appendInst2(MIR_OP_SUB, retTy, 0, 0, 0 as i64, 0, nParam, c2);
        let r1 = bld2.appendInst1(MIR_OP_CALL, retTy, 0, fn.id, 0 as i64, 0, nM2);
        let acc1 = bld2.appendInst2(MIR_OP_ADD, retTy, 0, 0, 0 as i64, 0, accP, r1);
        let nM3 = bld2.appendInst2(MIR_OP_SUB, retTy, 0, 0, 0 as i64, 0, nParam, c3);
        let r2 = bld2.appendInst1(MIR_OP_CALL, retTy, 0, fn.id, 0 as i64, 0, nM3);
        let acc2 = bld2.appendInst2(MIR_OP_ADD, retTy, 0, 0, 0 as i64, 0, acc1, r2);
        let bJ = fn.argCount;
        fn.pushArg(nM2);
        fn.pushArg(acc2);
        bld2.setTermJmp(bodyBlk, hdrBlk, bJ, 2);

        fn.cfgDirty = 1;
        mirAnalyzeFunc(fn);
        return 1;
      }
    }
  }

  // Check if the original function is a small pure diamond (bb0 -> {baseBlk, recBlk})
  // eligible for 1-step base-case-guarded self-inlining of call1 inside the loop.
  let canPeel = false;
  let origBaseBlk = -1;
  let origBaseIsS0 = false;
  let origBaseRetVal = -1;
  let origHdrCondVal = -1;
  let scPeel = scratchMark();
  let origHdrInsts = 0 as i32*;
  let origHdrCnt = 0;
  let origBaseInsts = 0 as i32*;
  let origBaseCnt = 0;
  let origRecPreInsts = 0 as i32*;
  let origRecPreCnt = 0;
  let origCall1Args = 0 as i32*;
  let origCall2Args = 0 as i32*;
  unsafe {
    if (origBlkCount == 3 && baseRetCnt == 1 && paramCount <= 4 && fn.blkTermOp[0] == TERM_BR) {
      let s0 = fn.blkSucc0[0];
      let s1 = fn.blkSucc1[0];
      if (s0 != s1 && (s0 == recBlk || s1 == recBlk)) {
        origBaseIsS0 = s1 == recBlk;
        origBaseBlk = s0 if origBaseIsS0 else s1;
        if (origBaseBlk > 0 && origBaseBlk < origBlkCount && origBaseBlk != recBlk &&
            fn.blkTermOp[origBaseBlk] == TERM_RET) {
          origHdrCondVal = fn.blkCondVal[0];
          origBaseRetVal = fn.blkRetVal[origBaseBlk];
          origHdrInsts = scratchAlloc(16 * 4) as i32*;
          origBaseInsts = scratchAlloc(16 * 4) as i32*;
          origRecPreInsts = scratchAlloc(16 * 4) as i32*;
          origCall1Args = scratchAlloc(((paramCount + 1) as usize) * 4) as i32*;
          origCall2Args = scratchAlloc(((paramCount + 1) as usize) * 4) as i32*;
          let okP = true;
          let i0 = fn.blkFirstInst[0];
          while (i0 >= 0) {
            if (instOvfMode(fn.instFlags[i0] as i32) == OVF_TRAP || origHdrCnt >= 8) { okP = false; break; }
            origHdrInsts[origHdrCnt] = i0;
            origHdrCnt += 1;
            i0 = fn.instNext[i0];
          }
          let ib = fn.blkFirstInst[origBaseBlk];
          while (okP && ib >= 0) {
            if (instOvfMode(fn.instFlags[ib] as i32) == OVF_TRAP || origBaseCnt >= 4) { okP = false; break; }
            origBaseInsts[origBaseCnt] = ib;
            origBaseCnt += 1;
            ib = fn.instNext[ib];
          }
          let c1DstP = fn.instDstVal[call1Inst];
          let c2DstP = fn.instDstVal[call2Inst];
          let addDstP = fn.instDstVal[addInst];
          let ir = fn.blkFirstInst[recBlk];
          while (okP && ir >= 0) {
            if (ir != call1Inst && ir != call2Inst && ir != addInst) {
              if (instOvfMode(fn.instFlags[ir] as i32) == OVF_TRAP || origRecPreCnt >= 8) { okP = false; break; }
              let rac = fn.instArgCount[ir] as i32;
              let rast = fn.instArgStart[ir];
              for (let ai = 0; ai < rac; ai += 1) {
                let av = fn.argPool[rast + ai];
                if (av == c1DstP || av == c2DstP || av == addDstP) { okP = false; break; }
              }
              origRecPreInsts[origRecPreCnt] = ir;
              origRecPreCnt += 1;
            }
            ir = fn.instNext[ir];
          }
          if (okP) {
            let c1a = fn.instArgStart[call1Inst];
            let c2a = fn.instArgStart[call2Inst];
            for (let ai = 0; ai < paramCount; ai += 1) {
              let v1 = fn.argPool[c1a + ai];
              let v2 = fn.argPool[c2a + ai];
              if (v1 == c1DstP || v1 == c2DstP || v1 == addDstP ||
                  v2 == c1DstP || v2 == c2DstP || v2 == addDstP) {
                okP = false;
                break;
              }
              origCall1Args[ai] = v1;
              origCall2Args[ai] = v2;
            }
          }
          canPeel = okP;
        }
      }
    }
  }

  let bld = new MirBuilder(mod, fn);
  let r0 = fn.rootRegion;
  let loopHdr = bld.addBlock(r0);

  // Move all instructions and terminator from bb0 into loopHdr.
  unsafe {
    let cur = fn.blkFirstInst[0];
    let tail = fn.blkLastInst[0];
    let cnt = fn.blkInstCount[0];
    let ii = cur;
    while (ii >= 0) {
      fn.instBlockId[ii] = loopHdr;
      let dst = fn.instDstVal[ii];
      if (dst >= 0 && dst < origValCount) fn.valDefBlock[dst] = loopHdr;
      ii = fn.instNext[ii];
    }
    fn.blkFirstInst[loopHdr] = cur;
    fn.blkLastInst[loopHdr] = tail;
    fn.blkInstCount[loopHdr] = cnt;
    fn.blkFirstInst[0] = -1;
    fn.blkLastInst[0] = -1;
    fn.blkInstCount[0] = 0;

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
    fn.blkSwitchCount[loopHdr] = fn.blkSwitchCount[0];
  }

  let scMap = scratchMark();
  let valMap = mirInitValMap(origValCount + fn.paramCount + 2);
  let hdrParams = 0 as i32*;
  unsafe { hdrParams = scratchAlloc(((paramCount + 1) as usize) * 4) as i32*; }
  for (let p = 0; p < paramCount; p += 1) {
    let ep = fn.paramValStart + p;
    unsafe {
      let bp = bld.addBlockParam(loopHdr, fn.valTy[ep]);
      valMap[ep] = bp;
      hdrParams[p] = bp;
    }
  }
  let accParam = bld.addBlockParam(loopHdr, fn.retTy);
  let peelMapCap = fn.valCount + 1;

  // Rewrite entry-param uses in all blocks >= 1 (including loopHdr, excluding preheader bb0).
  for (let bi = 1; bi < fn.blkCount; bi += 1) {
    unsafe {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let ac = fn.instArgCount[ii] as i32;
        let as0 = fn.instArgStart[ii];
        for (let ai = 0; ai < ac; ai += 1) {
          let ov = fn.argPool[as0 + ai];
          if (ov >= 0 && ov < origValCount && valMap[ov] != ov) fn.argPool[as0 + ai] = valMap[ov];
        }
        ii = fn.instNext[ii];
      }
      let term = fn.blkTermOp[bi];
      if ((term == TERM_BR || term == TERM_SWITCH) && fn.blkCondVal[bi] >= 0 && fn.blkCondVal[bi] < origValCount) {
        fn.blkCondVal[bi] = valMap[fn.blkCondVal[bi]];
      }
      if (term == TERM_RET && fn.blkRetVal[bi] >= 0 && fn.blkRetVal[bi] < origValCount) {
        fn.blkRetVal[bi] = valMap[fn.blkRetVal[bi]];
      }
    }
  }

  // Copy call2's args into scratch before pushing new args (pushArg may realloc argPool).
  let c1Dst = -1;
  let jStart = 0;
  unsafe {
    let call2Args = scratchAlloc(((paramCount + 1) as usize) * 4) as i32*;
    let c2As0 = fn.instArgStart[call2Inst];
    for (let ai = 0; ai < paramCount; ai += 1) {
      call2Args[ai] = fn.argPool[c2As0 + ai];
    }
    c1Dst = fn.instDstVal[call1Inst];

    // Build preheader bb0: acc0 = 0; jmp loopHdr(entryParams..., acc0).
    bld.positionAtBlock(0);
    let acc0 = bld.appendInst0(MIR_OP_CONST_INT, fn.retTy, 0, 0, 0 as i64, 0);
    let preStart = fn.argCount;
    for (let p = 0; p < paramCount; p += 1) fn.pushArg(fn.paramValStart + p);
    fn.pushArg(acc0);
    bld.setTermJmp(0, loopHdr, preStart, paramCount + 1);

    // Rewrite base-case return blocks to return baseVal + accParam.
    for (let bi = 1; bi < origBlkCount; bi += 1) {
      if (bi == recBlk) continue;
      if (fn.blkTermOp[bi] != TERM_RET) continue;
      let baseVal = fn.blkRetVal[bi];
      bld.positionAtBlock(bi);
      let sumRet = bld.appendInst2(MIR_OP_ADD, fn.retTy, 0, 0, 0 as i64, 0, baseVal, accParam);
      bld.setTermRet(bi, sumRet);
    }

    if (canPeel) {
      // Rewrite recBlk to inline 1 step of call1 with base-case guards on call1 and both subcalls:
      //   if (base(call1Args)) {
      //     acc1 = accParam + baseVal(call1Args);
      //   } else {
      //     acc1a = guardedCall(accParam, a1(call1Args));
      //     acc1  = guardedCall(acc1a, a2(call1Args));
      //   }
      //   jmp loopHdr(call2Args..., acc1);
      let p1Args = scratchAlloc(((paramCount + 1) as usize) * 4) as i32*;
      let c1As0 = fn.instArgStart[call1Inst];
      for (let ai = 0; ai < paramCount; ai += 1) {
        p1Args[ai] = fn.argPool[c1As0 + ai];
      }
      // Unlink call1, call2, and addInst; keep existing recPre insts in recBlk for call1Args/call2Args.
      mirUnlinkInst(fn, addInst);
      mirUnlinkInst(fn, call2Inst);
      mirUnlinkInst(fn, call1Inst);

      let chkMap = scratchAlloc(((peelMapCap + 1) as usize) * 4) as i32*;
      for (let v = 0; v <= peelMapCap; v += 1) chkMap[v] = -1;
      for (let p = 0; p < paramCount; p += 1) {
        let ep = fn.paramValStart + p;
        if (ep >= 0 && ep < peelMapCap) chkMap[ep] = p1Args[p];
        let hp = hdrParams[p];
        if (hp >= 0 && hp < peelMapCap) chkMap[hp] = p1Args[p];
      }
      bld.positionAtBlock(recBlk);
      clonePureInstList(bld, fn, origHdrInsts, origHdrCnt, chkMap, peelMapCap);
      let c1Cond = chkMap[origHdrCondVal] if (origHdrCondVal >= 0 && origHdrCondVal < peelMapCap && chkMap[origHdrCondVal] >= 0) else origHdrCondVal;

      let c1BaseBlk = bld.addBlock(r0);
      let c1ExpandBlk = bld.addBlock(r0);

      if (origBaseIsS0) {
        bld.setTermBr(recBlk, c1Cond, c1BaseBlk, 0, 0, c1ExpandBlk, 0, 0);
      } else {
        bld.setTermBr(recBlk, c1Cond, c1ExpandBlk, 0, 0, c1BaseBlk, 0, 0);
      }

      // c1BaseBlk: accBase = accParam + baseVal(p1Args); jmp loopHdr(call2Args..., accBase)
      bld.positionAtBlock(c1BaseBlk);
      clonePureInstList(bld, fn, origBaseInsts, origBaseCnt, chkMap, peelMapCap);
      let c1Bv = chkMap[origBaseRetVal] if (origBaseRetVal >= 0 && origBaseRetVal < peelMapCap && chkMap[origBaseRetVal] >= 0) else origBaseRetVal;
      let accBase = bld.appendInst2(MIR_OP_ADD, fn.retTy, 0, 0, 0 as i64, 0, accParam, c1Bv);
      let bAs = fn.argCount;
      for (let ai = 0; ai < paramCount; ai += 1) fn.pushArg(call2Args[ai]);
      fn.pushArg(accBase);
      bld.setTermJmp(c1BaseBlk, loopHdr, bAs, paramCount + 1);

      // c1ExpandBlk: expand 1 step of f(p1Args) = f(sub1Args) + f(sub2Args) with base-case guards on both!
      bld.positionAtBlock(c1ExpandBlk);
      let expMap = scratchAlloc(((peelMapCap + 1) as usize) * 4) as i32*;
      for (let v = 0; v <= peelMapCap; v += 1) expMap[v] = -1;
      for (let p = 0; p < paramCount; p += 1) {
        let ep = fn.paramValStart + p;
        if (ep >= 0 && ep < peelMapCap) expMap[ep] = p1Args[p];
        let hp = hdrParams[p];
        if (hp >= 0 && hp < peelMapCap) expMap[hp] = p1Args[p];
      }
      clonePureInstList(bld, fn, origHdrInsts, origHdrCnt, expMap, peelMapCap);
      clonePureInstList(bld, fn, origRecPreInsts, origRecPreCnt, expMap, peelMapCap);
      let sub1Args = scratchAlloc(((paramCount + 1) as usize) * 4) as i32*;
      let sub2Args = scratchAlloc(((paramCount + 1) as usize) * 4) as i32*;
      for (let ai = 0; ai < paramCount; ai += 1) {
        let ov1 = origCall1Args[ai];
        let ov2 = origCall2Args[ai];
        sub1Args[ai] = expMap[ov1] if (ov1 >= 0 && ov1 < peelMapCap && expMap[ov1] >= 0) else ov1;
        sub2Args[ai] = expMap[ov2] if (ov2 >= 0 && ov2 < peelMapCap && expMap[ov2] >= 0) else ov2;
      }
      let accAfterS1 = emitGuardedSelfCall(
        bld, fn, r0, paramCount, hdrParams, peelMapCap,
        origHdrInsts, origHdrCnt, origHdrCondVal, origBaseIsS0,
        origBaseInsts, origBaseCnt, origBaseRetVal,
        sub1Args, accParam
      );
      let accAfterS2 = emitGuardedSelfCall(
        bld, fn, r0, paramCount, hdrParams, peelMapCap,
        origHdrInsts, origHdrCnt, origHdrCondVal, origBaseIsS0,
        origBaseInsts, origBaseCnt, origBaseRetVal,
        sub2Args, accAfterS1
      );
      let expEndBlk = bld.curBlock;
      jStart = fn.argCount;
      for (let ai = 0; ai < paramCount; ai += 1) fn.pushArg(call2Args[ai]);
      fn.pushArg(accAfterS2);
      bld.setTermJmp(expEndBlk, loopHdr, jStart, paramCount + 1);
    } else {
      // Rewrite recBlk: accNext = accParam + c1Dst; unlink addInst & call2Inst; jmp loopHdr(call2Args..., accNext).
      bld.positionAtBlock(recBlk);
      let accNext = bld.appendInst2(MIR_OP_ADD, fn.retTy, 0, 0, 0 as i64, 0, accParam, c1Dst);
      jStart = fn.argCount;
      for (let ai = 0; ai < paramCount; ai += 1) {
        fn.pushArg(call2Args[ai]);
      }
      fn.pushArg(accNext);
      mirUnlinkInst(fn, addInst);
      mirUnlinkInst(fn, call2Inst);
      bld.setTermJmp(recBlk, loopHdr, jStart, paramCount + 1);
    }
  }

  scratchReset(scMap);
  scratchReset(scPeel);
  fn.cfgDirty = 1;
  mirAnalyzeFunc(fn);
  return 1;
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
  if (callee.blkInstCount[0] > 24) return false; }
  if ((callee.effectMask & ~caller.effectMask) != 0) return false;
  unsafe { if (caller.regCount > 0 && (callee.effectMask & ~caller.regEffectMask[0]) != 0) return false; }
  // Bail on linear or secret values inside callee for simplicity/safety.
  for (let v = 0; v < callee.valCount; v += 1) {
    unsafe { if ((callee.getValFlags(v) & VF_LINEAR) != 0 || mod.tyKind[callee.valTy[v]] == MIR_TY_LINEAR) return false; }
    if (((callee.getValSecLabel(v) as i32) & SEC_SECRET) != 0) return false;
  }
  let nonNop = 0;
  let calls = 0;
  unsafe { let ii = callee.blkFirstInst[0];
  while (ii >= 0) {
    let op = callee.instOp[ii] as i32;
    if (op != MIR_OP_NOP) nonNop += 1;
    if (op == MIR_OP_STACK_SLOT || op == MIR_OP_LINEAR_MAKE || op == MIR_OP_LINEAR_CONSUME) return false;
    if (op == MIR_OP_CALL_INDIRECT) calls += 1;
    if (op == MIR_OP_CALL) {
      calls += 1;
      let targetIdx = callee.instExtra[ii];
      if (targetIdx >= 0 && targetIdx < mod.fnCount && mirFuncHasRetSlot(mod.getFunc(targetIdx))) {
        return false; // Preserve callee shadow-stack reclamation boundary for callers with loops.
      }
    }
    ii = callee.instNext[ii];
  } }
  if (calls == 0) return nonNop <= 20;
  return nonNop <= 14;
}

function singleBlockFitsBudget(callee: MirFunc, origCallerInsts: i32, curCallerInsts: i32): bool {
  let cCnt = 0;
  let calls = 0;
  unsafe {
    let ii = callee.blkFirstInst[0];
    while (ii >= 0) {
      let op = callee.instOp[ii] as i32;
      if (op != MIR_OP_NOP) {
        cCnt += 1;
        if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT) calls += 1;
      }
      ii = callee.instNext[ii];
    }
  }
  if (calls == 0 && cCnt <= 6) {
    return origCallerInsts <= 1600 && curCallerInsts + cCnt <= 2000;
  }
  if (calls == 0) {
    return origCallerInsts <= 900 && curCallerInsts + cCnt <= 1200;
  }
  return origCallerInsts <= 600 && curCallerInsts + cCnt <= 800;
}

// Checks eligibility for tiny 2-3 block acyclic leaf helpers (e.g. ByteBuffer.writeByte
// with its bounds-check unreachable trap block, or small `if (c) return a; return b;`).
function canInlineMultiBlockCallee(caller: MirFunc, callee: MirFunc, mod: MirModule): i32 {
  if (caller.cc == CC_KERNEL) return -1;
  if (callee.id == caller.id) return -1;
  if (
    bytesContains(callee.namePtr, callee.nameLen, "__vdisp_" as usize, 8) ||
    bytesContains(callee.namePtr, callee.nameLen, "__vtab_" as usize, 7)
  ) {
    return -1;
  }
  let bc = callee.blkCount;
  if (bc < 2 || bc > 3 || callee.regCount != 1) return -1;
  unsafe {
    if (callee.blkParamCount[0] != 0) return -1;
  }
  if ((callee.effectMask & ~caller.effectMask) != 0) return -1;
  unsafe {
    if (caller.regCount > 0 && (callee.effectMask & ~caller.regEffectMask[0]) != 0) return -1;
  }
  for (let v = 0; v < callee.valCount; v += 1) {
    unsafe {
      if ((callee.getValFlags(v) & VF_LINEAR) != 0 || mod.tyKind[callee.valTy[v]] == MIR_TY_LINEAR) return -1;
      if (((callee.getValSecLabel(v) as i32) & SEC_SECRET) != 0) return -1;
    }
  }
  let totalInsts = 0;
  let retCnt = 0;
  unsafe {
    for (let cb = 0; cb < bc; cb += 1) {
      let term = callee.blkTermOp[cb];
      if (term == TERM_JMP) {
        let s0 = callee.blkSucc0[cb];
        if (s0 <= cb || s0 >= bc) return -1;
      } else if (term == TERM_BR) {
        let s0 = callee.blkSucc0[cb];
        let s1 = callee.blkSucc1[cb];
        if (s0 <= cb || s0 >= bc || s1 <= cb || s1 >= bc) return -1;
      } else if (term == TERM_RET) {
        retCnt += 1;
        if (retCnt > 2) return -1;
      } else if (term != TERM_UNREACHABLE) {
        return -1;
      }
      let ii = callee.blkFirstInst[cb];
      while (ii >= 0) {
        let op = callee.instOp[ii] as i32;
        if (op != MIR_OP_NOP) totalInsts += 1;
        if (totalInsts > 24) return -1;
        if (op == MIR_OP_STACK_SLOT || op == MIR_OP_LINEAR_MAKE || op == MIR_OP_LINEAR_CONSUME) return -1;
        if (op == MIR_OP_CALL) {
          let targetIdx = callee.instExtra[ii];
          if (targetIdx >= 0 && targetIdx < mod.fnCount && mirFuncHasRetSlot(mod.getFunc(targetIdx))) {
            return -1;
          }
        }
        ii = callee.instNext[ii];
      }
    }
  }
  if (retCnt <= 0) return -1;
  return totalInsts;
}

@alloc(ManualScratch)
function tryInlineMultiBlockCall(mod: MirModule, fn: MirFunc, callBlk: i32, callInst: i32, callee: MirFunc): i32 {
  let sc = scratchMark();
  unsafe {
    let bc = callee.blkCount;
    let regId = fn.blkRegionId[callBlk];
    let callLoc = fn.getInstLocId(callInst);
    let callDst = fn.instDstVal[callInst];
    let callAs0 = fn.instArgStart[callInst];
    let origValCount = fn.valCount;
    let cValMap = scratchAlloc(((callee.valCount + 1) as usize) * 4) as i32*;
    for (let v = 0; v <= callee.valCount; v += 1) cValMap[v] = -1;
    for (let p = 0; p < callee.paramCount; p += 1) {
      cValMap[callee.paramValStart + p] = fn.argPool[callAs0 + p];
    }

    let bld = new MirBuilder(mod, fn);
    let newBlks = scratchAlloc(((bc + 1) as usize) * 4) as i32*;
    for (let cb = 0; cb < bc; cb += 1) {
      newBlks[cb] = bld.addBlock(regId);
      if (cb > 0) {
        let pc = callee.blkParamCount[cb];
        let ps = callee.blkParamStart[cb];
        for (let pi = 0; pi < pc; pi += 1) {
          let oldP = callee.argPool[ps + pi];
          let np = bld.addBlockParam(newBlks[cb], callee.valTy[oldP]);
          if (oldP >= 0 && oldP < callee.valCount) cValMap[oldP] = np;
        }
      }
    }

    // Split `callBlk` right after `callInst`: move trailing instructions & terminator to `contBlk`.
    let contBlk = bld.addBlock(regId);
    let tailHead = fn.instNext[callInst];
    if (tailHead >= 0) {
      fn.instPrev[tailHead] = -1;
      let tailLast = fn.blkLastInst[callBlk];
      let movedCnt = 0;
      let cur = tailHead;
      while (cur >= 0) {
        fn.instBlockId[cur] = contBlk;
        let dv = fn.instDstVal[cur];
        if (dv >= 0 && dv < fn.valCount) fn.valDefBlock[dv] = contBlk;
        movedCnt += 1;
        cur = fn.instNext[cur];
      }
      fn.blkFirstInst[contBlk] = tailHead;
      fn.blkLastInst[contBlk] = tailLast;
      fn.blkInstCount[contBlk] = movedCnt;
      let prevCall = fn.instPrev[callInst];
      fn.blkLastInst[callBlk] = prevCall;
      if (prevCall >= 0) fn.instNext[prevCall] = -1;
      else fn.blkFirstInst[callBlk] = -1;
      fn.blkInstCount[callBlk] -= (movedCnt + 1);
      fn.instBlockId[callInst] = -1;
      fn.instPrev[callInst] = -1;
      fn.instNext[callInst] = -1;
    } else {
      mirUnlinkInst(fn, callInst);
    }

    // Move terminator from `callBlk` to `contBlk`.
    fn.blkTermOp[contBlk] = fn.blkTermOp[callBlk];
    fn.blkCondVal[contBlk] = fn.blkCondVal[callBlk];
    fn.blkRetVal[contBlk] = fn.blkRetVal[callBlk];
    fn.blkSucc0[contBlk] = fn.blkSucc0[callBlk];
    fn.blkSucc1[contBlk] = fn.blkSucc1[callBlk];
    fn.blkArg0Start[contBlk] = fn.blkArg0Start[callBlk];
    fn.blkArg0Count[contBlk] = fn.blkArg0Count[callBlk];
    fn.blkArg1Start[contBlk] = fn.blkArg1Start[callBlk];
    fn.blkArg1Count[contBlk] = fn.blkArg1Count[callBlk];
    fn.blkSwitchStart[contBlk] = fn.blkSwitchStart[callBlk];
    fn.blkSwitchCount[contBlk] = fn.blkSwitchCount[callBlk];
    bld.setTermJmp(callBlk, newBlks[0], 0, 0);

    // Count callee ret blocks to decide direct replacement vs contBlk block param.
    let retBlkCnt = 0;
    for (let cb = 0; cb < bc; cb += 1) {
      if (callee.blkTermOp[cb] == TERM_RET) retBlkCnt += 1;
    }
    let needRetParam = callDst >= 0 && callee.retTy != TY_MIR_VOID && retBlkCnt >= 2;
    let contRetParam = bld.addBlockParam(contBlk, fn.valTy[callDst]) if needRetParam else -1;
    let singleRetVal = -1;

    let tmpArgs = scratchAlloc(64 * 4) as i32*;
    for (let cb = 0; cb < bc; cb += 1) {
      bld.positionAtBlock(newBlks[cb]);
      let ci = callee.blkFirstInst[cb];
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
          let nArgs = cac if cac <= 64 else 64;
          for (let ai = 0; ai < nArgs; ai += 1) {
            let ov = callee.argPool[cas0 + ai];
            tmpArgs[ai] = cValMap[ov] if (ov >= 0 && ov < callee.valCount && cValMap[ov] >= 0) else ov;
          }
          let nDst = -1;
          if (nArgs == 0) nDst = bld.appendInst0(cop, cty, cflags, cextra, cimm, newLoc);
          else if (nArgs == 1) nDst = bld.appendInst1(cop, cty, cflags, cextra, cimm, newLoc, tmpArgs[0]);
          else if (nArgs == 2) nDst = bld.appendInst2(cop, cty, cflags, cextra, cimm, newLoc, tmpArgs[0], tmpArgs[1]);
          else nDst = bld.appendInstN(cop, cty, cflags, cextra, cimm, newLoc, tmpArgs, nArgs);
          let oldDst = callee.instDstVal[ci];
          if (oldDst >= 0 && oldDst < callee.valCount && nDst >= 0) {
            cValMap[oldDst] = nDst;
            if (callee.hasValMeta != 0 && fn.hasValMeta != 0) {
              fn.setValMetaAll(
                nDst,
                callee.getValAliasRegion(oldDst),
                callee.getValAddrSpace(oldDst),
                callee.getValUniformity(oldDst),
                callee.getValSecLabel(oldDst),
                callee.getValFlags(oldDst)
              );
            }
          }
        }
        ci = callee.instNext[ci];
      }

      let term = callee.blkTermOp[cb];
      if (term == TERM_JMP) {
        let s0 = callee.blkSucc0[cb];
        let a0c = callee.blkArg0Count[cb];
        let a0s = callee.blkArg0Start[cb];
        let ns = fn.argCount;
        for (let ai = 0; ai < a0c; ai += 1) {
          let ov = callee.argPool[a0s + ai];
          fn.pushArg(cValMap[ov] if (ov >= 0 && ov < callee.valCount && cValMap[ov] >= 0) else ov);
        }
        bld.setTermJmp(newBlks[cb], newBlks[s0], ns, a0c);
      } else if (term == TERM_BR) {
        let cv = callee.blkCondVal[cb];
        let mcv = cValMap[cv] if (cv >= 0 && cv < callee.valCount && cValMap[cv] >= 0) else cv;
        let s0 = callee.blkSucc0[cb];
        let s1 = callee.blkSucc1[cb];
        let a0c = callee.blkArg0Count[cb];
        let a0s = callee.blkArg0Start[cb];
        let a1c = callee.blkArg1Count[cb];
        let a1s = callee.blkArg1Start[cb];
        let ns0 = fn.argCount;
        for (let ai = 0; ai < a0c; ai += 1) {
          let ov = callee.argPool[a0s + ai];
          fn.pushArg(cValMap[ov] if (ov >= 0 && ov < callee.valCount && cValMap[ov] >= 0) else ov);
        }
        let ns1 = fn.argCount;
        for (let ai = 0; ai < a1c; ai += 1) {
          let ov = callee.argPool[a1s + ai];
          fn.pushArg(cValMap[ov] if (ov >= 0 && ov < callee.valCount && cValMap[ov] >= 0) else ov);
        }
        bld.setTermBr(newBlks[cb], mcv, newBlks[s0], ns0, a0c, newBlks[s1], ns1, a1c);
      } else if (term == TERM_RET) {
        let rv = callee.blkRetVal[cb];
        let mrv = cValMap[rv] if (rv >= 0 && rv < callee.valCount && cValMap[rv] >= 0) else rv;
        if (needRetParam) {
          let rs = fn.argCount;
          fn.pushArg(mrv);
          bld.setTermJmp(newBlks[cb], contBlk, rs, 1);
        } else {
          if (callDst >= 0 && callee.retTy != TY_MIR_VOID && mrv >= 0) singleRetVal = mrv;
          bld.setTermJmp(newBlks[cb], contBlk, 0, 0);
        }
      } else {
        bld.setTermUnreachable(newBlks[cb]);
      }
    }

    if (callDst >= 0 && callDst < origValCount) {
      let rep = contRetParam if needRetParam else singleRetVal;
      if (rep >= 0) {
        let fullMap = mirInitValMap(fn.valCount);
        fullMap[callDst] = rep;
        mirReplaceAllUses(fn, fullMap);
      }
    }
    scratchReset(sc);
    return contBlk;
  }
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

  let origCallerInsts = 0;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe { origCallerInsts += fn.blkInstCount[bi]; }
  }
  let curCallerInsts = origCallerInsts;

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
            (fn.instArgCount[ii] as i32) == callee.paramCount &&
            singleBlockFitsBudget(callee, origCallerInsts, curCallerInsts)
          ) {
            anyInlineable = true;
            let ci = callee.blkFirstInst[0];
            while (ci >= 0) {
              if ((callee.instOp[ci] as i32) != MIR_OP_NOP) {
                addInsts += 1;
                curCallerInsts += 1;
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
  let inlined = 0;
  if (anyInlineable) {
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
      let simCurInsts = origCallerInsts;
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
                (fn.instArgCount[ii] as i32) == callee.paramCount &&
                singleBlockFitsBudget(callee, origCallerInsts, simCurInsts)
              ) {
                let ci = callee.blkFirstInst[0];
                while (ci >= 0) {
                  if ((callee.instOp[ci] as i32) != MIR_OP_NOP) {
                    simCurInsts += 1;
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
  let emitCurInsts = origCallerInsts;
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
      if (
        !canInlineCallee(fn, callee, mod) ||
        (callee.effectMask & ~regEff) != 0 ||
        !singleBlockFitsBudget(callee, origCallerInsts, emitCurInsts)
      ) {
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
          emitCurInsts += 1;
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
  } // end unsafe
  } // end if (anyInlineable)

  // Phase 2: inline tiny 2-3 block acyclic leaf helpers (e.g. bounds-checked ByteBuffer.writeByte)
  // under strict caller-size and block-count caps.
  let mbInlined = 0;
  let mbCurInsts = curCallerInsts;
  if (fn.cc != CC_KERNEL && origCallerInsts <= 500 && fn.blkCount <= 100) {
    let origBlkCnt = fn.blkCount;
    for (let bi = 0; bi < origBlkCnt && mbInlined < 12; bi += 1) {
      let curBlk = bi;
      let keepScanning = true;
      while (keepScanning && mbInlined < 12) {
        keepScanning = false;
        unsafe {
          let regEff = fn.regEffectMask[fn.blkRegionId[curBlk]] if fn.blkRegionId[curBlk] >= 0 else fn.effectMask;
          let ii = fn.blkFirstInst[curBlk];
          while (ii >= 0) {
            let nxt = fn.instNext[ii];
            if ((fn.instOp[ii] as i32) == MIR_OP_CALL) {
              let calleeIdx = fn.instExtra[ii];
              if (calleeIdx >= 0 && calleeIdx < mod.fnCount) {
                let callee = mod.getFunc(calleeIdx);
                let cTotalInsts = canInlineMultiBlockCallee(fn, callee, mod);
                if (
                  cTotalInsts >= 0 &&
                  (callee.effectMask & ~regEff) == 0 &&
                  (fn.instArgCount[ii] as i32) == callee.paramCount &&
                  mbCurInsts + cTotalInsts <= 650 &&
                  fn.blkCount + callee.blkCount + 1 <= 120
                ) {
                  let contBlk = tryInlineMultiBlockCall(mod, fn, curBlk, ii, callee);
                  mbInlined += 1;
                  mbCurInsts += cTotalInsts;
                  curBlk = contBlk;
                  keepScanning = true;
                  break;
                }
              }
            }
            ii = nxt;
          }
        }
      }
    }
    if (mbInlined > 0) {
      fn.cfgDirty = 1;
      mirAnalyzeFunc(fn);
      inlined += mbInlined;
    }
  }

  if (inlined > 0 && fn.cc == CC_KERNEL) {
    let unifErr = new ByteBuffer(256);
    if (mirVerifyUniformityPostInline(mod, fn, unifErr) > 0) {
      unifErr.writeByte(0);
      diagError(unifErr.data as u8*);
      diagFlushStructured();
      exit(2);
    }
  }
  return inlined;
}
