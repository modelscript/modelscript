// SPDX-License-Identifier: AGPL-3.0-or-later
// Compile-time Spring-like DI Verification & @Module Singleton Caching (`proxyBeanMethods = true`).
// Supports @Managed, @Module, @Provide(initMethod, destroyMethod), @Inject,
// @Singleton, @Transient, @Default, and @Named("...").

import { alloc, sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_CALL,
  NK_CAST,
  NK_CLASS,
  NK_DEFER,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FIELD,
  NK_FN,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INT,
  NK_LET,
  NK_METACLASS,
  NK_PARAM,
  NK_PROP,
  NK_RETURN,
  NK_STRUCT,
  appendChild,
  newNode,
} from "../../stage0/ast";
import { CERR_DI_ERROR, checkErrorCode } from "../../stage0/checker";
import { TK_EQ, TK_EQEQ, TK_LT, TK_NEQ } from "../../stage0/lexer";
import {
  DI_SCOPE_SINGLETON,
  DI_SCOPE_TRANSIENT,
  diAddDependency,
  diAddSubtype,
  diNew,
  diRegister,
  diVerifyGraph,
} from "../../std/platform/runtime/di";

let diCounter: i32 = 0;

function hasAnn(annChain: usize, namePtr: usize, nameLen: i32): usize {
  let cur: usize = annChain;
  while (cur != 0) {
    let a: AstNode = cur as AstNode;
    if (a.kind == NK_ANNOTATION && sliceEq(a.namePtr, a.nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = a.next;
  }
  return 0;
}

function getAnnAttr(annPtr: usize, keyPtr: usize, keyLen: i32): usize {
  if (annPtr == 0) return 0;
  let cur: usize = (annPtr as AstNode).firstChild;
  while (cur != 0) {
    let p: AstNode = cur as AstNode;
    if (p.kind == NK_PROP && sliceEq(p.namePtr, p.nameLen, keyPtr, keyLen)) {
      return cur;
    }
    cur = p.next;
  }
  return 0;
}

@unsafe
function internDiType(namesPtr: usize, lensPtr: usize, cntPtr: ptr<i32>, namePtr: usize, nameLen: i32): i32 {
  let cnt: i32 = cntPtr[0];
  for (let i: i32 = 0; i < cnt; i++) {
    let p: usize = load<i64>(namesPtr + ((i * 8) as usize)) as usize;
    let l: i32 = load<i32>(lensPtr + ((i * 4) as usize));
    if (sliceEq(p, l, namePtr, nameLen)) return i + 1;
  }
  if (cnt >= 500) return -1;
  store<i64>(namesPtr + ((cnt * 8) as usize), namePtr as i64);
  store<i32>(lensPtr + ((cnt * 4) as usize), nameLen);
  cntPtr[0] = cnt + 1;
  return cnt + 1;
}

@unsafe
function makeDiIdentName(prefix: usize, pLen: i32, idx: i32, outLenPtr: ptr<i32>): usize {
  let buf: usize = alloc(pLen + 16);
  for (let i: i32 = 0; i < pLen; i++) {
    store<u8>(buf + (i as usize), load<u8>(prefix + (i as usize)));
  }
  let pos: i32 = pLen;
  if (idx == 0) {
    store<u8>(buf + (pos as usize), 48);
    pos += 1;
  } else {
    let tmp: ptr<u8> = alloc(16) as ptr<u8>;
    let n: i32 = idx;
    let k: i32 = 0;
    while (n > 0) {
      tmp[k] = (48 + (n % 10)) as u8;
      n = n / 10;
      k += 1;
    }
    while (k > 0) {
      k -= 1;
      store<u8>(buf + (pos as usize), tmp[k]);
      pos += 1;
    }
  }
  store<u8>(buf + (pos as usize), 0);
  outLenPtr[0] = pos;
  return buf;
}

function cloneTypeRef(tyPtr: usize): usize {
  if (tyPtr == 0) return 0;
  let src: AstNode = tyPtr as AstNode;
  let dstPtr: usize = newNode(src.kind, src.line, src.col);
  let dst: AstNode = dstPtr as AstNode;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  if (src.firstChild != 0) {
    appendChild(dstPtr, cloneTypeRef(src.firstChild));
  }
  return dstPtr;
}

// Find a top-level function matching exact name or `_mK_<name>` mangled suffix.
@unsafe
function findTargetFnNode(progPtr: usize, namePtr: usize, nameLen: i32): usize {
  if (namePtr == 0 || nameLen <= 0) return 0;
  let prog: AstNode = progPtr as AstNode;
  let child: usize = prog.firstChild;
  while (child != 0) {
    let ch: AstNode = child as AstNode;
    if (ch.kind == NK_FN) {
      if (ch.nameLen == nameLen && sliceEq(ch.namePtr, ch.nameLen, namePtr, nameLen)) {
        return child;
      }
      if (ch.nameLen > nameLen) {
        let diff: i32 = ch.nameLen - nameLen;
        if (load<u8>(ch.namePtr + ((diff - 1) as usize)) == 95) { // '_'
          if (sliceEq(ch.namePtr + (diff as usize), nameLen, namePtr, nameLen)) {
            return child;
          }
        }
      }
    }
    child = ch.next;
  }
  return 0;
}

// Wrap `@Singleton @Provide` fn inside `@Module` with lazy singleton cache (`proxyBeanMethods = true`).
@unsafe
function wrapProvideSingleton(progPtr: usize, fnPtr: usize, initAttrPtr: usize, destroyAttrPtr: usize): void {
  let fnNode: AstNode = fnPtr as AstNode;
  if (fnNode.right == 0 || fnNode.extra == 0) return;

  let idx: i32 = diCounter;
  diCounter += 1;
  let lenPtr: ptr<i32> = alloc(4) as ptr<i32>;

  let hasNamePtr: usize = makeDiIdentName("__di_h_" as usize, 7, idx, lenPtr);
  let hasNameLen: i32 = lenPtr[0];
  let valNamePtr: usize = makeDiIdentName("__di_v_" as usize, 7, idx, lenPtr);
  let valNameLen: i32 = lenPtr[0];
  let facNamePtr: usize = makeDiIdentName("__di_f_" as usize, 7, idx, lenPtr);
  let facNameLen: i32 = lenPtr[0];

  // 1. global let __di_h_N: i32 = 0;
  let gHasPtr: usize = newNode(NK_GLOBAL_LET, fnNode.line, fnNode.col);
  let gHas: AstNode = gHasPtr as AstNode;
  gHas.namePtr = hasNamePtr;
  gHas.nameLen = hasNameLen;
  let i32Ty: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
  (i32Ty as AstNode).namePtr = "i32" as usize;
  (i32Ty as AstNode).nameLen = 3;
  gHas.typeNode = i32Ty;
  let zeroLit: usize = newNode(NK_INT, fnNode.line, fnNode.col);
  (zeroLit as AstNode).intVal = 0;
  gHas.right = zeroLit;
  appendChild(progPtr, gHasPtr);

  // 2. global let __di_v_N: <retType> = 0; (for scalar/ptr/usize return)
  let gValPtr: usize = newNode(NK_GLOBAL_LET, fnNode.line, fnNode.col);
  let gVal: AstNode = gValPtr as AstNode;
  gVal.namePtr = valNamePtr;
  gVal.nameLen = valNameLen;
  gVal.typeNode = cloneTypeRef(fnNode.extra);
  let zeroVal: usize = newNode(NK_INT, fnNode.line, fnNode.col);
  (zeroVal as AstNode).intVal = 0;
  gVal.right = zeroVal;
  appendChild(progPtr, gValPtr);

  // 3. fn __di_f_N(...) -> original body
  let facFnPtr: usize = newNode(NK_FN, fnNode.line, fnNode.col);
  let facFn: AstNode = facFnPtr as AstNode;
  facFn.namePtr = facNamePtr;
  facFn.nameLen = facNameLen;
  facFn.firstChild = fnNode.firstChild;
  facFn.extra = cloneTypeRef(fnNode.extra);
  facFn.right = fnNode.right;
  appendChild(progPtr, facFnPtr);

  // 4. Rewrite fn body:
  //    if (__di_h_N == 0) { __di_v_N = __di_f_N(...); [initMethod(__di_v_N);] __di_h_N = 1; }
  //    return __di_v_N;
  let newBody: usize = newNode(NK_BLOCK, fnNode.line, fnNode.col);

  let idHasCmp: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
  (idHasCmp as AstNode).namePtr = hasNamePtr;
  (idHasCmp as AstNode).nameLen = hasNameLen;
  let zeroCmp: usize = newNode(NK_INT, fnNode.line, fnNode.col);
  (zeroCmp as AstNode).intVal = 0;
  let condPtr: usize = newNode(NK_BINARY, fnNode.line, fnNode.col);
  let cond: AstNode = condPtr as AstNode;
  cond.op = TK_EQEQ;
  cond.left = idHasCmp;
  cond.right = zeroCmp;

  let thenBlk: usize = newNode(NK_BLOCK, fnNode.line, fnNode.col);

  // __di_v_N = __di_f_N(args...)
  let callCallee: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
  (callCallee as AstNode).namePtr = facNamePtr;
  (callCallee as AstNode).nameLen = facNameLen;
  let callFac: usize = newNode(NK_CALL, fnNode.line, fnNode.col);
  (callFac as AstNode).left = callCallee;
  let pCur: usize = fnNode.firstChild;
  while (pCur != 0) {
    let pn: AstNode = pCur as AstNode;
    let argId: usize = newNode(NK_IDENT, pn.line, pn.col);
    (argId as AstNode).namePtr = pn.namePtr;
    (argId as AstNode).nameLen = pn.nameLen;
    appendChild(callFac, argId);
    pCur = pn.next;
  }
  let lhsVal: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
  (lhsVal as AstNode).namePtr = valNamePtr;
  (lhsVal as AstNode).nameLen = valNameLen;
  let assignVal: usize = newNode(NK_ASSIGN, fnNode.line, fnNode.col);
  (assignVal as AstNode).op = TK_EQ;
  (assignVal as AstNode).left = lhsVal;
  (assignVal as AstNode).right = callFac;
  let stmtVal: usize = newNode(NK_EXPR_STMT, fnNode.line, fnNode.col);
  (stmtVal as AstNode).left = assignVal;
  appendChild(thenBlk, stmtVal);

  // Optional initMethod(__di_v_N)
  if (initAttrPtr != 0) {
    let ia: AstNode = initAttrPtr as AstNode;
    if (ia.extPtr != 0 && ia.extLen > 0) {
      let targetFn: usize = findTargetFnNode(progPtr, ia.extPtr, ia.extLen);
      if (targetFn == 0) checkErrorCode(fnNode, CERR_DI_ERROR, 0, 0);
      let tf: AstNode = targetFn as AstNode;
      let initCallee: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
      (initCallee as AstNode).namePtr = tf.namePtr if targetFn != 0 else ia.extPtr;
      (initCallee as AstNode).nameLen = tf.nameLen if targetFn != 0 else ia.extLen;
      let initCall: usize = newNode(NK_CALL, fnNode.line, fnNode.col);
      (initCall as AstNode).left = initCallee;
      let initArg: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
      (initArg as AstNode).namePtr = valNamePtr;
      (initArg as AstNode).nameLen = valNameLen;
      appendChild(initCall, initArg);
      let initStmt: usize = newNode(NK_EXPR_STMT, fnNode.line, fnNode.col);
      (initStmt as AstNode).left = initCall;
      appendChild(thenBlk, initStmt);
    }
  }

  // Optional destroyMethod(__di_v_N) -> `defer { if (__di_h_N != 0) destroyMethod(__di_v_N); }` in `main`
  if (destroyAttrPtr != 0) {
    let da: AstNode = destroyAttrPtr as AstNode;
    if (da.extPtr != 0 && da.extLen > 0) {
      let dFn: usize = findTargetFnNode(progPtr, da.extPtr, da.extLen);
      let mainFn: usize = findTargetFnNode(progPtr, "main" as usize, 4);
      if (dFn != 0 && mainFn != 0 && (mainFn as AstNode).right != 0) {
        let df: AstNode = dFn as AstNode;
        let dCallee: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
        (dCallee as AstNode).namePtr = df.namePtr;
        (dCallee as AstNode).nameLen = df.nameLen;
        let dCall: usize = newNode(NK_CALL, fnNode.line, fnNode.col);
        (dCall as AstNode).left = dCallee;
        let dArg: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
        (dArg as AstNode).namePtr = valNamePtr;
        (dArg as AstNode).nameLen = valNameLen;
        appendChild(dCall, dArg);
        let dStmt: usize = newNode(NK_EXPR_STMT, fnNode.line, fnNode.col);
        (dStmt as AstNode).left = dCall;
        let dThen: usize = newNode(NK_BLOCK, fnNode.line, fnNode.col);
        appendChild(dThen, dStmt);

        let dHasId: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
        (dHasId as AstNode).namePtr = hasNamePtr;
        (dHasId as AstNode).nameLen = hasNameLen;
        let dZero: usize = newNode(NK_INT, fnNode.line, fnNode.col);
        (dZero as AstNode).intVal = 0;
        let dCond: usize = newNode(NK_BINARY, fnNode.line, fnNode.col);
        (dCond as AstNode).op = TK_NEQ;
        (dCond as AstNode).left = dHasId;
        (dCond as AstNode).right = dZero;
        let dIf: usize = newNode(NK_IF, fnNode.line, fnNode.col);
        (dIf as AstNode).left = dCond;
        (dIf as AstNode).right = dThen;

        let deferNode: usize = newNode(NK_DEFER, fnNode.line, fnNode.col);
        (deferNode as AstNode).left = dIf;
        let mainBody: AstNode = ((mainFn as AstNode).right) as AstNode;
        (deferNode as AstNode).next = mainBody.firstChild;
        mainBody.firstChild = deferNode;
      }
    }
  }

  // __di_h_N = 1
  let lhsHas: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
  (lhsHas as AstNode).namePtr = hasNamePtr;
  (lhsHas as AstNode).nameLen = hasNameLen;
  let oneLit: usize = newNode(NK_INT, fnNode.line, fnNode.col);
  (oneLit as AstNode).intVal = 1;
  let assignHas: usize = newNode(NK_ASSIGN, fnNode.line, fnNode.col);
  (assignHas as AstNode).op = TK_EQ;
  (assignHas as AstNode).left = lhsHas;
  (assignHas as AstNode).right = oneLit;
  let stmtHas: usize = newNode(NK_EXPR_STMT, fnNode.line, fnNode.col);
  (stmtHas as AstNode).left = assignHas;
  appendChild(thenBlk, stmtHas);

  let ifPtr: usize = newNode(NK_IF, fnNode.line, fnNode.col);
  (ifPtr as AstNode).left = condPtr;
  (ifPtr as AstNode).right = thenBlk;
  appendChild(newBody, ifPtr);

  let retId: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
  (retId as AstNode).namePtr = valNamePtr;
  (retId as AstNode).nameLen = valNameLen;
  let retStmt: usize = newNode(NK_RETURN, fnNode.line, fnNode.col);
  (retStmt as AstNode).left = retId;
  appendChild(newBody, retStmt);

  fnNode.right = newBody;
}

@unsafe
function emitSyscallLeaf(
  blkPtr: usize,
  nr: i32,
  fnPtr: usize,
  pNames: ptr<usize>,
  pLens: ptr<i32>
): void {
  let hNode: AstNode = fnPtr as AstNode;
  let lhsId: usize = newNode(NK_IDENT, 1, 1);
  (lhsId as AstNode).namePtr = "sysno" as usize;
  (lhsId as AstNode).nameLen = 5;
  let rhsInt: usize = newNode(NK_INT, 1, 1);
  (rhsInt as AstNode).intVal = nr;
  let cmpN: usize = newNode(NK_BINARY, 1, 1);
  (cmpN as AstNode).op = TK_EQEQ;
  (cmpN as AstNode).left = lhsId;
  (cmpN as AstNode).right = rhsInt;

  let calId: usize = newNode(NK_IDENT, 1, 1);
  (calId as AstNode).namePtr = hNode.namePtr;
  (calId as AstNode).nameLen = hNode.nameLen;
  let callN: usize = newNode(NK_CALL, 1, 1);
  (callN as AstNode).left = calId;
  // Pass only as many args as handler expects
  let hp: usize = hNode.firstChild;
  let ai: i32 = 1;
  while (hp != 0 && ai <= 4) {
    let aId: usize = newNode(NK_IDENT, 1, 1);
    (aId as AstNode).namePtr = pNames[ai];
    (aId as AstNode).nameLen = pLens[ai];
    appendChild(callN, aId);
    ai += 1;
    hp = (hp as AstNode).next;
  }
  let retN: usize = newNode(NK_RETURN, 1, 1);
  (retN as AstNode).left = callN;
  let ifBlk: usize = newNode(NK_BLOCK, 1, 1);
  appendChild(ifBlk, retN);
  let ifN: usize = newNode(NK_IF, 1, 1);
  (ifN as AstNode).left = cmpN;
  (ifN as AstNode).right = ifBlk;
  appendChild(blkPtr, ifN);
}

@unsafe
function emitSyscallDispatchRange(
  blkPtr: usize,
  scNums: usize,
  scFns: usize,
  pNames: ptr<usize>,
  pLens: ptr<i32>,
  lo: i32,
  hi: i32
): void {
  if (hi - lo <= 2) {
    for (let k: i32 = lo; k < hi; k++) {
      let nr: i32 = load<i32>(scNums + ((k * 4) as usize));
      let fnPtr: usize = load<i64>(scFns + ((k * 8) as usize)) as usize;
      emitSyscallLeaf(blkPtr, nr, fnPtr, pNames, pLens);
    }
    return;
  }
  let mid: i32 = lo + ((hi - lo) >> 1);
  let midNr: i32 = load<i32>(scNums + ((mid * 4) as usize));

  let lhsId: usize = newNode(NK_IDENT, 1, 1);
  (lhsId as AstNode).namePtr = "sysno" as usize;
  (lhsId as AstNode).nameLen = 5;
  let rhsInt: usize = newNode(NK_INT, 1, 1);
  (rhsInt as AstNode).intVal = midNr;
  let cmpLt: usize = newNode(NK_BINARY, 1, 1);
  (cmpLt as AstNode).op = TK_LT;
  (cmpLt as AstNode).left = lhsId;
  (cmpLt as AstNode).right = rhsInt;

  let thenBlk: usize = newNode(NK_BLOCK, 1, 1);
  emitSyscallDispatchRange(thenBlk, scNums, scFns, pNames, pLens, lo, mid);

  let elseBlk: usize = newNode(NK_BLOCK, 1, 1);
  emitSyscallDispatchRange(elseBlk, scNums, scFns, pNames, pLens, mid, hi);

  let ifN: usize = newNode(NK_IF, 1, 1);
  (ifN as AstNode).left = cmpLt;
  (ifN as AstNode).right = thenBlk;
  (ifN as AstNode).extra = elseBlk;
  appendChild(blkPtr, ifN);
}

@unsafe
function scanDiRefsInAst(
  nodePtr: usize,
  depth: i32,
  provNodes: usize,
  provCount: i32,
  provDirectRef: usize,
  outFlagsPtr: ptr<i32>
): void {
  if (nodePtr == 0 || depth > 96) return;
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_IDENT && n.namePtr != 0 && n.nameLen > 0) {
    if (sliceEq(n.namePtr, n.nameLen, "diBootAll" as usize, 9)) {
      outFlagsPtr[0] = outFlagsPtr[0] | 1;
    }
    for (let i: i32 = 0; i < provCount; i++) {
      let pn: AstNode = (load<i64>(provNodes + ((i * 8) as usize)) as usize) as AstNode;
      if (pn.nameLen > 0 && sliceEq(n.namePtr, n.nameLen, pn.namePtr, pn.nameLen)) {
        store<i32>(provDirectRef + ((i * 4) as usize), 1);
        outFlagsPtr[0] = outFlagsPtr[0] | 2;
      }
    }
    return;
  }
  if (n.left != 0) scanDiRefsInAst(n.left, depth + 1, provNodes, provCount, provDirectRef, outFlagsPtr);
  if (n.right != 0) scanDiRefsInAst(n.right, depth + 1, provNodes, provCount, provDirectRef, outFlagsPtr);
  if (n.extra != 0) scanDiRefsInAst(n.extra, depth + 1, provNodes, provCount, provDirectRef, outFlagsPtr);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    scanDiRefsInAst(ch, depth + 1, provNodes, provCount, provDirectRef, outFlagsPtr);
    ch = (ch as AstNode).next;
  }
}

