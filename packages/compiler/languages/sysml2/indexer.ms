// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 / KerML Linear-CST -> WorkspaceIndex (WS_DOMAIN_SYSML), O(1) TaxonomyIndex, & Ontology Indexer.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { hashMapU64Get, hashMapU64New, hashMapU64Set } from "../../std/collections/hashmap-u64";
import { stringInternerIntern, stringInternerLen, stringInternerNew, stringInternerPtr } from "../../std/text/interner";
import { stdBufByte, stdBufDataPtr, stdBufLen, stdBufNew, stdBufSlice } from "../../std/text/buf";
import { QUERY_DUR_LOW, queryNew } from "../../std/incremental/query";
import {
  WS_DOMAIN_SYSML,
  wsBeginResourceUpdate,
  wsFinishResourceUpdate,
  wsNew,
  wsRegisterDocument,
  wsUpsertSymbol,
} from "../../std/incremental/workspace-index";
import { taxAddSubtype, taxComputeIntervals, TaxonomyIndex, taxIsSubtype, taxNew } from "../../std/formal/taxonomy";
import { ontoAddDisjoint, ontoAddSubClass, ontoAddSubsets, ontoAddRedefines, ontoClassify, ontoDynamicNew, ontoIntern } from "../../std/formal/ontology";
import { CST_ANON_LIST, CstArena, CstNode, cstChildByField, cstNodePtr } from "../../dsl/linear-cst";
import {
  CST_F_GUARD,
  CST_F_KIND_KW,
  CST_F_NAME,
  CST_F_SHORT_NAME,
  CST_F_SOURCE,
  CST_F_TARGET,
  CST_F_VALUE,
  CST_R_ACCEPT_SPEC,
  CST_R_ACTION_NODE_STMT,
  CST_R_ALIAS_STMT,
  CST_R_ALLOCATE_STMT,
  CST_R_ASSIGN_PART,
  CST_R_BARE_FEATURE,
  CST_R_BARE_NAME_PAIR,
  CST_R_BIND_STMT,
  CST_R_BINDING_STMT,
  CST_R_BLOCK_BODY,
  CST_R_CONNECT_END,
  CST_R_CONNECT_STMT,
  CST_R_CONNECT_TGT_END,
  CST_R_CONNECT_TUPLE,
  CST_R_CONNECTOR_STMT,
  CST_R_CONSTRAINT_ASSERT_STMT,
  CST_R_CTRL_STMT,
  CST_R_CTX_BARE_IDENT,
  CST_R_DEF_DECL,
  CST_R_DELEGATE_STMT,
  CST_R_DEPENDENCY_STMT,
  CST_R_DOC_STMT,
  CST_R_END_REF_STMT,
  CST_R_EXPR,
  CST_R_FEATURE_SPECS,
  CST_R_FIRST_STMT,
  CST_R_FLOW_STMT,
  CST_R_IMPORT_STMT,
  CST_R_INTERFACE_STMT,
  CST_R_MEMBER_IDENT,
  CST_R_MULTIPLICITY,
  CST_R_NAME_IDENT,
  CST_R_NAME_PAIR,
  CST_R_NAMESPACE_MEMBER,
  CST_R_PACKAGE_DECL,
  CST_R_PAYLOAD_SPEC,
  CST_R_PREFIX_KW,
  CST_R_PREFIX_LIST,
  CST_R_PROGRAM,
  CST_R_QNAME,
  CST_R_REL_IDENT,
  CST_R_REL_OP,
  CST_R_REL_PART,
  CST_R_REL_STMT,
  CST_R_REL_TARGET,
  CST_R_SATISFY_VERIFY_STMT,
  CST_R_SEND_PART,
  CST_R_STMT_END,
  CST_R_SUCCESSION_STMT,
  CST_R_TARGET_REF,
  CST_R_TRANSITION_STMT,
  CST_R_USAGE_CLAUSE,
  CST_R_USAGE_CLAUSES,
  CST_R_USAGE_DECL,
  CST_R_VALUE_INIT,
  CST_R_VIS_DECL,
  CST_R_VISIBILITY,
  cstField_hi,
  cstField_lo,
  cstField_op,
  cstField_target,
  cstField_value,
  sysmlGlrIsNamedRule,
  sysmlGlrLastArena,
  sysmlGlrLastRoot,
} from "./glr-tables";

// Symbol kind tags
export const SYM_PACKAGE: i32 = 1;
export const SYM_DEF: i32 = 2;
export const SYM_USAGE: i32 = 3;
export const SYM_IMPORT: i32 = 4;
export const SYM_ALIAS: i32 = 5;

// Element flags
export const SYF_ABSTRACT: i32 = 1;
export const SYF_READONLY: i32 = 2;
export const SYF_DERIVED: i32 = 4;
export const SYF_IN: i32 = 8;
export const SYF_OUT: i32 = 16;
export const SYF_CONJUGATED: i32 = 32;

// Relationship edge kinds
export const REL_SPECIALIZES: i32 = 1;
export const REL_TYPED_BY: i32 = 2;
export const REL_REDEFINES: i32 = 3;
export const REL_SATISFIES: i32 = 4;
export const REL_VERIFIES: i32 = 5;
export const REL_ALLOCATES: i32 = 6;
export const REL_CONNECTS: i32 = 7;
export const REL_TRANSITIONS: i32 = 8;
export const REL_IMPORT: i32 = 9;
export const REL_DISJOINT: i32 = 10;

// Import visibility & kind flags stored in `SysmlRelEdge.isConjugated` for REL_IMPORT
export const IMP_WILDCARD: i32 = 1;
export const IMP_RECURSIVE: i32 = 2;
export const IMP_PUBLIC: i32 = 4;
export const IMP_PRIVATE: i32 = 8;

export struct SysmlSymEntry {
  symId: i32;
  cstNodeId: i32;
  arenaPtr: usize;
  nameId: i32;
  qNameId: i32;
  shortNameId: i32;
  parentId: i32;
  kind: i32;
  elemKwId: i32;
  flags: i32;
  typeNameId: i32;
  superNameId: i32;
  multLow: i32;
  multHigh: i32; // -1 means '*'
  hasMult: i32;
  valCstId: i32;
  docStart: i32;
  docEnd: i32;
  startByte: i32;
  endByte: i32;
  memberCount: i32;
}

export struct SysmlRelEdge {
  ownerSymId: i32;
  kind: i32;
  cstNodeId: i32;
  arenaPtr: usize;
  srcNameId: i32;
  tgtNameId: i32;
  guardCstId: i32;
  isConjugated: i32;
  startByte: i32;
  endByte: i32;
}

export struct SysmlTable {
  arenaPtr: usize;
  curArenaPtr: usize;
  qdbPtr: usize;
  wsPtr: usize;
  internerPtr: usize;
  taxPtr: usize;
  ontoPtr: usize;
  symsPtr: ptr<SysmlSymEntry>;
  symCount: i32;
  symCap: i32;
  relsPtr: ptr<SysmlRelEdge>;
  relCount: i32;
  relCap: i32;
  impHead: ptr<i32>;
  impNext: ptr<i32>;
  impHeadCap: i32;
  impNextCap: i32;
  byNameMap: usize;
  byParentNameMap: usize;
  byQNameMap: usize;
  dupCount: i32;
  dupCstIdsPtr: ptr<i32>;
  dupCap: i32;
  cycleCount: i32;
  cycleSymIdsPtr: ptr<i32>;
  cycleCap: i32;
  nextWsSymId: i32;
  specHead: ptr<i32>;
  specNext: ptr<i32>;
  specTgt: ptr<i32>;
  specCount: i32;
  specCap: i32;
  pendingDocFlags: i32;
  pendingDocParentId: i32;
}

function pairKey(a: i32, b: i32): u64 {
  return (((a as u64) & (0xFFFFFFFF as u64)) << (32 as u64)) | ((b as u64) & (0xFFFFFFFF as u64));
}

export fn sysmlTableNewSized(arenaPtr: usize, nodeHint: i32): usize {
  let qCap: i32 = 4096;
  let wsCap: i32 = 2048;
  let mapCap: i32 = 256;
  let symCap: i32 = 128;
  let relCap: i32 = 128;
  let intBuckets: i32 = 256;
  let intData: i32 = 4096;
  if (nodeHint >= 16000) {
    qCap = 65536;
    wsCap = 32768;
    mapCap = 2048;
    symCap = 1024;
    relCap = 1024;
    intBuckets = 2048;
    intData = 65536;
  } else if (nodeHint >= 2000) {
    qCap = 16384;
    wsCap = 8192;
    mapCap = 1024;
    symCap = 512;
    relCap = 512;
    intBuckets = 512;
    intData = 16384;
  }

  let tp: usize = stdAlloc(sizeof(SysmlTable));
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  tbl.arenaPtr = arenaPtr;
  tbl.curArenaPtr = arenaPtr;
  tbl.qdbPtr = queryNew(qCap);
  tbl.wsPtr = wsNew(tbl.qdbPtr, wsCap);
  tbl.internerPtr = stringInternerNew(0, intBuckets, intData);
  tbl.taxPtr = 0;
  tbl.ontoPtr = ontoDynamicNew();
  tbl.symCap = symCap;
  tbl.symCount = 0;
  tbl.symsPtr = stdAlloc(tbl.symCap * sizeof(SysmlSymEntry)) as ptr<SysmlSymEntry>;
  tbl.relCap = relCap;
  tbl.relCount = 0;
  tbl.relsPtr = stdAlloc(tbl.relCap * sizeof(SysmlRelEdge)) as ptr<SysmlRelEdge>;
  tbl.impHeadCap = symCap + 1;
  tbl.impHead = stdAlloc(tbl.impHeadCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < tbl.impHeadCap; i += 1) {
    tbl.impHead[i] = -1;
  }
  tbl.impNextCap = relCap;
  tbl.impNext = stdAlloc(tbl.impNextCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < tbl.impNextCap; i += 1) {
    tbl.impNext[i] = -1;
  }
  tbl.byNameMap = hashMapU64New(0, mapCap);
  tbl.byParentNameMap = hashMapU64New(0, mapCap);
  tbl.byQNameMap = hashMapU64New(0, mapCap);
  tbl.dupCap = 128;
  tbl.dupCount = 0;
  tbl.dupCstIdsPtr = stdAlloc(tbl.dupCap * 4) as ptr<i32>;
  tbl.cycleCap = 64;
  tbl.cycleCount = 0;
  tbl.cycleSymIdsPtr = stdAlloc(tbl.cycleCap * 4) as ptr<i32>;
  tbl.nextWsSymId = 1;
  tbl.specCap = relCap;
  tbl.specCount = 0;
  tbl.specHead = stdAlloc(tbl.impHeadCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < tbl.impHeadCap; i += 1) {
    tbl.specHead[i] = -1;
  }
  tbl.specNext = stdAlloc(tbl.specCap * 4) as ptr<i32>;
  tbl.specTgt = stdAlloc(tbl.specCap * 4) as ptr<i32>;
  tbl.pendingDocFlags = 0;
  tbl.pendingDocParentId = -1;
  return tp;
}

