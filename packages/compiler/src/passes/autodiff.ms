// SPDX-License-Identifier: AGPL-3.0-or-later
// Compiler-Level Forward-Mode Automatic Differentiation Pass (`@autodiff`).
// For any `@autodiff fn foo(x0: f64, ...): f64`, synthesizes `export fn foo__jvp(x0: f64, ..., dx0: f64, ...): f64`
// supporting arbitrary control flow (`if`/`else`, `while`, `for`), `let` bindings, reassignments,
// and `+`, `-`, `*`, `/`, unary `-` without requiring TensorGraph or manual Dual slots.

import { alloc, sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_CALL,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_LET,
  NK_PARAM,
  NK_RETURN,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
  appendChild,
  newNode,
} from "../../stage0/ast";
import { TK_EQ, TK_MINUS, TK_MINUSEQ, TK_PLUS, TK_PLUSEQ, TK_SLASH, TK_SLASHEQ, TK_STAR, TK_STAREQ } from "../../stage0/lexer";

function compoundBinOp(assignOp: i32): i32 {
  if (assignOp == TK_PLUSEQ) return TK_PLUS;
  if (assignOp == TK_MINUSEQ) return TK_MINUS;
  if (assignOp == TK_STAREQ) return TK_STAR;
  if (assignOp == TK_SLASHEQ) return TK_SLASH;
  return 0;
}

struct AdVar {
  namePtr: usize;
  nameLen: i32;
  dNamePtr: usize;
  dNameLen: i32;
  isPtr: i32;
  next: usize;
}

struct AdCtx {
  vars: usize;
  fns: usize;
  hvpMode: i32;
}

struct AdFnInfo {
  baseNamePtr: usize;
  baseNameLen: i32;
  origFnPtr: usize;
  jvpNamePtr: usize;
  jvpNameLen: i32;
  next: usize;
}

@unsafe
function cloneSubtree(srcPtr: usize, cloneNext: bool): usize {
  if (srcPtr == 0) return 0;
  let sz: usize = sizeof(AstNode) as usize;
  let dstPtr: usize = alloc(sz as i32);
  let i: usize = 0;
  while (i + 8 <= sz) {
    store<i64>(dstPtr + i, load<i64>(srcPtr + i));
    i += 8;
  }
  while (i < sz) {
    store<u8>(dstPtr + i, load<u8>(srcPtr + i));
    i += 1;
  }
  let src: AstNode = srcPtr as AstNode;
  let dst: AstNode = dstPtr as AstNode;
  dst.left = cloneSubtree(src.left, false);
  dst.right = cloneSubtree(src.right, false);
  dst.extra = cloneSubtree(src.extra, false);
  dst.firstChild = cloneSubtree(src.firstChild, true);
  dst.next = cloneSubtree(src.next, true) if cloneNext else 0;
  return dstPtr;
}

@unsafe
function makePrefixedName(pfxPtr: usize, pfxLen: i32, namePtr: usize, nameLen: i32, outLenPtr: ptr<i32>): usize {
  let tot: i32 = pfxLen + nameLen;
  let buf: usize = alloc(tot + 1);
  let i: i32 = 0;
  while (i < pfxLen) {
    store<u8>(buf + (i as usize), load<u8>(pfxPtr + (i as usize)));
    i += 1;
  }
  let j: i32 = 0;
  while (j < nameLen) {
    store<u8>(buf + ((pfxLen + j) as usize), load<u8>(namePtr + (j as usize)));
    j += 1;
  }
  store<u8>(buf + (tot as usize), 0);
  outLenPtr[0] = tot;
  return buf;
}

@unsafe
function makeSuffixedName(namePtr: usize, nameLen: i32, sfxPtr: usize, sfxLen: i32, outLenPtr: ptr<i32>): usize {
  return makePrefixedName(namePtr, nameLen, sfxPtr, sfxLen, outLenPtr);
}

function addAdVar(ctx: AdCtx, namePtr: usize, nameLen: i32, isPtr: i32): AdVar {
  let dLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
  let dPtr: usize = makePrefixedName("__d_" as usize, 3, namePtr, nameLen, dLenBuf);
  let vp: usize = alloc(sizeof(AdVar));
  let v: AdVar = vp as AdVar;
  v.namePtr = namePtr;
  v.nameLen = nameLen;
  v.dNamePtr = dPtr;
  v.dNameLen = dLenBuf[0];
  v.isPtr = isPtr;
  v.next = ctx.vars;
  ctx.vars = vp;
  return v;
}

function findAdVar(ctx: AdCtx, namePtr: usize, nameLen: i32): usize {
  let cur: usize = ctx.vars;
  while (cur != 0) {
    let v: AdVar = cur as AdVar;
    if (sliceEq(v.namePtr, v.nameLen, namePtr, nameLen)) return cur;
    cur = v.next;
  }
  return 0;
}

function makeFloatLit(val: f64, line: i32, col: i32): usize {
  let n: usize = newNode(NK_FLOAT, line, col);
  (n as AstNode).floatVal = val;
  return n;
}

function makeIdent(namePtr: usize, nameLen: i32, line: i32, col: i32): usize {
  let n: usize = newNode(NK_IDENT, line, col);
  let nd: AstNode = n as AstNode;
  nd.namePtr = namePtr;
  nd.nameLen = nameLen;
  return n;
}

function makeBinary(op: i32, l: usize, r: usize, line: i32, col: i32): usize {
  let n: usize = newNode(NK_BINARY, line, col);
  let nd: AstNode = n as AstNode;
  nd.op = op;
  nd.left = l;
  nd.right = r;
  return n;
}

function makeF64Type(line: i32, col: i32): usize {
  let t: usize = newNode(NK_TYPE_NAMED, line, col);
  let td: AstNode = t as AstNode;
  td.namePtr = "f64" as usize;
  td.nameLen = 3;
  return t;
}

function makeIntLit(val: i32, line: i32, col: i32): usize {
  let n: usize = newNode(NK_INT, line, col);
  (n as AstNode).intVal = val;
  return n;
}

function makePtrF64Type(line: i32, col: i32): usize {
  let t: usize = newNode(NK_TYPE_NAMED, line, col);
  let td: AstNode = t as AstNode;
  td.namePtr = "ptr" as usize;
  td.nameLen = 3;
  td.firstChild = makeF64Type(line, col);
  return t;
}

function makeIndexExpr(arrExpr: usize, idxExpr: usize, line: i32, col: i32): usize {
  let n: usize = newNode(NK_INDEX, line, col);
  let nd: AstNode = n as AstNode;
  nd.left = arrExpr;
  nd.right = idxExpr;
  return n;
}

function makeIndex(arrExpr: usize, idxVal: i32, line: i32, col: i32): usize {
  return makeIndexExpr(arrExpr, makeIntLit(idxVal, line, col), line, col);
}

function makeCall(fnPtr: usize, fnLen: i32, argsHead: usize, line: i32, col: i32): usize {
  let n: usize = newNode(NK_CALL, line, col);
  let nd: AstNode = n as AstNode;
  nd.left = makeIdent(fnPtr, fnLen, line, col);
  nd.firstChild = argsHead;
  return n;
}

function makeCall1(fnPtr: usize, fnLen: i32, arg0: usize, line: i32, col: i32): usize {
  (arg0 as AstNode).next = 0;
  return makeCall(fnPtr, fnLen, arg0, line, col);
}

function makeUnaryNeg(expr: usize, line: i32, col: i32): usize {
  let u: usize = newNode(NK_UNARY, line, col);
  (u as AstNode).op = TK_MINUS;
  (u as AstNode).left = expr;
  return u;
}

@unsafe
function modPrefixLen(namePtr: usize, nameLen: i32): i32 {
  if (nameLen >= 4 && load<u8>(namePtr) == 95 && load<u8>(namePtr + 1) == 109) {
    let k: i32 = 2;
    while (k < nameLen && load<u8>(namePtr + (k as usize)) >= 48 && load<u8>(namePtr + (k as usize)) <= 57) {
      k += 1;
    }
    if (k > 2 && k < nameLen && load<u8>(namePtr + (k as usize)) == 95) {
      return k + 1;
    }
  }
  return 0;
}

function findAdFn(fnsHead: usize, basePtr: usize, baseLen: i32): usize {
  let cur: usize = fnsHead;
  while (cur != 0) {
    let f: AdFnInfo = cur as AdFnInfo;
    if (sliceEq(f.baseNamePtr, f.baseNameLen, basePtr, baseLen)) return cur;
    cur = f.next;
  }
  return 0;
}

// Match math name: 1=sin, 2=cos, 3=exp, 4=log, 5=sqrt, 6=tanh, 7=sigmoid, 8=atan
function classifyMathCall(basePtr: usize, baseLen: i32, isF64Out: ptr<i32>): i32 {
  isF64Out[0] = 0;
  if (sliceEq(basePtr, baseLen, "sin" as usize, 3)) return 1;
  if (sliceEq(basePtr, baseLen, "sinF64" as usize, 6)) { isF64Out[0] = 1; return 1; }
  if (sliceEq(basePtr, baseLen, "cos" as usize, 3)) return 2;
  if (sliceEq(basePtr, baseLen, "cosF64" as usize, 6)) { isF64Out[0] = 1; return 2; }
  if (sliceEq(basePtr, baseLen, "exp" as usize, 3)) return 3;
  if (sliceEq(basePtr, baseLen, "expF64" as usize, 6)) { isF64Out[0] = 1; return 3; }
  if (sliceEq(basePtr, baseLen, "log" as usize, 3)) return 4;
  if (sliceEq(basePtr, baseLen, "logF64" as usize, 6)) { isF64Out[0] = 1; return 4; }
  if (sliceEq(basePtr, baseLen, "sqrt" as usize, 4)) return 5;
  if (sliceEq(basePtr, baseLen, "sqrtF64" as usize, 7)) { isF64Out[0] = 1; return 5; }
  if (sliceEq(basePtr, baseLen, "tanh" as usize, 4)) return 6;
  if (sliceEq(basePtr, baseLen, "tanhF64" as usize, 7)) { isF64Out[0] = 1; return 6; }
  if (sliceEq(basePtr, baseLen, "sigmoid" as usize, 7)) return 7;
  if (sliceEq(basePtr, baseLen, "sigmoidF64" as usize, 10)) { isF64Out[0] = 1; return 7; }
  if (sliceEq(basePtr, baseLen, "atan" as usize, 4)) return 8;
  if (sliceEq(basePtr, baseLen, "atanF64" as usize, 7)) { isF64Out[0] = 1; return 8; }
  return 0;
}

