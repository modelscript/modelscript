// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 / KerML Constant, SI Unit-Converting, Multiplicity, & `calc` Evaluator.
// Pure GC-free linear-memory ModelScript with Salsa memoization via SysmlTable.qdbPtr.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import {
  absF64,
  cosF64,
  expF64,
  fmax,
  fmin,
  log10F64,
  logF64,
  powF64,
  roundF64,
  sinF64,
  sqrtF64,
  tanF64,
  truncF64,
} from "../../std/math/elementary";
import { floorF64 } from "../../std/math/ad-dual-unboxed";
import { stdBufByte, stdBufI32, stdBufStr } from "../../std/text/buf";
import {
  queryBeginCompute,
  queryCheckMemo,
  queryEndCompute,
  queryMemoValPtr,
} from "../../std/incremental/query";
import {
  UnitSpec,
  unitCompatible,
  unitConvert,
  unitFromSI,
  unitLookup,
  unitNewDim,
  unitToSI,
} from "../../std/units/units";
import { CST_ANON_LIST, CstArena, CstNode, cstNodePtr } from "../../dsl/linear-cst";
import {
  CST_R_ARG_LIST,
  CST_R_BARE_FEATURE,
  CST_R_BLOCK_BODY,
  CST_R_CALL_ARG,
  CST_R_EXPR,
  CST_R_MULTIPLICITY,
  CST_R_NAMESPACE_MEMBER,
  CST_R_STMT_END,
  CST_R_USAGE_DECL,
  CST_R_VIS_DECL,
  cstField_hi,
  cstField_lo,
  sysmlGlrIsNamedRule,
} from "./glr-tables";
import {
  SYF_IN,
  SYF_OUT,
  SYM_DEF,
  SYM_USAGE,
  SysmlSymEntry,
  SysmlTable,
  sysmlIntern,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "./indexer";
import {
  SE_BIN,
  SE_BOOL,
  SE_CALL,
  SE_IDENT,
  SE_IF,
  SE_MEMBER,
  SE_NUM,
  SE_STR,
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
  SOP_MOD,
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
  sysmlExprArenaNew,
  sysmlExprPtr,
  sysmlLowerCstExpr,
} from "./expr-ir";
import { sysmlDeclaredUnitSpec, sysmlQueryResolve, sysmlResolveMember } from "./queries";

export const Q_SYSML_EVAL_ATTR: i32 = 10;

const MAX_EVAL_DEPTH: i32 = 32;
const MAX_CYCLE_DEPTH: i32 = 32;
const MAX_CALC_ENV: i32 = 64;

export enum SysmlEvalErr {
  Ok = 0,
  InvalidExpr = 1,
  Unresolved = 2,
  Cycle = 3,
  DivZero = 4,
  UnitMismatch = 5,
  CallError = 6,
}

export struct SysmlEvalVal {
  ok: i32;
  val: f64;
  dispVal: f64;
  unitPtr: usize;
  hasUnit: i32;
  dimM: i32;
  dimKg: i32;
  dimS: i32;
  dimA: i32;
  dimK: i32;
  dimMol: i32;
  dimCd: i32;
  isBool: i32;
  errCode: i32;
}

@inline
function clearEvalVal(out: ptr<SysmlEvalVal>, err: i32): void {
  if ((out as usize) == 0) return;
  let v: SysmlEvalVal = changetype<SysmlEvalVal>(out as usize);
  v.ok = 0;
  v.val = 0.0;
  v.dispVal = 0.0;
  v.unitPtr = 0;
  v.hasUnit = 0;
  v.dimM = 0;
  v.dimKg = 0;
  v.dimS = 0;
  v.dimA = 0;
  v.dimK = 0;
  v.dimMol = 0;
  v.dimCd = 0;
  v.isBool = 0;
  v.errCode = err;
}

@inline
function copyEvalVal(dst: ptr<SysmlEvalVal>, src: ptr<SysmlEvalVal>): void {
  if ((dst as usize) == 0 || (src as usize) == 0 || (dst as usize) == (src as usize)) return;
  let d: SysmlEvalVal = changetype<SysmlEvalVal>(dst as usize);
  let s: SysmlEvalVal = changetype<SysmlEvalVal>(src as usize);
  d.ok = s.ok;
  d.val = s.val;
  d.dispVal = s.dispVal;
  d.unitPtr = s.unitPtr;
  d.hasUnit = s.hasUnit;
  d.dimM = s.dimM;
  d.dimKg = s.dimKg;
  d.dimS = s.dimS;
  d.dimA = s.dimA;
  d.dimK = s.dimK;
  d.dimMol = s.dimMol;
  d.dimCd = s.dimCd;
  d.isBool = s.isBool;
  d.errCode = s.errCode;
}

@inline
function setDimsFromUnit(v: SysmlEvalVal, uPtr: usize): void {
  v.unitPtr = uPtr;
  if (uPtr == 0) {
    v.hasUnit = 0;
    v.dimM = 0;
    v.dimKg = 0;
    v.dimS = 0;
    v.dimA = 0;
    v.dimK = 0;
    v.dimMol = 0;
    v.dimCd = 0;
    return;
  }
  let u: UnitSpec = changetype<UnitSpec>(uPtr);
  v.hasUnit = 1;
  v.dimM = u.m;
  v.dimKg = u.kg;
  v.dimS = u.s;
  v.dimA = u.a;
  v.dimK = u.k;
  v.dimMol = u.mol;
  v.dimCd = u.cd;
}

@inline
function dimsAreZero(m: i32, kg: i32, s: i32, a: i32, k: i32, mol: i32, cd: i32): bool {
  return m == 0 && kg == 0 && s == 0 && a == 0 && k == 0 && mol == 0 && cd == 0;
}

@inline
function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

@unsafe
function isCalcReturnSym(tp: usize, symIdx: i32, ch: SysmlSymEntry): bool {
  if ((ch.flags & SYF_OUT) != 0) return true;
  if (kwIs(tp, ch.elemKwId, "return" as ptr<u8>, 6)) return true;
  let aPtr: usize = sysmlSymArena(tp, symIdx);
  if (aPtr == 0) return false;
  let srcPtr: usize = changetype<CstArena>(aPtr).srcPtr;
  if (srcPtr == 0) return false;
  let s: i32 = ch.startByte;
  let e: i32 = ch.endByte;
  while (s < e && (load<u8>(srcPtr + (s as usize)) as i32) <= 32) s += 1;
  if (s + 6 <= e && stdSliceEq(srcPtr + (s as usize), 6, "return" as usize, 6)) {
    if (s + 6 == e) return true;
    let nx: i32 = load<u8>(srcPtr + ((s + 6) as usize)) as i32;
    return nx <= 32 || nx == 58 || nx == 61;
  }
  return false;
}

// Extended SI / SysML unit lookup covering unitLookup plus extra common prefixes/notations
export fn sysmlEvalLookupUnit(p: usize, len: i32): usize {
  if (p == 0 || len <= 0) return 0;
  let direct: usize = unitLookup(p, len);
  if (direct != 0) return direct;

  if (stdSliceEq(p, len, "km/h" as usize, 4) || stdSliceEq(p, len, "kph" as usize, 3)) {
    return unitNewDim(1, 0, -1, 0, 0, 0, 0, 1000.0 / 3600.0);
  }
  if (stdSliceEq(p, len, "m/s^2" as usize, 5)) return unitLookup("m/s2" as usize, 4);
  if (stdSliceEq(p, len, "m^2" as usize, 3)) return unitLookup("m2" as usize, 2);
  if (stdSliceEq(p, len, "m^3" as usize, 3)) return unitLookup("m3" as usize, 2);
  if (stdSliceEq(p, len, "N*m" as usize, 3)) return unitLookup("N.m" as usize, 3);
  if (stdSliceEq(p, len, "kN" as usize, 2)) return unitNewDim(1, 1, -2, 0, 0, 0, 0, 1000.0);
  if (stdSliceEq(p, len, "MN" as usize, 2)) return unitNewDim(1, 1, -2, 0, 0, 0, 0, 1000000.0);
  if (stdSliceEq(p, len, "kJ" as usize, 2)) return unitNewDim(2, 1, -2, 0, 0, 0, 0, 1000.0);
  if (stdSliceEq(p, len, "MJ" as usize, 2)) return unitNewDim(2, 1, -2, 0, 0, 0, 0, 1000000.0);
  if (stdSliceEq(p, len, "MW" as usize, 2)) return unitNewDim(2, 1, -3, 0, 0, 0, 0, 1000000.0);
  if (stdSliceEq(p, len, "GW" as usize, 2)) return unitNewDim(2, 1, -3, 0, 0, 0, 0, 1000000000.0);
  if (stdSliceEq(p, len, "MPa" as usize, 3)) return unitNewDim(-1, 1, -2, 0, 0, 0, 0, 1000000.0);
  if (stdSliceEq(p, len, "GPa" as usize, 3)) return unitNewDim(-1, 1, -2, 0, 0, 0, 0, 1000000000.0);
  if (stdSliceEq(p, len, "um" as usize, 2)) return unitNewDim(1, 0, 0, 0, 0, 0, 0, 0.000001);
  if (stdSliceEq(p, len, "nm" as usize, 2)) return unitNewDim(1, 0, 0, 0, 0, 0, 0, 0.000000001);
  if (stdSliceEq(p, len, "mg" as usize, 2)) return unitNewDim(0, 1, 0, 0, 0, 0, 0, 0.000001);
  if (stdSliceEq(p, len, "t" as usize, 1)) return unitNewDim(0, 1, 0, 0, 0, 0, 0, 1000.0);
  if (stdSliceEq(p, len, "us" as usize, 2)) return unitNewDim(0, 0, 1, 0, 0, 0, 0, 0.000001);
  if (stdSliceEq(p, len, "ns" as usize, 2)) return unitNewDim(0, 0, 1, 0, 0, 0, 0, 0.000000001);
  if (stdSliceEq(p, len, "L" as usize, 1) || stdSliceEq(p, len, "l" as usize, 1)) {
    return unitNewDim(3, 0, 0, 0, 0, 0, 0, 0.001);
  }
  if (stdSliceEq(p, len, "kWh" as usize, 3)) return unitNewDim(2, 1, -2, 0, 0, 0, 0, 3600000.0);
  if (stdSliceEq(p, len, "kHz" as usize, 3)) return unitNewDim(0, 0, -1, 0, 0, 0, 0, 1000.0);
  if (stdSliceEq(p, len, "MHz" as usize, 3)) return unitNewDim(0, 0, -1, 0, 0, 0, 0, 1000000.0);
  if (stdSliceEq(p, len, "GHz" as usize, 3)) return unitNewDim(0, 0, -1, 0, 0, 0, 0, 1000000000.0);
  return 0;
}

// Convert evaluated value into a target UnitSpec using unitConvert / unitFromSI
export fn sysmlEvalConvertUnit(vPtr: ptr<SysmlEvalVal>, targetUnitPtr: usize): f64 {
  if ((vPtr as usize) == 0) return 0.0;
  let v: SysmlEvalVal = changetype<SysmlEvalVal>(vPtr as usize);
  if (targetUnitPtr == 0) return v.val;
  if (v.unitPtr != 0 && unitCompatible(v.unitPtr, targetUnitPtr)) {
    return unitConvert(v.unitPtr, targetUnitPtr, v.dispVal);
  }
  return unitFromSI(targetUnitPtr, v.val);
}

// Format canonical SI unit name/exponents for a UnitSpec into a StdBuf
export fn sysmlEvalFormatUnit(uPtr: usize, outBuf: usize): void {
  if (uPtr == 0 || outBuf == 0) return;
  let u: UnitSpec = changetype<UnitSpec>(uPtr);
  if (u.namePtr != 0 && u.nameLen > 0) {
    for (let i: i32 = 0; i < u.nameLen; i += 1) {
      stdBufByte(outBuf, load<u8>(u.namePtr + (i as usize)) as i32);
    }
    return;
  }
  let m: i32 = u.m;
  let kg: i32 = u.kg;
  let s: i32 = u.s;
  let a: i32 = u.a;
  let k: i32 = u.k;
  let mol: i32 = u.mol;
  let cd: i32 = u.cd;

  if (m == 1 && kg == 0 && s == 0 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "m" as ptr<u8>); return; }
  if (m == 0 && kg == 1 && s == 0 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "kg" as ptr<u8>); return; }
  if (m == 0 && kg == 0 && s == 1 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "s" as ptr<u8>); return; }
  if (m == 0 && kg == 0 && s == 0 && a == 1 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "A" as ptr<u8>); return; }
  if (m == 0 && kg == 0 && s == 0 && a == 0 && k == 1 && mol == 0 && cd == 0) { stdBufStr(outBuf, "K" as ptr<u8>); return; }
  if (m == 1 && kg == 0 && s == -1 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "m/s" as ptr<u8>); return; }
  if (m == 1 && kg == 0 && s == -2 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "m/s2" as ptr<u8>); return; }
  if (m == 1 && kg == 1 && s == -2 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "N" as ptr<u8>); return; }
  if (m == 2 && kg == 1 && s == -2 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "J" as ptr<u8>); return; }
  if (m == 2 && kg == 1 && s == -3 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "W" as ptr<u8>); return; }
  if (m == -1 && kg == 1 && s == -2 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "Pa" as ptr<u8>); return; }
  if (m == 0 && kg == 0 && s == -1 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "Hz" as ptr<u8>); return; }
  if (m == 2 && kg == 0 && s == 0 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "m2" as ptr<u8>); return; }
  if (m == 3 && kg == 0 && s == 0 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "m3" as ptr<u8>); return; }
  if (m == 2 && kg == 1 && s == -3 && a == -1 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "V" as ptr<u8>); return; }
  if (m == 2 && kg == 1 && s == -3 && a == -2 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "Ohm" as ptr<u8>); return; }
  if (m == 0 && kg == 0 && s == 1 && a == 1 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "C" as ptr<u8>); return; }
  if (m == -2 && kg == -1 && s == 4 && a == 2 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "F" as ptr<u8>); return; }
  if (m == 2 && kg == 1 && s == -2 && a == -2 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "H" as ptr<u8>); return; }
  if (m == 2 && kg == 1 && s == -2 && a == -1 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "Wb" as ptr<u8>); return; }
  if (m == 0 && kg == 1 && s == -2 && a == -1 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "T" as ptr<u8>); return; }
  if (m == 2 && kg == 0 && s == -2 && a == 0 && k == 0 && mol == 0 && cd == 0) { stdBufStr(outBuf, "m2/s2" as ptr<u8>); return; }

  let first: bool = true;
  if (m != 0) { stdBufStr(outBuf, "m" as ptr<u8>); if (m != 1) { stdBufByte(outBuf, 94); stdBufI32(outBuf, m); } first = false; }
  if (kg != 0) { if (!first) stdBufByte(outBuf, 46); stdBufStr(outBuf, "kg" as ptr<u8>); if (kg != 1) { stdBufByte(outBuf, 94); stdBufI32(outBuf, kg); } first = false; }
  if (s != 0) { if (!first) stdBufByte(outBuf, 46); stdBufStr(outBuf, "s" as ptr<u8>); if (s != 1) { stdBufByte(outBuf, 94); stdBufI32(outBuf, s); } first = false; }
  if (a != 0) { if (!first) stdBufByte(outBuf, 46); stdBufStr(outBuf, "A" as ptr<u8>); if (a != 1) { stdBufByte(outBuf, 94); stdBufI32(outBuf, a); } first = false; }
  if (k != 0) { if (!first) stdBufByte(outBuf, 46); stdBufStr(outBuf, "K" as ptr<u8>); if (k != 1) { stdBufByte(outBuf, 94); stdBufI32(outBuf, k); } first = false; }
  if (mol != 0) { if (!first) stdBufByte(outBuf, 46); stdBufStr(outBuf, "mol" as ptr<u8>); if (mol != 1) { stdBufByte(outBuf, 94); stdBufI32(outBuf, mol); } first = false; }
  if (cd != 0) { if (!first) stdBufByte(outBuf, 46); stdBufStr(outBuf, "cd" as ptr<u8>); if (cd != 1) { stdBufByte(outBuf, 94); stdBufI32(outBuf, cd); } }
}

