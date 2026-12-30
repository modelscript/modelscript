// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-heap stackless generator lowering (`function* name(...): ElemTy { ... yield expr; ... }`).
// Transforms each generator function into:
//   - an inline value `struct name__Gen` holding `__state: i32`, `__done: bool`, parameters, and hoisted locals
//   - `name__Gen.next(): ElemTy?` driving the state machine
//   - `name__Gen.iter(): name__Gen` returning `this` (enables `for (x in name(...))`)
//   - `function name(...): name__Gen` returning the initial generator value struct.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileId } from "../diag";
import {
  AstNode,
  DECL_FLAG_ASYNC,
  DECL_FLAG_GENERATOR,
  NodeKind,
  appendChild,
  makeBlock,
  makeBool,
  makeField,
  makeIdent,
  makeInt,
  makeLet,
  makeMember,
  makeProp,
  makeType,
  newNode,
} from "../ir/ast";
import { cloneAstTree } from "../ir/clone";
import { TK_EQ, TK_EQEQ } from "../parse/tokens";
import { hoistMethods } from "./decls";

function genNameEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  if (aLen != bLen || aLen <= 0) return false;
  return bytesSliceEqual(aPtr, aLen as usize, bPtr, bLen as usize);
}

function makeGenStructName(fnNamePtr: usize, fnNameLen: i32): ByteBuffer {
  let buf = new ByteBuffer(fnNameLen + 6);
  unsafe { buf.writeBytes(fnNamePtr as u8*, fnNameLen as isize); }
  buf.writeString("__Gen" as u8*);
  return buf;
}

function makeAsyncGenStructName(fnNamePtr: usize, fnNameLen: i32): ByteBuffer {
  let buf = new ByteBuffer(fnNameLen + 11);
  unsafe { buf.writeBytes(fnNamePtr as u8*, fnNameLen as isize); }
  buf.writeString("__AsyncGen" as u8*);
  return buf;
}

function makeGenLocalName(prefix: u8*, id: i32): ByteBuffer {
  let buf = new ByteBuffer(24);
  buf.writeString(prefix);
  buf.writeDecimalI32(id);
  return buf;
}

function makeGenHoistedName(id: i32, srcPtr: usize, srcLen: i32): ByteBuffer {
  let buf = new ByteBuffer(srcLen + 20);
  buf.writeString("__gloc_" as u8*);
  buf.writeDecimalI32(id);
  buf.writeByte('_' as u8);
  unsafe { buf.writeBytes(srcPtr as u8*, srcLen as isize); }
  return buf;
}

function makeGenThisMember(fieldPtr: usize, fieldLen: i32, line: i32, col: i32): AstNode {
  return makeMember(makeIdent("this" as usize, 4, line, col), fieldPtr, fieldLen, line, col);
}

function makeGenAssign(lhs: AstNode, rhs: AstNode, line: i32, col: i32): AstNode {
  let a = newNode(NodeKind.Assign, line, col);
  a.op = TK_EQ;
  a.left = lhs;
  a.right = rhs;
  let es = newNode(NodeKind.ExprStmt, line, col);
  es.left = a;
  return es;
}

function makeGenReturnNull(line: i32, col: i32): AstNode {
  let r = newNode(NodeKind.Return, line, col);
  r.left = newNode(NodeKind.Null, line, col);
  return r;
}

function makeGenOptType(elemTy: AstNode, line: i32, col: i32): AstNode {
  let opt = makeType("opt" as usize, 3, line, col);
  appendChild(opt, cloneAstTree(elemTy, 0));
  return opt;
}

function cloneGenAnnotations(ann: AstNode?): AstNode? {
  let head: AstNode? = null;
  let tail: AstNode? = null;
  let cur = ann;
  while (cur != null) {
    let cp = cloneAstTree(cur, 0);
    if (cp != null) {
      cp.next = null;
      if (head == null) {
        head = cp;
        tail = cp;
      } else if (tail != null) {
        let t = tail;
        t.next = cp;
        tail = cp;
      }
    }
    cur = cur.next;
  }
  return head;
}

