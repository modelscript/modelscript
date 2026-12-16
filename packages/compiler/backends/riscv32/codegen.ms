// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure ModelScript RISC-V 32-bit (RV32IM) code generator for microcontrollers (RP2350, ESP32-C3/C6, QEMU virt).
import {
  alloc,
  sliceEq,
} from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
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
import { checkerSetPtrSize, isPtrType, ptrElemType, TY_F32, TY_F64, TY_I16, TY_I32, TY_I64, TY_I8, TY_U16, TY_U32, TY_U64, TY_U8 } from "../../stage0/checker";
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
import { emitSsaFnRiscv32 } from "./ssa-emit";

const R_ZERO: i32 = 0;
const R_RA: i32 = 1;
const R_SP: i32 = 2;
const R_T0: i32 = 5;
const R_T1: i32 = 6;
const R_T2: i32 = 7;
const R_FP: i32 = 8;
const R_A0: i32 = 10;
const R_A1: i32 = 11;
const R_A2: i32 = 12;
const R_A3: i32 = 13;
const R_A4: i32 = 14;
const R_A5: i32 = 15;
const R_A7: i32 = 17;
const R_T3: i32 = 28;

export struct RFixup {
  patchOffset: i32;
  targetIdx: i32;
  ptr: usize;
  len: i32;
  isBranch: i32;
  next: usize;
}

export struct RState {
  buf: usize;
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
  trapFnIdx: i32;
  irqFnIndices: usize;
}

export function newRBuf(cap: i32): usize { return bufNew(cap); }
export function rLen(b: usize): i32 { return changetype<Buf>(b).len; }
export function rByte(b: usize, v: i32): void { bufByte(b, v); }

export function rU16(b: usize, v: i32): void {
  rByte(b, v & 255);
  rByte(b, (v >> 8) & 255);
}

export function rU32(b: usize, v: i32): void {
  rByte(b, v & 255);
  rByte(b, (v >> 8) & 255);
  rByte(b, (v >> 16) & 255);
  rByte(b, (v >> 24) & 255);
}

export function rPatch32(b: usize, off: i32, val: i32): void {
  let d: usize = changetype<Buf>(b).data as usize;
  store<u8>(d + off, val & 255);
  store<u8>(d + off + 1, (val >> 8) & 255);
  store<u8>(d + off + 2, (val >> 16) & 255);
  store<u8>(d + off + 3, (val >> 24) & 255);
}

function rRead32(b: usize, off: i32): i32 {
  let d: usize = changetype<Buf>(b).data as usize;
  return (
    (load<u8>(d + off) as i32) |
    ((load<u8>(d + off + 1) as i32) << 8) |
    ((load<u8>(d + off + 2) as i32) << 16) |
    ((load<u8>(d + off + 3) as i32) << 24)
  );
}

function rvR(funct7: i32, rs2: i32, rs1: i32, funct3: i32, rd: i32): i32 {
  return (funct7 << 25) | (rs2 << 20) | (rs1 << 15) | (funct3 << 12) | (rd << 7) | 0x33;
}

function rvI(imm: i32, rs1: i32, funct3: i32, rd: i32, opcode: i32): i32 {
  return ((imm & 0xFFF) << 20) | (rs1 << 15) | (funct3 << 12) | (rd << 7) | opcode;
}

function rvS(imm: i32, rs2: i32, rs1: i32, funct3: i32): i32 {
  return (((imm >> 5) & 0x7F) << 25) | (rs2 << 20) | (rs1 << 15) | (funct3 << 12) | ((imm & 0x1F) << 7) | 0x23;
}

function rvU(imm20: i32, rd: i32, opcode: i32): i32 {
  return (imm20 << 12) | (rd << 7) | opcode;
}

function rvJWord(rd: i32, delta: i32): i32 {
  let b20: i32 = (delta >> 20) & 1;
  let b10_1: i32 = (delta >> 1) & 0x3FF;
  let b11: i32 = (delta >> 11) & 1;
  let b19_12: i32 = (delta >> 12) & 0xFF;
  return (b20 << 31) | (b10_1 << 21) | (b11 << 20) | (b19_12 << 12) | (rd << 7) | 0x6F;
}

function rvBWord(funct3: i32, rs1: i32, rs2: i32, delta: i32): i32 {
  let b12: i32 = (delta >> 12) & 1;
  let b10_5: i32 = (delta >> 5) & 0x3F;
  let b4_1: i32 = (delta >> 1) & 0xF;
  let b11: i32 = (delta >> 11) & 1;
  return (b12 << 31) | (b10_5 << 25) | (rs2 << 20) | (rs1 << 15) | (funct3 << 12) | (b4_1 << 8) | (b11 << 7) | 0x63;
}

export function rPatchJ(b: usize, off: i32, targetOff: i32): void {
  let w: i32 = rRead32(b, off);
  let rd: i32 = (w >> 7) & 0x1F;
  rPatch32(b, off, rvJWord(rd, targetOff - off));
}

export function rPatchB(b: usize, off: i32, targetOff: i32): void {
  let w: i32 = rRead32(b, off);
  let funct3: i32 = (w >> 12) & 7;
  let rs1: i32 = (w >> 15) & 0x1F;
  let rs2: i32 = (w >> 20) & 0x1F;
  rPatch32(b, off, rvBWord(funct3, rs1, rs2, targetOff - off));
}

export function rPatchAuipcAddi(b: usize, off: i32, targetOff: i32): void {
  let delta: i32 = targetOff - off;
  let hi20: i32 = (delta + 0x800) >> 12;
  let lo12: i32 = delta - (hi20 << 12);
  let auipcW: i32 = rRead32(b, off);
  let addiW: i32 = rRead32(b, off + 4);
  let rd: i32 = (auipcW >> 7) & 0x1F;
  rPatch32(b, off, rvU(hi20, rd, 0x17));
  rPatch32(b, off + 4, (addiW & 0x000FFFFF) | ((lo12 & 0xFFF) << 20));
}

export function addRFixup(head: usize, patchOffset: i32, targetIdx: i32): usize {
  let f: RFixup = changetype<RFixup>(alloc(sizeof(RFixup)));
  f.patchOffset = patchOffset;
  f.targetIdx = targetIdx;
  f.ptr = 0;
  f.len = 0;
  f.isBranch = 0;
  f.next = head;
  return f as usize;
}

function addRStrFixup(head: usize, patchOffset: i32, strPtr: usize, strLen: i32): usize {
  let f: RFixup = changetype<RFixup>(alloc(sizeof(RFixup)));
  f.patchOffset = patchOffset;
  f.targetIdx = 0;
  f.ptr = strPtr;
  f.len = strLen;
  f.isBranch = 0;
  f.next = head;
  return f as usize;
}

function addRLabelFixup(head: usize, patchOffset: i32, labelId: i32, isBranch: i32): usize {
  let f: RFixup = changetype<RFixup>(alloc(sizeof(RFixup)));
  f.patchOffset = patchOffset;
  f.targetIdx = labelId;
  f.ptr = 0;
  f.len = 0;
  f.isBranch = isBranch;
  f.next = head;
  return f as usize;
}

function emitRMovImm32(b: usize, rd: i32, val: i32): void {
  if (val >= -2048 && val <= 2047) {
    rU32(b, rvI(val, R_ZERO, 0, rd, 0x13));
    return;
  }
  let hi20: i32 = (val + 0x800) >> 12;
  let lo12: i32 = val - (hi20 << 12);
  rU32(b, rvU(hi20, rd, 0x37));
  if (lo12 != 0) rU32(b, rvI(lo12, rd, 0, rd, 0x13));
}

function emitRLoadLocal(b: usize, rd: i32, off: i32): void {
  if (off >= -2048 && off <= 2047) {
    rU32(b, rvI(off, R_FP, 2, rd, 0x03));
  } else {
    emitRMovImm32(b, R_T0, off);
    rU32(b, rvR(0, R_T0, R_FP, 0, R_T0));
    rU32(b, rvI(0, R_T0, 2, rd, 0x03));
  }
}

function emitRStoreLocal(b: usize, rs: i32, off: i32): void {
  if (off >= -2048 && off <= 2047) {
    rU32(b, rvS(off, rs, R_FP, 2));
  } else {
    emitRMovImm32(b, R_T0, off);
    rU32(b, rvR(0, R_T0, R_FP, 0, R_T0));
    rU32(b, rvS(0, rs, R_T0, 2));
  }
}

