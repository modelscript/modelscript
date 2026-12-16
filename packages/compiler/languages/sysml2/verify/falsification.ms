// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Boundary Test Synthesizer, Requirement Falsifier (diag 5020), & Deletion-Based MUS UNSAT Core Extractor.
// Pure GC-free linear-memory ModelScript.

import { stdAlloc, stdSliceEq } from "../../../std/alloc/arena";
import { diagBufEmit, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../../std/text/buf";
import { fabs } from "../../../std/math/elementary";
import { floorF64 } from "../../../std/math/ad-dual-unboxed";
import { f64NegInf, f64PosInf, Interval } from "../../../std/solve/interval";
import { BoundKind, LraLitId, LraSimplex, LraStatus, LraVarId } from "../../../std/formal/lra-simplex";
import { CST_ANON_LIST, CstNode, cstNodePtr } from "../../../dsl/linear-cst";
import {
  CST_R_BLOCK_BODY,
  CST_R_CONSTRAINT_ASSERT_STMT,
  CST_R_EXPR,
  CST_R_NAMESPACE_MEMBER,
  CST_R_STMT_END,
  CST_R_VALUE_INIT,
} from "../glr-tables";
import {
  REL_TRANSITIONS,
  SYF_READONLY,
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
  SOP_OR,
  SOP_RANGE,
  SOP_XOR,
  SysmlExprNode,
  sysmlEvalExpr,
  sysmlExprArenaNew,
  sysmlExprPtr,
  sysmlLowerCstExpr,
} from "../expr-ir";
import { sysmlLinearizeCmp } from "./contracts";
import { sysmlRunDseSweep } from "./hybrid";

function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

function symArena(tp: usize, symId: i32): usize {
  let a: usize = symId >= 0 ? sysmlSymArena(tp, symId) : 0;
  return a != 0 ? a : changetype<SysmlTable>(tp).arenaPtr;
}

struct VarDomain {
  nameId: i32;
  hasInit: i32;
  initVal: f64;
  isReadonly: i32;
  hasMult: i32;
  multLow: i32;
  multHigh: i32;
  hasRange: i32;
  rangeLo: f64;
  rangeHi: f64;
  hasLo: i32;
  loBound: f64;
  loStrict: i32;
  hasHi: i32;
  hiBound: f64;
  hiStrict: i32;
  hasAssumeLo: i32;
  assumeLo: f64;
  hasAssumeHi: i32;
  assumeHi: f64;
  hasCmp: i32;
  minCmp: f64;
  maxCmp: f64;
  lastCmp: f64;
  outLow: f64;
  outMid: f64;
  outHigh: f64;
  outAtBound: f64;
}

@unsafe
function collectExprNodes(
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
  if (k == CST_R_NAMESPACE_MEMBER) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      let chn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, ch));
      if (chn.kind == CST_R_EXPR) {
        outIds[cntPtr[0]] = ch;
        cntPtr[0] = cntPtr[0] + 1;
        return;
      }
      ch = chn.nextSibling;
    }
    return;
  }
  if (
    depth == 0 ||
    k == CST_R_BLOCK_BODY ||
    k == CST_R_STMT_END ||
    k == CST_R_VALUE_INIT ||
    k == CST_R_CONSTRAINT_ASSERT_STMT ||
    k == CST_ANON_LIST
  ) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      collectExprNodes(cstArenaPtr, ch, outIds, cntPtr, maxOut, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(cstArenaPtr, ch)).nextSibling;
    }
  }
}

function getOrAddDomain(tp: usize, domsPtr: ptr<VarDomain>, domCntPtr: ptr<i32>, maxDoms: i32, nameId: i32): i32 {
  if (nameId < 0) return -1;
  let n: i32 = domCntPtr[0];
  for (let i: i32 = 0; i < n; i += 1) {
    let d: VarDomain = changetype<VarDomain>((domsPtr as usize) + ((i * sizeof(VarDomain)) as usize));
    if (d.nameId == nameId) return i;
  }
  if (n >= maxDoms) return -1;
  let d: VarDomain = changetype<VarDomain>((domsPtr as usize) + ((n * sizeof(VarDomain)) as usize));
  d.nameId = nameId;
  d.hasInit = 0;
  d.initVal = 0.0;
  d.isReadonly = 0;
  d.hasMult = 0;
  d.multLow = 1;
  d.multHigh = 1;
  d.hasRange = 0;
  d.rangeLo = 0.0;
  d.rangeHi = 0.0;
  d.hasLo = 0;
  d.loBound = 0.0;
  d.loStrict = 0;
  d.hasHi = 0;
  d.hiBound = 0.0;
  d.hiStrict = 0;
  d.hasAssumeLo = 0;
  d.assumeLo = 0.0;
  d.hasAssumeHi = 0;
  d.assumeHi = 0.0;
  d.hasCmp = 0;
  d.minCmp = 0.0;
  d.maxCmp = 0.0;
  d.lastCmp = 0.0;
  d.outLow = 0.0;
  d.outMid = 0.0;
  d.outHigh = 0.0;
  d.outAtBound = 0.0;
  domCntPtr[0] = n + 1;
  return n;
}

function recordCmpBound(
  tp: usize,
  domsPtr: ptr<VarDomain>,
  domCntPtr: ptr<i32>,
  maxDoms: i32,
  nameId: i32,
  op: i32,
  c: f64,
  isAssume: bool
): void {
  let idx: i32 = getOrAddDomain(tp, domsPtr, domCntPtr, maxDoms, nameId);
  if (idx < 0) return;
  let d: VarDomain = changetype<VarDomain>((domsPtr as usize) + ((idx * sizeof(VarDomain)) as usize));
  if (d.hasCmp == 0) {
    d.hasCmp = 1;
    d.minCmp = c;
    d.maxCmp = c;
  } else {
    if (c < d.minCmp) d.minCmp = c;
    if (c > d.maxCmp) d.maxCmp = c;
  }
  d.lastCmp = c;

  if (op == SOP_LT || op == SOP_LE) {
    if (d.hasHi == 0 || c < d.hiBound) {
      d.hasHi = 1;
      d.hiBound = c;
      d.hiStrict = op == SOP_LT ? 1 : 0;
    }
    if (isAssume && (d.hasAssumeHi == 0 || c < d.assumeHi)) {
      d.hasAssumeHi = 1;
      d.assumeHi = c;
    }
  } else if (op == SOP_GT || op == SOP_GE) {
    if (d.hasLo == 0 || c > d.loBound) {
      d.hasLo = 1;
      d.loBound = c;
      d.loStrict = op == SOP_GT ? 1 : 0;
    }
    if (isAssume && (d.hasAssumeLo == 0 || c > d.assumeLo)) {
      d.hasAssumeLo = 1;
      d.assumeLo = c;
    }
  }
}

