// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-heap stackless state-machine lowering for `async function` and `await`.
// Each `async function foo(p0: T0, ...): RetTy` is lowered to:
//   - a value `struct foo__Future` (inline shadow-stack allocated, zero heap growth)
//     holding `__state: i32`, `__done: bool`, `__result: RetTy`, params, hoisted locals,
//     and inline sub-future fields `__sub_0`, `__sub_1`, ...
//   - `foo__Future.poll(): bool` driving the state machine
//   - `foo__Future.blockOn(): RetTy` spinning `while (!this.poll()) {}`
//   - `function foo(p0: T0, ...): foo__Future` constructing the initial future value.
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { diagErrorAtFileId } from "../diag";
import {
  AstNode,
  DECL_FLAG_ASYNC,
  DECL_FLAG_NO_GC,
  NodeKind,
  appendChild,
  makeBlock,
  makeBool,
  makeCall,
  makeField,
  makeIdent,
  makeInt,
  makeMember,
  makeProp,
  makeType,
  newNode,
} from "../ir/ast";
import { cloneAstChain, cloneAstTree } from "../ir/clone";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_NEQ,
  TK_OROR,
  TK_STAR,
} from "../parse/tokens";
import { hoistMethods } from "./decls";
import { isElabVoidTypeNode } from "./util";

class AsyncFnInfo {
  fnNamePtr: usize;
  fnNameLen: i32;
  futNamePtr: usize;
  futNameLen: i32;
  retType: AstNode?;
  isVoid: bool;
  next: AsyncFnInfo?;
}

class AsyncVar {
  namePtr: usize;
  nameLen: i32;
  typeNode: AstNode?;
  next: AsyncVar?;
}

class AsyncScopeEntry {
  srcPtr: usize;
  srcLen: i32;
  fieldPtr: usize;
  fieldLen: i32;
  typeNode: AstNode?;
  isLocalShadow: bool;
  next: AsyncScopeEntry?;
}

class AsyncState {
  id: i32;
  body: AstNode;
  next: AsyncState?;
}

class FutureResultInfo {
  fieldPtr: usize;
  fieldLen: i32;
  resultType: AstNode?;
  isVoid: bool;
}

function writeDec(buf: u8*, pos: i32, val: i32): i32 {
  if (val == 0) {
    buf[pos] = '0' as u8;
    return pos + 1;
  }
  let v = val;
  let start = pos;
  while (v > 0) {
    buf[pos] = (('0' as i32) + (v % 10)) as u8;
    pos += 1;
    v = v / 10;
  }
  let lo = start;
  let hi = pos - 1;
  while (lo < hi) {
    let tmp = buf[lo];
    buf[lo] = buf[hi];
    buf[hi] = tmp;
    lo += 1;
    hi -= 1;
  }
  return pos;
}

function makeFutureStructName(fnNamePtr: usize, fnNameLen: i32): StringView {
  let total = fnNameLen + 8; // "__Future"
  let buf = alloc(total + 1);
  copyBytes(buf, fnNamePtr, fnNameLen as usize);
  copyBytes(buf + (fnNameLen as usize), "__Future" as usize, 8);
  (buf as u8*)[total] = 0 as u8;
  return StringView.new(buf, total as isize);
}

function makeSubFieldName(idx: i32): StringView {
  let buf = alloc(24) as u8*;
  copyBytes(buf as usize, "__sub_" as usize, 6);
  let pos = writeDec(buf, 6, idx);
  buf[pos] = 0 as u8;
  return StringView.new(buf as usize, pos as isize);
}

function makeAwaitTmpName(idx: i32): StringView {
  let buf = alloc(24) as u8*;
  copyBytes(buf as usize, "__aw_" as usize, 5);
  let pos = writeDec(buf, 5, idx);
  buf[pos] = 0 as u8;
  return StringView.new(buf as usize, pos as isize);
}

function makeAlocFieldName(idx: i32, srcPtr: usize, srcLen: i32): StringView {
  let buf = alloc(srcLen + 24) as u8*;
  copyBytes(buf as usize, "__aloc_" as usize, 7);
  let pos = writeDec(buf, 7, idx);
  buf[pos] = '_' as u8;
  pos += 1;
  copyBytes((buf as usize) + (pos as usize), srcPtr, srcLen as usize);
  pos += srcLen;
  buf[pos] = 0 as u8;
  return StringView.new(buf as usize, pos as isize);
}

function nameEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  return aLen == bLen && bytesSliceEqual(aPtr, aLen, bPtr, bLen);
}

function isReservedFutureFieldName(ptr: usize, len: i32): bool {
  if (nameEq(ptr, len, "__state" as usize, 7)) return true;
  if (nameEq(ptr, len, "__done" as usize, 6)) return true;
  if (nameEq(ptr, len, "__result" as usize, 8)) return true;
  if (nameEq(ptr, len, "this" as usize, 4)) return true;
  if (len >= 6 && bytesSliceEqual(ptr, 6, "__sub_" as usize, 6)) return true;
  if (len >= 5 && bytesSliceEqual(ptr, 5, "__aw_" as usize, 5)) return true;
  if (len >= 7 && bytesSliceEqual(ptr, 7, "__aloc_" as usize, 7)) return true;
  return false;
}

function isNamedType(ty: AstNode?, ptr: usize, len: i32): bool {
  return ty != null && ty.kind == NodeKind.TypeNamed && ty.firstChild == null && nameEq(ty.namePtr, ty.nameLen, ptr, len);
}

function isNumericTypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return false;
  let p = ty.namePtr;
  let l = ty.nameLen;
  if (nameEq(p, l, "f64" as usize, 3) || nameEq(p, l, "f32" as usize, 3)) return true;
  if (nameEq(p, l, "i64" as usize, 3) || nameEq(p, l, "u64" as usize, 3)) return true;
  if (nameEq(p, l, "i32" as usize, 3) || nameEq(p, l, "u32" as usize, 3)) return true;
  if (nameEq(p, l, "i16" as usize, 3) || nameEq(p, l, "u16" as usize, 3)) return true;
  if (nameEq(p, l, "i8" as usize, 2) || nameEq(p, l, "u8" as usize, 2)) return true;
  if (nameEq(p, l, "usize" as usize, 5) || nameEq(p, l, "isize" as usize, 5)) return true;
  return false;
}

function promoteBinaryType(lt: AstNode, rt: AstNode, line: i32, col: i32): AstNode {
  if (isNamedType(lt, "f64" as usize, 3) || isNamedType(rt, "f64" as usize, 3)) {
    return makeType("f64" as usize, 3, line, col);
  }
  if (isNamedType(lt, "f32" as usize, 3) || isNamedType(rt, "f32" as usize, 3)) {
    return makeType("f32" as usize, 3, line, col);
  }
  if (isNamedType(lt, "u64" as usize, 3) || isNamedType(rt, "u64" as usize, 3)) {
    return makeType("u64" as usize, 3, line, col);
  }
  if (isNamedType(lt, "i64" as usize, 3) || isNamedType(rt, "i64" as usize, 3)) {
    return makeType("i64" as usize, 3, line, col);
  }
  if (isNamedType(lt, "usize" as usize, 5) || isNamedType(rt, "usize" as usize, 5)) {
    if (isNamedType(lt, "i32" as usize, 3)) return rt;
  }
  if (isNamedType(lt, "u32" as usize, 3) || isNamedType(rt, "u32" as usize, 3)) {
    if (isNamedType(lt, "i32" as usize, 3)) return rt;
  }
  return lt;
}

function unwrapOptOwn(ty: AstNode?): AstNode? {
  let cur = ty;
  let steps = 0;
  while (cur != null && steps < 8) {
    let c = cur;
    if (c.kind == NodeKind.TypeNamed && c.firstChild != null) {
      if (nameEq(c.namePtr, c.nameLen, "opt" as usize, 3) || nameEq(c.namePtr, c.nameLen, "__own" as usize, 5)) {
        cur = c.firstChild;
        steps += 1;
        continue;
      }
    }
    break;
  }
  return cur;
}

function unwrapTypeNode(ty: AstNode?): AstNode? {
  let cur = ty;
  let steps = 0;
  while (cur != null && steps < 8) {
    let c = cur;
    if (c.kind == NodeKind.TypeNamed && c.firstChild != null) {
      if (
        nameEq(c.namePtr, c.nameLen, "ptr" as usize, 3) ||
        nameEq(c.namePtr, c.nameLen, "opt" as usize, 3) ||
        nameEq(c.namePtr, c.nameLen, "__own" as usize, 5)
      ) {
        cur = c.firstChild;
        steps += 1;
        continue;
      }
    }
    break;
  }
  return cur;
}

