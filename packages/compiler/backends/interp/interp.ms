import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_exit,
  host_print,
  host_read_file,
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
  NK_IMPORT,
  NK_INDEX,
  NK_INT,
  NK_IS,
  NK_JUMP,
  NK_LABEL,
  NK_LET,
  NK_MEMBER,
  NK_PROGRAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STR,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
  appendChild,
  newNode,
} from "../../stage0/ast";
import { checkProgram, TY_F32, TY_F64, TY_I64, TY_U8 } from "../../stage0/checker";
import { elaborateProgram } from "../../stage0/elaborate";
import { macroExpandProgram } from "../../src/passes/macro-expand";
import { loadEntryProgramGlr } from "../../src/loader";
import { constFoldProgram } from "../../src/passes/const-fold";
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
  tokenize,
} from "../../stage0/lexer";

// Control flow flags
const CF_NONE: i32 = 0;
const CF_RETURN: i32 = 1;
const CF_BREAK: i32 = 2;
const CF_CONTINUE: i32 = 3;
const CF_JUMP: i32 = 4;

struct Val {
  i: i32;
  f: f64;
  isF64: i32;
}

struct InterpCtx {
  progPtr: usize;
  globalsPtr: usize;
  cf: i32;
  retI: i32;
  retF: f64;
  jumpTarget: i32;
}

function isMainFn(ptr: usize, len: i32): bool {
  if (len != 4) return false;
  return (
    load<u8>(ptr) == 109 &&
    load<u8>(ptr + 1) == 97 &&
    load<u8>(ptr + 2) == 105 &&
    load<u8>(ptr + 3) == 110
  );
}

function isHostPrint(ptr: usize, len: i32): bool {
  if (len != 10) return false;
  return (
    load<u8>(ptr) == 104 &&
    load<u8>(ptr + 1) == 111 &&
    load<u8>(ptr + 2) == 115 &&
    load<u8>(ptr + 3) == 116 &&
    load<u8>(ptr + 4) == 95 &&
    load<u8>(ptr + 5) == 112 &&
    load<u8>(ptr + 6) == 114 &&
    load<u8>(ptr + 7) == 105 &&
    load<u8>(ptr + 8) == 110 &&
    load<u8>(ptr + 9) == 116
  );
}

function findFnByWasmIdx(progPtr: usize, wasmIdx: i32): usize {
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && d.resolvedIdx == wasmIdx) return cur;
    cur = d.next;
  }
  return 0;
}

function findMainFn(progPtr: usize): usize {
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0 && isMainFn(d.namePtr, d.nameLen)) {
      return cur;
    }
    cur = d.next;
  }
  return 0;
}

function slotPtr(base: usize, idx: i32): usize {
  return base + ((idx * 24) as usize);
}

