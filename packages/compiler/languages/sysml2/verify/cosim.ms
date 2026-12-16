// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Concrete fUML Action/Calc Executor & Hybrid Discrete-Continuous DAE Co-Simulator.
// Pure GC-free linear-memory ModelScript.

import { stdAlloc, stdSliceEq } from "../../../std/alloc/arena";
import { diagBufNew, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../../std/text/buf";
import { fabs } from "../../../std/math/elementary";
import { floorF64 } from "../../../std/math/ad-dual-unboxed";
import { daeBuilderToModel, DaeBuilder, DaeVarRec, dbStrLen, dbStrPtr, dbVarPtr } from "../../../std/dae/dae-builder";
import {
  daeActiveIndexOfVar,
  daeActiveVarCount,
  daeActiveVarNameLen,
  daeActiveVarNamePtr,
  daeFindVar,
  daeGetState,
  daeSolve,
  daeStructuralSimplify,
} from "../../../std/dae/dae-model";
import { CST_ANON_LIST, CstArena, CstNode, cstNodePtr } from "../../../dsl/linear-cst";
import {
  CST_F_BODY,
  CST_F_GUARD,
  CST_F_LHS,
  CST_F_NAME,
  CST_F_RHS,
  CST_F_VALUE,
  CST_R_ASSIGN_PART,
  CST_R_ASSIGN_STMT,
  CST_R_BARE_FEATURE,
  CST_R_BLOCK_BODY,
  CST_R_CTRL_STMT,
  CST_R_EXPR,
  CST_R_NAME_IDENT,
  CST_R_NAMESPACE_MEMBER,
  CST_R_STMT_END,
  CST_R_USAGE_DECL,
  CST_R_VIS_DECL,
  cstField_body,
  cstField_guard,
  cstField_lhs,
  cstField_rhs,
  sysmlGlrIsNamedRule,
} from "../glr-tables";
import {
  REL_TRANSITIONS,
  SYF_IN,
  SYF_OUT,
  SYM_DEF,
  SYM_USAGE,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "../indexer";
import {
  SE_BIN,
  SOP_RANGE,
  SysmlExprNode,
  sysmlEvalExpr,
  sysmlExprArenaNew,
  sysmlExprPtr,
  sysmlLowerCstExpr,
} from "../expr-ir";
import { sysmlLowerToDae } from "../lower-dae";
import { sysmlVerifyStateMachines } from "./behavior";

function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

function symArena(tp: usize, symId: i32): usize {
  let a: usize = symId >= 0 ? sysmlSymArena(tp, symId) : 0;
  return a != 0 ? a : changetype<SysmlTable>(tp).arenaPtr;
}

struct FumlEnv {
  namesPtr: ptr<usize>;
  lensPtr: ptr<i32>;
  valsPtr: ptr<f64>;
  count: i32;
  cap: i32;
  hasLastExpr: i32;
  lastExprVal: f64;
}

function fumlEnvNew(cap: i32): ptr<FumlEnv> {
  let c: i32 = cap > 16 ? cap : 64;
  let ep: usize = stdAlloc(sizeof(FumlEnv));
  let e: FumlEnv = changetype<FumlEnv>(ep);
  e.namesPtr = stdAlloc(c * sizeof(usize)) as ptr<usize>;
  e.lensPtr = stdAlloc(c * 4) as ptr<i32>;
  e.valsPtr = stdAlloc(c * 8) as ptr<f64>;
  e.count = 0;
  e.cap = c;
  e.hasLastExpr = 0;
  e.lastExprVal = 0.0;
  return ep as ptr<FumlEnv>;
}

function fumlEnvSet(env: ptr<FumlEnv>, namePtr: usize, nameLen: i32, val: f64): void {
  if (namePtr == 0 || nameLen <= 0) return;
  let e: FumlEnv = changetype<FumlEnv>(env as usize);
  for (let i: i32 = 0; i < e.count; i += 1) {
    let np: usize = load<usize>((e.namesPtr as usize) + ((i * sizeof(usize)) as usize));
    if (stdSliceEq(np, e.lensPtr[i], namePtr, nameLen)) {
      e.valsPtr[i] = val;
      return;
    }
  }
  if (e.count < e.cap) {
    let idx: i32 = e.count;
    store<usize>((e.namesPtr as usize) + ((idx * sizeof(usize)) as usize), namePtr);
    e.lensPtr[idx] = nameLen;
    e.valsPtr[idx] = val;
    e.count = idx + 1;
  }
}

function fumlEnvGet(env: ptr<FumlEnv>, namePtr: usize, nameLen: i32, okBox: ptr<i32>): f64 {
  let e: FumlEnv = changetype<FumlEnv>(env as usize);
  for (let i: i32 = 0; i < e.count; i += 1) {
    let np: usize = load<usize>((e.namesPtr as usize) + ((i * sizeof(usize)) as usize));
    if (stdSliceEq(np, e.lensPtr[i], namePtr, nameLen)) {
      okBox[0] = 1;
      return e.valsPtr[i];
    }
  }
  okBox[0] = 0;
  return 0.0;
}

@unsafe
function trimCstSpan(srcPtr: usize, nodeId: i32, aPtr: usize, outStart: ptr<i32>, outEnd: ptr<i32>): void {
  let cn: CstNode = changetype<CstNode>(cstNodePtr(aPtr, nodeId));
  let s: i32 = cn.start;
  let e: i32 = cn.end;
  while (s < e) {
    let c: i32 = load<u8>(srcPtr + (s as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) s += 1;
    else break;
  }
  while (e > s) {
    let c: i32 = load<u8>(srcPtr + ((e - 1) as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) e -= 1;
    else break;
  }
  outStart[0] = s;
  outEnd[0] = e;
}

@unsafe
function findDeepFieldLocal(aPtr: usize, nodeId: i32, fieldId: i32, depth: i32): i32 {
  if (aPtr == 0 || nodeId < 0 || depth > 10) return -1;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(aPtr, nodeId));
  if (cn.fieldId == fieldId) return nodeId;
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    let chn: CstNode = changetype<CstNode>(cstNodePtr(aPtr, ch));
    if (chn.fieldId == fieldId) return ch;
    if (
      chn.kind == CST_ANON_LIST ||
      chn.kind == CST_R_ASSIGN_PART ||
      chn.kind == CST_R_STMT_END ||
      chn.kind == CST_R_VIS_DECL ||
      (chn.firstChild >= 0 && !sysmlGlrIsNamedRule(chn.kind))
    ) {
      let sub: i32 = findDeepFieldLocal(aPtr, ch, fieldId, depth + 1);
      if (sub >= 0) return sub;
    }
    ch = chn.nextSibling;
  }
  return -1;
}

@unsafe
function findActionBlockBody(aPtr: usize, nodeId: i32, depth: i32): i32 {
  if (aPtr == 0 || nodeId < 0 || depth > 8) return -1;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(aPtr, nodeId));
  if (cn.kind == CST_R_BLOCK_BODY) return nodeId;
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    let chn: CstNode = changetype<CstNode>(cstNodePtr(aPtr, ch));
    if (chn.kind == CST_R_BLOCK_BODY) return ch;
    if (chn.kind == CST_R_STMT_END || chn.kind == CST_ANON_LIST || (chn.firstChild >= 0 && !sysmlGlrIsNamedRule(chn.kind))) {
      let sub: i32 = findActionBlockBody(aPtr, ch, depth + 1);
      if (sub >= 0) return sub;
    }
    ch = chn.nextSibling;
  }
  return -1;
}

