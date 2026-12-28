// SPDX-License-Identifier: AGPL-3.0-or-later
// Lowering for `new Type(args...)`, `new<Allocator> Type(args...)`, and `delete` / `delete<Allocator>`.
//
// `new T(a, b)` allocates `sizeof(T)` from the default target allocator (`alloc` or `DefaultAllocator.allocate`),
// casts to `T`, and invokes `T_constructor(obj, a, b)` when `T` defines a `constructor`.
// `new<Alloc> T(a, b)` allocates via `Alloc_allocate(sizeof(T))`, supporting zero-overhead static allocator
// policies (`Arena`, `Scratch`, `Heap`, kernel slabs/pages, etc.).
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  DECL_FLAG_ABSTRACT,
  NodeKind,
  appendChild,
  makeBlock,
  makeCall,
  makeIdent,
  makeIdentView,
  makeInt,
  makeLetView,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";
import { cloneAstTree } from "../ir/clone";
import { freshIndexedName, joinName } from "../ir/names";
import { diagErrorAtFileIdSpan } from "../diag";
import { TK_EQ, TK_NEQ, TK_STAR } from "../parse/tokens";
import { getPkgTarget } from "../module/package";
import {
  ALLOC_TIER_HEAP,
  ALLOC_TIER_RC,
  ALLOC_TIER_REGION,
  ALLOC_TIER_SCRATCH,
  ALLOC_TIER_SCRATCH_B,
  ALLOC_TIER_STACK,
  ALLOC_TIER_STACK_BUF_A,
  ALLOC_TIER_STACK_BUF_B,
} from "./alloc-analysis";
import { inferExprTypeNodeRef } from "./monomorph";
import { findTypeCleanupFn } from "./resources";
import { isNativeGcMode } from "./mir-opt/gc-lower";

function isNativeGcManagedClass(clsDecl: AstNode?): bool {
  if (!isNativeGcMode() || clsDecl == null || clsDecl.kind != NodeKind.Class) return false;
  let managed = clsDecl.fileId <= 1;
  if ((clsDecl.intVal & 2) != 0) managed = true;
  else if ((clsDecl.intVal & 4) != 0) managed = false;
  let an = clsDecl.extra;
  while (an != null) {
    if (bytesSliceEqual(an.namePtr, an.nameLen, "managed" as usize, 7)) {
      managed = true;
    } else if (bytesSliceEqual(an.namePtr, an.nameLen, "unmanaged" as usize, 9)) {
      managed = false;
    }
    an = an.next;
  }
  return managed;
}

function stripModPrefixView(sv: String): String {
  unsafe { if (sv.len >= 4 && sv.data[0] == 95u8 && sv.data[1] == 109u8) { // "_m"
    let i: isize = 2;
    while (i < sv.len && sv.data[i] >= 48u8 && sv.data[i] <= 57u8) i += 1;
    if (i > 2 && i < sv.len && sv.data[i] == 95u8) {
      return sv.slice(i + 1, sv.len);
    }
  } }
  return sv;
}

function unwrapOptType(ty: AstNode?): AstNode? {
  if (ty != null && ty.kind == NodeKind.TypeNamed && ty.firstChild != null && ty.nameView() == "opt") {
    return ty.firstChild;
  }
  return ty;
}

function appendMangledTypeName(buf: ByteBuffer, ty: AstNode): void {
  unsafe { buf.writeBytes(ty.namePtr as u8*, ty.nameLen as isize); }
  let ch = ty.firstChild;
  while (ch != null) {
    buf.writeString("__" as u8*);
    appendMangledTypeName(buf, ch);
    ch = ch.next;
  }
}

function resolveTypeNameFromNode(ty: AstNode): String {
  if (ty.firstChild == null) return ty.nameView();
  let buf = new ByteBuffer(64);
  appendMangledTypeName(buf, ty);
  return buf.toView();
}

function isTypeOrIdentNode(ty: AstNode?): bool {
  return ty != null && (ty.kind == NodeKind.TypeNamed || ty.kind == NodeKind.Ident);
}

function isStringViewTypeNode(ty: AstNode?): bool {
  if (!isTypeOrIdentNode(ty) || ty == null || ty.firstChild != null || ty.nameLen <= 0) return false;
  let stripped = stripModPrefixView(ty.nameView());
  return stripped == "String";
}

function isU8PtrTypeNode(ty: AstNode?): bool {
  if (!isTypeOrIdentNode(ty) || ty == null || ty.firstChild == null) return false;
  if (ty.nameView() != "ptr") return false;
  let inner = ty.firstChild;
  return isTypeOrIdentNode(inner) && inner != null && inner.firstChild == null && inner.nameView() == "u8";
}

function isIntPrimTypeNode(ty: AstNode?): bool {
  if (!isTypeOrIdentNode(ty) || ty == null || ty.firstChild != null || ty.nameLen <= 0) return false;
  switch (ty.nameView()) {
    case "i8":
    case "i16":
    case "i32":
    case "i64":
    case "u8":
    case "u16":
    case "u32":
    case "u64":
    case "isize":
    case "usize":
      return true;
    default:
      return false;
  }
}

function isNumericPrimTypeNode(ty: AstNode?): bool {
  if (isIntPrimTypeNode(ty)) return true;
  if (!isTypeOrIdentNode(ty) || ty == null || ty.firstChild != null || ty.nameLen <= 0) return false;
  let nm = ty.nameView();
  return nm == "f32" || nm == "f64";
}

function isValidIntKey(ptr: usize, len: i32): bool {
  if (len <= 0) return false;
  unsafe { let b = ptr as u8*;
  let i = 0;
  if (b[0] == ('-' as u8)) {
    if (len == 1) return false;
    i = 1;
  }
  while (i < len) {
    let c = b[i] as i32;
    if (c < ('0' as i32) || c > ('9' as i32)) return false;
    i += 1;
  } }
  return true;
}

function parseIntKey(ptr: usize, len: i32): i64 {
  unsafe { let b = ptr as u8*;
  let i = 0;
  let neg = false;
  if (len > 0 && b[0] == ('-' as u8)) {
    neg = true;
    i = 1;
  }
  let v: i64 = 0;
  while (i < len) {
    v = v * (10 as i64) + ((b[i] as i32 - ('0' as i32)) as i64);
    i += 1;
  }
  if (neg) v = -v;
  return v; }
}

