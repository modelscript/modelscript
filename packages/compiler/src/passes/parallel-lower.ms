// SPDX-License-Identifier: AGPL-3.0-or-later
// Parallel lowering pass: validates @parallel functions, marks target `for` loops,
// and outlines eligible `@parallel` `for` loops into `__ms_par_worker_<k>(lo: i32, hi: i32, ctx: usize): i32`.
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
  NK_DEFER,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_LET,
  NK_MEMBER,
  NK_PARAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STR,
  NK_TERNARY,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
  appendChild,
  newNode,
} from "../../stage0/ast";
import {
  CheckContext,
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I32,
  TY_I64,
  TY_U32,
  TY_U8,
  TY_USIZE,
  TY_VOID,
} from "../../stage0/checker";
import { TK_EQ, TK_LT, TK_NEQ, TK_PLUS } from "../../stage0/lexer";

export const PARALLEL_FN_FLAG: i32 = 32;
export const PARALLEL_LOOP_FLAG: i32 = 1;

struct OutlinedLoopEntry {
  loopPtr: usize;
  workerFnPtr: usize;
  next: usize;
}

struct ParVarEntry {
  origIdx: i32;
  namePtr: usize;
  nameLen: i32;
  newIdx: i32;
  typeId: i32;
  typeNode: usize;
  isCaptured: i32;
  capSlot: i32;
  next: usize;
}

struct ParOutlineCtx {
  progPtr: usize;
  varHead: usize;
  varTail: usize;
  localTypesPtr: usize;
  nextLocal: i32;
  capCount: i32;
}

let gOutlinedHead: usize = 0;
let gOutlinedCount: i32 = 0;

export function parallelOutlinedCount(): i32 {
  return gOutlinedCount;
}

export function parallelOutlinedFn(loopPtr: usize): usize {
  if (loopPtr == 0) return 0;
  let cur: usize = gOutlinedHead;
  while (cur != 0) {
    let e: OutlinedLoopEntry = changetype<OutlinedLoopEntry>(cur);
    if (e.loopPtr == loopPtr) return e.workerFnPtr;
    cur = e.next;
  }
  return 0;
}

@unsafe
function recordOutlinedLoop(loopPtr: usize, workerFnPtr: usize): void {
  let ep: usize = alloc(sizeof(OutlinedLoopEntry));
  let e: OutlinedLoopEntry = changetype<OutlinedLoopEntry>(ep);
  e.loopPtr = loopPtr;
  e.workerFnPtr = workerFnPtr;
  e.next = gOutlinedHead;
  gOutlinedHead = ep;
  gOutlinedCount += 1;
}

export function isParallelFn(fnPtr: usize): bool {
  if (fnPtr == 0) return false;
  let decl: AstNode = changetype<AstNode>(fnPtr);
  if (decl.kind != NK_FN) return false;
  if ((decl.op & PARALLEL_FN_FLAG) != 0) return true;
  let annPtr: usize = decl.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = changetype<AstNode>(annPtr);
    if (
      ann.kind == NK_ANNOTATION &&
      ann.namePtr != 0 &&
      sliceEq(ann.namePtr, ann.nameLen, "parallel" as usize, 8)
    ) {
      return true;
    }
    annPtr = ann.next;
  }
  return false;
}

function isLoopParallelAnnotated(n: AstNode): bool {
  let annPtr: usize = n.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = changetype<AstNode>(annPtr);
    if (
      ann.kind == NK_ANNOTATION &&
      ann.namePtr != 0 &&
      sliceEq(ann.namePtr, ann.nameLen, "parallel" as usize, 8)
    ) {
      return true;
    }
    annPtr = ann.next;
  }
  return false;
}

export function isParallelLoop(loopPtr: usize): bool {
  if (loopPtr == 0) return false;
  let n: AstNode = changetype<AstNode>(loopPtr);
  return n.kind == NK_FOR && (n.resolvedIdx & PARALLEL_LOOP_FLAG) != 0;
}

export function parallelFnChunkHint(fnPtr: usize): i32 {
  if (fnPtr == 0) return 0;
  let decl: AstNode = changetype<AstNode>(fnPtr);
  if (decl.kind != NK_FN) return 0;
  let annPtr: usize = decl.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = changetype<AstNode>(annPtr);
    if (
      ann.kind == NK_ANNOTATION &&
      ann.namePtr != 0 &&
      sliceEq(ann.namePtr, ann.nameLen, "parallel" as usize, 8)
    ) {
      return ann.intVal > 0 ? ann.intVal : 0;
    }
    annPtr = ann.next;
  }
  return 0;
}

function hasDisqualifyingExit(stmtPtr: usize, loopNestDepth: i32): bool {
  if (stmtPtr == 0) return false;
  let n: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = n.kind;
  if (k == NK_RETURN) return true;
  if (k == NK_BREAK && loopNestDepth == 0) return true;
  if (k == NK_BLOCK) {
    let cur: usize = n.firstChild;
    while (cur != 0) {
      if (hasDisqualifyingExit(cur, loopNestDepth)) return true;
      cur = changetype<AstNode>(cur).next;
    }
    return false;
  }
  if (k == NK_IF) {
    if (hasDisqualifyingExit(n.right, loopNestDepth)) return true;
    return hasDisqualifyingExit(n.extra, loopNestDepth);
  }
  if (k == NK_WHILE) {
    return hasDisqualifyingExit(n.right, loopNestDepth + 1);
  }
  if (k == NK_FOR) {
    return hasDisqualifyingExit(n.firstChild, loopNestDepth + 1);
  }
  if (k == NK_DEFER) {
    return hasDisqualifyingExit(n.left, loopNestDepth);
  }
  return false;
}

