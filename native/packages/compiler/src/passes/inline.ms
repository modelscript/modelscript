// SPDX-License-Identifier: AGPL-3.0-or-later
// Function inlining pass for `@inline`-annotated functions.
//
// Runs after `deferLowerProgram` and before `pruneUnusedExterns` / `checkProgram`:
//   - Collects eligible non-extern, non-generic, non-throwing, non-self-recursive `@inline` functions.
//   - Verifies body shape (no nested `Return`s; value-returning ends with a single `Return(expr)`).
//   - Replaces matching `Call(Ident(fnName), args...)` sites in-place with a `NodeKind.Block`
//     binding each argument once (`let __inl_N_<param>: <type> = arg;`) and alpha-renaming locals.
//   - Recurses up to `MAX_INLINE_DEPTH = 4` to support nested `@inline` calls.
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import {
  AstNode,
  DECL_FLAG_DECLARE,
  DECL_FLAG_SSA,
  NodeKind,
  appendChild,
  makeBlock,
  makeIdent,
  makeLetView,
  newNode,
} from "../ir/ast";

const MAX_INLINE_DEPTH: i32 = 4;
const MAX_CLONE_DEPTH: i32 = 128;

class InlineEntry {
  name: StringView;
  fnNode: AstNode;
  tmplBody: AstNode;
  paramCount: i32;
  isVoid: bool;
  next: InlineEntry?;
}

class InlineBinding {
  oldPtr: usize;
  oldLen: i32;
  newPtr: usize;
  newLen: i32;
  next: InlineBinding?;
}

class ShadowName {
  ptr: usize;
  len: i32;
  next: ShadowName?;
}

function hasInlineAnnotation(fnNode: AstNode): bool {
  let ann = fnNode.typeNode;
  let target = StringView.fromCString("inline" as usize);
  while (ann != null) {
    if (ann.kind == NodeKind.Annotation && ann.hasName(target)) {
      return true;
    }
    ann = ann.next;
  }
  return false;
}

function isVoidTypeNode(ty: AstNode?): bool {
  if (ty == null) return true;
  if (ty.kind != NodeKind.TypeNamed) return false;
  return ty.hasName(StringView.fromCString("void" as usize));
}

function countParams(fnNode: AstNode): i32 {
  let count = 0;
  let p = fnNode.firstChild;
  while (p != null) {
    if (p.kind != NodeKind.Param || p.nameLen <= 0) return -1;
    count += 1;
    p = p.next;
  }
  return count;
}

function countCallArgs(callNode: AstNode): i32 {
  let count = 0;
  let a = callNode.firstChild;
  while (a != null) {
    if (a.kind == NodeKind.Prop) return -1;
    count += 1;
    a = a.next;
  }
  return count;
}

function copyNodeScalars(dst: AstNode, src: AstNode): void {
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.intVal64 = src.intVal64;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.extPtr = src.extPtr;
  dst.extLen = src.extLen;
  dst.endLine = src.endLine;
  dst.endCol = src.endCol;
  dst.fileId = src.fileId;
}

