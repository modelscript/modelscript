// SPDX-License-Identifier: AGPL-3.0-or-later
// RAII destructor lowering (caller-owns semantics with return elision, `LET_FLAG_ESCAPES`,
// and Heap/RC ownership cleanup).
//
// For any non-escaping local `let x = ...` whose type `T` defines a `destructor()` (hoisted to `T_destructor`),
// or any `LET_FLAG_HEAP_OWNED` / `LET_FLAG_RC_OWNED` local, synthesizes:
//   let __ownN = true;
//   let __raiiN = x;
//   defer { if (__ownN && (__raiiN as usize) != 0) { ... } }
// and marks `__ownN = false;` right before any `return x;` (or `return __ErrRet__ { value: x }`)
// so ownership transfers cleanly while error/early exits run the destructor.
// Callees never destroy borrowed parameters; escaping locals (`LET_FLAG_ESCAPES` without Heap/RC ownership)
// skip scope-exit destruction to prevent use-after-free.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { TK_ANDAND, TK_EQ, TK_NEQ } from "../parse/tokens";
import {
  AstNode,
  DECL_FLAG_RC_MANAGED,
  LET_FLAG_ESCAPES,
  LET_FLAG_HEAP_OWNED,
  LET_FLAG_RC_OWNED,
  NodeKind,
  appendChild,
  makeBlock,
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
import { getRcReuse } from "./alloc-config";
import { inferExprTypeNode } from "./monomorph";
import { findTypeCleanupFn, isClosesMethodOnType } from "./resources";

class DestructorEntry {
  typeName: String;
  fnName: String;
  next: DestructorEntry?;
}

class RaiiPass {
  private prog: AstNode;
  private dtors: DestructorEntry?;
  private ownCounter: i32;
  private hasRcReuseOrAlloc: bool;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.dtors = null;
    this.ownCounter = 0;
    this.hasRcReuseOrAlloc = false;
  }

  private hasSuffix(name: String, suffix: String): bool {
    return name.len > suffix.len && name.endsWith(suffix);
  }

  private isClosesFnName(fnName: String): bool {
    let cur = this.prog.firstChild;
    let closesSv = String.fromCString("closes" as usize);
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.hasName(fnName)) {
        let ann = cur.typeNode;
        while (ann != null) {
          if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv)) return true;
          ann = ann.next;
        }
        return false;
      }
      cur = cur.next;
    }
    return false;
  }

  private isClosesCallOnVar(callExpr: AstNode, varName: String, typeName: String): bool {
    let cal = callExpr.left;
    if (cal == null) return false;
    if (cal.kind == NodeKind.Ident) {
      let arg0 = callExpr.firstChild;
      return arg0 != null && arg0.kind == NodeKind.Ident && arg0.hasName(varName) && this.isClosesFnName(cal.nameView());
    }
    if (cal.kind == NodeKind.Member) {
      let calLeft = cal.left;
      if (calLeft != null && calLeft.kind == NodeKind.Ident && calLeft.hasName(varName)) {
        return typeName.len > 0 && isClosesMethodOnType(this.prog, typeName, cal.nameView());
      }
    }
    return false;
  }

  private elideClosesInStmt(stmt: AstNode?, varName: String, typeName: String, own: String, depth: i32): void {
    if (stmt == null || depth > 64) return;
    let k = stmt.kind;
    if (k == NodeKind.Lambda) return;
    if (k == NodeKind.Block) {
      let prev: AstNode? = null;
      let c = stmt.firstChild;
      while (c != null) {
        let nxt = c.next;
        if (c.kind == NodeKind.ExprStmt && c.left != null && c.left.kind == NodeKind.Call &&
            this.isClosesCallOnVar(c.left, varName, typeName)) {
          let clearStmt = this.makeAssignStmt(own, makeBool(0, c.line, c.col), c.line, c.col);
          clearStmt.next = c;
          if (prev == null) stmt.firstChild = clearStmt;
          else prev.next = clearStmt;
          prev = c;
          c = nxt;
          continue;
        }
        this.elideClosesInStmt(c, varName, typeName, own, depth + 1);
        prev = c;
        c = nxt;
      }
      return;
    }
    if (k == NodeKind.If) {
      this.elideClosesInStmt(stmt.right, varName, typeName, own, depth + 1);
      this.elideClosesInStmt(stmt.extra, varName, typeName, own, depth + 1);
      return;
    }
    if (k == NodeKind.While || k == NodeKind.ForIn) {
      this.elideClosesInStmt(stmt.right, varName, typeName, own, depth + 1);
      return;
    }
    if (k == NodeKind.For) {
      this.elideClosesInStmt(stmt.firstChild, varName, typeName, own, depth + 1);
    }
  }

  private elideClosesInSiblings(start: AstNode, varName: String, typeName: String, own: String): void {
    let prev: AstNode = start;
    let cur = start.next;
    while (cur != null) {
      let nxt = cur.next;
      if (cur.kind == NodeKind.ExprStmt && cur.left != null && cur.left.kind == NodeKind.Call &&
          this.isClosesCallOnVar(cur.left, varName, typeName)) {
        let clearStmt = this.makeAssignStmt(own, makeBool(0, cur.line, cur.col), cur.line, cur.col);
        prev.next = clearStmt;
        clearStmt.next = cur;
        prev = cur;
        cur = nxt;
        continue;
      }
      this.elideClosesInStmt(cur, varName, typeName, own, 0);
      prev = cur;
      cur = nxt;
    }
  }

  private isCompilerTemp(name: String): bool {
    return name.startsWith(String.fromCString("__" as usize));
  }

  private exprIsIdent(expr: AstNode?, name: String): bool {
    if (expr == null) return false;
    return expr.kind == NodeKind.Ident && expr.hasName(name);
  }

  private exprMovesVar(expr: AstNode?, varName: String, depth: i32): bool {
    if (expr == null || depth > 16) return false;
    if (this.exprIsIdent(expr, varName)) return true;
    if (expr.kind == NodeKind.Cast) {
      return this.exprMovesVar(expr.left, varName, depth + 1);
    }
    if (expr.kind == NodeKind.Ternary) {
      return this.exprMovesVar(expr.right, varName, depth + 1) || this.exprMovesVar(expr.extra, varName, depth + 1);
    }
    if (expr.kind == NodeKind.RecordLit) {
      let valField = String.fromCString("value" as usize);
      let errField = String.fromCString("error" as usize);
      let isUnion = expr.nameLen > 9 && expr.nameView().startsWith(String.fromCString("__Union__" as usize));
      let vPrefix = String.fromCString("_v" as usize);
      let prop = expr.firstChild;
      while (prop != null) {
        let pn = prop;
        if (pn.kind == NodeKind.Prop) {
          let matchProp =
            pn.hasName(valField) ||
            pn.hasName(errField) ||
            (isUnion && pn.nameLen >= 2 && pn.nameView().startsWith(vPrefix));
          if (matchProp && this.exprMovesVar(pn.right, varName, depth + 1)) {
            return true;
          }
        }
        prop = pn.next;
      }
    }
    // Compact union/enum RecordLit lowered to `{ let __cr = E { tag }; let __co = __cr as E__vK; __co._vK_0 = x; __cr }`.
    if (expr.kind == NodeKind.Block && expr.firstChild != null) {
      let vPrefix = String.fromCString("_v" as usize);
      let st = expr.firstChild;
      while (st != null) {
        let ex = st.left;
        if (st.kind == NodeKind.ExprStmt && ex != null && ex.kind == NodeKind.Assign) {
          let lhsM = ex.left;
          if (lhsM != null && lhsM.kind == NodeKind.Member &&
              lhsM.nameLen >= 2 && lhsM.nameView().startsWith(vPrefix) &&
              this.exprMovesVar(ex.right, varName, depth + 1)) {
            return true;
          }
        }
        st = st.next;
      }
    }
    return false;
  }

  private returnMovesVar(retNode: AstNode, varName: String): bool {
    let rv = retNode.left;
    if (rv == null) return false;
    return this.exprMovesVar(rv, varName, 0);
  }

  private isExistingValueExpr(expr: AstNode?, depth: i32): bool {
    if (expr == null || depth > 16) return false;
    if (expr.kind == NodeKind.Cast) return this.isExistingValueExpr(expr.left, depth + 1);
    return expr.kind == NodeKind.Ident || expr.kind == NodeKind.Member || expr.kind == NodeKind.Index;
  }

  private cloneTypeNode(ty: AstNode?, line: i32, col: i32, depth: i32): AstNode? {
    if (ty == null || depth > 8) return null;
    if (ty.kind != NodeKind.TypeNamed || ty.nameLen <= 0) return null;
    let copy = makeTypeView(ty.nameView(), line, col);
    let ch = ty.firstChild;
    while (ch != null) {
      let ccopy = this.cloneTypeNode(ch, line, col, depth + 1);
      if (ccopy != null) appendChild(copy, ccopy);
      ch = ch.next;
    }
    return copy;
  }

  private makeRetainStmt(varName: String, line: i32, col: i32): AstNode {
    let retainCall = makeCall(makeIdent("rcRetain" as usize, 8, line, col), line, col);
    let ptrCast = newNode(NodeKind.Cast, line, col);
    ptrCast.left = makeIdentView(varName, line, col);
    ptrCast.typeNode = makeType("usize" as usize, 5, line, col);
    appendChild(retainCall, ptrCast);
    let rs = newNode(NodeKind.ExprStmt, line, col);
    rs.left = retainCall;
    let thenBlk = makeBlock(line, col);
    appendChild(thenBlk, rs);

    let chkCast = newNode(NodeKind.Cast, line, col);
    chkCast.left = makeIdentView(varName, line, col);
    chkCast.typeNode = makeType("usize" as usize, 5, line, col);
    let nonNull = newNode(NodeKind.Binary, line, col);
    nonNull.op = TK_NEQ;
    nonNull.left = chkCast;
    nonNull.right = makeInt(0, line, col);

    let guardIf = newNode(NodeKind.If, line, col);
    guardIf.left = nonNull;
    guardIf.right = thenBlk;
    return guardIf;
  }

  private makeOwnClearStmt(own: String, line: i32, col: i32): AstNode {
    let assign = newNode(NodeKind.Assign, line, col);
    assign.op = TK_EQ;
    assign.left = makeIdentView(own, line, col);
    assign.right = makeBool(0, line, col);
    let es = newNode(NodeKind.ExprStmt, line, col);
    es.left = assign;
    return es;
  }

  private makeAssignStmt(lhsName: String, rhsExpr: AstNode, line: i32, col: i32): AstNode {
    let assign = newNode(NodeKind.Assign, line, col);
    assign.op = TK_EQ;
    assign.left = makeIdentView(lhsName, line, col);
    assign.right = rhsExpr;
    let es = newNode(NodeKind.ExprStmt, line, col);
    es.left = assign;
    return es;
  }

  private makeDeallocStmt(raiiAlias: String, isRcOwned: bool, line: i32, col: i32): AstNode {
    let fnPtr = ("rcRelease" as usize) if isRcOwned else ("Heap_deallocate" as usize);
    let fnLen = 9 if isRcOwned else 15;
    let deallocCall = makeCall(makeIdent(fnPtr, fnLen, line, col), line, col);
    let ptrCast = newNode(NodeKind.Cast, line, col);
    ptrCast.left = makeIdentView(raiiAlias, line, col);
    ptrCast.typeNode = makeType("usize" as usize, 5, line, col);
    appendChild(deallocCall, ptrCast);
    let ds = newNode(NodeKind.ExprStmt, line, col);
    ds.left = deallocCall;
    return ds;
  }

  private astRefsIdent(n: AstNode?, name: String, depth: i32): bool {
    if (n == null || depth > 64) return false;
    if (n.kind == NodeKind.Ident && n.hasName(name)) return true;
    if (this.astRefsIdent(n.left, name, depth + 1)) return true;
    if (this.astRefsIdent(n.right, name, depth + 1)) return true;
    if (this.astRefsIdent(n.extra, name, depth + 1)) return true;
    let c = n.firstChild;
    while (c != null) {
      if (this.astRefsIdent(c, name, depth + 1)) return true;
      c = c.next;
    }
    return false;
  }

  private tryBuildRcReuseBlock(
    rhsExpr: AstNode,
    varName: String,
    own: String,
    raiiAlias: String,
    line: i32,
    col: i32
  ): AstNode? {
    if (!getRcReuse() || !this.hasRcReuseOrAlloc) return null;

    let innerExpr: AstNode? = rhsExpr;
    let dtorArg: AstNode? = null;

    // Unwrap optional Form B: `{ let __rc_tM = <inner>; rcSetRawDtor(__rc_tM as usize, <dtorArg>); __rc_tM }`
    if (innerExpr != null && innerExpr.kind == NodeKind.Block) {
      let s0 = innerExpr.firstChild;
      let s1 = s0.next if s0 != null else null;
      let s2 = s1.next if s1 != null else null;
      if (
        s0 != null && s0.kind == NodeKind.Let && s0.right != null &&
        s0.nameView().startsWith(String.fromCString("__rc_t" as usize)) &&
        s1 != null && s1.kind == NodeKind.ExprStmt &&
        s2 != null && s2.kind == NodeKind.Ident && s2.next == null && s2.hasName(s0.nameView())
      ) {
        let rcCall = s1.left;
        let rcCallee = rcCall.left if rcCall != null else null;
        if (rcCall != null && rcCall.kind == NodeKind.Call && rcCallee != null &&
            rcCallee.kind == NodeKind.Ident &&
            rcCallee.hasName(String.fromCString("rcSetRawDtor" as usize))) {
          let a0 = rcCall.firstChild;
          let a1 = a0.next if a0 != null else null;
          if (a1 != null && a1.next == null) {
            dtorArg = a1;
            innerExpr = s0.right;
          }
        }
      }
    }

    let szExpr: AstNode? = null;
    let castTy: AstNode? = null;
    let ctorCall: AstNode? = null;
    let origTmpName = String.new(0, 0);

    // Match Form A: `{ let __newN = rcAlloc(sz) as T; T_constructor(__newN, ...args); __newN }`
    if (innerExpr != null && innerExpr.kind == NodeKind.Block) {
      let s0 = innerExpr.firstChild;
      let s1 = s0.next if s0 != null else null;
      let s2 = s1.next if s1 != null else null;
      if (
        s0 != null && s0.kind == NodeKind.Let && s0.right != null &&
        s1 != null && s1.kind == NodeKind.ExprStmt &&
        s2 != null && s2.kind == NodeKind.Ident && s2.next == null && s2.hasName(s0.nameView())
      ) {
        let castN = s0.right;
        let callN = castN.left if (castN != null && castN.kind == NodeKind.Cast) else null;
        let callCallee = callN.left if callN != null else null;
        let callArg0 = callN.firstChild if callN != null else null;
        if (
          callN != null && callN.kind == NodeKind.Call && callCallee != null &&
          callCallee.kind == NodeKind.Ident &&
          callCallee.hasName(String.fromCString("rcAlloc" as usize)) &&
          callArg0 != null && callArg0.next == null &&
          castN != null && castN.typeNode != null &&
          s1.left != null && s1.left.kind == NodeKind.Call
        ) {
          szExpr = callArg0;
          castTy = castN.typeNode;
          ctorCall = s1.left;
          origTmpName = s0.nameView();
        }
      }
    } else if (innerExpr != null && innerExpr.kind == NodeKind.Cast && innerExpr.typeNode != null) {
      // Match Form C: `rcAlloc(sz) as T` (no constructor)
      let callN = innerExpr.left;
      let callCallee = callN.left if callN != null else null;
      let callArg0 = callN.firstChild if callN != null else null;
      if (
        callN != null && callN.kind == NodeKind.Call && callCallee != null &&
        callCallee.kind == NodeKind.Ident &&
        callCallee.hasName(String.fromCString("rcAlloc" as usize)) &&
        callArg0 != null && callArg0.next == null
      ) {
        szExpr = callArg0;
        castTy = innerExpr.typeNode;
      }
    }

    if (szExpr == null || castTy == null) return null;

    // Ensure constructor args (skipping `this` = arg 0) do not reference `varName` or `raiiAlias`.
    if (ctorCall != null) {
      let c0 = ctorCall.firstChild;
      if (c0 == null || c0.kind != NodeKind.Ident || !c0.hasName(origTmpName)) return null;
      let arg = c0.next;
      while (arg != null) {
        if (this.astRefsIdent(arg, varName, 0) || this.astRefsIdent(arg, raiiAlias, 0)) {
          return null;
        }
        arg = arg.next;
      }
    }
    if (this.astRefsIdent(szExpr, varName, 0) || this.astRefsIdent(szExpr, raiiAlias, 0)) {
      return null;
    }

    let blk = makeBlock(line, col);

    // let __old_p: usize = (__own && (__raii as usize) != 0) ? (__raii as usize) : (0 as usize);
    let nonNullCmp = newNode(NodeKind.Binary, line, col);
    nonNullCmp.op = TK_NEQ;
    let ptrChk = newNode(NodeKind.Cast, line, col);
    ptrChk.left = makeIdentView(raiiAlias, line, col);
    ptrChk.typeNode = makeType("usize" as usize, 5, line, col);
    nonNullCmp.left = ptrChk;
    nonNullCmp.right = makeInt(0, line, col);
    let cond = newNode(NodeKind.Binary, line, col);
    cond.op = TK_ANDAND;
    cond.left = makeIdentView(own, line, col);
    cond.right = nonNullCmp;

    let oldUsize = newNode(NodeKind.Cast, line, col);
    oldUsize.left = makeIdentView(raiiAlias, line, col);
    oldUsize.typeNode = makeType("usize" as usize, 5, line, col);
    let zeroUsize = newNode(NodeKind.Cast, line, col);
    zeroUsize.left = makeInt(0, line, col);
    zeroUsize.typeNode = makeType("usize" as usize, 5, line, col);

    let tern = newNode(NodeKind.Ternary, line, col);
    tern.left = cond;
    tern.right = oldUsize;
    tern.extra = zeroUsize;

    let oldPtrName = this.freshRaiiTmpName(this.ownCounter);
    this.ownCounter += 1;
    let oldLet = makeLetView(oldPtrName, tern, line, col);
    oldLet.typeNode = makeType("usize" as usize, 5, line, col);
    appendChild(blk, oldLet);

    // let __new_p: T = rcReuseOrAlloc(__old_p, szExpr, 0 as usize) as T;
    let reuseCall = makeCall(makeIdent("rcReuseOrAlloc" as usize, 14, line, col), line, col);
    appendChild(reuseCall, makeIdentView(oldPtrName, line, col));
    szExpr.next = null;
    appendChild(reuseCall, szExpr);
    let zeroDtor = newNode(NodeKind.Cast, line, col);
    zeroDtor.left = makeInt(0, line, col);
    zeroDtor.typeNode = makeType("usize" as usize, 5, line, col);
    appendChild(reuseCall, zeroDtor);

    let castRes = newNode(NodeKind.Cast, line, col);
    castRes.left = reuseCall;
    castRes.typeNode = this.cloneTypeNode(castTy, line, col, 0);

    let newName = this.freshRaiiTmpName(this.ownCounter);
    this.ownCounter += 1;
    let newLet = makeLetView(newName, castRes, line, col);
    newLet.typeNode = this.cloneTypeNode(castTy, line, col, 0);
    appendChild(blk, newLet);

    // Run constructor in place if present
    if (ctorCall != null) {
      let c0 = ctorCall.firstChild;
      let rest = c0.next if c0 != null else null;
      let newThis = makeIdentView(newName, line, col);
      newThis.next = rest;
      ctorCall.firstChild = newThis;
      let ctorStmt = newNode(NodeKind.ExprStmt, line, col);
      ctorStmt.left = ctorCall;
      appendChild(blk, ctorStmt);
    }

    // Re-attach raw destructor trampoline if present
    if (dtorArg != null) {
      let setDtor = makeCall(makeIdent("rcSetRawDtor" as usize, 12, line, col), line, col);
      let newUsize = newNode(NodeKind.Cast, line, col);
      newUsize.left = makeIdentView(newName, line, col);
      newUsize.typeNode = makeType("usize" as usize, 5, line, col);
      appendChild(setDtor, newUsize);
      dtorArg.next = null;
      appendChild(setDtor, dtorArg);
      let ds = newNode(NodeKind.ExprStmt, line, col);
      ds.left = setDtor;
      appendChild(blk, ds);
    }

    appendChild(blk, this.makeAssignStmt(raiiAlias, makeIdentView(newName, line, col), line, col));
    appendChild(blk, this.makeAssignStmt(varName, makeIdentView(newName, line, col), line, col));
    appendChild(blk, this.makeAssignStmt(own, makeBool(1, line, col), line, col));
    return blk;
  }

  private buildReassignBlock(
    rhsExpr: AstNode,
    varName: String,
    varType: AstNode?,
    own: String,
    raiiAlias: String,
    dtor: DestructorEntry?,
    isHeapOwned: bool,
    isRcOwned: bool,
    line: i32,
    col: i32
  ): AstNode {
    if (isRcOwned && rhsExpr.kind != NodeKind.Null) {
      let reuseBlk = this.tryBuildRcReuseBlock(rhsExpr, varName, own, raiiAlias, line, col);
      if (reuseBlk != null) return reuseBlk;
    }
    let blk = makeBlock(line, col);
    let thenBlk = makeBlock(line, col);
    if (dtor != null && !isRcOwned && isHeapOwned) {
      let ptrName = String.fromCString("__raii_ptr" as usize);
      let ptrCast = newNode(NodeKind.Cast, line, col);
      ptrCast.left = makeIdentView(raiiAlias, line, col);
      ptrCast.typeNode = makeType("usize" as usize, 5, line, col);
      appendChild(thenBlk, makeLetView(ptrName, ptrCast, line, col));
      let dtorCall = makeCall(makeIdentView(dtor.fnName, line, col), line, col);
      appendChild(dtorCall, makeIdentView(raiiAlias, line, col));
      let cs = newNode(NodeKind.ExprStmt, line, col);
      cs.left = dtorCall;
      appendChild(thenBlk, cs);
      let deallocCall = makeCall(makeIdent("Heap_deallocate" as usize, 15, line, col), line, col);
      appendChild(deallocCall, makeIdentView(ptrName, line, col));
      let ds = newNode(NodeKind.ExprStmt, line, col);
      ds.left = deallocCall;
      appendChild(thenBlk, ds);
    } else {
      if (dtor != null && !isRcOwned) {
        let dtorCall = makeCall(makeIdentView(dtor.fnName, line, col), line, col);
        appendChild(dtorCall, makeIdentView(raiiAlias, line, col));
        let cs = newNode(NodeKind.ExprStmt, line, col);
        cs.left = dtorCall;
        appendChild(thenBlk, cs);
      }
      if (isHeapOwned || isRcOwned) {
        appendChild(thenBlk, this.makeDeallocStmt(raiiAlias, isRcOwned, line, col));
      }
    }

    let nonNullCmp = newNode(NodeKind.Binary, line, col);
    nonNullCmp.op = TK_NEQ;
    if (isRcOwned) {
      let ptrChk = newNode(NodeKind.Cast, line, col);
      ptrChk.left = makeIdentView(raiiAlias, line, col);
      ptrChk.typeNode = makeType("usize" as usize, 5, line, col);
      nonNullCmp.left = ptrChk;
      nonNullCmp.right = makeInt(0, line, col);
    } else {
      nonNullCmp.left = makeIdentView(raiiAlias, line, col);
      nonNullCmp.right = newNode(NodeKind.Null, line, col);
    }

    let c1 = newNode(NodeKind.Binary, line, col);
    c1.op = TK_ANDAND;
    c1.left = makeIdentView(own, line, col);
    c1.right = nonNullCmp;

    if (rhsExpr.kind == NodeKind.Null) {
      let guardIf = newNode(NodeKind.If, line, col);
      guardIf.left = c1;
      guardIf.right = thenBlk;
      appendChild(blk, guardIf);
      appendChild(blk, this.makeAssignStmt(raiiAlias, newNode(NodeKind.Null, line, col), line, col));
      appendChild(blk, this.makeAssignStmt(varName, newNode(NodeKind.Null, line, col), line, col));
      appendChild(blk, this.makeAssignStmt(own, makeBool(0, line, col), line, col));
      return blk;
    }

    let tmpName = this.freshRaiiTmpName(this.ownCounter);
    this.ownCounter += 1;
    let tmpLet = makeLetView(tmpName, rhsExpr, line, col);
    if (varType != null) {
      tmpLet.typeNode = this.cloneTypeNode(varType, line, col, 0);
    }
    appendChild(blk, tmpLet);

    let needsRcRetain = isRcOwned && this.isExistingValueExpr(rhsExpr, 0);
    if (needsRcRetain) {
      appendChild(blk, this.makeRetainStmt(tmpName, line, col));
    }

    let guardCond = c1;
    if (!needsRcRetain) {
      // Guard self-assignment `x = x` when RHS was not freshly retained
      let oldUsize2 = newNode(NodeKind.Cast, line, col);
      oldUsize2.left = makeIdentView(raiiAlias, line, col);
      oldUsize2.typeNode = makeType("usize" as usize, 5, line, col);
      let newUsize = newNode(NodeKind.Cast, line, col);
      newUsize.left = makeIdentView(tmpName, line, col);
      newUsize.typeNode = makeType("usize" as usize, 5, line, col);
      let notSelfCmp = newNode(NodeKind.Binary, line, col);
      notSelfCmp.op = TK_NEQ;
      notSelfCmp.left = oldUsize2;
      notSelfCmp.right = newUsize;

      let c2 = newNode(NodeKind.Binary, line, col);
      c2.op = TK_ANDAND;
      c2.left = c1;
      c2.right = notSelfCmp;
      guardCond = c2;
    }

    let guardIf = newNode(NodeKind.If, line, col);
    guardIf.left = guardCond;
    guardIf.right = thenBlk;
    appendChild(blk, guardIf);

    appendChild(blk, this.makeAssignStmt(raiiAlias, makeIdentView(tmpName, line, col), line, col));
    appendChild(blk, this.makeAssignStmt(varName, makeIdentView(tmpName, line, col), line, col));
    appendChild(blk, this.makeAssignStmt(own, makeBool(1, line, col), line, col));
    return blk;
  }

  private elideReturnsInStmt(
    stmt: AstNode,
    varName: String,
    varType: AstNode?,
    own: String,
    raiiAlias: String,
    dtor: DestructorEntry?,
    isHeapOwned: bool,
    isRcOwned: bool,
    depth: i32
  ): AstNode {
    if (depth > 128) return stmt;
    let n = stmt;
    let k = n.kind;
    if (k == NodeKind.Return && this.returnMovesVar(n, varName)) {
      let next = n.next;
      n.next = null;
      let blk = makeBlock(n.line, n.col);
      appendChild(blk, this.makeOwnClearStmt(own, n.line, n.col));
      appendChild(blk, n);
      blk.next = next;
      return blk;
    }
    if (k == NodeKind.Block && n.op == 1) {
      let fc = n.firstChild;
      if (fc != null && fc.kind == NodeKind.Let && this.exprIsIdent(fc.right, varName)) {
        let clearStmt = this.makeOwnClearStmt(own, n.line, n.col);
        clearStmt.next = fc;
        n.firstChild = clearStmt;
        return n;
      }
    }
    // Destroy/free-before-overwrite on `varName = rhs;` for RAII, Heap, and RC locals.
    if ((dtor != null || isHeapOwned || isRcOwned) && k == NodeKind.ExprStmt) {
      let ex = n.left;
      if (ex != null && ex.kind == NodeKind.Assign && ex.op == TK_EQ && this.exprIsIdent(ex.left, varName) && ex.right != null) {
        let next = n.next;
        let blk = this.buildReassignBlock(ex.right, varName, varType, own, raiiAlias, dtor, isHeapOwned, isRcOwned, n.line, n.col);
        blk.next = next;
        return blk;
      }
    }
    switch (k) {
      case NodeKind.Block: {
        let prev: AstNode? = null;
        let cur = n.firstChild;
        while (cur != null) {
          let cn = cur;
          if (cn.kind == NodeKind.Let && cn.hasName(varName)) {
            break;
          }
          let nxt = cn.next;
          let repl = this.elideReturnsInStmt(cn, varName, varType, own, raiiAlias, dtor, isHeapOwned, isRcOwned, depth + 1);
          if (repl != cn) {
            repl.next = nxt;
            if (prev == null) n.firstChild = repl;
            else prev.next = repl;
          }
          prev = repl;
          cur = nxt;
        }
        return n;
      }
      case NodeKind.If: {
        let r = n.right;
        if (r != null) {
          n.right = this.elideReturnsInStmt(r, varName, varType, own, raiiAlias, dtor, isHeapOwned, isRcOwned, depth + 1);
        }
        let ex = n.extra;
        if (ex != null) {
          n.extra = this.elideReturnsInStmt(ex, varName, varType, own, raiiAlias, dtor, isHeapOwned, isRcOwned, depth + 1);
        }
        return n;
      }
      case NodeKind.While: {
        let r = n.right;
        if (r != null) n.right = this.elideReturnsInStmt(r, varName, varType, own, raiiAlias, dtor, isHeapOwned, isRcOwned, depth + 1);
        return n;
      }
      case NodeKind.For: {
        let fc = n.firstChild;
        if (fc != null) n.firstChild = this.elideReturnsInStmt(fc, varName, varType, own, raiiAlias, dtor, isHeapOwned, isRcOwned, depth + 1);
        let step = n.right;
        if (
          (dtor != null || isHeapOwned || isRcOwned) &&
          step != null &&
          step.kind == NodeKind.Assign &&
          step.op == TK_EQ &&
          this.exprIsIdent(step.left, varName) &&
          step.right != null
        ) {
          n.right = this.buildReassignBlock(step.right, varName, varType, own, raiiAlias, dtor, isHeapOwned, isRcOwned, step.line, step.col);
        }
        return n;
      }
      case NodeKind.Defer: {
        let l = n.left;
        if (l != null) n.left = this.elideReturnsInStmt(l, varName, varType, own, raiiAlias, dtor, isHeapOwned, isRcOwned, depth + 1);
        return n;
      }
      default: {}
    }
    return n;
  }

  private elideReturnsInSiblings(
    start: AstNode?,
    varName: String,
    varType: AstNode?,
    own: String,
    raiiAlias: String,
    dtor: DestructorEntry?,
    isHeapOwned: bool,
    isRcOwned: bool,
    prevNode: AstNode?
  ): void {
    let prev = prevNode;
    let cur = start;
    while (cur != null) {
      let cn = cur;
      if (cn.kind == NodeKind.Let && cn.hasName(varName)) {
        break;
      }
      let nxt = cn.next;
      let repl = this.elideReturnsInStmt(cn, varName, varType, own, raiiAlias, dtor, isHeapOwned, isRcOwned, 0);
      if (repl != cn) {
        repl.next = nxt;
        if (prev != null) prev.next = repl;
      }
      prev = repl;
      cur = nxt;
    }
  }

  private isDeclaredType(name: String): bool {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if ((d.kind == NodeKind.Class || d.kind == NodeKind.Struct) && d.hasName(name)) {
        return true;
      }
      cur = d.next;
    }
    return false;
  }

  private isDtorFn(name: String): bool {
    let cur = this.dtors;
    while (cur != null) {
      let e = cur;
      if (e.fnName.equals(name)) return true;
      cur = e.next;
    }
    return false;
  }

  public collectDestructors(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Class || d.kind == NodeKind.Struct) {
        let tname = d.nameView();
        let cleanupFn = findTypeCleanupFn(this.prog, tname);
        if (cleanupFn.len > 0) {
          this.dtors = DestructorEntry {
            typeName: tname,
            fnName: cleanupFn,
            next: this.dtors,
          };
        }
      }
      cur = d.next;
    }
  }

  private findClassBaseName(name: String): String {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Class && d.hasName(name)) {
        let baseTy = d.right;
        if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.nameLen > 0) {
          return baseTy.nameView();
        }
        return String.new(0, 0);
      }
      cur = d.next;
    }
    return String.new(0, 0);
  }

  private findDtorForType(ty: AstNode?): DestructorEntry? {
    if (ty == null) return null;
    let curTy: AstNode = ty;
    if (curTy.kind == NodeKind.TypeNamed && curTy.hasName(String.fromCString("opt" as usize))) {
      let inner = curTy.firstChild;
      if (inner == null) return null;
      curTy = inner;
    }
    if (curTy.kind != NodeKind.TypeNamed || curTy.firstChild != null) return null;
    let curName = curTy.nameView();
    let hops = 0;
    while (curName.len > 0 && hops < 8) {
      let cur = this.dtors;
      while (cur != null) {
        let e = cur;
        if (e.typeName.equals(curName)) return e;
        cur = e.next;
      }
      curName = this.findClassBaseName(curName);
      hops += 1;
    }
    return null;
  }

  private freshOwnName(): String {
    let b = new ByteBuffer(20);
    b.writeString("__own" as u8*);
    b.writeDecimalI32(this.ownCounter);
    this.ownCounter += 1;
    return b.toView();
  }

  private freshRaiiName(id: i32): String {
    let b = new ByteBuffer(20);
    b.writeString("__raii" as u8*);
    b.writeDecimalI32(id);
    return b.toView();
  }

  private freshRaiiTmpName(id: i32): String {
    let b = new ByteBuffer(24);
    b.writeString("__raii_tmp" as u8*);
    b.writeDecimalI32(id);
    return b.toView();
  }

  private lowerBlock(curFn: AstNode?, blk: AstNode, depth: i32): void {
    if (depth > 128) return;
    let cur = blk.firstChild;
    while (cur != null) {
      let n = cur;
      let nxt = n.next;
      if (n.kind == NodeKind.Block) {
        this.lowerBlock(curFn, n, depth + 1);
      } else if (n.kind == NodeKind.If) {
        let r = n.right;
        if (r != null) this.lowerStmt(curFn, r, depth + 1);
        let ex = n.extra;
        if (ex != null) this.lowerStmt(curFn, ex, depth + 1);
      } else if (n.kind == NodeKind.While) {
        let r = n.right;
        if (r != null) this.lowerStmt(curFn, r, depth + 1);
      } else if (n.kind == NodeKind.For) {
        let ex = n.extra;
        if (ex != null && ex.kind == NodeKind.Let && !this.isCompilerTemp(ex.nameView()) && ex.right != null) {
          let exTy = ex.typeNode;
          if (exTy == null) exTy = inferExprTypeNode(this.prog, curFn, ex.right, 0);
          let exDtor = this.findDtorForType(exTy);
          let exOwned = exDtor != null || (ex.op & (LET_FLAG_HEAP_OWNED | LET_FLAG_RC_OWNED)) != 0;
          if (exOwned) {
            let wrap = makeBlock(n.line, n.col);
            n.extra = null;
            ex.next = null;
            let fc = n.firstChild;
            if (fc != null) this.lowerStmt(curFn, fc, depth + 1);
            let fCopy = newNode(NodeKind.For, n.line, n.col);
            fCopy.left = n.left;
            fCopy.right = n.right;
            fCopy.firstChild = n.firstChild;
            fCopy.extPtr = n.extPtr;
            fCopy.extLen = n.extLen;
            appendChild(wrap, ex);
            appendChild(wrap, fCopy);
            n.kind = NodeKind.Block;
            n.left = null;
            n.right = null;
            n.extra = null;
            n.firstChild = wrap.firstChild;
            this.lowerBlock(curFn, n, depth + 1);
            cur = nxt;
            continue;
          }
        }
        let fc = n.firstChild;
        if (fc != null) this.lowerStmt(curFn, fc, depth + 1);
      } else if (n.kind == NodeKind.Defer) {
        let l = n.left;
        if (l != null) this.lowerStmt(curFn, l, depth + 1);
      } else if (n.kind == NodeKind.Let && !this.isCompilerTemp(n.nameView())) {
        let initExpr = n.right;
        if (initExpr != null) {
          let ty = n.typeNode;
          if (ty == null) ty = inferExprTypeNode(this.prog, curFn, initExpr, 0);
          let isUsingGuarded = (
            nxt != null &&
            nxt.kind == NodeKind.Let &&
            nxt.nameView().startsWith(String.fromCString("__uo" as usize))
          );
          let dtor = null if isUsingGuarded else this.findDtorForType(ty);
          let isHeapOwned = (n.op & LET_FLAG_HEAP_OWNED) != 0;
          let isRcOwned = (n.op & LET_FLAG_RC_OWNED) != 0;
          let isEscaping = (n.op & LET_FLAG_ESCAPES) != 0;
          let isBorrowedSingleton = (
            dtor != null &&
            !isRcOwned &&
            !isHeapOwned &&
            this.exprReturnsGlobalOrEscaping(initExpr)
          );
          if ((isEscaping && !isRcOwned && !isHeapOwned) || isBorrowedSingleton) {
            // Escaping local (stored into global/field/container/escaping-call) or
            // borrowed reference returned from a global/escaping-singleton getter:
            // skip emitting scope-exit destructor to prevent use-after-free.
          } else if (dtor != null || isHeapOwned || isRcOwned) {
            let varName = n.nameView();
            let ownId = this.ownCounter;
            let own = this.freshOwnName();
            let ownLet = makeLetView(own, makeBool(1, n.line, n.col), n.line, n.col);
            let raiiAlias = this.freshRaiiName(ownId);
            let raiiLet = makeLetView(raiiAlias, makeIdentView(varName, n.line, n.col), n.line, n.col);
            let dtorOwn = own;
            let dtorOwnLet: AstNode? = null;
            if (dtor != null && !isRcOwned && isHeapOwned) {
              dtorOwn = this.freshOwnName();
              dtorOwnLet = makeLetView(dtorOwn, makeBool(1, n.line, n.col), n.line, n.col);
            }

            let thenBlk = makeBlock(n.line, n.col);
            if (dtor != null && !isRcOwned && isHeapOwned) {
              let ptrName = String.fromCString("__raii_ptr" as usize);
              let ptrCast = newNode(NodeKind.Cast, n.line, n.col);
              ptrCast.left = makeIdentView(raiiAlias, n.line, n.col);
              ptrCast.typeNode = makeType("usize" as usize, 5, n.line, n.col);
              appendChild(thenBlk, makeLetView(ptrName, ptrCast, n.line, n.col));
              let dtorCall = makeCall(makeIdentView(dtor.fnName, n.line, n.col), n.line, n.col);
              appendChild(dtorCall, makeIdentView(raiiAlias, n.line, n.col));
              let callStmt = newNode(NodeKind.ExprStmt, n.line, n.col);
              callStmt.left = dtorCall;
              let dtorThen = makeBlock(n.line, n.col);
              appendChild(dtorThen, callStmt);
              let dtorGuard = newNode(NodeKind.If, n.line, n.col);
              dtorGuard.left = makeIdentView(dtorOwn, n.line, n.col);
              dtorGuard.right = dtorThen;
              appendChild(thenBlk, dtorGuard);
              let deallocCall = makeCall(makeIdent("Heap_deallocate" as usize, 15, n.line, n.col), n.line, n.col);
              appendChild(deallocCall, makeIdentView(ptrName, n.line, n.col));
              let ds = newNode(NodeKind.ExprStmt, n.line, n.col);
              ds.left = deallocCall;
              appendChild(thenBlk, ds);
            } else {
              if (dtor != null && !isRcOwned) {
                let dtorCall = makeCall(makeIdentView(dtor.fnName, n.line, n.col), n.line, n.col);
                appendChild(dtorCall, makeIdentView(raiiAlias, n.line, n.col));
                let callStmt = newNode(NodeKind.ExprStmt, n.line, n.col);
                callStmt.left = dtorCall;
                appendChild(thenBlk, callStmt);
              }
              if (isHeapOwned || isRcOwned) {
                appendChild(thenBlk, this.makeDeallocStmt(raiiAlias, isRcOwned, n.line, n.col));
              }
            }

            let nonNullCmp = newNode(NodeKind.Binary, n.line, n.col);
            nonNullCmp.op = TK_NEQ;
            if (isRcOwned) {
              let ptrChk = newNode(NodeKind.Cast, n.line, n.col);
              ptrChk.left = makeIdentView(raiiAlias, n.line, n.col);
              ptrChk.typeNode = makeType("usize" as usize, 5, n.line, n.col);
              nonNullCmp.left = ptrChk;
              nonNullCmp.right = makeInt(0, n.line, n.col);
            } else {
              nonNullCmp.left = makeIdentView(raiiAlias, n.line, n.col);
              nonNullCmp.right = newNode(NodeKind.Null, n.line, n.col);
            }

            let guardCond = newNode(NodeKind.Binary, n.line, n.col);
            guardCond.op = TK_ANDAND;
            guardCond.left = makeIdentView(own, n.line, n.col);
            guardCond.right = nonNullCmp;

            let guardIf = newNode(NodeKind.If, n.line, n.col);
            guardIf.left = guardCond;
            guardIf.right = thenBlk;

            let deferNode = newNode(NodeKind.Defer, n.line, n.col);
            deferNode.op = 0;
            deferNode.left = guardIf;

            ownLet.next = raiiLet;
            if (dtorOwnLet != null) {
              raiiLet.next = dtorOwnLet;
              dtorOwnLet.next = deferNode;
            } else {
              raiiLet.next = deferNode;
            }
            deferNode.next = nxt;
            n.next = ownLet;

            if (dtor != null && !isRcOwned) {
              this.elideClosesInSiblings(deferNode, varName, dtor.typeName, dtorOwn);
            }
            this.elideReturnsInSiblings(nxt, varName, ty, own, raiiAlias, dtor, isHeapOwned, isRcOwned, deferNode);
            nxt = deferNode.next;
          }
        }
      }
      cur = nxt;
    }
  }

  private lowerStmt(curFn: AstNode?, stmt: AstNode?, depth: i32): void {
    if (stmt == null || depth > 128) return;
    let n = stmt;
    if (n.kind == NodeKind.Block) this.lowerBlock(curFn, n, depth + 1);
    else if (n.kind == NodeKind.If) {
      let r = n.right;
      if (r != null) this.lowerStmt(curFn, r, depth + 1);
      let ex = n.extra;
      if (ex != null) this.lowerStmt(curFn, ex, depth + 1);
    } else if (n.kind == NodeKind.While) {
      let r = n.right;
      if (r != null) this.lowerStmt(curFn, r, depth + 1);
    } else if (n.kind == NodeKind.For) {
      let fc = n.firstChild;
      if (fc != null) this.lowerStmt(curFn, fc, depth + 1);
    } else if (n.kind == NodeKind.Defer) {
      let l = n.left;
      if (l != null) this.lowerStmt(curFn, l, depth + 1);
    }
  }

  private hasFnNamed(name: String): bool {
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.hasName(name)) return true;
      cur = cur.next;
    }
    return false;
  }

  private findFnNamed(name: String): AstNode? {
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.hasName(name)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private isGlobalLetName(name: String): bool {
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.GlobalLet && cur.hasName(name)) return true;
      cur = cur.next;
    }
    return false;
  }

  private stmtHasEscapingLetNamed(stmt: AstNode?, name: String, depth: i32): bool {
    if (stmt == null || depth > 48) return false;
    let k = stmt.kind;
    if (k == NodeKind.Let) {
      if (stmt.hasName(name) && (stmt.op & LET_FLAG_ESCAPES) != 0) return true;
      return false;
    }
    if (k == NodeKind.Block) {
      let c = stmt.firstChild;
      while (c != null) {
        if (this.stmtHasEscapingLetNamed(c, name, depth + 1)) return true;
        c = c.next;
      }
      return false;
    }
    if (k == NodeKind.If) {
      if (this.stmtHasEscapingLetNamed(stmt.right, name, depth + 1)) return true;
      return this.stmtHasEscapingLetNamed(stmt.extra, name, depth + 1);
    }
    if (k == NodeKind.While) {
      return this.stmtHasEscapingLetNamed(stmt.right, name, depth + 1);
    }
    if (k == NodeKind.For) {
      if (this.stmtHasEscapingLetNamed(stmt.extra, name, depth + 1)) return true;
      return this.stmtHasEscapingLetNamed(stmt.firstChild, name, depth + 1);
    }
    return false;
  }

  private stmtReturnsGlobalOrEscaping(fnBody: AstNode, stmt: AstNode?, depth: i32): bool {
    if (stmt == null || depth > 48) return false;
    let k = stmt.kind;
    if (k == NodeKind.Return) {
      let rv = stmt.left;
      while (rv != null && rv.kind == NodeKind.Cast) rv = rv.left;
      if (rv != null && rv.kind == NodeKind.Ident) {
        let rn = rv.nameView();
        if (this.isGlobalLetName(rn)) return true;
        if (this.stmtHasEscapingLetNamed(fnBody, rn, 0)) return true;
      }
      return false;
    }
    if (k == NodeKind.Block) {
      let c = stmt.firstChild;
      while (c != null) {
        if (this.stmtReturnsGlobalOrEscaping(fnBody, c, depth + 1)) return true;
        c = c.next;
      }
      return false;
    }
    if (k == NodeKind.If) {
      if (this.stmtReturnsGlobalOrEscaping(fnBody, stmt.right, depth + 1)) return true;
      return this.stmtReturnsGlobalOrEscaping(fnBody, stmt.extra, depth + 1);
    }
    if (k == NodeKind.While) {
      return this.stmtReturnsGlobalOrEscaping(fnBody, stmt.right, depth + 1);
    }
    if (k == NodeKind.For) {
      return this.stmtReturnsGlobalOrEscaping(fnBody, stmt.firstChild, depth + 1);
    }
    return false;
  }

  private exprReturnsGlobalOrEscaping(expr: AstNode?): bool {
    let e = expr;
    while (e != null && e.kind == NodeKind.Cast) e = e.left;
    if (e == null) return false;
    if (e.kind == NodeKind.Ident) {
      return this.isGlobalLetName(e.nameView());
    }
    if (e.kind == NodeKind.Call) {
      let cal = e.left;
      if (cal != null && cal.kind == NodeKind.Ident) {
        let calleeFn = this.findFnNamed(cal.nameView());
        if (calleeFn != null && calleeFn.right != null) {
          return this.stmtReturnsGlobalOrEscaping(calleeFn.right, calleeFn.right, 0);
        }
      }
    }
    return false;
  }

  private joinTypeFnName(typeName: String, suffix: String): String {
    let b = new ByteBuffer(typeName.len + suffix.len + 2);
    b.writeView(typeName);
    b.writeView(suffix);
    return b.toView();
  }

  private hasDeclAnn(decl: AstNode, name: String): bool {
    let a = decl.extra;
    while (a != null) {
      if (a.hasName(name)) return true;
      a = a.next;
    }
    return false;
  }

  private isTaggedVariantFieldName(name: String): bool {
    let len = name.len as i32;
    if (len < 5) return false;
    if ((name.data[0] as i32) != '_' || (name.data[1] as i32) != 'v') return false;
    let i = 2;
    let tagDigits = 0;
    while (i < len) {
      let c = name.data[i] as i32;
      if (c >= '0' && c <= '9') {
        tagDigits += 1;
        i += 1;
      } else {
        break;
      }
    }
    if (tagDigits == 0 || i >= len || (name.data[i] as i32) != '_') return false;
    i += 1;
    let idxDigits = 0;
    while (i < len) {
      let c = name.data[i] as i32;
      if (c >= '0' && c <= '9') {
        idxDigits += 1;
        i += 1;
      } else {
        return false;
      }
    }
    return idxDigits > 0;
  }

  private isUncompactedTaggedEnum(d: AstNode): bool {
    if (d.kind != NodeKind.Struct) return false;
    let f = d.firstChild;
    while (f != null && f.kind != NodeKind.Field) f = f.next;
    if (f == null || !f.hasName(String.fromCString("tag" as usize))) return false;
    let ttn = f.typeNode;
    if (ttn == null || ttn.kind != NodeKind.TypeNamed || !ttn.hasName(String.fromCString("i32" as usize))) return false;
    let variantFields = 0;
    let cur = f.next;
    while (cur != null) {
      if (cur.kind == NodeKind.Field) {
        if (!this.isTaggedVariantFieldName(cur.nameView())) return false;
        variantFields += 1;
      }
      cur = cur.next;
    }
    return variantFields > 0;
  }

  private shouldSkipFieldDropType(d: AstNode): bool {
    let nv = d.nameView();
    if (nv.len >= 2 && nv.startsWith(String.fromCString("__" as usize))) return true;
    if (this.hasDeclAnn(d, String.fromCString("reference" as usize))) return true;
    if (this.hasDeclAnn(d, String.fromCString("__compact_enum" as usize))) return true;
    // Tagged enums are compacted into `@__compact_enum` in `lowerUnions`, which runs AFTER
    // `analyzeAndLowerAllocations` calls `synthesizeFieldDestructorsOnly`. Skip them here so
    // inactive/overlapping variant payload slots are never unconditionally `rcRelease`d.
    if (this.isUncompactedTaggedEnum(d)) return true;
    return false;
  }

  private isInlineValueStructName(name: String): bool {
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Struct && cur.hasName(name)) {
        return !this.hasDeclAnn(cur, String.fromCString("reference" as usize));
      }
      cur = cur.next;
    }
    return false;
  }

  private isRcManagedTypeName(name: String): bool {
    if (!this.hasFnNamed(String.fromCString("rcRelease" as usize))) return false;
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Class && cur.hasName(name) && (cur.op & DECL_FLAG_RC_MANAGED) != 0) {
        return true;
      }
      cur = cur.next;
    }
    let trampName = this.joinTypeFnName(String.fromCString("__rc_dtor_" as usize), name);
    return this.hasFnNamed(trampName);
  }

  private findDtorByName(name: String): DestructorEntry? {
    let curName = name;
    let hops = 0;
    while (curName.len > 0 && hops < 8) {
      let cur = this.dtors;
      while (cur != null) {
        if (cur.typeName.equals(curName)) return cur;
        cur = cur.next;
      }
      curName = this.findClassBaseName(curName);
      hops += 1;
    }
    return null;
  }

  private isParamNameOfCtor(ctor: AstNode, name: String): bool {
    let p = ctor.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param && p.hasName(name)) {
        if (!p.hasName(String.fromCString("this" as usize)) &&
            !p.hasName(String.fromCString("self" as usize))) {
          return true;
        }
      }
      p = p.next;
    }
    return false;
  }

  private exprIsCtorParam(ctor: AstNode, expr: AstNode?, depth: i32): bool {
    if (expr == null || depth > 8) return false;
    if (expr.kind == NodeKind.Ident) return this.isParamNameOfCtor(ctor, expr.nameView());
    if (expr.kind == NodeKind.Cast) return this.exprIsCtorParam(ctor, expr.left, depth + 1);
    return false;
  }

  private stmtBorrowsField(ctor: AstNode, stmt: AstNode?, fieldName: String, depth: i32): bool {
    if (stmt == null || depth > 64) return false;
    let k = stmt.kind;
    if (k == NodeKind.Block) {
      let c = stmt.firstChild;
      while (c != null) {
        if (this.stmtBorrowsField(ctor, c, fieldName, depth + 1)) return true;
        c = c.next;
      }
      return false;
    }
    if (k == NodeKind.ExprStmt) {
      let ex = stmt.left;
      if (ex != null && ex.kind == NodeKind.Assign && ex.op == TK_EQ) {
        let exL = ex.left;
        if (exL != null && exL.kind == NodeKind.Member && exL.hasName(fieldName)) {
          let exLL = exL.left;
          if (exLL != null && exLL.kind == NodeKind.Ident &&
              (exLL.hasName(String.fromCString("this" as usize)) ||
               exLL.hasName(String.fromCString("self" as usize)))) {
            if (this.exprIsCtorParam(ctor, ex.right, 0)) return true;
          }
        }
      }
      return false;
    }
    if (k == NodeKind.If) {
      return this.stmtBorrowsField(ctor, stmt.right, fieldName, depth + 1) ||
             this.stmtBorrowsField(ctor, stmt.extra, fieldName, depth + 1);
    }
    if (k == NodeKind.While) {
      return this.stmtBorrowsField(ctor, stmt.right, fieldName, depth + 1);
    }
    if (k == NodeKind.For) {
      return this.stmtBorrowsField(ctor, stmt.firstChild, fieldName, depth + 1);
    }
    return false;
  }

  private exprIsSelfField(expr: AstNode?, selfName: String, fieldName: String, depth: i32): bool {
    if (expr == null || depth > 8) return false;
    if (expr.kind == NodeKind.Cast) return this.exprIsSelfField(expr.left, selfName, fieldName, depth + 1);
    let el = expr.left;
    return expr.kind == NodeKind.Member && expr.hasName(fieldName) &&
           el != null && el.kind == NodeKind.Ident && el.hasName(selfName);
  }

  private exprIsLocalIdent(expr: AstNode?, localName: String, depth: i32): bool {
    if (expr == null || depth > 8) return false;
    if (expr.kind == NodeKind.Cast) return this.exprIsLocalIdent(expr.left, localName, depth + 1);
    return expr.kind == NodeKind.Ident && expr.hasName(localName);
  }

  private stmtDropsLocal(stmt: AstNode?, localName: String, depth: i32): bool {
    if (stmt == null || depth > 64) return false;
    let k = stmt.kind;
    if (k == NodeKind.Call) {
      let cal = stmt.left;
      if (cal != null && cal.kind == NodeKind.Ident) {
        let cn = cal.nameView();
        let isDropCallee =
          cn.equals(String.fromCString("rcRelease" as usize)) ||
          this.hasSuffix(cn, String.fromCString("_destructor" as usize)) ||
          this.hasSuffix(cn, String.fromCString("_drop" as usize)) ||
          this.isClosesFnName(cn) ||
          this.isDtorFn(cn);
        if (isDropCallee) {
          let arg = stmt.firstChild;
          while (arg != null) {
            if (this.exprIsLocalIdent(arg, localName, 0)) return true;
            arg = arg.next;
          }
        }
      } else if (cal != null && cal.kind == NodeKind.Member) {
        let mn = cal.nameView();
        if ((mn.equals(String.fromCString("destructor" as usize)) ||
             mn.equals(String.fromCString("drop" as usize)) ||
             mn.equals(String.fromCString("free" as usize)) ||
             mn.equals(String.fromCString("close" as usize)) ||
             mn.equals(String.fromCString("unlock" as usize))) &&
            this.exprIsLocalIdent(cal.left, localName, 0)) {
          return true;
        }
      }
      return false;
    }
    if (k == NodeKind.Block) {
      let c = stmt.firstChild;
      while (c != null) {
        if (this.stmtDropsLocal(c, localName, depth + 1)) return true;
        c = c.next;
      }
      return false;
    }
    if (k == NodeKind.If) {
      return this.stmtDropsLocal(stmt.right, localName, depth + 1) ||
             this.stmtDropsLocal(stmt.extra, localName, depth + 1);
    }
    if (k == NodeKind.ExprStmt || k == NodeKind.Defer) {
      return this.stmtDropsLocal(stmt.left, localName, depth + 1);
    }
    if (k == NodeKind.While) {
      return this.stmtDropsLocal(stmt.right, localName, depth + 1);
    }
    if (k == NodeKind.For) {
      return this.stmtDropsLocal(stmt.firstChild, localName, depth + 1);
    }
    return false;
  }

  private stmtDropsField(stmt: AstNode?, selfName: String, fieldName: String, depth: i32): bool {
    if (stmt == null || depth > 64) return false;
    let k = stmt.kind;
    if (k == NodeKind.Call) {
      let cal = stmt.left;
      if (cal != null && cal.kind == NodeKind.Ident) {
        let cn = cal.nameView();
        let isDropCallee =
          cn.equals(String.fromCString("rcRelease" as usize)) ||
          this.hasSuffix(cn, String.fromCString("_destructor" as usize)) ||
          this.hasSuffix(cn, String.fromCString("_drop" as usize)) ||
          this.isClosesFnName(cn) ||
          this.isDtorFn(cn);
        if (isDropCallee) {
          let arg = stmt.firstChild;
          while (arg != null) {
            if (this.exprIsSelfField(arg, selfName, fieldName, 0)) return true;
            arg = arg.next;
          }
        }
      } else if (cal != null && cal.kind == NodeKind.Member) {
        let mn = cal.nameView();
        if ((mn.equals(String.fromCString("destructor" as usize)) ||
             mn.equals(String.fromCString("drop" as usize)) ||
             mn.equals(String.fromCString("free" as usize)) ||
             mn.equals(String.fromCString("close" as usize)) ||
             mn.equals(String.fromCString("unlock" as usize))) &&
            this.exprIsSelfField(cal.left, selfName, fieldName, 0)) {
          return true;
        }
      }
      return false;
    }
    if (k == NodeKind.Block) {
      let aliasName = String.new(0, 0);
      let c = stmt.firstChild;
      while (c != null) {
        if (c.kind == NodeKind.Let && c.nameLen > 0 && this.exprIsSelfField(c.right, selfName, fieldName, 0)) {
          aliasName = c.nameView();
        }
        if (this.stmtDropsField(c, selfName, fieldName, depth + 1)) return true;
        if (aliasName.len > 0 && this.stmtDropsLocal(c, aliasName, 0)) return true;
        c = c.next;
      }
      return false;
    }
    if (k == NodeKind.If) {
      return this.stmtDropsField(stmt.right, selfName, fieldName, depth + 1) ||
             this.stmtDropsField(stmt.extra, selfName, fieldName, depth + 1);
    }
    if (k == NodeKind.ExprStmt || k == NodeKind.Defer) {
      return this.stmtDropsField(stmt.left, selfName, fieldName, depth + 1);
    }
    if (k == NodeKind.While) {
      return this.stmtDropsField(stmt.right, selfName, fieldName, depth + 1);
    }
    if (k == NodeKind.For) {
      return this.stmtDropsField(stmt.firstChild, selfName, fieldName, depth + 1);
    }
    return false;
  }

  private makeSelfFieldExpr(selfName: String, fieldName: String, line: i32, col: i32): AstNode {
    let m = newNode(NodeKind.Member, line, col);
    m.left = makeIdentView(selfName, line, col);
    m.namePtr = fieldName.data as usize;
    m.nameLen = fieldName.len as i32;
    return m;
  }

  private makeFieldDropStmt(
    selfName: String,
    fieldName: String,
    isOpt: bool,
    isRc: bool,
    isInlineStruct: bool,
    dtorFnName: String,
    line: i32,
    col: i32
  ): AstNode {
    if (isInlineStruct && !isOpt && !isRc) {
      let callNode = newNode(NodeKind.Call, line, col);
      callNode.left = makeIdentView(dtorFnName, line, col);
      appendChild(callNode, this.makeSelfFieldExpr(selfName, fieldName, line, col));
      let cs = newNode(NodeKind.ExprStmt, line, col);
      cs.left = callNode;
      return cs;
    }
    if (isOpt) {
      // Bind nullable field to a temp local so `if (__fd != null)` narrows cleanly for the call.
      let tmpName = String.fromCString("__fd" as usize);
      let blk = makeBlock(line, col);
      appendChild(blk, makeLetView(tmpName, this.makeSelfFieldExpr(selfName, fieldName, line, col), line, col));
      let callNode = newNode(NodeKind.Call, line, col);
      if (isRc) {
        callNode.left = makeIdent("rcRelease" as usize, 9, line, col);
        let argCast = newNode(NodeKind.Cast, line, col);
        argCast.left = makeIdentView(tmpName, line, col);
        argCast.typeNode = makeType("usize" as usize, 5, line, col);
        appendChild(callNode, argCast);
      } else {
        callNode.left = makeIdentView(dtorFnName, line, col);
        appendChild(callNode, makeIdentView(tmpName, line, col));
      }
      let cs = newNode(NodeKind.ExprStmt, line, col);
      cs.left = callNode;
      let nonNull = newNode(NodeKind.Binary, line, col);
      nonNull.op = TK_NEQ;
      nonNull.left = makeIdentView(tmpName, line, col);
      nonNull.right = newNode(NodeKind.Null, line, col);
      let thenBlk = makeBlock(line, col);
      appendChild(thenBlk, cs);
      let guardIf = newNode(NodeKind.If, line, col);
      guardIf.left = nonNull;
      guardIf.right = thenBlk;
      appendChild(blk, guardIf);
      return blk;
    }
    let callNode = newNode(NodeKind.Call, line, col);
    if (isRc) {
      callNode.left = makeIdent("rcRelease" as usize, 9, line, col);
      let argCast = newNode(NodeKind.Cast, line, col);
      argCast.left = this.makeSelfFieldExpr(selfName, fieldName, line, col);
      argCast.typeNode = makeType("usize" as usize, 5, line, col);
      appendChild(callNode, argCast);
    } else {
      callNode.left = makeIdentView(dtorFnName, line, col);
      appendChild(callNode, this.makeSelfFieldExpr(selfName, fieldName, line, col));
    }
    let cs = newNode(NodeKind.ExprStmt, line, col);
    cs.left = callNode;
    let chkCast = newNode(NodeKind.Cast, line, col);
    chkCast.left = this.makeSelfFieldExpr(selfName, fieldName, line, col);
    chkCast.typeNode = makeType("usize" as usize, 5, line, col);
    let nonNull = newNode(NodeKind.Binary, line, col);
    nonNull.op = TK_NEQ;
    nonNull.left = chkCast;
    nonNull.right = makeInt(0, line, col);
    let thenBlk = makeBlock(line, col);
    appendChild(thenBlk, cs);
    let guardIf = newNode(NodeKind.If, line, col);
    guardIf.left = nonNull;
    guardIf.right = thenBlk;
    return guardIf;
  }

  public synthesizeFieldDestructors(): void {
    let dtorSuffix = String.fromCString("_destructor" as usize);
    let ctorSuffix = String.fromCString("_constructor" as usize);
    let optName = String.fromCString("opt" as usize);
    let changed = true;
    let iter = 0;
    while (changed && iter < 16) {
      changed = false;
      iter += 1;
      let d = this.prog.firstChild;
      while (d != null) {
        if ((d.kind == NodeKind.Class || d.kind == NodeKind.Struct) && !this.shouldSkipFieldDropType(d)) {
          let tName = d.nameView();
          let dtorFnName = this.joinTypeFnName(tName, dtorSuffix);
          let existingEntry = this.findDtorByName(tName);
          let existingDtor: AstNode? = null;
          if (existingEntry != null && existingEntry.typeName.equals(tName)) {
            existingDtor = this.findFnNamed(existingEntry.fnName);
          } else {
            existingDtor = this.findFnNamed(dtorFnName);
          }
          let selfName = String.fromCString("this" as usize);
          if (existingDtor != null) {
            let p0 = existingDtor.firstChild;
            if (p0 != null && p0.nameLen > 0) selfName = p0.nameView();
          }
          let ctorFn = this.findFnNamed(this.joinTypeFnName(tName, ctorSuffix));

          // Prepend drops as we scan fields in declaration order -> LIFO (reverse declaration) drop order!
          let dropsHead: AstNode? = null;
          let dropsCount = 0;
          let f = d.firstChild;
          while (f != null) {
            if (f.kind == NodeKind.Field && f.typeNode != null) {
              let fTy = f.typeNode;
              let isOpt = false;
              let baseTy: AstNode? = fTy;
              if (fTy.kind == NodeKind.TypeNamed && fTy.hasName(optName) && fTy.firstChild != null) {
                isOpt = true;
                baseTy = fTy.firstChild;
              }
              if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.firstChild == null && baseTy.nameLen > 0) {
                let ftName = baseTy.nameView();
                let isRc = this.isRcManagedTypeName(ftName);
                let fieldDtor = this.findDtorByName(ftName);
                if (isRc || fieldDtor != null) {
                  let isInlineStruct = this.isInlineValueStructName(ftName);
                  let isBorrowed = false;
                  if (!isRc && !isInlineStruct) {
                    if (d.kind == NodeKind.Struct && !this.hasDeclAnn(d, String.fromCString("reference" as usize))) {
                      // Copyable value structs borrow non-RC class references; copying does not transfer ownership.
                      isBorrowed = true;
                    } else if (ctorFn != null && ctorFn.right != null) {
                      isBorrowed = this.stmtBorrowsField(ctorFn, ctorFn.right, f.nameView(), 0);
                    } else if (ctorFn == null) {
                      // Without a constructor, non-RC class fields are initialized externally via literals (borrowed).
                      isBorrowed = true;
                    }
                  }
                  let alreadyDropped = false;
                  if (existingDtor != null && existingDtor.right != null) {
                    alreadyDropped = this.stmtDropsField(existingDtor.right, selfName, f.nameView(), 0);
                  }
                  if (!isBorrowed && !alreadyDropped) {
                    let dfn = fieldDtor.fnName if fieldDtor != null else String.new(0, 0);
                    let dropStmt = this.makeFieldDropStmt(
                      selfName,
                      f.nameView(),
                      isOpt,
                      isRc,
                      isInlineStruct,
                      dfn,
                      d.line,
                      d.col
                    );
                    dropStmt.next = dropsHead;
                    dropsHead = dropStmt;
                    dropsCount += 1;
                  }
                }
              }
            }
            f = f.next;
          }

          if (dropsCount > 0) {
            if (existingDtor != null && existingDtor.right != null) {
              let cur = dropsHead;
              while (cur != null) {
                let nxt = cur.next;
                cur.next = null;
                appendChild(existingDtor.right, cur);
                cur = nxt;
              }
              changed = true;
            } else if (existingDtor == null) {
              let fnNode = newNode(NodeKind.Fn, d.line, d.col);
              fnNode.namePtr = dtorFnName.data as usize;
              fnNode.nameLen = dtorFnName.len as i32;
              fnNode.extPtr = d.namePtr;
              fnNode.extLen = d.nameLen;
              let closesAnn = newNode(NodeKind.Annotation, d.line, d.col);
              closesAnn.namePtr = "closes" as usize;
              closesAnn.nameLen = 6;
              fnNode.typeNode = closesAnn;
              let thisParam = newNode(NodeKind.Param, d.line, d.col);
              thisParam.namePtr = "this" as usize;
              thisParam.nameLen = 4;
              thisParam.typeNode = makeTypeView(tName, d.line, d.col);
              appendChild(fnNode, thisParam);
              let body = makeBlock(d.line, d.col);
              let cur = dropsHead;
              while (cur != null) {
                let nxt = cur.next;
                cur.next = null;
                appendChild(body, cur);
                cur = nxt;
              }
              // Chain base class destructor if synthesizing a subclass destructor.
              if (d.kind == NodeKind.Class) {
                let baseName = this.findClassBaseName(tName);
                if (baseName.len > 0) {
                  let baseDtor = this.findDtorByName(baseName);
                  if (baseDtor != null) {
                    let baseCall = makeCall(makeIdentView(baseDtor.fnName, d.line, d.col), d.line, d.col);
                    let castThis = newNode(NodeKind.Cast, d.line, d.col);
                    castThis.left = makeIdent("this" as usize, 4, d.line, d.col);
                    castThis.typeNode = makeTypeView(baseDtor.typeName, d.line, d.col);
                    appendChild(baseCall, castThis);
                    let bcs = newNode(NodeKind.ExprStmt, d.line, d.col);
                    bcs.left = baseCall;
                    appendChild(body, bcs);
                  }
                }
              }
              fnNode.right = body;
              appendChild(this.prog, fnNode);
              this.dtors = DestructorEntry {
                typeName: tName,
                fnName: dtorFnName,
                next: this.dtors,
              };
              changed = true;
            }
          }
        }
        d = d.next;
      }
    }
  }

  public run(): void {
    this.hasRcReuseOrAlloc = this.hasFnNamed(String.fromCString("rcReuseOrAlloc" as usize));
    this.collectDestructors();
    this.synthesizeFieldDestructors();
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let body = d.right;
      if (d.kind == NodeKind.Fn && body != null && !this.isDtorFn(d.nameView())) {
        this.lowerStmt(d, body, 0);
      }
      cur = d.next;
    }
  }
}

export function synthesizeFieldDestructorsOnly(prog: AstNode): void {
  let pass = new RaiiPass(prog);
  pass.collectDestructors();
  pass.synthesizeFieldDestructors();
}

export function lowerRaii(prog: AstNode): void {
  let pass = new RaiiPass(prog);
  pass.run();
}
