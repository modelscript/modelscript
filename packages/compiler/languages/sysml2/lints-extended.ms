// SPDX-License-Identifier: AGPL-3.0-or-later
// Extended SysML v2 / KerML Diagnostic Lints (2011-2012, 3008-3011).
// Pure-ModelScript GC-free O(S + R) checks over SysmlTable and CstArena.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { hashMapU64Has, hashMapU64New, hashMapU64Set } from "../../std/collections/hashmap-u64";
import { diagBufCount, diagBufEmit, stdBufDataPtr, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../std/text/buf";
import { unitCompatible, unitDiv, unitIsDimensionless, unitLookup, unitMul, unitPow } from "../../std/units/units";
import { CST_ANON_LIST, CstArena, CstNode, cstNodePtr } from "../../dsl/linear-cst";
import {
  CST_R_ASSIGN_STMT,
  CST_R_BLOCK_BODY,
  CST_R_CTRL_STMT,
  CST_R_EXPR,
  CST_R_IMPORT_KIND,
  CST_R_NAMESPACE_MEMBER,
  CST_R_PREFIX_KW,
  CST_R_PREFIX_LIST,
  CST_R_STMT_END,
  cstField_lhs,
  sysmlGlrIsNamedRule,
} from "./glr-tables";
import {
  REL_CONNECTS,
  REL_IMPORT,
  REL_REDEFINES,
  REL_SPECIALIZES,
  SYM_DEF,
  SYM_IMPORT,
  SYM_USAGE,
  SYF_ABSTRACT,
  SYF_CONJUGATED,
  SYF_DERIVED,
  SYF_IN,
  SYF_OUT,
  SYF_READONLY,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlIntern,
  sysmlLookupByQName,
  sysmlRelArena,
  sysmlRelPtr,
  sysmlResolveSuperTarget,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "./indexer";
import {
  SE_BIN,
  SE_CALL,
  SE_IDENT,
  SE_IF,
  SE_NUM,
  SE_MEMBER,
  SE_UNARY,
  SE_UNIT,
  SOP_ADD,
  SOP_DIV,
  SOP_EQ,
  SOP_GE,
  SOP_GT,
  SOP_LE,
  SOP_LT,
  SOP_MUL,
  SOP_NEG,
  SOP_NEQ,
  SOP_POW,
  SOP_SUB,
  SysmlExprArena,
  SysmlExprNode,
  sysmlExprArenaNew,
  sysmlExprPtr,
  sysmlExprUnitSpec,
  sysmlLowerCstExpr,
} from "./expr-ir";
import { sysmlDeclaredUnitSpec, sysmlInferUnitSpec, sysmlQueryIsSubtype, sysmlQueryResolve, sysmlResolveMember } from "./queries";

function pairKey(a: i32, b: i32): u64 {
  return (((a as u64) & (0xFFFFFFFF as u64)) << (32 as u64)) | ((b as u64) & (0xFFFFFFFF as u64));
}

function kwEq(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

function emitDiagStr(
  diagBufPtr: usize,
  code: i32,
  s: i32,
  e: i32,
  prefix: ptr<u8>,
  namePtr: usize,
  nameLen: i32,
  suffix: ptr<u8>
): void {
  let b: usize = stdBufNew(128);
  if ((prefix as usize) != 0) stdBufStr(b, prefix);
  if (namePtr != 0 && nameLen > 0) stdBufSlice(b, namePtr, nameLen);
  if ((suffix as usize) != 0) stdBufStr(b, suffix);
  diagBufEmit(diagBufPtr, code, s, e, stdBufDataPtr(b), stdBufLen(b));
}

@unsafe
function spanHasChar(srcPtr: usize, start: i32, end: i32, ch: i32): bool {
  if (srcPtr == 0 || end <= start) return false;
  for (let i: i32 = start; i < end; i += 1) {
    if ((load<u8>(srcPtr + (i as usize)) as i32) == ch) return true;
  }
  return false;
}

@unsafe
function isWsByte(c: i32): bool {
  return c == 32 || c == 9 || c == 10 || c == 13;
}

@unsafe
function trimSpanStart(srcPtr: usize, s: i32, e: i32): i32 {
  let i: i32 = s;
  while (i < e && isWsByte(load<u8>(srcPtr + (i as usize)) as i32)) i += 1;
  return i;
}

@unsafe
function trimSpanEnd(srcPtr: usize, s: i32, e: i32): i32 {
  let i: i32 = e;
  while (i > s && isWsByte(load<u8>(srcPtr + ((i - 1) as usize)) as i32)) i -= 1;
  return i;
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
    stdSliceEq(p, len, "ISQChemistry" as usize, 12) ||
    stdSliceEq(p, len, "ISQAcoustics" as usize, 12) ||
    stdSliceEq(p, len, "ISQAtomicNuclear" as usize, 16) ||
    stdSliceEq(p, len, "ISQInformation" as usize, 14) ||
    stdSliceEq(p, len, "SI" as usize, 2) ||
    stdSliceEq(p, len, "SIPrefixes" as usize, 10) ||
    stdSliceEq(p, len, "Base" as usize, 4) ||
    stdSliceEq(p, len, "SysML" as usize, 5) ||
    stdSliceEq(p, len, "KerML" as usize, 5) ||
    stdSliceEq(p, len, "Quantities" as usize, 10) ||
    stdSliceEq(p, len, "MeasurementReferences" as usize, 21) ||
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
    stdSliceEq(p, len, "AnalysisCases" as usize, 13) ||
    stdSliceEq(p, len, "VerificationCases" as usize, 17) ||
    stdSliceEq(p, len, "UseCases" as usize, 8) ||
    stdSliceEq(p, len, "Views" as usize, 5) ||
    stdSliceEq(p, len, "Metadata" as usize, 8) ||
    stdSliceEq(p, len, "Occurrences" as usize, 11) ||
    stdSliceEq(p, len, "Performances" as usize, 12) ||
    stdSliceEq(p, len, "Collections" as usize, 11) ||
    stdSliceEq(p, len, "Objects" as usize, 7) ||
    stdSliceEq(p, len, "Observation" as usize, 11) ||
    stdSliceEq(p, len, "Clocks" as usize, 6) ||
    stdSliceEq(p, len, "Triggers" as usize, 8) ||
    stdSliceEq(p, len, "VectorValues" as usize, 12) ||
    stdSliceEq(p, len, "DataFunctions" as usize, 13) ||
    stdSliceEq(p, len, "ControlFunctions" as usize, 16) ||
    stdSliceEq(p, len, "NumericalFunctions" as usize, 18) ||
    stdSliceEq(p, len, "BooleanFunctions" as usize, 16) ||
    stdSliceEq(p, len, "IntegerFunctions" as usize, 16) ||
    stdSliceEq(p, len, "RationalFunctions" as usize, 17) ||
    stdSliceEq(p, len, "RealFunctions" as usize, 13) ||
    stdSliceEq(p, len, "ComplexFunctions" as usize, 16) ||
    stdSliceEq(p, len, "StringFunctions" as usize, 15) ||
    stdSliceEq(p, len, "SequenceFunctions" as usize, 17) ||
    stdSliceEq(p, len, "TrigFunctions" as usize, 13) ||
    stdSliceEq(p, len, "ControlPerformances" as usize, 19) ||
    stdSliceEq(p, len, "TransitionPerformances" as usize, 22) ||
    stdSliceEq(p, len, "FeatureReferencingPerformances" as usize, 30) ||
    stdSliceEq(p, len, "ModelingMetadata" as usize, 16) ||
    stdSliceEq(p, len, "ShapeItems" as usize, 10)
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
function resolveMemberOnType(
  tp: usize,
  childHead: ptr<i32>,
  childNext: ptr<i32>,
  baseSym: i32,
  memberId: i32
): i32 {
  if (baseSym < 0 || memberId < 0) return -1;
  let direct: i32 = findChildByName(tp, childHead, childNext, baseSym, memberId);
  if (direct >= 0) return direct;
  let memRes: i32 = sysmlResolveMember(tp, baseSym, memberId);
  if (memRes >= 0) return memRes;
  let qRes: i32 = sysmlQueryResolve(tp, baseSym, memberId);
  if (qRes >= 0) {
    let qp: usize = sysmlSymPtr(tp, qRes);
    if (qp != 0 && changetype<SysmlSymEntry>(qp).parentId == baseSym) return qRes;
  }
  let bp: usize = sysmlSymPtr(tp, baseSym);
  if (bp == 0) return -1;
  let bs: SysmlSymEntry = changetype<SysmlSymEntry>(bp);
  if (bs.typeNameId >= 0) {
    let typeSym: i32 = sysmlQueryResolve(tp, bs.parentId, bs.typeNameId);
    if (typeSym >= 0) {
      let mem: i32 = findChildByName(tp, childHead, childNext, typeSym, memberId);
      if (mem >= 0) return mem;
      return sysmlQueryResolve(tp, typeSym, memberId);
    }
  }
  return -1;
}

@unsafe
function resolveDottedPathEx(
  tp: usize,
  childHead: ptr<i32>,
  childNext: ptr<i32>,
  scopeId: i32,
  pathId: i32,
  outDepth: ptr<i32>,
  outHeadParent: ptr<i32>,
  outConj: ptr<i32>
): i32 {
  if ((outDepth as usize) != 0) outDepth[0] = 0;
  if ((outHeadParent as usize) != 0) outHeadParent[0] = -1;
  if ((outConj as usize) != 0) outConj[0] = 0;
  if (tp == 0 || pathId < 0) return -1;

  let p: usize = sysmlStrPtr(tp, pathId);
  let len: i32 = sysmlStrLen(tp, pathId);
  if (p == 0 || len <= 0) return -1;

  let segStart: i32 = 0;
  let curSym: i32 = -1;
  let depth: i32 = 0;
  let conj: i32 = 0;

  for (let i: i32 = 0; i <= len; i += 1) {
    let isSep: bool = i == len || (load<u8>(p + (i as usize)) as i32) == 46;
    if (!isSep) continue;
    let segLen: i32 = i - segStart;
    if (segLen <= 0) {
      segStart = i + 1;
      continue;
    }
    let segId: i32 = sysmlIntern(tp, p + (segStart as usize), segLen);
    if (segId < 0) return -1;

    if (depth == 0) {
      curSym = sysmlQueryResolve(tp, scopeId, segId);
      if (curSym < 0) return -1;
      let hp: usize = sysmlSymPtr(tp, curSym);
      if (hp == 0) return -1;
      let he: SysmlSymEntry = changetype<SysmlSymEntry>(hp);
      if ((outHeadParent as usize) != 0) outHeadParent[0] = he.parentId;
      if ((he.flags & SYF_CONJUGATED) != 0) conj = conj ^ 1;
    } else {
      curSym = resolveMemberOnType(tp, childHead, childNext, curSym, segId);
      if (curSym < 0) return -1;
      let mp: usize = sysmlSymPtr(tp, curSym);
      if (mp == 0) return -1;
      if ((changetype<SysmlSymEntry>(mp).flags & SYF_CONJUGATED) != 0) conj = conj ^ 1;
    }
    depth += 1;
    segStart = i + 1;
  }

  if ((outDepth as usize) != 0) outDepth[0] = depth > 0 ? depth - 1 : 0;
  if ((outConj as usize) != 0) outConj[0] = conj;
  return curSym;
}

@unsafe
function resolveExprMemberSym(
  tp: usize,
  childHead: ptr<i32>,
  childNext: ptr<i32>,
  scopeId: i32,
  ea: usize,
  eid: i32,
  depth: i32
): i32 {
  if (ea == 0 || eid < 0 || depth > 16) return -1;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (en.kind == SE_IDENT) {
    if (en.textPtr == 0 || en.textLen <= 0) return -1;
    let id: i32 = sysmlIntern(tp, en.textPtr, en.textLen);
    return sysmlQueryResolve(tp, scopeId, id);
  }
  if (en.kind == SE_MEMBER) {
    let baseSym: i32 = resolveExprMemberSym(tp, childHead, childNext, scopeId, ea, en.left, depth + 1);
    if (baseSym < 0 || en.textPtr == 0 || en.textLen <= 0) return -1;
    let mId: i32 = sysmlIntern(tp, en.textPtr, en.textLen);
    return resolveMemberOnType(tp, childHead, childNext, baseSym, mId);
  }
  return -1;
}

// 1. Check 3008: Dimensional arithmetic compatibility on `+` / `-` expressions
@unsafe
function checkExprDimCompat(
  tp: usize,
  childHead: ptr<i32>,
  childNext: ptr<i32>,
  scopeId: i32,
  ea: usize,
  eid: i32,
  diagBufPtr: usize,
  ownerNameId: i32,
  fbStart: i32,
  fbEnd: i32,
  depth: i32
): usize {
  if (ea == 0 || eid < 0 || depth > 32) return 0;
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));

  if (n.kind == SE_UNIT) {
    let innerU: usize = checkExprDimCompat(tp, childHead, childNext, scopeId, ea, n.left, diagBufPtr, ownerNameId, fbStart, fbEnd, depth + 1);
    if (n.textPtr != 0 && n.textLen > 0) {
      let u: usize = unitLookup(n.textPtr, n.textLen);
      if (u != 0) return u;
    }
    return innerU;
  }

  if (n.kind == SE_UNARY) {
    return checkExprDimCompat(tp, childHead, childNext, scopeId, ea, n.left, diagBufPtr, ownerNameId, fbStart, fbEnd, depth + 1);
  }

  if (n.kind == SE_IDENT) {
    if (n.textPtr != 0 && n.textLen > 0) {
      let identId: i32 = sysmlIntern(tp, n.textPtr, n.textLen);
      let symId: i32 = sysmlQueryResolve(tp, scopeId, identId);
      if (symId >= 0) return sysmlInferUnitSpec(tp, symId);
    }
    return 0;
  }

  if (n.kind == SE_MEMBER) {
    let mSym: i32 = resolveExprMemberSym(tp, childHead, childNext, scopeId, ea, eid, 0);
    if (mSym >= 0) return sysmlInferUnitSpec(tp, mSym);
    return 0;
  }

  if (n.kind == SE_BIN) {
    let lu: usize = checkExprDimCompat(tp, childHead, childNext, scopeId, ea, n.left, diagBufPtr, ownerNameId, fbStart, fbEnd, depth + 1);
    let ru: usize = checkExprDimCompat(tp, childHead, childNext, scopeId, ea, n.right, diagBufPtr, ownerNameId, fbStart, fbEnd, depth + 1);
    if (lu == 0) lu = sysmlExprUnitSpec(ea, n.left);
    if (ru == 0) ru = sysmlExprUnitSpec(ea, n.right);

    if (n.op == SOP_ADD || n.op == SOP_SUB || (n.op >= SOP_EQ && n.op <= SOP_GE)) {
      if (lu != 0 && ru != 0 && !unitCompatible(lu, ru)) {
        let ds: i32 = n.end > n.start ? n.start : fbStart;
        let de: i32 = n.end > n.start ? n.end : fbEnd;
        if (ownerNameId >= 0) {
          emitDiagStr(
            diagBufPtr,
            3008,
            ds,
            de,
            "Incommensurable operands in arithmetic expression on '" as ptr<u8>,
            sysmlStrPtr(tp, ownerNameId),
            sysmlStrLen(tp, ownerNameId),
            "'." as ptr<u8>
          );
        } else {
          let msg: ptr<u8> = "Incommensurable operands in arithmetic expression." as ptr<u8>;
          diagBufEmit(diagBufPtr, 3008, ds, de, msg as usize, 48);
        }
      }
      if (n.op >= SOP_EQ && n.op <= SOP_GE) return 0;
      return lu != 0 ? lu : ru;
    }

    if (n.op == SOP_MUL) {
      if (lu != 0 && ru != 0) return unitMul(lu, ru);
      if (lu != 0 && ru == 0) return lu;
      if (lu == 0 && ru != 0) return ru;
      return 0;
    }
    if (n.op == SOP_DIV) {
      if (lu != 0 && ru != 0) return unitDiv(lu, ru);
      if (lu != 0 && ru == 0) return lu;
      if (lu == 0 && ru != 0) return unitPow(ru, -1);
      return 0;
    }
    if (n.op == SOP_POW) {
      if (lu != 0 && n.right >= 0) {
        let rn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, n.right));
        if (rn.kind == SE_NUM) {
          return unitPow(lu, rn.numVal as i32);
        }
        if (rn.kind == SE_UNARY && rn.op == SOP_NEG && rn.left >= 0) {
          let inner: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, rn.left));
          if (inner.kind == SE_NUM) return unitPow(lu, -(inner.numVal as i32));
        }
      }
      return 0;
    }
    return 0;
  }

  if (n.kind == SE_CALL) {
    if (n.left >= 0) checkExprDimCompat(tp, childHead, childNext, scopeId, ea, n.left, diagBufPtr, ownerNameId, fbStart, fbEnd, depth + 1);
    if (n.right >= 0) checkExprDimCompat(tp, childHead, childNext, scopeId, ea, n.right, diagBufPtr, ownerNameId, fbStart, fbEnd, depth + 1);
    return 0;
  }

  if (n.kind == SE_IF) {
    if (n.left >= 0) checkExprDimCompat(tp, childHead, childNext, scopeId, ea, n.left, diagBufPtr, ownerNameId, fbStart, fbEnd, depth + 1);
    let tu: usize = n.right >= 0 ? checkExprDimCompat(tp, childHead, childNext, scopeId, ea, n.right, diagBufPtr, ownerNameId, fbStart, fbEnd, depth + 1) : 0;
    let eu: usize = n.extra >= 0 ? checkExprDimCompat(tp, childHead, childNext, scopeId, ea, n.extra, diagBufPtr, ownerNameId, fbStart, fbEnd, depth + 1) : 0;
    return tu != 0 ? tu : eu;
  }

  return 0;
}

