// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified SysML v2 / KerML Diagnostic Lints (1001-4011 + KerML Normative Rules).

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { diagBufEmit, stdBufDataPtr, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../std/text/buf";
import { ontoAreDisjoint, ontoIntern } from "../../std/formal/ontology";
import { unitCompatible } from "../../std/units/units";
import { CST_ERROR, CstArena, CstNode, cstNodePtr } from "../../dsl/linear-cst";
import { CST_R_ARG_LIST, CST_R_CALL_ARG } from "./glr-tables";
import {
  REL_ALLOCATES,
  REL_CONNECTS,
  REL_DISJOINT,
  REL_IMPORT,
  REL_REDEFINES,
  REL_SATISFIES,
  REL_SPECIALIZES,
  REL_TRANSITIONS,
  REL_TYPED_BY,
  REL_VERIFIES,
  SYM_DEF,
  SYM_PACKAGE,
  SYM_USAGE,
  SYF_ABSTRACT,
  SYF_IN,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlIntern,
  sysmlIsSubtype,
  sysmlLookupByName,
  sysmlLookupByQName,
  sysmlLookupChild,
  sysmlRelPtr,
  sysmlResolveName,
  sysmlResolveSuperTarget,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "./indexer";
import { SE_BOOL, SE_CALL, SE_NUM, SE_STR, SysmlExprArena, SysmlExprNode, sysmlExprArenaNew, sysmlExprPtr, sysmlExprUnitSpec, sysmlLowerCstExpr } from "./expr-ir";
import { sysmlDeclaredUnitSpec, sysmlInferUnitSpec, sysmlPortsCompatible, sysmlQueryResolve, sysmlResolveMember } from "./queries";

function kwEq(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

function emitDiagStr(diagBufPtr: usize, code: i32, s: i32, e: i32, prefix: ptr<u8>, namePtr: usize, nameLen: i32, suffix: ptr<u8>): void {
  let b: usize = stdBufNew(128);
  if ((prefix as usize) != 0) stdBufStr(b, prefix);
  if (namePtr != 0 && nameLen > 0) stdBufSlice(b, namePtr, nameLen);
  if ((suffix as usize) != 0) stdBufStr(b, suffix);
  diagBufEmit(diagBufPtr, code, s, e, stdBufDataPtr(b), stdBufLen(b));
}

function isUpperAscii(ch: i32): bool {
  return ch >= 65 && ch <= 90;
}

function isLowerAscii(ch: i32): bool {
  return ch >= 97 && ch <= 122;
}

@unsafe
function spanHasChar(srcPtr: usize, start: i32, end: i32, ch: i32): bool {
  if (srcPtr == 0 || end <= start) return false;
  for (let i: i32 = start; i < end; i += 1) {
    if ((load<u8>(srcPtr + (i as usize)) as i32) == ch) return true;
  }
  return false;
}

function isKnownStdlibSeg(p: usize, len: i32): bool {
  return (
    stdSliceEq(p, len, "ScalarValues" as usize, 12) ||
    stdSliceEq(p, len, "ISQ" as usize, 3) ||
    stdSliceEq(p, len, "ISQBase" as usize, 7) ||
    stdSliceEq(p, len, "ISQMechanics" as usize, 12) ||
    stdSliceEq(p, len, "ISQSpaceTime" as usize, 12) ||
    stdSliceEq(p, len, "ISQElectromagnetism" as usize, 19) ||
    stdSliceEq(p, len, "ISQThermodynamics" as usize, 17) ||
    stdSliceEq(p, len, "ISQLight" as usize, 8) ||
    stdSliceEq(p, len, "ISQChemistryMolecular" as usize, 21) ||
    stdSliceEq(p, len, "ISQCondensedMatter" as usize, 18) ||
    stdSliceEq(p, len, "ISQCharacteristicNumbers" as usize, 24) ||
    stdSliceEq(p, len, "ISQOptics" as usize, 9) ||
    stdSliceEq(p, len, "ISQAcoustics" as usize, 12) ||
    stdSliceEq(p, len, "ISQAtomicNuclear" as usize, 16) ||
    stdSliceEq(p, len, "ISQInformation" as usize, 14) ||
    stdSliceEq(p, len, "SI" as usize, 2) ||
    stdSliceEq(p, len, "SIPrefixes" as usize, 10) ||
    stdSliceEq(p, len, "USCustomaryUnits" as usize, 16) ||
    stdSliceEq(p, len, "Base" as usize, 4) ||
    stdSliceEq(p, len, "SysML" as usize, 5) ||
    stdSliceEq(p, len, "KerML" as usize, 5) ||
    stdSliceEq(p, len, "Quantities" as usize, 10) ||
    stdSliceEq(p, len, "MeasurementReferences" as usize, 21) ||
    stdSliceEq(p, len, "Time" as usize, 4) ||
    stdSliceEq(p, len, "Links" as usize, 5) ||
    stdSliceEq(p, len, "Functions" as usize, 9) ||
    stdSliceEq(p, len, "Parts" as usize, 5) ||
    stdSliceEq(p, len, "Items" as usize, 5) ||
    stdSliceEq(p, len, "Ports" as usize, 5) ||
    stdSliceEq(p, len, "Actions" as usize, 7) ||
    stdSliceEq(p, len, "States" as usize, 6) ||
    stdSliceEq(p, len, "Connections" as usize, 11) ||
    stdSliceEq(p, len, "Interfaces" as usize, 10) ||
    stdSliceEq(p, len, "Allocations" as usize, 11) ||
    stdSliceEq(p, len, "Constraints" as usize, 11) ||
    stdSliceEq(p, len, "Requirements" as usize, 12) ||
    stdSliceEq(p, len, "Calculations" as usize, 12) ||
    stdSliceEq(p, len, "Cases" as usize, 5) ||
    stdSliceEq(p, len, "AnalysisCases" as usize, 13) ||
    stdSliceEq(p, len, "VerificationCases" as usize, 17) ||
    stdSliceEq(p, len, "UseCases" as usize, 8) ||
    stdSliceEq(p, len, "Views" as usize, 5) ||
    stdSliceEq(p, len, "StandardViewDefinitions" as usize, 23) ||
    stdSliceEq(p, len, "Metadata" as usize, 8) ||
    stdSliceEq(p, len, "Occurrences" as usize, 11) ||
    stdSliceEq(p, len, "Performances" as usize, 12) ||
    stdSliceEq(p, len, "Collections" as usize, 11) ||
    stdSliceEq(p, len, "Objects" as usize, 7) ||
    stdSliceEq(p, len, "Observation" as usize, 11) ||
    stdSliceEq(p, len, "Clocks" as usize, 6) ||
    stdSliceEq(p, len, "Triggers" as usize, 8) ||
    stdSliceEq(p, len, "Flows" as usize, 5) ||
    stdSliceEq(p, len, "Transfers" as usize, 9) ||
    stdSliceEq(p, len, "SpatialFrames" as usize, 13) ||
    stdSliceEq(p, len, "SpatialItems" as usize, 12) ||
    stdSliceEq(p, len, "ShapeItems" as usize, 10) ||
    stdSliceEq(p, len, "VectorValues" as usize, 12) ||
    stdSliceEq(p, len, "BaseFunctions" as usize, 13) ||
    stdSliceEq(p, len, "DataFunctions" as usize, 13) ||
    stdSliceEq(p, len, "ControlFunctions" as usize, 16) ||
    stdSliceEq(p, len, "NumericalFunctions" as usize, 18) ||
    stdSliceEq(p, len, "ScalarFunctions" as usize, 15) ||
    stdSliceEq(p, len, "BooleanFunctions" as usize, 16) ||
    stdSliceEq(p, len, "IntegerFunctions" as usize, 16) ||
    stdSliceEq(p, len, "RationalFunctions" as usize, 17) ||
    stdSliceEq(p, len, "RealFunctions" as usize, 13) ||
    stdSliceEq(p, len, "ComplexFunctions" as usize, 16) ||
    stdSliceEq(p, len, "StringFunctions" as usize, 15) ||
    stdSliceEq(p, len, "SequenceFunctions" as usize, 17) ||
    stdSliceEq(p, len, "CollectionFunctions" as usize, 19) ||
    stdSliceEq(p, len, "VectorFunctions" as usize, 15) ||
    stdSliceEq(p, len, "TrigFunctions" as usize, 13) ||
    stdSliceEq(p, len, "ControlPerformances" as usize, 19) ||
    stdSliceEq(p, len, "TransitionPerformances" as usize, 22) ||
    stdSliceEq(p, len, "FeatureReferencingPerformances" as usize, 30) ||
    stdSliceEq(p, len, "StatePerformances" as usize, 17) ||
    stdSliceEq(p, len, "ModelingMetadata" as usize, 16) ||
    stdSliceEq(p, len, "RiskMetadata" as usize, 12) ||
    stdSliceEq(p, len, "ImageMetadata" as usize, 13) ||
    stdSliceEq(p, len, "ParametersOfInterestMetadata" as usize, 28) ||
    stdSliceEq(p, len, "AnalysisTooling" as usize, 15) ||
    stdSliceEq(p, len, "TradeStudies" as usize, 12) ||
    stdSliceEq(p, len, "SampledFunctions" as usize, 16) ||
    stdSliceEq(p, len, "StateSpaceRepresentation" as usize, 24) ||
    stdSliceEq(p, len, "CauseAndEffect" as usize, 14) ||
    stdSliceEq(p, len, "CausationConnections" as usize, 20) ||
    stdSliceEq(p, len, "RequirementDerivation" as usize, 21) ||
    stdSliceEq(p, len, "Metaobjects" as usize, 11)
  );
}

@unsafe
function isKnownStdlibImport(p: usize, len: i32): bool {
  if (p == 0 || len <= 0) return false;
  if (isKnownStdlibSeg(p, len)) return true;
  for (let i: i32 = 0; i + 1 < len; i += 1) {
    if ((load<u8>(p + (i as usize)) as i32) == 58 && (load<u8>(p + ((i + 1) as usize)) as i32) == 58) {
      return isKnownStdlibSeg(p, i);
    }
  }
  return false;
}

@unsafe
function isKnownStdlibTypeName(p: usize, len: i32): bool {
  if (p == 0 || len <= 0) return false;
  return (
    stdSliceEq(p, len, "Real" as usize, 4) ||
    stdSliceEq(p, len, "Integer" as usize, 7) ||
    stdSliceEq(p, len, "Boolean" as usize, 7) ||
    stdSliceEq(p, len, "String" as usize, 6) ||
    stdSliceEq(p, len, "Natural" as usize, 7) ||
    stdSliceEq(p, len, "Positive" as usize, 8) ||
    stdSliceEq(p, len, "Rational" as usize, 8) ||
    stdSliceEq(p, len, "Complex" as usize, 7) ||
    stdSliceEq(p, len, "Number" as usize, 6) ||
    stdSliceEq(p, len, "NumericalValue" as usize, 14) ||
    stdSliceEq(p, len, "ScalarValue" as usize, 11) ||
    stdSliceEq(p, len, "DataValue" as usize, 9) ||
    stdSliceEq(p, len, "Anything" as usize, 8) ||
    stdSliceEq(p, len, "Occurrence" as usize, 10) ||
    stdSliceEq(p, len, "Object" as usize, 6) ||
    stdSliceEq(p, len, "Item" as usize, 4) ||
    stdSliceEq(p, len, "Part" as usize, 4) ||
    stdSliceEq(p, len, "Port" as usize, 4) ||
    stdSliceEq(p, len, "Action" as usize, 6) ||
    stdSliceEq(p, len, "StateAction" as usize, 11) ||
    stdSliceEq(p, len, "Calculation" as usize, 11) ||
    stdSliceEq(p, len, "ConstraintCheck" as usize, 15) ||
    stdSliceEq(p, len, "RequirementCheck" as usize, 16) ||
    stdSliceEq(p, len, "Connection" as usize, 10) ||
    stdSliceEq(p, len, "Interface" as usize, 9) ||
    stdSliceEq(p, len, "Allocation" as usize, 10) ||
    stdSliceEq(p, len, "Flow" as usize, 4) ||
    stdSliceEq(p, len, "Message" as usize, 7) ||
    stdSliceEq(p, len, "Iso8601DateTime" as usize, 15) ||
    stdSliceEq(p, len, "DurationValue" as usize, 13) ||
    stdSliceEq(p, len, "LengthValue" as usize, 11) ||
    stdSliceEq(p, len, "MassValue" as usize, 9) ||
    stdSliceEq(p, len, "TimeValue" as usize, 9) ||
    stdSliceEq(p, len, "ForceValue" as usize, 10) ||
    stdSliceEq(p, len, "PowerValue" as usize, 10) ||
    stdSliceEq(p, len, "EnergyValue" as usize, 11) ||
    stdSliceEq(p, len, "PressureValue" as usize, 13) ||
    stdSliceEq(p, len, "SpeedValue" as usize, 10) ||
    stdSliceEq(p, len, "AccelerationValue" as usize, 17) ||
    stdSliceEq(p, len, "FrequencyValue" as usize, 14) ||
    stdSliceEq(p, len, "VolumeValue" as usize, 11) ||
    stdSliceEq(p, len, "AreaValue" as usize, 9) ||
    stdSliceEq(p, len, "RatioValue" as usize, 10) ||
    stdSliceEq(p, len, "ScalarQuantityValue" as usize, 19) ||
    stdSliceEq(p, len, "VectorQuantityValue" as usize, 19) ||
    stdSliceEq(p, len, "SimpleUnit" as usize, 10) ||
    stdSliceEq(p, len, "DerivedUnit" as usize, 11) ||
    stdSliceEq(p, len, "DimensionOneUnit" as usize, 16) ||
    stdSliceEq(p, len, "DimensionOneValue" as usize, 17) ||
    stdSliceEq(p, len, "ConversionByPrefix" as usize, 18) ||
    stdSliceEq(p, len, "ConversionByConvention" as usize, 22) ||
    stdSliceEq(p, len, "QuantityPowerFactor" as usize, 19) ||
    stdSliceEq(p, len, "ForceUnit" as usize, 9) ||
    stdSliceEq(p, len, "PressureUnit" as usize, 12) ||
    stdSliceEq(p, len, "AccelerationUnit" as usize, 16) ||
    stdSliceEq(p, len, "FrequencyUnit" as usize, 13) ||
    stdSliceEq(p, len, "StorageCapacityUnit" as usize, 19) ||
    stdSliceEq(p, len, "TimeUnit" as usize, 8) ||
    stdSliceEq(p, len, "DurationUnit" as usize, 12) ||
    stdSliceEq(p, len, "scalarQuantities" as usize, 16) ||
    stdSliceEq(p, len, "participant" as usize, 11)
  );
}

@unsafe
function findChildByName(tp: usize, childHead: ptr<i32>, childNext: ptr<i32>, parentSym: i32, nameId: i32): i32 {
  if (parentSym < 0 || nameId < 0) return -1;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  if (parentSym >= tbl.symCount) return -1;
  let cur: i32 = childHead[parentSym];
  while (cur >= 0) {
    let sp: usize = sysmlSymPtr(tp, cur);
    if (sp != 0 && changetype<SysmlSymEntry>(sp).nameId == nameId) return cur;
    cur = childNext[cur];
  }
  return -1;
}

@unsafe
function resolveInScopeOrInherited(
  tp: usize,
  childHead: ptr<i32>,
  childNext: ptr<i32>,
  scopeId: i32,
  nameId: i32
): i32 {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let cur: i32 = scopeId;
  let guard: i32 = 0;
  while (cur >= 0 && cur < tbl.symCount && guard < 16) {
    guard += 1;
    let direct: i32 = findChildByName(tp, childHead, childNext, cur, nameId);
    if (direct >= 0) return direct;
    // Walk `cur`'s specialization ancestors (`specHead`) to find inherited members like `Transfer::source` inside `FlowTransfer`
    let q: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
    let head: i32 = 0;
    let tail: i32 = 0;
    q[tail] = cur;
    tail += 1;
    while (head < tail) {
      let u: i32 = q[head];
      head += 1;
      if (u != cur) {
        let hit: i32 = findChildByName(tp, childHead, childNext, u, nameId);
        if (hit >= 0) return hit;
      }
      let ei: i32 = (u >= 0 && u < tbl.impHeadCap) ? tbl.specHead[u] : -1;
      while (ei >= 0) {
        let sup: i32 = tbl.specTgt[ei];
        if (sup >= 0 && tail < 32) {
          let seen: bool = false;
          for (let k: i32 = 0; k < tail; k += 1) { if (q[k] == sup) { seen = true; break; } }
          if (!seen) { q[tail] = sup; tail += 1; }
        }
        ei = tbl.specNext[ei];
      }
    }
    cur = changetype<SysmlSymEntry>(sysmlSymPtr(tp, cur)).parentId;
  }
  return sysmlQueryResolve(tp, scopeId, nameId);
}

@unsafe
function isRootClassifierQName(tp: usize, symId: i32): bool {
  if (symId < 0) return true;
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  if (se.qNameId < 0) return false;
  let qp: usize = sysmlStrPtr(tp, se.qNameId);
  let ql: i32 = sysmlStrLen(tp, se.qNameId);
  return (
    stdSliceEq(qp, ql, "Base::Anything" as usize, 14) ||
    stdSliceEq(qp, ql, "Base::DataValue" as usize, 15) ||
    stdSliceEq(qp, ql, "Occurrences::Occurrence" as usize, 23) ||
    stdSliceEq(qp, ql, "Objects::Object" as usize, 15) ||
    stdSliceEq(qp, ql, "Items::Item" as usize, 11) ||
    stdSliceEq(qp, ql, "Parts::Part" as usize, 11)
  );
}

@unsafe
function hasCommonNonRootAncestor(tp: usize, symA: i32, symB: i32): bool {
  if (tp == 0 || symA < 0 || symB < 0) return false;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let q: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
  let head: i32 = 0;
  let tail: i32 = 0;
  q[tail] = symB;
  tail += 1;
  while (head < tail) {
    let cur: i32 = q[head];
    head += 1;
    if (cur != symB && !isRootClassifierQName(tp, cur)) {
      if (sysmlIsSubtype(tp, symA, cur)) return true;
    }
    let ei: i32 = (cur >= 0 && cur < tbl.impHeadCap) ? tbl.specHead[cur] : -1;
    while (ei >= 0) {
      let sup: i32 = tbl.specTgt[ei];
      if (sup >= 0 && tail < 32) {
        let seen: bool = false;
        for (let k: i32 = 0; k < tail; k += 1) { if (q[k] == sup) { seen = true; break; } }
        if (!seen) { q[tail] = sup; tail += 1; }
      }
      ei = tbl.specNext[ei];
    }
  }
  return false;
}

@unsafe
function resolveMemberDeep(
  tp: usize,
  childHead: ptr<i32>,
  childNext: ptr<i32>,
  ownerRelHead: ptr<i32>,
  ownerRelNext: ptr<i32>,
  baseSym: i32,
  memberId: i32
): i32 {
  if (tp == 0 || baseSym < 0 || memberId < 0) return -1;
  let q: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let head: i32 = 0;
  let tail: i32 = 0;
  q[tail] = baseSym;
  tail += 1;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  while (head < tail) {
    let cur: i32 = q[head];
    head += 1;
    let direct: i32 = findChildByName(tp, childHead, childNext, cur, memberId);
    if (direct >= 0) return direct;
    if (cur < 0 || cur >= tbl.symCount) continue;
    let ce: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, cur));
    if (ce.typeNameId >= 0) {
      let tSym: i32 = sysmlQueryResolve(tp, ce.parentId, ce.typeNameId);
      if (tSym >= 0 && tail < 64) {
        let seen: bool = false;
        for (let k: i32 = 0; k < tail; k += 1) { if (q[k] == tSym) { seen = true; break; } }
        if (!seen) { q[tail] = tSym; tail += 1; }
      }
    }
    if (ce.superNameId >= 0) {
      let sSym: i32 = resolveInScopeOrInherited(tp, childHead, childNext, ce.parentId, ce.superNameId);
      if (sSym < 0) sSym = sysmlResolveSuperTarget(tp, cur, ce.parentId, ce.superNameId);
      if (sSym >= 0 && tail < 64) {
        let seen: bool = false;
        for (let k: i32 = 0; k < tail; k += 1) { if (q[k] == sSym) { seen = true; break; } }
        if (!seen) { q[tail] = sSym; tail += 1; }
      }
    }
    let ri: i32 = ownerRelHead[cur];
    while (ri >= 0) {
      let rr: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
      if ((rr.kind == REL_SPECIALIZES || rr.kind == REL_REDEFINES) && rr.tgtNameId >= 0) {
        let tgt: i32 = resolveInScopeOrInherited(tp, childHead, childNext, ce.parentId, rr.tgtNameId);
        if (tgt < 0) tgt = sysmlResolveSuperTarget(tp, cur, ce.parentId, rr.tgtNameId);
        if (tgt >= 0 && tail < 64) {
          let seen: bool = false;
          for (let k: i32 = 0; k < tail; k += 1) { if (q[k] == tgt) { seen = true; break; } }
          if (!seen) { q[tail] = tgt; tail += 1; }
        }
      }
      ri = ownerRelNext[ri];
    }
  }
  return sysmlResolveMember(tp, baseSym, memberId);
}

@unsafe
function resolveFeatureChainInScope(
  tp: usize,
  childHead: ptr<i32>,
  childNext: ptr<i32>,
  ownerRelHead: ptr<i32>,
  ownerRelNext: ptr<i32>,
  scopeId: i32,
  bodyScopeId: i32,
  p: usize,
  len: i32
): i32 {
  if (tp == 0 || p == 0 || len <= 0) return -1;
  let segStart: i32 = 0;
  let curSym: i32 = -1;
  let segIdx: i32 = 0;
  for (let i: i32 = 0; i <= len; i += 1) {
    let isSep: bool = i == len || (load<u8>(p + (i as usize)) as i32) == 46;
    if (!isSep) continue;
    let sl: i32 = i - segStart;
    if (sl > 0) {
      let segPtr: usize = p + (segStart as usize);
      let segId: i32 = sysmlIntern(tp, segPtr, sl);
      if (segIdx == 0) {
        if (stdSliceEq(segPtr, sl, "self" as usize, 4)) {
          curSym = findChildByName(tp, childHead, childNext, bodyScopeId, segId);
          if (curSym < 0) curSym = findChildByName(tp, childHead, childNext, scopeId, segId);
          if (curSym < 0) curSym = scopeId >= 0 ? scopeId : bodyScopeId;
        } else if (stdSliceEq(segPtr, sl, "that" as usize, 4)) {
          curSym = findChildByName(tp, childHead, childNext, bodyScopeId, segId);
          if (curSym < 0 && bodyScopeId >= 0) {
            curSym = changetype<SysmlSymEntry>(sysmlSymPtr(tp, bodyScopeId)).parentId;
          }
          if (curSym < 0) curSym = scopeId;
        } else {
          curSym = sysmlQueryResolve(tp, scopeId, segId);
          if (curSym < 0 && bodyScopeId != scopeId) curSym = sysmlQueryResolve(tp, bodyScopeId, segId);
        }
      } else {
        curSym = resolveMemberDeep(tp, childHead, childNext, ownerRelHead, ownerRelNext, curSym, segId);
      }
      if (curSym < 0) return -1;
      segIdx += 1;
    }
    segStart = i + 1;
  }
  return curSym;
}

@unsafe
function resolveRedefinedTarget(
  tp: usize,
  childHead: ptr<i32>,
  childNext: ptr<i32>,
  ownerRelHead: ptr<i32>,
  ownerRelNext: ptr<i32>,
  subE: SysmlSymEntry,
  tgtNameId: i32
): i32 {
  if (tp == 0 || tgtNameId < 0) return -1;
  let qp: usize = sysmlStrPtr(tp, tgtNameId);
  let ql: i32 = sysmlStrLen(tp, tgtNameId);
  let lastSep: i32 = -1;
  for (let i: i32 = 0; i + 1 < ql; i += 1) {
    if ((load<u8>(qp + (i as usize)) as i32) == 58 && (load<u8>(qp + ((i + 1) as usize)) as i32) == 58) {
      lastSep = i;
    }
  }
  if (lastSep >= 0) {
    let qHit: i32 = sysmlLookupByQName(tp, tgtNameId);
    if (qHit >= 0) return qHit;
    let ownerPartId: i32 = sysmlIntern(tp, qp, lastSep);
    let leafId: i32 = sysmlIntern(tp, qp + ((lastSep + 2) as usize), ql - lastSep - 2);
    let ownerSym: i32 = sysmlResolveSuperTarget(tp, -1, subE.parentId, ownerPartId);
    if (ownerSym >= 0) {
      let hit: i32 = resolveMemberDeep(tp, childHead, childNext, ownerRelHead, ownerRelNext, ownerSym, leafId);
      if (hit >= 0) return hit;
    }
    return -1;
  }

  let ownerClass: i32 = subE.parentId;
  if (ownerClass >= 0) {
    let q: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let head: i32 = 0;
    let tail: i32 = 0;
    q[tail] = ownerClass;
    tail += 1;
    let tbl: SysmlTable = changetype<SysmlTable>(tp);
    while (head < tail) {
      let cur: i32 = q[head];
      head += 1;
      if (cur != ownerClass) {
        let hit: i32 = findChildByName(tp, childHead, childNext, cur, tgtNameId);
        if (hit >= 0) return hit;
      }
      if (cur < 0 || cur >= tbl.symCount) continue;
      let ce: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, cur));
      if (ce.superNameId >= 0) {
        let sSym: i32 = sysmlResolveSuperTarget(tp, cur, ce.parentId, ce.superNameId);
        if (sSym >= 0 && tail < 64) {
          let seen: bool = false;
          for (let k: i32 = 0; k < tail; k += 1) { if (q[k] == sSym) { seen = true; break; } }
          if (!seen) { q[tail] = sSym; tail += 1; }
        }
      }
      if (ce.typeNameId >= 0) {
        let tSym: i32 = sysmlQueryResolve(tp, ce.parentId, ce.typeNameId);
        if (tSym >= 0 && tail < 64) {
          let seen: bool = false;
          for (let k: i32 = 0; k < tail; k += 1) { if (q[k] == tSym) { seen = true; break; } }
          if (!seen) { q[tail] = tSym; tail += 1; }
        }
      }
      let ri: i32 = ownerRelHead[cur];
      while (ri >= 0) {
        let rr: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
        if ((rr.kind == REL_SPECIALIZES || rr.kind == REL_REDEFINES) && rr.tgtNameId >= 0) {
          let tgt: i32 = sysmlResolveSuperTarget(tp, cur, ce.parentId, rr.tgtNameId);
          if (tgt >= 0 && tail < 64) {
            let seen: bool = false;
            for (let k: i32 = 0; k < tail; k += 1) { if (q[k] == tgt) { seen = true; break; } }
            if (!seen) { q[tail] = tgt; tail += 1; }
          }
        }
        ri = ownerRelNext[ri];
      }
    }
  }
  return -1;
}

