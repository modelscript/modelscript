// SPDX-License-Identifier: AGPL-3.0-or-later
// WebAssembly module emitter (`ir(ssa)` CFG emission + `@symbolic`/`equation` reification).
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { AstNode, NodeKind } from "../ir/ast";
import { getSanitizeOverflow } from "./exprs";
import {
  BUILTIN_ATOMIC_MAX,
  BUILTIN_ATOMIC_MIN,
  BUILTIN_CALL_INDIRECT1,
  BUILTIN_CALL_INDIRECT_RANGE,
  BUILTIN_FN_ADDR,
  BUILTIN_STACK_ALLOC,
  BUILTIN_THREAD_SPAWN,
  isPtrType,
  isStructId,
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I8,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_NEVER,
  TY_U8,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_USIZE,
  TY_V128,
  TY_F32X4,
  TY_F64X2,
  TY_I32X4,
  TY_VOID,
  unwrapNullable,
} from "../ir/types";
import {
  TK_AMP,
  TK_BANG,
  TK_CARET,
  TK_EQ,
  TK_MINUS,
  TK_MINUSEQ,
  TK_MINUSMINUS,
  TK_PERCENT,
  TK_PIPE,
  TK_PLUS,
  TK_PLUSEQ,
  TK_PLUSPLUS,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "../parse/tokens";
import { emitI32, emitI64, emitName, emitSection, emitStackAllocBody, EmitState, emitU32, nodeInt64Val, wasmValType } from "./encode";
import { getEmitBoundsCheck, scanWasmConcFlags } from "./exprs";

let emitWasmNames: bool = false;
let emitSharedMemory: i32 = 0;
let wasmTailCall: bool = false;

export function setEmitWasmNames(enabled: bool): void {
  emitWasmNames = enabled;
}

export function setEmitSharedMemory(v: i32): void {
  emitSharedMemory = v;
}

export function getEmitSharedMemory(): i32 {
  return emitSharedMemory;
}

export function setWasmTailCall(enabled: bool): void {
  wasmTailCall = enabled;
}

export function getWasmTailCall(): bool {
  return wasmTailCall;
}
import {
  emitElementSection,
  emitFnType,
  emitFnTypeMultiVal2I32,
  emitFnTypeSkippingFirstParam,
  emitIndirectTableExport,
  emitTableSection,
} from "./stmts";
import { CheckContext, FieldInfo, StructInfo } from "../ir/symbols";
import {
  getStackAlignment,
  getStackAllocLimit,
  MEMORY_MODE_GC,
  getMemoryMode,
  getWasmGcNative,
} from "../passes/alloc-config";
import { emitSymData, emitWasmSymGetters, SymbolicDataOutput } from "./symbolic";

class TypeInterner {
  sigBuf: ByteBuffer;
  tmpBuf: ByteBuffer;
  offs: i32*;
  lens: i32*;
  hashes: i32*;
  buckets: i32*;
  hashMask: i32;
  cap: i32;
  count: i32;

  constructor(maxTypes: i32) {
    let cap = maxTypes if maxTypes > 4 else 4;
    let hashCap = 16;
    while (hashCap < cap * 2) hashCap = hashCap * 2;
    this.sigBuf = new ByteBuffer(4096);
    this.tmpBuf = new ByteBuffer(64);
    this.offs = alloc(cap * 4) as i32*;
    this.lens = alloc(cap * 4) as i32*;
    this.hashes = alloc(cap * 4) as i32*;
    this.buckets = alloc(hashCap * 4) as i32*;
    for (let i = 0; i < hashCap; i += 1) {
      this.buckets[i] = -1;
    }
    this.hashMask = hashCap - 1;
    this.cap = cap;
    this.count = 0;
  }

  grow(): void {
    let newCap = this.cap * 2;
    let newHashCap = (this.hashMask + 1) * 2;
    let newOffs = alloc(newCap * 4) as i32*;
    let newLens = alloc(newCap * 4) as i32*;
    let newHashes = alloc(newCap * 4) as i32*;
    let newBuckets = alloc(newHashCap * 4) as i32*;
    let newMask = newHashCap - 1;
    for (let i = 0; i < newHashCap; i += 1) {
      newBuckets[i] = -1;
    }
    for (let i = 0; i < this.count; i += 1) {
      newOffs[i] = this.offs[i];
      newLens[i] = this.lens[i];
      let h = this.hashes[i];
      newHashes[i] = h;
      let s = h & newMask;
      while (newBuckets[s] >= 0) {
        s = (s + 1) & newMask;
      }
      newBuckets[s] = i;
    }
    this.offs = newOffs;
    this.lens = newLens;
    this.hashes = newHashes;
    this.buckets = newBuckets;
    this.hashMask = newMask;
    this.cap = newCap;
  }

  internTmp(): i32 {
    let len = this.tmpBuf.len as i32;
    let data = this.tmpBuf.data;
    let h: u32 = 2166136261 as u32;
    for (let i = 0; i < len; i += 1) {
      h = (h ^ (data[i] as u32)) * (16777619 as u32);
    }
    let h32 = h as i32;
    let sigData = this.sigBuf.data;
    let slot = h32 & this.hashMask;
    while (true) {
      let existing = this.buckets[slot];
      if (existing < 0) break;
      if (this.hashes[existing] == h32 && this.lens[existing] == len) {
        let aOff = this.offs[existing];
        let eq = true;
        for (let bi = 0; bi < len; bi += 1) {
          if (sigData[aOff + bi] != data[bi]) {
            eq = false;
            break;
          }
        }
        if (eq) return existing;
      }
      slot = (slot + 1) & this.hashMask;
    }
    if (this.count >= this.cap || (this.count + 1) * 2 >= (this.hashMask + 1)) {
      this.grow();
      slot = h32 & this.hashMask;
      while (this.buckets[slot] >= 0) {
        slot = (slot + 1) & this.hashMask;
      }
    }
    let idx = this.count;
    this.offs[idx] = this.sigBuf.len as i32;
    this.lens[idx] = len;
    this.hashes[idx] = h32;
    this.sigBuf.writeBytes(data, len);
    this.buckets[slot] = idx;
    this.count = idx + 1;
    return idx;
  }

  internFn(fnNode: AstNode): i32 {
    this.tmpBuf.clear();
    emitFnType(this.tmpBuf, fnNode);
    return this.internTmp();
  }

  internFnMultiVal2I32(fnNode: AstNode): i32 {
    this.tmpBuf.clear();
    emitFnTypeMultiVal2I32(this.tmpBuf, fnNode);
    return this.internTmp();
  }

  internFnSkipFirst(fnNode: AstNode): i32 {
    this.tmpBuf.clear();
    emitFnTypeSkippingFirstParam(this.tmpBuf, fnNode);
    return this.internTmp();
  }

  internI32Sig(paramCount: i32): i32 {
    this.tmpBuf.clear();
    this.tmpBuf.writeByte(0x60);
    emitU32(this.tmpBuf, paramCount);
    for (let i = 0; i < paramCount; i += 1) {
      this.tmpBuf.writeByte(0x7f);
    }
    emitU32(this.tmpBuf, 1);
    this.tmpBuf.writeByte(0x7f);
    return this.internTmp();
  }

  resultMatches(typeIdxA: i32, typeIdxB: i32, tmpVal: i32*): bool {
    if (typeIdxA == typeIdxB) return typeIdxA >= 0 && typeIdxA < this.count;
    if (typeIdxA < 0 || typeIdxA >= this.count || typeIdxB < 0 || typeIdxB >= this.count) return false;
    let data = this.sigBuf.data;
    let sA = this.offs[typeIdxA];
    let eA = sA + this.lens[typeIdxA];
    let sB = this.offs[typeIdxB];
    let eB = sB + this.lens[typeIdxB];
    if (sA >= eA || sB >= eB) return false;
    if ((data[sA] as i32) != 0x60 || (data[sB] as i32) != 0x60) return false;
    let pA = readUleb(data, sA + 1, eA, tmpVal);
    if (pA < 0) return false;
    let nParamA = tmpVal[0];
    let pB = readUleb(data, sB + 1, eB, tmpVal);
    if (pB < 0) return false;
    let nParamB = tmpVal[0];
    let rA = pA + nParamA;
    let rB = pB + nParamB;
    if (rA > eA || rB > eB) return false;
    let rLenA = eA - rA;
    let rLenB = eB - rB;
    if (rLenA != rLenB) return false;
    let k = 0;
    while (k < rLenA) {
      if (data[rA + k] != data[rB + k]) return false;
      k += 1;
    }
    return true;
  }
}

class StringInterner {
  offs: i32*;
  lens: i32*;
  hashes: i32*;
  buckets: i32*;
  hashMask: i32;
  cap: i32;
  count: i32;
  remapOld: i32*;
  remapNew: i32*;
  remapBuckets: i32*;
  remapMask: i32;
  remapCap: i32;
  remapCount: i32;

  constructor(initCap: i32) {
    let cap = initCap if initCap > 16 else 16;
    let hashCap = 32;
    while (hashCap < cap * 2) hashCap = hashCap * 2;
    this.offs = alloc((cap * 4) as usize) as i32*;
    this.lens = alloc((cap * 4) as usize) as i32*;
    this.hashes = alloc((cap * 4) as usize) as i32*;
    this.buckets = alloc((hashCap * 4) as usize) as i32*;
    for (let i = 0; i < hashCap; i += 1) {
      this.buckets[i] = -1;
    }
    this.hashMask = hashCap - 1;
    this.cap = cap;
    this.count = 0;

    this.remapOld = alloc((cap * 4) as usize) as i32*;
    this.remapNew = alloc((cap * 4) as usize) as i32*;
    this.remapBuckets = alloc((hashCap * 4) as usize) as i32*;
    for (let i = 0; i < hashCap; i += 1) {
      this.remapBuckets[i] = -1;
    }
    this.remapMask = hashCap - 1;
    this.remapCap = cap;
    this.remapCount = 0;
  }

  growStr(): void {
    let newCap = this.cap * 2;
    let newHashCap = (this.hashMask + 1) * 2;
    let newOffs = alloc((newCap * 4) as usize) as i32*;
    let newLens = alloc((newCap * 4) as usize) as i32*;
    let newHashes = alloc((newCap * 4) as usize) as i32*;
    let newBuckets = alloc((newHashCap * 4) as usize) as i32*;
    let newMask = newHashCap - 1;
    for (let i = 0; i < newHashCap; i += 1) {
      newBuckets[i] = -1;
    }
    for (let i = 0; i < this.count; i += 1) {
      newOffs[i] = this.offs[i];
      newLens[i] = this.lens[i];
      let h = this.hashes[i];
      newHashes[i] = h;
      let s = h & newMask;
      while (newBuckets[s] >= 0) {
        s = (s + 1) & newMask;
      }
      newBuckets[s] = i;
    }
    this.offs = newOffs;
    this.lens = newLens;
    this.hashes = newHashes;
    this.buckets = newBuckets;
    this.hashMask = newMask;
    this.cap = newCap;
  }

  growRemap(): void {
    let newCap = this.remapCap * 2;
    let newHashCap = (this.remapMask + 1) * 2;
    let newOld = alloc((newCap * 4) as usize) as i32*;
    let newNew = alloc((newCap * 4) as usize) as i32*;
    let newBuckets = alloc((newHashCap * 4) as usize) as i32*;
    let newMask = newHashCap - 1;
    for (let i = 0; i < newHashCap; i += 1) {
      newBuckets[i] = -1;
    }
    for (let i = 0; i < this.remapCount; i += 1) {
      let ov = this.remapOld[i];
      newOld[i] = ov;
      newNew[i] = this.remapNew[i];
      let s = ((ov * -1640531527) & newMask);
      while (newBuckets[s] >= 0) {
        s = (s + 1) & newMask;
      }
      newBuckets[s] = i;
    }
    this.remapOld = newOld;
    this.remapNew = newNew;
    this.remapBuckets = newBuckets;
    this.remapMask = newMask;
    this.remapCap = newCap;
  }

  recordRemap(oldOff: i32, newOff: i32): void {
    if (oldOff == newOff) return;
    if (this.remapCount >= this.remapCap || (this.remapCount + 1) * 2 >= (this.remapMask + 1)) {
      this.growRemap();
    }
    let idx = this.remapCount;
    this.remapOld[idx] = oldOff;
    this.remapNew[idx] = newOff;
    let s = ((oldOff * -1640531527) & this.remapMask);
    while (this.remapBuckets[s] >= 0) {
      if (this.remapOld[this.remapBuckets[s]] == oldOff) {
        this.remapNew[this.remapBuckets[s]] = newOff;
        return;
      }
      s = (s + 1) & this.remapMask;
    }
    this.remapBuckets[s] = idx;
    this.remapCount = idx + 1;
  }

  lookupRemap(oldOff: i32): i32 {
    if (this.remapCount == 0) return oldOff;
    let s = ((oldOff * -1640531527) & this.remapMask);
    while (true) {
      let idx = this.remapBuckets[s];
      if (idx < 0) return oldOff;
      if (this.remapOld[idx] == oldOff) return this.remapNew[idx];
      s = (s + 1) & this.remapMask;
    }
    return oldOff;
  }

  intern(dataBuf: ByteBuffer, ptr: usize, len: i32, oldOffset: i32): i32 {
    let safeLen = len if (len > 0 && ptr != 0) else 0;
    let src = ptr as u8*;
    let h: u32 = 2166136261 as u32;
    for (let i = 0; i < safeLen; i += 1) {
      h = (h ^ (src[i] as u32)) * (16777619 as u32);
    }
    let h32 = h as i32;
    let data = dataBuf.data;
    let slot = h32 & this.hashMask;
    while (true) {
      let existing = this.buckets[slot];
      if (existing < 0) break;
      if (this.hashes[existing] == h32 && this.lens[existing] == safeLen) {
        let aOff = this.offs[existing];
        let eq = true;
        for (let bi = 0; bi < safeLen; bi += 1) {
          if (data[aOff + bi] != src[bi]) {
            eq = false;
            break;
          }
        }
        if (eq) {
          let newAddr = 1024 + aOff;
          this.recordRemap(oldOffset, newAddr);
          return newAddr;
        }
      }
      slot = (slot + 1) & this.hashMask;
    }
    if (this.count >= this.cap || (this.count + 1) * 2 >= (this.hashMask + 1)) {
      this.growStr();
      slot = h32 & this.hashMask;
      while (this.buckets[slot] >= 0) {
        slot = (slot + 1) & this.hashMask;
      }
    }
    let relOff = dataBuf.len as i32;
    if (safeLen > 0) dataBuf.writeBytes(src, safeLen);
    dataBuf.writeByte(0);
    let idx = this.count;
    this.offs[idx] = relOff;
    this.lens[idx] = safeLen;
    this.hashes[idx] = h32;
    this.buckets[slot] = idx;
    this.count = idx + 1;
    let newAddr = 1024 + relOff;
    this.recordRemap(oldOffset, newAddr);
    return newAddr;
  }
}

function remapAstStrings(node: AstNode?, interner: StringInterner, depth: i32): void {
  if (node == null || depth > 2048) return;
  let k = node.kind;
  if (k == NodeKind.Str) {
    node.resolvedIdx = interner.lookupRemap(node.resolvedIdx);
    return;
  }
  remapAstStrings(node.left, interner, depth + 1);
  remapAstStrings(node.right, interner, depth + 1);
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    remapAstStrings(node.extra, interner, depth + 1);
  }
  let c = node.firstChild;
  while (c != null) {
    remapAstStrings(c, interner, depth + 1);
    c = c.next;
  }
}

function isSroaScalarType(ty: i32): bool {
  return ty == TY_I32 || ty == TY_U32 || ty == TY_BOOL || ty == TY_I64 || ty == TY_F32 || ty == TY_F64;
}

function getSroaStructFields(firstStruct: usize, ty: i32, outInfo: i32*): i32 {
  if (firstStruct == 0 || !isStructId(ty) || unwrapNullable(ty) != ty) return 0;
  let targetId = ty - 100; // TY_STRUCT_BASE
  let sc = firstStruct;
  while (sc != 0) {
    let si = sc as StructInfo;
    if (si.id == targetId) {
      if (si.isValue == 0 || si.isPacked != 0 || si.isManaged != 0) return 0;
      let count = 0;
      let fp = si.firstField;
      while (fp != 0) {
        let fi = fp as FieldInfo;
        if (fi.isInline != 0 || !isSroaScalarType(fi.typeId) || count >= 2) return 0;
        if (count == 0) {
          outInfo[0] = fi.offset;
          outInfo[1] = fi.typeId;
        } else {
          outInfo[2] = fi.offset;
          outInfo[3] = fi.typeId;
        }
        count += 1;
        fp = fi.next;
      }
      if (count == 2 && outInfo[0] == outInfo[2]) return 0;
      return count;
    }
    sc = si.next;
  }
  return 0;
}

