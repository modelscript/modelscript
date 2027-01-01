// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "./arena";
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
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_IS,
  NK_JUMP,
  NK_LABEL,
  NK_LET,
  NK_MEMBER,
  NK_METACLASS,
  NK_PROGRAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STR,
  NK_SYM_BLOCK,
  NK_TERNARY,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
} from "./ast";
import { CheckContext, isLowpFloat, isPtrType, ptrElemType, StrEntry, TY_BF16, TY_BOOL, TY_F16, TY_F32, TY_F64, TY_F8E4M3, TY_F8E5M2, TY_I32, TY_I64, TY_U32, TY_U64, TY_U8, TY_USIZE, TY_VOID } from "./checker";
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
  TK_QUESTION,
  TK_PIPE,
  TK_PLUS,
  TK_QUESTION,
  TK_PLUSEQ,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "./lexer";

export struct ByteBuf {
  data: usize;
  len: i32;
  cap: i32;
}

export struct EmitState {
  out: usize;
  blockDepth: i32;
  loopContinueDepth: i32;
  loopBreakDepth: i32;
  scratchLocal: i32;
  bumpGlobalIdx: i32;
  pcLocal: i32;
  cfgDispatchDepth: i32;
  symPtrAddr: i32;
  symCount: i32;
  propPtrAddr: i32;
  propCount: i32;
  impCount: i32;
  threadShift: i32;
  spawnFnIdx: i32;
  tidFnIdx: i32;
  typeCall1Idx: i32;
  typeCallRangeIdx: i32;
  hasExplicitRmwLocals: i32;
  rmwPtrLocal: i32;
  rmw32BaseLocal: i32;
  rmw64BaseLocal: i32;
}

export function newBuf(cap: i32): usize {
  let bPtr = alloc(16);
  let b = changetype<ByteBuf>(bPtr);
  b.data = alloc(cap);
  b.len = 0;
  b.cap = cap;
  return bPtr;
}

@unsafe
function ensureCap(bPtr: usize, extra: i32): void {
  let b = changetype<ByteBuf>(bPtr);
  if (b.len + extra <= b.cap) return;
  let newCap = b.cap * 2;
  while (newCap < b.len + extra) newCap = newCap * 2;
  let newData = alloc(newCap);
  let i = 0;
  while (i < b.len) {
    store<u8>(newData + (i as usize), load<u8>(b.data + (i as usize)));
    i += 1;
  }
  b.data = newData;
  b.cap = newCap;
}

@unsafe
export function emitByte(bPtr: usize, val: i32): void {
  ensureCap(bPtr, 1);
  let b = changetype<ByteBuf>(bPtr);
  store<u8>(b.data + (b.len as usize), val as u8);
  b.len += 1;
}

@unsafe
export function emitBytes(bPtr: usize, srcPtr: usize, len: i32): void {
  ensureCap(bPtr, len);
  let b = changetype<ByteBuf>(bPtr);
  let i = 0;
  while (i < len) {
    store<u8>(b.data + ((b.len + i) as usize), load<u8>(srcPtr + (i as usize)));
    i += 1;
  }
  b.len += len;
}

export function emitU32(bPtr: usize, val: i32): void {
  let v = val as u32;
  while (true) {
    let byte = (v & 0x7f) as i32;
    v = v >> 7;
    if (v != 0) {
      emitByte(bPtr, byte | 0x80);
    } else {
      emitByte(bPtr, byte);
      break;
    }
  }
}

export function emitI32(bPtr: usize, val: i32): void {
  let v = val;
  while (true) {
    let byte = v & 0x7f;
    v = v >> 7;
    let signBit = (byte & 0x40) != 0;
    if ((v == 0 && !signBit) || (v == -1 && signBit)) {
      emitByte(bPtr, byte);
      break;
    } else {
      emitByte(bPtr, byte | 0x80);
    }
  }
}

export function emitI64(bPtr: usize, val: i64): void {
  let v: i64 = val;
  while (true) {
    let byte: i32 = (v & (0x7f as i64)) as i32;
    v = v >> (7 as i64);
    let signBit: bool = (byte & 0x40) != 0;
    if ((v == (0 as i64) && !signBit) || (v == (-1 as i64) && signBit)) {
      emitByte(bPtr, byte);
      break;
    } else {
      emitByte(bPtr, byte | 0x80);
    }
  }
}

export function nodeInt64Val(node: AstNode): i64 {
  if (node.kind != NK_INT) return node.intVal as i64;
  if ((node.intVal64 as i32) != node.intVal) return node.intVal as i64;
  return node.intVal64;
}

export function emitName(bPtr: usize, ptr: usize, len: i32): void {
  emitU32(bPtr, len);
  emitBytes(bPtr, ptr, len);
}

export function emitSection(outPtr: usize, secId: i32, bodyPtr: usize): void {
  let body = changetype<ByteBuf>(bodyPtr);
  if (body.len == 0) return;
  emitByte(outPtr, secId);
  emitU32(outPtr, body.len);
  emitBytes(outPtr, body.data, body.len);
}

export function wasmValType(ty: i32): i32 {
  if (ty == TY_F64) return 0x7c;
  if (ty == TY_F32) return 0x7d;
  if (ty == TY_I64 || ty == TY_U64) return 0x7e;
  return 0x7f;
}

@unsafe
export function emitF32(bPtr: usize, val: f64): void {
  let scratch = alloc(4);
  store<f32>(scratch, val as f32);
  let i = 0;
  while (i < 4) {
    emitByte(bPtr, load<u8>(scratch + (i as usize)) as i32);
    i += 1;
  }
}

@unsafe
export function emitF64(bPtr: usize, val: f64): void {
  let scratch = alloc(8);
  store<f64>(scratch, val);
  let i = 0;
  while (i < 8) {
    emitByte(bPtr, load<u8>(scratch + (i as usize)) as i32);
    i += 1;
  }
}

function atomicElemTypeS0(node: AstNode, ptrArg: usize, valArg: usize): i32 {
  if (node.extra != 0) return changetype<AstNode>(node.extra).resolvedType;
  if (node.resolvedIdx != -21 && node.resolvedType != 0) return node.resolvedType;
  if (ptrArg != 0) {
    let pTy: i32 = changetype<AstNode>(ptrArg).resolvedType;
    if (isPtrType(pTy)) return ptrElemType(pTy);
  }
  if (valArg != 0) return changetype<AstNode>(valArg).resolvedType;
  return TY_I32;
}

export function scanWasmConcFlags(nodePtr: usize, depth: i32): i32 {
  if (nodePtr == 0 || depth > 256) return 0;
  let n = changetype<AstNode>(nodePtr);
  let fl: i32 = 0;
  if (n.kind == NK_CALL) {
    if (n.resolvedIdx == -55 || n.resolvedIdx == -56 || n.resolvedIdx == -76) fl = fl | 1;
    else if (n.resolvedIdx == -28 || n.resolvedIdx == -54) fl = fl | 2;
  }
  if (n.left != 0) fl = fl | scanWasmConcFlags(n.left, depth + 1);
  if (n.right != 0) fl = fl | scanWasmConcFlags(n.right, depth + 1);
  if (n.kind != NK_PROGRAM && n.extra != 0) fl = fl | scanWasmConcFlags(n.extra, depth + 1);
  let c = n.firstChild;
  while (c != 0) {
    fl = fl | scanWasmConcFlags(c, depth + 1);
    c = changetype<AstNode>(c).next;
  }
  return fl;
}

function scanFnScratchFlags(nodePtr: usize, depth: i32): i32 {
  if (nodePtr == 0 || depth > 512) return 0;
  let n = changetype<AstNode>(nodePtr);
  let fl: i32 = 0;
  let k: i32 = n.kind;
  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT || (k == NK_UNARY && n.op == 999)) {
    fl = fl | 1;
  } else if (k == NK_LABEL || k == NK_JUMP) {
    fl = fl | 2;
  } else if (k == NK_CALL && (n.resolvedIdx == -50 || n.resolvedIdx == -51) && n.firstChild != 0) {
    let arg0 = n.firstChild;
    let arg1 = changetype<AstNode>(arg0).next;
    let elemTy = atomicElemTypeS0(n, arg0, arg1);
    if (elemTy == TY_I64) fl = fl | 8;
    else fl = fl | 4;
  } else if (k == NK_CAST && (isLowpFloat(n.intVal) || isLowpFloat(n.resolvedType))) {
    fl = fl | 4;
  }
  if (n.left != 0) fl = fl | scanFnScratchFlags(n.left, depth + 1);
  if (n.right != 0) fl = fl | scanFnScratchFlags(n.right, depth + 1);
  if ((k == NK_IF || k == NK_FOR || k == NK_TERNARY) && n.extra != 0) {
    fl = fl | scanFnScratchFlags(n.extra, depth + 1);
  }
  let c = n.firstChild;
  while (c != 0) {
    fl = fl | scanFnScratchFlags(c, depth + 1);
    c = changetype<AstNode>(c).next;
  }
  return fl;
}

function emitFpToF32(st: EmitState, expBits: i32, mantBits: i32, bias: i32, hasInf: i32): void {
  // Input: i32 lowp bits on stack. Output: f32 on stack. Uses rmw32BaseLocal + 0..2.
  let b = st.out;
  let t0: i32 = st.rmw32BaseLocal;
  let t1: i32 = t0 + 1;
  let t2: i32 = t0 + 2;
  let totalBits: i32 = 1 + expBits + mantBits;
  let widthMask: i32 = (1 << totalBits) - 1;
  let expMask: i32 = (1 << expBits) - 1;
  let mantMask: i32 = (1 << mantBits) - 1;
  let mantLead: i32 = 1 << mantBits;
  let mantShift: i32 = 23 - mantBits;
  let signShift: i32 = 32 - totalBits;
  let expBiasDiff: i32 = 127 - bias;

  emitByte(b, 0x41); emitI32(b, widthMask); emitByte(b, 0x71);
  emitByte(b, 0x22); emitU32(b, t0); // t0 = masked bits
  emitByte(b, 0x41); emitI32(b, mantBits); emitByte(b, 0x76);
  emitByte(b, 0x41); emitI32(b, expMask); emitByte(b, 0x71);
  emitByte(b, 0x21); emitU32(b, t1); // t1 = exp
  emitByte(b, 0x20); emitU32(b, t0);
  emitByte(b, 0x41); emitI32(b, mantMask); emitByte(b, 0x71);
  emitByte(b, 0x21); emitU32(b, t2); // t2 = mant
  // t0 = sign << 31
  emitByte(b, 0x20); emitU32(b, t0);
  emitByte(b, 0x41); emitI32(b, totalBits - 1); emitByte(b, 0x76);
  emitByte(b, 0x41); emitI32(b, 31); emitByte(b, 0x74);
  emitByte(b, 0x21); emitU32(b, t0);

  // if (exp == 0)
  emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x45);
  emitByte(b, 0x04); emitByte(b, 0x7f); // if (result i32)
    // if (mant == 0) return sign
    emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x45);
    emitByte(b, 0x04); emitByte(b, 0x7f);
      emitByte(b, 0x20); emitU32(b, t0);
    emitByte(b, 0x05);
      // subnormal normalize: e = 1 - bias; while ((m & mantLead) == 0) { m <<= 1; e -= 1; }
      emitByte(b, 0x41); emitI32(b, 1 - bias); emitByte(b, 0x21); emitU32(b, t1);
      emitByte(b, 0x03); emitByte(b, 0x40); // loop
        emitByte(b, 0x20); emitU32(b, t2);
        emitByte(b, 0x41); emitI32(b, mantLead); emitByte(b, 0x71);
        emitByte(b, 0x45); // (m & mantLead) == 0
        emitByte(b, 0x04); emitByte(b, 0x40);
          emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x41); emitI32(b, 1); emitByte(b, 0x74); emitByte(b, 0x21); emitU32(b, t2);
          emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, 1); emitByte(b, 0x6b); emitByte(b, 0x21); emitU32(b, t1);
          emitByte(b, 0x0c); emitU32(b, 1); // continue loop
        emitByte(b, 0x0b);
      emitByte(b, 0x0b);
      // sign | ((t1 + 127) << 23) | ((t2 & mantMask) << mantShift)
      emitByte(b, 0x20); emitU32(b, t0);
      emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, 127); emitByte(b, 0x6a);
      emitByte(b, 0x41); emitI32(b, 23); emitByte(b, 0x74); emitByte(b, 0x72);
      emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x41); emitI32(b, mantMask); emitByte(b, 0x71);
      emitByte(b, 0x41); emitI32(b, mantShift); emitByte(b, 0x74); emitByte(b, 0x72);
    emitByte(b, 0x0b);
  emitByte(b, 0x05);
    // else if (exp == maxExp && (hasInf || mant == mantMask))
    emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, expMask); emitByte(b, 0x46);
    if (hasInf == 0) {
      emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x41); emitI32(b, mantMask); emitByte(b, 0x46);
      emitByte(b, 0x71);
    }
    emitByte(b, 0x04); emitByte(b, 0x7f);
      if (hasInf != 0) {
        emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x45);
        emitByte(b, 0x04); emitByte(b, 0x7f);
          emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x41); emitI32(b, 0x7f800000); emitByte(b, 0x72);
        emitByte(b, 0x05);
          emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x41); emitI32(b, 0x7fc00000); emitByte(b, 0x72);
          emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x41); emitI32(b, mantShift); emitByte(b, 0x74); emitByte(b, 0x72);
        emitByte(b, 0x0b);
      } else {
        emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x41); emitI32(b, 0x7fc00000); emitByte(b, 0x72);
      }
    emitByte(b, 0x05);
      // normal: sign | ((exp + expBiasDiff) << 23) | (mant << mantShift)
      emitByte(b, 0x20); emitU32(b, t0);
      emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, expBiasDiff); emitByte(b, 0x6a);
      emitByte(b, 0x41); emitI32(b, 23); emitByte(b, 0x74); emitByte(b, 0x72);
      emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x41); emitI32(b, mantShift); emitByte(b, 0x74); emitByte(b, 0x72);
    emitByte(b, 0x0b);
  emitByte(b, 0x0b);
  emitByte(b, 0xbe); // f32.reinterpret_i32
}

