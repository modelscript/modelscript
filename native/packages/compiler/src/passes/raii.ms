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
import { StringView } from "@modelscript/std/text/string-view";
import { TK_ANDAND, TK_EQ, TK_NEQ } from "../parse/tokens";
import {
  AstNode,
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
import { LET_FLAG_ESCAPES, LET_FLAG_HEAP_OWNED, LET_FLAG_RC_OWNED } from "./alloc-analysis";
import { inferExprTypeNode } from "./monomorph";

class DestructorEntry {
  typeName: StringView;
  fnName: StringView;
  next: DestructorEntry?;
}

class RaiiPass {
  private prog: AstNode;
  private dtors: DestructorEntry?;
  private ownCounter: i32;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.dtors = null;
    this.ownCounter = 0;
  }

  private hasSuffix(name: StringView, suffix: StringView): bool {
    return name.len > suffix.len && name.endsWith(suffix);
  }

  private isCompilerTemp(name: StringView): bool {
    return name.startsWith(StringView.fromCString("__" as usize));
  }

  private exprIsIdent(expr: AstNode?, name: StringView): bool {
    if (expr == null) return false;
    return expr.kind == NodeKind.Ident && expr.hasName(name);
  }

  private returnMovesVar(retNode: AstNode, varName: StringView): bool {
    let rv = retNode.left;
    if (retNode.op != 0 || rv == null) return false;
    if (this.exprIsIdent(rv, varName)) return true;
    if (rv.kind == NodeKind.RecordLit) {
      let valField = StringView.fromCString("value" as usize);
      let prop = rv.firstChild;
      while (prop != null) {
        let pn = prop;
        if (pn.kind == NodeKind.Prop && pn.hasName(valField) && this.exprIsIdent(pn.right, varName)) {
          return true;
        }
        prop = pn.next;
      }
    }
    return false;
  }

  private makeOwnClearStmt(own: StringView, line: i32, col: i32): AstNode {
    let assign = newNode(NodeKind.Assign, line, col);
    assign.op = TK_EQ;
    assign.left = makeIdentView(own, line, col);
    assign.right = makeBool(0, line, col);
    let es = newNode(NodeKind.ExprStmt, line, col);
    es.left = assign;
    return es;
  }

  private makeAssignStmt(lhsName: StringView, rhsExpr: AstNode, line: i32, col: i32): AstNode {
    let assign = newNode(NodeKind.Assign, line, col);
    assign.op = TK_EQ;
    assign.left = makeIdentView(lhsName, line, col);
    assign.right = rhsExpr;
    let es = newNode(NodeKind.ExprStmt, line, col);
    es.left = assign;
    return es;
  }

  private makeDeallocStmt(raiiAlias: StringView, isRcOwned: bool, line: i32, col: i32): AstNode {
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

  private elideReturnsInStmt(
    stmt: AstNode,
    varName: StringView,
    own: StringView,
    raiiAlias: StringView,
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
    // Free-before-overwrite on `varName = rhs;` for Heap/Rc locals (guards self-assignment `x = x`).
    if ((isHeapOwned || isRcOwned) && k == NodeKind.ExprStmt) {
      let ex = n.left;
      if (ex != null && ex.kind == NodeKind.Assign && ex.op == TK_EQ && this.exprIsIdent(ex.left, varName) && ex.right != null) {
        let next = n.next;
        let line = n.line;
        let col = n.col;
        let rhsExpr = ex.right;
        let tmpName = this.freshRaiiTmpName(this.ownCounter);
        this.ownCounter += 1;

        let blk = makeBlock(line, col);
        appendChild(blk, makeLetView(tmpName, rhsExpr, line, col));

        let thenBlk = makeBlock(line, col);
        if (dtor != null && !isRcOwned) {
          let dtorCall = makeCall(makeIdentView(dtor.fnName, line, col), line, col);
          let castArg = newNode(NodeKind.Cast, line, col);
          castArg.left = makeIdentView(raiiAlias, line, col);
          castArg.typeNode = makeTypeView(dtor.typeName, line, col);
          appendChild(dtorCall, castArg);
          let cs = newNode(NodeKind.ExprStmt, line, col);
          cs.left = dtorCall;
          appendChild(thenBlk, cs);
        }
        if (isHeapOwned || isRcOwned) {
          appendChild(thenBlk, this.makeDeallocStmt(raiiAlias, isRcOwned, line, col));
        }

        // Guard: __ownN && (__raiiN as usize) != 0 && (__raiiN as usize) != (__tmp as usize)
        let oldUsize1 = newNode(NodeKind.Cast, line, col);
        oldUsize1.left = makeIdentView(raiiAlias, line, col);
        oldUsize1.typeNode = makeType("usize" as usize, 5, line, col);
        let nonNullCmp = newNode(NodeKind.Binary, line, col);
        nonNullCmp.op = TK_NEQ;
        nonNullCmp.left = oldUsize1;
        nonNullCmp.right = makeInt(0, line, col);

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

        let c1 = newNode(NodeKind.Binary, line, col);
        c1.op = TK_ANDAND;
        c1.left = makeIdentView(own, line, col);
        c1.right = nonNullCmp;
        let c2 = newNode(NodeKind.Binary, line, col);
        c2.op = TK_ANDAND;
        c2.left = c1;
        c2.right = notSelfCmp;

        let guardIf = newNode(NodeKind.If, line, col);
        guardIf.left = c2;
        guardIf.right = thenBlk;
        appendChild(blk, guardIf);

        appendChild(blk, this.makeAssignStmt(raiiAlias, makeIdentView(tmpName, line, col), line, col));
        appendChild(blk, this.makeAssignStmt(varName, makeIdentView(tmpName, line, col), line, col));
        appendChild(blk, this.makeAssignStmt(own, makeBool(1, line, col), line, col));
        blk.next = next;
        return blk;
      }
    }
    if (k == NodeKind.Block) {
      let prev: AstNode? = null;
      let cur = n.firstChild;
      while (cur != null) {
        let cn = cur;
        if (cn.kind == NodeKind.Let && cn.hasName(varName)) {
          break;
        }
        let nxt = cn.next;
        let repl = this.elideReturnsInStmt(cn, varName, own, raiiAlias, dtor, isHeapOwned, isRcOwned, depth + 1);
        if (repl != cn) {
          repl.next = nxt;
          if (prev == null) n.firstChild = repl;
          else prev.next = repl;
        }
        prev = repl;
        cur = nxt;
      }
    } else if (k == NodeKind.If) {
      let r = n.right;
      if (r != null) {
        n.right = this.elideReturnsInStmt(r, varName, own, raiiAlias, dtor, isHeapOwned, isRcOwned, depth + 1);
      }
      let ex = n.extra;
      if (ex != null) {
        n.extra = this.elideReturnsInStmt(ex, varName, own, raiiAlias, dtor, isHeapOwned, isRcOwned, depth + 1);
      }
    } else if (k == NodeKind.While) {
      let r = n.right;
      if (r != null) n.right = this.elideReturnsInStmt(r, varName, own, raiiAlias, dtor, isHeapOwned, isRcOwned, depth + 1);
    } else if (k == NodeKind.For) {
      let fc = n.firstChild;
      if (fc != null) n.firstChild = this.elideReturnsInStmt(fc, varName, own, raiiAlias, dtor, isHeapOwned, isRcOwned, depth + 1);
    } else if (k == NodeKind.Defer) {
      let l = n.left;
      if (l != null) n.left = this.elideReturnsInStmt(l, varName, own, raiiAlias, dtor, isHeapOwned, isRcOwned, depth + 1);
    }
    return n;
  }

  private elideReturnsInSiblings(
    start: AstNode?,
    varName: StringView,
    own: StringView,
    raiiAlias: StringView,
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
      let repl = this.elideReturnsInStmt(cn, varName, own, raiiAlias, dtor, isHeapOwned, isRcOwned, 0);
      if (repl != cn) {
        repl.next = nxt;
        if (prev != null) prev.next = repl;
      }
      prev = repl;
      cur = nxt;
    }
  }

  private isDeclaredType(name: StringView): bool {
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

  private isDtorFn(name: StringView): bool {
    let cur = this.dtors;
    while (cur != null) {
      let e = cur;
      if (e.fnName.equals(name)) return true;
      cur = e.next;
    }
    return false;
  }

  private collectDestructors(): void {
    let dtorSuffix = StringView.fromCString("_destructor" as usize);
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let dname = d.nameView();
      if (d.kind == NodeKind.Fn && this.hasSuffix(dname, dtorSuffix)) {
        let tname = dname.slice(0, dname.len - dtorSuffix.len);
        if (this.isDeclaredType(tname)) {
          this.dtors = DestructorEntry {
            typeName: tname,
            fnName: dname,
            next: this.dtors,
          };
        }
      }
      cur = d.next;
    }
  }

  private findDtorForType(ty: AstNode?): DestructorEntry? {
    if (ty == null) return null;
    let curTy: AstNode = ty;
    if (curTy.kind == NodeKind.TypeNamed && curTy.hasName(StringView.fromCString("opt" as usize))) {
      let inner = curTy.firstChild;
      if (inner == null) return null;
      curTy = inner;
    }
    if (curTy.kind != NodeKind.TypeNamed || curTy.firstChild != null) return null;
    let tname = curTy.nameView();
    let cur = this.dtors;
    while (cur != null) {
      let e = cur;
      if (e.typeName.equals(tname)) return e;
      cur = e.next;
    }
    return null;
  }

  private freshOwnName(): StringView {
    let b = new ByteBuffer(20);
    b.writeString("__own" as u8*);
    b.writeDecimalI32(this.ownCounter);
    this.ownCounter += 1;
    return b.toView();
  }

  private freshRaiiName(id: i32): StringView {
    let b = new ByteBuffer(20);
    b.writeString("__raii" as u8*);
    b.writeDecimalI32(id);
    return b.toView();
  }

  private freshRaiiTmpName(id: i32): StringView {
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
          let dtor = this.findDtorForType(ty);
          let isHeapOwned = (n.op & LET_FLAG_HEAP_OWNED) != 0;
          let isRcOwned = (n.op & LET_FLAG_RC_OWNED) != 0;
          let isEscaping = (n.op & LET_FLAG_ESCAPES) != 0;
          if (isEscaping && !isRcOwned && !isHeapOwned) {
            // Escaping local (stored into global/field/container/escaping-call):
            // skip emitting scope-exit destructor to prevent use-after-free.
          } else if (dtor != null || isHeapOwned || isRcOwned) {
            let varName = n.nameView();
            let ownId = this.ownCounter;
            let own = this.freshOwnName();
            let ownLet = makeLetView(own, makeBool(1, n.line, n.col), n.line, n.col);
            let raiiAlias = this.freshRaiiName(ownId);
            let raiiLet = makeLetView(raiiAlias, makeIdentView(varName, n.line, n.col), n.line, n.col);

            let thenBlk = makeBlock(n.line, n.col);
            if (dtor != null && !isRcOwned) {
              let dtorCall = makeCall(makeIdentView(dtor.fnName, n.line, n.col), n.line, n.col);
              let castArg = newNode(NodeKind.Cast, n.line, n.col);
              castArg.left = makeIdentView(raiiAlias, n.line, n.col);
              castArg.typeNode = makeTypeView(dtor.typeName, n.line, n.col);
              appendChild(dtorCall, castArg);
              let callStmt = newNode(NodeKind.ExprStmt, n.line, n.col);
              callStmt.left = dtorCall;
              appendChild(thenBlk, callStmt);
            }
            if (isHeapOwned || isRcOwned) {
              appendChild(thenBlk, this.makeDeallocStmt(raiiAlias, isRcOwned, n.line, n.col));
            }

            let raiiAsUsize = newNode(NodeKind.Cast, n.line, n.col);
            raiiAsUsize.left = makeIdentView(raiiAlias, n.line, n.col);
            raiiAsUsize.typeNode = makeType("usize" as usize, 5, n.line, n.col);

            let nonNullCmp = newNode(NodeKind.Binary, n.line, n.col);
            nonNullCmp.op = TK_NEQ;
            nonNullCmp.left = raiiAsUsize;
            nonNullCmp.right = makeInt(0, n.line, n.col);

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
            raiiLet.next = deferNode;
            deferNode.next = nxt;
            n.next = ownLet;

            this.elideReturnsInSiblings(nxt, varName, own, raiiAlias, dtor, isHeapOwned, isRcOwned, deferNode);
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

  public run(): void {
    this.collectDestructors();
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

export function lowerRaii(prog: AstNode): void {
  let pass = new RaiiPass(prog);
  pass.run();
}
