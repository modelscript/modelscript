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
import { StringView } from "@modelscript/std/text/string-view";
import { AstNode, NodeKind, appendChild, makeBool, makeIdent, makeIdentView, makeInt, makeLetView, makeTypeView, newNode } from "../ir/ast";
import { TK_BANG, TK_EQ, TK_EQEQ, TK_LT, TK_NEQ, TK_PLUSEQ } from "../parse/tokens";
import { findConcreteDecl, inferExprTypeNode } from "./monomorph";

function hasAnnotation(decl: AstNode, name: StringView): bool {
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
  if (hasAnnotation(d, StringView.fromCString("reference" as usize))) return false;
  return true;
}

function isLvalue(e: AstNode): bool {
  return e.kind == NodeKind.Ident || e.kind == NodeKind.Member || e.kind == NodeKind.Index;
}

function parseVariantFieldTag(name: StringView): i32 {
  let len = name.len as i32;
  if (len < 5) return -1;
  if ((name.data[0] as i32) != '_' || (name.data[1] as i32) != 'v') return -1;
  let i = 2;
  let tag = 0;
  let tagDigits = 0;
  while (i < len) {
    let c = name.data[i] as i32;
    if (c >= '0' && c <= '9') {
      tag = tag * 10 + (c - '0');
      tagDigits += 1;
      i += 1;
    } else {
      break;
    }
  }
  if (tagDigits == 0 || i >= len || (name.data[i] as i32) != '_') return -1;
  i += 1;
  let idxDigits = 0;
  while (i < len) {
    let c = name.data[i] as i32;
    if (c >= '0' && c <= '9') {
      idxDigits += 1;
      i += 1;
    } else {
      return -1;
    }
  }
  if (idxDigits == 0) return -1;
  return tag;
}

function isTaggedEnumStruct(d: AstNode): bool {
  let f = d.firstChild;
  while (f != null && f.kind != NodeKind.Field) f = f.next;
  if (f == null) return false;
  if (!f.hasName(StringView.fromCString("tag" as usize))) return false;
  let ttn = f.typeNode;
  if (ttn == null || ttn.kind != NodeKind.TypeNamed || !ttn.hasName(StringView.fromCString("i32" as usize))) return false;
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

function suffixName(d: AstNode, suffix: StringView): StringView {
  let slen = suffix.len as i32;
  let total = d.nameLen + slen;
  let buf = alloc((total + 1) as usize) as u8*;
  for (let i = 0; i < d.nameLen; i += 1) buf[i] = (d.namePtr as u8*)[i];
  for (let j = 0; j < slen; j += 1) buf[d.nameLen + j] = suffix.data[j];
  buf[total] = 0 as u8;
  return StringView.fromBytes(buf, total as isize);
}

function cloneFnName(d: AstNode): StringView {
  return suffixName(d, StringView.fromCString("__vclone" as usize));
}

function eqFnName(d: AstNode): StringView {
  return suffixName(d, StringView.fromCString("__veq" as usize));
}

function makeTypeNode(d: AstNode, line: i32, col: i32): AstNode {
  return makeTypeView(d.nameView(), line, col);
}

function isInlineArrayType(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (!ty.hasName(StringView.fromCString("__array" as usize))) return false;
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
  private eqHead: ValueDeclQueueNode?;
  private eqTail: ValueDeclQueueNode?;
  private eqIdxCounter: i32;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.cloneHead = null;
    this.cloneTail = null;
    this.eqHead = null;
    this.eqTail = null;
    this.eqIdxCounter = 0;
  }

  private freshEqIdxName(): StringView {
    let b = new ByteBuffer(16);
    b.writeString("_ei" as u8*);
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
    if (d.hasName(StringView.fromCString("StringView" as usize))) {
      let call = newNode(NodeKind.Call, line, col);
      call.left = makeIdentView(StringView.fromCString("StringView_equals" as usize), line, col);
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

  private copyIfNeeded(curFn: AstNode?, expr: AstNode?): AstNode? {
    if (expr == null) return null;
    let e = expr;
    if (!isLvalue(e)) return e;
    let ty = inferExprTypeNode(this.prog, curFn, e, 0);
    let d = this.valueDeclOfType(ty);
    if (d == null) return e;
    let next = e.next;
    e.next = null;
    let call = this.makeCloneCall(d, e, e.line, e.col);
    call.next = next;
    return call;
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
            let origTy = inferExprTypeNode(this.prog, curFn, nr, 0);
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
        if (nl != null) n.left = this.copyIfNeeded(curFn, nl);
      } else if (n.kind == NodeKind.Prop) {
        let nr = n.right;
        if (nr != null) n.right = this.copyIfNeeded(curFn, nr);
      } else if (n.kind == NodeKind.Call && n.firstChild != null) {
        this.rewriteArgs(curFn, n);
      } else if (n.kind == NodeKind.Binary && (n.op == TK_EQEQ || n.op == TK_NEQ)) {
        let nl = n.left;
        let nr = n.right;
        if (nl != null && nr != null) {
          let lt = inferExprTypeNode(this.prog, curFn, nl, 0);
          let rt = inferExprTypeNode(this.prog, curFn, nr, 0);
          let ld = this.valueDeclOfType(lt);
          let rd = this.valueDeclOfType(rt);
          if (ld != null && ld == rd) {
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
    if (inner != null) {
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

  private emitCloneFn(d: AstNode): void {
    let line = d.line;
    let col = d.col;
    let fn = newNode(NodeKind.Fn, line, col);
    let cname = cloneFnName(d);
    fn.namePtr = cname.data as usize;
    fn.nameLen = cname.len as i32;

    let param = newNode(NodeKind.Param, line, col);
    param.namePtr = "src" as usize;
    param.nameLen = 3;
    param.typeNode = makeTypeNode(d, line, col);
    appendChild(fn, param);
    fn.extra = makeTypeNode(d, line, col);

    if (isTaggedEnumStruct(d)) {
      let blk = newNode(NodeKind.Block, line, col);
      let f = d.firstChild;
      while (f != null) {
        let fnode = f;
        if (fnode.kind == NodeKind.Field) {
          let tag = parseVariantFieldTag(fnode.nameView());
          if (tag >= 0 && !hasEarlierFieldWithTag(d, fnode, tag)) {
            let rec = newNode(NodeKind.RecordLit, line, col);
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
    rec.left = makeIdentView(d.nameView(), line, col);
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
        if (inner != null) prop.right = this.makeCloneCall(inner, mem, line, col);
        else prop.right = mem;
        appendChild(rec, prop);
      }
      f = fnode.next;
    }
    let retNode = newNode(NodeKind.Return, line, col);
    retNode.left = rec;
    let blk = newNode(NodeKind.Block, line, col);
    appendChild(blk, retNode);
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
      }
      cur = d.next;
    }
    let fnItem = fnsHead;
    while (fnItem != null) {
      let fnNode = fnItem.decl;
      this.walk(fnNode, fnNode.right, 0);
      fnItem = fnItem.next;
    }
    let cq = this.cloneHead;
    while (cq != null) {
      this.emitCloneFn(cq.decl);
      cq = cq.next;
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