function makeMathCallee(origPtr: usize, pfxLen: i32, sfxPtr: usize, sfxLen: i32, isF64: i32, outLenPtr: ptr<i32>): usize {
  let tmpLen: ptr<i32> = alloc(4) as ptr<i32>;
  let base: usize = makePrefixedName(origPtr, pfxLen, sfxPtr, sfxLen, tmpLen);
  if (isF64 != 0) {
    return makeSuffixedName(base, tmpLen[0], "F64" as usize, 3, outLenPtr);
  }
  outLenPtr[0] = tmpLen[0];
  return base;
}

function isF64TypeNode(typePtr: usize): bool {
  if (typePtr == 0) return false;
  let t: AstNode = typePtr as AstNode;
  return t.kind == NK_TYPE_NAMED && sliceEq(t.namePtr, t.nameLen, "f64" as usize, 3);
}

function isPtrF64TypeNode(typePtr: usize): bool {
  if (typePtr == 0) return false;
  let t: AstNode = typePtr as AstNode;
  return t.kind == NK_TYPE_NAMED && sliceEq(t.namePtr, t.nameLen, "ptr" as usize, 3) && isF64TypeNode(t.firstChild);
}

// Differentiate an expression AST node into a tangent expression AST node.
function diffExpr(ctx: AdCtx, exprPtr: usize): usize {
  if (exprPtr == 0) return makeFloatLit(0.0, 0, 0);
  let e: AstNode = exprPtr as AstNode;
  let k: i32 = e.kind;
  let ln: i32 = e.line;
  let cl: i32 = e.col;

  if (k == NK_FLOAT || k == NK_INT || k == NK_BOOL) {
    return makeFloatLit(0.0, ln, cl);
  }
  if (k == NK_IDENT) {
    let vp: usize = findAdVar(ctx, e.namePtr, e.nameLen);
    if (vp == 0) return makeFloatLit(0.0, ln, cl);
    let v: AdVar = vp as AdVar;
    return makeIdent(v.dNamePtr, v.dNameLen, ln, cl);
  }
  if (k == NK_INDEX && e.left != 0 && (e.left as AstNode).kind == NK_IDENT) {
    let arr: AstNode = e.left as AstNode;
    let vp: usize = findAdVar(ctx, arr.namePtr, arr.nameLen);
    if (vp == 0) return makeFloatLit(0.0, ln, cl);
    let v: AdVar = vp as AdVar;
    return makeIndexExpr(makeIdent(v.dNamePtr, v.dNameLen, ln, cl), cloneSubtree(e.right, false), ln, cl);
  }
  if (k == NK_UNARY && e.op == TK_MINUS) {
    let u: usize = newNode(NK_UNARY, ln, cl);
    (u as AstNode).op = TK_MINUS;
    (u as AstNode).left = diffExpr(ctx, e.left);
    return u;
  }
  if (k == NK_BINARY) {
    let op: i32 = e.op;
    if (op == TK_PLUS || op == TK_MINUS) {
      return makeBinary(op, diffExpr(ctx, e.left), diffExpr(ctx, e.right), ln, cl);
    }
    if (op == TK_STAR) {
      // da * b + a * db
      let da: usize = diffExpr(ctx, e.left);
      let db: usize = diffExpr(ctx, e.right);
      let t1: usize = makeBinary(TK_STAR, da, cloneSubtree(e.right, false), ln, cl);
      let t2: usize = makeBinary(TK_STAR, cloneSubtree(e.left, false), db, ln, cl);
      return makeBinary(TK_PLUS, t1, t2, ln, cl);
    }
    if (op == TK_SLASH) {
      // (da * b - a * db) / (b * b)
      let da: usize = diffExpr(ctx, e.left);
      let db: usize = diffExpr(ctx, e.right);
      let t1: usize = makeBinary(TK_STAR, da, cloneSubtree(e.right, false), ln, cl);
      let t2: usize = makeBinary(TK_STAR, cloneSubtree(e.left, false), db, ln, cl);
      let num: usize = makeBinary(TK_MINUS, t1, t2, ln, cl);
      let den: usize = makeBinary(TK_STAR, cloneSubtree(e.right, false), cloneSubtree(e.right, false), ln, cl);
      return makeBinary(TK_SLASH, num, den, ln, cl);
    }
  }
  if (k == NK_CALL && e.left != 0) {
    let cal: AstNode = e.left as AstNode;
    if (cal.kind == NK_IDENT) {
      let pfxLen: i32 = modPrefixLen(cal.namePtr, cal.nameLen);
      let basePtr: usize = cal.namePtr + (pfxLen as usize);
      let baseLen: i32 = cal.nameLen - pfxLen;

      // 1. Nested @autodiff function call -> foo__jvp(args..., d_f64_args...)
      let fnInfoPtr: usize = findAdFn(ctx.fns, basePtr, baseLen);
      if (fnInfoPtr != 0) {
        let fnInfo: AdFnInfo = fnInfoPtr as AdFnInfo;
        let origFn: AstNode = fnInfo.origFnPtr as AstNode;
        let argsHead: usize = 0;
        let argsTail: usize = 0;
        let aCur: usize = e.firstChild;
        while (aCur != 0) {
          let ca: usize = cloneSubtree(aCur, false);
          if (argsHead == 0) argsHead = ca;
          else (argsTail as AstNode).next = ca;
          argsTail = ca;
          aCur = (aCur as AstNode).next;
        }
        // Append tangent args matching f64 parameters
        let pCur: usize = origFn.firstChild;
        aCur = e.firstChild;
        while (pCur != 0 && aCur != 0) {
          let p: AstNode = pCur as AstNode;
          if (p.kind == NK_PARAM && isF64TypeNode(p.typeNode)) {
            let da: usize = diffExpr(ctx, aCur);
            if (argsHead == 0) argsHead = da;
            else (argsTail as AstNode).next = da;
            argsTail = da;
          }
          pCur = p.next;
          aCur = (aCur as AstNode).next;
        }
        return makeCall(fnInfo.jvpNamePtr, fnInfo.jvpNameLen, argsHead, ln, cl);
      }

      // 2. Elementary math transcendentals (1-arg)
      if (e.firstChild != 0) {
        let isF64Buf: ptr<i32> = alloc(4) as ptr<i32>;
        let mKind: i32 = classifyMathCall(basePtr, baseLen, isF64Buf);
        if (mKind != 0) {
          let u: usize = e.firstChild;
          let du: usize = diffExpr(ctx, u);
          let lenBuf: ptr<i32> = alloc(4) as ptr<i32>;
          let isF64: i32 = isF64Buf[0];
          if (mKind == 1) {
            // d(sin u) = cos(u) * du
            let cp: usize = makeMathCallee(cal.namePtr, pfxLen, "cos" as usize, 3, isF64, lenBuf);
            return makeBinary(TK_STAR, makeCall1(cp, lenBuf[0], cloneSubtree(u, false), ln, cl), du, ln, cl);
          }
          if (mKind == 2) {
            // d(cos u) = (-sin(u)) * du
            let sp: usize = makeMathCallee(cal.namePtr, pfxLen, "sin" as usize, 3, isF64, lenBuf);
            return makeBinary(TK_STAR, makeUnaryNeg(makeCall1(sp, lenBuf[0], cloneSubtree(u, false), ln, cl), ln, cl), du, ln, cl);
          }
          if (mKind == 3) {
            // d(exp u) = exp(u) * du
            return makeBinary(TK_STAR, makeCall1(cal.namePtr, cal.nameLen, cloneSubtree(u, false), ln, cl), du, ln, cl);
          }
          if (mKind == 4) {
            // d(log u) = du / u
            return makeBinary(TK_SLASH, du, cloneSubtree(u, false), ln, cl);
          }
          if (mKind == 5) {
            // d(sqrt u) = du / (2.0 * sqrt(u))
            let sq: usize = makeCall1(cal.namePtr, cal.nameLen, cloneSubtree(u, false), ln, cl);
            return makeBinary(TK_SLASH, du, makeBinary(TK_STAR, makeFloatLit(2.0, ln, cl), sq, ln, cl), ln, cl);
          }
          if (mKind == 6) {
            // d(tanh u) = (1.0 - tanh(u) * tanh(u)) * du
            let t1: usize = makeCall1(cal.namePtr, cal.nameLen, cloneSubtree(u, false), ln, cl);
            let t2: usize = makeCall1(cal.namePtr, cal.nameLen, cloneSubtree(u, false), ln, cl);
            let sech2: usize = makeBinary(TK_MINUS, makeFloatLit(1.0, ln, cl), makeBinary(TK_STAR, t1, t2, ln, cl), ln, cl);
            return makeBinary(TK_STAR, sech2, du, ln, cl);
          }
          if (mKind == 7) {
            // d(sigmoid u) = s * (1.0 - s) * du
            let s1: usize = makeCall1(cal.namePtr, cal.nameLen, cloneSubtree(u, false), ln, cl);
            let s2: usize = makeCall1(cal.namePtr, cal.nameLen, cloneSubtree(u, false), ln, cl);
            let ds: usize = makeBinary(TK_STAR, s1, makeBinary(TK_MINUS, makeFloatLit(1.0, ln, cl), s2, ln, cl), ln, cl);
            return makeBinary(TK_STAR, ds, du, ln, cl);
          }
          if (mKind == 8) {
            // d(atan u) = du / (1.0 + u * u)
            let uSq: usize = makeBinary(TK_STAR, cloneSubtree(u, false), cloneSubtree(u, false), ln, cl);
            return makeBinary(TK_SLASH, du, makeBinary(TK_PLUS, makeFloatLit(1.0, ln, cl), uSq, ln, cl), ln, cl);
          }
        }
      }
    }
  }
  return makeFloatLit(0.0, ln, cl);
}

