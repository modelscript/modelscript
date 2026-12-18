// SPDX-License-Identifier: AGPL-3.0-or-later
// Value semantics for `struct` declarations: copying a value struct copies its contents instead of sharing a reference.
//
// Representation is unchanged (a pointer to storage), so this pass makes the *semantics* those of a value:
// whenever an lvalue of value-struct type is bound (`let b = a`, `x = a`, argument, return, record / array
// element) it is wrapped in a call to a generated `<Struct>__vclone` function that allocates a fresh copy
// (recursively for nested value structs). Fresh temporaries (literals, call results) are not copied, and the
// method receiver is always passed by reference so methods mutate the variable they are called on.
import { alloc } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
import { AstNode, NodeKind, appendChild, makeIdent, makeIdentView, makeTypeView, newNode } from "../ir/ast";
import { TK_ANDAND, TK_BANG, TK_EQ, TK_EQEQ, TK_NEQ } from "../parse/tokens";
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

  constructor(prog: AstNode) {
    this.prog = prog;
    this.cloneHead = null;
    this.cloneTail = null;
    this.eqHead = null;
    this.eqTail = null;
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
        if (nr != null) n.right = this.copyIfNeeded(curFn, nr);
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

    let exprAcc: AstNode? = null;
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
        let inner = this.valueDeclOfType(fnode.typeNode);
        let cmp: AstNode? = null;
        if (inner != null) {
          cmp = this.makeEqCall(inner, ma, mb, line, col);
        } else {
          let binCmp = newNode(NodeKind.Binary, line, col);
          binCmp.op = TK_EQEQ;
          binCmp.left = ma;
          binCmp.right = mb;
          cmp = binCmp;
        }
        if (exprAcc == null) {
          exprAcc = cmp;
        } else {
          let conj = newNode(NodeKind.Binary, line, col);
          conj.op = TK_ANDAND;
          conj.left = exprAcc;
          conj.right = cmp;
          exprAcc = conj;
        }
      }
      f = fnode.next;
    }
    if (exprAcc == null) {
      let b = newNode(NodeKind.Bool, line, col);
      b.intVal = 1;
      exprAcc = b;
    }
    let retNode = newNode(NodeKind.Return, line, col);
    retNode.left = exprAcc;
    let blk = newNode(NodeKind.Block, line, col);
    appendChild(blk, retNode);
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
