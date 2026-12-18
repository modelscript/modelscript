// SPDX-License-Identifier: AGPL-3.0-or-later
// Defer lowering: rewrites `defer <stmt>` so the deferred statement runs (LIFO) when its block is left
// by falling off the end, `return`, `break` or `continue`.
//
// Runs after elaboration/monomorphization/throws/raii and before type checking:
//   - `errdefer` runs only on error returns (`Return` with `op != 0`, synthesized by `throws.ms`).
//   - `break` and `continue` run all pending `defer`s up to the enclosing `while` / `for` loop boundary.
//   - Early exits are tracked through blocks, `if`, `while` and `for`; other statement kinds are left as-is.
import { StringView } from "@modelscript/std/text/string-view";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { AstNode, NodeKind, makeIdentView, makeLetView, newNode } from "../ir/ast";
import { cloneAstSubstIdent } from "../elaborate/util";

// One entry per pending deferred statement (innermost first), or a loop boundary marker.
class DeferEnvironment {
  deferNode: AstNode?;
  isLoop: i32;
  isErr: i32;
  next: DeferEnvironment?;
}

function pushEnv(deferNode: AstNode?, isLoop: i32, isErr: i32, next: DeferEnvironment?): DeferEnvironment {
  return DeferEnvironment { deferNode: deferNode, isLoop: isLoop, isErr: isErr, next: next };
}

class StatementList {
  head: AstNode?;
  tail: AstNode?;
}

function appendStmt(list: StatementList, stmt: AstNode): void {
  stmt.next = null;
  let tail = list.tail;
  if (tail == null) list.head = stmt;
  else tail.next = stmt;
  list.tail = stmt;
}

// Builds a block holding clones of the pending deferred statements from `env` up to (not including) `stop`.
// When `untilLoop` is set, stops at the nearest loop marker (for break/continue).
function deferBlock(env: DeferEnvironment?, stop: DeferEnvironment?, untilLoop: bool, includeErr: bool, line: i32, col: i32): AstNode {
  let blk = newNode(NodeKind.Block, line, col);
  let tail: AstNode? = null;
  let cur = env;
  while (cur != null && cur != stop) {
    let e = cur;
    if (e.isLoop != 0) {
      if (untilLoop) break;
    } else if (e.isErr == 0 || includeErr) {
      let copy = cloneAstSubstIdent(e.deferNode, 0, 0, 0, 0);
      if (copy != null) {
        copy.next = null;
        if (tail == null) blk.firstChild = copy;
        else tail.next = copy;
        tail = copy;
      }
    }
    cur = e.next;
  }
  return blk;
}

function wrapWithDefers(stmt: AstNode, d: AstNode): AstNode {
  // { <defers...>; stmt }
  let fc = d.firstChild;
  if (fc == null) return stmt;
  let last: AstNode = fc;
  while (true) {
    let nxt = last.next;
    if (nxt == null) break;
    last = nxt;
  }
  stmt.next = null;
  last.next = stmt;
  return d;
}

function endsWithExit(n: AstNode?, depth: i32): bool {
  if (n == null || depth > 64) return false;
  if (n.kind == NodeKind.Return || n.kind == NodeKind.Break || n.kind == NodeKind.Continue) return true;
  if (n.kind == NodeKind.Block) {
    let cur = n.firstChild;
    let last: AstNode? = null;
    while (cur != null) {
      last = cur;
      cur = cur.next;
    }
    return endsWithExit(last, depth + 1);
  }
  return false;
}

class DeferPass {
  private prog: AstNode;
  private tmpCounter: i32;
  private curFnIsVoid: bool;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.tmpCounter = 0;
    this.curFnIsVoid = false;
  }

  private tmpName(): StringView {
    let b = new ByteBuffer(24);
    b.writeString("__defer_ret" as u8*);
    b.writeDecimalI32(this.tmpCounter);
    this.tmpCounter += 1;
    return b.toView();
  }

  private lowerReturn(n: AstNode, env: DeferEnvironment?): AstNode {
    let defers = deferBlock(env, null, false, n.op != 0, n.line, n.col);
    if (defers.firstChild == null) return n;
    let retExpr = n.left;
    if (retExpr == null) return wrapWithDefers(n, defers);
    if (this.curFnIsVoid) {
      // Void function returning a void expression: evaluate as statement, run defers, then `return;`.
      let es = newNode(NodeKind.ExprStmt, n.line, n.col);
      es.left = retExpr;
      n.left = null;
      let withDefers = wrapWithDefers(n, defers);
      es.next = withDefers.firstChild;
      withDefers.firstChild = es;
      return withDefers;
    }
    // Evaluate the return value before running the deferred statements.
    let name = this.tmpName();
    let letNode = makeLetView(name, retExpr, n.line, n.col);
    n.left = makeIdentView(name, n.line, n.col);
    let withDefers = wrapWithDefers(n, defers);
    // Prepend the let: { let tmp = expr; <defers>; return tmp; }
    letNode.next = withDefers.firstChild;
    withDefers.firstChild = letNode;
    return withDefers;
  }

  private lowerStmt(stmt: AstNode?, env: DeferEnvironment?): AstNode? {
    if (stmt == null) return null;
    let n = stmt;
    let k = n.kind;
    if (k == NodeKind.Block) return this.lowerBlock(n, env);
    if (k == NodeKind.If) {
      n.right = this.lowerStmt(n.right, env);
      n.extra = this.lowerStmt(n.extra, env);
      return n;
    }
    if (k == NodeKind.While) {
      n.right = this.lowerStmt(n.right, pushEnv(null, 1, 0, env));
      return n;
    }
    if (k == NodeKind.For) {
      n.firstChild = this.lowerStmt(n.firstChild, pushEnv(null, 1, 0, env));
      return n;
    }
    if (k == NodeKind.Return) return this.lowerReturn(n, env);
    if (k == NodeKind.Break || k == NodeKind.Continue) {
      return wrapWithDefers(n, deferBlock(env, null, true, false, n.line, n.col));
    }
    return n;
  }

  private lowerBlock(blk: AstNode, env: DeferEnvironment?): AstNode {
    let list = StatementList { head: null, tail: null };
    let cur = env;
    let lastStmt: AstNode? = null;
    let child = blk.firstChild;
    while (child != null) {
      let c = child;
      let nextChild = c.next;
      if (c.kind == NodeKind.Defer) {
        let dl = c.left;
        if (dl != null) cur = pushEnv(this.lowerStmt(dl, null), 0, c.op, cur);
      } else {
        let repl = this.lowerStmt(c, cur);
        if (repl != null) {
          lastStmt = repl;
          appendStmt(list, repl);
        }
      }
      child = nextChild;
    }
    // Falling off the end of the block runs this block's own defers (unless it already exited).
    if (cur != env && !endsWithExit(lastStmt, 0)) {
      let own = deferBlock(cur, env, false, false, blk.line, blk.col);
      let d = own.firstChild;
      while (d != null) {
        let dn = d.next;
        appendStmt(list, d);
        d = dn;
      }
    }
    blk.firstChild = list.head;
    return blk;
  }

  public run(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let body = d.right;
      if (d.kind == NodeKind.Fn && body != null) {
        let retTy = d.extra;
        this.curFnIsVoid = retTy != null && retTy.kind == NodeKind.TypeNamed && retTy.hasName(StringView.fromCString("void" as usize));
        d.right = this.lowerStmt(body, null);
      }
      cur = d.next;
    }
  }
}

export function deferLowerProgram(prog: AstNode): void {
  let pass = new DeferPass(prog);
  pass.run();
}