function makeStringViewLit(svTypeName: String, bytesPtr: usize, bytesLen: i32, fileId: i32, line: i32, col: i32): AstNode {
  let sNode = newNode(NodeKind.Str, line, col);
  sNode.fileId = fileId;
  sNode.namePtr = bytesPtr;
  sNode.nameLen = bytesLen;

  let ptrTy = makeType("ptr" as usize, 3, line, col);
  appendChild(ptrTy, makeType("u8" as usize, 2, line, col));
  let castN = newNode(NodeKind.Cast, line, col);
  castN.fileId = fileId;
  castN.left = sNode;
  castN.typeNode = ptrTy;

  let pData = newNode(NodeKind.Prop, line, col);
  pData.fileId = fileId;
  pData.namePtr = "data" as usize;
  pData.nameLen = 4;
  pData.right = castN;

  let pLen = newNode(NodeKind.Prop, line, col);
  pLen.fileId = fileId;
  pLen.namePtr = "len" as usize;
  pLen.nameLen = 3;
  pLen.right = makeInt(bytesLen, line, col);

  let rec = newNode(NodeKind.RecordLit, line, col);
  rec.fileId = fileId;
  rec.left = makeIdentView(svTypeName, line, col);
  appendChild(rec, pData);
  appendChild(rec, pLen);
  return rec;
}

function coerceStrIfStringView(expr: AstNode, expectedTy: AstNode): void {
  if (expr.kind != NodeKind.Str || !isStringViewTypeNode(expectedTy)) return;
  let line = expr.line;
  let col = expr.col;
  let fileId = expr.fileId;
  let bytesPtr = expr.namePtr;
  let bytesLen = expr.nameLen;

  let sCopy = newNode(NodeKind.Str, line, col);
  sCopy.fileId = fileId;
  sCopy.namePtr = bytesPtr;
  sCopy.nameLen = bytesLen;

  let ptrTy = makeType("ptr" as usize, 3, line, col);
  appendChild(ptrTy, makeType("u8" as usize, 2, line, col));
  let castN = newNode(NodeKind.Cast, line, col);
  castN.fileId = fileId;
  castN.left = sCopy;
  castN.typeNode = ptrTy;

  let pData = newNode(NodeKind.Prop, line, col);
  pData.fileId = fileId;
  pData.namePtr = "data" as usize;
  pData.nameLen = 4;
  pData.right = castN;

  let pLen = newNode(NodeKind.Prop, line, col);
  pLen.fileId = fileId;
  pLen.namePtr = "len" as usize;
  pLen.nameLen = 3;
  pLen.right = makeInt(bytesLen, line, col);

  expr.kind = NodeKind.RecordLit;
  expr.op = 0;
  expr.left = makeIdentView(expectedTy.nameView(), line, col);
  expr.right = null;
  expr.extra = null;
  expr.namePtr = 0;
  expr.nameLen = 0;
  expr.firstChild = null;
  appendChild(expr, pData);
  appendChild(expr, pLen);
}

function hasSpreadChild(node: AstNode): bool {
  let c = node.firstChild;
  while (c != null) {
    if (c.kind == NodeKind.Spread) return true;
    c = c.next;
  }
  return false;
}

function allPropChildren(node: AstNode): bool {
  let c = node.firstChild;
  while (c != null) {
    if (c.kind != NodeKind.Prop || c.right == null) return false;
    c = c.next;
  }
  return true;
}

function makeSizeofTypeNode(ty: AstNode, line: i32, col: i32): AstNode {
  let szCall = makeCall(makeIdent("sizeof" as usize, 6, line, col), line, col);
  if (ty.kind == NodeKind.TypeNamed && ty.firstChild != null && ty.nameView() == "ptr") {
    appendChild(szCall, makeIdent("usize" as usize, 5, line, col));
  } else {
    appendChild(szCall, makeIdentView(ty.nameView(), line, col));
  }
  return szCall;
}

const NEW_EXPR_IDX_INIT_BUCKETS: i32 = 8192;

function fnv1a32NewExpr(ptr: usize, len: i32): u32 {
  unsafe { let b = ptr as u8*;
  let h: u32 = 2166136261 as u32;
  let i = 0;
  while (i < len) {
    h = (h ^ (b[i] as u32)) * (16777619 as u32);
    i += 1;
  }
  return h; }
}

class NewExprDeclEntry {
  decl: AstNode;
  next: NewExprDeclEntry?;
}

class BaseClassEntry {
  subName: String;
  baseName: String;
  next: BaseClassEntry?;
}

class BlockStackEntry {
  blk: AstNode;
  prev: BlockStackEntry?;
}

