// SPDX-License-Identifier: AGPL-3.0-or-later
// Escape-analysis-driven Automatic Reference Counting (ARC) pass for managed `class` (`NK_CLASS`) locals.
import { alloc, sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_CALL,
  NK_CAST,
  NK_CLASS,
  NK_DEFER,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_LET,
  NK_MEMBER,
  NK_METACLASS,
  NK_PARAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STRUCT,
  NK_TERNARY,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
  newNode,
} from "../../stage0/ast";
import { CheckContext, StructInfo, TY_F32, TY_F64, TY_I64, TY_PTR_TAG, TY_STRUCT_BASE } from "../../stage0/checker";
import { TK_AMP, TK_STAR } from "../../stage0/lexer";
import { MEM_TIER_STACK, MEM_TIER_UNIQUE } from "../../std/formal/memory-safety";
import { ownershipGetLastUseStmt, ownershipGetLocalTier, ownershipGetReuseSource } from "./ownership";

struct ArcClassEntry {
  structId: i32;
  namePtr: usize;
  nameLen: i32;
  nodePtr: usize;
  isShared: i32;
  next: usize;
}

struct ArcFnEntry {
  wasmIdx: i32;
  retType: i32;
  isDeclare: i32;
  nodePtr: usize;
  next: usize;
}

struct ArcProgInfo {
  firstClass: usize;
  firstSharedStruct: usize;
  firstFn: usize;
  releaseFnPtr: usize;
  retainFnPtr: usize;
  atomicReleaseFnPtr: usize;
  atomicRetainFnPtr: usize;
}

struct ArcCand {
  letNodePtr: usize;
  parentBlockPtr: usize;
  localIdx: i32;
  typeId: i32;
  escaped: i32;
  returned: i32;
  isAtomic: i32;
  next: usize;
}

struct ArcAtomicExt {
  varIdx: i32;
  next: usize;
}

struct ArcVarAlias {
  dstIdx: i32;
  dstNamePtr: usize;
  dstNameLen: i32;
  srcIdx: i32;
  srcNamePtr: usize;
  srcNameLen: i32;
  next: usize;
}

const ARC_MAX_TRACKED_VARS: i32 = 4096;

let gArcElided: i32 = 0;
let gArcInserted: i32 = 0;
let gArcUniqueDropped: i32 = 0;
let gArcEarlyDropped: i32 = 0;
let gArcReused: i32 = 0;
let gArcAtomicInserted: i32 = 0;
let gArcAtomicRetainInserted: i32 = 0;
let gVarIsAtomicPtr: usize = 0;
let gVarIsAtomicExt: usize = 0;

export function arcElidedCount(): i32 {
  return gArcElided;
}

export function arcInsertedCount(): i32 {
  return gArcInserted;
}

export function arcUniqueDroppedCount(): i32 {
  return gArcUniqueDropped;
}

export function arcEarlyDroppedCount(): i32 {
  return gArcEarlyDropped;
}

export function arcReusedCount(): i32 {
  return gArcReused;
}

export function arcAtomicInsertedCount(): i32 {
  return gArcAtomicInserted;
}

export function arcAtomicRetainInsertedCount(): i32 {
  return gArcAtomicRetainInserted;
}

@unsafe
function ensureVarAtomicTable(): void {
  if (gVarIsAtomicPtr == 0) {
    gVarIsAtomicPtr = alloc(ARC_MAX_TRACKED_VARS);
  }
}

@unsafe
function resetVarAtomicTable(): void {
  if (gVarIsAtomicPtr != 0) {
    for (let i: i32 = 0; i < ARC_MAX_TRACKED_VARS; i++) {
      store<u8>(gVarIsAtomicPtr + (i as usize), 0);
    }
  }
  gVarIsAtomicExt = 0;
}

@unsafe
export function arcMarkAtomic(varIdx: i32): void {
  if (varIdx < 0) return;
  ensureVarAtomicTable();
  if (varIdx < ARC_MAX_TRACKED_VARS) {
    store<u8>(gVarIsAtomicPtr + (varIdx as usize), 1);
    return;
  }
  let cur: usize = gVarIsAtomicExt;
  while (cur != 0) {
    let e = changetype<ArcAtomicExt>(cur);
    if (e.varIdx == varIdx) return;
    cur = e.next;
  }
  let ep: usize = alloc(sizeof(ArcAtomicExt));
  let ne = changetype<ArcAtomicExt>(ep);
  ne.varIdx = varIdx;
  ne.next = gVarIsAtomicExt;
  gVarIsAtomicExt = ep;
}

@unsafe
export function arcIsAtomic(varIdx: i32): bool {
  if (varIdx < 0 || gVarIsAtomicPtr == 0) return false;
  if (varIdx < ARC_MAX_TRACKED_VARS) {
    return load<u8>(gVarIsAtomicPtr + (varIdx as usize)) != 0;
  }
  let cur: usize = gVarIsAtomicExt;
  while (cur != 0) {
    let e = changetype<ArcAtomicExt>(cur);
    if (e.varIdx == varIdx) return true;
    cur = e.next;
  }
  return false;
}

@unsafe
function matchesMangledOrExact(namePtr: usize, nameLen: i32, targetPtr: usize, targetLen: i32): bool {
  if (sliceEq(namePtr, nameLen, targetPtr, targetLen)) return true;
  if (nameLen > targetLen + 3 && load<u8>(namePtr) == 95 && load<u8>(namePtr + 1) == 109) {
    let k: i32 = 2;
    while (k < nameLen) {
      let ch: u8 = load<u8>(namePtr + (k as usize));
      if (ch >= 48 && ch <= 57) k += 1;
      else break;
    }
    if (k > 2 && k + 1 + targetLen == nameLen && load<u8>(namePtr + (k as usize)) == 95) {
      return sliceEq(namePtr + ((k + 1) as usize), targetLen, targetPtr, targetLen);
    }
  }
  return false;
}

function arcAnnListHasName(annHead: usize, targetPtr: usize, targetLen: i32): bool {
  let cur: usize = annHead;
  while (cur != 0) {
    let an = changetype<AstNode>(cur);
    if (an.kind != NK_ANNOTATION) break;
    if (an.namePtr != 0 && sliceEq(an.namePtr, an.nameLen, targetPtr, targetLen)) {
      return true;
    }
    cur = an.next;
  }
  return false;
}

function hasSharedAnnotation(nodePtr: usize): bool {
  if (nodePtr == 0) return false;
  let n = changetype<AstNode>(nodePtr);
  if (n.typeNode != 0 && arcAnnListHasName(n.typeNode, "shared" as usize, 6)) return true;
  if (n.extra != 0 && arcAnnListHasName(n.extra, "shared" as usize, 6)) return true;
  if (n.left != 0 && arcAnnListHasName(n.left, "shared" as usize, 6)) return true;
  let ch: usize = n.firstChild;
  while (ch != 0) {
    let cn = changetype<AstNode>(ch);
    if (cn.kind == NK_ANNOTATION && cn.namePtr != 0 && sliceEq(cn.namePtr, cn.nameLen, "shared" as usize, 6)) {
      return true;
    }
    ch = cn.next;
  }
  return false;
}

