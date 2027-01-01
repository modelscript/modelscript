// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, sliceEq } from "./arena";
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
  NK_CLASS,
  NK_COALESCE,
  NK_COMP,
  NK_COMPTIME_IF,
  NK_DEFER,
  NK_ENTITY,
  NK_ENUM,
  NK_EXPR_STMT,
  NK_FIELD,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_FOR_IN,
  NK_FSTR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_IMPL,
  NK_INDEX,
  NK_INT,
  NK_IS,
  NK_LAMBDA,
  NK_LET,
  NK_MATCH,
  NK_MEMBER,
  NK_METACLASS,
  NK_NEWTYPE,
  NK_OPT_MEMBER,
  NK_PARAM,
  NK_PATH_INV,
  NK_PATH_REC,
  NK_PREFIX,
  NK_PROP,
  NK_QNAME,
  NK_QUERY,
  NK_RANGE,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_SLICE,
  NK_SPREAD,
  NK_STR,
  NK_STRUCT,
  NK_SYM_BLOCK,
  NK_TERNARY,
  NK_TRAIT,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
  NK_WITH,
  appendChild,
  newNode,
} from "./ast";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_IN,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_OROR,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SLASH,
  TK_STAR,
} from "./lexer";

struct EnumVariantInfo {
  namePtr: usize;
  nameLen: i32;
  enumNamePtr: usize;
  enumNameLen: i32;
  tag: i32;
  hasPayload: i32;
  isTaggedEnum: i32;
  next: usize;
}

let firstEnumVar: usize = 0;
let withTempCounter: i32 = 0;
let matchTempCounter: i32 = 0;

function findDeclByName(progPtr: usize, namePtr: usize, nameLen: i32): usize {
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (
      (d.kind == NK_METACLASS || d.kind == NK_ENTITY || d.kind == NK_STRUCT) &&
      sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)
    ) {
      return cur;
    }
    cur = d.next;
  }
  return 0;
}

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

// Deep-merges properties from `srcParentPtr` into `dstParentPtr` (dst wins on scalar/leaf, merges on nested NK_RECORD_LIT)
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
          // Clone existing record if needed, then merge src defaults underneath
          deepMergeProps(existing.right, sProp.right);
        } else if (existing.right == 0 && sProp.right != 0) {
          existing.right = sProp.right;
        }
      }
    } else if (sProp.kind == NK_SYM_BLOCK) {
      // Inherit symbolic blocks (equations, requires, rules) from base/metaclass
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

@unsafe
function isManagedLit(ptr: usize, len: i32): bool {
  return (
    len == 7 &&
    load<u8>(ptr) == 109 &&
    load<u8>(ptr + 1) == 97 &&
    load<u8>(ptr + 2) == 110 &&
    load<u8>(ptr + 3) == 97 &&
    load<u8>(ptr + 4) == 103 &&
    load<u8>(ptr + 5) == 101 &&
    load<u8>(ptr + 6) == 100
  );
}

function extractManagedSetting(entPtr: usize): void {
  let ent = changetype<AstNode>(entPtr);
  let prev: usize = 0;
  let cur = ent.firstChild;
  while (cur != 0) {
    let ch = changetype<AstNode>(cur);
    let next = ch.next;
    let handled = false;
    if (ch.kind == NK_PROP && ch.right != 0 && changetype<AstNode>(ch.right).kind == NK_BOOL) {
      let bVal = changetype<AstNode>(ch.right).intVal;
      if (isManagedLit(ch.namePtr, ch.nameLen)) {
        ent.intVal = (ent.intVal & ~6) | ( 2 if bVal != 0 else 4);
        handled = true;
      }
    }
    if (handled) {
      if (prev == 0) ent.firstChild = next;
      else changetype<AstNode>(prev).next = next;
    } else {
      prev = cur;
    }
    cur = next;
  }

  // Also check @managed annotations in ent.extra
  let annPtr = ent.extra;
  while (annPtr != 0) {
    let an = changetype<AstNode>(annPtr);
    if (isManagedLit(an.namePtr, an.nameLen)) {
      ent.intVal = (ent.intVal & ~6) | 2;
    }
    annPtr = an.next;
  }
}

function elaborateEntity(progPtr: usize, entPtr: usize, depth: i32): void {
  if (entPtr == 0 || depth > 32) return;
  let ent = changetype<AstNode>(entPtr);
  if (ent.resolvedIdx == 9999) return; // already elaborated
  ent.resolvedIdx = 9999;

  extractManagedSetting(entPtr);

  // 1. Inherit from base entity (`: Base`)
  let basePtr: usize = 0;
  if (ent.left != 0) {
    let baseRef = changetype<AstNode>(ent.left);
    basePtr = findDeclByName(progPtr, baseRef.namePtr, baseRef.nameLen);
    if (basePtr != 0) {
      elaborateEntity(progPtr, basePtr, depth + 1);
      deepMergeProps(entPtr, basePtr);
    }
  }

  // 2. Inherit from metaclass (`Model Foo { ... }`)
  let metaPtr: usize = 0;
  if (ent.typeNode != 0) {
    let metaRef = changetype<AstNode>(ent.typeNode);
    metaPtr = findDeclByName(progPtr, metaRef.namePtr, metaRef.nameLen);
    if (metaPtr != 0) {
      elaborateEntity(progPtr, metaPtr, depth + 1);
      deepMergeProps(entPtr, metaPtr);
    }
  }

  if ((ent.intVal & 6) == 0) {
    if (basePtr != 0 && (changetype<AstNode>(basePtr).intVal & 6) != 0) {
      ent.intVal = ent.intVal | (changetype<AstNode>(basePtr).intVal & 6);
    } else if (metaPtr != 0 && (changetype<AstNode>(metaPtr).intVal & 6) != 0) {
      ent.intVal = ent.intVal | (changetype<AstNode>(metaPtr).intVal & 6);
    }
  }
}

@unsafe
function joinMethodName(clsPtr: usize, clsLen: i32, mPtr: usize, mLen: i32, outLenPtr: usize): usize {
  let total = clsLen + 1 + mLen;
  let buf = alloc(total + 1);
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

@unsafe
function isThisName(ptr: usize, len: i32): bool {
  return len == 4 && load<u8>(ptr) == 116 && load<u8>(ptr + 1) == 104 && load<u8>(ptr + 2) == 105 && load<u8>(ptr + 3) == 115;
}

@unsafe
function isSelfName(ptr: usize, len: i32): bool {
  return len == 4 && load<u8>(ptr) == 115 && load<u8>(ptr + 1) == 101 && load<u8>(ptr + 2) == 108 && load<u8>(ptr + 3) == 102;
}

@unsafe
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

@unsafe
function maybePrependThisParam(fnPtr: usize, tyNodePtr: usize): void {
  let fnNode = changetype<AstNode>(fnPtr);
  if (fnNode.firstChild != 0) {
    let p0 = changetype<AstNode>(fnNode.firstChild);
    if (isThisName(p0.namePtr, p0.nameLen) || isSelfName(p0.namePtr, p0.nameLen)) return;
  }
  if (!bodyUsesThis(fnNode.right)) return;
  let pPtr = newNode(NK_PARAM, fnNode.line, fnNode.col);
  let p = changetype<AstNode>(pPtr);
  let nm = alloc(5);
  store<u8>(nm, 116); store<u8>(nm + 1, 104); store<u8>(nm + 2, 105); store<u8>(nm + 3, 115); store<u8>(nm + 4, 0);
  p.namePtr = nm;
  p.nameLen = 4;
  p.typeNode = tyNodePtr;
  p.next = fnNode.firstChild;
  fnNode.firstChild = pPtr;
}

@unsafe
export function hoistMethods(progPtr: usize, declPtr: usize): void {
  let decl = changetype<AstNode>(declPtr);
  let lenOut = alloc(4);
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
      maybePrependThisParam(cur, tyPtr);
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

@unsafe
function joinImplMethodName(
  trPtr: usize,
  trLen: i32,
  tyPtr: usize,
  tyLen: i32,
  mPtr: usize,
  mLen: i32,
  outLenPtr: usize
): usize {
  let total = trLen + 2 + tyLen + 2 + mLen;
  let buf = alloc(total + 1);
  let pos = 0;
  let i = 0;
  while (i < trLen) { store<u8>(buf + (pos as usize), load<u8>(trPtr + (i as usize))); pos += 1; i += 1; }
  store<u8>(buf + (pos as usize), 95); pos += 1;
  store<u8>(buf + (pos as usize), 95); pos += 1;
  i = 0;
  while (i < tyLen) { store<u8>(buf + (pos as usize), load<u8>(tyPtr + (i as usize))); pos += 1; i += 1; }
  store<u8>(buf + (pos as usize), 95); pos += 1;
  store<u8>(buf + (pos as usize), 95); pos += 1;
  i = 0;
  while (i < mLen) { store<u8>(buf + (pos as usize), load<u8>(mPtr + (i as usize))); pos += 1; i += 1; }
  store<u8>(buf + (pos as usize), 0);
  store<i32>(outLenPtr, total);
  return buf;
}

function hasFnByName(progPtr: usize, namePtr: usize, nameLen: i32): bool {
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) return true;
    cur = d.next;
  }
  return false;
}

function findFnByName(progPtr: usize, namePtr: usize, nameLen: i32): usize {
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) return cur;
    cur = d.next;
  }
  return 0;
}

function makeForwardWrapper(origFnPtr: usize, aliasPtr: usize, aliasLen: i32, targetPtr: usize, targetLen: i32): usize {
  let orig = changetype<AstNode>(origFnPtr);
  let wPtr = newNode(NK_FN, orig.line, orig.col);
  let w = changetype<AstNode>(wPtr);
  w.namePtr = aliasPtr;
  w.nameLen = aliasLen;
  w.op = orig.op;
  w.extra = orig.extra;

  let callPtr = newNode(NK_CALL, orig.line, orig.col);
  let calleePtr = newNode(NK_IDENT, orig.line, orig.col);
  let callee = changetype<AstNode>(calleePtr);
  callee.namePtr = targetPtr;
  callee.nameLen = targetLen;
  changetype<AstNode>(callPtr).left = calleePtr;

  let pCur = orig.firstChild;
  while (pCur != 0) {
    let p = changetype<AstNode>(pCur);
    let npPtr = newNode(NK_PARAM, p.line, p.col);
    let np = changetype<AstNode>(npPtr);
    np.namePtr = p.namePtr;
    np.nameLen = p.nameLen;
    np.typeNode = p.typeNode;
    appendChild(wPtr, npPtr);

    let argPtr = newNode(NK_IDENT, p.line, p.col);
    let arg = changetype<AstNode>(argPtr);
    arg.namePtr = p.namePtr;
    arg.nameLen = p.nameLen;
    appendChild(callPtr, argPtr);
    pCur = p.next;
  }

  let blkPtr = newNode(NK_BLOCK, orig.line, orig.col);
  let retPtr = newNode(NK_RETURN, orig.line, orig.col);
  changetype<AstNode>(retPtr).left = callPtr;
  appendChild(blkPtr, retPtr);
  w.right = blkPtr;
  return wPtr;
}

@unsafe
function lowerImplDecl(progPtr: usize, implPtr: usize): void {
  let im = changetype<AstNode>(implPtr);
  if (im.typeNode == 0) return;
  let tyNode = changetype<AstNode>(im.typeNode);
  let lenOut = alloc(4);
  let cur = im.firstChild;
  while (cur != 0) {
    let ch = changetype<AstNode>(cur);
    let next = ch.next;
    if (ch.kind == NK_FN) {
      ch.next = 0;
      maybePrependThisParam(cur, im.typeNode);
      let origNamePtr = ch.namePtr;
      let origNameLen = ch.nameLen;
      if (im.nameLen == 0) {
        let shortPtr = joinMethodName(tyNode.namePtr, tyNode.nameLen, origNamePtr, origNameLen, lenOut);
        ch.namePtr = shortPtr;
        ch.nameLen = load<i32>(lenOut);
        appendChild(progPtr, cur);
      } else {
        let mangledPtr = joinImplMethodName(
          im.namePtr,
          im.nameLen,
          tyNode.namePtr,
          tyNode.nameLen,
          origNamePtr,
          origNameLen,
          lenOut
        );
        let mangledLen = load<i32>(lenOut);
        ch.namePtr = mangledPtr;
        ch.nameLen = mangledLen;
        appendChild(progPtr, cur);

        let shortPtr = joinMethodName(tyNode.namePtr, tyNode.nameLen, origNamePtr, origNameLen, lenOut);
        let shortLen = load<i32>(lenOut);
        if (!hasFnByName(progPtr, shortPtr, shortLen)) {
          appendChild(progPtr, makeForwardWrapper(cur, shortPtr, shortLen, mangledPtr, mangledLen));
        }
      }
    }
    cur = next;
  }
  im.firstChild = 0;
}

@unsafe
function isEqOrConnectName(ptr: usize, len: i32): bool {
  if (len == 8) {
    return (
      load<u8>(ptr) == 101 && load<u8>(ptr + 1) == 113 && load<u8>(ptr + 2) == 117 &&
      load<u8>(ptr + 3) == 97 && load<u8>(ptr + 4) == 116 && load<u8>(ptr + 5) == 105 &&
      load<u8>(ptr + 6) == 111 && load<u8>(ptr + 7) == 110
    );
  }
  if (len == 7) {
    return (
      load<u8>(ptr) == 99 && load<u8>(ptr + 1) == 111 && load<u8>(ptr + 2) == 110 &&
      load<u8>(ptr + 3) == 110 && load<u8>(ptr + 4) == 101 && load<u8>(ptr + 5) == 99 &&
      load<u8>(ptr + 6) == 116
    );
  }
  return false;
}

@unsafe
function makeStrName1(c0: i32): usize {
  let b = alloc(2);
  store<u8>(b, c0 as u8);
  return b;
}

@unsafe
function makeStrName3(c0: i32, c1: i32, c2: i32): usize {
  let b = alloc(4);
  store<u8>(b, c0 as u8);
  store<u8>(b + 1, c1 as u8);
  store<u8>(b + 2, c2 as u8);
  return b;
}

@unsafe
function makeStrName4(c0: i32, c1: i32, c2: i32, c3: i32): usize {
  let b = alloc(5);
  store<u8>(b, c0 as u8);
  store<u8>(b + 1, c1 as u8);
  store<u8>(b + 2, c2 as u8);
  store<u8>(b + 3, c3 as u8);
  return b;
}

@unsafe
function makeTempName(prefix0: i32, prefix1: i32, idx: i32, lenOut: usize): usize {
  let b = alloc(16);
  store<u8>(b, 95); // '_'
  store<u8>(b + 1, prefix0 as u8);
  store<u8>(b + 2, prefix1 as u8);
  let pos = 3;
  let v = idx;
  if (v == 0) {
    store<u8>(b + (pos as usize), 48);
    pos += 1;
  } else {
    let rev = alloc(12);
    let n = 0;
    while (v > 0) {
      store<u8>(rev + (n as usize), (48 + (v % 10)) as u8);
      v = v / 10;
      n += 1;
    }
    while (n > 0) {
      n -= 1;
      store<u8>(b + (pos as usize), load<u8>(rev + (n as usize)));
      pos += 1;
    }
  }
  store<u8>(b + (pos as usize), 0);
  store<i32>(lenOut, pos);
  return b;
}

@unsafe
function evalComptimeExpr(exprPtr: usize): i32 {
  if (exprPtr == 0) return 0;
  let n = changetype<AstNode>(exprPtr);
  if (n.kind == NK_INT || n.kind == NK_BOOL) return n.intVal;
  if (n.kind == NK_STR) return 1 if n.nameLen > 0 else 0;
  if (n.kind == NK_IDENT) {
    // WASM=1, COMPTIME=1, PTR_SIZE=4
    if (n.nameLen == 4 && load<u8>(n.namePtr) == 87 && load<u8>(n.namePtr + 1) == 65 && load<u8>(n.namePtr + 2) == 83 && load<u8>(n.namePtr + 3) == 77) return 1;
    if (n.nameLen == 8 && load<u8>(n.namePtr) == 67 && load<u8>(n.namePtr + 1) == 79 && load<u8>(n.namePtr + 7) == 69) return 1;
    if (n.nameLen == 8 && load<u8>(n.namePtr) == 80 && load<u8>(n.namePtr + 1) == 84 && load<u8>(n.namePtr + 4) == 83) return 4;
    return 0;
  }
  if (n.kind == NK_UNARY) {
    let v = evalComptimeExpr(n.left);
    if (n.op == TK_BANG) return 1 if v == 0 else 0;
    if (n.op == TK_MINUS) return -v;
    return v;
  }
  if (n.kind == NK_BINARY) {
    if (n.left != 0 && n.right != 0) {
      let ln = changetype<AstNode>(n.left);
      let rn = changetype<AstNode>(n.right);
      if (ln.kind == NK_STR && rn.kind == NK_STR) {
        let eq = 1 if sliceEq(ln.namePtr, ln.nameLen, rn.namePtr, rn.nameLen) else 0;
        if (n.op == TK_EQEQ) return eq;
        if (n.op == TK_NEQ) return 1 if eq == 0 else 0;
      }
    }
    let lv = evalComptimeExpr(n.left);
    let rv = evalComptimeExpr(n.right);
    if (n.op == TK_PLUS) return lv + rv;
    if (n.op == TK_MINUS) return lv - rv;
    if (n.op == TK_STAR) return lv * rv;
    if (n.op == TK_SLASH) return (lv / rv) if rv != 0 else 0;
    if (n.op == TK_EQEQ) return 1 if lv == rv else 0;
    if (n.op == TK_NEQ) return 1 if lv != rv else 0;
    if (n.op == TK_LT) return 1 if lv < rv else 0;
    if (n.op == TK_LTE) return 1 if lv <= rv else 0;
    if (n.op == TK_GT) return 1 if lv > rv else 0;
    if (n.op == TK_GTE) return 1 if lv >= rv else 0;
    if (n.op == TK_ANDAND) return 1 if (lv != 0 && rv != 0) else 0;
    if (n.op == TK_OROR) return 1 if (lv != 0 || rv != 0) else 0;
  }
  return 0;
}

function findEnumVar(namePtr: usize, nameLen: i32): usize {
  let cur = firstEnumVar;
  while (cur != 0) {
    let ev = changetype<EnumVariantInfo>(cur);
    if (sliceEq(ev.namePtr, ev.nameLen, namePtr, nameLen)) return cur;
    cur = ev.next;
  }
  return 0;
}

@unsafe
function lowerEnumDecl(progPtr: usize, enumPtr: usize): void {
  let en = changetype<AstNode>(enumPtr);
  let hasAnyPayload = false;
  let payloadTypeNode: usize = 0;
  let ch = en.firstChild;
  while (ch != 0) {
    let vn = changetype<AstNode>(ch);
    if (vn.typeNode != 0) {
      hasAnyPayload = true;
      if (payloadTypeNode == 0) payloadTypeNode = vn.typeNode;
    }
    ch = vn.next;
  }

  let nextTag: i32 = 0;
  if (!hasAnyPayload) {
    // Lower unit enum to NEWTYPE = i32 + global constants Enum_Var and Var
    en.kind = NK_NEWTYPE;
    let tyPtr = newNode(NK_TYPE_NAMED, en.line, en.col);
    changetype<AstNode>(tyPtr).namePtr = makeStrName3(105, 51, 50); // "i32"
    changetype<AstNode>(tyPtr).nameLen = 3;
    en.typeNode = tyPtr;

    let lenOut = alloc(4);
    ch = en.firstChild;
    while (ch != 0) {
      let vn = changetype<AstNode>(ch);
      let tagVal = evalComptimeExpr(vn.right) if vn.right != 0 else nextTag;
      nextTag = tagVal + 1;

      let evPtr = alloc(48);
      let ev = changetype<EnumVariantInfo>(evPtr);
      ev.namePtr = vn.namePtr;
      ev.nameLen = vn.nameLen;
      ev.enumNamePtr = en.namePtr;
      ev.enumNameLen = en.nameLen;
      ev.tag = tagVal;
      ev.hasPayload = 0;
      ev.isTaggedEnum = 0;
      ev.next = firstEnumVar;
      firstEnumVar = evPtr;

      let qNamePtr = joinMethodName(en.namePtr, en.nameLen, vn.namePtr, vn.nameLen, lenOut);
      let qNameLen = load<i32>(lenOut);
      let gPtr = newNode(NK_GLOBAL_LET, vn.line, vn.col);
      let g = changetype<AstNode>(gPtr);
      g.namePtr = qNamePtr;
      g.nameLen = qNameLen;
      let valNode = newNode(NK_INT, vn.line, vn.col);
      changetype<AstNode>(valNode).intVal = tagVal;
      g.right = valNode;
      appendChild(progPtr, gPtr);

      ch = vn.next;
    }
    en.firstChild = 0;
    return;
  }

  // Tagged enum: lower to struct { tag: i32; val: PayloadType; } + constructor functions Enum_Variant(...)
  en.kind = NK_STRUCT;
  let tagField = newNode(NK_FIELD, en.line, en.col);
  let tf = changetype<AstNode>(tagField);
  tf.namePtr = makeStrName3(116, 97, 103); // "tag"
  tf.nameLen = 3;
  let tfTy = newNode(NK_TYPE_NAMED, en.line, en.col);
  changetype<AstNode>(tfTy).namePtr = makeStrName3(105, 51, 50); // "i32"
  changetype<AstNode>(tfTy).nameLen = 3;
  tf.typeNode = tfTy;

  let valField = newNode(NK_FIELD, en.line, en.col);
  let vf = changetype<AstNode>(valField);
  vf.namePtr = makeStrName3(118, 97, 108); // "val"
  vf.nameLen = 3;
  vf.typeNode = payloadTypeNode;

  let lenOut = alloc(4);
  ch = en.firstChild;
  en.firstChild = 0;
  appendChild(enumPtr, tagField);
  appendChild(enumPtr, valField);

  while (ch != 0) {
    let vn = changetype<AstNode>(ch);
    let nextV = vn.next;
    let tagVal = nextTag;
    nextTag = tagVal + 1;

    let evPtr = alloc(48);
    let ev = changetype<EnumVariantInfo>(evPtr);
    ev.namePtr = vn.namePtr;
    ev.nameLen = vn.nameLen;
    ev.enumNamePtr = en.namePtr;
    ev.enumNameLen = en.nameLen;
    ev.tag = tagVal;
    ev.hasPayload = 1 if vn.typeNode != 0 else 0;
    ev.isTaggedEnum = 1;
    ev.next = firstEnumVar;
    firstEnumVar = evPtr;

    // Emit constructor Enum_Variant([v: T]): EnumName
    let cNamePtr = joinMethodName(en.namePtr, en.nameLen, vn.namePtr, vn.nameLen, lenOut);
    let cNameLen = load<i32>(lenOut);
    let fnPtr = newNode(NK_FN, vn.line, vn.col);
    let fnNode = changetype<AstNode>(fnPtr);
    fnNode.namePtr = cNamePtr;
    fnNode.nameLen = cNameLen;
    fnNode.op = 0;
    let retTy = newNode(NK_TYPE_NAMED, vn.line, vn.col);
    changetype<AstNode>(retTy).namePtr = en.namePtr;
    changetype<AstNode>(retTy).nameLen = en.nameLen;
    fnNode.extra = retTy;

    let recPtr = newNode(NK_RECORD_LIT, vn.line, vn.col);
    let recTyIdent = newNode(NK_IDENT, vn.line, vn.col);
    changetype<AstNode>(recTyIdent).namePtr = en.namePtr;
    changetype<AstNode>(recTyIdent).nameLen = en.nameLen;
    changetype<AstNode>(recPtr).left = recTyIdent;

    let pTag = newNode(NK_PROP, vn.line, vn.col);
    changetype<AstNode>(pTag).namePtr = makeStrName3(116, 97, 103); // "tag"
    changetype<AstNode>(pTag).nameLen = 3;
    let pTagVal = newNode(NK_INT, vn.line, vn.col);
    changetype<AstNode>(pTagVal).intVal = tagVal;
    changetype<AstNode>(pTag).right = pTagVal;
    appendChild(recPtr, pTag);

    let pVal = newNode(NK_PROP, vn.line, vn.col);
    changetype<AstNode>(pVal).namePtr = makeStrName3(118, 97, 108); // "val"
    changetype<AstNode>(pVal).nameLen = 3;
    if (vn.typeNode != 0) {
      let prm = newNode(NK_PARAM, vn.line, vn.col);
      let prmNode = changetype<AstNode>(prm);
      prmNode.namePtr = makeStrName1(118); // "v"
      prmNode.nameLen = 1;
      prmNode.typeNode = vn.typeNode;
      appendChild(fnPtr, prm);

      let argId = newNode(NK_IDENT, vn.line, vn.col);
      changetype<AstNode>(argId).namePtr = makeStrName1(118);
      changetype<AstNode>(argId).nameLen = 1;
      changetype<AstNode>(pVal).right = argId;
    } else {
      let zVal = newNode(NK_INT, vn.line, vn.col);
      changetype<AstNode>(zVal).intVal = 0;
      changetype<AstNode>(pVal).right = zVal;
    }
    appendChild(recPtr, pVal);

    let blkPtr = newNode(NK_BLOCK, vn.line, vn.col);
    let retStmt = newNode(NK_RETURN, vn.line, vn.col);
    changetype<AstNode>(retStmt).left = recPtr;
    appendChild(blkPtr, retStmt);
    fnNode.right = blkPtr;
    appendChild(progPtr, fnPtr);

    ch = nextV;
  }
}

let compTempCounter: i32 = 0;
let gElabProgPtr: usize = 0;

@unsafe
function makeElabTempName(prefix0: u8, prefix1: u8, prefix2: u8, id: i32, outLenPtr: usize): usize {
  let buf = alloc(16);
  store<u8>(buf, 95); // '_'
  store<u8>(buf + 1, prefix0);
  store<u8>(buf + 2, prefix1);
  store<u8>(buf + 3, prefix2);
  store<u8>(buf + 4, 95);
  let pos = 5;
  let n = id;
  if (n == 0) {
    store<u8>(buf + (pos as usize), 48);
    pos += 1;
  } else {
    let rev = alloc(12);
    let rc = 0;
    while (n > 0) {
      store<u8>(rev + (rc as usize), (48 + (n % 10)) as u8);
      rc += 1;
      n = n / 10;
    }
    while (rc > 0) {
      rc -= 1;
      store<u8>(buf + (pos as usize), load<u8>(rev + (rc as usize)));
      pos += 1;
    }
  }
  store<u8>(buf + (pos as usize), 0);
  store<i32>(outLenPtr, pos);
  return buf;
}

function makeElabIdent(namePtr: usize, nameLen: i32, line: i32, col: i32): usize {
  let p = newNode(NK_IDENT, line, col);
  let n = changetype<AstNode>(p);
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  return p;
}

function makeElabInt(v: i32, line: i32, col: i32): usize {
  let p = newNode(NK_INT, line, col);
  changetype<AstNode>(p).intVal = v;
  return p;
}

function makeElabFloat(v: f64, line: i32, col: i32): usize {
  let p = newNode(NK_FLOAT, line, col);
  changetype<AstNode>(p).floatVal = v;
  return p;
}

function makeElabBin(op: i32, l: usize, r: usize, line: i32, col: i32): usize {
  let p = newNode(NK_BINARY, line, col);
  let n = changetype<AstNode>(p);
  n.op = op;
  n.left = l;
  n.right = r;
  return p;
}

function makeElabLet(namePtr: usize, nameLen: i32, typeNode: usize, initExpr: usize, line: i32, col: i32): usize {
  let p = newNode(NK_LET, line, col);
  let n = changetype<AstNode>(p);
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  n.typeNode = typeNode;
  n.right = initExpr;
  return p;
}

function makeElabPtrType(isF64: bool, line: i32, col: i32): usize {
  let pt = newNode(NK_TYPE_NAMED, line, col);
  let pn = changetype<AstNode>(pt);
  pn.namePtr = makeStrName3(112, 116, 114); // "ptr"
  pn.nameLen = 3;
  let inner = newNode(NK_TYPE_NAMED, line, col);
  let inN = changetype<AstNode>(inner);
  if (isF64) {
    inN.namePtr = makeStrName3(102, 54, 52); // "f64"
  } else {
    inN.namePtr = makeStrName3(105, 51, 50); // "i32"
  }
  inN.nameLen = 3;
  appendChild(pt, inner);
  return pt;
}

