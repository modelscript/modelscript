// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure ModelScript 6502 code generator (Zero-Page ABI + full AST lowering).
import { alloc, sliceEq } from "../../stage0/arena";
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
import {
  isPtrType,
  ptrElemType,
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
} from "../../stage0/checker";
import { prepareProgramMode } from "../../src/pipeline";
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
import {
  addMFixup,
  addMStrFixup,
  BR_BEQ,
  BR_BNE,
  BR_BPL,
  mAddZp16Imm,
  mAndImm,
  mAndZp,
  mBranch,
  mByte,
  mClc,
  mCmpImm,
  mEorImm,
  mEorZp,
  mIny,
  mJmpAbs,
  mJmpInd,
  mJsrAbs,
  mLdaAbs,
  mLdaImm,
  mLdaIndY,
  mLdaZp,
  mLdyImm,
  mLen,
  mLongBranch,
  mMovImm16,
  mMovImm32,
  mMovZp16,
  mMovZp32,
  mOraImm,
  mOraZp,
  MosFixup,
  mPatchByte,
  mPatchRel8,
  mPatchU16,
  mPha,
  mPla,
  mPop16,
  mPop32,
  mPush16,
  mPush32,
  mRti,
  mRts,
  mSec,
  mStaAbs,
  mStaIndY,
  mStaZp,
  mSubZp16Imm,
  mTax,
  mTay,
  mTxa,
  mTya,
  ZP_OFF_FP,
  ZP_OFF_PTR0,
  ZP_OFF_PTR1,
  ZP_OFF_R0,
  ZP_OFF_R1,
  ZP_OFF_SP,
} from "./asm";
import { MosRuntime } from "./runtime";
import { MOS_PRESET_NES, Mos6502Target } from "./target";
import { ssaLowerAstFn } from "../../src/ir/ssa-lower";
import { ssaRunScalarOptPasses } from "../../src/ir/ssa-opt";
import { emitSsaFn6502 } from "./ssa-emit";

export struct MosState {
  buf: usize;
  progPtr: usize;
  tgt: usize;       // Mos6502Target
  rt: usize;        // MosRuntime
  zpBase: i32;
  org: i32;
  jmpIndOff: i32;   // offset of `JMP (PTR0)` trampoline
  fnOffsets: usize;
  labelOffsets: usize;
  callFixups: usize;
  fnAddrFixups: usize;
  strFixups: usize;
  globalFixups: usize;
  epilogueFixups: usize;
  breakFixups: usize;
  continueFixups: usize;
  labelFixups: usize;
  localBytes: i32;
  curParamCount: i32;
  nmiFnIdx: i32;
  irqFnIdx: i32;
  targetMode: i32;
}

export function prepare6502ProgramMode(inPath: usize, inLen: i32, strictMem: bool, safeMem: bool): usize {
  return prepareProgramMode(inPath, inLen, strictMem, safeMem);
}

function isUnsignedTy(ty: i32): bool {
  return ty == TY_U8 || ty == TY_U16 || ty == TY_U32 || ty == TY_USIZE || ty == TY_BOOL || isPtrType(ty);
}

function countMaxLabelId6502(nodePtr: usize): i32 {
  if (nodePtr == 0) return 0;
  let n: AstNode = changetype<AstNode>(nodePtr);
  let mx: i32 = n.kind == NK_LABEL ? n.resolvedIdx : 0;
  let a: i32 = countMaxLabelId6502(n.left); if (a > mx) mx = a;
  let b: i32 = countMaxLabelId6502(n.right); if (b > mx) mx = b;
  let c: i32 = countMaxLabelId6502(n.extra); if (c > mx) mx = c;
  let ch: usize = n.firstChild;
  while (ch != 0) {
    let cm: i32 = countMaxLabelId6502(ch); if (cm > mx) mx = cm;
    ch = changetype<AstNode>(ch).next;
  }
  return mx;
}

export function create6502State(progPtr: usize, b: usize, tgtPtr: usize, rtPtr: usize): usize {
  let maxFnIdx: i32 = 0;
  let maxLabelIdx: i32 = 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let sd: AstNode = changetype<AstNode>(cur);
    if (sd.kind == NK_FN && (sd.op & 2) == 0) {
      if (sd.resolvedIdx > maxFnIdx) maxFnIdx = sd.resolvedIdx;
      let ml: i32 = countMaxLabelId6502(sd.right);
      if (ml > maxLabelIdx) maxLabelIdx = ml;
    }
    cur = sd.next;
  }
  let tgt: Mos6502Target = changetype<Mos6502Target>(tgtPtr);
  let stPtr: usize = alloc(sizeof(MosState));
  let st: MosState = changetype<MosState>(stPtr);
  st.buf = b;
  st.progPtr = progPtr;
  st.tgt = tgtPtr;
  st.rt = rtPtr;
  st.zpBase = tgt.zpBase;
  st.org = tgt.org;
  st.jmpIndOff = -1;
  st.nmiFnIdx = -1;
  st.irqFnIdx = -1;
  st.targetMode = tgt.preset == MOS_PRESET_NES ? 4 : 5;
  st.fnOffsets = alloc((maxFnIdx + 1) * 4 + 8);
  st.labelOffsets = alloc((maxLabelIdx + 1) * 4 + 8);
  return stPtr;
}

function zpSp(st: MosState): i32 { return st.zpBase + ZP_OFF_SP; }
function zpFp(st: MosState): i32 { return st.zpBase + ZP_OFF_FP; }
function zpR0(st: MosState): i32 { return st.zpBase + ZP_OFF_R0; }
function zpR1(st: MosState): i32 { return st.zpBase + ZP_OFF_R1; }
function zpPtr0(st: MosState): i32 { return st.zpBase + ZP_OFF_PTR0; }
function zpPtr1(st: MosState): i32 { return st.zpBase + ZP_OFF_PTR1; }

function localFrameOffset(st: MosState, idx: i32): i32 {
  if (idx < st.curParamCount) {
    return st.localBytes + 2 + idx * 4;
  }
  return idx * 4;
}

function emitLoadLocal(st: MosState, idx: i32): void {
  let b: usize = st.buf;
  let r0: i32 = zpR0(st);
  let fp: i32 = zpFp(st);
  let ptr0: i32 = zpPtr0(st);
  let off: i32 = localFrameOffset(st, idx);
  if (off <= 252) {
    mLdyImm(b, off);
    for (let i: i32 = 0; i < 4; i++) {
      mLdaIndY(b, fp);
      mStaZp(b, r0 + i);
      if (i < 3) mIny(b);
    }
  } else {
    mMovZp16(b, ptr0, fp);
    mAddZp16Imm(b, ptr0, off);
    mLdyImm(b, 0);
    for (let i: i32 = 0; i < 4; i++) {
      mLdaIndY(b, ptr0);
      mStaZp(b, r0 + i);
      if (i < 3) mIny(b);
    }
  }
}

function emitStoreLocal(st: MosState, idx: i32): void {
  let b: usize = st.buf;
  let r0: i32 = zpR0(st);
  let fp: i32 = zpFp(st);
  let ptr0: i32 = zpPtr0(st);
  let off: i32 = localFrameOffset(st, idx);
  if (off <= 252) {
    mLdyImm(b, off);
    for (let i: i32 = 0; i < 4; i++) {
      mLdaZp(b, r0 + i);
      mStaIndY(b, fp);
      if (i < 3) mIny(b);
    }
  } else {
    mMovZp16(b, ptr0, fp);
    mAddZp16Imm(b, ptr0, off);
    mLdyImm(b, 0);
    for (let i: i32 = 0; i < 4; i++) {
      mLdaZp(b, r0 + i);
      mStaIndY(b, ptr0);
      if (i < 3) mIny(b);
    }
  }
}

