// SPDX-License-Identifier: AGPL-3.0-or-later
// Freestanding & Hosted C23 native backend (`emit/c23.ms`).
// Stage-0 compatible: no `?.`, `??`, `threadYield`, `atomicWait32`, `atomicExchange`, `atomicNotify`,
// `sizeof(Generic<T>)`, or `Generic<K,V>.method()`.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { AstNode, NodeKind } from "../ir/ast";
import { getSanitizeOverflow } from "./exprs";
import { CheckContext, FieldInfo, StringLiteralEntry, StructInfo } from "../ir/symbols";
import {
  BUILTIN_ATOMIC_ADD,
  BUILTIN_ATOMIC_AND,
  BUILTIN_ATOMIC_CAS,
  BUILTIN_ATOMIC_LOAD,
  BUILTIN_ATOMIC_MAX,
  BUILTIN_ATOMIC_MIN,
  BUILTIN_ATOMIC_NOTIFY,
  BUILTIN_ATOMIC_OR,
  BUILTIN_ATOMIC_STORE,
  BUILTIN_ATOMIC_SUB,
  BUILTIN_ATOMIC_WAIT,
  BUILTIN_ATOMIC_WAIT64,
  BUILTIN_ATOMIC_XCHG,
  BUILTIN_ATOMIC_XOR,
  BUILTIN_CALL_INDIRECT1,
  BUILTIN_CALL_INDIRECT_RANGE,
  BUILTIN_CALL_PTR,
  BUILTIN_CHANGETYPE,
  BUILTIN_CLI,
  BUILTIN_EMBED_BYTES,
  BUILTIN_F32_ABS,
  BUILTIN_F32_CEIL,
  BUILTIN_F32_COPYSIGN,
  BUILTIN_F32_FLOOR,
  BUILTIN_F32_MAX,
  BUILTIN_F32_MIN,
  BUILTIN_F32_NEAREST,
  BUILTIN_F32_SQRT,
  BUILTIN_F32_TRUNC,
  BUILTIN_F32X4_ABS,
  BUILTIN_F32X4_ADD,
  BUILTIN_F32X4_CEIL,
  BUILTIN_F32X4_DIV,
  BUILTIN_F32X4_EXTRACT,
  BUILTIN_F32X4_FLOOR,
  BUILTIN_F32X4_MAX,
  BUILTIN_F32X4_MIN,
  BUILTIN_F32X4_MUL,
  BUILTIN_F32X4_NEAREST,
  BUILTIN_F32X4_NEG,
  BUILTIN_F32X4_SPLAT,
  BUILTIN_F32X4_SQRT,
  BUILTIN_F32X4_SUB,
  BUILTIN_F32X4_TRUNC,
  BUILTIN_F64_ABS,
  BUILTIN_F64_CEIL,
  BUILTIN_F64_COPYSIGN,
  BUILTIN_F64_FLOOR,
  BUILTIN_F64_MAX,
  BUILTIN_F64_MIN,
  BUILTIN_F64_NEAREST,
  BUILTIN_F64_SQRT,
  BUILTIN_F64_TRUNC,
  BUILTIN_F64X2_ABS,
  BUILTIN_F64X2_ADD,
  BUILTIN_F64X2_CEIL,
  BUILTIN_F64X2_DIV,
  BUILTIN_F64X2_EXTRACT,
  BUILTIN_F64X2_FLOOR,
  BUILTIN_F64X2_MAX,
  BUILTIN_F64X2_MIN,
  BUILTIN_F64X2_MUL,
  BUILTIN_F64X2_NEAREST,
  BUILTIN_F64X2_NEG,
  BUILTIN_F64X2_SPLAT,
  BUILTIN_F64X2_SQRT,
  BUILTIN_F64X2_SUB,
  BUILTIN_F64X2_TRUNC,
  BUILTIN_FENCE,
  BUILTIN_FN_ADDR,
  BUILTIN_HLT,
  BUILTIN_I32X4_ABS,
  BUILTIN_I32X4_ADD,
  BUILTIN_I32X4_AND,
  BUILTIN_I32X4_EXTRACT,
  BUILTIN_I32X4_MAX_S,
  BUILTIN_I32X4_MIN_S,
  BUILTIN_I32X4_MUL,
  BUILTIN_I32X4_NEG,
  BUILTIN_I32X4_OR,
  BUILTIN_I32X4_SPLAT,
  BUILTIN_I32X4_SUB,
  BUILTIN_I32X4_XOR,
  BUILTIN_INB,
  BUILTIN_INL,
  BUILTIN_INT_TRIGGER,
  BUILTIN_INVLPG,
  BUILTIN_INW,
  BUILTIN_IO_BARRIER,
  BUILTIN_LGDT,
  BUILTIN_LIDT,
  BUILTIN_LOAD,
  BUILTIN_LTR,
  BUILTIN_MEM_COPY,
  BUILTIN_MEM_FILL,
  BUILTIN_MEM_GROW,
  BUILTIN_MS_PROP_COUNT,
  BUILTIN_MS_PROP_PTR,
  BUILTIN_MS_SYM_COUNT,
  BUILTIN_MS_SYM_PTR,
  BUILTIN_OUTB,
  BUILTIN_OUTL,
  BUILTIN_OUTW,
  BUILTIN_RDMSR,
  BUILTIN_RDTSC,
  BUILTIN_READ_CR2,
  BUILTIN_READ_CR3,
  BUILTIN_SET_BASEPRI,
  BUILTIN_SIMD_LOAD128,
  BUILTIN_SIMD_STORE128,
  BUILTIN_STACK_ALLOC,
  BUILTIN_STATIC_ASSERT,
  BUILTIN_STI,
  BUILTIN_STORE,
  BUILTIN_SUBGROUP_BALLOT,
  BUILTIN_SYSCALL,
  BUILTIN_TARGET_MODE,
  BUILTIN_THREAD_ID,
  BUILTIN_THREAD_ID_X,
  BUILTIN_THREAD_ID_Y,
  BUILTIN_THREAD_ID_Z,
  BUILTIN_THREAD_JOIN,
  BUILTIN_THREAD_SPAWN,
  BUILTIN_THREAD_YIELD,
  BUILTIN_TRAP,
  BUILTIN_V128_AND,
  BUILTIN_V128_NOT,
  BUILTIN_V128_OR,
  BUILTIN_V128_XOR,
  BUILTIN_VOLATILE_LOAD,
  BUILTIN_VOLATILE_STORE,
  BUILTIN_WORKGROUP_LOAD_F32,
  BUILTIN_WORKGROUP_STORE_F32,
  BUILTIN_WRMSR,
  BUILTIN_WRITE_CR3,
  arrayElemType,
  isArrayType,
  isPtrType,
  isSimdVecType,
  isStructId,
  ptrElemType,
  TY_BOOL,
  TY_F32,
  TY_F32X4,
  TY_F64,
  TY_F64X2,
  TY_I16,
  TY_I32,
  TY_I32X4,
  TY_I64,
  TY_I8,
  TY_NEVER,
  TY_NULL,
  TY_STRUCT_BASE,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_V128,
  TY_VOID,
  unwrapNullable,
} from "../ir/types";
import {
  TK_AMP,
  TK_AMPEQ,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_CARETEQ,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSEQ,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PERCENTEQ,
  TK_PIPE,
  TK_PIPEEQ,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_SLASHEQ,
  TK_STAR,
  TK_STAREQ,
  TK_TILDE,
} from "../parse/tokens";
import { getStackAlignment, getStackAllocLimit } from "../passes/alloc-config";
import { atomicElemTypeS0, findValueStructSize, nodeInt64Val } from "./encode";
import { getEmitBoundsCheck } from "./exprs";
import { emitSymData, SymbolicDataOutput } from "./symbolic";

const MAX_C23_LOOP_FRAMES: i32 = 64;

class C23State {
  out: ByteBuffer;
  prog: AstNode;
  ctx: CheckContext;
  fnNodes: usize; // AstNode* array indexed by resolvedIdx
  fnCount: i32;
  globNodes: usize; // AstNode* array indexed by globalIdx
  globCount: i32;
  vtabDataAddrs: usize; // i32*
  allocFnIdx: i32;
  scratchAllocFnIdx: i32;
  isPoolInternal: i32;
  stackAlign: i32;
  stackAllocLimit: i32;
  stackLimit: i32;
  checkBounds: i32;
  symPtrAddr: i32;
  symCount: i32;
  propPtrAddr: i32;
  propCount: i32;
  annPtrAddr: i32;
  annCount: i32;
  curFnIdx: i32;
  curRetType: i32;
  curRetValSize: i32;
  curUsesSpSave: i32;
  curMaxLoc: i32;
  curLocalTypes: usize; // i32*
  tmpCounter: i32;
  labelCounter: i32;
  indent: i32;
  loopLabelPtr: usize;
  loopLabelLen: usize;
  loopBreakId: usize;
  loopContId: usize;
  loopCount: i32;

  constructor(out: ByteBuffer, prog: AstNode, ctx: CheckContext) {
    this.out = out;
    this.prog = prog;
    this.ctx = ctx;
    this.fnNodes = 0;
    this.fnCount = 0;
    this.globNodes = 0;
    this.globCount = 0;
    this.vtabDataAddrs = 0;
    this.allocFnIdx = -1;
    this.scratchAllocFnIdx = -1;
    this.isPoolInternal = 0;
    this.stackAlign = 8;
    this.stackAllocLimit = 4096;
    this.stackLimit = 327680;
    this.checkBounds = 1;
    this.symPtrAddr = 0;
    this.symCount = 0;
    this.propPtrAddr = 0;
    this.propCount = 0;
    this.annPtrAddr = 0;
    this.annCount = 0;
    this.curFnIdx = -1;
    this.curRetType = TY_VOID;
    this.curRetValSize = 0;
    this.curUsesSpSave = 0;
    this.curMaxLoc = 0;
    this.curLocalTypes = 0;
    this.tmpCounter = 0;
    this.labelCounter = 0;
    this.indent = 0;
    this.loopLabelPtr = alloc((MAX_C23_LOOP_FRAMES as usize) * 8);
    this.loopLabelLen = alloc((MAX_C23_LOOP_FRAMES * 4) as usize);
    this.loopBreakId = alloc((MAX_C23_LOOP_FRAMES * 4) as usize);
    this.loopContId = alloc((MAX_C23_LOOP_FRAMES * 4) as usize);
    this.loopCount = 0;
  }

  nextTmp(): i32 {
    let id = this.tmpCounter;
    this.tmpCounter = id + 1;
    return id;
  }

  nextLabel(): i32 {
    let id = this.labelCounter;
    this.labelCounter = id + 1;
    return id;
  }

  pushLoop(labelPtr: usize, labelLen: i32, brkId: i32, contId: i32): void {
    if (this.loopCount < MAX_C23_LOOP_FRAMES) {
      let idx = this.loopCount;
      (this.loopLabelPtr as usize*)[idx] = labelPtr;
      (this.loopLabelLen as i32*)[idx] = labelLen;
      (this.loopBreakId as i32*)[idx] = brkId;
      (this.loopContId as i32*)[idx] = contId;
    }
    this.loopCount += 1;
  }

  popLoop(): void {
    if (this.loopCount > 0) this.loopCount -= 1;
  }

  findLoopBreak(labelPtr: usize, labelLen: i32): i32 {
    let top = this.loopCount if this.loopCount < MAX_C23_LOOP_FRAMES else MAX_C23_LOOP_FRAMES;
    if (labelLen > 0) {
      let i = top - 1;
      while (i >= 0) {
        let fLen = (this.loopLabelLen as i32*)[i];
        let fPtr = (this.loopLabelPtr as usize*)[i];
        if (fLen == labelLen && fPtr != 0 && bytesSliceEqual(fPtr, fLen, labelPtr, labelLen)) {
          return (this.loopBreakId as i32*)[i];
        }
        i -= 1;
      }
    }
    if (top > 0) return (this.loopBreakId as i32*)[top - 1];
    return -1;
  }

  findLoopCont(labelPtr: usize, labelLen: i32): i32 {
    let top = this.loopCount if this.loopCount < MAX_C23_LOOP_FRAMES else MAX_C23_LOOP_FRAMES;
    if (labelLen > 0) {
      let i = top - 1;
      while (i >= 0) {
        let fLen = (this.loopLabelLen as i32*)[i];
        let fPtr = (this.loopLabelPtr as usize*)[i];
        if (fLen == labelLen && fPtr != 0 && bytesSliceEqual(fPtr, fLen, labelPtr, labelLen)) {
          return (this.loopContId as i32*)[i];
        }
        i -= 1;
      }
    }
    if (top > 0) return (this.loopContId as i32*)[top - 1];
    return -1;
  }

  w(s: u8*): void {
    this.out.writeString(s);
  }

  wb(ch: i32): void {
    this.out.writeByte(ch);
  }

  wi(v: i32): void {
    this.out.writeDecimalI32(v);
  }

  wu(v: u32): void {
    this.out.writeDecimalU64(v as u64);
  }

  wi64(v: i64): void {
    this.out.writeDecimalI64(v);
  }

  wu64(v: u64): void {
    this.out.writeDecimalU64(v);
  }

  nl(): void {
    this.out.writeByte(10);
  }

  ind(): void {
    let i = 0;
    while (i < this.indent) {
      this.out.writeByte(32);
      this.out.writeByte(32);
      i += 1;
    }
  }

  writeSanitized(ptr: usize, len: i32): void {
    if (ptr == 0 || len <= 0) {
      this.w("anon" as u8*);
      return;
    }
    let src = ptr as u8*;
    let i = 0;
    while (i < len) {
      let c = src[i] as i32;
      let isAlpha = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
      let isDigit = c >= 48 && c <= 57;
      if (isAlpha || isDigit || c == 95) {
        this.wb(c);
      } else {
        this.wb(95); // '_'
      }
      i += 1;
    }
  }

  writeFnName(fnIdx: i32): void {
    this.w("msf_" as u8*);
    this.wi(fnIdx);
    this.wb(95);
    if (fnIdx >= 0 && fnIdx < this.fnCount) {
      let np = (this.fnNodes as usize*)[fnIdx];
      if (np != 0) {
        let fnNode = np as AstNode;
        this.writeSanitized(fnNode.namePtr, fnNode.nameLen);
        return;
      }
    }
    this.w("fn" as u8*);
  }

  writeGlobName(gIdx: i32): void {
    this.w("msg_" as u8*);
    this.wi(gIdx);
    this.wb(95);
    if (gIdx >= 0 && gIdx < this.globCount) {
      let np = (this.globNodes as usize*)[gIdx];
      if (np != 0) {
        let gNode = np as AstNode;
        this.writeSanitized(gNode.namePtr, gNode.nameLen);
        return;
      }
    }
    this.w("g" as u8*);
  }

  writeLocalName(idx: i32): void {
    this.w("msl_" as u8*);
    this.wi(idx);
  }

  writeHexU64(v: u64): void {
    this.w("0x" as u8*);
    let hi = ((v >> (32 as u64)) & (0xffffffff as u64)) as i32;
    let lo = (v & (0xffffffff as u64)) as i32;
    this.out.writeHexU32(hi, 8);
    this.out.writeHexU32(lo, 8);
    this.w("ULL" as u8*);
  }

  writeHexU32Lit(v: u32): void {
    this.w("0x" as u8*);
    this.out.writeHexU32(v as i32, 8);
    this.w("u" as u8*);
  }

  writeF64Lit(val: f64): void {
    let tmp = alloc(8);
    (tmp as f64*)[0] = val;
    let bits = (tmp as u64*)[0];
    this.w("ms_f64_from_bits(" as u8*);
    this.writeHexU64(bits);
    this.wb(41);
  }

  writeF32Lit(val: f64): void {
    let tmp = alloc(4);
    (tmp as f32*)[0] = val as f32;
    let bits = (tmp as u32*)[0];
    this.w("ms_f32_from_bits(" as u8*);
    this.writeHexU32Lit(bits);
    this.wb(41);
  }

  writeI32Lit(val: i32): void {
    if (val == (-2147483647 - 1)) {
      this.w("INT32_MIN" as u8*);
      return;
    }
    this.wb(40);
    this.wi(val);
    this.wb(41);
  }

  writeI64Lit(val: i64): void {
    if (val == ((-9223372036854775807 as i64) - (1 as i64))) {
      this.w("INT64_MIN" as u8*);
      return;
    }
    this.wb(40);
    this.wi64(val);
    this.w("LL)" as u8*);
  }

  writeU64Lit(val: u64): void {
    this.wb(40);
    this.wu64(val);
    this.w("ULL)" as u8*);
  }

  getLocalType(idx: i32): i32 {
    if (this.curLocalTypes != 0 && idx >= 0 && idx < this.curMaxLoc) {
      return (this.curLocalTypes as i32*)[idx];
    }
    return TY_I32;
  }

  getGlobalType(gIdx: i32): i32 {
    if (gIdx >= 0 && gIdx < this.globCount) {
      let np = (this.globNodes as usize*)[gIdx];
      if (np != 0) return (np as AstNode).resolvedType;
    }
    return TY_I32;
  }
}

function isUnsigned32Ty(ty: i32): bool {
  return (
    ty == TY_U32 ||
    ty == TY_USIZE ||
    ty == TY_U8 ||
    ty == TY_U16 ||
    ty == TY_NULL ||
    isPtrType(ty) ||
    isStructId(ty)
  );
}

function isSigned32OrBoolTy(ty: i32): bool {
  return ty == TY_I32 || ty == TY_I8 || ty == TY_I16 || ty == TY_BOOL;
}

function isUnsigned32ForShift(ty: i32): bool {
  return ty == TY_U32 || ty == TY_USIZE || ty == TY_U8 || ty == TY_U16 || ty == TY_BOOL;
}

function cTypeStr(ty: i32): u8* {
  switch (ty) {
    case TY_VOID:
    case TY_NEVER:
      return "void" as u8*;
    case TY_F64:
      return "double" as u8*;
    case TY_F32:
      return "float" as u8*;
    case TY_I64:
      return "int64_t" as u8*;
    case TY_U64:
      return "uint64_t" as u8*;
    case TY_V128:
      return "ms_v128" as u8*;
    case TY_F32X4:
      return "ms_f32x4" as u8*;
    case TY_F64X2:
      return "ms_f64x2" as u8*;
    case TY_I32X4:
      return "ms_i32x4" as u8*;
    case TY_I32:
    case TY_I8:
    case TY_I16:
    case TY_BOOL:
      return "int32_t" as u8*;
    default:
      return "uint32_t" as u8*;
  }
}

function cZeroExpr(ty: i32): u8* {
  switch (ty) {
    case TY_F64:
      return "0.0" as u8*;
    case TY_F32:
      return "0.0f" as u8*;
    case TY_I64:
      return "0LL" as u8*;
    case TY_U64:
      return "0ULL" as u8*;
    case TY_V128:
      return "(ms_v128){0}" as u8*;
    case TY_F32X4:
      return "(ms_f32x4){0}" as u8*;
    case TY_F64X2:
      return "(ms_f64x2){0}" as u8*;
    case TY_I32X4:
      return "(ms_i32x4){0}" as u8*;
    default:
      return "0" as u8*;
  }
}

function vecCanonName(ty: i32): u8* {
  switch (ty) {
    case TY_F32X4:
      return "f32x4" as u8*;
    case TY_F64X2:
      return "f64x2" as u8*;
    case TY_I32X4:
      return "i32x4" as u8*;
    default:
      return "v128" as u8*;
  }
}

function svContainsC23(hay: StringView, needle: StringView): bool {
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

function isPoolInternalFnC23(d: AstNode, allocFnNode: AstNode?): bool {
  let dName = d.nameView();
  if (allocFnNode != null && d == allocFnNode) return true;
  return (
    d.hasName(StringView.fromCString("scratchAlloc" as usize)) ||
    d.hasName(StringView.fromCString("scratchAllocPool" as usize)) ||
    d.hasName(StringView.fromCString("scratchAllocPoolUninit" as usize)) ||
    d.hasName(StringView.fromCString("scratchAllocUninit" as usize)) ||
    d.hasName(StringView.fromCString("allocUninit" as usize)) ||
    dName.endsWith(StringView.fromCString("poolAllocSlow" as usize)) ||
    dName.endsWith(StringView.fromCString("poolCreate" as usize)) ||
    dName.endsWith(StringView.fromCString("getScratchPool" as usize))
  );
}

function writeI32LEC23(b: ByteBuffer, val: i32): void {
  b.writeByte(val & 0xff);
  b.writeByte((val >> 8) & 0xff);
  b.writeByte((val >> 16) & 0xff);
  b.writeByte((val >> 24) & 0xff);
}

function collectVtableDataC23(
  node: AstNode?,
  vtabDataAddrs: i32*,
  totalFns: i32,
  dataBuf: ByteBuffer,
  depth: i32
): void {
  if (node == null || depth > 512) return;
  let k = node.kind;
  if (k == NodeKind.Call && node.resolvedIdx >= 0) {
    let ci = node.resolvedIdx;
    if (ci >= 0 && ci < totalFns && vtabDataAddrs[ci] == -1) {
      while ((dataBuf.len & 3) != 0) dataBuf.writeByte(0);
      let vtAddr = 1024 + (dataBuf.len as i32);
      vtabDataAddrs[ci] = vtAddr;
      let arg = node.firstChild;
      if (arg == null) {
        writeI32LEC23(dataBuf, 0);
      } else {
        while (arg != null) {
          if (arg.kind == NodeKind.Call && arg.resolvedIdx == BUILTIN_FN_ADDR) {
            writeI32LEC23(dataBuf, arg.intVal);
          } else {
            writeI32LEC23(dataBuf, 0);
          }
          arg = arg.next;
        }
      }
      return;
    }
  }
  collectVtableDataC23(node.left, vtabDataAddrs, totalFns, dataBuf, depth + 1);
  collectVtableDataC23(node.right, vtabDataAddrs, totalFns, dataBuf, depth + 1);
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    collectVtableDataC23(node.extra, vtabDataAddrs, totalFns, dataBuf, depth + 1);
  }
  let c = node.firstChild;
  while (c != null) {
    collectVtableDataC23(c, vtabDataAddrs, totalFns, dataBuf, depth + 1);
    c = c.next;
  }
}

function getExternModName(d: AstNode, outLen: i32*): usize {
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
      outLen[0] = an.extLen;
      return an.extPtr;
    }
    an = an.next;
  }
  outLen[0] = 3;
  return "env" as usize;
}

function matchStr(ptr: usize, len: i32, lit: u8*): bool {
  let i = 0;
  let s = ptr as u8*;
  while (lit[i] != 0u8) {
    if (i >= len || s[i] != lit[i]) return false;
    i += 1;
  }
  return i == len;
}

function fnUsesStackC23(node: AstNode?, fnRetValFlags: u8*, totalFns: i32, depth: i32): bool {
  if (node == null) return false;
  if (depth > 512) return true;
  let k = node.kind;
  if (k == NodeKind.Call) {
    let idx = node.resolvedIdx;
    if (idx == BUILTIN_STACK_ALLOC || idx == BUILTIN_CALL_INDIRECT1 || idx == BUILTIN_CALL_INDIRECT_RANGE) return true;
    if (idx >= 0 && idx < totalFns && (fnRetValFlags[idx] as i32) != 0) return true;
  } else if (k == NodeKind.Let) {
    if (node.right == null && node.intVal > 0) return true;
  } else if (k == NodeKind.RecordLit && node.op == 1) {
    return true;
  }
  if (fnUsesStackC23(node.left, fnRetValFlags, totalFns, depth + 1)) return true;
  if (fnUsesStackC23(node.right, fnRetValFlags, totalFns, depth + 1)) return true;
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    if (fnUsesStackC23(node.extra, fnRetValFlags, totalFns, depth + 1)) return true;
  }
  let c = node.firstChild;
  while (c != null) {
    if (fnUsesStackC23(c, fnRetValFlags, totalFns, depth + 1)) return true;
    c = c.next;
  }
  return false;
}

function usesThreadsC23(node: AstNode?, depth: i32): bool {
  if (node == null || depth > 512) return false;
  let k = node.kind;
  if (k == NodeKind.Call && node.resolvedIdx == BUILTIN_THREAD_SPAWN) return true;
  if (usesThreadsC23(node.left, depth + 1)) return true;
  if (usesThreadsC23(node.right, depth + 1)) return true;
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    if (usesThreadsC23(node.extra, depth + 1)) return true;
  }
  let c = node.firstChild;
  while (c != null) {
    if (usesThreadsC23(c, depth + 1)) return true;
    c = c.next;
  }
  return false;
}

