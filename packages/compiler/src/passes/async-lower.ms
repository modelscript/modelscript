// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-heap Embassy-style stackless coroutine runtime & @async AST lowering pass.
import { alloc, sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_CALL,
  NK_CAST,
  NK_DEFER,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_LET,
  NK_MEMBER,
  NK_PARAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STR,
  NK_TERNARY,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
  appendChild,
  newNode,
} from "../../stage0/ast";
import {
  CheckContext,
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I32,
  TY_I64,
  TY_U32,
  TY_U8,
  TY_USIZE,
  TY_VOID,
} from "../../stage0/checker";
import { TK_EQ, TK_EQEQ, TK_LT, TK_NEQ, TK_PLUS } from "../../stage0/lexer";

export const CORO_PENDING: i32 = 0;
export const CORO_READY: i32 = 1;
export const ASYNC_FN_FLAG: i32 = 64;

export struct CoroFrame {
  state: i32;
  result: i32;
  envPtr: usize;
  nextState: i32;
  wakerCtx: usize;
  wakerTag: i32;
}

export fn coroInit(framePtr: usize, envPtr: usize): void {
  if (framePtr == 0) return;
  let f: CoroFrame = changetype<CoroFrame>(framePtr);
  f.state = 0;
  f.result = 0;
  f.envPtr = envPtr;
  f.nextState = 0;
  f.wakerCtx = 0;
  f.wakerTag = 0;
}

export fn coroSetWaker(framePtr: usize, wakerCtx: usize, wakerTag: i32): void {
  if (framePtr == 0) return;
  let f: CoroFrame = changetype<CoroFrame>(framePtr);
  f.wakerCtx = wakerCtx;
  f.wakerTag = wakerTag;
}

export fn coroWakerCtx(framePtr: usize): usize {
  if (framePtr == 0) return 0;
  return changetype<CoroFrame>(framePtr).wakerCtx;
}

export fn coroWakerTag(framePtr: usize): i32 {
  if (framePtr == 0) return 0;
  return changetype<CoroFrame>(framePtr).wakerTag;
}

export fn coroIsReady(framePtr: usize): bool {
  if (framePtr == 0) return false;
  let f: CoroFrame = changetype<CoroFrame>(framePtr);
  return f.state < 0;
}

export fn coroSetState(framePtr: usize, nextState: i32): void {
  if (framePtr == 0) return;
  let f: CoroFrame = changetype<CoroFrame>(framePtr);
  f.state = nextState;
  f.nextState = nextState;
}

export fn coroComplete(framePtr: usize, result: i32): i32 {
  if (framePtr == 0) return CORO_READY;
  let f: CoroFrame = changetype<CoroFrame>(framePtr);
  f.result = result;
  f.state = -1;
  f.nextState = -1;
  return CORO_READY;
}

export fn coroState(framePtr: usize): i32 {
  if (framePtr == 0) return -1;
  return changetype<CoroFrame>(framePtr).state;
}

export fn coroResult(framePtr: usize): i32 {
  if (framePtr == 0) return 0;
  return changetype<CoroFrame>(framePtr).result;
}

export fn coroSelect2(f1Ptr: usize, f2Ptr: usize): i32 {
  if (coroIsReady(f1Ptr)) return 0;
  if (coroIsReady(f2Ptr)) return 1;
  return -1;
}

@unsafe
export fn coroSelectN(framesPtr: usize, count: i32): i32 {
  if (framesPtr == 0 || count <= 0) return -1;
  let stride: usize = sizeof(usize) as usize;
  let i: i32 = 0;
  while (i < count) {
    let fPtr: usize = load<usize>(framesPtr + ((i as usize) * stride));
    if (coroIsReady(fPtr)) return i;
    i += 1;
  }
  return -1;
}

@unsafe
export fn coroJoinAll(framesPtr: usize, count: i32): bool {
  if (count <= 0) return true;
  if (framesPtr == 0) return false;
  let stride: usize = sizeof(usize) as usize;
  let i: i32 = 0;
  while (i < count) {
    let fPtr: usize = load<usize>(framesPtr + ((i as usize) * stride));
    if (!coroIsReady(fPtr)) return false;
    i += 1;
  }
  return true;
}

@unsafe
export fn coroPollAll(framesPtr: usize, count: i32): i32 {
  if (framesPtr == 0 || count <= 0) return 0;
  let stride: usize = sizeof(usize) as usize;
  let ready: i32 = 0;
  let i: i32 = 0;
  while (i < count) {
    let fPtr: usize = load<usize>(framesPtr + ((i as usize) * stride));
    if (coroIsReady(fPtr)) ready += 1;
    i += 1;
  }
  return ready;
}

export fn coroSelectTimeout(
  framesPtr: usize,
  count: i32,
  nowTicks: i64,
  deadlineTicks: i64
): i32 {
  let idx: i32 = coroSelectN(framesPtr, count);
  if (idx >= 0) return idx;
  if (nowTicks >= deadlineTicks) return -2;
  return -1;
}

struct AsyncFnStat {
  fnPtr: usize;
  suspendCount: i32;
  pollFnPtr: usize;
  next: usize;
}

struct AsyncVarEntry {
  origIdx: i32;
  namePtr: usize;
  nameLen: i32;
  newIdx: i32;
  typeId: i32;
  typeNode: usize;
  isParam: i32;
  envOffset: i32;
  next: usize;
}

struct AsyncLowerCtx {
  progPtr: usize;
  origFnPtr: usize;
  varHead: usize;
  varTail: usize;
  localTypesPtr: usize;
  nextLocal: i32;
  envSlotCount: i32;
  coroStateFnPtr: usize;
  coroCompleteFnPtr: usize;
  line: i32;
  col: i32;
}

let gAsyncStatsHead: usize = 0;
let gAsyncLoweredCount: i32 = 0;
let gAsyncTotalSuspends: i32 = 0;
let gAsyncStateMachinesGenerated: i32 = 0;

@unsafe
function isSuspendCallName(p: usize, len: i32): bool {
  if (p == 0 || len <= 0) return false;
  let cp: usize = p;
  let cl: i32 = len;
  if (cl > 4 && load<u8>(cp) == 95 && load<u8>(cp + 1) == 109) {
    let i: i32 = 2;
    while (i < cl && load<u8>(cp + (i as usize)) >= 48 && load<u8>(cp + (i as usize)) <= 57) {
      i += 1;
    }
    if (i > 2 && i < cl && load<u8>(cp + (i as usize)) == 95) {
      cp = cp + ((i + 1) as usize);
      cl = cl - (i + 1);
    }
  }
  if (sliceEq(cp, cl, "await" as usize, 5)) return true;
  if (sliceEq(cp, cl, "coroSetState" as usize, 12)) return true;
  if (sliceEq(cp, cl, "coroSelect2" as usize, 11)) return true;
  if (sliceEq(cp, cl, "coroSelectN" as usize, 11)) return true;
  return false;
}

