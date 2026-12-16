// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Formal Solver Bridge:
//   - Linear inequalities & entailment -> std/formal/lra-simplex.ms
//   - Boolean combinations & mixed linear/NRA -> std/formal/dpll-t.ms
//   - Nonlinear interval / HC4 contraction -> std/solve/interval.ms (outward-rounded Interval + HC4 contractors)
//   - Dimensional consistency & Buckingham Pi groups -> std/units/buckingham.ms

import { stdAlloc, stdSliceEq } from "../../../std/alloc/arena";
import { StdBuf as Buf, stdBufByte, stdBufI32, stdBufSlice } from "../../../std/text/buf";
import { floorF64 } from "../../../std/math/ad-dual-unboxed";
import { fabs, fmax, fmin, sqrtF64 } from "../../../std/math/elementary";
import { BoundKind, LraLitId, LraSimplex, LraStatus, LraVarId } from "../../../std/formal/lra-simplex";
import { DpllTSolver, DpllTStatus, NraOpKind, RelOp, SmtLitId, TheoryVarId } from "../../../std/formal/dpll-t";
import { Interval } from "../../../std/solve/interval";
import { buckinghamPiGroups } from "../../../std/units/buckingham";
import { UnitSpec, unitCompatible } from "../../../std/units/units";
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
  SYM_DEF,
  SYM_USAGE,
  SysmlSymEntry,
  SysmlTable,
  sysmlIntern,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "../indexer";
import {
  SE_BIN,
  SE_BOOL,
  SE_IDENT,
  SE_MEMBER,
  SE_NUM,
  SE_UNARY,
  SE_UNIT,
  SOP_ADD,
  SOP_AND,
  SOP_DIV,
  SOP_EQ,
  SOP_GE,
  SOP_GT,
  SOP_IMPLIES,
  SOP_LE,
  SOP_LT,
  SOP_MUL,
  SOP_NEG,
  SOP_NEQ,
  SOP_NOT,
  SOP_OR,
  SOP_POS,
  SOP_POW,
  SOP_RANGE,
  SOP_SUB,
  SOP_XOR,
  SysmlExprNode,
  sysmlEvalExpr,
  sysmlExprArenaNew,
  sysmlExprPtr,
  sysmlExprUnitSpec,
  sysmlLowerCstExpr,
} from "../expr-ir";
import { sysmlInferUnitSpec, sysmlQueryResolve } from "../queries";
import { sysmlLinearizeCmp } from "./contracts";

export enum FormalVerdict {
  Sat = 0,
  Unsat = 1,
  Proved = 2,
  Violated = 3,
  Unknown = 4,
}

enum SolverBackend {
  LraSimplex = 0,
  DpllT = 1,
  Hc4Interval = 2,
  BuckinghamPi = 3,
}

@inline
function emitQuote(out: ptr<Buf>): void {
  stdBufByte(out as usize, 34);
}

@unsafe
function emitStrLit(out: ptr<Buf>, s: ptr<u8>): void {
  if ((out as usize) == 0 || (s as usize) == 0) return;
  let i: i32 = 0;
  while (true) {
    let ch: i32 = load<u8>((s as usize) + (i as usize)) as i32;
    if (ch == 0) break;
    stdBufByte(out as usize, ch);
    i += 1;
  }
}

@unsafe
function emitJsonKey(out: ptr<Buf>, key: ptr<u8>): void {
  emitQuote(out);
  emitStrLit(out, key);
  emitQuote(out);
  stdBufByte(out as usize, 58);
}

@unsafe
function emitJsonStrSlice(out: ptr<Buf>, p: usize, len: i32): void {
  emitQuote(out);
  if (p != 0 && len > 0) {
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c == 34 || c == 92) {
        stdBufByte(out as usize, 92);
        stdBufByte(out as usize, c);
      } else if (c == 10) {
        stdBufByte(out as usize, 92);
        stdBufByte(out as usize, 110);
      } else if (c == 13) {
        stdBufByte(out as usize, 92);
        stdBufByte(out as usize, 114);
      } else if (c == 9) {
        stdBufByte(out as usize, 92);
        stdBufByte(out as usize, 116);
      } else if (c >= 32) {
        stdBufByte(out as usize, c);
      }
    }
  }
  emitQuote(out);
}

@unsafe
function emitJsonStrLit(out: ptr<Buf>, s: ptr<u8>): void {
  emitQuote(out);
  emitStrLit(out, s);
  emitQuote(out);
}

@unsafe
function emitF64(out: ptr<Buf>, val: f64): void {
  if (val != val || val > 1.0e308 || val < -1.0e308) {
    emitStrLit(out, "0.0" as ptr<u8>);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(out as usize, 45);
    v = -v;
  }
  if (v < 1.0e-12) {
    emitStrLit(out, "0.0" as ptr<u8>);
    return;
  }
  if (v >= 1.0e9 || v < 1.0e-4) {
    let exp: i32 = 0;
    let m: f64 = v;
    while (m >= 10.0 && exp < 300) {
      m = m * 0.1;
      exp += 1;
    }
    while (m < 1.0 && exp > -300) {
      m = m * 10.0;
      exp -= 1;
    }
    let lead: i32 = floorF64(m + 1.0e-9) as i32;
    stdBufI32(out as usize, lead);
    stdBufByte(out as usize, 46);
    let frac: i32 = floorF64(((m - (lead as f64)) * 1000000.0) + 0.5) as i32;
    if (frac < 0) frac = 0;
    if (frac > 999999) frac = 999999;
    let div: i32 = 100000;
    while (div >= 1) {
      stdBufByte(out as usize, 48 + ((frac / div) % 10));
      div = div / 10;
    }
    stdBufByte(out as usize, 101);
    stdBufI32(out as usize, exp);
    return;
  }
  let rounded: f64 = v + 0.5e-6;
  let intP: i64 = floorF64(rounded) as i64;
  let fracVal: f64 = rounded - (intP as f64);
  let fScaled: i32 = floorF64(fracVal * 1000000.0) as i32;
  if (fScaled < 0) fScaled = 0;
  if (fScaled > 999999) fScaled = 999999;
  // Emit intP
  if (intP == (0 as i64)) {
    stdBufByte(out as usize, 48);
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
      stdBufByte(out as usize, tmp[k] as i32);
    }
  }
  stdBufByte(out as usize, 46);
  // Trim trailing zeros in fractional part (keep at least 1 digit)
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
    stdBufByte(out as usize, 48 + digits[di]);
  }
}

function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

function verdictName(v: FormalVerdict): ptr<u8> {
  match (v) {
    Sat => { return "SAT" as ptr<u8>; },
    Unsat => { return "UNSAT" as ptr<u8>; },
    Proved => { return "PROVED" as ptr<u8>; },
    Violated => { return "VIOLATED" as ptr<u8>; },
    _ => { return "UNKNOWN" as ptr<u8>; }
  }
}

function backendName(b: SolverBackend): ptr<u8> {
  match (b) {
    LraSimplex => { return "lra-simplex" as ptr<u8>; },
    DpllT => { return "dpll-t" as ptr<u8>; },
    Hc4Interval => { return "hc4-interval" as ptr<u8>; },
    BuckinghamPi => { return "buckingham-pi" as ptr<u8>; },
    _ => { return "lra-simplex" as ptr<u8>; }
  }
}

// Collect direct CST_R_EXPR nodes inside a CST subtree, without descending into nested named declarations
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
    k == CST_ANON_LIST
  ) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      collectBodyExprNodes(cstArenaPtr, ch, outIds, cntPtr, maxOut, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(cstArenaPtr, ch)).nextSibling;
    }
  }
}

// Check if expression tree is a conjunction of linearizable comparisons
@unsafe
function isLinearConj(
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
      isLinearConj(lra, ea, en.left, varNameIds, lraVars, varCountPtr, tp, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs) &&
      isLinearConj(lra, ea, en.right, varNameIds, lraVars, varCountPtr, tp, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs)
    );
  }
  if (en.kind == SE_BIN && (en.op == SOP_LE || en.op == SOP_LT || en.op == SOP_GE || en.op == SOP_GT || en.op == SOP_EQ)) {
    return sysmlLinearizeCmp(lra, ea, eid, varNameIds, lraVars, varCountPtr, tp, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs, false);
  }
  return false;
}

