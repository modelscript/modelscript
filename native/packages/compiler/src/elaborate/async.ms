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
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileId } from "../diag";
import {
  AstNode,
  DECL_FLAG_ASYNC,
  FOR_FLAG_AWAIT,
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
  TK_PLUS,
  TK_STAR,
} from "../parse/tokens";
import { findDeclByKindAndNamePtr, getElabEnumVars, hoistMethods } from "./decls";
import { isElabVoidTypeNode } from "./util";

const MAX_ASYNC_TAIL_DEPTH: i32 = 128;

class AsyncTailEdge {
  target: AsyncFnInfo;
  next: AsyncTailEdge?;
}

class AsyncFnInfo {
  fnNamePtr: usize;
  fnNameLen: i32;
  futNamePtr: usize;
  futNameLen: i32;
  retType: AstNode?;
  isVoid: bool;
  fnNode: AstNode?;
  tailEdges: AsyncTailEdge?;
  sccIndex: i32;
  sccLow: i32;
  onStack: bool;
  sccId: i32;
  sccSize: i32;
  sccHasCycle: bool;
  lowered: bool;
  next: AsyncFnInfo?;
}

function newAsyncFnInfo(
  fnNamePtr: usize,
  fnNameLen: i32,
  futNamePtr: usize,
  futNameLen: i32,
  retType: AstNode?,
  isVoid: bool,
  fnNode: AstNode?
): AsyncFnInfo {
  return AsyncFnInfo {
    fnNamePtr: fnNamePtr,
    fnNameLen: fnNameLen,
    futNamePtr: futNamePtr,
    futNameLen: futNameLen,
    retType: retType,
    isVoid: isVoid,
    fnNode: fnNode,
    tailEdges: null,
    sccIndex: -1,
    sccLow: -1,
    onStack: false,
    sccId: -1,
    sccSize: 0,
    sccHasCycle: false,
    lowered: false,
    next: null,
  };
}

class AsyncGroupMember {
  info: AsyncFnInfo;
  entryState: AsyncState?;
  entryStateId: i32;
  paramScope: AsyncScopeEntry?;
  paramFields: AsyncScopeEntry?;
  next: AsyncGroupMember?;
}

class AsyncTailGroup {
  membersHead: AsyncGroupMember?;
  membersTail: AsyncGroupMember?;
  size: i32;
}

class AsyncSccStackNode {
  info: AsyncFnInfo;
  next: AsyncSccStackNode?;
}

class AsyncSccState {
  nextIndex: i32;
  nextSccId: i32;
  stack: AsyncSccStackNode?;
}

class AsyncResolvedTailCall {
  target: AsyncFnInfo;
  recvExpr: AstNode?;
}

class AsyncTailArgTmp {
  tmpPtr: usize;
  tmpLen: i32;
  fieldPtr: usize;
  fieldLen: i32;
  next: AsyncTailArgTmp?;
}

class AsyncVar {
  namePtr: usize;
  nameLen: i32;
  typeNode: AstNode?;
  next: AsyncVar?;
}

function isBlockingLockGuardType(tyNode: AstNode?): bool {
  let u = unwrapTypeNode(tyNode);
  if (u == null || u.nameLen <= 0) return false;
  return (
    nameEq(u.namePtr, u.nameLen, "MutexGuard" as usize, 10) ||
    nameEq(u.namePtr, u.nameLen, "LockGuard" as usize, 9) ||
    nameEq(u.namePtr, u.nameLen, "ReadGuard" as usize, 9) ||
    nameEq(u.namePtr, u.nameLen, "WriteGuard" as usize, 10) ||
    nameEq(u.namePtr, u.nameLen, "RwReadGuard" as usize, 11) ||
    nameEq(u.namePtr, u.nameLen, "RwWriteGuard" as usize, 12)
  );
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

class AsyncDeferEntry {
  stmt: AstNode;
  isErr: i32;
  scopeTag: i32;
  next: AsyncDeferEntry?;
}

class MatchArmMeta {
  body: AstNode?;
  state: AsyncState;
  bindHead: AsyncScopeEntry?;
  next: MatchArmMeta?;
}

class FutureResultInfo {
  fieldPtr: usize;
  fieldLen: i32;
  resultType: AstNode?;
  isVoid: bool;
}

function writeDec(buf: u8*, pos: i32, val: i32): i32 {
  if (val == 0) {
    unsafe { buf[pos] = '0' as u8; }
    return pos + 1;
  }
  let v = val;
  let start = pos;
  while (v > 0) {
    unsafe { buf[pos] = (('0' as i32) + (v % 10)) as u8; }
    pos += 1;
    v = v / 10;
  }
  let lo = start;
  let hi = pos - 1;
  while (lo < hi) {
    unsafe { let tmp = buf[lo];
    buf[lo] = buf[hi];
    buf[hi] = tmp; }
    lo += 1;
    hi -= 1;
  }
  return pos;
}

function makeFutureStructName(fnNamePtr: usize, fnNameLen: i32): String {
  let total = fnNameLen + 8; // "__Future"
  let buf = alloc(total + 1);
  copyBytes(buf, fnNamePtr, fnNameLen as usize);
  copyBytes(buf + (fnNameLen as usize), "__Future" as usize, 8);
  unsafe { (buf as u8*)[total] = 0 as u8; }
  return String.new(buf, total as isize);
}

function makeTailGroupStructName(idx: i32): String {
  unsafe {
    let buf = alloc(32) as u8*;
    copyBytes(buf as usize, "__AsyncTailGroup_" as usize, 17);
    let pos = writeDec(buf, 17, idx);
    buf[pos] = 0 as u8;
    return String.new(buf as usize, pos as isize);
  }
}

function astTypesEqual(a: AstNode?, b: AstNode?, depth: i32): bool {
  if (a == null && b == null) return true;
  if (a == null || b == null || depth > 16) return false;
  if (a.kind != b.kind) return false;
  if (!nameEq(a.namePtr, a.nameLen, b.namePtr, b.nameLen)) return false;
  if (a.op != b.op || a.intVal != b.intVal) return false;
  if (!astTypesEqual(a.left, b.left, depth + 1)) return false;
  if (!astTypesEqual(a.right, b.right, depth + 1)) return false;
  if (!astTypesEqual(a.typeNode, b.typeNode, depth + 1)) return false;
  let ca = a.firstChild;
  let cb = b.firstChild;
  while (ca != null && cb != null) {
    if (!astTypesEqual(ca, cb, depth + 1)) return false;
    ca = ca.next;
    cb = cb.next;
  }
  return ca == null && cb == null;
}

function asyncRetTypesMatch(a: AsyncFnInfo, b: AsyncFnInfo): bool {
  if (a.isVoid && b.isVoid) return true;
  if (a.isVoid || b.isVoid) return false;
  return astTypesEqual(a.retType, b.retType, 0);
}

function countFnParams(fn: AstNode?): i32 {
  if (fn == null) return 0;
  let n = 0;
  let p = fn.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param) n += 1;
    p = p.next;
  }
  return n;
}

function countCallArgs(call: AstNode): i32 {
  let n = 0;
  let a = call.firstChild;
  while (a != null) {
    n += 1;
    a = a.next;
  }
  return n;
}

function fnFirstParamIsThis(fn: AstNode?): bool {
  if (fn == null) return false;
  let p = fn.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param) {
      return nameEq(p.namePtr, p.nameLen, "this" as usize, 4);
    }
    p = p.next;
  }
  return false;
}

function addAsyncTailEdge(caller: AsyncFnInfo, target: AsyncFnInfo): void {
  let cur = caller.tailEdges;
  while (cur != null) {
    if (cur.target == target) return;
    cur = cur.next;
  }
  caller.tailEdges = AsyncTailEdge { target: target, next: caller.tailEdges };
}

function makeSubFieldName(idx: i32): String {
  unsafe { let buf = alloc(24) as u8*;
  copyBytes(buf as usize, "__sub_" as usize, 6);
  let pos = writeDec(buf, 6, idx);
  buf[pos] = 0 as u8;
  return String.new(buf as usize, pos as isize); }
}

function makeAwaitTmpName(idx: i32): String {
  unsafe { let buf = alloc(24) as u8*;
  copyBytes(buf as usize, "__aw_" as usize, 5);
  let pos = writeDec(buf, 5, idx);
  buf[pos] = 0 as u8;
  return String.new(buf as usize, pos as isize); }
}

function makeAlocFieldName(idx: i32, srcPtr: usize, srcLen: i32): String {
  unsafe { let buf = alloc(srcLen + 24) as u8*;
  copyBytes(buf as usize, "__aloc_" as usize, 7);
  let pos = writeDec(buf, 7, idx);
  buf[pos] = '_' as u8;
  pos += 1;
  copyBytes((buf as usize) + (pos as usize), srcPtr, srcLen as usize);
  pos += srcLen;
  buf[pos] = 0 as u8;
  return String.new(buf as usize, pos as isize); }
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
      if (nameEq(c.namePtr, c.nameLen, "opt" as usize, 3)) {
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
        nameEq(c.namePtr, c.nameLen, "opt" as usize, 3)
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
  if (nameEq(p, l, "pure" as usize, 4)) return true;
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
  let st = findDeclByKindAndNamePtr(prog, NodeKind.Struct, namePtr, nameLen);
  if (st != null) return st;
  return findDeclByKindAndNamePtr(prog, NodeKind.Class, namePtr, nameLen);
}

function findFnDecl(prog: AstNode, namePtr: usize, nameLen: i32): AstNode? {
  return findDeclByKindAndNamePtr(prog, NodeKind.Fn, namePtr, nameLen);
}

function findGlobalLetDecl(prog: AstNode, namePtr: usize, nameLen: i32): AstNode? {
  return findDeclByKindAndNamePtr(prog, NodeKind.GlobalLet, namePtr, nameLen);
}

function findMethodDecl(prog: AstNode, typePtr: usize, typeLen: i32, methodPtr: usize, methodLen: i32): AstNode? {
  let total = typeLen + 1 + methodLen;
  let buf = alloc(total + 1);
  copyBytes(buf, typePtr, typeLen as usize);
  unsafe { (buf as u8*)[typeLen] = '_' as u8; }
  copyBytes(buf + ((typeLen + 1) as usize), methodPtr, methodLen as usize);
  unsafe { (buf as u8*)[total] = 0 as u8; }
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

function isOptTypeNode(ty: AstNode?): bool {
  return ty != null && ty.kind == NodeKind.TypeNamed && ty.firstChild != null && nameEq(ty.namePtr, ty.nameLen, "opt" as usize, 3);
}

function substAsyncTypeParams(ty: AstNode?, paramHead: AstNode?, argHead: AstNode?, depth: i32): AstNode? {
  if (ty == null || depth > 16) return null;
  if (paramHead != null && argHead != null && ty.kind == NodeKind.TypeNamed && ty.firstChild == null) {
    let p: AstNode? = paramHead;
    let a: AstNode? = argHead;
    while (p != null && a != null) {
      if (nameEq(ty.namePtr, ty.nameLen, p.namePtr, p.nameLen)) {
        return cloneAstTree(a, 0);
      }
      p = p.next;
      a = a.next;
    }
  }
  let res = newNode(ty.kind, ty.line, ty.col);
  res.namePtr = ty.namePtr;
  res.nameLen = ty.nameLen;
  res.extPtr = ty.extPtr;
  res.extLen = ty.extLen;
  res.op = ty.op;
  res.intVal = ty.intVal;
  res.intVal64 = ty.intVal64;
  if (ty.left != null) res.left = substAsyncTypeParams(ty.left, paramHead, argHead, depth + 1);
  if (ty.right != null) res.right = substAsyncTypeParams(ty.right, paramHead, argHead, depth + 1);
  if (ty.typeNode != null) res.typeNode = substAsyncTypeParams(ty.typeNode, paramHead, argHead, depth + 1);
  let ch = ty.firstChild;
  while (ch != null) {
    let sc = substAsyncTypeParams(ch, paramHead, argHead, depth + 1);
    if (sc != null) {
      sc.next = null;
      appendChild(res, sc);
    }
    ch = ch.next;
  }
  return res;
}

function findNestedMethodDecl(st: AstNode, methodPtr: usize, methodLen: i32): AstNode? {
  let ch = st.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Fn && nameEq(ch.namePtr, ch.nameLen, methodPtr, methodLen)) {
      return ch;
    }
    ch = ch.next;
  }
  return null;
}

function findMethodRetTypeInHierarchy(
  prog: AstNode,
  asyncFns: AsyncFnInfo?,
  baseTy: AstNode,
  methodPtr: usize,
  methodLen: i32,
  line: i32,
  col: i32
): AstNode? {
  if (baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) return null;
  let curPtr = baseTy.namePtr;
  let curLen = baseTy.nameLen;
  let curArgs: AstNode? = baseTy.firstChild;
  let steps = 0;
  while (steps < 32 && curLen > 0) {
    let st = findStructDecl(prog, curPtr, curLen);
    let hoisted = findMethodDecl(prog, curPtr, curLen, methodPtr, methodLen);
    if (hoisted != null) {
      if (asyncFns != null) {
        let iai = findAsyncFnInfo(asyncFns, hoisted.namePtr, hoisted.nameLen);
        if (iai != null) return makeType(iai.futNamePtr, iai.futNameLen, line, col);
      }
      if (hoisted.extra != null) {
        if (st != null && st.left != null && curArgs != null) {
          return substAsyncTypeParams(hoisted.extra, st.left, curArgs, 0);
        }
        return cloneAstTree(hoisted.extra, 0);
      }
      return null;
    }
    if (st != null) {
      let nested = findNestedMethodDecl(st, methodPtr, methodLen);
      if (nested != null) {
        if (nested.extra != null) {
          if (st.left != null && curArgs != null) {
            return substAsyncTypeParams(nested.extra, st.left, curArgs, 0);
          }
          return cloneAstTree(nested.extra, 0);
        }
        return null;
      }
      if (st.kind != NodeKind.Class) break;
      let parentTy = st.right;
      if (parentTy == null || parentTy.kind != NodeKind.TypeNamed || parentTy.nameLen <= 0) break;
      if (nameEq(parentTy.namePtr, parentTy.nameLen, curPtr, curLen)) break;
      let nextArgs: AstNode? = null;
      if (parentTy.firstChild != null) {
        if (st.left != null && curArgs != null) {
          let sParent = substAsyncTypeParams(parentTy, st.left, curArgs, 0);
          nextArgs = sParent.firstChild if sParent != null else null;
        } else {
          nextArgs = parentTy.firstChild;
        }
      }
      curPtr = parentTy.namePtr;
      curLen = parentTy.nameLen;
      curArgs = nextArgs;
      steps += 1;
      continue;
    }
    break;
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
            let rTy = ch.typeNode;
            if (rTy != null && st.left != null && futType.firstChild != null) {
              rTy = substAsyncTypeParams(rTy, st.left, futType.firstChild, 0);
            }
            return FutureResultInfo {
              fieldPtr: "__result" as usize,
              fieldLen: 8,
              resultType: rTy,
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
        let fTy = fallbackField.typeNode;
        if (fTy != null && st.left != null && futType.firstChild != null) {
          fTy = substAsyncTypeParams(fTy, st.left, futType.firstChild, 0);
        }
        return FutureResultInfo {
          fieldPtr: "result" as usize,
          fieldLen: 6,
          resultType: fTy,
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
    k == NodeKind.SyncStmt ||
    k == NodeKind.Signal ||
    k == NodeKind.Derived ||
    k == NodeKind.Effect
  );
}

function findFnThrowsType(prog: AstNode, namePtr: usize, nameLen: i32): AstNode? {
  let fn = findFnDecl(prog, namePtr, nameLen);
  if (fn != null && fn.throwsType != null) return cloneAstTree(fn.throwsType, 0);
  return null;
}

function exprHasCall(node: AstNode?): bool {
  if (node == null) return false;
  let k = node.kind;
  if (k == NodeKind.Lambda) return false;
  if (k == NodeKind.Call || k == NodeKind.Throw) return true;
  if (exprHasCall(node.left)) return true;
  if (exprHasCall(node.right)) return true;
  if (exprHasCall(node.extra)) return true;
  let ch = node.firstChild;
  while (ch != null) {
    if (exprHasCall(ch)) return true;
    ch = ch.next;
  }
  return false;
}

function hasDeferStmt(blk: AstNode): bool {
  let ch = blk.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Defer) return true;
    ch = ch.next;
  }
  return false;
}

function makeAsyncTmpName(prefixPtr: usize, prefixLen: i32, idx: i32): String {
  unsafe { let buf = alloc(prefixLen + 20) as u8*;
  copyBytes(buf as usize, prefixPtr, prefixLen as usize);
  let pos = writeDec(buf, prefixLen, idx);
  buf[pos] = 0 as u8;
  return String.new(buf as usize, pos as isize); }
}

