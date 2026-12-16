// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Signal Temporal Logic (STL) Trajectory Verification & Refinement Entailment Prover.
// Pure GC-free linear-memory ModelScript composing std/formal/stl.ms, std/formal/lra-simplex.ms, & cosim.ms.

import { stdAlloc, stdSliceEq } from "../../../std/alloc/arena";
import { StdBuf as Buf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufStr } from "../../../std/text/buf";
import { parseF64Slice } from "../../../std/data/csv";
import { fabs, fmax, fmin } from "../../../std/math/elementary";
import { floorF64 } from "../../../std/math/ad-dual-unboxed";
import { StlSign, StlSignal, stlAlways, stlAnd, stlClassify, stlEventually, stlGt, stlLt, stlNot, stlOr } from "../../../std/formal/stl";
import { BoundKind, LraLitId, LraSimplex, LraStatus, LraVarId } from "../../../std/formal/lra-simplex";
import { f64NegInf, f64PosInf } from "../../../std/solve/interval";
import { CST_ANON_LIST, CstNode, cstNodePtr } from "../../../dsl/linear-cst";
import {
  CST_R_BLOCK_BODY,
  CST_R_CONSTRAINT_ASSERT_STMT,
  CST_R_EXPR,
  CST_R_NAMESPACE_MEMBER,
  CST_R_STMT_END,
  CST_R_VALUE_INIT,
  sysmlGlrIsNamedRule,
} from "../glr-tables";
import {
  REL_SPECIALIZES,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlIntern,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "../indexer";
import {
  SE_BIN,
  SE_BOOL,
  SE_CALL,
  SE_IDENT,
  SE_NUM,
  SE_UNARY,
  SE_UNIT,
  SOP_AND,
  SOP_EQ,
  SOP_GE,
  SOP_GT,
  SOP_IMPLIES,
  SOP_LE,
  SOP_LT,
  SOP_NEQ,
  SOP_NOT,
  SOP_OR,
  SOP_XOR,
  SysmlExprNode,
  sysmlEvalExpr,
  sysmlExprArenaNew,
  sysmlExprPtr,
  sysmlLowerCstExpr,
} from "../expr-ir";
import { sysmlQueryResolve } from "../queries";
import { sysmlLinearizeCmp } from "./contracts";
import { sysmlStepCoSim } from "./cosim";

@inline
function emitQuote(out: usize): void {
  stdBufByte(out, 34);
}

@unsafe
function emitJsonKey(out: usize, key: ptr<u8>): void {
  emitQuote(out);
  stdBufStr(out, key);
  emitQuote(out);
  stdBufByte(out, 58);
}

@unsafe
function emitJsonStrLit(out: usize, s: ptr<u8>): void {
  emitQuote(out);
  stdBufStr(out, s);
  emitQuote(out);
}

@unsafe
function emitJsonStrSlice(out: usize, p: usize, len: i32): void {
  emitQuote(out);
  if (p != 0 && len > 0) {
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c == 34 || c == 92) {
        stdBufByte(out, 92);
        stdBufByte(out, c);
      } else if (c == 10) {
        stdBufByte(out, 92);
        stdBufByte(out, 110);
      } else if (c == 13) {
        stdBufByte(out, 92);
        stdBufByte(out, 114);
      } else if (c == 9) {
        stdBufByte(out, 92);
        stdBufByte(out, 116);
      } else if (c >= 32) {
        stdBufByte(out, c);
      }
    }
  }
  emitQuote(out);
}

@unsafe
function emitF64(out: usize, val: f64): void {
  if (val != val || val > 1.0e308 || val < -1.0e308) {
    stdBufStr(out, "0.0" as ptr<u8>);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(out, 45);
    v = -v;
  }
  if (v < 1.0e-12) {
    stdBufStr(out, "0.0" as ptr<u8>);
    return;
  }
  let rounded: f64 = v + 0.5e-6;
  let intP: i64 = floorF64(rounded) as i64;
  let fracVal: f64 = rounded - (intP as f64);
  let fScaled: i32 = floorF64(fracVal * 1000000.0) as i32;
  if (fScaled < 0) fScaled = 0;
  if (fScaled > 999999) fScaled = 999999;
  if (intP == (0 as i64)) {
    stdBufByte(out, 48);
  } else {
    let tmp: ptr<u8> = stdAlloc(24) as ptr<u8>;
    let k: i32 = 0;
    let n: i64 = intP;
    while (n > (0 as i64)) {
      tmp[k] = (48 + ((n % (10 as i64)) as i32)) as u8;
      k += 1;
      n = n / (10 as i64);
    }
    while (k > 0) {
      k -= 1;
      stdBufByte(out, tmp[k] as i32);
    }
  }
  stdBufByte(out, 46);
  let digits: ptr<i32> = stdAlloc(6 * 4) as ptr<i32>;
  let dDiv: i32 = 100000;
  let lastNz: i32 = 0;
  for (let di: i32 = 0; di < 6; di += 1) {
    let d: i32 = (fScaled / dDiv) % 10;
    digits[di] = d;
    if (d != 0) lastNz = di;
    dDiv = dDiv / 10;
  }
  for (let di: i32 = 0; di <= lastNz; di += 1) {
    stdBufByte(out, 48 + digits[di]);
  }
}

@inline
function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

@unsafe
function collectBodyExprNodes(
  cstArenaPtr: usize,
  nodeId: i32,
  outIds: ptr<i32>,
  cntPtr: ptr<i32>,
  maxOut: i32,
  depth: i32
): void {
  if (cstArenaPtr == 0 || nodeId < 0 || depth > 24 || cntPtr[0] >= maxOut) return;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, nodeId));
  let k: i32 = cn.kind;
  if (k == CST_R_EXPR) {
    outIds[cntPtr[0]] = nodeId;
    cntPtr[0] = cntPtr[0] + 1;
    return;
  }
  if (
    depth == 0 ||
    k == CST_R_BLOCK_BODY ||
    k == CST_R_NAMESPACE_MEMBER ||
    k == CST_R_STMT_END ||
    k == CST_R_VALUE_INIT ||
    k == CST_R_CONSTRAINT_ASSERT_STMT ||
    k == CST_ANON_LIST ||
    (cn.firstChild >= 0 && !sysmlGlrIsNamedRule(k))
  ) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      collectBodyExprNodes(cstArenaPtr, ch, outIds, cntPtr, maxOut, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(cstArenaPtr, ch)).nextSibling;
    }
  }
}