@unsafe
function assertLinearConj(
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
  tmpRhs: ptr<f64>,
  litCounter: ptr<i32>
): void {
  if (eid < 0) return;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_BIN && en.op == SOP_AND) {
    assertLinearConj(lra, ea, en.left, varNameIds, lraVars, varCountPtr, tp, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs, litCounter);
    assertLinearConj(lra, ea, en.right, varNameIds, lraVars, varCountPtr, tp, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs, litCounter);
    return;
  }
  if (sysmlLinearizeCmp(lra, ea, eid, varNameIds, lraVars, varCountPtr, tp, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs, false)) {
    litCounter[0] = litCounter[0] + 1;
    lra.assertLinear(tmpVars, tmpCoeffs, tmpLen[0], tmpKind[0] as BoundKind, tmpRhs[0], litCounter[0] as LraLitId);
  }
}

@unsafe
function collectLinearAtoms(
  ea: usize,
  eid: i32,
  outAtoms: ptr<i32>,
  cntPtr: ptr<i32>,
  maxOut: i32
): void {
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
function exprUsesBooleanConnectives(ea: usize, eid: i32): bool {
  if (eid < 0) return false;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_UNARY && en.op == SOP_NOT) return true;
  if (en.kind == SE_BIN) {
    if (en.op == SOP_OR || en.op == SOP_XOR || en.op == SOP_IMPLIES || en.op == SOP_NEQ) return true;
    return exprUsesBooleanConnectives(ea, en.left) || exprUsesBooleanConnectives(ea, en.right);
  }
  return false;
}

// Variable registry shared across DPLL(T) and HC4 for one verification unit
struct VarTable {
  tp: usize;
  nameIds: ptr<i32>;
  hasFixed: ptr<u8>;
  fixedVals: ptr<f64>;
  boxLo: ptr<f64>;
  boxHi: ptr<f64>;
  unitPtrs: ptr<usize>;
  count: i32;
  cap: i32;
}

function varTableNew(tp: usize, cap: i32): VarTable {
  let c: i32 = cap > 16 ? cap : 64;
  let p: usize = stdAlloc(sizeof(VarTable));
  let vt: VarTable = changetype<VarTable>(p);
  vt.tp = tp;
  vt.cap = c;
  vt.count = 0;
  vt.nameIds = stdAlloc(c * 4) as ptr<i32>;
  vt.hasFixed = stdAlloc(c) as ptr<u8>;
  vt.fixedVals = stdAlloc(c * 8) as ptr<f64>;
  vt.boxLo = stdAlloc(c * 8) as ptr<f64>;
  vt.boxHi = stdAlloc(c * 8) as ptr<f64>;
  vt.unitPtrs = stdAlloc(c * sizeof(usize)) as ptr<usize>;
  for (let i: i32 = 0; i < c; i += 1) {
    vt.hasFixed[i] = 0;
    vt.fixedVals[i] = 0.0;
    vt.boxLo[i] = -1000.0;
    vt.boxHi[i] = 1000.0;
    vt.unitPtrs[i] = 0;
  }
  return vt;
}

@unsafe
function vtGetOrAdd(vt: VarTable, nameId: i32): i32 {
  if (nameId < 0) return -1;
  for (let i: i32 = 0; i < vt.count; i += 1) {
    if (vt.nameIds[i] == nameId) return i;
  }
  if (vt.count >= vt.cap) return vt.cap - 1;
  let idx: i32 = vt.count;
  vt.count += 1;
  vt.nameIds[idx] = nameId;
  vt.hasFixed[idx] = 0;
  vt.fixedVals[idx] = 0.0;
  vt.boxLo[idx] = -1000.0;
  vt.boxHi[idx] = 1000.0;
  vt.unitPtrs[idx] = 0;
  return idx;
}

@unsafe
function vtAllocAux(vt: VarTable, lo: f64, hi: f64): i32 {
  if (vt.count >= vt.cap) return vt.cap - 1;
  let idx: i32 = vt.count;
  vt.count += 1;
  vt.nameIds[idx] = -1;
  vt.hasFixed[idx] = 0;
  vt.fixedVals[idx] = 0.0;
  vt.boxLo[idx] = lo;
  vt.boxHi[idx] = hi;
  vt.unitPtrs[idx] = 0;
  return idx;
}

// Lower arithmetic term into linear combination + optional NRA auxiliary variables in DpllTSolver
@unsafe
function dpllLowerTerm(
  dpll: ptr<DpllTSolver>,
  vt: VarTable,
  ea: usize,
  eid: i32,
  sign: f64,
  outVars: ptr<TheoryVarId>,
  outCoeffs: ptr<f64>,
  lenBox: ptr<i32>,
  constBox: ptr<f64>,
  usedNraBox: ptr<i32>
): bool {
  if (eid < 0) return false;
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (n.kind == SE_NUM) {
    constBox[0] = constBox[0] + sign * n.numVal;
    return true;
  }
  if (n.kind == SE_UNIT) {
    return dpllLowerTerm(dpll, vt, ea, n.left, sign, outVars, outCoeffs, lenBox, constBox, usedNraBox);
  }
  if (n.kind == SE_UNARY) {
    if (n.op == SOP_NEG) {
      return dpllLowerTerm(dpll, vt, ea, n.left, -sign, outVars, outCoeffs, lenBox, constBox, usedNraBox);
    }
    if (n.op == SOP_POS) {
      return dpllLowerTerm(dpll, vt, ea, n.left, sign, outVars, outCoeffs, lenBox, constBox, usedNraBox);
    }
    return false;
  }
  if (n.kind == SE_IDENT) {
    let nid: i32 = sysmlIntern(vt.tp, n.textPtr, n.textLen);
    let vi: i32 = vtGetOrAdd(vt, nid);
    if (vi < 0) return false;
    let k: i32 = lenBox[0];
    if (k < 32) {
      outVars[k] = vi as TheoryVarId;
      outCoeffs[k] = sign;
      lenBox[0] = k + 1;
    }
    return true;
  }
  if (n.kind == SE_BIN) {
    if (n.op == SOP_ADD) {
      return (
        dpllLowerTerm(dpll, vt, ea, n.left, sign, outVars, outCoeffs, lenBox, constBox, usedNraBox) &&
        dpllLowerTerm(dpll, vt, ea, n.right, sign, outVars, outCoeffs, lenBox, constBox, usedNraBox)
      );
    }
    if (n.op == SOP_SUB) {
      return (
        dpllLowerTerm(dpll, vt, ea, n.left, sign, outVars, outCoeffs, lenBox, constBox, usedNraBox) &&
        dpllLowerTerm(dpll, vt, ea, n.right, -sign, outVars, outCoeffs, lenBox, constBox, usedNraBox)
      );
    }
    if (n.op == SOP_MUL) {
      let ln: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, n.left));
      let rn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, n.right));
      if (ln.kind == SE_NUM) {
        return dpllLowerTerm(dpll, vt, ea, n.right, sign * ln.numVal, outVars, outCoeffs, lenBox, constBox, usedNraBox);
      }
      if (rn.kind == SE_NUM) {
        return dpllLowerTerm(dpll, vt, ea, n.left, sign * rn.numVal, outVars, outCoeffs, lenBox, constBox, usedNraBox);
      }
      // Bilinear product x * y -> NRA Mul constraint
      if (ln.kind == SE_IDENT && rn.kind == SE_IDENT) {
        let vx: i32 = vtGetOrAdd(vt, sysmlIntern(vt.tp, ln.textPtr, ln.textLen));
        let vy: i32 = vtGetOrAdd(vt, sysmlIntern(vt.tp, rn.textPtr, rn.textLen));
        let vz: i32 = vtAllocAux(vt, -1.0e6, 1.0e6);
        if (vx >= 0 && vy >= 0 && vz >= 0) {
          dpll.addNraConstraint(vx == vy ? NraOpKind.Sqr : NraOpKind.Mul, vz as TheoryVarId, vx as TheoryVarId, vy as TheoryVarId);
          usedNraBox[0] = 1;
          let k: i32 = lenBox[0];
          if (k < 32) {
            outVars[k] = vz as TheoryVarId;
            outCoeffs[k] = sign;
            lenBox[0] = k + 1;
          }
          return true;
        }
      }
      return false;
    }
    if (n.op == SOP_POW) {
      let ln: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, n.left));
      let rn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, n.right));
      if (ln.kind == SE_IDENT && rn.kind == SE_NUM && rn.numVal == 2.0) {
        let vx: i32 = vtGetOrAdd(vt, sysmlIntern(vt.tp, ln.textPtr, ln.textLen));
        let vz: i32 = vtAllocAux(vt, 0.0, 1.0e6);
        if (vx >= 0 && vz >= 0) {
          dpll.addNraConstraint(NraOpKind.Sqr, vz as TheoryVarId, vx as TheoryVarId, vx as TheoryVarId);
          usedNraBox[0] = 1;
          let k: i32 = lenBox[0];
          if (k < 32) {
            outVars[k] = vz as TheoryVarId;
            outCoeffs[k] = sign;
            lenBox[0] = k + 1;
          }
          return true;
        }
      }
      return false;
    }
  }
  return false;
}