function findEnumVariantFieldType(scrutTy: AstNode?, varNamePtr: usize, varNameLen: i32, bindIdx: i32): AstNode? {
  if (varNameLen <= 0) return null;
  let ev = getElabEnumVars();
  let enumPtr: usize = 0;
  let enumLen = 0;
  if (scrutTy != null && scrutTy.kind == NodeKind.TypeNamed) {
    enumPtr = scrutTy.namePtr;
    enumLen = scrutTy.nameLen;
  }
  let fallback: AstNode? = null;
  while (ev != null) {
    if (nameEq(ev.namePtr, ev.nameLen, varNamePtr, varNameLen)) {
      let matchEnum = enumLen == 0 || nameEq(ev.enumNamePtr, ev.enumNameLen, enumPtr, enumLen);
      let fieldTy: AstNode? = null;
      let f = ev.payloadFields;
      let fi = 0;
      while (f != null) {
        if (fi == bindIdx && f.typeNode != null) {
          fieldTy = cloneAstTree(f.typeNode, 0);
          break;
        }
        fi += 1;
        f = f.next;
      }
      if (fieldTy == null && bindIdx == 0 && ev.payloadTypeNode != null) {
        fieldTy = cloneAstTree(ev.payloadTypeNode, 0);
      }
      if (fieldTy != null) {
        if (matchEnum) return fieldTy;
        if (fallback == null) fallback = fieldTy;
      }
    }
    ev = ev.next;
  }
  return fallback;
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
  deferStack: AsyncDeferEntry?;
  nextScopeTag: i32;
  loopDeferTag: i32;
  tryCatchState: i32;
  tryCaughtVar: AsyncVar?;
  tryErrVar: AsyncVar?;
  tryDeferTag: i32;
  nextAuxId: i32;
  tailGroup: AsyncTailGroup?;
  curFnInfo: AsyncFnInfo?;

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
    this.deferStack = null;
    this.nextScopeTag = 1;
    this.loopDeferTag = 0;
    this.tryCatchState = -1;
    this.tryCaughtVar = null;
    this.tryErrVar = null;
    this.tryDeferTag = 0;
    this.nextAuxId = 0;
    this.tailGroup = null;
    this.curFnInfo = null;
  }

  findTailGroupMember(info: AsyncFnInfo): AsyncGroupMember? {
    let grp = this.tailGroup;
    if (grp == null) return null;
    let cur = grp.membersHead;
    while (cur != null) {
      if (cur.info == info) return cur;
      cur = cur.next;
    }
    return null;
  }

  isTailGroupFutureName(namePtr: usize, nameLen: i32): bool {
    let grp = this.tailGroup;
    if (grp == null) return false;
    let cur = grp.membersHead;
    while (cur != null) {
      if (nameEq(cur.info.futNamePtr, cur.info.futNameLen, namePtr, nameLen)) return true;
      cur = cur.next;
    }
    return false;
  }

  resolveTailCallFromCtx(callNode: AstNode): AsyncResolvedTailCall? {
    let caller = this.curFnInfo;
    if (caller == null || callNode.kind != NodeKind.Call || callNode.left == null) return null;
    let cal = callNode.left;
    let nArgs = countCallArgs(callNode);
    if (cal.kind == NodeKind.Ident) {
      if (this.findScope(cal.namePtr, cal.nameLen) != null) return null;
      let ti = findAsyncFnInfo(this.asyncFns, cal.namePtr, cal.nameLen);
      if (ti == null || ti.fnNode == null) return null;
      if (!asyncRetTypesMatch(caller, ti)) return null;
      if (nArgs != countFnParams(ti.fnNode)) return null;
      return AsyncResolvedTailCall { target: ti, recvExpr: null };
    }
    if (cal.kind == NodeKind.Member && cal.left != null) {
      let recv = cal.left;
      if (recv.kind == NodeKind.Ident && this.findScope(recv.namePtr, recv.nameLen) == null) {
        let sm = findMethodInHierarchy(this.prog, recv.namePtr, recv.nameLen, cal.namePtr, cal.nameLen);
        if (sm != null) {
          let sti = findAsyncFnInfo(this.asyncFns, sm.namePtr, sm.nameLen);
          if (
            sti != null &&
            sti.fnNode != null &&
            !fnFirstParamIsThis(sti.fnNode) &&
            asyncRetTypesMatch(caller, sti) &&
            nArgs == countFnParams(sti.fnNode)
          ) {
            return AsyncResolvedTailCall { target: sti, recvExpr: null };
          }
        }
      }
      let rawBaseTy = this.inferExprType(recv, callNode.line, callNode.col);
      let baseTy = unwrapTypeNode(rawBaseTy);
      if (baseTy != null && baseTy.nameLen > 0) {
        let im = findMethodInHierarchy(this.prog, baseTy.namePtr, baseTy.nameLen, cal.namePtr, cal.nameLen);
        if (im != null) {
          let iti = findAsyncFnInfo(this.asyncFns, im.namePtr, im.nameLen);
          if (
            iti != null &&
            iti.fnNode != null &&
            fnFirstParamIsThis(iti.fnNode) &&
            asyncRetTypesMatch(caller, iti) &&
            (nArgs + 1) == countFnParams(iti.fnNode)
          ) {
            return AsyncResolvedTailCall { target: iti, recvExpr: recv };
          }
        }
      }
    }
    return null;
  }

  tryEmitTailTransfer(retNode: AstNode, breakTarget: i32, contTarget: i32): bool {
    if (this.tailGroup == null || this.deferStack != null || this.tryCatchState >= 0) return false;
    let awExpr = retNode.left;
    if (awExpr == null || awExpr.kind != NodeKind.Await) return false;
    let call = awExpr.left;
    if (call == null || call.kind != NodeKind.Call) return false;
    let resolved = this.resolveTailCallFromCtx(call);
    if (resolved == null) return false;
    let member = this.findTailGroupMember(resolved.target);
    if (member == null || member.entryStateId < 0) return false;

    let ln = retNode.line;
    let cl = retNode.col;
    let preBlk = makeBlock(ln, cl);
    let recvExpr = resolved.recvExpr;
    if (recvExpr != null) {
      recvExpr = this.extractAwaitsInExpr(recvExpr, preBlk);
    }
    let prevArg: AstNode? = null;
    let argCur = call.firstChild;
    while (argCur != null) {
      let nxtArg = argCur.next;
      argCur.next = null;
      let rwArg = this.extractAwaitsInExpr(argCur, preBlk);
      if (rwArg != null) {
        rwArg.next = nxtArg;
        if (prevArg == null) call.firstChild = rwArg;
        else prevArg.next = rwArg;
        prevArg = rwArg;
      }
      argCur = nxtArg;
    }
    if (preBlk.firstChild != null) {
      this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
    }

    // Build `{ let __tt_0 = ...; ...; this.<p0> = __tt_0; ...; this.__state = entry; continue; }`
    let xferBlk = makeBlock(ln, cl);
    let tmpsHead: AsyncTailArgTmp? = null;
    let tmpsTail: AsyncTailArgTmp? = null;
    let pf = member.paramFields;

    if (recvExpr != null && pf != null) {
      let tName = this.freshAuxName("__tt_" as usize, 5);
      let letTmp = newNode(NodeKind.Let, ln, cl);
      letTmp.namePtr = tName.data as usize;
      letTmp.nameLen = tName.len as i32;
      letTmp.typeNode = cloneAstTree(pf.typeNode, 0);
      letTmp.right = this.rewriteExpr(recvExpr);
      appendChild(xferBlk, letTmp);
      let recTmp = AsyncTailArgTmp {
        tmpPtr: tName.data as usize,
        tmpLen: tName.len as i32,
        fieldPtr: pf.fieldPtr,
        fieldLen: pf.fieldLen,
        next: null,
      };
      tmpsHead = recTmp;
      tmpsTail = recTmp;
      pf = pf.next;
    }

    let arg = call.firstChild;
    while (arg != null && pf != null) {
      let nxt = arg.next;
      arg.next = null;
      let tName = this.freshAuxName("__tt_" as usize, 5);
      let letTmp = newNode(NodeKind.Let, arg.line, arg.col);
      letTmp.namePtr = tName.data as usize;
      letTmp.nameLen = tName.len as i32;
      letTmp.typeNode = cloneAstTree(pf.typeNode, 0);
      letTmp.right = this.rewriteExpr(arg);
      appendChild(xferBlk, letTmp);
      let recTmp = AsyncTailArgTmp {
        tmpPtr: tName.data as usize,
        tmpLen: tName.len as i32,
        fieldPtr: pf.fieldPtr,
        fieldLen: pf.fieldLen,
        next: null,
      };
      if (tmpsTail != null) tmpsTail.next = recTmp;
      else tmpsHead = recTmp;
      tmpsTail = recTmp;
      pf = pf.next;
      arg = nxt;
    }

    let tCur = tmpsHead;
    while (tCur != null) {
      appendChild(xferBlk, makeAssignStmt(
        makeThisMember(tCur.fieldPtr, tCur.fieldLen, ln, cl),
        makeIdent(tCur.tmpPtr, tCur.tmpLen, ln, cl),
        ln,
        cl
      ));
      tCur = tCur.next;
    }

    appendChild(xferBlk, makeStateAssign(member.entryStateId, ln, cl));
    appendChild(xferBlk, newNode(NodeKind.Continue, ln, cl));
    this.emit(xferBlk);
    return true;
  }

  freshAuxName(prefixPtr: usize, prefixLen: i32): String {
    let idx = this.nextAuxId;
    this.nextAuxId += 1;
    return makeAsyncTmpName(prefixPtr, prefixLen, idx);
  }

  emitPendingDefers(minTagExclusive: i32, includeErr: bool, line: i32, col: i32): void {
    let savedDefers = this.deferStack;
    let savedTry = this.tryCatchState;
    let cur = savedDefers;
    this.tryCatchState = -1;
    while (cur != null && cur.scopeTag > minTagExclusive) {
      let nxt = cur.next;
      if (cur.isErr == 0 || includeErr) {
        let copy = cloneAstTree(cur.stmt, 0);
        if (copy != null) {
          this.deferStack = nxt;
          this.rewriteNonAwaitingStmt(copy);
          this.emit(copy);
        }
      }
      cur = nxt;
    }
    this.deferStack = savedDefers;
    this.tryCatchState = savedTry;
    let _u = line + col;
  }

  popDefersTo(targetTag: i32, includeErr: bool, line: i32, col: i32): void {
    this.emitPendingDefers(targetTag, includeErr, line, col);
    let cur = this.deferStack;
    while (cur != null && cur.scopeTag > targetTag) {
      cur = cur.next;
    }
    this.deferStack = cur;
  }

  emitSyncInTry(stmt: AstNode, hasPotentiallyThrowingCall: bool, line: i32, col: i32): void {
    let caughtVar = this.tryCaughtVar;
    let errVar = this.tryErrVar;
    if (this.tryCatchState < 0 || caughtVar == null || !hasPotentiallyThrowingCall) {
      this.emit(stmt);
      return;
    }
    let stmtErrTy = this.inferTryErrType(stmt, 0);
    if (stmtErrTy == null) {
      this.emit(stmt);
      return;
    }
    let tryBlk = makeBlock(line, col);
    stmt.next = null;
    appendChild(tryBlk, stmt);
    let catchBlk = makeBlock(line, col);
    appendChild(catchBlk, makeAssignStmt(makeThisMember(caughtVar.namePtr, caughtVar.nameLen, line, col), makeBool(1, line, col), line, col));
    let errName = this.freshAuxName("__ate_" as usize, 6);
    if (errVar != null) {
      appendChild(catchBlk, makeAssignStmt(makeThisMember(errVar.namePtr, errVar.nameLen, line, col), makeIdent(errName.data as usize, errName.len as i32, line, col), line, col));
    }
    let tn = newNode(NodeKind.Try, line, col);
    tn.op = 3;
    tn.left = tryBlk;
    tn.right = catchBlk;
    tn.namePtr = errName.data as usize;
    tn.nameLen = errName.len as i32;
    this.emit(tn);

    let jumpBlk = makeBlock(line, col);
    this.emitPendingDefersToBlock(jumpBlk, this.tryDeferTag, true);
    appendChild(jumpBlk, makeStateAssign(this.tryCatchState, line, col));
    appendChild(jumpBlk, newNode(NodeKind.Continue, line, col));
    let ifCaught = newNode(NodeKind.If, line, col);
    ifCaught.left = makeThisMember(caughtVar.namePtr, caughtVar.nameLen, line, col);
    ifCaught.right = jumpBlk;
    this.emit(ifCaught);
  }

  emitPendingDefersToBlock(dstBlk: AstNode, minTagExclusive: i32, includeErr: bool): void {
    let cur = this.deferStack;
    while (cur != null && cur.scopeTag > minTagExclusive) {
      if (cur.isErr == 0 || includeErr) {
        let copy = cloneAstTree(cur.stmt, 0);
        if (copy != null) {
          this.rewriteNonAwaitingStmt(copy);
          copy.next = null;
          appendChild(dstBlk, copy);
        }
      }
      cur = cur.next;
    }
  }

  inferTryErrType(node: AstNode?, depth: i32): AstNode? {
    if (node == null || depth > 48) return null;
    let k = node.kind;
    if (k == NodeKind.Lambda) return null;
    if (k == NodeKind.Try && node.op == 3) {
      return this.inferTryErrType(node.right, depth + 1);
    }
    if (k == NodeKind.Throw && node.left != null) {
      return this.inferExprType(node.left, node.line, node.col);
    }
    if (k == NodeKind.Call && node.left != null) {
      let cal = node.left;
      if (cal.kind == NodeKind.Ident) {
        let t = findFnThrowsType(this.prog, cal.namePtr, cal.nameLen);
        if (t != null) return t;
      } else if (cal.kind == NodeKind.Member && cal.left != null) {
        let recv = cal.left;
        if (recv.kind == NodeKind.Ident && this.findScope(recv.namePtr, recv.nameLen) == null) {
          let sm = findMethodInHierarchy(this.prog, recv.namePtr, recv.nameLen, cal.namePtr, cal.nameLen);
          if (sm != null && sm.throwsType != null) return cloneAstTree(sm.throwsType, 0);
        }
        let rTy = unwrapTypeNode(this.inferExprType(recv, node.line, node.col));
        if (rTy != null && rTy.nameLen > 0) {
          let im = findMethodInHierarchy(this.prog, rTy.namePtr, rTy.nameLen, cal.namePtr, cal.nameLen);
          if (im != null && im.throwsType != null) return cloneAstTree(im.throwsType, 0);
        }
      }
    }
    let l = this.inferTryErrType(node.left, depth + 1);
    if (l != null) return l;
    let r = this.inferTryErrType(node.right, depth + 1);
    if (r != null) return r;
    let e = this.inferTryErrType(node.extra, depth + 1);
    if (e != null) return e;
    let ch = node.firstChild;
    while (ch != null) {
      let ct = this.inferTryErrType(ch, depth + 1);
      if (ct != null) return ct;
      ch = ch.next;
    }
    return null;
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
      String.fromCString("'await' is not supported inside 'match' guards, 'defer', or 'with' statements" as usize)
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
    if (k == NodeKind.Template) return makeType("String" as usize, 6, expr.line, expr.col);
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
    if (k == NodeKind.Lambda) {
      let fnTy = makeType("Fn" as usize, 2, expr.line, expr.col);
      let lp = expr.firstChild;
      while (lp != null) {
        if (lp.kind == NodeKind.Param) {
          let pt = cloneAstTree(lp.typeNode, 0) if lp.typeNode != null else makeType("i32" as usize, 3, lp.line, lp.col);
          if (pt != null) appendChild(fnTy, pt);
        }
        lp = lp.next;
      }
      if (expr.typeNode != null) {
        fnTy.right = cloneAstTree(expr.typeNode, 0);
      } else {
        fnTy.right = makeType("void" as usize, 4, expr.line, expr.col);
      }
      return fnTy;
    }
    if (k == NodeKind.Call && expr.left != null) {
      let cal = expr.left;
      if (cal.kind == NodeKind.Lambda) {
        if (cal.typeNode != null) {
          let cloned = cloneAstTree(cal.typeNode, 0);
          if (cloned != null) return cloned;
        }
        return makeType("i32" as usize, 3, expr.line, expr.col);
      }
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
        let sc = this.findScope(cal.namePtr, cal.nameLen);
        if (sc != null && sc.typeNode != null) {
          let st = sc.typeNode;
          if (st.kind == NodeKind.TypeNamed && nameEq(st.namePtr, st.nameLen, "Fn" as usize, 2) && st.right != null) {
            let cloned = cloneAstTree(st.right, 0);
            if (cloned != null) return cloned;
          }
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
          let mRet = findMethodRetTypeInHierarchy(this.prog, this.asyncFns, baseTy, cal.namePtr, cal.nameLen, expr.line, expr.col);
          if (mRet != null) return mRet;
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
    if (k == NodeKind.TypeNamed) return node;
    if (k == NodeKind.Lambda) {
      let saved = this.curScope;
      let p = node.firstChild;
      while (p != null) {
        this.pushLocalShadow(p.namePtr, p.nameLen, null);
        p = p.next;
      }
      let lr = node.right;
      if (lr != null) {
        if (isStmtKind(lr.kind)) this.rewriteNonAwaitingStmt(lr);
        else node.right = this.rewriteExpr(lr);
      }
      this.curScope = saved;
      return node;
    }
    if (k == NodeKind.Ident) {
      let sc = this.findScope(node.namePtr, node.nameLen);
      if (sc != null && !sc.isLocalShadow) {
        return makeThisMember(sc.fieldPtr, sc.fieldLen, node.line, node.col);
      }
      return node;
    }
    if (k == NodeKind.RecordLit) {
      // Do not rewrite record type name (`node.left`), only prop value and spread expressions
      let ch = node.firstChild;
      while (ch != null) {
        if (ch.kind == NodeKind.Prop) {
          ch.right = this.rewriteExpr(ch.right);
        } else if (ch.kind == NodeKind.Spread) {
          ch.left = this.rewriteExpr(ch.left);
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
    if (k == NodeKind.Ternary || k == NodeKind.Slice) {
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
    this.emitPendingDefersToBlock(retNode, 0, false);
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
    this.emitPendingDefersToBlock(stmt, this.loopDeferTag, false);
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
          if (ch.kind == NodeKind.Let && (ch.op == 1 || ch.op == 2)) {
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
    if (k == NodeKind.SyncStmt) {
      let t = stmt.firstChild;
      while (t != null) {
        let rewritten = this.rewriteExpr(t);
        if (rewritten != null && rewritten != t) {
          t.left = rewritten.left;
          t.right = rewritten.right;
        }
        t = t.next;
      }
      let savedS = this.curScope;
      this.rewriteNonAwaitingStmt(stmt.right);
      this.curScope = savedS;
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
    if (k == NodeKind.Try) {
      if (hasAwait(expr)) {
        let ln = expr.line;
        let cl = expr.col;
        let resTy = this.inferExprType(expr, ln, cl);
        let tmpName = makeAwaitTmpName(this.nextTmpId);
        this.nextTmpId += 1;
        let letNode = newNode(NodeKind.Let, ln, cl);
        letNode.namePtr = tmpName.data as usize;
        letNode.nameLen = tmpName.len as i32;
        letNode.typeNode = resTy;
        letNode.resolvedIdx = 1;
        appendChild(preBlk, letNode);

        let tryBlk = makeBlock(ln, cl);
        let el = expr.left;
        if (el != null) {
          appendChild(tryBlk, makeAssignStmt(makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl), el, ln, cl));
        }
        let catchBlk = makeBlock(ln, cl);
        let er = expr.right;
        if (expr.op == 2 && er != null) {
          appendChild(catchBlk, makeAssignStmt(makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl), er, ln, cl));
        } else if (er != null) {
          er.next = null;
          appendChild(catchBlk, er);
        }
        let tn = newNode(NodeKind.Try, ln, cl);
        tn.op = 3;
        tn.left = tryBlk;
        tn.right = catchBlk;
        tn.namePtr = expr.namePtr;
        tn.nameLen = expr.nameLen;
        appendChild(preBlk, tn);
        return makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl);
      }
      return expr;
    }
    if (k == NodeKind.Match) {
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
        let er = expr.right;
        if (er != null) {
          appendChild(thenBlk, makeAssignStmt(makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl), er, ln, cl));
        }
        let elseBlk = makeBlock(ln, cl);
        let ee = expr.extra;
        if (ee != null) {
          appendChild(elseBlk, makeAssignStmt(makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl), ee, ln, cl));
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
        let er = expr.right;
        if (er != null) {
          appendChild(thenBlk, makeAssignStmt(makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl), er, ln, cl));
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
      (nameEq(unwrappedSub.namePtr, unwrappedSub.nameLen, this.futStruct.namePtr, this.futStruct.nameLen) ||
        this.isTailGroupFutureName(unwrappedSub.namePtr, unwrappedSub.nameLen))
    ) {
      let mb = new ByteBuffer(128);
      mb.writeString("recursive 'async' function '" as u8*);
      unsafe { mb.writeBytes(this.fnNode.namePtr as u8*, this.fnNode.nameLen as isize); }
      mb.writeString("' cannot directly 'await' itself (infinite future size)" as u8*);
      let fid = subFutExpr.fileId if (subFutExpr != null && subFutExpr.fileId > 0) else this.fnNode.fileId;
      diagErrorAtFileId(fid, line, col, mb.toView());
      return;
    }

    let scGuard = this.curScope;
    while (scGuard != null) {
      if (isBlockingLockGuardType(scGuard.typeNode)) {
        let gu = unwrapTypeNode(scGuard.typeNode);
        let mb = new ByteBuffer(160);
        mb.writeString("blocking lock guard '" as u8*);
        unsafe { mb.writeBytes(scGuard.srcPtr as u8*, scGuard.srcLen as isize); }
        mb.writeString("' (" as u8*);
        if (gu != null && gu.nameLen > 0) {
          unsafe { mb.writeBytes(gu.namePtr as u8*, gu.nameLen as isize); }
        }
        mb.writeString(") cannot be held across 'await'; unlock or scope the guard before awaiting" as u8*);
        let fid = subFutExpr.fileId if (subFutExpr != null && subFutExpr.fileId > 0) else this.fnNode.fileId;
        diagErrorAtFileId(fid, line, col, mb.toView());
        return;
      }
      scGuard = scGuard.next;
    }

    let resInfo = lookupFutureResult(this.prog, this.asyncFns, subTy);
    let subField = makeSubFieldName(this.nextSubId);
    this.nextSubId += 1;
    appendChild(this.futStruct, makeField(subField.data as usize, subField.len as i32, cloneAstTree(subTy, 0), line, col));

    // Rewrite sub-future expression BEFORE binding any newly declared destination variable
    let rwFut = this.rewriteExpr(subFutExpr);
    if (rwFut != null) {
      let assignFut = makeAssignStmt(
        makeThisMember(subField.data as usize, subField.len as i32, line, col),
        rwFut,
        line,
        col
      );
      this.emitSyncInTry(assignFut, exprHasCall(rwFut), line, col);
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
      let savedDefer = this.deferStack;
      let blockTag = 0;
      if (hasDeferStmt(stmt)) {
        blockTag = this.nextScopeTag;
        this.nextScopeTag += 1;
      }
      if (blockTag > 0) {
        let cur = stmt.firstChild;
        while (cur != null) {
          let nxt = cur.next;
          cur.next = null;
          if (cur.kind == NodeKind.Defer) {
            if (cur.left != null) {
              this.deferStack = AsyncDeferEntry {
                stmt: cur.left,
                isErr: cur.op,
                scopeTag: blockTag,
                next: this.deferStack,
              };
            }
          } else {
            this.lowerStmt(cur, breakTarget, contTarget);
          }
          cur = nxt;
        }
        this.popDefersTo(blockTag - 1, false, ln, cl);
      } else {
        this.lowerStmtList(stmt.firstChild, breakTarget, contTarget);
      }
      this.deferStack = savedDefer;
      this.curScope = savedScope;
      return;
    }

    if (k == NodeKind.Let) {
      let isInternal = stmt.resolvedIdx == 1;
      stmt.resolvedIdx = 0;
      let isDestr = (stmt.op == 1 || stmt.op == 2) && stmt.firstChild != null;
      let rhs = stmt.right;
      if (rhs != null && rhs.kind == NodeKind.Await) {
        let preBlk = makeBlock(ln, cl);
        rhs.left = this.extractAwaitsInExpr(rhs.left, preBlk);
        if (preBlk.firstChild != null) {
          this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
        }
        if (isDestr) {
          let tmpName = makeAwaitTmpName(this.nextTmpId);
          this.nextTmpId += 1;
          this.emitAwait(rhs.left, tmpName.data as usize, tmpName.len as i32, stmt.typeNode, true, ln, cl);
          stmt.right = makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl);
        } else {
          this.emitAwait(rhs.left, stmt.namePtr, stmt.nameLen, stmt.typeNode, isInternal, ln, cl);
          return;
        }
      } else if (rhs != null) {
        let preBlk = makeBlock(ln, cl);
        stmt.right = this.extractAwaitsInExpr(rhs, preBlk);
        if (preBlk.firstChild != null) {
          this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
        }
      }
      if (isDestr && stmt.right != null) {
        let srcExpr = stmt.right;
        let tmpPtr: usize = 0;
        let tmpLen = 0;
        if (srcExpr != null && srcExpr.kind == NodeKind.Ident && this.findScope(srcExpr.namePtr, srcExpr.nameLen) != null) {
          tmpPtr = srcExpr.namePtr;
          tmpLen = srcExpr.nameLen;
        } else {
          let tmpName = makeAwaitTmpName(this.nextTmpId);
          this.nextTmpId += 1;
          let srcTy = stmt.typeNode if stmt.typeNode != null else this.inferExprType(srcExpr, ln, cl);
          let rwSrc = this.rewriteExpr(srcExpr);
          let hTmp = this.allocHoistedVar(tmpName.data as usize, tmpName.len as i32, srcTy, ln, cl, true);
          if (rwSrc != null) {
            this.emit(makeAssignStmt(makeThisMember(hTmp.namePtr, hTmp.nameLen, ln, cl), rwSrc, ln, cl));
          }
          this.pushHoistedScope(tmpName.data as usize, tmpName.len as i32, hTmp);
          tmpPtr = tmpName.data as usize;
          tmpLen = tmpName.len as i32;
        }
        let tmpTy = this.inferExprType(makeIdent(tmpPtr, tmpLen, ln, cl), ln, cl);
        let isTup = tmpTy.kind == NodeKind.TypeNamed && tmpTy.nameView().startsWith(String.fromCString("_Tup_" as usize));
        let bCur = stmt.firstChild;
        let bi = 0;
        while (bCur != null) {
          unsafe { if (bCur.nameLen > 0 && !(bCur.nameLen == 1 && (bCur.namePtr as u8*)[0] == '_')) {
            let elemExpr: AstNode? = null;
            if (stmt.op == 2) {
              elemExpr = makeMember(makeIdent(tmpPtr, tmpLen, bCur.line, bCur.col), bCur.extPtr, bCur.extLen, bCur.line, bCur.col);
            } else if (isTup) {
              let fb = new ByteBuffer(16);
              fb.writeByte('_' as u8);
              fb.writeDecimalI32(bi);
              let fv = fb.toView();
              elemExpr = makeMember(makeIdent(tmpPtr, tmpLen, bCur.line, bCur.col), fv.data as usize, fv.len as i32, bCur.line, bCur.col);
            } else {
              let ix = newNode(NodeKind.Index, bCur.line, bCur.col);
              ix.left = makeIdent(tmpPtr, tmpLen, bCur.line, bCur.col);
              ix.right = makeInt(bi, bCur.line, bCur.col);
              elemExpr = ix;
            }
            let varTy = this.inferExprType(elemExpr, bCur.line, bCur.col);
            let rwElem = this.rewriteExpr(elemExpr);
            let hoisted = this.allocHoistedVar(bCur.namePtr, bCur.nameLen, varTy, bCur.line, bCur.col, false);
            if (rwElem != null) {
              this.emit(makeAssignStmt(makeThisMember(hoisted.namePtr, hoisted.nameLen, bCur.line, bCur.col), rwElem, bCur.line, bCur.col));
            }
            this.pushHoistedScope(bCur.namePtr, bCur.nameLen, hoisted);
          } }
          bi += 1;
          bCur = bCur.next;
        }
        return;
      }
      if (stmt.nameLen > 0) {
        let varTy = stmt.typeNode if stmt.typeNode != null else this.inferExprType(stmt.right, ln, cl);
        let rw = this.rewriteExpr(stmt.right) if stmt.right != null else null;
        let hoisted = this.allocHoistedVar(stmt.namePtr, stmt.nameLen, varTy, ln, cl, isInternal);
        if (rw != null) {
          let assignVar = makeAssignStmt(makeThisMember(hoisted.namePtr, hoisted.nameLen, ln, cl), rw, ln, cl);
          this.emitSyncInTry(assignVar, exprHasCall(rw), ln, cl);
        }
        this.pushHoistedScope(stmt.namePtr, stmt.nameLen, hoisted);
      } else {
        this.rewriteNonAwaitingStmt(stmt);
        this.emitSyncInTry(stmt, exprHasCall(stmt.right), ln, cl);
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
      this.emitSyncInTry(stmt, exprHasCall(stmt.left), ln, cl);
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
      let caughtVar = this.tryCaughtVar;
      let errVar = this.tryErrVar;
      let throwVal = stmt.left;
      if (this.tryCatchState >= 0 && caughtVar != null) {
        this.emit(makeAssignStmt(makeThisMember(caughtVar.namePtr, caughtVar.nameLen, ln, cl), makeBool(1, ln, cl), ln, cl));
        if (errVar != null && throwVal != null) {
          this.emit(makeAssignStmt(makeThisMember(errVar.namePtr, errVar.nameLen, ln, cl), throwVal, ln, cl));
        }
        this.emitPendingDefers(this.tryDeferTag, true, ln, cl);
        this.emitJump(this.tryCatchState, ln, cl);
        return;
      }
      this.emitPendingDefers(0, true, ln, cl);
      this.emit(stmt);
      return;
    }

    if (k == NodeKind.Return) {
      if (this.tryEmitTailTransfer(stmt, breakTarget, contTarget)) {
        return;
      }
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
          let assignRes = makeAssignStmt(makeThisMember("__result" as usize, 8, ln, cl), rw, ln, cl);
          this.emitSyncInTry(assignRes, exprHasCall(rw), ln, cl);
        }
      }
      this.emitPendingDefers(0, false, ln, cl);
      this.emit(makeStateAssign(-1, ln, cl));
      this.emit(makeAssignStmt(makeThisMember("__done" as usize, 6, ln, cl), makeBool(1, ln, cl), ln, cl));
      this.emit(makeReturnBool(1, ln, cl));
      return;
    }

    if (k == NodeKind.If) {
      if (!hasAwait(stmt)) {
        this.rewriteNonAwaitingStmt(stmt);
        this.emitSyncInTry(stmt, exprHasCall(stmt), ln, cl);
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
        this.emitSyncInTry(stmt, exprHasCall(stmt), ln, cl);
        return;
      }
      let isSwitchBreak = stmt.op == 1;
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
      this.emitSyncInTry(ifCond, exprHasCall(ifCond.left), ln, cl);

      this.curState = bodySt;
      let savedCond = this.loopCondState;
      let savedExit = this.loopExitState;
      let savedInner = this.innerLoopDepth;
      let savedBodyScope = this.curScope;
      let savedLoopDeferTag = this.loopDeferTag;
      let nextCont = contTarget if isSwitchBreak else condSt.id;
      this.loopCondState = nextCont;
      this.loopExitState = exitSt.id;
      this.innerLoopDepth = 0;
      this.loopDeferTag = this.nextScopeTag - 1;
      if (stmt.right != null) {
        this.lowerStmt(stmt.right, exitSt.id, nextCont);
      }
      this.loopDeferTag = savedLoopDeferTag;
      this.curScope = savedBodyScope;
      this.loopCondState = savedCond;
      this.loopExitState = savedExit;
      this.innerLoopDepth = savedInner;
      this.emitJump(exitSt.id if isSwitchBreak else condSt.id, ln, cl);

      this.curState = exitSt;
      return;
    }

    if (k == NodeKind.For) {
      if (!hasAwait(stmt)) {
        this.rewriteNonAwaitingStmt(stmt);
        this.emitSyncInTry(stmt, exprHasCall(stmt), ln, cl);
        return;
      }
      let savedForScope = this.curScope;
      let init = stmt.extra;
      if (init != null) {
        init.next = null;
        this.lowerStmt(init, breakTarget, contTarget);
      }
      let condSt = this.newState(ln, cl);
      let bodySt = this.newState(ln, cl);
      let stepSt = this.newState(ln, cl);
      let exitSt = this.newState(ln, cl);
      this.emitJump(condSt.id, ln, cl);

      this.curState = condSt;
      if (stmt.left != null) {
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
        this.emitSyncInTry(ifCond, exprHasCall(ifCond.left), ln, cl);
      } else {
        this.emitJump(bodySt.id, ln, cl);
      }

      this.curState = bodySt;
      let savedCond = this.loopCondState;
      let savedExit = this.loopExitState;
      let savedInner = this.innerLoopDepth;
      let savedBodyScope = this.curScope;
      let savedLoopDeferTag = this.loopDeferTag;
      this.loopCondState = stepSt.id;
      this.loopExitState = exitSt.id;
      this.innerLoopDepth = 0;
      this.loopDeferTag = this.nextScopeTag - 1;
      if (stmt.firstChild != null) {
        this.lowerStmt(stmt.firstChild, exitSt.id, stepSt.id);
      }
      this.loopDeferTag = savedLoopDeferTag;
      this.curScope = savedBodyScope;
      this.loopCondState = savedCond;
      this.loopExitState = savedExit;
      this.innerLoopDepth = savedInner;
      this.emitJump(stepSt.id, ln, cl);

      this.curState = stepSt;
      if (stmt.right != null) {
        let stepEs = newNode(NodeKind.ExprStmt, stmt.right.line, stmt.right.col);
        stepEs.left = stmt.right;
        this.lowerStmt(stepEs, exitSt.id, stepSt.id);
      }
      this.emitJump(condSt.id, ln, cl);

      this.curState = exitSt;
      this.curScope = savedForScope;
      return;
    }

    if (k == NodeKind.ForIn) {
      if ((stmt.op & FOR_FLAG_AWAIT) != 0 && stmt.left != null && stmt.nameLen > 0) {
        let gId = this.nextTmpId;
        this.nextTmpId += 1;
        let gBuf = new ByteBuffer(24);
        gBuf.writeString("__fa_g" as u8*);
        gBuf.writeDecimalI32(gId);
        let gName = gBuf.toView();

        let vBuf = new ByteBuffer(24);
        vBuf.writeString("__fa_v" as u8*);
        vBuf.writeDecimalI32(gId);
        let vName = vBuf.toView();

        let faBlk = makeBlock(ln, cl);
        let gLet = newNode(NodeKind.Let, ln, cl);
        gLet.namePtr = gName.data as usize;
        gLet.nameLen = gName.len as i32;
        gLet.right = stmt.left;
        appendChild(faBlk, gLet);

        let wBody = makeBlock(ln, cl);
        let awNode = newNode(NodeKind.Await, ln, cl);
        awNode.left = makeCall(makeMember(makeIdent(gName.data as usize, gName.len as i32, ln, cl), "next" as usize, 4, ln, cl), ln, cl);
        let vLet = newNode(NodeKind.Let, ln, cl);
        vLet.namePtr = vName.data as usize;
        vLet.nameLen = vName.len as i32;
        vLet.right = awNode;
        appendChild(wBody, vLet);

        let cmpNull = newNode(NodeKind.Binary, ln, cl);
        cmpNull.op = TK_EQEQ;
        cmpNull.left = makeIdent(vName.data as usize, vName.len as i32, ln, cl);
        cmpNull.right = newNode(NodeKind.Null, ln, cl);
        let ifBreak = newNode(NodeKind.If, ln, cl);
        ifBreak.left = cmpNull;
        ifBreak.right = newNode(NodeKind.Break, ln, cl);
        appendChild(wBody, ifBreak);

        let itemLet = newNode(NodeKind.Let, ln, cl);
        itemLet.namePtr = stmt.namePtr;
        itemLet.nameLen = stmt.nameLen;
        let trapCall = makeCall(makeIdent("__trap" as usize, 6, ln, cl), ln, cl);
        let unwrap = newNode(NodeKind.Coalesce, ln, cl);
        unwrap.op = 2;
        unwrap.left = makeIdent(vName.data as usize, vName.len as i32, ln, cl);
        unwrap.right = trapCall;
        itemLet.right = unwrap;
        appendChild(wBody, itemLet);

        if (stmt.right != null) {
          appendChild(wBody, stmt.right);
        }

        let wNode = newNode(NodeKind.While, ln, cl);
        wNode.left = makeBool(1, ln, cl);
        wNode.right = wBody;
        appendChild(faBlk, wNode);

        this.lowerStmt(faBlk, breakTarget, contTarget);
        return;
      }
      if (!hasAwait(stmt)) {
        this.rewriteNonAwaitingStmt(stmt);
        this.emitSyncInTry(stmt, exprHasCall(stmt), ln, cl);
        return;
      }
      let preBlk = makeBlock(ln, cl);
      stmt.left = this.extractAwaitsInExpr(stmt.left, preBlk);
      if (preBlk.firstChild != null) {
        this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
      }
      let iterExpr = stmt.left;
      if (iterExpr == null) return;
      let isDestr = (stmt.op == 1 || stmt.op == 2) && stmt.firstChild != null;
      let savedFiScope = this.curScope;
      if (iterExpr.kind == NodeKind.Range) {
        let lo = iterExpr.left;
        let hi = iterExpr.right;
        let cmpOp = TK_LTE if iterExpr.op == 1 else TK_LT;
        let idxName = makeIdent(stmt.namePtr, stmt.nameLen, ln, cl);
        let initLet = newNode(NodeKind.Let, ln, cl);
        initLet.namePtr = stmt.namePtr;
        initLet.nameLen = stmt.nameLen;
        initLet.right = lo;
        initLet.typeNode = this.inferExprType(lo, ln, cl);
        let condBin = newNode(NodeKind.Binary, ln, cl);
        condBin.op = cmpOp;
        condBin.left = idxName;
        condBin.right = hi;
        let stepAsn = newNode(NodeKind.Assign, ln, cl);
        stepAsn.op = TK_EQ;
        stepAsn.left = makeIdent(stmt.namePtr, stmt.nameLen, ln, cl);
        let stepAdd = newNode(NodeKind.Binary, ln, cl);
        stepAdd.op = TK_PLUS;
        stepAdd.left = makeIdent(stmt.namePtr, stmt.nameLen, ln, cl);
        stepAdd.right = makeInt(1, ln, cl);
        stepAsn.right = stepAdd;
        let forN = newNode(NodeKind.For, ln, cl);
        forN.extra = initLet;
        forN.left = condBin;
        forN.right = stepAsn;
        forN.firstChild = stmt.right;
        this.lowerStmt(forN, breakTarget, contTarget);
        this.curScope = savedFiScope;
        return;
      }

      // Hoist collection expression once so length/indexing evaluate a single time.
      let rawColTy = this.inferExprType(iterExpr, ln, cl);
      let colTy = unwrapTypeNode(rawColTy);
      let colTmp = this.freshAuxName("__fic_" as usize, 6);
      let letCol = newNode(NodeKind.Let, ln, cl);
      letCol.namePtr = colTmp.data as usize;
      letCol.nameLen = colTmp.len as i32;
      letCol.typeNode = cloneAstTree(rawColTy, 0);
      letCol.right = iterExpr;
      letCol.resolvedIdx = 1;
      this.lowerStmt(letCol, breakTarget, contTarget);

      let isDeque = colTy != null && colTy.kind == NodeKind.TypeNamed && nameEq(colTy.namePtr, colTy.nameLen, "Deque" as usize, 5);
      let isFastIndexed = colTy != null && colTy.kind == NodeKind.TypeNamed && (
        isDeque ||
        nameEq(colTy.namePtr, colTy.nameLen, "Vector" as usize, 6) ||
        nameEq(colTy.namePtr, colTy.nameLen, "Slice" as usize, 5) ||
        nameEq(colTy.namePtr, colTy.nameLen, "String" as usize, 6) ||
        nameEq(colTy.namePtr, colTy.nameLen, "ByteBuffer" as usize, 10) ||
        nameEq(colTy.namePtr, colTy.nameLen, "__array" as usize, 7)
      );

      if (isFastIndexed) {
        let idxTmp = this.freshAuxName("__fii_" as usize, 6);
        let initI = newNode(NodeKind.Let, ln, cl);
        initI.namePtr = idxTmp.data as usize;
        initI.nameLen = idxTmp.len as i32;
        initI.typeNode = makeType("isize" as usize, 5, ln, cl);
        initI.right = makeInt(0, ln, cl);
        initI.resolvedIdx = 1;

        let condBin = newNode(NodeKind.Binary, ln, cl);
        condBin.op = TK_LT;
        condBin.left = makeIdent(idxTmp.data as usize, idxTmp.len as i32, ln, cl);
        condBin.right = makeMember(makeIdent(colTmp.data as usize, colTmp.len as i32, ln, cl), "len" as usize, 3, ln, cl);

        let stepAsn = newNode(NodeKind.Assign, ln, cl);
        stepAsn.op = TK_EQ;
        stepAsn.left = makeIdent(idxTmp.data as usize, idxTmp.len as i32, ln, cl);
        let stepAdd = newNode(NodeKind.Binary, ln, cl);
        stepAdd.op = TK_PLUS;
        stepAdd.left = makeIdent(idxTmp.data as usize, idxTmp.len as i32, ln, cl);
        stepAdd.right = makeInt(1, ln, cl);
        stepAsn.right = stepAdd;

        let elemExpr: AstNode? = null;
        if (isDeque) {
          let getCall = makeCall(makeMember(makeIdent(colTmp.data as usize, colTmp.len as i32, ln, cl), "get" as usize, 3, ln, cl), ln, cl);
          appendChild(getCall, makeIdent(idxTmp.data as usize, idxTmp.len as i32, ln, cl));
          elemExpr = getCall;
        } else {
          let ix = newNode(NodeKind.Index, ln, cl);
          ix.left = makeMember(makeIdent(colTmp.data as usize, colTmp.len as i32, ln, cl), "data" as usize, 4, ln, cl);
          ix.right = makeIdent(idxTmp.data as usize, idxTmp.len as i32, ln, cl);
          elemExpr = ix;
        }

        let elemTy: AstNode? = null;
        if (colTy != null && (nameEq(colTy.namePtr, colTy.nameLen, "String" as usize, 6) || nameEq(colTy.namePtr, colTy.nameLen, "ByteBuffer" as usize, 10))) {
          elemTy = makeType("u8" as usize, 2, ln, cl);
        } else if (colTy != null && colTy.firstChild != null) {
          elemTy = cloneAstTree(colTy.firstChild, 0);
        }

        let bodyBlk = makeBlock(ln, cl);
        let elemLet = newNode(NodeKind.Let, ln, cl);
        elemLet.namePtr = stmt.namePtr;
        elemLet.nameLen = stmt.nameLen;
        elemLet.op = stmt.op if isDestr else 0;
        elemLet.firstChild = stmt.firstChild if isDestr else null;
        elemLet.typeNode = elemTy;
        elemLet.right = elemExpr;
        appendChild(bodyBlk, elemLet);
        if (stmt.right != null) {
          stmt.right.next = null;
          appendChild(bodyBlk, stmt.right);
        }
        let forN = newNode(NodeKind.For, ln, cl);
        forN.extra = initI;
        forN.left = condBin;
        forN.right = stepAsn;
        forN.firstChild = bodyBlk;
        this.lowerStmt(forN, breakTarget, contTarget);
        this.curScope = savedFiScope;
        return;
      }

      // General Iterator / Iterable protocol:
      // Mode 1 (Iterator): type has `next(): T?` directly -> no `.iter()` call.
      // Mode 2 (Iterable): type has `iter(): It` where `It.next(): T?`.
      // Note: bind `let __tmp = this.__fit.next();` as a local inside `condSt` so
      // `scalar-opt.ms` and the checker narrow `__tmp` inside the `else` branch.
      let itTmp = this.freshAuxName("__fit_" as usize, 6);
      let nxTmp = this.freshAuxName("__nxt_" as usize, 6);
      let iterProtoMode = 0;
      let itTy: AstNode? = null;
      let nextRetTy: AstNode? = null;
      let elemTy: AstNode? = null;

      if (colTy != null && colTy.kind == NodeKind.TypeNamed && colTy.nameLen > 0) {
        let directNext = findMethodRetTypeInHierarchy(this.prog, null, colTy, "next" as usize, 4, ln, cl);
        if (directNext != null && isOptTypeNode(directNext)) {
          iterProtoMode = 1;
          itTy = cloneAstTree(rawColTy, 0);
          nextRetTy = directNext;
          elemTy = cloneAstTree(directNext.firstChild, 0);
        } else {
          let itRet = findMethodRetTypeInHierarchy(this.prog, null, colTy, "iter" as usize, 4, ln, cl);
          if (itRet != null) {
            iterProtoMode = 2;
            itTy = itRet;
            let uItTy = unwrapTypeNode(itRet);
            if (uItTy != null && uItTy.kind == NodeKind.TypeNamed && uItTy.nameLen > 0) {
              let itNext = findMethodRetTypeInHierarchy(this.prog, null, uItTy, "next" as usize, 4, ln, cl);
              if (itNext != null && isOptTypeNode(itNext)) {
                nextRetTy = itNext;
                elemTy = cloneAstTree(itNext.firstChild, 0);
              }
            }
          }
        }
      }

      if (iterProtoMode == 1) {
        itTmp = colTmp;
      } else {
        let iterCall = makeCall(makeMember(makeIdent(colTmp.data as usize, colTmp.len as i32, ln, cl), "iter" as usize, 4, ln, cl), ln, cl);
        let letIt = newNode(NodeKind.Let, ln, cl);
        letIt.namePtr = itTmp.data as usize;
        letIt.nameLen = itTmp.len as i32;
        letIt.typeNode = cloneAstTree(itTy, 0) if itTy != null else null;
        letIt.right = iterCall;
        letIt.resolvedIdx = 1;
        this.lowerStmt(letIt, breakTarget, contTarget);
      }

      let condSt = this.newState(ln, cl);
      let bodySt = this.newState(ln, cl);
      let exitSt = this.newState(ln, cl);
      this.emitJump(condSt.id, ln, cl);

      this.curState = condSt;
      let nextCallRaw = makeCall(makeMember(makeIdent(itTmp.data as usize, itTmp.len as i32, ln, cl), "next" as usize, 4, ln, cl), ln, cl);
      let nextCall = this.rewriteExpr(nextCallRaw);
      let stepBlk = makeBlock(ln, cl);
      let localNx = newNode(NodeKind.Let, ln, cl);
      localNx.namePtr = nxTmp.data as usize;
      localNx.nameLen = nxTmp.len as i32;
      localNx.typeNode = cloneAstTree(nextRetTy, 0) if nextRetTy != null else null;
      localNx.right = nextCall;
      appendChild(stepBlk, localNx);

      let brExit = makeBlock(ln, cl);
      appendChild(brExit, makeStateAssign(exitSt.id, ln, cl));
      appendChild(brExit, newNode(NodeKind.Continue, ln, cl));

      let brBody = makeBlock(ln, cl);
      let savedCondScope = this.curScope;
      if (isDestr) {
        let elemDecl = findStructDecl(this.prog, elemTy.namePtr, elemTy.nameLen) if (elemTy != null && elemTy.kind == NodeKind.TypeNamed) else null;
        let isTup = elemTy != null && elemTy.kind == NodeKind.TypeNamed && elemTy.nameView().startsWith(String.fromCString("_Tup_" as usize));
        let bCur = stmt.firstChild;
        let bi = 0;
        while (bCur != null) {
          unsafe { if (bCur.nameLen > 0 && !(bCur.nameLen == 1 && (bCur.namePtr as u8*)[0] == '_')) {
            let fExpr: AstNode? = null;
            let fTy: AstNode? = null;
            if (stmt.op == 2) {
              fExpr = makeMember(makeIdent(nxTmp.data as usize, nxTmp.len as i32, bCur.line, bCur.col), bCur.extPtr, bCur.extLen, bCur.line, bCur.col);
              if (elemDecl != null && elemTy != null) {
                let rawFTy = findFieldInHierarchy(this.prog, elemTy.namePtr, elemTy.nameLen, bCur.extPtr, bCur.extLen);
                if (rawFTy != null) {
                  fTy = substAsyncTypeParams(rawFTy, elemDecl.left, elemTy.firstChild, 0) if (elemDecl.left != null && elemTy.firstChild != null) else rawFTy;
                }
              }
            } else if (isTup) {
              let fb = new ByteBuffer(16);
              fb.writeByte('_' as u8);
              fb.writeDecimalI32(bi);
              let fv = fb.toView();
              fExpr = makeMember(makeIdent(nxTmp.data as usize, nxTmp.len as i32, bCur.line, bCur.col), fv.data as usize, fv.len as i32, bCur.line, bCur.col);
              if (elemDecl != null && elemTy != null) {
                let rawFTy = findFieldInHierarchy(this.prog, elemTy.namePtr, elemTy.nameLen, fv.data as usize, fv.len as i32);
                if (rawFTy != null) {
                  fTy = substAsyncTypeParams(rawFTy, elemDecl.left, elemTy.firstChild, 0) if (elemDecl.left != null && elemTy.firstChild != null) else rawFTy;
                }
              }
            } else {
              let ix = newNode(NodeKind.Index, bCur.line, bCur.col);
              ix.left = makeIdent(nxTmp.data as usize, nxTmp.len as i32, bCur.line, bCur.col);
              ix.right = makeInt(bi, bCur.line, bCur.col);
              fExpr = ix;
              if (elemTy != null && elemTy.firstChild != null) {
                fTy = cloneAstTree(elemTy.firstChild, 0);
              }
            }
            if (fTy == null) fTy = makeType("i32" as usize, 3, bCur.line, bCur.col);
            let hoistedB = this.allocHoistedVar(bCur.namePtr, bCur.nameLen, fTy, bCur.line, bCur.col, false);
            if (fExpr != null) {
              appendChild(brBody, makeAssignStmt(makeThisMember(hoistedB.namePtr, hoistedB.nameLen, bCur.line, bCur.col), fExpr, bCur.line, bCur.col));
            }
            this.pushHoistedScope(bCur.namePtr, bCur.nameLen, hoistedB);
          } }
          bi += 1;
          bCur = bCur.next;
        }
      } else if (stmt.nameLen > 0) {
        let hElemTy = cloneAstTree(elemTy, 0) if elemTy != null else makeType("i32" as usize, 3, ln, cl);
        let hElem = this.allocHoistedVar(stmt.namePtr, stmt.nameLen, hElemTy, ln, cl, false);
        appendChild(brBody, makeAssignStmt(makeThisMember(hElem.namePtr, hElem.nameLen, ln, cl), makeIdent(nxTmp.data as usize, nxTmp.len as i32, ln, cl), ln, cl));
        this.pushHoistedScope(stmt.namePtr, stmt.nameLen, hElem);
      }
      appendChild(brBody, makeStateAssign(bodySt.id, ln, cl));
      appendChild(brBody, newNode(NodeKind.Continue, ln, cl));

      let nullCmp = newNode(NodeKind.Binary, ln, cl);
      nullCmp.op = TK_EQEQ;
      nullCmp.left = makeIdent(nxTmp.data as usize, nxTmp.len as i32, ln, cl);
      nullCmp.right = newNode(NodeKind.Null, ln, cl);
      let ifStep = newNode(NodeKind.If, ln, cl);
      ifStep.left = nullCmp;
      ifStep.right = brExit;
      ifStep.extra = brBody;
      appendChild(stepBlk, ifStep);

      this.emitSyncInTry(stepBlk, true, ln, cl);

      this.curState = bodySt;
      let savedCond = this.loopCondState;
      let savedExit = this.loopExitState;
      let savedInner = this.innerLoopDepth;
      let savedLoopDeferTag = this.loopDeferTag;
      this.loopCondState = condSt.id;
      this.loopExitState = exitSt.id;
      this.innerLoopDepth = 0;
      this.loopDeferTag = this.nextScopeTag - 1;
      if (stmt.right != null) {
        this.lowerStmt(stmt.right, exitSt.id, condSt.id);
      }
      this.loopDeferTag = savedLoopDeferTag;
      this.curScope = savedCondScope;
      this.loopCondState = savedCond;
      this.loopExitState = savedExit;
      this.innerLoopDepth = savedInner;
      this.emitJump(condSt.id, ln, cl);

      this.curState = exitSt;
      this.curScope = savedFiScope;
      return;
    }

    if (k == NodeKind.Match) {
      if (!hasAwait(stmt)) {
        this.rewriteNonAwaitingStmt(stmt);
        this.emitSyncInTry(stmt, exprHasCall(stmt), ln, cl);
        return;
      }
      let preBlk = makeBlock(ln, cl);
      stmt.left = this.extractAwaitsInExpr(stmt.left, preBlk);
      if (preBlk.firstChild != null) {
        this.lowerStmtList(preBlk.firstChild, breakTarget, contTarget);
      }
      let scrutTy = this.inferExprType(stmt.left, ln, cl);
      stmt.left = this.rewriteExpr(stmt.left);

      let selName = this.freshAuxName("__msel_" as usize, 7);
      let selVar = this.allocHoistedVar(selName.data as usize, selName.len as i32, makeType("i32" as usize, 3, ln, cl), ln, cl, true);
      this.emit(makeAssignStmt(makeThisMember(selVar.namePtr, selVar.nameLen, ln, cl), makeInt(-1, ln, cl), ln, cl));

      let joinSt = this.newState(ln, cl);
      let metaHead: MatchArmMeta? = null;
      let metaTail: MatchArmMeta? = null;
      let armIdx = 0;
      let arm = stmt.firstChild;
      while (arm != null) {
        if (arm.extra != null && hasAwait(arm.extra)) {
          this.reportUnsupportedAwait(arm.extra);
          return;
        }
        let savedBody = arm.right;
        let armSt = this.newState(arm.line, arm.col);
        let dispatchBlk = makeBlock(arm.line, arm.col);
        let bindHead: AsyncScopeEntry? = null;
        let guardScopeSaved = this.curScope;

        if (arm.extLen > 0) {
          let hv = this.allocHoistedVar(arm.extPtr, arm.extLen, scrutTy, arm.line, arm.col, false);
          appendChild(dispatchBlk, makeAssignStmt(makeThisMember(hv.namePtr, hv.nameLen, arm.line, arm.col), makeIdent(arm.extPtr, arm.extLen, arm.line, arm.col), arm.line, arm.col));
          bindHead = AsyncScopeEntry { srcPtr: arm.extPtr, srcLen: arm.extLen, fieldPtr: hv.namePtr, fieldLen: hv.nameLen, typeNode: hv.typeNode, isLocalShadow: false, next: bindHead };
          this.pushLocalShadow(arm.extPtr, arm.extLen, hv.typeNode);
        }
        if (arm.op != 3) {
          let bc = arm.firstChild;
          let bi = 0;
          while (bc != null) {
            unsafe { if (bc.kind == NodeKind.Ident && bc.nameLen > 0 && !(bc.nameLen == 1 && (bc.namePtr as u8*)[0] == '_')) {
              let bTy = findEnumVariantFieldType(scrutTy, arm.namePtr, arm.nameLen, bi);
              let hv = this.allocHoistedVar(bc.namePtr, bc.nameLen, bTy, bc.line, bc.col, false);
              appendChild(dispatchBlk, makeAssignStmt(makeThisMember(hv.namePtr, hv.nameLen, bc.line, bc.col), makeIdent(bc.namePtr, bc.nameLen, bc.line, bc.col), bc.line, bc.col));
              bindHead = AsyncScopeEntry { srcPtr: bc.namePtr, srcLen: bc.nameLen, fieldPtr: hv.namePtr, fieldLen: hv.nameLen, typeNode: hv.typeNode, isLocalShadow: false, next: bindHead };
              this.pushLocalShadow(bc.namePtr, bc.nameLen, hv.typeNode);
            } }
            bi += 1;
            bc = bc.next;
          }
        }
        if (arm.extra != null) {
          arm.extra = this.rewriteExpr(arm.extra);
        }
        this.curScope = guardScopeSaved;
        appendChild(dispatchBlk, makeAssignStmt(makeThisMember(selVar.namePtr, selVar.nameLen, arm.line, arm.col), makeInt(armIdx, arm.line, arm.col), arm.line, arm.col));
        arm.right = dispatchBlk;

        let armMeta = MatchArmMeta { body: savedBody, state: armSt, bindHead: bindHead, next: null };
        if (metaTail != null) metaTail.next = armMeta;
        else metaHead = armMeta;
        metaTail = armMeta;

        armIdx += 1;
        arm = arm.next;
      }

      // Emit the non-awaiting Match selection statement.
      this.emitSyncInTry(stmt, exprHasCall(stmt.left), ln, cl);

      // Build `if (this.__msel == 0) jump arm0; else if ... else jump join;`
      let dispRoot: AstNode? = null;
      let prevIf: AstNode? = null;
      let mCur = metaHead;
      let mIdx = 0;
      while (mCur != null) {
        let cmp = newNode(NodeKind.Binary, ln, cl);
        cmp.op = TK_EQEQ;
        cmp.left = makeThisMember(selVar.namePtr, selVar.nameLen, ln, cl);
        cmp.right = makeInt(mIdx, ln, cl);
        let br = makeBlock(ln, cl);
        appendChild(br, makeStateAssign(mCur.state.id, ln, cl));
        appendChild(br, newNode(NodeKind.Continue, ln, cl));
        let ifN = newNode(NodeKind.If, ln, cl);
        ifN.left = cmp;
        ifN.right = br;
        if (prevIf == null) dispRoot = ifN;
        else prevIf.extra = ifN;
        prevIf = ifN;
        mIdx += 1;
        mCur = mCur.next;
      }
      let joinBr = makeBlock(ln, cl);
      appendChild(joinBr, makeStateAssign(joinSt.id, ln, cl));
      appendChild(joinBr, newNode(NodeKind.Continue, ln, cl));
      if (prevIf != null) prevIf.extra = joinBr;
      if (dispRoot != null) this.emit(dispRoot);

      // Lower each arm body in its own state with its captured pattern bindings in scope.
      mCur = metaHead;
      while (mCur != null) {
        this.curState = mCur.state;
        let savedArmScope = this.curScope;
        let bh = mCur.bindHead;
        while (bh != null) {
          this.curScope = AsyncScopeEntry {
            srcPtr: bh.srcPtr,
            srcLen: bh.srcLen,
            fieldPtr: bh.fieldPtr,
            fieldLen: bh.fieldLen,
            typeNode: bh.typeNode,
            isLocalShadow: false,
            next: this.curScope,
          };
          bh = bh.next;
        }
        if (mCur.body != null) {
          this.lowerStmt(mCur.body, breakTarget, contTarget);
        }
        this.curScope = savedArmScope;
        this.emitJump(joinSt.id, ln, cl);
        mCur = mCur.next;
      }

      this.curState = joinSt;
      return;
    }

    if (k == NodeKind.Try) {
      if (!hasAwait(stmt)) {
        this.rewriteNonAwaitingStmt(stmt);
        this.emitSyncInTry(stmt, exprHasCall(stmt), ln, cl);
        return;
      }
      let caughtName = this.freshAuxName("__atrc_" as usize, 7);
      let caughtVar = this.allocHoistedVar(caughtName.data as usize, caughtName.len as i32, makeType("bool" as usize, 4, ln, cl), ln, cl, true);
      let errTy = this.inferTryErrType(stmt.left, 0);
      let errVar: AsyncVar? = null;
      if (errTy != null) {
        let errName = this.freshAuxName("__atre_" as usize, 7);
        errVar = this.allocHoistedVar(errName.data as usize, errName.len as i32, errTy, ln, cl, true);
      }
      this.emit(makeAssignStmt(makeThisMember(caughtVar.namePtr, caughtVar.nameLen, ln, cl), makeBool(0, ln, cl), ln, cl));

      let catchSt = this.newState(ln, cl);
      let joinSt = this.newState(ln, cl);

      let savedTryState = this.tryCatchState;
      let savedCaughtVar = this.tryCaughtVar;
      let savedErrVar = this.tryErrVar;
      let savedTryDeferTag = this.tryDeferTag;
      let savedTryScope = this.curScope;

      this.tryCatchState = catchSt.id;
      this.tryCaughtVar = caughtVar;
      this.tryErrVar = errVar;
      this.tryDeferTag = this.nextScopeTag - 1;

      if (stmt.left != null) {
        this.lowerStmt(stmt.left, breakTarget, contTarget);
      }

      this.tryCatchState = savedTryState;
      this.tryCaughtVar = savedCaughtVar;
      this.tryErrVar = savedErrVar;
      this.tryDeferTag = savedTryDeferTag;
      this.curScope = savedTryScope;

      this.emitJump(joinSt.id, ln, cl);

      this.curState = catchSt;
      let savedCatchScope = this.curScope;
      if (stmt.nameLen > 0 && errVar != null) {
        this.pushHoistedScope(stmt.namePtr, stmt.nameLen, errVar);
      }
      if (stmt.right != null) {
        this.lowerStmt(stmt.right, breakTarget, contTarget);
      }
      this.curScope = savedCatchScope;
      this.emitJump(joinSt.id, ln, cl);

      this.curState = joinSt;
      return;
    }

    if (k == NodeKind.Defer) {
      if (hasAwait(stmt)) {
        this.reportUnsupportedAwait(stmt);
        return;
      }
      let tag = this.nextScopeTag;
      this.nextScopeTag += 1;
      if (stmt.left != null) {
        this.deferStack = AsyncDeferEntry {
          stmt: stmt.left,
          isErr: stmt.op,
          scopeTag: tag,
          next: this.deferStack,
        };
      }
      return;
    }

    if (k == NodeKind.SyncStmt) {
      if (!hasAwait(stmt.right)) {
        // Preserve `NodeKind.SyncStmt` for `thread-safety.ms` and `passes/synchronized.ms`.
        this.rewriteNonAwaitingStmt(stmt);
        this.emit(stmt);
        return;
      }
      // Mode 5: `synchronized (target) { ... await ... }` ->
      // emit async fiber-parking acquire and `try { body } finally { unlock }`.
      let firstTarget = stmt.firstChild;
      if (firstTarget == null) {
        if (stmt.right != null) this.lowerStmt(stmt.right, breakTarget, contTarget);
        return;
      }
      let lockPtrExpr = makeMember(cloneAstTree(firstTarget, 0), "__lock" as usize, 6, ln, cl);
      let addrNode = newNode(NodeKind.Unary, ln, cl);
      addrNode.op = TK_AMP;
      addrNode.left = lockPtrExpr;
      let acqCall = makeCall(makeIdent("__sync_async_lock" as usize, 17, ln, cl), ln, cl);
      appendChild(acqCall, addrNode);
      let acqAwait = newNode(NodeKind.Await, ln, cl);
      acqAwait.left = acqCall;
      let acqStmt = newNode(NodeKind.ExprStmt, ln, cl);
      acqStmt.left = acqAwait;
      this.lowerStmt(acqStmt, breakTarget, contTarget);
      let unlockAddr = newNode(NodeKind.Unary, ln, cl);
      unlockAddr.op = TK_AMP;
      unlockAddr.left = makeMember(cloneAstTree(firstTarget, 0), "__lock" as usize, 6, ln, cl);
      let relCall = makeCall(makeIdent("__sync_async_unlock" as usize, 19, ln, cl), ln, cl);
      appendChild(relCall, unlockAddr);
      let relStmt = newNode(NodeKind.ExprStmt, ln, cl);
      relStmt.left = relCall;
      let savedDefers = this.deferStack;
      let tag = this.nextScopeTag;
      this.nextScopeTag += 1;
      this.deferStack = AsyncDeferEntry {
        stmt: relStmt,
        isErr: 0,
        scopeTag: tag,
        next: savedDefers,
      };
      if (stmt.right != null) {
        this.lowerStmt(stmt.right, breakTarget, contTarget);
      }
      this.emitPendingDefers(tag - 1, false, ln, cl);
      this.deferStack = savedDefers;
      return;
    }

    if (
      k == NodeKind.With ||
      k == NodeKind.Signal ||
      k == NodeKind.Derived ||
      k == NodeKind.Effect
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
      this.emitPendingDefers(this.loopDeferTag, false, ln, cl);
      this.emitJump(breakTarget, ln, cl);
      return;
    }

    if (k == NodeKind.Continue && contTarget >= 0) {
      this.emitPendingDefers(this.loopDeferTag, false, ln, cl);
      this.emitJump(contTarget, ln, cl);
      return;
    }

    this.rewriteNonAwaitingStmt(stmt);
    this.emit(stmt);
  }
}

function appendBlockOnAndPwcMethods(futStruct: AstNode, fn: AstNode, info: AsyncFnInfo): void {
  let ln = fn.line;
  let cl = fn.col;

  // Build `blockOn(): RetTy` method
  let blockOnFn = newNode(NodeKind.Fn, ln, cl);
  blockOnFn.fileId = fn.fileId;
  blockOnFn.namePtr = "blockOn" as usize;
  blockOnFn.nameLen = 7;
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
  let boWhileBody = makeBlock(ln, cl);
  appendChild(boWhileBody, makeCall(makeIdent("threadYield" as usize, 11, ln, cl), ln, cl));
  boWhile.right = boWhileBody;
  appendChild(boBody, boWhile);
  if (!info.isVoid) {
    let boRet = newNode(NodeKind.Return, ln, cl);
    boRet.left = makeThisMember("__result" as usize, 8, ln, cl);
    appendChild(boBody, boRet);
  }
  blockOnFn.right = boBody;
  appendChild(futStruct, blockOnFn);

  // Build `pollWithContext(cx: usize): bool` delegating to `this.poll()`
  let pwcFn = newNode(NodeKind.Fn, ln, cl);
  pwcFn.fileId = fn.fileId;
  pwcFn.namePtr = "pollWithContext" as usize;
  pwcFn.nameLen = 15;
  pwcFn.typeNode = cloneAsyncAnnotations(fn.typeNode);
  let pwcParam = newNode(NodeKind.Param, ln, cl);
  pwcParam.namePtr = "cx" as usize;
  pwcParam.nameLen = 2;
  pwcParam.typeNode = makeType("usize" as usize, 5, ln, cl);
  appendChild(pwcFn, pwcParam);
  pwcFn.extra = makeType("bool" as usize, 4, ln, cl);
  let pwcBody = makeBlock(ln, cl);
  let pwcSink = newNode(NodeKind.Let, ln, cl);
  pwcSink.namePtr = "_" as usize;
  pwcSink.nameLen = 1;
  pwcSink.right = makeIdent("cx" as usize, 2, ln, cl);
  appendChild(pwcBody, pwcSink);
  let pwcRet = newNode(NodeKind.Return, ln, cl);
  pwcRet.left = makeCall(makeThisMember("poll" as usize, 4, ln, cl), ln, cl);
  appendChild(pwcBody, pwcRet);
  pwcFn.right = pwcBody;
  appendChild(futStruct, pwcFn);
}

function appendPollStateDispatchMethod(futStruct: AstNode, ctx: AsyncLowerCtx, fn: AstNode): void {
  let ln = fn.line;
  let cl = fn.col;
  let pollFn = newNode(NodeKind.Fn, ln, cl);
  pollFn.fileId = fn.fileId;
  pollFn.namePtr = "poll" as usize;
  pollFn.nameLen = 4;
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
}

function lowerOneAsyncFn(prog: AstNode, asyncFns: AsyncFnInfo?, fn: AstNode, info: AsyncFnInfo): void {
  info.lowered = true;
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
  ctx.curFnInfo = info;

  // Hoist parameters into struct fields (recording declaration order for self-tail-transfer)
  let pfHead: AsyncScopeEntry? = null;
  let pfTail: AsyncScopeEntry? = null;
  let p = fn.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param && p.nameLen > 0) {
      let hoisted = ctx.allocHoistedVar(p.namePtr, p.nameLen, p.typeNode, p.line, p.col, false);
      ctx.pushHoistedScope(p.namePtr, p.nameLen, hoisted);
      let pf = AsyncScopeEntry {
        srcPtr: p.namePtr,
        srcLen: p.nameLen,
        fieldPtr: hoisted.namePtr,
        fieldLen: hoisted.nameLen,
        typeNode: hoisted.typeNode,
        isLocalShadow: false,
        next: null,
      };
      if (pfTail != null) pfTail.next = pf;
      else pfHead = pf;
      pfTail = pf;
    }
    p = p.next;
  }
  let paramScope = ctx.curScope;

  // 2. Lower function body into state-machine states
  let entryState = ctx.newState(ln, cl);
  if (info.sccHasCycle) {
    let selfMember = AsyncGroupMember {
      info: info,
      entryState: entryState,
      entryStateId: entryState.id,
      paramScope: paramScope,
      paramFields: pfHead,
      next: null,
    };
    ctx.tailGroup = AsyncTailGroup {
      membersHead: selfMember,
      membersTail: selfMember,
      size: 1,
    };
  }
  ctx.curState = entryState;
  ctx.lowerStmt(body, -1, -1);
  ctx.curScope = paramScope;
  // Implicit completion at end of body
  ctx.emit(makeStateAssign(-1, ln, cl));
  ctx.emit(makeAssignStmt(makeThisMember("__done" as usize, 6, ln, cl), makeBool(1, ln, cl), ln, cl));
  ctx.emit(makeReturnBool(1, ln, cl));

  // 3. Build `poll(): bool`, `blockOn(): RetTy`, and `pollWithContext(cx: usize): bool`
  appendPollStateDispatchMethod(futStruct, ctx, fn);
  appendBlockOnAndPwcMethods(futStruct, fn, info);

  // 4. Append future struct to program and hoist its methods (`poll`, `blockOn`, `pollWithContext`)
  appendChild(prog, futStruct);
  hoistMethods(prog, futStruct);

  // 5. Rewrite original `async function foo(...)` to return `foo__Future { __state: 0, __done: false, p0: p0, ... }`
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