function emitLoadSlot(st: MosState, idx: i32): void {
  let b: usize = st.buf;
  let r0: i32 = zpR0(st);
  if (idx < 0) {
    let gIdx: i32 = -(idx + 1);
    for (let i: i32 = 0; i < 4; i++) {
      mByte(b, 0xAD); // LDA abs
      let pOff: i32 = mLen(b);
      mByte(b, 0); mByte(b, 0);
      st.globalFixups = addMFixup(st.globalFixups, pOff, gIdx, i, 0);
      mStaZp(b, r0 + i);
    }
    return;
  }
  emitLoadLocal(st, idx);
}

function emitStoreSlot(st: MosState, idx: i32): void {
  let b: usize = st.buf;
  let r0: i32 = zpR0(st);
  if (idx < 0) {
    let gIdx: i32 = -(idx + 1);
    for (let i: i32 = 0; i < 4; i++) {
      mLdaZp(b, r0 + i);
      mByte(b, 0x8D); // STA abs
      let pOff: i32 = mLen(b);
      mByte(b, 0); mByte(b, 0);
      st.globalFixups = addMFixup(st.globalFixups, pOff, gIdx, i, 0);
    }
    return;
  }
  emitStoreLocal(st, idx);
}

// Load 1/2/4 bytes from [PTR0] into R0
function emitLoadFromPtr0(st: MosState, ty: i32): void {
  let b: usize = st.buf;
  let r0: i32 = zpR0(st);
  let ptr0: i32 = zpPtr0(st);
  mLdyImm(b, 0);
  if (ty == TY_U8 || ty == TY_BOOL) {
    mLdaIndY(b, ptr0);
    mStaZp(b, r0 + 0);
    mLdaImm(b, 0);
    mStaZp(b, r0 + 1);
    mStaZp(b, r0 + 2);
    mStaZp(b, r0 + 3);
  } else if (ty == TY_I8) {
    mLdaIndY(b, ptr0);
    mStaZp(b, r0 + 0);
    let pos: i32 = mBranch(b, BR_BPL, 0);
    mLdaImm(b, 0xFF);
    let done: i32 = mBranch(b, BR_BNE, 0);
    mPatchRel8(b, pos, mLen(b));
    mLdaImm(b, 0);
    mPatchRel8(b, done, mLen(b));
    mStaZp(b, r0 + 1);
    mStaZp(b, r0 + 2);
    mStaZp(b, r0 + 3);
  } else if (ty == TY_U16 || ty == TY_USIZE || isPtrType(ty)) {
    mLdaIndY(b, ptr0); mStaZp(b, r0 + 0);
    mIny(b);
    mLdaIndY(b, ptr0); mStaZp(b, r0 + 1);
    mLdaImm(b, 0);
    mStaZp(b, r0 + 2);
    mStaZp(b, r0 + 3);
  } else if (ty == TY_I16) {
    mLdaIndY(b, ptr0); mStaZp(b, r0 + 0);
    mIny(b);
    mLdaIndY(b, ptr0); mStaZp(b, r0 + 1);
    let pos: i32 = mBranch(b, BR_BPL, 0);
    mLdaImm(b, 0xFF);
    let done: i32 = mBranch(b, BR_BNE, 0);
    mPatchRel8(b, pos, mLen(b));
    mLdaImm(b, 0);
    mPatchRel8(b, done, mLen(b));
    mStaZp(b, r0 + 2);
    mStaZp(b, r0 + 3);
  } else {
    for (let i: i32 = 0; i < 4; i++) {
      mLdaIndY(b, ptr0);
      mStaZp(b, r0 + i);
      if (i < 3) mIny(b);
    }
  }
}

// Store 1/2/4 bytes from R0 into [PTR0]
function emitStoreToPtr0(st: MosState, ty: i32): void {
  let b: usize = st.buf;
  let r0: i32 = zpR0(st);
  let ptr0: i32 = zpPtr0(st);
  mLdyImm(b, 0);
  if (ty == TY_U8 || ty == TY_I8 || ty == TY_BOOL) {
    mLdaZp(b, r0 + 0);
    mStaIndY(b, ptr0);
  } else if (ty == TY_U16 || ty == TY_I16 || ty == TY_USIZE || isPtrType(ty)) {
    mLdaZp(b, r0 + 0); mStaIndY(b, ptr0);
    mIny(b);
    mLdaZp(b, r0 + 1); mStaIndY(b, ptr0);
  } else {
    for (let i: i32 = 0; i < 4; i++) {
      mLdaZp(b, r0 + i);
      mStaIndY(b, ptr0);
      if (i < 3) mIny(b);
    }
  }
}

// Test if R0 != 0 -> sets Z flag (BEQ = zero, BNE = non-zero)
function emitTestR0Zero(st: MosState): void {
  let b: usize = st.buf;
  let r0: i32 = zpR0(st);
  mLdaZp(b, r0 + 0);
  mOraZp(b, r0 + 1);
  mOraZp(b, r0 + 2);
  mOraZp(b, r0 + 3);
}

function findFnDecl(progPtr: usize, fnIdx: i32): usize {
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && d.resolvedIdx == fnIdx) return cur;
    cur = d.next;
  }
  return 0;
}

function isNamedBuiltin(progPtr: usize, callNode: AstNode, namePtr: ptr<u8>, nameLen: i32): bool {
  if (callNode.left != 0) {
    let callee: AstNode = changetype<AstNode>(callNode.left);
    if (callee.kind == NK_IDENT && sliceEq(callee.namePtr, callee.nameLen, namePtr as usize, nameLen)) {
      return true;
    }
  }
  if (callNode.resolvedIdx >= 0) {
    let fnPtr: usize = findFnDecl(progPtr, callNode.resolvedIdx);
    if (fnPtr != 0) {
      let fnNode: AstNode = changetype<AstNode>(fnPtr);
      if ((fnNode.op & 2) != 0 && sliceEq(fnNode.namePtr, fnNode.nameLen, namePtr as usize, nameLen)) {
        return true;
      }
    }
  }
  return false;
}