function insertShadowStmtBefore(parentBlk: usize, targetStmt: usize, newStmt: usize): void {
  let pb: AstNode = parentBlk as AstNode;
  let cur: usize = pb.firstChild;
  let prev: usize = 0;
  while (cur != 0) {
    if (cur == targetStmt) {
      (newStmt as AstNode).next = cur;
      if (prev == 0) pb.firstChild = newStmt;
      else (prev as AstNode).next = newStmt;
      return;
    }
    prev = cur;
    cur = (cur as AstNode).next;
  }
}

function insertShadowStmtAfter(targetStmt: usize, newStmt: usize): void {
  let ts: AstNode = targetStmt as AstNode;
  (newStmt as AstNode).next = ts.next;
  ts.next = newStmt;
}

function transformStmtList(ctx: AdCtx, blkPtr: usize): void {
  if (blkPtr == 0) return;
  let cur: usize = (blkPtr as AstNode).firstChild;
  while (cur != 0) {
    let st: AstNode = cur as AstNode;
    let nxt: usize = st.next;
    let k: i32 = st.kind;

    if (k == NK_LET) {
      if (isF64TypeNode(st.typeNode)) {
        let v: AdVar = addAdVar(ctx, st.namePtr, st.nameLen, 0);
        let dLet: usize = newNode(NK_LET, st.line, st.col);
        let dl: AstNode = dLet as AstNode;
        dl.namePtr = v.dNamePtr;
        dl.nameLen = v.dNameLen;
        dl.typeNode = makeF64Type(st.line, st.col);
        dl.right = diffExpr(ctx, st.right);
        insertShadowStmtAfter(cur, dLet);
      }
    } else if (k == NK_EXPR_STMT && st.left != 0) {
      let inner: AstNode = st.left as AstNode;
      let cBinOp: i32 = compoundBinOp(inner.op);
      if (inner.kind == NK_ASSIGN && (inner.op == TK_EQ || cBinOp != 0) && inner.left != 0) {
        let lhs: AstNode = inner.left as AstNode;
        let effRhs: usize = makeBinary(cBinOp, cloneSubtree(inner.left, false), cloneSubtree(inner.right, false), inner.line, inner.col) if cBinOp != 0 else inner.right;
        if (lhs.kind == NK_IDENT) {
          let vp: usize = findAdVar(ctx, lhs.namePtr, lhs.nameLen);
          if (vp != 0) {
            let v: AdVar = vp as AdVar;
            let dAssign: usize = newNode(NK_ASSIGN, inner.line, inner.col);
            let da: AstNode = dAssign as AstNode;
            da.op = TK_EQ;
            da.left = makeIdent(v.dNamePtr, v.dNameLen, inner.line, inner.col);
            da.right = diffExpr(ctx, effRhs);
            let dExprStmt: usize = newNode(NK_EXPR_STMT, inner.line, inner.col);
            (dExprStmt as AstNode).left = dAssign;
            insertShadowStmtBefore(blkPtr, cur, dExprStmt);
          }
        } else if (lhs.kind == NK_INDEX && lhs.left != 0 && (lhs.left as AstNode).kind == NK_IDENT) {
          let arr: AstNode = lhs.left as AstNode;
          if (ctx.hvpMode != 0 && sliceEq(arr.namePtr, arr.nameLen, "__ad_out_grad" as usize, 13)) {
            arr.namePtr = "__ad_out_hvp" as usize;
            arr.nameLen = 12;
            inner.right = diffExpr(ctx, effRhs);
          } else {
            let vp: usize = findAdVar(ctx, arr.namePtr, arr.nameLen);
            if (vp != 0) {
              let v: AdVar = vp as AdVar;
              if (v.isPtr != 0) {
                let dAssign: usize = newNode(NK_ASSIGN, inner.line, inner.col);
                let da: AstNode = dAssign as AstNode;
                da.op = TK_EQ;
                da.left = makeIndexExpr(makeIdent(v.dNamePtr, v.dNameLen, inner.line, inner.col), cloneSubtree(lhs.right, false), inner.line, inner.col);
                da.right = diffExpr(ctx, effRhs);
                let dExprStmt: usize = newNode(NK_EXPR_STMT, inner.line, inner.col);
                (dExprStmt as AstNode).left = dAssign;
                insertShadowStmtBefore(blkPtr, cur, dExprStmt);
              }
            }
          }
        }
      }
    } else if (k == NK_RETURN) {
      if (st.left != 0) st.left = diffExpr(ctx, st.left);
    } else if (k == NK_BLOCK) {
      transformStmtList(ctx, cur);
    } else if (k == NK_IF) {
      if (st.right != 0) transformStmtList(ctx, st.right);
      if (st.extra != 0) {
        if ((st.extra as AstNode).kind == NK_IF) {
          let eIf: AstNode = st.extra as AstNode;
          if (eIf.right != 0) transformStmtList(ctx, eIf.right);
          if (eIf.extra != 0) transformStmtList(ctx, eIf.extra);
        } else {
          transformStmtList(ctx, st.extra);
        }
      }
    } else if (k == NK_WHILE) {
      if (st.right != 0) transformStmtList(ctx, st.right);
    } else if (k == NK_FOR) {
      if (st.firstChild != 0) transformStmtList(ctx, st.firstChild);
    }

    cur = nxt;
  }
}

function hasAutodiffAnnotation(annChain: usize): bool {
  let cur: usize = annChain;
  while (cur != 0) {
    let a: AstNode = cur as AstNode;
    if (a.kind == NK_ANNOTATION && sliceEq(a.namePtr, a.nameLen, "autodiff" as usize, 8)) {
      return true;
    }
    cur = a.next;
  }
  return false;
}

function findCustomVjpBwd(annChain: usize): usize {
  let cur: usize = annChain;
  while (cur != 0) {
    let a: AstNode = cur as AstNode;
    if (a.kind == NK_ANNOTATION && sliceEq(a.namePtr, a.nameLen, "custom_vjp" as usize, 10)) {
      if (a.firstChild != 0 && (a.firstChild as AstNode).kind == NK_IDENT) return a.firstChild;
      if (a.left != 0 && (a.left as AstNode).kind == NK_IDENT) return a.left;
    }
    cur = a.next;
  }
  return 0;
}

function hasCheckpointAnnotation(annChain: usize): bool {
  let cur: usize = annChain;
  while (cur != 0) {
    let a: AstNode = cur as AstNode;
    if (a.kind == NK_ANNOTATION && sliceEq(a.namePtr, a.nameLen, "checkpoint" as usize, 10)) {
      return true;
    }
    cur = a.next;
  }
  return false;
}

@unsafe
function buildCustomVjpWrapper(progPtr: usize, origFnPtr: usize, bwdIdentPtr: usize): usize {
  let orig: AstNode = origFnPtr as AstNode;
  let bwdId: AstNode = bwdIdentPtr as AstNode;
  let vjpPtr: usize = cloneSubtree(origFnPtr, false);
  let vjp: AstNode = vjpPtr as AstNode;
  let pfxLen: i32 = modPrefixLen(orig.namePtr, orig.nameLen);
  let baseNamePtr: usize = orig.namePtr + (pfxLen as usize);
  let baseNameLen: i32 = orig.nameLen - pfxLen;
  let lenBuf: ptr<i32> = alloc(4) as ptr<i32>;
  vjp.namePtr = makeSuffixedName(baseNamePtr, baseNameLen, "__vjp" as usize, 5, lenBuf);
  vjp.nameLen = lenBuf[0];
  vjp.op = vjp.op | 1;
  vjp.typeNode = 0;

  let resolvedBwdPtr: usize = bwdId.namePtr;
  let resolvedBwdLen: i32 = bwdId.nameLen;
  let pcScan: usize = (progPtr as AstNode).firstChild;
  while (pcScan != 0) {
    let df: AstNode = pcScan as AstNode;
    if (df.kind == NK_FN) {
      let dpfx: i32 = modPrefixLen(df.namePtr, df.nameLen);
      if (sliceEq(df.namePtr + (dpfx as usize), df.nameLen - dpfx, bwdId.namePtr, bwdId.nameLen)) {
        resolvedBwdPtr = df.namePtr;
        resolvedBwdLen = df.nameLen;
        break;
      }
    }
    pcScan = df.next;
  }

  let lastParam: usize = 0;
  let pc: usize = vjp.firstChild;
  let argsHead: usize = 0;
  let argsTail: usize = 0;
  while (pc != 0) {
    let pn: AstNode = pc as AstNode;
    if (pn.kind == NK_PARAM) {
      let a: usize = makeIdent(pn.namePtr, pn.nameLen, orig.line, orig.col);
      if (argsHead == 0) argsHead = a;
      else (argsTail as AstNode).next = a;
      argsTail = a;
    }
    lastParam = pc;
    pc = pn.next;
  }
  let outParam: usize = newNode(NK_PARAM, orig.line, orig.col);
  (outParam as AstNode).namePtr = "__ad_out_grad" as usize;
  (outParam as AstNode).nameLen = 13;
  (outParam as AstNode).typeNode = makePtrF64Type(orig.line, orig.col);
  if (lastParam == 0) vjp.firstChild = outParam;
  else (lastParam as AstNode).next = outParam;

  let outArg: usize = makeIdent("__ad_out_grad" as usize, 13, orig.line, orig.col);
  if (argsHead == 0) argsHead = outArg;
  else (argsTail as AstNode).next = outArg;

  let blk: usize = newNode(NK_BLOCK, orig.line, orig.col);
  let callNode: usize = makeCall(resolvedBwdPtr, resolvedBwdLen, argsHead, orig.line, orig.col);
  let retNode: usize = newNode(NK_RETURN, orig.line, orig.col);
  (retNode as AstNode).left = callNode;
  appendChild(blk, retNode);
  vjp.right = blk;
  return vjpPtr;
}