export fn sysmlTableNew(arenaPtr: usize): usize {
  return sysmlTableNewSized(arenaPtr, 16000);
}

@unsafe
export fn sysmlSymPtr(tp: usize, symId: i32): usize {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  return (tbl.symsPtr as usize) + ((symId * sizeof(SysmlSymEntry)) as usize);
}

@unsafe
export fn sysmlRelPtr(tp: usize, relIdx: i32): usize {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  return (tbl.relsPtr as usize) + ((relIdx * sizeof(SysmlRelEdge)) as usize);
}

export fn sysmlSymArena(tp: usize, symId: i32): usize {
  if (tp == 0) return 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  if (symId < 0 || symId >= tbl.symCount) return 0;
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  return se.arenaPtr != 0 ? se.arenaPtr : tbl.arenaPtr;
}

export fn sysmlRelArena(tp: usize, relIdx: i32): usize {
  if (tp == 0) return 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  if (relIdx < 0 || relIdx >= tbl.relCount) return 0;
  let re: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, relIdx));
  return re.arenaPtr != 0 ? re.arenaPtr : tbl.arenaPtr;
}

export fn sysmlStrPtr(tp: usize, strId: i32): usize {
  if (strId < 0) return 0;
  return stringInternerPtr(changetype<SysmlTable>(tp).internerPtr, strId);
}

export fn sysmlStrLen(tp: usize, strId: i32): i32 {
  if (strId < 0) return 0;
  return stringInternerLen(changetype<SysmlTable>(tp).internerPtr, strId);
}

export fn sysmlIntern(tp: usize, ptr: usize, len: i32): i32 {
  if (ptr == 0 || len <= 0) return -1;
  return stringInternerIntern(changetype<SysmlTable>(tp).internerPtr, ptr, len);
}

function recordDup(tbl: SysmlTable, cstId: i32): void {
  if (tbl.dupCount >= tbl.dupCap) {
    let nc: i32 = tbl.dupCap * 2;
    let nb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    memory.copy(nb as usize, tbl.dupCstIdsPtr as usize, tbl.dupCount * 4);
    tbl.dupCstIdsPtr = nb;
    tbl.dupCap = nc;
  }
  tbl.dupCstIdsPtr[tbl.dupCount] = cstId;
  tbl.dupCount += 1;
}

function recordCycle(tbl: SysmlTable, symId: i32): void {
  if (tbl.cycleCount >= tbl.cycleCap) {
    let nc: i32 = tbl.cycleCap * 2;
    let nb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    memory.copy(nb as usize, tbl.cycleSymIdsPtr as usize, tbl.cycleCount * 4);
    tbl.cycleSymIdsPtr = nb;
    tbl.cycleCap = nc;
  }
  tbl.cycleSymIdsPtr[tbl.cycleCount] = symId;
  tbl.cycleCount += 1;
}

@unsafe
function addSym(
  tbl: SysmlTable,
  arenaPtr: usize,
  cstId: i32,
  nameId: i32,
  qNameId: i32,
  shortNameId: i32,
  parentId: i32,
  kind: i32,
  elemKwId: i32,
  flags: i32,
  startByte: i32,
  endByte: i32
): i32 {
  if (tbl.symCount >= tbl.symCap) {
    let nc: i32 = tbl.symCap * 2;
    let nb: ptr<SysmlSymEntry> = stdAlloc(nc * sizeof(SysmlSymEntry)) as ptr<SysmlSymEntry>;
    memory.copy(nb as usize, tbl.symsPtr as usize, tbl.symCount * sizeof(SysmlSymEntry));
    tbl.symsPtr = nb;
    tbl.symCap = nc;
  }
  if (tbl.symCount + 1 >= tbl.impHeadCap) {
    let nhc: i32 = tbl.symCap + 1;
    let nh: ptr<i32> = stdAlloc(nhc * 4) as ptr<i32>;
    let ns: ptr<i32> = stdAlloc(nhc * 4) as ptr<i32>;
    let oldHead: ptr<i32> = tbl.impHead;
    let oldSpec: ptr<i32> = tbl.specHead;
    let oldCap: i32 = tbl.impHeadCap;
    for (let i: i32 = 0; i < oldCap; i += 1) {
      nh[i] = oldHead[i];
      ns[i] = oldSpec[i];
    }
    for (let i: i32 = oldCap; i < nhc; i += 1) {
      nh[i] = -1;
      ns[i] = -1;
    }
    tbl.impHead = nh;
    tbl.specHead = ns;
    tbl.impHeadCap = nhc;
  }
  let sid: i32 = tbl.symCount;
  tbl.symCount += 1;
  let e: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tbl as usize, sid));
  e.symId = sid;
  e.cstNodeId = cstId;
  e.arenaPtr = arenaPtr;
  e.nameId = nameId;
  e.qNameId = qNameId;
  e.shortNameId = shortNameId;
  e.parentId = parentId;
  e.kind = kind;
  e.elemKwId = elemKwId;
  e.flags = flags;
  e.typeNameId = -1;
  e.superNameId = -1;
  e.multLow = 1;
  e.multHigh = 1;
  e.hasMult = 0;
  e.valCstId = -1;
  e.docStart = -1;
  e.docEnd = -1;
  e.startByte = startByte;
  e.endByte = endByte;
  e.memberCount = 0;

  if (parentId >= 0) {
    let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tbl as usize, parentId));
    pe.memberCount += 1;
  }

  if (nameId >= 0) {
    let pk: u64 = pairKey(parentId + 1, nameId);
    let existing: i64 = hashMapU64Get(tbl.byParentNameMap, pk, -1);
    if (existing >= 0 && kind != SYM_IMPORT) {
      recordDup(tbl, cstId);
    } else {
      hashMapU64Set(tbl.byParentNameMap, pk, sid as i64);
    }
    if (hashMapU64Get(tbl.byNameMap, nameId as u64, -1) < 0) {
      hashMapU64Set(tbl.byNameMap, nameId as u64, sid as i64);
    }
  }
  if (qNameId >= 0) {
    hashMapU64Set(tbl.byQNameMap, qNameId as u64, sid as i64);
  }
  return sid;
}

@unsafe
function addRel(
  tbl: SysmlTable,
  arenaPtr: usize,
  ownerSymId: i32,
  kind: i32,
  cstId: i32,
  srcNameId: i32,
  tgtNameId: i32,
  guardCstId: i32,
  isConj: i32,
  startByte: i32,
  endByte: i32
): void {
  if (tbl.relCount >= tbl.relCap) {
    let nc: i32 = tbl.relCap * 2;
    let nb: ptr<SysmlRelEdge> = stdAlloc(nc * sizeof(SysmlRelEdge)) as ptr<SysmlRelEdge>;
    memory.copy(nb as usize, tbl.relsPtr as usize, tbl.relCount * sizeof(SysmlRelEdge));
    tbl.relsPtr = nb;
    tbl.relCap = nc;
  }
  if (tbl.relCount >= tbl.impNextCap) {
    let nnc: i32 = tbl.relCap;
    let nn: ptr<i32> = stdAlloc(nnc * 4) as ptr<i32>;
    let oldNext: ptr<i32> = tbl.impNext;
    let oldNextCap: i32 = tbl.impNextCap;
    for (let i: i32 = 0; i < oldNextCap; i += 1) {
      nn[i] = oldNext[i];
    }
    for (let i: i32 = oldNextCap; i < nnc; i += 1) {
      nn[i] = -1;
    }
    tbl.impNext = nn;
    tbl.impNextCap = nnc;
  }
  let idx: i32 = tbl.relCount;
  tbl.relCount += 1;
  let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tbl as usize, idx));
  r.ownerSymId = ownerSymId;
  r.kind = kind;
  r.cstNodeId = cstId;
  r.arenaPtr = arenaPtr;
  r.srcNameId = srcNameId;
  r.tgtNameId = tgtNameId;
  r.guardCstId = guardCstId;
  r.isConjugated = isConj;
  r.startByte = startByte;
  r.endByte = endByte;
  if (kind == REL_IMPORT && ownerSymId >= -1) {
    let headIdx: i32 = ownerSymId + 1;
    if (headIdx >= tbl.impHeadCap) {
      let nhc: i32 = tbl.impHeadCap > 0 ? tbl.impHeadCap * 2 : 128;
      while (nhc <= headIdx) nhc = nhc * 2;
      let nh: ptr<i32> = stdAlloc(nhc * 4) as ptr<i32>;
      let oldHead2: ptr<i32> = tbl.impHead;
      let oldCap2: i32 = tbl.impHeadCap;
      for (let i: i32 = 0; i < oldCap2; i += 1) {
        nh[i] = oldHead2[i];
      }
      for (let i: i32 = oldCap2; i < nhc; i += 1) {
        nh[i] = -1;
      }
      tbl.impHead = nh;
      tbl.impHeadCap = nhc;
    }
    let headPtr: ptr<i32> = tbl.impHead;
    let nextPtr: ptr<i32> = tbl.impNext;
    nextPtr[idx] = headPtr[headIdx];
    headPtr[headIdx] = idx;
  }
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

@unsafe
function sliceEqLit(srcPtr: usize, s: i32, e: i32, lit: ptr<u8>, len: i32): bool {
  let s0: i32 = trimSpanStart(srcPtr, s, e);
  let e0: i32 = trimSpanEnd(srcPtr, s0, e);
  return stdSliceEq(srcPtr + (s0 as usize), e0 - s0, lit as usize, len);
}

@unsafe
function isNameIdentKind(k: i32): bool {
  return k == CST_R_NAME_IDENT || k == CST_R_MEMBER_IDENT || k == CST_R_REL_IDENT || k == CST_R_CTX_BARE_IDENT;
}