function emitF32ToFp(st: EmitState, expBits: i32, mantBits: i32, bias: i32, hasInf: i32): void {
  // Input: f32 on stack. Output: i32 lowp bits (zero-extended) on stack. Uses rmw32BaseLocal + 0..2.
  let b = st.out;
  let t0: i32 = st.rmw32BaseLocal;
  let t1: i32 = t0 + 1;
  let t2: i32 = t0 + 2;
  let totalBits: i32 = 1 + expBits + mantBits;
  let signShift: i32 = 32 - totalBits;
  let signMask: i32 = 1 << (totalBits - 1);
  let expMask: i32 = (1 << expBits) - 1;
  let infCode: i32 = expMask << mantBits;
  let nanCode: i32 = infCode | (1 << (mantBits - 1)) if hasInf != 0 else ((1 << (totalBits - 1)) - 1);
  let maxFinCode: i32 = (expMask << mantBits) | ((1 << mantBits) - 2); // e4m3fn max = 0x7e
  let mantShift: i32 = 23 - mantBits;
  let roundMask: i32 = (1 << mantShift) - 1;
  let roundHalf: i32 = 1 << (mantShift - 1);
  let mantCarry: i32 = 1 << mantBits;
  let expShiftDiff: i32 = 127 - bias;

  emitByte(b, 0xbc); // i32.reinterpret_f32
  emitByte(b, 0x22); emitU32(b, t0); // t0 = f32 bits
  emitByte(b, 0x41); emitI32(b, 23); emitByte(b, 0x76);
  emitByte(b, 0x41); emitI32(b, 0xff); emitByte(b, 0x71);
  emitByte(b, 0x21); emitU32(b, t1); // t1 = f32 exp (0..255)
  emitByte(b, 0x20); emitU32(b, t0);
  emitByte(b, 0x41); emitI32(b, 0x7fffff); emitByte(b, 0x71);
  emitByte(b, 0x21); emitU32(b, t2); // t2 = f32 mant
  // t0 = sign bit placed at target MSB
  emitByte(b, 0x20); emitU32(b, t0);
  emitByte(b, 0x41); emitI32(b, signShift); emitByte(b, 0x76);
  emitByte(b, 0x41); emitI32(b, signMask); emitByte(b, 0x71);
  emitByte(b, 0x21); emitU32(b, t0);

  // if (fExp == 255)
  emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, 255); emitByte(b, 0x46);
  emitByte(b, 0x04); emitByte(b, 0x7f);
    if (hasInf != 0) {
      emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x45);
      emitByte(b, 0x04); emitByte(b, 0x7f);
        emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x41); emitI32(b, infCode); emitByte(b, 0x72);
      emitByte(b, 0x05);
        emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x41); emitI32(b, nanCode); emitByte(b, 0x72);
      emitByte(b, 0x0b);
    } else {
      emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x41); emitI32(b, nanCode); emitByte(b, 0x72);
    }
  emitByte(b, 0x05);
    // t1 = e = fExp - 127 + bias
    emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, expShiftDiff); emitByte(b, 0x6b);
    emitByte(b, 0x22); emitU32(b, t1);
    let ovfLimit: i32 = expMask if hasInf != 0 else (expMask + 1);
    let ovfCode: i32 = infCode if hasInf != 0 else maxFinCode;
    emitByte(b, 0x41); emitI32(b, ovfLimit); emitByte(b, 0x4e); // e >= ovfLimit
    emitByte(b, 0x04); emitByte(b, 0x7f);
      emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x41); emitI32(b, ovfCode); emitByte(b, 0x72);
    emitByte(b, 0x05);
      // if (e <= 0) subnormal / zero
      emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, 0); emitByte(b, 0x4c);
      emitByte(b, 0x04); emitByte(b, 0x7f);
        emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, -mantBits); emitByte(b, 0x48);
        emitByte(b, 0x04); emitByte(b, 0x7f);
          emitByte(b, 0x20); emitU32(b, t0);
        emitByte(b, 0x05);
          // fullMant = t2 | 0x800000; shift = (mantShift + 1) - t1
          emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x41); emitI32(b, 0x800000); emitByte(b, 0x72);
          emitByte(b, 0x21); emitU32(b, t2);
          emitByte(b, 0x41); emitI32(b, mantShift + 1); emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x6b);
          emitByte(b, 0x21); emitU32(b, t1); // t1 = shift
          // q = (t2 + (1 << (shift - 1)) - 1 + ((t2 >> shift) & 1)) >> shift (RNE)
          emitByte(b, 0x20); emitU32(b, t2);
          emitByte(b, 0x41); emitI32(b, 1); emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, 1); emitByte(b, 0x6b); emitByte(b, 0x74);
          emitByte(b, 0x41); emitI32(b, 1); emitByte(b, 0x6b); emitByte(b, 0x6a);
          emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x76); emitByte(b, 0x41); emitI32(b, 1); emitByte(b, 0x71); emitByte(b, 0x6a);
          emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x76);
          emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x72);
        emitByte(b, 0x0b);
      emitByte(b, 0x05);
        // normal RNE: q = (t2 + roundHalf - 1 + ((t2 >> mantShift) & 1)) >> mantShift
        emitByte(b, 0x20); emitU32(b, t2);
        emitByte(b, 0x41); emitI32(b, roundHalf - 1); emitByte(b, 0x6a);
        emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x41); emitI32(b, mantShift); emitByte(b, 0x76); emitByte(b, 0x41); emitI32(b, 1); emitByte(b, 0x71); emitByte(b, 0x6a);
        emitByte(b, 0x41); emitI32(b, mantShift); emitByte(b, 0x76);
        emitByte(b, 0x22); emitU32(b, t2); // t2 = q
        emitByte(b, 0x41); emitI32(b, mantCarry); emitByte(b, 0x46);
        emitByte(b, 0x04); emitByte(b, 0x40);
          emitByte(b, 0x41); emitI32(b, 0); emitByte(b, 0x21); emitU32(b, t2);
          emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, 1); emitByte(b, 0x6a); emitByte(b, 0x21); emitU32(b, t1);
        emitByte(b, 0x0b);
        if (hasInf != 0) {
          emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, expMask); emitByte(b, 0x4e);
          emitByte(b, 0x04); emitByte(b, 0x7f);
            emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x41); emitI32(b, infCode); emitByte(b, 0x72);
          emitByte(b, 0x05);
            emitByte(b, 0x20); emitU32(b, t0);
            emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, mantBits); emitByte(b, 0x74); emitByte(b, 0x72);
            emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x72);
          emitByte(b, 0x0b);
        } else {
          // e4m3fn: saturate if (e > 15 || (e == 15 && q >= 7))
          emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, expMask); emitByte(b, 0x4a);
          emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, expMask); emitByte(b, 0x46);
          emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x41); emitI32(b, (1 << mantBits) - 1); emitByte(b, 0x4e);
          emitByte(b, 0x71); emitByte(b, 0x72);
          emitByte(b, 0x04); emitByte(b, 0x7f);
            emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x41); emitI32(b, maxFinCode); emitByte(b, 0x72);
          emitByte(b, 0x05);
            emitByte(b, 0x20); emitU32(b, t0);
            emitByte(b, 0x20); emitU32(b, t1); emitByte(b, 0x41); emitI32(b, mantBits); emitByte(b, 0x74); emitByte(b, 0x72);
            emitByte(b, 0x20); emitU32(b, t2); emitByte(b, 0x72);
          emitByte(b, 0x0b);
        }
      emitByte(b, 0x0b);
    emitByte(b, 0x0b);
  emitByte(b, 0x0b);
}

function emitLowpToF32(st: EmitState, src: i32): void {
  if (src == TY_BF16) {
    emitByte(st.out, 0x41); emitI32(st.out, 16); emitByte(st.out, 0x74);
    emitByte(st.out, 0xbe); // f32.reinterpret_i32
  } else if (src == TY_F16) {
    emitFpToF32(st, 5, 10, 15, 1);
  } else if (src == TY_F8E4M3) {
    emitFpToF32(st, 4, 3, 7, 0);
  } else if (src == TY_F8E5M2) {
    emitFpToF32(st, 5, 2, 15, 1);
  }
}

function emitF32ToLowp(st: EmitState, dst: i32): void {
  if (dst == TY_BF16) {
    let b = st.out;
    let t0: i32 = st.rmw32BaseLocal;
    emitByte(b, 0xbc); // i32.reinterpret_f32
    emitByte(b, 0x22); emitU32(b, t0);
    // NaN check
    emitByte(b, 0x41); emitI32(b, 0x7f800000); emitByte(b, 0x71); emitByte(b, 0x41); emitI32(b, 0x7f800000); emitByte(b, 0x46);
    emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x41); emitI32(b, 0x7fffff); emitByte(b, 0x71); emitByte(b, 0x41); emitI32(b, 0); emitByte(b, 0x47);
    emitByte(b, 0x71);
    emitByte(b, 0x04); emitByte(b, 0x7f);
      emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x41); emitI32(b, 16); emitByte(b, 0x76); emitByte(b, 0x41); emitI32(b, 0x0040); emitByte(b, 0x72);
    emitByte(b, 0x05);
      emitByte(b, 0x20); emitU32(b, t0);
      emitByte(b, 0x41); emitI32(b, 0x7fff);
      emitByte(b, 0x20); emitU32(b, t0); emitByte(b, 0x41); emitI32(b, 16); emitByte(b, 0x76); emitByte(b, 0x41); emitI32(b, 1); emitByte(b, 0x71);
      emitByte(b, 0x6a); emitByte(b, 0x6a);
      emitByte(b, 0x41); emitI32(b, 16); emitByte(b, 0x76);
    emitByte(b, 0x0b);
  } else if (dst == TY_F16) {
    emitF32ToFp(st, 5, 10, 15, 1);
  } else if (dst == TY_F8E4M3) {
    emitF32ToFp(st, 4, 3, 7, 0);
  } else if (dst == TY_F8E5M2) {
    emitF32ToFp(st, 5, 2, 15, 1);
  }
}