function annotateParallelLoopsInStmt(stmtPtr: usize, inParallelFn: bool): i32 {
  if (stmtPtr == 0) return 0;
  let n: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = n.kind;
  let count: i32 = 0;

  if (k == NK_BLOCK) {
    let cur: usize = n.firstChild;
    while (cur != 0) {
      count += annotateParallelLoopsInStmt(cur, inParallelFn);
      cur = changetype<AstNode>(cur).next;
    }
    return count;
  }
  if (k == NK_IF) {
    count += annotateParallelLoopsInStmt(n.right, inParallelFn);
    count += annotateParallelLoopsInStmt(n.extra, inParallelFn);
    return count;
  }
  if (k == NK_WHILE) {
    return annotateParallelLoopsInStmt(n.right, inParallelFn);
  }
  if (k == NK_FOR) {
    if (
      (inParallelFn || isLoopParallelAnnotated(n)) &&
      n.left != 0 &&
      n.firstChild != 0 &&
      !hasDisqualifyingExit(n.firstChild, 0)
    ) {
      n.resolvedIdx = n.resolvedIdx | PARALLEL_LOOP_FLAG;
      count += 1;
    }
    count += annotateParallelLoopsInStmt(n.firstChild, inParallelFn);
    return count;
  }
  if (k == NK_DEFER) {
    return annotateParallelLoopsInStmt(n.left, inParallelFn);
  }
  return 0;
}

function makeNamedTypeNode(ty: i32, origTypeNode: usize, line: i32, col: i32): usize {
  let tnPtr: usize = newNode(NK_TYPE_NAMED, line, col);
  let tn: AstNode = changetype<AstNode>(tnPtr);
  tn.resolvedType = ty;
  if (ty == TY_I32) {
    tn.namePtr = "i32" as usize;
    tn.nameLen = 3;
  } else if (ty == TY_I64) {
    tn.namePtr = "i64" as usize;
    tn.nameLen = 3;
  } else if (ty == TY_F32) {
    tn.namePtr = "f32" as usize;
    tn.nameLen = 3;
  } else if (ty == TY_F64) {
    tn.namePtr = "f64" as usize;
    tn.nameLen = 3;
  } else if (ty == TY_U8) {
    tn.namePtr = "u8" as usize;
    tn.nameLen = 2;
  } else if (ty == TY_U32) {
    tn.namePtr = "u32" as usize;
    tn.nameLen = 3;
  } else if (ty == TY_BOOL) {
    tn.namePtr = "bool" as usize;
    tn.nameLen = 4;
  } else if (ty == TY_USIZE) {
    tn.namePtr = "usize" as usize;
    tn.nameLen = 5;
  } else if (origTypeNode != 0) {
    let orig: AstNode = changetype<AstNode>(origTypeNode);
    tn.namePtr = orig.namePtr;
    tn.nameLen = orig.nameLen;
    if (orig.firstChild != 0) {
      let oc: AstNode = changetype<AstNode>(orig.firstChild);
      tn.firstChild = makeNamedTypeNode(oc.resolvedType, orig.firstChild, line, col);
    }
  } else {
    tn.namePtr = "usize" as usize;
    tn.nameLen = 5;
  }
  return tnPtr;
}

function inferTypeFromTypeNode(tnPtr: usize): i32 {
  if (tnPtr == 0) return TY_I32;
  let tn: AstNode = changetype<AstNode>(tnPtr);
  if (tn.resolvedType != 0) return tn.resolvedType;
  if (tn.namePtr == 0 || tn.nameLen <= 0) return TY_I32;
  if (sliceEq(tn.namePtr, tn.nameLen, "i32" as usize, 3)) return TY_I32;
  if (sliceEq(tn.namePtr, tn.nameLen, "i64" as usize, 3)) return TY_I64;
  if (sliceEq(tn.namePtr, tn.nameLen, "f32" as usize, 3)) return TY_F32;
  if (sliceEq(tn.namePtr, tn.nameLen, "f64" as usize, 3)) return TY_F64;
  if (sliceEq(tn.namePtr, tn.nameLen, "u8" as usize, 2)) return TY_U8;
  if (sliceEq(tn.namePtr, tn.nameLen, "u32" as usize, 3)) return TY_U32;
  if (sliceEq(tn.namePtr, tn.nameLen, "bool" as usize, 4)) return TY_BOOL;
  if (sliceEq(tn.namePtr, tn.nameLen, "usize" as usize, 5)) return TY_USIZE;
  if (sliceEq(tn.namePtr, tn.nameLen, "ptr" as usize, 3)) return TY_USIZE;
  return TY_I32;
}