@unsafe
function isSpecWrapperKind(k: i32): bool {
  return (
    k == CST_ANON_LIST ||
    k == CST_R_PREFIX_LIST ||
    k == CST_R_FEATURE_SPECS ||
    k == CST_R_VALUE_INIT ||
    k == CST_R_STMT_END ||
    k == CST_R_USAGE_CLAUSES ||
    k == CST_R_USAGE_CLAUSE ||
    k == CST_R_NAME_PAIR ||
    k == CST_R_BARE_NAME_PAIR ||
    k == CST_R_CONNECT_END ||
    k == CST_R_CONNECT_TGT_END ||
    k == CST_R_CONNECT_TUPLE ||
    k == CST_R_TARGET_REF ||
    k == CST_R_ASSIGN_PART ||
    k == CST_R_PAYLOAD_SPEC ||
    k == CST_R_ACCEPT_SPEC ||
    k == CST_R_SEND_PART
  );
}

@unsafe
function findDeepFieldAfter(arenaPtr: usize, nodeId: i32, fieldId: i32, minStart: i32, depth: i32): i32 {
  if (nodeId < 0 || depth > 12) return -1;
  let direct: i32 = cstChildByField(arenaPtr, nodeId, fieldId);
  if (direct >= 0) {
    let dn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, direct));
    if (dn.start >= minStart) return direct;
  }
  let c: i32 = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId)).firstChild;
  while (c >= 0) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, c));
    if (cn.end > minStart && (isSpecWrapperKind(cn.kind) || (cn.firstChild >= 0 && !sysmlGlrIsNamedRule(cn.kind)))) {
      let sub: i32 = findDeepFieldAfter(arenaPtr, c, fieldId, minStart, depth + 1);
      if (sub >= 0) return sub;
    }
    c = cn.nextSibling;
  }
  return -1;
}

@unsafe
function hasKindBefore(arenaPtr: usize, nodeId: i32, targetKind: i32, maxEnd: i32, depth: i32): bool {
  if (nodeId < 0 || depth > 10) return false;
  let rn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (rn.start >= maxEnd) return false;
  if (rn.kind == targetKind && rn.end <= maxEnd) return true;
  if (depth == 0 || isSpecWrapperKind(rn.kind) || (rn.firstChild >= 0 && !sysmlGlrIsNamedRule(rn.kind))) {
    let c: i32 = rn.firstChild;
    while (c >= 0) {
      if (hasKindBefore(arenaPtr, c, targetKind, maxEnd, depth + 1)) return true;
      c = changetype<CstNode>(cstNodePtr(arenaPtr, c)).nextSibling;
    }
  }
  return false;
}

@unsafe
function findDeepField(arenaPtr: usize, nodeId: i32, fieldId: i32, depth: i32): i32 {
  return findDeepFieldAfter(arenaPtr, nodeId, fieldId, -1, depth);
}

function internCstText(tbl: SysmlTable, arenaPtr: usize, cstId: i32): i32 {
  if (cstId < 0) return -1;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, cstId));
  let s: i32 = trimSpanStart(a.srcPtr, n.start, n.end);
  let e: i32 = trimSpanEnd(a.srcPtr, s, n.end);
  if (e <= s) return -1;
  if (e - s >= 2 && (load<u8>(a.srcPtr + (s as usize)) as i32) == 39 && (load<u8>(a.srcPtr + ((e - 1) as usize)) as i32) == 39) {
    s += 1;
    e -= 1;
  }
  return stringInternerIntern(tbl.internerPtr, a.srcPtr + (s as usize), e - s);
}

@unsafe
function collectIdentSegments(arenaPtr: usize, nodeId: i32, buf: ptr<i32>, cntPtr: ptr<i32>, cap: i32, depth: i32): void {
  if (nodeId < 0 || depth > 32 || cntPtr[0] >= cap) return;
  let rn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (isNameIdentKind(rn.kind)) {
    buf[cntPtr[0]] = nodeId;
    cntPtr[0] = cntPtr[0] + 1;
    return;
  }
  let c: i32 = rn.firstChild;
  while (c >= 0) {
    collectIdentSegments(arenaPtr, c, buf, cntPtr, cap, depth + 1);
    c = changetype<CstNode>(cstNodePtr(arenaPtr, c)).nextSibling;
  }
}

function internQNameNode(tbl: SysmlTable, arenaPtr: usize, qnId: i32): i32 {
  if (qnId < 0) return -1;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let qn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, qnId));
  let s: i32 = trimSpanStart(a.srcPtr, qn.start, qn.end);
  let e: i32 = trimSpanEnd(a.srcPtr, s, qn.end);
  if (e <= s) return -1;
  if (s < e && (load<u8>(a.srcPtr + (s as usize)) as i32) == 126) {
    s = trimSpanStart(a.srcPtr, s + 1, e);
  }

  let hasDot: bool = false;
  let hasColonColon: bool = false;
  for (let i: i32 = s; i < e; i += 1) {
    let ch: i32 = load<u8>(a.srcPtr + (i as usize)) as i32;
    if (ch == 46) hasDot = true;
    else if (ch == 58 && i + 1 < e && (load<u8>(a.srcPtr + ((i + 1) as usize)) as i32) == 58) hasColonColon = true;
  }
  if (hasDot && !hasColonColon) {
    if (e - s >= 2 && (load<u8>(a.srcPtr + (s as usize)) as i32) == 39 && (load<u8>(a.srcPtr + ((e - 1) as usize)) as i32) == 39) {
      s += 1;
      e -= 1;
    }
    return stringInternerIntern(tbl.internerPtr, a.srcPtr + (s as usize), e - s);
  }

  let segBuf: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
  let cntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  cntBox[0] = 0;
  collectIdentSegments(arenaPtr, qnId, segBuf, cntBox, 32, 0);
  let cnt: i32 = cntBox[0];
  if (cnt <= 0) {
    return stringInternerIntern(tbl.internerPtr, a.srcPtr + (s as usize), e - s);
  }
  let b: usize = stdBufNew(64);
  for (let i: i32 = 0; i < cnt; i += 1) {
    let sid: i32 = internCstText(tbl, arenaPtr, segBuf[i]);
    if (sid >= 0) {
      if (i > 0) {
        stdBufByte(b, 58);
        stdBufByte(b, 58);
      }
      stdBufSlice(b, stringInternerPtr(tbl.internerPtr, sid), stringInternerLen(tbl.internerPtr, sid));
    }
  }
  if (stdBufLen(b) <= 0) return -1;
  return stringInternerIntern(tbl.internerPtr, stdBufDataPtr(b), stdBufLen(b));
}

function buildQName(tbl: SysmlTable, parentId: i32, nameId: i32): i32 {
  if (nameId < 0) return -1;
  if (parentId < 0) return nameId;
  let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tbl as usize, parentId));
  if (pe.qNameId < 0) return nameId;
  let b: usize = stdBufNew(64);
  stdBufSlice(b, stringInternerPtr(tbl.internerPtr, pe.qNameId), stringInternerLen(tbl.internerPtr, pe.qNameId));
  stdBufByte(b, 58);
  stdBufByte(b, 58);
  stdBufSlice(b, stringInternerPtr(tbl.internerPtr, nameId), stringInternerLen(tbl.internerPtr, nameId));
  return stringInternerIntern(tbl.internerPtr, stdBufDataPtr(b), stdBufLen(b));
}

function parseIntSpan(srcPtr: usize, s: i32, e: i32): i32 {
  let s0: i32 = trimSpanStart(srcPtr, s, e);
  let e0: i32 = trimSpanEnd(srcPtr, s0, e);
  if (s0 >= e0) return -2;
  let neg: bool = false;
  let start: i32 = s0;
  if ((load<u8>(srcPtr + (s0 as usize)) as i32) == 45) {
    neg = true;
    start = s0 + 1;
    if (start >= e0) return -2;
  }
  let v: i32 = 0;
  for (let i: i32 = start; i < e0; i += 1) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (c >= 48 && c <= 57) v = v * 10 + (c - 48);
    else return -2;
  }
  // Reserve -1 for '*' and -2 for symbolic bounds; negative integers map to <= -3
  if (neg) return v > 0 ? -2 - v : -3;
  return v;
}

@unsafe
function collectPrefixFlags(srcPtr: usize, arenaPtr: usize, nodeId: i32, depth: i32): i32 {
  if (nodeId < 0 || depth > 16) return 0;
  let rn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (rn.kind == CST_R_PREFIX_KW || rn.kind == CST_R_VISIBILITY) {
    if (sliceEqLit(srcPtr, rn.start, rn.end, "abstract" as ptr<u8>, 8)) return SYF_ABSTRACT;
    if (sliceEqLit(srcPtr, rn.start, rn.end, "readonly" as ptr<u8>, 8)) return SYF_READONLY;
    if (sliceEqLit(srcPtr, rn.start, rn.end, "derived" as ptr<u8>, 7)) return SYF_DERIVED;
    if (sliceEqLit(srcPtr, rn.start, rn.end, "in" as ptr<u8>, 2)) return SYF_IN;
    if (sliceEqLit(srcPtr, rn.start, rn.end, "out" as ptr<u8>, 3)) return SYF_OUT;
    if (sliceEqLit(srcPtr, rn.start, rn.end, "inout" as ptr<u8>, 5)) return SYF_IN | SYF_OUT;
    return 0;
  }
  let mask: i32 = 0;
  if (depth == 0 || rn.kind == CST_R_PREFIX_LIST || rn.kind == CST_ANON_LIST || (rn.firstChild >= 0 && !sysmlGlrIsNamedRule(rn.kind))) {
    let c: i32 = rn.firstChild;
    while (c >= 0) {
      mask = mask | collectPrefixFlags(srcPtr, arenaPtr, c, depth + 1);
      c = changetype<CstNode>(cstNodePtr(arenaPtr, c)).nextSibling;
    }
  }
  return mask;
}

