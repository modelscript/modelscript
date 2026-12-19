// SPDX-License-Identifier: AGPL-3.0-or-later
// WASM expression codegen.
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { AstNode, NodeKind } from "../ir/ast";
import {
  arrayElemType,
  FieldInfo,
  isArrayType,
  isPtrType,
  isStructId,
  ptrElemType,
  StructInfo,
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_NEVER,
  TY_STRUCT_BASE,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_VOID,
  unwrapNullable,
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
  BUILTIN_CHANGETYPE,
  BUILTIN_FENCE,
  BUILTIN_FN_ADDR,
  BUILTIN_IO_BARRIER,
  BUILTIN_LOAD,
  BUILTIN_MEM_COPY,
  BUILTIN_MEM_FILL,
  BUILTIN_MEM_GROW,
  BUILTIN_STACK_ALLOC,
  BUILTIN_STATIC_ASSERT,
  BUILTIN_STORE,
  BUILTIN_THREAD_ID_X,
  BUILTIN_THREAD_ID_Y,
  BUILTIN_THREAD_ID_Z,
  BUILTIN_THREAD_JOIN,
  BUILTIN_THREAD_SPAWN,
  BUILTIN_THREAD_YIELD,
  BUILTIN_TRAP,
  BUILTIN_VOLATILE_LOAD,
  BUILTIN_VOLATILE_STORE,
  BUILTIN_SIMD_LOAD128,
  BUILTIN_SIMD_STORE128,
  BUILTIN_F32X4_SPLAT,
  BUILTIN_F32X4_ADD,
  BUILTIN_F32X4_SUB,
  BUILTIN_F32X4_MUL,
  BUILTIN_F32X4_DIV,
  BUILTIN_F32X4_MIN,
  BUILTIN_F32X4_MAX,
  BUILTIN_F32X4_EXTRACT,
  BUILTIN_F64X2_SPLAT,
  BUILTIN_F64X2_ADD,
  BUILTIN_F64X2_SUB,
  BUILTIN_F64X2_MUL,
  BUILTIN_F64X2_DIV,
  BUILTIN_F64X2_EXTRACT,
  BUILTIN_I32X4_SPLAT,
  BUILTIN_I32X4_ADD,
  BUILTIN_I32X4_SUB,
  BUILTIN_I32X4_MUL,
  BUILTIN_I32X4_AND,
  BUILTIN_I32X4_OR,
  BUILTIN_I32X4_XOR,
  BUILTIN_I32X4_EXTRACT,
  BUILTIN_V128_AND,
  BUILTIN_V128_OR,
  BUILTIN_V128_XOR,
  BUILTIN_V128_NOT,
  BUILTIN_F64_SQRT,
  BUILTIN_F64_FLOOR,
  BUILTIN_F64_CEIL,
  BUILTIN_F64_NEAREST,
  BUILTIN_F64_TRUNC,
  BUILTIN_F64_ABS,
  BUILTIN_F64_MIN,
  BUILTIN_F64_MAX,
  BUILTIN_F64_COPYSIGN,
  BUILTIN_F32_SQRT,
  BUILTIN_F32_FLOOR,
  BUILTIN_F32_CEIL,
  BUILTIN_F32_NEAREST,
  BUILTIN_F32_TRUNC,
  BUILTIN_F32_ABS,
  BUILTIN_F32_MIN,
  BUILTIN_F32_MAX,
  BUILTIN_F32_COPYSIGN,
  BUILTIN_F32X4_SQRT,
  BUILTIN_F32X4_ABS,
  BUILTIN_F32X4_NEG,
  BUILTIN_F64X2_SQRT,
  BUILTIN_F64X2_ABS,
  BUILTIN_F64X2_NEG,
  BUILTIN_F64X2_MIN,
  BUILTIN_F64X2_MAX,
  BUILTIN_F64X2_FLOOR,
  BUILTIN_F64X2_CEIL,
  BUILTIN_F64X2_TRUNC,
  BUILTIN_F64X2_NEAREST,
  BUILTIN_F32X4_FLOOR,
  BUILTIN_F32X4_CEIL,
  BUILTIN_F32X4_TRUNC,
  BUILTIN_F32X4_NEAREST,
  BUILTIN_I32X4_MIN_S,
  BUILTIN_I32X4_MAX_S,
  BUILTIN_I32X4_ABS,
  BUILTIN_I32X4_NEG,
} from "../ir/types";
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
} from "../parse/tokens";

import { atomicElemTypeS0, emitI32, emitI64, emitNumericCoercion, emitStackAllocBody, EmitState, emitTypedZero, emitU32, findValueStructSize, nodeInt64Val } from "./encode";

let gEmitBoundsCheck: i32 = 1;
let gSanitizeOverflow: i32 = 0;

export function setEmitBoundsCheck(enabled: i32): void {
  gEmitBoundsCheck = enabled;
}

export function setSanitizeOverflow(enabled: i32): void {
  gSanitizeOverflow = enabled;
}

export function getSanitizeOverflow(): i32 {
  return gSanitizeOverflow;
}

export function getEmitBoundsCheck(): i32 {
  return gEmitBoundsCheck;
}

function packConstI32(val: i32): i64 {
  return ((1 as i64) << (32 as i64)) | ((val as u32) as i64);
}

function tryEvalConstI32Depth(node: AstNode?, depth: i32): i64 {
  if (node == null || depth > 128) return 0 as i64;
  let k = node.kind;
  if (k == NodeKind.Int) {
    if (node.resolvedType != TY_I32) return 0 as i64;
    return packConstI32(node.intVal);
  }
  if (k == NodeKind.Bool) {
    if (node.resolvedType != TY_BOOL) return 0 as i64;
    return packConstI32(1 if node.intVal != 0 else 0);
  }
  if (k == NodeKind.Null) return 0 as i64;
  if (k == NodeKind.Unary) {
    let ln = node.left;
    if (ln == null) return 0 as i64;
    let op = node.op;
    if (op == TK_MINUS || op == TK_TILDE) {
      if (node.resolvedType != TY_I32 || ln.resolvedType != TY_I32) return 0 as i64;
      let sub = tryEvalConstI32Depth(ln, depth + 1);
      if (sub == (0 as i64)) return 0 as i64;
      let v = sub as i32;
      if (op == TK_MINUS) return packConstI32(0 - v);
      return packConstI32(v ^ (-1));
    }
    if (op == TK_BANG) {
      if ((node.resolvedType != TY_BOOL && node.resolvedType != TY_I32) || (ln.resolvedType != TY_BOOL && ln.resolvedType != TY_I32)) {
        return 0 as i64;
      }
      let sub = tryEvalConstI32Depth(ln, depth + 1);
      if (sub == (0 as i64)) return 0 as i64;
      let v = sub as i32;
      return packConstI32(1 if v == 0 else 0);
    }
    return 0 as i64;
  }
  if (k == NodeKind.Binary) {
    let ln = node.left;
    let rn = node.right;
    if (ln == null || rn == null) return 0 as i64;
    let op = node.op;
    let isCmp = (
      op == TK_EQEQ ||
      op == TK_NEQ ||
      op == TK_LT ||
      op == TK_LTE ||
      op == TK_GT ||
      op == TK_GTE
    );
    let isArithBit = (
      op == TK_PLUS ||
      op == TK_MINUS ||
      op == TK_STAR ||
      op == TK_SLASH ||
      op == TK_PERCENT ||
      op == TK_AMP ||
      op == TK_PIPE ||
      op == TK_CARET ||
      op == TK_SHL ||
      op == TK_SHR
    );
    if (!isCmp && !isArithBit) return 0 as i64;
    if (isArithBit) {
      if (
        node.resolvedType != TY_I32 ||
        node.intVal != TY_I32 ||
        ln.resolvedType != TY_I32 ||
        rn.resolvedType != TY_I32
      ) {
        return 0 as i64;
      }
    } else {
      if (
        (node.resolvedType != TY_BOOL && node.resolvedType != TY_I32) ||
        (node.intVal != TY_I32 && node.intVal != TY_BOOL) ||
        (ln.resolvedType != TY_I32 && ln.resolvedType != TY_BOOL) ||
        (rn.resolvedType != TY_I32 && rn.resolvedType != TY_BOOL) ||
        ln.resolvedType != rn.resolvedType
      ) {
        return 0 as i64;
      }
    }
    let subL = tryEvalConstI32Depth(ln, depth + 1);
    if (subL == (0 as i64)) return 0 as i64;
    let subR = tryEvalConstI32Depth(rn, depth + 1);
    if (subR == (0 as i64)) return 0 as i64;
    let a = subL as i32;
    let b = subR as i32;
    if (op == TK_PLUS) return packConstI32(a + b);
    if (op == TK_MINUS) return packConstI32(a - b);
    if (op == TK_STAR) return packConstI32(a * b);
    if (op == TK_SLASH) {
      if (b == 0 || (a == (-2147483647 - 1) && b == -1)) return 0 as i64;
      return packConstI32(a / b);
    }
    if (op == TK_PERCENT) {
      if (b == 0 || (a == (-2147483647 - 1) && b == -1)) return 0 as i64;
      return packConstI32(a % b);
    }
    if (op == TK_AMP) return packConstI32(a & b);
    if (op == TK_PIPE) return packConstI32(a | b);
    if (op == TK_CARET) return packConstI32(a ^ b);
    if (op == TK_SHL) return packConstI32(a << (b & 31));
    if (op == TK_SHR) return packConstI32(a >> (b & 31));
    if (op == TK_EQEQ) return packConstI32(1 if a == b else 0);
    if (op == TK_NEQ) return packConstI32(1 if a != b else 0);
    if (op == TK_LT) return packConstI32(1 if a < b else 0);
    if (op == TK_LTE) return packConstI32(1 if a <= b else 0);
    if (op == TK_GT) return packConstI32(1 if a > b else 0);
    if (op == TK_GTE) return packConstI32(1 if a >= b else 0);
  }
  return 0 as i64;
}

export function tryEvalConstI32(node: AstNode?): i64 {
  return tryEvalConstI32Depth(node, 0);
}

function isUnsignedInt32(ty: i32): bool {
  return ty == TY_U32 || ty == TY_USIZE || ty == TY_U8 || ty == TY_U16;
}

function emitAtomicOp(b: ByteBuffer, op32: i32, elemTy: i32, signExtendResult: bool): void {
  b.writeByte(0xfe);
  if (elemTy == TY_I64 || elemTy == TY_U64) {
    b.writeByte(op32 + 1); emitU32(b, 3); emitU32(b, 0);
  } else if (elemTy == TY_I8 || elemTy == TY_U8) {
    b.writeByte(op32 + 2); emitU32(b, 0); emitU32(b, 0);
    if (signExtendResult && elemTy == TY_I8) b.writeByte(0xc0); // i32.extend8_s
  } else if (elemTy == TY_I16 || elemTy == TY_U16) {
    b.writeByte(op32 + 3); emitU32(b, 1); emitU32(b, 0);
    if (signExtendResult && elemTy == TY_I16) b.writeByte(0xc1); // i32.extend16_s
  } else {
    b.writeByte(op32); emitU32(b, 2); emitU32(b, 0);
  }
}

export function scanWasmConcFlags(n: AstNode?, depth: i32): i32 {
  if (n == null || depth > 256) return 0;
  let fl = 0;
  if (n.kind == NodeKind.Call) {
    if (n.resolvedIdx == BUILTIN_CALL_INDIRECT1 || n.resolvedIdx == BUILTIN_CALL_INDIRECT_RANGE || n.resolvedIdx == BUILTIN_FN_ADDR) fl = fl | 1;
    else if (n.resolvedIdx == BUILTIN_THREAD_SPAWN || n.resolvedIdx == -54 || n.resolvedIdx == BUILTIN_THREAD_JOIN) fl = fl | 2;
  }
  if (n.left != null) fl = fl | scanWasmConcFlags(n.left, depth + 1);
  if (n.right != null) fl = fl | scanWasmConcFlags(n.right, depth + 1);
  if (n.kind != NodeKind.Program && n.extra != null) fl = fl | scanWasmConcFlags(n.extra, depth + 1);
  let c = n.firstChild;
  while (c != null) {
    fl = fl | scanWasmConcFlags(c, depth + 1);
    c = c.next;
  }
  return fl;
}