@unsafe
function makeWorkerFnName(idx: i32, outLenPtr: usize): usize {
  let buf: usize = alloc(32);
  let pfx: usize = "__ms_par_worker_" as usize;
  for (let i: i32 = 0; i < 16; i++) {
    store<u8>(buf + (i as usize), load<u8>(pfx + (i as usize)));
  }
  let pos: i32 = 16;
  if (idx == 0) {
    store<u8>(buf + (pos as usize), 48);
    pos += 1;
  } else {
    let tmp: usize = alloc(12);
    let ti: i32 = 0;
    let v: i32 = idx;
    while (v > 0 && ti < 12) {
      store<u8>(tmp + (ti as usize), (48 + (v % 10)) as u8);
      ti += 1;
      v = v / 10;
    }
    while (ti > 0) {
      ti -= 1;
      store<u8>(buf + (pos as usize), load<u8>(tmp + (ti as usize)));
      pos += 1;
    }
  }
  store<u8>(buf + (pos as usize), 0);
  store<i32>(outLenPtr, pos);
  return buf;
}

function isProgramGlobalOrFn(progPtr: usize, namePtr: usize, nameLen: i32): bool {
  if (progPtr == 0 || namePtr == 0 || nameLen <= 0) return false;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if ((d.kind == NK_GLOBAL_LET || d.kind == NK_FN) && d.namePtr != 0 && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) {
      return true;
    }
    cur = d.next;
  }
  return false;
}

function findParVar(ctx: ParOutlineCtx, origIdx: i32, namePtr: usize, nameLen: i32): usize {
  let cur: usize = ctx.varHead;
  if (origIdx > 0) {
    while (cur != 0) {
      let v: ParVarEntry = changetype<ParVarEntry>(cur);
      if (v.origIdx == origIdx && namePtr != 0 && v.namePtr != 0 && sliceEq(v.namePtr, v.nameLen, namePtr, nameLen)) {
        return cur;
      }
      cur = v.next;
    }
  }
  if (namePtr != 0 && nameLen > 0) {
    cur = ctx.varHead;
    while (cur != 0) {
      let v: ParVarEntry = changetype<ParVarEntry>(cur);
      if (v.namePtr != 0 && sliceEq(v.namePtr, v.nameLen, namePtr, nameLen)) {
        return cur;
      }
      cur = v.next;
    }
  }
  return 0;
}

@unsafe
function addParVar(
  ctx: ParOutlineCtx,
  origIdx: i32,
  namePtr: usize,
  nameLen: i32,
  typeId: i32,
  typeNode: usize,
  isCaptured: i32
): usize {
  if (ctx.nextLocal >= 250) return 0;
  let newIdx: i32 = ctx.nextLocal;
  ctx.nextLocal += 1;
  store<i32>(ctx.localTypesPtr + ((newIdx * 4) as usize), typeId);
  let vp: usize = alloc(sizeof(ParVarEntry));
  let v: ParVarEntry = changetype<ParVarEntry>(vp);
  v.origIdx = origIdx;
  v.namePtr = namePtr;
  v.nameLen = nameLen;
  v.newIdx = newIdx;
  v.typeId = typeId;
  v.typeNode = typeNode;
  v.isCaptured = isCaptured;
  v.capSlot = isCaptured != 0 ? ctx.capCount : -1;
  if (isCaptured != 0) ctx.capCount += 1;
  v.next = 0;
  if (ctx.varHead == 0) {
    ctx.varHead = vp;
    ctx.varTail = vp;
  } else {
    changetype<ParVarEntry>(ctx.varTail).next = vp;
    ctx.varTail = vp;
  }
  return vp;
}

function preRegisterBodyLets(ctx: ParOutlineCtx, nodePtr: usize): void {
  if (nodePtr == 0) return;
  let n: AstNode = changetype<AstNode>(nodePtr);
  let k: i32 = n.kind;
  if (k == NK_LET) {
    let ty: i32 = n.resolvedType != 0 ? n.resolvedType : inferTypeFromTypeNode(n.typeNode);
    if (findParVar(ctx, n.resolvedIdx, n.namePtr, n.nameLen) == 0) {
      addParVar(ctx, n.resolvedIdx, n.namePtr, n.nameLen, ty, n.typeNode, 0);
    }
    return;
  }
  if (k == NK_BLOCK) {
    let c: usize = n.firstChild;
    while (c != 0) {
      preRegisterBodyLets(ctx, c);
      c = changetype<AstNode>(c).next;
    }
    return;
  }
  if (k == NK_IF) {
    preRegisterBodyLets(ctx, n.right);
    preRegisterBodyLets(ctx, n.extra);
    return;
  }
  if (k == NK_WHILE) {
    preRegisterBodyLets(ctx, n.right);
    return;
  }
  if (k == NK_FOR) {
    preRegisterBodyLets(ctx, n.extra);
    preRegisterBodyLets(ctx, n.firstChild);
    return;
  }
  if (k == NK_DEFER) {
    preRegisterBodyLets(ctx, n.left);
  }
}

@unsafe
function cloneAstNodeBase(srcPtr: usize): usize {
  let sz: i32 = sizeof(AstNode);
  let dstPtr: usize = alloc(sz);
  let i: i32 = 0;
  while (i < sz) {
    store<u8>(dstPtr + (i as usize), load<u8>(srcPtr + (i as usize)));
    i += 1;
  }
  let dst: AstNode = changetype<AstNode>(dstPtr);
  dst.left = 0;
  dst.right = 0;
  dst.extra = 0;
  dst.firstChild = 0;
  dst.next = 0;
  return dstPtr;
}