function isReservedGenFieldName(ptr: usize, len: i32): bool {
  return (
    genNameEq(ptr, len, "__state" as usize, 7) ||
    genNameEq(ptr, len, "__done" as usize, 6)
  );
}

function findFirstYield(node: AstNode?): AstNode? {
  if (node == null) return null;
  if (node.kind == NodeKind.Yield) return node;
  if (node.kind == NodeKind.Fn || node.kind == NodeKind.Lambda) return null;
  let l = findFirstYield(node.left);
  if (l != null) return l;
  let r = findFirstYield(node.right);
  if (r != null) return r;
  let e = findFirstYield(node.extra);
  if (e != null) return e;
  let ch = node.firstChild;
  while (ch != null) {
    let f = findFirstYield(ch);
    if (f != null) return f;
    ch = ch.next;
  }
  return null;
}

function hasYield(node: AstNode?): bool {
  return findFirstYield(node) != null;
}

class GenScopeEntry {
  srcPtr: usize;
  srcLen: i32;
  fieldPtr: usize;
  fieldLen: i32;
  typeNode: AstNode?;
  isMarker: bool;
  next: GenScopeEntry?;

  constructor(
    srcPtr: usize,
    srcLen: i32,
    fieldPtr: usize,
    fieldLen: i32,
    typeNode: AstNode?,
    isMarker: bool,
    next: GenScopeEntry?
  ) {
    this.srcPtr = srcPtr;
    this.srcLen = srcLen;
    this.fieldPtr = fieldPtr;
    this.fieldLen = fieldLen;
    this.typeNode = typeNode;
    this.isMarker = isMarker;
    this.next = next;
  }
}

class GenState {
  id: i32;
  body: AstNode;
  next: GenState?;

  constructor(id: i32, body: AstNode) {
    this.id = id;
    this.body = body;
    this.next = null;
  }
}

class GenLowerCtx {
  genStruct: AstNode;
  elemTy: AstNode;
  fnFileId: i32;
  statesHead: GenState?;
  statesTail: GenState?;
  curState: GenState;
  nextStateId: i32;
  nextLocId: i32;
  nextTmpId: i32;
  curScope: GenScopeEntry?;
  allocNamesHead: GenScopeEntry?;

  constructor(genStruct: AstNode, elemTy: AstNode, fileId: i32, line: i32, col: i32) {
    this.genStruct = genStruct;
    this.elemTy = elemTy;
    this.fnFileId = fileId;
    this.statesHead = null;
    this.statesTail = null;
    this.nextStateId = 0;
    this.nextLocId = 0;
    this.nextTmpId = 0;
    this.curScope = null;
    this.allocNamesHead = null;
    let init = new GenState(0, makeBlock(line, col));
    this.nextStateId = 1;
    this.statesHead = init;
    this.statesTail = init;
    this.curState = init;
  }

  newState(line: i32, col: i32): GenState {
    let st = new GenState(this.nextStateId, makeBlock(line, col));
    this.nextStateId += 1;
    if (this.statesTail == null) {
      this.statesHead = st;
      this.statesTail = st;
    } else {
      this.statesTail.next = st;
      this.statesTail = st;
    }
    return st;
  }

  emit(stmt: AstNode): void {
    appendChild(this.curState.body, stmt);
  }

  emitJump(targetId: i32, line: i32, col: i32): void {
    this.emit(makeGenAssign(makeGenThisMember("__state" as usize, 7, line, col), makeInt(targetId, line, col), line, col));
    this.emit(newNode(NodeKind.Continue, line, col));
  }

  emitDoneAndReturnNull(line: i32, col: i32): void {
    this.emit(makeGenAssign(makeGenThisMember("__state" as usize, 7, line, col), makeInt(-1, line, col), line, col));
    this.emit(makeGenAssign(makeGenThisMember("__done" as usize, 6, line, col), makeBool(1, line, col), line, col));
    this.emit(makeGenReturnNull(line, col));
  }