function lowerTailGroup(prog: AstNode, asyncFns: AsyncFnInfo?, sccId: i32, groupId: i32): void {
  // Collect all members belonging to `sccId`
  let grp = AsyncTailGroup { membersHead: null, membersTail: null, size: 0 };
  let firstInfo: AsyncFnInfo? = null;
  let firstFn: AstNode? = null;
  let anyExport = 0;

  let cur = asyncFns;
  while (cur != null) {
    if (cur.sccId == sccId && !cur.lowered && cur.fnNode != null) {
      cur.lowered = true;
      let mFn = cur.fnNode;
      if (firstInfo == null) {
        firstInfo = cur;
        firstFn = mFn;
      }
      if ((mFn.op & 1) != 0) anyExport = 1;
      let m = AsyncGroupMember {
        info: cur,
        entryState: null,
        entryStateId: -1,
        paramScope: null,
        paramFields: null,
        next: null,
      };
      if (grp.membersTail != null) grp.membersTail.next = m;
      else grp.membersHead = m;
      grp.membersTail = m;
      grp.size += 1;
    }
    cur = cur.next;
  }
  if (firstInfo == null || firstFn == null || grp.size <= 0) return;

  let ln = firstFn.line;
  let cl = firstFn.col;
  let grpName = makeTailGroupStructName(groupId);
  let groupStruct = newNode(NodeKind.Struct, ln, cl);
  groupStruct.fileId = firstFn.fileId;
  groupStruct.namePtr = grpName.data as usize;
  groupStruct.nameLen = grpName.len as i32;
  groupStruct.op = anyExport;

  appendChild(groupStruct, makeField("__state" as usize, 7, makeType("i32" as usize, 3, ln, cl), ln, cl));
  appendChild(groupStruct, makeField("__done" as usize, 6, makeType("bool" as usize, 4, ln, cl), ln, cl));
  if (!firstInfo.isVoid && firstInfo.retType != null) {
    appendChild(groupStruct, makeField("__result" as usize, 8, cloneAstTree(firstInfo.retType, 0), ln, cl));
  }

  let ctx = new AsyncLowerCtx(prog, asyncFns, firstFn, groupStruct, firstInfo.isVoid);
  ctx.tailGroup = grp;

  // Phase A: allocate entry states and unique param fields for every member before lowering bodies
  let m = grp.membersHead;
  while (m != null) {
    let mFn = m.info.fnNode;
    if (mFn != null) {
      let entrySt = ctx.newState(mFn.line, mFn.col);
      m.entryState = entrySt;
      m.entryStateId = entrySt.id;
      ctx.curScope = null;
      let pfHead: AsyncScopeEntry? = null;
      let pfTail: AsyncScopeEntry? = null;
      let p = mFn.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param && p.nameLen > 0) {
          let hoisted = ctx.allocHoistedVar(p.namePtr, p.nameLen, p.typeNode, p.line, p.col, false);
          ctx.pushHoistedScope(p.namePtr, p.nameLen, hoisted);
          let pf = AsyncScopeEntry {
            srcPtr: p.namePtr,
            srcLen: p.nameLen,
            fieldPtr: hoisted.namePtr,
            fieldLen: hoisted.nameLen,
            typeNode: hoisted.typeNode,
            isLocalShadow: false,
            next: null,
          };
          if (pfTail != null) pfTail.next = pf;
          else pfHead = pf;
          pfTail = pf;
        }
        p = p.next;
      }
      m.paramScope = ctx.curScope;
      m.paramFields = pfHead;
    }
    m = m.next;
  }

  // Phase B: lower each member body into the shared trampoline state machine
  m = grp.membersHead;
  while (m != null) {
    let mFn = m.info.fnNode;
    let mEntry = m.entryState;
    if (mFn != null && mFn.right != null && mEntry != null) {
      ctx.fnNode = mFn;
      ctx.curFnInfo = m.info;
      ctx.curState = mEntry;
      ctx.curScope = m.paramScope;
      ctx.deferStack = null;
      ctx.tryCatchState = -1;
      ctx.tryCaughtVar = null;
      ctx.tryErrVar = null;
      ctx.loopCondState = -1;
      ctx.loopExitState = -1;
      ctx.innerLoopDepth = 0;
      ctx.loopDeferTag = 0;
      ctx.tryDeferTag = 0;
      ctx.lowerStmt(mFn.right, -1, -1);
      ctx.curScope = m.paramScope;
      ctx.emit(makeStateAssign(-1, mFn.line, mFn.col));
      ctx.emit(makeAssignStmt(makeThisMember("__done" as usize, 6, mFn.line, mFn.col), makeBool(1, mFn.line, mFn.col), mFn.line, mFn.col));
      ctx.emit(makeReturnBool(1, mFn.line, mFn.col));
    }
    m = m.next;
  }

  // Emit shared trampoline struct methods
  appendPollStateDispatchMethod(groupStruct, ctx, firstFn);
  appendBlockOnAndPwcMethods(groupStruct, firstFn, firstInfo);
  appendChild(prog, groupStruct);
  hoistMethods(prog, groupStruct);

  // Emit per-function wrapper `struct <fn>__Future` delegating to `__frame: __AsyncTailGroup_k`
  m = grp.membersHead;
  while (m != null) {
    let mInfo = m.info;
    let mFn = mInfo.fnNode;
    if (mFn != null) {
      let mLn = mFn.line;
      let mCl = mFn.col;
      let mFut = newNode(NodeKind.Struct, mLn, mCl);
      mFut.fileId = mFn.fileId;
      mFut.namePtr = mInfo.futNamePtr;
      mFut.nameLen = mInfo.futNameLen;
      mFut.op = mFn.op & 1;

      appendChild(mFut, makeField("__state" as usize, 7, makeType("i32" as usize, 3, mLn, mCl), mLn, mCl));
      appendChild(mFut, makeField("__done" as usize, 6, makeType("bool" as usize, 4, mLn, mCl), mLn, mCl));
      if (!mInfo.isVoid && mInfo.retType != null) {
        appendChild(mFut, makeField("__result" as usize, 8, cloneAstTree(mInfo.retType, 0), mLn, mCl));
      }
      appendChild(mFut, makeField("__frame" as usize, 7, makeType(groupStruct.namePtr, groupStruct.nameLen, mLn, mCl), mLn, mCl));

      // `poll(): bool` delegates to `this.__frame.poll()` and mirrors `__state`, `__done`, `__result`
      let pollFn = newNode(NodeKind.Fn, mLn, mCl);
      pollFn.fileId = mFn.fileId;
      pollFn.namePtr = "poll" as usize;
      pollFn.nameLen = 4;
      pollFn.typeNode = cloneAsyncAnnotations(mFn.typeNode);
      pollFn.extra = makeType("bool" as usize, 4, mLn, mCl);
      let pBody = makeBlock(mLn, mCl);
      let resLet = newNode(NodeKind.Let, mLn, mCl);
      resLet.namePtr = "__res" as usize;
      resLet.nameLen = 5;
      resLet.typeNode = makeType("bool" as usize, 4, mLn, mCl);
      resLet.right = makeCall(makeMember(makeThisMember("__frame" as usize, 7, mLn, mCl), "poll" as usize, 4, mLn, mCl), mLn, mCl);
      appendChild(pBody, resLet);
      appendChild(pBody, makeAssignStmt(
        makeThisMember("__state" as usize, 7, mLn, mCl),
        makeMember(makeThisMember("__frame" as usize, 7, mLn, mCl), "__state" as usize, 7, mLn, mCl),
        mLn,
        mCl
      ));
      appendChild(pBody, makeAssignStmt(
        makeThisMember("__done" as usize, 6, mLn, mCl),
        makeMember(makeThisMember("__frame" as usize, 7, mLn, mCl), "__done" as usize, 6, mLn, mCl),
        mLn,
        mCl
      ));
      if (!mInfo.isVoid) {
        appendChild(pBody, makeAssignStmt(
          makeThisMember("__result" as usize, 8, mLn, mCl),
          makeMember(makeThisMember("__frame" as usize, 7, mLn, mCl), "__result" as usize, 8, mLn, mCl),
          mLn,
          mCl
        ));
      }
      let pRet = newNode(NodeKind.Return, mLn, mCl);
      pRet.left = makeIdent("__res" as usize, 5, mLn, mCl);
      appendChild(pBody, pRet);
      pollFn.right = pBody;
      appendChild(mFut, pollFn);

      appendBlockOnAndPwcMethods(mFut, mFn, mInfo);
      appendChild(prog, mFut);
      hoistMethods(prog, mFut);

      // Rewrite `function m(p0, ...): m__Future`
      mFn.op = mFn.op & (~DECL_FLAG_ASYNC);
      mFn.extra = makeType(mInfo.futNamePtr, mInfo.futNameLen, mLn, mCl);

      let frameRec = newNode(NodeKind.RecordLit, mLn, mCl);
      frameRec.left = makeIdent(groupStruct.namePtr, groupStruct.nameLen, mLn, mCl);
      appendChild(frameRec, makeProp("__state" as usize, 7, makeInt(m.entryStateId, mLn, mCl), mLn, mCl));
      appendChild(frameRec, makeProp("__done" as usize, 6, makeBool(0, mLn, mCl), mLn, mCl));
      let pf = m.paramFields;
      while (pf != null) {
        appendChild(frameRec, makeProp(pf.fieldPtr, pf.fieldLen, makeIdent(pf.srcPtr, pf.srcLen, mLn, mCl), mLn, mCl));
        pf = pf.next;
      }

      let wrapRec = newNode(NodeKind.RecordLit, mLn, mCl);
      wrapRec.left = makeIdent(mInfo.futNamePtr, mInfo.futNameLen, mLn, mCl);
      appendChild(wrapRec, makeProp("__state" as usize, 7, makeInt(m.entryStateId, mLn, mCl), mLn, mCl));
      appendChild(wrapRec, makeProp("__done" as usize, 6, makeBool(0, mLn, mCl), mLn, mCl));
      appendChild(wrapRec, makeProp("__frame" as usize, 7, frameRec, mLn, mCl));
      let retFut = newNode(NodeKind.Return, mLn, mCl);
      retFut.left = wrapRec;
      let newBody = makeBlock(mLn, mCl);
      appendChild(newBody, retFut);
      mFn.right = newBody;
    }
    m = m.next;
  }
}