function emitRLoadSlot(st: RState, rd: i32, idx: i32): void {
  if (idx < 0) {
    let gIdx: i32 = -(idx + 1);
    let b: usize = st.buf;
    let pOff: i32 = rLen(b);
    rU32(b, rvU(0, R_T1, 0x17)); // auipc t1, 0
    rU32(b, rvI(0, R_T1, 0, R_T1, 0x13)); // addi t1, t1, 0
    st.globalFixups = addRFixup(st.globalFixups, pOff, gIdx);
    rU32(b, rvI(0, R_T1, 2, rd, 0x03)); // lw rd, 0(t1)
    return;
  }
  emitRLoadLocal(st.buf, rd, -(idx + 3) * 4);
}

function emitRStoreSlot(st: RState, rs: i32, idx: i32): void {
  if (idx < 0) {
    let gIdx: i32 = -(idx + 1);
    let b: usize = st.buf;
    let pOff: i32 = rLen(b);
    rU32(b, rvU(0, R_T1, 0x17)); // auipc t1, 0
    rU32(b, rvI(0, R_T1, 0, R_T1, 0x13)); // addi t1, t1, 0
    st.globalFixups = addRFixup(st.globalFixups, pOff, gIdx);
    rU32(b, rvS(0, rs, R_T1, 2)); // sw rs, 0(t1)
    return;
  }
  emitRStoreLocal(st.buf, rs, -(idx + 3) * 4);
}

function emitRPushA0(b: usize): void {
  rU32(b, rvI(-4, R_SP, 0, R_SP, 0x13));
  rU32(b, rvS(0, R_A0, R_SP, 2));
}

function emitRPop(b: usize, rd: i32): void {
  rU32(b, rvI(0, R_SP, 2, rd, 0x03));
  rU32(b, rvI(4, R_SP, 0, R_SP, 0x13));
}

function emitRBumpAlloc(st: RState, sizeBytes: i32): void {
  let b: usize = st.buf;
  let aligned: i32 = (sizeBytes + 3) & ~3;
  if (aligned < 4) aligned = 4;
  let patchOff: i32 = rLen(b);
  rU32(b, rvU(0, R_T0, 0x17));
  rU32(b, rvI(0, R_T0, 0, R_T0, 0x13));
  st.bumpFixups = addRFixup(st.bumpFixups, patchOff, 0);
  rU32(b, rvI(0, R_T0, 2, R_A0, 0x03));
  emitRMovImm32(b, R_T1, aligned);
  rU32(b, rvR(0, R_T1, R_A0, 0, R_T1));
  rU32(b, rvS(0, R_T1, R_T0, 2));
}

function atomicElemTypeR(node: AstNode, ptrArg: usize, valArg: usize): i32 {
  if (node.extra != 0) return changetype<AstNode>(node.extra).resolvedType;
  if (node.resolvedIdx != -21 && node.resolvedType != 0) return node.resolvedType;
  if (ptrArg != 0) {
    let pTy: i32 = changetype<AstNode>(ptrArg).resolvedType;
    if (isPtrType(pTy)) return ptrElemType(pTy);
  }
  if (valArg != 0) return changetype<AstNode>(valArg).resolvedType;
  return TY_I32;
}