function isSharedType(infoPtr: usize, typeId: i32, typeNodePtr: usize): bool {
  let info = changetype<ArcProgInfo>(infoPtr);
  if (typeId >= TY_STRUCT_BASE && typeId < TY_PTR_TAG) {
    let sid: i32 = typeId - TY_STRUCT_BASE;
    let cur: usize = info.firstClass;
    while (cur != 0) {
      let ce = changetype<ArcClassEntry>(cur);
      if (ce.structId == sid && ce.isShared != 0) return true;
      cur = ce.next;
    }
    cur = info.firstSharedStruct;
    while (cur != 0) {
      let ce = changetype<ArcClassEntry>(cur);
      if (ce.structId == sid) return true;
      cur = ce.next;
    }
  }
  if (typeNodePtr != 0) {
    let tn = changetype<AstNode>(typeNodePtr);
    if ((tn.kind == NK_TYPE_NAMED || tn.kind == NK_IDENT) && tn.namePtr != 0 && tn.nameLen > 0) {
      let cur: usize = info.firstClass;
      while (cur != 0) {
        let ce = changetype<ArcClassEntry>(cur);
        if (ce.isShared != 0 && ce.namePtr != 0 && sliceEq(ce.namePtr, ce.nameLen, tn.namePtr, tn.nameLen)) {
          return true;
        }
        cur = ce.next;
      }
      cur = info.firstSharedStruct;
      while (cur != 0) {
        let ce = changetype<ArcClassEntry>(cur);
        if (ce.namePtr != 0 && sliceEq(ce.namePtr, ce.nameLen, tn.namePtr, tn.nameLen)) {
          return true;
        }
        cur = ce.next;
      }
    }
  }
  return false;
}

function isDeclManagedArc(progPtr: usize, declPtr: usize): bool {
  let prog = changetype<AstNode>(progPtr);
  if (prog.extra != 0) {
    let sc: usize = changetype<CheckContext>(prog.extra).firstStruct;
    while (sc != 0) {
      let si = changetype<StructInfo>(sc);
      if (si.nodePtr == declPtr) return si.isManaged != 0;
      sc = si.next;
    }
  }
  let d = changetype<AstNode>(declPtr);
  let res: bool = d.kind == NK_CLASS;
  if ((d.intVal & 2) != 0) res = true;
  else if ((d.intVal & 4) != 0) res = false;
  if (d.extra != 0) {
    if (arcAnnListHasName(d.extra, "managed" as usize, 7)) res = true;
  }
  return res;
}

function buildProgInfo(progPtr: usize): usize {
  let infoPtr: usize = alloc(sizeof(ArcProgInfo));
  let info = changetype<ArcProgInfo>(infoPtr);
  info.firstClass = 0;
  info.firstSharedStruct = 0;
  info.firstFn = 0;
  info.releaseFnPtr = 0;
  info.retainFnPtr = 0;
  info.atomicReleaseFnPtr = 0;
  info.atomicRetainFnPtr = 0;

  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if ((d.kind == NK_CLASS || d.kind == NK_STRUCT || d.kind == NK_ENTITY || d.kind == NK_METACLASS) && isDeclManagedArc(progPtr, cur)) {
      let cePtr: usize = alloc(sizeof(ArcClassEntry));
      let ce = changetype<ArcClassEntry>(cePtr);
      ce.structId = d.resolvedIdx;
      ce.namePtr = d.namePtr;
      ce.nameLen = d.nameLen;
      ce.nodePtr = cur;
      ce.isShared = hasSharedAnnotation(cur) ? 1 : 0;
      ce.next = info.firstClass;
      info.firstClass = cePtr;
    } else if (d.kind == NK_STRUCT) {
      if (hasSharedAnnotation(cur)) {
        let cePtr: usize = alloc(sizeof(ArcClassEntry));
        let ce = changetype<ArcClassEntry>(cePtr);
        ce.structId = d.resolvedIdx;
        ce.namePtr = d.namePtr;
        ce.nameLen = d.nameLen;
        ce.nodePtr = cur;
        ce.isShared = 1;
        ce.next = info.firstSharedStruct;
        info.firstSharedStruct = cePtr;
      }
    } else if (d.kind == NK_FN) {
      let fePtr: usize = alloc(sizeof(ArcFnEntry));
      let fe = changetype<ArcFnEntry>(fePtr);
      fe.wasmIdx = d.resolvedIdx;
      fe.retType = d.resolvedType;
      fe.isDeclare = (d.op & 2) != 0 ? 1 : 0;
      fe.nodePtr = cur;
      fe.next = info.firstFn;
      info.firstFn = fePtr;

      if (matchesMangledOrExact(d.namePtr, d.nameLen, "__ms_arc_release" as usize, 16)) {
        info.releaseFnPtr = cur;
      } else if (matchesMangledOrExact(d.namePtr, d.nameLen, "__ms_arc_retain" as usize, 15)) {
        info.retainFnPtr = cur;
      } else if (matchesMangledOrExact(d.namePtr, d.nameLen, "__ms_arc_atomic_release" as usize, 23)) {
        info.atomicReleaseFnPtr = cur;
      } else if (matchesMangledOrExact(d.namePtr, d.nameLen, "__ms_arc_atomic_retain" as usize, 22)) {
        info.atomicRetainFnPtr = cur;
      }
    }
    cur = d.next;
  }
  return infoPtr;
}

function findClassEntryByType(infoPtr: usize, typeId: i32): usize {
  if (typeId < TY_STRUCT_BASE || typeId >= TY_PTR_TAG) return 0;
  let sid: i32 = typeId - TY_STRUCT_BASE;
  let cur: usize = changetype<ArcProgInfo>(infoPtr).firstClass;
  while (cur != 0) {
    let ce = changetype<ArcClassEntry>(cur);
    if (ce.structId == sid) return cur;
    cur = ce.next;
  }
  return 0;
}

function findFnEntryByIdx(infoPtr: usize, wasmIdx: i32): usize {
  if (wasmIdx < 0) return 0;
  let cur: usize = changetype<ArcProgInfo>(infoPtr).firstFn;
  while (cur != 0) {
    let fe = changetype<ArcFnEntry>(cur);
    if (fe.wasmIdx == wasmIdx) return cur;
    cur = fe.next;
  }
  return 0;
}

@unsafe
function findClassDropFn(infoPtr: usize, classEntryPtr: usize): usize {
  if (classEntryPtr == 0) return 0;
  let ce = changetype<ArcClassEntry>(classEntryPtr);
  let targetLen: i32 = ce.nameLen + 5;
  let dropBuf: usize = alloc(targetLen + 1);
  for (let i: i32 = 0; i < ce.nameLen; i++) {
    store<u8>(dropBuf + (i as usize), load<u8>(ce.namePtr + (i as usize)));
  }
  store<u8>(dropBuf + (ce.nameLen as usize), 95);       // '_'
  store<u8>(dropBuf + ((ce.nameLen + 1) as usize), 100); // 'd'
  store<u8>(dropBuf + ((ce.nameLen + 2) as usize), 114); // 'r'
  store<u8>(dropBuf + ((ce.nameLen + 3) as usize), 111); // 'o'
  store<u8>(dropBuf + ((ce.nameLen + 4) as usize), 112); // 'p'

  let cur: usize = changetype<ArcProgInfo>(infoPtr).firstFn;
  while (cur != 0) {
    let fe = changetype<ArcFnEntry>(cur);
    let fnNode = changetype<AstNode>(fe.nodePtr);
    if (matchesMangledOrExact(fnNode.namePtr, fnNode.nameLen, dropBuf, targetLen)) {
      return fe.nodePtr;
    }
    cur = fe.next;
  }
  return 0;
}

