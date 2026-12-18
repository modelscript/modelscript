// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure ModelScript AArch64 (ARMv8-A, 64-bit) code generator (AAPCS64).
// Emits fixed 32-bit little-endian instructions for bare-metal (Raspberry Pi / Jetson) & UEFI64.
import {
  alloc,
  sliceEq,
} from "../../stage0/arena";
import {
  AstNode,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CALL,
  NK_CAST,
  NK_CONTINUE,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_JUMP,
  NK_LABEL,
  NK_LET,
  NK_MEMBER,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STR,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
} from "../../stage0/ast";
import {
  isPtrType,
  ptrElemType,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_STRUCT_BASE,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
} from "../../stage0/checker";
import { prepareProgram, prepareProgramMode, prepareProgramStrict } from "../../src/pipeline";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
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
  TK_PIPE,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "../../stage0/lexer";
import { Buf, bufByte, bufNew } from "../../src/buf";
import { ssaLowerAstFn } from "../../src/ir/ssa-lower";
import { ssaRunScalarOptPasses } from "../../src/ir/ssa-opt";
import { emitSsaFnAArch64 } from "./ssa-emit";

export struct AFixup {
  patchOffset: i32;
  targetIdx: i32;
  ptr: usize;
  len: i32;
  isBranch: i32;
  next: usize;
}

export struct AState {
  buf: Buf;
  progPtr: usize;
  fnOffsets: usize;
  labelOffsets: usize;
  callFixups: usize;
  fnAddrFixups: usize;
  strFixups: usize;
  globalFixups: usize;
  bumpFixups: usize;
  breakFixups: usize;
  continueFixups: usize;
  epilogueFixups: usize;
  labelFixups: usize;
  frameSize: i32;
}

export function newABuf(cap: i32): Buf { return bufNew(cap); }
export function aLen(b: Buf): i32 { return changetype<Buf>(b).len; }
export function aByte(b: Buf, v: i32): void { bufByte(b, v); }

export function aU16(b: Buf, v: i32): void {
  aByte(b, v & 255);
  aByte(b, (v >> 8) & 255);
}

export function aU32(b: Buf, v: i32): void {
  aByte(b, v & 255);
  aByte(b, (v >> 8) & 255);
  aByte(b, (v >> 16) & 255);
  aByte(b, (v >> 24) & 255);
}

export function aU64(b: Buf, lo: i32, hi: i32): void {
  aU32(b, lo);
  aU32(b, hi);
}

export function aPatch32(b: Buf, off: i32, val: i32): void {
  let d: usize = b.data as usize;
  store<u8>(d + off, val & 255);
  store<u8>(d + off + 1, (val >> 8) & 255);
  store<u8>(d + off + 2, (val >> 16) & 255);
  store<u8>(d + off + 3, (val >> 24) & 255);
}

function aRead32(b: Buf, off: i32): i32 {
  let d: usize = b.data as usize;
  return (
    (load<u8>(d + off) as i32) |
    ((load<u8>(d + off + 1) as i32) << 8) |
    ((load<u8>(d + off + 2) as i32) << 16) |
    ((load<u8>(d + off + 3) as i32) << 24)
  );
}

export function aPatchB26(b: Buf, off: i32, targetOff: i32): void {
  let word: i32 = aRead32(b, off);
  let imm26: i32 = ((targetOff - off) >> 2) & 0x03FFFFFF;
  aPatch32(b, off, (word & 0xFC000000) | imm26);
}

export function aPatchCond19(b: Buf, off: i32, targetOff: i32): void {
  let word: i32 = aRead32(b, off);
  let imm19: i32 = ((targetOff - off) >> 2) & 0x0007FFFF;
  aPatch32(b, off, (word & 0xFF00001F) | (imm19 << 5));
}

export function aPatchAdr21(b: Buf, off: i32, targetOff: i32): void {
  let word: i32 = aRead32(b, off);
  let delta: i32 = targetOff - off;
  let immlo: i32 = delta & 3;
  let immhi: i32 = (delta >> 2) & 0x0007FFFF;
  aPatch32(b, off, (word & 0x9F00001F) | (immlo << 29) | (immhi << 5));
}

export function addAFixup(head: usize, patchOffset: i32, targetIdx: i32): usize {
  let f: AFixup = (alloc(sizeof(AFixup))) as AFixup;
  f.patchOffset = patchOffset;
  f.targetIdx = targetIdx;
  f.ptr = 0;
  f.len = 0;
  f.isBranch = 0;
  f.next = head;
  return f as usize;
}

export function addAStrFixup(head: usize, patchOffset: i32, strPtr: usize, strLen: i32): usize {
  let f: AFixup = (alloc(sizeof(AFixup))) as AFixup;
  f.patchOffset = patchOffset;
  f.targetIdx = 0;
  f.ptr = strPtr;
  f.len = strLen;
  f.isBranch = 0;
  f.next = head;
  return f as usize;
}

function addALabelFixup(head: usize, patchOffset: i32, labelId: i32, isBranch: i32): usize {
  let f: AFixup = (alloc(sizeof(AFixup))) as AFixup;
  f.patchOffset = patchOffset;
  f.targetIdx = labelId;
  f.ptr = 0;
  f.len = 0;
  f.isBranch = isBranch;
  f.next = head;
  return f as usize;
}

function emitMovImm64(b: Buf, rd: i32, val: i64): void {
  if (val >= 0 && val <= 65535) {
    aU32(b, 0xD2800000 | (((val as i32) & 0xFFFF) << 5) | rd);
    return;
  }
  if (val < 0 && val >= -65536) {
    let inv: i32 = (~(val as i32)) & 0xFFFF;
    aU32(b, 0x92800000 | (inv << 5) | rd);
    return;
  }
  let lo0: i32 = (val as i32) & 0xFFFF;
  aU32(b, 0xD2800000 | (lo0 << 5) | rd);
  let h1: i32 = ((val >> 16) as i32) & 0xFFFF;
  if (h1 != 0) aU32(b, 0xF2A00000 | (h1 << 5) | rd);
  let h2: i32 = ((val >> 32) as i32) & 0xFFFF;
  if (h2 != 0) aU32(b, 0xF2C00000 | (h2 << 5) | rd);
  let h3: i32 = ((val >> 48) as i32) & 0xFFFF;
  if (h3 != 0) aU32(b, 0xF2E00000 | (h3 << 5) | rd);
}

function emitLoadLocal(b: Buf, rd: i32, off: i32): void {
  if (off >= -256 && off <= 255) {
    aU32(b, 0xF84003A0 | ((off & 0x1FF) << 12) | rd);
  } else {
    emitMovImm64(b, 16, off as i64);
    aU32(b, 0x8B1003B0);
    aU32(b, 0xF9400200 | rd);
  }
}

function emitStoreLocal(b: Buf, rs: i32, off: i32): void {
  if (off >= -256 && off <= 255) {
    aU32(b, 0xF80003A0 | ((off & 0x1FF) << 12) | rs);
  } else {
    emitMovImm64(b, 16, off as i64);
    aU32(b, 0x8B1003B0);
    aU32(b, 0xF9000200 | rs);
  }
}

function emitALoadSlot(st: AState, rd: i32, idx: i32): void {
  if (idx < 0) {
    let gIdx: i32 = -(idx + 1);
    let b: Buf = st.buf;
    let pOff: i32 = aLen(b);
    aU32(b, 0x10000010); // adr x16, rel
    st.globalFixups = addAFixup(st.globalFixups, pOff, gIdx);
    aU32(b, 0xF9400200 | rd); // ldr x_rd, [x16]
    return;
  }
  emitLoadLocal(st.buf, rd, -(idx + 1) * 8);
}

function emitAStoreSlot(st: AState, rs: i32, idx: i32): void {
  if (idx < 0) {
    let gIdx: i32 = -(idx + 1);
    let b: Buf = st.buf;
    let pOff: i32 = aLen(b);
    aU32(b, 0x10000010); // adr x16, rel
    st.globalFixups = addAFixup(st.globalFixups, pOff, gIdx);
    aU32(b, 0xF9000200 | rs); // str x_rs, [x16]
    return;
  }
  emitStoreLocal(st.buf, rs, -(idx + 1) * 8);
}

function emitPushX0(b: Buf): void { aU32(b, 0xF81F0FE0); }
function emitPop(b: Buf, rd: i32): void { aU32(b, 0xF84107E0 | rd); }

function emitABumpAlloc(st: AState, sizeBytes: i32): void {
  let b: Buf = st.buf;
  let aligned: i32 = (sizeBytes + 7) & ~7;
  if (aligned < 8) aligned = 8;
  let bumpPatch: i32 = aLen(b);
  aU32(b, 0x10000009); // adr x9, __bm_bump
  st.bumpFixups = addAFixup(st.bumpFixups, bumpPatch, 0);
  aU32(b, 0xF9400120); // ldr x0, [x9]
  emitMovImm64(b, 10, aligned as i64);
  aU32(b, 0x8B0A000A); // add x10, x0, x10
  aU32(b, 0xF900012A); // str x10, [x9]
}