function countSuspendInNode(nodePtr: usize, depth: i32): i32 {
  if (nodePtr == 0 || depth > 256) return 0;
  let n: AstNode = changetype<AstNode>(nodePtr);
  let k: i32 = n.kind;
  let total: i32 = 0;

  if (k == NK_CALL) {
    let countedSelf: bool = false;
    if (n.left != 0) {
      let cal: AstNode = changetype<AstNode>(n.left);
      if (cal.kind == NK_IDENT && isSuspendCallName(cal.namePtr, cal.nameLen)) {
        total += 1;
        countedSelf = true;
      } else if (cal.kind == NK_MEMBER && isSuspendCallName(cal.namePtr, cal.nameLen)) {
        total += 1;
        countedSelf = true;
        if (cal.left != 0) {
          total += countSuspendInNode(cal.left, depth + 1);
        }
      }
    }
    if (!countedSelf && n.left != 0) {
      total += countSuspendInNode(n.left, depth + 1);
    }
    let arg: usize = n.firstChild;
    while (arg != 0) {
      total += countSuspendInNode(arg, depth + 1);
      arg = changetype<AstNode>(arg).next;
    }
    return total;
  }

  if (k == NK_IDENT) {
    if (n.namePtr != 0 && sliceEq(n.namePtr, n.nameLen, "await" as usize, 5)) {
      return 1;
    }
    return 0;
  }

  if (k == NK_ANNOTATION) {
    if (n.namePtr != 0 && sliceEq(n.namePtr, n.nameLen, "await" as usize, 5)) {
      total += 1;
    }
    if (n.left != 0) {
      total += countSuspendInNode(n.left, depth + 1);
    }
    return total;
  }

  if (n.typeNode != 0 && changetype<AstNode>(n.typeNode).kind == NK_ANNOTATION) {
    let ann: usize = n.typeNode;
    while (ann != 0) {
      let an: AstNode = changetype<AstNode>(ann);
      if (an.kind == NK_ANNOTATION) {
        total += countSuspendInNode(ann, depth + 1);
      }
      ann = an.next;
    }
  }

  if (n.left != 0) total += countSuspendInNode(n.left, depth + 1);
  if (n.right != 0) total += countSuspendInNode(n.right, depth + 1);
  if (n.extra != 0) total += countSuspendInNode(n.extra, depth + 1);

  let child: usize = n.firstChild;
  while (child != 0) {
    total += countSuspendInNode(child, depth + 1);
    child = changetype<AstNode>(child).next;
  }
  return total;
}

@unsafe
function recordAsyncFnStat(fnPtr: usize, suspends: i32, pollFnPtr: usize): void {
  let sp: usize = alloc(sizeof(AsyncFnStat));
  let st: AsyncFnStat = changetype<AsyncFnStat>(sp);
  st.fnPtr = fnPtr;
  st.suspendCount = suspends;
  st.pollFnPtr = pollFnPtr;
  st.next = gAsyncStatsHead;
  gAsyncStatsHead = sp;
}

export fn isAsyncFn(fnPtr: usize): bool {
  if (fnPtr == 0) return false;
  let decl: AstNode = changetype<AstNode>(fnPtr);
  if (decl.kind != NK_FN) return false;
  if ((decl.op & ASYNC_FN_FLAG) != 0) return true;
  let annPtr: usize = decl.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = changetype<AstNode>(annPtr);
    if (
      ann.kind == NK_ANNOTATION &&
      ann.namePtr != 0 &&
      sliceEq(ann.namePtr, ann.nameLen, "async" as usize, 5)
    ) {
      return true;
    }
    annPtr = ann.next;
  }
  return false;
}

export fn asyncSuspendCount(fnPtr: usize): i32 {
  if (fnPtr == 0) return 0;
  let cur: usize = gAsyncStatsHead;
  while (cur != 0) {
    let st: AsyncFnStat = changetype<AsyncFnStat>(cur);
    if (st.fnPtr == fnPtr) return st.suspendCount;
    cur = st.next;
  }
  if (isAsyncFn(fnPtr)) {
    let decl: AstNode = changetype<AstNode>(fnPtr);
    if ((decl.op & 2) == 0 && decl.right != 0) {
      return countSuspendInNode(decl.right, 0);
    }
  }
  return 0;
}

export fn asyncLoweredCount(): i32 {
  return gAsyncLoweredCount;
}

export fn asyncTotalSuspendPoints(): i32 {
  return gAsyncTotalSuspends;
}

export fn asyncStateMachinesGenerated(): i32 {
  return gAsyncStateMachinesGenerated;
}

export fn asyncGeneratedPollFn(fnPtr: usize): usize {
  if (fnPtr == 0) return 0;
  let cur: usize = gAsyncStatsHead;
  while (cur != 0) {
    let st: AsyncFnStat = changetype<AsyncFnStat>(cur);
    if (st.fnPtr == fnPtr) return st.pollFnPtr;
    cur = st.next;
  }
  return 0;
}

function makeAsyncTypeNode(ty: i32, origTypeNode: usize, line: i32, col: i32): usize {
  let tnPtr: usize = newNode(NK_TYPE_NAMED, line, col);
  let tn: AstNode = changetype<AstNode>(tnPtr);
  tn.resolvedType = ty;
  if (ty == TY_I32) {
    tn.namePtr = "i32" as usize;
    tn.nameLen = 3;
  } else if (ty == TY_I64) {
    tn.namePtr = "i64" as usize;
    tn.nameLen = 3;
  } else if (ty == TY_F32) {
    tn.namePtr = "f32" as usize;
    tn.nameLen = 3;
  } else if (ty == TY_F64) {
    tn.namePtr = "f64" as usize;
    tn.nameLen = 3;
  } else if (ty == TY_U8) {
    tn.namePtr = "u8" as usize;
    tn.nameLen = 2;
  } else if (ty == TY_U32) {
    tn.namePtr = "u32" as usize;
    tn.nameLen = 3;
  } else if (ty == TY_BOOL) {
    tn.namePtr = "bool" as usize;
    tn.nameLen = 4;
  } else if (ty == TY_USIZE) {
    tn.namePtr = "usize" as usize;
    tn.nameLen = 5;
  } else if (origTypeNode != 0) {
    let orig: AstNode = changetype<AstNode>(origTypeNode);
    tn.namePtr = orig.namePtr;
    tn.nameLen = orig.nameLen;
    if (orig.firstChild != 0) {
      let oc: AstNode = changetype<AstNode>(orig.firstChild);
      tn.firstChild = makeAsyncTypeNode(oc.resolvedType, orig.firstChild, line, col);
    }
  } else {
    tn.namePtr = "usize" as usize;
    tn.nameLen = 5;
  }
  return tnPtr;
}