function findArcCand(head: usize, localIdx: i32): usize {
  let cur: usize = head;
  while (cur != 0) {
    let c = changetype<ArcCand>(cur);
    if (c.localIdx == localIdx) return cur;
    cur = c.next;
  }
  return 0;
}

function isManagedLetBinding(infoPtr: usize, letNode: AstNode): i32 {
  if (letNode.resolvedIdx < 0 || letNode.right == 0) return 0;
  if (findClassEntryByType(infoPtr, letNode.resolvedType) != 0) {
    return letNode.resolvedType;
  }
  let rhs = changetype<AstNode>(letNode.right);
  if (findClassEntryByType(infoPtr, rhs.resolvedType) != 0) {
    return rhs.resolvedType;
  }
  if (rhs.kind == NK_RECORD_LIT && rhs.left != 0) {
    let cal = changetype<AstNode>(rhs.left);
    if (cal.kind == NK_IDENT) {
      let cur: usize = changetype<ArcProgInfo>(infoPtr).firstClass;
      while (cur != 0) {
        let ce = changetype<ArcClassEntry>(cur);
        if (sliceEq(ce.namePtr, ce.nameLen, cal.namePtr, cal.nameLen)) {
          return TY_STRUCT_BASE + ce.structId;
        }
        cur = ce.next;
      }
    }
  }
  return 0;
}

@unsafe
function collectArcCandsInStmt(stmtPtr: usize, parentBlockPtr: usize, infoPtr: usize, headPtr: usize): void {
  if (stmtPtr == 0) return;
  let n = changetype<AstNode>(stmtPtr);
  let k: i32 = n.kind;
  if (k == NK_BLOCK) {
    let c: usize = n.firstChild;
    while (c != 0) {
      collectArcCandsInStmt(c, stmtPtr, infoPtr, headPtr);
      c = changetype<AstNode>(c).next;
    }
    return;
  }
  if (k == NK_LET) {
    let isLetShared: bool = hasSharedAnnotation(stmtPtr) || isSharedType(infoPtr, n.resolvedType, n.typeNode);
    let managedTy: i32 = isManagedLetBinding(infoPtr, n);
    if (managedTy != 0) {
      let cp: usize = alloc(sizeof(ArcCand));
      let cand = changetype<ArcCand>(cp);
      cand.letNodePtr = stmtPtr;
      cand.parentBlockPtr = parentBlockPtr;
      cand.localIdx = n.resolvedIdx;
      cand.typeId = managedTy;
      cand.escaped = 0;
      cand.returned = 0;
      let isAt: bool = isLetShared || isSharedType(infoPtr, managedTy, 0);
      cand.isAtomic = isAt ? 1 : 0;
      if (isAt && n.resolvedIdx >= 0) {
        arcMarkAtomic(n.resolvedIdx);
      }
      cand.next = load<usize>(headPtr);
      store<usize>(headPtr, cp);
    } else if (isLetShared && n.resolvedIdx >= 0) {
      arcMarkAtomic(n.resolvedIdx);
    }
    return;
  }
  if (k == NK_IF) {
    collectArcCandsInStmt(n.right, 0, infoPtr, headPtr);
    collectArcCandsInStmt(n.extra, 0, infoPtr, headPtr);
    return;
  }
  if (k == NK_WHILE) {
    collectArcCandsInStmt(n.right, 0, infoPtr, headPtr);
    return;
  }
  if (k == NK_FOR) {
    collectArcCandsInStmt(n.firstChild, 0, infoPtr, headPtr);
    return;
  }
  if (k == NK_DEFER) {
    collectArcCandsInStmt(n.left, 0, infoPtr, headPtr);
  }
}

function doesSingleLocalEscapeInExpr(infoPtr: usize, exprPtr: usize, targetLocal: i32, depth: i32): bool {
  if (exprPtr == 0) return false;
  let n = changetype<AstNode>(exprPtr);
  let k: i32 = n.kind;
  if (k == NK_IDENT) {
    return n.resolvedIdx == targetLocal;
  }
  if (k == NK_MEMBER) {
    if (n.left != 0 && changetype<AstNode>(n.left).kind == NK_IDENT) {
      let base = changetype<AstNode>(n.left);
      if (base.resolvedIdx == targetLocal) return false;
    }
    return doesSingleLocalEscapeInExpr(infoPtr, n.left, targetLocal, depth);
  }
  if (k == NK_ASSIGN) {
    if (n.left != 0 && changetype<AstNode>(n.left).kind == NK_MEMBER) {
      let lhsMem = changetype<AstNode>(n.left);
      if (lhsMem.left != 0 && changetype<AstNode>(lhsMem.left).kind == NK_IDENT) {
        // Mutating `target.field = rhs` does not escape `target`, though `rhs` might escape.
        if (changetype<AstNode>(lhsMem.left).resolvedIdx == targetLocal) {
          return doesSingleLocalEscapeInExpr(infoPtr, n.right, targetLocal, depth);
        }
      }
    }
    if (doesSingleLocalEscapeInExpr(infoPtr, n.left, targetLocal, depth)) return true;
    return doesSingleLocalEscapeInExpr(infoPtr, n.right, targetLocal, depth);
  }
  if (k == NK_CALL) {
    if (n.left != 0 && changetype<AstNode>(n.left).kind != NK_IDENT) {
      if (doesSingleLocalEscapeInExpr(infoPtr, n.left, targetLocal, depth)) return true;
    }
    let argIdx: i32 = 0;
    let a: usize = n.firstChild;
    while (a != 0) {
      let an = changetype<AstNode>(a);
      if (an.kind == NK_IDENT && an.resolvedIdx == targetLocal) {
        if (!isCallArgBorrowed(infoPtr, exprPtr, argIdx, depth)) return true;
      } else {
        if (doesSingleLocalEscapeInExpr(infoPtr, a, targetLocal, depth)) return true;
      }
      argIdx += 1;
      a = an.next;
    }
    return false;
  }
  if (k == NK_BINARY || k == NK_INDEX) {
    if (doesSingleLocalEscapeInExpr(infoPtr, n.left, targetLocal, depth)) return true;
    return doesSingleLocalEscapeInExpr(infoPtr, n.right, targetLocal, depth);
  }
  if (k == NK_UNARY || k == NK_CAST) {
    return doesSingleLocalEscapeInExpr(infoPtr, n.left, targetLocal, depth);
  }
  if (k == NK_TERNARY) {
    if (doesSingleLocalEscapeInExpr(infoPtr, n.left, targetLocal, depth)) return true;
    if (doesSingleLocalEscapeInExpr(infoPtr, n.right, targetLocal, depth)) return true;
    return doesSingleLocalEscapeInExpr(infoPtr, n.extra, targetLocal, depth);
  }
  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    let c: usize = n.firstChild;
    while (c != 0) {
      let ch = changetype<AstNode>(c);
      if (ch.kind == NK_PROP) {
        if (doesSingleLocalEscapeInExpr(infoPtr, ch.right, targetLocal, depth)) return true;
      } else {
        if (doesSingleLocalEscapeInExpr(infoPtr, c, targetLocal, depth)) return true;
      }
      c = ch.next;
    }
  }
  return false;
}