function flipCmpOp(op: i32): i32 {
  if (op == SOP_LT) return SOP_GT;
  if (op == SOP_LE) return SOP_GE;
  if (op == SOP_GT) return SOP_LT;
  if (op == SOP_GE) return SOP_LE;
  return op;
}

function scanExprForBounds(
  tp: usize,
  ea: usize,
  exprId: i32,
  domsPtr: ptr<VarDomain>,
  domCntPtr: ptr<i32>,
  maxDoms: i32,
  isAssume: bool,
  depth: i32
): void {
  if (ea == 0 || exprId < 0 || depth > 32) return;
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, exprId));
  if (n.kind == SE_UNIT || n.kind == SE_UNARY) {
    scanExprForBounds(tp, ea, n.left, domsPtr, domCntPtr, maxDoms, isAssume, depth + 1);
    return;
  }
  if (n.kind != SE_BIN) return;
  if (n.op == SOP_AND || n.op == SOP_OR || n.op == SOP_XOR || n.op == SOP_IMPLIES) {
    scanExprForBounds(tp, ea, n.left, domsPtr, domCntPtr, maxDoms, isAssume, depth + 1);
    scanExprForBounds(tp, ea, n.right, domsPtr, domCntPtr, maxDoms, isAssume, depth + 1);
    return;
  }
  if (n.op == SOP_LT || n.op == SOP_LE || n.op == SOP_GT || n.op == SOP_GE || n.op == SOP_EQ || n.op == SOP_NEQ) {
    let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
    let ln: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, n.left));
    let rn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, n.right));
    if (ln.kind == SE_IDENT) {
      let rc: f64 = sysmlEvalExpr(ea, n.right, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
      if (okBox[0] != 0) {
        let nid: i32 = sysmlIntern(tp, ln.textPtr, ln.textLen);
        recordCmpBound(tp, domsPtr, domCntPtr, maxDoms, nid, n.op, rc, isAssume);
      }
    } else if (rn.kind == SE_IDENT) {
      let lc: f64 = sysmlEvalExpr(ea, n.left, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
      if (okBox[0] != 0) {
        let nid: i32 = sysmlIntern(tp, rn.textPtr, rn.textLen);
        recordCmpBound(tp, domsPtr, domCntPtr, maxDoms, nid, flipCmpOp(n.op), lc, isAssume);
      }
    }
  }
}

function finalizeDomainBounds(d: VarDomain): void {
  let iv: Interval = Interval.entire();
  let atB: f64 = 0.0;
  if (d.hasRange != 0) {
    let lo: f64 = d.rangeLo <= d.rangeHi ? d.rangeLo : d.rangeHi;
    let hi: f64 = d.rangeLo <= d.rangeHi ? d.rangeHi : d.rangeLo;
    iv = Interval.fromBounds(lo, hi);
    atB = lo;
  } else if (d.hasLo != 0 && d.hasHi != 0 && d.loBound <= d.hiBound) {
    iv = Interval.fromBounds(d.loBound, d.hiBound);
    atB = d.hiBound;
  } else if (d.hasHi != 0) {
    let hi: f64 = d.hiBound;
    let lo: f64 = d.hasInit != 0 && d.initVal < hi ? d.initVal : (hi > 0.0 ? 0.0 : hi - 10.0);
    iv = Interval.fromBounds(lo, hi);
    atB = hi;
  } else if (d.hasLo != 0) {
    let lo: f64 = d.loBound;
    let hi: f64 = d.hasInit != 0 && d.initVal > lo ? d.initVal : (lo >= 0.0 ? lo + 10.0 : 0.0);
    iv = Interval.fromBounds(lo, hi);
    atB = lo;
  } else if (d.hasCmp != 0) {
    iv = Interval.fromBounds(d.minCmp, d.maxCmp);
    atB = d.lastCmp;
  } else if (d.hasMult != 0) {
    let ml: f64 = d.multLow as f64;
    let mh: f64 = d.multHigh >= 0 ? (d.multHigh as f64) : (ml + 10.0);
    iv = ml <= mh ? Interval.fromBounds(ml, mh) : Interval.fromBounds(mh, ml);
    atB = ml;
  } else {
    let v0: f64 = d.hasInit != 0 ? d.initVal : 0.0;
    let delta: f64 = fabs(v0) > 1.0 ? fabs(v0) * 0.5 : 1.0;
    iv = Interval.fromBounds(v0 - delta, v0 + delta);
    atB = v0 + delta;
  }
  d.outLow = iv.lo;
  d.outMid = iv.mid();
  d.outHigh = iv.hi;
  d.outAtBound = atB;
}