function isPropagatedAsyncAnnotation(an: AstNode): bool {
  if (an.kind != NodeKind.Annotation) return false;
  let p = an.namePtr;
  let l = an.nameLen;
  if (nameEq(p, l, "effects" as usize, 7)) return true;
  if (nameEq(p, l, "profile" as usize, 7)) return true;
  if (nameEq(p, l, "interrupt" as usize, 9)) return true;
  if (nameEq(p, l, "task" as usize, 4)) return true;
  if (nameEq(p, l, "no_alloc" as usize, 8)) return true;
  if (nameEq(p, l, "no_throws" as usize, 9)) return true;
  if (nameEq(p, l, "no_block" as usize, 8)) return true;
  if (nameEq(p, l, "no_unsafe" as usize, 9)) return true;
  if (nameEq(p, l, "isr_safe" as usize, 8)) return true;
  if (nameEq(p, l, "pure" as usize, 4)) return true;
  if (nameEq(p, l, "no_gc" as usize, 5)) return true;
  if (nameEq(p, l, "kernel" as usize, 6)) return true;
  return false;
}

function cloneAsyncAnnotations(head: AstNode?): AstNode? {
  let outHead: AstNode? = null;
  let outTail: AstNode? = null;
  let cur = head;
  while (cur != null) {
    if (isPropagatedAsyncAnnotation(cur)) {
      let cloned = cloneAstTree(cur, 0);
      if (cloned != null) {
        cloned.next = null;
        if (outTail == null) outHead = cloned;
        else outTail.next = cloned;
        outTail = cloned;
      }
    }
    cur = cur.next;
  }
  return outHead;
}

function makeAssignStmt(lhs: AstNode, rhs: AstNode, line: i32, col: i32): AstNode {
  let a = newNode(NodeKind.Assign, line, col);
  a.op = TK_EQ;
  a.left = lhs;
  a.right = rhs;
  let es = newNode(NodeKind.ExprStmt, line, col);
  es.left = a;
  return es;
}

function makeThisMember(fieldPtr: usize, fieldLen: i32, line: i32, col: i32): AstNode {
  return makeMember(makeIdent("this" as usize, 4, line, col), fieldPtr, fieldLen, line, col);
}

function makeStateAssign(stateId: i32, line: i32, col: i32): AstNode {
  return makeAssignStmt(
    makeThisMember("__state" as usize, 7, line, col),
    makeInt(stateId, line, col),
    line,
    col
  );
}

function makeReturnBool(val: i32, line: i32, col: i32): AstNode {
  let r = newNode(NodeKind.Return, line, col);
  r.left = makeBool(val, line, col);
  return r;
}

function findAsyncFnInfo(head: AsyncFnInfo?, namePtr: usize, nameLen: i32): AsyncFnInfo? {
  let cur = head;
  while (cur != null) {
    if (nameEq(cur.fnNamePtr, cur.fnNameLen, namePtr, nameLen)) return cur;
    cur = cur.next;
  }
  return null;
}

function findAsyncFnByFutureName(head: AsyncFnInfo?, futPtr: usize, futLen: i32): AsyncFnInfo? {
  let cur = head;
  while (cur != null) {
    if (nameEq(cur.futNamePtr, cur.futNameLen, futPtr, futLen)) return cur;
    cur = cur.next;
  }
  return null;
}

