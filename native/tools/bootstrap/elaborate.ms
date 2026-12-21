// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal Stage-0 elaboration pass: struct method hoisting and record-literal default merging.
import { s0Alloc, sliceEq } from "./arena";
import { TK_EQ } from "./lexer";
import {
  AstNode,
  NK_CALL,
  NK_CAST,
  NK_CLASS,
  NK_ENUM,
  NK_FIELD,
  NK_FN,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_INDEX,
  NK_INT,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CONTINUE,
  NK_ASSIGN,
  NK_IF,
  NK_IMPL,
  NK_EXPR_STMT,
  NK_MEMBER,
  NK_WHILE,
  NK_FOR,
  NK_FOR_IN,
  NK_THROW,
  NK_TRY,
  NK_UNARY,
  NK_LET,
  NK_NEWTYPE,
  NK_NEW_EXPR,
  NK_DELETE_STMT,
  NK_DEFER,
  NK_TERNARY,
  NK_PARAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STRUCT,
  NK_SYM_BLOCK,
  NK_TYPE_NAMED,
  appendChild,
  newNode,
} from "./ast";

function findProp(listParentPtr: usize, namePtr: usize, nameLen: i32): usize {
  let cur = changetype<AstNode>(listParentPtr).firstChild;
  while (cur != 0) {
    let p = changetype<AstNode>(cur);
    if ((p.kind == NK_PROP || p.kind == NK_FIELD) && sliceEq(p.namePtr, p.nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = p.next;
  }
  return 0;
}

function cloneProp(srcPtr: usize): usize {
  let src = changetype<AstNode>(srcPtr);
  let dstPtr = newNode(NK_PROP, src.line, src.col);
  let dst = changetype<AstNode>(dstPtr);
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.typeNode = src.typeNode;
  dst.right = src.right;
  return dstPtr;
}

export function deepMergeProps(dstParentPtr: usize, srcParentPtr: usize): void {
  if (srcParentPtr == 0 || dstParentPtr == 0) return;
  let cur = changetype<AstNode>(srcParentPtr).firstChild;
  while (cur != 0) {
    let sProp = changetype<AstNode>(cur);
    if (sProp.kind == NK_PROP || sProp.kind == NK_FIELD) {
      let existingPtr = findProp(dstParentPtr, sProp.namePtr, sProp.nameLen);
      if (existingPtr == 0) {
        appendChild(dstParentPtr, cloneProp(cur));
      } else {
        let existing = changetype<AstNode>(existingPtr);
        if (existing.typeNode == 0 && sProp.typeNode != 0) {
          existing.typeNode = sProp.typeNode;
        }
        if (
          existing.right != 0 &&
          sProp.right != 0 &&
          changetype<AstNode>(existing.right).kind == NK_RECORD_LIT &&
          changetype<AstNode>(sProp.right).kind == NK_RECORD_LIT
        ) {
          deepMergeProps(existing.right, sProp.right);
        } else if (existing.right == 0 && sProp.right != 0) {
          existing.right = sProp.right;
        }
      }
    } else if (sProp.kind == NK_SYM_BLOCK) {
      let blkPtr = newNode(NK_SYM_BLOCK, sProp.line, sProp.col);
      let blk = changetype<AstNode>(blkPtr);
      blk.namePtr = sProp.namePtr;
      blk.nameLen = sProp.nameLen;
      blk.firstChild = sProp.firstChild;
      appendChild(dstParentPtr, blkPtr);
    }
    cur = sProp.next;
  }
}

function joinMethodName(clsPtr: usize, clsLen: i32, mPtr: usize, mLen: i32, outLenPtr: usize): usize {
  let total = clsLen + 1 + mLen;
  let buf = s0Alloc(total + 1);
  let i = 0;
  while (i < clsLen) {
    store<u8>(buf + (i as usize), load<u8>(clsPtr + (i as usize)));
    i += 1;
  }
  store<u8>(buf + (clsLen as usize), 95); // '_'
  i = 0;
  while (i < mLen) {
    store<u8>(buf + ((clsLen + 1 + i) as usize), load<u8>(mPtr + (i as usize)));
    i += 1;
  }
  store<u8>(buf + (total as usize), 0);
  store<i32>(outLenPtr, total);
  return buf;
}

function isThisName(ptr: usize, len: i32): bool {
  return len == 4 && load<u8>(ptr) == 116 && load<u8>(ptr + 1) == 104 && load<u8>(ptr + 2) == 105 && load<u8>(ptr + 3) == 115;
}

function isSelfName(ptr: usize, len: i32): bool {
  return len == 4 && load<u8>(ptr) == 115 && load<u8>(ptr + 1) == 101 && load<u8>(ptr + 2) == 108 && load<u8>(ptr + 3) == 102;
}

function bodyUsesThis(nodePtr: usize): bool {
  if (nodePtr == 0) return false;
  let n = changetype<AstNode>(nodePtr);
  if (n.kind == NK_IDENT && isThisName(n.namePtr, n.nameLen)) return true;
  if (bodyUsesThis(n.left)) return true;
  if (bodyUsesThis(n.right)) return true;
  if (bodyUsesThis(n.extra)) return true;
  let c = n.firstChild;
  while (c != 0) {
    if (bodyUsesThis(c)) return true;
    c = changetype<AstNode>(c).next;
  }
  return false;
}

function maybePrependThisParam(fnPtr: usize, tyNodePtr: usize): void {
  let fnNode = changetype<AstNode>(fnPtr);
  if (fnNode.firstChild != 0) {
    let p0 = changetype<AstNode>(fnNode.firstChild);
    if (isThisName(p0.namePtr, p0.nameLen) || isSelfName(p0.namePtr, p0.nameLen)) return;
  }
  if (!bodyUsesThis(fnNode.right)) return;
  let pPtr = newNode(NK_PARAM, fnNode.line, fnNode.col);
  let p = changetype<AstNode>(pPtr);
  let nm = s0Alloc(5);
  store<u8>(nm, 116); store<u8>(nm + 1, 104); store<u8>(nm + 2, 105); store<u8>(nm + 3, 115); store<u8>(nm + 4, 0);
  changetype<AstNode>(pPtr).namePtr = nm;
  p.nameLen = 4;
  p.typeNode = tyNodePtr;
  p.next = fnNode.firstChild;
  fnNode.firstChild = pPtr;
}

function isNewName(ptr: usize, len: i32): bool {
  return len == 3 && load<u8>(ptr) == 110 && load<u8>(ptr + 1) == 101 && load<u8>(ptr + 2) == 119;
}

function wrapAutoAllocConstructor(fnPtr: usize, declPtr: usize, tyNodePtr: usize): void {
  let fnNode = changetype<AstNode>(fnPtr);
  let decl = changetype<AstNode>(declPtr);
  if (fnNode.right == 0) return;
  let ln = fnNode.line;
  let cl = fnNode.col;

  let szIdent = newNode(NK_IDENT, ln, cl);
  let szNm = s0Alloc(7);
  store<u8>(szNm, 115); store<u8>(szNm + 1, 105); store<u8>(szNm + 2, 122);
  store<u8>(szNm + 3, 101); store<u8>(szNm + 4, 111); store<u8>(szNm + 5, 102); store<u8>(szNm + 6, 0);
  changetype<AstNode>(szIdent).namePtr = szNm;
  changetype<AstNode>(szIdent).nameLen = 6;

  let tyArg = newNode(NK_IDENT, ln, cl);
  changetype<AstNode>(tyArg).namePtr = decl.namePtr;
  changetype<AstNode>(tyArg).nameLen = decl.nameLen;

  let szCall = newNode(NK_CALL, ln, cl);
  changetype<AstNode>(szCall).left = szIdent;
  appendChild(szCall, tyArg);

  let alIdent = newNode(NK_IDENT, ln, cl);
  let alNm = s0Alloc(6);
  store<u8>(alNm, 97); store<u8>(alNm + 1, 108); store<u8>(alNm + 2, 108);
  store<u8>(alNm + 3, 111); store<u8>(alNm + 4, 99); store<u8>(alNm + 5, 0);
  changetype<AstNode>(alIdent).namePtr = alNm;
  changetype<AstNode>(alIdent).nameLen = 5;

  let alCall = newNode(NK_CALL, ln, cl);
  changetype<AstNode>(alCall).left = alIdent;
  appendChild(alCall, szCall);

  let castNode = newNode(NK_CAST, ln, cl);
  changetype<AstNode>(castNode).left = alCall;
  changetype<AstNode>(castNode).typeNode = tyNodePtr;

  let thisNm = s0Alloc(5);
  store<u8>(thisNm, 116); store<u8>(thisNm + 1, 104); store<u8>(thisNm + 2, 105);
  store<u8>(thisNm + 3, 115); store<u8>(thisNm + 4, 0);

  let letNode = newNode(NK_LET, ln, cl);
  changetype<AstNode>(letNode).namePtr = thisNm;
  changetype<AstNode>(letNode).nameLen = 4;
  changetype<AstNode>(letNode).typeNode = tyNodePtr;
  changetype<AstNode>(letNode).right = castNode;

  let body = changetype<AstNode>(fnNode.right);
  changetype<AstNode>(letNode).next = body.firstChild;
  body.firstChild = letNode;

  let retIdent = newNode(NK_IDENT, ln, cl);
  changetype<AstNode>(retIdent).namePtr = thisNm;
  changetype<AstNode>(retIdent).nameLen = 4;
  let retNode = newNode(NK_RETURN, ln, cl);
  changetype<AstNode>(retNode).left = retIdent;
  appendChild(fnNode.right, retNode);
}

function prependThisParam(fnPtr: usize, tyNodePtr: usize): void {
  let fnNode = changetype<AstNode>(fnPtr);
  if (fnNode.firstChild != 0) {
    let p0 = changetype<AstNode>(fnNode.firstChild);
    if (isThisName(p0.namePtr, p0.nameLen) || isSelfName(p0.namePtr, p0.nameLen)) return;
  }
  let pPtr = newNode(NK_PARAM, fnNode.line, fnNode.col);
  let p = changetype<AstNode>(pPtr);
  let nm = s0Alloc(5);
  store<u8>(nm, 116); store<u8>(nm + 1, 104); store<u8>(nm + 2, 105); store<u8>(nm + 3, 115); store<u8>(nm + 4, 0);
  changetype<AstNode>(pPtr).namePtr = nm;
  p.nameLen = 4;
  p.typeNode = tyNodePtr;
  p.next = fnNode.firstChild;
  fnNode.firstChild = pPtr;
}

function isConstructorName(ptr: usize, len: i32): bool {
  return len == 11 &&
    load<u8>(ptr) == 99 && load<u8>(ptr + 1) == 111 && load<u8>(ptr + 2) == 110 &&
    load<u8>(ptr + 3) == 115 && load<u8>(ptr + 4) == 116 && load<u8>(ptr + 5) == 114 &&
    load<u8>(ptr + 6) == 117 && load<u8>(ptr + 7) == 99 && load<u8>(ptr + 8) == 116 &&
    load<u8>(ptr + 9) == 111 && load<u8>(ptr + 10) == 114;
}

function isDestructorName(ptr: usize, len: i32): bool {
  return len == 10 &&
    load<u8>(ptr) == 100 && load<u8>(ptr + 1) == 101 && load<u8>(ptr + 2) == 115 &&
    load<u8>(ptr + 3) == 116 && load<u8>(ptr + 4) == 114 && load<u8>(ptr + 5) == 117 &&
    load<u8>(ptr + 6) == 99 && load<u8>(ptr + 7) == 116 && load<u8>(ptr + 8) == 111 &&
    load<u8>(ptr + 9) == 114;
}

export function hoistMethods(progPtr: usize, declPtr: usize): void {
  let decl = changetype<AstNode>(declPtr);
  let lenOut = s0Alloc(4);
  let prev: usize = 0;
  let cur = decl.firstChild;
  while (cur != 0) {
    let ch = changetype<AstNode>(cur);
    let next = ch.next;
    if (ch.kind == NK_FN) {
      if (prev == 0) decl.firstChild = next;
      else changetype<AstNode>(prev).next = next;
      ch.next = 0;
      let tyPtr = newNode(NK_TYPE_NAMED, decl.line, decl.col);
      let ty = changetype<AstNode>(tyPtr);
      ty.namePtr = decl.namePtr;
      ty.nameLen = decl.nameLen;
      if ((ch.op & 16) != 0) {
        // Explicit `static` method: never prepend `this`.
      } else if (isConstructorName(ch.namePtr, ch.nameLen) || isDestructorName(ch.namePtr, ch.nameLen)) {
        prependThisParam(cur, tyPtr);
        ch.extra = 0;
      } else if (isNewName(ch.namePtr, ch.nameLen) && bodyUsesThis(ch.right)) {
        wrapAutoAllocConstructor(cur, declPtr, tyPtr);
      } else {
        maybePrependThisParam(cur, tyPtr);
      }
      let mPtr = joinMethodName(decl.namePtr, decl.nameLen, ch.namePtr, ch.nameLen, lenOut);
      ch.namePtr = mPtr;
      ch.nameLen = load<i32>(lenOut);
      appendChild(progPtr, cur);
    } else {
      prev = cur;
    }
    cur = next;
  }
}

function lowerSimpleEnum(progPtr: usize, enumPtr: usize): void {
  let en = changetype<AstNode>(enumPtr);
  en.kind = NK_NEWTYPE;
  let tyPtr = newNode(NK_TYPE_NAMED, en.line, en.col);
  let i32Nm = s0Alloc(4);
  store<u8>(i32Nm, 105); store<u8>(i32Nm + 1, 51); store<u8>(i32Nm + 2, 50); store<u8>(i32Nm + 3, 0);
  changetype<AstNode>(tyPtr).namePtr = i32Nm;
  changetype<AstNode>(tyPtr).nameLen = 3;
  en.typeNode = tyPtr;

  let lenOut = s0Alloc(4);
  let nextTag: i32 = 0;
  let ch = en.firstChild;
  while (ch != 0) {
    let vn = changetype<AstNode>(ch);
    let tagVal: i32 = nextTag;
    if (vn.right != 0) {
      let vr = changetype<AstNode>(vn.right);
      if (vr.kind == NK_UNARY && vr.left != 0) tagVal = -changetype<AstNode>(vr.left).intVal;
      else tagVal = vr.intVal;
    }
    nextTag = tagVal + 1;
    let qNamePtr = joinMethodName(en.namePtr, en.nameLen, vn.namePtr, vn.nameLen, lenOut);
    let gPtr = newNode(NK_GLOBAL_LET, vn.line, vn.col);
    let g = changetype<AstNode>(gPtr);
    g.namePtr = qNamePtr;
    g.nameLen = load<i32>(lenOut);
    let gTy = newNode(NK_TYPE_NAMED, vn.line, vn.col);
    changetype<AstNode>(gTy).namePtr = en.namePtr;
    changetype<AstNode>(gTy).nameLen = en.nameLen;
    g.typeNode = gTy;
    let valNode = newNode(NK_INT, vn.line, vn.col);
    changetype<AstNode>(valNode).intVal = tagVal;
    g.right = valNode;
    appendChild(progPtr, gPtr);
    ch = vn.next;
  }
  en.firstChild = 0;
}


// -----------------------------------------------------------------------------
// Stage-0 `throws` / `throw` / `try` / `catch` lowering (error-return semantics)
// -----------------------------------------------------------------------------
@reference
struct S0ErrSpec {
  namePtr: usize;
  nameLen: i32;
  next: usize;
}

@reference
struct S0ThrowFn {
  fnPtr: usize;
  retPtr: usize;
  retLen: i32;
  isVoid: i32;
  next: usize;
}

@reference
struct S0Hoist {
  head: usize;
  tail: usize;
}

let s0ProgPtr: usize = 0;
let s0ErrSpecs: usize = 0;
let s0ThrowFns: usize = 0;
let s0TryCount: i32 = 0;
let s0CurThrowFn: usize = 0;

function s0MakeStr(b0: i32, b1: i32, b2: i32, b3: i32, b4: i32, len: i32): usize {
  let buf = s0Alloc(len + 1);
  if (len > 0) store<u8>(buf, b0 as u8);
  if (len > 1) store<u8>(buf + 1, b1 as u8);
  if (len > 2) store<u8>(buf + 2, b2 as u8);
  if (len > 3) store<u8>(buf + 3, b3 as u8);
  if (len > 4) store<u8>(buf + 4, b4 as u8);
  store<u8>(buf + (len as usize), 0);
  return buf;
}

function s0IsVoid(tyPtr: usize): bool {
  if (tyPtr == 0) return true;
  let t = changetype<AstNode>(tyPtr);
  return t.nameLen == 4 && load<u8>(t.namePtr) == 118 && load<u8>(t.namePtr + 1) == 111 && load<u8>(t.namePtr + 2) == 105 && load<u8>(t.namePtr + 3) == 100;
}

function s0MakeIdent(ptr: usize, len: i32, line: i32, col: i32): usize {
  let p = newNode(NK_IDENT, line, col);
  changetype<AstNode>(p).namePtr = ptr;
  changetype<AstNode>(p).nameLen = len;
  return p;
}

function s0MakeType(ptr: usize, len: i32, line: i32, col: i32): usize {
  let p = newNode(NK_TYPE_NAMED, line, col);
  changetype<AstNode>(p).namePtr = ptr;
  changetype<AstNode>(p).nameLen = len;
  return p;
}

function s0MakeMember(base: usize, namePtr: usize, nameLen: i32, line: i32, col: i32): usize {
  let p = newNode(NK_MEMBER, line, col);
  changetype<AstNode>(p).left = base;
  changetype<AstNode>(p).namePtr = namePtr;
  changetype<AstNode>(p).nameLen = nameLen;
  return p;
}

function s0MakeProp(namePtr: usize, nameLen: i32, val: usize, line: i32, col: i32): usize {
  let p = newNode(NK_PROP, line, col);
  changetype<AstNode>(p).namePtr = namePtr;
  changetype<AstNode>(p).nameLen = nameLen;
  changetype<AstNode>(p).right = val;
  return p;
}

function s0MakeErrLit(stPtr: usize, stLen: i32, isErr: i32, valExpr: usize, errExpr: usize, line: i32, col: i32): usize {
  let rec = newNode(NK_RECORD_LIT, line, col);
  changetype<AstNode>(rec).left = s0MakeIdent(stPtr, stLen, line, col);
  let bNode = newNode(NK_BOOL, line, col);
  changetype<AstNode>(bNode).intVal = isErr;
  appendChild(rec, s0MakeProp(s0MakeStr(105, 115, 69, 114, 114, 5), 5, bNode, line, col)); // "isErr"
  if (valExpr != 0) appendChild(rec, s0MakeProp(s0MakeStr(118, 97, 108, 117, 101, 5), 5, valExpr, line, col)); // "value"
  if (errExpr != 0) appendChild(rec, s0MakeProp(s0MakeStr(101, 114, 114, 111, 114, 5), 5, errExpr, line, col)); // "error"
  return rec;
}

function s0FreshName(outLen: usize): usize {
  let buf = s0Alloc(16);
  store<u8>(buf, 95); store<u8>(buf + 1, 95); store<u8>(buf + 2, 116); store<u8>(buf + 3, 114); store<u8>(buf + 4, 121);
  let n = s0TryCount;
  s0TryCount += 1;
  let pos = 5;
  if (n == 0) { store<u8>(buf + 5, 48); pos = 6; }
  else {
    let tmp = s0Alloc(12);
    let k = 0;
    while (n > 0) { store<u8>(tmp + (k as usize), (48 + (n % 10)) as u8); n = n / 10; k += 1; }
    while (k > 0) { k -= 1; store<u8>(buf + (pos as usize), load<u8>(tmp + (k as usize))); pos += 1; }
  }
  store<u8>(buf + (pos as usize), 0);
  store<i32>(outLen, pos);
  return buf;
}

function s0EnsureErrStruct(retTy: usize, errTy: usize, line: i32, col: i32, outLen: usize): usize {
  let rPtr = (s0MakeStr(118, 111, 105, 100, 0, 4) if s0IsVoid(retTy) else changetype<AstNode>(retTy).namePtr);
  let rLen = (4 if s0IsVoid(retTy) else changetype<AstNode>(retTy).nameLen);
  let ePtr = changetype<AstNode>(errTy).namePtr;
  let eLen = changetype<AstNode>(errTy).nameLen;
  let total = 10 + rLen + 2 + eLen; // "__ErrRet__" + r + "__" + e
  let buf = s0Alloc(total + 1);
  store<u8>(buf, 95); store<u8>(buf + 1, 95); store<u8>(buf + 2, 69); store<u8>(buf + 3, 114); store<u8>(buf + 4, 114);
  store<u8>(buf + 5, 82); store<u8>(buf + 6, 101); store<u8>(buf + 7, 116); store<u8>(buf + 8, 95); store<u8>(buf + 9, 95);
  let pos = 10;
  for (let i = 0; i < rLen; i++) { store<u8>(buf + (pos as usize), load<u8>(rPtr + (i as usize))); pos += 1; }
  store<u8>(buf + (pos as usize), 95); pos += 1;
  store<u8>(buf + (pos as usize), 95); pos += 1;
  for (let j = 0; j < eLen; j++) { store<u8>(buf + (pos as usize), load<u8>(ePtr + (j as usize))); pos += 1; }
  store<u8>(buf + (pos as usize), 0);
  store<i32>(outLen, total);

  let sc = s0ErrSpecs;
  while (sc != 0) {
    let sp = changetype<S0ErrSpec>(sc);
    if (sliceEq(sp.namePtr, sp.nameLen, buf, total)) return buf;
    sc = sp.next;
  }
  let spPtr = s0Alloc(sizeof(S0ErrSpec));
  let sp = changetype<S0ErrSpec>(spPtr);
  sp.namePtr = buf; sp.nameLen = total; sp.next = s0ErrSpecs;
  s0ErrSpecs = spPtr;

  let cls = newNode(NK_CLASS, line, col);
  changetype<AstNode>(cls).namePtr = buf;
  changetype<AstNode>(cls).nameLen = total;
  let f0 = newNode(NK_FIELD, line, col);
  changetype<AstNode>(f0).namePtr = s0MakeStr(105, 115, 69, 114, 114, 5);
  changetype<AstNode>(f0).nameLen = 5;
  changetype<AstNode>(f0).typeNode = s0MakeType(s0MakeStr(98, 111, 111, 108, 0, 4), 4, line, col);
  appendChild(cls, f0);
  let f1 = newNode(NK_FIELD, line, col);
  changetype<AstNode>(f1).namePtr = s0MakeStr(118, 97, 108, 117, 101, 5);
  changetype<AstNode>(f1).nameLen = 5;
  let vTy = (s0MakeType(s0MakeStr(105, 51, 50, 0, 0, 3), 3, line, col) if s0IsVoid(retTy) else s0MakeType(rPtr, rLen, line, col));
  changetype<AstNode>(f1).typeNode = vTy;
  appendChild(cls, f1);
  let f2 = newNode(NK_FIELD, line, col);
  changetype<AstNode>(f2).namePtr = s0MakeStr(101, 114, 114, 111, 114, 5);
  changetype<AstNode>(f2).nameLen = 5;
  changetype<AstNode>(f2).typeNode = s0MakeType(ePtr, eLen, line, col);
  appendChild(cls, f2);
  appendChild(s0ProgPtr, cls);
  return buf;
}

function s0AppendHoist(h: S0Hoist, stmt: usize): void {
  changetype<AstNode>(stmt).next = 0;
  if (h.tail == 0) h.head = stmt;
  else changetype<AstNode>(h.tail).next = stmt;
  h.tail = stmt;
}

function s0FindThrowFnByName(namePtr: usize, nameLen: i32): usize {
  let fc = s0ThrowFns;
  while (fc != 0) {
    let info = changetype<S0ThrowFn>(fc);
    let fnN = changetype<AstNode>(info.fnPtr);
    if (sliceEq(fnN.namePtr, fnN.nameLen, namePtr, nameLen)) return fc;
    fc = info.next;
  }
  return 0;
}

function s0LowerExpr(exprPtr: usize, hoist: S0Hoist): usize {
  if (exprPtr == 0) return 0;
  let n = changetype<AstNode>(exprPtr);
  if (n.kind == NK_TRY && n.op != 3) {
    let line = n.line; let col = n.col;
    let inner = s0LowerExprNoProp(n.left, hoist);
    let lenBox = s0Alloc(4);
    let tPtr = s0FreshName(lenBox);
    let tLen = load<i32>(lenBox);
    let letNode = newNode(NK_LET, line, col);
    changetype<AstNode>(letNode).namePtr = tPtr;
    changetype<AstNode>(letNode).nameLen = tLen;
    changetype<AstNode>(letNode).right = inner;
    s0AppendHoist(hoist, letNode);

    let isErrName = s0MakeStr(105, 115, 69, 114, 114, 5);
    let valName = s0MakeStr(118, 97, 108, 117, 101, 5);
    let errName = s0MakeStr(101, 114, 114, 111, 114, 5);

    if (n.op == 0 && s0CurThrowFn != 0) {
      let info = changetype<S0ThrowFn>(s0CurThrowFn);
      let errAcc = s0MakeMember(s0MakeIdent(tPtr, tLen, line, col), errName, 5, line, col);
      let ret = newNode(NK_RETURN, line, col);
      changetype<AstNode>(ret).op = 1; // mark as error return for errdefer
      changetype<AstNode>(ret).left = s0MakeErrLit(info.retPtr, info.retLen, 1, 0, errAcc, line, col);
      let tb = newNode(NK_BLOCK, line, col);
      appendChild(tb, ret);
      let ifn = newNode(NK_IF, line, col);
      changetype<AstNode>(ifn).left = s0MakeMember(s0MakeIdent(tPtr, tLen, line, col), isErrName, 5, line, col);
      changetype<AstNode>(ifn).right = tb;
      s0AppendHoist(hoist, ifn);
      return s0MakeMember(s0MakeIdent(tPtr, tLen, line, col), valName, 5, line, col);
    }
    if (n.op == 1) {
      let cb = s0LowerStmt(n.right);
      let tb = newNode(NK_BLOCK, line, col);
      if (n.nameLen > 0) {
        let el = newNode(NK_LET, line, col);
        changetype<AstNode>(el).namePtr = n.namePtr;
        changetype<AstNode>(el).nameLen = n.nameLen;
        changetype<AstNode>(el).right = s0MakeMember(s0MakeIdent(tPtr, tLen, line, col), errName, 5, line, col);
        appendChild(tb, el);
      }
      if (cb != 0) appendChild(tb, cb);
      let ifn = newNode(NK_IF, line, col);
      changetype<AstNode>(ifn).left = s0MakeMember(s0MakeIdent(tPtr, tLen, line, col), isErrName, 5, line, col);
      changetype<AstNode>(ifn).right = tb;
      s0AppendHoist(hoist, ifn);
      return s0MakeMember(s0MakeIdent(tPtr, tLen, line, col), valName, 5, line, col);
    }
    // catch fallback (op == 2)
    let vLenBox = s0Alloc(4);
    let vPtr = s0FreshName(vLenBox);
    let vLen = load<i32>(vLenBox);
    let vl = newNode(NK_LET, line, col);
    changetype<AstNode>(vl).namePtr = vPtr;
    changetype<AstNode>(vl).nameLen = vLen;
    changetype<AstNode>(vl).right = s0MakeMember(s0MakeIdent(tPtr, tLen, line, col), valName, 5, line, col);
    s0AppendHoist(hoist, vl);
    let fb = s0LowerExpr(n.right, hoist);
    let asg = newNode(NK_ASSIGN, line, col);
    changetype<AstNode>(asg).op = TK_EQ;
    changetype<AstNode>(asg).left = s0MakeIdent(vPtr, vLen, line, col);
    changetype<AstNode>(asg).right = fb;
    let es = newNode(NK_EXPR_STMT, line, col);
    changetype<AstNode>(es).left = asg;
    let tb = newNode(NK_BLOCK, line, col);
    appendChild(tb, es);
    let ifn = newNode(NK_IF, line, col);
    changetype<AstNode>(ifn).left = s0MakeMember(s0MakeIdent(tPtr, tLen, line, col), isErrName, 5, line, col);
    changetype<AstNode>(ifn).right = tb;
    s0AppendHoist(hoist, ifn);
    return s0MakeIdent(vPtr, vLen, line, col);
  }
  return s0LowerExprChildren(exprPtr, hoist, 1);
}

function s0LowerExprNoProp(exprPtr: usize, hoist: S0Hoist): usize {
  return s0LowerExprChildren(exprPtr, hoist, 0);
}

function s0LowerExprChildren(exprPtr: usize, hoist: S0Hoist, allowProp: i32): usize {
  if (exprPtr == 0) return 0;
  let n = changetype<AstNode>(exprPtr);
  if (n.left != 0) n.left = s0LowerExpr(n.left, hoist);
  if (n.right != 0) n.right = s0LowerExpr(n.right, hoist);
  if (n.kind == NK_TERNARY && n.extra != 0) n.extra = s0LowerExpr(n.extra, hoist);
  let prev: usize = 0;
  let ch = n.firstChild;
  while (ch != 0) {
    let nxt = changetype<AstNode>(ch).next;
    changetype<AstNode>(ch).next = 0;
    let repl = s0LowerExpr(ch, hoist);
    changetype<AstNode>(repl).next = nxt;
    if (prev == 0) n.firstChild = repl;
    else changetype<AstNode>(prev).next = repl;
    prev = repl;
    ch = nxt;
  }
  // Implicit propagation of `throws` calls inside `throws` functions (settled spec!)
  if (allowProp != 0 && s0CurThrowFn != 0 && n.kind == NK_CALL && n.left != 0) {
    let cal = changetype<AstNode>(n.left);
    let isThrowCall = false;
    if (cal.kind == NK_IDENT && s0FindThrowFnByName(cal.namePtr, cal.nameLen) != 0) {
      isThrowCall = true;
    } else if (cal.kind == NK_MEMBER && cal.left != 0) {
      let rLenBox = s0Alloc(4);
      let rPtr = s0InferExprStructTy(s0ProgPtr, cal.left, rLenBox);
      if (rPtr != 0) {
        let mLenBox = s0Alloc(4);
        let mPtr = joinMethodName(rPtr, load<i32>(rLenBox), cal.namePtr, cal.nameLen, mLenBox);
        if (s0FindThrowFnByName(mPtr, load<i32>(mLenBox)) != 0) {
          isThrowCall = true;
        }
      }
    }
    if (isThrowCall) {
      let line = n.line; let col = n.col;
      let lenBox = s0Alloc(4);
      let tPtr = s0FreshName(lenBox);
      let tLen = load<i32>(lenBox);
      let letNode = newNode(NK_LET, line, col);
      changetype<AstNode>(letNode).namePtr = tPtr;
      changetype<AstNode>(letNode).nameLen = tLen;
      changetype<AstNode>(letNode).right = exprPtr;
      s0AppendHoist(hoist, letNode);

      let info = changetype<S0ThrowFn>(s0CurThrowFn);
      let isErrName = s0MakeStr(105, 115, 69, 114, 114, 5);
      let valName = s0MakeStr(118, 97, 108, 117, 101, 5);
      let errName = s0MakeStr(101, 114, 114, 111, 114, 5);
      let errAcc = s0MakeMember(s0MakeIdent(tPtr, tLen, line, col), errName, 5, line, col);
      let ret = newNode(NK_RETURN, line, col);
      changetype<AstNode>(ret).op = 1; // mark as error return for errdefer
      changetype<AstNode>(ret).left = s0MakeErrLit(info.retPtr, info.retLen, 1, 0, errAcc, line, col);
      let tb = newNode(NK_BLOCK, line, col);
      appendChild(tb, ret);
      let ifn = newNode(NK_IF, line, col);
      changetype<AstNode>(ifn).left = s0MakeMember(s0MakeIdent(tPtr, tLen, line, col), isErrName, 5, line, col);
      changetype<AstNode>(ifn).right = tb;
      s0AppendHoist(hoist, ifn);
      return s0MakeMember(s0MakeIdent(tPtr, tLen, line, col), valName, 5, line, col);
    }
  }
  return exprPtr;
}

function s0WrapHoist(h: S0Hoist, stmt: usize): usize {
  if (h.head == 0) return stmt;
  let blk = newNode(NK_BLOCK, changetype<AstNode>(stmt).line, changetype<AstNode>(stmt).col);
  s0AppendHoist(h, stmt);
  changetype<AstNode>(blk).firstChild = h.head;
  return blk;
}

function s0LowerStmt(stmtPtr: usize): usize {
  if (stmtPtr == 0) return 0;
  let n = changetype<AstNode>(stmtPtr);
  if (n.kind == NK_BLOCK) return s0LowerBlock(stmtPtr);
  let hPtr = s0Alloc(sizeof(S0Hoist));
  let h = changetype<S0Hoist>(hPtr);
  h.head = 0; h.tail = 0;
  if (n.kind == NK_THROW && s0CurThrowFn != 0) {
    let info = changetype<S0ThrowFn>(s0CurThrowFn);
    let errE = s0LowerExpr(n.left, h);
    n.kind = NK_RETURN;
    n.op = 1; // mark as error return for errdefer
    n.left = s0MakeErrLit(info.retPtr, info.retLen, 1, 0, errE, n.line, n.col);
    return s0WrapHoist(h, stmtPtr);
  }
  if (n.kind == NK_RETURN) {
    if (n.left != 0) n.left = s0LowerExpr(n.left, h);
    if (s0CurThrowFn != 0) {
      let info = changetype<S0ThrowFn>(s0CurThrowFn);
      n.left = s0MakeErrLit(info.retPtr, info.retLen, 0, n.left, 0, n.line, n.col);
    }
    return s0WrapHoist(h, stmtPtr);
  }
  if (n.kind == NK_LET) {
    if (n.right != 0) n.right = s0LowerExpr(n.right, h);
    return s0WrapHoist(h, stmtPtr);
  }
  if (n.kind == NK_EXPR_STMT) {
    if (n.left != 0) n.left = s0LowerExpr(n.left, h);
    return s0WrapHoist(h, stmtPtr);
  }
  if (n.kind == NK_IF) {
    if (n.left != 0) n.left = s0LowerExpr(n.left, h);
    if (n.right != 0) n.right = s0LowerStmt(n.right);
    if (n.extra != 0) n.extra = s0LowerStmt(n.extra);
    return s0WrapHoist(h, stmtPtr);
  }
  if (n.kind == NK_WHILE) {
    if (n.left != 0) n.left = s0LowerExpr(n.left, h);
    if (n.right != 0) n.right = s0LowerStmt(n.right);
    return s0WrapHoist(h, stmtPtr);
  }
  if (n.kind == NK_FOR) {
    if (n.extra != 0) n.extra = s0LowerStmt(n.extra);
    if (n.left != 0) n.left = s0LowerExpr(n.left, h);
    if (n.right != 0) n.right = s0LowerExpr(n.right, h);
    if (n.firstChild != 0) n.firstChild = s0LowerStmt(n.firstChild);
    return s0WrapHoist(h, stmtPtr);
  }
  if (n.kind == NK_FOR_IN) {
    if (n.left != 0) n.left = s0LowerExpr(n.left, h);
    if (n.right != 0) n.right = s0LowerStmt(n.right);
    return s0WrapHoist(h, stmtPtr);
  }
  if (n.kind == NK_DEFER) {
    if (n.left != 0) n.left = s0LowerStmt(n.left);
    return stmtPtr;
  }
  return stmtPtr;
}

function s0LowerBlock(blkPtr: usize): usize {
  let blk = changetype<AstNode>(blkPtr);
  let head: usize = 0;
  let tail: usize = 0;
  let cur = blk.firstChild;
  while (cur != 0) {
    let nxt = changetype<AstNode>(cur).next;
    changetype<AstNode>(cur).next = 0;
    let wasBlk = changetype<AstNode>(cur).kind == NK_BLOCK;
    let repl = s0LowerStmt(cur);
    if (!wasBlk && repl != 0 && changetype<AstNode>(repl).kind == NK_BLOCK) {
      let sc = changetype<AstNode>(repl).firstChild;
      while (sc != 0) {
        let sn = changetype<AstNode>(sc).next;
        changetype<AstNode>(sc).next = 0;
        if (tail == 0) head = sc; else changetype<AstNode>(tail).next = sc;
        tail = sc;
        sc = sn;
      }
    } else if (repl != 0) {
      changetype<AstNode>(repl).next = 0;
      if (tail == 0) head = repl; else changetype<AstNode>(tail).next = repl;
      tail = repl;
    }
    cur = nxt;
  }
  blk.firstChild = head;
  return blkPtr;
}

function lowerThrowsStage0(progPtr: usize): void {
  s0ProgPtr = progPtr;
  s0ErrSpecs = 0;
  s0ThrowFns = 0;
  s0TryCount = 0;
  s0CurThrowFn = 0;
  let lenBox = s0Alloc(4);
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && d.throwsType != 0) {
      let isV = (1 if s0IsVoid(d.extra) else 0);
      let stPtr = s0EnsureErrStruct(d.extra, d.throwsType, d.line, d.col, lenBox);
      let stLen = load<i32>(lenBox);
      let infoPtr = s0Alloc(sizeof(S0ThrowFn));
      let info = changetype<S0ThrowFn>(infoPtr);
      info.fnPtr = cur; info.retPtr = stPtr; info.retLen = stLen; info.isVoid = isV; info.next = s0ThrowFns;
      s0ThrowFns = infoPtr;
      d.extra = s0MakeType(stPtr, stLen, d.line, d.col);
      d.throwsType = 0;
    }
    cur = d.next;
  }
  cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && d.right != 0) {
      s0CurThrowFn = 0;
      let fc = s0ThrowFns;
      while (fc != 0) {
        if (changetype<S0ThrowFn>(fc).fnPtr == cur) { s0CurThrowFn = fc; break; }
        fc = changetype<S0ThrowFn>(fc).next;
      }
      s0CurVars = 0;
      let pc = d.firstChild;
      while (pc != 0) {
        let p = changetype<AstNode>(pc);
        if (p.typeNode != 0) {
          let pt = changetype<AstNode>(p.typeNode);
          s0PushVarTy(p.namePtr, p.nameLen, pt.namePtr, pt.nameLen);
        }
        pc = p.next;
      }
      d.right = s0LowerStmt(d.right);
      if (s0CurThrowFn != 0 && changetype<S0ThrowFn>(s0CurThrowFn).isVoid != 0) {
        let info = changetype<S0ThrowFn>(s0CurThrowFn);
        let ret = newNode(NK_RETURN, d.line, d.col);
        changetype<AstNode>(ret).left = s0MakeErrLit(info.retPtr, info.retLen, 0, 0, 0, d.line, d.col);
        appendChild(d.right, ret);
      }
      s0CurThrowFn = 0;
      s0CurVars = 0;
    }
    cur = d.next;
  }
}


