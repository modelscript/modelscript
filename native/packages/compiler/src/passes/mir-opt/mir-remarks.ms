// SPDX-License-Identifier: AGPL-3.0-or-later
// Opt-in MIR optimization remark ring buffer for `msc inspect` (fusion, vectorization,
// inlining, and dependence blockers).
// Stage-0 safe: zero generics, no `Class*` pointer arrays, explicit break/return in switch.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { MirFunc, MirModule } from "../../ir/mir";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  LINK_IMPORT,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BARRIER,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_FENCE,
  MIR_OP_FMA,
  MIR_OP_LOAD,
  MIR_OP_STORE,
  MIR_OP_VEC_OP,
  REG_PAR_FOR,
  VEC_LOAD_256,
  VEC_STORE_256,
  mirVecTyIs256,
} from "../../ir/mir-types";

export const REMARK_FUSION: i32 = 1;
export const REMARK_VECTORIZE: i32 = 2;
export const REMARK_INLINE: i32 = 3;
export const REMARK_BLOCKER: i32 = 4;

const MAX_REMARKS: i32 = 512;

let gRemarksEnabled: bool = false;
let gRemarkCount: i32 = 0;
let gRemarkKinds: i32* = 0 as i32*;
let gRemarkValues: i32* = 0 as i32*;
let gRemarkFnPtrs: usize* = 0 as usize*;
let gRemarkFnLens: i32* = 0 as i32*;
let gRemarkMsgPtrs: usize* = 0 as usize*;
let gRemarkMsgLens: i32* = 0 as i32*;

export function setMirRemarksEnabled(enabled: bool): void {
  gRemarksEnabled = enabled;
  if (enabled && (gRemarkKinds as usize) == 0) {
    unsafe {
      gRemarkKinds = alloc((MAX_REMARKS * 4) as usize) as i32*;
      gRemarkValues = alloc((MAX_REMARKS * 4) as usize) as i32*;
      gRemarkFnPtrs = alloc((MAX_REMARKS * 8) as usize) as usize*;
      gRemarkFnLens = alloc((MAX_REMARKS * 4) as usize) as i32*;
      gRemarkMsgPtrs = alloc((MAX_REMARKS * 8) as usize) as usize*;
      gRemarkMsgLens = alloc((MAX_REMARKS * 4) as usize) as i32*;
    }
  }
}

export function clearMirRemarks(): void {
  gRemarkCount = 0;
}

export function getMirRemarkCount(): i32 {
  return gRemarkCount;
}

export function recordMirRemark(
  kind: i32,
  fnPtr: usize,
  fnLen: i32,
  msgPtr: usize,
  msgLen: i32,
  value: i32
): void {
  if (!gRemarksEnabled || (gRemarkKinds as usize) == 0) return;
  if (gRemarkCount >= MAX_REMARKS) return;
  let idx = gRemarkCount;
  unsafe {
    gRemarkKinds[idx] = kind;
    gRemarkValues[idx] = value;
    gRemarkFnPtrs[idx] = fnPtr;
    gRemarkFnLens[idx] = fnLen;
    gRemarkMsgPtrs[idx] = msgPtr;
    gRemarkMsgLens[idx] = msgLen;
  }
  gRemarkCount = idx + 1;
}

export function getMirRemarkKind(idx: i32): i32 {
  if (idx < 0 || idx >= gRemarkCount || (gRemarkKinds as usize) == 0) return 0;
  unsafe { return gRemarkKinds[idx]; }
}

export function getMirRemarkValue(idx: i32): i32 {
  if (idx < 0 || idx >= gRemarkCount || (gRemarkValues as usize) == 0) return 0;
  unsafe { return gRemarkValues[idx]; }
}

export function getMirRemarkFnPtr(idx: i32): usize {
  if (idx < 0 || idx >= gRemarkCount || (gRemarkFnPtrs as usize) == 0) return 0;
  unsafe { return gRemarkFnPtrs[idx]; }
}