function cloneAndRemapExpr(ctx: ParOutlineCtx, exprPtr: usize): usize {
  if (exprPtr == 0) return 0;
  let src: AstNode = changetype<AstNode>(exprPtr);
  let k: i32 = src.kind;
  let dstPtr: usize = cloneAstNodeBase(exprPtr);
  let dst: AstNode = changetype<AstNode>(dstPtr);

  if (k == NK_INT || k == NK_FLOAT || k == NK_BOOL || k == NK_STR) {
    return dstPtr;
  }

  if (k == NK_IDENT) {
    if (src.resolvedIdx >= 0 && src.intVal == 0 && !isProgramGlobalOrFn(ctx.progPtr, src.namePtr, src.nameLen)) {
      let vp: usize = findParVar(ctx, src.resolvedIdx, src.namePtr, src.nameLen);
      if (vp == 0) {
        let ty: i32 = src.resolvedType != 0 ? src.resolvedType : TY_I32;
        vp = addParVar(ctx, src.resolvedIdx, src.namePtr, src.nameLen, ty, 0, 1);
      }
      if (vp != 0) {
        let v: ParVarEntry = changetype<ParVarEntry>(vp);
        dst.resolvedIdx = v.newIdx;
        dst.resolvedType = v.typeId;
      }
    }
    return dstPtr;
  }

  if (k == NK_CALL) {
    if (src.left != 0) {
      let cal: AstNode = changetype<AstNode>(src.left);
      if (cal.kind == NK_IDENT) {
        dst.left = cloneAstNodeBase(src.left);
      } else {
        dst.left = cloneAndRemapExpr(ctx, src.left);
      }
    }
    let isFnRefCall: bool = src.resolvedIdx == -28 || src.resolvedIdx == -76;
    let a: usize = src.firstChild;
    let ai: i32 = 0;
    while (a != 0) {
      let ca: usize = (isFnRefCall && ai == 0 && changetype<AstNode>(a).kind == NK_IDENT)
        ? cloneAstNodeBase(a)
        : cloneAndRemapExpr(ctx, a);
      appendChild(dstPtr, ca);
      ai += 1;
      a = changetype<AstNode>(a).next;
    }
    return dstPtr;
  }

  if (k == NK_RECORD_LIT) {
    if (src.left != 0) dst.left = cloneAstNodeBase(src.left);
    let ch: usize = src.firstChild;
    while (ch != 0) {
      let cn: AstNode = changetype<AstNode>(ch);
      let cch: usize = cloneAstNodeBase(ch);
      if (cn.kind == NK_PROP && cn.right != 0) {
        changetype<AstNode>(cch).right = cloneAndRemapExpr(ctx, cn.right);
      } else {
        cch = cloneAndRemapExpr(ctx, ch);
      }
      appendChild(dstPtr, cch);
      ch = cn.next;
    }
    return dstPtr;
  }

  if (k == NK_ARRAY_LIT) {
    let ch: usize = src.firstChild;
    while (ch != 0) {
      appendChild(dstPtr, cloneAndRemapExpr(ctx, ch));
      ch = changetype<AstNode>(ch).next;
    }
    return dstPtr;
  }

  if (src.left != 0) dst.left = cloneAndRemapExpr(ctx, src.left);
  if (src.right != 0) dst.right = cloneAndRemapExpr(ctx, src.right);
  if (src.extra != 0) dst.extra = cloneAndRemapExpr(ctx, src.extra);
  return dstPtr;
}

function cloneAndRemapStmt(ctx: ParOutlineCtx, stmtPtr: usize): usize {
  if (stmtPtr == 0) return 0;
  let src: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = src.kind;
  let dstPtr: usize = cloneAstNodeBase(stmtPtr);
  let dst: AstNode = changetype<AstNode>(dstPtr);

  if (k == NK_BLOCK) {
    let c: usize = src.firstChild;
    while (c != 0) {
      appendChild(dstPtr, cloneAndRemapStmt(ctx, c));
      c = changetype<AstNode>(c).next;
    }
    return dstPtr;
  }
  if (k == NK_LET) {
    let vp: usize = findParVar(ctx, src.resolvedIdx, src.namePtr, src.nameLen);
    if (vp != 0) {
      let v: ParVarEntry = changetype<ParVarEntry>(vp);
      dst.resolvedIdx = v.newIdx;
      dst.resolvedType = v.typeId;
    }
    if (src.right != 0) dst.right = cloneAndRemapExpr(ctx, src.right);
    return dstPtr;
  }
  if (k == NK_EXPR_STMT || k == NK_RETURN) {
    if (src.left != 0) dst.left = cloneAndRemapExpr(ctx, src.left);
    return dstPtr;
  }
  if (k == NK_IF) {
    if (src.left != 0) dst.left = cloneAndRemapExpr(ctx, src.left);
    if (src.right != 0) dst.right = cloneAndRemapStmt(ctx, src.right);
    if (src.extra != 0) dst.extra = cloneAndRemapStmt(ctx, src.extra);
    return dstPtr;
  }
  if (k == NK_WHILE) {
    if (src.left != 0) dst.left = cloneAndRemapExpr(ctx, src.left);
    if (src.right != 0) dst.right = cloneAndRemapStmt(ctx, src.right);
    return dstPtr;
  }
  if (k == NK_FOR) {
    dst.resolvedIdx = dst.resolvedIdx & ~PARALLEL_LOOP_FLAG;
    if (src.extra != 0) dst.extra = cloneAndRemapStmt(ctx, src.extra);
    if (src.left != 0) dst.left = cloneAndRemapExpr(ctx, src.left);
    if (src.right != 0) dst.right = cloneAndRemapExpr(ctx, src.right);
    if (src.firstChild != 0) dst.firstChild = cloneAndRemapStmt(ctx, src.firstChild);
    return dstPtr;
  }
  if (k == NK_DEFER) {
    if (src.left != 0) dst.left = cloneAndRemapStmt(ctx, src.left);
    return dstPtr;
  }
  return dstPtr;
}

