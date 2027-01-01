// SPDX-License-Identifier: AGPL-3.0-or-later
// M4b: MIR GC Lowering Pass (native GC mode only: MEMORY_MODE_GC && !wasmGcNative).
// Stage-0 compatible (zero generics, zero closures, explicit imports, strict unsafe).
//
// Responsibilities when isNativeGcMode() is true:
//   1. Build GcTypeTable descriptors (sizeBytes, ptrBitmap, isRefArray) for every
//      MIR_TY_GCREF / managed struct / ref-array type referenced by a MirModule.
//   2. Reject illegal raw MIR_TY_PTR <-> MIR_TY_GCREF casts via diagErrorAtFileId / diagError.
//   3. Insert write-barrier calls (__ms_gc_write_barrier(baseObj, val)) after
//      MIR_OP_GC_SET / MIR_OP_STORE instructions storing a non-null MIR_TY_GCREF value.
//   4. Insert safepoint poll calls (__ms_gc_safepoint()) at function prologues
//      (non-runtime, non-extern functions) and loop backedges (targetBlk <= curBlk).
//   5. Wrap external / imported C calls (LINK_IMPORT / LINK_EXTERN_C, excluding GC helpers)
//      with __ms_gc_enter_native() before and __ms_gc_leave_native() after.
//   6. Returns count of lowered sites (>= 0), or -errCount (< 0) if invalid raw casts occurred.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { diagError, diagErrorAtFileId } from "../../diag";
import { MirFunc, MirModule } from "../../ir/mir";
import {
  CAST_PTRTOINT,
  CC_C,
  EFF_NONE,
  LINK_EXTERN_C,
  LINK_IMPORT,
  MIR_OP_CALL,
  MIR_OP_CAST,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_GC_NEW,
  MIR_OP_GC_SET,
  MIR_OP_STORE,
  MIR_TY_GCREF,
  MIR_TY_NDVIEW,
  MIR_TY_PTR,
  MIR_TY_SLICE,
  MIR_TY_VEC,
  TERM_BR,
  TERM_JMP,
  TERM_SWITCH,
  TY_MIR_U64,
  TY_MIR_VOID,
} from "../../ir/mir-types";
import {
  MEMORY_MODE_GC,
  RUNG56_GC,
  getForceRung6Test,
  getMemoryMode,
  getNativeGcTarget,
  getSelectedRung56Backend,
  getWasmGcNative,
} from "../alloc-config";

export function isNativeGcMode(): bool {
  if (getWasmGcNative() || !getNativeGcTarget()) return false;
  return (
    getMemoryMode() == MEMORY_MODE_GC ||
    getSelectedRung56Backend() == RUNG56_GC ||
    getForceRung6Test()
  );
}

let gGcLowerErrCount: i32 = 0;

export function getGcLowerErrorCount(): i32 {
  return gGcLowerErrCount;
}

// ─── GcTypeTable: SoA descriptors for GC-managed types ───────────────────────
export class GcTypeTable {
  count: i32;
  cap: i32;
  structId: i32*;
  sizeBytes: i32*;
  ptrBitmap: u64*;
  isRefArray: u8*;

  constructor() {
    this.count = 0;
    this.cap = 16;
    unsafe {
      this.structId = alloc(16 * 4) as i32*;
      this.sizeBytes = alloc(16 * 4) as i32*;
      this.ptrBitmap = alloc(16 * 8) as u64*;
      this.isRefArray = alloc(16) as u8*;
    }
  }

  ensureCap(need: i32): void {
    if (need <= this.cap) return;
    let nc = this.cap * 2;
    while (nc < need) nc = nc * 2;
    unsafe {
      let nSid = alloc((nc as usize) * 4) as i32*;
      let nSz = alloc((nc as usize) * 4) as i32*;
      let nBm = alloc((nc as usize) * 8) as u64*;
      let nRa = alloc(nc as usize) as u8*;
      if (this.count > 0) {
        copyBytes(nSid as usize, this.structId as usize, (this.count as usize) * 4);
        copyBytes(nSz as usize, this.sizeBytes as usize, (this.count as usize) * 4);
        copyBytes(nBm as usize, this.ptrBitmap as usize, (this.count as usize) * 8);
        copyBytes(nRa as usize, this.isRefArray as usize, this.count as usize);
      }
      this.structId = nSid;
      this.sizeBytes = nSz;
      this.ptrBitmap = nBm;
      this.isRefArray = nRa;
    }
    this.cap = nc;
  }