export function emitExpr(st: EmitState, exprPtr: usize): void {
  if (exprPtr == 0) return;
  let b = st.out;
  let node = changetype<AstNode>(exprPtr);
  let k = node.kind;

  if (k == NK_INT || k == NK_BOOL || k == NK_IS) {
    if (node.resolvedType == TY_I64 || node.resolvedType == TY_U64) {
      emitByte(b, 0x42); // i64.const
      emitI64(b, nodeInt64Val(node) if k == NK_INT else (node.intVal as i64));
    } else {
      emitByte(b, 0x41); // i32.const
      emitI32(b, node.intVal);
    }
    return;
  }

  if (k == NK_FLOAT) {
    if (node.resolvedType == TY_F32) {
      emitByte(b, 0x43); // f32.const
      emitF32(b, node.floatVal);
    } else {
      emitByte(b, 0x44); // f64.const
      emitF64(b, node.floatVal);
    }
    return;
  }

  if (k == NK_STR) {
    emitByte(b, 0x41); // i32.const <dataOffset>
    emitI32(b, node.resolvedIdx);
    return;
  }

  if (k == NK_IDENT) {
    if (node.resolvedIdx >= 0) {
      emitByte(b, 0x20); // local.get
      emitU32(b, node.resolvedIdx);
    } else {
      emitByte(b, 0x23); // global.get
      emitU32(b, -(node.resolvedIdx + 1));
    }
    return;
  }

  if (k == NK_CAST) {
    emitExpr(st, node.left);
    let src = node.intVal;
    let dst = node.resolvedType;
    if (isLowpFloat(src) && isLowpFloat(dst)) {
      if (src != dst) {
        emitLowpToF32(st, src);
        emitF32ToLowp(st, dst);
      }
      return;
    }
    if (isLowpFloat(dst)) {
      if (src == TY_F64) emitByte(b, 0xb6); // f32.demote_f64
      else if (src == TY_I64) emitByte(b, 0xb4); // f32.convert_i64_s
      else if (src == TY_U64) emitByte(b, 0xb5); // f32.convert_i64_u
      else if (src != TY_F32) emitByte(b, 0xb2); // f32.convert_i32_s
      emitF32ToLowp(st, dst);
      return;
    }
    if (isLowpFloat(src)) {
      emitLowpToF32(st, src);
      src = TY_F32;
    }
    if (dst == TY_F64) {
      if (src == TY_F32) emitByte(b, 0xbb); // f64.promote_f32
      else if (src == TY_I64) emitByte(b, 0xb9); // f64.convert_i64_s
      else if (src == TY_U64) emitByte(b, 0xba); // f64.convert_i64_u
      else if (src != TY_F64) emitByte(b, 0xb7); // f64.convert_i32_s
    } else if (dst == TY_F32) {
      if (src == TY_F64) emitByte(b, 0xb6); // f32.demote_f64
      else if (src == TY_I64) emitByte(b, 0xb4); // f32.convert_i64_s
      else if (src == TY_U64) emitByte(b, 0xb5); // f32.convert_i64_u
      else if (src != TY_F32) emitByte(b, 0xb2); // f32.convert_i32_s
    } else if (dst == TY_I64 || dst == TY_U64) {
      if (src == TY_F64) emitByte(b, 0xb1 if dst == TY_U64 else 0xb0); // i64.trunc_f64_{u,s}
      else if (src == TY_F32) emitByte(b, 0xaf if dst == TY_U64 else 0xae); // i64.trunc_f32_{u,s}
      else if (src != TY_I64 && src != TY_U64) emitByte(b, 0xad if (dst == TY_U64 || src == TY_U32) else 0xac); // i64.extend_i32_{u,s}
    } else {
      if (src == TY_F64) emitByte(b, 0xaa); // i32.trunc_f64_s
      else if (src == TY_F32) emitByte(b, 0xa8); // i32.trunc_f32_s
      else if (src == TY_I64 || src == TY_U64) emitByte(b, 0xa7); // i32.wrap_i64
    }
    return;
  }

  if (k == NK_UNARY) {
    if (node.op == 999) {
      emitExpr(st, node.left);
      emitByte(b, 0x22); emitU32(b, st.scratchLocal); // local.tee scratch
      emitByte(b, 0x2d); emitByte(b, 0x00); emitByte(b, 0x00); // i32.load8_u offset=0 (ok/hasVal)
      emitByte(b, 0x45); // i32.eqz
      emitByte(b, 0x04); emitByte(b, 0x40); // if void
      if (node.intVal == 1) {
        let rSize = ((node.intVal64 >> 32) & 65535) as i32;
        let srcErrOff = ((node.intVal64 >> 16) & 65535) as i32;
        let dstErrOff = (node.intVal64 & 65535) as i32;
        emitByte(b, 0x23); emitU32(b, st.bumpGlobalIdx);
        emitByte(b, 0x41); emitI32(b, 0);
        emitByte(b, 0x3a); emitByte(b, 0x00); emitByte(b, 0x00); // i32.store8 offset=0 (ok=0)
        if (srcErrOff != 65535 && dstErrOff != 65535) {
          emitByte(b, 0x23); emitU32(b, st.bumpGlobalIdx);
          emitByte(b, 0x20); emitU32(b, st.scratchLocal);
          emitByte(b, 0x28); emitByte(b, 0x02); emitU32(b, srcErrOff);
          emitByte(b, 0x36); emitByte(b, 0x02); emitU32(b, dstErrOff);
        }
        emitByte(b, 0x23); emitU32(b, st.bumpGlobalIdx); // retPtr
        emitByte(b, 0x23); emitU32(b, st.bumpGlobalIdx);
        emitByte(b, 0x41); emitI32(b, rSize);
        emitByte(b, 0x6a);
        emitByte(b, 0x24); emitU32(b, st.bumpGlobalIdx);
      } else {
        emitByte(b, 0x20); emitU32(b, st.scratchLocal); // local.get scratch
      }
      emitByte(b, 0x0f); // return
      emitByte(b, 0x0b); // end
      emitByte(b, 0x20); emitU32(b, st.scratchLocal); // local.get scratch
      let rty = node.resolvedType;
      let off = node.resolvedIdx;
      if (rty == TY_F64) { emitByte(b, 0x2b); emitByte(b, 0x03); emitU32(b, off); }
      else if (rty == TY_F32) { emitByte(b, 0x2a); emitByte(b, 0x02); emitU32(b, off); }
      else if (rty == TY_I64 || rty == TY_U64) { emitByte(b, 0x29); emitByte(b, 0x03); emitU32(b, off); }
      else if (rty == TY_U8 || rty == TY_BOOL || rty == TY_F8E4M3 || rty == TY_F8E5M2) { emitByte(b, 0x2d); emitByte(b, 0x00); emitU32(b, off); }
      else if (rty == TY_F16 || rty == TY_BF16) { emitByte(b, 0x2f); emitByte(b, 0x01); emitU32(b, off); }
      else { emitByte(b, 0x28); emitByte(b, 0x02); emitU32(b, off); }
      return;
    }
    if (node.op == TK_MINUS) {
      if (node.resolvedType == TY_F64) {
        emitExpr(st, node.left);
        emitByte(b, 0x9a); // f64.neg
      } else if (node.resolvedType == TY_F32) {
        emitExpr(st, node.left);
        emitByte(b, 0x8c); // f32.neg
      } else if (node.resolvedType == TY_I64 || node.resolvedType == TY_U64) {
        emitByte(b, 0x42); emitI32(b, 0);
        emitExpr(st, node.left);
        emitByte(b, 0x7d); // i64.sub
      } else {
        emitByte(b, 0x41);
        emitI32(b, 0);
        emitExpr(st, node.left);
        emitByte(b, 0x6b); // i32.sub
      }
    } else if (node.op == TK_BANG) {
      emitExpr(st, node.left);
      emitByte(b, 0x45); // i32.eqz
    } else if (node.op == TK_TILDE) {
      emitExpr(st, node.left);
      if (node.resolvedType == TY_I64 || node.resolvedType == TY_U64) {
        emitByte(b, 0x42);
        emitI32(b, -1);
        emitByte(b, 0x85); // i64.xor
      } else {
        emitByte(b, 0x41);
        emitI32(b, -1);
        emitByte(b, 0x73); // i32.xor
      }
    } else if (node.op == TK_STAR) {
      emitExpr(st, node.left);
      if (node.resolvedType == TY_U8 || node.resolvedType == TY_F8E4M3 || node.resolvedType == TY_F8E5M2) { emitByte(b, 0x2d); emitU32(b, 0); emitU32(b, 0); } // i32.load8_u
      else if (node.resolvedType == TY_F16 || node.resolvedType == TY_BF16) { emitByte(b, 0x2f); emitU32(b, 1); emitU32(b, 0); } // i32.load16_u
      else if (node.resolvedType == TY_F64) { emitByte(b, 0x2b); emitU32(b, 3); emitU32(b, 0); } // f64.load
      else if (node.resolvedType == TY_F32) { emitByte(b, 0x2a); emitU32(b, 2); emitU32(b, 0); } // f32.load
      else if (node.resolvedType == TY_I64 || node.resolvedType == TY_U64) { emitByte(b, 0x29); emitU32(b, 3); emitU32(b, 0); } // i64.load
      else { emitByte(b, 0x28); emitU32(b, 2); emitU32(b, 0); } // i32.load
    }
    return;
  }

  if (k == NK_BINARY) {
    let op = node.op;
    // Short-circuit &&
    if (op == TK_ANDAND) {
      emitExpr(st, node.left);
      emitByte(b, 0x41); emitI32(b, 0); emitByte(b, 0x47); // != 0
      emitByte(b, 0x04); emitByte(b, 0x7f); // if (result i32)
      st.blockDepth += 1;
      emitExpr(st, node.right);
      emitByte(b, 0x41); emitI32(b, 0); emitByte(b, 0x47); // != 0
      emitByte(b, 0x05); // else
      emitByte(b, 0x41); emitI32(b, 0);
      emitByte(b, 0x0b); // end
      st.blockDepth -= 1;
      return;
    }
    // Short-circuit ||
    if (op == TK_OROR) {
      emitExpr(st, node.left);
      emitByte(b, 0x41); emitI32(b, 0); emitByte(b, 0x47); // != 0
      emitByte(b, 0x04); emitByte(b, 0x7f); // if (result i32)
      st.blockDepth += 1;
      emitByte(b, 0x41); emitI32(b, 1);
      emitByte(b, 0x05); // else
      emitExpr(st, node.right);
      emitByte(b, 0x41); emitI32(b, 0); emitByte(b, 0x47); // != 0
      emitByte(b, 0x0b); // end
      st.blockDepth -= 1;
      return;
    }

    emitExpr(st, node.left);
    let lt = changetype<AstNode>(node.left).resolvedType;
    if (node.intVal == TY_F64) {
      if (lt == TY_F32) emitByte(b, 0xbb);
      else if (lt == TY_I64) emitByte(b, 0xb9);
      else if (lt == TY_U64) emitByte(b, 0xba);
      else if (lt != TY_F64) emitByte(b, 0xb7);
    } else if (node.intVal == TY_F32) {
      if (lt == TY_F64) emitByte(b, 0xb6);
      else if (lt == TY_I64) emitByte(b, 0xb4);
      else if (lt == TY_U64) emitByte(b, 0xb5);
      else if (lt != TY_F32) emitByte(b, 0xb2);
    } else if ((node.intVal == TY_I64 || node.intVal == TY_U64) && lt != TY_I64 && lt != TY_U64) {
      emitByte(b, 0xad if (node.intVal == TY_U64 || lt == TY_U32) else 0xac); // i64.extend_i32_{u,s}
    }
    emitExpr(st, node.right);
    let rt = changetype<AstNode>(node.right).resolvedType;
    if (node.intVal == TY_F64) {
      if (rt == TY_F32) emitByte(b, 0xbb);
      else if (rt == TY_I64) emitByte(b, 0xb9);
      else if (rt == TY_U64) emitByte(b, 0xba);
      else if (rt != TY_F64) emitByte(b, 0xb7);
    } else if (node.intVal == TY_F32) {
      if (rt == TY_F64) emitByte(b, 0xb6);
      else if (rt == TY_I64) emitByte(b, 0xb4);
      else if (rt == TY_U64) emitByte(b, 0xb5);
      else if (rt != TY_F32) emitByte(b, 0xb2);
    } else if ((node.intVal == TY_I64 || node.intVal == TY_U64) && rt != TY_I64 && rt != TY_U64) {
      emitByte(b, 0xad if (node.intVal == TY_U64 || rt == TY_U32) else 0xac); // i64.extend_i32_{u,s}
    }

    if (node.intVal == TY_F64) {
      if (op == TK_PLUS) emitByte(b, 0xa0);
      else if (op == TK_MINUS) emitByte(b, 0xa1);
      else if (op == TK_STAR) emitByte(b, 0xa2);
      else if (op == TK_SLASH) emitByte(b, 0xa3);
      else if (op == TK_EQEQ) emitByte(b, 0x61);
      else if (op == TK_NEQ) emitByte(b, 0x62);
      else if (op == TK_LT) emitByte(b, 0x63);
      else if (op == TK_GT) emitByte(b, 0x64);
      else if (op == TK_LTE) emitByte(b, 0x65);
      else if (op == TK_GTE) emitByte(b, 0x66);
      return;
    }
    if (node.intVal == TY_F32) {
      if (op == TK_PLUS) emitByte(b, 0x92);
      else if (op == TK_MINUS) emitByte(b, 0x93);
      else if (op == TK_STAR) emitByte(b, 0x94);
      else if (op == TK_SLASH) emitByte(b, 0x95);
      else if (op == TK_EQEQ) emitByte(b, 0x5b);
      else if (op == TK_NEQ) emitByte(b, 0x5c);
      else if (op == TK_LT) emitByte(b, 0x5d);
      else if (op == TK_GT) emitByte(b, 0x5e);
      else if (op == TK_LTE) emitByte(b, 0x5f);
      else if (op == TK_GTE) emitByte(b, 0x60);
      return;
    }
    if (node.intVal == TY_I64 || node.intVal == TY_U64) {
      let isU64Op: bool = node.intVal == TY_U64;
      if (op == TK_PLUS) emitByte(b, 0x7c);
      else if (op == TK_MINUS) emitByte(b, 0x7d);
      else if (op == TK_STAR) emitByte(b, 0x7e);
      else if (op == TK_SLASH) emitByte(b, 0x80 if isU64Op else 0x7f);
      else if (op == TK_PERCENT) emitByte(b, 0x82 if isU64Op else 0x81);
      else if (op == TK_AMP) emitByte(b, 0x83);
      else if (op == TK_PIPE) emitByte(b, 0x84);
      else if (op == TK_CARET) emitByte(b, 0x85);
      else if (op == TK_SHL) emitByte(b, 0x86);
      else if (op == TK_SHR) emitByte(b, 0x88 if isU64Op else 0x87);
      else if (op == TK_EQEQ) emitByte(b, 0x51);
      else if (op == TK_NEQ) emitByte(b, 0x52);
      else if (op == TK_LT) emitByte(b, 0x54 if isU64Op else 0x53);
      else if (op == TK_GT) emitByte(b, 0x56 if isU64Op else 0x55);
      else if (op == TK_LTE) emitByte(b, 0x58 if isU64Op else 0x57);
      else if (op == TK_GTE) emitByte(b, 0x5a if isU64Op else 0x59);
      return;
    }

    let isU32Op: bool = (
      node.intVal == TY_U32 ||
      node.intVal == TY_USIZE ||
      isPtrType(node.intVal) ||
      lt == TY_U32 ||
      rt == TY_U32 ||
      lt == TY_USIZE ||
      rt == TY_USIZE ||
      isPtrType(lt) ||
      isPtrType(rt)
    );
    if (op == TK_PLUS) emitByte(b, 0x6a);
    else if (op == TK_MINUS) emitByte(b, 0x6b);
    else if (op == TK_STAR) emitByte(b, 0x6c);
    else if (op == TK_SLASH) emitByte(b, 0x6e if isU32Op else 0x6d);
    else if (op == TK_PERCENT) emitByte(b, 0x70 if isU32Op else 0x6f);
    else if (op == TK_AMP) emitByte(b, 0x71);
    else if (op == TK_PIPE) emitByte(b, 0x72);
    else if (op == TK_CARET) emitByte(b, 0x73);
    else if (op == TK_SHL) emitByte(b, 0x74);
    else if (op == TK_SHR) emitByte(b, 0x76 if (isU32Op || node.resolvedType == TY_U32 || node.resolvedType == TY_USIZE) else 0x75);
    else if (op == TK_EQEQ) emitByte(b, 0x46);
    else if (op == TK_NEQ) emitByte(b, 0x47);
    else if (op == TK_LT) emitByte(b, 0x49 if isU32Op else 0x48);
    else if (op == TK_GT) emitByte(b, 0x4b if isU32Op else 0x4a);
    else if (op == TK_LTE) emitByte(b, 0x4d if isU32Op else 0x4c);
    else if (op == TK_GTE) emitByte(b, 0x4f if isU32Op else 0x4e);
    return;
  }

  if (k == NK_BLOCK) {
    let c = node.firstChild;
    while (c != 0) {
      let nxt = changetype<AstNode>(c).next;
      if (nxt == 0) emitExpr(st, c);
      else emitStmt(st, c);
      c = nxt;
    }
    return;
  }
  if (k == NK_TERNARY) {
    emitExpr(st, node.left);
    emitByte(b, 0x04); emitByte(b, wasmValType(node.resolvedType));
    st.blockDepth += 1;
    emitExpr(st, node.right);
    emitByte(b, 0x05);
    emitExpr(st, node.extra);
    emitByte(b, 0x0b);
    st.blockDepth -= 1;
    return;
  }

  if (k == NK_MEMBER) {
    emitExpr(st, node.left);
    if (node.resolvedType == TY_U8 || node.resolvedType == TY_F8E4M3 || node.resolvedType == TY_F8E5M2) {
      emitByte(b, 0x2d); // i32.load8_u
      emitU32(b, 0);
    } else if (node.resolvedType == TY_F16 || node.resolvedType == TY_BF16) {
      emitByte(b, 0x2f); // i32.load16_u
      emitU32(b, 1);     // align 1
    } else if (node.resolvedType == TY_F64) {
      emitByte(b, 0x2b); // f64.load
      emitU32(b, 3);     // align 8
    } else if (node.resolvedType == TY_F32) {
      emitByte(b, 0x2a); // f32.load
      emitU32(b, 2);     // align 4
    } else if (node.resolvedType == TY_I64 || node.resolvedType == TY_U64) {
      emitByte(b, 0x29); // i64.load
      emitU32(b, 3);     // align 8
    } else {
      emitByte(b, 0x28); // i32.load
      emitU32(b, 2);     // align 4
    }
    emitU32(b, node.resolvedIdx); // offset
    return;
  }

  if (k == NK_ASSIGN) {
    let lhs = changetype<AstNode>(node.left);
    if (lhs.kind == NK_IDENT) {
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        emitExpr(st, node.left);
        emitExpr(st, node.right);
        if (lhs.resolvedType == TY_F64) {
          emitByte(b, 0xa0 if node.op == TK_PLUSEQ else 0xa1);
        } else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) {
          emitByte(b, 0x7c if node.op == TK_PLUSEQ else 0x7d);
        } else {
          emitByte(b, 0x6a if node.op == TK_PLUSEQ else 0x6b);
        }
      } else {
        emitExpr(st, node.right);
        let rTy = changetype<AstNode>(node.right).resolvedType;
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) emitByte(b, 0xad if (lhs.resolvedType == TY_U64 || rTy == TY_U32) else 0xac);
      }
      if (lhs.resolvedIdx >= 0) {
        emitByte(b, 0x22); // local.tee
        emitU32(b, lhs.resolvedIdx);
      } else {
        let gIdx = -(lhs.resolvedIdx + 1);
        emitByte(b, 0x24); // global.set
        emitU32(b, gIdx);
        emitByte(b, 0x23); // global.get
        emitU32(b, gIdx);
      }
    } else if (lhs.kind == NK_MEMBER) {
      emitExpr(st, lhs.left);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        emitExpr(st, node.left);
        emitExpr(st, node.right);
        if (lhs.resolvedType == TY_F64) {
          emitByte(b, 0xa0 if node.op == TK_PLUSEQ else 0xa1);
        } else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) {
          emitByte(b, 0x7c if node.op == TK_PLUSEQ else 0x7d);
        } else {
          emitByte(b, 0x6a if node.op == TK_PLUSEQ else 0x6b);
        }
      } else {
        emitExpr(st, node.right);
        let rTy = changetype<AstNode>(node.right).resolvedType;
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) emitByte(b, 0xad if (lhs.resolvedType == TY_U64 || rTy == TY_U32) else 0xac);
      }
      if (lhs.resolvedType == TY_U8 || lhs.resolvedType == TY_F8E4M3 || lhs.resolvedType == TY_F8E5M2) {
        emitByte(b, 0x3a); // i32.store8
        emitU32(b, 0);
      } else if (lhs.resolvedType == TY_F16 || lhs.resolvedType == TY_BF16) {
        emitByte(b, 0x3b); // i32.store16
        emitU32(b, 1);
      } else if (lhs.resolvedType == TY_F64) {
        emitByte(b, 0x39); // f64.store
        emitU32(b, 3);
      } else if (lhs.resolvedType == TY_F32) {
        emitByte(b, 0x38); // f32.store
        emitU32(b, 2);
      } else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) {
        emitByte(b, 0x37); // i64.store
        emitU32(b, 3);
      } else {
        emitByte(b, 0x36); // i32.store
        emitU32(b, 2);
      }
      emitU32(b, lhs.resolvedIdx);
      // Dummy 0 on stack
      emitByte(b, 0x41);
      emitI32(b, 0);
    } else if (lhs.kind == NK_INDEX) {
      let elemSize = lhs.resolvedIdx if lhs.resolvedIdx > 0 else 4;
      emitExpr(st, lhs.left);
      emitExpr(st, lhs.right);
      if (elemSize > 1) {
        emitByte(b, 0x41); emitI32(b, elemSize);
        emitByte(b, 0x6c); // i32.mul
      }
      emitByte(b, 0x6a); // i32.add
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        emitExpr(st, node.left);
        emitExpr(st, node.right);
        let rTy = changetype<AstNode>(node.right).resolvedType;
        if (lhs.resolvedType == TY_I64 && rTy != TY_I64) emitByte(b, 0xac);
        else if (lhs.resolvedType == TY_F32 && rTy == TY_F64) emitByte(b, 0xb6);
        else if (lhs.resolvedType == TY_F64 && rTy != TY_F64) emitByte(b, 0xbb if rTy == TY_F32 else 0xb7);
        if (lhs.resolvedType == TY_F64) {
          emitByte(b, 0xa0 if node.op == TK_PLUSEQ else 0xa1);
        } else if (lhs.resolvedType == TY_F32) {
          emitByte(b, 0x92 if node.op == TK_PLUSEQ else 0x93);
        } else if (lhs.resolvedType == TY_I64) {
          emitByte(b, 0x7c if node.op == TK_PLUSEQ else 0x7d);
        } else {
          emitByte(b, 0x6a if node.op == TK_PLUSEQ else 0x6b);
        }
      } else {
        emitExpr(st, node.right);
        let rTy = changetype<AstNode>(node.right).resolvedType;
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) emitByte(b, 0xad if (lhs.resolvedType == TY_U64 || rTy == TY_U32) else 0xac);
        else if (lhs.resolvedType == TY_F32 && rTy == TY_F64) emitByte(b, 0xb6);
        else if (lhs.resolvedType == TY_F64 && rTy != TY_F64) emitByte(b, 0xbb if rTy == TY_F32 else 0xb7);
      }
      if (lhs.resolvedType == TY_U8 || lhs.resolvedType == TY_F8E4M3 || lhs.resolvedType == TY_F8E5M2) { emitByte(b, 0x3a); emitU32(b, 0); emitU32(b, 0); }
      else if (lhs.resolvedType == TY_F16 || lhs.resolvedType == TY_BF16) { emitByte(b, 0x3b); emitU32(b, 1); emitU32(b, 0); }
      else if (lhs.resolvedType == TY_F64) { emitByte(b, 0x39); emitU32(b, 3); emitU32(b, 0); }
      else if (lhs.resolvedType == TY_F32) { emitByte(b, 0x38); emitU32(b, 2); emitU32(b, 0); }
      else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) { emitByte(b, 0x37); emitU32(b, 3); emitU32(b, 0); }
      else { emitByte(b, 0x36); emitU32(b, 2); emitU32(b, 0); }
      emitByte(b, 0x41);
      emitI32(b, 0);
    } else if (lhs.kind == NK_UNARY && lhs.op == TK_STAR) {
      emitExpr(st, lhs.left);
      emitExpr(st, node.right);
      let rTy = changetype<AstNode>(node.right).resolvedType;
      if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) emitByte(b, 0xad if (lhs.resolvedType == TY_U64 || rTy == TY_U32) else 0xac);
      else if (lhs.resolvedType == TY_F32 && rTy == TY_F64) emitByte(b, 0xb6);
      else if (lhs.resolvedType == TY_F64 && rTy != TY_F64) emitByte(b, 0xbb if rTy == TY_F32 else 0xb7);
      if (lhs.resolvedType == TY_U8 || lhs.resolvedType == TY_F8E4M3 || lhs.resolvedType == TY_F8E5M2) { emitByte(b, 0x3a); emitU32(b, 0); emitU32(b, 0); }
      else if (lhs.resolvedType == TY_F16 || lhs.resolvedType == TY_BF16) { emitByte(b, 0x3b); emitU32(b, 1); emitU32(b, 0); }
      else if (lhs.resolvedType == TY_F64) { emitByte(b, 0x39); emitU32(b, 3); emitU32(b, 0); }
      else if (lhs.resolvedType == TY_F32) { emitByte(b, 0x38); emitU32(b, 2); emitU32(b, 0); }
      else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) { emitByte(b, 0x37); emitU32(b, 3); emitU32(b, 0); }
      else { emitByte(b, 0x36); emitU32(b, 2); emitU32(b, 0); }
      emitByte(b, 0x41);
      emitI32(b, 0);
    }
    return;
  }

  if (k == NK_CALL) {
    // Builtins
    if (node.resolvedIdx == -2) {
      // load<T>(ptr)
      emitExpr(st, node.firstChild);
      if (node.resolvedType == TY_U8 || node.resolvedType == TY_F8E4M3 || node.resolvedType == TY_F8E5M2) {
        emitByte(b, 0x2d); emitU32(b, 0); emitU32(b, 0);
      } else if (node.resolvedType == TY_F16 || node.resolvedType == TY_BF16) {
        emitByte(b, 0x2f); emitU32(b, 1); emitU32(b, 0);
      } else if (node.resolvedType == TY_F64) {
        emitByte(b, 0x2b); emitU32(b, 0); emitU32(b, 0);
      } else if (node.resolvedType == TY_F32) {
        emitByte(b, 0x2a); emitU32(b, 0); emitU32(b, 0); // f32.load
      } else if (node.resolvedType == TY_I64 || node.resolvedType == TY_U64) {
        emitByte(b, 0x29); emitU32(b, 0); emitU32(b, 0); // i64.load
      } else {
        emitByte(b, 0x28); emitU32(b, 0); emitU32(b, 0);
      }
      return;
    }
    if (node.resolvedIdx == -3) {
      // store<T>(ptr, val)
      let arg0 = node.firstChild;
      let arg1 = changetype<AstNode>(arg0).next;
      emitExpr(st, arg0);
      emitExpr(st, arg1);
      let storeTy = changetype<AstNode>(node.extra).resolvedType if node.extra != 0 else 1;
      if (storeTy == TY_U8 || storeTy == TY_F8E4M3 || storeTy == TY_F8E5M2) {
        emitByte(b, 0x3a); emitU32(b, 0); emitU32(b, 0);
      } else if (storeTy == TY_F16 || storeTy == TY_BF16) {
        emitByte(b, 0x3b); emitU32(b, 1); emitU32(b, 0);
      } else if (storeTy == TY_F64) {
        emitByte(b, 0x39); emitU32(b, 0); emitU32(b, 0);
      } else if (storeTy == TY_F32) {
        emitByte(b, 0x38); emitU32(b, 0); emitU32(b, 0); // f32.store
      } else if (storeTy == TY_I64 || storeTy == TY_U64) {
        emitByte(b, 0x37); emitU32(b, 0); emitU32(b, 0); // i64.store
      } else {
        emitByte(b, 0x36); emitU32(b, 0); emitU32(b, 0);
      }
      return;
    }
    if (node.resolvedIdx == -4) {
      // changetype<T>(ptr)
      emitExpr(st, node.firstChild);
      return;
    }
    if (node.resolvedIdx == -5) {
      // memory.grow(pages)
      emitExpr(st, node.firstChild);
      emitByte(b, 0x40);
      emitByte(b, 0x00);
      return;
    }
    if (node.resolvedIdx == -30) {
      // memory.copy(dst, src, len) -> 0xfc 0x0a 0x00 0x00
      let a0 = node.firstChild;
      let a1 = changetype<AstNode>(a0).next if a0 != 0 else 0;
      let a2 = changetype<AstNode>(a1).next if a1 != 0 else 0;
      emitExpr(st, a0);
      emitExpr(st, a1);
      emitExpr(st, a2);
      emitByte(b, 0xfc);
      emitByte(b, 0x0a);
      emitByte(b, 0x00);
      emitByte(b, 0x00);
      return;
    }
    if (node.resolvedIdx == -31) {
      // memory.fill(dst, val, len) -> 0xfc 0x0b 0x00
      let a0 = node.firstChild;
      let a1 = changetype<AstNode>(a0).next if a0 != 0 else 0;
      let a2 = changetype<AstNode>(a1).next if a1 != 0 else 0;
      emitExpr(st, a0);
      emitExpr(st, a1);
      emitExpr(st, a2);
      emitByte(b, 0xfc);
      emitByte(b, 0x0b);
      emitByte(b, 0x00);
      return;
    }
    if (node.resolvedIdx == -20) {
      // atomicLoad<T>(ptr, order)
      let arg0 = node.firstChild;
      let arg1 = changetype<AstNode>(arg0).next if arg0 != 0 else 0;
      let elemTy = atomicElemTypeS0(node, arg0, 0);
      emitExpr(st, arg0);
      if (arg1 != 0 && changetype<AstNode>(arg1).kind != NK_INT) {
        emitExpr(st, arg1);
        emitByte(b, 0x1a); // drop
      }
      emitByte(b, 0xfe);
      if (elemTy == TY_I64) {
        emitByte(b, 0x11); emitU32(b, 3); emitU32(b, 0);
      } else {
        emitByte(b, 0x10); emitU32(b, 2); emitU32(b, 0);
      }
      return;
    }
    if (node.resolvedIdx == -21) {
      // atomicStore<T>(ptr, val, order)
      let arg0 = node.firstChild;
      let arg1 = changetype<AstNode>(arg0).next if arg0 != 0 else 0;
      let arg2 = changetype<AstNode>(arg1).next if arg1 != 0 else 0;
      let elemTy = atomicElemTypeS0(node, arg0, arg1);
      emitExpr(st, arg0);
      emitExpr(st, arg1);
      if (arg2 != 0 && changetype<AstNode>(arg2).kind != NK_INT) {
        emitExpr(st, arg2);
        emitByte(b, 0x1a); // drop
      }
      emitByte(b, 0xfe);
      if (elemTy == TY_I64) {
        emitByte(b, 0x18); emitU32(b, 3); emitU32(b, 0);
      } else {
        emitByte(b, 0x17); emitU32(b, 2); emitU32(b, 0);
      }
      return;
    }
    if (node.resolvedIdx == -22) {
      // atomicCas<T>(ptr, expected, desired, order)
      let arg0 = node.firstChild;
      let arg1 = changetype<AstNode>(arg0).next if arg0 != 0 else 0;
      let arg2 = changetype<AstNode>(arg1).next if arg1 != 0 else 0;
      let arg3 = changetype<AstNode>(arg2).next if arg2 != 0 else 0;
      let elemTy = atomicElemTypeS0(node, arg0, arg1);
      emitExpr(st, arg0);
      emitExpr(st, arg1);
      emitExpr(st, arg2);
      if (arg3 != 0 && changetype<AstNode>(arg3).kind != NK_INT) {
        emitExpr(st, arg3);
        emitByte(b, 0x1a); // drop
      }
      emitByte(b, 0xfe);
      if (elemTy == TY_I64) {
        emitByte(b, 0x49); emitU32(b, 3); emitU32(b, 0);
      } else {
        emitByte(b, 0x48); emitU32(b, 2); emitU32(b, 0);
      }
      return;
    }
    if (node.resolvedIdx == -23) {
      // atomicAdd<T>(ptr, delta, order)
      let arg0 = node.firstChild;
      let arg1 = changetype<AstNode>(arg0).next if arg0 != 0 else 0;
      let arg2 = changetype<AstNode>(arg1).next if arg1 != 0 else 0;
      let elemTy = atomicElemTypeS0(node, arg0, arg1);
      emitExpr(st, arg0);
      emitExpr(st, arg1);
      if (arg2 != 0 && changetype<AstNode>(arg2).kind != NK_INT) {
        emitExpr(st, arg2);
        emitByte(b, 0x1a); // drop
      }
      emitByte(b, 0xfe);
      if (elemTy == TY_I64) {
        emitByte(b, 0x1f); emitU32(b, 3); emitU32(b, 0);
      } else {
        emitByte(b, 0x1e); emitU32(b, 2); emitU32(b, 0);
      }
      return;
    }
    if (node.resolvedIdx == -24) {
      // fence(order)
      if (node.firstChild != 0 && changetype<AstNode>(node.firstChild).kind != NK_INT) {
        emitExpr(st, node.firstChild);
        emitByte(b, 0x1a); // drop
      }
      emitByte(b, 0xfe);
      emitByte(b, 0x03);
      emitByte(b, 0x00);
      return;
    }
    if (node.resolvedIdx == -25) {
      // atomicWait32(ptr, expected, timeoutNs) -> memory.atomic.wait32 (0xfe 0x01)
      let arg0 = node.firstChild;
      let arg1 = changetype<AstNode>(arg0).next if arg0 != 0 else 0;
      let arg2 = changetype<AstNode>(arg1).next if arg1 != 0 else 0;
      emitExpr(st, arg0);
      emitExpr(st, arg1);
      if (arg2 != 0 && changetype<AstNode>(arg2).resolvedType != TY_I64) {
        emitExpr(st, arg2);
        emitByte(b, 0xac); // i64.extend_i32_s
      } else if (arg2 != 0) {
        emitExpr(st, arg2);
      } else {
        emitByte(b, 0x42); emitI32(b, -1); // i64.const -1
      }
      emitByte(b, 0xfe);
      emitByte(b, 0x01); emitU32(b, 2); emitU32(b, 0);
      return;
    }
    if (node.resolvedIdx == -26) {
      // atomicNotify(ptr, count) -> memory.atomic.notify (0xfe 0x00)
      let arg0 = node.firstChild;
      let arg1 = changetype<AstNode>(arg0).next if arg0 != 0 else 0;
      emitExpr(st, arg0);
      if (arg1 != 0) emitExpr(st, arg1);
      else { emitByte(b, 0x41); emitI32(b, -1); }
      emitByte(b, 0xfe);
      emitByte(b, 0x00); emitU32(b, 2); emitU32(b, 0);
      return;
    }
    if (node.resolvedIdx == -27) {
      // threadYield() -> no-op
      return;
    }
    if (node.resolvedIdx == -28) {
      // threadSpawn(workerFn, stackTop, argPtr)
      let a0 = node.firstChild;
      let a1 = changetype<AstNode>(a0).next if a0 != 0 else 0;
      let a2 = changetype<AstNode>(a1).next if a1 != 0 else 0;
      if (st.spawnFnIdx >= 0 && a0 != 0) {
        let a0Node = changetype<AstNode>(a0);
        if (a0Node.kind == NK_IDENT) {
          let wIdx = a0Node.resolvedIdx;
          if (st.threadShift > 0 && wIdx >= st.impCount) wIdx += st.threadShift;
          emitByte(b, 0x41); emitI32(b, wIdx);
        } else {
          emitExpr(st, a0);
        }
        if (a1 != 0) {
          emitExpr(st, a1);
          if (changetype<AstNode>(a1).resolvedType != TY_VOID) emitByte(b, 0x1a);
        }
        if (a2 != 0) emitExpr(st, a2);
        else { emitByte(b, 0x41); emitI32(b, 0); }
        emitByte(b, 0x10); emitU32(b, st.spawnFnIdx);
        return;
      }
      let a = a1;
      while (a != 0) {
        emitExpr(st, a);
        if (changetype<AstNode>(a).resolvedType != TY_VOID) emitByte(b, 0x1a);
        a = changetype<AstNode>(a).next;
      }
      emitByte(b, 0x41); emitI32(b, 0);
      return;
    }
    if (node.resolvedIdx == -52) {
      // atomicWait64(ptr, expected, timeoutNs) -> memory.atomic.wait64 (0xfe 0x02)
      let arg0 = node.firstChild;
      let arg1 = changetype<AstNode>(arg0).next if arg0 != 0 else 0;
      let arg2 = changetype<AstNode>(arg1).next if arg1 != 0 else 0;
      emitExpr(st, arg0);
      emitExpr(st, arg1);
      if (arg2 != 0 && changetype<AstNode>(arg2).resolvedType != TY_I64) {
        emitExpr(st, arg2);
        emitByte(b, 0xac); // i64.extend_i32_s
      } else if (arg2 != 0) {
        emitExpr(st, arg2);
      } else {
        emitByte(b, 0x42); emitI32(b, -1); // i64.const -1
      }
      emitByte(b, 0xfe);
      emitByte(b, 0x02); emitU32(b, 3); emitU32(b, 0);
      return;
    }
    if (node.resolvedIdx == -53) {
      // subgroup_ballot(pred) -> drop arg, push i32.const 0 on CPU/WASM
      if (node.firstChild != 0) {
        emitExpr(st, node.firstChild);
        if (changetype<AstNode>(node.firstChild).resolvedType != TY_VOID) emitByte(b, 0x1a);
      }
      emitByte(b, 0x41); emitI32(b, 0);
      return;
    }
    if (node.resolvedIdx == -54) {
      // threadId() -> call host_thread_id in shared-memory mode, else 0
      if (st.tidFnIdx >= 0) {
        emitByte(b, 0x10); emitU32(b, st.tidFnIdx);
      } else {
        emitByte(b, 0x41); emitI32(b, 0);
      }
      return;
    }
    if (node.resolvedIdx == -55) {
      // callIndirect1(fnPtr, arg0) -> (i32) -> i32
      let a0 = node.firstChild;
      let a1 = changetype<AstNode>(a0).next if a0 != 0 else 0;
      if (a1 != 0) emitExpr(st, a1);
      else { emitByte(b, 0x41); emitI32(b, 0); }
      if (a0 != 0) emitExpr(st, a0);
      else { emitByte(b, 0x41); emitI32(b, 0); }
      emitByte(b, 0x11); emitU32(b, st.typeCall1Idx); emitByte(b, 0x00);
      return;
    }
    if (node.resolvedIdx == -56) {
      // callIndirectRange(fnPtr, lo, hi, ctx) -> (i32, i32, i32) -> i32
      let a0 = node.firstChild;
      let a1 = changetype<AstNode>(a0).next if a0 != 0 else 0;
      let a2 = changetype<AstNode>(a1).next if a1 != 0 else 0;
      let a3 = changetype<AstNode>(a2).next if a2 != 0 else 0;
      if (a1 != 0) emitExpr(st, a1);
      else { emitByte(b, 0x41); emitI32(b, 0); }
      if (a2 != 0) emitExpr(st, a2);
      else { emitByte(b, 0x41); emitI32(b, 0); }
      if (a3 != 0) emitExpr(st, a3);
      else { emitByte(b, 0x41); emitI32(b, 0); }
      if (a0 != 0) emitExpr(st, a0);
      else { emitByte(b, 0x41); emitI32(b, 0); }
      emitByte(b, 0x11); emitU32(b, st.typeCallRangeIdx); emitByte(b, 0x00);
      return;
    }
    if (node.resolvedIdx <= -45 && node.resolvedIdx >= -49 && node.firstChild != 0) {
      // atomicExchange (-45), atomicAnd (-46), atomicOr (-47), atomicXor (-48), atomicSub (-49)
      let arg0 = node.firstChild;
      let arg1 = changetype<AstNode>(arg0).next if arg0 != 0 else 0;
      let arg2 = changetype<AstNode>(arg1).next if arg1 != 0 else 0;
      let elemTy = atomicElemTypeS0(node, arg0, arg1);
      emitExpr(st, arg0);
      emitExpr(st, arg1);
      if (arg2 != 0 && changetype<AstNode>(arg2).kind != NK_INT) {
        emitExpr(st, arg2);
        emitByte(b, 0x1a); // drop
      }
      emitByte(b, 0xfe);
      let is64: bool = elemTy == TY_I64;
      let op32: i32 = 0x41;
      if (node.resolvedIdx == -46) op32 = 0x2c;
      else if (node.resolvedIdx == -47) op32 = 0x33;
      else if (node.resolvedIdx == -48) op32 = 0x3a;
      else if (node.resolvedIdx == -49) op32 = 0x25;
      if (is64) {
        emitByte(b, op32 + 1); emitU32(b, 3); emitU32(b, 0);
      } else {
        emitByte(b, op32); emitU32(b, 2); emitU32(b, 0);
      }
      return;
    }
    if ((node.resolvedIdx == -50 || node.resolvedIdx == -51) && node.firstChild != 0) {
      // atomicMin (-50) / atomicMax (-51) via lock-free atomic CAS loop
      let arg0 = node.firstChild;
      let arg1 = changetype<AstNode>(arg0).next if arg0 != 0 else 0;
      let arg2 = changetype<AstNode>(arg1).next if arg1 != 0 else 0;
      let elemTy = atomicElemTypeS0(node, arg0, arg1);
      let is64: bool = elemTy == TY_I64;
      let isMax: bool = node.resolvedIdx == -51;
      let ptrLoc: i32 = st.rmwPtrLocal if st.hasExplicitRmwLocals != 0 else (st.scratchLocal + 2);
      emitExpr(st, arg0);
      emitExpr(st, arg1);
      if (arg2 != 0 && changetype<AstNode>(arg2).kind != NK_INT) {
        emitExpr(st, arg2);
        emitByte(b, 0x1a); // drop
      }
      if (is64) {
        let base64: i32 = st.rmw64BaseLocal if st.hasExplicitRmwLocals != 0 else (st.scratchLocal + 6);
        let val64Loc: i32 = base64;
        let old64Loc: i32 = base64 + 1;
        let des64Loc: i32 = base64 + 2;
        emitByte(b, 0x21); emitU32(b, val64Loc);
        emitByte(b, 0x21); emitU32(b, ptrLoc);
        emitByte(b, 0x20); emitU32(b, ptrLoc);
        emitByte(b, 0xfe); emitByte(b, 0x11); emitU32(b, 3); emitU32(b, 0); // i64.atomic.load
        emitByte(b, 0x21); emitU32(b, old64Loc);
        emitByte(b, 0x03); emitByte(b, 0x40); // loop
        emitByte(b, 0x20); emitU32(b, val64Loc);
        emitByte(b, 0x20); emitU32(b, old64Loc);
        emitByte(b, 0x20); emitU32(b, val64Loc);
        emitByte(b, 0x20); emitU32(b, old64Loc);
        emitByte(b, 0x55 if isMax else 0x53); // i64.gt_s / i64.lt_s
        emitByte(b, 0x1b); // select
        emitByte(b, 0x21); emitU32(b, des64Loc);
        emitByte(b, 0x20); emitU32(b, ptrLoc);
        emitByte(b, 0x20); emitU32(b, old64Loc);
        emitByte(b, 0x20); emitU32(b, des64Loc);
        emitByte(b, 0xfe); emitByte(b, 0x49); emitU32(b, 3); emitU32(b, 0); // i64.atomic.rmw.cmpxchg
        emitByte(b, 0x22); emitU32(b, des64Loc); // tee prev
        emitByte(b, 0x20); emitU32(b, old64Loc);
        emitByte(b, 0x52); // i64.ne
        emitByte(b, 0x04); emitByte(b, 0x40); // if
        emitByte(b, 0x20); emitU32(b, des64Loc);
        emitByte(b, 0x21); emitU32(b, old64Loc);
        emitByte(b, 0x0c); emitU32(b, 1); // br loop
        emitByte(b, 0x0b); // end if
        emitByte(b, 0x0b); // end loop
        emitByte(b, 0x20); emitU32(b, des64Loc);
      } else {
        let base32: i32 = st.rmw32BaseLocal if st.hasExplicitRmwLocals != 0 else (st.scratchLocal + 3);
        let val32Loc: i32 = base32;
        let old32Loc: i32 = base32 + 1;
        let des32Loc: i32 = base32 + 2;
        let cmpOp: i32 = ( 0x4b if isMax else 0x49) if elemTy == TY_U32 else ( 0x4a if isMax else 0x48);
        emitByte(b, 0x21); emitU32(b, val32Loc);
        emitByte(b, 0x21); emitU32(b, ptrLoc);
        emitByte(b, 0x20); emitU32(b, ptrLoc);
        emitByte(b, 0xfe); emitByte(b, 0x10); emitU32(b, 2); emitU32(b, 0); // i32.atomic.load
        emitByte(b, 0x21); emitU32(b, old32Loc);
        emitByte(b, 0x03); emitByte(b, 0x40); // loop
        emitByte(b, 0x20); emitU32(b, val32Loc);
        emitByte(b, 0x20); emitU32(b, old32Loc);
        emitByte(b, 0x20); emitU32(b, val32Loc);
        emitByte(b, 0x20); emitU32(b, old32Loc);
        emitByte(b, cmpOp);
        emitByte(b, 0x1b); // select
        emitByte(b, 0x21); emitU32(b, des32Loc);
        emitByte(b, 0x20); emitU32(b, ptrLoc);
        emitByte(b, 0x20); emitU32(b, old32Loc);
        emitByte(b, 0x20); emitU32(b, des32Loc);
        emitByte(b, 0xfe); emitByte(b, 0x48); emitU32(b, 2); emitU32(b, 0); // i32.atomic.rmw.cmpxchg
        emitByte(b, 0x22); emitU32(b, des32Loc); // tee prev
        emitByte(b, 0x20); emitU32(b, old32Loc);
        emitByte(b, 0x47); // i32.ne
        emitByte(b, 0x04); emitByte(b, 0x40); // if
        emitByte(b, 0x20); emitU32(b, des32Loc);
        emitByte(b, 0x21); emitU32(b, old32Loc);
        emitByte(b, 0x0c); emitU32(b, 1); // br loop
        emitByte(b, 0x0b); // end if
        emitByte(b, 0x0b); // end loop
        emitByte(b, 0x20); emitU32(b, des32Loc);
      }
      return;
    }
    if (node.resolvedIdx == -36) {
      // workgroup_barrier() -> no-op on single-lane CPU/WASM
      return;
    }
    if (node.resolvedIdx == -37) {
      // subgroup_reduce_add_f32(val) -> single-lane returns val
      if (node.firstChild != 0) emitExpr(st, node.firstChild);
      else { emitByte(b, 0x43); emitF32(b, 0.0); }
      return;
    }
    if (node.resolvedIdx == -38) {
      // subgroup_shuffle_f32(val, lane) -> single-lane drops lane, returns val
      if (node.firstChild != 0) {
        emitExpr(st, node.firstChild);
        let laneArg = changetype<AstNode>(node.firstChild).next;
        if (laneArg != 0) { emitExpr(st, laneArg); emitByte(b, 0x1a); }
      } else {
        emitByte(b, 0x43); emitF32(b, 0.0);
      }
      return;
    }
    if (node.resolvedIdx == -53) {
      // subgroup_ballot(pred) -> single-lane returns 1 if pred != 0 else 0
      if (node.firstChild != 0) {
        emitExpr(st, node.firstChild);
        emitByte(b, 0x41); emitI32(b, 0);
        emitByte(b, 0x47); // i32.ne
      } else {
        emitByte(b, 0x41); emitI32(b, 0);
      }
      return;
    }
    if (node.resolvedIdx == -39) {
      // workgroupLoadF32(idx) -> drop idx, push f32.const 0.0 fallback on CPU/WASM
      if (node.firstChild != 0) {
        emitExpr(st, node.firstChild);
        emitByte(b, 0x1a);
      }
      emitByte(b, 0x43); emitF32(b, 0.0);
      return;
    }
    if (node.resolvedIdx == -40) {
      // workgroupStoreF32(idx, val) -> drop args on CPU/WASM
      let a = node.firstChild;
      while (a != 0) {
        emitExpr(st, a);
        if (changetype<AstNode>(a).resolvedType != TY_VOID) emitByte(b, 0x1a);
        a = changetype<AstNode>(a).next;
      }
      return;
    }
    if (node.resolvedIdx <= -90 && node.resolvedIdx >= -93) {
      emitByte(b, 0x41); emitI32(b, 0);
      return;
    }
    if (node.resolvedIdx == -94) {
      emitByte(b, 0x41); emitI32(b, 32);
      return;
    }
    if (node.resolvedIdx == -95) {
      // mma_f32(a, b, acc) -> a * b + acc
      let a0 = node.firstChild;
      let a1 = changetype<AstNode>(a0).next if a0 != 0 else 0;
      let a2 = changetype<AstNode>(a1).next if a1 != 0 else 0;
      if (a0 != 0 && a1 != 0 && a2 != 0) {
        emitExpr(st, a0);
        emitExpr(st, a1);
        emitByte(b, 0x94); // f32.mul
        emitExpr(st, a2);
        emitByte(b, 0x92); // f32.add
      } else {
        emitByte(b, 0x43); emitF32(b, 0.0);
      }
      return;
    }
    if (node.resolvedIdx == -41) {
      emitByte(b, 0x41); emitI32(b, st.symPtrAddr);
      return;
    }
    if (node.resolvedIdx == -42) {
      emitByte(b, 0x41); emitI32(b, st.symCount);
      return;
    }
    if (node.resolvedIdx == -43) {
      emitByte(b, 0x41); emitI32(b, st.propPtrAddr);
      return;
    }
    if (node.resolvedIdx == -44) {
      emitByte(b, 0x41); emitI32(b, st.propCount);
      return;
    }
    if (node.resolvedIdx == -60) {
      // volatileLoad<T>(ptr)
      emitExpr(st, node.firstChild);
      if (node.resolvedType == TY_U8 || node.resolvedType == TY_F8E4M3 || node.resolvedType == TY_F8E5M2) {
        emitByte(b, 0x2d); emitU32(b, 0); emitU32(b, 0);
      } else if (node.resolvedType == TY_F16 || node.resolvedType == TY_BF16) {
        emitByte(b, 0x2f); emitU32(b, 1); emitU32(b, 0);
      } else if (node.resolvedType == TY_F64) {
        emitByte(b, 0x2b); emitU32(b, 0); emitU32(b, 0);
      } else if (node.resolvedType == TY_F32) {
        emitByte(b, 0x2a); emitU32(b, 0); emitU32(b, 0);
      } else if (node.resolvedType == TY_I64) {
        emitByte(b, 0x29); emitU32(b, 0); emitU32(b, 0);
      } else {
        emitByte(b, 0x28); emitU32(b, 0); emitU32(b, 0);
      }
      return;
    }
    if (node.resolvedIdx == -61) {
      // volatileStore<T>(ptr, val)
      let arg0 = node.firstChild;
      let arg1 = changetype<AstNode>(arg0).next if arg0 != 0 else 0;
      emitExpr(st, arg0);
      emitExpr(st, arg1);
      let storeTy = changetype<AstNode>(node.extra).resolvedType if node.extra != 0 else TY_I32;
      if (node.extra == 0 && arg0 != 0) {
        let pTy = changetype<AstNode>(arg0).resolvedType;
        if (isPtrType(pTy)) storeTy = ptrElemType(pTy);
        else if (arg1 != 0) storeTy = changetype<AstNode>(arg1).resolvedType;
      }
      if (storeTy == TY_U8 || storeTy == TY_F8E4M3 || storeTy == TY_F8E5M2) {
        emitByte(b, 0x3a); emitU32(b, 0); emitU32(b, 0);
      } else if (storeTy == TY_F16 || storeTy == TY_BF16) {
        emitByte(b, 0x3b); emitU32(b, 1); emitU32(b, 0);
      } else if (storeTy == TY_F64) {
        emitByte(b, 0x39); emitU32(b, 0); emitU32(b, 0);
      } else if (storeTy == TY_F32) {
        emitByte(b, 0x38); emitU32(b, 0); emitU32(b, 0);
      } else if (storeTy == TY_I64) {
        emitByte(b, 0x37); emitU32(b, 0); emitU32(b, 0);
      } else {
        emitByte(b, 0x36); emitU32(b, 0); emitU32(b, 0);
      }
      return;
    }
    if (node.resolvedIdx == -62 || node.resolvedIdx == -65 || node.resolvedIdx == -66 || node.resolvedIdx == -67) {
      // ioBarrier / cli / sti / hlt -> no-op on WASM
      return;
    }
    if (node.resolvedIdx == -64 || node.resolvedIdx == -69 || node.resolvedIdx == -70 || node.resolvedIdx == -72 || node.resolvedIdx == -74 || node.resolvedIdx == -75 || node.resolvedIdx == -77 || node.resolvedIdx == -78 || node.resolvedIdx == -79 || node.resolvedIdx == -81 || node.resolvedIdx == -84) {
      // outb / writeCr3 / invlpg / wrmsr / lidt / lgdt / setBasepri / intTrigger / ltr / outl / outw -> drop args on WASM
      let a = node.firstChild;
      while (a != 0) {
        emitExpr(st, a);
        if (changetype<AstNode>(a).resolvedType != TY_VOID) emitByte(b, 0x1a);
        a = changetype<AstNode>(a).next;
      }
      return;
    }
    if (node.resolvedIdx == -76) {
      // fnAddr(fnIdent) -> i32.const adjusted wasmIdx
      let fIdx = node.intVal;
      if (st.threadShift > 0 && fIdx >= st.impCount) fIdx += st.threadShift;
      emitByte(b, 0x41); emitI32(b, fIdx);
      return;
    }
    if (node.resolvedIdx == -63 || node.resolvedIdx == -80 || node.resolvedIdx == -83) {
      // inb(port) / inl(port) / inw(port) -> drop arg0, push i32.const 0
      if (node.firstChild != 0) {
        emitExpr(st, node.firstChild);
        if (changetype<AstNode>(node.firstChild).resolvedType != TY_VOID) emitByte(b, 0x1a);
      }
      emitByte(b, 0x41); emitByte(b, 0x00);
      return;
    }
    if (node.resolvedIdx == -68 || node.resolvedIdx == -73 || node.resolvedIdx == -82) {
      // readCr3 / rdtsc / readCr2 -> i64.const 0
      emitByte(b, 0x42); emitByte(b, 0x00);
      return;
    }
    if (node.resolvedIdx == -71) {
      // rdmsr(msr) -> drop arg0, push i64.const 0
      if (node.firstChild != 0) {
        emitExpr(st, node.firstChild);
        if (changetype<AstNode>(node.firstChild).resolvedType != TY_VOID) emitByte(b, 0x1a);
      }
      emitByte(b, 0x42); emitByte(b, 0x00);
      return;
    }
    if (node.resolvedIdx == -85) {
      // syscall(nr, ...) -> drop args, push i64.const -1
      let a = node.firstChild;
      while (a != 0) {
        emitExpr(st, a);
        if (changetype<AstNode>(a).resolvedType != TY_VOID) emitByte(b, 0x1a);
        a = changetype<AstNode>(a).next;
      }
      emitByte(b, 0x42); emitByte(b, 0x7f);
      return;
    }
    if (node.resolvedIdx == -86) {
      // targetMode() -> i32.const 0 (WASM)
      emitByte(b, 0x41); emitByte(b, 0x00);
      return;
    }
    if (node.resolvedIdx == -87) {
      // callPtr(fnPtr, ...) -> drop args, push i64.const 0
      let a = node.firstChild;
      while (a != 0) {
        emitExpr(st, a);
        if (changetype<AstNode>(a).resolvedType != TY_VOID) emitByte(b, 0x1a);
        a = changetype<AstNode>(a).next;
      }
      emitByte(b, 0x42); emitByte(b, 0x00);
      return;
    }
    if (node.resolvedIdx == -88) {
      // embedBytes("path") -> i32.const 0 fallback
      emitByte(b, 0x41); emitByte(b, 0x00);
      return;
    }

    let arg = node.firstChild;
    while (arg != 0) {
      emitExpr(st, arg);
      arg = changetype<AstNode>(arg).next;
    }
    let callIdx = node.resolvedIdx;
    if (st.threadShift > 0 && callIdx >= st.impCount) callIdx += st.threadShift;
    emitByte(b, 0x10); // call
    emitU32(b, callIdx);
    return;
  }

  if (k == NK_INDEX) {
    let elemSize = node.resolvedIdx if node.resolvedIdx > 0 else 4;
    emitExpr(st, node.left);
    emitExpr(st, node.right);
    if (elemSize > 1) {
      emitByte(b, 0x41); emitI32(b, elemSize);
      emitByte(b, 0x6c); // i32.mul
    }
    emitByte(b, 0x6a); // i32.add
    if (node.resolvedType == TY_U8 || node.resolvedType == TY_F8E4M3 || node.resolvedType == TY_F8E5M2) { emitByte(b, 0x2d); emitU32(b, 0); emitU32(b, 0); }
    else if (node.resolvedType == TY_F16 || node.resolvedType == TY_BF16) { emitByte(b, 0x2f); emitU32(b, 1); emitU32(b, 0); }
    else if (node.resolvedType == TY_F64) { emitByte(b, 0x2b); emitU32(b, 3); emitU32(b, 0); }
    else if (node.resolvedType == TY_F32) { emitByte(b, 0x2a); emitU32(b, 2); emitU32(b, 0); }
    else if (node.resolvedType == TY_I64 || node.resolvedType == TY_U64) { emitByte(b, 0x29); emitU32(b, 3); emitU32(b, 0); }
    else { emitByte(b, 0x28); emitU32(b, 2); emitU32(b, 0); }
    return;
  }

  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    let size = node.resolvedIdx if node.resolvedIdx > 0 else ( 8 if k == NK_RECORD_LIT else 4);
    let b2 = st.out;
    // Grow memory if __bump + size > (memory.size() << 16)
    emitByte(b2, 0x23); emitU32(b2, st.bumpGlobalIdx);
    emitByte(b2, 0x41); emitI32(b2, size);
    emitByte(b2, 0x6a);
    emitByte(b2, 0x3f); emitByte(b2, 0x00);
    emitByte(b2, 0x41); emitI32(b2, 16);
    emitByte(b2, 0x74);
    emitByte(b2, 0x4b);
    emitByte(b2, 0x04); emitByte(b2, 0x40);
    emitByte(b2, 0x41); emitI32(b2, 16);
    emitByte(b2, 0x40); emitByte(b2, 0x00);
    emitByte(b2, 0x1a);
    emitByte(b2, 0x0b);
    // scratch = __bump; __bump += size;
    emitByte(b2, 0x23); emitU32(b2, st.bumpGlobalIdx);
    emitByte(b2, 0x22); emitU32(b2, st.scratchLocal);
    emitByte(b2, 0x41); emitI32(b2, size);
    emitByte(b2, 0x6a);
    emitByte(b2, 0x24); emitU32(b2, st.bumpGlobalIdx);

    if (k == NK_RECORD_LIT) {
      let pPtr = node.firstChild;
      while (pPtr != 0) {
        let prop = changetype<AstNode>(pPtr);
        if (prop.kind == NK_PROP && prop.right != 0) {
          emitByte(b2, 0x20); emitU32(b2, st.scratchLocal);
          emitExpr(st, prop.right);
          let rTy = changetype<AstNode>(prop.right).resolvedType;
          if ((prop.resolvedType == TY_I64 || prop.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) {
            emitByte(b2, 0xad if (prop.resolvedType == TY_U64 || rTy == TY_U32) else 0xac);
          }
          if (prop.resolvedType == TY_U8 || prop.resolvedType == TY_F8E4M3 || prop.resolvedType == TY_F8E5M2) {
            emitByte(b2, 0x3a); emitU32(b2, 0);
          } else if (prop.resolvedType == TY_F16 || prop.resolvedType == TY_BF16) {
            emitByte(b2, 0x3b); emitU32(b2, 1);
          } else if (prop.resolvedType == TY_F32) {
            emitByte(b2, 0x38); emitU32(b2, 2);
          } else if (prop.resolvedType == TY_F64) {
            emitByte(b2, 0x39); emitU32(b2, 3);
          } else if (prop.resolvedType == TY_I64 || prop.resolvedType == TY_U64) {
            emitByte(b2, 0x37); emitU32(b2, 3);
          } else {
            emitByte(b2, 0x36); emitU32(b2, 2);
          }
          emitU32(b2, prop.resolvedIdx);
        }
        pPtr = prop.next;
      }
    } else {
      let elemPtr = node.firstChild;
      let off = 0;
      while (elemPtr != 0) {
        let elem = changetype<AstNode>(elemPtr);
        emitByte(b2, 0x20); emitU32(b2, st.scratchLocal);
        emitExpr(st, elemPtr);
        if (elem.resolvedType == TY_F64) {
          emitByte(b2, 0x39); emitU32(b2, 3); emitU32(b2, off);
          off += 8;
        } else if (elem.resolvedType == TY_F32) {
          emitByte(b2, 0x38); emitU32(b2, 2); emitU32(b2, off);
          off += 4;
        } else {
          emitByte(b2, 0x36); emitU32(b2, 2); emitU32(b2, off);
          off += 4;
        }
        elemPtr = elem.next;
      }
    }
    emitByte(b2, 0x20); emitU32(b2, st.scratchLocal);
    return;
  }
}