function makeParamNode(namePtr: usize, nameLen: i32, ty: i32, idx: i32, line: i32, col: i32): usize {
  let pPtr: usize = newNode(NK_PARAM, line, col);
  let p: AstNode = changetype<AstNode>(pPtr);
  p.namePtr = namePtr;
  p.nameLen = nameLen;
  p.typeNode = makeNamedTypeNode(ty, 0, line, col);
  p.resolvedType = ty;
  p.resolvedIdx = idx;
  return pPtr;
}

function makeLocalIdent(namePtr: usize, nameLen: i32, idx: i32, ty: i32, line: i32, col: i32): usize {
  let idPtr: usize = newNode(NK_IDENT, line, col);
  let id: AstNode = changetype<AstNode>(idPtr);
  id.namePtr = namePtr;
  id.nameLen = nameLen;
  id.resolvedIdx = idx;
  id.resolvedType = ty;
  return idPtr;
}

function makeIntLit(val: i32, ty: i32, line: i32, col: i32): usize {
  let nPtr: usize = newNode(NK_INT, line, col);
  let n: AstNode = changetype<AstNode>(nPtr);
  n.intVal = val;
  n.resolvedType = ty;
  return nPtr;
}

function makeZeroLit(ty: i32, line: i32, col: i32): usize {
  if (ty == TY_F64 || ty == TY_F32) {
    let fPtr: usize = newNode(NK_FLOAT, line, col);
    let f: AstNode = changetype<AstNode>(fPtr);
    f.floatVal = 0.0;
    f.resolvedType = ty;
    return fPtr;
  }
  return makeIntLit(0, TY_I32, line, col);
}

function makeBinExpr(op: i32, leftPtr: usize, rightPtr: usize, opTy: i32, resTy: i32, line: i32, col: i32): usize {
  let bPtr: usize = newNode(NK_BINARY, line, col);
  let b: AstNode = changetype<AstNode>(bPtr);
  b.op = op;
  b.left = leftPtr;
  b.right = rightPtr;
  b.intVal = opTy;
  b.resolvedType = resTy;
  return bPtr;
}

function nextProgramWasmIdx(progPtr: usize): i32 {
  let cnt: i32 = 0;
  let maxIdx: i32 = -1;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN) {
      cnt += 1;
      if (d.resolvedIdx > maxIdx) maxIdx = d.resolvedIdx;
    }
    cur = d.next;
  }
  return maxIdx >= cnt ? maxIdx + 1 : cnt;
}