function doesSingleLocalEscapeInStmt(infoPtr: usize, stmtPtr: usize, targetLocal: i32, depth: i32): bool {
  if (stmtPtr == 0) return false;
  let n = changetype<AstNode>(stmtPtr);
  let k: i32 = n.kind;
  if (k == NK_BLOCK) {
    let c: usize = n.firstChild;
    while (c != 0) {
      if (doesSingleLocalEscapeInStmt(infoPtr, c, targetLocal, depth)) return true;
      c = changetype<AstNode>(c).next;
    }
    return false;
  }
  if (k == NK_LET) {
    return doesSingleLocalEscapeInExpr(infoPtr, n.right, targetLocal, depth);
  }
  if (k == NK_EXPR_STMT || k == NK_RETURN) {
    return doesSingleLocalEscapeInExpr(infoPtr, n.left, targetLocal, depth);
  }
  if (k == NK_IF) {
    if (doesSingleLocalEscapeInExpr(infoPtr, n.left, targetLocal, depth)) return true;
    if (doesSingleLocalEscapeInStmt(infoPtr, n.right, targetLocal, depth)) return true;
    return doesSingleLocalEscapeInStmt(infoPtr, n.extra, targetLocal, depth);
  }
  if (k == NK_WHILE) {
    if (doesSingleLocalEscapeInExpr(infoPtr, n.left, targetLocal, depth)) return true;
    return doesSingleLocalEscapeInStmt(infoPtr, n.right, targetLocal, depth);
  }
  if (k == NK_FOR) {
    if (doesSingleLocalEscapeInStmt(infoPtr, n.extra, targetLocal, depth)) return true;
    if (doesSingleLocalEscapeInExpr(infoPtr, n.left, targetLocal, depth)) return true;
    if (doesSingleLocalEscapeInExpr(infoPtr, n.right, targetLocal, depth)) return true;
    return doesSingleLocalEscapeInStmt(infoPtr, n.firstChild, targetLocal, depth);
  }
  if (k == NK_DEFER) {
    return doesSingleLocalEscapeInStmt(infoPtr, n.left, targetLocal, depth);
  }
  return false;
}

function isCallArgBorrowed(infoPtr: usize, callPtr: usize, argIdx: i32, depth: i32): bool {
  let call = changetype<AstNode>(callPtr);
  // Builtin readonly memory loads borrow arg0
  if (call.resolvedIdx == -2 || call.resolvedIdx == -20) {
    return argIdx == 0;
  }
  if (call.resolvedIdx < 0 || depth >= 8) return false;

  let fePtr: usize = findFnEntryByIdx(infoPtr, call.resolvedIdx);
  if (fePtr == 0) return false;
  let fe = changetype<ArcFnEntry>(fePtr);
  if (fe.isDeclare != 0 || fe.nodePtr == 0) return false;

  let fnNode = changetype<AstNode>(fe.nodePtr);
  if (fnNode.right == 0) return false;

  let pPtr: usize = fnNode.firstChild;
  let pi: i32 = 0;
  while (pPtr != 0 && pi < argIdx) {
    pPtr = changetype<AstNode>(pPtr).next;
    pi += 1;
  }
  if (pPtr == 0) return false;
  let pLocal: i32 = changetype<AstNode>(pPtr).resolvedIdx;
  if (pLocal < 0) return false;

  return !doesSingleLocalEscapeInStmt(infoPtr, fnNode.right, pLocal, depth + 1);
}

@unsafe
function markEscapedExpr(infoPtr: usize, exprPtr: usize, candHead: usize, isReturnCtx: bool): void {
  if (exprPtr == 0) return;
  let n = changetype<AstNode>(exprPtr);
  let k: i32 = n.kind;
  if (k == NK_IDENT) {
    if (n.resolvedIdx >= 0) {
      let cp: usize = findArcCand(candHead, n.resolvedIdx);
      if (cp != 0) {
        let c = changetype<ArcCand>(cp);
        c.escaped = 1;
        if (isReturnCtx) c.returned = 1;
      }
    }
    return;
  }
  if (k == NK_MEMBER) {
    if (n.left != 0 && changetype<AstNode>(n.left).kind == NK_IDENT) {
      let base = changetype<AstNode>(n.left);
      if (findArcCand(candHead, base.resolvedIdx) != 0) {
        // Reading `cand.field` does not escape `cand`.
        return;
      }
    }
    markEscapedExpr(infoPtr, n.left, candHead, isReturnCtx);
    return;
  }
  if (k == NK_ASSIGN) {
    if (n.left != 0) {
      let lhs = changetype<AstNode>(n.left);
      if (lhs.kind == NK_IDENT && lhs.resolvedIdx >= 0) {
        let lcp: usize = findArcCand(candHead, lhs.resolvedIdx);
        if (lcp != 0) {
          // Reassigning a candidate local escapes its lifecycle
          changetype<ArcCand>(lcp).escaped = 1;
        }
      } else if (lhs.kind == NK_MEMBER && lhs.left != 0 && changetype<AstNode>(lhs.left).kind == NK_IDENT) {
        // Field write `cand.field = rhs` does not escape `cand` itself
        let base = changetype<AstNode>(lhs.left);
        if (findArcCand(candHead, base.resolvedIdx) == 0) {
          markEscapedExpr(infoPtr, n.left, candHead, false);
        }
      } else {
        markEscapedExpr(infoPtr, n.left, candHead, false);
      }
    }
    markEscapedExpr(infoPtr, n.right, candHead, false);
    return;
  }
  if (k == NK_CALL) {
    if (n.left != 0 && changetype<AstNode>(n.left).kind != NK_IDENT) {
      markEscapedExpr(infoPtr, n.left, candHead, false);
    }
    let argIdx: i32 = 0;
    let a: usize = n.firstChild;
    while (a != 0) {
      let an = changetype<AstNode>(a);
      if (an.kind == NK_IDENT && an.resolvedIdx >= 0 && findArcCand(candHead, an.resolvedIdx) != 0) {
        if (!isCallArgBorrowed(infoPtr, exprPtr, argIdx, 0)) {
          let c = changetype<ArcCand>(findArcCand(candHead, an.resolvedIdx));
          c.escaped = 1;
          if (isReturnCtx) c.returned = 1;
        }
      } else {
        markEscapedExpr(infoPtr, a, candHead, false);
      }
      argIdx += 1;
      a = an.next;
    }
    return;
  }
  if (k == NK_BINARY || k == NK_INDEX) {
    markEscapedExpr(infoPtr, n.left, candHead, isReturnCtx);
    markEscapedExpr(infoPtr, n.right, candHead, isReturnCtx);
    return;
  }
  if (k == NK_UNARY || k == NK_CAST) {
    if (k == NK_UNARY && n.op == TK_STAR) {
      markEscapedExpr(infoPtr, n.left, candHead, false);
      return;
    }
    markEscapedExpr(infoPtr, n.left, candHead, isReturnCtx);
    return;
  }
  if (k == NK_TERNARY) {
    markEscapedExpr(infoPtr, n.left, candHead, false);
    markEscapedExpr(infoPtr, n.right, candHead, isReturnCtx);
    markEscapedExpr(infoPtr, n.extra, candHead, isReturnCtx);
    return;
  }
  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    let c: usize = n.firstChild;
    while (c != 0) {
      let ch = changetype<AstNode>(c);
      if (ch.kind == NK_PROP) markEscapedExpr(infoPtr, ch.right, candHead, false);
      else markEscapedExpr(infoPtr, c, candHead, false);
      c = ch.next;
    }
  }
}