export extend EmitState {
  emitExprCast(node: AstNode): void {
    let b = this.out;
    let k = node.kind;
    this.emitExpr(node.left);
    let src = node.intVal;
    let dst = node.resolvedType;
    if (dst == TY_F64) {
      if (src == TY_F32) b.writeByte(0xbb); // f64.promote_f32
      else if (src == TY_I64) b.writeByte(0xb9); // f64.convert_i64_s
      else if (src == TY_U64) b.writeByte(0xba); // f64.convert_i64_u
      else if (isUnsignedInt32(src)) b.writeByte(0xb8); // f64.convert_i32_u
      else if (src != TY_F64) b.writeByte(0xb7); // f64.convert_i32_s
    } else if (dst == TY_F32) {
      if (src == TY_F64) b.writeByte(0xb6); // f32.demote_f64
      else if (src == TY_I64) b.writeByte(0xb4); // f32.convert_i64_s
      else if (src == TY_U64) b.writeByte(0xb5); // f32.convert_i64_u
      else if (isUnsignedInt32(src)) b.writeByte(0xb3); // f32.convert_i32_u
      else if (src != TY_F32) b.writeByte(0xb2); // f32.convert_i32_s
    } else if (dst == TY_I64 || dst == TY_U64) {
      if (src == TY_F64) b.writeByte(0xb1 if dst == TY_U64 else 0xb0); // i64.trunc_f64_{u,s}
      else if (src == TY_F32) b.writeByte(0xaf if dst == TY_U64 else 0xae); // i64.trunc_f32_{u,s}
      else if (src != TY_I64 && src != TY_U64) b.writeByte(0xad if isUnsignedInt32(src) else 0xac); // i64.extend_i32_{u,s}
    } else {
      let dstUnsigned = isUnsignedInt32(dst);
      if (src == TY_F64) b.writeByte(0xab if dstUnsigned else 0xaa); // i32.trunc_f64_{u,s}
      else if (src == TY_F32) b.writeByte(0xa9 if dstUnsigned else 0xa8); // i32.trunc_f32_{u,s}
      else if (src == TY_I64 || src == TY_U64) b.writeByte(0xa7); // i32.wrap_i64
      // Narrowing integer casts: canonicalize the i32 representation.
      if (dst == TY_U8) { b.writeByte(0x41); emitI32(b, 255); b.writeByte(0x71); } // i32.and 0xFF
      else if (dst == TY_U16) { b.writeByte(0x41); emitI32(b, 65535); b.writeByte(0x71); } // i32.and 0xFFFF
      else if (dst == TY_I8) b.writeByte(0xc0); // i32.extend8_s
      else if (dst == TY_I16) b.writeByte(0xc1); // i32.extend16_s
    }
  }

  emitExprUnary(node: AstNode): void {
    let b = this.out;
    let folded = tryEvalConstI32(node);
    if (folded != (0 as i64)) {
      b.writeByte(0x41);
      emitI32(b, folded as i32);
      return;
    }
    let k = node.kind;
    if (node.op == TK_MINUS) {
      if (node.resolvedType == TY_F64) {
        this.emitExpr(node.left);
        b.writeByte(0x9a); // f64.neg
      } else if (node.resolvedType == TY_F32) {
        this.emitExpr(node.left);
        b.writeByte(0x8c); // f32.neg
      } else if (node.resolvedType == TY_I64 || node.resolvedType == TY_U64) {
        b.writeByte(0x42); emitI32(b, 0);
        this.emitExpr(node.left);
        b.writeByte(0x7d); // i64.sub
      } else {
        b.writeByte(0x41);
        emitI32(b, 0);
        this.emitExpr(node.left);
        b.writeByte(0x6b); // i32.sub
      }
    } else if (node.op == TK_BANG) {
      this.emitExpr(node.left);
      b.writeByte(0x45); // i32.eqz
    } else if (node.op == TK_TILDE) {
      this.emitExpr(node.left);
      if (node.resolvedType == TY_I64 || node.resolvedType == TY_U64) {
        b.writeByte(0x42);
        emitI32(b, -1);
        b.writeByte(0x85); // i64.xor
      } else {
        b.writeByte(0x41);
        emitI32(b, -1);
        b.writeByte(0x73); // i32.xor
      }
    } else if (node.op == TK_STAR) {
      this.emitExpr(node.left);
      this.emitLoad(node.resolvedType, -1, 0);
    }
  }

  emitExprBinary(node: AstNode): void {
    let b = this.out;
    let folded = tryEvalConstI32(node);
    if (folded != (0 as i64)) {
      b.writeByte(0x41);
      emitI32(b, folded as i32);
      return;
    }
    let k = node.kind;
    let op = node.op;
    // Short-circuit &&
    if (op == TK_ANDAND) {
      this.emitExpr(node.left);
      b.writeByte(0x41); emitI32(b, 0); b.writeByte(0x47); // != 0
      b.writeByte(0x04); b.writeByte(0x7f); // if (result i32)
      this.blockDepth += 1;
      this.emitExpr(node.right);
      b.writeByte(0x41); emitI32(b, 0); b.writeByte(0x47); // != 0
      b.writeByte(0x05); // else
      b.writeByte(0x41); emitI32(b, 0);
      b.writeByte(0x0b); // end
      this.blockDepth -= 1;
      return;
    }
    // Short-circuit ||
    if (op == TK_OROR) {
      this.emitExpr(node.left);
      b.writeByte(0x41); emitI32(b, 0); b.writeByte(0x47); // != 0
      b.writeByte(0x04); b.writeByte(0x7f); // if (result i32)
      this.blockDepth += 1;
      b.writeByte(0x41); emitI32(b, 1);
      b.writeByte(0x05); // else
      this.emitExpr(node.right);
      b.writeByte(0x41); emitI32(b, 0); b.writeByte(0x47); // != 0
      b.writeByte(0x0b); // end
      this.blockDepth -= 1;
      return;
    }

    if (this.gcNative != 0 && (op == TK_EQEQ || op == TK_NEQ)) {
      let lN = node.left;
      let rN = node.right;
      if (lN != null && rN != null) {
        let lGc = this.lookupGcStructInfo(lN.resolvedType);
        let rGc = this.lookupGcStructInfo(rN.resolvedType);
        if (lGc != 0 && rN.kind == NodeKind.Null) {
          this.emitExpr(lN);
          b.writeByte(0xd1); // ref.is_null
          if (op == TK_NEQ) b.writeByte(0x45); // i32.eqz
          return;
        }
        if (rGc != 0 && lN.kind == NodeKind.Null) {
          this.emitExpr(rN);
          b.writeByte(0xd1); // ref.is_null
          if (op == TK_NEQ) b.writeByte(0x45); // i32.eqz
          return;
        }
        if (lGc != 0 && rGc != 0) {
          this.emitExpr(lN);
          this.emitExpr(rN);
          b.writeByte(0xd3); // ref.eq
          if (op == TK_NEQ) b.writeByte(0x45); // i32.eqz
          return;
        }
      }
    }

    let lNode = node.left;
    this.emitExpr(lNode);
    let lt = lNode.resolvedType if lNode != null else TY_I32;
    if (node.intVal == TY_F64) {
      if (lt == TY_F32) b.writeByte(0xbb);
      else if (lt == TY_I64) b.writeByte(0xb9);
      else if (lt == TY_U64) b.writeByte(0xba);
      else if (isUnsignedInt32(lt)) b.writeByte(0xb8);
      else if (lt != TY_F64) b.writeByte(0xb7);
    } else if (node.intVal == TY_F32) {
      if (lt == TY_F64) b.writeByte(0xb6);
      else if (lt == TY_I64) b.writeByte(0xb4);
      else if (lt == TY_U64) b.writeByte(0xb5);
      else if (isUnsignedInt32(lt)) b.writeByte(0xb3);
      else if (lt != TY_F32) b.writeByte(0xb2);
    } else if ((node.intVal == TY_I64 || node.intVal == TY_U64) && lt != TY_I64 && lt != TY_U64) {
      b.writeByte(0xad if isUnsignedInt32(lt) else 0xac); // i64.extend_i32_{u,s}
    }
    let rNode = node.right;
    this.emitExpr(rNode);
    let rt = rNode.resolvedType if rNode != null else TY_I32;
    if (node.intVal == TY_F64) {
      if (rt == TY_F32) b.writeByte(0xbb);
      else if (rt == TY_I64) b.writeByte(0xb9);
      else if (rt == TY_U64) b.writeByte(0xba);
      else if (isUnsignedInt32(rt)) b.writeByte(0xb8);
      else if (rt != TY_F64) b.writeByte(0xb7);
    } else if (node.intVal == TY_F32) {
      if (rt == TY_F64) b.writeByte(0xb6);
      else if (rt == TY_I64) b.writeByte(0xb4);
      else if (rt == TY_U64) b.writeByte(0xb5);
      else if (isUnsignedInt32(rt)) b.writeByte(0xb3);
      else if (rt != TY_F32) b.writeByte(0xb2);
    } else if ((node.intVal == TY_I64 || node.intVal == TY_U64) && rt != TY_I64 && rt != TY_U64) {
      b.writeByte(0xad if isUnsignedInt32(rt) else 0xac); // i64.extend_i32_{u,s}
    }

    if (node.intVal == TY_F64) {
      if (op == TK_PLUS) b.writeByte(0xa0);
      else if (op == TK_MINUS) b.writeByte(0xa1);
      else if (op == TK_STAR) b.writeByte(0xa2);
      else if (op == TK_SLASH) b.writeByte(0xa3);
      else if (op == TK_EQEQ) b.writeByte(0x61);
      else if (op == TK_NEQ) b.writeByte(0x62);
      else if (op == TK_LT) b.writeByte(0x63);
      else if (op == TK_GT) b.writeByte(0x64);
      else if (op == TK_LTE) b.writeByte(0x65);
      else if (op == TK_GTE) b.writeByte(0x66);
      return;
    }
    if (node.intVal == TY_F32) {
      if (op == TK_PLUS) b.writeByte(0x92);
      else if (op == TK_MINUS) b.writeByte(0x93);
      else if (op == TK_STAR) b.writeByte(0x94);
      else if (op == TK_SLASH) b.writeByte(0x95);
      else if (op == TK_EQEQ) b.writeByte(0x5b);
      else if (op == TK_NEQ) b.writeByte(0x5c);
      else if (op == TK_LT) b.writeByte(0x5d);
      else if (op == TK_GT) b.writeByte(0x5e);
      else if (op == TK_LTE) b.writeByte(0x5f);
      else if (op == TK_GTE) b.writeByte(0x60);
      return;
    }
    if (node.intVal == TY_I64 || node.intVal == TY_U64) {
      let isU64Op = node.intVal == TY_U64;
      if (op == TK_PLUS) b.writeByte(0x7c);
      else if (op == TK_MINUS) b.writeByte(0x7d);
      else if (op == TK_STAR) b.writeByte(0x7e);
      else if (op == TK_SLASH) b.writeByte(0x80 if isU64Op else 0x7f);
      else if (op == TK_PERCENT) b.writeByte(0x82 if isU64Op else 0x81);
      else if (op == TK_AMP) b.writeByte(0x83);
      else if (op == TK_PIPE) b.writeByte(0x84);
      else if (op == TK_CARET) b.writeByte(0x85);
      else if (op == TK_SHL) b.writeByte(0x86);
      else if (op == TK_SHR) b.writeByte(0x88 if isU64Op else 0x87);
      else if (op == TK_EQEQ) b.writeByte(0x51);
      else if (op == TK_NEQ) b.writeByte(0x52);
      else if (op == TK_LT) b.writeByte(0x54 if isU64Op else 0x53);
      else if (op == TK_GT) b.writeByte(0x56 if isU64Op else 0x55);
      else if (op == TK_LTE) b.writeByte(0x58 if isU64Op else 0x57);
      else if (op == TK_GTE) b.writeByte(0x5a if isU64Op else 0x59);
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
    if (gSanitizeOverflow != 0 && !isU32Op && (op == TK_PLUS || op == TK_MINUS || op == TK_STAR)) {
      let s0 = this.scratchLocal;
      let s1 = this.scratchLocal + 1;
      let op64: i32 = 0x7c if op == TK_PLUS else (0x7d if op == TK_MINUS else 0x7e);
      let op32: i32 = 0x6a if op == TK_PLUS else (0x6b if op == TK_MINUS else 0x6c);
      this.localSet(s1);
      this.localSet(s0);
      this.localGet(s0);
      b.writeByte(0xac); // i64.extend_i32_s
      this.localGet(s1);
      b.writeByte(0xac); // i64.extend_i32_s
      b.writeByte(op64);
      this.localGet(s0);
      this.localGet(s1);
      b.writeByte(op32);
      this.localTee(s0);
      b.writeByte(0xac); // i64.extend_i32_s
      b.writeByte(0x52); // i64.ne
      b.writeByte(0x04); // if void
      b.writeByte(0x40);
      b.writeByte(0x00); // unreachable (overflow trap)
      b.writeByte(0x0b); // end
      this.localGet(s0);
      return;
    }
    if (op == TK_PLUS) b.writeByte(0x6a);
    else if (op == TK_MINUS) b.writeByte(0x6b);
    else if (op == TK_STAR) b.writeByte(0x6c);
    else if (op == TK_SLASH) b.writeByte(0x6e if isU32Op else 0x6d);
    else if (op == TK_PERCENT) b.writeByte(0x70 if isU32Op else 0x6f);
    else if (op == TK_AMP) b.writeByte(0x71);
    else if (op == TK_PIPE) b.writeByte(0x72);
    else if (op == TK_CARET) b.writeByte(0x73);
    else if (op == TK_SHL) b.writeByte(0x74);
    else if (op == TK_SHR) b.writeByte(0x76 if (isU32Op || node.resolvedType == TY_U32 || node.resolvedType == TY_USIZE) else 0x75);
    else if (op == TK_EQEQ) b.writeByte(0x46);
    else if (op == TK_NEQ) b.writeByte(0x47);
    else if (op == TK_LT) b.writeByte(0x49 if isU32Op else 0x48);
    else if (op == TK_GT) b.writeByte(0x4b if isU32Op else 0x4a);
    else if (op == TK_LTE) b.writeByte(0x4d if isU32Op else 0x4c);
    else if (op == TK_GTE) b.writeByte(0x4f if isU32Op else 0x4e);
  }

  emitExprAssign(node: AstNode): void {
    let b = this.out;
    let k = node.kind;
    let lhs = node.left;
    if (lhs == null) return;
    if (lhs.kind == NodeKind.Ident) {
      let valStructCopySz = lhs.intVal;
      if (valStructCopySz == 0 && lhs.resolvedIdx < 0 && node.op == TK_EQ) {
        valStructCopySz = findValueStructSize(this.firstStruct, lhs.resolvedType);
      }
      if (valStructCopySz > 0 && node.op == TK_EQ) {
        if (lhs.resolvedIdx >= 0) {
          // In-place copy into existing value-struct local slot (when initialized) so loop `__sp` reclamation stays safe.
          this.emitExpr(node.right);
          this.localSet(this.scratchLocal);
          this.localGet(lhs.resolvedIdx);
          this.ifVoid();
          this.localGet(lhs.resolvedIdx);
          this.localGet(this.scratchLocal);
          this.i32Const(valStructCopySz);
          this.memCopy();
          this.elseOp();
          this.localGet(this.scratchLocal);
          this.localSet(lhs.resolvedIdx);
          this.endBlock();
          this.localGet(lhs.resolvedIdx);
          return;
        } else {
          // GlobalLet value struct: allocate persistent heap slot (once) and copy into it instead of storing a local `__sp` ptr.
          let gIdx = -(lhs.resolvedIdx + 1);
          let aligned = (valStructCopySz + 7) & ~7;
          this.emitExpr(node.right);
          this.localSet(this.scratchLocal);
          this.globalGet(gIdx);
          this.i32Eqz();
          this.ifVoid();
          if (this.allocFnIdx >= 0) {
            this.i32Const(aligned);
            b.writeByte(0x10); emitU32(b, this.allocFnIdx);
            this.globalSet(gIdx);
          } else {
            let growPages = (aligned + 65535) >> 16;
            if (growPages < 16) growPages = 16;
            this.globalGet(this.bumpGlobalIdx);
            this.i32Const(aligned);
            this.i32Add();
            b.writeByte(0x3f); b.writeByte(0x00); // memory.size
            this.i32Const(16);
            b.writeByte(0x74); // i32.shl
            b.writeByte(0x4b); // i32.gt_u
            this.ifVoid();
            this.i32Const(growPages);
            b.writeByte(0x40); b.writeByte(0x00); // memory.grow
            this.drop();
            this.endBlock();
            this.globalGet(this.bumpGlobalIdx);
            this.globalSet(gIdx);
            this.globalGet(this.bumpGlobalIdx);
            this.i32Const(aligned);
            this.i32Add();
            this.globalSet(this.bumpGlobalIdx);
          }
          this.endBlock();
          this.globalGet(gIdx);
          this.localGet(this.scratchLocal);
          this.i32Const(valStructCopySz);
          this.memCopy();
          this.globalGet(gIdx);
          return;
        }
      }
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        this.emitExpr(lhs);
        let rNode = node.right;
        this.emitExpr(rNode);
        let rTy = rNode.resolvedType if rNode != null else TY_I32;
        emitNumericCoercion(b, rTy, lhs.resolvedType);
        if (lhs.resolvedType == TY_F64) {
          b.writeByte(0xa0 if node.op == TK_PLUSEQ else 0xa1);
        } else if (lhs.resolvedType == TY_F32) {
          b.writeByte(0x92 if node.op == TK_PLUSEQ else 0x93);
        } else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) {
          b.writeByte(0x7c if node.op == TK_PLUSEQ else 0x7d);
        } else {
          b.writeByte(0x6a if node.op == TK_PLUSEQ else 0x6b);
        }
      } else {
        let rNode = node.right;
        this.emitExpr(rNode);
        let rTy = rNode.resolvedType if rNode != null else TY_I32;
        emitNumericCoercion(b, rTy, lhs.resolvedType);
      }
      if (lhs.resolvedIdx >= 0) {
        b.writeByte(0x22); // local.tee
        emitU32(b, lhs.resolvedIdx);
      } else {
        let gIdx = -(lhs.resolvedIdx + 1);
        b.writeByte(0x24); // global.set
        emitU32(b, gIdx);
        b.writeByte(0x23); // global.get
        emitU32(b, gIdx);
      }
    } else if (lhs.kind == NodeKind.Member) {
      if (this.gcNative != 0 && lhs.left != null && node.op == TK_EQ) {
        let gcStPtr = this.lookupGcStructInfo(lhs.left.resolvedType);
        if (gcStPtr != 0) {
          let fIdx = this.lookupGcFieldIdx(gcStPtr, lhs.resolvedIdx);
          if (fIdx >= 0) {
            let si = gcStPtr as StructInfo;
            this.emitExpr(lhs.left);
            let rNode = node.right;
            let valGcSt = this.lookupGcStructInfo(lhs.resolvedType);
            if (rNode != null && rNode.kind == NodeKind.Null && valGcSt != 0) {
              b.writeByte(0xd0); // ref.null $t
              emitI32(b, (valGcSt as StructInfo).gcTypeIdx);
            } else {
              this.emitExpr(rNode);
              let rTy = rNode.resolvedType if rNode != null else TY_I32;
              emitNumericCoercion(b, rTy, lhs.resolvedType);
            }
            b.writeByte(0xfb);
            emitU32(b, 5); // struct.set
            emitU32(b, si.gcTypeIdx);
            emitU32(b, fIdx);
            if (valGcSt != 0) {
              b.writeByte(0xd0);
              emitI32(b, (valGcSt as StructInfo).gcTypeIdx);
            } else {
              emitTypedZero(b, lhs.resolvedType);
            }
            return;
          }
        }
      }
      if (this.sroaCount > 0 && lhs.intVal == 0) {
        let mBase = lhs.left;
        if (mBase != null && mBase.kind == NodeKind.Ident) {
          let sLoc = this.lookupSroaFieldLocal(mBase.resolvedIdx, lhs.resolvedIdx);
          if (sLoc >= 0) {
            if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
              this.localGet(sLoc);
              let rNode = node.right;
              this.emitExpr(rNode);
              let rTy = rNode.resolvedType if rNode != null else TY_I32;
              emitNumericCoercion(b, rTy, lhs.resolvedType);
              if (lhs.resolvedType == TY_F64) {
                b.writeByte(0xa0 if node.op == TK_PLUSEQ else 0xa1);
              } else if (lhs.resolvedType == TY_F32) {
                b.writeByte(0x92 if node.op == TK_PLUSEQ else 0x93);
              } else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) {
                b.writeByte(0x7c if node.op == TK_PLUSEQ else 0x7d);
              } else {
                b.writeByte(0x6a if node.op == TK_PLUSEQ else 0x6b);
              }
            } else {
              let rNode = node.right;
              this.emitExpr(rNode);
              let rTy = rNode.resolvedType if rNode != null else TY_I32;
              emitNumericCoercion(b, rTy, lhs.resolvedType);
            }
            this.localSet(sLoc);
            emitTypedZero(b, lhs.resolvedType);
            return;
          }
        }
      }
      if (lhs.intVal > 0 && node.op == TK_EQ) {
        this.emitExpr(lhs.left);
        if (lhs.resolvedIdx > 0) {
          b.writeByte(0x41); emitI32(b, lhs.resolvedIdx);
          b.writeByte(0x6a);
        }
        this.emitExpr(node.right);
        b.writeByte(0x41); emitI32(b, lhs.intVal);
        b.writeByte(0xfc); emitU32(b, 10); b.writeByte(0x00); b.writeByte(0x00); // memory.copy
        b.writeByte(0x41); emitI32(b, 0);
        return;
      }
      let memAlign = 0 if (lhs.op & 4) != 0 else -1;
      this.emitExpr(lhs.left);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        this.localTee(this.scratchLocal);
        this.localGet(this.scratchLocal);
        this.emitLoad(lhs.resolvedType, memAlign, lhs.resolvedIdx);
        let rNode = node.right;
        this.emitExpr(rNode);
        let rTy = rNode.resolvedType if rNode != null else TY_I32;
        emitNumericCoercion(b, rTy, lhs.resolvedType);
        if (lhs.resolvedType == TY_F64) {
          b.writeByte(0xa0 if node.op == TK_PLUSEQ else 0xa1);
        } else if (lhs.resolvedType == TY_F32) {
          b.writeByte(0x92 if node.op == TK_PLUSEQ else 0x93);
        } else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) {
          b.writeByte(0x7c if node.op == TK_PLUSEQ else 0x7d);
        } else {
          b.writeByte(0x6a if node.op == TK_PLUSEQ else 0x6b);
        }
      } else {
        let rNode = node.right;
        this.emitExpr(rNode);
        let rTy = rNode.resolvedType if rNode != null else TY_I32;
        emitNumericCoercion(b, rTy, lhs.resolvedType);
      }
      this.emitStore(lhs.resolvedType, memAlign, lhs.resolvedIdx);
      emitTypedZero(b, lhs.resolvedType);
    } else if (lhs.kind == NodeKind.Index) {
      this.emitIndexAddr(lhs);
      if (lhs.intVal > 0 && node.op == TK_EQ) {
        this.emitExpr(node.right);
        b.writeByte(0x41); emitI32(b, lhs.intVal);
        b.writeByte(0xfc); emitU32(b, 10); b.writeByte(0x00); b.writeByte(0x00); // memory.copy
        b.writeByte(0x41); emitI32(b, 0);
        return;
      }
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        this.localTee(this.scratchLocal);
        this.localGet(this.scratchLocal);
        this.emitLoad(lhs.resolvedType, -1, 0);
        let rNode = node.right;
        this.emitExpr(rNode);
        let rTy = rNode.resolvedType if rNode != null else TY_I32;
        emitNumericCoercion(b, rTy, lhs.resolvedType);
        if (lhs.resolvedType == TY_F64) {
          b.writeByte(0xa0 if node.op == TK_PLUSEQ else 0xa1);
        } else if (lhs.resolvedType == TY_F32) {
          b.writeByte(0x92 if node.op == TK_PLUSEQ else 0x93);
        } else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) {
          b.writeByte(0x7c if node.op == TK_PLUSEQ else 0x7d);
        } else {
          b.writeByte(0x6a if node.op == TK_PLUSEQ else 0x6b);
        }
      } else {
        let rNode = node.right;
        this.emitExpr(rNode);
        let rTy = rNode.resolvedType if rNode != null else TY_I32;
        emitNumericCoercion(b, rTy, lhs.resolvedType);
      }
      this.emitStore(lhs.resolvedType, -1, 0);
      emitTypedZero(b, lhs.resolvedType);
    } else if (lhs.kind == NodeKind.Unary && lhs.op == TK_STAR) {
      this.emitExpr(lhs.left);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        this.localTee(this.scratchLocal);
        this.localGet(this.scratchLocal);
        this.emitLoad(lhs.resolvedType, -1, 0);
        let rNode = node.right;
        this.emitExpr(rNode);
        let rTy = rNode.resolvedType if rNode != null else TY_I32;
        emitNumericCoercion(b, rTy, lhs.resolvedType);
        if (lhs.resolvedType == TY_F64) {
          b.writeByte(0xa0 if node.op == TK_PLUSEQ else 0xa1);
        } else if (lhs.resolvedType == TY_F32) {
          b.writeByte(0x92 if node.op == TK_PLUSEQ else 0x93);
        } else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) {
          b.writeByte(0x7c if node.op == TK_PLUSEQ else 0x7d);
        } else {
          b.writeByte(0x6a if node.op == TK_PLUSEQ else 0x6b);
        }
      } else {
        let rNode = node.right;
        this.emitExpr(rNode);
        let rTy = rNode.resolvedType if rNode != null else TY_I32;
        emitNumericCoercion(b, rTy, lhs.resolvedType);
      }
      this.emitStore(lhs.resolvedType, -1, 0);
      emitTypedZero(b, lhs.resolvedType);
    }
  }

  emitExprCall(node: AstNode): void {
    let b = this.out;
    let k = node.kind;
    // Builtins
    if (node.resolvedIdx == BUILTIN_LOAD) {
      // load<T>(ptr)
      this.emitExpr(node.firstChild);
      this.emitLoad(node.resolvedType, 0, 0);
      return;
    }
    if (node.resolvedIdx == BUILTIN_STORE) {
      // store<T>(ptr, val)
      let arg0 = node.firstChild;
      let arg1 = arg0.next if arg0 != null else null;
      this.emitExpr(arg0);
      this.emitExpr(arg1);
      let storeTy = node.extra?.resolvedType ?? TY_I32;
      this.emitStore(storeTy, 0, 0);
      return;
    }
    if (node.resolvedIdx == BUILTIN_CHANGETYPE) {
      // (ptr as T)
      this.emitExpr(node.firstChild);
      return;
    }
    if (node.resolvedIdx == BUILTIN_MEM_GROW) {
      // memory.grow(pages)
      this.emitExpr(node.firstChild);
      b.writeByte(0x40);
      b.writeByte(0x00);
      return;
    }
    if (node.resolvedIdx == BUILTIN_MEM_COPY) {
      let a0 = node.firstChild;
      let a1 = a0.next if a0 != null else null;
      let a2 = a1.next if a1 != null else null;
      this.emitExpr(a0);
      this.emitExpr(a1);
      this.emitExpr(a2);
      this.memCopy();
      return;
    }
    if (node.resolvedIdx == BUILTIN_MEM_FILL) {
      let a0 = node.firstChild;
      let a1 = a0.next if a0 != null else null;
      let a2 = a1.next if a1 != null else null;
      this.emitExpr(a0);
      this.emitExpr(a1);
      this.emitExpr(a2);
      this.memFill();
      return;
    }
    if (node.resolvedIdx == BUILTIN_ATOMIC_LOAD) {
      // atomicLoad<T>(ptr, order)
      let arg0 = node.firstChild;
      let arg1 = arg0.next if arg0 != null else null;
      let elemTy = atomicElemTypeS0(node, arg0, null);
      this.emitExpr(arg0);
      if (arg1 != null && arg1.kind != NodeKind.Int) {
        this.emitExpr(arg1);
        b.writeByte(0x1a); // drop
      }
      emitAtomicOp(b, 0x10, elemTy, true);
      return;
    }
    if (node.resolvedIdx == BUILTIN_ATOMIC_STORE) {
      // atomicStore<T>(ptr, val, order)
      let arg0 = node.firstChild;
      let arg1 = arg0.next if arg0 != null else null;
      let arg2 = arg1.next if arg1 != null else null;
      let elemTy = atomicElemTypeS0(node, arg0, arg1);
      this.emitExpr(arg0);
      this.emitExpr(arg1);
      if (arg1 != null) emitNumericCoercion(b, arg1.resolvedType, elemTy);
      if (arg2 != null && arg2.kind != NodeKind.Int) {
        this.emitExpr(arg2);
        b.writeByte(0x1a); // drop
      }
      emitAtomicOp(b, 0x17, elemTy, false);
      return;
    }
    if (node.resolvedIdx == BUILTIN_ATOMIC_CAS) {
      // atomicCas<T>(ptr, expected, desired, order)
      let arg0 = node.firstChild;
      let arg1 = arg0.next if arg0 != null else null;
      let arg2 = arg1.next if arg1 != null else null;
      let arg3 = arg2.next if arg2 != null else null;
      let elemTy = atomicElemTypeS0(node, arg0, arg1);
      this.emitExpr(arg0);
      this.emitExpr(arg1);
      if (arg1 != null) emitNumericCoercion(b, arg1.resolvedType, elemTy);
      this.emitExpr(arg2);
      if (arg2 != null) emitNumericCoercion(b, arg2.resolvedType, elemTy);
      if (arg3 != null && arg3.kind != NodeKind.Int) {
        this.emitExpr(arg3);
        b.writeByte(0x1a); // drop
      }
      emitAtomicOp(b, 0x48, elemTy, true);
      return;
    }
    if (node.resolvedIdx == BUILTIN_ATOMIC_ADD) {
      // atomicAdd<T>(ptr, delta, order)
      let arg0 = node.firstChild;
      let arg1 = arg0.next if arg0 != null else null;
      let arg2 = arg1.next if arg1 != null else null;
      let elemTy = atomicElemTypeS0(node, arg0, arg1);
      this.emitExpr(arg0);
      this.emitExpr(arg1);
      if (arg1 != null) emitNumericCoercion(b, arg1.resolvedType, elemTy);
      if (arg2 != null && arg2.kind != NodeKind.Int) {
        this.emitExpr(arg2);
        b.writeByte(0x1a); // drop
      }
      emitAtomicOp(b, 0x1e, elemTy, true);
      return;
    }
    if (node.resolvedIdx == BUILTIN_FENCE) {
      // fence(order)
      let fc = node.firstChild;
      if (fc != null && fc.kind != NodeKind.Int) {
        this.emitExpr(fc);
        b.writeByte(0x1a); // drop
      }
      b.writeByte(0xfe);
      b.writeByte(0x03);
      b.writeByte(0x00);
      return;
    }
    if (node.resolvedIdx == BUILTIN_ATOMIC_WAIT) {
      // atomicWait32(ptr, expected, timeoutNs) -> memory.atomic.wait32 (0xfe 0x01)
      let arg0 = node.firstChild;
      let arg1 = arg0.next if arg0 != null else null;
      let arg2 = arg1.next if arg1 != null else null;
      this.emitExpr(arg0);
      this.emitExpr(arg1);
      if (arg2 != null && arg2.resolvedType != TY_I64 && arg2.resolvedType != TY_U64) {
        this.emitExpr(arg2);
        b.writeByte(0xac); // i64.extend_i32_s
      } else if (arg2 != null) {
        this.emitExpr(arg2);
      } else {
        b.writeByte(0x42); emitI32(b, -1); // i64.const -1
      }
      b.writeByte(0xfe);
      b.writeByte(0x01); emitU32(b, 2); emitU32(b, 0);
      return;
    }
    if (node.resolvedIdx == BUILTIN_ATOMIC_NOTIFY) {
      // atomicNotify(ptr, count) -> memory.atomic.notify (0xfe 0x00)
      let arg0 = node.firstChild;
      let arg1 = arg0.next if arg0 != null else null;
      this.emitExpr(arg0);
      if (arg1 != null) this.emitExpr(arg1);
      else { b.writeByte(0x41); emitI32(b, -1); }
      b.writeByte(0xfe);
      b.writeByte(0x00); emitU32(b, 2); emitU32(b, 0);
      return;
    }
    if (node.resolvedIdx == BUILTIN_THREAD_YIELD) {
      // threadYield() -> no-op
      return;
    }
    if (node.resolvedIdx == BUILTIN_THREAD_SPAWN) {
      // threadSpawn(workerFn, stackTop, argPtr)
      let a0 = node.firstChild;
      let a1 = a0.next if a0 != null else null;
      let a2 = a1.next if a1 != null else null;
      if (this.spawnFnIdx >= 0 && a0 != null) {
        if (a0.kind == NodeKind.Ident) {
          let wIdx = a0.resolvedIdx;
          if (this.threadShift > 0 && wIdx >= this.impCount) wIdx += this.threadShift;
          b.writeByte(0x41); emitI32(b, wIdx);
        } else {
          this.emitExpr(a0);
        }
        if (a1 != null) {
          this.emitExpr(a1);
          if (a1.resolvedType != TY_VOID) b.writeByte(0x1a);
        }
        if (a2 != null) this.emitExpr(a2);
        else { b.writeByte(0x41); emitI32(b, 0); }
        b.writeByte(0x10); emitU32(b, this.spawnFnIdx);
        return;
      }
      let a = a1;
      while (a != null) {
        this.emitExpr(a);
        if (a.resolvedType != TY_VOID) b.writeByte(0x1a);
        a = a.next;
      }
      b.writeByte(0x41); emitI32(b, 0);
      return;
    }
    if (node.resolvedIdx == BUILTIN_ATOMIC_WAIT64) {
      // atomicWait64(ptr, expected, timeoutNs) -> memory.atomic.wait64 (0xfe 0x02)
      let arg0 = node.firstChild;
      let arg1 = arg0.next if arg0 != null else null;
      let arg2 = arg1.next if arg1 != null else null;
      this.emitExpr(arg0);
      this.emitExpr(arg1);
      if (arg1 != null) emitNumericCoercion(b, arg1.resolvedType, TY_I64);
      if (arg2 != null && arg2.resolvedType != TY_I64 && arg2.resolvedType != TY_U64) {
        this.emitExpr(arg2);
        b.writeByte(0xac); // i64.extend_i32_s
      } else if (arg2 != null) {
        this.emitExpr(arg2);
      } else {
        b.writeByte(0x42); emitI32(b, -1); // i64.const -1
      }
      b.writeByte(0xfe);
      b.writeByte(0x02); emitU32(b, 3); emitU32(b, 0);
      return;
    }
    if (node.resolvedIdx == -53) {
      // subgroup_ballot(pred) -> drop arg, push i32.const 0 on CPU/WASM
      let fc = node.firstChild;
      if (fc != null) {
        this.emitExpr(fc);
        if (fc.resolvedType != TY_VOID) b.writeByte(0x1a);
      }
      b.writeByte(0x41); emitI32(b, 0);
      return;
    }
    if (node.resolvedIdx == -54) {
      // threadId() -> call host_thread_id in shared-memory mode, else 0
      if (this.tidFnIdx >= 0) {
        b.writeByte(0x10); emitU32(b, this.tidFnIdx);
      } else {
        b.writeByte(0x41); emitI32(b, 0);
      }
      return;
    }
    if (node.resolvedIdx == BUILTIN_THREAD_JOIN) {
      // threadJoin(tid) -> call host_thread_join in shared-memory mode, else -1
      let a0 = node.firstChild;
      if (this.tidFnIdx >= 0) {
        if (a0 != null) this.emitExpr(a0);
        else { b.writeByte(0x41); emitI32(b, 0); }
        b.writeByte(0x10); emitU32(b, this.tidFnIdx + 1);
      } else {
        if (a0 != null) {
          this.emitExpr(a0);
          if (a0.resolvedType != TY_VOID) b.writeByte(0x1a);
        }
        b.writeByte(0x41); emitI32(b, -1);
      }
      return;
    }
    if (node.resolvedIdx == BUILTIN_CALL_INDIRECT1) {
      // callIndirect1(fnPtr, arg0) -> (i32) -> i32
      let a0 = node.firstChild;
      let a1 = a0.next if a0 != null else null;
      if (a1 != null) this.emitExpr(a1);
      else { b.writeByte(0x41); emitI32(b, 0); }
      if (a0 != null) this.emitExpr(a0);
      else { b.writeByte(0x41); emitI32(b, 0); }
      b.writeByte(0x11); emitU32(b, this.typeCall1Idx); b.writeByte(0x00);
      return;
    }
    if (node.resolvedIdx == BUILTIN_CALL_INDIRECT_RANGE) {
      // callIndirectRange(fnPtr, lo, hi, ctx) -> (i32, i32, i32) -> i32
      let a0 = node.firstChild;
      let a1 = a0.next if a0 != null else null;
      let a2 = a1.next if a1 != null else null;
      let a3 = a2.next if a2 != null else null;
      if (a1 != null) this.emitExpr(a1);
      else { b.writeByte(0x41); emitI32(b, 0); }
      if (a2 != null) this.emitExpr(a2);
      else { b.writeByte(0x41); emitI32(b, 0); }
      if (a3 != null) this.emitExpr(a3);
      else { b.writeByte(0x41); emitI32(b, 0); }
      if (a0 != null) this.emitExpr(a0);
      else { b.writeByte(0x41); emitI32(b, 0); }
      b.writeByte(0x11); emitU32(b, this.typeCallRangeIdx); b.writeByte(0x00);
      return;
    }
    if (node.resolvedIdx <= BUILTIN_ATOMIC_XCHG && node.resolvedIdx >= BUILTIN_ATOMIC_SUB && node.firstChild != null) {
      // atomicExchange (-45), atomicAnd (-46), atomicOr (-47), atomicXor (-48), atomicSub (-49)
      let arg0 = node.firstChild;
      let arg1 = arg0.next if arg0 != null else null;
      let arg2 = arg1.next if arg1 != null else null;
      let elemTy = atomicElemTypeS0(node, arg0, arg1);
      this.emitExpr(arg0);
      this.emitExpr(arg1);
      if (arg1 != null) emitNumericCoercion(b, arg1.resolvedType, elemTy);
      if (arg2 != null && arg2.kind != NodeKind.Int) {
        this.emitExpr(arg2);
        b.writeByte(0x1a); // drop
      }
      let op32 = 0x41;
      if (node.resolvedIdx == BUILTIN_ATOMIC_AND) op32 = 0x2c;
      else if (node.resolvedIdx == BUILTIN_ATOMIC_OR) op32 = 0x33;
      else if (node.resolvedIdx == BUILTIN_ATOMIC_XOR) op32 = 0x3a;
      else if (node.resolvedIdx == BUILTIN_ATOMIC_SUB) op32 = 0x25;
      emitAtomicOp(b, op32, elemTy, true);
      return;
    }
    if ((node.resolvedIdx == BUILTIN_ATOMIC_MIN || node.resolvedIdx == BUILTIN_ATOMIC_MAX) && node.firstChild != null) {
      // atomicMin (-50) / atomicMax (-51) via lock-free atomic CAS loop
      let arg0 = node.firstChild;
      let arg1 = arg0.next if arg0 != null else null;
      let arg2 = arg1.next if arg1 != null else null;
      let elemTy = atomicElemTypeS0(node, arg0, arg1);
      let is64 = elemTy == TY_I64 || elemTy == TY_U64;
      let isMax = node.resolvedIdx == BUILTIN_ATOMIC_MAX;
      let ptrLoc = this.rmwPtrLocal if this.hasExplicitRmwLocals != 0 else (this.scratchLocal + 2);
      this.emitExpr(arg0);
      this.emitExpr(arg1);
      if (arg1 != null) emitNumericCoercion(b, arg1.resolvedType, elemTy);
      if (arg2 != null && arg2.kind != NodeKind.Int) {
        this.emitExpr(arg2);
        b.writeByte(0x1a); // drop
      }
      if (is64) {
        let base64 = this.rmw64BaseLocal if this.hasExplicitRmwLocals != 0 else (this.scratchLocal + 6);
        let val64Loc = base64;
        let old64Loc = base64 + 1;
        let des64Loc = base64 + 2;
        let cmpOp64 = (0x56 if isMax else 0x54) if elemTy == TY_U64 else (0x55 if isMax else 0x53);
        b.writeByte(0x21); emitU32(b, val64Loc);
        b.writeByte(0x21); emitU32(b, ptrLoc);
        b.writeByte(0x20); emitU32(b, ptrLoc);
        b.writeByte(0xfe); b.writeByte(0x11); emitU32(b, 3); emitU32(b, 0); // i64.atomic.load
        b.writeByte(0x21); emitU32(b, old64Loc);
        b.writeByte(0x03); b.writeByte(0x40); // loop
        b.writeByte(0x20); emitU32(b, val64Loc);
        b.writeByte(0x20); emitU32(b, old64Loc);
        b.writeByte(0x20); emitU32(b, val64Loc);
        b.writeByte(0x20); emitU32(b, old64Loc);
        b.writeByte(cmpOp64); // i64.gt_{u,s} / i64.lt_{u,s}
        b.writeByte(0x1b); // select
        b.writeByte(0x21); emitU32(b, des64Loc);
        b.writeByte(0x20); emitU32(b, ptrLoc);
        b.writeByte(0x20); emitU32(b, old64Loc);
        b.writeByte(0x20); emitU32(b, des64Loc);
        b.writeByte(0xfe); b.writeByte(0x49); emitU32(b, 3); emitU32(b, 0); // i64.atomic.rmw.cmpxchg
        b.writeByte(0x22); emitU32(b, des64Loc); // tee prev
        b.writeByte(0x20); emitU32(b, old64Loc);
        b.writeByte(0x52); // i64.ne
        b.writeByte(0x04); b.writeByte(0x40); // if
        b.writeByte(0x20); emitU32(b, des64Loc);
        b.writeByte(0x21); emitU32(b, old64Loc);
        b.writeByte(0x0c); emitU32(b, 1); // br loop
        b.writeByte(0x0b); // end if
        b.writeByte(0x0b); // end loop
        b.writeByte(0x20); emitU32(b, des64Loc);
      } else {
        let base32 = this.rmw32BaseLocal if this.hasExplicitRmwLocals != 0 else (this.scratchLocal + 3);
        let val32Loc = base32;
        let old32Loc = base32 + 1;
        let des32Loc = base32 + 2;
        let isUnsigned32 = elemTy == TY_U32 || elemTy == TY_USIZE || elemTy == TY_U8 || elemTy == TY_U16;
        let cmpOp = (0x4b if isMax else 0x49) if isUnsigned32 else (0x4a if isMax else 0x48);
        b.writeByte(0x21); emitU32(b, val32Loc);
        b.writeByte(0x21); emitU32(b, ptrLoc);
        b.writeByte(0x20); emitU32(b, ptrLoc);
        emitAtomicOp(b, 0x10, elemTy, true); // atomic load
        b.writeByte(0x21); emitU32(b, old32Loc);
        b.writeByte(0x03); b.writeByte(0x40); // loop
        b.writeByte(0x20); emitU32(b, val32Loc);
        b.writeByte(0x20); emitU32(b, old32Loc);
        b.writeByte(0x20); emitU32(b, val32Loc);
        b.writeByte(0x20); emitU32(b, old32Loc);
        b.writeByte(cmpOp);
        b.writeByte(0x1b); // select
        b.writeByte(0x21); emitU32(b, des32Loc);
        b.writeByte(0x20); emitU32(b, ptrLoc);
        b.writeByte(0x20); emitU32(b, old32Loc);
        b.writeByte(0x20); emitU32(b, des32Loc);
        emitAtomicOp(b, 0x48, elemTy, true); // atomic cmpxchg
        b.writeByte(0x22); emitU32(b, des32Loc); // tee prev
        b.writeByte(0x20); emitU32(b, old32Loc);
        b.writeByte(0x47); // i32.ne
        b.writeByte(0x04); b.writeByte(0x40); // if
        b.writeByte(0x20); emitU32(b, des32Loc);
        b.writeByte(0x21); emitU32(b, old32Loc);
        b.writeByte(0x0c); emitU32(b, 1); // br loop
        b.writeByte(0x0b); // end if
        b.writeByte(0x0b); // end loop
        b.writeByte(0x20); emitU32(b, des32Loc);
      }
      return;
    }
    if (node.resolvedIdx == BUILTIN_THREAD_ID_X || node.resolvedIdx == BUILTIN_THREAD_ID_Y || node.resolvedIdx == BUILTIN_THREAD_ID_Z) {
      b.writeByte(0x41); b.writeByte(0x00);
      return;
    }
    if (node.resolvedIdx == -39) {
      // workgroupLoadF32(idx) -> drop idx, push f32.const 0.0 fallback on CPU/WASM
      let fc = node.firstChild;
      if (fc != null) {
        this.emitExpr(fc);
        b.writeByte(0x1a);
      }
      b.writeByte(0x43); b.writeF32(0.0);
      return;
    }
    if (node.resolvedIdx == -40) {
      // workgroupStoreF32(idx, val) -> drop args on CPU/WASM
      let a = node.firstChild;
      while (a != null) {
        this.emitExpr(a);
        if (a.resolvedType != TY_VOID) b.writeByte(0x1a);
        a = a.next;
      }
      return;
    }
    if (node.resolvedIdx == -41) {
      b.writeByte(0x41); emitI32(b, this.symPtrAddr);
      return;
    }
    if (node.resolvedIdx == -42) {
      b.writeByte(0x41); emitI32(b, this.symCount);
      return;
    }
    if (node.resolvedIdx == -43) {
      b.writeByte(0x41); emitI32(b, this.propPtrAddr);
      return;
    }
    if (node.resolvedIdx == -44) {
      b.writeByte(0x41); emitI32(b, this.propCount);
      return;
    }
    if (node.resolvedIdx == BUILTIN_VOLATILE_LOAD) {
      // volatileLoad<T>(ptr)
      this.emitExpr(node.firstChild);
      this.emitLoad(node.resolvedType, 0, 0);
      return;
    }
    if (node.resolvedIdx == BUILTIN_VOLATILE_STORE) {
      // volatileStore<T>(ptr, val)
      let arg0 = node.firstChild;
      let arg1 = arg0.next if arg0 != null else null;
      this.emitExpr(arg0);
      this.emitExpr(arg1);
      let ex = node.extra;
      let storeTy = ex.resolvedType if ex != null else TY_I32;
      if (ex == null && arg0 != null) {
        let pTy = arg0.resolvedType;
        if (isPtrType(pTy)) storeTy = ptrElemType(pTy);
        else if (arg1 != null) storeTy = arg1.resolvedType;
      }
      this.emitStore(storeTy, 0, 0);
      return;
    }
    if (node.resolvedIdx == BUILTIN_IO_BARRIER || node.resolvedIdx == -65 || node.resolvedIdx == -66 || node.resolvedIdx == -67) {
      // ioBarrier / cli / sti / hlt -> no-op on WASM
      return;
    }
    if (node.resolvedIdx == -64 || node.resolvedIdx == -69 || node.resolvedIdx == -70 || node.resolvedIdx == -72 || node.resolvedIdx == -74 || node.resolvedIdx == -75 || node.resolvedIdx == -77 || node.resolvedIdx == -78 || node.resolvedIdx == -79 || node.resolvedIdx == -81 || node.resolvedIdx == -84) {
      // outb / writeCr3 / invlpg / wrmsr / lidt / lgdt / setBasepri / intTrigger / ltr / outl / outw -> drop args on WASM
      let a = node.firstChild;
      while (a != null) {
        this.emitExpr(a);
        if (a.resolvedType != TY_VOID) b.writeByte(0x1a);
        a = a.next;
      }
      return;
    }
    if (node.resolvedIdx == BUILTIN_FN_ADDR) {
      // fnAddr(fnIdent) -> i32.const adjusted wasmIdx
      let fIdx = node.intVal;
      if (this.threadShift > 0 && fIdx >= this.impCount) fIdx += this.threadShift;
      b.writeByte(0x41); emitI32(b, fIdx);
      return;
    }
    if (node.resolvedIdx == -63 || node.resolvedIdx == -80 || node.resolvedIdx == -83) {
      // inb(port) / inl(port) / inw(port) -> drop arg0, push i32.const 0
      let fc = node.firstChild;
      if (fc != null) {
        this.emitExpr(fc);
        if (fc.resolvedType != TY_VOID) b.writeByte(0x1a);
      }
      b.writeByte(0x41); b.writeByte(0x00);
      return;
    }
    if (node.resolvedIdx == -68 || node.resolvedIdx == -73 || node.resolvedIdx == -82) {
      // readCr3 / rdtsc / readCr2 -> i64.const 0
      b.writeByte(0x42); b.writeByte(0x00);
      return;
    }
    if (node.resolvedIdx == -71) {
      // rdmsr(msr) -> drop arg0, push i64.const 0
      let fc = node.firstChild;
      if (fc != null) {
        this.emitExpr(fc);
        if (fc.resolvedType != TY_VOID) b.writeByte(0x1a);
      }
      b.writeByte(0x42); b.writeByte(0x00);
      return;
    }
    if (node.resolvedIdx == -85) {
      // syscall(nr, ...) -> drop args, push i64.const -1
      let a = node.firstChild;
      while (a != null) {
        this.emitExpr(a);
        if (a.resolvedType != TY_VOID) b.writeByte(0x1a);
        a = a.next;
      }
      b.writeByte(0x42); b.writeByte(0x7f);
      return;
    }
    if (node.resolvedIdx == -86) {
      // targetMode() -> i32.const 0 (WASM)
      b.writeByte(0x41); b.writeByte(0x00);
      return;
    }
    if (node.resolvedIdx == -87) {
      // callPtr(fnPtr, ...) -> drop args, push i64.const 0
      let a = node.firstChild;
      while (a != null) {
        this.emitExpr(a);
        if (a.resolvedType != TY_VOID) b.writeByte(0x1a);
        a = a.next;
      }
      b.writeByte(0x42); b.writeByte(0x00);
      return;
    }
    if (node.resolvedIdx == -88) {
      // embedBytes("path") -> i32.const 0 fallback
      b.writeByte(0x41); b.writeByte(0x00);
      return;
    }
    if (node.resolvedIdx == BUILTIN_STATIC_ASSERT) {
      return;
    }
    if (node.resolvedIdx == BUILTIN_TRAP) {
      b.writeByte(0x00); // unreachable
      return;
    }
    if (node.resolvedIdx <= BUILTIN_F64_SQRT && node.resolvedIdx >= BUILTIN_F32_COPYSIGN) {
      let a0 = node.firstChild;
      let a1 = a0?.next;
      if (a0 != null) this.emitExpr(a0);
      if (a1 != null) this.emitExpr(a1);
      let mathOp = 0;
      switch (node.resolvedIdx) {
        case BUILTIN_F64_SQRT: { mathOp = 0x9f; break; }
        case BUILTIN_F64_FLOOR: { mathOp = 0x9c; break; }
        case BUILTIN_F64_CEIL: { mathOp = 0x9b; break; }
        case BUILTIN_F64_NEAREST: { mathOp = 0x9e; break; }
        case BUILTIN_F64_TRUNC: { mathOp = 0x9d; break; }
        case BUILTIN_F64_ABS: { mathOp = 0x99; break; }
        case BUILTIN_F64_MIN: { mathOp = 0xa4; break; }
        case BUILTIN_F64_MAX: { mathOp = 0xa5; break; }
        case BUILTIN_F64_COPYSIGN: { mathOp = 0xa6; break; }
        case BUILTIN_F32_SQRT: { mathOp = 0x91; break; }
        case BUILTIN_F32_FLOOR: { mathOp = 0x8e; break; }
        case BUILTIN_F32_CEIL: { mathOp = 0x8d; break; }
        case BUILTIN_F32_NEAREST: { mathOp = 0x90; break; }
        case BUILTIN_F32_TRUNC: { mathOp = 0x8f; break; }
        case BUILTIN_F32_ABS: { mathOp = 0x8b; break; }
        case BUILTIN_F32_MIN: { mathOp = 0x96; break; }
        case BUILTIN_F32_MAX: { mathOp = 0x97; break; }
        case BUILTIN_F32_COPYSIGN: { mathOp = 0x98; break; }
        default: { break; }
      }
      b.writeByte(mathOp);
      return;
    }
    if (
      (node.resolvedIdx <= BUILTIN_SIMD_LOAD128 && node.resolvedIdx >= BUILTIN_V128_NOT) ||
      (node.resolvedIdx <= BUILTIN_F32X4_SQRT && node.resolvedIdx >= BUILTIN_I32X4_NEG)
    ) {
      let a0 = node.firstChild;
      let a1 = a0?.next;
      if (node.resolvedIdx == BUILTIN_SIMD_LOAD128) {
        this.emitExpr(a0);
        b.writeByte(0xfd); emitU32(b, 0x00); emitU32(b, 0); emitU32(b, 0);
        return;
      }
      if (node.resolvedIdx == BUILTIN_SIMD_STORE128) {
        this.emitExpr(a0);
        this.emitExpr(a1);
        b.writeByte(0xfd); emitU32(b, 0x0b); emitU32(b, 0); emitU32(b, 0);
        return;
      }
      if (
        node.resolvedIdx == BUILTIN_F32X4_EXTRACT ||
        node.resolvedIdx == BUILTIN_F64X2_EXTRACT ||
        node.resolvedIdx == BUILTIN_I32X4_EXTRACT
      ) {
        this.emitExpr(a0);
        let lane = a1.intVal if a1 != null else 0;
        let exOp = 0x1b;
        if (node.resolvedIdx == BUILTIN_F32X4_EXTRACT) exOp = 0x1f;
        else if (node.resolvedIdx == BUILTIN_F64X2_EXTRACT) exOp = 0x21;
        b.writeByte(0xfd); emitU32(b, exOp); b.writeByte(lane & 0x0f);
        return;
      }
      if (a0 != null) this.emitExpr(a0);
      if (a1 != null) this.emitExpr(a1);
      let simdOp = 0;
      switch (node.resolvedIdx) {
        case BUILTIN_F32X4_SPLAT: { simdOp = 0x13; break; }
        case BUILTIN_F32X4_ADD: { simdOp = 0xe4; break; }
        case BUILTIN_F32X4_SUB: { simdOp = 0xe5; break; }
        case BUILTIN_F32X4_MUL: { simdOp = 0xe6; break; }
        case BUILTIN_F32X4_DIV: { simdOp = 0xe7; break; }
        case BUILTIN_F32X4_MIN: { simdOp = 0xe8; break; }
        case BUILTIN_F32X4_MAX: { simdOp = 0xe9; break; }
        case BUILTIN_F32X4_ABS: { simdOp = 0xe0; break; }
        case BUILTIN_F32X4_NEG: { simdOp = 0xe1; break; }
        case BUILTIN_F32X4_SQRT: { simdOp = 0xe3; break; }
        case BUILTIN_F32X4_CEIL: { simdOp = 0x67; break; }
        case BUILTIN_F32X4_FLOOR: { simdOp = 0x68; break; }
        case BUILTIN_F32X4_TRUNC: { simdOp = 0x69; break; }
        case BUILTIN_F32X4_NEAREST: { simdOp = 0x6a; break; }
        case BUILTIN_F64X2_SPLAT: { simdOp = 0x14; break; }
        case BUILTIN_F64X2_ADD: { simdOp = 0xf0; break; }
        case BUILTIN_F64X2_SUB: { simdOp = 0xf1; break; }
        case BUILTIN_F64X2_MUL: { simdOp = 0xf2; break; }
        case BUILTIN_F64X2_DIV: { simdOp = 0xf3; break; }
        case BUILTIN_F64X2_MIN: { simdOp = 0xf4; break; }
        case BUILTIN_F64X2_MAX: { simdOp = 0xf5; break; }
        case BUILTIN_F64X2_ABS: { simdOp = 0xec; break; }
        case BUILTIN_F64X2_NEG: { simdOp = 0xed; break; }
        case BUILTIN_F64X2_SQRT: { simdOp = 0xef; break; }
        case BUILTIN_F64X2_CEIL: { simdOp = 0x74; break; }
        case BUILTIN_F64X2_FLOOR: { simdOp = 0x75; break; }
        case BUILTIN_F64X2_TRUNC: { simdOp = 0x7a; break; }
        case BUILTIN_F64X2_NEAREST: { simdOp = 0x94; break; }
        case BUILTIN_I32X4_SPLAT: { simdOp = 0x11; break; }
        case BUILTIN_I32X4_ABS: { simdOp = 0xa0; break; }
        case BUILTIN_I32X4_NEG: { simdOp = 0xa1; break; }
        case BUILTIN_I32X4_MIN_S: { simdOp = 0xb6; break; }
        case BUILTIN_I32X4_MAX_S: { simdOp = 0xb8; break; }
        case BUILTIN_I32X4_ADD: { simdOp = 0xae; break; }
        case BUILTIN_I32X4_SUB: { simdOp = 0xb1; break; }
        case BUILTIN_I32X4_MUL: { simdOp = 0xb5; break; }
        case BUILTIN_I32X4_AND:
        case BUILTIN_V128_AND: { simdOp = 0x4e; break; }
        case BUILTIN_I32X4_OR:
        case BUILTIN_V128_OR: { simdOp = 0x50; break; }
        case BUILTIN_I32X4_XOR:
        case BUILTIN_V128_XOR: { simdOp = 0x51; break; }
        case BUILTIN_V128_NOT: { simdOp = 0x4d; break; }
        default: { break; }
      }
      b.writeByte(0xfd);
      emitU32(b, simdOp);
      return;
    }
    if (node.resolvedIdx == BUILTIN_STACK_ALLOC) {
      // Multi-architecture `BUILTIN_STACK_ALLOC` (`__stackAlloc(size)`) contract:
      // 1. Round `size` up to `stackAlign` (`getStackAlignment()`: 8 B on WASM/Thumb, 16 B on x86_64/ARM64/POSIX/kernel).
      // 2. If `aligned <= stackAllocLimit` (`getStackAllocLimit()`: 256 B embedded, 512 B baremetal/kernel, 4096 B WASM/POSIX,
      //    0 = ISR-safe stack bypass) AND stack headroom fits:
      //    - WASM backend: bump shadow stack global `__sp` (reclaimed on function return & every loop iteration) and zero via `memory.fill`.
      //    - Future x86_64 backend: `sub rsp, aligned` (+ stack probe if > 4 KiB) with 16-byte ABI alignment and zeroing.
      //    - Future ARM64 backend: `sub sp, sp, aligned` with 16-byte ABI alignment and zeroing.
      //    - Future bare-metal / ARM Thumb backend: 8-byte aligned `sub sp, aligned` bounded by 256 B/512 B or bypassed at 0.
      // 3. Otherwise spill seamlessly to `scratchAlloc` (or `alloc` / bump fallback).
      let align = this.stackAlign if this.stackAlign > 0 else 8;
      let szArg = node.firstChild;
      if (szArg != null) {
        this.emitExpr(szArg);
      } else {
        b.writeByte(0x41); emitI32(b, align);
      }
      if (this.stackAllocHelperIdx >= 0) {
        b.writeByte(0x10);
        emitU32(b, this.stackAllocHelperIdx);
        return;
      }
      let spillFn = this.scratchAllocFnIdx if this.scratchAllocFnIdx >= 0 else this.allocFnIdx;
      emitStackAllocBody(
        b,
        this.stackSzLocal,
        this.scratchLocal,
        this.spGlobalIdx,
        this.spLimitGlobalIdx,
        this.bumpGlobalIdx,
        this.stackLimit,
        this.stackAllocLimit,
        this.stackAlign,
        spillFn,
        false
      );
      return;
    }

    // Note: `@inline` expansion belongs in an AST pass under `passes/` (before `checkProgram` and `DcePass`),
    // not here in `emitExprCall`: `EmitState` does not hold `progPtr` or callee ASTs, and `emitWasmModule` fixes
    // the WASM local header (`extraLocals + 10`) before body emission so parameter temps cannot be allocated here.
    let callIdx = node.resolvedIdx;
    if (this.threadShift > 0 && callIdx >= this.impCount) callIdx += this.threadShift;
    if (this.vtabDataAddrs != 0 && callIdx >= 0 && callIdx < this.totalFns) {
      let vtAddr = (this.vtabDataAddrs as i32*)[callIdx];
      if (vtAddr > 0) {
        b.writeByte(0x41); emitI32(b, vtAddr);
        return;
      }
    }
    let arg = node.firstChild;
    while (arg != null) {
      this.emitExpr(arg);
      arg = arg.next;
    }
    b.writeByte(0x10); // call
    emitU32(b, callIdx);
    if (this.multiValFlags != 0 && callIdx >= 0 && callIdx < this.totalFns && ((this.multiValFlags as u8*)[callIdx] as i32) != 0) {
      // Materialize `(i32, i32)` multi-value return into an 8-byte stack slot (no zero-fill needed).
      this.localSet(this.mvTmp1);
      this.localSet(this.mvTmp0);
      this.emitStackOrSpillAlloc(8, this.scratchLocal, false);
      this.localGet(this.scratchLocal);
      this.localGet(this.mvTmp0);
      b.writeByte(0x36); emitU32(b, 2); emitU32(b, 0); // i32.store align=2 offset=0
      this.localGet(this.scratchLocal);
      this.localGet(this.mvTmp1);
      b.writeByte(0x36); emitU32(b, 2); emitU32(b, 4); // i32.store align=2 offset=4
      this.localGet(this.scratchLocal);
    }
    if (node.resolvedType == TY_NEVER) {
      b.writeByte(0x00); // unreachable
    }
  }

  lookupGcStructInfo(ty: i32): usize {
    if (this.gcNative == 0 || this.firstStruct == 0) return 0;
    let u = unwrapNullable(ty);
    if (!isStructId(u)) return 0;
    let targetId = u - TY_STRUCT_BASE;
    let sc = this.firstStruct;
    while (sc != 0) {
      let si = sc as StructInfo;
      if (si.id == targetId && si.isManaged != 0 && si.gcTypeIdx >= 0) return sc;
      sc = si.next;
    }
    return 0;
  }

  lookupGcFieldIdx(stPtr: usize, byteOff: i32): i32 {
    if (stPtr == 0) return -1;
    let idx = 0;
    let fp = (stPtr as StructInfo).firstField;
    while (fp != 0) {
      let fi = fp as FieldInfo;
      if (fi.offset == byteOff) return idx;
      idx += 1;
      fp = fi.next;
    }
    return -1;
  }

  emitExprRecordLit(node: AstNode): void {
    let b = this.out;
    let k = node.kind;
    // Native WasmGC `0xfb 0x00` (`struct.new $t`) lowering for `@managed` classes under `--wasm-gc`.
    if (k == NodeKind.RecordLit && this.gcNative != 0) {
      let stPtr = this.lookupGcStructInfo(node.resolvedType);
      if (stPtr != 0) {
        let si = stPtr as StructInfo;
        let fp = si.firstField;
        while (fp != 0) {
          let fi = fp as FieldInfo;
          let matched: AstNode? = null;
          let prop = node.firstChild;
          while (prop != null) {
            if (prop.kind == NodeKind.Prop && prop.resolvedIdx == fi.offset) {
              matched = prop.right;
              break;
            }
            prop = prop.next;
          }
          if (matched != null) {
            let mGcSt = this.lookupGcStructInfo(fi.typeId);
            if (matched.kind == NodeKind.Null && mGcSt != 0) {
              b.writeByte(0xd0); // ref.null $t
              emitI32(b, (mGcSt as StructInfo).gcTypeIdx);
            } else {
              this.emitExpr(matched);
              emitNumericCoercion(b, matched.resolvedType, fi.typeId);
            }
          } else {
            let fGcSt = this.lookupGcStructInfo(fi.typeId);
            if (fGcSt != 0) {
              b.writeByte(0xd0); // ref.null $t
              emitI32(b, (fGcSt as StructInfo).gcTypeIdx);
            } else {
              emitTypedZero(b, fi.typeId);
            }
          }
          fp = fi.next;
        }
        b.writeByte(0xfb);
        emitU32(b, 0); // struct.new
        emitU32(b, si.gcTypeIdx);
        return;
      }
    }
    let size = node.resolvedIdx if node.resolvedIdx > 0 else ( 8 if k == NodeKind.RecordLit else 4);
    let valStructStride = 0;
    let targetElemTy = 0;
    if (k == NodeKind.ArrayLit) {
      if (isArrayType(node.resolvedType)) {
        targetElemTy = arrayElemType(node.resolvedType);
      }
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
        let firstE = node.firstChild;
        if (firstE != null) {
          valStructStride = findValueStructSize(this.firstStruct, firstE.resolvedType);
        }
      }
      if (valStructStride == 0 && node.intVal > 0 && node.resolvedIdx > node.intVal * 4) {
        let firstE = node.firstChild;
        if (firstE != null && isStructId(firstE.resolvedType)) {
          valStructStride = node.resolvedIdx / node.intVal;
        }
      }
      eScan = node.firstChild;
      while (eScan != null) {
        let eTy = eScan.resolvedType;
        if (valStructStride > 0 && isStructId(eTy)) arrSize += valStructStride;
        else {
          let sTy = targetElemTy if (targetElemTy != 0 && !isArrayType(targetElemTy) && !isStructId(targetElemTy)) else eTy;
          if (sTy == TY_F64 || sTy == TY_I64 || sTy == TY_U64) arrSize += 8;
          else if (sTy == TY_I8 || sTy == TY_U8) arrSize += 1;
          else if (sTy == TY_I16 || sTy == TY_U16) arrSize += 2;
          else arrSize += 4;
        }
        eScan = eScan.next;
      }
      if (arrSize > 0) size = arrSize;
    }
    let alignedSize = (size + 7) & ~7;
    let b2 = this.out;
    if (k == NodeKind.RecordLit && node.op == 1) {
      // Stack-allocate value struct from `__sp` (respecting `stackAllocLimit` and `stackLimit`; spill if over).
      this.emitStackOrSpillAllocZero(alignedSize, this.scratchLocal);
    } else if (this.allocFnIdx >= 0) {
      b2.writeByte(0x41); emitI32(b2, size);
      b2.writeByte(0x10); emitU32(b2, this.allocFnIdx);
      b2.writeByte(0x22); emitU32(b2, this.scratchLocal);
      b2.writeByte(0x41); emitI32(b2, 0);
      b2.writeByte(0x41); emitI32(b2, size);
      b2.writeByte(0xfc); emitU32(b2, 11); b2.writeByte(0x00); // memory.fill
    } else {
      let growPages = (alignedSize + 65535) >> 16;
      if (growPages < 16) growPages = 16;
      b2.writeByte(0x23); emitU32(b2, this.bumpGlobalIdx);
      b2.writeByte(0x41); emitI32(b2, alignedSize);
      b2.writeByte(0x6a);
      b2.writeByte(0x3f); b2.writeByte(0x00);
      b2.writeByte(0x41); emitI32(b2, 16);
      b2.writeByte(0x74);
      b2.writeByte(0x4b);
      b2.writeByte(0x04); b2.writeByte(0x40);
      b2.writeByte(0x41); emitI32(b2, growPages);
      b2.writeByte(0x40); b2.writeByte(0x00);
      b2.writeByte(0x1a);
      b2.writeByte(0x0b);
      b2.writeByte(0x23); emitU32(b2, this.bumpGlobalIdx);
      b2.writeByte(0x22); emitU32(b2, this.scratchLocal);
      b2.writeByte(0x41); emitI32(b2, alignedSize);
      b2.writeByte(0x6a);
      b2.writeByte(0x24); emitU32(b2, this.bumpGlobalIdx);
    }

    if (k == NodeKind.RecordLit) {
      let prop = node.firstChild;
      while (prop != null) {
        let pr = prop.right;
        if (prop.kind == NodeKind.Prop && pr != null) {
          // Push the object pointer twice: the value may itself be a record literal that reuses
          // `scratchLocal`, so one copy is kept on the stack and written back after the store.
          b2.writeByte(0x20); emitU32(b2, this.scratchLocal);
          b2.writeByte(0x20); emitU32(b2, this.scratchLocal);
          if (prop.intVal > 0) {
            if (prop.resolvedIdx > 0) {
              b2.writeByte(0x41); emitI32(b2, prop.resolvedIdx);
              b2.writeByte(0x6a);
            }
            this.emitExpr(pr);
            b2.writeByte(0x41); emitI32(b2, prop.intVal);
            b2.writeByte(0xfc); emitU32(b2, 10); b2.writeByte(0x00); b2.writeByte(0x00); // memory.copy
            b2.writeByte(0x21); emitU32(b2, this.scratchLocal);
            prop = prop.next;
            continue;
          }
          this.emitExpr(pr);
          emitNumericCoercion(b2, pr.resolvedType, prop.resolvedType);
          let propAlign = 0 if (prop.op & 4) != 0 else -1;
          this.emitStore(prop.resolvedType, propAlign, prop.resolvedIdx);
          b2.writeByte(0x21); emitU32(b2, this.scratchLocal);
        }
        prop = prop.next;
      }
    } else {
      let elem = node.firstChild;
      let off = 0;
      while (elem != null) {
        let eTy = elem.resolvedType;
        let elemStride = valStructStride if (valStructStride > 0 && isStructId(eTy)) else 0;
        if (elemStride == 0 && elem.kind == NodeKind.RecordLit && elem.op == 1 && elem.resolvedIdx > 0) {
          elemStride = elem.resolvedIdx;
        }
        b2.writeByte(0x20); emitU32(b2, this.scratchLocal);
        b2.writeByte(0x20); emitU32(b2, this.scratchLocal);
        if (elemStride > 0) {
          if (off > 0) {
            b2.writeByte(0x41); emitI32(b2, off);
            b2.writeByte(0x6a); // i32.add
          }
          this.emitExpr(elem);
          b2.writeByte(0x41); emitI32(b2, elemStride);
          this.memCopy();
          off += elemStride;
        } else {
          let sTy = targetElemTy if (targetElemTy != 0 && !isArrayType(targetElemTy) && !isStructId(targetElemTy)) else eTy;
          this.emitExpr(elem);
          if (sTy != eTy) emitNumericCoercion(b2, eTy, sTy);
          this.emitStore(sTy, -1, off);
          if (sTy == TY_F64 || sTy == TY_I64 || sTy == TY_U64) off += 8;
          else if (sTy == TY_I8 || sTy == TY_U8) off += 1;
          else if (sTy == TY_I16 || sTy == TY_U16) off += 2;
          else off += 4;
        }
        b2.writeByte(0x21); emitU32(b2, this.scratchLocal);
        elem = elem.next;
      }
    }
    b2.writeByte(0x20); emitU32(b2, this.scratchLocal);
  }

  emitIndexAddr(idxNode: AstNode): void {
    let b = this.out;
    let elemSize = idxNode.resolvedIdx if idxNode.resolvedIdx > 0 else 4;
    let base = idxNode.left;
    if (gEmitBoundsCheck != 0 && idxNode.op == 1 && base != null) {
      let ptrLoc = this.rmwPtrLocal if this.hasExplicitRmwLocals != 0 else (this.scratchLocal + 2);
      let idxLoc = this.rmw32BaseLocal if this.hasExplicitRmwLocals != 0 else (this.scratchLocal + 3);
      if (idxNode.extLen > 0) {
        // Fixed-size array T[N]: unsigned compare catches both idx < 0 and idx >= N.
        this.emitExpr(base);
        this.emitExpr(idxNode.right);
        b.writeByte(0x21); emitU32(b, idxLoc);
        b.writeByte(0x21); emitU32(b, ptrLoc);
        b.writeByte(0x20); emitU32(b, idxLoc);
        b.writeByte(0x41); emitI32(b, idxNode.extLen);
        b.writeByte(0x4f); // i32.ge_u
        b.writeByte(0x04); b.writeByte(0x40); // if void
        b.writeByte(0x00); // unreachable
        b.writeByte(0x0b); // end
        b.writeByte(0x20); emitU32(b, ptrLoc);
        b.writeByte(0x20); emitU32(b, idxLoc);
        if (elemSize > 1) {
          b.writeByte(0x41); emitI32(b, elemSize);
          b.writeByte(0x6c); // i32.mul
        }
        b.writeByte(0x6a); // i32.add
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
        this.emitExpr(obj);
        this.emitExpr(idxNode.right);
        b.writeByte(0x21); emitU32(b, idxLoc);
        b.writeByte(0x21); emitU32(b, ptrLoc);
        b.writeByte(0x20); emitU32(b, idxLoc);
        b.writeByte(0x41); emitI32(b, 0);
        b.writeByte(0x48); // i32.lt_s
        b.writeByte(0x20); emitU32(b, idxLoc);
        b.writeByte(0x20); emitU32(b, ptrLoc);
        b.writeByte(0x28); emitU32(b, 2); emitU32(b, boundOff); // i32.load offset=4 (len) or 8 (cap)
        b.writeByte(0x4e); // i32.ge_s
        b.writeByte(0x72); // i32.or
        b.writeByte(0x04); b.writeByte(0x40); // if void
        b.writeByte(0x00); // unreachable
        b.writeByte(0x0b); // end
        b.writeByte(0x20); emitU32(b, ptrLoc);
        b.writeByte(0x28); emitU32(b, 2); emitU32(b, 0); // i32.load offset=0 (data)
        b.writeByte(0x20); emitU32(b, idxLoc);
        if (elemSize > 1) {
          b.writeByte(0x41); emitI32(b, elemSize);
          b.writeByte(0x6c); // i32.mul
        }
        b.writeByte(0x6a); // i32.add
        return;
      }
    }
    this.emitExpr(idxNode.left);
    this.emitExpr(idxNode.right);
    if (elemSize > 1) {
      b.writeByte(0x41); emitI32(b, elemSize);
      b.writeByte(0x6c); // i32.mul
    }
    b.writeByte(0x6a); // i32.add
  }

  emitExpr(expr: AstNode?): void {
    if (expr == null) return;
    let b = this.out;
    let node = expr;
    let k = node.kind;

    if (k == NodeKind.Int || k == NodeKind.Bool || k == NodeKind.Is || k == NodeKind.Null) {
      if (k == NodeKind.Null && this.gcNative != 0) {
        let nullGcSt = this.lookupGcStructInfo(node.resolvedType);
        if (nullGcSt != 0) {
          b.writeByte(0xd0); // ref.null $t
          emitI32(b, (nullGcSt as StructInfo).gcTypeIdx);
          return;
        }
      }
      if (k != NodeKind.Null && (node.resolvedType == TY_I64 || node.resolvedType == TY_U64)) {
        b.writeByte(0x42); // i64.const
        emitI64(b, nodeInt64Val(node) if k == NodeKind.Int else (node.intVal as i64));
      } else {
        b.writeByte(0x41); // i32.const
        emitI32(b, 0 if k == NodeKind.Null else node.intVal);
      }
      return;
    }

    if (k == NodeKind.Float) {
      if (node.resolvedType == TY_F32) {
        b.writeByte(0x43); // f32.const
        b.writeF32(node.floatVal);
      } else {
        b.writeByte(0x44); // f64.const
        b.writeF64(node.floatVal);
      }
      return;
    }

    if (k == NodeKind.Str) {
      b.writeByte(0x41); // i32.const <dataOffset>
      emitI32(b, node.resolvedIdx);
      return;
    }

    if (k == NodeKind.Ident) {
      if (node.resolvedType == TY_NEVER) {
        b.writeByte(0x00); // unreachable
        return;
      }
      if (node.resolvedIdx >= 0) {
        b.writeByte(0x20); // local.get
        emitU32(b, node.resolvedIdx);
      } else {
        b.writeByte(0x23); // global.get
        emitU32(b, -(node.resolvedIdx + 1));
      }
      return;
    }

    if (k == NodeKind.Cast) {
      this.emitExprCast(node);
      return;
    }

    if (k == NodeKind.Unary) {
      this.emitExprUnary(node);
      return;
    }

    if (k == NodeKind.Binary) {
      this.emitExprBinary(node);
      return;
    }

    if (k == NodeKind.Block) {
      let c = node.firstChild;
      while (c != null) {
        let nxt = c.next;
        if (nxt == null) this.emitExpr(c);
        else this.emitStmt(c);
        c = nxt;
      }
      return;
    }
    if (k == NodeKind.Ternary) {
      this.emitExpr(node.left);
      if (node.resolvedType == TY_NEVER) {
        b.writeByte(0x04); b.writeByte(0x40); // if (void)
        this.blockDepth += 1;
        this.emitExpr(node.right);
        b.writeByte(0x05);
        this.emitExpr(node.extra);
        b.writeByte(0x0b);
        this.blockDepth -= 1;
        b.writeByte(0x00); // unreachable
        return;
      }
      if (node.resolvedType == TY_VOID) {
        b.writeByte(0x04); b.writeByte(0x40); // if (void)
        this.blockDepth += 1;
        let rn = node.right;
        if (rn != null) {
          this.emitExpr(rn);
          if (rn.resolvedType != TY_VOID && rn.resolvedType != TY_NEVER) this.drop();
        }
        b.writeByte(0x05);
        let en = node.extra;
        if (en != null) {
          this.emitExpr(en);
          if (en.resolvedType != TY_VOID && en.resolvedType != TY_NEVER) this.drop();
        }
        b.writeByte(0x0b);
        this.blockDepth -= 1;
        return;
      }
      b.writeByte(0x04); b.writeByte(wasmValType(node.resolvedType));
      this.blockDepth += 1;
      let rn = node.right;
      this.emitExpr(rn);
      if (rn != null) emitNumericCoercion(b, rn.resolvedType, node.resolvedType);
      b.writeByte(0x05);
      let en = node.extra;
      this.emitExpr(en);
      if (en != null) emitNumericCoercion(b, en.resolvedType, node.resolvedType);
      b.writeByte(0x0b);
      this.blockDepth -= 1;
      return;
    }

    if (k == NodeKind.Member) {
      let baseNode = node.left;
      if (this.gcNative != 0 && baseNode != null && node.intVal == 0) {
        let gcStPtr = this.lookupGcStructInfo(baseNode.resolvedType);
        if (gcStPtr != 0) {
          let fIdx = this.lookupGcFieldIdx(gcStPtr, node.resolvedIdx);
          if (fIdx >= 0) {
            this.emitExpr(baseNode);
            b.writeByte(0xfb);
            emitU32(b, 2); // struct.get
            emitU32(b, (gcStPtr as StructInfo).gcTypeIdx);
            emitU32(b, fIdx);
            return;
          }
        }
      }
      if (this.sroaCount > 0 && baseNode != null && baseNode.kind == NodeKind.Ident && node.intVal == 0) {
        let sLoc = this.lookupSroaFieldLocal(baseNode.resolvedIdx, node.resolvedIdx);
        if (sLoc >= 0) {
          this.localGet(sLoc);
          return;
        }
      }
      if (
        baseNode != null &&
        baseNode.kind == NodeKind.Call &&
        node.intVal == 0 &&
        (node.resolvedIdx == 0 || node.resolvedIdx == 4) &&
        this.multiValFlags != 0
      ) {
        let mCallIdx = baseNode.resolvedIdx;
        if (mCallIdx >= 0) {
          if (this.threadShift > 0 && mCallIdx >= this.impCount) mCallIdx += this.threadShift;
          if (mCallIdx < this.totalFns && ((this.multiValFlags as u8*)[mCallIdx] as i32) != 0) {
            // Fast path: consume multi-value `(i32, i32)` directly from Wasm registers with zero stack allocation.
            let mArg = baseNode.firstChild;
            while (mArg != null) {
              this.emitExpr(mArg);
              mArg = mArg.next;
            }
            b.writeByte(0x10); emitU32(b, mCallIdx);
            if (node.resolvedIdx == 0) {
              this.drop();
            } else {
              this.localSet(this.mvTmp1);
              this.drop();
              this.localGet(this.mvTmp1);
            }
            return;
          }
        }
      }
      this.emitExpr(baseNode);
      if (node.intVal > 0) {
        if (node.resolvedIdx > 0) {
          b.writeByte(0x41); emitI32(b, node.resolvedIdx);
          b.writeByte(0x6a);
        }
        return;
      }
      let memAlign = 0 if (node.op & 4) != 0 else -1;
      this.emitLoad(node.resolvedType, memAlign, node.resolvedIdx);
      return;
    }

    if (k == NodeKind.Assign) {
      this.emitExprAssign(node);
      return;
    }

    if (k == NodeKind.Call) {
      this.emitExprCall(node);
      return;
    }

    if (k == NodeKind.Index) {
      this.emitIndexAddr(node);
      if (node.intVal > 0) {
        return;
      }
      this.emitLoad(node.resolvedType, -1, 0);
      return;
    }

    if (k == NodeKind.RecordLit || k == NodeKind.ArrayLit) {
      this.emitExprRecordLit(node);
      return;
    }
  }

}
