// SPDX-License-Identifier: AGPL-3.0-or-later
// Dual-Class (GPR + XMM/SSE2) Linear Scan Register Allocator for Flat SoA SSA IR.
import { scratchAlloc as alloc } from "../../stage0/arena";
import { TY_F32, TY_F64 } from "../../stage0/checker";
import {
  IF_DEAD,
  OP_ADD,
  OP_AND,
  OP_ASHR,
  OP_BLK_PARAM,
  OP_CALL,
  OP_CONST_F64,
  OP_CONST_I64,
  OP_FADD,
  OP_FDIV,
  OP_FMA,
  OP_FMUL,
  OP_FNEG,
  OP_FSUB,
  OP_ITOF,
  OP_MUL,
  OP_NOP,
  OP_OR,
  OP_PARAM,
  OP_SHL,
  OP_SUB,
  OP_VEC_ADD,
  OP_VEC_FMA,
  OP_VEC_HADD,
  OP_VEC_LOAD,
  OP_VEC_SPLAT,
  OP_XOR,
  SsaBlock,
  SsaFunc,
  SsaInst,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  VF_CONST,
  VF_VEC2,
  ssaBlockPtr,
  ssaComputeDomTree,
  ssaComputeLoops,
  ssaComputeRpoAndPreds,
  ssaDominates,
  ssaInstPtr,
} from "./ssa-ir";

export const ABI_SYSV: i32 = 0;
export const ABI_WIN64: i32 = 1;
export const LOC_REMAT: i32 = -1000000;
export const IF_NOCLOBBER: i32 = 16;

export struct RegAllocResult {
  valLocPtr: ptr<i32>;
  valIsXmmPtr: ptr<i32>;
  valIsVecPtr: ptr<i32>;
  usedCalleeSavedMask: i32;
  usedXmmCalleeMask: i32;
  spillSlotCount: i32;
  hasCalls: i32;
}

const COALESCE_CAP: i32 = 8;

function isGprCalleeSaved(reg: i32): bool {
  return reg == 3 || reg == 5 || (reg >= 12 && reg <= 15);
}

function isValidGpr(reg: i32, allowRbp: bool): bool {
  return reg >= 0 && reg < 16 && reg != 4 && reg != 11 && (allowRbp || reg != 5);
}

function isLegalGprFor(reg: i32, cross: bool, allowRbp: bool): bool {
  return isValidGpr(reg, allowRbp) && (!cross || isGprCalleeSaved(reg));
}

function isLegalXmmFor(reg: i32, cross: bool, abi: i32): bool {
  return reg >= 0 && reg < 14 && (!cross || (abi == ABI_WIN64 && reg >= 6 && reg <= 13));
}

function callerGprAt(idx: i32): i32 {
  if (idx == 0) return 0;  // rax
  if (idx == 1) return 1;  // rcx
  if (idx == 2) return 2;  // rdx
  if (idx == 3) return 6;  // rsi
  if (idx == 4) return 7;  // rdi
  if (idx == 5) return 8;  // r8
  if (idx == 6) return 9;  // r9
  return 10;               // r10
}

function calleeGprAt(idx: i32): i32 {
  if (idx == 0) return 3;  // rbx
  if (idx == 1) return 12; // r12
  if (idx == 2) return 13; // r13
  if (idx == 3) return 14; // r14
  if (idx == 4) return 15; // r15
  return 5;                // rbp
}

function isTwoAddrAluOp(op: i32): bool {
  return (
    op == OP_ADD ||
    op == OP_SUB ||
    op == OP_MUL ||
    op == OP_AND ||
    op == OP_OR ||
    op == OP_XOR ||
    op == OP_SHL ||
    op == OP_ASHR ||
    op == OP_FADD ||
    op == OP_FSUB ||
    op == OP_FMUL ||
    op == OP_FDIV
  );
}

function isCommutativeAluOp(op: i32): bool {
  return (
    op == OP_ADD ||
    op == OP_MUL ||
    op == OP_AND ||
    op == OP_OR ||
    op == OP_XOR ||
    op == OP_FADD ||
    op == OP_FMUL
  );
}

function sysvParamGprAt(idx: i32): i32 {
  if (idx == 0) return 7; // rdi
  if (idx == 1) return 6; // rsi
  if (idx == 2) return 2; // rdx
  if (idx == 3) return 1; // rcx
  if (idx == 4) return 8; // r8
  if (idx == 5) return 9; // r9
  return -1;
}

function win64ParamGprAt(idx: i32): i32 {
  if (idx == 0) return 1; // rcx
  if (idx == 1) return 2; // rdx
  if (idx == 2) return 8; // r8
  if (idx == 3) return 9; // r9
  return -1;
}

function fitsImm32(v: i64): bool {
  let minI32: i64 = (0 as i64) - ((1 as i64) << (31 as i64));
  let maxI32: i64 = ((1 as i64) << (31 as i64)) - (1 as i64);
  return v >= minI32 && v <= maxI32;
}

@unsafe
function recordUse(
  valStart: ptr<i32>,
  valEnd: ptr<i32>,
  isRemat: ptr<i32>,
  valCount: i32,
  v: i32,
  pos: i32,
  bId: i32,
  useMask: ptr<u64>,
  useWords: i32,
  nBlocks: i32
): void {
  if (v < 0 || v >= valCount || isRemat[v] != 0) return;
  if (valStart[v] < 0 || pos < valStart[v]) valStart[v] = pos;
  if (pos > valEnd[v]) valEnd[v] = pos;
  if (useWords > 0 && bId >= 0 && bId < nBlocks) {
    let idx: i32 = v * useWords + (bId >> 6);
    useMask[idx] = useMask[idx] | ((1 as u64) << ((bId & 63) as u64));
  }
}

@unsafe
function recordDef(
  valStart: ptr<i32>,
  valEnd: ptr<i32>,
  isRemat: ptr<i32>,
  valCount: i32,
  v: i32,
  pos: i32,
  minEnd: i32
): void {
  if (v < 0 || v >= valCount || isRemat[v] != 0) return;
  if (valStart[v] < 0 || pos < valStart[v]) valStart[v] = pos;
  if (minEnd > valEnd[v]) valEnd[v] = minEnd;
}

@unsafe
function addSpillCost(
  spillCost: ptr<i32>,
  isRemat: ptr<i32>,
  valCount: i32,
  v: i32,
  weight: i32
): void {
  if (v < 0 || v >= valCount || weight <= 0 || isRemat[v] != 0) return;
  let cur: i32 = spillCost[v];
  let next: i32 = cur + weight;
  if (next < cur || next > 0x3fffffff) next = 0x3fffffff;
  spillCost[v] = next;
}