function findStructDecl(prog: AstNode, namePtr: usize, nameLen: i32): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if ((cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) && nameEq(cur.namePtr, cur.nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function findFnDecl(prog: AstNode, namePtr: usize, nameLen: i32): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && nameEq(cur.namePtr, cur.nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function findGlobalLetDecl(prog: AstNode, namePtr: usize, nameLen: i32): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.GlobalLet && nameEq(cur.namePtr, cur.nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function findMethodDecl(prog: AstNode, typePtr: usize, typeLen: i32, methodPtr: usize, methodLen: i32): AstNode? {
  let total = typeLen + 1 + methodLen;
  let buf = alloc(total + 1);
  copyBytes(buf, typePtr, typeLen as usize);
  (buf as u8*)[typeLen] = '_' as u8;
  copyBytes(buf + ((typeLen + 1) as usize), methodPtr, methodLen as usize);
  (buf as u8*)[total] = 0 as u8;
  return findFnDecl(prog, buf, total);
}

function findMethodInHierarchy(prog: AstNode, typePtr: usize, typeLen: i32, methodPtr: usize, methodLen: i32): AstNode? {
  let curPtr = typePtr;
  let curLen = typeLen;
  let steps = 0;
  while (steps < 32 && curLen > 0) {
    let found = findMethodDecl(prog, curPtr, curLen, methodPtr, methodLen);
    if (found != null) return found;
    let st = findStructDecl(prog, curPtr, curLen);
    if (st == null || st.kind != NodeKind.Class) break;
    let baseTy = st.right;
    if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
    if (nameEq(baseTy.namePtr, baseTy.nameLen, curPtr, curLen)) break;
    curPtr = baseTy.namePtr;
    curLen = baseTy.nameLen;
    steps += 1;
  }
  return null;
}

function findFieldInHierarchy(prog: AstNode, typePtr: usize, typeLen: i32, fieldPtr: usize, fieldLen: i32): AstNode? {
  let curPtr = typePtr;
  let curLen = typeLen;
  let steps = 0;
  while (steps < 32 && curLen > 0) {
    let st = findStructDecl(prog, curPtr, curLen);
    if (st == null) break;
    let ch = st.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Field && nameEq(ch.namePtr, ch.nameLen, fieldPtr, fieldLen) && ch.typeNode != null) {
        return cloneAstTree(ch.typeNode, 0);
      }
      ch = ch.next;
    }
    if (st.kind != NodeKind.Class) break;
    let baseTy = st.right;
    if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
    if (nameEq(baseTy.namePtr, baseTy.nameLen, curPtr, curLen)) break;
    curPtr = baseTy.namePtr;
    curLen = baseTy.nameLen;
    steps += 1;
  }
  return null;
}

function lookupFutureResult(prog: AstNode, asyncFns: AsyncFnInfo?, rawFutType: AstNode?): FutureResultInfo {
  let futType = unwrapTypeNode(rawFutType);
  if (futType != null && futType.nameLen > 0) {
    let ai = findAsyncFnByFutureName(asyncFns, futType.namePtr, futType.nameLen);
    if (ai != null) {
      return FutureResultInfo {
        fieldPtr: "__result" as usize,
        fieldLen: 8,
        resultType: ai.retType,
        isVoid: ai.isVoid,
      };
    }
    let st = findStructDecl(prog, futType.namePtr, futType.nameLen);
    if (st != null) {
      let ch = st.firstChild;
      let fallbackField: AstNode? = null;
      while (ch != null) {
        if (ch.kind == NodeKind.Field) {
          if (nameEq(ch.namePtr, ch.nameLen, "__result" as usize, 8)) {
            return FutureResultInfo {
              fieldPtr: "__result" as usize,
              fieldLen: 8,
              resultType: ch.typeNode,
              isVoid: false,
            };
          }
          if (nameEq(ch.namePtr, ch.nameLen, "result" as usize, 6)) {
            fallbackField = ch;
          }
        }
        ch = ch.next;
      }
      if (fallbackField != null) {
        return FutureResultInfo {
          fieldPtr: "result" as usize,
          fieldLen: 6,
          resultType: fallbackField.typeNode,
          isVoid: false,
        };
      }
    }
  }
  return FutureResultInfo {
    fieldPtr: 0,
    fieldLen: 0,
    resultType: null,
    isVoid: true,
  };
}

function hasAwait(node: AstNode?): bool {
  if (node == null) return false;
  let k = node.kind;
  if (k == NodeKind.Lambda) return false;
  if (k == NodeKind.Await) return true;
  if (hasAwait(node.left)) return true;
  if (hasAwait(node.right)) return true;
  if (hasAwait(node.extra)) return true;
  let ch = node.firstChild;
  while (ch != null) {
    if (hasAwait(ch)) return true;
    ch = ch.next;
  }
  return false;
}

function findFirstAwait(node: AstNode?): AstNode? {
  if (node == null) return null;
  let k = node.kind;
  if (k == NodeKind.Lambda) return null;
  if (k == NodeKind.Await) return node;
  let l = findFirstAwait(node.left);
  if (l != null) return l;
  let r = findFirstAwait(node.right);
  if (r != null) return r;
  let e = findFirstAwait(node.extra);
  if (e != null) return e;
  let ch = node.firstChild;
  while (ch != null) {
    let found = findFirstAwait(ch);
    if (found != null) return found;
    ch = ch.next;
  }
  return null;
}

function isStmtKind(k: i32): bool {
  return (
    k == NodeKind.Block ||
    k == NodeKind.Let ||
    k == NodeKind.Return ||
    k == NodeKind.If ||
    k == NodeKind.ComptimeIf ||
    k == NodeKind.While ||
    k == NodeKind.ExprStmt ||
    k == NodeKind.Break ||
    k == NodeKind.Continue ||
    k == NodeKind.For ||
    k == NodeKind.ForIn ||
    k == NodeKind.Match ||
    k == NodeKind.Try ||
    k == NodeKind.Defer ||
    k == NodeKind.Throw ||
    k == NodeKind.DeleteStmt ||
    k == NodeKind.With ||
    k == NodeKind.Signal ||
    k == NodeKind.Derived ||
    k == NodeKind.Effect
  );
}

class AsyncLowerCtx {
  prog: AstNode;
  asyncFns: AsyncFnInfo?;
  fnNode: AstNode;
  futStruct: AstNode;
  isVoid: bool;
  varsHead: AsyncVar?;
  varsTail: AsyncVar?;
  curScope: AsyncScopeEntry?;
  statesHead: AsyncState?;
  statesTail: AsyncState?;
  curState: AsyncState?;
  nextStateId: i32;
  nextSubId: i32;
  nextTmpId: i32;
  nextLocId: i32;
  loopCondState: i32;
  loopExitState: i32;
  innerLoopDepth: i32;

  constructor(prog: AstNode, asyncFns: AsyncFnInfo?, fnNode: AstNode, futStruct: AstNode, isVoid: bool) {
    this.prog = prog;
    this.asyncFns = asyncFns;
    this.fnNode = fnNode;
    this.futStruct = futStruct;
    this.isVoid = isVoid;
    this.varsHead = null;
    this.varsTail = null;
    this.curScope = null;
    this.statesHead = null;
    this.statesTail = null;
    this.curState = null;
    this.nextStateId = 0;
    this.nextSubId = 0;
    this.nextTmpId = 0;
    this.nextLocId = 0;
    this.loopCondState = -1;
    this.loopExitState = -1;
    this.innerLoopDepth = 0;
  }

  newState(line: i32, col: i32): AsyncState {
    let st = AsyncState {
      id: this.nextStateId,
      body: makeBlock(line, col),
      next: null,
    };
    this.nextStateId += 1;
    let tail = this.statesTail;
    if (tail != null) tail.next = st;
    else this.statesHead = st;
    this.statesTail = st;
    return st;
  }

  emit(stmt: AstNode): void {
    let cs = this.curState;
    if (cs != null) {
      stmt.next = null;
      appendChild(cs.body, stmt);
    }
  }

  emitJump(targetId: i32, line: i32, col: i32): void {
    this.emit(makeStateAssign(targetId, line, col));
    this.emit(newNode(NodeKind.Continue, line, col));
  }

  hasAllocatedField(ptr: usize, len: i32): bool {
    let cur = this.varsHead;
    while (cur != null) {
      if (nameEq(cur.namePtr, cur.nameLen, ptr, len)) return true;
      cur = cur.next;
    }
    return false;
  }

  findScope(ptr: usize, len: i32): AsyncScopeEntry? {
    let cur = this.curScope;
    while (cur != null) {
      if (nameEq(cur.srcPtr, cur.srcLen, ptr, len)) return cur;
      cur = cur.next;
    }
    return null;
  }

  pushHoistedScope(srcPtr: usize, srcLen: i32, v: AsyncVar): void {
    this.curScope = AsyncScopeEntry {
      srcPtr: srcPtr,
      srcLen: srcLen,
      fieldPtr: v.namePtr,
      fieldLen: v.nameLen,
      typeNode: v.typeNode,
      isLocalShadow: false,
      next: this.curScope,
    };
  }

  pushLocalShadow(srcPtr: usize, srcLen: i32, tyNode: AstNode?): void {
    if (srcLen <= 0) return;
    let ty = cloneAstTree(tyNode, 0) if tyNode != null else null;
    this.curScope = AsyncScopeEntry {
      srcPtr: srcPtr,
      srcLen: srcLen,
      fieldPtr: 0,
      fieldLen: 0,
      typeNode: ty,
      isLocalShadow: true,
      next: this.curScope,
    };
  }

  allocHoistedVar(srcPtr: usize, srcLen: i32, tyNode: AstNode?, line: i32, col: i32, isInternal: bool): AsyncVar {
    let fPtr = srcPtr;
    let fLen = srcLen;
    let needsRename = this.hasAllocatedField(fPtr, fLen) || (!isInternal && isReservedFutureFieldName(fPtr, fLen));
    while (needsRename) {
      let fresh = makeAlocFieldName(this.nextLocId, srcPtr, srcLen);
      this.nextLocId += 1;
      fPtr = fresh.data as usize;
      fLen = fresh.len as i32;
      needsRename = this.hasAllocatedField(fPtr, fLen);
    }
    let ty = cloneAstTree(tyNode, 0) if tyNode != null else makeType("i32" as usize, 3, line, col);
    let v = AsyncVar { namePtr: fPtr, nameLen: fLen, typeNode: ty, next: null };
    let tail = this.varsTail;
    if (tail != null) tail.next = v;
    else this.varsHead = v;
    this.varsTail = v;
    appendChild(this.futStruct, makeField(fPtr, fLen, cloneAstTree(ty, 0), line, col));
    return v;
  }

  reportUnsupportedAwait(stmt: AstNode): void {
    let aw = findFirstAwait(stmt);
    let errNode = aw if aw != null else stmt;
    let fid = errNode.fileId if errNode.fileId > 0 else this.fnNode.fileId;
    diagErrorAtFileId(
      fid,
      errNode.line,
      errNode.col,
      StringView.fromCString("'await' is not supported inside 'for', 'for-in', 'match', 'try', 'defer', or 'with' statements" as usize)
    );
  }

  inferExprType(expr: AstNode?, line: i32, col: i32): AstNode {
    return this.inferExprTypeDepth(expr, line, col, 0);
  }

  inferExprTypeDepth(expr: AstNode?, line: i32, col: i32, depth: i32): AstNode {
    if (expr == null || depth > 40) return makeType("i32" as usize, 3, line, col);
    let k = expr.kind;
    if (k == NodeKind.Await) {
      let futTy = this.inferExprTypeDepth(expr.left, expr.line, expr.col, depth + 1);
      let resInfo = lookupFutureResult(this.prog, this.asyncFns, futTy);
      if (resInfo.resultType != null) {
        let cloned = cloneAstTree(resInfo.resultType, 0);
        if (cloned != null) return cloned;
      }
      return makeType("i32" as usize, 3, expr.line, expr.col);
    }
    if (k == NodeKind.Int) {
      let maxI32 = ((1 as i64) << (31 as i64)) - (1 as i64);
      let minI32 = (0 as i64) - ((1 as i64) << (31 as i64));
      if ((expr.intVal64 as i32) == expr.intVal && (expr.intVal64 > maxI32 || expr.intVal64 < minI32)) {
        return makeType("i64" as usize, 3, expr.line, expr.col);
      }
      return makeType("i32" as usize, 3, expr.line, expr.col);
    }
    if (k == NodeKind.Float) {
      if (expr.op == 1) return makeType("f32" as usize, 3, expr.line, expr.col);
      return makeType("f64" as usize, 3, expr.line, expr.col);
    }
    if (k == NodeKind.Bool) return makeType("bool" as usize, 4, expr.line, expr.col);
    if (k == NodeKind.Str || k == NodeKind.Fstr) return makeType("usize" as usize, 5, expr.line, expr.col);
    if ((k == NodeKind.Cast || k == NodeKind.NewExpr) && expr.typeNode != null) {
      let cloned = cloneAstTree(expr.typeNode, 0);
      if (cloned != null) return cloned;
    }
    if (k == NodeKind.RecordLit && expr.left != null) {
      let rl = expr.left;
      let rty = makeType(rl.namePtr, rl.nameLen, expr.line, expr.col);
      if (expr.extra != null) {
        rty.firstChild = cloneAstChain(expr.extra, 0);
      }
      return rty;
    }
    if (k == NodeKind.Ident) {
      let sc = this.findScope(expr.namePtr, expr.nameLen);
      if (sc != null) {
        if (sc.typeNode != null) {
          let cloned = cloneAstTree(sc.typeNode, 0);
          if (cloned != null) return cloned;
        }
        return makeType("i32" as usize, 3, expr.line, expr.col);
      }
      let gd = findGlobalLetDecl(this.prog, expr.namePtr, expr.nameLen);
      if (gd != null) {
        if (gd.typeNode != null) {
          let cloned = cloneAstTree(gd.typeNode, 0);
          if (cloned != null) return cloned;
        }
        if (gd.right != null) {
          return this.inferExprTypeDepth(gd.right, expr.line, expr.col, depth + 1);
        }
      }
      return makeType("i32" as usize, 3, expr.line, expr.col);
    }
    if (k == NodeKind.Index && expr.left != null) {
      let rawBase = this.inferExprTypeDepth(expr.left, expr.line, expr.col, depth + 1);
      let baseTy = unwrapOptOwn(rawBase);
      if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.firstChild != null) {
        if (
          nameEq(baseTy.namePtr, baseTy.nameLen, "ptr" as usize, 3) ||
          nameEq(baseTy.namePtr, baseTy.nameLen, "Slice" as usize, 5) ||
          nameEq(baseTy.namePtr, baseTy.nameLen, "__array" as usize, 7)
        ) {
          let cloned = cloneAstTree(baseTy.firstChild, 0);
          if (cloned != null) return cloned;
        }
      }
      return makeType("i32" as usize, 3, expr.line, expr.col);
    }
    if (k == NodeKind.Call && expr.left != null) {
      let cal = expr.left;
      if (cal.kind == NodeKind.Ident) {
        let ai = findAsyncFnInfo(this.asyncFns, cal.namePtr, cal.nameLen);
        if (ai != null) {
          return makeType(ai.futNamePtr, ai.futNameLen, expr.line, expr.col);
        }
        let fn = findFnDecl(this.prog, cal.namePtr, cal.nameLen);
        if (fn != null && fn.extra != null) {
          let cloned = cloneAstTree(fn.extra, 0);
          if (cloned != null) return cloned;
        }
      } else if (cal.kind == NodeKind.Member && cal.left != null) {
        let base = cal.left;
        if (base.kind == NodeKind.Ident && this.findScope(base.namePtr, base.nameLen) == null) {
          let sm = findMethodInHierarchy(this.prog, base.namePtr, base.nameLen, cal.namePtr, cal.nameLen);
          if (sm != null) {
            let sai = findAsyncFnInfo(this.asyncFns, sm.namePtr, sm.nameLen);
            if (sai != null) return makeType(sai.futNamePtr, sai.futNameLen, expr.line, expr.col);
            if (sm.extra != null) {
              let cloned = cloneAstTree(sm.extra, 0);
              if (cloned != null) return cloned;
            }
          }
          if (nameEq(cal.namePtr, cal.nameLen, "new" as usize, 3) && findStructDecl(this.prog, base.namePtr, base.nameLen) != null) {
            return makeType(base.namePtr, base.nameLen, expr.line, expr.col);
          }
        }
        let rawBaseTy = this.inferExprTypeDepth(base, expr.line, expr.col, depth + 1);
        let baseTy = unwrapTypeNode(rawBaseTy);
        if (baseTy != null && baseTy.nameLen > 0) {
          let im = findMethodInHierarchy(this.prog, baseTy.namePtr, baseTy.nameLen, cal.namePtr, cal.nameLen);
          if (im != null) {
            let iai = findAsyncFnInfo(this.asyncFns, im.namePtr, im.nameLen);
            if (iai != null) return makeType(iai.futNamePtr, iai.futNameLen, expr.line, expr.col);
            if (im.extra != null) {
              let cloned = cloneAstTree(im.extra, 0);
              if (cloned != null) return cloned;
            }
          }
        }
      }
      return makeType("i32" as usize, 3, expr.line, expr.col);
    }
    if (k == NodeKind.Member && expr.left != null) {
      let rawBaseTy = this.inferExprTypeDepth(expr.left, expr.line, expr.col, depth + 1);
      let baseTy = unwrapTypeNode(rawBaseTy);
      if (baseTy != null && baseTy.nameLen > 0) {
        let fTy = findFieldInHierarchy(this.prog, baseTy.namePtr, baseTy.nameLen, expr.namePtr, expr.nameLen);
        if (fTy != null) return fTy;
      }
      return makeType("i32" as usize, 3, expr.line, expr.col);
    }
    if (k == NodeKind.Unary) {
      if (expr.op == TK_BANG) return makeType("bool" as usize, 4, expr.line, expr.col);
      if (expr.op == TK_STAR) {
        let inner = unwrapOptOwn(this.inferExprTypeDepth(expr.left, expr.line, expr.col, depth + 1));
        if (inner != null && inner.kind == NodeKind.TypeNamed && nameEq(inner.namePtr, inner.nameLen, "ptr" as usize, 3) && inner.firstChild != null) {
          let cloned = cloneAstTree(inner.firstChild, 0);
          if (cloned != null) return cloned;
        }
        if (inner != null) return inner;
        return makeType("i32" as usize, 3, expr.line, expr.col);
      }
      if (expr.op == TK_AMP) {
        let inner = this.inferExprTypeDepth(expr.left, expr.line, expr.col, depth + 1);
        let pTy = makeType("ptr" as usize, 3, expr.line, expr.col);
        appendChild(pTy, inner);
        return pTy;
      }
      return this.inferExprTypeDepth(expr.left, expr.line, expr.col, depth + 1);
    }
    if (k == NodeKind.Binary) {
      let op = expr.op;
      if (
        op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_LTE ||
        op == TK_GT || op == TK_GTE || op == TK_ANDAND || op == TK_OROR
      ) {
        return makeType("bool" as usize, 4, expr.line, expr.col);
      }
      let lt = this.inferExprTypeDepth(expr.left, expr.line, expr.col, depth + 1);
      let rt = this.inferExprTypeDepth(expr.right, expr.line, expr.col, depth + 1);
      return promoteBinaryType(lt, rt, expr.line, expr.col);
    }
    if (k == NodeKind.Ternary) {
      if (expr.right != null && expr.right.kind == NodeKind.Null && expr.extra != null) {
        return this.inferExprTypeDepth(expr.extra, expr.line, expr.col, depth + 1);
      }
      if (expr.extra != null && expr.extra.kind == NodeKind.Null && expr.right != null) {
        return this.inferExprTypeDepth(expr.right, expr.line, expr.col, depth + 1);
      }
      let tt = this.inferExprTypeDepth(expr.right, expr.line, expr.col, depth + 1);
      if (expr.extra != null) {
        let ft = this.inferExprTypeDepth(expr.extra, expr.line, expr.col, depth + 1);
        if (isNumericTypeNode(tt) && isNumericTypeNode(ft)) {
          return promoteBinaryType(tt, ft, expr.line, expr.col);
        }
      }
      return tt;
    }
    if (k == NodeKind.Try && expr.left != null) {
      return this.inferExprTypeDepth(expr.left, expr.line, expr.col, depth + 1);
    }
    return makeType("i32" as usize, 3, line, col);
  }

  rewriteExpr(node: AstNode?): AstNode? {
    if (node == null) return null;
    let k = node.kind;
    if (k == NodeKind.Lambda || k == NodeKind.TypeNamed) return node;
    if (k == NodeKind.Ident) {
      let sc = this.findScope(node.namePtr, node.nameLen);
      if (sc != null && !sc.isLocalShadow) {
        return makeThisMember(sc.fieldPtr, sc.fieldLen, node.line, node.col);
      }
      return node;
    }
    if (k == NodeKind.RecordLit) {
      // Do not rewrite record type name (`node.left`), only prop value expressions
      let ch = node.firstChild;
      while (ch != null) {
        if (ch.kind == NodeKind.Prop) {
          ch.right = this.rewriteExpr(ch.right);
        }
        ch = ch.next;
      }
      return node;
    }
    if (k == NodeKind.Call) {
      node.left = this.rewriteExpr(node.left);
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
    if (k == NodeKind.Prop) {
      node.right = this.rewriteExpr(node.right);
      return node;
    }
    if (k == NodeKind.Try) {
      node.left = this.rewriteExpr(node.left);
      if (node.right != null) {
        let saved = this.curScope;
        if ((node.op == 1 || node.op == 3) && node.nameLen > 0) {
          this.pushLocalShadow(node.namePtr, node.nameLen, null);
        }
        if (node.op == 1 || node.op == 3) {
          this.rewriteNonAwaitingStmt(node.right);
        } else {
          node.right = this.rewriteExpr(node.right);
        }
        this.curScope = saved;
      }
      return node;
    }
    if (k == NodeKind.Match) {
      node.left = this.rewriteExpr(node.left);
      let arm = node.firstChild;
      while (arm != null) {
        let saved = this.curScope;
        if (arm.extLen > 0) {
          this.pushLocalShadow(arm.extPtr, arm.extLen, null);
        }
        if (arm.op != 3) {
          let bc = arm.firstChild;
          while (bc != null) {
            if (bc.kind == NodeKind.Ident) {
              this.pushLocalShadow(bc.namePtr, bc.nameLen, null);
            }
            bc = bc.next;
          }
        }
        if (arm.extra != null) arm.extra = this.rewriteExpr(arm.extra);
        let ar = arm.right;
        if (ar != null) {
          if (isStmtKind(ar.kind)) this.rewriteNonAwaitingStmt(ar);
          else arm.right = this.rewriteExpr(ar);
        }
        this.curScope = saved;
        arm = arm.next;
      }
      return node;
    }
    if (k == NodeKind.Comp) {
      node.right = this.rewriteExpr(node.right);
      let saved = this.curScope;
      if (node.nameLen > 0) {
        this.pushLocalShadow(node.namePtr, node.nameLen, null);
      }
      node.left = this.rewriteExpr(node.left);
      node.extra = this.rewriteExpr(node.extra);
      this.curScope = saved;
      return node;
    }
    if (k == NodeKind.Block) {
      this.rewriteNonAwaitingStmt(node);
      return node;
    }
    node.left = this.rewriteExpr(node.left);
    node.right = this.rewriteExpr(node.right);
    if (k == NodeKind.Ternary) {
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

  rewriteReturnIntoBlock(retNode: AstNode): void {
    let ln = retNode.line;
    let cl = retNode.col;
    let retExpr = retNode.left;
    retNode.kind = NodeKind.Block;
    retNode.op = 0;
    retNode.left = null;
    retNode.right = null;
    retNode.extra = null;
    retNode.firstChild = null;
    if (!this.isVoid && retExpr != null) {
      let rw = this.rewriteExpr(retExpr);
      if (rw != null) {
        appendChild(retNode, makeAssignStmt(makeThisMember("__result" as usize, 8, ln, cl), rw, ln, cl));
      }
    }
    appendChild(retNode, makeStateAssign(-1, ln, cl));
    appendChild(retNode, makeAssignStmt(makeThisMember("__done" as usize, 6, ln, cl), makeBool(1, ln, cl), ln, cl));
    appendChild(retNode, makeReturnBool(1, ln, cl));
  }

  rewriteJumpIntoBlock(stmt: AstNode, targetState: i32): void {
    let ln = stmt.line;
    let cl = stmt.col;
    stmt.kind = NodeKind.Block;
    stmt.op = 0;
    stmt.left = null;
    stmt.right = null;
    stmt.extra = null;
    stmt.firstChild = null;
    appendChild(stmt, makeStateAssign(targetState, ln, cl));
    appendChild(stmt, newNode(NodeKind.Continue, ln, cl));
  }

  rewriteNonAwaitingStmt(stmt: AstNode?): void {
    if (stmt == null) return;
    let k = stmt.kind;
    if (k == NodeKind.Return) {
      this.rewriteReturnIntoBlock(stmt);
      return;
    }
    if (k == NodeKind.Break) {
      if (this.innerLoopDepth == 0 && this.loopExitState >= 0) {
        this.rewriteJumpIntoBlock(stmt, this.loopExitState);
      }
      return;
    }
    if (k == NodeKind.Continue) {
      if (this.innerLoopDepth == 0 && this.loopCondState >= 0) {
        this.rewriteJumpIntoBlock(stmt, this.loopCondState);
      }
      return;
    }
    if (k == NodeKind.Block) {
      let savedScope = this.curScope;
      let prev: AstNode? = null;
      let ch = stmt.firstChild;
      while (ch != null) {
        let nxt = ch.next;
        if (ch.kind == NodeKind.Let || ch.kind == NodeKind.Signal || ch.kind == NodeKind.Derived) {
          let chTy: AstNode? = ch.typeNode;
          if (chTy == null && ch.right != null) {
            chTy = this.inferExprType(ch.right, ch.line, ch.col);
          }
          ch.right = this.rewriteExpr(ch.right);
          if (ch.kind == NodeKind.Let && ch.op == 1) {
            let bc = ch.firstChild;
            while (bc != null) {
              if (bc.nameLen > 0) this.pushLocalShadow(bc.namePtr, bc.nameLen, null);
              bc = bc.next;
            }
          } else if (ch.nameLen > 0) {
            this.pushLocalShadow(ch.namePtr, ch.nameLen, chTy);
          }
          prev = ch;
        } else if (isStmtKind(ch.kind)) {
          this.rewriteNonAwaitingStmt(ch);
          prev = ch;
        } else {
          ch.next = null;
          let rw = this.rewriteExpr(ch);
          if (rw != null) {
            rw.next = nxt;
            if (prev == null) stmt.firstChild = rw;
            else prev.next = rw;
            prev = rw;
          }
        }
        ch = nxt;
      }
      this.curScope = savedScope;
      return;
    }
    if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
      stmt.left = this.rewriteExpr(stmt.left);
      let savedThen = this.curScope;
      this.rewriteNonAwaitingStmt(stmt.right);
      this.curScope = savedThen;
      let savedElse = this.curScope;
      this.rewriteNonAwaitingStmt(stmt.extra);
      this.curScope = savedElse;
      return;
    }
    if (k == NodeKind.While) {
      stmt.left = this.rewriteExpr(stmt.left);
      this.innerLoopDepth += 1;
      let savedBody = this.curScope;
      this.rewriteNonAwaitingStmt(stmt.right);
      this.curScope = savedBody;
      this.innerLoopDepth -= 1;
      return;
    }
    if (k == NodeKind.For) {
      let savedFor = this.curScope;
      let init = stmt.extra;
      if (init != null) {
        if (init.kind == NodeKind.Let) {
          let initTy: AstNode? = init.typeNode;
          if (initTy == null && init.right != null) {
            initTy = this.inferExprType(init.right, init.line, init.col);
          }
          init.right = this.rewriteExpr(init.right);
          if (init.nameLen > 0) {
            this.pushLocalShadow(init.namePtr, init.nameLen, initTy);
          }
        } else {
          this.rewriteNonAwaitingStmt(init);
        }
      }
      stmt.left = this.rewriteExpr(stmt.left);
      stmt.right = this.rewriteExpr(stmt.right);
      this.innerLoopDepth += 1;
      this.rewriteNonAwaitingStmt(stmt.firstChild);
      this.innerLoopDepth -= 1;
      this.curScope = savedFor;
      return;
    }
    if (k == NodeKind.ForIn) {
      stmt.left = this.rewriteExpr(stmt.left);
      let savedFi = this.curScope;
      if (stmt.op == 1) {
        let bc = stmt.firstChild;
        while (bc != null) {
          if (bc.nameLen > 0) this.pushLocalShadow(bc.namePtr, bc.nameLen, null);
          bc = bc.next;
        }
      } else if (stmt.nameLen > 0) {
        this.pushLocalShadow(stmt.namePtr, stmt.nameLen, null);
      }
      this.innerLoopDepth += 1;
      this.rewriteNonAwaitingStmt(stmt.right);
      this.innerLoopDepth -= 1;
      this.curScope = savedFi;
      return;
    }
    if (k == NodeKind.Match) {
      stmt.left = this.rewriteExpr(stmt.left);
      let arm = stmt.firstChild;
      while (arm != null) {
        let savedArm = this.curScope;
        if (arm.extLen > 0) {
          this.pushLocalShadow(arm.extPtr, arm.extLen, null);
        }
        if (arm.op != 3) {
          let bc = arm.firstChild;
          while (bc != null) {
            if (bc.kind == NodeKind.Ident) {
              this.pushLocalShadow(bc.namePtr, bc.nameLen, null);
            }
            bc = bc.next;
          }
        }
        if (arm.extra != null) arm.extra = this.rewriteExpr(arm.extra);
        let ar = arm.right;
        if (ar != null) {
          if (isStmtKind(ar.kind)) this.rewriteNonAwaitingStmt(ar);
          else arm.right = this.rewriteExpr(ar);
        }
        this.curScope = savedArm;
        arm = arm.next;
      }
      return;
    }
    if (k == NodeKind.Try) {
      if (stmt.op == 3) {
        let savedTry = this.curScope;
        this.rewriteNonAwaitingStmt(stmt.left);
        this.curScope = savedTry;
      } else {
        stmt.left = this.rewriteExpr(stmt.left);
      }
      if (stmt.right != null) {
        let savedCatch = this.curScope;
        if (stmt.nameLen > 0) {
          this.pushLocalShadow(stmt.namePtr, stmt.nameLen, null);
        }
        if (stmt.op == 2) stmt.right = this.rewriteExpr(stmt.right);
        else this.rewriteNonAwaitingStmt(stmt.right);
        this.curScope = savedCatch;
      }
      return;
    }
    if (k == NodeKind.Defer) {
      let savedDef = this.curScope;
      if (stmt.left != null) this.rewriteNonAwaitingStmt(stmt.left);
      if (stmt.right != null) this.rewriteNonAwaitingStmt(stmt.right);
      this.curScope = savedDef;
      return;
    }
    if (k == NodeKind.With) {
      stmt.left = this.rewriteExpr(stmt.left);
      let savedW = this.curScope;
      this.rewriteNonAwaitingStmt(stmt.right);
      this.curScope = savedW;
      return;
    }
    if (k == NodeKind.Effect) {
      let savedEff = this.curScope;
      this.rewriteNonAwaitingStmt(stmt.right);
      this.curScope = savedEff;
      return;
    }
    if (k == NodeKind.ExprStmt || k == NodeKind.Throw || k == NodeKind.DeleteStmt) {
      stmt.left = this.rewriteExpr(stmt.left);
      return;
    }
    if (k == NodeKind.Let || k == NodeKind.Signal || k == NodeKind.Derived) {
      stmt.right = this.rewriteExpr(stmt.right);
      return;
    }
  }

  // Hoist any nested `await` expressions out of `expr` into `preBlk` while preserving
  // short-circuit evaluation for `&&`, `||`, and ternary expressions.
  extractAwaitsInExpr(expr: AstNode?, preBlk: AstNode): AstNode? {
    if (expr == null) return null;
    let k = expr.kind;
    if (k == NodeKind.Lambda || k == NodeKind.TypeNamed) return expr;
    if (k == NodeKind.Try || k == NodeKind.Match) {
      if (hasAwait(expr)) {
        this.reportUnsupportedAwait(expr);
      }
      return expr;
    }
    if (k == NodeKind.Await) {
      expr.left = this.extractAwaitsInExpr(expr.left, preBlk);
      let tmpName = makeAwaitTmpName(this.nextTmpId);
      this.nextTmpId += 1;
      let letNode = newNode(NodeKind.Let, expr.line, expr.col);
      letNode.namePtr = tmpName.data as usize;
      letNode.nameLen = tmpName.len as i32;
      letNode.right = expr;
      letNode.resolvedIdx = 1; // internal compiler temp marker
      appendChild(preBlk, letNode);
      return makeIdent(tmpName.data as usize, tmpName.len as i32, expr.line, expr.col);
    }
    if (k == NodeKind.Ternary) {
      if (hasAwait(expr.right) || hasAwait(expr.extra)) {
        let ln = expr.line;
        let cl = expr.col;
        let resTy = this.inferExprType(expr, ln, cl);
        let tmpName = makeAwaitTmpName(this.nextTmpId);
        this.nextTmpId += 1;
        let letNode = newNode(NodeKind.Let, ln, cl);
        letNode.namePtr = tmpName.data as usize;
        letNode.nameLen = tmpName.len as i32;
        letNode.typeNode = resTy;
        letNode.resolvedIdx = 1; // internal compiler temp marker
        appendChild(preBlk, letNode);

        let thenBlk = makeBlock(ln, cl);
        if (expr.right != null) {
          appendChild(thenBlk, makeAssignStmt(makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl), expr.right, ln, cl));
        }
        let elseBlk = makeBlock(ln, cl);
        if (expr.extra != null) {
          appendChild(elseBlk, makeAssignStmt(makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl), expr.extra, ln, cl));
        }
        let ifNode = newNode(NodeKind.If, ln, cl);
        ifNode.left = expr.left;
        ifNode.right = thenBlk;
        ifNode.extra = elseBlk;
        appendChild(preBlk, ifNode);
        return makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl);
      }
      expr.left = this.extractAwaitsInExpr(expr.left, preBlk);
      return expr;
    }
    if (k == NodeKind.Binary && (expr.op == TK_ANDAND || expr.op == TK_OROR)) {
      if (hasAwait(expr.right)) {
        let ln = expr.line;
        let cl = expr.col;
        let isAnd = expr.op == TK_ANDAND;
        let tmpName = makeAwaitTmpName(this.nextTmpId);
        this.nextTmpId += 1;
        let letNode = newNode(NodeKind.Let, ln, cl);
        letNode.namePtr = tmpName.data as usize;
        letNode.nameLen = tmpName.len as i32;
        letNode.typeNode = makeType("bool" as usize, 4, ln, cl);
        letNode.right = makeBool(0 if isAnd else 1, ln, cl);
        letNode.resolvedIdx = 1; // internal compiler temp marker
        appendChild(preBlk, letNode);

        let thenBlk = makeBlock(ln, cl);
        if (expr.right != null) {
          appendChild(thenBlk, makeAssignStmt(makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl), expr.right, ln, cl));
        }
        let ifNode = newNode(NodeKind.If, ln, cl);
        if (isAnd) {
          ifNode.left = expr.left;
        } else {
          let notLhs = newNode(NodeKind.Unary, ln, cl);
          notLhs.op = TK_BANG;
          notLhs.left = expr.left;
          ifNode.left = notLhs;
        }
        ifNode.right = thenBlk;
        appendChild(preBlk, ifNode);
        return makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl);
      }
      expr.left = this.extractAwaitsInExpr(expr.left, preBlk);
      return expr;
    }
    if (k == NodeKind.RecordLit) {
      let ch = expr.firstChild;
      while (ch != null) {
        if (ch.kind == NodeKind.Prop) {
          ch.right = this.extractAwaitsInExpr(ch.right, preBlk);
        }
        ch = ch.next;
      }
      return expr;
    }
    expr.left = this.extractAwaitsInExpr(expr.left, preBlk);
    expr.right = this.extractAwaitsInExpr(expr.right, preBlk);
    let prev: AstNode? = null;
    let ch = expr.firstChild;
    while (ch != null) {
      let nxt = ch.next;
      ch.next = null;
      let rw = this.extractAwaitsInExpr(ch, preBlk);
      if (rw != null) {
        rw.next = nxt;
        if (prev == null) expr.firstChild = rw;
        else prev.next = rw;
        prev = rw;
      }
      ch = nxt;
    }
    return expr;
  }

  emitAwait(subFutExpr: AstNode?, dstVarPtr: usize, dstVarLen: i32, dstTypeNode: AstNode?, isInternalDst: bool, line: i32, col: i32): void {
    let subTy = this.inferExprType(subFutExpr, line, col);
    let unwrappedSub = unwrapTypeNode(subTy);
    if (
      unwrappedSub != null &&
      nameEq(unwrappedSub.namePtr, unwrappedSub.nameLen, this.futStruct.namePtr, this.futStruct.nameLen)
    ) {
      let mb = new ByteBuffer(128);
      mb.writeString("recursive 'async' function '" as u8*);
      mb.writeBytes(this.fnNode.namePtr as u8*, this.fnNode.nameLen as isize);
      mb.writeString("' cannot directly 'await' itself (infinite future size)" as u8*);
      let fid = subFutExpr.fileId if (subFutExpr != null && subFutExpr.fileId > 0) else this.fnNode.fileId;
      diagErrorAtFileId(fid, line, col, mb.toView());
      return;
    }

    let resInfo = lookupFutureResult(this.prog, this.asyncFns, subTy);
    let subField = makeSubFieldName(this.nextSubId);
    this.nextSubId += 1;
    appendChild(this.futStruct, makeField(subField.data as usize, subField.len as i32, cloneAstTree(subTy, 0), line, col));

    // Rewrite sub-future expression BEFORE binding any newly declared destination variable
    let rwFut = this.rewriteExpr(subFutExpr);
    if (rwFut != null) {
      this.emit(makeAssignStmt(
        makeThisMember(subField.data as usize, subField.len as i32, line, col),
        rwFut,
        line,
        col
      ));
    }
    let pollState = this.newState(line, col);
    this.emitJump(pollState.id, line, col);

    // Poll state: if (!this.__sub_k.poll()) { return false; }
    this.curState = pollState;
    let subRef = makeThisMember(subField.data as usize, subField.len as i32, line, col);
    let pollCall = makeCall(makeMember(subRef, "poll" as usize, 4, line, col), line, col);
    let notPoll = newNode(NodeKind.Unary, line, col);
    notPoll.op = TK_BANG;
    notPoll.left = pollCall;
    let yieldBlk = makeBlock(line, col);
    appendChild(yieldBlk, makeReturnBool(0, line, col));
    let ifPending = newNode(NodeKind.If, line, col);
    ifPending.left = notPoll;
    ifPending.right = yieldBlk;
    this.emit(ifPending);

    // Bind hoisted local AFTER evaluating the awaited sub-future expression
    if (dstVarLen > 0) {
      let varTy = dstTypeNode if dstTypeNode != null else resInfo.resultType;
      let hoisted = this.allocHoistedVar(dstVarPtr, dstVarLen, varTy, line, col, isInternalDst);
      if (!resInfo.isVoid && resInfo.fieldLen > 0) {
        let subRef2 = makeThisMember(subField.data as usize, subField.len as i32, line, col);
        let resMem = makeMember(subRef2, resInfo.fieldPtr, resInfo.fieldLen, line, col);
        this.emit(makeAssignStmt(
          makeThisMember(hoisted.namePtr, hoisted.nameLen, line, col),
          resMem,
          line,
          col
        ));
      }
      this.pushHoistedScope(dstVarPtr, dstVarLen, hoisted);
    }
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
      let savedScope = this.curScope;
      this.lowerStmtList(stmt.firstChild, breakTarget, contTarget);
      this.curScope = savedScope;
      return;
    }

    if (k == NodeKind.Let) {
      let isInternal = stmt.resolvedIdx == 1;
      stmt.resolvedIdx = 0;
      let rhs = stmt.right;
      if (rhs != null && rhs.kind == NodeKind.Await) {
        let preBlk = makeBlock(ln, cl);
        rhs.left = this.extractAwaitsInExpr(rhs.left, preBlk);
        if (preBlk.firstChild != null) {
          this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
        }
        this.emitAwait(rhs.left, stmt.namePtr, stmt.nameLen, stmt.typeNode, isInternal, ln, cl);
        return;
      }
      if (rhs != null) {
        let preBlk = makeBlock(ln, cl);
        stmt.right = this.extractAwaitsInExpr(rhs, preBlk);
        if (preBlk.firstChild != null) {
          this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
        }
      }
      if (stmt.nameLen > 0) {
        let varTy = stmt.typeNode if stmt.typeNode != null else this.inferExprType(stmt.right, ln, cl);
        let rw = this.rewriteExpr(stmt.right) if stmt.right != null else null;
        let hoisted = this.allocHoistedVar(stmt.namePtr, stmt.nameLen, varTy, ln, cl, isInternal);
        if (rw != null) {
          this.emit(makeAssignStmt(makeThisMember(hoisted.namePtr, hoisted.nameLen, ln, cl), rw, ln, cl));
        }
        this.pushHoistedScope(stmt.namePtr, stmt.nameLen, hoisted);
      } else {
        this.rewriteNonAwaitingStmt(stmt);
        this.emit(stmt);
      }
      return;
    }

    if (k == NodeKind.ExprStmt) {
      let ex = stmt.left;
      if (ex != null && ex.kind == NodeKind.Await) {
        let preBlk = makeBlock(ln, cl);
        ex.left = this.extractAwaitsInExpr(ex.left, preBlk);
        if (preBlk.firstChild != null) {
          this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
        }
        this.emitAwait(ex.left, 0, 0, null, false, ln, cl);
        return;
      }
      if (ex != null) {
        let preBlk = makeBlock(ln, cl);
        stmt.left = this.extractAwaitsInExpr(ex, preBlk);
        if (preBlk.firstChild != null) {
          this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
        }
      }
      stmt.left = this.rewriteExpr(stmt.left);
      this.emit(stmt);
      return;
    }

    if (k == NodeKind.Throw) {
      if (stmt.left != null) {
        let preBlk = makeBlock(ln, cl);
        stmt.left = this.extractAwaitsInExpr(stmt.left, preBlk);
        if (preBlk.firstChild != null) {
          this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
        }
      }
      stmt.left = this.rewriteExpr(stmt.left);
      this.emit(stmt);
      return;
    }

    if (k == NodeKind.Return) {
      if (stmt.left != null) {
        let preBlk = makeBlock(ln, cl);
        stmt.left = this.extractAwaitsInExpr(stmt.left, preBlk);
        if (preBlk.firstChild != null) {
          this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
        }
      }
      if (!this.isVoid && stmt.left != null) {
        let rw = this.rewriteExpr(stmt.left);
        if (rw != null) {
          this.emit(makeAssignStmt(makeThisMember("__result" as usize, 8, ln, cl), rw, ln, cl));
        }
      }
      this.emit(makeStateAssign(-1, ln, cl));
      this.emit(makeAssignStmt(makeThisMember("__done" as usize, 6, ln, cl), makeBool(1, ln, cl), ln, cl));
      this.emit(makeReturnBool(1, ln, cl));
      return;
    }

    if (k == NodeKind.If) {
      if (!hasAwait(stmt)) {
        this.rewriteNonAwaitingStmt(stmt);
        this.emit(stmt);
        return;
      }
      let preBlk = makeBlock(ln, cl);
      stmt.left = this.extractAwaitsInExpr(stmt.left, preBlk);
      if (preBlk.firstChild != null) {
        this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
      }
      let thenSt = this.newState(ln, cl);
      let hasElse = stmt.extra != null;
      let elseSt: AsyncState? = this.newState(ln, cl) if hasElse else null;
      let joinSt = this.newState(ln, cl);

      let brThen = makeBlock(ln, cl);
      appendChild(brThen, makeStateAssign(thenSt.id, ln, cl));
      appendChild(brThen, newNode(NodeKind.Continue, ln, cl));

      let brElse = makeBlock(ln, cl);
      let elseTarget = elseSt.id if elseSt != null else joinSt.id;
      appendChild(brElse, makeStateAssign(elseTarget, ln, cl));
      appendChild(brElse, newNode(NodeKind.Continue, ln, cl));

      let ifDispatch = newNode(NodeKind.If, ln, cl);
      ifDispatch.left = this.rewriteExpr(stmt.left);
      ifDispatch.right = brThen;
      ifDispatch.extra = brElse;
      this.emit(ifDispatch);

      this.curState = thenSt;
      let savedThenScope = this.curScope;
      if (stmt.right != null) {
        this.lowerStmt(stmt.right, breakTarget, contTarget);
      }
      this.curScope = savedThenScope;
      this.emitJump(joinSt.id, ln, cl);

      if (elseSt != null && stmt.extra != null) {
        this.curState = elseSt;
        let savedElseScope = this.curScope;
        this.lowerStmt(stmt.extra, breakTarget, contTarget);
        this.curScope = savedElseScope;
        this.emitJump(joinSt.id, ln, cl);
      }

      this.curState = joinSt;
      return;
    }

    if (k == NodeKind.While) {
      if (!hasAwait(stmt)) {
        this.rewriteNonAwaitingStmt(stmt);
        this.emit(stmt);
        return;
      }
      let condSt = this.newState(ln, cl);
      let bodySt = this.newState(ln, cl);
      let exitSt = this.newState(ln, cl);
      this.emitJump(condSt.id, ln, cl);

      this.curState = condSt;
      let preBlk = makeBlock(ln, cl);
      stmt.left = this.extractAwaitsInExpr(stmt.left, preBlk);
      if (preBlk.firstChild != null) {
        this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
      }
      let brBody = makeBlock(ln, cl);
      appendChild(brBody, makeStateAssign(bodySt.id, ln, cl));
      appendChild(brBody, newNode(NodeKind.Continue, ln, cl));
      let brExit = makeBlock(ln, cl);
      appendChild(brExit, makeStateAssign(exitSt.id, ln, cl));
      appendChild(brExit, newNode(NodeKind.Continue, ln, cl));
      let ifCond = newNode(NodeKind.If, ln, cl);
      ifCond.left = this.rewriteExpr(stmt.left);
      ifCond.right = brBody;
      ifCond.extra = brExit;
      this.emit(ifCond);

      this.curState = bodySt;
      let savedCond = this.loopCondState;
      let savedExit = this.loopExitState;
      let savedInner = this.innerLoopDepth;
      let savedBodyScope = this.curScope;
      this.loopCondState = condSt.id;
      this.loopExitState = exitSt.id;
      this.innerLoopDepth = 0;
      if (stmt.right != null) {
        this.lowerStmt(stmt.right, exitSt.id, condSt.id);
      }
      this.curScope = savedBodyScope;
      this.loopCondState = savedCond;
      this.loopExitState = savedExit;
      this.innerLoopDepth = savedInner;
      this.emitJump(condSt.id, ln, cl);

      this.curState = exitSt;
      return;
    }

    if (
      k == NodeKind.For ||
      k == NodeKind.ForIn ||
      k == NodeKind.Match ||
      k == NodeKind.Try ||
      k == NodeKind.Defer ||
      k == NodeKind.With
    ) {
      if (hasAwait(stmt)) {
        this.reportUnsupportedAwait(stmt);
        return;
      }
      this.rewriteNonAwaitingStmt(stmt);
      this.emit(stmt);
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

    this.rewriteNonAwaitingStmt(stmt);
    this.emit(stmt);
  }
}