function atomicElemTypeA(node: AstNode, ptrArg: usize, valArg: usize): i32 {
  if (node.extra != 0) return (node.extra as AstNode).resolvedType;
  if (node.resolvedIdx != -21 && node.resolvedType != 0) return node.resolvedType;
  if (ptrArg != 0) {
    let pTy: i32 = (ptrArg as AstNode).resolvedType;
    if (isPtrType(pTy)) return ptrElemType(pTy);
  }
  if (valArg != 0) return (valArg as AstNode).resolvedType;
  return TY_I32;
}

function isAtomic64A(ty: i32): bool {
  return ty == TY_I64 || ty == TY_F64 || isPtrType(ty);
}

function emitAFutexWaitBody(b: Buf): void {
  // Expects [sp, #0] = expected, [sp, #16] = ptr, x0 = timeoutNs (i64)
  aU32(b, 0xD10043FF); // sub sp, sp, #16 (timespec)
  aU32(b, 0xF100001F); // cmp x0, #0
  let jInf: i32 = aLen(b);
  aU32(b, 0x5400000B); // b.lt inf
  emitMovImm64(b, 9, 1000000000i64); // x9 = 1e9
  aU32(b, 0x9AC9080A); // udiv x10, x0, x9
  aU32(b, 0x9B09814B); // msub x11, x10, x9, x0
  aU32(b, 0xA9002FEA); // stp x10, x11, [sp]
  aU32(b, 0x910003E3); // mov x3, sp
  let jFutex: i32 = aLen(b);
  aU32(b, 0x14000000); // b do_futex
  aPatchCond19(b, jInf, aLen(b));
  aU32(b, 0xD2800003); // mov x3, #0
  aPatchB26(b, jFutex, aLen(b));
  aU32(b, 0xB94013E2); // ldr w2, [sp, #16] ((u32)expected)
  aU32(b, 0xF94013E0); // ldr x0, [sp, #32] (ptr)
  aU32(b, 0x52801001); // mov w1, #128 (FUTEX_WAIT_PRIVATE)
  aU32(b, 0xD2800004); // mov x4, #0
  aU32(b, 0xD2800005); // mov x5, #0
  aU32(b, 0xD2800C48); // mov x8, #98 (SYS_futex)
  aU32(b, 0xD4000001); // svc #0
  aU32(b, 0x9100C3FF); // add sp, sp, #48 (timespec + expected + ptr)
  aU32(b, 0xAA0003E9); // mov x9, x0
  aU32(b, 0x52800000); // mov w0, #0
  aU32(b, 0xB1002D3F); // cmn x9, #11 (-EAGAIN -> 1)
  aU32(b, 0x54000041); // b.ne +8
  aU32(b, 0x52800020); // mov w0, #1
  aU32(b, 0xB101B93F); // cmn x9, #110 (-ETIMEDOUT -> 2)
  aU32(b, 0x54000041); // b.ne +8
  aU32(b, 0x52800040); // mov w0, #2
}