@unsafe
function classifyRelOpSpan(srcPtr: usize, s: i32, e: i32): i32 {
  let s0: i32 = trimSpanStart(srcPtr, s, e);
  let e0: i32 = trimSpanEnd(srcPtr, s0, e);
  let len: i32 = e0 - s0;
  if (len <= 0) return REL_SPECIALIZES;
  if (
    stdSliceEq(srcPtr + (s0 as usize), len, ":" as usize, 1) ||
    (len >= 5 && stdSliceEq(srcPtr + (s0 as usize), 5, "typed" as usize, 5)) ||
    (len >= 7 && stdSliceEq(srcPtr + (s0 as usize), 7, "defined" as usize, 7))
  ) {
    return REL_TYPED_BY;
  }
  if (stdSliceEq(srcPtr + (s0 as usize), len, ":>>" as usize, 3) || stdSliceEq(srcPtr + (s0 as usize), len, "redefines" as usize, 9)) {
    return REL_REDEFINES;
  }
  if (len >= 8 && stdSliceEq(srcPtr + (s0 as usize), 8, "disjoint" as usize, 8)) {
    return REL_DISJOINT;
  }
  if (stdSliceEq(srcPtr + (s0 as usize), len, "~" as usize, 1) || stdSliceEq(srcPtr + (s0 as usize), len, "conjugates" as usize, 10)) {
    return -2;
  }
  if (
    stdSliceEq(srcPtr + (s0 as usize), len, "unions" as usize, 6) ||
    stdSliceEq(srcPtr + (s0 as usize), len, "intersects" as usize, 10) ||
    stdSliceEq(srcPtr + (s0 as usize), len, "differences" as usize, 11) ||
    stdSliceEq(srcPtr + (s0 as usize), len, "chains" as usize, 6) ||
    stdSliceEq(srcPtr + (s0 as usize), len, "crosses" as usize, 7) ||
    stdSliceEq(srcPtr + (s0 as usize), len, "=>" as usize, 2) ||
    stdSliceEq(srcPtr + (s0 as usize), len, "featuring" as usize, 9) ||
    (len >= 7 && stdSliceEq(srcPtr + (s0 as usize), 7, "inverse" as usize, 7)) ||
    (len >= 8 && stdSliceEq(srcPtr + (s0 as usize), 8, "featured" as usize, 8))
  ) {
    return -3;
  }
  return REL_SPECIALIZES;
}