function analyzeArcStmtEscapes(infoPtr: usize, stmtPtr: usize, candHead: usize): void {
  if (stmtPtr == 0) return;
  let n = changetype<AstNode>(stmtPtr);
  let k: i32 = n.kind;
  if (k == NK_BLOCK) {
    let c: usize = n.firstChild;
    while (c != 0) {
      analyzeArcStmtEscapes(infoPtr, c, candHead);
      c = changetype<AstNode>(c).next;
    }
    return;
  }
  if (k == NK_LET) {
    let cp: usize = findArcCand(candHead, n.resolvedIdx);
    if (cp != 0 && changetype<ArcCand>(cp).letNodePtr == stmtPtr) {
      // Inspect constructor arguments/props for escapes of OTHER candidates
      markEscapedExpr(infoPtr, n.right, candHead, false);
      return;
    }
    markEscapedExpr(infoPtr, n.right, candHead, false);
    return;
  }
  if (k == NK_EXPR_STMT) {
    markEscapedExpr(infoPtr, n.left, candHead, false);
    return;
  }
  if (k == NK_RETURN) {
    markEscapedExpr(infoPtr, n.left, candHead, true);
    return;
  }
  if (k == NK_IF) {
    markEscapedExpr(infoPtr, n.left, candHead, false);
    analyzeArcStmtEscapes(infoPtr, n.right, candHead);
    analyzeArcStmtEscapes(infoPtr, n.extra, candHead);
    return;
  }
  if (k == NK_WHILE) {
    markEscapedExpr(infoPtr, n.left, candHead, false);
    analyzeArcStmtEscapes(infoPtr, n.right, candHead);
    return;
  }
  if (k == NK_FOR) {
    analyzeArcStmtEscapes(infoPtr, n.extra, candHead);
    markEscapedExpr(infoPtr, n.left, candHead, false);
    markEscapedExpr(infoPtr, n.right, candHead, false);
    analyzeArcStmtEscapes(infoPtr, n.firstChild, candHead);
    return;
  }
  if (k == NK_DEFER) {
    analyzeArcStmtEscapes(infoPtr, n.left, candHead);
  }
}

function isValidArcHookFn(hookFnPtr: usize): bool {
  if (hookFnPtr == 0) return false;
  let hookFn = changetype<AstNode>(hookFnPtr);
  let p0Ptr: usize = hookFn.firstChild;
  if (p0Ptr == 0 || changetype<AstNode>(p0Ptr).next != 0) return false;
  let p0Ty: i32 = changetype<AstNode>(p0Ptr).resolvedType;
  // Must accept i32-sized linear-memory pointer / struct handle in WASM
  if (p0Ty == TY_F64 || p0Ty == TY_I64 || p0Ty == TY_F32) return false;
  return true;
}

function buildArcHookCallStmt(hookFnPtr: usize, cand: ArcCand, letNode: AstNode): usize {
  if (!isValidArcHookFn(hookFnPtr)) return 0;
  let line: i32 = letNode.line;
  let col: i32 = letNode.col;
  let hookFn = changetype<AstNode>(hookFnPtr);

  let calleePtr: usize = newNode(NK_IDENT, line, col);
  let callee = changetype<AstNode>(calleePtr);
  callee.namePtr = hookFn.namePtr;
  callee.nameLen = hookFn.nameLen;
  callee.resolvedIdx = hookFn.resolvedIdx;
  callee.resolvedType = hookFn.resolvedType;

  let argPtr: usize = newNode(NK_IDENT, line, col);
  let arg = changetype<AstNode>(argPtr);
  arg.namePtr = letNode.namePtr;
  arg.nameLen = letNode.nameLen;
  arg.resolvedIdx = cand.localIdx;
  arg.resolvedType = cand.typeId;

  let callPtr: usize = newNode(NK_CALL, line, col);
  let callNode = changetype<AstNode>(callPtr);
  callNode.left = calleePtr;
  callNode.firstChild = argPtr;
  callNode.resolvedIdx = hookFn.resolvedIdx;
  callNode.resolvedType = hookFn.resolvedType;

  let esPtr: usize = newNode(NK_EXPR_STMT, line, col);
  changetype<AstNode>(esPtr).left = callPtr;
  return esPtr;
}

function makeArcDropStmt(infoPtr: usize, cand: ArcCand, letNode: AstNode, preferDirectDrop: bool): usize {
  if (cand.returned != 0) return 0;
  let info = changetype<ArcProgInfo>(infoPtr);
  let hookFnPtr: usize = 0;

  if (cand.isAtomic != 0) {
    if (isValidArcHookFn(info.atomicReleaseFnPtr)) {
      hookFnPtr = info.atomicReleaseFnPtr;
    } else if (isValidArcHookFn(info.releaseFnPtr)) {
      hookFnPtr = info.releaseFnPtr;
    } else {
      let cePtr: usize = findClassEntryByType(infoPtr, cand.typeId);
      let dropPtr: usize = findClassDropFn(infoPtr, cePtr);
      if (isValidArcHookFn(dropPtr)) hookFnPtr = dropPtr;
    }
  } else if (preferDirectDrop) {
    let cePtr: usize = findClassEntryByType(infoPtr, cand.typeId);
    let dropPtr: usize = findClassDropFn(infoPtr, cePtr);
    if (isValidArcHookFn(dropPtr)) {
      hookFnPtr = dropPtr;
    } else if (isValidArcHookFn(info.releaseFnPtr)) {
      hookFnPtr = info.releaseFnPtr;
    }
  } else if (isValidArcHookFn(info.releaseFnPtr)) {
    hookFnPtr = info.releaseFnPtr;
  } else {
    let cePtr: usize = findClassEntryByType(infoPtr, cand.typeId);
    let dropPtr: usize = findClassDropFn(infoPtr, cePtr);
    if (isValidArcHookFn(dropPtr)) hookFnPtr = dropPtr;
  }

  return buildArcHookCallStmt(hookFnPtr, cand, letNode);
}

