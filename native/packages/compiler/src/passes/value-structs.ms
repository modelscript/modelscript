// SPDX-License-Identifier: AGPL-3.0-or-later
// Value semantics for `struct` declarations: copying a value struct copies its contents instead of sharing a reference.
//
// Representation is unchanged (a pointer to storage), so this pass makes the *semantics* those of a value:
// whenever an lvalue of value-struct type is bound (`let b = a`, `x = a`, argument, return, record / array
// element) it is wrapped in a call to a generated `<Struct>__vclone` function that allocates a fresh copy
// (recursively for nested value structs). Fresh temporaries (literals, call results) are not copied, and the
// method receiver is always passed by reference so methods mutate the variable they are called on.
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  DECL_FLAG_RC_MANAGED,
  NodeKind,
  appendChild,
  makeBool,
  makeCall,
  makeIdent,
  makeIdentView,
  makeInt,
  makeLetView,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";
import { TK_BANG, TK_EQ, TK_EQEQ, TK_LT, TK_NEQ, TK_PLUSEQ } from "../parse/tokens";
import { findConcreteDecl, inferExprTypeNodeRef } from "./monomorph";

function hasAnnotation(decl: AstNode, name: String): bool {
  let a = decl.extra;
  while (a != null) {
    let an = a;
    if (an.hasName(name)) return true;
    a = an.next;
  }
  return false;
}

function isValueDecl(d: AstNode?): bool {
  if (d == null) return false;
  if (d.kind != NodeKind.Struct) return false;
  if (hasAnnotation(d, String.fromCString("reference" as usize))) return false;
  return true;
}

function isLvalue(e: AstNode): bool {
  return e.kind == NodeKind.Ident || e.kind == NodeKind.Member || e.kind == NodeKind.Index;
}

function parseVariantFieldTag(name: String): i32 {
  let len = name.len as i32;
  if (len < 5) return -1;
  unsafe { if ((name.data[0] as i32) != '_' || (name.data[1] as i32) != 'v') return -1; }
  let i = 2;
  let tag = 0;
  let tagDigits = 0;
  while (i < len) {
    unsafe { let c = name.data[i] as i32;
    if (c >= '0' && c <= '9') {
      tag = tag * 10 + (c - '0');
      tagDigits += 1;
      i += 1;
    } else {
      break;
    } }
  }
  unsafe { if (tagDigits == 0 || i >= len || (name.data[i] as i32) != '_') return -1; }
  i += 1;
  let idxDigits = 0;
  while (i < len) {
    unsafe { let c = name.data[i] as i32;
    if (c >= '0' && c <= '9') {
      idxDigits += 1;
      i += 1;
    } else {
      return -1;
    } }
  }
  if (idxDigits == 0) return -1;
  return tag;
}

function isCompactTaggedEnumStruct(d: AstNode): bool {
  return d.kind == NodeKind.Struct && hasAnnotation(d, String.fromCString("__compact_enum" as usize));
}

function parseCompactOverlayTag(candName: String, enumName: String): i32 {
  let prefixLen = (enumName.len as i32) + 3; // "<enumName>__v"
  let cLen = candName.len as i32;
  if (cLen <= prefixLen) return -1;
  if (!candName.startsWith(enumName)) return -1;
  let el = enumName.len as i32;
  unsafe { if ((candName.data[el] as i32) != '_' || (candName.data[el + 1] as i32) != '_' || (candName.data[el + 2] as i32) != 'v') {
    return -1;
  } }
  let tag = 0;
  let i = prefixLen;
  while (i < cLen) {
    unsafe { let ch = candName.data[i] as i32;
    if (ch < '0' || ch > '9') return -1;
    tag = tag * 10 + (ch - '0'); }
    i += 1;
  }
  return tag;
}

function isTaggedEnumStruct(d: AstNode): bool {
  let f = d.firstChild;
  while (f != null && f.kind != NodeKind.Field) f = f.next;
  if (f == null) return false;
  if (!f.hasName(String.fromCString("tag" as usize))) return false;
  let ttn = f.typeNode;
  if (ttn == null || ttn.kind != NodeKind.TypeNamed || !ttn.hasName(String.fromCString("i32" as usize))) return false;
  let hasVariantField = false;
  let cur = f.next;
  while (cur != null) {
    if (cur.kind == NodeKind.Field) {
      if (parseVariantFieldTag(cur.nameView()) < 0) return false;
      hasVariantField = true;
    }
    cur = cur.next;
  }
  return hasVariantField;
}

function hasEarlierFieldWithTag(d: AstNode, stopAt: AstNode, tag: i32): bool {
  let cur = d.firstChild;
  while (cur != null && cur != stopAt) {
    if (cur.kind == NodeKind.Field && parseVariantFieldTag(cur.nameView()) == tag) return true;
    cur = cur.next;
  }
  return false;
}

function suffixName(d: AstNode, suffix: String): String {
  let slen = suffix.len as i32;
  let total = d.nameLen + slen;
  unsafe { let buf = alloc((total + 1) as usize) as u8*;
  for (let i = 0; i < d.nameLen; i += 1) buf[i] = (d.namePtr as u8*)[i];
  for (let j = 0; j < slen; j += 1) buf[d.nameLen + j] = suffix.data[j];
  buf[total] = 0 as u8;
  return String.fromBytes(buf, total as isize); }
}

function cloneFnName(d: AstNode): String {
  return suffixName(d, String.fromCString("__vclone" as usize));
}

function boxCloneFnName(d: AstNode): String {
  return suffixName(d, String.fromCString("__vbox" as usize));
}

function eqFnName(d: AstNode): String {
  return suffixName(d, String.fromCString("__veq" as usize));
}

function hasNameSuffix(name: String, suffix: String): bool {
  let nlen = name.len as i32;
  let slen = suffix.len as i32;
  if (nlen <= slen) return false;
  let base = nlen - slen;
  for (let i = 0; i < slen; i += 1) {
    unsafe { if ((name.data[base + i] as i32) != (suffix.data[i] as i32)) return false; }
  }
  return true;
}

function isVboxCallExpr(e: AstNode): bool {
  if (e.kind != NodeKind.Call) return false;
  let cal = e.left;
  if (cal == null || cal.kind != NodeKind.Ident) return false;
  return hasNameSuffix(cal.nameView(), String.fromCString("__vbox" as usize));
}

function isVcloneCallForDecl(e: AstNode, d: AstNode): bool {
  if (e.kind != NodeKind.Call) return false;
  let cal = e.left;
  if (cal == null || cal.kind != NodeKind.Ident) return false;
  return cal.nameView().equals(cloneFnName(d));
}

function isVboxCallForDecl(e: AstNode, d: AstNode): bool {
  if (e.kind != NodeKind.Call) return false;
  let cal = e.left;
  if (cal == null || cal.kind != NodeKind.Ident) return false;
  return cal.nameView().equals(boxCloneFnName(d));
}

function makeTypeNode(d: AstNode, line: i32, col: i32): AstNode {
  return makeTypeView(d.nameView(), line, col);
}

