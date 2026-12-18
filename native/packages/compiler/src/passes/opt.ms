// SPDX-License-Identifier: AGPL-3.0-or-later
// Intra-procedural constant propagation, copy propagation, algebraic simplification,
// dead-branch elimination, and unused-local elimination.
//
// Runs after `inlineAnnotatedFunctions` and before `pruneUnusedExterns` / `checkProgram`:
//   - Pass A scans each eligible function body for mutated or address-taken identifiers.
//   - Pass B tracks lexically-scoped immutable `i32`/`bool` `Let` bindings, local aliases,
//     and local pure binary CSE entries, folds constant `Unary`/`Binary` expressions,
//     applies safe algebraic identities, eliminates `If(true/false)`, `While(false)`, and
//     `Ternary(true/false)` branches, prunes unreachable post-terminator statements, and
//     hoists pure loop-invariant `Let` bindings out of `While`/`For` loops.
//   - Pass C scans remaining identifier reads and removes unused pure `Let` bindings.
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { StringView } from "@modelscript/std/text/string-view";
import {
  AstNode,
  DECL_FLAG_DECLARE,
  DECL_FLAG_SSA,
  NodeKind,
} from "../ir/ast";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSMINUS,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PIPE,
  TK_PLUS,
  TK_PLUSPLUS,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "../parse/tokens";

const MAX_OPT_DEPTH: i32 = 256;
const CONST_NONE: i32 = 0;
const CONST_INT: i32 = 1;
const CONST_BOOL: i32 = 2;
const CONST_ALIAS: i32 = 3;

const HINT_UNKNOWN: i32 = 0;
const HINT_I32: i32 = 1;
const HINT_INT: i32 = 2;
const HINT_FLOAT: i32 = 3;
const HINT_BOOL: i32 = 4;
const HINT_OTHER: i32 = 5;

function isInt32Min(v: i32): bool {
  return v < -2147483647;
}

class MutatedIdent {
  ptr: usize;
  len: i32;
  next: MutatedIdent?;
}

class ReadIdent {
  ptr: usize;
  len: i32;
  next: ReadIdent?;
}

class FnRetHint {
  ptr: usize;
  len: i32;
  hint: i32;
  next: FnRetHint?;
}

class ConstBinding {
  ptr: usize;
  len: i32;
  kind: i32;
  intVal: i32;
  aliasPtr: usize;
  aliasLen: i32;
  isLocal: i32;
  typeHint: i32;
  next: ConstBinding?;
}

class CseEntry {
  op: i32;
  lKind: i32;
  lInt: i32;
  lPtr: usize;
  lLen: i32;
  rKind: i32;
  rInt: i32;
  rPtr: usize;
  rLen: i32;
  varPtr: usize;
  varLen: i32;
  next: CseEntry?;
}

function isCseOp(op: i32): bool {
  return (
    op == TK_PLUS ||
    op == TK_MINUS ||
    op == TK_STAR ||
    op == TK_AMP ||
    op == TK_PIPE ||
    op == TK_CARET ||
    op == TK_SHL ||
    op == TK_SHR ||
    op == TK_EQEQ ||
    op == TK_NEQ ||
    op == TK_LT ||
    op == TK_LTE ||
    op == TK_GT ||
    op == TK_GTE
  );
}