@unsafe
function sliceContainsLit(p: usize, len: i32, lit: ptr<u8>, litLen: i32): bool {
  if (p == 0 || litLen <= 0 || len < litLen) return false;
  for (let i: i32 = 0; i + litLen <= len; i += 1) {
    if (stdSliceEq(p + (i as usize), litLen, lit as usize, litLen)) return true;
  }
  return false;
}

@unsafe
function evalPointwiseStlRob(
  ea: usize,
  eid: i32,
  namesPtr: usize,
  lensPtr: ptr<i32>,
  valsPtr: ptr<f64>,
  varCount: i32,
  okOut: ptr<i32>
): f64 {
  if (ea == 0 || eid < 0) {
    okOut[0] = 0;
    return 0.0;
  }
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_UNIT) {
    return evalPointwiseStlRob(ea, en.left, namesPtr, lensPtr, valsPtr, varCount, okOut);
  }
  if (en.kind == SE_BOOL) {
    okOut[0] = 1;
    return en.boolVal != 0 ? 1.0 : -1.0;
  }
  if (en.kind == SE_UNARY && en.op == SOP_NOT) {
    let sub: f64 = evalPointwiseStlRob(ea, en.left, namesPtr, lensPtr, valsPtr, varCount, okOut);
    return okOut[0] != 0 ? stlNot(sub) : 0.0;
  }
  if (en.kind == SE_BIN) {
    if (en.op == SOP_AND) {
      let a: f64 = evalPointwiseStlRob(ea, en.left, namesPtr, lensPtr, valsPtr, varCount, okOut);
      if (okOut[0] == 0) return 0.0;
      let b: f64 = evalPointwiseStlRob(ea, en.right, namesPtr, lensPtr, valsPtr, varCount, okOut);
      if (okOut[0] == 0) return 0.0;
      return stlAnd(a, b);
    }
    if (en.op == SOP_OR) {
      let a: f64 = evalPointwiseStlRob(ea, en.left, namesPtr, lensPtr, valsPtr, varCount, okOut);
      if (okOut[0] == 0) return 0.0;
      let b: f64 = evalPointwiseStlRob(ea, en.right, namesPtr, lensPtr, valsPtr, varCount, okOut);
      if (okOut[0] == 0) return 0.0;
      return stlOr(a, b);
    }
    if (en.op == SOP_IMPLIES) {
      let a: f64 = evalPointwiseStlRob(ea, en.left, namesPtr, lensPtr, valsPtr, varCount, okOut);
      if (okOut[0] == 0) return 0.0;
      let b: f64 = evalPointwiseStlRob(ea, en.right, namesPtr, lensPtr, valsPtr, varCount, okOut);
      if (okOut[0] == 0) return 0.0;
      return stlOr(stlNot(a), b);
    }
    if (en.op == SOP_LE || en.op == SOP_LT || en.op == SOP_GE || en.op == SOP_GT || en.op == SOP_EQ || en.op == SOP_NEQ) {
      let lv: f64 = sysmlEvalExpr(ea, en.left, namesPtr, lensPtr, valsPtr, varCount, okOut);
      if (okOut[0] == 0) return 0.0;
      let rv: f64 = sysmlEvalExpr(ea, en.right, namesPtr, lensPtr, valsPtr, varCount, okOut);
      if (okOut[0] == 0) return 0.0;
      if (en.op == SOP_LE || en.op == SOP_LT) return stlLt(lv, rv);
      if (en.op == SOP_GE || en.op == SOP_GT) return stlGt(lv, rv);
      if (en.op == SOP_EQ) return -fabs(lv - rv);
      return fabs(lv - rv);
    }
  }
  let v: f64 = sysmlEvalExpr(ea, eid, namesPtr, lensPtr, valsPtr, varCount, okOut);
  if (okOut[0] != 0) return v != 0.0 ? 1.0 : -1.0;
  return 0.0;
}

@unsafe
function evalStlUntil(tPtr: ptr<f64>, rob1Ptr: ptr<f64>, rob2Ptr: ptr<f64>, len: i32, tStart: f64, tEnd: f64): f64 {
  if (len <= 0) return 0.0;
  let maxRob: f64 = -1e30;
  let found: bool = false;
  let prefixMin1: f64 = 1e30;
  for (let j: i32 = 0; j < len; j += 1) {
    if (rob1Ptr[j] < prefixMin1) prefixMin1 = rob1Ptr[j];
    let t: f64 = tPtr[j];
    if (t >= tStart && t <= tEnd) {
      let cand: f64 = fmin(rob2Ptr[j], prefixMin1);
      if (!found || cand > maxRob) maxRob = cand;
      found = true;
    }
  }
  return found ? maxRob : 0.0;
}

@unsafe
function exprHasStrictInequality(ea: usize, eid: i32): bool {
  if (eid < 0) return false;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_BIN && (en.op == SOP_LT || en.op == SOP_GT)) return true;
  if (en.kind == SE_BIN || en.kind == SE_UNARY) {
    return exprHasStrictInequality(ea, en.left) || exprHasStrictInequality(ea, en.right);
  }
  return false;
}