@unsafe
function outlineParallelLoop(progPtr: usize, loopPtr: usize): usize {
  if (progPtr == 0 || loopPtr == 0) return 0;
  let loopNode: AstNode = changetype<AstNode>(loopPtr);
  if (loopNode.kind != NK_FOR) return 0;

  let line: i32 = loopNode.line > 0 ? loopNode.line : 1;
  let col: i32 = loopNode.col > 0 ? loopNode.col : 1;

  let nameLenPtr: usize = alloc(4);
  let fnNamePtr: usize = makeWorkerFnName(gOutlinedCount, nameLenPtr);
  let fnNameLen: i32 = load<i32>(nameLenPtr);
  let wasmIdx: i32 = nextProgramWasmIdx(progPtr);

  let fnPtr: usize = newNode(NK_FN, line, col);
  let fnNode: AstNode = changetype<AstNode>(fnPtr);
  fnNode.namePtr = fnNamePtr;
  fnNode.nameLen = fnNameLen;
  fnNode.op = 0;
  fnNode.extra = makeNamedTypeNode(TY_I32, 0, line, col);
  fnNode.resolvedType = TY_I32;
  fnNode.resolvedIdx = wasmIdx;
  fnNode.extLen = 0;

  appendChild(fnPtr, makeParamNode("lo" as usize, 2, TY_I32, 0, line, col));
  appendChild(fnPtr, makeParamNode("hi" as usize, 2, TY_I32, 1, line, col));
  appendChild(fnPtr, makeParamNode("ctx" as usize, 3, TY_USIZE, 2, line, col));

  let localTypesPtr: usize = alloc(1024);
  store<i32>(localTypesPtr + 0, TY_I32);
  store<i32>(localTypesPtr + 4, TY_I32);
  store<i32>(localTypesPtr + 8, TY_USIZE);

  let ctxPtr: usize = alloc(sizeof(ParOutlineCtx));
  let ctx: ParOutlineCtx = changetype<ParOutlineCtx>(ctxPtr);
  ctx.progPtr = progPtr;
  ctx.varHead = 0;
  ctx.varTail = 0;
  ctx.localTypesPtr = localTypesPtr;
  ctx.nextLocal = 3;
  ctx.capCount = 0;

  // Extract induction variable from loopNode.extra
  let ivPtr: usize = "_i" as usize;
  let ivLen: i32 = 2;
  let ivOldIdx: i32 = -999;
  let ivType: i32 = TY_I32;
  let ivTypeNode: usize = 0;
  if (loopNode.extra != 0) {
    let initPtr: usize = loopNode.extra;
    if (changetype<AstNode>(initPtr).kind == NK_BLOCK && changetype<AstNode>(initPtr).firstChild != 0) {
      initPtr = changetype<AstNode>(initPtr).firstChild;
    }
    let initNode: AstNode = changetype<AstNode>(initPtr);
    if (initNode.kind == NK_LET && initNode.namePtr != 0 && initNode.nameLen > 0) {
      ivPtr = initNode.namePtr;
      ivLen = initNode.nameLen;
      ivOldIdx = initNode.resolvedIdx;
      ivType = initNode.resolvedType != 0 ? initNode.resolvedType : inferTypeFromTypeNode(initNode.typeNode);
      ivTypeNode = initNode.typeNode;
    } else if (initNode.kind == NK_EXPR_STMT && initNode.left != 0) {
      let asgn: AstNode = changetype<AstNode>(initNode.left);
      if (asgn.kind == NK_ASSIGN && asgn.left != 0 && changetype<AstNode>(asgn.left).kind == NK_IDENT) {
        let lhs: AstNode = changetype<AstNode>(asgn.left);
        ivPtr = lhs.namePtr;
        ivLen = lhs.nameLen;
        ivOldIdx = lhs.resolvedIdx;
        ivType = lhs.resolvedType != 0 ? lhs.resolvedType : TY_I32;
      }
    }
  }

  let ivVarPtr: usize = addParVar(ctx, ivOldIdx, ivPtr, ivLen, ivType, ivTypeNode, 0);
  let ivNewIdx: i32 = ivVarPtr != 0 ? changetype<ParVarEntry>(ivVarPtr).newIdx : 3;

  // Pre-register any local `let` declarations inside the loop body before cloning
  preRegisterBodyLets(ctx, loopNode.firstChild);

  // Clone and remap loop body and step expression
  let clonedBody: usize = cloneAndRemapStmt(ctx, loopNode.firstChild);
  if (clonedBody == 0) {
    clonedBody = newNode(NK_BLOCK, line, col);
  } else if (changetype<AstNode>(clonedBody).kind != NK_BLOCK) {
    let wrap: usize = newNode(NK_BLOCK, line, col);
    appendChild(wrap, clonedBody);
    clonedBody = wrap;
  }

  let clonedStep: usize = 0;
  if (loopNode.right != 0) {
    clonedStep = cloneAndRemapExpr(ctx, loopNode.right);
  } else {
    let stepAsgn: usize = newNode(NK_ASSIGN, line, col);
    let sa: AstNode = changetype<AstNode>(stepAsgn);
    sa.op = TK_EQ;
    sa.left = makeLocalIdent(ivPtr, ivLen, ivNewIdx, ivType, line, col);
    sa.right = makeBinExpr(
      TK_PLUS,
      makeLocalIdent(ivPtr, ivLen, ivNewIdx, ivType, line, col),
      makeIntLit(1, TY_I32, line, col),
      ivType,
      ivType,
      line,
      col
    );
    sa.resolvedType = ivType;
    clonedStep = stepAsgn;
  }

  // Assemble worker function body:
  // 1. Captured variable initializations + conditional loads from `ctx`
  let bodyBlk: usize = newNode(NK_BLOCK, line, col);
  let loadBlk: usize = ctx.capCount > 0 ? newNode(NK_BLOCK, line, col) : 0;
  let vCur: usize = ctx.varHead;
  while (vCur != 0) {
    let ve: ParVarEntry = changetype<ParVarEntry>(vCur);
    if (ve.isCaptured != 0) {
      let letCapPtr: usize = newNode(NK_LET, line, col);
      let lc: AstNode = changetype<AstNode>(letCapPtr);
      lc.namePtr = ve.namePtr;
      lc.nameLen = ve.nameLen;
      lc.typeNode = makeNamedTypeNode(ve.typeId, ve.typeNode, line, col);
      lc.right = makeZeroLit(ve.typeId, line, col);
      lc.resolvedIdx = ve.newIdx;
      lc.resolvedType = ve.typeId;
      appendChild(bodyBlk, letCapPtr);

      // `cap = load<T>(ctx + slot * 8);`
      let offBytes: i32 = ve.capSlot * 8;
      let ptrExpr: usize = offBytes == 0
        ? makeLocalIdent("ctx" as usize, 3, 2, TY_USIZE, line, col)
        : makeBinExpr(
            TK_PLUS,
            makeLocalIdent("ctx" as usize, 3, 2, TY_USIZE, line, col),
            makeIntLit(offBytes, TY_I32, line, col),
            TY_USIZE,
            TY_USIZE,
            line,
            col
          );
      let callPtr: usize = newNode(NK_CALL, line, col);
      let cn: AstNode = changetype<AstNode>(callPtr);
      let loadId: usize = newNode(NK_IDENT, line, col);
      changetype<AstNode>(loadId).namePtr = "load" as usize;
      changetype<AstNode>(loadId).nameLen = 4;
      cn.left = loadId;
      cn.firstChild = ptrExpr;
      cn.extra = makeNamedTypeNode(ve.typeId, ve.typeNode, line, col);
      cn.resolvedIdx = -2;
      cn.resolvedType = ve.typeId;

      let asgnPtr: usize = newNode(NK_ASSIGN, line, col);
      let an: AstNode = changetype<AstNode>(asgnPtr);
      an.op = TK_EQ;
      an.left = makeLocalIdent(ve.namePtr, ve.nameLen, ve.newIdx, ve.typeId, line, col);
      an.right = callPtr;
      an.resolvedType = ve.typeId;

      let esPtr: usize = newNode(NK_EXPR_STMT, line, col);
      changetype<AstNode>(esPtr).left = asgnPtr;
      appendChild(loadBlk, esPtr);
    }
    vCur = ve.next;
  }

  if (loadBlk != 0) {
    let guardPtr: usize = newNode(NK_IF, line, col);
    let gn: AstNode = changetype<AstNode>(guardPtr);
    gn.left = makeBinExpr(
      TK_NEQ,
      makeLocalIdent("ctx" as usize, 3, 2, TY_USIZE, line, col),
      makeIntLit(0, TY_USIZE, line, col),
      TY_USIZE,
      TY_BOOL,
      line,
      col
    );
    gn.right = loadBlk;
    appendChild(bodyBlk, guardPtr);
  }

  // 2. Range loop `for (let <iv>: i32 = lo; <iv> < hi; <step>) { <clonedBody> }`
  let initLetPtr: usize = newNode(NK_LET, line, col);
  let il: AstNode = changetype<AstNode>(initLetPtr);
  il.namePtr = ivPtr;
  il.nameLen = ivLen;
  il.typeNode = makeNamedTypeNode(ivType, ivTypeNode, line, col);
  il.right = makeLocalIdent("lo" as usize, 2, 0, TY_I32, line, col);
  il.resolvedIdx = ivNewIdx;
  il.resolvedType = ivType;

  let condExpr: usize = makeBinExpr(
    TK_LT,
    makeLocalIdent(ivPtr, ivLen, ivNewIdx, ivType, line, col),
    makeLocalIdent("hi" as usize, 2, 1, TY_I32, line, col),
    TY_I32,
    TY_BOOL,
    line,
    col
  );

  let rangeForPtr: usize = newNode(NK_FOR, line, col);
  let rf: AstNode = changetype<AstNode>(rangeForPtr);
  rf.extra = initLetPtr;
  rf.left = condExpr;
  rf.right = clonedStep;
  rf.firstChild = clonedBody;
  appendChild(bodyBlk, rangeForPtr);

  // 3. `return 0;`
  let retPtr: usize = newNode(NK_RETURN, line, col);
  let rn: AstNode = changetype<AstNode>(retPtr);
  rn.left = makeIntLit(0, TY_I32, line, col);
  rn.resolvedType = TY_I32;
  appendChild(bodyBlk, retPtr);

  fnNode.right = bodyBlk;
  fnNode.intVal = ctx.nextLocal;
  fnNode.extPtr = localTypesPtr;

  appendChild(progPtr, fnPtr);
  let prog: AstNode = changetype<AstNode>(progPtr);
  if (prog.extra != 0) {
    let chkCtx: CheckContext = changetype<CheckContext>(prog.extra);
    chkCtx.defFnCount += 1;
  }

  recordOutlinedLoop(loopPtr, fnPtr);
  return fnPtr;
}