function collectSroaCandidates(
  node: AstNode?,
  firstStruct: usize,
  paramCount: i32,
  maxLoc: i32,
  letCount: i32*,
  state: i32*,
  fieldCnt: i32*,
  off0: i32*,
  off1: i32*,
  ty0: i32*,
  ty1: i32*,
  tmpInfo: i32*,
  depth: i32
): void {
  if (node == null || depth > 512) return;
  let k = node.kind;
  if (k == NodeKind.Let) {
    let idx = node.resolvedIdx;
    if (idx >= 0 && idx < maxLoc) {
      let lc = letCount[idx] + 1;
      letCount[idx] = lc;
      if (lc > 1) {
        state[idx] = -1;
      } else if (idx >= paramCount && node.intVal == 0) {
        let r = node.right;
        if (r != null && r.kind == NodeKind.RecordLit && r.op == 1 && r.resolvedType == node.resolvedType) {
          let fc = getSroaStructFields(firstStruct, node.resolvedType, tmpInfo);
          if (fc == 1 || fc == 2) {
            let f0o = tmpInfo[0];
            let f0t = tmpInfo[1];
            let f1o = tmpInfo[2];
            let f1t = tmpInfo[3];
            let ok = true;
            let prop = r.firstChild;
            while (prop != null) {
              if (prop.kind != NodeKind.Prop || prop.intVal != 0 || prop.right == null) {
                ok = false;
                break;
              }
              let po = prop.resolvedIdx;
              let pt = prop.resolvedType;
              let match0 = po == f0o && pt == f0t;
              let match1 = fc == 2 && po == f1o && pt == f1t;
              if (!match0 && !match1) {
                ok = false;
                break;
              }
              prop = prop.next;
            }
            if (ok) {
              state[idx] = 1;
              fieldCnt[idx] = fc;
              off0[idx] = f0o;
              ty0[idx] = f0t;
              off1[idx] = f1o if fc == 2 else -1;
              ty1[idx] = f1t if fc == 2 else 0;
            }
          }
        }
      }
    }
  }
  collectSroaCandidates(node.left, firstStruct, paramCount, maxLoc, letCount, state, fieldCnt, off0, off1, ty0, ty1, tmpInfo, depth + 1);
  collectSroaCandidates(node.right, firstStruct, paramCount, maxLoc, letCount, state, fieldCnt, off0, off1, ty0, ty1, tmpInfo, depth + 1);
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    collectSroaCandidates(node.extra, firstStruct, paramCount, maxLoc, letCount, state, fieldCnt, off0, off1, ty0, ty1, tmpInfo, depth + 1);
  }
  let c = node.firstChild;
  while (c != null) {
    collectSroaCandidates(c, firstStruct, paramCount, maxLoc, letCount, state, fieldCnt, off0, off1, ty0, ty1, tmpInfo, depth + 1);
    c = c.next;
  }
}

function validateSroaUses(
  node: AstNode?,
  maxLoc: i32,
  state: i32*,
  fieldCnt: i32*,
  off0: i32*,
  off1: i32*,
  ty0: i32*,
  ty1: i32*,
  curLetIdx: i32,
  parentIsAddrOf: bool,
  depth: i32
): void {
  if (node == null) return;
  if (depth > 512) {
    for (let i = 0; i < maxLoc; i += 1) {
      if (state[i] == 1) state[i] = -1;
    }
    return;
  }
  let k = node.kind;
  if (k == NodeKind.Ident) {
    let idx = node.resolvedIdx;
    if (idx >= 0 && idx < maxLoc && state[idx] == 1) {
      state[idx] = -1;
    }
    return;
  }
  if (k == NodeKind.Let) {
    let idx = node.resolvedIdx;
    if (idx >= 0 && idx < maxLoc && state[idx] == 1) {
      let r = node.right;
      if (r != null) {
        let prop = r.firstChild;
        while (prop != null) {
          if (prop.kind == NodeKind.Prop && prop.right != null) {
            validateSroaUses(prop.right, maxLoc, state, fieldCnt, off0, off1, ty0, ty1, idx, false, depth + 1);
          }
          prop = prop.next;
        }
      }
      return;
    }
    validateSroaUses(node.right, maxLoc, state, fieldCnt, off0, off1, ty0, ty1, curLetIdx, false, depth + 1);
    return;
  }
  if (k == NodeKind.Member) {
    let base = node.left;
    if (base != null && base.kind == NodeKind.Ident) {
      let idx = base.resolvedIdx;
      if (idx >= 0 && idx < maxLoc && state[idx] == 1) {
        if (idx == curLetIdx || parentIsAddrOf || node.intVal != 0 || node.extra != null) {
          state[idx] = -1;
        } else {
          let fo = node.resolvedIdx;
          let ft = node.resolvedType;
          let ok0 = fo == off0[idx] && ft == ty0[idx];
          let ok1 = fieldCnt[idx] == 2 && fo == off1[idx] && ft == ty1[idx];
          if (!ok0 && !ok1) {
            state[idx] = -1;
          }
        }
        return;
      }
    }
    validateSroaUses(base, maxLoc, state, fieldCnt, off0, off1, ty0, ty1, curLetIdx, parentIsAddrOf, depth + 1);
    return;
  }
  if (k == NodeKind.Assign) {
    let lhs = node.left;
    if (lhs != null && lhs.kind == NodeKind.Member && lhs.left != null && lhs.left.kind == NodeKind.Ident) {
      let idx = lhs.left.resolvedIdx;
      if (idx >= 0 && idx < maxLoc && state[idx] == 1) {
        if (node.op != TK_EQ && node.op != TK_PLUSEQ && node.op != TK_MINUSEQ) {
          state[idx] = -1;
        }
      }
    }
    validateSroaUses(lhs, maxLoc, state, fieldCnt, off0, off1, ty0, ty1, curLetIdx, false, depth + 1);
    validateSroaUses(node.right, maxLoc, state, fieldCnt, off0, off1, ty0, ty1, curLetIdx, false, depth + 1);
    return;
  }
  if (k == NodeKind.Unary) {
    let isAddr = node.op == TK_AMP || node.op == TK_PLUSPLUS || node.op == TK_MINUSMINUS;
    validateSroaUses(node.left, maxLoc, state, fieldCnt, off0, off1, ty0, ty1, curLetIdx, isAddr, depth + 1);
    return;
  }
  validateSroaUses(node.left, maxLoc, state, fieldCnt, off0, off1, ty0, ty1, curLetIdx, false, depth + 1);
  validateSroaUses(node.right, maxLoc, state, fieldCnt, off0, off1, ty0, ty1, curLetIdx, false, depth + 1);
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    validateSroaUses(node.extra, maxLoc, state, fieldCnt, off0, off1, ty0, ty1, curLetIdx, false, depth + 1);
  }
  let c = node.firstChild;
  while (c != null) {
    validateSroaUses(c, maxLoc, state, fieldCnt, off0, off1, ty0, ty1, curLetIdx, false, depth + 1);
    c = c.next;
  }
}

function fnUsesStackAlloc(
  node: AstNode?,
  fnRetValFlags: u8*,
  totalFns: i32,
  sroaLoc0: i32*,
  sroaMaxLoc: i32,
  depth: i32
): bool {
  if (node == null) return false;
  if (depth > 512) return true;
  let k = node.kind;
  if (k == NodeKind.Call) {
    let idx = node.resolvedIdx;
    if (idx == BUILTIN_STACK_ALLOC || idx == BUILTIN_CALL_INDIRECT1 || idx == BUILTIN_CALL_INDIRECT_RANGE) return true;
    if (idx >= 0 && idx < totalFns && (fnRetValFlags[idx] as i32) != 0) return true;
  } else if (k == NodeKind.Let) {
    let r = node.right;
    if (r == null && node.intVal > 0) return true;
    if (
      r != null &&
      sroaMaxLoc > 0 &&
      node.resolvedIdx >= 0 &&
      node.resolvedIdx < sroaMaxLoc &&
      sroaLoc0[node.resolvedIdx] >= 0
    ) {
      let prop = r.firstChild;
      while (prop != null) {
        if (prop.kind == NodeKind.Prop && prop.right != null) {
          if (fnUsesStackAlloc(prop.right, fnRetValFlags, totalFns, sroaLoc0, sroaMaxLoc, depth + 1)) return true;
        }
        prop = prop.next;
      }
      return false;
    }
  } else if (k == NodeKind.RecordLit && node.op == 1) {
    return true;
  }
  if (fnUsesStackAlloc(node.left, fnRetValFlags, totalFns, sroaLoc0, sroaMaxLoc, depth + 1)) return true;
  if (fnUsesStackAlloc(node.right, fnRetValFlags, totalFns, sroaLoc0, sroaMaxLoc, depth + 1)) return true;
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    if (fnUsesStackAlloc(node.extra, fnRetValFlags, totalFns, sroaLoc0, sroaMaxLoc, depth + 1)) return true;
  }
  let c = node.firstChild;
  while (c != null) {
    if (fnUsesStackAlloc(c, fnRetValFlags, totalFns, sroaLoc0, sroaMaxLoc, depth + 1)) return true;
    c = c.next;
  }
  return false;
}

function fnUsesBuiltinStackAlloc(node: AstNode?, depth: i32): bool {
  if (node == null) return false;
  if (depth > 512) return true;
  let k = node.kind;
  if (k == NodeKind.Call && node.resolvedIdx == BUILTIN_STACK_ALLOC) return true;
  if (fnUsesBuiltinStackAlloc(node.left, depth + 1)) return true;
  if (fnUsesBuiltinStackAlloc(node.right, depth + 1)) return true;
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    if (fnUsesBuiltinStackAlloc(node.extra, depth + 1)) return true;
  }
  let c = node.firstChild;
  while (c != null) {
    if (fnUsesBuiltinStackAlloc(c, depth + 1)) return true;
    c = c.next;
  }
  return false;
}

function isPoolInternalFn(d: AstNode, allocFnNode: AstNode?): bool {
  let dName = d.nameView();
  return d == allocFnNode ||
    d.hasName(StringView.fromCString("scratchAlloc" as usize)) ||
    d.hasName(StringView.fromCString("scratchAllocPool" as usize)) ||
    d.hasName(StringView.fromCString("scratchAllocPoolUninit" as usize)) ||
    d.hasName(StringView.fromCString("scratchAllocUninit" as usize)) ||
    d.hasName(StringView.fromCString("allocUninit" as usize)) ||
    dName.endsWith(StringView.fromCString("poolAllocSlow" as usize)) ||
    dName.endsWith(StringView.fromCString("poolCreate" as usize)) ||
    dName.endsWith(StringView.fromCString("getScratchPool" as usize));
}

function fnUsesRmw(node: AstNode?, checkBounds: i32, depth: i32): bool {
  if (node == null) return false;
  if (depth > 512) return true;
  let k = node.kind;
  if (k == NodeKind.Call && (node.resolvedIdx == BUILTIN_ATOMIC_MIN || node.resolvedIdx == BUILTIN_ATOMIC_MAX)) return true;
  if (checkBounds != 0 && k == NodeKind.Index && node.op == 1) return true;
  if (fnUsesRmw(node.left, checkBounds, depth + 1)) return true;
  if (fnUsesRmw(node.right, checkBounds, depth + 1)) return true;
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    if (fnUsesRmw(node.extra, checkBounds, depth + 1)) return true;
  }
  let c = node.firstChild;
  while (c != null) {
    if (fnUsesRmw(c, checkBounds, depth + 1)) return true;
    c = c.next;
  }
  return false;
}

extend EmitState {
  emitCfgBody(body: AstNode?, labelCount: i32): void {
    let b = this.out;
    b.writeByte(0x41); emitI32(b, 0);
    b.writeByte(0x21); emitU32(b, this.pcLocal);

    b.writeByte(0x02); b.writeByte(0x40); // block ($exit)
    this.blockDepth += 1;
    b.writeByte(0x03); b.writeByte(0x40); // loop ($dispatch)
    this.blockDepth += 1;
    this.cfgDispatchDepth = this.blockDepth;

    let li = 0;
    while (li < labelCount) {
      b.writeByte(0x20); emitU32(b, this.pcLocal);
      b.writeByte(0x41); emitI32(b, li);
      b.writeByte(0x46); // i32.eq
      b.writeByte(0x04); b.writeByte(0x40); // if (void)
      this.blockDepth += 1;

      let s = body?.firstChild;
      let emitting = false;
      while (s != null) {
        if (s.kind == NodeKind.Label) {
          if (s.resolvedIdx == li) emitting = true;
          else if (emitting) break;
        } else if (emitting) {
          this.emitStmt(s);
        }
        s = s.next;
      }

      b.writeByte(0x0b);
      this.blockDepth -= 1;
      li += 1;
    }

    b.writeByte(0x0b);
    this.blockDepth -= 1;
    b.writeByte(0x0b);
    this.blockDepth -= 1;
  }
}

function isDeclManagedWasm(checkCtx: CheckContext?, decl: AstNode): bool {
  if (checkCtx != null) {
    let sc = checkCtx.firstStruct;
    while (sc != 0) {
      let si = sc as StructInfo;
      if (si.nodePtr == decl) return si.isManaged != 0;
      sc = si.next;
    }
  }
  return decl.kind == NodeKind.Class;
}

function emitLazyThreadStackInit(
  b: ByteBuffer,
  spGlobalIdx: i32,
  spLimitGlobalIdx: i32,
  stackBase: i32,
  tidFnIdx: i32
): void {
  b.writeByte(0x23); emitU32(b, spGlobalIdx);
  b.writeByte(0x45); // i32.eqz
  b.writeByte(0x04); b.writeByte(0x40); // if (void)
  b.writeByte(0x41); emitI32(b, stackBase);
  b.writeByte(0x10); emitU32(b, tidFnIdx); // call host_thread_id
  b.writeByte(0x41); emitI32(b, 65536);
  b.writeByte(0x6c); // i32.mul
  b.writeByte(0x6a); // i32.add
  b.writeByte(0x24); emitU32(b, spGlobalIdx);
  b.writeByte(0x23); emitU32(b, spGlobalIdx);
  b.writeByte(0x41); emitI32(b, 65536);
  b.writeByte(0x6a); // i32.add
  b.writeByte(0x24); emitU32(b, spLimitGlobalIdx);
  b.writeByte(0x0b); // end if
}

function svContains(hay: StringView, needle: StringView): bool {
  let hlen = hay.len as i32;
  let nlen = needle.len as i32;
  if (nlen <= 0 || nlen > hlen) return false;
  let limit = hlen - nlen;
  let i = 0;
  while (i <= limit) {
    let ok = true;
    let j = 0;
    while (j < nlen) {
      if (hay.data[i + j] != needle.data[j]) {
        ok = false;
        break;
      }
      j += 1;
    }
    if (ok) return true;
    i += 1;
  }
  return false;
}

function isVtableHelperName(name: StringView): bool {
  return svContains(name, StringView.fromCString("__vtab_" as usize)) ||
    svContains(name, StringView.fromCString("__vdisp_" as usize)) ||
    svContains(name, StringView.fromCString("__vfn_" as usize));
}

function skipLeb(data: u8*, p: i32, limit: i32): i32 {
  while (p < limit) {
    let b = data[p] as i32;
    p += 1;
    if ((b & 0x80) == 0) return p;
  }
  return -1;
}

function readUleb(data: u8*, p: i32, limit: i32, outVal: i32*): i32 {
  let result = 0;
  let shift = 0;
  while (p < limit && shift < 35) {
    let b = data[p] as i32;
    p += 1;
    result = result | ((b & 0x7f) << shift);
    if ((b & 0x80) == 0) {
      outVal[0] = result;
      return p;
    }
    shift += 7;
  }
  return -1;
}