@unsafe
function isLikelyFloatExpr(exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  let n = changetype<AstNode>(exprPtr);
  if (n.kind == NK_FLOAT) return true;
  if (n.kind == NK_CAST && n.typeNode != 0) {
    let tn = changetype<AstNode>(n.typeNode);
    if (tn.nameLen == 3 && load<u8>(tn.namePtr) == 102 && load<u8>(tn.namePtr + 1) == 54 && load<u8>(tn.namePtr + 2) == 52) {
      return true;
    }
  }
  if (isLikelyFloatExpr(n.left)) return true;
  if (isLikelyFloatExpr(n.right)) return true;
  return false;
}

// Returns 1=sum, 2=count, 3=min, 4=max, 5=any, 6=all, 0=none
@unsafe
function matchCompReductionKind(ptr: usize, len: i32): i32 {
  if (len == 3) {
    let c0 = load<u8>(ptr);
    let c1 = load<u8>(ptr + 1);
    let c2 = load<u8>(ptr + 2);
    if (c0 == 115 && c1 == 117 && c2 == 109) return 1; // sum
    if (c0 == 109 && c1 == 105 && c2 == 110) return 3; // min
    if (c0 == 109 && c1 == 97 && c2 == 120) return 4; // max
    if (c0 == 97 && c1 == 110 && c2 == 121) return 5; // any
    if (c0 == 97 && c1 == 108 && c2 == 108) return 6; // all
  } else if (len == 5) {
    if (load<u8>(ptr) == 99 && load<u8>(ptr + 1) == 111 && load<u8>(ptr + 2) == 117 && load<u8>(ptr + 3) == 110 && load<u8>(ptr + 4) == 116) {
      return 2; // count
    }
  }
  return 0;
}

function buildRangeLoop(
  varPtr: usize,
  varLen: i32,
  loExpr: usize,
  hiExpr: usize,
  condExpr: usize,
  bodyStmt: usize,
  line: i32,
  col: i32
): usize {
  let forPtr = newNode(NK_FOR, line, col);
  let forN = changetype<AstNode>(forPtr);
  forN.extra = makeElabLet(varPtr, varLen, 0, loExpr, line, col);
  forN.left = makeElabBin(TK_LT, makeElabIdent(varPtr, varLen, line, col), hiExpr, line, col);
  let stepPtr = newNode(NK_ASSIGN, line, col);
  let sn = changetype<AstNode>(stepPtr);
  sn.op = TK_PLUSEQ;
  sn.left = makeElabIdent(varPtr, varLen, line, col);
  sn.right = makeElabInt(1, line, col);
  forN.right = stepPtr;
  if (condExpr != 0) {
    let ifPtr = newNode(NK_IF, line, col);
    let ifN = changetype<AstNode>(ifPtr);
    ifN.left = condExpr;
    ifN.right = bodyStmt;
    let blk = newNode(NK_BLOCK, line, col);
    appendChild(blk, ifPtr);
    forN.firstChild = blk;
  } else {
    forN.firstChild = bodyStmt;
  }
  return forPtr;
}

struct ElabLamBind {
  varPtr: usize;
  varLen: i32;
  fnPtr: usize;
  fnLen: i32;
  capHead: usize;
  capCount: i32;
  next: usize;
}

let gElabLamHead: usize = 0;

struct ElabPrefix {
  pfxPtr: usize;
  pfxLen: i32;
  uriPtr: usize;
  uriLen: i32;
  next: usize;
}

let gElabPrefixHead: usize = 0;

@unsafe
function recordElabPrefix(pfxPtr: usize, pfxLen: i32, uriPtr: usize, uriLen: i32): void {
  let ep = alloc(40);
  let p = changetype<ElabPrefix>(ep);
  p.pfxPtr = pfxPtr;
  p.pfxLen = pfxLen;
  p.uriPtr = uriPtr;
  p.uriLen = uriLen;
  p.next = gElabPrefixHead;
  gElabPrefixHead = ep;
}

@unsafe
function resolveElabPrefixUri(pfxPtr: usize, pfxLen: i32, locPtr: usize, locLen: i32, outLenPtr: usize): usize {
  let cur = gElabPrefixHead;
  while (cur != 0) {
    let p = changetype<ElabPrefix>(cur);
    if (sliceEq(p.pfxPtr, p.pfxLen, pfxPtr, pfxLen)) {
      let total = p.uriLen + locLen;
      let buf = alloc(total + 1);
      let i = 0;
      while (i < p.uriLen) { store<u8>(buf + (i as usize), load<u8>(p.uriPtr + (i as usize))); i += 1; }
      let j = 0;
      while (j < locLen) { store<u8>(buf + ((p.uriLen + j) as usize), load<u8>(locPtr + (j as usize))); j += 1; }
      store<u8>(buf + (total as usize), 0);
      store<i32>(outLenPtr, total);
      return buf;
    }
    cur = p.next;
  }
  return 0;
}

function findElabLam(ptr: usize, len: i32): usize {
  let cur = gElabLamHead;
  while (cur != 0) {
    let b = changetype<ElabLamBind>(cur);
    if (sliceEq(b.varPtr, b.varLen, ptr, len)) return cur;
    cur = b.next;
  }
  return 0;
}

struct ElabLocal {
  varPtr: usize;
  varLen: i32;
  typeKind: i32; // 0 = i32/other, 1 = f64, 2 = ptr<u8>/str, 3 = MsValue, 4 = _Tup_
  arrLen: i32;
  next: usize;
}

let gElabLocalHead: usize = 0;

function findElabLocalType(ptr: usize, len: i32): i32 {
  let cur = gElabLocalHead;
  while (cur != 0) {
    let l = changetype<ElabLocal>(cur);
    if (sliceEq(l.varPtr, l.varLen, ptr, len)) return l.typeKind;
    cur = l.next;
  }
  return -1;
}

function findElabLocalArrLen(ptr: usize, len: i32): i32 {
  let cur = gElabLocalHead;
  while (cur != 0) {
    let l = changetype<ElabLocal>(cur);
    if (sliceEq(l.varPtr, l.varLen, ptr, len)) return l.arrLen;
    cur = l.next;
  }
  return 0;
}

function inferElabArrLen(exprPtr: usize): i32 {
  if (exprPtr == 0) return 0;
  let e = changetype<AstNode>(exprPtr);
  if (e.kind == NK_ARRAY_LIT && e.op == 0) {
    let cnt: i32 = 0;
    let c = e.firstChild;
    while (c != 0) { cnt += 1; c = changetype<AstNode>(c).next; }
    return cnt;
  }
  if (e.kind == NK_IDENT) {
    return findElabLocalArrLen(e.namePtr, e.nameLen);
  }
  if (e.kind == NK_BINARY && e.intVal == 1) {
    let ll = inferElabArrLen(e.left);
    if (ll > 0) return ll;
    return inferElabArrLen(e.right);
  }
  return 0;
}

@unsafe
function inferTypeKindFromAst(typeNode: usize, initExpr: usize): i32 {
  if (typeNode != 0) {
    let tn = changetype<AstNode>(typeNode);
    if (tn.nameLen >= 5 && load<u8>(tn.namePtr) == 95 && load<u8>(tn.namePtr + 1) == 84 && load<u8>(tn.namePtr + 2) == 117 && load<u8>(tn.namePtr + 3) == 112 && load<u8>(tn.namePtr + 4) == 95) return 4; // "_Tup_..."
    if (tn.nameLen == 5 && load<u8>(tn.namePtr) == 84 && load<u8>(tn.namePtr + 1) == 117 && load<u8>(tn.namePtr + 2) == 112 && load<u8>(tn.namePtr + 3) == 108 && load<u8>(tn.namePtr + 4) == 101) return 4; // "Tuple"
    if (tn.nameLen == 7 && load<u8>(tn.namePtr) == 77 && load<u8>(tn.namePtr + 1) == 115 && load<u8>(tn.namePtr + 2) == 86 && load<u8>(tn.namePtr + 3) == 97 && load<u8>(tn.namePtr + 4) == 108 && load<u8>(tn.namePtr + 5) == 117 && load<u8>(tn.namePtr + 6) == 101) return 3; // "MsValue"
    if (tn.nameLen == 3 && load<u8>(tn.namePtr) == 102 && load<u8>(tn.namePtr + 1) == 54 && load<u8>(tn.namePtr + 2) == 52) return 1; // "f64"
    if (tn.nameLen == 3 && load<u8>(tn.namePtr) == 115 && load<u8>(tn.namePtr + 1) == 116 && load<u8>(tn.namePtr + 2) == 114) return 2; // "str"
    if (tn.nameLen == 3 && load<u8>(tn.namePtr) == 112 && load<u8>(tn.namePtr + 1) == 116 && load<u8>(tn.namePtr + 2) == 114 && tn.firstChild != 0) {
      let inner = changetype<AstNode>(tn.firstChild);
      if (inner.nameLen == 2 && load<u8>(inner.namePtr) == 117 && load<u8>(inner.namePtr + 1) == 56) return 2; // ptr<u8>
    }
  }
  if (initExpr != 0) {
    let en = changetype<AstNode>(initExpr);
    if (en.kind == NK_FLOAT) return 1;
    if (en.kind == NK_STR || en.kind == NK_FSTR) return 2;
    if (en.kind == NK_IDENT) {
      let lk = findElabLocalType(en.namePtr, en.nameLen);
      if (lk > 0) return lk;
    }
    if (en.kind == NK_RECORD_LIT && en.left != 0) {
      let rl = changetype<AstNode>(en.left);
      if (rl.nameLen >= 5 && load<u8>(rl.namePtr) == 95 && load<u8>(rl.namePtr + 1) == 84 && load<u8>(rl.namePtr + 2) == 117 && load<u8>(rl.namePtr + 3) == 112 && load<u8>(rl.namePtr + 4) == 95) return 4;
    }
    if (en.kind == NK_CALL && en.left != 0 && gElabProgPtr != 0) {
      let cl = changetype<AstNode>(en.left);
      if (cl.kind == NK_IDENT) {
        let cf = findFnByName(gElabProgPtr, cl.namePtr, cl.nameLen);
        if (cf != 0 && changetype<AstNode>(cf).extra != 0) {
          let rtk = inferTypeKindFromAst(changetype<AstNode>(cf).extra, 0);
          if (rtk > 0) return rtk;
        }
      }
    }
    if (en.kind == NK_BINARY) {
      if (inferTypeKindFromAst(0, en.left) == 1 || inferTypeKindFromAst(0, en.right) == 1) return 1;
    }
  }
  return 0;
}

@unsafe
function recordElabLocal(ptr: usize, len: i32, typeNode: usize, initExpr: usize): void {
  if (ptr == 0 || len <= 0) return;
  let tk = inferTypeKindFromAst(typeNode, initExpr);
  let alen = inferElabArrLen(initExpr);
  let lp = alloc(40);
  let l = changetype<ElabLocal>(lp);
  l.varPtr = ptr;
  l.varLen = len;
  l.typeKind = tk;
  l.arrLen = alen;
  l.next = gElabLocalHead;
  gElabLocalHead = lp;
}

function makeElabF64Type(line: i32, col: i32): usize {
  let t = newNode(NK_TYPE_NAMED, line, col);
  changetype<AstNode>(t).namePtr = makeStrName3(102, 54, 52); // "f64"
  changetype<AstNode>(t).nameLen = 3;
  return t;
}

function makeElabI32Type(line: i32, col: i32): usize {
  let t = newNode(NK_TYPE_NAMED, line, col);
  changetype<AstNode>(t).namePtr = makeStrName3(105, 51, 50); // "i32"
  changetype<AstNode>(t).nameLen = 3;
  return t;
}

function makeElabI64Type(line: i32, col: i32): usize {
  let t = newNode(NK_TYPE_NAMED, line, col);
  changetype<AstNode>(t).namePtr = makeStrName3(105, 54, 52); // "i64"
  changetype<AstNode>(t).nameLen = 3;
  return t;
}

function makeElabUsizeType(line: i32, col: i32): usize {
  let t = newNode(NK_TYPE_NAMED, line, col);
  changetype<AstNode>(t).namePtr = makeStrLitBuf(117, 115, 105, 122, 101, 0, 0, 0, 0, 0, 0, 0, 0, 5); // "usize"
  changetype<AstNode>(t).nameLen = 5;
  return t;
}

function makeElabI64PtrType(line: i32, col: i32): usize {
  let pt = newNode(NK_TYPE_NAMED, line, col);
  changetype<AstNode>(pt).namePtr = makeStrName3(112, 116, 114); // "ptr"
  changetype<AstNode>(pt).nameLen = 3;
  appendChild(pt, makeElabI64Type(line, col));
  return pt;
}

function makeElabCast(exprPtr: usize, typeNode: usize, line: i32, col: i32): usize {
  let c = newNode(NK_CAST, line, col);
  changetype<AstNode>(c).left = exprPtr;
  changetype<AstNode>(c).typeNode = typeNode;
  return c;
}

function makeElabCall1(fnPtr: usize, fnLen: i32, arg0: usize, line: i32, col: i32): usize {
  let c = newNode(NK_CALL, line, col);
  changetype<AstNode>(c).left = makeElabIdent(fnPtr, fnLen, line, col);
  appendChild(c, arg0);
  return c;
}

function makeElabCall2(fnPtr: usize, fnLen: i32, arg0: usize, arg1: usize, line: i32, col: i32): usize {
  let c = newNode(NK_CALL, line, col);
  changetype<AstNode>(c).left = makeElabIdent(fnPtr, fnLen, line, col);
  appendChild(c, arg0);
  appendChild(c, arg1);
  return c;
}

@unsafe
function makeStrLitBuf(s0: u8, s1: u8, s2: u8, s3: u8, s4: u8, s5: u8, s6: u8, s7: u8, s8: u8, s9: u8, s10: u8, s11: u8, s12: u8, len: i32): usize {
  let b = alloc(len + 1);
  if (len > 0) store<u8>(b, s0);
  if (len > 1) store<u8>(b + 1, s1);
  if (len > 2) store<u8>(b + 2, s2);
  if (len > 3) store<u8>(b + 3, s3);
  if (len > 4) store<u8>(b + 4, s4);
  if (len > 5) store<u8>(b + 5, s5);
  if (len > 6) store<u8>(b + 6, s6);
  if (len > 7) store<u8>(b + 7, s7);
  if (len > 8) store<u8>(b + 8, s8);
  if (len > 9) store<u8>(b + 9, s9);
  if (len > 10) store<u8>(b + 10, s10);
  if (len > 11) store<u8>(b + 11, s11);
  if (len > 12) store<u8>(b + 12, s12);
  store<u8>(b + (len as usize), 0);
  return b;
}

@unsafe
function rewriteClosureCallExpr(exprPtr: usize, hoistBlkPtr: usize): void {
  let n = changetype<AstNode>(exprPtr);
  lowerExprInStmt(n.left, hoistBlkPtr);
  let ac = n.firstChild;
  let argCount = 0;
  while (ac != 0) {
    lowerExprInStmt(ac, hoistBlkPtr);
    argCount += 1;
    ac = changetype<AstNode>(ac).next;
  }
  let tid = compTempCounter;
  compTempCounter += 1;
  let lenOutF = alloc(4);
  let feName = makeElabTempName(99, 102, 101, tid, lenOutF); // _cfe_N
  let feLen = load<i32>(lenOutF);
  let lenOutC = alloc(4);
  let cfName = makeElabTempName(99, 102, 114, tid, lenOutC); // _cfr_N
  let cfLen = load<i32>(lenOutC);

  appendChild(hoistBlkPtr, makeElabLet(feName, feLen, makeElabI64PtrType(n.line, n.col), makeElabCast(n.left, makeElabI64PtrType(n.line, n.col), n.line, n.col), n.line, n.col));
  let cfBytes = makeElabInt((1 + argCount) * 8, n.line, n.col);
  appendChild(hoistBlkPtr, makeElabLet(cfName, cfLen, makeElabI64PtrType(n.line, n.col), makeElabCast(makeElabAllocCall(cfBytes, n.line, n.col), makeElabI64PtrType(n.line, n.col), n.line, n.col), n.line, n.col));
  appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(cfName, cfLen, makeElabInt(0, n.line, n.col), n.line, n.col), makeElabCast(makeElabCast(makeElabIdent(feName, feLen, n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col), makeElabI64Type(n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));

  ac = n.firstChild;
  let ai = 1;
  while (ac != 0) {
    let aNext = changetype<AstNode>(ac).next;
    changetype<AstNode>(ac).next = 0;
    appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(cfName, cfLen, makeElabInt(ai, n.line, n.col), n.line, n.col), makeElabCast(ac, makeElabI64Type(n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
    ai += 1;
    ac = aNext;
  }

  let ciName = makeStrLitBuf(99, 97, 108, 108, 73, 110, 100, 105, 114, 101, 99, 116, 49, 13); // "callIndirect1"
  n.left = makeElabIdent(ciName, 13, n.line, n.col);
  n.firstChild = 0;
  appendChild(exprPtr, makeElabCast(makeElabIdx(feName, feLen, makeElabInt(0, n.line, n.col), n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col));
  appendChild(exprPtr, makeElabCast(makeElabIdent(cfName, cfLen, n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col));
}

@unsafe
function fstrSkipWs(ptr: usize, len: i32, posPtr: usize): void {
  let p = load<i32>(posPtr);
  while (p < len) {
    let b = load<u8>(ptr + (p as usize));
    if (b != 32 && b != 9 && b != 10 && b != 13) break;
    p += 1;
  }
  store<i32>(posPtr, p);
}

function fstrIsIdentStart(b: u8): bool {
  return (b >= 97 && b <= 122) || (b >= 65 && b <= 90) || b == 95;
}

function fstrIsIdentCont(b: u8): bool {
  return fstrIsIdentStart(b) || (b >= 48 && b <= 57);
}

@unsafe
function parseFstrPrimary(ptr: usize, len: i32, posPtr: usize, line: i32, col: i32): usize {
  fstrSkipWs(ptr, len, posPtr);
  let p = load<i32>(posPtr);
  if (p >= len) return makeElabInt(0, line, col);
  let b = load<u8>(ptr + (p as usize));
  if (b == 40) { // '('
    store<i32>(posPtr, p + 1);
    let inner = parseFstrAdd(ptr, len, posPtr, line, col);
    fstrSkipWs(ptr, len, posPtr);
    let p2 = load<i32>(posPtr);
    if (p2 < len && load<u8>(ptr + (p2 as usize)) == 41) store<i32>(posPtr, p2 + 1);
    return inner;
  }
  if (b == 45) { // '-'
    store<i32>(posPtr, p + 1);
    let opd = parseFstrPrimary(ptr, len, posPtr, line, col);
    let u = newNode(NK_UNARY, line, col);
    changetype<AstNode>(u).op = TK_MINUS;
    changetype<AstNode>(u).left = opd;
    return u;
  }
  if (b >= 48 && b <= 57) {
    let val: i32 = 0;
    let isFlt = false;
    let start = p;
    while (p < len) {
      let d = load<u8>(ptr + (p as usize));
      if (d >= 48 && d <= 57) {
        val = val * 10 + ((d - 48) as i32);
        p += 1;
      } else if (d == 46 && !isFlt && p + 1 < len && load<u8>(ptr + ((p + 1) as usize)) >= 48 && load<u8>(ptr + ((p + 1) as usize)) <= 57) {
        isFlt = true;
        p += 1;
      } else {
        break;
      }
    }
    store<i32>(posPtr, p);
    if (!isFlt) return makeElabInt(val, line, col);
    let fv: f64 = 0.0;
    let frac: f64 = 0.1;
    let seenDot = false;
    let q = start;
    while (q < p) {
      let c = load<u8>(ptr + (q as usize));
      if (c == 46) { seenDot = true; }
      else if (!seenDot) { fv = fv * 10.0 + ((c - 48) as f64); }
      else { fv = fv + ((c - 48) as f64) * frac; frac = frac * 0.1; }
      q += 1;
    }
    return makeElabFloat(fv, line, col);
  }
  if (b == 34) { // '"'
    p += 1;
    let sStart = p;
    while (p < len && load<u8>(ptr + (p as usize)) != 34) p += 1;
    let sLen = p - sStart;
    if (p < len) p += 1;
    store<i32>(posPtr, p);
    let sn = newNode(NK_STR, line, col);
    changetype<AstNode>(sn).namePtr = ptr + (sStart as usize);
    changetype<AstNode>(sn).nameLen = sLen;
    return sn;
  }
  if (fstrIsIdentStart(b)) {
    let iStart = p;
    while (p < len && fstrIsIdentCont(load<u8>(ptr + (p as usize)))) p += 1;
    store<i32>(posPtr, p);
    return makeElabIdent(ptr + (iStart as usize), p - iStart, line, col);
  }
  return makeElabInt(0, line, col);
}

@unsafe
function parseFstrPostfix(ptr: usize, len: i32, posPtr: usize, line: i32, col: i32): usize {
  let expr = parseFstrPrimary(ptr, len, posPtr, line, col);
  while (true) {
    fstrSkipWs(ptr, len, posPtr);
    let p = load<i32>(posPtr);
    if (p >= len) break;
    let b = load<u8>(ptr + (p as usize));
    if (b == 46) { // '.'
      p += 1;
      let mStart = p;
      while (p < len && fstrIsIdentCont(load<u8>(ptr + (p as usize)))) p += 1;
      store<i32>(posPtr, p);
      let mem = newNode(NK_MEMBER, line, col);
      changetype<AstNode>(mem).left = expr;
      changetype<AstNode>(mem).namePtr = ptr + (mStart as usize);
      changetype<AstNode>(mem).nameLen = p - mStart;
      expr = mem;
    } else if (b == 91) { // '['
      store<i32>(posPtr, p + 1);
      let idx = parseFstrAdd(ptr, len, posPtr, line, col);
      fstrSkipWs(ptr, len, posPtr);
      let p2 = load<i32>(posPtr);
      if (p2 < len && load<u8>(ptr + (p2 as usize)) == 93) store<i32>(posPtr, p2 + 1);
      let ix = newNode(NK_INDEX, line, col);
      changetype<AstNode>(ix).left = expr;
      changetype<AstNode>(ix).right = idx;
      expr = ix;
    } else if (b == 40) { // '('
      store<i32>(posPtr, p + 1);
      let callP = newNode(NK_CALL, line, col);
      changetype<AstNode>(callP).left = expr;
      while (true) {
        fstrSkipWs(ptr, len, posPtr);
        let p2 = load<i32>(posPtr);
        if (p2 >= len) break;
        if (load<u8>(ptr + (p2 as usize)) == 41) { store<i32>(posPtr, p2 + 1); break; }
        let arg = parseFstrAdd(ptr, len, posPtr, line, col);
        appendChild(callP, arg);
        fstrSkipWs(ptr, len, posPtr);
        let p3 = load<i32>(posPtr);
        if (p3 < len && load<u8>(ptr + (p3 as usize)) == 44) store<i32>(posPtr, p3 + 1);
      }
      expr = callP;
    } else {
      break;
    }
  }
  return expr;
}

@unsafe
function parseFstrMul(ptr: usize, len: i32, posPtr: usize, line: i32, col: i32): usize {
  let lhs = parseFstrPostfix(ptr, len, posPtr, line, col);
  while (true) {
    fstrSkipWs(ptr, len, posPtr);
    let p = load<i32>(posPtr);
    if (p >= len) break;
    let b = load<u8>(ptr + (p as usize));
    if (b == 42 || b == 47) {
      store<i32>(posPtr, p + 1);
      let rhs = parseFstrPostfix(ptr, len, posPtr, line, col);
      lhs = makeElabBin( TK_STAR if b == 42 else TK_SLASH, lhs, rhs, line, col);
    } else {
      break;
    }
  }
  return lhs;
}

@unsafe
function parseFstrAdd(ptr: usize, len: i32, posPtr: usize, line: i32, col: i32): usize {
  let lhs = parseFstrMul(ptr, len, posPtr, line, col);
  while (true) {
    fstrSkipWs(ptr, len, posPtr);
    let p = load<i32>(posPtr);
    if (p >= len) break;
    let b = load<u8>(ptr + (p as usize));
    if (b == 43 || b == 45) {
      store<i32>(posPtr, p + 1);
      let rhs = parseFstrMul(ptr, len, posPtr, line, col);
      lhs = makeElabBin( TK_PLUS if b == 43 else TK_MINUS, lhs, rhs, line, col);
    } else {
      break;
    }
  }
  return lhs;
}

@unsafe
function emitElabIntToBuf(
  bufName: usize,
  bufLen: i32,
  posName: usize,
  posLen: i32,
  valExpr: usize,
  hoistBlkPtr: usize,
  subTid: i32,
  line: i32,
  col: i32
): void {
  let lenOutV = alloc(4);
  let vName = makeElabTempName(102, 115, 118, subTid, lenOutV);
  let vLen = load<i32>(lenOutV);
  let lenOutD = alloc(4);
  let dName = makeElabTempName(102, 115, 100, subTid, lenOutD);
  let dLen = load<i32>(lenOutD);
  let lenOutK = alloc(4);
  let kName = makeElabTempName(102, 115, 107, subTid, lenOutK);
  let kLen = load<i32>(lenOutK);
  appendChild(hoistBlkPtr, makeElabLet(vName, vLen, makeElabI32Type(line, col), makeElabCast(valExpr, makeElabI32Type(line, col), line, col), line, col));

  let negIf = newNode(NK_IF, line, col);
  changetype<AstNode>(negIf).left = makeElabBin(TK_LT, makeElabIdent(vName, vLen, line, col), makeElabInt(0, line, col), line, col);
  let negBlk = newNode(NK_BLOCK, line, col);
  appendChild(negBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(posName, posLen, line, col), line, col), makeElabInt(45, line, col), line, col), line, col));
  appendChild(negBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(posName, posLen, line, col), makeElabInt(1, line, col), line, col), line, col));
  appendChild(negBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(vName, vLen, line, col), makeElabBin(TK_MINUS, makeElabInt(0, line, col), makeElabIdent(vName, vLen, line, col), line, col), line, col), line, col));
  changetype<AstNode>(negIf).right = negBlk;
  appendChild(hoistBlkPtr, negIf);

  let tmpCast = makeElabCast(makeElabAllocCall(makeElabInt(16, line, col), line, col), makeElabU8PtrType(line, col), line, col);
  appendChild(hoistBlkPtr, makeElabLet(dName, dLen, makeElabU8PtrType(line, col), tmpCast, line, col));
  appendChild(hoistBlkPtr, makeElabLet(kName, kLen, 0, makeElabInt(0, line, col), line, col));

  let zIf = newNode(NK_IF, line, col);
  changetype<AstNode>(zIf).left = makeElabBin(TK_EQEQ, makeElabIdent(vName, vLen, line, col), makeElabInt(0, line, col), line, col);
  let zBlk = newNode(NK_BLOCK, line, col);
  appendChild(zBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(dName, dLen, makeElabInt(0, line, col), line, col), makeElabInt(48, line, col), line, col), line, col));
  appendChild(zBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(kName, kLen, line, col), makeElabInt(1, line, col), line, col), line, col));
  changetype<AstNode>(zIf).right = zBlk;

  let wLoop = newNode(NK_WHILE, line, col);
  changetype<AstNode>(wLoop).left = makeElabBin(TK_GT, makeElabIdent(vName, vLen, line, col), makeElabInt(0, line, col), line, col);
  let wBlk = newNode(NK_BLOCK, line, col);
  let div10 = makeElabBin(TK_SLASH, makeElabIdent(vName, vLen, line, col), makeElabInt(10, line, col), line, col);
  let rem = makeElabBin(TK_MINUS, makeElabIdent(vName, vLen, line, col), makeElabBin(TK_STAR, div10, makeElabInt(10, line, col), line, col), line, col);
  appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(dName, dLen, makeElabIdent(kName, kLen, line, col), line, col), makeElabBin(TK_PLUS, makeElabInt(48, line, col), rem, line, col), line, col), line, col));
  appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(vName, vLen, line, col), makeElabBin(TK_SLASH, makeElabIdent(vName, vLen, line, col), makeElabInt(10, line, col), line, col), line, col), line, col));
  appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(kName, kLen, line, col), makeElabInt(1, line, col), line, col), line, col));
  changetype<AstNode>(wLoop).right = wBlk;
  changetype<AstNode>(zIf).extra = wLoop;
  appendChild(hoistBlkPtr, zIf);

  let cpLoop = newNode(NK_WHILE, line, col);
  changetype<AstNode>(cpLoop).left = makeElabBin(TK_GT, makeElabIdent(kName, kLen, line, col), makeElabInt(0, line, col), line, col);
  let cpBlk = newNode(NK_BLOCK, line, col);
  appendChild(cpBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(kName, kLen, line, col), makeElabInt(-1, line, col), line, col), line, col));
  appendChild(cpBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(posName, posLen, line, col), line, col), makeElabIdx(dName, dLen, makeElabIdent(kName, kLen, line, col), line, col), line, col), line, col));
  appendChild(cpBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(posName, posLen, line, col), makeElabInt(1, line, col), line, col), line, col));
  changetype<AstNode>(cpLoop).right = cpBlk;
  appendChild(hoistBlkPtr, cpLoop);
}