function lowerOneAsyncFn(prog: AstNode, asyncFns: AsyncFnInfo?, fn: AstNode, info: AsyncFnInfo): void {
  let ln = fn.line;
  let cl = fn.col;
  let body = fn.right;
  if (body == null) return;

  // 1. Synthesize value `struct <fn>__Future`
  let futStruct = newNode(NodeKind.Struct, ln, cl);
  futStruct.fileId = fn.fileId;
  futStruct.namePtr = info.futNamePtr;
  futStruct.nameLen = info.futNameLen;
  futStruct.op = fn.op & 1; // preserve export flag if exported

  // Core state-machine fields
  appendChild(futStruct, makeField("__state" as usize, 7, makeType("i32" as usize, 3, ln, cl), ln, cl));
  appendChild(futStruct, makeField("__done" as usize, 6, makeType("bool" as usize, 4, ln, cl), ln, cl));
  if (!info.isVoid && info.retType != null) {
    appendChild(futStruct, makeField("__result" as usize, 8, cloneAstTree(info.retType, 0), ln, cl));
  }

  let ctx = new AsyncLowerCtx(prog, asyncFns, fn, futStruct, info.isVoid);

  // Hoist parameters into struct fields
  let p = fn.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param && p.nameLen > 0) {
      let hoisted = ctx.allocHoistedVar(p.namePtr, p.nameLen, p.typeNode, p.line, p.col, false);
      ctx.pushHoistedScope(p.namePtr, p.nameLen, hoisted);
    }
    p = p.next;
  }
  let paramScope = ctx.curScope;

  // 2. Lower function body into state-machine states
  let entryState = ctx.newState(ln, cl);
  ctx.curState = entryState;
  ctx.lowerStmt(body, -1, -1);
  ctx.curScope = paramScope;
  // Implicit completion at end of body
  ctx.emit(makeStateAssign(-1, ln, cl));
  ctx.emit(makeAssignStmt(makeThisMember("__done" as usize, 6, ln, cl), makeBool(1, ln, cl), ln, cl));
  ctx.emit(makeReturnBool(1, ln, cl));

  // 3. Build `poll(): bool` method with `while (true) { if (this.__state == 0) ... }`
  let pollFn = newNode(NodeKind.Fn, ln, cl);
  pollFn.fileId = fn.fileId;
  pollFn.namePtr = "poll" as usize;
  pollFn.nameLen = 4;
  pollFn.op = fn.op & DECL_FLAG_NO_GC;
  pollFn.typeNode = cloneAsyncAnnotations(fn.typeNode);
  pollFn.extra = makeType("bool" as usize, 4, ln, cl);

  let defaultDoneBlk = makeBlock(ln, cl);
  appendChild(defaultDoneBlk, makeReturnBool(1, ln, cl));

  // Build `if (this.__state == 0) { ... } else if (this.__state == 1) { ... } else { return true; }`
  let dispatchRoot: AstNode? = null;
  let prevIf: AstNode? = null;
  let st = ctx.statesHead;
  while (st != null) {
    let cmp = newNode(NodeKind.Binary, ln, cl);
    cmp.op = TK_EQEQ;
    cmp.left = makeThisMember("__state" as usize, 7, ln, cl);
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

  let pollBody = makeBlock(ln, cl);
  appendChild(pollBody, whileNode);
  appendChild(pollBody, makeReturnBool(1, ln, cl));
  pollFn.right = pollBody;
  appendChild(futStruct, pollFn);

  // 4. Build `blockOn(): RetTy` method
  let blockOnFn = newNode(NodeKind.Fn, ln, cl);
  blockOnFn.fileId = fn.fileId;
  blockOnFn.namePtr = "blockOn" as usize;
  blockOnFn.nameLen = 7;
  blockOnFn.op = fn.op & DECL_FLAG_NO_GC;
  blockOnFn.typeNode = cloneAsyncAnnotations(fn.typeNode);
  if (!info.isVoid && info.retType != null) {
    blockOnFn.extra = cloneAstTree(info.retType, 0);
  } else {
    blockOnFn.extra = makeType("void" as usize, 4, ln, cl);
  }
  let boBody = makeBlock(ln, cl);
  let boPollCall = makeCall(makeThisMember("poll" as usize, 4, ln, cl), ln, cl);
  let boNotPoll = newNode(NodeKind.Unary, ln, cl);
  boNotPoll.op = TK_BANG;
  boNotPoll.left = boPollCall;
  let boWhile = newNode(NodeKind.While, ln, cl);
  boWhile.left = boNotPoll;
  boWhile.right = makeBlock(ln, cl);
  appendChild(boBody, boWhile);
  if (!info.isVoid) {
    let boRet = newNode(NodeKind.Return, ln, cl);
    boRet.left = makeThisMember("__result" as usize, 8, ln, cl);
    appendChild(boBody, boRet);
  }
  blockOnFn.right = boBody;
  appendChild(futStruct, blockOnFn);

  // 5. Append future struct to program and hoist its methods (`poll`, `blockOn`)
  appendChild(prog, futStruct);
  hoistMethods(prog, futStruct);

  // 6. Rewrite original `async function foo(...)` to return `foo__Future { __state: 0, __done: false, p0: p0, ... }`
  fn.op = fn.op & (~DECL_FLAG_ASYNC);
  fn.extra = makeType(info.futNamePtr, info.futNameLen, ln, cl);

  let rec = newNode(NodeKind.RecordLit, ln, cl);
  rec.left = makeIdent(info.futNamePtr, info.futNameLen, ln, cl);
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
  let retFut = newNode(NodeKind.Return, ln, cl);
  retFut.left = rec;
  let newBody = makeBlock(ln, cl);
  appendChild(newBody, retFut);
  fn.right = newBody;
}