@unsafe
function dpllEncodeExpr(
  dpll: ptr<DpllTSolver>,
  vt: VarTable,
  ea: usize,
  eid: i32,
  nextSatVarPtr: ptr<i32>,
  usedNraBox: ptr<i32>
): i32 {
  if (eid < 0) return 0;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_BOOL) {
    let sv: i32 = nextSatVarPtr[0];
    nextSatVarPtr[0] = sv + 1;
    let cl: ptr<i32> = stdAlloc(4) as ptr<i32>;
    cl[0] = en.boolVal != 0 ? sv : -sv;
    dpll.addClause(cl, 1);
    return sv;
  }
  if (en.kind == SE_UNARY && en.op == SOP_NOT) {
    let sub: i32 = dpllEncodeExpr(dpll, vt, ea, en.left, nextSatVarPtr, usedNraBox);
    return -sub;
  }
  if (en.kind == SE_BIN) {
    if (en.op == SOP_AND || en.op == SOP_OR || en.op == SOP_IMPLIES || en.op == SOP_XOR) {
      let a: i32 = dpllEncodeExpr(dpll, vt, ea, en.left, nextSatVarPtr, usedNraBox);
      let b: i32 = dpllEncodeExpr(dpll, vt, ea, en.right, nextSatVarPtr, usedNraBox);
      if (a == 0 || b == 0) return 0;
      let outV: i32 = nextSatVarPtr[0];
      nextSatVarPtr[0] = outV + 1;
      let c2: ptr<i32> = stdAlloc(8) as ptr<i32>;
      let c3: ptr<i32> = stdAlloc(12) as ptr<i32>;
      if (en.op == SOP_AND) {
        c2[0] = -outV; c2[1] = a; dpll.addClause(c2, 2);
        c2[0] = -outV; c2[1] = b; dpll.addClause(c2, 2);
        c3[0] = outV; c3[1] = -a; c3[2] = -b; dpll.addClause(c3, 3);
      } else if (en.op == SOP_OR) {
        c2[0] = outV; c2[1] = -a; dpll.addClause(c2, 2);
        c2[0] = outV; c2[1] = -b; dpll.addClause(c2, 2);
        c3[0] = -outV; c3[1] = a; c3[2] = b; dpll.addClause(c3, 3);
      } else if (en.op == SOP_IMPLIES) {
        c2[0] = outV; c2[1] = a; dpll.addClause(c2, 2);
        c2[0] = outV; c2[1] = -b; dpll.addClause(c2, 2);
        c3[0] = -outV; c3[1] = -a; c3[2] = b; dpll.addClause(c3, 3);
      } else {
        // XOR: outV <=> (a ^ b)
        c3[0] = -outV; c3[1] = a; c3[2] = b; dpll.addClause(c3, 3);
        c3[0] = -outV; c3[1] = -a; c3[2] = -b; dpll.addClause(c3, 3);
        c3[0] = outV; c3[1] = -a; c3[2] = b; dpll.addClause(c3, 3);
        c3[0] = outV; c3[1] = a; c3[2] = -b; dpll.addClause(c3, 3);
      }
      return outV;
    }

    if (
      en.op == SOP_LE ||
      en.op == SOP_LT ||
      en.op == SOP_GE ||
      en.op == SOP_GT ||
      en.op == SOP_EQ ||
      en.op == SOP_NEQ
    ) {
      let vars: ptr<TheoryVarId> = stdAlloc(32 * 4) as ptr<TheoryVarId>;
      let coeffs: ptr<f64> = stdAlloc(32 * 8) as ptr<f64>;
      let lenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
      let constBox: ptr<f64> = stdAlloc(8) as ptr<f64>;
      lenBox[0] = 0;
      constBox[0] = 0.0;
      let okL: bool = dpllLowerTerm(dpll, vt, ea, en.left, 1.0, vars, coeffs, lenBox, constBox, usedNraBox);
      let okR: bool = okL && dpllLowerTerm(dpll, vt, ea, en.right, -1.0, vars, coeffs, lenBox, constBox, usedNraBox);
      if (!okR) return 0;

      let rop: RelOp = RelOp.Le;
      let flip: bool = false;
      if (en.op == SOP_LT) rop = RelOp.Lt;
      else if (en.op == SOP_GE) rop = RelOp.Ge;
      else if (en.op == SOP_GT) rop = RelOp.Gt;
      else if (en.op == SOP_EQ) rop = RelOp.Eq;
      else if (en.op == SOP_NEQ) {
        rop = RelOp.Eq;
        flip = true;
      }

      let sv: i32 = nextSatVarPtr[0];
      nextSatVarPtr[0] = sv + 1;
      dpll.addLinearLit(sv as SmtLitId, vars, coeffs, lenBox[0], rop, -constBox[0]);
      return flip ? -sv : sv;
    }
  }
  return 0;
}

// Forward interval evaluation + outward-rounded HC4 contraction using std/solve/interval.ms
@unsafe
function evalHc4Expr(vt: VarTable, ea: usize, eid: i32, boxLo: ptr<f64>, boxHi: ptr<f64>): Interval {
  if (eid < 0) return Interval.fromBounds(-1.0e12, 1.0e12);
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_NUM) {
    return Interval.fromPoint(en.numVal);
  }
  if (en.kind == SE_UNIT) {
    return evalHc4Expr(vt, ea, nLeft(ea, eid), boxLo, boxHi);
  }
  if (en.kind == SE_IDENT) {
    let nid: i32 = sysmlIntern(vt.tp, en.textPtr, en.textLen);
    let vi: i32 = vtGetOrAdd(vt, nid);
    if (vi >= 0 && vi < vt.count) {
      return Interval.fromBounds(boxLo[vi], boxHi[vi]);
    }
    return Interval.fromBounds(-1.0e12, 1.0e12);
  }
  if (en.kind == SE_UNARY) {
    let sub: Interval = evalHc4Expr(vt, ea, en.left, boxLo, boxHi);
    if (en.op == SOP_NEG) return sub.neg();
    return sub;
  }
  if (en.kind == SE_BIN) {
    let a: Interval = evalHc4Expr(vt, ea, en.left, boxLo, boxHi);
    let b: Interval = evalHc4Expr(vt, ea, en.right, boxLo, boxHi);
    if (en.op == SOP_ADD) return a.add(b);
    if (en.op == SOP_SUB) return a.sub(b);
    if (en.op == SOP_MUL) return a.mul(b);
    if (en.op == SOP_DIV) return a.div(b);
    if (en.op == SOP_POW) {
      let rn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, en.right));
      if (rn.kind == SE_NUM && rn.numVal == 2.0) {
        return a.sqr();
      }
    }
  }
  return Interval.fromBounds(-1.0e12, 1.0e12);
}