// -----------------------------------------------------------------------------
// Stage-0 single-parameter monomorphizer (`struct Box<T>`, `class Vector<T>`, `fn f<T>`)
// -----------------------------------------------------------------------------
@reference
struct S0MonoSpec {
  namePtr: usize;
  nameLen: i32;
  next: usize;
}

@reference
struct S0GenDecl {
  declPtr: usize;
  next: usize;
}

@reference
struct S0GenMethod {
  specPtr: usize;
  specLen: i32;
  structDeclPtr: usize;
  methodPtr: usize;
  tpHead: usize;
  argHead: usize;
  emitted: i32;
  next: usize;
}

@reference
struct S0VarTy {
  namePtr: usize;
  nameLen: i32;
  tyPtr: usize;
  tyLen: i32;
  next: usize;
}

let s0MonoSpecs: usize = 0;
let s0MonoCount: i32 = 0;
let s0GenStructs: usize = 0;
let s0GenFns: usize = 0;
let s0GenMethods: usize = 0;
let s0CurVars: usize = 0;
let s0CurFnRetPtr: usize = 0;
let s0CurFnRetLen: i32 = 0;

function s0HasSpec(ptr: usize, len: i32): bool {
  let c = s0MonoSpecs;
  while (c != 0) {
    let sp = changetype<S0MonoSpec>(c);
    if (sliceEq(sp.namePtr, sp.nameLen, ptr, len)) return true;
    c = sp.next;
  }
  return false;
}