@unsafe
function collectBodyExprCst(arenaPtr: usize, nodeId: i32, outIds: ptr<i32>, cntPtr: ptr<i32>, maxOut: i32, depth: i32): void {
  if (nodeId < 0 || depth > 16 || cntPtr[0] >= maxOut) return;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (cn.kind == CST_R_EXPR) {
    outIds[cntPtr[0]] = nodeId;
    cntPtr[0] = cntPtr[0] + 1;
    return;
  }
  if (
    cn.kind == CST_R_BLOCK_BODY ||
    cn.kind == CST_R_STMT_END ||
    cn.kind == CST_R_NAMESPACE_MEMBER ||
    cn.kind == CST_ANON_LIST ||
    depth == 0 ||
    (cn.firstChild >= 0 && !sysmlGlrIsNamedRule(cn.kind))
  ) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      collectBodyExprCst(arenaPtr, ch, outIds, cntPtr, maxOut, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
  }
}

@unsafe
function hasConstPrefix(arenaPtr: usize, cstId: i32, depth: i32): bool {
  if (arenaPtr == 0 || cstId < 0 || depth > 8) return false;
  let ca: CstArena = changetype<CstArena>(arenaPtr);
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, cstId));
  if (cn.kind == CST_R_PREFIX_KW) {
    let s: i32 = trimSpanStart(ca.srcPtr, cn.start, cn.end);
    let e: i32 = trimSpanEnd(ca.srcPtr, s, cn.end);
    let len: i32 = e - s;
    return (
      stdSliceEq(ca.srcPtr + (s as usize), len, "constant" as usize, 8) ||
      stdSliceEq(ca.srcPtr + (s as usize), len, "const" as usize, 5)
    );
  }
  if (depth == 0 || cn.kind == CST_R_PREFIX_LIST || cn.kind == CST_ANON_LIST || (cn.firstChild >= 0 && !sysmlGlrIsNamedRule(cn.kind))) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      if (hasConstPrefix(arenaPtr, ch, depth + 1)) return true;
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
  }
  return false;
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
      let hit: i32 = resolveMemberOnType(tp, childHead, childNext, ownerSym, leafId);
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

