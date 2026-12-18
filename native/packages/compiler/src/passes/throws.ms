// SPDX-License-Identifier: AGPL-3.0-or-later
// Error-return lowering for `throws` / `throw` / `try` / `catch` + implicit propagation + `rethrows`.
//
// Zero-unwinding error-return semantics:
//   * `function f(...): T throws E` lowers to returning a synthesized `struct __ErrRet__<T>__<E> { isErr: bool; value: T; error: E; }`.
//   * `throw e;` lowers to `return __ErrRet__<T>__<E> { isErr: true, error: e };` (marked `ret.op = 1` so `errdefer` runs),
//     or inside a `try { ... } catch` block, assigns `__try_errN = e; __try_caughtN = true; break;`.
//   * `return v;` inside a throwing function lowers to `return __ErrRet__<T>__<E> { isErr: false, value: v };`.
//   * Implicit propagation: calling any `throws` function/method inside a `throws` function or `try { ... } catch` block
//     automatically propagates errors without requiring a prefix `try` keyword.
//   * `expr catch (e) { block }` / `try expr catch (e) { block }` hoists `let __tryN = expr; if (__tryN.isErr) { let e = __tryN.error; block }`
//     and evaluates to `__tryN.value`.
//   * `expr catch fallback` / `try expr catch fallback` hoists `let __tryN = expr; let __valN = __tryN.value; if (__tryN.isErr) { __valN = fallback; }`
//     and evaluates to `__valN`.
//   * `try { body } catch (e) { handler }` lowers to a single-iteration `while (true) { body; break; }` with caught flag & error slot
//     so `defer` runs on exit and thrown errors jump cleanly to `handler`.
//
// Runs after monomorphization / virtual-dispatch and before interface-values / value-structs / defer / checker.
import { exit } from "@modelscript/std/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { diagErrorAt } from "../diag";
import { TK_ANDAND, TK_EQ, TK_OROR } from "../parse/tokens";
import {
  AstNode,
  DECL_FLAG_RETHROWS,
  NodeKind,
  appendChild,
  makeBool,
  makeField,
  makeIdentView,
  makeInt,
  makeLet,
  makeLetView,
  makeMember,
  makeProp,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";
import { inferExprTypeNode } from "./monomorph";

class ErrorReturnSpec {
  name: StringView;
  next: ErrorReturnSpec?;
}

class ThrowingFunctionInfo {
  fn: AstNode;
  name: StringView;
  retStruct: StringView;
  errType: AstNode?;
  isVoid: i32;
  next: ThrowingFunctionInfo?;
}

class ThrowingTraitMethodInfo {
  traitName: StringView;
  methodName: StringView;
  errType: AstNode?;
  next: ThrowingTraitMethodInfo?;
}

class TryBlockContext {
  caughtVar: StringView;
  errVar: StringView;
  hasErrVar: i32;
  parent: TryBlockContext?;
}

class HoistList {
  head: AstNode?;
  tail: AstNode?;
}

function joinWithUnderscore(a: StringView, b: StringView): StringView {
  let buf = new ByteBuffer(a.len + 1 + b.len);
  buf.writeView(a);
  buf.writeByte('_' as u8);
  buf.writeView(b);
  return buf.toView();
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
  cn.op = ty.op;
  cn.extPtr = ty.extPtr;
  cn.extLen = ty.extLen;
  let ch = ty.firstChild;
  while (ch != null) {
    appendChild(cn, cloneTypeNode(ch));
    ch = ch.next;
  }
  if (ty.right != null) cn.right = cloneTypeNode(ty.right);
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

function makeZeroInitForType(ty: AstNode, line: i32, col: i32): AstNode {
  if (ty.firstChild == null) {
    let nm = ty.nameView();
    if (nm.equals(StringView.fromCString("bool" as usize))) {
      return makeBool(0, line, col);
    }
    if (
      nm.equals(StringView.fromCString("i8" as usize)) ||
      nm.equals(StringView.fromCString("u8" as usize)) ||
      nm.equals(StringView.fromCString("i16" as usize)) ||
      nm.equals(StringView.fromCString("u16" as usize)) ||
      nm.equals(StringView.fromCString("i32" as usize)) ||
      nm.equals(StringView.fromCString("u32" as usize)) ||
      nm.equals(StringView.fromCString("i64" as usize)) ||
      nm.equals(StringView.fromCString("u64" as usize)) ||
      nm.equals(StringView.fromCString("f32" as usize)) ||
      nm.equals(StringView.fromCString("f64" as usize)) ||
      nm.equals(StringView.fromCString("usize" as usize)) ||
      nm.equals(StringView.fromCString("isize" as usize))
    ) {
      let c = newNode(NodeKind.Cast, line, col);
      c.left = makeInt(0, line, col);
      c.typeNode = cloneTypeNode(ty);
      return c;
    }
  }
  let toUsize = newNode(NodeKind.Cast, line, col);
  toUsize.left = makeInt(0, line, col);
  toUsize.typeNode = makeType("usize" as usize, 5, line, col);
  let toTy = newNode(NodeKind.Cast, line, col);
  toTy.left = toUsize;
  toTy.typeNode = cloneTypeNode(ty);
  return toTy;
}

function isBoxTrampolineName(name: StringView): bool {
  return (
    name.startsWith(StringView.fromCString("_fnw_" as usize)) ||
    name.startsWith(StringView.fromCString("_lmb_" as usize))
  );
}

function isVdispatchName(name: StringView): bool {
  let needle = "__vdispatch_" as u8*;
  let nLen = 12;
  let len = name.len as i32;
  if (len < nLen) return false;
  let i = 0;
  while (i <= len - nLen) {
    let ok = true;
    let j = 0;
    while (j < nLen) {
      if (name.data[i + j] != needle[j]) { ok = false; break; }
      j += 1;
    }
    if (ok) return true;
    i += 1;
  }
  return false;
}

class ThrowsPass {
  private prog: AstNode;
  private errSpecs: ErrorReturnSpec?;
  private throwFns: ThrowingFunctionInfo?;
  private throwTraits: ThrowingTraitMethodInfo?;
  private tryCounter: i32;
  private curFn: AstNode?;
  private curThrowFn: ThrowingFunctionInfo?;
  private curTryBlk: TryBlockContext?;
  private inRethrowsThrowingFn: bool;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.errSpecs = null;
    this.throwFns = null;
    this.throwTraits = null;
    this.tryCounter = 0;
    this.curFn = null;
    this.curThrowFn = null;
    this.curTryBlk = null;
    this.inRethrowsThrowingFn = false;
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

  private recordThrowFn(fn: AstNode, retStruct: StringView, errType: AstNode?, isVoid: i32): void {
    this.throwFns = ThrowingFunctionInfo {
      fn: fn,
      name: fn.nameView(),
      retStruct: retStruct,
      errType: errType,
      isVoid: isVoid,
      next: this.throwFns,
    };
  }

  private recordThrowTraitMethod(traitName: StringView, methodName: StringView, errType: AstNode?): void {
    this.throwTraits = ThrowingTraitMethodInfo {
      traitName: traitName,
      methodName: methodName,
      errType: errType,
      next: this.throwTraits,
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

  private findThrowFnByName(name: StringView): ThrowingFunctionInfo? {
    let cur = this.throwFns;
    while (cur != null) {
      if (cur.name.equals(name)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private findThrowTraitMethod(traitName: StringView, methodName: StringView): ThrowingTraitMethodInfo? {
    let cur = this.throwTraits;
    while (cur != null) {
      if (cur.traitName.equals(traitName) && cur.methodName.equals(methodName)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private findCallThrowingErrType(call: AstNode): AstNode? {
    let callee = call.left;
    if (callee == null) return null;
    if (callee.kind == NodeKind.Ident) {
      let info = this.findThrowFnByName(callee.nameView());
      if (info != null) return info.errType;
      return null;
    }
    if (callee.kind == NodeKind.Member) {
      let recv = callee.left;
      if (recv == null) return null;
      // Static method call `Type.method(...)`
      if (recv.kind == NodeKind.Ident) {
        let staticFull = joinWithUnderscore(recv.nameView(), callee.nameView());
        let sInfo = this.findThrowFnByName(staticFull);
        if (sInfo != null) return sInfo.errType;
      }
      // Instance method / interface method call `recv.method(...)`
      let recvTy = inferExprTypeNode(this.prog, this.curFn, recv, 0);
      if (recvTy != null && recvTy.kind == NodeKind.TypeNamed) {
        let rfc = recvTy.firstChild;
        if (rfc != null && (recvTy.hasName(StringView.fromCString("ptr" as usize)) || recvTy.hasName(StringView.fromCString("opt" as usize)) || recvTy.hasName(StringView.fromCString("__own" as usize)))) {
          recvTy = rfc;
        }
        let mFull = joinWithUnderscore(recvTy.nameView(), callee.nameView());
        let mInfo = this.findThrowFnByName(mFull);
        if (mInfo != null) return mInfo.errType;
        let tm = this.findThrowTraitMethod(recvTy.nameView(), callee.nameView());
        if (tm != null) return tm.errType;
      }
    }
    return null;
  }

  private scanTryBlockErrType(node: AstNode?, depth: i32): AstNode? {
    if (node == null || depth > 64) return null;
    let n = node;
    let k = n.kind;
    if (k == NodeKind.Try) {
      // Nested try/catch handles its own body; only scan its catch handler if op == 3 or op == 1.
      if (n.op == 1 || n.op == 3) return this.scanTryBlockErrType(n.right, depth + 1);
      if (n.op == 2) return this.scanTryBlockErrType(n.right, depth + 1);
      return this.scanTryBlockErrType(n.left, depth + 1);
    }
    if (k == NodeKind.Throw) {
      let el = n.left;
      if (el != null) {
        let ety = inferExprTypeNode(this.prog, this.curFn, el, 0);
        if (ety != null) return ety;
      }
    }
    if (k == NodeKind.Call) {
      let cErr = this.findCallThrowingErrType(n);
      if (cErr != null) return cErr;
    }
    let lr = this.scanTryBlockErrType(n.left, depth + 1);
    if (lr != null) return lr;
    let rr = this.scanTryBlockErrType(n.right, depth + 1);
    if (rr != null) return rr;
    let er = this.scanTryBlockErrType(n.extra, depth + 1);
    if (er != null) return er;
    let ch = n.firstChild;
    while (ch != null) {
      let cr = this.scanTryBlockErrType(ch, depth + 1);
      if (cr != null) return cr;
      ch = ch.next;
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

  private emitPropagateOrCatchBlock(errExpr: AstNode?, line: i32, col: i32): AstNode? {
    let tb = this.curTryBlk;
    if (tb != null) {
      let blk = newNode(NodeKind.Block, line, col);
      if (tb.hasErrVar != 0 && errExpr != null) {
        let assignErr = newNode(NodeKind.Assign, line, col);
        assignErr.op = TK_EQ;
        assignErr.left = makeIdentView(tb.errVar, line, col);
        assignErr.right = errExpr;
        let es1 = newNode(NodeKind.ExprStmt, line, col);
        es1.left = assignErr;
        appendChild(blk, es1);
      }
      let assignFlag = newNode(NodeKind.Assign, line, col);
      assignFlag.op = TK_EQ;
      assignFlag.left = makeIdentView(tb.caughtVar, line, col);
      assignFlag.right = makeBool(1, line, col);
      let es2 = newNode(NodeKind.ExprStmt, line, col);
      es2.left = assignFlag;
      appendChild(blk, es2);
      appendChild(blk, newNode(NodeKind.Break, line, col));
      return blk;
    }
    let info = this.curThrowFn;
    if (info != null) {
      let retLit = makeErrRetLiteral(info.retStruct, 1, null, errExpr, line, col);
      let retStmt = newNode(NodeKind.Return, line, col);
      retStmt.op = 1; // mark as error return for `errdefer`
      retStmt.left = retLit;
      let blk = newNode(NodeKind.Block, line, col);
      appendChild(blk, retStmt);
      return blk;
    }
    return null;
  }

  private lowerPropagateExpr(rawErrRetExpr: AstNode?, hoist: HoistList, line: i32, col: i32): AstNode {
    let tmp = this.freshName(StringView.fromCString("__try" as usize));
    this.appendHoist(hoist, makeLetView(tmp, rawErrRetExpr, line, col));
    let errAccess = makeMember(makeIdentView(tmp, line, col), "error" as usize, 5, line, col);
    let thenBlk = this.emitPropagateOrCatchBlock(errAccess, line, col);
    let ifStmt = newNode(NodeKind.If, line, col);
    ifStmt.left = makeMember(makeIdentView(tmp, line, col), "isErr" as usize, 5, line, col);
    ifStmt.right = thenBlk;
    this.appendHoist(hoist, ifStmt);
    return makeMember(makeIdentView(tmp, line, col), "value" as usize, 5, line, col);
  }

  private lowerExpr(expr: AstNode?, hoist: HoistList, suppressTopAutoTry: bool): AstNode? {
    if (expr == null) return null;
    let n = expr;
    let k = n.kind;
    if (k == NodeKind.Try) {
      let line = n.line;
      let col = n.col;
      let inner = this.lowerExpr(n.left, hoist, true);
      let tmp = this.freshName(StringView.fromCString("__try" as usize));
      this.appendHoist(hoist, makeLetView(tmp, inner, line, col));

      if (n.op == 0) {
        if (this.curTryBlk == null && this.curThrowFn == null) {
          this.reportThrowsError(line, col, StringView.fromCString("'try' without 'catch' is only allowed inside a 'throws' function" as usize));
          return null;
        }
        let errAccess = makeMember(makeIdentView(tmp, line, col), "error" as usize, 5, line, col);
        let thenBlk = this.emitPropagateOrCatchBlock(errAccess, line, col);
        let ifStmt = newNode(NodeKind.If, line, col);
        ifStmt.left = makeMember(makeIdentView(tmp, line, col), "isErr" as usize, 5, line, col);
        ifStmt.right = thenBlk;
        this.appendHoist(hoist, ifStmt);
        return makeMember(makeIdentView(tmp, line, col), "value" as usize, 5, line, col);
      }

      if (n.op == 1) {
        // `[try] expr catch (e) { block }`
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

      // `[try] expr catch fallback` (op == 2)
      let valName = this.freshName(StringView.fromCString("__try_val" as usize));
      let initVal = makeMember(makeIdentView(tmp, line, col), "value" as usize, 5, line, col);
      this.appendHoist(hoist, makeLetView(valName, initVal, line, col));
      let fbHoist = HoistList { head: null, tail: null };
      let fbExpr = this.lowerExpr(n.right, fbHoist, false);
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

    // Inside a throwing `rethrows` specialization, closure return reads `(_cfr_N[0] as U)` actually
    // receive an `__ErrRet__U__E` pointer packed as `i64` from the throwing callback's box trampoline.
    if (k == NodeKind.Cast && this.inRethrowsThrowingFn) {
      let info = this.curThrowFn;
      let nl = n.left;
      let nt = n.typeNode;
      if (info != null && nl != null && nl.kind == NodeKind.Index && nt != null) {
        let arr = nl.left;
        let idx = nl.right;
        if (
          arr != null &&
          arr.kind == NodeKind.Ident &&
          arr.nameView().startsWith(StringView.fromCString("_cfr_" as usize)) &&
          idx != null &&
          idx.kind == NodeKind.Int &&
          idx.intVal == 0 &&
          !nt.hasName(StringView.fromCString("usize" as usize)) &&
          !nt.hasName(StringView.fromCString("i64" as usize))
        ) {
          let errStruct = this.ensureErrRetStruct(nt, info.errType, n.line, n.col);
          let toUsize = newNode(NodeKind.Cast, n.line, n.col);
          toUsize.left = nl;
          toUsize.typeNode = makeType("usize" as usize, 5, n.line, n.col);
          let toErrRet = newNode(NodeKind.Cast, n.line, n.col);
          toErrRet.left = toUsize;
          toErrRet.typeNode = makeTypeView(errStruct, n.line, n.col);
          if (suppressTopAutoTry) return toErrRet;
          return this.lowerPropagateExpr(toErrRet, hoist, n.line, n.col);
        }
      }
    }

    // Short-circuit `&&` / `||` and ternary branches must evaluate hoisted `try`
    // inside their branch via a `Block` expression so unevaluated branches never throw.
    if (k == NodeKind.Binary && (n.op == TK_ANDAND || n.op == TK_OROR)) {
      let nl = n.left;
      if (nl != null) n.left = this.lowerExpr(nl, hoist, false);
      let nr = n.right;
      if (nr != null) n.right = this.lowerExprInBlock(nr);
      return n;
    }
    if (k == NodeKind.Ternary) {
      let nl = n.left;
      if (nl != null) n.left = this.lowerExpr(nl, hoist, false);
      let nr = n.right;
      if (nr != null) n.right = this.lowerExprInBlock(nr);
      let ex = n.extra;
      if (ex != null) n.extra = this.lowerExprInBlock(ex);
      return n;
    }

    // Recurse into sub-expressions
    let nl = n.left;
    if (nl != null) n.left = this.lowerExpr(nl, hoist, false);
    let nr = n.right;
    if (nr != null) n.right = this.lowerExpr(nr, hoist, false);
    let prev: AstNode? = null;
    let ch = n.firstChild;
    while (ch != null) {
      let nxt = ch.next;
      ch.next = null;
      let repl = this.lowerExpr(ch, hoist, false);
      if (repl != null) {
        repl.next = nxt;
        if (prev == null) n.firstChild = repl;
        else prev.next = repl;
        prev = repl;
      }
      ch = nxt;
    }

    // Implicit propagation / unhandled-throws check for calls to `throws` functions & methods.
    if (k == NodeKind.Call && !suppressTopAutoTry) {
      let errTy = this.findCallThrowingErrType(n);
      if (errTy != null) {
        if (this.curTryBlk == null && this.curThrowFn == null) {
          let cf = this.curFn;
          if (cf != null && isVdispatchName(cf.nameView())) {
            return n;
          }
          this.reportThrowsError(
            n.line,
            n.col,
            StringView.fromCString("calling a 'throws' function requires 'catch', a 'try { } catch' block, or an enclosing 'throws' function" as usize)
          );
          return n;
        }
        return this.lowerPropagateExpr(n, hoist, n.line, n.col);
      }
    }
    return n;
  }

  private lowerExprInBlock(e: AstNode): AstNode? {
    let subHoist = HoistList { head: null, tail: null };
    let res = this.lowerExpr(e, subHoist, false);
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

  private wrapLoopWithTryCheck(loopNode: AstNode): AstNode {
    let tb = this.curTryBlk;
    if (tb == null) return loopNode;
    let blk = newNode(NodeKind.Block, loopNode.line, loopNode.col);
    loopNode.next = null;
    appendChild(blk, loopNode);
    let ifStmt = newNode(NodeKind.If, loopNode.line, loopNode.col);
    ifStmt.left = makeIdentView(tb.caughtVar, loopNode.line, loopNode.col);
    let brkBlk = newNode(NodeKind.Block, loopNode.line, loopNode.col);
    appendChild(brkBlk, newNode(NodeKind.Break, loopNode.line, loopNode.col));
    ifStmt.right = brkBlk;
    appendChild(blk, ifStmt);
    return blk;
  }

  private lowerStmt(stmt: AstNode?): AstNode? {
    if (stmt == null) return null;
    let n = stmt;
    let k = n.kind;
    if (k == NodeKind.Block) return this.lowerBlock(n);

    if (k == NodeKind.Try && n.op == 3) {
      // `try { body } catch [(e)] { handler }`
      let line = n.line;
      let col = n.col;
      let errTy = this.scanTryBlockErrType(n.left, 0);
      if (errTy == null && this.curThrowFn != null) errTy = this.curThrowFn.errType;
      let caughtVar = this.freshName(StringView.fromCString("__try_caught" as usize));
      let errVar = this.freshName(StringView.fromCString("__try_err" as usize));

      let outerBlk = newNode(NodeKind.Block, line, col);
      let letFlag = makeLetView(caughtVar, makeBool(0, line, col), line, col);
      letFlag.typeNode = makeType("bool" as usize, 4, line, col);
      appendChild(outerBlk, letFlag);

      let hasErrVar = 0;
      if (errTy != null) {
        hasErrVar = 1;
        let letErr = makeLetView(errVar, makeZeroInitForType(errTy, line, col), line, col);
        letErr.typeNode = cloneTypeNode(errTy);
        appendChild(outerBlk, letErr);
      }

      let prevTry = this.curTryBlk;
      this.curTryBlk = TryBlockContext {
        caughtVar: caughtVar,
        errVar: errVar,
        hasErrVar: hasErrVar,
        parent: prevTry,
      };
      let loweredBody = this.lowerStmt(n.left);
      this.curTryBlk = prevTry;

      let whileBody = newNode(NodeKind.Block, line, col);
      if (loweredBody != null) {
        loweredBody.next = null;
        appendChild(whileBody, loweredBody);
      }
      appendChild(whileBody, newNode(NodeKind.Break, line, col));

      let whileStmt = newNode(NodeKind.While, line, col);
      whileStmt.left = makeBool(1, line, col);
      whileStmt.right = whileBody;
      appendChild(outerBlk, whileStmt);

      let loweredCatch = this.lowerStmt(n.right);
      let catchThen = newNode(NodeKind.Block, line, col);
      if (n.nameLen > 0 && hasErrVar != 0) {
        appendChild(catchThen, makeLet(n.namePtr, n.nameLen, makeIdentView(errVar, line, col), line, col));
      }
      if (loweredCatch != null) {
        loweredCatch.next = null;
        appendChild(catchThen, loweredCatch);
      }
      let ifCaught = newNode(NodeKind.If, line, col);
      ifCaught.left = makeIdentView(caughtVar, line, col);
      ifCaught.right = catchThen;
      appendChild(outerBlk, ifCaught);
      return outerBlk;
    }

    let hoist = HoistList { head: null, tail: null };

    if (k == NodeKind.Throw) {
      if (this.curTryBlk != null) {
        let errExpr = this.lowerExpr(n.left, hoist, false);
        let catchJump = this.emitPropagateOrCatchBlock(errExpr, n.line, n.col);
        if (catchJump != null) return this.wrapWithHoist(hoist, catchJump);
      }
      let info = this.curThrowFn;
      if (info == null) {
        this.reportThrowsError(n.line, n.col, StringView.fromCString("'throw' is only allowed inside a 'throws' function" as usize));
        return n;
      }
      let errExpr = this.lowerExpr(n.left, hoist, false);
      n.kind = NodeKind.Return;
      n.op = 1; // mark as error return for `errdefer`
      n.left = makeErrRetLiteral(info.retStruct, 1, null, errExpr, n.line, n.col);
      return this.wrapWithHoist(hoist, n);
    }

    if (k == NodeKind.Return) {
      let nl = n.left;
      if (nl != null) n.left = this.lowerExpr(nl, hoist, false);
      let info = this.curThrowFn;
      if (info != null && n.op == 0) {
        n.left = makeErrRetLiteral(info.retStruct, 0, n.left, null, n.line, n.col);
      }
      return this.wrapWithHoist(hoist, n);
    }

    if (k == NodeKind.Let) {
      let nr = n.right;
      if (nr != null) n.right = this.lowerExpr(nr, hoist, false);
      return this.wrapWithHoist(hoist, n);
    }

    if (k == NodeKind.ExprStmt) {
      let nl = n.left;
      if (nl != null) n.left = this.lowerExpr(nl, hoist, false);
      return this.wrapWithHoist(hoist, n);
    }

    if (k == NodeKind.If) {
      let nl = n.left;
      if (nl != null) n.left = this.lowerExpr(nl, hoist, false);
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
      return this.wrapLoopWithTryCheck(n);
    }

    if (k == NodeKind.For) {
      let ex = n.extra;
      if (ex != null) {
        if (ex.kind == NodeKind.Let) {
          let exr = ex.right;
          if (exr != null) ex.right = this.lowerExpr(exr, hoist, false);
        } else if (ex.kind == NodeKind.ExprStmt) {
          let exl = ex.left;
          if (exl != null) ex.left = this.lowerExpr(exl, hoist, false);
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
      return this.wrapWithHoist(hoist, this.wrapLoopWithTryCheck(n));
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

  private findThrowingFwdCallInExpr(node: AstNode?): AstNode? {
    if (node == null) return null;
    if (node.kind == NodeKind.Call && this.findCallThrowingErrType(node) != null) {
      return node;
    }
    let l = this.findThrowingFwdCallInExpr(node.left);
    if (l != null) return l;
    return this.findThrowingFwdCallInExpr(node.right);
  }

  private lowerBoxTrampoline(fn: AstNode): bool {
    let body = fn.right;
    let frParam = fn.firstChild;
    if (body == null || body.kind != NodeKind.Block || frParam == null) return false;
    let fwdCall: AstNode? = null;
    let envLet: AstNode? = null;
    let cur = body.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Let && envLet == null) {
        envLet = cur;
      } else if (cur.kind == NodeKind.ExprStmt && fwdCall == null) {
        fwdCall = this.findThrowingFwdCallInExpr(cur.left);
      }
      cur = cur.next;
    }
    if (fwdCall == null) return false;

    let line = fn.line;
    let col = fn.col;
    let frName = frParam.nameView();
    let newBlk = newNode(NodeKind.Block, line, col);
    if (envLet != null) {
      envLet.next = null;
      appendChild(newBlk, envLet);
    }
    // Store the raw `__ErrRet__` struct pointer as `i64` into `_frm_N[0]`, then return 0.
    let toUsize = newNode(NodeKind.Cast, line, col);
    toUsize.left = fwdCall;
    toUsize.typeNode = makeType("usize" as usize, 5, line, col);
    let toI64 = newNode(NodeKind.Cast, line, col);
    toI64.left = toUsize;
    toI64.typeNode = makeType("i64" as usize, 3, line, col);

    let frIdx = newNode(NodeKind.Index, line, col);
    frIdx.left = makeIdentView(frName, line, col);
    frIdx.right = makeInt(0, line, col);

    let assign = newNode(NodeKind.Assign, line, col);
    assign.op = TK_EQ;
    assign.left = frIdx;
    assign.right = toI64;

    let es = newNode(NodeKind.ExprStmt, line, col);
    es.left = assign;
    appendChild(newBlk, es);

    let ret = newNode(NodeKind.Return, line, col);
    ret.left = makeInt(0, line, col);
    appendChild(newBlk, ret);

    fn.right = newBlk;
    return true;
  }

  private rewriteFnSignature(fn: AstNode): void {
    let tt = fn.throwsType;
    if (tt == null) return;
    let origRet = fn.extra;
    let isVoid = 1 if isVoidTypeNode(origRet) else 0;
    let retStruct = this.ensureErrRetStruct(origRet, tt, fn.line, fn.col);
    this.recordThrowFn(fn, retStruct, tt, isVoid);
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
        let traitName = d.nameView();
        let m = d.firstChild;
        while (m != null) {
          if (m.kind == NodeKind.Fn && m.throwsType != null) {
            this.recordThrowTraitMethod(traitName, m.nameView(), m.throwsType);
            this.rewriteFnSignature(m);
          }
          m = m.next;
        }
      }
      cur = d.next;
    }

    // Pass 2: Lower `throw`, `return`, implicit propagation, `try { } catch`, and `catch` in all function bodies.
    cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let body = d.right;
      if (d.kind == NodeKind.Fn && body != null) {
        if (isBoxTrampolineName(d.nameView()) && this.lowerBoxTrampoline(d)) {
          cur = d.next;
          continue;
        }
        let info = this.findThrowFn(d);
        this.curFn = d;
        this.curThrowFn = info;
        this.curTryBlk = null;
        this.inRethrowsThrowingFn = info != null && (d.op & DECL_FLAG_RETHROWS) != 0;
        let newBody = this.lowerStmt(body);
        d.right = newBody;
        if (info != null && info.isVoid != 0) {
          // Ensure falling off the end of a `void throws E` function returns an ok `__ErrRet__void__<E>`.
          let ret = newNode(NodeKind.Return, d.line, d.col);
          ret.left = makeErrRetLiteral(info.retStruct, 0, null, null, d.line, d.col);
          appendChild(newBody, ret);
        }
        this.curFn = null;
        this.curThrowFn = null;
        this.curTryBlk = null;
        this.inRethrowsThrowingFn = false;
      }
      cur = d.next;
    }
  }
}

export function lowerThrows(prog: AstNode): void {
  let pass = new ThrowsPass(prog);
  pass.run();
}