function wasmInstrEnd(data: u8*, p: i32, limit: i32, tmpVal: i32*): i32 {
  if (p >= limit) return -1;
  let op = data[p] as i32;
  p += 1;
  if (op == 0x02 || op == 0x03 || op == 0x04) {
    return skipLeb(data, p, limit);
  }
  if (
    op == 0x00 || op == 0x01 || op == 0x05 || op == 0x0b || op == 0x0f ||
    op == 0x1a || op == 0x1b
  ) {
    return p;
  }
  if (
    op == 0x0c || op == 0x0d || op == 0x10 || op == 0x12 ||
    op == 0x20 || op == 0x21 || op == 0x22 || op == 0x23 || op == 0x24 ||
    op == 0x25 || op == 0x26 || op == 0x3f || op == 0x40
  ) {
    return skipLeb(data, p, limit);
  }
  if (op == 0x0e) {
    p = readUleb(data, p, limit, tmpVal);
    if (p < 0) return -1;
    let cnt = tmpVal[0];
    let k = 0;
    while (k <= cnt) {
      p = skipLeb(data, p, limit);
      if (p < 0) return -1;
      k += 1;
    }
    return p;
  }
  if (op == 0x11 || op == 0x13) {
    p = skipLeb(data, p, limit);
    if (p < 0) return -1;
    return skipLeb(data, p, limit);
  }
  if (op == 0x1c) {
    p = readUleb(data, p, limit, tmpVal);
    if (p < 0) return -1;
    let nextP = p + tmpVal[0];
    return nextP if nextP <= limit else -1;
  }
  if (op >= 0x28 && op <= 0x3e) {
    p = skipLeb(data, p, limit);
    if (p < 0) return -1;
    return skipLeb(data, p, limit);
  }
  if (op == 0x41 || op == 0x42) {
    return skipLeb(data, p, limit);
  }
  if (op == 0x43) {
    return (p + 4) if (p + 4 <= limit) else -1;
  }
  if (op == 0x44) {
    return (p + 8) if (p + 8 <= limit) else -1;
  }
  if (op >= 0x45 && op <= 0xc4) {
    return p;
  }
  if (op == 0xfc) {
    p = readUleb(data, p, limit, tmpVal);
    if (p < 0) return -1;
    let sub = tmpVal[0];
    if (sub >= 0 && sub <= 7) return p;
    if (sub == 8 || sub == 10 || sub == 12 || sub == 14) {
      p = skipLeb(data, p, limit);
      if (p < 0) return -1;
      return skipLeb(data, p, limit);
    }
    if (sub == 9 || sub == 11 || sub == 13) {
      return skipLeb(data, p, limit);
    }
    return -1;
  }
  if (op == 0xfd) {
    p = readUleb(data, p, limit, tmpVal);
    if (p < 0) return -1;
    let sub = tmpVal[0];
    if (sub == 12 || sub == 13) {
      return (p + 16) if (p + 16 <= limit) else -1;
    }
    if ((sub >= 0 && sub <= 11) || sub == 92 || sub == 93) {
      p = skipLeb(data, p, limit);
      if (p < 0) return -1;
      return skipLeb(data, p, limit);
    }
    if (sub >= 84 && sub <= 91) {
      p = skipLeb(data, p, limit);
      if (p < 0) return -1;
      p = skipLeb(data, p, limit);
      if (p < 0) return -1;
      return (p + 1) if (p + 1 <= limit) else -1;
    }
    if (sub >= 21 && sub <= 34) {
      return (p + 1) if (p + 1 <= limit) else -1;
    }
    if (sub >= 0 && sub <= 255) return p;
    return -1;
  }
  if (op == 0xfe) {
    p = readUleb(data, p, limit, tmpVal);
    if (p < 0) return -1;
    let sub = tmpVal[0];
    if (sub == 3) {
      return (p + 1) if (p + 1 <= limit) else -1;
    }
    p = skipLeb(data, p, limit);
    if (p < 0) return -1;
    return skipLeb(data, p, limit);
  }
  return -1;
}

function sameImmBytes(data: u8*, s0: i32, e0: i32, s1: i32, e1: i32): bool {
  let len0 = e0 - s0 - 1;
  let len1 = e1 - s1 - 1;
  if (len0 != len1 || len0 <= 0) return false;
  let k = 0;
  while (k < len0) {
    if (data[s0 + 1 + k] != data[s1 + 1 + k]) return false;
    k += 1;
  }
  return true;
}

function isConstZeroI32(data: u8*, s: i32, e: i32): bool {
  return (e - s) == 2 && (data[s] as i32) == 0x41 && (data[s + 1] as i32) == 0;
}

function isConstOneI32(data: u8*, s: i32, e: i32): bool {
  return (e - s) == 2 && (data[s] as i32) == 0x41 && (data[s + 1] as i32) == 1;
}

function isConstZeroI64(data: u8*, s: i32, e: i32): bool {
  return (e - s) == 2 && (data[s] as i32) == 0x42 && (data[s + 1] as i32) == 0;
}

function isConstOneI64(data: u8*, s: i32, e: i32): bool {
  return (e - s) == 2 && (data[s] as i32) == 0x42 && (data[s + 1] as i32) == 1;
}

function isPureDropSrc(op: i32): bool {
  return op == 0x41 || op == 0x42 || op == 0x43 || op == 0x44 || op == 0x20 || op == 0x23;
}

function isPureUnOp(op: i32): bool {
  return op == 0x45 || op == 0x50 ||
    (op >= 0x67 && op <= 0x69) ||
    (op >= 0x79 && op <= 0x7b) ||
    op == 0xa7 || op == 0xac || op == 0xad ||
    (op >= 0xc0 && op <= 0xc4);
}

function isPureBinOp(op: i32): bool {
  return (op >= 0x46 && op <= 0x4f) ||
    (op >= 0x51 && op <= 0x5a) ||
    (op >= 0x6a && op <= 0x6c) ||
    (op >= 0x71 && op <= 0x78) ||
    (op >= 0x7c && op <= 0x7e) ||
    (op >= 0x83 && op <= 0x8a);
}

function isUncondTerminator(op: i32): bool {
  return op == 0x00 || op == 0x0c || op == 0x0e || op == 0x0f || op == 0x12 || op == 0x13;
}

function isPureConstOp(op: i32): bool {
  return op == 0x41 || op == 0x42 || op == 0x43 || op == 0x44;
}

function wasmValTypeBucket(wt: i32): i32 {
  if (wt == 0x7e) return 1;
  if (wt == 0x7d) return 2;
  if (wt == 0x7c) return 3;
  if (wt == 0x7b) return 4;
  return 0;
}

class LocalReuseState {
  cap: i32;
  declCount: i32*;
  used: u8*;
  pinned: u8*;
  declScope: i32*;
  declDepth: i32*;
  remap: i32*;
  origValTypes: u8*;
  newValTypes: u8*;
  scopeStack: i32*;
  nextScopeId: i32;
  freeBuf: i32*;
  freeTop0: i32;
  freeTop1: i32;
  freeTop2: i32;
  freeTop3: i32;
  freeTop4: i32;
  relSlot: i32*;
  relBucket: u8*;
  relLen: i32;
  newLocalCount: i32;
  abort: i32;

  constructor(initCap: i32) {
    let c = initCap if initCap > 64 else 64;
    this.cap = c;
    this.declCount = alloc((c * 4) as usize) as i32*;
    this.used = alloc(c as usize) as u8*;
    this.pinned = alloc(c as usize) as u8*;
    this.declScope = alloc((c * 4) as usize) as i32*;
    this.declDepth = alloc((c * 4) as usize) as i32*;
    this.remap = alloc((c * 4) as usize) as i32*;
    this.origValTypes = alloc(c as usize) as u8*;
    this.newValTypes = alloc(c as usize) as u8*;
    this.scopeStack = alloc((520 * 4) as usize) as i32*;
    this.freeBuf = alloc((c * 5 * 4) as usize) as i32*;
    this.relSlot = alloc((c * 4) as usize) as i32*;
    this.relBucket = alloc(c as usize) as u8*;
    this.nextScopeId = 1;
    this.freeTop0 = 0;
    this.freeTop1 = 0;
    this.freeTop2 = 0;
    this.freeTop3 = 0;
    this.freeTop4 = 0;
    this.relLen = 0;
    this.newLocalCount = 0;
    this.abort = 0;
  }

  ensureCap(needed: i32): void {
    if (needed <= this.cap) return;
    let nc = this.cap * 2;
    if (nc < needed) nc = needed;
    this.cap = nc;
    this.declCount = alloc((nc * 4) as usize) as i32*;
    this.used = alloc(nc as usize) as u8*;
    this.pinned = alloc(nc as usize) as u8*;
    this.declScope = alloc((nc * 4) as usize) as i32*;
    this.declDepth = alloc((nc * 4) as usize) as i32*;
    this.remap = alloc((nc * 4) as usize) as i32*;
    this.origValTypes = alloc(nc as usize) as u8*;
    this.newValTypes = alloc(nc as usize) as u8*;
    this.freeBuf = alloc((nc * 5 * 4) as usize) as i32*;
    this.relSlot = alloc((nc * 4) as usize) as i32*;
    this.relBucket = alloc(nc as usize) as u8*;
  }

  reset(maxLoc: i32, paramCount: i32, extTypes: i32*): void {
    this.ensureCap(maxLoc);
    let i = 0;
    while (i < maxLoc) {
      this.declCount[i] = 0;
      this.used[i] = 0 as u8;
      this.pinned[i] = (1 as u8) if i < paramCount else (0 as u8);
      this.declScope[i] = -1;
      this.declDepth[i] = -1;
      this.remap[i] = i if i < paramCount else -1;
      this.origValTypes[i] = wasmValType(extTypes[i]) as u8;
      i += 1;
    }
    this.scopeStack[0] = 0;
    this.nextScopeId = 1;
    this.freeTop0 = 0;
    this.freeTop1 = 0;
    this.freeTop2 = 0;
    this.freeTop3 = 0;
    this.freeTop4 = 0;
    this.relLen = 0;
    this.newLocalCount = paramCount;
    this.abort = 0;
  }

  pushFree(bucket: i32, slot: i32): void {
    let base = bucket * this.cap;
    if (bucket == 0) {
      let t = this.freeTop0;
      this.freeBuf[base + t] = slot;
      this.freeTop0 = t + 1;
    } else if (bucket == 1) {
      let t = this.freeTop1;
      this.freeBuf[base + t] = slot;
      this.freeTop1 = t + 1;
    } else if (bucket == 2) {
      let t = this.freeTop2;
      this.freeBuf[base + t] = slot;
      this.freeTop2 = t + 1;
    } else if (bucket == 3) {
      let t = this.freeTop3;
      this.freeBuf[base + t] = slot;
      this.freeTop3 = t + 1;
    } else {
      let t = this.freeTop4;
      this.freeBuf[base + t] = slot;
      this.freeTop4 = t + 1;
    }
  }

  popFree(bucket: i32): i32 {
    let base = bucket * this.cap;
    if (bucket == 0) {
      if (this.freeTop0 <= 0) return -1;
      let t = this.freeTop0 - 1;
      this.freeTop0 = t;
      return this.freeBuf[base + t];
    } else if (bucket == 1) {
      if (this.freeTop1 <= 0) return -1;
      let t = this.freeTop1 - 1;
      this.freeTop1 = t;
      return this.freeBuf[base + t];
    } else if (bucket == 2) {
      if (this.freeTop2 <= 0) return -1;
      let t = this.freeTop2 - 1;
      this.freeTop2 = t;
      return this.freeBuf[base + t];
    } else if (bucket == 3) {
      if (this.freeTop3 <= 0) return -1;
      let t = this.freeTop3 - 1;
      this.freeTop3 = t;
      return this.freeBuf[base + t];
    }
    if (this.freeTop4 <= 0) return -1;
    let t = this.freeTop4 - 1;
    this.freeTop4 = t;
    return this.freeBuf[base + t];
  }

  allocReusable(oldIdx: i32, paramCount: i32): void {
    if (oldIdx < paramCount || oldIdx >= this.cap) return;
    if ((this.pinned[oldIdx] as i32) != 0 || this.declCount[oldIdx] != 1 || this.remap[oldIdx] >= 0) return;
    let wt = this.origValTypes[oldIdx] as i32;
    let bk = wasmValTypeBucket(wt);
    let slot = this.popFree(bk);
    if (slot < 0) {
      slot = this.newLocalCount;
      this.newLocalCount = slot + 1;
      this.newValTypes[slot - paramCount] = wt as u8;
    }
    this.remap[oldIdx] = slot;
    let rl = this.relLen;
    if (rl < this.cap) {
      this.relSlot[rl] = slot;
      this.relBucket[rl] = bk as u8;
      this.relLen = rl + 1;
    } else {
      this.abort = 1;
    }
  }

  releaseToMark(mark: i32): void {
    let rl = this.relLen;
    while (rl > mark) {
      rl -= 1;
      this.pushFree(this.relBucket[rl] as i32, this.relSlot[rl]);
    }
    this.relLen = mark;
  }
}

function scanLocalScopes(
  node: AstNode?,
  paramCount: i32,
  maxLoc: i32,
  st: LocalReuseState,
  scopeDepth: i32,
  depth: i32
): void {
  if (node == null || st.abort != 0) return;
  if (depth > 512 || scopeDepth >= 512) {
    st.abort = 1;
    return;
  }
  let k = node.kind;
  let curScope = st.scopeStack[scopeDepth];
  if (k == NodeKind.Block) {
    let childDepth = scopeDepth + 1;
    let sid = st.nextScopeId;
    st.nextScopeId = sid + 1;
    st.scopeStack[childDepth] = sid;
    let c = node.firstChild;
    while (c != null) {
      scanLocalScopes(c, paramCount, maxLoc, st, childDepth, depth + 1);
      c = c.next;
    }
    return;
  }
  if (k == NodeKind.If || k == NodeKind.Ternary) {
    scanLocalScopes(node.left, paramCount, maxLoc, st, scopeDepth, depth + 1);
    if (node.right != null) {
      let d1 = scopeDepth + 1;
      let sid1 = st.nextScopeId;
      st.nextScopeId = sid1 + 1;
      st.scopeStack[d1] = sid1;
      scanLocalScopes(node.right, paramCount, maxLoc, st, d1, depth + 1);
    }
    if (node.extra != null) {
      let d2 = scopeDepth + 1;
      let sid2 = st.nextScopeId;
      st.nextScopeId = sid2 + 1;
      st.scopeStack[d2] = sid2;
      scanLocalScopes(node.extra, paramCount, maxLoc, st, d2, depth + 1);
    }
    return;
  }
  if (k == NodeKind.While) {
    let wd = scopeDepth + 1;
    let wsid = st.nextScopeId;
    st.nextScopeId = wsid + 1;
    st.scopeStack[wd] = wsid;
    if (node.op != 1) {
      let lsp = node.resolvedIdx;
      if (lsp >= paramCount && lsp < maxLoc) {
        let dc = st.declCount[lsp] + 1;
        st.declCount[lsp] = dc;
        st.used[lsp] = 1 as u8;
        if (dc == 1) {
          st.declScope[lsp] = wsid;
          st.declDepth[lsp] = wd;
        } else {
          st.pinned[lsp] = 1 as u8;
        }
      }
      scanLocalScopes(node.left, paramCount, maxLoc, st, wd, depth + 1);
    }
    scanLocalScopes(node.right, paramCount, maxLoc, st, wd, depth + 1);
    return;
  }
  if (k == NodeKind.For) {
    let fd = scopeDepth + 1;
    let fsid = st.nextScopeId;
    st.nextScopeId = fsid + 1;
    st.scopeStack[fd] = fsid;
    let lsp = node.resolvedIdx;
    if (lsp >= paramCount && lsp < maxLoc) {
      let dc = st.declCount[lsp] + 1;
      st.declCount[lsp] = dc;
      st.used[lsp] = 1 as u8;
      if (dc == 1) {
        st.declScope[lsp] = fsid;
        st.declDepth[lsp] = fd;
      } else {
        st.pinned[lsp] = 1 as u8;
      }
    }
    scanLocalScopes(node.extra, paramCount, maxLoc, st, fd, depth + 1);
    scanLocalScopes(node.left, paramCount, maxLoc, st, fd, depth + 1);
    scanLocalScopes(node.firstChild, paramCount, maxLoc, st, fd, depth + 1);
    scanLocalScopes(node.right, paramCount, maxLoc, st, fd, depth + 1);
    return;
  }
  if (k == NodeKind.Let) {
    scanLocalScopes(node.right, paramCount, maxLoc, st, scopeDepth, depth + 1);
    let idx = node.resolvedIdx;
    if (idx >= paramCount && idx < maxLoc) {
      if (node.right == null && node.intVal <= 0) {
        st.pinned[idx] = 1 as u8;
      }
      let dc = st.declCount[idx] + 1;
      st.declCount[idx] = dc;
      if (dc == 1) {
        st.declScope[idx] = curScope;
        st.declDepth[idx] = scopeDepth;
      } else {
        st.pinned[idx] = 1 as u8;
      }
    }
    return;
  }
  if (k == NodeKind.Ident) {
    let idx = node.resolvedIdx;
    if (idx >= paramCount && idx < maxLoc) {
      st.used[idx] = 1 as u8;
      let dd = st.declDepth[idx];
      if (st.declCount[idx] != 1 || dd < 0 || dd > scopeDepth || st.scopeStack[dd] != st.declScope[idx]) {
        st.pinned[idx] = 1 as u8;
      }
    }
    return;
  }
  if (k == NodeKind.Call) {
    scanLocalScopes(node.left, paramCount, maxLoc, st, scopeDepth, depth + 1);
    scanLocalScopes(node.right, paramCount, maxLoc, st, scopeDepth, depth + 1);
    scanLocalScopes(node.extra, paramCount, maxLoc, st, scopeDepth, depth + 1);
    let c = node.firstChild;
    if (node.resolvedIdx == BUILTIN_THREAD_SPAWN && c != null) {
      c = c.next;
    }
    while (c != null) {
      scanLocalScopes(c, paramCount, maxLoc, st, scopeDepth, depth + 1);
      c = c.next;
    }
    return;
  }
  scanLocalScopes(node.left, paramCount, maxLoc, st, scopeDepth, depth + 1);
  scanLocalScopes(node.right, paramCount, maxLoc, st, scopeDepth, depth + 1);
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    scanLocalScopes(node.extra, paramCount, maxLoc, st, scopeDepth, depth + 1);
  }
  let c = node.firstChild;
  while (c != null) {
    scanLocalScopes(c, paramCount, maxLoc, st, scopeDepth, depth + 1);
    c = c.next;
  }
}

