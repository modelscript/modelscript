// SPDX-License-Identifier: AGPL-3.0-or-later
// Monomorphization pass: specializes generic `fn name<T>(...)` calls and
// generic `struct Box<T> { ... }` / `class Box<T> { ... }` instantiations before typechecking.
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { diagErrorAtFileIdSpan } from "../diag";
import { TK_ANDAND, TK_EQEQ, TK_GT, TK_GTE, TK_LT, TK_LTE, TK_MINUS, TK_NEQ, TK_OROR, TK_PLUS, TK_SLASH, TK_STAR } from "../parse/tokens";
import { AstNode, DECL_FLAG_RETHROWS, NodeKind, appendChild, makeIdentView, makeInt, makeTypeView, newNode } from "../ir/ast";
import { cloneAstChain, cloneAstTree, copyAstNodeScalars } from "../ir/clone";
import { joinImplMethodName, joinTypeMethodName } from "../ir/names";
import { astContainsNode, canonicalAstTypeKey, canonicalizeUnionTypeInPlace, isAstUnionType } from "../ir/visit";
import { getElabEnumVars, hoistMethods } from "../elaborate/decls";
import { Elaborator } from "../elaborate/util";
import {} from "../elaborate/index";

class TypeBinding {
  paramName: String;
  typeNode: AstNode?;
  next: TypeBinding?;
}

class ConstShadow {
  name: String;
  next: ConstShadow?;
}

class MonomorphSpec {
  name: String;
  next: MonomorphSpec?;
}

class CarFloatBinding {
  name: String;
  tyKind: i32; // 1 = f64, 2 = f32
  next: CarFloatBinding?;
}

class ReportedMismatchSite {
  node: AstNode;
  next: ReportedMismatchSite?;
}

function isDigitBytes(ptr: usize, len: i32): bool {
  if (len <= 0) return false;
  let start = 0;
  unsafe { if ((ptr as u8*)[0] == ('-' as u8)) {
    if (len == 1) return false;
    start = 1;
  } }
  for (let i = start; i < len; i += 1) {
    unsafe { let c = (ptr as u8*)[i];
    if (c < ('0' as u8) || c > ('9' as u8)) return false; }
  }
  return true;
}

function parseInt64Bytes(ptr: usize, len: i32): i64 {
  let neg = false;
  let start = 0;
  unsafe { if (len > 0 && (ptr as u8*)[0] == ('-' as u8)) {
    neg = true;
    start = 1;
  } }
  let v: i64 = 0;
  for (let i = start; i < len; i += 1) {
    unsafe { let c = (ptr as u8*)[i];
    if (c >= ('0' as u8) && c <= ('9' as u8)) {
      v = v * 10 + ((c - ('0' as u8)) as i64);
    } }
  }
  return -v if neg else v;
}

function isConstIntNode(n: AstNode?): bool {
  if (n == null) return false;
  if (n.kind == NodeKind.Int) return true;
  if (n.kind == NodeKind.TypeNamed && n.firstChild == null && n.nameLen > 0) {
    return isDigitBytes(n.namePtr, n.nameLen);
  }
  return false;
}

function constIntValue(n: AstNode?): i64 {
  if (n == null) return 0;
  if (n.kind == NodeKind.Int) {
    if (n.intVal64 != 0) return n.intVal64;
    return n.intVal as i64;
  }
  if (n.kind == NodeKind.TypeNamed && n.firstChild == null && n.nameLen > 0) {
    return parseInt64Bytes(n.namePtr, n.nameLen);
  }
  return 0;
}

function makeConstIntNodeFromValue(val: i64, line: i32, col: i32): AstNode {
  let cn = newNode(NodeKind.Int, line, col);
  cn.intVal = val as i32;
  cn.intVal64 = val;
  return cn;
}

function makeConstIntNode(src: AstNode, line: i32, col: i32): AstNode {
  let val = constIntValue(src);
  let cn = newNode(NodeKind.Int, line, col);
  cn.intVal = val as i32;
  cn.intVal64 = val;
  if (src.kind == NodeKind.Int && src.nameLen > 0) {
    cn.namePtr = src.namePtr;
    cn.nameLen = src.nameLen;
  } else if (src.kind == NodeKind.TypeNamed && src.nameLen > 0 && isDigitBytes(src.namePtr, src.nameLen)) {
    cn.namePtr = src.namePtr;
    cn.nameLen = src.nameLen;
  }
  return cn;
}

function decimalI64IdentLen(val: i64): i32 {
  let v = val;
  let len = 0;
  if (v < 0) {
    len = 1; // 'm' prefix for negative int in mangled ident
    v = -v;
  }
  if (v == 0) return len + 1;
  while (v > 0) {
    len += 1;
    v = v / 10;
  }
  return len;
}

function writeDecimalI64Ident(val: i64, dst: usize, posIn: i32): i32 {
  let pos = posIn;
  let v = val;
  if (v < 0) {
    unsafe { (dst as u8*)[pos] = 'm' as u8; }
    pos += 1;
    v = -v;
  }
  if (v == 0) {
    unsafe { (dst as u8*)[pos] = '0' as u8; }
    return pos + 1;
  }
  let start = pos;
  while (v > 0) {
    unsafe { (dst as u8*)[pos] = (('0' as u8) + ((v % 10) as u8)); }
    pos += 1;
    v = v / 10;
  }
  let lo = start;
  let hi = pos - 1;
  while (lo < hi) {
    unsafe { let tmp = (dst as u8*)[lo];
    (dst as u8*)[lo] = (dst as u8*)[hi];
    (dst as u8*)[hi] = tmp; }
    lo += 1;
    hi -= 1;
  }
  return pos;
}

function isConstScalarTypeName(name: String): bool {
  if (name.equals(String.fromCString("i8" as usize))) return true;
  if (name.equals(String.fromCString("i16" as usize))) return true;
  if (name.equals(String.fromCString("i32" as usize))) return true;
  if (name.equals(String.fromCString("i64" as usize))) return true;
  if (name.equals(String.fromCString("u8" as usize))) return true;
  if (name.equals(String.fromCString("u16" as usize))) return true;
  if (name.equals(String.fromCString("u32" as usize))) return true;
  if (name.equals(String.fromCString("u64" as usize))) return true;
  if (name.equals(String.fromCString("usize" as usize))) return true;
  if (name.equals(String.fromCString("isize" as usize))) return true;
  if (name.equals(String.fromCString("bool" as usize))) return true;
  return false;
}

function isConstParamBound(prog: AstNode?, ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (ty.firstChild != null || ty.next != null) return false;
  if (isConstScalarTypeName(ty.nameView())) return true;
  if (prog != null && findConcreteDecl(prog, NodeKind.Enum, NodeKind.Enum, ty.namePtr, ty.nameLen) != null) {
    return true;
  }
  return false;
}

function isConstParamDecl(prog: AstNode?, tp: AstNode): bool {
  return tp.op == 1 || isConstParamBound(prog, tp.typeNode);
}

function isConstParamByName(prog: AstNode?, tpHead: AstNode?, name: String): bool {
  let tp = tpHead;
  while (tp != null) {
    if (tp.hasName(name)) return isConstParamDecl(prog, tp);
    tp = tp.next;
  }
  return false;
}

function tryFoldConstIntExpr(node: AstNode?): AstNode? {
  if (node == null) return null;
  if (isConstIntNode(node)) return makeConstIntNode(node, node.line, node.col);
  if (node.kind == NodeKind.Unary && node.op == TK_MINUS) {
    let inner = tryFoldConstIntExpr(node.left);
    if (inner != null) return makeConstIntNodeFromValue(-constIntValue(inner), node.line, node.col);
    return null;
  }
  if (node.kind == NodeKind.Binary) {
    let lv = tryFoldConstIntExpr(node.left);
    let rv = tryFoldConstIntExpr(node.right);
    if (lv == null || rv == null) return null;
    let a = constIntValue(lv);
    let b = constIntValue(rv);
    if (node.op == TK_PLUS) return makeConstIntNodeFromValue(a + b, node.line, node.col);
    if (node.op == TK_MINUS) return makeConstIntNodeFromValue(a - b, node.line, node.col);
    if (node.op == TK_STAR) return makeConstIntNodeFromValue(a * b, node.line, node.col);
    if (node.op == TK_SLASH && b != 0) return makeConstIntNodeFromValue(a / b, node.line, node.col);
  }
  return null;
}

function unwrapPtrOrOptType(ty: AstNode): AstNode {
  let cur = ty;
  let steps = 0;
  while (steps < 8 && cur.kind == NodeKind.TypeNamed) {
    let fc = cur.firstChild;
    if (fc != null && (cur.hasName(String.fromCString("ptr" as usize)) || cur.hasName(String.fromCString("opt" as usize)))) {
      cur = fc;
      steps += 1;
    } else {
      break;
    }
  }
  return cur;
}

function mangledOrPlainTypeName(ty: AstNode): String {
  if (ty.kind != NodeKind.TypeNamed) return String.fromBytes(0 as u8*, 0);
  let fc = ty.firstChild;
  if (fc != null) return mangleSpecName(ty.nameView(), fc);
  return ty.nameView();
}

function typeNodeToIdentLen(ty: AstNode?): i32 {
  if (ty == null) return 0;
  if (isAstUnionType(ty)) {
    return canonicalAstTypeKey(ty).len as i32;
  }
  if (ty.kind == NodeKind.Int && ty.nameLen == 0) {
    return decimalI64IdentLen(constIntValue(ty));
  }
  let len = ty.nameLen;
  let ch = ty.firstChild;
  while (ch != null) {
    len += 2 + typeNodeToIdentLen(ch);
    ch = ch.next;
  }
  if (ty.right != null) {
    len += 3 + typeNodeToIdentLen(ty.right);
  }
  return len;
}

function writeTypeNodeIdent(ty: AstNode?, dst: usize, pos: i32): i32 {
  if (ty == null) return pos;
  if (isAstUnionType(ty)) {
    let key = canonicalAstTypeKey(ty);
    let kLen = key.len as i32;
    for (let i = 0; i < kLen; i++) {
      unsafe { (dst as u8*)[pos] = key.data[i]; }
      pos += 1;
    }
    return pos;
  }
  if (ty.kind == NodeKind.Int && ty.nameLen == 0) {
    return writeDecimalI64Ident(constIntValue(ty), dst, pos);
  }
  for (let i = 0; i < ty.nameLen; i++) {
    unsafe { (dst as u8*)[pos] = (ty.namePtr as u8*)[i]; }
    pos += 1;
  }
  let ch = ty.firstChild;
  while (ch != null) {
    unsafe { (dst as u8*)[pos] = '_' as u8; }
    pos += 1;
    unsafe { (dst as u8*)[pos] = '_' as u8; }
    pos += 1;
    pos = writeTypeNodeIdent(ch, dst, pos);
    ch = ch.next;
  }
  if (ty.right != null) {
    unsafe { (dst as u8*)[pos] = '_' as u8; }
    pos += 1;
    unsafe { (dst as u8*)[pos] = 'r' as u8; }
    pos += 1;
    unsafe { (dst as u8*)[pos] = '_' as u8; }
    pos += 1;
    pos = writeTypeNodeIdent(ty.right, dst, pos);
  }
  return pos;
}

function mangleSpecName(base: String, typeArgs: AstNode?): String {
  let baseLen = base.len as i32;
  let total = baseLen;
  let ta = typeArgs;
  while (ta != null) {
    total += 2 + typeNodeToIdentLen(ta);
    ta = ta.next;
  }
  unsafe { let buf = alloc(total + 1) as u8*;
  let pos = 0;
  for (let i = 0; i < baseLen; i++) {
    buf[pos] = base.data[i];
    pos += 1;
  }
  ta = typeArgs;
  while (ta != null) {
    buf[pos] = '_' as u8; pos += 1;
    buf[pos] = '_' as u8; pos += 1;
    pos = writeTypeNodeIdent(ta, buf as usize, pos);
    ta = ta.next;
  }
  buf[pos] = 0 as u8;
  return String.fromBytes(buf, pos); }
}

function findTypeBinding(bindings: TypeBinding?, name: String): AstNode? {
  let cur = bindings;
  while (cur != null) {
    if (cur.paramName.equals(name)) return cur.typeNode;
    cur = cur.next;
  }
  return null;
}

function isConstShadowed(shadows: ConstShadow?, name: String): bool {
  let cur = shadows;
  while (cur != null) {
    if (cur.name.equals(name)) return true;
    cur = cur.next;
  }
  return false;
}

function pushConstShadow(shadows: ConstShadow?, name: String): ConstShadow? {
  if (name.len <= 0) return shadows;
  return ConstShadow { name: name, next: shadows };
}

function cloneAstSubstScoped(node: AstNode?, bindings: TypeBinding?, shadows: ConstShadow?, depth: i32): AstNode? {
  if (node == null || depth > 96) return null;
  let src = node;
  if (src.kind == NodeKind.TypeNamed) {
    let boundTy = findTypeBinding(bindings, src.nameView());
    if (boundTy != null && src.firstChild == null) {
      if (isConstIntNode(boundTy)) {
        return makeConstIntNode(boundTy, src.line, src.col);
      }
      return cloneAstSubstScoped(boundTy, null, null, depth + 1);
    }
    let dstTy = newNode(src.kind, src.line, src.col);
    copyAstNodeScalars(dstTy, src);
    let isFixedArr = src.hasName(String.fromCString("__array" as usize));
    dstTy.right = cloneAstSubstScoped(src.right, bindings, null, depth + 1);
    if (isFixedArr && dstTy.right != null && dstTy.right.kind == NodeKind.Binary) {
      let folded = tryFoldConstIntExpr(dstTy.right);
      if (folded != null) dstTy.right = folded;
    }
    let chTy = src.firstChild;
    while (chTy != null) {
      appendChild(dstTy, cloneAstSubstScoped(chTy, bindings, null, depth + 1));
      chTy = chTy.next;
    }
    if (isAstUnionType(dstTy)) {
      canonicalizeUnionTypeInPlace(dstTy, 0);
    }
    return dstTy;
  }
  if (src.kind == NodeKind.Ident) {
    if (!isConstShadowed(shadows, src.nameView())) {
      let boundVal = findTypeBinding(bindings, src.nameView());
      if (boundVal != null && isConstIntNode(boundVal)) {
        return makeConstIntNode(boundVal, src.line, src.col);
      }
    }
  }
  if (src.kind == NodeKind.Fn) {
    let dstFn = newNode(src.kind, src.line, src.col);
    copyAstNodeScalars(dstFn, src);
    let fnShadows = shadows;
    let tpTail: AstNode? = null;
    let tpCur = src.left;
    while (tpCur != null) {
      let tpClone = cloneAstSubstScoped(tpCur, null, null, depth + 1);
      if (tpClone != null) {
        tpClone.next = null;
        if (tpTail == null) dstFn.left = tpClone;
        else tpTail.next = tpClone;
        tpTail = tpClone;
      }
      if (depth > 0 && tpCur.nameLen > 0) {
        fnShadows = pushConstShadow(fnShadows, tpCur.nameView());
      }
      tpCur = tpCur.next;
    }
    dstFn.extra = cloneAstSubstScoped(src.extra, bindings, null, depth + 1);
    dstFn.throwsType = cloneAstSubstScoped(src.throwsType, bindings, null, depth + 1);
    let pCur = src.firstChild;
    while (pCur != null) {
      appendChild(dstFn, cloneAstSubstScoped(pCur, bindings, shadows, depth + 1));
      if (pCur.kind == NodeKind.Param && pCur.nameLen > 0) {
        fnShadows = pushConstShadow(fnShadows, pCur.nameView());
      }
      pCur = pCur.next;
    }
    let tnTail: AstNode? = null;
    let tnCur = src.typeNode;
    while (tnCur != null) {
      let tnClone = cloneAstSubstScoped(tnCur, bindings, fnShadows, depth + 1);
      if (tnClone != null) {
        tnClone.next = null;
        if (tnTail == null) dstFn.typeNode = tnClone;
        else tnTail.next = tnClone;
        tnTail = tnClone;
      }
      tnCur = tnCur.next;
    }
    dstFn.right = cloneAstSubstScoped(src.right, bindings, fnShadows, depth + 1);
    return dstFn;
  }
  if (src.kind == NodeKind.Lambda) {
    let dstLam = newNode(src.kind, src.line, src.col);
    copyAstNodeScalars(dstLam, src);
    dstLam.extra = cloneAstSubstScoped(src.extra, bindings, null, depth + 1);
    let lamShadows = shadows;
    let pCur = src.firstChild;
    while (pCur != null) {
      appendChild(dstLam, cloneAstSubstScoped(pCur, bindings, shadows, depth + 1));
      if (pCur.kind == NodeKind.Param && pCur.nameLen > 0) {
        lamShadows = pushConstShadow(lamShadows, pCur.nameView());
      }
      pCur = pCur.next;
    }
    dstLam.right = cloneAstSubstScoped(src.right, bindings, lamShadows, depth + 1);
    return dstLam;
  }
  if (src.kind == NodeKind.Block) {
    let dstBlk = newNode(src.kind, src.line, src.col);
    copyAstNodeScalars(dstBlk, src);
    let blkShadows = shadows;
    let ch = src.firstChild;
    while (ch != null) {
      appendChild(dstBlk, cloneAstSubstScoped(ch, bindings, blkShadows, depth + 1));
      if ((ch.kind == NodeKind.Let || ch.kind == NodeKind.Signal || ch.kind == NodeKind.Derived) && ch.nameLen > 0) {
        blkShadows = pushConstShadow(blkShadows, ch.nameView());
      }
      ch = ch.next;
    }
    return dstBlk;
  }
  if (src.kind == NodeKind.For) {
    let dstFor = newNode(src.kind, src.line, src.col);
    copyAstNodeScalars(dstFor, src);
    let forShadows = shadows;
    let initSrc = src.extra;
    if (initSrc != null) {
      dstFor.extra = cloneAstSubstScoped(initSrc, bindings, forShadows, depth + 1);
      if (initSrc.kind == NodeKind.Let && initSrc.nameLen > 0) {
        forShadows = pushConstShadow(forShadows, initSrc.nameView());
      }
    }
    dstFor.left = cloneAstSubstScoped(src.left, bindings, forShadows, depth + 1);
    dstFor.right = cloneAstSubstScoped(src.right, bindings, forShadows, depth + 1);
    let ch = src.firstChild;
    while (ch != null) {
      appendChild(dstFor, cloneAstSubstScoped(ch, bindings, forShadows, depth + 1));
      ch = ch.next;
    }
    return dstFor;
  }
  if (src.kind == NodeKind.ForIn) {
    let dstFi = newNode(src.kind, src.line, src.col);
    copyAstNodeScalars(dstFi, src);
    dstFi.left = cloneAstSubstScoped(src.left, bindings, shadows, depth + 1);
    let fiShadows = pushConstShadow(shadows, src.nameView()) if src.nameLen > 0 else shadows;
    dstFi.right = cloneAstSubstScoped(src.right, bindings, fiShadows, depth + 1);
    return dstFi;
  }
  if (src.kind == NodeKind.Try) {
    let dstTry = newNode(src.kind, src.line, src.col);
    copyAstNodeScalars(dstTry, src);
    dstTry.left = cloneAstSubstScoped(src.left, bindings, shadows, depth + 1);
    let tryShadows = shadows;
    if ((src.op == 1 || src.op == 3) && src.nameLen > 0) {
      tryShadows = pushConstShadow(tryShadows, src.nameView());
    }
    dstTry.right = cloneAstSubstScoped(src.right, bindings, tryShadows, depth + 1);
    return dstTry;
  }
  if (src.kind == NodeKind.Comp) {
    let dstComp = newNode(src.kind, src.line, src.col);
    copyAstNodeScalars(dstComp, src);
    dstComp.right = cloneAstSubstScoped(src.right, bindings, shadows, depth + 1);
    let cShadows = pushConstShadow(shadows, src.nameView()) if src.nameLen > 0 else shadows;
    dstComp.left = cloneAstSubstScoped(src.left, bindings, cShadows, depth + 1);
    dstComp.extra = cloneAstSubstScoped(src.extra, bindings, cShadows, depth + 1);
    return dstComp;
  }
  let dst = newNode(src.kind, src.line, src.col);
  copyAstNodeScalars(dst, src);
  let tnTail2: AstNode? = null;
  let tnCur2 = src.typeNode;
  while (tnCur2 != null) {
    let tnClone2 = cloneAstSubstScoped(tnCur2, bindings, null, depth + 1);
    if (tnClone2 != null) {
      tnClone2.next = null;
      if (tnTail2 == null) dst.typeNode = tnClone2;
      else tnTail2.next = tnClone2;
      tnTail2 = tnClone2;
    }
    tnCur2 = tnCur2.next;
  }
  dst.throwsType = cloneAstSubstScoped(src.throwsType, bindings, null, depth + 1);
  dst.left = cloneAstSubstScoped(src.left, bindings, shadows, depth + 1);
  dst.right = cloneAstSubstScoped(src.right, bindings, shadows, depth + 1);
  // `extra` can hold a list (explicit type arguments chained through `next`): clone the whole chain.
  let exTail: AstNode? = null;
  let exCur = src.extra;
  while (exCur != null) {
    let exClone = cloneAstSubstScoped(exCur, bindings, shadows, depth + 1);
    if (exClone != null) {
      exClone.next = null;
      if (exTail == null) dst.extra = exClone;
      else exTail.next = exClone;
      exTail = exClone;
    }
    exCur = exCur.next;
  }
  let ch = src.firstChild;
  while (ch != null) {
    appendChild(dst, cloneAstSubstScoped(ch, bindings, shadows, depth + 1));
    ch = ch.next;
  }
  let callee = dst.left;
  let arg0 = dst.firstChild;
  if (dst.kind == NodeKind.Call && callee != null && arg0 != null) {
    if (
      callee.kind == NodeKind.Ident &&
      (callee.hasName(String.fromCString("sizeof" as usize)) ||
        callee.hasName(String.fromCString("alignof" as usize))) &&
      arg0.kind == NodeKind.Ident
    ) {
      let boundTy = findTypeBinding(bindings, arg0.nameView());
      if (boundTy != null) {
        let bt = boundTy;
        let bfc = bt.firstChild;
        if ((bfc != null && bt.hasName(String.fromCString("ptr" as usize))) || bt.hasName(String.fromCString("Fn" as usize))) {
          arg0.namePtr = "usize" as usize;
          arg0.nameLen = 5;
        } else if (bfc != null && bt.hasName(String.fromCString("opt" as usize))) {
          let optTy = cloneAstSubstScoped(bt, null, null, depth + 1);
          if (optTy != null) {
            optTy.next = arg0.next;
            dst.firstChild = optTy;
          }
        } else if (bfc != null) {
          let spec = mangleSpecName(bt.nameView(), bfc);
          arg0.setNameView(spec);
        } else {
          arg0.namePtr = bt.namePtr;
          arg0.nameLen = bt.nameLen;
        }
      }
    }
  }
  return dst;
}

