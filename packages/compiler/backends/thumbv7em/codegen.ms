// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure ModelScript ARM Cortex-M4F (ARMv7E-M Thumb-2) code generator (AAPCS).
// Targets Arduino Uno R4 (Renesas RA4M1), STM32F4, and QEMU mps2-an386.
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
import { isPtrType, ptrElemType, TY_F32, TY_F64, TY_I16, TY_I32, TY_I8, TY_U16, TY_U32, TY_U64, TY_U8, TY_USIZE } from "../../stage0/checker";
import { prepareProgram } from "../../src/pipeline";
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

const R0: i32 = 0;
const R1: i32 = 1;
const R2: i32 = 2;
const R3: i32 = 3;
const R7: i32 = 7;

export struct TFixup {
  patchOffset: i32;
  targetIdx: i32;
  ptr: usize;
  len: i32;
  isCond: i32;
  condCode: i32;
  next: usize;
}

export struct TState {
  buf: usize;
  progPtr: usize;
  fnOffsets: usize;
  labelOffsets: usize;
  callFixups: usize;
  strFixups: usize;
  globalFixups: usize;
  bumpFixups: usize;
  breakFixups: usize;
  continueFixups: usize;
  epilogueFixups: usize;
  labelFixups: usize;
  fnAddrFixups: usize;
  scratch: usize;
  frameSize: i32;
  systickFnIdx: i32;
  pendsvFnIdx: i32;
  curFnIsPendSvSwitch: i32;
  irqFnIndices: usize;
}

export function newTBuf(cap: i32): usize { return bufNew(cap); }
export function tLen(b: usize): i32 { return changetype<Buf>(b).len; }
export function tByte(b: usize, v: i32): void { bufByte(b, v); }

export function tU16(b: usize, v: i32): void {
  tByte(b, v & 255);
  tByte(b, (v >> 8) & 255);
}

export function tU32(b: usize, hw1: i32, hw2: i32): void {
  tU16(b, hw1);
  tU16(b, hw2);
}

export function tU32Word(b: usize, v: i32): void {
  tByte(b, v & 255);
  tByte(b, (v >> 8) & 255);
  tByte(b, (v >> 16) & 255);
  tByte(b, (v >> 24) & 255);
}

export function tPatch16(b: usize, off: i32, v: i32): void {
  let d: usize = changetype<Buf>(b).data as usize;
  store<u8>(d + (off as usize), (v & 255) as u8);
  store<u8>(d + ((off + 1) as usize), ((v >> 8) & 255) as u8);
}

export function emitTMovW(b: usize, rd: i32, imm16: i32): void {
  let v: i32 = imm16 & 0xFFFF;
  let hw1: i32 = 0xF240 | (((v >> 11) & 1) << 10) | ((v >> 12) & 0xF);
  let hw2: i32 = (((v >> 8) & 7) << 12) | (rd << 8) | (v & 0xFF);
  tU32(b, hw1, hw2);
}

export function emitTMovT(b: usize, rd: i32, imm16: i32): void {
  let v: i32 = imm16 & 0xFFFF;
  let hw1: i32 = 0xF2C0 | (((v >> 11) & 1) << 10) | ((v >> 12) & 0xF);
  let hw2: i32 = (((v >> 8) & 7) << 12) | (rd << 8) | (v & 0xFF);
  tU32(b, hw1, hw2);
}

export function emitTMovImm32(b: usize, rd: i32, val: i32): void {
  emitTMovW(b, rd, val & 0xFFFF);
  let hi: i32 = (val >> 16) & 0xFFFF;
  if (hi != 0) emitTMovT(b, rd, hi);
}

export function tPatchMovImm32(b: usize, off: i32, val: i32, rd: i32): void {
  let lo: i32 = val & 0xFFFF;
  let hi: i32 = (val >> 16) & 0xFFFF;
  let hw1: i32 = 0xF240 | (((lo >> 11) & 1) << 10) | ((lo >> 12) & 0xF);
  let hw2: i32 = (((lo >> 8) & 7) << 12) | (rd << 8) | (lo & 0xFF);
  tPatch16(b, off, hw1);
  tPatch16(b, off + 2, hw2);
  let thw1: i32 = 0xF2C0 | (((hi >> 11) & 1) << 10) | ((hi >> 12) & 0xF);
  let thw2: i32 = (((hi >> 8) & 7) << 12) | (rd << 8) | (hi & 0xFF);
  tPatch16(b, off + 4, thw1);
  tPatch16(b, off + 6, thw2);
}

export function tPatchBranch24(b: usize, off: i32, targetOff: i32, isLink: i32): void {
  let delta: i32 = (targetOff - (off + 4)) >> 1;
  let s: i32 = (delta >> 23) & 1;
  let j1: i32 = (~(delta >> 22) ^ s) & 1;
  let j2: i32 = (~(delta >> 21) ^ s) & 1;
  let imm10: i32 = (delta >> 11) & 0x3FF;
  let imm11: i32 = delta & 0x7FF;
  let hw1: i32 = 0xF000 | (s << 10) | imm10;
  let base2: i32 = isLink != 0 ? 0xD000 : 0x9000;
  let hw2: i32 = base2 | (j1 << 13) | (j2 << 11) | imm11;
  tPatch16(b, off, hw1);
  tPatch16(b, off + 2, hw2);
}

export function tPatchCondBranch20(b: usize, off: i32, targetOff: i32, cond: i32): void {
  let delta: i32 = (targetOff - (off + 4)) >> 1;
  let s: i32 = (delta >> 19) & 1;
  let j2: i32 = (delta >> 18) & 1;
  let j1: i32 = (delta >> 17) & 1;
  let imm6: i32 = (delta >> 11) & 0x3F;
  let imm11: i32 = delta & 0x7FF;
  let hw1: i32 = 0xF000 | (s << 10) | ((cond & 0xF) << 6) | imm6;
  let hw2: i32 = 0x8000 | (j1 << 13) | (j2 << 11) | imm11;
  tPatch16(b, off, hw1);
  tPatch16(b, off + 2, hw2);
}

function addTFixup(head: usize, off: i32, tgt: i32): usize {
  let fPtr: usize = alloc(sizeof(TFixup));
  let f: TFixup = changetype<TFixup>(fPtr);
  f.patchOffset = off;
  f.targetIdx = tgt;
  f.next = head;
  return fPtr;
}

function addTLabelFixup(head: usize, off: i32, lblId: i32, isCond: i32, condCode: i32): usize {
  let fPtr: usize = alloc(sizeof(TFixup));
  let f: TFixup = changetype<TFixup>(fPtr);
  f.patchOffset = off;
  f.targetIdx = lblId;
  f.isCond = isCond;
  f.condCode = condCode;
  f.next = head;
  return fPtr;
}

function addTStrFixup(head: usize, off: i32, ptr: usize, len: i32): usize {
  let fPtr: usize = alloc(sizeof(TFixup));
  let f: TFixup = changetype<TFixup>(fPtr);
  f.patchOffset = off;
  f.ptr = ptr;
  f.len = len;
  f.next = head;
  return fPtr;
}

function emitTPush(b: usize, reg: i32): void {
  tU16(b, 0xB400 | (1 << reg));
}

function emitTPop(b: usize, reg: i32): void {
  tU16(b, 0xBC00 | (1 << reg));
}

function emitTLoadLocal(b: usize, rd: i32, localIdx: i32): void {
  let off: i32 = localIdx * 4;
  if (off >= 0 && off < 4096) {
    tU32(b, 0xF8D7, (rd << 12) | off);
  } else {
    emitTMovImm32(b, R3, off);
    tU16(b, 0x1800 | (R3 << 6) | (R7 << 3) | R3);
    tU16(b, 0x6800 | (R3 << 3) | rd);
  }
}