@unsafe
function buildValueAndGradFn(origFnPtr: usize, vjpFnPtr: usize): usize {
  let orig: AstNode = origFnPtr as AstNode;
  let vjp: AstNode = vjpFnPtr as AstNode;
  let vgPtr: usize = cloneSubtree(origFnPtr, false);
  let vg: AstNode = vgPtr as AstNode;
  let pfxLen: i32 = modPrefixLen(orig.namePtr, orig.nameLen);
  let baseNamePtr: usize = orig.namePtr + (pfxLen as usize);
  let baseNameLen: i32 = orig.nameLen - pfxLen;
  let lenBuf: ptr<i32> = alloc(4) as ptr<i32>;
  vg.namePtr = makeSuffixedName(baseNamePtr, baseNameLen, "__value_and_grad" as usize, 16, lenBuf);
  vg.nameLen = lenBuf[0];
  vg.op = vg.op | 1;
  vg.typeNode = 0;

  // Match parameters of vjp (orig params + optional ptr grads + __ad_out_grad)
  let vp: usize = vjp.firstChild;
  vg.firstChild = 0;
  let argsHead: usize = 0;
  let argsTail: usize = 0;
  while (vp != 0) {
    let vpn: AstNode = vp as AstNode;
    if (vpn.kind == NK_PARAM) {
      let cp: usize = cloneSubtree(vp, false);
      appendChild(vgPtr, cp);
      let a: usize = makeIdent(vpn.namePtr, vpn.nameLen, orig.line, orig.col);
      if (argsHead == 0) argsHead = a;
      else (argsTail as AstNode).next = a;
      argsTail = a;
    }
    vp = vpn.next;
  }

  let blk: usize = newNode(NK_BLOCK, orig.line, orig.col);
  let retNode: usize = newNode(NK_RETURN, orig.line, orig.col);
  (retNode as AstNode).left = makeCall(vjp.namePtr, vjp.nameLen, argsHead, orig.line, orig.col);
  appendChild(blk, retNode);
  vg.right = blk;
  return vgPtr;
}

function buildJvpFn(origFnPtr: usize, fnsHead: usize): usize {
  let orig: AstNode = origFnPtr as AstNode;
  let jvpPtr: usize = cloneSubtree(origFnPtr, false);
  let jvp: AstNode = jvpPtr as AstNode;

  let pfxLen: i32 = modPrefixLen(orig.namePtr, orig.nameLen);
  let baseNamePtr: usize = orig.namePtr + (pfxLen as usize);
  let baseNameLen: i32 = orig.nameLen - pfxLen;

  let jvpLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
  jvp.namePtr = makeSuffixedName(baseNamePtr, baseNameLen, "__jvp" as usize, 5, jvpLenBuf);
  jvp.nameLen = jvpLenBuf[0];
  jvp.op = jvp.op | 1; // export
  jvp.typeNode = 0;    // clear @autodiff annotation on generated fn

  let ctxPtr: usize = alloc(sizeof(AdCtx));
  let ctx: AdCtx = ctxPtr as AdCtx;
  ctx.vars = 0;
  ctx.fns = fnsHead;
  ctx.hvpMode = 0;

  // Collect f64 parameters from jvp.firstChild and append shadow tangent parameters
  let tangentParams: usize = 0;
  let tangentTail: usize = 0;
  let pCur: usize = jvp.firstChild;
  let lastParam: usize = 0;
  while (pCur != 0) {
    let p: AstNode = pCur as AstNode;
    if (p.kind == NK_PARAM && isF64TypeNode(p.typeNode)) {
      let v: AdVar = addAdVar(ctx, p.namePtr, p.nameLen, 0);
      let tp: usize = newNode(NK_PARAM, p.line, p.col);
      let tpd: AstNode = tp as AstNode;
      tpd.namePtr = v.dNamePtr;
      tpd.nameLen = v.dNameLen;
      tpd.typeNode = makeF64Type(p.line, p.col);
      if (tangentParams == 0) tangentParams = tp;
      else (tangentTail as AstNode).next = tp;
      tangentTail = tp;
    } else if (p.kind == NK_PARAM && isPtrF64TypeNode(p.typeNode)) {
      let v: AdVar = addAdVar(ctx, p.namePtr, p.nameLen, 1);
      let tp: usize = newNode(NK_PARAM, p.line, p.col);
      let tpd: AstNode = tp as AstNode;
      tpd.namePtr = v.dNamePtr;
      tpd.nameLen = v.dNameLen;
      tpd.typeNode = makePtrF64Type(p.line, p.col);
      if (tangentParams == 0) tangentParams = tp;
      else (tangentTail as AstNode).next = tp;
      tangentTail = tp;
    }
    lastParam = pCur;
    pCur = p.next;
  }

  if (tangentParams != 0) {
    if (lastParam == 0) jvp.firstChild = tangentParams;
    else (lastParam as AstNode).next = tangentParams;
  }

  if (jvp.right != 0) {
    transformStmtList(ctx, jvp.right);
  }
  return jvpPtr;
}

// --- Reverse-mode VJP synthesis (`foo__vjp`) ---

struct VjpVar {
  namePtr: usize;
  nameLen: i32;
  bNamePtr: usize;
  bNameLen: i32;
  paramIdx: i32;
  next: usize;
}

struct VjpCtx {
  vars: usize;
  fns: usize;
  nextId: i32;
  outGradPtr: usize;
  outGradLen: i32;
}

@unsafe
function makeUniqueIdName(pfxPtr: usize, pfxLen: i32, id: i32, outLenPtr: ptr<i32>): usize {
  let digits: usize = alloc(16);
  let dLen: i32 = 0;
  let v: i32 = id;
  if (v == 0) {
    store<u8>(digits, 48);
    dLen = 1;
  } else {
    let rev: usize = alloc(16);
    let rLen: i32 = 0;
    while (v > 0) {
      store<u8>(rev + (rLen as usize), (48 + (v % 10)) as u8);
      v = v / 10;
      rLen += 1;
    }
    let i: i32 = 0;
    while (i < rLen) {
      store<u8>(digits + (i as usize), load<u8>(rev + ((rLen - 1 - i) as usize)));
      i += 1;
    }
    dLen = rLen;
  }
  return makePrefixedName(pfxPtr, pfxLen, digits, dLen, outLenPtr);
}

function nextVjpName(ctx: VjpCtx, pfxPtr: usize, pfxLen: i32, outLenPtr: ptr<i32>): usize {
  let id: i32 = ctx.nextId;
  ctx.nextId = id + 1;
  return makeUniqueIdName(pfxPtr, pfxLen, id, outLenPtr);
}

function addVjpVar(ctx: VjpCtx, namePtr: usize, nameLen: i32, paramIdx: i32): VjpVar {
  let bLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
  let bPtr: usize = makePrefixedName("__b_" as usize, 4, namePtr, nameLen, bLenBuf);
  let vp: usize = alloc(sizeof(VjpVar));
  let v: VjpVar = vp as VjpVar;
  v.namePtr = namePtr;
  v.nameLen = nameLen;
  v.bNamePtr = bPtr;
  v.bNameLen = bLenBuf[0];
  v.paramIdx = paramIdx;
  v.next = ctx.vars;
  ctx.vars = vp;
  return v;
}

function findVjpVar(ctx: VjpCtx, namePtr: usize, nameLen: i32): usize {
  let cur: usize = ctx.vars;
  while (cur != 0) {
    let v: VjpVar = cur as VjpVar;
    if (sliceEq(v.namePtr, v.nameLen, namePtr, nameLen)) return cur;
    cur = v.next;
  }
  return 0;
}

function makeLetF64Stmt(namePtr: usize, nameLen: i32, initExpr: usize, line: i32, col: i32): usize {
  let s: usize = newNode(NK_LET, line, col);
  let nd: AstNode = s as AstNode;
  nd.namePtr = namePtr;
  nd.nameLen = nameLen;
  nd.typeNode = makeF64Type(line, col);
  nd.right = initExpr;
  return s;
}

function makeLetBoolStmt(namePtr: usize, nameLen: i32, initExpr: usize, line: i32, col: i32): usize {
  let s: usize = newNode(NK_LET, line, col);
  let nd: AstNode = s as AstNode;
  nd.namePtr = namePtr;
  nd.nameLen = nameLen;
  let bt: usize = newNode(NK_TYPE_NAMED, line, col);
  (bt as AstNode).namePtr = "bool" as usize;
  (bt as AstNode).nameLen = 4;
  nd.typeNode = bt;
  nd.right = initExpr;
  return s;
}

function makeAssignStmt(lhsExpr: usize, rhsExpr: usize, line: i32, col: i32): usize {
  let a: usize = newNode(NK_ASSIGN, line, col);
  let ad: AstNode = a as AstNode;
  ad.op = TK_EQ;
  ad.left = lhsExpr;
  ad.right = rhsExpr;
  let es: usize = newNode(NK_EXPR_STMT, line, col);
  (es as AstNode).left = a;
  return es;
}

function substIdentInExpr(exprPtr: usize, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32): void {
  if (exprPtr == 0) return;
  let e: AstNode = exprPtr as AstNode;
  if (e.kind == NK_IDENT && sliceEq(e.namePtr, e.nameLen, oldPtr, oldLen)) {
    e.namePtr = newPtr;
    e.nameLen = newLen;
    return;
  }
  substIdentInExpr(e.left, oldPtr, oldLen, newPtr, newLen);
  substIdentInExpr(e.right, oldPtr, oldLen, newPtr, newLen);
  let ch: usize = e.firstChild;
  while (ch != 0) {
    substIdentInExpr(ch, oldPtr, oldLen, newPtr, newLen);
    ch = (ch as AstNode).next;
  }
}

function hasLoopStmt(stmtPtr: usize): bool {
  if (stmtPtr == 0) return false;
  let s: AstNode = stmtPtr as AstNode;
  if (s.kind == NK_WHILE || s.kind == NK_FOR) return true;
  if (s.kind == NK_BLOCK) {
    let c: usize = s.firstChild;
    while (c != 0) {
      if (hasLoopStmt(c)) return true;
      c = (c as AstNode).next;
    }
  } else if (s.kind == NK_IF) {
    if (hasLoopStmt(s.right)) return true;
    if (hasLoopStmt(s.extra)) return true;
  }
  return false;
}