@unsafe
function canonicalSIUnit(m: i32, kg: i32, s: i32, a: i32, k: i32, mol: i32, cd: i32): usize {
  if (dimsAreZero(m, kg, s, a, k, mol, cd)) return unitLookup("1" as usize, 1);
  if (m == 1 && kg == 0 && s == 0 && a == 0 && k == 0 && mol == 0 && cd == 0) return unitLookup("m" as usize, 1);
  if (m == 0 && kg == 1 && s == 0 && a == 0 && k == 0 && mol == 0 && cd == 0) return unitLookup("kg" as usize, 2);
  if (m == 0 && kg == 0 && s == 1 && a == 0 && k == 0 && mol == 0 && cd == 0) return unitLookup("s" as usize, 1);
  if (m == 0 && kg == 0 && s == 0 && a == 1 && k == 0 && mol == 0 && cd == 0) return unitLookup("A" as usize, 1);
  if (m == 0 && kg == 0 && s == 0 && a == 0 && k == 1 && mol == 0 && cd == 0) return unitLookup("K" as usize, 1);
  if (m == 0 && kg == 0 && s == 0 && a == 0 && k == 0 && mol == 1 && cd == 0) return unitLookup("mol" as usize, 3);
  if (m == 0 && kg == 0 && s == 0 && a == 0 && k == 0 && mol == 0 && cd == 1) return unitLookup("cd" as usize, 2);
  if (m == 1 && kg == 0 && s == -1 && a == 0 && k == 0 && mol == 0 && cd == 0) return unitLookup("m/s" as usize, 3);
  if (m == 1 && kg == 0 && s == -2 && a == 0 && k == 0 && mol == 0 && cd == 0) return unitLookup("m/s2" as usize, 4);
  if (m == 1 && kg == 1 && s == -2 && a == 0 && k == 0 && mol == 0 && cd == 0) return unitLookup("N" as usize, 1);
  if (m == 2 && kg == 1 && s == -2 && a == 0 && k == 0 && mol == 0 && cd == 0) return unitLookup("J" as usize, 1);
  if (m == 2 && kg == 1 && s == -3 && a == 0 && k == 0 && mol == 0 && cd == 0) return unitLookup("W" as usize, 1);
  if (m == -1 && kg == 1 && s == -2 && a == 0 && k == 0 && mol == 0 && cd == 0) return unitLookup("Pa" as usize, 2);
  if (m == 0 && kg == 0 && s == -1 && a == 0 && k == 0 && mol == 0 && cd == 0) return unitLookup("Hz" as usize, 2);
  if (m == 2 && kg == 0 && s == 0 && a == 0 && k == 0 && mol == 0 && cd == 0) return unitLookup("m2" as usize, 2);
  if (m == 3 && kg == 0 && s == 0 && a == 0 && k == 0 && mol == 0 && cd == 0) return unitLookup("m3" as usize, 2);
  if (m == 2 && kg == 1 && s == -3 && a == -1 && k == 0 && mol == 0 && cd == 0) return unitLookup("V" as usize, 1);
  if (m == 2 && kg == 1 && s == -3 && a == -2 && k == 0 && mol == 0 && cd == 0) return unitLookup("Ohm" as usize, 3);
  if (m == 0 && kg == 0 && s == 1 && a == 1 && k == 0 && mol == 0 && cd == 0) return unitLookup("C" as usize, 1);
  if (m == -2 && kg == -1 && s == 4 && a == 2 && k == 0 && mol == 0 && cd == 0) return unitLookup("F" as usize, 1);
  if (m == 2 && kg == 1 && s == -2 && a == -2 && k == 0 && mol == 0 && cd == 0) return unitLookup("H" as usize, 1);
  if (m == 2 && kg == 1 && s == -2 && a == -1 && k == 0 && mol == 0 && cd == 0) return unitLookup("Wb" as usize, 2);
  if (m == 0 && kg == 1 && s == -2 && a == -1 && k == 0 && mol == 0 && cd == 0) return unitLookup("T" as usize, 1);
  return unitNewDim(m, kg, s, a, k, mol, cd, 1.0);
}