function emitAExpr(st: AState, exprPtr: usize): void {
  if (exprPtr == 0) return;
  let node: AstNode = exprPtr as AstNode;
  let b: Buf = st.buf;
  let k: i32 = node.kind;

  if (k == NK_INT || k == NK_BOOL) {
    if (k == NK_BOOL) {
      emitMovImm64(b, 0, (1 if node.intVal != 0 else 0) as i64);
      return;
    }
    let maxU32: i64 = ((1i64) << (32i64)) - (1i64);
    let minI32: i64 = (0i64) - ((1i64) << (31i64));
    let v64: i64 = node.intVal as i64;
    if ((node.intVal64 as i32) == node.intVal) {
      if (
        node.resolvedType == TY_I64 ||
        node.resolvedType == TY_U64 ||
        node.resolvedType == TY_U32 ||
        node.resolvedType == TY_USIZE ||
        isPtrType(node.resolvedType) ||
        node.intVal64 > maxU32 ||
        node.intVal64 < minI32
      ) {
        v64 = node.intVal64;
      }
    }
    emitMovImm64(b, 0, v64);
    return;
  }
  if (k == NK_FLOAT) {
    let scratch: usize = alloc(8);
    store<f64>(scratch, node.floatVal);
    emitMovImm64(b, 0, load<i64>(scratch));
    return;
  }
  if (k == NK_STR) {
    let fixOff: i32 = aLen(b);
    aU32(b, 0x10000000); // adr x0, 0
    st.strFixups = addAStrFixup(st.strFixups, fixOff, node.namePtr, node.nameLen);
    return;
  }
  if (k == NK_IDENT) {
    emitALoadSlot(st, 0, node.resolvedIdx);
    return;
  }
  if (k == NK_CAST) {
    emitAExpr(st, node.left);
    let srcIsF: bool = node.intVal == TY_F64 || node.intVal == TY_F32;
    let dstIsF: bool = node.resolvedType == TY_F64 || node.resolvedType == TY_F32;
    if (!srcIsF && dstIsF) {
      aU32(b, 0x9E620000); // scvtf d0, x0
      aU32(b, 0x9E660000); // fmov x0, d0
    } else if (srcIsF && !dstIsF) {
      aU32(b, 0x9E670000); // fmov d0, x0
      aU32(b, 0x9E780000); // fcvtzs x0, d0
    }
    return;
  }
  if (k == NK_UNARY) {
    if (node.op == TK_AMP) {
      let inner: AstNode = node.left as AstNode;
      if (inner.kind == NK_IDENT) {
        if (inner.resolvedIdx < 0) {
          let pOff: i32 = aLen(b);
          aU32(b, 0x10000000); // adr x0, rel
          st.globalFixups = addAFixup(st.globalFixups, pOff, -(inner.resolvedIdx + 1));
          return;
        }
        emitMovImm64(b, 0, (-(inner.resolvedIdx + 1) * 8) as i64);
        aU32(b, 0x8B0003A0); // add x0, x29, x0
        return;
      }
      if (inner.kind == NK_INDEX) {
        let elemSize: i32 = inner.resolvedIdx if inner.resolvedIdx > 0 else 4;
        emitAExpr(st, inner.left);
        emitPushX0(b);
        emitAExpr(st, inner.right);
        if (elemSize > 1) { emitMovImm64(b, 1, elemSize as i64); aU32(b, 0x9B017C00); }
        emitPop(b, 1);
        aU32(b, 0x8B010000);
        return;
      }
      if (inner.kind == NK_MEMBER || inner.kind == NK_PROP) {
        emitAExpr(st, inner.left);
        if (inner.resolvedIdx != 0) { emitMovImm64(b, 1, inner.resolvedIdx as i64); aU32(b, 0x8B010000); }
        return;
      }
    }
    emitAExpr(st, node.left);
    if (node.op == TK_MINUS) aU32(b, 0xCB0003E0);
    else if (node.op == TK_BANG) { aU32(b, 0xEB1F001F); aU32(b, 0x9A9F17E0); }
    else if (node.op == TK_TILDE) aU32(b, 0xAA2003E0);
    else if (node.op == TK_STAR) {
      if (node.resolvedType == TY_U8) aU32(b, 0x39400000);
      else if (node.resolvedType == TY_F64 || node.resolvedType == TY_I64 || isPtrType(node.resolvedType)) aU32(b, 0xF9400000);
      else aU32(b, 0xB9800000);
    }
    return;
  }
  if (k == NK_BINARY) {
    if (node.op == TK_ANDAND) {
      emitAExpr(st, node.left);
      let jFalse: i32 = aLen(b); aU32(b, 0xB4000000);
      emitAExpr(st, node.right);
      aU32(b, 0xEB1F001F); aU32(b, 0x9A9F07E0);
      let jEnd: i32 = aLen(b); aU32(b, 0x14000000);
      aPatchCond19(b, jFalse, aLen(b));
      emitMovImm64(b, 0, 0i64);
      aPatchB26(b, jEnd, aLen(b));
      return;
    }
    if (node.op == TK_OROR) {
      emitAExpr(st, node.left);
      let jTrue: i32 = aLen(b); aU32(b, 0xB5000000);
      emitAExpr(st, node.right);
      aU32(b, 0xEB1F001F); aU32(b, 0x9A9F07E0);
      let jEnd: i32 = aLen(b); aU32(b, 0x14000000);
      aPatchCond19(b, jTrue, aLen(b));
      emitMovImm64(b, 0, 1i64);
      aPatchB26(b, jEnd, aLen(b));
      return;
    }
    emitAExpr(st, node.left);
    emitPushX0(b);
    emitAExpr(st, node.right);
    aU32(b, 0xAA0003E1); // mov x1, x0
    emitPop(b, 0); // x0 = lhs
    let op: i32 = node.op;
    let isF: bool = node.resolvedType == TY_F64 || node.resolvedType == TY_F32 || node.intVal == TY_F64 || node.intVal == TY_F32;
    if (isF && (op == TK_PLUS || op == TK_MINUS || op == TK_STAR || op == TK_SLASH)) {
      aU32(b, 0x9E670000); // fmov d0, x0
      aU32(b, 0x9E670021); // fmov d1, x1
      if (op == TK_PLUS) aU32(b, 0x1E612800);       // fadd d0, d0, d1
      else if (op == TK_MINUS) aU32(b, 0x1E613800); // fsub d0, d0, d1
      else if (op == TK_STAR) aU32(b, 0x1E610800);  // fmul d0, d0, d1
      else if (op == TK_SLASH) aU32(b, 0x1E611800); // fdiv d0, d0, d1
      aU32(b, 0x9E660000); // fmov x0, d0
      return;
    }
    if (op == TK_PLUS) aU32(b, 0x8B010000);
    else if (op == TK_MINUS) aU32(b, 0xCB010000);
    else if (op == TK_STAR) aU32(b, 0x9B017C00);
    else if (op == TK_SLASH) aU32(b, 0x9AC10C00);
    else if (op == TK_PERCENT) { aU32(b, 0x9AC10C02); aU32(b, 0x9B018040); }
    else if (op == TK_AMP) aU32(b, 0x8A010000);
    else if (op == TK_PIPE) aU32(b, 0xAA010000);
    else if (op == TK_CARET) aU32(b, 0xCA010000);
    else if (op == TK_SHL) aU32(b, 0x9AC12000);
    else if (op == TK_SHR) aU32(b, 0x9AC12800);
    else if (op == TK_EQEQ) { aU32(b, 0xEB01001F); aU32(b, 0x9A9F17E0); }
    else if (op == TK_NEQ) { aU32(b, 0xEB01001F); aU32(b, 0x9A9F07E0); }
    else if (op == TK_LT) { aU32(b, 0xEB01001F); aU32(b, 0x9A9FA7E0); }
    else if (op == TK_LTE) { aU32(b, 0xEB01001F); aU32(b, 0x9A9FC7E0); }
    else if (op == TK_GT) { aU32(b, 0xEB01001F); aU32(b, 0x9A9FD7E0); }
    else if (op == TK_GTE) { aU32(b, 0xEB01001F); aU32(b, 0x9A9FB7E0); }
    return;
  }
  if (k == NK_TERNARY) {
    emitAExpr(st, node.left);
    let jFalse: i32 = aLen(b); aU32(b, 0xB4000000);
    emitAExpr(st, node.right);
    let jEnd: i32 = aLen(b); aU32(b, 0x14000000);
    aPatchCond19(b, jFalse, aLen(b));
    emitAExpr(st, node.extra);
    aPatchB26(b, jEnd, aLen(b));
    return;
  }
  if (k == NK_RECORD_LIT) {
    let sz: i32 = node.resolvedIdx if node.resolvedIdx > 0 else 16;
    emitABumpAlloc(st, sz);
    emitPushX0(b);
    let propPtr: usize = node.firstChild;
    while (propPtr != 0) {
      let prop: AstNode = propPtr as AstNode;
      if (prop.kind == NK_PROP) {
        emitAExpr(st, prop.left);
        emitPop(b, 1);
        aU32(b, 0xF81F0FE1);
        if (prop.resolvedIdx != 0) { emitMovImm64(b, 2, prop.resolvedIdx as i64); aU32(b, 0x8B020021); }
        if (prop.resolvedType == TY_U8 || prop.resolvedType == TY_I8) aU32(b, 0x39000020);
        else if (prop.resolvedType == TY_F64 || prop.resolvedType == TY_I64 || prop.resolvedType == TY_U64) aU32(b, 0xF9000020);
        else aU32(b, 0xB9000020);
      }
      propPtr = prop.next;
    }
    emitPop(b, 0);
    return;
  }
  if (k == NK_ARRAY_LIT) {
    let count: i32 = 0;
    let cur: usize = node.firstChild;
    while (cur != 0) { count++; cur = (cur as AstNode).next; }
    let elemSize: i32 = 4;
    if (node.firstChild != 0) {
      let firstElem: AstNode = node.firstChild as AstNode;
      if (firstElem.resolvedType == TY_F64 || firstElem.resolvedType == TY_I64 || firstElem.resolvedType == TY_U64) elemSize = 8;
    }
    let totalBytes: i32 = count * elemSize;
    if (totalBytes < 8) totalBytes = 8;
    emitABumpAlloc(st, totalBytes);
    emitPushX0(b);
    let idx: i32 = 0;
    cur = node.firstChild;
    while (cur != 0) {
      let elem: AstNode = cur as AstNode;
      emitAExpr(st, cur);
      emitPop(b, 1);
      aU32(b, 0xF81F0FE1);
      if (idx > 0) { emitMovImm64(b, 2, (idx * elemSize) as i64); aU32(b, 0x8B020021); }
      if (elem.resolvedType == TY_F64 || elem.resolvedType == TY_I64 || elem.resolvedType == TY_U64) aU32(b, 0xF9000020);
      else aU32(b, 0xB9000020);
      idx++;
      cur = elem.next;
    }
    emitPop(b, 0);
    return;
  }
  if (k == NK_MEMBER || k == NK_PROP) {
    emitAExpr(st, node.left);
    if (node.resolvedIdx != 0) { emitMovImm64(b, 1, node.resolvedIdx as i64); aU32(b, 0x8B010000); }
    if (node.resolvedType == TY_U8) aU32(b, 0x39400000);
    else if (node.resolvedType == TY_I8) aU32(b, 0x39800000);
    else if (node.resolvedType == TY_F64 || node.resolvedType == TY_I64 || node.resolvedType == TY_U64) aU32(b, 0xF9400000);
    else if (node.resolvedType == TY_USIZE || node.resolvedType == TY_U32 || isPtrType(node.resolvedType) || node.resolvedType >= TY_STRUCT_BASE) aU32(b, 0xB9400000);
    else aU32(b, 0xB9800000);
    return;
  }
  if (k == NK_INDEX) {
    let elemSize: i32 = node.resolvedIdx if node.resolvedIdx > 0 else 4;
    emitAExpr(st, node.left);
    emitPushX0(b);
    emitAExpr(st, node.right);
    if (elemSize > 1) { emitMovImm64(b, 1, elemSize as i64); aU32(b, 0x9B017C00); }
    emitPop(b, 1);
    aU32(b, 0x8B010000);
    if (node.resolvedType == TY_U8) aU32(b, 0x39400000);
    else if (node.resolvedType == TY_I8) aU32(b, 0x39800000);
    else if (node.resolvedType == TY_F64 || node.resolvedType == TY_I64 || node.resolvedType == TY_U64) aU32(b, 0xF9400000);
    else if (node.resolvedType == TY_USIZE || node.resolvedType == TY_U32 || isPtrType(node.resolvedType) || node.resolvedType >= TY_STRUCT_BASE) aU32(b, 0xB9400000);
    else aU32(b, 0xB9800000);
    return;
  }
  if (k == NK_ASSIGN) {
    let lhs: AstNode = node.left as AstNode;
    if (lhs.kind == NK_IDENT) {
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        emitAExpr(st, node.right);
        emitALoadSlot(st, 1, lhs.resolvedIdx);
        if (node.op == TK_PLUSEQ) aU32(b, 0x8B000020);
        else aU32(b, 0xCB000020);
      } else {
        emitAExpr(st, node.right);
      }
      emitAStoreSlot(st, 0, lhs.resolvedIdx);
    } else if (lhs.kind == NK_MEMBER || lhs.kind == NK_PROP) {
      emitAExpr(st, lhs.left);
      if (lhs.resolvedIdx != 0) { emitMovImm64(b, 1, lhs.resolvedIdx as i64); aU32(b, 0x8B010000); }
      emitPushX0(b);
      emitAExpr(st, node.right);
      emitPop(b, 1);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        if (lhs.resolvedType == TY_U8) aU32(b, 0x39400022);
        else if (lhs.resolvedType == TY_F64 || lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) aU32(b, 0xF9400022);
        else aU32(b, 0xB9400022);
        if (lhs.resolvedType == TY_F64) {
          aU32(b, 0x9E670000);
          aU32(b, 0x9E670041);
          aU32(b, 0x1E602820 if node.op == TK_PLUSEQ else 0x1E603820);
          aU32(b, 0x9E660000);
        } else {
          aU32(b, 0x8B000040 if node.op == TK_PLUSEQ else 0xCB000040);
        }
      }
      if (lhs.resolvedType == TY_U8 || lhs.resolvedType == TY_I8) aU32(b, 0x39000020);
      else if (lhs.resolvedType == TY_F64 || lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) aU32(b, 0xF9000020);
      else aU32(b, 0xB9000020);
    } else if (lhs.kind == NK_INDEX) {
      let elemSize: i32 = lhs.resolvedIdx if lhs.resolvedIdx > 0 else 4;
      emitAExpr(st, lhs.left);
      emitPushX0(b);
      emitAExpr(st, lhs.right);
      if (elemSize > 1) { emitMovImm64(b, 1, elemSize as i64); aU32(b, 0x9B017C00); }
      emitPop(b, 1);
      aU32(b, 0x8B010000);
      emitPushX0(b);
      emitAExpr(st, node.right);
      emitPop(b, 1);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        if (lhs.resolvedType == TY_U8) aU32(b, 0x39400022);
        else if (lhs.resolvedType == TY_F64 || lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) aU32(b, 0xF9400022);
        else aU32(b, 0xB9400022);
        if (lhs.resolvedType == TY_F64) {
          aU32(b, 0x9E670000);
          aU32(b, 0x9E670041);
          aU32(b, 0x1E602820 if node.op == TK_PLUSEQ else 0x1E603820);
          aU32(b, 0x9E660000);
        } else {
          aU32(b, 0x8B000040 if node.op == TK_PLUSEQ else 0xCB000040);
        }
      }
      if (lhs.resolvedType == TY_U8 || lhs.resolvedType == TY_I8) aU32(b, 0x39000020);
      else if (lhs.resolvedType == TY_F64 || lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) aU32(b, 0xF9000020);
      else aU32(b, 0xB9000020);
    } else if (lhs.kind == NK_UNARY && lhs.op == TK_STAR) {
      emitAExpr(st, lhs.left);
      emitPushX0(b);
      emitAExpr(st, node.right);
      emitPop(b, 1);
      if (lhs.resolvedType == TY_U8) aU32(b, 0x39000020);
      else if (lhs.resolvedType == TY_F64 || lhs.resolvedType == TY_I64 || isPtrType(lhs.resolvedType)) aU32(b, 0xF9000020);
      else aU32(b, 0xB9000020);
    }
    return;
  }
  if (k == NK_CALL) {
    if (node.resolvedIdx == -2) {
      // load<T>(ptr)
      emitAExpr(st, node.firstChild);
      let loadTy: i32 = node.resolvedType;
      if (loadTy == TY_U8) aU32(b, 0x39400000); // ldrb w0, [x0]
      else if (loadTy == TY_I8) aU32(b, 0x39800000); // ldrsb x0, [x0]
      else if (loadTy == TY_U16) aU32(b, 0x79400000); // ldrh w0, [x0]
      else if (loadTy == TY_I16) aU32(b, 0x79800000); // ldrsh x0, [x0]
      else if (loadTy == TY_F64 || loadTy == TY_I64 || loadTy == TY_U64) aU32(b, 0xF9400000); // ldr x0, [x0]
      else if (loadTy == TY_USIZE || loadTy == TY_U32 || isPtrType(loadTy) || loadTy >= TY_STRUCT_BASE) aU32(b, 0xB9400000); // ldr w0, [x0]
      else {
        aU32(b, 0xB9400000); // ldr w0, [x0]
        aU32(b, 0x93407C00); // sxtw x0, w0
      }
      return;
    }
    if (node.resolvedIdx == -3) {
      // store<T>(ptr, val)
      let arg0: usize = node.firstChild;
      let arg1: usize = (arg0 as AstNode).next if arg0 != 0 else 0;
      emitAExpr(st, arg0);
      emitPushX0(b);
      emitAExpr(st, arg1);
      emitPop(b, 1); // x1 = ptr
      let storeTy: i32 = TY_I32;
      if (node.extra != 0) storeTy = (node.extra as AstNode).resolvedType;
      else if (arg0 != 0 && isPtrType((arg0 as AstNode).resolvedType)) storeTy = ptrElemType((arg0 as AstNode).resolvedType);
      else if (arg1 != 0) storeTy = (arg1 as AstNode).resolvedType;
      if (storeTy == TY_U8 || storeTy == TY_I8) aU32(b, 0x39000020); // strb w0, [x1]
      else if (storeTy == TY_U16 || storeTy == TY_I16) aU32(b, 0x79000020); // strh w0, [x1]
      else if (storeTy == TY_F64 || storeTy == TY_I64 || storeTy == TY_U64) aU32(b, 0xF9000020); // str x0, [x1]
      else aU32(b, 0xB9000020); // str w0, [x1]
      return;
    }
    if (node.resolvedIdx == -4) {
      // x as T
      emitAExpr(st, node.firstChild);
      return;
    }
    if (node.resolvedIdx == -5) {
      // memory.grow(pages): align __bm_bump to 64KB, advance by (pages << 16), return prevPages
      emitAExpr(st, node.firstChild);
      aU32(b, 0xD2A00022); // movz x2, #1, lsl #16
      aU32(b, 0x9B027C02); // mul x2, x0, x2
      let pAdr: i32 = aLen(b);
      aU32(b, 0x10000001); // adr x1, __bm_bump
      st.bumpFixups = addAFixup(st.bumpFixups, pAdr, 0);
      aU32(b, 0xF9400023); // ldr x3, [x1]
      aU32(b, 0xD29FFFE4); // movz x4, #0xFFFF
      aU32(b, 0x8B040063); // add x3, x3, x4
      aU32(b, 0x8A240063); // bic x3, x3, x4
      aU32(b, 0x8B020064); // add x4, x3, x2
      aU32(b, 0xF9000024); // str x4, [x1]
      aU32(b, 0xD350FC60); // lsr x0, x3, #16
      return;
    }
    if (node.resolvedIdx == -20) {
      // atomicLoad<T>(ptr, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = (arg0 as AstNode).next if arg0 != 0 else 0;
      let elemTy: i32 = atomicElemTypeA(node, arg0, 0);
      emitAExpr(st, arg0);
      if (arg1 != 0 && (arg1 as AstNode).kind != NK_INT) {
        emitPushX0(b);
        emitAExpr(st, arg1);
        emitPop(b, 0);
      }
      if (isAtomic64A(elemTy)) {
        aU32(b, 0xC8DFFC00); // ldar x0, [x0]
      } else {
        aU32(b, 0x88DFFC00); // ldar w0, [x0]
        if (elemTy != TY_U32) aU32(b, 0x93407C00); // sxtw x0, w0
      }
      return;
    }
    if (node.resolvedIdx == -21) {
      // atomicStore<T>(ptr, val, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = (arg0 as AstNode).next if arg0 != 0 else 0;
      let arg2: usize = (arg1 as AstNode).next if arg1 != 0 else 0;
      let elemTy: i32 = atomicElemTypeA(node, arg0, arg1);
      emitAExpr(st, arg0);
      emitPushX0(b);
      emitAExpr(st, arg1);
      if (arg2 != 0 && (arg2 as AstNode).kind != NK_INT) {
        emitPushX0(b);
        emitAExpr(st, arg2);
        emitPop(b, 0);
      }
      emitPop(b, 1); // x1 = ptr
      if (isAtomic64A(elemTy)) {
        aU32(b, 0xC89FFC20); // stlr x0, [x1]
      } else {
        aU32(b, 0x889FFC20); // stlr w0, [x1]
      }
      return;
    }
    if (node.resolvedIdx == -22) {
      // atomicCas<T>(ptr, expected, desired, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = (arg0 as AstNode).next if arg0 != 0 else 0;
      let arg2: usize = (arg1 as AstNode).next if arg1 != 0 else 0;
      let arg3: usize = (arg2 as AstNode).next if arg2 != 0 else 0;
      let elemTy: i32 = atomicElemTypeA(node, arg0, arg1);
      let is64: bool = isAtomic64A(elemTy);
      emitAExpr(st, arg0);
      emitPushX0(b); // ptr
      emitAExpr(st, arg1);
      emitPushX0(b); // expected
      emitAExpr(st, arg2);
      if (arg3 != 0 && (arg3 as AstNode).kind != NK_INT) {
        emitPushX0(b);
        emitAExpr(st, arg3);
        emitPop(b, 0);
      }
      aU32(b, 0xAA0003E2); // mov x2, x0 (desired)
      emitPop(b, 1); // x1 = expected
      emitPop(b, 3); // x3 = ptr
      let loopOff: i32 = aLen(b);
      if (is64) {
        aU32(b, 0xC85FFC60); // ldaxr x0, [x3]
        aU32(b, 0xEB01001F); // cmp x0, x1
      } else {
        aU32(b, 0x885FFC60); // ldaxr w0, [x3]
        aU32(b, 0x6B01001F); // cmp w0, w1
      }
      let jFail: i32 = aLen(b);
      aU32(b, 0x54000001); // b.ne done
      if (is64) {
        aU32(b, 0xC804FC62); // stlxr w4, x2, [x3]
      } else {
        aU32(b, 0x8804FC62); // stlxr w4, w2, [x3]
      }
      let jRetry: i32 = aLen(b);
      aU32(b, 0x35000004); // cbnz w4, loopOff
      aPatchCond19(b, jRetry, loopOff);
      aPatchCond19(b, jFail, aLen(b));
      aU32(b, 0xD5033F5F); // clrex
      if (!is64 && elemTy != TY_U32) aU32(b, 0x93407C00); // sxtw x0, w0
      return;
    }
    if (node.resolvedIdx == -23) {
      // atomicAdd<T>(ptr, delta, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = (arg0 as AstNode).next if arg0 != 0 else 0;
      let arg2: usize = (arg1 as AstNode).next if arg1 != 0 else 0;
      let elemTy: i32 = atomicElemTypeA(node, arg0, arg1);
      let is64: bool = isAtomic64A(elemTy);
      emitAExpr(st, arg0);
      emitPushX0(b); // ptr
      emitAExpr(st, arg1);
      if (arg2 != 0 && (arg2 as AstNode).kind != NK_INT) {
        emitPushX0(b);
        emitAExpr(st, arg2);
        emitPop(b, 0);
      }
      aU32(b, 0xAA0003E1); // mov x1, x0 (delta)
      emitPop(b, 3); // x3 = ptr
      let loopOff: i32 = aLen(b);
      if (is64) {
        aU32(b, 0xC85FFC60); // ldaxr x0, [x3]
        aU32(b, 0x8B010002); // add x2, x0, x1
        aU32(b, 0xC804FC62); // stlxr w4, x2, [x3]
      } else {
        aU32(b, 0x885FFC60); // ldaxr w0, [x3]
        aU32(b, 0x0B010002); // add w2, w0, w1
        aU32(b, 0x8804FC62); // stlxr w4, w2, [x3]
      }
      let jRetry: i32 = aLen(b);
      aU32(b, 0x35000004); // cbnz w4, loopOff
      aPatchCond19(b, jRetry, loopOff);
      if (!is64 && elemTy != TY_U32) aU32(b, 0x93407C00); // sxtw x0, w0
      return;
    }
    if (node.resolvedIdx == -24) {
      // fence(order)
      if (node.firstChild != 0 && (node.firstChild as AstNode).kind != NK_INT) {
        emitAExpr(st, node.firstChild);
      }
      aU32(b, 0xD5033BBF); // dmb ish
      return;
    }
    if (node.resolvedIdx <= -45 && node.resolvedIdx >= -51 && node.firstChild != 0) {
      // atomicExchange (-45), And (-46), Or (-47), Xor (-48), Sub (-49), Min (-50), Max (-51)
      let arg0: usize = node.firstChild;
      let arg1: usize = (arg0 as AstNode).next if arg0 != 0 else 0;
      let arg2: usize = (arg1 as AstNode).next if arg1 != 0 else 0;
      let elemTy: i32 = atomicElemTypeA(node, arg0, arg1);
      let is64: bool = isAtomic64A(elemTy);
      emitAExpr(st, arg0);
      emitPushX0(b); // ptr
      emitAExpr(st, arg1);
      if (arg2 != 0 && (arg2 as AstNode).kind != NK_INT) {
        emitPushX0(b);
        emitAExpr(st, arg2);
        emitPop(b, 0);
      }
      aU32(b, 0xAA0003E1); // mov x1, x0 (val)
      emitPop(b, 3); // x3 = ptr
      let loopOff: i32 = aLen(b);
      if (is64) {
        aU32(b, 0xC85FFC60); // ldaxr x0, [x3]
        if (node.resolvedIdx == -45) aU32(b, 0xAA0103E2); // mov x2, x1
        else if (node.resolvedIdx == -46) aU32(b, 0x8A010002); // and x2, x0, x1
        else if (node.resolvedIdx == -47) aU32(b, 0xAA010002); // orr x2, x0, x1
        else if (node.resolvedIdx == -48) aU32(b, 0xCA010002); // eor x2, x0, x1
        else if (node.resolvedIdx == -49) aU32(b, 0xCB010002); // sub x2, x0, x1
        else {
          aU32(b, 0xEB00003F); // cmp x1, x0
          aU32(b, 0x9A80C022 if node.resolvedIdx == -51 else 0x9A80B022); // csel x2, x1, x0, gt / lt
        }
        aU32(b, 0xC804FC62); // stlxr w4, x2, [x3]
      } else {
        aU32(b, 0x885FFC60); // ldaxr w0, [x3]
        if (node.resolvedIdx == -45) aU32(b, 0x2A0103E2); // mov w2, w1
        else if (node.resolvedIdx == -46) aU32(b, 0x0A010002); // and w2, w0, w1
        else if (node.resolvedIdx == -47) aU32(b, 0x2A010002); // orr w2, w0, w1
        else if (node.resolvedIdx == -48) aU32(b, 0x4A010002); // eor w2, w0, w1
        else if (node.resolvedIdx == -49) aU32(b, 0x4B010002); // sub w2, w0, w1
        else {
          let isMax: bool = node.resolvedIdx == -51;
          aU32(b, 0x6B00003F); // cmp w1, w0
          if (elemTy == TY_U32) {
            aU32(b, 0x1A808022 if isMax else 0x1A803022); // csel w2, w1, w0, hi / lo
          } else {
            aU32(b, 0x1A80C022 if isMax else 0x1A80B022); // csel w2, w1, w0, gt / lt
          }
        }
        aU32(b, 0x8804FC62); // stlxr w4, w2, [x3]
      }
      let jRetry: i32 = aLen(b);
      aU32(b, 0x35000004); // cbnz w4, loopOff
      aPatchCond19(b, jRetry, loopOff);
      if (!is64 && elemTy != TY_U32) aU32(b, 0x93407C00); // sxtw x0, w0
      return;
    }
    if (node.resolvedIdx == -25 || node.resolvedIdx == -52) {
      // atomicWait32 (-25) / atomicWait64 (-52)(ptr, expected, timeoutNs) -> Linux AArch64 SYS_futex(98)
      let arg0: usize = node.firstChild;
      let arg1: usize = (arg0 as AstNode).next if arg0 != 0 else 0;
      let arg2: usize = (arg1 as AstNode).next if arg1 != 0 else 0;
      emitAExpr(st, arg0);
      emitPushX0(b); // ptr
      if (arg1 != 0) emitAExpr(st, arg1);
      else emitMovImm64(b, 0, 0i64);
      emitPushX0(b); // expected
      if (arg2 != 0) {
        emitAExpr(st, arg2);
        if ((arg2 as AstNode).resolvedType != TY_I64) aU32(b, 0x93407C00); // sxtw x0, w0
      } else {
        emitMovImm64(b, 0, -1i64);
      }
      if (node.resolvedIdx == -52) {
        aU32(b, 0xF9400BE9); // ldr x9, [sp, #16] (ptr)
        aU32(b, 0xF94003EA); // ldr x10, [sp, #0] (expected64)
        aU32(b, 0xC8DFFD2B); // ldar x11, [x9]
        aU32(b, 0xEB0A017F); // cmp x11, x10
        let jEq: i32 = aLen(b);
        aU32(b, 0x54000000); // b.eq futex_wait
        aU32(b, 0x910083FF); // add sp, sp, #32
        aU32(b, 0x52800020); // mov w0, #1
        let jDone: i32 = aLen(b);
        aU32(b, 0x14000000); // b done
        aPatchCond19(b, jEq, aLen(b));
        emitAFutexWaitBody(b);
        aPatchB26(b, jDone, aLen(b));
      } else {
        emitAFutexWaitBody(b);
      }
      return;
    }
    if (node.resolvedIdx == -26) {
      // atomicNotify(ptr, count) -> Linux AArch64 SYS_futex(98, FUTEX_WAKE_PRIVATE=129)
      let arg0: usize = node.firstChild;
      let arg1: usize = (arg0 as AstNode).next if arg0 != 0 else 0;
      emitAExpr(st, arg0);
      emitPushX0(b); // ptr
      if (arg1 != 0) emitAExpr(st, arg1);
      else emitMovImm64(b, 0, 1i64);
      aU32(b, 0x2A0003E2); // mov w2, w0 (count)
      aU32(b, 0x7100005F); // cmp w2, #0
      aU32(b, 0x5400004A); // b.ge +8
      aU32(b, 0x12B00002); // mov w2, #0x7fffffff
      emitPop(b, 0); // x0 = ptr
      aU32(b, 0x52801021); // mov w1, #129 (FUTEX_WAKE_PRIVATE)
      aU32(b, 0xD2800003); // mov x3, #0
      aU32(b, 0xD2800004); // mov x4, #0
      aU32(b, 0xD2800005); // mov x5, #0
      aU32(b, 0xD2800C48); // mov x8, #98 (SYS_futex)
      aU32(b, 0xD4000001); // svc #0
      return;
    }
    if (node.resolvedIdx == -27) {
      // threadYield() -> yield
      aU32(b, 0xD503203F); // yield
      return;
    }
    if (node.resolvedIdx == -28) {
      // threadSpawn(workerFn, stackTop, argPtr) -> Linux AArch64 SYS_clone (220)
      let arg0: usize = node.firstChild;
      let arg1: usize = (arg0 as AstNode).next if arg0 != 0 else 0;
      let arg2: usize = (arg1 as AstNode).next if arg1 != 0 else 0;
      let fnWasmIdx: i32 = (arg0 as AstNode).resolvedIdx if arg0 != 0 else 0;
      if (arg1 != 0) emitAExpr(st, arg1);
      else emitMovImm64(b, 0, 0i64);
      aU32(b, 0x927CEC00); // and x0, x0, #-16
      emitPushX0(b); // stackTop
      if (arg2 != 0) emitAExpr(st, arg2);
      else emitMovImm64(b, 0, 0i64);
      aU32(b, 0xAA0003E9); // mov x9, x0 (argPtr)
      emitPop(b, 1); // x1 = stackTop
      let fnPatchOff: i32 = aLen(b);
      aU32(b, 0x1000000A); // adr x10, workerFn
      st.fnAddrFixups = addAFixup(st.fnAddrFixups, fnPatchOff, fnWasmIdx);
      aU32(b, 0xD1004021); // sub x1, x1, #16
      aU32(b, 0xA9002829); // stp x9, x10, [x1]
      emitMovImm64(b, 0, 0x10f00 as i64); // flags = CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_SIGHAND|CLONE_THREAD
      aU32(b, 0xD2800002); // mov x2, #0 (ptid)
      aU32(b, 0xD2800003); // mov x3, #0 (tls)
      aU32(b, 0xD2800004); // mov x4, #0 (ctid)
      aU32(b, 0xD2801B88); // mov x8, #220 (SYS_clone)
      aU32(b, 0xD4000001); // svc #0
      let jParent: i32 = aLen(b);
      aU32(b, 0xB5000000); // cbnz x0, parent_done
      aU32(b, 0xA8C127E0); // ldp x0, x9, [sp], #16
      aU32(b, 0xD63F0120); // blr x9
      aU32(b, 0xD2800000); // mov x0, #0
      aU32(b, 0xD2800BA8); // mov x8, #93 (SYS_exit)
      aU32(b, 0xD4000001); // svc #0
      aPatchCond19(b, jParent, aLen(b));
      return;
    }
    if (node.resolvedIdx == -54) {
      // threadId() -> Linux AArch64 SYS_gettid (178)
      aU32(b, 0xD2801648); // mov x8, #178
      aU32(b, 0xD4000001); // svc #0
      return;
    }
    if (node.resolvedIdx == -55) {
      // callIndirect1(fnPtr, arg0) -> x9 = fnPtr, x0 = arg0, blr x9
      let arg0: usize = node.firstChild;
      let arg1: usize = (arg0 as AstNode).next if arg0 != 0 else 0;
      if (arg0 != 0) emitAExpr(st, arg0);
      else emitMovImm64(b, 0, 0i64);
      emitPushX0(b); // fnPtr
      if (arg1 != 0) emitAExpr(st, arg1);
      else emitMovImm64(b, 0, 0i64);
      emitPop(b, 9); // x9 = fnPtr
      aU32(b, 0xD63F0120); // blr x9
      return;
    }
    if (node.resolvedIdx == -56) {
      // callIndirectRange(fnPtr, lo, hi, ctx) -> x9 = fnPtr, x0 = lo, x1 = hi, x2 = ctx, blr x9
      let arg0: usize = node.firstChild;
      let arg1: usize = (arg0 as AstNode).next if arg0 != 0 else 0;
      let arg2: usize = (arg1 as AstNode).next if arg1 != 0 else 0;
      let arg3: usize = (arg2 as AstNode).next if arg2 != 0 else 0;
      if (arg0 != 0) emitAExpr(st, arg0);
      else emitMovImm64(b, 0, 0i64);
      emitPushX0(b); // fnPtr
      if (arg1 != 0) emitAExpr(st, arg1);
      else emitMovImm64(b, 0, 0i64);
      emitPushX0(b); // lo
      if (arg2 != 0) emitAExpr(st, arg2);
      else emitMovImm64(b, 0, 0i64);
      emitPushX0(b); // hi
      if (arg3 != 0) emitAExpr(st, arg3);
      else emitMovImm64(b, 0, 0i64);
      aU32(b, 0xAA0003E2); // mov x2, x0 (ctx)
      emitPop(b, 1); // x1 = hi
      emitPop(b, 0); // x0 = lo
      emitPop(b, 9); // x9 = fnPtr
      aU32(b, 0xD63F0120); // blr x9
      return;
    }
    if (node.resolvedIdx == -76) {
      // fnAddr(fnIdent) -> adr x0, targetFn
      let fnOff: i32 = aLen(b);
      aU32(b, 0x10000000); // adr x0, 0
      st.fnAddrFixups = addAFixup(st.fnAddrFixups, fnOff, node.intVal);
      return;
    }
    if (node.resolvedIdx == -39) {
      // workgroupLoadF32(idx) -> 0.0 fallback on CPU
      if (node.firstChild != 0) emitAExpr(st, node.firstChild);
      emitMovImm64(b, 0, 0i64);
      return;
    }
    if (node.resolvedIdx == -40) {
      // workgroupStoreF32(idx, val) -> no-op fallback on CPU
      let a: usize = node.firstChild;
      while (a != 0) {
        emitAExpr(st, a);
        a = (a as AstNode).next;
      }
      return;
    }
    if (node.resolvedIdx == -60) {
      // volatileLoad<T>(ptr)
      emitAExpr(st, node.firstChild);
      let loadTy: i32 = node.resolvedType;
      if (loadTy == TY_U8) aU32(b, 0x39400000); // ldrb w0, [x0]
      else if (loadTy == TY_F64 || loadTy == TY_I64 || loadTy == TY_USIZE || isPtrType(loadTy)) aU32(b, 0xF9400000); // ldr x0, [x0]
      else {
        aU32(b, 0xB9400000); // ldr w0, [x0]
        if (loadTy != TY_U32) aU32(b, 0x93407C00); // sxtw x0, w0
      }
      return;
    }
    if (node.resolvedIdx == -61) {
      // volatileStore<T>(ptr, val)
      let arg0: usize = node.firstChild;
      let arg1: usize = (arg0 as AstNode).next if arg0 != 0 else 0;
      emitAExpr(st, arg0);
      emitPushX0(b);
      emitAExpr(st, arg1);
      emitPop(b, 1); // x1 = ptr
      let storeTy: i32 = TY_I32;
      if (node.extra != 0) storeTy = (node.extra as AstNode).resolvedType;
      else if (arg0 != 0 && isPtrType((arg0 as AstNode).resolvedType)) storeTy = ptrElemType((arg0 as AstNode).resolvedType);
      else if (arg1 != 0) storeTy = (arg1 as AstNode).resolvedType;
      if (storeTy == TY_U8) aU32(b, 0x39000020); // strb w0, [x1]
      else if (storeTy == TY_F64 || storeTy == TY_I64 || storeTy == TY_USIZE || isPtrType(storeTy)) aU32(b, 0xF9000020); // str x0, [x1]
      else aU32(b, 0xB9000020); // str w0, [x1]
      return;
    }
    if (node.resolvedIdx == -62) {
      // ioBarrier() -> dsb sy
      aU32(b, 0xD5033F9F);
      return;
    }
    if (node.resolvedIdx == -67) {
      // hlt() -> wfi
      aU32(b, 0xD503207F);
      return;
    }
    let nArgs: i32 = 0;
    let a: usize = node.firstChild;
    while (a != 0) {
      emitAExpr(st, a);
      emitPushX0(b);
      nArgs++;
      a = (a as AstNode).next;
    }
    let stackPopBytes: i32 = 0;
    if (nArgs <= 8) {
      let idx: i32 = nArgs - 1;
      while (idx >= 0) {
        emitPop(b, idx);
        idx--;
      }
    } else {
      let stackArgs: i32 = nArgs - 8;
      let stackBytes: i32 = (stackArgs * 8 + 15) & ~15;
      stackPopBytes = stackBytes + nArgs * 16;
      if (stackBytes <= 4095) aU32(b, 0xD10003FF | (stackBytes << 10));
      else { emitMovImm64(b, 9, stackBytes as i64); aU32(b, 0xCB2963FF); }
      for (let si: i32 = 8; si < nArgs; si++) {
        let srcOff: i32 = stackBytes + (nArgs - 1 - si) * 16;
        let dstOff: i32 = (si - 8) * 8;
        aU32(b, 0xF94003E9 | ((srcOff >> 3) << 10)); // ldr x9, [sp, #srcOff]
        aU32(b, 0xF90003E9 | ((dstOff >> 3) << 10)); // str x9, [sp, #dstOff]
      }
      for (let ri: i32 = 0; ri < 8; ri++) {
        let srcOff: i32 = stackBytes + (nArgs - 1 - ri) * 16;
        aU32(b, 0xF94003E0 | ((srcOff >> 3) << 10) | ri); // ldr x_ri, [sp, #srcOff]
      }
    }

    if (sliceEq(node.namePtr, node.nameLen, "uefi_print", 10)) {
      aU32(b, 0xF9402009); // ldr x9, [x0, #0x40]
      aU32(b, 0xF940052A); // ldr x10, [x9, #0x08]
      aU32(b, 0xD10243FF); // sub sp, sp, #144
      aU32(b, 0x910003EB); // mov x11, sp
      emitMovImm64(b, 12, 0i64);
      let loopOff: i32 = aLen(b);
      aU32(b, 0xEB02019F); // cmp x12, x2
      let jDone: i32 = aLen(b);
      aU32(b, 0x5400000A); // b.ge done
      aU32(b, 0x386C682D); // ldrb w13, [x1, x12]
      aU32(b, 0x782C796D); // strh w13, [x11, x12, lsl #1]
      aU32(b, 0x9100058C); // add x12, x12, #1
      let bLoop: i32 = aLen(b);
      aU32(b, 0x14000000);
      aPatchB26(b, bLoop, loopOff);
      aPatchCond19(b, jDone, aLen(b));
      aU32(b, 0x782C797F); // strh wzr, [x11, x12, lsl #1]
      aU32(b, 0xAA0903E0); // mov x0, x9
      aU32(b, 0xAA0B03E1); // mov x1, x11
      aU32(b, 0xD63F0140); // blr x10
      aU32(b, 0x910243FF); // add sp, sp, #144
      return;
    }

    let callPatch: i32 = aLen(b);
    aU32(b, 0x94000000); // bl 0
    st.callFixups = addAFixup(st.callFixups, callPatch, node.resolvedIdx);
    if (stackPopBytes > 0) {
      if (stackPopBytes <= 4095) aU32(b, 0x910003FF | (stackPopBytes << 10));
      else { emitMovImm64(b, 9, stackPopBytes as i64); aU32(b, 0x8B2963FF); }
    }
    return;
  }
}