// Verify Signal Temporal Logic (G / F / U) formulas over sysmlStepCoSim trajectories.
@unsafe
export fn sysmlVerifyStl(tp: ptr<SysmlTable>, tEnd: f64, dt: f64, out: ptr<Buf>): i32 {
  let tpAddr: usize = tp as usize;
  let outAddr: usize = out as usize;
  if (tpAddr == 0 || outAddr == 0) return -1;

  let tEndEff: f64 = tEnd > 0.0 ? tEnd : 1.0;
  let dtEff: f64 = dt > 0.0 ? dt : 0.1;
  if (tEndEff / dtEff > 2000.0) {
    dtEff = tEndEff / 2000.0;
  }

  // 1. Run co-simulation and parse CSV trajectory matrix
  let csvBuf: usize = sysmlStepCoSim(tpAddr, 0.0, tEndEff, dtEff);
  let csvPtr: usize = stdBufDataPtr(csvBuf);
  let csvLen: i32 = stdBufLen(csvBuf);

  let maxCols: i32 = 128;
  let colNames: ptr<usize> = stdAlloc(maxCols * (sizeof(usize) as i32)) as ptr<usize>;
  let colLens: ptr<i32> = stdAlloc(maxCols * 4) as ptr<i32>;
  let csvCols: i32 = 0;

  let pos: i32 = 0;
  while (pos < csvLen) {
    let ch: i32 = load<u8>(csvPtr + (pos as usize)) as i32;
    if (ch == 10 || ch == 13) {
      pos += 1;
      break;
    }
    let fStart: i32 = pos;
    while (pos < csvLen) {
      let c2: i32 = load<u8>(csvPtr + (pos as usize)) as i32;
      if (c2 == 44 || c2 == 10 || c2 == 13) break;
      pos += 1;
    }
    if (csvCols < maxCols && pos > fStart) {
      store<usize>((colNames as usize) + ((csvCols * (sizeof(usize) as i32)) as usize), csvPtr + (fStart as usize));
      colLens[csvCols] = pos - fStart;
      csvCols += 1;
    }
    if (pos < csvLen && (load<u8>(csvPtr + (pos as usize)) as i32) == 44) pos += 1;
  }
  if (pos < csvLen && (load<u8>(csvPtr + (pos as usize)) as i32) == 10) pos += 1;

  // Count rows
  let maxRows: i32 = 2048;
  let rowCount: i32 = 0;
  let timesPtr: ptr<f64> = stdAlloc(maxRows * 8) as ptr<f64>;
  let dataMat: ptr<f64> = stdAlloc(maxRows * (csvCols > 0 ? csvCols : 1) * 8) as ptr<f64>;

  while (pos < csvLen && rowCount < maxRows) {
    let c0: i32 = load<u8>(csvPtr + (pos as usize)) as i32;
    if (c0 == 10 || c0 == 13) { pos += 1; continue; }
    let colIdx: i32 = 0;
    while (pos < csvLen) {
      let fStart: i32 = pos;
      while (pos < csvLen) {
        let ch: i32 = load<u8>(csvPtr + (pos as usize)) as i32;
        if (ch == 44 || ch == 10 || ch == 13) break;
        pos += 1;
      }
      if (colIdx < csvCols) {
        let v: f64 = parseF64Slice(csvPtr as ptr<u8>, fStart, pos);
        dataMat[rowCount * csvCols + colIdx] = v;
        if (colIdx == 0) timesPtr[rowCount] = v;
      }
      colIdx += 1;
      if (pos < csvLen && (load<u8>(csvPtr + (pos as usize)) as i32) == 44) {
        pos += 1;
      } else {
        break;
      }
    }
    while (pos < csvLen && ((load<u8>(csvPtr + (pos as usize)) as i32) == 10 || (load<u8>(csvPtr + (pos as usize)) as i32) == 13)) {
      pos += 1;
    }
    if (colIdx > 0) rowCount += 1;
  }

  // Fallback synthetic sample row if CSV produced no data rows
  if (rowCount == 0) {
    rowCount = 1;
    timesPtr[0] = 0.0;
    if (csvCols == 0) {
      store<usize>(colNames as usize, "time" as usize);
      colLens[0] = 4;
      csvCols = 1;
    }
    for (let c: i32 = 0; c < csvCols; c += 1) dataMat[c] = 0.0;
  }

  // Prepare per-row binding buffer including leaf aliases (e.g. `part.x` -> `x`) and scalar attribute fallback
  let bindCap: i32 = 128;
  let bindNames: ptr<usize> = stdAlloc(bindCap * (sizeof(usize) as i32)) as ptr<usize>;
  let bindLens: ptr<i32> = stdAlloc(bindCap * 4) as ptr<i32>;
  let bindCsvCol: ptr<i32> = stdAlloc(bindCap * 4) as ptr<i32>;
  let bindConstVal: ptr<f64> = stdAlloc(bindCap * 8) as ptr<f64>;
  let bindVals: ptr<f64> = stdAlloc(bindCap * 8) as ptr<f64>;
  let bindCount: i32 = 0;

  for (let c: i32 = 0; c < csvCols && bindCount < bindCap; c += 1) {
    let np: usize = load<usize>((colNames as usize) + ((c * (sizeof(usize) as i32)) as usize));
    let nl: i32 = colLens[c];
    store<usize>((bindNames as usize) + ((bindCount * (sizeof(usize) as i32)) as usize), np);
    bindLens[bindCount] = nl;
    bindCsvCol[bindCount] = c;
    bindConstVal[bindCount] = 0.0;
    bindCount += 1;
  }
  // Add leaf aliases for dotted / :: column names if not already bound
  for (let c: i32 = 1; c < csvCols && bindCount < bindCap; c += 1) {
    let np: usize = load<usize>((colNames as usize) + ((c * (sizeof(usize) as i32)) as usize));
    let nl: i32 = colLens[c];
    let leafOff: i32 = 0;
    for (let k: i32 = 0; k < nl; k += 1) {
      let ch: i32 = load<u8>(np + (k as usize)) as i32;
      if (ch == 46) leafOff = k + 1;
      else if (ch == 58 && k + 1 < nl && (load<u8>(np + ((k + 1) as usize)) as i32) == 58) leafOff = k + 2;
    }
    if (leafOff > 0 && leafOff < nl) {
      let lp: usize = np + (leafOff as usize);
      let ll: i32 = nl - leafOff;
      let dup: bool = false;
      for (let b: i32 = 0; b < bindCount; b += 1) {
        if (stdSliceEq(load<usize>((bindNames as usize) + ((b * (sizeof(usize) as i32)) as usize)), bindLens[b], lp, ll)) {
          dup = true;
          break;
        }
      }
      if (!dup) {
        store<usize>((bindNames as usize) + ((bindCount * (sizeof(usize) as i32)) as usize), lp);
        bindLens[bindCount] = ll;
        bindCsvCol[bindCount] = c;
        bindConstVal[bindCount] = 0.0;
        bindCount += 1;
      }
    }
  }

  let tbl: SysmlTable = changetype<SysmlTable>(tpAddr);
  let ea: usize = sysmlExprArenaNew(128);
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  // Add remaining evaluated attributes not in CSV
  for (let i: i32 = 0; i < tbl.symCount && bindCount < bindCap; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
    if (se.nameId < 0 || se.valCstId < 0) continue;
    if (!kwIs(tpAddr, se.elemKwId, "attribute" as ptr<u8>, 9)) continue;
    let np: usize = sysmlStrPtr(tpAddr, se.nameId);
    let nl: i32 = sysmlStrLen(tpAddr, se.nameId);
    let dup: bool = false;
    for (let b: i32 = 0; b < bindCount; b += 1) {
      if (stdSliceEq(load<usize>((bindNames as usize) + ((b * (sizeof(usize) as i32)) as usize)), bindLens[b], np, nl)) {
        dup = true;
        break;
      }
    }
    if (dup) continue;
    let veid: i32 = sysmlLowerCstExpr(ea, sysmlSymArena(tpAddr, i), se.valCstId);
    let cv: f64 = sysmlEvalExpr(ea, veid, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
    if (okBox[0] != 0) {
      store<usize>((bindNames as usize) + ((bindCount * (sizeof(usize) as i32)) as usize), np);
      bindLens[bindCount] = nl;
      bindCsvCol[bindCount] = -1;
      bindConstVal[bindCount] = cv;
      bindCount += 1;
    }
  }

  // 2. Evaluate STL formulas from requirement / constraint / require / assert declarations
  let robBuf: ptr<f64> = stdAlloc(rowCount * 8) as ptr<f64>;
  let robBuf2: ptr<f64> = stdAlloc(rowCount * 8) as ptr<f64>;
  let cstBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let cstCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  let formulaCount: i32 = 0;
  let satisfiedCount: i32 = 0;
  let minRobustness: f64 = 1e30;
  let hasMinRob: bool = false;

  stdBufByte(outAddr, 123);
  emitJsonKey(outAddr, "formulas" as ptr<u8>);
  stdBufByte(outAddr, 91);

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
    let isReq: bool = kwIs(tpAddr, se.elemKwId, "require" as ptr<u8>, 7);
    let isConstr: bool = kwIs(tpAddr, se.elemKwId, "constraint" as ptr<u8>, 10);
    let isAssert: bool = kwIs(tpAddr, se.elemKwId, "assert" as ptr<u8>, 6);
    if (!isReq && !isConstr && !isAssert) continue;

    let seArena: usize = sysmlSymArena(tpAddr, i);
    cstCntBox[0] = 0;
    collectBodyExprNodes(seArena, se.cstNodeId, cstBuf, cstCntBox, 64, 0);

    // Determine label name from symbol or parent requirement
    let labelSym: i32 = se.nameId >= 0 ? i : (se.parentId >= 0 ? se.parentId : i);
    let lSe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, labelSym));
    let isEventuallyName: bool = lSe.nameId >= 0 && (
      sliceContainsLit(sysmlStrPtr(tpAddr, lSe.nameId), sysmlStrLen(tpAddr, lSe.nameId), "eventually" as ptr<u8>, 10) ||
      sliceContainsLit(sysmlStrPtr(tpAddr, lSe.nameId), sysmlStrLen(tpAddr, lSe.nameId), "Eventually" as ptr<u8>, 10) ||
      sliceContainsLit(sysmlStrPtr(tpAddr, lSe.nameId), sysmlStrLen(tpAddr, lSe.nameId), "reach" as ptr<u8>, 5) ||
      sliceContainsLit(sysmlStrPtr(tpAddr, lSe.nameId), sysmlStrLen(tpAddr, lSe.nameId), "Reach" as ptr<u8>, 5)
    );

    for (let ei: i32 = 0; ei < cstCntBox[0]; ei += 1) {
      let eid: i32 = sysmlLowerCstExpr(ea, seArena, cstBuf[ei]);
      if (eid < 0) continue;

      let opTag: ptr<u8> = "G" as ptr<u8>;
      let mode: i32 = isEventuallyName ? 1 : 0; // 0=G, 1=F, 2=U
      let argA: i32 = eid;
      let argB: i32 = -1;

      let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
      if (en.kind == SE_CALL && en.textPtr != 0 && en.textLen > 0) {
        if (stdSliceEq(en.textPtr, en.textLen, "G" as usize, 1) || stdSliceEq(en.textPtr, en.textLen, "always" as usize, 6)) {
          mode = 0;
          opTag = "G" as ptr<u8>;
          if (en.left >= 0) argA = en.left;
        } else if (stdSliceEq(en.textPtr, en.textLen, "F" as usize, 1) || stdSliceEq(en.textPtr, en.textLen, "eventually" as usize, 10)) {
          mode = 1;
          opTag = "F" as ptr<u8>;
          if (en.left >= 0) argA = en.left;
        } else if ((stdSliceEq(en.textPtr, en.textLen, "U" as usize, 1) || stdSliceEq(en.textPtr, en.textLen, "until" as usize, 5)) && en.left >= 0 && en.right >= 0) {
          mode = 2;
          opTag = "U" as ptr<u8>;
          argA = en.left;
          argB = en.right;
        }
      } else if (mode == 1) {
        opTag = "F" as ptr<u8>;
      }

      let evalOk: bool = true;
      for (let r: i32 = 0; r < rowCount; r += 1) {
        for (let b: i32 = 0; b < bindCount; b += 1) {
          let cc: i32 = bindCsvCol[b];
          bindVals[b] = cc >= 0 ? dataMat[r * csvCols + cc] : bindConstVal[b];
        }
        let rob1: f64 = evalPointwiseStlRob(ea, argA, bindNames as usize, bindLens, bindVals, bindCount, okBox);
        if (okBox[0] == 0) { evalOk = false; break; }
        robBuf[r] = rob1;
        if (mode == 2) {
          let rob2: f64 = evalPointwiseStlRob(ea, argB, bindNames as usize, bindLens, bindVals, bindCount, okBox);
          if (okBox[0] == 0) { evalOk = false; break; }
          robBuf2[r] = rob2;
        }
      }
      if (!evalOk) continue;

      let sig: ptr<StlSignal> = StlSignal.fromBuffers(timesPtr, robBuf, rowCount);
      let rob: f64 = 0.0;
      if (mode == 0) {
        rob = sig.always(0.0, tEndEff);
      } else if (mode == 1) {
        rob = sig.eventually(0.0, tEndEff);
      } else {
        rob = evalStlUntil(timesPtr, robBuf, robBuf2, rowCount, 0.0, tEndEff);
      }

      let sign: StlSign = stlClassify(rob);
      let isStrict: bool = exprHasStrictInequality(ea, argA);
      let sat: bool = isStrict ? (sign == StlSign.Satisfied) : (sign != StlSign.Violated);

      if (formulaCount > 0) stdBufByte(outAddr, 44);
      formulaCount += 1;
      if (sat) satisfiedCount += 1;
      if (!hasMinRob || rob < minRobustness) {
        minRobustness = rob;
        hasMinRob = true;
      }

      stdBufByte(outAddr, 123);
      emitJsonKey(outAddr, "name" as ptr<u8>);
      if (lSe.nameId >= 0) {
        emitJsonStrSlice(outAddr, sysmlStrPtr(tpAddr, lSe.nameId), sysmlStrLen(tpAddr, lSe.nameId));
      } else {
        emitJsonStrLit(outAddr, "stl_formula" as ptr<u8>);
      }
      stdBufByte(outAddr, 44);
      emitJsonKey(outAddr, "op" as ptr<u8>);
      emitJsonStrLit(outAddr, opTag);
      stdBufByte(outAddr, 44);
      emitJsonKey(outAddr, "robustness" as ptr<u8>);
      emitF64(outAddr, rob);
      stdBufByte(outAddr, 44);
      emitJsonKey(outAddr, "satisfied" as ptr<u8>);
      stdBufStr(outAddr, sat ? ("true" as ptr<u8>) : ("false" as ptr<u8>));
      stdBufByte(outAddr, 125);
    }
  }

  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  let allSat: bool = formulaCount == 0 || satisfiedCount == formulaCount;
  emitJsonKey(outAddr, "minRobustness" as ptr<u8>);
  emitF64(outAddr, hasMinRob ? minRobustness : 0.0);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "satisfied" as ptr<u8>);
  stdBufStr(outAddr, allSat ? ("true" as ptr<u8>) : ("false" as ptr<u8>));
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "formulaCount" as ptr<u8>);
  stdBufI32(outAddr, formulaCount);
  stdBufByte(outAddr, 125);

  return satisfiedCount;
}