export function emitStmt(st: EmitState, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let b = st.out;
  let node = changetype<AstNode>(stmtPtr);
  let k = node.kind;

  if (k == NK_BLOCK) {
    let cur = node.firstChild;
    while (cur != 0) {
      emitStmt(st, cur);
      cur = changetype<AstNode>(cur).next;
    }
    return;
  }

  if (k == NK_LET) {
    if (node.op == 64 && node.right == 0 && node.extra != 0) {
      emitByte(b, 0x41); // i32.const <static shared addr>
      emitI32(b, node.extra as i32);
      emitByte(b, 0x21); // local.set
      emitU32(b, node.resolvedIdx);
      return;
    }
    if (node.right != 0) {
      emitExpr(st, node.right);
      let rTy = changetype<AstNode>(node.right).resolvedType;
      if ((node.resolvedType == TY_I64 || node.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) {
        emitByte(b, 0xad if (node.resolvedType == TY_U64 || rTy == TY_U32) else 0xac);
      }
      emitByte(b, 0x21); // local.set
      emitU32(b, node.resolvedIdx);
    }
    return;
  }

  if (k == NK_RETURN) {
    if (node.left != 0) {
      emitExpr(st, node.left);
    }
    emitByte(b, 0x0f); // return
    return;
  }

  if (k == NK_EXPR_STMT) {
    if (node.left != 0) {
      emitExpr(st, node.left);
      if (changetype<AstNode>(node.left).resolvedType != TY_VOID) {
        emitByte(b, 0x1a); // drop
      }
    }
    return;
  }

  if (k == NK_IF) {
    emitExpr(st, node.left);
    emitByte(b, 0x04); emitByte(b, 0x40); // if (void)
    st.blockDepth += 1;
    emitStmt(st, node.right);
    if (node.extra != 0) {
      emitByte(b, 0x05); // else
      emitStmt(st, node.extra);
    }
    emitByte(b, 0x0b); // end
    st.blockDepth -= 1;
    return;
  }

  if (k == NK_WHILE) {
    let savedBreak = st.loopBreakDepth;
    let savedCont = st.loopContinueDepth;

    emitByte(b, 0x02); emitByte(b, 0x40); // block (break target)
    st.blockDepth += 1;
    st.loopBreakDepth = st.blockDepth;

    emitByte(b, 0x03); emitByte(b, 0x40); // loop (continue target)
    st.blockDepth += 1;
    st.loopContinueDepth = st.blockDepth;

    emitExpr(st, node.left);
    emitByte(b, 0x45); // i32.eqz
    emitByte(b, 0x0d); emitU32(b, 1); // br_if 1 (exit block)

    emitStmt(st, node.right);

    emitByte(b, 0x0c); emitU32(b, 0); // br 0 (loop)
    emitByte(b, 0x0b); // end loop
    st.blockDepth -= 1;
    emitByte(b, 0x0b); // end block
    st.blockDepth -= 1;

    st.loopBreakDepth = savedBreak;
    st.loopContinueDepth = savedCont;
    return;
  }

  if (k == NK_FOR) {
    let savedBreak = st.loopBreakDepth;
    let savedCont = st.loopContinueDepth;

    if (node.extra != 0) emitStmt(st, node.extra);

    emitByte(b, 0x02); emitByte(b, 0x40); // block ($break)
    st.blockDepth += 1;
    st.loopBreakDepth = st.blockDepth;

    emitByte(b, 0x03); emitByte(b, 0x40); // loop ($top)
    st.blockDepth += 1;
    let topDepth = st.blockDepth;

    if (node.left != 0) {
      emitExpr(st, node.left);
      emitByte(b, 0x45); // i32.eqz
      emitByte(b, 0x0d); emitU32(b, 1); // br_if $break
    }

    emitByte(b, 0x02); emitByte(b, 0x40); // block ($continue -> step)
    st.blockDepth += 1;
    st.loopContinueDepth = st.blockDepth;

    if (node.firstChild != 0) emitStmt(st, node.firstChild);

    emitByte(b, 0x0b); // end ($continue)
    st.blockDepth -= 1;

    if (node.right != 0) {
      emitExpr(st, node.right);
      if (changetype<AstNode>(node.right).resolvedType != TY_VOID) {
        emitByte(b, 0x1a); // drop
      }
    }

    emitByte(b, 0x0c); emitU32(b, st.blockDepth - topDepth); // br $top
    emitByte(b, 0x0b); // end loop
    st.blockDepth -= 1;
    emitByte(b, 0x0b); // end block ($break)
    st.blockDepth -= 1;

    st.loopBreakDepth = savedBreak;
    st.loopContinueDepth = savedCont;
    return;
  }

  if (k == NK_BREAK) {
    emitByte(b, 0x0c);
    emitU32(b, st.blockDepth - st.loopBreakDepth);
    return;
  }

  if (k == NK_CONTINUE) {
    emitByte(b, 0x0c);
    emitU32(b, st.blockDepth - st.loopContinueDepth);
    return;
  }

  if (k == NK_LABEL) {
    return;
  }

  if (k == NK_JUMP) {
    if (node.left != 0) {
      emitExpr(st, node.left);
      emitByte(b, 0x04); emitByte(b, 0x40); // if (void)
      st.blockDepth += 1;
      // Then-branch block args
      if (node.firstChild != 0 && node.extra != 0) {
        let argPtr = node.firstChild;
        let paramCount = 0;
        while (argPtr != 0) {
          emitExpr(st, argPtr);
          paramCount += 1;
          argPtr = changetype<AstNode>(argPtr).next;
        }
        let idx = paramCount - 1;
        while (idx >= 0) {
          let pPtr = changetype<AstNode>(node.extra).firstChild;
          let k2 = 0;
          while (k2 < idx && pPtr != 0) { pPtr = changetype<AstNode>(pPtr).next; k2 += 1; }
          if (pPtr != 0) { emitByte(b, 0x21); emitU32(b, changetype<AstNode>(pPtr).resolvedIdx); }
          idx -= 1;
        }
      }
      emitByte(b, 0x41); emitI32(b, node.resolvedIdx);
      emitByte(b, 0x21); emitU32(b, st.pcLocal);
      emitByte(b, 0x05); // else
      // Else-branch block args
      if (node.right != 0 && node.typeNode != 0) {
        let eArgPtr = changetype<AstNode>(node.right).firstChild;
        let eParamCount = 0;
        while (eArgPtr != 0) {
          emitExpr(st, eArgPtr);
          eParamCount += 1;
          eArgPtr = changetype<AstNode>(eArgPtr).next;
        }
        let idx = eParamCount - 1;
        while (idx >= 0) {
          let pPtr = changetype<AstNode>(node.typeNode).firstChild;
          let k2 = 0;
          while (k2 < idx && pPtr != 0) { pPtr = changetype<AstNode>(pPtr).next; k2 += 1; }
          if (pPtr != 0) { emitByte(b, 0x21); emitU32(b, changetype<AstNode>(pPtr).resolvedIdx); }
          idx -= 1;
        }
      }
      emitByte(b, 0x41); emitI32(b, node.intVal);
      emitByte(b, 0x21); emitU32(b, st.pcLocal);
      emitByte(b, 0x0b); // end
      st.blockDepth -= 1;
    } else {
      if (node.firstChild != 0 && node.extra != 0) {
        let argPtr = node.firstChild;
        let paramCount = 0;
        while (argPtr != 0) {
          emitExpr(st, argPtr);
          paramCount += 1;
          argPtr = changetype<AstNode>(argPtr).next;
        }
        let idx = paramCount - 1;
        while (idx >= 0) {
          let pPtr = changetype<AstNode>(node.extra).firstChild;
          let k2 = 0;
          while (k2 < idx && pPtr != 0) { pPtr = changetype<AstNode>(pPtr).next; k2 += 1; }
          if (pPtr != 0) { emitByte(b, 0x21); emitU32(b, changetype<AstNode>(pPtr).resolvedIdx); }
          idx -= 1;
        }
      }
      emitByte(b, 0x41); emitI32(b, node.resolvedIdx);
      emitByte(b, 0x21); emitU32(b, st.pcLocal);
    }
    emitByte(b, 0x0c);
    emitU32(b, st.blockDepth - st.cfgDispatchDepth);
    return;
  }
}

export function emitFnType(bPtr: usize, fnNode: AstNode): void {
  let paramCount = 0;
  let p = fnNode.firstChild;
  while (p != 0) {
    paramCount += 1;
    p = changetype<AstNode>(p).next;
  }
  emitByte(bPtr, 0x60); // func
  emitU32(bPtr, paramCount);
  p = fnNode.firstChild;
  while (p != 0) {
    emitByte(bPtr, wasmValType(changetype<AstNode>(p).resolvedType));
    p = changetype<AstNode>(p).next;
  }
  if (fnNode.resolvedType == TY_VOID) {
    emitU32(bPtr, 0);
  } else {
    emitU32(bPtr, 1);
    emitByte(bPtr, wasmValType(fnNode.resolvedType));
  }
}

export function emitIndirectTypes(typeSec: usize): void {
  // typeCall1: (i32) -> i32
  emitByte(typeSec, 0x60); emitU32(typeSec, 1); emitByte(typeSec, 0x7f); emitU32(typeSec, 1); emitByte(typeSec, 0x7f);
  // typeCallRange: (i32, i32, i32) -> i32
  emitByte(typeSec, 0x60); emitU32(typeSec, 3); emitByte(typeSec, 0x7f); emitByte(typeSec, 0x7f); emitByte(typeSec, 0x7f); emitU32(typeSec, 1); emitByte(typeSec, 0x7f);
}

export function emitTableSection(outPtr: usize, fnTotal: i32): void {
  let tblSec = newBuf(16);
  emitU32(tblSec, 1);
  emitByte(tblSec, 0x70); // funcref
  emitByte(tblSec, 0x00); // min only
  emitU32(tblSec, fnTotal);
  emitSection(outPtr, 4, tblSec);
}

@unsafe
export function emitIndirectTableExport(expSec: usize): void {
  let n = alloc(32);
  store<u8>(n, 95); store<u8>(n+1, 95); store<u8>(n+2, 105); store<u8>(n+3, 110);
  store<u8>(n+4, 100); store<u8>(n+5, 105); store<u8>(n+6, 114); store<u8>(n+7, 101);
  store<u8>(n+8, 99); store<u8>(n+9, 116); store<u8>(n+10, 95); store<u8>(n+11, 102);
  store<u8>(n+12, 117); store<u8>(n+13, 110); store<u8>(n+14, 99); store<u8>(n+15, 116);
  store<u8>(n+16, 105); store<u8>(n+17, 111); store<u8>(n+18, 110); store<u8>(n+19, 95);
  store<u8>(n+20, 116); store<u8>(n+21, 97); store<u8>(n+22, 98); store<u8>(n+23, 108);
  store<u8>(n+24, 101); // "__indirect_function_table"
  emitName(expSec, n, 25);
  emitByte(expSec, 0x01); // table
  emitU32(expSec, 0);
}

export function emitElementSection(outPtr: usize, fnTotal: i32): void {
  let elemSec = newBuf(256);
  emitU32(elemSec, 1);
  emitByte(elemSec, 0x00); // active table 0
  emitByte(elemSec, 0x41); emitI32(elemSec, 0); emitByte(elemSec, 0x0b); // i32.const 0; end
  emitU32(elemSec, fnTotal);
  let i = 0;
  while (i < fnTotal) {
    emitU32(elemSec, i);
    i += 1;
  }
  emitSection(outPtr, 9, elemSec);
}

@unsafe
export function reserveSharedLocalBuffers(nodePtr: usize, dataBuf: usize): void {
  if (nodePtr == 0) return;
  let n = changetype<AstNode>(nodePtr);
  if (n.kind == NK_LET && n.op == 64 && n.right == 0 && n.intVal > 0) {
    while ((changetype<ByteBuf>(dataBuf).len & 7) != 0) {
      emitByte(dataBuf, 0);
    }
    let elemTy = ptrElemType(n.resolvedType) if isPtrType(n.resolvedType) else n.resolvedType;
    let elemBytes = 4;
    if (elemTy == TY_F16 || elemTy == TY_BF16) elemBytes = 2;
    else if (elemTy == TY_U8 || elemTy == TY_F8E4M3 || elemTy == TY_F8E5M2) elemBytes = 1;
    else if (elemTy == TY_F64 || elemTy == TY_I64 || elemTy == TY_U64) elemBytes = 8;
    let totalBytes = n.intVal * elemBytes;
    if (totalBytes > 65536) totalBytes = 65536;
    n.extra = (1024 + changetype<ByteBuf>(dataBuf).len) as usize;
    let i = 0;
    while (i < totalBytes) {
      emitByte(dataBuf, 0);
      i += 1;
    }
  }
  reserveSharedLocalBuffers(n.left, dataBuf);
  reserveSharedLocalBuffers(n.right, dataBuf);
  if (n.kind != NK_PROGRAM && n.kind != NK_LET && n.extra != 0) {
    reserveSharedLocalBuffers(n.extra, dataBuf);
  }
  let c = n.firstChild;
  while (c != 0) {
    reserveSharedLocalBuffers(c, dataBuf);
    c = changetype<AstNode>(c).next;
  }
}

export function emitWasm(progPtr: usize, outLenPtr: usize): usize {
  let prog = changetype<AstNode>(progPtr);
  let outPtr = newBuf(65536);

  // WASM magic + version
  emitByte(outPtr, 0x00); emitByte(outPtr, 0x61); emitByte(outPtr, 0x73); emitByte(outPtr, 0x6d);
  emitByte(outPtr, 0x01); emitByte(outPtr, 0x00); emitByte(outPtr, 0x00); emitByte(outPtr, 0x00);

  let concFlags = scanWasmConcFlags(progPtr, 0);
  let emitTable: i32 = 1 if (concFlags & 1) != 0 else 0;

  // Count functions, imports, globals, exports
  let totalFns = 0;
  let defFns = 0;
  let importCount = 0;
  let globalCount = 0;
  let exportCount = 1 + emitTable; // "memory" + optional "__indirect_function_table"

  let cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN) {
      totalFns += 1;
      if ((d.op & 2) != 0) importCount += 1;
      else defFns += 1;
      if ((d.op & 1) != 0) exportCount += 1;
    } else if (d.kind == NK_GLOBAL_LET) {
      globalCount += 1;
    }
    cur = d.next;
  }

  // 1. Type section (imports first, then defined, then indirect types)
  let typeSec = newBuf(1024);
  emitU32(typeSec, totalFns + ( 2 if emitTable != 0 else 0));
  cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) != 0) emitFnType(typeSec, d);
    cur = d.next;
  }
  cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0) emitFnType(typeSec, d);
    cur = d.next;
  }
  if (emitTable != 0) emitIndirectTypes(typeSec);
  emitSection(outPtr, 1, typeSec);

  // 2. Import section
  if (importCount > 0) {
    let impSec = newBuf(1024);
    emitU32(impSec, importCount);
    // Emit "env"
    let envPtr = alloc(4);
    store<u8>(envPtr, 101); store<u8>(envPtr + 1, 110); store<u8>(envPtr + 2, 118); // "env"
    cur = prog.firstChild;
    while (cur != 0) {
      let d = changetype<AstNode>(cur);
      if (d.kind == NK_FN && (d.op & 2) != 0) {
        emitName(impSec, envPtr, 3);
        let nPtr = d.extPtr if d.extLen > 0 else d.namePtr;
        let nLen = d.extLen if d.extLen > 0 else d.nameLen;
        emitName(impSec, nPtr, nLen);
        emitByte(impSec, 0x00); // func
        emitU32(impSec, d.resolvedIdx);
      }
      cur = d.next;
    }
    emitSection(outPtr, 2, impSec);
  }

  // 3. Function section
  if (defFns > 0) {
    let fnSec = newBuf(512);
    emitU32(fnSec, defFns);
    cur = prog.firstChild;
    while (cur != 0) {
      let d = changetype<AstNode>(cur);
      if (d.kind == NK_FN && (d.op & 2) == 0) {
        emitU32(fnSec, d.resolvedIdx);
      }
      cur = d.next;
    }
    emitSection(outPtr, 3, fnSec);
  }

  // 4. Table section (optional, for fnAddr / indirect calls)
  if (emitTable != 0 && totalFns > 0) emitTableSection(outPtr, totalFns);

  // Build Data segment buffer early so we know safe __bump start
  let dataBuf = newBuf(4096);
  if (prog.extra != 0) {
    let ctx = changetype<CheckContext>(prog.extra);
    let sPtr = ctx.firstStr;
    while (sPtr != 0) {
      let s = changetype<StrEntry>(sPtr);
      emitBytes(dataBuf, s.ptr, s.len);
      emitByte(dataBuf, 0);
      sPtr = s.next;
    }
  }

  reserveSharedLocalBuffers(progPtr, dataBuf);
  let totalDataLen = changetype<ByteBuf>(dataBuf).len;
  let bumpStart = (1024 + totalDataLen + 7) & ~7;
  if (bumpStart < 65536) bumpStart = 65536;

  // 5. Memory section (min 16 pages = 1MB)
  let memSec = newBuf(16);
  emitU32(memSec, 1);
  emitByte(memSec, 0x00); // no max
  emitU32(memSec, 16);
  emitSection(outPtr, 5, memSec);

  // 6. Global section (user globals + 1 internal __bump global at index `globalCount`)
  let globSec = newBuf(256);
  emitU32(globSec, globalCount + 1);
  cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_GLOBAL_LET) {
      emitByte(globSec, wasmValType(d.resolvedType));
      emitByte(globSec, 0x01); // mut
      if (d.resolvedType == TY_F64) {
        emitByte(globSec, 0x44); // f64.const
        let fInit: f64 = 0.0;
        if (d.right != 0 && changetype<AstNode>(d.right).kind == NK_FLOAT) {
          fInit = changetype<AstNode>(d.right).floatVal;
        }
        emitF64(globSec, fInit);
      } else if (d.resolvedType == TY_F32) {
        emitByte(globSec, 0x43); // f32.const
        let fInit32: f64 = 0.0;
        if (d.right != 0 && changetype<AstNode>(d.right).kind == NK_FLOAT) {
          fInit32 = changetype<AstNode>(d.right).floatVal;
        }
        emitF32(globSec, fInit32);
      } else if (d.resolvedType == TY_I64 || d.resolvedType == TY_U64) {
        emitByte(globSec, 0x42); // i64.const
        let initVal64: i64 = 0 as i64;
        let gInitPtr: usize = d.right;
        while (gInitPtr != 0 && changetype<AstNode>(gInitPtr).kind == NK_CAST) {
          gInitPtr = changetype<AstNode>(gInitPtr).left;
        }
        if (gInitPtr != 0) {
          let rNode = changetype<AstNode>(gInitPtr);
          if (rNode.kind == NK_INT) {
            initVal64 = nodeInt64Val(rNode);
          } else if (rNode.kind == NK_BOOL) {
            initVal64 = rNode.intVal as i64;
          } else if (rNode.kind == NK_UNARY && rNode.op == TK_MINUS && rNode.left != 0 && changetype<AstNode>(rNode.left).kind == NK_INT) {
            initVal64 = (0 as i64) - nodeInt64Val(changetype<AstNode>(rNode.left));
          }
        }
        emitI64(globSec, initVal64);
      } else {
        emitByte(globSec, 0x41); // i32.const
        let initVal = 0;
        if (d.right != 0) {
          let rNode = changetype<AstNode>(d.right);
          if (rNode.kind == NK_INT) {
            initVal = rNode.intVal;
          } else if (rNode.kind == NK_UNARY && rNode.op == TK_MINUS && rNode.left != 0 && changetype<AstNode>(rNode.left).kind == NK_INT) {
            initVal = 0 - changetype<AstNode>(rNode.left).intVal;
          }
        }
        emitI32(globSec, initVal);
      }
      emitByte(globSec, 0x0b); // end
    }
    cur = d.next;
  }
  // Internal __bump global
  emitByte(globSec, 0x7f);
  emitByte(globSec, 0x01);
  emitByte(globSec, 0x41);
  emitI32(globSec, bumpStart);
  emitByte(globSec, 0x0b);
  emitSection(outPtr, 6, globSec);

  // 7. Export section
  let expSec = newBuf(512);
  emitU32(expSec, exportCount);
  let memNamePtr = alloc(8);
  store<u8>(memNamePtr, 109); store<u8>(memNamePtr + 1, 101); store<u8>(memNamePtr + 2, 109);
  store<u8>(memNamePtr + 3, 111); store<u8>(memNamePtr + 4, 114); store<u8>(memNamePtr + 5, 121); // "memory"
  emitName(expSec, memNamePtr, 6);
  emitByte(expSec, 0x02); // memory
  emitU32(expSec, 0);

  cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 1) != 0) {
      emitName(expSec, d.namePtr, d.nameLen);
      emitByte(expSec, 0x00);
      emitU32(expSec, d.resolvedIdx);
    }
    cur = d.next;
  }
  if (emitTable != 0) emitIndirectTableExport(expSec);
  emitSection(outPtr, 7, expSec);

  // 9. Element section (optional)
  if (emitTable != 0 && totalFns > 0) emitElementSection(outPtr, totalFns);

  // 10. Code section
  if (defFns > 0) {
    let codeSec = newBuf(65536);
    emitU32(codeSec, defFns);
    cur = prog.firstChild;
    while (cur != 0) {
      let d = changetype<AstNode>(cur);
      if (d.kind == NK_FN && (d.op & 2) == 0) {
        let bodyBuf = newBuf(8192);
        let paramCount = 0;
        let p = d.firstChild;
        while (p != 0) {
          paramCount += 1;
          p = changetype<AstNode>(p).next;
        }
        let extraLocals = d.intVal - paramCount;
        let scFlags: i32 = scanFnScratchFlags(d.right, 0);
        if (d.extLen > 0) scFlags = scFlags | 2;
        let needLit: bool = (scFlags & 1) != 0;
        let needPc: bool = (scFlags & 2) != 0;
        let needRmw32: bool = (scFlags & 4) != 0;
        let needRmw64: bool = (scFlags & 8) != 0;
        let needRmwPtr: bool = needRmw32 || needRmw64;
        let i32ScratchCnt: i32 = ( 1 if needLit else 0) + ( 1 if needPc else 0) + ( 1 if needRmwPtr else 0) + ( 3 if needRmw32 else 0);
        let i64ScratchCnt: i32 = 3 if needRmw64 else 0;
        let localGroups: i32 = extraLocals + ( 1 if i32ScratchCnt > 0 else 0) + ( 1 if i64ScratchCnt > 0 else 0);
        emitU32(bodyBuf, localGroups);
        if (extraLocals > 0 && d.extPtr != 0) {
          let li = paramCount;
          while (li < d.intVal) {
            let lTy = load<i32>(d.extPtr + ((li * 4) as usize));
            emitU32(bodyBuf, 1);
            emitByte(bodyBuf, wasmValType(lTy));
            li += 1;
          }
        }
        let nextScratch: i32 = d.intVal;
        let stPtr = alloc(128);
        let st = changetype<EmitState>(stPtr);
        st.hasExplicitRmwLocals = 1;
        if (i32ScratchCnt > 0) {
          emitU32(bodyBuf, i32ScratchCnt);
          emitByte(bodyBuf, 0x7f);
          if (needLit) { st.scratchLocal = nextScratch; nextScratch += 1; }
          if (needPc) { st.pcLocal = nextScratch; nextScratch += 1; }
          if (needRmwPtr) { st.rmwPtrLocal = nextScratch; nextScratch += 1; }
          if (needRmw32) { st.rmw32BaseLocal = nextScratch; nextScratch += 3; }
        }
        if (i64ScratchCnt > 0) {
          emitU32(bodyBuf, i64ScratchCnt);
          emitByte(bodyBuf, 0x7e);
          st.rmw64BaseLocal = nextScratch;
          nextScratch += 3;
        }

        st.out = bodyBuf;
        st.blockDepth = 0;
        st.bumpGlobalIdx = globalCount;
        st.impCount = importCount;
        st.threadShift = 0;
        st.spawnFnIdx = -1;
        st.tidFnIdx = -1;
        st.typeCall1Idx = totalFns if emitTable != 0 else -1;
        st.typeCallRangeIdx = totalFns + 1 if emitTable != 0 else -1;
        emitStmt(st, d.right);
        // Implicit fallback return
        if (d.resolvedType == TY_F64) {
          emitByte(bodyBuf, 0x44);
          emitF64(bodyBuf, 0.0);
        } else if (d.resolvedType == TY_F32) {
          emitByte(bodyBuf, 0x43);
          emitF32(bodyBuf, 0.0);
        } else if (d.resolvedType == TY_I64 || d.resolvedType == TY_U64) {
          emitByte(bodyBuf, 0x42);
          emitI32(bodyBuf, 0);
        } else if (d.resolvedType != TY_VOID) {
          emitByte(bodyBuf, 0x41);
          emitI32(bodyBuf, 0);
        }
        emitByte(bodyBuf, 0x0b); // end function

        let body = changetype<ByteBuf>(bodyBuf);
        emitU32(codeSec, body.len);
        emitBytes(codeSec, body.data, body.len);
      }
      cur = d.next;
    }
    emitSection(outPtr, 10, codeSec);
  }

  // 11. Data section (string literals + reified symbolic ASTs)
  if (totalDataLen > 0) {
    let dataSec = newBuf(totalDataLen + 32);
    emitU32(dataSec, 1);
    emitByte(dataSec, 0x00);
    emitByte(dataSec, 0x41);
    emitI32(dataSec, 1024);
    emitByte(dataSec, 0x0b);
    emitU32(dataSec, totalDataLen);
    emitBytes(dataSec, changetype<ByteBuf>(dataBuf).data, totalDataLen);
    emitSection(outPtr, 11, dataSec);
  }

  let out = changetype<ByteBuf>(outPtr);
  store<i32>(outLenPtr, out.len);
  return out.data;
}
