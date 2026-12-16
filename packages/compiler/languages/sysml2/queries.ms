// SPDX-License-Identifier: AGPL-3.0-or-later
// Salsa-Memoized Semantic Query Layer for SysML v2 / KerML.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import {
  QUERY_DUR_LOW,
  queryBeginCompute,
  queryCheckMemo,
  queryEndCompute,
  queryHashLo,
  queryMemoValPtr,
  queryNew,
} from "../../std/incremental/query";
import { unitCompatible, unitLookup } from "../../std/units/units";
import { CstArena, CstNode, cstNodePtr } from "../../dsl/linear-cst";
import {
  REL_REDEFINES,
  REL_SPECIALIZES,
  REL_TYPED_BY,
  SYM_DEF,
  SYM_PACKAGE,
  SYM_USAGE,
  SYF_CONJUGATED,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlIntern,
  sysmlIsSubtype,
  sysmlLookupChild,
  sysmlRelPtr,
  sysmlResolveName,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "./indexer";
import { sysmlExprArenaNew, sysmlExprUnitSpec, sysmlLowerCstExpr } from "./expr-ir";

export const Q_SYSML_RESOLVE: i32 = 1;
export const Q_SYSML_SUBTYPE: i32 = 2;
export const Q_SYSML_UNIT_SPEC: i32 = 3;
export const Q_SYSML_PKG_SUMMARY: i32 = 4;

export struct SysmlPkgSummary {
  pkgCount: i32;
  defCount: i32;
  usageCount: i32;
  portCount: i32;
  reqCount: i32;
  stateCount: i32;
  constraintCount: i32;
  actionCount: i32;
}

function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

// Memoized Salsa query: resolve symbol name within scope
export fn sysmlQueryResolve(tp: usize, scopeId: i32, nameId: i32): i32 {
  if (tp == 0 || nameId < 0) return -1;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let key: i32 = ((scopeId * 1315423911) ^ nameId) & 0x7FFFFFFF;
  let hit: i32 = queryCheckMemo(tbl.qdbPtr, Q_SYSML_RESOLVE, key);
  if (hit >= 0) {
    return load<i32>(queryMemoValPtr(tbl.qdbPtr, hit));
  }
  let memoIdx: i32 = queryBeginCompute(tbl.qdbPtr, Q_SYSML_RESOLVE, key);
  let res: i32 = sysmlResolveName(tp, scopeId, nameId);
  let outBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  outBox[0] = res;
  queryEndCompute(tbl.qdbPtr, memoIdx, outBox as usize, 4);
  return res;
}

// Memoized Salsa query: check specialization/subclassification subtype relation
export fn sysmlQueryIsSubtype(tp: usize, childSymId: i32, parentSymId: i32): bool {
  if (tp == 0 || childSymId < 0 || parentSymId < 0) return false;
  if (childSymId == parentSymId) return true;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let key: i32 = ((childSymId * 2654435761) ^ parentSymId) & 0x7FFFFFFF;
  let hit: i32 = queryCheckMemo(tbl.qdbPtr, Q_SYSML_SUBTYPE, key);
  if (hit >= 0) {
    return load<i32>(queryMemoValPtr(tbl.qdbPtr, hit)) != 0;
  }
  let memoIdx: i32 = queryBeginCompute(tbl.qdbPtr, Q_SYSML_SUBTYPE, key);
  let ok: bool = sysmlIsSubtype(tp, childSymId, parentSymId);
  let outBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  outBox[0] = ok ? 1 : 0;
  queryEndCompute(tbl.qdbPtr, memoIdx, outBox as usize, 4);
  return ok;
}

@unsafe
function matchIsqName(tpPtr: usize, tpLen: i32, shortLit: ptr<u8>, shortLen: i32, valLit: ptr<u8>, valLen: i32, isqLit: ptr<u8>, isqLen: i32): bool {
  return (
    stdSliceEq(tpPtr, tpLen, shortLit as usize, shortLen) ||
    stdSliceEq(tpPtr, tpLen, valLit as usize, valLen) ||
    stdSliceEq(tpPtr, tpLen, isqLit as usize, isqLen)
  );
}

@unsafe
function declaredUnitSpecDepth(tp: usize, symId: i32, depth: i32): usize {
  if (tp == 0 || symId < 0 || depth > 4) return 0;
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  if (se.typeNameId >= 0) {
    let tpPtr: usize = sysmlStrPtr(tp, se.typeNameId);
    let tpLen: i32 = sysmlStrLen(tp, se.typeNameId);
    // Strip `ISQBase::` or `ISQ::` prefix to match canonical leaf quantity type names too
    let leafPtr: usize = tpPtr;
    let leafLen: i32 = tpLen;
    for (let i: i32 = 0; i + 1 < tpLen; i += 1) {
      if ((load<u8>(tpPtr + (i as usize)) as i32) == 58 && (load<u8>(tpPtr + ((i + 1) as usize)) as i32) == 58) {
        leafPtr = tpPtr + ((i + 2) as usize);
        leafLen = tpLen - (i + 2);
      }
    }
    if (matchIsqName(leafPtr, leafLen, "Length" as ptr<u8>, 6, "LengthValue" as ptr<u8>, 11, "length" as ptr<u8>, 6)) {
      return unitLookup("m" as usize, 1);
    }
    if (matchIsqName(leafPtr, leafLen, "Mass" as ptr<u8>, 4, "MassValue" as ptr<u8>, 9, "mass" as ptr<u8>, 4)) {
      return unitLookup("kg" as usize, 2);
    }
    if (matchIsqName(leafPtr, leafLen, "Time" as ptr<u8>, 4, "DurationValue" as ptr<u8>, 13, "TimeValue" as ptr<u8>, 9) || stdSliceEq(leafPtr, leafLen, "Duration" as usize, 8)) {
      return unitLookup("s" as usize, 1);
    }
    if (matchIsqName(leafPtr, leafLen, "Force" as ptr<u8>, 5, "ForceValue" as ptr<u8>, 10, "force" as ptr<u8>, 5)) {
      return unitLookup("N" as usize, 1);
    }
    if (matchIsqName(leafPtr, leafLen, "Power" as ptr<u8>, 5, "PowerValue" as ptr<u8>, 10, "power" as ptr<u8>, 5)) {
      return unitLookup("W" as usize, 1);
    }
    if (matchIsqName(leafPtr, leafLen, "Energy" as ptr<u8>, 6, "EnergyValue" as ptr<u8>, 11, "energy" as ptr<u8>, 6)) {
      return unitLookup("J" as usize, 1);
    }
    if (matchIsqName(leafPtr, leafLen, "Pressure" as ptr<u8>, 8, "PressureValue" as ptr<u8>, 13, "pressure" as ptr<u8>, 8)) {
      return unitLookup("Pa" as usize, 2);
    }
    if (matchIsqName(leafPtr, leafLen, "Temperature" as ptr<u8>, 11, "ThermodynamicTemperatureValue" as ptr<u8>, 29, "ThermodynamicTemperature" as ptr<u8>, 24)) {
      return unitLookup("K" as usize, 1);
    }
    if (matchIsqName(leafPtr, leafLen, "Velocity" as ptr<u8>, 8, "SpeedValue" as ptr<u8>, 10, "speed" as ptr<u8>, 5) || stdSliceEq(leafPtr, leafLen, "Speed" as usize, 5)) {
      return unitLookup("m/s" as usize, 3);
    }
    if (matchIsqName(leafPtr, leafLen, "Acceleration" as ptr<u8>, 12, "AccelerationValue" as ptr<u8>, 17, "acceleration" as ptr<u8>, 12)) {
      return unitLookup("m/s2" as usize, 4);
    }
    if (matchIsqName(leafPtr, leafLen, "Area" as ptr<u8>, 4, "AreaValue" as ptr<u8>, 9, "area" as ptr<u8>, 4)) {
      return unitLookup("m2" as usize, 2);
    }
    if (matchIsqName(leafPtr, leafLen, "Volume" as ptr<u8>, 6, "VolumeValue" as ptr<u8>, 11, "volume" as ptr<u8>, 6)) {
      return unitLookup("m3" as usize, 2);
    }
    if (matchIsqName(leafPtr, leafLen, "Frequency" as ptr<u8>, 9, "FrequencyValue" as ptr<u8>, 14, "frequency" as ptr<u8>, 9)) {
      return unitLookup("Hz" as usize, 2);
    }
    if (matchIsqName(leafPtr, leafLen, "Torque" as ptr<u8>, 6, "TorqueValue" as ptr<u8>, 11, "torque" as ptr<u8>, 6)) {
      return unitLookup("N.m" as usize, 3);
    }
    if (matchIsqName(leafPtr, leafLen, "Voltage" as ptr<u8>, 7, "ElectricPotentialValue" as ptr<u8>, 22, "ElectricPotential" as ptr<u8>, 17)) {
      return unitLookup("V" as usize, 1);
    }
    if (matchIsqName(leafPtr, leafLen, "ElectricCurrent" as ptr<u8>, 15, "ElectricCurrentValue" as ptr<u8>, 20, "current" as ptr<u8>, 7)) {
      return unitLookup("A" as usize, 1);
    }
    let tSym: i32 = sysmlQueryResolve(tp, se.parentId, se.typeNameId);
    if (tSym >= 0 && tSym != symId) {
      let tu: usize = declaredUnitSpecDepth(tp, tSym, depth + 1);
      if (tu != 0) return tu;
    }
  }
  if (se.superNameId >= 0) {
    let sSym: i32 = sysmlQueryResolve(tp, se.parentId, se.superNameId);
    if (sSym >= 0 && sSym != symId) {
      let su: usize = declaredUnitSpecDepth(tp, sSym, depth + 1);
      if (su != 0) return su;
    }
  }
  return 0;
}

// Resolve ISQ/SI UnitSpec pointer from symbol's declared type or specialization chain
export fn sysmlDeclaredUnitSpec(tp: usize, symId: i32): usize {
  return declaredUnitSpecDepth(tp, symId, 0);
}

// Return canonical OMG SysML v2 / KerML implied supertype name for an element keyword
@unsafe
export fn sysmlImpliedSupertypeName(tp: usize, symId: i32, outLenBox: ptr<i32>): usize {
  if ((outLenBox as usize) != 0) outLenBox[0] = 0;
  if (tp == 0 || symId < 0) return 0;
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  if (kwIs(tp, se.elemKwId, "part" as ptr<u8>, 4)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 11;
    return ("Parts::Part" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "item" as ptr<u8>, 4)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 11;
    return ("Items::Item" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "port" as ptr<u8>, 4)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 11;
    return ("Ports::Port" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "action" as ptr<u8>, 6)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 15;
    return ("Actions::Action" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "state" as ptr<u8>, 5)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 19;
    return ("States::StateAction" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "requirement" as ptr<u8>, 11)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 30;
    return ("Requirements::RequirementCheck" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "constraint" as ptr<u8>, 10)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 27;
    return ("Constraints::ConstraintCheck" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "calc" as ptr<u8>, 4)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 25;
    return ("Calculations::Calculation" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "connection" as ptr<u8>, 10)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 23;
    return ("Connections::Connection" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "interface" as ptr<u8>, 9)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 21;
    return ("Interfaces::Interface" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "allocation" as ptr<u8>, 10)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 23;
    return ("Allocations::Allocation" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "attribute" as ptr<u8>, 9)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 15;
    return ("Base::DataValue" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "occurrence" as ptr<u8>, 10)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 23;
    return ("Occurrences::Occurrence" as ptr<u8>) as usize;
  }
  if (kwIs(tp, se.elemKwId, "flow" as ptr<u8>, 4)) {
    if ((outLenBox as usize) != 0) outLenBox[0] = 11;
    return ("Flows::Flow" as ptr<u8>) as usize;
  }
  return 0;
}

@unsafe
export fn sysmlQueryImpliedSupertype(tp: usize, symId: i32): i32 {
  let lenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let np: usize = sysmlImpliedSupertypeName(tp, symId, lenBox);
  if (np == 0 || lenBox[0] <= 0) return -1;
  let qId: i32 = sysmlIntern(tp, np, lenBox[0]);
  return sysmlQueryResolve(tp, -1, qId);
}

@unsafe
function resolveMemberDepth(tp: usize, ownerSymId: i32, memberNameId: i32, depth: i32): i32 {
  if (tp == 0 || ownerSymId < 0 || memberNameId < 0 || depth > 8) return -1;
  let direct: i32 = sysmlLookupChild(tp, ownerSymId, memberNameId);
  if (direct >= 0) return direct;

  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, ownerSymId));
  if (se.typeNameId >= 0) {
    let typeSym: i32 = sysmlQueryResolve(tp, se.parentId, se.typeNameId);
    if (typeSym >= 0 && typeSym != ownerSymId) {
      let tm: i32 = resolveMemberDepth(tp, typeSym, memberNameId, depth + 1);
      if (tm >= 0) return tm;
    }
  }
  if (se.superNameId >= 0) {
    let supSym: i32 = sysmlQueryResolve(tp, se.parentId, se.superNameId);
    if (supSym >= 0 && supSym != ownerSymId) {
      let sm: i32 = resolveMemberDepth(tp, supSym, memberNameId, depth + 1);
      if (sm >= 0) return sm;
    }
  }
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.ownerSymId != ownerSymId || r.tgtNameId < 0) continue;
    if (r.kind == REL_SPECIALIZES || r.kind == REL_REDEFINES) {
      let tSym: i32 = sysmlQueryResolve(tp, se.parentId, r.tgtNameId);
      if (tSym >= 0 && tSym != ownerSymId) {
        let rm: i32 = resolveMemberDepth(tp, tSym, memberNameId, depth + 1);
        if (rm >= 0) return rm;
      }
    }
  }
  return -1;
}

