// SPDX-License-Identifier: AGPL-3.0-or-later
// WASM expression codegen.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { AstNode, NodeKind } from "../ir/ast";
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
  TY_NEVER,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_VOID,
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
  BUILTIN_THREAD_SPAWN,
  BUILTIN_THREAD_YIELD,
  BUILTIN_TRAP,
  BUILTIN_VOLATILE_LOAD,
  BUILTIN_VOLATILE_STORE,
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

import { atomicElemTypeS0, emitI32, emitI64, emitStackAllocBody, EmitState, emitU32, nodeInt64Val } from "./encode";

let gEmitBoundsCheck: i32 = 0;

export function setEmitBoundsCheck(enabled: i32): void {
  gEmitBoundsCheck = enabled;
}

export function getEmitBoundsCheck(): i32 {
  return gEmitBoundsCheck;
}

function tryEvalConstI32Depth(node: AstNode?, outVal: i32*, depth: i32): bool {
  if (node == null || depth > 128) return false;
  let k = node.kind;
  if (k == NodeKind.Int) {
    if (node.resolvedType != TY_I32) return false;
    outVal[0] = node.intVal;
    return true;
  }
  if (k == NodeKind.Bool) {
    if (node.resolvedType != TY_BOOL) return false;
    outVal[0] = 1 if node.intVal != 0 else 0;
    return true;
  }
  if (k == NodeKind.Null) return false;
  if (k == NodeKind.Unary) {
    let ln = node.left;
    if (ln == null) return false;
    let op = node.op;
    if (op == TK_MINUS || op == TK_TILDE) {
      if (node.resolvedType != TY_I32 || ln.resolvedType != TY_I32) return false;
      if (!tryEvalConstI32Depth(ln, outVal, depth + 1)) return false;
      if (op == TK_MINUS) outVal[0] = 0 - outVal[0];
      else outVal[0] = outVal[0] ^ (-1);
      return true;
    }
    if (op == TK_BANG) {
      if ((node.resolvedType != TY_BOOL && node.resolvedType != TY_I32) || (ln.resolvedType != TY_BOOL && ln.resolvedType != TY_I32)) {
        return false;
      }
      if (!tryEvalConstI32Depth(ln, outVal, depth + 1)) return false;
      outVal[0] = 1 if outVal[0] == 0 else 0;
      return true;
    }
    return false;
  }
  if (k == NodeKind.Binary) {
    let ln = node.left;
    let rn = node.right;
    if (ln == null || rn == null) return false;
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
    if (!isCmp && !isArithBit) return false;
    if (isArithBit) {
      if (
        node.resolvedType != TY_I32 ||
        node.intVal != TY_I32 ||
        ln.resolvedType != TY_I32 ||
        rn.resolvedType != TY_I32
      ) {
        return false;
      }
    } else {
      if (
        (node.resolvedType != TY_BOOL && node.resolvedType != TY_I32) ||
        (node.intVal != TY_I32 && node.intVal != TY_BOOL) ||
        (ln.resolvedType != TY_I32 && ln.resolvedType != TY_BOOL) ||
        (rn.resolvedType != TY_I32 && rn.resolvedType != TY_BOOL) ||
        ln.resolvedType != rn.resolvedType
      ) {
        return false;
      }
    }
    let mark = scratchMark();
    let vals = scratchAlloc(8) as i32*;
    let okL = tryEvalConstI32Depth(ln, vals, depth + 1);
    let rPtr = ((vals as usize) + 4) as i32*;
    let okR = okL && tryEvalConstI32Depth(rn, rPtr, depth + 1);
    let a = vals[0];
    let b = vals[1];
    scratchReset(mark);
    if (!okR) return false;
    if (op == TK_PLUS) { outVal[0] = a + b; return true; }
    if (op == TK_MINUS) { outVal[0] = a - b; return true; }
    if (op == TK_STAR) { outVal[0] = a * b; return true; }
    if (op == TK_SLASH) {
      if (b == 0 || (a == (-2147483647 - 1) && b == -1)) return false;
      outVal[0] = a / b;
      return true;
    }
    if (op == TK_PERCENT) {
      if (b == 0 || (a == (-2147483647 - 1) && b == -1)) return false;
      outVal[0] = a % b;
      return true;
    }
    if (op == TK_AMP) { outVal[0] = a & b; return true; }
    if (op == TK_PIPE) { outVal[0] = a | b; return true; }
    if (op == TK_CARET) { outVal[0] = a ^ b; return true; }
    if (op == TK_SHL) { outVal[0] = a << (b & 31); return true; }
    if (op == TK_SHR) { outVal[0] = a >> (b & 31); return true; }
    if (op == TK_EQEQ) { outVal[0] = 1 if a == b else 0; return true; }
    if (op == TK_NEQ) { outVal[0] = 1 if a != b else 0; return true; }
    if (op == TK_LT) { outVal[0] = 1 if a < b else 0; return true; }
    if (op == TK_LTE) { outVal[0] = 1 if a <= b else 0; return true; }
    if (op == TK_GT) { outVal[0] = 1 if a > b else 0; return true; }
    if (op == TK_GTE) { outVal[0] = 1 if a >= b else 0; return true; }
  }
  return false;
}