function inferAsyncTypeFromNode(tnPtr: usize): i32 {
  if (tnPtr == 0) return TY_I32;
  let tn: AstNode = changetype<AstNode>(tnPtr);
  if (tn.resolvedType != 0) return tn.resolvedType;
  if (tn.namePtr == 0 || tn.nameLen <= 0) return TY_I32;
  if (sliceEq(tn.namePtr, tn.nameLen, "i32" as usize, 3)) return TY_I32;
  if (sliceEq(tn.namePtr, tn.nameLen, "i64" as usize, 3)) return TY_I64;
  if (sliceEq(tn.namePtr, tn.nameLen, "f32" as usize, 3)) return TY_F32;
  if (sliceEq(tn.namePtr, tn.nameLen, "f64" as usize, 3)) return TY_F64;
  if (sliceEq(tn.namePtr, tn.nameLen, "u8" as usize, 2)) return TY_U8;
  if (sliceEq(tn.namePtr, tn.nameLen, "u32" as usize, 3)) return TY_U32;
  if (sliceEq(tn.namePtr, tn.nameLen, "bool" as usize, 4)) return TY_BOOL;
  if (sliceEq(tn.namePtr, tn.nameLen, "usize" as usize, 5)) return TY_USIZE;
  if (sliceEq(tn.namePtr, tn.nameLen, "ptr" as usize, 3)) return TY_USIZE;
  return TY_I32;
}

@unsafe
function makeAsyncPollFnName(origNamePtr: usize, origNameLen: i32, outLenPtr: usize): usize {
  let pfxLen: i32 = 14; // "__ms_async_poll_" is 16! Wait: count carefully:
  // _ _ m s _ a s y n c _ p o l l _ => 16 chars!
  let pfx: usize = "__ms_async_poll_" as usize;
  pfxLen = 16;
  let nLen: i32 = origNamePtr != 0 && origNameLen > 0 ? origNameLen : 4;
  let total: i32 = pfxLen + nLen;
  let buf: usize = alloc(total + 2);
  for (let i: i32 = 0; i < pfxLen; i++) {
    store<u8>(buf + (i as usize), load<u8>(pfx + (i as usize)));
  }
  if (origNamePtr != 0 && origNameLen > 0) {
    for (let i: i32 = 0; i < origNameLen; i++) {
      store<u8>(buf + ((pfxLen + i) as usize), load<u8>(origNamePtr + (i as usize)));
    }
  } else {
    let anon: usize = "anon" as usize;
    for (let i: i32 = 0; i < 4; i++) {
      store<u8>(buf + ((pfxLen + i) as usize), load<u8>(anon + (i as usize)));
    }
  }
  store<u8>(buf + (total as usize), 0);
  store<i32>(outLenPtr, total);
  return buf;
}

function findAsyncProgFn(progPtr: usize, namePtr: usize, nameLen: i32, expectedParams: i32): usize {
  if (progPtr == 0 || namePtr == 0 || nameLen <= 0) return 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && d.namePtr != 0 && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) {
      if (expectedParams < 0) return cur;
      let pc: i32 = 0;
      let p: usize = d.firstChild;
      while (p != 0) {
        pc += 1;
        p = changetype<AstNode>(p).next;
      }
      if (pc == expectedParams) return cur;
    }
    cur = d.next;
  }
  return 0;
}

function isAsyncGlobalOrFn(progPtr: usize, namePtr: usize, nameLen: i32): bool {
  if (progPtr == 0 || namePtr == 0 || nameLen <= 0) return false;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if ((d.kind == NK_GLOBAL_LET || d.kind == NK_FN) && d.namePtr != 0 && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) {
      return true;
    }
    cur = d.next;
  }
  return false;
}

function nextAsyncWasmIdx(progPtr: usize): i32 {
  let cnt: i32 = 0;
  let maxIdx: i32 = -1;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN) {
      cnt += 1;
      if (d.resolvedIdx > maxIdx) maxIdx = d.resolvedIdx;
    }
    cur = d.next;
  }
  return maxIdx >= cnt ? maxIdx + 1 : cnt;
}

function makeAsyncIdent(namePtr: usize, nameLen: i32, idx: i32, ty: i32, line: i32, col: i32): usize {
  let idPtr: usize = newNode(NK_IDENT, line, col);
  let id: AstNode = changetype<AstNode>(idPtr);
  id.namePtr = namePtr;
  id.nameLen = nameLen;
  id.resolvedIdx = idx;
  id.resolvedType = ty;
  return idPtr;
}

function makeAsyncInt(val: i32, ty: i32, line: i32, col: i32): usize {
  let nPtr: usize = newNode(NK_INT, line, col);
  let n: AstNode = changetype<AstNode>(nPtr);
  n.intVal = val;
  n.resolvedType = ty;
  return nPtr;
}

function makeAsyncZero(ty: i32, line: i32, col: i32): usize {
  if (ty == TY_F64 || ty == TY_F32) {
    let fPtr: usize = newNode(NK_FLOAT, line, col);
    let f: AstNode = changetype<AstNode>(fPtr);
    f.floatVal = 0.0;
    f.resolvedType = ty;
    return fPtr;
  }
  return makeAsyncInt(0, TY_I32, line, col);
}

function makeAsyncBin(op: i32, leftPtr: usize, rightPtr: usize, opTy: i32, resTy: i32, line: i32, col: i32): usize {
  let bPtr: usize = newNode(NK_BINARY, line, col);
  let b: AstNode = changetype<AstNode>(bPtr);
  b.op = op;
  b.left = leftPtr;
  b.right = rightPtr;
  b.intVal = opTy;
  b.resolvedType = resTy;
  return bPtr;
}

function makeAsyncLoad(ty: i32, typeNode: usize, ptrExpr: usize, line: i32, col: i32): usize {
  let cPtr: usize = newNode(NK_CALL, line, col);
  let c: AstNode = changetype<AstNode>(cPtr);
  let idPtr: usize = newNode(NK_IDENT, line, col);
  changetype<AstNode>(idPtr).namePtr = "load" as usize;
  changetype<AstNode>(idPtr).nameLen = 4;
  c.left = idPtr;
  c.firstChild = ptrExpr;
  c.extra = makeAsyncTypeNode(ty, typeNode, line, col);
  c.resolvedIdx = -2;
  c.resolvedType = ty;
  return cPtr;
}

function makeAsyncStoreStmt(ty: i32, typeNode: usize, ptrExpr: usize, valExpr: usize, line: i32, col: i32): usize {
  let cPtr: usize = newNode(NK_CALL, line, col);
  let c: AstNode = changetype<AstNode>(cPtr);
  let idPtr: usize = newNode(NK_IDENT, line, col);
  changetype<AstNode>(idPtr).namePtr = "store" as usize;
  changetype<AstNode>(idPtr).nameLen = 5;
  c.left = idPtr;
  c.firstChild = ptrExpr;
  changetype<AstNode>(ptrExpr).next = valExpr;
  c.extra = makeAsyncTypeNode(ty, typeNode, line, col);
  c.resolvedIdx = -3;
  c.resolvedType = TY_VOID;
  let esPtr: usize = newNode(NK_EXPR_STMT, line, col);
  changetype<AstNode>(esPtr).left = cPtr;
  return esPtr;
}