@unsafe
function evalFumlNode(aPtr: usize, ea: usize, exprCstId: i32, env: ptr<FumlEnv>, okBox: ptr<i32>): f64 {
  let eid: i32 = sysmlLowerCstExpr(ea, aPtr, exprCstId);
  if (eid < 0) {
    okBox[0] = 0;
    return 0.0;
  }
  let e: FumlEnv = changetype<FumlEnv>(env as usize);
  return sysmlEvalExpr(ea, eid, e.namesPtr as usize, e.lensPtr, e.valsPtr, e.count, okBox);
}

@unsafe
function execAssign(aPtr: usize, ea: usize, lhsCstId: i32, rhsCstId: i32, env: ptr<FumlEnv>): void {
  if (lhsCstId < 0 || rhsCstId < 0) return;
  let ca: CstArena = changetype<CstArena>(aPtr);
  let sBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let eBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  trimCstSpan(ca.srcPtr, lhsCstId, aPtr, sBox, eBox);
  let val: f64 = evalFumlNode(aPtr, ea, rhsCstId, env, okBox);
  if (okBox[0] != 0 && eBox[0] > sBox[0]) {
    fumlEnvSet(env, ca.srcPtr + (sBox[0] as usize), eBox[0] - sBox[0], val);
  }
}

@unsafe
function findCtrlElseBranch(aPtr: usize, ctrlNodeId: i32): i32 {
  let ca: CstArena = changetype<CstArena>(aPtr);
  let ch: i32 = changetype<CstNode>(cstNodePtr(aPtr, ctrlNodeId)).firstChild;
  let sawElse: bool = false;
  while (ch >= 0) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(aPtr, ch));
    if (!sawElse) {
      if (cn.firstChild < 0 && stdSliceEq(ca.srcPtr + (cn.start as usize), cn.end - cn.start, "else" as usize, 4)) {
        sawElse = true;
      }
    } else {
      if (cn.kind == CST_R_BLOCK_BODY || cn.kind == CST_R_CTRL_STMT) {
        return ch;
      }
    }
    ch = cn.nextSibling;
  }
  return -1;
}