function prependNodeToList(headPtr: ptr<usize>, nodePtr: usize): void {
  if (nodePtr == 0) return;
  (nodePtr as AstNode).next = headPtr[0];
  headPtr[0] = nodePtr;
}

function appendClonedListToBlock(blkPtr: usize, listHead: usize): void {
  let cur: usize = listHead;
  while (cur != 0) {
    appendChild(blkPtr, cloneSubtree(cur, false));
    cur = (cur as AstNode).next;
  }
}

function emitBackprop(ctx: VjpCtx, exprPtr: usize, adjExpr: usize, outBlk: usize): void {
  if (exprPtr == 0) return;
  let e: AstNode = exprPtr as AstNode;
  let k: i32 = e.kind;
  let ln: i32 = e.line;
  let cl: i32 = e.col;

  if (k == NK_FLOAT || k == NK_INT || k == NK_BOOL) return;

  if (k == NK_IDENT) {
    let vp: usize = findVjpVar(ctx, e.namePtr, e.nameLen);
    if (vp == 0) return;
    let v: VjpVar = vp as VjpVar;
    let lhs: usize = makeIdent(v.bNamePtr, v.bNameLen, ln, cl);
    let rhs: usize = makeBinary(TK_PLUS, makeIdent(v.bNamePtr, v.bNameLen, ln, cl), adjExpr, ln, cl);
    appendChild(outBlk, makeAssignStmt(lhs, rhs, ln, cl));
    return;
  }

  if (k == NK_INDEX && e.left != 0 && (e.left as AstNode).kind == NK_IDENT) {
    let arr: AstNode = e.left as AstNode;
    let vp: usize = findVjpVar(ctx, arr.namePtr, arr.nameLen);
    if (vp == 0) return;
    let v: VjpVar = vp as VjpVar;
    let lhsIdx: usize = makeIndexExpr(makeIdent(v.bNamePtr, v.bNameLen, ln, cl), cloneSubtree(e.right, false), ln, cl);
    let rhsIdx: usize = makeIndexExpr(makeIdent(v.bNamePtr, v.bNameLen, ln, cl), cloneSubtree(e.right, false), ln, cl);
    let rhs: usize = makeBinary(TK_PLUS, rhsIdx, adjExpr, ln, cl);
    appendChild(outBlk, makeAssignStmt(lhsIdx, rhs, ln, cl));
    return;
  }

  if (k == NK_UNARY && e.op == TK_MINUS) {
    emitBackprop(ctx, e.left, makeUnaryNeg(adjExpr, ln, cl), outBlk);
    return;
  }

  if (k == NK_BINARY) {
    let op: i32 = e.op;
    if (op == TK_PLUS) {
      let aLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
      let aName: usize = nextVjpName(ctx, "__adj_" as usize, 6, aLenBuf);
      appendChild(outBlk, makeLetF64Stmt(aName, aLenBuf[0], adjExpr, ln, cl));
      emitBackprop(ctx, e.left, makeIdent(aName, aLenBuf[0], ln, cl), outBlk);
      emitBackprop(ctx, e.right, makeIdent(aName, aLenBuf[0], ln, cl), outBlk);
      return;
    }
    if (op == TK_MINUS) {
      let aLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
      let aName: usize = nextVjpName(ctx, "__adj_" as usize, 6, aLenBuf);
      appendChild(outBlk, makeLetF64Stmt(aName, aLenBuf[0], adjExpr, ln, cl));
      emitBackprop(ctx, e.left, makeIdent(aName, aLenBuf[0], ln, cl), outBlk);
      emitBackprop(ctx, e.right, makeUnaryNeg(makeIdent(aName, aLenBuf[0], ln, cl), ln, cl), outBlk);
      return;
    }
    if (op == TK_STAR) {
      let aLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
      let aName: usize = nextVjpName(ctx, "__adj_" as usize, 6, aLenBuf);
      appendChild(outBlk, makeLetF64Stmt(aName, aLenBuf[0], adjExpr, ln, cl));
      let adjL: usize = makeBinary(TK_STAR, makeIdent(aName, aLenBuf[0], ln, cl), cloneSubtree(e.right, false), ln, cl);
      let adjR: usize = makeBinary(TK_STAR, cloneSubtree(e.left, false), makeIdent(aName, aLenBuf[0], ln, cl), ln, cl);
      emitBackprop(ctx, e.left, adjL, outBlk);
      emitBackprop(ctx, e.right, adjR, outBlk);
      return;
    }
    if (op == TK_SLASH) {
      let aLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
      let aName: usize = nextVjpName(ctx, "__adj_" as usize, 6, aLenBuf);
      appendChild(outBlk, makeLetF64Stmt(aName, aLenBuf[0], adjExpr, ln, cl));
      let dLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
      let dName: usize = nextVjpName(ctx, "__den_" as usize, 6, dLenBuf);
      appendChild(outBlk, makeLetF64Stmt(dName, dLenBuf[0], cloneSubtree(e.right, false), ln, cl));

      let adjL: usize = makeBinary(TK_SLASH, makeIdent(aName, aLenBuf[0], ln, cl), makeIdent(dName, dLenBuf[0], ln, cl), ln, cl);
      let numR: usize = makeUnaryNeg(makeBinary(TK_STAR, makeIdent(aName, aLenBuf[0], ln, cl), cloneSubtree(e.left, false), ln, cl), ln, cl);
      let denR: usize = makeBinary(TK_STAR, makeIdent(dName, dLenBuf[0], ln, cl), makeIdent(dName, dLenBuf[0], ln, cl), ln, cl);
      let adjR: usize = makeBinary(TK_SLASH, numR, denR, ln, cl);
      emitBackprop(ctx, e.left, adjL, outBlk);
      emitBackprop(ctx, e.right, adjR, outBlk);
      return;
    }
  }

  if (k == NK_CALL && e.left != 0) {
    let cal: AstNode = e.left as AstNode;
    if (cal.kind == NK_IDENT) {
      let pfxLen: i32 = modPrefixLen(cal.namePtr, cal.nameLen);
      let basePtr: usize = cal.namePtr + (pfxLen as usize);
      let baseLen: i32 = cal.nameLen - pfxLen;

      // Nested @autodiff function call -> backprop through bar__jvp unit tangents
      let fnInfoPtr: usize = findAdFn(ctx.fns, basePtr, baseLen);
      if (fnInfoPtr != 0) {
        let fnInfo: AdFnInfo = fnInfoPtr as AdFnInfo;
        let origFn: AstNode = fnInfo.origFnPtr as AstNode;
        let aLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
        let aName: usize = nextVjpName(ctx, "__adj_" as usize, 6, aLenBuf);
        appendChild(outBlk, makeLetF64Stmt(aName, aLenBuf[0], adjExpr, ln, cl));

        let pCur: usize = origFn.firstChild;
        let aCur: usize = e.firstChild;
        let fIdx: i32 = 0;
        while (pCur != 0 && aCur != 0) {
          let p: AstNode = pCur as AstNode;
          if (p.kind == NK_PARAM && isF64TypeNode(p.typeNode)) {
            let argsHead: usize = 0;
            let argsTail: usize = 0;
            let caCur: usize = e.firstChild;
            while (caCur != 0) {
              let cArg: usize = cloneSubtree(caCur, false);
              if (argsHead == 0) argsHead = cArg;
              else (argsTail as AstNode).next = cArg;
              argsTail = cArg;
              caCur = (caCur as AstNode).next;
            }
            let p2Cur: usize = origFn.firstChild;
            let jIdx: i32 = 0;
            while (p2Cur != 0) {
              let p2: AstNode = p2Cur as AstNode;
              if (p2.kind == NK_PARAM && isF64TypeNode(p2.typeNode)) {
                let tLit: usize = makeFloatLit(1.0 if jIdx == fIdx else 0.0, ln, cl);
                if (argsHead == 0) argsHead = tLit;
                else (argsTail as AstNode).next = tLit;
                argsTail = tLit;
                jIdx += 1;
              }
              p2Cur = p2.next;
            }
            let partCall: usize = makeCall(fnInfo.jvpNamePtr, fnInfo.jvpNameLen, argsHead, ln, cl);
            let scaled: usize = makeBinary(TK_STAR, makeIdent(aName, aLenBuf[0], ln, cl), partCall, ln, cl);
            emitBackprop(ctx, aCur, scaled, outBlk);
            fIdx += 1;
          }
          pCur = p.next;
          aCur = (aCur as AstNode).next;
        }
        return;
      }

      // Elementary math transcendentals
      if (e.firstChild != 0) {
        let isF64Buf: ptr<i32> = alloc(4) as ptr<i32>;
        let mKind: i32 = classifyMathCall(basePtr, baseLen, isF64Buf);
        if (mKind != 0) {
          let u: usize = e.firstChild;
          let lenBuf: ptr<i32> = alloc(4) as ptr<i32>;
          let isF64: i32 = isF64Buf[0];
          let aLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
          let aName: usize = nextVjpName(ctx, "__adj_" as usize, 6, aLenBuf);
          appendChild(outBlk, makeLetF64Stmt(aName, aLenBuf[0], adjExpr, ln, cl));
          let adjId: usize = makeIdent(aName, aLenBuf[0], ln, cl);
          if (mKind == 1) {
            let cp: usize = makeMathCallee(cal.namePtr, pfxLen, "cos" as usize, 3, isF64, lenBuf);
            emitBackprop(ctx, u, makeBinary(TK_STAR, adjId, makeCall1(cp, lenBuf[0], cloneSubtree(u, false), ln, cl), ln, cl), outBlk);
          } else if (mKind == 2) {
            let sp: usize = makeMathCallee(cal.namePtr, pfxLen, "sin" as usize, 3, isF64, lenBuf);
            emitBackprop(ctx, u, makeBinary(TK_STAR, adjId, makeUnaryNeg(makeCall1(sp, lenBuf[0], cloneSubtree(u, false), ln, cl), ln, cl), ln, cl), outBlk);
          } else if (mKind == 3) {
            emitBackprop(ctx, u, makeBinary(TK_STAR, adjId, makeCall1(cal.namePtr, cal.nameLen, cloneSubtree(u, false), ln, cl), ln, cl), outBlk);
          } else if (mKind == 4) {
            emitBackprop(ctx, u, makeBinary(TK_SLASH, adjId, cloneSubtree(u, false), ln, cl), outBlk);
          } else if (mKind == 5) {
            let sq: usize = makeCall1(cal.namePtr, cal.nameLen, cloneSubtree(u, false), ln, cl);
            emitBackprop(ctx, u, makeBinary(TK_SLASH, adjId, makeBinary(TK_STAR, makeFloatLit(2.0, ln, cl), sq, ln, cl), ln, cl), outBlk);
          } else if (mKind == 6) {
            let tLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
            let tName: usize = nextVjpName(ctx, "__th_" as usize, 5, tLenBuf);
            appendChild(outBlk, makeLetF64Stmt(tName, tLenBuf[0], makeCall1(cal.namePtr, cal.nameLen, cloneSubtree(u, false), ln, cl), ln, cl));
            let sech2: usize = makeBinary(TK_MINUS, makeFloatLit(1.0, ln, cl), makeBinary(TK_STAR, makeIdent(tName, tLenBuf[0], ln, cl), makeIdent(tName, tLenBuf[0], ln, cl), ln, cl), ln, cl);
            emitBackprop(ctx, u, makeBinary(TK_STAR, adjId, sech2, ln, cl), outBlk);
          } else if (mKind == 7) {
            let sLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
            let sName: usize = nextVjpName(ctx, "__sg_" as usize, 5, sLenBuf);
            appendChild(outBlk, makeLetF64Stmt(sName, sLenBuf[0], makeCall1(cal.namePtr, cal.nameLen, cloneSubtree(u, false), ln, cl), ln, cl));
            let sgId1: usize = makeIdent(sName, sLenBuf[0], ln, cl);
            let sgId2: usize = makeIdent(sName, sLenBuf[0], ln, cl);
            let ds: usize = makeBinary(TK_STAR, sgId1, makeBinary(TK_MINUS, makeFloatLit(1.0, ln, cl), sgId2, ln, cl), ln, cl);
            emitBackprop(ctx, u, makeBinary(TK_STAR, adjId, ds, ln, cl), outBlk);
          } else if (mKind == 8) {
            let uSq: usize = makeBinary(TK_STAR, cloneSubtree(u, false), cloneSubtree(u, false), ln, cl);
            emitBackprop(ctx, u, makeBinary(TK_SLASH, adjId, makeBinary(TK_PLUS, makeFloatLit(1.0, ln, cl), uSq, ln, cl), ln, cl), outBlk);
          }
          return;
        }
      }
    }
  }
}