export fn sysmlRunStaticLints(tp: usize, diagBufPtr: usize): i32 {
  if (tp == 0 || diagBufPtr == 0) return 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let startCount: i32 = 0;

  // Build O(S + R) adjacency indices once so requirement/verification/ontology/satisfaction checks never scan O(S*R) or O(R^2)
  let symN: i32 = tbl.symCount > 0 ? tbl.symCount : 1;
  let relN: i32 = tbl.relCount > 0 ? tbl.relCount : 1;
  let childHead: ptr<i32> = stdAlloc(symN * 4) as ptr<i32>;
  let childNext: ptr<i32> = stdAlloc(symN * 4) as ptr<i32>;
  let ownerRelHead: ptr<i32> = stdAlloc(symN * 4) as ptr<i32>;
  let ownerRelNext: ptr<i32> = stdAlloc(relN * 4) as ptr<i32>;
  for (let i: i32 = 0; i < symN; i += 1) {
    childHead[i] = -1;
    childNext[i] = -1;
    ownerRelHead[i] = -1;
  }
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let pId: i32 = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i)).parentId;
    if (pId >= 0 && pId < tbl.symCount) {
      childNext[i] = childHead[pId];
      childHead[pId] = i;
    }
  }
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let oId: i32 = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri)).ownerSymId;
    if (oId >= 0 && oId < tbl.symCount) {
      ownerRelNext[ri] = ownerRelHead[oId];
      ownerRelHead[oId] = ri;
    } else {
      ownerRelNext[ri] = -1;
    }
  }

  // 1001: CST parse errors
  let ca: CstArena = changetype<CstArena>(tbl.arenaPtr);
  for (let i: i32 = 0; i < ca.nodeCount; i += 1) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(tbl.arenaPtr, i));
    if (cn.kind == CST_ERROR) {
      let msg: ptr<u8> = "Parse error in SysML v2 / KerML construct." as ptr<u8>;
      diagBufEmit(diagBufPtr, 1001, cn.start, cn.end, msg as usize, 41);
    }
  }

  // 2001: Duplicate members
  for (let di: i32 = 0; di < tbl.dupCount; di += 1) {
    let cid: i32 = tbl.dupCstIdsPtr[di];
    let cn: CstNode = changetype<CstNode>(cstNodePtr(tbl.arenaPtr, cid));
    let msg: ptr<u8> = "Duplicate member declared in namespace." as ptr<u8>;
    diagBufEmit(diagBufPtr, 2001, cn.start, cn.end, msg as usize, 39);
  }

  // 4001: Circular specialization cycles
  for (let ci: i32 = 0; ci < tbl.cycleCount; ci += 1) {
    let sid: i32 = tbl.cycleSymIdsPtr[ci];
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, sid));
    emitDiagStr(
      diagBufPtr,
      4001,
      se.startByte,
      se.endByte,
      "Circular specialization detected on '" as ptr<u8>,
      sysmlStrPtr(tp, se.nameId),
      sysmlStrLen(tp, se.nameId),
      "'." as ptr<u8>
    );
  }

  // Track which requirements have at least one verifier
  let verifiedFlags: ptr<i32> = stdAllocCheck(tbl.symCount);
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.kind == REL_VERIFIES && r.srcNameId >= 0) {
      let scopeId: i32 = r.ownerSymId;
      let targetSym: i32 = sysmlQueryResolve(tp, scopeId, r.srcNameId);
      if (targetSym >= 0 && targetSym < tbl.symCount) verifiedFlags[targetSym] = 1;
    }
  }

  // Reusable expression arena across symbols
  let valEa: usize = 0;

  // Symbol-level lints: 1003, 1004, 1005, 3003, 3004, 4003, 4006, 4007, 4008, 4009, 4010, 4011
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    let np: usize = sysmlStrPtr(tp, se.nameId);
    let nl: i32 = sysmlStrLen(tp, se.nameId);

    if (nl > 0) {
      let c0: i32 = load<u8>(np) as i32;
      if (se.kind == SYM_DEF && isLowerAscii(c0)) {
        emitDiagStr(diagBufPtr, 1003, se.startByte, se.endByte, "Definition '" as ptr<u8>, np, nl, "' should start with an uppercase letter." as ptr<u8>);
      } else if (se.kind == SYM_USAGE && isUpperAscii(c0)) {
        emitDiagStr(diagBufPtr, 1004, se.startByte, se.endByte, "Usage '" as ptr<u8>, np, nl, "' should start with a lowercase letter." as ptr<u8>);
      } else if (se.kind == SYM_PACKAGE && isLowerAscii(c0)) {
        emitDiagStr(diagBufPtr, 1005, se.startByte, se.endByte, "Package '" as ptr<u8>, np, nl, "' should start with an uppercase letter." as ptr<u8>);
      }
    }

    // 3004: invalid multiplicity bounds [lower..upper]
    if (se.hasMult != 0 && (se.multLow <= -3 || se.multHigh <= -3 || (se.multLow >= 0 && se.multHigh >= 0 && se.multLow > se.multHigh))) {
      emitDiagStr(diagBufPtr, 3004, se.startByte, se.endByte, "Invalid multiplicity bounds on '" as ptr<u8>, np, nl, "'." as ptr<u8>);
    }

    // 3001: Type mismatch on literal assignment vs declared scalar type & 3015 call arity
    if (se.valCstId >= 0) {
      let symArena: usize = sysmlSymArena(tp, i);
      let symSrc: usize = symArena != 0 ? changetype<CstArena>(symArena).srcPtr : ca.srcPtr;
      let needExprLower: bool = se.typeNameId >= 0;
      if (!needExprLower && symArena != 0) {
        let vnNode: CstNode = changetype<CstNode>(cstNodePtr(symArena, se.valCstId));
        needExprLower = spanHasChar(symSrc, vnNode.start, vnNode.end, 40) || spanHasChar(symSrc, vnNode.start, vnNode.end, 62);
      }
      if (needExprLower && symArena != 0) {
      if (valEa == 0) valEa = sysmlExprArenaNew(64);
      changetype<SysmlExprArena>(valEa).count = 0;
      let valEid: i32 = sysmlLowerCstExpr(valEa, symArena, se.valCstId);
      if (valEid >= 0) {
        let vn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(valEa, valEid));
        if (se.typeNameId >= 0) {
          let tpPtr: usize = sysmlStrPtr(tp, se.typeNameId);
          let tpLen: i32 = sysmlStrLen(tp, se.typeNameId);
          // Strip `ScalarValues::` prefix if present
          if (tpLen > 14 && stdSliceEq(tpPtr, 14, "ScalarValues::" as usize, 14)) {
            tpPtr = tpPtr + 14;
            tpLen = tpLen - 14;
          }
          let isRealOrInt: bool =
            stdSliceEq(tpPtr, tpLen, "Real" as usize, 4) ||
            stdSliceEq(tpPtr, tpLen, "Integer" as usize, 7) ||
            stdSliceEq(tpPtr, tpLen, "Natural" as usize, 7) ||
            stdSliceEq(tpPtr, tpLen, "Positive" as usize, 8) ||
            stdSliceEq(tpPtr, tpLen, "Rational" as usize, 8) ||
            stdSliceEq(tpPtr, tpLen, "Complex" as usize, 7) ||
            stdSliceEq(tpPtr, tpLen, "Number" as usize, 6) ||
            stdSliceEq(tpPtr, tpLen, "NumericalValue" as usize, 14);
          let isBool: bool = stdSliceEq(tpPtr, tpLen, "Boolean" as usize, 7);
          let isStr: bool = stdSliceEq(tpPtr, tpLen, "String" as usize, 6);
          if ((isRealOrInt && (vn.kind == SE_STR || vn.kind == SE_BOOL)) || (isBool && (vn.kind == SE_STR || vn.kind == SE_NUM)) || (isStr && (vn.kind == SE_NUM || vn.kind == SE_BOOL))) {
            emitDiagStr(diagBufPtr, 3001, se.startByte, se.endByte, "Type mismatch assigning value to '" as ptr<u8>, np, nl, "'." as ptr<u8>);
          }
          // 3003: ISQ dimensional mismatch between declared type & value unit
          let valUnit: usize = sysmlExprUnitSpec(valEa, valEid);
          if (valUnit != 0) {
            let declUnit: usize = sysmlDeclaredUnitSpec(tp, i);
            if (declUnit != 0 && !unitCompatible(declUnit, valUnit)) {
              emitDiagStr(diagBufPtr, 3003, se.startByte, se.endByte, "Dimensional mismatch on feature '" as ptr<u8>, np, nl, "'." as ptr<u8>);
            }
          }
        }
        // 3015: Invocation argument arity check on action/calc/function calls
        let exprCnt: i32 = changetype<SysmlExprArena>(valEa).count;
        for (let ei: i32 = 0; ei < exprCnt; ei += 1) {
          let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(valEa, ei));
          if (en.kind == SE_CALL && en.textPtr != 0 && en.textLen > 0) {
            let calleeId: i32 = sysmlIntern(tp, en.textPtr, en.textLen);
            let calleeSym: i32 = sysmlQueryResolve(tp, se.parentId, calleeId);
            if (calleeSym >= 0 && calleeSym < tbl.symCount) {
              let ce: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, calleeSym));
              if (ce.kind == SYM_DEF && (kwEq(tp, ce.elemKwId, "calc" as ptr<u8>, 4) || kwEq(tp, ce.elemKwId, "action" as ptr<u8>, 6) || kwEq(tp, ce.elemKwId, "function" as ptr<u8>, 8))) {
                let minMaxBox: ptr<i32> = stdAlloc(8) as ptr<i32>;
                computeCalleeArity(tp, childHead, childNext, ownerRelHead, ownerRelNext, calleeSym, minMaxBox);
                let minIn: i32 = minMaxBox[0];
                let maxIn: i32 = minMaxBox[1];
                if (maxIn > 0) {
                  let gotArgs: i32 = countCallArgsAtSite(symArena, symSrc, se.valCstId, en.textPtr, en.textLen);
                  if (gotArgs >= 0 && (gotArgs < minIn || gotArgs > maxIn)) {
                    emitDiagStr(diagBufPtr, 3015, se.startByte, se.endByte, "Invalid invocation arity for '" as ptr<u8>, en.textPtr, en.textLen, "'." as ptr<u8>);
                  }
                }
              }
            }
          }
        }
      }
      }
    }

    // 4005: Ontological inconsistency (specializing mutually disjoint types)
    if (se.superNameId >= 0) {
      let sup1: i32 = -1;
      let ri: i32 = ownerRelHead[i];
      while (ri >= 0) {
        let rr: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
        if (rr.kind == REL_SPECIALIZES && rr.tgtNameId >= 0) {
          if (sup1 < 0) {
            sup1 = rr.tgtNameId;
          } else {
            let o1: i32 = ontoIntern(tbl.ontoPtr, sysmlStrPtr(tp, sup1), sysmlStrLen(tp, sup1));
            let o2: i32 = ontoIntern(tbl.ontoPtr, sysmlStrPtr(tp, rr.tgtNameId), sysmlStrLen(tp, rr.tgtNameId));
            if (ontoAreDisjoint(tbl.ontoPtr, o1, o2)) {
              emitDiagStr(diagBufPtr, 4005, se.startByte, se.endByte, "Ontological inconsistency: disjoint supertypes on '" as ptr<u8>, np, nl, "'." as ptr<u8>);
            }
          }
        }
        ri = ownerRelNext[ri];
      }
    }

    // 4003 / 4007 / 4009: empty definitions / packages / verification cases
    if (se.memberCount == 0 && (se.flags & SYF_ABSTRACT) == 0 && se.valCstId < 0) {
      if (se.kind == SYM_PACKAGE) {
        emitDiagStr(diagBufPtr, 4007, se.startByte, se.endByte, "Empty package '" as ptr<u8>, np, nl, "'." as ptr<u8>);
      } else if (se.kind == SYM_DEF && kwEq(tp, se.elemKwId, "verification" as ptr<u8>, 12)) {
        emitDiagStr(diagBufPtr, 4009, se.startByte, se.endByte, "Empty verification case '" as ptr<u8>, np, nl, "'." as ptr<u8>);
      } else if (se.kind == SYM_DEF && se.superNameId < 0) {
        emitDiagStr(diagBufPtr, 4003, se.startByte, se.endByte, "Empty definition '" as ptr<u8>, np, nl, "'." as ptr<u8>);
      }
    }

    // 4004: Abstract requirement specialization of a concrete requirement
    if (kwEq(tp, se.elemKwId, "requirement" as ptr<u8>, 11) && (se.flags & SYF_ABSTRACT) != 0 && se.superNameId >= 0) {
      let supReqSym: i32 = sysmlQueryResolve(tp, se.parentId, se.superNameId);
      if (supReqSym >= 0) {
        let supReqE: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, supReqSym));
        if ((supReqE.flags & SYF_ABSTRACT) == 0) {
          let msg4: ptr<u8> = "Cannot make an existing concrete requirement abstract." as ptr<u8>;
          diagBufEmit(diagBufPtr, 4004, se.startByte, se.endByte, msg4 as usize, 52);
        }
      }
    }

    // Requirement checks: 4006 missing-subject, 4008 requirement-without-constraint, 4011 unverified-requirement
    if (kwEq(tp, se.elemKwId, "requirement" as ptr<u8>, 11) && (se.flags & SYF_ABSTRACT) == 0) {
      let hasSubject: bool = false;
      let hasReqConstraint: bool = false;
      let j: i32 = childHead[i];
      while (j >= 0) {
        let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
        if (kwEq(tp, ch.elemKwId, "subject" as ptr<u8>, 7)) hasSubject = true;
        if (kwEq(tp, ch.elemKwId, "require" as ptr<u8>, 7) || kwEq(tp, ch.elemKwId, "constraint" as ptr<u8>, 10)) {
          hasReqConstraint = true;
        }
        j = childNext[j];
      }
      if (!hasSubject && se.kind == SYM_DEF) {
        emitDiagStr(diagBufPtr, 4006, se.startByte, se.endByte, "Requirement '" as ptr<u8>, np, nl, "' has no specified subject." as ptr<u8>);
      }
      if (!hasReqConstraint && se.docStart < 0 && se.kind == SYM_DEF) {
        emitDiagStr(diagBufPtr, 4008, se.startByte, se.endByte, "Requirement '" as ptr<u8>, np, nl, "' lacks constraint or doc." as ptr<u8>);
      }
      if (se.kind == SYM_DEF && verifiedFlags[i] == 0) {
        emitDiagStr(diagBufPtr, 4011, se.startByte, se.endByte, "Requirement '" as ptr<u8>, np, nl, "' is not verified." as ptr<u8>);
      }
    }

    // Verification case missing objective/verify (4010)
    if (kwEq(tp, se.elemKwId, "verification" as ptr<u8>, 12) && se.kind == SYM_DEF) {
      let hasObj: bool = false;
      let j: i32 = childHead[i];
      while (j >= 0) {
        let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
        if (kwEq(tp, ch.elemKwId, "objective" as ptr<u8>, 9)) {
          hasObj = true;
          break;
        }
        j = childNext[j];
      }
      if (!hasObj) {
        let rj: i32 = ownerRelHead[i];
        while (rj >= 0) {
          let rr: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, rj));
          if (rr.kind == REL_VERIFIES) {
            hasObj = true;
            break;
          }
          rj = ownerRelNext[rj];
        }
      }
      if (!hasObj) {
        emitDiagStr(diagBufPtr, 4010, se.startByte, se.endByte, "Verification case '" as ptr<u8>, np, nl, "' lacks objective or verify." as ptr<u8>);
      }
    }
  }

  // Relationship-level lints: 2002, 2003, 2004, 2005, 2006, 3002, 3005, 3006, 3007, 4005
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    let scopeId: i32 = r.ownerSymId >= 0 ? changetype<SysmlSymEntry>(sysmlSymPtr(tp, r.ownerSymId)).parentId : -1;
    let bodyScope: i32 = r.ownerSymId;

    if (r.kind == REL_TYPED_BY || r.kind == REL_SPECIALIZES) {
      if (r.tgtNameId >= 0) {
        let tp2: usize = sysmlStrPtr(tp, r.tgtNameId);
        let tl2: i32 = sysmlStrLen(tp, r.tgtNameId);
        let resolved: bool = sysmlQueryResolve(tp, scopeId, r.tgtNameId) >= 0;
        if (!resolved && r.kind == REL_SPECIALIZES) {
          resolved = sysmlResolveSuperTarget(tp, bodyScope, scopeId, r.tgtNameId) >= 0;
        }
        if (!resolved && spanHasChar(tp2, 0, tl2, 46)) {
          resolved = resolveFeatureChainInScope(tp, childHead, childNext, ownerRelHead, ownerRelNext, scopeId, bodyScope, tp2, tl2) >= 0;
        }
        if (!resolved) {
          let isBuiltin: bool = isKnownStdlibTypeName(tp2, tl2) || isKnownStdlibImport(tp2, tl2);
          if (!isBuiltin) {
            emitDiagStr(diagBufPtr, 2002, r.startByte, r.endByte, "Symbol '" as ptr<u8>, tp2, tl2, "' not found in scope." as ptr<u8>);
          }
        }
      }
    } else if (r.kind == REL_ALLOCATES) {
      if (r.srcNameId >= 0 && resolveFeatureChainInScope(tp, childHead, childNext, ownerRelHead, ownerRelNext, bodyScope, bodyScope, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId)) < 0) {
        emitDiagStr(diagBufPtr, 2004, r.startByte, r.endByte, "Allocation source '" as ptr<u8>, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId), "' unresolved." as ptr<u8>);
      }
      if (r.tgtNameId >= 0 && resolveFeatureChainInScope(tp, childHead, childNext, ownerRelHead, ownerRelNext, bodyScope, bodyScope, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId)) < 0) {
        emitDiagStr(diagBufPtr, 2003, r.startByte, r.endByte, "Allocation target '" as ptr<u8>, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId), "' unresolved." as ptr<u8>);
      }
    } else if (r.kind == REL_TRANSITIONS) {
      if (r.srcNameId >= 0 && sysmlQueryResolve(tp, bodyScope, r.srcNameId) < 0) {
        emitDiagStr(diagBufPtr, 2006, r.startByte, r.endByte, "Transition source state '" as ptr<u8>, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId), "' unresolved." as ptr<u8>);
      }
      if (r.tgtNameId >= 0 && sysmlQueryResolve(tp, bodyScope, r.tgtNameId) < 0) {
        emitDiagStr(diagBufPtr, 2006, r.startByte, r.endByte, "Transition target state '" as ptr<u8>, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId), "' unresolved." as ptr<u8>);
      }
    } else if (r.kind == REL_CONNECTS) {
      if (r.srcNameId >= 0 && r.tgtNameId >= 0) {
        let sSym: i32 = resolveFeatureChainInScope(tp, childHead, childNext, ownerRelHead, ownerRelNext, bodyScope, bodyScope, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId));
        let tSym: i32 = resolveFeatureChainInScope(tp, childHead, childNext, ownerRelHead, ownerRelNext, bodyScope, bodyScope, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
        if (sSym >= 0 && tSym >= 0) {
          let sE: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, sSym));
          let tE: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, tSym));
          if (kwEq(tp, sE.elemKwId, "port" as ptr<u8>, 4) && kwEq(tp, tE.elemKwId, "port" as ptr<u8>, 4)) {
            if (!sysmlPortsCompatible(tp, sSym, tSym)) {
              emitDiagStr(diagBufPtr, 3002, r.startByte, r.endByte, "Incompatible port connection at '" as ptr<u8>, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId), "'." as ptr<u8>);
            }
          }
          let uA: usize = sysmlInferUnitSpec(tp, sSym);
          let uB: usize = sysmlInferUnitSpec(tp, tSym);
          if (uA != 0 && uB != 0 && !unitCompatible(uA, uB)) {
            emitDiagStr(diagBufPtr, 3007, r.startByte, r.endByte, "Dimensional connection mismatch at '" as ptr<u8>, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId), "'." as ptr<u8>);
          }
        }
      }
    } else if (r.kind == REL_SATISFIES && r.srcNameId >= 0) {
      let reqSym: i32 = sysmlQueryResolve(tp, bodyScope, r.srcNameId);
      if (reqSym >= 0) {
        let rs: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, reqSym));
        if (!kwEq(tp, rs.elemKwId, "requirement" as ptr<u8>, 11)) {
          emitDiagStr(diagBufPtr, 3005, r.startByte, r.endByte, "Target of satisfy '" as ptr<u8>, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId), "' is not a requirement." as ptr<u8>);
        }
      }
    } else if (r.kind == REL_IMPORT) {
      // 2005: Unresolved import (check only when target isn't a known stdlib root)
      if (r.tgtNameId >= 0 && tbl.symCount > 0) {
        let tp2: usize = sysmlStrPtr(tp, r.tgtNameId);
        let tl2: i32 = sysmlStrLen(tp, r.tgtNameId);
        let impSym: i32 = sysmlLookupByQName(tp, r.tgtNameId);
        if (impSym < 0) impSym = sysmlLookupByName(tp, r.tgtNameId);
        if (impSym < 0 && !isKnownStdlibImport(tp2, tl2)) {
          emitDiagStr(diagBufPtr, 2005, r.startByte, r.endByte, "Unresolved import '" as ptr<u8>, tp2, tl2, "'." as ptr<u8>);
        }
      }
    } else if (r.kind == REL_REDEFINES && r.ownerSymId >= 0 && r.tgtNameId >= 0) {
      // SOTA KerML normative: redefinition covariance (3001) & multiplicity refinement (3004)
      let subE: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, r.ownerSymId));
      let supSym: i32 = resolveRedefinedTarget(tp, childHead, childNext, ownerRelHead, ownerRelNext, subE, r.tgtNameId);
      if (supSym >= 0) {
        let supE: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, supSym));
        if (subE.typeNameId >= 0 && supE.typeNameId >= 0) {
          let tSub: i32 = sysmlQueryResolve(tp, subE.parentId, subE.typeNameId);
          let tSup: i32 = sysmlQueryResolve(tp, supE.parentId, supE.typeNameId);
          if (tSub >= 0 && tSup >= 0 && tSub != tSup && !sysmlIsSubtype(tp, tSub, tSup) && !hasCommonNonRootAncestor(tp, tSub, tSup)) {
            emitDiagStr(diagBufPtr, 3001, r.startByte, r.endByte, "Redefinition type covariance violated on '" as ptr<u8>, sysmlStrPtr(tp, subE.nameId), sysmlStrLen(tp, subE.nameId), "'." as ptr<u8>);
          }
        }
        if (subE.hasMult != 0 && supE.hasMult != 0) {
          if (
            (subE.multLow >= 0 && supE.multLow >= 0 && subE.multLow < supE.multLow) ||
            (supE.multHigh >= 0 && subE.multHigh != -2 && (subE.multHigh == -1 || subE.multHigh > supE.multHigh))
          ) {
            emitDiagStr(diagBufPtr, 3004, r.startByte, r.endByte, "Redefinition multiplicity exceeds base bounds on '" as ptr<u8>, sysmlStrPtr(tp, subE.nameId), sysmlStrLen(tp, subE.nameId), "'." as ptr<u8>);
          }
        }
      }
    } else if (r.kind == REL_VERIFIES && r.srcNameId >= 0) {
      let reqSym: i32 = sysmlQueryResolve(tp, bodyScope, r.srcNameId);
      if (reqSym >= 0) {
        let rs: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, reqSym));
        if (!kwEq(tp, rs.elemKwId, "requirement" as ptr<u8>, 11)) {
          emitDiagStr(diagBufPtr, 3006, r.startByte, r.endByte, "Target of verify '" as ptr<u8>, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId), "' is not a requirement." as ptr<u8>);
        }
      }
    }
  }

  // 4002: Circular satisfaction check on REL_SATISFIES graph (O(R) via ownerRelHead)
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.kind != REL_SATISFIES || r.srcNameId < 0 || r.ownerSymId < 0 || r.ownerSymId >= tbl.symCount) continue;
    let ownerE: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, r.ownerSymId));
    let targetReq: i32 = sysmlQueryResolve(tp, r.ownerSymId, r.srcNameId);
    if (targetReq == r.ownerSymId) {
      emitDiagStr(diagBufPtr, 4002, r.startByte, r.endByte, "Circular satisfaction on '" as ptr<u8>, sysmlStrPtr(tp, ownerE.nameId), sysmlStrLen(tp, ownerE.nameId), "'." as ptr<u8>);
    } else if (targetReq >= 0 && targetReq < tbl.symCount) {
      let rj: i32 = ownerRelHead[targetReq];
      while (rj >= 0) {
        let r2: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, rj));
        if (r2.kind == REL_SATISFIES && r2.srcNameId >= 0) {
          let backSym: i32 = sysmlQueryResolve(tp, targetReq, r2.srcNameId);
          if (backSym == r.ownerSymId) {
            emitDiagStr(diagBufPtr, 4002, r.startByte, r.endByte, "Circular satisfaction involving '" as ptr<u8>, sysmlStrPtr(tp, ownerE.nameId), sysmlStrLen(tp, ownerE.nameId), "'." as ptr<u8>);
            break;
          }
        }
        rj = ownerRelNext[rj];
      }
    }
  }

  return startCount;
}