  addDesc(structId: i32, sizeBytes: i32, ptrBitmap: u64, isRefArr: i32): i32 {
    let idx = this.count;
    this.ensureCap(idx + 1);
    let alignedSize = (sizeBytes + 7) & ~7;
    if (alignedSize <= 0) alignedSize = 8;
    unsafe {
      this.structId[idx] = structId;
      this.sizeBytes[idx] = alignedSize;
      this.ptrBitmap[idx] = ptrBitmap;
      this.isRefArray[idx] = (1 if isRefArr != 0 else 0) as u8;
    }
    this.count = idx + 1;
    return idx;
  }

  findDescIdx(structId: i32): i32 {
    unsafe {
      for (let i = 0; i < this.count; i += 1) {
        if (this.structId[i] == structId) return i;
      }
    }
    return 0;
  }
}

function gcTypeIsRef(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { return mod.tyKind[ty] == MIR_TY_GCREF; }
}

function gcTypeIsPtr(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { return mod.tyKind[ty] == MIR_TY_PTR; }
}

export function buildGcTypeTable(mod: MirModule): GcTypeTable {
  let tbl = new GcTypeTable();
  let sc = mod.structCount;
  let seenStruct: u8* = 0 as u8*;
  if (sc > 0) {
    unsafe {
      seenStruct = alloc(sc as usize) as u8*;
      for (let i = 0; i < sc; i += 1) {
        seenStruct[i] = 1u8 if mod.structIsManaged[i] != 0u8 else 0u8;
      }
    }
  }

  let hasRefArrayType = false;
  for (let ti = 0; ti < mod.tyCount; ti += 1) {
    unsafe {
      let tk = mod.tyKind[ti];
      if (tk == MIR_TY_GCREF) {
        let sid = mod.tyExtraStart[ti];
        if (sid >= 0 && sid < sc) seenStruct[sid] = 1u8;
      } else if (tk == MIR_TY_SLICE || tk == MIR_TY_VEC || tk == MIR_TY_NDVIEW) {
        let ety = mod.tyElem[ti];
        if (gcTypeIsRef(mod, ety)) hasRefArrayType = true;
      }
    }
  }

  for (let fi = 0; fi < mod.fnCount; fi += 1) {
    let fn = mod.getFunc(fi);
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      unsafe {
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          if ((fn.instOp[ii] as i32) == MIR_OP_GC_NEW) {
            let sid = fn.instExtra[ii];
            if (sid >= 0 && sid < sc) seenStruct[sid] = 1u8;
          }
          ii = fn.instNext[ii];
        }
      }
    }
  }

  for (let si = 0; si < sc; si += 1) {
    unsafe {
      if (seenStruct[si] == 0u8) continue;
      let fStart = mod.structFieldStart[si];
      let fCount = mod.structFieldCount[si];
      let bitmap: u64 = 0 as u64;
      for (let j = 0; j < fCount; j += 1) {
        let fi = fStart + j;
        if (fi < 0 || fi >= mod.fieldCount) continue;
        let fTy = mod.fieldTy[fi];
        if (gcTypeIsRef(mod, fTy)) {
          let slot = mod.fieldOffset[fi] >> 3;
          if (slot >= 0 && slot < 64) {
            bitmap = bitmap | ((1 as u64) << (slot as u64));
          }
        }
      }
      tbl.addDesc(si, mod.structSize[si], bitmap, 0);
    }
  }

  if (hasRefArrayType) {
    // Generic ref-array descriptor (8-byte pointer element slots).
    tbl.addDesc(-1, 8, 1 as u64, 1);
  }
  return tbl;
}

// ─── Name & Runtime Helper Utilities ─────────────────────────────────────────
function gcCStrLen(s: u8*): i32 {
  let n = 0;
  unsafe { while (s[n] != 0u8) n += 1; }
  return n;
}

function gcNameEq(ptr: usize, len: i32, lit: u8*): bool {
  let ll = gcCStrLen(lit);
  if (ptr == 0 || len != ll) return false;
  return bytesSliceEqual(ptr, len as usize, lit as usize, ll as usize);
}