function emitTStoreLocal(b: usize, rs: i32, localIdx: i32): void {
  let off: i32 = localIdx * 4;
  if (off >= 0 && off < 4096) {
    tU32(b, 0xF8C7, (rs << 12) | off);
  } else {
    emitTMovImm32(b, R3, off);
    tU16(b, 0x1800 | (R3 << 6) | (R7 << 3) | R3);
    tU16(b, 0x6000 | (R3 << 3) | rs);
  }
}

function emitTEvalCondSet(b: usize, cond: i32): void {
  // cmp r1, r0 -> b<cond> +6 (to movs r0,#1) -> movs r0, #0 -> b +2 -> movs r0, #1
  tU16(b, 0x4280 | (R0 << 3) | R1);
  tU16(b, 0xD001 | ((cond & 0xF) << 8));
  tU16(b, 0x2000 | (R0 << 8));
  tU16(b, 0xE000);
  tU16(b, 0x2001 | (R0 << 8));
}

function atomicElemTypeT(node: AstNode, ptrArg: usize, valArg: usize): i32 {
  if (node.extra != 0) return changetype<AstNode>(node.extra).resolvedType;
  if (node.resolvedIdx != -21 && node.resolvedType != 0) return node.resolvedType;
  if (ptrArg != 0) {
    let pTy: i32 = changetype<AstNode>(ptrArg).resolvedType;
    if (isPtrType(pTy)) return ptrElemType(pTy);
  }
  if (valArg != 0) return changetype<AstNode>(valArg).resolvedType;
  return TY_I32;
}