function makeAsyncAssignStmt(lhsPtr: usize, rhsPtr: usize, ty: i32, line: i32, col: i32): usize {
  let aPtr: usize = newNode(NK_ASSIGN, line, col);
  let a: AstNode = changetype<AstNode>(aPtr);
  a.op = TK_EQ;
  a.left = lhsPtr;
  a.right = rhsPtr;
  a.resolvedType = ty;
  let esPtr: usize = newNode(NK_EXPR_STMT, line, col);
  changetype<AstNode>(esPtr).left = aPtr;
  return esPtr;
}

function makeAsyncReturn(exprPtr: usize, ty: i32, line: i32, col: i32): usize {
  let rPtr: usize = newNode(NK_RETURN, line, col);
  let r: AstNode = changetype<AstNode>(rPtr);
  r.left = exprPtr;
  r.resolvedType = ty;
  return rPtr;
}

function findAsyncVar(ctx: AsyncLowerCtx, origIdx: i32, namePtr: usize, nameLen: i32): usize {
  let cur: usize = ctx.varHead;
  if (origIdx > 0) {
    while (cur != 0) {
      let v: AsyncVarEntry = changetype<AsyncVarEntry>(cur);
      if (v.origIdx == origIdx && namePtr != 0 && v.namePtr != 0 && sliceEq(v.namePtr, v.nameLen, namePtr, nameLen)) {
        return cur;
      }
      cur = v.next;
    }
  }
  if (namePtr != 0 && nameLen > 0) {
    cur = ctx.varHead;
    while (cur != 0) {
      let v: AsyncVarEntry = changetype<AsyncVarEntry>(cur);
      if (v.namePtr != 0 && sliceEq(v.namePtr, v.nameLen, namePtr, nameLen)) {
        return cur;
      }
      cur = v.next;
    }
  }
  return 0;
}

@unsafe
function addAsyncVar(
  ctx: AsyncLowerCtx,
  origIdx: i32,
  namePtr: usize,
  nameLen: i32,
  typeId: i32,
  typeNode: usize,
  isParam: i32
): usize {
  let existing: usize = findAsyncVar(ctx, origIdx, namePtr, nameLen);
  if (existing != 0) return existing;
  if (ctx.nextLocal >= 250) return 0;
  let newIdx: i32 = ctx.nextLocal;
  ctx.nextLocal += 1;
  store<i32>(ctx.localTypesPtr + ((newIdx * 4) as usize), typeId);
  let vp: usize = alloc(sizeof(AsyncVarEntry));
  let v: AsyncVarEntry = changetype<AsyncVarEntry>(vp);
  v.origIdx = origIdx;
  v.namePtr = namePtr;
  v.nameLen = nameLen;
  v.newIdx = newIdx;
  v.typeId = typeId;
  v.typeNode = typeNode;
  v.isParam = isParam;
  v.envOffset = ctx.envSlotCount * 8;
  ctx.envSlotCount += 1;
  v.next = 0;
  if (ctx.varHead == 0) {
    ctx.varHead = vp;
    ctx.varTail = vp;
  } else {
    changetype<AsyncVarEntry>(ctx.varTail).next = vp;
    ctx.varTail = vp;
  }
  return vp;
}

function collectAsyncBodyVars(ctx: AsyncLowerCtx, nodePtr: usize): void {
  if (nodePtr == 0) return;
  let n: AstNode = changetype<AstNode>(nodePtr);
  let k: i32 = n.kind;
  if (k == NK_LET) {
    let ty: i32 = n.resolvedType != 0 ? n.resolvedType : inferAsyncTypeFromNode(n.typeNode);
    addAsyncVar(ctx, n.resolvedIdx, n.namePtr, n.nameLen, ty, n.typeNode, 0);
    return;
  }
  if (k == NK_BLOCK) {
    let c: usize = n.firstChild;
    while (c != 0) {
      collectAsyncBodyVars(ctx, c);
      c = changetype<AstNode>(c).next;
    }
    return;
  }
  if (k == NK_IF) {
    collectAsyncBodyVars(ctx, n.right);
    collectAsyncBodyVars(ctx, n.extra);
    return;
  }
  if (k == NK_WHILE) {
    collectAsyncBodyVars(ctx, n.right);
    return;
  }
  if (k == NK_FOR) {
    collectAsyncBodyVars(ctx, n.extra);
    collectAsyncBodyVars(ctx, n.firstChild);
    return;
  }
  if (k == NK_DEFER) {
    collectAsyncBodyVars(ctx, n.left);
  }
}

@unsafe
function cloneAsyncNodeBase(srcPtr: usize): usize {
  let sz: i32 = sizeof(AstNode);
  let dstPtr: usize = alloc(sz);
  let i: i32 = 0;
  while (i < sz) {
    store<u8>(dstPtr + (i as usize), load<u8>(srcPtr + (i as usize)));
    i += 1;
  }
  let dst: AstNode = changetype<AstNode>(dstPtr);
  dst.left = 0;
  dst.right = 0;
  dst.extra = 0;
  dst.firstChild = 0;
  dst.next = 0;
  return dstPtr;
}

function isI32CompatType(ty: i32): bool {
  return ty == TY_I32 || ty == TY_BOOL || ty == TY_U8 || ty == TY_U32 || ty == TY_USIZE || ty >= 10000;
}

function emitCompletionIntoBlock(ctx: AsyncLowerCtx, blkPtr: usize, retValExpr: usize, line: i32, col: i32): void {
  let valExpr: usize = retValExpr != 0 ? retValExpr : makeAsyncInt(0, TY_I32, line, col);
  if (ctx.coroCompleteFnPtr != 0) {
    let compFn: AstNode = changetype<AstNode>(ctx.coroCompleteFnPtr);
    let callPtr: usize = newNode(NK_CALL, line, col);
    let c: AstNode = changetype<AstNode>(callPtr);
    let idPtr: usize = newNode(NK_IDENT, line, col);
    changetype<AstNode>(idPtr).namePtr = compFn.namePtr;
    changetype<AstNode>(idPtr).nameLen = compFn.nameLen;
    c.left = idPtr;
    let a0: usize = makeAsyncIdent("framePtr" as usize, 8, 0, TY_USIZE, line, col);
    changetype<AstNode>(a0).next = valExpr;
    c.firstChild = a0;
    c.resolvedIdx = compFn.resolvedIdx;
    c.resolvedType = TY_I32;
    appendChild(blkPtr, makeAsyncReturn(callPtr, TY_I32, line, col));
    return;
  }

  let resPtrExpr: usize = makeAsyncBin(
    TK_PLUS,
    makeAsyncIdent("framePtr" as usize, 8, 0, TY_USIZE, line, col),
    makeAsyncInt(4, TY_I32, line, col),
    TY_USIZE,
    TY_USIZE,
    line,
    col
  );
  let thenBlk: usize = newNode(NK_BLOCK, line, col);
  appendChild(thenBlk, makeAsyncStoreStmt(TY_I32, 0, resPtrExpr, valExpr, line, col));
  appendChild(
    thenBlk,
    makeAsyncStoreStmt(
      TY_I32,
      0,
      makeAsyncIdent("framePtr" as usize, 8, 0, TY_USIZE, line, col),
      makeAsyncInt(-1, TY_I32, line, col),
      line,
      col
    )
  );
  let ifPtr: usize = newNode(NK_IF, line, col);
  let gn: AstNode = changetype<AstNode>(ifPtr);
  gn.left = makeAsyncBin(
    TK_NEQ,
    makeAsyncIdent("framePtr" as usize, 8, 0, TY_USIZE, line, col),
    makeAsyncInt(0, TY_USIZE, line, col),
    TY_USIZE,
    TY_BOOL,
    line,
    col
  );
  gn.right = thenBlk;
  appendChild(blkPtr, ifPtr);
  appendChild(blkPtr, makeAsyncReturn(makeAsyncInt(CORO_READY, TY_I32, line, col), TY_I32, line, col));
}