// Resolve direct, typed-by, or inherited member symbol on `ownerSymId`
export fn sysmlResolveMember(tp: usize, ownerSymId: i32, memberNameId: i32): i32 {
  return resolveMemberDepth(tp, ownerSymId, memberNameId, 0);
}

// Resolve dotted feature chain `a.b.c` from `scopeId`
@unsafe
export fn sysmlResolveFeatureChain(tp: usize, scopeId: i32, chainPtr: usize, chainLen: i32): i32 {
  if (tp == 0 || chainPtr == 0 || chainLen <= 0) return -1;
  let segStart: i32 = 0;
  let curSym: i32 = -1;
  let segIdx: i32 = 0;
  for (let i: i32 = 0; i <= chainLen; i += 1) {
    let isSep: bool = i == chainLen || (load<u8>(chainPtr + (i as usize)) as i32) == 46;
    if (!isSep) continue;
    let sl: i32 = i - segStart;
    if (sl > 0) {
      let segId: i32 = sysmlIntern(tp, chainPtr + (segStart as usize), sl);
      if (segIdx == 0) {
        curSym = sysmlQueryResolve(tp, scopeId, segId);
      } else {
        curSym = resolveMemberDepth(tp, curSym, segId, 0);
      }
      if (curSym < 0) return -1;
      segIdx += 1;
    }
    segStart = i + 1;
  }
  return curSym;
}