export function getMirRemarkFnLen(idx: i32): i32 {
  if (idx < 0 || idx >= gRemarkCount || (gRemarkFnLens as usize) == 0) return 0;
  unsafe { return gRemarkFnLens[idx]; }
}

export function getMirRemarkMsgPtr(idx: i32): usize {
  if (idx < 0 || idx >= gRemarkCount || (gRemarkMsgPtrs as usize) == 0) return 0;
  unsafe { return gRemarkMsgPtrs[idx]; }
}

export function getMirRemarkMsgLen(idx: i32): i32 {
  if (idx < 0 || idx >= gRemarkCount || (gRemarkMsgLens as usize) == 0) return 0;
  unsafe { return gRemarkMsgLens[idx]; }
}

export function remarkKindName(kind: i32): u8* {
  switch (kind) {
    case REMARK_FUSION: {
      return "fusion" as u8*;
    }
    case REMARK_VECTORIZE: {
      return "vectorize" as u8*;
    }
    case REMARK_INLINE: {
      return "inline" as u8*;
    }
    case REMARK_BLOCKER: {
      return "blocker" as u8*;
    }
    default: {
      return "other" as u8*;
    }
  }
}

function cstrLen(s: u8*): i32 {
  if ((s as usize) == 0) return 0;
  let n: i32 = 0;
  unsafe {
    while (s[n] != (0 as u8)) {
      n += 1;
    }
  }
  return n;
}

function recordLitRemark(kind: i32, fn: MirFunc, msg: u8*, value: i32): void {
  recordMirRemark(kind, fn.namePtr, fn.nameLen, msg as usize, cstrLen(msg), value);
}

function stripModPrefixView(ptr: usize, len: i32): String {
  if (len >= 4 && ptr != 0) {
    unsafe {
      let raw = ptr as u8*;
      if (raw[0] == ('_' as u8) && raw[1] == ('m' as u8)) {
        let i: i32 = 2;
        let sawDigit = false;
        while (i < len && raw[i] >= ('0' as u8) && raw[i] <= ('9' as u8)) {
          sawDigit = true;
          i += 1;
        }
        if (sawDigit && i < len - 1 && raw[i] == ('_' as u8)) {
          return String.new(ptr + ((i + 1) as usize), (len - i - 1) as isize);
        }
      }
    }
  }
  return String.new(ptr, len as isize);
}

export function remarkFnMatchesFilter(fnPtr: usize, fnLen: i32, fnFilter: String): bool {
  if (fnFilter.len == 0) return true;
  if (fnPtr == 0 || fnLen <= 0) return false;
  if (fnLen == (fnFilter.len as i32) && bytesSliceEqual(fnPtr, fnLen, fnFilter.data as usize, fnFilter.len as i32)) {
    return true;
  }
  let stripped = stripModPrefixView(fnPtr, fnLen);
  if (stripped.len == fnFilter.len && bytesSliceEqual(stripped.data as usize, stripped.len as i32, fnFilter.data as usize, fnFilter.len as i32)) {
    return true;
  }
  return false;
}

function writeRemarkHexNibble(b: ByteBuffer, n: i32): void {
  let d = n & 15;
  if (d < 10) {
    b.writeByte(48 + d);
  } else {
    b.writeByte(87 + d);
  }
}

function writeRemarkJsonEscaped(b: ByteBuffer, ptr: usize, len: i32): void {
  b.writeByte('"' as i32);
  if (ptr != 0 && len > 0) {
    unsafe {
      let raw = ptr as u8*;
      let i: i32 = 0;
      while (i < len) {
        let c = raw[i] as i32;
        if (c == ('"' as i32)) {
          b.writeString("\\\"" as u8*);
        } else if (c == ('\\' as i32)) {
          b.writeString("\\\\" as u8*);
        } else if (c == 10) {
          b.writeString("\\n" as u8*);
        } else if (c == 13) {
          b.writeString("\\r" as u8*);
        } else if (c == 9) {
          b.writeString("\\t" as u8*);
        } else if (c < 32) {
          b.writeString("\\u00" as u8*);
          writeRemarkHexNibble(b, (c >> 4) & 15);
          writeRemarkHexNibble(b, c & 15);
        } else {
          b.writeByte(c);
        }
        i += 1;
      }
    }
  }
  b.writeByte('"' as i32);
}