function cloneAstSubst(node: AstNode?, bindings: TypeBinding?, depth: i32): AstNode? {
  return cloneAstSubstScoped(node, bindings, null, depth);
}

function buildBindings(paramHead: AstNode?, argHead: AstNode?): TypeBinding? {
  let head: TypeBinding? = null;
  let p = paramHead;
  let a = argHead;
  while (p != null && a != null) {
    head = TypeBinding { paramName: p.nameView(), typeNode: a, next: head };
    p = p.next;
    a = a.next;
  }
  return head;
}

const MONO_IDX_INIT_BUCKETS: i32 = 4096;
const MONO_IDX_INIT_NODES: i32 = 2048;

let gMonoIdxActive: bool = false;
let gMonoIdxProg: AstNode? = null;
let gMonoIdxSlots: usize = 0; // i32[gMonoIdxBucketCap], -1 = empty
let gMonoIdxBucketCap: i32 = 0;
let gMonoIdxBucketMask: i32 = 0;
let gMonoIdxNodes: usize = 0; // AstNode*[gMonoIdxNodeCap]
let gMonoIdxNext: usize = 0;  // i32[gMonoIdxNodeCap] (chain of decls with same hash bucket)
let gMonoIdxNodeCap: i32 = 0;
let gMonoIdxNodeCount: i32 = 0;
let gMonoHasAnyGenericDecl: bool = false;
let gMonoHasAnyGenericMethod: bool = false;
let gMonoHasAnyRethrows: bool = false;
let gMonoHasStringStruct: bool = false;

function fnv1a32Mono(ptr: usize, len: i32): u32 {
  unsafe { let b = ptr as u8*;
  let h: u32 = 2166136261 as u32;
  let i = 0;
  while (i < len) {
    h = (h ^ (b[i] as u32)) * (16777619 as u32);
    i += 1;
  }
  return h; }
}

function fnv1a32MonoJoined(p1: usize, l1: i32, p2: usize, l2: i32): u32 {
  unsafe { let b1 = p1 as u8*;
  let b2 = p2 as u8*;
  let h: u32 = 2166136261 as u32;
  let i = 0;
  while (i < l1) {
    h = (h ^ (b1[i] as u32)) * (16777619 as u32);
    i += 1;
  }
  h = (h ^ (95 as u32)) * (16777619 as u32);
  let j = 0;
  while (j < l2) {
    h = (h ^ (b2[j] as u32)) * (16777619 as u32);
    j += 1;
  }
  return h; }
}

function monoIdxGrowNodes(): void {
  let oldCap = gMonoIdxNodeCap;
  let newCap = oldCap * 2;
  let newNodes = alloc((newCap * 8) as usize);
  let newNext = alloc((newCap * 4) as usize);
  unsafe { let on = gMonoIdxNodes as usize*;
  let ox = gMonoIdxNext as i32*;
  let nn = newNodes as usize*;
  let nx = newNext as i32*;
  let i = 0;
  while (i < oldCap) {
    nn[i] = on[i];
    nx[i] = ox[i];
    i += 1;
  } }
  gMonoIdxNodes = newNodes;
  gMonoIdxNext = newNext;
  gMonoIdxNodeCap = newCap;
}

function monoIdxAdd(d: AstNode): void {
  if (!gMonoIdxActive || d.nameLen <= 0 || d.namePtr == 0) return;
  if (d.left != null) {
    if (d.kind == NodeKind.Fn || d.kind == NodeKind.Struct || d.kind == NodeKind.Class || d.kind == NodeKind.Enum) {
      gMonoHasAnyGenericDecl = true;
    }
  }
  if ((d.op & DECL_FLAG_RETHROWS) != 0) {
    gMonoHasAnyRethrows = true;
  }
  if (d.kind == NodeKind.Struct && d.nameLen == 6 && bytesSliceEqual(d.namePtr, 6, "String" as usize, 6)) {
    gMonoHasStringStruct = true;
  }
  if (gMonoIdxNodeCount >= gMonoIdxNodeCap) {
    monoIdxGrowNodes();
  }
  let idx = gMonoIdxNodeCount;
  gMonoIdxNodeCount += 1;
  unsafe { let nodes = gMonoIdxNodes as usize*;
  let nexts = gMonoIdxNext as i32*;
  let slots = gMonoIdxSlots as i32*;
  nodes[idx] = d as usize;
  nexts[idx] = -1;
  let bucket = (fnv1a32Mono(d.namePtr, d.nameLen) as i32) & gMonoIdxBucketMask;
  let head = slots[bucket];
  if (head < 0) {
    slots[bucket] = idx;
    return;
  }
  // Append to tail to preserve exact forward declaration scan order.
  let cur = head;
  while (nexts[cur] >= 0) cur = nexts[cur];
  nexts[cur] = idx; }
}

export function monoIdxBuild(prog: AstNode): void {
  gMonoIdxProg = prog;
  gMonoIdxBucketCap = MONO_IDX_INIT_BUCKETS;
  gMonoIdxBucketMask = MONO_IDX_INIT_BUCKETS - 1;
  gMonoIdxNodeCap = MONO_IDX_INIT_NODES;
  gMonoIdxNodeCount = 0;
  gMonoIdxSlots = alloc((MONO_IDX_INIT_BUCKETS * 4) as usize);
  gMonoIdxNodes = alloc((MONO_IDX_INIT_NODES * 8) as usize);
  gMonoIdxNext = alloc((MONO_IDX_INIT_NODES * 4) as usize);
  unsafe { let slots = gMonoIdxSlots as i32*;
  let z = 0;
  while (z < MONO_IDX_INIT_BUCKETS) {
    slots[z] = -1;
    z += 1;
  } }
  gMonoHasAnyGenericDecl = false;
  gMonoHasAnyGenericMethod = false;
  gMonoHasAnyRethrows = false;
  gMonoHasStringStruct = false;
  gMonoIdxActive = true;
  let cur = prog.firstChild;
  while (cur != null) {
    let d = cur;
    monoIdxAdd(d);
    if (!gMonoHasAnyGenericMethod && (d.kind == NodeKind.Struct || d.kind == NodeKind.Class)) {
      let ch = d.firstChild;
      while (ch != null) {
        if (ch.kind == NodeKind.Fn && ch.left != null) {
          gMonoHasAnyGenericMethod = true;
          break;
        }
        ch = ch.next;
      }
    }
    cur = d.next;
  }
}

export function monoIdxClear(): void {
  gMonoIdxActive = false;
  gMonoIdxProg = null;
}