function s0AddSpec(ptr: usize, len: i32): void {
  let spPtr = s0Alloc(sizeof(S0MonoSpec));
  let sp = changetype<S0MonoSpec>(spPtr);
  sp.namePtr = ptr; sp.nameLen = len; sp.next = s0MonoSpecs;
  s0MonoSpecs = spPtr;
  s0MonoCount += 1;
}

// Recursive mangled length for a type node (handles nested `Vector<Pair<i32, i32>>`, `ptr<u8>`, etc.)
function s0MangleTypeLen(tyPtr: usize, depth: i32): i32 {
  if (tyPtr == 0 || depth > 16) return 0;
  let t = changetype<AstNode>(tyPtr);
  let total = t.nameLen;
  let ch = t.firstChild;
  while (ch != 0) {
    total += 2 + s0MangleTypeLen(ch, depth + 1);
    ch = changetype<AstNode>(ch).next;
  }
  return total;
}

function s0MangleTypeWrite(tyPtr: usize, buf: usize, pos: i32, depth: i32): i32 {
  if (tyPtr == 0 || depth > 16) return pos;
  let t = changetype<AstNode>(tyPtr);
  for (let i = 0; i < t.nameLen; i++) {
    store<u8>(buf + (pos as usize), load<u8>(t.namePtr + (i as usize)));
    pos += 1;
  }
  let ch = t.firstChild;
  while (ch != 0) {
    store<u8>(buf + (pos as usize), 95); pos += 1;
    store<u8>(buf + (pos as usize), 95); pos += 1;
    pos = s0MangleTypeWrite(ch, buf, pos, depth + 1);
    ch = changetype<AstNode>(ch).next;
  }
  return pos;
}

