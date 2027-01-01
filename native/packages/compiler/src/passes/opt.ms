// SPDX-License-Identifier: AGPL-3.0-or-later
// Intra-procedural constant propagation, copy propagation, algebraic simplification,
// dead-branch elimination, and unused-local elimination.
//
// Runs after `inlineAnnotatedFunctions` / `checkProgramPreOpt` (note: `emitLean()` runs
// BEFORE `optimizeProgram()` in `main.ms`), and before `verifyAfterOpt`,
// `pruneUnusedExterns`, `verifyPostOptProgram`, `checkProgram`, and `lowerHirToMir`:
//   - Pass A scans each eligible function body for mutated or address-taken identifiers.
//   - Pass B tracks lexically-scoped immutable `i32`/`bool` `Let` bindings, local aliases,
//     and local pure binary CSE entries, folds constant `Unary`/`Binary` expressions,
//     applies safe algebraic identities, eliminates `If(true/false)`, `While(false)`, and
//     `Ternary(true/false)` branches, prunes unreachable post-terminator statements, and
//     hoists pure loop-invariant `Let` bindings out of `While`/`For` loops.
//   - Pass C scans remaining identifier reads and removes unused pure `Let` bindings.
//
// HIR-vs-MIR Overlap Audit (vs `passes/mir-opt/`):
//   Required / uniquely consumed before `checkProgram()` / `lowerHirToMir()`:
//     - `evalConstGlobals` + `tryFoldConstArrayIndex`: folds `GlobalLet` scalar constants
//       and constant global array literal indexing (`arr[const]`); `mir-sccp` is intra-procedural
//       and does not fold HIR global array literals.
//     - `elideLoopBoundsChecks`: marks proven in-bounds `NodeKind.Index.op = 4`, directly
//       consumed by `check/exprs.ms:checkExprIndex` to suppress bounds checks; `passes/mir-opt/`
//       has no standalone BCE pass.
//     - `If(true/false)` / `While(false)` folding & `pruneUnreachableInBlock`: trims dead
//       calls and unreachable statements prior to `pruneUnusedExterns()`, `verifyPostOptProgram()`,
//       and `checkProgram()`.
//   Overlapping with `passes/mir-opt/` (kept for unoptimized MIR quality, `--verify-opt`,
//   and feeding `Index.op = 4` / `pruneUnusedExterns()`):
//     - Local constant/copy propagation, algebraic simplification, dead branch folding ->
//       `mir-sccp.ms`, `mir-egraph.ms`.
//     - Local pure binary CSE -> `mir-gvn.ms`.
//     - Loop-invariant `Let` & `.len`/field hoisting (`hoistLoopInvariants`) -> `mir-licm.ms`.
//     - Unused pure `Let` elimination (`eliminateDeadLets`) -> `mir-dce.ms`, `mir-mem2reg.ms`.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  DECL_FLAG_DECLARE,
  DECL_FLAG_SSA,
  makeIdent,
  makeLet,
  makeMember,
  NodeKind,
} from "../ir/ast";
import { TY_F32, TY_U32, TY_U64, TY_USIZE } from "../ir/types";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_EQ,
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
  TK_PLUSEQ,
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
const CONST_FLOAT: i32 = 4;

const HINT_UNKNOWN: i32 = 0;
const HINT_I32: i32 = 1;
const HINT_INT: i32 = 2;
const HINT_FLOAT: i32 = 3;
const HINT_BOOL: i32 = 4;
const HINT_OTHER: i32 = 5;
const HINT_I64: i32 = 6;
const HINT_F32: i32 = 7;
const BCE_MAX_CONST_OFF: i32 = 65536;

function isFiniteF64(v: f64): bool {
  return v == v && (v - v) == 0.0;
}

function isSafeScalarCopyHint(h: i32): bool {
  return (
    h == HINT_I32 ||
    h == HINT_I64 ||
    h == HINT_BOOL ||
    h == HINT_FLOAT ||
    h == HINT_F32
  );
}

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
  floatVal: f64;
  aliasPtr: usize;
  aliasLen: i32;
  isLocal: i32;
  typeHint: i32;
  next: ConstBinding?;
}

class ConstArrayBinding {
  ptr: usize;
  len: i32;
  arrNode: AstNode;
  elemCount: i32;
  allowFloat: i32;
  next: ConstArrayBinding?;
}

class LicmFieldEntry {
  basePtr: usize;
  baseLen: i32;
  fieldPtr: usize;
  fieldLen: i32;
  tempPtr: usize;
  tempLen: i32;
  next: LicmFieldEntry?;
}

class CseEntry {
  op: i32;
  lKind: i32;
  lInt: i32;
  lInt64: i64;
  lPtr: usize;
  lLen: i32;
  rKind: i32;
  rInt: i32;
  rInt64: i64;
  rPtr: usize;
  rLen: i32;
  resHint: i32;
  varPtr: usize;
  varLen: i32;
  next: CseEntry?;
}

class LenAlias {
  aliasPtr: usize;
  aliasLen: i32;
  boundBase: AstNode;
  next: LenAlias?;
}

class BceBound {
  boundBase: AstNode;
  maxOff: i32;
  aliasPtr: usize;
  aliasLen: i32;
  next: BceBound?;
}

function optNewMutated(ptr: usize, len: i32, next: MutatedIdent?): MutatedIdent {
  unsafe { let n = scratchAlloc(sizeof(MutatedIdent)) as MutatedIdent;
  n.ptr = ptr;
  n.len = len;
  n.next = next;
  return n; }
}

function optNewRead(ptr: usize, len: i32, next: ReadIdent?): ReadIdent {
  unsafe { let n = scratchAlloc(sizeof(ReadIdent)) as ReadIdent;
  n.ptr = ptr;
  n.len = len;
  n.next = next;
  return n; }
}

function optNewFnRetHint(ptr: usize, len: i32, hint: i32, next: FnRetHint?): FnRetHint {
  unsafe { let n = scratchAlloc(sizeof(FnRetHint)) as FnRetHint;
  n.ptr = ptr;
  n.len = len;
  n.hint = hint;
  n.next = next;
  return n; }
}

function optNewConstBinding(
  ptr: usize,
  len: i32,
  kind: i32,
  intVal: i32,
  floatVal: f64,
  aliasPtr: usize,
  aliasLen: i32,
  isLocal: i32,
  typeHint: i32,
  next: ConstBinding?
): ConstBinding {
  unsafe { let n = scratchAlloc(sizeof(ConstBinding)) as ConstBinding;
  n.ptr = ptr;
  n.len = len;
  n.kind = kind;
  n.intVal = intVal;
  n.floatVal = floatVal;
  n.aliasPtr = aliasPtr;
  n.aliasLen = aliasLen;
  n.isLocal = isLocal;
  n.typeHint = typeHint;
  n.next = next;
  return n; }
}

function optNewConstArrayBinding(
  ptr: usize,
  len: i32,
  arrNode: AstNode,
  elemCount: i32,
  allowFloat: i32,
  next: ConstArrayBinding?
): ConstArrayBinding {
  unsafe { let n = scratchAlloc(sizeof(ConstArrayBinding)) as ConstArrayBinding;
  n.ptr = ptr;
  n.len = len;
  n.arrNode = arrNode;
  n.elemCount = elemCount;
  n.allowFloat = allowFloat;
  n.next = next;
  return n; }
}

function optNewLicmEntry(
  basePtr: usize,
  baseLen: i32,
  fieldPtr: usize,
  fieldLen: i32,
  tempPtr: usize,
  tempLen: i32,
  next: LicmFieldEntry?
): LicmFieldEntry {
  unsafe { let n = scratchAlloc(sizeof(LicmFieldEntry)) as LicmFieldEntry;
  n.basePtr = basePtr;
  n.baseLen = baseLen;
  n.fieldPtr = fieldPtr;
  n.fieldLen = fieldLen;
  n.tempPtr = tempPtr;
  n.tempLen = tempLen;
  n.next = next;
  return n; }
}

function optNewCseEntry(
  op: i32,
  lKind: i32,
  lInt: i32,
  lInt64: i64,
  lPtr: usize,
  lLen: i32,
  rKind: i32,
  rInt: i32,
  rInt64: i64,
  rPtr: usize,
  rLen: i32,
  resHint: i32,
  varPtr: usize,
  varLen: i32,
  next: CseEntry?
): CseEntry {
  unsafe { let n = scratchAlloc(sizeof(CseEntry)) as CseEntry;
  n.op = op;
  n.lKind = lKind;
  n.lInt = lInt;
  n.lInt64 = lInt64;
  n.lPtr = lPtr;
  n.lLen = lLen;
  n.rKind = rKind;
  n.rInt = rInt;
  n.rInt64 = rInt64;
  n.rPtr = rPtr;
  n.rLen = rLen;
  n.resHint = resHint;
  n.varPtr = varPtr;
  n.varLen = varLen;
  n.next = next;
  return n; }
}

function optNewLenAlias(aliasPtr: usize, aliasLen: i32, boundBase: AstNode, next: LenAlias?): LenAlias {
  unsafe { let n = scratchAlloc(sizeof(LenAlias)) as LenAlias;
  n.aliasPtr = aliasPtr;
  n.aliasLen = aliasLen;
  n.boundBase = boundBase;
  n.next = next;
  return n; }
}

function optNewBceBound(boundBase: AstNode, maxOff: i32, aliasPtr: usize, aliasLen: i32, next: BceBound?): BceBound {
  unsafe { let n = scratchAlloc(sizeof(BceBound)) as BceBound;
  n.boundBase = boundBase;
  n.maxOff = maxOff;
  n.aliasPtr = aliasPtr;
  n.aliasLen = aliasLen;
  n.next = next;
  return n; }
}

function isCommutativeCseOp(op: i32): bool {
  return (
    op == TK_PLUS ||
    op == TK_STAR ||
    op == TK_AMP ||
    op == TK_PIPE ||
    op == TK_CARET ||
    op == TK_EQEQ ||
    op == TK_NEQ
  );
}

function flipCmpOp(op: i32): i32 {
  switch (op) {
    case TK_LT: { return TK_GT; }
    case TK_LTE: { return TK_GTE; }
    case TK_GT: { return TK_LT; }
    case TK_GTE: { return TK_LTE; }
    default: { return 0; }
  }
}

function isPureGvnIntHint(h: i32): bool {
  return h == HINT_I32 || h == HINT_I64;
}

function isPureGvnHint(h: i32): bool {
  return h == HINT_I32 || h == HINT_I64 || h == HINT_BOOL;
}

function isEligibleI64TypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (ty.op != 0 || ty.firstChild != null || ty.right != null) return false;
  return ty.hasName(String.fromCString("i64" as usize));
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
    k == NodeKind.InlineAsm ||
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

function isConstI32OrU32(n: AstNode?): bool {
  if (n == null || n.kind != NodeKind.Int) return false;
  if (n.intVal64 == (n.intVal as i64)) return true;
  return n.intVal64 >= (0 as i64) && n.intVal64 <= (4294967295 as i64);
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

function isSimpleNamedType(ty: AstNode?, expected: String): bool {
  if (ty == null) return true;
  if (ty.kind != NodeKind.TypeNamed) return false;
  if (ty.op != 0 || ty.firstChild != null || ty.right != null) return false;
  return ty.hasName(expected);
}

function isEligibleIntTypeNode(ty: AstNode?): bool {
  return isSimpleNamedType(ty, String.fromCString("i32" as usize));
}

function isEligibleBoolTypeNode(ty: AstNode?): bool {
  return isSimpleNamedType(ty, String.fromCString("bool" as usize));
}

function isEligibleFloat64TypeNode(ty: AstNode?): bool {
  return isSimpleNamedType(ty, String.fromCString("f64" as usize));
}

function isTypeNodeNullableOrPtr(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  return (
    ty.hasName(String.fromCString("opt" as usize)) ||
    ty.hasName(String.fromCString("ptr" as usize)) ||
    ty.hasName(String.fromCString("__union" as usize))
  );
}

function isTypeNodeSliceOrArray(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  return (
    ty.hasName(String.fromCString("Slice" as usize)) ||
    ty.hasName(String.fromCString("__array" as usize))
  );
}

function inferTypeHintFromTypeNode(ty: AstNode?): i32 {
  if (ty == null) return HINT_UNKNOWN;
  if (ty.kind != NodeKind.TypeNamed || ty.op != 0 || ty.firstChild != null || ty.right != null) {
    return HINT_OTHER;
  }
  if (ty.hasName(String.fromCString("i32" as usize))) return HINT_I32;
  if (ty.hasName(String.fromCString("i64" as usize))) return HINT_I64;
  if (
    ty.hasName(String.fromCString("u32" as usize)) ||
    ty.hasName(String.fromCString("u64" as usize)) ||
    ty.hasName(String.fromCString("u8" as usize)) ||
    ty.hasName(String.fromCString("i8" as usize)) ||
    ty.hasName(String.fromCString("i16" as usize)) ||
    ty.hasName(String.fromCString("u16" as usize)) ||
    ty.hasName(String.fromCString("isize" as usize)) ||
    ty.hasName(String.fromCString("usize" as usize))
  ) {
    return HINT_INT;
  }
  if (ty.hasName(String.fromCString("f64" as usize))) return HINT_FLOAT;
  if (ty.hasName(String.fromCString("f32" as usize))) return HINT_F32;
  if (ty.hasName(String.fromCString("bool" as usize))) return HINT_BOOL;
  return HINT_OTHER;
}

function isConstInt32TypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed || ty.op != 0 || ty.firstChild != null || ty.right != null) {
    return false;
  }
  return (
    ty.hasName(String.fromCString("isize" as usize)) ||
    ty.hasName(String.fromCString("usize" as usize)) ||
    ty.hasName(String.fromCString("u32" as usize))
  );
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

function setFloatInPlace(n: AstNode, val: f64): void {
  n.kind = NodeKind.Float;
  n.op = 0;
  n.intVal = 0;
  n.setFloatVal(val);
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
  dst.intVal64 = src.intVal64;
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
  dst.endSpan = src.endSpan;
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
      stmt.op = taken.op;
      stmt.firstChild = taken.firstChild;
    } else {
      taken.next = null;
      stmt.firstChild = taken;
    }
  }
}

const OPT_TOP_BUCKETS: i32 = 4096;
const OPT_TOP_MASK: i32 = 4095;
const OPT_FN_BUCKETS: i32 = 4096;
const OPT_FN_MASK: i32 = 4095;
const OPT_SMALL_BUCKETS: i32 = 1024;
const OPT_SMALL_MASK: i32 = 1023;
const OPT_LOCAL_BUCKETS: i32 = 64;
const OPT_LOCAL_MASK: i32 = 63;

function fnv1aOpt(ptr: usize, len: i32): u32 {
  unsafe {
    let b = ptr as u8*;
    let h: u32 = 2166136261 as u32;
    let i = 0;
    while (i < len) {
      h = (h ^ (b[i] as u32)) * (16777619 as u32);
      i += 1;
    }
    return h;
  }
}

function optAllocZeroBuckets(count: i32): usize {
  let buf = scratchAlloc((count * 8) as usize);
  unsafe {
    let bp = buf as usize*;
    let i = 0;
    while (i < count) {
      bp[i] = 0;
      i += 1;
    }
  }
  return buf;
}

class OptPass {
  private prog: AstNode;
  private mutatedBuckets: usize;
  private addrTakenHead: ReadIdent?;
  private capturedHead: ReadIdent?;
  private nullableOrPtrHead: ReadIdent?;
  private nonNullBaseHead: ReadIdent?;
  private readBuckets: usize;
  private declaredBuckets: usize;
  private topDeclBuckets: usize;
  private globalDeclBuckets: usize;
  private structDeclBuckets: usize;
  private mutatedGlobalBuckets: usize;
  private addrTakenGlobalBuckets: usize;
  private paramHead: ReadIdent?;
  private curFnBody: AstNode?;
  private fnTypeHints: ConstBinding?;
  private globalBindingBuckets: usize;
  private globalBindingsReady: bool;
  private constGlobalArrays: ConstArrayBinding?;
  private fnRetHintBuckets: usize;
  private tmpBceOff: i32;
  private licmCounter: i32;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.mutatedBuckets = 0;
    this.addrTakenHead = null;
    this.capturedHead = null;
    this.nullableOrPtrHead = null;
    this.nonNullBaseHead = null;
    this.readBuckets = 0;
    this.declaredBuckets = 0;
    this.topDeclBuckets = 0;
    this.globalDeclBuckets = 0;
    this.structDeclBuckets = 0;
    this.mutatedGlobalBuckets = 0;
    this.addrTakenGlobalBuckets = 0;
    this.paramHead = null;
    this.curFnBody = null;
    this.fnTypeHints = null;
    this.globalBindingBuckets = 0;
    this.globalBindingsReady = false;
    this.constGlobalArrays = null;
    this.fnRetHintBuckets = 0;
    this.tmpBceOff = 0;
    this.licmCounter = 0;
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