function emitMosExpr(st: MosState, exprPtr: usize): void {
  if (exprPtr == 0) return;
  let node: AstNode = changetype<AstNode>(exprPtr);
  let b: usize = st.buf;
  let rt: MosRuntime = changetype<MosRuntime>(st.rt);
  let sp: i32 = zpSp(st);
  let r0: i32 = zpR0(st);
  let r1: i32 = zpR1(st);
  let ptr0: i32 = zpPtr0(st);
  let k: i32 = node.kind;

  if (k == NK_INT || k == NK_BOOL) {
    mMovImm32(b, r0, node.intVal as i32);
    return;
  }
  if (k == NK_FLOAT) {
    let scratch: usize = alloc(4);
    store<f32>(scratch, node.floatVal as f32);
    mMovImm32(b, r0, load<i32>(scratch));
    return;
  }
  if (k == NK_STR) {
    mByte(b, 0xA9); // LDA #lo
    let loOff: i32 = mLen(b);
    mByte(b, 0);
    mStaZp(b, r0 + 0);
    mByte(b, 0xA9); // LDA #hi
    let hiOff: i32 = mLen(b);
    mByte(b, 0);
    mStaZp(b, r0 + 1);
    mLdaImm(b, 0);
    mStaZp(b, r0 + 2);
    mStaZp(b, r0 + 3);
    // Pair lo8 & hi8 fixup: loOff has kind=2, hiOff has kind=3 (linked via strFixups)
    st.strFixups = addMStrFixup(st.strFixups, loOff, node.namePtr, node.nameLen, 2);
    st.strFixups = addMStrFixup(st.strFixups, hiOff, node.namePtr, node.nameLen, 3);
    return;
  }
  if (k == NK_IDENT) {
    emitLoadSlot(st, node.resolvedIdx);
    return;
  }
  if (k == NK_CAST) {
    emitMosExpr(st, node.left);
    let dst: i32 = node.resolvedType;
    if (dst == TY_U8 || dst == TY_BOOL) {
      mLdaImm(b, 0);
      mStaZp(b, r0 + 1); mStaZp(b, r0 + 2); mStaZp(b, r0 + 3);
    } else if (dst == TY_I8) {
      mLdaZp(b, r0 + 0);
      let pos: i32 = mBranch(b, BR_BPL, 0);
      mLdaImm(b, 0xFF);
      let done: i32 = mBranch(b, BR_BNE, 0);
      mPatchRel8(b, pos, mLen(b));
      mLdaImm(b, 0);
      mPatchRel8(b, done, mLen(b));
      mStaZp(b, r0 + 1); mStaZp(b, r0 + 2); mStaZp(b, r0 + 3);
    } else if (dst == TY_U16 || dst == TY_USIZE || isPtrType(dst)) {
      mLdaImm(b, 0);
      mStaZp(b, r0 + 2); mStaZp(b, r0 + 3);
    } else if (dst == TY_I16) {
      mLdaZp(b, r0 + 1);
      let pos: i32 = mBranch(b, BR_BPL, 0);
      mLdaImm(b, 0xFF);
      let done: i32 = mBranch(b, BR_BNE, 0);
      mPatchRel8(b, pos, mLen(b));
      mLdaImm(b, 0);
      mPatchRel8(b, done, mLen(b));
      mStaZp(b, r0 + 2); mStaZp(b, r0 + 3);
    }
    return;
  }
  if (k == NK_UNARY) {
    if (node.op == TK_AMP) {
      let inner: AstNode = changetype<AstNode>(node.left);
      if (inner.kind == NK_IDENT) {
        if (inner.resolvedIdx < 0) {
          let gIdx: i32 = -(inner.resolvedIdx + 1);
          mByte(b, 0xA9);
          let loOff: i32 = mLen(b);
          mByte(b, 0);
          mStaZp(b, r0 + 0);
          mByte(b, 0xA9);
          let hiOff: i32 = mLen(b);
          mByte(b, 0);
          mStaZp(b, r0 + 1);
          mLdaImm(b, 0); mStaZp(b, r0 + 2); mStaZp(b, r0 + 3);
          st.globalFixups = addMFixup(st.globalFixups, loOff, gIdx, 0, 2);
          st.globalFixups = addMFixup(st.globalFixups, hiOff, gIdx, 0, 3);
          return;
        }
        let off: i32 = localFrameOffset(st, inner.resolvedIdx);
        mMovZp16(b, r0, zpFp(st));
        mAddZp16Imm(b, r0, off);
        mLdaImm(b, 0); mStaZp(b, r0 + 2); mStaZp(b, r0 + 3);
        return;
      }
      if (inner.kind == NK_INDEX) {
        let elemSize: i32 = inner.resolvedIdx > 0 ? inner.resolvedIdx : 4;
        emitMosExpr(st, inner.left);
        mPush32(b, sp, r0);
        emitMosExpr(st, inner.right);
        if (elemSize > 1) {
          mMovZp32(b, r1, r0);
          mMovImm32(b, r0, elemSize);
          mJsrAbs(b, st.org + rt.offMul32);
        }
        mPop32(b, sp, r1);
        mJsrAbs(b, st.org + rt.offAdd32);
        return;
      }
      if (inner.kind == NK_MEMBER || inner.kind == NK_PROP) {
        emitMosExpr(st, inner.left);
        if (inner.resolvedIdx != 0) mAddZp16Imm(b, r0, inner.resolvedIdx);
        return;
      }
    }
    emitMosExpr(st, node.left);
    if (node.op == TK_MINUS) {
      mJsrAbs(b, st.org + rt.offNeg32);
    } else if (node.op == TK_BANG) {
      emitTestR0Zero(st);
      let isZero: i32 = mBranch(b, BR_BEQ, 0);
      mMovImm32(b, r0, 0);
      let done: i32 = mBranch(b, BR_BEQ, 0);
      mPatchRel8(b, isZero, mLen(b));
      mMovImm32(b, r0, 1);
      mPatchRel8(b, done, mLen(b));
    } else if (node.op == TK_TILDE) {
      for (let i: i32 = 0; i < 4; i++) {
        mLdaZp(b, r0 + i);
        mEorImm(b, 0xFF);
        mStaZp(b, r0 + i);
      }
    } else if (node.op == TK_STAR) {
      mMovZp16(b, ptr0, r0);
      emitLoadFromPtr0(st, node.resolvedType);
    }
    return;
  }
  if (k == NK_BINARY) {
    let op: i32 = node.op;
    if (op == TK_ANDAND) {
      emitMosExpr(st, node.left);
      emitTestR0Zero(st);
      let jFalse: i32 = mLongBranch(b, BR_BEQ, 0);
      emitMosExpr(st, node.right);
      emitTestR0Zero(st);
      let jFalse2: i32 = mLongBranch(b, BR_BEQ, 0);
      mMovImm32(b, r0, 1);
      let jEnd: i32 = mJmpAbs(b, 0);
      let falseOff: i32 = mLen(b);
      mPatchU16(b, jFalse, st.org + falseOff);
      mPatchU16(b, jFalse2, st.org + falseOff);
      mMovImm32(b, r0, 0);
      mPatchU16(b, jEnd, st.org + mLen(b));
      return;
    }
    if (op == TK_OROR) {
      emitMosExpr(st, node.left);
      emitTestR0Zero(st);
      let jTrue: i32 = mLongBranch(b, BR_BNE, 0);
      emitMosExpr(st, node.right);
      emitTestR0Zero(st);
      let jTrue2: i32 = mLongBranch(b, BR_BNE, 0);
      mMovImm32(b, r0, 0);
      let jEnd: i32 = mJmpAbs(b, 0);
      let trueOff: i32 = mLen(b);
      mPatchU16(b, jTrue, st.org + trueOff);
      mPatchU16(b, jTrue2, st.org + trueOff);
      mMovImm32(b, r0, 1);
      mPatchU16(b, jEnd, st.org + mLen(b));
      return;
    }
    emitMosExpr(st, node.left);
    mPush32(b, sp, r0);
    emitMosExpr(st, node.right);
    mPop32(b, sp, r1); // R1 = left, R0 = right
    let isUns: bool = node.left != 0 && isUnsignedTy(changetype<AstNode>(node.left).resolvedType);
    if (op == TK_PLUS) { mJsrAbs(b, st.org + rt.offAdd32); }
    else if (op == TK_MINUS) { mJsrAbs(b, st.org + rt.offSub32); }
    else if (op == TK_STAR) { mJsrAbs(b, st.org + rt.offMul32); }
    else if (op == TK_SLASH) { mJsrAbs(b, st.org + (isUns ? rt.offUdiv32 : rt.offSdiv32)); }
    else if (op == TK_PERCENT) { mJsrAbs(b, st.org + (isUns ? rt.offUmod32 : rt.offSmod32)); }
    else if (op == TK_SHL) { mJsrAbs(b, st.org + rt.offShl32); }
    else if (op == TK_SHR) { mJsrAbs(b, st.org + (isUns ? rt.offShr32U : rt.offShr32S)); }
    else if (op == TK_AMP) {
      for (let i: i32 = 0; i < 4; i++) { mLdaZp(b, r1 + i); mAndZp(b, r0 + i); mStaZp(b, r0 + i); }
    } else if (op == TK_PIPE) {
      for (let i: i32 = 0; i < 4; i++) { mLdaZp(b, r1 + i); mOraZp(b, r0 + i); mStaZp(b, r0 + i); }
    } else if (op == TK_CARET) {
      for (let i: i32 = 0; i < 4; i++) { mLdaZp(b, r1 + i); mEorZp(b, r0 + i); mStaZp(b, r0 + i); }
    } else if (op == TK_EQEQ) { mJsrAbs(b, st.org + rt.offEq32); }
    else if (op == TK_NEQ) { mJsrAbs(b, st.org + rt.offNeq32); }
    else if (op == TK_LT) { mJsrAbs(b, st.org + (isUns ? rt.offLt32U : rt.offLt32S)); }
    else if (op == TK_GTE) {
      // R1 >= R0 <=> !(R1 < R0)
      mJsrAbs(b, st.org + (isUns ? rt.offLt32U : rt.offLt32S));
      mLdaZp(b, r0); mEorImm(b, 1); mStaZp(b, r0);
    }
    if (op == TK_GT || op == TK_LTE) {
      // Swap R0 and R1 via A/X? Even simpler: swap 4 bytes using stack or TMP0
      let t0: i32 = st.zpBase + 0x16;
      mMovZp32(b, t0, r0);
      mMovZp32(b, r0, r1);
      mMovZp32(b, r1, t0);
      mJsrAbs(b, st.org + (isUns ? rt.offLt32U : rt.offLt32S));
      if (op == TK_LTE) {
        // !(R0 < R1) <=> R1 <= R0
        mLdaZp(b, r0); mEorImm(b, 1); mStaZp(b, r0);
      }
    }
    return;
  }
  if (k == NK_TERNARY) {
    emitMosExpr(st, node.left);
    emitTestR0Zero(st);
    let jFalse: i32 = mLongBranch(b, BR_BEQ, 0);
    emitMosExpr(st, node.right);
    let jEnd: i32 = mJmpAbs(b, 0);
    mPatchU16(b, jFalse, st.org + mLen(b));
    emitMosExpr(st, node.extra);
    mPatchU16(b, jEnd, st.org + mLen(b));
    return;
  }
  if (k == NK_RECORD_LIT) {
    let sz: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 16;
    mMovImm32(b, r0, sz);
    mJsrAbs(b, st.org + rt.offAlloc);
    mPush32(b, sp, r0);
    let propPtr: usize = node.firstChild;
    while (propPtr != 0) {
      let prop: AstNode = changetype<AstNode>(propPtr);
      if (prop.kind == NK_PROP && prop.right != 0) {
        emitMosExpr(st, prop.right);
        // Peek base ptr from [SP] into PTR0
        mLdyImm(b, 0); mLdaIndY(b, sp); mStaZp(b, ptr0 + 0);
        mIny(b); mLdaIndY(b, sp); mStaZp(b, ptr0 + 1);
        if (prop.resolvedIdx != 0) mAddZp16Imm(b, ptr0, prop.resolvedIdx);
        emitStoreToPtr0(st, prop.resolvedType);
      }
      propPtr = prop.next;
    }
    mPop32(b, sp, r0);
    return;
  }
  if (k == NK_ARRAY_LIT) {
    let count: i32 = 0;
    let cur: usize = node.firstChild;
    while (cur != 0) { count++; cur = changetype<AstNode>(cur).next; }
    let elemSize: i32 = 4;
    let totalBytes: i32 = count * elemSize;
    if (totalBytes < 4) totalBytes = 4;
    mMovImm32(b, r0, totalBytes);
    mJsrAbs(b, st.org + rt.offAlloc);
    mPush32(b, sp, r0);
    let idx: i32 = 0;
    cur = node.firstChild;
    while (cur != 0) {
      let elem: AstNode = changetype<AstNode>(cur);
      emitMosExpr(st, cur);
      mLdyImm(b, 0); mLdaIndY(b, sp); mStaZp(b, ptr0 + 0);
      mIny(b); mLdaIndY(b, sp); mStaZp(b, ptr0 + 1);
      if (idx > 0) mAddZp16Imm(b, ptr0, idx * elemSize);
      emitStoreToPtr0(st, TY_I32);
      idx++;
      cur = elem.next;
    }
    mPop32(b, sp, r0);
    return;
  }
  if (k == NK_MEMBER || k == NK_PROP) {
    emitMosExpr(st, node.left);
    mMovZp16(b, ptr0, r0);
    if (node.resolvedIdx != 0) mAddZp16Imm(b, ptr0, node.resolvedIdx);
    emitLoadFromPtr0(st, node.resolvedType);
    return;
  }
  if (k == NK_INDEX) {
    let elemSize: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 4;
    emitMosExpr(st, node.left);
    mPush32(b, sp, r0);
    emitMosExpr(st, node.right);
    if (elemSize > 1) {
      mMovZp32(b, r1, r0);
      mMovImm32(b, r0, elemSize);
      mJsrAbs(b, st.org + rt.offMul32);
    }
    mPop32(b, sp, r1);
    mJsrAbs(b, st.org + rt.offAdd32);
    mMovZp16(b, ptr0, r0);
    emitLoadFromPtr0(st, node.resolvedType);
    return;
  }
  if (k == NK_ASSIGN) {
    let lhs: AstNode = changetype<AstNode>(node.left);
    if (lhs.kind == NK_IDENT) {
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        emitMosExpr(st, node.right);
        mPush32(b, sp, r0);
        emitLoadSlot(st, lhs.resolvedIdx);
        mMovZp32(b, r1, r0);
        mPop32(b, sp, r0);
        mJsrAbs(b, st.org + (node.op == TK_PLUSEQ ? rt.offAdd32 : rt.offSub32));
      } else {
        emitMosExpr(st, node.right);
      }
      emitStoreSlot(st, lhs.resolvedIdx);
    } else if (lhs.kind == NK_MEMBER || lhs.kind == NK_PROP) {
      emitMosExpr(st, lhs.left);
      if (lhs.resolvedIdx != 0) mAddZp16Imm(b, r0, lhs.resolvedIdx);
      mPush32(b, sp, r0);
      emitMosExpr(st, node.right);
      mPop32(b, sp, ptr0);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        mPush32(b, sp, r0); // rhs
        emitLoadFromPtr0(st, lhs.resolvedType);
        mMovZp32(b, r1, r0);
        mPop32(b, sp, r0);
        mJsrAbs(b, st.org + (node.op == TK_PLUSEQ ? rt.offAdd32 : rt.offSub32));
      }
      emitStoreToPtr0(st, lhs.resolvedType);
    } else if (lhs.kind == NK_INDEX) {
      let elemSize: i32 = lhs.resolvedIdx > 0 ? lhs.resolvedIdx : 4;
      emitMosExpr(st, lhs.left);
      mPush32(b, sp, r0);
      emitMosExpr(st, lhs.right);
      if (elemSize > 1) {
        mMovZp32(b, r1, r0);
        mMovImm32(b, r0, elemSize);
        mJsrAbs(b, st.org + rt.offMul32);
      }
      mPop32(b, sp, r1);
      mJsrAbs(b, st.org + rt.offAdd32);
      mPush32(b, sp, r0); // element addr
      emitMosExpr(st, node.right);
      mPop32(b, sp, ptr0);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        mPush32(b, sp, r0);
        emitLoadFromPtr0(st, lhs.resolvedType);
        mMovZp32(b, r1, r0);
        mPop32(b, sp, r0);
        mJsrAbs(b, st.org + (node.op == TK_PLUSEQ ? rt.offAdd32 : rt.offSub32));
      }
      emitStoreToPtr0(st, lhs.resolvedType);
    } else if (lhs.kind == NK_UNARY && lhs.op == TK_STAR) {
      emitMosExpr(st, lhs.left);
      mPush32(b, sp, r0);
      emitMosExpr(st, node.right);
      mPop32(b, sp, ptr0);
      emitStoreToPtr0(st, lhs.resolvedType);
    }
    return;
  }
  if (k == NK_CALL) {
    if (node.resolvedIdx == -2 || node.resolvedIdx == -60) {
      // load<T>(ptr) / volatileLoad<T>(ptr)
      let arg0: usize = node.firstChild;
      if (
        arg0 != 0 &&
        changetype<AstNode>(arg0).kind == NK_INT &&
        (node.resolvedType == TY_U8 || node.resolvedType == TY_BOOL)
      ) {
        mLdaAbs(b, changetype<AstNode>(arg0).intVal & 0xFFFF);
        mStaZp(b, r0 + 0);
        mLdaImm(b, 0);
        mStaZp(b, r0 + 1);
        mStaZp(b, r0 + 2);
        mStaZp(b, r0 + 3);
        return;
      }
      emitMosExpr(st, arg0);
      mMovZp16(b, ptr0, r0);
      emitLoadFromPtr0(st, node.resolvedType);
      return;
    }
    if (node.resolvedIdx == -3 || node.resolvedIdx == -61) {
      // store<T>(ptr, val) / volatileStore<T>(ptr, val)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let storeTy: i32 = TY_I32;
      if (node.extra != 0) storeTy = changetype<AstNode>(node.extra).resolvedType;
      else if (arg0 != 0 && isPtrType(changetype<AstNode>(arg0).resolvedType)) storeTy = ptrElemType(changetype<AstNode>(arg0).resolvedType);
      else if (arg1 != 0) storeTy = changetype<AstNode>(arg1).resolvedType;
      if (
        arg0 != 0 &&
        changetype<AstNode>(arg0).kind == NK_INT &&
        (storeTy == TY_U8 || storeTy == TY_I8 || storeTy == TY_BOOL)
      ) {
        emitMosExpr(st, arg1);
        mLdaZp(b, r0 + 0);
        mStaAbs(b, changetype<AstNode>(arg0).intVal & 0xFFFF);
        return;
      }
      emitMosExpr(st, arg0);
      mPush32(b, sp, r0);
      emitMosExpr(st, arg1);
      mPop32(b, sp, ptr0);
      emitStoreToPtr0(st, storeTy);
      return;
    }
    if (node.resolvedIdx == -4) {
      // changetype<T>(x)
      emitMosExpr(st, node.firstChild);
      return;
    }
    if (node.resolvedIdx == -62) { return; } // ioBarrier()
    if (node.resolvedIdx == -86) {
      // targetMode() -> 4 (6502 / NES)
      mMovImm32(b, r0, st.targetMode);
      return;
    }
    if (node.resolvedIdx == -67) {
      let hOff: i32 = mLen(b);
      mJmpAbs(b, st.org + hOff);
      return;
    }
    if (node.resolvedIdx == -76) {
      // fnAddr(fnIdent)
      mByte(b, 0xA9);
      let loOff: i32 = mLen(b);
      mByte(b, 0);
      mStaZp(b, r0 + 0);
      mByte(b, 0xA9);
      let hiOff: i32 = mLen(b);
      mByte(b, 0);
      mStaZp(b, r0 + 1);
      mLdaImm(b, 0); mStaZp(b, r0 + 2); mStaZp(b, r0 + 3);
      st.fnAddrFixups = addMFixup(st.fnAddrFixups, loOff, node.intVal, 0, 2);
      st.fnAddrFixups = addMFixup(st.fnAddrFixups, hiOff, node.intVal, 0, 3);
      return;
    }
    if (node.resolvedIdx == -55) {
      // callIndirect1(fnPtr, arg0)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      if (arg0 != 0) emitMosExpr(st, arg0); else mMovImm32(b, r0, 0);
      mPush32(b, sp, r0); // fnPtr
      if (arg1 != 0) emitMosExpr(st, arg1); else mMovImm32(b, r0, 0);
      mPop32(b, sp, ptr0);
      mPush32(b, sp, r0); // arg0 on software stack
      mJsrAbs(b, st.org + st.jmpIndOff);
      mAddZp16Imm(b, sp, 4);
      return;
    }
    // Named builtins (imported or host intrinsics)
    if (isNamedBuiltin(st.progPtr, node, "host_print" as ptr<u8>, 10)) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      if (arg0 != 0) emitMosExpr(st, arg0); else mMovImm32(b, r0, 0);
      mPush32(b, sp, r0);
      if (arg1 != 0) emitMosExpr(st, arg1); else mMovImm32(b, r0, 0);
      mPop32(b, sp, r1);
      mJsrAbs(b, st.org + rt.offPrint);
      return;
    }
    if (isNamedBuiltin(st.progPtr, node, "host_exit" as ptr<u8>, 9)) {
      if (node.firstChild != 0) emitMosExpr(st, node.firstChild); else mMovImm32(b, r0, 0);
      mJsrAbs(b, st.org + rt.offExit);
      return;
    }
    if (isNamedBuiltin(st.progPtr, node, "alloc" as ptr<u8>, 5)) {
      if (node.firstChild != 0) emitMosExpr(st, node.firstChild); else mMovImm32(b, r0, 4);
      mJsrAbs(b, st.org + rt.offAlloc);
      return;
    }
    if (isNamedBuiltin(st.progPtr, node, "host_arg_count" as ptr<u8>, 14)) {
      mMovImm32(b, r0, 0);
      return;
    }
    if (isNamedBuiltin(st.progPtr, node, "host_arg_get" as ptr<u8>, 12)) {
      mMovImm32(b, r0, -1);
      return;
    }

    // Standard user function call: evaluate args, push in reverse order onto software stack
    let nArgs: i32 = 0;
    let a: usize = node.firstChild;
    let argArr: usize = alloc(64 * 8);
    while (a != 0 && nArgs < 64) {
      store<usize>(argArr + ((nArgs * 8) as usize), a);
      nArgs++;
      a = changetype<AstNode>(a).next;
    }
    let ai: i32 = nArgs - 1;
    while (ai >= 0) {
      emitMosExpr(st, load<usize>(argArr + ((ai * 8) as usize)));
      mPush32(b, sp, r0);
      ai--;
    }
    let callPatch: i32 = mJsrAbs(b, 0);
    st.callFixups = addMFixup(st.callFixups, callPatch, node.resolvedIdx, 0, 0);
    if (nArgs > 0) mAddZp16Imm(b, sp, nArgs * 4);
    return;
  }
}