@unsafe
function isInCycleStack(stk: ptr<i32>, cnt: i32, symId: i32): bool {
  for (let i: i32 = 0; i < cnt; i += 1) {
    if (stk[i] == symId) return true;
  }
  return false;
}

@unsafe
function findCallArgListInSpan(
  arenaPtr: usize,
  nodeId: i32,
  callStart: i32,
  callEnd: i32,
  depth: i32
): i32 {
  if (arenaPtr == 0 || nodeId < 0 || depth > 32) return -1;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (cn.end < callStart || cn.start > callEnd) return -1;
  if (cn.kind == CST_R_ARG_LIST && cn.start >= callStart && cn.end <= callEnd) {
    return nodeId;
  }
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    let hit: i32 = findCallArgListInSpan(arenaPtr, ch, callStart, callEnd, depth + 1);
    if (hit >= 0) return hit;
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  return -1;
}

@unsafe
function collectCallArgCsts(
  arenaPtr: usize,
  nodeId: i32,
  outExprs: ptr<i32>,
  outNamePtrs: ptr<usize>,
  outNameLens: ptr<i32>,
  cntPtr: ptr<i32>,
  cap: i32,
  depth: i32
): void {
  if (arenaPtr == 0 || nodeId < 0 || depth > 16 || cntPtr[0] >= cap) return;
  let ca: CstArena = changetype<CstArena>(arenaPtr);
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (cn.kind == CST_R_CALL_ARG) {
    let e0: i32 = -1;
    let e1: i32 = -1;
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      let chn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
      if (chn.kind == CST_R_EXPR) {
        if (e0 < 0) e0 = ch;
        else e1 = ch;
      }
      ch = chn.nextSibling;
    }
    let idx: i32 = cntPtr[0];
    if (e1 >= 0 && e0 >= 0) {
      let en0: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, e0));
      let s: i32 = en0.start;
      let e: i32 = en0.end;
      while (s < e && (load<u8>(ca.srcPtr + (s as usize)) as i32) <= 32) s += 1;
      while (e > s && (load<u8>(ca.srcPtr + ((e - 1) as usize)) as i32) <= 32) e -= 1;
      outNamePtrs[idx] = ca.srcPtr + (s as usize);
      outNameLens[idx] = e - s;
      outExprs[idx] = e1;
      cntPtr[0] = idx + 1;
    } else if (e0 >= 0) {
      outNamePtrs[idx] = 0;
      outNameLens[idx] = 0;
      outExprs[idx] = e0;
      cntPtr[0] = idx + 1;
    }
    return;
  }
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    collectCallArgCsts(arenaPtr, ch, outExprs, outNamePtrs, outNameLens, cntPtr, cap, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
}

@unsafe
function findCalcBlockBody(arenaPtr: usize, nodeId: i32, depth: i32): i32 {
  if (arenaPtr == 0 || nodeId < 0 || depth > 8) return -1;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (cn.kind == CST_R_BLOCK_BODY) return nodeId;
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    let chn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
    if (chn.kind == CST_R_BLOCK_BODY) return ch;
    if (chn.kind == CST_R_STMT_END || chn.kind == CST_ANON_LIST || (chn.firstChild >= 0 && !sysmlGlrIsNamedRule(chn.kind))) {
      let hit: i32 = findCalcBlockBody(arenaPtr, ch, depth + 1);
      if (hit >= 0) return hit;
    }
    ch = chn.nextSibling;
  }
  return -1;
}

@unsafe
function findTrailingCalcExprCst(arenaPtr: usize, bodyCstId: i32): i32 {
  if (arenaPtr == 0 || bodyCstId < 0) return -1;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, bodyCstId));
  let lastExpr: i32 = -1;
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    let chn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
    if (chn.kind == CST_R_EXPR) {
      lastExpr = ch;
    } else if (chn.kind == CST_R_NAMESPACE_MEMBER || chn.kind == CST_ANON_LIST) {
      let sub: i32 = chn.firstChild;
      while (sub >= 0) {
        let sn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, sub));
        if (sn.kind == CST_R_EXPR) lastExpr = sub;
        else if (sn.kind == CST_R_VIS_DECL || sn.kind == CST_R_BARE_FEATURE) {
          // Check if bare feature is actually an expression statement with no rel/mult
        }
        sub = sn.nextSibling;
      }
    }
    ch = chn.nextSibling;
  }
  return lastExpr;
}