export function emitTExpr(st: TState, exprPtr: usize): void {
  if (exprPtr == 0) return;
  let b: usize = st.buf;
  let node: AstNode = changetype<AstNode>(exprPtr);
  let k: i32 = node.kind;

  if (k == NK_INT || k == NK_BOOL) {
    emitTMovImm32(b, R0, node.intVal);
    return;
  }
  if (k == NK_FLOAT) {
    store<f32>(st.scratch, node.floatVal as f32);
    let bits: i32 = load<i32>(st.scratch);
    emitTMovImm32(b, R0, bits);
    return;
  }
  if (k == NK_STR) {
    let off: i32 = tLen(b);
    emitTMovW(b, R0, 0);
    emitTMovT(b, R0, 0);
    st.strFixups = addTStrFixup(st.strFixups, off, node.namePtr, node.nameLen);
    return;
  }
  if (k == NK_IDENT) {
    if (node.resolvedIdx >= 0) {
      emitTLoadLocal(b, R0, node.resolvedIdx);
    } else {
      let gIdx: i32 = -(node.resolvedIdx + 1);
      let off: i32 = tLen(b);
      emitTMovW(b, R1, 0);
      emitTMovT(b, R1, 0);
      st.globalFixups = addTFixup(st.globalFixups, off, gIdx);
      tU16(b, 0x6800 | (R1 << 3) | R0);
    }
    return;
  }
  if (k == NK_ARRAY_LIT) {
    let count: i32 = node.intVal;
    let totalBytes: i32 = count > 0 ? count * 4 : 4;
    let pOff: i32 = tLen(b);
    emitTMovW(b, R1, 0);
    emitTMovT(b, R1, 0);
    st.bumpFixups = addTFixup(st.bumpFixups, pOff, 0);
    tU16(b, 0x6800 | (R1 << 3) | R0); // r0 = cur bump
    emitTMovImm32(b, R2, totalBytes);
    tU16(b, 0x1800 | (R2 << 6) | (R0 << 3) | R2); // r2 = r0 + totalBytes
    tU16(b, 0x6000 | (R1 << 3) | R2); // store new bump
    emitTPush(b, R0);
    let el: usize = node.firstChild;
    let ei: i32 = 0;
    while (el != 0) {
      emitTExpr(st, el);
      tU16(b, 0xBC00 | (1 << R1)); // pop r1 (peek via pop+push)
      tU16(b, 0xB400 | (1 << R1));
      tU32(b, 0xF8C1, (R0 << 12) | ((ei * 4) & 0xFFF));
      ei++;
      el = changetype<AstNode>(el).next;
    }
    emitTPop(b, R0);
    return;
  }
  if (k == NK_RECORD_LIT) {
    let sz: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 16;
    let pOff: i32 = tLen(b);
    emitTMovW(b, R1, 0);
    emitTMovT(b, R1, 0);
    st.bumpFixups = addTFixup(st.bumpFixups, pOff, 0);
    tU16(b, 0x6800 | (R1 << 3) | R0);
    emitTMovImm32(b, R2, sz);
    tU16(b, 0x1800 | (R2 << 6) | (R0 << 3) | R2);
    tU16(b, 0x6000 | (R1 << 3) | R2);
    emitTPush(b, R0);
    let f: usize = node.firstChild;
    while (f != 0) {
      let fld: AstNode = changetype<AstNode>(f);
      emitTExpr(st, fld.right);
      emitTPop(b, R1);
      emitTPush(b, R1);
      tU32(b, 0xF8C1, (R0 << 12) | (fld.resolvedIdx & 0xFFF));
      f = fld.next;
    }
    emitTPop(b, R0);
    return;
  }
  if (k == NK_CAST) {
    emitTExpr(st, node.left);
    let src: i32 = node.intVal;
    let dst: i32 = node.resolvedType;
    if (dst == TY_F32 && src != TY_F32 && src != TY_F64) {
      tU32(b, 0xEE00, 0x0A10); // vmov s0, r0
      tU32(b, 0xEEB8, 0x0AC0); // vcvt.f32.s32 s0, s0
      tU32(b, 0xEE10, 0x0A10); // vmov r0, s0
    } else if (src == TY_F32 && dst != TY_F32 && dst != TY_F64) {
      tU32(b, 0xEE00, 0x0A10); // vmov s0, r0
      tU32(b, 0xEEBD, 0x0AC0); // vcvt.s32.f32 s0, s0
      tU32(b, 0xEE10, 0x0A10); // vmov r0, s0
      if (dst == TY_U8) {
        tU16(b, 0x21FF); // movs r1, #255
        tU16(b, 0x4000 | (R1 << 3) | R0); // ands r0, r1
      }
    } else if (dst == TY_U8) {
      tU16(b, 0x21FF); // movs r1, #255
      tU16(b, 0x4000 | (R1 << 3) | R0); // ands r0, r1
    }
    return;
  }
  if (k == NK_UNARY) {
    if (node.op == TK_STAR) {
      emitTExpr(st, node.left);
      if (node.resolvedType == TY_U8) tU16(b, 0x7800 | (R0 << 3) | R0);
      else tU16(b, 0x6800 | (R0 << 3) | R0);
      return;
    }
    emitTExpr(st, node.left);
    if (node.op == TK_MINUS) {
      if (node.resolvedType == TY_F32) {
        tU32(b, 0xEE00, 0x0A10); // vmov s0, r0
        tU32(b, 0xEEB1, 0x0A40); // vneg.f32 s0, s0
        tU32(b, 0xEE10, 0x0A10); // vmov r0, s0
      } else {
        tU16(b, 0x4240 | (R0 << 3) | R0); // rsbs r0, r0, #0
      }
    } else if (node.op == TK_BANG) {
      tU16(b, 0x2800 | (R0 << 8)); // cmp r0, #0
      tU16(b, 0xD001); // beq +6
      tU16(b, 0x2000 | (R0 << 8)); // movs r0, #0
      tU16(b, 0xE000); // b +4
      tU16(b, 0x2001 | (R0 << 8)); // movs r0, #1
    } else if (node.op == TK_TILDE) {
      tU16(b, 0x43C0 | (R0 << 3) | R0); // mvns r0, r0
    }
    return;
  }
  if (k == NK_BINARY) {
    let op: i32 = node.op;
    if (op == TK_ANDAND) {
      emitTExpr(st, node.left);
      tU16(b, 0x2800 | (R0 << 8));
      let jFalse: i32 = tLen(b); tU32(b, 0xF000, 0x8000);
      emitTExpr(st, node.right);
      tU16(b, 0x2800 | (R0 << 8));
      tU16(b, 0xD101); // bne +6
      tU16(b, 0x2000 | (R0 << 8));
      tU16(b, 0xE000);
      tU16(b, 0x2001 | (R0 << 8));
      let jEnd: i32 = tLen(b); tU32(b, 0xF000, 0x9000);
      tPatchCondBranch20(b, jFalse, tLen(b), 0); // beq
      tU16(b, 0x2000 | (R0 << 8));
      tPatchBranch24(b, jEnd, tLen(b), 0);
      return;
    }
    if (op == TK_OROR) {
      emitTExpr(st, node.left);
      tU16(b, 0x2800 | (R0 << 8));
      let jTrue: i32 = tLen(b); tU32(b, 0xF000, 0x8000);
      emitTExpr(st, node.right);
      tU16(b, 0x2800 | (R0 << 8));
      tU16(b, 0xD101); // bne +6
      tU16(b, 0x2000 | (R0 << 8));
      tU16(b, 0xE000);
      tU16(b, 0x2001 | (R0 << 8));
      let jEnd: i32 = tLen(b); tU32(b, 0xF000, 0x9000);
      tPatchCondBranch20(b, jTrue, tLen(b), 1); // bne
      tU16(b, 0x2001 | (R0 << 8));
      tPatchBranch24(b, jEnd, tLen(b), 0);
      return;
    }
    emitTExpr(st, node.left);
    emitTPush(b, R0);
    emitTExpr(st, node.right);
    emitTPop(b, R1); // r1 = lhs, r0 = rhs
    let lt: i32 = changetype<AstNode>(node.left).resolvedType;
    let rt: i32 = changetype<AstNode>(node.right).resolvedType;
    let isF32: bool = lt == TY_F32 || rt == TY_F32 || node.resolvedType == TY_F32;
    if (isF32) {
      tU32(b, 0xEE00, 0x1A90); // vmov s1, r1
      tU32(b, 0xEE00, 0x0A10); // vmov s0, r0
      if (op == TK_PLUS) {
        tU32(b, 0xEE30, 0x0A80); // vadd.f32 s0, s1, s0
        tU32(b, 0xEE10, 0x0A10); // vmov r0, s0
      } else if (op == TK_MINUS) {
        tU32(b, 0xEE30, 0x0AC0); // vsub.f32 s0, s1, s0
        tU32(b, 0xEE10, 0x0A10); // vmov r0, s0
      } else if (op == TK_STAR) {
        tU32(b, 0xEE20, 0x0A80); // vmul.f32 s0, s1, s0
        tU32(b, 0xEE10, 0x0A10); // vmov r0, s0
      } else if (op == TK_SLASH) {
        tU32(b, 0xEE80, 0x0A80); // vdiv.f32 s0, s1, s0
        tU32(b, 0xEE10, 0x0A10); // vmov r0, s0
      } else if (op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_LTE || op == TK_GT || op == TK_GTE) {
        tU32(b, 0xEEF4, 0x0A40); // vcmp.f32 s1, s0
        tU32(b, 0xEEF1, 0xFA10); // vmrs APSR_nzcv, FPSCR
        let fcond: i32 = 0;
        if (op == TK_EQEQ) fcond = 0;
        else if (op == TK_NEQ) fcond = 1;
        else if (op == TK_LT) fcond = 4;  // MI
        else if (op == TK_LTE) fcond = 9; // LS
        else if (op == TK_GT) fcond = 12; // GT
        else if (op == TK_GTE) fcond = 10; // GE
        tU16(b, 0xD001 | ((fcond & 0xF) << 8));
        tU16(b, 0x2000 | (R0 << 8));
        tU16(b, 0xE000);
        tU16(b, 0x2001 | (R0 << 8));
      }
      return;
    }
    if (op == TK_PLUS) tU16(b, 0x1800 | (R0 << 6) | (R1 << 3) | R0);
    else if (op == TK_MINUS) tU16(b, 0x1A00 | (R0 << 6) | (R1 << 3) | R0);
    else if (op == TK_STAR) tU32(b, 0xFB01, 0xF000); // mul r0, r1, r0
    else if (op == TK_SLASH) tU32(b, 0xFB91, 0xF0F0); // sdiv r0, r1, r0
    else if (op == TK_PERCENT) {
      tU32(b, 0xFB91, 0xF2F0); // sdiv r2, r1, r0
      tU32(b, 0xFB02, 0x1010); // mls r0, r2, r0, r1
    } else if (op == TK_AMP) {
      tU16(b, 0x4000 | (R1 << 3) | R0);
    } else if (op == TK_PIPE) {
      tU16(b, 0x4300 | (R1 << 3) | R0);
    } else if (op == TK_CARET) {
      tU16(b, 0x4040 | (R1 << 3) | R0);
    } else if (op == TK_SHL) {
      tU16(b, 0x4080 | (R0 << 3) | R1);
      tU16(b, 0x4600 | (R1 << 3) | R0);
    } else if (op == TK_SHR) {
      tU16(b, 0x4100 | (R0 << 3) | R1);
      tU16(b, 0x4600 | (R1 << 3) | R0);
    } else if (op == TK_EQEQ) {
      emitTEvalCondSet(b, 0); // EQ
    } else if (op == TK_NEQ) {
      emitTEvalCondSet(b, 1); // NE
    } else if (op == TK_LT) {
      emitTEvalCondSet(b, 11); // LT
    } else if (op == TK_GTE) {
      emitTEvalCondSet(b, 10); // GE
    } else if (op == TK_GT) {
      emitTEvalCondSet(b, 12); // GT
    } else if (op == TK_LTE) {
      emitTEvalCondSet(b, 13); // LE
    }
    return;
  }
  if (k == NK_TERNARY) {
    emitTExpr(st, node.left);
    tU16(b, 0x2800 | (R0 << 8));
    let jElse: i32 = tLen(b); tU32(b, 0xF000, 0x8000);
    emitTExpr(st, node.right);
    let jEnd: i32 = tLen(b); tU32(b, 0xF000, 0x9000);
    tPatchCondBranch20(b, jElse, tLen(b), 0);
    emitTExpr(st, node.extra);
    tPatchBranch24(b, jEnd, tLen(b), 0);
    return;
  }
  if (k == NK_MEMBER || k == NK_PROP) {
    emitTExpr(st, node.left);
    let off: i32 = node.resolvedIdx;
    if (off != 0) {
      emitTMovImm32(b, R1, off);
      tU16(b, 0x1800 | (R1 << 6) | (R0 << 3) | R0);
    }
    if (node.resolvedType == TY_U8) tU16(b, 0x7800 | (R0 << 3) | R0);
    else tU16(b, 0x6800 | (R0 << 3) | R0);
    return;
  }
  if (k == NK_INDEX) {
    let elemSize: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 4;
    emitTExpr(st, node.left);
    emitTPush(b, R0);
    emitTExpr(st, node.right);
    if (elemSize > 1) {
      emitTMovImm32(b, R1, elemSize);
      tU32(b, 0xFB00, 0xF001); // mul r0, r0, r1
    }
    emitTPop(b, R1);
    tU16(b, 0x1800 | (R0 << 6) | (R1 << 3) | R0);
    if (node.resolvedType == TY_U8) tU16(b, 0x7800 | (R0 << 3) | R0);
    else tU16(b, 0x6800 | (R0 << 3) | R0);
    return;
  }
  if (k == NK_ASSIGN) {
    let lhs: AstNode = changetype<AstNode>(node.left);
    if (lhs.kind == NK_IDENT) {
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        emitTExpr(st, node.left);
        emitTPush(b, R0);
        emitTExpr(st, node.right);
        emitTPop(b, R1);
        if (lhs.resolvedType == TY_F32) {
          tU32(b, 0xEE00, 0x1A90); // vmov s1, r1
          tU32(b, 0xEE00, 0x0A10); // vmov s0, r0
          if (node.op == TK_PLUSEQ) tU32(b, 0xEE30, 0x0A80); // vadd.f32 s0, s1, s0
          else tU32(b, 0xEE30, 0x0AC0); // vsub.f32 s0, s1, s0
          tU32(b, 0xEE10, 0x0A10); // vmov r0, s0
        } else {
          if (node.op == TK_PLUSEQ) tU16(b, 0x1800 | (R0 << 6) | (R1 << 3) | R0);
          else tU16(b, 0x1A00 | (R0 << 6) | (R1 << 3) | R0);
        }
      } else {
        emitTExpr(st, node.right);
      }
      if (lhs.resolvedIdx >= 0) {
        emitTStoreLocal(b, R0, lhs.resolvedIdx);
      } else {
        let gIdx: i32 = -(lhs.resolvedIdx + 1);
        let off: i32 = tLen(b);
        emitTMovW(b, R1, 0);
        emitTMovT(b, R1, 0);
        st.globalFixups = addTFixup(st.globalFixups, off, gIdx);
        tU16(b, 0x6000 | (R1 << 3) | R0);
      }
    } else if (lhs.kind == NK_UNARY && lhs.op == TK_STAR) {
      emitTExpr(st, lhs.left);
      emitTPush(b, R0);
      emitTExpr(st, node.right);
      emitTPop(b, R1);
      if (lhs.resolvedType == TY_U8) tU16(b, 0x7000 | (R1 << 3) | R0);
      else tU16(b, 0x6000 | (R1 << 3) | R0);
    } else if (lhs.kind == NK_MEMBER || lhs.kind == NK_PROP) {
      emitTExpr(st, lhs.left);
      if (lhs.resolvedIdx != 0) {
        emitTMovImm32(b, R1, lhs.resolvedIdx);
        tU16(b, 0x1800 | (R1 << 6) | (R0 << 3) | R0);
      }
      emitTPush(b, R0);
      emitTExpr(st, node.right);
      emitTPop(b, R1);
      if (lhs.resolvedType == TY_U8) tU16(b, 0x7000 | (R1 << 3) | R0);
      else tU16(b, 0x6000 | (R1 << 3) | R0);
    } else if (lhs.kind == NK_INDEX) {
      let elemSize: i32 = lhs.resolvedIdx > 0 ? lhs.resolvedIdx : 4;
      emitTExpr(st, lhs.left);
      emitTPush(b, R0);
      emitTExpr(st, lhs.right);
      if (elemSize > 1) {
        emitTMovImm32(b, R1, elemSize);
        tU32(b, 0xFB00, 0xF001);
      }
      emitTPop(b, R1);
      tU16(b, 0x1800 | (R0 << 6) | (R1 << 3) | R0);
      emitTPush(b, R0);
      emitTExpr(st, node.right);
      emitTPop(b, R1);
      if (lhs.resolvedType == TY_U8) tU16(b, 0x7000 | (R1 << 3) | R0);
      else tU16(b, 0x6000 | (R1 << 3) | R0);
    }
    return;
  }
  if (k == NK_CALL) {
    if (node.resolvedIdx == -2 || node.resolvedIdx == -60) {
      emitTExpr(st, node.firstChild);
      if (node.resolvedType == TY_U8) tU16(b, 0x7800 | (R0 << 3) | R0);
      else if (node.resolvedType == TY_I8) tU32(b, 0xF910 | R0, R0 << 12); // ldrsb.w r0, [r0]
      else if (node.resolvedType == TY_U16) tU16(b, 0x8800 | (R0 << 3) | R0);
      else if (node.resolvedType == TY_I16) tU32(b, 0xF930 | R0, R0 << 12); // ldrsh.w r0, [r0]
      else tU16(b, 0x6800 | (R0 << 3) | R0);
      return;
    }
    if (node.resolvedIdx == -3 || node.resolvedIdx == -61) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      emitTExpr(st, arg0);
      emitTPush(b, R0);
      emitTExpr(st, arg1);
      emitTPop(b, R1);
      let storeTy: i32 = TY_I32;
      if (node.extra != 0) storeTy = changetype<AstNode>(node.extra).resolvedType;
      else if (arg0 != 0 && isPtrType(changetype<AstNode>(arg0).resolvedType)) storeTy = ptrElemType(changetype<AstNode>(arg0).resolvedType);
      else if (arg1 != 0) storeTy = changetype<AstNode>(arg1).resolvedType;
      if (storeTy == TY_U8 || storeTy == TY_I8) tU16(b, 0x7000 | (R1 << 3) | R0);
      else if (storeTy == TY_U16 || storeTy == TY_I16) tU16(b, 0x8000 | (R1 << 3) | R0);
      else tU16(b, 0x6000 | (R1 << 3) | R0);
      return;
    }
    if (node.resolvedIdx == -4) {
      emitTExpr(st, node.firstChild);
      return;
    }
    if (node.resolvedIdx == -5) {
      // memory.grow(pages)
      emitTExpr(st, node.firstChild);
      tU16(b, 0x0400 | (R0 << 3) | R0); // lsls r0, r0, #16
      let pOff: i32 = tLen(b);
      emitTMovW(b, R1, 0);
      emitTMovT(b, R1, 0);
      st.bumpFixups = addTFixup(st.bumpFixups, pOff, 0);
      tU16(b, 0x6800 | (R1 << 3) | R2); // r2 = cur bump
      emitTMovImm32(b, R3, 65535);
      tU16(b, 0x1800 | (R3 << 6) | (R2 << 3) | R2);
      emitTMovImm32(b, R3, -65536);
      tU16(b, 0x4000 | (R3 << 3) | R2); // r2 = aligned base
      tU16(b, 0x1800 | (R0 << 6) | (R2 << 3) | R3); // r3 = r2 + (pages<<16)
      tU16(b, 0x6000 | (R1 << 3) | R3); // store new bump
      tU16(b, 0x0C00 | (R2 << 3) | R0); // lsrs r0, r2, #16
      return;
    }
    if (node.resolvedIdx == -20) {
      // atomicLoad<T>(ptr, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let elemTy: i32 = atomicElemTypeT(node, arg0, 0);
      emitTExpr(st, arg0);
      if (arg1 != 0 && changetype<AstNode>(arg1).kind != NK_INT) {
        emitTPush(b, R0);
        emitTExpr(st, arg1);
        emitTPop(b, R0);
      }
      tU32(b, 0xF3BF, 0x8F5F); // dmb sy
      if (elemTy == TY_U8) tU16(b, 0x7800 | (R0 << 3) | R0);
      else tU16(b, 0x6800 | (R0 << 3) | R0); // ldr r0, [r0]
      tU32(b, 0xF3BF, 0x8F5F); // dmb sy
      return;
    }
    if (node.resolvedIdx == -21) {
      // atomicStore<T>(ptr, val, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let elemTy: i32 = atomicElemTypeT(node, arg0, arg1);
      emitTExpr(st, arg0);
      emitTPush(b, R0); // ptr
      emitTExpr(st, arg1); // val -> r0
      if (arg2 != 0 && changetype<AstNode>(arg2).kind != NK_INT) {
        emitTPush(b, R0);
        emitTExpr(st, arg2);
        emitTPop(b, R0);
      }
      emitTPop(b, R1); // r1 = ptr
      tU32(b, 0xF3BF, 0x8F5F); // dmb sy
      if (elemTy == TY_U8) tU16(b, 0x7000 | (R1 << 3) | R0);
      else tU16(b, 0x6000 | (R1 << 3) | R0); // str r0, [r1]
      tU32(b, 0xF3BF, 0x8F5F); // dmb sy
      return;
    }
    if (node.resolvedIdx == -22) {
      // atomicCas<T>(ptr, expected, desired, order) -> hardware ldrex/strex + clrex + dmb sy
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let arg3: usize = arg2 != 0 ? changetype<AstNode>(arg2).next : 0;
      emitTExpr(st, arg0);
      emitTPush(b, R0); // ptr
      emitTExpr(st, arg1);
      emitTPush(b, R0); // expected
      emitTExpr(st, arg2); // desired -> r0
      if (arg3 != 0 && changetype<AstNode>(arg3).kind != NK_INT) {
        emitTPush(b, R0);
        emitTExpr(st, arg3);
        emitTPop(b, R0);
      }
      tU16(b, 0x4602); // mov r2, r0 (desired)
      emitTPop(b, R1); // r1 = expected
      emitTPop(b, R3); // r3 = ptr
      tU32(b, 0xE853, 0x0F00); // retry: ldrex r0, [r3]
      tU16(b, 0x4288);         // cmp r0, r1
      tU16(b, 0xD105);         // bne fail (+10 bytes)
      tU32(b, 0xE843, 0x2C00); // strex r12, r2, [r3]
      tU32(b, 0xF1BC, 0x0F00); // cmp.w r12, #0
      tU16(b, 0xD1F6);         // bne retry (-20 bytes)
      tU16(b, 0xE001);         // b done (+2 bytes, skip clrex)
      tU32(b, 0xF3BF, 0x8F2F); // fail: clrex
      tU32(b, 0xF3BF, 0x8F5F); // done: dmb sy
      return;
    }
    if ((node.resolvedIdx == -23 || (node.resolvedIdx <= -45 && node.resolvedIdx >= -51)) && node.firstChild != 0) {
      // atomicAdd (-23), Exchange (-45), And (-46), Or (-47), Xor (-48), Sub (-49), Min (-50), Max (-51)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let elemTy: i32 = atomicElemTypeT(node, arg0, arg1);
      emitTExpr(st, arg0);
      emitTPush(b, R0); // ptr
      emitTExpr(st, arg1); // val -> r0
      if (arg2 != 0 && changetype<AstNode>(arg2).kind != NK_INT) {
        emitTPush(b, R0);
        emitTExpr(st, arg2);
        emitTPop(b, R0);
      }
      tU16(b, 0x4601); // mov r1, r0 (val)
      emitTPop(b, R3); // r3 = ptr
      let retryOff: i32 = tLen(b);
      tU32(b, 0xE853, 0x0F00); // ldrex r0, [r3] (old)
      if (node.resolvedIdx == -23) {
        tU16(b, 0x1842); // adds r2, r0, r1
      } else if (node.resolvedIdx == -45) {
        tU16(b, 0x460A); // mov r2, r1
      } else if (node.resolvedIdx == -46) {
        tU16(b, 0x4602); // mov r2, r0
        tU16(b, 0x400A); // ands r2, r1
      } else if (node.resolvedIdx == -47) {
        tU16(b, 0x4602); // mov r2, r0
        tU16(b, 0x430A); // orrs r2, r1
      } else if (node.resolvedIdx == -48) {
        tU16(b, 0x4602); // mov r2, r0
        tU16(b, 0x404A); // eors r2, r1
      } else if (node.resolvedIdx == -49) {
        tU16(b, 0x1A42); // subs r2, r0, r1
      } else if (node.resolvedIdx == -50) {
        tU16(b, 0x4602); // mov r2, r0
        tU16(b, 0x4281); // cmp r1, r0
        tU16(b, elemTy == TY_U32 ? 0xD200 : 0xDA00); // bhs/bge +2
        tU16(b, 0x460A); // mov r2, r1
      } else {
        tU16(b, 0x4602); // mov r2, r0
        tU16(b, 0x4281); // cmp r1, r0
        tU16(b, elemTy == TY_U32 ? 0xD900 : 0xDD00); // bls/ble +2
        tU16(b, 0x460A); // mov r2, r1
      }
      tU32(b, 0xE843, 0x2C00); // strex r12, r2, [r3]
      tU32(b, 0xF1BC, 0x0F00); // cmp.w r12, #0
      let bneOff: i32 = tLen(b);
      let imm8: i32 = ((retryOff - (bneOff + 4)) >> 1) & 0xFF;
      tU16(b, 0xD100 | imm8); // bne retry
      tU32(b, 0xF3BF, 0x8F5F); // dmb sy
      return;
    }
    if (node.resolvedIdx == -24) {
      // fence(order) -> dmb sy
      if (node.firstChild != 0 && changetype<AstNode>(node.firstChild).kind != NK_INT) {
        emitTExpr(st, node.firstChild);
      }
      tU32(b, 0xF3BF, 0x8F5F); // dmb sy
      return;
    }
    if (node.resolvedIdx == -25 || node.resolvedIdx == -52) {
      // atomicWait32 / atomicWait64 -> wfe, return 0
      let a: usize = node.firstChild;
      while (a != 0) {
        emitTExpr(st, a);
        a = changetype<AstNode>(a).next;
      }
      tU16(b, 0xBF20); // wfe
      tU16(b, 0x2000); // movs r0, #0
      return;
    }
    if (node.resolvedIdx == -26) {
      // atomicNotify -> sev, return 0
      let a: usize = node.firstChild;
      while (a != 0) {
        emitTExpr(st, a);
        a = changetype<AstNode>(a).next;
      }
      tU16(b, 0xBF40); // sev
      tU16(b, 0x2000); // movs r0, #0
      return;
    }
    if (node.resolvedIdx == -27) {
      // threadYield -> Cortex-M PendSV trigger (SCB->ICSR = 0x10000000)
      emitTMovImm32(b, R0, 0xE000ED04 as i32);
      emitTMovImm32(b, R1, 0x10000000);
      tU16(b, 0x6000 | (R0 << 3) | R1); // str r1, [r0]
      tU32(b, 0xF3BF, 0x8F4F); // dsb sy
      tU32(b, 0xF3BF, 0x8F6F); // isb sy
      return;
    }
    if (node.resolvedIdx == -28) {
      // threadSpawn -> eval/drop args, return 0
      let a: usize = node.firstChild;
      if (a != 0) a = changetype<AstNode>(a).next;
      while (a != 0) {
        emitTExpr(st, a);
        a = changetype<AstNode>(a).next;
      }
      tU16(b, 0x2000); // movs r0, #0
      return;
    }
    if (node.resolvedIdx == -54) {
      // threadId() -> 0
      tU16(b, 0x2000); // movs r0, #0
      return;
    }
    if (node.resolvedIdx == -55) {
      // callIndirect1(fnPtr, arg0) -> r3 = fnPtr, r0 = arg0, blx r3
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      if (arg0 != 0) emitTExpr(st, arg0);
      else tU16(b, 0x2000); // movs r0, #0
      emitTPush(b, R0); // fnPtr
      if (arg1 != 0) emitTExpr(st, arg1);
      else tU16(b, 0x2000); // movs r0, #0
      emitTPop(b, R3); // r3 = fnPtr
      tU16(b, 0x4780 | (R3 << 3)); // blx r3
      return;
    }
    if (node.resolvedIdx == -56) {
      // callIndirectRange(fnPtr, lo, hi, ctx) -> r3 = fnPtr, r0 = lo, r1 = hi, r2 = ctx, blx r3
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let arg3: usize = arg2 != 0 ? changetype<AstNode>(arg2).next : 0;
      if (arg0 != 0) emitTExpr(st, arg0);
      else tU16(b, 0x2000);
      emitTPush(b, R0); // fnPtr
      if (arg1 != 0) emitTExpr(st, arg1);
      else tU16(b, 0x2000);
      emitTPush(b, R0); // lo
      if (arg2 != 0) emitTExpr(st, arg2);
      else tU16(b, 0x2000);
      emitTPush(b, R0); // hi
      if (arg3 != 0) emitTExpr(st, arg3);
      else tU16(b, 0x2000);
      tU16(b, 0x4600 | (R0 << 3) | R2); // mov r2, r0 (ctx)
      emitTPop(b, R1); // r1 = hi
      emitTPop(b, R0); // r0 = lo
      emitTPop(b, R3); // r3 = fnPtr
      tU16(b, 0x4780 | (R3 << 3)); // blx r3
      return;
    }
    if (node.resolvedIdx == -62) {
      tU32(b, 0xF3BF, 0x8F4F); // dsb sy
      return;
    }
    if (node.resolvedIdx == -65) {
      tU16(b, 0xB672); // cpsid i
      return;
    }
    if (node.resolvedIdx == -66) {
      tU16(b, 0xB662); // cpsie i
      return;
    }
    if (node.resolvedIdx == -67) {
      tU16(b, 0xBF30); // wfi
      return;
    }
    if (node.resolvedIdx == -76) {
      let off: i32 = tLen(b);
      emitTMovW(b, R0, 0);
      emitTMovT(b, R0, 0);
      st.fnAddrFixups = addTFixup(st.fnAddrFixups, off, node.intVal);
      return;
    }
    if (node.resolvedIdx == -77) {
      emitTExpr(st, node.firstChild);
      tU32(b, 0xF380, 0x8811); // msr basepri, r0
      return;
    }
    let nArgs: i32 = 0;
    let a: usize = node.firstChild;
    while (a != 0) {
      emitTExpr(st, a);
      emitTPush(b, R0);
      nArgs++;
      a = changetype<AstNode>(a).next;
    }
    if (nArgs <= 4) {
      let idx: i32 = nArgs - 1;
      while (idx >= 0) {
        emitTPop(b, R0 + idx);
        idx--;
      }
    } else {
      let i: i32 = 0;
      let half: i32 = nArgs >> 1;
      while (i < half) {
        let j: i32 = nArgs - 1 - i;
        tU16(b, 0x9800 | (i & 0xFF)); // ldr r0, [sp, #i*4]
        tU16(b, 0x9900 | (j & 0xFF)); // ldr r1, [sp, #j*4]
        tU16(b, 0x9000 | (j & 0xFF)); // str r0, [sp, #j*4]
        tU16(b, 0x9100 | (i & 0xFF)); // str r1, [sp, #i*4]
        i++;
      }
      tU16(b, 0xBC0F); // pop {r0, r1, r2, r3}
    }
    if (node.resolvedIdx >= 0) {
      let cOff: i32 = tLen(b);
      tU32(b, 0xF000, 0xD000); // bl placeholder
      st.callFixups = addTFixup(st.callFixups, cOff, node.resolvedIdx);
    }
    if (nArgs > 4) {
      let extraArgs: i32 = nArgs - 4;
      tU16(b, 0xB000 | (extraArgs & 0x7F)); // add sp, #(extraArgs * 4)
    }
    return;
  }
}