function emitRExpr(st: RState, exprPtr: usize): void {
  if (exprPtr == 0) return;
  let node: AstNode = changetype<AstNode>(exprPtr);
  let b: usize = st.buf;
  let k: i32 = node.kind;

  if (k == NK_INT || k == NK_BOOL) {
    emitRMovImm32(b, R_A0, node.intVal as i32);
    return;
  }
  if (k == NK_FLOAT) {
    let scratch: usize = alloc(4);
    store<f32>(scratch, node.floatVal as f32);
    emitRMovImm32(b, R_A0, load<i32>(scratch));
    return;
  }
  if (k == NK_STR) {
    let fixOff: i32 = rLen(b);
    rU32(b, rvU(0, R_A0, 0x17));
    rU32(b, rvI(0, R_A0, 0, R_A0, 0x13));
    st.strFixups = addRStrFixup(st.strFixups, fixOff, node.namePtr, node.nameLen);
    return;
  }
  if (k == NK_IDENT) {
    emitRLoadSlot(st, R_A0, node.resolvedIdx);
    return;
  }
  if (k == NK_CAST) {
    emitRExpr(st, node.left);
    let srcIsF: bool = node.intVal == TY_F64 || node.intVal == TY_F32;
    let dstIsF: bool = node.resolvedType == TY_F64 || node.resolvedType == TY_F32;
    if (!srcIsF && dstIsF) {
      rU32(b, 0xD0050053); // fcvt.s.w f0, a0
      rU32(b, 0xE0000553); // fmv.x.w a0, f0
    } else if (srcIsF && !dstIsF) {
      rU32(b, 0xF0050053); // fmv.w.x f0, a0
      rU32(b, 0xC0001553); // fcvt.w.s a0, f0, rtz
    }
    return;
  }
  if (k == NK_UNARY) {
    if (node.op == TK_AMP) {
      let inner: AstNode = changetype<AstNode>(node.left);
      if (inner.kind == NK_IDENT) {
        if (inner.resolvedIdx < 0) {
          let pOff: i32 = rLen(b);
          rU32(b, rvU(0, R_A0, 0x17));
          rU32(b, rvI(0, R_A0, 0, R_A0, 0x13));
          st.globalFixups = addRFixup(st.globalFixups, pOff, -(inner.resolvedIdx + 1));
          return;
        }
        emitRMovImm32(b, R_A0, -(inner.resolvedIdx + 3) * 4);
        rU32(b, rvR(0, R_A0, R_FP, 0, R_A0));
        return;
      }
      if (inner.kind == NK_INDEX) {
        let elemSize: i32 = inner.resolvedIdx > 0 ? inner.resolvedIdx : 4;
        emitRExpr(st, inner.left);
        emitRPushA0(b);
        emitRExpr(st, inner.right);
        if (elemSize > 1) { emitRMovImm32(b, R_A1, elemSize); rU32(b, rvR(1, R_A1, R_A0, 0, R_A0)); }
        emitRPop(b, R_A1);
        rU32(b, rvR(0, R_A1, R_A0, 0, R_A0));
        return;
      }
      if (inner.kind == NK_MEMBER || inner.kind == NK_PROP) {
        emitRExpr(st, inner.left);
        if (inner.resolvedIdx != 0) { emitRMovImm32(b, R_A1, inner.resolvedIdx); rU32(b, rvR(0, R_A1, R_A0, 0, R_A0)); }
        return;
      }
    }
    emitRExpr(st, node.left);
    if (node.op == TK_MINUS) rU32(b, rvR(0x20, R_A0, R_ZERO, 0, R_A0));
    else if (node.op == TK_BANG) rU32(b, rvI(1, R_A0, 3, R_A0, 0x13));
    else if (node.op == TK_TILDE) rU32(b, rvI(-1, R_A0, 4, R_A0, 0x13));
    else if (node.op == TK_STAR) {
      if (node.resolvedType == TY_U8) rU32(b, rvI(0, R_A0, 4, R_A0, 0x03));
      else rU32(b, rvI(0, R_A0, 2, R_A0, 0x03));
    }
    return;
  }
  if (k == NK_BINARY) {
    if (node.op == TK_ANDAND) {
      emitRExpr(st, node.left);
      let jFalse: i32 = rLen(b); rU32(b, rvBWord(0, R_A0, R_ZERO, 0));
      emitRExpr(st, node.right);
      rU32(b, rvR(0, R_A0, R_ZERO, 3, R_A0));
      let jEnd: i32 = rLen(b); rU32(b, rvJWord(R_ZERO, 0));
      rPatchB(b, jFalse, rLen(b));
      emitRMovImm32(b, R_A0, 0);
      rPatchJ(b, jEnd, rLen(b));
      return;
    }
    if (node.op == TK_OROR) {
      emitRExpr(st, node.left);
      let jTrue: i32 = rLen(b); rU32(b, rvBWord(1, R_A0, R_ZERO, 0));
      emitRExpr(st, node.right);
      rU32(b, rvR(0, R_A0, R_ZERO, 3, R_A0));
      let jEnd: i32 = rLen(b); rU32(b, rvJWord(R_ZERO, 0));
      rPatchB(b, jTrue, rLen(b));
      emitRMovImm32(b, R_A0, 1);
      rPatchJ(b, jEnd, rLen(b));
      return;
    }
    emitRExpr(st, node.left);
    emitRPushA0(b);
    emitRExpr(st, node.right);
    rU32(b, rvI(0, R_A0, 0, R_A1, 0x13));
    emitRPop(b, R_A0);
    let op: i32 = node.op;
    let isF: bool = node.resolvedType == TY_F32 || node.resolvedType == TY_F64 || node.intVal == TY_F32 || node.intVal == TY_F64;
    if (isF && (op == TK_PLUS || op == TK_MINUS || op == TK_STAR || op == TK_SLASH)) {
      rU32(b, 0xF0050053); // fmv.w.x f0, a0
      rU32(b, 0xF00580D3); // fmv.w.x f1, a1
      if (op == TK_PLUS) rU32(b, 0x00100053);       // fadd.s f0, f0, f1
      else if (op == TK_MINUS) rU32(b, 0x08100053); // fsub.s f0, f0, f1
      else if (op == TK_STAR) rU32(b, 0x10100053);  // fmul.s f0, f0, f1
      else if (op == TK_SLASH) rU32(b, 0x18100053); // fdiv.s f0, f0, f1
      rU32(b, 0xE0000553); // fmv.x.w a0, f0
      return;
    }
    if (op == TK_PLUS) rU32(b, rvR(0, R_A1, R_A0, 0, R_A0));
    else if (op == TK_MINUS) rU32(b, rvR(0x20, R_A1, R_A0, 0, R_A0));
    else if (op == TK_STAR) rU32(b, rvR(1, R_A1, R_A0, 0, R_A0));
    else if (op == TK_SLASH) rU32(b, rvR(1, R_A1, R_A0, 4, R_A0));
    else if (op == TK_PERCENT) rU32(b, rvR(1, R_A1, R_A0, 6, R_A0));
    else if (op == TK_AMP) rU32(b, rvR(0, R_A1, R_A0, 7, R_A0));
    else if (op == TK_PIPE) rU32(b, rvR(0, R_A1, R_A0, 6, R_A0));
    else if (op == TK_CARET) rU32(b, rvR(0, R_A1, R_A0, 4, R_A0));
    else if (op == TK_SHL) rU32(b, rvR(0, R_A1, R_A0, 1, R_A0));
    else if (op == TK_SHR) rU32(b, rvR(0x20, R_A1, R_A0, 5, R_A0));
    else if (op == TK_EQEQ) { rU32(b, rvR(0x20, R_A1, R_A0, 0, R_A0)); rU32(b, rvI(1, R_A0, 3, R_A0, 0x13)); }
    else if (op == TK_NEQ) { rU32(b, rvR(0x20, R_A1, R_A0, 0, R_A0)); rU32(b, rvR(0, R_A0, R_ZERO, 3, R_A0)); }
    else if (op == TK_LT) rU32(b, rvR(0, R_A1, R_A0, 2, R_A0));
    else if (op == TK_GTE) { rU32(b, rvR(0, R_A1, R_A0, 2, R_A0)); rU32(b, rvI(1, R_A0, 4, R_A0, 0x13)); }
    else if (op == TK_GT) rU32(b, rvR(0, R_A0, R_A1, 2, R_A0));
    else if (op == TK_LTE) { rU32(b, rvR(0, R_A0, R_A1, 2, R_A0)); rU32(b, rvI(1, R_A0, 4, R_A0, 0x13)); }
    return;
  }
  if (k == NK_TERNARY) {
    emitRExpr(st, node.left);
    let jFalse: i32 = rLen(b); rU32(b, rvBWord(0, R_A0, R_ZERO, 0));
    emitRExpr(st, node.right);
    let jEnd: i32 = rLen(b); rU32(b, rvJWord(R_ZERO, 0));
    rPatchB(b, jFalse, rLen(b));
    emitRExpr(st, node.extra);
    rPatchJ(b, jEnd, rLen(b));
    return;
  }
  if (k == NK_RECORD_LIT) {
    let sz: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 16;
    emitRBumpAlloc(st, sz);
    emitRPushA0(b);
    let propPtr: usize = node.firstChild;
    while (propPtr != 0) {
      let prop: AstNode = changetype<AstNode>(propPtr);
      if (prop.kind == NK_PROP) {
        emitRExpr(st, prop.left);
        rU32(b, rvI(0, R_SP, 2, R_A1, 0x03));
        if (prop.resolvedIdx != 0) { emitRMovImm32(b, R_T0, prop.resolvedIdx); rU32(b, rvR(0, R_T0, R_A1, 0, R_A1)); }
        if (prop.resolvedType == TY_U8) rU32(b, rvS(0, R_A0, R_A1, 0));
        else rU32(b, rvS(0, R_A0, R_A1, 2));
      }
      propPtr = prop.next;
    }
    emitRPop(b, R_A0);
    return;
  }
  if (k == NK_ARRAY_LIT) {
    let count: i32 = 0;
    let cur: usize = node.firstChild;
    while (cur != 0) { count++; cur = changetype<AstNode>(cur).next; }
    let elemSize: i32 = 4;
    let totalBytes: i32 = count * elemSize;
    if (totalBytes < 4) totalBytes = 4;
    emitRBumpAlloc(st, totalBytes);
    emitRPushA0(b);
    let idx: i32 = 0;
    cur = node.firstChild;
    while (cur != 0) {
      let elem: AstNode = changetype<AstNode>(cur);
      emitRExpr(st, cur);
      rU32(b, rvI(0, R_SP, 2, R_A1, 0x03));
      if (idx > 0) { emitRMovImm32(b, R_T0, idx * elemSize); rU32(b, rvR(0, R_T0, R_A1, 0, R_A1)); }
      rU32(b, rvS(0, R_A0, R_A1, 2));
      idx++;
      cur = elem.next;
    }
    emitRPop(b, R_A0);
    return;
  }
  if (k == NK_MEMBER || k == NK_PROP) {
    emitRExpr(st, node.left);
    if (node.resolvedIdx != 0) { emitRMovImm32(b, R_A1, node.resolvedIdx); rU32(b, rvR(0, R_A1, R_A0, 0, R_A0)); }
    if (node.resolvedType == TY_U8) rU32(b, rvI(0, R_A0, 4, R_A0, 0x03));
    else rU32(b, rvI(0, R_A0, 2, R_A0, 0x03));
    return;
  }
  if (k == NK_INDEX) {
    let elemSize: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 4;
    emitRExpr(st, node.left);
    emitRPushA0(b);
    emitRExpr(st, node.right);
    if (elemSize > 1) { emitRMovImm32(b, R_A1, elemSize); rU32(b, rvR(1, R_A1, R_A0, 0, R_A0)); }
    emitRPop(b, R_A1);
    rU32(b, rvR(0, R_A1, R_A0, 0, R_A0));
    if (node.resolvedType == TY_U8) rU32(b, rvI(0, R_A0, 4, R_A0, 0x03));
    else rU32(b, rvI(0, R_A0, 2, R_A0, 0x03));
    return;
  }
  if (k == NK_ASSIGN) {
    let lhs: AstNode = changetype<AstNode>(node.left);
    if (lhs.kind == NK_IDENT) {
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        emitRExpr(st, node.right);
        emitRLoadSlot(st, R_A1, lhs.resolvedIdx);
        if (node.op == TK_PLUSEQ) rU32(b, rvR(0, R_A0, R_A1, 0, R_A0));
        else rU32(b, rvR(0x20, R_A0, R_A1, 0, R_A0));
      } else {
        emitRExpr(st, node.right);
      }
      emitRStoreSlot(st, R_A0, lhs.resolvedIdx);
    } else if (lhs.kind == NK_MEMBER || lhs.kind == NK_PROP) {
      emitRExpr(st, lhs.left);
      if (lhs.resolvedIdx != 0) { emitRMovImm32(b, R_A1, lhs.resolvedIdx); rU32(b, rvR(0, R_A1, R_A0, 0, R_A0)); }
      emitRPushA0(b);
      emitRExpr(st, node.right);
      emitRPop(b, R_A1);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        if (lhs.resolvedType == TY_U8) rU32(b, rvI(0, R_A1, 4, R_T0, 0x03));
        else rU32(b, rvI(0, R_A1, 2, R_T0, 0x03));
        if (node.op == TK_PLUSEQ) rU32(b, rvR(0, R_A0, R_T0, 0, R_A0));
        else rU32(b, rvR(0x20, R_A0, R_T0, 0, R_A0));
      }
      if (lhs.resolvedType == TY_U8) rU32(b, rvS(0, R_A0, R_A1, 0));
      else rU32(b, rvS(0, R_A0, R_A1, 2));
    } else if (lhs.kind == NK_INDEX) {
      let elemSize: i32 = lhs.resolvedIdx > 0 ? lhs.resolvedIdx : 4;
      emitRExpr(st, lhs.left);
      emitRPushA0(b);
      emitRExpr(st, lhs.right);
      if (elemSize > 1) { emitRMovImm32(b, R_A1, elemSize); rU32(b, rvR(1, R_A1, R_A0, 0, R_A0)); }
      emitRPop(b, R_A1);
      rU32(b, rvR(0, R_A1, R_A0, 0, R_A0));
      emitRPushA0(b);
      emitRExpr(st, node.right);
      emitRPop(b, R_A1);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        if (lhs.resolvedType == TY_U8) rU32(b, rvI(0, R_A1, 4, R_T0, 0x03));
        else rU32(b, rvI(0, R_A1, 2, R_T0, 0x03));
        if (node.op == TK_PLUSEQ) rU32(b, rvR(0, R_A0, R_T0, 0, R_A0));
        else rU32(b, rvR(0x20, R_A0, R_T0, 0, R_A0));
      }
      if (lhs.resolvedType == TY_U8) rU32(b, rvS(0, R_A0, R_A1, 0));
      else rU32(b, rvS(0, R_A0, R_A1, 2));
    } else if (lhs.kind == NK_UNARY && lhs.op == TK_STAR) {
      emitRExpr(st, lhs.left);
      emitRPushA0(b);
      emitRExpr(st, node.right);
      emitRPop(b, R_A1);
      if (lhs.resolvedType == TY_U8) rU32(b, rvS(0, R_A0, R_A1, 0));
      else rU32(b, rvS(0, R_A0, R_A1, 2));
    }
    return;
  }
  if (k == NK_CALL) {
    if (node.resolvedIdx == -2) {
      // load<T>(ptr)
      emitRExpr(st, node.firstChild);
      if (node.resolvedType == TY_U8) rU32(b, rvI(0, R_A0, 4, R_A0, 0x03));
      else if (node.resolvedType == TY_I8) rU32(b, rvI(0, R_A0, 0, R_A0, 0x03));
      else if (node.resolvedType == TY_U16) rU32(b, rvI(0, R_A0, 5, R_A0, 0x03));
      else if (node.resolvedType == TY_I16) rU32(b, rvI(0, R_A0, 1, R_A0, 0x03));
      else rU32(b, rvI(0, R_A0, 2, R_A0, 0x03));
      return;
    }
    if (node.resolvedIdx == -3) {
      // store<T>(ptr, val)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      emitRExpr(st, arg0);
      emitRPushA0(b);
      emitRExpr(st, arg1);
      emitRPop(b, R_A1);
      let storeTy: i32 = TY_I32;
      if (node.extra != 0) storeTy = changetype<AstNode>(node.extra).resolvedType;
      else if (arg0 != 0 && isPtrType(changetype<AstNode>(arg0).resolvedType)) storeTy = ptrElemType(changetype<AstNode>(arg0).resolvedType);
      else if (arg1 != 0) storeTy = changetype<AstNode>(arg1).resolvedType;
      if (storeTy == TY_U8 || storeTy == TY_I8) rU32(b, rvS(0, R_A0, R_A1, 0));
      else if (storeTy == TY_U16 || storeTy == TY_I16) rU32(b, rvS(0, R_A0, R_A1, 1));
      else if (storeTy == TY_I64) {
        rU32(b, rvS(0, R_A0, R_A1, 2));
        rU32(b, rvI(0x41F, R_A0, 5, R_T0, 0x13)); // srai t0, a0, 31
        rU32(b, rvS(4, R_T0, R_A1, 2));
      } else if (storeTy == TY_U64) {
        rU32(b, rvS(0, R_A0, R_A1, 2));
        rU32(b, rvS(4, R_ZERO, R_A1, 2));
      } else rU32(b, rvS(0, R_A0, R_A1, 2));
      return;
    }
    if (node.resolvedIdx == -4) {
      // changetype<T>(x)
      emitRExpr(st, node.firstChild);
      return;
    }
    if (node.resolvedIdx == -5) {
      // memory.grow(pages): align bump up to 64KB, advance by (pages << 16), return prevPages
      emitRExpr(st, node.firstChild);
      rU32(b, rvI(16, R_A0, 1, R_T2, 0x13)); // slli t2, a0, 16
      let pBump: i32 = rLen(b);
      rU32(b, rvU(0, R_T1, 0x17)); // auipc t1, 0
      rU32(b, rvI(0, R_T1, 0, R_T1, 0x13)); // addi t1, t1, 0
      st.bumpFixups = addRFixup(st.bumpFixups, pBump, 0);
      rU32(b, rvI(0, R_T1, 2, R_T0, 0x03)); // lw t0, 0(t1)
      emitRMovImm32(b, R_T3, 65535);
      rU32(b, rvR(0, R_T0, R_T3, 0, R_T0)); // add t0, t0, t3
      emitRMovImm32(b, R_T3, -65536);
      rU32(b, rvR(0, R_T0, R_T3, 7, R_T0)); // and t0, t0, t3
      rU32(b, rvR(0, R_T0, R_T2, 0, R_T3)); // add t3, t0, t2
      rU32(b, rvS(0, R_T3, R_T1, 2)); // sw t3, 0(t1)
      rU32(b, rvI(16, R_T0, 5, R_A0, 0x13)); // srli a0, t0, 16
      return;
    }
    if (node.resolvedIdx == -20) {
      // atomicLoad<T>(ptr, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let needFence: bool = true;
      emitRExpr(st, arg0);
      if (arg1 != 0) {
        let ordNode: AstNode = changetype<AstNode>(arg1);
        if (ordNode.kind == NK_INT) {
          needFence = ordNode.intVal != 0;
        } else {
          emitRPushA0(b);
          emitRExpr(st, arg1);
          emitRPop(b, R_A0);
        }
      }
      if (needFence) rU32(b, 0x0ff0000f); // fence rw,rw
      rU32(b, rvI(0, R_A0, 2, R_A0, 0x03)); // lw a0, 0(a0)
      if (needFence) rU32(b, 0x0ff0000f); // fence rw,rw
      return;
    }
    if (node.resolvedIdx == -21) {
      // atomicStore<T>(ptr, val, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let needFence: bool = true;
      emitRExpr(st, arg0);
      emitRPushA0(b); // ptr
      emitRExpr(st, arg1); // val -> a0
      if (arg2 != 0) {
        let ordNode: AstNode = changetype<AstNode>(arg2);
        if (ordNode.kind == NK_INT) {
          needFence = ordNode.intVal != 0;
        } else {
          emitRPushA0(b);
          emitRExpr(st, arg2);
          emitRPop(b, R_A0);
        }
      }
      emitRPop(b, R_A1); // a1 = ptr
      if (needFence) rU32(b, 0x0ff0000f); // fence rw,rw
      rU32(b, rvS(0, R_A0, R_A1, 2)); // sw a0, 0(a1)
      if (needFence) rU32(b, 0x0ff0000f); // fence rw,rw
      return;
    }
    if (node.resolvedIdx == -22) {
      // atomicCas<T>(ptr, expected, desired, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let arg3: usize = arg2 != 0 ? changetype<AstNode>(arg2).next : 0;
      emitRExpr(st, arg0);
      emitRPushA0(b); // ptr
      emitRExpr(st, arg1);
      emitRPushA0(b); // expected
      emitRExpr(st, arg2); // desired -> a0
      if (arg3 != 0 && changetype<AstNode>(arg3).kind != NK_INT) {
        emitRPushA0(b);
        emitRExpr(st, arg3);
        emitRPop(b, R_A0);
      }
      rU32(b, rvI(0, R_A0, 0, R_A2, 0x13)); // mv a2, a0 (desired)
      emitRPop(b, R_A1); // a1 = expected
      emitRPop(b, R_T1); // t1 = ptr
      let loopOff: i32 = rLen(b);
      rU32(b, (0x0B << 25) | (R_T1 << 15) | (2 << 12) | (R_A0 << 7) | 0x2F); // lr.w.aqrl a0, (t1)
      let jFail: i32 = rLen(b);
      rU32(b, rvBWord(1, R_A0, R_A1, 0)); // bne a0, a1, fail
      rU32(b, (0x0F << 25) | (R_A2 << 20) | (R_T1 << 15) | (2 << 12) | (R_T0 << 7) | 0x2F); // sc.w.aqrl t0, a2, (t1)
      let jRetry: i32 = rLen(b);
      rU32(b, rvBWord(1, R_T0, R_ZERO, 0)); // bne t0, zero, loopOff
      rPatchB(b, jRetry, loopOff);
      rPatchB(b, jFail, rLen(b));
      return;
    }
    if (node.resolvedIdx == -23) {
      // atomicAdd<T>(ptr, delta, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      emitRExpr(st, arg0);
      emitRPushA0(b); // ptr
      emitRExpr(st, arg1); // delta -> a0
      if (arg2 != 0 && changetype<AstNode>(arg2).kind != NK_INT) {
        emitRPushA0(b);
        emitRExpr(st, arg2);
        emitRPop(b, R_A0);
      }
      emitRPop(b, R_A1); // a1 = ptr
      rU32(b, (0x03 << 25) | (R_A0 << 20) | (R_A1 << 15) | (2 << 12) | (R_A0 << 7) | 0x2F); // amoadd.w.aqrl a0, a0, (a1)
      return;
    }
    if (node.resolvedIdx == -24) {
      // fence(order)
      if (node.firstChild != 0 && changetype<AstNode>(node.firstChild).kind != NK_INT) {
        emitRExpr(st, node.firstChild);
      }
      rU32(b, 0x0ff0000f); // fence rw,rw
      return;
    }
    if (node.resolvedIdx <= -45 && node.resolvedIdx >= -51 && node.firstChild != 0) {
      // atomicExchange (-45), And (-46), Or (-47), Xor (-48), Sub (-49), Min (-50), Max (-51)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let elemTy: i32 = atomicElemTypeR(node, arg0, arg1);
      emitRExpr(st, arg0);
      emitRPushA0(b); // ptr
      emitRExpr(st, arg1); // val -> a0
      if (arg2 != 0 && changetype<AstNode>(arg2).kind != NK_INT) {
        emitRPushA0(b);
        emitRExpr(st, arg2);
        emitRPop(b, R_A0);
      }
      emitRPop(b, R_A1); // a1 = ptr
      let funct5: i32 = 0x01; // amoswap.w.aqrl
      if (node.resolvedIdx == -46) funct5 = 0x0C; // amoand.w.aqrl
      else if (node.resolvedIdx == -47) funct5 = 0x08; // amoor.w.aqrl
      else if (node.resolvedIdx == -48) funct5 = 0x04; // amoxor.w.aqrl
      else if (node.resolvedIdx == -49) {
        rU32(b, rvR(0x20, R_A0, R_ZERO, 0, R_A0)); // neg a0, a0
        funct5 = 0x00; // amoadd.w.aqrl
      } else if (node.resolvedIdx == -50) {
        funct5 = elemTy == TY_U32 ? 0x18 : 0x10; // amominu.w.aqrl / amomin.w.aqrl
      } else if (node.resolvedIdx == -51) {
        funct5 = elemTy == TY_U32 ? 0x1C : 0x14; // amomaxu.w.aqrl / amomax.w.aqrl
      }
      rU32(b, (((funct5 << 2) | 3) << 25) | (R_A0 << 20) | (R_A1 << 15) | (2 << 12) | (R_A0 << 7) | 0x2F);
      return;
    }
    if (node.resolvedIdx == -25 || node.resolvedIdx == -52) {
      // atomicWait32 (-25) / atomicWait64 (-52)(ptr, expected, timeoutNs) -> Linux RV32 SYS_futex (98, FUTEX_WAIT_PRIVATE=128)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      emitRExpr(st, arg0);
      emitRPushA0(b); // ptr -> [sp+20] after timespec
      if (arg1 != 0) emitRExpr(st, arg1);
      else emitRMovImm32(b, R_A0, 0);
      emitRPushA0(b); // expected -> [sp+16] after timespec
      if (arg2 != 0) emitRExpr(st, arg2);
      else emitRMovImm32(b, R_A0, -1);
      rU32(b, rvI(-16, R_SP, 0, R_SP, 0x13)); // addi sp, sp, -16 (timespec)
      let jInf: i32 = rLen(b);
      rU32(b, rvBWord(4, R_A0, R_ZERO, 0)); // blt a0, zero, inf
      emitRMovImm32(b, R_T0, 1000000000);
      rU32(b, rvR(1, R_T0, R_A0, 4, R_T1)); // div t1, a0, t0 (tv_sec)
      rU32(b, rvR(1, R_T0, R_A0, 6, R_A3)); // rem a3, a0, t0 (tv_nsec)
      rU32(b, rvS(0, R_T1, R_SP, 2)); // sw t1, 0(sp)
      rU32(b, rvS(4, R_A3, R_SP, 2)); // sw a3, 4(sp)
      rU32(b, rvI(0, R_SP, 0, R_A3, 0x13)); // mv a3, sp
      let jFutex: i32 = rLen(b);
      rU32(b, rvJWord(R_ZERO, 0)); // j do_futex
      rPatchB(b, jInf, rLen(b));
      emitRMovImm32(b, R_A3, 0); // timeout = NULL
      rPatchJ(b, jFutex, rLen(b));
      rU32(b, rvI(20, R_SP, 2, R_A0, 0x03)); // lw a0, 20(sp) (ptr)
      emitRMovImm32(b, R_A1, 128); // FUTEX_WAIT_PRIVATE
      rU32(b, rvI(16, R_SP, 2, R_A2, 0x03)); // lw a2, 16(sp) (expected)
      emitRMovImm32(b, R_A4, 0);
      emitRMovImm32(b, R_A5, 0);
      emitRMovImm32(b, R_A7, 98); // SYS_futex
      rU32(b, 0x00000073); // ecall
      rU32(b, rvI(24, R_SP, 0, R_SP, 0x13)); // addi sp, sp, 24
      rU32(b, rvI(0, R_A0, 0, R_T0, 0x13)); // mv t0, a0
      emitRMovImm32(b, R_A0, 0);
      emitRMovImm32(b, R_T1, -11);
      let jNotEagain: i32 = rLen(b);
      rU32(b, rvBWord(1, R_T0, R_T1, 0)); // bne t0, t1, +
      emitRMovImm32(b, R_A0, 1);
      rPatchB(b, jNotEagain, rLen(b));
      emitRMovImm32(b, R_T1, -110);
      let jNotEtimed: i32 = rLen(b);
      rU32(b, rvBWord(1, R_T0, R_T1, 0)); // bne t0, t1, +
      emitRMovImm32(b, R_A0, 2);
      rPatchB(b, jNotEtimed, rLen(b));
      return;
    }
    if (node.resolvedIdx == -54) {
      // threadId() -> Linux RV32 SYS_gettid (178)
      emitRMovImm32(b, R_A7, 178);
      rU32(b, 0x00000073); // ecall
      return;
    }
    if (node.resolvedIdx == -55) {
      // callIndirect1(fnPtr, arg0) -> t0 = fnPtr, a0 = arg0, jalr ra, t0, 0
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      if (arg0 != 0) emitRExpr(st, arg0);
      else emitRMovImm32(b, R_A0, 0);
      emitRPushA0(b); // fnPtr
      if (arg1 != 0) emitRExpr(st, arg1);
      else emitRMovImm32(b, R_A0, 0);
      emitRPop(b, R_T0); // t0 = fnPtr
      rU32(b, rvI(0, R_T0, 0, R_RA, 0x67)); // jalr ra, t0, 0
      return;
    }
    if (node.resolvedIdx == -56) {
      // callIndirectRange(fnPtr, lo, hi, ctx) -> t0 = fnPtr, a0 = lo, a1 = hi, a2 = ctx, jalr ra, t0, 0
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let arg3: usize = arg2 != 0 ? changetype<AstNode>(arg2).next : 0;
      if (arg0 != 0) emitRExpr(st, arg0);
      else emitRMovImm32(b, R_A0, 0);
      emitRPushA0(b); // fnPtr
      if (arg1 != 0) emitRExpr(st, arg1);
      else emitRMovImm32(b, R_A0, 0);
      emitRPushA0(b); // lo
      if (arg2 != 0) emitRExpr(st, arg2);
      else emitRMovImm32(b, R_A0, 0);
      emitRPushA0(b); // hi
      if (arg3 != 0) emitRExpr(st, arg3);
      else emitRMovImm32(b, R_A0, 0);
      rU32(b, rvI(0, R_A0, 0, R_A2, 0x13)); // mv a2, a0 (ctx)
      emitRPop(b, R_A1); // hi
      emitRPop(b, R_A0); // lo
      emitRPop(b, R_T0); // fnPtr
      rU32(b, rvI(0, R_T0, 0, R_RA, 0x67)); // jalr ra, t0, 0
      return;
    }
    if (node.resolvedIdx == -76) {
      // fnAddr(fnIdent) -> auipc a0, 0; addi a0, a0, 0
      let fnOff: i32 = rLen(b);
      rU32(b, rvU(0, R_A0, 0x17)); // auipc a0, 0
      rU32(b, rvI(0, R_A0, 0, R_A0, 0x13)); // addi a0, a0, 0
      st.fnAddrFixups = addRFixup(st.fnAddrFixups, fnOff, node.intVal);
      return;
    }
    if (node.resolvedIdx == -26) {
      // atomicNotify(ptr, count) -> Linux RV32 SYS_futex (98, FUTEX_WAKE_PRIVATE=129)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      emitRExpr(st, arg0);
      emitRPushA0(b); // ptr
      if (arg1 != 0) emitRExpr(st, arg1);
      else emitRMovImm32(b, R_A0, 1);
      rU32(b, rvI(0, R_A0, 0, R_A2, 0x13)); // mv a2, a0 (count)
      let jPos: i32 = rLen(b);
      rU32(b, rvBWord(5, R_A2, R_ZERO, 0)); // bge a2, zero, ok
      emitRMovImm32(b, R_A2, 0x7fffffff);
      rPatchB(b, jPos, rLen(b));
      emitRPop(b, R_A0); // ptr
      emitRMovImm32(b, R_A1, 129); // FUTEX_WAKE_PRIVATE
      emitRMovImm32(b, R_A3, 0);
      emitRMovImm32(b, R_A4, 0);
      emitRMovImm32(b, R_A5, 0);
      emitRMovImm32(b, R_A7, 98); // SYS_futex
      rU32(b, 0x00000073); // ecall
      let jWakeOk: i32 = rLen(b);
      rU32(b, rvBWord(5, R_A0, R_ZERO, 0)); // bge a0, zero, done
      emitRMovImm32(b, R_A0, 0);
      rPatchB(b, jWakeOk, rLen(b));
      return;
    }
    if (node.resolvedIdx == -27) {
      // threadYield() -> Linux RV32 SYS_sched_yield (124)
      emitRMovImm32(b, R_A7, 124);
      rU32(b, 0x00000073); // ecall
      return;
    }
    if (node.resolvedIdx == -28) {
      // threadSpawn(workerFn, stackTop, argPtr) -> Linux RV32 SYS_clone (220)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let fnWasmIdx: i32 = arg0 != 0 ? changetype<AstNode>(arg0).resolvedIdx : 0;
      if (arg1 != 0) emitRExpr(st, arg1);
      else emitRMovImm32(b, R_A0, 0);
      rU32(b, rvI(-16, R_A0, 7, R_A0, 0x13)); // andi a0, a0, -16
      emitRPushA0(b); // stackTop
      if (arg2 != 0) emitRExpr(st, arg2);
      else emitRMovImm32(b, R_A0, 0);
      rU32(b, rvI(0, R_A0, 0, R_T0, 0x13)); // mv t0, a0 (argPtr)
      emitRPop(b, R_A1); // a1 = stackTop
      let fnPatchOff: i32 = rLen(b);
      rU32(b, rvU(0, R_T1, 0x17)); // auipc t1, 0
      rU32(b, rvI(0, R_T1, 0, R_T1, 0x13)); // addi t1, t1, 0 (workerFn)
      st.fnAddrFixups = addRFixup(st.fnAddrFixups, fnPatchOff, fnWasmIdx);
      rU32(b, rvI(-16, R_A1, 0, R_A1, 0x13)); // addi a1, a1, -16
      rU32(b, rvS(0, R_T0, R_A1, 2)); // sw t0, 0(a1) (argPtr)
      rU32(b, rvS(4, R_T1, R_A1, 2)); // sw t1, 4(a1) (workerFn)
      emitRMovImm32(b, R_A0, 0x10f00); // CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_SIGHAND|CLONE_THREAD
      emitRMovImm32(b, R_A2, 0);
      emitRMovImm32(b, R_A3, 0);
      emitRMovImm32(b, R_A4, 0);
      emitRMovImm32(b, R_A7, 220); // SYS_clone
      rU32(b, 0x00000073); // ecall
      let jParent: i32 = rLen(b);
      rU32(b, rvBWord(1, R_A0, R_ZERO, 0)); // bne a0, zero, parent_done
      rU32(b, rvI(0, R_SP, 2, R_A0, 0x03)); // lw a0, 0(sp) (argPtr)
      rU32(b, rvI(4, R_SP, 2, R_T0, 0x03)); // lw t0, 4(sp) (workerFn)
      rU32(b, rvI(16, R_SP, 0, R_SP, 0x13)); // addi sp, sp, 16
      rU32(b, rvI(0, R_T0, 0, R_RA, 0x67)); // jalr ra, t0, 0
      emitRMovImm32(b, R_A0, 0);
      emitRMovImm32(b, R_A7, 93); // SYS_exit
      rU32(b, 0x00000073); // ecall
      rPatchB(b, jParent, rLen(b));
      return;
    }
    if (node.resolvedIdx == -39) {
      // workgroupLoadF32(idx) -> 0.0 fallback on CPU
      if (node.firstChild != 0) emitRExpr(st, node.firstChild);
      emitRMovImm32(b, R_A0, 0);
      return;
    }
    if (node.resolvedIdx == -40) {
      // workgroupStoreF32(idx, val) -> no-op fallback on CPU
      let a: usize = node.firstChild;
      while (a != 0) {
        emitRExpr(st, a);
        a = changetype<AstNode>(a).next;
      }
      return;
    }
    if (node.resolvedIdx == -60) {
      // volatileLoad<T>(ptr)
      emitRExpr(st, node.firstChild);
      if (node.resolvedType == TY_U8) rU32(b, rvI(0, R_A0, 4, R_A0, 0x03));
      else if (node.resolvedType == TY_I8) rU32(b, rvI(0, R_A0, 0, R_A0, 0x03));
      else if (node.resolvedType == TY_U16) rU32(b, rvI(0, R_A0, 5, R_A0, 0x03));
      else if (node.resolvedType == TY_I16) rU32(b, rvI(0, R_A0, 1, R_A0, 0x03));
      else rU32(b, rvI(0, R_A0, 2, R_A0, 0x03));
      return;
    }
    if (node.resolvedIdx == -61) {
      // volatileStore<T>(ptr, val)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      emitRExpr(st, arg0);
      emitRPushA0(b);
      emitRExpr(st, arg1);
      emitRPop(b, R_A1);
      let storeTy: i32 = TY_I32;
      if (node.extra != 0) storeTy = changetype<AstNode>(node.extra).resolvedType;
      else if (arg0 != 0 && isPtrType(changetype<AstNode>(arg0).resolvedType)) storeTy = ptrElemType(changetype<AstNode>(arg0).resolvedType);
      else if (arg1 != 0) storeTy = changetype<AstNode>(arg1).resolvedType;
      if (storeTy == TY_U8 || storeTy == TY_I8) rU32(b, rvS(0, R_A0, R_A1, 0));
      else if (storeTy == TY_U16 || storeTy == TY_I16) rU32(b, rvS(0, R_A0, R_A1, 1));
      else rU32(b, rvS(0, R_A0, R_A1, 2));
      return;
    }
    if (node.resolvedIdx == -62) {
      // ioBarrier() -> fence iorw, iorw
      rU32(b, 0x0ff0000f);
      return;
    }
    if (node.resolvedIdx == -67) {
      // hlt() -> wfi
      rU32(b, 0x10500073);
      return;
    }
    let nArgs: i32 = 0;
    let a: usize = node.firstChild;
    while (a != 0) {
      emitRExpr(st, a);
      emitRPushA0(b);
      nArgs++;
      a = changetype<AstNode>(a).next;
    }
    let idx: i32 = nArgs - 1;
    while (idx >= 0) {
      if (idx < 8) emitRPop(b, R_A0 + idx);
      else emitRPop(b, R_T0);
      idx--;
    }
    let callPatch: i32 = rLen(b);
    rU32(b, rvJWord(R_RA, 0));
    st.callFixups = addRFixup(st.callFixups, callPatch, node.resolvedIdx);
    return;
  }
}