@unsafe
function evalBuiltinMathCall(
  namePtr: usize,
  nameLen: i32,
  args: ptr<SysmlEvalVal>,
  argCnt: i32,
  outVal: ptr<SysmlEvalVal>
): bool {
  if (namePtr == 0 || nameLen <= 0 || argCnt <= 0) return false;
  let a0: SysmlEvalVal = changetype<SysmlEvalVal>((args as usize));
  let x: f64 = a0.val;

  if (stdSliceEq(namePtr, nameLen, "abs" as usize, 3)) {
    copyEvalVal(outVal, args);
    changetype<SysmlEvalVal>(outVal as usize).val = absF64(x);
    changetype<SysmlEvalVal>(outVal as usize).dispVal = absF64(a0.dispVal);
    return true;
  }
  if (stdSliceEq(namePtr, nameLen, "sqrt" as usize, 4)) {
    clearEvalVal(outVal, SysmlEvalErr.Ok as i32);
    let r: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);
    if (x < 0.0) { r.errCode = SysmlEvalErr.InvalidExpr as i32; return true; }
    r.ok = 1;
    r.val = sqrtF64(x);
    if (a0.hasUnit != 0 && (a0.dimM & 1) == 0 && (a0.dimKg & 1) == 0 && (a0.dimS & 1) == 0 && (a0.dimA & 1) == 0) {
      let m2: i32 = a0.dimM / 2;
      let kg2: i32 = a0.dimKg / 2;
      let s2: i32 = a0.dimS / 2;
      let a2: i32 = a0.dimA / 2;
      let k2: i32 = a0.dimK / 2;
      let mol2: i32 = a0.dimMol / 2;
      let cd2: i32 = a0.dimCd / 2;
      if (!dimsAreZero(m2, kg2, s2, a2, k2, mol2, cd2)) {
        setDimsFromUnit(r, unitNewDim(m2, kg2, s2, a2, k2, mol2, cd2, 1.0));
      }
    }
    r.dispVal = r.val;
    return true;
  }
  if (stdSliceEq(namePtr, nameLen, "sin" as usize, 3)) {
    clearEvalVal(outVal, SysmlEvalErr.Ok as i32);
    let r: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);
    r.ok = 1; r.val = sinF64(x); r.dispVal = r.val;
    return true;
  }
  if (stdSliceEq(namePtr, nameLen, "cos" as usize, 3)) {
    clearEvalVal(outVal, SysmlEvalErr.Ok as i32);
    let r: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);
    r.ok = 1; r.val = cosF64(x); r.dispVal = r.val;
    return true;
  }
  if (stdSliceEq(namePtr, nameLen, "tan" as usize, 3)) {
    clearEvalVal(outVal, SysmlEvalErr.Ok as i32);
    let r: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);
    r.ok = 1; r.val = tanF64(x); r.dispVal = r.val;
    return true;
  }
  if (stdSliceEq(namePtr, nameLen, "exp" as usize, 3)) {
    clearEvalVal(outVal, SysmlEvalErr.Ok as i32);
    let r: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);
    r.ok = 1; r.val = expF64(x); r.dispVal = r.val;
    return true;
  }
  if (stdSliceEq(namePtr, nameLen, "log" as usize, 3) || stdSliceEq(namePtr, nameLen, "ln" as usize, 2)) {
    clearEvalVal(outVal, SysmlEvalErr.Ok as i32);
    let r: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);
    if (x <= 0.0) { r.errCode = SysmlEvalErr.InvalidExpr as i32; return true; }
    r.ok = 1; r.val = logF64(x); r.dispVal = r.val;
    return true;
  }
  if (stdSliceEq(namePtr, nameLen, "log10" as usize, 5)) {
    clearEvalVal(outVal, SysmlEvalErr.Ok as i32);
    let r: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);
    if (x <= 0.0) { r.errCode = SysmlEvalErr.InvalidExpr as i32; return true; }
    r.ok = 1; r.val = log10F64(x); r.dispVal = r.val;
    return true;
  }
  if (stdSliceEq(namePtr, nameLen, "floor" as usize, 5)) {
    copyEvalVal(outVal, args);
    let r: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);
    r.val = floorF64(x); r.dispVal = r.val;
    return true;
  }
  if (stdSliceEq(namePtr, nameLen, "round" as usize, 5)) {
    copyEvalVal(outVal, args);
    let r: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);
    r.val = roundF64(x); r.dispVal = r.val;
    return true;
  }
  if (argCnt >= 2) {
    let a1: SysmlEvalVal = changetype<SysmlEvalVal>((args as usize) + (sizeof(SysmlEvalVal) as usize));
    if (stdSliceEq(namePtr, nameLen, "min" as usize, 3)) {
      copyEvalVal(outVal, x <= a1.val ? args : ((args as usize) + (sizeof(SysmlEvalVal) as usize)) as ptr<SysmlEvalVal>);
      return true;
    }
    if (stdSliceEq(namePtr, nameLen, "max" as usize, 3)) {
      copyEvalVal(outVal, x >= a1.val ? args : ((args as usize) + (sizeof(SysmlEvalVal) as usize)) as ptr<SysmlEvalVal>);
      return true;
    }
    if (stdSliceEq(namePtr, nameLen, "pow" as usize, 3)) {
      clearEvalVal(outVal, SysmlEvalErr.Ok as i32);
      let r: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);
      r.ok = 1; r.val = powF64(x, a1.val); r.dispVal = r.val;
      return true;
    }
  }
  return false;
}

@unsafe
function resolveMemberSymRec(
  tp: usize,
  scopeSym: i32,
  ea: usize,
  eid: i32,
  depth: i32
): i32 {
  if (tp == 0 || ea == 0 || eid < 0 || depth > 16) return -1;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_IDENT) {
    if (en.textPtr == 0 || en.textLen <= 0) return -1;
    let id: i32 = sysmlIntern(tp, en.textPtr, en.textLen);
    return sysmlQueryResolve(tp, scopeSym, id);
  }
  if (en.kind == SE_MEMBER) {
    let baseSym: i32 = resolveMemberSymRec(tp, scopeSym, ea, en.left, depth + 1);
    if (baseSym < 0 || en.textPtr == 0 || en.textLen <= 0) return -1;
    let mId: i32 = sysmlIntern(tp, en.textPtr, en.textLen);
    return sysmlResolveMember(tp, baseSym, mId);
  }
  return -1;
}