export function emitTStmt(st: TState, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let b: usize = st.buf;
  let node: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = node.kind;

  if (k == NK_LET) {
    if (node.right != 0) {
      emitTExpr(st, node.right);
      emitTStoreLocal(b, R0, node.resolvedIdx);
    }
    return;
  }
  if (k == NK_EXPR_STMT) {
    if (node.left != 0) emitTExpr(st, node.left);
    return;
  }
  if (k == NK_RETURN) {
    if (node.left != 0) emitTExpr(st, node.left);
    let j: i32 = tLen(b); tU32(b, 0xF000, 0x9000);
    st.epilogueFixups = addTFixup(st.epilogueFixups, j, 0);
    return;
  }
  if (k == NK_BLOCK) {
    let s: usize = node.firstChild;
    while (s != 0) { emitTStmt(st, s); s = changetype<AstNode>(s).next; }
    return;
  }
  if (k == NK_IF) {
    emitTExpr(st, node.left);
    tU16(b, 0x2800 | (R0 << 8));
    let jElse: i32 = tLen(b); tU32(b, 0xF000, 0x8000);
    emitTStmt(st, node.right);
    if (node.extra != 0) {
      let jEnd: i32 = tLen(b); tU32(b, 0xF000, 0x9000);
      tPatchCondBranch20(b, jElse, tLen(b), 0);
      emitTStmt(st, node.extra);
      tPatchBranch24(b, jEnd, tLen(b), 0);
    } else {
      tPatchCondBranch20(b, jElse, tLen(b), 0);
    }
    return;
  }
  if (k == NK_WHILE) {
    let oldBrk: usize = st.breakFixups;
    let oldCont: usize = st.continueFixups;
    st.breakFixups = 0; st.continueFixups = 0;
    let loopStart: i32 = tLen(b);
    emitTExpr(st, node.left);
    tU16(b, 0x2800 | (R0 << 8));
    let jExit: i32 = tLen(b); tU32(b, 0xF000, 0x8000);
    emitTStmt(st, node.right);
    let jBack: i32 = tLen(b); tU32(b, 0xF000, 0x9000);
    tPatchBranch24(b, jBack, loopStart, 0);
    let loopEnd: i32 = tLen(b);
    tPatchCondBranch20(b, jExit, loopEnd, 0);
    let bf: usize = st.breakFixups;
    while (bf != 0) { let fx: TFixup = changetype<TFixup>(bf); tPatchBranch24(b, fx.patchOffset, loopEnd, 0); bf = fx.next; }
    let cf: usize = st.continueFixups;
    while (cf != 0) { let fx: TFixup = changetype<TFixup>(cf); tPatchBranch24(b, fx.patchOffset, loopStart, 0); cf = fx.next; }
    st.breakFixups = oldBrk; st.continueFixups = oldCont;
    return;
  }
  if (k == NK_FOR) {
    let oldBrk: usize = st.breakFixups;
    let oldCont: usize = st.continueFixups;
    st.breakFixups = 0; st.continueFixups = 0;
    if (node.extra != 0) emitTStmt(st, node.extra);
    let loopStart: i32 = tLen(b);
    let jExit: i32 = -1;
    if (node.left != 0) {
      emitTExpr(st, node.left);
      tU16(b, 0x2800 | (R0 << 8));
      jExit = tLen(b); tU32(b, 0xF000, 0x8000);
    }
    if (node.firstChild != 0) emitTStmt(st, node.firstChild);
    let contTarget: i32 = tLen(b);
    if (node.right != 0) emitTExpr(st, node.right);
    let jBack: i32 = tLen(b); tU32(b, 0xF000, 0x9000);
    tPatchBranch24(b, jBack, loopStart, 0);
    let loopEnd: i32 = tLen(b);
    if (jExit >= 0) tPatchCondBranch20(b, jExit, loopEnd, 0);
    let bf: usize = st.breakFixups;
    while (bf != 0) { let fx: TFixup = changetype<TFixup>(bf); tPatchBranch24(b, fx.patchOffset, loopEnd, 0); bf = fx.next; }
    let cf: usize = st.continueFixups;
    while (cf != 0) { let fx: TFixup = changetype<TFixup>(cf); tPatchBranch24(b, fx.patchOffset, contTarget, 0); cf = fx.next; }
    st.breakFixups = oldBrk; st.continueFixups = oldCont;
    return;
  }
  if (k == NK_BREAK) {
    let j: i32 = tLen(b); tU32(b, 0xF000, 0x9000);
    st.breakFixups = addTFixup(st.breakFixups, j, 0);
    return;
  }
  if (k == NK_CONTINUE) {
    let j: i32 = tLen(b); tU32(b, 0xF000, 0x9000);
    st.continueFixups = addTFixup(st.continueFixups, j, 0);
    return;
  }
  if (k == NK_LABEL) {
    store<i32>(st.labelOffsets + ((node.resolvedIdx * 4) as usize), tLen(b));
    return;
  }
  if (k == NK_JUMP) {
    if (node.left != 0) {
      emitTExpr(st, node.left);
      tU16(b, 0x2800 | (R0 << 8));
      let jTrue: i32 = tLen(b); tU32(b, 0xF000, 0x8000);
      st.labelFixups = addTLabelFixup(st.labelFixups, jTrue, node.resolvedIdx, 1, 1);
      let jFalse: i32 = tLen(b); tU32(b, 0xF000, 0x9000);
      st.labelFixups = addTLabelFixup(st.labelFixups, jFalse, node.intVal, 0, 0);
    } else {
      let j: i32 = tLen(b); tU32(b, 0xF000, 0x9000);
      st.labelFixups = addTLabelFixup(st.labelFixups, j, node.resolvedIdx, 0, 0);
    }
    return;
  }
}