@unsafe
function collectSymContracts(
  tp: usize,
  ea: usize,
  symId: i32,
  assumeEids: ptr<i32>,
  assumeCntPtr: ptr<i32>,
  reqEids: ptr<i32>,
  reqCntPtr: ptr<i32>
): void {
  assumeCntPtr[0] = 0;
  reqCntPtr[0] = 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let cstBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let cstCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  let seArena: usize = sysmlSymArena(tp, symId);
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  cstCntBox[0] = 0;
  collectBodyExprNodes(seArena, se.cstNodeId, cstBuf, cstCntBox, 64, 0);
  for (let ei: i32 = 0; ei < cstCntBox[0]; ei += 1) {
    let eid: i32 = sysmlLowerCstExpr(ea, seArena, cstBuf[ei]);
    if (eid >= 0 && reqCntPtr[0] < 64) {
      reqEids[reqCntPtr[0]] = eid;
      reqCntPtr[0] = reqCntPtr[0] + 1;
    }
  }

  for (let j: i32 = 0; j < tbl.symCount; j += 1) {
    let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
    if (ch.parentId != symId) continue;
    let isA: bool = kwIs(tp, ch.elemKwId, "assume" as ptr<u8>, 6);
    let isR: bool = (
      kwIs(tp, ch.elemKwId, "require" as ptr<u8>, 7) ||
      kwIs(tp, ch.elemKwId, "assert" as ptr<u8>, 6) ||
      kwIs(tp, ch.elemKwId, "constraint" as ptr<u8>, 10)
    );
    if (!isA && !isR) continue;
    let chArena: usize = sysmlSymArena(tp, j);
    cstCntBox[0] = 0;
    collectBodyExprNodes(chArena, ch.cstNodeId, cstBuf, cstCntBox, 64, 0);
    for (let k: i32 = 0; k < tbl.symCount; k += 1) {
      let gch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, k));
      if (gch.parentId == j && kwIs(tp, gch.elemKwId, "constraint" as ptr<u8>, 10)) {
        collectBodyExprNodes(sysmlSymArena(tp, k), gch.cstNodeId, cstBuf, cstCntBox, 64, 0);
      }
    }
    for (let ei: i32 = 0; ei < cstCntBox[0]; ei += 1) {
      let eid: i32 = sysmlLowerCstExpr(ea, chArena, cstBuf[ei]);
      if (eid >= 0) {
        if (isA && assumeCntPtr[0] < 64) {
          assumeEids[assumeCntPtr[0]] = eid;
          assumeCntPtr[0] = assumeCntPtr[0] + 1;
        } else if (!isA && reqCntPtr[0] < 64) {
          reqEids[reqCntPtr[0]] = eid;
          reqCntPtr[0] = reqCntPtr[0] + 1;
        }
      }
    }
  }
}