@unsafe
function makeElabU8PtrType(line: i32, col: i32): usize {
  let pt = newNode(NK_TYPE_NAMED, line, col);
  let pn = changetype<AstNode>(pt);
  pn.namePtr = makeStrName3(112, 116, 114); // "ptr"
  pn.nameLen = 3;
  let inner = newNode(NK_TYPE_NAMED, line, col);
  let inN = changetype<AstNode>(inner);
  let u8Nm = alloc(3);
  store<u8>(u8Nm, 117); store<u8>(u8Nm + 1, 56); store<u8>(u8Nm + 2, 0); // "u8"
  inN.namePtr = u8Nm;
  inN.nameLen = 2;
  appendChild(pt, inner);
  return pt;
}

function makeElabExprStmt(exprPtr: usize, line: i32, col: i32): usize {
  let es = newNode(NK_EXPR_STMT, line, col);
  changetype<AstNode>(es).left = exprPtr;
  return es;
}

function makeElabAssign(op: i32, lhs: usize, rhs: usize, line: i32, col: i32): usize {
  let a = newNode(NK_ASSIGN, line, col);
  let an = changetype<AstNode>(a);
  an.op = op;
  an.left = lhs;
  an.right = rhs;
  return a;
}

function makeElabIdx(arrPtr: usize, arrLen: i32, idxExpr: usize, line: i32, col: i32): usize {
  let ix = newNode(NK_INDEX, line, col);
  changetype<AstNode>(ix).left = makeElabIdent(arrPtr, arrLen, line, col);
  changetype<AstNode>(ix).right = idxExpr;
  return ix;
}

@unsafe
function makeElabAllocCall(bytesExpr: usize, line: i32, col: i32): usize {
  let allocCall = newNode(NK_CALL, line, col);
  let allocId = newNode(NK_IDENT, line, col);
  let allocNm = alloc(6);
  store<u8>(allocNm, 97); store<u8>(allocNm + 1, 108); store<u8>(allocNm + 2, 108);
  store<u8>(allocNm + 3, 111); store<u8>(allocNm + 4, 99); store<u8>(allocNm + 5, 0);
  changetype<AstNode>(allocId).namePtr = allocNm;
  changetype<AstNode>(allocId).nameLen = 5;
  changetype<AstNode>(allocCall).left = allocId;
  appendChild(allocCall, bytesExpr);
  return allocCall;
}

function cloneAstSubstIdent(nodePtr: usize, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32): usize {
  if (nodePtr == 0) return 0;
  let src = changetype<AstNode>(nodePtr);
  if (src.kind == NK_IDENT && sliceEq(src.namePtr, src.nameLen, oldPtr, oldLen)) {
    return makeElabIdent(newPtr, newLen, src.line, src.col);
  }
  let dstPtr = newNode(src.kind, src.line, src.col);
  let dst = changetype<AstNode>(dstPtr);
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.typeNode = src.typeNode;
  dst.extPtr = src.extPtr;
  dst.extLen = src.extLen;
  dst.left = cloneAstSubstIdent(src.left, oldPtr, oldLen, newPtr, newLen);
  dst.right = cloneAstSubstIdent(src.right, oldPtr, oldLen, newPtr, newLen);
  dst.extra = cloneAstSubstIdent(src.extra, oldPtr, oldLen, newPtr, newLen);
  let ch = src.firstChild;
  while (ch != 0) {
    appendChild(dstPtr, cloneAstSubstIdent(ch, oldPtr, oldLen, newPtr, newLen));
    ch = changetype<AstNode>(ch).next;
  }
  return dstPtr;
}

@unsafe
function cloneAstSubstGroup(
  nodePtr: usize,
  gPtr: usize,
  gLen: i32,
  keyExpr: usize,
  cntExpr: usize,
  sumExpr: usize,
  minExpr: usize,
  maxExpr: usize
): usize {
  if (nodePtr == 0) return 0;
  let src = changetype<AstNode>(nodePtr);
  if (src.kind == NK_MEMBER && src.left != 0 && changetype<AstNode>(src.left).kind == NK_IDENT) {
    let baseId = changetype<AstNode>(src.left);
    if (sliceEq(baseId.namePtr, baseId.nameLen, gPtr, gLen)) {
      if (src.nameLen == 3 && load<u8>(src.namePtr) == 107 && load<u8>(src.namePtr + 1) == 101 && load<u8>(src.namePtr + 2) == 121) {
        return cloneAstSubstIdent(keyExpr, 0, 0, 0, 0);
      }
      if (src.nameLen == 5 && load<u8>(src.namePtr) == 99 && load<u8>(src.namePtr + 1) == 111 && load<u8>(src.namePtr + 2) == 117 && load<u8>(src.namePtr + 3) == 110 && load<u8>(src.namePtr + 4) == 116) {
        return cloneAstSubstIdent(cntExpr, 0, 0, 0, 0);
      }
      if (src.nameLen == 3 && load<u8>(src.namePtr) == 115 && load<u8>(src.namePtr + 1) == 117 && load<u8>(src.namePtr + 2) == 109) {
        return cloneAstSubstIdent(sumExpr, 0, 0, 0, 0);
      }
      if (src.nameLen == 3 && load<u8>(src.namePtr) == 109 && load<u8>(src.namePtr + 1) == 105 && load<u8>(src.namePtr + 2) == 110) {
        return cloneAstSubstIdent(minExpr, 0, 0, 0, 0);
      }
      if (src.nameLen == 3 && load<u8>(src.namePtr) == 109 && load<u8>(src.namePtr + 1) == 97 && load<u8>(src.namePtr + 2) == 120) {
        return cloneAstSubstIdent(maxExpr, 0, 0, 0, 0);
      }
      if (src.nameLen == 3 && load<u8>(src.namePtr) == 97 && load<u8>(src.namePtr + 1) == 118 && load<u8>(src.namePtr + 2) == 103) {
        return makeElabBin(
          TK_SLASH,
          cloneAstSubstIdent(sumExpr, 0, 0, 0, 0),
          cloneAstSubstIdent(cntExpr, 0, 0, 0, 0),
          src.line,
          src.col
        );
      }
    }
  }
  let dstPtr = newNode(src.kind, src.line, src.col);
  let dst = changetype<AstNode>(dstPtr);
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.typeNode = src.typeNode;
  dst.left = cloneAstSubstGroup(src.left, gPtr, gLen, keyExpr, cntExpr, sumExpr, minExpr, maxExpr);
  dst.right = cloneAstSubstGroup(src.right, gPtr, gLen, keyExpr, cntExpr, sumExpr, minExpr, maxExpr);
  dst.extra = cloneAstSubstGroup(src.extra, gPtr, gLen, keyExpr, cntExpr, sumExpr, minExpr, maxExpr);
  let ch = src.firstChild;
  while (ch != 0) {
    appendChild(dstPtr, cloneAstSubstGroup(ch, gPtr, gLen, keyExpr, cntExpr, sumExpr, minExpr, maxExpr));
    ch = changetype<AstNode>(ch).next;
  }
  return dstPtr;
}

@unsafe
function collectFreeIdentsInExpr(
  nodePtr: usize,
  paramHead: usize,
  progPtr: usize,
  outHeadPtr: usize
): void {
  if (nodePtr == 0) return;
  let n = changetype<AstNode>(nodePtr);
  if (n.kind == NK_IDENT) {
    // Skip params
    let p = paramHead;
    while (p != 0) {
      let pn = changetype<AstNode>(p);
      if (sliceEq(pn.namePtr, pn.nameLen, n.namePtr, n.nameLen)) return;
      p = pn.next;
    }
    // Skip top-level fns/globals
    if (progPtr != 0) {
      let d = changetype<AstNode>(progPtr).firstChild;
      while (d != 0) {
        let dn = changetype<AstNode>(d);
        if (sliceEq(dn.namePtr, dn.nameLen, n.namePtr, n.nameLen)) return;
        d = dn.next;
      }
    }
    // Deduplicate in outHeadPtr
    let cur = load<usize>(outHeadPtr);
    while (cur != 0) {
      let cn = changetype<AstNode>(cur);
      if (sliceEq(cn.namePtr, cn.nameLen, n.namePtr, n.nameLen)) return;
      cur = cn.next;
    }
    let capP = newNode(NK_PARAM, n.line, n.col);
    let cp = changetype<AstNode>(capP);
    cp.namePtr = n.namePtr;
    cp.nameLen = n.nameLen;
    let tyP = newNode(NK_TYPE_NAMED, n.line, n.col);
    changetype<AstNode>(tyP).namePtr = makeStrName3(105, 51, 50);
    changetype<AstNode>(tyP).nameLen = 3;
    cp.typeNode = tyP;
    cp.next = load<usize>(outHeadPtr);
    store<usize>(outHeadPtr, capP);
    return;
  }
  if (n.kind == NK_MEMBER && n.left != 0) {
    collectFreeIdentsInExpr(n.left, paramHead, progPtr, outHeadPtr);
    return;
  }
  if (n.kind == NK_CALL) {
    let a = n.firstChild;
    while (a != 0) {
      collectFreeIdentsInExpr(a, paramHead, progPtr, outHeadPtr);
      a = changetype<AstNode>(a).next;
    }
    return;
  }
  collectFreeIdentsInExpr(n.left, paramHead, progPtr, outHeadPtr);
  collectFreeIdentsInExpr(n.right, paramHead, progPtr, outHeadPtr);
  collectFreeIdentsInExpr(n.extra, paramHead, progPtr, outHeadPtr);
  let ch = n.firstChild;
  while (ch != 0) {
    collectFreeIdentsInExpr(ch, paramHead, progPtr, outHeadPtr);
    ch = changetype<AstNode>(ch).next;
  }
}

@unsafe
function buildIterLoop(
  varPtr: usize,
  varLen: i32,
  iterPtr: usize,
  condExpr: usize,
  bodyStmt: usize,
  hoistBlkPtr: usize,
  line: i32,
  col: i32
): usize {
  let iterNode = changetype<AstNode>(iterPtr);
  if (iterNode.kind == NK_RANGE) {
    return buildRangeLoop(varPtr, varLen, iterNode.left, iterNode.right, condExpr, bodyStmt, line, col);
  }
  if (iterNode.kind == NK_ARRAY_LIT) {
    let elemCount = 0;
    let ac = iterNode.firstChild;
    while (ac != 0) { elemCount += 1; ac = changetype<AstNode>(ac).next; }
    let tid = compTempCounter;
    compTempCounter += 1;
    let lenOutA = alloc(4);
    let aName = makeElabTempName(113, 97, 114, tid, lenOutA); // _qar_N
    let aLen = load<i32>(lenOutA);
    let lenOutI = alloc(4);
    let iName = makeElabTempName(113, 105, 120, tid, lenOutI); // _qix_N
    let iLen = load<i32>(lenOutI);
    appendChild(hoistBlkPtr, makeElabLet(aName, aLen, 0, iterPtr, line, col));
    let elemLet = makeElabLet(varPtr, varLen, 0, makeElabIdx(aName, aLen, makeElabIdent(iName, iLen, line, col), line, col), line, col);
    let wrapBlk = newNode(NK_BLOCK, line, col);
    appendChild(wrapBlk, elemLet);
    if (condExpr != 0) {
      let ifP = newNode(NK_IF, line, col);
      changetype<AstNode>(ifP).left = condExpr;
      changetype<AstNode>(ifP).right = bodyStmt;
      appendChild(wrapBlk, ifP);
    } else {
      appendChild(wrapBlk, bodyStmt);
    }
    return buildRangeLoop(iName, iLen, makeElabInt(0, line, col), makeElabInt(elemCount, line, col), 0, wrapBlk, line, col);
  }
  if (iterNode.kind == NK_IDENT) {
    let cntBuf = alloc(32);
    let cntLen = matchElabBufCounterName(iterNode.namePtr, iterNode.nameLen, cntBuf);
    if (cntLen > 0) {
      let tid = compTempCounter;
      compTempCounter += 1;
      let lenOutI = alloc(4);
      let iName = makeElabTempName(113, 105, 120, tid, lenOutI);
      let iLen = load<i32>(lenOutI);
      let elemLet = makeElabLet(varPtr, varLen, 0, makeElabIdx(iterNode.namePtr, iterNode.nameLen, makeElabIdent(iName, iLen, line, col), line, col), line, col);
      let wrapBlk = newNode(NK_BLOCK, line, col);
      appendChild(wrapBlk, elemLet);
      if (condExpr != 0) {
        let ifP = newNode(NK_IF, line, col);
        changetype<AstNode>(ifP).left = condExpr;
        changetype<AstNode>(ifP).right = bodyStmt;
        appendChild(wrapBlk, ifP);
      } else {
        appendChild(wrapBlk, bodyStmt);
      }
      return buildRangeLoop(iName, iLen, makeElabInt(0, line, col), makeElabIdent(cntBuf, cntLen, line, col), 0, wrapBlk, line, col);
    }
  }
  return newNode(NK_BLOCK, line, col);
}

@unsafe
function matchElabBufCounterName(bufPtr: usize, bufLen: i32, outPtr: usize): i32 {
  if (bufLen < 6 || load<u8>(bufPtr) != 95 || load<u8>(bufPtr + 2) != 98 || load<u8>(bufPtr + 3) != 102 || load<u8>(bufPtr + 4) != 95) {
    return 0;
  }
  let p1 = load<u8>(bufPtr + 1);
  if (p1 != 113 && p1 != 103 && p1 != 99 && p1 != 112) return 0; // q, g, c, p
  store<u8>(outPtr, 95);
  store<u8>(outPtr + 1, p1);
  if (p1 == 113) {
    // _qin_N
    store<u8>(outPtr + 2, 105);
    store<u8>(outPtr + 3, 110);
  } else {
    // _gix_N, _cix_N, _pix_N
    store<u8>(outPtr + 2, 105);
    store<u8>(outPtr + 3, 120);
  }
  store<u8>(outPtr + 4, 95);
  for (let i = 5; i < bufLen && i < 31; i++) {
    store<u8>(outPtr + (i as usize), load<u8>(bufPtr + (i as usize)));
  }
  return bufLen if bufLen < 31 else 31;
}

@unsafe
function isFilterPredExpr(exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  let n = changetype<AstNode>(exprPtr);
  if (n.kind == NK_IS) return true;
  if (n.kind == NK_IDENT && n.nameLen == 2 && load<u8>(n.namePtr) == 105 && load<u8>(n.namePtr + 1) == 116) return true;
  if (n.kind == NK_BINARY) {
    if (n.op == TK_EQEQ || n.op == TK_NEQ || n.op == TK_LT || n.op == TK_LTE ||
        n.op == TK_GT || n.op == TK_GTE || n.op == TK_ANDAND || n.op == TK_OROR) {
      return true;
    }
    if (isFilterPredExpr(n.left) || isFilterPredExpr(n.right)) return true;
  }
  if (n.kind == NK_UNARY || n.kind == NK_MEMBER || n.kind == NK_CALL) {
    if (isFilterPredExpr(n.left)) return true;
  }
  return false;
}

@unsafe
function matchStreamTermKind(ptr: usize, len: i32): i32 {
  let r = matchCompReductionKind(ptr, len);
  if (r != 0) return r;
  if (len == 5 && load<u8>(ptr) == 116 && load<u8>(ptr + 1) == 111 && load<u8>(ptr + 2) == 86 && load<u8>(ptr + 3) == 101 && load<u8>(ptr + 4) == 99) {
    return 7; // toVec
  }
  return 0;
}

@unsafe
function isNameLit6(ptr: usize, len: i32, a: u8, b: u8, c: u8, d: u8, e: u8, f: u8): bool {
  return len == 6 && load<u8>(ptr) == a && load<u8>(ptr + 1) == b && load<u8>(ptr + 2) == c && load<u8>(ptr + 3) == d && load<u8>(ptr + 4) == e && load<u8>(ptr + 5) == f;
}

@unsafe
function lowerBroadcastLoop(n: AstNode, op: i32, lhs: usize, rhs: usize, isPow: bool, hoistBlkPtr: usize): bool {
  let lLen = inferElabArrLen(lhs);
  let rLen = inferElabArrLen(rhs);
  let bLen = lLen if lLen > 0 else rLen;
  if (bLen <= 0) return false;
  lowerExprInStmt(lhs, hoistBlkPtr);
  lowerExprInStmt(rhs, hoistBlkPtr);
  let tid = compTempCounter;
  compTempCounter += 1;
  let lenOutL = alloc(4); let lName = makeElabTempName(98, 99, 108, tid, lenOutL); let lNLen = load<i32>(lenOutL);
  let lenOutR = alloc(4); let rName = makeElabTempName(98, 99, 114, tid, lenOutR); let rNLen = load<i32>(lenOutR);
  let lenOutB = alloc(4); let bName = makeElabTempName(98, 99, 98, tid, lenOutB); let bNLen = load<i32>(lenOutB);
  let lenOutI = alloc(4); let iName = makeElabTempName(98, 99, 105, tid, lenOutI); let iNLen = load<i32>(lenOutI);
  let isF64 = isLikelyFloatExpr(lhs) || isLikelyFloatExpr(rhs);
  let elemSz: i32 = 8 if isF64 else 4;
  appendChild(hoistBlkPtr, makeElabLet(lName, lNLen, 0, lhs, n.line, n.col));
  appendChild(hoistBlkPtr, makeElabLet(rName, rNLen, 0, rhs, n.line, n.col));
  let castAlloc = newNode(NK_CAST, n.line, n.col);
  changetype<AstNode>(castAlloc).left = makeElabAllocCall(makeElabInt(bLen * elemSz, n.line, n.col), n.line, n.col);
  changetype<AstNode>(castAlloc).typeNode = makeElabPtrType(isF64, n.line, n.col);
  appendChild(hoistBlkPtr, makeElabLet(bName, bNLen, makeElabPtrType(isF64, n.line, n.col), castAlloc, n.line, n.col));
  let lpRec = alloc(40);
  let lr = changetype<ElabLocal>(lpRec);
  lr.varPtr = bName; lr.varLen = bNLen; lr.typeKind = 1 if isF64 else 0; lr.arrLen = bLen; lr.next = gElabLocalHead;
  gElabLocalHead = lpRec;

  let lhsEl = makeElabIdx(lName, lNLen, makeElabIdent(iName, iNLen, n.line, n.col), n.line, n.col) if lLen > 0 else makeElabIdent(lName, lNLen, n.line, n.col);
  let rhsEl = makeElabIdx(rName, rNLen, makeElabIdent(iName, iNLen, n.line, n.col), n.line, n.col) if rLen > 0 else makeElabIdent(rName, rNLen, n.line, n.col);
  let valExpr: usize = 0;
  if (isPow) {
    let cp = newNode(NK_CALL, n.line, n.col);
    changetype<AstNode>(cp).left = makeElabIdent(makeStrLitBuf(95, 95, 112, 111, 119, 0, 0, 0, 0, 0, 0, 0, 0, 5), 5, n.line, n.col);
    appendChild(cp, lhsEl);
    appendChild(cp, rhsEl);
    lowerExprInStmt(cp, hoistBlkPtr);
    valExpr = cp;
  } else {
    valExpr = makeElabBin(op, lhsEl, rhsEl, n.line, n.col);
  }
  let bodyBlk = newNode(NK_BLOCK, n.line, n.col);
  appendChild(bodyBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bName, bNLen, makeElabIdent(iName, iNLen, n.line, n.col), n.line, n.col), valExpr, n.line, n.col), n.line, n.col));
  appendChild(hoistBlkPtr, buildRangeLoop(iName, iNLen, makeElabInt(0, n.line, n.col), makeElabInt(bLen, n.line, n.col), 0, bodyBlk, n.line, n.col));

  n.kind = NK_IDENT;
  n.namePtr = bName;
  n.nameLen = bNLen;
  n.intVal = 0;
  n.left = 0;
  n.right = 0;
  n.firstChild = 0;
  return true;
}

@unsafe
function findElabFnNode(progPtr: usize, namePtr: usize, nameLen: i32): usize {
  let c = changetype<AstNode>(progPtr).firstChild;
  while (c != 0) {
    let cn = changetype<AstNode>(c);
    if (cn.kind == NK_FN && cn.nameLen == nameLen && sliceEq(cn.namePtr, cn.nameLen, namePtr, nameLen)) return c;
    c = cn.next;
  }
  return 0;
}

@unsafe
function reorderNamedCallArgs(callNode: AstNode): void {
  if (gElabProgPtr == 0 || callNode.left == 0 || changetype<AstNode>(callNode.left).kind != NK_IDENT) return;
  let hasNamed = false;
  let cur = callNode.firstChild;
  while (cur != 0) {
    if (changetype<AstNode>(cur).kind == NK_PROP) { hasNamed = true; break; }
    cur = changetype<AstNode>(cur).next;
  }
  if (!hasNamed) return;
  let cal = changetype<AstNode>(callNode.left);
  let fnPtr = findElabFnNode(gElabProgPtr, cal.namePtr, cal.nameLen);
  if (fnPtr == 0) return;
  let pCount = 0;
  let pCur = changetype<AstNode>(fnPtr).firstChild;
  let params = alloc(64 * 8);
  while (pCur != 0 && pCount < 64) {
    store<usize>(params + ((pCount * 8) as usize), pCur);
    pCount += 1;
    pCur = changetype<AstNode>(pCur).next;
  }
  if (pCount == 0) return;
  let slots = alloc(64 * 8);
  for (let i = 0; i < pCount; i += 1) store<usize>(slots + ((i * 8) as usize), 0);
  let posIdx = 0;
  cur = callNode.firstChild;
  while (cur != 0) {
    let nxt = changetype<AstNode>(cur).next;
    changetype<AstNode>(cur).next = 0;
    let cn = changetype<AstNode>(cur);
    if (cn.kind == NK_PROP) {
      for (let i = 0; i < pCount; i += 1) {
        let pn = changetype<AstNode>(load<usize>(params + ((i * 8) as usize)));
        if (pn.nameLen == cn.nameLen && sliceEq(pn.namePtr, pn.nameLen, cn.namePtr, cn.nameLen)) {
          store<usize>(slots + ((i * 8) as usize), cn.right);
          break;
        }
      }
    } else if (posIdx < pCount) {
      store<usize>(slots + ((posIdx * 8) as usize), cur);
      posIdx += 1;
    }
    cur = nxt;
  }
  callNode.firstChild = 0;
  for (let i = 0; i < pCount; i += 1) {
    let v = load<usize>(slots + ((i * 8) as usize));
    if (v == 0) {
      let pn = changetype<AstNode>(load<usize>(params + ((i * 8) as usize)));
      if (pn.right != 0) v = cloneAstSubstIdent(pn.right, 0, 0, 0, 0);
    }
    if (v != 0) {
      changetype<AstNode>(v).next = 0;
      appendChild(changetype<usize>(callNode), v);
    }
  }
}