export function prepareThumbProgram(inPath: usize, inLen: i32): usize {
  return prepareProgram(inPath, inLen);
}

function countMaxLabelIdT(nodePtr: usize): i32 {
  if (nodePtr == 0) return 0;
  let n: AstNode = changetype<AstNode>(nodePtr);
  let mx: i32 = n.kind == NK_LABEL ? n.resolvedIdx : 0;
  let a: i32 = countMaxLabelIdT(n.left); if (a > mx) mx = a;
  let b: i32 = countMaxLabelIdT(n.right); if (b > mx) mx = b;
  let c: i32 = countMaxLabelIdT(n.extra); if (c > mx) mx = c;
  let ch: usize = n.firstChild;
  while (ch != 0) {
    let cm: i32 = countMaxLabelIdT(ch); if (cm > mx) mx = cm;
    ch = changetype<AstNode>(ch).next;
  }
  return mx;
}

export function createThumbState(progPtr: usize, b: usize): usize {
  let maxFnIdx: i32 = 0;
  let maxLabelIdx: i32 = 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let sd: AstNode = changetype<AstNode>(cur);
    if (sd.kind == NK_FN && (sd.op & 2) == 0) {
      if (sd.resolvedIdx > maxFnIdx) maxFnIdx = sd.resolvedIdx;
      let ml: i32 = countMaxLabelIdT(sd.right);
      if (ml > maxLabelIdx) maxLabelIdx = ml;
    }
    cur = sd.next;
  }
  let stPtr: usize = alloc(sizeof(TState));
  let st: TState = changetype<TState>(stPtr);
  st.buf = b;
  st.progPtr = progPtr;
  st.callFixups = 0;
  st.strFixups = 0;
  st.globalFixups = 0;
  st.bumpFixups = 0;
  st.fnAddrFixups = 0;
  st.systickFnIdx = -1;
  st.pendsvFnIdx = -1;
  st.curFnIsPendSvSwitch = 0;
  st.irqFnIndices = alloc(128 * 4);
  for (let ii: i32 = 0; ii < 128; ii++) {
    store<i32>(st.irqFnIndices + ((ii * 4) as usize), -1);
  }
  st.scratch = alloc(8);
  st.fnOffsets = alloc((maxFnIdx + 1) * 4 + 8);
  st.labelOffsets = alloc((maxLabelIdx + 1) * 4 + 8);
  return stPtr;
}