@unsafe
function isLinearConjunction(
  lra: ptr<LraSimplex>,
  ea: usize,
  eid: i32,
  varNameIds: ptr<i32>,
  lraVars: ptr<LraVarId>,
  varCountPtr: ptr<i32>,
  tp: usize,
  tmpKind: ptr<i32>,
  tmpVars: ptr<LraVarId>,
  tmpCoeffs: ptr<f64>,
  tmpLen: ptr<i32>,
  tmpRhs: ptr<f64>
): bool {
  if (eid < 0) return false;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_BIN && en.op == SOP_AND) {
    return (
      isLinearConjunction(lra, ea, en.left, varNameIds, lraVars, varCountPtr, tp, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs) &&
      isLinearConjunction(lra, ea, en.right, varNameIds, lraVars, varCountPtr, tp, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs)
    );
  }
  if (en.kind == SE_BIN && (en.op == SOP_LE || en.op == SOP_LT || en.op == SOP_GE || en.op == SOP_GT || en.op == SOP_EQ)) {
    return sysmlLinearizeCmp(lra, ea, eid, varNameIds, lraVars, varCountPtr, tp, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs, false);
  }
  return false;
}

@unsafe
function collectLinearAtoms(ea: usize, eid: i32, outAtoms: ptr<i32>, cntPtr: ptr<i32>, maxOut: i32): void {
  if (eid < 0 || cntPtr[0] >= maxOut) return;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_BIN && en.op == SOP_AND) {
    collectLinearAtoms(ea, en.left, outAtoms, cntPtr, maxOut);
    collectLinearAtoms(ea, en.right, outAtoms, cntPtr, maxOut);
    return;
  }
  outAtoms[cntPtr[0]] = eid;
  cntPtr[0] = cntPtr[0] + 1;
}