function diTypeIsVoid(typePtr: usize): bool {
  if (typePtr == 0) return true;
  let tn: AstNode = typePtr as AstNode;
  return tn.nameLen == 4 && sliceEq(tn.namePtr, tn.nameLen, "void" as usize, 4);
}

@unsafe
function diHasProviderForType(
  reqTid: i32,
  managedTids: usize,
  managedCount: i32,
  provRetTid: usize,
  provCount: i32,
  parentOfTid: usize
): bool {
  if (reqTid <= 0) return false;
  for (let i: i32 = 0; i < managedCount; i++) {
    let tid: i32 = load<i32>(managedTids + ((i * 4) as usize));
    let cur: i32 = tid;
    let hops: i32 = 0;
    while (cur > 0 && hops < 16) {
      if (cur == reqTid) return true;
      cur = load<i32>(parentOfTid + ((cur * 4) as usize));
      hops += 1;
    }
  }
  for (let i: i32 = 0; i < provCount; i++) {
    let tid: i32 = load<i32>(provRetTid + ((i * 4) as usize));
    let cur: i32 = tid;
    let hops: i32 = 0;
    while (cur > 0 && hops < 16) {
      if (cur == reqTid) return true;
      cur = load<i32>(parentOfTid + ((cur * 4) as usize));
      hops += 1;
    }
  }
  return false;
}