// Statically analyzes MIR loops, SIMD vector ops, FMA/par.for fusion sites,
// small inline candidates, and vectorization/fusion blockers.
export function collectStaticLoopRemarks(mirMod: MirModule, fnFilter: String): i32 {
  setMirRemarksEnabled(true);
  let before = gRemarkCount;
  for (let fi = 0; fi < mirMod.fnCount; fi += 1) {
    let fn = mirMod.getFunc(fi);
    if (fn.linkage == LINK_IMPORT || fn.blkCount <= 0) continue;
    if (!remarkFnMatchesFilter(fn.namePtr, fn.nameLen, fnFilter)) continue;

    mirAnalyzeFunc(fn);

    let parForCount: i32 = 0;
    for (let ri = 0; ri < fn.regCount; ri += 1) {
      unsafe {
        if (fn.regKind[ri] == REG_PAR_FOR) {
          parForCount += 1;
        }
      }
    }

    let instTotal: i32 = 0;
    let loopBlocks: i32 = 0;
    let vec128Count: i32 = 0;
    let vec256Count: i32 = 0;
    let fmaCount: i32 = 0;
    let callCount: i32 = 0;
    let indirectCallCount: i32 = 0;
    let callInLoop: i32 = 0;
    let indirectCallInLoop: i32 = 0;
    let atomicOrBarrierInLoop: i32 = 0;
    let loopMemLoads: i32 = 0;
    let loopMemStores: i32 = 0;

    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let depth: i32 = 0;
      unsafe {
        if ((fn.blkLoopDepth as usize) != 0) {
          depth = fn.blkLoopDepth[bi];
        }
      }
      let inLoop = depth > 0;
      if (inLoop) loopBlocks += 1;

      let ii: i32 = 0;
      unsafe { ii = fn.blkFirstInst[bi]; }
      while (ii >= 0) {
        instTotal += 1;
        let op: i32 = 0;
        let extra: i32 = 0;
        let ty: i32 = 0;
        unsafe {
          op = fn.instOp[ii] as i32;
          extra = fn.instExtra[ii];
          ty = fn.instTy[ii];
          ii = fn.instNext[ii];
        }
        if (op == MIR_OP_VEC_OP) {
          if (extra == VEC_LOAD_256 || extra == VEC_STORE_256 || mirVecTyIs256(ty)) {
            vec256Count += 1;
          } else {
            vec128Count += 1;
          }
        } else if (op == MIR_OP_FMA) {
          fmaCount += 1;
        } else if (op == MIR_OP_CALL) {
          callCount += 1;
          if (inLoop) callInLoop += 1;
        } else if (op == MIR_OP_CALL_INDIRECT) {
          indirectCallCount += 1;
          if (inLoop) indirectCallInLoop += 1;
        } else if (
          op == MIR_OP_ATOMIC_LOAD ||
          op == MIR_OP_ATOMIC_STORE ||
          op == MIR_OP_ATOMIC_RMW ||
          op == MIR_OP_ATOMIC_CAS ||
          op == MIR_OP_FENCE ||
          op == MIR_OP_BARRIER
        ) {
          if (inLoop) atomicOrBarrierInLoop += 1;
        } else if (op == MIR_OP_LOAD) {
          if (inLoop) loopMemLoads += 1;
        } else if (op == MIR_OP_STORE) {
          if (inLoop) loopMemStores += 1;
        }
      }
    }

    if (vec256Count > 0) {
      recordLitRemark(REMARK_VECTORIZE, fn, "SIMD 256-bit vector ops emitted" as u8*, vec256Count);
    }
    if (vec128Count > 0) {
      recordLitRemark(REMARK_VECTORIZE, fn, "SIMD 128-bit vector ops emitted" as u8*, vec128Count);
    }
    if (fmaCount > 0) {
      recordLitRemark(REMARK_FUSION, fn, "fused multiply-add (FMA) ops present" as u8*, fmaCount);
    }
    if (parForCount > 0) {
      recordLitRemark(REMARK_FUSION, fn, "structured par.for region(s)" as u8*, parForCount);
    }
    if (loopBlocks > 0 && vec128Count == 0 && vec256Count == 0) {
      if (indirectCallInLoop > 0) {
        recordLitRemark(REMARK_BLOCKER, fn, "loop contains indirect call (blocks vectorization/fusion)" as u8*, indirectCallInLoop);
      } else if (callInLoop > 0) {
        recordLitRemark(REMARK_BLOCKER, fn, "loop contains call (may block vectorization/fusion)" as u8*, callInLoop);
      } else if (atomicOrBarrierInLoop > 0) {
        recordLitRemark(REMARK_BLOCKER, fn, "loop contains atomic/barrier op (blocks vectorization)" as u8*, atomicOrBarrierInLoop);
      } else if (loopMemLoads > 0 && loopMemStores > 0) {
        recordLitRemark(REMARK_BLOCKER, fn, "loop has memory load/store (check aliasing for SIMD)" as u8*, loopMemStores);
      } else {
        recordLitRemark(REMARK_BLOCKER, fn, "scalar loop (no SIMD ops emitted)" as u8*, loopBlocks);
      }
    }
    if (fn.blkCount <= 2 && instTotal > 0 && instTotal <= 24 && loopBlocks == 0 && callCount == 0 && indirectCallCount == 0) {
      recordLitRemark(REMARK_INLINE, fn, "small leaf function (inline candidate)" as u8*, instTotal);
    }
  }
  return gRemarkCount - before;
}