function emitAStmt(st: AState, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node: AstNode = stmtPtr as AstNode;
  let b: Buf = st.buf;
  let k: i32 = node.kind;

  if (k == NK_LET) {
    if (node.right != 0) {
      emitAExpr(st, node.right);
      emitStoreLocal(b, 0, -(node.resolvedIdx + 1) * 8);
    }
    return;
  }
  if (k == NK_EXPR_STMT) { emitAExpr(st, node.left); return; }
  if (k == NK_RETURN) {
    if (node.left != 0) emitAExpr(st, node.left);
    let j: i32 = aLen(b); aU32(b, 0x14000000);
    st.epilogueFixups = addAFixup(st.epilogueFixups, j, 0);
    return;
  }
  if (k == NK_BLOCK) {
    let s: usize = node.firstChild;
    while (s != 0) { emitAStmt(st, s); s = (s as AstNode).next; }
    return;
  }
  if (k == NK_IF) {
    emitAExpr(st, node.left);
    let jElse: i32 = aLen(b); aU32(b, 0xB4000000);
    emitAStmt(st, node.right);
    if (node.extra != 0) {
      let jEnd: i32 = aLen(b); aU32(b, 0x14000000);
      aPatchCond19(b, jElse, aLen(b));
      emitAStmt(st, node.extra);
      aPatchB26(b, jEnd, aLen(b));
    } else {
      aPatchCond19(b, jElse, aLen(b));
    }
    return;
  }
  if (k == NK_WHILE) {
    let oldBrk: usize = st.breakFixups;
    let oldCont: usize = st.continueFixups;
    st.breakFixups = 0; st.continueFixups = 0;
    let loopStart: i32 = aLen(b);
    emitAExpr(st, node.left);
    let jExit: i32 = aLen(b); aU32(b, 0xB4000000);
    emitAStmt(st, node.right);
    let jBack: i32 = aLen(b); aU32(b, 0x14000000);
    aPatchB26(b, jBack, loopStart);
    let loopEnd: i32 = aLen(b);
    aPatchCond19(b, jExit, loopEnd);
    let bf: usize = st.breakFixups;
    while (bf != 0) { let fx: AFixup = bf as AFixup; aPatchB26(b, fx.patchOffset, loopEnd); bf = fx.next; }
    let cf: usize = st.continueFixups;
    while (cf != 0) { let fx: AFixup = cf as AFixup; aPatchB26(b, fx.patchOffset, loopStart); cf = fx.next; }
    st.breakFixups = oldBrk; st.continueFixups = oldCont;
    return;
  }
  if (k == NK_FOR) {
    let oldBrk: usize = st.breakFixups;
    let oldCont: usize = st.continueFixups;
    st.breakFixups = 0; st.continueFixups = 0;
    if (node.extra != 0) emitAStmt(st, node.extra);
    let loopStart: i32 = aLen(b);
    let jExit: i32 = -1;
    if (node.left != 0) { emitAExpr(st, node.left); jExit = aLen(b); aU32(b, 0xB4000000); }
    if (node.firstChild != 0) emitAStmt(st, node.firstChild);
    let contTarget: i32 = aLen(b);
    if (node.right != 0) emitAExpr(st, node.right);
    let jBack: i32 = aLen(b); aU32(b, 0x14000000);
    aPatchB26(b, jBack, loopStart);
    let loopEnd: i32 = aLen(b);
    if (jExit >= 0) aPatchCond19(b, jExit, loopEnd);
    let bf: usize = st.breakFixups;
    while (bf != 0) { let fx: AFixup = bf as AFixup; aPatchB26(b, fx.patchOffset, loopEnd); bf = fx.next; }
    let cf: usize = st.continueFixups;
    while (cf != 0) { let fx: AFixup = cf as AFixup; aPatchB26(b, fx.patchOffset, contTarget); cf = fx.next; }
    st.breakFixups = oldBrk; st.continueFixups = oldCont;
    return;
  }
  if (k == NK_BREAK) {
    let j: i32 = aLen(b); aU32(b, 0x14000000);
    st.breakFixups = addAFixup(st.breakFixups, j, 0);
    return;
  }
  if (k == NK_CONTINUE) {
    let j: i32 = aLen(b); aU32(b, 0x14000000);
    st.continueFixups = addAFixup(st.continueFixups, j, 0);
    return;
  }
  if (k == NK_LABEL) {
    store<i32>(st.labelOffsets + ((node.resolvedIdx * 4) as usize), aLen(b));
    return;
  }
  if (k == NK_JUMP) {
    if (node.left != 0) {
      emitAExpr(st, node.left);
      let jTrue: i32 = aLen(b); aU32(b, 0xB5000000);
      st.labelFixups = addALabelFixup(st.labelFixups, jTrue, node.resolvedIdx, 1);
      let jFalse: i32 = aLen(b); aU32(b, 0x14000000);
      st.labelFixups = addALabelFixup(st.labelFixups, jFalse, node.intVal, 0);
    } else {
      let j: i32 = aLen(b); aU32(b, 0x14000000);
      st.labelFixups = addALabelFixup(st.labelFixups, j, node.resolvedIdx, 0);
    }
    return;
  }
}