function outlineMarkedLoopsInStmt(progPtr: usize, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let n: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = n.kind;
  if (k == NK_BLOCK) {
    let cur: usize = n.firstChild;
    while (cur != 0) {
      outlineMarkedLoopsInStmt(progPtr, cur);
      cur = changetype<AstNode>(cur).next;
    }
    return;
  }
  if (k == NK_IF) {
    outlineMarkedLoopsInStmt(progPtr, n.right);
    outlineMarkedLoopsInStmt(progPtr, n.extra);
    return;
  }
  if (k == NK_WHILE) {
    outlineMarkedLoopsInStmt(progPtr, n.right);
    return;
  }
  if (k == NK_FOR) {
    if (isParallelLoop(stmtPtr)) {
      outlineParallelLoop(progPtr, stmtPtr);
    }
    outlineMarkedLoopsInStmt(progPtr, n.firstChild);
    return;
  }
  if (k == NK_DEFER) {
    outlineMarkedLoopsInStmt(progPtr, n.left);
  }
}

export function parallelLowerFn(fnPtr: usize): i32 {
  if (!isParallelFn(fnPtr)) return 0;
  let decl: AstNode = changetype<AstNode>(fnPtr);
  decl.op = decl.op | PARALLEL_FN_FLAG;
  if ((decl.op & 2) != 0 || decl.right == 0) return 0;
  return annotateParallelLoopsInStmt(decl.right, true);
}