@unsafe
function computeCalleeArity(
  tp: usize,
  childHead: ptr<i32>,
  childNext: ptr<i32>,
  ownerRelHead: ptr<i32>,
  ownerRelNext: ptr<i32>,
  calleeSym: i32,
  outMinMax: ptr<i32>
): void {
  let minIn: i32 = 0;
  let maxIn: i32 = 0;
  let q: ptr<i32> = stdAlloc(16 * 4) as ptr<i32>;
  let head: i32 = 0;
  let tail: i32 = 0;
  q[tail] = calleeSym;
  tail += 1;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  while (head < tail) {
    let cur: i32 = q[head];
    head += 1;
    if (cur < 0 || cur >= tbl.symCount) continue;
    let curMin: i32 = 0;
    let curMax: i32 = 0;
    let ci: i32 = childHead[cur];
    while (ci >= 0) {
      let cp: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, ci));
      if ((cp.flags & SYF_IN) != 0) {
        curMax += 1;
        let isOpt: bool = cp.valCstId >= 0 || (cp.hasMult != 0 && cp.multLow == 0);
        if (!isOpt) curMin += 1;
      }
      ci = childNext[ci];
    }
    if (curMax > 0) {
      minIn = curMin;
      maxIn = curMax;
      break;
    }
    let ce: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, cur));
    if (ce.superNameId >= 0) {
      let sSym: i32 = sysmlResolveSuperTarget(tp, cur, ce.parentId, ce.superNameId);
      if (sSym >= 0 && tail < 16) {
        let seenQ: bool = false;
        for (let k: i32 = 0; k < tail; k += 1) { if (q[k] == sSym) { seenQ = true; break; } }
        if (!seenQ) { q[tail] = sSym; tail += 1; }
      }
    }
    let ri: i32 = ownerRelHead[cur];
    while (ri >= 0) {
      let rr: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
      if (rr.kind == REL_SPECIALIZES && rr.tgtNameId >= 0) {
        let sSym2: i32 = sysmlResolveSuperTarget(tp, cur, ce.parentId, rr.tgtNameId);
        if (sSym2 >= 0 && tail < 16) {
          let seenQ2: bool = false;
          for (let k: i32 = 0; k < tail; k += 1) { if (q[k] == sSym2) { seenQ2 = true; break; } }
          if (!seenQ2) { q[tail] = sSym2; tail += 1; }
        }
      }
      ri = ownerRelNext[ri];
    }
  }
  outMinMax[0] = minIn;
  outMinMax[1] = maxIn;
}