  private hasInReadBuckets(buckets: usize, mask: i32, namePtr: usize, nameLen: i32): bool {
    if (buckets == 0 || namePtr == 0 || nameLen <= 0) return false;
    let slot = (fnv1aOpt(namePtr, nameLen) as i32) & mask;
    let cur: ReadIdent? = null;
    unsafe {
      let p = (buckets as usize*)[slot];
      if (p != 0) cur = p as ReadIdent;
    }
    while (cur != null) {
      if (cur.len == nameLen && bytesSliceEqual(cur.ptr, cur.len, namePtr, nameLen)) return true;
      cur = cur.next;
    }
    return false;
  }

  private addToReadBuckets(buckets: usize, mask: i32, namePtr: usize, nameLen: i32): void {
    if (buckets == 0 || namePtr == 0 || nameLen <= 0) return;
    let slot = (fnv1aOpt(namePtr, nameLen) as i32) & mask;
    let prev: ReadIdent? = null;
    unsafe {
      let p = (buckets as usize*)[slot];
      if (p != 0) prev = p as ReadIdent;
    }
    let cur = prev;
    while (cur != null) {
      if (cur.len == nameLen && bytesSliceEqual(cur.ptr, cur.len, namePtr, nameLen)) return;
      cur = cur.next;
    }
    let node = optNewRead(namePtr, nameLen, prev);
    unsafe {
      (buckets as usize*)[slot] = node as usize;
    }
  }

  private hasTopDecl(namePtr: usize, nameLen: i32): bool {
    return this.hasInReadBuckets(this.topDeclBuckets, OPT_TOP_MASK, namePtr, nameLen);
  }

  private addTopDecl(namePtr: usize, nameLen: i32): void {
    this.addToReadBuckets(this.topDeclBuckets, OPT_TOP_MASK, namePtr, nameLen);
  }

  private hasGlobalDecl(namePtr: usize, nameLen: i32): bool {
    return this.hasInReadBuckets(this.globalDeclBuckets, OPT_SMALL_MASK, namePtr, nameLen);
  }

  private addGlobalDecl(namePtr: usize, nameLen: i32): void {
    this.addToReadBuckets(this.globalDeclBuckets, OPT_SMALL_MASK, namePtr, nameLen);
  }

  private hasStructDecl(namePtr: usize, nameLen: i32): bool {
    return this.hasInReadBuckets(this.structDeclBuckets, OPT_SMALL_MASK, namePtr, nameLen);
  }

  private addStructDecl(namePtr: usize, nameLen: i32): void {
    this.addToReadBuckets(this.structDeclBuckets, OPT_SMALL_MASK, namePtr, nameLen);
  }

  private addFnRetHint(namePtr: usize, nameLen: i32, hint: i32): void {
    if (this.fnRetHintBuckets == 0 || namePtr == 0 || nameLen <= 0) return;
    let slot = (fnv1aOpt(namePtr, nameLen) as i32) & OPT_FN_MASK;
    let prev: FnRetHint? = null;
    unsafe {
      let p = (this.fnRetHintBuckets as usize*)[slot];
      if (p != 0) prev = p as FnRetHint;
    }
    let node = optNewFnRetHint(namePtr, nameLen, hint, prev);
    unsafe {
      (this.fnRetHintBuckets as usize*)[slot] = node as usize;
    }
  }

  private addGlobalBinding(ptr: usize, len: i32, kind: i32, intVal: i32, floatVal: f64, typeHint: i32): void {
    if (this.globalBindingBuckets == 0 || ptr == 0 || len <= 0) return;
    let slot = (fnv1aOpt(ptr, len) as i32) & OPT_SMALL_MASK;
    let prev: ConstBinding? = null;
    unsafe {
      let p = (this.globalBindingBuckets as usize*)[slot];
      if (p != 0) prev = p as ConstBinding;
    }
    let node = optNewConstBinding(ptr, len, kind, intVal, floatVal, 0, 0, 0, typeHint, prev);
    unsafe {
      (this.globalBindingBuckets as usize*)[slot] = node as usize;
    }
  }

