// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-End Pure-.ms Symbolic Model Simulator CLI (`msx sim <file.ms> [ModelName] [--tEnd=1.0] [--steps=200]`).
// Supports hierarchical sub-components (`inst: SubModel { R: 500.0 }`), `connect(a, b)` Kirchhoff laws,
// `@symbolic equation { ... }`, `std/math/algebra`, `topoTarjanScc` BLT, Dual AD Jacobian, & Newton solver.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_print,
  sliceEq,
} from "../stage0/arena";
import {
  AstNode,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_CALL,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_IDENT,
  NK_IF,
  NK_INT,
  NK_MEMBER,
  NK_PROP,
  NK_SYM_BLOCK,
  NK_UNARY,
} from "../stage0/ast";
import { elaborateProgram } from "../stage0/elaborate";
import { TK_EQEQ, TK_GT, TK_GTE, TK_LT, TK_LTE, TK_MINUS, TK_NEQ, TK_PLUS, TK_SLASH, TK_STAR } from "../stage0/lexer";
import { Buf, bufByte, bufBytes, bufI32, bufNew, bufStr } from "../src/buf";
import { loadEntryProgramGlr } from "../src/loader";
import {
  ALG_ADD,
  ALG_DIV,
  ALG_MUL,
  ALG_SUB,
  algBin,
  algConst,
  algNeg,
  algNewArena,
  algVar,
} from "../std/math/algebra";
import { coreSimulateSymbolicDae, daeFabs } from "./dae-sim-core";

const MAX_MODEL_PROPS: i32 = 128;
const MAX_MODEL_EQS: i32 = 128;

struct ModelProp {
  namePtr: usize;
  nameLen: i32;
  initVal: f64;
  isUnknown: i32;
  isState: i32;
  envId: i32;
  prevEnvId: i32;
}

struct ModelEq {
  kind: i32; // 0 = ast expr/assign, 1 = pinA_v - pinB_v, 2 = pinA_i + pinB_i
  astPtr: usize;
  pfxPtr: usize;
  pfxLen: i32;
  aIdx: i32;
  bIdx: i32;
}

function getProp(propsPtr: usize, idx: i32): ModelProp {
  return changetype<ModelProp>(propsPtr + ((idx * sizeof(ModelProp)) as usize));
}

function getEq(eqsPtr: usize, idx: i32): ModelEq {
  return changetype<ModelEq>(eqsPtr + ((idx * sizeof(ModelEq)) as usize));
}

function findPropIdx(propsPtr: usize, propCount: i32, namePtr: usize, nameLen: i32): i32 {
  for (let i: i32 = 0; i < propCount; i++) {
    let p: ModelProp = getProp(propsPtr, i);
    if (sliceEq(p.namePtr, p.nameLen, namePtr, nameLen)) return i;
  }
  return -1;
}

function joinUnderscore(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32, outLen: ptr<i32>): usize {
  if (aLen <= 0) {
    outLen[0] = bLen;
    return bPtr;
  }
  let total: i32 = aLen + 1 + bLen;
  let buf: ptr<u8> = alloc(total + 1) as ptr<u8>;
  for (let i: i32 = 0; i < aLen; i++) buf[i] = load<u8>(aPtr + (i as usize));
  buf[aLen] = 95; // '_'
  for (let i: i32 = 0; i < bLen; i++) buf[aLen + 1 + i] = load<u8>(bPtr + (i as usize));
  buf[total] = 0;
  outLen[0] = total;
  return buf as usize;
}

function joinSuffixChar(basePtr: usize, baseLen: i32, ch1: i32, ch2: i32, outLen: ptr<i32>): usize {
  let total: i32 = baseLen + 2;
  let buf: ptr<u8> = alloc(total + 1) as ptr<u8>;
  for (let i: i32 = 0; i < baseLen; i++) buf[i] = load<u8>(basePtr + (i as usize));
  buf[baseLen] = ch1 as u8;
  buf[baseLen + 1] = ch2 as u8;
  buf[total] = 0;
  outLen[0] = total;
  return buf as usize;
}

function resolvePropScoped(
  propsPtr: usize,
  propCount: i32,
  pfxPtr: usize,
  pfxLen: i32,
  namePtr: usize,
  nameLen: i32
): i32 {
  if (pfxLen > 0) {
    let lb: ptr<i32> = alloc(4) as ptr<i32>;
    let qPtr: usize = joinUnderscore(pfxPtr, pfxLen, namePtr, nameLen, lb);
    let idx: i32 = findPropIdx(propsPtr, propCount, qPtr, lb[0]);
    if (idx >= 0) return idx;
  }
  return findPropIdx(propsPtr, propCount, namePtr, nameLen);
}