export function lowerAsyncFunctions(prog: AstNode): void {
  // Pass 1: collect all `async function` declarations in the program
  let head: AsyncFnInfo? = null;
  let tail: AsyncFnInfo? = null;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && (cur.op & DECL_FLAG_ASYNC) != 0 && cur.right != null) {
      let futName = makeFutureStructName(cur.namePtr, cur.nameLen);
      let isVoid = cur.extra == null || isElabVoidTypeNode(cur.extra);
      let info = AsyncFnInfo {
        fnNamePtr: cur.namePtr,
        fnNameLen: cur.nameLen,
        futNamePtr: futName.data as usize,
        futNameLen: futName.len as i32,
        retType: cur.extra,
        isVoid: isVoid,
        next: null,
      };
      if (tail != null) tail.next = info;
      else head = info;
      tail = info;
    }
    cur = cur.next;
  }

  if (head == null) return;

  // Pass 2: lower each `async function` into its zero-heap Future state machine
  cur = prog.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    if (cur.kind == NodeKind.Fn && (cur.op & DECL_FLAG_ASYNC) != 0 && cur.right != null) {
      let info = findAsyncFnInfo(head, cur.namePtr, cur.nameLen);
      if (info != null) {
        lowerOneAsyncFn(prog, head, cur, info);
      }
    }
    cur = nxt;
  }
}