function collectModelDomains(tp: usize, ea: usize, domsPtr: ptr<VarDomain>, maxDoms: i32): i32 {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let domCntPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  domCntPtr[0] = 0;
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.nameId < 0) continue;
    let isAttr: bool = kwIs(tp, se.elemKwId, "attribute" as ptr<u8>, 9) || kwIs(tp, se.elemKwId, "feature" as ptr<u8>, 7);
    if (!isAttr && se.hasMult == 0) continue;
    if (!isAttr && se.valCstId < 0) {
      // Only include non-attribute symbols if they explicitly carry multiplicity bounds
      let idxM: i32 = getOrAddDomain(tp, domsPtr, domCntPtr, maxDoms, se.nameId);
      if (idxM >= 0) {
        let dm: VarDomain = changetype<VarDomain>((domsPtr as usize) + ((idxM * sizeof(VarDomain)) as usize));
        dm.hasMult = 1;
        dm.multLow = se.multLow;
        dm.multHigh = se.multHigh;
      }
      continue;
    }
    let idx: i32 = getOrAddDomain(tp, domsPtr, domCntPtr, maxDoms, se.nameId);
    if (idx < 0) continue;
    let d: VarDomain = changetype<VarDomain>((domsPtr as usize) + ((idx * sizeof(VarDomain)) as usize));
    if ((se.flags & SYF_READONLY) != 0) d.isReadonly = 1;
    if (se.hasMult != 0) {
      d.hasMult = 1;
      d.multLow = se.multLow;
      d.multHigh = se.multHigh;
    }
    if (se.valCstId >= 0) {
      let veid: i32 = sysmlLowerCstExpr(ea, symArena(tp, i), se.valCstId);
      if (veid >= 0) {
        let vn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, veid));
        if (vn.kind == SE_BIN && vn.op == SOP_RANGE) {
          let loV: f64 = sysmlEvalExpr(ea, vn.left, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
          let okL: i32 = okBox[0];
          let hiV: f64 = sysmlEvalExpr(ea, vn.right, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
          if (okL != 0 && okBox[0] != 0) {
            d.hasRange = 1;
            d.rangeLo = loV;
            d.rangeHi = hiV;
            d.hasInit = 1;
            d.initVal = 0.5 * (loV + hiV);
          }
        } else {
          let v: f64 = sysmlEvalExpr(ea, veid, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
          if (okBox[0] != 0) {
            d.hasInit = 1;
            d.initVal = v;
          }
        }
      }
    }
  }

  let exprBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let exprCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    let isAssume: bool = kwIs(tp, se.elemKwId, "assume" as ptr<u8>, 6);
    let isCst: bool =
      isAssume ||
      kwIs(tp, se.elemKwId, "require" as ptr<u8>, 7) ||
      kwIs(tp, se.elemKwId, "assert" as ptr<u8>, 6) ||
      kwIs(tp, se.elemKwId, "constraint" as ptr<u8>, 10);
    if (!isCst) continue;
    let aPtr: usize = symArena(tp, i);
    exprCntBox[0] = 0;
    collectExprNodes(aPtr, se.cstNodeId, exprBuf, exprCntBox, 64, 0);
    if (exprCntBox[0] == 0 && se.valCstId >= 0) {
      exprBuf[0] = se.valCstId;
      exprCntBox[0] = 1;
    }
    for (let j: i32 = 0; j < exprCntBox[0]; j += 1) {
      let eid: i32 = sysmlLowerCstExpr(ea, aPtr, exprBuf[j]);
      if (eid >= 0) {
        scanExprForBounds(tp, ea, eid, domsPtr, domCntPtr, maxDoms, isAssume, 0);
      }
    }
  }

  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.kind != REL_TRANSITIONS || r.guardCstId < 0) continue;
    let geid: i32 = sysmlLowerCstExpr(ea, symArena(tp, r.ownerSymId), r.guardCstId);
    if (geid >= 0) {
      scanExprForBounds(tp, ea, geid, domsPtr, domCntPtr, maxDoms, false, 0);
    }
  }

  let cnt: i32 = domCntPtr[0];
  for (let i: i32 = 0; i < cnt; i += 1) {
    let d: VarDomain = changetype<VarDomain>((domsPtr as usize) + ((i * sizeof(VarDomain)) as usize));
    finalizeDomainBounds(d);
  }
  return cnt;
}

function pushJsonStr(buf: usize, p: usize, len: i32): void {
  stdBufByte(buf, 34);
  if (p != 0 && len > 0) {
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c == 34 || c == 92) {
        stdBufByte(buf, 92);
        stdBufByte(buf, c);
      } else if (c == 10) {
        stdBufByte(buf, 92);
        stdBufByte(buf, 110);
      } else if (c == 13) {
        stdBufByte(buf, 92);
        stdBufByte(buf, 114);
      } else if (c == 9) {
        stdBufByte(buf, 92);
        stdBufByte(buf, 116);
      } else if (c >= 32) {
        stdBufByte(buf, c);
      }
    }
  }
  stdBufByte(buf, 34);
}

