// SPDX-License-Identifier: AGPL-3.0-or-later
// Error-return lowering for `throws` / `throw` / `try` / `catch`.
//
// Zero-unwinding error-return semantics:
//   * `function f(...): T throws E` lowers to returning a synthesized `class __ErrRet__<T>__<E> { isErr: bool; value: T; error: E; }`.
//   * `throw e;` lowers to `return __ErrRet__<T>__<E> { isErr: true, error: e };` (marked `ret.op = 1` so `errdefer` runs).
//   * `return v;` inside a throwing function lowers to `return __ErrRet__<T>__<E> { isErr: false, value: v };`.
//   * `try expr` hoists `let __tryN = expr; if (__tryN.isErr) { return __ErrRet__<CurT>__<CurE> { isErr: true, error: __tryN.error }; }`
//     and evaluates to `__tryN.value`.
//   * `try expr catch (e) { block }` hoists `let __tryN = expr; if (__tryN.isErr) { let e = __tryN.error; block }` and evaluates to `__tryN.value`.
//   * `try expr catch fallback` hoists `let __tryN = expr; let __valN = __tryN.value; if (__tryN.isErr) { __valN = fallback; }` and evaluates to `__valN`.
//
// Runs after monomorphization and before interface-values / value-structs / defer-lower / checker.
import { exit } from "@modelscript/std/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { diagErrorAt } from "../diag";
import { TK_ANDAND, TK_EQ, TK_OROR } from "../parse/tokens";
import {
  AstNode,
  NodeKind,
  appendChild,
  makeBool,
  makeField,
  makeIdentView,
  makeLet,
  makeLetView,
  makeMember,
  makeProp,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";

class ErrorReturnSpec {
  name: StringView;
  next: ErrorReturnSpec?;
}

class ThrowingFunctionInfo {
  fn: AstNode;
  retStruct: StringView;
  isVoid: i32;
  next: ThrowingFunctionInfo?;
}

class HoistList {
  head: AstNode?;
  tail: AstNode?;
}


function writeTypeIdent(buf: ByteBuffer, ty: AstNode?): void {
  if (ty == null) {
    buf.writeString("void" as u8*);
    return;
  }
  buf.writeView(ty.nameView());
  let ch = ty.firstChild;
  while (ch != null) {
    buf.writeByte('_' as u8);
    writeTypeIdent(buf, ch);
    ch = ch.next;
  }
}

function isVoidTypeNode(ty: AstNode?): bool {
  if (ty == null) return true;
  return ty.hasName(StringView.fromCString("void" as usize));
}

function cloneTypeNode(ty: AstNode?): AstNode? {
  if (ty == null) return null;
  let cn = newNode(NodeKind.TypeNamed, ty.line, ty.col);
  cn.namePtr = ty.namePtr;
  cn.nameLen = ty.nameLen;
  let ch = ty.firstChild;
  while (ch != null) {
    appendChild(cn, cloneTypeNode(ch));
    ch = ch.next;
  }
  return cn;
}

function makeErrRetLiteral(structName: StringView, isErr: i32, valExpr: AstNode?, errExpr: AstNode?, line: i32, col: i32): AstNode {
  let rec = newNode(NodeKind.RecordLit, line, col);
  rec.left = makeIdentView(structName, line, col);
  appendChild(rec, makeProp("isErr" as usize, 5, makeBool(isErr, line, col), line, col));
  if (valExpr != null) appendChild(rec, makeProp("value" as usize, 5, valExpr, line, col));
  if (errExpr != null) appendChild(rec, makeProp("error" as usize, 5, errExpr, line, col));
  return rec;
}

class ThrowsPass {
  private prog: AstNode;
  private errSpecs: ErrorReturnSpec?;
  private throwFns: ThrowingFunctionInfo?;
  private tryCounter: i32;
  private curThrowFn: ThrowingFunctionInfo?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.errSpecs = null;
    this.throwFns = null;
    this.tryCounter = 0;
    this.curThrowFn = null;
  }

  private freshName(prefix: StringView): StringView {
    let b = new ByteBuffer(24);
    b.writeView(prefix);
    b.writeDecimalI32(this.tryCounter);
    this.tryCounter += 1;
    return b.toView();
  }

  private hasErrSpec(name: StringView): bool {
    let cur = this.errSpecs;
    while (cur != null) {
      if (cur.name.equals(name)) return true;
      cur = cur.next;
    }
    return false;
  }

  private ensureErrRetStruct(retTy: AstNode?, errTy: AstNode?, line: i32, col: i32): StringView {
    let b = new ByteBuffer(48);
    b.writeString("__ErrRet__" as u8*);
    if (isVoidTypeNode(retTy)) b.writeString("void" as u8*);
    else writeTypeIdent(b, retTy);
    b.writeString("__" as u8*);
    writeTypeIdent(b, errTy);
    let name = b.toView();
    if (!this.hasErrSpec(name)) {
      this.errSpecs = ErrorReturnSpec { name: name, next: this.errSpecs };

      let cls = newNode(NodeKind.Struct, line, col);
      cls.namePtr = name.data as usize;
      cls.nameLen = name.len as i32;
      appendChild(cls, makeField("isErr" as usize, 5, makeType("bool" as usize, 4, line, col), line, col));
      let valTy: AstNode? = null;
      if (isVoidTypeNode(retTy)) valTy = makeType("i32" as usize, 3, line, col);
      else valTy = cloneTypeNode(retTy);
      appendChild(cls, makeField("value" as usize, 5, valTy, line, col));
      appendChild(cls, makeField("error" as usize, 5, cloneTypeNode(errTy), line, col));
      appendChild(this.prog, cls);
    }
    return name;
  }

  private recordThrowFn(fn: AstNode, retStruct: StringView, isVoid: i32): void {
    this.throwFns = ThrowingFunctionInfo {
      fn: fn,
      retStruct: retStruct,
      isVoid: isVoid,
      next: this.throwFns,
    };
  }

  private findThrowFn(fn: AstNode): ThrowingFunctionInfo? {
    let cur = this.throwFns;
    while (cur != null) {
      if (cur.fn == fn) return cur;
      cur = cur.next;
    }
    return null;
  }

  private reportThrowsError(line: i32, col: i32, msg: StringView): void {
    diagErrorAt(StringView.new(0, 0), line, col, msg);
    exit(1);
  }

  private appendHoist(h: HoistList, stmt: AstNode): void {
    stmt.next = null;
    let tail = h.tail;
    if (tail == null) h.head = stmt;
    else tail.next = stmt;
    h.tail = stmt;
  }

  private lowerExpr(expr: AstNode?, hoist: HoistList): AstNode? {
    if (expr == null) return null;
    let n = expr;
    let k = n.kind;
    if (k == NodeKind.Try) {
      let line = n.line;
      let col = n.col;
      let inner = this.lowerExpr(n.left, hoist);
      let tmp = this.freshName(StringView.fromCString("__try" as usize));
      this.appendHoist(hoist, makeLetView(tmp, inner, line, col));

      if (n.op == 0) {
        let info = this.curThrowFn;
        if (info == null) {
          this.reportThrowsError(line, col, StringView.fromCString("'try' without 'catch' is only allowed inside a 'throws' function" as usize));
          return null;
        }
        let errAccess = makeMember(makeIdentView(tmp, line, col), "error" as usize, 5, line, col);
        let retLit = makeErrRetLiteral(info.retStruct, 1, null, errAccess, line, col);
        let retStmt = newNode(NodeKind.Return, line, col);
        retStmt.op = 1; // mark as error return for `errdefer`
        retStmt.left = retLit;
        let thenBlk = newNode(NodeKind.Block, line, col);
        appendChild(thenBlk, retStmt);
        let ifStmt = newNode(NodeKind.If, line, col);
        ifStmt.left = makeMember(makeIdentView(tmp, line, col), "isErr" as usize, 5, line, col);
        ifStmt.right = thenBlk;
        this.appendHoist(hoist, ifStmt);
        return makeMember(makeIdentView(tmp, line, col), "value" as usize, 5, line, col);
      }

      if (n.op == 1) {
        // `try expr catch (e) { block }`
        let catchBlk = this.lowerStmt(n.right);
        let thenBlk = newNode(NodeKind.Block, line, col);
        if (n.nameLen > 0) {
          let errInit = makeMember(makeIdentView(tmp, line, col), "error" as usize, 5, line, col);
          appendChild(thenBlk, makeLet(n.namePtr, n.nameLen, errInit, line, col));
        }
        if (catchBlk != null) appendChild(thenBlk, catchBlk);
        let ifStmt = newNode(NodeKind.If, line, col);
        ifStmt.left = makeMember(makeIdentView(tmp, line, col), "isErr" as usize, 5, line, col);
        ifStmt.right = thenBlk;
        this.appendHoist(hoist, ifStmt);
        return makeMember(makeIdentView(tmp, line, col), "value" as usize, 5, line, col);
      }

      // `try expr catch fallback` (op == 2)
      let valName = this.freshName(StringView.fromCString("__try_val" as usize));
      let initVal = makeMember(makeIdentView(tmp, line, col), "value" as usize, 5, line, col);
      this.appendHoist(hoist, makeLetView(valName, initVal, line, col));
      let fbHoist = HoistList { head: null, tail: null };
      let fbExpr = this.lowerExpr(n.right, fbHoist);
      let thenBlk = newNode(NodeKind.Block, line, col);
      let hc = fbHoist.head;
      while (hc != null) {
        let hn = hc.next;
        hc.next = null;
        appendChild(thenBlk, hc);
        hc = hn;
      }
      let assign = newNode(NodeKind.Assign, line, col);
      assign.op = TK_EQ;
      assign.left = makeIdentView(valName, line, col);
      assign.right = fbExpr;
      let es = newNode(NodeKind.ExprStmt, line, col);
      es.left = assign;
      appendChild(thenBlk, es);
      let ifStmt = newNode(NodeKind.If, line, col);
      ifStmt.left = makeMember(makeIdentView(tmp, line, col), "isErr" as usize, 5, line, col);
      ifStmt.right = thenBlk;
      this.appendHoist(hoist, ifStmt);
      return makeIdentView(valName, line, col);
    }

    // Short-circuit `&&` / `||` and ternary branches must evaluate hoisted `try`
    // inside their branch via a `Block` expression so unevaluated branches never throw.
    if (k == NodeKind.Binary && (n.op == TK_ANDAND || n.op == TK_OROR)) {
      let nl = n.left;
      if (nl != null) n.left = this.lowerExpr(nl, hoist);
      let nr = n.right;
      if (nr != null) n.right = this.lowerExprInBlock(nr);
      return n;
    }
    if (k == NodeKind.Ternary) {
      let nl = n.left;
      if (nl != null) n.left = this.lowerExpr(nl, hoist);
      let nr = n.right;
      if (nr != null) n.right = this.lowerExprInBlock(nr);
      let ex = n.extra;
      if (ex != null) n.extra = this.lowerExprInBlock(ex);
      return n;
    }

    // Recurse into sub-expressions
    let nl = n.left;
    if (nl != null) n.left = this.lowerExpr(nl, hoist);
    let nr = n.right;
    if (nr != null) n.right = this.lowerExpr(nr, hoist);
    let prev: AstNode? = null;
    let ch = n.firstChild;
    while (ch != null) {
      let nxt = ch.next;
      ch.next = null;
      let repl = this.lowerExpr(ch, hoist);
      if (repl != null) {
        repl.next = nxt;
        if (prev == null) n.firstChild = repl;
        else prev.next = repl;
        prev = repl;
      }
      ch = nxt;
    }
    return n;
  }

  private lowerExprInBlock(e: AstNode): AstNode? {
    let subHoist = HoistList { head: null, tail: null };
    let res = this.lowerExpr(e, subHoist);
    if (subHoist.head == null) return res;
    let blk = newNode(NodeKind.Block, e.line, e.col);
    if (res != null) this.appendHoist(subHoist, res);
    blk.firstChild = subHoist.head;
    return blk;
  }

  private wrapWithHoist(hoist: HoistList, stmt: AstNode): AstNode {
    if (hoist.head == null) return stmt;
    let blk = newNode(NodeKind.Block, stmt.line, stmt.col);
    this.appendHoist(hoist, stmt);
    blk.firstChild = hoist.head;
    return blk;
  }

  private lowerStmt(stmt: AstNode?): AstNode? {
    if (stmt == null) return null;
    let n = stmt;
    let k = n.kind;
    if (k == NodeKind.Block) return this.lowerBlock(n);

    let hoist = HoistList { head: null, tail: null };

    if (k == NodeKind.Throw) {
      let info = this.curThrowFn;
      if (info == null) {
        this.reportThrowsError(n.line, n.col, StringView.fromCString("'throw' is only allowed inside a 'throws' function" as usize));
        return n;
      }
      let errExpr = this.lowerExpr(n.left, hoist);
      n.kind = NodeKind.Return;
      n.op = 1; // mark as error return for `errdefer`
      n.left = makeErrRetLiteral(info.retStruct, 1, null, errExpr, n.line, n.col);
      return this.wrapWithHoist(hoist, n);
    }

    if (k == NodeKind.Return) {
      let nl = n.left;
      if (nl != null) n.left = this.lowerExpr(nl, hoist);
      let info = this.curThrowFn;
      if (info != null && n.op == 0) {
        n.left = makeErrRetLiteral(info.retStruct, 0, n.left, null, n.line, n.col);
      }
      return this.wrapWithHoist(hoist, n);
    }

    if (k == NodeKind.Let) {
      let nr = n.right;
      if (nr != null) n.right = this.lowerExpr(nr, hoist);
      return this.wrapWithHoist(hoist, n);
    }

    if (k == NodeKind.ExprStmt) {
      let nl = n.left;
      if (nl != null) n.left = this.lowerExpr(nl, hoist);
      return this.wrapWithHoist(hoist, n);
    }

    if (k == NodeKind.If) {
      let nl = n.left;
      if (nl != null) n.left = this.lowerExpr(nl, hoist);
      let nr = n.right;
      if (nr != null) n.right = this.lowerStmt(nr);
      let ex = n.extra;
      if (ex != null) n.extra = this.lowerStmt(ex);
      return this.wrapWithHoist(hoist, n);
    }

    if (k == NodeKind.While) {
      let nl = n.left;
      if (nl != null) n.left = this.lowerExprInBlock(nl);
      let nr = n.right;
      if (nr != null) n.right = this.lowerStmt(nr);
      return n;
    }

    if (k == NodeKind.For) {
      let ex = n.extra;
      if (ex != null) {
        if (ex.kind == NodeKind.Let) {
          let exr = ex.right;
          if (exr != null) ex.right = this.lowerExpr(exr, hoist);
        } else if (ex.kind == NodeKind.ExprStmt) {
          let exl = ex.left;
          if (exl != null) ex.left = this.lowerExpr(exl, hoist);
        } else {
          n.extra = this.lowerStmt(ex);
        }
      }
      let nl = n.left;
      if (nl != null) n.left = this.lowerExprInBlock(nl);
      let nr = n.right;
      if (nr != null) n.right = this.lowerExprInBlock(nr);
      let fc = n.firstChild;
      if (fc != null) n.firstChild = this.lowerStmt(fc);
      return this.wrapWithHoist(hoist, n);
    }

    if (k == NodeKind.Defer) {
      let nl = n.left;
      if (nl != null) n.left = this.lowerStmt(nl);
      return n;
    }

    return n;
  }

  private lowerBlock(blk: AstNode): AstNode {
    let head: AstNode? = null;
    let tail: AstNode? = null;
    let cur = blk.firstChild;
    while (cur != null) {
      let nxt = cur.next;
      cur.next = null;
      let wasBlock = cur.kind == NodeKind.Block;
      let repl = this.lowerStmt(cur);
      // If `lowerStmt` synthesized a wrapper block to hold hoisted `try` statements, splice its children
      // directly into this block so `let` bindings stay in scope for the rest of the block.
      if (!wasBlock && repl != null && repl.kind == NodeKind.Block) {
        let sc = repl.firstChild;
        while (sc != null) {
          let sn = sc.next;
          sc.next = null;
          if (tail == null) head = sc;
          else tail.next = sc;
          tail = sc;
          sc = sn;
        }
      } else if (repl != null) {
        repl.next = null;
        if (tail == null) head = repl;
        else tail.next = repl;
        tail = repl;
      }
      cur = nxt;
    }
    blk.firstChild = head;
    return blk;
  }

  private rewriteFnSignature(fn: AstNode): void {
    let tt = fn.throwsType;
    if (tt == null) return;
    let origRet = fn.extra;
    let isVoid = 1 if isVoidTypeNode(origRet) else 0;
    let retStruct = this.ensureErrRetStruct(origRet, tt, fn.line, fn.col);
    this.recordThrowFn(fn, retStruct, isVoid);
    tt.extra = origRet;
    fn.extra = makeTypeView(retStruct, fn.line, fn.col);
  }


  run(): void {
    // Pass 1: Rewrite throwing function and interface method signatures, synthesizing `__ErrRet__<T>__<E>`.
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Fn) {
        this.rewriteFnSignature(d);
      } else if (d.kind == NodeKind.Trait) {
        let m = d.firstChild;
        while (m != null) {
          if (m.kind == NodeKind.Fn) this.rewriteFnSignature(m);
          m = m.next;
        }
      }
      cur = d.next;
    }

    // Pass 2: Lower `throw`, `return`, and `try` / `catch` in all function bodies.
    cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let body = d.right;
      if (d.kind == NodeKind.Fn && body != null) {
        let info = this.findThrowFn(d);
        this.curThrowFn = info;
        let newBody = this.lowerStmt(body);
        d.right = newBody;
        if (info != null && info.isVoid != 0) {
          // Ensure falling off the end of a `void throws E` function returns an ok `__ErrRet__void__<E>`.
          let ret = newNode(NodeKind.Return, d.line, d.col);
          ret.left = makeErrRetLiteral(info.retStruct, 0, null, null, d.line, d.col);
          appendChild(newBody, ret);
        }
        this.curThrowFn = null;
      }
      cur = d.next;
    }
  }
}

export function lowerThrows(prog: AstNode): void {
  let pass = new ThrowsPass(prog);
  pass.run();
}