@unsafe
function processRelAndMultSpecs(
  tbl: SysmlTable,
  arenaPtr: usize,
  sid: i32,
  nameId: i32,
  se: SysmlSymEntry,
  nodeId: i32,
  minStart: i32,
  depth: i32
): void {
  if (nodeId < 0 || depth > 24) return;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let rn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (rn.end <= minStart) return;
  if (rn.kind == CST_R_REL_PART) {
    let opC: i32 = cstField_op(arenaPtr, nodeId);
    let rKind: i32 = REL_SPECIALIZES;
    if (opC >= 0) {
      let opn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, opC));
      rKind = classifyRelOpSpan(a.srcPtr, opn.start, opn.end);
    }
    if (rKind == -3) return;
    let ch: i32 = rn.firstChild;
    while (ch >= 0) {
      let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
      if (cn.kind == CST_R_REL_TARGET) {
        let ts: i32 = trimSpanStart(a.srcPtr, cn.start, cn.end);
        let hasConj: i32 = (ts < cn.end && (load<u8>(a.srcPtr + (ts as usize)) as i32) == 126) ? 1 : 0;
        if (hasConj != 0 || rKind == -2) {
          se.flags = se.flags | SYF_CONJUGATED;
        }
        let tgtId: i32 = internQNameNode(tbl, arenaPtr, ch);
        if (rKind == -2) {
          if (se.typeNameId < 0) se.typeNameId = tgtId;
        } else if (rKind == REL_TYPED_BY) {
          if (se.typeNameId < 0) se.typeNameId = tgtId;
          addRel(tbl, arenaPtr, sid, REL_TYPED_BY, nodeId, nameId, tgtId, -1, hasConj, cn.start, cn.end);
        } else if (rKind == REL_REDEFINES) {
          if (se.superNameId < 0) se.superNameId = tgtId;
          addRel(tbl, arenaPtr, sid, REL_REDEFINES, nodeId, nameId, tgtId, -1, hasConj, cn.start, cn.end);
        } else if (rKind == REL_DISJOINT) {
          addRel(tbl, arenaPtr, sid, REL_DISJOINT, nodeId, nameId, tgtId, -1, 0, cn.start, cn.end);
        } else {
          if (se.superNameId < 0) se.superNameId = tgtId;
          addRel(tbl, arenaPtr, sid, REL_SPECIALIZES, nodeId, nameId, tgtId, -1, hasConj, cn.start, cn.end);
        }
      }
      ch = cn.nextSibling;
    }
    return;
  }
  if (rn.kind == CST_R_MULTIPLICITY) {
    if (rn.start < minStart) return;
    se.hasMult = 1;
    let loC: i32 = cstField_lo(arenaPtr, nodeId);
    let hiC: i32 = cstField_hi(arenaPtr, nodeId);
    if (loC >= 0) {
      let ln: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, loC));
      let ls: i32 = trimSpanStart(a.srcPtr, ln.start, ln.end);
      if (ls < ln.end && (load<u8>(a.srcPtr + (ls as usize)) as i32) == 42) se.multLow = -1;
      else se.multLow = parseIntSpan(a.srcPtr, ln.start, ln.end);
    }
    if (hiC >= 0) {
      let hn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, hiC));
      let hs: i32 = trimSpanStart(a.srcPtr, hn.start, hn.end);
      if (hs < hn.end && (load<u8>(a.srcPtr + (hs as usize)) as i32) == 42) se.multHigh = -1;
      else se.multHigh = parseIntSpan(a.srcPtr, hn.start, hn.end);
    } else {
      se.multHigh = se.multLow;
    }
    return;
  }
  if (depth == 0 || rn.kind == CST_R_FEATURE_SPECS || rn.kind == CST_ANON_LIST || (rn.firstChild >= 0 && !sysmlGlrIsNamedRule(rn.kind))) {
    let ch: i32 = rn.firstChild;
    while (ch >= 0) {
      processRelAndMultSpecs(tbl, arenaPtr, sid, nameId, se, ch, minStart, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
  }
}

@unsafe
function hasClauseKw(arenaPtr: usize, nodeId: i32, kw: ptr<u8>, kwLen: i32, depth: i32): bool {
  if (nodeId < 0 || depth > 8) return false;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let rn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (rn.kind == CST_R_USAGE_CLAUSE) {
    let s0: i32 = trimSpanStart(a.srcPtr, rn.start, rn.end);
    if (s0 + kwLen <= rn.end && stdSliceEq(a.srcPtr + (s0 as usize), kwLen, kw as usize, kwLen)) {
      let nextPos: i32 = s0 + kwLen;
      if (nextPos >= rn.end || isWsByte(load<u8>(a.srcPtr + (nextPos as usize)) as i32)) return true;
    }
    return false;
  }
  if (depth == 0 || rn.kind == CST_R_USAGE_CLAUSES || rn.kind == CST_ANON_LIST || (rn.firstChild >= 0 && !sysmlGlrIsNamedRule(rn.kind))) {
    let ch: i32 = rn.firstChild;
    while (ch >= 0) {
      if (hasClauseKw(arenaPtr, ch, kw, kwLen, depth + 1)) return true;
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
  }
  return false;
}

@unsafe
function hasRelPartAfter(arenaPtr: usize, nodeId: i32, minStart: i32, depth: i32): bool {
  if (nodeId < 0 || depth > 10) return false;
  let rn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (rn.end <= minStart) return false;
  if (rn.kind == CST_R_REL_PART) return true;
  if (depth == 0 || rn.kind == CST_R_FEATURE_SPECS || rn.kind == CST_ANON_LIST || (rn.firstChild >= 0 && !sysmlGlrIsNamedRule(rn.kind))) {
    let ch: i32 = rn.firstChild;
    while (ch >= 0) {
      if (hasRelPartAfter(arenaPtr, ch, minStart, depth + 1)) return true;
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
  }
  return false;
}

@unsafe
function hasBlockBodyChild(arenaPtr: usize, nodeId: i32, depth: i32): bool {
  if (nodeId < 0 || depth > 10) return false;
  let rn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (rn.kind == CST_R_BLOCK_BODY) return true;
  if (depth == 0 || rn.kind == CST_R_STMT_END || rn.kind == CST_ANON_LIST || (rn.firstChild >= 0 && !sysmlGlrIsNamedRule(rn.kind))) {
    let ch: i32 = rn.firstChild;
    while (ch >= 0) {
      if (hasBlockBodyChild(arenaPtr, ch, depth + 1)) return true;
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
  }
  return false;
}

@unsafe
function recurseSymbolBodies(tbl: SysmlTable, arenaPtr: usize, nodeId: i32, sid: i32, resourceId: i32, depth: i32, inExpr: bool): void {
  if (nodeId < 0 || depth > 12) return;
  let rn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (rn.kind == CST_R_BLOCK_BODY) {
    indexNodeEx(tbl, arenaPtr, nodeId, sid, resourceId, inExpr);
    return;
  }
  if (depth == 0 || rn.kind == CST_R_STMT_END || rn.kind == CST_ANON_LIST || (rn.firstChild >= 0 && !sysmlGlrIsNamedRule(rn.kind))) {
    let ch: i32 = rn.firstChild;
    while (ch >= 0) {
      recurseSymbolBodies(tbl, arenaPtr, ch, sid, resourceId, depth + 1, inExpr);
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
  }
}

@unsafe
function indexNode(tbl: SysmlTable, arenaPtr: usize, nodeId: i32, parentId: i32, resourceId: i32): void {
  indexNodeEx(tbl, arenaPtr, nodeId, parentId, resourceId, false);
}

@unsafe
function indexNodeEx(tbl: SysmlTable, arenaPtr: usize, nodeId: i32, parentId: i32, resourceId: i32, inExpr: bool): void {
  if (nodeId < 0) return;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  let k: i32 = n.kind;
  let nextInExpr: bool = inExpr || k == CST_R_EXPR || k == CST_R_VALUE_INIT;

  if (
    k == CST_R_PROGRAM ||
    k == CST_R_BLOCK_BODY ||
    k == CST_R_NAMESPACE_MEMBER ||
    k == CST_R_VIS_DECL ||
    k == CST_R_STMT_END ||
    k == CST_R_CTRL_STMT ||
    k == CST_ANON_LIST ||
    (n.firstChild >= 0 && !sysmlGlrIsNamedRule(k))
  ) {
    let c: i32 = n.firstChild;
    while (c >= 0) {
      indexNodeEx(tbl, arenaPtr, c, parentId, resourceId, nextInExpr);
      c = changetype<CstNode>(cstNodePtr(arenaPtr, c)).nextSibling;
    }
    return;
  }

  if (k == CST_R_DOC_STMT) {
    if (parentId >= 0) {
      let spS: i32 = n.start;
      let spE: i32 = n.end;
      let found: bool = false;
      for (let i: i32 = n.start; i + 1 < n.end; i += 1) {
        if ((load<u8>(a.srcPtr + (i as usize)) as i32) == 47 && (load<u8>(a.srcPtr + ((i + 1) as usize)) as i32) == 42) {
          spS = i + 2;
          let j: i32 = spS;
          while (j + 1 < a.srcLen) {
            if ((load<u8>(a.srcPtr + (j as usize)) as i32) == 42 && (load<u8>(a.srcPtr + ((j + 1) as usize)) as i32) == 47) break;
            j += 1;
          }
          spE = j;
          found = true;
          break;
        }
      }
      if (!found) {
        let pos: i32 = trimSpanStart(a.srcPtr, n.end, a.srcLen);
        if (pos + 1 < a.srcLen && (load<u8>(a.srcPtr + (pos as usize)) as i32) == 47 && (load<u8>(a.srcPtr + ((pos + 1) as usize)) as i32) == 42) {
          spS = pos + 2;
          let j: i32 = spS;
          while (j + 1 < a.srcLen) {
            if ((load<u8>(a.srcPtr + (j as usize)) as i32) == 42 && (load<u8>(a.srcPtr + ((j + 1) as usize)) as i32) == 47) break;
            j += 1;
          }
          spE = j;
        }
      }
      let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tbl as usize, parentId));
      if (pe.docStart < 0) {
        pe.docStart = spS;
        pe.docEnd = spE;
      }
    }
    // Recover direction keyword (`in`/`out`/`inout`) if `doc /* ... */ in param` was absorbed by `doc_stmt`'s optional name_pair
    tbl.pendingDocFlags = 0;
    tbl.pendingDocParentId = -1;
    let docNameC: i32 = findDeepField(arenaPtr, nodeId, CST_F_NAME, 0);
    if (docNameC >= 0) {
      let dn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, docNameC));
      let df: i32 = 0;
      if (sliceEqLit(a.srcPtr, dn.start, dn.end, "in" as ptr<u8>, 2)) df = SYF_IN;
      else if (sliceEqLit(a.srcPtr, dn.start, dn.end, "out" as ptr<u8>, 3)) df = SYF_OUT;
      else if (sliceEqLit(a.srcPtr, dn.start, dn.end, "inout" as ptr<u8>, 5)) df = SYF_IN | SYF_OUT;
      if (df != 0) {
        tbl.pendingDocFlags = df;
        tbl.pendingDocParentId = parentId;
      }
    }
    return;
  }

  if (k == CST_R_IMPORT_STMT) {
    let tgtC: i32 = cstField_target(arenaPtr, nodeId);
    let tgtId: i32 = internQNameNode(tbl, arenaPtr, tgtC);
    let impFlags: i32 = IMP_PRIVATE;
    if (a.srcPtr != 0 && n.end > n.start) {
      let s0: i32 = n.start;
      while (s0 < n.end && (load<u8>(a.srcPtr + (s0 as usize)) as i32) <= 32) s0 += 1;
      if (s0 + 6 <= n.end && sliceEqLit(a.srcPtr, s0, s0 + 6, "public" as ptr<u8>, 6)) {
        impFlags = IMP_PUBLIC;
      }
      let hasStar: bool = false;
      let hasDStar: bool = false;
      for (let ii: i32 = n.start; ii < n.end; ii += 1) {
        let ch: i32 = load<u8>(a.srcPtr + (ii as usize)) as i32;
        if (ch == 42) {
          if (ii + 1 < n.end && (load<u8>(a.srcPtr + ((ii + 1) as usize)) as i32) == 42) hasDStar = true;
          else hasStar = true;
        }
      }
      if (hasDStar) impFlags = impFlags | IMP_RECURSIVE | IMP_WILDCARD;
      else if (hasStar) impFlags = impFlags | IMP_WILDCARD;
    }
    if (tgtId >= 0) {
      let tpPtr: usize = sysmlStrPtr(tbl as usize, tgtId);
      let tpLen: i32 = sysmlStrLen(tbl as usize, tgtId);
      if (tpLen > 4 && sliceEqLit(tpPtr, tpLen - 4, tpLen, "::**" as ptr<u8>, 4)) {
        tgtId = sysmlIntern(tbl as usize, tpPtr, tpLen - 4);
        impFlags = impFlags | IMP_RECURSIVE | IMP_WILDCARD;
      } else if (tpLen > 3 && sliceEqLit(tpPtr, tpLen - 3, tpLen, "::*" as ptr<u8>, 3)) {
        tgtId = sysmlIntern(tbl as usize, tpPtr, tpLen - 3);
        impFlags = impFlags | IMP_WILDCARD;
      }
    }
    addRel(tbl, arenaPtr, parentId, REL_IMPORT, nodeId, -1, tgtId, -1, impFlags, n.start, n.end);
    return;
  }

  // Handle `assert satisfy Req;` inside CST_R_CONSTRAINT_ASSERT_STMT
  if (k == CST_R_CONSTRAINT_ASSERT_STMT) {
    let ch: i32 = n.firstChild;
    while (ch >= 0) {
      if (changetype<CstNode>(cstNodePtr(arenaPtr, ch)).kind == CST_R_SATISFY_VERIFY_STMT) {
        indexNodeEx(tbl, arenaPtr, ch, parentId, resourceId, nextInExpr);
        return;
      }
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
  }

  // Structural / Behavioral Relationship Nodes
  let isConnUsage: bool = false;
  let kwNode: i32 = findDeepField(arenaPtr, nodeId, CST_F_KIND_KW, 0);
  if (k == CST_R_USAGE_DECL && kwNode >= 0) {
    let kwn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, kwNode));
    if (
      sliceEqLit(a.srcPtr, kwn.start, kwn.end, "connection" as ptr<u8>, 10) ||
      sliceEqLit(a.srcPtr, kwn.start, kwn.end, "allocation" as ptr<u8>, 10) ||
      sliceEqLit(a.srcPtr, kwn.start, kwn.end, "flow" as ptr<u8>, 4)
    ) {
      if (findDeepField(arenaPtr, nodeId, CST_F_SOURCE, 0) >= 0 || findDeepField(arenaPtr, nodeId, CST_F_TARGET, 0) >= 0) {
        isConnUsage = true;
      }
    }
  } else if (k == CST_R_FLOW_STMT || k == CST_R_CONNECTOR_STMT) {
    if (findDeepField(arenaPtr, nodeId, CST_F_SOURCE, 0) >= 0 || findDeepField(arenaPtr, nodeId, CST_F_TARGET, 0) >= 0) {
      isConnUsage = true;
    }
  }

  if (
    k == CST_R_CONNECT_STMT ||
    k == CST_R_INTERFACE_STMT ||
    k == CST_R_ALLOCATE_STMT ||
    k == CST_R_BIND_STMT ||
    k == CST_R_BINDING_STMT ||
    k == CST_R_SATISFY_VERIFY_STMT ||
    k == CST_R_TRANSITION_STMT ||
    isConnUsage
  ) {
    let srcC: i32 = findDeepField(arenaPtr, nodeId, CST_F_SOURCE, 0);
    let tgtC: i32 = findDeepField(arenaPtr, nodeId, CST_F_TARGET, 0);
    let grdC: i32 = findDeepField(arenaPtr, nodeId, CST_F_GUARD, 0);
    let srcId: i32 = internQNameNode(tbl, arenaPtr, srcC);
    let tgtId: i32 = internQNameNode(tbl, arenaPtr, tgtC);
    let rKind: i32 = REL_CONNECTS;
    if (k == CST_R_ALLOCATE_STMT) {
      rKind = REL_ALLOCATES;
    } else if (k == CST_R_TRANSITION_STMT) {
      rKind = REL_TRANSITIONS;
    } else if (k == CST_R_SATISFY_VERIFY_STMT) {
      rKind = REL_SATISFIES;
      if (kwNode >= 0) {
        let kwn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, kwNode));
        if (sliceEqLit(a.srcPtr, kwn.start, kwn.end, "verify" as ptr<u8>, 6)) rKind = REL_VERIFIES;
      }
    } else if (isConnUsage && kwNode >= 0) {
      let kwn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, kwNode));
      if (sliceEqLit(a.srcPtr, kwn.start, kwn.end, "allocation" as ptr<u8>, 10)) rKind = REL_ALLOCATES;
    }
    addRel(tbl, arenaPtr, parentId, rKind, nodeId, srcId, tgtId, grdC, 0, n.start, n.end);
    let bodyParent: i32 = parentId;
    if (k == CST_R_SATISFY_VERIFY_STMT && hasBlockBodyChild(arenaPtr, nodeId, 0)) {
      bodyParent = addSym(tbl, arenaPtr, nodeId, -1, -1, -1, parentId, SYM_USAGE, -1, 0, n.start, n.end);
    }
    recurseSymbolBodies(tbl, arenaPtr, nodeId, bodyParent, resourceId, 0, nextInExpr);
    return;
  }

  if (
    k == CST_R_PACKAGE_DECL ||
    k == CST_R_DEF_DECL ||
    k == CST_R_USAGE_DECL ||
    k == CST_R_BARE_FEATURE ||
    k == CST_R_END_REF_STMT ||
    k == CST_R_ACTION_NODE_STMT ||
    k == CST_R_FLOW_STMT ||
    k == CST_R_CONNECTOR_STMT ||
    k == CST_R_DEPENDENCY_STMT ||
    k == CST_R_ALIAS_STMT ||
    k == CST_R_FIRST_STMT ||
    k == CST_R_SUCCESSION_STMT ||
    k == CST_R_CONSTRAINT_ASSERT_STMT ||
    k == CST_R_DELEGATE_STMT
  ) {
    let kwEndMin: i32 = -1;
    let multMinStart: i32 = -1;
    if (k == CST_R_USAGE_DECL && kwNode >= 0) {
      let kwn2: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, kwNode));
      kwEndMin = kwn2.end;
      if (hasKindBefore(arenaPtr, nodeId, CST_R_BARE_NAME_PAIR, kwn2.start, 0)) {
        multMinStart = kwn2.end;
      }
    }
    let nameC: i32 = findDeepFieldAfter(arenaPtr, nodeId, CST_F_NAME, kwEndMin, 0);
    let shortC: i32 = findDeepFieldAfter(arenaPtr, nodeId, CST_F_SHORT_NAME, kwEndMin, 0);
    let nameId: i32 = internCstText(tbl, arenaPtr, nameC);
    let shortId: i32 = internCstText(tbl, arenaPtr, shortC);
    let valC: i32 = findDeepField(arenaPtr, nodeId, CST_F_VALUE, 0);

    let kwId: i32 = -1;
    if (kwNode >= 0) {
      kwId = internCstText(tbl, arenaPtr, kwNode);
    } else if (k == CST_R_FIRST_STMT) {
      kwId = stringInternerIntern(tbl.internerPtr, "first" as usize, 5);
    } else if (k == CST_R_SUCCESSION_STMT) {
      kwId = stringInternerIntern(tbl.internerPtr, "succession" as usize, 10);
    } else if (k == CST_R_DEPENDENCY_STMT) {
      kwId = stringInternerIntern(tbl.internerPtr, "dependency" as usize, 10);
    } else if (k == CST_R_ACTION_NODE_STMT) {
      kwId = stringInternerIntern(tbl.internerPtr, "action" as usize, 6);
    }

    // Anonymous `succession <src> then <tgt>;` and `binding <src> = <tgt>;` usages
    if (k == CST_R_USAGE_DECL && kwNode >= 0 && nameId >= 0) {
      let kwn3: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, kwNode));
      if (sliceEqLit(a.srcPtr, kwn3.start, kwn3.end, "succession" as ptr<u8>, 10)) {
        if (
          !hasRelPartAfter(arenaPtr, nodeId, kwn3.end, 0) &&
          hasClauseKw(arenaPtr, nodeId, "then" as ptr<u8>, 4, 0) &&
          !hasClauseKw(arenaPtr, nodeId, "first" as ptr<u8>, 5, 0)
        ) {
          nameId = -1;
        }
      } else if (sliceEqLit(a.srcPtr, kwn3.start, kwn3.end, "binding" as ptr<u8>, 7) && valC >= 0) {
        if (!hasRelPartAfter(arenaPtr, nodeId, kwn3.end, 0) && !hasClauseKw(arenaPtr, nodeId, "of" as ptr<u8>, 2, 0)) {
          nameId = -1;
        }
      }
    }

    let flags: i32 = collectPrefixFlags(a.srcPtr, arenaPtr, nodeId, 0);
    if (
      tbl.pendingDocFlags != 0 &&
      tbl.pendingDocParentId == parentId &&
      (k == CST_R_BARE_FEATURE || k == CST_R_USAGE_DECL || k == CST_R_END_REF_STMT)
    ) {
      flags = flags | tbl.pendingDocFlags;
      tbl.pendingDocFlags = 0;
      tbl.pendingDocParentId = -1;
    } else if (tbl.pendingDocParentId == parentId) {
      tbl.pendingDocFlags = 0;
      tbl.pendingDocParentId = -1;
    }

    let symKind: i32 = SYM_USAGE;
    if (k == CST_R_PACKAGE_DECL) symKind = SYM_PACKAGE;
    else if (k == CST_R_DEF_DECL) symKind = SYM_DEF;
    else if (k == CST_R_ALIAS_STMT) symKind = SYM_ALIAS;

    let qNameId: i32 = buildQName(tbl, parentId, nameId);
    let sid: i32 = addSym(tbl, arenaPtr, nodeId, nextInExpr ? -1 : nameId, nextInExpr ? -1 : qNameId, shortId, parentId, symKind, kwId, flags, n.start, n.end);
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tbl as usize, sid));
    if (nextInExpr) {
      se.nameId = nameId;
      se.qNameId = qNameId;
    }

    if (valC >= 0) se.valCstId = valC;

    processRelAndMultSpecs(tbl, arenaPtr, sid, nameId, se, nodeId, multMinStart, 0);
    recurseSymbolBodies(tbl, arenaPtr, nodeId, sid, resourceId, 0, nextInExpr);

    let nPtr: usize = sysmlStrPtr(tbl as usize, nameId);
    let nLen: i32 = sysmlStrLen(tbl as usize, nameId);
    let qPtr: usize = sysmlStrPtr(tbl as usize, qNameId);
    let qLen: i32 = sysmlStrLen(tbl as usize, qNameId);
    let wsId: i32 = tbl.nextWsSymId;
    tbl.nextWsSymId += 1;
    wsUpsertSymbol(
      tbl.wsPtr,
      wsId,
      parentId >= 0 ? parentId + 1 : 0,
      WS_DOMAIN_SYSML,
      resourceId,
      symKind,
      n.start,
      n.end,
      nPtr != 0 ? nPtr : ("<anon>" as usize),
      nLen > 0 ? nLen : 6,
      qPtr != 0 ? qPtr : ("<anon>" as usize),
      qLen > 0 ? qLen : 6,
      flags,
      QUERY_DUR_LOW
    );
    return;
  }

  let c: i32 = n.firstChild;
  while (c >= 0) {
    indexNodeEx(tbl, arenaPtr, c, parentId, resourceId, nextInExpr);
    c = changetype<CstNode>(cstNodePtr(arenaPtr, c)).nextSibling;
  }
}