  findScope(ptr: usize, len: i32): GenScopeEntry? {
    let cur = this.curScope;
    while (cur != null) {
      if (!cur.isMarker && genNameEq(cur.srcPtr, cur.srcLen, ptr, len)) return cur;
      cur = cur.next;
    }
    return null;
  }

  hasAllocatedField(ptr: usize, len: i32): bool {
    let cur = this.allocNamesHead;
    while (cur != null) {
      if (genNameEq(cur.fieldPtr, cur.fieldLen, ptr, len)) return true;
      cur = cur.next;
    }
    return false;
  }

  pushScopeMarker(): GenScopeEntry? {
    return this.curScope;
  }

  popToMarker(marker: GenScopeEntry?): void {
    this.curScope = marker;
  }

  inferType(expr: AstNode?, line: i32, col: i32): AstNode {
    if (expr != null) {
      if (expr.kind == NodeKind.Bool) return makeType("bool" as usize, 4, line, col);
      if (expr.kind == NodeKind.Float) return makeType("f64" as usize, 3, line, col);
      if (expr.kind == NodeKind.Str) return makeType("String" as usize, 6, line, col);
      if (expr.kind == NodeKind.Ident) {
        let sc = this.findScope(expr.namePtr, expr.nameLen);
        if (sc != null && sc.typeNode != null) {
          let ct = cloneAstTree(sc.typeNode, 0);
          if (ct != null) return ct;
        }
      }
      if (expr.kind == NodeKind.Cast && expr.extra != null) {
        let ct2 = cloneAstTree(expr.extra, 0);
        if (ct2 != null) return ct2;
      }
    }
    return makeType("i32" as usize, 3, line, col);
  }

  allocHoisted(srcPtr: usize, srcLen: i32, tyNode: AstNode?, line: i32, col: i32): GenScopeEntry {
    let fPtr = srcPtr;
    let fLen = srcLen;
    if (this.hasAllocatedField(fPtr, fLen) || isReservedGenFieldName(fPtr, fLen)) {
      let fresh = makeGenHoistedName(this.nextLocId, srcPtr, srcLen);
      this.nextLocId += 1;
      fPtr = fresh.data as usize;
      fLen = fresh.len as i32;
    }
    let ty = cloneAstTree(tyNode, 0) if tyNode != null else makeType("i32" as usize, 3, line, col);
    appendChild(this.genStruct, makeField(fPtr, fLen, ty, line, col));
    let reg = new GenScopeEntry(srcPtr, srcLen, fPtr, fLen, cloneAstTree(ty, 0), false, this.allocNamesHead);
    this.allocNamesHead = reg;
    let sc = new GenScopeEntry(srcPtr, srcLen, fPtr, fLen, cloneAstTree(ty, 0), false, this.curScope);
    this.curScope = sc;
    return sc;
  }

  rewriteExpr(node: AstNode?): AstNode? {
    if (node == null) return null;
    let k = node.kind;
    if (k == NodeKind.Ident && node.nameLen > 0) {
      let sc = this.findScope(node.namePtr, node.nameLen);
      if (sc != null) {
        return makeGenThisMember(sc.fieldPtr, sc.fieldLen, node.line, node.col);
      }
      return node;
    }
    if (k == NodeKind.Member) {
      node.left = this.rewriteExpr(node.left);
      return node;
    }
    if (k == NodeKind.Prop) {
      node.right = this.rewriteExpr(node.right);
      return node;
    }
    if (k == NodeKind.Lambda) {
      return node;
    }
    node.left = this.rewriteExpr(node.left);
    node.right = this.rewriteExpr(node.right);
    if (k != NodeKind.Cast && k != NodeKind.Is) {
      node.extra = this.rewriteExpr(node.extra);
    }
    let prev: AstNode? = null;
    let ch = node.firstChild;
    while (ch != null) {
      let nxt = ch.next;
      ch.next = null;
      let rw = this.rewriteExpr(ch);
      if (rw != null) {
        rw.next = nxt;
        if (prev == null) node.firstChild = rw;
        else prev.next = rw;
        prev = rw;
      }
      ch = nxt;
    }
    return node;
  }

