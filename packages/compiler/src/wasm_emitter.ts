// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "./arena";
import {
  AstNode,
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
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_LET,
  NK_MEMBER,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STR,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
} from "./ast";
import { CheckContext, StrEntry, TY_F64, TY_U32, TY_U8, TY_VOID } from "./checker";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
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

@unmanaged
class ByteBuf {
  data: usize;
  len: i32;
  cap: i32;
}

@unmanaged
class EmitState {
  out: usize;
  blockDepth: i32;
  loopContinueDepth: i32;
  loopBreakDepth: i32;
  scratchLocal: i32;
  bumpGlobalIdx: i32;
}

function newBuf(cap: i32): usize {
  let bPtr = alloc(16);
  let b = changetype<ByteBuf>(bPtr);
  b.data = alloc(cap);
  b.len = 0;
  b.cap = cap;
  return bPtr;
}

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

function emitByte(bPtr: usize, val: i32): void {
  ensureCap(bPtr, 1);
  let b = changetype<ByteBuf>(bPtr);
  store<u8>(b.data + (b.len as usize), val as u8);
  b.len += 1;
}

function emitBytes(bPtr: usize, srcPtr: usize, len: i32): void {
  ensureCap(bPtr, len);
  let b = changetype<ByteBuf>(bPtr);
  let i = 0;
  while (i < len) {
    store<u8>(b.data + ((b.len + i) as usize), load<u8>(srcPtr + (i as usize)));
    i += 1;
  }
  b.len += len;
}