@unsafe
function collectMembersRec(
  tp: usize,
  ownerSymId: i32,
  outSymsPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  maxOut: i32,
  depth: i32
): void {
  if (tp == 0 || ownerSymId < 0 || depth > 5 || cntPtr[0] >= maxOut) return;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  for (let i: i32 = 0; i < tbl.symCount && cntPtr[0] < maxOut; i += 1) {
    let e: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (e.parentId != ownerSymId || e.nameId < 0) continue;
    let dup: bool = false;
    for (let k: i32 = 0; k < cntPtr[0]; k += 1) {
      let existing: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, outSymsPtr[k]));
      if (existing.nameId == e.nameId) {
        dup = true;
        break;
      }
    }
    if (!dup) {
      outSymsPtr[cntPtr[0]] = i;
      cntPtr[0] = cntPtr[0] + 1;
    }
  }
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, ownerSymId));
  if (se.typeNameId >= 0) {
    let tSym: i32 = sysmlQueryResolve(tp, se.parentId, se.typeNameId);
    if (tSym >= 0 && tSym != ownerSymId) collectMembersRec(tp, tSym, outSymsPtr, cntPtr, maxOut, depth + 1);
  }
  if (se.superNameId >= 0) {
    let sSym: i32 = sysmlQueryResolve(tp, se.parentId, se.superNameId);
    if (sSym >= 0 && sSym != ownerSymId) collectMembersRec(tp, sSym, outSymsPtr, cntPtr, maxOut, depth + 1);
  }
}