function evalExpr(ctx: InterpCtx, localsPtr: usize, exprPtr: usize, outPtr: usize): void {
  let out: Val = changetype<Val>(outPtr);
  if (exprPtr == 0) {
    out.i = 0;
    out.f = 0.0;
    out.isF64 = 0;
    return;
  }
  let node: AstNode = changetype<AstNode>(exprPtr);
  let k: i32 = node.kind;

  if (k == NK_INT || k == NK_BOOL || k == NK_IS) {
    out.i = node.intVal;
    out.f = 0.0;
    out.isF64 = 0;
    return;
  }
  if (k == NK_FLOAT) {
    out.f = node.floatVal;
    out.i = 0;
    out.isF64 = 1;
    return;
  }
  if (k == NK_STR) {
    // Pass raw source string bytes pointer directly
    out.i = node.namePtr as i32;
    out.f = 0.0;
    out.isF64 = 0;
    return;
  }
  if (k == NK_IDENT) {
    let sp: usize = node.resolvedIdx >= 0
      ? slotPtr(localsPtr, node.resolvedIdx)
      : slotPtr(ctx.globalsPtr, -(node.resolvedIdx + 1));
    let v: Val = changetype<Val>(sp);
    out.i = v.i;
    out.f = v.f;
    out.isF64 = v.isF64;
    return;
  }
  if (k == NK_CAST) {
    evalExpr(ctx, localsPtr, node.left, outPtr);
    let srcIsF: bool = node.intVal == TY_F64 || node.intVal == TY_F32;
    let dstIsF: bool = node.resolvedType == TY_F64 || node.resolvedType == TY_F32;
    if (!srcIsF && dstIsF) {
      out.f = out.i as f64;
      out.isF64 = 1;
    } else if (srcIsF && !dstIsF) {
      out.i = out.f as i32;
      out.isF64 = 0;
    }
    return;
  }
  if (k == NK_UNARY) {
    evalExpr(ctx, localsPtr, node.left, outPtr);
    if (node.op == TK_MINUS) {
      if (node.resolvedType == TY_F64 || node.resolvedType == TY_F32) {
        out.f = -out.f;
      } else {
        out.i = -out.i;
      }
    } else if (node.op == TK_BANG) {
      out.i = out.i == 0 ? 1 : 0;
    } else if (node.op == TK_TILDE) {
      out.i = ~out.i;
    } else if (node.op == TK_STAR) {
      let addr: usize = out.i as usize;
      if (node.resolvedType == TY_U8) { out.i = load<u8>(addr) as i32; out.isF64 = 0; }
      else if (node.resolvedType == TY_F64) { out.f = load<f64>(addr); out.isF64 = 1; }
      else if (node.resolvedType == TY_F32) { out.f = load<f32>(addr) as f64; out.isF64 = 1; }
      else { out.i = load<i32>(addr); out.isF64 = 0; }
    }
    return;
  }
  if (k == NK_BINARY) {
    let op: i32 = node.op;
    let lvPtr: usize = alloc(24);
    let rvPtr: usize = alloc(24);
    let lv: Val = changetype<Val>(lvPtr);
    let rv: Val = changetype<Val>(rvPtr);

    if (op == TK_ANDAND) {
      evalExpr(ctx, localsPtr, node.left, lvPtr);
      if (lv.i == 0) {
        out.i = 0; out.isF64 = 0;
        return;
      }
      evalExpr(ctx, localsPtr, node.right, rvPtr);
      out.i = rv.i != 0 ? 1 : 0; out.isF64 = 0;
      return;
    }
    if (op == TK_OROR) {
      evalExpr(ctx, localsPtr, node.left, lvPtr);
      if (lv.i != 0) {
        out.i = 1; out.isF64 = 0;
        return;
      }
      evalExpr(ctx, localsPtr, node.right, rvPtr);
      out.i = rv.i != 0 ? 1 : 0; out.isF64 = 0;
      return;
    }

    evalExpr(ctx, localsPtr, node.left, lvPtr);
    evalExpr(ctx, localsPtr, node.right, rvPtr);

    if (node.intVal == TY_F64 || node.intVal == TY_F32) {
      let lf: f64 = lv.isF64 != 0 ? lv.f : (lv.i as f64);
      let rf: f64 = rv.isF64 != 0 ? rv.f : (rv.i as f64);
      if (op == TK_PLUS) { out.f = lf + rf; out.isF64 = 1; }
      else if (op == TK_MINUS) { out.f = lf - rf; out.isF64 = 1; }
      else if (op == TK_STAR) { out.f = lf * rf; out.isF64 = 1; }
      else if (op == TK_SLASH) { out.f = lf / rf; out.isF64 = 1; }
      else if (op == TK_EQEQ) { out.i = lf == rf ? 1 : 0; out.isF64 = 0; }
      else if (op == TK_NEQ) { out.i = lf != rf ? 1 : 0; out.isF64 = 0; }
      else if (op == TK_LT) { out.i = lf < rf ? 1 : 0; out.isF64 = 0; }
      else if (op == TK_GT) { out.i = lf > rf ? 1 : 0; out.isF64 = 0; }
      else if (op == TK_LTE) { out.i = lf <= rf ? 1 : 0; out.isF64 = 0; }
      else if (op == TK_GTE) { out.i = lf >= rf ? 1 : 0; out.isF64 = 0; }
      return;
    }

    let li: i32 = lv.i;
    let ri: i32 = rv.i;
    out.isF64 = 0;
    if (op == TK_PLUS) out.i = li + ri;
    else if (op == TK_MINUS) out.i = li - ri;
    else if (op == TK_STAR) out.i = li * ri;
    else if (op == TK_SLASH) out.i = li / ri;
    else if (op == TK_PERCENT) out.i = li % ri;
    else if (op == TK_AMP) out.i = li & ri;
    else if (op == TK_PIPE) out.i = li | ri;
    else if (op == TK_CARET) out.i = li ^ ri;
    else if (op == TK_SHL) out.i = li << ri;
    else if (op == TK_SHR) out.i = li >> ri;
    else if (op == TK_EQEQ) out.i = li == ri ? 1 : 0;
    else if (op == TK_NEQ) out.i = li != ri ? 1 : 0;
    else if (op == TK_LT) out.i = li < ri ? 1 : 0;
    else if (op == TK_GT) out.i = li > ri ? 1 : 0;
    else if (op == TK_LTE) out.i = li <= ri ? 1 : 0;
    else if (op == TK_GTE) out.i = li >= ri ? 1 : 0;
    return;
  }
  if (k == NK_TERNARY) {
    let cvPtr: usize = alloc(24);
    evalExpr(ctx, localsPtr, node.left, cvPtr);
    if (changetype<Val>(cvPtr).i != 0) {
      evalExpr(ctx, localsPtr, node.right, outPtr);
    } else {
      evalExpr(ctx, localsPtr, node.extra, outPtr);
    }
    return;
  }
  if (k == NK_RECORD_LIT) {
    let size: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 8;
    let memPtr: usize = alloc(size);
    let tmpPtr: usize = alloc(24);
    let tmp: Val = changetype<Val>(tmpPtr);
    let pPtr: usize = node.firstChild;
    while (pPtr != 0) {
      let prop: AstNode = changetype<AstNode>(pPtr);
      if (prop.kind == NK_PROP && prop.right != 0) {
        evalExpr(ctx, localsPtr, prop.right, tmpPtr);
        let addr: usize = memPtr + (prop.resolvedIdx as usize);
        if (prop.resolvedType == TY_U8) store<u8>(addr, tmp.i as u8);
        else if (prop.resolvedType == TY_F64) store<f64>(addr, tmp.f);
        else store<i32>(addr, tmp.i);
      }
      pPtr = prop.next;
    }
    out.i = memPtr as i32;
    out.isF64 = 0;
    return;
  }
  if (k == NK_ARRAY_LIT) {
    let size: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 4;
    let memPtr: usize = alloc(size);
    let tmpPtr: usize = alloc(24);
    let tmp: Val = changetype<Val>(tmpPtr);
    let elemPtr: usize = node.firstChild;
    let off: i32 = 0;
    while (elemPtr != 0) {
      let elem: AstNode = changetype<AstNode>(elemPtr);
      evalExpr(ctx, localsPtr, elemPtr, tmpPtr);
      let addr: usize = memPtr + (off as usize);
      if (elem.resolvedType == TY_F64) {
        store<f64>(addr, tmp.f);
        off += 8;
      } else {
        store<i32>(addr, tmp.i);
        off += 4;
      }
      elemPtr = elem.next;
    }
    out.i = memPtr as i32;
    out.isF64 = 0;
    return;
  }
  if (k == NK_MEMBER) {
    let objPtr: usize = alloc(24);
    evalExpr(ctx, localsPtr, node.left, objPtr);
    let addr: usize = (changetype<Val>(objPtr).i as usize) + (node.resolvedIdx as usize);
    if (node.resolvedType == TY_U8) {
      out.i = load<u8>(addr) as i32;
      out.isF64 = 0;
    } else if (node.resolvedType == TY_F64) {
      out.f = load<f64>(addr);
      out.isF64 = 1;
    } else {
      out.i = load<i32>(addr);
      out.isF64 = 0;
    }
    return;
  }
  if (k == NK_INDEX) {
    let ap: usize = alloc(24);
    let ip: usize = alloc(24);
    evalExpr(ctx, localsPtr, node.left, ap);
    evalExpr(ctx, localsPtr, node.right, ip);
    let elemSize: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 4;
    let addr: usize = (changetype<Val>(ap).i as usize) + ((changetype<Val>(ip).i * elemSize) as usize);
    if (node.resolvedType == TY_U8) { out.i = load<u8>(addr) as i32; out.isF64 = 0; }
    else if (node.resolvedType == TY_F64) { out.f = load<f64>(addr); out.isF64 = 1; }
    else { out.i = load<i32>(addr); out.isF64 = 0; }
    return;
  }
  if (k == NK_ASSIGN) {
    let lhs: AstNode = changetype<AstNode>(node.left);
    let rvPtr: usize = alloc(24);
    let rv: Val = changetype<Val>(rvPtr);
    evalExpr(ctx, localsPtr, node.right, rvPtr);

    if (lhs.kind == NK_IDENT) {
      let sp: usize = lhs.resolvedIdx >= 0
        ? slotPtr(localsPtr, lhs.resolvedIdx)
        : slotPtr(ctx.globalsPtr, -(lhs.resolvedIdx + 1));
      let sv: Val = changetype<Val>(sp);
      if (node.op == TK_PLUSEQ) {
        if (lhs.resolvedType == TY_F64) sv.f = sv.f + rv.f;
        else sv.i = sv.i + rv.i;
      } else if (node.op == TK_MINUSEQ) {
        if (lhs.resolvedType == TY_F64) sv.f = sv.f - rv.f;
        else sv.i = sv.i - rv.i;
      } else {
        sv.i = rv.i;
        sv.f = rv.f;
        sv.isF64 = rv.isF64;
      }
      out.i = sv.i;
      out.f = sv.f;
      out.isF64 = sv.isF64;
    } else if (lhs.kind == NK_MEMBER) {
      let objPtr: usize = alloc(24);
      evalExpr(ctx, localsPtr, lhs.left, objPtr);
      let addr: usize = (changetype<Val>(objPtr).i as usize) + (lhs.resolvedIdx as usize);
      if (lhs.resolvedType == TY_U8) store<u8>(addr, rv.i as u8);
      else if (lhs.resolvedType == TY_F64) store<f64>(addr, rv.f);
      else if (lhs.resolvedType == TY_F32) store<f32>(addr, rv.f as f32);
      else store<i32>(addr, rv.i);
      out.i = rv.i;
      out.f = rv.f;
      out.isF64 = rv.isF64;
    } else if (lhs.kind == NK_INDEX) {
      let ap: usize = alloc(24);
      let ip: usize = alloc(24);
      evalExpr(ctx, localsPtr, lhs.left, ap);
      evalExpr(ctx, localsPtr, lhs.right, ip);
      let elemSize: i32 = lhs.resolvedIdx > 0 ? lhs.resolvedIdx : 4;
      let addr: usize = (changetype<Val>(ap).i as usize) + ((changetype<Val>(ip).i * elemSize) as usize);
      if (lhs.resolvedType == TY_U8) store<u8>(addr, rv.i as u8);
      else if (lhs.resolvedType == TY_F64) store<f64>(addr, rv.f);
      else if (lhs.resolvedType == TY_F32) store<f32>(addr, rv.f as f32);
      else store<i32>(addr, rv.i);
      out.i = rv.i;
      out.f = rv.f;
      out.isF64 = rv.isF64;
    } else if (lhs.kind == NK_UNARY && lhs.op == TK_STAR) {
      let ap: usize = alloc(24);
      evalExpr(ctx, localsPtr, lhs.left, ap);
      let addr: usize = changetype<Val>(ap).i as usize;
      if (lhs.resolvedType == TY_U8) store<u8>(addr, rv.i as u8);
      else if (lhs.resolvedType == TY_F64) store<f64>(addr, rv.f);
      else if (lhs.resolvedType == TY_F32) store<f32>(addr, rv.f as f32);
      else store<i32>(addr, rv.i);
      out.i = rv.i;
      out.f = rv.f;
      out.isF64 = rv.isF64;
    }
    return;
  }
  if (k == NK_CALL) {
    // Builtins
    if (node.resolvedIdx == -2) {
      let ap: usize = alloc(24);
      evalExpr(ctx, localsPtr, node.firstChild, ap);
      let addr: usize = changetype<Val>(ap).i as usize;
      if (node.resolvedType == TY_U8) { out.i = load<u8>(addr) as i32; out.isF64 = 0; }
      else if (node.resolvedType == TY_F64) { out.f = load<f64>(addr); out.isF64 = 1; }
      else { out.i = load<i32>(addr); out.isF64 = 0; }
      return;
    }
    if (node.resolvedIdx == -3) {
      let ap0: usize = alloc(24);
      let ap1: usize = alloc(24);
      evalExpr(ctx, localsPtr, node.firstChild, ap0);
      evalExpr(ctx, localsPtr, changetype<AstNode>(node.firstChild).next, ap1);
      let addr: usize = changetype<Val>(ap0).i as usize;
      let storeTy: i32 = node.extra != 0 ? changetype<AstNode>(node.extra).resolvedType : 1;
      if (storeTy == TY_U8) store<u8>(addr, changetype<Val>(ap1).i as u8);
      else if (storeTy == TY_F64) store<f64>(addr, changetype<Val>(ap1).f);
      else store<i32>(addr, changetype<Val>(ap1).i);
      return;
    }
    if (node.resolvedIdx == -4) {
      evalExpr(ctx, localsPtr, node.firstChild, outPtr);
      return;
    }
    if (node.resolvedIdx == -76) {
      out.i = node.intVal;
      out.isF64 = 0;
      return;
    }
    if (node.resolvedIdx == -55) {
      let ap0: usize = alloc(24);
      evalExpr(ctx, localsPtr, node.firstChild, ap0);
      let fnIdx: i32 = changetype<Val>(ap0).i;
      let fnPtrI: usize = findFnByWasmIdx(ctx.progPtr, fnIdx);
      if (fnPtrI == 0) return;
      let fnNodeI: AstNode = changetype<AstNode>(fnPtrI);
      let frameSizeI: i32 = fnNodeI.intVal > 0 ? fnNodeI.intVal * 24 : 24;
      let calleeLocalsI: usize = alloc(frameSizeI);
      if (changetype<AstNode>(node.firstChild).next != 0) {
        evalExpr(ctx, localsPtr, changetype<AstNode>(node.firstChild).next, slotPtr(calleeLocalsI, 0));
      }
      let savedCfI: i32 = ctx.cf;
      ctx.cf = CF_NONE;
      evalStmt(ctx, calleeLocalsI, fnNodeI.right);
      if (ctx.cf == CF_RETURN) {
        out.i = ctx.retI;
        out.f = ctx.retF;
        out.isF64 = fnNodeI.resolvedType == TY_F64 ? 1 : 0;
      } else {
        out.i = 0; out.f = 0.0; out.isF64 = 0;
      }
      ctx.cf = savedCfI;
      return;
    }

    let fnPtr: usize = findFnByWasmIdx(ctx.progPtr, node.resolvedIdx);
    if (fnPtr == 0) return;
    let fnNode: AstNode = changetype<AstNode>(fnPtr);

    // Host import dispatch
    if ((fnNode.op & 2) != 0) {
      if (isHostPrint(fnNode.namePtr, fnNode.nameLen)) {
        let a0: usize = alloc(24);
        let a1: usize = alloc(24);
        evalExpr(ctx, localsPtr, node.firstChild, a0);
        evalExpr(ctx, localsPtr, changetype<AstNode>(node.firstChild).next, a1);
        host_print(changetype<Val>(a0).i as usize, changetype<Val>(a1).i);
      }
      return;
    }

    // Allocate callee frame
    let frameSize: i32 = fnNode.intVal > 0 ? fnNode.intVal * 24 : 24;
    let calleeLocals: usize = alloc(frameSize);
    let arg: usize = node.firstChild;
    let idx: i32 = 0;
    while (arg != 0) {
      evalExpr(ctx, localsPtr, arg, slotPtr(calleeLocals, idx));
      idx += 1;
      arg = changetype<AstNode>(arg).next;
    }

    let savedCf: i32 = ctx.cf;
    ctx.cf = CF_NONE;
    evalStmt(ctx, calleeLocals, fnNode.right);
    if (ctx.cf == CF_RETURN) {
      out.i = ctx.retI;
      out.f = ctx.retF;
      out.isF64 = fnNode.resolvedType == TY_F64 ? 1 : 0;
    } else {
      out.i = 0; out.f = 0.0; out.isF64 = 0;
    }
    ctx.cf = savedCf;
    return;
  }
}