export function emitThumbGlobalInits(st: TState): void {
  let b: usize = st.buf;
  let cur: usize = changetype<AstNode>(st.progPtr).firstChild;
  while (cur != 0) {
    let gd: AstNode = changetype<AstNode>(cur);
    if (gd.kind == NK_GLOBAL_LET && gd.resolvedIdx >= 0 && gd.right != 0) {
      emitTExpr(st, gd.right);
      let off: i32 = tLen(b);
      emitTMovW(b, R1, 0);
      emitTMovT(b, R1, 0);
      st.globalFixups = addTFixup(st.globalFixups, off, gd.resolvedIdx);
      tU16(b, 0x6000 | (R1 << 3) | R0);
    }
    cur = gd.next;
  }
}

function emitTCbz(b: usize, reg: i32, isNz: i32): i32 {
  let off: i32 = tLen(b);
  let base: i32 = isNz != 0 ? 0xB900 : 0xB100;
  tU16(b, base | (reg & 7));
  return off;
}

function tPatchCbz(b: usize, off: i32, targetOff: i32, isNz: i32): void {
  let delta: i32 = targetOff - (off + 4);
  let iBit: i32 = (delta >> 6) & 1;
  let imm5: i32 = (delta >> 1) & 0x1F;
  let base: i32 = isNz != 0 ? 0xB900 : 0xB100;
  let reg: i32 = (load<u8>((changetype<Buf>(b).data as usize) + (off as usize)) as i32) & 7;
  tPatch16(b, off, base | (iBit << 9) | (imm5 << 3) | reg);
}