function gcNameStartsWith(ptr: usize, len: i32, prefix: u8*): bool {
  let pl = gcCStrLen(prefix);
  if (ptr == 0 || len < pl) return false;
  return bytesSliceEqual(ptr, pl as usize, prefix as usize, pl as usize);
}

export function isGcRuntimeHelperName(ptr: usize, len: i32): bool {
  if (gcNameStartsWith(ptr, len, "__ms_gc_" as u8*)) return true;
  if (gcNameStartsWith(ptr, len, "__ms_init" as u8*)) return true;
  if (gcNameStartsWith(ptr, len, "__ms_reset" as u8*)) return true;
  if (gcNameStartsWith(ptr, len, "__ms_vdisp_" as u8*)) return true;
  return false;
}

function findGcHelperIdx(mod: MirModule, name: u8*): i32 {
  for (let i = 0; i < mod.fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (gcNameEq(f.namePtr, f.nameLen, name)) return i;
  }
  return -1;
}

function addHelperParam(fn: MirFunc, ty: i32): i32 {
  let v = fn.valCount;
  fn.ensureValCap(v + 1);
  unsafe {
    fn.valTy[v] = ty;
    fn.valDefInst[v] = -1;
    fn.valDefBlock[v] = 0;
    fn.valIsParam[v] = 1u8;
  }
  if (fn.hasValMeta != 0) {
    unsafe {
      fn.valAliasRegion[v] = 0;
      fn.valAddrSpace[v] = 0u8;
      fn.valUniformity[v] = 0u8;
      fn.valSecLabel[v] = 0u8;
      fn.valFlags[v] = 0;
    }
  }
  fn.valCount = v + 1;
  if (fn.paramCount == 0) fn.paramValStart = v;
  fn.paramCount += 1;
  return v;
}

function findOrDeclareGcHelper(
  mod: MirModule,
  name: u8*,
  paramCount: i32,
  param0Ty: i32,
  param1Ty: i32
): i32 {
  let existing = findGcHelperIdx(mod, name);
  if (existing >= 0) return existing;

  let pStart = mod.tyExtraUsed;
  if (paramCount >= 1) mod.pushTypeExtra(param0Ty);
  if (paramCount >= 2) mod.pushTypeExtra(param1Ty);
  let sigTy = mod.internFnType(TY_MIR_VOID, pStart, paramCount, CC_C, EFF_NONE);
  let nameLen = gcCStrLen(name);
  let fn = new MirFunc(mod.fnCount, name as usize, nameLen, sigTy, TY_MIR_VOID, LINK_IMPORT, CC_C, EFF_NONE);
  fn.impSymPtr = name as usize;
  fn.impSymLen = nameLen;
  if (paramCount >= 1) addHelperParam(fn, param0Ty);
  if (paramCount >= 2) addHelperParam(fn, param1Ty);
  return mod.addFunc(fn);
}

// ─── Instruction Insertion Helpers (preserve doubly-linked block lists) ──────
function gcAllocVal(fn: MirFunc, bid: i32, defInst: i32, ty: i32): i32 {
  let v = fn.valCount;
  fn.ensureValCap(v + 1);
  unsafe {
    fn.valTy[v] = ty;
    fn.valDefInst[v] = defInst;
    fn.valDefBlock[v] = bid;
    fn.valIsParam[v] = 0u8;
  }
  if (fn.hasValMeta != 0) {
    unsafe {
      fn.valAliasRegion[v] = 0;
      fn.valAddrSpace[v] = 0u8;
      fn.valUniformity[v] = 0u8;
      fn.valSecLabel[v] = 0u8;
      fn.valFlags[v] = 0;
    }
  }
  fn.valCount = v + 1;
  return v;
}

function gcNewInstRecord(
  fn: MirFunc,
  bid: i32,
  op: i32,
  ty: i32,
  flags: i32,
  extra: i32,
  imm64: i64,
  locId: i32,
  arg0: i32,
  arg1: i32,
  argCnt: i32
): i32 {
  let idx = fn.instCount;
  fn.ensureInstCap(idx + 1);
  let aStart = fn.argCount;
  if (argCnt >= 1) fn.pushArg(arg0);
  if (argCnt >= 2) fn.pushArg(arg1);
  let dst = -1;
  if (ty != TY_MIR_VOID) {
    dst = gcAllocVal(fn, bid, idx, ty);
  }
  unsafe {
    fn.instOp[idx] = op as u16;
    fn.instFlags[idx] = flags as u16;
    fn.instTy[idx] = ty;
    fn.instDstVal[idx] = dst;
    fn.instArgStart[idx] = aStart;
    fn.instArgCount[idx] = argCnt as u16;
    fn.instExtra[idx] = extra;
    fn.instImm64[idx] = imm64;
    fn.instBlockId[idx] = bid;
    fn.instPrev[idx] = -1;
    fn.instNext[idx] = -1;
  }
  fn.instCount = idx + 1;
  if (fn.hasInstLocs != 0) fn.setInstLocId(idx, locId);
  return idx;
}