@unsafe
export fn sysmlCollectMembers(tp: usize, ownerSymId: i32, outSymsPtr: ptr<i32>, maxOut: i32): i32 {
  if (tp == 0 || ownerSymId < 0 || (outSymsPtr as usize) == 0 || maxOut <= 0) return 0;
  let cntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  cntBox[0] = 0;
  collectMembersRec(tp, ownerSymId, outSymsPtr, cntBox, maxOut, 0);
  return cntBox[0];
}

// Infer ISQ/SI UnitSpec pointer for a symbol (declared type first, falling back to value expr `[unit]`)
export fn sysmlInferUnitSpec(tp: usize, symId: i32): usize {
  if (tp == 0 || symId < 0) return 0;
  let decl: usize = sysmlDeclaredUnitSpec(tp, symId);
  if (decl != 0) return decl;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  if (se.valCstId >= 0) {
    let ea: usize = sysmlExprArenaNew(32);
    let eid: i32 = sysmlLowerCstExpr(ea, sysmlSymArena(tp, symId), se.valCstId);
    let us: usize = sysmlExprUnitSpec(ea, eid);
    if (us != 0) return us;
  }
  return 0;
}

// Check whether two connected port symbols are plug-compatible (matching port defs or conjugate)
export fn sysmlPortsCompatible(tp: usize, portSymA: i32, portSymB: i32): bool {
  if (tp == 0 || portSymA < 0 || portSymB < 0) return true;
  let a: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, portSymA));
  let b: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, portSymB));
  if (a.typeNameId < 0 || b.typeNameId < 0) return true;
  let defA: i32 = sysmlQueryResolve(tp, a.parentId, a.typeNameId);
  let defB: i32 = sysmlQueryResolve(tp, b.parentId, b.typeNameId);
  if (defA < 0 || defB < 0) return stdSliceEq(sysmlStrPtr(tp, a.typeNameId), sysmlStrLen(tp, a.typeNameId), sysmlStrPtr(tp, b.typeNameId), sysmlStrLen(tp, b.typeNameId));
  return defA == defB || sysmlQueryIsSubtype(tp, defA, defB) || sysmlQueryIsSubtype(tp, defB, defA);
}