function evalLiteralF64(exprPtr: usize): f64 {
  if (exprPtr == 0) return 0.0;
  let n: AstNode = changetype<AstNode>(exprPtr);
  if (n.kind == NK_FLOAT) return n.floatVal;
  if (n.kind == NK_INT) return n.intVal as f64;
  if (n.kind == NK_UNARY && n.op == TK_MINUS && n.left != 0) {
    return 0.0 - evalLiteralF64(n.left);
  }
  return 0.0;
}

function parseI32Slice(ptr: usize, start: i32, len: i32): i32 {
  let v: i32 = 0;
  for (let i: i32 = start; i < len; i++) {
    let ch: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (ch >= 48 && ch <= 57) v = v * 10 + (ch - 48);
  }
  return v;
}

function parseF64Slice(ptr: usize, start: i32, len: i32): f64 {
  let neg: bool = false;
  let i: i32 = start;
  if (i < len && load<u8>(ptr + (i as usize)) == 45) {
    neg = true;
    i += 1;
  }
  let res: f64 = 0.0;
  let afterDot: bool = false;
  let fracScale: f64 = 0.1;
  while (i < len) {
    let ch: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (ch == 46) {
      afterDot = true;
    } else if (ch >= 48 && ch <= 57) {
      let d: f64 = (ch - 48) as f64;
      if (afterDot) {
        res += d * fracScale;
        fracScale *= 0.1;
      } else {
        res = res * 10.0 + d;
      }
    }
    i += 1;
  }
  return neg ? -res : res;
}

function startsWith(ptr: usize, len: i32, pfx: ptr<u8>, pfxLen: i32): bool {
  if (len < pfxLen) return false;
  return sliceEq(ptr, pfxLen, pfx as usize, pfxLen);
}

function hasEquationBlock(entPtr: usize): bool {
  let c: usize = changetype<AstNode>(entPtr).firstChild;
  while (c != 0) {
    let cn: AstNode = changetype<AstNode>(c);
    if (cn.kind == NK_SYM_BLOCK && sliceEq(cn.namePtr, cn.nameLen, "equation" as usize, 8)) {
      return true;
    }
    c = cn.next;
  }
  return false;
}

function findEntityByName(progPtr: usize, namePtr: usize, nameLen: i32): usize {
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_ENTITY && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = d.next;
  }
  return 0;
}

function lookupOverrideVal(overrideRecPtr: usize, namePtr: usize, nameLen: i32, foundOut: ptr<i32>): f64 {
  if (overrideRecPtr != 0) {
    let c: usize = changetype<AstNode>(overrideRecPtr).firstChild;
    while (c != 0) {
      let cn: AstNode = changetype<AstNode>(c);
      if (cn.kind == NK_PROP && sliceEq(cn.namePtr, cn.nameLen, namePtr, nameLen)) {
        foundOut[0] = 1;
        return evalLiteralF64(cn.right);
      }
      c = cn.next;
    }
  }
  foundOut[0] = 0;
  return 0.0;
}

function evalStaticExprF64(
  exprPtr: usize,
  propsPtr: usize,
  propCount: i32,
  pfxPtr: usize,
  pfxLen: i32
): f64 {
  if (exprPtr == 0) return 0.0;
  let n: AstNode = changetype<AstNode>(exprPtr);
  if (n.kind == NK_FLOAT) return n.floatVal;
  if (n.kind == NK_INT) return n.intVal as f64;
  if (n.kind == NK_IDENT) {
    let pi: i32 = resolvePropScoped(propsPtr, propCount, pfxPtr, pfxLen, n.namePtr, n.nameLen);
    if (pi >= 0) return getProp(propsPtr, pi).initVal;
    return 0.0;
  }
  if (n.kind == NK_UNARY && n.op == TK_MINUS && n.left != 0) {
    return 0.0 - evalStaticExprF64(n.left, propsPtr, propCount, pfxPtr, pfxLen);
  }
  if (n.kind == NK_BINARY) {
    let lv: f64 = evalStaticExprF64(n.left, propsPtr, propCount, pfxPtr, pfxLen);
    let rv: f64 = evalStaticExprF64(n.right, propsPtr, propCount, pfxPtr, pfxLen);
    if (n.op == TK_PLUS) return lv + rv;
    if (n.op == TK_MINUS) return lv - rv;
    if (n.op == TK_STAR) return lv * rv;
    if (n.op == TK_SLASH) return lv / rv;
    if (n.op == TK_EQEQ) return lv == rv ? 1.0 : 0.0;
    if (n.op == TK_NEQ) return lv != rv ? 1.0 : 0.0;
    if (n.op == TK_LT) return lv < rv ? 1.0 : 0.0;
    if (n.op == TK_LTE) return lv <= rv ? 1.0 : 0.0;
    if (n.op == TK_GT) return lv > rv ? 1.0 : 0.0;
    if (n.op == TK_GTE) return lv >= rv ? 1.0 : 0.0;
  }
  return 0.0;
}