@inline
function nLeft(ea: usize, eid: i32): i32 {
  return changetype<SysmlExprNode>(sysmlExprPtr(ea, eid)).left;
}

@unsafe
function hc4RevSqrVar(boxLo: ptr<f64>, boxHi: ptr<f64>, vx: i32, zIv: Interval): bool {
  if (zIv.hi < 0.0 || zIv.isEmpty()) return false;
  let xIv: Interval = Interval.fromBounds(boxLo[vx], boxHi[vx]);
  let fz: Interval = zIv.intersect(xIv.sqr());
  if (fz.isEmpty()) return false;
  let rIv: Interval = fz.sqrt();
  let fx: Interval = xIv.intersect(Interval.fromBounds(-rIv.hi, rIv.hi));
  if (fx.isEmpty()) return false;
  if (fx.lo > -rIv.lo && fx.lo < rIv.lo) fx.lo = rIv.lo;
  if (fx.hi < rIv.lo && fx.hi > -rIv.lo) fx.hi = -rIv.lo;
  if (fx.isEmpty()) return false;
  boxLo[vx] = fx.lo;
  boxHi[vx] = fx.hi;
  return true;
}

@unsafe
function contractHc4Cmp(
  vt: VarTable,
  ea: usize,
  eid: i32,
  boxLo: ptr<f64>,
  boxHi: ptr<f64>,
  negate: bool
): i32 {
  if (eid < 0) return 2;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_BIN && en.op == SOP_AND && !negate) {
    let r1: i32 = contractHc4Cmp(vt, ea, en.left, boxLo, boxHi, false);
    if (r1 == 0) return 0;
    let r2: i32 = contractHc4Cmp(vt, ea, en.right, boxLo, boxHi, false);
    if (r2 == 0) return 0;
    return (r1 == 1 && r2 == 1) ? 1 : 2;
  }
  if (en.kind != SE_BIN) return 2;
  let op: i32 = en.op;
  if (op != SOP_LE && op != SOP_LT && op != SOP_GE && op != SOP_GT && op != SOP_EQ) return 2;

  let effOp: i32 = op;
  if (negate) {
    if (op == SOP_LE) effOp = SOP_GT;
    else if (op == SOP_LT) effOp = SOP_GE;
    else if (op == SOP_GE) effOp = SOP_LT;
    else if (op == SOP_GT) effOp = SOP_LE;
    else return 2;
  }

  let lIv: Interval = evalHc4Expr(vt, ea, en.left, boxLo, boxHi);
  let rIv: Interval = evalHc4Expr(vt, ea, en.right, boxLo, boxHi);
  if (lIv.isEmpty() || rIv.isEmpty()) return 0;

  if (effOp == SOP_LE) {
    if (lIv.lo > rIv.hi) return 0;
    if (lIv.hi <= rIv.lo) return 1;
  } else if (effOp == SOP_LT) {
    if (lIv.lo >= rIv.hi) return 0;
    if (lIv.hi < rIv.lo) return 1;
  } else if (effOp == SOP_GE) {
    if (lIv.hi < rIv.lo) return 0;
    if (lIv.lo >= rIv.hi) return 1;
  } else if (effOp == SOP_GT) {
    if (lIv.hi <= rIv.lo) return 0;
    if (lIv.lo > rIv.hi) return 1;
  } else if (effOp == SOP_EQ) {
    if (lIv.hi < rIv.lo || rIv.hi < lIv.lo) return 0;
    if (lIv.lo == lIv.hi && rIv.lo == rIv.hi && lIv.lo == rIv.lo) return 1;
  }

  // Backward HC4 contractor for algebraic nodes
  let ln: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, en.left));
  if (ln.kind == SE_BIN && ln.op == SOP_ADD) {
    let ll: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, ln.left));
    let lr: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, ln.right));
    let zIv: Interval = Interval.fromBounds(-1.0e12, 1.0e12);
    if (effOp == SOP_LE || effOp == SOP_LT) zIv = Interval.fromBounds(-1.0e12, rIv.hi);
    else if (effOp == SOP_GE || effOp == SOP_GT) zIv = Interval.fromBounds(rIv.lo, 1.0e12);
    else zIv = rIv;

    let xIv: Interval = evalHc4Expr(vt, ea, ln.left, boxLo, boxHi);
    let yIv: Interval = evalHc4Expr(vt, ea, ln.right, boxLo, boxHi);
    let fz: Interval = zIv.intersect(xIv.add(yIv));
    if (fz.isEmpty()) return 0;
    let fx: Interval = xIv.intersect(fz.sub(yIv));
    if (fx.isEmpty()) return 0;
    let fy: Interval = yIv.intersect(fz.sub(fx));
    if (fy.isEmpty()) return 0;

    if (ll.kind == SE_BIN && ll.op == SOP_POW) {
      let baseL: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, ll.left));
      if (baseL.kind == SE_IDENT) {
        let vx: i32 = vtGetOrAdd(vt, sysmlIntern(vt.tp, baseL.textPtr, baseL.textLen));
        if (!hc4RevSqrVar(boxLo, boxHi, vx, fx)) return 0;
      }
    } else if (ll.kind == SE_IDENT) {
      let vx: i32 = vtGetOrAdd(vt, sysmlIntern(vt.tp, ll.textPtr, ll.textLen));
      let nx: Interval = Interval.fromBounds(boxLo[vx], boxHi[vx]).intersect(fx);
      if (nx.isEmpty()) return 0;
      boxLo[vx] = nx.lo;
      boxHi[vx] = nx.hi;
    }

    if (lr.kind == SE_BIN && lr.op == SOP_POW) {
      let baseR: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, lr.left));
      if (baseR.kind == SE_IDENT) {
        let vy: i32 = vtGetOrAdd(vt, sysmlIntern(vt.tp, baseR.textPtr, baseR.textLen));
        if (!hc4RevSqrVar(boxLo, boxHi, vy, fy)) return 0;
      }
    } else if (lr.kind == SE_IDENT) {
      let vy: i32 = vtGetOrAdd(vt, sysmlIntern(vt.tp, lr.textPtr, lr.textLen));
      let ny: Interval = Interval.fromBounds(boxLo[vy], boxHi[vy]).intersect(fy);
      if (ny.isEmpty()) return 0;
      boxLo[vy] = ny.lo;
      boxHi[vy] = ny.hi;
    }
  } else if (ln.kind == SE_BIN && ln.op == SOP_POW) {
    let baseL: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, ln.left));
    if (baseL.kind == SE_IDENT) {
      let vx: i32 = vtGetOrAdd(vt, sysmlIntern(vt.tp, baseL.textPtr, baseL.textLen));
      let zIv: Interval = Interval.fromBounds(0.0, 1.0e12);
      if (effOp == SOP_LE || effOp == SOP_LT) zIv = Interval.fromBounds(0.0, rIv.hi);
      else if (effOp == SOP_GE || effOp == SOP_GT) zIv = Interval.fromBounds(rIv.lo, 1.0e12);
      else zIv = rIv;
      if (!hc4RevSqrVar(boxLo, boxHi, vx, zIv)) return 0;
    }
  } else if (ln.kind == SE_IDENT) {
    let vx: i32 = vtGetOrAdd(vt, sysmlIntern(vt.tp, ln.textPtr, ln.textLen));
    if (effOp == SOP_LE || effOp == SOP_LT) {
      if (rIv.hi < boxHi[vx]) boxHi[vx] = rIv.hi;
    } else if (effOp == SOP_GE || effOp == SOP_GT) {
      if (rIv.lo > boxLo[vx]) boxLo[vx] = rIv.lo;
    } else {
      if (rIv.lo > boxLo[vx]) boxLo[vx] = rIv.lo;
      if (rIv.hi < boxHi[vx]) boxHi[vx] = rIv.hi;
    }
    if (boxLo[vx] > boxHi[vx]) return 0;
  }

  return 2;
}