  rewriteStmtInPlace(stmt: AstNode?): void {
    if (stmt == null) return;
    let k = stmt.kind;
    if (k == NodeKind.Block) {
      let ch = stmt.firstChild;
      while (ch != null) {
        this.rewriteStmtInPlace(ch);
        ch = ch.next;
      }
      return;
    }
    if (k == NodeKind.Let) {
      stmt.right = this.rewriteExpr(stmt.right);
      return;
    }
    if (k == NodeKind.ExprStmt) {
      stmt.left = this.rewriteExpr(stmt.left);
      return;
    }
    if (k == NodeKind.If) {
      stmt.left = this.rewriteExpr(stmt.left);
      this.rewriteStmtInPlace(stmt.right);
      this.rewriteStmtInPlace(stmt.extra);
      return;
    }
    if (k == NodeKind.While) {
      stmt.left = this.rewriteExpr(stmt.left);
      this.rewriteStmtInPlace(stmt.right);
      return;
    }
    if (k == NodeKind.For) {
      if (stmt.firstChild != null) this.rewriteStmtInPlace(stmt.firstChild);
      stmt.left = this.rewriteExpr(stmt.left);
      stmt.right = this.rewriteExpr(stmt.right);
      this.rewriteStmtInPlace(stmt.extra);
      return;
    }
    if (k == NodeKind.Return) {
      let rln = stmt.line;
      let rcl = stmt.col;
      stmt.kind = NodeKind.Block;
      stmt.left = null;
      stmt.right = null;
      stmt.extra = null;
      stmt.firstChild = null;
      appendChild(stmt, makeGenAssign(makeGenThisMember("__state" as usize, 7, rln, rcl), makeInt(-1, rln, rcl), rln, rcl));
      appendChild(stmt, makeGenAssign(makeGenThisMember("__done" as usize, 6, rln, rcl), makeBool(1, rln, rcl), rln, rcl));
      appendChild(stmt, makeGenReturnNull(rln, rcl));
      return;
    }
    stmt.left = this.rewriteExpr(stmt.left);
    stmt.right = this.rewriteExpr(stmt.right);
    stmt.extra = this.rewriteExpr(stmt.extra);
  }

  lowerStmtList(first: AstNode?, breakTarget: i32, contTarget: i32): void {
    let cur = first;
    while (cur != null) {
      let nxt = cur.next;
      cur.next = null;
      this.lowerStmt(cur, breakTarget, contTarget);
      cur = nxt;
    }
  }

  lowerStmt(stmt: AstNode, breakTarget: i32, contTarget: i32): void {
    let k = stmt.kind;
    let ln = stmt.line;
    let cl = stmt.col;

    if (k == NodeKind.Block) {
      let marker = this.pushScopeMarker();
      this.lowerStmtList(stmt.firstChild, breakTarget, contTarget);
      this.popToMarker(marker);
      return;
    }

    if (k == NodeKind.Let && stmt.nameLen > 0) {
      let rwInit = this.rewriteExpr(stmt.right);
      let varTy = stmt.typeNode if stmt.typeNode != null else this.inferType(stmt.right, ln, cl);
      let sc = this.allocHoisted(stmt.namePtr, stmt.nameLen, varTy, ln, cl);
      if (rwInit != null) {
        this.emit(makeGenAssign(makeGenThisMember(sc.fieldPtr, sc.fieldLen, ln, cl), rwInit, ln, cl));
      }
      return;
    }

    if (k == NodeKind.Yield) {
      let rwVal = this.rewriteExpr(stmt.left);
      let tmpName = makeGenLocalName("__gy_" as u8*, this.nextTmpId);
      this.nextTmpId += 1;
      let tmpLet = makeLet(tmpName.data as usize, tmpName.len as i32, rwVal, ln, cl);
      tmpLet.typeNode = cloneAstTree(this.elemTy, 0);
      this.emit(tmpLet);
      let resumeState = this.newState(ln, cl);
      this.emit(makeGenAssign(makeGenThisMember("__state" as usize, 7, ln, cl), makeInt(resumeState.id, ln, cl), ln, cl));
      let ret = newNode(NodeKind.Return, ln, cl);
      ret.left = makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl);
      this.emit(ret);
      this.curState = resumeState;
      return;
    }