export function prepareAArch64Program(inPath: usize, inLen: i32): usize {
  return prepareProgram(inPath, inLen);
}

export function prepareA64ProgramStrict(inPath: usize, inLen: i32, strictMem: bool): usize {
  return prepareProgramStrict(inPath, inLen, strictMem);
}

export function prepareA64ProgramMode(inPath: usize, inLen: i32, strictMem: bool, safeMem: bool): usize {
  return prepareProgramMode(inPath, inLen, strictMem, safeMem);
}

function countMaxLabelIdA(nodePtr: usize): i32 {
  if (nodePtr == 0) return 0;
  let n: AstNode = nodePtr as AstNode;
  let mx: i32 = n.resolvedIdx if n.kind == NK_LABEL else 0;
  let a: i32 = countMaxLabelIdA(n.left); if (a > mx) mx = a;
  let b: i32 = countMaxLabelIdA(n.right); if (b > mx) mx = b;
  let c: i32 = countMaxLabelIdA(n.extra); if (c > mx) mx = c;
  let ch: usize = n.firstChild;
  while (ch != 0) {
    let cm: i32 = countMaxLabelIdA(ch); if (cm > mx) mx = cm;
    ch = (ch as AstNode).next;
  }
  return mx;
}

export function createAArch64State(progPtr: usize, b: Buf): AState {
  let maxFnIdx: i32 = 0;
  let maxLabelIdx: i32 = 0;
  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let sd: AstNode = cur as AstNode;
    if (sd.kind == NK_FN && (sd.op & 2) == 0) {
      if (sd.resolvedIdx > maxFnIdx) maxFnIdx = sd.resolvedIdx;
      let ml: i32 = countMaxLabelIdA(sd.right);
      if (ml > maxLabelIdx) maxLabelIdx = ml;
    }
    cur = sd.next;
  }
  let stPtr: usize = alloc(sizeof(AState));
  let st: AState = stPtr as AState;
  st.buf = b;
  st.progPtr = progPtr;
  st.fnAddrFixups = 0;
  st.globalFixups = 0;
  st.fnOffsets = alloc((maxFnIdx + 1) * 4 + 8);
  st.labelOffsets = alloc((maxLabelIdx + 1) * 4 + 8);
  return stPtr;
}