function emitRStmt(st: RState, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node: AstNode = changetype<AstNode>(stmtPtr);
  let b: usize = st.buf;
  let k: i32 = node.kind;

  if (k == NK_LET) {
    if (node.right != 0) {
      emitRExpr(st, node.right);
      emitRStoreLocal(b, R_A0, -(node.resolvedIdx + 3) * 4);
    }
    return;
  }
  if (k == NK_EXPR_STMT) { emitRExpr(st, node.left); return; }
  if (k == NK_RETURN) {
    if (node.left != 0) emitRExpr(st, node.left);
    let j: i32 = rLen(b); rU32(b, rvJWord(R_ZERO, 0));
    st.epilogueFixups = addRFixup(st.epilogueFixups, j, 0);
    return;
  }
  if (k == NK_BLOCK) {
    let s: usize = node.firstChild;
    while (s != 0) { emitRStmt(st, s); s = changetype<AstNode>(s).next; }
    return;
  }
  if (k == NK_IF) {
    emitRExpr(st, node.left);
    let jElse: i32 = rLen(b); rU32(b, rvBWord(0, R_A0, R_ZERO, 0));
    emitRStmt(st, node.right);
    if (node.extra != 0) {
      let jEnd: i32 = rLen(b); rU32(b, rvJWord(R_ZERO, 0));
      rPatchB(b, jElse, rLen(b));
      emitRStmt(st, node.extra);
      rPatchJ(b, jEnd, rLen(b));
    } else {
      rPatchB(b, jElse, rLen(b));
    }
    return;
  }
  if (k == NK_WHILE) {
    let oldBrk: usize = st.breakFixups;
    let oldCont: usize = st.continueFixups;
    st.breakFixups = 0; st.continueFixups = 0;
    let loopStart: i32 = rLen(b);
    emitRExpr(st, node.left);
    let jExit: i32 = rLen(b); rU32(b, rvBWord(0, R_A0, R_ZERO, 0));
    emitRStmt(st, node.right);
    let jBack: i32 = rLen(b); rU32(b, rvJWord(R_ZERO, 0));
    rPatchJ(b, jBack, loopStart);
    let loopEnd: i32 = rLen(b);
    rPatchB(b, jExit, loopEnd);
    let bf: usize = st.breakFixups;
    while (bf != 0) { let fx: RFixup = changetype<RFixup>(bf); rPatchJ(b, fx.patchOffset, loopEnd); bf = fx.next; }
    let cf: usize = st.continueFixups;
    while (cf != 0) { let fx: RFixup = changetype<RFixup>(cf); rPatchJ(b, fx.patchOffset, loopStart); cf = fx.next; }
    st.breakFixups = oldBrk; st.continueFixups = oldCont;
    return;
  }
  if (k == NK_FOR) {
    let oldBrk: usize = st.breakFixups;
    let oldCont: usize = st.continueFixups;
    st.breakFixups = 0; st.continueFixups = 0;
    if (node.extra != 0) emitRStmt(st, node.extra);
    let loopStart: i32 = rLen(b);
    let jExit: i32 = -1;
    if (node.left != 0) { emitRExpr(st, node.left); jExit = rLen(b); rU32(b, rvBWord(0, R_A0, R_ZERO, 0)); }
    if (node.firstChild != 0) emitRStmt(st, node.firstChild);
    let contTarget: i32 = rLen(b);
    if (node.right != 0) emitRExpr(st, node.right);
    let jBack: i32 = rLen(b); rU32(b, rvJWord(R_ZERO, 0));
    rPatchJ(b, jBack, loopStart);
    let loopEnd: i32 = rLen(b);
    if (jExit >= 0) rPatchB(b, jExit, loopEnd);
    let bf: usize = st.breakFixups;
    while (bf != 0) { let fx: RFixup = changetype<RFixup>(bf); rPatchJ(b, fx.patchOffset, loopEnd); bf = fx.next; }
    let cf: usize = st.continueFixups;
    while (cf != 0) { let fx: RFixup = changetype<RFixup>(cf); rPatchJ(b, fx.patchOffset, contTarget); cf = fx.next; }
    st.breakFixups = oldBrk; st.continueFixups = oldCont;
    return;
  }
  if (k == NK_BREAK) {
    let j: i32 = rLen(b); rU32(b, rvJWord(R_ZERO, 0));
    st.breakFixups = addRFixup(st.breakFixups, j, 0);
    return;
  }
  if (k == NK_CONTINUE) {
    let j: i32 = rLen(b); rU32(b, rvJWord(R_ZERO, 0));
    st.continueFixups = addRFixup(st.continueFixups, j, 0);
    return;
  }
  if (k == NK_LABEL) {
    store<i32>(st.labelOffsets + ((node.resolvedIdx * 4) as usize), rLen(b));
    return;
  }
  if (k == NK_JUMP) {
    if (node.left != 0) {
      emitRExpr(st, node.left);
      let jTrue: i32 = rLen(b); rU32(b, rvBWord(1, R_A0, R_ZERO, 0));
      st.labelFixups = addRLabelFixup(st.labelFixups, jTrue, node.resolvedIdx, 1);
      let jFalse: i32 = rLen(b); rU32(b, rvJWord(R_ZERO, 0));
      st.labelFixups = addRLabelFixup(st.labelFixups, jFalse, node.intVal, 0);
    } else {
      let j: i32 = rLen(b); rU32(b, rvJWord(R_ZERO, 0));
      st.labelFixups = addRLabelFixup(st.labelFixups, j, node.resolvedIdx, 0);
    }
    return;
  }
}