function makeOptTypeNode(d: AstNode, line: i32, col: i32): AstNode {
  let opt = makeTypeView(String.fromCString("opt" as usize), line, col);
  appendChild(opt, makeTypeNode(d, line, col));
  return opt;
}

function isInlineArrayType(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (!ty.hasName(String.fromCString("__array" as usize))) return false;
  if (ty.firstChild == null) return false;
  let r = ty.right;
  return r != null && r.kind == NodeKind.Int;
}

class ValueDeclQueueNode {
  decl: AstNode;
  next: ValueDeclQueueNode?;
}

class ValueStructPass {
  private prog: AstNode;
  private cloneHead: ValueDeclQueueNode?;
  private cloneTail: ValueDeclQueueNode?;
  private boxCloneHead: ValueDeclQueueNode?;
  private boxCloneTail: ValueDeclQueueNode?;
  private eqHead: ValueDeclQueueNode?;
  private eqTail: ValueDeclQueueNode?;
  private eqIdxCounter: i32;
  private hasRcRetain: bool;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.cloneHead = null;
    this.cloneTail = null;
    this.boxCloneHead = null;
    this.boxCloneTail = null;
    this.eqHead = null;
    this.eqTail = null;
    this.eqIdxCounter = 0;
    this.hasRcRetain = false;
  }

  private hasFnNamed(name: String): bool {
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.hasName(name)) return true;
      cur = cur.next;
    }
    return false;
  }

  private isRcManagedClassName(name: String): bool {
    if (!this.hasRcRetain) return false;
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Class && cur.hasName(name) && (cur.op & DECL_FLAG_RC_MANAGED) != 0) {
        return true;
      }
      cur = cur.next;
    }
    return false;
  }

  private rcFieldKind(ty: AstNode?): i32 {
    // Returns 0 = not RC-managed, 1 = direct RC class, 2 = opt<RC class>.
    if (!this.hasRcRetain || ty == null) return 0;
    if (ty.kind == NodeKind.TypeNamed && ty.firstChild == null && ty.nameLen > 0) {
      return 1 if this.isRcManagedClassName(ty.nameView()) else 0;
    }
    let optName = String.fromCString("opt" as usize);
    if (ty.kind == NodeKind.TypeNamed && ty.hasName(optName) && ty.firstChild != null) {
      let inner = ty.firstChild;
      if (inner != null && inner.kind == NodeKind.TypeNamed && inner.firstChild == null && inner.nameLen > 0) {
        return 2 if this.isRcManagedClassName(inner.nameView()) else 0;
      }
    }
    return 0;
  }

  private makeRcRetainFieldStmt(objName: String, fieldName: String, isOpt: bool, line: i32, col: i32): AstNode {
    let blk = newNode(NodeKind.Block, line, col);
    let tmpName = String.fromCString("__rcf" as usize);
    let srcMem = newNode(NodeKind.Member, line, col);
    srcMem.left = makeIdentView(objName, line, col);
    srcMem.namePtr = fieldName.data as usize;
    srcMem.nameLen = fieldName.len as i32;
    appendChild(blk, makeLetView(tmpName, srcMem, line, col));

    let argCast = newNode(NodeKind.Cast, line, col);
    argCast.left = makeIdentView(tmpName, line, col);
    argCast.typeNode = makeType("usize" as usize, 5, line, col);
    let callNode = makeCall(makeIdent("rcRetain" as usize, 8, line, col), line, col);
    appendChild(callNode, argCast);
    let cs = newNode(NodeKind.ExprStmt, line, col);
    cs.left = callNode;

    let nonNull = newNode(NodeKind.Binary, line, col);
    nonNull.op = TK_NEQ;
    if (isOpt) {
      nonNull.left = makeIdentView(tmpName, line, col);
      nonNull.right = newNode(NodeKind.Null, line, col);
    } else {
      let chkCast = newNode(NodeKind.Cast, line, col);
      chkCast.left = makeIdentView(tmpName, line, col);
      chkCast.typeNode = makeType("usize" as usize, 5, line, col);
      nonNull.left = chkCast;
      nonNull.right = makeInt(0, line, col);
    }
    let thenBlk = newNode(NodeKind.Block, line, col);
    appendChild(thenBlk, cs);
    let guardIf = newNode(NodeKind.If, line, col);
    guardIf.left = nonNull;
    guardIf.right = thenBlk;
    appendChild(blk, guardIf);
    return blk;
  }

  private freshEqIdxName(): String {
    let b = new ByteBuffer(16);
    b.writeString("_ei" as u8*);
    b.writeDecimalI32(this.eqIdxCounter);
    this.eqIdxCounter += 1;
    return b.toView();
  }

  private freshCloneTmpName(): String {
    let b = new ByteBuffer(16);
    b.writeString("__vc" as u8*);
    b.writeDecimalI32(this.eqIdxCounter);
    this.eqIdxCounter += 1;
    return b.toView();
  }

  private valueDeclOfType(ty: AstNode?): AstNode? {
    if (ty == null) return null;
    if (ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return null;
    let d = findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Struct, ty.namePtr, ty.nameLen);
    if (d != null && isValueDecl(d)) return d;
    return null;
  }

  private optValueDeclOfType(ty: AstNode?): AstNode? {
    if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild == null) return null;
    if (!ty.hasName(String.fromCString("opt" as usize))) return null;
    return this.valueDeclOfType(ty.firstChild);
  }

  private structImplementsEq(d: AstNode): bool {
    let eqName = String.fromCString("Eq" as usize);
    let eqPrefix = String.fromCString("Eq__" as usize);
    let t = d.typeNode;
    while (t != null) {
      if (t.kind == NodeKind.TypeNamed) {
        let tv = t.nameView();
        if (tv.equals(eqName) || tv.startsWith(eqPrefix)) return true;
      }
      t = t.next;
    }
    let dName = d.nameView();
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Impl) {
        let cv = cur.nameView();
        if (cv.equals(eqName) || cv.startsWith(eqPrefix)) {
          let tn = cur.typeNode;
          if (tn != null && tn.kind == NodeKind.TypeNamed && tn.hasName(dName)) {
            return true;
          }
        }
      }
      cur = cur.next;
    }
    return false;
  }

  private inlineArrayNeedsDeepClone(ty: AstNode?, depth: i32): bool {
    if (!isInlineArrayType(ty) || ty == null || depth >= 16) return false;
    let elemTy = ty.firstChild;
    if (this.valueDeclOfType(elemTy) != null) return true;
    if (this.optValueDeclOfType(elemTy) != null) return true;
    return this.inlineArrayNeedsDeepClone(elemTy, depth + 1);
  }

  private makeOptCloneExpr(d: AstNode, arg: AstNode, line: i32, col: i32, boxed: bool): AstNode {
    if (arg.kind == NodeKind.Ident) {
      let uName = arg.nameView();
      let cond = newNode(NodeKind.Binary, line, col);
      cond.op = TK_NEQ;
      cond.left = makeIdentView(uName, line, col);
      cond.right = newNode(NodeKind.Null, line, col);
      let tern = newNode(NodeKind.Ternary, line, col);
      tern.left = cond;
      tern.right = this.makeBoxCloneCall(d, makeIdentView(uName, line, col), line, col) if boxed else this.makeCloneCall(d, makeIdentView(uName, line, col), line, col);
      tern.extra = newNode(NodeKind.Null, line, col);
      return tern;
    }
    let tmp = this.freshCloneTmpName();
    let blk = newNode(NodeKind.Block, line, col);
    arg.next = null;
    appendChild(blk, makeLetView(tmp, arg, line, col));
    let cond = newNode(NodeKind.Binary, line, col);
    cond.op = TK_NEQ;
    cond.left = makeIdentView(tmp, line, col);
    cond.right = newNode(NodeKind.Null, line, col);
    let tern = newNode(NodeKind.Ternary, line, col);
    tern.left = cond;
    tern.right = this.makeBoxCloneCall(d, makeIdentView(tmp, line, col), line, col) if boxed else this.makeCloneCall(d, makeIdentView(tmp, line, col), line, col);
    tern.extra = newNode(NodeKind.Null, line, col);
    appendChild(blk, tern);
    return blk;
  }

  private queueBoxClone(decl: AstNode): void {
    let q = this.boxCloneHead;
    while (q != null) {
      if (q.decl == decl) return;
      q = q.next;
    }
    let entry = ValueDeclQueueNode { decl: decl, next: null };
    let ct = this.boxCloneTail;
    if (ct == null) {
      this.boxCloneHead = entry;
      this.boxCloneTail = entry;
    } else {
      ct.next = entry;
      this.boxCloneTail = entry;
    }
  }

  private makeBoxCloneCall(d: AstNode, arg: AstNode, line: i32, col: i32): AstNode {
    this.queueBoxClone(d);
    let call = newNode(NodeKind.Call, line, col);
    call.left = makeIdentView(boxCloneFnName(d), line, col);
    appendChild(call, arg);
    return call;
  }

  private queueClone(decl: AstNode): void {
    let q = this.cloneHead;
    while (q != null) {
      if (q.decl == decl) return;
      q = q.next;
    }
    let entry = ValueDeclQueueNode { decl: decl, next: null };
    let ct = this.cloneTail;
    if (ct == null) {
      this.cloneHead = entry;
      this.cloneTail = entry;
    } else {
      ct.next = entry;
      this.cloneTail = entry;
    }
  }

  private makeCloneCall(d: AstNode, arg: AstNode, line: i32, col: i32): AstNode {
    this.queueClone(d);
    let call = newNode(NodeKind.Call, line, col);
    call.left = makeIdentView(cloneFnName(d), line, col);
    appendChild(call, arg);
    return call;
  }

  private queueEq(decl: AstNode): void {
    let q = this.eqHead;
    while (q != null) {
      if (q.decl == decl) return;
      q = q.next;
    }
    let entry = ValueDeclQueueNode { decl: decl, next: null };
    let et = this.eqTail;
    if (et == null) {
      this.eqHead = entry;
      this.eqTail = entry;
    } else {
      et.next = entry;
      this.eqTail = entry;
    }
  }

  private makeEqCall(d: AstNode, lhs: AstNode, rhs: AstNode, line: i32, col: i32): AstNode {
    if (d.hasName(String.fromCString("String" as usize))) {
      let call = newNode(NodeKind.Call, line, col);
      call.left = makeIdentView(String.fromCString("String_equals" as usize), line, col);
      lhs.next = null;
      rhs.next = null;
      appendChild(call, lhs);
      appendChild(call, rhs);
      return call;
    }
    this.queueEq(d);
    let call = newNode(NodeKind.Call, line, col);
    call.left = makeIdentView(eqFnName(d), line, col);
    lhs.next = null;
    rhs.next = null;
    appendChild(call, lhs);
    appendChild(call, rhs);
    return call;
  }

  private boxOptReturnIfNeeded(curFn: AstNode?, optRetD: AstNode, expr: AstNode?): AstNode? {
    if (expr == null) return null;
    let e = expr;
    if (e.kind == NodeKind.Null) return e;
    // The function epilogue copies non-null opt<ValueStruct> returns directly onto the caller's shadow stack,
    // so keep returned values shadow-stack allocated (`__vclone` / `RecordLit.op = 1`) instead of heap-boxing.
    if (isVboxCallForDecl(e, optRetD) && e.firstChild != null) {
      let cal = e.left;
      if (cal != null) {
        this.queueClone(optRetD);
        let cname = cloneFnName(optRetD);
        cal.namePtr = cname.data as usize;
        cal.nameLen = cname.len as i32;
      }
      return e;
    }
    if (isVboxCallExpr(e)) return e;
    if (isVcloneCallForDecl(e, optRetD) && e.firstChild != null) {
      return e;
    }
    if (e.kind == NodeKind.RecordLit) {
      return e;
    }
    if (e.kind == NodeKind.Ternary) {
      e.right = this.boxOptReturnIfNeeded(curFn, optRetD, e.right);
      e.extra = this.boxOptReturnIfNeeded(curFn, optRetD, e.extra);
      return e;
    }
    if (e.kind == NodeKind.Cast && e.left != null && this.optValueDeclOfType(e.typeNode) == optRetD) {
      e.left = this.boxOptReturnIfNeeded(curFn, optRetD, e.left);
      return e;
    }
    if (e.kind == NodeKind.Block && e.firstChild != null) {
      let prev: AstNode? = null;
      let cur = e.firstChild;
      while (cur != null && cur.next != null) {
        prev = cur;
        cur = cur.next;
      }
      if (cur != null) {
        let repl = this.boxOptReturnIfNeeded(curFn, optRetD, cur);
        if (repl != cur && repl != null) {
          repl.next = null;
          if (prev == null) e.firstChild = repl;
          else prev.next = repl;
        }
      }
      return e;
    }
    let ty = inferExprTypeNodeRef(this.prog, curFn, e, 0);
    let d = this.valueDeclOfType(ty);
    if (d == optRetD) {
      let next = e.next;
      e.next = null;
      let call = this.makeCloneCall(optRetD, e, e.line, e.col);
      call.next = next;
      return call;
    }
    let optD = this.optValueDeclOfType(ty);
    if (optD == optRetD && isLvalue(e)) {
      let next = e.next;
      e.next = null;
      let cloned = this.makeOptCloneExpr(optRetD, e, e.line, e.col, false);
      cloned.next = next;
      return cloned;
    }
    return e;
  }

  private copyIfNeeded(curFn: AstNode?, expr: AstNode?): AstNode? {
    if (expr == null) return null;
    let e = expr;
    if (!isLvalue(e)) return e;
    let ty = inferExprTypeNodeRef(this.prog, curFn, e, 0);
    let d = this.valueDeclOfType(ty);
    if (d != null) {
      let next = e.next;
      e.next = null;
      let call = this.makeCloneCall(d, e, e.line, e.col);
      call.next = next;
      return call;
    }
    let optD = this.optValueDeclOfType(ty);
    if (optD != null) {
      let next = e.next;
      e.next = null;
      let cloned = this.makeOptCloneExpr(optD, e, e.line, e.col, true);
      cloned.next = next;
      return cloned;
    }
    return e;
  }

  private rewriteArgs(curFn: AstNode?, call: AstNode): void {
    let prev: AstNode? = null;
    let cur = call.firstChild;
    while (cur != null) {
      let next = cur.next;
      let repl = this.copyIfNeeded(curFn, cur);
      if (repl != cur && repl != null) {
        repl.next = next;
        if (prev == null) call.firstChild = repl;
        else prev.next = repl;
      }
      prev = repl;
      cur = next;
    }
  }

  private walk(curFn: AstNode?, node: AstNode?, depth: i32): void {
    let p = node;
    while (p != null && depth < 200) {
      let n = p;
      let l = n.left;
      if (l != null) this.walk(curFn, l, depth + 1);
      let r = n.right;
      if (r != null) this.walk(curFn, r, depth + 1);
      let ex = n.extra;
      if (ex != null && (n.kind == NodeKind.If || n.kind == NodeKind.Ternary || n.kind == NodeKind.For)) {
        this.walk(curFn, ex, depth + 1);
      }
      let fc = n.firstChild;
      if (fc != null) this.walk(curFn, fc, depth + 1);
      if (n.kind == NodeKind.Let) {
        let nr = n.right;
        if (nr != null) {
          if (n.typeNode == null && isLvalue(nr)) {
            let origTy = inferExprTypeNodeRef(this.prog, curFn, nr, 0);
            let origDecl = this.valueDeclOfType(origTy);
            if (origDecl != null) n.typeNode = makeTypeNode(origDecl, n.line, n.col);
          }
          n.right = this.copyIfNeeded(curFn, nr);
        }
      } else if (n.kind == NodeKind.Assign && n.op == TK_EQ) {
        let nr = n.right;
        if (nr != null) n.right = this.copyIfNeeded(curFn, nr);
      } else if (n.kind == NodeKind.Return) {
        let nl = n.left;
        if (nl != null) {
          let optRetD = this.optValueDeclOfType(curFn.extra) if curFn != null else null;
          if (optRetD != null) {
            n.left = this.boxOptReturnIfNeeded(curFn, optRetD, nl);
          } else {
            n.left = this.copyIfNeeded(curFn, nl);
          }
        }
      } else if (n.kind == NodeKind.Prop) {
        let nr = n.right;
        if (nr != null) n.right = this.copyIfNeeded(curFn, nr);
      } else if (n.kind == NodeKind.Ternary) {
        let nr = n.right;
        if (nr != null) n.right = this.copyIfNeeded(curFn, nr);
        let ex = n.extra;
        if (ex != null) n.extra = this.copyIfNeeded(curFn, ex);
      } else if (n.kind == NodeKind.ArrayLit && n.firstChild != null) {
        this.rewriteArgs(curFn, n);
      } else if (n.kind == NodeKind.Call && n.firstChild != null) {
        this.rewriteArgs(curFn, n);
      } else if (n.kind == NodeKind.Binary && (n.op == TK_EQEQ || n.op == TK_NEQ)) {
        let nl = n.left;
        let nr = n.right;
        if (nl != null && nr != null) {
          let lt = inferExprTypeNodeRef(this.prog, curFn, nl, 0);
          let rt = inferExprTypeNodeRef(this.prog, curFn, nr, 0);
          let ld = this.valueDeclOfType(lt);
          let rd = this.valueDeclOfType(rt);
          if (ld != null && ld == rd && !this.structImplementsEq(ld)) {
            let isNeq = n.op == TK_NEQ;
            let call = this.makeEqCall(ld, nl, nr, n.line, n.col);
            if (isNeq) {
              n.kind = NodeKind.Unary;
              n.op = TK_BANG;
              n.left = call;
              n.right = null;
            } else {
              n.kind = NodeKind.Call;
              n.op = 0;
              n.left = call.left;
              n.right = null;
              n.firstChild = call.firstChild;
            }
          }
        }
      }
      p = n.next;
    }
  }

  private emitFieldEqCheck(
    lhs: AstNode,
    rhs: AstNode,
    ty: AstNode?,
    targetBlk: AstNode,
    line: i32,
    col: i32,
    depth: i32
  ): void {
    if (isInlineArrayType(ty) && ty != null && depth < 16) {
      let arrLenNode = ty.right;
      let arrLen = arrLenNode.intVal if arrLenNode != null else 0;
      if (arrLen <= 0) return;
      let elemTy = ty.firstChild;
      let idxName = this.freshEqIdxName();

      let forN = newNode(NodeKind.For, line, col);
      forN.extra = makeLetView(idxName, makeInt(0, line, col), line, col);
      let cond = newNode(NodeKind.Binary, line, col);
      cond.op = TK_LT;
      cond.left = makeIdentView(idxName, line, col);
      cond.right = makeInt(arrLen, line, col);
      forN.left = cond;
      let step = newNode(NodeKind.Assign, line, col);
      step.op = TK_PLUSEQ;
      step.left = makeIdentView(idxName, line, col);
      step.right = makeInt(1, line, col);
      forN.right = step;

      let loopBlk = newNode(NodeKind.Block, line, col);
      let idxLhs = newNode(NodeKind.Index, line, col);
      idxLhs.left = lhs;
      idxLhs.right = makeIdentView(idxName, line, col);
      let idxRhs = newNode(NodeKind.Index, line, col);
      idxRhs.left = rhs;
      idxRhs.right = makeIdentView(idxName, line, col);
      this.emitFieldEqCheck(idxLhs, idxRhs, elemTy, loopBlk, line, col, depth + 1);
      forN.firstChild = loopBlk;
      appendChild(targetBlk, forN);
      return;
    }

    let inner = this.valueDeclOfType(ty);
    let neqCond: AstNode? = null;
    if (inner != null && !this.structImplementsEq(inner)) {
      let eqCall = this.makeEqCall(inner, lhs, rhs, line, col);
      let notEq = newNode(NodeKind.Unary, line, col);
      notEq.op = TK_BANG;
      notEq.left = eqCall;
      neqCond = notEq;
    } else {
      let binNeq = newNode(NodeKind.Binary, line, col);
      binNeq.op = TK_NEQ;
      binNeq.left = lhs;
      binNeq.right = rhs;
      neqCond = binNeq;
    }
    let retFalse = newNode(NodeKind.Return, line, col);
    retFalse.left = makeBool(0, line, col);
    let falseBlk = newNode(NodeKind.Block, line, col);
    appendChild(falseBlk, retFalse);
    let ifNeq = newNode(NodeKind.If, line, col);
    ifNeq.left = neqCond;
    ifNeq.right = falseBlk;
    appendChild(targetBlk, ifNeq);
  }

  private emitEqFn(d: AstNode): void {
    let line = d.line;
    let col = d.col;
    let fn = newNode(NodeKind.Fn, line, col);
    let eqName = eqFnName(d);
    fn.namePtr = eqName.data as usize;
    fn.nameLen = eqName.len as i32;

    let pa = newNode(NodeKind.Param, line, col);
    pa.namePtr = "a" as usize;
    pa.nameLen = 1;
    pa.typeNode = makeTypeNode(d, line, col);
    appendChild(fn, pa);

    let pb = newNode(NodeKind.Param, line, col);
    pb.namePtr = "b" as usize;
    pb.nameLen = 1;
    pb.typeNode = makeTypeNode(d, line, col);
    appendChild(fn, pb);

    let boolTy = newNode(NodeKind.TypeNamed, line, col);
    boolTy.namePtr = "bool" as usize;
    boolTy.nameLen = 4;
    fn.extra = boolTy;

    if (isCompactTaggedEnumStruct(d)) {
      let blk = newNode(NodeKind.Block, line, col);
      let aTag0 = newNode(NodeKind.Member, line, col);
      aTag0.left = makeIdent("a" as usize, 1, line, col);
      aTag0.namePtr = "tag" as usize;
      aTag0.nameLen = 3;
      let bTag0 = newNode(NodeKind.Member, line, col);
      bTag0.left = makeIdent("b" as usize, 1, line, col);
      bTag0.namePtr = "tag" as usize;
      bTag0.nameLen = 3;
      let tagNeq = newNode(NodeKind.Binary, line, col);
      tagNeq.op = TK_NEQ;
      tagNeq.left = aTag0;
      tagNeq.right = bTag0;
      let retFalse = newNode(NodeKind.Return, line, col);
      retFalse.left = makeBool(0, line, col);
      let falseBlk = newNode(NodeKind.Block, line, col);
      appendChild(falseBlk, retFalse);
      let ifTagNeq = newNode(NodeKind.If, line, col);
      ifTagNeq.left = tagNeq;
      ifTagNeq.right = falseBlk;
      appendChild(blk, ifTagNeq);

      let enumName = d.nameView();
      let ov = this.prog.firstChild;
      while (ov != null) {
        if (ov.kind == NodeKind.Struct) {
          let tag = parseCompactOverlayTag(ov.nameView(), enumName);
          if (tag >= 0) {
            let tagBlk = newNode(NodeKind.Block, line, col);
            let caName = String.fromCString("__ca" as usize);
            let cbName = String.fromCString("__cb" as usize);
            let castA = newNode(NodeKind.Cast, line, col);
            castA.left = makeIdent("a" as usize, 1, line, col);
            castA.typeNode = makeTypeView(ov.nameView(), line, col);
            let caLet = makeLetView(caName, castA, line, col);
            caLet.typeNode = makeTypeView(ov.nameView(), line, col);
            appendChild(tagBlk, caLet);

            let castB = newNode(NodeKind.Cast, line, col);
            castB.left = makeIdent("b" as usize, 1, line, col);
            castB.typeNode = makeTypeView(ov.nameView(), line, col);
            let cbLet = makeLetView(cbName, castB, line, col);
            cbLet.typeNode = makeTypeView(ov.nameView(), line, col);
            appendChild(tagBlk, cbLet);

            let hasTagField = false;
            let g = ov.firstChild;
            while (g != null) {
              if (g.kind == NodeKind.Field && parseVariantFieldTag(g.nameView()) == tag) {
                let ma = newNode(NodeKind.Member, line, col);
                ma.left = makeIdentView(caName, line, col);
                ma.namePtr = g.namePtr;
                ma.nameLen = g.nameLen;
                let mb = newNode(NodeKind.Member, line, col);
                mb.left = makeIdentView(cbName, line, col);
                mb.namePtr = g.namePtr;
                mb.nameLen = g.nameLen;
                this.emitFieldEqCheck(ma, mb, g.typeNode, tagBlk, line, col, 0);
                hasTagField = true;
              }
              g = g.next;
            }
            if (hasTagField) {
              let retTagTrue = newNode(NodeKind.Return, line, col);
              retTagTrue.left = makeBool(1, line, col);
              appendChild(tagBlk, retTagTrue);
              let aTag = newNode(NodeKind.Member, line, col);
              aTag.left = makeIdent("a" as usize, 1, line, col);
              aTag.namePtr = "tag" as usize;
              aTag.nameLen = 3;
              let tagEq = newNode(NodeKind.Binary, line, col);
              tagEq.op = TK_EQEQ;
              tagEq.left = aTag;
              tagEq.right = makeInt(tag, line, col);
              let ifTag = newNode(NodeKind.If, line, col);
              ifTag.left = tagEq;
              ifTag.right = tagBlk;
              appendChild(blk, ifTag);
            }
          }
        }
        ov = ov.next;
      }

      let retTrue = newNode(NodeKind.Return, line, col);
      retTrue.left = makeBool(1, line, col);
      appendChild(blk, retTrue);
      fn.right = blk;
      appendChild(this.prog, fn);
      return;
    }

    if (isTaggedEnumStruct(d)) {
      let blk = newNode(NodeKind.Block, line, col);
      // if (a.tag != b.tag) { return false; }
      let aTag0 = newNode(NodeKind.Member, line, col);
      aTag0.left = makeIdent("a" as usize, 1, line, col);
      aTag0.namePtr = "tag" as usize;
      aTag0.nameLen = 3;
      let bTag0 = newNode(NodeKind.Member, line, col);
      bTag0.left = makeIdent("b" as usize, 1, line, col);
      bTag0.namePtr = "tag" as usize;
      bTag0.nameLen = 3;
      let tagNeq = newNode(NodeKind.Binary, line, col);
      tagNeq.op = TK_NEQ;
      tagNeq.left = aTag0;
      tagNeq.right = bTag0;
      let retFalse = newNode(NodeKind.Return, line, col);
      retFalse.left = makeBool(0, line, col);
      let falseBlk = newNode(NodeKind.Block, line, col);
      appendChild(falseBlk, retFalse);
      let ifTagNeq = newNode(NodeKind.If, line, col);
      ifTagNeq.left = tagNeq;
      ifTagNeq.right = falseBlk;
      appendChild(blk, ifTagNeq);

      // Compare only active variant's `_v<tag>_*` payload fields.
      let f = d.firstChild;
      while (f != null) {
        let fnode = f;
        if (fnode.kind == NodeKind.Field) {
          let tag = parseVariantFieldTag(fnode.nameView());
          if (tag >= 0 && !hasEarlierFieldWithTag(d, fnode, tag)) {
            let tagBlk = newNode(NodeKind.Block, line, col);
            let hasTagField = false;
            let g: AstNode? = fnode;
            while (g != null) {
              let gnode = g;
              if (gnode.kind == NodeKind.Field && parseVariantFieldTag(gnode.nameView()) == tag) {
                let ma = newNode(NodeKind.Member, line, col);
                ma.left = makeIdent("a" as usize, 1, line, col);
                ma.namePtr = gnode.namePtr;
                ma.nameLen = gnode.nameLen;
                let mb = newNode(NodeKind.Member, line, col);
                mb.left = makeIdent("b" as usize, 1, line, col);
                mb.namePtr = gnode.namePtr;
                mb.nameLen = gnode.nameLen;
                this.emitFieldEqCheck(ma, mb, gnode.typeNode, tagBlk, line, col, 0);
                hasTagField = true;
              }
              g = gnode.next;
            }
            if (hasTagField) {
              let retTagTrue = newNode(NodeKind.Return, line, col);
              retTagTrue.left = makeBool(1, line, col);
              appendChild(tagBlk, retTagTrue);
              let aTag = newNode(NodeKind.Member, line, col);
              aTag.left = makeIdent("a" as usize, 1, line, col);
              aTag.namePtr = "tag" as usize;
              aTag.nameLen = 3;
              let tagEq = newNode(NodeKind.Binary, line, col);
              tagEq.op = TK_EQEQ;
              tagEq.left = aTag;
              tagEq.right = makeInt(tag, line, col);
              let ifTag = newNode(NodeKind.If, line, col);
              ifTag.left = tagEq;
              ifTag.right = tagBlk;
              appendChild(blk, ifTag);
            }
          }
        }
        f = fnode.next;
      }

      let retTrue = newNode(NodeKind.Return, line, col);
      retTrue.left = makeBool(1, line, col);
      appendChild(blk, retTrue);
      fn.right = blk;
      appendChild(this.prog, fn);
      return;
    }

    let blk = newNode(NodeKind.Block, line, col);
    let f = d.firstChild;
    while (f != null) {
      let fnode = f;
      if (fnode.kind == NodeKind.Field) {
        let ma = newNode(NodeKind.Member, line, col);
        ma.left = makeIdent("a" as usize, 1, line, col);
        ma.namePtr = fnode.namePtr;
        ma.nameLen = fnode.nameLen;
        let mb = newNode(NodeKind.Member, line, col);
        mb.left = makeIdent("b" as usize, 1, line, col);
        mb.namePtr = fnode.namePtr;
        mb.nameLen = fnode.nameLen;
        this.emitFieldEqCheck(ma, mb, fnode.typeNode, blk, line, col, 0);
      }
      f = fnode.next;
    }
    let retTrue = newNode(NodeKind.Return, line, col);
    retTrue.left = makeBool(1, line, col);
    appendChild(blk, retTrue);
    fn.right = blk;
    appendChild(this.prog, fn);
  }

  private emitFieldArrayDeepClone(
    dstLhs: AstNode,
    srcRhs: AstNode,
    ty: AstNode?,
    targetBlk: AstNode,
    line: i32,
    col: i32,
    depth: i32
  ): void {
    if (isInlineArrayType(ty) && ty != null && depth < 16) {
      let arrLenNode = ty.right;
      let arrLen = arrLenNode.intVal if arrLenNode != null else 0;
      if (arrLen <= 0) return;
      let elemTy = ty.firstChild;
      let idxName = this.freshEqIdxName();

      let forN = newNode(NodeKind.For, line, col);
      forN.extra = makeLetView(idxName, makeInt(0, line, col), line, col);
      let cond = newNode(NodeKind.Binary, line, col);
      cond.op = TK_LT;
      cond.left = makeIdentView(idxName, line, col);
      cond.right = makeInt(arrLen, line, col);
      forN.left = cond;
      let step = newNode(NodeKind.Assign, line, col);
      step.op = TK_PLUSEQ;
      step.left = makeIdentView(idxName, line, col);
      step.right = makeInt(1, line, col);
      forN.right = step;

      let loopBlk = newNode(NodeKind.Block, line, col);
      let idxDst = newNode(NodeKind.Index, line, col);
      idxDst.left = dstLhs;
      idxDst.right = makeIdentView(idxName, line, col);
      let idxSrc = newNode(NodeKind.Index, line, col);
      idxSrc.left = srcRhs;
      idxSrc.right = makeIdentView(idxName, line, col);
      this.emitFieldArrayDeepClone(idxDst, idxSrc, elemTy, loopBlk, line, col, depth + 1);
      forN.firstChild = loopBlk;
      appendChild(targetBlk, forN);
      return;
    }

    let inner = this.valueDeclOfType(ty);
    if (inner != null) {
      let asg = newNode(NodeKind.Assign, line, col);
      asg.op = TK_EQ;
      asg.left = dstLhs;
      asg.right = this.makeCloneCall(inner, srcRhs, line, col);
      let es = newNode(NodeKind.ExprStmt, line, col);
      es.left = asg;
      appendChild(targetBlk, es);
      return;
    }

    let optInner = this.optValueDeclOfType(ty);
    if (optInner != null) {
      let asg = newNode(NodeKind.Assign, line, col);
      asg.op = TK_EQ;
      asg.left = dstLhs;
      asg.right = this.makeOptCloneExpr(optInner, srcRhs, line, col, true);
      let es = newNode(NodeKind.ExprStmt, line, col);
      es.left = asg;
      appendChild(targetBlk, es);
    }
  }

  private emitCloneFn(d: AstNode, boxed: bool): void {
    let line = d.line;
    let col = d.col;
    let fn = newNode(NodeKind.Fn, line, col);
    let cname = boxCloneFnName(d) if boxed else cloneFnName(d);
    fn.namePtr = cname.data as usize;
    fn.nameLen = cname.len as i32;

    let param = newNode(NodeKind.Param, line, col);
    param.namePtr = "src" as usize;
    param.nameLen = 3;
    param.typeNode = makeTypeNode(d, line, col);
    appendChild(fn, param);
    fn.extra = makeOptTypeNode(d, line, col) if boxed else makeTypeNode(d, line, col);

    if (isCompactTaggedEnumStruct(d)) {
      let blk = newNode(NodeKind.Block, line, col);
      let enumName = d.nameView();
      let ov = this.prog.firstChild;
      while (ov != null) {
        if (ov.kind == NodeKind.Struct) {
          let tag = parseCompactOverlayTag(ov.nameView(), enumName);
          if (tag >= 0) {
            let tagBlk = newNode(NodeKind.Block, line, col);
            let crName = String.fromCString("__cr" as usize);
            let coName = String.fromCString("__co" as usize);
            let csName = String.fromCString("__cs" as usize);

            let rec = newNode(NodeKind.RecordLit, line, col);
            if (boxed) rec.op = 2;
            rec.left = makeIdentView(enumName, line, col);
            let pTag = newNode(NodeKind.Prop, line, col);
            pTag.namePtr = "tag" as usize;
            pTag.nameLen = 3;
            let srcTagProp = newNode(NodeKind.Member, line, col);
            srcTagProp.left = makeIdent("src" as usize, 3, line, col);
            srcTagProp.namePtr = "tag" as usize;
            srcTagProp.nameLen = 3;
            pTag.right = srcTagProp;
            appendChild(rec, pTag);

            let crLet = makeLetView(crName, rec, line, col);
            crLet.typeNode = makeTypeView(enumName, line, col);
            appendChild(tagBlk, crLet);

            let castCo = newNode(NodeKind.Cast, line, col);
            castCo.left = makeIdentView(crName, line, col);
            castCo.typeNode = makeTypeView(ov.nameView(), line, col);
            let coLet = makeLetView(coName, castCo, line, col);
            coLet.typeNode = makeTypeView(ov.nameView(), line, col);
            appendChild(tagBlk, coLet);

            let castCs = newNode(NodeKind.Cast, line, col);
            castCs.left = makeIdent("src" as usize, 3, line, col);
            castCs.typeNode = makeTypeView(ov.nameView(), line, col);
            let csLet = makeLetView(csName, castCs, line, col);
            csLet.typeNode = makeTypeView(ov.nameView(), line, col);
            appendChild(tagBlk, csLet);

            let g = ov.firstChild;
            while (g != null) {
              if (g.kind == NodeKind.Field && parseVariantFieldTag(g.nameView()) == tag) {
                let dstMem = newNode(NodeKind.Member, line, col);
                dstMem.left = makeIdentView(coName, line, col);
                dstMem.namePtr = g.namePtr;
                dstMem.nameLen = g.nameLen;
                let srcMem = newNode(NodeKind.Member, line, col);
                srcMem.left = makeIdentView(csName, line, col);
                srcMem.namePtr = g.namePtr;
                srcMem.nameLen = g.nameLen;
                let inner = this.valueDeclOfType(g.typeNode);
                let optInner = this.optValueDeclOfType(g.typeNode);
                let rhsVal: AstNode = srcMem;
                if (inner != null) rhsVal = this.makeCloneCall(inner, srcMem, line, col);
                else if (optInner != null) rhsVal = this.makeOptCloneExpr(optInner, srcMem, line, col, true);
                let asg = newNode(NodeKind.Assign, line, col);
                asg.op = TK_EQ;
                asg.left = dstMem;
                asg.right = rhsVal;
                let es = newNode(NodeKind.ExprStmt, line, col);
                es.left = asg;
                appendChild(tagBlk, es);

                let rcKind = this.rcFieldKind(g.typeNode);
                if (rcKind > 0) {
                  appendChild(tagBlk, this.makeRcRetainFieldStmt(csName, g.nameView(), rcKind == 2, line, col));
                }

                if (this.inlineArrayNeedsDeepClone(g.typeNode, 0)) {
                  let dstArr = newNode(NodeKind.Member, line, col);
                  dstArr.left = makeIdentView(coName, line, col);
                  dstArr.namePtr = g.namePtr;
                  dstArr.nameLen = g.nameLen;
                  let srcArr = newNode(NodeKind.Member, line, col);
                  srcArr.left = makeIdentView(csName, line, col);
                  srcArr.namePtr = g.namePtr;
                  srcArr.nameLen = g.nameLen;
                  this.emitFieldArrayDeepClone(dstArr, srcArr, g.typeNode, tagBlk, line, col, 0);
                }
              }
              g = g.next;
            }

            let retCr = newNode(NodeKind.Return, line, col);
            retCr.left = makeIdentView(crName, line, col);
            appendChild(tagBlk, retCr);

            let srcTagCond = newNode(NodeKind.Member, line, col);
            srcTagCond.left = makeIdent("src" as usize, 3, line, col);
            srcTagCond.namePtr = "tag" as usize;
            srcTagCond.nameLen = 3;
            let tagEq = newNode(NodeKind.Binary, line, col);
            tagEq.op = TK_EQEQ;
            tagEq.left = srcTagCond;
            tagEq.right = makeInt(tag, line, col);
            let ifTag = newNode(NodeKind.If, line, col);
            ifTag.left = tagEq;
            ifTag.right = tagBlk;
            appendChild(blk, ifTag);
          }
        }
        ov = ov.next;
      }

      let defRec = newNode(NodeKind.RecordLit, line, col);
      if (boxed) defRec.op = 2;
      defRec.left = makeIdentView(enumName, line, col);
      let defTag = newNode(NodeKind.Prop, line, col);
      defTag.namePtr = "tag" as usize;
      defTag.nameLen = 3;
      let defSrcTag = newNode(NodeKind.Member, line, col);
      defSrcTag.left = makeIdent("src" as usize, 3, line, col);
      defSrcTag.namePtr = "tag" as usize;
      defSrcTag.nameLen = 3;
      defTag.right = defSrcTag;
      appendChild(defRec, defTag);
      let retDef = newNode(NodeKind.Return, line, col);
      retDef.left = defRec;
      appendChild(blk, retDef);
      fn.right = blk;
      appendChild(this.prog, fn);
      return;
    }

    if (isTaggedEnumStruct(d)) {
      let blk = newNode(NodeKind.Block, line, col);
      let f = d.firstChild;
      while (f != null) {
        let fnode = f;
        if (fnode.kind == NodeKind.Field) {
          let tag = parseVariantFieldTag(fnode.nameView());
          if (tag >= 0 && !hasEarlierFieldWithTag(d, fnode, tag)) {
            let rec = newNode(NodeKind.RecordLit, line, col);
            if (boxed) rec.op = 2;
            rec.left = makeIdentView(d.nameView(), line, col);
            let pTag = newNode(NodeKind.Prop, line, col);
            pTag.namePtr = "tag" as usize;
            pTag.nameLen = 3;
            let srcTagProp = newNode(NodeKind.Member, line, col);
            srcTagProp.left = makeIdent("src" as usize, 3, line, col);
            srcTagProp.namePtr = "tag" as usize;
            srcTagProp.nameLen = 3;
            pTag.right = srcTagProp;
            appendChild(rec, pTag);

            let g: AstNode? = fnode;
            while (g != null) {
              let gnode = g;
              if (gnode.kind == NodeKind.Field && parseVariantFieldTag(gnode.nameView()) == tag) {
                let prop = newNode(NodeKind.Prop, line, col);
                prop.namePtr = gnode.namePtr;
                prop.nameLen = gnode.nameLen;
                let mem = newNode(NodeKind.Member, line, col);
                mem.left = makeIdent("src" as usize, 3, line, col);
                mem.namePtr = gnode.namePtr;
                mem.nameLen = gnode.nameLen;
                let inner = this.valueDeclOfType(gnode.typeNode);
                if (inner != null) prop.right = this.makeCloneCall(inner, mem, line, col);
                else prop.right = mem;
                appendChild(rec, prop);
              }
              g = gnode.next;
            }

            let srcTagCond = newNode(NodeKind.Member, line, col);
            srcTagCond.left = makeIdent("src" as usize, 3, line, col);
            srcTagCond.namePtr = "tag" as usize;
            srcTagCond.nameLen = 3;
            let tagEq = newNode(NodeKind.Binary, line, col);
            tagEq.op = TK_EQEQ;
            tagEq.left = srcTagCond;
            tagEq.right = makeInt(tag, line, col);
            let retRec = newNode(NodeKind.Return, line, col);
            retRec.left = rec;
            let tagBlk = newNode(NodeKind.Block, line, col);
            let rg: AstNode? = fnode;
            while (rg != null) {
              let rgnode = rg;
              if (rgnode.kind == NodeKind.Field && parseVariantFieldTag(rgnode.nameView()) == tag) {
                let rcKind = this.rcFieldKind(rgnode.typeNode);
                if (rcKind > 0) {
                  appendChild(tagBlk, this.makeRcRetainFieldStmt(String.fromCString("src" as usize), rgnode.nameView(), rcKind == 2, line, col));
                }
              }
              rg = rgnode.next;
            }
            appendChild(tagBlk, retRec);
            let ifTag = newNode(NodeKind.If, line, col);
            ifTag.left = tagEq;
            ifTag.right = tagBlk;
            appendChild(blk, ifTag);
          }
        }
        f = fnode.next;
      }

      let defRec = newNode(NodeKind.RecordLit, line, col);
      if (boxed) defRec.op = 2;
      defRec.left = makeIdentView(d.nameView(), line, col);
      let defTag = newNode(NodeKind.Prop, line, col);
      defTag.namePtr = "tag" as usize;
      defTag.nameLen = 3;
      let defSrcTag = newNode(NodeKind.Member, line, col);
      defSrcTag.left = makeIdent("src" as usize, 3, line, col);
      defSrcTag.namePtr = "tag" as usize;
      defSrcTag.nameLen = 3;
      defTag.right = defSrcTag;
      appendChild(defRec, defTag);
      let retDef = newNode(NodeKind.Return, line, col);
      retDef.left = defRec;
      appendChild(blk, retDef);
      fn.right = blk;
      appendChild(this.prog, fn);
      return;
    }

    let rec = newNode(NodeKind.RecordLit, line, col);
    if (boxed) rec.op = 2;
    rec.left = makeIdentView(d.nameView(), line, col);
    let hasDeepArrayField = false;
    let f = d.firstChild;
    while (f != null) {
      let fnode = f;
      if (fnode.kind == NodeKind.Field) {
        let prop = newNode(NodeKind.Prop, line, col);
        prop.namePtr = fnode.namePtr;
        prop.nameLen = fnode.nameLen;
        let mem = newNode(NodeKind.Member, line, col);
        mem.left = makeIdent("src" as usize, 3, line, col);
        mem.namePtr = fnode.namePtr;
        mem.nameLen = fnode.nameLen;
        let inner = this.valueDeclOfType(fnode.typeNode);
        let optInner = this.optValueDeclOfType(fnode.typeNode);
        if (inner != null) {
          prop.right = this.makeCloneCall(inner, mem, line, col);
        } else if (optInner != null) {
          prop.right = this.makeOptCloneExpr(optInner, mem, line, col, true);
        } else {
          prop.right = mem;
          if (this.inlineArrayNeedsDeepClone(fnode.typeNode, 0)) {
            hasDeepArrayField = true;
          }
        }
        appendChild(rec, prop);
      }
      f = fnode.next;
    }
    let blk = newNode(NodeKind.Block, line, col);
    if (hasDeepArrayField) {
      let dstName = String.fromCString("__dst" as usize);
      appendChild(blk, makeLetView(dstName, rec, line, col));
      let df = d.firstChild;
      while (df != null) {
        let dfnode = df;
        if (dfnode.kind == NodeKind.Field && this.inlineArrayNeedsDeepClone(dfnode.typeNode, 0)) {
          let dstMem = newNode(NodeKind.Member, line, col);
          dstMem.left = makeIdentView(dstName, line, col);
          dstMem.namePtr = dfnode.namePtr;
          dstMem.nameLen = dfnode.nameLen;
          let srcMem = newNode(NodeKind.Member, line, col);
          srcMem.left = makeIdent("src" as usize, 3, line, col);
          srcMem.namePtr = dfnode.namePtr;
          srcMem.nameLen = dfnode.nameLen;
          this.emitFieldArrayDeepClone(dstMem, srcMem, dfnode.typeNode, blk, line, col, 0);
        }
        df = dfnode.next;
      }
      let retDst = newNode(NodeKind.Return, line, col);
      retDst.left = makeIdentView(dstName, line, col);
      let rf = d.firstChild;
      while (rf != null) {
        if (rf.kind == NodeKind.Field) {
          let rcKind = this.rcFieldKind(rf.typeNode);
          if (rcKind > 0) {
            appendChild(blk, this.makeRcRetainFieldStmt(String.fromCString("src" as usize), rf.nameView(), rcKind == 2, line, col));
          }
        }
        rf = rf.next;
      }
      appendChild(blk, retDst);
    } else {
      let rf = d.firstChild;
      while (rf != null) {
        if (rf.kind == NodeKind.Field) {
          let rcKind = this.rcFieldKind(rf.typeNode);
          if (rcKind > 0) {
            appendChild(blk, this.makeRcRetainFieldStmt(String.fromCString("src" as usize), rf.nameView(), rcKind == 2, line, col));
          }
        }
        rf = rf.next;
      }
      let retNode = newNode(NodeKind.Return, line, col);
      retNode.left = rec;
      appendChild(blk, retNode);
    }
    fn.right = blk;
    appendChild(this.prog, fn);
  }

  public run(): void {
    let any = false;
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (isValueDecl(cur)) any = true;
      cur = cur.next;
    }
    if (!any) return;
    this.hasRcRetain = this.hasFnNamed(String.fromCString("rcRetain" as usize));
    let fnsHead: ValueDeclQueueNode? = null;
    let fnsTail: ValueDeclQueueNode? = null;
    cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Fn && d.right != null) {
        let entry = ValueDeclQueueNode { decl: d, next: null };
        if (fnsTail == null) {
          fnsHead = entry;
          fnsTail = entry;
        } else {
          fnsTail.next = entry;
          fnsTail = entry;
        }
      } else if (d.kind == NodeKind.GlobalLet && d.right != null) {
        this.walk(null, d.right, 0);
        let gr = d.right;
        if (gr != null) {
          if (d.typeNode == null && isLvalue(gr)) {
            let origTy = inferExprTypeNodeRef(this.prog, null, gr, 0);
            let origDecl = this.valueDeclOfType(origTy);
            if (origDecl != null) d.typeNode = makeTypeNode(origDecl, d.line, d.col);
          }
          d.right = this.copyIfNeeded(null, gr);
        }
      }
      cur = d.next;
    }
    let fnItem = fnsHead;
    while (fnItem != null) {
      let fnNode = fnItem.decl;
      this.walk(fnNode, fnNode.right, 0);
      fnItem = fnItem.next;
    }
    let bqEmitted: ValueDeclQueueNode? = null;
    let cqEmitted: ValueDeclQueueNode? = null;
    let didWork = true;
    while (didWork) {
      didWork = false;
      let bq = this.boxCloneHead if bqEmitted == null else bqEmitted.next;
      while (bq != null) {
        bqEmitted = bq;
        this.emitCloneFn(bq.decl, true);
        didWork = true;
        bq = bq.next;
      }
      let cq = this.cloneHead if cqEmitted == null else cqEmitted.next;
      while (cq != null) {
        cqEmitted = cq;
        this.emitCloneFn(cq.decl, false);
        didWork = true;
        cq = cq.next;
      }
    }
    let eq = this.eqHead;
    while (eq != null) {
      this.emitEqFn(eq.decl);
      eq = eq.next;
    }
  }
}

export function lowerValueStructs(prog: AstNode): void {
  let pass = new ValueStructPass(prog);
  pass.run();
}