@unsafe
function assertSymFixedAttrs(
  lra: ptr<LraSimplex>,
  tp: usize,
  ea: usize,
  symId: i32,
  varNameIds: ptr<i32>,
  lraVars: ptr<LraVarId>,
  varCountPtr: ptr<i32>,
  litCtr: ptr<i32>
): void {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  for (let j: i32 = 0; j < tbl.symCount; j += 1) {
    let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
    if (ch.parentId != symId || ch.nameId < 0 || ch.valCstId < 0) continue;
    if (!kwIs(tp, ch.elemKwId, "attribute" as ptr<u8>, 9)) continue;
    let veid: i32 = sysmlLowerCstExpr(ea, sysmlSymArena(tp, j), ch.valCstId);
    let val: f64 = sysmlEvalExpr(ea, veid, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
    if (okBox[0] != 0) {
      let vc: i32 = varCountPtr[0];
      let lv: LraVarId = 0 as LraVarId;
      let found: bool = false;
      for (let k: i32 = 0; k < vc; k += 1) {
        if (varNameIds[k] == ch.nameId) {
          lv = lraVars[k];
          found = true;
          break;
        }
      }
      if (!found) {
        lv = lra.newVar();
        if (vc < 64) {
          varNameIds[vc] = ch.nameId;
          lraVars[vc] = lv;
          varCountPtr[0] = vc + 1;
        }
      }
      litCtr[0] = litCtr[0] + 1;
      lra.assertVarRange(lv, val, val, false, false, litCtr[0] as LraLitId);
    }
  }
}

@unsafe
function assertRangeByKind(lra: ptr<LraSimplex>, v: LraVarId, kind: i32, boundVal: f64, litId: LraLitId): void {
  if (kind == 0) {
    lra.assertVarRange(v, f64NegInf(), boundVal, false, false, litId);
  } else if (kind == 1) {
    lra.assertVarRange(v, f64NegInf(), boundVal, false, true, litId);
  } else if (kind == 2) {
    lra.assertVarRange(v, boundVal, f64PosInf(), false, false, litId);
  } else if (kind == 3) {
    lra.assertVarRange(v, boundVal, f64PosInf(), true, false, litId);
  } else if (kind == 4) {
    lra.assertVarRange(v, boundVal, boundVal, false, false, litId);
  }
}

@unsafe
function assertLinearIntoLra(
  lra: ptr<LraSimplex>,
  varsPtr: ptr<LraVarId>,
  coeffsPtr: ptr<f64>,
  len: i32,
  kind: i32,
  rhs: f64,
  litId: LraLitId
): void {
  let uVarBase: usize = stdAlloc(32 * 4);
  let uCoeffBase: usize = stdAlloc(32 * 8);
  let uLen: i32 = 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: f64 = coeffsPtr[i];
    if (fabs(c) <= 1.0e-12) continue;
    let vi: i32 = varsPtr[i] as i32;
    let found: bool = false;
    for (let j: i32 = 0; j < uLen && j < 32; j += 1) {
      let curV: i32 = load<i32>(uVarBase + ((j * 4) as usize));
      if (curV == vi) {
        let prevC: f64 = load<f64>(uCoeffBase + ((j * 8) as usize));
        store<f64>(uCoeffBase + ((j * 8) as usize), prevC + c);
        found = true;
        break;
      }
    }
    if (!found && uLen < 32) {
      store<i32>(uVarBase + ((uLen * 4) as usize), vi);
      store<f64>(uCoeffBase + ((uLen * 8) as usize), c);
      uLen += 1;
    }
  }
  let nz: i32 = 0;
  let sIdx: i32 = 0;
  let sCoeff: f64 = 0.0;
  for (let j: i32 = 0; j < uLen && j < 32; j += 1) {
    let cj: f64 = load<f64>(uCoeffBase + ((j * 8) as usize));
    if (fabs(cj) > 1.0e-12) {
      nz += 1;
      sIdx = j;
      sCoeff = cj;
    }
  }
  if (nz == 0) {
    let ok: bool = false;
    if (kind == 0) ok = 0.0 <= rhs + 1.0e-12;
    else if (kind == 1) ok = 0.0 < rhs - 1.0e-12;
    else if (kind == 2) ok = 0.0 >= rhs - 1.0e-12;
    else if (kind == 3) ok = 0.0 > rhs + 1.0e-12;
    else if (kind == 4) ok = fabs(rhs) <= 1.0e-12;
    if (!ok) lra.hasImmediateConflict = true;
    return;
  }
  if (nz == 1) {
    let effK: i32 = kind;
    if (sCoeff < 0.0) {
      if (kind == 0) effK = 2;
      else if (kind == 2) effK = 0;
      else if (kind == 1) effK = 3;
      else if (kind == 3) effK = 1;
    }
    let sv: i32 = load<i32>(uVarBase + ((sIdx * 4) as usize));
    assertRangeByKind(lra, sv as LraVarId, effK, rhs / sCoeff, litId);
    return;
  }
  let prevVars: i32 = lra.numVars;
  lra.assertLinear(uVarBase as ptr<LraVarId>, uCoeffBase as ptr<f64>, uLen, kind as BoundKind, rhs, litId);
  if (lra.numVars > prevVars) {
    assertRangeByKind(lra, (lra.numVars - 1) as LraVarId, kind, rhs, litId);
  }
}