@unsafe
function addCoalescePartner(
  partnerVal: ptr<i32>,
  partnerPrio: ptr<i32>,
  partnerCnt: ptr<i32>,
  valCount: i32,
  a: i32,
  b: i32,
  prio: i32
): void {
  if (a < 0 || a >= valCount || b < 0 || b >= valCount || a == b) return;
  let base: i32 = a * COALESCE_CAP;
  let cnt: i32 = partnerCnt[a];

  let idx: i32 = -1;
  for (let i: i32 = 0; i < cnt; i++) {
    if (partnerVal[base + i] == b) {
      idx = i;
      break;
    }
  }
  if (idx >= 0) {
    if (prio > partnerPrio[base + idx]) {
      partnerPrio[base + idx] = prio;
      while (idx > 0 && partnerPrio[base + idx] > partnerPrio[base + idx - 1]) {
        let tv: i32 = partnerVal[base + idx];
        let tp: i32 = partnerPrio[base + idx];
        partnerVal[base + idx] = partnerVal[base + idx - 1];
        partnerPrio[base + idx] = partnerPrio[base + idx - 1];
        partnerVal[base + idx - 1] = tv;
        partnerPrio[base + idx - 1] = tp;
        idx -= 1;
      }
    }
    return;
  }

  if (cnt < COALESCE_CAP) {
    partnerVal[base + cnt] = b;
    partnerPrio[base + cnt] = prio;
    idx = cnt;
    partnerCnt[a] = cnt + 1;
  } else if (prio > partnerPrio[base + COALESCE_CAP - 1]) {
    idx = COALESCE_CAP - 1;
    partnerVal[base + idx] = b;
    partnerPrio[base + idx] = prio;
  } else {
    return;
  }

  while (idx > 0 && partnerPrio[base + idx] > partnerPrio[base + idx - 1]) {
    let tv: i32 = partnerVal[base + idx];
    let tp: i32 = partnerPrio[base + idx];
    partnerVal[base + idx] = partnerVal[base + idx - 1];
    partnerPrio[base + idx] = partnerPrio[base + idx - 1];
    partnerVal[base + idx - 1] = tv;
    partnerPrio[base + idx - 1] = tp;
    idx -= 1;
  }
}

@unsafe
function linkBlockEdgeArgs(
  fnPtr: usize,
  f: SsaFunc,
  res: RegAllocResult,
  isRemat: ptr<i32>,
  srcBlkId: i32,
  targetBlkId: i32,
  argStart: i32,
  argCount: i32,
  srcLoopDepth: i32,
  valCount: i32,
  partnerVal: ptr<i32>,
  partnerPrio: ptr<i32>,
  partnerCnt: ptr<i32>
): void {
  if (argCount <= 0 || targetBlkId < 0 || targetBlkId >= f.blockCount) return;
  let tblk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, targetBlkId));
  let n: i32 = argCount < tblk.paramCount ? argCount : tblk.paramCount;
  if (n <= 0) return;
  let d: i32 = srcLoopDepth;
  if (d < 0) d = 0;
  if (d > 4) d = 4;
  let isBack: bool = ssaDominates(fnPtr, targetBlkId, srcBlkId);
  let prio: i32 = (1 << (d * 3)) + (isBack ? 1 : 0);
  for (let i: i32 = 0; i < n; i++) {
    let pVal: i32 = f.blockParamsPtr[tblk.paramStart + i];
    let edgeArgVal: i32 = f.jmpArgsPtr[argStart + i];
    if (pVal < 0 || pVal >= valCount || edgeArgVal < 0 || edgeArgVal >= valCount) continue;
    if (pVal == edgeArgVal) continue;
    if (isRemat[pVal] != 0 || isRemat[edgeArgVal] != 0) continue;
    if (res.valIsXmmPtr[pVal] != res.valIsXmmPtr[edgeArgVal]) continue;
    addCoalescePartner(partnerVal, partnerPrio, partnerCnt, valCount, pVal, edgeArgVal, prio);
    addCoalescePartner(partnerVal, partnerPrio, partnerCnt, valCount, edgeArgVal, pVal, prio);
  }
}

@unsafe
function tryAddTwoAddrCoalesce(
  f: SsaFunc,
  res: RegAllocResult,
  isRemat: ptr<i32>,
  valStart: ptr<i32>,
  valEnd: ptr<i32>,
  partnerVal: ptr<i32>,
  partnerPrio: ptr<i32>,
  partnerCnt: ptr<i32>,
  valCount: i32,
  dst: i32,
  arg: i32,
  prio: i32
): void {
  if (arg < 0 || arg >= valCount || arg == dst) return;
  if (isRemat[dst] != 0 || isRemat[arg] != 0) return;
  if ((f.valFlagsPtr[arg] & VF_CONST) != 0) return;
  if (res.valIsXmmPtr[dst] != res.valIsXmmPtr[arg]) return;
  if (valStart[dst] >= 0 && valEnd[arg] == valStart[dst]) {
    addCoalescePartner(partnerVal, partnerPrio, partnerCnt, valCount, dst, arg, prio);
    addCoalescePartner(partnerVal, partnerPrio, partnerCnt, valCount, arg, dst, prio);
  }
}

@unsafe
function assignSpillSlot(
  res: RegAllocResult,
  valIsVecPtr: ptr<i32>,
  valFlagsPtr: ptr<i32>,
  v: i32
): void {
  let slot: i32 = res.spillSlotCount;
  if ((valFlagsPtr[v] & 32) != 0) {
    // 32-byte (256-bit YMM, VF_VEC4) spills require 4-slot alignment and 4 consecutive 8-byte slots
    slot = (slot + 3) & ~3;
    res.spillSlotCount = slot + 4;
  } else if (valIsVecPtr[v] != 0) {
    // 16-byte vector spills require even slot index and 2 consecutive 8-byte slots
    if ((slot & 1) != 0) slot += 1;
    res.spillSlotCount = slot + 2;
  } else {
    res.spillSlotCount = slot + 1;
  }
  res.valLocPtr[v] = -(slot + 1);
}

@unsafe
function intervalLess(
  a: i32,
  b: i32,
  valStart: ptr<i32>,
  isParamVal: ptr<i32>
): bool {
  let sa: i32 = valStart[a];
  let sb: i32 = valStart[b];
  if (sa != sb) return sa < sb;
  let pa: i32 = isParamVal[a];
  let pb: i32 = isParamVal[b];
  if (pa != pb) return pa > pb;
  return a < b;
}