@unsafe
function findCtrlUntilExpr(aPtr: usize, ctrlNodeId: i32): i32 {
  let ca: CstArena = changetype<CstArena>(aPtr);
  let ch: i32 = changetype<CstNode>(cstNodePtr(aPtr, ctrlNodeId)).firstChild;
  let sawUntil: bool = false;
  while (ch >= 0) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(aPtr, ch));
    if (!sawUntil) {
      if (cn.firstChild < 0 && stdSliceEq(ca.srcPtr + (cn.start as usize), cn.end - cn.start, "until" as usize, 5)) {
        sawUntil = true;
      }
    } else {
      if (cn.kind == CST_R_EXPR) return ch;
    }
    ch = cn.nextSibling;
  }
  return -1;
}

@unsafe
function execStmtNode(aPtr: usize, ea: usize, nodeId: i32, env: ptr<FumlEnv>, depth: i32): void {
  if (aPtr == 0 || nodeId < 0 || depth > 32) return;
  let ca: CstArena = changetype<CstArena>(aPtr);
  let cn: CstNode = changetype<CstNode>(cstNodePtr(aPtr, nodeId));
  let k: i32 = cn.kind;

  if (k == CST_R_BLOCK_BODY) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      execStmtNode(aPtr, ea, ch, env, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(aPtr, ch)).nextSibling;
    }
    return;
  }

  if (k == CST_R_NAMESPACE_MEMBER || k == CST_R_VIS_DECL || k == CST_R_STMT_END || k == CST_ANON_LIST) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      execStmtNode(aPtr, ea, ch, env, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(aPtr, ch)).nextSibling;
    }
    return;
  }

  if (k == CST_R_ASSIGN_STMT || k == CST_R_ASSIGN_PART) {
    let lhsC: i32 = findDeepFieldLocal(aPtr, nodeId, CST_F_LHS, 0);
    let rhsC: i32 = findDeepFieldLocal(aPtr, nodeId, CST_F_RHS, 0);
    execAssign(aPtr, ea, lhsC, rhsC, env);
    return;
  }

  if (k == CST_R_CTRL_STMT) {
    let lhsC: i32 = cstField_lhs(aPtr, nodeId);
    let rhsC: i32 = cstField_rhs(aPtr, nodeId);
    if (lhsC >= 0 && rhsC >= 0) {
      execAssign(aPtr, ea, lhsC, rhsC, env);
      return;
    }
    let fc: i32 = cn.firstChild;
    if (fc < 0) return;
    let fcn: CstNode = changetype<CstNode>(cstNodePtr(aPtr, fc));
    let flen: i32 = fcn.end - fcn.start;
    let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

    if (stdSliceEq(ca.srcPtr + (fcn.start as usize), flen, "if" as usize, 2)) {
      let guardC: i32 = cstField_guard(aPtr, nodeId);
      let bodyC: i32 = cstField_body(aPtr, nodeId);
      let condV: f64 = evalFumlNode(aPtr, ea, guardC, env, okBox);
      if (okBox[0] != 0 && condV != 0.0) {
        execStmtNode(aPtr, ea, bodyC, env, depth + 1);
      } else {
        let elseC: i32 = findCtrlElseBranch(aPtr, nodeId);
        if (elseC >= 0) execStmtNode(aPtr, ea, elseC, env, depth + 1);
      }
      return;
    }

    if (stdSliceEq(ca.srcPtr + (fcn.start as usize), flen, "while" as usize, 5)) {
      let guardC: i32 = cstField_guard(aPtr, nodeId);
      let bodyC: i32 = cstField_body(aPtr, nodeId);
      let untilC: i32 = findCtrlUntilExpr(aPtr, nodeId);
      for (let iter: i32 = 0; iter < 1024; iter += 1) {
        let condV: f64 = evalFumlNode(aPtr, ea, guardC, env, okBox);
        if (okBox[0] == 0 || condV == 0.0) break;
        execStmtNode(aPtr, ea, bodyC, env, depth + 1);
        if (untilC >= 0) {
          let uv: f64 = evalFumlNode(aPtr, ea, untilC, env, okBox);
          if (okBox[0] != 0 && uv != 0.0) break;
        }
      }
      return;
    }

    if (stdSliceEq(ca.srcPtr + (fcn.start as usize), flen, "loop" as usize, 4)) {
      let bodyC: i32 = cstField_body(aPtr, nodeId);
      let untilC: i32 = findCtrlUntilExpr(aPtr, nodeId);
      for (let iter: i32 = 0; iter < 1024; iter += 1) {
        execStmtNode(aPtr, ea, bodyC, env, depth + 1);
        if (untilC >= 0) {
          let uv: f64 = evalFumlNode(aPtr, ea, untilC, env, okBox);
          if (okBox[0] != 0 && uv != 0.0) break;
        } else {
          break;
        }
      }
      return;
    }

    if (stdSliceEq(ca.srcPtr + (fcn.start as usize), flen, "for" as usize, 3)) {
      let varNode: i32 = findDeepFieldLocal(aPtr, nodeId, CST_F_NAME, 0);
      if (varNode < 0) {
        let ch: i32 = cn.firstChild;
        while (ch >= 0) {
          if (changetype<CstNode>(cstNodePtr(aPtr, ch)).kind == CST_R_NAME_IDENT) {
            varNode = ch;
            break;
          }
          ch = changetype<CstNode>(cstNodePtr(aPtr, ch)).nextSibling;
        }
      }
      let guardC: i32 = cstField_guard(aPtr, nodeId);
      let bodyC: i32 = cstField_body(aPtr, nodeId);
      if (varNode >= 0 && guardC >= 0 && bodyC >= 0) {
        let geid: i32 = sysmlLowerCstExpr(ea, aPtr, guardC);
        if (geid >= 0) {
          let gen: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, geid));
          if (gen.kind == SE_BIN && gen.op == SOP_RANGE) {
            let eObj: FumlEnv = changetype<FumlEnv>(env as usize);
            let loV: f64 = sysmlEvalExpr(ea, gen.left, eObj.namesPtr as usize, eObj.lensPtr, eObj.valsPtr, eObj.count, okBox);
            let okLo: i32 = okBox[0];
            let hiV: f64 = sysmlEvalExpr(ea, gen.right, eObj.namesPtr as usize, eObj.lensPtr, eObj.valsPtr, eObj.count, okBox);
            if (okLo != 0 && okBox[0] != 0) {
              let vn: CstNode = changetype<CstNode>(cstNodePtr(aPtr, varNode));
              let loI: i32 = floorF64(loV) as i32;
              let hiI: i32 = floorF64(hiV) as i32;
              let limit: i32 = hiI - loI + 1;
              if (limit > 1024) limit = 1024;
              for (let kIter: i32 = 0; kIter < limit; kIter += 1) {
                fumlEnvSet(env, ca.srcPtr + (vn.start as usize), vn.end - vn.start, (loI + kIter) as f64);
                execStmtNode(aPtr, ea, bodyC, env, depth + 1);
              }
            }
          }
        }
      }
      return;
    }
    return;
  }

  if (k == CST_R_USAGE_DECL || k == CST_R_BARE_FEATURE) {
    let valC: i32 = findDeepFieldLocal(aPtr, nodeId, 3, 0); // CST_F_VALUE = 3
    let nameC: i32 = findDeepFieldLocal(aPtr, nodeId, 2, 0); // CST_F_NAME = 2
    if (valC >= 0) {
      let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
      let val: f64 = evalFumlNode(aPtr, ea, valC, env, okBox);
      if (okBox[0] != 0) {
        if (nameC >= 0) {
          let sBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
          let eBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
          trimCstSpan(ca.srcPtr, nameC, aPtr, sBox, eBox);
          if (eBox[0] > sBox[0]) {
            fumlEnvSet(env, ca.srcPtr + (sBox[0] as usize), eBox[0] - sBox[0], val);
          }
        } else {
          let eObj: FumlEnv = changetype<FumlEnv>(env as usize);
          eObj.hasLastExpr = 1;
          eObj.lastExprVal = val;
        }
      }
    }
    return;
  }

  if (k == CST_R_EXPR) {
    let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
    let val: f64 = evalFumlNode(aPtr, ea, nodeId, env, okBox);
    if (okBox[0] != 0) {
      let eObj: FumlEnv = changetype<FumlEnv>(env as usize);
      eObj.hasLastExpr = 1;
      eObj.lastExprVal = val;
    }
    return;
  }
}