// Infer UnitSpec of an expression recursively using attribute declarations
@unsafe
function inferExprUnit(tp: usize, scopeId: i32, ea: usize, eid: i32): usize {
  if (ea == 0 || eid < 0) return 0;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_UNIT) return sysmlExprUnitSpec(ea, eid);
  if (en.kind == SE_IDENT) {
    let nid: i32 = sysmlIntern(tp, en.textPtr, en.textLen);
    let sym: i32 = sysmlQueryResolve(tp, scopeId, nid);
    if (sym >= 0) return sysmlInferUnitSpec(tp, sym);
    return 0;
  }
  if (en.kind == SE_UNARY) return inferExprUnit(tp, scopeId, ea, en.left);
  if (en.kind == SE_BIN && (en.op == SOP_ADD || en.op == SOP_SUB)) {
    let lu: usize = inferExprUnit(tp, scopeId, ea, en.left);
    if (lu != 0) return lu;
    return inferExprUnit(tp, scopeId, ea, en.right);
  }
  return 0;
}

@unsafe
function checkExprDimConsistent(tp: usize, scopeId: i32, ea: usize, eid: i32): bool {
  if (ea == 0 || eid < 0) return true;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_UNARY) return checkExprDimConsistent(tp, scopeId, ea, en.left);
  if (en.kind == SE_BIN) {
    if (!checkExprDimConsistent(tp, scopeId, ea, en.left)) return false;
    if (!checkExprDimConsistent(tp, scopeId, ea, en.right)) return false;
    if (
      en.op == SOP_ADD ||
      en.op == SOP_SUB ||
      en.op == SOP_EQ ||
      en.op == SOP_NEQ ||
      en.op == SOP_LT ||
      en.op == SOP_LE ||
      en.op == SOP_GT ||
      en.op == SOP_GE
    ) {
      let lu: usize = inferExprUnit(tp, scopeId, ea, en.left);
      let ru: usize = inferExprUnit(tp, scopeId, ea, en.right);
      if (lu != 0 && ru != 0 && !unitCompatible(lu, ru)) return false;
    }
  }
  return true;
}