@unsafe
function findEnclosingSym(tp: usize, symCount: i32, startByte: i32, endByte: i32): i32 {
  if (symCount <= 0) return -1;
  let lo: i32 = 0;
  let hi: i32 = symCount - 1;
  let best: i32 = -1;
  while (lo <= hi) {
    let mid: i32 = lo + ((hi - lo) >> 1);
    let sp: usize = sysmlSymPtr(tp, mid);
    if (sp == 0) break;
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sp);
    if (se.startByte <= startByte) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  let cur: i32 = best;
  let guard: i32 = 0;
  while (cur >= 0 && guard < 64) {
    guard += 1;
    let sp: usize = sysmlSymPtr(tp, cur);
    if (sp == 0) break;
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sp);
    if (startByte >= se.startByte && endByte <= se.endByte) return cur;
    cur = se.parentId;
  }
  return -1;
}

@unsafe
function inferEndpointDir(tp: usize, childHead: ptr<i32>, childNext: ptr<i32>, symId: i32, conj: i32): i32 {
  if (symId < 0) return 0;
  let sp: usize = sysmlSymPtr(tp, symId);
  if (sp == 0) return 0;
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sp);
  let dir: i32 = se.flags & (SYF_IN | SYF_OUT);
  if (dir == 0 && kwEq(tp, se.elemKwId, "port" as ptr<u8>, 4) && se.typeNameId >= 0) {
    let pDef: i32 = sysmlQueryResolve(tp, se.parentId, se.typeNameId);
    if (pDef >= 0) {
      let tbl: SysmlTable = changetype<SysmlTable>(tp);
      if (pDef < tbl.symCount) {
        let ch: i32 = childHead[pDef];
        let accDir: i32 = 0;
        let mixed: bool = false;
        while (ch >= 0) {
          let cp: usize = sysmlSymPtr(tp, ch);
          if (cp != 0) {
            let cd: i32 = changetype<SysmlSymEntry>(cp).flags & (SYF_IN | SYF_OUT);
            if (cd != 0) {
              if (accDir == 0) accDir = cd;
              else if (accDir != cd) mixed = true;
            }
          }
          ch = childNext[ch];
        }
        if (!mixed) dir = accDir;
      }
    }
  }
  if (dir == 0 || dir == (SYF_IN | SYF_OUT)) return dir;
  if (conj != 0) {
    if (dir == SYF_IN) return SYF_OUT;
    if (dir == SYF_OUT) return SYF_IN;
  }
  return dir;
}