// Concrete fUML execution of an action/calc body; writes output variable values to outValsPtr and returns output count
export fn sysmlRunActionFuml(
  tp: usize,
  actionSymId: i32,
  inNamesPtr: usize,
  inLensPtr: usize,
  inValsPtr: ptr<f64>,
  inCount: i32,
  outValsPtr: ptr<f64>
): i32 {
  if (tp == 0 || actionSymId < 0) return 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  if (actionSymId >= tbl.symCount) return 0;

  let act: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, actionSymId));
  let ea: usize = sysmlExprArenaNew(64);
  let env: ptr<FumlEnv> = fumlEnvNew(64);
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  // 1. Seed defaults from child attributes/parameters
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (ch.parentId != actionSymId || ch.nameId < 0) continue;
    let np: usize = sysmlStrPtr(tp, ch.nameId);
    let nl: i32 = sysmlStrLen(tp, ch.nameId);
    if (ch.valCstId >= 0) {
      let val: f64 = evalFumlNode(symArena(tp, i), ea, ch.valCstId, env, okBox);
      fumlEnvSet(env, np, nl, okBox[0] != 0 ? val : 0.0);
    } else {
      fumlEnvSet(env, np, nl, 0.0);
    }
  }

  // 2. Apply input arguments from caller
  if (inNamesPtr != 0 && inLensPtr != 0 && (inValsPtr as usize) != 0 && inCount > 0) {
    let lens: ptr<i32> = inLensPtr as ptr<i32>;
    for (let k: i32 = 0; k < inCount; k += 1) {
      let np: usize = load<usize>(inNamesPtr + ((k * sizeof(usize)) as usize));
      fumlEnvSet(env, np, lens[k], inValsPtr[k]);
    }
  }

  // 3. Re-evaluate non-`in` child valCstId bindings against bound inputs
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (ch.parentId != actionSymId || ch.valCstId < 0) continue;
    if ((ch.flags & SYF_IN) != 0) continue;
    let val: f64 = evalFumlNode(symArena(tp, i), ea, ch.valCstId, env, okBox);
    if (okBox[0] != 0) {
      if (ch.nameId >= 0) {
        fumlEnvSet(env, sysmlStrPtr(tp, ch.nameId), sysmlStrLen(tp, ch.nameId), val);
      } else {
        let eObj: FumlEnv = changetype<FumlEnv>(env as usize);
        eObj.hasLastExpr = 1;
        eObj.lastExprVal = val;
      }
    }
  }

  // 4. Execute statements inside CST_R_BLOCK_BODY of the action/calc
  let aPtr: usize = symArena(tp, actionSymId);
  let bodyNode: i32 = findActionBlockBody(aPtr, act.cstNodeId, 0);
  if (bodyNode >= 0) {
    execStmtNode(aPtr, ea, bodyNode, env, 0);
  }

  // 5. Collect output values (`out` / `return` parameters, or trailing calc expression)
  let outCount: i32 = 0;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (ch.parentId != actionSymId) continue;
    let isOut: bool = (ch.flags & SYF_OUT) != 0 || kwIs(tp, ch.elemKwId, "return" as ptr<u8>, 6);
    if (!isOut) continue;
    let v: f64 = 0.0;
    if (ch.nameId >= 0) {
      v = fumlEnvGet(env, sysmlStrPtr(tp, ch.nameId), sysmlStrLen(tp, ch.nameId), okBox);
      if (okBox[0] == 0 && ch.valCstId >= 0) {
        v = evalFumlNode(symArena(tp, i), ea, ch.valCstId, env, okBox);
      }
    } else if (ch.valCstId >= 0) {
      v = evalFumlNode(symArena(tp, i), ea, ch.valCstId, env, okBox);
    } else {
      let eObj: FumlEnv = changetype<FumlEnv>(env as usize);
      if (eObj.hasLastExpr != 0) v = eObj.lastExprVal;
    }
    if ((outValsPtr as usize) != 0) outValsPtr[outCount] = v;
    outCount += 1;
  }

  if (outCount == 0) {
    let eObj: FumlEnv = changetype<FumlEnv>(env as usize);
    if (eObj.hasLastExpr != 0) {
      if ((outValsPtr as usize) != 0) outValsPtr[0] = eObj.lastExprVal;
      outCount = 1;
    }
  }

  return outCount;
}