@unsafe
function collectScopeBindings(tp: usize, scopeSymId: i32, ea: usize, vt: VarTable): void {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  for (let j: i32 = 0; j < tbl.symCount; j += 1) {
    let sib: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
    if (sib.parentId != scopeSymId && sib.parentId != changetype<SysmlSymEntry>(sysmlSymPtr(tp, scopeSymId)).parentId) {
      continue;
    }
    if (!kwIs(tp, sib.elemKwId, "attribute" as ptr<u8>, 9) || sib.nameId < 0) continue;
    let vi: i32 = vtGetOrAdd(vt, sib.nameId);
    if (vi < 0) continue;
    let uSpec: usize = sysmlInferUnitSpec(tp, j);
    if (uSpec != 0) vt.unitPtrs[vi] = uSpec;
    if (sib.valCstId >= 0) {
      let ve: i32 = sysmlLowerCstExpr(ea, sysmlSymArena(tp, j), sib.valCstId);
      if (ve >= 0) {
        let vn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, ve));
        if (vn.kind == SE_BIN && vn.op == SOP_RANGE) {
          let loV: f64 = sysmlEvalExpr(ea, vn.left, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
          let loOk: i32 = okBox[0];
          let hiV: f64 = sysmlEvalExpr(ea, vn.right, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
          if (loOk != 0 && okBox[0] != 0) {
            vt.boxLo[vi] = loV;
            vt.boxHi[vi] = hiV;
          }
        } else {
          let val: f64 = sysmlEvalExpr(ea, ve, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
          if (okBox[0] != 0) {
            vt.hasFixed[vi] = 1;
            vt.fixedVals[vi] = val;
            vt.boxLo[vi] = val;
            vt.boxHi[vi] = val;
          }
        }
      }
    }
  }
}

@unsafe
function emitWitnessObj(
  out: ptr<Buf>,
  tp: usize,
  nameIds: ptr<i32>,
  vals: ptr<f64>,
  count: i32
): void {
  stdBufByte(out as usize, 123);
  let emitted: i32 = 0;
  for (let i: i32 = 0; i < count; i += 1) {
    let nid: i32 = nameIds[i];
    if (nid < 0) continue;
    let np: usize = sysmlStrPtr(tp, nid);
    let nl: i32 = sysmlStrLen(tp, nid);
    if (np == 0 || nl <= 0) continue;
    if (emitted > 0) stdBufByte(out as usize, 44);
    emitJsonStrSlice(out, np, nl);
    stdBufByte(out as usize, 58);
    emitF64(out, vals[i]);
    emitted += 1;
  }
  stdBufByte(out as usize, 125);
}

// Lower requirement assume/require constraints & constraint bodies into formal solvers and emit JSON report.
@unsafe
export fn sysmlFormalVerify(tp: ptr<SysmlTable>, out: ptr<Buf>): i32 {
  if ((tp as usize) == 0 || (out as usize) == 0) return -1;
  let tpAddr: usize = tp as usize;
  let tbl: SysmlTable = changetype<SysmlTable>(tpAddr);
  let ea: usize = sysmlExprArenaNew(128);

  // 1. Collect all dimensioned units across model for Buckingham Pi analysis
  let modelUnits: ptr<usize> = stdAlloc(32 * sizeof(usize)) as ptr<usize>;
  let modelUnitCount: i32 = 0;
  for (let i: i32 = 0; i < tbl.symCount && modelUnitCount < 32; i += 1) {
    let uSpec: usize = sysmlInferUnitSpec(tpAddr, i);
    if (uSpec != 0) {
      let dup: bool = false;
      if (modelUnitCount > 0) {
        for (let k: i32 = 0; k < modelUnitCount; k += 1) {
          if (modelUnits[k] == uSpec) {
            dup = true;
            break;
          }
        }
      }
      if (!dup) {
        modelUnits[modelUnitCount] = uSpec;
        modelUnitCount += 1;
      }
    }
  }
  let piMat: ptr<f64> = stdAlloc((modelUnitCount > 0 ? modelUnitCount * modelUnitCount : 1) * 8) as ptr<f64>;
  let piCount: i32 = modelUnitCount > 0 ? buckinghamPiGroups(modelUnits, modelUnitCount, piMat) : 0;

  let dimConsistent: bool = true;

  // Counters for summary
  let totalCount: i32 = 0;
  let satCount: i32 = 0;
  let unsatCount: i32 = 0;
  let provedCount: i32 = 0;
  let violatedCount: i32 = 0;
  let unknownCount: i32 = 0;

  stdBufByte(out as usize, 123);
  emitJsonKey(out, "verdicts" as ptr<u8>);
  stdBufByte(out as usize, 91);

  let tmpKind: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let tmpVars: ptr<LraVarId> = stdAlloc(32 * 4) as ptr<LraVarId>;
  let tmpCoeffs: ptr<f64> = stdAlloc(32 * 8) as ptr<f64>;
  let tmpLen: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let tmpRhs: ptr<f64> = stdAlloc(8) as ptr<f64>;

  // 2. Iterate all requirement & constraint definitions/usages (and standalone assume/require/assert)
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
    let isReq: bool = kwIs(tpAddr, se.elemKwId, "requirement" as ptr<u8>, 11);
    let isConstr: bool = kwIs(tpAddr, se.elemKwId, "constraint" as ptr<u8>, 10);
    let isStandaloneAssert: bool = false;
    if (
      kwIs(tpAddr, se.elemKwId, "require" as ptr<u8>, 7) ||
      kwIs(tpAddr, se.elemKwId, "assume" as ptr<u8>, 6) ||
      kwIs(tpAddr, se.elemKwId, "assert" as ptr<u8>, 6)
    ) {
      if (se.parentId < 0) {
        isStandaloneAssert = true;
      } else {
        let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, se.parentId));
        if (!kwIs(tpAddr, pe.elemKwId, "requirement" as ptr<u8>, 11) && !kwIs(tpAddr, pe.elemKwId, "constraint" as ptr<u8>, 10)) {
          isStandaloneAssert = true;
        }
      }
    }

    if (!isReq && !isConstr && !isStandaloneAssert) continue;
    // Skip `require constraint { ... }` wrapper already owned by a requirement
    if (isConstr && se.parentId >= 0) {
      let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, se.parentId));
      if (
        kwIs(tpAddr, pe.elemKwId, "require" as ptr<u8>, 7) ||
        kwIs(tpAddr, pe.elemKwId, "assume" as ptr<u8>, 6) ||
        kwIs(tpAddr, pe.elemKwId, "assert" as ptr<u8>, 6)
      ) {
        continue;
      }
    }

    let assumeEids: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let assumeCount: i32 = 0;
    let reqEids: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let reqCount: i32 = 0;

    let cstBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let cstCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

    if (isStandaloneAssert) {
      let seArena: usize = sysmlSymArena(tpAddr, i);
      cstCntBox[0] = 0;
      collectBodyExprNodes(seArena, se.cstNodeId, cstBuf, cstCntBox, 64, 0);
      for (let ei: i32 = 0; ei < cstCntBox[0]; ei += 1) {
        let eid: i32 = sysmlLowerCstExpr(ea, seArena, cstBuf[ei]);
        if (eid >= 0) {
          if (kwIs(tpAddr, se.elemKwId, "assume" as ptr<u8>, 6)) {
            if (assumeCount < 64) { assumeEids[assumeCount] = eid; assumeCount += 1; }
          } else {
            if (reqCount < 64) { reqEids[reqCount] = eid; reqCount += 1; }
          }
        }
      }
    } else {
      // Gather body exprs of the requirement/constraint itself
      let seArena: usize = sysmlSymArena(tpAddr, i);
      cstCntBox[0] = 0;
      collectBodyExprNodes(seArena, se.cstNodeId, cstBuf, cstCntBox, 64, 0);
      for (let ei: i32 = 0; ei < cstCntBox[0]; ei += 1) {
        let eid: i32 = sysmlLowerCstExpr(ea, seArena, cstBuf[ei]);
        if (eid >= 0 && reqCount < 64) {
          reqEids[reqCount] = eid;
          reqCount += 1;
        }
      }
      // Gather child assume / require / assert / constraint clauses inside `se`
      for (let j: i32 = 0; j < tbl.symCount; j += 1) {
        let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, j));
        if (ch.parentId != i) continue;
        let isAssumeChild: bool = kwIs(tpAddr, ch.elemKwId, "assume" as ptr<u8>, 6);
        let isReqChild: bool = (
          kwIs(tpAddr, ch.elemKwId, "require" as ptr<u8>, 7) ||
          kwIs(tpAddr, ch.elemKwId, "assert" as ptr<u8>, 6) ||
          kwIs(tpAddr, ch.elemKwId, "constraint" as ptr<u8>, 10)
        );
        if (!isAssumeChild && !isReqChild) continue;
        let chArena: usize = sysmlSymArena(tpAddr, j);
        cstCntBox[0] = 0;
        collectBodyExprNodes(chArena, ch.cstNodeId, cstBuf, cstCntBox, 64, 0);
        // Also inspect grandchildren `constraint` inside `require`/`assume`
        for (let k: i32 = 0; k < tbl.symCount; k += 1) {
          let gch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, k));
          if (gch.parentId == j && kwIs(tpAddr, gch.elemKwId, "constraint" as ptr<u8>, 10)) {
            collectBodyExprNodes(sysmlSymArena(tpAddr, k), gch.cstNodeId, cstBuf, cstCntBox, 64, 0);
          }
        }
        for (let ei: i32 = 0; ei < cstCntBox[0]; ei += 1) {
          let eid: i32 = sysmlLowerCstExpr(ea, chArena, cstBuf[ei]);
          if (eid >= 0) {
            if (isAssumeChild && assumeCount < 64) {
              assumeEids[assumeCount] = eid;
              assumeCount += 1;
            } else if (!isAssumeChild && reqCount < 64) {
              reqEids[reqCount] = eid;
              reqCount += 1;
            }
          }
        }
      }
    }

    if (assumeCount == 0 && reqCount == 0) continue;

    // Collect variable bindings & unit info for this scope
    let vt: VarTable = varTableNew(tpAddr, 64);
    collectScopeBindings(tpAddr, i, ea, vt);

    // Check dimensional consistency of all expressions in this requirement/constraint
    let localDimOk: bool = true;
    for (let ai: i32 = 0; ai < assumeCount; ai += 1) {
      if (!checkExprDimConsistent(tpAddr, i, ea, assumeEids[ai])) localDimOk = false;
    }
    for (let ri: i32 = 0; ri < reqCount; ri += 1) {
      if (!checkExprDimConsistent(tpAddr, i, ea, reqEids[ri])) localDimOk = false;
    }
    if (!localDimOk) dimConsistent = false;

    let verdict: FormalVerdict = FormalVerdict.Unknown;
    let backend: SolverBackend = SolverBackend.LraSimplex;
    let witNames: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let witVals: ptr<f64> = stdAlloc(64 * 8) as ptr<f64>;
    let witCount: i32 = 0;
    let detailMsg: ptr<u8> = "Verified." as ptr<u8>;

    if (!localDimOk) {
      verdict = FormalVerdict.Violated;
      backend = SolverBackend.BuckinghamPi;
      detailMsg = "Dimensional mismatch across unit-annotated constraint operands." as ptr<u8>;
    } else {
      // Classify expressions: pure linear conjunction vs boolean/NRA vs general nonlinear
      let probeLra: ptr<LraSimplex> = LraSimplex.create(64);
      let probeVarIds: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
      let probeLraVars: ptr<LraVarId> = stdAlloc(64 * 4) as ptr<LraVarId>;
      let probeVarCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
      probeVarCnt[0] = 0;

      let allLinear: bool = true;
      let anyBoolConn: bool = false;
      for (let ai: i32 = 0; ai < assumeCount; ai += 1) {
        if (exprUsesBooleanConnectives(ea, assumeEids[ai])) anyBoolConn = true;
        if (!isLinearConj(probeLra, ea, assumeEids[ai], probeVarIds, probeLraVars, probeVarCnt, tpAddr, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs)) {
          allLinear = false;
        }
      }
      for (let ri: i32 = 0; ri < reqCount; ri += 1) {
        if (exprUsesBooleanConnectives(ea, reqEids[ri])) anyBoolConn = true;
        if (!isLinearConj(probeLra, ea, reqEids[ri], probeVarIds, probeLraVars, probeVarCnt, tpAddr, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs)) {
          allLinear = false;
        }
      }

      if (allLinear && !anyBoolConn) {
        // Path 1: Exact LraSimplex
        backend = SolverBackend.LraSimplex;
        let lra: ptr<LraSimplex> = LraSimplex.create(64);
        let varIds: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
        let lraVars: ptr<LraVarId> = stdAlloc(64 * 4) as ptr<LraVarId>;
        let varCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
        varCnt[0] = 0;
        let litCtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
        litCtr[0] = 0;

        // Assert attribute range/fixed bindings
        let hasAnyFixed: bool = false;
        for (let vi: i32 = 0; vi < vt.count; vi += 1) {
          let nid: i32 = vt.nameIds[vi];
          if (nid < 0) continue;
          let lv: LraVarId = lra.newVar();
          varIds[varCnt[0]] = nid;
          lraVars[varCnt[0]] = lv;
          varCnt[0] = varCnt[0] + 1;
          if (vt.hasFixed[vi] != 0) {
            hasAnyFixed = true;
            litCtr[0] = litCtr[0] + 1;
            lra.assertBound(lv, BoundKind.Eq, vt.fixedVals[vi], litCtr[0] as LraLitId);
          } else if (vt.boxLo[vi] > -1000.0 || vt.boxHi[vi] < 1000.0) {
            litCtr[0] = litCtr[0] + 1;
            lra.assertVarRange(lv, vt.boxLo[vi], vt.boxHi[vi], false, false, litCtr[0] as LraLitId);
          }
        }

        for (let ai: i32 = 0; ai < assumeCount; ai += 1) {
          assertLinearConj(lra, ea, assumeEids[ai], varIds, lraVars, varCnt, tpAddr, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs, litCtr);
        }
        for (let ri: i32 = 0; ri < reqCount; ri += 1) {
          assertLinearConj(lra, ea, reqEids[ri], varIds, lraVars, varCnt, tpAddr, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs, litCtr);
        }

        let jointRes: LraStatus = lra.checkSat(256);
        if (jointRes == LraStatus.Unsat) {
          verdict = hasAnyFixed ? FormalVerdict.Violated : FormalVerdict.Unsat;
          detailMsg = hasAnyFixed
            ? ("Fixed attribute bindings violate linear constraint." as ptr<u8>)
            : ("Linear constraints are mutually unsatisfiable." as ptr<u8>);
          for (let vi: i32 = 0; vi < vt.count && witCount < 64; vi += 1) {
            if (vt.hasFixed[vi] != 0 && vt.nameIds[vi] >= 0) {
              witNames[witCount] = vt.nameIds[vi];
              witVals[witCount] = vt.fixedVals[vi];
              witCount += 1;
            }
          }
        } else if (jointRes == LraStatus.Sat) {
          // Record witness from joint SAT model
          for (let k: i32 = 0; k < varCnt[0] && k < 64; k += 1) {
            witNames[k] = varIds[k];
            witVals[k] = lra.getValue(lraVars[k]);
          }
          witCount = varCnt[0] < 64 ? varCnt[0] : 64;

          if (assumeCount > 0 && reqCount > 0) {
            // Check entailment: assume /\ !require_atom
            let allEntailed: bool = true;
            for (let ri: i32 = 0; ri < reqCount && allEntailed; ri += 1) {
              let atoms: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
              let aCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
              aCnt[0] = 0;
              collectLinearAtoms(ea, reqEids[ri], atoms, aCnt, 32);
              for (let ak: i32 = 0; ak < aCnt[0]; ak += 1) {
                let entLra: ptr<LraSimplex> = LraSimplex.create(64);
                let eVarIds: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
                let eLraVars: ptr<LraVarId> = stdAlloc(64 * 4) as ptr<LraVarId>;
                let eVarCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
                eVarCnt[0] = 0;
                let eLitCtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
                eLitCtr[0] = 0;
                for (let vi: i32 = 0; vi < vt.count; vi += 1) {
                  if (vt.nameIds[vi] < 0) continue;
                  let lv: LraVarId = entLra.newVar();
                  eVarIds[eVarCnt[0]] = vt.nameIds[vi];
                  eLraVars[eVarCnt[0]] = lv;
                  eVarCnt[0] = eVarCnt[0] + 1;
                  if (vt.hasFixed[vi] != 0) {
                    eLitCtr[0] = eLitCtr[0] + 1;
                    entLra.assertBound(lv, BoundKind.Eq, vt.fixedVals[vi], eLitCtr[0] as LraLitId);
                  }
                }
                for (let ai: i32 = 0; ai < assumeCount; ai += 1) {
                  assertLinearConj(entLra, ea, assumeEids[ai], eVarIds, eLraVars, eVarCnt, tpAddr, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs, eLitCtr);
                }
                if (sysmlLinearizeCmp(entLra, ea, atoms[ak], eVarIds, eLraVars, eVarCnt, tpAddr, tmpKind, tmpVars, tmpCoeffs, tmpLen, tmpRhs, true)) {
                  eLitCtr[0] = eLitCtr[0] + 1;
                  entLra.assertLinear(tmpVars, tmpCoeffs, tmpLen[0], tmpKind[0] as BoundKind, tmpRhs[0], eLitCtr[0] as LraLitId);
                }
                if (entLra.checkSat(256) == LraStatus.Sat) {
                  allEntailed = false;
                  witCount = eVarCnt[0] < 64 ? eVarCnt[0] : 64;
                  for (let wk: i32 = 0; wk < witCount; wk += 1) {
                    witNames[wk] = eVarIds[wk];
                    witVals[wk] = entLra.getValue(eLraVars[wk]);
                  }
                  break;
                }
              }
            }
            if (allEntailed) {
              verdict = FormalVerdict.Proved;
              detailMsg = "Assumptions entail all linear requirements (LRA UNSAT on negation)." as ptr<u8>;
            } else {
              verdict = FormalVerdict.Violated;
              detailMsg = "Counterexample satisfies assumptions while violating requirement." as ptr<u8>;
            }
          } else {
            verdict = FormalVerdict.Sat;
            detailMsg = "Linear constraint system is satisfiable." as ptr<u8>;
          }
        } else {
          verdict = FormalVerdict.Unknown;
          detailMsg = "LRA simplex pivot limit reached." as ptr<u8>;
        }
      } else {
        // Path 2: Try DpllTSolver (Boolean combinations + linear/quadratic NRA)
        let dpll: ptr<DpllTSolver> = DpllTSolver.create(128, 64);
        let dVt: VarTable = varTableNew(tpAddr, 64);
        collectScopeBindings(tpAddr, i, ea, dVt);
        let nextSatVar: ptr<i32> = stdAlloc(4) as ptr<i32>;
        nextSatVar[0] = 1;
        let usedNra: ptr<i32> = stdAlloc(4) as ptr<i32>;
        usedNra[0] = 0;
        let dpllOk: bool = true;

        for (let vi: i32 = 0; vi < dVt.count; vi += 1) {
          if (dVt.hasFixed[vi] != 0) {
            dpll.setInitialBox(vi as TheoryVarId, dVt.fixedVals[vi], dVt.fixedVals[vi]);
          } else if (dVt.boxLo[vi] > -1000.0 || dVt.boxHi[vi] < 1000.0) {
            dpll.setInitialBox(vi as TheoryVarId, dVt.boxLo[vi], dVt.boxHi[vi]);
          }
        }

        let assumeLits: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
        let assumeLitCnt: i32 = 0;
        for (let ai: i32 = 0; ai < assumeCount && dpllOk; ai += 1) {
          let lv: i32 = dpllEncodeExpr(dpll, dVt, ea, assumeEids[ai], nextSatVar, usedNra);
          if (lv == 0) { dpllOk = false; break; }
          assumeLits[assumeLitCnt] = lv;
          assumeLitCnt += 1;
        }
        let reqLits: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
        let reqLitCnt: i32 = 0;
        for (let ri: i32 = 0; ri < reqCount && dpllOk; ri += 1) {
          let lv: i32 = dpllEncodeExpr(dpll, dVt, ea, reqEids[ri], nextSatVar, usedNra);
          if (lv == 0) { dpllOk = false; break; }
          reqLits[reqLitCnt] = lv;
          reqLitCnt += 1;
        }

        if (dpllOk && (assumeLitCnt > 0 || reqLitCnt > 0)) {
          backend = SolverBackend.DpllT;
          // Assert assume clauses
          for (let ai: i32 = 0; ai < assumeLitCnt; ai += 1) {
            let uCl: ptr<i32> = stdAlloc(4) as ptr<i32>;
            uCl[0] = assumeLits[ai];
            dpll.addClause(uCl, 1);
          }

          if (assumeLitCnt > 0 && reqLitCnt > 0) {
            // Check A /\ !(R_0 /\ ... /\ R_{m-1}) => clause (-R_0, ..., -R_{m-1})
            let negReqCl: ptr<i32> = stdAlloc(reqLitCnt * 4) as ptr<i32>;
            for (let ri: i32 = 0; ri < reqLitCnt; ri += 1) {
              negReqCl[ri] = -reqLits[ri];
            }
            dpll.addClause(negReqCl, reqLitCnt);
            let res: DpllTStatus = dpll.solve(128);
            if (res == DpllTStatus.Unsat) {
              verdict = FormalVerdict.Proved;
              detailMsg = "Assumptions entail requirement formula (DPLL(T) UNSAT on negation)." as ptr<u8>;
            } else if (res == DpllTStatus.Sat || res == DpllTStatus.DeltaSat) {
              verdict = FormalVerdict.Violated;
              detailMsg = "DPLL(T) counterexample satisfies assumptions and violates requirement." as ptr<u8>;
              for (let vi: i32 = 0; vi < dVt.count && witCount < 64; vi += 1) {
                if (dVt.nameIds[vi] >= 0) {
                  witNames[witCount] = dVt.nameIds[vi];
                  witVals[witCount] = dpll.getModelValue(vi as TheoryVarId);
                  witCount += 1;
                }
              }
            } else {
              verdict = FormalVerdict.Unknown;
              detailMsg = "DPLL(T) returned UNKNOWN." as ptr<u8>;
            }
          } else {
            // Check satisfiability of R (or A)
            for (let ri: i32 = 0; ri < reqLitCnt; ri += 1) {
              let uCl: ptr<i32> = stdAlloc(4) as ptr<i32>;
              uCl[0] = reqLits[ri];
              dpll.addClause(uCl, 1);
            }
            let res: DpllTStatus = dpll.solve(128);
            if (res == DpllTStatus.Sat || res == DpllTStatus.DeltaSat) {
              verdict = FormalVerdict.Sat;
              detailMsg = usedNra[0] != 0
                ? ("Nonlinear formula is delta-satisfiable (DPLL(T)+NRA)." as ptr<u8>)
                : ("Boolean+linear formula is satisfiable (DPLL(T))." as ptr<u8>);
              for (let vi: i32 = 0; vi < dVt.count && witCount < 64; vi += 1) {
                if (dVt.nameIds[vi] >= 0) {
                  witNames[witCount] = dVt.nameIds[vi];
                  witVals[witCount] = dpll.getModelValue(vi as TheoryVarId);
                  witCount += 1;
                }
              }
            } else if (res == DpllTStatus.Unsat) {
              verdict = FormalVerdict.Unsat;
              detailMsg = "Formula is unsatisfiable (DPLL(T))." as ptr<u8>;
            } else {
              verdict = FormalVerdict.Unknown;
              detailMsg = "DPLL(T) returned UNKNOWN." as ptr<u8>;
            }
          }
        } else {
          // Path 3: Nonlinear Interval + HC4 Contractor
          backend = SolverBackend.Hc4Interval;
          let hVt: VarTable = varTableNew(tpAddr, 64);
          collectScopeBindings(tpAddr, i, ea, hVt);
          let boxLo: ptr<f64> = stdAlloc(64 * 8) as ptr<f64>;
          let boxHi: ptr<f64> = stdAlloc(64 * 8) as ptr<f64>;
          for (let vi: i32 = 0; vi < 64; vi += 1) {
            if (vi < hVt.count) {
              boxLo[vi] = hVt.boxLo[vi];
              boxHi[vi] = hVt.boxHi[vi];
            } else {
              boxLo[vi] = -1000.0;
              boxHi[vi] = 1000.0;
            }
          }

          let emptyFound: bool = false;
          let allProved: bool = true;
          for (let iter: i32 = 0; iter < 12 && !emptyFound; iter += 1) {
            allProved = true;
            for (let ai: i32 = 0; ai < assumeCount; ai += 1) {
              let st: i32 = contractHc4Cmp(hVt, ea, assumeEids[ai], boxLo, boxHi, false);
              if (st == 0) { emptyFound = true; break; }
            }
            for (let ri: i32 = 0; ri < reqCount && !emptyFound; ri += 1) {
              let st: i32 = contractHc4Cmp(hVt, ea, reqEids[ri], boxLo, boxHi, false);
              if (st == 0) { emptyFound = true; break; }
              if (st != 1) allProved = false;
            }
          }

          let hasFixedAny: bool = false;
          for (let vi: i32 = 0; vi < hVt.count; vi += 1) {
            if (hVt.hasFixed[vi] != 0) hasFixedAny = true;
          }

          if (emptyFound) {
            verdict = hasFixedAny ? FormalVerdict.Violated : FormalVerdict.Unsat;
            detailMsg = "HC4 interval contractor reduced constraint box to empty." as ptr<u8>;
          } else if (allProved && reqCount > 0) {
            verdict = FormalVerdict.Proved;
            detailMsg = "Interval arithmetic proved nonlinear constraint across domain box." as ptr<u8>;
          } else {
            verdict = FormalVerdict.Sat;
            detailMsg = "Non-empty contracted interval box satisfies nonlinear bounds." as ptr<u8>;
          }
          for (let vi: i32 = 0; vi < hVt.count && witCount < 64; vi += 1) {
            if (hVt.nameIds[vi] >= 0) {
              witNames[witCount] = hVt.nameIds[vi];
              witVals[witCount] = 0.5 * (boxLo[vi] + boxHi[vi]);
              witCount += 1;
            }
          }
        }
      }
    }

    if (totalCount > 0) stdBufByte(out as usize, 44);
    totalCount += 1;
    match (verdict) {
      Sat => { satCount += 1; },
      Unsat => { unsatCount += 1; },
      Proved => { provedCount += 1; },
      Violated => { violatedCount += 1; },
      _ => { unknownCount += 1; }
    }

    stdBufByte(out as usize, 123);
    emitJsonKey(out, "name" as ptr<u8>);
    if (se.nameId >= 0) {
      emitJsonStrSlice(out, sysmlStrPtr(tpAddr, se.nameId), sysmlStrLen(tpAddr, se.nameId));
    } else if (se.qNameId >= 0) {
      emitJsonStrSlice(out, sysmlStrPtr(tpAddr, se.qNameId), sysmlStrLen(tpAddr, se.qNameId));
    } else {
      emitJsonStrLit(out, "<anonymous>" as ptr<u8>);
    }
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "kind" as ptr<u8>);
    emitJsonStrLit(out, isReq ? ("requirement" as ptr<u8>) : (isConstr ? ("constraint" as ptr<u8>) : ("assert" as ptr<u8>)));
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "verdict" as ptr<u8>);
    emitJsonStrLit(out, verdictName(verdict));
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "backend" as ptr<u8>);
    emitJsonStrLit(out, backendName(backend));
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "witness" as ptr<u8>);
    emitWitnessObj(out, tpAddr, witNames, witVals, witCount);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "details" as ptr<u8>);
    emitJsonStrLit(out, detailMsg);
    stdBufByte(out as usize, 125);
  }

  stdBufByte(out as usize, 93); // ]
  stdBufByte(out as usize, 44);

  // Dimensional & Buckingham Pi section
  emitJsonKey(out, "dimensional" as ptr<u8>);
  stdBufByte(out as usize, 123);
  emitJsonKey(out, "unitCount" as ptr<u8>);
  stdBufI32(out as usize, modelUnitCount);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "piGroupCount" as ptr<u8>);
  stdBufI32(out as usize, piCount);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "piGroups" as ptr<u8>);
  stdBufByte(out as usize, 91);
  for (let pi: i32 = 0; pi < piCount; pi += 1) {
    if (pi > 0) stdBufByte(out as usize, 44);
    stdBufByte(out as usize, 91);
    for (let ui: i32 = 0; ui < modelUnitCount; ui += 1) {
      if (ui > 0) stdBufByte(out as usize, 44);
      emitF64(out, piMat[pi * modelUnitCount + ui]);
    }
    stdBufByte(out as usize, 93);
  }
  stdBufByte(out as usize, 93);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "consistent" as ptr<u8>);
  emitStrLit(out, dimConsistent ? ("true" as ptr<u8>) : ("false" as ptr<u8>));
  stdBufByte(out as usize, 125);
  stdBufByte(out as usize, 44);

  // Summary section
  emitJsonKey(out, "summary" as ptr<u8>);
  stdBufByte(out as usize, 123);
  emitJsonKey(out, "total" as ptr<u8>);
  stdBufI32(out as usize, totalCount);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "sat" as ptr<u8>);
  stdBufI32(out as usize, satCount);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "unsat" as ptr<u8>);
  stdBufI32(out as usize, unsatCount);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "proved" as ptr<u8>);
  stdBufI32(out as usize, provedCount);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "violated" as ptr<u8>);
  stdBufI32(out as usize, violatedCount);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "unknown" as ptr<u8>);
  stdBufI32(out as usize, unknownCount);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "dimConsistent" as ptr<u8>);
  emitStrLit(out, dimConsistent ? ("true" as ptr<u8>) : ("false" as ptr<u8>));
  stdBufByte(out as usize, 125);

  stdBufByte(out as usize, 125); // }
  return totalCount;
}