function pushJsonF64(buf: usize, val: f64): void {
  if (val != val || val > 1.0e308 || val < -1.0e308) {
    stdBufStr(buf, "0.0" as ptr<u8>);
    return;
  }
  if (val == 0.0) {
    stdBufStr(buf, "0.0" as ptr<u8>);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(buf, 45);
    v = -v;
  }
  let av: f64 = fabs(v);
  if (av >= 1.0e9 || (av > 0.0 && av < 1.0e-5)) {
    let exp: i32 = 0;
    let m: f64 = av;
    while (m >= 10.0 && exp < 308) {
      m *= 0.1;
      exp += 1;
    }
    while (m < 1.0 && exp > -308) {
      m *= 10.0;
      exp -= 1;
    }
    let r: i32 = floorF64(m * 1000000.0 + 0.5) as i32;
    stdBufI32(buf, r / 1000000);
    stdBufByte(buf, 46);
    let frac: i32 = r % 1000000;
    if (frac == 0) {
      stdBufByte(buf, 48);
    } else {
      let div: i32 = 100000;
      while (div >= 1) {
        stdBufByte(buf, 48 + ((frac / div) % 10));
        if (frac % div == 0) break;
        div /= 10;
      }
    }
    stdBufByte(buf, 101);
    stdBufI32(buf, exp);
    return;
  }
  let rVal: f64 = v + 0.5e-6;
  let intPart: i64 = floorF64(rVal) as i64;
  let fracVal: f64 = rVal - (intPart as f64);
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
  let scaled: i32 = (fracVal * 1000000.0) as i32;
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

function emitJsonKey(buf: usize, key: ptr<u8>): void {
  stdBufByte(buf, 34); // '"'
  stdBufStr(buf, key);
  stdBufByte(buf, 34); // '"'
  stdBufByte(buf, 58); // ':'
}

function emitUnsatEmpty(buf: usize): void {
  stdBufByte(buf, 123);
  emitJsonKey(buf, "unsat" as ptr<u8>);
  stdBufStr(buf, "false," as ptr<u8>);
  emitJsonKey(buf, "core" as ptr<u8>);
  stdBufStr(buf, "[]" as ptr<u8>);
  stdBufByte(buf, 125);
}

// Synthesize JSON boundary test vectors {var, low, mid, high, atBound}
export fn sysmlSynthesizeBoundaryTests(tp: usize): usize {
  let out: usize = stdBufNew(1024);
  stdBufByte(out, 91); // '['
  if (tp == 0) {
    stdBufByte(out, 93);
    return out;
  }

  let ea: usize = sysmlExprArenaNew(128);
  let maxDoms: i32 = 128;
  let domsPtr: ptr<VarDomain> = stdAlloc(maxDoms * sizeof(VarDomain)) as ptr<VarDomain>;
  let cnt: i32 = collectModelDomains(tp, ea, domsPtr, maxDoms);

  for (let i: i32 = 0; i < cnt; i += 1) {
    let d: VarDomain = changetype<VarDomain>((domsPtr as usize) + ((i * sizeof(VarDomain)) as usize));
    if (i > 0) stdBufByte(out, 44);
    stdBufByte(out, 123);
    emitJsonKey(out, "var" as ptr<u8>);
    pushJsonStr(out, sysmlStrPtr(tp, d.nameId), sysmlStrLen(tp, d.nameId));
    stdBufByte(out, 44);
    emitJsonKey(out, "low" as ptr<u8>);
    pushJsonF64(out, d.outLow);
    stdBufByte(out, 44);
    emitJsonKey(out, "mid" as ptr<u8>);
    pushJsonF64(out, d.outMid);
    stdBufByte(out, 44);
    emitJsonKey(out, "high" as ptr<u8>);
    pushJsonF64(out, d.outHigh);
    stdBufByte(out, 44);
    emitJsonKey(out, "atBound" as ptr<u8>);
    pushJsonF64(out, d.outAtBound);
    stdBufByte(out, 125);
  }
  stdBufByte(out, 93); // ']'
  return out;
}

function collectExprVarRefs(
  tp: usize,
  ea: usize,
  exprId: i32,
  outNameIds: ptr<i32>,
  cntPtr: ptr<i32>,
  maxVars: i32,
  depth: i32
): void {
  if (ea == 0 || exprId < 0 || depth > 32 || cntPtr[0] >= maxVars) return;
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, exprId));
  if (n.kind == SE_IDENT) {
    let nid: i32 = sysmlIntern(tp, n.textPtr, n.textLen);
    if (nid >= 0) {
      for (let i: i32 = 0; i < cntPtr[0]; i += 1) {
        if (outNameIds[i] == nid) return;
      }
      outNameIds[cntPtr[0]] = nid;
      cntPtr[0] = cntPtr[0] + 1;
    }
    return;
  }
  if (n.left >= 0) collectExprVarRefs(tp, ea, n.left, outNameIds, cntPtr, maxVars, depth + 1);
  if (n.right >= 0) collectExprVarRefs(tp, ea, n.right, outNameIds, cntPtr, maxVars, depth + 1);
  if (n.extra >= 0) collectExprVarRefs(tp, ea, n.extra, outNameIds, cntPtr, maxVars, depth + 1);
}

