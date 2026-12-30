// SPDX-License-Identifier: AGPL-3.0-or-later
import { s0Alloc, sliceEq } from "./arena";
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
import { CheckContext, isPtrType, ptrElemType, StrEntry, TY_BOOL, TY_F32, TY_F64, TY_I16, TY_I32, TY_I64, TY_I8, TY_U16, TY_U32, TY_U64, TY_U8, TY_USIZE, TY_VOID } from "./checker";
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
} from "./lexer";

@reference
struct WasmExpSeen {
  namePtr: usize;
  nameLen: i32;
  next: usize;
}

function wasmExpHash(p: usize, len: i32): i32 {
  let h: u32 = 2166136261 as u32;
  let i = 0;
  while (i < len) {
    h = (h ^ (load<u8>(p + (i as usize)) as u32)) * (16777619 as u32);
    i += 1;
  }
  return (h & (255 as u32)) as i32;
}

function wasmExpHasOrAdd(buckets: usize, p: usize, len: i32): bool {
  let bIdx = wasmExpHash(p, len);
  let slot = buckets + ((bIdx * 8) as usize);
  let cur = load<usize>(slot);
  while (cur != 0) {
    let e = changetype<WasmExpSeen>(cur);
    if (sliceEq(e.namePtr, e.nameLen, p, len)) return true;
    cur = e.next;
  }
  let np = s0Alloc(sizeof(WasmExpSeen));
  let ne = changetype<WasmExpSeen>(np);
  ne.namePtr = p;
  ne.nameLen = len;
  ne.next = load<usize>(slot);
  store<usize>(slot, np);
  return false;
}

@reference
export struct ByteBuf {
  data: usize;
  len: i32;
  cap: i32;
}

@reference
export struct EmitState {
  out: usize;
  blockDepth: i32;
  loopContinueDepth: i32;
  loopBreakDepth: i32;
  scratchLocal: i32;
  bumpGlobalIdx: i32;
  allocFnIdx: i32;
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
  casPtrLocal: i32;
  casOldLocal: i32;
  casDesLocal: i32;
}

export function newBuf(cap: i32): usize {
  let bPtr = s0Alloc(sizeof(ByteBuf));
  let b = changetype<ByteBuf>(bPtr);
  b.data = s0Alloc(cap);
  b.len = 0;
  b.cap = cap;
  return bPtr;
}

function ensureCap(bPtr: usize, extra: i32): void {
  let b = changetype<ByteBuf>(bPtr);
  if (b.len + extra <= b.cap) return;
  let newCap = b.cap * 2;
  while (newCap < b.len + extra) newCap = newCap * 2;
  let newData = s0Alloc(newCap);
  let i = 0;
  while (i < b.len) {
    store<u8>(newData + (i as usize), load<u8>(b.data + (i as usize)));
    i += 1;
  }
  b.data = newData;
  b.cap = newCap;
}

export function emitByte(bPtr: usize, val: i32): void {
  ensureCap(bPtr, 1);
  let b = changetype<ByteBuf>(bPtr);
  store<u8>(b.data + (b.len as usize), val as u8);
  b.len += 1;
}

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

export function emitF32(bPtr: usize, val: f64): void {
  let scratch = s0Alloc(4);
  store<f32>(scratch, val as f32);
  let i = 0;
  while (i < 4) {
    emitByte(bPtr, load<u8>(scratch + (i as usize)) as i32);
    i += 1;
  }
}

export function emitF64(bPtr: usize, val: f64): void {
  let scratch = s0Alloc(8);
  store<f64>(scratch, val);
  let i = 0;
  while (i < 8) {
    emitByte(bPtr, load<u8>(scratch + (i as usize)) as i32);
    i += 1;
  }
}