class AsyncLamList {
  head: AsyncFnInfo?;
  tail: AsyncFnInfo?;
  nextLamId: i32;
}

class LamScopeVar {
  namePtr: usize;
  nameLen: i32;
  typeNode: AstNode?;
  next: LamScopeVar?;
}

class LamCapList {
  head: AstNode?;
  tail: AstNode?;
  hasThis: bool;
}

function makeAsyncLamName(idx: i32): String {
  unsafe { let buf = alloc(32) as u8*;
  copyBytes(buf as usize, "__async_lam_" as usize, 12);
  let pos = writeDec(buf, 12, idx);
  buf[pos] = 0 as u8;
  return String.new(buf as usize, pos as isize); }
}

function findLamScope(scope: LamScopeVar?, namePtr: usize, nameLen: i32): LamScopeVar? {
  let cur = scope;
  while (cur != null) {
    if (nameEq(cur.namePtr, cur.nameLen, namePtr, nameLen)) return cur;
    cur = cur.next;
  }
  return null;
}

function pushLamScope(scope: LamScopeVar?, namePtr: usize, nameLen: i32, typeNode: AstNode?): LamScopeVar {
  return LamScopeVar {
    namePtr: namePtr,
    nameLen: nameLen,
    typeNode: typeNode,
    next: scope,
  };
}