@unsafe
function recordRefAndParts(tp: usize, refMap: usize, scopeId: i32, nameId: i32): void {
  if (nameId < 0) return;
  let p: usize = sysmlStrPtr(tp, nameId);
  let len: i32 = sysmlStrLen(tp, nameId);
  if (p == 0 || len <= 0) return;

  // Compute leaf segment (after last `::` or `.`) and root segment (before first `::` or `.`)
  let leafStart: i32 = 0;
  let firstSep: i32 = -1;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c == 46) {
      if (firstSep < 0) firstSep = i;
      leafStart = i + 1;
    } else if (c == 58 && i + 1 < len && (load<u8>(p + ((i + 1) as usize)) as i32) == 58) {
      if (firstSep < 0) firstSep = i;
      leafStart = i + 2;
      i += 1;
    }
  }
  let leafId: i32 = (leafStart > 0 && leafStart < len) ? sysmlIntern(tp, p + (leafStart as usize), len - leafStart) : -1;
  let rootId: i32 = (firstSep > 0) ? sysmlIntern(tp, p, firstSep) : -1;

  let cur: i32 = scopeId;
  let guard: i32 = 0;
  while (guard < 32) {
    guard += 1;
    let sk: i32 = cur + 1;
    hashMapU64Set(refMap, pairKey(sk, nameId), 1);
    if (leafId >= 0) hashMapU64Set(refMap, pairKey(sk, leafId), 1);
    if (rootId >= 0) hashMapU64Set(refMap, pairKey(sk, rootId), 1);
    if (cur < 0) break;
    let sp: usize = sysmlSymPtr(tp, cur);
    if (sp == 0) break;
    cur = changetype<SysmlSymEntry>(sp).parentId;
  }
}

@unsafe
function isUsageDefCompatible(tp: usize, usageKwId: i32, defKwId: i32): bool {
  if (usageKwId < 0 || defKwId < 0) return true;
  // Allow generic KerML metaclass/classifier definitions
  if (
    kwEq(tp, defKwId, "class" as ptr<u8>, 5) ||
    kwEq(tp, defKwId, "struct" as ptr<u8>, 6) ||
    kwEq(tp, defKwId, "datatype" as ptr<u8>, 8) ||
    kwEq(tp, defKwId, "classifier" as ptr<u8>, 10) ||
    kwEq(tp, defKwId, "behavior" as ptr<u8>, 8) ||
    kwEq(tp, defKwId, "function" as ptr<u8>, 8) ||
    kwEq(tp, defKwId, "assoc" as ptr<u8>, 5) ||
    kwEq(tp, defKwId, "interaction" as ptr<u8>, 11) ||
    kwEq(tp, defKwId, "predicate" as ptr<u8>, 9) ||
    kwEq(tp, defKwId, "feature" as ptr<u8>, 7) ||
    kwEq(tp, defKwId, "occurrence" as ptr<u8>, 10)
  ) {
    return true;
  }
  if (kwEq(tp, usageKwId, "part" as ptr<u8>, 4)) {
    return kwEq(tp, defKwId, "part" as ptr<u8>, 4) || kwEq(tp, defKwId, "item" as ptr<u8>, 4);
  }
  if (kwEq(tp, usageKwId, "item" as ptr<u8>, 4)) {
    return kwEq(tp, defKwId, "item" as ptr<u8>, 4) || kwEq(tp, defKwId, "part" as ptr<u8>, 4);
  }
  if (kwEq(tp, usageKwId, "port" as ptr<u8>, 4)) {
    return kwEq(tp, defKwId, "port" as ptr<u8>, 4) || kwEq(tp, defKwId, "interface" as ptr<u8>, 9);
  }
  if (kwEq(tp, usageKwId, "action" as ptr<u8>, 6)) {
    return (
      kwEq(tp, defKwId, "action" as ptr<u8>, 6) ||
      kwEq(tp, defKwId, "calc" as ptr<u8>, 4) ||
      kwEq(tp, defKwId, "state" as ptr<u8>, 5) ||
      kwEq(tp, defKwId, "case" as ptr<u8>, 4) ||
      kwEq(tp, defKwId, "analysis" as ptr<u8>, 8) ||
      kwEq(tp, defKwId, "verification" as ptr<u8>, 12)
    );
  }
  if (kwEq(tp, usageKwId, "state" as ptr<u8>, 5)) {
    return kwEq(tp, defKwId, "state" as ptr<u8>, 5);
  }
  if (kwEq(tp, usageKwId, "requirement" as ptr<u8>, 11)) {
    return kwEq(tp, defKwId, "requirement" as ptr<u8>, 11) || kwEq(tp, defKwId, "concern" as ptr<u8>, 7) || kwEq(tp, defKwId, "constraint" as ptr<u8>, 10);
  }
  if (kwEq(tp, usageKwId, "constraint" as ptr<u8>, 10)) {
    return kwEq(tp, defKwId, "constraint" as ptr<u8>, 10) || kwEq(tp, defKwId, "requirement" as ptr<u8>, 11);
  }
  if (kwEq(tp, usageKwId, "calc" as ptr<u8>, 4)) {
    return kwEq(tp, defKwId, "calc" as ptr<u8>, 4) || kwEq(tp, defKwId, "action" as ptr<u8>, 6);
  }
  if (kwEq(tp, usageKwId, "attribute" as ptr<u8>, 9)) {
    return kwEq(tp, defKwId, "attribute" as ptr<u8>, 9) || kwEq(tp, defKwId, "enum" as ptr<u8>, 4);
  }
  if (kwEq(tp, usageKwId, "connection" as ptr<u8>, 10)) {
    return kwEq(tp, defKwId, "connection" as ptr<u8>, 10) || kwEq(tp, defKwId, "interface" as ptr<u8>, 9);
  }
  if (kwEq(tp, usageKwId, "interface" as ptr<u8>, 9)) {
    return kwEq(tp, defKwId, "interface" as ptr<u8>, 9) || kwEq(tp, defKwId, "connection" as ptr<u8>, 10);
  }
  if (kwEq(tp, usageKwId, "allocation" as ptr<u8>, 10)) {
    return kwEq(tp, defKwId, "allocation" as ptr<u8>, 10);
  }
  return true;
}