// Check if (antecedents1 /\ antecedents2) entails conseqAtom using LraSimplex UNSAT-of-negation.
// Returns: 1 = entailed (UNSAT), 0 = violated (SAT counterexample), -1 = unknown.
@unsafe
function checkAtomEntailed(
  tp: usize,
  ea: usize,
  subSym: i32,
  superSym: i32,
  ant1: ptr<i32>,
  ant1Cnt: i32,
  ant2: ptr<i32>,
  ant2Cnt: i32,
  conseqAtomEid: i32,
  tmpKind: ptr<i32>,
  tmpVars: ptr<LraVarId>,
  tmpCoeffs: ptr<f64>,
  tmpLen: ptr<i32>,
  tmpRhs: ptr<f64>
): i32 {
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, conseqAtomEid));
  let probes: i32 = (en.kind == SE_BIN && en.op == SOP_EQ) ? 2 : 1;

  for (let p: i32 = 0; p < probes; p += 1) {
    let lra: ptr<LraSimplex> = LraSimplex.create(64);
    let varIds: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let lraVars: ptr<LraVarId> = stdAlloc(64 * 4) as ptr<LraVarId>;
    let varCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
    varCnt[0] = 0;
    let litCtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
    litCtr[0] = 0;

    assertSymFixedAttrs(lra, tp, ea, superSym, varIds, lraVars, varCnt, litCtr);
    assertSymFixedAttrs(lra, tp, ea, subSym, varIds, lraVars, varCnt, litCtr);

    let atoms: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let aCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;

    for (let i: i32 = 0; i < ant1Cnt; i += 1) {
      aCnt[0] = 0;
      collectLinearAtoms(ea, ant1[i], atoms, aCnt, 64);
      for (let k: i32 = 0; k < aCnt[0]; k += 1) {
        if (sysmlLinearizeCmp(lra, ea, atoms[k], varIds, lraVars, varCnt, tp, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs, false)) {
          litCtr[0] = litCtr[0] + 1;
          assertLinearIntoLra(lra, tmpVars, tmpCoeffs, tmpLen[0], tmpKind[0], tmpRhs[0], litCtr[0] as LraLitId);
        }
      }
    }
    for (let i: i32 = 0; i < ant2Cnt; i += 1) {
      aCnt[0] = 0;
      collectLinearAtoms(ea, ant2[i], atoms, aCnt, 64);
      for (let k: i32 = 0; k < aCnt[0]; k += 1) {
        if (sysmlLinearizeCmp(lra, ea, atoms[k], varIds, lraVars, varCnt, tp, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs, false)) {
          litCtr[0] = litCtr[0] + 1;
          assertLinearIntoLra(lra, tmpVars, tmpCoeffs, tmpLen[0], tmpKind[0], tmpRhs[0], litCtr[0] as LraLitId);
        }
      }
    }

    if (!sysmlLinearizeCmp(lra, ea, conseqAtomEid, varIds, lraVars, varCnt, tp, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs, true)) {
      return -1;
    }
    let negKind: i32 = tmpKind[0];
    if (probes == 2 && p == 1) {
      negKind = BoundKind.Gt as i32;
    }
    litCtr[0] = litCtr[0] + 1;
    assertLinearIntoLra(lra, tmpVars, tmpCoeffs, tmpLen[0], negKind, tmpRhs[0], litCtr[0] as LraLitId);

    let st: LraStatus = lra.checkSat(256);
    if (st == LraStatus.Sat) return 0;
    if (st == LraStatus.Unknown) return -1;
  }
  return 1;
}