function transformVjpBlock(ctx: VjpCtx, srcBlkPtr: usize, enclosingRevHead: usize, outRevHeadPtr: ptr<usize>): usize {
  let srcBlk: AstNode = srcBlkPtr as AstNode;
  let fwdBlk: usize = newNode(NK_BLOCK, srcBlk.line, srcBlk.col);
  let revHeadPtr: ptr<usize> = alloc(sizeof(usize)) as ptr<usize>;
  revHeadPtr[0] = 0;

  let cur: usize = srcBlk.firstChild;
  while (cur != 0) {
    let st: AstNode = cur as AstNode;
    let k: i32 = st.kind;
    let ln: i32 = st.line;
    let cl: i32 = st.col;

    if (k == NK_LET) {
      appendChild(fwdBlk, cloneSubtree(cur, false));
      if (isF64TypeNode(st.typeNode)) {
        let v: VjpVar = addVjpVar(ctx, st.namePtr, st.nameLen, -1);
        appendChild(fwdBlk, makeLetF64Stmt(v.bNamePtr, v.bNameLen, makeFloatLit(0.0, ln, cl), ln, cl));
        if (st.right != 0) {
          let rBlk: usize = newNode(NK_BLOCK, ln, cl);
          emitBackprop(ctx, st.right, makeIdent(v.bNamePtr, v.bNameLen, ln, cl), rBlk);
          prependNodeToList(revHeadPtr, rBlk);
        }
      }
    } else if (k == NK_EXPR_STMT && st.left != 0 && (st.left as AstNode).kind == NK_ASSIGN) {
      let inner: AstNode = st.left as AstNode;
      let cBinOp: i32 = compoundBinOp(inner.op);
      if ((inner.op == TK_EQ || cBinOp != 0) && inner.left != 0 && (inner.left as AstNode).kind == NK_IDENT) {
        let lhs: AstNode = inner.left as AstNode;
        let vp: usize = findVjpVar(ctx, lhs.namePtr, lhs.nameLen);
        if (vp != 0) {
          let v: VjpVar = vp as VjpVar;
          let sLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
          let sName: usize = nextVjpName(ctx, "__ad_s_" as usize, 7, sLenBuf);
          appendChild(fwdBlk, makeLetF64Stmt(sName, sLenBuf[0], makeIdent(v.namePtr, v.nameLen, ln, cl), ln, cl));
          appendChild(fwdBlk, cloneSubtree(cur, false));

          let rBlk: usize = newNode(NK_BLOCK, ln, cl);
          let btLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
          let btName: usize = nextVjpName(ctx, "__b_t_" as usize, 6, btLenBuf);
          appendChild(rBlk, makeLetF64Stmt(btName, btLenBuf[0], makeIdent(v.bNamePtr, v.bNameLen, ln, cl), ln, cl));
          appendChild(rBlk, makeAssignStmt(makeIdent(v.bNamePtr, v.bNameLen, ln, cl), makeFloatLit(0.0, ln, cl), ln, cl));
          let rhsClone: usize = makeBinary(cBinOp, cloneSubtree(inner.left, false), cloneSubtree(inner.right, false), ln, cl) if cBinOp != 0 else cloneSubtree(inner.right, false);
          substIdentInExpr(rhsClone, v.namePtr, v.nameLen, sName, sLenBuf[0]);
          let aliasPtr: usize = alloc(sizeof(VjpVar));
          let al: VjpVar = aliasPtr as VjpVar;
          al.namePtr = sName;
          al.nameLen = sLenBuf[0];
          al.bNamePtr = v.bNamePtr;
          al.bNameLen = v.bNameLen;
          al.paramIdx = -1;
          al.next = ctx.vars;
          ctx.vars = aliasPtr;
          emitBackprop(ctx, rhsClone, makeIdent(btName, btLenBuf[0], ln, cl), rBlk);
          prependNodeToList(revHeadPtr, rBlk);
        } else {
          appendChild(fwdBlk, cloneSubtree(cur, false));
        }
      } else {
        appendChild(fwdBlk, cloneSubtree(cur, false));
      }
    } else if (k == NK_IF) {
      let cLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
      let cName: usize = nextVjpName(ctx, "__ad_c_" as usize, 7, cLenBuf);
      appendChild(fwdBlk, makeLetBoolStmt(cName, cLenBuf[0], cloneSubtree(st.left, false), ln, cl));

      // Combine local revHead + enclosingRevHead for any early return inside branches
      let combBlk: usize = newNode(NK_BLOCK, ln, cl);
      appendClonedListToBlock(combBlk, revHeadPtr[0]);
      appendClonedListToBlock(combBlk, enclosingRevHead);
      let combHead: usize = (combBlk as AstNode).firstChild;

      let thenRevPtr: ptr<usize> = alloc(sizeof(usize)) as ptr<usize>;
      thenRevPtr[0] = 0;
      let fwdThen: usize = transformVjpBlock(ctx, st.right, combHead, thenRevPtr) if st.right != 0 else newNode(NK_BLOCK, ln, cl);

      let elseRevPtr: ptr<usize> = alloc(sizeof(usize)) as ptr<usize>;
      elseRevPtr[0] = 0;
      let fwdElse: usize = 0;
      if (st.extra != 0) {
        let exNode: AstNode = st.extra as AstNode;
        let srcElseBlk: usize = st.extra;
        if (exNode.kind != NK_BLOCK) {
          srcElseBlk = newNode(NK_BLOCK, exNode.line, exNode.col);
          appendChild(srcElseBlk, cloneSubtree(st.extra, false));
        }
        fwdElse = transformVjpBlock(ctx, srcElseBlk, combHead, elseRevPtr);
      }

      let fwdIf: usize = newNode(NK_IF, ln, cl);
      let fi: AstNode = fwdIf as AstNode;
      fi.left = makeIdent(cName, cLenBuf[0], ln, cl);
      fi.right = fwdThen;
      fi.extra = fwdElse;
      appendChild(fwdBlk, fwdIf);

      let revThenBlk: usize = newNode(NK_BLOCK, ln, cl);
      appendClonedListToBlock(revThenBlk, thenRevPtr[0]);
      let revElseBlk: usize = 0;
      if (elseRevPtr[0] != 0) {
        revElseBlk = newNode(NK_BLOCK, ln, cl);
        appendClonedListToBlock(revElseBlk, elseRevPtr[0]);
      }
      let revIf: usize = newNode(NK_IF, ln, cl);
      let ri: AstNode = revIf as AstNode;
      ri.left = makeIdent(cName, cLenBuf[0], ln, cl);
      ri.right = revThenBlk;
      ri.extra = revElseBlk;
      prependNodeToList(revHeadPtr, revIf);
    } else if (k == NK_RETURN) {
      let rLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
      let rName: usize = nextVjpName(ctx, "__ad_ret_" as usize, 9, rLenBuf);
      appendChild(fwdBlk, makeLetF64Stmt(rName, rLenBuf[0], cloneSubtree(st.left, false), ln, cl));

      emitBackprop(ctx, st.left, makeFloatLit(1.0, ln, cl), fwdBlk);
      appendClonedListToBlock(fwdBlk, revHeadPtr[0]);
      appendClonedListToBlock(fwdBlk, enclosingRevHead);

      let pv: usize = ctx.vars;
      while (pv != 0) {
        let v: VjpVar = pv as VjpVar;
        if (v.paramIdx >= 0) {
          let dst: usize = makeIndex(makeIdent(ctx.outGradPtr, ctx.outGradLen, ln, cl), v.paramIdx, ln, cl);
          appendChild(fwdBlk, makeAssignStmt(dst, makeIdent(v.bNamePtr, v.bNameLen, ln, cl), ln, cl));
        }
        pv = v.next;
      }

      let retNode: usize = newNode(NK_RETURN, ln, cl);
      (retNode as AstNode).left = makeIdent(rName, rLenBuf[0], ln, cl);
      appendChild(fwdBlk, retNode);
    } else {
      appendChild(fwdBlk, cloneSubtree(cur, false));
    }

    cur = st.next;
  }

  outRevHeadPtr[0] = revHeadPtr[0];
  return fwdBlk;
}