export fn sysmlLookupByName(tp: usize, nameId: i32): i32 {
  if (tp == 0 || nameId < 0) return -1;
  return hashMapU64Get(changetype<SysmlTable>(tp).byNameMap, nameId as u64, -1) as i32;
}

export fn sysmlLookupByQName(tp: usize, qNameId: i32): i32 {
  if (tp == 0 || qNameId < 0) return -1;
  return hashMapU64Get(changetype<SysmlTable>(tp).byQNameMap, qNameId as u64, -1) as i32;
}

export fn sysmlLookupChild(tp: usize, parentSymId: i32, nameId: i32): i32 {
  if (tp == 0 || nameId < 0) return -1;
  return hashMapU64Get(changetype<SysmlTable>(tp).byParentNameMap, pairKey(parentSymId + 1, nameId), -1) as i32;
}

@unsafe
function isDescendantOf(tp: usize, symId: i32, ancestorId: i32, maxDepth: i32): bool {
  let cur: i32 = symId;
  let d: i32 = 0;
  while (cur >= 0 && d < maxDepth) {
    let p: i32 = changetype<SysmlSymEntry>(sysmlSymPtr(tp, cur)).parentId;
    if (p == ancestorId) return true;
    cur = p;
    d += 1;
  }
  return false;
}

@unsafe
function lookupInImportedPkg(tp: usize, pkgSym: i32, nameId: i32, impFlags: i32, depth: i32): i32 {
  if (pkgSym < 0 || depth > 2) return -1;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let impHit: i32 = hashMapU64Get(tbl.byParentNameMap, pairKey(pkgSym + 1, nameId), -1) as i32;
  if (impHit >= 0) return impHit;

  // Follow public re-exports (`public import ...`) inside imported namespace
  let headIdx: i32 = pkgSym + 1;
  let ri: i32 = (headIdx >= 0 && headIdx < tbl.impHeadCap) ? tbl.impHead[headIdx] : -1;
  while (ri >= 0) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.kind == REL_IMPORT && r.ownerSymId == pkgSym && r.tgtNameId >= 0 && (r.isConjugated & IMP_PUBLIC) != 0) {
      let reFlags: i32 = r.isConjugated;
      if ((reFlags & (IMP_WILDCARD | IMP_RECURSIVE)) == 0) {
        let rp: usize = sysmlStrPtr(tp, r.tgtNameId);
        let rl: i32 = sysmlStrLen(tp, r.tgtNameId);
        let ls: i32 = 0;
        for (let k: i32 = 0; k + 1 < rl; k += 1) {
          if ((load<u8>(rp + (k as usize)) as i32) == 58 && (load<u8>(rp + ((k + 1) as usize)) as i32) == 58) ls = k + 2;
        }
        let segLen: i32 = rl - ls;
        if (segLen == sysmlStrLen(tp, nameId) && stdSliceEq(rp + (ls as usize), segLen, sysmlStrPtr(tp, nameId), segLen)) {
          let ex: i32 = sysmlLookupByQName(tp, r.tgtNameId);
          if (ex < 0) ex = sysmlLookupByName(tp, r.tgtNameId);
          if (ex >= 0) return ex;
        }
      } else {
        let subPkg: i32 = sysmlLookupByQName(tp, r.tgtNameId);
        if (subPkg < 0) subPkg = sysmlLookupByName(tp, r.tgtNameId);
        if (subPkg >= 0 && subPkg != pkgSym) {
          let hit2: i32 = lookupInImportedPkg(tp, subPkg, nameId, reFlags, depth + 1);
          if (hit2 >= 0) return hit2;
        }
      }
    }
    ri = tbl.impNext[ri];
  }

  // Recursive import (`import Pkg::**;`)
  if ((impFlags & IMP_RECURSIVE) != 0) {
    for (let si: i32 = 0; si < tbl.symCount; si += 1) {
      let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, si));
      if (se.nameId == nameId && isDescendantOf(tp, si, pkgSym, 6)) {
        return si;
      }
    }
  }
  return -1;
}

@unsafe
function lookupInScopeImportsOnly(tp: usize, cur: i32, nameId: i32): i32 {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let headIdx: i32 = cur + 1;
  let ri: i32 = (headIdx >= 0 && headIdx < tbl.impHeadCap) ? tbl.impHead[headIdx] : -1;
  while (ri >= 0) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.kind == REL_IMPORT && r.ownerSymId == cur && r.tgtNameId >= 0) {
      let fl: i32 = r.isConjugated;
      if ((fl & (IMP_WILDCARD | IMP_RECURSIVE)) == 0 && fl != 0) {
        let rp: usize = sysmlStrPtr(tp, r.tgtNameId);
        let rl: i32 = sysmlStrLen(tp, r.tgtNameId);
        let ls: i32 = 0;
        for (let k: i32 = 0; k + 1 < rl; k += 1) {
          if ((load<u8>(rp + (k as usize)) as i32) == 58 && (load<u8>(rp + ((k + 1) as usize)) as i32) == 58) ls = k + 2;
        }
        let segLen: i32 = rl - ls;
        if (segLen == sysmlStrLen(tp, nameId) && stdSliceEq(rp + (ls as usize), segLen, sysmlStrPtr(tp, nameId), segLen)) {
          let ex: i32 = sysmlLookupByQName(tp, r.tgtNameId);
          if (ex < 0) ex = sysmlLookupByName(tp, r.tgtNameId);
          if (ex >= 0) return ex;
        }
      } else {
        let pkgSym: i32 = sysmlLookupByQName(tp, r.tgtNameId);
        if (pkgSym < 0) pkgSym = sysmlLookupByName(tp, r.tgtNameId);
        if (pkgSym >= 0) {
          let impHit: i32 = lookupInImportedPkg(tp, pkgSym, nameId, fl, 0);
          if (impHit >= 0) return impHit;
        }
      }
    }
    ri = tbl.impNext[ri];
  }
  return -1;
}