export function prepareRiscv32Program(inPath: usize, inLen: i32): usize {
  checkerSetPtrSize(4);
  return prepareProgram(inPath, inLen);
}

export function prepareRv32ProgramStrict(inPath: usize, inLen: i32, strictMem: bool): usize {
  checkerSetPtrSize(4);
  return prepareProgramStrict(inPath, inLen, strictMem);
}

export function prepareRv32ProgramMode(inPath: usize, inLen: i32, strictMem: bool, safeMem: bool): usize {
  checkerSetPtrSize(4);
  return prepareProgramMode(inPath, inLen, strictMem, safeMem);
}

function countMaxLabelIdR(nodePtr: usize): i32 {
  if (nodePtr == 0) return 0;
  let n: AstNode = changetype<AstNode>(nodePtr);
  let mx: i32 = n.kind == NK_LABEL ? n.resolvedIdx : 0;
  let a: i32 = countMaxLabelIdR(n.left); if (a > mx) mx = a;
  let b: i32 = countMaxLabelIdR(n.right); if (b > mx) mx = b;
  let c: i32 = countMaxLabelIdR(n.extra); if (c > mx) mx = c;
  let ch: usize = n.firstChild;
  while (ch != 0) {
    let cm: i32 = countMaxLabelIdR(ch); if (cm > mx) mx = cm;
    ch = changetype<AstNode>(ch).next;
  }
  return mx;
}