@unsafe
export function parallelLowerProgram(progPtr: usize): i32 {
  gOutlinedHead = 0;
  gOutlinedCount = 0;
  if (progPtr == 0) return 0;
  let parallelFns: i32 = 0;

  let lastOrig: usize = 0;
  let scan: usize = changetype<AstNode>(progPtr).firstChild;
  while (scan != 0) {
    lastOrig = scan;
    scan = changetype<AstNode>(scan).next;
  }
  if (lastOrig == 0) return 0;

  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let decl: AstNode = changetype<AstNode>(cur);
    let nxt: usize = decl.next;
    if (isParallelFn(cur)) {
      parallelFns += 1;
      let marked: i32 = parallelLowerFn(cur);
      if (marked > 0 && decl.right != 0) {
        outlineMarkedLoopsInStmt(progPtr, decl.right);
      }
    } else if (decl.kind == NK_FN && (decl.op & 2) == 0 && decl.right != 0) {
      let markedInner: i32 = annotateParallelLoopsInStmt(decl.right, false);
      if (markedInner > 0) {
        parallelFns += 1;
        outlineMarkedLoopsInStmt(progPtr, decl.right);
      }
    }
    if (cur == lastOrig) break;
    cur = nxt;
  }
  return parallelFns;
}

export struct ParallelLoopInfo {
  fnPtr: usize;
  loopPtr: usize;
  chunkHint: i32;
  next: usize;
}

let collectHead: usize = 0;
let collectTail: usize = 0;

@unsafe
function appendParallelLoopInfo(fnPtr: usize, loopPtr: usize, chunkHint: i32): void {
  let infoPtr: usize = alloc(sizeof(ParallelLoopInfo));
  let info: ParallelLoopInfo = changetype<ParallelLoopInfo>(infoPtr);
  info.fnPtr = fnPtr;
  info.loopPtr = loopPtr;
  info.chunkHint = chunkHint;
  info.next = 0;
  if (collectHead == 0) {
    collectHead = infoPtr;
    collectTail = infoPtr;
  } else {
    changetype<ParallelLoopInfo>(collectTail).next = infoPtr;
    collectTail = infoPtr;
  }
}

function collectParallelLoopsInStmt(stmtPtr: usize, fnPtr: usize, chunkHint: i32): void {
  if (stmtPtr == 0) return;
  let n: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = n.kind;
  if (k == NK_BLOCK) {
    let cur: usize = n.firstChild;
    while (cur != 0) {
      collectParallelLoopsInStmt(cur, fnPtr, chunkHint);
      cur = changetype<AstNode>(cur).next;
    }
    return;
  }
  if (k == NK_IF) {
    collectParallelLoopsInStmt(n.right, fnPtr, chunkHint);
    collectParallelLoopsInStmt(n.extra, fnPtr, chunkHint);
    return;
  }
  if (k == NK_WHILE) {
    collectParallelLoopsInStmt(n.right, fnPtr, chunkHint);
    return;
  }
  if (k == NK_FOR) {
    if (isParallelLoop(stmtPtr)) {
      appendParallelLoopInfo(fnPtr, stmtPtr, chunkHint);
    }
    collectParallelLoopsInStmt(n.firstChild, fnPtr, chunkHint);
    return;
  }
  if (k == NK_DEFER) {
    collectParallelLoopsInStmt(n.left, fnPtr, chunkHint);
  }
}

@unsafe
export fn collectParallelLoops(progPtr: usize): usize {
  if (progPtr == 0) return 0;
  collectHead = 0;
  collectTail = 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let decl: AstNode = changetype<AstNode>(cur);
    if (decl.kind == NK_FN && (decl.op & 2) == 0 && decl.right != 0) {
      let hint: i32 = parallelFnChunkHint(cur);
      collectParallelLoopsInStmt(decl.right, cur, hint);
    }
    cur = decl.next;
  }
  let res: usize = collectHead;
  collectHead = 0;
  collectTail = 0;
  return res;
}

function countParallelLoopsInStmt(stmtPtr: usize): i32 {
  if (stmtPtr == 0) return 0;
  let n: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = n.kind;
  let count: i32 = 0;
  if (k == NK_BLOCK) {
    let cur: usize = n.firstChild;
    while (cur != 0) {
      count += countParallelLoopsInStmt(cur);
      cur = changetype<AstNode>(cur).next;
    }
    return count;
  }
  if (k == NK_IF) {
    count += countParallelLoopsInStmt(n.right);
    count += countParallelLoopsInStmt(n.extra);
    return count;
  }
  if (k == NK_WHILE) {
    return countParallelLoopsInStmt(n.right);
  }
  if (k == NK_FOR) {
    if (isParallelLoop(stmtPtr)) count += 1;
    count += countParallelLoopsInStmt(n.firstChild);
    return count;
  }
  if (k == NK_DEFER) {
    return countParallelLoopsInStmt(n.left);
  }
  return 0;
}

export fn countParallelLoops(progPtr: usize): i32 {
  if (progPtr == 0) return 0;
  let total: i32 = 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let decl: AstNode = changetype<AstNode>(cur);
    if (decl.kind == NK_FN && (decl.op & 2) == 0 && decl.right != 0) {
      total += countParallelLoopsInStmt(decl.right);
    }
    cur = decl.next;
  }
  return total;
}