export fn sysmlLookupInScope(tp: usize, scopeId: i32, nameId: i32): i32 {
  if (tp == 0 || nameId < 0) return -1;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let cur: i32 = scopeId;
  while (cur >= -1) {
    let hit: i32 = hashMapU64Get(tbl.byParentNameMap, pairKey(cur + 1, nameId), -1) as i32;
    if (hit >= 0) return hit;
    let impHit: i32 = lookupInScopeImportsOnly(tp, cur, nameId);
    if (impHit >= 0) return impHit;
    if (cur < 0) break;
    cur = changetype<SysmlSymEntry>(sysmlSymPtr(tp, cur)).parentId;
  }
  return sysmlLookupByQName(tp, nameId);
}

@unsafe
function hasColonColon(tp: usize, strId: i32): bool {
  let qp: usize = sysmlStrPtr(tp, strId);
  let ql: i32 = sysmlStrLen(tp, strId);
  for (let i: i32 = 0; i + 1 < ql; i += 1) {
    if ((load<u8>(qp + (i as usize)) as i32) == 58 && (load<u8>(qp + ((i + 1) as usize)) as i32) == 58) return true;
  }
  return false;
}

@unsafe
function resolveQualifiedInScope(tp: usize, scopeId: i32, qNameId: i32): i32 {
  if (tp == 0 || qNameId < 0) return -1;
  let qp: usize = sysmlStrPtr(tp, qNameId);
  let ql: i32 = sysmlStrLen(tp, qNameId);
  let segStart: i32 = 0;
  let cur: i32 = -1;
  let segIdx: i32 = 0;
  let i: i32 = 0;
  while (i <= ql) {
    let isSep: bool = i == ql || (i + 1 < ql && (load<u8>(qp + (i as usize)) as i32) == 58 && (load<u8>(qp + ((i + 1) as usize)) as i32) == 58);
    if (!isSep) {
      i += 1;
      continue;
    }
    let sl: i32 = i - segStart;
    if (sl > 0) {
      let segId: i32 = sysmlIntern(tp, qp + (segStart as usize), sl);
      if (segIdx == 0) {
        cur = sysmlLookupInScope(tp, scopeId, segId);
        if (cur < 0) cur = sysmlLookupByName(tp, segId);
      } else {
        let nxt: i32 = lookupInImportedPkg(tp, cur, segId, IMP_WILDCARD, 0);
        if (nxt < 0 && cur >= 0) {
          let ce: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, cur));
          if (ce.typeNameId >= 0) {
            let tSym: i32 = sysmlResolveName(tp, ce.parentId, ce.typeNameId);
            if (tSym >= 0 && tSym != cur) {
              nxt = lookupInImportedPkg(tp, tSym, segId, IMP_WILDCARD, 0);
            }
          }
        }
        cur = nxt;
      }
      if (cur < 0) return -1;
      segIdx += 1;
    }
    if (i == ql) break;
    segStart = i + 2;
    i += 2;
  }
  return cur;
}

// Resolve a specialization/redefinition target without shadowing by `ownerId` itself
export fn sysmlResolveSuperTarget(tp: usize, ownerId: i32, parentId: i32, tgtNameId: i32): i32 {
  if (tp == 0 || tgtNameId < 0) return -1;
  if (hasColonColon(tp, tgtNameId)) {
    let qHit: i32 = sysmlLookupByQName(tp, tgtNameId);
    if (qHit >= 0) return qHit;
    let rHit: i32 = resolveQualifiedInScope(tp, parentId, tgtNameId);
    if (rHit >= 0) return rHit;
    return -1;
  }
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let hit: i32 = sysmlLookupInScope(tp, parentId, tgtNameId);
  if (hit >= 0 && hit != ownerId) return hit;
  if (hit == ownerId) {
    let impSame: i32 = lookupInScopeImportsOnly(tp, parentId, tgtNameId);
    if (impSame >= 0 && impSame != ownerId) return impSame;
    let cur: i32 = parentId >= 0 ? changetype<SysmlSymEntry>(sysmlSymPtr(tp, parentId)).parentId : -2;
    while (cur >= -1) {
      let h2: i32 = hashMapU64Get(tbl.byParentNameMap, pairKey(cur + 1, tgtNameId), -1) as i32;
      if (h2 >= 0 && h2 != ownerId) return h2;
      let imp2: i32 = lookupInScopeImportsOnly(tp, cur, tgtNameId);
      if (imp2 >= 0 && imp2 != ownerId) return imp2;
      if (cur < 0) break;
      cur = changetype<SysmlSymEntry>(sysmlSymPtr(tp, cur)).parentId;
    }
    return ownerId;
  }
    let gHit: i32 = sysmlLookupByName(tp, tgtNameId);
  return gHit != ownerId ? gHit : -1;
}

// Resolve a qualified or simple name (falling back to leaf segment lookup for imported packages)
export fn sysmlResolveName(tp: usize, scopeId: i32, qNameId: i32): i32 {
  if (tp == 0 || qNameId < 0) return -1;
  let direct: i32 = sysmlLookupByQName(tp, qNameId);
  if (direct >= 0) return direct;
  let inScope: i32 = sysmlLookupInScope(tp, scopeId, qNameId);
  if (inScope >= 0) return inScope;

  if (hasColonColon(tp, qNameId)) {
    let qInScope: i32 = resolveQualifiedInScope(tp, scopeId, qNameId);
    if (qInScope >= 0) return qInScope;
  }

  // Strip `::` prefix and look up leaf name
  let qp: usize = sysmlStrPtr(tp, qNameId);
  let ql: i32 = sysmlStrLen(tp, qNameId);
  let lastSep: i32 = -1;
  for (let i: i32 = 0; i + 1 < ql; i += 1) {
    if ((load<u8>(qp + (i as usize)) as i32) == 58 && (load<u8>(qp + ((i + 1) as usize)) as i32) == 58) {
      lastSep = i + 2;
    }
  }
  if (lastSep > 0 && lastSep < ql) {
    let leafId: i32 = sysmlIntern(tp, qp + (lastSep as usize), ql - lastSep);
    return sysmlLookupByName(tp, leafId);
  }
  return sysmlLookupByName(tp, qNameId);
}

@unsafe
function canReachTaxAdj(
  t: TaxonomyIndex,
  adjHead: ptr<i32>,
  adjNext: ptr<i32>,
  vis: ptr<i32>,
  q: ptr<i32>,
  stamp: i32,
  srcId: i32,
  dstId: i32
): bool {
  if (srcId < 0 || dstId < 0 || srcId >= t.maxClasses || dstId >= t.maxClasses) return false;
  if (srcId == dstId) return true;
  if (adjHead[srcId] < 0) return false;
  let ch: ptr<i32> = t.edgeChildren as ptr<i32>;
  let head: i32 = 0;
  let tail: i32 = 0;
  q[tail] = srcId;
  tail += 1;
  vis[srcId] = stamp;
  while (head < tail) {
    let cur: i32 = q[head];
    head += 1;
    let ei: i32 = adjHead[cur];
    while (ei >= 0) {
      let nxt: i32 = ch[ei];
      if (nxt == dstId) return true;
      if (nxt >= 0 && nxt < t.maxClasses && vis[nxt] != stamp) {
        vis[nxt] = stamp;
        q[tail] = nxt;
        tail += 1;
      }
      ei = adjNext[ei];
    }
  }
  return false;
}