export function createRiscv32State(progPtr: usize, b: usize): usize {
  let maxFnIdx: i32 = 0;
  let maxLabelIdx: i32 = 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let sd: AstNode = changetype<AstNode>(cur);
    if (sd.kind == NK_FN && (sd.op & 2) == 0) {
      if (sd.resolvedIdx > maxFnIdx) maxFnIdx = sd.resolvedIdx;
      let ml: i32 = countMaxLabelIdR(sd.right);
      if (ml > maxLabelIdx) maxLabelIdx = ml;
    }
    cur = sd.next;
  }
  let stPtr: usize = alloc(sizeof(RState));
  let st: RState = changetype<RState>(stPtr);
  st.buf = b;
  st.progPtr = progPtr;
  st.fnAddrFixups = 0;
  st.globalFixups = 0;
  st.trapFnIdx = -1;
  st.irqFnIndices = alloc(128 * 4);
  for (let ii: i32 = 0; ii < 128; ii++) {
    store<i32>(st.irqFnIndices + ((ii * 4) as usize), -1);
  }
  st.fnOffsets = alloc((maxFnIdx + 1) * 4 + 8);
  st.labelOffsets = alloc((maxLabelIdx + 1) * 4 + 8);
  return stPtr;
}

export function emitRiscv32Functions(progPtr: usize, st: RState): i32 {
  let b: usize = st.buf;
  let mainIdx: i32 = -1;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      store<i32>(st.fnOffsets + ((d.resolvedIdx * 4) as usize), rLen(b));
      if (sliceEq(d.namePtr, d.nameLen, "main", 4)) mainIdx = d.resolvedIdx;
      let isIsr: i32 = 0;
      let annPtr: usize = d.typeNode;
      while (annPtr != 0) {
        let ann: AstNode = changetype<AstNode>(annPtr);
        if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, "interrupt", 9)) {
          isIsr = 1;
          if (st.trapFnIdx < 0 || ann.intVal == 0) st.trapFnIdx = d.resolvedIdx;
          if (ann.intVal >= 0 && ann.intVal < 128) {
            store<i32>(st.irqFnIndices + ((ann.intVal * 4) as usize), d.resolvedIdx);
          }
        }
        annPtr = ann.next;
      }

      let ssaHandled: bool = false;
      if (isIsr == 0) {
        let ssaFn: usize = ssaLowerAstFn(progPtr, cur, d.resolvedIdx);
        if (ssaFn != 0) {
          ssaRunScalarOptPasses(ssaFn);
          ssaHandled = emitSsaFnRiscv32(st, ssaFn);
        }
      }

      if (!ssaHandled) {
      let frameSize: i32 = ((d.intVal + 2 + (isIsr != 0 ? 10 : 0)) * 4 + 15) & ~15;
      if (frameSize < 16) frameSize = 16;
      st.frameSize = frameSize;
      st.epilogueFixups = 0;
      st.labelFixups = 0;

      emitRMovImm32(b, R_T0, -frameSize);
      rU32(b, rvR(0, R_T0, R_SP, 0, R_SP));
      if (isIsr != 0) {
        rU32(b, rvS(0, R_T0, R_SP, 2));
        rU32(b, rvS(4, R_T1, R_SP, 2));
        rU32(b, rvS(8, R_A0, R_SP, 2));
        rU32(b, rvS(12, R_A1, R_SP, 2));
        rU32(b, rvS(16, R_A2, R_SP, 2));
        rU32(b, rvS(20, R_A3, R_SP, 2));
        rU32(b, rvS(24, R_A4, R_SP, 2));
        rU32(b, rvS(28, R_A5, R_SP, 2));
        rU32(b, rvS(32, R_A7, R_SP, 2));
      }
      emitRMovImm32(b, R_T0, frameSize - 4);
      rU32(b, rvR(0, R_T0, R_SP, 0, R_T0));
      rU32(b, rvS(0, R_RA, R_T0, 2));
      emitRMovImm32(b, R_T0, frameSize - 8);
      rU32(b, rvR(0, R_T0, R_SP, 0, R_T0));
      rU32(b, rvS(0, R_FP, R_T0, 2));
      emitRMovImm32(b, R_T0, frameSize);
      rU32(b, rvR(0, R_T0, R_SP, 0, R_FP));

      let p: usize = d.firstChild;
      let pIdx: i32 = 0;
      while (p != 0 && pIdx < 8) {
        let pn: AstNode = changetype<AstNode>(p);
        emitRStoreLocal(b, R_A0 + pIdx, -(pn.resolvedIdx + 3) * 4);
        pIdx++;
        p = pn.next;
      }

      emitRStmt(st, d.right);

      let epiOff: i32 = rLen(b);
      let ef: usize = st.epilogueFixups;
      while (ef != 0) {
        let fx: RFixup = changetype<RFixup>(ef);
        rPatchJ(b, fx.patchOffset, epiOff);
        ef = fx.next;
      }

      let lf: usize = st.labelFixups;
      while (lf != 0) {
        let lfx: RFixup = changetype<RFixup>(lf);
        let tOff: i32 = load<i32>(st.labelOffsets + ((lfx.targetIdx * 4) as usize));
        if (lfx.isBranch != 0) rPatchB(b, lfx.patchOffset, tOff);
        else rPatchJ(b, lfx.patchOffset, tOff);
        lf = lfx.next;
      }

      emitRMovImm32(b, R_T0, frameSize - 4);
      rU32(b, rvR(0, R_T0, R_SP, 0, R_T0));
      rU32(b, rvI(0, R_T0, 2, R_RA, 0x03));
      emitRMovImm32(b, R_T0, frameSize - 8);
      rU32(b, rvR(0, R_T0, R_SP, 0, R_T0));
      rU32(b, rvI(0, R_T0, 2, R_FP, 0x03));
      if (isIsr != 0) {
        rU32(b, rvI(4, R_SP, 2, R_T1, 0x03));
        rU32(b, rvI(8, R_SP, 2, R_A0, 0x03));
        rU32(b, rvI(12, R_SP, 2, R_A1, 0x03));
        rU32(b, rvI(16, R_SP, 2, R_A2, 0x03));
        rU32(b, rvI(20, R_SP, 2, R_A3, 0x03));
        rU32(b, rvI(24, R_SP, 2, R_A4, 0x03));
        rU32(b, rvI(28, R_SP, 2, R_A5, 0x03));
        rU32(b, rvI(32, R_SP, 2, R_A7, 0x03));
        rU32(b, rvI(0, R_SP, 2, R_T0, 0x03));
      }
      emitRMovImm32(b, R_T0, frameSize);
      rU32(b, rvR(0, R_T0, R_SP, 0, R_SP));
      rU32(b, isIsr != 0 ? 0x30200073 : 0x00008067); // mret vs ret
      }
    }
    cur = d.next;
  }
  return mainIdx;
}