@unsafe
function lowerExprInStmt(exprPtr: usize, hoistBlkPtr: usize): void {
  if (exprPtr == 0) return;
  let n = changetype<AstNode>(exprPtr);
  let k = n.kind;

  if (k == NK_QNAME) {
    let lenOut = alloc(4);
    let uriPtr = resolveElabPrefixUri(n.extPtr, n.extLen, n.namePtr, n.nameLen, lenOut);
    if (uriPtr != 0) {
      n.kind = NK_STR;
      n.namePtr = uriPtr;
      n.nameLen = load<i32>(lenOut);
      n.extPtr = 0;
      n.extLen = 0;
    } else if (n.extPtr != 0) {
      let lhs = makeElabIdent(n.extPtr, n.extLen, n.line, n.col);
      n.kind = NK_MEMBER;
      n.op = 0;
      n.left = lhs;
      n.extPtr = 0;
      n.extLen = 0;
    } else {
      n.kind = NK_IDENT;
      n.extPtr = 0;
      n.extLen = 0;
    }
    return;
  }

  if (k == NK_MEMBER && n.op == 2 && n.extPtr != 0) {
    if (n.left != 0) lowerExprInStmt(n.left, hoistBlkPtr);
    let lenOut = alloc(4);
    let uriPtr = resolveElabPrefixUri(n.extPtr, n.extLen, n.namePtr, n.nameLen, lenOut);
    let hasValObjGet = gElabProgPtr != 0 && hasFnByName(gElabProgPtr, makeStrLitBuf(118, 97, 108, 79, 98, 106, 71, 101, 116, 0, 0, 0, 0, 9), 9);
    let isMsVal = false;
    if (n.left != 0 && changetype<AstNode>(n.left).kind == NK_IDENT) {
      let lid = changetype<AstNode>(n.left);
      if (findElabLocalType(lid.namePtr, lid.nameLen) == 3) isMsVal = true;
    }
    if (uriPtr != 0 && hasValObjGet && isMsVal) {
      let uriStr = newNode(NK_STR, n.line, n.col);
      changetype<AstNode>(uriStr).namePtr = uriPtr;
      changetype<AstNode>(uriStr).nameLen = load<i32>(lenOut);
      let voName = makeStrLitBuf(118, 97, 108, 79, 98, 106, 71, 101, 116, 0, 0, 0, 0, 9);
      let callArg0 = n.left;
      n.kind = NK_CALL;
      n.op = 0;
      n.left = makeElabIdent(voName, 9, n.line, n.col);
      n.firstChild = 0;
      appendChild(exprPtr, callArg0);
      appendChild(exprPtr, uriStr);
      appendChild(exprPtr, makeElabInt(load<i32>(lenOut), n.line, n.col));
      n.extPtr = 0;
      n.extLen = 0;
      return;
    }
    n.op = 0;
    n.extPtr = 0;
    n.extLen = 0;
    return;
  }

  if (k == NK_IS) {
    if (n.left != 0) lowerExprInStmt(n.left, hoistBlkPtr);
    return;
  }

  if (k == NK_ARRAY_LIT) {
    if (n.op == 1 && n.firstChild != 0 && gElabProgPtr != 0) {
      let c = n.firstChild;
      let tyHead: usize = 0;
      let tyTail: usize = 0;
      while (c != 0) {
        let cn = changetype<AstNode>(c);
        let cNext = cn.next;
        lowerExprInStmt(c, hoistBlkPtr);
        let ety = inferElabTupleElemType(c, n.line, n.col);
        if (tyHead == 0) tyHead = ety;
        else changetype<AstNode>(tyTail).next = ety;
        tyTail = ety;
        c = cNext;
      }
      let lenOutT = alloc(4);
      let sName = ensureTupleStruct(gElabProgPtr, tyHead, n.line, n.col, lenOutT);
      let sLen = load<i32>(lenOutT);
      let propHead: usize = 0;
      let propTail: usize = 0;
      let flenOut = alloc(4);
      let idx: i32 = 0;
      c = n.firstChild;
      while (c != 0) {
        let cn = changetype<AstNode>(c);
        let cNext = cn.next;
        cn.next = 0;
        let pp = newNode(NK_PROP, n.line, n.col);
        let pn = changetype<AstNode>(pp);
        pn.namePtr = makeTupFieldName(idx, flenOut);
        pn.nameLen = load<i32>(flenOut);
        pn.right = c;
        if (propHead == 0) propHead = pp;
        else changetype<AstNode>(propTail).next = pp;
        propTail = pp;
        idx += 1;
        c = cNext;
      }
      n.kind = NK_RECORD_LIT;
      n.op = 0;
      n.left = makeElabIdent(sName, sLen, n.line, n.col);
      n.firstChild = propHead;
      return;
    }
    let cur = n.firstChild;
    while (cur != 0) {
      lowerExprInStmt(cur, hoistBlkPtr);
      let cN = changetype<AstNode>(cur);
      if (cN.kind == NK_RECORD_LIT || cN.kind == NK_ARRAY_LIT) {
        if (cN.kind == NK_RECORD_LIT && cN.left != 0 && isTupStructName(changetype<AstNode>(cN.left).namePtr, changetype<AstNode>(cN.left).nameLen)) {
          n.extPtr = changetype<AstNode>(cN.left).namePtr;
          n.extLen = changetype<AstNode>(cN.left).nameLen;
        }
        let tidEl = compTempCounter;
        compTempCounter += 1;
        let lenOutEl = alloc(4);
        let elName = makeElabTempName(97, 101, 108, tidEl, lenOutEl); // _ael_N
        let elLen = load<i32>(lenOutEl);
        let copyNode = newNode(cN.kind, cN.line, cN.col);
        let cp = changetype<AstNode>(copyNode);
        cp.op = cN.op; cp.intVal = cN.intVal; cp.resolvedIdx = cN.resolvedIdx;
        cp.namePtr = cN.namePtr; cp.nameLen = cN.nameLen;
        cp.left = cN.left; cp.right = cN.right; cp.extra = cN.extra;
        cp.typeNode = cN.typeNode; cp.firstChild = cN.firstChild;
        appendChild(hoistBlkPtr, makeElabLet(elName, elLen, 0, copyNode, cN.line, cN.col));
        cN.kind = NK_IDENT;
        cN.namePtr = elName;
        cN.nameLen = elLen;
        cN.left = 0; cN.right = 0; cN.extra = 0; cN.typeNode = 0; cN.firstChild = 0;
      }
      cur = cN.next;
    }
    // Flatten any NK_SPREAD(NK_ARRAY_LIT) elements inline
    let newHead: usize = 0;
    let newTail: usize = 0;
    cur = n.firstChild;
    while (cur != 0) {
      let cN = changetype<AstNode>(cur);
      let nxt = cN.next;
      cN.next = 0;
      if (cN.kind == NK_SPREAD && cN.left != 0 && changetype<AstNode>(cN.left).kind == NK_ARRAY_LIT) {
        let inner = changetype<AstNode>(cN.left).firstChild;
        while (inner != 0) {
          let iNxt = changetype<AstNode>(inner).next;
          changetype<AstNode>(inner).next = 0;
          if (newHead == 0) newHead = inner;
          else changetype<AstNode>(newTail).next = inner;
          newTail = inner;
          inner = iNxt;
        }
      } else {
        if (newHead == 0) newHead = cur;
        else changetype<AstNode>(newTail).next = cur;
        newTail = cur;
      }
      cur = nxt;
    }
    n.firstChild = newHead;
    return;
  }

  if (k == NK_UNARY && n.op == 41 && n.left != 0) {
    lowerExprInStmt(n.left, hoistBlkPtr);
    if (hoistBlkPtr != 0) {
      let tid = compTempCounter;
      compTempCounter += 1;
      let lenOut = alloc(4);
      let qName = makeElabTempName(113, 110, 112, tid, lenOut); // _qnp_N
      let qLen = load<i32>(lenOut);
      appendChild(hoistBlkPtr, makeElabLet(qName, qLen, 0, n.left, n.line, n.col));
      let ifZero = newNode(NK_IF, n.line, n.col);
      changetype<AstNode>(ifZero).left = makeElabBin(TK_EQEQ, makeElabIdent(qName, qLen, n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
      let retZero = newNode(NK_RETURN, n.line, n.col);
      changetype<AstNode>(retZero).left = makeElabInt(0, n.line, n.col);
      changetype<AstNode>(ifZero).right = retZero;
      appendChild(hoistBlkPtr, ifZero);
      n.kind = NK_IDENT;
      n.op = 0;
      n.namePtr = qName;
      n.nameLen = qLen;
      n.left = 0;
    }
    return;
  }

  if (k == NK_MATCH && n.left != 0) {
    lowerExprInStmt(n.left, hoistBlkPtr);
    let tid = compTempCounter;
    compTempCounter += 1;
    let lenOut = alloc(4);
    let mName = makeElabTempName(109, 101, 120, tid, lenOut); // _mex_N
    let mLen = load<i32>(lenOut);
    if (hoistBlkPtr != 0) {
      appendChild(hoistBlkPtr, makeElabLet(mName, mLen, 0, n.left, n.line, n.col));
    }
    let defVal: usize = makeElabInt(0, n.line, n.col);
    let armArr = alloc(64 * 8);
    let armCnt = 0;
    let armCur = n.firstChild;
    while (armCur != 0 && armCnt < 64) {
      let arm = changetype<AstNode>(armCur);
      let rhsVal: usize = makeElabInt(0, arm.line, arm.col);
      if (arm.right != 0) {
        let rn = changetype<AstNode>(arm.right);
        if (rn.kind == NK_EXPR_STMT && rn.left != 0) {
          lowerExprInStmt(rn.left, hoistBlkPtr);
          rhsVal = rn.left;
        } else if (rn.kind == NK_BLOCK && rn.firstChild != 0) {
          rhsVal = rn.firstChild;
          if (changetype<AstNode>(rhsVal).kind == NK_EXPR_STMT && changetype<AstNode>(rhsVal).left != 0) {
            rhsVal = changetype<AstNode>(rhsVal).left;
          }
          lowerExprInStmt(rhsVal, hoistBlkPtr);
        }
      }
      if (arm.op == 2) {
        defVal = rhsVal;
      } else {
        store<usize>(armArr + ((armCnt * 8) as usize), armCur);
        let armRhs: usize = 0;
        if (arm.op == 1) {
          armRhs = makeElabInt(arm.intVal, arm.line, arm.col);
        } else {
          let evPtr = findEnumVar(arm.namePtr, arm.nameLen);
          armRhs = makeElabInt(changetype<EnumVariantInfo>(evPtr).tag, arm.line, arm.col) if evPtr != 0 else makeElabIdent(arm.namePtr, arm.nameLen, arm.line, arm.col);
        }
        let condExpr: usize = makeElabBin(
          TK_EQEQ,
          makeElabIdent(mName, mLen, arm.line, arm.col),
          armRhs,
          arm.line,
          arm.col
        );
        if (arm.extra != 0) {
          lowerExprInStmt(arm.extra, hoistBlkPtr);
          condExpr = makeElabBin(TK_ANDAND, condExpr, arm.extra, arm.line, arm.col);
        }
        let tern = newNode(NK_TERNARY, arm.line, arm.col);
        changetype<AstNode>(tern).left = condExpr;
        changetype<AstNode>(tern).right = rhsVal;
        store<usize>(armArr + ((armCnt * 8) as usize), tern);
        armCnt += 1;
      }
      armCur = arm.next;
    }
    let curExpr: usize = defVal;
    let ai = armCnt - 1;
    while (ai >= 0) {
      let tp = load<usize>(armArr + ((ai * 8) as usize));
      changetype<AstNode>(tp).extra = curExpr;
      curExpr = tp;
      ai -= 1;
    }
    let resN = changetype<AstNode>(curExpr);
    n.kind = resN.kind;
    n.op = resN.op;
    n.intVal = resN.intVal;
    n.floatVal = resN.floatVal;
    n.namePtr = resN.namePtr;
    n.nameLen = resN.nameLen;
    n.left = resN.left;
    n.right = resN.right;
    n.extra = resN.extra;
    n.firstChild = resN.firstChild;
    return;
  }

  if (k == NK_CALL && n.left != 0 && changetype<AstNode>(n.left).kind == NK_IDENT) {
    reorderNamedCallArgs(n);
    let calId = changetype<AstNode>(n.left);
    // Handle __pow(a, b) / __bpow(a, b) from ** / .**
    let powLit = makeStrLitBuf(95, 95, 112, 111, 119, 0, 0, 0, 0, 0, 0, 0, 0, 5);
    let isPow = sliceEq(calId.namePtr, calId.nameLen, powLit, 5) ||
                isNameLit6(calId.namePtr, calId.nameLen, 95, 95, 98, 112, 111, 119);
    if (isPow && n.firstChild != 0) {
      let a0 = n.firstChild;
      let a1 = changetype<AstNode>(a0).next;
      if (isNameLit6(calId.namePtr, calId.nameLen, 95, 95, 98, 112, 111, 119) && a1 != 0) {
        if (lowerBroadcastLoop(n, 0, a0, a1, true, hoistBlkPtr)) return;
      }
      lowerExprInStmt(a0, hoistBlkPtr);
      if (a1 != 0) lowerExprInStmt(a1, hoistBlkPtr);
      if (a1 != 0 && changetype<AstNode>(a1).kind == NK_INT) {
        let ev = changetype<AstNode>(a1).intVal;
        if (ev == 0) {
          n.kind = NK_INT;
          n.intVal = 1;
          n.left = 0;
          n.firstChild = 0;
          return;
        }
        if (ev == 1) {
          let an = changetype<AstNode>(a0);
          n.kind = an.kind; n.op = an.op; n.intVal = an.intVal; n.floatVal = an.floatVal;
          n.namePtr = an.namePtr; n.nameLen = an.nameLen; n.left = an.left;
          n.right = an.right; n.extra = an.extra; n.firstChild = an.firstChild;
          return;
        }
        if (ev >= 2 && ev <= 8) {
          let baseExpr: usize = a0;
          if (changetype<AstNode>(a0).kind != NK_IDENT && changetype<AstNode>(a0).kind != NK_INT && hoistBlkPtr != 0) {
            let tid = compTempCounter;
            compTempCounter += 1;
            let lenOut = alloc(4);
            let pName = makeElabTempName(112, 119, 118, tid, lenOut); // _pwv_N
            let pLen = load<i32>(lenOut);
            appendChild(hoistBlkPtr, makeElabLet(pName, pLen, 0, a0, n.line, n.col));
            baseExpr = makeElabIdent(pName, pLen, n.line, n.col);
          }
          let prod = cloneAstSubstIdent(baseExpr, 0, 0, 0, 0);
          let pi = 1;
          while (pi < ev) {
            prod = makeElabBin(TK_STAR, prod, cloneAstSubstIdent(baseExpr, 0, 0, 0, 0), n.line, n.col);
            pi += 1;
          }
          let pn = changetype<AstNode>(prod);
          n.kind = pn.kind; n.op = pn.op; n.left = pn.left; n.right = pn.right;
          n.firstChild = 0;
          return;
        }
      }
      // Synthesize __pow(base: i32, exp: i32): i32 if not user-defined
      let powName = makeStrLitBuf(95, 95, 112, 111, 119, 0, 0, 0, 0, 0, 0, 0, 0, 5);
      calId.namePtr = powName;
      calId.nameLen = 5;
      if (gElabProgPtr != 0 && !hasFnByName(gElabProgPtr, powName, 5)) {
        let pFn = newNode(NK_FN, n.line, n.col);
        let pFnN = changetype<AstNode>(pFn);
        pFnN.namePtr = powName;
        pFnN.nameLen = 5;
        let bName = makeStrName4(98, 97, 115, 101); // base
        let eName = makeStrName3(101, 120, 112); // exp
        let rName = makeStrName3(114, 101, 115); // res
        let p0 = newNode(NK_PARAM, n.line, n.col);
        changetype<AstNode>(p0).namePtr = bName; changetype<AstNode>(p0).nameLen = 4;
        changetype<AstNode>(p0).typeNode = makeElabI32Type(n.line, n.col);
        let p1 = newNode(NK_PARAM, n.line, n.col);
        changetype<AstNode>(p1).namePtr = eName; changetype<AstNode>(p1).nameLen = 3;
        changetype<AstNode>(p1).typeNode = makeElabI32Type(n.line, n.col);
        appendChild(pFn, p0);
        appendChild(pFn, p1);
        pFnN.extra = makeElabI32Type(n.line, n.col);
        let fBlk = newNode(NK_BLOCK, n.line, n.col);
        appendChild(fBlk, makeElabLet(rName, 3, makeElabI32Type(n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col));
        let wLoop = newNode(NK_WHILE, n.line, n.col);
        changetype<AstNode>(wLoop).left = makeElabBin(TK_GT, makeElabIdent(eName, 3, n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
        let wBlk = newNode(NK_BLOCK, n.line, n.col);
        appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(rName, 3, n.line, n.col), makeElabBin(TK_STAR, makeElabIdent(rName, 3, n.line, n.col), makeElabIdent(bName, 4, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(eName, 3, n.line, n.col), makeElabBin(TK_MINUS, makeElabIdent(eName, 3, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        changetype<AstNode>(wLoop).right = wBlk;
        appendChild(fBlk, wLoop);
        let retN = newNode(NK_RETURN, n.line, n.col);
        changetype<AstNode>(retN).left = makeElabIdent(rName, 3, n.line, n.col);
        appendChild(fBlk, retN);
        pFnN.right = fBlk;
        appendChild(gElabProgPtr, pFn);
      }
      return;
    }

    // Handle broadcast call f.(arrLit)
    if (n.op == 1 && n.firstChild != 0 && changetype<AstNode>(n.firstChild).kind == NK_ARRAY_LIT && changetype<AstNode>(n.firstChild).next == 0) {
      let arrLit = n.firstChild;
      lowerExprInStmt(arrLit, hoistBlkPtr);
      let fnNameP = calId.namePtr;
      let fnNameL = calId.nameLen;
      let outArr = newNode(NK_ARRAY_LIT, n.line, n.col);
      let el = changetype<AstNode>(arrLit).firstChild;
      while (el != 0) {
        let nxtEl = changetype<AstNode>(el).next;
        changetype<AstNode>(el).next = 0;
        let c1 = newNode(NK_CALL, n.line, n.col);
        changetype<AstNode>(c1).left = makeElabIdent(fnNameP, fnNameL, n.line, n.col);
        appendChild(c1, el);
        appendChild(outArr, c1);
        el = nxtEl;
      }
      n.kind = NK_ARRAY_LIT;
      n.op = 0;
      n.left = 0;
      n.firstChild = changetype<AstNode>(outArr).firstChild;
      return;
    }

    // Handle named call arguments (foo(x = 1)) and default parameter values
    let targetFn = findFnByName(gElabProgPtr, calId.namePtr, calId.nameLen) if gElabProgPtr != 0 else 0;
    if (targetFn != 0) {
      let fnNode = changetype<AstNode>(targetFn);
      let paramCount = 0;
      let hasDefaults = false;
      let pCur = fnNode.firstChild;
      while (pCur != 0) {
        let pn = changetype<AstNode>(pCur);
        if (pn.kind == NK_PARAM) {
          paramCount += 1;
          if (pn.right != 0) hasDefaults = true;
        }
        pCur = pn.next;
      }
      let argCount = 0;
      let hasNamed = false;
      let aCur = n.firstChild;
      while (aCur != 0) {
        let an = changetype<AstNode>(aCur);
        argCount += 1;
        if (an.kind == NK_ASSIGN && an.op == TK_EQ && an.left != 0 && changetype<AstNode>(an.left).kind == NK_IDENT) {
          hasNamed = true;
        }
        aCur = an.next;
      }
      if (paramCount > 0 && paramCount <= 16 && (hasNamed || (hasDefaults && argCount < paramCount))) {
        let slots = alloc(16 * 8);
        let paramPtrs = alloc(16 * 8);
        let pi = 0;
        pCur = fnNode.firstChild;
        while (pCur != 0 && pi < 16) {
          let pn = changetype<AstNode>(pCur);
          if (pn.kind == NK_PARAM) {
            store<usize>(paramPtrs + ((pi * 8) as usize), pCur);
            store<usize>(slots + ((pi * 8) as usize), 0);
            pi += 1;
          }
          pCur = pn.next;
        }
        let posIdx = 0;
        aCur = n.firstChild;
        while (aCur != 0) {
          let an = changetype<AstNode>(aCur);
          let nxtA = an.next;
          an.next = 0;
          if (an.kind == NK_ASSIGN && an.op == TK_EQ && an.left != 0 && changetype<AstNode>(an.left).kind == NK_IDENT) {
            let argId = changetype<AstNode>(an.left);
            let matched = -1;
            let si = 0;
            while (si < paramCount) {
              let spn = changetype<AstNode>(load<usize>(paramPtrs + ((si * 8) as usize)));
              if (sliceEq(spn.namePtr, spn.nameLen, argId.namePtr, argId.nameLen)) {
                matched = si;
                break;
              }
              si += 1;
            }
            if (matched >= 0 && an.right != 0) {
              lowerExprInStmt(an.right, hoistBlkPtr);
              store<usize>(slots + ((matched * 8) as usize), an.right);
            }
          } else {
            lowerExprInStmt(aCur, hoistBlkPtr);
            while (posIdx < paramCount && load<usize>(slots + ((posIdx * 8) as usize)) != 0) posIdx += 1;
            if (posIdx < paramCount) {
              store<usize>(slots + ((posIdx * 8) as usize), aCur);
              posIdx += 1;
            }
          }
          aCur = nxtA;
        }
        n.firstChild = 0;
        let si = 0;
        while (si < paramCount) {
          let valPtr = load<usize>(slots + ((si * 8) as usize));
          if (valPtr == 0) {
            let spn = changetype<AstNode>(load<usize>(paramPtrs + ((si * 8) as usize)));
            if (spn.right != 0) {
              valPtr = cloneAstSubstIdent(spn.right, 0, 0, 0, 0);
              lowerExprInStmt(valPtr, hoistBlkPtr);
            }
          }
          if (valPtr != 0) appendChild(exprPtr, valPtr);
          si += 1;
        }
        return;
      }
    }
    if (isNameLit6(calId.namePtr, calId.nameLen, 101, 120, 105, 115, 116, 115) &&
        n.firstChild != 0 && changetype<AstNode>(n.firstChild).kind == NK_QUERY) {
      let qPtr = n.firstChild;
      lowerExprInStmt(qPtr, hoistBlkPtr);
      let qn = changetype<AstNode>(qPtr);
      if (qn.kind == NK_IDENT) {
        let cntBuf = alloc(32);
        let cntLen = matchElabBufCounterName(qn.namePtr, qn.nameLen, cntBuf);
        if (cntLen > 0) {
          n.kind = NK_BINARY;
          n.op = TK_GT;
          n.left = makeElabIdent(cntBuf, cntLen, n.line, n.col);
          n.right = makeElabInt(0, n.line, n.col);
          n.firstChild = 0;
          return;
        }
      }
    }
    let lbPtr = findElabLam(calId.namePtr, calId.nameLen);
    if (lbPtr != 0) {
      let lb = changetype<ElabLamBind>(lbPtr);
      let ac = n.firstChild;
      while (ac != 0) {
        lowerExprInStmt(ac, hoistBlkPtr);
        ac = changetype<AstNode>(ac).next;
      }
      calId.namePtr = lb.fnPtr;
      calId.nameLen = lb.fnLen;
      if (lb.capHead != 0 && lb.capCount > 0) {
        let capArgsHead: usize = 0;
        let capArgsTail: usize = 0;
        let cCur = lb.capHead;
        let ci = 0;
        while (cCur != 0 && ci < lb.capCount) {
          let cn = changetype<AstNode>(cCur);
          let aId = makeElabIdent(cn.namePtr, cn.nameLen, n.line, n.col);
          if (capArgsHead == 0) capArgsHead = aId;
          else changetype<AstNode>(capArgsTail).next = aId;
          capArgsTail = aId;
          cCur = cn.next;
          ci += 1;
        }
        changetype<AstNode>(capArgsTail).next = n.firstChild;
        n.firstChild = capArgsHead;
      }
      return;
    }
    if (findElabLocalType(calId.namePtr, calId.nameLen) >= 0) {
      rewriteClosureCallExpr(exprPtr, hoistBlkPtr);
      return;
    }
  }

  if (k == NK_CALL && n.left != 0 && changetype<AstNode>(n.left).kind == NK_CALL) {
    rewriteClosureCallExpr(exprPtr, hoistBlkPtr);
    return;
  }

  // Fused stream pipeline: `(lo..hi).filter(x => cond).map(x => expr).sum()` (or count/min/max/any/all/toVec)
  if (k == NK_CALL && n.left != 0 && changetype<AstNode>(n.left).kind == NK_MEMBER) {
    let mem = changetype<AstNode>(n.left);
    let termKind = matchStreamTermKind(mem.namePtr, mem.nameLen);
    if (termKind != 0 && n.firstChild == 0) {
      let curRecv: usize = mem.left;
      let mapLam: usize = 0;
      let filtLam: usize = 0;
      let walkOk = true;
      while (walkOk && curRecv != 0 && changetype<AstNode>(curRecv).kind == NK_CALL) {
        let rc = changetype<AstNode>(curRecv);
        if (rc.left != 0 && changetype<AstNode>(rc.left).kind == NK_MEMBER && rc.firstChild != 0 && changetype<AstNode>(rc.firstChild).kind == NK_LAMBDA) {
          let rm = changetype<AstNode>(rc.left);
          if (mapLam == 0 && rm.nameLen == 3 && load<u8>(rm.namePtr) == 109 && load<u8>(rm.namePtr + 1) == 97 && load<u8>(rm.namePtr + 2) == 112) {
            mapLam = rc.firstChild;
            curRecv = rm.left;
            continue;
          }
          if (isNameLit6(rm.namePtr, rm.nameLen, 102, 105, 108, 116, 101, 114)) {
            filtLam = rc.firstChild;
            curRecv = rm.left;
            continue;
          }
        }
        walkOk = false;
      }
      if (curRecv != 0 && (changetype<AstNode>(curRecv).kind == NK_RANGE || changetype<AstNode>(curRecv).kind == NK_ARRAY_LIT)) {
        lowerExprInStmt(curRecv, hoistBlkPtr);
        let tid = compTempCounter;
        compTempCounter += 1;
        let lenOutV = alloc(4);
        let vName = makeElabTempName(115, 118, 114, tid, lenOutV); // _svr_N
        let vLen = load<i32>(lenOutV);

        let bodyExpr: usize = makeElabIdent(vName, vLen, n.line, n.col);
        if (mapLam != 0) {
          let ml = changetype<AstNode>(mapLam);
          if (ml.firstChild != 0 && ml.right != 0 && changetype<AstNode>(ml.right).kind != NK_BLOCK) {
            let mp = changetype<AstNode>(ml.firstChild);
            bodyExpr = cloneAstSubstIdent(ml.right, mp.namePtr, mp.nameLen, vName, vLen);
          }
        }
        let condExpr: usize = 0;
        if (filtLam != 0) {
          let fl = changetype<AstNode>(filtLam);
          if (fl.firstChild != 0 && fl.right != 0 && changetype<AstNode>(fl.right).kind != NK_BLOCK) {
            let fp = changetype<AstNode>(fl.firstChild);
            condExpr = cloneAstSubstIdent(fl.right, fp.namePtr, fp.nameLen, vName, vLen);
          }
        }

        if (termKind == 7 && changetype<AstNode>(curRecv).kind == NK_RANGE) {
          n.kind = NK_COMP;
          n.namePtr = vName;
          n.nameLen = vLen;
          n.left = bodyExpr;
          n.right = curRecv;
          n.extra = condExpr;
          n.firstChild = 0;
          lowerExprInStmt(exprPtr, hoistBlkPtr);
          return;
        }
        if (termKind >= 1 && termKind <= 6) {
          let isF64 = termKind != 2 && termKind != 5 && termKind != 6 && isLikelyFloatExpr(bodyExpr);
          let lenOutA = alloc(4);
          let accName = makeElabTempName(115, 97, 99, tid, lenOutA); // _sac_N
          let accLen = load<i32>(lenOutA);
          let initExpr: usize = 0;
          if (termKind == 1 || termKind == 2 || termKind == 5) initExpr = makeElabFloat(0.0, n.line, n.col) if isF64 else makeElabInt(0, n.line, n.col);
          else if (termKind == 6) initExpr = makeElabInt(1, n.line, n.col);
          else if (termKind == 3) initExpr = makeElabFloat(1e300, n.line, n.col) if isF64 else makeElabInt(2147483647, n.line, n.col);
          else initExpr = makeElabFloat(-1e300, n.line, n.col) if isF64 else makeElabInt(-2147483647, n.line, n.col);
          appendChild(hoistBlkPtr, makeElabLet(accName, accLen, 0, initExpr, n.line, n.col));

          let stepStmt: usize = 0;
          if (termKind == 1 || termKind == 2) {
            let rhsV = makeElabInt(1, n.line, n.col) if termKind == 2 else bodyExpr;
            stepStmt = makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(accName, accLen, n.line, n.col), makeElabBin(TK_PLUS, makeElabIdent(accName, accLen, n.line, n.col), rhsV, n.line, n.col), n.line, n.col), n.line, n.col);
          } else if (termKind == 3 || termKind == 4) {
            let lenOutTmp = alloc(4);
            let tName = makeElabTempName(115, 116, 109, tid, lenOutTmp);
            let tLen = load<i32>(lenOutTmp);
            let letT = makeElabLet(tName, tLen, 0, bodyExpr, n.line, n.col);
            let cmpOp = TK_LT if termKind == 3 else TK_GT;
            let ifP = newNode(NK_IF, n.line, n.col);
            changetype<AstNode>(ifP).left = makeElabBin(cmpOp, makeElabIdent(tName, tLen, n.line, n.col), makeElabIdent(accName, accLen, n.line, n.col), n.line, n.col);
            changetype<AstNode>(ifP).right = makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(accName, accLen, n.line, n.col), makeElabIdent(tName, tLen, n.line, n.col), n.line, n.col), n.line, n.col);
            let bP = newNode(NK_BLOCK, n.line, n.col);
            appendChild(bP, letT);
            appendChild(bP, ifP);
            stepStmt = bP;
          } else {
            let cmpOp = TK_NEQ if termKind == 5 else TK_EQEQ;
            let bP = newNode(NK_BLOCK, n.line, n.col);
            appendChild(bP, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(accName, accLen, n.line, n.col), makeElabInt( 1 if termKind == 5 else 0, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(bP, newNode(NK_BREAK, n.line, n.col));
            let ifP = newNode(NK_IF, n.line, n.col);
            changetype<AstNode>(ifP).left = makeElabBin(cmpOp, bodyExpr, makeElabInt(0, n.line, n.col), n.line, n.col);
            changetype<AstNode>(ifP).right = bP;
            stepStmt = ifP;
          }
          let loopBlk = newNode(NK_BLOCK, n.line, n.col);
          appendChild(loopBlk, stepStmt);
          appendChild(hoistBlkPtr, buildIterLoop(vName, vLen, curRecv, condExpr, loopBlk, hoistBlkPtr, n.line, n.col));
          n.kind = NK_IDENT;
          n.namePtr = accName;
          n.nameLen = accLen;
          n.left = 0;
          n.right = 0;
          n.firstChild = 0;
          return;
        }
      }
    }
  }

  if (k == NK_CALL && n.left != 0 && changetype<AstNode>(n.left).kind == NK_OPT_MEMBER) {
    let om = changetype<AstNode>(n.left);
    lowerExprInStmt(om.left, hoistBlkPtr);
    let ac = n.firstChild;
    while (ac != 0) {
      lowerExprInStmt(ac, hoistBlkPtr);
      ac = changetype<AstNode>(ac).next;
    }
    let objPtr = om.left;
    let obj = changetype<AstNode>(objPtr);
    let baseExpr: usize = objPtr;
    let baseCond: usize = 0;
    if (obj.kind == NK_IDENT) {
      baseCond = makeElabBin(TK_NEQ, makeElabIdent(obj.namePtr, obj.nameLen, n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
    } else {
      let lenOut = alloc(4);
      let tid = compTempCounter;
      compTempCounter += 1;
      let tName = makeElabTempName(111, 112, 116, tid, lenOut);
      let tLen = load<i32>(lenOut);
      appendChild(hoistBlkPtr, makeElabLet(tName, tLen, 0, objPtr, n.line, n.col));
      baseExpr = makeElabIdent(tName, tLen, n.line, n.col);
      baseCond = makeElabBin(TK_NEQ, makeElabIdent(tName, tLen, n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
    }
    let memPtr = newNode(NK_MEMBER, n.line, n.col);
    let mem = changetype<AstNode>(memPtr);
    mem.left = baseExpr;
    mem.namePtr = om.namePtr;
    mem.nameLen = om.nameLen;
    let callCopy = newNode(NK_CALL, n.line, n.col);
    let cc = changetype<AstNode>(callCopy);
    cc.left = memPtr;
    cc.firstChild = n.firstChild;
    n.kind = NK_TERNARY;
    n.left = baseCond;
    n.right = callCopy;
    n.extra = makeElabInt(0, n.line, n.col);
    n.firstChild = 0;
    return;
  }

  if (k == NK_BINARY && n.intVal == 1) {
    if (lowerBroadcastLoop(n, n.op, n.left, n.right, false, hoistBlkPtr)) return;
  }

  if (k == NK_BINARY && n.op == TK_IN) {
    lowerExprInStmt(n.left, hoistBlkPtr);
    lowerExprInStmt(n.right, hoistBlkPtr);
    let rhs = changetype<AstNode>(n.right);
    if (rhs.kind == NK_RANGE) {
      let lhsPtr = n.left;
      let lhs = changetype<AstNode>(lhsPtr);
      let x1: usize = lhsPtr;
      let x2: usize = lhsPtr;
      if (lhs.kind != NK_IDENT && lhs.kind != NK_INT) {
        let lenOut = alloc(4);
        let tid = compTempCounter;
        compTempCounter += 1;
        let tName = makeElabTempName(105, 110, 118, tid, lenOut); // _inv_N
        let tLen = load<i32>(lenOut);
        appendChild(hoistBlkPtr, makeElabLet(tName, tLen, 0, lhsPtr, n.line, n.col));
        x1 = makeElabIdent(tName, tLen, n.line, n.col);
        x2 = makeElabIdent(tName, tLen, n.line, n.col);
      } else if (lhs.kind == NK_IDENT) {
        x2 = makeElabIdent(lhs.namePtr, lhs.nameLen, n.line, n.col);
      } else {
        x2 = makeElabInt(lhs.intVal, n.line, n.col);
      }
      let c1 = makeElabBin(TK_LTE, rhs.left, x1, n.line, n.col);
      let c2 = makeElabBin(TK_LT, x2, rhs.right, n.line, n.col);
      n.op = TK_ANDAND;
      n.left = c1;
      n.right = c2;
      return;
    }
  }

  if (k == NK_SLICE) {
    lowerExprInStmt(n.left, hoistBlkPtr);
    if (n.right != 0) lowerExprInStmt(n.right, hoistBlkPtr);
    if (n.extra != 0) lowerExprInStmt(n.extra, hoistBlkPtr);
    if (n.firstChild == 0) {
      return;
    }
    let loExpr = n.right if n.right != 0 else makeElabInt(0, n.line, n.col);
    if (n.firstChild != 0) {
      let stepExpr = n.firstChild;
      lowerExprInStmt(stepExpr, hoistBlkPtr);
      let hiExpr = n.extra if n.extra != 0 else makeElabInt(8, n.line, n.col);
      let tid = compTempCounter;
      compTempCounter += 1;
      let lenOutA = alloc(4);
      let aName = makeElabTempName(115, 108, 97, tid, lenOutA); // _sla_N
      let aLen = load<i32>(lenOutA);
      let lenOutB = alloc(4);
      let bName = makeElabTempName(115, 108, 98, tid, lenOutB); // _slb_N
      let bLen = load<i32>(lenOutB);
      let lenOutI = alloc(4);
      let iName = makeElabTempName(115, 108, 105, tid, lenOutI); // _sli_N
      let iLen = load<i32>(lenOutI);
      let lenOutK = alloc(4);
      let kName = makeElabTempName(115, 108, 107, tid, lenOutK); // _slk_N
      let kLen = load<i32>(lenOutK);

      let isF64 = isLikelyFloatExpr(n.left);
      let elemSz: i32 = 8 if isF64 else 4;
      appendChild(hoistBlkPtr, makeElabLet(aName, aLen, 0, n.left, n.line, n.col));
      let castAlloc = newNode(NK_CAST, n.line, n.col);
      changetype<AstNode>(castAlloc).left = makeElabAllocCall(makeElabInt(64 * elemSz, n.line, n.col), n.line, n.col);
      changetype<AstNode>(castAlloc).typeNode = makeElabPtrType(isF64, n.line, n.col);
      appendChild(hoistBlkPtr, makeElabLet(bName, bLen, makeElabPtrType(isF64, n.line, n.col), castAlloc, n.line, n.col));
      appendChild(hoistBlkPtr, makeElabLet(iName, iLen, 0, loExpr, n.line, n.col));
      appendChild(hoistBlkPtr, makeElabLet(kName, kLen, 0, makeElabInt(0, n.line, n.col), n.line, n.col));

      let whPtr = newNode(NK_WHILE, n.line, n.col);
      changetype<AstNode>(whPtr).left = makeElabBin(TK_LT, makeElabIdent(iName, iLen, n.line, n.col), hiExpr, n.line, n.col);
      let wBlk = newNode(NK_BLOCK, n.line, n.col);
      appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bName, bLen, makeElabIdent(kName, kLen, n.line, n.col), n.line, n.col), makeElabIdx(aName, aLen, makeElabIdent(iName, iLen, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
      appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(kName, kLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
      appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(iName, iLen, n.line, n.col), stepExpr, n.line, n.col), n.line, n.col));
      changetype<AstNode>(whPtr).right = wBlk;
      appendChild(hoistBlkPtr, whPtr);

      n.kind = NK_IDENT;
      n.namePtr = bName;
      n.nameLen = bLen;
      n.left = 0;
      n.right = 0;
      n.extra = 0;
      n.firstChild = 0;
      return;
    }
    let idxPtr = newNode(NK_INDEX, n.line, n.col);
    changetype<AstNode>(idxPtr).left = n.left;
    changetype<AstNode>(idxPtr).right = loExpr;
    n.kind = NK_UNARY;
    n.op = TK_AMP;
    n.left = idxPtr;
    n.right = 0;
    n.extra = 0;
    return;
  }

  if (k == NK_FSTR) {
    let hasInterp = false;
    let fi: i32 = 0;
    while (fi < n.nameLen) {
      if (load<u8>(n.namePtr + (fi as usize)) == 123) { hasInterp = true; break; } // '{'
      fi += 1;
    }
    if (!hasInterp) {
      n.kind = NK_STR;
      return;
    }
    let tid = compTempCounter;
    compTempCounter += 1;
    let lenOutB = alloc(4);
    let bufName = makeElabTempName(102, 115, 98, tid, lenOutB); // _fsb_N
    let bufLen = load<i32>(lenOutB);
    let lenOutP = alloc(4);
    let posName = makeElabTempName(102, 115, 112, tid, lenOutP); // _fsp_N
    let posLen = load<i32>(lenOutP);

    let castAlloc = newNode(NK_CAST, n.line, n.col);
    changetype<AstNode>(castAlloc).left = makeElabAllocCall(makeElabInt(256, n.line, n.col), n.line, n.col);
    changetype<AstNode>(castAlloc).typeNode = makeElabU8PtrType(n.line, n.col);
    appendChild(hoistBlkPtr, makeElabLet(bufName, bufLen, makeElabU8PtrType(n.line, n.col), castAlloc, n.line, n.col));
    appendChild(hoistBlkPtr, makeElabLet(posName, posLen, 0, makeElabInt(0, n.line, n.col), n.line, n.col));

    fi = 0;
    while (fi < n.nameLen) {
      let chByte = load<u8>(n.namePtr + (fi as usize));
      if (chByte == 123) { // '{'
        let start = fi + 1;
        let depthP = 0;
        let colonPos = -1;
        while (fi < n.nameLen) {
          let cb = load<u8>(n.namePtr + (fi as usize));
          if (cb == 125 && depthP == 0) break; // '}'
          if (cb == 40 || cb == 91) depthP += 1;
          else if ((cb == 41 || cb == 93) && depthP > 0) depthP -= 1;
          else if (cb == 58 && depthP == 0) colonPos = fi; // ':'
          fi += 1;
        }
        let exprEnd = colonPos if colonPos >= start else fi;
        let exprLen = exprEnd - start;
        let fmtKind = 0; // 0=auto, 1=f64, 2=str, 3=bool, 4=i32
        if (colonPos >= start && colonPos + 1 < fi) {
          let fc = load<u8>(n.namePtr + ((colonPos + 1) as usize));
          if (fc == 102) fmtKind = 1; // 'f'
          else if (fc == 115) fmtKind = 2; // 's'
          else if (fc == 98) fmtKind = 3; // 'b'
          else if (fc == 100) fmtKind = 4; // 'd'
        }
        if (exprLen > 0) {
          let subTid = compTempCounter;
          compTempCounter += 1;
          let pPos = alloc(4);
          store<i32>(pPos, 0);
          let parsedExpr = parseFstrAdd(n.namePtr + (start as usize), exprLen, pPos, n.line, n.col);
          if (fmtKind == 0) fmtKind = inferTypeKindFromAst(0, parsedExpr);
          lowerExprInStmt(parsedExpr, hoistBlkPtr);

          if (fmtKind == 2) {
            let lenOutS = alloc(4);
            let sName = makeElabTempName(102, 115, 115, subTid, lenOutS); // _fss_N
            let sLen = load<i32>(lenOutS);
            let lenOutSi = alloc(4);
            let siName = makeElabTempName(102, 115, 105, subTid, lenOutSi); // _fsi_N
            let siLen = load<i32>(lenOutSi);
            appendChild(hoistBlkPtr, makeElabLet(sName, sLen, makeElabU8PtrType(n.line, n.col), makeElabCast(parsedExpr, makeElabU8PtrType(n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(hoistBlkPtr, makeElabLet(siName, siLen, 0, makeElabInt(0, n.line, n.col), n.line, n.col));
            let sLoop = newNode(NK_WHILE, n.line, n.col);
            changetype<AstNode>(sLoop).left = makeElabBin(TK_NEQ, makeElabIdx(sName, sLen, makeElabIdent(siName, siLen, n.line, n.col), n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
            let sBlk = newNode(NK_BLOCK, n.line, n.col);
            appendChild(sBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(posName, posLen, n.line, n.col), n.line, n.col), makeElabIdx(sName, sLen, makeElabIdent(siName, siLen, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(sBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(sBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(siName, siLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
            changetype<AstNode>(sLoop).right = sBlk;
            appendChild(hoistBlkPtr, sLoop);
          } else if (fmtKind == 1) {
            let lenOutF = alloc(4);
            let fName = makeElabTempName(102, 115, 102, subTid, lenOutF); // _fsf_N
            let fLen = load<i32>(lenOutF);
            let lenOutIp = alloc(4);
            let ipName = makeElabTempName(102, 115, 113, subTid, lenOutIp); // _fsq_N
            let ipLen = load<i32>(lenOutIp);
            let lenOutFp = alloc(4);
            let fpName = makeElabTempName(102, 115, 114, subTid, lenOutFp); // _fsr_N
            let fpLen = load<i32>(lenOutFp);
            let f64Ty = newNode(NK_TYPE_NAMED, n.line, n.col);
            changetype<AstNode>(f64Ty).namePtr = makeStrName3(102, 54, 52); // "f64"
            changetype<AstNode>(f64Ty).nameLen = 3;
            appendChild(hoistBlkPtr, makeElabLet(fName, fLen, f64Ty, parsedExpr, n.line, n.col));
            let fNegIf = newNode(NK_IF, n.line, n.col);
            changetype<AstNode>(fNegIf).left = makeElabBin(TK_LT, makeElabIdent(fName, fLen, n.line, n.col), makeElabFloat(0.0, n.line, n.col), n.line, n.col);
            let fNegBlk = newNode(NK_BLOCK, n.line, n.col);
            appendChild(fNegBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(posName, posLen, n.line, n.col), n.line, n.col), makeElabInt(45, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fNegBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fNegBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(fName, fLen, n.line, n.col), makeElabBin(TK_MINUS, makeElabFloat(0.0, n.line, n.col), makeElabIdent(fName, fLen, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
            changetype<AstNode>(fNegIf).right = fNegBlk;
            appendChild(hoistBlkPtr, fNegIf);

            appendChild(hoistBlkPtr, makeElabLet(ipName, ipLen, makeElabI32Type(n.line, n.col), makeElabCast(makeElabIdent(fName, fLen, n.line, n.col), makeElabI32Type(n.line, n.col), n.line, n.col), n.line, n.col));
            let subTid2 = compTempCounter;
            compTempCounter += 1;
            emitElabIntToBuf(bufName, bufLen, posName, posLen, makeElabIdent(ipName, ipLen, n.line, n.col), hoistBlkPtr, subTid2, n.line, n.col);
            appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(posName, posLen, n.line, n.col), n.line, n.col), makeElabInt(46, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));

            let f64Ty2 = newNode(NK_TYPE_NAMED, n.line, n.col);
            changetype<AstNode>(f64Ty2).namePtr = makeStrName3(102, 54, 52);
            changetype<AstNode>(f64Ty2).nameLen = 3;
            let fracPart = makeElabBin(TK_MINUS, makeElabIdent(fName, fLen, n.line, n.col), makeElabCast(makeElabIdent(ipName, ipLen, n.line, n.col), f64Ty2, n.line, n.col), n.line, n.col);
            let scaled = makeElabBin(TK_PLUS, makeElabBin(TK_STAR, fracPart, makeElabFloat(100.0, n.line, n.col), n.line, n.col), makeElabFloat(0.5, n.line, n.col), n.line, n.col);
            appendChild(hoistBlkPtr, makeElabLet(fpName, fpLen, makeElabI32Type(n.line, n.col), makeElabCast(scaled, makeElabI32Type(n.line, n.col), n.line, n.col), n.line, n.col));
            let d10 = makeElabBin(TK_SLASH, makeElabIdent(fpName, fpLen, n.line, n.col), makeElabInt(10, n.line, n.col), n.line, n.col);
            let d1 = makeElabBin(TK_MINUS, makeElabIdent(fpName, fpLen, n.line, n.col), makeElabBin(TK_STAR, d10, makeElabInt(10, n.line, n.col), n.line, n.col), n.line, n.col);
            appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(posName, posLen, n.line, n.col), n.line, n.col), makeElabBin(TK_PLUS, makeElabInt(48, n.line, n.col), makeElabBin(TK_SLASH, makeElabIdent(fpName, fpLen, n.line, n.col), makeElabInt(10, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(posName, posLen, n.line, n.col), n.line, n.col), makeElabBin(TK_PLUS, makeElabInt(48, n.line, n.col), d1, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
          } else if (fmtKind == 3) {
            let bIf = newNode(NK_IF, n.line, n.col);
            changetype<AstNode>(bIf).left = makeElabBin(TK_NEQ, parsedExpr, makeElabInt(0, n.line, n.col), n.line, n.col);
            let tBlk = newNode(NK_BLOCK, n.line, n.col);
            appendChild(tBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(posName, posLen, n.line, n.col), n.line, n.col), makeElabInt(116, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(tBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabBin(TK_PLUS, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col), makeElabInt(114, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(tBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabBin(TK_PLUS, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(2, n.line, n.col), n.line, n.col), n.line, n.col), makeElabInt(117, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(tBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabBin(TK_PLUS, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(3, n.line, n.col), n.line, n.col), n.line, n.col), makeElabInt(101, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(tBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(4, n.line, n.col), n.line, n.col), n.line, n.col));
            let fBlk = newNode(NK_BLOCK, n.line, n.col);
            appendChild(fBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(posName, posLen, n.line, n.col), n.line, n.col), makeElabInt(102, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabBin(TK_PLUS, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col), makeElabInt(97, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabBin(TK_PLUS, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(2, n.line, n.col), n.line, n.col), n.line, n.col), makeElabInt(108, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabBin(TK_PLUS, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(3, n.line, n.col), n.line, n.col), n.line, n.col), makeElabInt(115, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabBin(TK_PLUS, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(4, n.line, n.col), n.line, n.col), n.line, n.col), makeElabInt(101, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(5, n.line, n.col), n.line, n.col), n.line, n.col));
            changetype<AstNode>(bIf).right = tBlk;
            changetype<AstNode>(bIf).extra = fBlk;
            appendChild(hoistBlkPtr, bIf);
          } else {
            emitElabIntToBuf(bufName, bufLen, posName, posLen, parsedExpr, hoistBlkPtr, subTid, n.line, n.col);
          }
        }
        if (fi < n.nameLen) fi += 1;
        continue;
      }
      appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(posName, posLen, n.line, n.col), n.line, n.col), makeElabInt(chByte as i32, n.line, n.col), n.line, n.col), n.line, n.col));
      appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(posName, posLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
      fi += 1;
    }
    appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(posName, posLen, n.line, n.col), n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col), n.line, n.col));
    n.kind = NK_IDENT;
    n.namePtr = bufName;
    n.nameLen = bufLen;
    return;
  }

  if (k == NK_LAMBDA && gElabProgPtr != 0) {
    let tid = compTempCounter;
    compTempCounter += 1;
    let lenOut = alloc(4);
    let fnName = makeElabTempName(108, 97, 109, tid, lenOut); // _lam_N
    let fnLen = load<i32>(lenOut);

    let fnPtr = newNode(NK_FN, n.line, n.col);
    let fnN = changetype<AstNode>(fnPtr);
    fnN.namePtr = fnName;
    fnN.nameLen = fnLen;
    // Collect free captured variables from body
    let capHeadPtr = alloc(4);
    store<usize>(capHeadPtr, 0);
    if (n.right != 0 && changetype<AstNode>(n.right).kind != NK_BLOCK) {
      collectFreeIdentsInExpr(n.right, n.firstChild, gElabProgPtr, capHeadPtr);
    }
    let capHead: usize = load<usize>(capHeadPtr);
    // Ensure all params have a typeNode (default i32)
    let pCur = n.firstChild;
    while (pCur != 0) {
      let pn = changetype<AstNode>(pCur);
      if (pn.typeNode == 0) {
        let tyP = newNode(NK_TYPE_NAMED, pn.line, pn.col);
        changetype<AstNode>(tyP).namePtr = makeStrName3(105, 51, 50); // "i32"
        changetype<AstNode>(tyP).nameLen = 3;
        pn.typeNode = tyP;
      }
      pCur = pn.next;
    }
    let capCount = 0;
    let origParamCount = 0;
    let opC = n.firstChild;
    while (opC != 0) {
      origParamCount += 1;
      opC = changetype<AstNode>(opC).next;
    }
    if (capHead != 0) {
      let cTail = capHead;
      capCount = 1;
      while (changetype<AstNode>(cTail).next != 0) {
        cTail = changetype<AstNode>(cTail).next;
        capCount += 1;
      }
      changetype<AstNode>(cTail).next = n.firstChild;
      fnN.firstChild = capHead;
    } else {
      fnN.firstChild = n.firstChild;
    }
    // Default return type i32
    let retTy = makeElabI32Type(n.line, n.col);
    fnN.extra = retTy;

    let savedLamH = gElabLamHead;
    let savedLocH = gElabLocalHead;
    gElabLamHead = 0;
    gElabLocalHead = 0;
    let lpC = fnN.firstChild;
    while (lpC != 0) {
      let lpn = changetype<AstNode>(lpC);
      recordElabLocal(lpn.namePtr, lpn.nameLen, lpn.typeNode, 0);
      lpC = lpn.next;
    }
    if (n.right != 0 && changetype<AstNode>(n.right).kind == NK_BLOCK) {
      lowerStmtNode(n.right);
      fnN.right = n.right;
    } else {
      let blk = newNode(NK_BLOCK, n.line, n.col);
      let ret = newNode(NK_RETURN, n.line, n.col);
      changetype<AstNode>(ret).left = n.right;
      appendChild(blk, ret);
      lowerStmtNode(blk);
      fnN.right = blk;
    }
    gElabLamHead = savedLamH;
    gElabLocalHead = savedLocH;
    appendChild(gElabProgPtr, fnPtr);

    // Emit box trampoline _lmb_N(framePtr: ptr<i32>): i32 -> _lam_N(_env[1..], frame[1..])
    let lenOutB = alloc(4);
    let boxFnName = makeElabTempName(108, 109, 98, tid, lenOutB); // _lmb_N
    let boxFnLen = load<i32>(lenOutB);
    let lenOutFr = alloc(4);
    let frName = makeElabTempName(102, 114, 109, tid, lenOutFr); // _frm_N
    let frLen = load<i32>(lenOutFr);
    let lenOutEn = alloc(4);
    let enName = makeElabTempName(101, 110, 118, tid, lenOutEn); // _env_N
    let enLen = load<i32>(lenOutEn);

    let boxFnPtr = newNode(NK_FN, n.line, n.col);
    let boxFn = changetype<AstNode>(boxFnPtr);
    boxFn.namePtr = boxFnName;
    boxFn.nameLen = boxFnLen;
    let frParam = newNode(NK_PARAM, n.line, n.col);
    changetype<AstNode>(frParam).namePtr = frName;
    changetype<AstNode>(frParam).nameLen = frLen;
    changetype<AstNode>(frParam).typeNode = makeElabI64PtrType(n.line, n.col);
    boxFn.firstChild = frParam;
    boxFn.extra = makeElabI32Type(n.line, n.col);
    let boxBlk = newNode(NK_BLOCK, n.line, n.col);
    if (capCount > 0) {
      appendChild(boxBlk, makeElabLet(enName, enLen, makeElabI64PtrType(n.line, n.col), makeElabCast(makeElabCast(makeElabIdx(frName, frLen, makeElabInt(0, n.line, n.col), n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col), makeElabI64PtrType(n.line, n.col), n.line, n.col), n.line, n.col));
    }
    let fwdCall = newNode(NK_CALL, n.line, n.col);
    changetype<AstNode>(fwdCall).left = makeElabIdent(fnName, fnLen, n.line, n.col);
    let ci = 1;
    while (ci <= capCount) {
      appendChild(fwdCall, makeElabCast(makeElabIdx(enName, enLen, makeElabInt(ci, n.line, n.col), n.line, n.col), makeElabI32Type(n.line, n.col), n.line, n.col));
      ci += 1;
    }
    let pi = 1;
    while (pi <= origParamCount) {
      appendChild(fwdCall, makeElabCast(makeElabIdx(frName, frLen, makeElabInt(pi, n.line, n.col), n.line, n.col), makeElabI32Type(n.line, n.col), n.line, n.col));
      pi += 1;
    }
    let boxRet = newNode(NK_RETURN, n.line, n.col);
    changetype<AstNode>(boxRet).left = fwdCall;
    appendChild(boxBlk, boxRet);
    boxFn.right = boxBlk;
    appendChild(gElabProgPtr, boxFnPtr);

    if (hoistBlkPtr != 0) {
      let lenOutCb = alloc(4);
      let cbName = makeElabTempName(99, 108, 98, tid, lenOutCb); // _clb_N
      let cbLen = load<i32>(lenOutCb);
      appendChild(hoistBlkPtr, makeElabLet(cbName, cbLen, makeElabI64PtrType(n.line, n.col), makeElabCast(makeElabAllocCall(makeElabInt((1 + capCount) * 8, n.line, n.col), n.line, n.col), makeElabI64PtrType(n.line, n.col), n.line, n.col), n.line, n.col));
      let faName = makeStrLitBuf(102, 110, 65, 100, 100, 114, 0, 0, 0, 0, 0, 0, 0, 6); // "fnAddr"
      let faCall = makeElabCall1(faName, 6, makeElabIdent(boxFnName, boxFnLen, n.line, n.col), n.line, n.col);
      appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(cbName, cbLen, makeElabInt(0, n.line, n.col), n.line, n.col), makeElabCast(faCall, makeElabI64Type(n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
      let cc = capHead;
      let idxC = 1;
      while (cc != 0 && idxC <= capCount) {
        let cn = changetype<AstNode>(cc);
        appendChild(hoistBlkPtr, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(cbName, cbLen, makeElabInt(idxC, n.line, n.col), n.line, n.col), makeElabCast(makeElabIdent(cn.namePtr, cn.nameLen, n.line, n.col), makeElabI64Type(n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        cc = cn.next;
        idxC += 1;
      }
      n.kind = NK_CAST;
      n.left = makeElabIdent(cbName, cbLen, n.line, n.col);
      n.typeNode = makeElabUsizeType(n.line, n.col);
      n.extPtr = fnName;
      n.extLen = fnLen;
      n.extra = capHead;
      n.intVal = capCount;
      n.firstChild = 0;
      n.right = 0;
    } else {
      n.kind = NK_IDENT;
      n.namePtr = fnName;
      n.nameLen = fnLen;
      n.extra = capHead;
      n.intVal = capCount;
      n.firstChild = 0;
      n.right = 0;
    }
    return;
  }

  if ((k == NK_CAST || k == NK_IS) && n.typeNode != 0) {
    lowerTupleTypeNode(n.typeNode);
  }

  if (k == NK_INDEX && n.left != 0 && n.right != 0 && changetype<AstNode>(n.right).kind == NK_INT) {
    lowerExprInStmt(n.left, hoistBlkPtr);
    let nl = changetype<AstNode>(n.left);
    let isTupIdx = (nl.kind == NK_RECORD_LIT && nl.left != 0 && isTupStructName(changetype<AstNode>(nl.left).namePtr, changetype<AstNode>(nl.left).nameLen)) ||
      (nl.kind == NK_IDENT && findElabLocalType(nl.namePtr, nl.nameLen) == 4);
    if (isTupIdx) {
      let mLenOut = alloc(4);
      let mPtr = makeTupFieldName(changetype<AstNode>(n.right).intVal, mLenOut);
      n.kind = NK_MEMBER;
      n.namePtr = mPtr;
      n.nameLen = load<i32>(mLenOut);
      n.right = 0;
      return;
    }
  }

  if (k == NK_INDEX && n.left != 0 && n.right != 0 && isFilterPredExpr(n.right)) {
    let itBuf = alloc(2);
    store<u8>(itBuf, 105);
    store<u8>(itBuf + 1, 116);
    let qWhere = newNode(NK_QUERY, n.line, n.col);
    changetype<AstNode>(qWhere).op = 1;
    changetype<AstNode>(qWhere).left = n.right;
    n.kind = NK_QUERY;
    n.intVal = 0;
    n.namePtr = itBuf;
    n.nameLen = 2;
    n.right = makeElabIdent(itBuf, 2, n.line, n.col);
    n.firstChild = qWhere;
    lowerExprInStmt(exprPtr, hoistBlkPtr);
    return;
  }

  if ((k == NK_PATH_REC || k == NK_PATH_INV) && n.left != 0) {
    lowerExprInStmt(n.left, hoistBlkPtr);
    let qrName = alloc(11);
    store<u8>(qrName, 113); store<u8>(qrName + 1, 103); store<u8>(qrName + 2, 114);
    store<u8>(qrName + 3, 97); store<u8>(qrName + 4, 112); store<u8>(qrName + 5, 104);
    store<u8>(qrName + 6, 82); store<u8>(qrName + 7, 101); store<u8>(qrName + 8, 97);
    store<u8>(qrName + 9, 99); store<u8>(qrName + 10, 104);
    let qiName = alloc(8);
    store<u8>(qiName, 113); store<u8>(qiName + 1, 103); store<u8>(qiName + 2, 114);
    store<u8>(qiName + 3, 97); store<u8>(qiName + 4, 112); store<u8>(qiName + 5, 104);
    store<u8>(qiName + 6, 73); store<u8>(qiName + 7, 110);
    let hasFn = (gElabProgPtr != 0 && hasFnByName(gElabProgPtr, qrName, 11)) if k == NK_PATH_REC else (gElabProgPtr != 0 && hasFnByName(gElabProgPtr, qiName, 8));
    if (hasFn) {
      let baseNode = changetype<AstNode>(n.left);
      let gpExpr: usize = makeElabInt(0, n.line, n.col);
      let startExpr: usize = n.left;
      if ((baseNode.kind == NK_INDEX || baseNode.kind == NK_MEMBER) && baseNode.left != 0) {
        gpExpr = baseNode.left;
        startExpr = baseNode.right if baseNode.kind == NK_INDEX else makeElabInt(0, n.line, n.col);
      }
      let tid = compTempCounter;
      compTempCounter += 1;
      let lenOutB = alloc(4);
      let pName = makeElabTempName(112, 98, 102, tid, lenOutB); // _pbf_N
      let pLen = load<i32>(lenOutB);
      let lenOutI = alloc(4);
      let iName = makeElabTempName(112, 105, 120, tid, lenOutI); // _pix_N
      let iLen = load<i32>(lenOutI);
      let castAlloc = newNode(NK_CAST, n.line, n.col);
      changetype<AstNode>(castAlloc).left = makeElabAllocCall(makeElabInt(256, n.line, n.col), n.line, n.col);
      changetype<AstNode>(castAlloc).typeNode = makeElabPtrType(false, n.line, n.col);
      appendChild(hoistBlkPtr, makeElabLet(pName, pLen, makeElabPtrType(false, n.line, n.col), castAlloc, n.line, n.col));
      let callP = newNode(NK_CALL, n.line, n.col);
      changetype<AstNode>(callP).left = makeElabIdent(qrName, 11, n.line, n.col) if k == NK_PATH_REC else makeElabIdent(qiName, 8, n.line, n.col);
      let lblNode = newNode(NK_STR, n.line, n.col);
      if (k == NK_PATH_REC && n.op == 1) {
        let starBuf = alloc(1);
        store<u8>(starBuf, 42);
        changetype<AstNode>(lblNode).namePtr = starBuf;
        changetype<AstNode>(lblNode).nameLen = 1;
      } else {
        changetype<AstNode>(lblNode).namePtr = n.namePtr;
        changetype<AstNode>(lblNode).nameLen = n.nameLen;
      }
      let lblCast = makeElabCast(lblNode, makeElabUsizeType(n.line, n.col), n.line, n.col);
      let lblLenNode = makeElabInt( 1 if (k == NK_PATH_REC && n.op == 1) else n.nameLen, n.line, n.col);
      appendChild(callP, gpExpr);
      appendChild(callP, startExpr);
      appendChild(callP, lblCast);
      appendChild(callP, lblLenNode);
      if (k == NK_PATH_REC) {
        appendChild(callP, makeElabInt(64, n.line, n.col));
      }
      appendChild(callP, makeElabIdent(pName, pLen, n.line, n.col));
      appendChild(hoistBlkPtr, makeElabLet(iName, iLen, 0, callP, n.line, n.col));
      n.kind = NK_IDENT;
      n.namePtr = pName;
      n.nameLen = pLen;
      n.left = 0;
      n.right = 0;
      return;
    }
  }

  if (k == NK_QUERY) {
    // Handles both `from x in src [join/where/group/order/limit] select expr` (intVal==0)
    // and SPARQL/Datalog `query { a in src1; b in src2; where cond; select expr }` (intVal==1)
    if (n.left != 0) lowerExprInStmt(n.left, hoistBlkPtr);
    if (n.right != 0) lowerExprInStmt(n.right, hoistBlkPtr);
    let condExpr: usize = 0;
    let havingExpr: usize = 0;
    let limitExpr: usize = 0;
    let offsetExpr: usize = 0;
    let orderExpr: usize = 0;
    let orderDesc: i32 = 0;
    let groupKeyExpr: usize = 0;
    let groupVarPtr: usize = 0;
    let groupVarLen: i32 = 0;
    let joinNode: usize = 0;
    let optJoinNode: usize = 0;
    let letHead: usize = 0;
    let letTail: usize = 0;
    let extraFromNode: usize = 0;
    let isDistinct: i32 = 1 if n.intVal == 2 else 0;
    let cl = n.firstChild;
    while (cl != 0) {
      let cn = changetype<AstNode>(cl);
      let cNext = cn.next;
      if (cn.op == 1 && cn.left != 0) {
        lowerExprInStmt(cn.left, hoistBlkPtr);
        if (condExpr == 0) condExpr = cn.left;
        else condExpr = makeElabBin(TK_ANDAND, condExpr, cn.left, n.line, n.col);
      } else if (cn.op == 2) {
        if (cn.left != 0) lowerExprInStmt(cn.left, hoistBlkPtr);
        if (cn.right != 0) lowerExprInStmt(cn.right, hoistBlkPtr);
        joinNode = cl;
      } else if (cn.op == 3 && cn.left != 0) {
        lowerExprInStmt(cn.left, hoistBlkPtr);
        groupKeyExpr = cn.left;
        groupVarPtr = cn.namePtr;
        groupVarLen = cn.nameLen;
      } else if (cn.op == 4 && cn.left != 0) {
        lowerExprInStmt(cn.left, hoistBlkPtr);
        orderExpr = cn.left;
        orderDesc = cn.intVal;
      } else if (cn.op == 5 && cn.left != 0) {
        lowerExprInStmt(cn.left, hoistBlkPtr);
        limitExpr = cn.left;
      } else if (cn.op == 6 && cn.left != 0) {
        let e6 = changetype<AstNode>(cn.left);
        if (e6.kind == NK_BINARY && e6.op == TK_IN && e6.right != 0) {
          lowerExprInStmt(e6.right, hoistBlkPtr);
        } else {
          lowerExprInStmt(cn.left, hoistBlkPtr);
          extraFromNode = cl;
        }
      } else if (cn.op == 7 && cn.left != 0) {
        lowerExprInStmt(cn.left, hoistBlkPtr);
        let lp = makeElabLet(cn.namePtr, cn.nameLen, 0, cn.left, n.line, n.col);
        if (letHead == 0) letHead = lp;
        else changetype<AstNode>(letTail).next = lp;
        letTail = lp;
      } else if (cn.op == 8) {
        if (cn.left != 0) lowerExprInStmt(cn.left, hoistBlkPtr);
        if (cn.right != 0) lowerExprInStmt(cn.right, hoistBlkPtr);
        optJoinNode = cl;
      } else if (cn.op == 9 && cn.left != 0) {
        lowerExprInStmt(cn.left, hoistBlkPtr);
        if (havingExpr == 0) havingExpr = cn.left;
        else havingExpr = makeElabBin(TK_ANDAND, havingExpr, cn.left, n.line, n.col);
      } else if (cn.op == 10 && cn.left != 0) {
        lowerExprInStmt(cn.left, hoistBlkPtr);
        offsetExpr = cn.left;
      }
      cl = cNext;
    }

    // Graph query mode: `query { a in src1; b in src2; where cond; select expr }`
    if (n.intVal == 1 && n.right != 0) {
      let tid = compTempCounter;
      compTempCounter += 1;
      let lenOutB = alloc(4);
      let bufName = makeElabTempName(103, 98, 102, tid, lenOutB); // _gbf_N
      let bufLen = load<i32>(lenOutB);
      let lenOutI = alloc(4);
      let idxName = makeElabTempName(103, 105, 120, tid, lenOutI); // _gix_N
      let idxLen = load<i32>(lenOutI);
      let isF64 = isLikelyFloatExpr(n.right);
      let elemSz = 8 if isF64 else 4;
      let castAlloc = newNode(NK_CAST, n.line, n.col);
      changetype<AstNode>(castAlloc).left = makeElabAllocCall(makeElabInt(64 * elemSz, n.line, n.col), n.line, n.col);
      changetype<AstNode>(castAlloc).typeNode = makeElabPtrType(isF64, n.line, n.col);
      appendChild(hoistBlkPtr, makeElabLet(bufName, bufLen, makeElabPtrType(isF64, n.line, n.col), castAlloc, n.line, n.col));
      appendChild(hoistBlkPtr, makeElabLet(idxName, idxLen, 0, makeElabInt(0, n.line, n.col), n.line, n.col));

      let innerBlk = newNode(NK_BLOCK, n.line, n.col);
      appendChild(innerBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(idxName, idxLen, n.line, n.col), n.line, n.col), n.right, n.line, n.col), n.line, n.col));
      appendChild(innerBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(idxName, idxLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
      let curStmt: usize = innerBlk;
      if (condExpr != 0) {
        let ifP = newNode(NK_IF, n.line, n.col);
        changetype<AstNode>(ifP).left = condExpr;
        changetype<AstNode>(ifP).right = curStmt;
        curStmt = ifP;
      }
      // Wrap in reverse order of `op == 6` (`var in iter`) clauses
      let cArr = alloc(64);
      let cCnt = 0;
      cl = n.firstChild;
      while (cl != 0 && cCnt < 8) {
        let cn = changetype<AstNode>(cl);
        if (cn.op == 6 && cn.left != 0 && changetype<AstNode>(cn.left).kind == NK_BINARY && changetype<AstNode>(cn.left).op == TK_IN) {
          store<usize>(cArr + ((cCnt * 8) as usize), cn.left);
          cCnt += 1;
        }
        cl = cn.next;
      }
      while (cCnt > 0) {
        cCnt -= 1;
        let inBin = changetype<AstNode>(load<usize>(cArr + ((cCnt * 8) as usize)));
        let vId = changetype<AstNode>(inBin.left);
        if (vId.kind == NK_IDENT) {
          curStmt = buildIterLoop(vId.namePtr, vId.nameLen, inBin.right, 0, curStmt, hoistBlkPtr, n.line, n.col);
        }
      }
      appendChild(hoistBlkPtr, curStmt);
      n.kind = NK_IDENT;
      n.namePtr = bufName;
      n.nameLen = bufLen;
      n.left = 0;
      n.right = 0;
      n.firstChild = 0;
      return;
    }

    // Fast path for simple range query without join/group/order/let/optional/distinct/having/offset
    if (joinNode == 0 && optJoinNode == 0 && letHead == 0 && extraFromNode == 0 && isDistinct == 0 && groupKeyExpr == 0 && orderExpr == 0 && havingExpr == 0 && offsetExpr == 0 && n.left != 0 && changetype<AstNode>(n.left).kind == NK_RANGE && n.right != 0) {
      n.kind = NK_COMP;
      let srcIter = n.left;
      let selExpr = n.right;
      n.left = selExpr;
      n.right = srcIter;
      n.extra = condExpr;
      n.typeNode = limitExpr;
      n.firstChild = 0;
      lowerExprInStmt(exprPtr, hoistBlkPtr);
      return;
    }

    // General SQL/LINQ/FLWOR path: supports array/range, join..on, where, group by..into, order by..asc/desc, limit
    if (n.left != 0 && n.right != 0) {
      let tid = compTempCounter;
      compTempCounter += 1;
      let lenOutB = alloc(4);
      let bufName = makeElabTempName(113, 98, 102, tid, lenOutB); // _qbf_N
      let bufLen = load<i32>(lenOutB);
      let lenOutI = alloc(4);
      let idxName = makeElabTempName(113, 105, 110, tid, lenOutI); // _qin_N
      let idxLen = load<i32>(lenOutI);
      let isF64 = isLikelyFloatExpr(n.right);
      let elemSz = 8 if isF64 else 4;
      let castAlloc = newNode(NK_CAST, n.line, n.col);
      changetype<AstNode>(castAlloc).left = makeElabAllocCall(makeElabInt(64 * elemSz, n.line, n.col), n.line, n.col);
      changetype<AstNode>(castAlloc).typeNode = makeElabPtrType(isF64, n.line, n.col);
      appendChild(hoistBlkPtr, makeElabLet(bufName, bufLen, makeElabPtrType(isF64, n.line, n.col), castAlloc, n.line, n.col));
      appendChild(hoistBlkPtr, makeElabLet(idxName, idxLen, 0, makeElabInt(0, n.line, n.col), n.line, n.col));

      if (groupKeyExpr != 0) {
        // Open-addressed group-by table (cap = 64)
        let lenOutGK = alloc(4); let gkName = makeElabTempName(103, 107, 115, tid, lenOutGK); let gkLen = load<i32>(lenOutGK);
        let lenOutGC = alloc(4); let gcName = makeElabTempName(103, 99, 110, tid, lenOutGC); let gcLen = load<i32>(lenOutGC);
        let lenOutGS = alloc(4); let gsName = makeElabTempName(103, 115, 109, tid, lenOutGS); let gsLen = load<i32>(lenOutGS);
        let lenOutGU = alloc(4); let guName = makeElabTempName(103, 117, 115, tid, lenOutGU); let guLen = load<i32>(lenOutGU);
        let lenOutGMn = alloc(4); let gmnName = makeElabTempName(103, 109, 110, tid, lenOutGMn); let gmnLen = load<i32>(lenOutGMn);
        let lenOutGMx = alloc(4); let gmxName = makeElabTempName(103, 109, 120, tid, lenOutGMx); let gmxLen = load<i32>(lenOutGMx);
        let pI32 = makeElabPtrType(false, n.line, n.col);
        let cGK = newNode(NK_CAST, n.line, n.col); changetype<AstNode>(cGK).left = makeElabAllocCall(makeElabInt(256, n.line, n.col), n.line, n.col); changetype<AstNode>(cGK).typeNode = makeElabPtrType(false, n.line, n.col);
        let cGC = newNode(NK_CAST, n.line, n.col); changetype<AstNode>(cGC).left = makeElabAllocCall(makeElabInt(256, n.line, n.col), n.line, n.col); changetype<AstNode>(cGC).typeNode = makeElabPtrType(false, n.line, n.col);
        let cGS = newNode(NK_CAST, n.line, n.col); changetype<AstNode>(cGS).left = makeElabAllocCall(makeElabInt(256, n.line, n.col), n.line, n.col); changetype<AstNode>(cGS).typeNode = makeElabPtrType(false, n.line, n.col);
        let cGU = newNode(NK_CAST, n.line, n.col); changetype<AstNode>(cGU).left = makeElabAllocCall(makeElabInt(256, n.line, n.col), n.line, n.col); changetype<AstNode>(cGU).typeNode = pI32;
        let cGMn = newNode(NK_CAST, n.line, n.col); changetype<AstNode>(cGMn).left = makeElabAllocCall(makeElabInt(256, n.line, n.col), n.line, n.col); changetype<AstNode>(cGMn).typeNode = makeElabPtrType(false, n.line, n.col);
        let cGMx = newNode(NK_CAST, n.line, n.col); changetype<AstNode>(cGMx).left = makeElabAllocCall(makeElabInt(256, n.line, n.col), n.line, n.col); changetype<AstNode>(cGMx).typeNode = makeElabPtrType(false, n.line, n.col);
        appendChild(hoistBlkPtr, makeElabLet(gkName, gkLen, makeElabPtrType(false, n.line, n.col), cGK, n.line, n.col));
        appendChild(hoistBlkPtr, makeElabLet(gcName, gcLen, makeElabPtrType(false, n.line, n.col), cGC, n.line, n.col));
        appendChild(hoistBlkPtr, makeElabLet(gsName, gsLen, makeElabPtrType(false, n.line, n.col), cGS, n.line, n.col));
        appendChild(hoistBlkPtr, makeElabLet(guName, guLen, makeElabPtrType(false, n.line, n.col), cGU, n.line, n.col));
        appendChild(hoistBlkPtr, makeElabLet(gmnName, gmnLen, makeElabPtrType(false, n.line, n.col), cGMn, n.line, n.col));
        appendChild(hoistBlkPtr, makeElabLet(gmxName, gmxLen, makeElabPtrType(false, n.line, n.col), cGMx, n.line, n.col));
        // Zero used array
        let lenOutZ = alloc(4); let zName = makeElabTempName(103, 122, 105, tid, lenOutZ); let zLen = load<i32>(lenOutZ);
        appendChild(hoistBlkPtr, buildRangeLoop(zName, zLen, makeElabInt(0, n.line, n.col), makeElabInt(64, n.line, n.col), 0, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(guName, guLen, makeElabIdent(zName, zLen, n.line, n.col), n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));

        // Insert/accumulate loop body
        let lenOutKv = alloc(4); let kvName = makeElabTempName(103, 107, 118, tid, lenOutKv); let kvLen = load<i32>(lenOutKv);
        let lenOutSl = alloc(4); let slName = makeElabTempName(103, 115, 108, tid, lenOutSl); let slLen = load<i32>(lenOutSl);
        let lenOutGd = alloc(4); let gdName = makeElabTempName(103, 103, 100, tid, lenOutGd); let gdLen = load<i32>(lenOutGd);
        let insBlk = newNode(NK_BLOCK, n.line, n.col);
        appendChild(insBlk, makeElabLet(kvName, kvLen, 0, groupKeyExpr, n.line, n.col));
        appendChild(insBlk, makeElabLet(slName, slLen, 0, makeElabBin(TK_AMP, makeElabIdent(kvName, kvLen, n.line, n.col), makeElabInt(63, n.line, n.col), n.line, n.col), n.line, n.col));
        let probeBody = newNode(NK_BLOCK, n.line, n.col);
        // if (gu[sl] == 0) { gu[sl] = 1; gk[sl] = kv; gc[sl] = 1; gs[sl] = kv; break; }
        let ifNew = newNode(NK_IF, n.line, n.col);
        changetype<AstNode>(ifNew).left = makeElabBin(TK_EQEQ, makeElabIdx(guName, guLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
        let bNew = newNode(NK_BLOCK, n.line, n.col);
        appendChild(bNew, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(guName, guLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bNew, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gkName, gkLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), makeElabIdent(kvName, kvLen, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bNew, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gcName, gcLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bNew, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gsName, gsLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), makeElabIdent(kvName, kvLen, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bNew, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gmnName, gmnLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), makeElabIdent(kvName, kvLen, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bNew, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gmxName, gmxLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), makeElabIdent(kvName, kvLen, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bNew, newNode(NK_BREAK, n.line, n.col));
        changetype<AstNode>(ifNew).right = bNew;
        appendChild(probeBody, ifNew);
        // if (gk[sl] == kv) { gc[sl] += 1; gs[sl] += kv; if (kv < gmn[sl]) gmn[sl] = kv; if (kv > gmx[sl]) gmx[sl] = kv; break; }
        let ifHit = newNode(NK_IF, n.line, n.col);
        changetype<AstNode>(ifHit).left = makeElabBin(TK_EQEQ, makeElabIdx(gkName, gkLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), makeElabIdent(kvName, kvLen, n.line, n.col), n.line, n.col);
        let bHit = newNode(NK_BLOCK, n.line, n.col);
        appendChild(bHit, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdx(gcName, gcLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bHit, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdx(gsName, gsLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), makeElabIdent(kvName, kvLen, n.line, n.col), n.line, n.col), n.line, n.col));
        let ifMn = newNode(NK_IF, n.line, n.col);
        changetype<AstNode>(ifMn).left = makeElabBin(TK_LT, makeElabIdent(kvName, kvLen, n.line, n.col), makeElabIdx(gmnName, gmnLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), n.line, n.col);
        changetype<AstNode>(ifMn).right = makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gmnName, gmnLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), makeElabIdent(kvName, kvLen, n.line, n.col), n.line, n.col), n.line, n.col);
        appendChild(bHit, ifMn);
        let ifMx = newNode(NK_IF, n.line, n.col);
        changetype<AstNode>(ifMx).left = makeElabBin(TK_GT, makeElabIdent(kvName, kvLen, n.line, n.col), makeElabIdx(gmxName, gmxLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), n.line, n.col);
        changetype<AstNode>(ifMx).right = makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gmxName, gmxLen, makeElabIdent(slName, slLen, n.line, n.col), n.line, n.col), makeElabIdent(kvName, kvLen, n.line, n.col), n.line, n.col), n.line, n.col);
        appendChild(bHit, ifMx);
        appendChild(bHit, newNode(NK_BREAK, n.line, n.col));
        changetype<AstNode>(ifHit).right = bHit;
        appendChild(probeBody, ifHit);
        appendChild(probeBody, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(slName, slLen, n.line, n.col), makeElabBin(TK_AMP, makeElabBin(TK_PLUS, makeElabIdent(slName, slLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), makeElabInt(63, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(insBlk, buildRangeLoop(gdName, gdLen, makeElabInt(0, n.line, n.col), makeElabInt(64, n.line, n.col), 0, probeBody, n.line, n.col));

        let curStmt: usize = insBlk;
        if (joinNode != 0) {
          let jn = changetype<AstNode>(joinNode);
          let jBody = curStmt;
          if (jn.right != 0) {
            let jIf = newNode(NK_IF, n.line, n.col);
            changetype<AstNode>(jIf).left = jn.right;
            changetype<AstNode>(jIf).right = jBody;
            jBody = jIf;
          }
          curStmt = buildIterLoop(jn.namePtr, jn.nameLen, jn.left, 0, jBody, hoistBlkPtr, n.line, n.col);
        }
        appendChild(hoistBlkPtr, buildIterLoop(n.namePtr, n.nameLen, n.left, condExpr, curStmt, hoistBlkPtr, n.line, n.col));

        // Collect grouped rows into _qbf_N
        let lenOutGi = alloc(4); let giName = makeElabTempName(103, 105, 116, tid, lenOutGi); let giLen = load<i32>(lenOutGi);
        let selSub = cloneAstSubstGroup(n.right, groupVarPtr, groupVarLen, makeElabIdx(gkName, gkLen, makeElabIdent(giName, giLen, n.line, n.col), n.line, n.col), makeElabIdx(gcName, gcLen, makeElabIdent(giName, giLen, n.line, n.col), n.line, n.col), makeElabIdx(gsName, gsLen, makeElabIdent(giName, giLen, n.line, n.col), n.line, n.col), makeElabIdx(gmnName, gmnLen, makeElabIdent(giName, giLen, n.line, n.col), n.line, n.col), makeElabIdx(gmxName, gmxLen, makeElabIdent(giName, giLen, n.line, n.col), n.line, n.col)) if groupVarPtr != 0 else n.right;
        let colBlk = newNode(NK_BLOCK, n.line, n.col);
        appendChild(colBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(idxName, idxLen, n.line, n.col), n.line, n.col), selSub, n.line, n.col), n.line, n.col));
        appendChild(colBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(idxName, idxLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
        let colStmt: usize = colBlk;
        if (havingExpr != 0) {
          let havSub = cloneAstSubstGroup(havingExpr, groupVarPtr, groupVarLen, makeElabIdx(gkName, gkLen, makeElabIdent(giName, giLen, n.line, n.col), n.line, n.col), makeElabIdx(gcName, gcLen, makeElabIdent(giName, giLen, n.line, n.col), n.line, n.col), makeElabIdx(gsName, gsLen, makeElabIdent(giName, giLen, n.line, n.col), n.line, n.col), makeElabIdx(gmnName, gmnLen, makeElabIdent(giName, giLen, n.line, n.col), n.line, n.col), makeElabIdx(gmxName, gmxLen, makeElabIdent(giName, giLen, n.line, n.col), n.line, n.col)) if groupVarPtr != 0 else havingExpr;
          let havIf = newNode(NK_IF, n.line, n.col);
          changetype<AstNode>(havIf).left = havSub;
          changetype<AstNode>(havIf).right = colBlk;
          colStmt = havIf;
        }
        appendChild(hoistBlkPtr, buildRangeLoop(giName, giLen, makeElabInt(0, n.line, n.col), makeElabInt(64, n.line, n.col), makeElabBin(TK_NEQ, makeElabIdx(guName, guLen, makeElabIdent(giName, giLen, n.line, n.col), n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col), colStmt, n.line, n.col));
      } else {
        // Non-grouped `from ... [join ...] [where ...] [order by ...] [limit ...] select ...`
        let lenOutOK = alloc(4); let okName = makeElabTempName(111, 107, 98, tid, lenOutOK); let okLen = load<i32>(lenOutOK);
        if (orderExpr != 0) {
          let okCast = newNode(NK_CAST, n.line, n.col);
          changetype<AstNode>(okCast).left = makeElabAllocCall(makeElabInt(256, n.line, n.col), n.line, n.col);
          changetype<AstNode>(okCast).typeNode = makeElabPtrType(false, n.line, n.col);
          appendChild(hoistBlkPtr, makeElabLet(okName, okLen, makeElabPtrType(false, n.line, n.col), okCast, n.line, n.col));
        }
        let bodyBlk = newNode(NK_BLOCK, n.line, n.col);
        if (limitExpr != 0 && orderExpr == 0 && offsetExpr == 0) {
          let brkIf = newNode(NK_IF, n.line, n.col);
          changetype<AstNode>(brkIf).left = makeElabBin(TK_GTE, makeElabIdent(idxName, idxLen, n.line, n.col), limitExpr, n.line, n.col);
          changetype<AstNode>(brkIf).right = newNode(NK_BREAK, n.line, n.col);
          appendChild(bodyBlk, brkIf);
        }
        if (isDistinct != 0) {
          let lenOutDv = alloc(4); let dvName = makeElabTempName(100, 118, 108, tid, lenOutDv); let dvLen = load<i32>(lenOutDv);
          let lenOutDf = alloc(4); let dfName = makeElabTempName(100, 102, 108, tid, lenOutDf); let dfLen = load<i32>(lenOutDf);
          let lenOutDi = alloc(4); let diName = makeElabTempName(100, 105, 120, tid, lenOutDi); let diLen = load<i32>(lenOutDi);
          appendChild(bodyBlk, makeElabLet(dvName, dvLen, 0, n.right, n.line, n.col));
          appendChild(bodyBlk, makeElabLet(dfName, dfLen, 0, makeElabInt(0, n.line, n.col), n.line, n.col));
          let dChkBlk = newNode(NK_BLOCK, n.line, n.col);
          let dIf = newNode(NK_IF, n.line, n.col);
          changetype<AstNode>(dIf).left = makeElabBin(TK_EQEQ, makeElabIdx(bufName, bufLen, makeElabIdent(diName, diLen, n.line, n.col), n.line, n.col), makeElabIdent(dvName, dvLen, n.line, n.col), n.line, n.col);
          let dHit = newNode(NK_BLOCK, n.line, n.col);
          appendChild(dHit, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(dfName, dfLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(dHit, newNode(NK_BREAK, n.line, n.col));
          changetype<AstNode>(dIf).right = dHit;
          appendChild(dChkBlk, dIf);
          appendChild(bodyBlk, buildRangeLoop(diName, diLen, makeElabInt(0, n.line, n.col), makeElabIdent(idxName, idxLen, n.line, n.col), 0, dChkBlk, n.line, n.col));
          let addIf = newNode(NK_IF, n.line, n.col);
          changetype<AstNode>(addIf).left = makeElabBin(TK_EQEQ, makeElabIdent(dfName, dfLen, n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
          let addBlk = newNode(NK_BLOCK, n.line, n.col);
          appendChild(addBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(idxName, idxLen, n.line, n.col), n.line, n.col), makeElabIdent(dvName, dvLen, n.line, n.col), n.line, n.col), n.line, n.col));
          if (orderExpr != 0) {
            appendChild(addBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(okName, okLen, makeElabIdent(idxName, idxLen, n.line, n.col), n.line, n.col), orderExpr, n.line, n.col), n.line, n.col));
          }
          appendChild(addBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(idxName, idxLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
          changetype<AstNode>(addIf).right = addBlk;
          appendChild(bodyBlk, addIf);
        } else {
          appendChild(bodyBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(idxName, idxLen, n.line, n.col), n.line, n.col), n.right, n.line, n.col), n.line, n.col));
          if (orderExpr != 0) {
            appendChild(bodyBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(okName, okLen, makeElabIdent(idxName, idxLen, n.line, n.col), n.line, n.col), orderExpr, n.line, n.col), n.line, n.col));
          }
          appendChild(bodyBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdent(idxName, idxLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
        }
        let curStmt: usize = bodyBlk;
        if (condExpr != 0) {
          let cIf = newNode(NK_IF, n.line, n.col);
          changetype<AstNode>(cIf).left = condExpr;
          changetype<AstNode>(cIf).right = curStmt;
          curStmt = cIf;
        }
        if (letHead != 0) {
          let letWrap = newNode(NK_BLOCK, n.line, n.col);
          changetype<AstNode>(letWrap).firstChild = letHead;
          appendChild(letWrap, curStmt);
          curStmt = letWrap;
        }
        if (optJoinNode != 0) {
          let ojn = changetype<AstNode>(optJoinNode);
          let lenOutOm = alloc(4); let omName = makeElabTempName(111, 109, 97, tid, lenOutOm); let omLen = load<i32>(lenOutOm);
          let ojWrap = newNode(NK_BLOCK, n.line, n.col);
          appendChild(ojWrap, makeElabLet(omName, omLen, 0, makeElabInt(0, n.line, n.col), n.line, n.col));
          let hitBlk = newNode(NK_BLOCK, n.line, n.col);
          appendChild(hitBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(omName, omLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(hitBlk, cloneAstSubstIdent(curStmt, 0, 0, 0, 0));
          let ojInner: usize = hitBlk;
          if (ojn.right != 0) {
            let ojIf = newNode(NK_IF, n.line, n.col);
            changetype<AstNode>(ojIf).left = ojn.right;
            changetype<AstNode>(ojIf).right = hitBlk;
            ojInner = ojIf;
          }
          appendChild(ojWrap, buildIterLoop(ojn.namePtr, ojn.nameLen, ojn.left, 0, ojInner, hoistBlkPtr, n.line, n.col));
          let missIf = newNode(NK_IF, n.line, n.col);
          changetype<AstNode>(missIf).left = makeElabBin(TK_EQEQ, makeElabIdent(omName, omLen, n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
          let missBlk = newNode(NK_BLOCK, n.line, n.col);
          appendChild(missBlk, makeElabLet(ojn.namePtr, ojn.nameLen, 0, makeElabInt(0, n.line, n.col), n.line, n.col));
          appendChild(missBlk, curStmt);
          changetype<AstNode>(missIf).right = missBlk;
          appendChild(ojWrap, missIf);
          curStmt = ojWrap;
        }
        if (joinNode != 0) {
          let jn = changetype<AstNode>(joinNode);
          let jBody = curStmt;
          if (jn.right != 0) {
            let jIf = newNode(NK_IF, n.line, n.col);
            changetype<AstNode>(jIf).left = jn.right;
            changetype<AstNode>(jIf).right = jBody;
            jBody = jIf;
          }
          curStmt = buildIterLoop(jn.namePtr, jn.nameLen, jn.left, 0, jBody, hoistBlkPtr, n.line, n.col);
        }
        if (extraFromNode != 0) {
          let ef = changetype<AstNode>(extraFromNode);
          curStmt = buildIterLoop(ef.namePtr, ef.nameLen, ef.left, 0, curStmt, hoistBlkPtr, n.line, n.col);
        }
        appendChild(hoistBlkPtr, buildIterLoop(n.namePtr, n.nameLen, n.left, 0, curStmt, hoistBlkPtr, n.line, n.col));

        if (orderExpr != 0) {
          // In-place sort over [0.._qin_N]
          let lenOutSi = alloc(4); let siName = makeElabTempName(115, 111, 105, tid, lenOutSi); let siLen = load<i32>(lenOutSi);
          let lenOutSj = alloc(4); let sjName = makeElabTempName(115, 111, 106, tid, lenOutSj); let sjLen = load<i32>(lenOutSj);
          let lenOutTk = alloc(4); let tkName = makeElabTempName(115, 116, 107, tid, lenOutTk); let tkLen = load<i32>(lenOutTk);
          let lenOutTv = alloc(4); let tvName = makeElabTempName(115, 116, 118, tid, lenOutTv); let tvLen = load<i32>(lenOutTv);
          let cmpOp = TK_LT if orderDesc != 0 else TK_GT;
          let swBlk = newNode(NK_BLOCK, n.line, n.col);
          appendChild(swBlk, makeElabLet(tkName, tkLen, 0, makeElabIdx(okName, okLen, makeElabIdent(siName, siLen, n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(swBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(okName, okLen, makeElabIdent(siName, siLen, n.line, n.col), n.line, n.col), makeElabIdx(okName, okLen, makeElabIdent(sjName, sjLen, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(swBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(okName, okLen, makeElabIdent(sjName, sjLen, n.line, n.col), n.line, n.col), makeElabIdent(tkName, tkLen, n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(swBlk, makeElabLet(tvName, tvLen, 0, makeElabIdx(bufName, bufLen, makeElabIdent(siName, siLen, n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(swBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(siName, siLen, n.line, n.col), n.line, n.col), makeElabIdx(bufName, bufLen, makeElabIdent(sjName, sjLen, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(swBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(sjName, sjLen, n.line, n.col), n.line, n.col), makeElabIdent(tvName, tvLen, n.line, n.col), n.line, n.col), n.line, n.col));
          let swIf = newNode(NK_IF, n.line, n.col);
          changetype<AstNode>(swIf).left = makeElabBin(cmpOp, makeElabIdx(okName, okLen, makeElabIdent(siName, siLen, n.line, n.col), n.line, n.col), makeElabIdx(okName, okLen, makeElabIdent(sjName, sjLen, n.line, n.col), n.line, n.col), n.line, n.col);
          changetype<AstNode>(swIf).right = swBlk;
          let innerSort = buildRangeLoop(sjName, sjLen, makeElabBin(TK_PLUS, makeElabIdent(siName, siLen, n.line, n.col), makeElabInt(1, n.line, n.col), n.line, n.col), makeElabIdent(idxName, idxLen, n.line, n.col), 0, swIf, n.line, n.col);
          appendChild(hoistBlkPtr, buildRangeLoop(siName, siLen, makeElabInt(0, n.line, n.col), makeElabIdent(idxName, idxLen, n.line, n.col), 0, innerSort, n.line, n.col));
        }
      }

      // Post-collection offset & limit slicing on _qbf_N[0.._qin_N]
      if (offsetExpr != 0) {
        let lenOutOf = alloc(4); let ofName = makeElabTempName(111, 102, 102, tid, lenOutOf); let ofLen = load<i32>(lenOutOf);
        let lenOutOi = alloc(4); let oiName = makeElabTempName(111, 105, 116, tid, lenOutOi); let oiLen = load<i32>(lenOutOi);
        appendChild(hoistBlkPtr, makeElabLet(ofName, ofLen, 0, offsetExpr, n.line, n.col));
        let offPosIf = newNode(NK_IF, n.line, n.col);
        changetype<AstNode>(offPosIf).left = makeElabBin(TK_GT, makeElabIdent(ofName, ofLen, n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
        let offPosBlk = newNode(NK_BLOCK, n.line, n.col);
        let offClrIf = newNode(NK_IF, n.line, n.col);
        changetype<AstNode>(offClrIf).left = makeElabBin(TK_GTE, makeElabIdent(ofName, ofLen, n.line, n.col), makeElabIdent(idxName, idxLen, n.line, n.col), n.line, n.col);
        changetype<AstNode>(offClrIf).right = makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(idxName, idxLen, n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col), n.line, n.col);
        let offShiftBlk = newNode(NK_BLOCK, n.line, n.col);
        let newLenExpr = makeElabBin(TK_MINUS, makeElabIdent(idxName, idxLen, n.line, n.col), makeElabIdent(ofName, ofLen, n.line, n.col), n.line, n.col);
        appendChild(offShiftBlk, buildRangeLoop(oiName, oiLen, makeElabInt(0, n.line, n.col), newLenExpr, 0, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, bufLen, makeElabIdent(oiName, oiLen, n.line, n.col), n.line, n.col), makeElabIdx(bufName, bufLen, makeElabBin(TK_PLUS, makeElabIdent(oiName, oiLen, n.line, n.col), makeElabIdent(ofName, ofLen, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(offShiftBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(idxName, idxLen, n.line, n.col), makeElabBin(TK_MINUS, makeElabIdent(idxName, idxLen, n.line, n.col), makeElabIdent(ofName, ofLen, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        changetype<AstNode>(offClrIf).extra = offShiftBlk;
        appendChild(offPosBlk, offClrIf);
        changetype<AstNode>(offPosIf).right = offPosBlk;
        appendChild(hoistBlkPtr, offPosIf);
      }
      if (limitExpr != 0 && (orderExpr != 0 || groupKeyExpr != 0 || offsetExpr != 0)) {
        let lenOutLm = alloc(4); let lmName = makeElabTempName(108, 109, 116, tid, lenOutLm); let lmLen = load<i32>(lenOutLm);
        appendChild(hoistBlkPtr, makeElabLet(lmName, lmLen, 0, limitExpr, n.line, n.col));
        let limIf = newNode(NK_IF, n.line, n.col);
        changetype<AstNode>(limIf).left = makeElabBin(TK_GT, makeElabIdent(idxName, idxLen, n.line, n.col), makeElabIdent(lmName, lmLen, n.line, n.col), n.line, n.col);
        changetype<AstNode>(limIf).right = makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdent(idxName, idxLen, n.line, n.col), makeElabIdent(lmName, lmLen, n.line, n.col), n.line, n.col), n.line, n.col);
        appendChild(hoistBlkPtr, limIf);
      }

      n.kind = NK_IDENT;
      n.namePtr = bufName;
      n.nameLen = bufLen;
      n.left = 0;
      n.right = 0;
      n.firstChild = 0;
      return;
    }
  }

  if (k == NK_OPT_MEMBER) {
    lowerExprInStmt(n.left, hoistBlkPtr);
    let objPtr = n.left;
    let obj = changetype<AstNode>(objPtr);
    let baseExpr: usize = objPtr;
    let baseCond: usize = 0;
    if (obj.kind == NK_IDENT) {
      baseCond = makeElabBin(TK_NEQ, makeElabIdent(obj.namePtr, obj.nameLen, n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
    } else {
      let lenOut = alloc(4);
      let tid = compTempCounter;
      compTempCounter += 1;
      let tName = makeElabTempName(111, 112, 116, tid, lenOut); // _opt_N
      let tLen = load<i32>(lenOut);
      appendChild(hoistBlkPtr, makeElabLet(tName, tLen, 0, objPtr, n.line, n.col));
      baseExpr = makeElabIdent(tName, tLen, n.line, n.col);
      baseCond = makeElabBin(TK_NEQ, makeElabIdent(tName, tLen, n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
    }
    let memPtr = newNode(NK_MEMBER, n.line, n.col);
    let mem = changetype<AstNode>(memPtr);
    mem.left = baseExpr;
    mem.namePtr = n.namePtr;
    mem.nameLen = n.nameLen;
    n.kind = NK_TERNARY;
    n.left = baseCond;
    n.right = memPtr;
    n.extra = makeElabInt(0, n.line, n.col);
    return;
  }

  if (k == NK_COALESCE) {
    lowerExprInStmt(n.left, hoistBlkPtr);
    lowerExprInStmt(n.right, hoistBlkPtr);
    let lhsPtr = n.left;
    let lhs = changetype<AstNode>(lhsPtr);
    let rhsPtr = n.right;
    let baseVal: usize = lhsPtr;
    let baseCond: usize = 0;
    if (lhs.kind == NK_IDENT) {
      baseCond = makeElabBin(TK_NEQ, makeElabIdent(lhs.namePtr, lhs.nameLen, n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
    } else {
      let lenOut = alloc(4);
      let tid = compTempCounter;
      compTempCounter += 1;
      let tName = makeElabTempName(111, 112, 116, tid, lenOut);
      let tLen = load<i32>(lenOut);
      appendChild(hoistBlkPtr, makeElabLet(tName, tLen, 0, lhsPtr, n.line, n.col));
      baseVal = makeElabIdent(tName, tLen, n.line, n.col);
      baseCond = makeElabBin(TK_NEQ, makeElabIdent(tName, tLen, n.line, n.col), makeElabInt(0, n.line, n.col), n.line, n.col);
    }
    n.kind = NK_TERNARY;
    n.left = baseCond;
    n.right = baseVal;
    n.extra = rhsPtr;
    return;
  }

  if (k == NK_CALL && n.left != 0 && n.firstChild != 0 && changetype<AstNode>(n.firstChild).kind == NK_COMP) {
    let cal = changetype<AstNode>(n.left);
    let redKind = matchCompReductionKind(cal.namePtr, cal.nameLen) if cal.kind == NK_IDENT else 0;
    if (redKind != 0) {
      let comp = changetype<AstNode>(n.firstChild);
      lowerExprInStmt(comp.left, hoistBlkPtr);
      lowerExprInStmt(comp.right, hoistBlkPtr);
      if (comp.extra != 0) lowerExprInStmt(comp.extra, hoistBlkPtr);

      let iterNode = changetype<AstNode>(comp.right);
      if (iterNode.kind == NK_RANGE) {
        let isF64 = redKind != 2 && redKind != 5 && redKind != 6 && isLikelyFloatExpr(comp.left);
        let lenOut = alloc(4);
        let tid = compTempCounter;
        compTempCounter += 1;
        let accName = makeElabTempName(97, 99, 99, tid, lenOut); // _acc_N
        let accLen = load<i32>(lenOut);

        let initExpr: usize = 0;
        if (redKind == 1 || redKind == 2 || redKind == 5) {
          initExpr = makeElabFloat(0.0, n.line, n.col) if isF64 else makeElabInt(0, n.line, n.col);
        } else if (redKind == 6) {
          initExpr = makeElabInt(1, n.line, n.col);
        } else if (redKind == 3) {
          initExpr = makeElabFloat(1e300, n.line, n.col) if isF64 else makeElabInt(2147483647, n.line, n.col);
        } else {
          initExpr = makeElabFloat(-1e300, n.line, n.col) if isF64 else makeElabInt(-2147483647, n.line, n.col);
        }
        appendChild(hoistBlkPtr, makeElabLet(accName, accLen, 0, initExpr, n.line, n.col));

        let stepStmt: usize = 0;
        if (redKind == 1 || redKind == 2) {
          let asg = newNode(NK_ASSIGN, n.line, n.col);
          let an = changetype<AstNode>(asg);
          an.op = TK_EQ;
          an.left = makeElabIdent(accName, accLen, n.line, n.col);
          let rhsVal = makeElabInt(1, n.line, n.col) if redKind == 2 else comp.left;
          an.right = makeElabBin(TK_PLUS, makeElabIdent(accName, accLen, n.line, n.col), rhsVal, n.line, n.col);
          let es = newNode(NK_EXPR_STMT, n.line, n.col);
          changetype<AstNode>(es).left = asg;
          stepStmt = es;
        } else if (redKind == 3 || redKind == 4) {
          let lenOutV = alloc(4);
          let vName = makeElabTempName(118, 97, 108, tid, lenOutV);
          let vLen = load<i32>(lenOutV);
          let letV = makeElabLet(vName, vLen, 0, comp.left, n.line, n.col);
          let cmpOp = TK_LT if redKind == 3 else TK_GT;
          let condCmp = makeElabBin(cmpOp, makeElabIdent(vName, vLen, n.line, n.col), makeElabIdent(accName, accLen, n.line, n.col), n.line, n.col);
          let asg = newNode(NK_ASSIGN, n.line, n.col);
          changetype<AstNode>(asg).op = TK_EQ;
          changetype<AstNode>(asg).left = makeElabIdent(accName, accLen, n.line, n.col);
          changetype<AstNode>(asg).right = makeElabIdent(vName, vLen, n.line, n.col);
          let es = newNode(NK_EXPR_STMT, n.line, n.col);
          changetype<AstNode>(es).left = asg;
          let ifP = newNode(NK_IF, n.line, n.col);
          changetype<AstNode>(ifP).left = condCmp;
          changetype<AstNode>(ifP).right = es;
          let bP = newNode(NK_BLOCK, n.line, n.col);
          appendChild(bP, letV);
          appendChild(bP, ifP);
          stepStmt = bP;
        } else {
          // any (5) or all (6)
          let cmpOp = TK_NEQ if redKind == 5 else TK_EQEQ;
          let condCmp = makeElabBin(cmpOp, comp.left, makeElabInt(0, n.line, n.col), n.line, n.col);
          let asg = newNode(NK_ASSIGN, n.line, n.col);
          changetype<AstNode>(asg).op = TK_EQ;
          changetype<AstNode>(asg).left = makeElabIdent(accName, accLen, n.line, n.col);
          changetype<AstNode>(asg).right = makeElabInt( 1 if redKind == 5 else 0, n.line, n.col);
          let es = newNode(NK_EXPR_STMT, n.line, n.col);
          changetype<AstNode>(es).left = asg;
          let brk = newNode(NK_BREAK, n.line, n.col);
          let bP = newNode(NK_BLOCK, n.line, n.col);
          appendChild(bP, es);
          appendChild(bP, brk);
          let ifP = newNode(NK_IF, n.line, n.col);
          changetype<AstNode>(ifP).left = condCmp;
          changetype<AstNode>(ifP).right = bP;
          stepStmt = ifP;
        }

        let loopBlk = newNode(NK_BLOCK, n.line, n.col);
        appendChild(loopBlk, stepStmt);
        let loopPtr = buildRangeLoop(comp.namePtr, comp.nameLen, iterNode.left, iterNode.right, comp.extra, loopBlk, n.line, n.col);
        appendChild(hoistBlkPtr, loopPtr);

        n.kind = NK_IDENT;
        n.namePtr = accName;
        n.nameLen = accLen;
        n.left = 0;
        n.right = 0;
        n.firstChild = 0;
        return;
      }
    }
  }

  if (k == NK_COMP) {
    lowerExprInStmt(n.left, hoistBlkPtr);
    lowerExprInStmt(n.right, hoistBlkPtr);
    if (n.extra != 0) lowerExprInStmt(n.extra, hoistBlkPtr);
    let iterNode = changetype<AstNode>(n.right);
    if (iterNode.kind == NK_RANGE) {
      let isF64 = isLikelyFloatExpr(n.left);
      let elemSz = 8 if isF64 else 4;
      let tid = compTempCounter;
      compTempCounter += 1;

      let lenOutLo = alloc(4);
      let loName = makeElabTempName(99, 108, 111, tid, lenOutLo); // _clo_N
      let loLen = load<i32>(lenOutLo);
      appendChild(hoistBlkPtr, makeElabLet(loName, loLen, 0, iterNode.left, n.line, n.col));

      let lenOutHi = alloc(4);
      let hiName = makeElabTempName(99, 104, 105, tid, lenOutHi); // _chi_N
      let hiLen = load<i32>(lenOutHi);
      appendChild(hoistBlkPtr, makeElabLet(hiName, hiLen, 0, iterNode.right, n.line, n.col));

      let cntExpr = makeElabBin(TK_MINUS, makeElabIdent(hiName, hiLen, n.line, n.col), makeElabIdent(loName, loLen, n.line, n.col), n.line, n.col);
      let safeCnt = newNode(NK_TERNARY, n.line, n.col);
      changetype<AstNode>(safeCnt).left = makeElabBin(TK_GT, cntExpr, makeElabInt(0, n.line, n.col), n.line, n.col);
      changetype<AstNode>(safeCnt).right = makeElabBin(TK_MINUS, makeElabIdent(hiName, hiLen, n.line, n.col), makeElabIdent(loName, loLen, n.line, n.col), n.line, n.col);
      changetype<AstNode>(safeCnt).extra = makeElabInt(1, n.line, n.col);

      let allocCall = newNode(NK_CALL, n.line, n.col);
      let allocId = newNode(NK_IDENT, n.line, n.col);
      let allocNm = alloc(6);
      store<u8>(allocNm, 97);
      store<u8>(allocNm + 1, 108);
      store<u8>(allocNm + 2, 108);
      store<u8>(allocNm + 3, 111);
      store<u8>(allocNm + 4, 99);
      store<u8>(allocNm + 5, 0);
      changetype<AstNode>(allocId).namePtr = allocNm;
      changetype<AstNode>(allocId).nameLen = 5;
      changetype<AstNode>(allocCall).left = allocId;
      appendChild(allocCall, makeElabBin(TK_STAR, safeCnt, makeElabInt(elemSz, n.line, n.col), n.line, n.col));

      let ptrTy = makeElabPtrType(isF64, n.line, n.col);
      let castAlloc = newNode(NK_CAST, n.line, n.col);
      changetype<AstNode>(castAlloc).left = allocCall;
      changetype<AstNode>(castAlloc).typeNode = ptrTy;

      let lenOutBuf = alloc(4);
      let bufName = makeElabTempName(99, 98, 102, tid, lenOutBuf); // _cbf_N
      let bufLen = load<i32>(lenOutBuf);
      appendChild(hoistBlkPtr, makeElabLet(bufName, bufLen, makeElabPtrType(isF64, n.line, n.col), castAlloc, n.line, n.col));

      let lenOutIdx = alloc(4);
      let idxName = makeElabTempName(99, 105, 120, tid, lenOutIdx); // _cix_N
      let idxLen = load<i32>(lenOutIdx);
      appendChild(hoistBlkPtr, makeElabLet(idxName, idxLen, 0, makeElabInt(0, n.line, n.col), n.line, n.col));

      let idxNode = newNode(NK_INDEX, n.line, n.col);
      changetype<AstNode>(idxNode).left = makeElabIdent(bufName, bufLen, n.line, n.col);
      changetype<AstNode>(idxNode).right = makeElabIdent(idxName, idxLen, n.line, n.col);

      let storeAsg = newNode(NK_ASSIGN, n.line, n.col);
      changetype<AstNode>(storeAsg).op = TK_EQ;
      changetype<AstNode>(storeAsg).left = idxNode;
      changetype<AstNode>(storeAsg).right = n.left;
      let storeEs = newNode(NK_EXPR_STMT, n.line, n.col);
      changetype<AstNode>(storeEs).left = storeAsg;

      let incAsg = newNode(NK_ASSIGN, n.line, n.col);
      changetype<AstNode>(incAsg).op = TK_PLUSEQ;
      changetype<AstNode>(incAsg).left = makeElabIdent(idxName, idxLen, n.line, n.col);
      changetype<AstNode>(incAsg).right = makeElabInt(1, n.line, n.col);
      let incEs = newNode(NK_EXPR_STMT, n.line, n.col);
      changetype<AstNode>(incEs).left = incAsg;

      let bodyBlk = newNode(NK_BLOCK, n.line, n.col);
      if (n.typeNode != 0) {
        let lenOutLim = alloc(4);
        let limName = makeElabTempName(99, 108, 109, tid, lenOutLim); // _clm_N
        let limLen = load<i32>(lenOutLim);
        appendChild(hoistBlkPtr, makeElabLet(limName, limLen, 0, n.typeNode, n.line, n.col));
        let brkIf = newNode(NK_IF, n.line, n.col);
        changetype<AstNode>(brkIf).left = makeElabBin(TK_GTE, makeElabIdent(idxName, idxLen, n.line, n.col), makeElabIdent(limName, limLen, n.line, n.col), n.line, n.col);
        changetype<AstNode>(brkIf).right = newNode(NK_BREAK, n.line, n.col);
        appendChild(bodyBlk, brkIf);
      }
      appendChild(bodyBlk, storeEs);
      appendChild(bodyBlk, incEs);

      let loopPtr = buildRangeLoop(n.namePtr, n.nameLen, makeElabIdent(loName, loLen, n.line, n.col), makeElabIdent(hiName, hiLen, n.line, n.col), n.extra, bodyBlk, n.line, n.col);
      appendChild(hoistBlkPtr, loopPtr);

      n.kind = NK_IDENT;
      n.namePtr = bufName;
      n.nameLen = bufLen;
      n.left = 0;
      n.right = 0;
      n.extra = 0;
      return;
    }
  }

  if (n.left != 0) lowerExprInStmt(n.left, hoistBlkPtr);
  if (n.right != 0) lowerExprInStmt(n.right, hoistBlkPtr);
  if (n.extra != 0 && k != NK_CAST) lowerExprInStmt(n.extra, hoistBlkPtr);
  let ch = n.firstChild;
  while (ch != 0) {
    lowerExprInStmt(ch, hoistBlkPtr);
    ch = changetype<AstNode>(ch).next;
  }
}

@unsafe
function lowerStmtExprs(cNodePtr: usize, hoistBlk: usize): void {
  let cNode = changetype<AstNode>(cNodePtr);
  let ck = cNode.kind;
  if (ck == NK_LET) {
    recordElabLocal(cNode.namePtr, cNode.nameLen, cNode.typeNode, cNode.right);
    if (cNode.right != 0) {
      let wasLam = changetype<AstNode>(cNode.right).kind == NK_LAMBDA;
      lowerExprInStmt(cNode.right, hoistBlk);
      if (wasLam) {
        let rn = changetype<AstNode>(cNode.right);
        let bp = alloc(48);
        let lb = changetype<ElabLamBind>(bp);
        lb.varPtr = cNode.namePtr;
        lb.varLen = cNode.nameLen;
        if (rn.kind == NK_CAST) {
          lb.fnPtr = rn.extPtr;
          lb.fnLen = rn.extLen;
          lb.capHead = rn.extra;
          lb.capCount = rn.intVal;
          rn.extPtr = 0;
          rn.extLen = 0;
          rn.extra = 0;
          rn.intVal = 0;
        } else {
          lb.fnPtr = rn.namePtr;
          lb.fnLen = rn.nameLen;
          lb.capHead = rn.extra;
          lb.capCount = rn.intVal;
        }
        lb.next = gElabLamHead;
        gElabLamHead = bp;
      }
    }
  } else if ((ck == NK_RETURN || ck == NK_EXPR_STMT || ck == NK_IF || ck == NK_WHILE) && cNode.left != 0) {
    lowerExprInStmt(cNode.left, hoistBlk);
  } else if (ck == NK_FOR) {
    if (cNode.extra != 0) lowerStmtExprs(cNode.extra, hoistBlk);
    if (cNode.left != 0) lowerExprInStmt(cNode.left, hoistBlk);
    if (cNode.right != 0) lowerExprInStmt(cNode.right, hoistBlk);
  }
}

function wrapHoistIntoBlock(stmtPtr: usize, hoistBlk: usize): void {
  let node = changetype<AstNode>(stmtPtr);
  let copyPtr = newNode(node.kind, node.line, node.col);
  let cp = changetype<AstNode>(copyPtr);
  cp.op = node.op;
  cp.intVal = node.intVal;
  cp.floatVal = node.floatVal;
  cp.namePtr = node.namePtr;
  cp.nameLen = node.nameLen;
  cp.typeNode = node.typeNode;
  cp.left = node.left;
  cp.right = node.right;
  cp.extra = node.extra;
  cp.firstChild = node.firstChild;
  cp.extPtr = node.extPtr;
  cp.extLen = node.extLen;
  lowerStmtNode(copyPtr);
  appendChild(hoistBlk, copyPtr);
  node.kind = NK_BLOCK;
  node.op = 0;
  node.intVal = 0;
  node.namePtr = 0;
  node.nameLen = 0;
  node.typeNode = 0;
  node.left = 0;
  node.right = 0;
  node.extra = 0;
  node.firstChild = changetype<AstNode>(hoistBlk).firstChild;
  node.extPtr = 0;
  node.extLen = 0;
}

@unsafe
function lowerStmtNode(stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node = changetype<AstNode>(stmtPtr);
  let k = node.kind;

  if (k == NK_COMPTIME_IF) {
    let condVal = evalComptimeExpr(node.left);
    let chosen = node.right if condVal != 0 else node.extra;
    if (chosen == 0) {
      node.kind = NK_EXPR_STMT;
      node.left = 0;
      node.right = 0;
      node.extra = 0;
      node.firstChild = 0;
      return;
    }
    lowerStmtNode(chosen);
    let cNode = changetype<AstNode>(chosen);
    node.kind = cNode.kind;
    node.op = cNode.op;
    node.intVal = cNode.intVal;
    node.floatVal = cNode.floatVal;
    node.namePtr = cNode.namePtr;
    node.nameLen = cNode.nameLen;
    node.typeNode = cNode.typeNode;
    node.left = cNode.left;
    node.right = cNode.right;
    node.extra = cNode.extra;
    node.firstChild = cNode.firstChild;
    node.extPtr = cNode.extPtr;
    node.extLen = cNode.extLen;
    return;
  }

  if (k == NK_WITH) {
    let lenOut = alloc(4);
    let tmpPtr = makeTempName(119, 105, withTempCounter, lenOut); // "_wiN"
    let tmpLen = load<i32>(lenOut);
    withTempCounter += 1;

    let letPtr = newNode(NK_LET, node.line, node.col);
    let ln = changetype<AstNode>(letPtr);
    ln.namePtr = tmpPtr;
    ln.nameLen = tmpLen;
    ln.right = node.left;

    // defer _wiN.exit();
    let idRecv = newNode(NK_IDENT, node.line, node.col);
    changetype<AstNode>(idRecv).namePtr = tmpPtr;
    changetype<AstNode>(idRecv).nameLen = tmpLen;
    let memPtr = newNode(NK_MEMBER, node.line, node.col);
    changetype<AstNode>(memPtr).left = idRecv;
    changetype<AstNode>(memPtr).namePtr = makeStrName4(101, 120, 105, 116); // "exit"
    changetype<AstNode>(memPtr).nameLen = 4;
    let callPtr = newNode(NK_CALL, node.line, node.col);
    changetype<AstNode>(callPtr).left = memPtr;
    let exStmt = newNode(NK_EXPR_STMT, node.line, node.col);
    changetype<AstNode>(exStmt).left = callPtr;
    let defPtr = newNode(NK_DEFER, node.line, node.col);
    changetype<AstNode>(defPtr).left = exStmt;

    let bodyPtr = node.right;
    if (bodyPtr != 0) lowerStmtNode(bodyPtr);

    node.kind = NK_BLOCK;
    node.left = 0;
    node.right = 0;
    node.firstChild = 0;
    if (ln.right != 0) lowerExprInStmt(ln.right, stmtPtr);
    appendChild(stmtPtr, letPtr);
    appendChild(stmtPtr, defPtr);
    if (bodyPtr != 0) appendChild(stmtPtr, bodyPtr);
    return;
  }

  if (k == NK_MATCH) {
    let lenOut = alloc(4);
    let scrNamePtr = makeTempName(109, 97, matchTempCounter, lenOut); // "_maN"
    let scrNameLen = load<i32>(lenOut);
    matchTempCounter += 1;

    let letPtr = newNode(NK_LET, node.line, node.col);
    let ln = changetype<AstNode>(letPtr);
    ln.namePtr = scrNamePtr;
    ln.nameLen = scrNameLen;
    ln.right = node.left;

    let rootIf: usize = 0;
    let lastIf: usize = 0;
    let defaultBody: usize = 0;
    let armCur = node.firstChild;
    while (armCur != 0) {
      let arm = changetype<AstNode>(armCur);
      let nextArm = arm.next;
      if (arm.right != 0) lowerStmtNode(arm.right);
      if (arm.op == 2) {
        defaultBody = arm.right;
      } else {
        let armBlk = newNode(NK_BLOCK, arm.line, arm.col);
        let lhsExpr: usize = 0;
        let rhsExpr: usize = 0;
        let idScr = newNode(NK_IDENT, arm.line, arm.col);
        changetype<AstNode>(idScr).namePtr = scrNamePtr;
        changetype<AstNode>(idScr).nameLen = scrNameLen;

        if (arm.op == 1) {
          lhsExpr = idScr;
          rhsExpr = newNode(NK_INT, arm.line, arm.col);
          changetype<AstNode>(rhsExpr).intVal = arm.intVal;
        } else {
          let evPtr = findEnumVar(arm.namePtr, arm.nameLen);
          if (evPtr != 0 && changetype<EnumVariantInfo>(evPtr).isTaggedEnum != 0) {
            let ev = changetype<EnumVariantInfo>(evPtr);
            let memTag = newNode(NK_MEMBER, arm.line, arm.col);
            changetype<AstNode>(memTag).left = idScr;
            changetype<AstNode>(memTag).namePtr = makeStrName3(116, 97, 103); // "tag"
            changetype<AstNode>(memTag).nameLen = 3;
            lhsExpr = memTag;
            rhsExpr = newNode(NK_INT, arm.line, arm.col);
            changetype<AstNode>(rhsExpr).intVal = ev.tag;

            if (arm.extPtr != 0 && arm.extLen > 0) {
              let bindScr = newNode(NK_IDENT, arm.line, arm.col);
              changetype<AstNode>(bindScr).namePtr = scrNamePtr;
              changetype<AstNode>(bindScr).nameLen = scrNameLen;
              let memVal = newNode(NK_MEMBER, arm.line, arm.col);
              changetype<AstNode>(memVal).left = bindScr;
              changetype<AstNode>(memVal).namePtr = makeStrName3(118, 97, 108); // "val"
              changetype<AstNode>(memVal).nameLen = 3;
              let bindLet = newNode(NK_LET, arm.line, arm.col);
              let bl = changetype<AstNode>(bindLet);
              bl.namePtr = arm.extPtr;
              bl.nameLen = arm.extLen;
              bl.right = memVal;
              appendChild(armBlk, bindLet);
            }
          } else if (evPtr != 0) {
            lhsExpr = idScr;
            rhsExpr = newNode(NK_INT, arm.line, arm.col);
            changetype<AstNode>(rhsExpr).intVal = changetype<EnumVariantInfo>(evPtr).tag;
          } else {
            lhsExpr = idScr;
            let patId = newNode(NK_IDENT, arm.line, arm.col);
            changetype<AstNode>(patId).namePtr = arm.namePtr;
            changetype<AstNode>(patId).nameLen = arm.nameLen;
            rhsExpr = patId;
          }
        }
        if (arm.right != 0) appendChild(armBlk, arm.right);

        let cmpPtr = newNode(NK_BINARY, arm.line, arm.col);
        let cmp = changetype<AstNode>(cmpPtr);
        cmp.op = TK_EQEQ;
        cmp.left = lhsExpr;
        cmp.right = rhsExpr;

        let ifPtr = newNode(NK_IF, arm.line, arm.col);
        let ifN = changetype<AstNode>(ifPtr);
        ifN.left = cmpPtr;
        ifN.right = armBlk;
        if (rootIf == 0) rootIf = ifPtr;
        else changetype<AstNode>(lastIf).extra = ifPtr;
        lastIf = ifPtr;
      }
      armCur = nextArm;
    }

    if (lastIf != 0 && defaultBody != 0) {
      changetype<AstNode>(lastIf).extra = defaultBody;
    }
    node.kind = NK_BLOCK;
    node.left = 0;
    node.firstChild = 0;
    if (ln.right != 0) lowerExprInStmt(ln.right, stmtPtr);
    appendChild(stmtPtr, letPtr);
    if (rootIf != 0) appendChild(stmtPtr, rootIf);
    else if (defaultBody != 0) appendChild(stmtPtr, defaultBody);
    return;
  }

  if (k == NK_FOR_IN) {
    let hoistBlk = newNode(NK_BLOCK, node.line, node.col);
    lowerExprInStmt(node.left, hoistBlk);
    lowerStmtNode(node.right);
    let iterNode = changetype<AstNode>(node.left);
    if (iterNode.kind == NK_RANGE) {
      let loExpr = iterNode.left;
      let hiExpr = iterNode.right;
      let vPtr = node.namePtr;
      let vLen = node.nameLen;
      let bodyStmt = node.right;
      node.kind = NK_FOR;
      node.extra = makeElabLet(vPtr, vLen, 0, loExpr, node.line, node.col);
      node.left = makeElabBin(TK_LT, makeElabIdent(vPtr, vLen, node.line, node.col), hiExpr, node.line, node.col);
      let stepPtr = newNode(NK_ASSIGN, node.line, node.col);
      let sn = changetype<AstNode>(stepPtr);
      sn.op = TK_PLUSEQ;
      sn.left = makeElabIdent(vPtr, vLen, node.line, node.col);
      sn.right = makeElabInt(1, node.line, node.col);
      node.right = stepPtr;
      node.firstChild = bodyStmt;
      if (changetype<AstNode>(hoistBlk).firstChild != 0) {
        let forCopy = newNode(NK_FOR, node.line, node.col);
        let fc = changetype<AstNode>(forCopy);
        fc.extra = node.extra;
        fc.left = node.left;
        fc.right = node.right;
        fc.firstChild = node.firstChild;
        appendChild(hoistBlk, forCopy);
        node.kind = NK_BLOCK;
        node.left = 0;
        node.right = 0;
        node.extra = 0;
        node.firstChild = changetype<AstNode>(hoistBlk).firstChild;
      }
      return;
    }
    if (iterNode.kind == NK_ARRAY_LIT) {
      let elemCount = 0;
      let ac = iterNode.firstChild;
      while (ac != 0) { elemCount += 1; ac = changetype<AstNode>(ac).next; }
      let tid = compTempCounter;
      compTempCounter += 1;
      let lenOutA = alloc(4);
      let aName = makeElabTempName(102, 97, 114, tid, lenOutA); // _far_N
      let aLen = load<i32>(lenOutA);
      let lenOutI = alloc(4);
      let iName = makeElabTempName(102, 105, 120, tid, lenOutI); // _fix_N
      let iLen = load<i32>(lenOutI);
      let isTupElem = false;
      let tupTy: usize = 0;
      let ptrTupTy: usize = 0;
      if (iterNode.extPtr != 0 && iterNode.extLen > 0 && isTupStructName(iterNode.extPtr, iterNode.extLen)) {
        isTupElem = true;
        tupTy = newNode(NK_TYPE_NAMED, node.line, node.col);
        changetype<AstNode>(tupTy).namePtr = iterNode.extPtr;
        changetype<AstNode>(tupTy).nameLen = iterNode.extLen;
        ptrTupTy = newNode(NK_TYPE_NAMED, node.line, node.col);
        changetype<AstNode>(ptrTupTy).namePtr = makeStrName3(112, 116, 114); // "ptr"
        changetype<AstNode>(ptrTupTy).nameLen = 3;
        appendChild(ptrTupTy, tupTy);
      } else if (iterNode.firstChild != 0) {
        let fc = changetype<AstNode>(iterNode.firstChild);
        if (fc.kind == NK_RECORD_LIT && fc.left != 0 && isTupStructName(changetype<AstNode>(fc.left).namePtr, changetype<AstNode>(fc.left).nameLen)) {
          isTupElem = true;
          tupTy = newNode(NK_TYPE_NAMED, node.line, node.col);
          changetype<AstNode>(tupTy).namePtr = changetype<AstNode>(fc.left).namePtr;
          changetype<AstNode>(tupTy).nameLen = changetype<AstNode>(fc.left).nameLen;
          ptrTupTy = newNode(NK_TYPE_NAMED, node.line, node.col);
          changetype<AstNode>(ptrTupTy).namePtr = makeStrName3(112, 116, 114); // "ptr"
          changetype<AstNode>(ptrTupTy).nameLen = 3;
          appendChild(ptrTupTy, tupTy);
        }
      }
      appendChild(hoistBlk, makeElabLet(aName, aLen, 0, node.left, node.line, node.col));
      let idxNode = newNode(NK_INDEX, node.line, node.col);
      changetype<AstNode>(idxNode).left = makeElabIdent(aName, aLen, node.line, node.col);
      changetype<AstNode>(idxNode).right = makeElabIdent(iName, iLen, node.line, node.col);
      let bodyBlk = newNode(NK_BLOCK, node.line, node.col);
      if (node.op == 1 && node.firstChild != 0) {
        let lenOutFe = alloc(4);
        let feName = makeElabTempName(102, 101, 108, tid, lenOutFe); // _fel_N
        let feLen = load<i32>(lenOutFe);
        let feTy: usize = cloneAstSubstIdent(tupTy, 0, 0, 0, 0) if isTupElem else 0;
        appendChild(bodyBlk, makeElabLet(feName, feLen, feTy, idxNode, node.line, node.col));
        let bCur = node.firstChild;
        let bIdx: i32 = 0;
        let mLenOut = alloc(4);
        while (bCur != 0) {
          let bn = changetype<AstNode>(bCur);
          let bNext = bn.next;
          if (bn.nameLen > 0 && !(bn.nameLen == 1 && load<u8>(bn.namePtr) == 95)) {
            let extExpr: usize = 0;
            if (isTupElem) {
              let mp = newNode(NK_MEMBER, node.line, node.col);
              changetype<AstNode>(mp).left = makeElabIdent(feName, feLen, node.line, node.col);
              changetype<AstNode>(mp).namePtr = makeTupFieldName(bIdx, mLenOut);
              changetype<AstNode>(mp).nameLen = load<i32>(mLenOut);
              extExpr = mp;
            } else {
              let subIdx = newNode(NK_INDEX, node.line, node.col);
              changetype<AstNode>(subIdx).left = makeElabIdent(feName, feLen, node.line, node.col);
              changetype<AstNode>(subIdx).right = makeElabInt(bIdx, node.line, node.col);
              extExpr = subIdx;
            }
            appendChild(bodyBlk, makeElabLet(bn.namePtr, bn.nameLen, 0, extExpr, node.line, node.col));
          }
          bIdx += 1;
          bCur = bNext;
        }
        node.firstChild = 0;
        node.op = 0;
      } else {
        let elemLet = makeElabLet(node.namePtr, node.nameLen, 0, idxNode, node.line, node.col);
        appendChild(bodyBlk, elemLet);
      }
      appendChild(bodyBlk, node.right);
      let loopPtr = buildRangeLoop(iName, iLen, makeElabInt(0, node.line, node.col), makeElabInt(elemCount, node.line, node.col), 0, bodyBlk, node.line, node.col);
      appendChild(hoistBlk, loopPtr);
      node.kind = NK_BLOCK;
      node.left = 0;
      node.right = 0;
      node.extra = 0;
      node.firstChild = changetype<AstNode>(hoistBlk).firstChild;
      return;
    }
    return;
  }

  if (k == NK_PREFIX) {
    recordElabPrefix(node.namePtr, node.nameLen, node.extPtr, node.extLen);
    node.kind = NK_BLOCK;
    node.firstChild = 0;
    return;
  }
  if (k == NK_BLOCK) {
    let prev: usize = 0;
    let ch = node.firstChild;
    while (ch != 0) {
      let cNode = changetype<AstNode>(ch);
      let next = cNode.next;
      let ck = cNode.kind;
      if (ck == NK_LET || ck == NK_RETURN || ck == NK_EXPR_STMT || ck == NK_IF || ck == NK_WHILE || ck == NK_FOR) {
        let hoistBlk = newNode(NK_BLOCK, cNode.line, cNode.col);
        lowerStmtExprs(ch, hoistBlk);
        let hFirst = changetype<AstNode>(hoistBlk).firstChild;
        if (hFirst != 0) {
          let hLast = hFirst;
          while (changetype<AstNode>(hLast).next != 0) {
            hLast = changetype<AstNode>(hLast).next;
          }
          if (prev == 0) node.firstChild = hFirst;
          else changetype<AstNode>(prev).next = hFirst;
          changetype<AstNode>(hLast).next = ch;
        }
      }
      lowerStmtNode(ch);
      if (ck == NK_LET && cNode.kind == NK_BLOCK) {
        let sFirst = cNode.firstChild;
        if (sFirst != 0) {
          let sLast = sFirst;
          while (changetype<AstNode>(sLast).next != 0) sLast = changetype<AstNode>(sLast).next;
          if (prev == 0) node.firstChild = sFirst;
          else changetype<AstNode>(prev).next = sFirst;
          changetype<AstNode>(sLast).next = next;
          prev = sLast;
          ch = next;
          continue;
        }
      }
      prev = ch;
      ch = next;
    }
    return;
  }
  if (k == NK_LET && node.op == 1 && node.firstChild != 0) {
    let hoistBlk = newNode(NK_BLOCK, node.line, node.col);
    lowerStmtExprs(stmtPtr, hoistBlk);
    let bindsHead = node.firstChild;
    node.kind = NK_BLOCK;
    node.op = 0;
    node.firstChild = changetype<AstNode>(hoistBlk).firstChild;
    let rhsTup = node.right != 0 && changetype<AstNode>(node.right).kind == NK_RECORD_LIT && changetype<AstNode>(node.right).left != 0 &&
      isTupStructName(changetype<AstNode>(changetype<AstNode>(node.right).left).namePtr, changetype<AstNode>(changetype<AstNode>(node.right).left).nameLen);
    if (rhsTup) {
      let bCur = bindsHead;
      let pCur = changetype<AstNode>(node.right).firstChild;
      while (bCur != 0 && pCur != 0) {
        let bn = changetype<AstNode>(bCur);
        let pn = changetype<AstNode>(pCur);
        let nxtB = bn.next;
        let nxtP = pn.next;
        if (bn.nameLen > 0 && !(bn.nameLen == 1 && load<u8>(bn.namePtr) == 95)) {
          let valE = pn.right;
          let lPtr = makeElabLet(bn.namePtr, bn.nameLen, 0, valE, bn.line, bn.col);
          recordElabLocal(bn.namePtr, bn.nameLen, 0, valE);
          appendChild(stmtPtr, lPtr);
        }
        bCur = nxtB;
        pCur = nxtP;
      }
    } else if (node.right != 0 && changetype<AstNode>(node.right).kind == NK_ARRAY_LIT) {
      let bCur = bindsHead;
      let eCur = changetype<AstNode>(node.right).firstChild;
      while (bCur != 0 && eCur != 0) {
        let bn = changetype<AstNode>(bCur);
        let nxtB = bn.next;
        let nxtE = changetype<AstNode>(eCur).next;
        changetype<AstNode>(eCur).next = 0;
        let lPtr = makeElabLet(bn.namePtr, bn.nameLen, 0, eCur, bn.line, bn.col);
        recordElabLocal(bn.namePtr, bn.nameLen, 0, eCur);
        appendChild(stmtPtr, lPtr);
        bCur = nxtB;
        eCur = nxtE;
      }
    } else if (node.right != 0) {
      let isTupVal = inferTypeKindFromAst(0, node.right) == 4;
      let tid = compTempCounter;
      compTempCounter += 1;
      let lenOut = alloc(4);
      let dName = makeElabTempName(100, 116, 112, tid, lenOut); // _dtp_N
      let dLen = load<i32>(lenOut);
      appendChild(stmtPtr, makeElabLet(dName, dLen, 0, node.right, node.line, node.col));
      let bCur = bindsHead;
      let bi = 0;
      let mLenOut = alloc(4);
      while (bCur != 0) {
        let bn = changetype<AstNode>(bCur);
        let nxtB = bn.next;
        if (bn.nameLen > 0 && !(bn.nameLen == 1 && load<u8>(bn.namePtr) == 95)) {
          let idxE: usize = 0;
          if (isTupVal) {
            let mp = newNode(NK_MEMBER, bn.line, bn.col);
            changetype<AstNode>(mp).left = makeElabIdent(dName, dLen, bn.line, bn.col);
            changetype<AstNode>(mp).namePtr = makeTupFieldName(bi, mLenOut);
            changetype<AstNode>(mp).nameLen = load<i32>(mLenOut);
            idxE = mp;
          } else {
            idxE = makeElabIdx(dName, dLen, makeElabInt(bi, bn.line, bn.col), bn.line, bn.col);
          }
          let lPtr = makeElabLet(bn.namePtr, bn.nameLen, 0, idxE, bn.line, bn.col);
          recordElabLocal(bn.namePtr, bn.nameLen, 0, idxE);
          appendChild(stmtPtr, lPtr);
        }
        bCur = nxtB;
        bi += 1;
      }
    }
    node.right = 0;
    return;
  }
  if (k == NK_LET && node.typeNode != 0) {
    lowerTupleTypeNode(node.typeNode);
  }
  if (k == NK_LET || k == NK_RETURN || k == NK_EXPR_STMT) {
    let hoistBlk = newNode(NK_BLOCK, node.line, node.col);
    lowerStmtExprs(stmtPtr, hoistBlk);
    if (changetype<AstNode>(hoistBlk).firstChild != 0) {
      wrapHoistIntoBlock(stmtPtr, hoistBlk);
    }
    return;
  }
  if (k == NK_IF) {
    if (node.left != 0) {
      let hoistBlk = newNode(NK_BLOCK, node.line, node.col);
      lowerExprInStmt(node.left, hoistBlk);
      if (changetype<AstNode>(hoistBlk).firstChild != 0) {
        wrapHoistIntoBlock(stmtPtr, hoistBlk);
        return;
      }
    }
    lowerStmtNode(node.right);
    if (node.extra != 0) lowerStmtNode(node.extra);
    return;
  }
  if (k == NK_WHILE) {
    if (node.left != 0) {
      let hoistBlk = newNode(NK_BLOCK, node.line, node.col);
      lowerExprInStmt(node.left, hoistBlk);
      if (changetype<AstNode>(hoistBlk).firstChild != 0) {
        wrapHoistIntoBlock(stmtPtr, hoistBlk);
        return;
      }
    }
    lowerStmtNode(node.right);
    return;
  }
  if (k == NK_DEFER) {
    lowerStmtNode(node.right);
    if (node.left != 0) lowerStmtNode(node.left);
    return;
  }
  if (k == NK_FOR) {
    let hoistBlk = newNode(NK_BLOCK, node.line, node.col);
    lowerStmtExprs(stmtPtr, hoistBlk);
    if (changetype<AstNode>(hoistBlk).firstChild != 0) {
      wrapHoistIntoBlock(stmtPtr, hoistBlk);
      return;
    }
    if (node.firstChild != 0) lowerStmtNode(node.firstChild);
  }
}

@unsafe
function isTupleTypeNode(tp: usize): bool {
  if (tp == 0) return false;
  let t = changetype<AstNode>(tp);
  if (t.kind != NK_TYPE_NAMED || t.nameLen != 5) return false;
  return (
    load<u8>(t.namePtr) == 84 &&
    load<u8>(t.namePtr + 1) == 117 &&
    load<u8>(t.namePtr + 2) == 112 &&
    load<u8>(t.namePtr + 3) == 108 &&
    load<u8>(t.namePtr + 4) == 101
  );
}

@unsafe
function isTupStructName(p: usize, l: i32): bool {
  if (p == 0 || l < 5) return false;
  return (
    load<u8>(p) == 95 &&
    load<u8>(p + 1) == 84 &&
    load<u8>(p + 2) == 117 &&
    load<u8>(p + 3) == 112 &&
    load<u8>(p + 4) == 95
  );
}

@unsafe
function makeTupFieldName(idx: i32, lenOut: usize): usize {
  let buf = alloc(16);
  store<u8>(buf, 95); // '_'
  let pos: i32 = 1;
  if (idx >= 10) {
    store<u8>(buf + (pos as usize), (48 + (idx / 10)) as u8);
    pos += 1;
  }
  store<u8>(buf + (pos as usize), (48 + (idx % 10)) as u8);
  pos += 1;
  store<u8>(buf + (pos as usize), 0);
  store<i32>(lenOut, pos);
  return buf;
}

@unsafe
function appendTupTypeName(buf: usize, pos: i32, tyPtr: usize): i32 {
  if (tyPtr == 0) {
    store<u8>(buf + (pos as usize), 105);
    store<u8>(buf + ((pos + 1) as usize), 51);
    store<u8>(buf + ((pos + 2) as usize), 50);
    return pos + 3;
  }
  let t = changetype<AstNode>(tyPtr);
  for (let i: i32 = 0; i < t.nameLen && pos < 200; i++) {
    let ch = load<u8>(t.namePtr + (i as usize));
    store<u8>(buf + (pos as usize), ch);
    pos += 1;
  }
  let chPtr = t.firstChild;
  while (chPtr != 0 && pos < 200) {
    store<u8>(buf + (pos as usize), 95);
    pos += 1;
    pos = appendTupTypeName(buf, pos, chPtr);
    chPtr = changetype<AstNode>(chPtr).next;
  }
  return pos;
}

@unsafe
function ensureTupleStruct(progPtr: usize, elemTypesHead: usize, line: i32, col: i32, lenOut: usize): usize {
  let buf = alloc(256);
  store<u8>(buf, 95); // '_'
  store<u8>(buf + 1, 84); // 'T'
  store<u8>(buf + 2, 117); // 'u'
  store<u8>(buf + 3, 112); // 'p'
  let pos: i32 = 4;
  let cur = elemTypesHead;
  while (cur != 0 && pos < 220) {
    store<u8>(buf + (pos as usize), 95);
    pos += 1;
    pos = appendTupTypeName(buf, pos, cur);
    cur = changetype<AstNode>(cur).next;
  }
  store<u8>(buf + (pos as usize), 0);
  store<i32>(lenOut, pos);

  // Deduplicate existing struct
  let dc = changetype<AstNode>(progPtr).firstChild;
  while (dc != 0) {
    let d = changetype<AstNode>(dc);
    if (d.kind == NK_STRUCT && sliceEq(d.namePtr, d.nameLen, buf, pos)) {
      return d.namePtr;
    }
    dc = d.next;
  }

  let stPtr = newNode(NK_STRUCT, line, col);
  let st = changetype<AstNode>(stPtr);
  st.namePtr = buf;
  st.nameLen = pos;
  let ec = elemTypesHead;
  let idx: i32 = 0;
  let flenOut = alloc(4);
  while (ec != 0) {
    let fPtr = newNode(NK_FIELD, line, col);
    let fn2 = changetype<AstNode>(fPtr);
    fn2.namePtr = makeTupFieldName(idx, flenOut);
    fn2.nameLen = load<i32>(flenOut);
    fn2.typeNode = cloneAstSubstIdent(ec, 0, 0, 0, 0);
    appendChild(stPtr, fPtr);
    idx += 1;
    ec = changetype<AstNode>(ec).next;
  }
  appendChild(progPtr, stPtr);
  return buf;
}

@unsafe
function lowerTupleTypeNode(typePtr: usize): void {
  if (typePtr == 0) return;
  let t = changetype<AstNode>(typePtr);
  let ch = t.firstChild;
  while (ch != 0) {
    lowerTupleTypeNode(ch);
    ch = changetype<AstNode>(ch).next;
  }
  if (isTupleTypeNode(typePtr) && t.firstChild != 0 && gElabProgPtr != 0) {
    let lenOut = alloc(4);
    let sName = ensureTupleStruct(gElabProgPtr, t.firstChild, t.line, t.col, lenOut);
    t.namePtr = sName;
    t.nameLen = load<i32>(lenOut);
    t.firstChild = 0;
  }
}

@unsafe
function lowerTupleTypesInDecl(declPtr: usize): void {
  if (declPtr == 0) return;
  let d = changetype<AstNode>(declPtr);
  if (d.kind == NK_FN) {
    lowerTupleTypeNode(d.extra);
    let p = d.firstChild;
    while (p != 0) {
      lowerTupleTypeNode(changetype<AstNode>(p).typeNode);
      p = changetype<AstNode>(p).next;
    }
  } else if (d.kind == NK_GLOBAL_LET) {
    lowerTupleTypeNode(d.typeNode);
  } else if (d.kind == NK_STRUCT || d.kind == NK_CLASS || d.kind == NK_ENTITY || d.kind == NK_METACLASS) {
    let ch = d.firstChild;
    while (ch != 0) {
      let c = changetype<AstNode>(ch);
      if (c.kind == NK_FIELD || c.kind == NK_PROP) lowerTupleTypeNode(c.typeNode);
      else if (c.kind == NK_FN) lowerTupleTypesInDecl(ch);
      ch = c.next;
    }
  }
}

@unsafe
function inferElabTupleElemType(exprPtr: usize, line: i32, col: i32): usize {
  if (exprPtr == 0) return makeElabI32Type(line, col);
  let e = changetype<AstNode>(exprPtr);
  if (e.kind == NK_FLOAT) return makeElabF64Type(line, col);
  if (e.kind == NK_BOOL) {
    let t = newNode(NK_TYPE_NAMED, line, col);
    changetype<AstNode>(t).namePtr = makeStrLitBuf(98, 111, 111, 108, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4);
    changetype<AstNode>(t).nameLen = 4;
    return t;
  }
  if (e.kind == NK_STR || e.kind == NK_FSTR) return makeElabUsizeType(line, col);
  if (e.kind == NK_CAST && e.typeNode != 0) {
    lowerTupleTypeNode(e.typeNode);
    return cloneAstSubstIdent(e.typeNode, 0, 0, 0, 0);
  }
  if (e.kind == NK_RECORD_LIT && e.left != 0) {
    let rl = changetype<AstNode>(e.left);
    let t = newNode(NK_TYPE_NAMED, line, col);
    changetype<AstNode>(t).namePtr = rl.namePtr;
    changetype<AstNode>(t).nameLen = rl.nameLen;
    return t;
  }
  if (e.kind == NK_IDENT) {
    let lk = findElabLocalType(e.namePtr, e.nameLen);
    if (lk == 1) return makeElabF64Type(line, col);
    if (lk == 2 || lk == 3) return makeElabUsizeType(line, col);
  }
  if (e.kind == NK_BINARY && inferTypeKindFromAst(0, exprPtr) == 1) return makeElabF64Type(line, col);
  return makeElabI32Type(line, col);
}

@unsafe
export function elaborateProgram(progPtr: usize): void {
  gElabProgPtr = progPtr;
  gElabPrefixHead = 0;
  firstEnumVar = 0;
  withTempCounter = 0;
  matchTempCounter = 0;
  compTempCounter = 0;

  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    lowerTupleTypesInDecl(cur);
    cur = changetype<AstNode>(cur).next;
  }

  cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    let next = decl.next;
    if (decl.kind == NK_PREFIX) {
      recordElabPrefix(decl.namePtr, decl.nameLen, decl.extPtr, decl.extLen);
    } else if (decl.kind == NK_COMPTIME_IF) {
      lowerStmtNode(cur);
    } else if (decl.kind == NK_ENUM) {
      lowerEnumDecl(progPtr, cur);
    } else if (decl.kind == NK_METACLASS || decl.kind == NK_ENTITY || decl.kind == NK_STRUCT || decl.kind == NK_CLASS) {
      if (decl.kind == NK_METACLASS || decl.kind == NK_ENTITY) {
        elaborateEntity(progPtr, cur, 0);
      }
      if ((decl.kind == NK_STRUCT || decl.kind == NK_CLASS) && decl.left != 0) {
        // Defer hoisting generic struct/class methods until after monomorphization
      } else {
        hoistMethods(progPtr, cur);
      }
      if (decl.kind == NK_ENTITY) {
        let chPtr = decl.firstChild;
        while (chPtr != 0) {
          let ch = changetype<AstNode>(chPtr);
          if (ch.kind == NK_SYM_BLOCK && isEqOrConnectName(ch.namePtr, ch.nameLen)) {
            // Implicitly mark equation-bearing entities as DaeModel
            decl.intVal = decl.intVal | 1;
            break;
          }
          chPtr = ch.next;
        }
      }
    } else if (decl.kind == NK_IMPL) {
      lowerImplDecl(progPtr, cur);
    } else if (decl.kind == NK_TRAIT) {
      // Trait declarations are static interface contracts; no runtime emission
    }
    cur = next;
  }

  // Lower statement-level comptime if, with, and match across all functions (including hoisted methods/impls)
  cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_FN && decl.right != 0) {
      gElabLamHead = 0;
      gElabLocalHead = 0;
      let pCur = decl.firstChild;
      while (pCur != 0) {
        let pn = changetype<AstNode>(pCur);
        recordElabLocal(pn.namePtr, pn.nameLen, pn.typeNode, 0);
        pCur = pn.next;
      }
      lowerStmtNode(decl.right);
    } else if (decl.kind == NK_METACLASS || decl.kind == NK_ENTITY) {
      decl.resolvedIdx = 0;
    }
    cur = decl.next;
  }
  let _a = alloc(0);
}