function evalConstTargetCond6502(st: MosState, condPtr: usize): i32 {
  if (condPtr == 0) return -1;
  let c: AstNode = changetype<AstNode>(condPtr);
  if (c.kind == NK_BINARY && (c.op == TK_EQEQ || c.op == TK_NEQ) && c.left != 0 && c.right != 0) {
    let l: AstNode = changetype<AstNode>(c.left);
    let r: AstNode = changetype<AstNode>(c.right);
    let lhsIsTarget: bool = l.kind == NK_CALL && l.resolvedIdx == -86;
    if (lhsIsTarget && r.kind == NK_INT) {
      if (c.op == TK_EQEQ) return st.targetMode == r.intVal ? 1 : 0;
      return st.targetMode != r.intVal ? 1 : 0;
    }
    let rhsIsTarget: bool = r.kind == NK_CALL && r.resolvedIdx == -86;
    if (rhsIsTarget && l.kind == NK_INT) {
      if (c.op == TK_EQEQ) return st.targetMode == l.intVal ? 1 : 0;
      return st.targetMode != l.intVal ? 1 : 0;
    }
  }
  return -1;
}

function emitMosStmt(st: MosState, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node: AstNode = changetype<AstNode>(stmtPtr);
  let b: usize = st.buf;
  let k: i32 = node.kind;

  if (k == NK_LET) {
    if (node.right != 0) {
      emitMosExpr(st, node.right);
      emitStoreLocal(st, node.resolvedIdx);
    }
    return;
  }
  if (k == NK_EXPR_STMT) {
    emitMosExpr(st, node.left);
    return;
  }
  if (k == NK_RETURN) {
    if (node.left != 0) emitMosExpr(st, node.left);
    let j: i32 = mJmpAbs(b, 0);
    st.epilogueFixups = addMFixup(st.epilogueFixups, j, 0, 0, 0);
    return;
  }
  if (k == NK_BLOCK) {
    let s: usize = node.firstChild;
    while (s != 0) {
      emitMosStmt(st, s);
      s = changetype<AstNode>(s).next;
    }
    return;
  }
  if (k == NK_IF) {
    let constCond: i32 = evalConstTargetCond6502(st, node.left);
    if (constCond == 1) {
      emitMosStmt(st, node.right);
      return;
    }
    if (constCond == 0) {
      if (node.extra != 0) emitMosStmt(st, node.extra);
      return;
    }
    emitMosExpr(st, node.left);
    emitTestR0Zero(st);
    let jElse: i32 = mLongBranch(b, BR_BEQ, 0);
    emitMosStmt(st, node.right);
    if (node.extra != 0) {
      let jEnd: i32 = mJmpAbs(b, 0);
      mPatchU16(b, jElse, st.org + mLen(b));
      emitMosStmt(st, node.extra);
      mPatchU16(b, jEnd, st.org + mLen(b));
    } else {
      mPatchU16(b, jElse, st.org + mLen(b));
    }
    return;
  }
  if (k == NK_WHILE) {
    let oldBrk: usize = st.breakFixups;
    let oldCont: usize = st.continueFixups;
    st.breakFixups = 0; st.continueFixups = 0;
    let loopStart: i32 = mLen(b);
    emitMosExpr(st, node.left);
    emitTestR0Zero(st);
    let jExit: i32 = mLongBranch(b, BR_BEQ, 0);
    emitMosStmt(st, node.right);
    mJmpAbs(b, st.org + loopStart);
    let loopEnd: i32 = mLen(b);
    mPatchU16(b, jExit, st.org + loopEnd);
    let bf: usize = st.breakFixups;
    while (bf != 0) { let fx: MosFixup = changetype<MosFixup>(bf); mPatchU16(b, fx.patchOffset, st.org + loopEnd); bf = fx.next; }
    let cf: usize = st.continueFixups;
    while (cf != 0) { let fx: MosFixup = changetype<MosFixup>(cf); mPatchU16(b, fx.patchOffset, st.org + loopStart); cf = fx.next; }
    st.breakFixups = oldBrk; st.continueFixups = oldCont;
    return;
  }
  if (k == NK_FOR) {
    let oldBrk: usize = st.breakFixups;
    let oldCont: usize = st.continueFixups;
    st.breakFixups = 0; st.continueFixups = 0;
    if (node.extra != 0) emitMosStmt(st, node.extra);
    let loopStart: i32 = mLen(b);
    let jExit: i32 = -1;
    if (node.left != 0) {
      emitMosExpr(st, node.left);
      emitTestR0Zero(st);
      jExit = mLongBranch(b, BR_BEQ, 0);
    }
    if (node.firstChild != 0) emitMosStmt(st, node.firstChild);
    let contTarget: i32 = mLen(b);
    if (node.right != 0) emitMosExpr(st, node.right);
    mJmpAbs(b, st.org + loopStart);
    let loopEnd: i32 = mLen(b);
    if (jExit >= 0) mPatchU16(b, jExit, st.org + loopEnd);
    let bf: usize = st.breakFixups;
    while (bf != 0) { let fx: MosFixup = changetype<MosFixup>(bf); mPatchU16(b, fx.patchOffset, st.org + loopEnd); bf = fx.next; }
    let cf: usize = st.continueFixups;
    while (cf != 0) { let fx: MosFixup = changetype<MosFixup>(cf); mPatchU16(b, fx.patchOffset, st.org + contTarget); cf = fx.next; }
    st.breakFixups = oldBrk; st.continueFixups = oldCont;
    return;
  }
  if (k == NK_BREAK) {
    let j: i32 = mJmpAbs(b, 0);
    st.breakFixups = addMFixup(st.breakFixups, j, 0, 0, 0);
    return;
  }
  if (k == NK_CONTINUE) {
    let j: i32 = mJmpAbs(b, 0);
    st.continueFixups = addMFixup(st.continueFixups, j, 0, 0, 0);
    return;
  }
  if (k == NK_LABEL) {
    store<i32>(st.labelOffsets + ((node.resolvedIdx * 4) as usize), mLen(b));
    return;
  }
  if (k == NK_JUMP) {
    if (node.left != 0) {
      emitMosExpr(st, node.left);
      emitTestR0Zero(st);
      let jTrue: i32 = mLongBranch(b, BR_BNE, 0);
      st.labelFixups = addMFixup(st.labelFixups, jTrue, node.resolvedIdx, 0, 0);
      let jFalse: i32 = mJmpAbs(b, 0);
      st.labelFixups = addMFixup(st.labelFixups, jFalse, node.intVal, 0, 0);
    } else {
      let j: i32 = mJmpAbs(b, 0);
      st.labelFixups = addMFixup(st.labelFixups, j, node.resolvedIdx, 0, 0);
    }
    return;
  }
}