export function emitAArch64Functions(progPtr: usize, st: AState): i32 {
  let b: Buf = st.buf;
  let mainIdx: i32 = -1;
  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      store<i32>(st.fnOffsets + ((d.resolvedIdx * 4) as usize), aLen(b));
      if (sliceEq(d.namePtr, d.nameLen, "main", 4)) mainIdx = d.resolvedIdx;
      let ssaHandled: bool = false;
      let ssaFn: usize = ssaLowerAstFn(progPtr, cur, d.resolvedIdx);
      if (ssaFn != 0) {
        ssaRunScalarOptPasses(ssaFn);
        ssaHandled = emitSsaFnAArch64(st, ssaFn);
      }
      if (!ssaHandled) {
      let frameSize: i32 = (d.intVal * 8 + 15) & ~15;
      if (frameSize < 16) frameSize = 16;
      st.frameSize = frameSize;
      st.epilogueFixups = 0;
      st.labelFixups = 0;

      aU32(b, 0xA9BF7BFD); // stp x29, x30, [sp, #-16]!
      aU32(b, 0x910003FD); // mov x29, sp
      if (frameSize <= 4095) aU32(b, 0xD10003FF | (frameSize << 10));
      else { emitMovImm64(b, 9, frameSize as i64); aU32(b, 0xCB2963FF); }

      let p: usize = d.firstChild;
      let pIdx: i32 = 0;
      while (p != 0) {
        let pn: AstNode = p as AstNode;
        if (pIdx < 8) {
          emitStoreLocal(b, pIdx, -(pn.resolvedIdx + 1) * 8);
        } else {
          emitLoadLocal(b, 9, 16 + (pIdx - 8) * 8);
          emitStoreLocal(b, 9, -(pn.resolvedIdx + 1) * 8);
        }
        pIdx++;
        p = pn.next;
      }

      emitAStmt(st, d.right);

      let epiOff: i32 = aLen(b);
      let ef: usize = st.epilogueFixups;
      while (ef != 0) {
        let fx: AFixup = ef as AFixup;
        aPatchB26(b, fx.patchOffset, epiOff);
        ef = fx.next;
      }

      let lf: usize = st.labelFixups;
      while (lf != 0) {
        let lfx: AFixup = lf as AFixup;
        let tOff: i32 = load<i32>(st.labelOffsets + ((lfx.targetIdx * 4) as usize));
        if (lfx.isBranch != 0) aPatchCond19(b, lfx.patchOffset, tOff);
        else aPatchB26(b, lfx.patchOffset, tOff);
        lf = lfx.next;
      }

      aU32(b, 0x910003BF); // mov sp, x29
      aU32(b, 0xA8C17BFD); // ldp x29, x30, [sp], #16
      aU32(b, 0xD65F03C0); // ret
      }
    }
    cur = d.next;
  }
  return mainIdx;
}