function appendRawEqNodes(stmtPtr: usize, pfxPtr: usize, pfxLen: i32, rawEqsPtr: usize, rawCnt: ptr<i32>): void {
  let cur: usize = stmtPtr;
  while (cur != 0) {
    let n: AstNode = changetype<AstNode>(cur);
    if (n.kind == NK_BLOCK) {
      appendRawEqNodes(n.firstChild, pfxPtr, pfxLen, rawEqsPtr, rawCnt);
    } else if (n.kind == NK_EXPR_STMT && n.left != 0) {
      appendRawEqNodes(n.left, pfxPtr, pfxLen, rawEqsPtr, rawCnt);
    } else if (n.kind == NK_IF || n.kind == NK_ASSIGN || n.kind == NK_BINARY || n.kind == NK_CALL) {
      let idx: i32 = rawCnt[0];
      if (idx < MAX_MODEL_EQS) {
        let eq: ModelEq = getEq(rawEqsPtr, idx);
        eq.kind = 0;
        eq.astPtr = cur;
        eq.pfxPtr = pfxPtr;
        eq.pfxLen = pfxLen;
        eq.aIdx = -1;
        eq.bIdx = -1;
        rawCnt[0] = idx + 1;
      }
    }
    cur = n.next;
  }
}

function flattenEntity(
  progPtr: usize,
  entPtr: usize,
  pfxPtr: usize,
  pfxLen: i32,
  overrideRecPtr: usize,
  propsPtr: usize,
  propCnt: ptr<i32>,
  rawEqsPtr: usize,
  rawCnt: ptr<i32>
): void {
  let lb: ptr<i32> = alloc(4) as ptr<i32>;
  let foundOv: ptr<i32> = alloc(4) as ptr<i32>;
  let child: usize = changetype<AstNode>(entPtr).firstChild;
  while (child != 0) {
    let ch: AstNode = changetype<AstNode>(child);
    if (ch.kind == NK_PROP) {
      let subEnt: usize = 0;
      if (ch.typeNode != 0) {
        let tn: AstNode = changetype<AstNode>(ch.typeNode);
        subEnt = findEntityByName(progPtr, tn.namePtr, tn.nameLen);
      }
      if (subEnt != 0) {
        let subPfx: usize = joinUnderscore(pfxPtr, pfxLen, ch.namePtr, ch.nameLen, lb);
        flattenEntity(progPtr, subEnt, subPfx, lb[0], ch.right, propsPtr, propCnt, rawEqsPtr, rawCnt);
      } else if (propCnt[0] < MAX_MODEL_PROPS) {
        let p: ModelProp = getProp(propsPtr, propCnt[0]);
        let flatName: usize = joinUnderscore(pfxPtr, pfxLen, ch.namePtr, ch.nameLen, lb);
        p.namePtr = flatName;
        p.nameLen = lb[0];
        let ov: f64 = lookupOverrideVal(overrideRecPtr, ch.namePtr, ch.nameLen, foundOv);
        p.initVal = foundOv[0] != 0 ? ov : evalLiteralF64(ch.right);
        p.isUnknown = 0;
        p.isState = 0;
        p.envId = -1;
        p.prevEnvId = -1;
        propCnt[0] = propCnt[0] + 1;
      }
    } else if (ch.kind == NK_SYM_BLOCK && sliceEq(ch.namePtr, ch.nameLen, "equation" as usize, 8)) {
      appendRawEqNodes(ch.firstChild, pfxPtr, pfxLen, rawEqsPtr, rawCnt);
    }
    child = ch.next;
  }
}