function gcInsertBefore(fn: MirFunc, bid: i32, beforeInst: i32, idx: i32): void {
  unsafe {
    if (beforeInst < 0) {
      let tail = fn.blkLastInst[bid];
      fn.instPrev[idx] = tail;
      fn.instNext[idx] = -1;
      if (tail >= 0) fn.instNext[tail] = idx;
      else fn.blkFirstInst[bid] = idx;
      fn.blkLastInst[bid] = idx;
    } else {
      let prev = fn.instPrev[beforeInst];
      fn.instPrev[idx] = prev;
      fn.instNext[idx] = beforeInst;
      fn.instPrev[beforeInst] = idx;
      if (prev >= 0) fn.instNext[prev] = idx;
      else fn.blkFirstInst[bid] = idx;
    }
    fn.blkInstCount[bid] += 1;
  }
}

function gcInsertAfter(fn: MirFunc, bid: i32, afterInst: i32, idx: i32): void {
  unsafe {
    if (afterInst < 0) {
      let head = fn.blkFirstInst[bid];
      fn.instPrev[idx] = -1;
      fn.instNext[idx] = head;
      if (head >= 0) fn.instPrev[head] = idx;
      else fn.blkLastInst[bid] = idx;
      fn.blkFirstInst[bid] = idx;
    } else {
      let nxt = fn.instNext[afterInst];
      fn.instPrev[idx] = afterInst;
      fn.instNext[idx] = nxt;
      fn.instNext[afterInst] = idx;
      if (nxt >= 0) fn.instPrev[nxt] = idx;
      else fn.blkLastInst[bid] = idx;
    }
    fn.blkInstCount[bid] += 1;
  }
}

function gcIsConstNullVal(fn: MirFunc, v: i32): bool {
  if (v < 0 || v >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[v];
    if (di < 0 || di >= fn.instCount) return false;
    return (fn.instOp[di] as i32) == MIR_OP_CONST_NULL;
  }
}

function gcIsConstZeroPtrVal(fn: MirFunc, v: i32): bool {
  if (v < 0 || v >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[v];
    if (di < 0 || di >= fn.instCount) return false;
    let op = fn.instOp[di] as i32;
    if (op == MIR_OP_CONST_NULL) return true;
    if (op == MIR_OP_CONST_INT && fn.instImm64[di] == (0 as i64)) return true;
    return false;
  }
}

function gcReportInvalidCast(mod: MirModule, locId: i32, msg: u8*): void {
  gGcLowerErrCount += 1;
  if (locId > 0 && locId < mod.locCount) {
    unsafe {
      let fid = mod.locFileId[locId];
      let ln = mod.locLine[locId];
      let col = mod.locCol[locId];
      if (fid >= 0 && ln > 0) {
        diagErrorAtFileId(fid, ln, col, String.fromCString(msg as usize));
        return;
      }
    }
  }
  diagError(msg);
}

function gcBlockHasBackedge(fn: MirFunc, bi: i32): bool {
  unsafe {
    let top = fn.blkTermOp[bi];
    if (top == TERM_JMP) {
      let s0 = fn.blkSucc0[bi];
      return s0 >= 0 && s0 <= bi;
    }
    if (top == TERM_BR) {
      let s0 = fn.blkSucc0[bi];
      let s1 = fn.blkSucc1[bi];
      return (s0 >= 0 && s0 <= bi) || (s1 >= 0 && s1 <= bi);
    }
    if (top == TERM_SWITCH) {
      let s0 = fn.blkSucc0[bi];
      if (s0 >= 0 && s0 <= bi) return true;
      let swStart = fn.blkSwitchStart[bi];
      let swCount = fn.blkSwitchCount[bi];
      for (let k = 0; k < swCount; k += 1) {
        let tgt = fn.switchTargets[swStart + k];
        if (tgt >= 0 && tgt <= bi) return true;
      }
    }
  }
  return false;
}