function emitRuntimePreamble(
  st: C23State,
  totalDataLen: i32,
  stackBase: i32,
  stackLimit: i32,
  bumpStart: i32,
  minPages: i32,
  stackAlign: i32,
  stackAllocLimit: i32
): void {
  st.w("/* Generated by ModelScript C23 backend */\n" as u8*);
  st.w("#ifndef MS_FREESTANDING\n#ifndef _POSIX_C_SOURCE\n#define _POSIX_C_SOURCE 200809L\n#endif\n#ifndef _DEFAULT_SOURCE\n#define _DEFAULT_SOURCE\n#endif\n#endif\n" as u8*);
  st.w("#include <stdint.h>\n#include <stdbool.h>\n#include <stddef.h>\n" as u8*);
  st.w("#if defined(__clang__)\n#define MS_ASSUME(c) __builtin_assume(c)\n#elif defined(__GNUC__)\n#define MS_ASSUME(c) do { if (!(c)) __builtin_unreachable(); } while (0)\n#else\n#define MS_ASSUME(c) ((void)0)\n#endif\n" as u8*);
  st.w("#if defined(__clang__) || defined(__GNUC__)\n#define MS_LIKELY(x) __builtin_expect(!!(x), 1)\n#define MS_UNLIKELY(x) __builtin_expect(!!(x), 0)\n#else\n#define MS_LIKELY(x) (x)\n#define MS_UNLIKELY(x) (x)\n#endif\n#define MS_RESTRICT restrict\n\n" as u8*);
  if (getSanitizeOverflow() != 0) {
    st.w("static inline int32_t ms_checked_add_i32(int32_t a, int32_t b) { int32_t r; if (__builtin_add_overflow(a, b, &r)) __builtin_trap(); return r; }\n" as u8*);
    st.w("static inline int32_t ms_checked_sub_i32(int32_t a, int32_t b) { int32_t r; if (__builtin_sub_overflow(a, b, &r)) __builtin_trap(); return r; }\n" as u8*);
    st.w("static inline int32_t ms_checked_mul_i32(int32_t a, int32_t b) { int32_t r; if (__builtin_mul_overflow(a, b, &r)) __builtin_trap(); return r; }\n\n" as u8*);
  }
  st.w("#ifndef MS_STATIC_MEM_PAGES\n#define MS_STATIC_MEM_PAGES 32u\n#endif\n" as u8*);
  st.w("#define MS_DATA_INIT_LEN " as u8*); st.wi(totalDataLen); st.w("u\n" as u8*);
  st.w("#define MS_STACK_BASE " as u8*); st.wi(stackBase); st.w("u\n" as u8*);
  st.w("#define MS_STACK_LIMIT " as u8*); st.wi(stackLimit); st.w("u\n" as u8*);
  st.w("#define MS_BUMP_START " as u8*); st.wi(bumpStart); st.w("u\n" as u8*);
  st.w("#define MS_MIN_PAGES " as u8*); st.wi(minPages); st.w("u\n" as u8*);
  st.w("#define MS_STACK_ALIGN " as u8*); st.wi(stackAlign); st.w("u\n" as u8*);
  st.w("#define MS_STACK_ALLOC_LIMIT " as u8*); st.wi(stackAllocLimit); st.w("u\n" as u8*);
  st.w("#define MS_WORKER_STACK_SIZE 65536u\n" as u8*);
  st.w("#define MS_MAX_WORKERS 32u\n\n" as u8*);

  st.w("typedef uint8_t  ms_v128  __attribute__((vector_size(16)));\n" as u8*);
  st.w("typedef float    ms_f32x4 __attribute__((vector_size(16)));\n" as u8*);
  st.w("typedef double   ms_f64x2 __attribute__((vector_size(16)));\n" as u8*);
  st.w("typedef int32_t  ms_i32x4 __attribute__((vector_size(16)));\n" as u8*);
  st.w("typedef uint32_t ms_u32x4 __attribute__((vector_size(16)));\n\n" as u8*);

  st.w("#ifdef MS_FREESTANDING\n" as u8*);
  st.w("static inline void ms_mem_copy_raw(void *dst, const void *src, size_t n) {\n" as u8*);
  st.w("  uint8_t *d = (uint8_t *)dst; const uint8_t *s = (const uint8_t *)src;\n" as u8*);
  st.w("  if (d == s || n == 0u) return;\n" as u8*);
  st.w("  if (d < s) { for (size_t i = 0u; i < n; i++) d[i] = s[i]; }\n" as u8*);
  st.w("  else { for (size_t i = n; i > 0u; i--) d[i - 1u] = s[i - 1u]; }\n" as u8*);
  st.w("}\n" as u8*);
  st.w("static inline void ms_mem_fill_raw(void *dst, uint8_t val, size_t n) {\n" as u8*);
  st.w("  uint8_t *d = (uint8_t *)dst; for (size_t i = 0u; i < n; i++) d[i] = val;\n" as u8*);
  st.w("}\n" as u8*);
  st.w("static inline void ms_mem_zero_raw(void *dst, size_t n) { ms_mem_fill_raw(dst, 0u, n); }\n" as u8*);
  st.w("typedef union { uint64_t u; double d; } ms_f64_bits_u;\n" as u8*);
  st.w("typedef union { uint32_t u; float f; } ms_f32_bits_u;\n" as u8*);
  st.w("typedef union { ms_v128 v; ms_f32x4 f4; ms_f64x2 d2; ms_i32x4 i4; ms_u32x4 u4; } ms_v128_cast_u;\n" as u8*);
  st.w("static inline double ms_f64_from_bits(uint64_t b) { ms_f64_bits_u x; x.u = b; return x.d; }\n" as u8*);
  st.w("static inline uint64_t ms_f64_to_bits(double d) { ms_f64_bits_u x; x.d = d; return x.u; }\n" as u8*);
  st.w("static inline float ms_f32_from_bits(uint32_t b) { ms_f32_bits_u x; x.u = b; return x.f; }\n" as u8*);
  st.w("static inline uint32_t ms_f32_to_bits(float f) { ms_f32_bits_u x; x.f = f; return x.u; }\n" as u8*);
  st.w("static inline ms_v128  ms_v128_from_v128(ms_v128 v)   { return v; }\n" as u8*);
  st.w("static inline ms_v128  ms_v128_from_f32x4(ms_f32x4 v) { ms_v128_cast_u x; x.f4 = v; return x.v; }\n" as u8*);
  st.w("static inline ms_v128  ms_v128_from_f64x2(ms_f64x2 v) { ms_v128_cast_u x; x.d2 = v; return x.v; }\n" as u8*);
  st.w("static inline ms_v128  ms_v128_from_i32x4(ms_i32x4 v) { ms_v128_cast_u x; x.i4 = v; return x.v; }\n" as u8*);
  st.w("static inline ms_f32x4 ms_f32x4_from_v128(ms_v128 v)  { ms_v128_cast_u x; x.v = v; return x.f4; }\n" as u8*);
  st.w("static inline ms_f64x2 ms_f64x2_from_v128(ms_v128 v)  { ms_v128_cast_u x; x.v = v; return x.d2; }\n" as u8*);
  st.w("static inline ms_i32x4 ms_i32x4_from_v128(ms_v128 v)  { ms_v128_cast_u x; x.v = v; return x.i4; }\n" as u8*);
  st.w("#else\n" as u8*);
  st.w("static inline void ms_mem_copy_raw(void *dst, const void *src, size_t n) { if (n) __builtin_memmove(dst, src, n); }\n" as u8*);
  st.w("static inline void ms_mem_fill_raw(void *dst, uint8_t val, size_t n) { if (n) __builtin_memset(dst, val, n); }\n" as u8*);
  st.w("static inline void ms_mem_zero_raw(void *dst, size_t n) { if (n) __builtin_memset(dst, 0, n); }\n" as u8*);
  st.w("static inline double ms_f64_from_bits(uint64_t b) { double d; __builtin_memcpy(&d, &b, 8u); return d; }\n" as u8*);
  st.w("static inline uint64_t ms_f64_to_bits(double d) { uint64_t b; __builtin_memcpy(&b, &d, 8u); return b; }\n" as u8*);
  st.w("static inline float ms_f32_from_bits(uint32_t b) { float f; __builtin_memcpy(&f, &b, 4u); return f; }\n" as u8*);
  st.w("static inline uint32_t ms_f32_to_bits(float f) { uint32_t b; __builtin_memcpy(&b, &f, 4u); return b; }\n" as u8*);
  st.w("static inline ms_v128  ms_v128_from_v128(ms_v128 v)   { return v; }\n" as u8*);
  st.w("static inline ms_v128  ms_v128_from_f32x4(ms_f32x4 v) { ms_v128 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  st.w("static inline ms_v128  ms_v128_from_f64x2(ms_f64x2 v) { ms_v128 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  st.w("static inline ms_v128  ms_v128_from_i32x4(ms_i32x4 v) { ms_v128 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  st.w("static inline ms_f32x4 ms_f32x4_from_v128(ms_v128 v)  { ms_f32x4 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  st.w("static inline ms_f64x2 ms_f64x2_from_v128(ms_v128 v)  { ms_f64x2 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  st.w("static inline ms_i32x4 ms_i32x4_from_v128(ms_v128 v)  { ms_i32x4 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  st.w("#endif\n\n" as u8*);

  st.w("#ifdef MS_FREESTANDING\n" as u8*);
  st.w("static _Alignas(16) uint8_t __ms_static_mem[MS_STATIC_MEM_PAGES * 65536u];\n" as u8*);
  st.w("static uint8_t *__ms_mem = __ms_static_mem;\n" as u8*);
  st.w("static uint32_t __ms_mem_pages = MS_STATIC_MEM_PAGES;\n" as u8*);
  st.w("static uint32_t __ms_mem_cap_pages = MS_STATIC_MEM_PAGES;\n" as u8*);
  st.w("static inline __attribute__((noreturn, cold)) void __ms_trap(void) { __builtin_trap(); }\n" as u8*);
  st.w("static inline void __ms_ensure_mem(void) { __ms_mem = __ms_static_mem; }\n" as u8*);
  st.w("static inline int32_t ms_memory_grow(int32_t delta) {\n" as u8*);
  st.w("  uint32_t prev = __ms_mem_pages;\n" as u8*);
  st.w("  if (delta == 0) return (int32_t)prev;\n" as u8*);
  st.w("  if (delta < 0) return -1;\n" as u8*);
  st.w("  uint32_t ud = (uint32_t)delta;\n" as u8*);
  st.w("  if (ud > __ms_mem_cap_pages - prev) return -1;\n" as u8*);
  st.w("  __ms_mem_pages = prev + ud; return (int32_t)prev;\n" as u8*);
  st.w("}\n" as u8*);
  st.w("static inline void ms_mem_copy(uint32_t dst, uint32_t src, uint32_t len) { ms_mem_copy_raw(__ms_mem + dst, __ms_mem + src, (size_t)len); }\n" as u8*);
  st.w("static inline void ms_mem_fill(uint32_t dst, int32_t val, uint32_t len) { ms_mem_fill_raw(__ms_mem + dst, (uint8_t)val, (size_t)len); }\n" as u8*);
  st.w("static inline void ms_mem_zero(uint32_t dst, uint32_t len) { ms_mem_zero_raw(__ms_mem + dst, (size_t)len); }\n" as u8*);
  st.w("static inline uint8_t  ms_volatile_load_u8(uint32_t addr)  { return *(volatile uint8_t  *)(uintptr_t)addr; }\n" as u8*);
  st.w("static inline uint16_t ms_volatile_load_u16(uint32_t addr) { return *(volatile uint16_t *)(uintptr_t)addr; }\n" as u8*);
  st.w("static inline uint32_t ms_volatile_load_u32(uint32_t addr) { return *(volatile uint32_t *)(uintptr_t)addr; }\n" as u8*);
  st.w("static inline uint64_t ms_volatile_load_u64(uint32_t addr) { return *(volatile uint64_t *)(uintptr_t)addr; }\n" as u8*);
  st.w("static inline void ms_volatile_store_u8(uint32_t addr, uint8_t v)   { *(volatile uint8_t  *)(uintptr_t)addr = v; }\n" as u8*);
  st.w("static inline void ms_volatile_store_u16(uint32_t addr, uint16_t v) { *(volatile uint16_t *)(uintptr_t)addr = v; }\n" as u8*);
  st.w("static inline void ms_volatile_store_u32(uint32_t addr, uint32_t v) { *(volatile uint32_t *)(uintptr_t)addr = v; }\n" as u8*);
  st.w("static inline void ms_volatile_store_u64(uint32_t addr, uint64_t v) { *(volatile uint64_t *)(uintptr_t)addr = v; }\n" as u8*);
  st.w("static inline double ms_f64_abs(double x) { return ms_f64_from_bits(ms_f64_to_bits(x) & 0x7fffffffffffffffULL); }\n" as u8*);
  st.w("static inline float  ms_f32_abs(float x)  { return ms_f32_from_bits(ms_f32_to_bits(x) & 0x7fffffffu); }\n" as u8*);
  st.w("static inline double ms_f64_copysign(double x, double y) { return ms_f64_from_bits((ms_f64_to_bits(x) & 0x7fffffffffffffffULL) | (ms_f64_to_bits(y) & 0x8000000000000000ULL)); }\n" as u8*);
  st.w("static inline float  ms_f32_copysign(float x, float y)   { return ms_f32_from_bits((ms_f32_to_bits(x) & 0x7fffffffu) | (ms_f32_to_bits(y) & 0x80000000u)); }\n" as u8*);
  st.w("static inline double ms_f64_trunc(double x) {\n" as u8*);
  st.w("  uint64_t u = ms_f64_to_bits(x); int exp = (int)((u >> 52) & 0x7ffu) - 1023;\n" as u8*);
  st.w("  if (exp < 0) return ms_f64_from_bits(u & 0x8000000000000000ULL);\n" as u8*);
  st.w("  if (exp >= 52) return x;\n" as u8*);
  st.w("  return ms_f64_from_bits(u & ~((1ULL << (52 - exp)) - 1ULL));\n}\n" as u8*);
  st.w("static inline float ms_f32_trunc(float x) {\n" as u8*);
  st.w("  uint32_t u = ms_f32_to_bits(x); int exp = (int)((u >> 23) & 0xffu) - 127;\n" as u8*);
  st.w("  if (exp < 0) return ms_f32_from_bits(u & 0x80000000u);\n" as u8*);
  st.w("  if (exp >= 23) return x;\n" as u8*);
  st.w("  return ms_f32_from_bits(u & ~((1u << (23 - exp)) - 1u));\n}\n" as u8*);
  st.w("static inline double ms_f64_floor(double x) { double t = ms_f64_trunc(x); return (x < t) ? (t - 1.0) : t; }\n" as u8*);
  st.w("static inline float  ms_f32_floor(float x)  { float t = ms_f32_trunc(x);  return (x < t) ? (t - 1.0f) : t; }\n" as u8*);
  st.w("static inline double ms_f64_ceil(double x)  { double t = ms_f64_trunc(x); return (x > t) ? (t + 1.0) : t; }\n" as u8*);
  st.w("static inline float  ms_f32_ceil(float x)   { float t = ms_f32_trunc(x);  return (x > t) ? (t + 1.0f) : t; }\n" as u8*);
  st.w("static inline double ms_f64_nearest(double x) {\n" as u8*);
  st.w("  double ax = ms_f64_abs(x); if (!(ax < 4503599627370496.0)) return x;\n" as u8*);
  st.w("  return ms_f64_copysign((ax + 4503599627370496.0) - 4503599627370496.0, x);\n}\n" as u8*);
  st.w("static inline float ms_f32_nearest(float x) {\n" as u8*);
  st.w("  float ax = ms_f32_abs(x); if (!(ax < 8388608.0f)) return x;\n" as u8*);
  st.w("  return ms_f32_copysign((ax + 8388608.0f) - 8388608.0f, x);\n}\n" as u8*);
  st.w("static inline double ms_f64_sqrt(double x) {\n" as u8*);
  st.w("#if defined(__x86_64__) || defined(_M_X64)\n  double r; __asm__(\"sqrtsd %1, %0\" : \"=x\"(r) : \"x\"(x)); return r;\n" as u8*);
  st.w("#elif defined(__aarch64__)\n  double r; __asm__(\"fsqrt %d0, %d1\" : \"=w\"(r) : \"w\"(x)); return r;\n" as u8*);
  st.w("#else\n  if (x != x || x < 0.0) return ms_f64_from_bits(0x7ff8000000000000ULL);\n" as u8*);
  st.w("  if (x == 0.0 || x == ms_f64_from_bits(0x7ff0000000000000ULL)) return x;\n" as u8*);
  st.w("  double g = x > 1.0 ? x : 1.0; for (int i = 0; i < 64; i++) g = 0.5 * (g + x / g); return g;\n#endif\n}\n" as u8*);
  st.w("static inline float ms_f32_sqrt(float x) {\n" as u8*);
  st.w("#if defined(__x86_64__) || defined(_M_X64)\n  float r; __asm__(\"sqrtss %1, %0\" : \"=x\"(r) : \"x\"(x)); return r;\n" as u8*);
  st.w("#elif defined(__aarch64__)\n  float r; __asm__(\"fsqrt %s0, %s1\" : \"=w\"(r) : \"w\"(x)); return r;\n" as u8*);
  st.w("#else\n  if (x != x || x < 0.0f) return ms_f32_from_bits(0x7fc00000u);\n" as u8*);
  st.w("  if (x == 0.0f || x == ms_f32_from_bits(0x7f800000u)) return x;\n" as u8*);
  st.w("  float g = x > 1.0f ? x : 1.0f; for (int i = 0; i < 32; i++) g = 0.5f * (g + x / g); return g;\n#endif\n}\n" as u8*);

  st.w("static inline int32_t ms_net_tcp_connect(uint32_t ip, int32_t port) { (void)ip; (void)port; return -52; }\n" as u8*);
  st.w("static inline int32_t ms_net_tcp_bind(uint32_t ip, int32_t port, int32_t backlog) { (void)ip; (void)port; (void)backlog; return -52; }\n" as u8*);
  st.w("static inline int32_t ms_net_local_port(int32_t fd) { (void)fd; return -52; }\n" as u8*);
  st.w("static inline int32_t ms_net_udp_bind(uint32_t ip, int32_t port) { (void)ip; (void)port; return -52; }\n" as u8*);
  st.w("static inline int32_t ms_net_udp_send_to(int32_t fd, uint32_t ptr, uint32_t len, uint32_t ip, int32_t port) { (void)fd; (void)ptr; (void)len; (void)ip; (void)port; return -52; }\n" as u8*);
  st.w("static inline int32_t ms_net_udp_recv_from(int32_t fd, uint32_t ptr, uint32_t len, uint32_t out_ip_ptr, uint32_t out_port_ptr) { (void)fd; (void)ptr; (void)len; (void)out_ip_ptr; (void)out_port_ptr; return -52; }\n" as u8*);
  st.w("#else\n" as u8*);
  st.w("#include <stdlib.h>\n#include <stdio.h>\n#include <string.h>\n#include <math.h>\n" as u8*);
  st.w("#include <unistd.h>\n#include <fcntl.h>\n#include <dirent.h>\n#include <time.h>\n#include <errno.h>\n#include <sys/stat.h>\n#include <sys/random.h>\n" as u8*);
  st.w("#include <pthread.h>\n#include <sched.h>\n#include <sys/socket.h>\n#include <netinet/in.h>\n#include <arpa/inet.h>\n" as u8*);
  st.w("#if defined(__unix__) || defined(__APPLE__)\n#include <sys/mman.h>\n" as u8*);
  st.w("#ifdef MAP_NORESERVE\n#define MS_MAP_NORESERVE MAP_NORESERVE\n#else\n#define MS_MAP_NORESERVE 0\n#endif\n" as u8*);
  st.w("#ifdef MAP_ANONYMOUS\n#define MS_MAP_ANON MAP_ANONYMOUS\n#elif defined(MAP_ANON)\n#define MS_MAP_ANON MAP_ANON\n#else\n#define MS_MAP_ANON 0\n#endif\n#endif\n" as u8*);
  st.w("extern char **environ;\n" as u8*);
  st.w("static pthread_mutex_t __ms_mem_mu = PTHREAD_MUTEX_INITIALIZER;\n" as u8*);
  st.w("static uint8_t *__ms_mem = NULL;\nstatic uint32_t __ms_mem_pages = 0u;\nstatic bool __ms_mem_is_mmap = false;\nstatic int __ms_argc = 0;\nstatic char **__ms_argv = NULL;\n" as u8*);
  st.w("static inline __attribute__((noreturn, cold)) void __ms_trap(void) { abort(); }\n" as u8*);
  st.w("static inline void __ms_ensure_mem(void) {\n" as u8*);
  st.w("  if (__ms_mem != NULL) return;\n" as u8*);
  st.w("  uint32_t init_pages = (MS_MIN_PAGES > 32u) ? MS_MIN_PAGES : 32u;\n" as u8*);
  st.w("#if (defined(__unix__) || defined(__APPLE__)) && (SIZE_MAX >= 4294967296ULL)\n" as u8*);
  st.w("  if (MS_MAP_ANON != 0) {\n" as u8*);
  st.w("    void *m = mmap(NULL, (size_t)4294967296ULL, PROT_READ | PROT_WRITE, MAP_PRIVATE | MS_MAP_ANON | MS_MAP_NORESERVE, -1, 0);\n" as u8*);
  st.w("    if (m != MAP_FAILED) { __ms_mem = (uint8_t *)m; __ms_mem_pages = init_pages; __ms_mem_is_mmap = true; return; }\n" as u8*);
  st.w("  }\n#endif\n" as u8*);
  st.w("  __ms_mem = (uint8_t *)calloc((size_t)init_pages, 65536u);\n" as u8*);
  st.w("  if (__ms_mem == NULL) abort();\n  __ms_mem_pages = init_pages;\n  __ms_mem_is_mmap = false;\n}\n" as u8*);
  st.w("static inline int32_t ms_memory_grow(int32_t delta) {\n" as u8*);
  st.w("  __ms_ensure_mem(); pthread_mutex_lock(&__ms_mem_mu);\n" as u8*);
  st.w("  uint32_t prev = __ms_mem_pages;\n" as u8*);
  st.w("  if (delta == 0) { pthread_mutex_unlock(&__ms_mem_mu); return (int32_t)prev; }\n" as u8*);
  st.w("  if (delta < 0) { pthread_mutex_unlock(&__ms_mem_mu); return -1; }\n" as u8*);
  st.w("  uint32_t ud = (uint32_t)delta; if (ud > 65536u - prev) { pthread_mutex_unlock(&__ms_mem_mu); return -1; }\n" as u8*);
  st.w("  uint32_t next = prev + ud;\n" as u8*);
  st.w("  if (__ms_mem_is_mmap) { __ms_mem_pages = next; pthread_mutex_unlock(&__ms_mem_mu); return (int32_t)prev; }\n" as u8*);
  st.w("  uint8_t *nm = (uint8_t *)realloc(__ms_mem, (size_t)next * 65536u);\n" as u8*);
  st.w("  if (nm == NULL) { pthread_mutex_unlock(&__ms_mem_mu); return -1; }\n" as u8*);
  st.w("  memset(nm + (size_t)prev * 65536u, 0, (size_t)ud * 65536u);\n" as u8*);
  st.w("  __ms_mem = nm; __ms_mem_pages = next; pthread_mutex_unlock(&__ms_mem_mu); return (int32_t)prev;\n}\n" as u8*);
  st.w("static inline void ms_mem_copy(uint32_t dst, uint32_t src, uint32_t len) { if (len) __builtin_memmove(__ms_mem + dst, __ms_mem + src, (size_t)len); }\n" as u8*);
  st.w("static inline void ms_mem_fill(uint32_t dst, int32_t val, uint32_t len) { if (len) __builtin_memset(__ms_mem + dst, val, (size_t)len); }\n" as u8*);
  st.w("static inline void ms_mem_zero(uint32_t dst, uint32_t len) { if (len) __builtin_memset(__ms_mem + dst, 0, (size_t)len); }\n" as u8*);
  st.w("static inline uint8_t  ms_volatile_load_u8(uint32_t addr)  { return *(volatile uint8_t  *)(__ms_mem + addr); }\n" as u8*);
  st.w("static inline uint16_t ms_volatile_load_u16(uint32_t addr) { return *(volatile uint16_t *)(__ms_mem + addr); }\n" as u8*);
  st.w("static inline uint32_t ms_volatile_load_u32(uint32_t addr) { return *(volatile uint32_t *)(__ms_mem + addr); }\n" as u8*);
  st.w("static inline uint64_t ms_volatile_load_u64(uint32_t addr) { return *(volatile uint64_t *)(__ms_mem + addr); }\n" as u8*);
  st.w("static inline void ms_volatile_store_u8(uint32_t addr, uint8_t v)   { *(volatile uint8_t  *)(__ms_mem + addr) = v; }\n" as u8*);
  st.w("static inline void ms_volatile_store_u16(uint32_t addr, uint16_t v) { *(volatile uint16_t *)(__ms_mem + addr) = v; }\n" as u8*);
  st.w("static inline void ms_volatile_store_u32(uint32_t addr, uint32_t v) { *(volatile uint32_t *)(__ms_mem + addr) = v; }\n" as u8*);
  st.w("static inline void ms_volatile_store_u64(uint32_t addr, uint64_t v) { *(volatile uint64_t *)(__ms_mem + addr) = v; }\n" as u8*);
  st.w("static inline double ms_f64_sqrt(double x) { return sqrt(x); }\n" as u8*);
  st.w("static inline double ms_f64_floor(double x) { return floor(x); }\n" as u8*);
  st.w("static inline double ms_f64_ceil(double x) { return ceil(x); }\n" as u8*);
  st.w("static inline double ms_f64_trunc(double x) { return trunc(x); }\n" as u8*);
  st.w("static inline double ms_f64_nearest(double x) { return rint(x); }\n" as u8*);
  st.w("static inline double ms_f64_abs(double x) { return fabs(x); }\n" as u8*);
  st.w("static inline double ms_f64_copysign(double x, double y) { return copysign(x, y); }\n" as u8*);
  st.w("static inline float  ms_f32_sqrt(float x) { return sqrtf(x); }\n" as u8*);
  st.w("static inline float  ms_f32_floor(float x) { return floorf(x); }\n" as u8*);
  st.w("static inline float  ms_f32_ceil(float x) { return ceilf(x); }\n" as u8*);
  st.w("static inline float  ms_f32_trunc(float x) { return truncf(x); }\n" as u8*);
  st.w("static inline float  ms_f32_nearest(float x) { return rintf(x); }\n" as u8*);
  st.w("static inline float  ms_f32_abs(float x) { return fabsf(x); }\n" as u8*);
  st.w("static inline float  ms_f32_copysign(float x, float y) { return copysignf(x, y); }\n" as u8*);

  st.w("static inline int32_t ms_errno_to_wasi(int e) {\n" as u8*);
  st.w("  switch (e) {\n" as u8*);
  st.w("    case 0: return 0;\n    case EACCES: return 2;\n    case EAGAIN: return 6;\n    case EBADF: return 8;\n" as u8*);
  st.w("    case ECONNREFUSED: return 14;\n    case ECONNRESET: return 15;\n    case EEXIST: return 20;\n" as u8*);
  st.w("    case EINVAL: return 28;\n    case EIO: return 29;\n    case EISDIR: return 31;\n    case ENOENT: return 44;\n" as u8*);
  st.w("    case ENOSYS: return 52;\n    case ENOTDIR: return 54;\n    case ENOTEMPTY: return 55;\n" as u8*);
  st.w("    case EPERM: return 63;\n    case EPIPE: return 64;\n    case ETIMEDOUT: return 73;\n    default: return 29;\n  }\n}\n" as u8*);
  st.w("static inline int ms_wasi_dirfd(int32_t dirfd) { return (dirfd == 3) ? AT_FDCWD : (int)dirfd; }\n" as u8*);
  st.w("typedef struct { char *name; uint8_t dtype; } ms_dirent_item;\n" as u8*);
  st.w("static int ms_dirent_cmp(const void *a, const void *b) { return strcmp(((const ms_dirent_item *)a)->name, ((const ms_dirent_item *)b)->name); }\n" as u8*);
  st.w("static inline int32_t ms_wasi_fd_write(int32_t fd, uint32_t iovs, int32_t iovs_len, uint32_t nwritten) {\n" as u8*);
  st.w("  size_t total = 0u;\n" as u8*);
  st.w("  for (int32_t i = 0; i < iovs_len; i++) {\n" as u8*);
  st.w("    uint32_t ptr = 0u, len = 0u;\n" as u8*);
  st.w("    memcpy(&ptr, __ms_mem + iovs + (uint32_t)(i * 8), 4u);\n" as u8*);
  st.w("    memcpy(&len, __ms_mem + iovs + (uint32_t)(i * 8 + 4), 4u);\n" as u8*);
  st.w("    ssize_t n = write(fd, __ms_mem + ptr, (size_t)len);\n" as u8*);
  st.w("    if (n < 0) return ms_errno_to_wasi(errno);\n    total += (size_t)n;\n  }\n" as u8*);
  st.w("  uint32_t nw = (uint32_t)total; memcpy(__ms_mem + nwritten, &nw, 4u); return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_fd_read(int32_t fd, uint32_t iovs, int32_t iovs_len, uint32_t nread) {\n" as u8*);
  st.w("  size_t total = 0u;\n" as u8*);
  st.w("  for (int32_t i = 0; i < iovs_len; i++) {\n" as u8*);
  st.w("    uint32_t ptr = 0u, len = 0u;\n" as u8*);
  st.w("    memcpy(&ptr, __ms_mem + iovs + (uint32_t)(i * 8), 4u);\n" as u8*);
  st.w("    memcpy(&len, __ms_mem + iovs + (uint32_t)(i * 8 + 4), 4u);\n" as u8*);
  st.w("    ssize_t n = read(fd, __ms_mem + ptr, (size_t)len);\n" as u8*);
  st.w("    if (n < 0) return ms_errno_to_wasi(errno);\n    total += (size_t)n;\n    if ((size_t)n < (size_t)len) break;\n  }\n" as u8*);
  st.w("  uint32_t nr = (uint32_t)total; memcpy(__ms_mem + nread, &nr, 4u); return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_fd_close(int32_t fd) { return close(fd) < 0 ? ms_errno_to_wasi(errno) : 0; }\n" as u8*);
  st.w("static inline int32_t ms_wasi_fd_seek(int32_t fd, int64_t off, int32_t wh, uint32_t out_ptr) {\n" as u8*);
  st.w("  int pw = (wh == 0) ? SEEK_SET : ((wh == 1) ? SEEK_CUR : ((wh == 2) ? SEEK_END : -1));\n" as u8*);
  st.w("  if (pw < 0) return 28;\n" as u8*);
  st.w("  off_t r = lseek(fd, (off_t)off, pw);\n" as u8*);
  st.w("  if (r < 0) return ms_errno_to_wasi(errno);\n" as u8*);
  st.w("  uint64_t pos = (uint64_t)r; memcpy(__ms_mem + out_ptr, &pos, 8u); return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_fd_readdir(int32_t fd, uint32_t bp, int32_t blen, int64_t cookie, uint32_t out_used) {\n" as u8*);
  st.w("  if (blen < 0 || cookie < 0) return 28;\n" as u8*);
  st.w("  int dfd = dup(fd); if (dfd < 0) return ms_errno_to_wasi(errno);\n" as u8*);
  st.w("  DIR *dir = fdopendir(dfd); if (!dir) { int e = errno; close(dfd); return ms_errno_to_wasi(e); }\n" as u8*);
  st.w("  rewinddir(dir);\n" as u8*);
  st.w("  ms_dirent_item *items = NULL; size_t cnt = 0u, cap = 0u; struct dirent *de;\n" as u8*);
  st.w("  while ((de = readdir(dir)) != NULL) {\n" as u8*);
  st.w("    if (strcmp(de->d_name, \".\") == 0 || strcmp(de->d_name, \"..\") == 0) continue;\n" as u8*);
  st.w("    if (cnt == cap) {\n" as u8*);
  st.w("      size_t ncap = cap ? cap * 2u : 16u;\n" as u8*);
  st.w("      ms_dirent_item *ni = (ms_dirent_item *)realloc(items, ncap * sizeof(ms_dirent_item));\n" as u8*);
  st.w("      if (!ni) { for (size_t k = 0u; k < cnt; k++) free(items[k].name); free(items); closedir(dir); return 29; }\n" as u8*);
  st.w("      items = ni; cap = ncap;\n    }\n" as u8*);
  st.w("    size_t nlen = strlen(de->d_name);\n" as u8*);
  st.w("    char *nm = (char *)malloc(nlen + 1u);\n" as u8*);
  st.w("    if (!nm) { for (size_t k = 0u; k < cnt; k++) free(items[k].name); free(items); closedir(dir); return 29; }\n" as u8*);
  st.w("    memcpy(nm, de->d_name, nlen + 1u);\n" as u8*);
  st.w("    uint8_t dt = 4u;\n" as u8*);
  st.w("    if (de->d_type == DT_DIR) dt = 3u;\n" as u8*);
  st.w("    else if (de->d_type == DT_REG) dt = 4u;\n" as u8*);
  st.w("    else { struct stat st; if (fstatat(fd, de->d_name, &st, AT_SYMLINK_NOFOLLOW) == 0 && S_ISDIR(st.st_mode)) dt = 3u; }\n" as u8*);
  st.w("    items[cnt].name = nm; items[cnt].dtype = dt; cnt++;\n  }\n" as u8*);
  st.w("  if (cnt > 1u) qsort(items, cnt, sizeof(ms_dirent_item), ms_dirent_cmp);\n" as u8*);
  st.w("  size_t used = 0u, bcap = (size_t)blen;\n" as u8*);
  st.w("  for (size_t i = (size_t)cookie; i < cnt; i++) {\n" as u8*);
  st.w("    uint32_t nlen = (uint32_t)strlen(items[i].name);\n" as u8*);
  st.w("    size_t rec = 24u + (size_t)nlen; if (used + rec > bcap) break;\n" as u8*);
  st.w("    uint64_t next = (uint64_t)(i + 1u), ino = 0ULL;\n" as u8*);
  st.w("    memcpy(__ms_mem + bp + used, &next, 8u);\n" as u8*);
  st.w("    memcpy(__ms_mem + bp + used + 8u, &ino, 8u);\n" as u8*);
  st.w("    memcpy(__ms_mem + bp + used + 16u, &nlen, 4u);\n" as u8*);
  st.w("    __ms_mem[bp + used + 20u] = items[i].dtype;\n" as u8*);
  st.w("    __ms_mem[bp + used + 21u] = 0u; __ms_mem[bp + used + 22u] = 0u; __ms_mem[bp + used + 23u] = 0u;\n" as u8*);
  st.w("    memcpy(__ms_mem + bp + used + 24u, items[i].name, (size_t)nlen);\n" as u8*);
  st.w("    used += rec;\n  }\n" as u8*);
  st.w("  for (size_t k = 0u; k < cnt; k++) free(items[k].name);\n" as u8*);
  st.w("  free(items); closedir(dir);\n" as u8*);
  st.w("  uint32_t u32 = (uint32_t)used; memcpy(__ms_mem + out_used, &u32, 4u); return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_path_open(int32_t dirfd, int32_t dirflags, uint32_t path_ptr, int32_t path_len, int32_t oflags, int64_t rb, int64_t ri, int32_t fdflags, uint32_t out_fd) {\n" as u8*);
  st.w("  (void)dirflags; (void)ri;\n  if (path_len < 0 || path_len > 4096) return 28;\n" as u8*);
  st.w("  char pbuf[4097]; memcpy(pbuf, __ms_mem + path_ptr, (size_t)path_len); pbuf[path_len] = 0;\n" as u8*);
  st.w("  int pf = ((rb & 2) && (rb & 64)) ? O_RDWR : ((rb & 64) ? O_WRONLY : O_RDONLY);\n" as u8*);
  st.w("  if (oflags & 1) pf |= O_CREAT; if (oflags & 8) pf |= O_TRUNC; if (oflags & 2) pf |= O_DIRECTORY; if (fdflags & 1) pf |= O_APPEND;\n" as u8*);
  st.w("  int fd = openat(ms_wasi_dirfd(dirfd), pbuf, pf, 0644); if (fd < 0) return ms_errno_to_wasi(errno);\n" as u8*);
  st.w("  int32_t fdi = (int32_t)fd; memcpy(__ms_mem + out_fd, &fdi, 4u); return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_path_filestat_get(int32_t dirfd, int32_t flags, uint32_t path_ptr, int32_t path_len, uint32_t out_ptr) {\n" as u8*);
  st.w("  if (path_len < 0 || path_len > 4096) return 28;\n" as u8*);
  st.w("  char pbuf[4097]; memcpy(pbuf, __ms_mem + path_ptr, (size_t)path_len); pbuf[path_len] = 0;\n" as u8*);
  st.w("  struct stat st; int af = (flags & 1) ? 0 : AT_SYMLINK_NOFOLLOW;\n" as u8*);
  st.w("  if (fstatat(ms_wasi_dirfd(dirfd), pbuf, &st, af) < 0) return ms_errno_to_wasi(errno);\n" as u8*);
  st.w("  memset(__ms_mem + out_ptr, 0, 64u);\n" as u8*);
  st.w("  __ms_mem[out_ptr + 16u] = S_ISDIR(st.st_mode) ? 3u : (S_ISREG(st.st_mode) ? 4u : 0u);\n" as u8*);
  st.w("  uint64_t sz = (uint64_t)st.st_size; memcpy(__ms_mem + out_ptr + 32u, &sz, 8u); return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_path_unlink_file(int32_t dirfd, uint32_t path_ptr, int32_t path_len) {\n" as u8*);
  st.w("  if (path_len < 0 || path_len > 4096) return 28;\n" as u8*);
  st.w("  char pbuf[4097]; memcpy(pbuf, __ms_mem + path_ptr, (size_t)path_len); pbuf[path_len] = 0;\n" as u8*);
  st.w("  return unlinkat(ms_wasi_dirfd(dirfd), pbuf, 0) < 0 ? ms_errno_to_wasi(errno) : 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_path_create_directory(int32_t dirfd, uint32_t path_ptr, int32_t path_len) {\n" as u8*);
  st.w("  if (path_len < 0 || path_len > 4096) return 28;\n" as u8*);
  st.w("  char pbuf[4097]; memcpy(pbuf, __ms_mem + path_ptr, (size_t)path_len); pbuf[path_len] = 0;\n" as u8*);
  st.w("  return mkdirat(ms_wasi_dirfd(dirfd), pbuf, 0755) < 0 ? ms_errno_to_wasi(errno) : 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_path_remove_directory(int32_t dirfd, uint32_t path_ptr, int32_t path_len) {\n" as u8*);
  st.w("  if (path_len < 0 || path_len > 4096) return 28;\n" as u8*);
  st.w("  char pbuf[4097]; memcpy(pbuf, __ms_mem + path_ptr, (size_t)path_len); pbuf[path_len] = 0;\n" as u8*);
  st.w("  return unlinkat(ms_wasi_dirfd(dirfd), pbuf, AT_REMOVEDIR) < 0 ? ms_errno_to_wasi(errno) : 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_environ_sizes_get(uint32_t cp, uint32_t szp) {\n" as u8*);
  st.w("  uint32_t cnt = 0u, sz = 0u;\n" as u8*);
  st.w("  if (environ != NULL) { while (environ[cnt] != NULL) { sz += (uint32_t)strlen(environ[cnt]) + 1u; cnt++; } }\n" as u8*);
  st.w("  memcpy(__ms_mem + cp, &cnt, 4u); memcpy(__ms_mem + szp, &sz, 4u); return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_environ_get(uint32_t ep, uint32_t bufp) {\n" as u8*);
  st.w("  uint32_t off = bufp;\n" as u8*);
  st.w("  if (environ != NULL) {\n" as u8*);
  st.w("    for (uint32_t i = 0u; environ[i] != NULL; i++) {\n" as u8*);
  st.w("      memcpy(__ms_mem + ep + i * 4u, &off, 4u);\n" as u8*);
  st.w("      size_t n = strlen(environ[i]) + 1u; memcpy(__ms_mem + off, environ[i], n); off += (uint32_t)n;\n" as u8*);
  st.w("    }\n  }\n  return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_args_sizes_get(uint32_t acp, uint32_t szp) {\n" as u8*);
  st.w("  uint32_t ac = (uint32_t)(__ms_argc > 0 ? __ms_argc : 0), sz = 0u;\n" as u8*);
  st.w("  for (int i = 0; i < __ms_argc; i++) if (__ms_argv && __ms_argv[i]) sz += (uint32_t)strlen(__ms_argv[i]) + 1u;\n" as u8*);
  st.w("  memcpy(__ms_mem + acp, &ac, 4u); memcpy(__ms_mem + szp, &sz, 4u); return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_args_get(uint32_t avp, uint32_t bufp) {\n" as u8*);
  st.w("  uint32_t off = bufp;\n" as u8*);
  st.w("  for (int i = 0; i < __ms_argc; i++) {\n" as u8*);
  st.w("    memcpy(__ms_mem + avp + (uint32_t)(i * 4), &off, 4u);\n" as u8*);
  st.w("    const char *s = (__ms_argv && __ms_argv[i]) ? __ms_argv[i] : \"\";\n" as u8*);
  st.w("    size_t n = strlen(s) + 1u; memcpy(__ms_mem + off, s, n); off += (uint32_t)n;\n  }\n  return 0;\n}\n" as u8*);
  st.w("static inline void ms_wasi_proc_exit(int32_t code) { exit(code); }\n" as u8*);
  st.w("static inline int32_t ms_wasi_clock_time_get(int32_t cid, int64_t prec, uint32_t out_ptr) {\n" as u8*);
  st.w("  (void)prec; struct timespec ts;\n" as u8*);
  st.w("  if (clock_gettime(cid == 0 ? CLOCK_REALTIME : CLOCK_MONOTONIC, &ts) < 0) return ms_errno_to_wasi(errno);\n" as u8*);
  st.w("  uint64_t ns = (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;\n" as u8*);
  st.w("  memcpy(__ms_mem + out_ptr, &ns, 8u); return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_random_get(uint32_t bp, int32_t len) {\n" as u8*);
  st.w("  if (len <= 0) return 0; size_t done = 0u;\n" as u8*);
  st.w("  while (done < (size_t)len) { ssize_t n = getrandom(__ms_mem + bp + done, (size_t)len - done, 0); if (n < 0) return ms_errno_to_wasi(errno); done += (size_t)n; }\n" as u8*);
  st.w("  return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_libc_read(int32_t fd, uint32_t buf, int32_t cnt) { return (int32_t)read(fd, __ms_mem + buf, (size_t)cnt); }\n" as u8*);
  st.w("static inline int32_t ms_libc_write(int32_t fd, uint32_t buf, int32_t cnt) { return (int32_t)write(fd, __ms_mem + buf, (size_t)cnt); }\n" as u8*);
  st.w("static inline int32_t ms_libc_close(int32_t fd) { return (int32_t)close(fd); }\n" as u8*);
  st.w("static inline int32_t ms_libc_open(uint32_t path, int32_t flags, int32_t mode) { return (int32_t)open((const char *)(__ms_mem + path), flags, mode); }\n" as u8*);
  st.w("static inline int64_t ms_libc_lseek(int32_t fd, int64_t off, int32_t wh) { return (int64_t)lseek(fd, (off_t)off, wh); }\n" as u8*);
  st.w("static inline int32_t ms_libc_unlink(uint32_t path) { return (int32_t)unlink((const char *)(__ms_mem + path)); }\n" as u8*);
  st.w("static inline int32_t ms_libc_mkdir(uint32_t path, int32_t mode) { return (int32_t)mkdir((const char *)(__ms_mem + path), (mode_t)mode); }\n" as u8*);
  st.w("static inline int32_t ms_libc_rmdir(uint32_t path) { return (int32_t)rmdir((const char *)(__ms_mem + path)); }\n" as u8*);
  st.w("static inline void ms_libc_exit(int32_t code) { _exit(code); }\n" as u8*);
  st.w("static inline int32_t ms_libc_clock_gettime(int32_t cid, uint32_t tsp) {\n" as u8*);
  st.w("  struct timespec ts; int r = clock_gettime((clockid_t)cid, &ts);\n" as u8*);
  st.w("  if (r == 0) { int64_t s = ts.tv_sec, ns = ts.tv_nsec; memcpy(__ms_mem + tsp, &s, 8u); memcpy(__ms_mem + tsp + 8u, &ns, 8u); }\n" as u8*);
  st.w("  return (int32_t)r;\n}\n" as u8*);
  st.w("static inline int32_t ms_libc_getrandom(uint32_t buf, int32_t len, uint32_t fl) { return (int32_t)getrandom(__ms_mem + buf, (size_t)len, fl); }\n" as u8*);
  st.w("static inline int32_t ms_wasi_sock_accept(int32_t fd, int32_t flags, uint32_t out_fd) {\n" as u8*);
  st.w("  (void)flags; int nfd = accept(fd, NULL, NULL);\n" as u8*);
  st.w("  if (nfd < 0) return ms_errno_to_wasi(errno);\n" as u8*);
  st.w("  int32_t fdi = (int32_t)nfd; memcpy(__ms_mem + out_fd, &fdi, 4u); return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_sock_recv(int32_t fd, uint32_t iovs, int32_t iovs_len, int32_t ri_flags, uint32_t nread, uint32_t ro_flags) {\n" as u8*);
  st.w("  int pflags = 0; if (ri_flags & 1) pflags |= MSG_PEEK; if (ri_flags & 2) pflags |= MSG_WAITALL;\n" as u8*);
  st.w("  size_t total = 0u;\n" as u8*);
  st.w("  for (int32_t i = 0; i < iovs_len; i++) {\n" as u8*);
  st.w("    uint32_t ptr = 0u, len = 0u;\n" as u8*);
  st.w("    memcpy(&ptr, __ms_mem + iovs + (uint32_t)(i * 8), 4u);\n" as u8*);
  st.w("    memcpy(&len, __ms_mem + iovs + (uint32_t)(i * 8 + 4), 4u);\n" as u8*);
  st.w("    ssize_t n = recv(fd, __ms_mem + ptr, (size_t)len, pflags);\n" as u8*);
  st.w("    if (n < 0) return ms_errno_to_wasi(errno);\n    total += (size_t)n;\n    if ((size_t)n < (size_t)len) break;\n  }\n" as u8*);
  st.w("  uint32_t nr = (uint32_t)total; memcpy(__ms_mem + nread, &nr, 4u);\n" as u8*);
  st.w("  if (ro_flags != 0u) { uint16_t ro = 0u; memcpy(__ms_mem + ro_flags, &ro, 2u); }\n" as u8*);
  st.w("  return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_sock_send(int32_t fd, uint32_t iovs, int32_t iovs_len, int32_t si_flags, uint32_t nwritten) {\n" as u8*);
  st.w("  (void)si_flags; size_t total = 0u;\n" as u8*);
  st.w("  for (int32_t i = 0; i < iovs_len; i++) {\n" as u8*);
  st.w("    uint32_t ptr = 0u, len = 0u;\n" as u8*);
  st.w("    memcpy(&ptr, __ms_mem + iovs + (uint32_t)(i * 8), 4u);\n" as u8*);
  st.w("    memcpy(&len, __ms_mem + iovs + (uint32_t)(i * 8 + 4), 4u);\n" as u8*);
  st.w("    ssize_t n = send(fd, __ms_mem + ptr, (size_t)len, 0);\n" as u8*);
  st.w("    if (n < 0) return ms_errno_to_wasi(errno);\n    total += (size_t)n;\n    if ((size_t)n < (size_t)len) break;\n  }\n" as u8*);
  st.w("  uint32_t nw = (uint32_t)total; memcpy(__ms_mem + nwritten, &nw, 4u); return 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_wasi_sock_shutdown(int32_t fd, int32_t how) {\n" as u8*);
  st.w("  int ph = (how == 1) ? SHUT_RD : ((how == 2) ? SHUT_WR : ((how == 3) ? SHUT_RDWR : -1));\n" as u8*);
  st.w("  if (ph < 0) return 28;\n" as u8*);
  st.w("  return shutdown(fd, ph) < 0 ? ms_errno_to_wasi(errno) : 0;\n}\n" as u8*);
  st.w("static inline int32_t ms_libc_accept(int32_t fd, uint32_t addr, uint32_t addrlen) {\n" as u8*);
  st.w("  struct sockaddr *sa = (addr != 0u) ? (struct sockaddr *)(__ms_mem + addr) : NULL;\n" as u8*);
  st.w("  socklen_t slen = 0u; socklen_t *slp = NULL;\n" as u8*);
  st.w("  if (addrlen != 0u) { uint32_t l32 = 0u; memcpy(&l32, __ms_mem + addrlen, 4u); slen = (socklen_t)l32; slp = &slen; }\n" as u8*);
  st.w("  int r = accept(fd, sa, slp);\n" as u8*);
  st.w("  if (r >= 0 && addrlen != 0u) { uint32_t l32 = (uint32_t)slen; memcpy(__ms_mem + addrlen, &l32, 4u); }\n" as u8*);
  st.w("  return (int32_t)r;\n}\n" as u8*);
  st.w("static inline int32_t ms_libc_recv(int32_t fd, uint32_t buf, int32_t len, int32_t flags) { return (int32_t)recv(fd, __ms_mem + buf, (size_t)len, flags); }\n" as u8*);
  st.w("static inline int32_t ms_libc_send(int32_t fd, uint32_t buf, int32_t len, int32_t flags) { return (int32_t)send(fd, __ms_mem + buf, (size_t)len, flags); }\n" as u8*);
  st.w("static inline int32_t ms_libc_shutdown(int32_t fd, int32_t how) { return (int32_t)shutdown(fd, how); }\n" as u8*);
  st.w("static inline int32_t ms_net_tcp_connect(uint32_t ip, int32_t port) {\n" as u8*);
  st.w("  if (port < 0 || port > 65535) return -28;\n" as u8*);
  st.w("  int fd = socket(AF_INET, SOCK_STREAM, 0); if (fd < 0) return -ms_errno_to_wasi(errno);\n" as u8*);
  st.w("  struct sockaddr_in addr; memset(&addr, 0, sizeof(addr));\n" as u8*);
  st.w("  addr.sin_family = AF_INET; addr.sin_addr.s_addr = htonl(ip); addr.sin_port = htons((uint16_t)port);\n" as u8*);
  st.w("  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) { int e = errno; close(fd); return -ms_errno_to_wasi(e); }\n" as u8*);
  st.w("  return (int32_t)fd;\n}\n" as u8*);
  st.w("static inline int32_t ms_net_tcp_bind(uint32_t ip, int32_t port, int32_t backlog) {\n" as u8*);
  st.w("  if (port < 0 || port > 65535) return -28;\n" as u8*);
  st.w("  int fd = socket(AF_INET, SOCK_STREAM, 0); if (fd < 0) return -ms_errno_to_wasi(errno);\n" as u8*);
  st.w("  int yes = 1; setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));\n" as u8*);
  st.w("  struct sockaddr_in addr; memset(&addr, 0, sizeof(addr));\n" as u8*);
  st.w("  addr.sin_family = AF_INET; addr.sin_addr.s_addr = htonl(ip); addr.sin_port = htons((uint16_t)port);\n" as u8*);
  st.w("  if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) { int e = errno; close(fd); return -ms_errno_to_wasi(e); }\n" as u8*);
  st.w("  if (listen(fd, backlog > 0 ? backlog : 128) < 0) { int e = errno; close(fd); return -ms_errno_to_wasi(e); }\n" as u8*);
  st.w("  return (int32_t)fd;\n}\n" as u8*);
  st.w("static inline int32_t ms_net_local_port(int32_t fd) {\n" as u8*);
  st.w("  struct sockaddr_in addr; memset(&addr, 0, sizeof(addr)); socklen_t alen = (socklen_t)sizeof(addr);\n" as u8*);
  st.w("  if (getsockname(fd, (struct sockaddr *)&addr, &alen) < 0) return -ms_errno_to_wasi(errno);\n" as u8*);
  st.w("  return (int32_t)ntohs(addr.sin_port);\n}\n" as u8*);
  st.w("static inline int32_t ms_net_udp_bind(uint32_t ip, int32_t port) {\n" as u8*);
  st.w("  if (port < 0 || port > 65535) return -28;\n" as u8*);
  st.w("  int fd = socket(AF_INET, SOCK_DGRAM, 0); if (fd < 0) return -ms_errno_to_wasi(errno);\n" as u8*);
  st.w("  struct sockaddr_in addr; memset(&addr, 0, sizeof(addr));\n" as u8*);
  st.w("  addr.sin_family = AF_INET; addr.sin_addr.s_addr = htonl(ip); addr.sin_port = htons((uint16_t)port);\n" as u8*);
  st.w("  if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) { int e = errno; close(fd); return -ms_errno_to_wasi(e); }\n" as u8*);
  st.w("  return (int32_t)fd;\n}\n" as u8*);
  st.w("static inline int32_t ms_net_udp_send_to(int32_t fd, uint32_t ptr, uint32_t len, uint32_t ip, int32_t port) {\n" as u8*);
  st.w("  if (port < 0 || port > 65535) return -28;\n" as u8*);
  st.w("  struct sockaddr_in addr; memset(&addr, 0, sizeof(addr));\n" as u8*);
  st.w("  addr.sin_family = AF_INET; addr.sin_addr.s_addr = htonl(ip); addr.sin_port = htons((uint16_t)port);\n" as u8*);
  st.w("  ssize_t n = sendto(fd, __ms_mem + ptr, (size_t)len, 0, (struct sockaddr *)&addr, sizeof(addr));\n" as u8*);
  st.w("  if (n < 0) return -ms_errno_to_wasi(errno);\n" as u8*);
  st.w("  return (int32_t)n;\n}\n" as u8*);
  st.w("static inline int32_t ms_net_udp_recv_from(int32_t fd, uint32_t ptr, uint32_t len, uint32_t out_ip_ptr, uint32_t out_port_ptr) {\n" as u8*);
  st.w("  struct sockaddr_in addr; memset(&addr, 0, sizeof(addr)); socklen_t alen = (socklen_t)sizeof(addr);\n" as u8*);
  st.w("  ssize_t n = recvfrom(fd, __ms_mem + ptr, (size_t)len, 0, (struct sockaddr *)&addr, &alen);\n" as u8*);
  st.w("  if (n < 0) return -ms_errno_to_wasi(errno);\n" as u8*);
  st.w("  if (out_ip_ptr != 0u) { uint32_t sip = (uint32_t)ntohl(addr.sin_addr.s_addr); memcpy(__ms_mem + out_ip_ptr, &sip, 4u); }\n" as u8*);
  st.w("  if (out_port_ptr != 0u) { int32_t sport = (int32_t)ntohs(addr.sin_port); memcpy(__ms_mem + out_port_ptr, &sport, 4u); }\n" as u8*);
  st.w("  return (int32_t)n;\n}\n" as u8*);
  st.w("#endif\n\n" as u8*);

  st.w("#ifdef MS_FREESTANDING\n" as u8*);
  st.w("typedef struct __attribute__((packed)) { uint16_t v; } ms_u16_u;\n" as u8*);
  st.w("typedef struct __attribute__((packed)) { int16_t  v; } ms_i16_u;\n" as u8*);
  st.w("typedef struct __attribute__((packed)) { int32_t  v; } ms_i32_u;\n" as u8*);
  st.w("typedef struct __attribute__((packed)) { uint32_t v; } ms_u32_u;\n" as u8*);
  st.w("typedef struct __attribute__((packed)) { int64_t  v; } ms_i64_u;\n" as u8*);
  st.w("typedef struct __attribute__((packed)) { uint64_t v; } ms_u64_u;\n" as u8*);
  st.w("typedef struct __attribute__((packed)) { float    v; } ms_f32_u;\n" as u8*);
  st.w("typedef struct __attribute__((packed)) { double   v; } ms_f64_u;\n" as u8*);
  st.w("typedef struct __attribute__((packed)) { ms_v128  v; } ms_v128_u;\n" as u8*);
  st.w("static inline uint32_t ms_load_u8(uint32_t a)  { return (uint32_t)__ms_mem[a]; }\n" as u8*);
  st.w("static inline int32_t  ms_load_i8(uint32_t a)  { return (int32_t)(int8_t)__ms_mem[a]; }\n" as u8*);
  st.w("static inline uint32_t ms_load_u16(uint32_t a) { return (uint32_t)((const ms_u16_u *)(__ms_mem + a))->v; }\n" as u8*);
  st.w("static inline int32_t  ms_load_i16(uint32_t a) { return (int32_t)((const ms_i16_u *)(__ms_mem + a))->v; }\n" as u8*);
  st.w("static inline int32_t  ms_load_i32(uint32_t a) { return ((const ms_i32_u *)(__ms_mem + a))->v; }\n" as u8*);
  st.w("static inline uint32_t ms_load_u32(uint32_t a) { return ((const ms_u32_u *)(__ms_mem + a))->v; }\n" as u8*);
  st.w("static inline int64_t  ms_load_i64(uint32_t a) { return ((const ms_i64_u *)(__ms_mem + a))->v; }\n" as u8*);
  st.w("static inline uint64_t ms_load_u64(uint32_t a) { return ((const ms_u64_u *)(__ms_mem + a))->v; }\n" as u8*);
  st.w("static inline float    ms_load_f32(uint32_t a) { return ((const ms_f32_u *)(__ms_mem + a))->v; }\n" as u8*);
  st.w("static inline double   ms_load_f64(uint32_t a) { return ((const ms_f64_u *)(__ms_mem + a))->v; }\n" as u8*);
  st.w("static inline ms_v128  ms_v128_load(uint32_t a) { return ((const ms_v128_u *)(__ms_mem + a))->v; }\n" as u8*);
  st.w("static inline void ms_store_u8(uint32_t a, uint32_t v)  { __ms_mem[a] = (uint8_t)v; }\n" as u8*);
  st.w("static inline void ms_store_i8(uint32_t a, int32_t v)   { __ms_mem[a] = (uint8_t)v; }\n" as u8*);
  st.w("static inline void ms_store_u16(uint32_t a, uint32_t v) { ((ms_u16_u *)(__ms_mem + a))->v = (uint16_t)v; }\n" as u8*);
  st.w("static inline void ms_store_i16(uint32_t a, int32_t v)  { ((ms_i16_u *)(__ms_mem + a))->v = (int16_t)v; }\n" as u8*);
  st.w("static inline void ms_store_i32(uint32_t a, int32_t v)  { ((ms_i32_u *)(__ms_mem + a))->v = v; }\n" as u8*);
  st.w("static inline void ms_store_u32(uint32_t a, uint32_t v) { ((ms_u32_u *)(__ms_mem + a))->v = v; }\n" as u8*);
  st.w("static inline void ms_store_i64(uint32_t a, int64_t v)  { ((ms_i64_u *)(__ms_mem + a))->v = v; }\n" as u8*);
  st.w("static inline void ms_store_u64(uint32_t a, uint64_t v) { ((ms_u64_u *)(__ms_mem + a))->v = v; }\n" as u8*);
  st.w("static inline void ms_store_f32(uint32_t a, float v)    { ((ms_f32_u *)(__ms_mem + a))->v = v; }\n" as u8*);
  st.w("static inline void ms_store_f64(uint32_t a, double v)   { ((ms_f64_u *)(__ms_mem + a))->v = v; }\n" as u8*);
  st.w("static inline void ms_v128_store(uint32_t a, ms_v128 v) { ((ms_v128_u *)(__ms_mem + a))->v = v; }\n" as u8*);
  st.w("#else\n" as u8*);
  st.w("static inline uint32_t ms_load_u8(uint32_t a)  { return (uint32_t)__ms_mem[a]; }\n" as u8*);
  st.w("static inline int32_t  ms_load_i8(uint32_t a)  { return (int32_t)(int8_t)__ms_mem[a]; }\n" as u8*);
  st.w("static inline uint32_t ms_load_u16(uint32_t a) { uint16_t v; __builtin_memcpy(&v, __ms_mem + a, 2u); return (uint32_t)v; }\n" as u8*);
  st.w("static inline int32_t  ms_load_i16(uint32_t a) { int16_t v;  __builtin_memcpy(&v, __ms_mem + a, 2u); return (int32_t)v; }\n" as u8*);
  st.w("static inline int32_t  ms_load_i32(uint32_t a) { int32_t v;  __builtin_memcpy(&v, __ms_mem + a, 4u); return v; }\n" as u8*);
  st.w("static inline uint32_t ms_load_u32(uint32_t a) { uint32_t v; __builtin_memcpy(&v, __ms_mem + a, 4u); return v; }\n" as u8*);
  st.w("static inline int64_t  ms_load_i64(uint32_t a) { int64_t v;  __builtin_memcpy(&v, __ms_mem + a, 8u); return v; }\n" as u8*);
  st.w("static inline uint64_t ms_load_u64(uint32_t a) { uint64_t v; __builtin_memcpy(&v, __ms_mem + a, 8u); return v; }\n" as u8*);
  st.w("static inline float    ms_load_f32(uint32_t a) { float v;    __builtin_memcpy(&v, __ms_mem + a, 4u); return v; }\n" as u8*);
  st.w("static inline double   ms_load_f64(uint32_t a) { double v;   __builtin_memcpy(&v, __ms_mem + a, 8u); return v; }\n" as u8*);
  st.w("static inline ms_v128  ms_v128_load(uint32_t a) { ms_v128 v; __builtin_memcpy(&v, __ms_mem + a, 16u); return v; }\n" as u8*);
  st.w("static inline void ms_store_u8(uint32_t a, uint32_t v)  { __ms_mem[a] = (uint8_t)v; }\n" as u8*);
  st.w("static inline void ms_store_i8(uint32_t a, int32_t v)   { __ms_mem[a] = (uint8_t)v; }\n" as u8*);
  st.w("static inline void ms_store_u16(uint32_t a, uint32_t v) { uint16_t t = (uint16_t)v; __builtin_memcpy(__ms_mem + a, &t, 2u); }\n" as u8*);
  st.w("static inline void ms_store_i16(uint32_t a, int32_t v)  { int16_t t  = (int16_t)v;  __builtin_memcpy(__ms_mem + a, &t, 2u); }\n" as u8*);
  st.w("static inline void ms_store_i32(uint32_t a, int32_t v)  { __builtin_memcpy(__ms_mem + a, &v, 4u); }\n" as u8*);
  st.w("static inline void ms_store_u32(uint32_t a, uint32_t v) { __builtin_memcpy(__ms_mem + a, &v, 4u); }\n" as u8*);
  st.w("static inline void ms_store_i64(uint32_t a, int64_t v)  { __builtin_memcpy(__ms_mem + a, &v, 8u); }\n" as u8*);
  st.w("static inline void ms_store_u64(uint32_t a, uint64_t v) { __builtin_memcpy(__ms_mem + a, &v, 8u); }\n" as u8*);
  st.w("static inline void ms_store_f32(uint32_t a, float v)    { __builtin_memcpy(__ms_mem + a, &v, 4u); }\n" as u8*);
  st.w("static inline void ms_store_f64(uint32_t a, double v)   { __builtin_memcpy(__ms_mem + a, &v, 8u); }\n" as u8*);
  st.w("static inline void ms_v128_store(uint32_t a, ms_v128 v) { __builtin_memcpy(__ms_mem + a, &v, 16u); }\n" as u8*);
  st.w("#endif\n\n" as u8*);

  st.w("static inline int32_t  ms_i32_div_s(int32_t a, int32_t b) { if (__builtin_expect(b == 0 || (a == INT32_MIN && b == -1), 0)) __ms_trap(); return a / b; }\n" as u8*);
  st.w("static inline int32_t  ms_i32_rem_s(int32_t a, int32_t b) { if (__builtin_expect(b == 0, 0)) __ms_trap(); return __builtin_expect(a == INT32_MIN && b == -1, 0) ? 0 : (a % b); }\n" as u8*);
  st.w("static inline uint32_t ms_i32_div_u(uint32_t a, uint32_t b) { if (__builtin_expect(b == 0u, 0)) __ms_trap(); return a / b; }\n" as u8*);
  st.w("static inline uint32_t ms_i32_rem_u(uint32_t a, uint32_t b) { if (__builtin_expect(b == 0u, 0)) __ms_trap(); return a % b; }\n" as u8*);
  st.w("static inline int32_t  ms_i32_shr_s(int32_t a, int32_t b) { uint32_t ua = (uint32_t)a; uint32_t s = ((uint32_t)b) & 31u; uint32_t m = 0u - (ua >> 31); return (int32_t)((ua >> s) | (m ^ (m >> s))); }\n" as u8*);
  st.w("static inline int64_t  ms_i64_div_s(int64_t a, int64_t b) { if (__builtin_expect(b == 0 || (a == INT64_MIN && b == -1), 0)) __ms_trap(); return a / b; }\n" as u8*);
  st.w("static inline int64_t  ms_i64_rem_s(int64_t a, int64_t b) { if (__builtin_expect(b == 0, 0)) __ms_trap(); return __builtin_expect(a == INT64_MIN && b == -1, 0) ? 0 : (a % b); }\n" as u8*);
  st.w("static inline uint64_t ms_i64_div_u(uint64_t a, uint64_t b) { if (__builtin_expect(b == 0u, 0)) __ms_trap(); return a / b; }\n" as u8*);
  st.w("static inline uint64_t ms_i64_rem_u(uint64_t a, uint64_t b) { if (__builtin_expect(b == 0u, 0)) __ms_trap(); return a % b; }\n" as u8*);
  st.w("static inline int64_t  ms_i64_shr_s(int64_t a, int64_t b) { uint64_t ua = (uint64_t)a; uint32_t s = ((uint32_t)b) & 63u; uint64_t m = 0ULL - (ua >> 63); return (int64_t)((ua >> s) | (m ^ (m >> s))); }\n" as u8*);

  st.w("static inline double ms_f64_min(double a, double b) { if (a != a || b != b) return a + b; if (a == 0.0 && b == 0.0) return ((ms_f64_to_bits(a) | ms_f64_to_bits(b)) & 0x8000000000000000ULL) ? -0.0 : 0.0; return (a < b) ? a : b; }\n" as u8*);
  st.w("static inline double ms_f64_max(double a, double b) { if (a != a || b != b) return a + b; if (a == 0.0 && b == 0.0) return ((ms_f64_to_bits(a) & ms_f64_to_bits(b)) & 0x8000000000000000ULL) ? -0.0 : 0.0; return (a > b) ? a : b; }\n" as u8*);
  st.w("static inline float  ms_f32_min(float a, float b)   { if (a != a || b != b) return a + b; if (a == 0.0f && b == 0.0f) return ((ms_f32_to_bits(a) | ms_f32_to_bits(b)) & 0x80000000u) ? -0.0f : 0.0f; return (a < b) ? a : b; }\n" as u8*);
  st.w("static inline float  ms_f32_max(float a, float b)   { if (a != a || b != b) return a + b; if (a == 0.0f && b == 0.0f) return ((ms_f32_to_bits(a) & ms_f32_to_bits(b)) & 0x80000000u) ? -0.0f : 0.0f; return (a > b) ? a : b; }\n\n" as u8*);

  st.w("static inline ms_f32x4 ms_f32x4_splat(float x) { ms_f32x4 r = { x, x, x, x }; return r; }\n" as u8*);
  st.w("static inline ms_f64x2 ms_f64x2_splat(double x) { ms_f64x2 r = { x, x }; return r; }\n" as u8*);
  st.w("static inline ms_i32x4 ms_i32x4_splat(int32_t x) { ms_i32x4 r = { x, x, x, x }; return r; }\n" as u8*);
  st.w("static inline ms_f32x4 ms_f32x4_min(ms_f32x4 a, ms_f32x4 b) { ms_f32x4 r = { ms_f32_min(a[0], b[0]), ms_f32_min(a[1], b[1]), ms_f32_min(a[2], b[2]), ms_f32_min(a[3], b[3]) }; return r; }\n" as u8*);
  st.w("static inline ms_f32x4 ms_f32x4_max(ms_f32x4 a, ms_f32x4 b) { ms_f32x4 r = { ms_f32_max(a[0], b[0]), ms_f32_max(a[1], b[1]), ms_f32_max(a[2], b[2]), ms_f32_max(a[3], b[3]) }; return r; }\n" as u8*);
  st.w("static inline ms_f32x4 ms_f32x4_abs(ms_f32x4 a) { ms_f32x4 r = { ms_f32_abs(a[0]), ms_f32_abs(a[1]), ms_f32_abs(a[2]), ms_f32_abs(a[3]) }; return r; }\n" as u8*);
  st.w("static inline ms_f32x4 ms_f32x4_sqrt(ms_f32x4 a) { ms_f32x4 r = { ms_f32_sqrt(a[0]), ms_f32_sqrt(a[1]), ms_f32_sqrt(a[2]), ms_f32_sqrt(a[3]) }; return r; }\n" as u8*);
  st.w("static inline ms_f32x4 ms_f32x4_floor(ms_f32x4 a) { ms_f32x4 r = { ms_f32_floor(a[0]), ms_f32_floor(a[1]), ms_f32_floor(a[2]), ms_f32_floor(a[3]) }; return r; }\n" as u8*);
  st.w("static inline ms_f32x4 ms_f32x4_ceil(ms_f32x4 a) { ms_f32x4 r = { ms_f32_ceil(a[0]), ms_f32_ceil(a[1]), ms_f32_ceil(a[2]), ms_f32_ceil(a[3]) }; return r; }\n" as u8*);
  st.w("static inline ms_f32x4 ms_f32x4_trunc(ms_f32x4 a) { ms_f32x4 r = { ms_f32_trunc(a[0]), ms_f32_trunc(a[1]), ms_f32_trunc(a[2]), ms_f32_trunc(a[3]) }; return r; }\n" as u8*);
  st.w("static inline ms_f32x4 ms_f32x4_nearest(ms_f32x4 a) { ms_f32x4 r = { ms_f32_nearest(a[0]), ms_f32_nearest(a[1]), ms_f32_nearest(a[2]), ms_f32_nearest(a[3]) }; return r; }\n" as u8*);
  st.w("static inline ms_f64x2 ms_f64x2_min(ms_f64x2 a, ms_f64x2 b) { ms_f64x2 r = { ms_f64_min(a[0], b[0]), ms_f64_min(a[1], b[1]) }; return r; }\n" as u8*);
  st.w("static inline ms_f64x2 ms_f64x2_max(ms_f64x2 a, ms_f64x2 b) { ms_f64x2 r = { ms_f64_max(a[0], b[0]), ms_f64_max(a[1], b[1]) }; return r; }\n" as u8*);
  st.w("static inline ms_f64x2 ms_f64x2_abs(ms_f64x2 a) { ms_f64x2 r = { ms_f64_abs(a[0]), ms_f64_abs(a[1]) }; return r; }\n" as u8*);
  st.w("static inline ms_f64x2 ms_f64x2_sqrt(ms_f64x2 a) { ms_f64x2 r = { ms_f64_sqrt(a[0]), ms_f64_sqrt(a[1]) }; return r; }\n" as u8*);
  st.w("static inline ms_f64x2 ms_f64x2_floor(ms_f64x2 a) { ms_f64x2 r = { ms_f64_floor(a[0]), ms_f64_floor(a[1]) }; return r; }\n" as u8*);
  st.w("static inline ms_f64x2 ms_f64x2_ceil(ms_f64x2 a) { ms_f64x2 r = { ms_f64_ceil(a[0]), ms_f64_ceil(a[1]) }; return r; }\n" as u8*);
  st.w("static inline ms_f64x2 ms_f64x2_trunc(ms_f64x2 a) { ms_f64x2 r = { ms_f64_trunc(a[0]), ms_f64_trunc(a[1]) }; return r; }\n" as u8*);
  st.w("static inline ms_f64x2 ms_f64x2_nearest(ms_f64x2 a) { ms_f64x2 r = { ms_f64_nearest(a[0]), ms_f64_nearest(a[1]) }; return r; }\n" as u8*);
  st.w("static inline ms_i32x4 ms_i32x4_min_s(ms_i32x4 a, ms_i32x4 b) { ms_i32x4 r = { (a[0] < b[0]) ? a[0] : b[0], (a[1] < b[1]) ? a[1] : b[1], (a[2] < b[2]) ? a[2] : b[2], (a[3] < b[3]) ? a[3] : b[3] }; return r; }\n" as u8*);
  st.w("static inline ms_i32x4 ms_i32x4_max_s(ms_i32x4 a, ms_i32x4 b) { ms_i32x4 r = { (a[0] > b[0]) ? a[0] : b[0], (a[1] > b[1]) ? a[1] : b[1], (a[2] > b[2]) ? a[2] : b[2], (a[3] > b[3]) ? a[3] : b[3] }; return r; }\n" as u8*);
  st.w("static inline ms_i32x4 ms_i32x4_abs(ms_i32x4 a) { ms_i32x4 r = { (a[0] < 0) ? (int32_t)(0u - (uint32_t)a[0]) : a[0], (a[1] < 0) ? (int32_t)(0u - (uint32_t)a[1]) : a[1], (a[2] < 0) ? (int32_t)(0u - (uint32_t)a[2]) : a[2], (a[3] < 0) ? (int32_t)(0u - (uint32_t)a[3]) : a[3] }; return r; }\n" as u8*);
  st.w("static inline ms_i32x4 ms_i32x4_neg(ms_i32x4 a) { ms_i32x4 r = { (int32_t)(0u - (uint32_t)a[0]), (int32_t)(0u - (uint32_t)a[1]), (int32_t)(0u - (uint32_t)a[2]), (int32_t)(0u - (uint32_t)a[3]) }; return r; }\n" as u8*);
  st.w("static inline ms_i32x4 ms_i32x4_add(ms_i32x4 a, ms_i32x4 b) {\n  ms_u32x4 ua, ub, ur; ms_i32x4 r;\n#ifdef MS_FREESTANDING\n  ms_v128_cast_u x; x.i4 = a; ua = x.u4; x.i4 = b; ub = x.u4; ur = ua + ub; x.u4 = ur; r = x.i4;\n#else\n  __builtin_memcpy(&ua, &a, 16u); __builtin_memcpy(&ub, &b, 16u); ur = ua + ub; __builtin_memcpy(&r, &ur, 16u);\n#endif\n  return r;\n}\n" as u8*);
  st.w("static inline ms_i32x4 ms_i32x4_sub(ms_i32x4 a, ms_i32x4 b) {\n  ms_u32x4 ua, ub, ur; ms_i32x4 r;\n#ifdef MS_FREESTANDING\n  ms_v128_cast_u x; x.i4 = a; ua = x.u4; x.i4 = b; ub = x.u4; ur = ua - ub; x.u4 = ur; r = x.i4;\n#else\n  __builtin_memcpy(&ua, &a, 16u); __builtin_memcpy(&ub, &b, 16u); ur = ua - ub; __builtin_memcpy(&r, &ur, 16u);\n#endif\n  return r;\n}\n" as u8*);
  st.w("static inline ms_i32x4 ms_i32x4_mul(ms_i32x4 a, ms_i32x4 b) {\n  ms_u32x4 ua, ub, ur; ms_i32x4 r;\n#ifdef MS_FREESTANDING\n  ms_v128_cast_u x; x.i4 = a; ua = x.u4; x.i4 = b; ub = x.u4; ur = ua * ub; x.u4 = ur; r = x.i4;\n#else\n  __builtin_memcpy(&ua, &a, 16u); __builtin_memcpy(&ub, &b, 16u); ur = ua * ub; __builtin_memcpy(&r, &ur, 16u);\n#endif\n  return r;\n}\n\n" as u8*);

  st.w("#define MS_ATOMIC_LOAD(T, addr)       __atomic_load_n((T *)(__ms_mem + (addr)), __ATOMIC_SEQ_CST)\n" as u8*);
  st.w("#define MS_ATOMIC_STORE(T, addr, val) __atomic_store_n((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)\n" as u8*);
  st.w("#define MS_ATOMIC_ADD(T, addr, val)   __atomic_fetch_add((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)\n" as u8*);
  st.w("#define MS_ATOMIC_SUB(T, addr, val)   __atomic_fetch_sub((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)\n" as u8*);
  st.w("#define MS_ATOMIC_AND(T, addr, val)   __atomic_fetch_and((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)\n" as u8*);
  st.w("#define MS_ATOMIC_OR(T, addr, val)    __atomic_fetch_or((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)\n" as u8*);
  st.w("#define MS_ATOMIC_XOR(T, addr, val)   __atomic_fetch_xor((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)\n" as u8*);
  st.w("#define MS_ATOMIC_XCHG(T, addr, val)  __atomic_exchange_n((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)\n" as u8*);
  st.w("static inline int32_t ms_atomic_cas_i32(uint32_t a, int32_t e, int32_t d) { __atomic_compare_exchange_n((int32_t *)(__ms_mem + a), &e, d, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); return e; }\n" as u8*);
  st.w("static inline int64_t ms_atomic_cas_i64(uint32_t a, int64_t e, int64_t d) { __atomic_compare_exchange_n((int64_t *)(__ms_mem + a), &e, d, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); return e; }\n" as u8*);
  st.w("static inline int32_t ms_atomic_cas_i8(uint32_t a, int32_t e, int32_t d) { int8_t x = (int8_t)e; __atomic_compare_exchange_n((int8_t *)(__ms_mem + a), &x, (int8_t)d, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); return (int32_t)x; }\n" as u8*);
  st.w("static inline uint32_t ms_atomic_cas_u8(uint32_t a, uint32_t e, uint32_t d) { uint8_t x = (uint8_t)e; __atomic_compare_exchange_n((uint8_t *)(__ms_mem + a), &x, (uint8_t)d, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); return (uint32_t)x; }\n" as u8*);
  st.w("static inline int32_t ms_atomic_cas_i16(uint32_t a, int32_t e, int32_t d) { int16_t x = (int16_t)e; __atomic_compare_exchange_n((int16_t *)(__ms_mem + a), &x, (int16_t)d, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); return (int32_t)x; }\n" as u8*);
  st.w("static inline uint32_t ms_atomic_cas_u16(uint32_t a, uint32_t e, uint32_t d) { uint16_t x = (uint16_t)e; __atomic_compare_exchange_n((uint16_t *)(__ms_mem + a), &x, (uint16_t)d, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); return (uint32_t)x; }\n" as u8*);
  st.w("static inline int32_t  ms_atomic_min_i32(uint32_t a, int32_t v)  { int32_t o = MS_ATOMIC_LOAD(int32_t, a); for (;;) { int32_t d = v < o ? v : o; if (__atomic_compare_exchange_n((int32_t *)(__ms_mem + a), &o, d, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return o; } }\n" as u8*);
  st.w("static inline uint32_t ms_atomic_min_u32(uint32_t a, uint32_t v) { uint32_t o = MS_ATOMIC_LOAD(uint32_t, a); for (;;) { uint32_t d = v < o ? v : o; if (__atomic_compare_exchange_n((uint32_t *)(__ms_mem + a), &o, d, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return o; } }\n" as u8*);
  st.w("static inline int32_t  ms_atomic_max_i32(uint32_t a, int32_t v)  { int32_t o = MS_ATOMIC_LOAD(int32_t, a); for (;;) { int32_t d = v > o ? v : o; if (__atomic_compare_exchange_n((int32_t *)(__ms_mem + a), &o, d, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return o; } }\n" as u8*);
  st.w("static inline uint32_t ms_atomic_max_u32(uint32_t a, uint32_t v) { uint32_t o = MS_ATOMIC_LOAD(uint32_t, a); for (;;) { uint32_t d = v > o ? v : o; if (__atomic_compare_exchange_n((uint32_t *)(__ms_mem + a), &o, d, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return o; } }\n" as u8*);
  st.w("static inline int64_t  ms_atomic_min_i64(uint32_t a, int64_t v)  { int64_t o = MS_ATOMIC_LOAD(int64_t, a); for (;;) { int64_t d = v < o ? v : o; if (__atomic_compare_exchange_n((int64_t *)(__ms_mem + a), &o, d, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return o; } }\n" as u8*);
  st.w("static inline uint64_t ms_atomic_min_u64(uint32_t a, uint64_t v) { uint64_t o = MS_ATOMIC_LOAD(uint64_t, a); for (;;) { uint64_t d = v < o ? v : o; if (__atomic_compare_exchange_n((uint64_t *)(__ms_mem + a), &o, d, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return o; } }\n" as u8*);
  st.w("static inline int64_t  ms_atomic_max_i64(uint32_t a, int64_t v)  { int64_t o = MS_ATOMIC_LOAD(int64_t, a); for (;;) { int64_t d = v > o ? v : o; if (__atomic_compare_exchange_n((int64_t *)(__ms_mem + a), &o, d, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return o; } }\n" as u8*);
  st.w("static inline uint64_t ms_atomic_max_u64(uint32_t a, uint64_t v) { uint64_t o = MS_ATOMIC_LOAD(uint64_t, a); for (;;) { uint64_t d = v > o ? v : o; if (__atomic_compare_exchange_n((uint64_t *)(__ms_mem + a), &o, d, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return o; } }\n" as u8*);
  st.w("static inline void ms_fence(void) { __atomic_thread_fence(__ATOMIC_SEQ_CST); }\n" as u8*);
  st.w("static inline void ms_io_barrier(void) { __atomic_signal_fence(__ATOMIC_SEQ_CST); }\n\n" as u8*);
  st.w("#ifdef MS_FREESTANDING\n" as u8*);
  st.w("static inline int32_t ms_atomic_wait32(uint32_t a, int32_t e, int64_t t) { (void)t; return MS_ATOMIC_LOAD(int32_t, a) != e ? 1 : 2; }\n" as u8*);
  st.w("static inline int32_t ms_atomic_wait64(uint32_t a, int64_t e, int64_t t) { (void)t; return MS_ATOMIC_LOAD(int64_t, a) != e ? 1 : 2; }\n" as u8*);
  st.w("static inline uint32_t ms_atomic_notify(uint32_t a, uint32_t c) { (void)a; (void)c; return 0u; }\n" as u8*);
  st.w("static inline int32_t ms_thread_id(void) { return 0; }\n" as u8*);
  st.w("static inline void ms_thread_yield(void) {}\n" as u8*);
  st.w("static inline int32_t ms_thread_spawn(uint32_t f, uint32_t s, uint32_t a) { (void)f; (void)s; (void)a; return -1; }\n" as u8*);
  st.w("static inline int32_t ms_thread_join(int32_t tid) { (void)tid; return -1; }\n" as u8*);
  st.w("static inline void __ms_join_all_threads(void) {}\n" as u8*);
  st.w("static uint32_t __ms_sp = MS_STACK_BASE;\n" as u8*);
  st.w("#define __ms_sp_limit MS_STACK_LIMIT\n" as u8*);
  st.w("static uint32_t __ms_bump = MS_BUMP_START;\n" as u8*);
  st.w("static inline uint32_t ms_bump_alloc(uint32_t sz) {\n" as u8*);
  st.w("  uint32_t need = __ms_bump + sz;\n" as u8*);
  st.w("  if (need > __ms_mem_pages * 65536u) {\n" as u8*);
  st.w("    int32_t gp = (int32_t)((sz + 65535u) >> 16); if (gp < 16) gp = 16;\n" as u8*);
  st.w("    (void)ms_memory_grow(gp);\n  }\n" as u8*);
  st.w("  uint32_t p = __ms_bump; __ms_bump += sz; return p;\n}\n" as u8*);
  st.w("#else\n" as u8*);
  st.w("static pthread_mutex_t __ms_wait_mu[64];\n" as u8*);
  st.w("static pthread_cond_t __ms_wait_cv[64];\n" as u8*);
  st.w("static uint64_t __ms_wait_gen[64];\n" as u8*);
  st.w("static uint32_t __ms_wait_cnt[64];\n" as u8*);
  st.w("static pthread_once_t __ms_wait_once = PTHREAD_ONCE_INIT;\n" as u8*);
  st.w("static void __ms_wait_init_once(void) {\n" as u8*);
  st.w("  for (uint32_t i = 0u; i < 64u; i++) {\n" as u8*);
  st.w("    pthread_mutex_init(&__ms_wait_mu[i], NULL);\n" as u8*);
  st.w("    pthread_cond_init(&__ms_wait_cv[i], NULL);\n" as u8*);
  st.w("    __ms_wait_gen[i] = 0ULL; __ms_wait_cnt[i] = 0u;\n  }\n}\n" as u8*);
  st.w("static inline int32_t ms_atomic_wait32(uint32_t a, int32_t expected, int64_t timeout_ns) {\n" as u8*);
  st.w("  pthread_once(&__ms_wait_once, __ms_wait_init_once);\n" as u8*);
  st.w("  uint32_t b = (a >> 3) & 63u;\n" as u8*);
  st.w("  pthread_mutex_lock(&__ms_wait_mu[b]);\n" as u8*);
  st.w("  if (MS_ATOMIC_LOAD(int32_t, a) != expected) { pthread_mutex_unlock(&__ms_wait_mu[b]); return 1; }\n" as u8*);
  st.w("  if (timeout_ns == 0) { pthread_mutex_unlock(&__ms_wait_mu[b]); return 2; }\n" as u8*);
  st.w("  uint64_t g = __ms_wait_gen[b]; __ms_wait_cnt[b]++; int32_t rc = 0;\n" as u8*);
  st.w("  if (timeout_ns < 0) {\n" as u8*);
  st.w("    while (__ms_wait_gen[b] == g && MS_ATOMIC_LOAD(int32_t, a) == expected) pthread_cond_wait(&__ms_wait_cv[b], &__ms_wait_mu[b]);\n" as u8*);
  st.w("  } else {\n" as u8*);
  st.w("    struct timespec ts; clock_gettime(CLOCK_REALTIME, &ts);\n" as u8*);
  st.w("    int64_t add_sec = timeout_ns / 1000000000LL; int64_t add_nsec = timeout_ns % 1000000000LL;\n" as u8*);
  st.w("    if (add_sec > 31536000LL) { add_sec = 31536000LL; add_nsec = 0; }\n" as u8*);
  st.w("    ts.tv_nsec += (long)add_nsec;\n" as u8*);
  st.w("    if (ts.tv_nsec >= 1000000000L) { ts.tv_sec += 1; ts.tv_nsec -= 1000000000L; }\n" as u8*);
  st.w("    ts.tv_sec += (time_t)add_sec;\n" as u8*);
  st.w("    while (__ms_wait_gen[b] == g && MS_ATOMIC_LOAD(int32_t, a) == expected) {\n" as u8*);
  st.w("      if (pthread_cond_timedwait(&__ms_wait_cv[b], &__ms_wait_mu[b], &ts) == ETIMEDOUT) { rc = 2; break; }\n    }\n  }\n" as u8*);
  st.w("  __ms_wait_cnt[b]--; pthread_mutex_unlock(&__ms_wait_mu[b]); return rc;\n}\n" as u8*);
  st.w("static inline int32_t ms_atomic_wait64(uint32_t a, int64_t expected, int64_t timeout_ns) {\n" as u8*);
  st.w("  pthread_once(&__ms_wait_once, __ms_wait_init_once);\n" as u8*);
  st.w("  uint32_t b = (a >> 3) & 63u;\n" as u8*);
  st.w("  pthread_mutex_lock(&__ms_wait_mu[b]);\n" as u8*);
  st.w("  if (MS_ATOMIC_LOAD(int64_t, a) != expected) { pthread_mutex_unlock(&__ms_wait_mu[b]); return 1; }\n" as u8*);
  st.w("  if (timeout_ns == 0) { pthread_mutex_unlock(&__ms_wait_mu[b]); return 2; }\n" as u8*);
  st.w("  uint64_t g = __ms_wait_gen[b]; __ms_wait_cnt[b]++; int32_t rc = 0;\n" as u8*);
  st.w("  if (timeout_ns < 0) {\n" as u8*);
  st.w("    while (__ms_wait_gen[b] == g && MS_ATOMIC_LOAD(int64_t, a) == expected) pthread_cond_wait(&__ms_wait_cv[b], &__ms_wait_mu[b]);\n" as u8*);
  st.w("  } else {\n" as u8*);
  st.w("    struct timespec ts; clock_gettime(CLOCK_REALTIME, &ts);\n" as u8*);
  st.w("    int64_t add_sec = timeout_ns / 1000000000LL; int64_t add_nsec = timeout_ns % 1000000000LL;\n" as u8*);
  st.w("    if (add_sec > 31536000LL) { add_sec = 31536000LL; add_nsec = 0; }\n" as u8*);
  st.w("    ts.tv_nsec += (long)add_nsec;\n" as u8*);
  st.w("    if (ts.tv_nsec >= 1000000000L) { ts.tv_sec += 1; ts.tv_nsec -= 1000000000L; }\n" as u8*);
  st.w("    ts.tv_sec += (time_t)add_sec;\n" as u8*);
  st.w("    while (__ms_wait_gen[b] == g && MS_ATOMIC_LOAD(int64_t, a) == expected) {\n" as u8*);
  st.w("      if (pthread_cond_timedwait(&__ms_wait_cv[b], &__ms_wait_mu[b], &ts) == ETIMEDOUT) { rc = 2; break; }\n    }\n  }\n" as u8*);
  st.w("  __ms_wait_cnt[b]--; pthread_mutex_unlock(&__ms_wait_mu[b]); return rc;\n}\n" as u8*);
  st.w("static inline uint32_t ms_atomic_notify(uint32_t a, uint32_t count) {\n" as u8*);
  st.w("  if (count == 0u) return 0u;\n" as u8*);
  st.w("  pthread_once(&__ms_wait_once, __ms_wait_init_once);\n" as u8*);
  st.w("  uint32_t b = (a >> 3) & 63u;\n" as u8*);
  st.w("  pthread_mutex_lock(&__ms_wait_mu[b]);\n" as u8*);
  st.w("  __ms_wait_gen[b]++; uint32_t w = __ms_wait_cnt[b];\n" as u8*);
  st.w("  pthread_cond_broadcast(&__ms_wait_cv[b]);\n" as u8*);
  st.w("  pthread_mutex_unlock(&__ms_wait_mu[b]);\n" as u8*);
  st.w("  return (w < count) ? w : count;\n}\n" as u8*);
  st.w("static _Thread_local uint32_t __ms_sp = MS_STACK_BASE;\n" as u8*);
  st.w("static _Thread_local uint32_t __ms_sp_limit = MS_STACK_LIMIT;\n" as u8*);
  st.w("static _Thread_local int32_t __ms_tid = 0;\n" as u8*);
  st.w("static inline int32_t ms_thread_id(void) { return __ms_tid; }\n" as u8*);
  st.w("static inline void ms_thread_yield(void) { (void)sched_yield(); }\n" as u8*);
  st.w("static uint32_t __ms_bump = MS_BUMP_START;\n" as u8*);
  st.w("static inline uint32_t ms_bump_alloc(uint32_t sz) {\n" as u8*);
  st.w("  uint32_t p = __atomic_fetch_add(&__ms_bump, sz, __ATOMIC_SEQ_CST);\n" as u8*);
  st.w("  uint32_t need = p + sz;\n" as u8*);
  st.w("  if (need > __atomic_load_n(&__ms_mem_pages, __ATOMIC_SEQ_CST) * 65536u) {\n" as u8*);
  st.w("    pthread_mutex_lock(&__ms_mem_mu);\n" as u8*);
  st.w("    if (need > __ms_mem_pages * 65536u) {\n" as u8*);
  st.w("      uint32_t cur = __ms_mem_pages;\n" as u8*);
  st.w("      uint32_t target = (need + 65535u) >> 16;\n" as u8*);
  st.w("      uint32_t grow = (target > cur) ? (target - cur) : 16u;\n" as u8*);
  st.w("      if (grow < 16u) grow = 16u;\n" as u8*);
  st.w("      if (grow <= 65536u - cur) {\n" as u8*);
  st.w("        uint32_t next = cur + grow;\n" as u8*);
  st.w("        if (__ms_mem_is_mmap) { __ms_mem_pages = next; }\n" as u8*);
  st.w("        else {\n" as u8*);
  st.w("          uint8_t *nm = (uint8_t *)realloc(__ms_mem, (size_t)next * 65536u);\n" as u8*);
  st.w("          if (nm != NULL) { memset(nm + (size_t)cur * 65536u, 0, (size_t)grow * 65536u); __ms_mem = nm; __ms_mem_pages = next; }\n        }\n      }\n    }\n" as u8*);
  st.w("    pthread_mutex_unlock(&__ms_mem_mu);\n  }\n" as u8*);
  st.w("  return p;\n}\n" as u8*);
  st.w("#endif\n\n" as u8*);
}

function emitLoadExpr(st: C23State, ty: i32, off: i32, addrNode: AstNode?, emitAddrFn: i32): void {
  let _unused = emitAddrFn;
  switch (ty) {
    case TY_I8: { st.w("ms_load_i8(" as u8*); break; }
    case TY_U8: { st.w("ms_load_u8(" as u8*); break; }
    case TY_I16: { st.w("ms_load_i16(" as u8*); break; }
    case TY_U16: { st.w("ms_load_u16(" as u8*); break; }
    case TY_F32: { st.w("ms_load_f32(" as u8*); break; }
    case TY_F64: { st.w("ms_load_f64(" as u8*); break; }
    case TY_I64: { st.w("ms_load_i64(" as u8*); break; }
    case TY_U64: { st.w("ms_load_u64(" as u8*); break; }
    case TY_V128: { st.w("ms_v128_load(" as u8*); break; }
    case TY_F32X4: { st.w("ms_f32x4_from_v128(ms_v128_load(" as u8*); break; }
    case TY_F64X2: { st.w("ms_f64x2_from_v128(ms_v128_load(" as u8*); break; }
    case TY_I32X4: { st.w("ms_i32x4_from_v128(ms_v128_load(" as u8*); break; }
    case TY_I32:
    case TY_BOOL: { st.w("ms_load_i32(" as u8*); break; }
    default: { st.w("ms_load_u32(" as u8*); break; }
  }
  st.w("(uint32_t)(" as u8*);
  emitExprC23(st, addrNode);
  st.wb(41);
  if (off != 0) {
    st.w(" + " as u8*);
    st.wu(off as u32);
  }
  st.wb(41);
  if (ty == TY_F32X4 || ty == TY_F64X2 || ty == TY_I32X4) {
    st.wb(41);
  }
}

function emitCoercedValue(st: C23State, node: AstNode?, dstTy: i32): void {
  if (node == null) {
    st.w(cZeroExpr(dstTy));
    return;
  }
  let srcTy = node.resolvedType;
  if (isSimdVecType(dstTy)) {
    if (srcTy == dstTy) {
      emitExprC23(st, node);
      return;
    }
    if (dstTy == TY_V128) {
      st.w("ms_v128_from_" as u8*);
      st.w(vecCanonName(srcTy));
      st.wb(40);
      emitExprC23(st, node);
      st.wb(41);
      return;
    }
    st.w("ms_" as u8*);
    st.w(vecCanonName(dstTy));
    st.w("_from_v128(" as u8*);
    if (srcTy == TY_V128) {
      emitExprC23(st, node);
    } else {
      st.w("ms_v128_from_" as u8*);
      st.w(vecCanonName(srcTy));
      st.wb(40);
      emitExprC23(st, node);
      st.wb(41);
    }
    st.wb(41);
    return;
  }
  if (srcTy == dstTy || dstTy == TY_VOID || dstTy == TY_NEVER) {
    emitExprC23(st, node);
    return;
  }
  emitCastExpr(st, node, srcTy, dstTy);
}

function emitCastExpr(st: C23State, expr: AstNode?, src: i32, dst: i32): void {
  if (isSimdVecType(dst)) {
    if (src == dst) {
      emitExprC23(st, expr);
      return;
    }
    if (dst == TY_V128) {
      st.w("ms_v128_from_" as u8*);
      st.w(vecCanonName(src));
      st.wb(40);
      emitExprC23(st, expr);
      st.wb(41);
      return;
    }
    st.w("ms_" as u8*);
    st.w(vecCanonName(dst));
    st.w("_from_v128(" as u8*);
    if (src == TY_V128) {
      emitExprC23(st, expr);
    } else {
      st.w("ms_v128_from_" as u8*);
      st.w(vecCanonName(src));
      st.wb(40);
      emitExprC23(st, expr);
      st.wb(41);
    }
    st.wb(41);
    return;
  }
  if (dst == TY_U8) {
    st.w("((uint32_t)(" as u8*);
    emitCastInner(st, expr, src, TY_U32);
    st.w(") & 0xffu)" as u8*);
    return;
  }
  if (dst == TY_U16) {
    st.w("((uint32_t)(" as u8*);
    emitCastInner(st, expr, src, TY_U32);
    st.w(") & 0xffffu)" as u8*);
    return;
  }
  if (dst == TY_I8) {
    st.w("((int32_t)(int8_t)(" as u8*);
    emitCastInner(st, expr, src, TY_I32);
    st.w("))" as u8*);
    return;
  }
  if (dst == TY_I16) {
    st.w("((int32_t)(int16_t)(" as u8*);
    emitCastInner(st, expr, src, TY_I32);
    st.w("))" as u8*);
    return;
  }
  emitCastInner(st, expr, src, dst);
}

function emitCastInner(st: C23State, expr: AstNode?, src: i32, dst: i32): void {
  if (dst == TY_F64) {
    st.w("((double)" as u8*);
    if (src == TY_U64) st.w("(uint64_t)(" as u8*);
    else if (src == TY_I64) st.w("(int64_t)(" as u8*);
    else if (isUnsigned32Ty(src)) st.w("(uint32_t)(" as u8*);
    else if (src != TY_F64 && src != TY_F32) st.w("(int32_t)(" as u8*);
    else st.wb(40);
    emitExprC23(st, expr);
    st.w("))" as u8*);
    return;
  }
  if (dst == TY_F32) {
    st.w("((float)" as u8*);
    if (src == TY_U64) st.w("(uint64_t)(" as u8*);
    else if (src == TY_I64) st.w("(int64_t)(" as u8*);
    else if (isUnsigned32Ty(src)) st.w("(uint32_t)(" as u8*);
    else if (src != TY_F64 && src != TY_F32) st.w("(int32_t)(" as u8*);
    else st.wb(40);
    emitExprC23(st, expr);
    st.w("))" as u8*);
    return;
  }
  if (dst == TY_I64) {
    st.w("((int64_t)" as u8*);
    if (src != TY_I64 && src != TY_U64 && src != TY_F64 && src != TY_F32) {
      if (isUnsigned32Ty(src)) st.w("(uint32_t)(" as u8*);
      else st.w("(int32_t)(" as u8*);
      emitExprC23(st, expr);
      st.w("))" as u8*);
      return;
    }
    st.wb(40);
    emitExprC23(st, expr);
    st.w("))" as u8*);
    return;
  }
  if (dst == TY_U64) {
    st.w("((uint64_t)" as u8*);
    if (src != TY_I64 && src != TY_U64 && src != TY_F64 && src != TY_F32) {
      if (isUnsigned32Ty(src)) st.w("(uint32_t)(" as u8*);
      else st.w("(int32_t)(" as u8*);
      emitExprC23(st, expr);
      st.w("))" as u8*);
      return;
    }
    st.wb(40);
    emitExprC23(st, expr);
    st.w("))" as u8*);
    return;
  }
  if (isUnsigned32Ty(dst)) {
    st.w("((uint32_t)(" as u8*);
    emitExprC23(st, expr);
    st.w("))" as u8*);
    return;
  }
  st.w("((int32_t)(" as u8*);
  emitExprC23(st, expr);
  st.w("))" as u8*);
}

function emitStoreCall(st: C23State, ty: i32, addrExpr: u8*, valNode: AstNode?, valTmpName: u8*): void {
  switch (ty) {
    case TY_I8: { st.w("ms_store_i8(" as u8*); break; }
    case TY_U8: { st.w("ms_store_u8(" as u8*); break; }
    case TY_I16: { st.w("ms_store_i16(" as u8*); break; }
    case TY_U16: { st.w("ms_store_u16(" as u8*); break; }
    case TY_F32: { st.w("ms_store_f32(" as u8*); break; }
    case TY_F64: { st.w("ms_store_f64(" as u8*); break; }
    case TY_I64: { st.w("ms_store_i64(" as u8*); break; }
    case TY_U64: { st.w("ms_store_u64(" as u8*); break; }
    case TY_V128:
    case TY_F32X4:
    case TY_F64X2:
    case TY_I32X4: { st.w("ms_v128_store(" as u8*); break; }
    case TY_I32:
    case TY_BOOL: { st.w("ms_store_i32(" as u8*); break; }
    default: { st.w("ms_store_u32(" as u8*); break; }
  }
  st.w(addrExpr);
  st.w(", " as u8*);
  if (valNode != null) {
    if (isSimdVecType(ty)) emitCoercedValue(st, valNode, TY_V128);
    else emitCoercedValue(st, valNode, ty);
  } else {
    if (isSimdVecType(ty) && ty != TY_V128) {
      st.w("ms_v128_from_" as u8*);
      st.w(vecCanonName(ty));
      st.wb(40);
      st.w(valTmpName);
      st.wb(41);
    } else {
      st.w(valTmpName);
    }
  }
  st.wb(41);
}

function emitLoadFromAddr(st: C23State, ty: i32, addrExpr: u8*): void {
  switch (ty) {
    case TY_I8: { st.w("ms_load_i8(" as u8*); break; }
    case TY_U8: { st.w("ms_load_u8(" as u8*); break; }
    case TY_I16: { st.w("ms_load_i16(" as u8*); break; }
    case TY_U16: { st.w("ms_load_u16(" as u8*); break; }
    case TY_F32: { st.w("ms_load_f32(" as u8*); break; }
    case TY_F64: { st.w("ms_load_f64(" as u8*); break; }
    case TY_I64: { st.w("ms_load_i64(" as u8*); break; }
    case TY_U64: { st.w("ms_load_u64(" as u8*); break; }
    case TY_V128: { st.w("ms_v128_load(" as u8*); break; }
    case TY_F32X4: { st.w("ms_f32x4_from_v128(ms_v128_load(" as u8*); break; }
    case TY_F64X2: { st.w("ms_f64x2_from_v128(ms_v128_load(" as u8*); break; }
    case TY_I32X4: { st.w("ms_i32x4_from_v128(ms_v128_load(" as u8*); break; }
    case TY_I32:
    case TY_BOOL: { st.w("ms_load_i32(" as u8*); break; }
    default: { st.w("ms_load_u32(" as u8*); break; }
  }
  st.w(addrExpr);
  st.wb(41);
  if (ty == TY_F32X4 || ty == TY_F64X2 || ty == TY_I32X4) st.wb(41);
}

function emitCompoundOp(st: C23State, op: i32, ty: i32, curExpr: u8*, rhsExpr: u8*): void {
  let isSub = op == TK_MINUSEQ;
  let isMul = op == TK_STAREQ;
  let isDiv = op == TK_SLASHEQ;
  let isRem = op == TK_PERCENTEQ;
  let isAnd = op == TK_AMPEQ;
  let isOr = op == TK_PIPEEQ;
  let isXor = op == TK_CARETEQ;
  if (ty == TY_F64 || ty == TY_F32) {
    st.wb(40);
    st.w(curExpr);
    if (isSub) st.w(" - " as u8*);
    else if (isMul) st.w(" * " as u8*);
    else if (isDiv) st.w(" / " as u8*);
    else st.w(" + " as u8*);
    st.w(rhsExpr);
    st.wb(41);
    return;
  }
  if (ty == TY_I64 || ty == TY_U64) {
    let u = ty == TY_U64;
    if (isDiv) {
      st.w(("ms_i64_div_u(" as u8*) if u else ("ms_i64_div_s(" as u8*));
      st.w(curExpr); st.w(", " as u8*); st.w(rhsExpr); st.wb(41); return;
    }
    if (isRem) {
      st.w(("ms_i64_rem_u(" as u8*) if u else ("ms_i64_rem_s(" as u8*));
      st.w(curExpr); st.w(", " as u8*); st.w(rhsExpr); st.wb(41); return;
    }
    st.w(("((int64_t)(" as u8*) if !u else ("((uint64_t)(" as u8*));
    st.w("(uint64_t)(" as u8*); st.w(curExpr); st.wb(41);
    if (isSub) st.w(" - " as u8*);
    else if (isMul) st.w(" * " as u8*);
    else if (isAnd) st.w(" & " as u8*);
    else if (isOr) st.w(" | " as u8*);
    else if (isXor) st.w(" ^ " as u8*);
    else st.w(" + " as u8*);
    st.w("(uint64_t)(" as u8*); st.w(rhsExpr); st.w(")))" as u8*);
    return;
  }
  let u32 = isUnsigned32Ty(ty);
  if (isDiv) {
    st.w(("ms_i32_div_u(" as u8*) if u32 else ("ms_i32_div_s(" as u8*));
    st.w(curExpr); st.w(", " as u8*); st.w(rhsExpr); st.wb(41); return;
  }
  if (isRem) {
    st.w(("ms_i32_rem_u(" as u8*) if u32 else ("ms_i32_rem_s(" as u8*));
    st.w(curExpr); st.w(", " as u8*); st.w(rhsExpr); st.wb(41); return;
  }
  st.w(("((uint32_t)(" as u8*) if u32 else ("((int32_t)(" as u8*));
  st.w("(uint32_t)(" as u8*); st.w(curExpr); st.wb(41);
  if (isSub) st.w(" - " as u8*);
  else if (isMul) st.w(" * " as u8*);
  else if (isAnd) st.w(" & " as u8*);
  else if (isOr) st.w(" | " as u8*);
  else if (isXor) st.w(" ^ " as u8*);
  else st.w(" + " as u8*);
  st.w("(uint32_t)(" as u8*); st.w(rhsExpr); st.w(")))" as u8*);
}

function emitStackOrSpillExpr(st: C23State, sizeExpr: AstNode?, fixedSize: i32, zeroFill: bool): void {
  let tid = st.nextTmp();
  let useSpillFn = st.scratchAllocFnIdx if st.scratchAllocFnIdx >= 0 else st.allocFnIdx;
  if (st.isPoolInternal != 0) useSpillFn = -1;
  st.w("({ uint32_t __sz" as u8*); st.wi(tid); st.w(" = " as u8*);
  if (sizeExpr != null) {
    let align = st.stackAlign if st.stackAlign > 0 else 8;
    st.w("({ int32_t __rs" as u8*); st.wi(tid); st.w(" = (int32_t)(" as u8*);
    emitExprC23(st, sizeExpr);
    st.w("); __rs" as u8*); st.wi(tid); st.w(" <= 0 ? " as u8*);
    st.wi(align); st.w("u : (((uint32_t)__rs" as u8*); st.wi(tid);
    st.w(" + " as u8*); st.wi(align - 1); st.w("u) & ~" as u8*);
    st.wi(align - 1); st.w("u); }); " as u8*);
  } else {
    let align = st.stackAlign if st.stackAlign > 0 else 8;
    let aligned = fixedSize if fixedSize > 0 else align;
    st.wu(aligned as u32);
    st.w("u; " as u8*);
  }
  st.w("uint32_t __p" as u8*); st.wi(tid); st.w("; " as u8*);
  st.w("if (__sz" as u8*); st.wi(tid); st.w(" <= MS_STACK_ALLOC_LIMIT && __ms_sp + __sz" as u8*);
  st.wi(tid); st.w(" <= __ms_sp_limit && __ms_sp + __sz" as u8*);
  st.wi(tid); st.w(" >= __ms_sp) { __p" as u8*); st.wi(tid);
  st.w(" = __ms_sp; __ms_sp += __sz" as u8*); st.wi(tid);
  if (zeroFill) {
    st.w("; ms_mem_zero(__p" as u8*); st.wi(tid); st.w(", __sz" as u8*); st.wi(tid); st.w("); " as u8*);
  } else {
    st.w("; " as u8*);
  }
  st.w("} else { " as u8*);
  if (useSpillFn >= 0) {
    st.w("__p" as u8*); st.wi(tid); st.w(" = (uint32_t)" as u8*);
    st.writeFnName(useSpillFn);
    st.w("(__sz" as u8*); st.wi(tid); st.w(");" as u8*);
    if (zeroFill) {
      st.w(" ms_mem_zero(__p" as u8*); st.wi(tid); st.w(", __sz" as u8*); st.wi(tid); st.w(");" as u8*);
    }
  } else {
    st.w("__p" as u8*); st.wi(tid); st.w(" = ms_bump_alloc(__sz" as u8*); st.wi(tid); st.w(");" as u8*);
    if (zeroFill) {
      st.w(" ms_mem_zero(__p" as u8*); st.wi(tid); st.w(", __sz" as u8*); st.wi(tid); st.w(");" as u8*);
    }
  }
  st.w(" } __p" as u8*); st.wi(tid); st.w("; })" as u8*);
}

function emitIndexAddrC23(st: C23State, idxNode: AstNode): void {
  let elemSize = idxNode.resolvedIdx if idxNode.resolvedIdx > 0 else 4;
  let base = idxNode.left;
  if (st.checkBounds != 0 && idxNode.op == 1 && base != null) {
    let tid = st.nextTmp();
    if (idxNode.extLen > 0) {
      st.w("({ uint32_t __bp" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
      emitExprC23(st, base);
      st.w("); int32_t __ix" as u8*); st.wi(tid); st.w(" = (int32_t)(" as u8*);
      emitExprC23(st, idxNode.right);
      st.w("); if (MS_UNLIKELY((uint32_t)__ix" as u8*); st.wi(tid); st.w(" >= " as u8*);
      st.wu(idxNode.extLen as u32);
      st.w("u)) __ms_trap(); __bp" as u8*); st.wi(tid); st.w(" + (uint32_t)__ix" as u8*);
      st.wi(tid);
      if (elemSize > 1) {
        st.w(" * " as u8*);
        st.wu(elemSize as u32);
        st.wb(117);
      }
      st.w("; })" as u8*);
      return;
    }
    let obj = base.left;
    if (
      base.kind == NodeKind.Member &&
      base.resolvedIdx == 0 &&
      base.nameLen == 4 &&
      bytesSliceEqual(base.namePtr, 4, "data" as usize, 4) &&
      obj != null
    ) {
      let boundOff = 8 if idxNode.extLen == -8 else 4;
      st.w("({ uint32_t __ob" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
      emitExprC23(st, obj);
      st.w("); int32_t __ix" as u8*); st.wi(tid); st.w(" = (int32_t)(" as u8*);
      emitExprC23(st, idxNode.right);
      st.w("); if (MS_UNLIKELY(__ix" as u8*); st.wi(tid); st.w(" < 0 || __ix" as u8*); st.wi(tid);
      st.w(" >= ms_load_i32(__ob" as u8*); st.wi(tid); st.w(" + " as u8*); st.wu(boundOff as u32);
      st.w("u))) __ms_trap(); ms_load_u32(__ob" as u8*); st.wi(tid);
      st.w(") + (uint32_t)__ix" as u8*); st.wi(tid);
      if (elemSize > 1) {
        st.w(" * " as u8*);
        st.wu(elemSize as u32);
        st.wb(117);
      }
      st.w("; })" as u8*);
      return;
    }
  }
  st.w("((uint32_t)(" as u8*);
  emitExprC23(st, base);
  st.w(") + (uint32_t)(" as u8*);
  emitExprC23(st, idxNode.right);
  st.wb(41);
  if (elemSize > 1) {
    st.w(" * " as u8*);
    st.wu(elemSize as u32);
    st.wb(117);
  }
  st.wb(41);
}

function emitAtomicTypeName(st: C23State, elemTy: i32): void {
  if (elemTy == TY_I64) st.w("int64_t" as u8*);
  else if (elemTy == TY_U64) st.w("uint64_t" as u8*);
  else if (elemTy == TY_I8) st.w("int8_t" as u8*);
  else if (elemTy == TY_U8) st.w("uint8_t" as u8*);
  else if (elemTy == TY_I16) st.w("int16_t" as u8*);
  else if (elemTy == TY_U16) st.w("uint16_t" as u8*);
  else if (isUnsigned32Ty(elemTy)) st.w("uint32_t" as u8*);
  else st.w("int32_t" as u8*);
}

function emitBinaryC23(st: C23State, node: AstNode): void {
  let op = node.op;
  let lNode = node.left;
  let rNode = node.right;
  if (op == TK_ANDAND) {
    st.w("((" as u8*); emitExprC23(st, lNode); st.w(") != 0 && (" as u8*); emitExprC23(st, rNode); st.w(") != 0)" as u8*);
    return;
  }
  if (op == TK_OROR) {
    st.w("((" as u8*); emitExprC23(st, lNode); st.w(") != 0 || (" as u8*); emitExprC23(st, rNode); st.w(") != 0)" as u8*);
    return;
  }
  let lt = lNode.resolvedType if lNode != null else TY_I32;
  let rt = rNode.resolvedType if rNode != null else TY_I32;
  let opTy = node.intVal;

  if (opTy == TY_F64 || opTy == TY_F32) {
    let castS = ("((double)" as u8*) if opTy == TY_F64 else ("((float)" as u8*);
    let isCmp = op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_GT || op == TK_LTE || op == TK_GTE;
    st.wb(40);
    if (isCmp) st.w("(int32_t)(" as u8*);
    st.w(castS);
    if (isUnsigned32Ty(lt)) st.w("(uint32_t)(" as u8*);
    else if (lt == TY_U64) st.w("(uint64_t)(" as u8*);
    else if (lt == TY_I64) st.w("(int64_t)(" as u8*);
    else if (lt != TY_F64 && lt != TY_F32) st.w("(int32_t)(" as u8*);
    else st.wb(40);
    emitExprC23(st, lNode);
    st.w("))" as u8*);
    if (op == TK_PLUS) st.w(" + " as u8*);
    else if (op == TK_MINUS) st.w(" - " as u8*);
    else if (op == TK_STAR) st.w(" * " as u8*);
    else if (op == TK_SLASH) st.w(" / " as u8*);
    else if (op == TK_EQEQ) st.w(" == " as u8*);
    else if (op == TK_NEQ) st.w(" != " as u8*);
    else if (op == TK_LT) st.w(" < " as u8*);
    else if (op == TK_GT) st.w(" > " as u8*);
    else if (op == TK_LTE) st.w(" <= " as u8*);
    else if (op == TK_GTE) st.w(" >= " as u8*);
    st.w(castS);
    if (isUnsigned32Ty(rt)) st.w("(uint32_t)(" as u8*);
    else if (rt == TY_U64) st.w("(uint64_t)(" as u8*);
    else if (rt == TY_I64) st.w("(int64_t)(" as u8*);
    else if (rt != TY_F64 && rt != TY_F32) st.w("(int32_t)(" as u8*);
    else st.wb(40);
    emitExprC23(st, rNode);
    st.w("))" as u8*);
    if (isCmp) st.wb(41);
    st.wb(41);
    return;
  }

  if (opTy == TY_I64 || opTy == TY_U64) {
    let u64 = opTy == TY_U64;
    if (op == TK_SLASH) {
      st.w(("ms_i64_div_u(" as u8*) if u64 else ("ms_i64_div_s(" as u8*));
      emitCastInner(st, lNode, lt, opTy); st.w(", " as u8*); emitCastInner(st, rNode, rt, opTy); st.wb(41); return;
    }
    if (op == TK_PERCENT) {
      st.w(("ms_i64_rem_u(" as u8*) if u64 else ("ms_i64_rem_s(" as u8*));
      emitCastInner(st, lNode, lt, opTy); st.w(", " as u8*); emitCastInner(st, rNode, rt, opTy); st.wb(41); return;
    }
    if (op == TK_SHL) {
      st.w(("((uint64_t)((uint64_t)(" as u8*) if u64 else ("((int64_t)((uint64_t)(" as u8*));
      emitCastInner(st, lNode, lt, TY_U64);
      st.w(") << (((uint64_t)(" as u8*);
      emitCastInner(st, rNode, rt, TY_U64);
      st.w(")) & 63u)))" as u8*);
      return;
    }
    if (op == TK_SHR) {
      if (u64) {
        st.w("((uint64_t)(" as u8*);
        emitCastInner(st, lNode, lt, TY_U64);
        st.w(") >> (((uint64_t)(" as u8*);
        emitCastInner(st, rNode, rt, TY_U64);
        st.w(")) & 63u))" as u8*);
      } else {
        st.w("ms_i64_shr_s(" as u8*);
        emitCastInner(st, lNode, lt, TY_I64);
        st.w(", " as u8*);
        emitCastInner(st, rNode, rt, TY_I64);
        st.wb(41);
      }
      return;
    }
    let isCmp64 = op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_GT || op == TK_LTE || op == TK_GTE;
    if (isCmp64) {
      st.w("((int32_t)(" as u8*);
      emitCastInner(st, lNode, lt, opTy);
      if (op == TK_EQEQ) st.w(" == " as u8*);
      else if (op == TK_NEQ) st.w(" != " as u8*);
      else if (op == TK_LT) st.w(" < " as u8*);
      else if (op == TK_GT) st.w(" > " as u8*);
      else if (op == TK_LTE) st.w(" <= " as u8*);
      else if (op == TK_GTE) st.w(" >= " as u8*);
      emitCastInner(st, rNode, rt, opTy);
      st.w("))" as u8*);
      return;
    }
    st.w(("((uint64_t)(" as u8*) if u64 else ("((int64_t)(" as u8*));
    st.w("(uint64_t)(" as u8*); emitCastInner(st, lNode, lt, TY_U64); st.wb(41);
    if (op == TK_PLUS) st.w(" + " as u8*);
    else if (op == TK_MINUS) st.w(" - " as u8*);
    else if (op == TK_STAR) st.w(" * " as u8*);
    else if (op == TK_AMP) st.w(" & " as u8*);
    else if (op == TK_PIPE) st.w(" | " as u8*);
    else if (op == TK_CARET) st.w(" ^ " as u8*);
    st.w("(uint64_t)(" as u8*); emitCastInner(st, rNode, rt, TY_U64); st.w(")))" as u8*);
    return;
  }

  let isU32Op = (
    opTy == TY_U32 ||
    opTy == TY_USIZE ||
    isPtrType(opTy) ||
    lt == TY_U32 ||
    rt == TY_U32 ||
    lt == TY_USIZE ||
    rt == TY_USIZE ||
    isPtrType(lt) ||
    isPtrType(rt)
  );
  if (op == TK_SLASH) {
    st.w(("ms_i32_div_u(" as u8*) if isU32Op else ("ms_i32_div_s(" as u8*));
    if (isU32Op) { st.w("(uint32_t)(" as u8*); emitExprC23(st, lNode); st.w("), (uint32_t)(" as u8*); emitExprC23(st, rNode); st.w("))" as u8*); }
    else { st.w("(int32_t)(" as u8*); emitExprC23(st, lNode); st.w("), (int32_t)(" as u8*); emitExprC23(st, rNode); st.w("))" as u8*); }
    return;
  }
  if (op == TK_PERCENT) {
    st.w(("ms_i32_rem_u(" as u8*) if isU32Op else ("ms_i32_rem_s(" as u8*));
    if (isU32Op) { st.w("(uint32_t)(" as u8*); emitExprC23(st, lNode); st.w("), (uint32_t)(" as u8*); emitExprC23(st, rNode); st.w("))" as u8*); }
    else { st.w("(int32_t)(" as u8*); emitExprC23(st, lNode); st.w("), (int32_t)(" as u8*); emitExprC23(st, rNode); st.w("))" as u8*); }
    return;
  }
  if (op == TK_SHL) {
    st.w("((int32_t)(((uint32_t)(" as u8*);
    emitExprC23(st, lNode);
    st.w(")) << (((uint32_t)(" as u8*);
    emitExprC23(st, rNode);
    st.w(")) & 31u)))" as u8*);
    return;
  }
  if (op == TK_SHR) {
    if (isU32Op || node.resolvedType == TY_U32 || node.resolvedType == TY_USIZE) {
      st.w("(((uint32_t)(" as u8*);
      emitExprC23(st, lNode);
      st.w(")) >> (((uint32_t)(" as u8*);
      emitExprC23(st, rNode);
      st.w(")) & 31u))" as u8*);
    } else {
      st.w("ms_i32_shr_s((int32_t)(" as u8*);
      emitExprC23(st, lNode);
      st.w("), (int32_t)(" as u8*);
      emitExprC23(st, rNode);
      st.w("))" as u8*);
    }
    return;
  }
  let isCmp32 = op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_GT || op == TK_LTE || op == TK_GTE;
  if (isCmp32) {
    st.w("((int32_t)(" as u8*);
    if (isU32Op) st.w("(uint32_t)(" as u8*); else st.w("(int32_t)(" as u8*);
    emitExprC23(st, lNode); st.wb(41);
    if (op == TK_EQEQ) st.w(" == " as u8*);
    else if (op == TK_NEQ) st.w(" != " as u8*);
    else if (op == TK_LT) st.w(" < " as u8*);
    else if (op == TK_GT) st.w(" > " as u8*);
    else if (op == TK_LTE) st.w(" <= " as u8*);
    else if (op == TK_GTE) st.w(" >= " as u8*);
    if (isU32Op) st.w("(uint32_t)(" as u8*); else st.w("(int32_t)(" as u8*);
    emitExprC23(st, rNode); st.w(")))" as u8*);
    return;
  }
  let resU = isUnsigned32Ty(node.resolvedType);
  if (getSanitizeOverflow() != 0 && !resU && !isU32Op && (op == TK_PLUS || op == TK_MINUS || op == TK_STAR)) {
    if (op == TK_PLUS) st.w("ms_checked_add_i32((int32_t)(" as u8*);
    else if (op == TK_MINUS) st.w("ms_checked_sub_i32((int32_t)(" as u8*);
    else st.w("ms_checked_mul_i32((int32_t)(" as u8*);
    emitExprC23(st, lNode);
    st.w("), (int32_t)(" as u8*);
    emitExprC23(st, rNode);
    st.w("))" as u8*);
    return;
  }
  st.w(("((uint32_t)(" as u8*) if resU else ("((int32_t)(" as u8*));
  st.w("(uint32_t)(" as u8*); emitExprC23(st, lNode); st.wb(41);
  if (op == TK_PLUS) st.w(" + " as u8*);
  else if (op == TK_MINUS) st.w(" - " as u8*);
  else if (op == TK_STAR) st.w(" * " as u8*);
  else if (op == TK_AMP) st.w(" & " as u8*);
  else if (op == TK_PIPE) st.w(" | " as u8*);
  else if (op == TK_CARET) st.w(" ^ " as u8*);
  st.w("(uint32_t)(" as u8*); emitExprC23(st, rNode); st.w(")))" as u8*);
}

function emitAssignC23(st: C23State, node: AstNode): void {
  let lhs = node.left;
  if (lhs == null) return;
  let op = node.op;
  let isCompound = op != TK_EQ;
  let tid = st.nextTmp();

  if (lhs.kind == NodeKind.Ident) {
    let valStructCopySz = lhs.intVal;
    if (valStructCopySz == 0 && lhs.resolvedIdx < 0 && op == TK_EQ) {
      valStructCopySz = findValueStructSize(st.ctx.firstStruct, lhs.resolvedType);
    }
    if (valStructCopySz > 0 && op == TK_EQ) {
      if (lhs.resolvedIdx >= 0) {
        st.w("({ uint32_t __rs" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
        emitExprC23(st, node.right);
        st.w("); if (" as u8*); st.writeLocalName(lhs.resolvedIdx);
        st.w(") ms_mem_copy(" as u8*); st.writeLocalName(lhs.resolvedIdx);
        st.w(", __rs" as u8*); st.wi(tid); st.w(", " as u8*); st.wu(valStructCopySz as u32);
        st.w("u); else " as u8*); st.writeLocalName(lhs.resolvedIdx);
        st.w(" = __rs" as u8*); st.wi(tid); st.w("; " as u8*);
        st.writeLocalName(lhs.resolvedIdx); st.w("; })" as u8*);
        return;
      } else {
        let gIdx = -(lhs.resolvedIdx + 1);
        let aligned = (valStructCopySz + 7) & ~7;
        st.w("({ uint32_t __rs" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
        emitExprC23(st, node.right);
        st.w("); if (!" as u8*); st.writeGlobName(gIdx); st.w(") { " as u8*);
        if (st.allocFnIdx >= 0) {
          st.writeGlobName(gIdx); st.w(" = (uint32_t)" as u8*);
          st.writeFnName(st.allocFnIdx); st.wb(40); st.wu(aligned as u32); st.w("u);" as u8*);
        } else {
          st.writeGlobName(gIdx); st.w(" = ms_bump_alloc(" as u8*); st.wu(aligned as u32); st.w("u);" as u8*);
        }
        st.w(" } ms_mem_copy(" as u8*); st.writeGlobName(gIdx);
        st.w(", __rs" as u8*); st.wi(tid); st.w(", " as u8*); st.wu(valStructCopySz as u32);
        st.w("u); " as u8*); st.writeGlobName(gIdx); st.w("; })" as u8*);
        return;
      }
    }
    let lhsTy = lhs.resolvedType;
    if (lhs.resolvedIdx >= 0) {
      lhsTy = st.getLocalType(lhs.resolvedIdx);
    } else {
      lhsTy = st.getGlobalType(-(lhs.resolvedIdx + 1));
    }
    st.wb(40);
    if (lhs.resolvedIdx >= 0) st.writeLocalName(lhs.resolvedIdx);
    else st.writeGlobName(-(lhs.resolvedIdx + 1));
    st.w(" = " as u8*);
    if (isCompound) {
      let curBuf = new ByteBuffer(32);
      if (lhs.resolvedIdx >= 0) { curBuf.writeString("msl_" as u8*); curBuf.writeDecimalI32(lhs.resolvedIdx); }
      else {
        let gIdx = -(lhs.resolvedIdx + 1);
        curBuf.writeString("msg_" as u8*); curBuf.writeDecimalI32(gIdx); curBuf.writeByte(95);
        if (gIdx >= 0 && gIdx < st.globCount) {
          let np = (st.globNodes as usize*)[gIdx];
          if (np != 0) {
            let gn = np as AstNode;
            let s = gn.namePtr as u8*;
            let k = 0;
            while (k < gn.nameLen) {
              let ch = s[k] as i32;
              if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch == 95) curBuf.writeByte(ch);
              else curBuf.writeByte(95);
              k += 1;
            }
          }
        }
      }
      curBuf.writeByte(0);
      let rhsBuf = new ByteBuffer(64);
      let savedOut = st.out;
      st.out = rhsBuf;
      emitCoercedValue(st, node.right, lhs.resolvedType);
      st.out = savedOut;
      rhsBuf.writeByte(0);
      emitCompoundOp(st, op, lhs.resolvedType, curBuf.data, rhsBuf.data);
    } else {
      emitCoercedValue(st, node.right, lhsTy);
    }
    st.wb(41);
    return;
  }

  if (lhs.kind == NodeKind.Member) {
    if (lhs.intVal > 0 && op == TK_EQ) {
      st.w("({ uint32_t __dp" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
      emitExprC23(st, lhs.left);
      st.wb(41);
      if (lhs.resolvedIdx != 0) { st.w(" + " as u8*); st.wu(lhs.resolvedIdx as u32); st.wb(117); }
      st.w("; uint32_t __sp" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
      emitExprC23(st, node.right);
      st.w("); ms_mem_copy(__dp" as u8*); st.wi(tid); st.w(", __sp" as u8*); st.wi(tid);
      st.w(", " as u8*); st.wu(lhs.intVal as u32); st.w("u); 0; })" as u8*);
      return;
    }
    let mTy = lhs.resolvedType;
    st.w("({ uint32_t __ap" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
    emitExprC23(st, lhs.left);
    st.wb(41);
    if (lhs.resolvedIdx != 0) { st.w(" + " as u8*); st.wu(lhs.resolvedIdx as u32); st.wb(117); }
    st.w("; " as u8*);
    st.w(cTypeStr(mTy));
    st.w(" __tv" as u8*); st.wi(tid); st.w(" = " as u8*);
    let aBuf = new ByteBuffer(32);
    aBuf.writeString("__ap" as u8*); aBuf.writeDecimalI32(tid); aBuf.writeByte(0);
    let tvBuf = new ByteBuffer(32);
    tvBuf.writeString("__tv" as u8*); tvBuf.writeDecimalI32(tid); tvBuf.writeByte(0);
    if (isCompound) {
      let cBuf = new ByteBuffer(64);
      let rBuf = new ByteBuffer(64);
      let savedOut = st.out;
      st.out = cBuf;
      emitLoadFromAddr(st, mTy, aBuf.data);
      st.out = rBuf;
      emitCoercedValue(st, node.right, mTy);
      st.out = savedOut;
      cBuf.writeByte(0); rBuf.writeByte(0);
      emitCompoundOp(st, op, mTy, cBuf.data, rBuf.data);
    } else {
      emitCoercedValue(st, node.right, mTy);
    }
    st.w("; " as u8*);
    emitStoreCall(st, mTy, aBuf.data, null, tvBuf.data);
    st.w("; __tv" as u8*); st.wi(tid); st.w("; })" as u8*);
    return;
  }

  if (lhs.kind == NodeKind.Index) {
    if (lhs.intVal > 0 && op == TK_EQ) {
      st.w("({ uint32_t __dp" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
      emitIndexAddrC23(st, lhs);
      st.w("); uint32_t __sp" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
      emitExprC23(st, node.right);
      st.w("); ms_mem_copy(__dp" as u8*); st.wi(tid); st.w(", __sp" as u8*); st.wi(tid);
      st.w(", " as u8*); st.wu(lhs.intVal as u32); st.w("u); 0; })" as u8*);
      return;
    }
    let eTy = lhs.resolvedType;
    st.w("({ uint32_t __ap" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
    emitIndexAddrC23(st, lhs);
    st.w("); " as u8*);
    st.w(cTypeStr(eTy));
    st.w(" __tv" as u8*); st.wi(tid); st.w(" = " as u8*);
    let aBuf = new ByteBuffer(32);
    aBuf.writeString("__ap" as u8*); aBuf.writeDecimalI32(tid); aBuf.writeByte(0);
    let tvBuf = new ByteBuffer(32);
    tvBuf.writeString("__tv" as u8*); tvBuf.writeDecimalI32(tid); tvBuf.writeByte(0);
    if (isCompound) {
      let cBuf = new ByteBuffer(64);
      let rBuf = new ByteBuffer(64);
      let savedOut = st.out;
      st.out = cBuf;
      emitLoadFromAddr(st, eTy, aBuf.data);
      st.out = rBuf;
      emitCoercedValue(st, node.right, eTy);
      st.out = savedOut;
      cBuf.writeByte(0); rBuf.writeByte(0);
      emitCompoundOp(st, op, eTy, cBuf.data, rBuf.data);
    } else {
      emitCoercedValue(st, node.right, eTy);
    }
    st.w("; " as u8*);
    emitStoreCall(st, eTy, aBuf.data, null, tvBuf.data);
    st.w("; __tv" as u8*); st.wi(tid); st.w("; })" as u8*);
    return;
  }

  if (lhs.kind == NodeKind.Unary && lhs.op == TK_STAR) {
    let pTy = lhs.resolvedType;
    st.w("({ uint32_t __ap" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
    emitExprC23(st, lhs.left);
    st.w("); " as u8*);
    st.w(cTypeStr(pTy));
    st.w(" __tv" as u8*); st.wi(tid); st.w(" = " as u8*);
    let aBuf = new ByteBuffer(32);
    aBuf.writeString("__ap" as u8*); aBuf.writeDecimalI32(tid); aBuf.writeByte(0);
    let tvBuf = new ByteBuffer(32);
    tvBuf.writeString("__tv" as u8*); tvBuf.writeDecimalI32(tid); tvBuf.writeByte(0);
    if (isCompound) {
      let cBuf = new ByteBuffer(64);
      let rBuf = new ByteBuffer(64);
      let savedOut = st.out;
      st.out = cBuf;
      emitLoadFromAddr(st, pTy, aBuf.data);
      st.out = rBuf;
      emitCoercedValue(st, node.right, pTy);
      st.out = savedOut;
      cBuf.writeByte(0); rBuf.writeByte(0);
      emitCompoundOp(st, op, pTy, cBuf.data, rBuf.data);
    } else {
      emitCoercedValue(st, node.right, pTy);
    }
    st.w("; " as u8*);
    emitStoreCall(st, pTy, aBuf.data, null, tvBuf.data);
    st.w("; __tv" as u8*); st.wi(tid); st.w("; })" as u8*);
  }
}

function emitRecordOrArrayLitC23(st: C23State, node: AstNode): void {
  let k = node.kind;
  let size = node.resolvedIdx if node.resolvedIdx > 0 else (8 if k == NodeKind.RecordLit else 4);
  let valStructStride = 0;
  if (k == NodeKind.ArrayLit) {
    let arrSize = 0;
    let eScan = node.firstChild;
    while (eScan != null) {
      if (eScan.kind == NodeKind.RecordLit && eScan.op == 1 && eScan.resolvedIdx > 0) {
        valStructStride = eScan.resolvedIdx;
        break;
      }
      if (eScan.intVal > 0 && (eScan.kind == NodeKind.Member || eScan.kind == NodeKind.Index || eScan.kind == NodeKind.Ident)) {
        valStructStride = eScan.intVal;
        break;
      }
      eScan = eScan.next;
    }
    if (valStructStride == 0) {
      let fe = node.firstChild;
      if (fe != null) valStructStride = findValueStructSize(st.ctx.firstStruct, fe.resolvedType);
    }
    if (valStructStride == 0 && node.intVal > 0 && node.resolvedIdx > node.intVal * 4) {
      let fe = node.firstChild;
      if (fe != null && isStructId(fe.resolvedType)) valStructStride = node.resolvedIdx / node.intVal;
    }
    let targetElemTy = arrayElemType(node.resolvedType) if isArrayType(node.resolvedType) else 0;
    eScan = node.firstChild;
    while (eScan != null) {
      let eTy = eScan.resolvedType;
      let sTy = targetElemTy if (targetElemTy != 0 && !isStructId(eTy) && !isArrayType(eTy)) else eTy;
      if (valStructStride > 0 && isStructId(eTy)) arrSize += valStructStride;
      else if (sTy == TY_F64 || sTy == TY_I64 || sTy == TY_U64) arrSize += 8;
      else if (sTy == TY_I8 || sTy == TY_U8) arrSize += 1;
      else if (sTy == TY_I16 || sTy == TY_U16) arrSize += 2;
      else arrSize += 4;
      eScan = eScan.next;
    }
    if (arrSize > 0) size = arrSize;
  }
  let alignedSize = (size + 7) & ~7;
  let tid = st.nextTmp();
  st.w("({ uint32_t __obj" as u8*); st.wi(tid); st.w(" = " as u8*);
  if (k == NodeKind.RecordLit && node.op == 1) {
    emitStackOrSpillExpr(st, null, alignedSize, true);
  } else if (st.allocFnIdx >= 0 && st.isPoolInternal == 0) {
    st.w("({ uint32_t __a" as u8*); st.wi(tid); st.w(" = (uint32_t)" as u8*);
    st.writeFnName(st.allocFnIdx); st.wb(40); st.wu(size as u32);
    st.w("u); ms_mem_zero(__a" as u8*); st.wi(tid); st.w(", " as u8*);
    st.wu(size as u32); st.w("u); __a" as u8*); st.wi(tid); st.w("; })" as u8*);
  } else {
    st.w("({ uint32_t __b" as u8*); st.wi(tid);
    st.w(" = ms_bump_alloc(" as u8*); st.wu(alignedSize as u32);
    st.w("u); ms_mem_zero(__b" as u8*); st.wi(tid); st.w(", " as u8*);
    st.wu(size as u32); st.w("u); __b" as u8*); st.wi(tid); st.w("; })" as u8*);
  }
  st.w("; " as u8*);

  if (k == NodeKind.RecordLit) {
    let prop = node.firstChild;
    while (prop != null) {
      let pr = prop.right;
      if (prop.kind == NodeKind.Prop && pr != null) {
        if (prop.intVal > 0) {
          st.w("ms_mem_copy(__obj" as u8*); st.wi(tid);
          if (prop.resolvedIdx != 0) { st.w(" + " as u8*); st.wu(prop.resolvedIdx as u32); st.wb(117); }
          st.w(", (uint32_t)(" as u8*);
          emitExprC23(st, pr);
          st.w("), " as u8*); st.wu(prop.intVal as u32); st.w("u); " as u8*);
        } else {
          let pBuf = new ByteBuffer(48);
          pBuf.writeString("__obj" as u8*); pBuf.writeDecimalI32(tid);
          if (prop.resolvedIdx != 0) { pBuf.writeString(" + " as u8*); pBuf.writeDecimalU64(prop.resolvedIdx as u64); pBuf.writeByte(117); }
          pBuf.writeByte(0);
          emitStoreCall(st, prop.resolvedType, pBuf.data, pr, "" as u8*);
          st.w("; " as u8*);
        }
      }
      prop = prop.next;
    }
  } else {
    let targetElemTy = arrayElemType(node.resolvedType) if isArrayType(node.resolvedType) else 0;
    let elem = node.firstChild;
    let off = 0;
    while (elem != null) {
      let eTy = elem.resolvedType;
      let sTy = targetElemTy if (targetElemTy != 0 && !isStructId(eTy) && !isArrayType(eTy)) else eTy;
      let elemStride = valStructStride if (valStructStride > 0 && isStructId(eTy)) else 0;
      if (elemStride == 0 && elem.kind == NodeKind.RecordLit && elem.op == 1 && elem.resolvedIdx > 0) {
        elemStride = elem.resolvedIdx;
      }
      if (elemStride > 0) {
        st.w("ms_mem_copy(__obj" as u8*); st.wi(tid);
        if (off != 0) { st.w(" + " as u8*); st.wu(off as u32); st.wb(117); }
        st.w(", (uint32_t)(" as u8*);
        emitExprC23(st, elem);
        st.w("), " as u8*); st.wu(elemStride as u32); st.w("u); " as u8*);
        off += elemStride;
      } else {
        let eBuf = new ByteBuffer(48);
        eBuf.writeString("__obj" as u8*); eBuf.writeDecimalI32(tid);
        if (off != 0) { eBuf.writeString(" + " as u8*); eBuf.writeDecimalU64(off as u64); eBuf.writeByte(117); }
        eBuf.writeByte(0);
        emitStoreCall(st, sTy, eBuf.data, elem, "" as u8*);
        st.w("; " as u8*);
        if (sTy == TY_F64 || sTy == TY_I64 || sTy == TY_U64) off += 8;
        else if (sTy == TY_I8 || sTy == TY_U8) off += 1;
        else if (sTy == TY_I16 || sTy == TY_U16) off += 2;
        else off += 4;
      }
      elem = elem.next;
    }
  }
  st.w("__obj" as u8*); st.wi(tid); st.w("; })" as u8*);
}

function emitDropArgs(st: C23State, firstArg: AstNode?): void {
  let a = firstArg;
  while (a != null) {
    st.w("(void)(" as u8*);
    emitExprC23(st, a);
    st.w("); " as u8*);
    a = a.next;
  }
}

function emitCallC23(st: C23State, node: AstNode): void {
  let id = node.resolvedIdx;
  let a0 = node.firstChild;
  let a1 = a0.next if a0 != null else null;
  let a2 = a1.next if a1 != null else null;
  let a3 = a2.next if a2 != null else null;

  if (id == BUILTIN_LOAD) {
    emitLoadExpr(st, node.resolvedType, 0, a0, 0);
    return;
  }
  if (id == BUILTIN_STORE) {
    let storeTy = TY_I32;
    let ex = node.extra;
    if (ex != null) storeTy = ex.resolvedType;
    else if (a0 != null && isPtrType(a0.resolvedType)) storeTy = ptrElemType(a0.resolvedType);
    else if (a1 != null) storeTy = a1.resolvedType;
    let tid = st.nextTmp();
    let ab = new ByteBuffer(24); ab.writeString("(uint32_t)__sp" as u8*); ab.writeDecimalI32(tid); ab.writeByte(0);
    st.w("({ uint32_t __sp" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
    emitExprC23(st, a0); st.w("); " as u8*);
    emitStoreCall(st, storeTy, ab.data, a1, "" as u8*);
    st.w("; })" as u8*);
    return;
  }
  if (id == BUILTIN_CHANGETYPE) {
    emitCoercedValue(st, a0, node.resolvedType);
    return;
  }
  if (id == BUILTIN_MEM_GROW) {
    st.w("ms_memory_grow((int32_t)(" as u8*);
    emitExprC23(st, a0);
    st.w("))" as u8*);
    return;
  }
  if (id == BUILTIN_MEM_COPY) {
    st.w("ms_mem_copy((uint32_t)(" as u8*); emitExprC23(st, a0);
    st.w("), (uint32_t)(" as u8*); emitExprC23(st, a1);
    st.w("), (uint32_t)(" as u8*); emitExprC23(st, a2);
    st.wb(41);
    return;
  }
  if (id == BUILTIN_MEM_FILL) {
    st.w("ms_mem_fill((uint32_t)(" as u8*); emitExprC23(st, a0);
    st.w("), (int32_t)(" as u8*); emitExprC23(st, a1);
    st.w("), (uint32_t)(" as u8*); emitExprC23(st, a2);
    st.wb(41);
    return;
  }
  if (id == BUILTIN_STACK_ALLOC) {
    emitStackOrSpillExpr(st, a0, 0, true);
    return;
  }
  if (id == BUILTIN_STATIC_ASSERT) {
    st.w("((void)0)" as u8*);
    return;
  }
  if (id == BUILTIN_TRAP) {
    st.w("__ms_trap()" as u8*);
    return;
  }

  // Volatile MMIO
  if (id == BUILTIN_VOLATILE_LOAD) {
    let ty = node.resolvedType;
    if (ty == TY_I8) st.w("((int32_t)(int8_t)ms_volatile_load_u8((uint32_t)(" as u8*);
    else if (ty == TY_U8) st.w("((uint32_t)ms_volatile_load_u8((uint32_t)(" as u8*);
    else if (ty == TY_I16) st.w("((int32_t)(int16_t)ms_volatile_load_u16((uint32_t)(" as u8*);
    else if (ty == TY_U16) st.w("((uint32_t)ms_volatile_load_u16((uint32_t)(" as u8*);
    else if (ty == TY_I64) st.w("((int64_t)ms_volatile_load_u64((uint32_t)(" as u8*);
    else if (ty == TY_U64) st.w("(ms_volatile_load_u64((uint32_t)(" as u8*);
    else if (ty == TY_F32) st.w("(ms_f32_from_bits(ms_volatile_load_u32((uint32_t)(" as u8*);
    else if (ty == TY_F64) st.w("(ms_f64_from_bits(ms_volatile_load_u64((uint32_t)(" as u8*);
    else if (ty == TY_I32 || ty == TY_BOOL) st.w("((int32_t)ms_volatile_load_u32((uint32_t)(" as u8*);
    else st.w("(ms_volatile_load_u32((uint32_t)(" as u8*);
    emitExprC23(st, a0);
    if (ty == TY_F32 || ty == TY_F64) st.w("))))" as u8*);
    else st.w(")))" as u8*);
    return;
  }
  if (id == BUILTIN_VOLATILE_STORE) {
    let storeTy = TY_I32;
    let ex = node.extra;
    if (ex != null) storeTy = ex.resolvedType;
    else if (a0 != null && isPtrType(a0.resolvedType)) storeTy = ptrElemType(a0.resolvedType);
    else if (a1 != null) storeTy = a1.resolvedType;
    if (storeTy == TY_I8 || storeTy == TY_U8) st.w("ms_volatile_store_u8((uint32_t)(" as u8*);
    else if (storeTy == TY_I16 || storeTy == TY_U16) st.w("ms_volatile_store_u16((uint32_t)(" as u8*);
    else if (storeTy == TY_I64 || storeTy == TY_U64 || storeTy == TY_F64) st.w("ms_volatile_store_u64((uint32_t)(" as u8*);
    else st.w("ms_volatile_store_u32((uint32_t)(" as u8*);
    emitExprC23(st, a0);
    st.w("), " as u8*);
    if (storeTy == TY_F32) { st.w("ms_f32_to_bits((float)(" as u8*); emitExprC23(st, a1); st.w("))" as u8*); }
    else if (storeTy == TY_F64) { st.w("ms_f64_to_bits((double)(" as u8*); emitExprC23(st, a1); st.w("))" as u8*); }
    else if (storeTy == TY_I8 || storeTy == TY_U8) { st.w("(uint8_t)(" as u8*); emitExprC23(st, a1); st.wb(41); }
    else if (storeTy == TY_I16 || storeTy == TY_U16) { st.w("(uint16_t)(" as u8*); emitExprC23(st, a1); st.wb(41); }
    else if (storeTy == TY_I64 || storeTy == TY_U64) { st.w("(uint64_t)(" as u8*); emitExprC23(st, a1); st.wb(41); }
    else { st.w("(uint32_t)(" as u8*); emitExprC23(st, a1); st.wb(41); }
    st.wb(41);
    return;
  }
  if (id == BUILTIN_IO_BARRIER) {
    st.w("ms_io_barrier()" as u8*);
    return;
  }

  // Atomics
  if (id == BUILTIN_ATOMIC_LOAD) {
    let elemTy = atomicElemTypeS0(node, a0, null);
    st.w("MS_ATOMIC_LOAD(" as u8*); emitAtomicTypeName(st, elemTy);
    st.w(", (uint32_t)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*);
    return;
  }
  if (id == BUILTIN_ATOMIC_STORE) {
    let elemTy = atomicElemTypeS0(node, a0, a1);
    st.w("MS_ATOMIC_STORE(" as u8*); emitAtomicTypeName(st, elemTy);
    st.w(", (uint32_t)(" as u8*); emitExprC23(st, a0); st.w("), " as u8*);
    emitCoercedValue(st, a1, elemTy); st.wb(41);
    return;
  }
  if (id == BUILTIN_ATOMIC_CAS) {
    let elemTy = atomicElemTypeS0(node, a0, a1);
    if (elemTy == TY_I64 || elemTy == TY_U64) st.w("ms_atomic_cas_i64(" as u8*);
    else if (elemTy == TY_I8) st.w("ms_atomic_cas_i8(" as u8*);
    else if (elemTy == TY_U8) st.w("ms_atomic_cas_u8(" as u8*);
    else if (elemTy == TY_I16) st.w("ms_atomic_cas_i16(" as u8*);
    else if (elemTy == TY_U16) st.w("ms_atomic_cas_u16(" as u8*);
    else st.w("ms_atomic_cas_i32(" as u8*);
    st.w("(uint32_t)(" as u8*); emitExprC23(st, a0); st.w("), " as u8*);
    emitCoercedValue(st, a1, elemTy); st.w(", " as u8*);
    emitCoercedValue(st, a2, elemTy); st.wb(41);
    return;
  }
  if (
    id == BUILTIN_ATOMIC_ADD ||
    id == BUILTIN_ATOMIC_SUB ||
    id == BUILTIN_ATOMIC_AND ||
    id == BUILTIN_ATOMIC_OR ||
    id == BUILTIN_ATOMIC_XOR ||
    id == BUILTIN_ATOMIC_XCHG
  ) {
    let elemTy = atomicElemTypeS0(node, a0, a1);
    if (id == BUILTIN_ATOMIC_ADD) st.w("MS_ATOMIC_ADD(" as u8*);
    else if (id == BUILTIN_ATOMIC_SUB) st.w("MS_ATOMIC_SUB(" as u8*);
    else if (id == BUILTIN_ATOMIC_AND) st.w("MS_ATOMIC_AND(" as u8*);
    else if (id == BUILTIN_ATOMIC_OR) st.w("MS_ATOMIC_OR(" as u8*);
    else if (id == BUILTIN_ATOMIC_XOR) st.w("MS_ATOMIC_XOR(" as u8*);
    else st.w("MS_ATOMIC_XCHG(" as u8*);
    emitAtomicTypeName(st, elemTy);
    st.w(", (uint32_t)(" as u8*); emitExprC23(st, a0); st.w("), " as u8*);
    emitCoercedValue(st, a1, elemTy); st.wb(41);
    return;
  }
  if (id == BUILTIN_ATOMIC_MIN || id == BUILTIN_ATOMIC_MAX) {
    let elemTy = atomicElemTypeS0(node, a0, a1);
    let isMax = id == BUILTIN_ATOMIC_MAX;
    if (elemTy == TY_I64) st.w(("ms_atomic_max_i64(" as u8*) if isMax else ("ms_atomic_min_i64(" as u8*));
    else if (elemTy == TY_U64) st.w(("ms_atomic_max_u64(" as u8*) if isMax else ("ms_atomic_min_u64(" as u8*));
    else if (isUnsigned32Ty(elemTy)) st.w(("ms_atomic_max_u32(" as u8*) if isMax else ("ms_atomic_min_u32(" as u8*));
    else st.w(("ms_atomic_max_i32(" as u8*) if isMax else ("ms_atomic_min_i32(" as u8*));
    st.w("(uint32_t)(" as u8*); emitExprC23(st, a0); st.w("), " as u8*);
    emitCoercedValue(st, a1, elemTy); st.wb(41);
    return;
  }
  if (id == BUILTIN_FENCE) {
    st.w("ms_fence()" as u8*);
    return;
  }
  if (id == BUILTIN_ATOMIC_WAIT) {
    st.w("ms_atomic_wait32((uint32_t)(" as u8*); emitExprC23(st, a0);
    st.w("), (int32_t)(" as u8*); emitExprC23(st, a1);
    st.w("), (int64_t)(" as u8*);
    if (a2 != null) emitExprC23(st, a2); else st.w("-1" as u8*);
    st.w("))" as u8*);
    return;
  }
  if (id == BUILTIN_ATOMIC_WAIT64) {
    st.w("ms_atomic_wait64((uint32_t)(" as u8*); emitExprC23(st, a0);
    st.w("), (int64_t)(" as u8*); emitExprC23(st, a1);
    st.w("), (int64_t)(" as u8*);
    if (a2 != null) emitExprC23(st, a2); else st.w("-1" as u8*);
    st.w("))" as u8*);
    return;
  }
  if (id == BUILTIN_ATOMIC_NOTIFY) {
    st.w("ms_atomic_notify((uint32_t)(" as u8*); emitExprC23(st, a0);
    st.w("), (uint32_t)(" as u8*);
    if (a1 != null) emitExprC23(st, a1); else st.w("0xffffffffu" as u8*);
    st.w("))" as u8*);
    return;
  }
  if (id == BUILTIN_THREAD_YIELD) {
    st.w("ms_thread_yield()" as u8*);
    return;
  }
  if (id == BUILTIN_THREAD_ID) {
    st.w("ms_thread_id()" as u8*);
    return;
  }
  if (id == BUILTIN_THREAD_JOIN) {
    st.w("ms_thread_join((int32_t)(" as u8*);
    if (a0 != null) emitExprC23(st, a0); else st.w("0" as u8*);
    st.w("))" as u8*);
    return;
  }
  if (id == BUILTIN_THREAD_ID_X || id == BUILTIN_THREAD_ID_Y || id == BUILTIN_THREAD_ID_Z || id == BUILTIN_SUBGROUP_BALLOT) {
    st.w("({ " as u8*); emitDropArgs(st, a0); st.w("0; })" as u8*);
    return;
  }
  if (id == BUILTIN_THREAD_SPAWN) {
    st.w("ms_thread_spawn((uint32_t)(" as u8*);
    if (a0 != null) {
      if (a0.kind == NodeKind.Ident) {
        st.wi(a0.resolvedIdx);
      } else {
        emitExprC23(st, a0);
      }
    } else {
      st.w("0u" as u8*);
    }
    st.w("), (uint32_t)(" as u8*);
    if (a1 != null) emitExprC23(st, a1); else st.w("0u" as u8*);
    st.w("), (uint32_t)(" as u8*);
    if (a2 != null) emitExprC23(st, a2); else st.w("0u" as u8*);
    st.w("))" as u8*);
    return;
  }
  if (id == BUILTIN_WORKGROUP_LOAD_F32) {
    st.w("({ " as u8*); emitDropArgs(st, a0); st.w("0.0f; })" as u8*);
    return;
  }
  if (id == BUILTIN_WORKGROUP_STORE_F32) {
    st.w("({ " as u8*); emitDropArgs(st, a0); st.w("})" as u8*);
    return;
  }
  if (id == BUILTIN_MS_SYM_PTR) { st.wu(st.symPtrAddr as u32); st.wb(117); return; }
  if (id == BUILTIN_MS_SYM_COUNT) { st.wi(st.symCount); return; }
  if (id == BUILTIN_MS_PROP_PTR) { st.wu(st.propPtrAddr as u32); st.wb(117); return; }
  if (id == BUILTIN_MS_PROP_COUNT) { st.wi(st.propCount); return; }

  // Indirect calls & function addresses
  if (id == BUILTIN_FN_ADDR) {
    st.wu(node.intVal as u32);
    st.wb(117);
    return;
  }
  if (id == BUILTIN_CALL_INDIRECT1) {
    let tid = st.nextTmp();
    st.w("({ uint32_t __fp" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
    if (a0 != null) emitExprC23(st, a0); else st.w("0u" as u8*);
    st.w("); if (MS_UNLIKELY(__fp" as u8*); st.wi(tid); st.w(" >= MS_FN_TABLE_LEN)) __ms_trap(); " as u8*);
    st.w("((int32_t (*)(int32_t))__ms_fn_table[__fp" as u8*); st.wi(tid);
    st.w("])((int32_t)(" as u8*);
    if (a1 != null) emitExprC23(st, a1); else st.w("0" as u8*);
    st.w(")); })" as u8*);
    return;
  }
  if (id == BUILTIN_CALL_INDIRECT_RANGE) {
    let tid = st.nextTmp();
    st.w("({ uint32_t __fp" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
    if (a0 != null) emitExprC23(st, a0); else st.w("0u" as u8*);
    st.w("); if (MS_UNLIKELY(__fp" as u8*); st.wi(tid); st.w(" >= MS_FN_TABLE_LEN)) __ms_trap(); " as u8*);
    st.w("((int32_t (*)(int32_t, int32_t, int32_t))__ms_fn_table[__fp" as u8*); st.wi(tid);
    st.w("])((int32_t)(" as u8*);
    if (a1 != null) emitExprC23(st, a1); else st.w("0" as u8*);
    st.w("), (int32_t)(" as u8*);
    if (a2 != null) emitExprC23(st, a2); else st.w("0" as u8*);
    st.w("), (int32_t)(" as u8*);
    if (a3 != null) emitExprC23(st, a3); else st.w("0" as u8*);
    st.w(")); })" as u8*);
    return;
  }

  // Bare-metal intrinsics
  if (id == BUILTIN_CLI || id == BUILTIN_STI || id == BUILTIN_HLT) {
    st.w("((void)0)" as u8*);
    return;
  }
  if (id == BUILTIN_OUTB || id == BUILTIN_OUTW || id == BUILTIN_OUTL || id == BUILTIN_WRITE_CR3 || id == BUILTIN_INVLPG || id == BUILTIN_WRMSR || id == BUILTIN_LIDT || id == BUILTIN_LGDT || id == BUILTIN_SET_BASEPRI || id == BUILTIN_INT_TRIGGER || id == BUILTIN_LTR) {
    st.w("({ " as u8*); emitDropArgs(st, a0); st.w("})" as u8*);
    return;
  }
  if (id == BUILTIN_INB || id == BUILTIN_INW || id == BUILTIN_INL) {
    st.w("({ " as u8*); emitDropArgs(st, a0); st.w("0u; })" as u8*);
    return;
  }
  if (id == BUILTIN_READ_CR3 || id == BUILTIN_RDTSC || id == BUILTIN_READ_CR2 || id == BUILTIN_RDMSR) {
    st.w("({ " as u8*); emitDropArgs(st, a0); st.w("0ULL; })" as u8*);
    return;
  }
  if (id == BUILTIN_SYSCALL) {
    st.w("({ " as u8*); emitDropArgs(st, a0); st.w("(-1LL); })" as u8*);
    return;
  }
  if (id == BUILTIN_TARGET_MODE) {
    st.w("0" as u8*);
    return;
  }
  if (id == BUILTIN_CALL_PTR) {
    st.w("({ " as u8*); emitDropArgs(st, a0); st.w("0LL; })" as u8*);
    return;
  }
  if (id == BUILTIN_EMBED_BYTES) {
    st.w("0u" as u8*);
    return;
  }

  // Wave 1A scalar float math builtins (18 total)
  if (id <= BUILTIN_F64_SQRT && id >= BUILTIN_F32_COPYSIGN) {
    switch (id) {
      case BUILTIN_F64_SQRT: { st.w("ms_f64_sqrt((double)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F64_FLOOR: { st.w("ms_f64_floor((double)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F64_CEIL: { st.w("ms_f64_ceil((double)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F64_NEAREST: { st.w("ms_f64_nearest((double)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F64_TRUNC: { st.w("ms_f64_trunc((double)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F64_ABS: { st.w("ms_f64_abs((double)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F64_MIN: { st.w("ms_f64_min((double)(" as u8*); emitExprC23(st, a0); st.w("), (double)(" as u8*); emitExprC23(st, a1); st.w("))" as u8*); return; }
      case BUILTIN_F64_MAX: { st.w("ms_f64_max((double)(" as u8*); emitExprC23(st, a0); st.w("), (double)(" as u8*); emitExprC23(st, a1); st.w("))" as u8*); return; }
      case BUILTIN_F64_COPYSIGN: { st.w("ms_f64_copysign((double)(" as u8*); emitExprC23(st, a0); st.w("), (double)(" as u8*); emitExprC23(st, a1); st.w("))" as u8*); return; }
      case BUILTIN_F32_SQRT: { st.w("ms_f32_sqrt((float)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F32_FLOOR: { st.w("ms_f32_floor((float)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F32_CEIL: { st.w("ms_f32_ceil((float)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F32_NEAREST: { st.w("ms_f32_nearest((float)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F32_TRUNC: { st.w("ms_f32_trunc((float)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F32_ABS: { st.w("ms_f32_abs((float)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F32_MIN: { st.w("ms_f32_min((float)(" as u8*); emitExprC23(st, a0); st.w("), (float)(" as u8*); emitExprC23(st, a1); st.w("))" as u8*); return; }
      case BUILTIN_F32_MAX: { st.w("ms_f32_max((float)(" as u8*); emitExprC23(st, a0); st.w("), (float)(" as u8*); emitExprC23(st, a1); st.w("))" as u8*); return; }
      case BUILTIN_F32_COPYSIGN: { st.w("ms_f32_copysign((float)(" as u8*); emitExprC23(st, a0); st.w("), (float)(" as u8*); emitExprC23(st, a1); st.w("))" as u8*); return; }
      default: break;
    }
  }

  // 128-bit SIMD builtins
  if (
    (id <= BUILTIN_SIMD_LOAD128 && id >= BUILTIN_V128_NOT) ||
    (id <= BUILTIN_F32X4_SQRT && id >= BUILTIN_I32X4_NEG)
  ) {
    switch (id) {
      case BUILTIN_SIMD_LOAD128: { st.w("ms_v128_load((uint32_t)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_SIMD_STORE128: {
        st.w("ms_v128_store((uint32_t)(" as u8*); emitExprC23(st, a0); st.w("), " as u8*);
        emitCoercedValue(st, a1, TY_V128); st.wb(41); return;
      }
      case BUILTIN_F32X4_SPLAT: { st.w("ms_f32x4_splat((float)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F32X4_ADD: { st.wb(40); emitCoercedValue(st, a0, TY_F32X4); st.w(" + " as u8*); emitCoercedValue(st, a1, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_SUB: { st.wb(40); emitCoercedValue(st, a0, TY_F32X4); st.w(" - " as u8*); emitCoercedValue(st, a1, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_MUL: { st.wb(40); emitCoercedValue(st, a0, TY_F32X4); st.w(" * " as u8*); emitCoercedValue(st, a1, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_DIV: { st.wb(40); emitCoercedValue(st, a0, TY_F32X4); st.w(" / " as u8*); emitCoercedValue(st, a1, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_MIN: { st.w("ms_f32x4_min(" as u8*); emitCoercedValue(st, a0, TY_F32X4); st.w(", " as u8*); emitCoercedValue(st, a1, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_MAX: { st.w("ms_f32x4_max(" as u8*); emitCoercedValue(st, a0, TY_F32X4); st.w(", " as u8*); emitCoercedValue(st, a1, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_ABS: { st.w("ms_f32x4_abs(" as u8*); emitCoercedValue(st, a0, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_NEG: { st.w("(-" as u8*); emitCoercedValue(st, a0, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_SQRT: { st.w("ms_f32x4_sqrt(" as u8*); emitCoercedValue(st, a0, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_FLOOR: { st.w("ms_f32x4_floor(" as u8*); emitCoercedValue(st, a0, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_CEIL: { st.w("ms_f32x4_ceil(" as u8*); emitCoercedValue(st, a0, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_TRUNC: { st.w("ms_f32x4_trunc(" as u8*); emitCoercedValue(st, a0, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_NEAREST: { st.w("ms_f32x4_nearest(" as u8*); emitCoercedValue(st, a0, TY_F32X4); st.wb(41); return; }
      case BUILTIN_F32X4_EXTRACT: {
        let lane = a1.intVal if a1 != null else 0;
        st.w("(" as u8*); emitCoercedValue(st, a0, TY_F32X4); st.w(")[" as u8*); st.wi(lane & 3); st.wb(93); return;
      }
      case BUILTIN_F64X2_SPLAT: { st.w("ms_f64x2_splat((double)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_F64X2_ADD: { st.wb(40); emitCoercedValue(st, a0, TY_F64X2); st.w(" + " as u8*); emitCoercedValue(st, a1, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_SUB: { st.wb(40); emitCoercedValue(st, a0, TY_F64X2); st.w(" - " as u8*); emitCoercedValue(st, a1, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_MUL: { st.wb(40); emitCoercedValue(st, a0, TY_F64X2); st.w(" * " as u8*); emitCoercedValue(st, a1, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_DIV: { st.wb(40); emitCoercedValue(st, a0, TY_F64X2); st.w(" / " as u8*); emitCoercedValue(st, a1, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_MIN: { st.w("ms_f64x2_min(" as u8*); emitCoercedValue(st, a0, TY_F64X2); st.w(", " as u8*); emitCoercedValue(st, a1, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_MAX: { st.w("ms_f64x2_max(" as u8*); emitCoercedValue(st, a0, TY_F64X2); st.w(", " as u8*); emitCoercedValue(st, a1, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_ABS: { st.w("ms_f64x2_abs(" as u8*); emitCoercedValue(st, a0, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_NEG: { st.w("(-" as u8*); emitCoercedValue(st, a0, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_SQRT: { st.w("ms_f64x2_sqrt(" as u8*); emitCoercedValue(st, a0, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_FLOOR: { st.w("ms_f64x2_floor(" as u8*); emitCoercedValue(st, a0, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_CEIL: { st.w("ms_f64x2_ceil(" as u8*); emitCoercedValue(st, a0, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_TRUNC: { st.w("ms_f64x2_trunc(" as u8*); emitCoercedValue(st, a0, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_NEAREST: { st.w("ms_f64x2_nearest(" as u8*); emitCoercedValue(st, a0, TY_F64X2); st.wb(41); return; }
      case BUILTIN_F64X2_EXTRACT: {
        let lane = a1.intVal if a1 != null else 0;
        st.w("(" as u8*); emitCoercedValue(st, a0, TY_F64X2); st.w(")[" as u8*); st.wi(lane & 1); st.wb(93); return;
      }
      case BUILTIN_I32X4_SPLAT: { st.w("ms_i32x4_splat((int32_t)(" as u8*); emitExprC23(st, a0); st.w("))" as u8*); return; }
      case BUILTIN_I32X4_ADD: { st.w("ms_i32x4_add(" as u8*); emitCoercedValue(st, a0, TY_I32X4); st.w(", " as u8*); emitCoercedValue(st, a1, TY_I32X4); st.wb(41); return; }
      case BUILTIN_I32X4_SUB: { st.w("ms_i32x4_sub(" as u8*); emitCoercedValue(st, a0, TY_I32X4); st.w(", " as u8*); emitCoercedValue(st, a1, TY_I32X4); st.wb(41); return; }
      case BUILTIN_I32X4_MUL: { st.w("ms_i32x4_mul(" as u8*); emitCoercedValue(st, a0, TY_I32X4); st.w(", " as u8*); emitCoercedValue(st, a1, TY_I32X4); st.wb(41); return; }
      case BUILTIN_I32X4_MIN_S: { st.w("ms_i32x4_min_s(" as u8*); emitCoercedValue(st, a0, TY_I32X4); st.w(", " as u8*); emitCoercedValue(st, a1, TY_I32X4); st.wb(41); return; }
      case BUILTIN_I32X4_MAX_S: { st.w("ms_i32x4_max_s(" as u8*); emitCoercedValue(st, a0, TY_I32X4); st.w(", " as u8*); emitCoercedValue(st, a1, TY_I32X4); st.wb(41); return; }
      case BUILTIN_I32X4_ABS: { st.w("ms_i32x4_abs(" as u8*); emitCoercedValue(st, a0, TY_I32X4); st.wb(41); return; }
      case BUILTIN_I32X4_NEG: { st.w("ms_i32x4_neg(" as u8*); emitCoercedValue(st, a0, TY_I32X4); st.wb(41); return; }
      case BUILTIN_I32X4_AND: { st.wb(40); emitCoercedValue(st, a0, TY_I32X4); st.w(" & " as u8*); emitCoercedValue(st, a1, TY_I32X4); st.wb(41); return; }
      case BUILTIN_I32X4_OR: { st.wb(40); emitCoercedValue(st, a0, TY_I32X4); st.w(" | " as u8*); emitCoercedValue(st, a1, TY_I32X4); st.wb(41); return; }
      case BUILTIN_I32X4_XOR: { st.wb(40); emitCoercedValue(st, a0, TY_I32X4); st.w(" ^ " as u8*); emitCoercedValue(st, a1, TY_I32X4); st.wb(41); return; }
      case BUILTIN_I32X4_EXTRACT: {
        let lane = a1.intVal if a1 != null else 0;
        st.w("(" as u8*); emitCoercedValue(st, a0, TY_I32X4); st.w(")[" as u8*); st.wi(lane & 3); st.wb(93); return;
      }
      case BUILTIN_V128_AND: { st.wb(40); emitCoercedValue(st, a0, TY_V128); st.w(" & " as u8*); emitCoercedValue(st, a1, TY_V128); st.wb(41); return; }
      case BUILTIN_V128_OR: { st.wb(40); emitCoercedValue(st, a0, TY_V128); st.w(" | " as u8*); emitCoercedValue(st, a1, TY_V128); st.wb(41); return; }
      case BUILTIN_V128_XOR: { st.wb(40); emitCoercedValue(st, a0, TY_V128); st.w(" ^ " as u8*); emitCoercedValue(st, a1, TY_V128); st.wb(41); return; }
      case BUILTIN_V128_NOT: { st.w("(~" as u8*); emitCoercedValue(st, a0, TY_V128); st.wb(41); return; }
      default: break;
    }
  }

  // Vtable helper call -> constant data address
  if (st.vtabDataAddrs != 0 && id >= 0 && id < st.fnCount) {
    let vtAddr = (st.vtabDataAddrs as i32*)[id];
    if (vtAddr > 0) {
      st.wu(vtAddr as u32);
      st.wb(117);
      return;
    }
  }

  // Regular function call
  let callee: AstNode? = null;
  if (id >= 0 && id < st.fnCount) {
    let np = (st.fnNodes as usize*)[id];
    if (np != 0) callee = np as AstNode;
  }
  if (node.resolvedType == TY_NEVER) {
    st.w("({ " as u8*);
  }
  st.writeFnName(id);
  st.wb(40);
  let arg = node.firstChild;
  let param = callee.firstChild if callee != null else null;
  let first = true;
  while (arg != null) {
    if (!first) st.w(", " as u8*);
    first = false;
    if (param != null) {
      emitCoercedValue(st, arg, param.resolvedType);
      param = param.next;
    } else {
      emitExprC23(st, arg);
    }
    arg = arg.next;
  }
  st.wb(41);
  if (node.resolvedType == TY_NEVER) {
    st.w("; __ms_trap(); 0; })" as u8*);
  }
}

function emitExprC23(st: C23State, expr: AstNode?): void {
  if (expr == null) {
    st.w("0" as u8*);
    return;
  }
  let node = expr;
  let k = node.kind;

  if (k == NodeKind.Int || k == NodeKind.Bool || k == NodeKind.Is || k == NodeKind.Null) {
    if (k == NodeKind.Null) {
      st.w("0u" as u8*);
      return;
    }
    if (node.resolvedType == TY_I64) {
      let v = nodeInt64Val(node) if k == NodeKind.Int else (node.intVal as i64);
      st.writeI64Lit(v);
      return;
    }
    if (node.resolvedType == TY_U64) {
      let v = nodeInt64Val(node) if k == NodeKind.Int else (node.intVal as i64);
      st.writeU64Lit(v as u64);
      return;
    }
    if (isUnsigned32Ty(node.resolvedType)) {
      st.wu(node.intVal as u32);
      st.wb(117);
      return;
    }
    st.writeI32Lit(node.intVal);
    return;
  }

  if (k == NodeKind.Float) {
    if (node.resolvedType == TY_F32) st.writeF32Lit(node.floatVal);
    else st.writeF64Lit(node.floatVal);
    return;
  }

  if (k == NodeKind.Str) {
    st.wu(node.resolvedIdx as u32);
    st.wb(117);
    return;
  }

  if (k == NodeKind.Ident) {
    if (node.resolvedType == TY_NEVER) {
      st.w("({ __ms_trap(); 0; })" as u8*);
      return;
    }
    if (node.resolvedIdx >= 0) st.writeLocalName(node.resolvedIdx);
    else st.writeGlobName(-(node.resolvedIdx + 1));
    return;
  }

  if (k == NodeKind.Cast) {
    emitCastExpr(st, node.left, node.intVal, node.resolvedType);
    return;
  }

  if (k == NodeKind.Unary) {
    let op = node.op;
    if (op == TK_MINUS) {
      if (node.resolvedType == TY_F64 || node.resolvedType == TY_F32) {
        st.w("(-(" as u8*); emitExprC23(st, node.left); st.w("))" as u8*);
      } else if (node.resolvedType == TY_I64 || node.resolvedType == TY_U64) {
        let u = node.resolvedType == TY_U64;
        st.w(("((uint64_t)(0ULL - (uint64_t)(" as u8*) if u else ("((int64_t)(0ULL - (uint64_t)(" as u8*));
        emitExprC23(st, node.left); st.w(")))" as u8*);
      } else {
        st.w("((int32_t)(0u - (uint32_t)(" as u8*); emitExprC23(st, node.left); st.w(")))" as u8*);
      }
      return;
    }
    if (op == TK_BANG) {
      st.w("((int32_t)((" as u8*); emitExprC23(st, node.left); st.w(") == 0))" as u8*);
      return;
    }
    if (op == TK_TILDE) {
      if (node.resolvedType == TY_I64 || node.resolvedType == TY_U64) {
        let u = node.resolvedType == TY_U64;
        st.w(("((uint64_t)(~(uint64_t)(" as u8*) if u else ("((int64_t)(~(uint64_t)(" as u8*));
        emitExprC23(st, node.left); st.w(")))" as u8*);
      } else {
        let u = isUnsigned32Ty(node.resolvedType);
        st.w(("((uint32_t)(~(uint32_t)(" as u8*) if u else ("((int32_t)(~(uint32_t)(" as u8*));
        emitExprC23(st, node.left); st.w(")))" as u8*);
      }
      return;
    }
    if (op == TK_STAR) {
      emitLoadExpr(st, node.resolvedType, 0, node.left, 0);
      return;
    }
    emitExprC23(st, node.left);
    return;
  }

  if (k == NodeKind.Binary) {
    emitBinaryC23(st, node);
    return;
  }

  if (k == NodeKind.Block) {
    st.w("({ " as u8*);
    let c = node.firstChild;
    while (c != null) {
      let nxt = c.next;
      if (nxt == null) {
        emitExprC23(st, c);
        st.w("; " as u8*);
      } else {
        emitStmtC23(st, c);
      }
      c = nxt;
    }
    st.w("})" as u8*);
    return;
  }

  if (k == NodeKind.Ternary) {
    let ty = node.resolvedType;
    let rn = node.right;
    let en = node.extra;
    if (ty == TY_VOID) {
      st.w("({ if (" as u8*); emitExprC23(st, node.left); st.w(") { " as u8*);
      if (rn != null) { st.w("(void)(" as u8*); emitExprC23(st, rn); st.w("); " as u8*); }
      st.w("} else { " as u8*);
      if (en != null) { st.w("(void)(" as u8*); emitExprC23(st, en); st.w("); " as u8*); }
      st.w("} })" as u8*);
      return;
    }
    if (ty == TY_NEVER) {
      st.w("({ if (" as u8*); emitExprC23(st, node.left); st.w(") { " as u8*);
      if (rn != null) { emitExprC23(st, rn); st.w("; " as u8*); }
      st.w("} else { " as u8*);
      if (en != null) { emitExprC23(st, en); st.w("; " as u8*); }
      st.w("} __ms_trap(); 0; })" as u8*);
      return;
    }
    let tid = st.nextTmp();
    st.w("({ " as u8*); st.w(cTypeStr(ty)); st.w(" __tr" as u8*); st.wi(tid); st.w(" = " as u8*);
    st.w(cZeroExpr(ty)); st.w("; if (" as u8*); emitExprC23(st, node.left); st.w(") { " as u8*);
    if (rn != null && rn.resolvedType == TY_NEVER) {
      emitExprC23(st, rn); st.w("; __ms_trap(); " as u8*);
    } else {
      st.w("__tr" as u8*); st.wi(tid); st.w(" = " as u8*); emitCoercedValue(st, rn, ty); st.w("; " as u8*);
    }
    st.w("} else { " as u8*);
    if (en != null && en.resolvedType == TY_NEVER) {
      emitExprC23(st, en); st.w("; __ms_trap(); " as u8*);
    } else {
      st.w("__tr" as u8*); st.wi(tid); st.w(" = " as u8*); emitCoercedValue(st, en, ty); st.w("; " as u8*);
    }
    st.w("} __tr" as u8*); st.wi(tid); st.w("; })" as u8*);
    return;
  }

  if (k == NodeKind.Member) {
    if (node.intVal > 0) {
      st.w("((uint32_t)(" as u8*);
      emitExprC23(st, node.left);
      st.wb(41);
      if (node.resolvedIdx != 0) {
        st.w(" + " as u8*);
        st.wu(node.resolvedIdx as u32);
        st.wb(117);
      }
      st.wb(41);
      return;
    }
    emitLoadExpr(st, node.resolvedType, node.resolvedIdx, node.left, 0);
    return;
  }

  if (k == NodeKind.Index) {
    if (node.intVal > 0) {
      emitIndexAddrC23(st, node);
      return;
    }
    let tid = st.nextTmp();
    let ab = new ByteBuffer(24); ab.writeString("__ia" as u8*); ab.writeDecimalI32(tid); ab.writeByte(0);
    st.w("({ uint32_t __ia" as u8*); st.wi(tid); st.w(" = " as u8*);
    emitIndexAddrC23(st, node); st.w("; " as u8*);
    emitLoadFromAddr(st, node.resolvedType, ab.data);
    st.w("; })" as u8*);
    return;
  }

  if (k == NodeKind.Assign) {
    emitAssignC23(st, node);
    return;
  }

  if (k == NodeKind.Call) {
    emitCallC23(st, node);
    return;
  }

  if (k == NodeKind.RecordLit || k == NodeKind.ArrayLit) {
    emitRecordOrArrayLitC23(st, node);
    return;
  }

  st.w("0" as u8*);
}

function emitReturnC23(st: C23State, node: AstNode): void {
  let l = node.left;
  if (l != null && l.kind == NodeKind.Ident && l.resolvedType == TY_NEVER) {
    st.ind(); st.w("__ms_trap();\n" as u8*);
    return;
  }
  if (st.curRetValSize > 0 && l != null) {
    if (l.kind == NodeKind.RecordLit && l.op == 2) {
      l.op = 1;
    }
    let alignedRet = (st.curRetValSize + 7) & ~7;
    let tid = st.nextTmp();
    let spillFn = st.scratchAllocFnIdx if st.scratchAllocFnIdx >= 0 else st.allocFnIdx;
    if (st.isPoolInternal != 0) spillFn = -1;
    st.ind(); st.w("{\n" as u8*); st.indent += 1;
    st.ind(); st.w("uint32_t __rsrc" as u8*); st.wi(tid); st.w(" = (uint32_t)(" as u8*);
    emitExprC23(st, l); st.w(");\n" as u8*);
    st.ind(); st.w("if (__rsrc" as u8*); st.wi(tid); st.w(" == 0u) {\n" as u8*);
    st.indent += 1;
    st.ind(); st.w("__ms_sp = __ms_saved_sp;\n" as u8*);
    st.ind(); st.w("return 0u;\n" as u8*);
    st.indent -= 1;
    st.ind(); st.w("}\n" as u8*);
    st.ind(); st.w("uint32_t __rdst" as u8*); st.wi(tid); st.w(";\n" as u8*);
    st.ind(); st.w("if (__ms_saved_sp + " as u8*); st.wu(alignedRet as u32);
    st.w("u <= __ms_sp_limit) {\n" as u8*);
    st.indent += 1;
    st.ind(); st.w("__rdst" as u8*); st.wi(tid); st.w(" = __ms_saved_sp;\n" as u8*);
    st.ind(); st.w("ms_mem_copy(__rdst" as u8*); st.wi(tid); st.w(", __rsrc" as u8*); st.wi(tid);
    st.w(", " as u8*); st.wu(st.curRetValSize as u32); st.w("u);\n" as u8*);
    st.ind(); st.w("__ms_sp = __ms_saved_sp + " as u8*); st.wu(alignedRet as u32); st.w("u;\n" as u8*);
    st.indent -= 1;
    st.ind(); st.w("} else {\n" as u8*);
    st.indent += 1;
    st.ind(); st.w("__ms_sp = __ms_saved_sp;\n" as u8*);
    if (spillFn >= 0) {
      st.ind(); st.w("__rdst" as u8*); st.wi(tid); st.w(" = (uint32_t)" as u8*);
      st.writeFnName(spillFn); st.wb(40); st.wu(alignedRet as u32); st.w("u);\n" as u8*);
    } else {
      st.ind(); st.w("__rdst" as u8*); st.wi(tid); st.w(" = ms_bump_alloc(" as u8*); st.wu(alignedRet as u32); st.w("u);\n" as u8*);
    }
    st.ind(); st.w("ms_mem_copy(__rdst" as u8*); st.wi(tid); st.w(", __rsrc" as u8*); st.wi(tid);
    st.w(", " as u8*); st.wu(st.curRetValSize as u32); st.w("u);\n" as u8*);
    st.indent -= 1;
    st.ind(); st.w("}\n" as u8*);
    st.ind(); st.w("return __rdst" as u8*); st.wi(tid); st.w(";\n" as u8*);
    st.indent -= 1;
    st.ind(); st.w("}\n" as u8*);
    return;
  }
  if (st.curRetType == TY_VOID || st.curRetType == TY_NEVER) {
    if (l != null) {
      st.ind(); st.w("(void)(" as u8*); emitExprC23(st, l); st.w(");\n" as u8*);
    }
    if (st.curUsesSpSave != 0) {
      st.ind(); st.w("__ms_sp = __ms_saved_sp;\n" as u8*);
    }
    st.ind(); st.w("return;\n" as u8*);
    return;
  }
  if (l != null) {
    let tid = st.nextTmp();
    st.ind(); st.w(cTypeStr(st.curRetType)); st.w(" __rv" as u8*); st.wi(tid); st.w(" = " as u8*);
    emitCoercedValue(st, l, st.curRetType);
    st.w(";\n" as u8*);
    if (st.curUsesSpSave != 0) {
      st.ind(); st.w("__ms_sp = __ms_saved_sp;\n" as u8*);
    }
    st.ind(); st.w("return __rv" as u8*); st.wi(tid); st.w(";\n" as u8*);
    return;
  }
  if (st.curUsesSpSave != 0) {
    st.ind(); st.w("__ms_sp = __ms_saved_sp;\n" as u8*);
  }
  st.ind(); st.w("return " as u8*); st.w(cZeroExpr(st.curRetType)); st.w(";\n" as u8*);
}

function emitBlockArgsAssign(st: C23State, argList: AstNode?, paramList: AstNode?): void {
  if (argList == null || paramList == null) return;
  let count = 0;
  let a: AstNode? = argList;
  while (a != null) { count += 1; a = a.next; }
  if (count == 0) return;
  let tmps = alloc((count * 4) as usize) as i32*;
  a = argList;
  let p: AstNode? = paramList;
  let i = 0;
  while (a != null && p != null) {
    let tid = st.nextTmp();
    tmps[i] = tid;
    let pTy = st.getLocalType(p.resolvedIdx);
    st.ind(); st.w(cTypeStr(pTy)); st.w(" __ba" as u8*); st.wi(tid); st.w(" = " as u8*);
    emitCoercedValue(st, a, pTy);
    st.w(";\n" as u8*);
    a = a.next; p = p.next; i += 1;
  }
  p = paramList;
  let j = 0;
  while (j < i && p != null) {
    st.ind(); st.writeLocalName(p.resolvedIdx);
    st.w(" = __ba" as u8*); st.wi(tmps[j]); st.w(";\n" as u8*);
    p = p.next; j += 1;
  }
}

function emitStmtC23(st: C23State, stmt: AstNode?): void {
  if (stmt == null) return;
  let node = stmt;
  let k = node.kind;

  switch (k) {
    case NodeKind.Block: {
      let cur = node.firstChild;
      while (cur != null) {
        emitStmtC23(st, cur);
        cur = cur.next;
      }
      return;
    }

    case NodeKind.Let: {
      let r = node.right;
      if (r != null) {
        let lTy = node.resolvedType if st.curFnIdx < 0 else st.getLocalType(node.resolvedIdx);
        if (lTy == TY_VOID || lTy == TY_NEVER) {
          st.ind(); st.w("(void)(" as u8*); emitExprC23(st, r); st.w(");\n" as u8*);
          return;
        }
        st.ind();
        if (st.curFnIdx < 0) {
          st.w(cTypeStr(lTy));
          st.wb(32);
        }
        st.writeLocalName(node.resolvedIdx); st.w(" = " as u8*);
        emitCoercedValue(st, r, lTy);
        st.w(";\n" as u8*);
      } else if (node.intVal > 0) {
        let aligned = (node.intVal + 7) & ~7;
        st.ind();
        if (st.curFnIdx < 0) st.w("uint32_t " as u8*);
        st.writeLocalName(node.resolvedIdx); st.w(" = " as u8*);
        emitStackOrSpillExpr(st, null, aligned, true);
        st.w(";\n" as u8*);
      }
      return;
    }

    case NodeKind.Return: {
      emitReturnC23(st, node);
      return;
    }

    case NodeKind.ExprStmt: {
      let l = node.left;
      if (l != null) {
        st.ind();
        if (l.resolvedType == TY_VOID || l.resolvedType == TY_NEVER) {
          emitExprC23(st, l);
          st.w(";\n" as u8*);
        } else {
          st.w("(void)(" as u8*);
          emitExprC23(st, l);
          st.w(");\n" as u8*);
        }
      }
      return;
    }

    case NodeKind.If: {
      st.ind(); st.w("if (" as u8*); emitExprC23(st, node.left); st.w(") {\n" as u8*);
      st.indent += 1;
      emitStmtC23(st, node.right);
      st.indent -= 1;
      if (node.extra != null) {
        st.ind(); st.w("} else {\n" as u8*);
        st.indent += 1;
        emitStmtC23(st, node.extra);
        st.indent -= 1;
      }
      st.ind(); st.w("}\n" as u8*);
      return;
    }

    case NodeKind.While: {
      if (node.op == 1) {
        // Synthetic switch break-block: `break` exits this block, `continue` targets enclosing loop.
        let brkId = st.nextLabel();
        let contId = st.findLoopCont(0, 0);
        st.ind(); st.w("{\n" as u8*);
        st.indent += 1;
        st.pushLoop(0, 0, brkId, contId);
        emitStmtC23(st, node.right);
        st.popLoop();
        st.indent -= 1;
        st.ind(); st.w("} __ms_brk_" as u8*); st.wi(brkId); st.w(":;\n" as u8*);
        return;
      }
      let brkId = st.nextLabel();
      let contId = st.nextLabel();
      let lspId = st.nextTmp();
      st.ind(); st.w("{\n" as u8*);
      st.indent += 1;
      st.ind(); st.w("uint32_t __lsp" as u8*); st.wi(lspId); st.w(" = __ms_sp;\n" as u8*);
      st.ind(); st.w("while (1) {\n" as u8*);
      st.indent += 1;
      st.ind(); st.w("__ms_cont_" as u8*); st.wi(contId); st.w(":;\n" as u8*);
      st.ind(); st.w("__ms_sp = __lsp" as u8*); st.wi(lspId); st.w(";\n" as u8*);
      st.pushLoop(node.extPtr, node.extLen, brkId, contId);
      st.ind(); st.w("if (!(" as u8*); emitExprC23(st, node.left); st.w(")) goto __ms_brk_" as u8*); st.wi(brkId); st.w(";\n" as u8*);
      emitStmtC23(st, node.right);
      st.popLoop();
      st.indent -= 1;
      st.ind(); st.w("}\n" as u8*);
      st.ind(); st.w("__ms_brk_" as u8*); st.wi(brkId); st.w(":;\n" as u8*);
      st.ind(); st.w("__ms_sp = __lsp" as u8*); st.wi(lspId); st.w(";\n" as u8*);
      st.indent -= 1;
      st.ind(); st.w("}\n" as u8*);
      return;
    }

    case NodeKind.For: {
      let brkId = st.nextLabel();
      let contId = st.nextLabel();
      let lspId = st.nextTmp();
      st.ind(); st.w("{\n" as u8*);
      st.indent += 1;
      if (node.extra != null) emitStmtC23(st, node.extra);
      st.ind(); st.w("uint32_t __lsp" as u8*); st.wi(lspId); st.w(" = __ms_sp;\n" as u8*);
      st.ind(); st.w("while (1) {\n" as u8*);
      st.indent += 1;
      st.ind(); st.w("__ms_sp = __lsp" as u8*); st.wi(lspId); st.w(";\n" as u8*);
      if (node.left != null) {
        st.ind(); st.w("if (!(" as u8*); emitExprC23(st, node.left); st.w(")) goto __ms_brk_" as u8*); st.wi(brkId); st.w(";\n" as u8*);
      }
      st.pushLoop(node.extPtr, node.extLen, brkId, contId);
      if (node.firstChild != null) emitStmtC23(st, node.firstChild);
      st.popLoop();
      st.ind(); st.w("__ms_cont_" as u8*); st.wi(contId); st.w(":;\n" as u8*);
      let forStep = node.right;
      if (forStep != null) {
        st.ind();
        if (forStep.resolvedType == TY_VOID || forStep.resolvedType == TY_NEVER) {
          emitExprC23(st, forStep); st.w(";\n" as u8*);
        } else {
          st.w("(void)(" as u8*); emitExprC23(st, forStep); st.w(");\n" as u8*);
        }
      }
      st.indent -= 1;
      st.ind(); st.w("}\n" as u8*);
      st.ind(); st.w("__ms_brk_" as u8*); st.wi(brkId); st.w(":;\n" as u8*);
      st.ind(); st.w("__ms_sp = __lsp" as u8*); st.wi(lspId); st.w(";\n" as u8*);
      st.indent -= 1;
      st.ind(); st.w("}\n" as u8*);
      return;
    }

    case NodeKind.Break: {
      let brkId = st.findLoopBreak(node.namePtr, node.nameLen);
      if (brkId >= 0) {
        st.ind(); st.w("goto __ms_brk_" as u8*); st.wi(brkId); st.w(";\n" as u8*);
      } else {
        st.ind(); st.w("break;\n" as u8*);
      }
      return;
    }

    case NodeKind.Continue: {
      let contId = st.findLoopCont(node.namePtr, node.nameLen);
      if (contId >= 0) {
        st.ind(); st.w("goto __ms_cont_" as u8*); st.wi(contId); st.w(";\n" as u8*);
      } else {
        st.ind(); st.w("continue;\n" as u8*);
      }
      return;
    }

    case NodeKind.Label: {
      st.ind(); st.w("__ms_bb_" as u8*); st.wi(node.resolvedIdx); st.w(":;\n" as u8*);
      return;
    }

    case NodeKind.Jump: {
      let ex = node.extra;
      if (node.left != null) {
        st.ind(); st.w("if (" as u8*); emitExprC23(st, node.left); st.w(") {\n" as u8*);
        st.indent += 1;
        if (node.firstChild != null && ex != null) emitBlockArgsAssign(st, node.firstChild, ex.firstChild);
        st.ind(); st.w("goto __ms_bb_" as u8*); st.wi(node.resolvedIdx); st.w(";\n" as u8*);
        st.indent -= 1;
        st.ind(); st.w("} else {\n" as u8*);
        st.indent += 1;
        let r = node.right;
        let tn = node.typeNode;
        if (r != null && tn != null) emitBlockArgsAssign(st, r.firstChild, tn.firstChild);
        st.ind(); st.w("goto __ms_bb_" as u8*); st.wi(node.intVal); st.w(";\n" as u8*);
        st.indent -= 1;
        st.ind(); st.w("}\n" as u8*);
      } else {
        if (node.firstChild != null && ex != null) emitBlockArgsAssign(st, node.firstChild, ex.firstChild);
        st.ind(); st.w("goto __ms_bb_" as u8*); st.wi(node.resolvedIdx); st.w(";\n" as u8*);
      }
      return;
    }

    default:
      return;
  }
}

function isValidFreestandingExportName(ptr: usize, len: i32): bool {
  if (ptr == 0 || len <= 0) return false;
  let src = ptr as u8*;
  if (len >= 2 && (src[0] as i32) == 95 && (src[1] as i32) == 95) return false;
  let c0 = src[0] as i32;
  let ok0 = (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || c0 == 95;
  if (!ok0) return false;
  let i = 1;
  while (i < len) {
    let c = src[i] as i32;
    let ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95;
    if (!ok) return false;
    i += 1;
  }
  return true;
}

function emitFnSignature(st: C23State, d: AstNode): void {
  st.w(cTypeStr(d.resolvedType));
  st.wb(32);
  st.writeFnName(d.resolvedIdx);
  st.wb(40);
  let p = d.firstChild;
  if (p == null) {
    st.w("void" as u8*);
  } else {
    let first = true;
    let pi = 0;
    while (p != null) {
      if (!first) st.w(", " as u8*);
      first = false;
      st.w(cTypeStr(p.resolvedType));
      st.wb(32);
      st.writeLocalName(pi if d.isDeclare() else p.resolvedIdx);
      p = p.next;
      pi += 1;
    }
  }
  st.wb(41);
}

function emitExternBridgeBody(st: C23State, d: AstNode): void {
  let modLenBuf = alloc(4) as i32*;
  let modPtr = getExternModName(d, modLenBuf);
  let modLen = modLenBuf[0];
  let symPtr = d.extPtr if d.extLen > 0 else d.namePtr;
  let symLen = d.extLen if d.extLen > 0 else d.nameLen;
  let isWasi = matchStr(modPtr, modLen, "wasi_snapshot_preview1" as u8*);
  let isLibc = matchStr(modPtr, modLen, "libc" as u8*);
  let isEnv = matchStr(modPtr, modLen, "env" as u8*);

  st.w(" {\n" as u8*);
  if (isWasi) {
    if (matchStr(symPtr, symLen, "fd_write" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_fd_write(msl_0, msl_1, msl_2, msl_3);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "fd_read" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_fd_read(msl_0, msl_1, msl_2, msl_3);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "fd_close" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  return ms_wasi_fd_close(msl_0);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "fd_seek" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_fd_seek(msl_0, msl_1, msl_2, msl_3);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "fd_readdir" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_fd_readdir(msl_0, msl_1, msl_2, msl_3, msl_4);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "path_open" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_path_open(msl_0, msl_1, msl_2, msl_3, msl_4, msl_5, msl_6, msl_7, msl_8);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "path_filestat_get" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_path_filestat_get(msl_0, msl_1, msl_2, msl_3, msl_4);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "path_unlink_file" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_path_unlink_file(msl_0, msl_1, msl_2);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "path_create_directory" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_path_create_directory(msl_0, msl_1, msl_2);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "path_remove_directory" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_path_remove_directory(msl_0, msl_1, msl_2);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "environ_sizes_get" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_environ_sizes_get(msl_0, msl_1);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "environ_get" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_environ_get(msl_0, msl_1);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "args_sizes_get" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_args_sizes_get(msl_0, msl_1);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "args_get" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_args_get(msl_0, msl_1);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "proc_exit" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  __ms_trap();\n#else\n  ms_wasi_proc_exit(msl_0);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "clock_time_get" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_clock_time_get(msl_0, msl_1, msl_2);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "random_get" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_random_get(msl_0, msl_1);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "sock_accept" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_sock_accept(msl_0, msl_1, msl_2);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "sock_recv" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_sock_recv(msl_0, msl_1, msl_2, msl_3, msl_4, msl_5);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "sock_send" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  __ms_ensure_mem(); return ms_wasi_sock_send(msl_0, msl_1, msl_2, msl_3, msl_4);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "sock_shutdown" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return 52;\n#else\n  return ms_wasi_sock_shutdown(msl_0, msl_1);\n#endif\n}\n" as u8*);
      return;
    }
    if (d.resolvedType == TY_VOID || d.resolvedType == TY_NEVER) st.w("  return;\n}\n" as u8*);
    else st.w("  return 52;\n}\n" as u8*);
    return;
  }

  if (isLibc) {
    if (matchStr(symPtr, symLen, "read" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  __ms_ensure_mem(); return ms_libc_read(msl_0, msl_1, msl_2);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "write" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  __ms_ensure_mem(); return ms_libc_write(msl_0, msl_1, msl_2);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "close" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  return ms_libc_close(msl_0);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "open" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  __ms_ensure_mem(); return ms_libc_open(msl_0, msl_1, msl_2);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "lseek" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  return ms_libc_lseek(msl_0, msl_1, msl_2);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "unlink" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  __ms_ensure_mem(); return ms_libc_unlink(msl_0);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "mkdir" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  __ms_ensure_mem(); return ms_libc_mkdir(msl_0, msl_1);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "rmdir" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  __ms_ensure_mem(); return ms_libc_rmdir(msl_0);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "_exit" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  __ms_trap();\n#else\n  ms_libc_exit(msl_0);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "clock_gettime" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  __ms_ensure_mem(); return ms_libc_clock_gettime(msl_0, msl_1);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "getrandom" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  __ms_ensure_mem(); return ms_libc_getrandom(msl_0, msl_1, msl_2);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "accept" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  __ms_ensure_mem(); return ms_libc_accept(msl_0, msl_1, msl_2);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "recv" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  __ms_ensure_mem(); return ms_libc_recv(msl_0, msl_1, msl_2, msl_3);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "send" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  __ms_ensure_mem(); return ms_libc_send(msl_0, msl_1, msl_2, msl_3);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "shutdown" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -1;\n#else\n  return ms_libc_shutdown(msl_0, msl_1);\n#endif\n}\n" as u8*);
      return;
    }
  }

  if (isEnv) {
    if (matchStr(symPtr, symLen, "ms_net_tcp_connect" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -52;\n#else\n  return ms_net_tcp_connect(msl_0, msl_1);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "ms_net_tcp_bind" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -52;\n#else\n  return ms_net_tcp_bind(msl_0, msl_1, msl_2);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "ms_net_local_port" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -52;\n#else\n  return ms_net_local_port(msl_0);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "ms_net_udp_bind" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -52;\n#else\n  return ms_net_udp_bind(msl_0, msl_1);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "ms_net_udp_send_to" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -52;\n#else\n  __ms_ensure_mem(); return ms_net_udp_send_to(msl_0, msl_1, msl_2, msl_3, msl_4);\n#endif\n}\n" as u8*);
      return;
    }
    if (matchStr(symPtr, symLen, "ms_net_udp_recv_from" as u8*)) {
      st.w("#ifdef MS_FREESTANDING\n  return -52;\n#else\n  __ms_ensure_mem(); return ms_net_udp_recv_from(msl_0, msl_1, msl_2, msl_3, msl_4);\n#endif\n}\n" as u8*);
      return;
    }
  }

  // Fallback stub for unknown external declarations
  if (d.resolvedType == TY_VOID || d.resolvedType == TY_NEVER) {
    st.w("  __ms_trap();\n}\n" as u8*);
  } else {
    st.w("  return " as u8*); st.w(cZeroExpr(d.resolvedType)); st.w(";\n}\n" as u8*);
  }
}

function remapAstStringsC23(node: AstNode?, rmOld: i32*, rmNew: i32*, rmCount: i32, depth: i32): void {
  if (node == null || depth > 2048) return;
  let k = node.kind;
  if (k == NodeKind.Str) {
    let i = 0;
    while (i < rmCount) {
      if (rmOld[i] == node.resolvedIdx) {
        node.resolvedIdx = rmNew[i];
        return;
      }
      i += 1;
    }
    return;
  }
  remapAstStringsC23(node.left, rmOld, rmNew, rmCount, depth + 1);
  remapAstStringsC23(node.right, rmOld, rmNew, rmCount, depth + 1);
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    remapAstStringsC23(node.extra, rmOld, rmNew, rmCount, depth + 1);
  }
  let c = node.firstChild;
  while (c != null) {
    remapAstStringsC23(c, rmOld, rmNew, rmCount, depth + 1);
    c = c.next;
  }
}

export function emitC23(prog: AstNode, ctx: CheckContext): ByteBuffer {
  let out = new ByteBuffer(65536);
  let st = new C23State(out, prog, ctx);

  // 1. Index functions & globals
  let maxFnIdx = -1;
  let maxGlobIdx = -1;
  let hasVtabFn = false;
  let hasVdispFn = false;
  let allocFnNode: AstNode? = null;
  let allocFnIdx = -1;
  let scratchAllocFnIdx = -1;

  let d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn) {
      if (d.resolvedIdx > maxFnIdx) maxFnIdx = d.resolvedIdx;
      if (!d.isDeclare()) {
        let dn = d.nameView();
        if (svContainsC23(dn, StringView.fromCString("__vtab_" as usize))) hasVtabFn = true;
        if (svContainsC23(dn, StringView.fromCString("__vdisp_" as usize))) hasVdispFn = true;
        let fc = d.firstChild;
        if (fc != null && fc.next == null) {
          if (allocFnIdx < 0 && d.hasName(StringView.fromCString("alloc" as usize))) {
            allocFnNode = d;
            allocFnIdx = d.resolvedIdx;
          } else if (scratchAllocFnIdx < 0 && d.hasName(StringView.fromCString("scratchAlloc" as usize))) {
            scratchAllocFnIdx = d.resolvedIdx;
          }
        }
      }
    } else if (d.kind == NodeKind.GlobalLet) {
      if (d.resolvedIdx > maxGlobIdx) maxGlobIdx = d.resolvedIdx;
    }
    d = d.next;
  }

  let fnCount = maxFnIdx + 1;
  if (fnCount < 0) fnCount = 0;
  let globCount = maxGlobIdx + 1;
  if (globCount < 0) globCount = 0;

  let fnArrSize = (fnCount if fnCount > 0 else 1) as usize;
  let globArrSize = (globCount if globCount > 0 else 1) as usize;
  st.fnNodes = alloc(fnArrSize * 8);
  st.fnCount = fnCount;
  st.globNodes = alloc(globArrSize * 8);
  st.globCount = globCount;
  st.allocFnIdx = allocFnIdx;
  st.scratchAllocFnIdx = scratchAllocFnIdx;
  st.stackAlign = getStackAlignment();
  st.stackAllocLimit = getStackAllocLimit();
  st.checkBounds = getEmitBoundsCheck();

  let fnRetValFlags = alloc(fnArrSize) as u8*;
  for (let i = 0; i < fnCount; i += 1) fnRetValFlags[i] = 0 as u8;

  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn && d.resolvedIdx >= 0 && d.resolvedIdx < fnCount) {
      (st.fnNodes as usize*)[d.resolvedIdx] = d as usize;
      if (!d.isDeclare() && (d.intVal64 as i32) > 0) fnRetValFlags[d.resolvedIdx] = 1 as u8;
    } else if (d.kind == NodeKind.GlobalLet && d.resolvedIdx >= 0 && d.resolvedIdx < globCount) {
      (st.globNodes as usize*)[d.resolvedIdx] = d as usize;
    }
    d = d.next;
  }

  // 2. Build data segment (deduplicated string literals + optional symbolic metadata + vtables)
  let dataBuf = new ByteBuffer(4096);
  if (ctx.firstStr != 0) {
    let strCount = 0;
    let scPtr = ctx.firstStr;
    while (scPtr != 0) {
      strCount += 1;
      scPtr = (scPtr as StringLiteralEntry).next;
    }
    let strCap = strCount if strCount > 16 else 16;
    let sOffs = alloc((strCap * 4) as usize) as i32*;
    let sLens = alloc((strCap * 4) as usize) as i32*;
    let sHashes = alloc((strCap * 4) as usize) as i32*;
    let sHashCap = 32;
    while (sHashCap < strCap * 2) sHashCap = sHashCap * 2;
    let sBuckets = alloc((sHashCap * 4) as usize) as i32*;
    for (let bi = 0; bi < sHashCap; bi += 1) sBuckets[bi] = -1;
    let sMask = sHashCap - 1;
    let sCount = 0;
    let rmOld = alloc((strCap * 4) as usize) as i32*;
    let rmNew = alloc((strCap * 4) as usize) as i32*;
    let rmCount = 0;

    let sPtr = ctx.firstStr;
    while (sPtr != 0) {
      let s = sPtr as StringLiteralEntry;
      let safeLen = s.len if (s.len > 0 && s.ptr != 0) else 0;
      let src = s.ptr as u8*;
      let h: u32 = 2166136261 as u32;
      for (let hi = 0; hi < safeLen; hi += 1) {
        h = (h ^ (src[hi] as u32)) * (16777619 as u32);
      }
      let h32 = h as i32;
      let slot = h32 & sMask;
      let foundAddr = -1;
      while (sBuckets[slot] >= 0) {
        let ex = sBuckets[slot];
        if (sHashes[ex] == h32 && sLens[ex] == safeLen) {
          let aOff = sOffs[ex];
          let eq = true;
          for (let ei = 0; ei < safeLen; ei += 1) {
            if (dataBuf.data[aOff + ei] != src[ei]) {
              eq = false;
              break;
            }
          }
          if (eq) {
            foundAddr = 1024 + aOff;
            break;
          }
        }
        slot = (slot + 1) & sMask;
      }
      if (foundAddr < 0) {
        let relOff = dataBuf.len as i32;
        if (safeLen > 0) dataBuf.writeBytes(src, safeLen);
        dataBuf.writeByte(0);
        sOffs[sCount] = relOff;
        sLens[sCount] = safeLen;
        sHashes[sCount] = h32;
        sBuckets[slot] = sCount;
        sCount += 1;
        foundAddr = 1024 + relOff;
      }
      if (foundAddr != s.offset) {
        rmOld[rmCount] = s.offset;
        rmNew[rmCount] = foundAddr;
        rmCount += 1;
      }
      sPtr = s.next;
    }
    if (rmCount > 0) {
      remapAstStringsC23(prog, rmOld, rmNew, rmCount, 0);
    }
  }

  let symCount = ctx.symBlockCount;
  if (symCount > 0) {
    let symOut = SymbolicDataOutput { symPtrAddr: 0, propPtrAddr: 0, propCount: 0, annPtrAddr: 0, annCount: 0 };
    emitSymData(prog, dataBuf, symCount, symOut);
    st.symPtrAddr = symOut.symPtrAddr as i32;
    st.symCount = symCount;
    st.propPtrAddr = symOut.propPtrAddr as i32;
    st.propCount = symOut.propCount;
    st.annPtrAddr = symOut.annPtrAddr as i32;
    st.annCount = symOut.annCount;
  }

  let vtabDataAddrs = alloc(fnArrSize * 4) as i32*;
  for (let vi = 0; vi < fnCount; vi += 1) vtabDataAddrs[vi] = 0;
  if (hasVtabFn && fnCount > 0) {
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && !d.isDeclare()) {
        if (svContainsC23(d.nameView(), StringView.fromCString("__vtab_" as usize))) {
          if (d.resolvedIdx >= 0 && d.resolvedIdx < fnCount) vtabDataAddrs[d.resolvedIdx] = -1;
        }
      }
      d = d.next;
    }
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && !d.isDeclare()) {
        collectVtableDataC23(d.right, vtabDataAddrs, fnCount, dataBuf, 0);
      } else if (d.kind == NodeKind.GlobalLet && d.right != null) {
        collectVtableDataC23(d.right, vtabDataAddrs, fnCount, dataBuf, 0);
      }
      d = d.next;
    }
    st.vtabDataAddrs = vtabDataAddrs as usize;
  }

  let usesThreads = usesThreadsC23(prog, 0);
  let totalDataLen = dataBuf.len as i32;
  let stackBase = (1024 + totalDataLen + 7) & ~7;
  if (stackBase < 65536) stackBase = 65536;
  let stackLimit = stackBase + 262144;
  let bumpStart = stackLimit + 32 * 65536 if usesThreads else stackLimit;
  let minPages = (bumpStart + 65535) / 65536;
  if (minPages < 16) minPages = 16;
  st.stackLimit = stackLimit;

  // 3. Emit self-contained runtime preamble
  emitRuntimePreamble(st, totalDataLen, stackBase, stackLimit, bumpStart, minPages, st.stackAlign, st.stackAllocLimit);

  // 4. Emit static data segment array
  if (totalDataLen > 0) {
    st.w("static const uint8_t __ms_data_init[" as u8*);
    st.wi(totalDataLen);
    st.w("] = {" as u8*);
    let di = 0;
    while (di < totalDataLen) {
      if ((di & 15) == 0) st.w("\n  " as u8*);
      st.wu(dataBuf.data[di] as u32);
      st.w("," as u8*);
      di += 1;
    }
    st.w("\n};\n\n" as u8*);
  }

  // 5. Emit module globals
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.GlobalLet) {
      st.w("static " as u8*);
      st.w(cTypeStr(d.resolvedType));
      st.wb(32);
      st.writeGlobName(d.resolvedIdx);
      st.w(" = " as u8*);
      st.w(cZeroExpr(d.resolvedType));
      st.w(";\n" as u8*);
    }
    d = d.next;
  }
  st.nl();

  // 6. Forward declarations for all functions
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn) {
      st.w("static " as u8*);
      emitFnSignature(st, d);
      st.w(";\n" as u8*);
    }
    d = d.next;
  }
  st.nl();

  // 7. Indirect function table
  st.w("#define MS_FN_TABLE_LEN " as u8*);
  st.wi(fnCount if fnCount > 0 else 1);
  st.w("u\nstatic void (*const __ms_fn_table[MS_FN_TABLE_LEN])(void) = {\n" as u8*);
  if (fnCount == 0) {
    st.w("  (void (*)(void))0\n" as u8*);
  } else {
    let fi = 0;
    while (fi < fnCount) {
      let np = (st.fnNodes as usize*)[fi];
      if (np != 0) {
        st.w("  (void (*)(void))" as u8*);
        st.writeFnName(fi);
        st.w(",\n" as u8*);
      } else {
        st.w("  (void (*)(void))0,\n" as u8*);
      }
      fi += 1;
    }
  }
  st.w("};\n\n" as u8*);

  // 7.5. Hosted pthread worker pool (`ms_thread_spawn` + `__ms_join_all_threads`)
  st.w("#ifndef MS_FREESTANDING\n" as u8*);
  st.w("static pthread_t __ms_threads[MS_MAX_WORKERS];\n" as u8*);
  st.w("static bool __ms_thread_active[MS_MAX_WORKERS];\n" as u8*);
  st.w("static uint32_t __ms_next_tid = 1u;\n" as u8*);
  st.w("static pthread_mutex_t __ms_thread_mu = PTHREAD_MUTEX_INITIALIZER;\n" as u8*);
  st.w("typedef struct { uint32_t fn_idx; uint32_t arg; uint32_t sp_base; uint32_t sp_limit; int32_t tid; } ms_thread_start_t;\n" as u8*);
  st.w("static void *__ms_thread_trampoline(void *p) {\n" as u8*);
  st.w("  ms_thread_start_t cfg = *(ms_thread_start_t *)p;\n" as u8*);
  st.w("  free(p);\n" as u8*);
  st.w("  __ms_tid = cfg.tid;\n" as u8*);
  st.w("  __ms_sp = cfg.sp_base;\n" as u8*);
  st.w("  __ms_sp_limit = cfg.sp_limit;\n" as u8*);
  st.w("  if (cfg.fn_idx < MS_FN_TABLE_LEN && __ms_fn_table[cfg.fn_idx] != NULL) {\n" as u8*);
  st.w("    ((void (*)(uint32_t))__ms_fn_table[cfg.fn_idx])(cfg.arg);\n  }\n" as u8*);
  st.w("  return NULL;\n}\n" as u8*);
  st.w("static int32_t ms_thread_spawn(uint32_t fn_idx, uint32_t stack_top, uint32_t arg) {\n" as u8*);
  st.w("  __ms_ensure_mem();\n" as u8*);
  st.w("  pthread_mutex_lock(&__ms_thread_mu);\n" as u8*);
  st.w("  uint32_t slot = __ms_next_tid - 1u;\n" as u8*);
  st.w("  if (slot >= MS_MAX_WORKERS) { pthread_mutex_unlock(&__ms_thread_mu); return -1; }\n" as u8*);
  st.w("  ms_thread_start_t *cfg = (ms_thread_start_t *)malloc(sizeof(ms_thread_start_t));\n" as u8*);
  st.w("  if (cfg == NULL) { pthread_mutex_unlock(&__ms_thread_mu); return -1; }\n" as u8*);
  st.w("  int32_t tid = (int32_t)__ms_next_tid++;\n" as u8*);
  st.w("  cfg->fn_idx = fn_idx; cfg->arg = arg; cfg->tid = tid;\n" as u8*);
  st.w("  if (stack_top == 0u) {\n" as u8*);
  st.w("    cfg->sp_base = MS_STACK_LIMIT + slot * MS_WORKER_STACK_SIZE;\n" as u8*);
  st.w("    cfg->sp_limit = MS_STACK_LIMIT + (slot + 1u) * MS_WORKER_STACK_SIZE;\n" as u8*);
  st.w("  } else {\n" as u8*);
  st.w("    cfg->sp_limit = stack_top;\n" as u8*);
  st.w("    cfg->sp_base = (stack_top >= MS_WORKER_STACK_SIZE) ? (stack_top - MS_WORKER_STACK_SIZE) : 0u;\n  }\n" as u8*);
  st.w("  __ms_thread_active[slot] = true;\n" as u8*);
  st.w("  int rc = pthread_create(&__ms_threads[slot], NULL, __ms_thread_trampoline, cfg);\n" as u8*);
  st.w("  if (rc != 0) { __ms_thread_active[slot] = false; free(cfg); pthread_mutex_unlock(&__ms_thread_mu); return -1; }\n" as u8*);
  st.w("  pthread_mutex_unlock(&__ms_thread_mu);\n" as u8*);
  st.w("  return tid;\n}\n" as u8*);
  st.w("static int32_t ms_thread_join(int32_t tid) {\n" as u8*);
  st.w("  if (tid <= 0 || (uint32_t)tid > MS_MAX_WORKERS) return -1;\n" as u8*);
  st.w("  uint32_t slot = (uint32_t)(tid - 1);\n" as u8*);
  st.w("  pthread_t th;\n" as u8*);
  st.w("  bool active = false;\n" as u8*);
  st.w("  pthread_mutex_lock(&__ms_thread_mu);\n" as u8*);
  st.w("  if (__ms_thread_active[slot]) { th = __ms_threads[slot]; __ms_thread_active[slot] = false; active = true; }\n" as u8*);
  st.w("  pthread_mutex_unlock(&__ms_thread_mu);\n" as u8*);
  st.w("  if (!active) return -1;\n" as u8*);
  st.w("  return pthread_join(th, NULL) == 0 ? 0 : -1;\n}\n" as u8*);
  st.w("static void __ms_join_all_threads(void) {\n" as u8*);
  st.w("  pthread_t to_join[MS_MAX_WORKERS]; uint32_t n = 0u;\n" as u8*);
  st.w("  pthread_mutex_lock(&__ms_thread_mu);\n" as u8*);
  st.w("  for (uint32_t i = 0u; i < MS_MAX_WORKERS; i++) {\n" as u8*);
  st.w("    if (__ms_thread_active[i]) { to_join[n++] = __ms_threads[i]; __ms_thread_active[i] = false; }\n  }\n" as u8*);
  st.w("  __ms_next_tid = 1u;\n" as u8*);
  st.w("  pthread_mutex_unlock(&__ms_thread_mu);\n" as u8*);
  st.w("  for (uint32_t i = 0u; i < n; i++) (void)pthread_join(to_join[i], NULL);\n}\n" as u8*);
  st.w("#endif\n\n" as u8*);

  // 8. Emit `__ms_init()` and `__ms_reset()` (data segment + globals)
  st.w("static bool __ms_inited = false;\n" as u8*);
  st.w("#ifdef MS_FREESTANDING\nvoid __ms_init(void) {\n#else\nstatic void __ms_init(void) {\n#endif\n" as u8*);
  st.w("  if (__ms_inited) return;\n" as u8*);
  st.w("  __ms_inited = true;\n" as u8*);
  st.w("  __ms_ensure_mem();\n" as u8*);
  st.w("  __ms_sp = MS_STACK_BASE;\n" as u8*);
  st.w("#ifndef MS_FREESTANDING\n  __ms_sp_limit = MS_STACK_LIMIT;\n  __ms_tid = 0;\n#endif\n" as u8*);
  st.w("  __ms_bump = MS_BUMP_START;\n" as u8*);
  if (totalDataLen > 0) {
    st.w("  ms_mem_copy_raw(__ms_mem + 1024u, __ms_data_init, MS_DATA_INIT_LEN);\n" as u8*);
  }
  st.curFnIdx = -1;
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.GlobalLet && d.right != null) {
      st.w("  " as u8*);
      st.writeGlobName(d.resolvedIdx);
      st.w(" = " as u8*);
      emitCoercedValue(st, d.right, d.resolvedType);
      st.w(";\n" as u8*);
    }
    d = d.next;
  }
  st.w("}\n\n" as u8*);
  st.w("#if defined(MS_TEST_MAIN) && !defined(MS_FREESTANDING)\n" as u8*);
  st.w("static void __ms_reset(void) {\n" as u8*);
  st.w("  __ms_join_all_threads();\n" as u8*);
  st.w("  __ms_inited = false;\n" as u8*);
  st.w("  if (__ms_mem != NULL) {\n" as u8*);
  st.w("    uint32_t init_pages = (MS_MIN_PAGES > 32u) ? MS_MIN_PAGES : 32u;\n" as u8*);
  st.w("    if (__ms_mem_is_mmap) {\n" as u8*);
  st.w("#if defined(__linux__) && defined(MADV_DONTNEED) && (SIZE_MAX >= 4294967296ULL)\n" as u8*);
  st.w("      if (madvise(__ms_mem, (size_t)__ms_mem_pages * 65536u, MADV_DONTNEED) == 0) {\n" as u8*);
  st.w("        __ms_mem_pages = init_pages;\n" as u8*);
  st.w("      } else {\n" as u8*);
  st.w("        munmap(__ms_mem, (size_t)4294967296ULL);\n" as u8*);
  st.w("        __ms_mem_is_mmap = false; __ms_mem = NULL; __ms_mem_pages = 0u;\n" as u8*);
  st.w("      }\n" as u8*);
  st.w("#else\n" as u8*);
  st.w("      if (__ms_mem_pages != init_pages) {\n" as u8*);
  st.w("#if (defined(__unix__) || defined(__APPLE__)) && (SIZE_MAX >= 4294967296ULL)\n" as u8*);
  st.w("        munmap(__ms_mem, (size_t)4294967296ULL);\n" as u8*);
  st.w("#endif\n" as u8*);
  st.w("        __ms_mem_is_mmap = false; __ms_mem = NULL; __ms_mem_pages = 0u;\n" as u8*);
  st.w("      } else { __builtin_memset(__ms_mem, 0, (size_t)init_pages * 65536u); }\n" as u8*);
  st.w("#endif\n" as u8*);
  st.w("    } else if (__ms_mem_pages != init_pages) {\n" as u8*);
  st.w("      free(__ms_mem); __ms_mem = NULL; __ms_mem_pages = 0u;\n" as u8*);
  st.w("    } else { __builtin_memset(__ms_mem, 0, (size_t)init_pages * 65536u); }\n" as u8*);
  st.w("  }\n" as u8*);
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.GlobalLet) {
      st.w("  " as u8*);
      st.writeGlobName(d.resolvedIdx);
      st.w(" = " as u8*);
      st.w(cZeroExpr(d.resolvedType));
      st.w(";\n" as u8*);
    }
    d = d.next;
  }
  st.w("  __ms_init();\n}\n#endif\n\n" as u8*);

  // 9. Emit function bodies
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn) {
      st.w("static " as u8*);
      emitFnSignature(st, d);
      if (d.isDeclare()) {
        emitExternBridgeBody(st, d);
        st.nl();
        d = d.next;
        continue;
      }
      st.w(" {\n" as u8*);
      st.indent = 1;
      st.curFnIdx = d.resolvedIdx;
      st.curRetType = d.resolvedType;
      st.curRetValSize = d.intVal64 as i32;
      st.isPoolInternal = 1 if isPoolInternalFnC23(d, allocFnNode) else 0;
      let isVdisp = hasVdispFn && svContainsC23(d.nameView(), StringView.fromCString("__vdisp_" as usize));
      if (isVdisp) {
        let p0 = d.firstChild;
        if (p0 != null) {
          let tid = st.nextTmp();
          st.ind(); st.w("uint32_t __fp" as u8*); st.wi(tid); st.w(" = (uint32_t)" as u8*);
          st.writeLocalName(p0.resolvedIdx); st.w(";\n" as u8*);
          st.ind(); st.w("if (__fp" as u8*); st.wi(tid); st.w(" >= MS_FN_TABLE_LEN) __ms_trap();\n" as u8*);
          st.ind();
          if (d.resolvedType != TY_VOID && d.resolvedType != TY_NEVER) st.w("return " as u8*);
          st.w("((" as u8*); st.w(cTypeStr(d.resolvedType)); st.w(" (*)(" as u8*);
          let pt = p0.next;
          if (pt == null) st.w("void" as u8*);
          else {
            let firstPt = true;
            while (pt != null) {
              if (!firstPt) st.w(", " as u8*);
              firstPt = false;
              st.w(cTypeStr(pt.resolvedType));
              pt = pt.next;
            }
          }
          st.w("))__ms_fn_table[__fp" as u8*); st.wi(tid); st.w("])(" as u8*);
          let pa = p0.next;
          let firstPa = true;
          while (pa != null) {
            if (!firstPa) st.w(", " as u8*);
            firstPa = false;
            st.writeLocalName(pa.resolvedIdx);
            pa = pa.next;
          }
          st.w(");\n" as u8*);
          if (d.resolvedType == TY_NEVER) { st.ind(); st.w("__ms_trap();\n" as u8*); }
        }
        st.indent = 0;
        st.w("}\n\n" as u8*);
        d = d.next;
        continue;
      }

      let paramCount = 0;
      let p = d.firstChild;
      while (p != null) {
        paramCount += 1;
        p = p.next;
      }
      st.curMaxLoc = d.intVal;
      st.curLocalTypes = d.extPtr;

      // Declare all non-parameter locals zero-initialized
      if (d.intVal > paramCount && d.extPtr != 0) {
        let li = paramCount;
        while (li < d.intVal) {
          let lTy = (d.extPtr as i32*)[li];
          if (lTy != TY_VOID && lTy != TY_NEVER) {
            st.ind(); st.w(cTypeStr(lTy)); st.wb(32); st.writeLocalName(li);
            st.w(" = " as u8*); st.w(cZeroExpr(lTy)); st.w(";\n" as u8*);
          } else {
            st.ind(); st.w("int32_t " as u8*); st.writeLocalName(li); st.w(" = 0;\n" as u8*);
          }
          li += 1;
        }
      }

      let dName = d.nameView();
      let isClosureBox = dName.startsWith(StringView.fromCString("_lmb_" as usize)) || dName.startsWith(StringView.fromCString("_fnw_" as usize));
      let usesSpSave = st.curRetValSize > 0 || (!isClosureBox && fnUsesStackC23(d.right, fnRetValFlags, fnCount, 0));
      st.curUsesSpSave = 1 if usesSpSave else 0;
      if (usesSpSave) {
        st.ind(); st.w("uint32_t __ms_saved_sp = __ms_sp;\n" as u8*);
      }

      // Reset loop frame stack per function
      st.loopCount = 0;
      emitStmtC23(st, d.right);

      if (usesSpSave) {
        st.ind(); st.w("__ms_sp = __ms_saved_sp;\n" as u8*);
      }
      if (d.resolvedType == TY_NEVER) {
        st.ind(); st.w("__ms_trap();\n" as u8*);
      } else if (d.resolvedType != TY_VOID) {
        st.ind(); st.w("return " as u8*); st.w(cZeroExpr(d.resolvedType)); st.w(";\n" as u8*);
      }
      st.indent = 0;
      st.w("}\n\n" as u8*);
    }
    d = d.next;
  }

  // 9.5. Direct non-static C ABI exports under `#ifdef MS_FREESTANDING`
  let hasFreestandingExports = false;
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn && d.isExport() && !d.isDeclare() && isValidFreestandingExportName(d.namePtr, d.nameLen)) {
      hasFreestandingExports = true;
      break;
    }
    d = d.next;
  }
  if (hasFreestandingExports) {
    st.w("#ifdef MS_FREESTANDING\n" as u8*);
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && d.isExport() && !d.isDeclare() && isValidFreestandingExportName(d.namePtr, d.nameLen)) {
        st.w(cTypeStr(d.resolvedType));
        st.wb(32);
        st.writeSanitized(d.namePtr, d.nameLen);
        st.wb(40);
        let fp = d.firstChild;
        if (fp == null) {
          st.w("void" as u8*);
        } else {
          let firstFp = true;
          let fpi = 0;
          while (fp != null) {
            if (!firstFp) st.w(", " as u8*);
            firstFp = false;
            st.w(cTypeStr(fp.resolvedType));
            st.w(" msp_" as u8*);
            st.wi(fpi);
            fp = fp.next;
            fpi += 1;
          }
        }
        st.w(") { " as u8*);
        if (d.resolvedType != TY_VOID && d.resolvedType != TY_NEVER) {
          st.w("return " as u8*);
        }
        st.writeFnName(d.resolvedIdx);
        st.wb(40);
        let fa = d.firstChild;
        let firstFa = true;
        let fai = 0;
        while (fa != null) {
          if (!firstFa) st.w(", " as u8*);
          firstFa = false;
          st.w("msp_" as u8*);
          st.wi(fai);
          fa = fa.next;
          fai += 1;
        }
        st.w("); }\n" as u8*);
      }
      d = d.next;
    }
    st.w("#endif\n\n" as u8*);
  }

  // 10. Optional hosted test/CLI entrypoint (`#if defined(MS_TEST_MAIN) && !defined(MS_FREESTANDING)`)
  st.w("#if defined(MS_TEST_MAIN) && !defined(MS_FREESTANDING)\n" as u8*);
  let mainFn: AstNode? = null;
  let testCount = 0;
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn && d.isExport() && !d.isDeclare()) {
      if (d.hasName(StringView.fromCString("main" as usize)) && d.firstChild == null) {
        mainFn = d;
      } else if (d.nameView().startsWith(StringView.fromCString("test_" as usize)) && d.firstChild == null) {
        testCount += 1;
      }
    }
    d = d.next;
  }
  st.w("int main(int argc, char **argv) {\n" as u8*);
  st.w("  __ms_argc = argc;\n  __ms_argv = argv;\n  __ms_init();\n" as u8*);
  if (mainFn != null) {
    if (mainFn.resolvedType == TY_VOID || mainFn.resolvedType == TY_NEVER) {
      st.w("  " as u8*); st.writeFnName(mainFn.resolvedIdx); st.w("();\n  __ms_join_all_threads();\n  return 0;\n" as u8*);
    } else {
      st.w("  int __rc = (int)" as u8*); st.writeFnName(mainFn.resolvedIdx); st.w("();\n  __ms_join_all_threads();\n  return __rc;\n" as u8*);
    }
  } else if (testCount > 0) {
    st.w("  int __ms_fail = 0;\n" as u8*);
    d = prog.firstChild;
    while (d != null) {
      if (
        d.kind == NodeKind.Fn &&
        d.isExport() &&
        !d.isDeclare() &&
        d.nameView().startsWith(StringView.fromCString("test_" as usize)) &&
        d.firstChild == null
      ) {
        if (d.resolvedType == TY_VOID || d.resolvedType == TY_NEVER) {
          st.w("  __ms_reset(); " as u8*); st.writeFnName(d.resolvedIdx); st.w("();\n" as u8*);
        } else {
          st.w("  { __ms_reset(); int __rc = (int)" as u8*); st.writeFnName(d.resolvedIdx);
          st.w("(); if (__rc != 0) { fprintf(stderr, \"FAIL " as u8*);
          st.writeSanitized(d.namePtr, d.nameLen);
          st.w(" %d\\n\", __rc); __ms_fail = 1; } }\n" as u8*);
        }
      }
      d = d.next;
    }
    st.w("  __ms_join_all_threads();\n" as u8*);
    st.w("  return __ms_fail;\n" as u8*);
  } else {
    st.w("  return 0;\n" as u8*);
  }
  st.w("}\n#endif\n" as u8*);

  return out;
}