function collectLhsIdents(exprPtr: usize, propsPtr: usize, propCount: i32, pfxPtr: usize, pfxLen: i32): void {
  if (exprPtr == 0) return;
  let n: AstNode = changetype<AstNode>(exprPtr);
  if (n.kind == NK_IDENT) {
    let pi: i32 = resolvePropScoped(propsPtr, propCount, pfxPtr, pfxLen, n.namePtr, n.nameLen);
    if (pi >= 0) getProp(propsPtr, pi).isUnknown = 1;
    return;
  }
  if (n.kind == NK_CALL) {
    let callee: AstNode = changetype<AstNode>(n.left);
    if (callee != 0 && sliceEq(callee.namePtr, callee.nameLen, "der" as usize, 3) && n.firstChild != 0) {
      let arg0: AstNode = changetype<AstNode>(n.firstChild);
      if (arg0.kind == NK_IDENT) {
        let pi: i32 = resolvePropScoped(propsPtr, propCount, pfxPtr, pfxLen, arg0.namePtr, arg0.nameLen);
        if (pi >= 0) {
          let p: ModelProp = getProp(propsPtr, pi);
          p.isUnknown = 1;
          p.isState = 1;
        }
      }
      return;
    }
  }
  if (n.kind == NK_UNARY) {
    collectLhsIdents(n.left, propsPtr, propCount, pfxPtr, pfxLen);
    return;
  }
  if (n.kind == NK_BINARY) {
    collectLhsIdents(n.left, propsPtr, propCount, pfxPtr, pfxLen);
    collectLhsIdents(n.right, propsPtr, propCount, pfxPtr, pfxLen);
  }
}

function collectDerIdents(exprPtr: usize, propsPtr: usize, propCount: i32, pfxPtr: usize, pfxLen: i32): void {
  if (exprPtr == 0) return;
  let n: AstNode = changetype<AstNode>(exprPtr);
  if (n.kind == NK_CALL) {
    let callee: AstNode = changetype<AstNode>(n.left);
    if (callee != 0 && sliceEq(callee.namePtr, callee.nameLen, "der" as usize, 3) && n.firstChild != 0) {
      let arg0: AstNode = changetype<AstNode>(n.firstChild);
      if (arg0.kind == NK_IDENT) {
        let pi: i32 = resolvePropScoped(propsPtr, propCount, pfxPtr, pfxLen, arg0.namePtr, arg0.nameLen);
        if (pi >= 0) {
          let p: ModelProp = getProp(propsPtr, pi);
          p.isUnknown = 1;
          p.isState = 1;
        }
      }
      return;
    }
    let a: usize = n.firstChild;
    while (a != 0) {
      collectDerIdents(a, propsPtr, propCount, pfxPtr, pfxLen);
      a = changetype<AstNode>(a).next;
    }
    return;
  }
  if (n.kind == NK_UNARY) {
    collectDerIdents(n.left, propsPtr, propCount, pfxPtr, pfxLen);
    return;
  }
  if (n.kind == NK_BINARY) {
    collectDerIdents(n.left, propsPtr, propCount, pfxPtr, pfxLen);
    collectDerIdents(n.right, propsPtr, propCount, pfxPtr, pfxLen);
  }
}

function resolvePinBaseName(argPtr: usize, pfxPtr: usize, pfxLen: i32, outLen: ptr<i32>): usize {
  let n: AstNode = changetype<AstNode>(argPtr);
  let lb: ptr<i32> = alloc(4) as ptr<i32>;
  if (n.kind == NK_MEMBER && n.left != 0) {
    let base: usize = resolvePinBaseName(n.left, pfxPtr, pfxLen, lb);
    return joinUnderscore(base, lb[0], n.namePtr, n.nameLen, outLen);
  }
  if (n.kind == NK_IDENT) {
    return joinUnderscore(pfxPtr, pfxLen, n.namePtr, n.nameLen, outLen);
  }
  outLen[0] = 0;
  return 0;
}