function hasLamCap(caps: LamCapList, namePtr: usize, nameLen: i32): bool {
  let cur = caps.head;
  while (cur != null) {
    if (nameEq(cur.namePtr, cur.nameLen, namePtr, nameLen)) return true;
    cur = cur.next;
  }
  return false;
}

function addLamCap(caps: LamCapList, outer: LamScopeVar): void {
  if (hasLamCap(caps, outer.namePtr, outer.nameLen)) return;
  let pn = newNode(NodeKind.Param, 1, 1);
  pn.namePtr = outer.namePtr;
  pn.nameLen = outer.nameLen;
  if (outer.typeNode != null) {
    pn.typeNode = cloneAstTree(outer.typeNode, 0);
  } else {
    pn.typeNode = makeType("i32" as usize, 3, 1, 1);
  }
  if (nameEq(outer.namePtr, outer.nameLen, "this" as usize, 4)) {
    caps.hasThis = true;
  }
  let tail = caps.tail;
  if (tail != null) tail.next = pn;
  else caps.head = pn;
  caps.tail = pn;
}

function makeLamFnTypeNode(lam: AstNode, retTy: AstNode?): AstNode {
  let fnTy = makeType("Fn" as usize, 2, lam.line, lam.col);
  let p = lam.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param) {
      let pt = cloneAstTree(p.typeNode, 0) if p.typeNode != null else makeType("i32" as usize, 3, p.line, p.col);
      if (pt != null) appendChild(fnTy, pt);
    }
    p = p.next;
  }
  if (retTy != null) {
    let rt = cloneAstTree(retTy, 0);
    if (rt != null) fnTy.right = rt;
  } else {
    fnTy.right = makeType("void" as usize, 4, lam.line, lam.col);
  }
  return fnTy;
}