function s0MangleSpec(basePtr: usize, baseLen: i32, argTyHead: usize, outLen: usize): usize {
  let total = baseLen;
  let cur = argTyHead;
  while (cur != 0) {
    total += 2 + s0MangleTypeLen(cur, 0);
    cur = changetype<AstNode>(cur).next;
  }
  let buf = s0Alloc(total + 1);
  let pos = 0;
  for (let i = 0; i < baseLen; i++) { store<u8>(buf + (pos as usize), load<u8>(basePtr + (i as usize))); pos += 1; }
  cur = argTyHead;
  while (cur != 0) {
    store<u8>(buf + (pos as usize), 95); pos += 1;
    store<u8>(buf + (pos as usize), 95); pos += 1;
    pos = s0MangleTypeWrite(cur, buf, pos, 0);
    cur = changetype<AstNode>(cur).next;
  }
  store<u8>(buf + (pos as usize), 0);
  store<i32>(outLen, total);
  return buf;
}

function s0HoistGenericDecls(progPtr: usize): void {
  s0GenStructs = 0;
  s0GenFns = 0;
  let c = changetype<AstNode>(progPtr).firstChild;
  while (c != 0) {
    let d = changetype<AstNode>(c);
    if ((d.kind == NK_STRUCT || d.kind == NK_CLASS) && d.left != 0) {
      let gp = s0Alloc(sizeof(S0GenDecl));
      changetype<S0GenDecl>(gp).declPtr = c;
      changetype<S0GenDecl>(gp).next = s0GenStructs;
      s0GenStructs = gp;
    } else if (d.kind == NK_FN && d.left != 0) {
      let gp = s0Alloc(sizeof(S0GenDecl));
      changetype<S0GenDecl>(gp).declPtr = c;
      changetype<S0GenDecl>(gp).next = s0GenFns;
      s0GenFns = gp;
    }
    c = d.next;
  }
}

function s0FindGenList(head: usize, namePtr: usize, nameLen: i32): usize {
  let c = head;
  while (c != 0) {
    let dp = changetype<S0GenDecl>(c).declPtr;
    let d = changetype<AstNode>(dp);
    if (sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) return dp;
    c = changetype<S0GenDecl>(c).next;
  }
  return 0;
}

function s0PushVarTy(namePtr: usize, nameLen: i32, tyPtr: usize, tyLen: i32): void {
  if (nameLen <= 0 || tyLen <= 0) return;
  let vp = s0Alloc(sizeof(S0VarTy));
  let v = changetype<S0VarTy>(vp);
  v.namePtr = namePtr; v.nameLen = nameLen;
  v.tyPtr = tyPtr; v.tyLen = tyLen;
  v.next = s0CurVars;
  s0CurVars = vp;
}

function s0FindVarTy(namePtr: usize, nameLen: i32): usize {
  let c = s0CurVars;
  while (c != 0) {
    let v = changetype<S0VarTy>(c);
    if (sliceEq(v.namePtr, v.nameLen, namePtr, nameLen)) return c;
    c = v.next;
  }
  return 0;
}

function s0FindStructDecl(progPtr: usize, namePtr: usize, nameLen: i32): usize {
  let c = changetype<AstNode>(progPtr).firstChild;
  while (c != 0) {
    let d = changetype<AstNode>(c);
    if ((d.kind == NK_STRUCT || d.kind == NK_CLASS) && d.left == 0 && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) return c;
    c = d.next;
  }
  return 0;
}

function s0InferFieldTy(progPtr: usize, stNamePtr: usize, stNameLen: i32, fieldPtr: usize, fieldLen: i32, outLen: usize): usize {
  let stDecl = s0FindStructDecl(progPtr, stNamePtr, stNameLen);
  if (stDecl == 0) return 0;
  let ch = changetype<AstNode>(stDecl).firstChild;
  while (ch != 0) {
    let f = changetype<AstNode>(ch);
    if ((f.kind == NK_FIELD || f.kind == NK_PROP) && f.typeNode != 0 && sliceEq(f.namePtr, f.nameLen, fieldPtr, fieldLen)) {
      let tn = changetype<AstNode>(f.typeNode);
      if (tn.nameLen == 3 && load<u8>(tn.namePtr) == 112 && load<u8>(tn.namePtr + 1) == 116 && load<u8>(tn.namePtr + 2) == 114 && tn.firstChild != 0) {
        let inner = changetype<AstNode>(tn.firstChild);
        store<i32>(outLen, inner.nameLen);
        return inner.namePtr;
      }
      store<i32>(outLen, tn.nameLen);
      return tn.namePtr;
    }
    ch = f.next;
  }
  return 0;
}

function s0FindFnRetTy(progPtr: usize, namePtr: usize, nameLen: i32, outLen: usize): usize {
  let c = changetype<AstNode>(progPtr).firstChild;
  while (c != 0) {
    let d = changetype<AstNode>(c);
    if (d.kind == NK_FN && d.left == 0 && d.extra != 0 && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) {
      let rt = changetype<AstNode>(d.extra);
      if (rt.firstChild != 0) {
        return s0MangleSpec(rt.namePtr, rt.nameLen, rt.firstChild, outLen);
      }
      store<i32>(outLen, rt.nameLen);
      return rt.namePtr;
    }
    c = d.next;
  }
  return 0;
}

function s0InferExprStructTy(progPtr: usize, exprPtr: usize, outLen: usize): usize {
  if (exprPtr == 0) return 0;
  let n = changetype<AstNode>(exprPtr);
  if (n.kind == NK_IDENT) {
    let vp = s0FindVarTy(n.namePtr, n.nameLen);
    if (vp != 0) {
      let v = changetype<S0VarTy>(vp);
      store<i32>(outLen, v.tyLen);
      return v.tyPtr;
    }
    return 0;
  }
  if (n.kind == NK_CALL && n.left != 0) {
    let cal = changetype<AstNode>(n.left);
    if (cal.kind == NK_IDENT) {
      return s0FindFnRetTy(progPtr, cal.namePtr, cal.nameLen, outLen);
    }
    if (cal.kind == NK_MEMBER && cal.left != 0) {
      let rLen = s0Alloc(4);
      let rPtr = s0InferExprStructTy(progPtr, cal.left, rLen);
      if (rPtr == 0 && changetype<AstNode>(cal.left).kind == NK_IDENT) {
        let bt = changetype<AstNode>(cal.left);
        if (s0FindStructDecl(progPtr, bt.namePtr, bt.nameLen) != 0) {
          rPtr = bt.namePtr;
          store<i32>(rLen, bt.nameLen);
        }
      }
      if (rPtr != 0) {
        let mLenOut = s0Alloc(4);
        let mPtr = joinMethodName(rPtr, load<i32>(rLen), cal.namePtr, cal.nameLen, mLenOut);
        return s0FindFnRetTy(progPtr, mPtr, load<i32>(mLenOut), outLen);
      }
    }
    return 0;
  }
  if (n.kind == NK_MEMBER && n.left != 0) {
    let bLenBox = s0Alloc(4);
    let bPtr = s0InferExprStructTy(progPtr, n.left, bLenBox);
    if (bPtr != 0) return s0InferFieldTy(progPtr, bPtr, load<i32>(bLenBox), n.namePtr, n.nameLen, outLen);
    return 0;
  }
  if (n.kind == NK_INDEX && n.left != 0) {
    return s0InferExprStructTy(progPtr, n.left, outLen);
  }
  if (n.kind == NK_NEW_EXPR && n.typeNode != 0) {
    let tn = changetype<AstNode>(n.typeNode);
    store<i32>(outLen, tn.nameLen);
    return tn.namePtr;
  }
  if (n.kind == NK_RECORD_LIT && n.left != 0 && changetype<AstNode>(n.left).kind == NK_IDENT) {
    let id = changetype<AstNode>(n.left);
    store<i32>(outLen, id.nameLen);
    return id.namePtr;
  }
  if (n.kind == NK_CAST && n.typeNode != 0) {
    let tn = changetype<AstNode>(n.typeNode);
    store<i32>(outLen, tn.nameLen);
    return tn.namePtr;
  }
  return 0;
}