@unsafe
function evalLoweredExprRec(
  tp: usize,
  scopeSym: i32,
  cstArenaPtr: usize,
  rootCstId: i32,
  ea: usize,
  eid: i32,
  envNames: ptr<i32>,
  envVals: ptr<f64>,
  envCount: i32,
  cycStk: ptr<i32>,
  cycDepth: i32,
  exprDepth: i32,
  outVal: ptr<SysmlEvalVal>
): i32 {
  if (ea == 0 || eid < 0 || exprDepth > MAX_EVAL_DEPTH) {
    clearEvalVal(outVal, SysmlEvalErr.InvalidExpr as i32);
    return 0;
  }
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  let ov: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);

  match (n.kind) {
    SE_NUM => {
      clearEvalVal(outVal, SysmlEvalErr.Ok as i32);
      ov.ok = 1;
      ov.val = n.numVal;
      ov.dispVal = n.numVal;
      return 1;
    }
    SE_BOOL => {
      clearEvalVal(outVal, SysmlEvalErr.Ok as i32);
      ov.ok = 1;
      ov.val = n.boolVal != 0 ? 1.0 : 0.0;
      ov.dispVal = ov.val;
      ov.isBool = 1;
      return 1;
    }
    SE_UNIT => {
      let okIn: i32 = evalLoweredExprRec(
        tp, scopeSym, cstArenaPtr, rootCstId, ea, n.left,
        envNames, envVals, envCount, cycStk, cycDepth, exprDepth + 1, outVal
      );
      if (okIn == 0) return 0;
      if (n.textPtr != 0 && n.textLen > 0) {
        let uPtr: usize = sysmlEvalLookupUnit(n.textPtr, n.textLen);
        if (uPtr != 0) {
          if (ov.hasUnit == 0) {
            let siVal: f64 = unitToSI(uPtr, ov.val);
            ov.dispVal = ov.val;
            ov.val = siVal;
            setDimsFromUnit(ov, uPtr);
          } else if (unitCompatible(ov.unitPtr, uPtr)) {
            ov.dispVal = unitFromSI(uPtr, ov.val);
            setDimsFromUnit(ov, uPtr);
          } else {
            clearEvalVal(outVal, SysmlEvalErr.UnitMismatch as i32);
            return 0;
          }
        }
      }
      return 1;
    }
    SE_IDENT => {
      if (n.textPtr == 0 || n.textLen <= 0) {
        clearEvalVal(outVal, SysmlEvalErr.InvalidExpr as i32);
        return 0;
      }
      if (tp != 0) {
        let identId: i32 = sysmlIntern(tp, n.textPtr, n.textLen);
        if ((envNames as usize) != 0 && (envVals as usize) != 0 && envCount > 0) {
          for (let i: i32 = 0; i < envCount; i += 1) {
            if (envNames[i] == identId) {
              clearEvalVal(outVal, SysmlEvalErr.Ok as i32);
              ov.ok = 1;
              ov.val = envVals[i];
              ov.dispVal = envVals[i];
              // Inherit declared unit if parameter symbol exists in scope
              let pSym: i32 = sysmlQueryResolve(tp, scopeSym, identId);
              if (pSym >= 0) {
                let pu: usize = sysmlDeclaredUnitSpec(tp, pSym);
                if (pu != 0) setDimsFromUnit(ov, pu);
              }
              return 1;
            }
          }
        }
        let targetSym: i32 = sysmlQueryResolve(tp, scopeSym, identId);
        if (targetSym >= 0) {
          if (envCount > 0) {
            let te: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, targetSym));
            if (te.parentId == scopeSym && te.valCstId >= 0 && !isInCycleStack(cycStk, cycDepth, targetSym) && cycDepth < MAX_CYCLE_DEPTH) {
              let nextStk: ptr<i32> = stdAlloc(MAX_CYCLE_DEPTH * 4) as ptr<i32>;
              for (let k: i32 = 0; k < cycDepth; k += 1) nextStk[k] = cycStk[k];
              nextStk[cycDepth] = targetSym;
              let okSib: i32 = evalExprRec(tp, scopeSym, te.valCstId, envNames, envVals, envCount, nextStk, cycDepth + 1, outVal);
              if (okSib != 0) applyDeclaredUnit(tp, targetSym, outVal);
              return okSib;
            }
          }
          return evalAttrRec(tp, targetSym, cycStk, cycDepth, outVal);
        }
      }
      clearEvalVal(outVal, SysmlEvalErr.Unresolved as i32);
      return 0;
    }
    SE_MEMBER => {
      if (tp == 0) {
        clearEvalVal(outVal, SysmlEvalErr.Unresolved as i32);
        return 0;
      }
      let targetSym: i32 = resolveMemberSymRec(tp, scopeSym, ea, eid, 0);
      if (targetSym >= 0) {
        return evalAttrRec(tp, targetSym, cycStk, cycDepth, outVal);
      }
      clearEvalVal(outVal, SysmlEvalErr.Unresolved as i32);
      return 0;
    }
    SE_UNARY => {
      let okIn: i32 = evalLoweredExprRec(
        tp, scopeSym, cstArenaPtr, rootCstId, ea, n.left,
        envNames, envVals, envCount, cycStk, cycDepth, exprDepth + 1, outVal
      );
      if (okIn == 0) return 0;
      if (n.op == SOP_NEG) {
        ov.val = -ov.val;
        ov.dispVal = -ov.dispVal;
        return 1;
      }
      if (n.op == SOP_NOT) {
        ov.val = ov.val == 0.0 ? 1.0 : 0.0;
        ov.dispVal = ov.val;
        ov.isBool = 1;
        setDimsFromUnit(ov, 0);
        return 1;
      }
      return 1;
    }
    SE_IF => {
      let condPtr: usize = stdAlloc(sizeof(SysmlEvalVal));
      let okC: i32 = evalLoweredExprRec(
        tp, scopeSym, cstArenaPtr, rootCstId, ea, n.left,
        envNames, envVals, envCount, cycStk, cycDepth, exprDepth + 1, condPtr as ptr<SysmlEvalVal>
      );
      if (okC == 0) {
        copyEvalVal(outVal, condPtr as ptr<SysmlEvalVal>);
        return 0;
      }
      let cv: SysmlEvalVal = changetype<SysmlEvalVal>(condPtr);
      let branchId: i32 = cv.val != 0.0 ? n.right : n.extra;
      return evalLoweredExprRec(
        tp, scopeSym, cstArenaPtr, rootCstId, ea, branchId,
        envNames, envVals, envCount, cycStk, cycDepth, exprDepth + 1, outVal
      );
    }
    SE_BIN => {
      let lvPtr: usize = stdAlloc(sizeof(SysmlEvalVal));
      let rvPtr: usize = stdAlloc(sizeof(SysmlEvalVal));
      let okL: i32 = evalLoweredExprRec(
        tp, scopeSym, cstArenaPtr, rootCstId, ea, n.left,
        envNames, envVals, envCount, cycStk, cycDepth, exprDepth + 1, lvPtr as ptr<SysmlEvalVal>
      );
      if (okL == 0) {
        copyEvalVal(outVal, lvPtr as ptr<SysmlEvalVal>);
        return 0;
      }
      let okR: i32 = evalLoweredExprRec(
        tp, scopeSym, cstArenaPtr, rootCstId, ea, n.right,
        envNames, envVals, envCount, cycStk, cycDepth, exprDepth + 1, rvPtr as ptr<SysmlEvalVal>
      );
      if (okR == 0) {
        copyEvalVal(outVal, rvPtr as ptr<SysmlEvalVal>);
        return 0;
      }
      let lv: SysmlEvalVal = changetype<SysmlEvalVal>(lvPtr);
      let rv: SysmlEvalVal = changetype<SysmlEvalVal>(rvPtr);
      clearEvalVal(outVal, SysmlEvalErr.Ok as i32);

      if (n.op == SOP_ADD || n.op == SOP_SUB) {
        if (lv.hasUnit != 0 && rv.hasUnit != 0 && !unitCompatible(lv.unitPtr, rv.unitPtr)) {
          ov.errCode = SysmlEvalErr.UnitMismatch as i32;
          return 0;
        }
        ov.ok = 1;
        ov.val = n.op == SOP_ADD ? (lv.val + rv.val) : (lv.val - rv.val);
        let chosenU: usize = lv.unitPtr != 0 ? lv.unitPtr : rv.unitPtr;
        if (chosenU != 0) {
          let resU: usize = chosenU;
          if (lv.hasUnit != 0 && rv.hasUnit != 0 && lv.unitPtr != rv.unitPtr) {
            let cu: UnitSpec = changetype<UnitSpec>(chosenU);
            resU = canonicalSIUnit(cu.m, cu.kg, cu.s, cu.a, cu.k, cu.mol, cu.cd);
          }
          setDimsFromUnit(ov, resU);
          ov.dispVal = unitFromSI(resU, ov.val);
        } else {
          ov.dispVal = ov.val;
        }
        return 1;
      }

      if (n.op == SOP_MUL) {
        ov.ok = 1;
        ov.val = lv.val * rv.val;
        if (lv.hasUnit != 0 || rv.hasUnit != 0) {
          let m: i32 = lv.dimM + rv.dimM;
          let kg: i32 = lv.dimKg + rv.dimKg;
          let s: i32 = lv.dimS + rv.dimS;
          let a: i32 = lv.dimA + rv.dimA;
          let k: i32 = lv.dimK + rv.dimK;
          let mol: i32 = lv.dimMol + rv.dimMol;
          let cd: i32 = lv.dimCd + rv.dimCd;
          if (!dimsAreZero(m, kg, s, a, k, mol, cd)) {
            setDimsFromUnit(ov, unitNewDim(m, kg, s, a, k, mol, cd, 1.0));
          }
        }
        ov.dispVal = ov.val;
        return 1;
      }

      if (n.op == SOP_DIV) {
        if (rv.val == 0.0) {
          ov.errCode = SysmlEvalErr.DivZero as i32;
          return 0;
        }
        ov.ok = 1;
        ov.val = lv.val / rv.val;
        if (lv.hasUnit != 0 || rv.hasUnit != 0) {
          let m: i32 = lv.dimM - rv.dimM;
          let kg: i32 = lv.dimKg - rv.dimKg;
          let s: i32 = lv.dimS - rv.dimS;
          let a: i32 = lv.dimA - rv.dimA;
          let k: i32 = lv.dimK - rv.dimK;
          let mol: i32 = lv.dimMol - rv.dimMol;
          let cd: i32 = lv.dimCd - rv.dimCd;
          if (!dimsAreZero(m, kg, s, a, k, mol, cd)) {
            setDimsFromUnit(ov, unitNewDim(m, kg, s, a, k, mol, cd, 1.0));
          }
        }
        ov.dispVal = ov.val;
        return 1;
      }

      if (n.op == SOP_MOD) {
        if (rv.val == 0.0) {
          ov.errCode = SysmlEvalErr.DivZero as i32;
          return 0;
        }
        ov.ok = 1;
        let q: f64 = truncF64(lv.val / rv.val);
        ov.val = lv.val - q * rv.val;
        if (lv.unitPtr != 0) {
          setDimsFromUnit(ov, lv.unitPtr);
          ov.dispVal = unitFromSI(lv.unitPtr, ov.val);
        } else {
          ov.dispVal = ov.val;
        }
        return 1;
      }

      if (n.op == SOP_POW) {
        ov.ok = 1;
        ov.val = powF64(lv.val, rv.val);
        if (lv.hasUnit != 0) {
          let expI: i32 = rv.val as i32;
          if ((expI as f64) == rv.val) {
            let m: i32 = lv.dimM * expI;
            let kg: i32 = lv.dimKg * expI;
            let s: i32 = lv.dimS * expI;
            let a: i32 = lv.dimA * expI;
            let k: i32 = lv.dimK * expI;
            let mol: i32 = lv.dimMol * expI;
            let cd: i32 = lv.dimCd * expI;
            if (!dimsAreZero(m, kg, s, a, k, mol, cd)) {
              setDimsFromUnit(ov, unitNewDim(m, kg, s, a, k, mol, cd, 1.0));
            }
          }
        }
        ov.dispVal = ov.val;
        return 1;
      }

      if (n.op >= SOP_EQ && n.op <= SOP_GE) {
        if (lv.hasUnit != 0 && rv.hasUnit != 0 && !unitCompatible(lv.unitPtr, rv.unitPtr)) {
          ov.errCode = SysmlEvalErr.UnitMismatch as i32;
          return 0;
        }
        let res: bool = false;
        match (n.op) {
          SOP_EQ => { res = lv.val == rv.val; }
          SOP_NEQ => { res = lv.val != rv.val; }
          SOP_LT => { res = lv.val < rv.val; }
          SOP_LE => { res = lv.val <= rv.val; }
          SOP_GT => { res = lv.val > rv.val; }
          SOP_GE => { res = lv.val >= rv.val; }
          _ => { res = false; }
        }
        ov.ok = 1;
        ov.isBool = 1;
        ov.val = res ? 1.0 : 0.0;
        ov.dispVal = ov.val;
        return 1;
      }

      if (n.op == SOP_AND || n.op == SOP_OR || n.op == SOP_XOR || n.op == SOP_IMPLIES) {
        let lb: bool = lv.val != 0.0;
        let rb: bool = rv.val != 0.0;
        let res: bool = false;
        match (n.op) {
          SOP_AND => { res = lb && rb; }
          SOP_OR => { res = lb || rb; }
          SOP_XOR => { res = lb != rb; }
          SOP_IMPLIES => { res = (!lb) || rb; }
          _ => { res = false; }
        }
        ov.ok = 1;
        ov.isBool = 1;
        ov.val = res ? 1.0 : 0.0;
        ov.dispVal = ov.val;
        return 1;
      }

      ov.errCode = SysmlEvalErr.InvalidExpr as i32;
      return 0;
    }
    SE_CALL => {
      if (n.textPtr == 0 || n.textLen <= 0) {
        clearEvalVal(outVal, SysmlEvalErr.CallError as i32);
        return 0;
      }
      let argCap: i32 = 16;
      let argValsBuf: ptr<SysmlEvalVal> = stdAlloc(argCap * sizeof(SysmlEvalVal)) as ptr<SysmlEvalVal>;
      let argFloats: ptr<f64> = stdAlloc(argCap * 8) as ptr<f64>;
      let argNamePtrs: ptr<usize> = stdAlloc(argCap * sizeof(usize)) as ptr<usize>;
      let argNameLens: ptr<i32> = stdAlloc(argCap * 4) as ptr<i32>;
      let argCnt: i32 = 0;

      // Prefer CST arg_list extraction so >2 arguments and named args `p = expr` work seamlessly
      let alCst: i32 = cstArenaPtr != 0 ? findCallArgListInSpan(cstArenaPtr, rootCstId, n.start, n.end, 0) : -1;
      if (alCst >= 0) {
        let argCsts: ptr<i32> = stdAlloc(argCap * 4) as ptr<i32>;
        let cntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
        cntBox[0] = 0;
        collectCallArgCsts(cstArenaPtr, alCst, argCsts, argNamePtrs, argNameLens, cntBox, argCap, 0);
        let rawCnt: i32 = cntBox[0];
        for (let i: i32 = 0; i < rawCnt; i += 1) {
          let dstV: ptr<SysmlEvalVal> = ((argValsBuf as usize) + ((i * sizeof(SysmlEvalVal)) as usize)) as ptr<SysmlEvalVal>;
          let subEid: i32 = sysmlLowerCstExpr(ea, cstArenaPtr, argCsts[i]);
          let okA: i32 = evalLoweredExprRec(
            tp, scopeSym, cstArenaPtr, argCsts[i], ea, subEid,
            envNames, envVals, envCount, cycStk, cycDepth, exprDepth + 1, dstV
          );
          if (okA == 0) {
            copyEvalVal(outVal, dstV);
            return 0;
          }
          argFloats[i] = changetype<SysmlEvalVal>(dstV as usize).val;
          argCnt += 1;
        }
      } else {
        if (n.left >= 0) {
          let dst0: ptr<SysmlEvalVal> = argValsBuf;
          let ok0: i32 = evalLoweredExprRec(
            tp, scopeSym, cstArenaPtr, rootCstId, ea, n.left,
            envNames, envVals, envCount, cycStk, cycDepth, exprDepth + 1, dst0
          );
          if (ok0 == 0) { copyEvalVal(outVal, dst0); return 0; }
          argFloats[0] = changetype<SysmlEvalVal>(dst0 as usize).val;
          argNamePtrs[0] = 0;
          argNameLens[0] = 0;
          argCnt = 1;
        }
        if (n.right >= 0) {
          let dst1: ptr<SysmlEvalVal> = ((argValsBuf as usize) + (sizeof(SysmlEvalVal) as usize)) as ptr<SysmlEvalVal>;
          let ok1: i32 = evalLoweredExprRec(
            tp, scopeSym, cstArenaPtr, rootCstId, ea, n.right,
            envNames, envVals, envCount, cycStk, cycDepth, exprDepth + 1, dst1
          );
          if (ok1 == 0) { copyEvalVal(outVal, dst1); return 0; }
          argFloats[1] = changetype<SysmlEvalVal>(dst1 as usize).val;
          argNamePtrs[1] = 0;
          argNameLens[1] = 0;
          argCnt = 2;
        }
      }

      if (evalBuiltinMathCall(n.textPtr, n.textLen, argValsBuf, argCnt, outVal)) {
        return changetype<SysmlEvalVal>(outVal as usize).ok;
      }

      if (tp != 0) {
        let calleeId: i32 = sysmlIntern(tp, n.textPtr, n.textLen);
        let calcSym: i32 = sysmlQueryResolve(tp, scopeSym, calleeId);
        if (calcSym >= 0) {
          return evalCalcNamedRec(tp, calcSym, argNamePtrs, argNameLens, argFloats, argCnt, cycStk, cycDepth, outVal);
        }
      }
      clearEvalVal(outVal, SysmlEvalErr.CallError as i32);
      return 0;
    }
    _ => {
      clearEvalVal(outVal, SysmlEvalErr.InvalidExpr as i32);
      return 0;
    }
  }
}