function lowerAstExprToAlg(
  exprPtr: usize,
  algPtr: usize,
  propsPtr: usize,
  propCount: i32,
  pfxPtr: usize,
  pfxLen: i32,
  dtEnvId: i32
): i32 {
  if (exprPtr == 0) return algConst(algPtr, 0.0);
  let n: AstNode = changetype<AstNode>(exprPtr);
  if (n.kind == NK_FLOAT) return algConst(algPtr, n.floatVal);
  if (n.kind == NK_INT) return algConst(algPtr, n.intVal as f64);
  if (n.kind == NK_IDENT) {
    let pi: i32 = resolvePropScoped(propsPtr, propCount, pfxPtr, pfxLen, n.namePtr, n.nameLen);
    if (pi >= 0) return algVar(algPtr, getProp(propsPtr, pi).envId);
    return algConst(algPtr, 0.0);
  }
  if (n.kind == NK_CALL) {
    let callee: AstNode = changetype<AstNode>(n.left);
    if (callee != 0 && sliceEq(callee.namePtr, callee.nameLen, "der" as usize, 3) && n.firstChild != 0) {
      let arg0: AstNode = changetype<AstNode>(n.firstChild);
      if (arg0.kind == NK_IDENT) {
        let pi: i32 = resolvePropScoped(propsPtr, propCount, pfxPtr, pfxLen, arg0.namePtr, arg0.nameLen);
        if (pi >= 0) {
          let p: ModelProp = getProp(propsPtr, pi);
          let vCurr: i32 = algVar(algPtr, p.envId);
          let vPrev: i32 = algVar(algPtr, p.prevEnvId);
          let vDt: i32 = algVar(algPtr, dtEnvId);
          return algBin(algPtr, ALG_DIV, algBin(algPtr, ALG_SUB, vCurr, vPrev), vDt);
        }
      }
    }
    return algConst(algPtr, 0.0);
  }
  if (n.kind == NK_UNARY) {
    let inner: i32 = lowerAstExprToAlg(n.left, algPtr, propsPtr, propCount, pfxPtr, pfxLen, dtEnvId);
    if (n.op == TK_MINUS) return algNeg(algPtr, inner);
    return inner;
  }
  if (n.kind == NK_BINARY) {
    let l: i32 = lowerAstExprToAlg(n.left, algPtr, propsPtr, propCount, pfxPtr, pfxLen, dtEnvId);
    let r: i32 = lowerAstExprToAlg(n.right, algPtr, propsPtr, propCount, pfxPtr, pfxLen, dtEnvId);
    if (n.op == TK_PLUS) return algBin(algPtr, ALG_ADD, l, r);
    if (n.op == TK_MINUS) return algBin(algPtr, ALG_SUB, l, r);
    if (n.op == TK_STAR) return algBin(algPtr, ALG_MUL, l, r);
    if (n.op == TK_SLASH) return algBin(algPtr, ALG_DIV, l, r);
    return algBin(algPtr, ALG_SUB, l, r);
  }
  return algConst(algPtr, 0.0);
}