function pushCsvF64(buf: usize, val: f64): void {
  if (val != val) {
    stdBufStr(buf, "NaN" as ptr<u8>);
    return;
  }
  if (val > 1.0e308) {
    stdBufStr(buf, "Inf" as ptr<u8>);
    return;
  }
  if (val < -1.0e308) {
    stdBufStr(buf, "-Inf" as ptr<u8>);
    return;
  }
  let av: f64 = fabs(val);
  if (av < 0.5e-6) {
    if (av == 0.0 || av < 1.0e-15) {
      stdBufStr(buf, "0.0" as ptr<u8>);
      return;
    }
  }
  if (val < 0.0) {
    stdBufByte(buf, 45);
    val = -val;
    av = val;
  }
  if (av >= 1.0e9 || av < 1.0e-4) {
    let exp: i32 = 0;
    let m: f64 = av;
    while (m >= 10.0 && exp < 320) {
      m *= 0.1;
      exp += 1;
    }
    while (m < 1.0 && exp > -320) {
      m *= 10.0;
      exp -= 1;
    }
    let rounded: f64 = m + 0.5e-6;
    if (rounded >= 10.0) {
      rounded *= 0.1;
      exp += 1;
    }
    let lead: i32 = floorF64(rounded) as i32;
    stdBufI32(buf, lead);
    stdBufByte(buf, 46);
    let fPart: i32 = ((rounded - (lead as f64)) * 1000000.0) as i32;
    if (fPart < 0) fPart = 0;
    if (fPart > 999999) fPart = 999999;
    let div: i32 = 100000;
    while (div >= 1) {
      stdBufByte(buf, 48 + ((fPart / div) % 10));
      if (fPart % div == 0) break;
      div /= 10;
    }
    stdBufByte(buf, 101);
    if (exp < 0) {
      stdBufByte(buf, 45);
      exp = -exp;
    } else {
      stdBufByte(buf, 43);
    }
    stdBufI32(buf, exp);
    return;
  }
  let rVal: f64 = val + 0.5e-6;
  let intPart: i64 = floorF64(rVal) as i64;
  let frac: f64 = rVal - (intPart as f64);
  if (intPart == 0) {
    stdBufByte(buf, 48);
  } else {
    let tmp: ptr<u8> = stdAlloc(24) as ptr<u8>;
    let k: i32 = 0;
    let n: i64 = intPart;
    while (n > 0) {
      store<u8>((tmp as usize) + (k as usize), (48 + ((n % 10) as i32)) as u8);
      k += 1;
      n = n / 10;
    }
    while (k > 0) {
      k -= 1;
      stdBufByte(buf, load<u8>((tmp as usize) + (k as usize)) as i32);
    }
  }
  stdBufByte(buf, 46);
  let scaled: i32 = (frac * 1000000.0) as i32;
  if (scaled <= 0) {
    stdBufByte(buf, 48);
    return;
  }
  if (scaled > 999999) scaled = 999999;
  let div: i32 = 100000;
  while (div >= 1) {
    stdBufByte(buf, 48 + ((scaled / div) % 10));
    if (scaled % div == 0) break;
    div /= 10;
  }
}