@unsafe
function countCallArgsInList(arenaPtr: usize, nodeId: i32, depth: i32): i32 {
  if (arenaPtr == 0 || nodeId < 0 || depth > 24) return 0;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (cn.kind == CST_R_CALL_ARG) return 1;
  let cnt: i32 = 0;
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    let chn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
    if (chn.kind == CST_R_CALL_ARG) {
      cnt += 1;
    } else if (chn.kind != CST_R_ARG_LIST) {
      cnt += countCallArgsInList(arenaPtr, ch, depth + 1);
    }
    ch = chn.nextSibling;
  }
  return cnt;
}

@unsafe
function findArgListAtOffset(arenaPtr: usize, nodeId: i32, minStart: i32, bestPtr: ptr<i32>, bestStartPtr: ptr<i32>, depth: i32): void {
  if (arenaPtr == 0 || nodeId < 0 || depth > 32) return;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (cn.end <= minStart) return;
  if (cn.kind == CST_R_ARG_LIST && cn.start >= minStart) {
    if (bestPtr[0] < 0 || cn.start < bestStartPtr[0]) {
      bestPtr[0] = nodeId;
      bestStartPtr[0] = cn.start;
    }
    return;
  }
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    findArgListAtOffset(arenaPtr, ch, minStart, bestPtr, bestStartPtr, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
}

@unsafe
function countCallArgsAtSite(arenaPtr: usize, srcPtr: usize, valCstId: i32, textPtr: usize, textLen: i32): i32 {
  if (arenaPtr == 0 || srcPtr == 0 || textPtr == 0 || textLen <= 0) return -1;
  let ca: CstArena = changetype<CstArena>(arenaPtr);
  let nameOff: i32 = (textPtr - srcPtr) as i32;
  if (nameOff < 0 || nameOff + textLen > ca.srcLen) return -1;

  // Check token immediately before callee name
  let prevPos: i32 = nameOff;
  while (prevPos > 0) {
    let b: i32 = load<u8>(srcPtr + ((prevPos - 1) as usize)) as i32;
    if (b == 32 || b == 9 || b == 10 || b == 13) prevPos -= 1;
    else break;
  }
  let isArrow: bool = prevPos >= 2 && (load<u8>(srcPtr + ((prevPos - 2) as usize)) as i32) == 45 && (load<u8>(srcPtr + ((prevPos - 1) as usize)) as i32) == 62;
  if (!isArrow && prevPos >= 1) {
    let pb: i32 = load<u8>(srcPtr + ((prevPos - 1) as usize)) as i32;
    if (pb == 46 || pb == 64) return -1;
    if (prevPos >= 3 && stdSliceEq(srcPtr + ((prevPos - 3) as usize), 3, "new" as usize, 3)) return -1;
  }

  let afterPos: i32 = nameOff + textLen;
  while (afterPos < ca.srcLen) {
    let b: i32 = load<u8>(srcPtr + (afterPos as usize)) as i32;
    if (b == 32 || b == 9 || b == 10 || b == 13) afterPos += 1;
    else break;
  }
  if (afterPos < ca.srcLen && (load<u8>(srcPtr + (afterPos as usize)) as i32) == 40) {
    let p2: i32 = afterPos + 1;
    while (p2 < ca.srcLen) {
      let b: i32 = load<u8>(srcPtr + (p2 as usize)) as i32;
      if (b == 32 || b == 9 || b == 10 || b == 13) p2 += 1;
      else break;
    }
    let argCnt: i32 = 0;
    if (p2 < ca.srcLen && (load<u8>(srcPtr + (p2 as usize)) as i32) != 41) {
      let bestBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
      let bestStartBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
      bestBox[0] = -1;
      bestStartBox[0] = 2147483647;
      findArgListAtOffset(arenaPtr, valCstId, afterPos, bestBox, bestStartBox, 0);
      if (bestBox[0] < 0) return -1;
      argCnt = countCallArgsInList(arenaPtr, bestBox[0], 0);
    }
    return isArrow ? argCnt + 1 : argCnt;
  }
  if (isArrow) {
    if (afterPos < ca.srcLen) {
      let nb: i32 = load<u8>(srcPtr + (afterPos as usize)) as i32;
      if (nb == 123 || nb == 39 || nb == 34 || (nb >= 65 && nb <= 90) || (nb >= 97 && nb <= 122) || nb == 95) {
        return 2;
      }
    }
    return 1;
  }
  return -1;
}

function stdAllocCheck(cnt: i32): ptr<i32> {
  let n: i32 = cnt > 0 ? cnt : 1;
  let p: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i += 1) p[i] = 0;
  return p;
}