function markFn6502(idx: i32, maxFnIdx: i32, reachable: usize, queue: usize, qTailPtr: usize): void {
  if (idx < 0 || idx > maxFnIdx) return;
  let rAddr: usize = reachable + (idx as usize);
  if (load<u8>(rAddr) != 0) return;
  store<u8>(rAddr, 1);
  let tail: i32 = load<i32>(qTailPtr);
  store<i32>(queue + ((tail * 4) as usize), idx);
  store<i32>(qTailPtr, tail + 1);
}

function scanAstReachable6502(
  st: MosState,
  nodePtr: usize,
  maxFnIdx: i32,
  reachable: usize,
  queue: usize,
  qTailPtr: usize
): void {
  if (nodePtr == 0) return;
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.kind == NK_IF) {
    let cc: i32 = evalConstTargetCond6502(st, n.left);
    if (cc == 1) {
      scanAstReachable6502(st, n.right, maxFnIdx, reachable, queue, qTailPtr);
      return;
    }
    if (cc == 0) {
      if (n.extra != 0) scanAstReachable6502(st, n.extra, maxFnIdx, reachable, queue, qTailPtr);
      return;
    }
  }
  if (n.kind == NK_CALL) {
    if (n.resolvedIdx == -76) {
      markFn6502(n.intVal, maxFnIdx, reachable, queue, qTailPtr);
    } else if (
      n.resolvedIdx >= 0 &&
      !isNamedBuiltin(st.progPtr, n, "host_print" as ptr<u8>, 10) &&
      !isNamedBuiltin(st.progPtr, n, "host_exit" as ptr<u8>, 9) &&
      !isNamedBuiltin(st.progPtr, n, "alloc" as ptr<u8>, 5) &&
      !isNamedBuiltin(st.progPtr, n, "host_arg_count" as ptr<u8>, 14) &&
      !isNamedBuiltin(st.progPtr, n, "host_arg_get" as ptr<u8>, 12)
    ) {
      markFn6502(n.resolvedIdx, maxFnIdx, reachable, queue, qTailPtr);
    }
  }
  scanAstReachable6502(st, n.left, maxFnIdx, reachable, queue, qTailPtr);
  scanAstReachable6502(st, n.right, maxFnIdx, reachable, queue, qTailPtr);
  scanAstReachable6502(st, n.extra, maxFnIdx, reachable, queue, qTailPtr);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    scanAstReachable6502(st, ch, maxFnIdx, reachable, queue, qTailPtr);
    ch = changetype<AstNode>(ch).next;
  }
}