function emitU32(bPtr: usize, val: i32): void {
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

function emitI32(bPtr: usize, val: i32): void {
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

function emitName(bPtr: usize, ptr: usize, len: i32): void {
  emitU32(bPtr, len);
  emitBytes(bPtr, ptr, len);
}

function emitSection(outPtr: usize, secId: i32, bodyPtr: usize): void {
  let body = changetype<ByteBuf>(bodyPtr);
  if (body.len == 0) return;
  emitByte(outPtr, secId);
  emitU32(outPtr, body.len);
  emitBytes(outPtr, body.data, body.len);
}

function wasmValType(ty: i32): i32 {
  return ty == TY_F64 ? 0x7c : 0x7f;
}

function emitF64(bPtr: usize, val: f64): void {
  let scratch = alloc(8);
  store<f64>(scratch, val);
  let i = 0;
  while (i < 8) {
    emitByte(bPtr, load<u8>(scratch + (i as usize)) as i32);
    i += 1;
  }
}

function emitExpr(st: EmitState, exprPtr: usize): void {
  if (exprPtr == 0) return;
  let b = st.out;
  let node = changetype<AstNode>(exprPtr);
  let k = node.kind;

  if (k == NK_INT || k == NK_BOOL) {
    emitByte(b, 0x41); // i32.const
    emitI32(b, node.intVal);
    return;
  }

  if (k == NK_FLOAT) {
    emitByte(b, 0x44); // f64.const
    emitF64(b, node.floatVal);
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
    if (node.intVal != TY_F64 && node.resolvedType == TY_F64) {
      emitByte(b, 0xb7); // f64.convert_i32_s
    } else if (node.intVal == TY_F64 && node.resolvedType != TY_F64) {
      emitByte(b, 0xaa); // i32.trunc_f64_s
    }
    return;
  }

  if (k == NK_UNARY) {
    if (node.op == TK_MINUS) {
      if (node.resolvedType == TY_F64) {
        emitExpr(st, node.left);
        emitByte(b, 0x9a); // f64.neg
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
      emitByte(b, 0x41);
      emitI32(b, -1);
      emitByte(b, 0x73); // i32.xor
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
    if (node.intVal == TY_F64 && changetype<AstNode>(node.left).resolvedType != TY_F64) {
      emitByte(b, 0xb7); // f64.convert_i32_s
    }
    emitExpr(st, node.right);
    if (node.intVal == TY_F64 && changetype<AstNode>(node.right).resolvedType != TY_F64) {
      emitByte(b, 0xb7); // f64.convert_i32_s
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

    if (op == TK_PLUS) emitByte(b, 0x6a);
    else if (op == TK_MINUS) emitByte(b, 0x6b);
    else if (op == TK_STAR) emitByte(b, 0x6c);
    else if (op == TK_SLASH) emitByte(b, 0x6d);
    else if (op == TK_PERCENT) emitByte(b, 0x6f);
    else if (op == TK_AMP) emitByte(b, 0x71);
    else if (op == TK_PIPE) emitByte(b, 0x72);
    else if (op == TK_SHL) emitByte(b, 0x74);
    else if (op == TK_SHR) emitByte(b, node.resolvedType == TY_U32 ? 0x76 : 0x75);
    else if (op == TK_EQEQ) emitByte(b, 0x46);
    else if (op == TK_NEQ) emitByte(b, 0x47);
    else if (op == TK_LT) emitByte(b, 0x48);
    else if (op == TK_GT) emitByte(b, 0x4a);
    else if (op == TK_LTE) emitByte(b, 0x4c);
    else if (op == TK_GTE) emitByte(b, 0x4e);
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
    if (node.resolvedType == TY_U8) {
      emitByte(b, 0x2d); // i32.load8_u
      emitU32(b, 0);     // align 1
    } else if (node.resolvedType == TY_F64) {
      emitByte(b, 0x2b); // f64.load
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
          emitByte(b, node.op == TK_PLUSEQ ? 0xa0 : 0xa1);
        } else {
          emitByte(b, node.op == TK_PLUSEQ ? 0x6a : 0x6b);
        }
      } else {
        emitExpr(st, node.right);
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
          emitByte(b, node.op == TK_PLUSEQ ? 0xa0 : 0xa1);
        } else {
          emitByte(b, node.op == TK_PLUSEQ ? 0x6a : 0x6b);
        }
      } else {
        emitExpr(st, node.right);
      }
      if (lhs.resolvedType == TY_U8) {
        emitByte(b, 0x3a); // i32.store8
        emitU32(b, 0);
      } else if (lhs.resolvedType == TY_F64) {
        emitByte(b, 0x39); // f64.store
        emitU32(b, 3);
      } else {
        emitByte(b, 0x36); // i32.store
        emitU32(b, 2);
      }
      emitU32(b, lhs.resolvedIdx);
      // Dummy 0 on stack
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
      } else if (node.resolvedType == TY_F64) {
        emitByte(b, 0x2b); emitU32(b, 0); emitU32(b, 0);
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
      let storeTy = node.extra != 0 ? changetype<AstNode>(node.extra).resolvedType : 1;
      if (storeTy == TY_U8) {
        emitByte(b, 0x3a); emitU32(b, 0); emitU32(b, 0);
      } else if (storeTy == TY_F64) {
        emitByte(b, 0x39); emitU32(b, 0); emitU32(b, 0);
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

    let arg = node.firstChild;
    while (arg != 0) {
      emitExpr(st, arg);
      arg = changetype<AstNode>(arg).next;
    }
    emitByte(b, 0x10); // call
    emitU32(b, node.resolvedIdx);
    return;
  }

  if (k == NK_INDEX) {
    emitExpr(st, node.left);
    emitExpr(st, node.right);
    emitByte(b, 0x6a);
    emitByte(b, 0x28); emitU32(b, 0); emitU32(b, 0);
    return;
  }

  if (k == NK_RECORD_LIT) {
    let size = node.resolvedIdx > 0 ? node.resolvedIdx : 8;
    // ptr = __bump; __bump += size;
    emitByte(b, 0x23); emitU32(b, st.bumpGlobalIdx); // global.get $__bump
    emitByte(b, 0x22); emitU32(b, st.scratchLocal);  // local.tee $scratch
    emitByte(b, 0x41); emitI32(b, size);
    emitByte(b, 0x6a);                               // i32.add
    emitByte(b, 0x24); emitU32(b, st.bumpGlobalIdx); // global.set $__bump

    let pPtr = node.firstChild;
    while (pPtr != 0) {
      let prop = changetype<AstNode>(pPtr);
      if (prop.kind == NK_PROP && prop.right != 0) {
        emitByte(b, 0x20); emitU32(b, st.scratchLocal); // local.get $scratch
        emitExpr(st, prop.right);
        if (prop.resolvedType == TY_U8) {
          emitByte(b, 0x3a); emitU32(b, 0);
        } else if (prop.resolvedType == TY_F64) {
          emitByte(b, 0x39); emitU32(b, 3);
        } else {
          emitByte(b, 0x36); emitU32(b, 2);
        }
        emitU32(b, prop.resolvedIdx);
      }
      pPtr = prop.next;
    }

    emitByte(b, 0x20); emitU32(b, st.scratchLocal); // local.get $scratch
    return;
  }
}

function emitStmt(st: EmitState, stmtPtr: usize): void {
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

function emitFnType(bPtr: usize, fnNode: AstNode): void {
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

  // 1. Type section (imports first, then defined)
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
    let envPtr = alloc(4);
    store<u8>(envPtr, 101); store<u8>(envPtr + 1, 110); store<u8>(envPtr + 2, 118); // "env"
    cur = prog.firstChild;
    while (cur != 0) {
      let d = changetype<AstNode>(cur);
      if (d.kind == NK_FN && (d.op & 2) != 0) {
        emitName(impSec, envPtr, 3);
        let nPtr = d.extLen > 0 ? d.extPtr : d.namePtr;
        let nLen = d.extLen > 0 ? d.extLen : d.nameLen;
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
      } else {
        emitByte(globSec, 0x41); // i32.const
        let initVal = 0;
        if (d.right != 0 && changetype<AstNode>(d.right).kind == NK_INT) {
          initVal = changetype<AstNode>(d.right).intVal;
        }
        emitI32(globSec, initVal);
      }
      emitByte(globSec, 0x0b); // end
    }
    cur = d.next;
  }
  // Internal __bump global = 65536
  emitByte(globSec, 0x7f);
  emitByte(globSec, 0x01);
  emitByte(globSec, 0x41);
  emitI32(globSec, 65536);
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
  emitSection(outPtr, 7, expSec);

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
        // Always include +1 scratch i32 local at index `d.intVal` for record literals
        emitU32(bodyBuf, extraLocals + 1);
        if (extraLocals > 0 && d.extPtr != 0) {
          let li = paramCount;
          while (li < d.intVal) {
            let lTy = load<i32>(d.extPtr + ((li * 4) as usize));
            emitU32(bodyBuf, 1);
            emitByte(bodyBuf, wasmValType(lTy));
            li += 1;
          }
        }
        emitU32(bodyBuf, 1);
        emitByte(bodyBuf, 0x7f); // scratch i32

        let stPtr = alloc(32);
        let st = changetype<EmitState>(stPtr);
        st.out = bodyBuf;
        st.blockDepth = 0;
        st.scratchLocal = d.intVal;
        st.bumpGlobalIdx = globalCount;
        emitStmt(st, d.right);
        // Implicit fallback return
        if (d.resolvedType == TY_F64) {
          emitByte(bodyBuf, 0x44);
          emitF64(bodyBuf, 0.0);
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

  // 11. Data section (string literals)
  if (prog.extra != 0) {
    let ctx = changetype<CheckContext>(prog.extra);
    if (ctx.firstStr != 0 && ctx.dataLen > 0) {
      let dataSec = newBuf(1024);
      emitU32(dataSec, 1); // 1 active segment starting at offset 1024
      emitByte(dataSec, 0x00); // memory 0
      emitByte(dataSec, 0x41); // i32.const 1024
      emitI32(dataSec, 1024);
      emitByte(dataSec, 0x0b); // end
      emitU32(dataSec, ctx.dataLen);
      let sPtr = ctx.firstStr;
      while (sPtr != 0) {
        let s = changetype<StrEntry>(sPtr);
        emitBytes(dataSec, s.ptr, s.len);
        emitByte(dataSec, 0); // null terminator
        sPtr = s.next;
      }
      emitSection(outPtr, 11, dataSec);
    }
  }

  let out = changetype<ByteBuf>(outPtr);
  store<i32>(outLenPtr, out.len);
  return out.data;
}