function s0HoistSingleMethod(progPtr: usize, declPtr: usize, methodPtr: usize): void {
  let decl = changetype<AstNode>(declPtr);
  let ch = changetype<AstNode>(methodPtr);
  let lenOut = s0Alloc(4);
  ch.next = 0;
  let tyPtr = newNode(NK_TYPE_NAMED, decl.line, decl.col);
  let ty = changetype<AstNode>(tyPtr);
  ty.namePtr = decl.namePtr;
  ty.nameLen = decl.nameLen;
  if ((ch.op & 16) != 0) {
    // Explicit static method
  } else if (isConstructorName(ch.namePtr, ch.nameLen) || isDestructorName(ch.namePtr, ch.nameLen)) {
    prependThisParam(methodPtr, tyPtr);
    ch.extra = 0;
  } else if (isNewName(ch.namePtr, ch.nameLen) && bodyUsesThis(ch.right)) {
    wrapAutoAllocConstructor(methodPtr, declPtr, tyPtr);
  } else {
    maybePrependThisParam(methodPtr, tyPtr);
  }
  let mPtr = joinMethodName(decl.namePtr, decl.nameLen, ch.namePtr, ch.nameLen, lenOut);
  ch.namePtr = mPtr;
  ch.nameLen = load<i32>(lenOut);
  appendChild(progPtr, methodPtr);
}

function s0EnsureMethod(progPtr: usize, specPtr: usize, specLen: i32, mNamePtr: usize, mNameLen: i32): void {
  let c = s0GenMethods;
  while (c != 0) {
    let gm = changetype<S0GenMethod>(c);
    if (gm.emitted == 0 && sliceEq(gm.specPtr, gm.specLen, specPtr, specLen)) {
      let mn = changetype<AstNode>(gm.methodPtr);
      if (mn.left == 0 && sliceEq(mn.namePtr, mn.nameLen, mNamePtr, mNameLen)) {
        gm.emitted = 1;
        let cloned = s0CloneSubst(gm.methodPtr, gm.tpHead, gm.argHead, 0);
        s0HoistSingleMethod(progPtr, gm.structDeclPtr, cloned);
        s0MonoCount += 1;
        return;
      }
    }
    c = gm.next;
  }
}

function s0FindBinding(tpHead: usize, argHead: usize, namePtr: usize, nameLen: i32): usize {
  let tp = tpHead;
  let arg = argHead;
  while (tp != 0 && arg != 0) {
    let tn = changetype<AstNode>(tp);
    if (sliceEq(tn.namePtr, tn.nameLen, namePtr, nameLen)) return arg;
    tp = tn.next;
    arg = changetype<AstNode>(arg).next;
  }
  return 0;
}

function s0CloneSubst(nodePtr: usize, tpHead: usize, argHead: usize, depth: i32): usize {
  if (nodePtr == 0 || depth > 96) return 0;
  let src = changetype<AstNode>(nodePtr);
  if (src.kind == NK_TYPE_NAMED && src.firstChild == 0 && tpHead != 0) {
    let bound = s0FindBinding(tpHead, argHead, src.namePtr, src.nameLen);
    if (bound != 0) return s0CloneSubst(bound, 0, 0, depth + 1);
  }
  let dstPtr = newNode(src.kind, src.line, src.col);
  let dst = changetype<AstNode>(dstPtr);
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.intVal64 = src.intVal64;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.extPtr = src.extPtr;
  dst.extLen = src.extLen;
  dst.typeNode = s0CloneSubst(src.typeNode, tpHead, argHead, depth + 1);
  dst.throwsType = s0CloneSubst(src.throwsType, tpHead, argHead, depth + 1);
  dst.left = s0CloneSubst(src.left, tpHead, argHead, depth + 1);
  dst.right = s0CloneSubst(src.right, tpHead, argHead, depth + 1);
  dst.extra = s0CloneSubst(src.extra, tpHead, argHead, depth + 1);
  let ch = src.firstChild;
  while (ch != 0) {
    appendChild(dstPtr, s0CloneSubst(ch, tpHead, argHead, depth + 1));
    ch = changetype<AstNode>(ch).next;
  }
  // Substitute `sizeof(T)` -> `sizeof(Arg)` (handling `ptr<...>` -> `usize` and nested generics -> mangled name)
  if (dst.kind == NK_CALL && dst.left != 0 && dst.firstChild != 0 && tpHead != 0) {
    let cl = changetype<AstNode>(dst.left);
    let a0 = changetype<AstNode>(dst.firstChild);
    if (cl.kind == NK_IDENT && cl.nameLen == 6 && load<u8>(cl.namePtr) == 115 && load<u8>(cl.namePtr + 5) == 102) {
      if (a0.kind == NK_IDENT) {
        let bound = s0FindBinding(tpHead, argHead, a0.namePtr, a0.nameLen);
        if (bound != 0) {
          let bn = changetype<AstNode>(bound);
          if (bn.nameLen == 3 && load<u8>(bn.namePtr) == 112 && load<u8>(bn.namePtr + 1) == 116 && load<u8>(bn.namePtr + 2) == 114) {
            let uPtr = s0Alloc(6);
            store<u8>(uPtr, 117); store<u8>(uPtr + 1, 115); store<u8>(uPtr + 2, 105);
            store<u8>(uPtr + 3, 122); store<u8>(uPtr + 4, 101); store<u8>(uPtr + 5, 0);
            a0.namePtr = uPtr;
            a0.nameLen = 5;
          } else if (bn.firstChild != 0) {
            let lenOut = s0Alloc(4);
            a0.namePtr = s0MangleSpec(bn.namePtr, bn.nameLen, bn.firstChild, lenOut);
            a0.nameLen = load<i32>(lenOut);
          } else {
            a0.namePtr = bn.namePtr;
            a0.nameLen = bn.nameLen;
          }
        }
      } else if (a0.kind == NK_TYPE_NAMED && a0.firstChild != 0) {
        let lenOut = s0Alloc(4);
        a0.namePtr = s0MangleSpec(a0.namePtr, a0.nameLen, a0.firstChild, lenOut);
        a0.nameLen = load<i32>(lenOut);
        a0.firstChild = 0;
        a0.kind = NK_IDENT;
      }
    }
  }
  return dstPtr;
}

function s0FindGen(progPtr: usize, kA: i32, kB: i32, namePtr: usize, nameLen: i32): usize {
  let _p = progPtr;
  if (kA == NK_FN) return s0FindGenList(s0GenFns, namePtr, nameLen);
  let _b = kB;
  return s0FindGenList(s0GenStructs, namePtr, nameLen);
}

function s0SpecStruct(progPtr: usize, genPtr: usize, argTyHead: usize, outLen: usize): usize {
  let g = changetype<AstNode>(genPtr);
  let specPtr = s0MangleSpec(g.namePtr, g.nameLen, argTyHead, outLen);
  let specLen = load<i32>(outLen);
  if (!s0HasSpec(specPtr, specLen)) {
    s0AddSpec(specPtr, specLen);
    // Clone only the type args list without siblings for binding
    let clonedArgsHead: usize = 0;
    let clonedArgsTail: usize = 0;
    let tp = g.left;
    let arg = argTyHead;
    while (tp != 0 && arg != 0) {
      let ac = s0CloneSubst(arg, 0, 0, 0);
      changetype<AstNode>(ac).next = 0;
      if (clonedArgsTail == 0) clonedArgsHead = ac;
      else changetype<AstNode>(clonedArgsTail).next = ac;
      clonedArgsTail = ac;
      tp = changetype<AstNode>(tp).next;
      arg = changetype<AstNode>(arg).next;
    }
    // Emit struct shell with fields only; stash method templates for lazy specialization!
    let shellPtr = newNode(g.kind, g.line, g.col);
    let shell = changetype<AstNode>(shellPtr);
    shell.op = g.op;
    shell.intVal = g.intVal;
    shell.namePtr = specPtr;
    shell.nameLen = specLen;
    shell.extra = s0CloneSubst(g.extra, g.left, clonedArgsHead, 0);
    shell.typeNode = s0CloneSubst(g.typeNode, g.left, clonedArgsHead, 0);
    let ch = g.firstChild;
    while (ch != 0) {
      let cn = changetype<AstNode>(ch);
      if (cn.kind == NK_FN) {
        let gmPtr = s0Alloc(sizeof(S0GenMethod));
        let gm = changetype<S0GenMethod>(gmPtr);
        gm.specPtr = specPtr;
        gm.specLen = specLen;
        gm.structDeclPtr = shellPtr;
        gm.methodPtr = ch;
        gm.tpHead = g.left;
        gm.argHead = clonedArgsHead;
        gm.emitted = 0;
        gm.next = s0GenMethods;
        s0GenMethods = gmPtr;
      } else {
        appendChild(shellPtr, s0CloneSubst(ch, g.left, clonedArgsHead, 0));
      }
      ch = cn.next;
    }
    appendChild(progPtr, shellPtr);
  }
  return specPtr;
}

function s0SpecFn(progPtr: usize, genPtr: usize, argTyHead: usize, outLen: usize): usize {
  let g = changetype<AstNode>(genPtr);
  let specPtr = s0MangleSpec(g.namePtr, g.nameLen, argTyHead, outLen);
  let specLen = load<i32>(outLen);
  if (!s0HasSpec(specPtr, specLen)) {
    s0AddSpec(specPtr, specLen);
    let cloned = s0CloneSubst(genPtr, g.left, argTyHead, 0);
    let cn = changetype<AstNode>(cloned);
    cn.left = 0; cn.next = 0; cn.namePtr = specPtr; cn.nameLen = specLen;
    appendChild(progPtr, cloned);
  }
  return specPtr;
}

function s0IsOptionRetPrefix(ptr: usize, len: i32): bool {
  return len > 8 &&
    load<u8>(ptr) == 79 && load<u8>(ptr + 1) == 112 && load<u8>(ptr + 2) == 116 &&
    load<u8>(ptr + 3) == 105 && load<u8>(ptr + 4) == 111 && load<u8>(ptr + 5) == 110 &&
    load<u8>(ptr + 6) == 95 && load<u8>(ptr + 7) == 95;
}