export function emit6502Functions(progPtr: usize, st: MosState): i32 {
  let b: usize = st.buf;
  // Emit JMP (PTR0) trampoline for indirect calls
  st.jmpIndOff = mLen(b);
  mJmpInd(b, zpPtr0(st));

  let sp: i32 = zpSp(st);
  let fp: i32 = zpFp(st);
  let r0: i32 = zpR0(st);
  let r1: i32 = zpR1(st);
  let ptr0: i32 = zpPtr0(st);

  // Reachability tree-shaking from main and ISRs so 6502/NES binaries stay small.
  let maxFnIdx: i32 = 0;
  let scanCur: usize = changetype<AstNode>(progPtr).firstChild;
  while (scanCur != 0) {
    let sd: AstNode = changetype<AstNode>(scanCur);
    if (sd.kind == NK_FN && (sd.op & 2) == 0 && sd.resolvedIdx > maxFnIdx) {
      maxFnIdx = sd.resolvedIdx;
    }
    scanCur = sd.next;
  }
  let fnAsts: usize = alloc((maxFnIdx + 1) * 8 + 8);
  let reachable: usize = alloc(maxFnIdx + 1 + 8);
  let queue: usize = alloc((maxFnIdx + 1) * 4 + 8);
  let qTailBuf: usize = alloc(4);
  store<i32>(qTailBuf, 0);

  scanCur = changetype<AstNode>(progPtr).firstChild;
  while (scanCur != 0) {
    let sd: AstNode = changetype<AstNode>(scanCur);
    if (sd.kind == NK_FN && (sd.op & 2) == 0) {
      store<usize>(fnAsts + ((sd.resolvedIdx * 8) as usize), scanCur);
      let isRoot: bool = sliceEq(sd.namePtr, sd.nameLen, "main", 4);
      let annPtr: usize = sd.typeNode;
      while (annPtr != 0) {
        let ann: AstNode = changetype<AstNode>(annPtr);
        if (
          ann.kind == NK_ANNOTATION &&
          (sliceEq(ann.namePtr, ann.nameLen, "nmi", 3) ||
            sliceEq(ann.namePtr, ann.nameLen, "irq", 3) ||
            sliceEq(ann.namePtr, ann.nameLen, "interrupt", 9))
        ) {
          isRoot = true;
        }
        annPtr = ann.next;
      }
      if (isRoot) markFn6502(sd.resolvedIdx, maxFnIdx, reachable, queue, qTailBuf);
    }
    scanCur = sd.next;
  }
  let qHead: i32 = 0;
  while (qHead < load<i32>(qTailBuf)) {
    let fIdx: i32 = load<i32>(queue + ((qHead * 4) as usize));
    qHead += 1;
    let fAstPtr: usize = load<usize>(fnAsts + ((fIdx * 8) as usize));
    if (fAstPtr != 0) {
      let fd: AstNode = changetype<AstNode>(fAstPtr);
      scanAstReachable6502(st, fd.right, maxFnIdx, reachable, queue, qTailBuf);
    }
  }

  let mainIdx: i32 = -1;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      if (load<u8>(reachable + (d.resolvedIdx as usize)) == 0) {
        cur = d.next;
        continue;
      }
      store<i32>(st.fnOffsets + ((d.resolvedIdx * 4) as usize), mLen(b));
      if (sliceEq(d.namePtr, d.nameLen, "main", 4)) mainIdx = d.resolvedIdx;

      let isIsr: i32 = 0;
      let annPtr: usize = d.typeNode;
      while (annPtr != 0) {
        let ann: AstNode = changetype<AstNode>(annPtr);
        if (ann.kind == NK_ANNOTATION) {
          if (sliceEq(ann.namePtr, ann.nameLen, "nmi", 3)) {
            isIsr = 1;
            st.nmiFnIdx = d.resolvedIdx;
          } else if (sliceEq(ann.namePtr, ann.nameLen, "irq", 3) || sliceEq(ann.namePtr, ann.nameLen, "interrupt", 9)) {
            isIsr = 1;
            st.irqFnIdx = d.resolvedIdx;
          }
        }
        annPtr = ann.next;
      }

      let ssaHandled: bool = false;
      if (isIsr == 0) {
        let ssaFn: usize = ssaLowerAstFn(progPtr, cur, d.resolvedIdx);
        if (ssaFn != 0) {
          ssaRunScalarOptPasses(ssaFn);
          ssaHandled = emitSsaFn6502(st, ssaFn);
        }
      }

      if (!ssaHandled) {
      let nParams: i32 = 0;
      let p: usize = d.firstChild;
      while (p != 0) { nParams++; p = changetype<AstNode>(p).next; }
      let localSlots: i32 = d.intVal > nParams ? d.intVal : nParams;
      let nonParamSlots: i32 = localSlots - nParams;
      if (nonParamSlots < 0) nonParamSlots = 0;
      // Allocate stack slots for all locals (note: params live at FP + localBytes + 2 + idx*4,
      // and non-param locals have idx >= nParams; to keep localFrameOffset simple, allocate localSlots * 4)
      let localBytes: i32 = localSlots * 4;
      st.localBytes = localBytes;
      st.curParamCount = nParams;
      st.epilogueFixups = 0;
      st.labelFixups = 0;

      if (isIsr != 0) {
        mPha(b); mTxa(b); mPha(b); mTya(b); mPha(b);
        mPush32(b, sp, r0);
        mPush32(b, sp, r1);
        mPush16(b, sp, ptr0);
      }

      // Prologue: push16(FP); SP -= localBytes; FP = SP
      mPush16(b, sp, fp);
      if (localBytes > 0) mSubZp16Imm(b, sp, localBytes);
      mMovZp16(b, fp, sp);

      emitMosStmt(st, d.right);

      // Epilogue
      let epiOff: i32 = mLen(b);
      let ef: usize = st.epilogueFixups;
      while (ef != 0) {
        let fx: MosFixup = changetype<MosFixup>(ef);
        mPatchU16(b, fx.patchOffset, st.org + epiOff);
        ef = fx.next;
      }

      let lf: usize = st.labelFixups;
      while (lf != 0) {
        let lfx: MosFixup = changetype<MosFixup>(lf);
        let tOff: i32 = load<i32>(st.labelOffsets + ((lfx.targetIdx * 4) as usize));
        mPatchU16(b, lfx.patchOffset, st.org + tOff);
        lf = lfx.next;
      }

      mMovZp16(b, sp, fp);
      if (localBytes > 0) mAddZp16Imm(b, sp, localBytes);
      mPop16(b, sp, fp);

      if (isIsr != 0) {
        mPop16(b, sp, ptr0);
        mPop32(b, sp, r1);
        mPop32(b, sp, r0);
        mPla(b); mTay(b); mPla(b); mTax(b); mPla(b);
        mRti(b);
      } else {
        mRts(b);
      }
      }
    }
    cur = d.next;
  }
  return mainIdx;
}