function inferAsyncLamExprType(
  prog: AstNode,
  asyncFns: AsyncFnInfo?,
  scope: LamScopeVar?,
  expr: AstNode?,
  line: i32,
  col: i32,
  depth: i32
): AstNode {
  if (expr == null || depth > 40) return makeType("i32" as usize, 3, line, col);
  let k = expr.kind;
  if (k == NodeKind.Await) {
    let futTy = inferAsyncLamExprType(prog, asyncFns, scope, expr.left, expr.line, expr.col, depth + 1);
    let resInfo = lookupFutureResult(prog, asyncFns, futTy);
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
  if (k == NodeKind.Template) return makeType("String" as usize, 6, expr.line, expr.col);
  if ((k == NodeKind.Cast || k == NodeKind.NewExpr) && expr.typeNode != null) {
    let cloned = cloneAstTree(expr.typeNode, 0);
    if (cloned != null) return cloned;
  }
  if (k == NodeKind.RecordLit && expr.left != null) {
    let rl = expr.left;
    let rty = makeType(rl.namePtr, rl.nameLen, expr.line, expr.col);
    if (expr.extra != null) rty.firstChild = cloneAstChain(expr.extra, 0);
    return rty;
  }
  if (k == NodeKind.Lambda) {
    return makeLamFnTypeNode(expr, expr.typeNode);
  }
  if (k == NodeKind.Ident) {
    let sc = findLamScope(scope, expr.namePtr, expr.nameLen);
    if (sc != null) {
      if (sc.typeNode != null) {
        let cloned = cloneAstTree(sc.typeNode, 0);
        if (cloned != null) return cloned;
      }
      return makeType("i32" as usize, 3, expr.line, expr.col);
    }
    let gd = findGlobalLetDecl(prog, expr.namePtr, expr.nameLen);
    if (gd != null) {
      if (gd.typeNode != null) {
        let cloned = cloneAstTree(gd.typeNode, 0);
        if (cloned != null) return cloned;
      }
      if (gd.right != null) {
        return inferAsyncLamExprType(prog, asyncFns, scope, gd.right, expr.line, expr.col, depth + 1);
      }
    }
    return makeType("i32" as usize, 3, expr.line, expr.col);
  }
  if (k == NodeKind.Call && expr.left != null) {
    let cal = expr.left;
    if (cal.kind == NodeKind.Lambda && cal.typeNode != null) {
      let cloned = cloneAstTree(cal.typeNode, 0);
      if (cloned != null) return cloned;
    }
    if (cal.kind == NodeKind.Ident) {
      let ai = findAsyncFnInfo(asyncFns, cal.namePtr, cal.nameLen);
      if (ai != null) return makeType(ai.futNamePtr, ai.futNameLen, expr.line, expr.col);
      let fn = findFnDecl(prog, cal.namePtr, cal.nameLen);
      if (fn != null && fn.extra != null) {
        let cloned = cloneAstTree(fn.extra, 0);
        if (cloned != null) return cloned;
      }
      let sc = findLamScope(scope, cal.namePtr, cal.nameLen);
      if (sc != null && sc.typeNode != null) {
        let st = sc.typeNode;
        if (st.kind == NodeKind.TypeNamed && nameEq(st.namePtr, st.nameLen, "Fn" as usize, 2) && st.right != null) {
          let cloned = cloneAstTree(st.right, 0);
          if (cloned != null) return cloned;
        }
      }
    } else if (cal.kind == NodeKind.Member && cal.left != null) {
      let base = cal.left;
      if (base.kind == NodeKind.Ident && findLamScope(scope, base.namePtr, base.nameLen) == null) {
        let sm = findMethodInHierarchy(prog, base.namePtr, base.nameLen, cal.namePtr, cal.nameLen);
        if (sm != null) {
          let sai = findAsyncFnInfo(asyncFns, sm.namePtr, sm.nameLen);
          if (sai != null) return makeType(sai.futNamePtr, sai.futNameLen, expr.line, expr.col);
          if (sm.extra != null) {
            let cloned = cloneAstTree(sm.extra, 0);
            if (cloned != null) return cloned;
          }
        }
        if (nameEq(cal.namePtr, cal.nameLen, "new" as usize, 3) && findStructDecl(prog, base.namePtr, base.nameLen) != null) {
          return makeType(base.namePtr, base.nameLen, expr.line, expr.col);
        }
      }
      let rawBaseTy = inferAsyncLamExprType(prog, asyncFns, scope, base, expr.line, expr.col, depth + 1);
      let baseTy = unwrapTypeNode(rawBaseTy);
      if (baseTy != null && baseTy.nameLen > 0) {
        let im = findMethodInHierarchy(prog, baseTy.namePtr, baseTy.nameLen, cal.namePtr, cal.nameLen);
        if (im != null) {
          let iai = findAsyncFnInfo(asyncFns, im.namePtr, im.nameLen);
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
    let rawBaseTy = inferAsyncLamExprType(prog, asyncFns, scope, expr.left, expr.line, expr.col, depth + 1);
    let baseTy = unwrapTypeNode(rawBaseTy);
    if (baseTy != null && baseTy.nameLen > 0) {
      let fTy = findFieldInHierarchy(prog, baseTy.namePtr, baseTy.nameLen, expr.namePtr, expr.nameLen);
      if (fTy != null) return fTy;
    }
    return makeType("i32" as usize, 3, expr.line, expr.col);
  }
  if (k == NodeKind.Unary) {
    if (expr.op == TK_BANG) return makeType("bool" as usize, 4, expr.line, expr.col);
    return inferAsyncLamExprType(prog, asyncFns, scope, expr.left, expr.line, expr.col, depth + 1);
  }
  if (k == NodeKind.Binary) {
    let op = expr.op;
    if (
      op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_LTE ||
      op == TK_GT || op == TK_GTE || op == TK_ANDAND || op == TK_OROR
    ) {
      return makeType("bool" as usize, 4, expr.line, expr.col);
    }
    let lt = inferAsyncLamExprType(prog, asyncFns, scope, expr.left, expr.line, expr.col, depth + 1);
    let rt = inferAsyncLamExprType(prog, asyncFns, scope, expr.right, expr.line, expr.col, depth + 1);
    if (isNumericTypeNode(lt) && isNumericTypeNode(rt)) {
      return promoteBinaryType(lt, rt, expr.line, expr.col);
    }
    return lt;
  }
  if (k == NodeKind.Ternary) {
    let tt = inferAsyncLamExprType(prog, asyncFns, scope, expr.right, expr.line, expr.col, depth + 1);
    let ft = inferAsyncLamExprType(prog, asyncFns, scope, expr.extra, expr.line, expr.col, depth + 1);
    if (isNumericTypeNode(tt) && isNumericTypeNode(ft)) {
      return promoteBinaryType(tt, ft, expr.line, expr.col);
    }
    return tt;
  }
  return makeType("i32" as usize, 3, line, col);
}

function findAsyncLamReturnType(
  prog: AstNode,
  asyncFns: AsyncFnInfo?,
  scope: LamScopeVar?,
  node: AstNode?
): AstNode? {
  if (node == null) return null;
  let k = node.kind;
  if (k == NodeKind.Lambda) return null;
  if (k == NodeKind.Return && node.left != null) {
    return inferAsyncLamExprType(prog, asyncFns, scope, node.left, node.line, node.col, 0);
  }
  if (k == NodeKind.Block) {
    let blkScope = scope;
    let ch = node.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Let) {
        let lTy = cloneAstTree(ch.typeNode, 0) if ch.typeNode != null else inferAsyncLamExprType(prog, asyncFns, blkScope, ch.right, ch.line, ch.col, 0);
        blkScope = pushLamScope(blkScope, ch.namePtr, ch.nameLen, lTy);
      } else {
        let found = findAsyncLamReturnType(prog, asyncFns, blkScope, ch);
        if (found != null) return found;
      }
      ch = ch.next;
    }
    return null;
  }
  let r1 = findAsyncLamReturnType(prog, asyncFns, scope, node.left);
  if (r1 != null) return r1;
  let r2 = findAsyncLamReturnType(prog, asyncFns, scope, node.right);
  if (r2 != null) return r2;
  let r3 = findAsyncLamReturnType(prog, asyncFns, scope, node.extra);
  if (r3 != null) return r3;
  let ch = node.firstChild;
  while (ch != null) {
    let r4 = findAsyncLamReturnType(prog, asyncFns, scope, ch);
    if (r4 != null) return r4;
    ch = ch.next;
  }
  return null;
}

function collectAsyncLamCaptures(
  node: AstNode?,
  outerScope: LamScopeVar?,
  innerScope: LamScopeVar?,
  caps: LamCapList
): void {
  if (node == null) return;
  let k = node.kind;
  if (k == NodeKind.TypeNamed) return;
  if (k == NodeKind.Ident) {
    if (findLamScope(innerScope, node.namePtr, node.nameLen) != null) return;
    let outer = findLamScope(outerScope, node.namePtr, node.nameLen);
    if (outer != null) addLamCap(caps, outer);
    return;
  }
  if (k == NodeKind.Member) {
    collectAsyncLamCaptures(node.left, outerScope, innerScope, caps);
    return;
  }
  if (k == NodeKind.RecordLit) {
    let ch = node.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Prop) {
        collectAsyncLamCaptures(ch.right, outerScope, innerScope, caps);
      } else if (ch.kind == NodeKind.Spread) {
        collectAsyncLamCaptures(ch.left, outerScope, innerScope, caps);
      }
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.NewExpr || k == NodeKind.Cast || k == NodeKind.Is) {
    collectAsyncLamCaptures(node.left, outerScope, innerScope, caps);
    let ch = node.firstChild;
    while (ch != null) {
      collectAsyncLamCaptures(ch, outerScope, innerScope, caps);
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.Block) {
    let blkScope = innerScope;
    let ch = node.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Let) {
        collectAsyncLamCaptures(ch.right, outerScope, blkScope, caps);
        blkScope = pushLamScope(blkScope, ch.namePtr, ch.nameLen, ch.typeNode);
      } else {
        collectAsyncLamCaptures(ch, outerScope, blkScope, caps);
      }
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.Lambda) {
    let lamScope = innerScope;
    let p = node.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param && p.nameLen > 0) {
        lamScope = pushLamScope(lamScope, p.namePtr, p.nameLen, p.typeNode);
      }
      p = p.next;
    }
    collectAsyncLamCaptures(node.right, outerScope, lamScope, caps);
    return;
  }
  if (k == NodeKind.For) {
    let fScope = innerScope;
    if (node.left != null) {
      let fi = node.left;
      if (fi.kind == NodeKind.Let) {
        collectAsyncLamCaptures(fi.right, outerScope, fScope, caps);
        fScope = pushLamScope(fScope, fi.namePtr, fi.nameLen, fi.typeNode);
      } else {
        collectAsyncLamCaptures(fi, outerScope, fScope, caps);
      }
    }
    collectAsyncLamCaptures(node.right, outerScope, fScope, caps);
    collectAsyncLamCaptures(node.extra, outerScope, fScope, caps);
    let ch = node.firstChild;
    while (ch != null) {
      collectAsyncLamCaptures(ch, outerScope, fScope, caps);
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.ForIn) {
    collectAsyncLamCaptures(node.right, outerScope, innerScope, caps);
    let fScope = innerScope;
    if (node.nameLen > 0) {
      fScope = pushLamScope(fScope, node.namePtr, node.nameLen, null);
    }
    collectAsyncLamCaptures(node.left, outerScope, fScope, caps);
    return;
  }
  if (k == NodeKind.Try) {
    collectAsyncLamCaptures(node.left, outerScope, innerScope, caps);
    let cScope = innerScope;
    if (node.nameLen > 0) {
      cScope = pushLamScope(cScope, node.namePtr, node.nameLen, null);
    }
    collectAsyncLamCaptures(node.right, outerScope, cScope, caps);
    return;
  }
  if (k == NodeKind.Match) {
    collectAsyncLamCaptures(node.left, outerScope, innerScope, caps);
    let arm = node.firstChild;
    while (arm != null) {
      let aScope = innerScope;
      if (arm.extLen > 0) aScope = pushLamScope(aScope, arm.extPtr, arm.extLen, null);
      let bc = arm.firstChild;
      while (bc != null) {
        if (bc.kind == NodeKind.Ident && bc.nameLen > 0) {
          aScope = pushLamScope(aScope, bc.namePtr, bc.nameLen, null);
        }
        bc = bc.next;
      }
      collectAsyncLamCaptures(arm.extra, outerScope, aScope, caps);
      collectAsyncLamCaptures(arm.right, outerScope, aScope, caps);
      arm = arm.next;
    }
    return;
  }
  collectAsyncLamCaptures(node.left, outerScope, innerScope, caps);
  collectAsyncLamCaptures(node.right, outerScope, innerScope, caps);
  collectAsyncLamCaptures(node.extra, outerScope, innerScope, caps);
  let ch = node.firstChild;
  while (ch != null) {
    collectAsyncLamCaptures(ch, outerScope, innerScope, caps);
    ch = ch.next;
  }
}