class NewExprPass {
  private prog: AstNode;
  private counter: i32;
  private baseClasses: BaseClassEntry?;
  private curBaseCtor: String;
  private blockStack: BlockStackEntry?;
  private declHeads: usize;
  private declTails: usize;
  private declBucketCap: i32;
  private declBucketMask: i32;
  private declCount: i32;
  private lastIndexedTail: AstNode?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.counter = 0;
    this.baseClasses = null;
    this.curBaseCtor = String.new(0, 0);
    this.blockStack = null;
    this.declHeads = 0;
    this.declTails = 0;
    this.declBucketCap = 0;
    this.declBucketMask = 0;
    this.declCount = 0;
    this.lastIndexedTail = null;
  }

  private initDeclIndex(bucketCap: i32): void {
    this.declBucketCap = bucketCap;
    this.declBucketMask = bucketCap - 1;
    this.declCount = 0;
    this.lastIndexedTail = null;
    this.declHeads = alloc((bucketCap * 8) as usize);
    this.declTails = alloc((bucketCap * 8) as usize);
    unsafe { let heads = this.declHeads as usize*;
    let tails = this.declTails as usize*;
    let z = 0;
    while (z < bucketCap) {
      heads[z] = 0;
      tails[z] = 0;
      z += 1;
    } }
  }

  private insertDeclEntry(d: AstNode): void {
    if (d.nameLen <= 0 || d.namePtr == 0) return;
    let entry = NewExprDeclEntry { decl: d, next: null };
    let bucket = (fnv1a32NewExpr(d.namePtr, d.nameLen) as i32) & this.declBucketMask;
    unsafe { let heads = this.declHeads as usize*;
    let tails = this.declTails as usize*;
    let tailPtr = tails[bucket];
    if (tailPtr == 0) {
      heads[bucket] = entry as usize;
      tails[bucket] = entry as usize;
    } else {
      let tailEntry = tailPtr as NewExprDeclEntry;
      tailEntry.next = entry;
      tails[bucket] = entry as usize;
    } }
    this.declCount += 1;
  }

  private rebuildDeclIndex(bucketCap: i32): void {
    this.initDeclIndex(bucketCap);
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      this.insertDeclEntry(d);
      this.lastIndexedTail = d;
      cur = d.next;
    }
  }

  private syncDeclIndex(): void {
    if (this.declHeads == 0) {
      this.rebuildDeclIndex(NEW_EXPR_IDX_INIT_BUCKETS);
      return;
    }
    let last = this.lastIndexedTail;
    let cur = last.next if last != null else this.prog.firstChild;
    while (cur != null) {
      if (this.declCount * 4 >= this.declBucketCap * 3) {
        this.rebuildDeclIndex(this.declBucketCap * 2);
        return;
      }
      let d = cur;
      this.insertDeclEntry(d);
      this.lastIndexedTail = d;
      cur = d.next;
    }
  }

  private findDeclFast(kind1: i32, kind2: i32, namePtr: usize, nameLen: i32): AstNode? {
    if (nameLen <= 0 || namePtr == 0) {
      let cur = this.prog.firstChild;
      while (cur != null) {
        let d = cur;
        if ((d.kind == kind1 || d.kind == kind2) && d.left == null && bytesSliceEqual(d.namePtr, d.nameLen, namePtr, nameLen)) {
          return d;
        }
        cur = d.next;
      }
      return null;
    }
    this.syncDeclIndex();
    let bucket = (fnv1a32NewExpr(namePtr, nameLen) as i32) & this.declBucketMask;
    unsafe { let heads = this.declHeads as usize*;
    let entryPtr = heads[bucket];
    while (entryPtr != 0) {
      let entry = entryPtr as NewExprDeclEntry;
      let d = entry.decl;
      if ((d.kind == kind1 || d.kind == kind2) && d.left == null && d.nameLen == nameLen && bytesSliceEqual(d.namePtr, d.nameLen, namePtr, nameLen)) {
        return d;
      }
      let nxt = entry.next;
      entryPtr = (nxt as usize) if nxt != null else 0;
    } }
    return null;
  }

  private findHoistedArrayElemLet(namePtr: usize, nameLen: i32): AstNode? {
    if (nameLen < 6 || !bytesSliceEqual(namePtr, 5, "_ael_" as usize, 5)) return null;
    let cur = this.blockStack;
    while (cur != null) {
      let s = cur.blk.firstChild;
      while (s != null) {
        if (
          s.kind == NodeKind.Let &&
          s.typeNode == null &&
          s.right != null &&
          bytesSliceEqual(s.namePtr, s.nameLen, namePtr, nameLen)
        ) {
          return s;
        }
        s = s.next;
      }
      cur = cur.prev;
    }
    return null;
  }

  private lowerElemOrHoisted(curFn: AstNode?, el: AstNode, elemTy: AstNode, depth: i32): void {
    if (el.kind == NodeKind.Ident) {
      let letStmt = this.findHoistedArrayElemLet(el.namePtr, el.nameLen);
      let lr = letStmt.right if letStmt != null else null;
      if (lr != null) {
        this.tryLowerCollectionLit(curFn, lr, elemTy, depth + 1);
        coerceStrIfStringView(lr, elemTy);
        return;
      }
    }
    this.tryLowerCollectionLit(curFn, el, elemTy, depth + 1);
    coerceStrIfStringView(el, elemTy);
  }

  private collectBaseClasses(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let baseTy = d.right;
      if (d.kind == NodeKind.Class && baseTy != null) {
        if (baseTy.kind == NodeKind.TypeNamed && baseTy.nameLen > 0) {
          this.baseClasses = BaseClassEntry {
            subName: d.nameView(),
            baseName: baseTy.nameView(),
            next: this.baseClasses,
          };
        }
      }
      cur = d.next;
    }
  }

  private findBaseClass(subName: String): String {
    let cur = this.baseClasses;
    while (cur != null) {
      let e = cur;
      if (e.subName.equals(subName)) return e.baseName;
      cur = e.next;
    }
    return String.new(0, 0);
  }

  private resolveBaseCtorForFn(fnNode: AstNode): String {
    let ctorSuffix: String = "_constructor";
    let fnName = fnNode.nameView();
    if (fnName.len <= ctorSuffix.len || !fnName.endsWith(ctorSuffix)) {
      return String.new(0, 0);
    }
    let subName = fnName.slice(0, fnName.len - ctorSuffix.len);
    let baseName = this.findBaseClass(subName);
    if (baseName.len <= 0) return String.new(0, 0);
    let immediateCtor = joinName(baseName, ctorSuffix);
    let walkName = baseName;
    let depth = 0;
    while (walkName.len > 0 && depth < 16) {
      let candCtor = joinName(walkName, ctorSuffix);
      if (this.findDeclFast(NodeKind.Fn, NodeKind.Fn, candCtor.data as usize, candCtor.len as i32) != null) {
        return candCtor;
      }
      walkName = this.findBaseClass(walkName);
      depth += 1;
    }
    return immediateCtor;
  }

  private rewriteSuperCall(n: AstNode): void {
    let callee = n.left;
    if (this.curBaseCtor.len <= 0 || callee == null) return;
    if (callee.kind != NodeKind.Ident || callee.nameView() != "super") return;
    n.left = makeIdentView(this.curBaseCtor, callee.line, callee.col);
    let thisArg = makeIdent("this" as usize, 4, n.line, n.col);
    thisArg.next = n.firstChild;
    n.firstChild = thisArg;
  }

  private freshTmpName(): String {
    let idx = this.counter;
    this.counter += 1;
    let prefix: String = "__new";
    return freshIndexedName(prefix, idx);
  }

  private makeDefaultAllocCall(n: AstNode, szCall: AstNode): AstNode {
    let line = n.line;
    let col = n.col;
    if (this.findDeclFast(NodeKind.Fn, NodeKind.Fn, "DefaultAllocator_allocate" as usize, 25) != null) {
      let ac = makeCall(makeIdent("DefaultAllocator_allocate" as usize, 25, line, col), line, col);
      appendChild(ac, szCall);
      return ac;
    }
    let target = getPkgTarget();
    let isFreestanding = target == "freestanding" || target == "kernel";
    if (isFreestanding) {
      let errMsg: String = "plain 'new' is disabled on freestanding/kernel targets; use 'new<Allocator> Type(...)'";
      diagErrorAtFileIdSpan(
        n.fileId,
        line,
        col,
        n.getEndLine(),
        n.getEndCol(),
        errMsg
      );
    }
    let ac = makeCall(makeIdent("alloc" as usize, 5, line, col), line, col);
    appendChild(ac, szCall);
    return ac;
  }

  private hasDefaultAllocFn(): bool {
    if (this.findDeclFast(NodeKind.Fn, NodeKind.Fn, "DefaultAllocator_allocate" as usize, 25) != null) {
      return true;
    }
    return this.findDeclFast(NodeKind.Fn, NodeKind.Fn, "alloc" as usize, 5) != null;
  }

  private findFieldTypeNode(decl: AstNode, namePtr: usize, nameLen: i32): AstNode? {
    let c = decl.firstChild;
    while (c != null) {
      if (c.kind == NodeKind.Field && c.typeNode != null && bytesSliceEqual(c.namePtr, c.nameLen, namePtr, nameLen)) {
        return c.typeNode;
      }
      c = c.next;
    }
    return null;
  }

  private emitNewCollectionIntoBlock(blk: AstNode, typeName: String, initCap: i32, siteNode: AstNode): String {
    let line = siteNode.line;
    let col = siteNode.col;
    let szCall = makeCall(makeIdent("sizeof" as usize, 6, line, col), line, col);
    appendChild(szCall, makeIdentView(typeName, line, col));
    let allocCall = this.makeDefaultAllocCall(siteNode, szCall);
    let castNode = newNode(NodeKind.Cast, line, col);
    castNode.fileId = siteNode.fileId;
    castNode.left = allocCall;
    castNode.typeNode = makeTypeView(typeName, line, col);

    let tmp = this.freshTmpName();
    let letNode = makeLetView(tmp, castNode, line, col);
    letNode.fileId = siteNode.fileId;
    letNode.typeNode = makeTypeView(typeName, line, col);
    appendChild(blk, letNode);

    let ctorSuffix: String = "_constructor";
    let ctorName = joinName(typeName, ctorSuffix);
    if (this.findDeclFast(NodeKind.Fn, NodeKind.Fn, ctorName.data as usize, ctorName.len as i32) != null) {
      let ctorCall = makeCall(makeIdentView(ctorName, line, col), line, col);
      ctorCall.fileId = siteNode.fileId;
      appendChild(ctorCall, makeIdentView(tmp, line, col));
      appendChild(ctorCall, makeInt(initCap, line, col));
      let ctorStmt = newNode(NodeKind.ExprStmt, line, col);
      ctorStmt.fileId = siteNode.fileId;
      ctorStmt.left = ctorCall;
      appendChild(blk, ctorStmt);
    }
    return tmp;
  }

  private lowerArrayLitAsVector(
    curFn: AstNode?,
    n: AstNode,
    typeName: String,
    pushFnName: String,
    elemTy: AstNode,
    depth: i32
  ): void {
    let line = n.line;
    let col = n.col;
    let fileId = n.fileId;
    let firstElem = n.firstChild;
    let count = 0;
    let cntCur = firstElem;
    while (cntCur != null) {
      count += 1;
      cntCur = cntCur.next;
    }

    let blk = makeBlock(line, col);
    blk.fileId = fileId;
    let tmp = this.emitNewCollectionIntoBlock(blk, typeName, count, n);

    let el = firstElem;
    while (el != null) {
      let nextEl = el.next;
      el.next = null;
      this.lowerElemOrHoisted(curFn, el, elemTy, depth);
      let pushCall = makeCall(makeIdentView(pushFnName, el.line, el.col), el.line, el.col);
      pushCall.fileId = el.fileId;
      appendChild(pushCall, makeIdentView(tmp, el.line, el.col));
      appendChild(pushCall, el);
      let es = newNode(NodeKind.ExprStmt, el.line, el.col);
      es.fileId = el.fileId;
      es.left = pushCall;
      appendChild(blk, es);
      el = nextEl;
    }
    appendChild(blk, makeIdentView(tmp, line, col));

    n.kind = NodeKind.Block;
    n.op = 0;
    n.left = null;
    n.right = null;
    n.extra = null;
    n.typeNode = null;
    n.firstChild = blk.firstChild;
  }

  private lowerArrayLitAsSlice(
    curFn: AstNode?,
    n: AstNode,
    typeName: String,
    elemTy: AstNode,
    depth: i32
  ): void {
    let line = n.line;
    let col = n.col;
    let fileId = n.fileId;
    let firstElem = n.firstChild;
    let count = 0;
    let cntCur = firstElem;
    while (cntCur != null) {
      count += 1;
      cntCur = cntCur.next;
    }

    let ptrTy = makeType("ptr" as usize, 3, line, col);
    appendChild(ptrTy, cloneAstTree(elemTy, 0));

    if (count == 0) {
      let nullCast = newNode(NodeKind.Cast, line, col);
      nullCast.fileId = fileId;
      nullCast.left = newNode(NodeKind.Null, line, col);
      nullCast.typeNode = ptrTy;

      let pData = newNode(NodeKind.Prop, line, col);
      pData.fileId = fileId;
      pData.namePtr = "data" as usize;
      pData.nameLen = 4;
      pData.right = nullCast;

      let pLen = newNode(NodeKind.Prop, line, col);
      pLen.fileId = fileId;
      pLen.namePtr = "len" as usize;
      pLen.nameLen = 3;
      pLen.right = makeInt(0, line, col);

      n.kind = NodeKind.RecordLit;
      n.op = 0;
      n.left = makeIdentView(typeName, line, col);
      n.right = null;
      n.extra = null;
      n.typeNode = null;
      n.firstChild = null;
      appendChild(n, pData);
      appendChild(n, pLen);
      return;
    }

    if (this.hasDefaultAllocFn()) {
      let szExpr = makeSizeofTypeNode(elemTy, line, col);
      let byteLenExpr = szExpr;
      if (count != 1) {
        let mulN = newNode(NodeKind.Binary, line, col);
        mulN.fileId = fileId;
        mulN.op = TK_STAR;
        mulN.left = makeInt(count, line, col);
        mulN.right = szExpr;
        byteLenExpr = mulN;
      }
      let allocCall = this.makeDefaultAllocCall(n, byteLenExpr);
      let castNode = newNode(NodeKind.Cast, line, col);
      castNode.fileId = fileId;
      castNode.left = allocCall;
      castNode.typeNode = ptrTy;

      let tmp = this.freshTmpName();
      let letNode = makeLetView(tmp, castNode, line, col);
      letNode.fileId = fileId;
      letNode.typeNode = cloneAstTree(ptrTy, 0);

      let blk = makeBlock(line, col);
      blk.fileId = fileId;
      appendChild(blk, letNode);

      let el = firstElem;
      let idx = 0;
      while (el != null) {
        let nextEl = el.next;
        el.next = null;
        this.lowerElemOrHoisted(curFn, el, elemTy, depth);
        let idxNode = newNode(NodeKind.Index, el.line, el.col);
        idxNode.fileId = el.fileId;
        idxNode.left = makeIdentView(tmp, el.line, el.col);
        idxNode.right = makeInt(idx, el.line, el.col);
        let assignNode = newNode(NodeKind.Assign, el.line, el.col);
        assignNode.fileId = el.fileId;
        assignNode.op = TK_EQ;
        assignNode.left = idxNode;
        assignNode.right = el;
        let es = newNode(NodeKind.ExprStmt, el.line, el.col);
        es.fileId = el.fileId;
        es.left = assignNode;
        appendChild(blk, es);
        el = nextEl;
        idx += 1;
      }

      let pData = newNode(NodeKind.Prop, line, col);
      pData.fileId = fileId;
      pData.namePtr = "data" as usize;
      pData.nameLen = 4;
      pData.right = makeIdentView(tmp, line, col);

      let pLen = newNode(NodeKind.Prop, line, col);
      pLen.fileId = fileId;
      pLen.namePtr = "len" as usize;
      pLen.nameLen = 3;
      pLen.right = makeInt(count, line, col);

      let rec = newNode(NodeKind.RecordLit, line, col);
      rec.fileId = fileId;
      rec.left = makeIdentView(typeName, line, col);
      appendChild(rec, pData);
      appendChild(rec, pLen);
      appendChild(blk, rec);

      n.kind = NodeKind.Block;
      n.op = 0;
      n.left = null;
      n.right = null;
      n.extra = null;
      n.typeNode = null;
      n.firstChild = blk.firstChild;
      return;
    }

    // Standalone file without `alloc` imported: keep ArrayLit so emit uses its bump allocator fallback.
    let arrCopy = newNode(NodeKind.ArrayLit, line, col);
    arrCopy.fileId = fileId;
    let isNonI32Num = isNumericPrimTypeNode(elemTy) && elemTy.nameView() != "i32";
    let el = firstElem;
    while (el != null) {
      let nextEl = el.next;
      el.next = null;
      this.lowerElemOrHoisted(curFn, el, elemTy, depth);
      if (isNonI32Num && (el.kind == NodeKind.Int || el.kind == NodeKind.Float)) {
        let eCast = newNode(NodeKind.Cast, el.line, el.col);
        eCast.fileId = el.fileId;
        eCast.left = el;
        eCast.typeNode = cloneAstTree(elemTy, 0);
        appendChild(arrCopy, eCast);
      } else {
        appendChild(arrCopy, el);
      }
      el = nextEl;
    }
    let arrCast = newNode(NodeKind.Cast, line, col);
    arrCast.fileId = fileId;
    arrCast.left = arrCopy;
    arrCast.typeNode = ptrTy;

    let pData = newNode(NodeKind.Prop, line, col);
    pData.fileId = fileId;
    pData.namePtr = "data" as usize;
    pData.nameLen = 4;
    pData.right = arrCast;

    let pLen = newNode(NodeKind.Prop, line, col);
    pLen.fileId = fileId;
    pLen.namePtr = "len" as usize;
    pLen.nameLen = 3;
    pLen.right = makeInt(count, line, col);

    n.kind = NodeKind.RecordLit;
    n.op = 0;
    n.left = makeIdentView(typeName, line, col);
    n.right = null;
    n.extra = null;
    n.typeNode = null;
    n.firstChild = null;
    appendChild(n, pData);
    appendChild(n, pLen);
  }

  private lowerRecordLitAsHashMap(
    curFn: AstNode?,
    n: AstNode,
    typeName: String,
    putFnName: String,
    keyTy: AstNode,
    valTy: AstNode,
    depth: i32
  ): void {
    let line = n.line;
    let col = n.col;
    let fileId = n.fileId;
    let firstProp = n.firstChild;
    let count = 0;
    let cntCur = firstProp;
    while (cntCur != null) {
      count += 1;
      cntCur = cntCur.next;
    }
    let initCap = (count * 2) if count > 0 else 8;

    let blk = makeBlock(line, col);
    blk.fileId = fileId;
    let tmp = this.emitNewCollectionIntoBlock(blk, typeName, initCap, n);

    let prop = firstProp;
    while (prop != null) {
      let nextProp = prop.next;
      let val = prop.right;
      if (prop.kind == NodeKind.Prop && val != null) {
        let keyExpr: AstNode? = null;
        if (isStringViewTypeNode(keyTy)) {
          keyExpr = makeStringViewLit(keyTy.nameView(), prop.namePtr, prop.nameLen, prop.fileId, prop.line, prop.col);
        } else if (isU8PtrTypeNode(keyTy)) {
          let sNode = newNode(NodeKind.Str, prop.line, prop.col);
          sNode.fileId = prop.fileId;
          sNode.namePtr = prop.namePtr;
          sNode.nameLen = prop.nameLen;
          let ptrTy = makeType("ptr" as usize, 3, prop.line, prop.col);
          appendChild(ptrTy, makeType("u8" as usize, 2, prop.line, prop.col));
          let kCast = newNode(NodeKind.Cast, prop.line, prop.col);
          kCast.fileId = prop.fileId;
          kCast.left = sNode;
          kCast.typeNode = ptrTy;
          keyExpr = kCast;
        } else if (isIntPrimTypeNode(keyTy) && isValidIntKey(prop.namePtr, prop.nameLen)) {
          let kv = parseIntKey(prop.namePtr, prop.nameLen);
          let kn = newNode(NodeKind.Int, prop.line, prop.col);
          kn.fileId = prop.fileId;
          kn.intVal = kv as i32;
          kn.intVal64 = kv;
          if (keyTy.nameView() == "i32") {
            keyExpr = kn;
          } else {
            let kCast = newNode(NodeKind.Cast, prop.line, prop.col);
            kCast.fileId = prop.fileId;
            kCast.left = kn;
            kCast.typeNode = cloneAstTree(keyTy, 0);
            keyExpr = kCast;
          }
        } else {
          let errMsg: String = "map literal key is incompatible with target HashMap key type";
          diagErrorAtFileIdSpan(
            prop.fileId,
            prop.line,
            prop.col,
            prop.getEndLine(),
            prop.getEndCol(),
            errMsg
          );
          return;
        }

        val.next = null;
        this.tryLowerCollectionLit(curFn, val, valTy, depth + 1);
        coerceStrIfStringView(val, valTy);
        let putCall = makeCall(makeIdentView(putFnName, prop.line, prop.col), prop.line, prop.col);
        putCall.fileId = prop.fileId;
        appendChild(putCall, makeIdentView(tmp, prop.line, prop.col));
        appendChild(putCall, keyExpr);
        appendChild(putCall, val);
        let es = newNode(NodeKind.ExprStmt, prop.line, prop.col);
        es.fileId = prop.fileId;
        es.left = putCall;
        appendChild(blk, es);
      }
      prop = nextProp;
    }
    appendChild(blk, makeIdentView(tmp, line, col));

    n.kind = NodeKind.Block;
    n.op = 0;
    n.left = null;
    n.right = null;
    n.extra = null;
    n.typeNode = null;
    n.firstChild = blk.firstChild;
  }

  private tryLowerCollectionLit(curFn: AstNode?, expr: AstNode?, expectedRaw: AstNode?, depth: i32): void {
    if (expr == null || expectedRaw == null || depth > 64) {
      return;
    }
    if (expr.kind != NodeKind.ArrayLit && expr.kind != NodeKind.RecordLit && expr.kind != NodeKind.Ternary) {
      return;
    }
    let expected = unwrapOptType(expectedRaw);
    if (!isTypeOrIdentNode(expected) || expected == null || expected.nameLen <= 0) {
      return;
    }

    if (expr.kind == NodeKind.Ternary) {
      this.tryLowerCollectionLit(curFn, expr.right, expectedRaw, depth + 1);
      this.tryLowerCollectionLit(curFn, expr.extra, expectedRaw, depth + 1);
      return;
    }

    let typeName = resolveTypeNameFromNode(expected);
    let stripped = stripModPrefixView(typeName);
    if (expr.kind == NodeKind.ArrayLit && expr.op == 0 && !hasSpreadChild(expr)) {
      let vecPrefix: String = "Vector__";
      if (stripped.startsWith(vecPrefix)) {
        let pushSuffix: String = "_push";
        let pushName = joinName(typeName, pushSuffix);
        let pushFn = this.findDeclFast(NodeKind.Fn, NodeKind.Fn, pushName.data as usize, pushName.len as i32);
        if (pushFn == null && !stripped.equals(typeName)) {
          pushName = joinName(stripped, pushSuffix);
          pushFn = this.findDeclFast(NodeKind.Fn, NodeKind.Fn, pushName.data as usize, pushName.len as i32);
          if (pushFn != null) typeName = stripped;
        }
        if (pushFn != null) {
          let p0 = pushFn.firstChild;
          let p1 = p0.next if p0 != null else null;
          let elemTy = p1.typeNode if p1 != null else null;
          if (elemTy != null) {
            this.lowerArrayLitAsVector(curFn, expr, typeName, pushName, elemTy, depth);
          }
        }
        return;
      }
      let slicePrefix: String = "Slice__";
      if (stripped.startsWith(slicePrefix)) {
        let slDecl = this.findDeclFast(NodeKind.Struct, NodeKind.Struct, typeName.data as usize, typeName.len as i32);
        if (slDecl != null) {
          let dataTy = this.findFieldTypeNode(slDecl, "data" as usize, 4);
          let elemTy = dataTy.firstChild if (dataTy != null && dataTy.firstChild != null) else null;
          if (elemTy != null) {
            this.lowerArrayLitAsSlice(curFn, expr, typeName, elemTy, depth);
          }
        }
        return;
      }
      return;
    }

    if (expr.kind == NodeKind.RecordLit && expr.left == null && expr.extra == null && allPropChildren(expr)) {
      let mapPrefix: String = "HashMap__";
      if (stripped.startsWith(mapPrefix)) {
        let putSuffix: String = "_put";
        let insertName = joinName(typeName, putSuffix);
        let insertFn = this.findDeclFast(NodeKind.Fn, NodeKind.Fn, insertName.data as usize, insertName.len as i32);
        if (insertFn == null) {
          let setSuffix: String = "_set";
          insertName = joinName(typeName, setSuffix);
          insertFn = this.findDeclFast(NodeKind.Fn, NodeKind.Fn, insertName.data as usize, insertName.len as i32);
        }
        if (insertFn != null) {
          let p0 = insertFn.firstChild;
          let p1 = p0.next if p0 != null else null;
          let p2 = p1.next if p1 != null else null;
          let keyTy = p1.typeNode if p1 != null else null;
          let valTy = p2.typeNode if p2 != null else null;
          if (keyTy != null && valTy != null) {
            this.lowerRecordLitAsHashMap(curFn, expr, typeName, insertName, keyTy, valTy, depth);
          }
        }
      }
    }
  }

  private lowerExpectedChildren(curFn: AstNode?, n: AstNode, depth: i32): void {
    switch (n.kind) {
      case NodeKind.Let:
      case NodeKind.GlobalLet:
        if (n.typeNode != null && n.right != null) {
          this.tryLowerCollectionLit(curFn, n.right, n.typeNode, depth + 1);
        }
        break;
      case NodeKind.Return:
        if (n.left != null && curFn != null && curFn.extra != null) {
          this.tryLowerCollectionLit(curFn, n.left, curFn.extra, depth + 1);
        }
        break;
      case NodeKind.Assign:
        let lhs = n.left;
        let rhs = n.right;
        if (lhs != null && rhs != null && (rhs.kind == NodeKind.ArrayLit || rhs.kind == NodeKind.RecordLit || rhs.kind == NodeKind.Ternary)) {
          let lhsTy = inferExprTypeNodeRef(this.prog, curFn, lhs, 0);
          if (lhsTy != null) this.tryLowerCollectionLit(curFn, rhs, lhsTy, depth + 1);
        }
        break;
      case NodeKind.Call:
        let callee = n.left;
        if (callee != null && callee.kind == NodeKind.Ident) {
          let fnDecl = this.findDeclFast(NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
          if (fnDecl != null) {
            let arg = n.firstChild;
            let param = fnDecl.firstChild;
            while (arg != null && param != null) {
              if (param.typeNode != null) {
                this.tryLowerCollectionLit(curFn, arg, param.typeNode, depth + 1);
              }
              arg = arg.next;
              param = param.next;
            }
          }
        }
        break;
      case NodeKind.NewExpr:
        let ty = n.typeNode;
        if (ty != null && ty.nameLen > 0) {
          let ctorSuffix: String = "_constructor";
          let ctorName = n.extView() if n.extLen > 0 else joinName(ty.nameView(), ctorSuffix);
          let ctorFn = this.findDeclFast(NodeKind.Fn, NodeKind.Fn, ctorName.data as usize, ctorName.len as i32);
          if (ctorFn != null) {
            let arg = n.firstChild;
            let param = ctorFn.firstChild;
            if (param != null) param = param.next; // skip `this`
            while (arg != null && param != null) {
              if (param.typeNode != null) {
                this.tryLowerCollectionLit(curFn, arg, param.typeNode, depth + 1);
              }
              arg = arg.next;
              param = param.next;
            }
          }
        }
        break;
      case NodeKind.RecordLit:
        let rid = n.left;
        if (rid != null && rid.kind == NodeKind.Ident) {
          let sd = this.findDeclFast(NodeKind.Struct, NodeKind.Class, rid.namePtr, rid.nameLen);
          if (sd != null) {
            let prop = n.firstChild;
            while (prop != null) {
              if (prop.kind == NodeKind.Prop && prop.right != null) {
                let fTy = this.findFieldTypeNode(sd, prop.namePtr, prop.nameLen);
                if (fTy != null) this.tryLowerCollectionLit(curFn, prop.right, fTy, depth + 1);
              }
              prop = prop.next;
            }
          }
        }
        break;
      default:
        break;
    }
  }

  private lowerNewNode(n: AstNode): void {
    let ty = n.typeNode;
    if (ty == null) return;
    let line = n.line;
    let col = n.col;
    let clsDecl = this.findDeclFast(NodeKind.Struct, NodeKind.Class, ty.namePtr, ty.nameLen);
    if (clsDecl != null && (clsDecl.op & DECL_FLAG_ABSTRACT) != 0) {
      diagErrorAtFileId(n.fileId, line, col, "cannot instantiate abstract class");
    }

    let szCall = makeCall(makeIdent("sizeof" as usize, 6, line, col), line, col);
    appendChild(szCall, makeIdentView(ty.nameView(), line, col));

    let allocCall: AstNode? = null;
    let allocTy = n.extra;
    let inferredTier = n.op;
    let byteBufPoolArg = 0;
    let useNativeGcAlloc = allocTy == null && isNativeGcManagedClass(clsDecl);
    let initExpr: AstNode? = null;
    if (useNativeGcAlloc) {
      let recLit = newNode(NodeKind.RecordLit, line, col);
      recLit.left = makeIdentView(ty.nameView(), line, col);
      initExpr = recLit;
    } else {
    if (allocTy != null) {
      let allocSuffix: String = "_allocate";
      let allocFn = joinName(allocTy.nameView(), allocSuffix);
      allocCall = makeCall(makeIdentView(allocFn, line, col), line, col);
      appendChild(allocCall, szCall);
    } else {
      switch (inferredTier) {
        case ALLOC_TIER_STACK:
        case ALLOC_TIER_STACK_BUF_A:
        case ALLOC_TIER_STACK_BUF_B: {
          allocCall = makeCall(makeIdent("__stackAlloc" as usize, 12, line, col), line, col);
          appendChild(allocCall, szCall);
          if (inferredTier == ALLOC_TIER_STACK_BUF_A) byteBufPoolArg = 1;
          else if (inferredTier == ALLOC_TIER_STACK_BUF_B) byteBufPoolArg = 2;
          break;
        }
        case ALLOC_TIER_SCRATCH: {
          allocCall = makeCall(makeIdent("scratchAllocPool" as usize, 16, line, col), line, col);
          appendChild(allocCall, makeInt(0, line, col));
          appendChild(allocCall, szCall);
          break;
        }
        case ALLOC_TIER_SCRATCH_B: {
          allocCall = makeCall(makeIdent("scratchAllocPool" as usize, 16, line, col), line, col);
          appendChild(allocCall, makeInt(1, line, col));
          appendChild(allocCall, szCall);
          break;
        }
        case ALLOC_TIER_HEAP: {
          allocCall = makeCall(makeIdent("Heap_allocate" as usize, 13, line, col), line, col);
          appendChild(allocCall, szCall);
          break;
        }
        case ALLOC_TIER_RC: {
          allocCall = makeCall(makeIdent("rcAlloc" as usize, 7, line, col), line, col);
          appendChild(allocCall, szCall);
          break;
        }
        case ALLOC_TIER_REGION: {
          allocCall = makeCall(makeIdent("regionAlloc" as usize, 11, line, col), line, col);
          appendChild(allocCall, szCall);
          break;
        }
        default: {
          allocCall = this.makeDefaultAllocCall(n, szCall);
        }
      }
    }

    let castNode = newNode(NodeKind.Cast, line, col);
    castNode.left = allocCall;
    castNode.typeNode = makeTypeView(ty.nameView(), line, col);
    initExpr = castNode;
    }

    // Record-literal `new<Allocator> Type { field: val, ... }` initializer:
    // allocate via the chosen allocator/tier, assign each field, and yield the instance.
    if (n.intVal == 1 || (n.firstChild != null && n.firstChild.kind == NodeKind.Prop)) {
      let tmp = this.freshTmpName();
      let letNode = makeLetView(tmp, initExpr, line, col);
      letNode.typeNode = makeTypeView(ty.nameView(), line, col);

      let propsHead = n.firstChild;
      n.kind = NodeKind.Block;
      n.op = 0;
      n.intVal = 0;
      n.left = null;
      n.right = null;
      n.extra = null;
      n.typeNode = null;
      n.firstChild = null;
      appendChild(n, letNode);

      let prop = propsHead;
      while (prop != null) {
        let nextProp = prop.next;
        prop.next = null;
        if (prop.kind == NodeKind.Prop && prop.right != null) {
          let mem = newNode(NodeKind.Member, prop.line, prop.col);
          mem.left = makeIdentView(tmp, prop.line, prop.col);
          mem.namePtr = prop.namePtr;
          mem.nameLen = prop.nameLen;
          let assign = newNode(NodeKind.Assign, prop.line, prop.col);
          assign.op = TK_EQ;
          assign.left = mem;
          assign.right = prop.right;
          let stmt = newNode(NodeKind.ExprStmt, prop.line, prop.col);
          stmt.left = assign;
          appendChild(n, stmt);
        }
        prop = nextProp;
      }
      let invSuffix: String = "___invariant";
      let invName = joinName(ty.nameView(), invSuffix);
      if (this.findDeclFast(NodeKind.Fn, NodeKind.Fn, invName.data as usize, invName.len as i32) != null) {
        let invCall = makeCall(makeIdentView(invName, line, col), line, col);
        appendChild(invCall, makeIdentView(tmp, line, col));
        let invStmt = newNode(NodeKind.ExprStmt, line, col);
        invStmt.left = invCall;
        appendChild(n, invStmt);
      }
      appendChild(n, makeIdentView(tmp, line, col));
      return;
    }

    let ctorSuffix: String = "_constructor";
    let ctorName = n.extView() if n.extLen > 0 else joinName(ty.nameView(), ctorSuffix);
    let ctorFn = this.findDeclFast(NodeKind.Fn, NodeKind.Fn, ctorName.data as usize, ctorName.len as i32);

    if (ctorFn == null) {
      if (n.firstChild != null) {
        let b = new ByteBuffer(128);
        b.writeString("class '" as u8*);
        unsafe { b.writeBytes(ty.namePtr as u8*, ty.nameLen); }
        b.writeString("' has no constructor, cannot pass arguments to 'new'" as u8*);
        diagErrorAtFileIdSpan(n.fileId, line, col, n.getEndLine(), n.getEndCol(), b.toView());
      }
      if (useNativeGcAlloc) {
        n.kind = NodeKind.RecordLit;
        n.op = 0;
        n.left = makeIdentView(ty.nameView(), line, col);
        n.right = null;
        n.extra = null;
        n.firstChild = null;
        n.typeNode = null;
        return;
      }
      n.kind = NodeKind.Cast;
      n.op = 0;
      n.left = allocCall;
      n.right = null;
      n.extra = null;
      n.firstChild = null;
      n.typeNode = makeTypeView(ty.nameView(), line, col);
      return;
    }

    let tmp = this.freshTmpName();
    let letNode = makeLetView(tmp, initExpr, line, col);
    letNode.typeNode = makeTypeView(ty.nameView(), line, col);

    let ctorCall = makeCall(makeIdentView(ctorName, line, col), line, col);
    if (byteBufPoolArg > 0) {
      let initPoolName: String = "ByteBuffer_initWithPool";
      if (this.findDeclFast(NodeKind.Fn, NodeKind.Fn, initPoolName.data as usize, initPoolName.len as i32) != null) {
        ctorCall = makeCall(makeIdentView(initPoolName, line, col), line, col);
      } else {
        byteBufPoolArg = 0;
      }
    }
    appendChild(ctorCall, makeIdentView(tmp, line, col));
    let arg = n.firstChild;
    while (arg != null) {
      let nextArg = arg.next;
      arg.next = null;
      appendChild(ctorCall, arg);
      arg = nextArg;
    }
    if (byteBufPoolArg > 0) {
      appendChild(ctorCall, makeInt(byteBufPoolArg, line, col));
    }
    let ctorStmt = newNode(NodeKind.ExprStmt, line, col);
    ctorStmt.left = ctorCall;

    let resExpr = makeIdentView(tmp, line, col);

    n.kind = NodeKind.Block;
    n.op = 0;
    n.left = null;
    n.right = null;
    n.extra = null;
    n.typeNode = null;
    n.firstChild = null;
    appendChild(n, letNode);
    appendChild(n, ctorStmt);
    appendChild(n, resExpr);
  }

  private lowerDeleteNode(curFn: AstNode?, n: AstNode): void {
    let objExpr = n.left;
    if (objExpr == null) return;
    let line = n.line;
    let col = n.col;
    let allocTy = n.extra;
    let objTy = inferExprTypeNodeRef(this.prog, curFn, objExpr, 0);

    let tmp = this.freshTmpName();
    let letNode = makeLetView(tmp, objExpr, line, col);
    let ptrTmp = this.freshTmpName();
    let ptrCastInit = newNode(NodeKind.Cast, line, col);
    ptrCastInit.left = makeIdentView(tmp, line, col);
    ptrCastInit.typeNode = makeType("usize" as usize, 5, line, col);
    let letPtrNode = makeLetView(ptrTmp, ptrCastInit, line, col);

    n.kind = NodeKind.Block;
    n.op = 1;
    n.left = null;
    n.right = null;
    n.extra = null;
    n.typeNode = null;
    n.firstChild = null;
    appendChild(n, letNode);
    if (allocTy != null && allocTy.kind == NodeKind.TypeNamed) {
      appendChild(n, letPtrNode);
    }

    if (objTy != null && objTy.kind == NodeKind.TypeNamed) {
      let isOpt = objTy.nameView() == "opt" && objTy.firstChild != null;
      let innerTy: AstNode? = objTy.firstChild if isOpt else objTy;
      if (innerTy != null && innerTy.kind == NodeKind.TypeNamed && innerTy.firstChild == null) {
        let dtorName = findTypeCleanupFn(this.prog, innerTy.nameView());
        if (dtorName.len > 0) {
          let dtorCall = makeCall(makeIdentView(dtorName, line, col), line, col);
          if (isOpt) {
            let castObj = newNode(NodeKind.Cast, line, col);
            castObj.left = makeIdentView(tmp, line, col);
            castObj.typeNode = makeTypeView(innerTy.nameView(), line, col);
            appendChild(dtorCall, castObj);
            let ds = newNode(NodeKind.ExprStmt, line, col);
            ds.left = dtorCall;
            let thenBlk = makeBlock(line, col);
            appendChild(thenBlk, ds);
            let nonNull = newNode(NodeKind.Binary, line, col);
            nonNull.op = TK_NEQ;
            nonNull.left = makeIdentView(tmp, line, col);
            nonNull.right = newNode(NodeKind.Null, line, col);
            let guardIf = newNode(NodeKind.If, line, col);
            guardIf.left = nonNull;
            guardIf.right = thenBlk;
            appendChild(n, guardIf);
          } else {
            appendChild(dtorCall, makeIdentView(tmp, line, col));
            let ds = newNode(NodeKind.ExprStmt, line, col);
            ds.left = dtorCall;
            appendChild(n, ds);
          }
        }
      }
    }

    if (allocTy != null && allocTy.kind == NodeKind.TypeNamed) {
      let at = allocTy;
      let deallocSuffix: String = "_deallocate";
      let deallocName = joinName(at.nameView(), deallocSuffix);
      let deallocCall = makeCall(makeIdentView(deallocName, line, col), line, col);
      appendChild(deallocCall, makeIdentView(ptrTmp, line, col));
      let es = newNode(NodeKind.ExprStmt, line, col);
      es.left = deallocCall;
      appendChild(n, es);
    }
  }

  private walkNode(curFn: AstNode?, node: AstNode?, depth: i32): void {
    let p = node;
    while (p != null && depth < 200) {
      if (p == null) break;
      let n = p;
      let pushedBlock = false;
      if (n.kind == NodeKind.Block) {
        this.blockStack = BlockStackEntry { blk: n, prev: this.blockStack };
        pushedBlock = true;
      }
      this.lowerExpectedChildren(curFn, n, depth);
      let l = n.left;
      if (l != null) this.walkNode(curFn, l, depth + 1);
      let r = n.right;
      if (r != null) this.walkNode(curFn, r, depth + 1);
      let fc = n.firstChild;
      if (fc != null) this.walkNode(curFn, fc, depth + 1);
      let ex = n.extra;
      if (ex != null && (n.kind == NodeKind.If || n.kind == NodeKind.For || n.kind == NodeKind.Ternary)) {
        this.walkNode(curFn, ex, depth + 1);
      }
      switch (n.kind) {
        case NodeKind.NewExpr:
          this.lowerNewNode(n);
          break;
        case NodeKind.DeleteStmt:
          this.lowerDeleteNode(curFn, n);
          break;
        case NodeKind.Call:
          this.rewriteSuperCall(n);
          break;
        default:
          break;
      }
      if (pushedBlock && this.blockStack != null) {
        this.blockStack = this.blockStack.prev;
      }
      p = n.next;
    }
  }

  public run(): void {
    this.rebuildDeclIndex(NEW_EXPR_IDX_INIT_BUCKETS);
    this.collectBaseClasses();
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let body = d.right;
      if (body != null) {
        switch (d.kind) {
          case NodeKind.Fn:
            this.curBaseCtor = this.resolveBaseCtorForFn(d);
            this.walkNode(d, body, 0);
            break;
          case NodeKind.GlobalLet:
            this.curBaseCtor = String.new(0, 0);
            if (d.typeNode != null) this.tryLowerCollectionLit(null, body, d.typeNode, 0);
            this.walkNode(null, body, 0);
            break;
          default:
            break;
        }
      }
      cur = d.next;
    }
  }
}

export function lowerNewExprs(prog: AstNode): void {
  let pass = new NewExprPass(prog);
  pass.run();
}