  private findGlobalBinding(namePtr: usize, nameLen: i32): ConstBinding? {
    if (this.globalBindingBuckets == 0 || namePtr == 0 || nameLen <= 0) return null;
    let slot = (fnv1aOpt(namePtr, nameLen) as i32) & OPT_SMALL_MASK;
    let cur: ConstBinding? = null;
    unsafe {
      let p = (this.globalBindingBuckets as usize*)[slot];
      if (p != 0) cur = p as ConstBinding;
    }
    while (cur != null) {
      if (cur.len == nameLen && bytesSliceEqual(cur.ptr, cur.len, namePtr, nameLen)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private isMutated(namePtr: usize, nameLen: i32): bool {
    return this.hasInReadBuckets(this.mutatedBuckets, OPT_LOCAL_MASK, namePtr, nameLen);
  }

  private addMutated(namePtr: usize, nameLen: i32): void {
    this.addToReadBuckets(this.mutatedBuckets, OPT_LOCAL_MASK, namePtr, nameLen);
  }

  private isRead(namePtr: usize, nameLen: i32): bool {
    return this.hasInReadBuckets(this.readBuckets, OPT_LOCAL_MASK, namePtr, nameLen);
  }

  private addRead(namePtr: usize, nameLen: i32): void {
    this.addToReadBuckets(this.readBuckets, OPT_LOCAL_MASK, namePtr, nameLen);
  }

  private isDeclared(namePtr: usize, nameLen: i32): bool {
    return this.hasInReadBuckets(this.declaredBuckets, OPT_LOCAL_MASK, namePtr, nameLen) || this.hasTopDecl(namePtr, nameLen);
  }

  private addDeclared(namePtr: usize, nameLen: i32): void {
    if (namePtr == 0 || nameLen <= 0) return;
    if (this.hasTopDecl(namePtr, nameLen)) return;
    this.addToReadBuckets(this.declaredBuckets, OPT_LOCAL_MASK, namePtr, nameLen);
  }

  private addIdentUnique(head: ReadIdent?, namePtr: usize, nameLen: i32): ReadIdent? {
    if (namePtr == 0 || nameLen <= 0) return head;
    if (this.hasIdentInList(head, namePtr, nameLen)) return head;
    return optNewRead(namePtr, nameLen, head);
  }

  private addParam(namePtr: usize, nameLen: i32): void {
    this.paramHead = this.addIdentUnique(this.paramHead, namePtr, nameLen);
  }

  private findFnRetHint(namePtr: usize, nameLen: i32): i32 {
    if (this.fnRetHintBuckets == 0 || namePtr == 0 || nameLen <= 0) return HINT_UNKNOWN;
    let slot = (fnv1aOpt(namePtr, nameLen) as i32) & OPT_FN_MASK;
    let cur: FnRetHint? = null;
    unsafe {
      let p = (this.fnRetHintBuckets as usize*)[slot];
      if (p != 0) cur = p as FnRetHint;
    }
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

  private markTargetAddrTaken(target: AstNode?): void {
    let cur = target;
    let steps = 0;
    while (cur != null && steps < 64) {
      if (cur.kind == NodeKind.Ident) {
        this.addrTakenHead = this.addIdentUnique(this.addrTakenHead, cur.namePtr, cur.nameLen);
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
    } else if (k == NodeKind.InlineAsm) {
      let ao = node.firstChild;
      while (ao != null) {
        if (ao.kind == NodeKind.AsmOperand && ao.right != null) {
          this.markTargetMutated(ao.right);
        }
        ao = ao.next;
      }
    } else if (k == NodeKind.Unary) {
      if (node.op == TK_AMP) {
        this.markTargetMutated(node.left);
        this.markTargetAddrTaken(node.left);
      } else if (node.op == TK_PLUSPLUS || node.op == TK_MINUSMINUS) {
        this.markTargetMutated(node.left);
      }
    }
    if (k == NodeKind.Let) {
      if (!node.isLetDestructure() && node.namePtr != 0 && node.nameLen > 0) {
        if (isTypeNodeNullableOrPtr(node.typeNode)) {
          this.nullableOrPtrHead = this.addIdentUnique(this.nullableOrPtrHead, node.namePtr, node.nameLen);
        } else if (
          isTypeNodeSliceOrArray(node.typeNode) ||
          (node.typeNode != null && node.typeNode.kind == NodeKind.TypeNamed && this.hasStructDecl(node.typeNode.namePtr, node.typeNode.nameLen)) ||
          (node.right != null && (node.right.kind == NodeKind.RecordLit || node.right.kind == NodeKind.ArrayLit))
        ) {
          this.nonNullBaseHead = this.addIdentUnique(this.nonNullBaseHead, node.namePtr, node.nameLen);
        }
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
    if (cur != null) {
      unsafe {
        let b0: u8 = (namePtr as u8*)[0] if (nameLen > 0 && namePtr != 0) else 0u8;
        while (cur != null) {
          if (
            cur.len == nameLen &&
            (nameLen <= 0 || (cur.ptr as u8*)[0] == b0) &&
            bytesSliceEqual(cur.ptr, nameLen, namePtr, nameLen)
          ) {
            return cur;
          }
          cur = cur.next;
        }
      }
    }
    if (this.globalBindingsReady) {
      return this.findGlobalBinding(namePtr, nameLen);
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
          out = optNewConstBinding(cur.ptr, cur.len, CONST_NONE, 0, 0.0, 0, 0, cur.isLocal, cur.typeHint, out);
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
    return optNewConstBinding(namePtr, nameLen, CONST_NONE, 0, 0.0, 0, 0, 1, HINT_UNKNOWN, out);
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
      if (lh == HINT_F32 || rh == HINT_F32) return HINT_F32;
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
      if ((lh == HINT_I32 || lh == HINT_I64) && (rh == HINT_I32 || rh == HINT_I64)) {
        return HINT_I64;
      }
      if (
        (lh == HINT_I32 || lh == HINT_I64 || lh == HINT_INT) &&
        (rh == HINT_I32 || rh == HINT_I64 || rh == HINT_INT)
      ) {
        return HINT_INT;
      }
      return HINT_UNKNOWN;
    }
    if (k == NodeKind.Ternary) {
      let rh = this.inferExprTypeHint(n.right, bindings, depth + 1);
      let eh = this.inferExprTypeHint(n.extra, bindings, depth + 1);
      if (rh == eh) return rh;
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
    if (n.kind == NodeKind.Int || n.kind == NodeKind.Bool) return true;
    if (n.kind != NodeKind.Ident || n.namePtr == 0 || n.nameLen <= 0) return false;
    if (this.isMutated(n.namePtr, n.nameLen)) return false;
    let b = this.findBinding(bindings, n.namePtr, n.nameLen);
    if (b == null || b.isLocal == 0) return false;
    if (
      b.typeHint != HINT_I32 &&
      b.typeHint != HINT_I64 &&
      b.typeHint != HINT_INT &&
      b.typeHint != HINT_BOOL
    ) {
      return false;
    }
    return true;
  }

  private cseAtomMatches(n: AstNode, kind: i32, intVal: i32, intVal64: i64, ptr: usize, len: i32): bool {
    if (kind == NodeKind.Int) {
      return n.kind == NodeKind.Int && n.intVal == intVal && n.intVal64 == intVal64;
    }
    if (kind == NodeKind.Bool) {
      return n.kind == NodeKind.Bool && ((n.intVal != 0) == (intVal != 0));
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

  private findCseEntry(head: CseEntry?, n: AstNode, bindings: ConstBinding?): CseEntry? {
    if (n.kind != NodeKind.Binary || !isCseOp(n.op)) return null;
    let ln = n.left;
    let rn = n.right;
    if (ln == null || rn == null) return null;
    let lh = this.inferExprTypeHint(ln, bindings, 0);
    let rh = this.inferExprTypeHint(rn, bindings, 0);
    if (
      lh == HINT_FLOAT ||
      rh == HINT_FLOAT ||
      lh == HINT_F32 ||
      rh == HINT_F32 ||
      lh == HINT_OTHER ||
      rh == HINT_OTHER ||
      lh == HINT_UNKNOWN ||
      rh == HINT_UNKNOWN
    ) {
      return null;
    }
    let op = n.op;
    let flipped = flipCmpOp(op);
    let isComm = isCommutativeCseOp(op);
    let isBoolOp = isBoolBinaryOp(op);
    let allowComm = isComm && ((isBoolOp && isPureGvnHint(lh) && isPureGvnHint(rh)) || (!isBoolOp && isPureGvnIntHint(lh) && isPureGvnIntHint(rh)));
    let allowFlip = flipped != 0 && isPureGvnIntHint(lh) && isPureGvnIntHint(rh);
    let exprResHint = HINT_BOOL if isBoolOp else (HINT_I64 if (lh == HINT_I64 || rh == HINT_I64) else (HINT_I32 if (lh == HINT_I32 && rh == HINT_I32) else HINT_INT));

    let cur = head;
    while (cur != null) {
      if (cur.resHint == exprResHint) {
        if (
          cur.op == op &&
          this.cseAtomMatches(ln, cur.lKind, cur.lInt, cur.lInt64, cur.lPtr, cur.lLen) &&
          this.cseAtomMatches(rn, cur.rKind, cur.rInt, cur.rInt64, cur.rPtr, cur.rLen)
        ) {
          return cur;
        }
        if (
          allowComm &&
          cur.op == op &&
          this.cseAtomMatches(ln, cur.rKind, cur.rInt, cur.rInt64, cur.rPtr, cur.rLen) &&
          this.cseAtomMatches(rn, cur.lKind, cur.lInt, cur.lInt64, cur.lPtr, cur.lLen)
        ) {
          return cur;
        }
        if (
          allowFlip &&
          cur.op == flipped &&
          this.cseAtomMatches(ln, cur.rKind, cur.rInt, cur.rInt64, cur.rPtr, cur.rLen) &&
          this.cseAtomMatches(rn, cur.lKind, cur.lInt, cur.lInt64, cur.lPtr, cur.lLen)
        ) {
          return cur;
        }
      }
      cur = cur.next;
    }
    return null;
  }

  private invalidateCseIdent(head: CseEntry?, namePtr: usize, nameLen: i32): CseEntry? {
    if (head == null || namePtr == 0 || nameLen <= 0) return head;
    let needsCopy = false;
    let check: CseEntry? = head;
    while (check != null) {
      let hit = (
        (check.varLen == nameLen && bytesSliceEqual(check.varPtr, check.varLen, namePtr, nameLen)) ||
        (check.lKind == NodeKind.Ident && check.lLen == nameLen && bytesSliceEqual(check.lPtr, check.lLen, namePtr, nameLen)) ||
        (check.rKind == NodeKind.Ident && check.rLen == nameLen && bytesSliceEqual(check.rPtr, check.rLen, namePtr, nameLen))
      );
      if (hit) {
        needsCopy = true;
        break;
      }
      check = check.next;
    }
    if (!needsCopy) return head;

    let outHead: CseEntry? = null;
    let outTail: CseEntry? = null;
    let cur: CseEntry? = head;
    while (cur != null) {
      let hit = (
        (cur.varLen == nameLen && bytesSliceEqual(cur.varPtr, cur.varLen, namePtr, nameLen)) ||
        (cur.lKind == NodeKind.Ident && cur.lLen == nameLen && bytesSliceEqual(cur.lPtr, cur.lLen, namePtr, nameLen)) ||
        (cur.rKind == NodeKind.Ident && cur.rLen == nameLen && bytesSliceEqual(cur.rPtr, cur.rLen, namePtr, nameLen))
      );
      if (!hit) {
        let cloned = optNewCseEntry(
          cur.op,
          cur.lKind,
          cur.lInt,
          cur.lInt64,
          cur.lPtr,
          cur.lLen,
          cur.rKind,
          cur.rInt,
          cur.rInt64,
          cur.rPtr,
          cur.rLen,
          cur.resHint,
          cur.varPtr,
          cur.varLen,
          null
        );
        if (outHead == null) {
          outHead = cloned;
        } else if (outTail != null) {
          outTail.next = cloned;
        }
        outTail = cloned;
      }
      cur = cur.next;
    }
    return outHead;
  }

  private cseSubstLValue(lhs: AstNode?, head: CseEntry?, bindings: ConstBinding?, depth: i32): void {
    if (lhs == null || head == null || depth > MAX_OPT_DEPTH) return;
    let k = lhs.kind;
    if (k == NodeKind.Ident) return;
    if (k == NodeKind.Index) {
      if (lhs.left != null) this.cseSubstLValue(lhs.left, head, bindings, depth + 1);
      if (lhs.right != null) this.cseSubstExpr(lhs.right, head, bindings, depth + 1);
      return;
    }
    if (k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.Unary) {
      if (lhs.left != null) this.cseSubstLValue(lhs.left, head, bindings, depth + 1);
    }
  }

  private cseSubstExpr(expr: AstNode?, head: CseEntry?, bindings: ConstBinding?, depth: i32): void {
    if (expr == null || head == null || depth > MAX_OPT_DEPTH) return;
    let k = expr.kind;
    if (k == NodeKind.Binary) {
      if (expr.left != null) this.cseSubstExpr(expr.left, head, bindings, depth + 1);
      if (expr.right != null) this.cseSubstExpr(expr.right, head, bindings, depth + 1);
      let entry = this.findCseEntry(head, expr, bindings);
      if (entry != null) {
        setIdentInPlace(expr, entry.varPtr, entry.varLen);
      }
      return;
    }
    if (k == NodeKind.Unary) {
      if (expr.op == TK_AMP || expr.op == TK_PLUSPLUS || expr.op == TK_MINUSMINUS) {
        this.cseSubstLValue(expr.left, head, bindings, depth + 1);
      } else {
        this.cseSubstExpr(expr.left, head, bindings, depth + 1);
      }
      return;
    }
    if (k == NodeKind.Assign) {
      this.cseSubstLValue(expr.left, head, bindings, depth + 1);
      this.cseSubstExpr(expr.right, head, bindings, depth + 1);
      return;
    }
    if (k == NodeKind.Ternary) {
      this.cseSubstExpr(expr.left, head, bindings, depth + 1);
      this.cseSubstExpr(expr.right, head, bindings, depth + 1);
      this.cseSubstExpr(expr.extra, head, bindings, depth + 1);
      return;
    }
    if (k == NodeKind.Call) {
      let arg = expr.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Prop) {
          this.cseSubstExpr(arg.right, head, bindings, depth + 1);
        } else {
          this.cseSubstExpr(arg, head, bindings, depth + 1);
        }
        arg = arg.next;
      }
      let callee = expr.left;
      if (callee != null && callee.kind != NodeKind.Ident) {
        this.cseSubstExpr(callee, head, bindings, depth + 1);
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
      this.cseSubstExpr(expr.left, head, bindings, depth + 1);
      return;
    }
    if (k == NodeKind.Index || k == NodeKind.Coalesce || k == NodeKind.Range) {
      this.cseSubstExpr(expr.left, head, bindings, depth + 1);
      this.cseSubstExpr(expr.right, head, bindings, depth + 1);
      return;
    }
    if (k == NodeKind.Slice) {
      this.cseSubstExpr(expr.left, head, bindings, depth + 1);
      this.cseSubstExpr(expr.right, head, bindings, depth + 1);
      this.cseSubstExpr(expr.extra, head, bindings, depth + 1);
      return;
    }
    if (k == NodeKind.ArrayLit || k == NodeKind.RecordLit || k == NodeKind.NewExpr) {
      let c = expr.firstChild;
      while (c != null) {
        if (c.kind == NodeKind.Prop) {
          this.cseSubstExpr(c.right, head, bindings, depth + 1);
        } else if (c.kind == NodeKind.Spread) {
          this.cseSubstExpr(c.left, head, bindings, depth + 1);
        } else {
          this.cseSubstExpr(c, head, bindings, depth + 1);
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
    if (letNode.isLetDestructure()) {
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
    if (
      (lh != HINT_I32 && lh != HINT_I64 && lh != HINT_INT && lh != HINT_BOOL) ||
      (rh != HINT_I32 && rh != HINT_I64 && rh != HINT_INT && rh != HINT_BOOL)
    ) {
      return out;
    }
    let isBoolOp = isBoolBinaryOp(rhs.op);
    if (!isBoolOp && (lh == HINT_BOOL || rh == HINT_BOOL)) return out;
    let resHint = HINT_BOOL if isBoolOp else (HINT_I64 if (lh == HINT_I64 || rh == HINT_I64) else (HINT_I32 if (lh == HINT_I32 && rh == HINT_I32) else HINT_INT));
    let ty = letNode.typeNode;
    if (ty != null) {
      let okI32 = isEligibleIntTypeNode(ty) && !isBoolOp && lh == HINT_I32 && rh == HINT_I32;
      let okI64 = isEligibleI64TypeNode(ty) && !isBoolOp && (lh == HINT_I64 || rh == HINT_I64) && lh != HINT_INT && rh != HINT_INT && lh != HINT_BOOL && rh != HINT_BOOL;
      let okBool = isEligibleBoolTypeNode(ty) && isBoolOp;
      if (okI64 && !isBoolOp) resHint = HINT_I64;
      if (!okI32 && !okI64 && !okBool) return out;
    }
    return optNewCseEntry(
      rhs.op,
      ln.kind,
      ln.intVal if (ln.kind == NodeKind.Int || ln.kind == NodeKind.Bool) else 0,
      ln.intVal64 if ln.kind == NodeKind.Int else (0 as i64),
      ln.namePtr if ln.kind == NodeKind.Ident else 0,
      ln.nameLen if ln.kind == NodeKind.Ident else 0,
      rn.kind,
      rn.intVal if (rn.kind == NodeKind.Int || rn.kind == NodeKind.Bool) else 0,
      rn.intVal64 if rn.kind == NodeKind.Int else (0 as i64),
      rn.namePtr if rn.kind == NodeKind.Ident else 0,
      rn.nameLen if rn.kind == NodeKind.Ident else 0,
      resHint,
      letNode.namePtr,
      letNode.nameLen,
      out
    );
  }

  private optLet(letNode: AstNode, bindings: ConstBinding?, cseHead: CseEntry?, depth: i32): ConstBinding? {
    let rhs = letNode.right;
    if (rhs != null) {
      this.optExpr(rhs, bindings, depth + 1);
      this.cseSubstExpr(rhs, cseHead, bindings, 0);
    }
    if (letNode.isLetDestructure()) {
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
    let fval = 0.0;
    let aliasPtr: usize = 0;
    let aliasLen: i32 = 0;
    if (rhs != null && !this.isMutated(letNode.namePtr, letNode.nameLen)) {
      if (isConstI32(rhs) && isEligibleIntTypeNode(ty)) {
        kind = CONST_INT;
        val = rhs.intVal;
      } else if (rhs.kind == NodeKind.Bool && isEligibleBoolTypeNode(ty)) {
        kind = CONST_BOOL;
        val = 1 if rhs.intVal != 0 else 0;
      } else if (rhs.kind == NodeKind.Float && isEligibleFloat64TypeNode(ty) && isFiniteF64(rhs.getFloatVal())) {
        kind = CONST_FLOAT;
        fval = rhs.getFloatVal();
      } else if (
        rhs.kind == NodeKind.Ident &&
        !letNode.isLetOwned() &&
        letNode.extra == null &&
        !this.isMutated(rhs.namePtr, rhs.nameLen) &&
        !this.hasIdentInList(this.addrTakenHead, rhs.namePtr, rhs.nameLen) &&
        !this.hasIdentInList(this.addrTakenHead, letNode.namePtr, letNode.nameLen) &&
        !this.hasIdentInList(this.capturedHead, rhs.namePtr, rhs.nameLen) &&
        !this.hasIdentInList(this.capturedHead, letNode.namePtr, letNode.nameLen)
      ) {
        let rb = this.findBinding(bindings, rhs.namePtr, rhs.nameLen);
        if (
          rb != null &&
          rb.isLocal != 0 &&
          (
            (ty == null && (isSafeScalarCopyHint(rb.typeHint) || rb.typeHint == HINT_INT)) ||
            (ty != null && isSafeScalarCopyHint(tyHint) && rb.typeHint == tyHint)
          )
        ) {
          kind = CONST_ALIAS;
          aliasPtr = rhs.namePtr;
          aliasLen = rhs.nameLen;
        }
      }
    }
    return optNewConstBinding(
      letNode.namePtr,
      letNode.nameLen,
      kind,
      val,
      fval,
      aliasPtr,
      aliasLen,
      1,
      tyHint,
      out
    );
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

  private foldUnary(n: AstNode, allowFloat: bool): void {
    let ln = n.left;
    if (ln == null) return;
    let op = n.op;
    if (op == TK_PLUS) {
      if (isConstI32(ln)) {
        setIntInPlace(n, ln.intVal);
      } else if (allowFloat && ln.kind == NodeKind.Float && isFiniteF64(ln.getFloatVal())) {
        setFloatInPlace(n, ln.getFloatVal());
      }
      return;
    }
    if (op == TK_MINUS) {
      if (isConstI32(ln)) {
        let v = ln.intVal;
        if (!isInt32Min(v)) {
          setIntInPlace(n, 0 - v);
        }
      } else if (allowFloat && ln.kind == NodeKind.Float && isFiniteF64(ln.getFloatVal())) {
        setFloatInPlace(n, -ln.getFloatVal());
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

  private foldBinary(n: AstNode, allowFloat: bool): void {
    let ln = n.left;
    let rn = n.right;
    if (ln == null || rn == null) return;
    let op = n.op;
    if (isConstI32(ln) && isConstI32(rn)) {
      let a = ln.intVal;
      let b = rn.intVal;
      switch (op) {
        case TK_PLUS: { setIntInPlace(n, a + b); return; }
        case TK_MINUS: { setIntInPlace(n, a - b); return; }
        case TK_STAR: { setIntInPlace(n, a * b); return; }
        case TK_SLASH: {
          if (b != 0 && !(isInt32Min(a) && b == -1)) {
            setIntInPlace(n, a / b);
          }
          return;
        }
        case TK_PERCENT: {
          if (b != 0 && !(isInt32Min(a) && b == -1)) {
            setIntInPlace(n, a % b);
          }
          return;
        }
        case TK_AMP: { setIntInPlace(n, a & b); return; }
        case TK_PIPE: { setIntInPlace(n, a | b); return; }
        case TK_CARET: { setIntInPlace(n, a ^ b); return; }
        case TK_SHL: {
          if (b >= 0 && b < 32) {
            setIntInPlace(n, a << b);
          }
          return;
        }
        case TK_SHR: {
          if (b >= 0 && b < 32) {
            setIntInPlace(n, a >> b);
          }
          return;
        }
        case TK_EQEQ: { setBoolInPlace(n, 1 if a == b else 0); return; }
        case TK_NEQ: { setBoolInPlace(n, 1 if a != b else 0); return; }
        case TK_LT: { setBoolInPlace(n, 1 if a < b else 0); return; }
        case TK_LTE: { setBoolInPlace(n, 1 if a <= b else 0); return; }
        case TK_GT: { setBoolInPlace(n, 1 if a > b else 0); return; }
        case TK_GTE: { setBoolInPlace(n, 1 if a >= b else 0); return; }
      }
      return;
    }
    if (allowFloat && ln.kind == NodeKind.Float && rn.kind == NodeKind.Float) {
      let fa = ln.getFloatVal();
      let fb = rn.getFloatVal();
      if (isFiniteF64(fa) && isFiniteF64(fb)) {
        switch (op) {
          case TK_PLUS: {
            let r = fa + fb;
            if (isFiniteF64(r)) setFloatInPlace(n, r);
            return;
          }
          case TK_MINUS: {
            let r = fa - fb;
            if (isFiniteF64(r)) setFloatInPlace(n, r);
            return;
          }
          case TK_STAR: {
            let r = fa * fb;
            if (isFiniteF64(r)) setFloatInPlace(n, r);
            return;
          }
          case TK_SLASH: {
            if (fb != 0.0) {
              let r = fa / fb;
              if (isFiniteF64(r)) setFloatInPlace(n, r);
            }
            return;
          }
          case TK_EQEQ: { setBoolInPlace(n, 1 if fa == fb else 0); return; }
          case TK_NEQ: { setBoolInPlace(n, 1 if fa != fb else 0); return; }
          case TK_LT: { setBoolInPlace(n, 1 if fa < fb else 0); return; }
          case TK_LTE: { setBoolInPlace(n, 1 if fa <= fb else 0); return; }
          case TK_GT: { setBoolInPlace(n, 1 if fa > fb else 0); return; }
          case TK_GTE: { setBoolInPlace(n, 1 if fa >= fb else 0); return; }
        }
      }
      return;
    }
    if (ln.kind == NodeKind.Bool && rn.kind == NodeKind.Bool) {
      let ba = ln.intVal != 0;
      let bb = rn.intVal != 0;
      switch (op) {
        case TK_EQEQ: { setBoolInPlace(n, 1 if ba == bb else 0); return; }
        case TK_NEQ: { setBoolInPlace(n, 1 if ba != bb else 0); return; }
        case TK_ANDAND: { setBoolInPlace(n, 1 if (ba && bb) else 0); return; }
        case TK_OROR: { setBoolInPlace(n, 1 if (ba || bb) else 0); return; }
      }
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
        (lh == HINT_I32 || lh == HINT_I64 || lh == HINT_INT)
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
        rh == HINT_I32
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
        } else if (b.kind == CONST_FLOAT) {
          setFloatInPlace(n, b.floatVal);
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
      let allowF = n.resolvedType != TY_F32 && n.left != null && n.left.resolvedType != TY_F32;
      this.foldUnary(n, allowF);
      if (n.kind == NodeKind.Unary) {
        this.simplifyUnary(n, bindings);
      }
      return;
    }

    if (k == NodeKind.Binary) {
      if (n.left != null) this.optExpr(n.left, bindings, depth + 1);
      if (n.right != null) this.optExpr(n.right, bindings, depth + 1);
      let allowF = (
        n.resolvedType != TY_F32 &&
        n.left != null &&
        n.right != null &&
        n.left.resolvedType != TY_F32 &&
        n.right.resolvedType != TY_F32
      );
      this.foldBinary(n, allowF);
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
      this.optBlock(n, bindings, null, true, depth);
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
      if (k == NodeKind.Index) {
        this.tryFoldConstArrayIndex(n, bindings);
      }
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
        this.cseSubstExpr(c.left, cseHead, bindings, 0);
      }
      if (k != NodeKind.ExprStmt || exprHasCallOrAssign(c.left, 0)) {
        return null;
      }
      return cseHead;
    }
    if (k == NodeKind.If) {
      if (c.left != null) {
        this.optExpr(c.left, bindings, depth + 1);
        this.cseSubstExpr(c.left, cseHead, bindings, 0);
      }
      let cond = c.left;
      if (c.op == 0 && cond != null && cond.kind == NodeKind.Bool) {
        let taken = c.right if cond.intVal != 0 else c.extra;
        replaceStmtWithBlockPreserveNext(c, taken);
        if (c.firstChild != null) {
          this.optBlock(c, bindings, cseHead, false, depth + 1);
        }
        return null;
      }
      if (c.right != null) {
        if (c.right.kind == NodeKind.Block) {
          this.optBlock(c.right, bindings, cseHead, false, depth + 1);
        } else {
          this.optStmtWithCse(c.right, bindings, cseHead, depth + 1);
        }
      }
      if (c.extra != null) {
        if (c.extra.kind == NodeKind.Block) {
          this.optBlock(c.extra, bindings, cseHead, false, depth + 1);
        } else {
          this.optStmtWithCse(c.extra, bindings, cseHead, depth + 1);
        }
      }
      // Every entry in `cseHead` references only function-immutable locals,
      // so preserve it across call-free `if` statements.
      if (!nodeHasCall(c.right, 0) && !nodeHasCall(c.extra, 0)) {
        return cseHead;
      }
      return null;
    }
    if (k == NodeKind.Block) {
      this.optBlock(c, bindings, cseHead, false, depth + 1);
      return null;
    }
    this.optStmt(c, bindings, depth + 1);
    return null;
  }

  private optBlock(
    blk: AstNode,
    bindings: ConstBinding?,
    parentCse: CseEntry?,
    isExpr: bool,
    depth: i32
  ): void {
    this.pruneUnreachableInBlock(blk);
    let blkBindings = bindings;
    let cseHead: CseEntry? = parentCse;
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
        this.cseSubstExpr(c, cseHead, blkBindings, 0);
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
      this.optBlock(n, bindings, null, false, depth);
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

    if (k == NodeKind.InlineAsm) {
      let ao = n.firstChild;
      while (ao != null) {
        if (ao.kind == NodeKind.AsmOperand && ao.left != null) {
          this.optExpr(ao.left, bindings, depth + 1);
        }
        ao = ao.next;
      }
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

  private isDeadLet(c: AstNode, typeHints: ConstBinding?): bool {
    if (c.isLetDestructure() || c.isLetOwned() || c.extra != null) return false;
    if (c.namePtr == 0 || c.nameLen <= 0) return false;
    if (this.isMutated(c.namePtr, c.nameLen)) return false;
    if (this.isRead(c.namePtr, c.nameLen)) return false;
    let rhs = c.right;
    if (rhs == null) return false;
    if (!isPureExpr(rhs, 0)) return false;
    if (!this.allIdentsDeclared(rhs, 0)) return false;
    if (rhs.kind == NodeKind.Binary) {
      let bh = this.inferExprTypeHint(rhs, typeHints, 0);
      if (bh == HINT_OTHER || bh == HINT_UNKNOWN) {
        return false;
      }
    }
    if (rhs.kind == NodeKind.Unary && rhs.op != TK_BANG) {
      let lh = this.inferExprTypeHint(rhs.left, typeHints, 0);
      if (lh == HINT_BOOL || lh == HINT_OTHER || lh == HINT_UNKNOWN) return false;
    }
    let ty = c.typeNode;
    if (ty == null) return true;
    if (isEligibleIntTypeNode(ty) && isConstI32(rhs)) return true;
    if (isEligibleBoolTypeNode(ty) && rhs.kind == NodeKind.Bool) return true;
    if (isEligibleFloat64TypeNode(ty) && rhs.kind == NodeKind.Float) return true;
    if (rhs.kind == NodeKind.Ident) {
      let tyHint = inferTypeHintFromTypeNode(ty);
      if (isSafeScalarCopyHint(tyHint)) {
        let rh = this.inferExprTypeHint(rhs, typeHints, 0);
        if (rh == tyHint) return true;
      }
    }
    return false;
  }

  private eliminateDeadLets(node: AstNode?, typeHints: ConstBinding?, depth: i32): bool {
    if (node == null || depth > MAX_OPT_DEPTH) return false;
    let changed = false;
    let k = node.kind;
    if (k == NodeKind.Block) {
      let prev: AstNode? = null;
      let curHints: ConstBinding? = typeHints;
      let c = node.firstChild;
      while (c != null) {
        let nxt = c.next;
        if (c.kind == NodeKind.Let && this.isDeadLet(c, curHints)) {
          if (prev == null) {
            node.firstChild = nxt;
          } else {
            prev.next = nxt;
          }
          changed = true;
        } else {
          if (this.eliminateDeadLets(c, curHints, depth + 1)) {
            changed = true;
          }
          if (c.kind == NodeKind.Let && !c.isLetDestructure() && c.namePtr != 0 && c.nameLen > 0) {
            let h = inferTypeHintFromTypeNode(c.typeNode);
            if (h == HINT_UNKNOWN && c.right != null) {
              h = this.inferExprTypeHint(c.right, curHints, 0);
            }
            curHints = optNewConstBinding(c.namePtr, c.nameLen, CONST_NONE, 0, 0.0, 0, 0, 1, h, curHints);
          }
          prev = c;
        }
        c = nxt;
      }
      return changed;
    }
    if (k == NodeKind.For) {
      let fHints = typeHints;
      let ex = node.extra;
      if (ex != null && ex.kind == NodeKind.Let && !ex.isLetDestructure() && ex.namePtr != 0 && ex.nameLen > 0) {
        let fh = inferTypeHintFromTypeNode(ex.typeNode);
        if (fh == HINT_UNKNOWN && ex.right != null) fh = this.inferExprTypeHint(ex.right, fHints, 0);
        fHints = optNewConstBinding(ex.namePtr, ex.nameLen, CONST_NONE, 0, 0.0, 0, 0, 1, fh, fHints);
      }
      if (node.left != null && this.eliminateDeadLets(node.left, fHints, depth + 1)) changed = true;
      if (node.right != null && this.eliminateDeadLets(node.right, fHints, depth + 1)) changed = true;
      if (node.firstChild != null && this.eliminateDeadLets(node.firstChild, fHints, depth + 1)) changed = true;
      return changed;
    }
    if (node.left != null && this.eliminateDeadLets(node.left, typeHints, depth + 1)) changed = true;
    if (node.right != null && this.eliminateDeadLets(node.right, typeHints, depth + 1)) changed = true;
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
        if (this.eliminateDeadLets(ex, typeHints, depth + 1)) changed = true;
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      if (this.eliminateDeadLets(ch, typeHints, depth + 1)) changed = true;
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
    } else if (k == NodeKind.InlineAsm) {
      let ao = node.firstChild;
      while (ao != null) {
        if (ao.kind == NodeKind.AsmOperand && ao.right != null) {
          out = this.collectLoopTargetMutated(ao.right, out);
        }
        ao = ao.next;
      }
    } else if (k == NodeKind.Unary) {
      if (node.op == TK_AMP || node.op == TK_PLUSPLUS || node.op == TK_MINUSMINUS) {
        out = this.collectLoopTargetMutated(node.left, out);
      }
    } else if (k == NodeKind.Let) {
      if (node.isLetDestructure()) {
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
    if (k == NodeKind.Member) {
      return this.exprReadsAnyInList(n.left, list, hoisted, depth + 1);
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

  private exprReadsAnyGlobal(n: AstNode?, depth: i32): bool {
    if (n == null || depth > MAX_OPT_DEPTH) return true;
    let k = n.kind;
    if (k == NodeKind.Ident) {
      return this.hasGlobalDecl(n.namePtr, n.nameLen);
    }
    if (k == NodeKind.Member || k == NodeKind.Unary) {
      return this.exprReadsAnyGlobal(n.left, depth + 1);
    }
    if (k == NodeKind.Binary) {
      return (
        this.exprReadsAnyGlobal(n.left, depth + 1) ||
        this.exprReadsAnyGlobal(n.right, depth + 1)
      );
    }
    return false;
  }

  private bodyTakesAddrOfField(n: AstNode?, fieldPtr: usize, fieldLen: i32, depth: i32): bool {
    if (n == null || depth > MAX_OPT_DEPTH) return true;
    let k = n.kind;
    if (k == NodeKind.TypeNamed || k == NodeKind.Param) return false;
    if (k == NodeKind.Unary && n.op == TK_AMP && n.left != null && n.left.kind == NodeKind.Member) {
      let lhs = n.left;
      if (lhs.nameLen == fieldLen && bytesSliceEqual(lhs.namePtr, fieldLen, fieldPtr, fieldLen)) {
        return true;
      }
    }
    if (n.left != null && this.bodyTakesAddrOfField(n.left, fieldPtr, fieldLen, depth + 1)) return true;
    if (n.right != null && this.bodyTakesAddrOfField(n.right, fieldPtr, fieldLen, depth + 1)) return true;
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
        if (this.bodyTakesAddrOfField(ex, fieldPtr, fieldLen, depth + 1)) return true;
        ex = ex.next;
      }
    }
    let ch = n.firstChild;
    while (ch != null) {
      if (this.bodyTakesAddrOfField(ch, fieldPtr, fieldLen, depth + 1)) return true;
      ch = ch.next;
    }
    return false;
  }

  private isHoistableMemberRead(
    m: AstNode,
    loopNode: AstNode,
    loopMutatedHead: ReadIdent?,
    loopHasCall: bool,
    inUncondCond: bool,
    mustExecute: bool
  ): bool {
    if (loopHasCall) return false;
    if (m.kind != NodeKind.Member || m.namePtr == 0 || m.nameLen <= 0) return false;
    let base = m.left;
    if (base == null || base.kind != NodeKind.Ident || base.namePtr == 0 || base.nameLen <= 0) return false;
    // Never hoist nullable / optional / raw pointer derefs.
    if (this.hasIdentInList(this.nullableOrPtrHead, base.namePtr, base.nameLen)) return false;
    // Base must be immutable across the loop and not address-taken.
    if (this.hasIdentInList(loopMutatedHead, base.namePtr, base.nameLen)) return false;
    if (this.hasIdentInList(this.addrTakenHead, base.namePtr, base.nameLen)) return false;
    // Base must be uniquely visible before the loop (param or uniquely declared local).
    let isParam = this.hasIdentInList(this.paramHead, base.namePtr, base.nameLen);
    if (!isParam) {
      if (!this.isDeclared(base.namePtr, base.nameLen)) return false;
      if (this.hasGlobalDecl(base.namePtr, base.nameLen)) return false;
      if (this.countNameDeclsInAst(this.curFnBody, base.namePtr, base.nameLen, 0) != 1) return false;
    } else if (this.countNameDeclsInAst(loopNode, base.namePtr, base.nameLen, 0) > 0) {
      return false;
    }
    // Field must not be assigned or address-taken inside the loop.
    if (this.bodyAssignsField(loopNode, m.namePtr, m.nameLen, 0)) return false;
    if (this.bodyTakesAddrOfField(loopNode, m.namePtr, m.nameLen, 0)) return false;
    // Guarantee non-trapping hoist: unconditional loop condition, known non-null base, or loop runs >= 1 time.
    if (inUncondCond || mustExecute) return true;
    if (this.hasIdentInList(this.nonNullBaseHead, base.namePtr, base.nameLen)) return true;
    if (base.nameLen == 4 && bytesSliceEqual(base.namePtr, 4, "this" as usize, 4)) return true;
    return false;
  }

  private loopExecutesAtLeastOnce(loopNode: AstNode): bool {
    if (loopNode.kind == NodeKind.While) {
      let c = loopNode.left;
      return c != null && c.kind == NodeKind.Bool && c.intVal != 0;
    }
    if (loopNode.kind == NodeKind.For) {
      let init = loopNode.extra;
      let cond = loopNode.left;
      if (init == null || cond == null || cond.kind != NodeKind.Binary) return false;
      let idxPtr: usize = 0;
      let idxLen: i32 = 0;
      let startVal: i32 = 0;
      if (init.kind == NodeKind.Let && init.right != null && isConstI32(init.right)) {
        idxPtr = init.namePtr;
        idxLen = init.nameLen;
        startVal = init.right.intVal;
      } else if (
        init.kind == NodeKind.Assign &&
        init.op == TK_EQ &&
        init.left != null &&
        init.left.kind == NodeKind.Ident &&
        init.right != null &&
        isConstI32(init.right)
      ) {
        idxPtr = init.left.namePtr;
        idxLen = init.left.nameLen;
        startVal = init.right.intVal;
      }
      let cl = cond.left;
      let cr = cond.right;
      if (idxLen <= 0 || cl == null || cr == null) return false;
      if (cl.kind == NodeKind.Ident && cl.nameLen == idxLen && bytesSliceEqual(cl.namePtr, idxLen, idxPtr, idxLen) && isConstI32(cr)) {
        let lim = cr.intVal;
        if (cond.op == TK_LT) return startVal < lim;
        if (cond.op == TK_LTE) return startVal <= lim;
        if (cond.op == TK_GT) return startVal > lim;
        if (cond.op == TK_GTE) return startVal >= lim;
        if (cond.op == TK_NEQ) return startVal != lim;
      }
    }
    return false;
  }

  private isHoistableLoopExpr(
    n: AstNode?,
    loopNode: AstNode,
    loopMutatedHead: ReadIdent?,
    loopHasCall: bool,
    mustExecute: bool,
    depth: i32
  ): bool {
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
    if (k == NodeKind.Member) {
      return this.isHoistableMemberRead(n, loopNode, loopMutatedHead, loopHasCall, false, mustExecute);
    }
    if (k == NodeKind.Unary) {
      let op = n.op;
      if (op == TK_MINUS || op == TK_PLUS || op == TK_BANG || op == TK_TILDE) {
        return this.isHoistableLoopExpr(n.left, loopNode, loopMutatedHead, loopHasCall, mustExecute, depth + 1);
      }
      return false;
    }
    if (k == NodeKind.Binary) {
      let op = n.op;
      if (op == TK_SLASH || op == TK_PERCENT) return false;
      return (
        this.isHoistableLoopExpr(n.left, loopNode, loopMutatedHead, loopHasCall, mustExecute, depth + 1) &&
        this.isHoistableLoopExpr(n.right, loopNode, loopMutatedHead, loopHasCall, mustExecute, depth + 1)
      );
    }
    return false;
  }

  private exprHasMember(n: AstNode?, depth: i32): bool {
    if (n == null || depth > MAX_OPT_DEPTH) return false;
    if (n.kind == NodeKind.Member) return true;
    if (n.left != null && this.exprHasMember(n.left, depth + 1)) return true;
    if (n.right != null && this.exprHasMember(n.right, depth + 1)) return true;
    return false;
  }

  private allBaseIdentsDeclaredBeforeLoop(n: AstNode?, depth: i32): bool {
    if (n == null || depth > MAX_OPT_DEPTH) return false;
    let k = n.kind;
    if (k == NodeKind.Ident) return this.isDeclared(n.namePtr, n.nameLen);
    if (k == NodeKind.Member) return this.allBaseIdentsDeclaredBeforeLoop(n.left, depth + 1);
    if (k == NodeKind.Unary) return this.allBaseIdentsDeclaredBeforeLoop(n.left, depth + 1);
    if (k == NodeKind.Binary) {
      return (
        this.allBaseIdentsDeclaredBeforeLoop(n.left, depth + 1) &&
        this.allBaseIdentsDeclaredBeforeLoop(n.right, depth + 1)
      );
    }
    return true;
  }

  private makeLicmTempName(): String {
    let pView = String.fromCString("__ms_licm_" as usize);
    let pBytes = pView.data as u8*;
    let pLen = pView.len as i32;
    let scMark = scratchMark();
    unsafe { let digits = scratchAlloc(16) as u8*;
    let tmp = scratchAlloc(16) as u8*;
    while (true) {
      let idx = this.licmCounter;
      this.licmCounter += 1;
      let dLen = 0;
      if (idx == 0) {
        digits[0] = 48 as u8;
        dLen = 1;
      } else {
        let v = idx;
        let tLen = 0;
        while (v > 0) {
          tmp[tLen] = (48 + (v % 10)) as u8;
          tLen += 1;
          v /= 10;
        }
        for (let i = 0; i < tLen; i += 1) {
          digits[i] = tmp[tLen - 1 - i];
        }
        dLen = tLen;
      }
      let total = pLen + dLen;
      let buf = alloc((total + 1) as usize) as u8*;
      for (let i = 0; i < pLen; i += 1) {
        buf[i] = pBytes[i];
      }
      for (let i = 0; i < dLen; i += 1) {
        buf[pLen + i] = digits[i];
      }
      buf[total] = 0 as u8;
      let namePtr = buf as usize;
      if (
        !this.hasTopDecl(namePtr, total) &&
        !this.hasIdentInList(this.paramHead, namePtr, total) &&
        this.countNameDeclsInAst(this.curFnBody, namePtr, total, 0) == 0
      ) {
        scratchReset(scMark);
        return String.new(namePtr, total as isize);
      }
    } }
  }

  private findLicmEntry(head: LicmFieldEntry?, basePtr: usize, baseLen: i32, fieldPtr: usize, fieldLen: i32): LicmFieldEntry? {
    let cur = head;
    while (cur != null) {
      if (
        cur.baseLen == baseLen &&
        cur.fieldLen == fieldLen &&
        bytesSliceEqual(cur.basePtr, baseLen, basePtr, baseLen) &&
        bytesSliceEqual(cur.fieldPtr, fieldLen, fieldPtr, fieldLen)
      ) {
        return cur;
      }
      cur = cur.next;
    }
    return null;
  }

  private collectHoistableMembersInNode(
    n: AstNode?,
    loopNode: AstNode,
    loopMutatedHead: ReadIdent?,
    loopHasCall: bool,
    inUncondCond: bool,
    mustExecute: bool,
    entries: LicmFieldEntry?,
    depth: i32
  ): LicmFieldEntry? {
    if (n == null || depth > MAX_OPT_DEPTH) return entries;
    let out = entries;
    let k = n.kind;
    if (k == NodeKind.TypeNamed || k == NodeKind.Param || k == NodeKind.Lambda) return out;
    if (k == NodeKind.Member) {
      if (this.isHoistableMemberRead(n, loopNode, loopMutatedHead, loopHasCall, inUncondCond, mustExecute)) {
        let base = n.left;
        if (base != null && base.kind == NodeKind.Ident) {
          if (this.findLicmEntry(out, base.namePtr, base.nameLen, n.namePtr, n.nameLen) == null) {
            let tmp = this.makeLicmTempName();
            out = optNewLicmEntry(base.namePtr, base.nameLen, n.namePtr, n.nameLen, tmp.data as usize, tmp.len as i32, out);
          }
        }
      }
      return out;
    }
    if (k == NodeKind.Assign) {
      // Only scan RHS and index expressions on LHS (never direct LHS member target).
      let lhs = n.left;
      if (lhs != null && lhs.kind == NodeKind.Index) {
        out = this.collectHoistableMembersInNode(lhs.right, loopNode, loopMutatedHead, loopHasCall, false, mustExecute, out, depth + 1);
      }
      out = this.collectHoistableMembersInNode(n.right, loopNode, loopMutatedHead, loopHasCall, false, mustExecute, out, depth + 1);
      return out;
    }
    if (k == NodeKind.Unary) {
      if (n.op == TK_AMP || n.op == TK_PLUSPLUS || n.op == TK_MINUSMINUS) return out;
      return this.collectHoistableMembersInNode(n.left, loopNode, loopMutatedHead, loopHasCall, inUncondCond, mustExecute, out, depth + 1);
    }
    if (k == NodeKind.Binary) {
      let isShortCircuit = n.op == TK_ANDAND || n.op == TK_OROR;
      out = this.collectHoistableMembersInNode(n.left, loopNode, loopMutatedHead, loopHasCall, inUncondCond, mustExecute, out, depth + 1);
      out = this.collectHoistableMembersInNode(
        n.right,
        loopNode,
        loopMutatedHead,
        loopHasCall,
        inUncondCond && !isShortCircuit,
        mustExecute && !isShortCircuit,
        out,
        depth + 1
      );
      return out;
    }
    if (k == NodeKind.Ternary) {
      out = this.collectHoistableMembersInNode(n.left, loopNode, loopMutatedHead, loopHasCall, inUncondCond, mustExecute, out, depth + 1);
      out = this.collectHoistableMembersInNode(n.right, loopNode, loopMutatedHead, loopHasCall, false, false, out, depth + 1);
      out = this.collectHoistableMembersInNode(n.extra, loopNode, loopMutatedHead, loopHasCall, false, false, out, depth + 1);
      return out;
    }
    if (k == NodeKind.If) {
      out = this.collectHoistableMembersInNode(n.left, loopNode, loopMutatedHead, loopHasCall, false, mustExecute, out, depth + 1);
      out = this.collectHoistableMembersInNode(n.right, loopNode, loopMutatedHead, loopHasCall, false, false, out, depth + 1);
      out = this.collectHoistableMembersInNode(n.extra, loopNode, loopMutatedHead, loopHasCall, false, false, out, depth + 1);
      return out;
    }
    if (k == NodeKind.Call) {
      // Never hoist callee member (`s.push(...)`), only args.
      let arg = n.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Prop) {
          out = this.collectHoistableMembersInNode(arg.right, loopNode, loopMutatedHead, loopHasCall, false, false, out, depth + 1);
        } else {
          out = this.collectHoistableMembersInNode(arg, loopNode, loopMutatedHead, loopHasCall, false, false, out, depth + 1);
        }
        arg = arg.next;
      }
      return out;
    }
    if (k == NodeKind.Block) {
      let seqMustExec = mustExecute;
      let sc = n.firstChild;
      while (sc != null) {
        out = this.collectHoistableMembersInNode(sc, loopNode, loopMutatedHead, loopHasCall, false, seqMustExec, out, depth + 1);
        let sk = sc.kind;
        if (
          sk == NodeKind.If ||
          sk == NodeKind.While ||
          sk == NodeKind.For ||
          sk == NodeKind.ForIn ||
          sk == NodeKind.Match ||
          sk == NodeKind.Try ||
          sk == NodeKind.Return ||
          sk == NodeKind.Throw ||
          sk == NodeKind.Break ||
          sk == NodeKind.Continue ||
          sk == NodeKind.Jump
        ) {
          seqMustExec = false;
        }
        sc = sc.next;
      }
      return out;
    }
    if (n.left != null) out = this.collectHoistableMembersInNode(n.left, loopNode, loopMutatedHead, loopHasCall, false, mustExecute, out, depth + 1);
    if (n.right != null) out = this.collectHoistableMembersInNode(n.right, loopNode, loopMutatedHead, loopHasCall, false, mustExecute, out, depth + 1);
    let ch = n.firstChild;
    while (ch != null) {
      out = this.collectHoistableMembersInNode(ch, loopNode, loopMutatedHead, loopHasCall, false, mustExecute, out, depth + 1);
      ch = ch.next;
    }
    return out;
  }

  private replaceHoistedMembersInNode(n: AstNode?, entries: LicmFieldEntry?, depth: i32): void {
    if (n == null || entries == null || depth > MAX_OPT_DEPTH) return;
    let k = n.kind;
    if (k == NodeKind.TypeNamed || k == NodeKind.Param || k == NodeKind.Lambda) return;
    if (k == NodeKind.Member) {
      let base = n.left;
      if (base != null && base.kind == NodeKind.Ident) {
        let e = this.findLicmEntry(entries, base.namePtr, base.nameLen, n.namePtr, n.nameLen);
        if (e != null) {
          setIdentInPlace(n, e.tempPtr, e.tempLen);
          return;
        }
      }
      return;
    }
    if (k == NodeKind.Assign) {
      let lhs = n.left;
      if (lhs != null && lhs.kind == NodeKind.Index) {
        this.replaceHoistedMembersInNode(lhs.right, entries, depth + 1);
      }
      this.replaceHoistedMembersInNode(n.right, entries, depth + 1);
      return;
    }
    if (k == NodeKind.Unary) {
      if (n.op == TK_AMP || n.op == TK_PLUSPLUS || n.op == TK_MINUSMINUS) return;
      this.replaceHoistedMembersInNode(n.left, entries, depth + 1);
      return;
    }
    if (k == NodeKind.Call) {
      let arg = n.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Prop) {
          this.replaceHoistedMembersInNode(arg.right, entries, depth + 1);
        } else {
          this.replaceHoistedMembersInNode(arg, entries, depth + 1);
        }
        arg = arg.next;
      }
      return;
    }
    if (n.left != null) this.replaceHoistedMembersInNode(n.left, entries, depth + 1);
    if (n.right != null) this.replaceHoistedMembersInNode(n.right, entries, depth + 1);
    if (
      k != NodeKind.OptMember &&
      k != NodeKind.PathRec &&
      k != NodeKind.PathInv &&
      k != NodeKind.NewExpr &&
      k != NodeKind.DeleteStmt
    ) {
      let ex = n.extra;
      while (ex != null) {
        this.replaceHoistedMembersInNode(ex, entries, depth + 1);
        ex = ex.next;
      }
    }
    let ch = n.firstChild;
    while (ch != null) {
      this.replaceHoistedMembersInNode(ch, entries, depth + 1);
      ch = ch.next;
    }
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
      if (node.isLetDestructure()) {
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
    loopNode: AstNode,
    loopMutatedHead: ReadIdent?,
    hoistedHead: ReadIdent?,
    blockedHead: ReadIdent?,
    loopHasCall: bool,
    mustExecute: bool
  ): bool {
    if (lc.isLetDestructure() || lc.isLetOwned() || lc.extra != null) return false;
    if (lc.namePtr == 0 || lc.nameLen <= 0) return false;
    if (this.isMutated(lc.namePtr, lc.nameLen)) return false;
    let rhs = lc.right;
    if (rhs == null || !this.isHoistableLoopExpr(rhs, loopNode, loopMutatedHead, loopHasCall, mustExecute, 0)) return false;
    if (!this.allBaseIdentsDeclaredBeforeLoop(rhs, 0)) return false;
    if (!this.exprHasMember(rhs, 0)) {
      if (rhs.kind == NodeKind.Binary) {
        let bh = this.inferExprTypeHint(rhs, this.fnTypeHints, 0);
        if (bh == HINT_OTHER || bh == HINT_UNKNOWN) {
          return false;
        }
      }
      if (rhs.kind == NodeKind.Unary && rhs.op != TK_BANG) {
        let lh = this.inferExprTypeHint(rhs.left, this.fnTypeHints, 0);
        if (lh == HINT_BOOL || lh == HINT_OTHER || lh == HINT_UNKNOWN) return false;
      }
    } else if (loopHasCall) {
      return false;
    }
    if (this.exprReadsAnyInList(rhs, loopMutatedHead, hoistedHead, 0)) return false;
    if (this.exprReadsAnyInList(rhs, blockedHead, null, 0)) return false;
    if (this.exprReadsAnyInList(rhs, this.addrTakenHead, null, 0)) return false;
    if (loopHasCall && this.exprReadsAnyGlobal(rhs, 0)) return false;
    if (this.hasTopDecl(lc.namePtr, lc.nameLen)) return false;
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
          let mustExec = this.loopExecutesAtLeastOnce(c);
          let loopBody = c.right if c.kind == NodeKind.While else c.firstChild;
          if (loopBody != null && loopBody.kind == NodeKind.Block && loopBody.firstChild != null) {
            let hoistedHead: ReadIdent? = null;
            let blockedHead: ReadIdent? = null;
            let prevLc: AstNode? = null;
            let lc: AstNode? = loopBody.firstChild;
            while (lc != null) {
              if (lc.kind != NodeKind.Let || lc.isLetDestructure() || lc.isLetOwned() || lc.extra != null || lc.right == null) {
                break;
              }
              let nextLc = lc.next;
              if (this.canHoistLoopLet(lc, c, loopMutatedHead, hoistedHead, blockedHead, loopHasCall, mustExec)) {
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
                blockedHead = this.addIdentUnique(blockedHead, lc.namePtr, lc.nameLen);
                prevLc = lc;
                lc = nextLc;
              }
            }
          }
          // Phase 2: hoist inline invariant `.len` and immutable struct field reads.
          if (!loopHasCall) {
            let entries: LicmFieldEntry? = null;
            entries = this.collectHoistableMembersInNode(c.left, c, loopMutatedHead, loopHasCall, true, true, entries, 0);
            if (c.kind == NodeKind.While) {
              entries = this.collectHoistableMembersInNode(c.right, c, loopMutatedHead, loopHasCall, false, mustExec, entries, 0);
            } else {
              entries = this.collectHoistableMembersInNode(c.right, c, loopMutatedHead, loopHasCall, false, mustExec, entries, 0);
              entries = this.collectHoistableMembersInNode(c.firstChild, c, loopMutatedHead, loopHasCall, false, mustExec, entries, 0);
            }
            if (entries != null) {
              // Emit hoisted `let __ms_licm_N = base.field;` statements immediately before loop `c`.
              let e: LicmFieldEntry? = entries;
              while (e != null) {
                let baseNode = makeIdent(e.basePtr, e.baseLen, c.line, c.col);
                let memNode = makeMember(baseNode, e.fieldPtr, e.fieldLen, c.line, c.col);
                let letNode = makeLet(e.tempPtr, e.tempLen, memNode, c.line, c.col);
                letNode.next = c;
                if (prev == null) {
                  node.firstChild = letNode;
                } else {
                  prev.next = letNode;
                }
                prev = letNode;
                this.addDeclared(e.tempPtr, e.tempLen);
                e = e.next;
              }
              this.replaceHoistedMembersInNode(c.left, entries, 0);
              if (c.kind == NodeKind.While) {
                this.replaceHoistedMembersInNode(c.right, entries, 0);
              } else {
                this.replaceHoistedMembersInNode(c.right, entries, 0);
                this.replaceHoistedMembersInNode(c.firstChild, entries, 0);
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

  private isBceBaseMatch(idxBase: AstNode?, boundBase: AstNode?): bool {
    if (idxBase == null || boundBase == null) return false;
    if (idxBase.kind == NodeKind.Ident && boundBase.kind == NodeKind.Ident) {
      return idxBase.nameLen == boundBase.nameLen && bytesSliceEqual(idxBase.namePtr, idxBase.nameLen, boundBase.namePtr, boundBase.nameLen);
    }
    if (idxBase.kind == NodeKind.Member && boundBase.kind == NodeKind.Member) {
      if (idxBase.nameLen != boundBase.nameLen || !bytesSliceEqual(idxBase.namePtr, idxBase.nameLen, boundBase.namePtr, boundBase.nameLen)) {
        return false;
      }
      return this.isBceBaseMatch(idxBase.left, boundBase.left);
    }
    return false;
  }

  private isBceDataBaseMatch(idxBase: AstNode?, boundBase: AstNode?): bool {
    if (this.isBceBaseMatch(idxBase, boundBase)) return true;
    if (
      idxBase != null &&
      idxBase.kind == NodeKind.Member &&
      idxBase.nameLen == 4 &&
      bytesSliceEqual(idxBase.namePtr, 4, "data" as usize, 4) &&
      this.isBceBaseMatch(idxBase.left, boundBase)
    ) {
      return true;
    }
    return false;
  }

  private bceBaseRootIdent(base: AstNode?): AstNode? {
    let cur = base;
    let steps = 0;
    while (cur != null && cur.kind == NodeKind.Member && steps < 16) {
      cur = cur.left;
      steps += 1;
    }
    if (cur != null && cur.kind == NodeKind.Ident) return cur;
    return null;
  }

  private isIdentName(n: AstNode?, ptr: usize, len: i32): bool {
    return (
      n != null &&
      n.kind == NodeKind.Ident &&
      len > 0 &&
      n.nameLen == len &&
      bytesSliceEqual(n.namePtr, len, ptr, len)
    );
  }

  private findLenAlias(head: LenAlias?, ptr: usize, len: i32): LenAlias? {
    let cur = head;
    while (cur != null) {
      if (cur.aliasLen == len && bytesSliceEqual(cur.aliasPtr, cur.aliasLen, ptr, len)) {
        return cur;
      }
      cur = cur.next;
    }
    return null;
  }

  private invalidateLenAliases(head: LenAlias?, namePtr: usize, nameLen: i32, invalidateAllLen: bool): LenAlias? {
    if (head == null) return null;
    if (invalidateAllLen) return null;
    if (namePtr == 0 || nameLen <= 0) return head;
    let needsCopy = false;
    let check: LenAlias? = head;
    while (check != null) {
      let root = this.bceBaseRootIdent(check.boundBase);
      let hitAlias = check.aliasLen == nameLen && bytesSliceEqual(check.aliasPtr, check.aliasLen, namePtr, nameLen);
      let hitRoot = root != null && root.nameLen == nameLen && bytesSliceEqual(root.namePtr, root.nameLen, namePtr, nameLen);
      let hitField = check.boundBase.kind == NodeKind.Member && check.boundBase.nameLen == nameLen && bytesSliceEqual(check.boundBase.namePtr, check.boundBase.nameLen, namePtr, nameLen);
      if (hitAlias || hitRoot || hitField) {
        needsCopy = true;
        break;
      }
      check = check.next;
    }
    if (!needsCopy) return head;

    let outHead: LenAlias? = null;
    let outTail: LenAlias? = null;
    let cur: LenAlias? = head;
    while (cur != null) {
      let root = this.bceBaseRootIdent(cur.boundBase);
      let hitAlias = cur.aliasLen == nameLen && bytesSliceEqual(cur.aliasPtr, cur.aliasLen, namePtr, nameLen);
      let hitRoot = root != null && root.nameLen == nameLen && bytesSliceEqual(root.namePtr, root.nameLen, namePtr, nameLen);
      let hitField = cur.boundBase.kind == NodeKind.Member && cur.boundBase.nameLen == nameLen && bytesSliceEqual(cur.boundBase.namePtr, cur.boundBase.nameLen, namePtr, nameLen);
      if (!hitAlias && !hitRoot && !hitField) {
        let cloned = optNewLenAlias(cur.aliasPtr, cur.aliasLen, cur.boundBase, null);
        if (outHead == null) outHead = cloned;
        else if (outTail != null) outTail.next = cloned;
        outTail = cloned;
      }
      cur = cur.next;
    }
    return outHead;
  }

  private invalidateLenAliasesForStmt(stmt: AstNode, head: LenAlias?): LenAlias? {
    if (head == null) return null;
    if (nodeHasCall(stmt, 0)) return null;
    if (this.bodyAssignsField(stmt, "len" as usize, 3, 0)) return null;
    let muts = this.scanLoopMutated(stmt, null, 0);
    let out: LenAlias? = head;
    let m = muts;
    while (m != null) {
      out = this.invalidateLenAliases(out, m.ptr, m.len, false);
      if (out == null) return null;
      m = m.next;
    }
    return out;
  }

  private isStepPlusOne(step: AstNode?, idxPtr: usize, idxLen: i32): bool {
    if (step == null) return false;
    if (step.kind == NodeKind.Unary && step.op == TK_PLUSPLUS) {
      return this.isIdentName(step.left, idxPtr, idxLen);
    }
    if (step.kind != NodeKind.Assign) return false;
    let lhs = step.left;
    let rhs = step.right;
    if (lhs == null || rhs == null || !this.isIdentName(lhs, idxPtr, idxLen)) return false;
    if (step.op == TK_PLUSEQ) {
      return isConstI32(rhs) && rhs.intVal == 1;
    }
    if (step.op == TK_EQ && rhs.kind == NodeKind.Binary && rhs.op == TK_PLUS) {
      let rl = rhs.left;
      let rr = rhs.right;
      if (rl != null && rr != null) {
        if (this.isIdentName(rl, idxPtr, idxLen) && isConstI32(rr) && rr.intVal == 1) {
          return true;
        }
        if (this.isIdentName(rr, idxPtr, idxLen) && isConstI32(rl) && rl.intVal == 1) {
          return true;
        }
      }
    }
    return false;
  }

  // Extracts `idx + off` / `off + idx` / `idx - off` / `idx` into `this.tmpBceOff`.
  private matchIndexPlusOffset(expr: AstNode?, idxPtr: usize, idxLen: i32): bool {
    if (expr == null) return false;
    if (this.isIdentName(expr, idxPtr, idxLen)) {
      this.tmpBceOff = 0;
      return true;
    }
    if (expr.kind != NodeKind.Binary) return false;
    let el = expr.left;
    let er = expr.right;
    if (el == null || er == null) return false;
    if (expr.op == TK_PLUS) {
      if (this.isIdentName(el, idxPtr, idxLen) && isConstI32(er)) {
        this.tmpBceOff = er.intVal;
        return true;
      }
      if (this.isIdentName(er, idxPtr, idxLen) && isConstI32(el)) {
        this.tmpBceOff = el.intVal;
        return true;
      }
    } else if (expr.op == TK_MINUS) {
      if (this.isIdentName(el, idxPtr, idxLen) && isConstI32(er) && !isInt32Min(er.intVal)) {
        this.tmpBceOff = 0 - er.intVal;
        return true;
      }
    }
    return false;
  }

  private resolveLenExpr(
    n: AstNode?,
    lenAliases: LenAlias?
  ): BceBound? {
    if (n == null) return null;
    if (n.kind == NodeKind.Member && n.nameLen == 3 && bytesSliceEqual(n.namePtr, 3, "len" as usize, 3)) {
      let base = n.left;
      if (base != null && this.bceBaseRootIdent(base) != null) {
        return optNewBceBound(base, 0, 0, 0, null);
      }
      return null;
    }
    if (n.kind == NodeKind.Ident && n.nameLen > 0) {
      let al = this.findLenAlias(lenAliases, n.namePtr, n.nameLen);
      if (al != null) {
        return optNewBceBound(al.boundBase, 0, al.aliasPtr, al.aliasLen, null);
      }
    }
    return null;
  }

  private extractBceBounds(
    cond: AstNode?,
    idxPtr: usize,
    idxLen: i32,
    lenAliases: LenAlias?,
    acc: BceBound?
  ): BceBound? {
    if (cond == null || cond.kind != NodeKind.Binary) return acc;
    if (cond.op == TK_ANDAND) {
      let out = this.extractBceBounds(cond.left, idxPtr, idxLen, lenAliases, acc);
      return this.extractBceBounds(cond.right, idxPtr, idxLen, lenAliases, out);
    }
    let op = cond.op;
    let lhs = cond.left;
    let rhs = cond.right;
    if (op == TK_GT || op == TK_GTE) {
      let tmp = lhs;
      lhs = rhs;
      rhs = tmp;
      op = TK_LT if op == TK_GT else TK_LTE;
    }
    if (lhs == null || rhs == null) return acc;
    if (op != TK_LT && op != TK_LTE) return acc;

    // Form 1: `(i + c) < len` (or `i < len`, `c + i < len`) with `0 <= c <= BCE_MAX_CONST_OFF`.
    if (op == TK_LT && this.matchIndexPlusOffset(lhs, idxPtr, idxLen)) {
      let lhsOff = this.tmpBceOff;
      if (lhsOff >= 0 && lhsOff <= BCE_MAX_CONST_OFF) {
        let b = this.resolveLenExpr(rhs, lenAliases);
        if (b != null) {
          b.maxOff = lhsOff;
          b.next = acc;
          return b;
        }
      }
    }

    // Form 2: `i < (len - c)` (`maxOff = c`) or `i <= (len - c)` (`maxOff = c - 1`).
    // Guard against unsigned `len - c` underflow (e.g. `len == 0` when `len` is u32/usize/u64).
    if (this.isIdentName(lhs, idxPtr, idxLen) && rhs.kind == NodeKind.Binary && rhs.op == TK_MINUS) {
      let rr = rhs.right;
      let rl = rhs.left;
      let rlTy = rl.resolvedType if rl != null else 0;
      let rlUnsigned = rlTy == TY_U32 || rlTy == TY_USIZE || rlTy == TY_U64;
      if (rr != null && isConstI32(rr) && !rlUnsigned) {
        let c = rr.intVal;
        if (op == TK_LT && c == 0) {
          let b = this.resolveLenExpr(rl, lenAliases);
          if (b != null) {
            b.maxOff = 0;
            b.next = acc;
            return b;
          }
        }
      }
    }

    return acc;
  }

  private markBceIndexInNode(
    n: AstNode?,
    idxPtr: usize,
    idxLen: i32,
    startVal: i32,
    bounds: BceBound?,
    depth: i32
  ): void {
    if (n == null || bounds == null || depth > MAX_OPT_DEPTH) return;
    let k = n.kind;
    if (k == NodeKind.TypeNamed || k == NodeKind.Param || k == NodeKind.Lambda) return;
    if (k == NodeKind.For) {
      let fInit = n.extra;
      if (fInit != null && fInit.kind == NodeKind.Let && fInit.nameLen == idxLen && bytesSliceEqual(fInit.namePtr, idxLen, idxPtr, idxLen)) {
        return;
      }
    }
    if (k == NodeKind.Block) {
      let sc = n.firstChild;
      while (sc != null) {
        if (sc.kind == NodeKind.Let) {
          if (sc.right != null) this.markBceIndexInNode(sc.right, idxPtr, idxLen, startVal, bounds, depth + 1);
          if (sc.nameLen == idxLen && bytesSliceEqual(sc.namePtr, idxLen, idxPtr, idxLen)) {
            return; // Shadowed `i` for the rest of this block
          }
        } else {
          this.markBceIndexInNode(sc, idxPtr, idxLen, startVal, bounds, depth + 1);
        }
        sc = sc.next;
      }
      return;
    }
    if (k == NodeKind.Index) {
      if (this.matchIndexPlusOffset(n.right, idxPtr, idxLen)) {
        let off = this.tmpBceOff;
        let sum64 = (startVal as i64) + (off as i64);
        let nonNeg = sum64 >= 0 && sum64 <= 2147483647;
        if (nonNeg) {
          let b: BceBound? = bounds;
          while (b != null) {
            if (off <= b.maxOff && this.isBceDataBaseMatch(n.left, b.boundBase)) {
              n.op = 4; // Provably in-bounds: skip check in checkExprIndex and emitIndexAddr
              break;
            }
            b = b.next;
          }
        }
      }
    }
    if (n.left != null) this.markBceIndexInNode(n.left, idxPtr, idxLen, startVal, bounds, depth + 1);
    if (n.right != null) this.markBceIndexInNode(n.right, idxPtr, idxLen, startVal, bounds, depth + 1);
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
        this.markBceIndexInNode(ex, idxPtr, idxLen, startVal, bounds, depth + 1);
        ex = ex.next;
      }
    }
    let ch = n.firstChild;
    while (ch != null) {
      this.markBceIndexInNode(ch, idxPtr, idxLen, startVal, bounds, depth + 1);
      ch = ch.next;
    }
  }

  private bodyAssignsField(n: AstNode?, fieldPtr: usize, fieldLen: i32, depth: i32): bool {
    if (n == null || depth > MAX_OPT_DEPTH) return true;
    let k = n.kind;
    if (k == NodeKind.TypeNamed || k == NodeKind.Param) return false;
    if (k == NodeKind.Assign && n.left != null && n.left.kind == NodeKind.Member) {
      let lhs = n.left;
      if (lhs.nameLen == fieldLen && bytesSliceEqual(lhs.namePtr, fieldLen, fieldPtr, fieldLen)) {
        return true;
      }
    }
    if (k == NodeKind.Unary && (n.op == TK_PLUSPLUS || n.op == TK_MINUSMINUS) &&
        n.left != null && n.left.kind == NodeKind.Member) {
      let lhs = n.left;
      if (lhs.nameLen == fieldLen && bytesSliceEqual(lhs.namePtr, fieldLen, fieldPtr, fieldLen)) {
        return true;
      }
    }
    if (k == NodeKind.Assign && n.left != null && n.left.kind == NodeKind.Unary && n.left.op == TK_STAR) {
      return true;
    }
    if (n.left != null && this.bodyAssignsField(n.left, fieldPtr, fieldLen, depth + 1)) return true;
    if (n.right != null && this.bodyAssignsField(n.right, fieldPtr, fieldLen, depth + 1)) return true;
    if (n.extra != null && this.bodyAssignsField(n.extra, fieldPtr, fieldLen, depth + 1)) return true;
    let ch = n.firstChild;
    while (ch != null) {
      if (this.bodyAssignsField(ch, fieldPtr, fieldLen, depth + 1)) return true;
      ch = ch.next;
    }
    return false;
  }

  private filterValidBceBounds(
    rawBounds: BceBound?,
    idxPtr: usize,
    idxLen: i32,
    body: AstNode,
    mutHead: ReadIdent?
  ): BceBound? {
    let out: BceBound? = null;
    let b = rawBounds;
    while (b != null) {
      let rootId = this.bceBaseRootIdent(b.boundBase);
      let ok = rootId != null;
      if (ok && rootId != null) {
        if (this.hasIdentInList(this.addrTakenHead, rootId.namePtr, rootId.nameLen)) ok = false;
        else if (this.countNameDeclsInAst(body, rootId.namePtr, rootId.nameLen, 0) > 0) ok = false;
        else if (this.hasIdentInList(mutHead, rootId.namePtr, rootId.nameLen)) ok = false;
        else if (b.boundBase.kind == NodeKind.Member && this.bodyAssignsField(body, b.boundBase.namePtr, b.boundBase.nameLen, 0)) ok = false;
      }
      if (ok && b.aliasLen > 0) {
        if (this.hasIdentInList(this.addrTakenHead, b.aliasPtr, b.aliasLen)) ok = false;
        else if (this.countNameDeclsInAst(body, b.aliasPtr, b.aliasLen, 0) > 0) ok = false;
        else if (this.hasIdentInList(mutHead, b.aliasPtr, b.aliasLen)) ok = false;
      }
      if (ok) {
        out = optNewBceBound(b.boundBase, b.maxOff, b.aliasPtr, b.aliasLen, out);
      }
      b = b.next;
    }
    return out;
  }

  private elideSingleLoopBce(
    idxPtr: usize,
    idxLen: i32,
    startVal: i32,
    cond: AstNode?,
    body: AstNode?,
    extraMut: AstNode?,
    lenAliases: LenAlias?
  ): void {
    if (cond == null || body == null) return;
    let rawBounds = this.extractBceBounds(cond, idxPtr, idxLen, lenAliases, null);
    if (rawBounds == null) return;
    if (this.hasIdentInList(this.addrTakenHead, idxPtr, idxLen)) return;
    if (nodeHasCall(body, 0) || nodeHasCall(cond, 0)) return;
    if (this.countNameDeclsInAst(body, idxPtr, idxLen, 0) > 0) return;
    if (this.bodyAssignsField(body, "len" as usize, 3, 0)) return;
    let mutHead = this.scanLoopMutated(body, null, 0);
    if (extraMut != null) mutHead = this.scanLoopMutated(extraMut, mutHead, 0);
    if (this.hasIdentInList(mutHead, idxPtr, idxLen)) return;
    let validBounds = this.filterValidBceBounds(rawBounds, idxPtr, idxLen, body, mutHead);
    if (validBounds == null) return;
    this.markBceIndexInNode(body, idxPtr, idxLen, startVal, validBounds, 0);
  }

  private isTrapGuardIf(stmt: AstNode): AstNode? {
    if (stmt.kind != NodeKind.If || stmt.extra != null) return null;
    let cond = stmt.left;
    let thenBlk = stmt.right;
    if (cond == null || cond.kind != NodeKind.Unary || cond.op != TK_BANG || cond.left == null) return null;
    if (thenBlk == null || thenBlk.kind != NodeKind.Block) return null;
    let st = thenBlk.firstChild;
    if (st == null || st.next != null || st.kind != NodeKind.ExprStmt || st.left == null) return null;
    let call = st.left;
    if (call.kind != NodeKind.Call || call.left == null || call.left.kind != NodeKind.Ident) return null;
    if (call.left.nameLen == 6 && bytesSliceEqual(call.left.namePtr, 6, "__trap" as usize, 6)) {
      return cond.left;
    }
    return null;
  }

  private hasNonNegBound(cond: AstNode, idxPtr: usize, idxLen: i32): bool {
    if (cond.kind == NodeKind.Binary && cond.op == TK_ANDAND) {
      if (cond.left != null && this.hasNonNegBound(cond.left, idxPtr, idxLen)) return true;
      if (cond.right != null && this.hasNonNegBound(cond.right, idxPtr, idxLen)) return true;
      return false;
    }
    if (cond.kind == NodeKind.Binary) {
      let l = cond.left;
      let r = cond.right;
      if (l == null || r == null) return false;
      if (l.kind == NodeKind.Ident && bytesSliceEqual(l.namePtr, l.nameLen, idxPtr, idxLen) && isConstI32(r)) {
        if (cond.op == TK_GTE && r.intVal >= 0) return true;
        if (cond.op == TK_GT && r.intVal >= -1) return true;
      }
      if (r.kind == NodeKind.Ident && bytesSliceEqual(r.namePtr, r.nameLen, idxPtr, idxLen) && isConstI32(l)) {
        if (cond.op == TK_LTE && l.intVal >= 0) return true;
        if (cond.op == TK_LT && l.intVal >= -1) return true;
      }
    }
    return false;
  }

  private findContractBoundedIdx(cond: AstNode, idxPtrOut: usize*, idxLenOut: i32*): bool {
    if (cond.kind == NodeKind.Binary && cond.op == TK_ANDAND) {
      if (cond.left != null && this.findContractBoundedIdx(cond.left, idxPtrOut, idxLenOut)) return true;
      if (cond.right != null && this.findContractBoundedIdx(cond.right, idxPtrOut, idxLenOut)) return true;
      return false;
    }
    if (cond.kind == NodeKind.Binary) {
      let l = cond.left;
      let r = cond.right;
      if (l != null && r != null) {
        if (l.kind == NodeKind.Ident && isConstI32(r) &&
            ((cond.op == TK_GTE && r.intVal >= 0) || (cond.op == TK_GT && r.intVal >= -1))) {
          unsafe { idxPtrOut[0] = l.namePtr;
          idxLenOut[0] = l.nameLen; }
          return true;
        }
        if (r.kind == NodeKind.Ident && isConstI32(l) &&
            ((cond.op == TK_LTE && l.intVal >= 0) || (cond.op == TK_LT && l.intVal >= -1))) {
          unsafe { idxPtrOut[0] = r.namePtr;
          idxLenOut[0] = r.nameLen; }
          return true;
        }
      }
    }
    return false;
  }

  private elideLoopBoundsChecks(node: AstNode?, lenAliases: LenAlias?, depth: i32): void {
    if (node == null || depth > MAX_OPT_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.TypeNamed || k == NodeKind.Param) return;
    if (k == NodeKind.For) {
      let init = node.extra;
      let idxPtr: usize = 0;
      let idxLen: i32 = 0;
      let startVal: i32 = 0;
      if (init != null && init.kind == NodeKind.Let && init.right != null && isConstI32(init.right) && init.right.intVal >= 0) {
        idxPtr = init.namePtr;
        idxLen = init.nameLen;
        startVal = init.right.intVal;
      } else if (
        init != null &&
        init.kind == NodeKind.Assign &&
        init.op == TK_EQ &&
        init.left != null &&
        init.left.kind == NodeKind.Ident &&
        init.right != null &&
        isConstI32(init.right) &&
        init.right.intVal >= 0
      ) {
        idxPtr = init.left.namePtr;
        idxLen = init.left.nameLen;
        startVal = init.right.intVal;
      }
      if (idxLen > 0 && this.isStepPlusOne(node.right, idxPtr, idxLen)) {
        this.elideSingleLoopBce(idxPtr, idxLen, startVal, node.left, node.firstChild, null, lenAliases);
      }
      let innerAliases = lenAliases;
      if (idxLen > 0) innerAliases = this.invalidateLenAliases(innerAliases, idxPtr, idxLen, false);
      if (node.firstChild != null) innerAliases = this.invalidateLenAliasesForStmt(node.firstChild, innerAliases);
      this.elideLoopBoundsChecks(node.firstChild, innerAliases, depth + 1);
      return;
    }
    if (k == NodeKind.Block) {
      let prev: AstNode? = null;
      let prevWhileInit: AstNode? = null;
      let curAliases: LenAlias? = lenAliases;
      let c = node.firstChild;
      while (c != null) {
        if (c.kind == NodeKind.While && prevWhileInit != null && c.right != null && c.right.kind == NodeKind.Block) {
          let wBody = c.right;
          let initNode = prevWhileInit;
          let idxPtr: usize = 0;
          let idxLen: i32 = 0;
          let startVal: i32 = 0;
          if (initNode.kind == NodeKind.Let && initNode.right != null && isConstI32(initNode.right) && initNode.right.intVal >= 0) {
            idxPtr = initNode.namePtr;
            idxLen = initNode.nameLen;
            startVal = initNode.right.intVal;
          } else if (
            initNode.kind == NodeKind.ExprStmt &&
            initNode.left != null &&
            initNode.left.kind == NodeKind.Assign &&
            initNode.left.op == TK_EQ &&
            initNode.left.left != null &&
            initNode.left.left.kind == NodeKind.Ident &&
            initNode.left.right != null &&
            isConstI32(initNode.left.right) &&
            initNode.left.right.intVal >= 0
          ) {
            idxPtr = initNode.left.left.namePtr;
            idxLen = initNode.left.left.nameLen;
            startVal = initNode.left.right.intVal;
          }
          if (idxLen > 0) {
            let lastStmt: AstNode? = null;
            let sc = wBody.firstChild;
            while (sc != null) {
              lastStmt = sc;
              sc = sc.next;
            }
            if (lastStmt != null && lastStmt.kind == NodeKind.ExprStmt && this.isStepPlusOne(lastStmt.left, idxPtr, idxLen)) {
              let rawBounds = this.extractBceBounds(c.left, idxPtr, idxLen, curAliases, null);
              if (
                rawBounds != null &&
                !this.hasIdentInList(this.addrTakenHead, idxPtr, idxLen) &&
                !nodeHasCall(wBody, 0) &&
                !nodeHasCall(c.left, 0) &&
                this.countNameDeclsInAst(wBody, idxPtr, idxLen, 0) == 0 &&
                !this.bodyAssignsField(wBody, "len" as usize, 3, 0)
              ) {
                let sCheck = wBody.firstChild;
                let mutHead: ReadIdent? = null;
                while (sCheck != null) {
                  if (sCheck != lastStmt) {
                    mutHead = this.scanLoopMutated(sCheck, mutHead, 0);
                  }
                  sCheck = sCheck.next;
                }
                if (!this.hasIdentInList(mutHead, idxPtr, idxLen)) {
                  let validBounds = this.filterValidBceBounds(rawBounds, idxPtr, idxLen, wBody, mutHead);
                  if (validBounds != null) {
                    this.markBceIndexInNode(wBody, idxPtr, idxLen, startVal, validBounds, 0);
                  }
                }
              }
            }
          }
        }
        // Contract-driven BCE: `if (!(0 <= idx && idx < a.len)) { __trap(); }` proves `a[idx]` in subsequent statements.
        let trapCond = this.isTrapGuardIf(c);
        if (trapCond != null) {
          unsafe { let iPtrBuf = scratchAlloc(8) as usize*;
          let iLenBuf = scratchAlloc(4) as i32*;
          iPtrBuf[0] = 0;
          iLenBuf[0] = 0;
          if (this.findContractBoundedIdx(trapCond, iPtrBuf, iLenBuf) && iLenBuf[0] > 0) {
            let iPtr = iPtrBuf[0];
            let iLen = iLenBuf[0];
            if (this.hasNonNegBound(trapCond, iPtr, iLen) && !this.hasIdentInList(this.addrTakenHead, iPtr, iLen)) {
              let rawB = this.extractBceBounds(trapCond, iPtr, iLen, curAliases, null);
              if (rawB != null) {
                let sNext = c.next;
                while (sNext != null) {
                  if (nodeHasCall(sNext, 0) || this.bodyAssignsField(sNext, "len" as usize, 3, 0)) break;
                  let mHead = this.scanLoopMutated(sNext, null, 0);
                  if (this.hasIdentInList(mHead, iPtr, iLen)) break;
                  let vBounds = this.filterValidBceBounds(rawB, iPtr, iLen, sNext, mHead);
                  if (vBounds != null) {
                    this.markBceIndexInNode(sNext, iPtr, iLen, 0, vBounds, 0);
                  }
                  sNext = sNext.next;
                }
              }
            }
          } }
        }
        this.elideLoopBoundsChecks(c, curAliases, depth + 1);
        curAliases = this.invalidateLenAliasesForStmt(c, curAliases);
        if (
          c.kind == NodeKind.Let &&
          !c.isLetDestructure() &&
          !c.isLetOwned() &&
          c.extra == null &&
          c.namePtr != 0 &&
          c.nameLen > 0 &&
          c.right != null &&
          c.right.kind == NodeKind.Member &&
          c.right.nameLen == 3 &&
          bytesSliceEqual(c.right.namePtr, 3, "len" as usize, 3) &&
          !this.isMutated(c.namePtr, c.nameLen) &&
          !this.hasIdentInList(this.addrTakenHead, c.namePtr, c.nameLen)
        ) {
          let base = c.right.left;
          let rootId = this.bceBaseRootIdent(base);
          if (base != null && rootId != null && !this.hasIdentInList(this.addrTakenHead, rootId.namePtr, rootId.nameLen)) {
            curAliases = optNewLenAlias(c.namePtr, c.nameLen, base, curAliases);
          }
        }
        // Track preceding `let i = c;` / `i = c;` across hoisted pure `let` bindings (e.g. `let __ms_licm_0 = s.len;`).
        let cRight = c.right;
        if (c.kind == NodeKind.Let && cRight != null && isConstI32(cRight) && cRight.intVal >= 0) {
          prevWhileInit = c;
        } else if (
          c.kind == NodeKind.ExprStmt &&
          c.left != null &&
          c.left.kind == NodeKind.Assign &&
          c.left.op == TK_EQ &&
          c.left.left != null &&
          c.left.left.kind == NodeKind.Ident &&
          c.left.right != null &&
          isConstI32(c.left.right) &&
          c.left.right.intVal >= 0
        ) {
          prevWhileInit = c;
        } else if (
          c.kind == NodeKind.Let &&
          !c.isLetDestructure() &&
          !c.isLetOwned() &&
          c.extra == null &&
          cRight != null &&
          (
            isPureExpr(cRight, 0) ||
            (cRight.kind == NodeKind.Member && cRight.left != null && cRight.left.kind == NodeKind.Ident)
          )
        ) {
          // Preserve `prevWhileInit` unless this let shadows the index variable.
          if (prevWhileInit != null) {
            let initPtr: usize = 0;
            let initLen: i32 = 0;
            if (prevWhileInit.kind == NodeKind.Let) {
              initPtr = prevWhileInit.namePtr;
              initLen = prevWhileInit.nameLen;
            } else if (prevWhileInit.left != null && prevWhileInit.left.left != null) {
              initPtr = prevWhileInit.left.left.namePtr;
              initLen = prevWhileInit.left.left.nameLen;
            }
            if (initLen > 0 && c.nameLen == initLen && bytesSliceEqual(c.namePtr, initLen, initPtr, initLen)) {
              prevWhileInit = null;
            }
          }
        } else {
          prevWhileInit = null;
        }
        prev = c;
        c = c.next;
      }
      return;
    }
    if (node.left != null) this.elideLoopBoundsChecks(node.left, lenAliases, depth + 1);
    if (node.right != null) this.elideLoopBoundsChecks(node.right, lenAliases, depth + 1);
    if (node.firstChild != null) {
      let ch: AstNode? = node.firstChild;
      while (ch != null) {
        this.elideLoopBoundsChecks(ch, lenAliases, depth + 1);
        ch = ch.next;
      }
    }
  }

  private collectAllDeclsInNode(node: AstNode?, head: ReadIdent?, depth: i32): ReadIdent? {
    if (node == null || depth > MAX_OPT_DEPTH) return head;
    let out = head;
    let k = node.kind;
    if (k == NodeKind.TypeNamed || k == NodeKind.Param) return out;
    if (k == NodeKind.Let) {
      if (node.isLetDestructure()) {
        out = this.collectPatternIdents(node.firstChild, out, depth + 1);
      } else {
        out = this.addIdentUnique(out, node.namePtr, node.nameLen);
      }
    } else if (k == NodeKind.ForIn) {
      out = this.addIdentUnique(out, node.namePtr, node.nameLen);
      if (node.op != 0) {
        out = this.collectPatternIdents(node.firstChild, out, depth + 1);
      }
    } else if (k == NodeKind.Try && node.right != null) {
      out = this.addIdentUnique(out, node.namePtr, node.nameLen);
    } else if (k == NodeKind.Match) {
      let arm = node.firstChild;
      while (arm != null) {
        out = this.collectPatternIdents(arm.left, out, depth + 1);
        arm = arm.next;
      }
    } else if (k == NodeKind.Lambda) {
      let p = node.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param) out = this.addIdentUnique(out, p.namePtr, p.nameLen);
        p = p.next;
      }
    }
    if (node.left != null) out = this.collectAllDeclsInNode(node.left, out, depth + 1);
    if (node.right != null) out = this.collectAllDeclsInNode(node.right, out, depth + 1);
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
        out = this.collectAllDeclsInNode(ex, out, depth + 1);
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      out = this.collectAllDeclsInNode(ch, out, depth + 1);
      ch = ch.next;
    }
    return out;
  }

  private scanLambdaCaptures(node: AstNode?, localScope: ReadIdent?, depth: i32): void {
    if (node == null || depth > MAX_OPT_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.TypeNamed || k == NodeKind.Param) return;
    if (k == NodeKind.Ident) {
      if (!this.hasIdentInList(localScope, node.namePtr, node.nameLen)) {
        this.capturedHead = this.addIdentUnique(this.capturedHead, node.namePtr, node.nameLen);
      }
      return;
    }
    if (k == NodeKind.Let) {
      if (node.right != null) this.scanLambdaCaptures(node.right, localScope, depth + 1);
      return;
    }
    if (k == NodeKind.ForIn) {
      if (node.left != null) this.scanLambdaCaptures(node.left, localScope, depth + 1);
      if (node.right != null) this.scanLambdaCaptures(node.right, localScope, depth + 1);
      return;
    }
    if (k == NodeKind.Lambda) {
      let inner = localScope;
      let p = node.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param) inner = this.addIdentUnique(inner, p.namePtr, p.nameLen);
        p = p.next;
      }
      inner = this.collectAllDeclsInNode(node.right, inner, depth + 1);
      if (node.right != null) this.scanLambdaCaptures(node.right, inner, depth + 1);
      return;
    }
    if (node.left != null) this.scanLambdaCaptures(node.left, localScope, depth + 1);
    if (node.right != null) this.scanLambdaCaptures(node.right, localScope, depth + 1);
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
        this.scanLambdaCaptures(ex, localScope, depth + 1);
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      this.scanLambdaCaptures(ch, localScope, depth + 1);
      ch = ch.next;
    }
  }

  private findLambdasForCapture(node: AstNode?, depth: i32): void {
    if (node == null || depth > MAX_OPT_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.TypeNamed || k == NodeKind.Param) return;
    if (k == NodeKind.Lambda) {
      let inner: ReadIdent? = null;
      let p = node.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param) inner = this.addIdentUnique(inner, p.namePtr, p.nameLen);
        p = p.next;
      }
      inner = this.collectAllDeclsInNode(node.right, inner, depth + 1);
      if (node.right != null) this.scanLambdaCaptures(node.right, inner, depth + 1);
      return;
    }
    if (node.left != null) this.findLambdasForCapture(node.left, depth + 1);
    if (node.right != null) this.findLambdasForCapture(node.right, depth + 1);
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
        this.findLambdasForCapture(ex, depth + 1);
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      this.findLambdasForCapture(ch, depth + 1);
      ch = ch.next;
    }
  }

  private scanGlobalMutationsNode(node: AstNode?, localScope: ReadIdent?, depth: i32): void {
    if (node == null || depth > MAX_OPT_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.TypeNamed || k == NodeKind.Param) return;
    if (k == NodeKind.Assign) {
      let cur = node.left;
      let steps = 0;
      while (cur != null && steps < 64) {
        if (cur.kind == NodeKind.Ident) {
          if (
            this.hasGlobalDecl(cur.namePtr, cur.nameLen) &&
            !this.hasIdentInList(localScope, cur.namePtr, cur.nameLen)
          ) {
            this.addToReadBuckets(this.mutatedGlobalBuckets, OPT_SMALL_MASK, cur.namePtr, cur.nameLen);
          }
          break;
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
          break;
        }
      }
    } else if (k == NodeKind.Unary && (node.op == TK_AMP || node.op == TK_PLUSPLUS || node.op == TK_MINUSMINUS)) {
      let cur = node.left;
      let steps = 0;
      while (cur != null && steps < 64) {
        if (cur.kind == NodeKind.Ident) {
          if (
            this.hasGlobalDecl(cur.namePtr, cur.nameLen) &&
            !this.hasIdentInList(localScope, cur.namePtr, cur.nameLen)
          ) {
            this.addToReadBuckets(this.mutatedGlobalBuckets, OPT_SMALL_MASK, cur.namePtr, cur.nameLen);
            if (node.op == TK_AMP) {
              this.addToReadBuckets(this.addrTakenGlobalBuckets, OPT_SMALL_MASK, cur.namePtr, cur.nameLen);
            }
          }
          break;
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
          break;
        }
      }
    }
    if (node.left != null) this.scanGlobalMutationsNode(node.left, localScope, depth + 1);
    if (node.right != null) this.scanGlobalMutationsNode(node.right, localScope, depth + 1);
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
        this.scanGlobalMutationsNode(ex, localScope, depth + 1);
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      this.scanGlobalMutationsNode(ch, localScope, depth + 1);
      ch = ch.next;
    }
  }

  private scanAllGlobalMutations(): void {
    this.mutatedGlobalBuckets = optAllocZeroBuckets(OPT_SMALL_BUCKETS);
    this.addrTakenGlobalBuckets = optAllocZeroBuckets(OPT_SMALL_BUCKETS);
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Fn && d.right != null && (d.op & DECL_FLAG_DECLARE) == 0) {
        let localScope: ReadIdent? = null;
        let p = d.firstChild;
        while (p != null) {
          if (p.kind == NodeKind.Param) {
            localScope = this.addIdentUnique(localScope, p.namePtr, p.nameLen);
          }
          p = p.next;
        }
        localScope = this.collectAllDeclsInNode(d.right, localScope, 0);
        this.scanGlobalMutationsNode(d.right, localScope, 0);
      } else if (d.kind == NodeKind.GlobalLet && d.right != null) {
        this.scanGlobalMutationsNode(d.right, null, 0);
      } else if (d.kind == NodeKind.ExprStmt && d.left != null) {
        this.scanGlobalMutationsNode(d.left, null, 0);
      }
      cur = d.next;
    }
  }

  private findConstArray(namePtr: usize, nameLen: i32): ConstArrayBinding? {
    let cur = this.constGlobalArrays;
    while (cur != null) {
      if (cur.len == nameLen && bytesSliceEqual(cur.ptr, cur.len, namePtr, nameLen)) {
        return cur;
      }
      cur = cur.next;
    }
    return null;
  }

  private tryFoldConstArrayIndex(n: AstNode, bindings: ConstBinding?): bool {
    if (n.kind != NodeKind.Index) return false;
    let base = n.left;
    let idxNode = n.right;
    if (base == null || base.kind != NodeKind.Ident || idxNode == null || !isConstI32(idxNode)) return false;
    let lb = this.findBinding(bindings, base.namePtr, base.nameLen);
    if (lb != null && lb.isLocal != 0) return false;
    let arrEntry = this.findConstArray(base.namePtr, base.nameLen);
    if (arrEntry == null) return false;
    let idx = idxNode.intVal;
    if (idx < 0 || idx >= arrEntry.elemCount) return false;
    let cur = arrEntry.arrNode.firstChild;
    let i = 0;
    while (cur != null && i < idx) {
      cur = cur.next;
      i += 1;
    }
    if (cur == null) return false;
    if (isConstI32OrU32(cur)) {
      setIntInPlace(n, cur.intVal);
      n.intVal64 = cur.intVal64;
      return true;
    }
    if (cur.kind == NodeKind.Bool) {
      setBoolInPlace(n, cur.intVal);
      return true;
    }
    if (arrEntry.allowFloat != 0 && cur.kind == NodeKind.Float && isFiniteF64(cur.getFloatVal())) {
      setFloatInPlace(n, cur.getFloatVal());
      return true;
    }
    return false;
  }

  private evalConstExpr(
    n: AstNode?,
    constBindings: ConstBinding?,
    allowFloat: bool,
    depth: i32
  ): bool {
    if (n == null || depth > MAX_OPT_DEPTH) return false;
    let k = n.kind;
    if (k == NodeKind.Int) return isConstI32(n);
    if (k == NodeKind.Bool) return true;
    if (k == NodeKind.Float) return allowFloat && n.resolvedType != TY_F32 && isFiniteF64(n.getFloatVal());
    if (k == NodeKind.Ident) {
      let b = this.findConst(constBindings, n.namePtr, n.nameLen);
      if (b == null) return false;
      if (b.kind == CONST_INT) {
        setIntInPlace(n, b.intVal);
        return true;
      }
      if (b.kind == CONST_BOOL) {
        setBoolInPlace(n, b.intVal);
        return true;
      }
      if (b.kind == CONST_FLOAT && allowFloat && isFiniteF64(b.floatVal)) {
        setFloatInPlace(n, b.floatVal);
        return true;
      }
      return false;
    }
    if (k == NodeKind.Unary) {
      let op = n.op;
      if (op != TK_MINUS && op != TK_PLUS && op != TK_TILDE && op != TK_BANG) return false;
      if (n.left == null) return false;
      let changed = this.evalConstExpr(n.left, constBindings, allowFloat, depth + 1);
      let prevKind = n.kind;
      this.foldUnary(n, allowFloat && n.resolvedType != TY_F32);
      return changed || n.kind != prevKind;
    }
    if (k == NodeKind.Binary) {
      let op = n.op;
      if (n.left == null || n.right == null) return false;
      let changedL = this.evalConstExpr(n.left, constBindings, allowFloat, depth + 1);
      let ln = n.left;
      if (ln != null && ln.kind == NodeKind.Bool) {
        if (op == TK_ANDAND && ln.intVal == 0 && !exprHasCallOrAssign(n.right, 0)) {
          setBoolInPlace(n, 0);
          return true;
        }
        if (op == TK_OROR && ln.intVal != 0 && !exprHasCallOrAssign(n.right, 0)) {
          setBoolInPlace(n, 1);
          return true;
        }
      }
      let changedR = this.evalConstExpr(n.right, constBindings, allowFloat, depth + 1);
      let prevKind = n.kind;
      this.foldBinary(n, allowFloat && n.resolvedType != TY_F32);
      return changedL || changedR || n.kind != prevKind;
    }
    if (k == NodeKind.Ternary) {
      if (n.left == null) return false;
      let changedC = this.evalConstExpr(n.left, constBindings, allowFloat, depth + 1);
      let cond = n.left;
      if (cond != null && cond.kind == NodeKind.Bool) {
        let chosen = n.right if cond.intVal != 0 else n.extra;
        if (chosen != null) {
          this.evalConstExpr(chosen, constBindings, allowFloat, depth + 1);
          replaceNodeInPlacePreserveNext(n, chosen);
          return true;
        }
      }
      return changedC;
    }
    if (k == NodeKind.Index) {
      if (n.right != null) {
        this.evalConstExpr(n.right, constBindings, false, depth + 1);
      }
      return this.tryFoldConstArrayIndex(n, constBindings);
    }
    return false;
  }

  private evalConstGlobals(): void {
    this.scanAllGlobalMutations();
    this.constGlobalArrays = null;
    let constBindings: ConstBinding? = null;
    let pass = 0;
    while (pass < 8) {
      let changed = false;
      let cur = this.prog.firstChild;
      while (cur != null) {
        let d = cur;
        if (
          d.kind == NodeKind.GlobalLet &&
          d.intVal == 1 &&
          d.right != null &&
          d.namePtr != 0 &&
          d.nameLen > 0 &&
          !this.hasInReadBuckets(this.mutatedGlobalBuckets, OPT_SMALL_MASK, d.namePtr, d.nameLen) &&
          !this.hasInReadBuckets(this.addrTakenGlobalBuckets, OPT_SMALL_MASK, d.namePtr, d.nameLen)
        ) {
          let rhs = d.right;
          let tyHint = inferTypeHintFromTypeNode(d.typeNode);
          if (rhs.kind == NodeKind.ArrayLit) {
            if (this.findConstArray(d.namePtr, d.nameLen) == null) {
              let arrAllowFloat = true;
              if (d.typeNode != null && d.typeNode.firstChild != null) {
                if (inferTypeHintFromTypeNode(d.typeNode.firstChild) == HINT_F32) {
                  arrAllowFloat = false;
                }
              }
              let allConst = true;
              let elemCount = 0;
              let elem = rhs.firstChild;
              while (elem != null) {
                if (elem.kind == NodeKind.Spread) {
                  allConst = false;
                  break;
                }
                if (this.evalConstExpr(elem, constBindings, arrAllowFloat, 0)) {
                  changed = true;
                }
                let okElem = (
                  isConstI32OrU32(elem) ||
                  elem.kind == NodeKind.Bool ||
                  (arrAllowFloat && elem.kind == NodeKind.Float && isFiniteF64(elem.getFloatVal()))
                );
                if (!okElem) allConst = false;
                elemCount += 1;
                elem = elem.next;
              }
              if (allConst && elemCount > 0) {
                this.constGlobalArrays = optNewConstArrayBinding(
                  d.namePtr,
                  d.nameLen,
                  rhs,
                  elemCount,
                  1 if arrAllowFloat else 0,
                  this.constGlobalArrays
                );
                changed = true;
              }
            }
          } else if (this.findConst(constBindings, d.namePtr, d.nameLen) == null) {
            let allowFloat = tyHint == HINT_FLOAT || tyHint == HINT_UNKNOWN;
            let allowFloatExpr = tyHint != HINT_F32;
            let allowInt = tyHint == HINT_I32 || tyHint == HINT_UNKNOWN || isConstInt32TypeNode(d.typeNode);
            let allowBool = tyHint == HINT_BOOL || tyHint == HINT_UNKNOWN;
            if (this.evalConstExpr(rhs, constBindings, allowFloatExpr, 0)) {
              changed = true;
            }
            if (isConstI32(rhs) && allowInt) {
              let savedHint = HINT_I32 if (tyHint == HINT_I32 || tyHint == HINT_UNKNOWN) else tyHint;
              constBindings = optNewConstBinding(d.namePtr, d.nameLen, CONST_INT, rhs.intVal, 0.0, 0, 0, 0, savedHint, constBindings);
              changed = true;
            } else if (rhs.kind == NodeKind.Bool && allowBool) {
              constBindings = optNewConstBinding(d.namePtr, d.nameLen, CONST_BOOL, 1 if rhs.intVal != 0 else 0, 0.0, 0, 0, 0, HINT_BOOL, constBindings);
              changed = true;
            } else if (rhs.kind == NodeKind.Float && allowFloat && isFiniteF64(rhs.getFloatVal())) {
              constBindings = optNewConstBinding(d.namePtr, d.nameLen, CONST_FLOAT, 0, rhs.getFloatVal(), 0, 0, 0, HINT_FLOAT, constBindings);
              changed = true;
            } else if (isConstI32(rhs) && tyHint == HINT_FLOAT) {
              let fv = rhs.intVal as f64;
              constBindings = optNewConstBinding(d.namePtr, d.nameLen, CONST_FLOAT, 0, fv, 0, 0, 0, HINT_FLOAT, constBindings);
              changed = true;
            }
          }
        }
        cur = d.next;
      }
      if (!changed) break;
      pass += 1;
    }
    // Prepend folded scalar const bindings onto `this.globalTypeBindings`.
    // Keep non-`i32` integer consts (`isize`/`usize`/`u32`) out of function-body
    // literal propagation so replacing `CTRL_HEADS_OFFSET: usize` doesn't narrow to `i32`.
    let cb = constBindings;
    while (cb != null) {
      if (cb.kind == CONST_INT && cb.typeHint != HINT_I32) {
        cb = cb.next;
        continue;
      }
      this.addGlobalBinding(cb.ptr, cb.len, cb.kind, cb.intVal, cb.floatVal, cb.typeHint);
      cb = cb.next;
    }
  }

  private collectTopLevel(): void {
    this.topDeclBuckets = optAllocZeroBuckets(OPT_TOP_BUCKETS);
    this.globalDeclBuckets = optAllocZeroBuckets(OPT_SMALL_BUCKETS);
    this.structDeclBuckets = optAllocZeroBuckets(OPT_SMALL_BUCKETS);
    this.fnRetHintBuckets = optAllocZeroBuckets(OPT_FN_BUCKETS);
    this.globalBindingBuckets = optAllocZeroBuckets(OPT_SMALL_BUCKETS);
    this.globalBindingsReady = false;
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let k = d.kind;
      if (d.namePtr != 0 && d.nameLen > 0) {
        this.addTopDecl(d.namePtr, d.nameLen);
      }
      if (k == NodeKind.Struct && d.namePtr != 0 && d.nameLen > 0) {
        this.addStructDecl(d.namePtr, d.nameLen);
      }
      if (k == NodeKind.GlobalLet && d.namePtr != 0 && d.nameLen > 0) {
        this.addGlobalDecl(d.namePtr, d.nameLen);
        let gHint = inferTypeHintFromTypeNode(d.typeNode);
        if (gHint == HINT_UNKNOWN && d.right != null) {
          gHint = this.inferExprTypeHint(d.right, null, 0);
        }
        this.addGlobalBinding(d.namePtr, d.nameLen, CONST_NONE, 0, 0.0, gHint);
      } else if (k == NodeKind.Fn && d.namePtr != 0 && d.nameLen > 0) {
        let rHint = inferTypeHintFromTypeNode(d.extra);
        this.addFnRetHint(d.namePtr, d.nameLen, rHint);
      }
      cur = d.next;
    }
  }

  public run(): void {
    let progMark = scratchMark();
    this.collectTopLevel();
    this.evalConstGlobals();
    this.globalBindingsReady = true;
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
        let fnScMark = scratchMark();
        this.mutatedBuckets = optAllocZeroBuckets(OPT_LOCAL_BUCKETS);
        this.addrTakenHead = null;
        this.capturedHead = null;
        this.nullableOrPtrHead = null;
        this.nonNullBaseHead = null;
        this.declaredBuckets = optAllocZeroBuckets(OPT_LOCAL_BUCKETS);
        this.paramHead = null;
        this.curFnBody = d.right;
        let fnBindings: ConstBinding? = null;
        let p = d.firstChild;
        while (p != null) {
          if (p.kind == NodeKind.Param && p.namePtr != 0 && p.nameLen > 0) {
            this.addDeclared(p.namePtr, p.nameLen);
            this.addParam(p.namePtr, p.nameLen);
            if (isTypeNodeNullableOrPtr(p.typeNode)) {
              this.nullableOrPtrHead = this.addIdentUnique(this.nullableOrPtrHead, p.namePtr, p.nameLen);
            } else if (
              (p.nameLen == 4 && bytesSliceEqual(p.namePtr, 4, "this" as usize, 4)) ||
              isTypeNodeSliceOrArray(p.typeNode) ||
              (p.typeNode != null && p.typeNode.kind == NodeKind.TypeNamed && this.hasStructDecl(p.typeNode.namePtr, p.typeNode.nameLen))
            ) {
              this.nonNullBaseHead = this.addIdentUnique(this.nonNullBaseHead, p.namePtr, p.nameLen);
            }
            fnBindings = optNewConstBinding(p.namePtr, p.nameLen, CONST_NONE, 0, 0.0, 0, 0, 1, inferTypeHintFromTypeNode(p.typeNode), fnBindings);
          }
          p = p.next;
        }
        this.fnTypeHints = fnBindings;
        this.scanMutatedNode(d.right, 0);
        this.findLambdasForCapture(d.right, 0);
        this.optStmt(d.right, fnBindings, 0);
        this.hoistLoopInvariants(d.right, 0);
        this.elideLoopBoundsChecks(d.right, null, 0);
        let pass = 0;
        while (pass < 32) {
          let readScMark = scratchMark();
          this.readBuckets = optAllocZeroBuckets(OPT_LOCAL_BUCKETS);
          this.scanReadsNode(d.right, 0);
          let didElim = this.eliminateDeadLets(d.right, this.fnTypeHints, 0);
          scratchReset(readScMark);
          this.readBuckets = 0;
          if (!didElim) break;
          pass += 1;
        }
        scratchReset(fnScMark);
      }
      cur = d.next;
    }
    scratchReset(progMark);
  }
}

export function optimizeProgram(prog: AstNode): void {
  let pass = new OptPass(prog);
  pass.run();
}