@unsafe
function isImportNodeWildcard(arenaPtr: usize, cstId: i32, depth: i32): bool {
  if (arenaPtr == 0 || cstId < 0 || depth > 6) return false;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, cstId));
  if (cn.kind == CST_R_IMPORT_KIND) return true;
  if (depth == 0 || cn.kind == CST_ANON_LIST || (cn.firstChild >= 0 && !sysmlGlrIsNamedRule(cn.kind))) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      if (isImportNodeWildcard(arenaPtr, ch, depth + 1)) return true;
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
  }
  return false;
}

@unsafe
export fn sysmlRunExtendedLints(tp: usize, diagBufPtr: usize): i32 {
  if (tp == 0 || diagBufPtr == 0) return 0;
  let startCount: i32 = diagBufCount(diagBufPtr);
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  if (tbl.symCount <= 0 && tbl.relCount <= 0) return 0;

  let ca: CstArena = changetype<CstArena>(tbl.arenaPtr);

  // Build O(S + R) child and owner-rel adjacency lists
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
    let sp: usize = sysmlSymPtr(tp, i);
    if (sp == 0) continue;
    let pId: i32 = changetype<SysmlSymEntry>(sp).parentId;
    if (pId >= 0 && pId < tbl.symCount) {
      childNext[i] = childHead[pId];
      childHead[pId] = i;
    }
  }
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let rp: usize = sysmlRelPtr(tp, ri);
    if (rp == 0) {
      ownerRelNext[ri] = -1;
      continue;
    }
    let oId: i32 = changetype<SysmlRelEdge>(rp).ownerSymId;
    if (oId >= 0 && oId < tbl.symCount) {
      ownerRelNext[ri] = ownerRelHead[oId];
      ownerRelHead[oId] = ri;
    } else {
      ownerRelNext[ri] = -1;
    }
  }

  // HashMap for 2011 (duplicate short names) and 2012 (used references in scope)
  let mapCap: i32 = 128;
  while (mapCap < tbl.symCount * 2) mapCap = mapCap << 1;
  let shortMap: usize = hashMapU64New(0, mapCap);
  let refMap: usize = hashMapU64New(0, mapCap);

  // Lazy expression arena for Check 1 (3008) + scratch buffer for constraint bodies
  let ea: usize = 0;
  let exprIdsBuf: ptr<i32> = 0 as ptr<i32>;
  let exprCntBox: ptr<i32> = 0 as ptr<i32>;

  // Symbol-level pass: 3008, 3010, 2011, and reference collection for 2012
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let sp: usize = sysmlSymPtr(tp, i);
    if (sp == 0) continue;
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sp);
    let np: usize = sysmlStrPtr(tp, se.nameId);
    let nl: i32 = sysmlStrLen(tp, se.nameId);

    // Record references for 2012
    if (se.typeNameId >= 0) recordRefAndParts(tp, refMap, se.parentId, se.typeNameId);
    if (se.superNameId >= 0) recordRefAndParts(tp, refMap, se.parentId, se.superNameId);

    // 2011: Duplicate <short_name> within same parentId namespace
    if (se.shortNameId >= 0 && se.kind != SYM_IMPORT) {
      let sk: u64 = pairKey(se.parentId + 1, se.shortNameId);
      if (hashMapU64Has(shortMap, sk)) {
        emitDiagStr(
          diagBufPtr,
          2011,
          se.startByte,
          se.endByte,
          "Duplicate short name '<" as ptr<u8>,
          sysmlStrPtr(tp, se.shortNameId),
          sysmlStrLen(tp, se.shortNameId),
          ">' in namespace." as ptr<u8>
        );
      } else {
        hashMapU64Set(shortMap, sk, i as i64);
      }
    }

    // 3008: Dimensional arithmetic & comparison compatibility (`+`, `-`, `*`, `/`, `^`, `<`, `>`, `=`)
    let symArena: usize = sysmlSymArena(tp, i);
    let symSrcPtr: usize = symArena != 0 ? changetype<CstArena>(symArena).srcPtr : 0;
    if (se.valCstId >= 0 && symArena != 0) {
      let vn: CstNode = changetype<CstNode>(cstNodePtr(symArena, se.valCstId));
      if (
        spanHasChar(symSrcPtr, vn.start, vn.end, 43) ||
        spanHasChar(symSrcPtr, vn.start, vn.end, 45) ||
        spanHasChar(symSrcPtr, vn.start, vn.end, 42) ||
        spanHasChar(symSrcPtr, vn.start, vn.end, 47) ||
        spanHasChar(symSrcPtr, vn.start, vn.end, 94) ||
        spanHasChar(symSrcPtr, vn.start, vn.end, 60) ||
        spanHasChar(symSrcPtr, vn.start, vn.end, 62) ||
        spanHasChar(symSrcPtr, vn.start, vn.end, 61)
      ) {
        if (ea == 0) ea = sysmlExprArenaNew(64);
        changetype<SysmlExprArena>(ea).count = 0;
        let eid: i32 = sysmlLowerCstExpr(ea, symArena, se.valCstId);
        if (eid >= 0) {
          let exprU: usize = checkExprDimCompat(tp, childHead, childNext, se.parentId, ea, eid, diagBufPtr, se.nameId, se.startByte, se.endByte, 0);
          if (exprU != 0 && !unitIsDimensionless(exprU) && sysmlExprUnitSpec(ea, eid) == 0) {
            let declU: usize = sysmlDeclaredUnitSpec(tp, i);
            if (declU != 0 && !unitCompatible(declU, exprU)) {
              emitDiagStr(
                diagBufPtr,
                3008,
                se.startByte,
                se.endByte,
                "Incommensurable computed expression assigned to '" as ptr<u8>,
                np,
                nl,
                "'." as ptr<u8>
              );
            }
          }
        }
      }
    }
    if (
      se.cstNodeId >= 0 &&
      symArena != 0 &&
      (kwEq(tp, se.elemKwId, "constraint" as ptr<u8>, 10) ||
        kwEq(tp, se.elemKwId, "assert" as ptr<u8>, 6) ||
        kwEq(tp, se.elemKwId, "require" as ptr<u8>, 7) ||
        kwEq(tp, se.elemKwId, "assume" as ptr<u8>, 6))
    ) {
      if (
        spanHasChar(symSrcPtr, se.startByte, se.endByte, 43) ||
        spanHasChar(symSrcPtr, se.startByte, se.endByte, 45) ||
        spanHasChar(symSrcPtr, se.startByte, se.endByte, 60) ||
        spanHasChar(symSrcPtr, se.startByte, se.endByte, 62) ||
        spanHasChar(symSrcPtr, se.startByte, se.endByte, 61)
      ) {
        if (ea == 0) ea = sysmlExprArenaNew(64);
        if ((exprIdsBuf as usize) == 0) {
          exprIdsBuf = stdAlloc(32 * 4) as ptr<i32>;
          exprCntBox = stdAlloc(4) as ptr<i32>;
        }
        exprCntBox[0] = 0;
        collectBodyExprCst(symArena, se.cstNodeId, exprIdsBuf, exprCntBox, 32, 0);
        for (let ei: i32 = 0; ei < exprCntBox[0]; ei += 1) {
          let ec: CstNode = changetype<CstNode>(cstNodePtr(symArena, exprIdsBuf[ei]));
          if (
            spanHasChar(symSrcPtr, ec.start, ec.end, 43) ||
            spanHasChar(symSrcPtr, ec.start, ec.end, 45) ||
            spanHasChar(symSrcPtr, ec.start, ec.end, 60) ||
            spanHasChar(symSrcPtr, ec.start, ec.end, 62) ||
            spanHasChar(symSrcPtr, ec.start, ec.end, 61)
          ) {
            changetype<SysmlExprArena>(ea).count = 0;
            let eid: i32 = sysmlLowerCstExpr(ea, symArena, exprIdsBuf[ei]);
            if (eid >= 0) {
              checkExprDimCompat(tp, childHead, childNext, se.parentId, ea, eid, diagBufPtr, se.nameId, ec.start, ec.end, 0);
            }
          }
        }
      }
    }

    // 3012: Normative usage-typing conformance (usage kind vs target definition kind)
    if (se.kind == SYM_USAGE && se.typeNameId >= 0) {
      let defSym: i32 = sysmlQueryResolve(tp, se.parentId, se.typeNameId);
      if (defSym >= 0 && defSym < tbl.symCount) {
        let de: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, defSym));
        if (de.kind == SYM_DEF && !isUsageDefCompatible(tp, se.elemKwId, de.elemKwId)) {
          emitDiagStr(
            diagBufPtr,
            3012,
            se.startByte,
            se.endByte,
            "Usage '" as ptr<u8>,
            np,
            nl,
            "' is typed by an incompatible definition kind." as ptr<u8>
          );
        }
      }
    }

    // 4012: Direct self-specialization
    if (se.superNameId >= 0) {
      let supSelf: i32 = sysmlResolveSuperTarget(tp, i, se.parentId, se.superNameId);
      if (supSelf == i) {
        emitDiagStr(diagBufPtr, 4012, se.startByte, se.endByte, "Element '" as ptr<u8>, np, nl, "' cannot specialize itself." as ptr<u8>);
      }
    }

    // 4013: Invalid multiplicity bounds (negative lower or upper < lower)
    if (se.hasMult != 0 && (se.multLow <= -3 || se.multHigh <= -3 || (se.multLow >= 0 && se.multHigh >= 0 && se.multHigh < se.multLow))) {
      emitDiagStr(diagBufPtr, 4013, se.startByte, se.endByte, "Invalid multiplicity bounds on '" as ptr<u8>, np, nl, "'." as ptr<u8>);
    }

    // 4014: Structural part/port/connection/state/action nested inside an attribute/enum definition
    if (
      se.kind == SYM_USAGE &&
      se.parentId >= 0 &&
      se.parentId < tbl.symCount &&
      (kwEq(tp, se.elemKwId, "part" as ptr<u8>, 4) ||
        kwEq(tp, se.elemKwId, "port" as ptr<u8>, 4) ||
        kwEq(tp, se.elemKwId, "connection" as ptr<u8>, 10) ||
        kwEq(tp, se.elemKwId, "interface" as ptr<u8>, 9) ||
        kwEq(tp, se.elemKwId, "state" as ptr<u8>, 5) ||
        kwEq(tp, se.elemKwId, "action" as ptr<u8>, 6))
    ) {
      let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, se.parentId));
      if (pe.kind == SYM_DEF && (kwEq(tp, pe.elemKwId, "attribute" as ptr<u8>, 9) || kwEq(tp, pe.elemKwId, "enum" as ptr<u8>, 4))) {
        emitDiagStr(
          diagBufPtr,
          4014,
          se.startByte,
          se.endByte,
          "Structural feature '" as ptr<u8>,
          np,
          nl,
          "' cannot be owned by attribute/enum definition." as ptr<u8>
        );
      }
    }

    // 4015: Direction keyword (`in` / `out`) on definition
    if (se.kind == SYM_DEF && (se.flags & (SYF_IN | SYF_OUT)) != 0) {
      emitDiagStr(
        diagBufPtr,
        4015,
        se.startByte,
        se.endByte,
        "Direction modifier (`in`/`out`) is invalid on definition '" as ptr<u8>,
        np,
        nl,
        "'." as ptr<u8>
      );
    }

    // 3010a: Concrete part/item usage typed by an abstract definition without specializing/redefining
    if (
      se.kind == SYM_USAGE &&
      (se.flags & SYF_ABSTRACT) == 0 &&
      se.superNameId < 0 &&
      se.typeNameId >= 0 &&
      (kwEq(tp, se.elemKwId, "part" as ptr<u8>, 4) || kwEq(tp, se.elemKwId, "item" as ptr<u8>, 4))
    ) {
      let typeSym: i32 = sysmlQueryResolve(tp, se.parentId, se.typeNameId);
      if (typeSym >= 0) {
        let tsp: usize = sysmlSymPtr(tp, typeSym);
        if (tsp != 0) {
          let te: SysmlSymEntry = changetype<SysmlSymEntry>(tsp);
          if (te.kind == SYM_DEF && (te.flags & SYF_ABSTRACT) != 0) {
            emitDiagStr(
              diagBufPtr,
              3010,
              se.startByte,
              se.endByte,
              "Concrete usage '" as ptr<u8>,
              np,
              nl,
              "' cannot instantiate abstract definition without specializing." as ptr<u8>
            );
          }
        }
      }
    }

    // 3010b: Invalid conjugation `~` on non-port / non-item features
    if ((se.flags & SYF_CONJUGATED) != 0) {
      let allowedKind: bool =
        se.elemKwId < 0 ||
        kwEq(tp, se.elemKwId, "port" as ptr<u8>, 4) ||
        kwEq(tp, se.elemKwId, "item" as ptr<u8>, 4) ||
        kwEq(tp, se.elemKwId, "interface" as ptr<u8>, 9) ||
        kwEq(tp, se.elemKwId, "flow" as ptr<u8>, 4) ||
        kwEq(tp, se.elemKwId, "conjugation" as ptr<u8>, 11);
      if (!allowedKind) {
        emitDiagStr(
          diagBufPtr,
          3010,
          se.startByte,
          se.endByte,
          "Invalid conjugation '~' on non-port/non-item feature '" as ptr<u8>,
          np,
          nl,
          "'." as ptr<u8>
        );
      } else if (se.typeNameId >= 0) {
        let typeSym: i32 = sysmlQueryResolve(tp, se.parentId, se.typeNameId);
        if (typeSym >= 0) {
          let tsp: usize = sysmlSymPtr(tp, typeSym);
          if (tsp != 0) {
            let te: SysmlSymEntry = changetype<SysmlSymEntry>(tsp);
            if (
              te.kind == SYM_DEF &&
              te.elemKwId >= 0 &&
              !kwEq(tp, te.elemKwId, "port" as ptr<u8>, 4) &&
              !kwEq(tp, te.elemKwId, "item" as ptr<u8>, 4) &&
              !kwEq(tp, te.elemKwId, "interface" as ptr<u8>, 9)
            ) {
              emitDiagStr(
                diagBufPtr,
                3010,
                se.startByte,
                se.endByte,
                "Invalid conjugation '~' targeting non-port/non-item definition '" as ptr<u8>,
                np,
                nl,
                "'." as ptr<u8>
              );
            }
          }
        }
      }
    }
  }

  // Relationship pass: 3009 (redefines), 3011 (flow/connection direction), and refMap population for 2012
  let sDepthBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let tDepthBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let sHeadPBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let tHeadPBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let sConjBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let tConjBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let rp: usize = sysmlRelPtr(tp, ri);
    if (rp == 0) continue;
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(rp);

    if (r.kind != REL_IMPORT) {
      if (r.srcNameId >= 0) recordRefAndParts(tp, refMap, r.ownerSymId, r.srcNameId);
      if (r.tgtNameId >= 0) recordRefAndParts(tp, refMap, r.ownerSymId, r.tgtNameId);
    }

    // 3009a & 3013 & 4012: Redefinition immutability, multiplicity narrowing, and self-redefinition
    if (r.kind == REL_REDEFINES && r.ownerSymId >= 0 && r.tgtNameId >= 0) {
      let subPtr: usize = sysmlSymPtr(tp, r.ownerSymId);
      if (subPtr != 0) {
        let subE: SysmlSymEntry = changetype<SysmlSymEntry>(subPtr);
        let supSym: i32 = resolveRedefinedTarget(tp, childHead, childNext, ownerRelHead, ownerRelNext, subE, r.tgtNameId);
        if (supSym == r.ownerSymId) {
          emitDiagStr(
            diagBufPtr,
            4012,
            r.startByte,
            r.endByte,
            "Element '" as ptr<u8>,
            sysmlStrPtr(tp, subE.nameId),
            sysmlStrLen(tp, subE.nameId),
            "' cannot redefine itself." as ptr<u8>
          );
        } else if (supSym >= 0) {
          let supPtr: usize = sysmlSymPtr(tp, supSym);
          if (supPtr != 0) {
            let supE: SysmlSymEntry = changetype<SysmlSymEntry>(supPtr);
            let supArena: usize = sysmlSymArena(tp, supSym);
            let subArena: usize = sysmlSymArena(tp, r.ownerSymId);
            if (
              subE.hasMult != 0 &&
              supE.hasMult != 0 &&
              supE.multLow >= 0 &&
              ((subE.multLow >= 0 && subE.multLow < supE.multLow) || (supE.multHigh >= 0 && subE.multHigh != -2 && (subE.multHigh == -1 || subE.multHigh > supE.multHigh)))
            ) {
              emitDiagStr(
                diagBufPtr,
                3013,
                r.startByte,
                r.endByte,
                "Redefinition multiplicity on '" as ptr<u8>,
                sysmlStrPtr(tp, subE.nameId),
                sysmlStrLen(tp, subE.nameId),
                "' violates inherited bounds." as ptr<u8>
              );
            }
            let supReadonly: bool = (supE.flags & SYF_READONLY) != 0 || hasConstPrefix(supArena, supE.cstNodeId, 0);
            let supDerived: bool = (supE.flags & SYF_DERIVED) != 0;
            if ((supReadonly || supDerived) && subE.valCstId >= 0) {
              let subImmutable: bool = (subE.flags & (SYF_READONLY | SYF_DERIVED)) != 0 || hasConstPrefix(subArena, subE.cstNodeId, 0);
              let conflict: bool =
                !subImmutable ||
                (supReadonly && supE.valCstId >= 0) ||
                (supDerived && (subE.flags & SYF_DERIVED) == 0);
              if (conflict) {
                emitDiagStr(
                  diagBufPtr,
                  3009,
                  r.startByte,
                  r.endByte,
                  "Cannot redefine readonly/derived feature '" as ptr<u8>,
                  sysmlStrPtr(tp, subE.nameId),
                  sysmlStrLen(tp, subE.nameId),
                  "' with conflicting binding." as ptr<u8>
                );
              }
            }
          }
        }
      }
    }

    // 3011 & 3015: Flow / binding / connection endpoint direction & definition-type compatibility
    if (r.kind == REL_CONNECTS && r.srcNameId >= 0 && r.tgtNameId >= 0) {
      let sSym: i32 = resolveDottedPathEx(tp, childHead, childNext, r.ownerSymId, r.srcNameId, sDepthBox, sHeadPBox, sConjBox);
      let tSym: i32 = resolveDottedPathEx(tp, childHead, childNext, r.ownerSymId, r.tgtNameId, tDepthBox, tHeadPBox, tConjBox);
      if (sSym >= 0 && tSym >= 0 && sSym != tSym) {
        let sE: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, sSym));
        let tE: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, tSym));
        if (sE.typeNameId >= 0 && tE.typeNameId >= 0 && kwEq(tp, sE.elemKwId, "port" as ptr<u8>, 4) && kwEq(tp, tE.elemKwId, "port" as ptr<u8>, 4)) {
          let defA: i32 = sysmlQueryResolve(tp, sE.parentId, sE.typeNameId);
          let defB: i32 = sysmlQueryResolve(tp, tE.parentId, tE.typeNameId);
          if (defA >= 0 && defB >= 0 && defA != defB && !sysmlQueryIsSubtype(tp, defA, defB) && !sysmlQueryIsSubtype(tp, defB, defA)) {
            emitDiagStr(
              diagBufPtr,
              3015,
              r.startByte,
              r.endByte,
              "Incompatible connection/flow endpoint types at '" as ptr<u8>,
              sysmlStrPtr(tp, r.srcNameId),
              sysmlStrLen(tp, r.srcNameId),
              "'." as ptr<u8>
            );
          }
        }
        let sDepth: i32 = sDepthBox[0];
        let tDepth: i32 = tDepthBox[0];
        let sameLevel: bool = false;
        if (sDepth == tDepth) {
          if (sDepth == 0) {
            let spS: usize = sysmlSymPtr(tp, sSym);
            let tpT: usize = sysmlSymPtr(tp, tSym);
            if (spS != 0 && tpT != 0) {
              sameLevel = changetype<SysmlSymEntry>(spS).parentId == changetype<SysmlSymEntry>(tpT).parentId;
            }
          } else {
            sameLevel = sHeadPBox[0] == tHeadPBox[0];
          }
        }
        if (sameLevel) {
          let sDir: i32 = inferEndpointDir(tp, childHead, childNext, sSym, sConjBox[0]);
          let tDir: i32 = inferEndpointDir(tp, childHead, childNext, tSym, tConjBox[0]);
          if ((sDir == SYF_OUT && tDir == SYF_OUT) || (sDir == SYF_IN && tDir == SYF_IN)) {
            emitDiagStr(
              diagBufPtr,
              3011,
              r.startByte,
              r.endByte,
              "Incompatible flow/connection endpoint directions at '" as ptr<u8>,
              sysmlStrPtr(tp, r.srcNameId),
              sysmlStrLen(tp, r.srcNameId),
              "'." as ptr<u8>
            );
          }
        }
      }
    }
  }

  // 3009b: Assignment statements (`assign x := ...;` / `x := ...;`) mutating readonly/derived/constant features
  if (tbl.arenaPtr != 0) {
    for (let ni: i32 = 0; ni < ca.nodeCount; ni += 1) {
      let cn: CstNode = changetype<CstNode>(cstNodePtr(tbl.arenaPtr, ni));
      if (cn.kind != CST_R_ASSIGN_STMT && cn.kind != CST_R_CTRL_STMT) continue;
      let lhsC: i32 = cstField_lhs(tbl.arenaPtr, ni);
      if (lhsC < 0) continue;
      let ln: CstNode = changetype<CstNode>(cstNodePtr(tbl.arenaPtr, lhsC));
      let ls: i32 = trimSpanStart(ca.srcPtr, ln.start, ln.end);
      let le: i32 = trimSpanEnd(ca.srcPtr, ls, ln.end);
      if (le <= ls) continue;
      let lhsId: i32 = sysmlIntern(tp, ca.srcPtr + (ls as usize), le - ls);
      if (lhsId < 0) continue;
      let scopeSym: i32 = findEnclosingSym(tp, tbl.symCount, cn.start, cn.end);
      let tgtSym: i32 = resolveDottedPathEx(tp, childHead, childNext, scopeSym, lhsId, 0 as ptr<i32>, 0 as ptr<i32>, 0 as ptr<i32>);
      if (tgtSym >= 0) {
        let tsp: usize = sysmlSymPtr(tp, tgtSym);
        if (tsp != 0) {
          let te: SysmlSymEntry = changetype<SysmlSymEntry>(tsp);
          let teArena: usize = sysmlSymArena(tp, tgtSym);
          if ((te.flags & (SYF_READONLY | SYF_DERIVED)) != 0 || hasConstPrefix(teArena, te.cstNodeId, 0)) {
            emitDiagStr(
              diagBufPtr,
              3009,
              cn.start,
              cn.end,
              "Cannot assign to readonly/derived/constant feature '" as ptr<u8>,
              ca.srcPtr + (ls as usize),
              le - ls,
              "'." as ptr<u8>
            );
          }
        }
      }
    }
  }

  // 2012: Unused non-wildcard or non-stdlib REL_IMPORT
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let rp: usize = sysmlRelPtr(tp, ri);
    if (rp == 0) continue;
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(rp);
    if (r.kind != REL_IMPORT || r.tgtNameId < 0) continue;

    let tpPtr: usize = sysmlStrPtr(tp, r.tgtNameId);
    let tpLen: i32 = sysmlStrLen(tp, r.tgtNameId);
    if (tpPtr == 0 || tpLen <= 0) continue;
    if (isKnownStdlibImport(tpPtr, tpLen)) continue;

    let isWild: bool = isImportNodeWildcard(sysmlRelArena(tp, ri), r.cstNodeId, 0);
    let ownerKey: i32 = r.ownerSymId + 1;
    let used: bool = hashMapU64Has(refMap, pairKey(ownerKey, r.tgtNameId));

    if (!used) {
      // Check leaf segment after last `::` (e.g. `import Foo::Bar;` referenced as `Bar`)
      let lastSep: i32 = -1;
      for (let k: i32 = 0; k + 1 < tpLen; k += 1) {
        if ((load<u8>(tpPtr + (k as usize)) as i32) == 58 && (load<u8>(tpPtr + ((k + 1) as usize)) as i32) == 58) {
          lastSep = k + 2;
        }
      }
      if (lastSep > 0 && lastSep < tpLen) {
        let leafId: i32 = sysmlIntern(tp, tpPtr + (lastSep as usize), tpLen - lastSep);
        if (leafId >= 0 && hashMapU64Has(refMap, pairKey(ownerKey, leafId))) used = true;
      }
    }

    if (!used) {
      // Check members of imported package/namespace if defined in symbol table
      let impSym: i32 = sysmlQueryResolve(tp, r.ownerSymId, r.tgtNameId);
      if (impSym >= 0 && impSym < tbl.symCount) {
        let ch: i32 = childHead[impSym];
        while (ch >= 0) {
          let cp: usize = sysmlSymPtr(tp, ch);
          if (cp != 0) {
            let cnId: i32 = changetype<SysmlSymEntry>(cp).nameId;
            if (cnId >= 0 && hashMapU64Has(refMap, pairKey(ownerKey, cnId))) {
              used = true;
              break;
            }
          }
          ch = childNext[ch];
        }
      }
    }

    if (!used && (!isWild || !isKnownStdlibImport(tpPtr, tpLen))) {
      emitDiagStr(diagBufPtr, 2012, r.startByte, r.endByte, "Unused import '" as ptr<u8>, tpPtr, tpLen, "'." as ptr<u8>);
    }
  }

  return diagBufCount(diagBufPtr) - startCount;
}