export function emitThumbFunctions(progPtr: usize, st: TState): i32 {
  let b: usize = st.buf;
  let mainIdx: i32 = -1;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      while ((tLen(b) & 3) != 0) tU16(b, 0xBF00); // nop align
      store<i32>(st.fnOffsets + ((d.resolvedIdx * 4) as usize), tLen(b));
      if (sliceEq(d.namePtr, d.nameLen, "main", 4)) mainIdx = d.resolvedIdx;
      let annPtr: usize = d.typeNode;
      while (annPtr != 0) {
        let ann: AstNode = changetype<AstNode>(annPtr);
        if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, "interrupt", 9)) {
          if (ann.intVal >= 2 && ann.intVal < 128) {
            store<i32>(st.irqFnIndices + ((ann.intVal * 4) as usize), d.resolvedIdx);
          }
          if (ann.intVal == 15) st.systickFnIdx = d.resolvedIdx;
          else if (ann.intVal == 14) st.pendsvFnIdx = d.resolvedIdx;
        }
        annPtr = ann.next;
      }
      if (sliceEq(d.namePtr, d.nameLen, "SysTick_Handler", 15)) {
        st.systickFnIdx = d.resolvedIdx;
        store<i32>(st.irqFnIndices + (15 * 4), d.resolvedIdx);
      }
      if (sliceEq(d.namePtr, d.nameLen, "PendSV_Handler", 14)) {
        st.pendsvFnIdx = d.resolvedIdx;
        store<i32>(st.irqFnIndices + (14 * 4), d.resolvedIdx);
      }

      st.curFnIsPendSvSwitch = (d.resolvedIdx == st.pendsvFnIdx && d.resolvedType != 0) ? 1 : 0;

      let frameSize: i32 = ((d.intVal + 2) * 4 + 7) & ~7;
      if (frameSize < 16) frameSize = 16;
      st.frameSize = frameSize;
      st.epilogueFixups = 0;
      st.labelFixups = 0;

      if (st.curFnIsPendSvSwitch != 0) {
        // PendSV context-switch prologue (runs on MSP):
        // mrs r0, psp; cbz r0, skipSave; tst lr, #0x10; it eq; vstmdb r0!, {s16-s31}; stmdb r0!, {r4-r11, lr}
        tU32(b, 0xF3EF, 0x8009); // mrs r0, psp
        let cbzSkip: i32 = emitTCbz(b, R0, 0);
        tU32(b, 0xF01E, 0x0F10); // tst lr, #0x10
        tU16(b, 0xBF08);         // it eq
        tU32(b, 0xED20, 0x8A10); // vstmdb r0!, {s16-s31}
        tU32(b, 0xE920, 0x4FF0); // stmdb r0!, {r4-r11, lr}
        tPatchCbz(b, cbzSkip, tLen(b), 0);
      }

      // Prologue: push {r7, lr}; sub.w sp, sp, r12 (via movw r12, frameSize); mov r7, sp
      tU16(b, 0xB580);
      emitTMovW(b, 12, frameSize);
      tU32(b, 0xEBAD, 0x0D0C);
      tU16(b, 0x466F); // mov r7, sp

      let p: usize = d.firstChild;
      let pIdx: i32 = 0;
      while (p != 0) {
        let pn: AstNode = changetype<AstNode>(p);
        if (pIdx < 4) {
          emitTStoreLocal(b, R0 + pIdx, pn.resolvedIdx);
        } else {
          let argOff: i32 = frameSize + 8 + (pIdx - 4) * 4;
          if (argOff < 4096) {
            tU32(b, 0xF8D7, (R0 << 12) | argOff);
          } else {
            emitTMovImm32(b, R3, argOff);
            tU16(b, 0x1800 | (R3 << 6) | (R7 << 3) | R3);
            tU16(b, 0x6800 | (R3 << 3) | R0);
          }
          emitTStoreLocal(b, R0, pn.resolvedIdx);
        }
        pIdx++;
        p = pn.next;
      }

      emitTStmt(st, d.right);

      let epiOff: i32 = tLen(b);
      let ef: usize = st.epilogueFixups;
      while (ef != 0) {
        let fx: TFixup = changetype<TFixup>(ef);
        tPatchBranch24(b, fx.patchOffset, epiOff, 0);
        ef = fx.next;
      }

      let lf: usize = st.labelFixups;
      while (lf != 0) {
        let lfx: TFixup = changetype<TFixup>(lf);
        let tOff: i32 = load<i32>(st.labelOffsets + ((lfx.targetIdx * 4) as usize));
        if (lfx.isCond != 0) tPatchCondBranch20(b, lfx.patchOffset, tOff, lfx.condCode);
        else tPatchBranch24(b, lfx.patchOffset, tOff, 0);
        lf = lfx.next;
      }

      if (st.curFnIsPendSvSwitch != 0) {
        // PendSV context-switch epilogue (nextPsp in r0):
        // Restore MSP frame keeping r0 & lr intact
        tU16(b, 0x46BD);         // mov sp, r7
        emitTMovW(b, 12, frameSize);
        tU16(b, 0x44E5);         // add sp, r12
        tU32(b, 0xE8BD, 0x4080); // pop.w {r7, lr}

        let cbzRetMsp: i32 = emitTCbz(b, R0, 0);
        // If switching away from MSP (current PSP == 0), save MSP callee-saved regs + EXC_RETURN on MSP
        tU32(b, 0xF3EF, 0x8109); // mrs r1, psp
        let cbnzLoadPsp: i32 = emitTCbz(b, R1, 1);
        tU32(b, 0xF01E, 0x0F10); // tst lr, #0x10
        tU16(b, 0xBF08);         // it eq
        tU32(b, 0xED2D, 0x8A10); // vstmdb sp!, {s16-s31}
        tU32(b, 0xE92D, 0x4FF0); // stmdb sp!, {r4-r11, lr}
        tPatchCbz(b, cbnzLoadPsp, tLen(b), 1);

        // Restore target thread from r0 (nextPsp)
        tU32(b, 0xE8B0, 0x4FF0); // ldmia r0!, {r4-r11, lr}
        tU32(b, 0xF01E, 0x0F10); // tst lr, #0x10
        tU16(b, 0xBF08);         // it eq
        tU32(b, 0xECB0, 0x8A10); // vldmia r0!, {s16-s31}
        tU32(b, 0xF380, 0x8809); // msr psp, r0
        let bDone: i32 = tLen(b);
        tU16(b, 0xE000);         // b.n doBxLr

        // retMsp: if switching back from PSP to MSP (PSP != 0), restore MSP callee-saved regs + EXC_RETURN & clear PSP
        tPatchCbz(b, cbzRetMsp, tLen(b), 0);
        tU32(b, 0xF3EF, 0x8109); // mrs r1, psp
        let cbzBx: i32 = emitTCbz(b, R1, 0);
        tU32(b, 0xE8BD, 0x4FF0); // ldmia sp!, {r4-r11, lr}
        tU32(b, 0xF01E, 0x0F10); // tst lr, #0x10
        tU16(b, 0xBF08);         // it eq
        tU32(b, 0xECBD, 0x8A10); // vldmia sp!, {s16-s31}
        tU32(b, 0xF380, 0x8809); // msr psp, r0 (0)

        let doBxLr: i32 = tLen(b);
        let bDelta: i32 = (doBxLr - (bDone + 4)) >> 1;
        tPatch16(b, bDone, 0xE000 | (bDelta & 0x7FF));
        tPatchCbz(b, cbzBx, doBxLr, 0);
        tU16(b, 0x4770);         // bx lr
      } else {
        // Epilogue: mov sp, r7; add sp, r12 (via movw r12, frameSize); pop {r7, pc}
        tU16(b, 0x46BD);
        emitTMovW(b, 12, frameSize);
        tU16(b, 0x44E5);
        tU16(b, 0xBD80);
      }
    }
    cur = d.next;
  }
  return mainIdx;
}