function rewriteCapturedThis(node: AstNode?): void {
  if (node == null) return;
  let k = node.kind;
  if (k == NodeKind.TypeNamed) return;
  if (k == NodeKind.Ident && nameEq(node.namePtr, node.nameLen, "this" as usize, 4)) {
    node.namePtr = "__cap_this" as usize;
    node.nameLen = 10;
    return;
  }
  if (k == NodeKind.Lambda) {
    let p = node.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param && nameEq(p.namePtr, p.nameLen, "this" as usize, 4)) return;
      p = p.next;
    }
    rewriteCapturedThis(node.right);
    return;
  }
  rewriteCapturedThis(node.left);
  rewriteCapturedThis(node.right);
  rewriteCapturedThis(node.extra);
  let ch = node.firstChild;
  while (ch != null) {
    rewriteCapturedThis(ch);
    ch = ch.next;
  }
}

function lowerOneAsyncLambda(
  prog: AstNode,
  list: AsyncLamList,
  outerScope: LamScopeVar?,
  lam: AstNode,
  fileId: i32
): void {
  let ln = lam.line;
  let cl = lam.col;
  let lamFnName = makeAsyncLamName(list.nextLamId);
  list.nextLamId += 1;

  // Ensure all original lambda parameters have a typeNode (default i32)
  let innerScope: LamScopeVar? = null;
  let p = lam.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param && p.nameLen > 0) {
      if (p.typeNode == null) {
        p.typeNode = makeType("i32" as usize, 3, p.line, p.col);
      }
      innerScope = pushLamScope(innerScope, p.namePtr, p.nameLen, p.typeNode);
    }
    p = p.next;
  }

  // Collect free captures referenced inside lambda body from enclosing scope
  let caps = LamCapList { head: null, tail: null, hasThis: false };
  collectAsyncLamCaptures(lam.right, outerScope, innerScope, caps);

  // Determine return type
  let isVoid = false;
  let retType: AstNode? = null;
  if (lam.typeNode != null) {
    if (isElabVoidTypeNode(lam.typeNode)) {
      isVoid = true;
    } else {
      retType = cloneAstTree(lam.typeNode, 0);
    }
  } else if (lam.right != null && lam.right.kind == NodeKind.Block) {
    let foundRet = findAsyncLamReturnType(prog, list.head, innerScope, lam.right);
    if (foundRet == null || isElabVoidTypeNode(foundRet)) {
      isVoid = true;
    } else {
      retType = foundRet;
    }
  } else if (lam.right != null) {
    if (lam.right.kind == NodeKind.Await) {
      let futTy = inferAsyncLamExprType(prog, list.head, innerScope, lam.right.left, ln, cl, 0);
      let resInfo = lookupFutureResult(prog, list.head, futTy);
      if (resInfo.isVoid || resInfo.resultType == null) {
        isVoid = true;
      } else {
        retType = cloneAstTree(resInfo.resultType, 0);
      }
    } else {
      let inferred = inferAsyncLamExprType(prog, list.head, innerScope, lam.right, ln, cl, 0);
      if (isElabVoidTypeNode(inferred)) isVoid = true;
      else retType = inferred;
    }
  } else {
    isVoid = true;
  }

  // Build synthesized `async function __async_lam_N(caps..., params...): RetTy { ... }`
  let asyncFn = newNode(NodeKind.Fn, ln, cl);
  asyncFn.fileId = fileId;
  asyncFn.namePtr = lamFnName.data as usize;
  asyncFn.nameLen = lamFnName.len as i32;
  asyncFn.op = DECL_FLAG_ASYNC;
  if (!isVoid && retType != null) {
    asyncFn.extra = cloneAstTree(retType, 0);
  } else {
    asyncFn.extra = makeType("void" as usize, 4, ln, cl);
  }

  let capCur = caps.head;
  while (capCur != null) {
    let cp = newNode(NodeKind.Param, ln, cl);
    if (nameEq(capCur.namePtr, capCur.nameLen, "this" as usize, 4)) {
      cp.namePtr = "__cap_this" as usize;
      cp.nameLen = 10;
    } else {
      cp.namePtr = capCur.namePtr;
      cp.nameLen = capCur.nameLen;
    }
    cp.typeNode = cloneAstTree(capCur.typeNode, 0) if capCur.typeNode != null else makeType("i32" as usize, 3, ln, cl);
    appendChild(asyncFn, cp);
    capCur = capCur.next;
  }

  let origP = lam.firstChild;
  while (origP != null) {
    if (origP.kind == NodeKind.Param) {
      let clonedP = cloneAstTree(origP, 0);
      if (clonedP != null) {
        clonedP.next = null;
        appendChild(asyncFn, clonedP);
      }
    }
    origP = origP.next;
  }

  let lamBody = lam.right;
  if (lamBody != null && lamBody.kind == NodeKind.Block) {
    asyncFn.right = lamBody;
  } else {
    let wrapBlk = makeBlock(ln, cl);
    if (lamBody != null) {
      if (isVoid) {
        let es = newNode(NodeKind.ExprStmt, ln, cl);
        es.left = lamBody;
        appendChild(wrapBlk, es);
      } else {
        let ret = newNode(NodeKind.Return, ln, cl);
        ret.left = lamBody;
        appendChild(wrapBlk, ret);
      }
    }
    asyncFn.right = wrapBlk;
  }
  if (caps.hasThis) {
    rewriteCapturedThis(asyncFn.right);
  }

  // Register synthesized async function in the AsyncFnInfo list and append to prog
  let futName = makeFutureStructName(asyncFn.namePtr, asyncFn.nameLen);
  let info = newAsyncFnInfo(
    asyncFn.namePtr,
    asyncFn.nameLen,
    futName.data as usize,
    futName.len as i32,
    asyncFn.extra,
    isVoid,
    asyncFn
  );
  let lt = list.tail;
  if (lt != null) lt.next = info;
  else list.head = info;
  list.tail = info;
  appendChild(prog, asyncFn);

  // Rewrite `lam` in place into a synchronous closure calling `__async_lam_N(caps..., params...)`
  let call = makeCall(makeIdent(asyncFn.namePtr, asyncFn.nameLen, ln, cl), ln, cl);
  capCur = caps.head;
  while (capCur != null) {
    appendChild(call, makeIdent(capCur.namePtr, capCur.nameLen, ln, cl));
    capCur = capCur.next;
  }
  origP = lam.firstChild;
  while (origP != null) {
    if (origP.kind == NodeKind.Param && origP.nameLen > 0) {
      appendChild(call, makeIdent(origP.namePtr, origP.nameLen, origP.line, origP.col));
    }
    origP = origP.next;
  }
  lam.op = lam.op & (~DECL_FLAG_ASYNC);
  lam.typeNode = makeType(futName.data as usize, futName.len as i32, ln, cl);
  lam.right = call;
}