function buildVjpFn(origFnPtr: usize, fnsHead: usize, jvpNamePtr: usize, jvpNameLen: i32): usize {
  let orig: AstNode = origFnPtr as AstNode;
  let vjpPtr: usize = cloneSubtree(origFnPtr, false);
  let vjp: AstNode = vjpPtr as AstNode;

  let pfxLen: i32 = modPrefixLen(orig.namePtr, orig.nameLen);
  let baseNamePtr: usize = orig.namePtr + (pfxLen as usize);
  let baseNameLen: i32 = orig.nameLen - pfxLen;

  let vjpLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
  vjp.namePtr = makeSuffixedName(baseNamePtr, baseNameLen, "__vjp" as usize, 5, vjpLenBuf);
  vjp.nameLen = vjpLenBuf[0];
  vjp.op = vjp.op | 1; // export
  vjp.typeNode = 0;

  let ctxPtr: usize = alloc(sizeof(VjpCtx));
  let ctx: VjpCtx = ctxPtr as VjpCtx;
  ctx.vars = 0;
  ctx.fns = fnsHead;
  ctx.nextId = 0;
  ctx.outGradPtr = "__ad_out_grad" as usize;
  ctx.outGradLen = 13;

  let pCur: usize = vjp.firstChild;
  let lastParam: usize = 0;
  let numF64Params: i32 = 0;
  let ptrParamsHead: usize = 0;
  let ptrParamsTail: usize = 0;
  while (pCur != 0) {
    let p: AstNode = pCur as AstNode;
    if (p.kind == NK_PARAM && isF64TypeNode(p.typeNode)) {
      addVjpVar(ctx, p.namePtr, p.nameLen, numF64Params);
      numF64Params += 1;
    } else if (p.kind == NK_PARAM && isPtrF64TypeNode(p.typeNode)) {
      let bv: VjpVar = addVjpVar(ctx, p.namePtr, p.nameLen, -2);
      let bp: usize = newNode(NK_PARAM, p.line, p.col);
      let bpd: AstNode = bp as AstNode;
      bpd.namePtr = bv.bNamePtr;
      bpd.nameLen = bv.bNameLen;
      bpd.typeNode = makePtrF64Type(p.line, p.col);
      if (ptrParamsHead == 0) ptrParamsHead = bp;
      else (ptrParamsTail as AstNode).next = bp;
      ptrParamsTail = bp;
    }
    lastParam = pCur;
    pCur = p.next;
  }

  if (ptrParamsHead != 0) {
    if (lastParam == 0) vjp.firstChild = ptrParamsHead;
    else (lastParam as AstNode).next = ptrParamsHead;
    lastParam = ptrParamsTail;
  }

  if (numF64Params > 0 || ptrParamsHead == 0) {
    let outParam: usize = newNode(NK_PARAM, orig.line, orig.col);
    let opd: AstNode = outParam as AstNode;
    opd.namePtr = ctx.outGradPtr;
    opd.nameLen = ctx.outGradLen;
    opd.typeNode = makePtrF64Type(orig.line, orig.col);
    if (lastParam == 0) vjp.firstChild = outParam;
    else (lastParam as AstNode).next = outParam;
  }

  if (vjp.right != 0) {
    if (hasLoopStmt(vjp.right)) {
      // Loop fallback: populate outGrad[k] via unit-seed JVP calls, then run primal body.
      let origBlk: AstNode = vjp.right as AstNode;
      let newBlk: usize = newNode(NK_BLOCK, origBlk.line, origBlk.col);
      let k: i32 = 0;
      while (k < numF64Params) {
        let argsHead: usize = 0;
        let argsTail: usize = 0;
        let pc: usize = orig.firstChild;
        while (pc != 0) {
          let pn: AstNode = pc as AstNode;
          if (pn.kind == NK_PARAM) {
            let argId: usize = makeIdent(pn.namePtr, pn.nameLen, orig.line, orig.col);
            if (argsHead == 0) argsHead = argId;
            else (argsTail as AstNode).next = argId;
            argsTail = argId;
          }
          pc = pn.next;
        }
        let j: i32 = 0;
        while (j < numF64Params) {
          let tLit: usize = makeFloatLit(1.0 if j == k else 0.0, orig.line, orig.col);
          if (argsHead == 0) argsHead = tLit;
          else (argsTail as AstNode).next = tLit;
          argsTail = tLit;
          j += 1;
        }
        let jvpCall: usize = makeCall(jvpNamePtr, jvpNameLen, argsHead, orig.line, orig.col);
        let dst: usize = makeIndex(makeIdent(ctx.outGradPtr, ctx.outGradLen, orig.line, orig.col), k, orig.line, orig.col);
        appendChild(newBlk, makeAssignStmt(dst, jvpCall, orig.line, orig.col));
        k += 1;
      }
      let oc: usize = origBlk.firstChild;
      while (oc != 0) {
        let nextOc: usize = (oc as AstNode).next;
        (oc as AstNode).next = 0;
        appendChild(newBlk, oc);
        oc = nextOc;
      }
      vjp.right = newBlk;
    } else {
      let dummyRevPtr: ptr<usize> = alloc(sizeof(usize)) as ptr<usize>;
      dummyRevPtr[0] = 0;
      let vjpBlk: usize = transformVjpBlock(ctx, vjp.right, 0, dummyRevPtr);
      // Prepend zero-initialized parameter adjoints `__b_<param>: f64 = 0.0` at top of vjpBlk
      let pv: usize = ctx.vars;
      while (pv != 0) {
        let v: VjpVar = pv as VjpVar;
        if (v.paramIdx >= 0) {
          let initB: usize = makeLetF64Stmt(v.bNamePtr, v.bNameLen, makeFloatLit(0.0, orig.line, orig.col), orig.line, orig.col);
          let vb: AstNode = vjpBlk as AstNode;
          (initB as AstNode).next = vb.firstChild;
          vb.firstChild = initB;
        }
        pv = v.next;
      }
      vjp.right = vjpBlk;
    }
  }

  return vjpPtr;
}

function buildHvpFn(origFnPtr: usize, fnsHead: usize, vjpFnPtr: usize): usize {
  let orig: AstNode = origFnPtr as AstNode;
  let hvpPtr: usize = cloneSubtree(vjpFnPtr, false);
  let hvp: AstNode = hvpPtr as AstNode;

  let pfxLen: i32 = modPrefixLen(orig.namePtr, orig.nameLen);
  let baseNamePtr: usize = orig.namePtr + (pfxLen as usize);
  let baseNameLen: i32 = orig.nameLen - pfxLen;

  let hvpLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
  hvp.namePtr = makeSuffixedName(baseNamePtr, baseNameLen, "__hvp" as usize, 5, hvpLenBuf);
  hvp.nameLen = hvpLenBuf[0];
  hvp.op = hvp.op | 1; // export
  hvp.typeNode = 0;

  let ctxPtr: usize = alloc(sizeof(AdCtx));
  let ctx: AdCtx = ctxPtr as AdCtx;
  ctx.vars = 0;
  ctx.fns = fnsHead;
  ctx.hvpMode = 1;

  // Rebuild parameter list: [orig params..., __d_<f64_or_ptr_params>..., __ad_out_hvp: ptr<f64>]
  let newParamsHead: usize = 0;
  let newParamsTail: usize = 0;
  let tangentParams: usize = 0;
  let tangentTail: usize = 0;
  let outHvpParam: usize = 0;

  let pCur: usize = hvp.firstChild;
  while (pCur != 0) {
    let p: AstNode = pCur as AstNode;
    let nxtP: usize = p.next;
    p.next = 0;
    if (p.kind == NK_PARAM && sliceEq(p.namePtr, p.nameLen, "__ad_out_grad" as usize, 13)) {
      p.namePtr = "__ad_out_hvp" as usize;
      p.nameLen = 12;
      outHvpParam = pCur;
    } else {
      if (newParamsHead == 0) newParamsHead = pCur;
      else (newParamsTail as AstNode).next = pCur;
      newParamsTail = pCur;

      if (p.kind == NK_PARAM && isF64TypeNode(p.typeNode)) {
        let v: AdVar = addAdVar(ctx, p.namePtr, p.nameLen, 0);
        let tp: usize = newNode(NK_PARAM, p.line, p.col);
        let tpd: AstNode = tp as AstNode;
        tpd.namePtr = v.dNamePtr;
        tpd.nameLen = v.dNameLen;
        tpd.typeNode = makeF64Type(p.line, p.col);
        if (tangentParams == 0) tangentParams = tp;
        else (tangentTail as AstNode).next = tp;
        tangentTail = tp;
      } else if (p.kind == NK_PARAM && isPtrF64TypeNode(p.typeNode)) {
        let v: AdVar = addAdVar(ctx, p.namePtr, p.nameLen, 1);
        let tp: usize = newNode(NK_PARAM, p.line, p.col);
        let tpd: AstNode = tp as AstNode;
        tpd.namePtr = v.dNamePtr;
        tpd.nameLen = v.dNameLen;
        tpd.typeNode = makePtrF64Type(p.line, p.col);
        if (tangentParams == 0) tangentParams = tp;
        else (tangentTail as AstNode).next = tp;
        tangentTail = tp;
      }
    }
    pCur = nxtP;
  }

  if (tangentParams != 0) {
    if (newParamsHead == 0) newParamsHead = tangentParams;
    else (newParamsTail as AstNode).next = tangentParams;
    newParamsTail = tangentTail;
  }
  if (outHvpParam != 0) {
    if (newParamsHead == 0) newParamsHead = outHvpParam;
    else (newParamsTail as AstNode).next = outHvpParam;
  }
  hvp.firstChild = newParamsHead;

  if (hvp.right != 0) {
    transformStmtList(ctx, hvp.right);
  }
  return hvpPtr;
}