export function patchAArch64CallsAndStrings(b: Buf, st: AState, startCallPatch: i32, mainIdx: i32): void {
  if (mainIdx >= 0) {
    let mainOff: i32 = load<i32>(st.fnOffsets + ((mainIdx * 4) as usize));
    aPatchB26(b, startCallPatch, mainOff);
  }
  let cf: usize = st.callFixups;
  while (cf != 0) {
    let fx: AFixup = cf as AFixup;
    let targetOff: i32 = load<i32>(st.fnOffsets + ((fx.targetIdx * 4) as usize));
    aPatchB26(b, fx.patchOffset, targetOff);
    cf = fx.next;
  }
  let faf: usize = st.fnAddrFixups;
  while (faf != 0) {
    let fx: AFixup = faf as AFixup;
    let targetOff: i32 = load<i32>(st.fnOffsets + ((fx.targetIdx * 4) as usize));
    aPatchAdr21(b, fx.patchOffset, targetOff);
    faf = fx.next;
  }
  let sf: usize = st.strFixups;
  while (sf != 0) {
    while ((aLen(b) & 7) != 0) aByte(b, 0);
    let sfx: AFixup = sf as AFixup;
    let strOff: i32 = aLen(b);
    for (let i: i32 = 0; i < sfx.len; i++) aByte(b, load<u8>(sfx.ptr + i) as i32);
    aByte(b, 0);
    aPatchAdr21(b, sfx.patchOffset, strOff);
    sf = sfx.next;
  }
  if (st.globalFixups != 0) {
    let maxG: i32 = 0;
    let gfScan: usize = st.globalFixups;
    while (gfScan != 0) {
      let fx: AFixup = gfScan as AFixup;
      if (fx.targetIdx > maxG) maxG = fx.targetIdx;
      gfScan = fx.next;
    }
    while ((aLen(b) & 7) != 0) aByte(b, 0);
    let globalsBase: i32 = aLen(b);
    for (let gi: i32 = 0; gi <= maxG; gi++) aU64(b, 0, 0);
    if (st.progPtr != 0) {
      let gCur: usize = (st.progPtr as AstNode).firstChild;
      let fScratch: usize = alloc(8);
      while (gCur != 0) {
        let gd: AstNode = gCur as AstNode;
        if (gd.kind == NK_GLOBAL_LET && gd.resolvedIdx >= 0 && gd.resolvedIdx <= maxG && gd.right != 0) {
          let slotOff: i32 = globalsBase + gd.resolvedIdx * 8;
          let rNode: AstNode = gd.right as AstNode;
          if (gd.resolvedType == TY_F64 || gd.resolvedType == TY_F32) {
            let fVal: f64 = 0.0;
            if (rNode.kind == NK_FLOAT) fVal = rNode.floatVal;
            else if (rNode.kind == NK_UNARY && rNode.op == TK_MINUS && rNode.left != 0 && (rNode.left as AstNode).kind == NK_FLOAT) {
              fVal = 0.0 - (rNode.left as AstNode).floatVal;
            } else if (rNode.kind == NK_INT) fVal = rNode.intVal as f64;
            store<f64>(fScratch, fVal);
            aPatch32(b, slotOff, load<i32>(fScratch));
            aPatch32(b, slotOff + 4, load<i32>(fScratch + 4));
          } else {
            let initNode: AstNode = rNode;
            while (initNode.kind == NK_CAST && initNode.left != 0) {
              initNode = initNode.left as AstNode;
            }
            let maxU32G: i64 = ((1i64) << (32i64)) - (1i64);
            let minI32G: i64 = (0i64) - ((1i64) << (31i64));
            let initVal64: i64 = 0i64;
            if (initNode.kind == NK_BOOL) {
              initVal64 = (1 if initNode.intVal != 0 else 0) as i64;
            } else if (initNode.kind == NK_INT) {
              if (
                (initNode.intVal64 as i32) == initNode.intVal &&
                (gd.resolvedType == TY_I64 ||
                  gd.resolvedType == TY_U64 ||
                  gd.resolvedType == TY_U32 ||
                  gd.resolvedType == TY_USIZE ||
                  isPtrType(gd.resolvedType) ||
                  initNode.intVal64 > maxU32G ||
                  initNode.intVal64 < minI32G)
              ) {
                initVal64 = initNode.intVal64;
              } else {
                initVal64 = initNode.intVal as i64;
              }
            } else if (initNode.kind == NK_UNARY && initNode.op == TK_MINUS && initNode.left != 0 && (initNode.left as AstNode).kind == NK_INT) {
              let inner: AstNode = initNode.left as AstNode;
              let inner64: i64 = inner.intVal64 if (inner.intVal64 as i32) == inner.intVal else (inner.intVal as i64);
              initVal64 = (0i64) - inner64;
            }
            aPatch32(b, slotOff, initVal64 as i32);
            aPatch32(b, slotOff + 4, (initVal64 >> (32i64)) as i32);
          }
        }
        gCur = gd.next;
      }
    }
    let gf: usize = st.globalFixups;
    while (gf != 0) {
      let fx: AFixup = gf as AFixup;
      aPatchAdr21(b, fx.patchOffset, globalsBase + fx.targetIdx * 8);
      gf = fx.next;
    }
  }
}