@unsafe
function evalCalcNamedRec(
  tp: usize,
  calcSym: i32,
  argNamePtrs: ptr<usize>,
  argNameLens: ptr<i32>,
  argVals: ptr<f64>,
  argCount: i32,
  cycStk: ptr<i32>,
  cycDepth: i32,
  outVal: ptr<SysmlEvalVal>
): i32 {
  if (tp == 0 || calcSym < 0) {
    clearEvalVal(outVal, SysmlEvalErr.CallError as i32);
    return 0;
  }
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  if (calcSym >= tbl.symCount) {
    clearEvalVal(outVal, SysmlEvalErr.CallError as i32);
    return 0;
  }
  if (isInCycleStack(cycStk, cycDepth, calcSym) || cycDepth >= MAX_CYCLE_DEPTH) {
    clearEvalVal(outVal, SysmlEvalErr.Cycle as i32);
    return 0;
  }

  let nextStk: ptr<i32> = stdAlloc(MAX_CYCLE_DEPTH * 4) as ptr<i32>;
  for (let i: i32 = 0; i < cycDepth; i += 1) nextStk[i] = cycStk[i];
  nextStk[cycDepth] = calcSym;
  let nextDepth: i32 = cycDepth + 1;

  let envNames: ptr<i32> = stdAlloc(MAX_CALC_ENV * 4) as ptr<i32>;
  let envVals: ptr<f64> = stdAlloc(MAX_CALC_ENV * 8) as ptr<f64>;
  let envCnt: i32 = 0;

  let inParamIdx: i32 = 0;
  let inParamSyms: ptr<i32> = stdAlloc(MAX_CALC_ENV * 4) as ptr<i32>;
  let inParamCnt: i32 = 0;
  let hasExplicitIn: bool = false;

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (ch.parentId != calcSym || ch.nameId < 0) continue;
    if ((ch.flags & SYF_IN) != 0) {
      hasExplicitIn = true;
      if (inParamCnt < MAX_CALC_ENV) {
        inParamSyms[inParamCnt] = i;
        inParamCnt += 1;
      }
    }
  }
  // Fallback if calc parameters didn't specify `in` keyword explicitly
  if (!hasExplicitIn) {
    for (let i: i32 = 0; i < tbl.symCount; i += 1) {
      let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
      if (ch.parentId != calcSym || ch.nameId < 0) continue;
      if (isCalcReturnSym(tp, i, ch)) continue;
      if (ch.valCstId < 0 && inParamCnt < MAX_CALC_ENV) {
        inParamSyms[inParamCnt] = i;
        inParamCnt += 1;
      }
    }
  }

  // Bind positional and named arguments onto calc `in` parameters
  let boundMask: ptr<i32> = stdAlloc(MAX_CALC_ENV * 4) as ptr<i32>;
  for (let i: i32 = 0; i < inParamCnt; i += 1) boundMask[i] = 0;

  let posCursor: i32 = 0;
  for (let a: i32 = 0; a < argCount; a += 1) {
    let np: usize = (argNamePtrs as usize) != 0 ? argNamePtrs[a] : 0;
    let nl: i32 = (argNameLens as usize) != 0 ? argNameLens[a] : 0;
    if (np != 0 && nl > 0) {
      let argId: i32 = sysmlIntern(tp, np, nl);
      for (let p: i32 = 0; p < inParamCnt; p += 1) {
        let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, inParamSyms[p]));
        if (pe.nameId == argId && envCnt < MAX_CALC_ENV) {
          envNames[envCnt] = pe.nameId;
          envVals[envCnt] = argVals[a];
          envCnt += 1;
          boundMask[p] = 1;
          break;
        }
      }
    } else {
      while (posCursor < inParamCnt && boundMask[posCursor] != 0) posCursor += 1;
      if (posCursor < inParamCnt && envCnt < MAX_CALC_ENV) {
        let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, inParamSyms[posCursor]));
        envNames[envCnt] = pe.nameId;
        envVals[envCnt] = argVals[a];
        envCnt += 1;
        boundMask[posCursor] = 1;
        posCursor += 1;
      }
    }
    inParamIdx += 1;
  }

  // Seed unbound parameter defaults and intermediate local bindings inside calc body
  let tmpValPtr: usize = stdAlloc(sizeof(SysmlEvalVal));
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (ch.parentId != calcSym || ch.nameId < 0 || ch.valCstId < 0) continue;
    if (isCalcReturnSym(tp, i, ch)) continue;

    let alreadyBound: bool = false;
    for (let k: i32 = 0; k < envCnt; k += 1) {
      if (envNames[k] == ch.nameId) { alreadyBound = true; break; }
    }
    if (alreadyBound) continue;

    let okLoc: i32 = evalExprRec(tp, calcSym, ch.valCstId, envNames, envVals, envCnt, nextStk, nextDepth, tmpValPtr as ptr<SysmlEvalVal>);
    if (okLoc != 0 && envCnt < MAX_CALC_ENV) {
      envNames[envCnt] = ch.nameId;
      envVals[envCnt] = changetype<SysmlEvalVal>(tmpValPtr).val;
      envCnt += 1;
    }
  }

  // 1. Prefer explicit `return` or `out` parameter
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (ch.parentId != calcSym) continue;
    if (!isCalcReturnSym(tp, i, ch)) continue;
    if (ch.valCstId >= 0) {
      let okRet: i32 = evalExprRec(tp, calcSym, ch.valCstId, envNames, envVals, envCnt, nextStk, nextDepth, outVal);
      if (okRet != 0) applyDeclaredUnit(tp, i, outVal);
      return okRet;
    }
    if (ch.nameId >= 0) {
      for (let k: i32 = 0; k < envCnt; k += 1) {
        if (envNames[k] == ch.nameId) {
          clearEvalVal(outVal, SysmlEvalErr.Ok as i32);
          let ov: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);
          ov.ok = 1;
          ov.val = envVals[k];
          ov.dispVal = envVals[k];
          applyDeclaredUnit(tp, i, outVal);
          return 1;
        }
      }
    }
  }

  // 2. Fallback to calc symbol's own value expression (if any)
  let calcEntry: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, calcSym));
  if (calcEntry.valCstId >= 0) {
    let okSelf: i32 = evalExprRec(tp, calcSym, calcEntry.valCstId, envNames, envVals, envCnt, nextStk, nextDepth, outVal);
    if (okSelf != 0) applyDeclaredUnit(tp, calcSym, outVal);
    return okSelf;
  }

  // 3. Fallback to trailing result expression inside calc `{ ... expr }` block body
  let arenaPtr: usize = sysmlSymArena(tp, calcSym);
  if (arenaPtr != 0) {
    let bodyC: i32 = findCalcBlockBody(arenaPtr, calcEntry.cstNodeId, 0);
    if (bodyC >= 0) {
      let trailExprC: i32 = findTrailingCalcExprCst(arenaPtr, bodyC);
      if (trailExprC >= 0) {
        let okTr: i32 = evalExprRec(tp, calcSym, trailExprC, envNames, envVals, envCnt, nextStk, nextDepth, outVal);
        if (okTr != 0) applyDeclaredUnit(tp, calcSym, outVal);
        return okTr;
      }
    }
  }

  clearEvalVal(outVal, SysmlEvalErr.CallError as i32);
  return 0;
}