function s0VisitMono(progPtr: usize, nodePtr: usize, depth: i32): void {
  if (nodePtr == 0 || depth > 96) return;
  let n = changetype<AstNode>(nodePtr);
  let lenBox = s0Alloc(4);
  if (n.kind == NK_TYPE_NAMED && n.firstChild != 0) {
    // Visit nested type args first so `Vector<Pair<i32, i32>>` specializes `Pair__i32__i32` before `Vector__Pair__i32__i32`
    let tc = n.firstChild;
    while (tc != 0) { s0VisitMono(progPtr, tc, depth + 1); tc = changetype<AstNode>(tc).next; }
    let gs = s0FindGen(progPtr, NK_STRUCT, NK_CLASS, n.namePtr, n.nameLen);
    if (gs != 0) {
      let sp = s0SpecStruct(progPtr, gs, n.firstChild, lenBox);
      n.namePtr = sp; n.nameLen = load<i32>(lenBox); n.firstChild = 0;
    }
  } else if (n.kind == NK_RECORD_LIT && n.left != 0 && n.extra != 0) {
    let tc = n.extra;
    while (tc != 0) { s0VisitMono(progPtr, tc, depth + 1); tc = changetype<AstNode>(tc).next; }
    let id = changetype<AstNode>(n.left);
    if (id.kind == NK_IDENT) {
      let gs = s0FindGen(progPtr, NK_STRUCT, NK_CLASS, id.namePtr, id.nameLen);
      if (gs != 0) {
        let sp = s0SpecStruct(progPtr, gs, n.extra, lenBox);
        id.namePtr = sp; id.nameLen = load<i32>(lenBox); n.extra = 0;
      }
    }
  } else if (n.kind == NK_NEW_EXPR && n.typeNode != 0) {
    s0VisitMono(progPtr, n.typeNode, depth + 1);
    let tn = changetype<AstNode>(n.typeNode);
    let cStr = s0MakeStr(99, 111, 110, 115, 116, 5);
    let ctorBuf = s0Alloc(12);
    store<u8>(ctorBuf, 99); store<u8>(ctorBuf + 1, 111); store<u8>(ctorBuf + 2, 110);
    store<u8>(ctorBuf + 3, 115); store<u8>(ctorBuf + 4, 116); store<u8>(ctorBuf + 5, 114);
    store<u8>(ctorBuf + 6, 117); store<u8>(ctorBuf + 7, 99); store<u8>(ctorBuf + 8, 116);
    store<u8>(ctorBuf + 9, 111); store<u8>(ctorBuf + 10, 114); store<u8>(ctorBuf + 11, 0);
    s0EnsureMethod(progPtr, tn.namePtr, tn.nameLen, ctorBuf, 11);
    let _cs = cStr;
  } else if (n.kind == NK_DELETE_STMT && n.left != 0) {
    let dtLen = s0Alloc(4);
    let dtPtr = s0InferExprStructTy(progPtr, n.left, dtLen);
    if (dtPtr != 0) {
      let dBuf = s0Alloc(11);
      store<u8>(dBuf, 100); store<u8>(dBuf + 1, 101); store<u8>(dBuf + 2, 115);
      store<u8>(dBuf + 3, 116); store<u8>(dBuf + 4, 114); store<u8>(dBuf + 5, 117);
      store<u8>(dBuf + 6, 99); store<u8>(dBuf + 7, 116); store<u8>(dBuf + 8, 111);
      store<u8>(dBuf + 9, 114); store<u8>(dBuf + 10, 0);
      s0EnsureMethod(progPtr, dtPtr, load<i32>(dtLen), dBuf, 10);
    }
  } else if (n.kind == NK_LET) {
    if (n.typeNode != 0) s0VisitMono(progPtr, n.typeNode, depth + 1);
    if (n.right != 0) s0VisitMono(progPtr, n.right, depth + 1);
    if (n.typeNode != 0) {
      let tn = changetype<AstNode>(n.typeNode);
      s0PushVarTy(n.namePtr, n.nameLen, tn.namePtr, tn.nameLen);
    } else if (n.right != 0) {
      let rLen = s0Alloc(4);
      let rPtr = s0InferExprStructTy(progPtr, n.right, rLen);
      if (rPtr != 0) s0PushVarTy(n.namePtr, n.nameLen, rPtr, load<i32>(rLen));
    }
    return;
  } else if (n.kind == NK_CALL && n.left != 0) {
    let cl = changetype<AstNode>(n.left);
    if (cl.kind == NK_IDENT && n.extra != 0) {
      let tc = n.extra;
      while (tc != 0) { s0VisitMono(progPtr, tc, depth + 1); tc = changetype<AstNode>(tc).next; }
      let gf = s0FindGen(progPtr, NK_FN, NK_FN, cl.namePtr, cl.nameLen);
      if (gf != 0) {
        let sp = s0SpecFn(progPtr, gf, n.extra, lenBox);
        cl.namePtr = sp; cl.nameLen = load<i32>(lenBox); n.extra = 0;
      }
    } else if (cl.kind == NK_IDENT && n.extra == 0 && s0CurFnRetPtr != 0 && s0IsOptionRetPrefix(s0CurFnRetPtr, s0CurFnRetLen)) {
      // Infer `none()` / `some(x)` inside functions returning `Option__<T>`
      let isNone = cl.nameLen == 4 && load<u8>(cl.namePtr) == 110 && load<u8>(cl.namePtr + 1) == 111 && load<u8>(cl.namePtr + 2) == 110 && load<u8>(cl.namePtr + 3) == 101;
      let isSome = cl.nameLen == 4 && load<u8>(cl.namePtr) == 115 && load<u8>(cl.namePtr + 1) == 111 && load<u8>(cl.namePtr + 2) == 109 && load<u8>(cl.namePtr + 3) == 101;
      if (isNone || isSome) {
        let gf = s0FindGen(progPtr, NK_FN, NK_FN, cl.namePtr, cl.nameLen);
        if (gf != 0) {
          let argTy = newNode(NK_TYPE_NAMED, n.line, n.col);
          changetype<AstNode>(argTy).namePtr = s0CurFnRetPtr + 8;
          changetype<AstNode>(argTy).nameLen = s0CurFnRetLen - 8;
          let sp = s0SpecFn(progPtr, gf, argTy, lenBox);
          cl.namePtr = sp; cl.nameLen = load<i32>(lenBox);
        }
      }
    } else if (cl.kind == NK_MEMBER && cl.left != 0) {
      if (cl.extra != 0) {
        let tc = cl.extra;
        while (tc != 0) { s0VisitMono(progPtr, tc, depth + 1); tc = changetype<AstNode>(tc).next; }
        let bt = changetype<AstNode>(cl.left);
        if (bt.kind == NK_IDENT) {
          let gs = s0FindGen(progPtr, NK_STRUCT, NK_CLASS, bt.namePtr, bt.nameLen);
          if (gs != 0) {
            let sp = s0SpecStruct(progPtr, gs, cl.extra, lenBox);
            bt.namePtr = sp; bt.nameLen = load<i32>(lenBox); cl.extra = 0;
          }
        }
      }
      // Lazily specialize method if receiver is a specialized generic struct (static or instance)
      let bt2 = changetype<AstNode>(cl.left);
      if (bt2.kind == NK_IDENT && s0FindStructDecl(progPtr, bt2.namePtr, bt2.nameLen) != 0) {
        s0EnsureMethod(progPtr, bt2.namePtr, bt2.nameLen, cl.namePtr, cl.nameLen);
      } else {
        let rLen = s0Alloc(4);
        let rPtr = s0InferExprStructTy(progPtr, cl.left, rLen);
        if (rPtr != 0) s0EnsureMethod(progPtr, rPtr, load<i32>(rLen), cl.namePtr, cl.nameLen);
      }
    }
  }
  if (n.kind != NK_FN && n.kind != NK_STRUCT && n.kind != NK_CLASS) s0VisitMono(progPtr, n.left, depth + 1);
  s0VisitMono(progPtr, n.typeNode, depth + 1);
  s0VisitMono(progPtr, n.throwsType, depth + 1);
  s0VisitMono(progPtr, n.right, depth + 1);
  s0VisitMono(progPtr, n.extra, depth + 1);
  let savedVars: usize = s0CurVars;
  if ((n.kind == NK_STRUCT || n.kind == NK_CLASS) && n.left == 0 && n.namePtr != 0) {
    let thisNm = s0Alloc(5);
    store<u8>(thisNm, 116); store<u8>(thisNm + 1, 104); store<u8>(thisNm + 2, 105);
    store<u8>(thisNm + 3, 115); store<u8>(thisNm + 4, 0);
    s0PushVarTy(thisNm, 4, n.namePtr, n.nameLen);
  }
  let ch = n.firstChild;
  while (ch != 0) {
    s0VisitMono(progPtr, ch, depth + 1);
    ch = changetype<AstNode>(ch).next;
  }
  if ((n.kind == NK_STRUCT || n.kind == NK_CLASS) && n.left == 0 && n.namePtr != 0) {
    s0CurVars = savedVars;
  }
}

function monomorphStage0(progPtr: usize): void {
  s0MonoSpecs = 0;
  s0MonoCount = 0;
  s0GenMethods = 0;
  s0HoistGenericDecls(progPtr);
  let prev = -1;
  let rounds = 0;
  while (prev != s0MonoCount && rounds < 16) {
    prev = s0MonoCount;
    rounds += 1;
    let c = changetype<AstNode>(progPtr).firstChild;
    while (c != 0) {
      let d = changetype<AstNode>(c);
      if (!((d.kind == NK_FN || d.kind == NK_STRUCT || d.kind == NK_CLASS) && d.left != 0)) {
        if (d.kind == NK_FN) {
          s0CurVars = 0;
          s0CurFnRetPtr = 0;
          s0CurFnRetLen = 0;
          // Specialize return type first so `s0CurFnRetPtr` holds `Option__i32`, etc.
          if (d.extra != 0) {
            s0VisitMono(progPtr, d.extra, 0);
            let rt = changetype<AstNode>(d.extra);
            s0CurFnRetPtr = rt.namePtr;
            s0CurFnRetLen = rt.nameLen;
          }
          // Register param types so `this.push(...)` and `p.get(...)` lazily specialize methods!
          let pc = d.firstChild;
          while (pc != 0) {
            let p = changetype<AstNode>(pc);
            if (p.typeNode != 0) {
              s0VisitMono(progPtr, p.typeNode, 0);
              let pt = changetype<AstNode>(p.typeNode);
              s0PushVarTy(p.namePtr, p.nameLen, pt.namePtr, pt.nameLen);
            }
            pc = p.next;
          }
          s0VisitMono(progPtr, d.throwsType, 0);
          s0VisitMono(progPtr, d.right, 0);
          s0CurVars = 0;
          s0CurFnRetPtr = 0;
          s0CurFnRetLen = 0;
        } else {
          s0VisitMono(progPtr, c, 0);
        }
      }
      c = d.next;
    }
  }
}

let s0NewCounter: i32 = 0;

function s0JoinSuffix(aPtr: usize, aLen: i32, sufPtr: usize, sufLen: i32): usize {
  let out = s0Alloc(aLen + sufLen + 1);
  for (let i = 0; i < aLen; i++) store<u8>(out + (i as usize), load<u8>(aPtr + (i as usize)));
  for (let j = 0; j < sufLen; j++) store<u8>(out + ((aLen + j) as usize), load<u8>(sufPtr + (j as usize)));
  store<u8>(out + ((aLen + sufLen) as usize), 0);
  return out;
}

function s0FindFn(progPtr: usize, namePtr: usize, nameLen: i32): usize {
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) return cur;
    cur = d.next;
  }
  return 0;
}