function cloneAndRemapAsyncExpr(ctx: AsyncLowerCtx, exprPtr: usize): usize {
  if (exprPtr == 0) return 0;
  let src: AstNode = changetype<AstNode>(exprPtr);
  let k: i32 = src.kind;

  if (k == NK_CALL && src.left != 0) {
    let cal: AstNode = changetype<AstNode>(src.left);
    if (cal.kind == NK_IDENT && cal.namePtr != 0 && sliceEq(cal.namePtr, cal.nameLen, "await" as usize, 5)) {
      if (findAsyncProgFn(ctx.progPtr, cal.namePtr, cal.nameLen, -1) == 0) {
        return makeAsyncInt(0, TY_I32, src.line, src.col);
      }
    }
  }

  let dstPtr: usize = cloneAsyncNodeBase(exprPtr);
  let dst: AstNode = changetype<AstNode>(dstPtr);

  if (k == NK_INT || k == NK_FLOAT || k == NK_BOOL || k == NK_STR) {
    return dstPtr;
  }

  if (k == NK_IDENT) {
    if (src.resolvedIdx >= 0 && src.intVal == 0 && !isAsyncGlobalOrFn(ctx.progPtr, src.namePtr, src.nameLen)) {
      let vp: usize = findAsyncVar(ctx, src.resolvedIdx, src.namePtr, src.nameLen);
      if (vp != 0) {
        let v: AsyncVarEntry = changetype<AsyncVarEntry>(vp);
        dst.resolvedIdx = v.newIdx;
        dst.resolvedType = v.typeId;
      }
    }
    return dstPtr;
  }

  if (k == NK_CALL) {
    if (src.left != 0) {
      let cal: AstNode = changetype<AstNode>(src.left);
      if (cal.kind == NK_IDENT) dst.left = cloneAsyncNodeBase(src.left);
      else dst.left = cloneAndRemapAsyncExpr(ctx, src.left);
    }
    let isFnRefCall: bool = src.resolvedIdx == -28 || src.resolvedIdx == -76;
    let a: usize = src.firstChild;
    let ai: i32 = 0;
    while (a != 0) {
      let ca: usize = (isFnRefCall && ai == 0 && changetype<AstNode>(a).kind == NK_IDENT)
        ? cloneAsyncNodeBase(a)
        : cloneAndRemapAsyncExpr(ctx, a);
      appendChild(dstPtr, ca);
      ai += 1;
      a = changetype<AstNode>(a).next;
    }
    return dstPtr;
  }

  if (k == NK_RECORD_LIT) {
    if (src.left != 0) dst.left = cloneAsyncNodeBase(src.left);
    let ch: usize = src.firstChild;
    while (ch != 0) {
      let cn: AstNode = changetype<AstNode>(ch);
      let cch: usize = cloneAsyncNodeBase(ch);
      if (cn.kind == NK_PROP && cn.right != 0) {
        changetype<AstNode>(cch).right = cloneAndRemapAsyncExpr(ctx, cn.right);
      } else {
        cch = cloneAndRemapAsyncExpr(ctx, ch);
      }
      appendChild(dstPtr, cch);
      ch = cn.next;
    }
    return dstPtr;
  }

  if (k == NK_ARRAY_LIT) {
    let ch: usize = src.firstChild;
    while (ch != 0) {
      appendChild(dstPtr, cloneAndRemapAsyncExpr(ctx, ch));
      ch = changetype<AstNode>(ch).next;
    }
    return dstPtr;
  }

  if (src.left != 0) dst.left = cloneAndRemapAsyncExpr(ctx, src.left);
  if (src.right != 0) dst.right = cloneAndRemapAsyncExpr(ctx, src.right);
  if (src.extra != 0) dst.extra = cloneAndRemapAsyncExpr(ctx, src.extra);
  return dstPtr;
}

function cloneAndRemapAsyncStmt(ctx: AsyncLowerCtx, stmtPtr: usize): usize {
  if (stmtPtr == 0) return 0;
  let src: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = src.kind;
  let line: i32 = src.line > 0 ? src.line : ctx.line;
  let col: i32 = src.col > 0 ? src.col : ctx.col;

  if (k == NK_LET) {
    let vp: usize = findAsyncVar(ctx, src.resolvedIdx, src.namePtr, src.nameLen);
    if (vp != 0 && src.right != 0) {
      let v: AsyncVarEntry = changetype<AsyncVarEntry>(vp);
      return makeAsyncAssignStmt(
        makeAsyncIdent(v.namePtr, v.nameLen, v.newIdx, v.typeId, line, col),
        cloneAndRemapAsyncExpr(ctx, src.right),
        v.typeId,
        line,
        col
      );
    }
    return newNode(NK_EXPR_STMT, line, col);
  }

  if (k == NK_RETURN) {
    let wrap: usize = newNode(NK_BLOCK, line, col);
    let retExpr: usize = 0;
    if (src.left != 0) {
      let clonedRet: usize = cloneAndRemapAsyncExpr(ctx, src.left);
      let origRetTy: i32 = changetype<AstNode>(ctx.origFnPtr).resolvedType;
      if (isI32CompatType(origRetTy)) {
        retExpr = clonedRet;
      } else {
        let es: usize = newNode(NK_EXPR_STMT, line, col);
        changetype<AstNode>(es).left = clonedRet;
        appendChild(wrap, es);
      }
    }
    emitCompletionIntoBlock(ctx, wrap, retExpr, line, col);
    return wrap;
  }

  let dstPtr: usize = cloneAsyncNodeBase(stmtPtr);
  let dst: AstNode = changetype<AstNode>(dstPtr);

  if (k == NK_BLOCK) {
    let c: usize = src.firstChild;
    while (c != 0) {
      appendChild(dstPtr, cloneAndRemapAsyncStmt(ctx, c));
      c = changetype<AstNode>(c).next;
    }
    return dstPtr;
  }
  if (k == NK_EXPR_STMT) {
    if (src.left != 0) dst.left = cloneAndRemapAsyncExpr(ctx, src.left);
    return dstPtr;
  }
  if (k == NK_IF) {
    if (src.left != 0) dst.left = cloneAndRemapAsyncExpr(ctx, src.left);
    if (src.right != 0) dst.right = cloneAndRemapAsyncStmt(ctx, src.right);
    if (src.extra != 0) dst.extra = cloneAndRemapAsyncStmt(ctx, src.extra);
    return dstPtr;
  }
  if (k == NK_WHILE) {
    if (src.left != 0) dst.left = cloneAndRemapAsyncExpr(ctx, src.left);
    if (src.right != 0) dst.right = cloneAndRemapAsyncStmt(ctx, src.right);
    return dstPtr;
  }
  if (k == NK_FOR) {
    if (src.extra != 0) dst.extra = cloneAndRemapAsyncStmt(ctx, src.extra);
    if (src.left != 0) dst.left = cloneAndRemapAsyncExpr(ctx, src.left);
    if (src.right != 0) dst.right = cloneAndRemapAsyncExpr(ctx, src.right);
    if (src.firstChild != 0) dst.firstChild = cloneAndRemapAsyncStmt(ctx, src.firstChild);
    return dstPtr;
  }
  if (k == NK_DEFER) {
    if (src.left != 0) dst.left = cloneAndRemapAsyncStmt(ctx, src.left);
    return dstPtr;
  }
  return dstPtr;
}

