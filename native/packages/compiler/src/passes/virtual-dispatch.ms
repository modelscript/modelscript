// SPDX-License-Identifier: AGPL-3.0-or-later
// Closed-world virtual method dispatch for single-inheritance class hierarchies.
//
// Runs after `lowerNewExprs` and before `lowerThrows` / `lowerInterfaceValues`:
//   * Prepends a hidden `__vtag: i32` field (at offset 0) to every polymorphic root class.
//   * Assigns a unique positive integer tag to each class in each polymorphic hierarchy.
//   * Stamps `obj.__vtag = tag(C)` right after allocation for every `new C(...)` and `C { ... }`.
//   * Emits closed-world dispatcher functions `B__vdispatch_m(this: B, ...)` for every class `B`
//     and method `m` overridden in at least one proper descendant of `B`.
//   * Rewrites virtual method calls `recv.m(args...)` (and `Owner_m(recv, args...)`) outside
//     `*__vdispatch_*` functions to `B__vdispatch_m(recv, args...)` based on `recv`'s static type.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileId } from "../diag";
import { TK_AMP, TK_ANDAND, TK_EQ, TK_EQEQ, TK_NEQ, TK_OROR } from "../parse/tokens";
import {
  AstNode,
  DECL_FLAG_MDISPATCH,
  DECL_FLAG_OVERLOAD,
  DECL_FLAG_PRIVATE,
  DECL_FLAG_PROTECTED,
  DECL_FLAG_STATIC,
  NodeKind,
  appendChild,
  makeBlock,
  makeCall,
  makeField,
  makeIdent,
  makeIdentView,
  makeInt,
  makeLetView,
  makeMember,
  makeParam,
  makeProp,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";
import {
  MAX_AST_VISIT_DEPTH,
  nodeHasExprExtraChild,
  nodeHasExprLeftChild,
  nodeHasExprRightChild,
  nodeHasFirstChildList,
} from "../ir/visit";
import { findConcreteDecl, inferExprTypeNodeRef } from "./monomorph";

class MethodEntry {
  mName: String;
  fn: AstNode;
  owner: ClassInfo;
  next: MethodEntry?;
}

class ClassInfo {
  decl: AstNode;
  name: String;
  parent: ClassInfo?;
  root: ClassInfo?;
  tag: i32;
  isPoly: i32;
  methods: MethodEntry?;
  next: ClassInfo?;
  hashNext: ClassInfo?;
}

const VD_CLASS_BUCKETS: i32 = 512;
const VD_CLASS_MASK: i32 = 511;

function fnv1aVd(ptr: usize, len: i32): i32 {
  let h: u32 = 2166136261 as u32;
  let i = 0;
  unsafe {
    let b = ptr as u8*;
    while (i < len) {
      h = (h ^ (b[i] as u32)) * (16777619 as u32);
      i += 1;
    }
  }
  return (h as i32) & VD_CLASS_MASK;
}

class DispatchEntry {
  cls: ClassInfo;
  mName: String;
  baseFn: AstNode;
  dispatchName: String;
  dispatchFn: AstNode;
  next: DispatchEntry?;
}

class LocalTypeEntry {
  name: String;
  ty: AstNode?;
  concreteCls: ClassInfo?;
  depth: i32;
  next: LocalTypeEntry?;
}

class SavedLocalCls {
  entry: LocalTypeEntry;
  concreteCls: ClassInfo?;
  next: SavedLocalCls?;
}

class SuperCallEntry {
  call: AstNode;
  next: SuperCallEntry?;
}

function join2(a: String, b: String): String {
  let buf = new ByteBuffer(a.len + b.len + 1);
  buf.writeView(a);
  buf.writeView(b);
  return buf.toView();
}

function join3(a: String, mid: String, b: String): String {
  let buf = new ByteBuffer(a.len + mid.len + b.len + 1);
  buf.writeView(a);
  buf.writeView(mid);
  buf.writeView(b);
  return buf.toView();
}

function cloneTypeNode(ty: AstNode?): AstNode? {
  if (ty == null) return null;
  let c = makeTypeView(ty.nameView(), ty.line, ty.col);
  c.op = ty.op;
  c.extPtr = ty.extPtr;
  c.extLen = ty.extLen;
  let ch = ty.firstChild;
  while (ch != null) {
    appendChild(c, cloneTypeNode(ch));
    ch = ch.next;
  }
  let r = ty.right;
  if (r != null) c.right = cloneTypeNode(r);
  return c;
}

function isReceiverParam(p: AstNode): bool {
  return p.hasName(String.fromCString("this" as usize)) || p.hasName(String.fromCString("self" as usize));
}

function isExcludedMethodName(mName: String): bool {
  if (mName.len <= 0) return true;
  if (mName.equals(String.fromCString("constructor" as usize))) return true;
  if (mName.equals(String.fromCString("destructor" as usize))) return true;
  if (mName.equals(String.fromCString("new" as usize))) return true;
  if (mName.startsWith(String.fromCString("__" as usize))) return true;
  return false;
}

function hasFieldOrProp(decl: AstNode, name: String): bool {
  let ch = decl.firstChild;
  while (ch != null) {
    if ((ch.kind == NodeKind.Field || ch.kind == NodeKind.Prop) && ch.hasName(name)) return true;
    ch = ch.next;
  }
  return false;
}

function isAllocCallNode(n: AstNode?): bool {
  if (n == null || n.kind != NodeKind.Call) return false;
  let callee = n.left;
  if (callee == null || callee.kind != NodeKind.Ident) return false;
  let cname = callee.nameView();
  let isAllocName =
    cname.equals(String.fromCString("alloc" as usize)) ||
    cname.equals(String.fromCString("allocUninit" as usize)) ||
    cname.equals(String.fromCString("__stackAlloc" as usize)) ||
    cname.equals(String.fromCString("scratchAlloc" as usize)) ||
    cname.equals(String.fromCString("scratchAllocPool" as usize)) ||
    cname.equals(String.fromCString("scratchAllocPoolUninit" as usize)) ||
    cname.equals(String.fromCString("rcAlloc" as usize)) ||
    cname.equals(String.fromCString("rcAllocDtor" as usize)) ||
    cname.equals(String.fromCString("Heap_allocate" as usize)) ||
    cname.equals(String.fromCString("DefaultAllocator_allocate" as usize)) ||
    cname.endsWith(String.fromCString("_allocate" as usize));
  if (!isAllocName) return false;
  let arg: AstNode? = n.firstChild;
  while (arg != null) {
    let ac = arg.left;
    if (arg.kind == NodeKind.Call && ac != null && ac.kind == NodeKind.Ident && ac.hasName(String.fromCString("sizeof" as usize))) {
      return true;
    }
    arg = arg.next;
  }
  return false;
}

class VirtualDispatchPass {
  private prog: AstNode;
  private classes: ClassInfo?;
  private dispatchers: DispatchEntry?;
  private locals: LocalTypeEntry?;
  private freeLocals: LocalTypeEntry?;
  private freeSaved: SavedLocalCls?;
  private scopeDepth: i32;
  private vtCounter: i32;
  private isCounter: i32;
  private dcCounter: i32;
  private superCalls: SuperCallEntry?;
  private anyPoly: i32;
  private hasSuperCalls: i32;
  private hasSafeCasts: i32;
  private devirtCount: i32;
  private classBuckets: usize;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.classes = null;
    this.dispatchers = null;
    this.locals = null;
    this.freeLocals = null;
    this.freeSaved = null;
    this.scopeDepth = 0;
    this.vtCounter = 0;
    this.isCounter = 0;
    this.dcCounter = 0;
    this.superCalls = null;
    this.anyPoly = 0;
    this.hasSuperCalls = 0;
    this.hasSafeCasts = 0;
    this.devirtCount = 0;
    this.classBuckets = 0;
  }

  private freshPrefixedName(prefix: u8*, idx: i32): String {
    let b = new ByteBuffer(20);
    b.writeString(prefix);
    b.writeDecimalI32(idx);
    return b.toView();
  }

  private freshVtName(): String {
    let name = this.freshPrefixedName("__vt" as u8*, this.vtCounter);
    this.vtCounter += 1;
    return name;
  }

  private freshIsName(): String {
    let name = this.freshPrefixedName("__is" as u8*, this.isCounter);
    this.isCounter += 1;
    return name;
  }

  private freshDcName(): String {
    let name = this.freshPrefixedName("__dc" as u8*, this.dcCounter);
    this.dcCounter += 1;
    return name;
  }

  private recordSuperCall(call: AstNode): void {
    this.superCalls = SuperCallEntry { call: call, next: this.superCalls };
  }

  private isRewrittenSuperCall(call: AstNode): bool {
    let cur = this.superCalls;
    while (cur != null) {
      if (cur.call == call) return true;
      cur = cur.next;
    }
    return false;
  }

  private findClassPtr(ptr: usize, len: i32): ClassInfo? {
    if (len <= 0 || ptr == 0) return null;
    if (this.classBuckets != 0) {
      let slot = fnv1aVd(ptr, len);
      let cur: ClassInfo? = null;
      unsafe {
        let p = (this.classBuckets as usize*)[slot];
        if (p != 0) cur = p as ClassInfo;
      }
      while (cur != null) {
        let cn = cur.decl;
        if (cn.nameLen == len && bytesSliceEqual(cn.namePtr, len, ptr, len)) return cur;
        cur = cur.hashNext;
      }
      return null;
    }
    let cur = this.classes;
    while (cur != null) {
      let cn = cur.decl;
      if (cn.nameLen == len && bytesSliceEqual(cn.namePtr, len, ptr, len)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private findClass(name: String): ClassInfo? {
    return this.findClassPtr(name.data as usize, name.len as i32);
  }

  private isSubclassOf(sub: ClassInfo, anc: ClassInfo): bool {
    let cur: ClassInfo? = sub;
    let steps = 0;
    while (cur != null && steps < 32) {
      if (cur == anc) return true;
      cur = cur.parent;
      steps += 1;
    }
    return false;
  }

  private findClassMethod(c: ClassInfo, mName: String): MethodEntry? {
    let cur = c.methods;
    while (cur != null) {
      if (cur.mName.equals(mName)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private effectiveMethod(c: ClassInfo, mName: String): MethodEntry? {
    let cur: ClassInfo? = c;
    let steps = 0;
    while (cur != null && steps < 32) {
      let me = this.findClassMethod(cur, mName);
      if (me != null) return me;
      cur = cur.parent;
      steps += 1;
    }
    return null;
  }

  private findMethodByFn(fn: AstNode): MethodEntry? {
    let c = this.classes;
    while (c != null) {
      let m = c.methods;
      while (m != null) {
        if (m.fn == fn) return m;
        m = m.next;
      }
      c = c.next;
    }
    return null;
  }

  private findDispatcher(cls: ClassInfo, mName: String): DispatchEntry? {
    let cur = this.dispatchers;
    while (cur != null) {
      if (cur.cls == cls && cur.mName.equals(mName)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private isDispatcherFn(fn: AstNode): bool {
    let cur = this.dispatchers;
    while (cur != null) {
      if (cur.dispatchFn == fn) return true;
      cur = cur.next;
    }
    return false;
  }

  private collectClasses(): i32 {
    let buckets = alloc((VD_CLASS_BUCKETS as usize) * (sizeof(usize) as usize));
    unsafe {
      let arr = buckets as usize*;
      for (let i = 0; i < VD_CLASS_BUCKETS; i += 1) arr[i] = 0;
    }
    this.classBuckets = buckets;
    let count = 0;
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Class && d.left == null && d.nameLen > 0) {
        let slot = fnv1aVd(d.namePtr, d.nameLen);
        let prevH: ClassInfo? = null;
        unsafe {
          let p = (buckets as usize*)[slot];
          if (p != 0) prevH = p as ClassInfo;
        }
        let info = ClassInfo {
          decl: d,
          name: d.nameView(),
          parent: null,
          root: null,
          tag: 0,
          isPoly: 0,
          methods: null,
          next: this.classes,
          hashNext: prevH,
        };
        unsafe {
          (buckets as usize*)[slot] = info as usize;
        }
        this.classes = info;
        count += 1;
      }
      cur = d.next;
    }
    if (count == 0) return 0;

    let c = this.classes;
    while (c != null) {
      let baseTy = c.decl.right;
      if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.nameLen > 0) {
        let p = this.findClassPtr(baseTy.namePtr, baseTy.nameLen);
        if (p != null && p != c) {
          c.parent = p;
        }
      }
      c = c.next;
    }

    c = this.classes;
    while (c != null) {
      let walk: ClassInfo = c;
      let steps = 0;
      while (steps < 32) {
        let p = walk.parent;
        if (p == null) break;
        walk = p;
        steps += 1;
      }
      c.root = walk;
      c = c.next;
    }
    return count;
  }

  private startsWithNameAndChar(hay: String, prefix: String, sep: u8): bool {
    unsafe { return hay.len > prefix.len + 1 && hay.startsWith(prefix) && hay.data[prefix.len] == sep; }
  }

  private startsWithNameAndSep2(hay: String, prefix: String, s1: u8, s2: u8): bool {
    unsafe { return hay.len >= prefix.len + 2 && hay.startsWith(prefix) && hay.data[prefix.len] == s1 && hay.data[prefix.len + 1] == s2; }
  }

  private matchMethodOwner(fn: AstNode): ClassInfo? {
    let fnPtr = fn.namePtr;
    let fnLen = fn.nameLen;
    if (fnLen <= 2 || fnPtr == 0) return null;
    let extPtr = fn.extPtr;
    let extLen = fn.extLen;
    if (extLen > 0 && extPtr != 0) {
      let exact = this.findClassPtr(extPtr, extLen);
      if (exact != null) {
        let eLen = exact.decl.nameLen;
        let ePtr = exact.decl.namePtr;
        unsafe {
          if (fnLen > eLen + 1 && (fnPtr as u8*)[eLen] == 95u8 && bytesSliceEqual(fnPtr, eLen, ePtr, eLen)) {
            return exact;
          }
        }
        return null;
      }
    }
    let hasUnderscore = false;
    unsafe {
      let b = fnPtr as u8*;
      let ui = 1;
      while (ui + 1 < fnLen) {
        if (b[ui] == 95u8) {
          hasUnderscore = true;
          break;
        }
        ui += 1;
      }
    }
    if (!hasUnderscore) return null;
    let best: ClassInfo? = null;
    let bestLen = -1;
    let c = this.classes;
    while (c != null) {
      let cLen = c.decl.nameLen;
      let prefixLen = cLen + 1;
      if (fnLen > prefixLen && prefixLen > bestLen) {
        let cPtr = c.decl.namePtr;
        let matched = false;
        unsafe {
          if ((fnPtr as u8*)[cLen] == 95u8 && bytesSliceEqual(fnPtr, cLen, cPtr, cLen)) {
            matched = true;
          }
        }
        if (matched) {
          let extOk = true;
          if (extLen > 0 && extPtr != 0) {
            if (cLen == extLen) {
              extOk = bytesSliceEqual(cPtr, cLen, extPtr, extLen);
            } else if (cLen >= extLen + 2) {
              unsafe {
                let cb = cPtr as u8*;
                extOk = cb[extLen] == 95u8 && cb[extLen + 1] == 95u8 && bytesSliceEqual(cPtr, extLen, extPtr, extLen);
              }
            } else {
              extOk = false;
            }
          }
          if (extOk) {
            best = c;
            bestLen = prefixLen;
          }
        }
      }
      c = c.next;
    }
    return best;
  }

  private collectMethods(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let fn = cur;
      if (fn.kind == NodeKind.Fn && fn.left == null && (fn.op & (DECL_FLAG_STATIC | DECL_FLAG_PRIVATE | DECL_FLAG_OVERLOAD | DECL_FLAG_MDISPATCH)) == 0) {
        let owner = this.matchMethodOwner(fn);
        if (owner != null) {
          let fnName = fn.nameView();
          let mName = fnName.slice(owner.name.len + 1, fnName.len);
          if (!isExcludedMethodName(mName)) {
            owner.methods = MethodEntry {
              mName: mName,
              fn: fn,
              owner: owner,
              next: owner.methods,
            };
          }
        }
      }
      cur = fn.next;
    }
  }

  private targetClassFromTypeNode(ty: AstNode?): ClassInfo? {
    if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return null;
    return this.findClass(ty.nameView());
  }

  private hierarchyHasSubclass(r: ClassInfo): bool {
    let c = this.classes;
    while (c != null) {
      if (c != r && c.root == r) return true;
      c = c.next;
    }
    return false;
  }

  private isSuperMemberCall(n: AstNode): bool {
    if (n.kind != NodeKind.Call) return false;
    let callee = n.left;
    if (callee == null || callee.kind != NodeKind.Member) return false;
    let recv = callee.left;
    if (recv == null || recv.kind != NodeKind.Ident) return false;
    return recv.hasName(String.fromCString("super" as usize));
  }

  private scanPolyCandidatesInNode(n: AstNode?, depth: i32): void {
    if (n == null || depth > MAX_AST_VISIT_DEPTH) return;
    let k = n.kind;
    if (k == NodeKind.Is) {
      let cls = this.targetClassFromTypeNode(n.typeNode);
      if (cls != null) {
        let r = cls.root;
        if (r != null && this.hierarchyHasSubclass(r)) {
          r.isPoly = 1;
          this.anyPoly = 1;
        }
      }
    } else if (k == NodeKind.Cast && (n.op & 1) != 0) {
      this.hasSafeCasts = 1;
      let cls = this.targetClassFromTypeNode(n.typeNode);
      if (cls != null) {
        let r = cls.root;
        if (r != null && this.hierarchyHasSubclass(r)) {
          r.isPoly = 1;
          this.anyPoly = 1;
        }
      }
    } else if (this.isSuperMemberCall(n)) {
      this.hasSuperCalls = 1;
    }
    if (nodeHasExprLeftChild(k) && n.left != null) this.scanPolyCandidatesInNode(n.left, depth + 1);
    if (nodeHasExprRightChild(k) && n.right != null) this.scanPolyCandidatesInNode(n.right, depth + 1);
    if (nodeHasExprExtraChild(k) && n.extra != null) this.scanPolyCandidatesInNode(n.extra, depth + 1);
    if (nodeHasFirstChildList(k)) {
      let ch = n.firstChild;
      while (ch != null) {
        this.scanPolyCandidatesInNode(ch, depth + 1);
        ch = ch.next;
      }
    }
  }

  private typeNodesEqual(a: AstNode?, b: AstNode?): bool {
    if (a == null && b == null) return true;
    if (a == null || b == null) return false;
    if (a.kind != b.kind) return false;
    if (a.kind == NodeKind.Int) return a.intVal == b.intVal;
    if (a.op != b.op) return false;
    if (!a.nameView().equals(b.nameView())) return false;
    let ca = a.firstChild;
    let cb = b.firstChild;
    while (ca != null && cb != null) {
      if (!this.typeNodesEqual(ca, cb)) return false;
      ca = ca.next;
      cb = cb.next;
    }
    if (ca != null || cb != null) return false;
    return this.typeNodesEqual(a.right, b.right);
  }

  private isOverrideParamTypeCompatible(subTy: AstNode?, baseTy: AstNode?): bool {
    if (this.typeNodesEqual(subTy, baseTy)) return true;
    if (subTy == null || baseTy == null) return false;
    let optName = String.fromCString("opt" as usize);
    if (subTy.kind == NodeKind.TypeNamed && subTy.firstChild != null && subTy.hasName(optName)) {
      let uSub = subTy.firstChild;
      let uBase = baseTy;
      if (baseTy.kind == NodeKind.TypeNamed && baseTy.firstChild != null && baseTy.hasName(optName)) {
        uBase = baseTy.firstChild;
      }
      if (this.typeNodesEqual(uSub, uBase)) return true;
      let subCls = this.targetClassFromTypeNode(uSub);
      let baseCls = this.targetClassFromTypeNode(uBase);
      if (subCls != null && baseCls != null) {
        return this.isSubclassOf(baseCls, subCls);
      }
      return false;
    }
    let subCls = this.targetClassFromTypeNode(subTy);
    let baseCls = this.targetClassFromTypeNode(baseTy);
    if (subCls != null && baseCls != null) {
      return this.isSubclassOf(baseCls, subCls);
    }
    return false;
  }

  private isOverrideParamsCompatible(subFn: AstNode, baseFn: AstNode): bool {
    let sp = subFn.firstChild;
    if (sp != null && isReceiverParam(sp)) sp = sp.next;
    let bp = baseFn.firstChild;
    if (bp != null && isReceiverParam(bp)) bp = bp.next;
    while (sp != null && bp != null) {
      if (!this.isOverrideParamTypeCompatible(sp.typeNode, bp.typeNode)) return false;
      sp = sp.next;
      bp = bp.next;
    }
    return sp == null && bp == null;
  }

  private effectiveCompatibleMethod(c: ClassInfo, mName: String, baseFn: AstNode): MethodEntry? {
    let cur: ClassInfo? = c;
    let steps = 0;
    while (cur != null && steps < 32) {
      let me = this.findClassMethod(cur, mName);
      if (me != null && this.isOverrideParamsCompatible(me.fn, baseFn)) return me;
      cur = cur.parent;
      steps += 1;
    }
    return null;
  }

  private markPolymorphicHierarchies(): void {
    let c = this.classes;
    while (c != null) {
      if (c.parent != null) {
        let me = c.methods;
        while (me != null) {
          let anc: ClassInfo? = c.parent;
          let steps = 0;
          while (anc != null && steps < 32) {
            let ancMe = this.findClassMethod(anc, me.mName);
            if (ancMe != null && this.isOverrideParamsCompatible(me.fn, ancMe.fn)) {
              let r = c.root;
              if (r != null) {
                r.isPoly = 1;
                this.anyPoly = 1;
              }
              break;
            }
            anc = anc.parent;
            steps += 1;
          }
          me = me.next;
        }
      }
      c = c.next;
    }
    let cur = this.prog.firstChild;
    while (cur != null) {
      let body = cur.right;
      if ((cur.kind == NodeKind.Fn || cur.kind == NodeKind.GlobalLet) && body != null) {
        this.scanPolyCandidatesInNode(body, 0);
      }
      cur = cur.next;
    }
  }

  private ensureThisParam(fn: AstNode, owner: ClassInfo): bool {
    let p0 = fn.firstChild;
    if (p0 != null && isReceiverParam(p0)) return false;
    let tp = makeParam("this" as usize, 4, makeTypeView(owner.name, fn.line, fn.col), fn.line, fn.col);
    tp.next = fn.firstChild;
    fn.firstChild = tp;
    return true;
  }

  private scanSuperNeedsThis(owner: ClassInfo, n: AstNode?, depth: i32): bool {
    if (n == null || depth > MAX_AST_VISIT_DEPTH) return false;
    let k = n.kind;
    if (this.isSuperMemberCall(n)) {
      let callee = n.left;
      let parent = owner.parent;
      if (callee != null && parent != null) {
        let ancMe = this.effectiveMethod(parent, callee.nameView());
        if (ancMe != null) {
          let tFirst = ancMe.fn.firstChild;
          if (tFirst != null && isReceiverParam(tFirst)) return true;
        }
      }
    }
    if (nodeHasExprLeftChild(k) && this.scanSuperNeedsThis(owner, n.left, depth + 1)) return true;
    if (nodeHasExprRightChild(k) && this.scanSuperNeedsThis(owner, n.right, depth + 1)) return true;
    if (nodeHasExprExtraChild(k) && this.scanSuperNeedsThis(owner, n.extra, depth + 1)) return true;
    if (nodeHasFirstChildList(k)) {
      let ch = n.firstChild;
      while (ch != null) {
        if (this.scanSuperNeedsThis(owner, ch, depth + 1)) return true;
        ch = ch.next;
      }
    }
    return false;
  }

  private ensureSuperReceivers(): void {
    let changed = true;
    let guard = 0;
    while (changed && guard < 32) {
      changed = false;
      guard += 1;
      let cur = this.prog.firstChild;
      while (cur != null) {
        let d = cur;
        let body = d.right;
        if (d.kind == NodeKind.Fn && d.left == null && body != null && (d.op & DECL_FLAG_STATIC) == 0) {
          let owner = this.matchMethodOwner(d);
          if (owner != null && owner.parent != null) {
            let p0 = d.firstChild;
            if ((p0 == null || !isReceiverParam(p0)) && this.scanSuperNeedsThis(owner, body, 0)) {
              if (this.ensureThisParam(d, owner)) changed = true;
            }
          }
        }
        cur = d.next;
      }
    }
  }

  private validateSuperCallsInvalid(n: AstNode?, depth: i32): void {
    if (n == null || depth > MAX_AST_VISIT_DEPTH) return;
    let k = n.kind;
    if (this.isSuperMemberCall(n)) {
      diagErrorAtFileId(
        n.fileId,
        n.line,
        n.col,
        String.fromCString("'super' can only be used inside a subclass method" as usize)
      );
      return;
    }
    if (nodeHasExprLeftChild(k) && n.left != null) this.validateSuperCallsInvalid(n.left, depth + 1);
    if (nodeHasExprRightChild(k) && n.right != null) this.validateSuperCallsInvalid(n.right, depth + 1);
    if (nodeHasExprExtraChild(k) && n.extra != null) this.validateSuperCallsInvalid(n.extra, depth + 1);
    if (nodeHasFirstChildList(k)) {
      let ch = n.firstChild;
      while (ch != null) {
        this.validateSuperCallsInvalid(ch, depth + 1);
        ch = ch.next;
      }
    }
  }

  private rewriteSuperCallsInNode(owner: ClassInfo, selfName: String, n: AstNode?, depth: i32): void {
    if (n == null || depth > MAX_AST_VISIT_DEPTH) return;
    let k = n.kind;
    if (nodeHasExprLeftChild(k) && n.left != null) this.rewriteSuperCallsInNode(owner, selfName, n.left, depth + 1);
    if (nodeHasExprRightChild(k) && n.right != null) this.rewriteSuperCallsInNode(owner, selfName, n.right, depth + 1);
    if (nodeHasExprExtraChild(k) && n.extra != null) this.rewriteSuperCallsInNode(owner, selfName, n.extra, depth + 1);
    if (nodeHasFirstChildList(k)) {
      let ch = n.firstChild;
      while (ch != null) {
        let nxt = ch.next;
        this.rewriteSuperCallsInNode(owner, selfName, ch, depth + 1);
        ch = nxt;
      }
    }
    if (this.isSuperMemberCall(n)) {
      let callee = n.left;
      let parent = owner.parent;
      if (callee != null && parent != null) {
        let ancMe = this.effectiveMethod(parent, callee.nameView());
        if (ancMe != null) {
          let recv = callee.left;
          let rLine = recv.line if recv != null else callee.line;
          let rCol = recv.col if recv != null else callee.col;
          let tFirst = ancMe.fn.firstChild;
          if (tFirst != null && isReceiverParam(tFirst)) {
            let selfIdent = makeIdentView(selfName, rLine, rCol);
            let castNode = newNode(NodeKind.Cast, rLine, rCol);
            castNode.left = selfIdent;
            castNode.typeNode = makeTypeView(ancMe.owner.name, rLine, rCol);
            castNode.next = n.firstChild;
            n.firstChild = castNode;
          }
          n.left = makeIdentView(ancMe.fn.nameView(), callee.line, callee.col);
          this.recordSuperCall(n);
        } else {
          diagErrorAtFileId(
            n.fileId,
            n.line,
            n.col,
            String.fromCString("method not found in base class for 'super' call" as usize)
          );
        }
      }
    }
  }

  private rewriteSuperCallsInProgram(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let body = d.right;
      if (d.kind == NodeKind.Fn && d.left == null && body != null) {
        let owner = this.matchMethodOwner(d) if (d.op & DECL_FLAG_STATIC) == 0 else null;
        if (owner != null && owner.parent != null) {
          let p0 = d.firstChild;
          let selfName = p0.nameView() if (p0 != null && isReceiverParam(p0)) else String.fromCString("this" as usize);
          this.rewriteSuperCallsInNode(owner, selfName, body, 0);
        } else {
          this.validateSuperCallsInvalid(body, 0);
        }
      } else if (d.kind == NodeKind.GlobalLet && body != null) {
        this.validateSuperCallsInvalid(body, 0);
      }
      cur = d.next;
    }
  }

  private prepareHierarchies(): void {
    let r = this.classes;
    while (r != null) {
      if (r.parent == null && r.isPoly != 0) {
        let vtagName = String.fromCString("__vtag" as usize);
        if (!hasFieldOrProp(r.decl, vtagName)) {
          let vtag = makeField(
            vtagName.data as usize,
            vtagName.len as i32,
            makeType("i32" as usize, 3, r.decl.line, r.decl.col),
            r.decl.line,
            r.decl.col
          );
          vtag.next = r.decl.firstChild;
          r.decl.firstChild = vtag;
        }
        r.tag = 1;
        let nextTag = 2;
        let c = this.classes;
        while (c != null) {
          if (c != r && c.root == r) {
            c.tag = nextTag;
            c.isPoly = 1;
            nextTag += 1;
          }
          c = c.next;
        }
      }
      r = r.next;
    }
  }

  private makeDispatchCall(
    targetFn: AstNode,
    targetOwner: ClassInfo,
    dispatchOwner: ClassInfo,
    dispFn: AstNode,
    line: i32,
    col: i32
  ): AstNode {
    let call = makeCall(makeIdentView(targetFn.nameView(), line, col), line, col);
    let tFirst = targetFn.firstChild;
    if (tFirst != null && isReceiverParam(tFirst)) {
      let thisIdent = makeIdent("this" as usize, 4, line, col);
      if (targetOwner == dispatchOwner) {
        appendChild(call, thisIdent);
      } else {
        let castNode = newNode(NodeKind.Cast, line, col);
        castNode.left = thisIdent;
        castNode.typeNode = makeTypeView(targetOwner.name, line, col);
        appendChild(call, castNode);
      }
    }
    let dp = dispFn.firstChild;
    if (dp != null) dp = dp.next; // skip `this: B`
    while (dp != null) {
      appendChild(call, makeIdentView(dp.nameView(), line, col));
      dp = dp.next;
    }
    return call;
  }

  private emitDispatcher(b: ClassInfo, mName: String, baseMe: MethodEntry): void {
    let baseFn = baseMe.fn;
    let line = baseFn.line;
    let col = baseFn.col;
    let dispName = join3(b.name, String.fromCString("__vdispatch_" as usize), mName);
    let dispFn = newNode(NodeKind.Fn, line, col);
    dispFn.setNameView(dispName);
    dispFn.extPtr = b.name.data as usize;
    dispFn.extLen = b.name.len as i32;
    dispFn.op = baseFn.op & DECL_FLAG_PROTECTED;
    let ann = baseFn.typeNode;
    let consumesName = String.fromCString("consumes" as usize);
    let closesName = String.fromCString("closes" as usize);
    while (ann != null) {
      if (ann.kind == NodeKind.Annotation && (ann.hasName(consumesName) || ann.hasName(closesName))) {
        let copy = newNode(NodeKind.Annotation, ann.line, ann.col);
        copy.namePtr = ann.namePtr;
        copy.nameLen = ann.nameLen;
        copy.next = dispFn.typeNode;
        dispFn.typeNode = copy;
        break;
      }
      ann = ann.next;
    }

    let retTy = baseFn.extra;
    let isVoid = retTy == null || retTy.hasName(String.fromCString("void" as usize));
    dispFn.extra = null if isVoid else cloneTypeNode(retTy);
    dispFn.throwsType = cloneTypeNode(baseFn.throwsType);

    appendChild(dispFn, makeParam("this" as usize, 4, makeTypeView(b.name, line, col), line, col));
    let p = baseFn.firstChild;
    if (p != null && isReceiverParam(p)) p = p.next;
    while (p != null) {
      appendChild(dispFn, makeParam(p.namePtr, p.nameLen, cloneTypeNode(p.typeNode), p.line, p.col));
      p = p.next;
    }

    let blk = makeBlock(line, col);
    let s = this.classes;
    while (s != null) {
      if (s != b && this.isSubclassOf(s, b)) {
        let eff = this.effectiveCompatibleMethod(s, mName, baseFn);
        if (eff != null && eff.fn != baseFn) {
          let cond = newNode(NodeKind.Binary, line, col);
          cond.op = TK_EQEQ;
          cond.left = makeMember(makeIdent("this" as usize, 4, line, col), "__vtag" as usize, 6, line, col);
          cond.right = makeInt(s.tag, line, col);

          let callExpr = this.makeDispatchCall(eff.fn, eff.owner, b, dispFn, line, col);
          let thenBlk = makeBlock(line, col);
          if (isVoid) {
            let es = newNode(NodeKind.ExprStmt, line, col);
            es.left = callExpr;
            appendChild(thenBlk, es);
            appendChild(thenBlk, newNode(NodeKind.Return, line, col));
          } else {
            let ret = newNode(NodeKind.Return, line, col);
            ret.left = callExpr;
            appendChild(thenBlk, ret);
          }

          let ifNode = newNode(NodeKind.If, line, col);
          ifNode.left = cond;
          ifNode.right = thenBlk;
          appendChild(blk, ifNode);
        }
      }
      s = s.next;
    }

    let fbCall = this.makeDispatchCall(baseFn, baseMe.owner, b, dispFn, line, col);
    if (isVoid) {
      let es = newNode(NodeKind.ExprStmt, line, col);
      es.left = fbCall;
      appendChild(blk, es);
    } else {
      let ret = newNode(NodeKind.Return, line, col);
      ret.left = fbCall;
      appendChild(blk, ret);
    }

    dispFn.right = blk;
    appendChild(this.prog, dispFn);

    this.dispatchers = DispatchEntry {
      cls: b,
      mName: mName,
      baseFn: baseFn,
      dispatchName: dispName,
      dispatchFn: dispFn,
      next: this.dispatchers,
    };
  }

  private generateDispatchers(): void {
    let b = this.classes;
    while (b != null) {
      if (b.isPoly != 0) {
        let d = this.classes;
        while (d != null) {
          if (d != b && this.isSubclassOf(d, b)) {
            let me = d.methods;
            while (me != null) {
              if (this.findDispatcher(b, me.mName) == null) {
                let baseMe = this.effectiveMethod(b, me.mName);
                if (baseMe != null && this.isOverrideParamsCompatible(me.fn, baseMe.fn)) {
                  this.emitDispatcher(b, me.mName, baseMe);
                }
              }
              me = me.next;
            }
          }
          d = d.next;
        }
      }
      b = b.next;
    }
  }

  private pushLocal(name: String, ty: AstNode?, concreteCls: ClassInfo?, depth: i32): void {
    if (name.len <= 0) return;
    let node = this.freeLocals;
    if (node != null) {
      this.freeLocals = node.next;
      node.name = name;
      node.ty = ty;
      node.concreteCls = concreteCls;
      node.depth = depth;
      node.next = this.locals;
      this.locals = node;
      return;
    }
    this.locals = LocalTypeEntry {
      name: name,
      ty: ty,
      concreteCls: concreteCls,
      depth: depth,
      next: this.locals,
    };
  }

  private popLocalsAt(depth: i32): void {
    while (this.locals != null) {
      let top = this.locals;
      if (top == null || top.depth < depth) break;
      this.locals = top.next;
      top.ty = null;
      top.concreteCls = null;
      top.next = this.freeLocals;
      this.freeLocals = top;
    }
  }

  private findLocalType(name: String): AstNode? {
    let cur = this.locals;
    while (cur != null) {
      if (cur.name.equals(name)) return cur.ty;
      cur = cur.next;
    }
    return null;
  }

  private findLocalConcreteClass(name: String): ClassInfo? {
    let cur = this.locals;
    while (cur != null) {
      if (cur.name.equals(name)) return cur.concreteCls;
      cur = cur.next;
    }
    return null;
  }

  private setLocalConcreteClass(name: String, cls: ClassInfo?): void {
    let cur = this.locals;
    while (cur != null) {
      if (cur.name.equals(name)) {
        cur.concreteCls = cls;
        return;
      }
      cur = cur.next;
    }
  }

  private invalidateLocalConcreteClass(name: String): void {
    let cur = this.locals;
    while (cur != null) {
      if (cur.name.equals(name)) {
        cur.concreteCls = null;
        return;
      }
      cur = cur.next;
    }
  }

  private saveLocalConcreteClasses(): SavedLocalCls? {
    let head: SavedLocalCls? = null;
    let cur = this.locals;
    while (cur != null) {
      let node = this.freeSaved;
      if (node != null) {
        this.freeSaved = node.next;
        node.entry = cur;
        node.concreteCls = cur.concreteCls;
        node.next = head;
        head = node;
      } else {
        head = SavedLocalCls { entry: cur, concreteCls: cur.concreteCls, next: head };
      }
      cur = cur.next;
    }
    return head;
  }

  private restoreLocalConcreteClasses(saved: SavedLocalCls?): void {
    let cur = saved;
    while (cur != null) {
      cur.entry.concreteCls = cur.concreteCls;
      cur = cur.next;
    }
  }

  private releaseSavedConcreteClasses(saved: SavedLocalCls?): void {
    let cur = saved;
    while (cur != null) {
      let nxt = cur.next;
      cur.concreteCls = null;
      cur.next = this.freeSaved;
      this.freeSaved = cur;
      cur = nxt;
    }
  }

  private hasLabelInNode(n: AstNode?, depth: i32): bool {
    if (n == null || depth > MAX_AST_VISIT_DEPTH) return false;
    let k = n.kind;
    if (k == NodeKind.Label) return true;
    if (nodeHasExprLeftChild(k) && this.hasLabelInNode(n.left, depth + 1)) return true;
    if (nodeHasExprRightChild(k) && this.hasLabelInNode(n.right, depth + 1)) return true;
    if (nodeHasExprExtraChild(k) && this.hasLabelInNode(n.extra, depth + 1)) return true;
    if (nodeHasFirstChildList(k)) {
      let ch = n.firstChild;
      while (ch != null) {
        if (this.hasLabelInNode(ch, depth + 1)) return true;
        ch = ch.next;
      }
    }
    return false;
  }

  private assignsIdentInNode(n: AstNode?, name: String, depth: i32): bool {
    if (n == null || depth > MAX_AST_VISIT_DEPTH) return false;
    let k = n.kind;
    if (k == NodeKind.Assign) {
      let lhs = n.left;
      if (lhs != null && lhs.kind == NodeKind.Ident && lhs.hasName(name)) return true;
    } else if (k == NodeKind.Unary && n.op == TK_AMP) {
      let opd = n.left;
      if (opd != null && opd.kind == NodeKind.Ident && opd.hasName(name)) return true;
    }
    if (nodeHasExprLeftChild(k) && this.assignsIdentInNode(n.left, name, depth + 1)) return true;
    if (nodeHasExprRightChild(k) && this.assignsIdentInNode(n.right, name, depth + 1)) return true;
    if (nodeHasExprExtraChild(k) && this.assignsIdentInNode(n.extra, name, depth + 1)) return true;
    if (nodeHasFirstChildList(k)) {
      let ch = n.firstChild;
      while (ch != null) {
        if (this.assignsIdentInNode(ch, name, depth + 1)) return true;
        ch = ch.next;
      }
    }
    return false;
  }

  private invalidateAssignedIn(n: AstNode?, depth: i32): void {
    if (n == null || depth > MAX_AST_VISIT_DEPTH) return;
    let k = n.kind;
    if (k == NodeKind.Assign) {
      let lhs = n.left;
      if (lhs != null && lhs.kind == NodeKind.Ident) {
        this.invalidateLocalConcreteClass(lhs.nameView());
      }
    } else if (k == NodeKind.Unary && n.op == TK_AMP) {
      let opd = n.left;
      if (opd != null && opd.kind == NodeKind.Ident) {
        this.invalidateLocalConcreteClass(opd.nameView());
      }
    }
    if (nodeHasExprLeftChild(k) && n.left != null) this.invalidateAssignedIn(n.left, depth + 1);
    if (nodeHasExprRightChild(k) && n.right != null) this.invalidateAssignedIn(n.right, depth + 1);
    if (nodeHasExprExtraChild(k) && n.extra != null) this.invalidateAssignedIn(n.extra, depth + 1);
    if (nodeHasFirstChildList(k)) {
      let ch = n.firstChild;
      while (ch != null) {
        this.invalidateAssignedIn(ch, depth + 1);
        ch = ch.next;
      }
    }
  }

  private exactConcreteClassOfExpr(expr: AstNode?, depth: i32): ClassInfo? {
    if (expr == null || depth > 16) return null;
    let k = expr.kind;
    if (k == NodeKind.RecordLit) {
      let rid = expr.left;
      if (rid != null && rid.kind == NodeKind.Ident) {
        return this.findClass(rid.nameView());
      }
      return null;
    }
    if (k == NodeKind.Cast) {
      return this.allocCastClass(expr);
    }
    if (k == NodeKind.Ident) {
      return this.findLocalConcreteClass(expr.nameView());
    }
    if (k == NodeKind.Block) {
      let fc = expr.firstChild;
      if (fc == null) return null;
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
        let st: AstNode? = fc;
        let foundLet: AstNode? = null;
        while (st != null) {
          if (st.kind == NodeKind.Let && st.hasName(resNode.nameView())) foundLet = st;
          st = st.next;
        }
        if (foundLet != null && foundLet.right != null) {
          let st2: AstNode? = fc;
          while (st2 != null) {
            if (st2 != foundLet && this.assignsIdentInNode(st2, resNode.nameView(), 0)) return null;
            st2 = st2.next;
          }
          return this.exactConcreteClassOfExpr(foundLet.right, depth + 1);
        }
      }
      return this.exactConcreteClassOfExpr(resNode, depth + 1);
    }
    return null;
  }

  private findFieldTypeInHierarchy(cls: ClassInfo, fName: String): AstNode? {
    let cur: ClassInfo? = cls;
    let steps = 0;
    while (cur != null && steps < 32) {
      let ch = cur.decl.firstChild;
      while (ch != null) {
        if ((ch.kind == NodeKind.Field || ch.kind == NodeKind.Prop) && ch.hasName(fName)) {
          return ch.typeNode;
        }
        ch = ch.next;
      }
      cur = cur.parent;
      steps += 1;
    }
    return null;
  }

  private unwrapWrapperType(ty: AstNode?): AstNode? {
    let cur = ty;
    let steps = 0;
    while (cur != null && steps < 8) {
      if (cur.kind == NodeKind.TypeNamed && cur.firstChild != null) {
        if (cur.hasName(String.fromCString("ptr" as usize)) || cur.hasName(String.fromCString("opt" as usize))) {
          cur = cur.firstChild;
          steps += 1;
          continue;
        }
      }
      break;
    }
    return cur;
  }

  private resolveExprType(curFn: AstNode?, expr: AstNode?, depth: i32): AstNode? {
    if (expr == null || depth > 48) return null;
    let k = expr.kind;
    if (k == NodeKind.Cast) {
      if (expr.typeNode != null) return expr.typeNode;
    }
    if (k == NodeKind.RecordLit) {
      let rid = expr.left;
      if (rid != null && rid.kind == NodeKind.Ident) {
        return makeTypeView(rid.nameView(), expr.line, expr.col);
      }
    }
    if (k == NodeKind.Ident) {
      let lTy = this.findLocalType(expr.nameView());
      if (lTy != null) return lTy;
      let gc = this.prog.firstChild;
      while (gc != null) {
        if (gc.kind == NodeKind.GlobalLet && gc.hasName(expr.nameView())) {
          if (gc.typeNode != null) return gc.typeNode;
          if (gc.right != null) return this.resolveExprType(null, gc.right, depth + 1);
        }
        gc = gc.next;
      }
      return inferExprTypeNodeRef(this.prog, curFn, expr, 0);
    }
    if (k == NodeKind.Block) {
      let fc = expr.firstChild;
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
          let st: AstNode? = fc;
          let foundLet: AstNode? = null;
          while (st != null) {
            if (st.kind == NodeKind.Let && st.hasName(resNode.nameView())) foundLet = st;
            st = st.next;
          }
          if (foundLet != null) {
            if (foundLet.typeNode != null) return foundLet.typeNode;
            if (foundLet.right != null) return this.resolveExprType(curFn, foundLet.right, depth + 1);
          }
        }
        return this.resolveExprType(curFn, resNode, depth + 1);
      }
    }
    if (k == NodeKind.Member) {
      let baseTy = this.unwrapWrapperType(this.resolveExprType(curFn, expr.left, depth + 1));
      if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.firstChild == null) {
        let cls = this.findClass(baseTy.nameView());
        if (cls != null) {
          let fTy = this.findFieldTypeInHierarchy(cls, expr.nameView());
          if (fTy != null) return fTy;
        }
      }
      return inferExprTypeNodeRef(this.prog, curFn, expr, 0);
    }
    if (k == NodeKind.Call) {
      let callee = expr.left;
      if (callee != null) {
        if (callee.kind == NodeKind.Ident) {
          let fn = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
          if (fn != null) return fn.extra;
        } else if (callee.kind == NodeKind.Member && callee.left != null) {
          let baseTy = this.unwrapWrapperType(this.resolveExprType(curFn, callee.left, depth + 1));
          if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.firstChild == null) {
            let cls = this.findClass(baseTy.nameView());
            if (cls != null) {
              let me = this.effectiveMethod(cls, callee.nameView());
              if (me != null) return me.fn.extra;
            }
          }
        }
      }
      return inferExprTypeNodeRef(this.prog, curFn, expr, 0);
    }
    return inferExprTypeNodeRef(this.prog, curFn, expr, 0);
  }

  private allocCastClass(node: AstNode?): ClassInfo? {
    if (node == null || node.kind != NodeKind.Cast) return null;
    let ty = node.typeNode;
    if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return null;
    if (!isAllocCallNode(node.left)) return null;
    let c = this.findClass(ty.nameView());
    if (c == null || c.tag <= 0) return null;
    return c;
  }

  private wrapAllocCast(castNode: AstNode, cls: ClassInfo): void {
    let line = castNode.line;
    let col = castNode.col;
    let copyCast = newNode(NodeKind.Cast, line, col);
    copyCast.left = castNode.left;
    copyCast.typeNode = makeTypeView(cls.name, line, col);

    let tmp = this.freshVtName();
    let letNode = makeLetView(tmp, copyCast, line, col);
    letNode.typeNode = makeTypeView(cls.name, line, col);

    let assign = newNode(NodeKind.Assign, line, col);
    assign.op = TK_EQ;
    assign.left = makeMember(makeIdentView(tmp, line, col), "__vtag" as usize, 6, line, col);
    assign.right = makeInt(cls.tag, line, col);
    let tagStmt = newNode(NodeKind.ExprStmt, line, col);
    tagStmt.left = assign;

    let resExpr = makeIdentView(tmp, line, col);

    castNode.kind = NodeKind.Block;
    castNode.op = 0;
    castNode.intVal = 0;
    castNode.namePtr = 0;
    castNode.nameLen = 0;
    castNode.left = null;
    castNode.right = null;
    castNode.extra = null;
    castNode.typeNode = null;
    castNode.firstChild = null;
    appendChild(castNode, letNode);
    appendChild(castNode, tagStmt);
    appendChild(castNode, resExpr);
  }

  private tryDevirtualizeCall(
    call: AstNode,
    recv: AstNode,
    staticCls: ClassInfo,
    mName: String,
    disp: DispatchEntry,
    isMemberCall: bool,
    line: i32,
    col: i32
  ): bool {
    if (recv.kind != NodeKind.Ident) return false;
    let concreteCls = this.findLocalConcreteClass(recv.nameView());
    if (concreteCls == null) return false;
    if (!this.isSubclassOf(concreteCls, staticCls)) return false;
    let eff = this.effectiveCompatibleMethod(concreteCls, mName, disp.baseFn);
    if (eff == null) return false;
    // Preserve exact throws contract for `lowerThrows`, which runs after this pass.
    if (!this.typeNodesEqual(eff.fn.throwsType, disp.baseFn.throwsType)) return false;
    let tFirst = eff.fn.firstChild;
    let needsReceiver = tFirst != null && isReceiverParam(tFirst);
    if (isMemberCall) {
      if (needsReceiver) {
        let arg0: AstNode = recv;
        if (eff.owner != staticCls) {
          let castNode = newNode(NodeKind.Cast, recv.line, recv.col);
          castNode.left = recv;
          castNode.typeNode = makeTypeView(eff.owner.name, recv.line, recv.col);
          arg0 = castNode;
        }
        arg0.next = call.firstChild;
        call.firstChild = arg0;
      }
    } else {
      if (needsReceiver && eff.owner != staticCls) {
        let rest = recv.next;
        recv.next = null;
        let castNode = newNode(NodeKind.Cast, recv.line, recv.col);
        castNode.left = recv;
        castNode.typeNode = makeTypeView(eff.owner.name, recv.line, recv.col);
        castNode.next = rest;
        call.firstChild = castNode;
      } else if (!needsReceiver) {
        call.firstChild = recv.next;
      }
    }
    call.left = makeIdentView(eff.fn.nameView(), line, col);
    this.devirtCount += 1;
    return true;
  }

  private rewriteCallNode(curFn: AstNode?, call: AstNode): void {
    let callee = call.left;
    if (callee == null) return;
    if (callee.kind == NodeKind.Member) {
      let recv = callee.left;
      if (recv == null) return;
      let baseTy = this.unwrapWrapperType(this.resolveExprType(curFn, recv, 0));
      if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.firstChild != null) return;
      let cls = this.findClass(baseTy.nameView());
      if (cls == null || cls.isPoly == 0) return;
      let disp = this.findDispatcher(cls, callee.nameView());
      if (disp == null) return;
      if (this.tryDevirtualizeCall(call, recv, cls, callee.nameView(), disp, true, callee.line, callee.col)) return;
      recv.next = call.firstChild;
      call.firstChild = recv;
      call.left = makeIdentView(disp.dispatchName, callee.line, callee.col);
      return;
    }
    if (callee.kind == NodeKind.Ident) {
      let fn = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
      if (fn == null) return;
      let me = this.findMethodByFn(fn);
      if (me == null) return;
      let fFirst = fn.firstChild;
      if (fFirst == null || !isReceiverParam(fFirst)) return;
      let recv = call.firstChild;
      if (recv == null) return;
      let baseTy = this.unwrapWrapperType(this.resolveExprType(curFn, recv, 0));
      if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.firstChild != null) return;
      let cls = this.findClass(baseTy.nameView());
      if (cls == null || cls.isPoly == 0) return;
      let disp = this.findDispatcher(cls, me.mName);
      if (disp == null) return;
      if (this.tryDevirtualizeCall(call, recv, cls, me.mName, disp, false, callee.line, callee.col)) return;
      call.left = makeIdentView(disp.dispatchName, callee.line, callee.col);
    }
  }

  private walkBlock(curFn: AstNode?, blk: AstNode, depth: i32): void {
    if (depth > MAX_AST_VISIT_DEPTH) return;
    this.scopeDepth += 1;
    if (this.hasLabelInNode(blk, 0)) {
      this.invalidateAssignedIn(blk, 0);
    }
    let cur = blk.firstChild;
    while (cur != null) {
      let nxt = cur.next;
      if (cur.kind == NodeKind.Let && cur.nameView().startsWith(String.fromCString("__new" as usize))) {
        let castCls = this.allocCastClass(cur.right);
        if (castCls != null) {
          let line = cur.line;
          let col = cur.col;
          let assign = newNode(NodeKind.Assign, line, col);
          assign.op = TK_EQ;
          assign.left = makeMember(makeIdentView(cur.nameView(), line, col), "__vtag" as usize, 6, line, col);
          assign.right = makeInt(castCls.tag, line, col);
          let tagStmt = newNode(NodeKind.ExprStmt, line, col);
          tagStmt.left = assign;
          tagStmt.next = nxt;
          cur.next = tagStmt;
          let lTy = cur.typeNode;
          if (lTy == null) lTy = makeTypeView(castCls.name, line, col);
          this.pushLocal(cur.nameView(), lTy, castCls, this.scopeDepth);
          cur = nxt;
          continue;
        }
      }
      this.walkNode(curFn, cur, depth + 1);
      if (cur.kind == NodeKind.Let) {
        let lTy = cur.typeNode;
        if (lTy == null && cur.right != null) {
          lTy = this.resolveExprType(curFn, cur.right, 0);
        }
        let concreteCls = this.exactConcreteClassOfExpr(cur.right, 0);
        this.pushLocal(cur.nameView(), lTy, concreteCls, this.scopeDepth);
      }
      cur = nxt;
    }
    this.popLocalsAt(this.scopeDepth);
    this.scopeDepth -= 1;
  }

  private walkNodeList(curFn: AstNode?, first: AstNode?, depth: i32): void {
    let cur = first;
    while (cur != null) {
      let nxt = cur.next;
      this.walkNode(curFn, cur, depth);
      cur = nxt;
    }
  }

  private walkNode(curFn: AstNode?, n: AstNode?, depth: i32): void {
    if (n == null || depth > MAX_AST_VISIT_DEPTH) return;
    let k = n.kind;
    if (k == NodeKind.Block) {
      this.walkBlock(curFn, n, depth);
      return;
    }
    if (k == NodeKind.Lambda) {
      this.invalidateAssignedIn(n.right, 0);
      this.scopeDepth += 1;
      let p = n.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param) this.pushLocal(p.nameView(), p.typeNode, null, this.scopeDepth);
        p = p.next;
      }
      this.walkNode(curFn, n.right, depth + 1);
      this.popLocalsAt(this.scopeDepth);
      this.scopeDepth -= 1;
      return;
    }
    if (k == NodeKind.While || k == NodeKind.ForIn) {
      this.invalidateAssignedIn(n, 0);
      if (n.left != null) this.walkNode(curFn, n.left, depth + 1);
      if (n.right != null) this.walkNode(curFn, n.right, depth + 1);
      if (n.firstChild != null) this.walkNodeList(curFn, n.firstChild, depth + 1);
      return;
    }
    if (k == NodeKind.For) {
      this.scopeDepth += 1;
      let ex = n.extra;
      if (ex != null) {
        this.walkNode(curFn, ex, depth + 1);
        if (ex.kind == NodeKind.Let) {
          let lTy = ex.typeNode;
          if (lTy == null && ex.right != null) lTy = this.resolveExprType(curFn, ex.right, 0);
          let concreteCls = this.exactConcreteClassOfExpr(ex.right, 0);
          this.pushLocal(ex.nameView(), lTy, concreteCls, this.scopeDepth);
        }
      }
      this.invalidateAssignedIn(n.left, 0);
      this.invalidateAssignedIn(n.right, 0);
      this.invalidateAssignedIn(n.firstChild, 0);
      if (n.left != null) this.walkNode(curFn, n.left, depth + 1);
      if (n.right != null) this.walkNode(curFn, n.right, depth + 1);
      if (n.firstChild != null) this.walkNode(curFn, n.firstChild, depth + 1);
      this.popLocalsAt(this.scopeDepth);
      this.scopeDepth -= 1;
      return;
    }
    if (k == NodeKind.If || k == NodeKind.Ternary) {
      if (n.left != null) this.walkNode(curFn, n.left, depth + 1);
      let saved = this.saveLocalConcreteClasses();
      if (n.right != null) this.walkNode(curFn, n.right, depth + 1);
      this.restoreLocalConcreteClasses(saved);
      if (n.extra != null) this.walkNode(curFn, n.extra, depth + 1);
      this.restoreLocalConcreteClasses(saved);
      this.releaseSavedConcreteClasses(saved);
      this.invalidateAssignedIn(n.right, 0);
      this.invalidateAssignedIn(n.extra, 0);
      return;
    }
    if (k == NodeKind.Match) {
      if (n.left != null) this.walkNode(curFn, n.left, depth + 1);
      let saved = this.saveLocalConcreteClasses();
      let ch = n.firstChild;
      while (ch != null) {
        this.restoreLocalConcreteClasses(saved);
        let nxt = ch.next;
        this.walkNode(curFn, ch, depth + 1);
        ch = nxt;
      }
      this.restoreLocalConcreteClasses(saved);
      this.releaseSavedConcreteClasses(saved);
      this.invalidateAssignedIn(n.firstChild, 0);
      return;
    }
    if (k == NodeKind.Try) {
      let saved = this.saveLocalConcreteClasses();
      if (n.left != null) this.walkNode(curFn, n.left, depth + 1);
      this.restoreLocalConcreteClasses(saved);
      this.invalidateAssignedIn(n.left, 0);
      if (n.right != null) this.walkNode(curFn, n.right, depth + 1);
      if (n.extra != null) this.walkNode(curFn, n.extra, depth + 1);
      this.restoreLocalConcreteClasses(saved);
      this.releaseSavedConcreteClasses(saved);
      this.invalidateAssignedIn(n.left, 0);
      this.invalidateAssignedIn(n.right, 0);
      this.invalidateAssignedIn(n.extra, 0);
      return;
    }
    if (k == NodeKind.Binary && (n.op == TK_ANDAND || n.op == TK_OROR)) {
      if (n.left != null) this.walkNode(curFn, n.left, depth + 1);
      let saved = this.saveLocalConcreteClasses();
      if (n.right != null) this.walkNode(curFn, n.right, depth + 1);
      this.restoreLocalConcreteClasses(saved);
      this.releaseSavedConcreteClasses(saved);
      this.invalidateAssignedIn(n.right, 0);
      return;
    }

    if (nodeHasExprLeftChild(k) && n.left != null) this.walkNode(curFn, n.left, depth + 1);
    if (nodeHasExprRightChild(k) && n.right != null) this.walkNode(curFn, n.right, depth + 1);
    if (nodeHasFirstChildList(k) && n.firstChild != null) this.walkNodeList(curFn, n.firstChild, depth + 1);
    if (nodeHasExprExtraChild(k) && n.extra != null) {
      this.walkNode(curFn, n.extra, depth + 1);
    }

    if (k == NodeKind.Assign) {
      let lhs = n.left;
      if (lhs != null && lhs.kind == NodeKind.Ident) {
        if (n.op == TK_EQ && n.right != null) {
          this.setLocalConcreteClass(lhs.nameView(), this.exactConcreteClassOfExpr(n.right, 0));
        } else {
          this.invalidateLocalConcreteClass(lhs.nameView());
        }
      }
      return;
    }

    if (k == NodeKind.Unary && n.op == TK_AMP) {
      let opd = n.left;
      if (opd != null && opd.kind == NodeKind.Ident) {
        this.invalidateLocalConcreteClass(opd.nameView());
      }
      return;
    }

    if (k == NodeKind.Cast) {
      if ((n.op & 1) != 0) {
        this.rewriteSafeCastNode(curFn, n);
        return;
      }
      let castCls = this.allocCastClass(n);
      if (castCls != null) {
        this.wrapAllocCast(n, castCls);
      }
      return;
    }

    if (k == NodeKind.Is) {
      this.rewriteIsNode(curFn, n);
      return;
    }

    if (k == NodeKind.RecordLit) {
      let rid = n.left;
      if (rid != null && rid.kind == NodeKind.Ident) {
        let cls = this.findClass(rid.nameView());
        if (cls != null && cls.tag > 0) {
          let vtagName = String.fromCString("__vtag" as usize);
          if (!hasFieldOrProp(n, vtagName)) {
            let prop = makeProp(vtagName.data as usize, vtagName.len as i32, makeInt(cls.tag, n.line, n.col), n.line, n.col);
            prop.next = n.firstChild;
            n.firstChild = prop;
          }
        }
      }
      return;
    }

    if (k == NodeKind.Call) {
      if (!this.isRewrittenSuperCall(n)) {
        this.rewriteCallNode(curFn, n);
      }
    }
  }

  private buildTagCheckCond(
    tmpName: String,
    rootCls: ClassInfo,
    targetCls: ClassInfo,
    line: i32,
    col: i32
  ): AstNode? {
    let tagCond: AstNode? = null;
    let c = this.classes;
    while (c != null) {
      if (c.tag > 0 && this.isSubclassOf(c, targetCls)) {
        let castRoot = newNode(NodeKind.Cast, line, col);
        castRoot.left = makeIdentView(tmpName, line, col);
        castRoot.typeNode = makeTypeView(rootCls.name, line, col);
        let tagMem = makeMember(castRoot, "__vtag" as usize, 6, line, col);
        let cmp = newNode(NodeKind.Binary, line, col);
        cmp.op = TK_EQEQ;
        cmp.left = tagMem;
        cmp.right = makeInt(c.tag, line, col);
        if (tagCond == null) {
          tagCond = cmp;
        } else {
          let orNode = newNode(NodeKind.Binary, line, col);
          orNode.op = TK_OROR;
          orNode.left = tagCond;
          orNode.right = cmp;
          tagCond = orNode;
        }
      }
      c = c.next;
    }
    return tagCond;
  }

  private rewriteIsNode(curFn: AstNode?, n: AstNode): void {
    let targetCls = this.targetClassFromTypeNode(n.typeNode);
    if (targetCls == null) return;
    let r = targetCls.root;
    if (r == null || r.isPoly == 0) return;
    let expr = n.left;
    if (expr == null) return;
    if (expr.kind == NodeKind.Null) {
      n.kind = NodeKind.Bool;
      n.op = 0;
      n.intVal = 0;
      n.left = null;
      n.right = null;
      n.typeNode = null;
      n.firstChild = null;
      return;
    }
    let srcTyNode = this.unwrapWrapperType(this.resolveExprType(curFn, expr, 0));
    if (srcTyNode != null && srcTyNode.kind == NodeKind.TypeNamed && srcTyNode.hasName(String.fromCString("__union" as usize))) {
      return;
    }
    let line = n.line;
    let col = n.col;
    let tmp = this.freshIsName();

    let tagCond = this.buildTagCheckCond(tmp, r, targetCls, line, col);
    if (tagCond == null) return;

    let letNode = makeLetView(tmp, expr, line, col);
    let nonNull = newNode(NodeKind.Binary, line, col);
    nonNull.op = TK_NEQ;
    nonNull.left = makeIdentView(tmp, line, col);
    nonNull.right = newNode(NodeKind.Null, line, col);

    let fullCond = newNode(NodeKind.Binary, line, col);
    fullCond.op = TK_ANDAND;
    fullCond.left = nonNull;
    fullCond.right = tagCond;

    let ty = n.typeNode;
    n.kind = NodeKind.Block;
    n.op = 0;
    n.intVal = 0;
    n.namePtr = 0;
    n.nameLen = 0;
    n.left = null;
    n.right = null;
    n.extra = null;
    n.typeNode = null;
    n.firstChild = null;
    if (expr.kind == NodeKind.Ident && ty != null) {
      n.op = 2;
      n.namePtr = expr.namePtr;
      n.nameLen = expr.nameLen;
      n.typeNode = cloneTypeNode(ty);
    }
    appendChild(n, letNode);
    appendChild(n, fullCond);
  }

  private rewriteSafeCastNode(curFn: AstNode?, n: AstNode): void {
    let expr = n.left;
    let ty = n.typeNode;
    if (expr == null || ty == null) return;
    let targetCls = this.targetClassFromTypeNode(ty);
    if (targetCls == null) return;
    let srcTyNode = this.unwrapWrapperType(this.resolveExprType(curFn, expr, 0));
    if (srcTyNode != null && srcTyNode.kind == NodeKind.TypeNamed && srcTyNode.hasName(String.fromCString("__union" as usize))) {
      return;
    }
    if (srcTyNode != null && srcTyNode.kind == NodeKind.TypeNamed && srcTyNode.firstChild == null) {
      let srcCls = this.findClass(srcTyNode.nameView());
      if (srcCls != null && !this.isSubclassOf(srcCls, targetCls) && !this.isSubclassOf(targetCls, srcCls)) {
        return;
      }
    }
    let r = targetCls.root;
    let line = n.line;
    let col = n.col;
    let tmp = this.freshDcName();

    let letNode = makeLetView(tmp, expr, line, col);
    let nonNull = newNode(NodeKind.Binary, line, col);
    nonNull.op = TK_NEQ;
    nonNull.left = makeIdentView(tmp, line, col);
    nonNull.right = newNode(NodeKind.Null, line, col);

    let cond: AstNode = nonNull;
    if (r != null && r.isPoly != 0) {
      let tagCond = this.buildTagCheckCond(tmp, r, targetCls, line, col);
      if (tagCond != null) {
        let andNode = newNode(NodeKind.Binary, line, col);
        andNode.op = TK_ANDAND;
        andNode.left = nonNull;
        andNode.right = tagCond;
        cond = andNode;
      }
    }

    let okCast = newNode(NodeKind.Cast, line, col);
    okCast.op = 0;
    okCast.left = makeIdentView(tmp, line, col);
    okCast.typeNode = makeTypeView(targetCls.name, line, col);

    let tern = newNode(NodeKind.Ternary, line, col);
    tern.left = cond;
    tern.right = okCast;
    tern.extra = newNode(NodeKind.Null, line, col);

    n.kind = NodeKind.Block;
    n.op = 0;
    n.intVal = 0;
    n.namePtr = 0;
    n.nameLen = 0;
    n.left = null;
    n.right = null;
    n.extra = null;
    n.typeNode = null;
    n.firstChild = null;
    appendChild(n, letNode);
    appendChild(n, tern);
  }

  private rewriteProgram(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let body = d.right;
      if (d.kind == NodeKind.Fn && body != null && !this.isDispatcherFn(d)) {
        this.scopeDepth += 1;
        let p = d.firstChild;
        while (p != null) {
          if (p.kind == NodeKind.Param) this.pushLocal(p.nameView(), p.typeNode, null, this.scopeDepth);
          p = p.next;
        }
        this.walkNode(d, body, 0);
        this.popLocalsAt(this.scopeDepth);
        this.scopeDepth -= 1;
      } else if (d.kind == NodeKind.GlobalLet && body != null) {
        this.walkNode(null, body, 0);
      }
      cur = d.next;
    }
  }

  public run(): void {
    let clsCount = this.collectClasses();
    if (clsCount > 0) {
      this.collectMethods();
    }
    this.markPolymorphicHierarchies();
    if (this.hasSuperCalls != 0) {
      if (clsCount > 0) {
        this.ensureSuperReceivers();
      }
      this.rewriteSuperCallsInProgram();
    }
    if (clsCount <= 0) return;
    if (this.anyPoly == 0 && this.hasSuperCalls == 0 && this.hasSafeCasts == 0) return;
    if (this.anyPoly != 0) {
      this.prepareHierarchies();
      this.generateDispatchers();
    }
    this.rewriteProgram();
  }
}

export function lowerVirtualDispatch(prog: AstNode): void {
  let pass = new VirtualDispatchPass(prog);
  pass.run();
}