function lowerAsyncLambdasInNode(
  prog: AstNode,
  list: AsyncLamList,
  scope: LamScopeVar?,
  node: AstNode?,
  fileId: i32
): void {
  if (node == null) return;
  let k = node.kind;
  if (k == NodeKind.TypeNamed) return;
  if (k == NodeKind.Lambda) {
    let lamScope = scope;
    let p = node.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param && p.nameLen > 0) {
        let pTy = p.typeNode if p.typeNode != null else makeType("i32" as usize, 3, p.line, p.col);
        lamScope = pushLamScope(lamScope, p.namePtr, p.nameLen, pTy);
      }
      p = p.next;
    }
    lowerAsyncLambdasInNode(prog, list, lamScope, node.right, fileId);
    if ((node.op & DECL_FLAG_ASYNC) != 0 || hasAwait(node.right)) {
      lowerOneAsyncLambda(prog, list, scope, node, fileId);
    }
    return;
  }
  if (k == NodeKind.Block) {
    let blkScope = scope;
    let ch = node.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Let) {
        lowerAsyncLambdasInNode(prog, list, blkScope, ch.right, fileId);
        let lTy = cloneAstTree(ch.typeNode, 0) if ch.typeNode != null else inferAsyncLamExprType(prog, list.head, blkScope, ch.right, ch.line, ch.col, 0);
        blkScope = pushLamScope(blkScope, ch.namePtr, ch.nameLen, lTy);
      } else {
        lowerAsyncLambdasInNode(prog, list, blkScope, ch, fileId);
      }
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.For) {
    let fScope = scope;
    if (node.left != null) {
      let fi = node.left;
      if (fi.kind == NodeKind.Let) {
        lowerAsyncLambdasInNode(prog, list, fScope, fi.right, fileId);
        let lTy = cloneAstTree(fi.typeNode, 0) if fi.typeNode != null else inferAsyncLamExprType(prog, list.head, fScope, fi.right, fi.line, fi.col, 0);
        fScope = pushLamScope(fScope, fi.namePtr, fi.nameLen, lTy);
      } else {
        lowerAsyncLambdasInNode(prog, list, fScope, fi, fileId);
      }
    }
    lowerAsyncLambdasInNode(prog, list, fScope, node.right, fileId);
    lowerAsyncLambdasInNode(prog, list, fScope, node.extra, fileId);
    let ch = node.firstChild;
    while (ch != null) {
      lowerAsyncLambdasInNode(prog, list, fScope, ch, fileId);
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.ForIn) {
    lowerAsyncLambdasInNode(prog, list, scope, node.right, fileId);
    let fScope = scope;
    if (node.nameLen > 0) {
      fScope = pushLamScope(fScope, node.namePtr, node.nameLen, null);
    }
    lowerAsyncLambdasInNode(prog, list, fScope, node.left, fileId);
    return;
  }
  if (k == NodeKind.Try) {
    lowerAsyncLambdasInNode(prog, list, scope, node.left, fileId);
    let cScope = scope;
    if (node.nameLen > 0) {
      cScope = pushLamScope(cScope, node.namePtr, node.nameLen, null);
    }
    lowerAsyncLambdasInNode(prog, list, cScope, node.right, fileId);
    return;
  }
  if (k == NodeKind.Match) {
    lowerAsyncLambdasInNode(prog, list, scope, node.left, fileId);
    let arm = node.firstChild;
    while (arm != null) {
      let aScope = scope;
      if (arm.extLen > 0) aScope = pushLamScope(aScope, arm.extPtr, arm.extLen, null);
      let bc = arm.firstChild;
      while (bc != null) {
        if (bc.kind == NodeKind.Ident && bc.nameLen > 0) {
          aScope = pushLamScope(aScope, bc.namePtr, bc.nameLen, null);
        }
        bc = bc.next;
      }
      lowerAsyncLambdasInNode(prog, list, aScope, arm.extra, fileId);
      lowerAsyncLambdasInNode(prog, list, aScope, arm.right, fileId);
      arm = arm.next;
    }
    return;
  }
  lowerAsyncLambdasInNode(prog, list, scope, node.left, fileId);
  lowerAsyncLambdasInNode(prog, list, scope, node.right, fileId);
  lowerAsyncLambdasInNode(prog, list, scope, node.extra, fileId);
  let ch = node.firstChild;
  while (ch != null) {
    lowerAsyncLambdasInNode(prog, list, scope, ch, fileId);
    ch = ch.next;
  }
}

function resolveTailCallTargetForScan(
  prog: AstNode,
  asyncFns: AsyncFnInfo?,
  caller: AsyncFnInfo,
  scope: LamScopeVar?,
  callNode: AstNode
): AsyncFnInfo? {
  if (callNode.kind != NodeKind.Call || callNode.left == null) return null;
  let cal = callNode.left;
  let nArgs = countCallArgs(callNode);
  if (cal.kind == NodeKind.Ident) {
    if (findLamScope(scope, cal.namePtr, cal.nameLen) != null) return null;
    let ti = findAsyncFnInfo(asyncFns, cal.namePtr, cal.nameLen);
    if (ti == null || ti.fnNode == null) return null;
    if (!asyncRetTypesMatch(caller, ti)) return null;
    if (nArgs != countFnParams(ti.fnNode)) return null;
    return ti;
  }
  if (cal.kind == NodeKind.Member && cal.left != null) {
    let recv = cal.left;
    if (recv.kind == NodeKind.Ident && findLamScope(scope, recv.namePtr, recv.nameLen) == null) {
      let sm = findMethodInHierarchy(prog, recv.namePtr, recv.nameLen, cal.namePtr, cal.nameLen);
      if (sm != null) {
        let sti = findAsyncFnInfo(asyncFns, sm.namePtr, sm.nameLen);
        if (
          sti != null &&
          sti.fnNode != null &&
          !fnFirstParamIsThis(sti.fnNode) &&
          asyncRetTypesMatch(caller, sti) &&
          nArgs == countFnParams(sti.fnNode)
        ) {
          return sti;
        }
      }
    }
    let rawBaseTy = inferAsyncLamExprType(prog, asyncFns, scope, recv, callNode.line, callNode.col, 0);
    let baseTy = unwrapTypeNode(rawBaseTy);
    if (baseTy != null && baseTy.nameLen > 0) {
      let im = findMethodInHierarchy(prog, baseTy.namePtr, baseTy.nameLen, cal.namePtr, cal.nameLen);
      if (im != null) {
        let iti = findAsyncFnInfo(asyncFns, im.namePtr, im.nameLen);
        if (
          iti != null &&
          iti.fnNode != null &&
          fnFirstParamIsThis(iti.fnNode) &&
          asyncRetTypesMatch(caller, iti) &&
          (nArgs + 1) == countFnParams(iti.fnNode)
        ) {
          return iti;
        }
      }
    }
  }
  return null;
}

function collectTailAwaitEdgesInStmt(
  prog: AstNode,
  asyncFns: AsyncFnInfo?,
  caller: AsyncFnInfo,
  scope: LamScopeVar?,
  stmt: AstNode?,
  inTry: i32,
  hasDefer: bool,
  depth: i32
): void {
  if (stmt == null || depth > MAX_ASYNC_TAIL_DEPTH) return;
  let k = stmt.kind;
  if (k == NodeKind.Block) {
    let blkHasDefer = hasDefer || hasDeferStmt(stmt);
    let blkScope = scope;
    let ch = stmt.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Let || ch.kind == NodeKind.Signal || ch.kind == NodeKind.Derived) {
        let lTy: AstNode? = ch.typeNode;
        if (lTy == null && ch.right != null) {
          lTy = inferAsyncLamExprType(prog, asyncFns, blkScope, ch.right, ch.line, ch.col, 0);
        }
        if (ch.nameLen > 0) {
          blkScope = pushLamScope(blkScope, ch.namePtr, ch.nameLen, lTy);
        }
      } else {
        collectTailAwaitEdgesInStmt(prog, asyncFns, caller, blkScope, ch, inTry, blkHasDefer, depth + 1);
      }
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.Return) {
    if (
      inTry == 0 &&
      !hasDefer &&
      stmt.left != null &&
      stmt.left.kind == NodeKind.Await &&
      stmt.left.left != null &&
      stmt.left.left.kind == NodeKind.Call
    ) {
      let target = resolveTailCallTargetForScan(prog, asyncFns, caller, scope, stmt.left.left);
      if (target != null) {
        addAsyncTailEdge(caller, target);
      }
    }
    return;
  }
  if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
    collectTailAwaitEdgesInStmt(prog, asyncFns, caller, scope, stmt.right, inTry, hasDefer, depth + 1);
    collectTailAwaitEdgesInStmt(prog, asyncFns, caller, scope, stmt.extra, inTry, hasDefer, depth + 1);
    return;
  }
  if (k == NodeKind.While) {
    collectTailAwaitEdgesInStmt(prog, asyncFns, caller, scope, stmt.right, inTry, hasDefer, depth + 1);
    return;
  }
  if (k == NodeKind.For) {
    let fScope = scope;
    let init = stmt.extra;
    if (init != null && init.kind == NodeKind.Let && init.nameLen > 0) {
      let iTy = init.typeNode if init.typeNode != null else inferAsyncLamExprType(prog, asyncFns, fScope, init.right, init.line, init.col, 0);
      fScope = pushLamScope(fScope, init.namePtr, init.nameLen, iTy);
    }
    collectTailAwaitEdgesInStmt(prog, asyncFns, caller, fScope, stmt.firstChild, inTry, hasDefer, depth + 1);
    return;
  }
  if (k == NodeKind.ForIn) {
    let fScope = scope;
    if (stmt.op == 1) {
      let bc = stmt.firstChild;
      while (bc != null) {
        if (bc.nameLen > 0) fScope = pushLamScope(fScope, bc.namePtr, bc.nameLen, null);
        bc = bc.next;
      }
    } else if (stmt.nameLen > 0) {
      fScope = pushLamScope(fScope, stmt.namePtr, stmt.nameLen, null);
    }
    collectTailAwaitEdgesInStmt(prog, asyncFns, caller, fScope, stmt.right, inTry, hasDefer, depth + 1);
    return;
  }
  if (k == NodeKind.Match) {
    let arm = stmt.firstChild;
    while (arm != null) {
      let aScope = scope;
      if (arm.extLen > 0) aScope = pushLamScope(aScope, arm.extPtr, arm.extLen, null);
      if (arm.op != 3) {
        let bc = arm.firstChild;
        while (bc != null) {
          if (bc.kind == NodeKind.Ident && bc.nameLen > 0) {
            aScope = pushLamScope(aScope, bc.namePtr, bc.nameLen, null);
          }
          bc = bc.next;
        }
      }
      collectTailAwaitEdgesInStmt(prog, asyncFns, caller, aScope, arm.right, inTry, hasDefer, depth + 1);
      arm = arm.next;
    }
    return;
  }
  if (k == NodeKind.Try) {
    collectTailAwaitEdgesInStmt(prog, asyncFns, caller, scope, stmt.left, inTry + 1, hasDefer, depth + 1);
    let cScope = scope;
    if (stmt.nameLen > 0) cScope = pushLamScope(cScope, stmt.namePtr, stmt.nameLen, null);
    collectTailAwaitEdgesInStmt(prog, asyncFns, caller, cScope, stmt.right, inTry, hasDefer, depth + 1);
    return;
  }
  if (k == NodeKind.SyncStmt) {
    collectTailAwaitEdgesInStmt(prog, asyncFns, caller, scope, stmt.right, inTry, true, depth + 1);
    return;
  }
}

function collectAllTailAwaitEdges(prog: AstNode, head: AsyncFnInfo?): void {
  let cur = head;
  while (cur != null) {
    let fn = cur.fnNode;
    if (fn != null && fn.right != null) {
      let fnScope: LamScopeVar? = null;
      let p = fn.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param && p.nameLen > 0) {
          let pTy = p.typeNode if p.typeNode != null else makeType("i32" as usize, 3, p.line, p.col);
          fnScope = pushLamScope(fnScope, p.namePtr, p.nameLen, pTy);
        }
        p = p.next;
      }
      collectTailAwaitEdgesInStmt(prog, head, cur, fnScope, fn.right, 0, false, 0);
    }
    cur = cur.next;
  }
}

function hasSelfTailEdge(info: AsyncFnInfo): bool {
  let e = info.tailEdges;
  while (e != null) {
    if (e.target == info) return true;
    e = e.next;
  }
  return false;
}

function tarjanStrongConnect(v: AsyncFnInfo, st: AsyncSccState, depth: i32): void {
  if (depth > MAX_ASYNC_TAIL_DEPTH) {
    v.sccIndex = st.nextIndex;
    v.sccLow = st.nextIndex;
    st.nextIndex += 1;
    v.sccId = st.nextSccId;
    st.nextSccId += 1;
    v.sccSize = 1;
    v.sccHasCycle = hasSelfTailEdge(v);
    return;
  }
  v.sccIndex = st.nextIndex;
  v.sccLow = st.nextIndex;
  st.nextIndex += 1;
  st.stack = AsyncSccStackNode { info: v, next: st.stack };
  v.onStack = true;

  let e = v.tailEdges;
  while (e != null) {
    let w = e.target;
    if (w.sccIndex < 0) {
      tarjanStrongConnect(w, st, depth + 1);
      if (w.sccLow < v.sccLow) v.sccLow = w.sccLow;
    } else if (w.onStack) {
      if (w.sccIndex < v.sccLow) v.sccLow = w.sccIndex;
    }
    e = e.next;
  }

  if (v.sccLow == v.sccIndex) {
    let id = st.nextSccId;
    st.nextSccId += 1;
    let members: AsyncSccStackNode? = null;
    let sz = 0;
    while (st.stack != null) {
      let top = st.stack;
      if (top == null) break;
      st.stack = top.next;
      let w = top.info;
      w.onStack = false;
      w.sccId = id;
      members = AsyncSccStackNode { info: w, next: members };
      sz += 1;
      if (w == v) break;
    }
    let m = members;
    while (m != null) {
      m.info.sccSize = sz;
      m.info.sccHasCycle = sz > 1 || hasSelfTailEdge(m.info);
      m = m.next;
    }
  }
}

function computeAsyncTailSccs(head: AsyncFnInfo?): void {
  let st = AsyncSccState { nextIndex: 0, nextSccId: 0, stack: null };
  let cur = head;
  while (cur != null) {
    if (cur.sccIndex < 0) {
      tarjanStrongConnect(cur, st, 0);
    }
    cur = cur.next;
  }
}

export function lowerAsyncFunctions(prog: AstNode): void {
  // Pass 1: collect all `async function` declarations in the program
  let list = AsyncLamList { head: null, tail: null, nextLamId: 0 };
  let lastOrig: AstNode? = null;
  let cur = prog.firstChild;
  while (cur != null) {
    lastOrig = cur;
    if (cur.kind == NodeKind.Fn && (cur.op & DECL_FLAG_ASYNC) != 0 && cur.right != null) {
      let futName = makeFutureStructName(cur.namePtr, cur.nameLen);
      let isVoid = cur.extra == null || isElabVoidTypeNode(cur.extra);
      let info = newAsyncFnInfo(
        cur.namePtr,
        cur.nameLen,
        futName.data as usize,
        futName.len as i32,
        cur.extra,
        isVoid,
        cur
      );
      let lt = list.tail;
      if (lt != null) lt.next = info;
      else list.head = info;
      list.tail = info;
    }
    cur = cur.next;
  }

  // Pass 1.5: lift async lambdas (marked with `async` or containing `await`) into synthesized `async function`s
  cur = prog.firstChild;
  while (cur != null) {
    let isStop = cur == lastOrig;
    if (cur.kind == NodeKind.Fn && cur.right != null && !(cur.extLen > 0 && cur.left != null)) {
      let fnScope: LamScopeVar? = null;
      let p = cur.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param && p.nameLen > 0) {
          fnScope = pushLamScope(fnScope, p.namePtr, p.nameLen, p.typeNode);
        }
        p = p.next;
      }
      lowerAsyncLambdasInNode(prog, list, fnScope, cur.right, cur.fileId);
    } else if (cur.kind == NodeKind.GlobalLet && cur.right != null) {
      lowerAsyncLambdasInNode(prog, list, null, cur.right, cur.fileId);
    } else if (cur.kind == NodeKind.ExprStmt && cur.left != null) {
      lowerAsyncLambdasInNode(prog, list, null, cur.left, cur.fileId);
    }
    if (isStop) break;
    cur = cur.next;
  }

  if (list.head == null) return;

  // Pass 1.75: detect tail-position `return await` cycles (self & mutual recursion)
  collectAllTailAwaitEdges(prog, list.head);
  computeAsyncTailSccs(list.head);

  // Pass 2: lower each `async function` (or mutual tail-transfer SCC) into its zero-heap Future state machine
  let nextGroupId = 0;
  cur = prog.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    if (cur.kind == NodeKind.Fn && (cur.op & DECL_FLAG_ASYNC) != 0 && cur.right != null) {
      let info = findAsyncFnInfo(list.head, cur.namePtr, cur.nameLen);
      if (info != null && !info.lowered) {
        if (info.sccHasCycle && info.sccSize > 1) {
          lowerTailGroup(prog, list.head, info.sccId, nextGroupId);
          nextGroupId += 1;
        } else {
          lowerOneAsyncFn(prog, list.head, cur, info);
        }
      }
    }
    cur = nxt;
  }
}