function emitEnvReloads(ctx: AsyncLowerCtx, blkPtr: usize, paramsOnly: bool): void {
  if (ctx.varHead == 0) return;
  let loadBlk: usize = newNode(NK_BLOCK, ctx.line, ctx.col);
  let any: bool = false;
  let cur: usize = ctx.varHead;
  while (cur != 0) {
    let v: AsyncVarEntry = changetype<AsyncVarEntry>(cur);
    if (!paramsOnly || v.isParam != 0) {
      let ptrExpr: usize = v.envOffset == 0
        ? makeAsyncIdent("_env" as usize, 4, 2, TY_USIZE, ctx.line, ctx.col)
        : makeAsyncBin(
            TK_PLUS,
            makeAsyncIdent("_env" as usize, 4, 2, TY_USIZE, ctx.line, ctx.col),
            makeAsyncInt(v.envOffset, TY_I32, ctx.line, ctx.col),
            TY_USIZE,
            TY_USIZE,
            ctx.line,
            ctx.col
          );
      let ldCall: usize = makeAsyncLoad(v.typeId, v.typeNode, ptrExpr, ctx.line, ctx.col);
      appendChild(
        loadBlk,
        makeAsyncAssignStmt(
          makeAsyncIdent(v.namePtr, v.nameLen, v.newIdx, v.typeId, ctx.line, ctx.col),
          ldCall,
          v.typeId,
          ctx.line,
          ctx.col
        )
      );
      any = true;
    }
    cur = v.next;
  }
  if (!any) return;
  let guardIf: usize = newNode(NK_IF, ctx.line, ctx.col);
  let gn: AstNode = changetype<AstNode>(guardIf);
  gn.left = makeAsyncBin(
    TK_NEQ,
    makeAsyncIdent("_env" as usize, 4, 2, TY_USIZE, ctx.line, ctx.col),
    makeAsyncInt(0, TY_USIZE, ctx.line, ctx.col),
    TY_USIZE,
    TY_BOOL,
    ctx.line,
    ctx.col
  );
  gn.right = loadBlk;
  appendChild(blkPtr, guardIf);
}

function emitEnvSpillsAndSuspend(ctx: AsyncLowerCtx, blkPtr: usize, nextState: i32): void {
  if (ctx.varHead != 0) {
    let spillBlk: usize = newNode(NK_BLOCK, ctx.line, ctx.col);
    let cur: usize = ctx.varHead;
    while (cur != 0) {
      let v: AsyncVarEntry = changetype<AsyncVarEntry>(cur);
      let ptrExpr: usize = v.envOffset == 0
        ? makeAsyncIdent("_env" as usize, 4, 2, TY_USIZE, ctx.line, ctx.col)
        : makeAsyncBin(
            TK_PLUS,
            makeAsyncIdent("_env" as usize, 4, 2, TY_USIZE, ctx.line, ctx.col),
            makeAsyncInt(v.envOffset, TY_I32, ctx.line, ctx.col),
            TY_USIZE,
            TY_USIZE,
            ctx.line,
            ctx.col
          );
      appendChild(
        spillBlk,
        makeAsyncStoreStmt(
          v.typeId,
          v.typeNode,
          ptrExpr,
          makeAsyncIdent(v.namePtr, v.nameLen, v.newIdx, v.typeId, ctx.line, ctx.col),
          ctx.line,
          ctx.col
        )
      );
      cur = v.next;
    }
    let guardIf: usize = newNode(NK_IF, ctx.line, ctx.col);
    let gn: AstNode = changetype<AstNode>(guardIf);
    gn.left = makeAsyncBin(
      TK_NEQ,
      makeAsyncIdent("_env" as usize, 4, 2, TY_USIZE, ctx.line, ctx.col),
      makeAsyncInt(0, TY_USIZE, ctx.line, ctx.col),
      TY_USIZE,
      TY_BOOL,
      ctx.line,
      ctx.col
    );
    gn.right = spillBlk;
    appendChild(blkPtr, guardIf);
  }

  // `store<i32>(framePtr, nextState);`
  let setStateIf: usize = newNode(NK_IF, ctx.line, ctx.col);
  let sn: AstNode = changetype<AstNode>(setStateIf);
  sn.left = makeAsyncBin(
    TK_NEQ,
    makeAsyncIdent("framePtr" as usize, 8, 0, TY_USIZE, ctx.line, ctx.col),
    makeAsyncInt(0, TY_USIZE, ctx.line, ctx.col),
    TY_USIZE,
    TY_BOOL,
    ctx.line,
    ctx.col
  );
  let setBlk: usize = newNode(NK_BLOCK, ctx.line, ctx.col);
  appendChild(
    setBlk,
    makeAsyncStoreStmt(
      TY_I32,
      0,
      makeAsyncIdent("framePtr" as usize, 8, 0, TY_USIZE, ctx.line, ctx.col),
      makeAsyncInt(nextState, TY_I32, ctx.line, ctx.col),
      ctx.line,
      ctx.col
    )
  );
  sn.right = setBlk;
  appendChild(blkPtr, setStateIf);
  appendChild(blkPtr, makeAsyncReturn(makeAsyncInt(CORO_PENDING, TY_I32, ctx.line, ctx.col), TY_I32, ctx.line, ctx.col));
}