function buildLoopHvpFn(origFnPtr: usize, jvpFnPtr: usize, jvpNamePtr: usize, jvpNameLen: i32): usize {
  let orig: AstNode = origFnPtr as AstNode;
  let numF64: i32 = 0;
  let hasPtr: bool = false;
  let pc0: usize = orig.firstChild;
  while (pc0 != 0) {
    let pn0: AstNode = pc0 as AstNode;
    if (pn0.kind == NK_PARAM) {
      if (isF64TypeNode(pn0.typeNode)) numF64 += 1;
      else if (isPtrF64TypeNode(pn0.typeNode)) hasPtr = true;
    }
    pc0 = pn0.next;
  }
  if (numF64 == 0 || hasPtr) return 0;

  let hvpPtr: usize = cloneSubtree(jvpFnPtr, false);
  let hvp: AstNode = hvpPtr as AstNode;
  let pfxLen: i32 = modPrefixLen(orig.namePtr, orig.nameLen);
  let baseNamePtr: usize = orig.namePtr + (pfxLen as usize);
  let baseNameLen: i32 = orig.nameLen - pfxLen;

  let hvpLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
  hvp.namePtr = makeSuffixedName(baseNamePtr, baseNameLen, "__hvp" as usize, 5, hvpLenBuf);
  hvp.nameLen = hvpLenBuf[0];
  hvp.op = hvp.op | 1;
  hvp.typeNode = 0;

  let outParam: usize = newNode(NK_PARAM, orig.line, orig.col);
  let opd: AstNode = outParam as AstNode;
  opd.namePtr = "__ad_out_hvp" as usize;
  opd.nameLen = 12;
  opd.typeNode = makePtrF64Type(orig.line, orig.col);
  appendChild(hvpPtr, outParam);

  let ln: i32 = orig.line;
  let cl: i32 = orig.col;
  let blk: usize = newNode(NK_BLOCK, ln, cl);
  let eps: f64 = 1.0e-5;
  let inv2Eps: f64 = 0.5 / eps;

  // For each scalar f64 param k: __ad_out_hvp[k] = (jvp(x + eps*e_k, v) - jvp(x - eps*e_k, v)) / (2*eps)
  let k: i32 = 0;
  while (k < numF64) {
    let argsPHead: usize = 0;
    let argsPTail: usize = 0;
    let argsMHead: usize = 0;
    let argsMTail: usize = 0;
    let jCur: usize = (jvpFnPtr as AstNode).firstChild if jvpFnPtr != 0 else 0;
    let fIdx: i32 = 0;
    while (jCur != 0) {
      let jp: AstNode = jCur as AstNode;
      if (jp.kind == NK_PARAM) {
        let argP: usize = makeIdent(jp.namePtr, jp.nameLen, ln, cl);
        let argM: usize = makeIdent(jp.namePtr, jp.nameLen, ln, cl);
        if (isF64TypeNode(jp.typeNode)) {
          if (fIdx == k) {
            argP = makeBinary(TK_PLUS, argP, makeFloatLit(eps, ln, cl), ln, cl);
            argM = makeBinary(TK_MINUS, argM, makeFloatLit(eps, ln, cl), ln, cl);
          }
          fIdx += 1;
        }
        if (argsPHead == 0) argsPHead = argP;
        else (argsPTail as AstNode).next = argP;
        argsPTail = argP;
        if (argsMHead == 0) argsMHead = argM;
        else (argsMTail as AstNode).next = argM;
        argsMTail = argM;
      }
      jCur = jp.next;
    }
    let callP: usize = makeCall(jvpNamePtr, jvpNameLen, argsPHead, ln, cl);
    let callM: usize = makeCall(jvpNamePtr, jvpNameLen, argsMHead, ln, cl);
    let diff: usize = makeBinary(TK_STAR, makeBinary(TK_MINUS, callP, callM, ln, cl), makeFloatLit(inv2Eps, ln, cl), ln, cl);
    let dst: usize = makeIndex(makeIdent("__ad_out_hvp" as usize, 12, ln, cl), k, ln, cl);
    appendChild(blk, makeAssignStmt(dst, diff, ln, cl));
    k += 1;
  }

  // Return directional derivative foo__jvp(x..., v...)
  let retArgsHead: usize = 0;
  let retArgsTail: usize = 0;
  let jCur2: usize = (jvpFnPtr as AstNode).firstChild if jvpFnPtr != 0 else 0;
  while (jCur2 != 0) {
    let jp2: AstNode = jCur2 as AstNode;
    if (jp2.kind == NK_PARAM) {
      let a2: usize = makeIdent(jp2.namePtr, jp2.nameLen, ln, cl);
      if (retArgsHead == 0) retArgsHead = a2;
      else (retArgsTail as AstNode).next = a2;
      retArgsTail = a2;
    }
    jCur2 = jp2.next;
  }
  let retNode: usize = newNode(NK_RETURN, ln, cl);
  (retNode as AstNode).left = makeCall(jvpNamePtr, jvpNameLen, retArgsHead, ln, cl);
  appendChild(blk, retNode);
  hvp.right = blk;
  return hvpPtr;
}

export function autodiffProgram(progPtr: usize): void {
  if (progPtr == 0) return;
  let prog: AstNode = progPtr as AstNode;

  // Pass 1: collect all @autodiff functions so nested calls resolve regardless of declaration order
  let fnsHead: usize = 0;
  let fnsTail: usize = 0;
  let cur: usize = prog.firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && (hasAutodiffAnnotation(d.typeNode) || findCustomVjpBwd(d.typeNode) != 0)) {
      let pfxLen: i32 = modPrefixLen(d.namePtr, d.nameLen);
      let basePtr: usize = d.namePtr + (pfxLen as usize);
      let baseLen: i32 = d.nameLen - pfxLen;
      let jvpLenBuf: ptr<i32> = alloc(4) as ptr<i32>;
      let jvpNamePtr: usize = makeSuffixedName(basePtr, baseLen, "__jvp" as usize, 5, jvpLenBuf);

      let infoPtr: usize = alloc(sizeof(AdFnInfo));
      let info: AdFnInfo = infoPtr as AdFnInfo;
      info.baseNamePtr = basePtr;
      info.baseNameLen = baseLen;
      info.origFnPtr = cur;
      info.jvpNamePtr = jvpNamePtr;
      info.jvpNameLen = jvpLenBuf[0];
      info.next = 0;
      if (fnsHead == 0) fnsHead = infoPtr;
      else (fnsTail as AdFnInfo).next = infoPtr;
      fnsTail = infoPtr;
    }
    cur = d.next;
  }

  if (fnsHead == 0) return;

  // Pass 2: synthesize foo__jvp and foo__vjp for each @autodiff function
  let generatedHead: usize = 0;
  let generatedTail: usize = 0;
  let fCur: usize = fnsHead;
  while (fCur != 0) {
    let info: AdFnInfo = fCur as AdFnInfo;
    let origNode: AstNode = info.origFnPtr as AstNode;
    let customBwd: usize = findCustomVjpBwd(origNode.typeNode);
    let _isCheckpointed: bool = hasCheckpointAnnotation(origNode.typeNode);
    let jvpFn: usize = 0;
    let vjpFn: usize = 0;

    if (customBwd != 0) {
      vjpFn = buildCustomVjpWrapper(progPtr, info.origFnPtr, customBwd);
      if (generatedHead == 0) generatedHead = vjpFn;
      else (generatedTail as AstNode).next = vjpFn;
      generatedTail = vjpFn;
      if (hasAutodiffAnnotation(origNode.typeNode)) {
        jvpFn = buildJvpFn(info.origFnPtr, fnsHead);
        (generatedTail as AstNode).next = jvpFn;
        generatedTail = jvpFn;
      }
    } else {
      jvpFn = buildJvpFn(info.origFnPtr, fnsHead);
      if (generatedHead == 0) generatedHead = jvpFn;
      else (generatedTail as AstNode).next = jvpFn;
      generatedTail = jvpFn;

      vjpFn = buildVjpFn(info.origFnPtr, fnsHead, info.jvpNamePtr, info.jvpNameLen);
      (generatedTail as AstNode).next = vjpFn;
      generatedTail = vjpFn;

      if (origNode.right != 0 && !hasLoopStmt(origNode.right)) {
        let hvpFn: usize = buildHvpFn(info.origFnPtr, fnsHead, vjpFn);
        (generatedTail as AstNode).next = hvpFn;
        generatedTail = hvpFn;
      } else if (origNode.right != 0 && hasLoopStmt(origNode.right)) {
        let loopHvp: usize = buildLoopHvpFn(info.origFnPtr, jvpFn, info.jvpNamePtr, info.jvpNameLen);
        if (loopHvp != 0) {
          (generatedTail as AstNode).next = loopHvp;
          generatedTail = loopHvp;
        }
      }
    }

    if (vjpFn != 0 && isF64TypeNode(origNode.extra)) {
      let vgFn: usize = buildValueAndGradFn(info.origFnPtr, vjpFn);
      (generatedTail as AstNode).next = vgFn;
      generatedTail = vgFn;
    }

    fCur = info.next;
  }

  let gCur: usize = generatedHead;
  while (gCur != 0) {
    let gNext: usize = (gCur as AstNode).next;
    (gCur as AstNode).next = 0;
    appendChild(progPtr, gCur);
    gCur = gNext;
  }
}