export function tryEvalConstI32(node: AstNode?, outVal: i32*): bool {
  return tryEvalConstI32Depth(node, outVal, 0);
}

function isUnsignedInt32(ty: i32): bool {
  return ty == TY_U32 || ty == TY_USIZE || ty == TY_U8 || ty == TY_U16;
}

export function scanWasmConcFlags(n: AstNode?, depth: i32): i32 {
  if (n == null || depth > 256) return 0;
  let fl = 0;
  if (n.kind == NodeKind.Call) {
    if (n.resolvedIdx == BUILTIN_CALL_INDIRECT1 || n.resolvedIdx == BUILTIN_CALL_INDIRECT_RANGE || n.resolvedIdx == BUILTIN_FN_ADDR) fl = fl | 1;
    else if (n.resolvedIdx == BUILTIN_THREAD_SPAWN || n.resolvedIdx == -54) fl = fl | 2;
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
      else if (src != TY_I64 && src != TY_U64) b.writeByte(0xad if (dst == TY_U64 || isUnsignedInt32(src)) else 0xac); // i64.extend_i32_{u,s}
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
    let mark = scratchMark();
    let box = scratchAlloc(4) as i32*;
    if (tryEvalConstI32(node, box)) {
      let val = box[0];
      scratchReset(mark);
      b.writeByte(0x41);
      emitI32(b, val);
      return;
    }
    scratchReset(mark);
    let k = node.kind;
    if (node.op == 999) {
      this.emitExpr(node.left);
      b.writeByte(0x22); emitU32(b, this.scratchLocal); // local.tee scratch
      b.writeByte(0x2d); b.writeByte(0x00); b.writeByte(0x00); // i32.load8_u offset=0 (ok/hasVal)
      b.writeByte(0x45); // i32.eqz
      b.writeByte(0x04); b.writeByte(0x40); // if void
      if (node.intVal == 1) {
        let rSize = ((node.intVal64 >> 32) & 65535) as i32;
        let srcErrOff = ((node.intVal64 >> 16) & 65535) as i32;
        let dstErrOff = (node.intVal64 & 65535) as i32;
        b.writeByte(0x23); emitU32(b, this.bumpGlobalIdx);
        b.writeByte(0x41); emitI32(b, 0);
        b.writeByte(0x3a); b.writeByte(0x00); b.writeByte(0x00); // i32.store8 offset=0 (ok=0)
        if (srcErrOff != 65535 && dstErrOff != 65535) {
          b.writeByte(0x23); emitU32(b, this.bumpGlobalIdx);
          b.writeByte(0x20); emitU32(b, this.scratchLocal);
          b.writeByte(0x28); b.writeByte(0x02); emitU32(b, srcErrOff);
          b.writeByte(0x36); b.writeByte(0x02); emitU32(b, dstErrOff);
        }
        b.writeByte(0x23); emitU32(b, this.bumpGlobalIdx); // retPtr
        b.writeByte(0x23); emitU32(b, this.bumpGlobalIdx);
        b.writeByte(0x41); emitI32(b, rSize);
        b.writeByte(0x6a);
        b.writeByte(0x24); emitU32(b, this.bumpGlobalIdx);
      } else {
        b.writeByte(0x20); emitU32(b, this.scratchLocal); // local.get scratch
      }
      b.writeByte(0x0f); // return
      b.writeByte(0x0b); // end
      b.writeByte(0x20); emitU32(b, this.scratchLocal); // local.get scratch
      let rty = node.resolvedType;
      let off = node.resolvedIdx;
      if (rty == TY_BOOL) { b.writeByte(0x2d); b.writeByte(0x00); emitU32(b, off); }
      else { this.emitLoad(rty, -1, off); }
      return;
    }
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
    let mark = scratchMark();
    let box = scratchAlloc(4) as i32*;
    if (tryEvalConstI32(node, box)) {
      let val = box[0];
      scratchReset(mark);
      b.writeByte(0x41);
      emitI32(b, val);
      return;
    }
    scratchReset(mark);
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
      b.writeByte(0xad if (node.intVal == TY_U64 || isUnsignedInt32(lt)) else 0xac); // i64.extend_i32_{u,s}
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
      b.writeByte(0xad if (node.intVal == TY_U64 || isUnsignedInt32(rt)) else 0xac); // i64.extend_i32_{u,s}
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
      if (lhs.intVal > 0 && lhs.resolvedIdx >= 0 && node.op == TK_EQ) {
        // In-place copy into existing value-struct local slot (when initialized) so loop `__sp` reclamation stays safe.
        this.emitExpr(node.right);
        this.localSet(this.scratchLocal);
        this.localGet(lhs.resolvedIdx);
        this.ifVoid();
        this.localGet(lhs.resolvedIdx);
        this.localGet(this.scratchLocal);
        this.i32Const(lhs.intVal);
        this.memCopy();
        this.elseOp();
        this.localGet(this.scratchLocal);
        this.localSet(lhs.resolvedIdx);
        this.endBlock();
        this.localGet(lhs.resolvedIdx);
        return;
      }
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        this.emitExpr(lhs);
        let rNode = node.right;
        this.emitExpr(rNode);
        let rTy = rNode.resolvedType if rNode != null else TY_I32;
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) {
          b.writeByte(0xad if (lhs.resolvedType == TY_U64 || isUnsignedInt32(rTy)) else 0xac);
        } else if (lhs.resolvedType == TY_F32 && rTy == TY_F64) {
          b.writeByte(0xb6);
        } else if (lhs.resolvedType == TY_F64 && rTy != TY_F64) {
          if (rTy == TY_F32) b.writeByte(0xbb);
          else if (rTy == TY_I64) b.writeByte(0xb9);
          else if (rTy == TY_U64) b.writeByte(0xba);
          else if (isUnsignedInt32(rTy)) b.writeByte(0xb8);
          else b.writeByte(0xb7);
        }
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
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) b.writeByte(0xad if (lhs.resolvedType == TY_U64 || isUnsignedInt32(rTy)) else 0xac);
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
      this.emitExpr(lhs.left);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        this.emitExpr(lhs);
        let rNode = node.right;
        this.emitExpr(rNode);
        let rTy = rNode.resolvedType if rNode != null else TY_I32;
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) {
          b.writeByte(0xad if (lhs.resolvedType == TY_U64 || isUnsignedInt32(rTy)) else 0xac);
        } else if (lhs.resolvedType == TY_F32 && rTy == TY_F64) {
          b.writeByte(0xb6);
        } else if (lhs.resolvedType == TY_F64 && rTy != TY_F64) {
          if (rTy == TY_F32) b.writeByte(0xbb);
          else if (rTy == TY_I64) b.writeByte(0xb9);
          else if (rTy == TY_U64) b.writeByte(0xba);
          else if (isUnsignedInt32(rTy)) b.writeByte(0xb8);
          else b.writeByte(0xb7);
        }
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
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) b.writeByte(0xad if (lhs.resolvedType == TY_U64 || isUnsignedInt32(rTy)) else 0xac);
      }
      this.emitStore(lhs.resolvedType, -1, lhs.resolvedIdx);
      // Dummy 0 on stack
      b.writeByte(0x41);
      emitI32(b, 0);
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
        this.emitExpr(lhs);
        let rNode = node.right;
        this.emitExpr(rNode);
        let rTy = rNode.resolvedType if rNode != null else TY_I32;
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) b.writeByte(0xad if (lhs.resolvedType == TY_U64 || isUnsignedInt32(rTy)) else 0xac);
        else if (lhs.resolvedType == TY_F32 && rTy == TY_F64) b.writeByte(0xb6);
        else if (lhs.resolvedType == TY_F64 && rTy != TY_F64) {
          if (rTy == TY_F32) b.writeByte(0xbb);
          else if (rTy == TY_I64) b.writeByte(0xb9);
          else if (rTy == TY_U64) b.writeByte(0xba);
          else if (isUnsignedInt32(rTy)) b.writeByte(0xb8);
          else b.writeByte(0xb7);
        }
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
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) b.writeByte(0xad if (lhs.resolvedType == TY_U64 || isUnsignedInt32(rTy)) else 0xac);
        else if (lhs.resolvedType == TY_F32 && rTy == TY_F64) b.writeByte(0xb6);
        else if (lhs.resolvedType == TY_F64 && rTy != TY_F64) {
          if (rTy == TY_F32) b.writeByte(0xbb);
          else if (rTy == TY_I64) b.writeByte(0xb9);
          else if (rTy == TY_U64) b.writeByte(0xba);
          else if (isUnsignedInt32(rTy)) b.writeByte(0xb8);
          else b.writeByte(0xb7);
        }
      }
      this.emitStore(lhs.resolvedType, -1, 0);
      b.writeByte(0x41);
      emitI32(b, 0);
    } else if (lhs.kind == NodeKind.Unary && lhs.op == TK_STAR) {
      this.emitExpr(lhs.left);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        this.emitExpr(lhs);
        let rNode = node.right;
        this.emitExpr(rNode);
        let rTy = rNode.resolvedType if rNode != null else TY_I32;
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) b.writeByte(0xad if (lhs.resolvedType == TY_U64 || isUnsignedInt32(rTy)) else 0xac);
        else if (lhs.resolvedType == TY_F32 && rTy == TY_F64) b.writeByte(0xb6);
        else if (lhs.resolvedType == TY_F64 && rTy != TY_F64) {
          if (rTy == TY_F32) b.writeByte(0xbb);
          else if (rTy == TY_I64) b.writeByte(0xb9);
          else if (rTy == TY_U64) b.writeByte(0xba);
          else if (isUnsignedInt32(rTy)) b.writeByte(0xb8);
          else b.writeByte(0xb7);
        }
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
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) b.writeByte(0xad if (lhs.resolvedType == TY_U64 || isUnsignedInt32(rTy)) else 0xac);
        else if (lhs.resolvedType == TY_F32 && rTy == TY_F64) b.writeByte(0xb6);
        else if (lhs.resolvedType == TY_F64 && rTy != TY_F64) {
          if (rTy == TY_F32) b.writeByte(0xbb);
          else if (rTy == TY_I64) b.writeByte(0xb9);
          else if (rTy == TY_U64) b.writeByte(0xba);
          else if (isUnsignedInt32(rTy)) b.writeByte(0xb8);
          else b.writeByte(0xb7);
        }
      }
      this.emitStore(lhs.resolvedType, -1, 0);
      b.writeByte(0x41);
      emitI32(b, 0);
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
      let ex = node.extra;
      let storeTy = ex.resolvedType if ex != null else 1;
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
      b.writeByte(0xfe);
      if (elemTy == TY_I64 || elemTy == TY_U64) {
        b.writeByte(0x11); emitU32(b, 3); emitU32(b, 0);
      } else {
        b.writeByte(0x10); emitU32(b, 2); emitU32(b, 0);
      }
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
      if (arg2 != null && arg2.kind != NodeKind.Int) {
        this.emitExpr(arg2);
        b.writeByte(0x1a); // drop
      }
      b.writeByte(0xfe);
      if (elemTy == TY_I64 || elemTy == TY_U64) {
        b.writeByte(0x18); emitU32(b, 3); emitU32(b, 0);
      } else {
        b.writeByte(0x17); emitU32(b, 2); emitU32(b, 0);
      }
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
      this.emitExpr(arg2);
      if (arg3 != null && arg3.kind != NodeKind.Int) {
        this.emitExpr(arg3);
        b.writeByte(0x1a); // drop
      }
      b.writeByte(0xfe);
      if (elemTy == TY_I64 || elemTy == TY_U64) {
        b.writeByte(0x49); emitU32(b, 3); emitU32(b, 0);
      } else {
        b.writeByte(0x48); emitU32(b, 2); emitU32(b, 0);
      }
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
      if (arg2 != null && arg2.kind != NodeKind.Int) {
        this.emitExpr(arg2);
        b.writeByte(0x1a); // drop
      }
      b.writeByte(0xfe);
      if (elemTy == TY_I64 || elemTy == TY_U64) {
        b.writeByte(0x1f); emitU32(b, 3); emitU32(b, 0);
      } else {
        b.writeByte(0x1e); emitU32(b, 2); emitU32(b, 0);
      }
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
      if (arg2 != null && arg2.kind != NodeKind.Int) {
        this.emitExpr(arg2);
        b.writeByte(0x1a); // drop
      }
      b.writeByte(0xfe);
      let is64 = elemTy == TY_I64 || elemTy == TY_U64;
      let op32 = 0x41;
      if (node.resolvedIdx == BUILTIN_ATOMIC_AND) op32 = 0x2c;
      else if (node.resolvedIdx == BUILTIN_ATOMIC_OR) op32 = 0x33;
      else if (node.resolvedIdx == BUILTIN_ATOMIC_XOR) op32 = 0x3a;
      else if (node.resolvedIdx == BUILTIN_ATOMIC_SUB) op32 = 0x25;
      if (is64) {
        b.writeByte(op32 + 1); emitU32(b, 3); emitU32(b, 0);
      } else {
        b.writeByte(op32); emitU32(b, 2); emitU32(b, 0);
      }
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
        let cmpOp = ( 0x4b if isMax else 0x49) if elemTy == TY_U32 else ( 0x4a if isMax else 0x48);
        b.writeByte(0x21); emitU32(b, val32Loc);
        b.writeByte(0x21); emitU32(b, ptrLoc);
        b.writeByte(0x20); emitU32(b, ptrLoc);
        b.writeByte(0xfe); b.writeByte(0x10); emitU32(b, 2); emitU32(b, 0); // i32.atomic.load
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
        b.writeByte(0xfe); b.writeByte(0x48); emitU32(b, 2); emitU32(b, 0); // i32.atomic.rmw.cmpxchg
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
    let arg = node.firstChild;
    while (arg != null) {
      this.emitExpr(arg);
      arg = arg.next;
    }
    let callIdx = node.resolvedIdx;
    if (this.threadShift > 0 && callIdx >= this.impCount) callIdx += this.threadShift;
    b.writeByte(0x10); // call
    emitU32(b, callIdx);
    if (node.resolvedType == TY_NEVER) {
      b.writeByte(0x00); // unreachable
    }
  }

  emitExprRecordLit(node: AstNode): void {
    let b = this.out;
    let k = node.kind;
    let size = node.resolvedIdx if node.resolvedIdx > 0 else ( 8 if k == NodeKind.RecordLit else 4);
    if (k == NodeKind.ArrayLit) {
      let arrSize = 0;
      let eScan = node.firstChild;
      while (eScan != null) {
        let eTy = eScan.resolvedType;
        if (eTy == TY_F64 || eTy == TY_I64 || eTy == TY_U64) arrSize += 8;
        else if (eTy == TY_I8 || eTy == TY_U8) arrSize += 1;
        else if (eTy == TY_I16 || eTy == TY_U16) arrSize += 2;
        else arrSize += 4;
        eScan = eScan.next;
      }
      if (arrSize > 0) size = arrSize;
    }
    let alignedSize = (size + 7) & ~7;
    let b2 = this.out;
    if (k == NodeKind.RecordLit && node.op == 1) {
      // Stack-allocate value struct from `__sp` (zero heap growth; reclaimed on function return).
      b2.writeByte(0x23); emitU32(b2, this.spGlobalIdx);
      b2.writeByte(0x41); emitI32(b2, alignedSize);
      b2.writeByte(0x6a);
      b2.writeByte(0x41); emitI32(b2, this.stackLimit);
      b2.writeByte(0x4d); // i32.le_u
      b2.writeByte(0x04); b2.writeByte(0x40);
      b2.writeByte(0x23); emitU32(b2, this.spGlobalIdx);
      b2.writeByte(0x22); emitU32(b2, this.scratchLocal);
      b2.writeByte(0x41); emitI32(b2, alignedSize);
      b2.writeByte(0x6a);
      b2.writeByte(0x24); emitU32(b2, this.spGlobalIdx);
      b2.writeByte(0x20); emitU32(b2, this.scratchLocal);
      b2.writeByte(0x41); emitI32(b2, 0);
      b2.writeByte(0x41); emitI32(b2, alignedSize);
      b2.writeByte(0xfc); emitU32(b2, 11); b2.writeByte(0x00); // memory.fill
      b2.writeByte(0x05);
      let spillFn = this.scratchAllocFnIdx if this.scratchAllocFnIdx >= 0 else this.allocFnIdx;
      if (spillFn >= 0) {
        b2.writeByte(0x41); emitI32(b2, alignedSize);
        b2.writeByte(0x10); emitU32(b2, spillFn);
        b2.writeByte(0x22); emitU32(b2, this.scratchLocal);
        b2.writeByte(0x41); emitI32(b2, 0);
        b2.writeByte(0x41); emitI32(b2, alignedSize);
        b2.writeByte(0xfc); emitU32(b2, 11); b2.writeByte(0x00); // memory.fill
      } else {
        b2.writeByte(0x23); emitU32(b2, this.bumpGlobalIdx);
        b2.writeByte(0x41); emitI32(b2, alignedSize);
        b2.writeByte(0x6a);
        b2.writeByte(0x3f); b2.writeByte(0x00);
        b2.writeByte(0x41); emitI32(b2, 16);
        b2.writeByte(0x74);
        b2.writeByte(0x4b);
        b2.writeByte(0x04); b2.writeByte(0x40);
        b2.writeByte(0x41); emitI32(b2, 16);
        b2.writeByte(0x40); b2.writeByte(0x00);
        b2.writeByte(0x1a);
        b2.writeByte(0x0b);
        b2.writeByte(0x23); emitU32(b2, this.bumpGlobalIdx);
        b2.writeByte(0x22); emitU32(b2, this.scratchLocal);
        b2.writeByte(0x41); emitI32(b2, alignedSize);
        b2.writeByte(0x6a);
        b2.writeByte(0x24); emitU32(b2, this.bumpGlobalIdx);
      }
      b2.writeByte(0x0b);
    } else if (this.allocFnIdx >= 0) {
      b2.writeByte(0x41); emitI32(b2, size);
      b2.writeByte(0x10); emitU32(b2, this.allocFnIdx);
      b2.writeByte(0x22); emitU32(b2, this.scratchLocal);
      b2.writeByte(0x41); emitI32(b2, 0);
      b2.writeByte(0x41); emitI32(b2, size);
      b2.writeByte(0xfc); emitU32(b2, 11); b2.writeByte(0x00); // memory.fill
    } else {
      b2.writeByte(0x23); emitU32(b2, this.bumpGlobalIdx);
      b2.writeByte(0x41); emitI32(b2, size);
      b2.writeByte(0x6a);
      b2.writeByte(0x3f); b2.writeByte(0x00);
      b2.writeByte(0x41); emitI32(b2, 16);
      b2.writeByte(0x74);
      b2.writeByte(0x4b);
      b2.writeByte(0x04); b2.writeByte(0x40);
      b2.writeByte(0x41); emitI32(b2, 16);
      b2.writeByte(0x40); b2.writeByte(0x00);
      b2.writeByte(0x1a);
      b2.writeByte(0x0b);
      b2.writeByte(0x23); emitU32(b2, this.bumpGlobalIdx);
      b2.writeByte(0x22); emitU32(b2, this.scratchLocal);
      b2.writeByte(0x41); emitI32(b2, size);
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
          let rTy = pr.resolvedType;
          if ((prop.resolvedType == TY_I64 || prop.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) {
            b2.writeByte(0xad if (prop.resolvedType == TY_U64 || isUnsignedInt32(rTy)) else 0xac);
          }
          this.emitStore(prop.resolvedType, -1, prop.resolvedIdx);
          b2.writeByte(0x21); emitU32(b2, this.scratchLocal);
        }
        prop = prop.next;
      }
    } else {
      let elem = node.firstChild;
      let off = 0;
      while (elem != null) {
        b2.writeByte(0x20); emitU32(b2, this.scratchLocal);
        b2.writeByte(0x20); emitU32(b2, this.scratchLocal);
        this.emitExpr(elem);
        let eTy = elem.resolvedType;
        this.emitStore(eTy, -1, off);
        if (eTy == TY_F64 || eTy == TY_I64 || eTy == TY_U64) off += 8;
        else if (eTy == TY_I8 || eTy == TY_U8) off += 1;
        else if (eTy == TY_I16 || eTy == TY_U16) off += 2;
        else off += 4;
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
      let obj = base.left;
      if (
        base.kind == NodeKind.Member &&
        base.resolvedIdx == 0 &&
        base.nameLen == 4 &&
        bytesSliceEqual(base.namePtr, 4, "data" as usize, 4) &&
        obj != null
      ) {
        let isThis = obj.kind == NodeKind.Ident && obj.nameLen == 4 && bytesSliceEqual(obj.namePtr, 4, "this" as usize, 4);
        if (!isThis) {
          let ptrLoc = this.rmwPtrLocal if this.hasExplicitRmwLocals != 0 else (this.scratchLocal + 2);
          let idxLoc = this.rmw32BaseLocal if this.hasExplicitRmwLocals != 0 else (this.scratchLocal + 3);
          this.emitExpr(obj);
          this.emitExpr(idxNode.right);
          b.writeByte(0x21); emitU32(b, idxLoc);
          b.writeByte(0x21); emitU32(b, ptrLoc);
          b.writeByte(0x20); emitU32(b, idxLoc);
          b.writeByte(0x41); emitI32(b, 0);
          b.writeByte(0x48); // i32.lt_s
          b.writeByte(0x20); emitU32(b, idxLoc);
          b.writeByte(0x20); emitU32(b, ptrLoc);
          b.writeByte(0x28); emitU32(b, 2); emitU32(b, 4); // i32.load offset=4 (len)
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
      b.writeByte(0x04); b.writeByte(wasmValType(node.resolvedType));
      this.blockDepth += 1;
      this.emitExpr(node.right);
      b.writeByte(0x05);
      this.emitExpr(node.extra);
      b.writeByte(0x0b);
      this.blockDepth -= 1;
      return;
    }

    if (k == NodeKind.Member) {
      this.emitExpr(node.left);
      if (node.intVal > 0) {
        if (node.resolvedIdx > 0) {
          b.writeByte(0x41); emitI32(b, node.resolvedIdx);
          b.writeByte(0x6a);
        }
        return;
      }
      this.emitLoad(node.resolvedType, -1, node.resolvedIdx);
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