export function patchRiscv32CallsAndStrings(b: usize, st: RState, startCallPatch: i32, mainIdx: i32): void {
  if (mainIdx >= 0) {
    let mainOff: i32 = load<i32>(st.fnOffsets + ((mainIdx * 4) as usize));
    rPatchJ(b, startCallPatch, mainOff);
  }
  let cf: usize = st.callFixups;
  while (cf != 0) {
    let fx: RFixup = changetype<RFixup>(cf);
    let targetOff: i32 = load<i32>(st.fnOffsets + ((fx.targetIdx * 4) as usize));
    rPatchJ(b, fx.patchOffset, targetOff);
    cf = fx.next;
  }
  let faf: usize = st.fnAddrFixups;
  while (faf != 0) {
    let fx: RFixup = changetype<RFixup>(faf);
    let targetOff: i32 = load<i32>(st.fnOffsets + ((fx.targetIdx * 4) as usize));
    rPatchAuipcAddi(b, fx.patchOffset, targetOff);
    faf = fx.next;
  }
  let sf: usize = st.strFixups;
  while (sf != 0) {
    let sfx: RFixup = changetype<RFixup>(sf);
    while ((rLen(b) & 3) != 0) rByte(b, 0);
    let strOff: i32 = rLen(b);
    for (let i: i32 = 0; i < sfx.len; i++) rByte(b, load<u8>(sfx.ptr + i) as i32);
    rByte(b, 0);
    rPatchAuipcAddi(b, sfx.patchOffset, strOff);
    sf = sfx.next;
  }
  if (st.globalFixups != 0) {
    let maxG: i32 = 0;
    let gfScan: usize = st.globalFixups;
    while (gfScan != 0) {
      let fx: RFixup = changetype<RFixup>(gfScan);
      if (fx.targetIdx > maxG) maxG = fx.targetIdx;
      gfScan = fx.next;
    }
    while ((rLen(b) & 3) != 0) rByte(b, 0);
    let globalsBase: i32 = rLen(b);
    for (let gi: i32 = 0; gi <= maxG; gi++) rU32(b, 0);
    if (st.progPtr != 0) {
      let gCur: usize = changetype<AstNode>(st.progPtr).firstChild;
      let fScratch: usize = alloc(4);
      while (gCur != 0) {
        let gd: AstNode = changetype<AstNode>(gCur);
        if (gd.kind == NK_GLOBAL_LET && gd.resolvedIdx >= 0 && gd.resolvedIdx <= maxG && gd.right != 0) {
          let slotOff: i32 = globalsBase + gd.resolvedIdx * 4;
          let rPtr: usize = gd.right;
          while (rPtr != 0 && changetype<AstNode>(rPtr).kind == NK_CAST) {
            rPtr = changetype<AstNode>(rPtr).left;
          }
          if (rPtr != 0) {
            let rNode: AstNode = changetype<AstNode>(rPtr);
            if (gd.resolvedType == TY_F64 || gd.resolvedType == TY_F32) {
              let fVal: f32 = 0.0;
              if (rNode.kind == NK_FLOAT) fVal = rNode.floatVal as f32;
              else if (rNode.kind == NK_UNARY && rNode.op == TK_MINUS && rNode.left != 0 && changetype<AstNode>(rNode.left).kind == NK_FLOAT) {
                fVal = (0.0 - changetype<AstNode>(rNode.left).floatVal) as f32;
              } else if (rNode.kind == NK_INT) fVal = rNode.intVal as f32;
              store<f32>(fScratch, fVal);
              rPatch32(b, slotOff, load<i32>(fScratch));
            } else {
              let initVal: i32 = 0;
              if (rNode.kind == NK_INT || rNode.kind == NK_BOOL) initVal = rNode.intVal as i32;
              else if (rNode.kind == NK_UNARY && rNode.op == TK_MINUS && rNode.left != 0 && changetype<AstNode>(rNode.left).kind == NK_INT) {
                initVal = 0 - (changetype<AstNode>(rNode.left).intVal as i32);
              }
              rPatch32(b, slotOff, initVal);
            }
          }
        }
        gCur = gd.next;
      }
    }
    let gf: usize = st.globalFixups;
    while (gf != 0) {
      let fx: RFixup = changetype<RFixup>(gf);
      rPatchAuipcAddi(b, fx.patchOffset, globalsBase + fx.targetIdx * 4);
      gf = fx.next;
    }
  }
}