function findGenericMethodDecl(prog: AstNode, typeName: String, methodName: String): AstNode? {
  let tLen = typeName.len as i32;
  let mLen = methodName.len as i32;
  let total = tLen + 1 + mLen;
  if (gMonoIdxActive && gMonoIdxProg == prog && tLen > 0 && mLen > 0) {
    let bucket = (fnv1a32MonoJoined(typeName.data as usize, tLen, methodName.data as usize, mLen) as i32) & gMonoIdxBucketMask;
    unsafe { let slots = gMonoIdxSlots as i32*;
    let nodes = gMonoIdxNodes as usize*;
    let nexts = gMonoIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let d = nodes[idx] as AstNode;
      if (
        d.kind == NodeKind.Fn &&
        d.left != null &&
        d.nameLen == total &&
        (d.namePtr as u8*)[tLen] == 95u8 &&
        bytesSliceEqual(d.namePtr, tLen, typeName.data as usize, tLen) &&
        bytesSliceEqual(d.namePtr + ((tLen + 1) as usize), mLen, methodName.data as usize, mLen)
      ) {
        return d;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    let d = cur;
    unsafe { if (
      d.kind == NodeKind.Fn &&
      d.left != null &&
      d.nameLen == total &&
      (d.namePtr as u8*)[tLen] == 95u8 &&
      bytesSliceEqual(d.namePtr, tLen, typeName.data as usize, tLen) &&
      bytesSliceEqual(d.namePtr + ((tLen + 1) as usize), mLen, methodName.data as usize, mLen)
    ) {
      return d;
    } }
    cur = d.next;
  }
  return null;
}

export function findConcreteMethodDecl(prog: AstNode?, typeName: String, methodName: String): AstNode? {
  if (prog == null) return null;
  let tLen = typeName.len as i32;
  let mLen = methodName.len as i32;
  let total = tLen + 1 + mLen;
  if (gMonoIdxActive && gMonoIdxProg == prog && tLen > 0 && mLen > 0) {
    let bucket = (fnv1a32MonoJoined(typeName.data as usize, tLen, methodName.data as usize, mLen) as i32) & gMonoIdxBucketMask;
    unsafe { let slots = gMonoIdxSlots as i32*;
    let nodes = gMonoIdxNodes as usize*;
    let nexts = gMonoIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let d = nodes[idx] as AstNode;
      if (
        d.kind == NodeKind.Fn &&
        d.left == null &&
        d.nameLen == total &&
        (d.namePtr as u8*)[tLen] == 95u8 &&
        bytesSliceEqual(d.namePtr, tLen, typeName.data as usize, tLen) &&
        bytesSliceEqual(d.namePtr + ((tLen + 1) as usize), mLen, methodName.data as usize, mLen)
      ) {
        return d;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    let d = cur;
    unsafe { if (
      d.kind == NodeKind.Fn &&
      d.left == null &&
      d.nameLen == total &&
      (d.namePtr as u8*)[tLen] == 95u8 &&
      bytesSliceEqual(d.namePtr, tLen, typeName.data as usize, tLen) &&
      bytesSliceEqual(d.namePtr + ((tLen + 1) as usize), mLen, methodName.data as usize, mLen)
    ) {
      return d;
    } }
    cur = d.next;
  }
  return null;
}

function findGenericDecl(prog: AstNode, kindA: i32, kindB: i32, name: String): AstNode? {
  let nLen = name.len as i32;
  if (gMonoIdxActive && gMonoIdxProg == prog && nLen > 0) {
    let bucket = (fnv1a32Mono(name.data as usize, nLen) as i32) & gMonoIdxBucketMask;
    unsafe { let slots = gMonoIdxSlots as i32*;
    let nodes = gMonoIdxNodes as usize*;
    let nexts = gMonoIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let d = nodes[idx] as AstNode;
      if ((d.kind == kindA || d.kind == kindB) && d.left != null && d.nameLen == nLen && bytesSliceEqual(d.namePtr, nLen, name.data as usize, nLen)) {
        return d;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    let d = cur;
    if ((d.kind == kindA || d.kind == kindB) && d.left != null && d.hasName(name)) {
      return d;
    }
    cur = d.next;
  }
  return null;
}

function rewriteReceiverType(f: AstNode, newName: String): void {
  let p = f.firstChild;
  if (p != null) {
    let tn = p.typeNode;
    if (p.hasName(String.fromCString("self" as usize)) && tn != null) {
      tn.namePtr = newName.data as usize;
      tn.nameLen = newName.len as i32;
      tn.firstChild = null;
    }
  }
}

function isReceiverParamNode(p: AstNode): bool {
  return p.hasName(String.fromCString("this" as usize)) || p.hasName(String.fromCString("self" as usize));
}

function isVoidTypeNodeOrNull(ty: AstNode?): bool {
  if (ty == null) return true;
  return ty.kind == NodeKind.TypeNamed && ty.firstChild == null && ty.hasName(String.fromCString("void" as usize));
}

function writeTypeNodeFormatted(buf: ByteBuffer, ty: AstNode?, bindings: TypeBinding?, depth: i32): void {
  if (depth > 32) {
    buf.writeString("..." as u8*);
    return;
  }
  if (ty == null) {
    buf.writeString("void" as u8*);
    return;
  }
  if (ty.kind == NodeKind.Int) {
    buf.writeDecimalI32(ty.intVal);
    return;
  }
  if (ty.kind == NodeKind.TypeNamed && ty.firstChild == null && bindings != null) {
    let bound = findTypeBinding(bindings, ty.nameView());
    if (bound != null) {
      writeTypeNodeFormatted(buf, bound, null, depth + 1);
      return;
    }
  }
  if (ty.kind == NodeKind.TypeNamed && ty.hasName(String.fromCString("Fn" as usize))) {
    buf.writeByte(40); // '('
    let pc = ty.firstChild;
    let first = true;
    while (pc != null) {
      if (!first) buf.writeString(", " as u8*);
      writeTypeNodeFormatted(buf, pc, bindings, depth + 1);
      first = false;
      pc = pc.next;
    }
    buf.writeString(") => " as u8*);
    writeTypeNodeFormatted(buf, ty.right, bindings, depth + 1);
    return;
  }
  buf.writeView(ty.nameView());
  let ch = ty.firstChild;
  if (ch != null) {
    buf.writeByte(60); // '<'
    let first = true;
    while (ch != null) {
      if (!first) buf.writeString(", " as u8*);
      writeTypeNodeFormatted(buf, ch, bindings, depth + 1);
      first = false;
      ch = ch.next;
    }
    buf.writeByte(62); // '>'
  }
  if (ty.right != null) {
    buf.writeString(" -> " as u8*);
    writeTypeNodeFormatted(buf, ty.right, bindings, depth + 1);
  }
}

function writeMethodSigFormatted(buf: ByteBuffer, fnNode: AstNode, bindings: TypeBinding?): void {
  buf.writeByte(40); // '('
  let p = fnNode.firstChild;
  if (p != null && isReceiverParamNode(p)) p = p.next;
  let first = true;
  while (p != null) {
    if (!first) buf.writeString(", " as u8*);
    if (p.typeNode != null) writeTypeNodeFormatted(buf, p.typeNode, bindings, 0);
    else buf.writeString("<untyped>" as u8*);
    first = false;
    p = p.next;
  }
  buf.writeString("): " as u8*);
  if (isVoidTypeNodeOrNull(fnNode.extra)) buf.writeString("void" as u8*);
  else writeTypeNodeFormatted(buf, fnNode.extra, bindings, 0);
  if (fnNode.throwsType != null) {
    buf.writeString(" throws " as u8*);
    writeTypeNodeFormatted(buf, fnNode.throwsType, bindings, 0);
  }
}

function typeNodesMatch(
  prog: AstNode,
  expectedRaw: AstNode?,
  actual: AstNode?,
  bindings: TypeBinding?,
  isReturn: bool,
  depth: i32
): bool {
  if (depth > 32) return false;
  let expected = expectedRaw;
  let expBinds = bindings;
  if (expected != null && expected.kind == NodeKind.TypeNamed && expected.firstChild == null && expBinds != null) {
    let bound = findTypeBinding(expBinds, expected.nameView());
    if (bound != null) {
      expected = bound;
      expBinds = null;
    }
  }
  if (expected == null || actual == null) {
    if (isReturn) return isVoidTypeNodeOrNull(expected) && isVoidTypeNodeOrNull(actual);
    return expected == null && actual == null;
  }
  if (expected.kind == NodeKind.Int || actual.kind == NodeKind.Int) {
    return expected.kind == NodeKind.Int && actual.kind == NodeKind.Int && expected.intVal == actual.intVal;
  }
  if (expected.kind != NodeKind.TypeNamed || actual.kind != NodeKind.TypeNamed) return false;

  let efc = expected.firstChild;
  let afc = actual.firstChild;
  if (efc != null && afc == null) {
    let resolvedArgs: AstNode? = cloneAstSubst(expected, expBinds, 0) if expBinds != null else expected;
    if (resolvedArgs != null && resolvedArgs.firstChild != null) {
      let mangled = mangleSpecName(resolvedArgs.nameView(), resolvedArgs.firstChild);
      if (mangled.equals(actual.nameView())) return true;
    }
    return false;
  }
  if (efc == null && afc != null) {
    let mangled = mangleSpecName(actual.nameView(), afc);
    if (mangled.equals(expected.nameView())) return true;
    return false;
  }
  if (!expected.nameView().equals(actual.nameView())) return false;
  let ec = efc;
  let ac = afc;
  while (ec != null && ac != null) {
    if (!typeNodesMatch(prog, ec, ac, expBinds, false, depth + 1)) return false;
    ec = ec.next;
    ac = ac.next;
  }
  if (ec != null || ac != null) return false;
  if (expected.right != null || actual.right != null) {
    return typeNodesMatch(prog, expected.right, actual.right, expBinds, true, depth + 1);
  }
  return true;
}

function findTraitMethodImplFn(prog: AstNode, traitName: String, tyName: String, methodName: String): AstNode? {
  let implName = joinImplMethodName(traitName, tyName, methodName);
  let implFn = findConcreteDecl(prog, NodeKind.Fn, NodeKind.Fn, implName.data as usize, implName.len as i32);
  if (implFn != null) return implFn;

  let curName = tyName;
  let steps = 0;
  while (steps < 32) {
    let mFn = findConcreteMethodDecl(prog, curName, methodName);
    if (mFn != null) return mFn;
    let cls = findConcreteDecl(prog, NodeKind.Class, NodeKind.Class, curName.data as usize, curName.len as i32);
    if (cls == null) break;
    let baseTy = cls.right;
    if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
    let nextName = baseTy.nameView();
    if (nextName.equals(curName)) break;
    curName = nextName;
    steps += 1;
  }
  return null;
}

function checkTraitMethodSignature(prog: AstNode, ifaceFn: AstNode, implFn: AstNode, bindings: TypeBinding?): bool {
  let ip = ifaceFn.firstChild;
  if (ip != null && isReceiverParamNode(ip)) ip = ip.next;
  let mp = implFn.firstChild;
  if (mp != null && isReceiverParamNode(mp)) mp = mp.next;
  while (ip != null && mp != null) {
    if (!typeNodesMatch(prog, ip.typeNode, mp.typeNode, bindings, false, 0)) return false;
    ip = ip.next;
    mp = mp.next;
  }
  if (ip != null || mp != null) return false;
  if (!typeNodesMatch(prog, ifaceFn.extra, implFn.extra, bindings, true, 0)) return false;
  if (ifaceFn.throwsType != null || implFn.throwsType != null) {
    if (ifaceFn.throwsType == null || implFn.throwsType == null) return false;
    if (!typeNodesMatch(prog, ifaceFn.throwsType, implFn.throwsType, bindings, false, 0)) return false;
  }
  return true;
}

function hasTraitImplPrefix(prog: AstNode, traitName: String, tyName: String): bool {
  let trLen = traitName.len as i32;
  let tyLen = tyName.len as i32;
  let needPrefixLen = trLen + 2 + tyLen + 2;
  let c = prog.firstChild;
  while (c != null) {
    let d = c;
    if (d.kind == NodeKind.Fn && d.nameLen > needPrefixLen) {
      let off = trLen + 2;
      unsafe { if (
        bytesSliceEqual(d.namePtr, trLen, traitName.data as usize, trLen) &&
        (d.namePtr as u8*)[trLen] == ('_' as u8) &&
        (d.namePtr as u8*)[trLen + 1] == ('_' as u8) &&
        bytesSliceEqual(d.namePtr + (off as usize), tyLen, tyName.data as usize, tyLen) &&
        (d.namePtr as u8*)[off + tyLen] == ('_' as u8) &&
        (d.namePtr as u8*)[off + tyLen + 1] == ('_' as u8)
      ) {
        return true;
      } }
    }
    c = d.next;
  }
  return false;
}

function verifyTraitBoundForType(prog: AstNode, bn: AstNode, tan: AstNode, siteNode: AstNode): bool {
  let traitName = bn.nameView();
  let tanName = mangleSpecName(tan.nameView(), tan.firstChild) if tan.firstChild != null else tan.nameView();
  let ifaceNode = findConcreteDecl(prog, NodeKind.Trait, NodeKind.Trait, bn.namePtr, bn.nameLen);
  if (ifaceNode == null) {
    if (!hasTraitImplPrefix(prog, traitName, tanName)) {
      let msg = new ByteBuffer(128);
      msg.writeString("Type '" as u8*);
      msg.writeView(tanName);
      msg.writeString("' does not implement trait bound '" as u8*);
      msg.writeView(traitName);
      msg.writeByte(39); // '\''
      diagErrorAtFileIdSpan(siteNode.fileId, siteNode.line, siteNode.col, siteNode.getEndLine(), siteNode.getEndCol(), msg.toView());
      return false;
    }
    return true;
  }

  let bindings: TypeBinding? = TypeBinding {
    paramName: String.fromCString("Self" as usize),
    typeNode: tan,
    next: null,
  };
  if (ifaceNode.left != null && bn.firstChild != null) {
    let traitBinds = buildBindings(ifaceNode.left, bn.firstChild);
    if (traitBinds != null) {
      let tail = traitBinds;
      while (tail.next != null) tail = tail.next;
      tail.next = bindings;
      bindings = traitBinds;
    }
  }

  let ok = true;
  let m = ifaceNode.firstChild;
  while (m != null) {
    let mn = m;
    if (mn.kind == NodeKind.Fn && mn.nameLen > 0) {
      let mName = mn.nameView();
      let implFn = findTraitMethodImplFn(prog, traitName, tanName, mName);
      if (implFn == null) {
        let msg = new ByteBuffer(160);
        msg.writeString("Type '" as u8*);
        msg.writeView(tanName);
        msg.writeString("' does not implement trait bound '" as u8*);
        msg.writeView(traitName);
        msg.writeString("': missing method '" as u8*);
        msg.writeView(mName);
        msg.writeByte(39); // '\''
        diagErrorAtFileIdSpan(siteNode.fileId, siteNode.line, siteNode.col, siteNode.getEndLine(), siteNode.getEndCol(), msg.toView());
        ok = false;
      } else if (!checkTraitMethodSignature(prog, mn, implFn, bindings)) {
        let msg = new ByteBuffer(224);
        msg.writeString("Type '" as u8*);
        msg.writeView(tanName);
        msg.writeString("' does not implement trait bound '" as u8*);
        msg.writeView(traitName);
        msg.writeString("': method '" as u8*);
        msg.writeView(mName);
        msg.writeString("' has incompatible signature (expected " as u8*);
        writeMethodSigFormatted(msg, mn, bindings);
        msg.writeString(", got " as u8*);
        writeMethodSigFormatted(msg, implFn, null);
        msg.writeByte(41); // ')'
        diagErrorAtFileIdSpan(siteNode.fileId, siteNode.line, siteNode.col, siteNode.getEndLine(), siteNode.getEndCol(), msg.toView());
        ok = false;
      }
    }
    m = mn.next;
  }
  return ok;
}

function verifyTraitBounds(prog: AstNode, tpHead: AstNode?, typeArgs: AstNode?, siteNode: AstNode): bool {
  let ok = true;
  let tp = tpHead;
  let ta = typeArgs;
  while (tp != null && ta != null) {
    let tpn = tp;
    let tan = ta;
    if (isConstParamDecl(prog, tpn)) {
      tp = tpn.next;
      ta = tan.next;
      continue;
    }
    let bCur = tpn.typeNode;
    while (bCur != null) {
      let bn = bCur;
      if (bn.nameLen > 0 && tan.nameLen > 0) {
        if (!verifyTraitBoundForType(prog, bn, tan, siteNode)) {
          ok = false;
        }
      }
      bCur = bn.next;
    }
    tp = tpn.next;
    ta = tan.next;
  }
  return ok;
}

function makePrimTypeNode(name: String, line: i32, col: i32): AstNode {
  return makeTypeView(name, line, col);
}

// A generic call whose type arguments cannot be inferred from its arguments must spell them out.
function reportCannotInfer(callee: AstNode, line: i32, col: i32): void {
  // Strip the module mangling prefix `_m<digits>_` for display.
  let namePtr = callee.namePtr;
  let nameLen = callee.nameLen;
  unsafe { if (nameLen > 3 && (namePtr as u8*)[0] == ('_' as u8) && (namePtr as u8*)[1] == ('m' as u8)) {
    let k = 2;
    while (k < nameLen && (namePtr as u8*)[k] >= ('0' as u8) && (namePtr as u8*)[k] <= ('9' as u8)) k += 1;
    if (k < nameLen && k > 2 && (namePtr as u8*)[k] == ('_' as u8)) {
      namePtr = namePtr + ((k + 1) as usize);
      nameLen = nameLen - (k + 1);
    }
  } }
  let b = new ByteBuffer(96);
  b.writeString("cannot infer the type arguments of '" as u8*);
  unsafe { b.writeBytes(namePtr as u8*, nameLen); }
  b.writeString("'; write " as u8*);
  unsafe { b.writeBytes(namePtr as u8*, nameLen); }
  b.writeString("<T>(...)" as u8*);
  diagErrorAtFileIdSpan(callee.fileId, line, col, callee.getEndLine(), callee.getEndCol(), b.toView());
}

// ---------------------------------------------------------------------------------------------
// Syntactic type inference used to pick type arguments of generic calls (`wrap(x)`, `err(e)`).
// It runs before checking, so it only follows declared types: literals, casts, typed or initialised locals,
// parameters, struct fields, method / function return types and nested generic calls. Every returned type
// node is a fresh clone (callers chain results through `next`).
// ---------------------------------------------------------------------------------------------
export function findConcreteDecl(prog: AstNode?, kind1: i32, kind2: i32, namePtr: usize, nameLen: i32): AstNode? {
  if (prog == null) return null;
  if (gMonoIdxActive && gMonoIdxProg == prog && nameLen > 0 && namePtr != 0) {
    let bucket = (fnv1a32Mono(namePtr, nameLen) as i32) & gMonoIdxBucketMask;
    unsafe { let slots = gMonoIdxSlots as i32*;
    let nodes = gMonoIdxNodes as usize*;
    let nexts = gMonoIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let d = nodes[idx] as AstNode;
      if ((d.kind == kind1 || d.kind == kind2) && d.left == null && d.nameLen == nameLen && bytesSliceEqual(d.namePtr, d.nameLen, namePtr, nameLen)) {
        return d;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    let d = cur;
    if ((d.kind == kind1 || d.kind == kind2) && d.left == null && bytesSliceEqual(d.namePtr, d.nameLen, namePtr, nameLen)) return d;
    cur = d.next;
  }
  return null;
}

function isTypeParamName(tpHead: AstNode?, name: String): bool {
  let tp = tpHead;
  while (tp != null) {
    if (tp.hasName(name)) return true;
    tp = tp.next;
  }
  return false;
}

function countTypeParams(tpHead: AstNode?): i32 {
  let count = 0;
  let tp = tpHead;
  while (tp != null) {
    count += 1;
    tp = tp.next;
  }
  return count;
}

function mangledHeadArity(prog: AstNode?, name: String): i32 {
  if (prog == null || name.len <= 0) return 0;
  let genSt = findGenericDecl(prog, NodeKind.Struct, NodeKind.Class, name);
  if (genSt != null) return countTypeParams(genSt.left);
  let genEn = findGenericDecl(prog, NodeKind.Enum, NodeKind.Enum, name);
  if (genEn != null) return countTypeParams(genEn.left);
  if (
    name.equals(String.fromCString("ptr" as usize)) ||
    name.equals(String.fromCString("opt" as usize)) ||
    name.equals(String.fromCString("Slice" as usize))
  ) {
    return 1;
  }
  return 0;
}

// Returns the end offset of a single mangled type argument starting at `start` in `full`.
function findMangledArgEnd(prog: AstNode?, full: String, start: i32, depth: i32): i32 {
  let fullLen = full.len as i32;
  let pos = start;
  unsafe { while (pos < fullLen && !(full.data[pos] == ('_' as u8) && pos + 1 < fullLen && full.data[pos + 1] == ('_' as u8))) {
    pos += 1;
  } }
  if (depth >= 16 || pos >= fullLen) return pos;
  let head = full.slice(start as isize, pos as isize);
  let arity = mangledHeadArity(prog, head);
  if (arity <= 0) return pos;
  let cur = pos;
  let i = 0;
  while (i < arity) {
    unsafe { if (cur + 2 > fullLen || full.data[cur] != ('_' as u8) || full.data[cur + 1] != ('_' as u8)) {
      return pos;
    } }
    cur = findMangledArgEnd(prog, full, cur + 2, depth + 1);
    i += 1;
  }
  return cur;
}

// A specialization created earlier is named `<Base>__<arg>__<arg>`; recover simple argument types from it.
function demangleArg(prog: AstNode?, seg: String): AstNode? {
  let segLen = seg.len as i32;
  if (segLen <= 0) return null;
  if (isDigitBytes(seg.data as usize, segLen)) {
    let val = parseInt64Bytes(seg.data as usize, segLen);
    let cn = newNode(NodeKind.Int, 1, 1);
    cn.intVal = val as i32;
    cn.intVal64 = val;
    cn.namePtr = seg.data as usize;
    cn.nameLen = segLen;
    return cn;
  }
  unsafe { if (segLen >= 2 && seg.data[0] == ('m' as u8) && isDigitBytes((seg.data as usize) + 1, segLen - 1)) {
    let val = -parseInt64Bytes((seg.data as usize) + 1, segLen - 1);
    return makeConstIntNodeFromValue(val, 1, 1);
  } }
  let known = findConcreteDecl(prog, NodeKind.Struct, NodeKind.Class, seg.data as usize, segLen);
  if (known == null) {
    known = findConcreteDecl(prog, NodeKind.Enum, NodeKind.Enum, seg.data as usize, segLen);
  }
  if (known == null) {
    // Primitive names are the only other single-segment types.
    let isPrim = false;
    if (segLen >= 2) {
      unsafe { let c0 = seg.data[0];
      let c1 = seg.data[1];
      if (segLen == 3 && (c0 == ('i' as u8) || c0 == ('u' as u8) || c0 == ('f' as u8)) && c1 >= ('0' as u8) && c1 <= ('9' as u8)) isPrim = true;
      if (segLen == 2 && (c0 == ('i' as u8) || c0 == ('u' as u8) || c0 == ('f' as u8)) && c1 >= ('0' as u8) && c1 <= ('9' as u8)) isPrim = true;
      if (segLen == 5 && c0 == ('u' as u8) && c1 == ('s' as u8)) isPrim = true;
      if (segLen == 5 && c0 == ('i' as u8) && c1 == ('s' as u8)) isPrim = true;
      if (segLen == 4 && c0 == ('b' as u8) && c1 == ('o' as u8)) isPrim = true; }
    }
    if (!isPrim && segLen != 3) return null;
  }
  return makePrimTypeNode(seg, 1, 1);
}

function containsAstNode(root: AstNode?, target: AstNode, depth: i32): bool {
  return astContainsNode(root, target, depth);
}

function letOrParamType(prog: AstNode?, curFn: AstNode?, n: AstNode, depth: i32): AstNode? {
  let tn = n.typeNode;
  if (tn != null) return tn;
  let nr = n.right;
  if (n.kind == NodeKind.Let && nr != null) return inferExprTypeNodeRef(prog, curFn, nr, depth + 8);
  return null;
}

function findScopedVarType(
  prog: AstNode?,
  curFn: AstNode?,
  node: AstNode?,
  target: AstNode,
  name: String,
  depth: i32
): AstNode? {
  if (node == null || depth > 64) return null;
  let n = node;
  if (n.kind == NodeKind.Fn) {
    if (n.right != null && containsAstNode(n.right, target, 0)) {
      let inner = findScopedVarType(prog, curFn, n.right, target, name, depth + 1);
      if (inner != null) return inner;
    }
    let p = n.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param && p.hasName(name)) {
        let pt = letOrParamType(prog, curFn, p, depth);
        if (pt != null) return pt;
      }
      p = p.next;
    }
    return null;
  }
  if (n.kind == NodeKind.Block) {
    let lastMatch: AstNode? = null;
    let ch = n.firstChild;
    while (ch != null) {
      let c = ch;
      if (containsAstNode(c, target, 0)) {
        let inner = findScopedVarType(prog, curFn, c, target, name, depth + 1);
        if (inner != null) return inner;
        if (lastMatch != null) return letOrParamType(prog, curFn, lastMatch, depth);
        return null;
      }
      if (c.kind == NodeKind.Let && c.hasName(name)) {
        lastMatch = c;
      }
      ch = c.next;
    }
    if (lastMatch != null) return letOrParamType(prog, curFn, lastMatch, depth);
    return null;
  }
  if (n.kind == NodeKind.For) {
    if (n.firstChild != null && containsAstNode(n.firstChild, target, 0)) {
      let inner = findScopedVarType(prog, curFn, n.firstChild, target, name, depth + 1);
      if (inner != null) return inner;
    }
    if (n.left != null && containsAstNode(n.left, target, 0)) {
      let lInner = findScopedVarType(prog, curFn, n.left, target, name, depth + 1);
      if (lInner != null) return lInner;
    }
    if (n.right != null && containsAstNode(n.right, target, 0)) {
      let rInner = findScopedVarType(prog, curFn, n.right, target, name, depth + 1);
      if (rInner != null) return rInner;
    }
    let ex = n.extra;
    if (ex != null && ex.kind == NodeKind.Let && ex.hasName(name)) {
      let et = letOrParamType(prog, curFn, ex, depth);
      if (et != null) return et;
    }
    if (ex != null && containsAstNode(ex, target, 0)) {
      return findScopedVarType(prog, curFn, ex, target, name, depth + 1);
    }
    return null;
  }
  if (n.kind == NodeKind.While) {
    if (n.left != null && containsAstNode(n.left, target, 0)) {
      return findScopedVarType(prog, curFn, n.left, target, name, depth + 1);
    }
    if (n.right != null && containsAstNode(n.right, target, 0)) {
      return findScopedVarType(prog, curFn, n.right, target, name, depth + 1);
    }
    return null;
  }
  if (n.kind == NodeKind.If) {
    if (n.left != null && containsAstNode(n.left, target, 0)) {
      return findScopedVarType(prog, curFn, n.left, target, name, depth + 1);
    }
    if (n.right != null && containsAstNode(n.right, target, 0)) {
      return findScopedVarType(prog, curFn, n.right, target, name, depth + 1);
    }
    if (n.extra != null && containsAstNode(n.extra, target, 0)) {
      return findScopedVarType(prog, curFn, n.extra, target, name, depth + 1);
    }
    return null;
  }
  if (n.kind == NodeKind.Try) {
    if (n.left != null && containsAstNode(n.left, target, 0)) {
      return findScopedVarType(prog, curFn, n.left, target, name, depth + 1);
    }
    if (n.right != null && containsAstNode(n.right, target, 0)) {
      let rInner = findScopedVarType(prog, curFn, n.right, target, name, depth + 1);
      if (rInner != null) return rInner;
      if ((n.op == 1 || n.op == 3) && n.nameLen > 0 && n.hasName(name)) {
        if (n.throwsType != null) return n.throwsType;
        if (prog != null && depth < 48) {
          let errTy = findExprThrowingErrType(prog, n.left, curFn, depth + 1);
          if (errTy != null) return errTy;
        }
      }
      return null;
    }
    return null;
  }
  if (n.left != null && containsAstNode(n.left, target, 0)) {
    let lres = findScopedVarType(prog, curFn, n.left, target, name, depth + 1);
    if (lres != null) return lres;
  }
  if (n.right != null && containsAstNode(n.right, target, 0)) {
    let rres = findScopedVarType(prog, curFn, n.right, target, name, depth + 1);
    if (rres != null) return rres;
  }
  if (n.extra != null && n.kind == NodeKind.Ternary && containsAstNode(n.extra, target, 0)) {
    let eres = findScopedVarType(prog, curFn, n.extra, target, name, depth + 1);
    if (eres != null) return eres;
  }
  let ch2 = n.firstChild;
  while (ch2 != null) {
    if (containsAstNode(ch2, target, 0)) {
      let cres = findScopedVarType(prog, curFn, ch2, target, name, depth + 1);
      if (cres != null) return cres;
    }
    ch2 = ch2.next;
  }
  return null;
}

function findVarType(prog: AstNode?, curFn: AstNode?, node: AstNode?, name: String, depth: i32): AstNode? {
  if (node == null || depth > 48) return null;
  let n = node;
  if ((n.kind == NodeKind.Param || n.kind == NodeKind.Let) && n.hasName(name)) {
    let tn = n.typeNode;
    if (tn != null) return tn;
    let nr = n.right;
    if (n.kind == NodeKind.Let && nr != null) return inferExprTypeNodeRef(prog, curFn, nr, depth + 8);
  }
  if (n.kind == NodeKind.For && n.extra != null) {
    let er = findVarType(prog, curFn, n.extra, name, depth + 1);
    if (er != null) return er;
  }
  let r = findVarType(prog, curFn, n.right, name, depth + 1);
  if (r != null) return r;
  let ch = n.firstChild;
  while (ch != null) {
    let cr = findVarType(prog, curFn, ch, name, depth + 1);
    if (cr != null) return cr;
    ch = ch.next;
  }
  return null;
}

function memberTypeByNameRef(prog: AstNode?, typeName: String, name: String, isMethod: bool): AstNode? {
  if (prog == null || typeName.len <= 0) return null;
  let curTyName = typeName;
  let steps = 0;
  while (steps < 32) {
    let d = findConcreteDecl(prog, NodeKind.Struct, NodeKind.Class, curTyName.data as usize, curTyName.len as i32);
    if (d == null) return null;
    if (isMethod) {
      let f = findConcreteMethodDecl(prog, curTyName, name);
      if (f != null) return f.extra;
    } else {
      let m = d.firstChild;
      while (m != null) {
        let mn = m;
        if (mn.kind == NodeKind.Field && mn.hasName(name)) return mn.typeNode;
        m = mn.next;
      }
    }
    if (d.kind != NodeKind.Class) break;
    let baseTy = d.right;
    if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
    let nextName = baseTy.nameView();
    if (nextName.equals(curTyName)) break;
    curTyName = nextName;
    steps += 1;
  }
  return null;
}

// Read-only member type lookup (does not clone AST nodes or allocate joined method names for concrete types).
function memberTypeRef(prog: AstNode?, baseTy: AstNode?, name: String, isMethod: bool): AstNode? {
  if (prog == null || baseTy == null) return null;
  let bt = baseTy;
  if (bt.kind != NodeKind.TypeNamed) return null;
  let bfc = bt.firstChild;
  if ((bt.hasName(String.fromCString("ptr" as usize)) || bt.hasName(String.fromCString("opt" as usize))) && bfc != null) return memberTypeRef(prog, bfc, name, isMethod);
  if (bfc != null) {
    let g = findGenericDecl(prog, NodeKind.Struct, NodeKind.Class, bt.nameView());
    if (g == null) {
      let ge = findGenericDecl(prog, NodeKind.Enum, NodeKind.Enum, bt.nameView());
      if (ge != null) return bt;
      return null;
    }
    let bindings = buildBindings(g.left, bfc);
    let m = g.firstChild;
    while (m != null) {
      let mn = m;
      if (isMethod && mn.kind == NodeKind.Fn && mn.hasName(name)) {
        if (mn.left != null) return null;
        return cloneAstSubst(mn.extra, bindings, 0);
      }
      if (!isMethod && mn.kind == NodeKind.Field && mn.hasName(name)) return cloneAstSubst(mn.typeNode, bindings, 0);
      m = mn.next;
    }
    return null;
  }
  return memberTypeByNameRef(prog, bt.nameView(), name, isMethod);
}

// Type of member `name` of `baseTy`: a field, or the return type of a method when `isMethod`.
function memberType(prog: AstNode?, baseTy: AstNode?, name: String, isMethod: bool): AstNode? {
  let res = memberTypeRef(prog, baseTy, name, isMethod);
  return cloneAstTree(res, 0) if res != null else null;
}

function isPrimExact(ty: AstNode?, target: String): bool {
  if (ty == null) return false;
  let t = ty;
  return t.kind == NodeKind.TypeNamed && t.firstChild == null && t.hasName(target);
}

function isBuiltinPrimTypeName(name: String): bool {
  if (name.equals(String.fromCString("void" as usize))) return true;
  if (name.equals(String.fromCString("bool" as usize))) return true;
  if (name.equals(String.fromCString("i8" as usize))) return true;
  if (name.equals(String.fromCString("u8" as usize))) return true;
  if (name.equals(String.fromCString("i16" as usize))) return true;
  if (name.equals(String.fromCString("u16" as usize))) return true;
  if (name.equals(String.fromCString("i32" as usize))) return true;
  if (name.equals(String.fromCString("u32" as usize))) return true;
  if (name.equals(String.fromCString("i64" as usize))) return true;
  if (name.equals(String.fromCString("u64" as usize))) return true;
  if (name.equals(String.fromCString("f32" as usize))) return true;
  if (name.equals(String.fromCString("f64" as usize))) return true;
  if (name.equals(String.fromCString("usize" as usize))) return true;
  if (name.equals(String.fromCString("isize" as usize))) return true;
  if (name.equals(String.fromCString("opt" as usize))) return true;
  return false;
}

function stripModPrefixMono(name: String): String {
  let len = name.len as i32;
  unsafe { if (len > 3 && name.data[0] == ('_' as u8) && name.data[1] == ('m' as u8)) {
    let k = 2;
    while (k < len && name.data[k] >= ('0' as u8) && name.data[k] <= ('9' as u8)) k += 1;
    if (k < len && k > 2 && name.data[k] == ('_' as u8)) {
      return name.slice((k + 1) as isize, name.len);
    }
  } }
  return name;
}

function comptimeTypeTraitKind(name: String): i32 {
  let stripped = stripModPrefixMono(name);
  if (stripped.equals(String.fromCString("comptimeIsClass" as usize))) return 1;
  if (stripped.equals(String.fromCString("comptimeIsRefType" as usize))) return 2;
  if (stripped.equals(String.fromCString("comptimeHasDestructor" as usize))) return 3;
  return 0;
}

function hasDeclAnnotationNamed(decl: AstNode, name: String): bool {
  let a = decl.extra;
  while (a != null) {
    if (a.kind == NodeKind.Annotation && a.hasName(name)) return true;
    a = a.next;
  }
  let ta = decl.typeNode;
  while (ta != null) {
    if (ta.kind == NodeKind.Annotation && ta.hasName(name)) return true;
    ta = ta.next;
  }
  return false;
}

function evalComptimeTypeTrait(prog: AstNode, kind: i32, tyArg: AstNode?): i32 {
  // kind: 1 = comptimeIsClass, 2 = comptimeIsRefType, 3 = comptimeHasDestructor
  if (tyArg == null || tyArg.kind != NodeKind.TypeNamed) return 0;
  let ty = tyArg;
  let isOpt = false;
  if (kind == 2 && ty.firstChild != null && ty.hasName(String.fromCString("opt" as usize))) {
    let inner = ty.firstChild;
    if (inner != null && inner.kind == NodeKind.TypeNamed) {
      ty = inner;
      isOpt = true;
    } else {
      return 0;
    }
  }
  if (ty.firstChild != null) {
    let baseName = ty.nameView();
    if (
      kind == 2 &&
      (baseName.equals(String.fromCString("Fn" as usize)) ||
        (isOpt && baseName.equals(String.fromCString("ptr" as usize))))
    ) {
      return 1;
    }
    if (
      baseName.equals(String.fromCString("ptr" as usize)) ||
      baseName.equals(String.fromCString("opt" as usize)) ||
      baseName.equals(String.fromCString("Fn" as usize)) ||
      baseName.equals(String.fromCString("Slice" as usize)) ||
      baseName.equals(String.fromCString("__array" as usize)) ||
      baseName.equals(String.fromCString("Tuple" as usize))
    ) {
      return 0;
    }
  }
  // Zero-arg closure types `() => R` are `TypeNamed("Fn")` with `firstChild == null`.
  if (kind == 2 && ty.hasName(String.fromCString("Fn" as usize))) {
    return 1;
  }
  let tyName = mangledOrPlainTypeName(ty);
  if (tyName.len <= 0 || isBuiltinPrimTypeName(tyName)) return 0;
  let d = findConcreteDecl(prog, NodeKind.Struct, NodeKind.Class, tyName.data as usize, tyName.len as i32);
  if (d == null) return 0;
  if (kind == 1) {
    return 1 if d.kind == NodeKind.Class else 0;
  }
  if (kind == 2) {
    if (d.kind == NodeKind.Class) return 1;
    // Value structs inside `opt<Struct>` are boxed pointers `(Struct?)*`.
    if (d.kind == NodeKind.Struct && (isOpt || hasDeclAnnotationNamed(d, String.fromCString("reference" as usize)))) {
      return 1;
    }
    return 0;
  }
  if (kind == 3) {
    let dtorMethodName = String.fromCString("destructor" as usize);
    let closesAnnName = String.fromCString("closes" as usize);
    let curName = tyName;
    let curDecl: AstNode? = d;
    let hops = 0;
    while (curDecl != null && hops < 16) {
      if (findConcreteMethodDecl(prog, curName, dtorMethodName) != null) {
        return 1;
      }
      let pFn = prog.firstChild;
      while (pFn != null) {
        if (
          pFn.kind == NodeKind.Fn &&
          pFn.extLen > 0 &&
          pFn.extView().equals(curName) &&
          hasDeclAnnotationNamed(pFn, closesAnnName)
        ) {
          return 1;
        }
        pFn = pFn.next;
      }
      let m = curDecl.firstChild;
      while (m != null) {
        if (m.kind == NodeKind.Fn && (m.hasName(dtorMethodName) || hasDeclAnnotationNamed(m, closesAnnName))) return 1;
        m = m.next;
      }
      if (curDecl.kind != NodeKind.Class) break;
      let baseTy = curDecl.right;
      if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
      let nextName = mangledOrPlainTypeName(baseTy);
      if (nextName.equals(curName)) break;
      curName = nextName;
      curDecl = findConcreteDecl(prog, NodeKind.Struct, NodeKind.Class, curName.data as usize, curName.len as i32);
      hops += 1;
    }
    return 0;
  }
  return 0;
}

function hasUnresolvedType(prog: AstNode, ty: AstNode?, depth: i32): bool {
  if (ty == null || depth > 24) return false;
  let t = ty;
  if (t.kind != NodeKind.TypeNamed) return false;
  let tName = t.nameView();
  if (
    tName.equals(String.fromCString("ptr" as usize)) ||
    tName.equals(String.fromCString("Slice" as usize)) ||
    tName.equals(String.fromCString("__array" as usize)) ||
    tName.equals(String.fromCString("Tuple" as usize)) ||
    tName.equals(String.fromCString("Fn" as usize)) ||
    tName.equals(String.fromCString("opt" as usize))
  ) {
    let ch: AstNode? = t.firstChild;
    while (ch != null) {
      let cn = ch;
      if (hasUnresolvedType(prog, cn, depth + 1)) return true;
      ch = cn.next;
    }
    let tr = t.right;
    if (tr != null && hasUnresolvedType(prog, tr, depth + 1)) return true;
    return false;
  }
  if (t.firstChild != null) {
    let ch: AstNode? = t.firstChild;
    while (ch != null) {
      let cn = ch;
      if (hasUnresolvedType(prog, cn, depth + 1)) return true;
      ch = cn.next;
    }
    return false;
  }
  if (isBuiltinPrimTypeName(tName)) return false;
  if (findConcreteDecl(prog, NodeKind.Struct, NodeKind.Class, t.namePtr, t.nameLen) != null) return false;
  if (findConcreteDecl(prog, NodeKind.Enum, NodeKind.Newtype, t.namePtr, t.nameLen) != null) return false;
  if (findConcreteDecl(prog, NodeKind.Trait, NodeKind.Trait, t.namePtr, t.nameLen) != null) return false;
  return true;
}

function findResolvedReturnType(prog: AstNode, curFn: AstNode, stmt: AstNode?, depth: i32): AstNode? {
  if (stmt == null || depth > 32) return null;
  let s = stmt;
  if (s.kind == NodeKind.Return && s.left != null) {
    let rty = inferExprTypeNodeRef(prog, curFn, s.left, 0);
    if (rty != null && !hasUnresolvedType(prog, rty, 0)) return cloneAstTree(rty, 0);
    return null;
  }
  let r1 = findResolvedReturnType(prog, curFn, s.right, depth + 1);
  if (r1 != null) return r1;
  let r2 = findResolvedReturnType(prog, curFn, s.extra, depth + 1);
  if (r2 != null) return r2;
  let ch: AstNode? = s.firstChild;
  while (ch != null) {
    let cn = ch;
    let rc = findResolvedReturnType(prog, curFn, cn, depth + 1);
    if (rc != null) return rc;
    ch = cn.next;
  }
  return null;
}

function refineLambdaFnReturnType(prog: AstNode, fn: AstNode): void {
  if (fn.kind != NodeKind.Fn || fn.left != null) return;
  if (!fn.nameView().startsWith(String.fromCString("_lam_" as usize))) return;
  let fex = fn.extra;
  if (fex == null || !hasUnresolvedType(prog, fex, 0)) return;
  let resolved = findResolvedReturnType(prog, fn, fn.right, 0);
  if (resolved != null) {
    fn.extra = resolved;
  }
}

function syncClosureCastReturnType(prog: AstNode, castNode: AstNode): void {
  if (castNode.kind != NodeKind.Cast || castNode.extLen <= 0) return;
  let tn = castNode.typeNode;
  if (tn == null || tn.kind != NodeKind.TypeNamed || !tn.hasName(String.fromCString("Fn" as usize))) return;
  let tr = tn.right;
  if (tr == null || !hasUnresolvedType(prog, tr, 0)) return;
  let lamFn = findConcreteDecl(prog, NodeKind.Fn, NodeKind.Fn, castNode.extPtr, castNode.extLen);
  if (lamFn != null) {
    let lfe = lamFn.extra;
    if (lfe != null && !hasUnresolvedType(prog, lfe, 0)) {
      tn.right = cloneAstTree(lfe, 0);
    }
  }
}

function findCarFloatKind(cars: CarFloatBinding?, name: String): i32 {
  let cur = cars;
  while (cur != null) {
    if (cur.name.equals(name)) return cur.tyKind;
    cur = cur.next;
  }
  return 0;
}

function collectCarFloats(node: AstNode?, head: CarFloatBinding?, depth: i32): CarFloatBinding? {
  if (node == null || depth > 96) return head;
  let n = node;
  let acc = head;
  if (n.kind == NodeKind.Let && n.nameView().startsWith(String.fromCString("_car_" as usize))) {
    let tn = n.typeNode;
    if (isPrimExact(tn, String.fromCString("f64" as usize))) {
      acc = CarFloatBinding { name: n.nameView(), tyKind: 1, next: acc };
    } else if (isPrimExact(tn, String.fromCString("f32" as usize))) {
      acc = CarFloatBinding { name: n.nameView(), tyKind: 2, next: acc };
    }
  }
  acc = collectCarFloats(n.left, acc, depth + 1);
  acc = collectCarFloats(n.right, acc, depth + 1);
  acc = collectCarFloats(n.extra, acc, depth + 1);
  let ch: AstNode? = n.firstChild;
  while (ch != null) {
    let cn = ch;
    acc = collectCarFloats(cn, acc, depth + 1);
    ch = cn.next;
  }
  return acc;
}

function makeCfrF64Index(cfrIdent: AstNode, idxNode: AstNode, line: i32, col: i32): AstNode {
  let cfrCopy = makeIdentView(cfrIdent.nameView(), cfrIdent.line, cfrIdent.col);
  let toUsize = newNode(NodeKind.Cast, line, col);
  toUsize.left = cfrCopy;
  toUsize.typeNode = makePrimTypeNode(String.fromCString("usize" as usize), line, col);

  let ptrF64 = makePrimTypeNode(String.fromCString("ptr" as usize), line, col);
  appendChild(ptrF64, makePrimTypeNode(String.fromCString("f64" as usize), line, col));
  let toPtrF64 = newNode(NodeKind.Cast, line, col);
  toPtrF64.left = toUsize;
  toPtrF64.typeNode = ptrF64;

  let fIdx = newNode(NodeKind.Index, line, col);
  fIdx.left = toPtrF64;
  fIdx.right = idxNode;
  return fIdx;
}

function rewriteCfrFloatNodes(node: AstNode?, cars: CarFloatBinding?, depth: i32): void {
  if (node == null || depth > 96) return;
  let n = node;
  rewriteCfrFloatNodes(n.left, cars, depth + 1);
  rewriteCfrFloatNodes(n.right, cars, depth + 1);
  rewriteCfrFloatNodes(n.extra, cars, depth + 1);
  let ch: AstNode? = n.firstChild;
  while (ch != null) {
    let cn = ch;
    rewriteCfrFloatNodes(cn, cars, depth + 1);
    ch = cn.next;
  }
  let cfrPrefix = String.fromCString("_cfr_" as usize);
  if (n.kind == NodeKind.Assign) {
    let lhs = n.left;
    let rhs = n.right;
    if (lhs != null && lhs.kind == NodeKind.Index && rhs != null && rhs.kind == NodeKind.Cast) {
      let arr = lhs.left;
      let idx = lhs.right;
      let rLeft = rhs.left;
      let rTy = rhs.typeNode;
      if (
        arr != null &&
        arr.kind == NodeKind.Ident &&
        arr.nameView().startsWith(cfrPrefix) &&
        idx != null &&
        rLeft != null &&
        rLeft.kind == NodeKind.Ident &&
        isPrimExact(rTy, String.fromCString("i64" as usize))
      ) {
        let carKind = findCarFloatKind(cars, rLeft.nameView());
        if (carKind == 1) {
          n.left = makeCfrF64Index(arr, idx, n.line, n.col);
          n.right = rLeft;
        } else if (carKind == 2) {
          n.left = makeCfrF64Index(arr, idx, n.line, n.col);
          rhs.typeNode = makePrimTypeNode(String.fromCString("f64" as usize), rhs.line, rhs.col);
        }
      }
    }
    return;
  }
  if (n.kind == NodeKind.Cast) {
    let nl = n.left;
    let nt = n.typeNode;
    if (nl != null && nl.kind == NodeKind.Index) {
      let arr = nl.left;
      let idx = nl.right;
      if (
        arr != null &&
        arr.kind == NodeKind.Ident &&
        arr.nameView().startsWith(cfrPrefix) &&
        idx != null &&
        idx.kind == NodeKind.Int &&
        idx.intVal == 0
      ) {
        if (isPrimExact(nt, String.fromCString("void" as usize))) {
          n.kind = NodeKind.Block;
          n.op = 0;
          n.intVal = 0;
          n.left = null;
          n.right = null;
          n.typeNode = null;
          n.firstChild = null;
        } else if (isPrimExact(nt, String.fromCString("f64" as usize))) {
          let fIdx = makeCfrF64Index(arr, idx, n.line, n.col);
          n.kind = NodeKind.Index;
          n.left = fIdx.left;
          n.right = fIdx.right;
          n.typeNode = null;
        } else if (isPrimExact(nt, String.fromCString("f32" as usize))) {
          n.left = makeCfrF64Index(arr, idx, n.line, n.col);
        }
      }
    }
  }
}

function mangleThrowsSuffix(base: String, errTy: AstNode): String {
  let baseLen = base.len as i32;
  let errLen = typeNodeToIdentLen(errTy);
  let total = baseLen + 10 + errLen; // "__throws__" = 10
  unsafe { let buf = alloc(total + 1) as u8*;
  let pos = 0;
  for (let i = 0; i < baseLen; i++) {
    buf[pos] = base.data[i];
    pos += 1;
  }
  let tag = "__throws__" as u8*;
  for (let j = 0; j < 10; j++) {
    buf[pos] = tag[j];
    pos += 1;
  }
  pos = writeTypeNodeIdent(errTy, buf as usize, pos);
  buf[pos] = 0 as u8;
  return String.fromBytes(buf, pos); }
}

function findMethodThrowsTypeInHierarchy(prog: AstNode, typeName: String, methodName: String): AstNode? {
  let curName = typeName;
  let steps = 0;
  while (steps < 32) {
    let mFn = findConcreteMethodDecl(prog, curName, methodName);
    if (mFn != null && mFn.throwsType != null) {
      return cloneAstTree(mFn.throwsType, 0);
    }
    let cls = findConcreteDecl(prog, NodeKind.Class, NodeKind.Class, curName.data as usize, curName.len as i32);
    if (cls == null) break;
    let baseTy = cls.right;
    if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
    let nextName = baseTy.nameView();
    if (nextName.equals(curName)) break;
    curName = nextName;
    steps += 1;
  }
  let tr = findConcreteDecl(prog, NodeKind.Trait, NodeKind.Trait, typeName.data as usize, typeName.len as i32);
  if (tr != null) {
    let tm = tr.firstChild;
    while (tm != null) {
      let tmn = tm;
      if (tmn.kind == NodeKind.Fn && tmn.hasName(methodName) && tmn.throwsType != null) {
        return cloneAstTree(tmn.throwsType, 0);
      }
      tm = tmn.next;
    }
  }
  return null;
}

function findExprThrowingErrType(prog: AstNode, node: AstNode?, curFn: AstNode?, depth: i32): AstNode? {
  if (node == null || depth > 48) return null;
  let n = node;
  let k = n.kind;
  if (k == NodeKind.Try) {
    if (n.op == 1 || n.op == 2 || n.op == 3) {
      return findExprThrowingErrType(prog, n.right, curFn, depth + 1);
    }
    return findExprThrowingErrType(prog, n.left, curFn, depth + 1);
  }
  if (k == NodeKind.Throw) {
    let el = n.left;
    if (el != null) {
      let ety = inferExprTypeNodeRef(prog, curFn, el, depth + 1);
      if (ety != null) return cloneAstTree(ety, 0);
    }
  }
  if (k == NodeKind.Call) {
    let callee = n.left;
    if (callee != null && callee.kind == NodeKind.Ident) {
      let cFn = findConcreteDecl(prog, NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
      if (cFn != null && cFn.throwsType != null) {
        return cloneAstTree(cFn.throwsType, 0);
      }
    } else if (callee != null && callee.kind == NodeKind.Member && callee.left != null) {
      let recv = callee.left;
      if (recv.kind == NodeKind.Ident) {
        let sFn = findConcreteMethodDecl(prog, recv.nameView(), callee.nameView());
        if (sFn != null && sFn.throwsType != null) return cloneAstTree(sFn.throwsType, 0);
      }
      let rTy = inferExprTypeNodeRef(prog, curFn, recv, depth + 1);
      if (rTy != null && rTy.kind == NodeKind.TypeNamed) {
        let rfc = rTy.firstChild;
        if (
          rfc != null &&
          (rTy.hasName(String.fromCString("ptr" as usize)) ||
            rTy.hasName(String.fromCString("opt" as usize)))
        ) {
          rTy = rfc;
        }
        if (rTy.firstChild == null) {
          let mErr = findMethodThrowsTypeInHierarchy(prog, rTy.nameView(), callee.nameView());
          if (mErr != null) return mErr;
        }
      }
    }
  }
  let lr = findExprThrowingErrType(prog, n.left, curFn, depth + 1);
  if (lr != null) return lr;
  let rr = findExprThrowingErrType(prog, n.right, curFn, depth + 1);
  if (rr != null) return rr;
  let er = findExprThrowingErrType(prog, n.extra, curFn, depth + 1);
  if (er != null) return er;
  let ch = n.firstChild;
  while (ch != null) {
    let cr = findExprThrowingErrType(prog, ch, curFn, depth + 1);
    if (cr != null) return cr;
    ch = ch.next;
  }
  return null;
}

function findBoxTrampolineTargetFn(prog: AstNode, node: AstNode?, depth: i32): AstNode? {
  if (node == null || depth > 32) return null;
  let n = node;
  if (n.kind == NodeKind.Call) {
    let callee = n.left;
    if (callee != null && callee.kind == NodeKind.Ident) {
      let fn = findConcreteDecl(prog, NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
      if (fn != null) return fn;
    }
  }
  let l = findBoxTrampolineTargetFn(prog, n.left, depth + 1);
  if (l != null) return l;
  let r = findBoxTrampolineTargetFn(prog, n.right, depth + 1);
  if (r != null) return r;
  let ch = n.firstChild;
  while (ch != null) {
    let cr = findBoxTrampolineTargetFn(prog, ch, depth + 1);
    if (cr != null) return cr;
    ch = ch.next;
  }
  return null;
}

function findClbBoxFnInNode(prog: AstNode, node: AstNode?, clbName: String, depth: i32): AstNode? {
  if (node == null || depth > 48) return null;
  let n = node;
  if (n.kind == NodeKind.Assign) {
    let lhs = n.left;
    let rhs = n.right;
    if (lhs != null && lhs.kind == NodeKind.Index && rhs != null) {
      let arr = lhs.left;
      let idx = lhs.right;
      if (
        arr != null &&
        arr.kind == NodeKind.Ident &&
        arr.hasName(clbName) &&
        idx != null &&
        idx.kind == NodeKind.Int &&
        idx.intVal == 0
      ) {
        let rv: AstNode? = rhs;
        while (rv != null && rv.kind == NodeKind.Cast) rv = rv.left;
        if (rv != null && rv.kind == NodeKind.Call) {
          let cal = rv.left;
          let a0 = rv.firstChild;
          if (
            cal != null &&
            cal.kind == NodeKind.Ident &&
            cal.hasName(String.fromCString("fnAddr" as usize)) &&
            a0 != null &&
            a0.kind == NodeKind.Ident
          ) {
            return findConcreteDecl(prog, NodeKind.Fn, NodeKind.Fn, a0.namePtr, a0.nameLen);
          }
        }
      }
    }
  }
  let l = findClbBoxFnInNode(prog, n.left, clbName, depth + 1);
  if (l != null) return l;
  let r = findClbBoxFnInNode(prog, n.right, clbName, depth + 1);
  if (r != null) return r;
  let ex = findClbBoxFnInNode(prog, n.extra, clbName, depth + 1);
  if (ex != null) return ex;
  let ch = n.firstChild;
  while (ch != null) {
    let cr = findClbBoxFnInNode(prog, ch, clbName, depth + 1);
    if (cr != null) return cr;
    ch = ch.next;
  }
  return null;
}

function detectLocalVarCallbackThrowsType(
  prog: AstNode,
  curFn: AstNode?,
  node: AstNode?,
  name: String,
  depth: i32,
  hops: i32
): AstNode? {
  if (node == null || depth > 48 || hops > 8) return null;
  let n = node;
  if (n.kind == NodeKind.Let && n.hasName(name) && n.right != null) {
    let errTy = detectCallbackArgThrowsTypeDepth(prog, curFn, n.right, hops + 1);
    if (errTy != null) return errTy;
  } else if (n.kind == NodeKind.Assign && n.right != null) {
    let al = n.left;
    if (al != null && al.kind == NodeKind.Ident && al.hasName(name)) {
      let errTy = detectCallbackArgThrowsTypeDepth(prog, curFn, n.right, hops + 1);
      if (errTy != null) return errTy;
    }
  }
  let l = detectLocalVarCallbackThrowsType(prog, curFn, n.left, name, depth + 1, hops);
  if (l != null) return l;
  let r = detectLocalVarCallbackThrowsType(prog, curFn, n.right, name, depth + 1, hops);
  if (r != null) return r;
  let ex = detectLocalVarCallbackThrowsType(prog, curFn, n.extra, name, depth + 1, hops);
  if (ex != null) return ex;
  let ch = n.firstChild;
  while (ch != null) {
    let cr = detectLocalVarCallbackThrowsType(prog, curFn, ch, name, depth + 1, hops);
    if (cr != null) return cr;
    ch = ch.next;
  }
  return null;
}

function detectCallbackArgThrowsTypeDepth(prog: AstNode, curFn: AstNode?, arg: AstNode?, hops: i32): AstNode? {
  if (arg == null || hops > 8) return null;
  let a = arg;
  if (a.kind == NodeKind.Ternary) {
    let tErr = detectCallbackArgThrowsTypeDepth(prog, curFn, a.right, hops + 1);
    if (tErr != null) return tErr;
    return detectCallbackArgThrowsTypeDepth(prog, curFn, a.extra, hops + 1);
  }
  let targetFn: AstNode? = null;
  if (a.kind == NodeKind.Cast && a.extLen > 0) {
    targetFn = findConcreteDecl(prog, NodeKind.Fn, NodeKind.Fn, a.extPtr, a.extLen);
  } else if (a.kind == NodeKind.Cast && a.left != null) {
    return detectCallbackArgThrowsTypeDepth(prog, curFn, a.left, hops + 1);
  } else if (a.kind == NodeKind.Ident) {
    let name = a.nameView();
    if (name.startsWith(String.fromCString("_clb_" as usize)) && curFn != null) {
      let boxFn = findClbBoxFnInNode(prog, curFn.right, name, 0);
      if (boxFn != null && boxFn.right != null) {
        targetFn = findBoxTrampolineTargetFn(prog, boxFn.right, 0);
      }
    }
    if (targetFn == null) {
      targetFn = findConcreteDecl(prog, NodeKind.Fn, NodeKind.Fn, a.namePtr, a.nameLen);
    }
    if (targetFn == null) {
      if (curFn != null) {
        let locErr = detectLocalVarCallbackThrowsType(prog, curFn, curFn.right, name, 0, hops);
        if (locErr != null) return locErr;
      }
      let gc = prog.firstChild;
      while (gc != null) {
        let gd = gc;
        if (gd.kind == NodeKind.GlobalLet && gd.hasName(name) && gd.right != null) {
          let gErr = detectCallbackArgThrowsTypeDepth(prog, null, gd.right, hops + 1);
          if (gErr != null) return gErr;
        }
        gc = gd.next;
      }
      return null;
    }
  }
  if (targetFn == null) return null;
  if (targetFn.throwsType != null) {
    return cloneAstTree(targetFn.throwsType, 0);
  }
  if (targetFn.nameView().startsWith(String.fromCString("_lam_" as usize)) && targetFn.right != null) {
    let inferredErr = findExprThrowingErrType(prog, targetFn.right, targetFn, 0);
    if (inferredErr != null) {
      targetFn.throwsType = cloneAstTree(inferredErr, 0);
      return inferredErr;
    }
  }
  return null;
}

function detectCallbackArgThrowsType(prog: AstNode, curFn: AstNode?, arg: AstNode?): AstNode? {
  return detectCallbackArgThrowsTypeDepth(prog, curFn, arg, 0);
}

function findCallRethrowsErrType(prog: AstNode, curFn: AstNode?, call: AstNode): AstNode? {
  let ac = call.firstChild;
  while (ac != null) {
    let errTy = detectCallbackArgThrowsType(prog, curFn, ac);
    if (errTy != null) return errTy;
    ac = ac.next;
  }
  return null;
}

function fixGenericClosureCalls(body: AstNode?): void {
  if (body == null) return;
  let cars = collectCarFloats(body, null, 0);
  rewriteCfrFloatNodes(body, cars, 0);
}

class MonomorphPass {
  private prog: AstNode;
  private elab: Elaborator;
  private firstMonomorphSpec: MonomorphSpec?;
  private monoCount: i32;
  private finalRound: bool;
  private fastNoGenerics: bool;
  private bindHead: TypeBinding?;
  private mismatchFound: bool;
  private mismatchParam: String;
  private mismatchExpected: i64;
  private mismatchActual: i64;
  private reportedMismatches: ReportedMismatchSite?;
  private hasStringStruct: i32; // -1 = unknown, 0 = false, 1 = true

  constructor(prog: AstNode) {
    this.prog = prog;
    this.elab = new Elaborator(prog);
    this.elab.firstEnumVar = getElabEnumVars();
    this.elab.compTempCounter = 100000;
    this.elab.withTempCounter = 100000;
    this.elab.matchTempCounter = 100000;
    this.firstMonomorphSpec = null;
    this.monoCount = 0;
    this.finalRound = false;
    this.fastNoGenerics = false;
    this.bindHead = null;
    this.mismatchFound = false;
    this.mismatchParam = String.fromBytes(0 as u8*, 0);
    this.mismatchExpected = 0;
    this.mismatchActual = 0;
    this.reportedMismatches = null;
    this.hasStringStruct = -1;
  }

  private isMismatchReported(site: AstNode): bool {
    let cur = this.reportedMismatches;
    while (cur != null) {
      if (cur.node == site) return true;
      cur = cur.next;
    }
    return false;
  }

  private reportConstMismatch(site: AstNode): void {
    if (!this.mismatchFound || this.isMismatchReported(site)) return;
    this.reportedMismatches = ReportedMismatchSite { node: site, next: this.reportedMismatches };
    let msg = new ByteBuffer(160);
    msg.writeString("const generic dimension mismatch for '" as u8*);
    msg.writeView(this.mismatchParam);
    msg.writeString("': expected '" as u8*);
    msg.writeDecimalI32(this.mismatchExpected as i32);
    msg.writeString("', got '" as u8*);
    msg.writeDecimalI32(this.mismatchActual as i32);
    msg.writeString("'." as u8*);
    diagErrorAtFileIdSpan(site.fileId, site.line, site.col, site.getEndLine(), site.getEndCol(), msg.toView());
  }

  private resetMismatch(): void {
    this.mismatchFound = false;
    this.mismatchParam = String.fromBytes(0 as u8*, 0);
    this.mismatchExpected = 0;
    this.mismatchActual = 0;
  }

  private findSpec(name: String): bool {
    let cur = this.firstMonomorphSpec;
    while (cur != null) {
      if (cur.name.equals(name)) return true;
      cur = cur.next;
    }
    return false;
  }

  private addSpec(name: String): void {
    this.firstMonomorphSpec = MonomorphSpec { name: name, next: this.firstMonomorphSpec };
  }

  private findBinding(name: String): TypeBinding? {
    let cur = this.bindHead;
    while (cur != null) {
      if (cur.paramName.equals(name)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private bindTypeParam(paramName: String, ty: AstNode?): void {
    this.bindHead = TypeBinding { paramName: paramName, typeNode: ty, next: this.bindHead };
  }

  // Binds the type parameters of `tpHead` that occur in `pattern` by matching it against `actual`.
  private unifyType(pattern: AstNode?, actual: AstNode?, tpHead: AstNode?): void {
    if (pattern == null || actual == null) return;
    let p = pattern;
    let a = actual;
    if (p.kind == NodeKind.TypeNamed && p.firstChild == null && isTypeParamName(tpHead, p.nameView()) && isConstIntNode(a)) {
      let existing = this.findBinding(p.nameView());
      if (existing == null) {
        this.bindTypeParam(p.nameView(), makeConstIntNode(a, a.line, a.col));
      } else if (isConstParamByName(this.prog, tpHead, p.nameView()) && isConstIntNode(existing.typeNode)) {
        let ev = constIntValue(existing.typeNode);
        let av = constIntValue(a);
        if (ev != av && !this.mismatchFound) {
          this.mismatchFound = true;
          this.mismatchParam = p.nameView();
          this.mismatchExpected = ev;
          this.mismatchActual = av;
        }
      }
      return;
    }
    if (isConstIntNode(p) && isConstIntNode(a)) {
      return;
    }
    if (p.kind != NodeKind.TypeNamed || a.kind != NodeKind.TypeNamed) return;
    let pfc = p.firstChild;
    if (pfc == null && isTypeParamName(tpHead, p.nameView())) {
      if (this.findBinding(p.nameView()) == null) this.bindTypeParam(p.nameView(), cloneAstTree(a, 0));
      return;
    }
    let fnName = String.fromCString("Fn" as usize);
    if (p.nameView().equals(fnName)) {
      if (!a.nameView().equals(fnName)) return;
      let pc: AstNode? = pfc;
      let ac: AstNode? = a.firstChild;
      while (pc != null && ac != null) {
        this.unifyType(pc, ac, tpHead);
        pc = pc.next;
        ac = ac.next;
      }
      if (p.right != null && a.right != null) {
        this.unifyType(p.right, a.right, tpHead);
      }
      return;
    }
    if (pfc == null) return;
    let afc = a.firstChild;
    if (afc != null) {
      if (!p.nameView().equals(a.nameView())) return;
      let pc: AstNode? = pfc;
      let ac: AstNode? = afc;
      while (pc != null && ac != null) {
        this.unifyType(pc, ac, tpHead);
        pc = pc.next;
        ac = ac.next;
      }
      return;
    }
    // `actual` is an already specialised name such as `Result__i32` or `Vector__Vector__i64`.
    unsafe { if (a.nameLen > p.nameLen + 2 && bytesSliceEqual(a.namePtr, p.nameLen, p.namePtr, p.nameLen) && (a.namePtr as u8*)[p.nameLen] == ('_' as u8) && (a.namePtr as u8*)[p.nameLen + 1] == ('_' as u8)) {
      let aView = a.nameView();
      let pos = p.nameLen + 2;
      let pc: AstNode? = pfc;
      while (pc != null) {
        let segStart = pos;
        if (pc.next == null) {
          pos = a.nameLen;
        } else {
          pos = findMangledArgEnd(this.prog, aView, segStart, 0);
        }
        let argTy = demangleArg(this.prog, aView.slice(segStart as isize, pos as isize));
        if (argTy == null) return;
        this.unifyType(pc, argTy, tpHead);
        pc = pc.next;
        if (pos < a.nameLen) pos += 2;
      }
    } }
  }

  // Type arguments of generic call `call` to `genFn` in declaration order, or null when some cannot be determined.
  // `expected` (optional) is the type the call result is used as.
  public inferTypeArgs(curFn: AstNode?, call: AstNode, genFn: AstNode, expected: AstNode?): AstNode? {
    return this.inferTypeArgsWithRecv(curFn, call, genFn, expected, null, false);
  }

  public inferTypeArgsWithRecv(
    curFn: AstNode?,
    call: AstNode,
    genFn: AstNode,
    expected: AstNode?,
    recvExpr: AstNode?,
    skipRecvParam: bool
  ): AstNode? {
    let saved = this.bindHead;
    this.bindHead = null;
    this.resetMismatch();
    let g = genFn;
    let pCur = g.firstChild;
    if (skipRecvParam && pCur != null && isReceiverParamNode(pCur)) {
      if (recvExpr != null) {
        let ptnR = pCur.typeNode;
        if (ptnR != null) {
          let rAt = inferExprTypeNodeRef(this.prog, curFn, recvExpr, 0);
          if (rAt != null) this.unifyType(ptnR, rAt, g.left);
        }
      }
      pCur = pCur.next;
    }
    let argCur = call.firstChild;
    while (pCur != null && argCur != null) {
      let pn = pCur;
      let ptn = pn.typeNode;
      if (ptn != null) {
        let at = inferExprTypeNodeRef(this.prog, curFn, argCur, 0);
        if (at != null) this.unifyType(ptn, at, g.left);
      }
      pCur = pn.next;
      argCur = argCur.next;
    }
    let gex = g.extra;
    if (expected != null && gex != null) this.unifyType(gex, expected, g.left);
    if (this.mismatchFound) {
      this.bindHead = saved;
      return null;
    }
    let head: AstNode? = null;
    let tail: AstNode? = null;
    let tp = g.left;
    let complete = true;
    while (tp != null && complete) {
      let t = tp;
      let b = this.findBinding(t.nameView());
      if (b == null) {
        complete = false;
      } else {
        let node = cloneAstTree(b.typeNode, 0);
        if (node != null) {
          if (tail == null) head = node;
          else tail.next = node;
          tail = node;
        }
      }
      tp = t.next;
    }
    this.bindHead = saved;
    if (!complete) return null;
    return head;
  }

  private checkExplicitConstArgs(
    curFn: AstNode?,
    call: AstNode,
    genFn: AstNode,
    typeArgs: AstNode,
    recvExpr: AstNode?,
    skipRecvParam: bool
  ): void {
    let saved = this.bindHead;
    this.bindHead = buildBindings(genFn.left, typeArgs);
    this.resetMismatch();
    let g = genFn;
    let pCur = g.firstChild;
    if (skipRecvParam && pCur != null && isReceiverParamNode(pCur)) {
      if (recvExpr != null) {
        let ptnR = pCur.typeNode;
        if (ptnR != null) {
          let rAt = inferExprTypeNodeRef(this.prog, curFn, recvExpr, 0);
          if (rAt != null) this.unifyType(ptnR, rAt, g.left);
        }
      }
      pCur = pCur.next;
    }
    let argCur = call.firstChild;
    while (pCur != null && argCur != null) {
      let pn = pCur;
      let ptn = pn.typeNode;
      if (ptn != null) {
        let at = inferExprTypeNodeRef(this.prog, curFn, argCur, 0);
        if (at != null) this.unifyType(ptn, at, g.left);
      }
      pCur = pn.next;
      argCur = argCur.next;
    }
    this.bindHead = saved;
  }

  private specializeGenericEnum(genDecl: AstNode, typeArgs: AstNode?, siteNode: AstNode): String {
    let g = genDecl;
    let spec = mangleSpecName(g.nameView(), typeArgs);
    if (!this.findSpec(spec)) {
      if (!verifyTraitBounds(this.prog, g.left, typeArgs, siteNode)) {
        this.addSpec(spec);
        return spec;
      }
      this.addSpec(spec);
      this.monoCount += 1;
      let bindings = buildBindings(g.left, typeArgs);
      let cloned = cloneAstSubst(g, bindings, 0);
      if (cloned != null) {
        let cn = cloned;
        cn.left = null;
        cn.next = null;
        cn.namePtr = spec.data as usize;
        cn.nameLen = spec.len as i32;
        appendChild(this.prog, cn);
        monoIdxAdd(cn);
        this.elab.lowerEnumDecl(cn);
      }
    }
    return spec;
  }

  private specializeGenericStruct(genDecl: AstNode, typeArgs: AstNode?, siteNode: AstNode): String {
    let g = genDecl;
    let spec = mangleSpecName(g.nameView(), typeArgs);
    if (!this.findSpec(spec)) {
      if (!verifyTraitBounds(this.prog, g.left, typeArgs, siteNode)) {
        this.addSpec(spec);
        return spec;
      }
      this.addSpec(spec);
      this.monoCount += 1;
      let bindings = buildBindings(g.left, typeArgs);
      let cloned = cloneAstSubst(g, bindings, 0);
      if (cloned != null) {
        let cn = cloned;
        cn.left = null;
        cn.next = null;
        cn.namePtr = spec.data as usize;
        cn.nameLen = spec.len as i32;
        let ch = cn.firstChild;
        while (ch != null) {
          let cNode = ch;
          if (cNode.kind == NodeKind.Fn) {
            rewriteReceiverType(cNode, spec);
            fixGenericClosureCalls(cNode.right);
          }
          ch = cNode.next;
        }
        appendChild(this.prog, cn);
        monoIdxAdd(cn);
        hoistMethods(this.prog, cn);
        let mCur: AstNode? = cn.next;
        while (mCur != null) {
          let m = mCur;
          let nxtM = m.next;
          monoIdxAdd(m);
          if (
            m.kind == NodeKind.Fn &&
            m.left == null &&
            m.extLen == (spec.len as i32) &&
            bytesSliceEqual(m.extPtr, m.extLen, spec.data as usize, spec.len as i32)
          ) {
            this.elab.lowerTupleTypesInDecl(m);
            if (m.right != null) {
              this.elab.curFn = m;
              this.elab.lamHead = null;
              this.elab.localHead = null;
              let pCur: AstNode? = m.firstChild;
              while (pCur != null) {
                let pn = pCur;
                this.elab.recordElabLocal(pn.nameView(), pn.typeNode, null);
                pCur = pn.next;
              }
              this.elab.lowerFnContracts(m);
              this.elab.boxMutCapturedInFn(m);
              this.elab.lowerStmtNode(m.right);
              this.elab.curFn = null;
            }
          }
          mCur = nxtM;
        }
      }
    }
    return spec;
  }

  private specializeGenericFn(genDecl: AstNode, typeArgs: AstNode?, rethrowsErrTy: AstNode?, siteNode: AstNode): String {
    let g = genDecl;
    let spec = mangleSpecName(g.nameView(), typeArgs);
    if (rethrowsErrTy != null) {
      spec = mangleThrowsSuffix(spec, rethrowsErrTy);
    }
    if (!this.findSpec(spec)) {
      if (!verifyTraitBounds(this.prog, g.left, typeArgs, siteNode)) {
        this.addSpec(spec);
        return spec;
      }
      this.addSpec(spec);
      this.monoCount += 1;
      let bindings = buildBindings(g.left, typeArgs);
      let cloned = cloneAstSubst(g, bindings, 0);
      if (cloned != null) {
        let cn = cloned;
        cn.left = null;
        cn.next = null;
        cn.namePtr = spec.data as usize;
        cn.nameLen = spec.len as i32;
        if (rethrowsErrTy != null) {
          cn.throwsType = cloneAstTree(rethrowsErrTy, 0);
        }
        fixGenericClosureCalls(cn.right);
        appendChild(this.prog, cn);
        monoIdxAdd(cn);
        // Elaborate specialized hoisted methods (`cn.extLen > 0`) now that both class and method type params are concrete.
        if (cn.extLen > 0) {
          this.elab.lowerTupleTypesInDecl(cn);
          if (cn.right != null) {
            this.elab.curFn = cn;
            this.elab.lamHead = null;
            this.elab.localHead = null;
            let pCur: AstNode? = cn.firstChild;
            while (pCur != null) {
              let pn = pCur;
              this.elab.recordElabLocal(pn.nameView(), pn.typeNode, null);
              pCur = pn.next;
            }
            this.elab.lowerFnContracts(cn);
            this.elab.boxMutCapturedInFn(cn);
            this.elab.lowerStmtNode(cn.right);
            this.elab.curFn = null;
          }
        }
      }
    }
    return spec;
  }

  private specializeConcreteRethrowsFn(fnDecl: AstNode, rethrowsErrTy: AstNode): String {
    let spec = mangleThrowsSuffix(fnDecl.nameView(), rethrowsErrTy);
    if (!this.findSpec(spec)) {
      this.addSpec(spec);
      this.monoCount += 1;
      let cloned = cloneAstTree(fnDecl, 0);
      if (cloned != null) {
        let cn = cloned;
        cn.next = null;
        cn.namePtr = spec.data as usize;
        cn.nameLen = spec.len as i32;
        cn.throwsType = cloneAstTree(rethrowsErrTy, 0);
        appendChild(this.prog, cn);
        monoIdxAdd(cn);
      }
    }
    return spec;
  }

  // Specializes generic call `call` (callee already known to be generic `genFn`); returns false when the
  // type arguments cannot be determined. `expected` is the type the call result is used as, or null.
  private specializeGenericCall(curFn: AstNode?, call: AstNode, genFn: AstNode, expected: AstNode?): bool {
    let callee = call.left;
    if (callee == null) return false;
    this.resetMismatch();
    let typeArgs = call.extra;
    if (typeArgs == null) {
      typeArgs = this.inferTypeArgsWithRecv(curFn, call, genFn, expected, null, false);
    } else {
      this.checkExplicitConstArgs(curFn, call, genFn, typeArgs, null, false);
      if (this.mismatchFound) {
        this.reportConstMismatch(call);
        this.resetMismatch();
      }
    }
    if (typeArgs == null) {
      if (this.mismatchFound) {
        if (this.finalRound) this.reportConstMismatch(call);
        this.resetMismatch();
        return true;
      }
      return false;
    }
    let rethrowsErrTy: AstNode? = null;
    if ((genFn.op & DECL_FLAG_RETHROWS) != 0) {
      rethrowsErrTy = findCallRethrowsErrType(this.prog, curFn, call);
    }
    let s = this.specializeGenericFn(genFn, typeArgs, rethrowsErrTy, call);
    callee.namePtr = s.data as usize;
    callee.nameLen = s.len as i32;
    call.extra = null;
    return true;
  }

  private specializeMemberGenericCall(
    curFn: AstNode?,
    call: AstNode,
    callee: AstNode,
    recv: AstNode,
    genMf: AstNode,
    expected: AstNode?,
    isInstance: bool
  ): bool {
    this.resetMismatch();
    let firstParam = genMf.firstChild;
    let hasRecvParam = isInstance && firstParam != null && isReceiverParamNode(firstParam);
    let typeArgs = call.extra;
    if (typeArgs == null) {
      typeArgs = this.inferTypeArgsWithRecv(curFn, call, genMf, expected, recv if hasRecvParam else null, hasRecvParam);
    } else {
      this.checkExplicitConstArgs(curFn, call, genMf, typeArgs, recv if hasRecvParam else null, hasRecvParam);
      if (this.mismatchFound) {
        this.reportConstMismatch(call);
        this.resetMismatch();
      }
    }
    if (typeArgs == null) {
      if (this.mismatchFound) {
        if (this.finalRound) this.reportConstMismatch(call);
        this.resetMismatch();
        return true;
      }
      return false;
    }
    let rethrowsErrTy: AstNode? = null;
    if ((genMf.op & DECL_FLAG_RETHROWS) != 0) {
      rethrowsErrTy = findCallRethrowsErrType(this.prog, curFn, call);
    }
    let s = this.specializeGenericFn(genMf, typeArgs, rethrowsErrTy, call);
    if (hasRecvParam) {
      callee.left = null;
      recv.next = call.firstChild;
      call.firstChild = recv;
    }
    call.left = makeIdentView(s, callee.line, callee.col);
    call.extra = null;
    return true;
  }

  private isStringViewExpected(expected: AstNode?): bool {
    if (expected == null || expected.kind != NodeKind.TypeNamed) return false;
    let target = expected;
    let tfc = target.firstChild;
    if (tfc != null && target.hasName(String.fromCString("opt" as usize))) {
      target = tfc;
      tfc = target.firstChild;
    }
    if (tfc != null) return false;
    if (!target.hasName(String.fromCString("String" as usize))) return false;
    if (this.hasStringStruct < 0) {
      this.hasStringStruct = 1 if findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Struct, "String" as usize, 6) != null else 0;
    }
    return this.hasStringStruct != 0;
  }

  private coerceStrToStringView(strNode: AstNode): void {
    let line = strNode.line;
    let col = strNode.col;
    let byteLen = strNode.nameLen;
    let sCopy = newNode(NodeKind.Str, line, col);
    sCopy.fileId = strNode.fileId;
    sCopy.namePtr = strNode.namePtr;
    sCopy.nameLen = byteLen;

    let ptrTy = makePrimTypeNode(String.fromCString("ptr" as usize), line, col);
    appendChild(ptrTy, makePrimTypeNode(String.fromCString("u8" as usize), line, col));
    let castN = newNode(NodeKind.Cast, line, col);
    castN.fileId = strNode.fileId;
    castN.left = sCopy;
    castN.typeNode = ptrTy;

    let pData = newNode(NodeKind.Prop, line, col);
    pData.fileId = strNode.fileId;
    pData.namePtr = "data" as usize;
    pData.nameLen = 4;
    pData.right = castN;

    let pLen = newNode(NodeKind.Prop, line, col);
    pLen.fileId = strNode.fileId;
    pLen.namePtr = "len" as usize;
    pLen.nameLen = 3;
    pLen.right = makeInt(byteLen, line, col);

    strNode.kind = NodeKind.RecordLit;
    strNode.left = makeIdentView(String.fromCString("String" as usize), line, col);
    strNode.right = null;
    strNode.extra = null;
    strNode.namePtr = 0;
    strNode.nameLen = 0;
    strNode.firstChild = null;
    appendChild(strNode, pData);
    appendChild(strNode, pLen);
  }

  // Expected-type inference: `let x: Box<i32> = empty()`, `return none()`, `takes(err(e))`,
  // and implicit `String` coercion from `"..."` string literals.
  // Must run before the declaration's own type node is specialised (which would mangle it).
  private specializeWithExpected(curFn: AstNode?, expr: AstNode?, expected: AstNode?): void {
    if (expr == null || expected == null) return;
    let e = expr;
    if (e.kind == NodeKind.Str && this.isStringViewExpected(expected)) {
      this.coerceStrToStringView(e);
      return;
    }
    if (e.kind == NodeKind.Ternary) {
      this.specializeWithExpected(curFn, e.right, expected);
      this.specializeWithExpected(curFn, e.extra, expected);
      return;
    }
    if (e.kind == NodeKind.Try && e.op == 2) {
      this.specializeWithExpected(curFn, e.left, expected);
      this.specializeWithExpected(curFn, e.right, expected);
      return;
    }
    let callee = e.left;
    if (e.kind != NodeKind.Call || callee == null || e.extra != null) return;
    if (callee.kind == NodeKind.Ident) {
      let genFn = findGenericDecl(this.prog, NodeKind.Fn, NodeKind.Fn, callee.nameView());
      if (genFn == null) return;
      this.specializeGenericCall(curFn, e, genFn, expected);
      return;
    }
    if (callee.kind == NodeKind.Member) {
      let cLeft = callee.left;
      if (cLeft == null || callee.extra != null) return;
      let baseTy = inferExprTypeNodeRef(this.prog, curFn, cLeft, 0);
      if (baseTy != null) {
        let mTy = unwrapPtrOrOptType(baseTy);
        if (mTy.kind == NodeKind.TypeNamed) {
          let tyName = mangledOrPlainTypeName(mTy);
          if (tyName.len > 0) {
            let genMf = findGenericMethodDecl(this.prog, tyName, callee.nameView());
            if (genMf != null) {
              this.specializeMemberGenericCall(curFn, e, callee, cLeft, genMf, expected, true);
            }
          }
        }
      } else if (cLeft.kind == NodeKind.Ident) {
        if (findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Class, cLeft.namePtr, cLeft.nameLen) != null) {
          let genSf = findGenericMethodDecl(this.prog, cLeft.nameView(), callee.nameView());
          if (genSf != null) {
            this.specializeMemberGenericCall(curFn, e, callee, cLeft, genSf, expected, false);
          }
        }
      }
    }
  }

  private synthesizeSliceStruct(elemType: AstNode?): String {
    let spec = mangleSpecName(String.fromCString("Slice" as usize), elemType);
    if (!this.findSpec(spec)) {
      this.addSpec(spec);
      this.monoCount += 1;
      let st = newNode(NodeKind.Struct, 1, 1);
      st.namePtr = spec.data as usize;
      st.nameLen = spec.len as i32;

      // data: T*
      let fData = newNode(NodeKind.Field, 1, 1);
      fData.namePtr = "data" as usize;
      fData.nameLen = 4;
      let ptrTy = newNode(NodeKind.TypeNamed, 1, 1);
      ptrTy.namePtr = "ptr" as usize;
      ptrTy.nameLen = 3;
      appendChild(ptrTy, cloneAstTree(elemType, 0));
      fData.typeNode = ptrTy;
      appendChild(st, fData);

      // len: isize
      let fLen = newNode(NodeKind.Field, 1, 1);
      fLen.namePtr = "len" as usize;
      fLen.nameLen = 3;
      fLen.typeNode = makePrimTypeNode(String.fromCString("isize" as usize), 1, 1);
      appendChild(st, fLen);

      appendChild(this.prog, st);
      monoIdxAdd(st);
    }
    return spec;
  }

  private visitAndSpecialize(curFn: AstNode?, node: AstNode?, depth: i32): void {
    if (node == null || depth > 96) return;
    let n = node;
    if (n.kind == NodeKind.Let || n.kind == NodeKind.GlobalLet) {
      let ntn = n.typeNode;
      let nr = n.right;
      if (ntn != null && nr != null) this.specializeWithExpected(curFn, nr, ntn);
    } else if (n.kind == NodeKind.Return) {
      let nl = n.left;
      if (nl != null && curFn != null) this.specializeWithExpected(curFn, nl, curFn.extra);
    } else if (n.kind == NodeKind.Assign) {
      let nl = n.left;
      let nr = n.right;
      if (nl != null && nr != null) {
        let lhsTy = inferExprTypeNodeRef(this.prog, curFn, nl, 0);
        if (lhsTy != null) this.specializeWithExpected(curFn, nr, lhsTy);
      }
    } else if (n.kind == NodeKind.Try && n.op == 2) {
      let nl = n.left;
      let nr = n.right;
      if (nl != null && nr != null) {
        let tryTy = inferExprTypeNodeRef(this.prog, curFn, nl, 0);
        if (tryTy != null) this.specializeWithExpected(curFn, nr, tryTy);
      }
    } else if (n.kind == NodeKind.RecordLit) {
      let rid = n.left;
      if (rid != null && rid.kind == NodeKind.Ident) {
        let sd = findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Class, rid.namePtr, rid.nameLen);
        if (sd != null) {
          let prop = n.firstChild;
          while (prop != null) {
            let pn = prop;
            let pr = pn.right;
            if (pn.kind == NodeKind.Prop && pr != null) {
              let pnName = pn.nameView();
              let f = sd.firstChild;
              while (f != null) {
                let fn2 = f;
                if (fn2.kind == NodeKind.Field && fn2.hasName(pnName)) {
                  let ftn = fn2.typeNode;
                  if (ftn != null) this.specializeWithExpected(curFn, pr, ftn);
                  break;
                }
                f = fn2.next;
              }
            }
            prop = pn.next;
          }
        }
      }
    }
    if (n.kind == NodeKind.TypeNamed) {
      let nfc = n.firstChild;
      if (nfc != null) {
        let genSt = findGenericDecl(this.prog, NodeKind.Struct, NodeKind.Class, n.nameView());
        if (genSt != null) {
          let s = this.specializeGenericStruct(genSt, nfc, n);
          n.namePtr = s.data as usize;
          n.nameLen = s.len as i32;
          n.firstChild = null;
        } else {
          let genEn = findGenericDecl(this.prog, NodeKind.Enum, NodeKind.Enum, n.nameView());
          if (genEn != null) {
            let s = this.specializeGenericEnum(genEn, nfc, n);
            n.namePtr = s.data as usize;
            n.nameLen = s.len as i32;
            n.firstChild = null;
          } else if (n.hasName(String.fromCString("Slice" as usize))) {
            let s = this.synthesizeSliceStruct(nfc);
            n.namePtr = s.data as usize;
            n.nameLen = s.len as i32;
            n.firstChild = null;
          }
        }
      }
    } else if (n.kind == NodeKind.RecordLit) {
      let idNode = n.left;
      let nex = n.extra;
      if (idNode != null && nex != null && idNode.kind == NodeKind.Ident) {
        let genSt = findGenericDecl(this.prog, NodeKind.Struct, NodeKind.Class, idNode.nameView());
        if (genSt != null) {
          let s = this.specializeGenericStruct(genSt, nex, n);
          idNode.namePtr = s.data as usize;
          idNode.nameLen = s.len as i32;
          n.extra = null;
        } else if (idNode.hasName(String.fromCString("Slice" as usize))) {
          let s = this.synthesizeSliceStruct(nex);
          idNode.namePtr = s.data as usize;
          idNode.nameLen = s.len as i32;
          n.extra = null;
        }
      }
    } else if (n.kind == NodeKind.NewExpr) {
      let ntn = n.typeNode;
      if (ntn != null && ntn.kind == NodeKind.TypeNamed && ntn.firstChild == null) {
        let ctorFn = findConcreteMethodDecl(this.prog, ntn.nameView(), String.fromCString("constructor" as usize));
        if (ctorFn != null) {
          let pc = ctorFn.firstChild;
          if (pc != null) {
            let p0 = pc;
            if (p0.hasName(String.fromCString("this" as usize)) || p0.hasName(String.fromCString("self" as usize))) {
              pc = p0.next;
            }
          }
          let ac = n.firstChild;
          while (pc != null && ac != null) {
            this.specializeWithExpected(curFn, ac, pc.typeNode);
            pc = pc.next;
            ac = ac.next;
          }
        }
      }
    } else if (n.kind == NodeKind.Call) {
      let callee = n.left;
      if (callee != null) {
        if (callee.kind == NodeKind.Ident) {
          let traitKind = comptimeTypeTraitKind(callee.nameView());
          if (traitKind != 0 && n.extra != null) {
            this.visitAndSpecialize(curFn, n.extra, depth + 1);
            let traitVal = evalComptimeTypeTrait(this.prog, traitKind, n.extra);
            n.kind = NodeKind.Bool;
            n.intVal = traitVal;
            n.intVal64 = traitVal as i64;
            n.op = 0;
            n.namePtr = 0;
            n.nameLen = 0;
            n.typeNode = null;
            n.left = null;
            n.right = null;
            n.extra = null;
            n.firstChild = null;
            return;
          }
          let genFn = findGenericDecl(this.prog, NodeKind.Fn, NodeKind.Fn, callee.nameView());
          if (genFn != null) {
            if (!this.specializeGenericCall(curFn, n, genFn, null)) {
              if (this.finalRound) reportCannotInfer(callee, n.line, n.col);
            }
          } else {
            // Arguments of a call to a concrete function are used as the declared parameter types.
            let calleeFn = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
            if (calleeFn != null) {
              let pc = calleeFn.firstChild;
              let ac = n.firstChild;
              while (pc != null && ac != null) {
                this.specializeWithExpected(curFn, ac, pc.typeNode);
                pc = pc.next;
                ac = ac.next;
              }
              if ((calleeFn.op & DECL_FLAG_RETHROWS) != 0 && calleeFn.throwsType == null) {
                let reErr = findCallRethrowsErrType(this.prog, curFn, n);
                if (reErr != null) {
                  let s = this.specializeConcreteRethrowsFn(calleeFn, reErr);
                  callee.namePtr = s.data as usize;
                  callee.nameLen = s.len as i32;
                }
              }
            }
          }
        } else if (callee.kind == NodeKind.Member) {
          let cLeft = callee.left;
          let cExtra = callee.extra;
          if (cLeft != null && cExtra == null) {
            let baseTyRaw = inferExprTypeNodeRef(this.prog, curFn, cLeft, 0);
            if (baseTyRaw != null && baseTyRaw.kind == NodeKind.TypeNamed) {
              let baseTy = unwrapPtrOrOptType(baseTyRaw);
              let tyName = mangledOrPlainTypeName(baseTy);
              let genMf = findGenericMethodDecl(this.prog, tyName, callee.nameView());
              if (genMf != null) {
                if (!this.specializeMemberGenericCall(curFn, n, callee, cLeft, genMf, null, true)) {
                  if (this.finalRound) reportCannotInfer(callee, n.line, n.col);
                }
              } else if (baseTy.firstChild == null) {
                let mf = findConcreteMethodDecl(this.prog, tyName, callee.nameView());
                if (mf != null) {
                  let pc = mf.firstChild;
                  // Skip leading `this` / `self` receiver parameter.
                  if (pc != null) {
                    let p0 = pc;
                    if (p0.hasName(String.fromCString("this" as usize)) || p0.hasName(String.fromCString("self" as usize))) {
                      pc = p0.next;
                    }
                  }
                  let ac = n.firstChild;
                  while (pc != null && ac != null) {
                    this.specializeWithExpected(curFn, ac, pc.typeNode);
                    pc = pc.next;
                    ac = ac.next;
                  }
                  if ((mf.op & DECL_FLAG_RETHROWS) != 0 && mf.throwsType == null) {
                    let reErr = findCallRethrowsErrType(this.prog, curFn, n);
                    if (reErr != null) {
                      let s = this.specializeConcreteRethrowsFn(mf, reErr);
                      callee.left = null;
                      cLeft.next = n.firstChild;
                      n.firstChild = cLeft;
                      n.left = makeIdentView(s, callee.line, callee.col);
                    }
                  }
                } else {
                  let tr = findConcreteDecl(this.prog, NodeKind.Trait, NodeKind.Trait, baseTy.namePtr, baseTy.nameLen);
                  if (tr != null) {
                    let tm = tr.firstChild;
                    while (tm != null) {
                      let tmn = tm;
                      if (tmn.kind == NodeKind.Fn && tmn.hasName(callee.nameView())) {
                        let pc = tmn.firstChild;
                        let ac = n.firstChild;
                        while (pc != null && ac != null) {
                          this.specializeWithExpected(curFn, ac, pc.typeNode);
                          pc = pc.next;
                          ac = ac.next;
                        }
                        break;
                      }
                      tm = tmn.next;
                    }
                  }
                }
              }
            } else if (baseTyRaw == null && cLeft.kind == NodeKind.Ident) {
              if (findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Class, cLeft.namePtr, cLeft.nameLen) != null) {
                let genSf = findGenericMethodDecl(this.prog, cLeft.nameView(), callee.nameView());
                if (genSf != null) {
                  if (!this.specializeMemberGenericCall(curFn, n, callee, cLeft, genSf, null, false)) {
                    if (this.finalRound) reportCannotInfer(callee, n.line, n.col);
                  }
                } else {
                  let sf = findConcreteMethodDecl(this.prog, cLeft.nameView(), callee.nameView());
                  if (sf != null) {
                    let pc = sf.firstChild;
                    let ac = n.firstChild;
                    while (pc != null && ac != null) {
                      this.specializeWithExpected(curFn, ac, pc.typeNode);
                      pc = pc.next;
                      ac = ac.next;
                    }
                    if ((sf.op & DECL_FLAG_RETHROWS) != 0 && sf.throwsType == null) {
                      let reErr = findCallRethrowsErrType(this.prog, curFn, n);
                      if (reErr != null) {
                        let s = this.specializeConcreteRethrowsFn(sf, reErr);
                        n.left = makeIdentView(s, callee.line, callee.col);
                      }
                    }
                  }
                }
              }
            }
          } else if (cLeft != null && cExtra != null) {
            if (cLeft.kind == NodeKind.Ident) {
              let genSt = findGenericDecl(this.prog, NodeKind.Struct, NodeKind.Class, cLeft.nameView());
              if (genSt != null) {
                let s = this.specializeGenericStruct(genSt, cExtra, n);
                cLeft.namePtr = s.data as usize;
                cLeft.nameLen = s.len as i32;
                callee.extra = null;
              } else {
                let genEn = findGenericDecl(this.prog, NodeKind.Enum, NodeKind.Enum, cLeft.nameView());
                if (genEn != null) {
                  let s = this.specializeGenericEnum(genEn, cExtra, n);
                  cLeft.namePtr = s.data as usize;
                  cLeft.nameLen = s.len as i32;
                  callee.extra = null;
                }
              }
            }
          }
        }
      }
    } else if (n.kind == NodeKind.Member) {
      let baseTy = n.left;
      let nex = n.extra;
      if (baseTy != null && nex != null && baseTy.kind == NodeKind.Ident) {
        let genSt = findGenericDecl(this.prog, NodeKind.Struct, NodeKind.Class, baseTy.nameView());
        if (genSt != null) {
          let s = this.specializeGenericStruct(genSt, nex, n);
          baseTy.namePtr = s.data as usize;
          baseTy.nameLen = s.len as i32;
          n.extra = null;
        } else {
          let genEn = findGenericDecl(this.prog, NodeKind.Enum, NodeKind.Enum, baseTy.nameView());
          if (genEn != null) {
            let s = this.specializeGenericEnum(genEn, nex, n);
            baseTy.namePtr = s.data as usize;
            baseTy.nameLen = s.len as i32;
            n.extra = null;
            let ev = this.elab.findEnumVarForEnum(s, n.nameView());
            if (ev != null && ev.isTaggedEnum != 0 && ev.payloadCount == 0) {
              let memCopy = newNode(NodeKind.Member, n.line, n.col);
              memCopy.left = baseTy;
              memCopy.namePtr = n.namePtr;
              memCopy.nameLen = n.nameLen;
              n.kind = NodeKind.Call;
              n.left = memCopy;
              n.namePtr = 0;
              n.nameLen = 0;
            }
          }
        }
      }
    }
    if (n.kind == NodeKind.Cast && n.extLen > 0) {
      syncClosureCastReturnType(this.prog, n);
    }
    let nextFn: AstNode? = curFn;
    if (n.kind == NodeKind.Fn) nextFn = n;
    if (n.kind != NodeKind.Fn && n.kind != NodeKind.Struct && n.kind != NodeKind.Class && n.kind != NodeKind.Enum) {
      this.visitAndSpecialize(nextFn, n.left, depth + 1);
    }
    this.visitAndSpecialize(nextFn, n.typeNode, depth + 1);
    this.visitAndSpecialize(nextFn, n.right, depth + 1);
    if (
      n.kind == NodeKind.Binary &&
      (n.op == TK_PLUS || n.op == TK_EQEQ || n.op == TK_NEQ || n.op == TK_LT || n.op == TK_LTE || n.op == TK_GT || n.op == TK_GTE)
    ) {
      let bl = n.left;
      let br = n.right;
      if (bl != null && br != null) {
        if (br.kind == NodeKind.Str && bl.kind != NodeKind.Str) {
          let lhsTy = inferExprTypeNodeRef(this.prog, nextFn, bl, 0);
          if (this.isStringViewExpected(lhsTy)) this.coerceStrToStringView(br);
        } else if (bl.kind == NodeKind.Str && br.kind != NodeKind.Str) {
          let rhsTy = inferExprTypeNodeRef(this.prog, nextFn, br, 0);
          if (this.isStringViewExpected(rhsTy)) this.coerceStrToStringView(bl);
        }
      }
    }
    if (n.kind == NodeKind.Fn && n.left == null) {
      refineLambdaFnReturnType(this.prog, n);
    }
    this.visitAndSpecialize(nextFn, n.extra, depth + 1);
    this.visitAndSpecialize(nextFn, n.throwsType, depth + 1);
    let ch = n.firstChild;
    while (ch != null) {
      this.visitAndSpecialize(nextFn, ch, depth + 1);
      ch = ch.next;
    }
  }

  private hasUnloweredMatch(node: AstNode?, depth: i32): bool {
    if (node == null || depth > 96) return false;
    if (node.kind == NodeKind.Match) return true;
    if (this.hasUnloweredMatch(node.left, depth + 1)) return true;
    if (this.hasUnloweredMatch(node.right, depth + 1)) return true;
    if (this.hasUnloweredMatch(node.extra, depth + 1)) return true;
    let ch = node.firstChild;
    while (ch != null) {
      if (this.hasUnloweredMatch(ch, depth + 1)) return true;
      ch = ch.next;
    }
    return false;
  }

  private lowerDeferredMatchesInExpr(curFn: AstNode?, expr: AstNode?, hoistBlk: AstNode?, depth: i32): void {
    if (expr == null || depth > 96) return;
    if (expr.kind == NodeKind.Match && expr.left != null) {
      this.elab.lowerExprMatch(expr, hoistBlk);
      return;
    }
    this.lowerDeferredMatchesInExpr(curFn, expr.left, hoistBlk, depth + 1);
    this.lowerDeferredMatchesInExpr(curFn, expr.right, hoistBlk, depth + 1);
    if (expr.kind != NodeKind.Cast) {
      this.lowerDeferredMatchesInExpr(curFn, expr.extra, hoistBlk, depth + 1);
    }
    let ch = expr.firstChild;
    while (ch != null) {
      this.lowerDeferredMatchesInExpr(curFn, ch, hoistBlk, depth + 1);
      ch = ch.next;
    }
  }

  private lowerDeferredMatchesInStmt(curFn: AstNode?, stmt: AstNode?, depth: i32): void {
    if (stmt == null || depth > 96) return;
    let k = stmt.kind;
    if (k == NodeKind.Match) {
      this.elab.lowerStmtMatch(stmt);
      return;
    }
    if (k == NodeKind.Block) {
      let savedLoc = this.elab.localHead;
      let prev: AstNode? = null;
      let ch = stmt.firstChild;
      while (ch != null) {
        let nxt = ch.next;
        if (ch.kind == NodeKind.Let) {
          let lTy = ch.typeNode;
          if (lTy == null && ch.right != null) {
            lTy = inferExprTypeNodeRef(this.prog, curFn, ch.right, 0);
          }
          this.elab.recordElabLocal(ch.nameView(), lTy, ch.right);
          let hoistBlk = this.elab.acquireHoistBlock(ch.line, ch.col);
          this.lowerDeferredMatchesInExpr(curFn, ch.right, hoistBlk, depth + 1);
          if (hoistBlk.firstChild != null) {
            let hTail = hoistBlk.firstChild;
            while (hTail != null && hTail.next != null) hTail = hTail.next;
            if (hTail != null) hTail.next = ch;
            if (prev == null) stmt.firstChild = hoistBlk.firstChild;
            else prev.next = hoistBlk.firstChild;
          }
          this.elab.releaseHoistBlock(hoistBlk);
        } else if (ch.kind == NodeKind.Return || ch.kind == NodeKind.ExprStmt) {
          let hoistBlk = this.elab.acquireHoistBlock(ch.line, ch.col);
          this.lowerDeferredMatchesInExpr(curFn, ch.left, hoistBlk, depth + 1);
          if (hoistBlk.firstChild != null) {
            let hTail = hoistBlk.firstChild;
            while (hTail != null && hTail.next != null) hTail = hTail.next;
            if (hTail != null) hTail.next = ch;
            if (prev == null) stmt.firstChild = hoistBlk.firstChild;
            else prev.next = hoistBlk.firstChild;
          }
          this.elab.releaseHoistBlock(hoistBlk);
        } else {
          this.lowerDeferredMatchesInStmt(curFn, ch, depth + 1);
        }
        prev = ch;
        ch = nxt;
      }
      this.elab.localHead = savedLoc;
      return;
    }
    if (k == NodeKind.If) {
      this.lowerDeferredMatchesInStmt(curFn, stmt.right, depth + 1);
      this.lowerDeferredMatchesInStmt(curFn, stmt.extra, depth + 1);
      return;
    }
    if (k == NodeKind.While || k == NodeKind.For) {
      this.lowerDeferredMatchesInStmt(curFn, stmt.firstChild, depth + 1);
      this.lowerDeferredMatchesInStmt(curFn, stmt.right, depth + 1);
      return;
    }
    if (k == NodeKind.Try) {
      this.lowerDeferredMatchesInStmt(curFn, stmt.left, depth + 1);
      this.lowerDeferredMatchesInStmt(curFn, stmt.right, depth + 1);
      return;
    }
  }

  private lowerDeferredMatches(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Fn && d.left == null && d.right != null && this.hasUnloweredMatch(d.right, 0)) {
        this.elab.curFn = d;
        this.elab.lamHead = null;
        this.elab.localHead = null;
        let pCur = d.firstChild;
        while (pCur != null) {
          this.elab.recordElabLocal(pCur.nameView(), pCur.typeNode, null);
          pCur = pCur.next;
        }
        this.lowerDeferredMatchesInStmt(d, d.right, 0);
        this.elab.curFn = null;
      }
      cur = d.next;
    }
  }

  private visitFastNoGenerics(curFn: AstNode?, node: AstNode?, depth: i32): void {
    if (node == null || depth > 96) return;
    let n = node;
    let k = n.kind;
    if (k == NodeKind.TypeNamed) {
      let nfc = n.firstChild;
      if (nfc != null && n.hasName(String.fromCString("Slice" as usize))) {
        let s = this.synthesizeSliceStruct(nfc);
        n.namePtr = s.data as usize;
        n.nameLen = s.len as i32;
        n.firstChild = null;
      }
    } else if (k == NodeKind.RecordLit) {
      let idNode = n.left;
      let nex = n.extra;
      if (idNode != null && nex != null && idNode.kind == NodeKind.Ident && idNode.hasName(String.fromCString("Slice" as usize))) {
        let s = this.synthesizeSliceStruct(nex);
        idNode.namePtr = s.data as usize;
        idNode.nameLen = s.len as i32;
        n.extra = null;
      }
    } else if (k == NodeKind.Call && n.extra != null) {
      let callee = n.left;
      if (callee != null && callee.kind == NodeKind.Ident) {
        let traitKind = comptimeTypeTraitKind(callee.nameView());
        if (traitKind != 0) {
          this.visitFastNoGenerics(curFn, n.extra, depth + 1);
          let traitVal = evalComptimeTypeTrait(this.prog, traitKind, n.extra);
          n.kind = NodeKind.Bool;
          n.intVal = traitVal;
          n.intVal64 = traitVal as i64;
          n.op = 0;
          n.namePtr = 0;
          n.nameLen = 0;
          n.typeNode = null;
          n.left = null;
          n.right = null;
          n.extra = null;
          n.firstChild = null;
          return;
        }
      }
    } else if (k == NodeKind.Cast && n.extLen > 0) {
      syncClosureCastReturnType(this.prog, n);
    } else if (k == NodeKind.Fn && n.left == null) {
      refineLambdaFnReturnType(this.prog, n);
    }
    let nextFn: AstNode? = curFn;
    if (k == NodeKind.Fn) nextFn = n;
    if (k != NodeKind.Fn && k != NodeKind.Struct && k != NodeKind.Class && k != NodeKind.Enum) {
      if (n.left != null) this.visitFastNoGenerics(nextFn, n.left, depth + 1);
    }
    if (n.typeNode != null) this.visitFastNoGenerics(nextFn, n.typeNode, depth + 1);
    if (n.right != null) this.visitFastNoGenerics(nextFn, n.right, depth + 1);
    if (n.extra != null) this.visitFastNoGenerics(nextFn, n.extra, depth + 1);
    if (n.throwsType != null) this.visitFastNoGenerics(nextFn, n.throwsType, depth + 1);
    let ch = n.firstChild;
    while (ch != null) {
      this.visitFastNoGenerics(nextFn, ch, depth + 1);
      ch = ch.next;
    }
  }

  public run(): i32 {
    monoIdxBuild(this.prog);
    this.fastNoGenerics =
      !gMonoHasAnyGenericDecl &&
      !gMonoHasAnyGenericMethod &&
      !gMonoHasAnyRethrows &&
      !gMonoHasStringStruct;
    if (this.fastNoGenerics) {
      this.hasStringStruct = 0;
      let cur = this.prog.firstChild;
      while (cur != null) {
        let d = cur;
        let fnCtx: AstNode? = d if d.kind == NodeKind.Fn else null;
        this.visitFastNoGenerics(fnCtx, d, 0);
        cur = d.next;
      }
      if (this.monoCount > 0) {
        this.lowerDeferredMatches();
      }
      monoIdxClear();
      return this.monoCount;
    }
    // Iteratively specialize non-template nodes & newly appended specializations
    this.finalRound = false;
    let prevCount = -1;
    let rounds = 0;
    let lamPrefix = String.fromCString("_lam_" as usize);
    while (prevCount != this.monoCount && rounds < 16) {
      prevCount = this.monoCount;
      rounds += 1;
      let passPhase = 0;
      while (passPhase < 2) {
        let cur = this.prog.firstChild;
        while (cur != null) {
          let d = cur;
          if (!((d.kind == NodeKind.Fn || d.kind == NodeKind.Struct || d.kind == NodeKind.Class || d.kind == NodeKind.Enum) && d.left != null)) {
            let isLam = d.kind == NodeKind.Fn && d.nameView().startsWith(lamPrefix);
            if ((passPhase == 0 && isLam) || (passPhase == 1 && !isLam)) {
              let fnCtx: AstNode? = null;
              if (d.kind == NodeKind.Fn) fnCtx = d;
              this.visitAndSpecialize(fnCtx, d, 0);
            }
          }
          cur = d.next;
        }
        passPhase += 1;
      }
    }
    // Final verification pass: report any remaining generic calls that could not be inferred.
    if (gMonoHasAnyGenericDecl || gMonoHasAnyGenericMethod) {
      this.finalRound = true;
      let fcur = this.prog.firstChild;
      while (fcur != null) {
        let fd = fcur;
        if (!((fd.kind == NodeKind.Fn || fd.kind == NodeKind.Struct || fd.kind == NodeKind.Class || fd.kind == NodeKind.Enum) && fd.left != null)) {
          let fnCtx: AstNode? = null;
          if (fd.kind == NodeKind.Fn) fnCtx = fd;
          this.visitAndSpecialize(fnCtx, fd, 0);
        }
        fcur = fd.next;
      }
      this.finalRound = false;
    }

    // Unlink generic templates so downstream checker only sees concrete decls
    if (gMonoHasAnyGenericDecl) {
      let prog = this.prog;
      let prev: AstNode? = null;
      let cur = prog.firstChild;
      while (cur != null) {
        let d = cur;
        let next = d.next;
        if ((d.kind == NodeKind.Fn || d.kind == NodeKind.Struct || d.kind == NodeKind.Class || d.kind == NodeKind.Enum) && d.left != null) {
          if (prev == null) prog.firstChild = next;
          else prev.next = next;
        } else {
          prev = d;
        }
        cur = next;
      }
    }

    // Lower any deferred `switch`/`match` nodes that targeted generic enums
    if (gMonoHasAnyGenericDecl || gMonoHasAnyGenericMethod || this.monoCount > 0) {
      this.lowerDeferredMatches();
    }
    monoIdxClear();
    return this.monoCount;
  }
}

let gPrimI32: AstNode? = null;
let gPrimF32: AstNode? = null;
let gPrimF64: AstNode? = null;
let gPrimBool: AstNode? = null;
let gPrimPtrU8: AstNode? = null;
let gInferMonoPass: MonomorphPass? = null;
let gInferMonoProg: AstNode? = null;

function getPrimI32(): AstNode {
  let p = gPrimI32;
  if (p != null) return p;
  let n = makePrimTypeNode(String.fromCString("i32" as usize), 1, 1);
  gPrimI32 = n;
  return n;
}

function getPrimF32(): AstNode {
  let p = gPrimF32;
  if (p != null) return p;
  let n = makePrimTypeNode(String.fromCString("f32" as usize), 1, 1);
  gPrimF32 = n;
  return n;
}

function getPrimF64(): AstNode {
  let p = gPrimF64;
  if (p != null) return p;
  let n = makePrimTypeNode(String.fromCString("f64" as usize), 1, 1);
  gPrimF64 = n;
  return n;
}

function getPrimBool(): AstNode {
  let p = gPrimBool;
  if (p != null) return p;
  let n = makePrimTypeNode(String.fromCString("bool" as usize), 1, 1);
  gPrimBool = n;
  return n;
}

function getPrimPtrU8(): AstNode {
  let p = gPrimPtrU8;
  if (p != null) return p;
  let n = makePrimTypeNode(String.fromCString("ptr" as usize), 1, 1);
  appendChild(n, makePrimTypeNode(String.fromCString("u8" as usize), 1, 1));
  gPrimPtrU8 = n;
  return n;
}

function getInferMonoPass(prog: AstNode): MonomorphPass {
  let p = gInferMonoPass;
  if (p != null && gInferMonoProg == prog) return p;
  let np = new MonomorphPass(prog);
  gInferMonoPass = np;
  gInferMonoProg = prog;
  return np;
}

// Read-only syntactic type inference: returns borrowed AST type nodes or cached primitive singletons.
// Callers MUST NOT mutate the returned node or chain it through `.next`.
export function inferExprTypeNodeRef(prog: AstNode?, curFn: AstNode?, expr: AstNode?, depth: i32): AstNode? {
  if (prog == null || expr == null || depth > 40) return null;
  let e = expr;
  if (e.kind == NodeKind.Int) return getPrimI32();
  if (e.kind == NodeKind.Float) {
    if (e.op == 1) return getPrimF32();
    return getPrimF64();
  }
  if (e.kind == NodeKind.Bool) return getPrimBool();
  if (e.kind == NodeKind.Str) return getPrimPtrU8();
  if (e.kind == NodeKind.Cast) {
    if (e.extLen > 0) syncClosureCastReturnType(prog, e);
    let tn = e.typeNode;
    if (tn != null) return tn;
  }
  if (e.kind == NodeKind.NewExpr) {
    let tn = e.typeNode;
    if (tn != null) return tn;
  }
  if (e.kind == NodeKind.Block) {
    let fc = e.firstChild;
    if (fc != null) {
      let last: AstNode = fc;
      while (true) {
        let nxt = last.next;
        if (nxt == null) break;
        last = nxt;
      }
      let resNode: AstNode = last;
      let ll = last.left;
      if (last.kind == NodeKind.ExprStmt && ll != null) resNode = ll;
      if (resNode.kind == NodeKind.Ident) {
        let bty = findVarType(prog, curFn, e, resNode.nameView(), 0);
        if (bty != null) return bty;
      }
      return inferExprTypeNodeRef(prog, curFn, resNode, depth + 1);
    }
  }
  if (e.kind == NodeKind.Unary) {
    let el = e.left;
    if (el != null) return inferExprTypeNodeRef(prog, curFn, el, depth + 1);
  }
  if (e.kind == NodeKind.Binary) {
    let op = e.op;
    if (op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_LTE || op == TK_GT || op == TK_GTE || op == TK_ANDAND || op == TK_OROR) {
      return getPrimBool();
    }
    let lt = inferExprTypeNodeRef(prog, curFn, e.left, depth + 1);
    if (lt != null) return lt;
    return inferExprTypeNodeRef(prog, curFn, e.right, depth + 1);
  }
  if (e.kind == NodeKind.Ternary) {
    let tt = inferExprTypeNodeRef(prog, curFn, e.right, depth + 1);
    if (tt != null) return tt;
    return inferExprTypeNodeRef(prog, curFn, e.extra, depth + 1);
  }
  if (e.kind == NodeKind.Try) {
    let tl = e.left;
    if (tl != null) return inferExprTypeNodeRef(prog, curFn, tl, depth + 1);
  }
  if (e.kind == NodeKind.Ident) {
    let eName = e.nameView();
    if (curFn != null) {
      let thisName = String.fromCString("this" as usize);
      if (e.hasName(thisName)) {
        let first = curFn.firstChild;
        if (first != null && first.hasName(thisName)) {
          let ftn = first.typeNode;
          if (ftn != null) return ftn;
        }
      }
      let localTy = findScopedVarType(prog, curFn, curFn, e, eName, 0);
      if (localTy == null) localTy = findVarType(prog, curFn, curFn, eName, 0);
      if (localTy != null) return localTy;
    }
    let gc = prog.firstChild;
    while (gc != null) {
      let gd = gc;
      if (gd.kind == NodeKind.GlobalLet && gd.hasName(eName)) {
        let gtn = gd.typeNode;
        if (gtn != null) return gtn;
        let gr = gd.right;
        if (gr != null) return inferExprTypeNodeRef(prog, null, gr, depth + 4);
      }
      gc = gd.next;
    }
    return null;
  }
  if (e.kind == NodeKind.RecordLit) {
    let rid = e.left;
    if (rid != null && rid.kind == NodeKind.Ident) {
      let rty = makePrimTypeNode(rid.nameView(), e.line, e.col);
      let eex = e.extra;
      if (eex != null) rty.firstChild = cloneAstChain(eex, 0);
      return rty;
    }
  }
  if (e.kind == NodeKind.Index) {
    let el = e.left;
    if (el != null) {
      let base = inferExprTypeNodeRef(prog, curFn, el, depth + 1);
      if (base == null) return null;
      let bfc = base.firstChild;
      if (base.kind == NodeKind.TypeNamed && bfc != null && base.hasName(String.fromCString("opt" as usize))) {
        base = bfc;
        bfc = base.firstChild;
      }
      if (base.kind == NodeKind.TypeNamed && bfc != null && (base.hasName(String.fromCString("ptr" as usize)) || base.hasName(String.fromCString("Slice" as usize)) || base.hasName(String.fromCString("__array" as usize)))) {
        return bfc;
      }
      return null;
    }
  }
  if (e.kind == NodeKind.Member) {
    let el = e.left;
    if (el != null) {
      let base = inferExprTypeNodeRef(prog, curFn, el, depth + 1);
      return memberTypeRef(prog, base, e.nameView(), false);
    }
  }
  if (e.kind == NodeKind.Call) {
    let callee = e.left;
    if (callee != null) {
      if (callee.kind == NodeKind.Ident) {
        if (comptimeTypeTraitKind(callee.nameView()) != 0) {
          return getPrimBool();
        }
        let genFn = findGenericDecl(prog, NodeKind.Fn, NodeKind.Fn, callee.nameView());
        if (genFn != null) {
          let g = genFn;
          let typeArgs = e.extra;
          if (typeArgs == null) {
            let pass = getInferMonoPass(prog);
            typeArgs = pass.inferTypeArgs(curFn, e, genFn, null);
          }
          let gex = g.extra;
          if (typeArgs == null || gex == null) return null;
          return cloneAstSubst(gex, buildBindings(g.left, typeArgs), 0);
        }
        let fn = findConcreteDecl(prog, NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
        if (fn == null) return null;
        return fn.extra;
      }
      let baseNode = callee.left;
      if (callee.kind == NodeKind.Member && baseNode != null) {
        // `Type.method(...)` / `Type<A>.method(...)`: the base is a type name, not a value.
        if (baseNode.kind == NodeKind.Ident && (curFn == null || findVarType(prog, curFn, curFn, baseNode.nameView(), 0) == null)) {
          let cex = callee.extra;
          if (cex == null) {
            let bName = baseNode.nameView();
            let cName = callee.nameView();
            let genSf = findGenericMethodDecl(prog, bName, cName);
            if (genSf != null) {
              let g = genSf;
              let typeArgs = e.extra;
              if (typeArgs == null) {
                let pass = getInferMonoPass(prog);
                typeArgs = pass.inferTypeArgsWithRecv(curFn, e, genSf, null, null, false);
              }
              let gex = g.extra;
              if (typeArgs != null && gex != null) {
                return cloneAstSubst(gex, buildBindings(g.left, typeArgs), 0);
              }
              return null;
            }
            let staticRet = memberTypeByNameRef(prog, bName, cName, true);
            if (staticRet != null) return staticRet;
            if (
              callee.hasName(String.fromCString("new" as usize)) &&
              findConcreteDecl(prog, NodeKind.Struct, NodeKind.Class, baseNode.namePtr, baseNode.nameLen) != null
            ) {
              return makePrimTypeNode(bName, 1, 1);
            }
          } else {
            let tyNode = makePrimTypeNode(baseNode.nameView(), 1, 1);
            tyNode.firstChild = cloneAstChain(cex, 0);
            let genSf = findGenericMethodDecl(prog, mangledOrPlainTypeName(tyNode), callee.nameView());
            if (genSf != null) {
              let g = genSf;
              let typeArgs = e.extra;
              if (typeArgs == null) {
                let pass = getInferMonoPass(prog);
                typeArgs = pass.inferTypeArgsWithRecv(curFn, e, genSf, null, null, false);
              }
              let gex = g.extra;
              if (typeArgs != null && gex != null) {
                return cloneAstSubst(gex, buildBindings(g.left, typeArgs), 0);
              }
              return null;
            }
            let staticRet = memberTypeRef(prog, tyNode, callee.nameView(), true);
            if (staticRet != null) return staticRet;
            if (
              callee.hasName(String.fromCString("new" as usize)) &&
              findConcreteDecl(prog, NodeKind.Struct, NodeKind.Class, baseNode.namePtr, baseNode.nameLen) != null
            ) {
              return tyNode;
            }
          }
        }
        let baseRaw = inferExprTypeNodeRef(prog, curFn, baseNode, depth + 1);
        let base: AstNode? = unwrapPtrOrOptType(baseRaw) if baseRaw != null else null;
        if (base != null && base.kind == NodeKind.TypeNamed) {
          let genMf: AstNode? = null;
          if (base.firstChild == null) {
            genMf = findGenericMethodDecl(prog, base.nameView(), callee.nameView());
          } else {
            genMf = findGenericMethodDecl(prog, mangledOrPlainTypeName(base), callee.nameView());
          }
          if (genMf != null) {
            let g = genMf;
            let typeArgs = e.extra;
            if (typeArgs == null) {
              let fp = g.firstChild;
              let hasRecvParam = fp != null && isReceiverParamNode(fp);
              let pass = getInferMonoPass(prog);
              typeArgs = pass.inferTypeArgsWithRecv(curFn, e, genMf, null, baseNode if hasRecvParam else null, hasRecvParam);
            }
            let gex = g.extra;
            if (typeArgs != null && gex != null) {
              return cloneAstSubst(gex, buildBindings(g.left, typeArgs), 0);
            }
            return null;
          }
        }
        if (base != null && base.kind == NodeKind.TypeNamed && base.firstChild != null) {
          let genSt = findGenericDecl(prog, NodeKind.Struct, NodeKind.Class, base.nameView());
          if (genSt != null) {
            let mCur = genSt.firstChild;
            while (mCur != null) {
              let mn = mCur;
              if (mn.kind == NodeKind.Fn && mn.left != null && mn.hasName(callee.nameView()) && mn.extra != null) {
                let mTypeArgs = e.extra;
                if (mTypeArgs == null) {
                  let fp = mn.firstChild;
                  let hasRecvParam = fp != null && isReceiverParamNode(fp);
                  let pass = getInferMonoPass(prog);
                  mTypeArgs = pass.inferTypeArgsWithRecv(curFn, e, mn, null, baseNode if hasRecvParam else null, hasRecvParam);
                }
                if (mTypeArgs != null) {
                  let classBinds = buildBindings(genSt.left, base.firstChild);
                  let combinedBinds = buildBindings(mn.left, mTypeArgs);
                  // Chain class bindings behind method bindings.
                  let tail = combinedBinds;
                  if (tail == null) {
                    combinedBinds = classBinds;
                  } else {
                    let tb = tail;
                    while (tb.next != null) tb = tb.next;
                    tb.next = classBinds;
                  }
                  return cloneAstSubst(mn.extra, combinedBinds, 0);
                }
              }
              mCur = mn.next;
            }
          }
        }
        return memberTypeRef(prog, base, callee.nameView(), true);
      }
    }
  }
  return null;
}

export function inferExprTypeNode(prog: AstNode?, curFn: AstNode?, expr: AstNode?, depth: i32): AstNode? {
  let res = inferExprTypeNodeRef(prog, curFn, expr, depth);
  if (res == null) return null;
  let cloned = cloneAstTree(res, 0);
  if (cloned != null && expr != null && cloned.line == 1 && cloned.col == 1) {
    cloned.line = expr.line;
    cloned.col = expr.col;
  }
  return cloned;
}

export function monomorphProgram(prog: AstNode): i32 {
  let pass = new MonomorphPass(prog);
  return pass.run();
}