function exprHasCallOrAssign(n: AstNode?, depth: i32): bool {
  if (n == null) return false;
  if (depth > MAX_OPT_DEPTH) return true;
  let k = n.kind;
  if (k == NodeKind.TypeNamed) return false;
  if (
    k == NodeKind.Call ||
    k == NodeKind.Assign ||
    k == NodeKind.Member ||
    k == NodeKind.OptMember ||
    k == NodeKind.NewExpr ||
    k == NodeKind.DeleteStmt ||
    k == NodeKind.Throw ||
    k == NodeKind.Try ||
    k == NodeKind.If ||
    k == NodeKind.While ||
    k == NodeKind.For ||
    k == NodeKind.ForIn ||
    k == NodeKind.Match ||
    k == NodeKind.Defer ||
    k == NodeKind.With ||
    k == NodeKind.ComptimeIf ||
    k == NodeKind.Block ||
    k == NodeKind.Lambda ||
    k == NodeKind.Jump ||
    k == NodeKind.Label
  ) {
    return true;
  }
  if (k == NodeKind.Unary) {
    if (n.op == TK_AMP || n.op == TK_PLUSPLUS || n.op == TK_MINUSMINUS) {
      return true;
    }
  }
  if (n.left != null && exprHasCallOrAssign(n.left, depth + 1)) return true;
  if (n.right != null && exprHasCallOrAssign(n.right, depth + 1)) return true;
  let ex = n.extra;
  while (ex != null) {
    if (exprHasCallOrAssign(ex, depth + 1)) return true;
    ex = ex.next;
  }
  let ch = n.firstChild;
  while (ch != null) {
    if (exprHasCallOrAssign(ch, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function nodeHasCall(n: AstNode?, depth: i32): bool {
  if (n == null) return false;
  if (depth > MAX_OPT_DEPTH) return true;
  let k = n.kind;
  if (k == NodeKind.TypeNamed) return false;
  if (
    k == NodeKind.Call ||
    k == NodeKind.NewExpr ||
    k == NodeKind.DeleteStmt ||
    k == NodeKind.PathInv
  ) {
    return true;
  }
  if (n.left != null && nodeHasCall(n.left, depth + 1)) return true;
  if (n.right != null && nodeHasCall(n.right, depth + 1)) return true;
  if (
    k != NodeKind.Member &&
    k != NodeKind.OptMember &&
    k != NodeKind.PathRec
  ) {
    let ex = n.extra;
    while (ex != null) {
      if (nodeHasCall(ex, depth + 1)) return true;
      ex = ex.next;
    }
  }
  let ch = n.firstChild;
  while (ch != null) {
    if (nodeHasCall(ch, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function hasLabelInNode(n: AstNode?, depth: i32): bool {
  if (n == null) return false;
  if (depth > MAX_OPT_DEPTH) return true;
  let k = n.kind;
  if (k == NodeKind.TypeNamed) return false;
  if (k == NodeKind.Label) return true;
  if (n.left != null && hasLabelInNode(n.left, depth + 1)) return true;
  if (n.right != null && hasLabelInNode(n.right, depth + 1)) return true;
  if (
    k != NodeKind.Call &&
    k != NodeKind.Member &&
    k != NodeKind.OptMember &&
    k != NodeKind.PathRec &&
    k != NodeKind.PathInv &&
    k != NodeKind.NewExpr &&
    k != NodeKind.DeleteStmt
  ) {
    let ex = n.extra;
    while (ex != null) {
      if (hasLabelInNode(ex, depth + 1)) return true;
      ex = ex.next;
    }
  }
  let ch = n.firstChild;
  while (ch != null) {
    if (hasLabelInNode(ch, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function hasLabelInChain(s: AstNode?): bool {
  let cur = s;
  while (cur != null) {
    if (hasLabelInNode(cur, 0)) return true;
    cur = cur.next;
  }
  return false;
}

function isConstI32(n: AstNode?): bool {
  if (n == null) return false;
  if (n.kind != NodeKind.Int) return false;
  return n.intVal64 == (n.intVal as i64);
}

function isPureExpr(n: AstNode?, depth: i32): bool {
  if (n == null || depth > MAX_OPT_DEPTH) return false;
  let k = n.kind;
  if (
    k == NodeKind.Int ||
    k == NodeKind.Bool ||
    k == NodeKind.Float ||
    k == NodeKind.Null ||
    k == NodeKind.Ident
  ) {
    return true;
  }
  if (k == NodeKind.Unary) {
    let op = n.op;
    if (op == TK_MINUS || op == TK_PLUS || op == TK_BANG || op == TK_TILDE) {
      return isPureExpr(n.left, depth + 1);
    }
    return false;
  }
  if (k == NodeKind.Binary) {
    let op = n.op;
    if (op == TK_SLASH || op == TK_PERCENT) return false;
    return isPureExpr(n.left, depth + 1) && isPureExpr(n.right, depth + 1);
  }
  return false;
}

function isSimpleNamedType(ty: AstNode?, expected: StringView): bool {
  if (ty == null) return true;
  if (ty.kind != NodeKind.TypeNamed) return false;
  if (ty.op != 0 || ty.firstChild != null || ty.right != null) return false;
  return ty.hasName(expected);
}

function isEligibleIntTypeNode(ty: AstNode?): bool {
  return isSimpleNamedType(ty, StringView.fromCString("i32" as usize));
}

function isEligibleBoolTypeNode(ty: AstNode?): bool {
  return isSimpleNamedType(ty, StringView.fromCString("bool" as usize));
}

function inferTypeHintFromTypeNode(ty: AstNode?): i32 {
  if (ty == null) return HINT_UNKNOWN;
  if (ty.kind != NodeKind.TypeNamed || ty.op != 0 || ty.firstChild != null || ty.right != null) {
    return HINT_OTHER;
  }
  if (ty.hasName(StringView.fromCString("i32" as usize))) return HINT_I32;
  if (
    ty.hasName(StringView.fromCString("i64" as usize)) ||
    ty.hasName(StringView.fromCString("u32" as usize)) ||
    ty.hasName(StringView.fromCString("u64" as usize)) ||
    ty.hasName(StringView.fromCString("u8" as usize)) ||
    ty.hasName(StringView.fromCString("i8" as usize)) ||
    ty.hasName(StringView.fromCString("i16" as usize)) ||
    ty.hasName(StringView.fromCString("u16" as usize)) ||
    ty.hasName(StringView.fromCString("isize" as usize)) ||
    ty.hasName(StringView.fromCString("usize" as usize))
  ) {
    return HINT_INT;
  }
  if (
    ty.hasName(StringView.fromCString("f64" as usize)) ||
    ty.hasName(StringView.fromCString("f32" as usize))
  ) {
    return HINT_FLOAT;
  }
  if (ty.hasName(StringView.fromCString("bool" as usize))) return HINT_BOOL;
  return HINT_OTHER;
}

function isBoolBinaryOp(op: i32): bool {
  return (
    op == TK_EQEQ ||
    op == TK_NEQ ||
    op == TK_LT ||
    op == TK_LTE ||
    op == TK_GT ||
    op == TK_GTE ||
    op == TK_ANDAND ||
    op == TK_OROR
  );
}

function setIntInPlace(n: AstNode, val: i32): void {
  n.kind = NodeKind.Int;
  n.op = 0;
  n.intVal = val;
  n.intVal64 = val as i64;
  n.namePtr = 0;
  n.nameLen = 0;
  n.extPtr = 0;
  n.extLen = 0;
  n.typeNode = null;
  n.left = null;
  n.right = null;
  n.extra = null;
  n.firstChild = null;
  n.throwsType = null;
  n.resolvedType = 0;
  n.resolvedIdx = 0;
}

function setBoolInPlace(n: AstNode, val: i32): void {
  n.kind = NodeKind.Bool;
  n.op = 0;
  n.intVal = 1 if val != 0 else 0;
  n.intVal64 = 0;
  n.namePtr = 0;
  n.nameLen = 0;
  n.extPtr = 0;
  n.extLen = 0;
  n.typeNode = null;
  n.left = null;
  n.right = null;
  n.extra = null;
  n.firstChild = null;
  n.throwsType = null;
  n.resolvedType = 0;
  n.resolvedIdx = 0;
}

function setIdentInPlace(n: AstNode, namePtr: usize, nameLen: i32): void {
  n.kind = NodeKind.Ident;
  n.op = 0;
  n.intVal = 0;
  n.intVal64 = 0;
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  n.extPtr = 0;
  n.extLen = 0;
  n.typeNode = null;
  n.left = null;
  n.right = null;
  n.extra = null;
  n.firstChild = null;
  n.throwsType = null;
  n.resolvedType = 0;
  n.resolvedIdx = 0;
}

function replaceNodeInPlacePreserveNext(dst: AstNode, src: AstNode): void {
  let savedNext = dst.next;
  dst.kind = src.kind;
  dst.line = src.line;
  dst.col = src.col;
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.typeNode = src.typeNode;
  dst.left = src.left;
  dst.right = src.right;
  dst.extra = src.extra;
  dst.firstChild = src.firstChild;
  dst.resolvedType = src.resolvedType;
  dst.resolvedIdx = src.resolvedIdx;
  dst.extPtr = src.extPtr;
  dst.extLen = src.extLen;
  dst.endLine = src.endLine;
  dst.endCol = src.endCol;
  dst.intVal64 = src.intVal64;
  dst.fileId = src.fileId;
  dst.throwsType = src.throwsType;
  dst.next = savedNext;
}

function replaceStmtWithBlockPreserveNext(stmt: AstNode, taken: AstNode?): void {
  stmt.kind = NodeKind.Block;
  stmt.op = 0;
  stmt.intVal = 0;
  stmt.intVal64 = 0;
  stmt.namePtr = 0;
  stmt.nameLen = 0;
  stmt.extPtr = 0;
  stmt.extLen = 0;
  stmt.typeNode = null;
  stmt.left = null;
  stmt.right = null;
  stmt.extra = null;
  stmt.throwsType = null;
  stmt.resolvedType = 0;
  stmt.resolvedIdx = 0;
  stmt.firstChild = null;
  if (taken != null) {
    if (taken.kind == NodeKind.Block) {
      stmt.firstChild = taken.firstChild;
    } else {
      taken.next = null;
      stmt.firstChild = taken;
    }
  }
}

class OptPass {
  private prog: AstNode;
  private mutatedHead: MutatedIdent?;
  private readHead: ReadIdent?;
  private declaredHead: ReadIdent?;
  private topDeclHead: ReadIdent?;
  private globalDeclHead: ReadIdent?;
  private paramHead: ReadIdent?;
  private curFnBody: AstNode?;
  private globalTypeBindings: ConstBinding?;
  private fnRetHints: FnRetHint?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.mutatedHead = null;
    this.readHead = null;
    this.declaredHead = null;
    this.topDeclHead = null;
    this.globalDeclHead = null;
    this.paramHead = null;
    this.curFnBody = null;
    this.globalTypeBindings = null;
    this.fnRetHints = null;
  }

  private hasIdentInList(head: ReadIdent?, namePtr: usize, nameLen: i32): bool {
    let cur = head;
    while (cur != null) {
      if (cur.len == nameLen && bytesSliceEqual(cur.ptr, cur.len, namePtr, nameLen)) {
        return true;
      }
      cur = cur.next;
    }
    return false;
  }

  private isMutated(namePtr: usize, nameLen: i32): bool {
    let cur = this.mutatedHead;
    while (cur != null) {
      if (cur.len == nameLen && bytesSliceEqual(cur.ptr, cur.len, namePtr, nameLen)) {
        return true;
      }
      cur = cur.next;
    }
    return false;
  }

  private addMutated(namePtr: usize, nameLen: i32): void {
    if (namePtr == 0 || nameLen <= 0) return;
    if (this.isMutated(namePtr, nameLen)) return;
    this.mutatedHead = MutatedIdent {
      ptr: namePtr,
      len: nameLen,
      next: this.mutatedHead,
    };
  }

  private isRead(namePtr: usize, nameLen: i32): bool {
    return this.hasIdentInList(this.readHead, namePtr, nameLen);
  }

  private addRead(namePtr: usize, nameLen: i32): void {
    if (namePtr == 0 || nameLen <= 0) return;
    if (this.isRead(namePtr, nameLen)) return;
    this.readHead = ReadIdent {
      ptr: namePtr,
      len: nameLen,
      next: this.readHead,
    };
  }

  private isDeclared(namePtr: usize, nameLen: i32): bool {
    return this.hasIdentInList(this.declaredHead, namePtr, nameLen);
  }

  private addDeclared(namePtr: usize, nameLen: i32): void {
    if (namePtr == 0 || nameLen <= 0) return;
    if (this.isDeclared(namePtr, nameLen)) return;
    this.declaredHead = ReadIdent {
      ptr: namePtr,
      len: nameLen,
      next: this.declaredHead,
    };
  }

  private addIdentUnique(head: ReadIdent?, namePtr: usize, nameLen: i32): ReadIdent? {
    if (namePtr == 0 || nameLen <= 0) return head;
    if (this.hasIdentInList(head, namePtr, nameLen)) return head;
    return ReadIdent {
      ptr: namePtr,
      len: nameLen,
      next: head,
    };
  }

  private addTopDecl(namePtr: usize, nameLen: i32): void {
    this.topDeclHead = this.addIdentUnique(this.topDeclHead, namePtr, nameLen);
  }

  private addGlobalDecl(namePtr: usize, nameLen: i32): void {
    this.globalDeclHead = this.addIdentUnique(this.globalDeclHead, namePtr, nameLen);
  }

  private addParam(namePtr: usize, nameLen: i32): void {
    this.paramHead = this.addIdentUnique(this.paramHead, namePtr, nameLen);
  }

  private findFnRetHint(namePtr: usize, nameLen: i32): i32 {
    let cur = this.fnRetHints;
    while (cur != null) {
      if (cur.len == nameLen && bytesSliceEqual(cur.ptr, cur.len, namePtr, nameLen)) {
        return cur.hint;
      }
      cur = cur.next;
    }
    return HINT_UNKNOWN;
  }

  private markTargetMutated(target: AstNode?): void {
    let cur = target;
    let steps = 0;
    while (cur != null && steps < 64) {
      if (cur.kind == NodeKind.Ident) {
        this.addMutated(cur.namePtr, cur.nameLen);
        return;
      }
      if (
        cur.kind == NodeKind.Member ||
        cur.kind == NodeKind.OptMember ||
        cur.kind == NodeKind.Index ||
        (cur.kind == NodeKind.Unary && cur.op == TK_STAR)
      ) {
        cur = cur.left;
        steps += 1;
      } else {
        return;
      }
    }
  }

  private scanMutatedNode(node: AstNode?, depth: i32): void {
    if (node == null || depth > MAX_OPT_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.TypeNamed) return;
    if (k == NodeKind.Assign) {
      this.markTargetMutated(node.left);
    } else if (k == NodeKind.Unary) {
      if (node.op == TK_AMP || node.op == TK_PLUSPLUS || node.op == TK_MINUSMINUS) {
        this.markTargetMutated(node.left);
      }
    }
    if (node.left != null) this.scanMutatedNode(node.left, depth + 1);
    if (node.right != null) this.scanMutatedNode(node.right, depth + 1);
    if (
      k != NodeKind.Call &&
      k != NodeKind.Member &&
      k != NodeKind.OptMember &&
      k != NodeKind.PathRec &&
      k != NodeKind.PathInv &&
      k != NodeKind.NewExpr &&
      k != NodeKind.DeleteStmt
    ) {
      let ex = node.extra;
      while (ex != null) {
        this.scanMutatedNode(ex, depth + 1);
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      this.scanMutatedNode(ch, depth + 1);
      ch = ch.next;
    }
  }

  private findBinding(bindings: ConstBinding?, namePtr: usize, nameLen: i32): ConstBinding? {
    let cur = bindings;
    while (cur != null) {
      if (cur.len == nameLen && bytesSliceEqual(cur.ptr, cur.len, namePtr, nameLen)) {
        return cur;
      }
      cur = cur.next;
    }
    return null;
  }

  private findConst(bindings: ConstBinding?, namePtr: usize, nameLen: i32): ConstBinding? {
    let b = this.findBinding(bindings, namePtr, nameLen);
    if (b == null || b.kind == CONST_NONE) return null;
    return b;
  }

  private invalidateAliasesOf(head: ConstBinding?, namePtr: usize, nameLen: i32): ConstBinding? {
    if (namePtr == 0 || nameLen <= 0) return head;
    let out = head;
    let cur = head;
    while (cur != null) {
      if (
        cur.kind == CONST_ALIAS &&
        cur.aliasLen == nameLen &&
        bytesSliceEqual(cur.aliasPtr, cur.aliasLen, namePtr, nameLen)
      ) {
        if (this.findBinding(head, cur.ptr, cur.len) == cur) {
          out = ConstBinding {
            ptr: cur.ptr,
            len: cur.len,
            kind: CONST_NONE,
            intVal: 0,
            aliasPtr: 0,
            aliasLen: 0,
            isLocal: cur.isLocal,
            typeHint: cur.typeHint,
            next: out,
          };
        }
      }
      cur = cur.next;
    }
    return out;
  }

  private pushShadow(head: ConstBinding?, namePtr: usize, nameLen: i32): ConstBinding? {
    if (namePtr == 0 || nameLen <= 0) return head;
    this.addDeclared(namePtr, nameLen);
    let out = this.invalidateAliasesOf(head, namePtr, nameLen);
    return ConstBinding {
      ptr: namePtr,
      len: nameLen,
      kind: CONST_NONE,
      intVal: 0,
      aliasPtr: 0,
      aliasLen: 0,
      isLocal: 1,
      typeHint: HINT_UNKNOWN,
      next: out,
    };
  }

  private pushPatternShadows(pat: AstNode?, head: ConstBinding?, depth: i32): ConstBinding? {
    if (pat == null || depth > MAX_OPT_DEPTH) return head;
    let out = head;
    if (pat.kind == NodeKind.Ident) {
      out = this.pushShadow(out, pat.namePtr, pat.nameLen);
    }
    if (pat.left != null) out = this.pushPatternShadows(pat.left, out, depth + 1);
    if (pat.right != null) out = this.pushPatternShadows(pat.right, out, depth + 1);
    let ch = pat.firstChild;
    while (ch != null) {
      out = this.pushPatternShadows(ch, out, depth + 1);
      ch = ch.next;
    }
    return out;
  }

  private inferExprTypeHint(n: AstNode?, bindings: ConstBinding?, depth: i32): i32 {
    if (n == null || depth > MAX_OPT_DEPTH) return HINT_UNKNOWN;
    let k = n.kind;
    if (k == NodeKind.Int) {
      return HINT_I32 if n.intVal64 == (n.intVal as i64) else HINT_INT;
    }
    if (k == NodeKind.Float) return HINT_FLOAT;
    if (k == NodeKind.Bool) return HINT_BOOL;
    if (
      k == NodeKind.Str ||
      k == NodeKind.Null ||
      k == NodeKind.ArrayLit ||
      k == NodeKind.RecordLit ||
      k == NodeKind.NewExpr ||
      k == NodeKind.Lambda
    ) {
      return HINT_OTHER;
    }
    if (k == NodeKind.Ident) {
      let b = this.findBinding(bindings, n.namePtr, n.nameLen);
      if (b != null) return b.typeHint;
      return HINT_UNKNOWN;
    }
    if (k == NodeKind.Call) {
      let callee = n.left;
      if (callee != null && callee.kind == NodeKind.Ident) {
        return this.findFnRetHint(callee.namePtr, callee.nameLen);
      }
      return HINT_UNKNOWN;
    }
    if (k == NodeKind.Unary) {
      let op = n.op;
      if (op == TK_BANG) return HINT_BOOL;
      if (op == TK_MINUS || op == TK_PLUS || op == TK_TILDE) {
        return this.inferExprTypeHint(n.left, bindings, depth + 1);
      }
      return HINT_OTHER;
    }
    if (k == NodeKind.Binary) {
      let op = n.op;
      if (isBoolBinaryOp(op)) return HINT_BOOL;
      let lh = this.inferExprTypeHint(n.left, bindings, depth + 1);
      let rh = this.inferExprTypeHint(n.right, bindings, depth + 1);
      if (lh == HINT_FLOAT || rh == HINT_FLOAT) return HINT_FLOAT;
      if (
        lh == HINT_OTHER ||
        rh == HINT_OTHER ||
        lh == HINT_BOOL ||
        rh == HINT_BOOL
      ) {
        return HINT_OTHER;
      }
      if (lh == HINT_I32 && rh == HINT_I32) return HINT_I32;
      if ((lh == HINT_I32 || lh == HINT_INT) && (rh == HINT_I32 || rh == HINT_INT)) {
        return HINT_INT;
      }
      return HINT_UNKNOWN;
    }
    return HINT_UNKNOWN;
  }

  private isKnownBoolExpr(n: AstNode?, bindings: ConstBinding?, depth: i32): bool {
    if (n == null || depth > MAX_OPT_DEPTH) return false;
    let k = n.kind;
    if (k == NodeKind.Bool) return true;
    if (k == NodeKind.Unary && n.op == TK_BANG) return true;
    if (k == NodeKind.Binary && isBoolBinaryOp(n.op)) return true;
    if (k == NodeKind.Ident) {
      let b = this.findBinding(bindings, n.namePtr, n.nameLen);
      if (b != null && b.typeHint == HINT_BOOL) return true;
      return false;
    }
    if (k == NodeKind.Call) {
      let callee = n.left;
      if (callee != null && callee.kind == NodeKind.Ident) {
        return this.findFnRetHint(callee.namePtr, callee.nameLen) == HINT_BOOL;
      }
    }
    return false;
  }

  private isCseAtom(n: AstNode?, bindings: ConstBinding?): bool {
    if (n == null) return false;
    if (isConstI32(n)) return true;
    if (n.kind != NodeKind.Ident || n.namePtr == 0 || n.nameLen <= 0) return false;
    if (this.isMutated(n.namePtr, n.nameLen)) return false;
    let b = this.findBinding(bindings, n.namePtr, n.nameLen);
    if (b == null || b.isLocal == 0) return false;
    if (b.typeHint == HINT_OTHER || b.typeHint == HINT_FLOAT) return false;
    return true;
  }

  private cseAtomMatches(n: AstNode, kind: i32, intVal: i32, ptr: usize, len: i32): bool {
    if (kind == NodeKind.Int) {
      return isConstI32(n) && n.intVal == intVal;
    }
    if (kind == NodeKind.Ident) {
      return (
        n.kind == NodeKind.Ident &&
        n.nameLen == len &&
        bytesSliceEqual(n.namePtr, n.nameLen, ptr, len)
      );
    }
    return false;
  }

  private findCseEntry(head: CseEntry?, n: AstNode): CseEntry? {
    if (n.kind != NodeKind.Binary) return null;
    let ln = n.left;
    let rn = n.right;
    if (ln == null || rn == null) return null;
    let cur = head;
    while (cur != null) {
      if (
        cur.op == n.op &&
        this.cseAtomMatches(ln, cur.lKind, cur.lInt, cur.lPtr, cur.lLen) &&
        this.cseAtomMatches(rn, cur.rKind, cur.rInt, cur.rPtr, cur.rLen)
      ) {
        return cur;
      }
      cur = cur.next;
    }
    return null;
  }

  private invalidateCseIdent(head: CseEntry?, namePtr: usize, nameLen: i32): CseEntry? {
    if (head == null || namePtr == 0 || nameLen <= 0) return head;
    let outHead: CseEntry? = null;
    let outTail: CseEntry? = null;
    let cur: CseEntry? = head;
    while (cur != null) {
      let nxt = cur.next;
      let hit = (
        (cur.varLen == nameLen && bytesSliceEqual(cur.varPtr, cur.varLen, namePtr, nameLen)) ||
        (cur.lKind == NodeKind.Ident && cur.lLen == nameLen && bytesSliceEqual(cur.lPtr, cur.lLen, namePtr, nameLen)) ||
        (cur.rKind == NodeKind.Ident && cur.rLen == nameLen && bytesSliceEqual(cur.rPtr, cur.rLen, namePtr, nameLen))
      );
      if (!hit) {
        cur.next = null;
        if (outHead == null) {
          outHead = cur;
        } else if (outTail != null) {
          outTail.next = cur;
        }
        outTail = cur;
      }
      cur = nxt;
    }
    return outHead;
  }

  private cseSubstLValue(lhs: AstNode?, head: CseEntry?, depth: i32): void {
    if (lhs == null || head == null || depth > MAX_OPT_DEPTH) return;
    let k = lhs.kind;
    if (k == NodeKind.Ident) return;
    if (k == NodeKind.Index) {
      if (lhs.left != null) this.cseSubstLValue(lhs.left, head, depth + 1);
      if (lhs.right != null) this.cseSubstExpr(lhs.right, head, depth + 1);
      return;
    }
    if (k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.Unary) {
      if (lhs.left != null) this.cseSubstLValue(lhs.left, head, depth + 1);
    }
  }

  private cseSubstExpr(expr: AstNode?, head: CseEntry?, depth: i32): void {
    if (expr == null || head == null || depth > MAX_OPT_DEPTH) return;
    let k = expr.kind;
    if (k == NodeKind.Binary) {
      if (expr.left != null) this.cseSubstExpr(expr.left, head, depth + 1);
      if (expr.right != null) this.cseSubstExpr(expr.right, head, depth + 1);
      let entry = this.findCseEntry(head, expr);
      if (entry != null) {
        setIdentInPlace(expr, entry.varPtr, entry.varLen);
      }
      return;
    }
    if (k == NodeKind.Unary) {
      if (expr.op == TK_AMP || expr.op == TK_PLUSPLUS || expr.op == TK_MINUSMINUS) {
        this.cseSubstLValue(expr.left, head, depth + 1);
      } else {
        this.cseSubstExpr(expr.left, head, depth + 1);
      }
      return;
    }
    if (k == NodeKind.Assign) {
      this.cseSubstLValue(expr.left, head, depth + 1);
      this.cseSubstExpr(expr.right, head, depth + 1);
      return;
    }
    if (k == NodeKind.Ternary) {
      this.cseSubstExpr(expr.left, head, depth + 1);
      this.cseSubstExpr(expr.right, head, depth + 1);
      this.cseSubstExpr(expr.extra, head, depth + 1);
      return;
    }
    if (k == NodeKind.Call) {
      let arg = expr.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Prop) {
          this.cseSubstExpr(arg.right, head, depth + 1);
        } else {
          this.cseSubstExpr(arg, head, depth + 1);
        }
        arg = arg.next;
      }
      let callee = expr.left;
      if (callee != null && callee.kind != NodeKind.Ident) {
        this.cseSubstExpr(callee, head, depth + 1);
      }
      return;
    }
    if (
      k == NodeKind.Member ||
      k == NodeKind.OptMember ||
      k == NodeKind.Cast ||
      k == NodeKind.Is ||
      k == NodeKind.Spread ||
      k == NodeKind.PathRec ||
      k == NodeKind.PathInv ||
      k == NodeKind.ExprStmt ||
      k == NodeKind.Return ||
      k == NodeKind.Throw ||
      k == NodeKind.DeleteStmt
    ) {
      this.cseSubstExpr(expr.left, head, depth + 1);
      return;
    }
    if (k == NodeKind.Index || k == NodeKind.Coalesce || k == NodeKind.Range) {
      this.cseSubstExpr(expr.left, head, depth + 1);
      this.cseSubstExpr(expr.right, head, depth + 1);
      return;
    }
    if (k == NodeKind.Slice) {
      this.cseSubstExpr(expr.left, head, depth + 1);
      this.cseSubstExpr(expr.right, head, depth + 1);
      this.cseSubstExpr(expr.extra, head, depth + 1);
      return;
    }
    if (k == NodeKind.ArrayLit || k == NodeKind.RecordLit || k == NodeKind.NewExpr) {
      let c = expr.firstChild;
      while (c != null) {
        if (c.kind == NodeKind.Prop) {
          this.cseSubstExpr(c.right, head, depth + 1);
        } else if (c.kind == NodeKind.Spread) {
          this.cseSubstExpr(c.left, head, depth + 1);
        } else {
          this.cseSubstExpr(c, head, depth + 1);
        }
        c = c.next;
      }
    }
  }

  private updateCseAfterLet(
    letNode: AstNode,
    cseHead: CseEntry?,
    bindings: ConstBinding?,
    hadSideEffect: bool
  ): CseEntry? {
    if (hadSideEffect) return null;
    if (letNode.op != 0) {
      let out = cseHead;
      let pat = letNode.firstChild;
      while (pat != null) {
        if (pat.kind == NodeKind.Ident) {
          out = this.invalidateCseIdent(out, pat.namePtr, pat.nameLen);
        }
        pat = pat.next;
      }
      return out;
    }
    if (letNode.namePtr == 0 || letNode.nameLen <= 0) return cseHead;
    let out = this.invalidateCseIdent(cseHead, letNode.namePtr, letNode.nameLen);
    if (letNode.extra != null) return out;
    if (this.isMutated(letNode.namePtr, letNode.nameLen)) return out;
    let rhs = letNode.right;
    if (rhs == null || rhs.kind != NodeKind.Binary || !isCseOp(rhs.op)) return out;
    let ln = rhs.left;
    let rn = rhs.right;
    if (ln == null || rn == null) return out;
    if (!this.isCseAtom(ln, bindings) || !this.isCseAtom(rn, bindings)) return out;
    if (
      ln.kind == NodeKind.Ident &&
      ln.nameLen == letNode.nameLen &&
      bytesSliceEqual(ln.namePtr, ln.nameLen, letNode.namePtr, letNode.nameLen)
    ) {
      return out;
    }
    if (
      rn.kind == NodeKind.Ident &&
      rn.nameLen == letNode.nameLen &&
      bytesSliceEqual(rn.namePtr, rn.nameLen, letNode.namePtr, letNode.nameLen)
    ) {
      return out;
    }
    let lh = this.inferExprTypeHint(ln, bindings, 0);
    let rh = this.inferExprTypeHint(rn, bindings, 0);
    if (lh == HINT_OTHER || lh == HINT_FLOAT || rh == HINT_OTHER || rh == HINT_FLOAT) {
      return out;
    }
    let isBoolOp = isBoolBinaryOp(rhs.op);
    if (!isBoolOp && (lh == HINT_BOOL || rh == HINT_BOOL)) return out;
    let ty = letNode.typeNode;
    if (ty != null) {
      let okInt = isEligibleIntTypeNode(ty) && !isBoolOp && lh == HINT_I32 && rh == HINT_I32;
      let okBool = isEligibleBoolTypeNode(ty) && isBoolOp;
      if (!okInt && !okBool) return out;
    }
    return CseEntry {
      op: rhs.op,
      lKind: ln.kind,
      lInt: ln.intVal if ln.kind == NodeKind.Int else 0,
      lPtr: ln.namePtr if ln.kind == NodeKind.Ident else 0,
      lLen: ln.nameLen if ln.kind == NodeKind.Ident else 0,
      rKind: rn.kind,
      rInt: rn.intVal if rn.kind == NodeKind.Int else 0,
      rPtr: rn.namePtr if rn.kind == NodeKind.Ident else 0,
      rLen: rn.nameLen if rn.kind == NodeKind.Ident else 0,
      varPtr: letNode.namePtr,
      varLen: letNode.nameLen,
      next: out,
    };
  }

  private optLet(letNode: AstNode, bindings: ConstBinding?, cseHead: CseEntry?, depth: i32): ConstBinding? {
    let rhs = letNode.right;
    if (rhs != null) {
      this.optExpr(rhs, bindings, depth + 1);
      this.cseSubstExpr(rhs, cseHead, 0);
    }
    if (letNode.op != 0) {
      let out = bindings;
      let pat = letNode.firstChild;
      while (pat != null) {
        if (pat.kind == NodeKind.Ident) {
          out = this.pushShadow(out, pat.namePtr, pat.nameLen);
        }
        pat = pat.next;
      }
      return out;
    }
    if (letNode.namePtr == 0 || letNode.nameLen <= 0) return bindings;

    this.addDeclared(letNode.namePtr, letNode.nameLen);
    let out = this.invalidateAliasesOf(bindings, letNode.namePtr, letNode.nameLen);
    let ty = letNode.typeNode;
    let tyHint = inferTypeHintFromTypeNode(ty);
    if (tyHint == HINT_UNKNOWN && rhs != null && !this.isMutated(letNode.namePtr, letNode.nameLen)) {
      tyHint = this.inferExprTypeHint(rhs, bindings, 0);
    }

    let kind = CONST_NONE;
    let val = 0;
    let aliasPtr: usize = 0;
    let aliasLen: i32 = 0;
    if (rhs != null && !this.isMutated(letNode.namePtr, letNode.nameLen)) {
      if (isConstI32(rhs) && isEligibleIntTypeNode(ty)) {
        kind = CONST_INT;
        val = rhs.intVal;
      } else if (rhs.kind == NodeKind.Bool && isEligibleBoolTypeNode(ty)) {
        kind = CONST_BOOL;
        val = 1 if rhs.intVal != 0 else 0;
      } else if (
        rhs.kind == NodeKind.Ident &&
        letNode.extra == null &&
        ty == null &&
        !this.isMutated(rhs.namePtr, rhs.nameLen)
      ) {
        let rb = this.findBinding(bindings, rhs.namePtr, rhs.nameLen);
        if (rb != null && rb.isLocal != 0) {
          kind = CONST_ALIAS;
          aliasPtr = rhs.namePtr;
          aliasLen = rhs.nameLen;
        }
      }
    }
    return ConstBinding {
      ptr: letNode.namePtr,
      len: letNode.nameLen,
      kind: kind,
      intVal: val,
      aliasPtr: aliasPtr,
      aliasLen: aliasLen,
      isLocal: 1,
      typeHint: tyHint,
      next: out,
    };
  }

  private optLValue(lhs: AstNode?, bindings: ConstBinding?, depth: i32): void {
    if (lhs == null || depth > MAX_OPT_DEPTH) return;
    let k = lhs.kind;
    if (k == NodeKind.Ident) return;
    if (k == NodeKind.Index) {
      if (lhs.left != null) this.optLValue(lhs.left, bindings, depth + 1);
      if (lhs.right != null) this.optExpr(lhs.right, bindings, depth + 1);
      return;
    }
    if (k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.Unary) {
      if (lhs.left != null) this.optLValue(lhs.left, bindings, depth + 1);
      return;
    }
    this.optExpr(lhs, bindings, depth + 1);
  }

  private foldUnary(n: AstNode): void {
    let ln = n.left;
    if (ln == null) return;
    let op = n.op;
    if (op == TK_MINUS) {
      if (isConstI32(ln)) {
        let v = ln.intVal;
        if (!isInt32Min(v)) {
          setIntInPlace(n, 0 - v);
        }
      }
      return;
    }
    if (op == TK_TILDE) {
      if (isConstI32(ln)) {
        setIntInPlace(n, ln.intVal ^ (-1));
      }
      return;
    }
    if (op == TK_BANG) {
      if (ln.kind == NodeKind.Bool) {
        setBoolInPlace(n, 1 if ln.intVal == 0 else 0);
      }
    }
  }

  private simplifyUnary(n: AstNode, bindings: ConstBinding?): void {
    let ln = n.left;
    if (ln == null) return;
    if (n.op == TK_MINUS && ln.kind == NodeKind.Unary && ln.op == TK_MINUS && ln.left != null) {
      let inner = ln.left;
      if (
        inner.kind != NodeKind.Bool &&
        inner.kind != NodeKind.Str &&
        inner.kind != NodeKind.Null
      ) {
        let ih = this.inferExprTypeHint(inner, bindings, 0);
        if (ih != HINT_BOOL && ih != HINT_OTHER) {
          replaceNodeInPlacePreserveNext(n, inner);
        }
      }
      return;
    }
    if (n.op == TK_BANG && ln.kind == NodeKind.Unary && ln.op == TK_BANG && ln.left != null) {
      let inner = ln.left;
      if (this.isKnownBoolExpr(inner, bindings, 0)) {
        replaceNodeInPlacePreserveNext(n, inner);
      }
    }
  }

  private foldBinary(n: AstNode): void {
    let ln = n.left;
    let rn = n.right;
    if (ln == null || rn == null) return;
    let op = n.op;
    if (isConstI32(ln) && isConstI32(rn)) {
      let a = ln.intVal;
      let b = rn.intVal;
      if (op == TK_PLUS) { setIntInPlace(n, a + b); return; }
      if (op == TK_MINUS) { setIntInPlace(n, a - b); return; }
      if (op == TK_STAR) { setIntInPlace(n, a * b); return; }
      if (op == TK_SLASH) {
        if (b != 0 && !(isInt32Min(a) && b == -1)) {
          setIntInPlace(n, a / b);
        }
        return;
      }
      if (op == TK_PERCENT) {
        if (b != 0 && !(isInt32Min(a) && b == -1)) {
          setIntInPlace(n, a % b);
        }
        return;
      }
      if (op == TK_AMP) { setIntInPlace(n, a & b); return; }
      if (op == TK_PIPE) { setIntInPlace(n, a | b); return; }
      if (op == TK_CARET) { setIntInPlace(n, a ^ b); return; }
      if (op == TK_SHL) {
        if (b >= 0 && b < 32) {
          setIntInPlace(n, a << b);
        }
        return;
      }
      if (op == TK_SHR) {
        if (b >= 0 && b < 32) {
          setIntInPlace(n, a >> b);
        }
        return;
      }
      if (op == TK_EQEQ) { setBoolInPlace(n, 1 if a == b else 0); return; }
      if (op == TK_NEQ) { setBoolInPlace(n, 1 if a != b else 0); return; }
      if (op == TK_LT) { setBoolInPlace(n, 1 if a < b else 0); return; }
      if (op == TK_LTE) { setBoolInPlace(n, 1 if a <= b else 0); return; }
      if (op == TK_GT) { setBoolInPlace(n, 1 if a > b else 0); return; }
      if (op == TK_GTE) { setBoolInPlace(n, 1 if a >= b else 0); return; }
      return;
    }
    if (ln.kind == NodeKind.Bool && rn.kind == NodeKind.Bool) {
      let ba = ln.intVal != 0;
      let bb = rn.intVal != 0;
      if (op == TK_EQEQ) { setBoolInPlace(n, 1 if ba == bb else 0); return; }
      if (op == TK_NEQ) { setBoolInPlace(n, 1 if ba != bb else 0); return; }
      if (op == TK_ANDAND) { setBoolInPlace(n, 1 if (ba && bb) else 0); return; }
      if (op == TK_OROR) { setBoolInPlace(n, 1 if (ba || bb) else 0); return; }
    }
  }

  private simplifyBinary(n: AstNode, bindings: ConstBinding?): void {
    let ln = n.left;
    let rn = n.right;
    if (ln == null || rn == null) return;
    let op = n.op;

    if (op == TK_ANDAND) {
      if (ln.kind == NodeKind.Bool) {
        if (ln.intVal == 0) {
          setBoolInPlace(n, 0);
          return;
        }
        if (this.isKnownBoolExpr(rn, bindings, 0)) {
          replaceNodeInPlacePreserveNext(n, rn);
          return;
        }
      }
      if (rn.kind == NodeKind.Bool) {
        if (rn.intVal == 0) {
          if (isPureExpr(ln, 0)) {
            setBoolInPlace(n, 0);
          }
          return;
        }
        if (this.isKnownBoolExpr(ln, bindings, 0)) {
          replaceNodeInPlacePreserveNext(n, ln);
          return;
        }
      }
      return;
    }

    if (op == TK_OROR) {
      if (ln.kind == NodeKind.Bool) {
        if (ln.intVal != 0) {
          setBoolInPlace(n, 1);
          return;
        }
        if (this.isKnownBoolExpr(rn, bindings, 0)) {
          replaceNodeInPlacePreserveNext(n, rn);
          return;
        }
      }
      if (rn.kind == NodeKind.Bool) {
        if (rn.intVal != 0) {
          if (isPureExpr(ln, 0)) {
            setBoolInPlace(n, 1);
          }
          return;
        }
        if (this.isKnownBoolExpr(ln, bindings, 0)) {
          replaceNodeInPlacePreserveNext(n, ln);
          return;
        }
      }
      return;
    }

    if (isConstI32(rn)) {
      let v = rn.intVal;
      let lh = this.inferExprTypeHint(ln, bindings, 0);
      let lnScalarNumeric = (
        ln.kind != NodeKind.Bool &&
        ln.kind != NodeKind.Str &&
        ln.kind != NodeKind.Null &&
        ln.kind != NodeKind.Float &&
        lh != HINT_BOOL &&
        lh != HINT_OTHER &&
        lh != HINT_FLOAT
      );
      if (lnScalarNumeric) {
        if (
          (op == TK_PLUS && v == 0) ||
          (op == TK_MINUS && v == 0) ||
          (op == TK_STAR && v == 1) ||
          (op == TK_SLASH && v == 1) ||
          (op == TK_PIPE && v == 0) ||
          (op == TK_CARET && v == 0) ||
          (op == TK_SHL && v == 0) ||
          (op == TK_SHR && v == 0)
        ) {
          replaceNodeInPlacePreserveNext(n, ln);
          return;
        }
        if (
          ((op == TK_STAR && v == 0) || (op == TK_AMP && v == 0)) &&
          isPureExpr(ln, 0) &&
          !(ln.kind == NodeKind.Int && ln.intVal64 != (ln.intVal as i64)) &&
          lh == HINT_I32
        ) {
          setIntInPlace(n, 0);
          return;
        }
      }
    }

    if (isConstI32(ln)) {
      let v = ln.intVal;
      let rh = this.inferExprTypeHint(rn, bindings, 0);
      let rnScalarInt = (
        rn.kind != NodeKind.Bool &&
        rn.kind != NodeKind.Str &&
        rn.kind != NodeKind.Null &&
        rn.kind != NodeKind.Float &&
        !(rn.kind == NodeKind.Int && rn.intVal64 != (rn.intVal as i64)) &&
        rh != HINT_BOOL &&
        rh != HINT_OTHER &&
        rh != HINT_FLOAT &&
        rh != HINT_INT
      );
      if (rnScalarInt) {
        if (
          (op == TK_PLUS && v == 0) ||
          (op == TK_STAR && v == 1) ||
          (op == TK_PIPE && v == 0) ||
          (op == TK_CARET && v == 0)
        ) {
          replaceNodeInPlacePreserveNext(n, rn);
          return;
        }
        if (
          ((op == TK_STAR && v == 0) || (op == TK_AMP && v == 0)) &&
          isPureExpr(rn, 0) &&
          rh == HINT_I32
        ) {
          setIntInPlace(n, 0);
          return;
        }
      }
    }
  }

  private optExpr(expr: AstNode?, bindings: ConstBinding?, depth: i32): void {
    if (expr == null || depth > MAX_OPT_DEPTH) return;
    let n = expr;
    let k = n.kind;

    if (k == NodeKind.Ident) {
      let b = this.findConst(bindings, n.namePtr, n.nameLen);
      if (b != null) {
        if (b.kind == CONST_INT) {
          setIntInPlace(n, b.intVal);
        } else if (b.kind == CONST_BOOL) {
          setBoolInPlace(n, b.intVal);
        } else if (b.kind == CONST_ALIAS) {
          n.namePtr = b.aliasPtr;
          n.nameLen = b.aliasLen;
        }
      }
      return;
    }

    if (k == NodeKind.Unary) {
      if (n.op == TK_AMP) {
        this.optLValue(n.left, bindings, depth + 1);
        return;
      }
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      this.foldUnary(n);
      if (n.kind == NodeKind.Unary) {
        this.simplifyUnary(n, bindings);
      }
      return;
    }

    if (k == NodeKind.Binary) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      if (n.right != null) this.optExpr(n.right, bindings, depth + 1);
      this.foldBinary(n);
      if (n.kind == NodeKind.Binary) {
        this.simplifyBinary(n, bindings);
      }
      return;
    }

    if (k == NodeKind.Assign) {
      this.optLValue(n.left, bindings, depth + 1);
      if (n.right != null) this.optExpr(n.right, bindings, depth + 1);
      return;
    }

    if (k == NodeKind.Ternary) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      let cond = n.left;
      if (cond != null && cond.kind == NodeKind.Bool) {
        let chosen = n.right if cond.intVal != 0 else n.extra;
        if (chosen != null) {
          this.optExpr(chosen, bindings, depth + 1);
          replaceNodeInPlacePreserveNext(n, chosen);
          return;
        }
      }
      if (n.right != null) this.optExpr(n.right, bindings, depth + 1);
      if (n.extra != null) this.optExpr(n.extra, bindings, depth + 1);
      return;
    }

    if (k == NodeKind.Block) {
      this.optBlock(n, bindings, true, depth);
      return;
    }

    if (k == NodeKind.Call) {
      let arg = n.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Prop) {
          if (arg.right != null) this.optExpr(arg.right, bindings, depth + 1);
        } else {
          this.optExpr(arg, bindings, depth + 1);
        }
        arg = arg.next;
      }
      let callee = n.left;
      if (callee != null && callee.kind != NodeKind.Ident) {
        this.optExpr(callee, bindings, depth + 1);
      }
      return;
    }

    if (
      k == NodeKind.Member ||
      k == NodeKind.OptMember ||
      k == NodeKind.Cast ||
      k == NodeKind.Is ||
      k == NodeKind.Spread ||
      k == NodeKind.PathRec ||
      k == NodeKind.PathInv
    ) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      return;
    }

    if (k == NodeKind.Index || k == NodeKind.Coalesce || k == NodeKind.Range) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      if (n.right != null) this.optExpr(n.right, bindings, depth + 1);
      return;
    }

    if (k == NodeKind.Slice) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      if (n.right != null) this.optExpr(n.right, bindings, depth + 1);
      if (n.extra != null) this.optExpr(n.extra, bindings, depth + 1);
      return;
    }

    if (k == NodeKind.ArrayLit || k == NodeKind.RecordLit || k == NodeKind.NewExpr) {
      let c = n.firstChild;
      while (c != null) {
        if (c.kind == NodeKind.Prop) {
          if (c.right != null) this.optExpr(c.right, bindings, depth + 1);
        } else if (c.kind == NodeKind.Spread) {
          if (c.left != null) this.optExpr(c.left, bindings, depth + 1);
        } else {
          this.optExpr(c, bindings, depth + 1);
        }
        c = c.next;
      }
      return;
    }

    if (k == NodeKind.Lambda) {
      let lamBindings = bindings;
      let p = n.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param) {
          lamBindings = this.pushShadow(lamBindings, p.namePtr, p.nameLen);
        }
        p = p.next;
      }
      if (n.right != null) this.optStmt(n.right, lamBindings, depth + 1);
      return;
    }

    if (k == NodeKind.Match) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      let arm = n.firstChild;
      while (arm != null) {
        let armBindings = this.pushPatternShadows(arm.left, bindings, depth + 1);
        if (arm.extra != null) this.optExpr(arm.extra, armBindings, depth + 1);
        if (arm.right != null) this.optExpr(arm.right, armBindings, depth + 1);
        arm = arm.next;
      }
      return;
    }
  }

  private isUnconditionalTerminator(stmt: AstNode?, depth: i32): bool {
    if (stmt == null || depth > MAX_OPT_DEPTH) return false;
    let k = stmt.kind;
    if (
      k == NodeKind.Return ||
      k == NodeKind.Throw ||
      k == NodeKind.Break ||
      k == NodeKind.Continue ||
      k == NodeKind.Jump
    ) {
      return true;
    }
    if (k == NodeKind.Block) {
      let cur = stmt.firstChild;
      while (cur != null) {
        if (cur.kind == NodeKind.Label) return false;
        if (this.isUnconditionalTerminator(cur, depth + 1)) {
          return !hasLabelInChain(cur.next);
        }
        cur = cur.next;
      }
      return false;
    }
    if (k == NodeKind.If && stmt.op == 0 && stmt.right != null && stmt.extra != null) {
      return (
        !hasLabelInNode(stmt.right, 0) &&
        !hasLabelInNode(stmt.extra, 0) &&
        this.isUnconditionalTerminator(stmt.right, depth + 1) &&
        this.isUnconditionalTerminator(stmt.extra, depth + 1)
      );
    }
    return false;
  }

  private pruneUnreachableInBlock(blk: AstNode): void {
    let c = blk.firstChild;
    while (c != null) {
      if (this.isUnconditionalTerminator(c, 0) && !hasLabelInChain(c.next)) {
        c.next = null;
        return;
      }
      c = c.next;
    }
  }

  private optStmtWithCse(
    c: AstNode,
    bindings: ConstBinding?,
    cseHead: CseEntry?,
    depth: i32
  ): CseEntry? {
    let k = c.kind;
    if (k == NodeKind.ExprStmt || k == NodeKind.Return || k == NodeKind.Throw || k == NodeKind.DeleteStmt) {
      if (c.left != null) {
        this.optExpr(c.left, bindings, depth + 1);
        this.cseSubstExpr(c.left, cseHead, 0);
      }
      if (k != NodeKind.ExprStmt || exprHasCallOrAssign(c.left, 0)) {
        return null;
      }
      return cseHead;
    }
    if (k == NodeKind.If) {
      if (c.left != null) {
        this.optExpr(c.left, bindings, depth + 1);
        this.cseSubstExpr(c.left, cseHead, 0);
      }
      let cond = c.left;
      if (c.op == 0 && cond != null && cond.kind == NodeKind.Bool) {
        let taken = c.right if cond.intVal != 0 else c.extra;
        replaceStmtWithBlockPreserveNext(c, taken);
        if (c.firstChild != null) {
          this.optStmt(c, bindings, depth + 1);
        }
        return null;
      }
      if (c.right != null) this.optStmt(c.right, bindings, depth + 1);
      if (c.extra != null) this.optStmt(c.extra, bindings, depth + 1);
      return null;
    }
    this.optStmt(c, bindings, depth + 1);
    return null;
  }

  private optBlock(blk: AstNode, bindings: ConstBinding?, isExpr: bool, depth: i32): void {
    this.pruneUnreachableInBlock(blk);
    let blkBindings = bindings;
    let cseHead: CseEntry? = null;
    let c = blk.firstChild;
    while (c != null) {
      let nxt = c.next;
      let isLastExpr = isExpr && nxt == null;
      if (c.kind == NodeKind.Let) {
        blkBindings = this.optLet(c, blkBindings, cseHead, depth + 1);
        let hadSideEffect = exprHasCallOrAssign(c.right, 0);
        cseHead = this.updateCseAfterLet(c, cseHead, blkBindings, hadSideEffect);
      } else if (isLastExpr) {
        this.optExpr(c, blkBindings, depth + 1);
        this.cseSubstExpr(c, cseHead, 0);
        cseHead = null;
      } else {
        cseHead = this.optStmtWithCse(c, blkBindings, cseHead, depth + 1);
      }
      if (this.isUnconditionalTerminator(c, 0) && !hasLabelInChain(c.next)) {
        c.next = null;
        break;
      }
      c = nxt;
    }
  }

  private optStmt(stmt: AstNode?, bindings: ConstBinding?, depth: i32): void {
    if (stmt == null || depth > MAX_OPT_DEPTH) return;
    let n = stmt;
    let k = n.kind;

    if (k == NodeKind.Block) {
      this.optBlock(n, bindings, false, depth);
      return;
    }

    if (k == NodeKind.Let) {
      this.optLet(n, bindings, null, depth + 1);
      return;
    }

    if (k == NodeKind.ExprStmt || k == NodeKind.Return || k == NodeKind.Throw || k == NodeKind.DeleteStmt) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      return;
    }

    if (k == NodeKind.If) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      let cond = n.left;
      if (n.op == 0 && cond != null && cond.kind == NodeKind.Bool) {
        let taken = n.right if cond.intVal != 0 else n.extra;
        replaceStmtWithBlockPreserveNext(n, taken);
        if (n.firstChild != null) {
          this.optStmt(n, bindings, depth + 1);
        }
        return;
      }
      if (n.right != null) this.optStmt(n.right, bindings, depth + 1);
      if (n.extra != null) this.optStmt(n.extra, bindings, depth + 1);
      return;
    }

    if (k == NodeKind.While) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      let cond = n.left;
      if (cond != null && cond.kind == NodeKind.Bool && cond.intVal == 0) {
        replaceStmtWithBlockPreserveNext(n, null);
        return;
      }
      if (n.right != null) this.optStmt(n.right, bindings, depth + 1);
      return;
    }

    if (k == NodeKind.For) {
      let forBindings = bindings;
      let ex = n.extra;
      if (ex != null) {
        if (ex.kind == NodeKind.Let) {
          forBindings = this.optLet(ex, forBindings, null, depth + 1);
        } else {
          this.optStmt(ex, forBindings, depth + 1);
        }
      }
      if (n.left != null) this.optExpr(n.left, forBindings, depth + 1);
      if (n.right != null) this.optExpr(n.right, forBindings, depth + 1);
      if (n.firstChild != null) this.optStmt(n.firstChild, forBindings, depth + 1);
      return;
    }

    if (k == NodeKind.ForIn) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      let forBindings = this.pushShadow(bindings, n.namePtr, n.nameLen);
      let pat = n.firstChild;
      if (n.op != 0) {
        while (pat != null) {
          if (pat.kind == NodeKind.Ident) {
            forBindings = this.pushShadow(forBindings, pat.namePtr, pat.nameLen);
          }
          pat = pat.next;
        }
      }
      if (n.right != null) this.optStmt(n.right, forBindings, depth + 1);
      return;
    }

    if (k == NodeKind.Try) {
      if (n.left != null) this.optStmt(n.left, bindings, depth + 1);
      if (n.right != null) {
        let catchBindings = this.pushShadow(bindings, n.namePtr, n.nameLen);
        this.optStmt(n.right, catchBindings, depth + 1);
      }
      if (n.extra != null) this.optStmt(n.extra, bindings, depth + 1);
      return;
    }

    if (k == NodeKind.Match) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      let arm = n.firstChild;
      while (arm != null) {
        let armBindings = this.pushPatternShadows(arm.left, bindings, depth + 1);
        if (arm.extra != null) this.optExpr(arm.extra, armBindings, depth + 1);
        if (arm.right != null) this.optStmt(arm.right, armBindings, depth + 1);
        arm = arm.next;
      }
      return;
    }

    if (k == NodeKind.Defer || k == NodeKind.With) {
      if (n.left != null) this.optStmt(n.left, bindings, depth + 1);
      if (n.right != null) this.optStmt(n.right, bindings, depth + 1);
      return;
    }

    if (k == NodeKind.ComptimeIf) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      if (n.right != null) this.optStmt(n.right, bindings, depth + 1);
      if (n.extra != null) this.optStmt(n.extra, bindings, depth + 1);
      return;
    }

    if (k == NodeKind.Jump) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      let c = n.firstChild;
      while (c != null) {
        this.optExpr(c, bindings, depth + 1);
        c = c.next;
      }
      if (n.right != null) this.optStmt(n.right, bindings, depth + 1);
      return;
    }
  }

  private scanReadsNode(node: AstNode?, depth: i32): void {
    if (node == null || depth > MAX_OPT_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.TypeNamed || k == NodeKind.Param) return;
    if (k == NodeKind.Ident) {
      this.addRead(node.namePtr, node.nameLen);
      return;
    }
    if (k == NodeKind.Let) {
      if (node.right != null) this.scanReadsNode(node.right, depth + 1);
      return;
    }
    if (k == NodeKind.ForIn) {
      if (node.left != null) this.scanReadsNode(node.left, depth + 1);
      if (node.right != null) this.scanReadsNode(node.right, depth + 1);
      return;
    }
    if (node.left != null) this.scanReadsNode(node.left, depth + 1);
    if (node.right != null) this.scanReadsNode(node.right, depth + 1);
    if (
      k != NodeKind.Call &&
      k != NodeKind.Member &&
      k != NodeKind.OptMember &&
      k != NodeKind.PathRec &&
      k != NodeKind.PathInv &&
      k != NodeKind.NewExpr &&
      k != NodeKind.DeleteStmt
    ) {
      let ex = node.extra;
      while (ex != null) {
        this.scanReadsNode(ex, depth + 1);
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      this.scanReadsNode(ch, depth + 1);
      ch = ch.next;
    }
  }

  private allIdentsDeclared(n: AstNode?, depth: i32): bool {
    if (n == null || depth > MAX_OPT_DEPTH) return false;
    let k = n.kind;
    if (k == NodeKind.Ident) {
      return this.isDeclared(n.namePtr, n.nameLen);
    }
    if (k == NodeKind.Unary) {
      return this.allIdentsDeclared(n.left, depth + 1);
    }
    if (k == NodeKind.Binary) {
      return this.allIdentsDeclared(n.left, depth + 1) && this.allIdentsDeclared(n.right, depth + 1);
    }
    return true;
  }

  private isDeadLet(c: AstNode): bool {
    if (c.op != 0 || c.extra != null) return false;
    if (c.namePtr == 0 || c.nameLen <= 0) return false;
    if (this.isMutated(c.namePtr, c.nameLen)) return false;
    if (this.isRead(c.namePtr, c.nameLen)) return false;
    let rhs = c.right;
    if (rhs == null) return false;
    if (!isPureExpr(rhs, 0)) return false;
    if (!this.allIdentsDeclared(rhs, 0)) return false;
    if (rhs.kind == NodeKind.Binary && this.inferExprTypeHint(rhs, null, 0) == HINT_OTHER) {
      return false;
    }
    if (rhs.kind == NodeKind.Unary && rhs.op != TK_BANG) {
      let lh = this.inferExprTypeHint(rhs.left, null, 0);
      if (lh == HINT_BOOL || lh == HINT_OTHER) return false;
    }
    let ty = c.typeNode;
    if (ty == null) return true;
    if (isEligibleIntTypeNode(ty) && isConstI32(rhs)) return true;
    if (isEligibleBoolTypeNode(ty) && rhs.kind == NodeKind.Bool) return true;
    return false;
  }

  private eliminateDeadLets(node: AstNode?, depth: i32): bool {
    if (node == null || depth > MAX_OPT_DEPTH) return false;
    let changed = false;
    let k = node.kind;
    if (k == NodeKind.Block) {
      let prev: AstNode? = null;
      let c = node.firstChild;
      while (c != null) {
        let nxt = c.next;
        if (c.kind == NodeKind.Let && this.isDeadLet(c)) {
          if (prev == null) {
            node.firstChild = nxt;
          } else {
            prev.next = nxt;
          }
          changed = true;
        } else {
          if (this.eliminateDeadLets(c, depth + 1)) {
            changed = true;
          }
          prev = c;
        }
        c = nxt;
      }
      return changed;
    }
    if (node.left != null && this.eliminateDeadLets(node.left, depth + 1)) changed = true;
    if (node.right != null && this.eliminateDeadLets(node.right, depth + 1)) changed = true;
    if (
      k != NodeKind.Call &&
      k != NodeKind.Member &&
      k != NodeKind.OptMember &&
      k != NodeKind.PathRec &&
      k != NodeKind.PathInv &&
      k != NodeKind.NewExpr &&
      k != NodeKind.DeleteStmt
    ) {
      let ex = node.extra;
      while (ex != null) {
        if (this.eliminateDeadLets(ex, depth + 1)) changed = true;
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      if (this.eliminateDeadLets(ch, depth + 1)) changed = true;
      ch = ch.next;
    }
    return changed;
  }

  private collectLoopTargetMutated(target: AstNode?, head: ReadIdent?): ReadIdent? {
    let cur = target;
    let steps = 0;
    while (cur != null && steps < 64) {
      if (cur.kind == NodeKind.Ident) {
        return this.addIdentUnique(head, cur.namePtr, cur.nameLen);
      }
      if (
        cur.kind == NodeKind.Member ||
        cur.kind == NodeKind.OptMember ||
        cur.kind == NodeKind.Index ||
        (cur.kind == NodeKind.Unary && cur.op == TK_STAR)
      ) {
        cur = cur.left;
        steps += 1;
      } else {
        return head;
      }
    }
    return head;
  }

  private collectPatternIdents(pat: AstNode?, head: ReadIdent?, depth: i32): ReadIdent? {
    if (pat == null || depth > MAX_OPT_DEPTH) return head;
    let out = head;
    if (pat.kind == NodeKind.Ident) {
      out = this.addIdentUnique(out, pat.namePtr, pat.nameLen);
    }
    if (pat.left != null) out = this.collectPatternIdents(pat.left, out, depth + 1);
    if (pat.right != null) out = this.collectPatternIdents(pat.right, out, depth + 1);
    let ch = pat.firstChild;
    while (ch != null) {
      out = this.collectPatternIdents(ch, out, depth + 1);
      ch = ch.next;
    }
    return out;
  }

  private scanLoopMutated(node: AstNode?, head: ReadIdent?, depth: i32): ReadIdent? {
    if (node == null || depth > MAX_OPT_DEPTH) return head;
    let out = head;
    let k = node.kind;
    if (k == NodeKind.TypeNamed) return out;
    if (k == NodeKind.Assign) {
      out = this.collectLoopTargetMutated(node.left, out);
    } else if (k == NodeKind.Unary) {
      if (node.op == TK_AMP || node.op == TK_PLUSPLUS || node.op == TK_MINUSMINUS) {
        out = this.collectLoopTargetMutated(node.left, out);
      }
    } else if (k == NodeKind.Let) {
      if (node.op != 0) {
        let pat = node.firstChild;
        while (pat != null) {
          if (pat.kind == NodeKind.Ident) {
            out = this.addIdentUnique(out, pat.namePtr, pat.nameLen);
          }
          pat = pat.next;
        }
      } else {
        out = this.addIdentUnique(out, node.namePtr, node.nameLen);
      }
    } else if (k == NodeKind.ForIn) {
      out = this.addIdentUnique(out, node.namePtr, node.nameLen);
      if (node.op != 0) {
        let pat = node.firstChild;
        while (pat != null) {
          if (pat.kind == NodeKind.Ident) {
            out = this.addIdentUnique(out, pat.namePtr, pat.nameLen);
          }
          pat = pat.next;
        }
      }
    } else if (k == NodeKind.Try) {
      if (node.right != null) {
        out = this.addIdentUnique(out, node.namePtr, node.nameLen);
      }
    } else if (k == NodeKind.Match) {
      let arm = node.firstChild;
      while (arm != null) {
        out = this.collectPatternIdents(arm.left, out, depth + 1);
        arm = arm.next;
      }
    } else if (k == NodeKind.Lambda) {
      let p = node.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param) {
          out = this.addIdentUnique(out, p.namePtr, p.nameLen);
        }
        p = p.next;
      }
    }
    if (node.left != null) out = this.scanLoopMutated(node.left, out, depth + 1);
    if (node.right != null) out = this.scanLoopMutated(node.right, out, depth + 1);
    if (
      k != NodeKind.Call &&
      k != NodeKind.Member &&
      k != NodeKind.OptMember &&
      k != NodeKind.PathRec &&
      k != NodeKind.PathInv &&
      k != NodeKind.NewExpr &&
      k != NodeKind.DeleteStmt
    ) {
      let ex = node.extra;
      while (ex != null) {
        out = this.scanLoopMutated(ex, out, depth + 1);
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      out = this.scanLoopMutated(ch, out, depth + 1);
      ch = ch.next;
    }
    return out;
  }

  private exprReadsAnyInList(
    n: AstNode?,
    list: ReadIdent?,
    hoisted: ReadIdent?,
    depth: i32
  ): bool {
    if (n == null || depth > MAX_OPT_DEPTH) return true;
    let k = n.kind;
    if (k == NodeKind.Ident) {
      if (this.hasIdentInList(hoisted, n.namePtr, n.nameLen)) return false;
      return this.hasIdentInList(list, n.namePtr, n.nameLen);
    }
    if (k == NodeKind.Unary) {
      return this.exprReadsAnyInList(n.left, list, hoisted, depth + 1);
    }
    if (k == NodeKind.Binary) {
      return (
        this.exprReadsAnyInList(n.left, list, hoisted, depth + 1) ||
        this.exprReadsAnyInList(n.right, list, hoisted, depth + 1)
      );
    }
    return false;
  }

  private countPatternNameDecls(pat: AstNode?, namePtr: usize, nameLen: i32, depth: i32): i32 {
    if (pat == null || depth > MAX_OPT_DEPTH) return 0;
    let cnt = 0;
    if (pat.kind == NodeKind.Ident) {
      if (pat.nameLen == nameLen && bytesSliceEqual(pat.namePtr, pat.nameLen, namePtr, nameLen)) {
        cnt += 1;
      }
    }
    if (pat.left != null) cnt += this.countPatternNameDecls(pat.left, namePtr, nameLen, depth + 1);
    if (pat.right != null) cnt += this.countPatternNameDecls(pat.right, namePtr, nameLen, depth + 1);
    let ch = pat.firstChild;
    while (ch != null) {
      cnt += this.countPatternNameDecls(ch, namePtr, nameLen, depth + 1);
      ch = ch.next;
    }
    return cnt;
  }

  private countNameDeclsInAst(node: AstNode?, namePtr: usize, nameLen: i32, depth: i32): i32 {
    if (node == null || depth > MAX_OPT_DEPTH) return 0;
    let k = node.kind;
    if (k == NodeKind.TypeNamed) return 0;
    let cnt = 0;
    if (k == NodeKind.Let) {
      if (node.op != 0) {
        let pat = node.firstChild;
        while (pat != null) {
          if (pat.kind == NodeKind.Ident && pat.nameLen == nameLen && bytesSliceEqual(pat.namePtr, pat.nameLen, namePtr, nameLen)) {
            cnt += 1;
          }
          pat = pat.next;
        }
      } else if (node.nameLen == nameLen && bytesSliceEqual(node.namePtr, node.nameLen, namePtr, nameLen)) {
        cnt += 1;
      }
    } else if (k == NodeKind.ForIn) {
      if (node.nameLen == nameLen && bytesSliceEqual(node.namePtr, node.nameLen, namePtr, nameLen)) {
        cnt += 1;
      }
      if (node.op != 0) {
        let pat = node.firstChild;
        while (pat != null) {
          if (pat.kind == NodeKind.Ident && pat.nameLen == nameLen && bytesSliceEqual(pat.namePtr, pat.nameLen, namePtr, nameLen)) {
            cnt += 1;
          }
          pat = pat.next;
        }
      }
    } else if (k == NodeKind.Try) {
      if (node.right != null && node.nameLen == nameLen && bytesSliceEqual(node.namePtr, node.nameLen, namePtr, nameLen)) {
        cnt += 1;
      }
    } else if (k == NodeKind.Match) {
      let arm = node.firstChild;
      while (arm != null) {
        cnt += this.countPatternNameDecls(arm.left, namePtr, nameLen, depth + 1);
        arm = arm.next;
      }
    } else if (k == NodeKind.Lambda) {
      let p = node.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param && p.nameLen == nameLen && bytesSliceEqual(p.namePtr, p.nameLen, namePtr, nameLen)) {
          cnt += 1;
        }
        p = p.next;
      }
    }
    if (node.left != null) cnt += this.countNameDeclsInAst(node.left, namePtr, nameLen, depth + 1);
    if (node.right != null) cnt += this.countNameDeclsInAst(node.right, namePtr, nameLen, depth + 1);
    if (
      k != NodeKind.Call &&
      k != NodeKind.Member &&
      k != NodeKind.OptMember &&
      k != NodeKind.PathRec &&
      k != NodeKind.PathInv &&
      k != NodeKind.NewExpr &&
      k != NodeKind.DeleteStmt
    ) {
      let ex = node.extra;
      while (ex != null) {
        cnt += this.countNameDeclsInAst(ex, namePtr, nameLen, depth + 1);
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      cnt += this.countNameDeclsInAst(ch, namePtr, nameLen, depth + 1);
      ch = ch.next;
    }
    return cnt;
  }

  private canHoistLoopLet(
    lc: AstNode,
    loopMutatedHead: ReadIdent?,
    hoistedHead: ReadIdent?,
    loopHasCall: bool
  ): bool {
    if (lc.op != 0 || lc.extra != null) return false;
    if (lc.namePtr == 0 || lc.nameLen <= 0) return false;
    if (this.isMutated(lc.namePtr, lc.nameLen)) return false;
    let rhs = lc.right;
    if (rhs == null || !isPureExpr(rhs, 0)) return false;
    if (!this.allIdentsDeclared(rhs, 0)) return false;
    if (rhs.kind == NodeKind.Binary && this.inferExprTypeHint(rhs, null, 0) == HINT_OTHER) {
      return false;
    }
    if (rhs.kind == NodeKind.Unary && rhs.op != TK_BANG) {
      let lh = this.inferExprTypeHint(rhs.left, null, 0);
      if (lh == HINT_BOOL || lh == HINT_OTHER) return false;
    }
    if (this.exprReadsAnyInList(rhs, loopMutatedHead, hoistedHead, 0)) return false;
    if (loopHasCall && this.exprReadsAnyInList(rhs, this.globalDeclHead, null, 0)) return false;
    if (this.hasIdentInList(this.topDeclHead, lc.namePtr, lc.nameLen)) return false;
    if (this.hasIdentInList(this.paramHead, lc.namePtr, lc.nameLen)) return false;
    if (this.countNameDeclsInAst(this.curFnBody, lc.namePtr, lc.nameLen, 0) != 1) return false;
    return true;
  }

  private hoistLoopInvariants(node: AstNode?, depth: i32): void {
    if (node == null || depth > MAX_OPT_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.TypeNamed || k == NodeKind.Param) return;
    if (k == NodeKind.Block) {
      let ch = node.firstChild;
      while (ch != null) {
        this.hoistLoopInvariants(ch, depth + 1);
        ch = ch.next;
      }
      let prev: AstNode? = null;
      let c = node.firstChild;
      while (c != null) {
        let nxt = c.next;
        if (c.kind == NodeKind.While || c.kind == NodeKind.For) {
          let loopBody = c.right if c.kind == NodeKind.While else c.firstChild;
          if (loopBody != null && loopBody.kind == NodeKind.Block && loopBody.firstChild != null) {
            let loopMutatedHead: ReadIdent? = null;
            if (c.kind == NodeKind.While) {
              loopMutatedHead = this.scanLoopMutated(c.left, loopMutatedHead, 0);
              loopMutatedHead = this.scanLoopMutated(c.right, loopMutatedHead, 0);
            } else {
              loopMutatedHead = this.scanLoopMutated(c.extra, loopMutatedHead, 0);
              loopMutatedHead = this.scanLoopMutated(c.left, loopMutatedHead, 0);
              loopMutatedHead = this.scanLoopMutated(c.right, loopMutatedHead, 0);
              loopMutatedHead = this.scanLoopMutated(c.firstChild, loopMutatedHead, 0);
            }
            let loopHasCall = nodeHasCall(c, 0);
            let hoistedHead: ReadIdent? = null;
            let prevLc: AstNode? = null;
            let lc: AstNode? = loopBody.firstChild;
            while (lc != null) {
              if (lc.kind != NodeKind.Let || lc.op != 0 || lc.extra != null || lc.right == null || !isPureExpr(lc.right, 0)) {
                break;
              }
              let nextLc = lc.next;
              if (this.canHoistLoopLet(lc, loopMutatedHead, hoistedHead, loopHasCall)) {
                if (prevLc == null) {
                  loopBody.firstChild = nextLc;
                } else {
                  prevLc.next = nextLc;
                }
                lc.next = c;
                if (prev == null) {
                  node.firstChild = lc;
                } else {
                  prev.next = lc;
                }
                prev = lc;
                hoistedHead = this.addIdentUnique(hoistedHead, lc.namePtr, lc.nameLen);
                lc = nextLc;
              } else {
                prevLc = lc;
                lc = nextLc;
              }
            }
          }
        }
        prev = c;
        c = nxt;
      }
      return;
    }
    if (node.left != null) this.hoistLoopInvariants(node.left, depth + 1);
    if (node.right != null) this.hoistLoopInvariants(node.right, depth + 1);
    if (
      k != NodeKind.Call &&
      k != NodeKind.Member &&
      k != NodeKind.OptMember &&
      k != NodeKind.PathRec &&
      k != NodeKind.PathInv &&
      k != NodeKind.NewExpr &&
      k != NodeKind.DeleteStmt
    ) {
      let ex = node.extra;
      while (ex != null) {
        this.hoistLoopInvariants(ex, depth + 1);
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      this.hoistLoopInvariants(ch, depth + 1);
      ch = ch.next;
    }
  }

  private collectTopLevel(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let k = d.kind;
      if (d.namePtr != 0 && d.nameLen > 0) {
        this.addTopDecl(d.namePtr, d.nameLen);
      }
      if (k == NodeKind.GlobalLet && d.namePtr != 0 && d.nameLen > 0) {
        this.addGlobalDecl(d.namePtr, d.nameLen);
        let gHint = inferTypeHintFromTypeNode(d.typeNode);
        if (gHint == HINT_UNKNOWN && d.right != null) {
          gHint = this.inferExprTypeHint(d.right, null, 0);
        }
        this.globalTypeBindings = ConstBinding {
          ptr: d.namePtr,
          len: d.nameLen,
          kind: CONST_NONE,
          intVal: 0,
          aliasPtr: 0,
          aliasLen: 0,
          isLocal: 0,
          typeHint: gHint,
          next: this.globalTypeBindings,
        };
      } else if (k == NodeKind.Fn && d.namePtr != 0 && d.nameLen > 0) {
        let rHint = inferTypeHintFromTypeNode(d.extra);
        this.fnRetHints = FnRetHint {
          ptr: d.namePtr,
          len: d.nameLen,
          hint: rHint,
          next: this.fnRetHints,
        };
      }
      cur = d.next;
    }
  }

  public run(): void {
    this.collectTopLevel();
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (
        d.kind == NodeKind.Fn &&
        d.right != null &&
        (d.op & DECL_FLAG_DECLARE) == 0 &&
        (d.op & 4) == 0 &&
        (d.op & DECL_FLAG_SSA) == 0
      ) {
        this.mutatedHead = null;
        this.declaredHead = this.topDeclHead;
        this.paramHead = null;
        this.curFnBody = d.right;
        let fnBindings = this.globalTypeBindings;
        let p = d.firstChild;
        while (p != null) {
          if (p.kind == NodeKind.Param && p.namePtr != 0 && p.nameLen > 0) {
            this.addDeclared(p.namePtr, p.nameLen);
            this.addParam(p.namePtr, p.nameLen);
            fnBindings = ConstBinding {
              ptr: p.namePtr,
              len: p.nameLen,
              kind: CONST_NONE,
              intVal: 0,
              aliasPtr: 0,
              aliasLen: 0,
              isLocal: 1,
              typeHint: inferTypeHintFromTypeNode(p.typeNode),
              next: fnBindings,
            };
          }
          p = p.next;
        }
        this.scanMutatedNode(d.right, 0);
        this.optStmt(d.right, fnBindings, 0);
        this.hoistLoopInvariants(d.right, 0);
        let pass = 0;
        while (pass < 32) {
          this.readHead = null;
          this.scanReadsNode(d.right, 0);
          if (!this.eliminateDeadLets(d.right, 0)) break;
          pass += 1;
        }
      }
      cur = d.next;
    }
  }
}

export function optimizeProgram(prog: AstNode): void {
  let pass = new OptPass(prog);
  pass.run();
}