// Prove contract refinement across REL_SPECIALIZES edges (Sub :> Super) via LraSimplex.
@unsafe
export fn sysmlProveRefinement(tp: ptr<SysmlTable>, out: ptr<Buf>): i32 {
  let tpAddr: usize = tp as usize;
  let outAddr: usize = out as usize;
  if (tpAddr == 0 || outAddr == 0) return -1;

  let tbl: SysmlTable = changetype<SysmlTable>(tpAddr);
  let ea: usize = sysmlExprArenaNew(128);

  let subAssume: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let subAssumeCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let subReq: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let subReqCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;

  let supAssume: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let supAssumeCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let supReq: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let supReqCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;

  let tmpKind: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let tmpVars: ptr<LraVarId> = stdAlloc(32 * 4) as ptr<LraVarId>;
  let tmpCoeffs: ptr<f64> = stdAlloc(32 * 8) as ptr<f64>;
  let tmpLen: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let tmpRhs: ptr<f64> = stdAlloc(8) as ptr<f64>;

  let probeLra: ptr<LraSimplex> = LraSimplex.create(32);
  let probeVarIds: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let probeLraVars: ptr<LraVarId> = stdAlloc(64 * 4) as ptr<LraVarId>;
  let probeVarCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;

  let refinedCount: i32 = 0;
  let violatedCount: i32 = 0;
  let checkCount: i32 = 0;

  stdBufByte(outAddr, 123);
  emitJsonKey(outAddr, "checks" as ptr<u8>);
  stdBufByte(outAddr, 91);

  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tpAddr, ri));
    if (r.kind != REL_SPECIALIZES || r.ownerSymId < 0 || r.tgtNameId < 0) continue;
    let subSym: i32 = r.ownerSymId;
    let subSe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, subSym));
    let superSym: i32 = sysmlQueryResolve(tpAddr, subSe.parentId, r.tgtNameId);
    if (superSym < 0 || superSym == subSym) continue;
    let supSe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, superSym));

    collectSymContracts(tpAddr, ea, subSym, subAssume, subAssumeCnt, subReq, subReqCnt);
    collectSymContracts(tpAddr, ea, superSym, supAssume, supAssumeCnt, supReq, supReqCnt);

    if (subAssumeCnt[0] + subReqCnt[0] == 0 || supAssumeCnt[0] + supReqCnt[0] == 0) continue;

    probeLra.reset();
    probeVarCnt[0] = 0;
    let allLin: bool = true;
    for (let k: i32 = 0; k < subAssumeCnt[0] && allLin; k += 1) {
      if (!isLinearConjunction(probeLra, ea, subAssume[k], probeVarIds, probeLraVars, probeVarCnt, tpAddr, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs)) allLin = false;
    }
    for (let k: i32 = 0; k < subReqCnt[0] && allLin; k += 1) {
      if (!isLinearConjunction(probeLra, ea, subReq[k], probeVarIds, probeLraVars, probeVarCnt, tpAddr, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs)) allLin = false;
    }
    for (let k: i32 = 0; k < supAssumeCnt[0] && allLin; k += 1) {
      if (!isLinearConjunction(probeLra, ea, supAssume[k], probeVarIds, probeLraVars, probeVarCnt, tpAddr, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs)) allLin = false;
    }
    for (let k: i32 = 0; k < supReqCnt[0] && allLin; k += 1) {
      if (!isLinearConjunction(probeLra, ea, supReq[k], probeVarIds, probeLraVars, probeVarCnt, tpAddr, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs)) allLin = false;
    }

    let verdictStr: ptr<u8> = "UNKNOWN" as ptr<u8>;
    let reasonStr: ptr<u8> = "Non-linear constraint cannot be checked by LRA simplex." as ptr<u8>;

    if (allLin) {
      let atoms: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
      let aCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
      let status: i32 = 1; // 1=REFINES, 0=VIOLATES, -1=UNKNOWN

      // Check 1: Super.assume => Sub.assume
      for (let k: i32 = 0; k < subAssumeCnt[0] && status == 1; k += 1) {
        aCnt[0] = 0;
        collectLinearAtoms(ea, subAssume[k], atoms, aCnt, 64);
        for (let ai: i32 = 0; ai < aCnt[0] && status == 1; ai += 1) {
          let r1: i32 = checkAtomEntailed(tpAddr, ea, subSym, superSym, supAssume, supAssumeCnt[0], 0 as ptr<i32>, 0, atoms[ai], tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs);
          if (r1 == 0) {
            status = 0;
            reasonStr = "Sub assumption is stronger than Super assumption (Super.assume does not entail Sub.assume)." as ptr<u8>;
          } else if (r1 < 0) {
            status = -1;
            reasonStr = "LRA simplex pivot limit reached checking assumption weakening." as ptr<u8>;
          }
        }
      }

      // Check 2: (Super.assume && Sub.require) => Super.require
      for (let k: i32 = 0; k < supReqCnt[0] && status == 1; k += 1) {
        aCnt[0] = 0;
        collectLinearAtoms(ea, supReq[k], atoms, aCnt, 64);
        for (let ai: i32 = 0; ai < aCnt[0] && status == 1; ai += 1) {
          let r2: i32 = checkAtomEntailed(tpAddr, ea, subSym, superSym, supAssume, supAssumeCnt[0], subReq, subReqCnt[0], atoms[ai], tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs);
          if (r2 == 0) {
            status = 0;
            reasonStr = "Sub requirement does not entail Super requirement under Super assumption." as ptr<u8>;
          } else if (r2 < 0) {
            status = -1;
            reasonStr = "LRA simplex pivot limit reached checking requirement strengthening." as ptr<u8>;
          }
        }
      }

      if (status == 1) {
        verdictStr = "REFINES" as ptr<u8>;
        reasonStr = "Super.assume => Sub.assume and (Super.assume && Sub.require) => Super.require proved via LRA UNSAT." as ptr<u8>;
        refinedCount += 1;
      } else if (status == 0) {
        verdictStr = "VIOLATES" as ptr<u8>;
        violatedCount += 1;
      } else {
        verdictStr = "UNKNOWN" as ptr<u8>;
      }
    }

    if (checkCount > 0) stdBufByte(outAddr, 44);
    checkCount += 1;

    stdBufByte(outAddr, 123);
    emitJsonKey(outAddr, "sub" as ptr<u8>);
    let subId: i32 = subSe.qNameId >= 0 ? subSe.qNameId : subSe.nameId;
    if (subId >= 0) emitJsonStrSlice(outAddr, sysmlStrPtr(tpAddr, subId), sysmlStrLen(tpAddr, subId));
    else emitJsonStrLit(outAddr, "<sub >" as ptr<u8>);
    stdBufByte(outAddr, 44);
    emitJsonKey(outAddr, "super" as ptr<u8>);
    let supId: i32 = supSe.qNameId >= 0 ? supSe.qNameId : supSe.nameId;
    if (supId >= 0) emitJsonStrSlice(outAddr, sysmlStrPtr(tpAddr, supId), sysmlStrLen(tpAddr, supId));
    else emitJsonStrLit(outAddr, "<super>" as ptr<u8>);
    stdBufByte(outAddr, 44);
    emitJsonKey(outAddr, "verdict" as ptr<u8>);
    emitJsonStrLit(outAddr, verdictStr);
    stdBufByte(outAddr, 44);
    emitJsonKey(outAddr, "reason" as ptr<u8>);
    emitJsonStrLit(outAddr, reasonStr);
    stdBufByte(outAddr, 125);
  }

  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "refinedCount" as ptr<u8>);
  stdBufI32(outAddr, refinedCount);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "violatedCount" as ptr<u8>);
  stdBufI32(outAddr, violatedCount);
  stdBufByte(outAddr, 125);

  return refinedCount;
}