function s0LowerNewNode(progPtr: usize, n: AstNode): void {
  if (n.typeNode == 0) return;
  let ty = changetype<AstNode>(n.typeNode);
  let ln = n.line;
  let cl = n.col;

  let szNm = s0Alloc(7);
  store<u8>(szNm, 115); store<u8>(szNm + 1, 105); store<u8>(szNm + 2, 122);
  store<u8>(szNm + 3, 101); store<u8>(szNm + 4, 111); store<u8>(szNm + 5, 102); store<u8>(szNm + 6, 0);
  let szId = newNode(NK_IDENT, ln, cl);
  changetype<AstNode>(szId).namePtr = szNm;
  changetype<AstNode>(szId).nameLen = 6;
  let tyArg = newNode(NK_IDENT, ln, cl);
  changetype<AstNode>(tyArg).namePtr = ty.namePtr;
  changetype<AstNode>(tyArg).nameLen = ty.nameLen;
  let szCall = newNode(NK_CALL, ln, cl);
  changetype<AstNode>(szCall).left = szId;
  appendChild(szCall, tyArg);

  let allocCall = newNode(NK_CALL, ln, cl);
  let alId = newNode(NK_IDENT, ln, cl);
  if (n.extra != 0) {
    let allocTy = changetype<AstNode>(n.extra);
    let suf = s0Alloc(10);
    store<u8>(suf, 95); store<u8>(suf + 1, 97); store<u8>(suf + 2, 108); store<u8>(suf + 3, 108);
    store<u8>(suf + 4, 111); store<u8>(suf + 5, 99); store<u8>(suf + 6, 97); store<u8>(suf + 7, 116);
    store<u8>(suf + 8, 101); store<u8>(suf + 9, 0);
    changetype<AstNode>(alId).namePtr = s0JoinSuffix(allocTy.namePtr, allocTy.nameLen, suf, 9);
    changetype<AstNode>(alId).nameLen = allocTy.nameLen + 9;
  } else {
    let alNm = s0Alloc(6);
    store<u8>(alNm, 97); store<u8>(alNm + 1, 108); store<u8>(alNm + 2, 108);
    store<u8>(alNm + 3, 111); store<u8>(alNm + 4, 99); store<u8>(alNm + 5, 0);
    changetype<AstNode>(alId).namePtr = alNm;
    changetype<AstNode>(alId).nameLen = 5;
  }
  changetype<AstNode>(allocCall).left = alId;
  appendChild(allocCall, szCall);

  let tyRef = newNode(NK_TYPE_NAMED, ln, cl);
  changetype<AstNode>(tyRef).namePtr = ty.namePtr;
  changetype<AstNode>(tyRef).nameLen = ty.nameLen;

  let castNode = newNode(NK_CAST, ln, cl);
  changetype<AstNode>(castNode).left = allocCall;
  changetype<AstNode>(castNode).typeNode = tyRef;

  let cSuf = s0Alloc(13);
  store<u8>(cSuf, 95); store<u8>(cSuf + 1, 99); store<u8>(cSuf + 2, 111); store<u8>(cSuf + 3, 110);
  store<u8>(cSuf + 4, 115); store<u8>(cSuf + 5, 116); store<u8>(cSuf + 6, 114); store<u8>(cSuf + 7, 117);
  store<u8>(cSuf + 8, 99); store<u8>(cSuf + 9, 116); store<u8>(cSuf + 10, 111); store<u8>(cSuf + 11, 114);
  store<u8>(cSuf + 12, 0);
  let ctorPtr = s0JoinSuffix(ty.namePtr, ty.nameLen, cSuf, 12);
  let ctorLen = ty.nameLen + 12;

  if (s0FindFn(progPtr, ctorPtr, ctorLen) == 0) {
    n.kind = NK_CAST;
    n.left = allocCall;
    n.right = 0;
    n.extra = 0;
    n.firstChild = 0;
    n.typeNode = tyRef;
    return;
  }

  let tmpLenOut = s0Alloc(4);
  let tmpPtr = s0FreshName(tmpLenOut);
  let tmpLen = load<i32>(tmpLenOut);

  let letNode = newNode(NK_LET, ln, cl);
  changetype<AstNode>(letNode).namePtr = tmpPtr;
  changetype<AstNode>(letNode).nameLen = tmpLen;
  let tyRef2 = newNode(NK_TYPE_NAMED, ln, cl);
  changetype<AstNode>(tyRef2).namePtr = ty.namePtr;
  changetype<AstNode>(tyRef2).nameLen = ty.nameLen;
  changetype<AstNode>(letNode).typeNode = tyRef2;
  changetype<AstNode>(letNode).right = castNode;

  let ctorId = newNode(NK_IDENT, ln, cl);
  changetype<AstNode>(ctorId).namePtr = ctorPtr;
  changetype<AstNode>(ctorId).nameLen = ctorLen;
  let ctorCall = newNode(NK_CALL, ln, cl);
  changetype<AstNode>(ctorCall).left = ctorId;
  let thisArg = newNode(NK_IDENT, ln, cl);
  changetype<AstNode>(thisArg).namePtr = tmpPtr;
  changetype<AstNode>(thisArg).nameLen = tmpLen;
  appendChild(ctorCall, thisArg);
  let arg = n.firstChild;
  while (arg != 0) {
    let nxt = changetype<AstNode>(arg).next;
    changetype<AstNode>(arg).next = 0;
    appendChild(ctorCall, arg);
    arg = nxt;
  }
  let ctorStmt = newNode(NK_EXPR_STMT, ln, cl);
  changetype<AstNode>(ctorStmt).left = ctorCall;

  let resId = newNode(NK_IDENT, ln, cl);
  changetype<AstNode>(resId).namePtr = tmpPtr;
  changetype<AstNode>(resId).nameLen = tmpLen;

  let selfPtr = changetype<usize>(n);
  n.kind = NK_BLOCK;
  n.left = 0;
  n.right = 0;
  n.extra = 0;
  n.typeNode = 0;
  n.firstChild = 0;
  appendChild(selfPtr, letNode);
  appendChild(selfPtr, ctorStmt);
  appendChild(selfPtr, resId);
}

function s0FindLocalType(nodePtr: usize, namePtr: usize, nameLen: i32, depth: i32): usize {
  let p = nodePtr;
  while (p != 0 && depth < 64) {
    let n = changetype<AstNode>(p);
    if (n.kind == NK_LET && n.nameLen == nameLen && sliceEq(n.namePtr, n.nameLen, namePtr, nameLen)) {
      if (n.typeNode != 0) return n.typeNode;
      if (n.right != 0) {
        let rn = changetype<AstNode>(n.right);
        if (rn.kind == NK_CAST && rn.typeNode != 0) return rn.typeNode;
        if (rn.kind == NK_BLOCK && rn.firstChild != 0) {
          let fc = changetype<AstNode>(rn.firstChild);
          if (fc.kind == NK_LET && fc.typeNode != 0) return fc.typeNode;
        }
      }
    }
    if (n.firstChild != 0) {
      let r = s0FindLocalType(n.firstChild, namePtr, nameLen, depth + 1);
      if (r != 0) return r;
    }
    if (n.right != 0 && (n.kind == NK_FN || n.kind == NK_IF || n.kind == NK_WHILE)) {
      let r = s0FindLocalType(n.right, namePtr, nameLen, depth + 1);
      if (r != 0) return r;
    }
    p = n.next;
  }
  return 0;
}

function s0LowerDeleteNode(progPtr: usize, curFnPtr: usize, n: AstNode): void {
  if (n.left == 0) return;
  let ln = n.line;
  let cl = n.col;
  let objExpr = n.left;
  let allocTy = n.extra;
  let objTy: usize = 0;
  let oe = changetype<AstNode>(objExpr);
  if (oe.kind == NK_IDENT && curFnPtr != 0) {
    objTy = s0FindLocalType(changetype<AstNode>(curFnPtr).right, oe.namePtr, oe.nameLen, 0);
  }

  let tmpLenOut = s0Alloc(4);
  let tmpPtr = s0FreshName(tmpLenOut);
  let tmpLen = load<i32>(tmpLenOut);

  let letNode = newNode(NK_LET, ln, cl);
  changetype<AstNode>(letNode).namePtr = tmpPtr;
  changetype<AstNode>(letNode).nameLen = tmpLen;
  changetype<AstNode>(letNode).right = objExpr;

  let selfPtr = changetype<usize>(n);
  n.kind = NK_BLOCK;
  n.left = 0;
  n.right = 0;
  n.extra = 0;
  n.typeNode = 0;
  n.firstChild = 0;
  appendChild(selfPtr, letNode);

  if (objTy != 0 && changetype<AstNode>(objTy).kind == NK_TYPE_NAMED) {
    let ot = changetype<AstNode>(objTy);
    let dSuf = s0Alloc(12);
    store<u8>(dSuf, 95); store<u8>(dSuf + 1, 100); store<u8>(dSuf + 2, 101); store<u8>(dSuf + 3, 115);
    store<u8>(dSuf + 4, 116); store<u8>(dSuf + 5, 114); store<u8>(dSuf + 6, 117); store<u8>(dSuf + 7, 99);
    store<u8>(dSuf + 8, 116); store<u8>(dSuf + 9, 111); store<u8>(dSuf + 10, 114); store<u8>(dSuf + 11, 0);
    let dtorPtr = s0JoinSuffix(ot.namePtr, ot.nameLen, dSuf, 11);
    let dtorLen = ot.nameLen + 11;
    if (s0FindFn(progPtr, dtorPtr, dtorLen) != 0) {
      let dId = newNode(NK_IDENT, ln, cl);
      changetype<AstNode>(dId).namePtr = dtorPtr;
      changetype<AstNode>(dId).nameLen = dtorLen;
      let dCall = newNode(NK_CALL, ln, cl);
      changetype<AstNode>(dCall).left = dId;
      let dArg = newNode(NK_IDENT, ln, cl);
      changetype<AstNode>(dArg).namePtr = tmpPtr;
      changetype<AstNode>(dArg).nameLen = tmpLen;
      appendChild(dCall, dArg);
      let ds = newNode(NK_EXPR_STMT, ln, cl);
      changetype<AstNode>(ds).left = dCall;
      appendChild(selfPtr, ds);
    }
  }

  if (allocTy != 0 && changetype<AstNode>(allocTy).kind == NK_TYPE_NAMED) {
    let at = changetype<AstNode>(allocTy);
    let aSuf = s0Alloc(12);
    store<u8>(aSuf, 95); store<u8>(aSuf + 1, 100); store<u8>(aSuf + 2, 101); store<u8>(aSuf + 3, 97);
    store<u8>(aSuf + 4, 108); store<u8>(aSuf + 5, 108); store<u8>(aSuf + 6, 111); store<u8>(aSuf + 7, 99);
    store<u8>(aSuf + 8, 97); store<u8>(aSuf + 9, 116); store<u8>(aSuf + 10, 101); store<u8>(aSuf + 11, 0);
    let fnPtr = s0JoinSuffix(at.namePtr, at.nameLen, aSuf, 11);
    let fnLen = at.nameLen + 11;
    let fId = newNode(NK_IDENT, ln, cl);
    changetype<AstNode>(fId).namePtr = fnPtr;
    changetype<AstNode>(fId).nameLen = fnLen;
    let fCall = newNode(NK_CALL, ln, cl);
    changetype<AstNode>(fCall).left = fId;
    let tId = newNode(NK_IDENT, ln, cl);
    changetype<AstNode>(tId).namePtr = tmpPtr;
    changetype<AstNode>(tId).nameLen = tmpLen;
    let uTy = newNode(NK_TYPE_NAMED, ln, cl);
    let uPtr = s0Alloc(6);
    store<u8>(uPtr, 117); store<u8>(uPtr + 1, 115); store<u8>(uPtr + 2, 105);
    store<u8>(uPtr + 3, 122); store<u8>(uPtr + 4, 101); store<u8>(uPtr + 5, 0);
    changetype<AstNode>(uTy).namePtr = uPtr;
    changetype<AstNode>(uTy).nameLen = 5;
    let castPtr = newNode(NK_CAST, ln, cl);
    changetype<AstNode>(castPtr).left = tId;
    changetype<AstNode>(castPtr).typeNode = uTy;
    appendChild(fCall, castPtr);
    let es = newNode(NK_EXPR_STMT, ln, cl);
    changetype<AstNode>(es).left = fCall;
    appendChild(selfPtr, es);
  }
}

function s0WalkNew(progPtr: usize, curFnPtr: usize, nodePtr: usize, depth: i32): void {
  let p = nodePtr;
  while (p != 0 && depth < 160) {
    let n = changetype<AstNode>(p);
    if (n.left != 0) s0WalkNew(progPtr, curFnPtr, n.left, depth + 1);
    if (n.right != 0) s0WalkNew(progPtr, curFnPtr, n.right, depth + 1);
    if (n.firstChild != 0) s0WalkNew(progPtr, curFnPtr, n.firstChild, depth + 1);
    if (n.kind == NK_IF && n.extra != 0) s0WalkNew(progPtr, curFnPtr, n.extra, depth + 1);
    if (n.kind == NK_FOR && n.extra != 0) s0WalkNew(progPtr, curFnPtr, n.extra, depth + 1);
    if (n.kind == NK_TERNARY && n.extra != 0) s0WalkNew(progPtr, curFnPtr, n.extra, depth + 1);
    if (n.kind == NK_NEW_EXPR) s0LowerNewNode(progPtr, n);
    else if (n.kind == NK_DELETE_STMT) s0LowerDeleteNode(progPtr, curFnPtr, n);
    p = n.next;
  }
}

@reference
struct S0DeferFrame {
  bodyPtr: usize;
  isLoop: i32;
  isErrDefer: i32;
  next: usize;
}

let s0DeferRetCount: i32 = 0;

function s0DeferPushFrame(bodyPtr: usize, isLoop: i32, isErrDefer: i32, next: usize): usize {
  let frPtr = s0Alloc(sizeof(S0DeferFrame));
  let fr = changetype<S0DeferFrame>(frPtr);
  fr.bodyPtr = bodyPtr;
  fr.isLoop = isLoop;
  fr.isErrDefer = isErrDefer;
  fr.next = next;
  return frPtr;
}

