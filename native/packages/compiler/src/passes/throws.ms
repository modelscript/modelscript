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
//   * `expr catch (e) { block }` hoists `let __tryN = expr; if (__tryN.isErr) { let e = __tryN.error; block }`
//     and evaluates to `__tryN.value`.
//   * `expr catch fallback` hoists `let __tryN = expr; let __valN = __tryN.value; if (__tryN.isErr) { __valN = fallback; }`
//     and evaluates to `__valN`.
//   * `try { body } catch (e) { handler }` lowers to a single-iteration `while (true) { body; break; }` with caught flag & error slot
//     so `defer` runs on exit and thrown errors jump cleanly to `handler`.
//
// Runs after monomorphization / virtual-dispatch and before interface-values / value-structs / defer / checker.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  DIAG_FORMAT_TEXT,
  diagAttachCode,
  diagAttachFix,
  diagAttachHelp,
  diagErrorAtFileIdSpan,
  diagGetFormat,
} from "../diag";
import { detectUnhandledThrowsHabit, emitHabitHelp } from "../check/habit-detectors";
import { cloneTypeNode } from "../ir/clone";
import { freshIndexedName, joinTypeMethodName } from "../ir/names";
import { TK_ANDAND, TK_EQ, TK_EQEQ, TK_GTE, TK_LT, TK_OROR, TK_PLUS } from "../parse/tokens";
import {
  AstNode,
  DECL_FLAG_EXPORT,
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
import { findConcreteDecl, findConcreteMethodDecl, fnScopePrewarm, inferExprTypeNodeRef, monoIdxAdd, monoIdxBuild, monoIdxClear } from "./monomorph";
import { canonicalUnionStructName, isErrorTypeCompatible, isUnionTypeNode, mangleTypeKey } from "./unions";

const ERR_TRACE_CAP: i32 = 16;
let gEmitErrorTrace: bool = false;

export function setEmitErrorTrace(enabled: bool): void {
  gEmitErrorTrace = enabled;
}

export function getEmitErrorTrace(): bool {
  return gEmitErrorTrace;
}

function stripModulePrefix(name: String): String {
  let len = name.len as i32;
  unsafe { if (len < 4 || (name.data[0] as i32) != '_' || (name.data[1] as i32) != 'm') return name; }
  let i = 2;
  while (i < len) {
    unsafe { let ch = name.data[i] as i32;
    if (ch >= '0' && ch <= '9') {
      i += 1;
    } else {
      break;
    } }
  }
  unsafe { if (i > 2 && i < len - 1 && (name.data[i] as i32) == '_') {
    return name.slice((i + 1) as isize, name.len);
  } }
  return name;
}

function makeTraceGlobalName(prefix: u8*, idx: i32): String {
  let b = new ByteBuffer(32);
  b.writeString(prefix);
  b.writeDecimalI32(idx);
  return b.toView();
}

function makeTraceGlobal(name: String, tyName: u8*, tyLen: i32, line: i32, col: i32): AstNode {
  let g = newNode(NodeKind.GlobalLet, line, col);
  g.setNameView(name);
  g.typeNode = makeType(tyName as usize, tyLen, line, col);
  g.right = makeInt(0, line, col);
  return g;
}

function makeTraceParam(name: u8*, nameLen: i32, tyName: u8*, tyLen: i32, line: i32, col: i32): AstNode {
  let p = newNode(NodeKind.Param, line, col);
  p.namePtr = name as usize;
  p.nameLen = nameLen;
  p.typeNode = makeType(tyName as usize, tyLen, line, col);
  return p;
}

function makeTraceAssign(lhsName: String, rhs: AstNode, line: i32, col: i32): AstNode {
  let asg = newNode(NodeKind.Assign, line, col);
  asg.op = TK_EQ;
  asg.left = makeIdentView(lhsName, line, col);
  asg.right = rhs;
  let es = newNode(NodeKind.ExprStmt, line, col);
  es.left = asg;
  return es;
}

function makeTraceCallStmt(helper: u8*, helperLen: i32, fnName: String, line: i32, col: i32): AstNode {
  let strNode = newNode(NodeKind.Str, line, col);
  strNode.namePtr = fnName.data as usize;
  strNode.nameLen = fnName.len as i32;
  let castPtr = newNode(NodeKind.Cast, line, col);
  castPtr.left = strNode;
  castPtr.typeNode = makeType("usize" as usize, 5, line, col);
  let call = newNode(NodeKind.Call, line, col);
  call.left = makeIdentView(String.new(helper as usize, helperLen as isize), line, col);
  appendChild(call, castPtr);
  appendChild(call, makeInt(fnName.len as i32, line, col));
  let es = newNode(NodeKind.ExprStmt, line, col);
  es.left = call;
  return es;
}

class ErrorReturnSpec {
  name: String;
  next: ErrorReturnSpec?;
}

class ThrowingFunctionInfo {
  fn: AstNode;
  name: String;
  retStruct: String;
  origRetType: AstNode?;
  errType: AstNode?;
  isVoid: i32;
  next: ThrowingFunctionInfo?;
  hashNext: ThrowingFunctionInfo?;
}

class ThrowingTraitMethodInfo {
  traitName: String;
  methodName: String;
  origRetType: AstNode?;
  errType: AstNode?;
  next: ThrowingTraitMethodInfo?;
}

class TryBlockContext {
  caughtVar: String;
  errVar: String;
  hasErrVar: i32;
  didAssignErr: i32;
  ctlVar: String;
  hasCtlVar: i32;
  tryLoopDepth: i32;
  parent: TryBlockContext?;
}

class TempTypeEntry {
  name: String;
  valType: AstNode?;
  isErrRet: i32; // 1 = `__tryN` (type of `name.value`), 0 = `__try_valN` (type of `name`)
  next: TempTypeEntry?;
}

class ThrowingCfrEntry {
  name: String;
  errType: AstNode;
  next: ThrowingCfrEntry?;
}

class HoistList {
  head: AstNode?;
  tail: AstNode?;
}

class ErrTypeItem {
  key: String;
  ty: AstNode;
  next: ErrTypeItem?;
}

function writeTypeIdent(buf: ByteBuffer, ty: AstNode?): void {
  if (ty == null) {
    buf.writeString("void" as u8*);
    return;
  }
  if (isUnionTypeNode(ty)) {
    buf.writeView(canonicalUnionStructName(ty));
    return;
  }
  if (ty.kind == NodeKind.Int) {
    buf.writeDecimalI32(ty.intVal);
    return;
  }
  buf.writeView(ty.nameView());
  let ch = ty.firstChild;
  while (ch != null) {
    buf.writeByte('_' as u8);
    writeTypeIdent(buf, ch);
    ch = ch.next;
  }
  if (ty.right != null) {
    buf.writeString("_r_" as u8*);
    writeTypeIdent(buf, ty.right);
  }
}

function isVoidTypeNode(ty: AstNode?): bool {
  if (ty == null) return true;
  return ty.hasName(String.fromCString("void" as usize));
}

function makeErrRetLiteral(structName: String, isErr: i32, valExpr: AstNode?, errExpr: AstNode?, line: i32, col: i32): AstNode {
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
    if (nm.equals(String.fromCString("bool" as usize))) {
      return makeBool(0, line, col);
    }
    if (
      nm.equals(String.fromCString("i8" as usize)) ||
      nm.equals(String.fromCString("u8" as usize)) ||
      nm.equals(String.fromCString("i16" as usize)) ||
      nm.equals(String.fromCString("u16" as usize)) ||
      nm.equals(String.fromCString("i32" as usize)) ||
      nm.equals(String.fromCString("u32" as usize)) ||
      nm.equals(String.fromCString("i64" as usize)) ||
      nm.equals(String.fromCString("u64" as usize)) ||
      nm.equals(String.fromCString("f32" as usize)) ||
      nm.equals(String.fromCString("f64" as usize)) ||
      nm.equals(String.fromCString("usize" as usize)) ||
      nm.equals(String.fromCString("isize" as usize))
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

function isBoxTrampolineName(name: String): bool {
  return (
    name.startsWith(String.fromCString("_fnw_" as usize)) ||
    name.startsWith(String.fromCString("_lmb_" as usize))
  );
}

function isVdispatchName(name: String): bool {
  let needle = "__vdispatch_" as u8*;
  let nLen = 12;
  let len = name.len as i32;
  if (len < nLen) return false;
  let i = 0;
  while (i <= len - nLen) {
    let ok = true;
    let j = 0;
    while (j < nLen) {
      unsafe { if (name.data[i + j] != needle[j]) { ok = false; break; } }
      j += 1;
    }
    if (ok) return true;
    i += 1;
  }
  return false;
}

function isValueStructType(prog: AstNode, ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (isUnionTypeNode(ty)) return true;
  if (ty.firstChild != null) return false;
  let d = findConcreteDecl(prog, NodeKind.Struct, NodeKind.Struct, ty.namePtr, ty.nameLen);
  if (d == null) return false;
  let a = d.extra;
  while (a != null) {
    if (a.hasName(String.fromCString("reference" as usize))) return false;
    a = a.next;
  }
  return true;
}

function extractCfrF64Slot0(node: AstNode?): AstNode? {
  if (node == null || node.kind != NodeKind.Index) return null;
  let idx = node.right;
  if (idx == null || idx.kind != NodeKind.Int || idx.intVal != 0) return null;
  let ptrCast = node.left;
  if (ptrCast == null || ptrCast.kind != NodeKind.Cast) return null;
  let ptrTy = ptrCast.typeNode;
  if (ptrTy == null || ptrTy.kind != NodeKind.TypeNamed || !ptrTy.hasName(String.fromCString("ptr" as usize))) return null;
  let elemTy = ptrTy.firstChild;
  if (elemTy == null || !elemTy.hasName(String.fromCString("f64" as usize))) return null;
  let inner = ptrCast.left;
  if (inner != null && inner.kind == NodeKind.Cast) {
    inner = inner.left;
  }
  if (inner != null && inner.kind == NodeKind.Ident && inner.nameView().startsWith(String.fromCString("_cfr_" as usize))) {
    return inner;
  }
  return null;
}

function isStmtNodeKind(k: i32): bool {
  return (
    k == NodeKind.Block ||
    k == NodeKind.Let ||
    k == NodeKind.Return ||
    k == NodeKind.If ||
    k == NodeKind.While ||
    k == NodeKind.For ||
    k == NodeKind.ExprStmt ||
    k == NodeKind.Break ||
    k == NodeKind.Continue ||
    k == NodeKind.Defer ||
    k == NodeKind.Throw ||
    k == NodeKind.Try ||
    k == NodeKind.DeleteStmt ||
    k == NodeKind.Label ||
    k == NodeKind.Jump
  );
}

function ensureBlockStmtsWrapped(blk: AstNode): void {
  let prev: AstNode? = null;
  let cur = blk.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    if (!isStmtNodeKind(cur.kind)) {
      let es = newNode(NodeKind.ExprStmt, cur.line, cur.col);
      cur.next = null;
      es.left = cur;
      es.next = nxt;
      if (prev == null) blk.firstChild = es;
      else prev.next = es;
      prev = es;
    } else {
      prev = cur;
    }
    cur = nxt;
  }
}

function extractVoidCallIndirectCfr(stmt: AstNode): AstNode? {
  let call = stmt.left;
  if (call == null || call.kind != NodeKind.Call) return null;
  let callee = call.left;
  if (callee == null || callee.kind != NodeKind.Ident || !callee.hasName(String.fromCString("callIndirect1" as usize))) {
    return null;
  }
  let fnTy = call.typeNode;
  if (fnTy == null || fnTy.kind != NodeKind.TypeNamed || !fnTy.hasName(String.fromCString("Fn" as usize))) {
    return null;
  }
  if (!isVoidTypeNode(fnTy.right)) return null;
  let arg0 = call.firstChild;
  let arg1 = arg0.next if arg0 != null else null;
  if (arg1 == null) return null;
  let cfrNode: AstNode? = arg1;
  if (arg1.kind == NodeKind.Cast) cfrNode = arg1.left;
  if (cfrNode != null && cfrNode.kind == NodeKind.Ident && cfrNode.nameView().startsWith(String.fromCString("_cfr_" as usize))) {
    return cfrNode;
  }
  return null;
}

function extractThrowingCallIndirectInfo(stmt: AstNode): AstNode? {
  let call = stmt.left;
  if (call == null || call.kind != NodeKind.Call) return null;
  let callee = call.left;
  if (callee == null || callee.kind != NodeKind.Ident || !callee.hasName(String.fromCString("callIndirect1" as usize))) {
    return null;
  }
  let fnTy = call.typeNode;
  if (fnTy == null || fnTy.kind != NodeKind.TypeNamed || !fnTy.hasName(String.fromCString("Fn" as usize))) {
    return null;
  }
  if (fnTy.throwsType == null) return null;
  return fnTy;
}

function extractCallIndirectCfrNode(stmt: AstNode): AstNode? {
  let call = stmt.left;
  if (call == null || call.kind != NodeKind.Call) return null;
  let arg0 = call.firstChild;
  let arg1 = arg0.next if arg0 != null else null;
  if (arg1 == null) return null;
  let cfrNode: AstNode? = arg1;
  if (arg1.kind == NodeKind.Cast) cfrNode = arg1.left;
  if (cfrNode != null && cfrNode.kind == NodeKind.Ident && cfrNode.nameView().startsWith(String.fromCString("_cfr_" as usize))) {
    return cfrNode;
  }
  return null;
}

function fnv1aMixThrows(h0: u32, ptr: usize, len: i32): u32 {
  let h = h0;
  unsafe {
    let b = ptr as u8*;
    let i = 0;
    while (i < len) {
      h = (h ^ (b[i] as u32)) * (16777619 as u32);
      i += 1;
    }
  }
  return h;
}

class ThrowsPass {
  private prog: AstNode;
  private errSpecs: ErrorReturnSpec?;
  private throwFns: ThrowingFunctionInfo?;
  private throwFnBuckets: usize;
  private throwTraits: ThrowingTraitMethodInfo?;
  private tryCounter: i32;
  private curFn: AstNode?;
  private curThrowFn: ThrowingFunctionInfo?;
  private curTryBlk: TryBlockContext?;
  private inRethrowsThrowingFn: bool;
  private loopDepth: i32;
  private tempTypes: TempTypeEntry?;
  private throwingCfrs: ThrowingCfrEntry?;
  private usedErrTrace: bool;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.errSpecs = null;
    this.throwFns = null;
    this.throwFnBuckets = alloc((1024 * 8) as usize);
    this.throwTraits = null;
    this.tryCounter = 0;
    this.curFn = null;
    this.curThrowFn = null;
    this.curTryBlk = null;
    this.inRethrowsThrowingFn = false;
    this.loopDepth = 0;
    this.tempTypes = null;
    this.throwingCfrs = null;
    this.usedErrTrace = false;
  }

  private recordThrowingCfr(name: String, errType: AstNode): void {
    this.throwingCfrs = ThrowingCfrEntry {
      name: name,
      errType: errType,
      next: this.throwingCfrs,
    };
  }

  private findThrowingCfrErrType(name: String): AstNode? {
    let cur = this.throwingCfrs;
    while (cur != null) {
      if (cur.name.equals(name)) return cur.errType;
      cur = cur.next;
    }
    return null;
  }

  private curFnTraceName(): String {
    let cf = this.curFn;
    if (cf != null && cf.nameLen > 0) return stripModulePrefix(cf.nameView());
    return String.fromCString("<top>" as usize);
  }

  private emitErrTraceBegin(hoist: HoistList, line: i32, col: i32): void {
    if (!gEmitErrorTrace) return;
    this.usedErrTrace = true;
    this.appendHoist(hoist, makeTraceCallStmt("__ms_err_trace_begin" as u8*, 20, this.curFnTraceName(), line, col));
  }

  private emitErrTracePush(blk: AstNode, line: i32, col: i32): void {
    if (!gEmitErrorTrace) return;
    this.usedErrTrace = true;
    appendChild(blk, makeTraceCallStmt("__ms_err_trace_push" as u8*, 19, this.curFnTraceName(), line, col));
  }

  private emitErrTraceDecls(): void {
    let line = 1;
    let col = 1;
    let countName = String.fromCString("__ms_err_trace_count" as usize);
    let gCnt = makeTraceGlobal(countName, "i32" as u8*, 3, line, col);
    appendChild(this.prog, gCnt);
    monoIdxAdd(gCnt);
    for (let i = 0; i < ERR_TRACE_CAP; i += 1) {
      let gPtr = makeTraceGlobal(makeTraceGlobalName("__ms_err_trace_ptrs_" as u8*, i), "usize" as u8*, 5, line, col);
      appendChild(this.prog, gPtr);
      monoIdxAdd(gPtr);
      let gLen = makeTraceGlobal(makeTraceGlobalName("__ms_err_trace_lens_" as u8*, i), "i32" as u8*, 3, line, col);
      appendChild(this.prog, gLen);
      monoIdxAdd(gLen);
    }

    // function __ms_err_trace_push(ptr: usize, len: i32): void
    let pushFn = newNode(NodeKind.Fn, line, col);
    pushFn.setNameView(String.fromCString("__ms_err_trace_push" as usize));
    appendChild(pushFn, makeTraceParam("ptr" as u8*, 3, "usize" as u8*, 5, line, col));
    appendChild(pushFn, makeTraceParam("len" as u8*, 3, "i32" as u8*, 3, line, col));
    pushFn.extra = makeType("void" as usize, 4, line, col);
    let pushBody = newNode(NodeKind.Block, line, col);
    let idxName = String.fromCString("idx" as usize);
    appendChild(pushBody, makeLetView(idxName, makeIdentView(countName, line, col), line, col));
    let ptrParam = String.fromCString("ptr" as usize);
    let lenParam = String.fromCString("len" as usize);

    let gte0 = newNode(NodeKind.Binary, line, col);
    gte0.op = TK_GTE;
    gte0.left = makeIdentView(idxName, line, col);
    gte0.right = makeInt(0, line, col);
    let ltCap = newNode(NodeKind.Binary, line, col);
    ltCap.op = TK_LT;
    ltCap.left = makeIdentView(idxName, line, col);
    ltCap.right = makeInt(ERR_TRACE_CAP, line, col);
    let inBounds = newNode(NodeKind.Binary, line, col);
    inBounds.op = TK_ANDAND;
    inBounds.left = gte0;
    inBounds.right = ltCap;

    let storeBlk = newNode(NodeKind.Block, line, col);
    for (let i = 0; i < ERR_TRACE_CAP; i += 1) {
      let cmp = newNode(NodeKind.Binary, line, col);
      cmp.op = TK_EQEQ;
      cmp.left = makeIdentView(idxName, line, col);
      cmp.right = makeInt(i, line, col);
      let slotBlk = newNode(NodeKind.Block, line, col);
      appendChild(slotBlk, makeTraceAssign(makeTraceGlobalName("__ms_err_trace_ptrs_" as u8*, i), makeIdentView(ptrParam, line, col), line, col));
      appendChild(slotBlk, makeTraceAssign(makeTraceGlobalName("__ms_err_trace_lens_" as u8*, i), makeIdentView(lenParam, line, col), line, col));
      let ifSlot = newNode(NodeKind.If, line, col);
      ifSlot.left = cmp;
      ifSlot.right = slotBlk;
      appendChild(storeBlk, ifSlot);
    }
    let inc = newNode(NodeKind.Binary, line, col);
    inc.op = TK_PLUS;
    inc.left = makeIdentView(idxName, line, col);
    inc.right = makeInt(1, line, col);
    appendChild(storeBlk, makeTraceAssign(countName, inc, line, col));
    let ifBounds = newNode(NodeKind.If, line, col);
    ifBounds.left = inBounds;
    ifBounds.right = storeBlk;
    appendChild(pushBody, ifBounds);
    pushFn.right = pushBody;
    appendChild(this.prog, pushFn);
    monoIdxAdd(pushFn);

    // function __ms_err_trace_begin(ptr: usize, len: i32): void
    let beginFn = newNode(NodeKind.Fn, line, col);
    beginFn.setNameView(String.fromCString("__ms_err_trace_begin" as usize));
    appendChild(beginFn, makeTraceParam("ptr" as u8*, 3, "usize" as u8*, 5, line, col));
    appendChild(beginFn, makeTraceParam("len" as u8*, 3, "i32" as u8*, 3, line, col));
    beginFn.extra = makeType("void" as usize, 4, line, col);
    let beginBody = newNode(NodeKind.Block, line, col);
    appendChild(beginBody, makeTraceAssign(countName, makeInt(0, line, col), line, col));
    let callPush = newNode(NodeKind.Call, line, col);
    callPush.left = makeIdentView(String.fromCString("__ms_err_trace_push" as usize), line, col);
    appendChild(callPush, makeIdentView(ptrParam, line, col));
    appendChild(callPush, makeIdentView(lenParam, line, col));
    let callEs = newNode(NodeKind.ExprStmt, line, col);
    callEs.left = callPush;
    appendChild(beginBody, callEs);
    beginFn.right = beginBody;
    appendChild(this.prog, beginFn);
    monoIdxAdd(beginFn);

    // export function msErrorTraceCount(): i32
    let cntFn = newNode(NodeKind.Fn, line, col);
    cntFn.op = DECL_FLAG_EXPORT;
    cntFn.setNameView(String.fromCString("msErrorTraceCount" as usize));
    cntFn.extra = makeType("i32" as usize, 3, line, col);
    let cntBody = newNode(NodeKind.Block, line, col);
    let retCnt = newNode(NodeKind.Return, line, col);
    retCnt.left = makeIdentView(countName, line, col);
    appendChild(cntBody, retCnt);
    cntFn.right = cntBody;
    appendChild(this.prog, cntFn);
    monoIdxAdd(cntFn);

    // export function msErrorTraceFramePtr(idx: i32): usize
    let ptrFn = newNode(NodeKind.Fn, line, col);
    ptrFn.op = DECL_FLAG_EXPORT;
    ptrFn.setNameView(String.fromCString("msErrorTraceFramePtr" as usize));
    appendChild(ptrFn, makeTraceParam("idx" as u8*, 3, "i32" as u8*, 3, line, col));
    ptrFn.extra = makeType("usize" as usize, 5, line, col);
    let ptrBody = newNode(NodeKind.Block, line, col);
    for (let i = 0; i < ERR_TRACE_CAP; i += 1) {
      let cmp = newNode(NodeKind.Binary, line, col);
      cmp.op = TK_EQEQ;
      cmp.left = makeIdentView(idxName, line, col);
      cmp.right = makeInt(i, line, col);
      let retBlk = newNode(NodeKind.Block, line, col);
      let ret = newNode(NodeKind.Return, line, col);
      ret.left = makeIdentView(makeTraceGlobalName("__ms_err_trace_ptrs_" as u8*, i), line, col);
      appendChild(retBlk, ret);
      let ifSlot = newNode(NodeKind.If, line, col);
      ifSlot.left = cmp;
      ifSlot.right = retBlk;
      appendChild(ptrBody, ifSlot);
    }
    let retZeroPtr = newNode(NodeKind.Return, line, col);
    retZeroPtr.left = makeInt(0, line, col);
    appendChild(ptrBody, retZeroPtr);
    ptrFn.right = ptrBody;
    appendChild(this.prog, ptrFn);
    monoIdxAdd(ptrFn);

    // export function msErrorTraceFrameLen(idx: i32): i32
    let lenFn = newNode(NodeKind.Fn, line, col);
    lenFn.op = DECL_FLAG_EXPORT;
    lenFn.setNameView(String.fromCString("msErrorTraceFrameLen" as usize));
    appendChild(lenFn, makeTraceParam("idx" as u8*, 3, "i32" as u8*, 3, line, col));
    lenFn.extra = makeType("i32" as usize, 3, line, col);
    let lenBody = newNode(NodeKind.Block, line, col);
    for (let i = 0; i < ERR_TRACE_CAP; i += 1) {
      let cmp = newNode(NodeKind.Binary, line, col);
      cmp.op = TK_EQEQ;
      cmp.left = makeIdentView(idxName, line, col);
      cmp.right = makeInt(i, line, col);
      let retBlk = newNode(NodeKind.Block, line, col);
      let ret = newNode(NodeKind.Return, line, col);
      ret.left = makeIdentView(makeTraceGlobalName("__ms_err_trace_lens_" as u8*, i), line, col);
      appendChild(retBlk, ret);
      let ifSlot = newNode(NodeKind.If, line, col);
      ifSlot.left = cmp;
      ifSlot.right = retBlk;
      appendChild(lenBody, ifSlot);
    }
    let retZeroLen = newNode(NodeKind.Return, line, col);
    retZeroLen.left = makeInt(0, line, col);
    appendChild(lenBody, retZeroLen);
    lenFn.right = lenBody;
    appendChild(this.prog, lenFn);
    monoIdxAdd(lenFn);
  }

  private freshName(prefix: String): String {
    let idx = this.tryCounter;
    this.tryCounter += 1;
    return freshIndexedName(prefix, idx);
  }

  private hasErrSpec(name: String): bool {
    let cur = this.errSpecs;
    while (cur != null) {
      if (cur.name.equals(name)) return true;
      cur = cur.next;
    }
    return false;
  }

  private ensureErrRetStruct(retTy: AstNode?, errTy: AstNode?, line: i32, col: i32): String {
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
      monoIdxAdd(cls);
    }
    return name;
  }

  private recordThrowFn(fn: AstNode, retStruct: String, origRetType: AstNode?, errType: AstNode?, isVoid: i32): void {
    let nm = fn.nameView();
    let slot = (fnv1aMixThrows(2166136261 as u32, nm.data as usize, nm.len as i32) as i32) & 1023;
    let prevH: ThrowingFunctionInfo? = null;
    unsafe {
      let p = (this.throwFnBuckets as usize*)[slot];
      if (p != 0) prevH = p as ThrowingFunctionInfo;
    }
    let info = ThrowingFunctionInfo {
      fn: fn,
      name: nm,
      retStruct: retStruct,
      origRetType: origRetType,
      errType: errType,
      isVoid: isVoid,
      next: this.throwFns,
      hashNext: prevH,
    };
    this.throwFns = info;
    unsafe { (this.throwFnBuckets as usize*)[slot] = info as usize; }
  }

  private recordThrowTraitMethod(traitName: String, methodName: String, origRetType: AstNode?, errType: AstNode?): void {
    this.throwTraits = ThrowingTraitMethodInfo {
      traitName: traitName,
      methodName: methodName,
      origRetType: origRetType,
      errType: errType,
      next: this.throwTraits,
    };
  }

  private recordTempType(name: String, valType: AstNode?, isErrRet: i32): void {
    if (valType == null) return;
    this.tempTypes = TempTypeEntry {
      name: name,
      valType: valType,
      isErrRet: isErrRet,
      next: this.tempTypes,
    };
  }

  private findTempType(name: String, isErrRet: i32): AstNode? {
    let cur = this.tempTypes;
    while (cur != null) {
      if (cur.isErrRet == isErrRet && cur.name.equals(name)) return cur.valType;
      cur = cur.next;
    }
    return null;
  }

  private findThrowFn(fn: AstNode): ThrowingFunctionInfo? {
    let cur = this.throwFns;
    while (cur != null) {
      if (cur.fn == fn) return cur;
      cur = cur.next;
    }
    return null;
  }

  private findThrowFnByName(name: String): ThrowingFunctionInfo? {
    let nPtr = name.data as usize;
    let nLen = name.len as i32;
    let slot = (fnv1aMixThrows(2166136261 as u32, nPtr, nLen) as i32) & 1023;
    let cur: ThrowingFunctionInfo? = null;
    unsafe {
      let p = (this.throwFnBuckets as usize*)[slot];
      if (p != 0) cur = p as ThrowingFunctionInfo;
    }
    while (cur != null) {
      if ((cur.name.len as i32) == nLen && (nLen == 0 || bytesSliceEqual(cur.name.data as usize, nLen, nPtr, nLen))) {
        return cur;
      }
      cur = cur.hashNext;
    }
    return null;
  }

  private findThrowFnByTypeMethod(typeName: String, methodName: String): ThrowingFunctionInfo? {
    let tLen = typeName.len as i32;
    let mLen = methodName.len as i32;
    let wantLen = tLen + 1 + mLen;
    let h = fnv1aMixThrows(2166136261 as u32, typeName.data as usize, tLen);
    h = (h ^ ('_' as u32)) * (16777619 as u32);
    h = fnv1aMixThrows(h, methodName.data as usize, mLen);
    let slot = (h as i32) & 1023;
    let cur: ThrowingFunctionInfo? = null;
    unsafe {
      let p = (this.throwFnBuckets as usize*)[slot];
      if (p != 0) cur = p as ThrowingFunctionInfo;
    }
    while (cur != null) {
      let cn = cur.name;
      unsafe { if (
        (cn.len as i32) == wantLen &&
        cn.data[tLen] == ('_' as u8) &&
        bytesSliceEqual(cn.data as usize, tLen, typeName.data as usize, tLen) &&
        bytesSliceEqual((cn.data as usize) + ((tLen + 1) as usize), mLen, methodName.data as usize, mLen)
      ) {
        return cur;
      } }
      cur = cur.hashNext;
    }
    return null;
  }

  private findThrowTraitMethod(traitName: String, methodName: String): ThrowingTraitMethodInfo? {
    let cur = this.throwTraits;
    while (cur != null) {
      if (cur.traitName.equals(traitName) && cur.methodName.equals(methodName)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private findThrowMethodInHierarchy(typeName: String, methodName: String): ThrowingFunctionInfo? {
    let curName = typeName;
    let steps = 0;
    while (steps < 32) {
      let mInfo = this.findThrowFnByTypeMethod(curName, methodName);
      if (mInfo != null) return mInfo;
      let cls = findConcreteDecl(this.prog, NodeKind.Class, NodeKind.Class, curName.data as usize, curName.len as i32);
      if (cls == null) break;
      let baseTy = cls.right;
      if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
      let nextName = baseTy.nameView();
      if (nextName.equals(curName)) break;
      curName = nextName;
      steps += 1;
    }
    return null;
  }

  private findMemberTypeInHierarchy(typeName: String, memberName: String, isMethod: bool): AstNode? {
    let curName = typeName;
    let steps = 0;
    while (steps < 32) {
      if (isMethod) {
        let tInfo = this.findThrowFnByTypeMethod(curName, memberName);
        if (tInfo != null) return tInfo.origRetType;
        let mFn = findConcreteMethodDecl(this.prog, curName, memberName);
        if (mFn != null) return mFn.extra;
      } else {
        let decl = findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Class, curName.data as usize, curName.len as i32);
        if (decl != null) {
          let f = decl.firstChild;
          while (f != null) {
            if (f.kind == NodeKind.Field && f.hasName(memberName)) return f.typeNode;
            f = f.next;
          }
        }
      }
      let cls = findConcreteDecl(this.prog, NodeKind.Class, NodeKind.Class, curName.data as usize, curName.len as i32);
      if (cls == null) break;
      let baseTy = cls.right;
      if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
      let nextName = baseTy.nameView();
      if (nextName.equals(curName)) break;
      curName = nextName;
      steps += 1;
    }
    if (isMethod) {
      let tm = this.findThrowTraitMethod(typeName, memberName);
      if (tm != null) return tm.origRetType;
      let tr = findConcreteDecl(this.prog, NodeKind.Trait, NodeKind.Trait, typeName.data as usize, typeName.len as i32);
      if (tr != null) {
        let m = tr.firstChild;
        while (m != null) {
          if (m.kind == NodeKind.Fn && m.hasName(memberName)) return m.extra;
          m = m.next;
        }
      }
    }
    return null;
  }

  private unwrapWrapperType(ty: AstNode?): AstNode? {
    if (ty == null || ty.kind != NodeKind.TypeNamed) return ty;
    let fc = ty.firstChild;
    if (
      fc != null &&
      (ty.hasName(String.fromCString("ptr" as usize)) ||
        ty.hasName(String.fromCString("opt" as usize)))
    ) {
      return fc;
    }
    return ty;
  }

  private unwrapErrRetType(ty: AstNode?): AstNode? {
    if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return ty;
    if (!ty.nameView().startsWith(String.fromCString("__ErrRet__" as usize))) return ty;
    let st = findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Struct, ty.namePtr, ty.nameLen);
    if (st != null) {
      let f = st.firstChild;
      while (f != null) {
        if (f.kind == NodeKind.Field && f.hasName(String.fromCString("value" as usize))) {
          return f.typeNode;
        }
        f = f.next;
      }
    }
    return ty;
  }

  private resolveExprValueType(expr: AstNode?, depth: i32): AstNode? {
    if (expr == null || depth > 32) return null;
    let e = expr;
    let k = e.kind;
    if (k == NodeKind.Ident) {
      let tmpTy = this.findTempType(e.nameView(), 0);
      if (tmpTy != null) return tmpTy;
      let inferred = inferExprTypeNodeRef(this.prog, this.curFn, e, 0);
      if (inferred != null) return this.unwrapErrRetType(inferred);
      let gd = findConcreteDecl(this.prog, NodeKind.GlobalLet, NodeKind.GlobalLet, e.namePtr, e.nameLen);
      if (gd != null) {
        if (gd.typeNode != null) return gd.typeNode;
        if (gd.right != null) return this.resolveExprValueType(gd.right, depth + 1);
      }
      return null;
    }
    if (k == NodeKind.Member) {
      let el = e.left;
      if (el != null) {
        if (el.kind == NodeKind.Ident && e.hasName(String.fromCString("value" as usize))) {
          let tmpValTy = this.findTempType(el.nameView(), 1);
          if (tmpValTy != null) return tmpValTy;
        }
        let baseTy = this.unwrapWrapperType(this.resolveExprValueType(el, depth + 1));
        if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.firstChild == null) {
          let ft = this.findMemberTypeInHierarchy(baseTy.nameView(), e.nameView(), false);
          if (ft != null) return ft;
        }
      }
      return this.unwrapErrRetType(inferExprTypeNodeRef(this.prog, this.curFn, e, 0));
    }
    if (k == NodeKind.Call) {
      let callee = e.left;
      if (callee != null) {
        if (callee.kind == NodeKind.Ident) {
          let tInfo = this.findThrowFnByName(callee.nameView());
          if (tInfo != null) return tInfo.origRetType;
          let fn = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
          if (fn != null) return fn.extra;
        } else if (callee.kind == NodeKind.Member && callee.left != null) {
          let recv = callee.left;
          if (recv.kind == NodeKind.Ident) {
            let sInfo = this.findThrowFnByTypeMethod(recv.nameView(), callee.nameView());
            if (sInfo != null) return sInfo.origRetType;
            let sFn = findConcreteMethodDecl(this.prog, recv.nameView(), callee.nameView());
            if (sFn != null) return sFn.extra;
          }
          let baseTy = this.unwrapWrapperType(this.resolveExprValueType(recv, depth + 1));
          if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.firstChild == null) {
            let mt = this.findMemberTypeInHierarchy(baseTy.nameView(), callee.nameView(), true);
            if (mt != null) return mt;
          }
        }
      }
      return this.unwrapErrRetType(inferExprTypeNodeRef(this.prog, this.curFn, e, 0));
    }
    if (k == NodeKind.Cast && e.typeNode != null) {
      return e.typeNode;
    }
    if (k == NodeKind.Try && e.left != null) {
      return this.resolveExprValueType(e.left, depth + 1);
    }
    return this.unwrapErrRetType(inferExprTypeNodeRef(this.prog, this.curFn, e, 0));
  }

  private resolveErrRetValueType(rawErrRetExpr: AstNode?): AstNode? {
    if (rawErrRetExpr == null) return null;
    if (rawErrRetExpr.kind == NodeKind.Call) {
      return this.resolveExprValueType(rawErrRetExpr, 0);
    }
    if (rawErrRetExpr.kind == NodeKind.Cast) {
      let tn = rawErrRetExpr.typeNode;
      if (tn != null && tn.kind == NodeKind.TypeNamed && tn.firstChild == null) {
        let st = findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Struct, tn.namePtr, tn.nameLen);
        if (st != null) {
          let f = st.firstChild;
          while (f != null) {
            if (f.kind == NodeKind.Field && f.hasName(String.fromCString("value" as usize))) {
              return f.typeNode;
            }
            f = f.next;
          }
        }
      }
    }
    return this.resolveExprValueType(rawErrRetExpr, 0);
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
        let sInfo = this.findThrowFnByTypeMethod(recv.nameView(), callee.nameView());
        if (sInfo != null) return sInfo.errType;
      }
      // Instance method / inherited method / interface method call `recv.method(...)`
      let recvTy = this.unwrapWrapperType(this.resolveExprValueType(recv, 0));
      if (recvTy != null && recvTy.kind == NodeKind.TypeNamed) {
        let mInfo = this.findThrowMethodInHierarchy(recvTy.nameView(), callee.nameView());
        if (mInfo != null) return mInfo.errType;
        let tm = this.findThrowTraitMethod(recvTy.nameView(), callee.nameView());
        if (tm != null) return tm.errType;
      }
    }
    return null;
  }

  private addUniqueErrType(head: ErrTypeItem?, ty: AstNode?): ErrTypeItem? {
    if (ty == null) return head;
    if (isUnionTypeNode(ty)) {
      let acc = head;
      let ch = ty.firstChild;
      while (ch != null) {
        acc = this.addUniqueErrType(acc, ch);
        ch = ch.next;
      }
      return acc;
    }
    let key = mangleTypeKey(ty);
    let cur = head;
    while (cur != null) {
      if (cur.key.equals(key)) return head;
      cur = cur.next;
    }
    return ErrTypeItem { key: key, ty: ty, next: head };
  }

  private collectTryBlockErrTypes(node: AstNode?, acc: ErrTypeItem?, depth: i32): ErrTypeItem? {
    if (node == null || depth > 64) return acc;
    let n = node;
    let k = n.kind;
    if (k == NodeKind.Try) {
      // Nested `try { ... } catch` handles its own body; only scan its catch handler.
      if (n.op == 3) return this.collectTryBlockErrTypes(n.right, acc, depth + 1);
      // `expr catch ...` catches only the outermost throwing call on `n.left`;
      // nested throwing calls in its receiver/arguments propagate to the enclosing `try` block.
      if (n.op == 1 || n.op == 2) {
        let curAcc = this.collectTryBlockErrTypes(n.right, acc, depth + 1);
        let nl = n.left;
        if (nl != null) {
          if (nl.kind == NodeKind.Call) {
            curAcc = this.collectTryBlockErrTypes(nl.left, curAcc, depth + 1);
            let arg = nl.firstChild;
            while (arg != null) {
              curAcc = this.collectTryBlockErrTypes(arg, curAcc, depth + 1);
              arg = arg.next;
            }
          } else {
            curAcc = this.collectTryBlockErrTypes(nl, curAcc, depth + 1);
          }
        }
        return curAcc;
      }
      return this.collectTryBlockErrTypes(n.left, acc, depth + 1);
    }
    if (k == NodeKind.Block) {
      let savedBlockTemps = this.tempTypes;
      let curAcc = acc;
      let ch = n.firstChild;
      while (ch != null) {
        curAcc = this.collectTryBlockErrTypes(ch, curAcc, depth + 1);
        ch = ch.next;
      }
      this.tempTypes = savedBlockTemps;
      return curAcc;
    }
    if (k == NodeKind.Let) {
      let curAcc = this.collectTryBlockErrTypes(n.right, acc, depth + 1);
      if (n.nameLen > 0) {
        let lty = n.typeNode;
        if (lty == null && n.right != null) {
          lty = this.resolveExprValueType(n.right, 0);
        }
        if (lty != null) {
          this.recordTempType(n.nameView(), lty, 0);
        }
      }
      return curAcc;
    }
    let curAcc = acc;
    if (k == NodeKind.Throw) {
      let el = n.left;
      if (el != null) {
        let ety = this.resolveExprValueType(el, 0);
        if (ety != null) curAcc = this.addUniqueErrType(curAcc, ety);
      }
    }
    if (k == NodeKind.Call) {
      let cErr = this.findCallThrowingErrType(n);
      if (cErr != null) curAcc = this.addUniqueErrType(curAcc, cErr);
    }
    curAcc = this.collectTryBlockErrTypes(n.left, curAcc, depth + 1);
    curAcc = this.collectTryBlockErrTypes(n.right, curAcc, depth + 1);
    curAcc = this.collectTryBlockErrTypes(n.extra, curAcc, depth + 1);
    let ch = n.firstChild;
    while (ch != null) {
      curAcc = this.collectTryBlockErrTypes(ch, curAcc, depth + 1);
      ch = ch.next;
    }
    return curAcc;
  }

  private scanTryBlockErrType(node: AstNode?, depth: i32): AstNode? {
    let savedTemps = this.tempTypes;
    let items = this.collectTryBlockErrTypes(node, null, depth);
    this.tempTypes = savedTemps;
    if (items == null) return null;
    if (items.next == null) return items.ty;
    let un = newNode(NodeKind.TypeNamed, items.ty.line, items.ty.col);
    un.namePtr = "__union" as usize;
    un.nameLen = 7;
    let cur: ErrTypeItem? = items;
    while (cur != null) {
      appendChild(un, cloneTypeNode(cur.ty));
      cur = cur.next;
    }
    return un;
  }

  private reportThrowsError(node: AstNode, msg: String): void {
    diagErrorAtFileIdSpan(node.fileId, node.line, node.col, node.getEndLine(), node.getEndCol(), msg);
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
        tb.didAssignErr = 1;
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
      let br = newNode(NodeKind.Break, line, col);
      br.op = 1; // mark as error exit for `errdefer`
      appendChild(blk, br);
      return blk;
    }
    let info = this.curThrowFn;
    if (info != null) {
      let blk = newNode(NodeKind.Block, line, col);
      this.emitErrTracePush(blk, line, col);
      let retLit = makeErrRetLiteral(info.retStruct, 1, null, errExpr, line, col);
      let retStmt = newNode(NodeKind.Return, line, col);
      retStmt.op = 1; // mark as error return for `errdefer`
      retStmt.left = retLit;
      appendChild(blk, retStmt);
      return blk;
    }
    return null;
  }

  private emitLoopControlExit(isContinue: bool, line: i32, col: i32): AstNode {
    let tb = this.curTryBlk;
    if (tb != null && tb.hasCtlVar != 0 && this.loopDepth == tb.tryLoopDepth) {
      let blk = newNode(NodeKind.Block, line, col);
      let assignCtl = newNode(NodeKind.Assign, line, col);
      assignCtl.op = TK_EQ;
      assignCtl.left = makeIdentView(tb.ctlVar, line, col);
      assignCtl.right = makeInt(2 if isContinue else 1, line, col);
      let es = newNode(NodeKind.ExprStmt, line, col);
      es.left = assignCtl;
      appendChild(blk, es);
      appendChild(blk, newNode(NodeKind.Break, line, col)); // op == 0 (normal loop exit, NOT errdefer)
      return blk;
    }
    let blk = newNode(NodeKind.Block, line, col);
    appendChild(blk, newNode(NodeKind.Continue if isContinue else NodeKind.Break, line, col));
    return blk;
  }

  private lowerPropagateExprWithType(rawErrRetExpr: AstNode?, hoist: HoistList, valTyHint: AstNode?, line: i32, col: i32): AstNode {
    let tmp = this.freshName(String.fromCString("__try" as usize));
    let valTy = valTyHint if valTyHint != null else this.resolveErrRetValueType(rawErrRetExpr);
    this.recordTempType(tmp, valTy, 1);
    this.appendHoist(hoist, makeLetView(tmp, rawErrRetExpr, line, col));
    let errAccess = makeMember(makeIdentView(tmp, line, col), "error" as usize, 5, line, col);
    let thenBlk = this.emitPropagateOrCatchBlock(errAccess, line, col);
    let ifStmt = newNode(NodeKind.If, line, col);
    ifStmt.left = makeMember(makeIdentView(tmp, line, col), "isErr" as usize, 5, line, col);
    ifStmt.right = thenBlk;
    this.appendHoist(hoist, ifStmt);
    return makeMember(makeIdentView(tmp, line, col), "value" as usize, 5, line, col);
  }

  private lowerPropagateExpr(rawErrRetExpr: AstNode?, hoist: HoistList, line: i32, col: i32): AstNode {
    return this.lowerPropagateExprWithType(rawErrRetExpr, hoist, null, line, col);
  }

  private lowerExpr(expr: AstNode?, hoist: HoistList, suppressTopAutoTry: bool): AstNode? {
    if (expr == null) return null;
    let n = expr;
    let k = n.kind;
    if (k == NodeKind.Try) {
      let line = n.line;
      let col = n.col;
      let inner = this.lowerExpr(n.left, hoist, true);
      let tmp = this.freshName(String.fromCString("__try" as usize));
      let valTy = this.resolveErrRetValueType(inner);
      this.recordTempType(tmp, valTy, 1);
      this.appendHoist(hoist, makeLetView(tmp, inner, line, col));

      if (n.op == 1) {
        // `expr catch (e) { block }`
        let catchNode = n.right;
        if (catchNode != null && catchNode.kind == NodeKind.Block) {
          ensureBlockStmtsWrapped(catchNode);
        }
        let catchBlk = this.lowerStmt(catchNode);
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

      // `expr catch fallback` (op == 2)
      let valName = this.freshName(String.fromCString("__try_val" as usize));
      this.recordTempType(valName, valTy, 0);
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

    // Inside a throwing `rethrows` specialization or after calling a throwing `(A) => B throws E`
    // callback, closure return reads (`(_cfr_N[0] as U)`, `((_cfr_N as usize) as f64*)[0]`, and
    // `(((_cfr_N as usize) as f64*)[0] as f32)`) receive an `__ErrRet__U__E` pointer packed as `i64`
    // in `_cfr_N[0]` from the throwing callback's box trampoline.
    if (this.inRethrowsThrowingFn || this.throwingCfrs != null) {
      let info = this.curThrowFn;
      if (k == NodeKind.Cast) {
        let nl = n.left;
        let nt = n.typeNode;
        if (nl != null && nt != null && !isVoidTypeNode(nt)) {
          let cfrSlot: AstNode? = null;
          let cfrNameNode: AstNode? = null;
          if (nl.kind == NodeKind.Index) {
            let arr = nl.left;
            let idx = nl.right;
            if (
              arr != null &&
              arr.kind == NodeKind.Ident &&
              arr.nameView().startsWith(String.fromCString("_cfr_" as usize)) &&
              idx != null &&
              idx.kind == NodeKind.Int &&
              idx.intVal == 0
            ) {
              cfrSlot = nl;
              cfrNameNode = arr;
            } else {
              let f64Cfr = extractCfrF64Slot0(nl);
              if (f64Cfr != null) {
                let rawIdx = newNode(NodeKind.Index, n.line, n.col);
                rawIdx.left = makeIdentView(f64Cfr.nameView(), n.line, n.col);
                rawIdx.right = makeInt(0, n.line, n.col);
                cfrSlot = rawIdx;
                cfrNameNode = f64Cfr;
              }
            }
          }
          if (cfrSlot != null && cfrNameNode != null) {
            let cfrErrTy = this.findThrowingCfrErrType(cfrNameNode.nameView());
            let effErrTy: AstNode? = cfrErrTy;
            if (effErrTy == null && this.inRethrowsThrowingFn && info != null) {
              effErrTy = info.errType;
            }
            if (effErrTy != null) {
              let errStruct = this.ensureErrRetStruct(nt, effErrTy, n.line, n.col);
              let toUsize = newNode(NodeKind.Cast, n.line, n.col);
              toUsize.left = cfrSlot;
              toUsize.typeNode = makeType("usize" as usize, 5, n.line, n.col);
              let toErrRet = newNode(NodeKind.Cast, n.line, n.col);
              toErrRet.left = toUsize;
              toErrRet.typeNode = makeTypeView(errStruct, n.line, n.col);
              if (suppressTopAutoTry) return toErrRet;
              return this.lowerPropagateExprWithType(toErrRet, hoist, nt, n.line, n.col);
            }
          }
        }
      } else if (k == NodeKind.Index) {
        let f64Cfr = extractCfrF64Slot0(n);
        if (f64Cfr != null) {
          let cfrErrTy = this.findThrowingCfrErrType(f64Cfr.nameView());
          let effErrTy: AstNode? = cfrErrTy;
          if (effErrTy == null && this.inRethrowsThrowingFn && info != null) {
            effErrTy = info.errType;
          }
          if (effErrTy != null) {
            let f64Ty = makeType("f64" as usize, 3, n.line, n.col);
            let errStruct = this.ensureErrRetStruct(f64Ty, effErrTy, n.line, n.col);
            let rawIdx = newNode(NodeKind.Index, n.line, n.col);
            rawIdx.left = makeIdentView(f64Cfr.nameView(), n.line, n.col);
            rawIdx.right = makeInt(0, n.line, n.col);
            let toUsize = newNode(NodeKind.Cast, n.line, n.col);
            toUsize.left = rawIdx;
            toUsize.typeNode = makeType("usize" as usize, 5, n.line, n.col);
            let toErrRet = newNode(NodeKind.Cast, n.line, n.col);
            toErrRet.left = toUsize;
            toErrRet.typeNode = makeTypeView(errStruct, n.line, n.col);
            if (suppressTopAutoTry) return toErrRet;
            return this.lowerPropagateExprWithType(toErrRet, hoist, f64Ty, n.line, n.col);
          }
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
            n,
            String.fromCString("calling a 'throws' function requires 'catch', a 'try { } catch' block, or an enclosing 'throws' function" as usize)
          );
          let callee = n.left;
          let calleeName = String.new(0, 0);
          if (callee != null && (callee.kind == NodeKind.Ident || callee.kind == NodeKind.Member)) {
            calleeName = callee.nameView();
          }
          let hint = detectUnhandledThrowsHabit(calleeName, n.col, n.getEndCol());
          emitHabitHelp(hint);
          diagAttachCode(hint.code);
          if (diagGetFormat() != DIAG_FORMAT_TEXT) {
            diagAttachHelp(hint.help);
            diagAttachFix(
              n.fileId,
              n.line,
              hint.replaceStartCol,
              n.getEndLine(),
              hint.replaceEndCol,
              hint.replacementText,
              hint.replacementText
            );
          }
          return n;
        }
        if (this.curTryBlk == null && this.curThrowFn != null) {
          if (!isErrorTypeCompatible(errTy, this.curThrowFn.errType)) {
            this.reportThrowsError(
              n,
              String.fromCString("incompatible error type: callee throws an error not declared in enclosing 'throws' clause" as usize)
            );
            return n;
          }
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
    let br = newNode(NodeKind.Break, loopNode.line, loopNode.col);
    br.op = 1; // mark as error exit for `errdefer`
    appendChild(brkBlk, br);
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
      let caughtVar = this.freshName(String.fromCString("__try_caught" as usize));
      let errVar = this.freshName(String.fromCString("__try_err" as usize));

      let outerBlk = newNode(NodeKind.Block, line, col);
      let letFlag = makeLetView(caughtVar, makeBool(0, line, col), line, col);
      letFlag.typeNode = makeType("bool" as usize, 4, line, col);
      appendChild(outerBlk, letFlag);

      let hasErrVar = 0;
      let letErr: AstNode? = null;
      if (errTy != null) {
        hasErrVar = 1;
        let errInit: AstNode? = null;
        if (!isValueStructType(this.prog, errTy)) {
          errInit = makeZeroInitForType(errTy, line, col);
        }
        // When `errTy` is a value struct, `errInit == null` causes `emit/stmts.ms` to allocate a
        // persistent slot in the enclosing scope's shadow-stack frame before `while (true)` saves `__lsp`.
        let le = makeLetView(errVar, errInit, line, col);
        le.typeNode = cloneTypeNode(errTy);
        appendChild(outerBlk, le);
        letErr = le;
      }

      let hasCtlVar = 0;
      let ctlVar = String.new(0, 0);
      if (this.loopDepth > 0) {
        hasCtlVar = 1;
        ctlVar = this.freshName(String.fromCString("__try_ctl" as usize));
        let letCtl = makeLetView(ctlVar, makeInt(0, line, col), line, col);
        letCtl.typeNode = makeType("i32" as usize, 3, line, col);
        appendChild(outerBlk, letCtl);
      }

      let prevTry = this.curTryBlk;
      let thisTry = TryBlockContext {
        caughtVar: caughtVar,
        errVar: errVar,
        hasErrVar: hasErrVar,
        didAssignErr: 0,
        ctlVar: ctlVar,
        hasCtlVar: hasCtlVar,
        tryLoopDepth: this.loopDepth,
        parent: prevTry,
      };
      this.curTryBlk = thisTry;
      let loweredBody = this.lowerStmt(n.left);
      this.curTryBlk = prevTry;

      // If nothing inside `try` ever assigns `__try_errN`, initialize it so dead `catch (e)`
      // does not fail definite-initialization checking.
      if (letErr != null && letErr.right == null && thisTry.didAssignErr == 0 && errTy != null) {
        if (isValueStructType(this.prog, errTy)) {
          let rec = newNode(NodeKind.RecordLit, line, col);
          if (isUnionTypeNode(errTy)) {
            rec.left = makeIdentView(canonicalUnionStructName(errTy), line, col);
          } else {
            rec.left = makeIdentView(errTy.nameView(), line, col);
          }
          letErr.right = rec;
        } else {
          letErr.right = makeZeroInitForType(errTy, line, col);
        }
      }

      let whileBody = newNode(NodeKind.Block, line, col);
      if (loweredBody != null) {
        loweredBody.next = null;
        appendChild(whileBody, loweredBody);
      }
      appendChild(whileBody, newNode(NodeKind.Break, line, col));

      let whileStmt = newNode(NodeKind.While, line, col);
      whileStmt.op = 1; // mark synthetic `try` wrapper loop for `stmtAlwaysReturns`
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

      if (hasCtlVar != 0) {
        let cmpBrk = newNode(NodeKind.Binary, line, col);
        cmpBrk.op = TK_EQEQ;
        cmpBrk.left = makeIdentView(ctlVar, line, col);
        cmpBrk.right = makeInt(1, line, col);
        let ifBrk = newNode(NodeKind.If, line, col);
        ifBrk.left = cmpBrk;
        ifBrk.right = this.emitLoopControlExit(false, line, col);
        appendChild(outerBlk, ifBrk);

        let cmpCont = newNode(NodeKind.Binary, line, col);
        cmpCont.op = TK_EQEQ;
        cmpCont.left = makeIdentView(ctlVar, line, col);
        cmpCont.right = makeInt(2, line, col);
        let ifCont = newNode(NodeKind.If, line, col);
        ifCont.left = cmpCont;
        ifCont.right = this.emitLoopControlExit(true, line, col);
        appendChild(outerBlk, ifCont);
      }
      return outerBlk;
    }

    if (k == NodeKind.Break || k == NodeKind.Continue) {
      let tb = this.curTryBlk;
      if (tb != null && tb.hasCtlVar != 0 && this.loopDepth == tb.tryLoopDepth) {
        return this.emitLoopControlExit(k == NodeKind.Continue, n.line, n.col);
      }
      return n;
    }

    let hoist = HoistList { head: null, tail: null };

    if (k == NodeKind.Throw) {
      if (this.curTryBlk != null) {
        let errExpr = this.lowerExpr(n.left, hoist, false);
        this.emitErrTraceBegin(hoist, n.line, n.col);
        let catchJump = this.emitPropagateOrCatchBlock(errExpr, n.line, n.col);
        if (catchJump != null) return this.wrapWithHoist(hoist, catchJump);
      }
      let info = this.curThrowFn;
      if (info == null) {
        this.reportThrowsError(n, String.fromCString("'throw' is only allowed inside a 'throws' function" as usize));
        return n;
      }
      let errExpr = this.lowerExpr(n.left, hoist, false);
      this.emitErrTraceBegin(hoist, n.line, n.col);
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
        if (info.isVoid != 0) {
          let rl = n.left;
          if (rl != null && !(rl.kind == NodeKind.Block && rl.firstChild == null)) {
            let es = newNode(NodeKind.ExprStmt, n.line, n.col);
            es.left = rl;
            this.appendHoist(hoist, es);
          }
          n.left = makeErrRetLiteral(info.retStruct, 0, null, null, n.line, n.col);
        } else {
          n.left = makeErrRetLiteral(info.retStruct, 0, n.left, null, n.line, n.col);
        }
      }
      return this.wrapWithHoist(hoist, n);
    }

    if (k == NodeKind.Let) {
      let nr = n.right;
      if (nr != null) n.right = this.lowerExpr(nr, hoist, false);
      return this.wrapWithHoist(hoist, n);
    }

    if (k == NodeKind.ExprStmt) {
      let voidCfr: AstNode? = null;
      let throwingFnTy = extractThrowingCallIndirectInfo(n);
      let throwingFnErrTy: AstNode? = throwingFnTy.throwsType if throwingFnTy != null else null;
      if (throwingFnTy != null && throwingFnErrTy != null) {
        let cfrAny = extractCallIndirectCfrNode(n);
        if (cfrAny != null) {
          if (isVoidTypeNode(throwingFnTy.right)) {
            voidCfr = cfrAny;
          } else {
            this.recordThrowingCfr(cfrAny.nameView(), throwingFnErrTy);
          }
        }
      }
      if (voidCfr == null && this.inRethrowsThrowingFn && this.curThrowFn != null) {
        voidCfr = extractVoidCallIndirectCfr(n);
      }
      let nl = n.left;
      if (nl != null) n.left = this.lowerExpr(nl, hoist, false);
      let effErrTy: AstNode? = throwingFnErrTy;
      if (effErrTy == null && this.curThrowFn != null) {
        effErrTy = this.curThrowFn.errType;
      }
      if (voidCfr != null && effErrTy != null && (this.curTryBlk != null || this.curThrowFn != null)) {
        let errStruct = this.ensureErrRetStruct(null, effErrTy, n.line, n.col);
        let rawIdx = newNode(NodeKind.Index, n.line, n.col);
        rawIdx.left = makeIdentView(voidCfr.nameView(), n.line, n.col);
        rawIdx.right = makeInt(0, n.line, n.col);
        let toUsize = newNode(NodeKind.Cast, n.line, n.col);
        toUsize.left = rawIdx;
        toUsize.typeNode = makeType("usize" as usize, 5, n.line, n.col);
        let toErrRet = newNode(NodeKind.Cast, n.line, n.col);
        toErrRet.left = toUsize;
        toErrRet.typeNode = makeTypeView(errStruct, n.line, n.col);
        this.appendHoist(hoist, n);
        this.lowerPropagateExprWithType(toErrRet, hoist, null, n.line, n.col);
        let blk = newNode(NodeKind.Block, n.line, n.col);
        blk.firstChild = hoist.head;
        return blk;
      }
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
      this.loopDepth += 1;
      let nr = n.right;
      if (nr != null) n.right = this.lowerStmt(nr);
      this.loopDepth -= 1;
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
      this.loopDepth += 1;
      let fc = n.firstChild;
      if (fc != null) n.firstChild = this.lowerStmt(fc);
      this.loopDepth -= 1;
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
      // Keep `blk.firstChild` live (lowered prefix + current stmt) so `inferExprTypeNode`
      // can resolve hoisted `__tryN` temps and earlier `let` bindings while lowering `cur`.
      if (tail != null) tail.next = cur;
      else blk.firstChild = cur;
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
      if (tail != null) tail.next = nxt;
      if (head != null) blk.firstChild = head;
      else blk.firstChild = nxt;
      cur = nxt;
    }
    if (tail != null) tail.next = null;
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
    let callStmt: AstNode? = null;
    let cur = body.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.ExprStmt || cur.kind == NodeKind.Return) {
        let found = this.findThrowingFwdCallInExpr(cur.left);
        if (found != null) {
          fwdCall = found;
          callStmt = cur;
          break;
        }
      }
      cur = cur.next;
    }
    if (fwdCall == null || callStmt == null) return false;

    let line = fn.line;
    let col = fn.col;
    let frName = frParam.nameView();
    let newBlk = newNode(NodeKind.Block, line, col);
    // Preserve all setup statements preceding the forwarding call.
    cur = body.firstChild;
    while (cur != null && cur != callStmt) {
      let nxt = cur.next;
      cur.next = null;
      appendChild(newBlk, cur);
      cur = nxt;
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
    this.recordThrowFn(fn, retStruct, origRet, tt, isVoid);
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
            this.recordThrowTraitMethod(traitName, m.nameView(), m.extra, m.throwsType);
            this.rewriteFnSignature(m);
          }
          m = m.next;
        }
      }
      cur = d.next;
    }

    // Pass 2: Lower `throw`, `return`, implicit propagation, `try { } catch`, and `catch` in all function bodies
    // and check `GlobalLet` initializers for unhandled throwing calls.
    cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let body = d.right;
      if (d.kind == NodeKind.Fn && body != null) {
        this.curFn = d;
        this.tempTypes = null;
        this.throwingCfrs = null;
        this.loopDepth = 0;
        if (isBoxTrampolineName(d.nameView()) && this.lowerBoxTrampoline(d)) {
          this.curFn = null;
          this.tempTypes = null;
          this.throwingCfrs = null;
          cur = d.next;
          continue;
        }
        let info = this.findThrowFn(d);
        this.curThrowFn = info;
        this.curTryBlk = null;
        this.inRethrowsThrowingFn = info != null && (d.op & DECL_FLAG_RETHROWS) != 0;
        fnScopePrewarm(d);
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
        this.loopDepth = 0;
        this.tempTypes = null;
        this.throwingCfrs = null;
      } else if (d.kind == NodeKind.GlobalLet && body != null) {
        this.curFn = null;
        this.curThrowFn = null;
        this.curTryBlk = null;
        this.inRethrowsThrowingFn = false;
        this.loopDepth = 0;
        this.tempTypes = null;
        d.right = this.lowerExprInBlock(body);
        this.tempTypes = null;
      }
      cur = d.next;
    }

    if (gEmitErrorTrace && (this.usedErrTrace || this.throwFns != null)) {
      this.emitErrTraceDecls();
    }
  }
}

export function lowerThrows(prog: AstNode): void {
  monoIdxBuild(prog);
  let pass = new ThrowsPass(prog);
  pass.run();
  monoIdxClear();
}