function expandOneRawEq(
  astPtr: usize,
  pfxPtr: usize,
  pfxLen: i32,
  propsPtr: usize,
  propCount: i32,
  finalEqsPtr: usize,
  eqCntBox: ptr<i32>,
  lb: ptr<i32>
): void {
  if (astPtr == 0) return;
  let ast: AstNode = changetype<AstNode>(astPtr);
  if (ast.kind == NK_BLOCK) {
    let ch: usize = ast.firstChild;
    while (ch != 0) {
      expandOneRawEq(ch, pfxPtr, pfxLen, propsPtr, propCount, finalEqsPtr, eqCntBox, lb);
      ch = changetype<AstNode>(ch).next;
    }
    return;
  }
  if (ast.kind == NK_EXPR_STMT && ast.left != 0) {
    expandOneRawEq(ast.left, pfxPtr, pfxLen, propsPtr, propCount, finalEqsPtr, eqCntBox, lb);
    return;
  }
  if (ast.kind == NK_IF) {
    let condVal: f64 = evalStaticExprF64(ast.left, propsPtr, propCount, pfxPtr, pfxLen);
    if (condVal != 0.0) {
      expandOneRawEq(ast.right, pfxPtr, pfxLen, propsPtr, propCount, finalEqsPtr, eqCntBox, lb);
    } else if (ast.extra != 0) {
      expandOneRawEq(ast.extra, pfxPtr, pfxLen, propsPtr, propCount, finalEqsPtr, eqCntBox, lb);
    }
    return;
  }
  if (ast.kind == NK_CALL) {
    let callee: AstNode = changetype<AstNode>(ast.left);
    if (callee != 0 && sliceEq(callee.namePtr, callee.nameLen, "connect" as usize, 7) && ast.firstChild != 0) {
      let argA: usize = ast.firstChild;
      let argB: usize = changetype<AstNode>(argA).next;
      if (argB != 0 && eqCntBox[0] + 1 < MAX_MODEL_EQS) {
        let pinAPtr: usize = resolvePinBaseName(argA, pfxPtr, pfxLen, lb);
        let pinALen: i32 = lb[0];
        let pinBPtr: usize = resolvePinBaseName(argB, pfxPtr, pfxLen, lb);
        let pinBLen: i32 = lb[0];

        let avName: usize = joinSuffixChar(pinAPtr, pinALen, 95, 118, lb);
        let avIdx: i32 = findPropIdx(propsPtr, propCount, avName, lb[0]);
        let bvName: usize = joinSuffixChar(pinBPtr, pinBLen, 95, 118, lb);
        let bvIdx: i32 = findPropIdx(propsPtr, propCount, bvName, lb[0]);

        let aiName: usize = joinSuffixChar(pinAPtr, pinALen, 95, 105, lb);
        let aiIdx: i32 = findPropIdx(propsPtr, propCount, aiName, lb[0]);
        let biName: usize = joinSuffixChar(pinBPtr, pinBLen, 95, 105, lb);
        let biIdx: i32 = findPropIdx(propsPtr, propCount, biName, lb[0]);

        if (avIdx >= 0 && bvIdx >= 0 && aiIdx >= 0 && biIdx >= 0) {
          getProp(propsPtr, avIdx).isUnknown = 1;
          getProp(propsPtr, bvIdx).isUnknown = 1;
          getProp(propsPtr, aiIdx).isUnknown = 1;
          getProp(propsPtr, biIdx).isUnknown = 1;

          let eqV: ModelEq = getEq(finalEqsPtr, eqCntBox[0]);
          eqV.kind = 1; eqV.astPtr = 0; eqV.pfxPtr = 0; eqV.pfxLen = 0; eqV.aIdx = avIdx; eqV.bIdx = bvIdx;
          eqCntBox[0] = eqCntBox[0] + 1;

          let eqI: ModelEq = getEq(finalEqsPtr, eqCntBox[0]);
          eqI.kind = 2; eqI.astPtr = 0; eqI.pfxPtr = 0; eqI.pfxLen = 0; eqI.aIdx = aiIdx; eqI.bIdx = biIdx;
          eqCntBox[0] = eqCntBox[0] + 1;
        }
      }
    }
    return;
  }
  if ((ast.kind == NK_ASSIGN || ast.kind == NK_BINARY) && eqCntBox[0] < MAX_MODEL_EQS) {
    collectLhsIdents(ast.left, propsPtr, propCount, pfxPtr, pfxLen);
    collectDerIdents(ast.left, propsPtr, propCount, pfxPtr, pfxLen);
    collectDerIdents(ast.right, propsPtr, propCount, pfxPtr, pfxLen);

    let feq: ModelEq = getEq(finalEqsPtr, eqCntBox[0]);
    feq.kind = 0;
    feq.astPtr = astPtr;
    feq.pfxPtr = pfxPtr;
    feq.pfxLen = pfxLen;
    feq.aIdx = -1;
    feq.bIdx = -1;
    eqCntBox[0] = eqCntBox[0] + 1;
  }
}

function bufF64(bPtr: usize, val: f64): void {
  let neg: bool = val < 0.0;
  let absV: f64 = daeFabs(val);
  let scaled: f64 = absV * 1000000.0 + 0.5;
  let ip: i32 = absV as i32;
  let frac: i32 = (scaled - ((ip as f64) * 1000000.0)) as i32;
  if (frac < 0) frac = 0;
  if (frac >= 1000000) {
    ip += 1;
    frac -= 1000000;
  }
  if (neg && (ip > 0 || frac > 0)) bufByte(bPtr, 45);
  bufI32(bPtr, ip);
  bufByte(bPtr, 46); // '.'
  let div: i32 = 100000;
  while (div >= 1) {
    let digit: i32 = (frac / div) % 10;
    bufByte(bPtr, 48 + digit);
    div = div / 10;
  }
}