function assignLocalSlots(
  node: AstNode?,
  paramCount: i32,
  maxLoc: i32,
  st: LocalReuseState,
  depth: i32
): void {
  if (node == null || st.abort != 0) return;
  if (depth > 512) {
    st.abort = 1;
    return;
  }
  let k = node.kind;
  if (k == NodeKind.Block) {
    let mark = st.relLen;
    let c = node.firstChild;
    while (c != null) {
      assignLocalSlots(c, paramCount, maxLoc, st, depth + 1);
      c = c.next;
    }
    st.releaseToMark(mark);
    return;
  }
  if (k == NodeKind.If || k == NodeKind.Ternary) {
    assignLocalSlots(node.left, paramCount, maxLoc, st, depth + 1);
    if (node.right != null) {
      let m1 = st.relLen;
      assignLocalSlots(node.right, paramCount, maxLoc, st, depth + 1);
      st.releaseToMark(m1);
    }
    if (node.extra != null) {
      let m2 = st.relLen;
      assignLocalSlots(node.extra, paramCount, maxLoc, st, depth + 1);
      st.releaseToMark(m2);
    }
    return;
  }
  if (k == NodeKind.While) {
    let mark = st.relLen;
    if (node.op != 1) {
      let lsp = node.resolvedIdx;
      if (lsp >= paramCount && lsp < maxLoc) {
        st.allocReusable(lsp, paramCount);
      }
      assignLocalSlots(node.left, paramCount, maxLoc, st, depth + 1);
    }
    assignLocalSlots(node.right, paramCount, maxLoc, st, depth + 1);
    st.releaseToMark(mark);
    return;
  }
  if (k == NodeKind.For) {
    let mark = st.relLen;
    let lsp = node.resolvedIdx;
    if (lsp >= paramCount && lsp < maxLoc) {
      st.allocReusable(lsp, paramCount);
    }
    assignLocalSlots(node.extra, paramCount, maxLoc, st, depth + 1);
    assignLocalSlots(node.left, paramCount, maxLoc, st, depth + 1);
    assignLocalSlots(node.firstChild, paramCount, maxLoc, st, depth + 1);
    assignLocalSlots(node.right, paramCount, maxLoc, st, depth + 1);
    st.releaseToMark(mark);
    return;
  }
  if (k == NodeKind.Let) {
    assignLocalSlots(node.right, paramCount, maxLoc, st, depth + 1);
    let idx = node.resolvedIdx;
    if (idx >= paramCount && idx < maxLoc) {
      st.allocReusable(idx, paramCount);
    }
    return;
  }
  if (k == NodeKind.Call) {
    assignLocalSlots(node.left, paramCount, maxLoc, st, depth + 1);
    assignLocalSlots(node.right, paramCount, maxLoc, st, depth + 1);
    assignLocalSlots(node.extra, paramCount, maxLoc, st, depth + 1);
    let c = node.firstChild;
    if (node.resolvedIdx == BUILTIN_THREAD_SPAWN && c != null) {
      c = c.next;
    }
    while (c != null) {
      assignLocalSlots(c, paramCount, maxLoc, st, depth + 1);
      c = c.next;
    }
    return;
  }
  assignLocalSlots(node.left, paramCount, maxLoc, st, depth + 1);
  assignLocalSlots(node.right, paramCount, maxLoc, st, depth + 1);
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    assignLocalSlots(node.extra, paramCount, maxLoc, st, depth + 1);
  }
  let c = node.firstChild;
  while (c != null) {
    assignLocalSlots(c, paramCount, maxLoc, st, depth + 1);
    c = c.next;
  }
}

function applyLocalRemap(
  node: AstNode?,
  paramCount: i32,
  maxLoc: i32,
  remap: i32*,
  depth: i32
): void {
  if (node == null || depth > 512) return;
  let k = node.kind;
  if (k == NodeKind.Let) {
    applyLocalRemap(node.right, paramCount, maxLoc, remap, depth + 1);
    let idx = node.resolvedIdx;
    if (idx >= paramCount && idx < maxLoc) {
      let nr = remap[idx];
      if (nr >= 0) node.resolvedIdx = nr;
    }
    return;
  }
  if (k == NodeKind.Ident) {
    let idx = node.resolvedIdx;
    if (idx >= paramCount && idx < maxLoc) {
      let nr = remap[idx];
      if (nr >= 0) node.resolvedIdx = nr;
    }
    return;
  }
  if (k == NodeKind.While) {
    if (node.op != 1) {
      let lsp = node.resolvedIdx;
      if (lsp >= paramCount && lsp < maxLoc) {
        let nr = remap[lsp];
        if (nr >= 0) node.resolvedIdx = nr;
      }
      applyLocalRemap(node.left, paramCount, maxLoc, remap, depth + 1);
    }
    applyLocalRemap(node.right, paramCount, maxLoc, remap, depth + 1);
    return;
  }
  if (k == NodeKind.For) {
    let lsp = node.resolvedIdx;
    if (lsp >= paramCount && lsp < maxLoc) {
      let nr = remap[lsp];
      if (nr >= 0) node.resolvedIdx = nr;
    }
    applyLocalRemap(node.extra, paramCount, maxLoc, remap, depth + 1);
    applyLocalRemap(node.left, paramCount, maxLoc, remap, depth + 1);
    applyLocalRemap(node.firstChild, paramCount, maxLoc, remap, depth + 1);
    applyLocalRemap(node.right, paramCount, maxLoc, remap, depth + 1);
    return;
  }
  if (k == NodeKind.Call) {
    applyLocalRemap(node.left, paramCount, maxLoc, remap, depth + 1);
    applyLocalRemap(node.right, paramCount, maxLoc, remap, depth + 1);
    applyLocalRemap(node.extra, paramCount, maxLoc, remap, depth + 1);
    let c = node.firstChild;
    if (node.resolvedIdx == BUILTIN_THREAD_SPAWN && c != null) {
      c = c.next;
    }
    while (c != null) {
      applyLocalRemap(c, paramCount, maxLoc, remap, depth + 1);
      c = c.next;
    }
    return;
  }
  applyLocalRemap(node.left, paramCount, maxLoc, remap, depth + 1);
  applyLocalRemap(node.right, paramCount, maxLoc, remap, depth + 1);
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    applyLocalRemap(node.extra, paramCount, maxLoc, remap, depth + 1);
  }
  let c = node.firstChild;
  while (c != null) {
    applyLocalRemap(c, paramCount, maxLoc, remap, depth + 1);
    c = c.next;
  }
}

function computeLocalReuse(
  body: AstNode?,
  paramCount: i32,
  maxLoc: i32,
  extTypes: i32*,
  st: LocalReuseState
): bool {
  if (body == null || maxLoc <= paramCount) return false;
  st.reset(maxLoc, paramCount, extTypes);
  scanLocalScopes(body, paramCount, maxLoc, st, 0, 0);
  if (st.abort != 0) return false;
  let i = paramCount;
  while (i < maxLoc) {
    if ((st.pinned[i] as i32) != 0 && (st.declCount[i] > 0 || (st.used[i] as i32) != 0)) {
      let slot = st.newLocalCount;
      st.newLocalCount = slot + 1;
      st.remap[i] = slot;
      st.newValTypes[slot - paramCount] = st.origValTypes[i];
    }
    i += 1;
  }
  assignLocalSlots(body, paramCount, maxLoc, st, 0);
  if (st.abort != 0) return false;
  if (st.newLocalCount >= maxLoc) return false;
  applyLocalRemap(body, paramCount, maxLoc, st.remap, 0);
  return true;
}

class PeepholeState {
  outBuf: ByteBuffer;
  tmpBuf: ByteBuffer;
  starts: i32*;
  ends: i32*;
  cap: i32;
  tmpVal: i32*;

  constructor() {
    this.outBuf = new ByteBuffer(8192);
    this.tmpBuf = new ByteBuffer(8192);
    this.cap = 512;
    this.starts = alloc((512 * 4) as usize) as i32*;
    this.ends = alloc((512 * 4) as usize) as i32*;
    this.tmpVal = alloc(8 as usize) as i32*;
  }

  ensureCap(needed: i32): void {
    if (needed < this.cap) return;
    let newCap = this.cap * 2;
    if (newCap < needed + 1) newCap = needed + 1;
    let newStarts = alloc((newCap * 4) as usize) as i32*;
    let newEnds = alloc((newCap * 4) as usize) as i32*;
    let ci = 0;
    while (ci < needed) {
      newStarts[ci] = this.starts[ci];
      newEnds[ci] = this.ends[ci];
      ci += 1;
    }
    this.starts = newStarts;
    this.ends = newEnds;
    this.cap = newCap;
  }
}

function peepholeWasmBody(
  bodyBuf: ByteBuffer,
  localsEnd: i32,
  ps: PeepholeState,
  tailCallEnabled: bool,
  interner: TypeInterner,
  fnTypeIndices: i32*,
  curTypeIdx: i32,
  userFnStart: i32,
  userFnEnd: i32
): ByteBuffer {
  let curBuf = bodyBuf;
  let dstBuf = ps.outBuf;
  let tmpVal = ps.tmpVal;
  let pass = 0;
  while (pass < 3) {
    let data = curBuf.data;
    let totalLen = curBuf.len as i32;
    let count = 0;
    let p = localsEnd;
    while (p < totalLen) {
      let nextP = wasmInstrEnd(data, p, totalLen, tmpVal);
      if (nextP < 0) return curBuf;
      ps.ensureCap(count);
      ps.starts[count] = p;
      ps.ends[count] = nextP;
      count += 1;
      p = nextP;
    }

    let starts = ps.starts;
    let ends = ps.ends;
    dstBuf.clear();
    if (localsEnd > 0) dstBuf.writeBytes(data, localsEnd as isize);
    let changed = false;
    let i = 0;
    while (i < count) {
      let s0 = starts[i];
      let e0 = ends[i];
      let op0 = data[s0] as i32;

      // Drop redundant nop instructions.
      if (op0 == 0x01) {
        changed = true;
        i += 1;
        continue;
      }

      // Pure unary/binary expression whose result is immediately dropped.
      if (i + 2 < count) {
        let op1d = data[starts[i + 1]] as i32;
        let op2d = data[starts[i + 2]] as i32;
        if (isPureDropSrc(op0) && isPureUnOp(op1d) && op2d == 0x1a) {
          changed = true;
          i += 3;
          continue;
        }
        if (i + 3 < count) {
          let op3d = data[starts[i + 3]] as i32;
          if (isPureDropSrc(op0) && isPureDropSrc(op1d) && isPureBinOp(op2d) && op3d == 0x1a) {
            changed = true;
            i += 4;
            continue;
          }
        }
      }

      if (i + 1 < count) {
        let s1 = starts[i + 1];
        let e1 = ends[i + 1];
        let op1 = data[s1] as i32;

        // Pure const/local.get/global.get followed by drop -> empty.
        if (isPureDropSrc(op0) && op1 == 0x1a) {
          changed = true;
          i += 2;
          continue;
        }
        // local.tee X; drop -> local.set X.
        if (op0 == 0x22 && op1 == 0x1a) {
          dstBuf.writeByte(0x21);
          dstBuf.writeBytes(((data as usize) + ((s0 + 1) as usize)) as u8*, (e0 - s0 - 1) as isize);
          changed = true;
          i += 2;
          continue;
        }
        // local.tee X; return -> return (frame locals are dead on return).
        if (op0 == 0x22 && op1 == 0x0f) {
          dstBuf.writeByte(0x0f);
          changed = true;
          i += 2;
          continue;
        }
        // local.get X; local.set X -> empty.
        if (op0 == 0x20 && op1 == 0x21 && sameImmBytes(data, s0, e0, s1, e1)) {
          changed = true;
          i += 2;
          continue;
        }
        // local.get X; local.tee X -> local.get X.
        if (op0 == 0x20 && op1 == 0x22 && sameImmBytes(data, s0, e0, s1, e1)) {
          dstBuf.writeBytes(((data as usize) + (s0 as usize)) as u8*, (e0 - s0) as isize);
          changed = true;
          i += 2;
          continue;
        }
        // local.set X; local.get X [; drop | ; return] -> local.tee X | local.set X | return.
        if (op0 == 0x21 && op1 == 0x20 && sameImmBytes(data, s0, e0, s1, e1)) {
          if (i + 2 < count) {
            let op2 = data[starts[i + 2]] as i32;
            if (op2 == 0x1a) {
              dstBuf.writeByte(0x21);
              dstBuf.writeBytes(((data as usize) + ((s0 + 1) as usize)) as u8*, (e0 - s0 - 1) as isize);
              changed = true;
              i += 3;
              continue;
            }
            if (op2 == 0x0f) {
              dstBuf.writeByte(0x0f);
              changed = true;
              i += 3;
              continue;
            }
          }
          dstBuf.writeByte(0x22);
          dstBuf.writeBytes(((data as usize) + ((s0 + 1) as usize)) as u8*, (e0 - s0 - 1) as isize);
          changed = true;
          i += 2;
          continue;
        }
        // Optional tail call: call fnIdx; return -> return_call fnIdx (matching result signature).
        if (tailCallEnabled && op0 == 0x10 && op1 == 0x0f) {
          let np = readUleb(data, s0 + 1, e0, tmpVal);
          if (np == e0) {
            let calleeIdx = tmpVal[0];
            if (calleeIdx >= userFnStart && calleeIdx < userFnEnd) {
              if (interner.resultMatches(curTypeIdx, fnTypeIndices[calleeIdx], tmpVal)) {
                dstBuf.writeByte(0x12);
                dstBuf.writeBytes(((data as usize) + ((s0 + 1) as usize)) as u8*, (e0 - s0 - 1) as isize);
                changed = true;
                i += 2;
                continue;
              }
            }
          }
        }
        // i32.const 0; ...
        if (isConstZeroI32(data, s0, e0)) {
          // i32.const 0; i32.eq -> i32.eqz.
          if (op1 == 0x46) {
            dstBuf.writeByte(0x45);
            changed = true;
            i += 2;
            continue;
          }
          // i32.const 0; i32.ne; (if | br_if | select | i32.eqz) -> drop ne.
          if (op1 == 0x47 && i + 2 < count) {
            let op2 = data[starts[i + 2]] as i32;
            if (op2 == 0x04 || op2 == 0x0d || op2 == 0x1b || op2 == 0x45) {
              changed = true;
              i += 2;
              continue;
            }
          }
          // Identity ops: +0, -0, |0, ^0, <<0, >>s0, >>u0, rotl 0, rotr 0.
          if (op1 == 0x6a || op1 == 0x6b || op1 == 0x72 || op1 == 0x73 || (op1 >= 0x74 && op1 <= 0x78)) {
            changed = true;
            i += 2;
            continue;
          }
        }
        // i32.const 1; i32.mul -> empty.
        if (isConstOneI32(data, s0, e0) && op1 == 0x6c) {
          changed = true;
          i += 2;
          continue;
        }
        // i64.const 0; ...
        if (isConstZeroI64(data, s0, e0)) {
          // i64.const 0; i64.eq -> i64.eqz.
          if (op1 == 0x51) {
            dstBuf.writeByte(0x50);
            changed = true;
            i += 2;
            continue;
          }
          // Identity ops: +0, -0, |0, ^0, <<0, >>s0, >>u0, rotl 0, rotr 0.
          if (op1 == 0x7c || op1 == 0x7d || op1 == 0x84 || op1 == 0x85 || (op1 >= 0x86 && op1 <= 0x8a)) {
            changed = true;
            i += 2;
            continue;
          }
        }
        // i64.const 1; i64.mul -> empty.
        if (isConstOneI64(data, s0, e0) && op1 == 0x7e) {
          changed = true;
          i += 2;
          continue;
        }
      }

      // Strip unreachable tail instructions after unconditional terminator within the same block.
      if (isUncondTerminator(op0) && i + 1 < count) {
        let j = i + 1;
        let deadDepth = 0;
        while (j < count) {
          let dop = data[starts[j]] as i32;
          if (dop == 0x02 || dop == 0x03 || dop == 0x04) {
            deadDepth += 1;
          } else if (dop == 0x0b) {
            if (deadDepth == 0) break;
            deadDepth -= 1;
          } else if (dop == 0x05) {
            if (deadDepth == 0) break;
          }
          j += 1;
        }
        if (j > i + 1) {
          dstBuf.writeBytes(((data as usize) + (s0 as usize)) as u8*, (e0 - s0) as isize);
          changed = true;
          i = j;
          continue;
        }
      }

      dstBuf.writeBytes(((data as usize) + (s0 as usize)) as u8*, (e0 - s0) as isize);
      i += 1;
    }

    if (!changed) return curBuf;
    curBuf = dstBuf;
    dstBuf = ps.tmpBuf if curBuf == ps.outBuf else ps.outBuf;
    pass += 1;
  }
  return curBuf;
}