    if (k == NodeKind.Return) {
      this.emitDoneAndReturnNull(ln, cl);
      return;
    }

    if (k == NodeKind.Break && breakTarget >= 0) {
      this.emitJump(breakTarget, ln, cl);
      return;
    }

    if (k == NodeKind.Continue && contTarget >= 0) {
      this.emitJump(contTarget, ln, cl);
      return;
    }

    if (k == NodeKind.If && (hasYield(stmt.right) || hasYield(stmt.extra))) {
      let condExpr = this.rewriteExpr(stmt.left);
      let thenState = this.newState(ln, cl);
      let elseState = this.newState(ln, cl) if stmt.extra != null else null;
      let afterState = this.newState(ln, cl);

      let ifNode = newNode(NodeKind.If, ln, cl);
      ifNode.left = condExpr;
      let thenJump = makeBlock(ln, cl);
      appendChild(thenJump, makeGenAssign(makeGenThisMember("__state" as usize, 7, ln, cl), makeInt(thenState.id, ln, cl), ln, cl));
      appendChild(thenJump, newNode(NodeKind.Continue, ln, cl));
      ifNode.right = thenJump;

      let elseJump = makeBlock(ln, cl);
      let elseTargetId = elseState.id if elseState != null else afterState.id;
      appendChild(elseJump, makeGenAssign(makeGenThisMember("__state" as usize, 7, ln, cl), makeInt(elseTargetId, ln, cl), ln, cl));
      appendChild(elseJump, newNode(NodeKind.Continue, ln, cl));
      ifNode.extra = elseJump;
      this.emit(ifNode);

      this.curState = thenState;
      let thenStmt = stmt.right;
      if (thenStmt != null) {
        let marker = this.pushScopeMarker();
        this.lowerStmt(thenStmt, breakTarget, contTarget);
        this.popToMarker(marker);
      }
      this.emitJump(afterState.id, ln, cl);

      let elseStmt = stmt.extra;
      if (elseState != null && elseStmt != null) {
        this.curState = elseState;
        let marker2 = this.pushScopeMarker();
        this.lowerStmt(elseStmt, breakTarget, contTarget);
        this.popToMarker(marker2);
        this.emitJump(afterState.id, ln, cl);
      }

      this.curState = afterState;
      return;
    }

    if (k == NodeKind.While && hasYield(stmt.right)) {
      let condState = this.newState(ln, cl);
      let bodyState = this.newState(ln, cl);
      let afterState = this.newState(ln, cl);
      this.emitJump(condState.id, ln, cl);

      this.curState = condState;
      let rwCond = this.rewriteExpr(stmt.left);
      let ifCond = newNode(NodeKind.If, ln, cl);
      ifCond.left = rwCond;
      let tBlk = makeBlock(ln, cl);
      appendChild(tBlk, makeGenAssign(makeGenThisMember("__state" as usize, 7, ln, cl), makeInt(bodyState.id, ln, cl), ln, cl));
      appendChild(tBlk, newNode(NodeKind.Continue, ln, cl));
      let fBlk = makeBlock(ln, cl);
      appendChild(fBlk, makeGenAssign(makeGenThisMember("__state" as usize, 7, ln, cl), makeInt(afterState.id, ln, cl), ln, cl));
      appendChild(fBlk, newNode(NodeKind.Continue, ln, cl));
      ifCond.right = tBlk;
      ifCond.extra = fBlk;
      this.emit(ifCond);

      this.curState = bodyState;
      let whileBody = stmt.right;
      if (whileBody != null) {
        let marker = this.pushScopeMarker();
        this.lowerStmt(whileBody, afterState.id, condState.id);
        this.popToMarker(marker);
      }
      this.emitJump(condState.id, ln, cl);

      this.curState = afterState;
      return;
    }