export function patch6502Image(b: usize, st: MosState, startMainPatch: i32, mainIdx: i32): void {
  if (mainIdx >= 0) {
    let mainOff: i32 = load<i32>(st.fnOffsets + ((mainIdx * 4) as usize));
    mPatchU16(b, startMainPatch, st.org + mainOff);
  }
  let cf: usize = st.callFixups;
  while (cf != 0) {
    let fx: MosFixup = changetype<MosFixup>(cf);
    let targetOff: i32 = load<i32>(st.fnOffsets + ((fx.targetIdx * 4) as usize));
    mPatchU16(b, fx.patchOffset, st.org + targetOff);
    cf = fx.next;
  }
  let faf: usize = st.fnAddrFixups;
  while (faf != 0) {
    let fx: MosFixup = changetype<MosFixup>(faf);
    let addr: i32 = st.org + load<i32>(st.fnOffsets + ((fx.targetIdx * 4) as usize));
    if (fx.kind == 2) mPatchByte(b, fx.patchOffset, addr & 0xFF);
    else if (fx.kind == 3) mPatchByte(b, fx.patchOffset, (addr >> 8) & 0xFF);
    faf = fx.next;
  }
  // Emit string literals (pairs of hi/lo fixups share the same strPtr/strLen; emit once per lo fixup)
  // Note: strFixups were prepended in pairs (hi then lo), so iterate and emit on kind==2,
  // or better: store addr in a small pass. Since hi was pushed AFTER lo, hi appears BEFORE lo in linked list!
  // Let's handle both orders cleanly by matching consecutive hi/lo or emitting per-string and patching!
  let sf: usize = st.strFixups;
  while (sf != 0) {
    let sfx: MosFixup = changetype<MosFixup>(sf);
    let strAddr: i32 = st.org + mLen(b);
    for (let i: i32 = 0; i < sfx.len; i++) mByte(b, load<u8>(sfx.ptr + (i as usize)) as i32);
    mByte(b, 0);
    if (sfx.kind == 3) {
      mPatchByte(b, sfx.patchOffset, (strAddr >> 8) & 0xFF);
      if (sfx.next != 0) {
        let loFx: MosFixup = changetype<MosFixup>(sfx.next);
        if (loFx.ptr == sfx.ptr && loFx.len == sfx.len && loFx.kind == 2) {
          mPatchByte(b, loFx.patchOffset, strAddr & 0xFF);
          sf = loFx.next;
          continue;
        }
      }
    } else if (sfx.kind == 2) {
      mPatchByte(b, sfx.patchOffset, strAddr & 0xFF);
    }
    sf = sfx.next;
  }

  // Emit globals
  if (st.globalFixups != 0) {
    let maxG: i32 = 0;
    let gfScan: usize = st.globalFixups;
    while (gfScan != 0) {
      let fx: MosFixup = changetype<MosFixup>(gfScan);
      if (fx.targetIdx > maxG) maxG = fx.targetIdx;
      gfScan = fx.next;
    }
    let globalsOff: i32 = mLen(b);
    for (let gi: i32 = 0; gi <= maxG; gi++) {
      mByte(b, 0); mByte(b, 0); mByte(b, 0); mByte(b, 0);
    }
    if (st.progPtr != 0) {
      let gCur: usize = changetype<AstNode>(st.progPtr).firstChild;
      let fScratch: usize = alloc(4);
      while (gCur != 0) {
        let gd: AstNode = changetype<AstNode>(gCur);
        if (gd.kind == NK_GLOBAL_LET && gd.resolvedIdx >= 0 && gd.resolvedIdx <= maxG && gd.right != 0) {
          let slotOff: i32 = globalsOff + gd.resolvedIdx * 4;
          let rNode: AstNode = changetype<AstNode>(gd.right);
          let val: i32 = 0;
          if (gd.resolvedType == TY_F64 || gd.resolvedType == TY_F32) {
            let fVal: f32 = 0.0;
            if (rNode.kind == NK_FLOAT) fVal = rNode.floatVal as f32;
            else if (rNode.kind == NK_INT) fVal = rNode.intVal as f32;
            store<f32>(fScratch, fVal);
            val = load<i32>(fScratch);
          } else {
            if (rNode.kind == NK_INT || rNode.kind == NK_BOOL) val = rNode.intVal as i32;
            else if (rNode.kind == NK_UNARY && rNode.op == TK_MINUS && rNode.left != 0 && changetype<AstNode>(rNode.left).kind == NK_INT) {
              val = 0 - (changetype<AstNode>(rNode.left).intVal as i32);
            }
          }
          mPatchByte(b, slotOff + 0, val & 0xFF);
          mPatchByte(b, slotOff + 1, (val >> 8) & 0xFF);
          mPatchByte(b, slotOff + 2, (val >> 16) & 0xFF);
          mPatchByte(b, slotOff + 3, (val >> 24) & 0xFF);
        }
        gCur = gd.next;
      }
    }
    let gf: usize = st.globalFixups;
    while (gf != 0) {
      let fx: MosFixup = changetype<MosFixup>(gf);
      let gAddr: i32 = st.org + globalsOff + fx.targetIdx * 4 + fx.addend;
      if (fx.kind == 2) mPatchByte(b, fx.patchOffset, gAddr & 0xFF);
      else if (fx.kind == 3) mPatchByte(b, fx.patchOffset, (gAddr >> 8) & 0xFF);
      else mPatchU16(b, fx.patchOffset, gAddr);
      gf = fx.next;
    }
  }
}