// Cast a pointer or GC reference to TY_MIR_U64 (lossless on 32-bit and 64-bit targets)
// for __ms_gc_write_barrier argument matching.
function gcEnsureU64Arg(fn: MirFunc, bid: i32, afterInst: i32, val: i32, locId: i32): i32 {
  unsafe {
    if (val >= 0 && val < fn.valCount && fn.valTy[val] == TY_MIR_U64) {
      return afterInst;
    }
    let castIdx = gcNewInstRecord(fn, bid, MIR_OP_CAST, TY_MIR_U64, 0, CAST_PTRTOINT, 0 as i64, locId, val, -1, 1);
    gcInsertAfter(fn, bid, afterInst, castIdx);
    return castIdx;
  }
}

// ─── Main GC Lowering Entry Point ────────────────────────────────────────────
export function runGcLowerPass(mod: MirModule): i32 {
  if (!isNativeGcMode()) return 0;
  gGcLowerErrCount = 0;

  let origFnCount = mod.fnCount;
  // Build type table first so GC metadata is validated/available across module.
  let _typeTbl = buildGcTypeTable(mod);
  if (_typeTbl.count < 0) return -1;

  // Step 1: Validate against illegal raw MIR_TY_PTR <-> MIR_TY_GCREF casts BEFORE rewriting.
  for (let fi = 0; fi < origFnCount; fi += 1) {
    let fn = mod.getFunc(fi);
    if (fn.linkage == LINK_IMPORT || fn.linkage == LINK_EXTERN_C) continue;
    if (isGcRuntimeHelperName(fn.namePtr, fn.nameLen)) continue;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      unsafe {
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          if ((fn.instOp[ii] as i32) == MIR_OP_CAST && (fn.instArgCount[ii] as i32) >= 1) {
            let srcV = fn.argPool[fn.instArgStart[ii]];
            let dstTy = fn.instTy[ii];
            if (srcV >= 0 && srcV < fn.valCount) {
              let srcTy = fn.valTy[srcV];
              let srcIsPtr = gcTypeIsPtr(mod, srcTy);
              let dstIsPtr = gcTypeIsPtr(mod, dstTy);
              let srcIsGc = gcTypeIsRef(mod, srcTy);
              let dstIsGc = gcTypeIsRef(mod, dstTy);
              if ((srcIsPtr && dstIsGc) || (srcIsGc && dstIsPtr)) {
                // Allow compiler-generated null / zero sentinel casts while rejecting real raw-pointer casts.
                if (gcIsConstZeroPtrVal(fn, srcV)) {
                  fn.instOp[ii] = MIR_OP_CONST_NULL as u16;
                  fn.instArgCount[ii] = 0 as u16;
                  fn.instExtra[ii] = 0;
                  fn.instImm64[ii] = 0 as i64;
                } else {
                  gcReportInvalidCast(
                    mod,
                    fn.getInstLocId(ii),
                    "illegal raw cast between unmanaged pointer and GC reference in Rung 6 GC mode" as u8*
                  );
                }
              }
            }
          }
          ii = fn.instNext[ii];
        }
      }
    }
  }

  let loweredSites = 0;
  let fnWb = -1;
  let fnSp = -1;
  let fnEnter = -1;
  let fnLeave = -1;

  // Step 2: Lower barriers, safepoints, and native FFI transitions.
  for (let fi = 0; fi < origFnCount; fi += 1) {
    let fn = mod.getFunc(fi);
    if (fn.linkage == LINK_IMPORT || fn.linkage == LINK_EXTERN_C) continue;
    if (fn.blkCount <= 0) continue;
    if (isGcRuntimeHelperName(fn.namePtr, fn.nameLen)) continue;

    // 2a. Prologue safepoint poll at entry block 0.
    if (fnSp < 0) {
      fnSp = findOrDeclareGcHelper(mod, "__ms_gc_safepoint" as u8*, 0, TY_MIR_VOID, TY_MIR_VOID);
    }
    let entrySpIdx = gcNewInstRecord(fn, 0, MIR_OP_CALL, TY_MIR_VOID, 0, fnSp, 0 as i64, 0, -1, -1, 0);
    gcInsertAfter(fn, 0, -1, entrySpIdx);
    loweredSites += 1;

    // 2b. Walk each block for write barriers and external FFI call guards.
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      unsafe {
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let nextInst = fn.instNext[ii];
          if (ii == entrySpIdx) {
            ii = nextInst;
            continue;
          }
          let op = fn.instOp[ii] as i32;
          let ac = fn.instArgCount[ii] as i32;
          let aStart = fn.instArgStart[ii];
          let locId = fn.getInstLocId(ii);

          if ((op == MIR_OP_GC_SET || op == MIR_OP_STORE) && ac >= 2) {
            let baseObj = fn.argPool[aStart];
            let storeVal = fn.argPool[aStart + 1];
            if (
              storeVal >= 0 &&
              storeVal < fn.valCount &&
              gcTypeIsRef(mod, fn.valTy[storeVal]) &&
              !gcIsConstNullVal(fn, storeVal)
            ) {
              if (fnWb < 0) {
                fnWb = findOrDeclareGcHelper(
                  mod,
                  "__ms_gc_write_barrier" as u8*,
                  2,
                  TY_MIR_U64,
                  TY_MIR_U64
                );
              }
              let curAfter = ii;
              let baseArg = baseObj;
              if (baseObj >= 0 && baseObj < fn.valCount && fn.valTy[baseObj] != TY_MIR_U64) {
                curAfter = gcEnsureU64Arg(fn, bi, curAfter, baseObj, locId);
                baseArg = fn.instDstVal[curAfter];
              }
              let valArg = storeVal;
              if (fn.valTy[storeVal] != TY_MIR_U64) {
                curAfter = gcEnsureU64Arg(fn, bi, curAfter, storeVal, locId);
                valArg = fn.instDstVal[curAfter];
              }
              let wbIdx = gcNewInstRecord(
                fn,
                bi,
                MIR_OP_CALL,
                TY_MIR_VOID,
                0,
                fnWb,
                0 as i64,
                locId,
                baseArg,
                valArg,
                2
              );
              gcInsertAfter(fn, bi, curAfter, wbIdx);
              loweredSites += 1;
            }
          } else if (op == MIR_OP_CALL) {
            let calleeIdx = fn.instExtra[ii];
            if (calleeIdx >= 0 && calleeIdx < origFnCount) {
              let cf = mod.getFunc(calleeIdx);
              if (
                (cf.linkage == LINK_IMPORT || cf.linkage == LINK_EXTERN_C) &&
                !isGcRuntimeHelperName(cf.namePtr, cf.nameLen)
              ) {
                if (fnEnter < 0) {
                  fnEnter = findOrDeclareGcHelper(mod, "__ms_gc_enter_native" as u8*, 0, TY_MIR_VOID, TY_MIR_VOID);
                }
                if (fnLeave < 0) {
                  fnLeave = findOrDeclareGcHelper(mod, "__ms_gc_leave_native" as u8*, 0, TY_MIR_VOID, TY_MIR_VOID);
                }
                let enterIdx = gcNewInstRecord(fn, bi, MIR_OP_CALL, TY_MIR_VOID, 0, fnEnter, 0 as i64, locId, -1, -1, 0);
                gcInsertBefore(fn, bi, ii, enterIdx);
                let leaveIdx = gcNewInstRecord(fn, bi, MIR_OP_CALL, TY_MIR_VOID, 0, fnLeave, 0 as i64, locId, -1, -1, 0);
                gcInsertAfter(fn, bi, ii, leaveIdx);
                loweredSites += 2;
              }
            }
          }
          ii = nextInst;
        }
      }

      // 2c. Loop backedge safepoint poll before block terminator.
      if (gcBlockHasBackedge(fn, bi)) {
        if (fnSp < 0) {
          fnSp = findOrDeclareGcHelper(mod, "__ms_gc_safepoint" as u8*, 0, TY_MIR_VOID, TY_MIR_VOID);
        }
        let backSpIdx = gcNewInstRecord(fn, bi, MIR_OP_CALL, TY_MIR_VOID, 0, fnSp, 0 as i64, 0, -1, -1, 0);
        gcInsertBefore(fn, bi, -1, backSpIdx);
        loweredSites += 1;
      }
    }
  }

  if (gGcLowerErrCount > 0) return -gGcLowerErrCount;
  return loweredSites;
}
