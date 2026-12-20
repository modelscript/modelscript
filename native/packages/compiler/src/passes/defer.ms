// SPDX-License-Identifier: AGPL-3.0-or-later
// Defer lowering: rewrites `defer <stmt>` so the deferred statement runs (LIFO) when its block is left
// by falling off the end, `return`, `break` or `continue`.
//
// Runs after elaboration/monomorphization/throws/raii and before type checking:
//   - `errdefer` runs only on error returns (`Return` with `op != 0`, synthesized by `throws.ms`)
//     and error breaks (`Break` with `op == 1`, synthesized by `throws.ms` for throws inside `try`).
//   - `break` and `continue` run all pending `defer`s up to the enclosing `while` / `for` loop boundary.
//   - Early exits are tracked through blocks, `if`, `while` and `for`; other statement kinds are left as-is.
import { String } from "@modelscript/std/text/string";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { AstNode, NodeKind, appendChild, makeIdentView, makeInt, makeLetView, newNode } from "../ir/ast";
import { cloneAstSubstIdent } from "../elaborate/util";

// One entry per pending deferred statement (innermost first), or a loop boundary marker.
class DeferEnvironment {
  deferNode: AstNode?;
  isLoop: i32;
  isErr: i32;
  isSynthetic: i32;
  labelPtr: usize;
  labelLen: i32;
  next: DeferEnvironment?;
}

function pushEnv(deferNode: AstNode?, isLoop: i32, isErr: i32, next: DeferEnvironment?): DeferEnvironment {
  return DeferEnvironment { deferNode: deferNode, isLoop: isLoop, isErr: isErr, isSynthetic: 0, labelPtr: 0, labelLen: 0, next: next };
}