@unsafe
function applyDeclaredUnit(tp: usize, symIdx: i32, outVal: ptr<SysmlEvalVal>): void {
  if (tp == 0 || symIdx < 0 || (outVal as usize) == 0) return;
  let ov: SysmlEvalVal = changetype<SysmlEvalVal>(outVal as usize);
  if (ov.ok == 0) return;
  let declU: usize = sysmlDeclaredUnitSpec(tp, symIdx);
  if (declU == 0) return;
  if (ov.hasUnit != 0) {
    if (!unitCompatible(ov.unitPtr, declU)) {
      ov.ok = 0;
      ov.errCode = SysmlEvalErr.UnitMismatch as i32;
      return;
    }
    ov.dispVal = unitFromSI(declU, ov.val);
    setDimsFromUnit(ov, declU);
  } else {
    ov.dispVal = ov.val;
    ov.val = unitToSI(declU, ov.val);
    setDimsFromUnit(ov, declU);
  }
}

@unsafe
function evalExprRec(
  tp: usize,
  scopeSym: i32,
  exprId: i32,
  envNames: ptr<i32>,
  envVals: ptr<f64>,
  envCount: i32,
  cycStk: ptr<i32>,
  cycDepth: i32,
  outVal: ptr<SysmlEvalVal>
): i32 {
  if (tp == 0 || exprId < 0) {
    clearEvalVal(outVal, SysmlEvalErr.InvalidExpr as i32);
    return 0;
  }
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let arenaPtr: usize = scopeSym >= 0 ? sysmlSymArena(tp, scopeSym) : tbl.arenaPtr;
  if (arenaPtr == 0) arenaPtr = tbl.arenaPtr;
  if (arenaPtr == 0) {
    clearEvalVal(outVal, SysmlEvalErr.InvalidExpr as i32);
    return 0;
  }

  let ea: usize = sysmlExprArenaNew(32);
  let loweredId: i32 = sysmlLowerCstExpr(ea, arenaPtr, exprId);
  if (loweredId < 0) {
    clearEvalVal(outVal, SysmlEvalErr.InvalidExpr as i32);
    return 0;
  }
  return evalLoweredExprRec(
    tp, scopeSym, arenaPtr, exprId, ea, loweredId,
    envNames, envVals, envCount, cycStk, cycDepth, 0, outVal
  );
}

@unsafe
function evalAttrRec(
  tp: usize,
  symIdx: i32,
  cycStk: ptr<i32>,
  cycDepth: i32,
  outVal: ptr<SysmlEvalVal>
): i32 {
  if (tp == 0 || symIdx < 0) {
    clearEvalVal(outVal, SysmlEvalErr.Unresolved as i32);
    return 0;
  }
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  if (symIdx >= tbl.symCount) {
    clearEvalVal(outVal, SysmlEvalErr.Unresolved as i32);
    return 0;
  }
  if (isInCycleStack(cycStk, cycDepth, symIdx) || cycDepth >= MAX_CYCLE_DEPTH) {
    clearEvalVal(outVal, SysmlEvalErr.Cycle as i32);
    return 0;
  }

  // Check Salsa memoization cache in tbl.qdbPtr first
  let qdb: usize = tbl.qdbPtr;
  if (qdb != 0) {
    let hit: i32 = queryCheckMemo(qdb, Q_SYSML_EVAL_ATTR, symIdx);
    if (hit >= 0) {
      let mPtr: usize = queryMemoValPtr(qdb, hit);
      if (mPtr != 0) {
        copyEvalVal(outVal, mPtr as ptr<SysmlEvalVal>);
        return changetype<SysmlEvalVal>(outVal as usize).ok;
      }
    }
    if (hit == -2) {
      clearEvalVal(outVal, SysmlEvalErr.Cycle as i32);
      return 0;
    }
  }

  let memoIdx: i32 = qdb != 0 ? queryBeginCompute(qdb, Q_SYSML_EVAL_ATTR, symIdx) : -1;
  if (memoIdx == -2) {
    clearEvalVal(outVal, SysmlEvalErr.Cycle as i32);
    return 0;
  }

  let nextStk: ptr<i32> = stdAlloc(MAX_CYCLE_DEPTH * 4) as ptr<i32>;
  for (let i: i32 = 0; i < cycDepth; i += 1) nextStk[i] = cycStk[i];
  nextStk[cycDepth] = symIdx;
  let nextDepth: i32 = cycDepth + 1;

  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symIdx));
  let resOk: i32 = 0;
  if (se.valCstId >= 0) {
    let symArena: usize = sysmlSymArena(tp, symIdx);
    if (symArena != 0) {
      let ea: usize = sysmlExprArenaNew(32);
      let eid: i32 = sysmlLowerCstExpr(ea, symArena, se.valCstId);
      if (eid >= 0) {
        let scopeId: i32 = se.parentId >= 0 ? se.parentId : symIdx;
        resOk = evalLoweredExprRec(
          tp, scopeId, symArena, se.valCstId, ea, eid,
          0 as ptr<i32>, 0 as ptr<f64>, 0, nextStk, nextDepth, 0, outVal
        );
        if (resOk != 0) applyDeclaredUnit(tp, symIdx, outVal);
      } else {
        clearEvalVal(outVal, SysmlEvalErr.InvalidExpr as i32);
      }
    } else {
      clearEvalVal(outVal, SysmlEvalErr.InvalidExpr as i32);
    }
  } else {
    clearEvalVal(outVal, SysmlEvalErr.InvalidExpr as i32);
  }

  if (qdb != 0 && memoIdx >= 0) {
    let valBuf: usize = stdAlloc(sizeof(SysmlEvalVal));
    copyEvalVal(valBuf as ptr<SysmlEvalVal>, outVal);
    queryEndCompute(qdb, memoIdx, valBuf, sizeof(SysmlEvalVal));
  }
  return resOk;
}