// Falsify requirement/constraint expressions across boundary + sampled parameter points (diag 5020)
export fn sysmlFalsifyRequirements(tp: usize, diagBufPtr: usize): i32 {
  if (tp == 0) return 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let ea: usize = sysmlExprArenaNew(128);
  let maxDoms: i32 = 128;
  let domsPtr: ptr<VarDomain> = stdAlloc(maxDoms * sizeof(VarDomain)) as ptr<VarDomain>;
  let domCount: i32 = collectModelDomains(tp, ea, domsPtr, maxDoms);
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  // Collect assumption expressions per parent scope so candidate points respect `assume` contracts
  let maxAssumes: i32 = 64;
  let assumeParents: ptr<i32> = stdAlloc(maxAssumes * 4) as ptr<i32>;
  let assumeEids: ptr<i32> = stdAlloc(maxAssumes * 4) as ptr<i32>;
  let assumeCount: i32 = 0;

  let exprBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let exprCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (!kwIs(tp, se.elemKwId, "assume" as ptr<u8>, 6)) continue;
    let aPtr: usize = symArena(tp, i);
    exprCntBox[0] = 0;
    collectExprNodes(aPtr, se.cstNodeId, exprBuf, exprCntBox, 64, 0);
    if (exprCntBox[0] == 0 && se.valCstId >= 0) {
      exprBuf[0] = se.valCstId;
      exprCntBox[0] = 1;
    }
    for (let j: i32 = 0; j < exprCntBox[0] && assumeCount < maxAssumes; j += 1) {
      let eid: i32 = sysmlLowerCstExpr(ea, aPtr, exprBuf[j]);
      if (eid >= 0) {
        assumeParents[assumeCount] = se.parentId;
        assumeEids[assumeCount] = eid;
        assumeCount += 1;
      }
    }
  }

  let bindNames: ptr<usize> = stdAlloc(maxDoms * sizeof(usize)) as ptr<usize>;
  let bindLens: ptr<i32> = stdAlloc(maxDoms * 4) as ptr<i32>;
  let bindVals: ptr<f64> = stdAlloc(maxDoms * 8) as ptr<f64>;
  let varLo: ptr<f64> = stdAlloc(maxDoms * 8) as ptr<f64>;
  let varHi: ptr<f64> = stdAlloc(maxDoms * 8) as ptr<f64>;
  let varInit: ptr<f64> = stdAlloc(maxDoms * 8) as ptr<f64>;
  let varAtB: ptr<f64> = stdAlloc(maxDoms * 8) as ptr<f64>;

  for (let i: i32 = 0; i < domCount; i += 1) {
    let d: VarDomain = changetype<VarDomain>((domsPtr as usize) + ((i * sizeof(VarDomain)) as usize));
    store<usize>((bindNames as usize) + ((i * sizeof(usize)) as usize), sysmlStrPtr(tp, d.nameId));
    bindLens[i] = sysmlStrLen(tp, d.nameId);
    let lo: f64 = d.outLow;
    let hi: f64 = d.outHigh;
    if (d.isReadonly != 0 && d.hasInit != 0) {
      lo = d.initVal;
      hi = d.initVal;
    } else if (d.hasInit == 0 && d.hasRange == 0 && d.hasMult == 0) {
      // Uninitialized free variable: allow probing slightly beyond comparison boundary when unconstrained by assume
      if (d.hasAssumeLo == 0) lo = lo - (fabs(lo) > 1.0 ? fabs(lo) * 0.25 : 1.0);
      if (d.hasAssumeHi == 0) hi = hi + (fabs(hi) > 1.0 ? fabs(hi) * 0.25 : 1.0);
    }
    if (d.hasAssumeLo != 0 && lo < d.assumeLo) lo = d.assumeLo;
    if (d.hasAssumeHi != 0 && hi > d.assumeHi) hi = d.assumeHi;
    if (lo > hi) {
      let tmp: f64 = lo;
      lo = hi;
      hi = tmp;
    }
    varLo[i] = lo;
    varHi[i] = hi;
    varInit[i] = d.hasInit != 0 ? d.initVal : 0.5 * (lo + hi);
    varAtB[i] = d.outAtBound;
  }

  let refIds: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
  let refCntPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let refDomIdx: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;

  let falsifiedCount: i32 = 0;
  let sampleBudget: i32 = 32;
  let rngState: i32 = 135792468;

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    let isReqOrCst: bool =
      kwIs(tp, se.elemKwId, "require" as ptr<u8>, 7) ||
      kwIs(tp, se.elemKwId, "constraint" as ptr<u8>, 10) ||
      kwIs(tp, se.elemKwId, "assert" as ptr<u8>, 6);
    if (!isReqOrCst) continue;

    let aPtr: usize = symArena(tp, i);
    exprCntBox[0] = 0;
    collectExprNodes(aPtr, se.cstNodeId, exprBuf, exprCntBox, 64, 0);
    if (exprCntBox[0] == 0 && se.valCstId >= 0) {
      exprBuf[0] = se.valCstId;
      exprCntBox[0] = 1;
    }

    for (let j: i32 = 0; j < exprCntBox[0]; j += 1) {
      let cNodeId: i32 = exprBuf[j];
      let cn: CstNode = changetype<CstNode>(cstNodePtr(aPtr, cNodeId));
      let eid: i32 = sysmlLowerCstExpr(ea, aPtr, cNodeId);
      if (eid < 0) continue;

      refCntPtr[0] = 0;
      collectExprVarRefs(tp, ea, eid, refIds, refCntPtr, 32, 0);
      let refCnt: i32 = refCntPtr[0];
      let matchedRefs: i32 = 0;
      for (let r: i32 = 0; r < refCnt; r += 1) {
        let di: i32 = -1;
        for (let k: i32 = 0; k < domCount; k += 1) {
          let dk: VarDomain = changetype<VarDomain>((domsPtr as usize) + ((k * sizeof(VarDomain)) as usize));
          if (dk.nameId == refIds[r]) {
            di = k;
            break;
          }
        }
        if (di >= 0) {
          refDomIdx[matchedRefs] = di;
          matchedRefs += 1;
        }
      }

      // Optional fast DSE check for single free variable
      if (matchedRefs == 1) {
        let di0: i32 = refDomIdx[0];
        let bestBox: ptr<f64> = stdAlloc(8) as ptr<f64>;
        let _dseOk: i32 = sysmlRunDseSweep(tp, sysmlStrPtr(tp, refIds[0]), sysmlStrLen(tp, refIds[0]), varLo[di0], varHi[di0], 8, bestBox);
      }

      let foundCex: bool = false;
      for (let s: i32 = 0; s < sampleBudget; s += 1) {
        for (let k: i32 = 0; k < domCount; k += 1) {
          if (s == 0) {
            bindVals[k] = varInit[k];
          } else if (s == 1) {
            bindVals[k] = varLo[k];
          } else if (s == 2) {
            bindVals[k] = varHi[k];
          } else if (s == 3) {
            bindVals[k] = varAtB[k];
          } else if (s == 4) {
            bindVals[k] = 0.5 * (varLo[k] + varHi[k]);
          } else if (s < 12) {
            let tFrac: f64 = ((s - 4) as f64) / 8.0;
            bindVals[k] = varLo[k] + tFrac * (varHi[k] - varLo[k]);
          } else {
            rngState = (rngState * 1103515245 + 12345) & 0x7FFFFFFF;
            let u: f64 = (rngState as f64) / 2147483647.0;
            bindVals[k] = varLo[k] + u * (varHi[k] - varLo[k]);
          }
        }

        // Skip candidate points that violate an assume constraint in the same scope
        let assumeOk: bool = true;
        for (let ai: i32 = 0; ai < assumeCount; ai += 1) {
          if (assumeParents[ai] == se.parentId || se.parentId < 0) {
            let av: f64 = sysmlEvalExpr(ea, assumeEids[ai], bindNames as usize, bindLens, bindVals, domCount, okBox);
            if (okBox[0] != 0 && av == 0.0) {
              assumeOk = false;
              break;
            }
          }
        }
        if (!assumeOk) continue;

        let res: f64 = sysmlEvalExpr(ea, eid, bindNames as usize, bindLens, bindVals, domCount, okBox);
        if (okBox[0] != 0 && res == 0.0) {
          foundCex = true;
          falsifiedCount += 1;
          if (diagBufPtr != 0) {
            let mb: usize = stdBufNew(192);
            stdBufStr(mb, "Requirement falsified: counterexample (" as ptr<u8>);
            if (matchedRefs > 0) {
              for (let r: i32 = 0; r < matchedRefs; r += 1) {
                let di: i32 = refDomIdx[r];
                if (r > 0) stdBufStr(mb, ", " as ptr<u8>);
                stdBufSlice(mb, load<usize>((bindNames as usize) + ((di * sizeof(usize)) as usize)), bindLens[di]);
                stdBufByte(mb, 61); // '='
                pushJsonF64(mb, bindVals[di]);
              }
            } else {
              stdBufStr(mb, "const=false" as ptr<u8>);
            }
            stdBufStr(mb, ")." as ptr<u8>);
            diagBufEmit(diagBufPtr, 5020, cn.start, cn.end, stdBufDataPtr(mb), stdBufLen(mb));
          }
          break;
        }
      }
      if (foundCex) {
        // Continue checking remaining constraints
      }
    }
  }

  return falsifiedCount;
}