function scanFnScratchFlags(nodePtr: usize, depth: i32): i32 {
  if (nodePtr == 0 || depth > 512) return 0;
  let n = changetype<AstNode>(nodePtr);
  let fl: i32 = 0;
  let k: i32 = n.kind;
  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT || (k == NK_UNARY && n.op == 999)) {
    fl = fl | 1;
  }
  if (k == NK_CALL && (n.resolvedIdx == -22 || n.resolvedIdx == -23 || n.resolvedIdx == -45 || n.resolvedIdx == -47 || n.resolvedIdx == -49)) {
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

function emitTernaryCoerce(b: usize, src: i32, dst: i32, dstVt: i32): void {
  if (wasmValType(src) == dstVt) return;
  if (dstVt == 0x7e) {
    if (src == TY_F64) emitByte(b, (0xb1 if dst == TY_U64 else 0xb0));
    else if (src == TY_F32) emitByte(b, (0xaf if dst == TY_U64 else 0xae));
    else emitByte(b, (0xad if (dst == TY_U64 || src == TY_U32) else 0xac));
  } else if (dstVt == 0x7c) {
    if (src == TY_F32) emitByte(b, 0xbb);
    else if (src == TY_I64) emitByte(b, 0xb9);
    else if (src == TY_U64) emitByte(b, 0xba);
    else emitByte(b, 0xb7);
  } else if (dstVt == 0x7d) {
    if (src == TY_F64) emitByte(b, 0xb6);
    else if (src == TY_I64) emitByte(b, 0xb4);
    else if (src == TY_U64) emitByte(b, 0xb5);
    else emitByte(b, 0xb2);
  } else {
    if (src == TY_F64) emitByte(b, 0xaa);
    else if (src == TY_F32) emitByte(b, 0xa8);
    else if (src == TY_I64 || src == TY_U64) emitByte(b, 0xa7);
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
      emitI64(b, (nodeInt64Val(node) if k == NK_INT else (node.intVal as i64)));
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
      if (src == TY_F64) emitByte(b, (0xb1 if dst == TY_U64 else 0xb0)); // i64.trunc_f64_{u,s}
      else if (src == TY_F32) emitByte(b, (0xaf if dst == TY_U64 else 0xae)); // i64.trunc_f32_{u,s}
      else if (src != TY_I64 && src != TY_U64) emitByte(b, (0xad if (dst == TY_U64 || src == TY_U32) else 0xac)); // i64.extend_i32_{u,s}
    } else {
      if (src == TY_F64) emitByte(b, 0xaa); // i32.trunc_f64_s
      else if (src == TY_F32) emitByte(b, 0xa8); // i32.trunc_f32_s
      else if (src == TY_I64 || src == TY_U64) emitByte(b, 0xa7); // i32.wrap_i64
      if (dst == TY_U8) {
        emitByte(b, 0x41); emitI32(b, 255); emitByte(b, 0x71); // & 0xff
      } else if (dst == TY_U16) {
        emitByte(b, 0x41); emitI32(b, 65535); emitByte(b, 0x71); // & 0xffff
      } else if (dst == TY_I8) {
        emitByte(b, 0x41); emitI32(b, 24); emitByte(b, 0x74);
        emitByte(b, 0x41); emitI32(b, 24); emitByte(b, 0x75);
      } else if (dst == TY_I16) {
        emitByte(b, 0x41); emitI32(b, 16); emitByte(b, 0x74);
        emitByte(b, 0x41); emitI32(b, 16); emitByte(b, 0x75);
      }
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
      else if (rty == TY_U8 || rty == TY_BOOL) { emitByte(b, 0x2d); emitByte(b, 0x00); emitU32(b, off); }
      else if (rty == TY_I8) { emitByte(b, 0x2c); emitByte(b, 0x00); emitU32(b, off); }
      else if (rty == TY_U16) { emitByte(b, 0x2f); emitByte(b, 0x01); emitU32(b, off); }
      else if (rty == TY_I16) { emitByte(b, 0x2e); emitByte(b, 0x01); emitU32(b, off); }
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
      if (node.resolvedType == TY_U8) { emitByte(b, 0x2d); emitU32(b, 0); emitU32(b, 0); } // i32.load8_u
      else if (node.resolvedType == TY_I8) { emitByte(b, 0x2c); emitU32(b, 0); emitU32(b, 0); } // i32.load8_s
      else if (node.resolvedType == TY_U16) { emitByte(b, 0x2f); emitU32(b, 1); emitU32(b, 0); } // i32.load16_u
      else if (node.resolvedType == TY_I16) { emitByte(b, 0x2e); emitU32(b, 1); emitU32(b, 0); } // i32.load16_s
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
      emitByte(b, (0xad if (node.intVal == TY_U64 || lt == TY_U32) else 0xac)); // i64.extend_i32_{u,s}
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
      emitByte(b, (0xad if (node.intVal == TY_U64 || rt == TY_U32) else 0xac)); // i64.extend_i32_{u,s}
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
      else if (op == TK_SLASH) emitByte(b, (0x80 if isU64Op else 0x7f));
      else if (op == TK_PERCENT) emitByte(b, (0x82 if isU64Op else 0x81));
      else if (op == TK_AMP) emitByte(b, 0x83);
      else if (op == TK_PIPE) emitByte(b, 0x84);
      else if (op == TK_CARET) emitByte(b, 0x85);
      else if (op == TK_SHL) emitByte(b, 0x86);
      else if (op == TK_SHR) emitByte(b, (0x88 if isU64Op else 0x87));
      else if (op == TK_EQEQ) emitByte(b, 0x51);
      else if (op == TK_NEQ) emitByte(b, 0x52);
      else if (op == TK_LT) emitByte(b, (0x54 if isU64Op else 0x53));
      else if (op == TK_GT) emitByte(b, (0x56 if isU64Op else 0x55));
      else if (op == TK_LTE) emitByte(b, (0x58 if isU64Op else 0x57));
      else if (op == TK_GTE) emitByte(b, (0x5a if isU64Op else 0x59));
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
    else if (op == TK_SLASH) emitByte(b, (0x6e if isU32Op else 0x6d));
    else if (op == TK_PERCENT) emitByte(b, (0x70 if isU32Op else 0x6f));
    else if (op == TK_AMP) emitByte(b, 0x71);
    else if (op == TK_PIPE) emitByte(b, 0x72);
    else if (op == TK_CARET) emitByte(b, 0x73);
    else if (op == TK_SHL) emitByte(b, 0x74);
    else if (op == TK_SHR) emitByte(b, (0x76 if (isU32Op || node.resolvedType == TY_U32 || node.resolvedType == TY_USIZE) else 0x75));
    else if (op == TK_EQEQ) emitByte(b, 0x46);
    else if (op == TK_NEQ) emitByte(b, 0x47);
    else if (op == TK_LT) emitByte(b, (0x49 if isU32Op else 0x48));
    else if (op == TK_GT) emitByte(b, (0x4b if isU32Op else 0x4a));
    else if (op == TK_LTE) emitByte(b, (0x4d if isU32Op else 0x4c));
    else if (op == TK_GTE) emitByte(b, (0x4f if isU32Op else 0x4e));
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
    if (node.resolvedType == TY_VOID) {
      emitByte(b, 0x04); emitByte(b, 0x40);
      st.blockDepth += 1;
      emitExpr(st, node.right);
      emitByte(b, 0x0b);
      st.blockDepth -= 1;
      return;
    }
    let resTy = node.resolvedType;
    let resVt = wasmValType(resTy);
    emitByte(b, 0x04); emitByte(b, resVt);
    st.blockDepth += 1;
    emitExpr(st, node.right);
    emitTernaryCoerce(b, changetype<AstNode>(node.right).resolvedType, resTy, resVt);
    emitByte(b, 0x05);
    emitExpr(st, node.extra);
    emitTernaryCoerce(b, changetype<AstNode>(node.extra).resolvedType, resTy, resVt);
    emitByte(b, 0x0b);
    st.blockDepth -= 1;
    return;
  }

  if (k == NK_MEMBER) {
    emitExpr(st, node.left);
    if (node.resolvedType == TY_U8) {
      emitByte(b, 0x2d); // i32.load8_u
      emitU32(b, 0);     // align 1
    } else if (node.resolvedType == TY_I8) {
      emitByte(b, 0x2c); // i32.load8_s
      emitU32(b, 0);     // align 1
    } else if (node.resolvedType == TY_U16) {
      emitByte(b, 0x2f); // i32.load16_u
      emitU32(b, 1);     // align 2
    } else if (node.resolvedType == TY_I16) {
      emitByte(b, 0x2e); // i32.load16_s
      emitU32(b, 1);     // align 2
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
          emitByte(b, (0xa0 if node.op == TK_PLUSEQ else 0xa1));
        } else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) {
          emitByte(b, (0x7c if node.op == TK_PLUSEQ else 0x7d));
        } else {
          emitByte(b, (0x6a if node.op == TK_PLUSEQ else 0x6b));
        }
      } else {
        emitExpr(st, node.right);
        let rTy = changetype<AstNode>(node.right).resolvedType;
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) emitByte(b, (0xad if (lhs.resolvedType == TY_U64 || rTy == TY_U32) else 0xac));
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
          emitByte(b, (0xa0 if node.op == TK_PLUSEQ else 0xa1));
        } else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) {
          emitByte(b, (0x7c if node.op == TK_PLUSEQ else 0x7d));
        } else {
          emitByte(b, (0x6a if node.op == TK_PLUSEQ else 0x6b));
        }
      } else {
        emitExpr(st, node.right);
        let rTy = changetype<AstNode>(node.right).resolvedType;
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) emitByte(b, (0xad if (lhs.resolvedType == TY_U64 || rTy == TY_U32) else 0xac));
      }
      if (lhs.resolvedType == TY_U8 || lhs.resolvedType == TY_I8) {
        emitByte(b, 0x3a); // i32.store8
        emitU32(b, 0);
      } else if (lhs.resolvedType == TY_U16 || lhs.resolvedType == TY_I16) {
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
      let elemSize = (lhs.resolvedIdx if lhs.resolvedIdx > 0 else 4);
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
        else if (lhs.resolvedType == TY_F64 && rTy != TY_F64) emitByte(b, (0xbb if rTy == TY_F32 else 0xb7));
        if (lhs.resolvedType == TY_F64) {
          emitByte(b, (0xa0 if node.op == TK_PLUSEQ else 0xa1));
        } else if (lhs.resolvedType == TY_F32) {
          emitByte(b, (0x92 if node.op == TK_PLUSEQ else 0x93));
        } else if (lhs.resolvedType == TY_I64) {
          emitByte(b, (0x7c if node.op == TK_PLUSEQ else 0x7d));
        } else {
          emitByte(b, (0x6a if node.op == TK_PLUSEQ else 0x6b));
        }
      } else {
        emitExpr(st, node.right);
        let rTy = changetype<AstNode>(node.right).resolvedType;
        if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) emitByte(b, (0xad if (lhs.resolvedType == TY_U64 || rTy == TY_U32) else 0xac));
        else if (lhs.resolvedType == TY_F32 && rTy == TY_F64) emitByte(b, 0xb6);
        else if (lhs.resolvedType == TY_F64 && rTy != TY_F64) emitByte(b, (0xbb if rTy == TY_F32 else 0xb7));
      }
      if (lhs.resolvedType == TY_U8 || lhs.resolvedType == TY_I8) { emitByte(b, 0x3a); emitU32(b, 0); emitU32(b, 0); }
      else if (lhs.resolvedType == TY_U16 || lhs.resolvedType == TY_I16) { emitByte(b, 0x3b); emitU32(b, 1); emitU32(b, 0); }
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
      if ((lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) emitByte(b, (0xad if (lhs.resolvedType == TY_U64 || rTy == TY_U32) else 0xac));
      else if (lhs.resolvedType == TY_F32 && rTy == TY_F64) emitByte(b, 0xb6);
      else if (lhs.resolvedType == TY_F64 && rTy != TY_F64) emitByte(b, (0xbb if rTy == TY_F32 else 0xb7));
      if (lhs.resolvedType == TY_U8 || lhs.resolvedType == TY_I8) { emitByte(b, 0x3a); emitU32(b, 0); emitU32(b, 0); }
      else if (lhs.resolvedType == TY_U16 || lhs.resolvedType == TY_I16) { emitByte(b, 0x3b); emitU32(b, 1); emitU32(b, 0); }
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
      if (node.resolvedType == TY_U8) {
        emitByte(b, 0x2d); emitU32(b, 0); emitU32(b, 0);
      } else if (node.resolvedType == TY_I8) {
        emitByte(b, 0x2c); emitU32(b, 0); emitU32(b, 0);
      } else if (node.resolvedType == TY_U16) {
        emitByte(b, 0x2f); emitU32(b, 0); emitU32(b, 0);
      } else if (node.resolvedType == TY_I16) {
        emitByte(b, 0x2e); emitU32(b, 0); emitU32(b, 0);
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
      let storeTy = (changetype<AstNode>(node.extra).resolvedType if node.extra != 0 else 1);
      if (storeTy == TY_U8 || storeTy == TY_I8) {
        emitByte(b, 0x3a); emitU32(b, 0); emitU32(b, 0);
      } else if (storeTy == TY_U16 || storeTy == TY_I16) {
        emitByte(b, 0x3b); emitU32(b, 0); emitU32(b, 0);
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
    if (node.resolvedIdx == -89) {
      // __stackAlloc(bytes) -> Stage-0 8-byte aligned bump allocation
      emitExpr(st, node.firstChild);
      emitByte(b, 0x41); emitI32(b, 7);
      emitByte(b, 0x6a); // i32.add
      emitByte(b, 0x41); emitI32(b, -8);
      emitByte(b, 0x71); // i32.and
      emitByte(b, 0x21); emitU32(b, st.scratchLocal); // local.set scratchLocal (aligned size)
      emitByte(b, 0x03); emitByte(b, 0x40); // loop $grow
      emitByte(b, 0x23); emitU32(b, st.bumpGlobalIdx);
      emitByte(b, 0x20); emitU32(b, st.scratchLocal);
      emitByte(b, 0x6a); // __bump + sz
      emitByte(b, 0x3f); emitByte(b, 0x00); // memory.size
      emitByte(b, 0x41); emitI32(b, 16);
      emitByte(b, 0x74); // i32.shl (bytes)
      emitByte(b, 0x4b); // i32.gt_u
      emitByte(b, 0x04); emitByte(b, 0x40); // if
      emitByte(b, 0x41); emitI32(b, 16);
      emitByte(b, 0x40); emitByte(b, 0x00); // memory.grow(16)
      emitByte(b, 0x1a); // drop
      emitByte(b, 0x0c); emitU32(b, 1); // br $grow
      emitByte(b, 0x0b); // end if
      emitByte(b, 0x0b); // end loop
      emitByte(b, 0x23); emitU32(b, st.bumpGlobalIdx); // return old __bump
      emitByte(b, 0x23); emitU32(b, st.bumpGlobalIdx);
      emitByte(b, 0x20); emitU32(b, st.scratchLocal);
      emitByte(b, 0x6a);
      emitByte(b, 0x24); emitU32(b, st.bumpGlobalIdx); // __bump += sz
      return;
    }
    if (node.resolvedIdx == -20) {
      // Stage-0 atomicLoad<i32>(ptr, order) -> plain i32.load
      let a0 = node.firstChild;
      let a1 = (changetype<AstNode>(a0).next if a0 != 0 else 0);
      emitExpr(st, a0);
      if (a1 != 0 && changetype<AstNode>(a1).kind != NK_INT) {
        emitExpr(st, a1);
        emitByte(b, 0x1a); // drop
      }
      emitByte(b, 0x28); emitU32(b, 2); emitU32(b, 0);
      return;
    }
    if (node.resolvedIdx == -21) {
      // Stage-0 atomicStore<i32>(ptr, val, order) -> plain i32.store
      let a0 = node.firstChild;
      let a1 = (changetype<AstNode>(a0).next if a0 != 0 else 0);
      let a2 = (changetype<AstNode>(a1).next if a1 != 0 else 0);
      emitExpr(st, a0);
      emitExpr(st, a1);
      if (a2 != 0 && changetype<AstNode>(a2).kind != NK_INT) {
        emitExpr(st, a2);
        emitByte(b, 0x1a); // drop
      }
      emitByte(b, 0x36); emitU32(b, 2); emitU32(b, 0);
      return;
    }
    if (node.resolvedIdx == -22) {
      // Stage-0 atomicCas<i32>(ptr, expected, desired, order) -> single-threaded CAS returning old value
      let a0 = node.firstChild;
      let a1 = (changetype<AstNode>(a0).next if a0 != 0 else 0);
      let a2 = (changetype<AstNode>(a1).next if a1 != 0 else 0);
      let a3 = (changetype<AstNode>(a2).next if a2 != 0 else 0);
      emitExpr(st, a0);
      emitByte(b, 0x21); emitU32(b, st.casPtrLocal); // local.set casPtr
      emitExpr(st, a1);
      emitExpr(st, a2);
      emitByte(b, 0x21); emitU32(b, st.casDesLocal); // local.set casDes
      if (a3 != 0 && changetype<AstNode>(a3).kind != NK_INT) {
        emitExpr(st, a3);
        emitByte(b, 0x1a); // drop
      }
      emitByte(b, 0x20); emitU32(b, st.casPtrLocal); // local.get casPtr
      emitByte(b, 0x28); emitU32(b, 2); emitU32(b, 0); // i32.load
      emitByte(b, 0x22); emitU32(b, st.casOldLocal); // local.tee casOld
      emitByte(b, 0x46); // i32.eq (expected == old)
      emitByte(b, 0x04); emitByte(b, 0x40); // if (void)
      emitByte(b, 0x20); emitU32(b, st.casPtrLocal); // local.get casPtr
      emitByte(b, 0x20); emitU32(b, st.casDesLocal); // local.get casDes
      emitByte(b, 0x36); emitU32(b, 2); emitU32(b, 0); // i32.store
      emitByte(b, 0x0b); // end
      emitByte(b, 0x20); emitU32(b, st.casOldLocal); // local.get casOld
      return;
    }
    if (node.resolvedIdx == -23 || node.resolvedIdx == -45 || node.resolvedIdx == -47 || node.resolvedIdx == -49) {
      // Stage-0 single-threaded atomicAdd (-23) / atomicExchange (-45) / atomicOr (-47) / atomicSub (-49): returns old value
      let a0 = node.firstChild;
      let a1 = (changetype<AstNode>(a0).next if a0 != 0 else 0);
      let a2 = (changetype<AstNode>(a1).next if a1 != 0 else 0);
      emitExpr(st, a0);
      emitByte(b, 0x21); emitU32(b, st.casPtrLocal);
      emitExpr(st, a1);
      emitByte(b, 0x21); emitU32(b, st.casDesLocal);
      if (a2 != 0 && changetype<AstNode>(a2).kind != NK_INT) {
        emitExpr(st, a2);
        emitByte(b, 0x1a);
      }
      emitByte(b, 0x20); emitU32(b, st.casPtrLocal);
      emitByte(b, 0x28); emitU32(b, 2); emitU32(b, 0);
      emitByte(b, 0x21); emitU32(b, st.casOldLocal);
      emitByte(b, 0x20); emitU32(b, st.casPtrLocal);
      if (node.resolvedIdx == -45) {
        emitByte(b, 0x20); emitU32(b, st.casDesLocal);
      } else {
        emitByte(b, 0x20); emitU32(b, st.casOldLocal);
        emitByte(b, 0x20); emitU32(b, st.casDesLocal);
        if (node.resolvedIdx == -23) emitByte(b, 0x6a); // i32.add
        else if (node.resolvedIdx == -49) emitByte(b, 0x6b); // i32.sub
        else emitByte(b, 0x72); // i32.or
      }
      emitByte(b, 0x36); emitU32(b, 2); emitU32(b, 0); // i32.store
      emitByte(b, 0x20); emitU32(b, st.casOldLocal);
      return;
    }
    if (node.resolvedIdx == -25 || node.resolvedIdx == -26) {
      // Stage-0 atomicWait32(ptr, expected, timeout) (-25) / atomicNotify(ptr, count) (-26) -> drop args, emit i32.const 0
      let ac = node.firstChild;
      while (ac != 0) {
        emitExpr(st, ac);
        if (changetype<AstNode>(ac).resolvedType != TY_VOID) emitByte(b, 0x1a);
        ac = changetype<AstNode>(ac).next;
      }
      emitByte(b, 0x41); emitI32(b, 0);
      return;
    }
    if (node.resolvedIdx == -27) {
      // Stage-0 threadYield() -> no-op
      return;
    }
    if (node.resolvedIdx <= -140 && node.resolvedIdx >= -157) {
      // Scalar hardware floating-point math intrinsics (f64: -140..-148, f32: -149..-157)
      let isF32Math = node.resolvedIdx <= -149;
      let mathOff = (-149 - node.resolvedIdx if isF32Math else -140 - node.resolvedIdx);
      let ac = node.firstChild;
      while (ac != 0) {
        emitExpr(st, ac);
        let at = changetype<AstNode>(ac).resolvedType;
        if (isF32Math && at == TY_F64) emitByte(b, 0xb6);
        else if (!isF32Math && at == TY_F32) emitByte(b, 0xbb);
        else if (isF32Math && at == TY_I32) emitByte(b, 0xb2);
        else if (!isF32Math && at == TY_I32) emitByte(b, 0xb7);
        ac = changetype<AstNode>(ac).next;
      }
      let op = 0;
      if (isF32Math) {
        if (mathOff == 0) op = 0x91;
        else if (mathOff == 1) op = 0x8e;
        else if (mathOff == 2) op = 0x8d;
        else if (mathOff == 3) op = 0x90;
        else if (mathOff == 4) op = 0x8f;
        else if (mathOff == 5) op = 0x8b;
        else if (mathOff == 6) op = 0x96;
        else if (mathOff == 7) op = 0x97;
        else op = 0x98;
      } else {
        if (mathOff == 0) op = 0x9f;
        else if (mathOff == 1) op = 0x9c;
        else if (mathOff == 2) op = 0x9b;
        else if (mathOff == 3) op = 0x9e;
        else if (mathOff == 4) op = 0x9d;
        else if (mathOff == 5) op = 0x99;
        else if (mathOff == 6) op = 0xa4;
        else if (mathOff == 7) op = 0xa5;
        else op = 0xa6;
      }
      emitByte(b, op);
      return;
    }
    if (node.resolvedIdx == -55) {
      // Stage-0 no-op stub for callIndirect1 / unused Fn-local dtor calls
      let ac = node.firstChild;
      while (ac != 0) {
        emitExpr(st, ac);
        if (changetype<AstNode>(ac).resolvedType != TY_VOID) emitByte(b, 0x1a);
        ac = changetype<AstNode>(ac).next;
      }
      return;
    }
    if (node.resolvedIdx == -54) {
      // Stage-0 threadId() -> i32.const 0
      emitByte(b, 0x41); emitI32(b, 0);
      return;
    }
    if (node.resolvedIdx == -30) {
      // memory.copy(dst, src, len) -> 0xfc 0x0a 0x00 0x00
      let a0 = node.firstChild;
      let a1 = (changetype<AstNode>(a0).next if a0 != 0 else 0);
      let a2 = (changetype<AstNode>(a1).next if a1 != 0 else 0);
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
      let a1 = (changetype<AstNode>(a0).next if a0 != 0 else 0);
      let a2 = (changetype<AstNode>(a1).next if a1 != 0 else 0);
      emitExpr(st, a0);
      emitExpr(st, a1);
      emitExpr(st, a2);
      emitByte(b, 0xfc);
      emitByte(b, 0x0b);
      emitByte(b, 0x00);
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
    let elemSize = (node.resolvedIdx if node.resolvedIdx > 0 else 4);
    emitExpr(st, node.left);
    emitExpr(st, node.right);
    if (elemSize > 1) {
      emitByte(b, 0x41); emitI32(b, elemSize);
      emitByte(b, 0x6c); // i32.mul
    }
    emitByte(b, 0x6a); // i32.add
    if (node.resolvedType == TY_U8) { emitByte(b, 0x2d); emitU32(b, 0); emitU32(b, 0); }
    else if (node.resolvedType == TY_I8) { emitByte(b, 0x2c); emitU32(b, 0); emitU32(b, 0); }
    else if (node.resolvedType == TY_U16) { emitByte(b, 0x2f); emitU32(b, 1); emitU32(b, 0); }
    else if (node.resolvedType == TY_I16) { emitByte(b, 0x2e); emitU32(b, 1); emitU32(b, 0); }
    else if (node.resolvedType == TY_F64) { emitByte(b, 0x2b); emitU32(b, 3); emitU32(b, 0); }
    else if (node.resolvedType == TY_F32) { emitByte(b, 0x2a); emitU32(b, 2); emitU32(b, 0); }
    else if (node.resolvedType == TY_I64 || node.resolvedType == TY_U64) { emitByte(b, 0x29); emitU32(b, 3); emitU32(b, 0); }
    else { emitByte(b, 0x28); emitU32(b, 2); emitU32(b, 0); }
    return;
  }

  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    let size = (node.resolvedIdx if node.resolvedIdx > 0 else ( (8 if k == NK_RECORD_LIT else 4)));
    let b2 = st.out;
    if (st.allocFnIdx >= 0) {
      emitByte(b2, 0x41); emitI32(b2, size);
      emitByte(b2, 0x10); emitU32(b2, st.allocFnIdx);
      emitByte(b2, 0x22); emitU32(b2, st.scratchLocal);
      emitByte(b2, 0x41); emitI32(b2, 0);
      emitByte(b2, 0x41); emitI32(b2, size);
      emitByte(b2, 0xfc); emitU32(b2, 11); emitByte(b2, 0x00); // memory.fill
    } else {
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
    }

    if (k == NK_RECORD_LIT) {
      let pPtr = node.firstChild;
      while (pPtr != 0) {
        let prop = changetype<AstNode>(pPtr);
        if (prop.kind == NK_PROP && prop.right != 0) {
          // Push the object pointer twice: the value may itself be a record/array literal that reuses
          // `scratchLocal`, so one copy is kept on the stack and written back after the store.
          emitByte(b2, 0x20); emitU32(b2, st.scratchLocal);
          emitByte(b2, 0x20); emitU32(b2, st.scratchLocal);
          emitExpr(st, prop.right);
          let rTy = changetype<AstNode>(prop.right).resolvedType;
          if ((prop.resolvedType == TY_I64 || prop.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) {
            emitByte(b2, (0xad if (prop.resolvedType == TY_U64 || rTy == TY_U32) else 0xac));
          }
          if (prop.resolvedType == TY_U8 || prop.resolvedType == TY_I8) {
            emitByte(b2, 0x3a); emitU32(b2, 0);
          } else if (prop.resolvedType == TY_U16 || prop.resolvedType == TY_I16) {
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
          emitByte(b2, 0x21); emitU32(b2, st.scratchLocal);
        }
        pPtr = prop.next;
      }
    } else {
      let elemPtr = node.firstChild;
      let off = 0;
      while (elemPtr != 0) {
        let elem = changetype<AstNode>(elemPtr);
        emitByte(b2, 0x20); emitU32(b2, st.scratchLocal);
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
        emitByte(b2, 0x21); emitU32(b2, st.scratchLocal);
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
    if (node.right != 0) {
      emitExpr(st, node.right);
      let rTy = changetype<AstNode>(node.right).resolvedType;
      if ((node.resolvedType == TY_I64 || node.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) {
        emitByte(b, (0xad if (node.resolvedType == TY_U64 || rTy == TY_U32) else 0xac));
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

export function emitWasm(progPtr: usize, outLenPtr: usize): usize {
  let prog = changetype<AstNode>(progPtr);
  let outPtr = newBuf(65536);

  // WASM magic + version
  emitByte(outPtr, 0x00); emitByte(outPtr, 0x61); emitByte(outPtr, 0x73); emitByte(outPtr, 0x6d);
  emitByte(outPtr, 0x01); emitByte(outPtr, 0x00); emitByte(outPtr, 0x00); emitByte(outPtr, 0x00);


  // Count functions, imports, globals, exports
  let totalFns = 0;
  let defFns = 0;
  let importCount = 0;
  let globalCount = 0;
  let exportCount = 1; // "memory"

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
  emitU32(typeSec, totalFns);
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
  emitSection(outPtr, 1, typeSec);

  // 2. Import section
  if (importCount > 0) {
    let impSec = newBuf(1024);
    emitU32(impSec, importCount);
    // Emit "env"
    let envPtr = s0Alloc(4);
    store<u8>(envPtr, 101); store<u8>(envPtr + 1, 110); store<u8>(envPtr + 2, 118); // "env"
    cur = prog.firstChild;
    while (cur != 0) {
      let d = changetype<AstNode>(cur);
      if (d.kind == NK_FN && (d.op & 2) != 0) {
        let mPtr = envPtr;
        let mLen: i32 = 3;
        let aCur = d.typeNode;
        while (aCur != 0) {
          let an = changetype<AstNode>(aCur);
          if (an.extLen > 0 && (an.extPtr != d.extPtr || an.extLen != d.extLen)) {
            mPtr = an.extPtr;
            mLen = an.extLen;
            break;
          }
          aCur = an.next;
        }
        emitName(impSec, mPtr, mLen);
        let nPtr = (d.extPtr if d.extLen > 0 else d.namePtr);
        let nLen = (d.extLen if d.extLen > 0 else d.nameLen);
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
          } else if (rNode.kind == NK_BOOL) {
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
  let expBuckets = s0Alloc(256 * 8);
  let expBody = newBuf(512);
  let uniqueExports = 1;
  let memNamePtr = s0Alloc(8);
  store<u8>(memNamePtr, 109); store<u8>(memNamePtr + 1, 101); store<u8>(memNamePtr + 2, 109);
  store<u8>(memNamePtr + 3, 111); store<u8>(memNamePtr + 4, 114); store<u8>(memNamePtr + 5, 121); // "memory"
  wasmExpHasOrAdd(expBuckets, memNamePtr, 6);
  emitName(expBody, memNamePtr, 6);
  emitByte(expBody, 0x02); // memory
  emitU32(expBody, 0);

  cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 1) != 0) {
      if (!wasmExpHasOrAdd(expBuckets, d.namePtr, d.nameLen)) {
        emitName(expBody, d.namePtr, d.nameLen);
        emitByte(expBody, 0x00);
        emitU32(expBody, d.resolvedIdx);
        uniqueExports += 1;
      }
    }
    cur = d.next;
  }
  let expSec = newBuf(512);
  emitU32(expSec, uniqueExports);
  let expBodyBuf = changetype<ByteBuf>(expBody);
  for (let ei = 0; ei < expBodyBuf.len; ei += 1) {
    emitByte(expSec, load<u8>(expBodyBuf.data + (ei as usize)));
  }
  emitSection(outPtr, 7, expSec);

  // 9. Element section (optional)

  // 10. Code section
  if (defFns > 0) {
    let allocFnNode: usize = 0;
    let allocFnIdx: i32 = -1;
    let scanDefIdx: i32 = 0;
    cur = prog.firstChild;
    while (cur != 0) {
      let sd = changetype<AstNode>(cur);
      if (sd.kind == NK_FN && (sd.op & 2) == 0) {
        if (
          allocFnIdx < 0 &&
          sd.nameLen == 5 &&
          load<u8>(sd.namePtr) == 97 &&
          load<u8>(sd.namePtr + 1) == 108 &&
          load<u8>(sd.namePtr + 2) == 108 &&
          load<u8>(sd.namePtr + 3) == 111 &&
          load<u8>(sd.namePtr + 4) == 99 &&
          sd.firstChild != 0 &&
          changetype<AstNode>(sd.firstChild).next == 0
        ) {
          allocFnNode = cur;
          allocFnIdx = importCount + scanDefIdx;
        }
        scanDefIdx += 1;
      }
      cur = sd.next;
    }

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
        let needCas: bool = (scFlags & 4) != 0;
        let i32ScratchCnt: i32 = (1 if needLit else 0) + (1 if needPc else 0) + (3 if needCas else 0);
        let localGroups: i32 = extraLocals + (1 if i32ScratchCnt > 0 else 0);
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
        let stPtr = s0Alloc(sizeof(EmitState));
        let st = changetype<EmitState>(stPtr);
        if (i32ScratchCnt > 0) {
          emitU32(bodyBuf, i32ScratchCnt);
          emitByte(bodyBuf, 0x7f);
          if (needLit) { st.scratchLocal = nextScratch; nextScratch += 1; }
          if (needPc) { st.pcLocal = nextScratch; nextScratch += 1; }
          if (needCas) {
            st.casPtrLocal = nextScratch; nextScratch += 1;
            st.casOldLocal = nextScratch; nextScratch += 1;
            st.casDesLocal = nextScratch; nextScratch += 1;
          }
        }

        st.out = bodyBuf;
        st.blockDepth = 0;
        st.bumpGlobalIdx = globalCount;
        st.allocFnIdx = (-1 if cur == allocFnNode else allocFnIdx);
        st.impCount = importCount;
        st.threadShift = 0;
        st.spawnFnIdx = -1;
        st.tidFnIdx = -1;
        st.typeCall1Idx = -1;
        st.typeCallRangeIdx = -1;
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