function makeArcRetainStmt(infoPtr: usize, cand: ArcCand, letNode: AstNode): usize {
  if (cand.returned != 0) return 0;
  let info = changetype<ArcProgInfo>(infoPtr);
  let hookFnPtr: usize = 0;

  if (cand.isAtomic != 0) {
    if (isValidArcHookFn(info.atomicRetainFnPtr)) {
      hookFnPtr = info.atomicRetainFnPtr;
    } else if (isValidArcHookFn(info.retainFnPtr)) {
      hookFnPtr = info.retainFnPtr;
    }
  } else if (isValidArcHookFn(info.retainFnPtr)) {
    hookFnPtr = info.retainFnPtr;
  }

  return buildArcHookCallStmt(hookFnPtr, cand, letNode);
}

function makeArcReleaseDefer(infoPtr: usize, cand: ArcCand, letNode: AstNode, preferDirectDrop: bool): usize {
  let line: i32 = letNode.line;
  let col: i32 = letNode.col;
  let deferPtr: usize = newNode(NK_DEFER, line, col);
  let deferNode = changetype<AstNode>(deferPtr);

  let esPtr: usize = makeArcDropStmt(infoPtr, cand, letNode, preferDirectDrop);
  if (esPtr != 0) {
    deferNode.left = esPtr;
  } else {
    // No runtime release hook linked (or ownership transferred on return): emit valid empty NK_BLOCK no-op
    let nopBlk: usize = newNode(NK_BLOCK, line, col);
    deferNode.left = nopBlk;
  }

  return deferPtr;
}

function insertArcOpsAfterLet(letNodePtr: usize, retainPtr: usize, deferPtr: usize, parentBlockPtr: usize): void {
  let letNode = changetype<AstNode>(letNodePtr);
  if (parentBlockPtr != 0) {
    if (retainPtr != 0) {
      changetype<AstNode>(retainPtr).next = deferPtr;
      changetype<AstNode>(deferPtr).next = letNode.next;
      letNode.next = retainPtr;
    } else {
      changetype<AstNode>(deferPtr).next = letNode.next;
      letNode.next = deferPtr;
    }
    return;
  }
  // Standalone statement (e.g., unbraced `if` branch): wrap `[let, (retain,) defer]` in an `NK_BLOCK` in-place
  let clonedLetPtr: usize = newNode(NK_LET, letNode.line, letNode.col);
  let cl = changetype<AstNode>(clonedLetPtr);
  cl.op = letNode.op;
  cl.intVal = letNode.intVal;
  cl.floatVal = letNode.floatVal;
  cl.namePtr = letNode.namePtr;
  cl.nameLen = letNode.nameLen;
  cl.typeNode = letNode.typeNode;
  cl.left = letNode.left;
  cl.right = letNode.right;
  cl.extra = letNode.extra;
  cl.firstChild = letNode.firstChild;
  cl.resolvedType = letNode.resolvedType;
  cl.resolvedIdx = letNode.resolvedIdx;
  cl.extPtr = letNode.extPtr;
  cl.extLen = letNode.extLen;
  if (retainPtr != 0) {
    cl.next = retainPtr;
    changetype<AstNode>(retainPtr).next = deferPtr;
  } else {
    cl.next = deferPtr;
  }

  letNode.kind = NK_BLOCK;
  letNode.left = 0;
  letNode.right = 0;
  letNode.extra = 0;
  letNode.firstChild = clonedLetPtr;
}

function isArcAllocCall(exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  let n = changetype<AstNode>(exprPtr);
  if (n.kind == NK_CALL && n.left != 0) {
    let cal = changetype<AstNode>(n.left);
    if (cal.kind == NK_IDENT && sliceEq(cal.namePtr, cal.nameLen, "alloc" as usize, 5)) {
      return true;
    }
  }
  return false;
}

function getWrappedArcAlloc(exprPtr: usize): usize {
  if (exprPtr == 0) return 0;
  let n = changetype<AstNode>(exprPtr);
  if (n.kind == NK_CAST && isArcAllocCall(n.left)) return n.left;
  if (n.kind == NK_CALL && n.resolvedIdx == -4 && n.firstChild != 0 && isArcAllocCall(n.firstChild)) {
    return n.firstChild;
  }
  return 0;
}

function rewriteToReuseIdent(nodePtr: usize, reuseSrc: i32, typeId: i32): void {
  let n = changetype<AstNode>(nodePtr);
  n.kind = NK_IDENT;
  n.op = 0;
  n.intVal = 0;
  n.left = 0;
  n.right = 0;
  n.extra = 0;
  n.firstChild = 0;
  n.resolvedIdx = reuseSrc;
  n.resolvedType = typeId;
}

function isArcThreadSpawnCall(n: AstNode): bool {
  if (n.resolvedIdx == -28) return true;
  if (n.left != 0) {
    let cal = changetype<AstNode>(n.left);
    if (cal.kind == NK_IDENT && matchesMangledOrExact(cal.namePtr, cal.nameLen, "threadSpawn" as usize, 11)) {
      return true;
    }
  }
  return false;
}

function isArcChannelSendCall(n: AstNode): bool {
  if (n.left == 0) return false;
  let cal = changetype<AstNode>(n.left);
  if (cal.kind != NK_IDENT) return false;
  return (
    matchesMangledOrExact(cal.namePtr, cal.nameLen, "mpmcSend" as usize, 8) ||
    matchesMangledOrExact(cal.namePtr, cal.nameLen, "mpmcTrySend" as usize, 11) ||
    matchesMangledOrExact(cal.namePtr, cal.nameLen, "oneshotSend" as usize, 11) ||
    matchesMangledOrExact(cal.namePtr, cal.nameLen, "watchSend" as usize, 9) ||
    matchesMangledOrExact(cal.namePtr, cal.nameLen, "watchPublish" as usize, 12)
  );
}

function unwrapIdentForAlias(exprPtr: usize): usize {
  if (exprPtr == 0) return 0;
  let n = changetype<AstNode>(exprPtr);
  if (n.kind == NK_IDENT) return exprPtr;
  if (n.kind == NK_CAST || (n.kind == NK_UNARY && n.op == TK_AMP)) {
    return unwrapIdentForAlias(n.left);
  }
  if (n.kind == NK_CALL && n.resolvedIdx == -4 && n.firstChild != 0) {
    return unwrapIdentForAlias(n.firstChild);
  }
  return 0;
}

function markCandAtomicByIdent(candHead: usize, idNode: AstNode): void {
  let cur: usize = candHead;
  while (cur != 0) {
    let c = changetype<ArcCand>(cur);
    let ln = changetype<AstNode>(c.letNodePtr);
    let idxMatch: bool = idNode.resolvedIdx >= 0 && c.localIdx == idNode.resolvedIdx;
    let nameMatch: bool = ln.namePtr != 0 && ln.nameLen > 0 && idNode.namePtr != 0 && idNode.nameLen > 0 && sliceEq(ln.namePtr, ln.nameLen, idNode.namePtr, idNode.nameLen);
    if ((idxMatch && (nameMatch || idNode.nameLen == 0 || ln.nameLen == 0)) || (idNode.resolvedIdx == 0 && nameMatch)) {
      c.isAtomic = 1;
      c.escaped = 1;
    }
    cur = c.next;
  }
}