function s0DeferHasAny(defers: usize, untilLoop: bool, includeErr: bool): bool {
  let df = defers;
  while (df != 0) {
    let f = changetype<S0DeferFrame>(df);
    if (f.isLoop != 0) {
      if (untilLoop) return false;
    } else if (f.bodyPtr != 0 && (f.isErrDefer == 0 || includeErr)) {
      return true;
    }
    df = f.next;
  }
  return false;
}

function s0DeferIsVoidRet(tyPtr: usize): bool {
  if (s0IsVoid(tyPtr)) return true;
  let t = changetype<AstNode>(tyPtr);
  return (
    t.nameLen == 5 &&
    load<u8>(t.namePtr) == 110 &&
    load<u8>(t.namePtr + 1) == 101 &&
    load<u8>(t.namePtr + 2) == 118 &&
    load<u8>(t.namePtr + 3) == 101 &&
    load<u8>(t.namePtr + 4) == 114
  );
}

function s0DeferEndsWithExit(stmtPtr: usize, depth: i32): bool {
  if (stmtPtr == 0 || depth > 64) return false;
  let n = changetype<AstNode>(stmtPtr);
  if (n.kind == NK_RETURN || n.kind == NK_BREAK || n.kind == NK_CONTINUE) return true;
  if (n.kind == NK_BLOCK) {
    let cur = n.firstChild;
    let last: usize = 0;
    while (cur != 0) {
      last = cur;
      cur = changetype<AstNode>(cur).next;
    }
    return s0DeferEndsWithExit(last, depth + 1);
  }
  return false;
}

function s0DeferFreshName(outLen: usize): usize {
  let buf = s0Alloc(20);
  store<u8>(buf, 95); store<u8>(buf + 1, 95); store<u8>(buf + 2, 100);
  store<u8>(buf + 3, 114); store<u8>(buf + 4, 101); store<u8>(buf + 5, 116); // "__dret"
  let n = s0DeferRetCount;
  s0DeferRetCount += 1;
  let pos = 6;
  if (n == 0) {
    store<u8>(buf + 6, 48);
    pos = 7;
  } else {
    let tmp = s0Alloc(12);
    let k = 0;
    while (n > 0) {
      store<u8>(tmp + (k as usize), (48 + (n % 10)) as u8);
      n = n / 10;
      k += 1;
    }
    while (k > 0) {
      k -= 1;
      store<u8>(buf + (pos as usize), load<u8>(tmp + (k as usize)));
      pos += 1;
    }
  }
  store<u8>(buf + (pos as usize), 0);
  store<i32>(outLen, pos);
  return buf;
}

function s0DeferLowerBranch(stmtPtr: usize, curDefers: usize, retTypeNode: usize, depth: i32): usize {
  if (stmtPtr == 0 || depth > 96) return stmtPtr;
  let n = changetype<AstNode>(stmtPtr);
  if (n.kind == NK_BLOCK) {
    s0DeferLowerBlock(stmtPtr, curDefers, retTypeNode, depth + 1);
    return stmtPtr;
  }
  if (n.kind == NK_IF) {
    n.right = s0DeferLowerBranch(n.right, curDefers, retTypeNode, depth + 1);
    n.extra = s0DeferLowerBranch(n.extra, curDefers, retTypeNode, depth + 1);
    return stmtPtr;
  }
  if (n.kind == NK_WHILE) {
    let loopDefers = s0DeferPushFrame(0, 1, 0, curDefers);
    n.right = s0DeferLowerBranch(n.right, loopDefers, retTypeNode, depth + 1);
    return stmtPtr;
  }
  if (n.kind == NK_FOR) {
    let loopDefers = s0DeferPushFrame(0, 1, 0, curDefers);
    n.firstChild = s0DeferLowerBranch(n.firstChild, loopDefers, retTypeNode, depth + 1);
    return stmtPtr;
  }
  if (n.kind == NK_FOR_IN) {
    let loopDefers = s0DeferPushFrame(0, 1, 0, curDefers);
    n.right = s0DeferLowerBranch(n.right, loopDefers, retTypeNode, depth + 1);
    return stmtPtr;
  }
  if (n.kind == NK_DEFER) {
    let wb = newNode(NK_BLOCK, n.line, n.col);
    n.next = 0;
    appendChild(wb, stmtPtr);
    s0DeferLowerBlock(wb, curDefers, retTypeNode, depth + 1);
    return wb;
  }
  if (n.kind == NK_RETURN && s0DeferHasAny(curDefers, false, n.op == 1)) {
    let wb = newNode(NK_BLOCK, n.line, n.col);
    n.next = 0;
    appendChild(wb, stmtPtr);
    s0DeferLowerBlock(wb, curDefers, retTypeNode, depth + 1);
    return wb;
  }
  if ((n.kind == NK_BREAK || n.kind == NK_CONTINUE) && s0DeferHasAny(curDefers, true, false)) {
    let wb = newNode(NK_BLOCK, n.line, n.col);
    n.next = 0;
    appendChild(wb, stmtPtr);
    s0DeferLowerBlock(wb, curDefers, retTypeNode, depth + 1);
    return wb;
  }
  return stmtPtr;
}

function s0DeferLowerBlock(blkPtr: usize, outerDefers: usize, retTypeNode: usize, depth: i32): void {
  if (blkPtr == 0 || depth > 96) return;
  let blk = changetype<AstNode>(blkPtr);
  let curDefers = outerDefers;
  let localDefers: usize = 0;
  let prev: usize = 0;
  let cur = blk.firstChild;
  let lastWasExit = false;
  while (cur != 0) {
    let n = changetype<AstNode>(cur);
    let nxt = n.next;
    if (n.kind == NK_DEFER) {
      let loweredBody = s0DeferLowerBranch(n.left, 0, retTypeNode, depth + 1);
      let isErr = (1 if n.op == 1 else 0);
      curDefers = s0DeferPushFrame(loweredBody, 0, isErr, curDefers);
      localDefers = s0DeferPushFrame(loweredBody, 0, isErr, localDefers);
      if (prev == 0) blk.firstChild = nxt;
      else changetype<AstNode>(prev).next = nxt;
      cur = nxt;
      continue;
    }
    if (n.kind == NK_RETURN) {
      lastWasExit = true;
      let isErrRet = n.op == 1;
      if (s0DeferHasAny(curDefers, false, isErrRet)) {
        if (n.left != 0) {
          if (s0DeferIsVoidRet(retTypeNode)) {
            let esPtr = newNode(NK_EXPR_STMT, n.line, n.col);
            let es = changetype<AstNode>(esPtr);
            es.left = n.left;
            es.next = cur;
            if (prev == 0) blk.firstChild = esPtr;
            else changetype<AstNode>(prev).next = esPtr;
            prev = esPtr;
            n.left = 0;
          } else {
            let lenBox = s0Alloc(4);
            let tPtr = s0DeferFreshName(lenBox);
            let tLen = load<i32>(lenBox);
            let letPtr = newNode(NK_LET, n.line, n.col);
            let ln = changetype<AstNode>(letPtr);
            ln.namePtr = tPtr;
            ln.nameLen = tLen;
            if (retTypeNode != 0 && !s0IsVoid(retTypeNode)) {
              ln.typeNode = s0CloneSubst(retTypeNode, 0, 0, 0);
            }
            ln.right = n.left;
            ln.next = cur;
            if (prev == 0) blk.firstChild = letPtr;
            else changetype<AstNode>(prev).next = letPtr;
            prev = letPtr;
            n.left = s0MakeIdent(tPtr, tLen, n.line, n.col);
          }
        }
        let df = curDefers;
        while (df != 0) {
          let f = changetype<S0DeferFrame>(df);
          if (f.isLoop == 0 && f.bodyPtr != 0 && (f.isErrDefer == 0 || isErrRet)) {
            let cloned = s0CloneSubst(f.bodyPtr, 0, 0, 0);
            changetype<AstNode>(cloned).next = cur;
            if (prev == 0) blk.firstChild = cloned;
            else changetype<AstNode>(prev).next = cloned;
            prev = cloned;
          }
          df = f.next;
        }
      }
    } else if (n.kind == NK_BREAK || n.kind == NK_CONTINUE) {
      lastWasExit = true;
      if (s0DeferHasAny(curDefers, true, false)) {
        let df = curDefers;
        while (df != 0) {
          let f = changetype<S0DeferFrame>(df);
          if (f.isLoop != 0) break;
          if (f.bodyPtr != 0 && f.isErrDefer == 0) {
            let cloned = s0CloneSubst(f.bodyPtr, 0, 0, 0);
            changetype<AstNode>(cloned).next = cur;
            if (prev == 0) blk.firstChild = cloned;
            else changetype<AstNode>(prev).next = cloned;
            prev = cloned;
          }
          df = f.next;
        }
      }
    } else if (n.kind == NK_BLOCK) {
      s0DeferLowerBlock(cur, curDefers, retTypeNode, depth + 1);
      lastWasExit = s0DeferEndsWithExit(cur, 0);
    } else if (n.kind == NK_IF) {
      n.right = s0DeferLowerBranch(n.right, curDefers, retTypeNode, depth + 1);
      n.extra = s0DeferLowerBranch(n.extra, curDefers, retTypeNode, depth + 1);
      lastWasExit = false;
    } else if (n.kind == NK_WHILE) {
      let loopDefers = s0DeferPushFrame(0, 1, 0, curDefers);
      n.right = s0DeferLowerBranch(n.right, loopDefers, retTypeNode, depth + 1);
      lastWasExit = false;
    } else if (n.kind == NK_FOR) {
      let loopDefers = s0DeferPushFrame(0, 1, 0, curDefers);
      n.firstChild = s0DeferLowerBranch(n.firstChild, loopDefers, retTypeNode, depth + 1);
      lastWasExit = false;
    } else if (n.kind == NK_FOR_IN) {
      let loopDefers = s0DeferPushFrame(0, 1, 0, curDefers);
      n.right = s0DeferLowerBranch(n.right, loopDefers, retTypeNode, depth + 1);
      lastWasExit = false;
    } else {
      lastWasExit = false;
    }
    prev = cur;
    cur = nxt;
  }
  if (!lastWasExit && localDefers != 0) {
    let df = localDefers;
    while (df != 0) {
      let f = changetype<S0DeferFrame>(df);
      if (f.isLoop == 0 && f.bodyPtr != 0 && f.isErrDefer == 0) {
        appendChild(blkPtr, s0CloneSubst(f.bodyPtr, 0, 0, 0));
      }
      df = f.next;
    }
  }
}

function lowerDeferStage0(progPtr: usize): void {
  s0DeferRetCount = 0;
  let c = changetype<AstNode>(progPtr).firstChild;
  while (c != 0) {
    let d = changetype<AstNode>(c);
    if (d.kind == NK_FN && d.right != 0) s0DeferLowerBlock(d.right, 0, d.extra, 0);
    c = d.next;
  }
}

function lowerNewExprsStage0(progPtr: usize): void {
  s0NewCounter = 0;
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && d.right != 0) s0WalkNew(progPtr, cur, d.right, 0);
    else if (d.kind == NK_GLOBAL_LET && d.right != 0) s0WalkNew(progPtr, 0, d.right, 0);
    cur = d.next;
  }
}

export function elaborateProgram(progPtr: usize): void {
  monomorphStage0(progPtr);
  let prev: usize = 0;
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    let next = decl.next;
    // Drop uninstantiated generic templates (Stage-0 has no monomorphizer)
    if ((decl.kind == NK_FN || decl.kind == NK_STRUCT || decl.kind == NK_CLASS) && decl.left != 0) {
      if (prev == 0) changetype<AstNode>(progPtr).firstChild = next;
      else changetype<AstNode>(prev).next = next;
      cur = next;
      continue;
    }
    if (decl.kind == NK_ENUM) {
      lowerSimpleEnum(progPtr, cur);
    } else if ((decl.kind == NK_STRUCT || decl.kind == NK_CLASS) && decl.left == 0) {
      hoistMethods(progPtr, cur);
    } else if (decl.kind == NK_IMPL && decl.typeNode != 0) {
      let ty = changetype<AstNode>(decl.typeNode);
      decl.namePtr = ty.namePtr;
      decl.nameLen = ty.nameLen;
      hoistMethods(progPtr, cur);
    }
    prev = cur;
    cur = next;
  }
  lowerNewExprsStage0(progPtr);
  lowerThrowsStage0(progPtr);
  lowerDeferStage0(progPtr);
}