function applyWasmTailCallsPreservingOffsets(
  bodyBuf: ByteBuffer,
  localsEnd: i32,
  ps: PeepholeState,
  interner: TypeInterner,
  fnTypeIndices: i32*,
  curTypeIdx: i32,
  userFnStart: i32,
  userFnEnd: i32
): void {
  let data = bodyBuf.data;
  let totalLen = bodyBuf.len as i32;
  let tmpVal = ps.tmpVal;
  let count = 0;
  let p = localsEnd;
  while (p < totalLen) {
    let nextP = wasmInstrEnd(data, p, totalLen, tmpVal);
    if (nextP < 0) return;
    ps.ensureCap(count);
    ps.starts[count] = p;
    ps.ends[count] = nextP;
    count += 1;
    p = nextP;
  }
  let i = 0;
  while (i + 1 < count) {
    let s0 = ps.starts[i];
    let e0 = ps.ends[i];
    let s1 = ps.starts[i + 1];
    if ((data[s0] as i32) == 0x10 && (data[s1] as i32) == 0x0f) {
      let np = readUleb(data, s0 + 1, e0, tmpVal);
      if (np == e0) {
        let calleeIdx = tmpVal[0];
        if (calleeIdx >= userFnStart && calleeIdx < userFnEnd) {
          if (interner.resultMatches(curTypeIdx, fnTypeIndices[calleeIdx], tmpVal)) {
            data[s0] = 0x12 as u8; // return_call
            data[s1] = 0x01 as u8; // nop (keeps source_lines byte offsets exact)
            i += 2;
            continue;
          }
        }
      }
    }
    i += 1;
  }
}

function is2I32ValueStruct(firstStruct: usize, ty: i32): bool {
  let uTy = unwrapNullable(ty);
  if (firstStruct == 0 || !isStructId(uTy)) return false;
  let targetId = uTy - 100; // TY_STRUCT_BASE
  let sc = firstStruct;
  while (sc != 0) {
    let si = sc as StructInfo;
    if (si.id == targetId) {
      if (si.isValue == 0 || si.isPacked != 0 || si.isManaged != 0 || si.size != 8) return false;
      let count = 0;
      let sawOff0 = false;
      let sawOff4 = false;
      let fp = si.firstField;
      while (fp != 0) {
        let fi = fp as FieldInfo;
        if (fi.isInline != 0 || fi.size != 4 || wasmValType(fi.typeId) != 0x7f) return false;
        if (fi.offset == 0) sawOff0 = true;
        else if (fi.offset == 4) sawOff4 = true;
        else return false;
        count += 1;
        fp = fi.next;
      }
      return count == 2 && sawOff0 && sawOff4;
    }
    sc = si.next;
  }
  return false;
}

function markAddrTakenFns(
  node: AstNode?,
  addrTaken: u8*,
  totalFns: i32,
  importCount: i32,
  threadShift: i32,
  depth: i32
): void {
  if (node == null || depth > 512) return;
  let k = node.kind;
  if (k == NodeKind.Call) {
    if (node.resolvedIdx == BUILTIN_FN_ADDR) {
      let fi = node.intVal;
      if (threadShift > 0 && fi >= importCount) fi += threadShift;
      if (fi >= 0 && fi < totalFns) addrTaken[fi] = 1 as u8;
    } else if (node.resolvedIdx == BUILTIN_THREAD_SPAWN) {
      let a0 = node.firstChild;
      if (a0 != null && a0.kind == NodeKind.Ident) {
        let wi = a0.resolvedIdx;
        if (threadShift > 0 && wi >= importCount) wi += threadShift;
        if (wi >= 0 && wi < totalFns) addrTaken[wi] = 1 as u8;
      }
    }
  }
  markAddrTakenFns(node.left, addrTaken, totalFns, importCount, threadShift, depth + 1);
  markAddrTakenFns(node.right, addrTaken, totalFns, importCount, threadShift, depth + 1);
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    markAddrTakenFns(node.extra, addrTaken, totalFns, importCount, threadShift, depth + 1);
  }
  let c = node.firstChild;
  while (c != null) {
    markAddrTakenFns(c, addrTaken, totalFns, importCount, threadShift, depth + 1);
    c = c.next;
  }
}

function fnCallsMultiVal(
  node: AstNode?,
  multiValFlags: u8*,
  totalFns: i32,
  importCount: i32,
  threadShift: i32,
  depth: i32
): bool {
  if (node == null || depth > 512) return false;
  let k = node.kind;
  if (k == NodeKind.Call && node.resolvedIdx >= 0) {
    let ci = node.resolvedIdx;
    if (threadShift > 0 && ci >= importCount) ci += threadShift;
    if (ci >= 0 && ci < totalFns && (multiValFlags[ci] as i32) != 0) return true;
  }
  if (fnCallsMultiVal(node.left, multiValFlags, totalFns, importCount, threadShift, depth + 1)) return true;
  if (fnCallsMultiVal(node.right, multiValFlags, totalFns, importCount, threadShift, depth + 1)) return true;
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    if (fnCallsMultiVal(node.extra, multiValFlags, totalFns, importCount, threadShift, depth + 1)) return true;
  }
  let c = node.firstChild;
  while (c != null) {
    if (fnCallsMultiVal(c, multiValFlags, totalFns, importCount, threadShift, depth + 1)) return true;
    c = c.next;
  }
  return false;
}

function writeI32LE(b: ByteBuffer, val: i32): void {
  b.writeByte(val & 0xff);
  b.writeByte((val >> 8) & 0xff);
  b.writeByte((val >> 16) & 0xff);
  b.writeByte((val >> 24) & 0xff);
}

function collectVtableData(
  node: AstNode?,
  vtabDataAddrs: i32*,
  totalFns: i32,
  importCount: i32,
  threadShift: i32,
  dataBuf: ByteBuffer,
  depth: i32
): void {
  if (node == null || depth > 512) return;
  let k = node.kind;
  if (k == NodeKind.Call && node.resolvedIdx >= 0) {
    let ci = node.resolvedIdx;
    if (threadShift > 0 && ci >= importCount) ci += threadShift;
    if (ci >= 0 && ci < totalFns && vtabDataAddrs[ci] == -1) {
      while ((dataBuf.len & 3) != 0) dataBuf.writeByte(0);
      let vtAddr = 1024 + (dataBuf.len as i32);
      vtabDataAddrs[ci] = vtAddr;
      let arg = node.firstChild;
      if (arg == null) {
        writeI32LE(dataBuf, 0);
      } else {
        while (arg != null) {
          if (arg.kind == NodeKind.Call && arg.resolvedIdx == BUILTIN_FN_ADDR) {
            let fi = arg.intVal;
            if (threadShift > 0 && fi >= importCount) fi += threadShift;
            writeI32LE(dataBuf, fi);
          } else {
            writeI32LE(dataBuf, 0);
          }
          arg = arg.next;
        }
      }
      return;
    }
  }
  collectVtableData(node.left, vtabDataAddrs, totalFns, importCount, threadShift, dataBuf, depth + 1);
  collectVtableData(node.right, vtabDataAddrs, totalFns, importCount, threadShift, dataBuf, depth + 1);
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    collectVtableData(node.extra, vtabDataAddrs, totalFns, importCount, threadShift, dataBuf, depth + 1);
  }
  let c = node.firstChild;
  while (c != null) {
    collectVtableData(c, vtabDataAddrs, totalFns, importCount, threadShift, dataBuf, depth + 1);
    c = c.next;
  }
}

function collectLocalNames(
  node: AstNode?,
  namePtrs: usize*,
  nameLens: i32*,
  seen: u8*,
  maxLocs: i32,
  depth: i32
): void {
  if (node == null || depth > 512) return;
  let k = node.kind;
  if (k == NodeKind.Let) {
    let idx = node.resolvedIdx;
    if (idx >= 0 && idx < maxLocs && node.namePtr != 0 && node.nameLen > 0 && (seen[idx] as i32) == 0) {
      namePtrs[idx] = node.namePtr;
      nameLens[idx] = node.nameLen;
      seen[idx] = 1 as u8;
    }
  }
  collectLocalNames(node.left, namePtrs, nameLens, seen, maxLocs, depth + 1);
  collectLocalNames(node.right, namePtrs, nameLens, seen, maxLocs, depth + 1);
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    collectLocalNames(node.extra, namePtrs, nameLens, seen, maxLocs, depth + 1);
  }
  let c = node.firstChild;
  while (c != null) {
    collectLocalNames(c, namePtrs, nameLens, seen, maxLocs, depth + 1);
    c = c.next;
  }
}

function setSyntheticLocalName(
  namePtrs: usize*,
  nameLens: i32*,
  seen: u8*,
  maxLocs: i32,
  idx: i32,
  ptr: usize,
  len: i32
): void {
  if (idx >= 0 && idx < maxLocs && (seen[idx] as i32) == 0) {
    namePtrs[idx] = ptr;
    nameLens[idx] = len;
    seen[idx] = 1 as u8;
  }
}

function isUnsignedTypeId(ty: i32): bool {
  return ty == TY_U8 || ty == TY_U16 || ty == TY_U32 || ty == TY_U64 || ty == TY_USIZE || isPtrType(ty);
}

function castConstI32Value(val: i32, dstTy: i32): i32 {
  if (dstTy == TY_U8) return val & 0xff;
  if (dstTy == TY_I8) return (val << 24) >> 24;
  if (dstTy == TY_U16) return val & 0xffff;
  if (dstTy == TY_I16) return (val << 16) >> 16;
  return val;
}

function castConstI64Value(val: i64, dstTy: i32): i64 {
  if (dstTy == TY_U8) return val & (0xff as i64);
  if (dstTy == TY_I8) return (((val as i32) << 24) >> 24) as i64;
  if (dstTy == TY_U16) return val & (0xffff as i64);
  if (dstTy == TY_I16) return (((val as i32) << 16) >> 16) as i64;
  if (dstTy == TY_U32 || dstTy == TY_USIZE || isPtrType(dstTy)) return ((val as u32) as u64) as i64;
  if (dstTy == TY_I32) return (val as i32) as i64;
  return val;
}

function evalConstI32(node: AstNode?, depth: i32): i32 {
  if (node == null || depth > 32) return 0;
  let k = node.kind;
  if (k == NodeKind.Int || k == NodeKind.Bool) return node.intVal;
  if (k == NodeKind.Str) return node.resolvedIdx;
  if (k == NodeKind.Cast) {
    let inner = node.left;
    if (inner == null) return 0;
    let srcTy = inner.resolvedType;
    if (srcTy == TY_I64 || srcTy == TY_U64) {
      return castConstI32Value(evalConstI64(inner, depth + 1) as i32, node.resolvedType);
    }
    return castConstI32Value(evalConstI32(inner, depth + 1), node.resolvedType);
  }
  if (k == NodeKind.Unary) {
    let v = evalConstI32(node.left, depth + 1);
    if (node.op == TK_MINUS) return 0 - v;
    if (node.op == TK_TILDE) return ~v;
    if (node.op == TK_BANG) return 1 if v == 0 else 0;
    return v;
  }
  if (k == NodeKind.Binary) {
    let opTy = node.intVal;
    if (opTy == TY_I64 || opTy == TY_U64) {
      return evalConstI64(node, depth) as i32;
    }
    let lNode = node.left;
    let rNode = node.right;
    let l = evalConstI32(lNode, depth + 1);
    let r = evalConstI32(rNode, depth + 1);
    let lTy = lNode.resolvedType if lNode != null else TY_I32;
    let rTy = rNode.resolvedType if rNode != null else TY_I32;
    let lU = isUnsignedTypeId(lTy);
    let isU = lU || isUnsignedTypeId(rTy) || isUnsignedTypeId(opTy);
    let op = node.op;
    if (op == TK_PLUS) return l + r;
    if (op == TK_MINUS) return l - r;
    if (op == TK_STAR) return l * r;
    if (op == TK_SLASH) {
      if (r == 0) return 0;
      if (isU) return ((l as u32) / (r as u32)) as i32;
      if (l == (-2147483647 - 1) && r == -1) return 0;
      return l / r;
    }
    if (op == TK_PERCENT) {
      if (r == 0) return 0;
      if (isU) return ((l as u32) % (r as u32)) as i32;
      if (l == (-2147483647 - 1) && r == -1) return 0;
      return l % r;
    }
    if (op == TK_AMP) return l & r;
    if (op == TK_PIPE) return l | r;
    if (op == TK_CARET) return l ^ r;
    if (op == TK_SHL) return l << (r & 31);
    if (op == TK_SHR) {
      let sh = r & 31;
      if (lU) return ((l as u32) >> (sh as u32)) as i32;
      return l >> sh;
    }
  }
  return 0;
}

function evalConstI64(node: AstNode?, depth: i32): i64 {
  if (node == null || depth > 32) return 0 as i64;
  let k = node.kind;
  if (k == NodeKind.Int) {
    let ty = node.resolvedType;
    if (ty == TY_I64 || ty == TY_U64) return nodeInt64Val(node);
    if (isUnsignedTypeId(ty)) return ((node.intVal as u32) as u64) as i64;
    return node.intVal as i64;
  }
  if (k == NodeKind.Bool) return node.intVal as i64;
  if (k == NodeKind.Str) return ((node.resolvedIdx as u32) as u64) as i64;
  if (k == NodeKind.Cast) {
    let inner = node.left;
    if (inner == null) return 0 as i64;
    let srcTy = inner.resolvedType;
    let val64 = 0 as i64;
    if (srcTy == TY_I64 || srcTy == TY_U64) {
      val64 = evalConstI64(inner, depth + 1);
    } else {
      let v32 = evalConstI32(inner, depth + 1);
      val64 = (((v32 as u32) as u64) as i64) if isUnsignedTypeId(srcTy) else (v32 as i64);
    }
    return castConstI64Value(val64, node.resolvedType);
  }
  if (k == NodeKind.Unary) {
    let uTy = node.resolvedType;
    if (uTy != TY_I64 && uTy != TY_U64) {
      let v32 = evalConstI32(node, depth);
      return (((v32 as u32) as u64) as i64) if isUnsignedTypeId(uTy) else (v32 as i64);
    }
    let v = evalConstI64(node.left, depth + 1);
    if (node.op == TK_MINUS) return (0 as i64) - v;
    if (node.op == TK_TILDE) return ~v;
    if (node.op == TK_BANG) return (1 as i64) if v == (0 as i64) else (0 as i64);
    return v;
  }
  if (k == NodeKind.Binary) {
    let lNode = node.left;
    let rNode = node.right;
    let lTy = lNode.resolvedType if lNode != null else TY_I32;
    let rTy = rNode.resolvedType if rNode != null else TY_I32;
    let opTy = node.intVal;
    if (opTy != TY_I64 && opTy != TY_U64 && lTy != TY_I64 && lTy != TY_U64 && rTy != TY_I64 && rTy != TY_U64) {
      let v32 = evalConstI32(node, depth);
      return (((v32 as u32) as u64) as i64) if isUnsignedTypeId(node.resolvedType) else (v32 as i64);
    }
    let l = evalConstI64(lNode, depth + 1);
    let r = evalConstI64(rNode, depth + 1);
    let lU = isUnsignedTypeId(lTy);
    let isU = opTy == TY_U64 || lTy == TY_U64 || rTy == TY_U64;
    let op = node.op;
    if (op == TK_PLUS) return l + r;
    if (op == TK_MINUS) return l - r;
    if (op == TK_STAR) return l * r;
    if (op == TK_SLASH) {
      if (r == (0 as i64)) return 0 as i64;
      if (isU) return ((l as u64) / (r as u64)) as i64;
      let i64Min = (-9223372036854775807 as i64) - (1 as i64);
      if (l == i64Min && r == (-1 as i64)) return 0 as i64;
      return l / r;
    }
    if (op == TK_PERCENT) {
      if (r == (0 as i64)) return 0 as i64;
      if (isU) return ((l as u64) % (r as u64)) as i64;
      let i64Min = (-9223372036854775807 as i64) - (1 as i64);
      if (l == i64Min && r == (-1 as i64)) return 0 as i64;
      return l % r;
    }
    if (op == TK_AMP) return l & r;
    if (op == TK_PIPE) return l | r;
    if (op == TK_CARET) return l ^ r;
    if (op == TK_SHL) return l << (r & (63 as i64));
    if (op == TK_SHR) {
      let sh = r & (63 as i64);
      if (lU) return ((l as u64) >> (sh as u64)) as i64;
      return l >> sh;
    }
  }
  return 0 as i64;
}

