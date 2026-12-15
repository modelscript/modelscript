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
  NK_METACLASS,
  NK_PARAM,
  NK_PROP,
  NK_RETURN,
  NK_STRUCT,
  appendChild,
  newNode,
} from "../../stage0/ast";
import { CERR_DI_ERROR, checkErrorCode } from "../../stage0/checker";
import { TK_EQ, TK_EQEQ, TK_NEQ } from "../../stage0/lexer";
import {
  DI_SCOPE_SINGLETON,
  DI_SCOPE_TRANSIENT,
  diAddDependency,
  diAddSubtype,
  diNew,
  diRegister,
  diVerifyGraph,
} from "../../std/runtime/di";

let diCounter: i32 = 0;

function hasAnn(annChain: usize, namePtr: usize, nameLen: i32): usize {
  let cur: usize = annChain;
  while (cur != 0) {
    let a: AstNode = changetype<AstNode>(cur);
    if (a.kind == NK_ANNOTATION && sliceEq(a.namePtr, a.nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = a.next;
  }
  return 0;
}

function getAnnAttr(annPtr: usize, keyPtr: usize, keyLen: i32): usize {
  if (annPtr == 0) return 0;
  let cur: usize = changetype<AstNode>(annPtr).firstChild;
  while (cur != 0) {
    let p: AstNode = changetype<AstNode>(cur);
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
  if (cnt >= 120) return -1;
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
  let src: AstNode = changetype<AstNode>(tyPtr);
  let dstPtr: usize = newNode(src.kind, src.line, src.col);
  let dst: AstNode = changetype<AstNode>(dstPtr);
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
  let prog: AstNode = changetype<AstNode>(progPtr);
  let child: usize = prog.firstChild;
  while (child != 0) {
    let ch: AstNode = changetype<AstNode>(child);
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
  let fnNode: AstNode = changetype<AstNode>(fnPtr);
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
  let gHas: AstNode = changetype<AstNode>(gHasPtr);
  gHas.namePtr = hasNamePtr;
  gHas.nameLen = hasNameLen;
  let i32Ty: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
  changetype<AstNode>(i32Ty).namePtr = "i32" as usize;
  changetype<AstNode>(i32Ty).nameLen = 3;
  gHas.typeNode = i32Ty;
  let zeroLit: usize = newNode(NK_INT, fnNode.line, fnNode.col);
  changetype<AstNode>(zeroLit).intVal = 0;
  gHas.right = zeroLit;
  appendChild(progPtr, gHasPtr);

  // 2. global let __di_v_N: <retType> = 0; (for scalar/ptr/usize return)
  let gValPtr: usize = newNode(NK_GLOBAL_LET, fnNode.line, fnNode.col);
  let gVal: AstNode = changetype<AstNode>(gValPtr);
  gVal.namePtr = valNamePtr;
  gVal.nameLen = valNameLen;
  gVal.typeNode = cloneTypeRef(fnNode.extra);
  let zeroVal: usize = newNode(NK_INT, fnNode.line, fnNode.col);
  changetype<AstNode>(zeroVal).intVal = 0;
  gVal.right = zeroVal;
  appendChild(progPtr, gValPtr);

  // 3. fn __di_f_N(...) -> original body
  let facFnPtr: usize = newNode(NK_FN, fnNode.line, fnNode.col);
  let facFn: AstNode = changetype<AstNode>(facFnPtr);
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
  changetype<AstNode>(idHasCmp).namePtr = hasNamePtr;
  changetype<AstNode>(idHasCmp).nameLen = hasNameLen;
  let zeroCmp: usize = newNode(NK_INT, fnNode.line, fnNode.col);
  changetype<AstNode>(zeroCmp).intVal = 0;
  let condPtr: usize = newNode(NK_BINARY, fnNode.line, fnNode.col);
  let cond: AstNode = changetype<AstNode>(condPtr);
  cond.op = TK_EQEQ;
  cond.left = idHasCmp;
  cond.right = zeroCmp;

  let thenBlk: usize = newNode(NK_BLOCK, fnNode.line, fnNode.col);

  // __di_v_N = __di_f_N(args...)
  let callCallee: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
  changetype<AstNode>(callCallee).namePtr = facNamePtr;
  changetype<AstNode>(callCallee).nameLen = facNameLen;
  let callFac: usize = newNode(NK_CALL, fnNode.line, fnNode.col);
  changetype<AstNode>(callFac).left = callCallee;
  let pCur: usize = fnNode.firstChild;
  while (pCur != 0) {
    let pn: AstNode = changetype<AstNode>(pCur);
    let argId: usize = newNode(NK_IDENT, pn.line, pn.col);
    changetype<AstNode>(argId).namePtr = pn.namePtr;
    changetype<AstNode>(argId).nameLen = pn.nameLen;
    appendChild(callFac, argId);
    pCur = pn.next;
  }
  let lhsVal: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
  changetype<AstNode>(lhsVal).namePtr = valNamePtr;
  changetype<AstNode>(lhsVal).nameLen = valNameLen;
  let assignVal: usize = newNode(NK_ASSIGN, fnNode.line, fnNode.col);
  changetype<AstNode>(assignVal).op = TK_EQ;
  changetype<AstNode>(assignVal).left = lhsVal;
  changetype<AstNode>(assignVal).right = callFac;
  let stmtVal: usize = newNode(NK_EXPR_STMT, fnNode.line, fnNode.col);
  changetype<AstNode>(stmtVal).left = assignVal;
  appendChild(thenBlk, stmtVal);

  // Optional initMethod(__di_v_N)
  if (initAttrPtr != 0) {
    let ia: AstNode = changetype<AstNode>(initAttrPtr);
    if (ia.extPtr != 0 && ia.extLen > 0) {
      let targetFn: usize = findTargetFnNode(progPtr, ia.extPtr, ia.extLen);
      if (targetFn == 0) checkErrorCode(fnNode, CERR_DI_ERROR, 0, 0);
      let tf: AstNode = changetype<AstNode>(targetFn);
      let initCallee: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
      changetype<AstNode>(initCallee).namePtr = targetFn != 0 ? tf.namePtr : ia.extPtr;
      changetype<AstNode>(initCallee).nameLen = targetFn != 0 ? tf.nameLen : ia.extLen;
      let initCall: usize = newNode(NK_CALL, fnNode.line, fnNode.col);
      changetype<AstNode>(initCall).left = initCallee;
      let initArg: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
      changetype<AstNode>(initArg).namePtr = valNamePtr;
      changetype<AstNode>(initArg).nameLen = valNameLen;
      appendChild(initCall, initArg);
      let initStmt: usize = newNode(NK_EXPR_STMT, fnNode.line, fnNode.col);
      changetype<AstNode>(initStmt).left = initCall;
      appendChild(thenBlk, initStmt);
    }
  }

  // Optional destroyMethod(__di_v_N) -> `defer { if (__di_h_N != 0) destroyMethod(__di_v_N); }` in `main`
  if (destroyAttrPtr != 0) {
    let da: AstNode = changetype<AstNode>(destroyAttrPtr);
    if (da.extPtr != 0 && da.extLen > 0) {
      let dFn: usize = findTargetFnNode(progPtr, da.extPtr, da.extLen);
      let mainFn: usize = findTargetFnNode(progPtr, "main" as usize, 4);
      if (dFn != 0 && mainFn != 0 && changetype<AstNode>(mainFn).right != 0) {
        let df: AstNode = changetype<AstNode>(dFn);
        let dCallee: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
        changetype<AstNode>(dCallee).namePtr = df.namePtr;
        changetype<AstNode>(dCallee).nameLen = df.nameLen;
        let dCall: usize = newNode(NK_CALL, fnNode.line, fnNode.col);
        changetype<AstNode>(dCall).left = dCallee;
        let dArg: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
        changetype<AstNode>(dArg).namePtr = valNamePtr;
        changetype<AstNode>(dArg).nameLen = valNameLen;
        appendChild(dCall, dArg);
        let dStmt: usize = newNode(NK_EXPR_STMT, fnNode.line, fnNode.col);
        changetype<AstNode>(dStmt).left = dCall;
        let dThen: usize = newNode(NK_BLOCK, fnNode.line, fnNode.col);
        appendChild(dThen, dStmt);

        let dHasId: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
        changetype<AstNode>(dHasId).namePtr = hasNamePtr;
        changetype<AstNode>(dHasId).nameLen = hasNameLen;
        let dZero: usize = newNode(NK_INT, fnNode.line, fnNode.col);
        changetype<AstNode>(dZero).intVal = 0;
        let dCond: usize = newNode(NK_BINARY, fnNode.line, fnNode.col);
        changetype<AstNode>(dCond).op = TK_NEQ;
        changetype<AstNode>(dCond).left = dHasId;
        changetype<AstNode>(dCond).right = dZero;
        let dIf: usize = newNode(NK_IF, fnNode.line, fnNode.col);
        changetype<AstNode>(dIf).left = dCond;
        changetype<AstNode>(dIf).right = dThen;

        let deferNode: usize = newNode(NK_DEFER, fnNode.line, fnNode.col);
        changetype<AstNode>(deferNode).left = dIf;
        let mainBody: AstNode = changetype<AstNode>(changetype<AstNode>(mainFn).right);
        changetype<AstNode>(deferNode).next = mainBody.firstChild;
        mainBody.firstChild = deferNode;
      }
    }
  }

  // __di_h_N = 1
  let lhsHas: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
  changetype<AstNode>(lhsHas).namePtr = hasNamePtr;
  changetype<AstNode>(lhsHas).nameLen = hasNameLen;
  let oneLit: usize = newNode(NK_INT, fnNode.line, fnNode.col);
  changetype<AstNode>(oneLit).intVal = 1;
  let assignHas: usize = newNode(NK_ASSIGN, fnNode.line, fnNode.col);
  changetype<AstNode>(assignHas).op = TK_EQ;
  changetype<AstNode>(assignHas).left = lhsHas;
  changetype<AstNode>(assignHas).right = oneLit;
  let stmtHas: usize = newNode(NK_EXPR_STMT, fnNode.line, fnNode.col);
  changetype<AstNode>(stmtHas).left = assignHas;
  appendChild(thenBlk, stmtHas);

  let ifPtr: usize = newNode(NK_IF, fnNode.line, fnNode.col);
  changetype<AstNode>(ifPtr).left = condPtr;
  changetype<AstNode>(ifPtr).right = thenBlk;
  appendChild(newBody, ifPtr);

  let retId: usize = newNode(NK_IDENT, fnNode.line, fnNode.col);
  changetype<AstNode>(retId).namePtr = valNamePtr;
  changetype<AstNode>(retId).nameLen = valNameLen;
  let retStmt: usize = newNode(NK_RETURN, fnNode.line, fnNode.col);
  changetype<AstNode>(retStmt).left = retId;
  appendChild(newBody, retStmt);

  fnNode.right = newBody;
}

@unsafe
export function verifyDiProgram(progPtr: usize): i32 {
  if (progPtr == 0) return 0;
  let diPtr: usize = diNew();
  let typeNames: usize = alloc(128 * 8);
  let typeLens: usize = alloc(128 * 4);
  let typeCntPtr: ptr<i32> = alloc(4) as ptr<i32>;
  typeCntPtr[0] = 0;

  let hasDiContent: bool = false;
  let lastDiNode: usize = 0;

  // Pass 1: Register @Managed types, @Module @Provide factories, & type hierarchy
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if ((d.kind == NK_ENTITY || d.kind == NK_METACLASS || d.kind == NK_CLASS || d.kind == NK_STRUCT) && d.nameLen > 0) {
      let tid: i32 = internDiType(typeNames, typeLens, typeCntPtr, d.namePtr, d.nameLen);
      if (d.left != 0) {
        let baseRef: AstNode = changetype<AstNode>(d.left);
        if (baseRef.nameLen > 0) {
          let pid: i32 = internDiType(typeNames, typeLens, typeCntPtr, baseRef.namePtr, baseRef.nameLen);
          diAddSubtype(diPtr, pid, tid);
        }
      }
      if (d.typeNode != 0) {
        let metaRef: AstNode = changetype<AstNode>(d.typeNode);
        if (metaRef.nameLen > 0) {
          let pid: i32 = internDiType(typeNames, typeLens, typeCntPtr, metaRef.namePtr, metaRef.nameLen);
          diAddSubtype(diPtr, pid, tid);
        }
      }

      let annChain: usize = d.extra;
      let managedAnn: usize = hasAnn(annChain, "Managed" as usize, 7);
      let moduleAnn: usize = hasAnn(annChain, "Module" as usize, 6);

      if (managedAnn != 0) {
        hasDiContent = true;
        lastDiNode = cur;
        let namedAnn: usize = hasAnn(annChain, "Named" as usize, 5);
        let qPtr: usize = namedAnn != 0 ? changetype<AstNode>(namedAnn).extPtr : changetype<AstNode>(managedAnn).extPtr;
        let qLen: i32 = namedAnn != 0 ? changetype<AstNode>(namedAnn).extLen : changetype<AstNode>(managedAnn).extLen;
        let isTrans: bool = hasAnn(annChain, "Transient" as usize, 9) != 0;
        let isDef: i32 = hasAnn(annChain, "Default" as usize, 7) != 0 ? 1 : 0;
        let provId: i32 = diRegister(
          diPtr, tid, qPtr, qLen, isTrans ? DI_SCOPE_TRANSIENT : DI_SCOPE_SINGLETON, isDef, 1, 0, 0
        );

        // Register @Inject fields and `inject { field(Type, ["qualifier"]); }` blocks on @Managed type
        let ch: usize = d.firstChild;
        while (ch != 0) {
          let m: AstNode = changetype<AstNode>(ch);
          if ((m.kind == NK_PROP || m.kind == NK_FIELD) && m.typeNode != 0) {
            let fAnn: usize = m.extra;
            if (hasAnn(fAnn, "Inject" as usize, 6) != 0) {
              let reqTy: AstNode = changetype<AstNode>(m.typeNode);
              let reqTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, reqTy.namePtr, reqTy.nameLen);
              let fNamed: usize = hasAnn(fAnn, "Named" as usize, 5);
              let fnPtr: usize = fNamed != 0 ? changetype<AstNode>(fNamed).extPtr : 0;
              let fnLen: i32 = fNamed != 0 ? changetype<AstNode>(fNamed).extLen : 0;
              diAddDependency(diPtr, provId, reqTid, fnPtr, fnLen);
            }
          } else if (m.kind == 12 && sliceEq(m.namePtr, m.nameLen, "inject" as usize, 6)) {
            let ex: usize = m.firstChild;
            while (ex != 0) {
              let exn: AstNode = changetype<AstNode>(ex);
              if (exn.kind == NK_CALL && exn.firstChild != 0) {
                let reqTy: AstNode = changetype<AstNode>(exn.firstChild);
                let reqTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, reqTy.namePtr, reqTy.nameLen);
                let qArg: usize = reqTy.next;
                let fnPtr: usize = 0;
                let fnLen: i32 = 0;
                if (qArg != 0) {
                  let qn: AstNode = changetype<AstNode>(qArg);
                  fnPtr = qn.namePtr;
                  fnLen = qn.nameLen;
                }
                diAddDependency(diPtr, provId, reqTid, fnPtr, fnLen);
              }
              ex = exn.next;
            }
          }
          ch = m.next;
        }
      }

      if (moduleAnn != 0) {
        hasDiContent = true;
        lastDiNode = cur;
        let ch: usize = d.firstChild;
        while (ch != 0) {
          let m: AstNode = changetype<AstNode>(ch);
          if (m.kind == NK_FN) {
            let fnAnn: usize = m.typeNode;
            let provAnn: usize = hasAnn(fnAnn, "Provide" as usize, 7);
            if (provAnn != 0 && m.extra != 0) {
              let retTy: AstNode = changetype<AstNode>(m.extra);
              let retTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, retTy.namePtr, retTy.nameLen);
              let fNamed: usize = hasAnn(fnAnn, "Named" as usize, 5);
              let qPtr: usize = fNamed != 0 ? changetype<AstNode>(fNamed).extPtr : 0;
              let qLen: i32 = fNamed != 0 ? changetype<AstNode>(fNamed).extLen : 0;
              let isTrans: bool = hasAnn(fnAnn, "Transient" as usize, 9) != 0;
              let isDef: i32 = hasAnn(fnAnn, "Default" as usize, 7) != 0 ? 1 : 0;
              let provId: i32 = diRegister(
                diPtr, retTid, qPtr, qLen, isTrans ? DI_SCOPE_TRANSIENT : DI_SCOPE_SINGLETON, isDef, 1, 0, 0
              );
              if (!isTrans) {
                let initAttr: usize = getAnnAttr(provAnn, "initMethod" as usize, 10);
                let destAttr: usize = getAnnAttr(provAnn, "destroyMethod" as usize, 13);
                wrapProvideSingleton(progPtr, ch, initAttr, destAttr);
              }
              // Record parameter dependencies of @Provide factory
              let p: usize = m.firstChild;
              while (p != 0) {
                let pn: AstNode = changetype<AstNode>(p);
                if (pn.kind == NK_PARAM && pn.typeNode != 0) {
                  let pTy: AstNode = changetype<AstNode>(pn.typeNode);
                  let pTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, pTy.namePtr, pTy.nameLen);
                  diAddDependency(diPtr, provId, pTid, 0, 0);
                }
                p = pn.next;
              }
            }
          }
          ch = m.next;
        }
      }
    } else if (d.kind == NK_FN) {
      let fnAnn: usize = d.typeNode;
      let provAnn: usize = hasAnn(fnAnn, "Provide" as usize, 7);
      if (provAnn != 0 && d.extra != 0) {
        hasDiContent = true;
        lastDiNode = cur;
        let retTy: AstNode = changetype<AstNode>(d.extra);
        let retTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, retTy.namePtr, retTy.nameLen);
        let fNamed: usize = hasAnn(fnAnn, "Named" as usize, 5);
        let qPtr: usize = fNamed != 0 ? changetype<AstNode>(fNamed).extPtr : 0;
        let qLen: i32 = fNamed != 0 ? changetype<AstNode>(fNamed).extLen : 0;
        let isTrans: bool = hasAnn(fnAnn, "Transient" as usize, 9) != 0;
        let isDef: i32 = hasAnn(fnAnn, "Default" as usize, 7) != 0 ? 1 : 0;
        let provId: i32 = diRegister(
          diPtr, retTid, qPtr, qLen, isTrans ? DI_SCOPE_TRANSIENT : DI_SCOPE_SINGLETON, isDef, 1, 0, 0
        );
        if (!isTrans) {
          let initAttr: usize = getAnnAttr(provAnn, "initMethod" as usize, 10);
          let destAttr: usize = getAnnAttr(provAnn, "destroyMethod" as usize, 13);
          wrapProvideSingleton(progPtr, cur, initAttr, destAttr);
        }
        let p: usize = d.firstChild;
        while (p != 0) {
          let pn: AstNode = changetype<AstNode>(p);
          if (pn.kind == NK_PARAM && pn.typeNode != 0) {
            let pTy: AstNode = changetype<AstNode>(pn.typeNode);
            let pTid: i32 = internDiType(typeNames, typeLens, typeCntPtr, pTy.namePtr, pTy.nameLen);
            diAddDependency(diPtr, provId, pTid, 0, 0);
          }
          p = pn.next;
        }
      }
    }
    cur = d.next;
  }

  // Scan @Syscall(nr) and @Irq(vec) annotations across top-level functions
  let scCount: i32 = 0;
  let scNums: usize = alloc(128 * 4);
  let scFns: usize = alloc(128 * 8);
  let irqCount: i32 = 0;
  let irqVecs: usize = alloc(64 * 4);
  let irqFns: usize = alloc(64 * 8);

  let sCur: usize = changetype<AstNode>(progPtr).firstChild;
  while (sCur != 0) {
    let sd: AstNode = changetype<AstNode>(sCur);
    if (sd.kind == NK_FN) {
      let scAnn: usize = hasAnn(sd.typeNode, "Syscall" as usize, 7);
      if (scAnn != 0 && scCount < 128) {
        let nr: i32 = changetype<AstNode>(scAnn).intVal;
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
        let vec: i32 = changetype<AstNode>(iqAnn).intVal;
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
    let dFn: AstNode = changetype<AstNode>(dFnPtr);
    dFn.namePtr = "diSyscallDispatch" as usize;
    dFn.nameLen = 17;
    let scEntryAnn: usize = newNode(NK_ANNOTATION, 1, 1);
    changetype<AstNode>(scEntryAnn).namePtr = "syscall_entry" as usize;
    changetype<AstNode>(scEntryAnn).nameLen = 13;
    dFn.typeNode = scEntryAnn;

    let i64Ty: usize = newNode(NK_IDENT, 1, 1);
    changetype<AstNode>(i64Ty).namePtr = "i64" as usize;
    changetype<AstNode>(i64Ty).nameLen = 3;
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
      changetype<AstNode>(pn).namePtr = pNames[pi];
      changetype<AstNode>(pn).nameLen = pLens[pi];
      changetype<AstNode>(pn).typeNode = cloneTypeRef(i64Ty);
      appendChild(dFnPtr, pn);
    }

    let dBlk: usize = newNode(NK_BLOCK, 1, 1);
    for (let k: i32 = 0; k < scCount; k++) {
      let nr: i32 = load<i32>(scNums + ((k * 4) as usize));
      let hNode: AstNode = changetype<AstNode>(load<i64>(scFns + ((k * 8) as usize)) as usize);
      let lhsId: usize = newNode(NK_IDENT, 1, 1);
      changetype<AstNode>(lhsId).namePtr = "sysno" as usize;
      changetype<AstNode>(lhsId).nameLen = 5;
      let rhsInt: usize = newNode(NK_INT, 1, 1);
      changetype<AstNode>(rhsInt).intVal = nr;
      let cmpN: usize = newNode(NK_BINARY, 1, 1);
      changetype<AstNode>(cmpN).op = TK_EQEQ;
      changetype<AstNode>(cmpN).left = lhsId;
      changetype<AstNode>(cmpN).right = rhsInt;

      let calId: usize = newNode(NK_IDENT, 1, 1);
      changetype<AstNode>(calId).namePtr = hNode.namePtr;
      changetype<AstNode>(calId).nameLen = hNode.nameLen;
      let callN: usize = newNode(NK_CALL, 1, 1);
      changetype<AstNode>(callN).left = calId;
      // Pass only as many args as handler expects
      let hp: usize = hNode.firstChild;
      let ai: i32 = 1;
      while (hp != 0 && ai <= 4) {
        let aId: usize = newNode(NK_IDENT, 1, 1);
        changetype<AstNode>(aId).namePtr = pNames[ai];
        changetype<AstNode>(aId).nameLen = pLens[ai];
        appendChild(callN, aId);
        ai += 1;
        hp = changetype<AstNode>(hp).next;
      }
      let retN: usize = newNode(NK_RETURN, 1, 1);
      changetype<AstNode>(retN).left = callN;
      let ifBlk: usize = newNode(NK_BLOCK, 1, 1);
      appendChild(ifBlk, retN);
      let ifN: usize = newNode(NK_IF, 1, 1);
      changetype<AstNode>(ifN).left = cmpN;
      changetype<AstNode>(ifN).right = ifBlk;
      appendChild(dBlk, ifN);
    }

    let negInt: usize = newNode(NK_INT, 1, 1);
    changetype<AstNode>(negInt).intVal = -38; // -ENOSYS
    let defRet: usize = newNode(NK_RETURN, 1, 1);
    changetype<AstNode>(defRet).left = negInt;
    appendChild(dBlk, defRet);
    dFn.right = dBlk;
    appendChild(progPtr, dFnPtr);
  }

  if (irqCount > 0 && findTargetFnNode(progPtr, "diInstallIrqs" as usize, 13) == 0) {
    let iFnPtr: usize = newNode(NK_FN, 1, 1);
    let iFn: AstNode = changetype<AstNode>(iFnPtr);
    iFn.namePtr = "diInstallIrqs" as usize;
    iFn.nameLen = 13;
    let voidTy2: usize = newNode(NK_IDENT, 1, 1);
    changetype<AstNode>(voidTy2).namePtr = "void" as usize;
    changetype<AstNode>(voidTy2).nameLen = 4;
    iFn.extra = voidTy2;

    let usizeTy: usize = newNode(NK_IDENT, 1, 1);
    changetype<AstNode>(usizeTy).namePtr = "usize" as usize;
    changetype<AstNode>(usizeTy).nameLen = 5;
    let idtParam: usize = newNode(NK_PARAM, 1, 1);
    changetype<AstNode>(idtParam).namePtr = "idt" as usize;
    changetype<AstNode>(idtParam).nameLen = 3;
    changetype<AstNode>(idtParam).typeNode = usizeTy;
    appendChild(iFnPtr, idtParam);

    let iBlk: usize = newNode(NK_BLOCK, 1, 1);
    for (let k: i32 = 0; k < irqCount; k++) {
      let vec: i32 = load<i32>(irqVecs + ((k * 4) as usize));
      let hNode: AstNode = changetype<AstNode>(load<i64>(irqFns + ((k * 8) as usize)) as usize);
      // idtSetGate(idt, vec, fnAddr(handler), 0x8E as u8)
      let setCal: usize = newNode(NK_IDENT, 1, 1);
      changetype<AstNode>(setCal).namePtr = "idtSetGate" as usize;
      changetype<AstNode>(setCal).nameLen = 10;
      let setCall: usize = newNode(NK_CALL, 1, 1);
      changetype<AstNode>(setCall).left = setCal;

      let aIdt: usize = newNode(NK_IDENT, 1, 1);
      changetype<AstNode>(aIdt).namePtr = "idt" as usize;
      changetype<AstNode>(aIdt).nameLen = 3;
      appendChild(setCall, aIdt);

      let aVec: usize = newNode(NK_INT, 1, 1);
      changetype<AstNode>(aVec).intVal = vec;
      appendChild(setCall, aVec);

      let fnAddrCal: usize = newNode(NK_IDENT, 1, 1);
      changetype<AstNode>(fnAddrCal).namePtr = "fnAddr" as usize;
      changetype<AstNode>(fnAddrCal).nameLen = 6;
      let fnAddrCall: usize = newNode(NK_CALL, 1, 1);
      changetype<AstNode>(fnAddrCall).left = fnAddrCal;
      let hIdent: usize = newNode(NK_IDENT, 1, 1);
      changetype<AstNode>(hIdent).namePtr = hNode.namePtr;
      changetype<AstNode>(hIdent).nameLen = hNode.nameLen;
      appendChild(fnAddrCall, hIdent);
      appendChild(setCall, fnAddrCall);

      let aFlags: usize = newNode(NK_INT, 1, 1);
      changetype<AstNode>(aFlags).intVal = 0x8E;
      appendChild(setCall, aFlags);

      let stN: usize = newNode(NK_EXPR_STMT, 1, 1);
      changetype<AstNode>(stN).left = setCall;
      appendChild(iBlk, stN);
    }
    iFn.right = iBlk;
    appendChild(progPtr, iFnPtr);
  }

  if (!hasDiContent) return 0;

  if (!diVerifyGraph(diPtr)) {
    if (lastDiNode != 0) checkErrorCode(changetype<AstNode>(lastDiNode), CERR_DI_ERROR, 0, 0);
    return 1;
  }

  // Cross-bean @isr_safe check for @Provide functions
  let cIsr: usize = changetype<AstNode>(progPtr).firstChild;
  while (cIsr != 0) {
    let dn: AstNode = changetype<AstNode>(cIsr);
    if (dn.kind == NK_FN && hasAnn(dn.typeNode, "Provide" as usize, 7) != 0 && hasAnn(dn.typeNode, "isr_safe" as usize, 8) != 0) {
      let pnPtr: usize = dn.firstChild;
      while (pnPtr != 0) {
        let pn: AstNode = changetype<AstNode>(pnPtr);
        if (pn.kind == NK_PARAM && pn.typeNode != 0) {
          let pTy: AstNode = changetype<AstNode>(pn.typeNode);
          // Find matching @Provide factory for pTy
          let depCur: usize = changetype<AstNode>(progPtr).firstChild;
          while (depCur != 0) {
            let depFn: AstNode = changetype<AstNode>(depCur);
            if (
              depFn.kind == NK_FN &&
              hasAnn(depFn.typeNode, "Provide" as usize, 7) != 0 &&
              depFn.extra != 0 &&
              sliceEq(changetype<AstNode>(depFn.extra).namePtr, changetype<AstNode>(depFn.extra).nameLen, pTy.namePtr, pTy.nameLen)
            ) {
              if (hasAnn(depFn.typeNode, "isr_safe" as usize, 8) == 0) {
                checkErrorCode(dn, CERR_DI_ERROR, 0, 0);
                return 1;
              }
            }
            depCur = depFn.next;
          }
        }
        pnPtr = pn.next;
      }
    }
    cIsr = dn.next;
  }

  // Synthesize diBootAll() calling all 0-arg @Provide singletons
  if (findTargetFnNode(progPtr, "diBootAll" as usize, 9) == 0) {
    let bootFnPtr: usize = newNode(NK_FN, 1, 1);
    let bootFn: AstNode = changetype<AstNode>(bootFnPtr);
    bootFn.namePtr = "diBootAll" as usize;
    bootFn.nameLen = 9;
    let voidTy: usize = newNode(NK_IDENT, 1, 1);
    changetype<AstNode>(voidTy).namePtr = "void" as usize;
    changetype<AstNode>(voidTy).nameLen = 4;
    bootFn.extra = voidTy;
    let bootBlk: usize = newNode(NK_BLOCK, 1, 1);
    let bootCalls: i32 = 0;

    let bc: usize = changetype<AstNode>(progPtr).firstChild;
    while (bc != 0) {
      let bn: AstNode = changetype<AstNode>(bc);
      if (bn.kind == NK_FN && hasAnn(bn.typeNode, "Provide" as usize, 7) != 0 && bn.firstChild == 0) {
        let cal: usize = newNode(NK_IDENT, bn.line, bn.col);
        changetype<AstNode>(cal).namePtr = bn.namePtr;
        changetype<AstNode>(cal).nameLen = bn.nameLen;
        let callN: usize = newNode(NK_CALL, bn.line, bn.col);
        changetype<AstNode>(callN).left = cal;
        let stN: usize = newNode(NK_EXPR_STMT, bn.line, bn.col);
        changetype<AstNode>(stN).left = callN;
        appendChild(bootBlk, stN);
        bootCalls += 1;
      }
      bc = bn.next;
    }
    if (bootCalls > 0) {
      bootFn.right = bootBlk;
      appendChild(progPtr, bootFnPtr);
    }
  }

  return 0;
}