@unsafe
function siftDown(
  order: ptr<i32>,
  root: i32,
  len: i32,
  valStart: ptr<i32>,
  isParamVal: ptr<i32>
): void {
  let cur: i32 = root;
  while (true) {
    let left: i32 = cur * 2 + 1;
    if (left >= len) break;
    let largest: i32 = cur;
    if (intervalLess(order[largest], order[left], valStart, isParamVal)) {
      largest = left;
    }
    let right: i32 = left + 1;
    if (right < len && intervalLess(order[largest], order[right], valStart, isParamVal)) {
      largest = right;
    }
    if (largest == cur) break;
    let tmp: i32 = order[cur];
    order[cur] = order[largest];
    order[largest] = tmp;
    cur = largest;
  }
}

@unsafe
function sortIntervals(
  order: ptr<i32>,
  len: i32,
  valStart: ptr<i32>,
  isParamVal: ptr<i32>
): void {
  if (len <= 1) return;
  let i: i32 = (len >> 1) - 1;
  while (i >= 0) {
    siftDown(order, i, len, valStart, isParamVal);
    i -= 1;
  }
  let end: i32 = len - 1;
  while (end > 0) {
    let tmp: i32 = order[0];
    order[0] = order[end];
    order[end] = tmp;
    siftDown(order, 0, end, valStart, isParamVal);
    end -= 1;
  }
}

@unsafe
function expirePool(
  activeList: ptr<i32>,
  activeCntPtr: ptr<i32>,
  ownerMap: ptr<i32>,
  valLocPtr: ptr<i32>,
  valEnd: ptr<i32>,
  curStart: i32
): void {
  let cnt: i32 = activeCntPtr[0];
  let i: i32 = 0;
  while (i < cnt) {
    let v: i32 = activeList[i];
    if (valEnd[v] <= curStart) {
      let reg: i32 = valLocPtr[v];
      if (reg >= 0 && reg < 16) {
        ownerMap[reg] = -1;
      }
      cnt -= 1;
      activeList[i] = activeList[cnt];
    } else {
      i += 1;
    }
  }
  activeCntPtr[0] = cnt;
}

@unsafe
function allocGprInterval(
  res: RegAllocResult,
  valFlagsPtr: ptr<i32>,
  v: i32,
  curEnd: i32,
  cross: bool,
  allowRbp: bool,
  hint: i32,
  softHint: i32,
  valEnd: ptr<i32>,
  spillCost: ptr<i32>,
  partnerVal: ptr<i32>,
  partnerCnt: ptr<i32>,
  gprOwner: ptr<i32>,
  activeGpr: ptr<i32>,
  activeGprCntPtr: ptr<i32>
): void {
  let chosen: i32 = -1;

  // 1. Pre-coloring hint if free and legal for crossesCall
  if (isLegalGprFor(hint, cross, allowRbp) && gprOwner[hint] < 0) {
    chosen = hint;
  }

  // 2. Coalescing partner already allocated to a free & legal register
  if (chosen < 0) {
    let pBase: i32 = v * COALESCE_CAP;
    let pCnt: i32 = partnerCnt[v];
    for (let i: i32 = 0; i < pCnt; i++) {
      let u: i32 = partnerVal[pBase + i];
      let pr: i32 = res.valLocPtr[u];
      if (pr >= 0 && res.valIsXmmPtr[u] == 0 && isLegalGprFor(pr, cross, allowRbp) && gprOwner[pr] < 0) {
        chosen = pr;
        break;
      }
    }
  }

  // 3. Soft hint propagated from pre-colored / allocated coalescing partners
  if (chosen < 0 && isLegalGprFor(softHint, cross, allowRbp) && gprOwner[softHint] < 0) {
    chosen = softHint;
  }

  // 4. Free register from appropriate pool
  if (chosen < 0 && !cross) {
    for (let i: i32 = 0; i < 8; i++) {
      let r: i32 = callerGprAt(i);
      if (gprOwner[r] < 0) {
        chosen = r;
        break;
      }
    }
  }
  if (chosen < 0) {
    let calleeLimit: i32 = allowRbp ? 6 : 5;
    for (let i: i32 = 0; i < calleeLimit; i++) {
      let r: i32 = calleeGprAt(i);
      if (gprOwner[r] < 0) {
        chosen = r;
        break;
      }
    }
  }

  if (chosen >= 0) {
    res.valLocPtr[v] = chosen;
    gprOwner[chosen] = v;
    let cnt: i32 = activeGprCntPtr[0];
    activeGpr[cnt] = v;
    activeGprCntPtr[0] = cnt + 1;
    return;
  }

  // 5. Loop-depth weighted spill: evict eligible active interval with lowest spillCost
  // (breaking ties by largest end) only if it is cheaper (or equal cost & larger end) than v.
  let cnt: i32 = activeGprCntPtr[0];
  let curCost: i32 = spillCost[v];
  let bestIdx: i32 = -1;
  let bestCost: i32 = 0x7fffffff;
  let bestEnd: i32 = -1;
  for (let i: i32 = 0; i < cnt; i++) {
    let cand: i32 = activeGpr[i];
    let candReg: i32 = res.valLocPtr[cand];
    if (cross && !isGprCalleeSaved(candReg)) continue;
    let cCost: i32 = spillCost[cand];
    let cEnd: i32 = valEnd[cand];
    if (bestIdx < 0 || cCost < bestCost || (cCost == bestCost && cEnd > bestEnd)) {
      bestCost = cCost;
      bestEnd = cEnd;
      bestIdx = i;
    }
  }

  if (bestIdx >= 0 && (bestCost < curCost || (bestCost == curCost && bestEnd > curEnd))) {
    let spillVal: i32 = activeGpr[bestIdx];
    let freedReg: i32 = res.valLocPtr[spillVal];
    assignSpillSlot(res, res.valIsVecPtr, valFlagsPtr, spillVal);
    res.valLocPtr[v] = freedReg;
    gprOwner[freedReg] = v;
    activeGpr[bestIdx] = v;
  } else {
    assignSpillSlot(res, res.valIsVecPtr, valFlagsPtr, v);
  }
}