    if (k == NodeKind.For && hasYield(stmt.extra)) {
      let marker = this.pushScopeMarker();
      let forInit = stmt.firstChild;
      if (forInit != null) {
        this.lowerStmt(forInit, breakTarget, contTarget);
      }
      let condState = this.newState(ln, cl);
      let bodyState = this.newState(ln, cl);
      let stepState = this.newState(ln, cl);
      let afterState = this.newState(ln, cl);
      this.emitJump(condState.id, ln, cl);

      this.curState = condState;
      if (stmt.left != null) {
        let rwCond = this.rewriteExpr(stmt.left);
        let ifCond = newNode(NodeKind.If, ln, cl);
        ifCond.left = rwCond;
        let tBlk = makeBlock(ln, cl);
        appendChild(tBlk, makeGenAssign(makeGenThisMember("__state" as usize, 7, ln, cl), makeInt(bodyState.id, ln, cl), ln, cl));
        appendChild(tBlk, newNode(NodeKind.Continue, ln, cl));
        let fBlk = makeBlock(ln, cl);
        appendChild(fBlk, makeGenAssign(makeGenThisMember("__state" as usize, 7, ln, cl), makeInt(afterState.id, ln, cl), ln, cl));
        appendChild(fBlk, newNode(NodeKind.Continue, ln, cl));
        ifCond.right = tBlk;
        ifCond.extra = fBlk;
        this.emit(ifCond);
      } else {
        this.emitJump(bodyState.id, ln, cl);
      }

      this.curState = bodyState;
      let forBody = stmt.extra;
      if (forBody != null) {
        this.lowerStmt(forBody, afterState.id, stepState.id);
      }
      this.emitJump(stepState.id, ln, cl);

      this.curState = stepState;
      if (stmt.right != null) {
        let rwStep = this.rewriteExpr(stmt.right);
        let es = newNode(NodeKind.ExprStmt, ln, cl);
        es.left = rwStep;
        this.emit(es);
      }
      this.emitJump(condState.id, ln, cl);

      this.curState = afterState;
      this.popToMarker(marker);
      return;
    }

    this.rewriteStmtInPlace(stmt);
    this.emit(stmt);
  }
}