function evalStmt(ctx: InterpCtx, localsPtr: usize, stmtPtr: usize): void {
  if (stmtPtr == 0 || ctx.cf != CF_NONE) return;
  let node: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = node.kind;

  if (k == NK_BLOCK) {
    let cur: usize = node.firstChild;
    while (true) {
      while (cur != 0 && ctx.cf == CF_NONE) {
        evalStmt(ctx, localsPtr, cur);
        cur = changetype<AstNode>(cur).next;
      }
      if (ctx.cf == CF_JUMP) {
        ctx.cf = CF_NONE;
        let seek: usize = node.firstChild;
        let found: usize = 0;
        while (seek != 0) {
          let sn: AstNode = changetype<AstNode>(seek);
          if (sn.kind == NK_LABEL && sn.resolvedIdx == ctx.jumpTarget) {
            found = sn.next;
            break;
          }
          seek = sn.next;
        }
        cur = found;
        continue;
      }
      break;
    }
    return;
  }
  if (k == NK_LET) {
    if (node.right != 0) {
      evalExpr(ctx, localsPtr, node.right, slotPtr(localsPtr, node.resolvedIdx));
    }
    return;
  }
  if (k == NK_EXPR_STMT) {
    if (node.left != 0) {
      let tmp: usize = alloc(24);
      evalExpr(ctx, localsPtr, node.left, tmp);
    }
    return;
  }
  if (k == NK_RETURN) {
    if (node.left != 0) {
      let rv: usize = alloc(24);
      evalExpr(ctx, localsPtr, node.left, rv);
      ctx.retI = changetype<Val>(rv).i;
      ctx.retF = changetype<Val>(rv).f;
    } else {
      ctx.retI = 0;
      ctx.retF = 0.0;
    }
    ctx.cf = CF_RETURN;
    return;
  }
  if (k == NK_BREAK) {
    ctx.cf = CF_BREAK;
    return;
  }
  if (k == NK_CONTINUE) {
    ctx.cf = CF_CONTINUE;
    return;
  }
  if (k == NK_LABEL) {
    return;
  }
  if (k == NK_JUMP) {
    let takeThen: bool = true;
    if (node.left != 0) {
      let cv: usize = alloc(24);
      evalExpr(ctx, localsPtr, node.left, cv);
      takeThen = changetype<Val>(cv).i != 0;
    }
    let argHead: usize = takeThen ? node.firstChild : (node.right != 0 ? changetype<AstNode>(node.right).firstChild : 0);
    let tgtLabel: usize = takeThen ? node.extra : node.typeNode;
    if (argHead != 0 && tgtLabel != 0) {
      let tmpBuf: usize = alloc(384);
      let argPtr: usize = argHead;
      let cnt: i32 = 0;
      while (argPtr != 0) {
        evalExpr(ctx, localsPtr, argPtr, slotPtr(tmpBuf, cnt));
        cnt += 1;
        argPtr = changetype<AstNode>(argPtr).next;
      }
      let pPtr: usize = changetype<AstNode>(tgtLabel).firstChild;
      let idx: i32 = 0;
      while (idx < cnt && pPtr != 0) {
        let dst: Val = changetype<Val>(slotPtr(localsPtr, changetype<AstNode>(pPtr).resolvedIdx));
        let src: Val = changetype<Val>(slotPtr(tmpBuf, idx));
        dst.i = src.i;
        dst.f = src.f;
        dst.isF64 = src.isF64;
        idx += 1;
        pPtr = changetype<AstNode>(pPtr).next;
      }
    }
    ctx.jumpTarget = takeThen ? node.resolvedIdx : node.intVal;
    ctx.cf = CF_JUMP;
    return;
  }
  if (k == NK_IF) {
    let cv: usize = alloc(24);
    evalExpr(ctx, localsPtr, node.left, cv);
    if (changetype<Val>(cv).i != 0) {
      evalStmt(ctx, localsPtr, node.right);
    } else if (node.extra != 0) {
      evalStmt(ctx, localsPtr, node.extra);
    }
    return;
  }
  if (k == NK_WHILE) {
    let cv: usize = alloc(24);
    while (true) {
      evalExpr(ctx, localsPtr, node.left, cv);
      if (changetype<Val>(cv).i == 0) break;
      evalStmt(ctx, localsPtr, node.right);
      if (ctx.cf == CF_BREAK) {
        ctx.cf = CF_NONE;
        break;
      }
      if (ctx.cf == CF_CONTINUE) {
        ctx.cf = CF_NONE;
        continue;
      }
      if (ctx.cf == CF_RETURN) {
        break;
      }
    }
    return;
  }
  if (k == NK_FOR) {
    if (node.extra != 0) evalStmt(ctx, localsPtr, node.extra);
    let cv: usize = alloc(24);
    let sv: usize = alloc(24);
    while (true) {
      if (node.left != 0) {
        evalExpr(ctx, localsPtr, node.left, cv);
        if (changetype<Val>(cv).i == 0) break;
      }
      if (node.firstChild != 0) evalStmt(ctx, localsPtr, node.firstChild);
      if (ctx.cf == CF_BREAK) {
        ctx.cf = CF_NONE;
        break;
      }
      if (ctx.cf == CF_RETURN) {
        break;
      }
      if (ctx.cf == CF_CONTINUE) {
        ctx.cf = CF_NONE;
      }
      if (node.right != 0) {
        evalExpr(ctx, localsPtr, node.right, sv);
      }
    }
    return;
  }
}

export fn main(): i32 {
  arenaInit(32);
  if (host_arg_count() < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let progPtr: usize = loadEntryProgramGlr(inPath, inLen);
  elaborateProgram(progPtr);
  macroExpandProgram(progPtr);
  checkProgram(progPtr);
  constFoldProgram(progPtr);

  let mainPtr: usize = findMainFn(progPtr);
  if (mainPtr == 0) return 0;

  let ctxPtr: usize = alloc(32);
  let ctx: InterpCtx = changetype<InterpCtx>(ctxPtr);
  ctx.progPtr = progPtr;
  ctx.globalsPtr = alloc(1024);

  // Initialize globals
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_GLOBAL_LET && d.right != 0) {
      evalExpr(ctx, ctx.globalsPtr, d.right, slotPtr(ctx.globalsPtr, d.resolvedIdx));
    }
    cur = d.next;
  }

  let mainNode: AstNode = changetype<AstNode>(mainPtr);
  let locals: usize = alloc(mainNode.intVal > 0 ? mainNode.intVal * 24 : 24);
  evalStmt(ctx, locals, mainNode.right);
  return ctx.retI;
}