function markExprAtomic(exprPtr: usize, candHead: usize, aliasHead: usize, depth: i32): void {
  if (exprPtr == 0 || depth > 16) return;
  let n = changetype<AstNode>(exprPtr);
  let k: i32 = n.kind;

  if (k == NK_IDENT) {
    if (n.resolvedIdx >= 0) {
      arcMarkAtomic(n.resolvedIdx);
      markCandAtomicByIdent(candHead, n);
    } else {
      arcMarkAtomic(-(n.resolvedIdx + 1));
    }
    // Propagate atomic mark to alias source if `let dst = src;`
    let ac: usize = aliasHead;
    while (ac != 0) {
      let al = changetype<ArcVarAlias>(ac);
      let idxMatch: bool = n.resolvedIdx >= 0 && al.dstIdx == n.resolvedIdx;
      let nameMatch: bool = al.dstNamePtr != 0 && al.dstNameLen > 0 && n.namePtr != 0 && n.nameLen > 0 && sliceEq(al.dstNamePtr, al.dstNameLen, n.namePtr, n.nameLen);
      if ((idxMatch && (nameMatch || n.nameLen == 0)) || (n.resolvedIdx == 0 && nameMatch)) {
        if (al.srcIdx >= 0) arcMarkAtomic(al.srcIdx);
        else arcMarkAtomic(-(al.srcIdx + 1));
        let curC: usize = candHead;
        while (curC != 0) {
          let cc = changetype<ArcCand>(curC);
          let ln = changetype<AstNode>(cc.letNodePtr);
          if ((al.srcIdx >= 0 && cc.localIdx == al.srcIdx) || (al.srcNamePtr != 0 && ln.namePtr != 0 && sliceEq(ln.namePtr, ln.nameLen, al.srcNamePtr, al.srcNameLen))) {
            cc.isAtomic = 1;
            cc.escaped = 1;
          }
          curC = cc.next;
        }
      }
      ac = al.next;
    }
    return;
  }

  if (k == NK_CAST || k == NK_UNARY || k == NK_MEMBER) {
    markExprAtomic(n.left, candHead, aliasHead, depth + 1);
    return;
  }

  if (k == NK_CALL) {
    if (n.resolvedIdx == -4 && n.firstChild != 0) {
      markExprAtomic(n.firstChild, candHead, aliasHead, depth + 1);
    }
    return;
  }

  if (k == NK_BINARY || k == NK_INDEX) {
    markExprAtomic(n.left, candHead, aliasHead, depth + 1);
    markExprAtomic(n.right, candHead, aliasHead, depth + 1);
    return;
  }

  if (k == NK_TERNARY) {
    markExprAtomic(n.right, candHead, aliasHead, depth + 1);
    markExprAtomic(n.extra, candHead, aliasHead, depth + 1);
    return;
  }

  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    let ch: usize = n.firstChild;
    while (ch != 0) {
      let cn = changetype<AstNode>(ch);
      if (cn.kind == NK_PROP) markExprAtomic(cn.right, candHead, aliasHead, depth + 1);
      else markExprAtomic(ch, candHead, aliasHead, depth + 1);
      ch = cn.next;
    }
  }
}

@unsafe
function scanCrossThreadInExpr(exprPtr: usize, candHead: usize, aliasHeadPtr: usize): void {
  if (exprPtr == 0) return;
  let n = changetype<AstNode>(exprPtr);
  let k: i32 = n.kind;

  if (k == NK_CALL) {
    if (isArcThreadSpawnCall(n)) {
      let arg0: usize = n.firstChild;
      if (arg0 != 0) {
        let arg1: usize = changetype<AstNode>(arg0).next;
        if (arg1 != 0) {
          let arg2: usize = changetype<AstNode>(arg1).next;
          if (arg2 != 0) {
            markExprAtomic(arg2, candHead, load<usize>(aliasHeadPtr), 0);
          }
        }
      }
    } else if (isArcChannelSendCall(n)) {
      let arg0: usize = n.firstChild;
      if (arg0 != 0) {
        let arg1: usize = changetype<AstNode>(arg0).next;
        if (arg1 != 0) {
          markExprAtomic(arg1, candHead, load<usize>(aliasHeadPtr), 0);
        }
      }
    }
    if (n.left != 0 && changetype<AstNode>(n.left).kind != NK_IDENT) {
      scanCrossThreadInExpr(n.left, candHead, aliasHeadPtr);
    }
    let a: usize = n.firstChild;
    while (a != 0) {
      scanCrossThreadInExpr(a, candHead, aliasHeadPtr);
      a = changetype<AstNode>(a).next;
    }
    return;
  }

  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    let c: usize = n.firstChild;
    while (c != 0) {
      let ch = changetype<AstNode>(c);
      if (ch.kind == NK_PROP) scanCrossThreadInExpr(ch.right, candHead, aliasHeadPtr);
      else scanCrossThreadInExpr(c, candHead, aliasHeadPtr);
      c = ch.next;
    }
    return;
  }

  if (n.left != 0) scanCrossThreadInExpr(n.left, candHead, aliasHeadPtr);
  if (n.right != 0) scanCrossThreadInExpr(n.right, candHead, aliasHeadPtr);
  if (n.extra != 0) scanCrossThreadInExpr(n.extra, candHead, aliasHeadPtr);
}

@unsafe
function scanCrossThreadInStmt(stmtPtr: usize, candHead: usize, aliasHeadPtr: usize): void {
  if (stmtPtr == 0) return;
  let n = changetype<AstNode>(stmtPtr);
  let k: i32 = n.kind;

  if (k == NK_BLOCK) {
    let c: usize = n.firstChild;
    while (c != 0) {
      scanCrossThreadInStmt(c, candHead, aliasHeadPtr);
      c = changetype<AstNode>(c).next;
    }
    return;
  }

  if (k == NK_LET) {
    if (n.right != 0) {
      let srcIdPtr: usize = unwrapIdentForAlias(n.right);
      if (srcIdPtr != 0) {
        let srcId = changetype<AstNode>(srcIdPtr);
        let ap: usize = alloc(sizeof(ArcVarAlias));
        let al = changetype<ArcVarAlias>(ap);
        al.dstIdx = n.resolvedIdx;
        al.dstNamePtr = n.namePtr;
        al.dstNameLen = n.nameLen;
        al.srcIdx = srcId.resolvedIdx;
        al.srcNamePtr = srcId.namePtr;
        al.srcNameLen = srcId.nameLen;
        al.next = load<usize>(aliasHeadPtr);
        store<usize>(aliasHeadPtr, ap);
      }
      scanCrossThreadInExpr(n.right, candHead, aliasHeadPtr);
    }
    return;
  }

  if (k == NK_EXPR_STMT || k == NK_RETURN) {
    scanCrossThreadInExpr(n.left, candHead, aliasHeadPtr);
    return;
  }

  if (k == NK_IF) {
    scanCrossThreadInExpr(n.left, candHead, aliasHeadPtr);
    scanCrossThreadInStmt(n.right, candHead, aliasHeadPtr);
    scanCrossThreadInStmt(n.extra, candHead, aliasHeadPtr);
    return;
  }

  if (k == NK_WHILE) {
    scanCrossThreadInExpr(n.left, candHead, aliasHeadPtr);
    scanCrossThreadInStmt(n.right, candHead, aliasHeadPtr);
    return;
  }

  if (k == NK_FOR) {
    scanCrossThreadInStmt(n.extra, candHead, aliasHeadPtr);
    scanCrossThreadInExpr(n.left, candHead, aliasHeadPtr);
    scanCrossThreadInExpr(n.right, candHead, aliasHeadPtr);
    scanCrossThreadInStmt(n.firstChild, candHead, aliasHeadPtr);
    return;
  }

  if (k == NK_DEFER) {
    scanCrossThreadInStmt(n.left, candHead, aliasHeadPtr);
  }
}