// Evaluate a CST expression node inside `scopeSym` with optional interned-name env bindings
@unsafe
export fn sysmlEvalExprSi(
  tp: ptr<SysmlTable>,
  scopeSym: i32,
  exprId: i32,
  envNames: ptr<i32>,
  envVals: ptr<f64>,
  envCount: i32,
  outVal: ptr<SysmlEvalVal>
): i32 {
  if ((outVal as usize) == 0) return 0;
  if ((tp as usize) == 0 || exprId < 0) {
    clearEvalVal(outVal, SysmlEvalErr.InvalidExpr as i32);
    return 0;
  }
  let cycStk: ptr<i32> = stdAlloc(MAX_CYCLE_DEPTH * 4) as ptr<i32>;
  return evalExprRec(tp as usize, scopeSym, exprId, envNames, envVals, envCount, cycStk, 0, outVal);
}

// Evaluate an attribute/usage symbol's constant value (Salsa-memoized via tbl.qdbPtr)
@unsafe
export fn sysmlEvalAttr(tp: ptr<SysmlTable>, symIdx: i32, outVal: ptr<SysmlEvalVal>): i32 {
  if ((outVal as usize) == 0) return 0;
  if ((tp as usize) == 0 || symIdx < 0) {
    clearEvalVal(outVal, SysmlEvalErr.Unresolved as i32);
    return 0;
  }
  let cycStk: ptr<i32> = stdAlloc(MAX_CYCLE_DEPTH * 4) as ptr<i32>;
  return evalAttrRec(tp as usize, symIdx, cycStk, 0, outVal);
}

// Evaluate a `calc` / `calc def` symbol with positional `argVals`
@unsafe
export fn sysmlEvalCalc(
  tp: ptr<SysmlTable>,
  calcSym: i32,
  argVals: ptr<f64>,
  argCount: i32,
  outVal: ptr<SysmlEvalVal>
): i32 {
  if ((outVal as usize) == 0) return 0;
  if ((tp as usize) == 0 || calcSym < 0) {
    clearEvalVal(outVal, SysmlEvalErr.CallError as i32);
    return 0;
  }
  let cycStk: ptr<i32> = stdAlloc(MAX_CYCLE_DEPTH * 4) as ptr<i32>;
  return evalCalcNamedRec(
    tp as usize, calcSym, 0 as ptr<usize>, 0 as ptr<i32>, argVals, argCount, cycStk, 0, outVal
  );
}

@unsafe
function findMultiplicityCst(arenaPtr: usize, nodeId: i32, depth: i32): i32 {
  if (arenaPtr == 0 || nodeId < 0 || depth > 8) return -1;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (cn.kind == CST_R_MULTIPLICITY) return nodeId;
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    let chn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
    if (chn.kind == CST_R_MULTIPLICITY) return ch;
    if (chn.kind != CST_R_BLOCK_BODY && chn.firstChild >= 0) {
      let hit: i32 = findMultiplicityCst(arenaPtr, ch, depth + 1);
      if (hit >= 0) return hit;
    }
    ch = chn.nextSibling;
  }
  return -1;
}

@unsafe
function evalMultBoundCst(tp: usize, scopeSym: i32, arenaPtr: usize, boundCstId: i32, outBound: ptr<i32>): i32 {
  if (boundCstId < 0) return 0;
  let ca: CstArena = changetype<CstArena>(arenaPtr);
  let bn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, boundCstId));
  let s: i32 = bn.start;
  let e: i32 = bn.end;
  while (s < e && (load<u8>(ca.srcPtr + (s as usize)) as i32) <= 32) s += 1;
  while (e > s && (load<u8>(ca.srcPtr + ((e - 1) as usize)) as i32) <= 32) e -= 1;
  if (e <= s) return 0;

  if (e - s == 1 && (load<u8>(ca.srcPtr + (s as usize)) as i32) == 42) {
    outBound[0] = -1; // '*'
    return 1;
  }

  let isDigits: bool = true;
  let intVal: i32 = 0;
  for (let i: i32 = s; i < e; i += 1) {
    let c: i32 = load<u8>(ca.srcPtr + (i as usize)) as i32;
    if (c >= 48 && c <= 57) {
      intVal = intVal * 10 + (c - 48);
    } else {
      isDigits = false;
      break;
    }
  }
  if (isDigits) {
    outBound[0] = intVal;
    return 1;
  }

  // Constant identifier bound (e.g. `[0..MAX_WHEELS]`)
  let identId: i32 = sysmlIntern(tp, ca.srcPtr + (s as usize), e - s);
  let symId: i32 = sysmlQueryResolve(tp, scopeSym, identId);
  if (symId >= 0) {
    let vPtr: usize = stdAlloc(sizeof(SysmlEvalVal));
    if (sysmlEvalAttr(tp as ptr<SysmlTable>, symId, vPtr as ptr<SysmlEvalVal>) != 0) {
      let ev: SysmlEvalVal = changetype<SysmlEvalVal>(vPtr);
      outBound[0] = floorF64(ev.val) as i32;
      return 1;
    }
  }
  return 0;
}

// Evaluate multiplicity bounds `[lo..hi]` (supporting constant attribute references like `[0..MAX_WHEELS]`)
@unsafe
export fn sysmlEvalMultiplicity(
  tp: ptr<SysmlTable>,
  symIdx: i32,
  outLo: ptr<i32>,
  outHi: ptr<i32>
): i32 {
  if ((tp as usize) == 0 || symIdx < 0 || (outLo as usize) == 0 || (outHi as usize) == 0) return 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp as usize);
  if (symIdx >= tbl.symCount) return 0;
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp as usize, symIdx));
  if (se.hasMult == 0) {
    outLo[0] = se.multLow;
    outHi[0] = se.multHigh;
    return 1;
  }
  if (se.multLow >= -1 && se.multHigh >= -1) {
    outLo[0] = se.multLow;
    outHi[0] = se.multHigh;
    return 1;
  }

  let arenaPtr: usize = sysmlSymArena(tp as usize, symIdx);
  if (arenaPtr == 0) return 0;
  let multCst: i32 = findMultiplicityCst(arenaPtr, se.cstNodeId, 0);
  if (multCst < 0) return 0;

  let loC: i32 = cstField_lo(arenaPtr, multCst);
  let hiC: i32 = cstField_hi(arenaPtr, multCst);
  let scopeSym: i32 = se.parentId >= 0 ? se.parentId : symIdx;

  let loBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  if (loC >= 0) {
    if (evalMultBoundCst(tp as usize, scopeSym, arenaPtr, loC, loBox) == 0) return 0;
    outLo[0] = loBox[0];
  } else {
    outLo[0] = se.multLow;
  }

  if (hiC >= 0) {
    let hiBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
    if (evalMultBoundCst(tp as usize, scopeSym, arenaPtr, hiC, hiBox) == 0) return 0;
    outHi[0] = hiBox[0];
  } else {
    outHi[0] = outLo[0];
  }
  return 1;
}