@unsafe
function buildTaxonomyAndOntology(tp: usize): void {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let maxC: i32 = tbl.symCount > 64 ? tbl.symCount + 16 : 64;
  tbl.taxPtr = taxNew(maxC);
  let t: TaxonomyIndex = changetype<TaxonomyIndex>(tbl.taxPtr);

  let adjHead: ptr<i32> = stdAlloc(maxC * 4) as ptr<i32>;
  let vis: ptr<i32> = stdAlloc(maxC * 4) as ptr<i32>;
  let q: ptr<i32> = stdAlloc(maxC * 4) as ptr<i32>;
  for (let i: i32 = 0; i < maxC; i += 1) {
    adjHead[i] = -1;
    vis[i] = 0;
  }
  let adjCap: i32 = tbl.relCount > 64 ? tbl.relCount + 16 : 64;
  let adjNext: ptr<i32> = stdAlloc(adjCap * 4) as ptr<i32>;
  let stamp: i32 = 0;
  let ontoOps: i32 = 0;
  let useOnto: bool = tbl.symCount <= 4096;

  for (let i: i32 = 0; i < tbl.relCount; i += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, i));
    if (r.kind != REL_SPECIALIZES && r.kind != REL_REDEFINES && r.kind != REL_TYPED_BY && r.kind != REL_DISJOINT) continue;
    let ownerId: i32 = r.ownerSymId;
    if (ownerId < 0) continue;
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, ownerId));
    let tgtSym: i32 =
      r.kind == REL_SPECIALIZES
        ? sysmlResolveSuperTarget(tp, ownerId, se.parentId, r.tgtNameId)
        : sysmlResolveName(tp, se.parentId, r.tgtNameId);

    if (r.kind == REL_DISJOINT) {
      if (useOnto && se.nameId >= 0 && r.tgtNameId >= 0) {
        let aO: i32 = ontoIntern(tbl.ontoPtr, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
        let bO: i32 = ontoIntern(tbl.ontoPtr, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
        ontoAddDisjoint(tbl.ontoPtr, aO, bO);
        ontoOps += 1;
      }
      continue;
    }

    if (tgtSym < 0) continue;

    if (r.kind == REL_SPECIALIZES) {
      stamp += 1;
      let edgeIdx: i32 = t.edgeCount;
      let tgtKind: i32 = changetype<SysmlSymEntry>(sysmlSymPtr(tp, tgtSym)).kind;
      if (tgtSym == ownerId) {
        recordCycle(tbl, ownerId);
      } else if (canReachTaxAdj(t, adjHead, adjNext, vis, q, stamp, ownerId, tgtSym) || !taxAddSubtype(tbl.taxPtr, tgtSym, ownerId)) {
        if (!(se.kind == SYM_USAGE && tgtKind == SYM_USAGE)) {
          recordCycle(tbl, ownerId);
        }
      } else {
        if (tbl.specCount >= tbl.specCap) {
          let newSC: i32 = tbl.specCap * 2;
          let nn: ptr<i32> = stdAlloc(newSC * 4) as ptr<i32>;
          let nt: ptr<i32> = stdAlloc(newSC * 4) as ptr<i32>;
          for (let k: i32 = 0; k < tbl.specCount; k += 1) {
            nn[k] = tbl.specNext[k];
            nt[k] = tbl.specTgt[k];
          }
          tbl.specNext = nn;
          tbl.specTgt = nt;
          tbl.specCap = newSC;
        }
        let sIdx: i32 = tbl.specCount;
        tbl.specCount += 1;
        tbl.specTgt[sIdx] = tgtSym;
        tbl.specNext[sIdx] = tbl.specHead[ownerId];
        tbl.specHead[ownerId] = sIdx;

        if (t.edgeCount > edgeIdx) {
          if (edgeIdx >= adjCap) {
            let newCap: i32 = adjCap * 2;
            let nn: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
            for (let k: i32 = 0; k < adjCap; k += 1) nn[k] = adjNext[k];
            adjNext = nn;
            adjCap = newCap;
          }
          adjNext[edgeIdx] = adjHead[tgtSym];
          adjHead[tgtSym] = edgeIdx;

          if (useOnto) {
            let subO: i32 = ontoIntern(tbl.ontoPtr, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
            let supO: i32 = ontoIntern(tbl.ontoPtr, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
            ontoAddSubClass(tbl.ontoPtr, subO, supO);
            ontoAddSubsets(tbl.ontoPtr, subO, supO);
            ontoOps += 1;
          }
        }
      }
    } else if (r.kind == REL_REDEFINES) {
      if (useOnto) {
        let subO: i32 = ontoIntern(tbl.ontoPtr, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
        let supO: i32 = ontoIntern(tbl.ontoPtr, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
        ontoAddRedefines(tbl.ontoPtr, subO, supO, 0, 0);
        ontoOps += 1;
      }
    }
  }
  taxComputeIntervals(tbl.taxPtr);
  if (useOnto && ontoOps > 0) ontoClassify(tbl.ontoPtr);
}

export fn sysmlIndexArenaInto(tp: usize, arenaPtr: usize, resourceId: i32): void {
  if (tp == 0 || arenaPtr == 0) return;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  if (tbl.arenaPtr == 0) tbl.arenaPtr = arenaPtr;
  tbl.curArenaPtr = arenaPtr;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let rootId: i32 = (arenaPtr == sysmlGlrLastArena() && sysmlGlrLastRoot() >= 0) ? sysmlGlrLastRoot() : 0;
  if (rootId == 0 && a.nodeCount > 0) {
    for (let i: i32 = a.nodeCount - 1; i >= 0; i -= 1) {
      if (changetype<CstNode>(cstNodePtr(arenaPtr, i)).kind == CST_R_PROGRAM) {
        rootId = i;
        break;
      }
    }
  }
  wsRegisterDocument(tbl.wsPtr, resourceId, a.srcPtr, a.srcLen, arenaPtr, rootId);
  wsBeginResourceUpdate(tbl.wsPtr, resourceId);
  indexNode(tbl, arenaPtr, rootId, -1, resourceId);
  wsFinishResourceUpdate(tbl.wsPtr, resourceId);
}

export fn sysmlFinalizeTable(tp: usize): void {
  if (tp == 0) return;
  buildTaxonomyAndOntology(tp);
}

export fn sysmlIndexProgram(arenaPtr: usize, resourceId: i32): usize {
  let nodeHint: i32 = arenaPtr != 0 ? changetype<CstArena>(arenaPtr).nodeCount : 4096;
  let tp: usize = sysmlTableNewSized(arenaPtr, nodeHint);
  sysmlIndexArenaInto(tp, arenaPtr, resourceId);
  sysmlFinalizeTable(tp);
  return tp;
}

@unsafe
function impliedSuperSym(tp: usize, symId: i32): i32 {
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  if (se.elemKwId < 0) return -1;
  let kp: usize = sysmlStrPtr(tp, se.elemKwId);
  let kl: i32 = sysmlStrLen(tp, se.elemKwId);
  let qn: ptr<u8> = 0 as ptr<u8>;
  let ql: i32 = 0;
  if (stdSliceEq(kp, kl, "part" as usize, 4)) { qn = "Parts::Part" as ptr<u8>; ql = 11; }
  else if (stdSliceEq(kp, kl, "item" as usize, 4)) { qn = "Items::Item" as ptr<u8>; ql = 11; }
  else if (stdSliceEq(kp, kl, "port" as usize, 4)) { qn = "Ports::Port" as ptr<u8>; ql = 11; }
  else if (stdSliceEq(kp, kl, "action" as usize, 6)) { qn = "Actions::Action" as ptr<u8>; ql = 15; }
  else if (stdSliceEq(kp, kl, "state" as usize, 5)) { qn = "States::StateAction" as ptr<u8>; ql = 19; }
  else if (stdSliceEq(kp, kl, "requirement" as usize, 11)) { qn = "Requirements::RequirementCheck" as ptr<u8>; ql = 30; }
  else if (stdSliceEq(kp, kl, "constraint" as usize, 10) || stdSliceEq(kp, kl, "predicate" as usize, 9)) { qn = "Constraints::ConstraintCheck" as ptr<u8>; ql = 27; }
  else if (stdSliceEq(kp, kl, "calc" as usize, 4)) { qn = "Calculations::Calculation" as ptr<u8>; ql = 25; }
  else if (stdSliceEq(kp, kl, "connection" as usize, 10)) { qn = "Connections::Connection" as ptr<u8>; ql = 23; }
  else if (stdSliceEq(kp, kl, "interface" as usize, 9)) { qn = "Interfaces::Interface" as ptr<u8>; ql = 21; }
  else if (stdSliceEq(kp, kl, "allocation" as usize, 10)) { qn = "Allocations::Allocation" as ptr<u8>; ql = 23; }
  else if (stdSliceEq(kp, kl, "attribute" as usize, 9) || stdSliceEq(kp, kl, "datatype" as usize, 8) || stdSliceEq(kp, kl, "enum" as usize, 4)) { qn = "Base::DataValue" as ptr<u8>; ql = 15; }
  else if (stdSliceEq(kp, kl, "occurrence" as usize, 10) || stdSliceEq(kp, kl, "class" as usize, 5) || stdSliceEq(kp, kl, "struct" as usize, 6) || stdSliceEq(kp, kl, "assoc" as usize, 5)) { qn = "Occurrences::Occurrence" as ptr<u8>; ql = 23; }
  else if (stdSliceEq(kp, kl, "behavior" as usize, 8) || stdSliceEq(kp, kl, "interaction" as usize, 11)) { qn = "Performances::Performance" as ptr<u8>; ql = 25; }
  else if (stdSliceEq(kp, kl, "function" as usize, 8)) { qn = "Performances::Evaluation" as ptr<u8>; ql = 24; }
  else if (stdSliceEq(kp, kl, "metadata" as usize, 8) || stdSliceEq(kp, kl, "metaclass" as usize, 9)) { qn = "Metaobjects::Metaobject" as ptr<u8>; ql = 23; }
  else if (stdSliceEq(kp, kl, "view" as usize, 4)) { qn = "Views::View" as ptr<u8>; ql = 11; }
  else if (stdSliceEq(kp, kl, "viewpoint" as usize, 9)) { qn = "Views::ViewpointCheck" as ptr<u8>; ql = 21; }
  else if (stdSliceEq(kp, kl, "rendering" as usize, 9)) { qn = "Views::Rendering" as ptr<u8>; ql = 16; }
  else if (stdSliceEq(kp, kl, "case" as usize, 4)) { qn = "Cases::Case" as ptr<u8>; ql = 11; }
  else if (stdSliceEq(kp, kl, "analysis" as usize, 8)) { qn = "AnalysisCases::AnalysisCase" as ptr<u8>; ql = 27; }
  else if (stdSliceEq(kp, kl, "verification" as usize, 12)) { qn = "VerificationCases::VerificationCase" as ptr<u8>; ql = 35; }
  if ((qn as usize) == 0) return -1;
  let qId: i32 = sysmlIntern(tp, qn as usize, ql);
  let res: i32 = sysmlLookupByQName(tp, qId);
  if (res >= 0) return res;
  // Fallback for standalone files where `ConstraintCheck` or `Performance` isn't matched by `Constraints::...`
  if (stdSliceEq(kp, kl, "predicate" as usize, 9)) {
    return sysmlLookupByQName(tp, sysmlIntern(tp, "Performances::BooleanEvaluation" as usize, 31));
  }
  return -1;
}

@unsafe
export fn sysmlIsSubtype(tp: usize, childSymId: i32, parentSymId: i32): bool {
  if (tp == 0 || childSymId < 0 || parentSymId < 0) return false;
  if (childSymId == parentSymId) return true;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  if (taxIsSubtype(tbl.taxPtr, childSymId, parentSymId)) return true;

  // `Base::Anything` is the universal top classifier in KerML/SysML v2
  let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, parentSymId));
  if (pe.qNameId >= 0) {
    let qp: usize = sysmlStrPtr(tp, pe.qNameId);
    let ql: i32 = sysmlStrLen(tp, pe.qNameId);
    if (stdSliceEq(qp, ql, "Base::Anything" as usize, 14)) return true;
  }

  // Multiple-inheritance & implied-supertype bounded BFS over `specHead`
  let q: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let head: i32 = 0;
  let tail: i32 = 0;
  q[tail] = childSymId;
  tail += 1;
  while (head < tail) {
    let cur: i32 = q[head];
    head += 1;
    let ei: i32 = (cur >= 0 && cur < tbl.impHeadCap) ? tbl.specHead[cur] : -1;
    while (ei >= 0) {
      let sup: i32 = tbl.specTgt[ei];
      if (sup == parentSymId) return true;
      if (sup >= 0 && tail < 64) {
        let seen: bool = false;
        for (let k: i32 = 0; k < tail; k += 1) {
          if (q[k] == sup) { seen = true; break; }
        }
        if (!seen) {
          q[tail] = sup;
          tail += 1;
        }
      }
      ei = tbl.specNext[ei];
    }
    let impSup: i32 = impliedSuperSym(tp, cur);
    if (impSup == parentSymId) return true;
    if (impSup >= 0 && tail < 64) {
      let seen2: bool = false;
      for (let k: i32 = 0; k < tail; k += 1) {
        if (q[k] == impSup) { seen2 = true; break; }
      }
      if (!seen2) {
        q[tail] = impSup;
        tail += 1;
      }
    }
  }
  return false;
}