@unsafe
function allocXmmInterval(
  res: RegAllocResult,
  valFlagsPtr: ptr<i32>,
  v: i32,
  curEnd: i32,
  cross: bool,
  abi: i32,
  hint: i32,
  softHint: i32,
  valEnd: ptr<i32>,
  spillCost: ptr<i32>,
  partnerVal: ptr<i32>,
  partnerCnt: ptr<i32>,
  xmmOwner: ptr<i32>,
  activeXmm: ptr<i32>,
  activeXmmCntPtr: ptr<i32>
): void {
  // On SysV all XMM0..13 are caller-saved, so a call-crossing XMM value must spill.
  if (cross && abi == ABI_SYSV) {
    assignSpillSlot(res, res.valIsVecPtr, valFlagsPtr, v);
    return;
  }

  let chosen: i32 = -1;

  // 1. Pre-coloring hint if free and legal for crossesCall + ABI
  if (isLegalXmmFor(hint, cross, abi) && xmmOwner[hint] < 0) {
    chosen = hint;
  }

  // 2. Coalescing partner already allocated to a free & legal register
  if (chosen < 0) {
    let pBase: i32 = v * COALESCE_CAP;
    let pCnt: i32 = partnerCnt[v];
    for (let i: i32 = 0; i < pCnt; i++) {
      let u: i32 = partnerVal[pBase + i];
      let pr: i32 = res.valLocPtr[u];
      if (pr >= 0 && res.valIsXmmPtr[u] != 0 && isLegalXmmFor(pr, cross, abi) && xmmOwner[pr] < 0) {
        chosen = pr;
        break;
      }
    }
  }

  // 3. Soft hint propagated from pre-colored / allocated coalescing partners
  if (chosen < 0 && isLegalXmmFor(softHint, cross, abi) && xmmOwner[softHint] < 0) {
    chosen = softHint;
  }

  // 4. Free register from appropriate pool (xmm14, xmm15 reserved scratch)
  if (chosen < 0 && !cross) {
    let callerLimit: i32 = abi == ABI_WIN64 ? 6 : 14;
    for (let r: i32 = 0; r < callerLimit; r++) {
      if (xmmOwner[r] < 0) {
        chosen = r;
        break;
      }
    }
  }
  if (chosen < 0 && abi == ABI_WIN64) {
    for (let r: i32 = 6; r <= 13; r++) {
      if (xmmOwner[r] < 0) {
        chosen = r;
        break;
      }
    }
  }

  if (chosen >= 0) {
    res.valLocPtr[v] = chosen;
    xmmOwner[chosen] = v;
    let cnt: i32 = activeXmmCntPtr[0];
    activeXmm[cnt] = v;
    activeXmmCntPtr[0] = cnt + 1;
    return;
  }

  // 5. Loop-depth weighted spill: evict eligible active interval with lowest spillCost
  // (breaking ties by largest end) only if it is cheaper (or equal cost & larger end) than v.
  let cnt: i32 = activeXmmCntPtr[0];
  let curCost: i32 = spillCost[v];
  let bestIdx: i32 = -1;
  let bestCost: i32 = 0x7fffffff;
  let bestEnd: i32 = -1;
  for (let i: i32 = 0; i < cnt; i++) {
    let cand: i32 = activeXmm[i];
    let candReg: i32 = res.valLocPtr[cand];
    if (cross && !(abi == ABI_WIN64 && candReg >= 6 && candReg <= 13)) continue;
    let cCost: i32 = spillCost[cand];
    let cEnd: i32 = valEnd[cand];
    if (bestIdx < 0 || cCost < bestCost || (cCost == bestCost && cEnd > bestEnd)) {
      bestCost = cCost;
      bestEnd = cEnd;
      bestIdx = i;
    }
  }

  if (bestIdx >= 0 && (bestCost < curCost || (bestCost == curCost && bestEnd > curEnd))) {
    let spillVal: i32 = activeXmm[bestIdx];
    let freedReg: i32 = res.valLocPtr[spillVal];
    assignSpillSlot(res, res.valIsVecPtr, valFlagsPtr, spillVal);
    res.valLocPtr[v] = freedReg;
    xmmOwner[freedReg] = v;
    activeXmm[bestIdx] = v;
  } else {
    assignSpillSlot(res, res.valIsVecPtr, valFlagsPtr, v);
  }
}

@unsafe
function runLinearScan(
  res: RegAllocResult,
  valFlagsPtr: ptr<i32>,
  abi: i32,
  allowRbp: bool,
  valCount: i32,
  isRemat: ptr<i32>,
  order: ptr<i32>,
  activeValCount: i32,
  valStart: ptr<i32>,
  valEnd: ptr<i32>,
  hintReg: ptr<i32>,
  baseSoftHint: ptr<i32>,
  softHint: ptr<i32>,
  crossesCall: ptr<i32>,
  spillCost: ptr<i32>,
  partnerVal: ptr<i32>,
  partnerCnt: ptr<i32>,
  gprOwner: ptr<i32>,
  xmmOwner: ptr<i32>,
  activeGpr: ptr<i32>,
  activeXmm: ptr<i32>,
  activeGprCntPtr: ptr<i32>,
  activeXmmCntPtr: ptr<i32>
): void {
  res.spillSlotCount = 0;
  res.usedCalleeSavedMask = 0;
  res.usedXmmCalleeMask = 0;
  for (let v: i32 = 0; v < valCount; v++) {
    res.valLocPtr[v] = isRemat[v] != 0 ? LOC_REMAT : -1;
    softHint[v] = baseSoftHint[v];
  }
  for (let r: i32 = 0; r < 16; r++) {
    gprOwner[r] = -1;
    xmmOwner[r] = -1;
  }
  activeGprCntPtr[0] = 0;
  activeXmmCntPtr[0] = 0;

  for (let oi: i32 = 0; oi < activeValCount; oi++) {
    let v: i32 = order[oi];
    let curStart: i32 = valStart[v];
    let curEnd: i32 = valEnd[v];

    expirePool(activeGpr, activeGprCntPtr, gprOwner, res.valLocPtr, valEnd, curStart);
    expirePool(activeXmm, activeXmmCntPtr, xmmOwner, res.valLocPtr, valEnd, curStart);

    let cross: bool = crossesCall[v] != 0;
    let hint: i32 = hintReg[v];
    let sHint: i32 = softHint[v];
    if (res.valIsXmmPtr[v] == 0) {
      allocGprInterval(
        res,
        valFlagsPtr,
        v,
        curEnd,
        cross,
        allowRbp,
        hint,
        sHint,
        valEnd,
        spillCost,
        partnerVal,
        partnerCnt,
        gprOwner,
        activeGpr,
        activeGprCntPtr
      );
    } else {
      allocXmmInterval(
        res,
        valFlagsPtr,
        v,
        curEnd,
        cross,
        abi,
        hint,
        sHint,
        valEnd,
        spillCost,
        partnerVal,
        partnerCnt,
        xmmOwner,
        activeXmm,
        activeXmmCntPtr
      );
    }

    // Propagate assigned physical register as a soft hint to unallocated coalescing partners
    let assignedReg: i32 = res.valLocPtr[v];
    if (assignedReg >= 0) {
      let pBase: i32 = v * COALESCE_CAP;
      let pCnt: i32 = partnerCnt[v];
      for (let i: i32 = 0; i < pCnt; i++) {
        let u: i32 = partnerVal[pBase + i];
        if (isRemat[u] == 0 && res.valLocPtr[u] < 0 && softHint[u] < 0) {
          softHint[u] = assignedReg;
        }
      }
    }
  }

  // Step 5: Compute exact used callee-saved register masks across assigned locations
  let gprMask: i32 = 0;
  let xmmMask: i32 = 0;
  for (let v: i32 = 0; v < valCount; v++) {
    let loc: i32 = res.valLocPtr[v];
    if (loc >= 0) {
      if (res.valIsXmmPtr[v] == 0) {
        if (isGprCalleeSaved(loc)) {
          gprMask = gprMask | (1 << loc);
        }
      } else {
        if (abi == ABI_WIN64 && loc >= 6 && loc <= 13) {
          xmmMask = xmmMask | (1 << loc);
        }
      }
    }
  }
  res.usedCalleeSavedMask = gprMask;
  res.usedXmmCalleeMask = xmmMask;
}