function pushLoopEnv(isSynthetic: i32, labelPtr: usize, labelLen: i32, next: DeferEnvironment?): DeferEnvironment {
  return DeferEnvironment { deferNode: null, isLoop: 1, isErr: 0, isSynthetic: isSynthetic, labelPtr: labelPtr, labelLen: labelLen, next: next };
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
// When `untilLoop` is set, stops at the nearest matching loop marker (skipping synthetic switch/try
// wrappers on `continue`, and walking out to matching labeled loops when `targetLen > 0`).
function deferBlock(
  env: DeferEnvironment?,
  stop: DeferEnvironment?,
  untilLoop: bool,
  includeErr: bool,
  isContinue: bool,
  targetPtr: usize,
  targetLen: i32,
  line: i32,
  col: i32
): AstNode {
  let blk = newNode(NodeKind.Block, line, col);
  let tail: AstNode? = null;
  let cur = env;
  while (cur != null && cur != stop) {
    let e = cur;
    if (e.isLoop != 0) {
      if (untilLoop) {
        if (targetLen > 0) {
          if (e.labelLen == targetLen && bytesSliceEqual(e.labelPtr, targetLen as usize, targetPtr, targetLen as usize)) {
            break;
          }
        } else if (!isContinue || e.isSynthetic == 0) {
          break;
        }
      }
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

function cloneTypeNode(ty: AstNode?): AstNode? {
  if (ty == null) return null;
  if (ty.kind == NodeKind.Int) {
    let c = makeInt(ty.intVal, ty.line, ty.col);
    c.intVal64 = ty.intVal64;
    return c;
  }
  let cn = newNode(ty.kind, ty.line, ty.col);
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

class DeferPass {
  private prog: AstNode;
  private tmpCounter: i32;
  private curFnIsVoid: bool;
  private curFnRetTy: AstNode?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.tmpCounter = 0;
    this.curFnIsVoid = false;
    this.curFnRetTy = null;
  }

  private tmpName(): String {
    let b = new ByteBuffer(24);
    b.writeString("__defer_ret" as u8*);
    b.writeDecimalI32(this.tmpCounter);
    this.tmpCounter += 1;
    return b.toView();
  }

  private lowerReturn(n: AstNode, env: DeferEnvironment?): AstNode {
    let defers = deferBlock(env, null, false, n.op != 0, false, 0, 0, n.line, n.col);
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
    if (this.curFnRetTy != null) {
      letNode.typeNode = cloneTypeNode(this.curFnRetTy);
    }
    n.left = makeIdentView(name, n.line, n.col);
    let withDefers = wrapWithDefers(n, defers);
    // Prepend the let: { let tmp = expr; <defers>; return tmp; }
    letNode.next = withDefers.firstChild;
    withDefers.firstChild = letNode;
    return withDefers;
  }

  private lowerExprList(first: AstNode?, env: DeferEnvironment?): AstNode? {
    let head: AstNode? = null;
    let tail: AstNode? = null;
    let cur = first;
    while (cur != null) {
      let nxt = cur.next;
      cur.next = null;
      let repl = this.lowerExpr(cur, env);
      if (repl != null) {
        repl.next = null;
        if (tail == null) head = repl;
        else tail.next = repl;
        tail = repl;
      }
      cur = nxt;
    }
    return head;
  }

  private lowerExprBlock(blk: AstNode, env: DeferEnvironment?): AstNode {
    let list = StatementList { head: null, tail: null };
    let cur = env;
    let child = blk.firstChild;
    while (child != null) {
      let c = child;
      let nextChild = c.next;
      if (nextChild == null) {
        let replExpr = this.lowerExpr(c, cur);
        if (replExpr != null) {
          if (cur != env && !endsWithExit(replExpr, 0)) {
            let name = this.tmpName();
            let letNode = makeLetView(name, replExpr, c.line, c.col);
            appendStmt(list, letNode);
            let own = deferBlock(cur, env, false, false, false, 0, 0, blk.line, blk.col);
            let d = own.firstChild;
            while (d != null) {
              let dn = d.next;
              appendStmt(list, d);
              d = dn;
            }
            appendStmt(list, makeIdentView(name, c.line, c.col));
          } else {
            appendStmt(list, replExpr);
          }
        }
      } else if (c.kind == NodeKind.Defer) {
        let dl = c.left;
        if (dl != null) cur = pushEnv(this.lowerStmt(dl, null), 0, c.op, cur);
      } else {
        let repl = this.lowerStmt(c, cur);
        if (repl != null) {
          appendStmt(list, repl);
        }
      }
      child = nextChild;
    }
    blk.firstChild = list.head;
    return blk;
  }

  private lowerExpr(expr: AstNode?, env: DeferEnvironment?): AstNode? {
    if (expr == null) return null;
    let n = expr;
    let k = n.kind;
    if (k == NodeKind.Block) return this.lowerExprBlock(n, env);
    if (k == NodeKind.Binary || k == NodeKind.Assign || k == NodeKind.Index || k == NodeKind.Range || k == NodeKind.Coalesce) {
      n.left = this.lowerExpr(n.left, env);
      n.right = this.lowerExpr(n.right, env);
      return n;
    }
    if (k == NodeKind.Ternary || k == NodeKind.Slice) {
      n.left = this.lowerExpr(n.left, env);
      n.right = this.lowerExpr(n.right, env);
      n.extra = this.lowerExpr(n.extra, env);
      return n;
    }
    if (k == NodeKind.Unary || k == NodeKind.Cast || k == NodeKind.Is || k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.Spread) {
      n.left = this.lowerExpr(n.left, env);
      return n;
    }
    if (k == NodeKind.Prop) {
      n.right = this.lowerExpr(n.right, env);
      return n;
    }
    if (k == NodeKind.Call || k == NodeKind.RecordLit) {
      n.left = this.lowerExpr(n.left, env);
      n.firstChild = this.lowerExprList(n.firstChild, env);
      return n;
    }
    if (k == NodeKind.ArrayLit) {
      n.firstChild = this.lowerExprList(n.firstChild, env);
      return n;
    }
    return n;
  }

  private lowerStmt(stmt: AstNode?, env: DeferEnvironment?): AstNode? {
    if (stmt == null) return null;
    let n = stmt;
    let k = n.kind;
    if (k == NodeKind.Block) return this.lowerBlock(n, env);
    if (k == NodeKind.Let) {
      n.right = this.lowerExpr(n.right, env);
      return n;
    }
    if (k == NodeKind.ExprStmt) {
      n.left = this.lowerExpr(n.left, env);
      return n;
    }
    if (k == NodeKind.If) {
      n.left = this.lowerExpr(n.left, env);
      n.right = this.lowerStmt(n.right, env);
      n.extra = this.lowerStmt(n.extra, env);
      return n;
    }
    if (k == NodeKind.While) {
      let loopEnv = pushLoopEnv(1 if n.op == 1 else 0, n.extPtr, n.extLen, env);
      n.left = this.lowerExpr(n.left, loopEnv);
      n.right = this.lowerStmt(n.right, loopEnv);
      return n;
    }
    if (k == NodeKind.For) {
      let ex = n.extra;
      if (ex != null) {
        if (ex.kind == NodeKind.Let || ex.kind == NodeKind.ExprStmt || ex.kind == NodeKind.Block) {
          n.extra = this.lowerStmt(ex, env);
        } else {
          n.extra = this.lowerExpr(ex, env);
        }
      }
      let loopEnv = pushLoopEnv(0, n.extPtr, n.extLen, env);
      n.left = this.lowerExpr(n.left, loopEnv);
      n.right = this.lowerExpr(n.right, loopEnv);
      n.firstChild = this.lowerStmt(n.firstChild, loopEnv);
      return n;
    }
    if (k == NodeKind.Return) {
      n.left = this.lowerExpr(n.left, env);
      return this.lowerReturn(n, env);
    }
    if (k == NodeKind.Break || k == NodeKind.Continue) {
      let isCont = k == NodeKind.Continue;
      let includeErr = k == NodeKind.Break && n.op == 1;
      return wrapWithDefers(n, deferBlock(env, null, true, includeErr, isCont, n.namePtr, n.nameLen, n.line, n.col));
    }
    if (k == NodeKind.DeleteStmt) {
      n.left = this.lowerExpr(n.left, env);
      n.extra = this.lowerExpr(n.extra, env);
      return n;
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
      let own = deferBlock(cur, env, false, false, false, 0, 0, blk.line, blk.col);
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
        this.curFnIsVoid = retTy != null && retTy.kind == NodeKind.TypeNamed && (
          retTy.hasName(String.fromCString("void" as usize)) ||
          retTy.hasName(String.fromCString("never" as usize))
        );
        this.curFnRetTy = null if this.curFnIsVoid else retTy;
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