function lowerOneGenerator(prog: AstNode, fn: AstNode): void {
  let ln = fn.line;
  let cl = fn.col;
  let elemTy = fn.extra;
  if (elemTy == null) {
    diagErrorAtFileId(fn.fileId, ln, cl, String.fromCString("'function*' generator requires an explicit return element type" as usize));
    return;
  }

  let isAsync = (fn.op & DECL_FLAG_ASYNC) != 0;
  let genNameBuf = makeAsyncGenStructName(fn.namePtr, fn.nameLen) if isAsync else makeGenStructName(fn.namePtr, fn.nameLen);
  let genNamePtr = genNameBuf.data as usize;
  let genNameLen = genNameBuf.len as i32;

  let genStruct = newNode(NodeKind.Class if isAsync else NodeKind.Struct, ln, cl);
  genStruct.fileId = fn.fileId;
  genStruct.namePtr = genNamePtr;
  genStruct.nameLen = genNameLen;
  genStruct.typeNode = cloneGenAnnotations(fn.typeNode);
  appendChild(genStruct, makeField("__state" as usize, 7, makeType("i32" as usize, 3, ln, cl), ln, cl));
  appendChild(genStruct, makeField("__done" as usize, 6, makeType("bool" as usize, 4, ln, cl), ln, cl));

  let ctx = new GenLowerCtx(genStruct, elemTy, fn.fileId, ln, cl);

  // Hoist parameters onto the generator struct
  let p = fn.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param && p.nameLen > 0) {
      let _ = ctx.allocHoisted(p.namePtr, p.nameLen, p.typeNode, p.line, p.col);
    }
    p = p.next;
  }

  // Lower body into state blocks
  let fnBody = fn.right;
  if (fnBody != null) {
    ctx.lowerStmt(fnBody, -1, -1);
  }
  ctx.emitDoneAndReturnNull(ln, cl);

  // Build `next(): ElemTy?` (marked `async` when lowering `async function*`)
  let nextFn = newNode(NodeKind.Fn, ln, cl);
  nextFn.fileId = fn.fileId;
  nextFn.namePtr = "next" as usize;
  nextFn.nameLen = 4;
  if (isAsync) {
    nextFn.op = nextFn.op | DECL_FLAG_ASYNC;
  }
  nextFn.typeNode = cloneGenAnnotations(fn.typeNode);
  nextFn.extra = makeGenOptType(elemTy, ln, cl);

  let defaultDoneBlk = makeBlock(ln, cl);
  appendChild(defaultDoneBlk, makeGenAssign(makeGenThisMember("__done" as usize, 6, ln, cl), makeBool(1, ln, cl), ln, cl));
  appendChild(defaultDoneBlk, makeGenReturnNull(ln, cl));

  let dispatchRoot: AstNode? = null;
  let prevIf: AstNode? = null;
  let st = ctx.statesHead;
  while (st != null) {
    let cmp = newNode(NodeKind.Binary, ln, cl);
    cmp.op = TK_EQEQ;
    cmp.left = makeGenThisMember("__state" as usize, 7, ln, cl);
    cmp.right = makeInt(st.id, ln, cl);
    let ifNode = newNode(NodeKind.If, ln, cl);
    ifNode.left = cmp;
    ifNode.right = st.body;
    if (prevIf == null) dispatchRoot = ifNode;
    else prevIf.extra = ifNode;
    prevIf = ifNode;
    st = st.next;
  }
  if (prevIf != null) {
    prevIf.extra = defaultDoneBlk;
  }

  let loopBody = makeBlock(ln, cl);
  if (dispatchRoot != null) appendChild(loopBody, dispatchRoot);
  let whileNode = newNode(NodeKind.While, ln, cl);
  whileNode.left = makeBool(1, ln, cl);
  whileNode.right = loopBody;

  let nextBody = makeBlock(ln, cl);
  appendChild(nextBody, whileNode);
  appendChild(nextBody, makeGenReturnNull(ln, cl));
  nextFn.right = nextBody;
  appendChild(genStruct, nextFn);

  // Build `iter(): name__Gen` returning `this` for sync generators only
  // (async generators are reference classes driven via `await g.next()` or `g.next().blockOn()`).
  if (!isAsync) {
    let iterFn = newNode(NodeKind.Fn, ln, cl);
    iterFn.fileId = fn.fileId;
    iterFn.namePtr = "iter" as usize;
    iterFn.nameLen = 4;
    iterFn.typeNode = cloneGenAnnotations(fn.typeNode);
    iterFn.extra = makeType(genNamePtr, genNameLen, ln, cl);
    let iterRet = newNode(NodeKind.Return, ln, cl);
    iterRet.left = makeIdent("this" as usize, 4, ln, cl);
    let iterBody = makeBlock(ln, cl);
    appendChild(iterBody, iterRet);
    iterFn.right = iterBody;
    appendChild(genStruct, iterFn);
  } else {
    let ctorFn = newNode(NodeKind.Fn, ln, cl);
    ctorFn.fileId = fn.fileId;
    ctorFn.namePtr = "constructor" as usize;
    ctorFn.nameLen = 11;
    let ctorBody = makeBlock(ln, cl);
    appendChild(ctorBody, makeGenAssign(makeGenThisMember("__state" as usize, 7, ln, cl), makeInt(0, ln, cl), ln, cl));
    appendChild(ctorBody, makeGenAssign(makeGenThisMember("__done" as usize, 6, ln, cl), makeBool(0, ln, cl), ln, cl));
    let cp = fn.firstChild;
    while (cp != null) {
      if (cp.kind == NodeKind.Param && cp.nameLen > 0) {
        let paramCopy = cloneAstTree(cp, 0);
        if (paramCopy != null) {
          paramCopy.next = null;
          appendChild(ctorFn, paramCopy);
        }
        let sc = ctx.findScope(cp.namePtr, cp.nameLen);
        let fPtr = sc.fieldPtr if sc != null else cp.namePtr;
        let fLen = sc.fieldLen if sc != null else cp.nameLen;
        appendChild(
          ctorBody,
          makeGenAssign(
            makeGenThisMember(fPtr, fLen, cp.line, cp.col),
            makeIdent(cp.namePtr, cp.nameLen, cp.line, cp.col),
            cp.line,
            cp.col
          )
        );
      }
      cp = cp.next;
    }
    ctorFn.right = ctorBody;
    appendChild(genStruct, ctorFn);
  }

  appendChild(prog, genStruct);
  hoistMethods(prog, genStruct);

  // Rewrite original `function*` / `async function*` to return the initial generator instance.
  fn.op = fn.op & (~(DECL_FLAG_GENERATOR | DECL_FLAG_ASYNC));
  fn.extra = makeType(genNamePtr, genNameLen, ln, cl);

  let retGen = newNode(NodeKind.Return, ln, cl);
  if (isAsync) {
    let newExpr = newNode(NodeKind.NewExpr, ln, cl);
    newExpr.fileId = fn.fileId;
    newExpr.typeNode = makeType(genNamePtr, genNameLen, ln, cl);
    let p2 = fn.firstChild;
    while (p2 != null) {
      if (p2.kind == NodeKind.Param && p2.nameLen > 0) {
        appendChild(newExpr, makeIdent(p2.namePtr, p2.nameLen, p2.line, p2.col));
      }
      p2 = p2.next;
    }
    retGen.left = newExpr;
  } else {
    let rec = newNode(NodeKind.RecordLit, ln, cl);
    rec.left = makeIdent(genNamePtr, genNameLen, ln, cl);
    appendChild(rec, makeProp("__state" as usize, 7, makeInt(0, ln, cl), ln, cl));
    appendChild(rec, makeProp("__done" as usize, 6, makeBool(0, ln, cl), ln, cl));
    let p2 = fn.firstChild;
    while (p2 != null) {
      if (p2.kind == NodeKind.Param && p2.nameLen > 0) {
        let sc = ctx.findScope(p2.namePtr, p2.nameLen);
        let fPtr = sc.fieldPtr if sc != null else p2.namePtr;
        let fLen = sc.fieldLen if sc != null else p2.nameLen;
        appendChild(rec, makeProp(fPtr, fLen, makeIdent(p2.namePtr, p2.nameLen, p2.line, p2.col), p2.line, p2.col));
      }
      p2 = p2.next;
    }
    retGen.left = rec;
  }
  let newBody = makeBlock(ln, cl);
  appendChild(newBody, retGen);
  fn.right = newBody;
}

export function lowerGeneratorFunctions(prog: AstNode): void {
  // 1. Validate that `yield` only appears inside `function*` generators
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && (cur.op & DECL_FLAG_GENERATOR) == 0 && cur.right != null) {
      let bad = findFirstYield(cur.right);
      if (bad != null) {
        let fid = bad.fileId if bad.fileId > 0 else cur.fileId;
        diagErrorAtFileId(fid, bad.line, bad.col, String.fromCString("'yield' can only be used inside a 'function*' generator" as usize));
      }
    }
    cur = cur.next;
  }

  // 2. Lower all `function*` declarations into `<name>__Gen` value structs
  cur = prog.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    if (cur.kind == NodeKind.Fn && (cur.op & DECL_FLAG_GENERATOR) != 0 && cur.right != null) {
      lowerOneGenerator(prog, cur);
    }
    cur = nxt;
  }
}