export function formatMirRemarksText(b: ByteBuffer, fnFilter: String): void {
  let shown: i32 = 0;
  for (let i = 0; i < gRemarkCount; i += 1) {
    let fPtr = getMirRemarkFnPtr(i);
    let fLen = getMirRemarkFnLen(i);
    if (!remarkFnMatchesFilter(fPtr, fLen, fnFilter)) continue;
    let kind = getMirRemarkKind(i);
    let val = getMirRemarkValue(i);
    let mPtr = getMirRemarkMsgPtr(i);
    let mLen = getMirRemarkMsgLen(i);
    b.writeString("  [" as u8*);
    b.writeString(remarkKindName(kind));
    b.writeString("] " as u8*);
    if (fPtr != 0 && fLen > 0) {
      unsafe { b.writeBytes(fPtr as u8*, fLen as isize); }
    } else {
      b.writeString("<module>" as u8*);
    }
    b.writeString(": " as u8*);
    if (mPtr != 0 && mLen > 0) {
      unsafe { b.writeBytes(mPtr as u8*, mLen as isize); }
    }
    if (val > 0) {
      b.writeString(" (count=" as u8*);
      b.writeDecimalI32(val);
      b.writeByte(')' as i32);
    }
    b.writeByte(10);
    shown += 1;
  }
  if (shown == 0) {
    b.writeString("  (none)\n" as u8*);
  }
}

export function formatMirRemarksJson(b: ByteBuffer, fnFilter: String): void {
  b.writeByte('[' as i32);
  let first = true;
  for (let i = 0; i < gRemarkCount; i += 1) {
    let fPtr = getMirRemarkFnPtr(i);
    let fLen = getMirRemarkFnLen(i);
    if (!remarkFnMatchesFilter(fPtr, fLen, fnFilter)) continue;
    if (!first) b.writeByte(',' as i32);
    first = false;
    b.writeString("{\"kind\":\"" as u8*);
    b.writeString(remarkKindName(getMirRemarkKind(i)));
    b.writeString("\",\"fn\":" as u8*);
    writeRemarkJsonEscaped(b, fPtr, fLen);
    b.writeString(",\"message\":" as u8*);
    writeRemarkJsonEscaped(b, getMirRemarkMsgPtr(i), getMirRemarkMsgLen(i));
    b.writeString(",\"value\":" as u8*);
    b.writeDecimalI32(getMirRemarkValue(i));
    b.writeByte('}' as i32);
  }
  b.writeByte(']' as i32);
}