// Compute aggregate model summary statistics
export fn sysmlComputeSummary(tp: usize): usize {
  let sp: usize = stdAlloc(sizeof(SysmlPkgSummary));
  let s: SysmlPkgSummary = changetype<SysmlPkgSummary>(sp);
  s.pkgCount = 0;
  s.defCount = 0;
  s.usageCount = 0;
  s.portCount = 0;
  s.reqCount = 0;
  s.stateCount = 0;
  s.constraintCount = 0;
  s.actionCount = 0;
  if (tp == 0) return sp;

  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let e: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (e.kind == SYM_PACKAGE) s.pkgCount += 1;
    else if (e.kind == SYM_DEF) s.defCount += 1;
    else if (e.kind == SYM_USAGE) s.usageCount += 1;

    if (kwIs(tp, e.elemKwId, "port" as ptr<u8>, 4)) s.portCount += 1;
    else if (kwIs(tp, e.elemKwId, "requirement" as ptr<u8>, 11)) s.reqCount += 1;
    else if (kwIs(tp, e.elemKwId, "state" as ptr<u8>, 5)) s.stateCount += 1;
    else if (kwIs(tp, e.elemKwId, "constraint" as ptr<u8>, 10)) s.constraintCount += 1;
    else if (kwIs(tp, e.elemKwId, "action" as ptr<u8>, 6)) s.actionCount += 1;
  }
  return sp;
}