export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) {
    let msg: ptr<u8> = "Usage: msx sim <model.ms> [ModelName] [--tEnd=1.0] [--steps=200]\n" as ptr<u8>;
    host_eprint(msg as usize, 65);
    return 1;
  }

  let inPath: usize = 0;
  let inLen: i32 = 0;
  let targetName: usize = 0;
  let targetLen: i32 = 0;
  let tEnd: f64 = 1.0;
  let steps: i32 = 200;
  let csvMode: bool = false;

  let argBuf: usize = alloc(512);
  for (let ai: i32 = 0; ai < argc; ai++) {
    let al: i32 = host_arg_get(ai, argBuf, 512);
    if (al <= 0) continue;
    if (al == 5 && sliceEq(argBuf, 5, "--csv" as usize, 5)) {
      csvMode = true;
    } else if (startsWith(argBuf, al, "--tEnd=" as ptr<u8>, 7)) {
      tEnd = parseF64Slice(argBuf, 7, al);
    } else if (startsWith(argBuf, al, "--steps=" as ptr<u8>, 8)) {
      let sParsed: i32 = parseI32Slice(argBuf, 8, al);
      if (sParsed > 0) steps = sParsed;
    } else if (inLen == 0) {
      inPath = alloc(al + 1);
      for (let k: i32 = 0; k < al; k++) store<u8>(inPath + (k as usize), load<u8>(argBuf + (k as usize)));
      store<u8>(inPath + (al as usize), 0);
      inLen = al;
    } else if (targetLen == 0) {
      targetName = alloc(al + 1);
      for (let k: i32 = 0; k < al; k++) store<u8>(targetName + (k as usize), load<u8>(argBuf + (k as usize)));
      store<u8>(targetName + (al as usize), 0);
      targetLen = al;
    }
  }
  if (inLen <= 0) return 1;

  let progPtr: usize = loadEntryProgramGlr(inPath, inLen);
  elaborateProgram(progPtr);

  let entPtr: usize = 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_ENTITY) {
      if (targetLen > 0) {
        if (sliceEq(d.namePtr, d.nameLen, targetName, targetLen)) {
          entPtr = cur;
          break;
        }
      } else if (hasEquationBlock(cur)) {
        entPtr = cur;
        break;
      }
    }
    cur = d.next;
  }

  if (entPtr == 0) {
    let err: ptr<u8> = "dae-sim-cli: entity not found\n" as ptr<u8>;
    host_eprint(err as usize, 30);
    return 1;
  }

  let ent: AstNode = changetype<AstNode>(entPtr);
  let propsPtr: usize = alloc(MAX_MODEL_PROPS * sizeof(ModelProp));
  let propCntBox: ptr<i32> = alloc(4) as ptr<i32>;
  propCntBox[0] = 0;

  let rawEqsPtr: usize = alloc(MAX_MODEL_EQS * sizeof(ModelEq));
  let rawCntBox: ptr<i32> = alloc(4) as ptr<i32>;
  rawCntBox[0] = 0;

  flattenEntity(progPtr, entPtr, 0, 0, 0, propsPtr, propCntBox, rawEqsPtr, rawCntBox);
  let propCount: i32 = propCntBox[0];
  let rawCount: i32 = rawCntBox[0];

  let finalEqsPtr: usize = alloc(MAX_MODEL_EQS * sizeof(ModelEq));
  let eqCntBox: ptr<i32> = alloc(4) as ptr<i32>;
  eqCntBox[0] = 0;
  let lb: ptr<i32> = alloc(4) as ptr<i32>;

  for (let i: i32 = 0; i < rawCount; i++) {
    let req: ModelEq = getEq(rawEqsPtr, i);
    expandOneRawEq(req.astPtr, req.pfxPtr, req.pfxLen, propsPtr, propCount, finalEqsPtr, eqCntBox, lb);
  }
  let eqCount: i32 = eqCntBox[0];

  let nVars: i32 = 0;
  let statePropIdx: ptr<i32> = alloc(MAX_MODEL_PROPS * 4) as ptr<i32>;
  for (let i: i32 = 0; i < propCount; i++) {
    let p: ModelProp = getProp(propsPtr, i);
    if (p.isUnknown != 0) {
      p.envId = nVars;
      statePropIdx[nVars] = i;
      nVars += 1;
    }
  }
  if (nVars <= 0 || nVars != eqCount) {
    let err2: ptr<u8> = "dae-sim-cli: unbalanced or empty DAE system\n" as ptr<u8>;
    host_eprint(err2 as usize, 44);
    return 1;
  }

  let envIdx: i32 = nVars;
  let prevIds: ptr<i32> = alloc(nVars * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nVars; i++) {
    let p: ModelProp = getProp(propsPtr, statePropIdx[i]);
    if (p.isState != 0) {
      p.prevEnvId = envIdx;
      prevIds[i] = envIdx;
      envIdx += 1;
    } else {
      prevIds[i] = -1;
    }
  }
  for (let i: i32 = 0; i < propCount; i++) {
    let p: ModelProp = getProp(propsPtr, i);
    if (p.isUnknown == 0) {
      p.envId = envIdx;
      envIdx += 1;
    }
  }
  let dtEnvId: i32 = envIdx;
  let totalEnvVars: i32 = envIdx + 1;

  let envVals: ptr<f64> = alloc(totalEnvVars * 8) as ptr<f64>;
  for (let i: i32 = 0; i < propCount; i++) {
    let p: ModelProp = getProp(propsPtr, i);
    envVals[p.envId] = p.initVal;
    if (p.prevEnvId >= 0) envVals[p.prevEnvId] = p.initVal;
  }
  envVals[dtEnvId] = tEnd / (steps as f64);

  let algPtr: usize = algNewArena(512);
  let resEqs: ptr<i32> = alloc(nVars * 4) as ptr<i32>;
  for (let i: i32 = 0; i < eqCount; i++) {
    let feq: ModelEq = getEq(finalEqsPtr, i);
    if (feq.kind == 1) {
      let va: i32 = algVar(algPtr, getProp(propsPtr, feq.aIdx).envId);
      let vb: i32 = algVar(algPtr, getProp(propsPtr, feq.bIdx).envId);
      resEqs[i] = algBin(algPtr, ALG_SUB, va, vb);
    } else if (feq.kind == 2) {
      let va: i32 = algVar(algPtr, getProp(propsPtr, feq.aIdx).envId);
      let vb: i32 = algVar(algPtr, getProp(propsPtr, feq.bIdx).envId);
      resEqs[i] = algBin(algPtr, ALG_ADD, va, vb);
    } else {
      let eqn: AstNode = changetype<AstNode>(feq.astPtr);
      let lhsId: i32 = lowerAstExprToAlg(eqn.left, algPtr, propsPtr, propCount, feq.pfxPtr, feq.pfxLen, dtEnvId);
      let rhsId: i32 = lowerAstExprToAlg(eqn.right, algPtr, propsPtr, propCount, feq.pfxPtr, feq.pfxLen, dtEnvId);
      resEqs[i] = algBin(algPtr, ALG_SUB, lhsId, rhsId);
    }
  }

  let outStates: ptr<f64> = alloc(nVars * 8) as ptr<f64>;
  if (csvMode) {
    let csvBuf: usize = bufNew(4096);
    bufByte(csvBuf, 116); // 't'
    for (let i: i32 = 0; i < nVars; i++) {
      let p: ModelProp = getProp(propsPtr, statePropIdx[i]);
      bufByte(csvBuf, 44);
      bufBytes(csvBuf, p.namePtr as ptr<u8>, p.nameLen);
    }
    bufByte(csvBuf, 10);
    bufF64(csvBuf, 0.0);
    for (let i: i32 = 0; i < nVars; i++) {
      bufByte(csvBuf, 44);
      bufF64(csvBuf, envVals[i]);
    }
    bufByte(csvBuf, 10);
    for (let s: i32 = 1; s <= steps; s++) {
      let sccStep: i32 = coreSimulateSymbolicDae(algPtr, nVars, resEqs, totalEnvVars, envVals, prevIds, 1, outStates);
      if (sccStep <= 0) return 1;
      for (let i: i32 = 0; i < nVars; i++) {
        envVals[i] = outStates[i];
        if (prevIds[i] >= 0) envVals[prevIds[i]] = outStates[i];
      }
      let curT: f64 = ((s as f64) * tEnd) / (steps as f64);
      bufF64(csvBuf, curT);
      for (let i: i32 = 0; i < nVars; i++) {
        bufByte(csvBuf, 44);
        bufF64(csvBuf, outStates[i]);
      }
      bufByte(csvBuf, 10);
    }
    let cObj: Buf = changetype<Buf>(csvBuf);
    host_print(cObj.data as usize, cObj.len);
    return 0;
  }

  let sccCnt: i32 = coreSimulateSymbolicDae(algPtr, nVars, resEqs, totalEnvVars, envVals, prevIds, steps, outStates);
  if (sccCnt <= 0) return 1;

  let outBuf: usize = bufNew(1024);
  bufStr(outBuf, "{\"model\":\"" as ptr<u8>);
  bufBytes(outBuf, ent.namePtr as ptr<u8>, ent.nameLen);
  bufStr(outBuf, "\",\"scc\":" as ptr<u8>);
  bufI32(outBuf, sccCnt);
  for (let i: i32 = 0; i < nVars; i++) {
    let p: ModelProp = getProp(propsPtr, statePropIdx[i]);
    bufStr(outBuf, ",\"" as ptr<u8>);
    bufBytes(outBuf, p.namePtr as ptr<u8>, p.nameLen);
    bufStr(outBuf, "\":" as ptr<u8>);
    bufF64(outBuf, outStates[i]);
  }
  bufStr(outBuf, "}\n" as ptr<u8>);
  let bObj: Buf = changetype<Buf>(outBuf);
  host_print(bObj.data as usize, bObj.len);
  return 0;
}