@unsafe
export function ssaRegAlloc(fnPtr: usize, abi: i32): usize {
  if (fnPtr == 0) return 0;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);

  let resPtr: usize = alloc(sizeof(RegAllocResult));
  let res: RegAllocResult = changetype<RegAllocResult>(resPtr);
  res.usedCalleeSavedMask = 0;
  res.usedXmmCalleeMask = 0;
  res.spillSlotCount = 0;
  res.hasCalls = 0;

  let valCount: i32 = f.valCount;
  if (valCount > 0) {
    res.valLocPtr = alloc(valCount * 4) as ptr<i32>;
    res.valIsXmmPtr = alloc(valCount * 4) as ptr<i32>;
    res.valIsVecPtr = alloc(valCount * 4) as ptr<i32>;
  } else {
    res.valLocPtr = 0 as ptr<i32>;
    res.valIsXmmPtr = 0 as ptr<i32>;
    res.valIsVecPtr = 0 as ptr<i32>;
  }

  let valAllocCount: i32 = valCount > 0 ? valCount : 1;
  let isRemat: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;

  // Classify every SSA value into GPR vs XMM and scalar vs 2-wide vector,
  // and mark 32-bit OP_CONST_I64 values for on-demand rematerialization (LOC_REMAT).
  for (let v: i32 = 0; v < valCount; v++) {
    res.valLocPtr[v] = -1;
    isRemat[v] = 0;
    let ty: i32 = f.valTypePtr[v];
    let vFlags: i32 = f.valFlagsPtr[v];
    let defInst: i32 = f.valDefInstPtr[v];
    let op: i32 = -1;
    let isDeadDef: bool = false;
    let imm64: i64 = 0 as i64;
    if (defInst >= 0 && defInst < f.instCount) {
      let dInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, defInst));
      op = dInst.op;
      isDeadDef = (dInst.flags & IF_DEAD) != 0;
      imm64 = dInst.imm64;
    }

    let isVec: i32 = 0;
    if ((vFlags & (VF_VEC2 | 32)) != 0 || op == OP_VEC_LOAD || (op >= OP_VEC_ADD && op <= OP_VEC_SPLAT)) {
      isVec = 1;
    }
    res.valIsVecPtr[v] = isVec;

    let isXmm: i32 = 0;
    if (
      ty == TY_F64 ||
      ty == TY_F32 ||
      isVec != 0 ||
      op == OP_CONST_F64 ||
      (op >= OP_FADD && op <= OP_FNEG) ||
      op == OP_ITOF ||
      op == OP_VEC_HADD
    ) {
      isXmm = 1;
    }
    res.valIsXmmPtr[v] = isXmm;

    if (op == OP_CONST_I64 && !isDeadDef && isXmm == 0 && isVec == 0 && fitsImm32(imm64)) {
      isRemat[v] = 1;
      res.valLocPtr[v] = LOC_REMAT;
    }
  }

  if (f.blockCount <= 0) return resPtr;
  if (f.rpoCount <= 0) {
    ssaComputeRpoAndPreds(fnPtr);
    ssaComputeDomTree(fnPtr);
    ssaComputeLoops(fnPtr);
  } else if (f.idomPtr[0] < 0) {
    ssaComputeDomTree(fnPtr);
    ssaComputeLoops(fnPtr);
  } else {
    let hasDepth: bool = false;
    for (let b: i32 = 0; b < f.blockCount; b++) {
      if (changetype<SsaBlock>(ssaBlockPtr(f, b)).loopDepth > 0) {
        hasDepth = true;
        break;
      }
    }
    if (!hasDepth) {
      ssaComputeLoops(fnPtr);
    }
  }
  if (f.rpoCount <= 0) return resPtr;

  let nBlocks: i32 = f.blockCount;
  let blkStartPos: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  let blkEndPos: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  for (let b: i32 = 0; b < nBlocks; b++) {
    blkStartPos[b] = -1;
    blkEndPos[b] = -1;
  }

  let valStart: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let valEnd: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let hintReg: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let baseSoftHint: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let softHint: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let isParamVal: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let crossesCall: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let spillCost: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let partnerCnt: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let partnerVal: ptr<i32> = alloc(valAllocCount * COALESCE_CAP * 4) as ptr<i32>;
  let partnerPrio: ptr<i32> = alloc(valAllocCount * COALESCE_CAP * 4) as ptr<i32>;
  for (let v: i32 = 0; v < valCount; v++) {
    valStart[v] = -1;
    valEnd[v] = -1;
    hintReg[v] = -1;
    baseSoftHint[v] = -1;
    softHint[v] = -1;
    isParamVal[v] = 0;
    crossesCall[v] = 0;
    spillCost[v] = 0;
    partnerCnt[v] = 0;
  }

  let callCap: i32 = f.instCount > 0 ? f.instCount : 1;
  let callPos: ptr<i32> = alloc(callCap * 4) as ptr<i32>;
  let callBlk: ptr<i32> = alloc(callCap * 4) as ptr<i32>;
  let callCount: i32 = 0;

  let useWords: i32 = nBlocks <= 2048 ? ((nBlocks + 63) >> 6) : 0;
  let useMask: ptr<u64> = 0 as ptr<u64>;
  if (useWords > 0) {
    let totalUseWords: i32 = valAllocCount * useWords;
    useMask = alloc(totalUseWords * 8) as ptr<u64>;
    for (let i: i32 = 0; i < totalUseWords; i++) {
      useMask[i] = 0 as u64;
    }
  }

  let curPos: i32 = 0;
  let gprParamIdx: i32 = 0;
  let xmmParamIdx: i32 = 0;

  // Step 1: Linearize RPO blocks, assign instruction positions 0, 2, 4, ... and record [start, end],
  // loop-depth weighted spill costs, and block-argument coalescing partners.
  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    let bStart: i32 = curPos;
    blkStartPos[bId] = bStart;

    let blkDepth: i32 = blk.loopDepth;
    if (blkDepth < 0) blkDepth = 0;
    if (blkDepth > 4) blkDepth = 4;
    let depthWeight: i32 = 1 << (blkDepth * 3);

    // Ensure block parameters become live simultaneously at block entry
    for (let pi: i32 = 0; pi < blk.paramCount; pi++) {
      let pv: i32 = f.blockParamsPtr[blk.paramStart + pi];
      if (pv >= 0 && pv < valCount) {
        recordDef(valStart, valEnd, isRemat, valCount, pv, bStart, bStart + 1);
        isParamVal[pv] = 1;
        addSpillCost(spillCost, isRemat, valCount, pv, depthWeight);
      }
    }

    let iid: i32 = blk.firstInst;
    while (iid >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, iid));
      let nextIid: i32 = inst.nextInst;
      if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        let pos: i32 = curPos;
        if (inst.op == OP_PARAM) {
          let dst: i32 = inst.dstVal;
          recordDef(valStart, valEnd, isRemat, valCount, dst, bStart, bStart + 1);
          if (dst >= 0 && dst < valCount) {
            isParamVal[dst] = 1;
            addSpillCost(spillCost, isRemat, valCount, dst, depthWeight);
            if (res.valIsXmmPtr[dst] == 0) {
              let reg: i32 = abi == ABI_WIN64 ? win64ParamGprAt(inst.aux) : sysvParamGprAt(gprParamIdx);
              if (reg >= 0) hintReg[dst] = reg;
              gprParamIdx += 1;
            } else {
              if (abi == ABI_WIN64) {
                if (inst.aux >= 0 && inst.aux < 4) hintReg[dst] = inst.aux;
              } else {
                if (xmmParamIdx >= 0 && xmmParamIdx < 8) hintReg[dst] = xmmParamIdx;
                xmmParamIdx += 1;
              }
            }
          }
        } else if (inst.op == OP_BLK_PARAM) {
          let dst: i32 = inst.dstVal;
          recordDef(valStart, valEnd, isRemat, valCount, dst, bStart, bStart + 1);
          if (dst >= 0 && dst < valCount) {
            isParamVal[dst] = 1;
            if (spillCost[dst] == 0) addSpillCost(spillCost, isRemat, valCount, dst, depthWeight);
          }
        } else {
          if (inst.op == OP_CALL) {
            if ((inst.flags & IF_NOCLOBBER) == 0) {
              callPos[callCount] = pos;
              callBlk[callCount] = bId;
              callCount += 1;
            }
            let argStart: i32 = inst.arg0;
            let argc: i32 = inst.arg1;
            for (let ai: i32 = 0; ai < argc; ai++) {
              let av: i32 = f.callArgsPtr[argStart + ai];
              recordUse(valStart, valEnd, isRemat, valCount, av, pos, bId, useMask, useWords, nBlocks);
              addSpillCost(spillCost, isRemat, valCount, av, depthWeight);
            }
          } else {
            recordUse(valStart, valEnd, isRemat, valCount, inst.arg0, pos, bId, useMask, useWords, nBlocks);
            recordUse(valStart, valEnd, isRemat, valCount, inst.arg1, pos, bId, useMask, useWords, nBlocks);
            recordUse(valStart, valEnd, isRemat, valCount, inst.arg2, pos, bId, useMask, useWords, nBlocks);
            addSpillCost(spillCost, isRemat, valCount, inst.arg0, depthWeight);
            addSpillCost(spillCost, isRemat, valCount, inst.arg1, depthWeight);
            addSpillCost(spillCost, isRemat, valCount, inst.arg2, depthWeight);
          }
          if (inst.dstVal >= 0 && inst.dstVal < valCount) {
            recordDef(valStart, valEnd, isRemat, valCount, inst.dstVal, pos, pos);
            addSpillCost(spillCost, isRemat, valCount, inst.dstVal, depthWeight);
            if (inst.op == OP_CALL && hintReg[inst.dstVal] < 0) {
              hintReg[inst.dstVal] = 0;
            }
          }
        }
        curPos += 2;
      }
      iid = nextIid;
    }

    let termPos: i32 = curPos;
    blkEndPos[bId] = termPos;
    if (blk.termOp == TERM_BR) {
      recordUse(valStart, valEnd, isRemat, valCount, blk.condVal, termPos, bId, useMask, useWords, nBlocks);
      addSpillCost(spillCost, isRemat, valCount, blk.condVal, depthWeight);
      for (let i: i32 = 0; i < blk.jmpArg0Count; i++) {
        let jv: i32 = f.jmpArgsPtr[blk.jmpArg0Start + i];
        recordUse(valStart, valEnd, isRemat, valCount, jv, termPos, bId, useMask, useWords, nBlocks);
        addSpillCost(spillCost, isRemat, valCount, jv, depthWeight);
      }
      for (let i: i32 = 0; i < blk.jmpArg1Count; i++) {
        let jv: i32 = f.jmpArgsPtr[blk.jmpArg1Start + i];
        recordUse(valStart, valEnd, isRemat, valCount, jv, termPos, bId, useMask, useWords, nBlocks);
        addSpillCost(spillCost, isRemat, valCount, jv, depthWeight);
      }
      linkBlockEdgeArgs(
        fnPtr,
        f,
        res,
        isRemat,
        bId,
        blk.succ0,
        blk.jmpArg0Start,
        blk.jmpArg0Count,
        blkDepth,
        valCount,
        partnerVal,
        partnerPrio,
        partnerCnt
      );
      linkBlockEdgeArgs(
        fnPtr,
        f,
        res,
        isRemat,
        bId,
        blk.succ1,
        blk.jmpArg1Start,
        blk.jmpArg1Count,
        blkDepth,
        valCount,
        partnerVal,
        partnerPrio,
        partnerCnt
      );
    } else if (blk.termOp == TERM_JMP) {
      for (let i: i32 = 0; i < blk.jmpArg0Count; i++) {
        let jv: i32 = f.jmpArgsPtr[blk.jmpArg0Start + i];
        recordUse(valStart, valEnd, isRemat, valCount, jv, termPos, bId, useMask, useWords, nBlocks);
        addSpillCost(spillCost, isRemat, valCount, jv, depthWeight);
      }
      linkBlockEdgeArgs(
        fnPtr,
        f,
        res,
        isRemat,
        bId,
        blk.succ0,
        blk.jmpArg0Start,
        blk.jmpArg0Count,
        blkDepth,
        valCount,
        partnerVal,
        partnerPrio,
        partnerCnt
      );
    } else if (blk.termOp == TERM_RET) {
      if (blk.retVal >= 0 && blk.retVal < valCount) {
        recordUse(valStart, valEnd, isRemat, valCount, blk.retVal, termPos, bId, useMask, useWords, nBlocks);
        addSpillCost(spillCost, isRemat, valCount, blk.retVal, depthWeight);
        if (isRemat[blk.retVal] == 0 && hintReg[blk.retVal] < 0) hintReg[blk.retVal] = 0;
      }
    }
    curPos += 2;
  }

  res.hasCalls = callCount > 0 ? 1 : 0;
  if (valCount <= 0) return resPtr;

  // Step 2: Extend live intervals across loop bodies (for every backedge u -> h)
  let work: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  let inLoop: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  let backedgeStamp: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  for (let v: i32 = 0; v < valCount; v++) backedgeStamp[v] = 0;
  for (let hi: i32 = 0; hi < f.rpoCount; hi++) {
    let h: i32 = f.rpoPtr[hi];
    let hBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, h));
    let hasBackedge: bool = false;
    for (let i: i32 = 0; i < nBlocks; i++) inLoop[i] = 0;
    let wp: i32 = 0;
    let stamp: i32 = hi + 1;

    for (let pi: i32 = 0; pi < hBlk.predCount; pi++) {
      let u: i32 = f.predsPtr[hBlk.predStart + pi];
      if (ssaDominates(fnPtr, h, u)) {
        hasBackedge = true;
        if (inLoop[u] == 0) {
          inLoop[u] = 1;
          work[wp] = u;
          wp += 1;
        }
        let uBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, u));
        if (uBlk.termOp == TERM_JMP) {
          if (uBlk.succ0 == h) {
            for (let ai: i32 = 0; ai < uBlk.jmpArg0Count; ai++) {
              let jv: i32 = f.jmpArgsPtr[uBlk.jmpArg0Start + ai];
              if (jv >= 0 && jv < valCount) backedgeStamp[jv] = stamp;
            }
          }
        } else if (uBlk.termOp == TERM_BR) {
          if (uBlk.succ0 == h) {
            for (let ai: i32 = 0; ai < uBlk.jmpArg0Count; ai++) {
              let jv: i32 = f.jmpArgsPtr[uBlk.jmpArg0Start + ai];
              if (jv >= 0 && jv < valCount) backedgeStamp[jv] = stamp;
            }
          }
          if (uBlk.succ1 == h) {
            for (let ai: i32 = 0; ai < uBlk.jmpArg1Count; ai++) {
              let jv: i32 = f.jmpArgsPtr[uBlk.jmpArg1Start + ai];
              if (jv >= 0 && jv < valCount) backedgeStamp[jv] = stamp;
            }
          }
        }
      }
    }
    if (!hasBackedge) continue;

    inLoop[h] = 1;
    while (wp > 0) {
      wp -= 1;
      let cur: i32 = work[wp];
      if (cur == h) continue;
      let cBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, cur));
      for (let pi: i32 = 0; pi < cBlk.predCount; pi++) {
        let p: i32 = f.predsPtr[cBlk.predStart + pi];
        if (inLoop[p] == 0 && f.rpoPosPtr[p] >= 0) {
          inLoop[p] = 1;
          work[wp] = p;
          wp += 1;
        }
      }
    }

    let loopStartPos: i32 = blkStartPos[h];
    let loopEndPos: i32 = blkEndPos[h];
    for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
      let b: i32 = f.rpoPtr[ri];
      if (inLoop[b] != 0 && blkEndPos[b] > loopEndPos) {
        loopEndPos = blkEndPos[b];
      }
    }

    if (loopStartPos >= 0 && loopEndPos >= loopStartPos) {
      for (let v: i32 = 0; v < valCount; v++) {
        let s: i32 = valStart[v];
        let e: i32 = valEnd[v];
        if (s >= 0 && e >= loopStartPos && loopEndPos > e) {
          if (s < loopStartPos || (s == loopStartPos && backedgeStamp[v] == stamp)) {
            valEnd[v] = loopEndPos;
          }
        }
      }
    }
  }

  // Two-address ALU coalescing: once intervals (including loop extensions) are finalized,
  // coalesce dst with arg0 (or arg1 for commutative ops), and dst with arg2 for FMA ops.
  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    let blkDepth: i32 = blk.loopDepth;
    if (blkDepth < 0) blkDepth = 0;
    if (blkDepth > 4) blkDepth = 4;
    let prio: i32 = 1 << (blkDepth * 3);
    let iid: i32 = blk.firstInst;
    while (iid >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, iid));
      let nextIid: i32 = inst.nextInst;
      if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        let dst: i32 = inst.dstVal;
        if (dst >= 0 && dst < valCount && isRemat[dst] == 0) {
          if (isTwoAddrAluOp(inst.op)) {
            tryAddTwoAddrCoalesce(
              f,
              res,
              isRemat,
              valStart,
              valEnd,
              partnerVal,
              partnerPrio,
              partnerCnt,
              valCount,
              dst,
              inst.arg0,
              prio
            );
            if (isCommutativeAluOp(inst.op)) {
              tryAddTwoAddrCoalesce(
                f,
                res,
                isRemat,
                valStart,
                valEnd,
                partnerVal,
                partnerPrio,
                partnerCnt,
                valCount,
                dst,
                inst.arg1,
                prio
              );
            }
          } else if (inst.op == OP_FMA || inst.op == OP_VEC_FMA) {
            // On x86_64, vfmadd231sd/vfmadd231pd overwrites dst which acts as accumulator arg2.
            tryAddTwoAddrCoalesce(
              f,
              res,
              isRemat,
              valStart,
              valEnd,
              partnerVal,
              partnerPrio,
              partnerCnt,
              valCount,
              dst,
              inst.arg2,
              prio * 2
            );
          }
        }
      }
      iid = nextIid;
    }
  }

  // Step 3: Mark values whose [start, end] strictly spans any OP_CALL position
  if (callCount > 0) {
    if (useWords > 0) {
      let reachWords: i32 = nBlocks * useWords;
      let reach: ptr<u64> = alloc(reachWords * 8) as ptr<u64>;
      for (let i: i32 = 0; i < reachWords; i++) {
        reach[i] = 0 as u64;
      }
      for (let b: i32 = 0; b < nBlocks; b++) {
        let rIdx: i32 = b * useWords + (b >> 6);
        reach[rIdx] = reach[rIdx] | ((1 as u64) << ((b & 63) as u64));
      }
      for (let pass: i32 = 0; pass < nBlocks + 2; pass++) {
        let changed: bool = false;
        for (let ri: i32 = f.rpoCount - 1; ri >= 0; ri--) {
          let b: i32 = f.rpoPtr[ri];
          let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, b));
          let bBase: i32 = b * useWords;
          if ((blk.termOp == TERM_JMP || blk.termOp == TERM_BR) && blk.succ0 >= 0 && blk.succ0 < nBlocks) {
            let s0Base: i32 = blk.succ0 * useWords;
            for (let w: i32 = 0; w < useWords; w++) {
              let prev: u64 = reach[bBase + w];
              let next: u64 = prev | reach[s0Base + w];
              if (next != prev) {
                reach[bBase + w] = next;
                changed = true;
              }
            }
          }
          if (blk.termOp == TERM_BR && blk.succ1 >= 0 && blk.succ1 < nBlocks) {
            let s1Base: i32 = blk.succ1 * useWords;
            for (let w: i32 = 0; w < useWords; w++) {
              let prev: u64 = reach[bBase + w];
              let next: u64 = prev | reach[s1Base + w];
              if (next != prev) {
                reach[bBase + w] = next;
                changed = true;
              }
            }
          }
        }
        if (!changed) break;
      }
      for (let v: i32 = 0; v < valCount; v++) {
        let s: i32 = valStart[v];
        let e: i32 = valEnd[v];
        if (s < 0 || e <= s) continue;
        let lo: i32 = 0;
        let hi: i32 = callCount;
        while (lo < hi) {
          let mid: i32 = (lo + hi) >> 1;
          if (callPos[mid] <= s) lo = mid + 1;
          else hi = mid;
        }
        let uBase: i32 = v * useWords;
        for (let ci: i32 = lo; ci < callCount && callPos[ci] < e; ci++) {
          let cBlk: i32 = callBlk[ci];
          if (cBlk < 0 || cBlk >= nBlocks) continue;
          let rBase: i32 = cBlk * useWords;
          let hits: bool = false;
          for (let w: i32 = 0; w < useWords; w++) {
            if ((reach[rBase + w] & useMask[uBase + w]) != (0 as u64)) {
              hits = true;
              break;
            }
          }
          if (hits) {
            crossesCall[v] = 1;
            break;
          }
        }
      }
    } else {
      for (let v: i32 = 0; v < valCount; v++) {
        let s: i32 = valStart[v];
        let e: i32 = valEnd[v];
        if (s < 0 || e <= s) continue;
        let lo: i32 = 0;
        let hi: i32 = callCount;
        while (lo < hi) {
          let mid: i32 = (lo + hi) >> 1;
          if (callPos[mid] <= s) lo = mid + 1;
          else hi = mid;
        }
        if (lo < callCount && callPos[lo] < e) {
          crossesCall[v] = 1;
        }
      }
    }
  }

  // Propagate pre-coloring hints (OP_PARAM / OP_CALL / TERM_RET) to coalescing partners
  for (let u: i32 = 0; u < valCount; u++) {
    if (isRemat[u] != 0 || hintReg[u] >= 0) continue;
    let pBase: i32 = u * COALESCE_CAP;
    let pCnt: i32 = partnerCnt[u];
    for (let i: i32 = 0; i < pCnt; i++) {
      let p: i32 = partnerVal[pBase + i];
      if (hintReg[p] >= 0) {
        baseSoftHint[u] = hintReg[p];
        break;
      }
    }
  }

  // Step 4: Sort live intervals by start position and run Dual-Class Linear Scan
  let order: ptr<i32> = alloc(valCount * 4) as ptr<i32>;
  let activeValCount: i32 = 0;
  for (let v: i32 = 0; v < valCount; v++) {
    if (valStart[v] >= 0 && isRemat[v] == 0) {
      order[activeValCount] = v;
      activeValCount += 1;
    }
  }
  sortIntervals(order, activeValCount, valStart, isParamVal);

  let gprOwner: ptr<i32> = alloc(16 * 4) as ptr<i32>;
  let xmmOwner: ptr<i32> = alloc(16 * 4) as ptr<i32>;
  let activeGpr: ptr<i32> = alloc(16 * 4) as ptr<i32>;
  let activeXmm: ptr<i32> = alloc(16 * 4) as ptr<i32>;
  let activeGprCntPtr: ptr<i32> = alloc(4) as ptr<i32>;
  let activeXmmCntPtr: ptr<i32> = alloc(4) as ptr<i32>;

  if (res.hasCalls == 0) {
    runLinearScan(
      res,
      f.valFlagsPtr,
      abi,
      true,
      valCount,
      isRemat,
      order,
      activeValCount,
      valStart,
      valEnd,
      hintReg,
      baseSoftHint,
      softHint,
      crossesCall,
      spillCost,
      partnerVal,
      partnerCnt,
      gprOwner,
      xmmOwner,
      activeGpr,
      activeXmm,
      activeGprCntPtr,
      activeXmmCntPtr
    );
    if (res.spillSlotCount > 0) {
      runLinearScan(
        res,
        f.valFlagsPtr,
        abi,
        false,
        valCount,
        isRemat,
        order,
        activeValCount,
        valStart,
        valEnd,
        hintReg,
        baseSoftHint,
        softHint,
        crossesCall,
        spillCost,
        partnerVal,
        partnerCnt,
        gprOwner,
        xmmOwner,
        activeGpr,
        activeXmm,
        activeGprCntPtr,
        activeXmmCntPtr
      );
    }
  } else {
    runLinearScan(
      res,
      f.valFlagsPtr,
      abi,
      false,
      valCount,
      isRemat,
      order,
      activeValCount,
      valStart,
      valEnd,
      hintReg,
      baseSoftHint,
      softHint,
      crossesCall,
      spillCost,
      partnerVal,
      partnerCnt,
      gprOwner,
      xmmOwner,
      activeGpr,
      activeXmm,
      activeGprCntPtr,
      activeXmmCntPtr
    );
  }

  return resPtr;
}