@unsafe
function synthesizeAsyncPollFn(progPtr: usize, fnPtr: usize, suspends: i32): usize {
  if (progPtr == 0 || fnPtr == 0 || suspends < 1) return 0;
  let decl: AstNode = changetype<AstNode>(fnPtr);
  if (decl.kind != NK_FN || (decl.op & 2) != 0 || decl.right == 0) return 0;

  let line: i32 = decl.line > 0 ? decl.line : 1;
  let col: i32 = decl.col > 0 ? decl.col : 1;

  let nameLenPtr: usize = alloc(4);
  let pollNamePtr: usize = makeAsyncPollFnName(decl.namePtr, decl.nameLen, nameLenPtr);
  let pollNameLen: i32 = load<i32>(nameLenPtr);
  let wasmIdx: i32 = nextAsyncWasmIdx(progPtr);

  let pollPtr: usize = newNode(NK_FN, line, col);
  let pollNode: AstNode = changetype<AstNode>(pollPtr);
  pollNode.namePtr = pollNamePtr;
  pollNode.nameLen = pollNameLen;
  pollNode.op = 0;
  pollNode.extra = makeAsyncTypeNode(TY_I32, 0, line, col);
  pollNode.resolvedType = TY_I32;
  pollNode.resolvedIdx = wasmIdx;
  pollNode.extLen = 0;

  let pPtr: usize = newNode(NK_PARAM, line, col);
  let pn: AstNode = changetype<AstNode>(pPtr);
  pn.namePtr = "framePtr" as usize;
  pn.nameLen = 8;
  pn.typeNode = makeAsyncTypeNode(TY_USIZE, 0, line, col);
  pn.resolvedType = TY_USIZE;
  pn.resolvedIdx = 0;
  appendChild(pollPtr, pPtr);

  let localTypesPtr: usize = alloc(1024);
  store<i32>(localTypesPtr + 0, TY_USIZE); // 0: framePtr
  store<i32>(localTypesPtr + 4, TY_I32);   // 1: _state
  store<i32>(localTypesPtr + 8, TY_USIZE); // 2: _env

  let coroStateFnPtr: usize = findAsyncProgFn(progPtr, "coroState" as usize, 9, 1);
  let coroCompleteFnPtr: usize = findAsyncProgFn(progPtr, "coroComplete" as usize, 12, 2);
  let useCoroHelpers: bool = coroStateFnPtr != 0 && coroCompleteFnPtr != 0;

  let ctxPtr: usize = alloc(sizeof(AsyncLowerCtx));
  let ctx: AsyncLowerCtx = changetype<AsyncLowerCtx>(ctxPtr);
  ctx.progPtr = progPtr;
  ctx.origFnPtr = fnPtr;
  ctx.varHead = 0;
  ctx.varTail = 0;
  ctx.localTypesPtr = localTypesPtr;
  ctx.nextLocal = 3;
  ctx.envSlotCount = 0;
  ctx.coroStateFnPtr = useCoroHelpers ? coroStateFnPtr : 0;
  ctx.coroCompleteFnPtr = useCoroHelpers ? coroCompleteFnPtr : 0;
  ctx.line = line;
  ctx.col = col;

  // Register original parameters and body locals
  let opCur: usize = decl.firstChild;
  while (opCur != 0) {
    let opN: AstNode = changetype<AstNode>(opCur);
    let pTy: i32 = opN.resolvedType != 0 ? opN.resolvedType : inferAsyncTypeFromNode(opN.typeNode);
    addAsyncVar(ctx, opN.resolvedIdx, opN.namePtr, opN.nameLen, pTy, opN.typeNode, 1);
    opCur = opN.next;
  }
  collectAsyncBodyVars(ctx, decl.right);

  let bodyBlk: usize = newNode(NK_BLOCK, line, col);

  // `if (framePtr == 0) return CORO_READY;`
  let nullRetBlk: usize = newNode(NK_BLOCK, line, col);
  appendChild(nullRetBlk, makeAsyncReturn(makeAsyncInt(CORO_READY, TY_I32, line, col), TY_I32, line, col));
  let nullIf: usize = newNode(NK_IF, line, col);
  changetype<AstNode>(nullIf).left = makeAsyncBin(
    TK_EQEQ,
    makeAsyncIdent("framePtr" as usize, 8, 0, TY_USIZE, line, col),
    makeAsyncInt(0, TY_USIZE, line, col),
    TY_USIZE,
    TY_BOOL,
    line,
    col
  );
  changetype<AstNode>(nullIf).right = nullRetBlk;
  appendChild(bodyBlk, nullIf);

  // `let _state: i32 = coroState(framePtr);` (or `load<i32>(framePtr)`)
  let stateInitExpr: usize = 0;
  if (useCoroHelpers) {
    let csFn: AstNode = changetype<AstNode>(coroStateFnPtr);
    let callPtr: usize = newNode(NK_CALL, line, col);
    let c: AstNode = changetype<AstNode>(callPtr);
    let idPtr: usize = newNode(NK_IDENT, line, col);
    changetype<AstNode>(idPtr).namePtr = csFn.namePtr;
    changetype<AstNode>(idPtr).nameLen = csFn.nameLen;
    c.left = idPtr;
    c.firstChild = makeAsyncIdent("framePtr" as usize, 8, 0, TY_USIZE, line, col);
    c.resolvedIdx = csFn.resolvedIdx;
    c.resolvedType = TY_I32;
    stateInitExpr = callPtr;
  } else {
    stateInitExpr = makeAsyncLoad(
      TY_I32,
      0,
      makeAsyncIdent("framePtr" as usize, 8, 0, TY_USIZE, line, col),
      line,
      col
    );
  }
  let letStatePtr: usize = newNode(NK_LET, line, col);
  let ls: AstNode = changetype<AstNode>(letStatePtr);
  ls.namePtr = "_state" as usize;
  ls.nameLen = 6;
  ls.typeNode = makeAsyncTypeNode(TY_I32, 0, line, col);
  ls.right = stateInitExpr;
  ls.resolvedIdx = 1;
  ls.resolvedType = TY_I32;
  appendChild(bodyBlk, letStatePtr);

  // `if (_state < 0) return CORO_READY;`
  let doneRetBlk: usize = newNode(NK_BLOCK, line, col);
  appendChild(doneRetBlk, makeAsyncReturn(makeAsyncInt(CORO_READY, TY_I32, line, col), TY_I32, line, col));
  let doneIf: usize = newNode(NK_IF, line, col);
  changetype<AstNode>(doneIf).left = makeAsyncBin(
    TK_LT,
    makeAsyncIdent("_state" as usize, 6, 1, TY_I32, line, col),
    makeAsyncInt(0, TY_I32, line, col),
    TY_I32,
    TY_BOOL,
    line,
    col
  );
  changetype<AstNode>(doneIf).right = doneRetBlk;
  appendChild(bodyBlk, doneIf);

  // `let _env: usize = load<usize>(framePtr + 8);`
  let envLoadExpr: usize = makeAsyncLoad(
    TY_USIZE,
    0,
    makeAsyncBin(
      TK_PLUS,
      makeAsyncIdent("framePtr" as usize, 8, 0, TY_USIZE, line, col),
      makeAsyncInt(8, TY_I32, line, col),
      TY_USIZE,
      TY_USIZE,
      line,
      col
    ),
    line,
    col
  );
  let letEnvPtr: usize = newNode(NK_LET, line, col);
  let le: AstNode = changetype<AstNode>(letEnvPtr);
  le.namePtr = "_env" as usize;
  le.nameLen = 4;
  le.typeNode = makeAsyncTypeNode(TY_USIZE, 0, line, col);
  le.right = envLoadExpr;
  le.resolvedIdx = 2;
  le.resolvedType = TY_USIZE;
  appendChild(bodyBlk, letEnvPtr);

  // Hoist all captured/local variables to the top of the poll function
  let vCur: usize = ctx.varHead;
  while (vCur != 0) {
    let v: AsyncVarEntry = changetype<AsyncVarEntry>(vCur);
    let lvPtr: usize = newNode(NK_LET, line, col);
    let lv: AstNode = changetype<AstNode>(lvPtr);
    lv.namePtr = v.namePtr;
    lv.nameLen = v.nameLen;
    lv.typeNode = makeAsyncTypeNode(v.typeId, v.typeNode, line, col);
    lv.right = makeAsyncZero(v.typeId, line, col);
    lv.resolvedIdx = v.newIdx;
    lv.resolvedType = v.typeId;
    appendChild(bodyBlk, lvPtr);
    vCur = v.next;
  }

  // Allocate state blocks 0 .. suspends
  let numStates: i32 = suspends + 1;
  let stateBlocks: ptr<usize> = alloc(numStates * 8) as ptr<usize>;
  let stateEnded: ptr<i32> = alloc(numStates * 4) as ptr<i32>;
  for (let si: i32 = 0; si < numStates; si++) {
    stateBlocks[si] = newNode(NK_BLOCK, line, col);
    stateEnded[si] = 0;
  }
  // Reload params on state 0 and all vars on resumed states 1..suspends
  emitEnvReloads(ctx, stateBlocks[0], true);
  for (let si: i32 = 1; si < numStates; si++) {
    emitEnvReloads(ctx, stateBlocks[si], false);
  }

  // Split top-level statements of origFn body into state blocks
  let curState: i32 = 0;
  let origBody: AstNode = changetype<AstNode>(decl.right);
  let stmtPtr: usize = origBody.kind == NK_BLOCK ? origBody.firstChild : decl.right;
  while (stmtPtr != 0) {
    let st: AstNode = changetype<AstNode>(stmtPtr);
    let sc: i32 = countSuspendInNode(stmtPtr, 0);
    if (sc == 0) {
      if (stateEnded[curState] == 0) {
        let cloned: usize = cloneAndRemapAsyncStmt(ctx, stmtPtr);
        appendChild(stateBlocks[curState], cloned);
        if (st.kind == NK_RETURN) stateEnded[curState] = 1;
      }
    } else {
      let nextState: i32 = curState + sc;
      if (nextState > suspends) nextState = suspends;
      if (stateEnded[curState] == 0) {
        if (st.kind == NK_RETURN) {
          if (st.left != 0) {
            let es: usize = newNode(NK_EXPR_STMT, line, col);
            changetype<AstNode>(es).left = cloneAndRemapAsyncExpr(ctx, st.left);
            appendChild(stateBlocks[curState], es);
          }
        } else {
          let cloned: usize = cloneAndRemapAsyncStmt(ctx, stmtPtr);
          appendChild(stateBlocks[curState], cloned);
        }
        emitEnvSpillsAndSuspend(ctx, stateBlocks[curState], nextState);
        stateEnded[curState] = 1;
      }
      for (let mid: i32 = curState + 1; mid < nextState; mid++) {
        if (stateEnded[mid] == 0) {
          emitEnvSpillsAndSuspend(ctx, stateBlocks[mid], mid + 1);
          stateEnded[mid] = 1;
        }
      }
      curState = nextState;
    }
    if (origBody.kind != NK_BLOCK) break;
    stmtPtr = st.next;
  }

  for (let si: i32 = 0; si < numStates; si++) {
    if (stateEnded[si] == 0) {
      emitCompletionIntoBlock(ctx, stateBlocks[si], 0, line, col);
      stateEnded[si] = 1;
    }
  }

  // Build `if (_state == 0) { ... } else if (_state == 1) { ... } ... else { return CORO_READY; }`
  let defaultBlk: usize = newNode(NK_BLOCK, line, col);
  appendChild(defaultBlk, makeAsyncReturn(makeAsyncInt(CORO_READY, TY_I32, line, col), TY_I32, line, col));

  let chain: usize = defaultBlk;
  let si: i32 = numStates - 1;
  while (si >= 0) {
    let branchIf: usize = newNode(NK_IF, line, col);
    let bn: AstNode = changetype<AstNode>(branchIf);
    bn.left = makeAsyncBin(
      TK_EQEQ,
      makeAsyncIdent("_state" as usize, 6, 1, TY_I32, line, col),
      makeAsyncInt(si, TY_I32, line, col),
      TY_I32,
      TY_BOOL,
      line,
      col
    );
    bn.right = stateBlocks[si];
    bn.extra = chain;
    chain = branchIf;
    si -= 1;
  }
  appendChild(bodyBlk, chain);
  appendChild(bodyBlk, makeAsyncReturn(makeAsyncInt(CORO_READY, TY_I32, line, col), TY_I32, line, col));

  pollNode.right = bodyBlk;
  pollNode.intVal = ctx.nextLocal;
  pollNode.extPtr = localTypesPtr;

  appendChild(progPtr, pollPtr);
  let prog: AstNode = changetype<AstNode>(progPtr);
  if (prog.extra != 0) {
    let chkCtx: CheckContext = changetype<CheckContext>(prog.extra);
    chkCtx.defFnCount += 1;
  }

  return pollPtr;
}