struct CoreConstraintItem {
  labelPtr: usize;
  labelLen: i32;
  kind: i32; // 0 = linear cmp/eq via eid, 1 = attr eq, 2 = invalid mult [lo..hi]
  eid: i32;
  varNameId: i32;
  constVal: f64;
}

function getOrAddLraVarIdx(
  lra: ptr<LraSimplex>,
  varNameIds: ptr<i32>,
  lraVars: ptr<LraVarId>,
  varCountPtr: ptr<i32>,
  nameId: i32
): LraVarId {
  let vc: i32 = varCountPtr[0];
  for (let i: i32 = 0; i < vc; i += 1) {
    if (varNameIds[i] == nameId) return lraVars[i];
  }
  let v: LraVarId = lra.newVar();
  if (vc < 64) {
    varNameIds[vc] = nameId;
    lraVars[vc] = v;
    varCountPtr[0] = vc + 1;
  }
  return v;
}

function checkCoreSubsetUnsat(
  tp: usize,
  ea: usize,
  itemsPtr: ptr<CoreConstraintItem>,
  active: ptr<i32>,
  count: i32,
  lra: ptr<LraSimplex>,
  varNameIds: ptr<i32>,
  lraVars: ptr<LraVarId>,
  varCountPtr: ptr<i32>,
  outKind: ptr<i32>,
  outVars: ptr<LraVarId>,
  outCoeffs: ptr<f64>,
  outLen: ptr<i32>,
  outRhs: ptr<f64>
): bool {
  lra.reset();
  varCountPtr[0] = 0;
  let maxV: i32 = 64;
  let ivLo: ptr<f64> = stdAlloc(maxV * 8) as ptr<f64>;
  let ivHi: ptr<f64> = stdAlloc(maxV * 8) as ptr<f64>;
  let ivLoOpen: ptr<i32> = stdAlloc(maxV * 4) as ptr<i32>;
  let ivHiOpen: ptr<i32> = stdAlloc(maxV * 4) as ptr<i32>;
  for (let vi: i32 = 0; vi < maxV; vi += 1) {
    ivLo[vi] = f64NegInf();
    ivHi[vi] = f64PosInf();
    ivLoOpen[vi] = 0;
    ivHiOpen[vi] = 0;
  }

  let multiCount: i32 = 0;
  let maxMulti: i32 = 32;
  let mLen: ptr<i32> = stdAlloc(maxMulti * 4) as ptr<i32>;
  let mKind: ptr<i32> = stdAlloc(maxMulti * 4) as ptr<i32>;
  let mRhs: ptr<f64> = stdAlloc(maxMulti * 8) as ptr<f64>;
  let mVars: ptr<i32> = stdAlloc(maxMulti * 16 * 4) as ptr<i32>;
  let mCoeffs: ptr<f64> = stdAlloc(maxMulti * 16 * 8) as ptr<f64>;

  let added: i32 = 0;
  for (let i: i32 = 0; i < count; i += 1) {
    if (active[i] == 0) continue;
    let it: CoreConstraintItem = changetype<CoreConstraintItem>((itemsPtr as usize) + ((i * sizeof(CoreConstraintItem)) as usize));
    if (it.kind == 2) {
      // Invalid multiplicity low > high is immediately empty interval (UNSAT)
      return true;
    }
    if (it.kind == 1) {
      let lv: LraVarId = getOrAddLraVarIdx(lra, varNameIds, lraVars, varCountPtr, it.varNameId);
      let vi: i32 = lv as i32;
      lra.assertVarRange(lv, it.constVal, it.constVal, false, false, (i + 1) as LraLitId);
      if (vi >= 0 && vi < maxV) {
        if (it.constVal > ivLo[vi]) { ivLo[vi] = it.constVal; ivLoOpen[vi] = 0; }
        if (it.constVal < ivHi[vi]) { ivHi[vi] = it.constVal; ivHiOpen[vi] = 0; }
      }
      added += 1;
    } else if (it.eid >= 0) {
      if (sysmlLinearizeCmp(lra, ea, it.eid, varNameIds, lraVars, varCountPtr, tp, outKind, outVars, outCoeffs, outLen, outRhs, false)) {
        if (outLen[0] == 1) {
          let c: f64 = outCoeffs[0];
          if (fabs(c) > 1.0e-12) {
            let bVal: f64 = outRhs[0] / c;
            let k: i32 = outKind[0];
            if (c < 0.0) {
              if (k == 0) k = 2;
              else if (k == 2) k = 0;
              else if (k == 1) k = 3;
              else if (k == 3) k = 1;
            }
            let vi: i32 = outVars[0] as i32;
            if (k == 0) {
              lra.assertVarRange(outVars[0], f64NegInf(), bVal, false, false, (i + 1) as LraLitId);
              if (vi >= 0 && vi < maxV && (bVal < ivHi[vi])) { ivHi[vi] = bVal; ivHiOpen[vi] = 0; }
            } else if (k == 1) {
              lra.assertVarRange(outVars[0], f64NegInf(), bVal, false, true, (i + 1) as LraLitId);
              if (vi >= 0 && vi < maxV && (bVal < ivHi[vi] || (bVal == ivHi[vi] && ivHiOpen[vi] == 0))) { ivHi[vi] = bVal; ivHiOpen[vi] = 1; }
            } else if (k == 2) {
              lra.assertVarRange(outVars[0], bVal, f64PosInf(), false, false, (i + 1) as LraLitId);
              if (vi >= 0 && vi < maxV && (bVal > ivLo[vi])) { ivLo[vi] = bVal; ivLoOpen[vi] = 0; }
            } else if (k == 3) {
              lra.assertVarRange(outVars[0], bVal, f64PosInf(), true, false, (i + 1) as LraLitId);
              if (vi >= 0 && vi < maxV && (bVal > ivLo[vi] || (bVal == ivLo[vi] && ivLoOpen[vi] == 0))) { ivLo[vi] = bVal; ivLoOpen[vi] = 1; }
            } else {
              lra.assertVarRange(outVars[0], bVal, bVal, false, false, (i + 1) as LraLitId);
              if (vi >= 0 && vi < maxV) {
                if (bVal > ivLo[vi]) { ivLo[vi] = bVal; ivLoOpen[vi] = 0; }
                if (bVal < ivHi[vi]) { ivHi[vi] = bVal; ivHiOpen[vi] = 0; }
              }
            }
            added += 1;
          }
        } else {
          if (multiCount < maxMulti && outLen[0] > 0 && outLen[0] <= 16) {
            mLen[multiCount] = outLen[0];
            mKind[multiCount] = outKind[0];
            mRhs[multiCount] = outRhs[0];
            let base: i32 = multiCount * 16;
            for (let t: i32 = 0; t < outLen[0]; t += 1) {
              mVars[base + t] = outVars[t] as i32;
              mCoeffs[base + t] = outCoeffs[t];
            }
            multiCount += 1;
          }
          lra.assertLinear(outVars, outCoeffs, outLen[0], outKind[0] as BoundKind, outRhs[0], (i + 1) as LraLitId);
          added += 1;
        }
      }
    }
  }
  if (added == 0) return false;

  // Interval bound propagation across linear constraints (detects multi-var bound conflicts)
  for (let pass: i32 = 0; pass < 3 && multiCount > 0; pass += 1) {
    for (let mi: i32 = 0; mi < multiCount; mi += 1) {
      let len: i32 = mLen[mi];
      let base: i32 = mi * 16;
      let sumIv: Interval = Interval.fromPoint(0.0);
      for (let t: i32 = 0; t < len; t += 1) {
        let vi: i32 = mVars[base + t];
        let c: f64 = mCoeffs[base + t];
        let xIv: Interval = (vi >= 0 && vi < maxV) ? Interval.fromBounds(ivLo[vi], ivHi[vi]) : Interval.entire();
        sumIv = sumIv.add(Interval.fromPoint(c).mul(xIv));
      }
      let k: i32 = mKind[mi];
      let rhs: f64 = mRhs[mi];
      if ((k == 0 || k == 1 || k == 4) && sumIv.lo > rhs) return true;
      if ((k == 2 || k == 3 || k == 4) && sumIv.hi < rhs) return true;
      if ((k == 1 && sumIv.lo == rhs) || (k == 3 && sumIv.hi == rhs)) return true;
    }
  }

  let vc: i32 = varCountPtr[0];
  for (let vi: i32 = 0; vi < vc && vi < maxV; vi += 1) {
    if (Interval.fromBounds(ivLo[vi], ivHi[vi]).isEmpty()) return true;
    if (ivLo[vi] == ivHi[vi] && (ivLoOpen[vi] != 0 || ivHiOpen[vi] != 0)) return true;
  }
  if (lra.hasImmediateConflict) return true;
  return lra.checkSat(128) == LraStatus.Unsat;
}