export function patchThumbFixups(
  b: usize,
  st: TState,
  startCallPatch: i32,
  mainIdx: i32,
  flashBaseAddr: i32,
  sramBumpAddr: i32,
  sramGlobalsBase: i32
): void {
  if (mainIdx >= 0 && startCallPatch >= 0) {
    let mainOff: i32 = load<i32>(st.fnOffsets + ((mainIdx * 4) as usize));
    tPatchBranch24(b, startCallPatch, mainOff, 1);
  }
  let cf: usize = st.callFixups;
  while (cf != 0) {
    let fx: TFixup = changetype<TFixup>(cf);
    let targetOff: i32 = load<i32>(st.fnOffsets + ((fx.targetIdx * 4) as usize));
    tPatchBranch24(b, fx.patchOffset, targetOff, 1);
    cf = fx.next;
  }
  let sf: usize = st.strFixups;
  while (sf != 0) {
    let fx: TFixup = changetype<TFixup>(sf);
    while ((tLen(b) & 3) != 0) tByte(b, 0);
    let strOff: i32 = tLen(b);
    for (let i: i32 = 0; i < fx.len; i++) {
      let c: i32 = load<u8>(fx.ptr + (i as usize)) as i32;
      if (c == 92 && i + 1 < fx.len) {
        let nxt: i32 = load<u8>(fx.ptr + ((i + 1) as usize)) as i32;
        if (nxt == 110) { tByte(b, 10); i++; continue; }
      }
      tByte(b, c);
    }
    tByte(b, 0);
    tPatchMovImm32(b, fx.patchOffset, flashBaseAddr + strOff, R0);
    sf = fx.next;
  }
  let bf: usize = st.bumpFixups;
  while (bf != 0) {
    let fx: TFixup = changetype<TFixup>(bf);
    tPatchMovImm32(b, fx.patchOffset, sramBumpAddr, R1);
    bf = fx.next;
  }
  let gf: usize = st.globalFixups;
  while (gf != 0) {
    let fx: TFixup = changetype<TFixup>(gf);
    tPatchMovImm32(b, fx.patchOffset, sramGlobalsBase + fx.targetIdx * 4, R1);
    gf = fx.next;
  }
  let faf: usize = st.fnAddrFixups;
  while (faf != 0) {
    let fx: TFixup = changetype<TFixup>(faf);
    let targetOff: i32 = load<i32>(st.fnOffsets + ((fx.targetIdx * 4) as usize));
    tPatchMovImm32(b, fx.patchOffset, (flashBaseAddr + targetOff) | 1, R0);
    faf = fx.next;
  }
}