function findInlineBinding(head: InlineBinding?, namePtr: usize, nameLen: i32): InlineBinding? {
  let cur = head;
  while (cur != null) {
    if (cur.oldLen == nameLen && bytesSliceEqual(cur.oldPtr, cur.oldLen, namePtr, nameLen)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function isNameShadowed(head: ShadowName?, namePtr: usize, nameLen: i32): bool {
  let cur = head;
  while (cur != null) {
    if (cur.len == nameLen && bytesSliceEqual(cur.ptr, cur.len, namePtr, nameLen)) {
      return true;
    }
    cur = cur.next;
  }
  return false;
}

function pushShadow(head: ShadowName?, namePtr: usize, nameLen: i32): ShadowName? {
  if (namePtr == 0 || nameLen <= 0) return head;
  return ShadowName { ptr: namePtr, len: nameLen, next: head };
}

function pushLetShadows(letNode: AstNode, head: ShadowName?): ShadowName? {
  let out = head;
  if (letNode.op == 0) {
    return pushShadow(out, letNode.namePtr, letNode.nameLen);
  }
  let pat = letNode.firstChild;
  while (pat != null) {
    if (pat.kind == NodeKind.Ident) {
      out = pushShadow(out, pat.namePtr, pat.nameLen);
    }
    pat = pat.next;
  }
  return out;
}

function nodeCallsSelf(node: AstNode?, fnName: StringView, depth: i32): bool {
  if (node == null) return false;
  if (depth > MAX_CLONE_DEPTH) return true;
  let k = node.kind;
  if (k == NodeKind.TypeNamed) return false;
  if (k == NodeKind.Call) {
    let callee = node.left;
    if (callee != null && callee.kind == NodeKind.Ident && callee.hasName(fnName)) {
      return true;
    }
  }
  if (nodeCallsSelf(node.left, fnName, depth + 1)) return true;
  if (nodeCallsSelf(node.right, fnName, depth + 1)) return true;
  if (k != NodeKind.Call && k != NodeKind.Member && k != NodeKind.OptMember) {
    let ex = node.extra;
    while (ex != null) {
      if (nodeCallsSelf(ex, fnName, depth + 1)) return true;
      ex = ex.next;
    }
  }
  let ch = node.firstChild;
  while (ch != null) {
    if (nodeCallsSelf(ch, fnName, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function isDisallowedKind(k: i32, rejectReturn: bool): bool {
  if (rejectReturn && k == NodeKind.Return) return true;
  return (
    k == NodeKind.Throw ||
    k == NodeKind.Try ||
    k == NodeKind.Label ||
    k == NodeKind.Jump ||
    k == NodeKind.Defer ||
    k == NodeKind.Match ||
    k == NodeKind.ForIn ||
    k == NodeKind.With ||
    k == NodeKind.ComptimeIf ||
    k == NodeKind.Lambda ||
    k == NodeKind.Comp ||
    k == NodeKind.Query
  );
}

function nodeHasDisallowed(node: AstNode?, rejectReturn: bool, depth: i32): bool {
  if (node == null) return false;
  if (depth > MAX_CLONE_DEPTH) return true;
  let k = node.kind;
  if (k == NodeKind.TypeNamed) return false;
  if (isDisallowedKind(k, rejectReturn)) return true;
  if (k == NodeKind.Return && node.op != 0) return true;
  if (nodeHasDisallowed(node.left, rejectReturn, depth + 1)) return true;
  if (nodeHasDisallowed(node.right, rejectReturn, depth + 1)) return true;
  if (k != NodeKind.Call && k != NodeKind.Member && k != NodeKind.OptMember) {
    let ex = node.extra;
    while (ex != null) {
      if (nodeHasDisallowed(ex, rejectReturn, depth + 1)) return true;
      ex = ex.next;
    }
  }
  let ch = node.firstChild;
  while (ch != null) {
    if (nodeHasDisallowed(ch, rejectReturn, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

// Return statement validation and tail-return shape helpers.
// Supports either a single trailing `Return(expr)` or early-return `if`/`else` chains
// (lowered into nested `Ternary` expressions at call sites), while still rejecting
// any `Return` nested inside loops (`While`/`For`) or non-tail statements.
function isSimpleReturnStmt(stmt: AstNode?): bool {
  if (stmt == null) return false;
  if (stmt.kind != NodeKind.Return || stmt.op != 0 || stmt.left == null) return false;
  return !nodeHasDisallowed(stmt.left, true, 0);
}

function isFallthroughEarlyReturnIf(stmt: AstNode?, depth: i32): bool {
  if (stmt == null || depth > MAX_CLONE_DEPTH) return false;
  if (stmt.kind != NodeKind.If || stmt.op != 0) return false;
  if (stmt.left == null || stmt.right == null) return false;
  if (nodeHasDisallowed(stmt.left, true, 0)) return false;
  if (!isTailReturnStmt(stmt.right, depth + 1)) return false;
  if (stmt.extra == null) return true;
  return isFallthroughEarlyReturnIf(stmt.extra, depth + 1);
}

function isTailReturnStmt(stmt: AstNode?, depth: i32): bool {
  if (stmt == null || depth > MAX_CLONE_DEPTH) return false;
  let k = stmt.kind;
  if (isSimpleReturnStmt(stmt)) return true;
  if (k == NodeKind.Block) {
    return isTailReturnList(stmt.firstChild, depth + 1);
  }
  if (k == NodeKind.If && stmt.op == 0) {
    if (stmt.left == null || stmt.right == null || stmt.extra == null) return false;
    if (nodeHasDisallowed(stmt.left, true, 0)) return false;
    return isTailReturnStmt(stmt.right, depth + 1) && isTailReturnStmt(stmt.extra, depth + 1);
  }
  return false;
}

function isTailReturnList(head: AstNode?, depth: i32): bool {
  if (head == null || depth > MAX_CLONE_DEPTH) return false;
  let cur: AstNode? = head;
  while (cur != null) {
    if (cur.next == null) {
      return isTailReturnStmt(cur, depth + 1);
    }
    if (isFallthroughEarlyReturnIf(cur, depth + 1)) {
      return isTailReturnList(cur.next, depth + 1);
    }
    if (nodeHasDisallowed(cur, true, 0)) return false;
    cur = cur.next;
  }
  return false;
}

function isBodyShapeValid(body: AstNode, isVoid: bool): bool {
  let cur = body.firstChild;
  if (isVoid) {
    while (cur != null) {
      if (nodeHasDisallowed(cur, true, 0)) return false;
      cur = cur.next;
    }
    return true;
  }
  return isTailReturnList(cur, 0);
}

function isEligibleInlineFn(fn: AstNode, paramCount: i32, isVoid: bool): bool {
  if (fn.kind != NodeKind.Fn || fn.nameLen <= 0) return false;
  if (!hasInlineAnnotation(fn)) return false;
  if ((fn.op & DECL_FLAG_DECLARE) != 0) return false;
  if ((fn.op & 4) != 0 || (fn.op & DECL_FLAG_SSA) != 0) return false;
  if (fn.left != null) return false;
  if (fn.throwsType != null) return false;
  if (paramCount < 0) return false;
  let body = fn.right;
  if (body == null || body.kind != NodeKind.Block) return false;
  if (nodeCallsSelf(body, fn.nameView(), 0)) return false;
  return isBodyShapeValid(body, isVoid);
}

class InlinePass {
  private prog: AstNode;
  private inlineCounter: i32;
  private entries: InlineEntry?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.inlineCounter = 0;
    this.entries = null;
  }

  private freshInlineName(origPtr: usize, origLen: i32): StringView {
    let id = this.inlineCounter;
    this.inlineCounter += 1;
    let b = new ByteBuffer(origLen + 24);
    b.writeString("__inl_" as u8*);
    b.writeDecimalI32(id);
    b.writeByte('_');
    if (origLen > 0) b.writeBytes(origPtr as u8*, origLen);
    return b.toView();
  }

  private pushRename(head: InlineBinding?, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32): InlineBinding {
    return InlineBinding {
      oldPtr: oldPtr,
      oldLen: oldLen,
      newPtr: newPtr,
      newLen: newLen,
      next: head,
    };
  }

  private findInline(name: StringView): InlineEntry? {
    let cur = this.entries;
    while (cur != null) {
      if (cur.name.equals(name)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private renameLetBindings(letNode: AstNode, bindings: InlineBinding?): InlineBinding? {
    let out = bindings;
    if (letNode.op == 0) {
      if (letNode.nameLen > 0) {
        let fresh = this.freshInlineName(letNode.namePtr, letNode.nameLen);
        out = this.pushRename(out, letNode.namePtr, letNode.nameLen, fresh.data as usize, fresh.len as i32);
        letNode.namePtr = fresh.data as usize;
        letNode.nameLen = fresh.len as i32;
      }
      return out;
    }
    let pat = letNode.firstChild;
    while (pat != null) {
      if (pat.kind == NodeKind.Ident && pat.nameLen > 0) {
        let fresh = this.freshInlineName(pat.namePtr, pat.nameLen);
        out = this.pushRename(out, pat.namePtr, pat.nameLen, fresh.data as usize, fresh.len as i32);
        pat.namePtr = fresh.data as usize;
        pat.nameLen = fresh.len as i32;
      }
      pat = pat.next;
    }
    return out;
  }

  private cloneChain(headNode: AstNode?, bindings: InlineBinding?, depth: i32): AstNode? {
    let head: AstNode? = null;
    let tail: AstNode? = null;
    let cur = headNode;
    while (cur != null) {
      let cloned = this.cloneAst(cur, bindings, depth);
      if (cloned != null) {
        cloned.next = null;
        if (tail == null) head = cloned;
        else tail.next = cloned;
        tail = cloned;
      }
      cur = cur.next;
    }
    return head;
  }

  private cloneAst(node: AstNode?, bindings: InlineBinding?, depth: i32): AstNode? {
    if (node == null || depth > MAX_CLONE_DEPTH) return null;
    let src = node;
    let k = src.kind;

    if (k == NodeKind.Ident) {
      let b = findInlineBinding(bindings, src.namePtr, src.nameLen);
      let id = makeIdent(
        b.newPtr if b != null else src.namePtr,
        b.newLen if b != null else src.nameLen,
        src.line,
        src.col
      );
      id.endLine = src.endLine;
      id.endCol = src.endCol;
      id.fileId = src.fileId;
      return id;
    }

    let dst = newNode(k, src.line, src.col);
    copyNodeScalars(dst, src);

    if (k == NodeKind.TypeNamed) {
      dst.right = this.cloneAst(src.right, null, depth + 1);
      let ch = src.firstChild;
      while (ch != null) {
        appendChild(dst, this.cloneAst(ch, null, depth + 1));
        ch = ch.next;
      }
      return dst;
    }

    if (k == NodeKind.Block) {
      let blkBindings = bindings;
      let ch = src.firstChild;
      while (ch != null) {
        let clonedCh = this.cloneAst(ch, blkBindings, depth + 1);
        appendChild(dst, clonedCh);
        if (clonedCh != null && clonedCh.kind == NodeKind.Let) {
          blkBindings = this.renameLetBindings(clonedCh, blkBindings);
        }
        ch = ch.next;
      }
      return dst;
    }

    if (k == NodeKind.For) {
      let de = this.cloneAst(src.extra, bindings, depth + 1);
      dst.extra = de;
      let forBindings = bindings;
      if (de != null && de.kind == NodeKind.Let) {
        forBindings = this.renameLetBindings(de, forBindings);
      }
      dst.left = this.cloneAst(src.left, forBindings, depth + 1);
      dst.right = this.cloneAst(src.right, forBindings, depth + 1);
      dst.firstChild = this.cloneAst(src.firstChild, forBindings, depth + 1);
      return dst;
    }

    if (k == NodeKind.Let) {
      dst.typeNode = this.cloneAst(src.typeNode, null, depth + 1);
      dst.right = this.cloneAst(src.right, bindings, depth + 1);
      let ch = src.firstChild;
      while (ch != null) {
        appendChild(dst, this.cloneAst(ch, null, depth + 1));
        ch = ch.next;
      }
      return dst;
    }

    if (k == NodeKind.RecordLit) {
      // Struct/class type name in `left` must not be alpha-renamed.
      dst.left = this.cloneAst(src.left, null, depth + 1);
      let ch = src.firstChild;
      while (ch != null) {
        appendChild(dst, this.cloneAst(ch, bindings, depth + 1));
        ch = ch.next;
      }
      return dst;
    }

    if (k == NodeKind.Prop) {
      dst.typeNode = this.cloneAst(src.typeNode, null, depth + 1);
      dst.right = this.cloneAst(src.right, bindings, depth + 1);
      let ch = src.firstChild;
      while (ch != null) {
        appendChild(dst, this.cloneAst(ch, bindings, depth + 1));
        ch = ch.next;
      }
      return dst;
    }

    dst.typeNode = this.cloneAst(src.typeNode, null, depth + 1);
    dst.throwsType = this.cloneAst(src.throwsType, null, depth + 1);
    dst.left = this.cloneAst(src.left, bindings, depth + 1);
    dst.right = this.cloneAst(src.right, bindings, depth + 1);
    if (
      k == NodeKind.Call ||
      k == NodeKind.Member ||
      k == NodeKind.OptMember ||
      k == NodeKind.PathRec ||
      k == NodeKind.PathInv ||
      k == NodeKind.NewExpr ||
      k == NodeKind.DeleteStmt
    ) {
      dst.extra = this.cloneChain(src.extra, null, depth + 1);
    } else {
      dst.extra = this.cloneChain(src.extra, bindings, depth + 1);
    }
    let ch = src.firstChild;
    while (ch != null) {
      appendChild(dst, this.cloneAst(ch, bindings, depth + 1));
      ch = ch.next;
    }
    return dst;
  }

  private collectCandidates(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn) {
        let paramCount = countParams(cur);
        let isVoid = isVoidTypeNode(cur.extra);
        if (isEligibleInlineFn(cur, paramCount, isVoid)) {
          let bodyClone = this.cloneAst(cur.right, null, 0);
          if (bodyClone != null) {
            this.entries = InlineEntry {
              name: cur.nameView(),
              fnNode: cur,
              tmplBody: bodyClone,
              paramCount: paramCount,
              isVoid: isVoid,
              next: this.entries,
            };
          }
        }
      }
      cur = cur.next;
    }
  }

  private makeTernaryNode(cond: AstNode, thenExpr: AstNode, elseExpr: AstNode, src: AstNode): AstNode {
    let tn = newNode(NodeKind.Ternary, src.line, src.col);
    tn.endLine = src.endLine;
    tn.endCol = src.endCol;
    tn.fileId = src.fileId;
    tn.left = cond;
    tn.right = thenExpr;
    tn.extra = elseExpr;
    return tn;
  }

  private lowerFallthroughIf(ifNode: AstNode, restHead: AstNode, bindings: InlineBinding?): AstNode? {
    let cond = this.cloneAst(ifNode.left, bindings, 0);
    let thenExpr = this.lowerTailReturnStmt(ifNode.right, bindings);
    let elseExpr: AstNode? = null;
    let ex = ifNode.extra;
    if (ex != null) {
      elseExpr = this.lowerFallthroughIf(ex, restHead, bindings);
    } else {
      elseExpr = this.lowerTailReturnList(restHead, bindings);
    }
    if (cond == null || thenExpr == null || elseExpr == null) return null;
    return this.makeTernaryNode(cond, thenExpr, elseExpr, ifNode);
  }

  private lowerTailReturnStmt(stmt: AstNode?, bindings: InlineBinding?): AstNode? {
    if (stmt == null) return null;
    let k = stmt.kind;
    if (k == NodeKind.Return) {
      return this.cloneAst(stmt.left, bindings, 0);
    }
    if (k == NodeKind.Block) {
      return this.lowerTailReturnList(stmt.firstChild, bindings);
    }
    if (k == NodeKind.If) {
      let cond = this.cloneAst(stmt.left, bindings, 0);
      let thenExpr = this.lowerTailReturnStmt(stmt.right, bindings);
      let elseExpr = this.lowerTailReturnStmt(stmt.extra, bindings);
      if (cond == null || thenExpr == null || elseExpr == null) return null;
      return this.makeTernaryNode(cond, thenExpr, elseExpr, stmt);
    }
    return null;
  }

  private lowerTailReturnList(head: AstNode?, bindings: InlineBinding?): AstNode? {
    if (head == null) return null;
    let firstNext = head.next;
    if (firstNext == null) {
      return this.lowerTailReturnStmt(head, bindings);
    }
    if (isFallthroughEarlyReturnIf(head, 0)) {
      return this.lowerFallthroughIf(head, firstNext, bindings);
    }
    let blk = makeBlock(head.line, head.col);
    blk.endLine = head.endLine;
    blk.endCol = head.endCol;
    blk.fileId = head.fileId;
    let curBindings = bindings;
    let cur: AstNode? = head;
    while (cur != null) {
      let sn = cur;
      let nxt = sn.next;
      if (nxt == null) {
        let tailExpr = this.lowerTailReturnStmt(sn, curBindings);
        if (tailExpr != null) {
          tailExpr.next = null;
          appendChild(blk, tailExpr);
        }
        break;
      }
      if (isFallthroughEarlyReturnIf(sn, 0)) {
        let tailExpr = this.lowerFallthroughIf(sn, nxt, curBindings);
        if (tailExpr != null) {
          tailExpr.next = null;
          appendChild(blk, tailExpr);
        }
        break;
      }
      let clonedStmt = this.cloneAst(sn, curBindings, 0);
      if (clonedStmt != null) {
        clonedStmt.next = null;
        appendChild(blk, clonedStmt);
        if (clonedStmt.kind == NodeKind.Let) {
          curBindings = this.renameLetBindings(clonedStmt, curBindings);
        }
      }
      cur = nxt;
    }
    return blk;
  }

  private inlineCallInPlace(callNode: AstNode, entry: InlineEntry, shadowed: ShadowName?, depth: i32): void {
    let argHead = callNode.firstChild;
    let savedNext = callNode.next;
    let line = callNode.line;
    let col = callNode.col;

    callNode.kind = NodeKind.Block;
    callNode.op = 1 if entry.isVoid else 0;
    callNode.left = null;
    callNode.right = null;
    callNode.extra = null;
    callNode.typeNode = null;
    callNode.throwsType = null;
    callNode.namePtr = 0;
    callNode.nameLen = 0;
    callNode.extPtr = 0;
    callNode.extLen = 0;
    callNode.resolvedType = 0;
    callNode.resolvedIdx = 0;
    callNode.firstChild = null;
    callNode.next = savedNext;

    let tail: AstNode? = null;
    let bindings: InlineBinding? = null;
    let p = entry.fnNode.firstChild;
    let a = argHead;
    while (p != null && a != null) {
      let pn = p;
      let an = a;
      let nextA = an.next;
      an.next = null;
      let fresh = this.freshInlineName(pn.namePtr, pn.nameLen);
      bindings = this.pushRename(bindings, pn.namePtr, pn.nameLen, fresh.data as usize, fresh.len as i32);
      let letNode = makeLetView(fresh, an, line, col);
      if (pn.typeNode != null) {
        letNode.typeNode = this.cloneAst(pn.typeNode, null, 0);
      }
      if (tail == null) callNode.firstChild = letNode;
      else tail.next = letNode;
      tail = letNode;
      p = pn.next;
      a = nextA;
    }

    let bodyStart: AstNode? = null;
    let stmt = entry.tmplBody.firstChild;
    while (stmt != null) {
      let sn = stmt;
      let nxt = sn.next;
      if (!entry.isVoid && nxt == null) {
        let retExpr = this.lowerTailReturnStmt(sn, bindings);
        if (retExpr != null) {
          retExpr.next = null;
          if (tail == null) callNode.firstChild = retExpr;
          else tail.next = retExpr;
          tail = retExpr;
          if (bodyStart == null) bodyStart = retExpr;
        }
        break;
      }
      if (!entry.isVoid && nxt != null && isFallthroughEarlyReturnIf(sn, 0)) {
        let retExpr = this.lowerFallthroughIf(sn, nxt, bindings);
        if (retExpr != null) {
          retExpr.next = null;
          if (tail == null) callNode.firstChild = retExpr;
          else tail.next = retExpr;
          tail = retExpr;
          if (bodyStart == null) bodyStart = retExpr;
        }
        break;
      }
      let clonedStmt = this.cloneAst(sn, bindings, 0);
      if (clonedStmt != null) {
        clonedStmt.next = null;
        if (tail == null) callNode.firstChild = clonedStmt;
        else tail.next = clonedStmt;
        tail = clonedStmt;
        if (bodyStart == null) bodyStart = clonedStmt;
        if (clonedStmt.kind == NodeKind.Let) {
          bindings = this.renameLetBindings(clonedStmt, bindings);
        }
      }
      stmt = nxt;
    }

    // In expression position (`ExprStmt.left`, etc.), `checkExpr`/`emitExpr` evaluate the final
    // child of a `Block` as an expression. Appending an empty `Block` for non-empty void expansions
    // ensures every preceding statement goes through `checkStmt`/`emitStmt` and yields `TY_VOID`.
    if (entry.isVoid && callNode.firstChild != null) {
      let voidEnd = makeBlock(line, col);
      if (tail == null) callNode.firstChild = voidEnd;
      else tail.next = voidEnd;
    }

    if (depth + 1 < MAX_INLINE_DEPTH && bodyStart != null) {
      let bodyShadow: ShadowName? = null;
      let cur: AstNode? = bodyStart;
      while (cur != null) {
        let nxt = cur.next;
        if (nxt == null) {
          if (!entry.isVoid) {
            this.inlineExpr(cur, bodyShadow, depth + 1);
          }
        } else {
          this.inlineStmt(cur, bodyShadow, depth + 1);
          if (cur.kind == NodeKind.Let) {
            bodyShadow = pushLetShadows(cur, bodyShadow);
          }
        }
        cur = nxt;
      }
    }
  }

  private inlineExpr(expr: AstNode?, shadowed: ShadowName?, depth: i32): void {
    if (expr == null) return;
    let n = expr;
    let k = n.kind;

    if (k == NodeKind.Call) {
      let arg = n.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Prop) {
          if (arg.right != null) this.inlineExpr(arg.right, shadowed, depth);
        } else {
          this.inlineExpr(arg, shadowed, depth);
        }
        arg = arg.next;
      }
      let callee = n.left;
      if (
        depth < MAX_INLINE_DEPTH &&
        n.op == 0 &&
        n.extra == null &&
        callee != null &&
        callee.kind == NodeKind.Ident &&
        callee.nameLen > 0 &&
        !isNameShadowed(shadowed, callee.namePtr, callee.nameLen)
      ) {
        let entry = this.findInline(callee.nameView());
        if (entry != null && countCallArgs(n) == entry.paramCount) {
          this.inlineCallInPlace(n, entry, shadowed, depth);
          return;
        }
      }
      if (callee != null && callee.kind != NodeKind.Ident) {
        this.inlineExpr(callee, shadowed, depth);
      }
      return;
    }

    if (k == NodeKind.Block) {
      let blkShadow = shadowed;
      let c = n.firstChild;
      while (c != null) {
        let nxt = c.next;
        if (nxt == null) {
          this.inlineExpr(c, blkShadow, depth);
        } else {
          this.inlineStmt(c, blkShadow, depth);
          if (c.kind == NodeKind.Let) {
            blkShadow = pushLetShadows(c, blkShadow);
          }
        }
        c = nxt;
      }
      return;
    }

    if (
      k == NodeKind.Unary ||
      k == NodeKind.Member ||
      k == NodeKind.OptMember ||
      k == NodeKind.Cast ||
      k == NodeKind.Is ||
      k == NodeKind.Spread ||
      k == NodeKind.PathRec ||
      k == NodeKind.PathInv
    ) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      return;
    }

    if (k == NodeKind.Binary || k == NodeKind.Assign || k == NodeKind.Index || k == NodeKind.Coalesce || k == NodeKind.Range) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      if (n.right != null) this.inlineExpr(n.right, shadowed, depth);
      return;
    }

    if (k == NodeKind.Ternary || k == NodeKind.Slice) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      if (n.right != null) this.inlineExpr(n.right, shadowed, depth);
      if (n.extra != null) this.inlineExpr(n.extra, shadowed, depth);
      return;
    }

    if (k == NodeKind.ArrayLit || k == NodeKind.RecordLit || k == NodeKind.NewExpr) {
      let c = n.firstChild;
      while (c != null) {
        if (c.kind == NodeKind.Prop) {
          if (c.right != null) this.inlineExpr(c.right, shadowed, depth);
        } else if (c.kind == NodeKind.Spread) {
          if (c.left != null) this.inlineExpr(c.left, shadowed, depth);
        } else {
          this.inlineExpr(c, shadowed, depth);
        }
        c = c.next;
      }
      return;
    }
  }

  private inlineStmt(stmt: AstNode?, shadowed: ShadowName?, depth: i32): void {
    if (stmt == null) return;
    let n = stmt;
    let k = n.kind;

    if (k == NodeKind.Block) {
      let blkShadow = shadowed;
      let c = n.firstChild;
      while (c != null) {
        this.inlineStmt(c, blkShadow, depth);
        if (c.kind == NodeKind.Let) {
          blkShadow = pushLetShadows(c, blkShadow);
        }
        c = c.next;
      }
      return;
    }

    if (k == NodeKind.ExprStmt) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      return;
    }

    if (k == NodeKind.Let) {
      if (n.right != null) this.inlineExpr(n.right, shadowed, depth);
      return;
    }

    if (k == NodeKind.Return || k == NodeKind.Throw || k == NodeKind.DeleteStmt) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      return;
    }

    if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      if (n.right != null) this.inlineStmt(n.right, shadowed, depth);
      if (n.extra != null) this.inlineStmt(n.extra, shadowed, depth);
      return;
    }

    if (k == NodeKind.While) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      if (n.right != null) this.inlineStmt(n.right, shadowed, depth);
      return;
    }

    if (k == NodeKind.For) {
      let forShadow = shadowed;
      let ex = n.extra;
      if (ex != null) {
        this.inlineStmt(ex, forShadow, depth);
        if (ex.kind == NodeKind.Let) {
          forShadow = pushLetShadows(ex, forShadow);
        }
      }
      if (n.left != null) this.inlineExpr(n.left, forShadow, depth);
      if (n.right != null) this.inlineExpr(n.right, forShadow, depth);
      if (n.firstChild != null) this.inlineStmt(n.firstChild, forShadow, depth);
      return;
    }

    if (k == NodeKind.Defer) {
      if (n.left != null) this.inlineStmt(n.left, shadowed, depth);
      return;
    }

    if (k == NodeKind.Jump) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      let c = n.firstChild;
      while (c != null) {
        this.inlineExpr(c, shadowed, depth);
        c = c.next;
      }
      if (n.right != null) this.inlineStmt(n.right, shadowed, depth);
      return;
    }
  }

  public run(): void {
    this.collectCandidates();
    if (this.entries == null) return;

    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Fn && d.right != null) {
        let fnShadow: ShadowName? = null;
        let p = d.firstChild;
        while (p != null) {
          if (p.kind == NodeKind.Param) {
            fnShadow = pushShadow(fnShadow, p.namePtr, p.nameLen);
          }
          p = p.next;
        }
        this.inlineStmt(d.right, fnShadow, 0);
      } else if (d.kind == NodeKind.GlobalLet && d.right != null) {
        this.inlineExpr(d.right, null, 0);
      }
      cur = d.next;
    }
  }
}

export function inlineAnnotatedFunctions(prog: AstNode): void {
  let pass = new InlinePass(prog);
  pass.run();
}