@unsafe
export fn asyncLowerProgram(progPtr: usize): i32 {
  gAsyncStatsHead = 0;
  gAsyncLoweredCount = 0;
  gAsyncTotalSuspends = 0;
  gAsyncStateMachinesGenerated = 0;
  if (progPtr == 0) return 0;

  let lastOrig: usize = 0;
  let scan: usize = changetype<AstNode>(progPtr).firstChild;
  while (scan != 0) {
    lastOrig = scan;
    scan = changetype<AstNode>(scan).next;
  }
  if (lastOrig == 0) return 0;

  let asyncFns: i32 = 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let decl: AstNode = changetype<AstNode>(cur);
    let nxt: usize = decl.next;
    if (isAsyncFn(cur)) {
      decl.op = decl.op | ASYNC_FN_FLAG;
      let suspends: i32 = 0;
      if ((decl.op & 2) == 0 && decl.right != 0) {
        suspends = countSuspendInNode(decl.right, 0);
      }
      let pollFnPtr: usize = suspends >= 1 ? synthesizeAsyncPollFn(progPtr, cur, suspends) : 0;
      if (pollFnPtr != 0) gAsyncStateMachinesGenerated += 1;
      recordAsyncFnStat(cur, suspends, pollFnPtr);
      gAsyncTotalSuspends += suspends;
      asyncFns += 1;
    }
    if (cur == lastOrig) break;
    cur = nxt;
  }
  gAsyncLoweredCount = asyncFns;
  return asyncFns;
}