// memFlags: bit0 = shared memory (threads), bit1 = import memory, bit2 = library mode.
function emitWasmModule(
  prog: AstNode,
  checkCtx: CheckContext?,
  memFlags: i32,
  wasmGc: i32,
  customHeapBase: i32
): ByteBuffer {
  let sharedMem = (memFlags & 1) != 0;
  let importMem = (memFlags & 3) != 0;
  let libMode = (memFlags & 4) != 0;
  let omitMemExport = importMem && libMode;
  let outPtr = new ByteBuffer(65536);

  let symCount = checkCtx?.symBlockCount ?? 0;
  let extraSymFns = 6 if symCount > 0 else 0;

  outPtr.writeByte(0x00); outPtr.writeByte(0x61); outPtr.writeByte(0x73); outPtr.writeByte(0x6d);
  outPtr.writeByte(0x01); outPtr.writeByte(0x00); outPtr.writeByte(0x00); outPtr.writeByte(0x00);

  let hasVtabFn = false;
  let hasVdispFn = false;
  let dv = prog.firstChild;
  while (dv != null) {
    if (dv.kind == NodeKind.Fn && !dv.isDeclare()) {
      let dvn = dv.nameView();
      if (svContains(dvn, StringView.fromCString("__vtab_" as usize))) hasVtabFn = true;
      else if (svContains(dvn, StringView.fromCString("__vdisp_" as usize))) hasVdispFn = true;
    }
    dv = dv.next;
  }

  let concFlags = scanWasmConcFlags(prog, 0);
  let usesSharedThreads = sharedMem;
  let emitTable = (concFlags & 1) != 0 || usesSharedThreads || hasVdispFn;
  let threadImpCount = 3 if usesSharedThreads else 0;

  let totalFns = extraSymFns;
  let defFns = extraSymFns;
  let importCount = 0;
  let globalCount = 0;
  let exportCount = (0 if omitMemExport else 1) + extraSymFns + (1 if emitTable else 0);

  let gcStructCount = 0;
  let d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn) {
      totalFns += 1;
      if (d.isDeclare()) importCount += 1;
      else defFns += 1;
      if (d.isExport()) exportCount += 1;
    } else if (d.kind == NodeKind.GlobalLet) {
      globalCount += 1;
    } else if (wasmGc != 0 && (d.kind == NodeKind.Class || d.kind == NodeKind.Struct || d.kind == NodeKind.Entity || d.kind == NodeKind.Metaclass) && isDeclManagedWasm(checkCtx, d)) {
      gcStructCount += 1;
    }
    d = d.next;
  }

  let totalWithThreads = totalFns + threadImpCount;
  let metaFnCount = totalWithThreads;
  let metaAllocCount = metaFnCount if metaFnCount > 0 else 1;
  let fnRetValFlagsCount = totalFns;
  let fnRetValFlags = alloc((fnRetValFlagsCount if fnRetValFlagsCount > 0 else 1) as usize) as u8*;
  for (let fi = 0; fi < fnRetValFlagsCount; fi += 1) {
    fnRetValFlags[fi] = 0 as u8;
  }
  let vtabDataAddrs: i32* = alloc((metaAllocCount * 4) as usize) as i32*;
  let vdispTypeIndices: i32* = alloc((metaAllocCount * 4) as usize) as i32*;
  let multiValFlags: u8* = alloc(metaAllocCount as usize) as u8*;
  let addrTaken: u8* = alloc(metaAllocCount as usize) as u8*;
  for (let mi = 0; mi < metaAllocCount; mi += 1) {
    vtabDataAddrs[mi] = 0;
    vdispTypeIndices[mi] = -1;
    multiValFlags[mi] = 0 as u8;
    addrTaken[mi] = 0 as u8;
  }
  let firstStructPtr = checkCtx?.firstStruct ?? 0;
  let anyMultiVal = false;
  if (metaFnCount > 0) {
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && !d.isDeclare()) {
        markAddrTakenFns(d.right, addrTaken, metaFnCount, importCount, threadImpCount, 0);
      } else if (d.kind == NodeKind.GlobalLet && d.right != null) {
        markAddrTakenFns(d.right, addrTaken, metaFnCount, importCount, threadImpCount, 0);
      }
      d = d.next;
    }
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && !d.isDeclare()) {
        let wIdx = d.resolvedIdx + threadImpCount;
        let dn = d.nameView();
        let isVt = isVtableHelperName(dn);
        if (hasVtabFn && svContains(dn, StringView.fromCString("__vtab_" as usize)) && wIdx >= 0 && wIdx < metaFnCount) {
          vtabDataAddrs[wIdx] = -1;
        }
        if (
          !d.isExport() &&
          d.extLen == 0 &&
          d.intVal64 == (8 as i64) &&
          !isVt &&
          wIdx >= 0 &&
          wIdx < metaFnCount &&
          (addrTaken[wIdx] as i32) == 0 &&
          is2I32ValueStruct(firstStructPtr, d.resolvedType)
        ) {
          multiValFlags[wIdx] = 1 as u8;
          anyMultiVal = true;
        }
      }
      d = d.next;
    }
  }
  let fnTypeIndices = alloc(((totalWithThreads if totalWithThreads > 0 else 1) * 4) as usize) as i32*;
  let interner = new TypeInterner(totalWithThreads + 5);

  // 1. Type section (deduplicated function signatures, followed by optional WASM-GC struct types)
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn && d.isDeclare()) {
      fnTypeIndices[d.resolvedIdx] = interner.internFn(d);
    }
    d = d.next;
  }
  if (usesSharedThreads) {
    // host_thread_spawn: (i32, i32) -> i32; host_thread_id: () -> i32; host_thread_join: (i32) -> i32
    fnTypeIndices[importCount] = interner.internI32Sig(2);
    fnTypeIndices[importCount + 1] = interner.internI32Sig(0);
    fnTypeIndices[importCount + 2] = interner.internI32Sig(1);
  }
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn && !d.isDeclare()) {
      let wIdx = d.resolvedIdx + threadImpCount;
      if (wIdx >= 0 && wIdx < metaFnCount && (multiValFlags[wIdx] as i32) != 0) {
        fnTypeIndices[wIdx] = interner.internFnMultiVal2I32(d);
      } else {
        fnTypeIndices[wIdx] = interner.internFn(d);
      }
      if (hasVdispFn && svContains(d.nameView(), StringView.fromCString("__vdisp_" as usize)) && wIdx >= 0 && wIdx < metaFnCount) {
        vdispTypeIndices[wIdx] = interner.internFnSkipFirst(d);
      }
      if ((d.intVal64 as i32) > 0 && d.resolvedIdx >= 0 && d.resolvedIdx < fnRetValFlagsCount) {
        fnRetValFlags[d.resolvedIdx] = 1 as u8;
      }
    }
    d = d.next;
  }

  // Locate 1-arg `alloc(n): usize` and `scratchAlloc(n): usize` so heap/stack-spill share the program's pools.
  let allocFnNode: AstNode? = null;
  let allocFnIdx: i32 = -1;
  let scratchAllocFnIdx: i32 = -1;
  if (defFns > extraSymFns) {
    let scanDefIdx: i32 = 0;
    let sd = prog.firstChild;
    while (sd != null) {
      if (sd.kind == NodeKind.Fn && !sd.isDeclare()) {
        let sfc = sd.firstChild;
        if (sfc != null && sfc.next == null) {
          if (allocFnIdx < 0 && sd.hasName(StringView.fromCString("alloc" as usize))) {
            allocFnNode = sd;
            allocFnIdx = importCount + threadImpCount + scanDefIdx;
          } else if (scratchAllocFnIdx < 0 && sd.hasName(StringView.fromCString("scratchAlloc" as usize))) {
            scratchAllocFnIdx = importCount + threadImpCount + scanDefIdx;
          }
        }
        scanDefIdx += 1;
      }
      sd = sd.next;
    }
  }

  let anyNonPoolUsesBuiltinStackAlloc = false;
  if (defFns > extraSymFns) {
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && !d.isDeclare()) {
        if (!isPoolInternalFn(d, allocFnNode) && fnUsesBuiltinStackAlloc(d.right, 0)) {
          anyNonPoolUsesBuiltinStackAlloc = true;
          break;
        }
      }
      d = d.next;
    }
  }

  let hasStackAllocHelper = defFns > extraSymFns && anyNonPoolUsesBuiltinStackAlloc;
  let stackAllocHelperIdx = (totalWithThreads - extraSymFns) if hasStackAllocHelper else -1;
  if (hasStackAllocHelper) {
    totalFns += 1;
    defFns += 1;
    totalWithThreads += 1;
  }

  let symGetterTypeIdx = 0;
  if (symCount > 0) {
    symGetterTypeIdx = interner.internI32Sig(0);
  }
  let stackAllocHelperTypeIdx = 0;
  if (hasStackAllocHelper) {
    stackAllocHelperTypeIdx = interner.internI32Sig(1);
  }
  let typeCall1Idx = -1;
  let typeCallRangeIdx = -1;
  if (emitTable) {
    typeCall1Idx = interner.internI32Sig(1);
    typeCallRangeIdx = interner.internI32Sig(3);
  }

  let gcNative = 1 if getWasmGcNative() else 0;
  let typeSec = new ByteBuffer(1024);
  if (gcNative != 0 && wasmGc != 0 && gcStructCount > 0) {
    // Wrap all function + struct types in a single WasmGC `rec` group (0x4e) so structs
    // can mutually reference each other (`Node.next: Node?`) without shifting func indices.
    emitU32(typeSec, 1);
    typeSec.writeByte(0x4e);
    emitU32(typeSec, interner.count + gcStructCount);
  } else {
    emitU32(typeSec, interner.count + gcStructCount);
  }
  if (interner.sigBuf.len > 0) {
    typeSec.writeBytes(interner.sigBuf.data, interner.sigBuf.len);
  }
  if (wasmGc != 0 && gcStructCount > 0) {
    // Pre-assign gcTypeIdx to every managed StructInfo before emitting fields so self/mutual refs resolve.
    if (checkCtx != null) {
      let preIdx = interner.count;
      let dp = prog.firstChild;
      while (dp != null) {
        if ((dp.kind == NodeKind.Class || dp.kind == NodeKind.Struct || dp.kind == NodeKind.Entity || dp.kind == NodeKind.Metaclass) && isDeclManagedWasm(checkCtx, dp)) {
          let sc = checkCtx.firstStruct;
          while (sc != 0) {
            let si = sc as StructInfo;
            if (si.nodePtr == dp) {
              si.gcTypeIdx = preIdx;
              break;
            }
            sc = si.next;
          }
          preIdx += 1;
        }
        dp = dp.next;
      }
    }
    d = prog.firstChild;
    while (d != null) {
      if ((d.kind == NodeKind.Class || d.kind == NodeKind.Struct || d.kind == NodeKind.Entity || d.kind == NodeKind.Metaclass) && isDeclManagedWasm(checkCtx, d)) {
        typeSec.writeByte(0x5f); // WASM-GC struct type constructor
        let stPtr: usize = 0;
        if (checkCtx != null) {
          let sc = checkCtx.firstStruct;
          while (sc != 0) {
            let si = sc as StructInfo;
            if (si.nodePtr == d) { stPtr = sc; break; }
            sc = si.next;
          }
        }
        if (stPtr != 0) {
          let fc = 0;
          let fPtr = (stPtr as StructInfo).firstField;
          while (fPtr != 0) {
            fc += 1;
            fPtr = (fPtr as FieldInfo).next;
          }
          emitU32(typeSec, fc);
          fPtr = (stPtr as StructInfo).firstField;
          while (fPtr != 0) {
            let fi = fPtr as FieldInfo;
            let fGcIdx = -1;
            if (gcNative != 0 && checkCtx != null) {
              let uF = unwrapNullable(fi.typeId);
              if (isStructId(uF)) {
                let fsc = checkCtx.firstStruct;
                while (fsc != 0) {
                  let fsi = fsc as StructInfo;
                  if (fsi.id == uF - TY_STRUCT_BASE && fsi.isManaged != 0 && fsi.gcTypeIdx >= 0) {
                    fGcIdx = fsi.gcTypeIdx;
                    break;
                  }
                  fsc = fsi.next;
                }
              }
            }
            if (fGcIdx >= 0) {
              typeSec.writeByte(0x63); // (ref null $t)
              emitI32(typeSec, fGcIdx);
            } else {
              typeSec.writeByte(wasmValType(fi.typeId));
            }
            typeSec.writeByte(0x01); // mut: var
            fPtr = fi.next;
          }
        } else {
          let fc = 0;
          let ch = d.firstChild;
          while (ch != null) {
            let ck = ch.kind;
            if (ck == NodeKind.Field || ck == NodeKind.Prop) fc += 1;
            ch = ch.next;
          }
          emitU32(typeSec, fc);
          for (let fi = 0; fi < fc; fi++) {
            typeSec.writeByte(0x7f);
            typeSec.writeByte(0x01);
          }
        }
      }
      d = d.next;
    }
  }
  emitSection(outPtr, 1, typeSec);

  // 2. Import section
  if (importCount > 0 || threadImpCount > 0 || importMem) {
    let impSec = new ByteBuffer(1024);
    emitU32(impSec, importCount + threadImpCount + (1 if importMem else 0));
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && d.isDeclare()) {
        let mPtr = "env" as usize;
        let mLen = 3;
        let an = d.typeNode;
        while (an != null) {
          if (
            an.kind == NodeKind.Annotation &&
            (an.hasName(StringView.fromCString("external" as usize)) ||
              an.hasName(StringView.fromCString("extern" as usize)) ||
              an.hasName(StringView.fromCString("import" as usize))) &&
            an.extLen > 0 &&
            (an.extPtr != d.extPtr || an.extLen != d.extLen)
          ) {
            mPtr = an.extPtr;
            mLen = an.extLen;
            break;
          }
          an = an.next;
        }
        emitName(impSec, mPtr as u8*, mLen);
        let nPtr = d.extPtr if d.extLen > 0 else d.namePtr;
        let nLen = d.extLen if d.extLen > 0 else d.nameLen;
        emitName(impSec, nPtr as u8*, nLen);
        impSec.writeByte(0x00);
        emitU32(impSec, fnTypeIndices[d.resolvedIdx]);
      }
      d = d.next;
    }
    if (usesSharedThreads) {
      emitName(impSec, "env" as u8*, 3);
      emitName(impSec, "host_thread_spawn" as u8*, 17);
      impSec.writeByte(0x00);
      emitU32(impSec, fnTypeIndices[importCount]);

      emitName(impSec, "env" as u8*, 3);
      emitName(impSec, "host_thread_id" as u8*, 14);
      impSec.writeByte(0x00);
      emitU32(impSec, fnTypeIndices[importCount + 1]);

      emitName(impSec, "env" as u8*, 3);
      emitName(impSec, "host_thread_join" as u8*, 16);
      impSec.writeByte(0x00);
      emitU32(impSec, fnTypeIndices[importCount + 2]);
    }
    if (importMem) {
      emitName(impSec, "env" as u8*, 3);
      emitName(impSec, "memory" as u8*, 6);
      impSec.writeByte(0x02); // memory import
      if (sharedMem) {
        impSec.writeByte(0x03); // shared + max
        emitU32(impSec, 64);
        emitU32(impSec, 4096);
      } else {
        impSec.writeByte(0x00); // unshared min pages
        emitU32(impSec, 16);
      }
    }
    emitSection(outPtr, 2, impSec);
  }

  // 3. Function section
  if (defFns > 0) {
    let fnSec = new ByteBuffer(512);
    emitU32(fnSec, defFns);
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && !d.isDeclare()) {
        emitU32(fnSec, fnTypeIndices[d.resolvedIdx + threadImpCount]);
      }
      d = d.next;
    }
    if (hasStackAllocHelper) {
      emitU32(fnSec, stackAllocHelperTypeIdx);
    }
    if (symCount > 0) {
      emitU32(fnSec, symGetterTypeIdx);
      emitU32(fnSec, symGetterTypeIdx);
      emitU32(fnSec, symGetterTypeIdx);
      emitU32(fnSec, symGetterTypeIdx);
      emitU32(fnSec, symGetterTypeIdx);
      emitU32(fnSec, symGetterTypeIdx);
    }
    emitSection(outPtr, 3, fnSec);
  }

  // 4. Table section
  if (emitTable && totalWithThreads > 0) emitTableSection(outPtr, totalWithThreads);

  // Data segment buffer (with hash-interned string-literal deduplication)
  let dataBuf = new ByteBuffer(4096);
  if (checkCtx != null && checkCtx.firstStr != 0) {
    let strCount = 0;
    let scPtr = checkCtx.firstStr;
    while (scPtr != 0) {
      strCount += 1;
      scPtr = (scPtr as StringLiteralEntry).next;
    }
    let strInterner = new StringInterner(strCount);
    let sPtr = checkCtx.firstStr;
    while (sPtr != 0) {
      let s = sPtr as StringLiteralEntry;
      strInterner.intern(dataBuf, s.ptr, s.len, s.offset);
      sPtr = s.next;
    }
    if (strInterner.remapCount > 0) {
      remapAstStrings(prog, strInterner, 0);
    }
  }

  let symPtrAddr: usize = 0;
  let propPtrAddr: usize = 0;
  let propCount = 0;
  let annPtrAddr: usize = 0;
  let annCount = 0;
  if (symCount > 0) {
    let symOut = SymbolicDataOutput { symPtrAddr: 0, propPtrAddr: 0, propCount: 0, annPtrAddr: 0, annCount: 0 };
    emitSymData(prog, dataBuf, symCount, symOut);
    symPtrAddr = symOut.symPtrAddr;
    propPtrAddr = symOut.propPtrAddr;
    propCount = symOut.propCount;
    annPtrAddr = symOut.annPtrAddr;
    annCount = symOut.annCount;
  }
  if (hasVtabFn && metaFnCount > 0) {
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && !d.isDeclare()) {
        collectVtableData(d.right, vtabDataAddrs, metaFnCount, importCount, threadImpCount, dataBuf, 0);
      } else if (d.kind == NodeKind.GlobalLet && d.right != null) {
        collectVtableData(d.right, vtabDataAddrs, metaFnCount, importCount, threadImpCount, dataBuf, 0);
      }
      d = d.next;
    }
  }
  let totalDataLen = dataBuf.len;
  let stackBase = (1024 + totalDataLen + 7) & ~7;
  if (stackBase < 65536) stackBase = 65536;
  let stackLimit = stackBase + 262144; // 256 KiB shadow stack for value structs & error returns
  let bumpStart = stackLimit;
  if (sharedMem) {
    // Reserve 32 * 64 KiB = 2 MiB for concurrent worker threads' per-thread shadow stacks.
    bumpStart = stackBase + 32 * 65536;
  }
  if (customHeapBase > bumpStart) bumpStart = (customHeapBase + 7) & ~7;

  // 5. Memory section (omitted when importing memory from env.memory)
  if (!importMem) {
    let memSec = new ByteBuffer(16);
    emitU32(memSec, 1);
    memSec.writeByte(0x00);
    let minPages = (stackLimit + 65535) / 65536;
    if (minPages < 16) minPages = 16;
    emitU32(memSec, minPages);
    emitSection(outPtr, 5, memSec);
  }

  // 6. Global section
  let globSec = new ByteBuffer(256);
  let spLimitGlobalIdx = (globalCount + 2) if sharedMem else -1;
  emitU32(globSec, globalCount + (3 if sharedMem else 2));
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.GlobalLet) {
      let gTy = d.resolvedType;
      globSec.writeByte(wasmValType(gTy));
      globSec.writeByte(0x01);
      if (gTy == TY_F64) {
        globSec.writeByte(0x44);
        let fInit = 0.0;
        let dr = d.right;
        while (dr != null && dr.kind == NodeKind.Cast) dr = dr.left;
        if (dr != null) {
          if (dr.kind == NodeKind.Float) fInit = dr.floatVal;
          else if (dr.kind == NodeKind.Int) fInit = nodeInt64Val(dr) as f64;
          else if (dr.kind == NodeKind.Unary && dr.op == TK_MINUS) {
            let dl = dr.left;
            if (dl != null) {
              if (dl.kind == NodeKind.Float) fInit = -dl.floatVal;
              else if (dl.kind == NodeKind.Int) fInit = -(nodeInt64Val(dl) as f64);
            }
          }
        }
        globSec.writeF64(fInit);
      } else if (gTy == TY_F32) {
        globSec.writeByte(0x43);
        let fInit32 = 0.0;
        let dr = d.right;
        while (dr != null && dr.kind == NodeKind.Cast) dr = dr.left;
        if (dr != null) {
          if (dr.kind == NodeKind.Float) fInit32 = dr.floatVal;
          else if (dr.kind == NodeKind.Int) fInit32 = nodeInt64Val(dr) as f64;
          else if (dr.kind == NodeKind.Unary && dr.op == TK_MINUS) {
            let dl = dr.left;
            if (dl != null) {
              if (dl.kind == NodeKind.Float) fInit32 = -dl.floatVal;
              else if (dl.kind == NodeKind.Int) fInit32 = -(nodeInt64Val(dl) as f64);
            }
          }
        }
        globSec.writeF32(fInit32);
      } else if (gTy == TY_I64 || gTy == TY_U64) {
        globSec.writeByte(0x42);
        emitI64(globSec, evalConstI64(d.right, 0));
      } else {
        globSec.writeByte(0x41);
        emitI32(globSec, evalConstI32(d.right, 0));
      }
      globSec.writeByte(0x0b);
    }
    d = d.next;
  }
  globSec.writeByte(0x7f); globSec.writeByte(0x01);
  globSec.writeByte(0x41); emitI32(globSec, bumpStart); globSec.writeByte(0x0b);
  globSec.writeByte(0x7f); globSec.writeByte(0x01);
  globSec.writeByte(0x41); emitI32(globSec, 0 if sharedMem else stackBase); globSec.writeByte(0x0b);
  if (sharedMem) {
    globSec.writeByte(0x7f); globSec.writeByte(0x01);
    globSec.writeByte(0x41); emitI32(globSec, 0); globSec.writeByte(0x0b);
  }
  emitSection(outPtr, 6, globSec);

  // 7. Export section
  if (exportCount > 0) {
    let expSec = new ByteBuffer(1024);
    emitU32(expSec, exportCount);
    if (!omitMemExport) {
      emitName(expSec, "memory" as u8*, 6);
      expSec.writeByte(0x02);
      emitU32(expSec, 0);
    }

  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn && d.isExport()) {
      emitName(expSec, d.namePtr as u8*, d.nameLen);
      expSec.writeByte(0x00);
      let expIdx = d.resolvedIdx;
      if (!d.isDeclare() && expIdx >= importCount) expIdx += threadImpCount;
      emitU32(expSec, expIdx);
    }
    d = d.next;
  }
  if (emitTable) emitIndirectTableExport(expSec);
  if (symCount > 0) {
    emitName(expSec, "__ms_sym_ptr" as u8*, 12); expSec.writeByte(0x00); emitU32(expSec, totalWithThreads - 6);
    emitName(expSec, "__ms_sym_count" as u8*, 14); expSec.writeByte(0x00); emitU32(expSec, totalWithThreads - 5);
    emitName(expSec, "__ms_prop_ptr" as u8*, 13); expSec.writeByte(0x00); emitU32(expSec, totalWithThreads - 4);
    emitName(expSec, "__ms_prop_count" as u8*, 15); expSec.writeByte(0x00); emitU32(expSec, totalWithThreads - 3);
    emitName(expSec, "__ms_ann_ptr" as u8*, 12); expSec.writeByte(0x00); emitU32(expSec, totalWithThreads - 2);
    emitName(expSec, "__ms_ann_count" as u8*, 14); expSec.writeByte(0x00); emitU32(expSec, totalWithThreads - 1);
  }
    emitSection(outPtr, 7, expSec);
  }

  // 9. Element section
  if (emitTable && totalWithThreads > 0) emitElementSection(outPtr, totalWithThreads);

  // 10. Code section
  let localNamesSub: ByteBuffer? = null;
  let localNamesFnCount = 0;
  let lineTableSecBuf: ByteBuffer? = null;
  let lineTableFnCount = 0;
  if (emitWasmNames) {
    localNamesSub = new ByteBuffer(2048);
    lineTableSecBuf = new ByteBuffer(2048);
  }
  if (defFns > 0) {
    let stackAllocLimit = getStackAllocLimit();
    let stackAlign = getStackAlignment();
    let checkBounds = getEmitBoundsCheck();
    let localTypes = new ByteBuffer(64);
    let sroaCap: i32 = 0;
    let sroaLetCnt: i32* = 0 as i32*;
    let sroaState: i32* = 0 as i32*;
    let sroaFieldCnt: i32* = 0 as i32*;
    let sroaOff0: i32* = 0 as i32*;
    let sroaOff1: i32* = 0 as i32*;
    let sroaTy0: i32* = 0 as i32*;
    let sroaTy1: i32* = 0 as i32*;
    let sroaLoc0: i32* = 0 as i32*;
    let sroaLoc1: i32* = 0 as i32*;
    let sroaTmpInfo: i32* = alloc(16) as i32*;
    let peepState: PeepholeState = new PeepholeState();
    let localReuseState: LocalReuseState = new LocalReuseState(128);
    let userFnStart = importCount + threadImpCount;
    let userFnEnd = userFnStart + (defFns - extraSymFns - (1 if hasStackAllocHelper else 0));
    let tailCallFlag = getWasmTailCall();
    let codeSec = new ByteBuffer(65536);
    emitU32(codeSec, defFns);
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && !d.isDeclare()) {
        let wIdx = d.resolvedIdx + threadImpCount;
        let paramCount = 0;
        let p = d.firstChild;
        while (p != null) {
          paramCount += 1;
          p = p.next;
        }
        let bodyBuf = new ByteBuffer(8192);
        let vdispSigIdx = vdispTypeIndices[wIdx] if (wIdx >= 0 && wIdx < metaFnCount) else -1;
        if (vdispSigIdx >= 0) {
          // Direct `call_indirect` dispatcher body: forward (__data, args...) using __fp at local 0.
          emitU32(bodyBuf, 0); // 0 extra locals
          let pi = 1;
          while (pi < paramCount) {
            bodyBuf.writeByte(0x20); emitU32(bodyBuf, pi);
            pi += 1;
          }
          bodyBuf.writeByte(0x20); emitU32(bodyBuf, 0);
          bodyBuf.writeByte(0x11); emitU32(bodyBuf, vdispSigIdx); bodyBuf.writeByte(0x00);
          if (d.resolvedType == TY_NEVER) bodyBuf.writeByte(0x00);
          bodyBuf.writeByte(0x0b);
          emitU32(codeSec, bodyBuf.len);
          codeSec.writeBytes(bodyBuf.data, bodyBuf.len);
          if (emitWasmNames && localNamesSub != null && paramCount > 0) {
            emitU32(localNamesSub, wIdx);
            emitU32(localNamesSub, paramCount);
            let lp = d.firstChild;
            let li = 0;
            while (lp != null) {
              emitU32(localNamesSub, li);
              emitName(localNamesSub, lp.namePtr as u8*, lp.nameLen);
              li += 1;
              lp = lp.next;
            }
            localNamesFnCount += 1;
          }
          d = d.next;
          continue;
        }
        let dName = d.nameView();
        let isClosureBox = dName.startsWith(StringView.fromCString("_lmb_" as usize)) || dName.startsWith(StringView.fromCString("_fnw_" as usize));
        let isPoolInternal = isPoolInternalFn(d, allocFnNode);
        let useHelper = hasStackAllocHelper && !isPoolInternal;
        let usesPcFlag = d.extLen > 0;
        let usesRmwFlag = fnUsesRmw(d.right, checkBounds, 0);
        let usesStackSzFlag = false if useHelper else fnUsesBuiltinStackAlloc(d.right, 0);
        let retValSz = d.intVal64 as i32;
        let isMultiValRet = wIdx >= 0 && wIdx < metaFnCount && (multiValFlags[wIdx] as i32) != 0;
        let usesMvCall = anyMultiVal && fnCallsMultiVal(d.right, multiValFlags, metaFnCount, importCount, threadImpCount, 0);
        let sroaCount = 0;
        let sroaMaxLoc = d.intVal;
        if (!usesPcFlag && sroaMaxLoc > paramCount && firstStructPtr != 0) {
          if (sroaMaxLoc > sroaCap) {
            let newCap = sroaMaxLoc if sroaMaxLoc > 32 else 32;
            if (newCap < sroaCap * 2) newCap = sroaCap * 2;
            sroaLetCnt = alloc((newCap * 4) as usize) as i32*;
            sroaState = alloc((newCap * 4) as usize) as i32*;
            sroaFieldCnt = alloc((newCap * 4) as usize) as i32*;
            sroaOff0 = alloc((newCap * 4) as usize) as i32*;
            sroaOff1 = alloc((newCap * 4) as usize) as i32*;
            sroaTy0 = alloc((newCap * 4) as usize) as i32*;
            sroaTy1 = alloc((newCap * 4) as usize) as i32*;
            sroaLoc0 = alloc((newCap * 4) as usize) as i32*;
            sroaLoc1 = alloc((newCap * 4) as usize) as i32*;
            sroaCap = newCap;
          }
          for (let si = 0; si < sroaMaxLoc; si += 1) {
            sroaLetCnt[si] = 0;
            sroaState[si] = 0;
            sroaFieldCnt[si] = 0;
            sroaLoc0[si] = -1;
            sroaLoc1[si] = -1;
          }
          collectSroaCandidates(
            d.right,
            firstStructPtr,
            paramCount,
            sroaMaxLoc,
            sroaLetCnt,
            sroaState,
            sroaFieldCnt,
            sroaOff0,
            sroaOff1,
            sroaTy0,
            sroaTy1,
            sroaTmpInfo,
            0
          );
          let hasCand = false;
          for (let si = paramCount; si < sroaMaxLoc; si += 1) {
            if (sroaState[si] == 1) { hasCand = true; break; }
          }
          if (hasCand) {
            validateSroaUses(d.right, sroaMaxLoc, sroaState, sroaFieldCnt, sroaOff0, sroaOff1, sroaTy0, sroaTy1, -1, false, 0);
            for (let si = paramCount; si < sroaMaxLoc; si += 1) {
              if (sroaState[si] == 1) {
                sroaLoc0[si] = 0; // mark active before fnUsesStackAlloc
                sroaCount += 1;
              }
            }
          }
        }
        let needsSpSaveFlag = retValSz > 0 || (!isClosureBox && (usesMvCall || fnUsesStackAlloc(d.right, fnRetValFlags, fnRetValFlagsCount, sroaLoc0, sroaMaxLoc if sroaCount > 0 else 0, 0)));

        let effMaxLoc = d.intVal;
        localTypes.clear();
        if (!emitWasmNames && !usesPcFlag && sroaCount == 0 && gcNative == 0 && d.intVal > paramCount && d.extPtr != 0) {
          if (computeLocalReuse(d.right, paramCount, d.intVal, d.extPtr as i32*, localReuseState)) {
            effMaxLoc = localReuseState.newLocalCount;
            let rli = 0;
            let rCnt = effMaxLoc - paramCount;
            while (rli < rCnt) {
              localTypes.writeByte(localReuseState.newValTypes[rli] as i32);
              rli += 1;
            }
          } else {
            let li = paramCount;
            while (li < d.intVal) {
              let lTy = (d.extPtr as i32*)[li];
              localTypes.writeByte(wasmValType(lTy));
              li += 1;
            }
          }
        } else if (d.intVal > paramCount && d.extPtr != 0) {
          let li = paramCount;
          while (li < d.intVal) {
            let lTy = (d.extPtr as i32*)[li];
            localTypes.writeByte(wasmValType(lTy));
            li += 1;
          }
        }
        let nextLoc = effMaxLoc;
        let scLoc = nextLoc;
        localTypes.writeByte(0x7f); // scratch i32
        nextLoc += 1;
        if (getSanitizeOverflow() != 0) {
          localTypes.writeByte(0x7f); // scratch2 i32 for overflow sanitizer
          nextLoc += 1;
        }
        let pcLoc = -1;
        if (usesPcFlag) {
          pcLoc = nextLoc;
          localTypes.writeByte(0x7f); // cfg pc i32
          nextLoc += 1;
        }
        let rmwPtrLoc = -1;
        let rmw32Loc = -1;
        let rmw64Loc = -1;
        if (usesRmwFlag) {
          rmwPtrLoc = nextLoc;
          rmw32Loc = nextLoc + 1;
          rmw64Loc = nextLoc + 4;
          localTypes.writeByte(0x7f); // rmw ptr i32
          localTypes.writeByte(0x7f); // rmw val32 i32
          localTypes.writeByte(0x7f); // rmw old32 i32
          localTypes.writeByte(0x7f); // rmw des32 i32
          localTypes.writeByte(0x7e); // rmw val64 i64
          localTypes.writeByte(0x7e); // rmw old64 i64
          localTypes.writeByte(0x7e); // rmw des64 i64
          nextLoc += 7;
        }
        let savedSpLoc = -1;
        if (needsSpSaveFlag) {
          savedSpLoc = nextLoc;
          localTypes.writeByte(0x7f); // savedSp i32
          nextLoc += 1;
        }
        let stackSzLoc = -1;
        if (usesStackSzFlag) {
          stackSzLoc = nextLoc;
          localTypes.writeByte(0x7f); // stackSz i32
          nextLoc += 1;
        }
        let mvTmp0Loc = -1;
        let mvTmp1Loc = -1;
        if (usesMvCall) {
          mvTmp0Loc = nextLoc;
          mvTmp1Loc = nextLoc + 1;
          localTypes.writeByte(0x7f); // mvTmp0 i32
          localTypes.writeByte(0x7f); // mvTmp1 i32
          nextLoc += 2;
        }
        if (sroaCount > 0) {
          for (let si = paramCount; si < sroaMaxLoc; si += 1) {
            if (sroaState[si] == 1) {
              sroaLoc0[si] = nextLoc;
              localTypes.writeByte(wasmValType(sroaTy0[si]));
              nextLoc += 1;
              if (sroaFieldCnt[si] == 2) {
                sroaLoc1[si] = nextLoc;
                localTypes.writeByte(wasmValType(sroaTy1[si]));
                nextLoc += 1;
              } else {
                sroaLoc1[si] = -1;
              }
            }
          }
        }

        let ltLen = localTypes.len as i32;
        let ltData = localTypes.data;
        if (gcNative != 0 && checkCtx != null && d.intVal > paramCount && d.extPtr != 0) {
          emitU32(bodyBuf, ltLen);
          let userLocCount = d.intVal - paramCount;
          let gi = 0;
          while (gi < ltLen) {
            emitU32(bodyBuf, 1);
            let lGcIdx = -1;
            if (gi < userLocCount) {
              let lTy = (d.extPtr as i32*)[paramCount + gi];
              let uL = unwrapNullable(lTy);
              if (isStructId(uL)) {
                let lsc = checkCtx.firstStruct;
                while (lsc != 0) {
                  let lsi = lsc as StructInfo;
                  if (lsi.id == uL - TY_STRUCT_BASE && lsi.isManaged != 0 && lsi.gcTypeIdx >= 0) {
                    lGcIdx = lsi.gcTypeIdx;
                    break;
                  }
                  lsc = lsi.next;
                }
              }
            }
            if (lGcIdx >= 0) {
              bodyBuf.writeByte(0x63);
              emitI32(bodyBuf, lGcIdx);
            } else {
              bodyBuf.writeByte(ltData[gi] as i32);
            }
            gi += 1;
          }
        } else {
          let runPairCount = 0;
          let rIdx = 0;
          while (rIdx < ltLen) {
            let curTy = ltData[rIdx];
            runPairCount += 1;
            rIdx += 1;
            while (rIdx < ltLen && ltData[rIdx] == curTy) {
              rIdx += 1;
            }
          }
          emitU32(bodyBuf, runPairCount);
          rIdx = 0;
          while (rIdx < ltLen) {
            let curTy = ltData[rIdx];
            let runCount = 1;
            rIdx += 1;
            while (rIdx < ltLen && ltData[rIdx] == curTy) {
              runCount += 1;
              rIdx += 1;
            }
            emitU32(bodyBuf, runCount);
            bodyBuf.writeByte(curTy as i32);
          }
        }
        let localsEnd = bodyBuf.len as i32;

        let fnLineBuf: ByteBuffer? = null;
        if (emitWasmNames) fnLineBuf = new ByteBuffer(64);
        let stPtr = alloc(sizeof(EmitState));
        let st = stPtr as EmitState;
        st.out = bodyBuf;
        st.blockDepth = 0;
        st.scratchLocal = scLoc;
        st.bumpGlobalIdx = globalCount;
        st.allocFnIdx = -1 if d == allocFnNode else allocFnIdx;
        st.scratchAllocFnIdx = -1 if isPoolInternal else scratchAllocFnIdx;
        st.spGlobalIdx = globalCount + 1;
        st.spLimitGlobalIdx = spLimitGlobalIdx;
        st.stackLimit = stackLimit;
        st.stackAllocLimit = stackAllocLimit;
        st.stackAlign = stackAlign;
        st.savedSpLocal = savedSpLoc;
        st.stackSzLocal = stackSzLoc;
        st.stackAllocHelperIdx = stackAllocHelperIdx if useHelper else -1;
        st.retValueSize = d.intVal64 as i32;
        st.retType = d.resolvedType;
        st.needsSpSave = 1 if needsSpSaveFlag else 0;
        st.vtabDataAddrs = (vtabDataAddrs as usize) if hasVtabFn else 0;
        st.totalFns = metaFnCount;
        st.retMultiVal = 1 if isMultiValRet else 0;
        st.multiValFlags = (multiValFlags as usize) if anyMultiVal else 0;
        st.mvTmp0 = mvTmp0Loc;
        st.mvTmp1 = mvTmp1Loc;
        st.sroaCount = sroaCount;
        st.sroaMaxLoc = sroaMaxLoc if sroaCount > 0 else 0;
        st.sroaLoc0 = (sroaLoc0 as usize) if sroaCount > 0 else 0;
        st.sroaLoc1 = (sroaLoc1 as usize) if sroaCount > 0 else 0;
        st.sroaOff0 = (sroaOff0 as usize) if sroaCount > 0 else 0;
        st.sroaOff1 = (sroaOff1 as usize) if sroaCount > 0 else 0;
        st.sroaTy0 = (sroaTy0 as usize) if sroaCount > 0 else 0;
        st.sroaTy1 = (sroaTy1 as usize) if sroaCount > 0 else 0;
        st.lineMapBuf = fnLineBuf;
        st.lastLine = -1;
        st.lastCol = -1;
        st.lineMapCount = 0;
        if (usesRmwFlag) {
          st.hasExplicitRmwLocals = 1;
          st.rmwPtrLocal = rmwPtrLoc;
          st.rmw32BaseLocal = rmw32Loc;
          st.rmw64BaseLocal = rmw64Loc;
        } else {
          st.hasExplicitRmwLocals = 0;
        }
        if (sharedMem && (st.needsSpSave != 0 || isClosureBox)) {
          emitLazyThreadStackInit(bodyBuf, st.spGlobalIdx, spLimitGlobalIdx, stackBase, importCount + 1);
        }
        if (st.needsSpSave != 0) {
          bodyBuf.writeByte(0x23); emitU32(bodyBuf, st.spGlobalIdx);
          bodyBuf.writeByte(0x21); emitU32(bodyBuf, st.savedSpLocal);
        }
        st.pcLocal = pcLoc;
        st.symPtrAddr = symPtrAddr as i32;
        st.symCount = symCount;
        st.propPtrAddr = propPtrAddr as i32;
        st.propCount = propCount;
        st.impCount = importCount;
        st.threadShift = threadImpCount;
        st.spawnFnIdx = importCount if usesSharedThreads else -1;
        st.tidFnIdx = importCount + 1 if usesSharedThreads else -1;
        st.typeCall1Idx = typeCall1Idx;
        st.typeCallRangeIdx = typeCallRangeIdx;
        st.firstStruct = checkCtx?.firstStruct ?? 0;
        st.gcNative = gcNative;
        if (d.extLen > 0) {
          st.emitCfgBody(d.right, d.extLen);
        } else {
          st.emitStmt(d.right);
        }
        if (st.needsSpSave != 0) {
          bodyBuf.writeByte(0x20); emitU32(bodyBuf, st.savedSpLocal);
          bodyBuf.writeByte(0x24); emitU32(bodyBuf, st.spGlobalIdx);
        }
        if (st.retMultiVal != 0) {
          bodyBuf.writeByte(0x41); emitI32(bodyBuf, 0);
          bodyBuf.writeByte(0x41); emitI32(bodyBuf, 0);
        } else {
          switch (d.resolvedType) {
            case TY_F64: { bodyBuf.writeByte(0x44); bodyBuf.writeF64(0.0); break; }
            case TY_F32: { bodyBuf.writeByte(0x43); bodyBuf.writeF32(0.0); break; }
            case TY_I64:
            case TY_U64: { bodyBuf.writeByte(0x42); emitI32(bodyBuf, 0); break; }
            case TY_V128:
            case TY_F32X4:
            case TY_F64X2:
            case TY_I32X4: {
              bodyBuf.writeByte(0xfd);
              emitU32(bodyBuf, 0x0c);
              for (let zi = 0; zi < 16; zi += 1) bodyBuf.writeByte(0);
              break;
            }
            case TY_NEVER: { bodyBuf.writeByte(0x00); break; }
            case TY_VOID: { break; }
            default: { bodyBuf.writeByte(0x41); emitI32(bodyBuf, 0); break; }
          }
        }
        bodyBuf.writeByte(0x0b);

        if (emitWasmNames && localNamesSub != null && nextLoc > 0) {
          let lnPtrs = alloc((nextLoc * 8) as usize) as usize*;
          let lnLens = alloc((nextLoc * 4) as usize) as i32*;
          let lnSeen = alloc(nextLoc as usize) as u8*;
          for (let li = 0; li < nextLoc; li += 1) {
            lnSeen[li] = 0 as u8;
          }
          let lp = d.firstChild;
          while (lp != null) {
            let lIdx = lp.resolvedIdx;
            if (lIdx >= 0 && lIdx < nextLoc && lp.namePtr != 0 && lp.nameLen > 0 && (lnSeen[lIdx] as i32) == 0) {
              lnPtrs[lIdx] = lp.namePtr;
              lnLens[lIdx] = lp.nameLen;
              lnSeen[lIdx] = 1 as u8;
            }
            lp = lp.next;
          }
          collectLocalNames(d.right, lnPtrs, lnLens, lnSeen, d.intVal, 0);
          setSyntheticLocalName(lnPtrs, lnLens, lnSeen, nextLoc, scLoc, "__scratch" as usize, 9);
          setSyntheticLocalName(lnPtrs, lnLens, lnSeen, nextLoc, pcLoc, "__pc" as usize, 4);
          setSyntheticLocalName(lnPtrs, lnLens, lnSeen, nextLoc, savedSpLoc, "__saved_sp" as usize, 10);
          setSyntheticLocalName(lnPtrs, lnLens, lnSeen, nextLoc, stackSzLoc, "__stack_sz" as usize, 10);
          setSyntheticLocalName(lnPtrs, lnLens, lnSeen, nextLoc, mvTmp0Loc, "__mv0" as usize, 5);
          setSyntheticLocalName(lnPtrs, lnLens, lnSeen, nextLoc, mvTmp1Loc, "__mv1" as usize, 5);
          let namedCount = 0;
          for (let li = 0; li < nextLoc; li += 1) {
            if ((lnSeen[li] as i32) != 0) namedCount += 1;
          }
          if (namedCount > 0) {
            emitU32(localNamesSub, wIdx);
            emitU32(localNamesSub, namedCount);
            for (let li = 0; li < nextLoc; li += 1) {
              if ((lnSeen[li] as i32) != 0) {
                emitU32(localNamesSub, li);
                emitName(localNamesSub, lnPtrs[li] as u8*, lnLens[li]);
              }
            }
            localNamesFnCount += 1;
          }
        }
        if (emitWasmNames && lineTableSecBuf != null && fnLineBuf != null && st.lineMapCount > 0) {
          emitU32(lineTableSecBuf, wIdx);
          emitU32(lineTableSecBuf, d.line if d.line > 0 else 0);
          emitU32(lineTableSecBuf, st.lineMapCount);
          lineTableSecBuf.writeBytes(fnLineBuf.data, fnLineBuf.len);
          lineTableFnCount += 1;
        }

        let finalBody = bodyBuf;
        let canTailCall = tailCallFlag && !needsSpSaveFlag && retValSz == 0 && !isMultiValRet && wIdx >= 0 && wIdx < metaFnCount;
        let curTypeIdx = fnTypeIndices[wIdx] if canTailCall else -1;
        if (!emitWasmNames) {
          finalBody = peepholeWasmBody(
            bodyBuf,
            localsEnd,
            peepState,
            canTailCall,
            interner,
            fnTypeIndices,
            curTypeIdx,
            userFnStart,
            userFnEnd
          );
        } else if (canTailCall) {
          applyWasmTailCallsPreservingOffsets(
            bodyBuf,
            localsEnd,
            peepState,
            interner,
            fnTypeIndices,
            curTypeIdx,
            userFnStart,
            userFnEnd
          );
        }
        emitU32(codeSec, finalBody.len);
        codeSec.writeBytes(finalBody.data, finalBody.len);
      }
      d = d.next;
    }
    if (hasStackAllocHelper) {
      let helperBuf = new ByteBuffer(256);
      emitU32(helperBuf, 1); // 1 local run
      emitU32(helperBuf, 1);
      helperBuf.writeByte(0x7f); // local 1: scratch i32
      if (sharedMem) {
        emitLazyThreadStackInit(helperBuf, globalCount + 1, spLimitGlobalIdx, stackBase, importCount + 1);
      }
      let helperSpillFn = scratchAllocFnIdx if scratchAllocFnIdx >= 0 else allocFnIdx;
      emitStackAllocBody(
        helperBuf,
        0,
        1,
        globalCount + 1,
        spLimitGlobalIdx,
        globalCount,
        stackLimit,
        stackAllocLimit,
        stackAlign,
        helperSpillFn,
        true
      );
      helperBuf.writeByte(0x0b);
      emitU32(codeSec, helperBuf.len);
      codeSec.writeBytes(helperBuf.data, helperBuf.len);
      if (emitWasmNames && localNamesSub != null) {
        emitU32(localNamesSub, stackAllocHelperIdx);
        emitU32(localNamesSub, 2);
        emitU32(localNamesSub, 0); emitName(localNamesSub, "size" as u8*, 4);
        emitU32(localNamesSub, 1); emitName(localNamesSub, "__scratch" as u8*, 9);
        localNamesFnCount += 1;
      }
    }
    if (symCount > 0) {
      emitWasmSymGetters(codeSec, symPtrAddr, symCount, propPtrAddr, propCount, annPtrAddr, annCount);
    }
    emitSection(outPtr, 10, codeSec);
  }

  // 11. Data section
  if (totalDataLen > 0) {
    let dataSec = new ByteBuffer(totalDataLen + 32);
    emitU32(dataSec, 1);
    dataSec.writeByte(0x00);
    dataSec.writeByte(0x41);
    emitI32(dataSec, 1024);
    dataSec.writeByte(0x0b);
    emitU32(dataSec, totalDataLen);
    dataSec.writeBytes(dataBuf.data, totalDataLen);
    emitSection(outPtr, 11, dataSec);
  }

  // 0. Custom "name" section (subsection 1: function names, subsection 2: local variable names)
  //    and custom "source_lines" line table, gated on --emit-names / --debug.
  if (emitWasmNames && totalWithThreads > 0) {
    let fnNamesSub = new ByteBuffer(2048);
    emitU32(fnNamesSub, totalWithThreads);
    let nIdx = 0;
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && d.isDeclare()) {
        emitU32(fnNamesSub, nIdx);
        emitName(fnNamesSub, d.namePtr as u8*, d.nameLen);
        nIdx += 1;
      }
      d = d.next;
    }
    if (usesSharedThreads) {
      emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, "host_thread_spawn" as u8*, 17); nIdx += 1;
      emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, "host_thread_id" as u8*, 14); nIdx += 1;
      emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, "host_thread_join" as u8*, 16); nIdx += 1;
    }
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && !d.isDeclare()) {
        emitU32(fnNamesSub, nIdx);
        emitName(fnNamesSub, d.namePtr as u8*, d.nameLen);
        nIdx += 1;
      }
      d = d.next;
    }
    if (hasStackAllocHelper) {
      emitU32(fnNamesSub, nIdx);
      emitName(fnNamesSub, "__ms_stack_alloc" as u8*, 16);
      nIdx += 1;
    }
    if (symCount > 0) {
      for (let si = 0; si < 6; si += 1) {
        emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, "_sym" as u8*, 4); nIdx += 1;
      }
    }
    let nameSec = new ByteBuffer(4096);
    emitName(nameSec, "name" as u8*, 4);
    nameSec.writeByte(0x01); // subsection 1: function names
    emitU32(nameSec, fnNamesSub.len);
    nameSec.writeBytes(fnNamesSub.data, fnNamesSub.len);
    if (localNamesSub != null && localNamesFnCount > 0) {
      let locPayload = new ByteBuffer(localNamesSub.len + 16);
      emitU32(locPayload, localNamesFnCount);
      locPayload.writeBytes(localNamesSub.data, localNamesSub.len);
      nameSec.writeByte(0x02); // subsection 2: local variable names
      emitU32(nameSec, locPayload.len);
      nameSec.writeBytes(locPayload.data, locPayload.len);
    }
    emitSection(outPtr, 0, nameSec);
    if (lineTableSecBuf != null && lineTableFnCount > 0) {
      let srcSec = new ByteBuffer(lineTableSecBuf.len + 32);
      emitName(srcSec, "source_lines" as u8*, 12);
      emitU32(srcSec, 1); // format version 1
      emitU32(srcSec, lineTableFnCount);
      srcSec.writeBytes(lineTableSecBuf.data, lineTableSecBuf.len);
      emitSection(outPtr, 0, srcSec);
    }
  }

  return outPtr;
}

export function emitWasmTier1(prog: AstNode, checkCtx: CheckContext?): ByteBuffer {
  let useWasmGc = 1 if (getMemoryMode() == MEMORY_MODE_GC || getWasmGcNative()) else 0;
  return emitWasmModule(prog, checkCtx, getEmitSharedMemory(), useWasmGc, 0);
}