// Fast deletion-based MUS extraction over conflicting linear/interval bounds -> JSON {"unsat":bool,"core":[...]}
export fn sysmlExtractUnsatCore(tp: usize): usize {
  let out: usize = stdBufNew(1024);
  if (tp == 0) {
    emitUnsatEmpty(out);
    return out;
  }

  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let ea: usize = sysmlExprArenaNew(128);
  let maxItems: i32 = 128;
  let itemsPtr: ptr<CoreConstraintItem> = stdAlloc(maxItems * sizeof(CoreConstraintItem)) as ptr<CoreConstraintItem>;
  let itemCount: i32 = 0;

  let lra: ptr<LraSimplex> = LraSimplex.create(64);
  let varNameIds: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let lraVars: ptr<LraVarId> = stdAlloc(64 * 4) as ptr<LraVarId>;
  let varCountPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  varCountPtr[0] = 0;
  let outKind: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outVars: ptr<LraVarId> = stdAlloc(32 * 4) as ptr<LraVarId>;
  let outCoeffs: ptr<f64> = stdAlloc(32 * 8) as ptr<f64>;
  let outLen: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outRhs: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let exprBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let exprCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  // 1. Collect invalid multiplicity bounds, attribute equality bindings, and linearizable constraints
  for (let i: i32 = 0; i < tbl.symCount && itemCount < maxItems; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    let aPtr: usize = symArena(tp, i);

    if (se.hasMult != 0 && se.multLow >= 0 && se.multHigh >= 0 && Interval.fromBounds(se.multLow as f64, se.multHigh as f64).isEmpty()) {
      let lb: usize = stdBufNew(64);
      if (se.nameId >= 0) {
        stdBufSlice(lb, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
        stdBufByte(lb, 32);
      }
      stdBufByte(lb, 91); // '['
      stdBufI32(lb, se.multLow);
      stdBufStr(lb, ".." as ptr<u8>);
      stdBufI32(lb, se.multHigh);
      stdBufByte(lb, 93); // ']'
      let it: CoreConstraintItem = changetype<CoreConstraintItem>((itemsPtr as usize) + ((itemCount * sizeof(CoreConstraintItem)) as usize));
      it.labelPtr = stdBufDataPtr(lb);
      it.labelLen = stdBufLen(lb);
      it.kind = 2;
      it.eid = -1;
      it.varNameId = -1;
      it.constVal = 0.0;
      itemCount += 1;
      continue;
    }

    if (se.valCstId >= 0 && kwIs(tp, se.elemKwId, "attribute" as ptr<u8>, 9) && se.nameId >= 0) {
      let veid: i32 = sysmlLowerCstExpr(ea, aPtr, se.valCstId);
      let v: f64 = sysmlEvalExpr(ea, veid, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
      if (okBox[0] != 0) {
        let lb: usize = stdBufNew(64);
        stdBufSlice(lb, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
        stdBufStr(lb, " == " as ptr<u8>);
        pushJsonF64(lb, v);
        let it: CoreConstraintItem = changetype<CoreConstraintItem>((itemsPtr as usize) + ((itemCount * sizeof(CoreConstraintItem)) as usize));
        it.labelPtr = stdBufDataPtr(lb);
        it.labelLen = stdBufLen(lb);
        it.kind = 1;
        it.eid = -1;
        it.varNameId = se.nameId;
        it.constVal = v;
        itemCount += 1;
      }
    }

    let isCst: bool =
      kwIs(tp, se.elemKwId, "assert" as ptr<u8>, 6) ||
      kwIs(tp, se.elemKwId, "require" as ptr<u8>, 7) ||
      kwIs(tp, se.elemKwId, "assume" as ptr<u8>, 6) ||
      kwIs(tp, se.elemKwId, "constraint" as ptr<u8>, 10);
    if (!isCst) continue;

    exprCntBox[0] = 0;
    collectExprNodes(aPtr, se.cstNodeId, exprBuf, exprCntBox, 64, 0);
    if (exprCntBox[0] == 0 && se.valCstId >= 0) {
      exprBuf[0] = se.valCstId;
      exprCntBox[0] = 1;
    }

    for (let j: i32 = 0; j < exprCntBox[0] && itemCount < maxItems; j += 1) {
      let cNid: i32 = exprBuf[j];
      let eid: i32 = sysmlLowerCstExpr(ea, aPtr, cNid);
      if (eid < 0) continue;
      if (!sysmlLinearizeCmp(lra, ea, eid, varNameIds, lraVars, varCountPtr, tp, outKind, outVars, outCoeffs, outLen, outRhs, false)) {
        continue;
      }
      let cn: CstNode = changetype<CstNode>(cstNodePtr(aPtr, cNid));
      let lb: usize = stdBufNew(96);
      if (se.parentId >= 0) {
        let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, se.parentId));
        if (pe.nameId >= 0) {
          stdBufSlice(lb, sysmlStrPtr(tp, pe.nameId), sysmlStrLen(tp, pe.nameId));
          stdBufStr(lb, ": " as ptr<u8>);
        }
      }
      emitCstExprSlice(lb, aPtr, cn.start, cn.end);
      let it: CoreConstraintItem = changetype<CoreConstraintItem>((itemsPtr as usize) + ((itemCount * sizeof(CoreConstraintItem)) as usize));
      it.labelPtr = stdBufDataPtr(lb);
      it.labelLen = stdBufLen(lb);
      it.kind = 0;
      it.eid = eid;
      it.varNameId = -1;
      it.constVal = 0.0;
      itemCount += 1;
    }
  }

  if (itemCount == 0) {
    emitUnsatEmpty(out);
    return out;
  }

  let active: ptr<i32> = stdAlloc(itemCount * 4) as ptr<i32>;
  for (let i: i32 = 0; i < itemCount; i += 1) active[i] = 1;

  let fullUnsat: bool = checkCoreSubsetUnsat(
    tp, ea, itemsPtr, active, itemCount, lra, varNameIds, lraVars, varCountPtr, outKind, outVars, outCoeffs, outLen, outRhs
  );

  if (!fullUnsat) {
    emitUnsatEmpty(out);
    return out;
  }

  // Deletion-based MUS minimization: remove each constraint whose deletion preserves UNSAT
  for (let i: i32 = 0; i < itemCount; i += 1) {
    active[i] = 0;
    let stillUnsat: bool = checkCoreSubsetUnsat(
      tp, ea, itemsPtr, active, itemCount, lra, varNameIds, lraVars, varCountPtr, outKind, outVars, outCoeffs, outLen, outRhs
    );
    if (!stillUnsat) {
      active[i] = 1;
    }
  }

  stdBufByte(out, 123);
  emitJsonKey(out, "unsat" as ptr<u8>);
  stdBufStr(out, "true," as ptr<u8>);
  emitJsonKey(out, "core" as ptr<u8>);
  stdBufByte(out, 91);
  let emitted: i32 = 0;
  for (let i: i32 = 0; i < itemCount; i += 1) {
    if (active[i] == 0) continue;
    let it: CoreConstraintItem = changetype<CoreConstraintItem>((itemsPtr as usize) + ((i * sizeof(CoreConstraintItem)) as usize));
    if (emitted > 0) stdBufByte(out, 44);
    pushJsonStr(out, it.labelPtr, it.labelLen);
    emitted += 1;
  }
  stdBufStr(out, "]}" as ptr<u8>);
  return out;
}

import { CstArena } from "../../../dsl/linear-cst";

@unsafe
function emitCstExprSlice(buf: usize, aPtr: usize, start: i32, end: i32): void {
  if (aPtr == 0 || end <= start) return;
  let ca: CstArena = changetype<CstArena>(aPtr);
  let s: i32 = start;
  let e: i32 = end;
  while (s < e) {
    let c: i32 = load<u8>(ca.srcPtr + (s as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) s += 1;
    else break;
  }
  while (e > s) {
    let c: i32 = load<u8>(ca.srcPtr + ((e - 1) as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13 || c == 59) e -= 1;
    else break;
  }
  if (e > s) {
    stdBufSlice(buf, ca.srcPtr + (s as usize), e - s);
  }
}