// Co-simulate discrete state machine / fUML action events alongside continuous DAE stepping; returns CSV stdBuf
export fn sysmlStepCoSim(tp: usize, tStart: f64, tEnd: f64, dt: f64): usize {
  let out: usize = stdBufNew(4096);
  if (tp == 0 || dt <= 0.0 || tEnd < tStart) {
    stdBufStr(out, "time" as ptr<u8>);
    stdBufByte(out, 10);
    return out;
  }

  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let ea: usize = sysmlExprArenaNew(64);
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  // Validate discrete state machine transitions via sysmlVerifyStateMachines
  let smDiag: usize = diagBufNew(0, 16);
  let _smErrs: i32 = sysmlVerifyStateMachines(tp, smDiag);

  // Collect discrete states
  let maxStates: i32 = 64;
  let stateNameIds: ptr<i32> = stdAlloc(maxStates * 4) as ptr<i32>;
  let stateCount: i32 = 0;
  for (let i: i32 = 0; i < tbl.symCount && stateCount < maxStates; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.kind == SYM_USAGE && se.nameId >= 0 && kwIs(tp, se.elemKwId, "state" as ptr<u8>, 5)) {
      let dup: bool = false;
      if (stateCount > 0) {
        for (let k: i32 = 0; k < stateCount; k += 1) {
          if (stateNameIds[k] == se.nameId) {
            dup = true;
            break;
          }
        }
      }
      if (!dup) {
        stateNameIds[stateCount] = se.nameId;
        stateCount += 1;
      }
    }
  }

  // Collect transition edges
  let maxTrans: i32 = 64;
  let trSrcIdx: ptr<i32> = stdAlloc(maxTrans * 4) as ptr<i32>;
  let trTgtIdx: ptr<i32> = stdAlloc(maxTrans * 4) as ptr<i32>;
  let trGuardEid: ptr<i32> = stdAlloc(maxTrans * 4) as ptr<i32>;
  let trCount: i32 = 0;
  if (stateCount > 0) {
    for (let ri: i32 = 0; ri < tbl.relCount && trCount < maxTrans; ri += 1) {
      let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
      if (r.kind != REL_TRANSITIONS || r.srcNameId < 0 || r.tgtNameId < 0) continue;
      let sIdx: i32 = -1;
      let tIdx: i32 = -1;
      for (let k: i32 = 0; k < stateCount; k += 1) {
        if (stateNameIds[k] == r.srcNameId) sIdx = k;
        if (stateNameIds[k] == r.tgtNameId) tIdx = k;
      }
      if (sIdx >= 0 && tIdx >= 0) {
        trSrcIdx[trCount] = sIdx;
        trTgtIdx[trCount] = tIdx;
        trGuardEid[trCount] = r.guardCstId >= 0 ? sysmlLowerCstExpr(ea, symArena(tp, r.ownerSymId), r.guardCstId) : -1;
        trCount += 1;
      }
    }
  }

  // Collect executable action/calc definitions
  let maxActs: i32 = 16;
  let actSymIds: ptr<i32> = stdAlloc(maxActs * 4) as ptr<i32>;
  let actCount: i32 = 0;
  for (let i: i32 = 0; i < tbl.symCount && actCount < maxActs; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.kind == SYM_DEF && (kwIs(tp, se.elemKwId, "action" as ptr<u8>, 6) || kwIs(tp, se.elemKwId, "calc" as ptr<u8>, 4))) {
      actSymIds[actCount] = i;
      actCount += 1;
    }
  }

  // Step count
  let dur: f64 = tEnd - tStart;
  let steps: i32 = dur > 0.0 ? (floorF64(dur / dt + 1.0e-9) as i32) : 0;
  if (dur > 0.0 && steps <= 0) steps = 1;
  if (steps > 10000) steps = 10000;

  // Lower & solve continuous DAE model
  let bp: usize = sysmlLowerToDae(tp, 0, 0);
  let mPtr: usize = daeBuilderToModel(bp);
  daeStructuralSimplify(mPtr);
  let nActive: i32 = daeActiveVarCount(mPtr);
  let daeOk: bool = false;
  let outStates: ptr<f64> = 0 as ptr<f64>;
  if (nActive > 0 && steps > 0 && dur > 0.0) {
    outStates = stdAlloc(steps * nActive * 8) as ptr<f64>;
    let rc: i32 = daeSolve(mPtr, dur, steps, outStates);
    if (rc >= 0) daeOk = true;
  }

  // Build co-simulation signal table (index 0 reserved for `time` binding during expression eval)
  let maxCols: i32 = 64;
  let colNames: ptr<usize> = stdAlloc(maxCols * sizeof(usize)) as ptr<usize>;
  let colLens: ptr<i32> = stdAlloc(maxCols * 4) as ptr<i32>;
  let colVals: ptr<f64> = stdAlloc(maxCols * 8) as ptr<f64>;
  let colInitVals: ptr<f64> = stdAlloc(maxCols * 8) as ptr<f64>;
  let colDaeIdx: ptr<i32> = stdAlloc(maxCols * 4) as ptr<i32>;
  let colCount: i32 = 1;
  store<usize>(colNames as usize, "time" as usize);
  colLens[0] = 4;
  colVals[0] = tStart;
  colInitVals[0] = tStart;
  colDaeIdx[0] = -1;

  if (daeOk) {
    let b: DaeBuilder = changetype<DaeBuilder>(bp);
    for (let i: i32 = 0; i < nActive && colCount < maxCols; i += 1) {
      let np: usize = daeActiveVarNamePtr(mPtr, i);
      let nl: i32 = daeActiveVarNameLen(mPtr, i);
      if (np == 0 || nl <= 0) continue;
      let initV: f64 = 0.0;
      for (let vi: i32 = 0; vi < b.varCount; vi += 1) {
        let dv: DaeVarRec = changetype<DaeVarRec>(dbVarPtr(bp, vi));
        if (stdSliceEq(dbStrPtr(bp, dv.nameId), dbStrLen(bp, dv.nameId), np, nl)) {
          initV = dv.startVal;
          break;
        }
      }
      store<usize>((colNames as usize) + ((colCount * sizeof(usize)) as usize), np);
      colLens[colCount] = nl;
      colVals[colCount] = initV;
      colInitVals[colCount] = initV;
      colDaeIdx[colCount] = i;
      colCount += 1;
    }
    // Also include simplified/aliased DAE variables (e.g. algebraic equations solved by daeStructuralSimplify)
    for (let vi: i32 = 0; vi < b.varCount && colCount < maxCols; vi += 1) {
      let dv: DaeVarRec = changetype<DaeVarRec>(dbVarPtr(bp, vi));
      if (dv.removed != 0) continue;
      let np: usize = dbStrPtr(bp, dv.nameId);
      let nl: i32 = dbStrLen(bp, dv.nameId);
      let dup: bool = false;
      for (let k: i32 = 0; k < colCount; k += 1) {
        if (stdSliceEq(load<usize>((colNames as usize) + ((k * sizeof(usize)) as usize)), colLens[k], np, nl)) {
          dup = true;
          break;
        }
      }
      if (dup) continue;
      let mVid: i32 = daeFindVar(mPtr, np, nl);
      let vVal: f64 = mVid >= 0 ? daeGetState(mPtr, mVid) : dv.startVal;
      store<usize>((colNames as usize) + ((colCount * sizeof(usize)) as usize), np);
      colLens[colCount] = nl;
      colVals[colCount] = vVal;
      colInitVals[colCount] = vVal;
      colDaeIdx[colCount] = -1;
      colCount += 1;
    }
  } else {
    for (let i: i32 = 0; i < tbl.symCount && colCount < maxCols; i += 1) {
      let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
      if (se.nameId < 0) continue;
      if (!kwIs(tp, se.elemKwId, "attribute" as ptr<u8>, 9) && !kwIs(tp, se.elemKwId, "feature" as ptr<u8>, 7)) continue;
      let np: usize = sysmlStrPtr(tp, se.nameId);
      let nl: i32 = sysmlStrLen(tp, se.nameId);
      let dup: bool = false;
      for (let k: i32 = 0; k < colCount; k += 1) {
        if (stdSliceEq(load<usize>((colNames as usize) + ((k * sizeof(usize)) as usize)), colLens[k], np, nl)) {
          dup = true;
          break;
        }
      }
      if (dup) continue;
      let initV: f64 = 0.0;
      let mVid: i32 = daeFindVar(mPtr, np, nl);
      if (mVid >= 0) {
        initV = daeGetState(mPtr, mVid);
      } else if (se.valCstId >= 0) {
        let veid: i32 = sysmlLowerCstExpr(ea, symArena(tp, i), se.valCstId);
        let cv: f64 = sysmlEvalExpr(ea, veid, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
        if (okBox[0] != 0) initV = cv;
      }
      store<usize>((colNames as usize) + ((colCount * sizeof(usize)) as usize), np);
      colLens[colCount] = nl;
      colVals[colCount] = initV;
      colInitVals[colCount] = initV;
      colDaeIdx[colCount] = -1;
      colCount += 1;
    }
  }

  // Emit CSV header
  stdBufStr(out, "time" as ptr<u8>);
  for (let c: i32 = 1; c < colCount; c += 1) {
    stdBufByte(out, 44);
    stdBufSlice(out, load<usize>((colNames as usize) + ((c * sizeof(usize)) as usize)), colLens[c]);
  }
  if (stateCount > 0) {
    stdBufStr(out, ",state" as ptr<u8>);
  }
  stdBufByte(out, 10);

  let actOutBuf: ptr<f64> = stdAlloc(16 * 8) as ptr<f64>;
  let curStateIdx: i32 = 0;

  // Step through [tStart .. tEnd] in dt increments
  for (let s: i32 = 0; s <= steps; s += 1) {
    let curT: f64 = tStart + (s as f64) * dt;
    if (s == steps && dur > 0.0) curT = tEnd;
    colVals[0] = curT;

    // 1. Update continuous DAE state
    if (daeOk) {
      for (let c: i32 = 1; c < colCount; c += 1) {
        let dIdx: i32 = colDaeIdx[c];
        if (dIdx >= 0) {
          colVals[c] = s == 0 ? colInitVals[c] : outStates[(s - 1) * nActive + dIdx];
        }
      }
    }

    // 2. Step discrete fUML actions and propagate outputs back into matching co-sim signals
    for (let ai: i32 = 0; ai < actCount; ai += 1) {
      let aSymId: i32 = actSymIds[ai];
      let nOut: i32 = sysmlRunActionFuml(tp, aSymId, colNames as usize, colLens as usize, colVals, colCount, actOutBuf);
      if (nOut > 0) {
        let outIdx: i32 = 0;
        for (let si: i32 = 0; si < tbl.symCount && outIdx < nOut; si += 1) {
          let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, si));
          if (ch.parentId != aSymId) continue;
          if ((ch.flags & SYF_OUT) == 0 && !kwIs(tp, ch.elemKwId, "return" as ptr<u8>, 6)) continue;
          if (ch.nameId >= 0) {
            let np: usize = sysmlStrPtr(tp, ch.nameId);
            let nl: i32 = sysmlStrLen(tp, ch.nameId);
            for (let c: i32 = 1; c < colCount; c += 1) {
              if (stdSliceEq(load<usize>((colNames as usize) + ((c * sizeof(usize)) as usize)), colLens[c], np, nl)) {
                colVals[c] = actOutBuf[outIdx];
                break;
              }
            }
          }
          outIdx += 1;
        }
      }
    }

    // 3. Evaluate discrete state machine transitions
    if (stateCount > 0 && trCount > 0) {
      for (let ti: i32 = 0; ti < trCount; ti += 1) {
        if (trSrcIdx[ti] != curStateIdx) continue;
        let geid: i32 = trGuardEid[ti];
        let fired: bool = false;
        if (geid < 0) {
          fired = true;
        } else {
          let gv: f64 = sysmlEvalExpr(ea, geid, colNames as usize, colLens, colVals, colCount, okBox);
          if (okBox[0] != 0 && gv != 0.0) fired = true;
        }
        if (fired) {
          curStateIdx = trTgtIdx[ti];
          break;
        }
      }
    }

    // 4. Emit CSV row
    pushCsvF64(out, curT);
    for (let c: i32 = 1; c < colCount; c += 1) {
      stdBufByte(out, 44);
      pushCsvF64(out, colVals[c]);
    }
    if (stateCount > 0) {
      stdBufByte(out, 44);
      stdBufI32(out, curStateIdx);
    }
    stdBufByte(out, 10);
  }

  return out;
}