@unsafe
function diIsSubtypeOrEq(subTid: i32, baseTid: i32, parentOfTid: usize): bool {
  let cur: i32 = subTid;
  let hops: i32 = 0;
  while (cur > 0 && hops < 16) {
    if (cur == baseTid) return true;
    cur = load<i32>(parentOfTid + ((cur * 4) as usize));
    hops += 1;
  }
  return false;
}

@unsafe
export function verifyDiProgram(progPtr: usize): i32 {
  if (progPtr == 0) return 0;

  // Step 1: Scan @Syscall(nr) and @Irq(vec) annotations across top-level functions
  let scCount: i32 = 0;
  let scNums: usize = alloc(256 * 4);
  let scFns: usize = alloc(256 * 8);
  let irqCount: i32 = 0;
  let irqVecs: usize = alloc(64 * 4);
  let irqFns: usize = alloc(64 * 8);

  let sCur: usize = (progPtr as AstNode).firstChild;
  while (sCur != 0) {
    let sd: AstNode = sCur as AstNode;
    if (sd.kind == NK_FN) {
      let scAnn: usize = hasAnn(sd.typeNode, "Syscall" as usize, 7);
      if (scAnn != 0 && scCount < 256) {
        let nr: i32 = (scAnn as AstNode).intVal;
        for (let k: i32 = 0; k < scCount; k++) {
          if (load<i32>(scNums + ((k * 4) as usize)) == nr) {
            checkErrorCode(sd, CERR_DI_ERROR, 0, 0);
            return 1;
          }
        }
        store<i32>(scNums + ((scCount * 4) as usize), nr);
        store<i64>(scFns + ((scCount * 8) as usize), sCur as i64);
        scCount += 1;
      }
      let iqAnn: usize = hasAnn(sd.typeNode, "Irq" as usize, 3);
      if (iqAnn != 0 && irqCount < 64) {
        let vec: i32 = (iqAnn as AstNode).intVal;
        for (let k: i32 = 0; k < irqCount; k++) {
          if (load<i32>(irqVecs + ((k * 4) as usize)) == vec) {
            checkErrorCode(sd, CERR_DI_ERROR, 0, 0);
            return 1;
          }
        }
        store<i32>(irqVecs + ((irqCount * 4) as usize), vec);
        store<i64>(irqFns + ((irqCount * 8) as usize), sCur as i64);
        irqCount += 1;
      }
    }
    sCur = sd.next;
  }

  if (scCount > 0 && findTargetFnNode(progPtr, "diSyscallDispatch" as usize, 17) == 0) {
    let dFnPtr: usize = newNode(NK_FN, 1, 1);
    let dFn: AstNode = dFnPtr as AstNode;
    dFn.namePtr = "diSyscallDispatch" as usize;
    dFn.nameLen = 17;
    let scEntryAnn: usize = newNode(NK_ANNOTATION, 1, 1);
    (scEntryAnn as AstNode).namePtr = "syscall_entry" as usize;
    (scEntryAnn as AstNode).nameLen = 13;
    dFn.typeNode = scEntryAnn;

    let i64Ty: usize = newNode(NK_IDENT, 1, 1);
    (i64Ty as AstNode).namePtr = "i64" as usize;
    (i64Ty as AstNode).nameLen = 3;
    dFn.extra = i64Ty;

    let pNames: ptr<usize> = alloc(5 * 8) as ptr<usize>;
    let pLens: ptr<i32> = alloc(5 * 4) as ptr<i32>;
    pNames[0] = "sysno" as usize; pLens[0] = 5;
    pNames[1] = "arg1" as usize;  pLens[1] = 4;
    pNames[2] = "arg2" as usize;  pLens[2] = 4;
    pNames[3] = "arg3" as usize;  pLens[3] = 4;
    pNames[4] = "arg4" as usize;  pLens[4] = 4;
    for (let pi: i32 = 0; pi < 5; pi++) {
      let pn: usize = newNode(NK_PARAM, 1, 1);
      (pn as AstNode).namePtr = pNames[pi];
      (pn as AstNode).nameLen = pLens[pi];
      (pn as AstNode).typeNode = cloneTypeRef(i64Ty);
      appendChild(dFnPtr, pn);
    }

    let dBlk: usize = newNode(NK_BLOCK, 1, 1);
    if (scCount >= 8) {
      // Sort (nr, fnNode) ascending by nr and emit a balanced O(log N) binary-search tree
      for (let i: i32 = 1; i < scCount; i++) {
        let keyNr: i32 = load<i32>(scNums + ((i * 4) as usize));
        let keyFn: i64 = load<i64>(scFns + ((i * 8) as usize));
        let j: i32 = i - 1;
        while (j >= 0 && load<i32>(scNums + ((j * 4) as usize)) > keyNr) {
          store<i32>(scNums + (((j + 1) * 4) as usize), load<i32>(scNums + ((j * 4) as usize)));
          store<i64>(scFns + (((j + 1) * 8) as usize), load<i64>(scFns + ((j * 8) as usize)));
          j -= 1;
        }
        store<i32>(scNums + (((j + 1) * 4) as usize), keyNr);
        store<i64>(scFns + (((j + 1) * 8) as usize), keyFn);
      }
      emitSyscallDispatchRange(dBlk, scNums, scFns, pNames, pLens, 0, scCount);
    } else {
      for (let k: i32 = 0; k < scCount; k++) {
        let nr: i32 = load<i32>(scNums + ((k * 4) as usize));
        let fnPtr: usize = load<i64>(scFns + ((k * 8) as usize)) as usize;
        emitSyscallLeaf(dBlk, nr, fnPtr, pNames, pLens);
      }
    }

    let negInt: usize = newNode(NK_INT, 1, 1);
    (negInt as AstNode).intVal = -38; // -ENOSYS
    let negCast: usize = newNode(NK_CAST, 1, 1);
    (negCast as AstNode).left = negInt;
    (negCast as AstNode).typeNode = cloneTypeRef(i64Ty);
    let defRet: usize = newNode(NK_RETURN, 1, 1);
    (defRet as AstNode).left = negCast;
    appendChild(dBlk, defRet);
    dFn.right = dBlk;
    appendChild(progPtr, dFnPtr);
  }

  if (irqCount > 0 && findTargetFnNode(progPtr, "diInstallIrqs" as usize, 13) == 0) {
    let iFnPtr: usize = newNode(NK_FN, 1, 1);
    let iFn: AstNode = iFnPtr as AstNode;
    iFn.namePtr = "diInstallIrqs" as usize;
    iFn.nameLen = 13;
    let voidTy2: usize = newNode(NK_IDENT, 1, 1);
    (voidTy2 as AstNode).namePtr = "void" as usize;
    (voidTy2 as AstNode).nameLen = 4;
    iFn.extra = voidTy2;

    let usizeTy: usize = newNode(NK_IDENT, 1, 1);
    (usizeTy as AstNode).namePtr = "usize" as usize;
    (usizeTy as AstNode).nameLen = 5;
    let idtParam: usize = newNode(NK_PARAM, 1, 1);
    (idtParam as AstNode).namePtr = "idt" as usize;
    (idtParam as AstNode).nameLen = 3;
    (idtParam as AstNode).typeNode = usizeTy;
    appendChild(iFnPtr, idtParam);

    let iBlk: usize = newNode(NK_BLOCK, 1, 1);
    for (let k: i32 = 0; k < irqCount; k++) {
      let vec: i32 = load<i32>(irqVecs + ((k * 4) as usize));
      let hNode: AstNode = (load<i64>(irqFns + ((k * 8) as usize)) as usize) as AstNode;
      // idtSetGate(idt, vec, fnAddr(handler), 0x8E as u8)
      let setCal: usize = newNode(NK_IDENT, 1, 1);
      (setCal as AstNode).namePtr = "idtSetGate" as usize;
      (setCal as AstNode).nameLen = 10;
      let setCall: usize = newNode(NK_CALL, 1, 1);
      (setCall as AstNode).left = setCal;

      let aIdt: usize = newNode(NK_IDENT, 1, 1);
      (aIdt as AstNode).namePtr = "idt" as usize;
      (aIdt as AstNode).nameLen = 3;
      appendChild(setCall, aIdt);

      let aVec: usize = newNode(NK_INT, 1, 1);
      (aVec as AstNode).intVal = vec;
      appendChild(setCall, aVec);

      let fnAddrCal: usize = newNode(NK_IDENT, 1, 1);
      (fnAddrCal as AstNode).namePtr = "fnAddr" as usize;
      (fnAddrCal as AstNode).nameLen = 6;
      let fnAddrCall: usize = newNode(NK_CALL, 1, 1);
      (fnAddrCall as AstNode).left = fnAddrCal;
      let hIdent: usize = newNode(NK_IDENT, 1, 1);
      (hIdent as AstNode).namePtr = hNode.namePtr;
      (hIdent as AstNode).nameLen = hNode.nameLen;
      appendChild(fnAddrCall, hIdent);
      appendChild(setCall, fnAddrCall);

      let aFlags: usize = newNode(NK_INT, 1, 1);
      (aFlags as AstNode).intVal = 0x8E;
      appendChild(setCall, aFlags);

      let stN: usize = newNode(NK_EXPR_STMT, 1, 1);
      (stN as AstNode).left = setCall;
      appendChild(iBlk, stN);
    }
    iFn.right = iBlk;
    appendChild(progPtr, iFnPtr);
  }

  // Step 2: Collect @Managed, @Module, and @Provide declarations without mutating AST yet
  let diPtr: usize = diNew();
  let typeNames: usize = alloc(512 * 8);
  let typeLens: usize = alloc(512 * 4);
  let parentOfTid: usize = alloc(512 * 4);
  for (let ti: i32 = 0; ti < 512; ti++) store<i32>(parentOfTid + ((ti * 4) as usize), 0);
  let typeCntPtr: ptr<i32> = alloc(4) as ptr<i32>;
  typeCntPtr[0] = 0;

  let hasManagedOrModule: bool = false;
  let lastDiNode: usize = 0;

  let managedNodes: usize = alloc(128 * 8);
  let managedTids: usize = alloc(128 * 4);
  let managedCount: i32 = 0;

  let provNodes: usize = alloc(128 * 8);
  let provInModule: usize = alloc(128 * 4);
  let provRetTid: usize = alloc(128 * 4);
  let provQualPtr: usize = alloc(128 * 8);
  let provQualLen: usize = alloc(128 * 4);
  let provIsTrans: usize = alloc(128 * 4);
  let provIsDef: usize = alloc(128 * 4);
  let provParamCnt: ptr<i32> = alloc(128 * 4) as ptr<i32>;
  let provDirectRef: usize = alloc(128 * 4);
  let provActive: ptr<i32> = alloc(128 * 4) as ptr<i32>;
  let provCheckDeps: ptr<i32> = alloc(128 * 4) as ptr<i32>;
  let provScanned: ptr<i32> = alloc(128 * 4) as ptr<i32>;
  for (let zi: i32 = 0; zi < 128; zi++) {
    store<i32>(provDirectRef + ((zi * 4) as usize), 0);
    provActive[zi] = 0;
    provCheckDeps[zi] = 0;
    provScanned[zi] = 0;
  }
  let provInitAttr: usize = alloc(128 * 8);
  let provDestAttr: usize = alloc(128 * 8);
  let provCount: i32 = 0;

  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if ((d.kind == NK_ENTITY || d.kind == NK_METACLASS || d.kind == NK_CLASS || d.kind == NK_STRUCT) && d.nameLen > 0) {
      let tid: i32 = internDiType(typeNames, typeLens, typeCntPtr, d.namePtr, d.nameLen);
      if (d.left != 0 && tid > 0) {
        let baseRef: AstNode = d.left as AstNode;
        if (baseRef.nameLen > 0) {
          let pid: i32 = internDiType(typeNames, typeLens, typeCntPtr, baseRef.namePtr, baseRef.nameLen);
          if (pid > 0) {
            diAddSubtype(diPtr, pid, tid);
            store<i32>(parentOfTid + ((tid * 4) as usize), pid);
          }
        }
      }
      if (d.typeNode != 0 && tid > 0) {
        let metaRef: AstNode = d.typeNode as AstNode;
        if (metaRef.nameLen > 0) {
          let pid: i32 = internDiType(typeNames, typeLens, typeCntPtr, metaRef.namePtr, metaRef.nameLen);
          if (pid > 0) {
            diAddSubtype(diPtr, pid, tid);
            if (load<i32>(parentOfTid + ((tid * 4) as usize)) == 0) {
              store<i32>(parentOfTid + ((tid * 4) as usize), pid);
            }
          }
        }
      }

      let annChain: usize = d.extra;
      let managedAnn: usize = hasAnn(annChain, "Managed" as usize, 7);
      let moduleAnn: usize = hasAnn(annChain, "Module" as usize, 6);

      if (managedAnn != 0 && managedCount < 128) {
        hasManagedOrModule = true;
        lastDiNode = cur;
        store<i64>(managedNodes + ((managedCount * 8) as usize), cur as i64);
        store<i32>(managedTids + ((managedCount * 4) as usize), tid);
        managedCount += 1;
      }

      if (moduleAnn != 0) {
        hasManagedOrModule = true;
        lastDiNode = cur;
        let ch: usize = d.firstChild;
        while (ch != 0) {
          let m: AstNode = ch as AstNode;
          if (m.kind == NK_FN && provCount < 128) {
            let fnAnn: usize = m.typeNode;
            let provAnn: usize = hasAnn(fnAnn, "Provide" as usize, 7);
            if (provAnn != 0 && m.extra != 0) {
              let retTy: AstNode = m.extra as AstNode;
              let retTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, retTy.namePtr, retTy.nameLen);
              let fNamed: usize = hasAnn(fnAnn, "Named" as usize, 5);
              let qPtr: usize = (fNamed as AstNode).extPtr if fNamed != 0 else 0;
              let qLen: i32 = (fNamed as AstNode).extLen if fNamed != 0 else 0;
              let pCnt: i32 = 0;
              let p: usize = m.firstChild;
              while (p != 0) {
                let pn: AstNode = p as AstNode;
                if (pn.kind == NK_PARAM && pn.typeNode != 0) {
                  let pTy: AstNode = pn.typeNode as AstNode;
                  internDiType(typeNames, typeLens, typeCntPtr, pTy.namePtr, pTy.nameLen);
                  pCnt += 1;
                }
                p = pn.next;
              }
              store<i64>(provNodes + ((provCount * 8) as usize), ch as i64);
              store<i32>(provInModule + ((provCount * 4) as usize), 1);
              store<i32>(provRetTid + ((provCount * 4) as usize), retTid);
              store<i64>(provQualPtr + ((provCount * 8) as usize), qPtr as i64);
              store<i32>(provQualLen + ((provCount * 4) as usize), qLen);
              store<i32>(provIsTrans + ((provCount * 4) as usize), 1 if hasAnn(fnAnn, "Transient" as usize, 9) != 0 else 0);
              store<i32>(provIsDef + ((provCount * 4) as usize), 1 if hasAnn(fnAnn, "Default" as usize, 7) != 0 else 0);
              provParamCnt[provCount] = pCnt;
              store<i32>(provDirectRef + ((provCount * 4) as usize), 0);
              provActive[provCount] = 1;
              provCheckDeps[provCount] = 1;
              store<i64>(provInitAttr + ((provCount * 8) as usize), getAnnAttr(provAnn, "initMethod" as usize, 10) as i64);
              store<i64>(provDestAttr + ((provCount * 8) as usize), getAnnAttr(provAnn, "destroyMethod" as usize, 13) as i64);
              provCount += 1;
            }
          }
          ch = m.next;
        }
      }
    } else if (d.kind == NK_FN) {
      let fnAnn: usize = d.typeNode;
      let provAnn: usize = hasAnn(fnAnn, "Provide" as usize, 7);
      if (provAnn != 0 && d.extra != 0 && provCount < 128) {
        let retTy: AstNode = d.extra as AstNode;
        let retTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, retTy.namePtr, retTy.nameLen);
        let fNamed: usize = hasAnn(fnAnn, "Named" as usize, 5);
        let qPtr: usize = (fNamed as AstNode).extPtr if fNamed != 0 else 0;
        let qLen: i32 = (fNamed as AstNode).extLen if fNamed != 0 else 0;
        let pCnt: i32 = 0;
        let p: usize = d.firstChild;
        while (p != 0) {
          let pn: AstNode = p as AstNode;
          if (pn.kind == NK_PARAM && pn.typeNode != 0) {
            let pTy: AstNode = pn.typeNode as AstNode;
            internDiType(typeNames, typeLens, typeCntPtr, pTy.namePtr, pTy.nameLen);
            pCnt += 1;
          }
          p = pn.next;
        }
        store<i64>(provNodes + ((provCount * 8) as usize), cur as i64);
        store<i32>(provInModule + ((provCount * 4) as usize), 0);
        store<i32>(provRetTid + ((provCount * 4) as usize), retTid);
        store<i64>(provQualPtr + ((provCount * 8) as usize), qPtr as i64);
        store<i32>(provQualLen + ((provCount * 4) as usize), qLen);
        store<i32>(provIsTrans + ((provCount * 4) as usize), 1 if hasAnn(fnAnn, "Transient" as usize, 9) != 0 else 0);
        store<i32>(provIsDef + ((provCount * 4) as usize), 1 if hasAnn(fnAnn, "Default" as usize, 7) != 0 else 0);
        provParamCnt[provCount] = pCnt;
        store<i32>(provDirectRef + ((provCount * 4) as usize), 0);
        provActive[provCount] = 0;
        provCheckDeps[provCount] = 0;
        store<i64>(provInitAttr + ((provCount * 8) as usize), getAnnAttr(provAnn, "initMethod" as usize, 10) as i64);
        store<i64>(provDestAttr + ((provCount * 8) as usize), getAnnAttr(provAnn, "destroyMethod" as usize, 13) as i64);
        provCount += 1;
      }
    }
    cur = d.next;
  }

  // Step 3: Check whether the program actually uses DI (or only imports unused @Provide helpers)
  let scanFlagsPtr: ptr<i32> = alloc(4) as ptr<i32>;
  scanFlagsPtr[0] = 0;
  if (provCount > 0 || hasManagedOrModule) {
    let rc: usize = (progPtr as AstNode).firstChild;
    while (rc != 0) {
      let rd: AstNode = rc as AstNode;
      if (rd.kind == NK_FN && (rd.op & 2) == 0 && rd.right != 0 && hasAnn(rd.typeNode, "Provide" as usize, 7) == 0) {
        scanDiRefsInAst(rd.right, 0, provNodes, provCount, provDirectRef, scanFlagsPtr);
      } else if (rd.kind == NK_GLOBAL_LET && rd.right != 0) {
        scanDiRefsInAst(rd.right, 0, provNodes, provCount, provDirectRef, scanFlagsPtr);
      } else if (rd.kind == NK_CLASS || rd.kind == NK_ENTITY || rd.kind == NK_STRUCT) {
        let mc: usize = rd.firstChild;
        while (mc != 0) {
          let mn: AstNode = mc as AstNode;
          if (mn.kind == NK_FN && mn.right != 0 && hasAnn(mn.typeNode, "Provide" as usize, 7) == 0) {
            scanDiRefsInAst(mn.right, 0, provNodes, provCount, provDirectRef, scanFlagsPtr);
          }
          mc = mn.next;
        }
      }
      rc = rd.next;
    }
  }

  let referencesDiBootAll: bool = (scanFlagsPtr[0] & 1) != 0;
  let hasDirectProvideRef: bool = (scanFlagsPtr[0] & 2) != 0;
  if (!hasManagedOrModule && !referencesDiBootAll && !hasDirectProvideRef) {
    return 0;
  }

  // Propagate direct calls inside active/referenced @Provide bodies
  let refProp: bool = true;
  while (refProp) {
    refProp = false;
    for (let i: i32 = 0; i < provCount; i++) {
      if (provScanned[i] == 0 && (load<i32>(provDirectRef + ((i * 4) as usize)) != 0 || provActive[i] != 0)) {
        provScanned[i] = 1;
        refProp = true;
        let pn: AstNode = (load<i64>(provNodes + ((i * 8) as usize)) as usize) as AstNode;
        if (pn.right != 0) {
          let subFlagsPtr: ptr<i32> = alloc(4) as ptr<i32>;
          subFlagsPtr[0] = 0;
          scanDiRefsInAst(pn.right, 0, provNodes, provCount, provDirectRef, subFlagsPtr);
          if ((subFlagsPtr[0] & 1) != 0) referencesDiBootAll = true;
        }
      }
    }
  }

  // Step 4: Determine reachable/requested @Provide providers
  let requestedType: ptr<i32> = alloc(512 * 4) as ptr<i32>;
  for (let ti: i32 = 0; ti < 512; ti++) requestedType[ti] = 0;

  // Register @Managed providers and collect their requested dependency types
  for (let mi: i32 = 0; mi < managedCount; mi++) {
    let mPtr: usize = load<i64>(managedNodes + ((mi * 8) as usize)) as usize;
    let d: AstNode = mPtr as AstNode;
    let tid: i32 = load<i32>(managedTids + ((mi * 4) as usize));
    let annChain: usize = d.extra;
    let managedAnn: usize = hasAnn(annChain, "Managed" as usize, 7);
    let namedAnn: usize = hasAnn(annChain, "Named" as usize, 5);
    let qPtr: usize = (namedAnn as AstNode).extPtr if namedAnn != 0 else (managedAnn as AstNode).extPtr;
    let qLen: i32 = (namedAnn as AstNode).extLen if namedAnn != 0 else (managedAnn as AstNode).extLen;
    let isTrans: bool = hasAnn(annChain, "Transient" as usize, 9) != 0;
    let isDef: i32 = 1 if hasAnn(annChain, "Default" as usize, 7) != 0 else 0;
    let provId: i32 = diRegister(
      diPtr, tid, qPtr, qLen, DI_SCOPE_TRANSIENT if isTrans else DI_SCOPE_SINGLETON, isDef, 1, 0, 0
    );

    let ch: usize = d.firstChild;
    while (ch != 0) {
      let m: AstNode = ch as AstNode;
      if ((m.kind == NK_PROP || m.kind == NK_FIELD) && m.typeNode != 0) {
        let fAnn: usize = m.extra;
        if (hasAnn(fAnn, "Inject" as usize, 6) != 0) {
          let reqTy: AstNode = m.typeNode as AstNode;
          let reqTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, reqTy.namePtr, reqTy.nameLen);
          let fNamed: usize = hasAnn(fAnn, "Named" as usize, 5);
          let fnPtr: usize = (fNamed as AstNode).extPtr if fNamed != 0 else 0;
          let fnLen: i32 = (fNamed as AstNode).extLen if fNamed != 0 else 0;
          diAddDependency(diPtr, provId, reqTid, fnPtr, fnLen);
          if (reqTid > 0 && reqTid < 512) requestedType[reqTid] = 1;
        }
      } else if (m.kind == 12 && sliceEq(m.namePtr, m.nameLen, "inject" as usize, 6)) {
        let ex: usize = m.firstChild;
        while (ex != 0) {
          let exn: AstNode = ex as AstNode;
          if (exn.kind == NK_CALL && exn.firstChild != 0) {
            let reqTy: AstNode = exn.firstChild as AstNode;
            let reqTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, reqTy.namePtr, reqTy.nameLen);
            let qArg: usize = reqTy.next;
            let fnPtr: usize = 0;
            let fnLen: i32 = 0;
            if (qArg != 0) {
              let qn: AstNode = qArg as AstNode;
              fnPtr = qn.namePtr;
              fnLen = qn.nameLen;
            }
            diAddDependency(diPtr, provId, reqTid, fnPtr, fnLen);
            if (reqTid > 0 && reqTid < 512) requestedType[reqTid] = 1;
          }
          ex = exn.next;
        }
      }
      ch = m.next;
    }
  }

  // Activate directly-called @Provide functions and diBootAll-eligible @Provide functions
  for (let i: i32 = 0; i < provCount; i++) {
    let pn: AstNode = (load<i64>(provNodes + ((i * 8) as usize)) as usize) as AstNode;
    let allParamsHaveProviders: bool = true;
    let p: usize = pn.firstChild;
    while (p != 0) {
      let par: AstNode = p as AstNode;
      if (par.kind == NK_PARAM && par.typeNode != 0) {
        let pTy: AstNode = par.typeNode as AstNode;
        let pTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, pTy.namePtr, pTy.nameLen);
        if (!diHasProviderForType(pTid, managedTids, managedCount, provRetTid, provCount, parentOfTid)) {
          allParamsHaveProviders = false;
        }
      }
      p = par.next;
    }

    if (load<i32>(provDirectRef + ((i * 4) as usize)) != 0) {
      provActive[i] = 1;
      if (provParamCnt[i] == 0 || referencesDiBootAll || allParamsHaveProviders) {
        provCheckDeps[i] = 1;
      }
    }
    if (referencesDiBootAll && (provParamCnt[i] == 0 || allParamsHaveProviders)) {
      provActive[i] = 1;
      provCheckDeps[i] = 1;
    }
  }

  // Propagate requested dependency types from active DI providers to matching @Provide factories
  let changedReq: bool = true;
  while (changedReq) {
    changedReq = false;
    for (let i: i32 = 0; i < provCount; i++) {
      if (provCheckDeps[i] != 0) {
        let pn: AstNode = (load<i64>(provNodes + ((i * 8) as usize)) as usize) as AstNode;
        let p: usize = pn.firstChild;
        while (p != 0) {
          let par: AstNode = p as AstNode;
          if (par.kind == NK_PARAM && par.typeNode != 0) {
            let pTy: AstNode = par.typeNode as AstNode;
            let pTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, pTy.namePtr, pTy.nameLen);
            if (pTid > 0 && pTid < 512 && requestedType[pTid] == 0) {
              requestedType[pTid] = 1;
              changedReq = true;
            }
          }
          p = par.next;
        }
      }
    }
    for (let j: i32 = 0; j < provCount; j++) {
      let rTid: i32 = load<i32>(provRetTid + ((j * 4) as usize));
      if (rTid > 0) {
        let matchesReq: bool = false;
        for (let rt: i32 = 1; rt < 512; rt++) {
          if (requestedType[rt] != 0 && diIsSubtypeOrEq(rTid, rt, parentOfTid)) {
            matchesReq = true;
            break;
          }
        }
        if (matchesReq && (provActive[j] == 0 || provCheckDeps[j] == 0)) {
          provActive[j] = 1;
          provCheckDeps[j] = 1;
          changedReq = true;
        }
      }
    }
  }

  // Step 5: Register active @Provide functions, wrap @Singleton factories, and add checked deps
  let activeCount: i32 = 0;
  for (let i: i32 = 0; i < provCount; i++) {
    if (provActive[i] == 0) continue;
    activeCount += 1;
    let pNodePtr: usize = load<i64>(provNodes + ((i * 8) as usize)) as usize;
    lastDiNode = pNodePtr;
    let pn: AstNode = pNodePtr as AstNode;
    let rTid: i32 = load<i32>(provRetTid + ((i * 4) as usize));
    let qPtr: usize = load<i64>(provQualPtr + ((i * 8) as usize)) as usize;
    let qLen: i32 = load<i32>(provQualLen + ((i * 4) as usize));
    let isTrans: bool = load<i32>(provIsTrans + ((i * 4) as usize)) != 0;
    let isDef: i32 = load<i32>(provIsDef + ((i * 4) as usize));
    let provId: i32 = diRegister(
      diPtr, rTid, qPtr, qLen, DI_SCOPE_TRANSIENT if isTrans else DI_SCOPE_SINGLETON, isDef, 1, 0, 0
    );
    if (!isTrans && !diTypeIsVoid(pn.extra)) {
      let initAttr: usize = load<i64>(provInitAttr + ((i * 8) as usize)) as usize;
      let destAttr: usize = load<i64>(provDestAttr + ((i * 8) as usize)) as usize;
      wrapProvideSingleton(progPtr, pNodePtr, initAttr, destAttr);
    }
    if (provCheckDeps[i] != 0) {
      let p: usize = pn.firstChild;
      while (p != 0) {
        let par: AstNode = p as AstNode;
        if (par.kind == NK_PARAM && par.typeNode != 0) {
          let pTy: AstNode = par.typeNode as AstNode;
          let pTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, pTy.namePtr, pTy.nameLen);
          diAddDependency(diPtr, provId, pTid, 0, 0);
        }
        p = par.next;
      }
    }
  }

  if (managedCount == 0 && activeCount == 0) return 0;

  if (!diVerifyGraph(diPtr)) {
    if (lastDiNode != 0) checkErrorCode(lastDiNode as AstNode, CERR_DI_ERROR, 0, 0);
    return 1;
  }

  // Cross-bean @isr_safe check for active @Provide functions
  for (let i: i32 = 0; i < provCount; i++) {
    if (provActive[i] == 0) continue;
    let pNodePtr: usize = load<i64>(provNodes + ((i * 8) as usize)) as usize;
    let dn: AstNode = pNodePtr as AstNode;
    if (hasAnn(dn.typeNode, "isr_safe" as usize, 8) != 0) {
      let pnPtr: usize = dn.firstChild;
      while (pnPtr != 0) {
        let pn: AstNode = pnPtr as AstNode;
        if (pn.kind == NK_PARAM && pn.typeNode != 0) {
          let pTy: AstNode = pn.typeNode as AstNode;
          for (let j: i32 = 0; j < provCount; j++) {
            if (provActive[j] == 0) continue;
            let depNodePtr: usize = load<i64>(provNodes + ((j * 8) as usize)) as usize;
            let depFn: AstNode = depNodePtr as AstNode;
            if (
              depFn.extra != 0 &&
              sliceEq((depFn.extra as AstNode).namePtr, (depFn.extra as AstNode).nameLen, pTy.namePtr, pTy.nameLen)
            ) {
              if (hasAnn(depFn.typeNode, "isr_safe" as usize, 8) == 0) {
                checkErrorCode(dn, CERR_DI_ERROR, 0, 0);
                return 1;
              }
            }
          }
        }
        pnPtr = pn.next;
      }
    }
  }

  // Synthesize diBootAll() calling active top-level @Provide functions in topological dependency order
  if (referencesDiBootAll && findTargetFnNode(progPtr, "diBootAll" as usize, 9) == 0) {
    let bootFnPtr: usize = newNode(NK_FN, 1, 1);
    let bootFn: AstNode = bootFnPtr as AstNode;
    bootFn.namePtr = "diBootAll" as usize;
    bootFn.nameLen = 9;
    let voidTy: usize = newNode(NK_IDENT, 1, 1);
    (voidTy as AstNode).namePtr = "void" as usize;
    (voidTy as AstNode).nameLen = 4;
    bootFn.extra = voidTy;
    let bootBlk: usize = newNode(NK_BLOCK, 1, 1);
    let bootCalls: i32 = 0;

    // Collect active top-level @Provide functions (up to 64)
    let pCount: i32 = 0;
    let pNodes: usize = alloc(64 * 8);
    let pDone: usize = alloc(64 * 4);
    let pVarNames: usize = alloc(64 * 8);
    let pVarLens: usize = alloc(64 * 4);
    let pIsDef: usize = alloc(64 * 4);

    for (let i: i32 = 0; i < provCount && pCount < 64; i++) {
      if (provActive[i] == 0 || load<i32>(provInModule + ((i * 4) as usize)) != 0) continue;
      let bc: usize = load<i64>(provNodes + ((i * 8) as usize)) as usize;
      let bn: AstNode = bc as AstNode;
      store<i64>(pNodes + ((pCount * 8) as usize), bc as i64);
      store<i32>(pDone + ((pCount * 4) as usize), 0);
      store<i32>(pIsDef + ((pCount * 4) as usize), 1 if hasAnn(bn.typeNode, "Default" as usize, 7) != 0 else 0);
      let vnLenPtr: ptr<i32> = alloc(4) as ptr<i32>;
      let vnPtr: usize = makeDiIdentName("__di_b_" as usize, 7, pCount, vnLenPtr);
      store<i64>(pVarNames + ((pCount * 8) as usize), vnPtr as i64);
      store<i32>(pVarLens + ((pCount * 4) as usize), vnLenPtr[0]);
      pCount += 1;
    }

    // Topological emit loop: emit any @Provide whose param types are all resolved
    let emitted: i32 = 0;
    while (emitted < pCount) {
      let progressed: bool = false;
      for (let pi: i32 = 0; pi < pCount; pi++) {
        if (load<i32>(pDone + ((pi * 4) as usize)) != 0) continue;
        let pNodePtr: usize = load<i64>(pNodes + ((pi * 8) as usize)) as usize;
        let bn: AstNode = pNodePtr as AstNode;

        // Check if every NK_PARAM has a resolved provider earlier in bootBlk
        let allDepsReady: bool = true;
        let par: usize = bn.firstChild;
        while (par != 0) {
          let pn: AstNode = par as AstNode;
          if (pn.kind == NK_PARAM && pn.typeNode != 0) {
            let pTy: AstNode = pn.typeNode as AstNode;
            let matchedIdx: i32 = -1;
            let matchedDef: i32 = 0;
            for (let di: i32 = 0; di < pCount; di++) {
              if (load<i32>(pDone + ((di * 4) as usize)) == 0) continue;
              let dn: AstNode = (load<i64>(pNodes + ((di * 8) as usize)) as usize) as AstNode;
              if (dn.extra != 0) {
                let dRet: AstNode = dn.extra as AstNode;
                if (sliceEq(dRet.namePtr, dRet.nameLen, pTy.namePtr, pTy.nameLen)) {
                  let dDef: i32 = load<i32>(pIsDef + ((di * 4) as usize));
                  if (matchedIdx < 0 || (dDef != 0 && matchedDef == 0)) {
                    matchedIdx = di;
                    matchedDef = dDef;
                  }
                }
              }
            }
            if (matchedIdx < 0) {
              allDepsReady = false;
              break;
            }
          }
          par = pn.next;
        }
        if (!allDepsReady) continue;

        // Build call bn.name(depArg0, depArg1, ...)
        let cal: usize = newNode(NK_IDENT, bn.line, bn.col);
        (cal as AstNode).namePtr = bn.namePtr;
        (cal as AstNode).nameLen = bn.nameLen;
        let callN: usize = newNode(NK_CALL, bn.line, bn.col);
        (callN as AstNode).left = cal;

        let par2: usize = bn.firstChild;
        while (par2 != 0) {
          let pn2: AstNode = par2 as AstNode;
          if (pn2.kind == NK_PARAM && pn2.typeNode != 0) {
            let pTy2: AstNode = pn2.typeNode as AstNode;
            let matchedIdx2: i32 = -1;
            let matchedDef2: i32 = 0;
            for (let di2: i32 = 0; di2 < pCount; di2++) {
              if (load<i32>(pDone + ((di2 * 4) as usize)) == 0) continue;
              let dn2: AstNode = (load<i64>(pNodes + ((di2 * 8) as usize)) as usize) as AstNode;
              if (dn2.extra != 0) {
                let dRet2: AstNode = dn2.extra as AstNode;
                if (sliceEq(dRet2.namePtr, dRet2.nameLen, pTy2.namePtr, pTy2.nameLen)) {
                  let dDef2: i32 = load<i32>(pIsDef + ((di2 * 4) as usize));
                  if (matchedIdx2 < 0 || (dDef2 != 0 && matchedDef2 == 0)) {
                    matchedIdx2 = di2;
                    matchedDef2 = dDef2;
                  }
                }
              }
            }
            if (matchedIdx2 >= 0) {
              let argId: usize = newNode(NK_IDENT, bn.line, bn.col);
              (argId as AstNode).namePtr = load<i64>(pVarNames + ((matchedIdx2 * 8) as usize)) as usize;
              (argId as AstNode).nameLen = load<i32>(pVarLens + ((matchedIdx2 * 4) as usize));
              appendChild(callN, argId);
            }
          }
          par2 = pn2.next;
        }

        // Bind to `let __di_b_i: <RetType> = callN;` unless return type is void
        let isVoid: bool = bn.extra == 0 || sliceEq((bn.extra as AstNode).namePtr, (bn.extra as AstNode).nameLen, "void" as usize, 4);
        if (!isVoid) {
          let letN: usize = newNode(NK_LET, bn.line, bn.col);
          (letN as AstNode).namePtr = load<i64>(pVarNames + ((pi * 8) as usize)) as usize;
          (letN as AstNode).nameLen = load<i32>(pVarLens + ((pi * 4) as usize));
          (letN as AstNode).typeNode = cloneTypeRef(bn.extra);
          (letN as AstNode).right = callN;
          appendChild(bootBlk, letN);
        } else {
          let stN: usize = newNode(NK_EXPR_STMT, bn.line, bn.col);
          (stN as AstNode).left = callN;
          appendChild(bootBlk, stN);
        }

        store<i32>(pDone + ((pi * 4) as usize), 1);
        bootCalls += 1;
        emitted += 1;
        progressed = true;
      }
      if (!progressed) break;
    }
    if (bootCalls > 0) {
      bootFn.right = bootBlk;
      appendChild(progPtr, bootFnPtr);
    }
  }

  return 0;
}