@unsafe
function arcFn(fnNodePtr: usize, infoPtr: usize): i32 {
  let fnNode = changetype<AstNode>(fnNodePtr);
  if (fnNode.kind != NK_FN || (fnNode.op & 2) != 0 || fnNode.right == 0) return 0;

  let pPtr: usize = fnNode.firstChild;
  while (pPtr != 0) {
    let pn = changetype<AstNode>(pPtr);
    if (pn.kind == NK_PARAM && (hasSharedAnnotation(pPtr) || isSharedType(infoPtr, pn.resolvedType, pn.typeNode))) {
      if (pn.resolvedIdx >= 0) arcMarkAtomic(pn.resolvedIdx);
    }
    pPtr = pn.next;
  }

  let headPtr: usize = alloc(8);
  store<usize>(headPtr, 0);
  collectArcCandsInStmt(fnNode.right, 0, infoPtr, headPtr);
  let candHead: usize = load<usize>(headPtr);

  let aliasHeadPtr: usize = alloc(8);
  store<usize>(aliasHeadPtr, 0);
  scanCrossThreadInStmt(fnNode.right, candHead, aliasHeadPtr);

  if (candHead == 0) return 0;

  analyzeArcStmtEscapes(infoPtr, fnNode.right, candHead);

  let rp: usize = candHead;
  while (rp != 0) {
    let cand = changetype<ArcCand>(rp);
    let reuseSrc: i32 = (cand.isAtomic == 0 && !arcIsAtomic(cand.localIdx))
      ? ownershipGetReuseSource(fnNode.resolvedIdx, cand.localIdx)
      : -1;
    let srcCandPtr: usize = reuseSrc >= 0 ? findArcCand(candHead, reuseSrc) : 0;
    if (reuseSrc >= 0 && (arcIsAtomic(reuseSrc) || (srcCandPtr != 0 && changetype<ArcCand>(srcCandPtr).isAtomic != 0))) {
      reuseSrc = -1;
    }
    if (reuseSrc >= 0) {
      let letNode = changetype<AstNode>(cand.letNodePtr);
      if (letNode.right != 0) {
        let rhs = changetype<AstNode>(letNode.right);
        let reused: bool = false;
        if (isArcAllocCall(letNode.right)) {
          rewriteToReuseIdent(letNode.right, reuseSrc, cand.typeId);
          reused = true;
        } else {
          let wrappedAllocPtr: usize = getWrappedArcAlloc(letNode.right);
          if (rhs.kind == NK_RECORD_LIT || wrappedAllocPtr != 0) {
            if (wrappedAllocPtr != 0) {
              rewriteToReuseIdent(wrappedAllocPtr, reuseSrc, cand.typeId);
            }
            reused = true;
          }
        }
        if (reused) {
          if (srcCandPtr != 0) {
            changetype<ArcCand>(srcCandPtr).returned = 1;
          }
          gArcReused += 1;
        }
      }
    }
    rp = cand.next;
  }

  let insertedHere: i32 = 0;
  let cp: usize = candHead;
  while (cp != 0) {
    let cand = changetype<ArcCand>(cp);
    let tier: i32 = ownershipGetLocalTier(fnNode.resolvedIdx, cand.localIdx);
    if (cand.escaped == 0) {
      gArcElided += 1;
    } else {
      let isAtomic: bool = cand.isAtomic != 0;
      let isUnique: bool = !isAtomic && tier == MEM_TIER_UNIQUE && cand.returned == 0;
      let cePtr: usize = isUnique ? findClassEntryByType(infoPtr, cand.typeId) : 0;
      let hasDirectDrop: bool = isUnique && isValidArcHookFn(findClassDropFn(infoPtr, cePtr));
      let hasRetainHook: bool = isValidArcHookFn(changetype<ArcProgInfo>(infoPtr).retainFnPtr);
      let earlyDropped: bool = false;
      if (isUnique && cand.parentBlockPtr != 0 && (hasDirectDrop || !hasRetainHook)) {
        let lastUseStmt: usize = ownershipGetLastUseStmt(fnNode.resolvedIdx, cand.localIdx);
        if (lastUseStmt != 0 && lastUseStmt != cand.letNodePtr) {
          let cur: usize = changetype<AstNode>(cand.letNodePtr).next;
          while (cur != 0 && cur != lastUseStmt) {
            cur = changetype<AstNode>(cur).next;
          }
          if (cur == lastUseStmt) {
            let lu = changetype<AstNode>(lastUseStmt);
            if (lu.kind != NK_RETURN) {
              let dropStmt: usize = makeArcDropStmt(infoPtr, cand, changetype<AstNode>(cand.letNodePtr), true);
              if (dropStmt != 0) {
                changetype<AstNode>(dropStmt).next = lu.next;
                lu.next = dropStmt;
                gArcEarlyDropped += 1;
                gArcUniqueDropped += 1;
                gArcInserted += 1;
                insertedHere += 1;
                earlyDropped = true;
              }
            }
          }
        }
      }
      if (!earlyDropped) {
        let letNode = changetype<AstNode>(cand.letNodePtr);
        let retainPtr: usize = hasDirectDrop ? 0 : makeArcRetainStmt(infoPtr, cand, letNode);
        let deferPtr: usize = makeArcReleaseDefer(infoPtr, cand, letNode, isUnique);
        insertArcOpsAfterLet(cand.letNodePtr, retainPtr, deferPtr, cand.parentBlockPtr);
        if (isUnique) gArcUniqueDropped += 1;
        if (isAtomic) {
          gArcAtomicInserted += 1;
          if (retainPtr != 0) gArcAtomicRetainInserted += 1;
        }
        gArcInserted += 1;
        insertedHere += 1;
      }
    }
    cp = cand.next;
  }
  return insertedHere;
}

@unsafe
export function arcProgram(progPtr: usize): i32 {
  gArcElided = 0;
  gArcInserted = 0;
  gArcUniqueDropped = 0;
  gArcEarlyDropped = 0;
  gArcReused = 0;
  gArcAtomicInserted = 0;
  gArcAtomicRetainInserted = 0;
  resetVarAtomicTable();
  if (progPtr == 0) return 0;

  let infoPtr: usize = buildProgInfo(progPtr);
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_GLOBAL_LET) {
      if (hasSharedAnnotation(cur) || isSharedType(infoPtr, d.resolvedType, d.typeNode)) {
        if (d.resolvedIdx >= 0) arcMarkAtomic(d.resolvedIdx);
      }
    } else if (d.kind == NK_FN && (d.op & 2) == 0) {
      arcFn(cur, infoPtr);
    }
    cur = d.next;
  }
  return gArcInserted;
}
