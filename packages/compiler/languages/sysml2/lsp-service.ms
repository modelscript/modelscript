// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 / KerML Language Server Diagnostics, Hover, Go-to-Definition, Completions, & Diagram JSON.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import {
  diagBufCode,
  diagBufCount,
  diagBufEnd,
  diagBufMsgLen,
  diagBufMsgPtr,
  diagBufNew,
  diagBufStart,
  StdBuf as Buf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr,
} from "../../std/text/buf";
import { truncF64 } from "../../std/math/elementary";
import { VerifyLevel } from "../../std/formal/verify-pipeline";
import { UnitSpec } from "../../std/units/units";
import { CstArena } from "../../dsl/linear-cst";
import { sysmlGlrParseArena } from "./glr-tables";
import {
  REL_ALLOCATES,
  REL_CONNECTS,
  REL_REDEFINES,
  REL_SATISFIES,
  REL_SPECIALIZES,
  REL_TRANSITIONS,
  REL_TYPED_BY,
  REL_VERIFIES,
  REL_IMPORT,
  SYF_ABSTRACT,
  SYF_READONLY,
  SYM_ALIAS,
  SYM_DEF,
  SYM_PACKAGE,
  SYM_USAGE,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlFinalizeTable,
  sysmlIndexArenaInto,
  sysmlIndexProgram,
  sysmlIntern,
  sysmlRelArena,
  sysmlRelPtr,
  sysmlResolveName,
  sysmlResolveSuperTarget,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
  sysmlTableNewSized,
} from "./indexer";
import {
  sysmlCollectMembers,
  sysmlImpliedSupertypeName,
  sysmlInferUnitSpec,
  sysmlQueryResolve,
  sysmlResolveFeatureChain,
} from "./queries";
import { SE_BOOL, SE_NUM, SE_STR, SysmlExprNode, sysmlExprArenaNew, sysmlExprPtr, sysmlLowerCstExpr } from "./expr-ir";
import { SysmlEvalVal, sysmlEvalAttr, sysmlEvalFormatUnit } from "./evaluator";
import { sysmlRunStaticLints } from "./lints";
import { sysmlRunExtendedLints } from "./lints-extended";
import { sysmlVerifyContracts } from "./verify/contracts";
import { sysmlVerifyActivities, sysmlVerifyDecisionTables, sysmlVerifyStateMachines } from "./verify/behavior";
import { sysmlFormatSource } from "./formatter";

// Module-level cached document session keyed by 64-bit FNV-1a hash + length + byte-equality
let lastSrcHash: i64 = 0;
let lastSrcLen: i32 = -1;
let lastArenaPtr: ptr<CstArena> = 0 as ptr<CstArena>;
let lastTp: ptr<SysmlTable> = 0 as ptr<SysmlTable>;

@inline
function fnv1a64(p: usize, len: i32): i64 {
  let h: u64 = 14695981039346656037 as u64;
  let prime: u64 = 1099511628211 as u64;
  for (let i: i32 = 0; i < len; i += 1) {
    h = h ^ (load<u8>(p + (i as usize)) as u64);
    h = h * prime;
  }
  return h as i64;
}

@unsafe
export fn sysmlLspSessionMatches(srcPtr: usize, srcLen: i32): i32 {
  if (srcPtr == 0 || srcLen <= 0 || lastSrcLen != srcLen || (lastArenaPtr as usize) == 0 || (lastTp as usize) == 0) {
    return 0;
  }
  let h: i64 = fnv1a64(srcPtr, srcLen);
  if (h != lastSrcHash) return 0;
  let cachedSrc: usize = changetype<CstArena>(lastArenaPtr as usize).srcPtr;
  if (cachedSrc == 0 || !stdSliceEq(cachedSrc, srcLen, srcPtr, srcLen)) return 0;
  return 1;
}

@unsafe
export fn sysmlLspResetCache(): void {
  lastSrcHash = 0;
  lastSrcLen = -1;
  lastArenaPtr = 0 as ptr<CstArena>;
  lastTp = 0 as ptr<SysmlTable>;
}

@unsafe
export fn sysmlLspWarmSession(srcPtr: usize, srcLen: i32): void {
  getOrParseSession(srcPtr, srcLen);
}

@unsafe
function getOrParseSession(srcPtr: usize, srcLen: i32): usize {
  if (srcPtr == 0 || srcLen <= 0) return 0;
  let h: i64 = fnv1a64(srcPtr, srcLen);
  if (lastSrcLen == srcLen && lastSrcHash == h && (lastArenaPtr as usize) != 0 && (lastTp as usize) != 0) {
    let cachedSrc: usize = changetype<CstArena>(lastArenaPtr as usize).srcPtr;
    if (cachedSrc != 0 && stdSliceEq(cachedSrc, srcLen, srcPtr, srcLen)) {
      return lastTp as usize;
    }
  }
  let ownedSrc: usize = stdAlloc(srcLen + 1);
  for (let i: i32 = 0; i < srcLen; i += 1) {
    store<u8>(ownedSrc + (i as usize), load<u8>(srcPtr + (i as usize)));
  }
  store<u8>(ownedSrc + (srcLen as usize), 0 as u8);
  let arenaPtr: usize = sysmlGlrParseArena(ownedSrc, srcLen);
  let tp: usize = sysmlIndexProgram(arenaPtr, 1);
  lastSrcHash = h;
  lastSrcLen = srcLen;
  lastArenaPtr = arenaPtr as ptr<CstArena>;
  lastTp = tp as ptr<SysmlTable>;
  return tp;
}

function emitJsonStr(b: usize, p: usize, len: i32): void {
  stdBufByte(b, 34);
  if (p != 0 && len > 0) {
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c == 34 || c == 92) { stdBufByte(b, 92); stdBufByte(b, c); }
      else if (c == 10) { stdBufByte(b, 92); stdBufByte(b, 110); }
      else if (c >= 32) { stdBufByte(b, c); }
    }
  }
  stdBufByte(b, 34);
}

function emitJsonKey(b: usize, key: ptr<u8>): void {
  stdBufByte(b, 34);
  stdBufStr(b, key);
  stdBufByte(b, 34);
  stdBufByte(b, 58);
}

// Run unified lint + fast formal checks and return JSON diagnostics array
export fn sysmlLspDiagnostics(srcPtr: usize, srcLen: i32): usize {
  let tp: usize = getOrParseSession(srcPtr, srcLen);
  if (tp == 0) {
    let emptyOut: usize = stdBufNew(8);
    stdBufStr(emptyOut, "[]" as ptr<u8>);
    return emptyOut;
  }
  let diagBufPtr: usize = diagBufNew(0, 512);

  sysmlRunStaticLints(tp, diagBufPtr);
  sysmlRunExtendedLints(tp, diagBufPtr);
  sysmlVerifyContracts(tp, diagBufPtr, VerifyLevel.Fast);
  sysmlVerifyStateMachines(tp, diagBufPtr);
  sysmlVerifyActivities(tp, diagBufPtr);
  sysmlVerifyDecisionTables(tp, diagBufPtr);

  let out: usize = stdBufNew(1024);
  stdBufByte(out, 91);
  let n: i32 = diagBufCount(diagBufPtr);
  for (let i: i32 = 0; i < n; i += 1) {
    if (i > 0) stdBufByte(out, 44);
    let code: i32 = diagBufCode(diagBufPtr, i);
    let sev: i32 = (code == 1003 || code == 1004 || code == 1005 || code == 4003 || code == 4006 || code == 4007 || code == 4008 || code == 4009)
      ? 3
      : ((code == 2001 || code == 4010 || code == 4011 || code == 5004 || code == 5012 || code == 5013 || code == 5015) ? 2 : 1);
    stdBufByte(out, 123);
    emitJsonKey(out, "code" as ptr<u8>);
    stdBufI32(out, code);
    stdBufByte(out, 44);
    emitJsonKey(out, "severity" as ptr<u8>);
    stdBufI32(out, sev);
    stdBufByte(out, 44);
    emitJsonKey(out, "start" as ptr<u8>);
    stdBufI32(out, diagBufStart(diagBufPtr, i));
    stdBufByte(out, 44);
    emitJsonKey(out, "end" as ptr<u8>);
    stdBufI32(out, diagBufEnd(diagBufPtr, i));
    stdBufByte(out, 44);
    emitJsonKey(out, "message" as ptr<u8>);
    emitJsonStr(out, diagBufMsgPtr(diagBufPtr, i), diagBufMsgLen(diagBufPtr, i));
    stdBufByte(out, 125);
  }
  stdBufByte(out, 93);
  return out;
}

function findSymbolAtOffset(tp: usize, offset: i32): i32 {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let best: i32 = -1;
  let bestSpan: i32 = 2147483647;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (offset >= se.startByte && offset <= se.endByte) {
      let sp: i32 = se.endByte - se.startByte;
      if (sp <= bestSpan) {
        bestSpan = sp;
        best = i;
      }
    }
  }
  return best;
}

// Markdown hover for symbol at byte offset (includes FQN, type, specialization, multiplicity, & doc /* ... */)
export fn sysmlLspHover(srcPtr: usize, srcLen: i32, offset: i32): usize {
  let out: usize = stdBufNew(256);
  let tp: usize = getOrParseSession(srcPtr, srcLen);
  if (tp == 0) return out;
  let sid: i32 = findSymbolAtOffset(tp, offset);
  if (sid < 0) return out;
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, sid));
  let ca: CstArena = changetype<CstArena>(changetype<SysmlTable>(tp).arenaPtr);

  stdBufStr(out, "**" as ptr<u8>);
  if (se.elemKwId >= 0) stdBufSlice(out, sysmlStrPtr(tp, se.elemKwId), sysmlStrLen(tp, se.elemKwId));
  else if (se.kind == SYM_PACKAGE) stdBufStr(out, "package" as ptr<u8>);
  else stdBufStr(out, "element" as ptr<u8>);
  if (se.kind == SYM_DEF) stdBufStr(out, " def" as ptr<u8>);
  stdBufStr(out, "** `" as ptr<u8>);
  if (se.qNameId >= 0) stdBufSlice(out, sysmlStrPtr(tp, se.qNameId), sysmlStrLen(tp, se.qNameId));
  else if (se.nameId >= 0) stdBufSlice(out, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
  stdBufStr(out, "`" as ptr<u8>);

  if (se.typeNameId >= 0) {
    stdBufStr(out, " : `" as ptr<u8>);
    stdBufSlice(out, sysmlStrPtr(tp, se.typeNameId), sysmlStrLen(tp, se.typeNameId));
    stdBufStr(out, "`" as ptr<u8>);
  }
  if (se.superNameId >= 0) {
    stdBufStr(out, " :> `" as ptr<u8>);
    stdBufSlice(out, sysmlStrPtr(tp, se.superNameId), sysmlStrLen(tp, se.superNameId));
    stdBufStr(out, "`" as ptr<u8>);
  }
  let impLenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let impPtr: usize = sysmlImpliedSupertypeName(tp, sid, impLenBox);
  if (impPtr != 0 && impLenBox[0] > 0) {
    stdBufStr(out, " *(implies `" as ptr<u8>);
    stdBufSlice(out, impPtr, impLenBox[0]);
    stdBufStr(out, "`)*" as ptr<u8>);
  }
  let uPtr: usize = sysmlInferUnitSpec(tp, sid);
  if (uPtr != 0) {
    let us: UnitSpec = changetype<UnitSpec>(uPtr);
    if (us.namePtr != 0 && us.nameLen > 0) {
      stdBufStr(out, " `[" as ptr<u8>);
      stdBufSlice(out, us.namePtr, us.nameLen);
      stdBufStr(out, "]`" as ptr<u8>);
    } else {
      stdBufStr(out, " `[m^" as ptr<u8>);
      stdBufI32(out, us.m);
      stdBufStr(out, " kg^" as ptr<u8>);
      stdBufI32(out, us.kg);
      stdBufStr(out, " s^" as ptr<u8>);
      stdBufI32(out, us.s);
      stdBufStr(out, "]`" as ptr<u8>);
    }
  }
  if (se.docStart >= 0 && se.docEnd > se.docStart) {
    stdBufByte(out, 10);
    stdBufByte(out, 10);
    stdBufSlice(out, ca.srcPtr + (se.docStart as usize), se.docEnd - se.docStart);
  }
  return out;
}

// Go-to-definition byte offset (resolves typed-by or specialized target from symbol at `offset`)
export fn sysmlLspDefinitionOffset(srcPtr: usize, srcLen: i32, offset: i32): i32 {
  let tp: usize = getOrParseSession(srcPtr, srcLen);
  if (tp == 0) return -1;
  let sid: i32 = findSymbolAtOffset(tp, offset);
  if (sid < 0) return -1;
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, sid));
  let tgtNameId: i32 = se.typeNameId >= 0 ? se.typeNameId : se.superNameId;
  if (tgtNameId < 0) return se.startByte;
  let targetSym: i32 = sysmlQueryResolve(tp, se.parentId, tgtNameId);
  if (targetSym < 0) return -1;
  return changetype<SysmlSymEntry>(sysmlSymPtr(tp, targetSym)).startByte;
}

// Extract BDD/IBD/STM nodes & edges JSON for visual diagram panels
export fn sysmlLspExtractDiagramJson(srcPtr: usize, srcLen: i32): usize {
  let tp: usize = getOrParseSession(srcPtr, srcLen);
  if (tp == 0) {
    let emptyOut: usize = stdBufNew(32);
    stdBufByte(emptyOut, 123);
    emitJsonKey(emptyOut, "nodes" as ptr<u8>);
    stdBufStr(emptyOut, "[]," as ptr<u8>);
    emitJsonKey(emptyOut, "edges" as ptr<u8>);
    stdBufStr(emptyOut, "[]" as ptr<u8>);
    stdBufByte(emptyOut, 125);
    return emptyOut;
  }
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let out: usize = stdBufNew(1024);
  stdBufByte(out, 123);
  emitJsonKey(out, "nodes" as ptr<u8>);
  stdBufByte(out, 91);
  let firstN: bool = true;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.nameId < 0) continue;
    if (!firstN) stdBufByte(out, 44);
    firstN = false;
    stdBufByte(out, 123);
    emitJsonKey(out, "id" as ptr<u8>);
    stdBufI32(out, se.symId);
    stdBufByte(out, 44);
    emitJsonKey(out, "parentId" as ptr<u8>);
    stdBufI32(out, se.parentId);
    stdBufByte(out, 44);
    emitJsonKey(out, "kind" as ptr<u8>);
    if (se.elemKwId >= 0) emitJsonStr(out, sysmlStrPtr(tp, se.elemKwId), sysmlStrLen(tp, se.elemKwId));
    else emitJsonStr(out, "element" as usize, 7);
    stdBufByte(out, 44);
    emitJsonKey(out, "name" as ptr<u8>);
    emitJsonStr(out, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
    stdBufByte(out, 125);
  }
  stdBufByte(out, 93);
  stdBufByte(out, 44);
  emitJsonKey(out, "edges" as ptr<u8>);
  stdBufByte(out, 91);
  let firstE: bool = true;
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.kind != REL_CONNECTS && r.kind != REL_TRANSITIONS) continue;
    if (!firstE) stdBufByte(out, 44);
    firstE = false;
    stdBufByte(out, 123);
    emitJsonKey(out, "kind" as ptr<u8>);
    stdBufI32(out, r.kind);
    stdBufByte(out, 44);
    emitJsonKey(out, "source" as ptr<u8>);
    if (r.srcNameId >= 0) emitJsonStr(out, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId));
    else stdBufStr(out, "null" as ptr<u8>);
    stdBufByte(out, 44);
    emitJsonKey(out, "target" as ptr<u8>);
    if (r.tgtNameId >= 0) emitJsonStr(out, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
    else stdBufStr(out, "null" as ptr<u8>);
    stdBufByte(out, 125);
  }
  stdBufByte(out, 93);
  stdBufByte(out, 125);
  return out;
}

@unsafe
function buildLineStarts(srcPtr: usize, srcLen: i32, outLineCount: ptr<i32>): ptr<i32> {
  let cap: i32 = 128;
  let arr: ptr<i32> = stdAlloc(cap * 4) as ptr<i32>;
  let cnt: i32 = 0;
  arr[cnt] = 0;
  cnt += 1;
  for (let i: i32 = 0; i < srcLen; i += 1) {
    if ((load<u8>(srcPtr + (i as usize)) as i32) == 10) {
      if (cnt >= cap) {
        let nc: i32 = cap * 2;
        let nb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
        memory.copy(nb as usize, arr as usize, cnt * 4);
        arr = nb;
        cap = nc;
      }
      arr[cnt] = i + 1;
      cnt += 1;
    }
  }
  outLineCount[0] = cnt;
  return arr;
}

@unsafe
function lineForByteOffset(lineStarts: ptr<i32>, lineCount: i32, byteOff: i32): i32 {
  if (lineCount <= 1 || byteOff <= 0) return 0;
  let lo: i32 = 0;
  let hi: i32 = lineCount - 1;
  while (lo < hi) {
    let mid: i32 = lo + ((hi - lo + 1) >> 1);
    if (lineStarts[mid] <= byteOff) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Compute JSON array of code lenses for definitions & requirements:
// [{"line":..., "title":"N usages / M satisfies", "symId":...}]
@unsafe
export fn sysmlLspCodeLenses(srcPtr: usize, srcLen: i32): usize {
  let out: usize = stdBufNew(1024);
  if (srcPtr == 0 || srcLen <= 0) {
    stdBufStr(out, "[]" as ptr<u8>);
    return out;
  }

  let tp: usize = getOrParseSession(srcPtr, srcLen);
  if (tp == 0) {
    stdBufStr(out, "[]" as ptr<u8>);
    return out;
  }
  let tbl: SysmlTable = changetype<SysmlTable>(tp);

  if (tbl.symCount <= 0) {
    stdBufStr(out, "[]" as ptr<u8>);
    return out;
  }

  let lineCountBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let lineStarts: ptr<i32> = buildLineStarts(srcPtr, srcLen, lineCountBox);
  let lineCount: i32 = lineCountBox[0];

  let usageCounts: ptr<i32> = stdAlloc(tbl.symCount * 4) as ptr<i32>;
  let satisfyCounts: ptr<i32> = stdAlloc(tbl.symCount * 4) as ptr<i32>;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    usageCounts[i] = 0;
    satisfyCounts[i] = 0;
  }

  for (let u: i32 = 0; u < tbl.symCount; u += 1) {
    let ue: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, u));
    let tSym: i32 = ue.typeNameId >= 0 ? sysmlQueryResolve(tp, ue.parentId, ue.typeNameId) : -1;
    if (tSym >= 0 && tSym < tbl.symCount && tSym != u) {
      usageCounts[tSym] = usageCounts[tSym] + 1;
    }
    let sSym: i32 = ue.superNameId >= 0 ? sysmlQueryResolve(tp, ue.parentId, ue.superNameId) : -1;
    if (sSym >= 0 && sSym < tbl.symCount && sSym != u && sSym != tSym) {
      usageCounts[sSym] = usageCounts[sSym] + 1;
    }
  }

  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.kind != REL_SATISFIES) continue;
    let reqSym: i32 = r.srcNameId >= 0 ? sysmlQueryResolve(tp, r.ownerSymId, r.srcNameId) : -1;
    let tgtSym: i32 = r.tgtNameId >= 0 ? sysmlQueryResolve(tp, r.ownerSymId, r.tgtNameId) : -1;
    if (reqSym >= 0 && reqSym < tbl.symCount) {
      satisfyCounts[reqSym] = satisfyCounts[reqSym] + 1;
    }
    if (tgtSym >= 0 && tgtSym < tbl.symCount && tgtSym != reqSym) {
      satisfyCounts[tgtSym] = satisfyCounts[tgtSym] + 1;
    }
    if (r.ownerSymId >= 0 && r.ownerSymId < tbl.symCount && r.ownerSymId != reqSym && r.ownerSymId != tgtSym) {
      satisfyCounts[r.ownerSymId] = satisfyCounts[r.ownerSymId] + 1;
    }
  }

  stdBufByte(out, 91);
  let first: bool = true;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    let isReqUsage: bool =
      se.kind == SYM_USAGE &&
      se.elemKwId >= 0 &&
      stdSliceEq(sysmlStrPtr(tp, se.elemKwId), sysmlStrLen(tp, se.elemKwId), "requirement" as usize, 11);
    if (se.kind != SYM_DEF && !isReqUsage) continue;

    let line: i32 = lineForByteOffset(lineStarts, lineCount, se.startByte);
    if (!first) stdBufByte(out, 44);
    first = false;

    stdBufByte(out, 123);
    emitJsonKey(out, "line" as ptr<u8>);
    stdBufI32(out, line);
    stdBufByte(out, 44);
    emitJsonKey(out, "title" as ptr<u8>);
    stdBufByte(out, 34);
    stdBufI32(out, usageCounts[i]);
    stdBufStr(out, " usages / " as ptr<u8>);
    stdBufI32(out, satisfyCounts[i]);
    stdBufStr(out, " satisfies" as ptr<u8>);
    stdBufByte(out, 34);
    stdBufByte(out, 44);
    emitJsonKey(out, "symId" as ptr<u8>);
    stdBufI32(out, se.symId);
    stdBufByte(out, 125);
  }
  stdBufByte(out, 93);
  return out;
}

// Format SysML v2 / KerML source text with default 2-space indentation
export fn sysmlLspFormat(srcPtr: usize, srcLen: i32): usize {
  return sysmlFormatSource(srcPtr, srcLen, 2);
}

function isIdentChar(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95;
}

function isIdentStartChar(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

@unsafe
function startsWithInsensitive(candPtr: usize, candLen: i32, pfxPtr: usize, pfxLen: i32): bool {
  if (pfxLen <= 0) return true;
  if (candLen < pfxLen) return false;
  for (let i: i32 = 0; i < pfxLen; i += 1) {
    let a: i32 = load<u8>(candPtr + (i as usize)) as i32;
    let b: i32 = load<u8>(pfxPtr + (i as usize)) as i32;
    if (a >= 65 && a <= 90) a += 32;
    if (b >= 65 && b <= 90) b += 32;
    if (a != b) return false;
  }
  return true;
}

@unsafe
function emitCompItem(out: usize, firstBox: ptr<i32>, labelPtr: usize, labelLen: i32, kindPtr: ptr<u8>, detailPtr: usize, detailLen: i32): void {
  if (labelPtr == 0 || labelLen <= 0) return;
  if (firstBox[0] == 0) stdBufByte(out, 44);
  firstBox[0] = 0;
  stdBufByte(out, 123);
  emitJsonKey(out, "label" as ptr<u8>);
  emitJsonStr(out, labelPtr, labelLen);
  stdBufByte(out, 44);
  emitJsonKey(out, "kind" as ptr<u8>);
  stdBufByte(out, 34);
  stdBufStr(out, kindPtr);
  stdBufByte(out, 34);
  if (detailPtr != 0 && detailLen > 0) {
    stdBufByte(out, 44);
    emitJsonKey(out, "detail" as ptr<u8>);
    emitJsonStr(out, detailPtr, detailLen);
  }
  stdBufByte(out, 125);
}

// Context-aware LSP completions: feature-chain `.`, typing `:`, specialization `:>`, & keyword/scope completion
@unsafe
export fn sysmlLspCompletions(srcPtr: usize, srcLen: i32, offset: i32): usize {
  let out: usize = stdBufNew(1024);
  if (srcPtr == 0 || srcLen <= 0) {
    stdBufStr(out, "[]" as ptr<u8>);
    return out;
  }
  let pos: i32 = offset < 0 ? 0 : (offset > srcLen ? srcLen : offset);
  let pfxStart: i32 = pos;
  while (pfxStart > 0 && isIdentChar(load<u8>(srcPtr + ((pfxStart - 1) as usize)) as i32)) {
    pfxStart -= 1;
  }
  let pfxPtr: usize = srcPtr + (pfxStart as usize);
  let pfxLen: i32 = pos - pfxStart;

  // Skip whitespace before partial prefix to inspect trigger token
  let trigPos: i32 = pfxStart;
  while (trigPos > 0) {
    let ch: i32 = load<u8>(srcPtr + ((trigPos - 1) as usize)) as i32;
    if (ch != 32 && ch != 9 && ch != 10 && ch != 13) break;
    trigPos -= 1;
  }
  let trigChar: i32 = trigPos > 0 ? (load<u8>(srcPtr + ((trigPos - 1) as usize)) as i32) : 0;

  // Prepare tolerance copy for incomplete buffer (`a.b.` / `part e :` / unclosed `{`)
  let balance: i32 = 0;
  for (let i: i32 = 0; i < srcLen; i += 1) {
    let bc: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (bc == 123) balance += 1;
    else if (bc == 125 && balance > 0) balance -= 1;
  }
  let parsePtr: usize = srcPtr;
  let parseLen: i32 = srcLen;
  if (trigChar == 46 || trigChar == 58 || trigChar == 62 || balance > 0) {
    let extra: i32 = (balance > 0 ? balance : 0) + 4;
    let pb: usize = stdAlloc(srcLen + extra);
    memory.copy(pb, srcPtr, srcLen);
    if ((trigChar == 46 || trigChar == 58 || trigChar == 62) && trigPos > 0) {
      let cut: i32 = trigPos - 1;
      if (trigChar == 62 && cut > 0 && (load<u8>(srcPtr + ((cut - 1) as usize)) as i32) == 58) cut -= 1;
      if ((trigChar == 58 || trigChar == 62) && cut > 0 && (load<u8>(srcPtr + ((cut - 1) as usize)) as i32) == 58) cut -= 1;
      store<u8>(pb + (cut as usize), 59 as u8); // ';'
      for (let j: i32 = cut + 1; j < pos; j += 1) {
        store<u8>(pb + (j as usize), 32 as u8);
      }
    }
    let wOff: i32 = srcLen;
    if (balance > 0) {
      store<u8>(pb + (wOff as usize), 59 as u8);
      wOff += 1;
      for (let b: i32 = 0; b < balance; b += 1) {
        store<u8>(pb + (wOff as usize), 125 as u8);
        wOff += 1;
      }
    }
    parsePtr = pb;
    parseLen = wOff;
  }

  let tp: usize = parsePtr == srcPtr
    ? getOrParseSession(srcPtr, srcLen)
    : sysmlIndexProgram(sysmlGlrParseArena(parsePtr, parseLen), 1);
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let scopeSym: i32 = findSymbolAtOffset(tp, pos);
  if (scopeSym < 0 && tbl.symCount > 0) {
    for (let i: i32 = tbl.symCount - 1; i >= 0; i -= 1) {
      let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
      if (se.startByte <= pos && (se.kind == SYM_PACKAGE || se.kind == SYM_DEF)) {
        scopeSym = i;
        break;
      }
    }
  }

  stdBufByte(out, 91);
  let firstBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  firstBox[0] = 1;

  // 1. Dot completion: `a.b.<cursor>`
  if (trigChar == 46 && trigPos > 1) {
    let chainEnd: i32 = trigPos - 1;
    let chainStart: i32 = chainEnd;
    while (chainStart > 0) {
      let cc: i32 = load<u8>(srcPtr + ((chainStart - 1) as usize)) as i32;
      if (!isIdentChar(cc) && cc != 46 && cc != 58) break;
      chainStart -= 1;
    }
    if (chainEnd > chainStart) {
      let ownerSym: i32 = sysmlResolveFeatureChain(tp, scopeSym, srcPtr + (chainStart as usize), chainEnd - chainStart);
      if (ownerSym >= 0) {
        let memBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
        let mCnt: i32 = sysmlCollectMembers(tp, ownerSym, memBuf, 64);
        for (let i: i32 = 0; i < mCnt; i += 1) {
          let me: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, memBuf[i]));
          if (me.nameId < 0) continue;
          let mp: usize = sysmlStrPtr(tp, me.nameId);
          let ml: i32 = sysmlStrLen(tp, me.nameId);
          if (!startsWithInsensitive(mp, ml, pfxPtr, pfxLen)) continue;
          let dp: usize = me.typeNameId >= 0 ? sysmlStrPtr(tp, me.typeNameId) : 0;
          let dl: i32 = me.typeNameId >= 0 ? sysmlStrLen(tp, me.typeNameId) : 0;
          emitCompItem(out, firstBox, mp, ml, (me.kind == SYM_DEF ? "type" : "field") as ptr<u8>, dp, dl);
        }
      }
    }
    stdBufByte(out, 93);
    return out;
  }

  // 2. Typing / specialization / scope qualifier: `:`, `:>`, `:>>`, `::`
  if (trigChar == 58 || trigChar == 62) {
    let emitted: i32 = 0;
    for (let i: i32 = 0; i < tbl.symCount && emitted < 64; i += 1) {
      let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
      if (se.nameId < 0) continue;
      if (se.kind != SYM_DEF && se.kind != SYM_PACKAGE && se.kind != SYM_USAGE) continue;
      let np: usize = sysmlStrPtr(tp, se.nameId);
      let nl: i32 = sysmlStrLen(tp, se.nameId);
      if (!startsWithInsensitive(np, nl, pfxPtr, pfxLen)) continue;
      let dp: usize = se.qNameId >= 0 ? sysmlStrPtr(tp, se.qNameId) : 0;
      let dl: i32 = se.qNameId >= 0 ? sysmlStrLen(tp, se.qNameId) : 0;
      emitCompItem(out, firstBox, np, nl, (se.kind == SYM_DEF ? "type" : (se.kind == SYM_PACKAGE ? "module" : "field")) as ptr<u8>, dp, dl);
      emitted += 1;
    }
    stdBufByte(out, 93);
    return out;
  }

  // 3. Keywords + visible symbols in scope
  if (startsWithInsensitive("package" as usize, 7, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "package" as usize, 7, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("part" as usize, 4, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "part" as usize, 4, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("part def" as usize, 8, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "part def" as usize, 8, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("port" as usize, 4, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "port" as usize, 4, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("port def" as usize, 8, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "port def" as usize, 8, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("attribute" as usize, 9, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "attribute" as usize, 9, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("action" as usize, 6, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "action" as usize, 6, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("state" as usize, 5, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "state" as usize, 5, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("requirement" as usize, 11, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "requirement" as usize, 11, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("constraint" as usize, 10, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "constraint" as usize, 10, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("calc" as usize, 4, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "calc" as usize, 4, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("import" as usize, 6, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "import" as usize, 6, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("connection" as usize, 10, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "connection" as usize, 10, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("satisfy" as usize, 7, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "satisfy" as usize, 7, "keyword" as ptr<u8>, 0, 0);
  if (startsWithInsensitive("verify" as usize, 6, pfxPtr, pfxLen)) emitCompItem(out, firstBox, "verify" as usize, 6, "keyword" as ptr<u8>, 0, 0);

  let symEmit: i32 = 0;
  for (let i: i32 = 0; i < tbl.symCount && symEmit < 48; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.nameId < 0) continue;
    let np: usize = sysmlStrPtr(tp, se.nameId);
    let nl: i32 = sysmlStrLen(tp, se.nameId);
    if (!startsWithInsensitive(np, nl, pfxPtr, pfxLen)) continue;
    let dp: usize = se.qNameId >= 0 ? sysmlStrPtr(tp, se.qNameId) : 0;
    let dl: i32 = se.qNameId >= 0 ? sysmlStrLen(tp, se.qNameId) : 0;
    emitCompItem(out, firstBox, np, nl, (se.kind == SYM_DEF ? "type" : (se.kind == SYM_PACKAGE ? "module" : "variable")) as ptr<u8>, dp, dl);
    symEmit += 1;
  }
  stdBufByte(out, 93);
  return out;
}

@unsafe
function findWordInRange(srcPtr: usize, srcLen: i32, rStart: i32, rEnd: i32, minOff: i32, wordPtr: usize, wordLen: i32): i32 {
  if (srcPtr == 0 || wordPtr == 0 || wordLen <= 0) return -1;
  let lo: i32 = rStart > minOff ? rStart : minOff;
  let hi: i32 = rEnd < srcLen ? rEnd : srcLen;
  let i: i32 = lo;
  while (i + wordLen <= hi) {
    let prevOk: bool = i == 0 || !isIdentChar(load<u8>(srcPtr + ((i - 1) as usize)) as i32);
    if (prevOk) {
      let nextIdx: i32 = i + wordLen;
      let nextOk: bool = nextIdx >= srcLen || !isIdentChar(load<u8>(srcPtr + (nextIdx as usize)) as i32);
      if (nextOk && stdSliceEq(srcPtr + (i as usize), wordLen, wordPtr, wordLen)) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

@unsafe
function nameLastSegment(tp: usize, nameId: i32, outLenBox: ptr<i32>): usize {
  let p: usize = sysmlStrPtr(tp, nameId);
  let len: i32 = sysmlStrLen(tp, nameId);
  let ls: i32 = 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c == 46) ls = i + 1;
    else if (c == 58 && i + 1 < len && (load<u8>(p + ((i + 1) as usize)) as i32) == 58) {
      ls = i + 2;
      i += 1;
    }
  }
  outLenBox[0] = len - ls;
  return p + (ls as usize);
}

@unsafe
function addUniqueRefSpan(starts: ptr<i32>, ends: ptr<i32>, isDecl: ptr<i32>, cntPtr: ptr<i32>, maxOut: i32, s: i32, e: i32, declFlag: i32): void {
  if (s < 0 || e <= s || cntPtr[0] >= maxOut) return;
  for (let i: i32 = 0; i < cntPtr[0]; i += 1) {
    if (starts[i] == s && ends[i] == e) return;
  }
  let idx: i32 = cntPtr[0];
  starts[idx] = s;
  ends[idx] = e;
  isDecl[idx] = declFlag;
  cntPtr[0] = idx + 1;
}

@unsafe
function collectSymbolRefSpans(
  tp: usize,
  srcPtr: usize,
  srcLen: i32,
  offset: i32,
  starts: ptr<i32>,
  ends: ptr<i32>,
  isDecl: ptr<i32>,
  maxOut: i32
): i32 {
  if (tp == 0 || srcPtr == 0 || srcLen <= 0) return 0;
  let pos: i32 = offset < 0 ? 0 : (offset >= srcLen ? srcLen - 1 : offset);
  let ws: i32 = pos;
  let we: i32 = pos;
  if (isIdentChar(load<u8>(srcPtr + (pos as usize)) as i32)) {
    while (ws > 0 && isIdentChar(load<u8>(srcPtr + ((ws - 1) as usize)) as i32)) ws -= 1;
    while (we < srcLen && isIdentChar(load<u8>(srcPtr + (we as usize)) as i32)) we += 1;
  } else if (pos > 0 && isIdentChar(load<u8>(srcPtr + ((pos - 1) as usize)) as i32)) {
    ws = pos - 1;
    we = pos;
    while (ws > 0 && isIdentChar(load<u8>(srcPtr + ((ws - 1) as usize)) as i32)) ws -= 1;
  } else {
    return 0;
  }
  if (we <= ws) return 0;

  let wId: i32 = sysmlIntern(tp, srcPtr + (ws as usize), we - ws);
  let enclSym: i32 = findSymbolAtOffset(tp, pos);
  let targetSym: i32 = -1;
  if (enclSym >= 0) {
    let es: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, enclSym));
    if (es.nameId == wId) {
      let declMin: i32 = es.startByte + (es.elemKwId >= 0 ? sysmlStrLen(tp, es.elemKwId) : 0);
      let dOff: i32 = findWordInRange(srcPtr, srcLen, es.startByte, es.endByte, declMin, sysmlStrPtr(tp, es.nameId), sysmlStrLen(tp, es.nameId));
      if (dOff == ws) targetSym = enclSym;
    }
  }
  if (targetSym < 0) {
    let scopeId: i32 = enclSym >= 0 ? changetype<SysmlSymEntry>(sysmlSymPtr(tp, enclSym)).parentId : -1;
    if (enclSym >= 0) {
      let hitEncl: i32 = sysmlQueryResolve(tp, enclSym, wId);
      if (hitEncl >= 0) targetSym = hitEncl;
    }
    if (targetSym < 0) targetSym = sysmlQueryResolve(tp, scopeId, wId);
  }
  if (targetSym < 0) return 0;

  let ts: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, targetSym));
  if (ts.nameId < 0) return 0;
  let tPtr: usize = sysmlStrPtr(tp, ts.nameId);
  let tLen: i32 = sysmlStrLen(tp, ts.nameId);

  let cntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  cntBox[0] = 0;

  // Declaration occurrence
  let dMin: i32 = ts.startByte + (ts.elemKwId >= 0 ? sysmlStrLen(tp, ts.elemKwId) : 0);
  let declPos: i32 = findWordInRange(srcPtr, srcLen, ts.startByte, ts.endByte, dMin, tPtr, tLen);
  if (declPos < 0) declPos = findWordInRange(srcPtr, srcLen, ts.startByte, ts.endByte, ts.startByte, tPtr, tLen);
  if (declPos >= 0) addUniqueRefSpan(starts, ends, isDecl, cntBox, maxOut, declPos, declPos + tLen, 1);

  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let segLenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  // Type / specialization references on symbol declarations
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    let searchMin: i32 = se.nameId >= 0 ? (se.startByte + sysmlStrLen(tp, se.nameId) + 1) : se.startByte;
    if (se.typeNameId >= 0 && sysmlQueryResolve(tp, se.parentId, se.typeNameId) == targetSym) {
      let sp: usize = nameLastSegment(tp, se.typeNameId, segLenBox);
      if (stdSliceEq(sp, segLenBox[0], tPtr, tLen)) {
        let off: i32 = findWordInRange(srcPtr, srcLen, se.startByte, se.endByte, searchMin, tPtr, tLen);
        if (off >= 0) addUniqueRefSpan(starts, ends, isDecl, cntBox, maxOut, off, off + tLen, 0);
      }
    }
    if (se.superNameId >= 0 && sysmlQueryResolve(tp, se.parentId, se.superNameId) == targetSym) {
      let sp2: usize = nameLastSegment(tp, se.superNameId, segLenBox);
      if (stdSliceEq(sp2, segLenBox[0], tPtr, tLen)) {
        let off2: i32 = findWordInRange(srcPtr, srcLen, se.startByte, se.endByte, searchMin, tPtr, tLen);
        if (off2 >= 0) addUniqueRefSpan(starts, ends, isDecl, cntBox, maxOut, off2, off2 + tLen, 0);
      }
    }
  }

  // Relationship references (`REL_SPECIALIZES`, `REL_REDEFINES`, `REL_CONNECTS`, `REL_SATISFIES`, etc.)
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (
      r.kind != REL_SPECIALIZES &&
      r.kind != REL_REDEFINES &&
      r.kind != REL_TYPED_BY &&
      r.kind != REL_CONNECTS &&
      r.kind != REL_ALLOCATES &&
      r.kind != REL_SATISFIES &&
      r.kind != REL_TRANSITIONS
    ) {
      continue;
    }
    let scopeR: i32 = r.ownerSymId;
    if (r.srcNameId >= 0) {
      let rs: i32 = sysmlResolveFeatureChain(tp, scopeR, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId));
      if (rs == targetSym) {
        let o1: i32 = findWordInRange(srcPtr, srcLen, r.startByte, r.endByte, r.startByte, tPtr, tLen);
        if (o1 >= 0) addUniqueRefSpan(starts, ends, isDecl, cntBox, maxOut, o1, o1 + tLen, 0);
      }
    }
    if (r.tgtNameId >= 0) {
      let rt: i32 = sysmlResolveFeatureChain(tp, scopeR, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
      if (rt == targetSym) {
        let o2: i32 = findWordInRange(srcPtr, srcLen, r.startByte, r.endByte, r.startByte, tPtr, tLen);
        if (o2 >= 0) addUniqueRefSpan(starts, ends, isDecl, cntBox, maxOut, o2, o2 + tLen, 0);
      }
    }
  }
  return cntBox[0];
}

// Find all declaration + reference spans of symbol at `offset`: [{"start":..,"end":..,"line":..,"kind":"decl|ref"}]
@unsafe
export fn sysmlLspReferences(srcPtr: usize, srcLen: i32, offset: i32): usize {
  let out: usize = stdBufNew(512);
  if (srcPtr == 0 || srcLen <= 0) {
    stdBufStr(out, "[]" as ptr<u8>);
    return out;
  }
  let tp: usize = getOrParseSession(srcPtr, srcLen);
  if (tp == 0) {
    stdBufStr(out, "[]" as ptr<u8>);
    return out;
  }

  let starts: ptr<i32> = stdAlloc(128 * 4) as ptr<i32>;
  let ends: ptr<i32> = stdAlloc(128 * 4) as ptr<i32>;
  let isDecl: ptr<i32> = stdAlloc(128 * 4) as ptr<i32>;
  let cnt: i32 = collectSymbolRefSpans(tp, srcPtr, srcLen, offset, starts, ends, isDecl, 128);
  if (cnt <= 0) {
    stdBufStr(out, "[]" as ptr<u8>);
    return out;
  }

  let lineCountBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let lineStarts: ptr<i32> = buildLineStarts(srcPtr, srcLen, lineCountBox);
  let lineCount: i32 = lineCountBox[0];

  stdBufByte(out, 91);
  for (let i: i32 = 0; i < cnt; i += 1) {
    if (i > 0) stdBufByte(out, 44);
    stdBufByte(out, 123);
    emitJsonKey(out, "start" as ptr<u8>);
    stdBufI32(out, starts[i]);
    stdBufByte(out, 44);
    emitJsonKey(out, "end" as ptr<u8>);
    stdBufI32(out, ends[i]);
    stdBufByte(out, 44);
    emitJsonKey(out, "line" as ptr<u8>);
    stdBufI32(out, lineForByteOffset(lineStarts, lineCount, starts[i]));
    stdBufByte(out, 44);
    emitJsonKey(out, "kind" as ptr<u8>);
    emitJsonStr(out, (isDecl[i] != 0 ? "decl" : "ref") as usize, isDecl[i] != 0 ? 4 : 3);
    stdBufByte(out, 125);
  }
  stdBufByte(out, 93);
  return out;
}

// Compute rename text edits [{"start":..,"end":..,"newText":"..."}] for symbol at `offset`
@unsafe
export fn sysmlLspRename(srcPtr: usize, srcLen: i32, offset: i32, newNamePtr: usize, newNameLen: i32): usize {
  let out: usize = stdBufNew(512);
  if (srcPtr == 0 || srcLen <= 0 || newNamePtr == 0 || newNameLen <= 0) {
    stdBufStr(out, "[]" as ptr<u8>);
    return out;
  }
  if (!isIdentStartChar(load<u8>(newNamePtr) as i32)) {
    stdBufStr(out, "[]" as ptr<u8>);
    return out;
  }
  for (let k: i32 = 1; k < newNameLen; k += 1) {
    if (!isIdentChar(load<u8>(newNamePtr + (k as usize)) as i32)) {
      stdBufStr(out, "[]" as ptr<u8>);
      return out;
    }
  }

  let tp: usize = getOrParseSession(srcPtr, srcLen);
  if (tp == 0) {
    stdBufStr(out, "[]" as ptr<u8>);
    return out;
  }

  let starts: ptr<i32> = stdAlloc(128 * 4) as ptr<i32>;
  let ends: ptr<i32> = stdAlloc(128 * 4) as ptr<i32>;
  let isDecl: ptr<i32> = stdAlloc(128 * 4) as ptr<i32>;
  let cnt: i32 = collectSymbolRefSpans(tp, srcPtr, srcLen, offset, starts, ends, isDecl, 128);
  if (cnt <= 0) {
    stdBufStr(out, "[]" as ptr<u8>);
    return out;
  }

  stdBufByte(out, 91);
  for (let i: i32 = 0; i < cnt; i += 1) {
    if (i > 0) stdBufByte(out, 44);
    stdBufByte(out, 123);
    emitJsonKey(out, "start" as ptr<u8>);
    stdBufI32(out, starts[i]);
    stdBufByte(out, 44);
    emitJsonKey(out, "end" as ptr<u8>);
    stdBufI32(out, ends[i]);
    stdBufByte(out, 44);
    emitJsonKey(out, "newText" as ptr<u8>);
    emitJsonStr(out, newNamePtr, newNameLen);
    stdBufByte(out, 125);
  }
  stdBufByte(out, 93);
  return out;
}

@unsafe
function emitHintF64(b: usize, val: f64): void {
  if (val != val || val > 1e15 || val < -1e15) {
    stdBufStr(b, "0" as ptr<u8>);
    return;
  }
  if (val == 0.0) {
    stdBufByte(b, 48);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(b, 45);
    v = -v;
  }
  let intPart: i64 = v as i64;
  let frac: f64 = v - (intPart as f64);
  if (frac < 0.0 && intPart > 0) {
    intPart -= 1;
    frac = v - (intPart as f64);
  }
  let fracPart: i32 = (frac * 1000000.0 + 0.5) as i32;
  if (fracPart >= 1000000) {
    intPart += 1;
    fracPart -= 1000000;
  }

  if (intPart == 0) {
    stdBufByte(b, 48);
  } else {
    let tmp: ptr<u8> = stdAlloc(24) as ptr<u8>;
    let k: i32 = 0;
    let ip: i64 = intPart;
    while (ip > 0) {
      tmp[k] = (48 + ((ip % 10) as i32)) as u8;
      k += 1;
      ip = ip / 10;
    }
    while (k > 0) {
      k -= 1;
      stdBufByte(b, tmp[k] as i32);
    }
  }
  if (fracPart > 0) {
    stdBufByte(b, 46);
    let div: i32 = 100000;
    while (div > 0 && fracPart > 0) {
      let d: i32 = fracPart / div;
      stdBufByte(b, 48 + d);
      fracPart = fracPart % div;
      div = div / 10;
    }
  }
}

@unsafe
function emitInlayHintObj(
  out: usize,
  countBox: ptr<i32>,
  offset: i32,
  labelPtr: usize,
  labelLen: i32,
  kind: i32
): void {
  if (labelPtr == 0 || labelLen <= 0 || offset < 0) return;
  if (countBox[0] > 0) stdBufByte(out, 44);
  stdBufByte(out, 123);
  emitJsonKey(out, "offset" as ptr<u8>);
  stdBufI32(out, offset);
  stdBufByte(out, 44);
  emitJsonKey(out, "label" as ptr<u8>);
  emitJsonStr(out, labelPtr, labelLen);
  stdBufByte(out, 44);
  emitJsonKey(out, "kind" as ptr<u8>);
  stdBufI32(out, kind);
  stdBufByte(out, 125);
  countBox[0] = countBox[0] + 1;
}

// Compute LSP inlay hints [{"offset":N,"label":"...","kind":K}] for evaluated values, inferred types, & implied supertypes
@unsafe
export fn sysmlLspInlayHints(srcPtr: ptr<u8>, srcLen: i32, out: ptr<Buf>): i32 {
  if ((out as usize) == 0) return -1;
  let b: usize = out as usize;
  if ((srcPtr as usize) == 0 || srcLen <= 0) {
    stdBufStr(b, "[]" as ptr<u8>);
    return 0;
  }

  let tp: usize = getOrParseSession(srcPtr as usize, srcLen);
  if (tp == 0) {
    stdBufStr(b, "[]" as ptr<u8>);
    return 0;
  }
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let ownedSrc: usize = changetype<CstArena>(tbl.arenaPtr).srcPtr;

  stdBufByte(b, 91);
  let countBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  countBox[0] = 0;
  let impLenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let evalBox: usize = stdAlloc(sizeof(SysmlEvalVal));
  let ev: SysmlEvalVal = changetype<SysmlEvalVal>(evalBox);

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.nameId < 0) continue;
    let np: usize = sysmlStrPtr(tp, se.nameId);
    let nl: i32 = sysmlStrLen(tp, se.nameId);
    let dMin: i32 = se.startByte + (se.elemKwId >= 0 ? sysmlStrLen(tp, se.elemKwId) : 0);
    let declOff: i32 = findWordInRange(ownedSrc, srcLen, se.startByte, se.endByte, dMin, np, nl);
    if (declOff < 0) declOff = findWordInRange(ownedSrc, srcLen, se.startByte, se.endByte, se.startByte, np, nl);
    let nameEndOff: i32 = declOff >= 0 ? (declOff + nl) : se.startByte;

    let evalOk: i32 = 0;
    let loweredKind: i32 = 0;
    if (se.kind == SYM_USAGE && se.valCstId >= 0) {
      let symArena: usize = sysmlSymArena(tp, i);
      if (symArena != 0) {
        let ea: usize = sysmlExprArenaNew(16);
        let eid: i32 = sysmlLowerCstExpr(ea, symArena, se.valCstId);
        if (eid >= 0) loweredKind = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid)).kind;
      }
      evalOk = sysmlEvalAttr(tp as ptr<SysmlTable>, i, evalBox as ptr<SysmlEvalVal>);
    }

    // 1. Inferred types on untyped attributes/usages (kind = 1)
    if (se.kind == SYM_USAGE && se.typeNameId < 0 && se.superNameId < 0) {
      if (evalOk != 0) {
        let tb: usize = stdBufNew(48);
        if (ev.isBool != 0) {
          stdBufStr(tb, ": Boolean" as ptr<u8>);
        } else {
          stdBufStr(tb, ": Real" as ptr<u8>);
          if (ev.hasUnit != 0 && ev.unitPtr != 0) {
            stdBufStr(tb, " [" as ptr<u8>);
            sysmlEvalFormatUnit(ev.unitPtr, tb);
            stdBufByte(tb, 93);
          }
        }
        emitInlayHintObj(b, countBox, nameEndOff, stdBufDataPtr(tb), stdBufLen(tb), 1);
      } else if (loweredKind == SE_STR) {
        emitInlayHintObj(b, countBox, nameEndOff, ": String" as usize, 8, 1);
      }
    }

    // 2. Implied KerML/SysML supertypes where no explicit `:` or `:>` is written (kind = 1)
    if ((se.kind == SYM_USAGE || se.kind == SYM_DEF) && se.typeNameId < 0 && se.superNameId < 0) {
      let impPtr: usize = sysmlImpliedSupertypeName(tp, i, impLenBox);
      if (impPtr != 0 && impLenBox[0] > 0) {
        let sb: usize = stdBufNew(64);
        stdBufStr(sb, ":> " as ptr<u8>);
        stdBufSlice(sb, impPtr, impLenBox[0]);
        emitInlayHintObj(b, countBox, nameEndOff, stdBufDataPtr(sb), stdBufLen(sb), 1);
      }
    }

    // 3. Evaluated constant attribute values (kind = 2)
    if (se.kind == SYM_USAGE && se.valCstId >= 0 && evalOk != 0) {
      if ((loweredKind != SE_NUM && loweredKind != SE_BOOL) || ev.hasUnit != 0) {
        let vb: usize = stdBufNew(64);
        stdBufStr(vb, "= " as ptr<u8>);
        if (ev.isBool != 0) {
          stdBufStr(vb, (ev.val != 0.0 ? "true" : "false") as ptr<u8>);
        } else {
          emitHintF64(vb, ev.val);
          if (ev.hasUnit != 0 && ev.unitPtr != 0) {
            stdBufStr(vb, " [" as ptr<u8>);
            sysmlEvalFormatUnit(ev.unitPtr, vb);
            stdBufByte(vb, 93);
          }
        }
        let valOff: i32 = se.endByte;
        if (valOff > 0 && valOff <= srcLen && (load<u8>(ownedSrc + ((valOff - 1) as usize)) as i32) == 59) {
          valOff -= 1;
        }
        emitInlayHintObj(b, countBox, valOff, stdBufDataPtr(vb), stdBufLen(vb), 2);
      }
    }
  }

  stdBufByte(b, 93);
  return countBox[0];
}

// ---------------------------------------------------------------------------
// Multi-Document Workspace Index (`workspace/symbol`)
// ---------------------------------------------------------------------------

let gWsDocCount: i32 = 0;
let gWsDocCap: i32 = 0;
let gWsDocUriPtrs: ptr<usize> = 0 as ptr<usize>;
let gWsDocUriLens: ptr<i32> = 0 as ptr<i32>;
let gWsDocArenas: ptr<usize> = 0 as ptr<usize>;
let gWsTable: usize = 0;

@unsafe
function copyBytesAlloc(srcPtr: usize, len: i32): usize {
  let dst: usize = stdAlloc(len + 1);
  if (srcPtr != 0 && len > 0) {
    for (let i: i32 = 0; i < len; i += 1) {
      store<u8>(dst + (i as usize), load<u8>(srcPtr + (i as usize)));
    }
  }
  store<u8>(dst + (len as usize), 0 as u8);
  return dst;
}

@unsafe
export fn sysmlLspWsReset(): void {
  gWsDocCount = 0;
  gWsDocCap = 0;
  gWsDocUriPtrs = 0 as ptr<usize>;
  gWsDocUriLens = 0 as ptr<i32>;
  gWsDocArenas = 0 as ptr<usize>;
  gWsTable = 0;
}

@unsafe
export fn sysmlLspWsAddDoc(uriPtr: usize, uriLen: i32, srcPtr: usize, srcLen: i32): i32 {
  let uLen: i32 = uriLen > 0 ? uriLen : 0;
  let ownedUri: usize = copyBytesAlloc(uriPtr, uLen);
  let arenaPtr: usize = 0;
  if (srcPtr != 0 && srcLen > 0) {
    let ownedSrc: usize = copyBytesAlloc(srcPtr, srcLen);
    arenaPtr = sysmlGlrParseArena(ownedSrc, srcLen);
  }
  if (gWsDocCount >= gWsDocCap) {
    let newCap: i32 = gWsDocCap > 0 ? gWsDocCap * 2 : 16;
    let np: ptr<usize> = stdAlloc(newCap * 8) as ptr<usize>;
    let nl: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    let na: ptr<usize> = stdAlloc(newCap * 8) as ptr<usize>;
    for (let i: i32 = 0; i < gWsDocCount; i += 1) {
      np[i] = gWsDocUriPtrs[i];
      nl[i] = gWsDocUriLens[i];
      na[i] = gWsDocArenas[i];
    }
    gWsDocUriPtrs = np;
    gWsDocUriLens = nl;
    gWsDocArenas = na;
    gWsDocCap = newCap;
  }
  let idx: i32 = gWsDocCount;
  gWsDocUriPtrs[idx] = ownedUri;
  gWsDocUriLens[idx] = uLen;
  gWsDocArenas[idx] = arenaPtr;
  gWsDocCount += 1;
  return idx;
}

@unsafe
export fn sysmlLspWsFinalize(): i32 {
  if (gWsDocCount <= 0) {
    gWsTable = 0;
    return 0;
  }
  let nodeHint: i32 = 0;
  let firstArena: usize = 0;
  for (let i: i32 = 0; i < gWsDocCount; i += 1) {
    let ap: usize = gWsDocArenas[i];
    if (ap != 0) {
      if (firstArena == 0) firstArena = ap;
      nodeHint += changetype<CstArena>(ap).nodeCount;
    }
  }
  if (firstArena == 0) {
    gWsTable = 0;
    return 0;
  }
  let tp: usize = sysmlTableNewSized(firstArena, nodeHint > 4096 ? nodeHint : 16000);
  for (let i: i32 = 0; i < gWsDocCount; i += 1) {
    let ap: usize = gWsDocArenas[i];
    if (ap != 0) {
      sysmlIndexArenaInto(tp, ap, i + 1);
    }
  }
  sysmlFinalizeTable(tp);
  gWsTable = tp;
  return changetype<SysmlTable>(tp).symCount;
}

@unsafe
function containsInsensitive(hayPtr: usize, hayLen: i32, needlePtr: usize, needleLen: i32): bool {
  if (needlePtr == 0 || needleLen <= 0) return true;
  if (hayPtr == 0 || hayLen < needleLen) return false;
  let limit: i32 = hayLen - needleLen;
  for (let i: i32 = 0; i <= limit; i += 1) {
    let ok: bool = true;
    for (let j: i32 = 0; j < needleLen; j += 1) {
      let a: i32 = load<u8>(hayPtr + ((i + j) as usize)) as i32;
      let b: i32 = load<u8>(needlePtr + (j as usize)) as i32;
      if (a >= 65 && a <= 90) a += 32;
      if (b >= 65 && b <= 90) b += 32;
      if (a != b) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

@inline
function kwEqLit(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

@unsafe
function lspSymbolKindForSym(tp: usize, se: SysmlSymEntry): i32 {
  if (se.kind == SYM_PACKAGE) return 4; // SymbolKind.Package
  if (se.kind == SYM_ALIAS) return 13;  // SymbolKind.Variable
  if (se.kind == SYM_DEF) {
    if (kwEqLit(tp, se.elemKwId, "enum" as ptr<u8>, 4)) return 10;
    if (
      kwEqLit(tp, se.elemKwId, "action" as ptr<u8>, 6) ||
      kwEqLit(tp, se.elemKwId, "calc" as ptr<u8>, 4) ||
      kwEqLit(tp, se.elemKwId, "function" as ptr<u8>, 8) ||
      kwEqLit(tp, se.elemKwId, "behavior" as ptr<u8>, 8) ||
      kwEqLit(tp, se.elemKwId, "predicate" as ptr<u8>, 9) ||
      kwEqLit(tp, se.elemKwId, "interaction" as ptr<u8>, 11)
    ) {
      return 12; // SymbolKind.Function
    }
    if (kwEqLit(tp, se.elemKwId, "port" as ptr<u8>, 4) || kwEqLit(tp, se.elemKwId, "interface" as ptr<u8>, 9)) return 11;
    return 5; // SymbolKind.Class
  }
  if (se.kind == SYM_USAGE) {
    if (
      kwEqLit(tp, se.elemKwId, "action" as ptr<u8>, 6) ||
      kwEqLit(tp, se.elemKwId, "calc" as ptr<u8>, 4) ||
      kwEqLit(tp, se.elemKwId, "perform" as ptr<u8>, 7) ||
      kwEqLit(tp, se.elemKwId, "state" as ptr<u8>, 5)
    ) {
      return 12;
    }
    if (kwEqLit(tp, se.elemKwId, "part" as ptr<u8>, 4) || kwEqLit(tp, se.elemKwId, "port" as ptr<u8>, 4)) return 8;
    if (
      kwEqLit(tp, se.elemKwId, "attribute" as ptr<u8>, 9) ||
      kwEqLit(tp, se.elemKwId, "item" as ptr<u8>, 4) ||
      kwEqLit(tp, se.elemKwId, "ref" as ptr<u8>, 3) ||
      kwEqLit(tp, se.elemKwId, "end" as ptr<u8>, 3)
    ) {
      return 7; // SymbolKind.Property
    }
    return 13;
  }
  return 13;
}

@unsafe
export fn sysmlLspWsSymbols(queryPtr: usize, queryLen: i32, out: ptr<Buf>): i32 {
  if ((out as usize) == 0) return -1;
  let b: usize = out as usize;
  let tp: usize = gWsTable;
  if (tp == 0 || gWsDocCount <= 0) {
    stdBufStr(b, "[]" as ptr<u8>);
    return 0;
  }
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  stdBufByte(b, 91);
  let emitted: i32 = 0;
  let prevArena: usize = 0;
  let prevDocIdx: i32 = -1;

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.nameId < 0) continue;
    let np: usize = sysmlStrPtr(tp, se.nameId);
    let nl: i32 = sysmlStrLen(tp, se.nameId);
    if (np == 0 || nl <= 0) continue;
    let qp: usize = se.qNameId >= 0 ? sysmlStrPtr(tp, se.qNameId) : np;
    let ql: i32 = se.qNameId >= 0 ? sysmlStrLen(tp, se.qNameId) : nl;
    if (queryLen > 0) {
      if (!containsInsensitive(np, nl, queryPtr, queryLen) && !containsInsensitive(qp, ql, queryPtr, queryLen)) {
        continue;
      }
    }
    let docIdx: i32 = -1;
    if (se.arenaPtr == prevArena && prevDocIdx >= 0) {
      docIdx = prevDocIdx;
    } else {
      for (let d: i32 = 0; d < gWsDocCount; d += 1) {
        if (gWsDocArenas[d] == se.arenaPtr) {
          docIdx = d;
          prevArena = se.arenaPtr;
          prevDocIdx = d;
          break;
        }
      }
    }
    if (docIdx < 0) continue;

    if (emitted > 0) stdBufByte(b, 44);
    stdBufByte(b, 123);
    emitJsonKey(b, "name" as ptr<u8>);
    emitJsonStr(b, np, nl);
    stdBufByte(b, 44);
    emitJsonKey(b, "qname" as ptr<u8>);
    emitJsonStr(b, qp, ql);
    stdBufByte(b, 44);
    emitJsonKey(b, "kind" as ptr<u8>);
    stdBufI32(b, lspSymbolKindForSym(tp, se));
    stdBufByte(b, 44);
    emitJsonKey(b, "docIdx" as ptr<u8>);
    stdBufI32(b, docIdx);
    stdBufByte(b, 44);
    emitJsonKey(b, "start" as ptr<u8>);
    stdBufI32(b, se.startByte);
    stdBufByte(b, 44);
    emitJsonKey(b, "end" as ptr<u8>);
    stdBufI32(b, se.endByte);
    stdBufByte(b, 125);
    emitted += 1;
  }

  stdBufByte(b, 93);
  return emitted;
}

@unsafe
function docIdxForArena(arenaPtr: usize): i32 {
  if (arenaPtr == 0) return -1;
  for (let d: i32 = 0; d < gWsDocCount; d += 1) {
    if (gWsDocArenas[d] == arenaPtr) return d;
  }
  return -1;
}

@unsafe
function findWsSymbolAtOffset(tp: usize, arenaPtr: usize, offset: i32): i32 {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let best: i32 = -1;
  let bestSpan: i32 = 2147483647;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    if (sysmlSymArena(tp, i) != arenaPtr) continue;
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (offset >= se.startByte && offset <= se.endByte) {
      let sp: i32 = se.endByte - se.startByte;
      if (sp <= bestSpan) {
        bestSpan = sp;
        best = i;
      }
    }
  }
  return best;
}

@unsafe
function wsDeclSpanForSym(tp: usize, symId: i32, outStartBox: ptr<i32>, outEndBox: ptr<i32>): i32 {
  if (tp == 0 || symId < 0) return -1;
  let arenaPtr: usize = sysmlSymArena(tp, symId);
  let docIdx: i32 = docIdxForArena(arenaPtr);
  if (docIdx < 0) return -1;
  let ca: CstArena = changetype<CstArena>(arenaPtr);
  let srcPtr: usize = ca.srcPtr;
  let srcLen: i32 = ca.srcLen;
  let ts: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  let declStart: i32 = ts.startByte;
  let declEnd: i32 = ts.endByte > ts.startByte ? ts.endByte : ts.startByte + 1;
  if (srcPtr != 0 && srcLen > 0 && ts.nameId >= 0) {
    let tPtr: usize = sysmlStrPtr(tp, ts.nameId);
    let tLen: i32 = sysmlStrLen(tp, ts.nameId);
    if (tPtr != 0 && tLen > 0) {
      let dMin: i32 = ts.startByte + (ts.elemKwId >= 0 ? sysmlStrLen(tp, ts.elemKwId) : 0);
      let dOff: i32 = findWordInRange(srcPtr, srcLen, ts.startByte, ts.endByte, dMin, tPtr, tLen);
      if (dOff < 0) dOff = findWordInRange(srcPtr, srcLen, ts.startByte, ts.endByte, ts.startByte, tPtr, tLen);
      if (dOff >= 0) {
        declStart = dOff;
        declEnd = dOff + tLen;
      }
    }
  }
  outStartBox[0] = declStart;
  outEndBox[0] = declEnd;
  return docIdx;
}

@unsafe
function resolveWsTargetAtOffset(docIdx: i32, offset: i32): i32 {
  let tp: usize = gWsTable;
  if (tp == 0 || docIdx < 0 || docIdx >= gWsDocCount) return -1;
  let arenaPtr: usize = gWsDocArenas[docIdx];
  if (arenaPtr == 0) return -1;
  let ca: CstArena = changetype<CstArena>(arenaPtr);
  let srcPtr: usize = ca.srcPtr;
  let srcLen: i32 = ca.srcLen;
  if (srcPtr == 0 || srcLen <= 0) return -1;

  let pos: i32 = offset < 0 ? 0 : (offset >= srcLen ? srcLen - 1 : offset);
  let ws: i32 = pos;
  let we: i32 = pos;
  if (isIdentChar(load<u8>(srcPtr + (pos as usize)) as i32)) {
    while (ws > 0 && isIdentChar(load<u8>(srcPtr + ((ws - 1) as usize)) as i32)) ws -= 1;
    while (we < srcLen && isIdentChar(load<u8>(srcPtr + (we as usize)) as i32)) we += 1;
  } else if (pos > 0 && isIdentChar(load<u8>(srcPtr + ((pos - 1) as usize)) as i32)) {
    ws = pos - 1;
    we = pos;
    while (ws > 0 && isIdentChar(load<u8>(srcPtr + ((ws - 1) as usize)) as i32)) ws -= 1;
  } else {
    return -1;
  }
  if (we <= ws) return -1;

  let chainStart: i32 = ws;
  while (chainStart > 0) {
    let prevC: i32 = load<u8>(srcPtr + ((chainStart - 1) as usize)) as i32;
    if (prevC == 46 && chainStart >= 2 && isIdentChar(load<u8>(srcPtr + ((chainStart - 2) as usize)) as i32)) {
      let s2: i32 = chainStart - 2;
      while (s2 > 0 && isIdentChar(load<u8>(srcPtr + ((s2 - 1) as usize)) as i32)) s2 -= 1;
      chainStart = s2;
    } else if (
      prevC == 58 &&
      chainStart >= 3 &&
      (load<u8>(srcPtr + ((chainStart - 2) as usize)) as i32) == 58 &&
      isIdentChar(load<u8>(srcPtr + ((chainStart - 3) as usize)) as i32)
    ) {
      let s3: i32 = chainStart - 3;
      while (s3 > 0 && isIdentChar(load<u8>(srcPtr + ((s3 - 1) as usize)) as i32)) s3 -= 1;
      chainStart = s3;
    } else {
      break;
    }
  }

  let wId: i32 = sysmlIntern(tp, srcPtr + (ws as usize), we - ws);
  let enclSym: i32 = findWsSymbolAtOffset(tp, arenaPtr, pos);
  if (enclSym >= 0 && chainStart == ws) {
    let es: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, enclSym));
    if (es.nameId == wId) {
      let declMin: i32 = es.startByte + (es.elemKwId >= 0 ? sysmlStrLen(tp, es.elemKwId) : 0);
      let dOff: i32 = findWordInRange(srcPtr, srcLen, es.startByte, es.endByte, declMin, sysmlStrPtr(tp, es.nameId), sysmlStrLen(tp, es.nameId));
      if (dOff < 0) dOff = findWordInRange(srcPtr, srcLen, es.startByte, es.endByte, es.startByte, sysmlStrPtr(tp, es.nameId), sysmlStrLen(tp, es.nameId));
      if (dOff == ws) return enclSym;
    }
  }

  let scopeId: i32 = enclSym >= 0 ? changetype<SysmlSymEntry>(sysmlSymPtr(tp, enclSym)).parentId : -1;
  let targetSym: i32 = -1;
  if (chainStart < ws) {
    let chainPtr: usize = srcPtr + (chainStart as usize);
    let chainLen: i32 = we - chainStart;
    if (enclSym >= 0) {
      targetSym = sysmlResolveFeatureChain(tp, enclSym, chainPtr, chainLen);
    }
    if (targetSym < 0) {
      targetSym = sysmlResolveFeatureChain(tp, scopeId, chainPtr, chainLen);
    }
    if (targetSym < 0) {
      let chainId: i32 = sysmlIntern(tp, chainPtr, chainLen);
      if (enclSym >= 0) targetSym = sysmlQueryResolve(tp, enclSym, chainId);
      if (targetSym < 0) targetSym = sysmlResolveName(tp, scopeId, chainId);
      if (targetSym < 0) targetSym = sysmlResolveName(tp, -1, chainId);
    }
  } else {
    if (enclSym >= 0) {
      targetSym = sysmlQueryResolve(tp, enclSym, wId);
    }
    if (targetSym < 0) {
      targetSym = sysmlQueryResolve(tp, scopeId, wId);
    }
    if (targetSym < 0) {
      targetSym = sysmlResolveName(tp, scopeId, wId);
    }
    if (targetSym < 0) {
      targetSym = sysmlResolveName(tp, -1, wId);
    }
  }
  return targetSym;
}

@unsafe
function addUniqueWsRefSpan(
  docs: ptr<i32>,
  starts: ptr<i32>,
  ends: ptr<i32>,
  isDecl: ptr<i32>,
  cntPtr: ptr<i32>,
  maxOut: i32,
  docIdx: i32,
  s: i32,
  e: i32,
  declFlag: i32
): void {
  if (docIdx < 0 || s < 0 || e <= s || cntPtr[0] >= maxOut) return;
  for (let i: i32 = 0; i < cntPtr[0]; i += 1) {
    if (docs[i] == docIdx && starts[i] == s && ends[i] == e) return;
  }
  let idx: i32 = cntPtr[0];
  docs[idx] = docIdx;
  starts[idx] = s;
  ends[idx] = e;
  isDecl[idx] = declFlag;
  cntPtr[0] = idx + 1;
}

@unsafe
function collectWsSymbolRefSpans(
  docIdx: i32,
  offset: i32,
  docs: ptr<i32>,
  starts: ptr<i32>,
  ends: ptr<i32>,
  isDecl: ptr<i32>,
  maxOut: i32
): i32 {
  let tp: usize = gWsTable;
  if (tp == 0 || docIdx < 0 || docIdx >= gWsDocCount) return 0;
  let targetSym: i32 = resolveWsTargetAtOffset(docIdx, offset);
  if (targetSym < 0) return 0;

  let ts: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, targetSym));
  if (ts.nameId < 0) return 0;
  let tPtr: usize = sysmlStrPtr(tp, ts.nameId);
  let tLen: i32 = sysmlStrLen(tp, ts.nameId);
  if (tPtr == 0 || tLen <= 0) return 0;

  let cntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  cntBox[0] = 0;

  let declSBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let declEBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let declDoc: i32 = wsDeclSpanForSym(tp, targetSym, declSBox, declEBox);
  if (declDoc >= 0) {
    addUniqueWsRefSpan(docs, starts, ends, isDecl, cntBox, maxOut, declDoc, declSBox[0], declEBox[0], 1);
  }

  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let segLenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    let sArena: usize = sysmlSymArena(tp, i);
    let sDocIdx: i32 = docIdxForArena(sArena);
    if (sDocIdx < 0) continue;
    let sCa: CstArena = changetype<CstArena>(sArena);
    let sSrc: usize = sCa.srcPtr;
    let sSrcLen: i32 = sCa.srcLen;
    if (sSrc == 0 || sSrcLen <= 0) continue;

    let searchMin: i32 = se.startByte;
    if (se.nameId >= 0) {
      let ownMin: i32 = se.startByte + (se.elemKwId >= 0 ? sysmlStrLen(tp, se.elemKwId) : 0);
      let ownOff: i32 = findWordInRange(sSrc, sSrcLen, se.startByte, se.endByte, ownMin, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
      if (ownOff >= 0) searchMin = ownOff + sysmlStrLen(tp, se.nameId);
      else searchMin = se.startByte + sysmlStrLen(tp, se.nameId) + 1;
    }

    if (se.typeNameId >= 0) {
      let tHit: i32 = sysmlQueryResolve(tp, se.parentId, se.typeNameId);
      if (tHit < 0) tHit = sysmlResolveName(tp, se.parentId, se.typeNameId);
      if (tHit == targetSym) {
        let sp: usize = nameLastSegment(tp, se.typeNameId, segLenBox);
        if (stdSliceEq(sp, segLenBox[0], tPtr, tLen)) {
          let off: i32 = findWordInRange(sSrc, sSrcLen, se.startByte, se.endByte, searchMin, tPtr, tLen);
          if (off >= 0) addUniqueWsRefSpan(docs, starts, ends, isDecl, cntBox, maxOut, sDocIdx, off, off + tLen, 0);
        }
      }
    }
    if (se.superNameId >= 0) {
      let sHit: i32 = sysmlResolveSuperTarget(tp, i, se.parentId, se.superNameId);
      if (sHit < 0) sHit = sysmlQueryResolve(tp, se.parentId, se.superNameId);
      if (sHit == targetSym) {
        let sp2: usize = nameLastSegment(tp, se.superNameId, segLenBox);
        if (stdSliceEq(sp2, segLenBox[0], tPtr, tLen)) {
          let off2: i32 = findWordInRange(sSrc, sSrcLen, se.startByte, se.endByte, searchMin, tPtr, tLen);
          if (off2 >= 0) addUniqueWsRefSpan(docs, starts, ends, isDecl, cntBox, maxOut, sDocIdx, off2, off2 + tLen, 0);
        }
      }
    }
  }

  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (
      r.kind != REL_SPECIALIZES &&
      r.kind != REL_REDEFINES &&
      r.kind != REL_TYPED_BY &&
      r.kind != REL_CONNECTS &&
      r.kind != REL_ALLOCATES &&
      r.kind != REL_SATISFIES &&
      r.kind != REL_TRANSITIONS &&
      r.kind != REL_VERIFIES &&
      r.kind != REL_IMPORT
    ) {
      continue;
    }
    let rArena: usize = sysmlRelArena(tp, ri);
    let rDocIdx: i32 = docIdxForArena(rArena);
    if (rDocIdx < 0) continue;
    let rCa: CstArena = changetype<CstArena>(rArena);
    let rSrc: usize = rCa.srcPtr;
    let rSrcLen: i32 = rCa.srcLen;
    if (rSrc == 0 || rSrcLen <= 0) continue;

    let scopeR: i32 = r.ownerSymId;
    if (r.kind == REL_IMPORT) {
      if (r.tgtNameId >= 0) {
        let impTgt: i32 = sysmlResolveName(tp, scopeR, r.tgtNameId);
        if (impTgt == targetSym) {
          let sp3: usize = nameLastSegment(tp, r.tgtNameId, segLenBox);
          if (stdSliceEq(sp3, segLenBox[0], tPtr, tLen)) {
            let o3: i32 = findWordInRange(rSrc, rSrcLen, r.startByte, r.endByte, r.startByte, tPtr, tLen);
            if (o3 >= 0) addUniqueWsRefSpan(docs, starts, ends, isDecl, cntBox, maxOut, rDocIdx, o3, o3 + tLen, 0);
          }
        }
      }
      continue;
    }

    let o1: i32 = -1;
    if (r.srcNameId >= 0) {
      let rs: i32 = sysmlResolveFeatureChain(tp, scopeR, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId));
      if (rs == targetSym) {
        o1 = findWordInRange(rSrc, rSrcLen, r.startByte, r.endByte, r.startByte, tPtr, tLen);
        if (o1 >= 0) addUniqueWsRefSpan(docs, starts, ends, isDecl, cntBox, maxOut, rDocIdx, o1, o1 + tLen, 0);
      }
    }
    if (r.tgtNameId >= 0) {
      let rt: i32 = -1;
      if (r.kind == REL_SPECIALIZES && scopeR >= 0) {
        let ownerParent: i32 = changetype<SysmlSymEntry>(sysmlSymPtr(tp, scopeR)).parentId;
        rt = sysmlResolveSuperTarget(tp, scopeR, ownerParent, r.tgtNameId);
      }
      if (rt < 0) {
        rt = sysmlResolveFeatureChain(tp, scopeR, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
      }
      if (rt < 0 && scopeR >= 0) {
        let ownerParent2: i32 = changetype<SysmlSymEntry>(sysmlSymPtr(tp, scopeR)).parentId;
        rt = sysmlQueryResolve(tp, ownerParent2, r.tgtNameId);
      }
      if (rt == targetSym) {
        let tMin: i32 = o1 >= 0 ? (o1 + tLen) : r.startByte;
        let o2: i32 = findWordInRange(rSrc, rSrcLen, r.startByte, r.endByte, tMin, tPtr, tLen);
        if (o2 < 0 && o1 >= 0) o2 = findWordInRange(rSrc, rSrcLen, r.startByte, r.endByte, r.startByte, tPtr, tLen);
        if (o2 >= 0) addUniqueWsRefSpan(docs, starts, ends, isDecl, cntBox, maxOut, rDocIdx, o2, o2 + tLen, 0);
      }
    }
  }
  return cntBox[0];
}

// Cross-file Go-to-Definition: writes {"docIdx":D,"start":S,"end":E} into `out`, returns 1 (0 if not found, -1 if out==0)
@unsafe
export fn sysmlLspWsDefinition(docIdx: i32, offset: i32, out: ptr<Buf>): i32 {
  if ((out as usize) == 0) return -1;
  let targetSym: i32 = resolveWsTargetAtOffset(docIdx, offset);
  if (targetSym < 0) return 0;
  let sBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let eBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let targetDocIdx: i32 = wsDeclSpanForSym(gWsTable, targetSym, sBox, eBox);
  if (targetDocIdx < 0) return 0;
  let b: usize = out as usize;
  stdBufByte(b, 123);
  emitJsonKey(b, "docIdx" as ptr<u8>);
  stdBufI32(b, targetDocIdx);
  stdBufByte(b, 44);
  emitJsonKey(b, "start" as ptr<u8>);
  stdBufI32(b, sBox[0]);
  stdBufByte(b, 44);
  emitJsonKey(b, "end" as ptr<u8>);
  stdBufI32(b, eBox[0]);
  stdBufByte(b, 125);
  return 1;
}

// Cross-file Find References: writes [{"docIdx":D,"start":S,"end":E,"kind":"decl|ref"}] into `out`, returns hit count
@unsafe
export fn sysmlLspWsReferences(docIdx: i32, offset: i32, out: ptr<Buf>): i32 {
  if ((out as usize) == 0) return -1;
  let b: usize = out as usize;
  let maxOut: i32 = 512;
  let docs: ptr<i32> = stdAlloc(maxOut * 4) as ptr<i32>;
  let starts: ptr<i32> = stdAlloc(maxOut * 4) as ptr<i32>;
  let ends: ptr<i32> = stdAlloc(maxOut * 4) as ptr<i32>;
  let isDecl: ptr<i32> = stdAlloc(maxOut * 4) as ptr<i32>;
  let cnt: i32 = collectWsSymbolRefSpans(docIdx, offset, docs, starts, ends, isDecl, maxOut);
  if (cnt <= 0) {
    stdBufStr(b, "[]" as ptr<u8>);
    return 0;
  }
  stdBufByte(b, 91);
  for (let i: i32 = 0; i < cnt; i += 1) {
    if (i > 0) stdBufByte(b, 44);
    stdBufByte(b, 123);
    emitJsonKey(b, "docIdx" as ptr<u8>);
    stdBufI32(b, docs[i]);
    stdBufByte(b, 44);
    emitJsonKey(b, "start" as ptr<u8>);
    stdBufI32(b, starts[i]);
    stdBufByte(b, 44);
    emitJsonKey(b, "end" as ptr<u8>);
    stdBufI32(b, ends[i]);
    stdBufByte(b, 44);
    emitJsonKey(b, "kind" as ptr<u8>);
    emitJsonStr(b, (isDecl[i] != 0 ? "decl" : "ref") as usize, isDecl[i] != 0 ? 4 : 3);
    stdBufByte(b, 125);
  }
  stdBufByte(b, 93);
  return cnt;
}

// Cross-file Rename: writes [{"docIdx":D,"start":S,"end":E,"newText":"..."}] into `out`, returns edit count
@unsafe
export fn sysmlLspWsRename(docIdx: i32, offset: i32, newNamePtr: usize, newNameLen: i32, out: ptr<Buf>): i32 {
  if ((out as usize) == 0) return -1;
  let b: usize = out as usize;
  if (newNamePtr == 0 || newNameLen <= 0 || !isIdentStartChar(load<u8>(newNamePtr) as i32)) {
    stdBufStr(b, "[]" as ptr<u8>);
    return 0;
  }
  for (let k: i32 = 1; k < newNameLen; k += 1) {
    if (!isIdentChar(load<u8>(newNamePtr + (k as usize)) as i32)) {
      stdBufStr(b, "[]" as ptr<u8>);
      return 0;
    }
  }
  let maxOut: i32 = 512;
  let docs: ptr<i32> = stdAlloc(maxOut * 4) as ptr<i32>;
  let starts: ptr<i32> = stdAlloc(maxOut * 4) as ptr<i32>;
  let ends: ptr<i32> = stdAlloc(maxOut * 4) as ptr<i32>;
  let isDecl: ptr<i32> = stdAlloc(maxOut * 4) as ptr<i32>;
  let cnt: i32 = collectWsSymbolRefSpans(docIdx, offset, docs, starts, ends, isDecl, maxOut);
  if (cnt <= 0) {
    stdBufStr(b, "[]" as ptr<u8>);
    return 0;
  }
  stdBufByte(b, 91);
  for (let i: i32 = 0; i < cnt; i += 1) {
    if (i > 0) stdBufByte(b, 44);
    stdBufByte(b, 123);
    emitJsonKey(b, "docIdx" as ptr<u8>);
    stdBufI32(b, docs[i]);
    stdBufByte(b, 44);
    emitJsonKey(b, "start" as ptr<u8>);
    stdBufI32(b, starts[i]);
    stdBufByte(b, 44);
    emitJsonKey(b, "end" as ptr<u8>);
    stdBufI32(b, ends[i]);
    stdBufByte(b, 44);
    emitJsonKey(b, "newText" as ptr<u8>);
    emitJsonStr(b, newNamePtr, newNameLen);
    stdBufByte(b, 125);
  }
  stdBufByte(b, 93);
  return cnt;
}

// ---------------------------------------------------------------------------
// Semantic Tokens (`textDocument/semanticTokens/full`)
// Legend:
//   tokenTypes: 0=namespace, 1=type, 2=class, 3=property, 4=variable,
//               5=function, 6=keyword, 7=number, 8=string, 9=comment
//   tokenModifiers: 1=declaration, 2=definition, 4=readonly, 8=abstract
// ---------------------------------------------------------------------------

@inline
function isDigitByte(c: i32): bool {
  return c >= 48 && c <= 57;
}

@inline
function isHexByte(c: i32): bool {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

@unsafe
function isSysmlKeywordSlice(p: usize, len: i32): bool {
  if (p == 0 || len < 2 || len > 17) return false;
  if (len == 2) {
    return stdSliceEq(p, 2, "to" as usize, 2) || stdSliceEq(p, 2, "by" as usize, 2) ||
      stdSliceEq(p, 2, "of" as usize, 2) || stdSliceEq(p, 2, "in" as usize, 2) ||
      stdSliceEq(p, 2, "do" as usize, 2) || stdSliceEq(p, 2, "at" as usize, 2) ||
      stdSliceEq(p, 2, "if" as usize, 2) || stdSliceEq(p, 2, "as" as usize, 2) ||
      stdSliceEq(p, 2, "or" as usize, 2);
  }
  if (len == 3) {
    return stdSliceEq(p, 3, "end" as usize, 3) || stdSliceEq(p, 3, "var" as usize, 3) ||
      stdSliceEq(p, 3, "out" as usize, 3) || stdSliceEq(p, 3, "rep" as usize, 3) ||
      stdSliceEq(p, 3, "for" as usize, 3) || stdSliceEq(p, 3, "use" as usize, 3) ||
      stdSliceEq(p, 3, "inv" as usize, 3) || stdSliceEq(p, 3, "def" as usize, 3) ||
      stdSliceEq(p, 3, "via" as usize, 3) || stdSliceEq(p, 3, "not" as usize, 3) ||
      stdSliceEq(p, 3, "new" as usize, 3) || stdSliceEq(p, 3, "and" as usize, 3) ||
      stdSliceEq(p, 3, "xor" as usize, 3) || stdSliceEq(p, 3, "doc" as usize, 3) ||
      stdSliceEq(p, 3, "all" as usize, 3) || stdSliceEq(p, 3, "ref" as usize, 3);
  }
  if (len == 4) {
    return stdSliceEq(p, 4, "unit" as usize, 4) || stdSliceEq(p, 4, "type" as usize, 4) ||
      stdSliceEq(p, 4, "step" as usize, 4) || stdSliceEq(p, 4, "item" as usize, 4) ||
      stdSliceEq(p, 4, "part" as usize, 4) || stdSliceEq(p, 4, "port" as usize, 4) ||
      stdSliceEq(p, 4, "flow" as usize, 4) || stdSliceEq(p, 4, "view" as usize, 4) ||
      stdSliceEq(p, 4, "calc" as usize, 4) || stdSliceEq(p, 4, "case" as usize, 4) ||
      stdSliceEq(p, 4, "from" as usize, 4) || stdSliceEq(p, 4, "done" as usize, 4) ||
      stdSliceEq(p, 4, "exit" as usize, 4) || stdSliceEq(p, 4, "when" as usize, 4) ||
      stdSliceEq(p, 4, "meta" as usize, 4) || stdSliceEq(p, 4, "enum" as usize, 4) ||
      stdSliceEq(p, 4, "expr" as usize, 4) || stdSliceEq(p, 4, "bool" as usize, 4) ||
      stdSliceEq(p, 4, "bind" as usize, 4) || stdSliceEq(p, 4, "then" as usize, 4) ||
      stdSliceEq(p, 4, "send" as usize, 4) || stdSliceEq(p, 4, "else" as usize, 4) ||
      stdSliceEq(p, 4, "loop" as usize, 4) || stdSliceEq(p, 4, "true" as usize, 4) ||
      stdSliceEq(p, 4, "null" as usize, 4) || stdSliceEq(p, 4, "fork" as usize, 4) ||
      stdSliceEq(p, 4, "join" as usize, 4);
  }
  if (len == 5) {
    return stdSliceEq(p, 5, "value" as usize, 5) || stdSliceEq(p, 5, "state" as usize, 5) ||
      stdSliceEq(p, 5, "event" as usize, 5) || stdSliceEq(p, 5, "actor" as usize, 5) ||
      stdSliceEq(p, 5, "entry" as usize, 5) || stdSliceEq(p, 5, "frame" as usize, 5) ||
      stdSliceEq(p, 5, "merge" as usize, 5) || stdSliceEq(p, 5, "while" as usize, 5) ||
      stdSliceEq(p, 5, "after" as usize, 5) || stdSliceEq(p, 5, "const" as usize, 5) ||
      stdSliceEq(p, 5, "inout" as usize, 5) || stdSliceEq(p, 5, "typed" as usize, 5) ||
      stdSliceEq(p, 5, "about" as usize, 5) || stdSliceEq(p, 5, "alias" as usize, 5) ||
      stdSliceEq(p, 5, "class" as usize, 5) || stdSliceEq(p, 5, "assoc" as usize, 5) ||
      stdSliceEq(p, 5, "first" as usize, 5) || stdSliceEq(p, 5, "until" as usize, 5) ||
      stdSliceEq(p, 5, "false" as usize, 5);
  }
  if (len == 6) {
    return stdSliceEq(p, 6, "action" as usize, 6) || stdSliceEq(p, 6, "accept" as usize, 6) ||
      stdSliceEq(p, 6, "decide" as usize, 6) || stdSliceEq(p, 6, "locale" as usize, 6) ||
      stdSliceEq(p, 6, "member" as usize, 6) || stdSliceEq(p, 6, "public" as usize, 6) ||
      stdSliceEq(p, 6, "return" as usize, 6) || stdSliceEq(p, 6, "import" as usize, 6) ||
      stdSliceEq(p, 6, "expose" as usize, 6) || stdSliceEq(p, 6, "filter" as usize, 6) ||
      stdSliceEq(p, 6, "chains" as usize, 6) || stdSliceEq(p, 6, "unions" as usize, 6) ||
      stdSliceEq(p, 6, "struct" as usize, 6) || stdSliceEq(p, 6, "assign" as usize, 6) ||
      stdSliceEq(p, 6, "verify" as usize, 6) || stdSliceEq(p, 6, "assert" as usize, 6) ||
      stdSliceEq(p, 6, "assume" as usize, 6) || stdSliceEq(p, 6, "render" as usize, 6) ||
      stdSliceEq(p, 6, "subset" as usize, 6) || stdSliceEq(p, 6, "typing" as usize, 6) ||
      stdSliceEq(p, 6, "istype" as usize, 6);
  }
  if (len == 7) {
    return stdSliceEq(p, 7, "subject" as usize, 7) || stdSliceEq(p, 7, "concern" as usize, 7) ||
      stdSliceEq(p, 7, "message" as usize, 7) || stdSliceEq(p, 7, "default" as usize, 7) ||
      stdSliceEq(p, 7, "ordered" as usize, 7) || stdSliceEq(p, 7, "feature" as usize, 7) ||
      stdSliceEq(p, 7, "private" as usize, 7) || stdSliceEq(p, 7, "variant" as usize, 7) ||
      stdSliceEq(p, 7, "derived" as usize, 7) || stdSliceEq(p, 7, "portion" as usize, 7) ||
      stdSliceEq(p, 7, "library" as usize, 7) || stdSliceEq(p, 7, "comment" as usize, 7) ||
      stdSliceEq(p, 7, "subsets" as usize, 7) || stdSliceEq(p, 7, "crosses" as usize, 7) ||
      stdSliceEq(p, 7, "inverse" as usize, 7) || stdSliceEq(p, 7, "defined" as usize, 7) ||
      stdSliceEq(p, 7, "binding" as usize, 7) || stdSliceEq(p, 7, "package" as usize, 7) ||
      stdSliceEq(p, 7, "connect" as usize, 7) || stdSliceEq(p, 7, "satisfy" as usize, 7) ||
      stdSliceEq(p, 7, "require" as usize, 7) || stdSliceEq(p, 7, "perform" as usize, 7) ||
      stdSliceEq(p, 7, "exhibit" as usize, 7) || stdSliceEq(p, 7, "include" as usize, 7) ||
      stdSliceEq(p, 7, "subtype" as usize, 7) || stdSliceEq(p, 7, "hastype" as usize, 7) ||
      stdSliceEq(p, 7, "implies" as usize, 7);
  }
  if (len == 8) {
    return stdSliceEq(p, 8, "metadata" as usize, 8) || stdSliceEq(p, 8, "snapshot" as usize, 8) ||
      stdSliceEq(p, 8, "analysis" as usize, 8) || stdSliceEq(p, 8, "language" as usize, 8) ||
      stdSliceEq(p, 8, "parallel" as usize, 8) || stdSliceEq(p, 8, "behavior" as usize, 8) ||
      stdSliceEq(p, 8, "function" as usize, 8) || stdSliceEq(p, 8, "abstract" as usize, 8) ||
      stdSliceEq(p, 8, "readonly" as usize, 8) || stdSliceEq(p, 8, "standard" as usize, 8) ||
      stdSliceEq(p, 8, "constant" as usize, 8) || stdSliceEq(p, 8, "disjoint" as usize, 8) ||
      stdSliceEq(p, 8, "featured" as usize, 8) || stdSliceEq(p, 8, "datatype" as usize, 8) ||
      stdSliceEq(p, 8, "chaining" as usize, 8) || stdSliceEq(p, 8, "unioning" as usize, 8) ||
      stdSliceEq(p, 8, "allocate" as usize, 8);
  }
  if (len == 9) {
    return stdSliceEq(p, 9, "attribute" as usize, 9) || stdSliceEq(p, 9, "objective" as usize, 9) ||
      stdSliceEq(p, 9, "timeslice" as usize, 9) || stdSliceEq(p, 9, "rendering" as usize, 9) ||
      stdSliceEq(p, 9, "interface" as usize, 9) || stdSliceEq(p, 9, "nonunique" as usize, 9) ||
      stdSliceEq(p, 9, "predicate" as usize, 9) || stdSliceEq(p, 9, "metaclass" as usize, 9) ||
      stdSliceEq(p, 9, "protected" as usize, 9) || stdSliceEq(p, 9, "variation" as usize, 9) ||
      stdSliceEq(p, 9, "composite" as usize, 9) || stdSliceEq(p, 9, "redefines" as usize, 9) ||
      stdSliceEq(p, 9, "featuring" as usize, 9) || stdSliceEq(p, 9, "inverting" as usize, 9) ||
      stdSliceEq(p, 9, "viewpoint" as usize, 9) || stdSliceEq(p, 9, "connector" as usize, 9) ||
      stdSliceEq(p, 9, "namespace" as usize, 9) || stdSliceEq(p, 9, "terminate" as usize, 9) ||
      stdSliceEq(p, 9, "conjugate" as usize, 9);
  }
  if (len == 10) {
    return stdSliceEq(p, 10, "occurrence" as usize, 10) || stdSliceEq(p, 10, "constraint" as usize, 10) ||
      stdSliceEq(p, 10, "connection" as usize, 10) || stdSliceEq(p, 10, "allocation" as usize, 10) ||
      stdSliceEq(p, 10, "individual" as usize, 10) || stdSliceEq(p, 10, "references" as usize, 10) ||
      stdSliceEq(p, 10, "conjugates" as usize, 10) || stdSliceEq(p, 10, "intersects" as usize, 10) ||
      stdSliceEq(p, 10, "classifier" as usize, 10) || stdSliceEq(p, 10, "disjoining" as usize, 10) ||
      stdSliceEq(p, 10, "subsetting" as usize, 10) || stdSliceEq(p, 10, "succession" as usize, 10) ||
      stdSliceEq(p, 10, "dependency" as usize, 10) || stdSliceEq(p, 10, "transition" as usize, 10);
  }
  if (len == 11) {
    return stdSliceEq(p, 11, "stakeholder" as usize, 11) || stdSliceEq(p, 11, "requirement" as usize, 11) ||
      stdSliceEq(p, 11, "interaction" as usize, 11) || stdSliceEq(p, 11, "specializes" as usize, 11) ||
      stdSliceEq(p, 11, "differences" as usize, 11) || stdSliceEq(p, 11, "conjugation" as usize, 11);
  }
  if (len == 12) {
    return stdSliceEq(p, 12, "verification" as usize, 12) || stdSliceEq(p, 12, "multiplicity" as usize, 12) ||
      stdSliceEq(p, 12, "redefinition" as usize, 12) || stdSliceEq(p, 12, "intersecting" as usize, 12) ||
      stdSliceEq(p, 12, "differencing" as usize, 12);
  }
  if (len == 13) return stdSliceEq(p, 13, "subclassifier" as usize, 13);
  if (len == 14) return stdSliceEq(p, 14, "specialization" as usize, 14);
  if (len == 17) return stdSliceEq(p, 17, "subclassification" as usize, 17);
  return false;
}

@inline
function utf16SpanLen(srcPtr: usize, s: i32, e: i32): i32 {
  let u16: i32 = 0;
  let i: i32 = s;
  while (i < e) {
    let b: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (b < 0x80) {
      u16 += 1;
      i += 1;
    } else if (b < 0xE0) {
      u16 += 1;
      i += 2;
    } else if (b < 0xF0) {
      u16 += 1;
      i += 3;
    } else {
      u16 += 2;
      i += 4;
    }
  }
  return u16;
}

@unsafe
function findTokByStart(tokStarts: ptr<i32>, cnt: i32, byteOff: i32): i32 {
  let lo: i32 = 0;
  let hi: i32 = cnt - 1;
  while (lo <= hi) {
    let mid: i32 = lo + ((hi - lo) >> 1);
    let ms: i32 = tokStarts[mid];
    if (ms == byteOff) return mid;
    if (ms < byteOff) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

@unsafe
function semTokTypeForSym(tp: usize, se: SysmlSymEntry): i32 {
  if (se.kind == SYM_PACKAGE) return 0; // namespace
  if (se.kind == SYM_ALIAS) return 1;   // type
  if (se.kind == SYM_DEF) {
    if (
      kwEqLit(tp, se.elemKwId, "action" as ptr<u8>, 6) ||
      kwEqLit(tp, se.elemKwId, "calc" as ptr<u8>, 4) ||
      kwEqLit(tp, se.elemKwId, "function" as ptr<u8>, 8) ||
      kwEqLit(tp, se.elemKwId, "behavior" as ptr<u8>, 8) ||
      kwEqLit(tp, se.elemKwId, "predicate" as ptr<u8>, 9) ||
      kwEqLit(tp, se.elemKwId, "interaction" as ptr<u8>, 11)
    ) {
      return 5; // function
    }
    if (
      kwEqLit(tp, se.elemKwId, "attribute" as ptr<u8>, 9) ||
      kwEqLit(tp, se.elemKwId, "datatype" as ptr<u8>, 8) ||
      kwEqLit(tp, se.elemKwId, "enum" as ptr<u8>, 4) ||
      kwEqLit(tp, se.elemKwId, "port" as ptr<u8>, 4) ||
      kwEqLit(tp, se.elemKwId, "classifier" as ptr<u8>, 10) ||
      kwEqLit(tp, se.elemKwId, "subclassifier" as ptr<u8>, 13) ||
      kwEqLit(tp, se.elemKwId, "type" as ptr<u8>, 4)
    ) {
      return 1; // type
    }
    return 2; // class
  }
  if (se.kind == SYM_USAGE) {
    if (
      kwEqLit(tp, se.elemKwId, "action" as ptr<u8>, 6) ||
      kwEqLit(tp, se.elemKwId, "calc" as ptr<u8>, 4) ||
      kwEqLit(tp, se.elemKwId, "perform" as ptr<u8>, 7) ||
      kwEqLit(tp, se.elemKwId, "state" as ptr<u8>, 5) ||
      kwEqLit(tp, se.elemKwId, "step" as ptr<u8>, 4)
    ) {
      return 5; // function
    }
    if (
      kwEqLit(tp, se.elemKwId, "attribute" as ptr<u8>, 9) ||
      kwEqLit(tp, se.elemKwId, "item" as ptr<u8>, 4) ||
      kwEqLit(tp, se.elemKwId, "part" as ptr<u8>, 4) ||
      kwEqLit(tp, se.elemKwId, "port" as ptr<u8>, 4) ||
      kwEqLit(tp, se.elemKwId, "end" as ptr<u8>, 3) ||
      kwEqLit(tp, se.elemKwId, "ref" as ptr<u8>, 3) ||
      kwEqLit(tp, se.elemKwId, "subject" as ptr<u8>, 7) ||
      kwEqLit(tp, se.elemKwId, "actor" as ptr<u8>, 5) ||
      kwEqLit(tp, se.elemKwId, "objective" as ptr<u8>, 9) ||
      kwEqLit(tp, se.elemKwId, "stakeholder" as ptr<u8>, 11) ||
      kwEqLit(tp, se.elemKwId, "concern" as ptr<u8>, 7)
    ) {
      return 3; // property
    }
    return 4; // variable
  }
  return 4;
}

@unsafe
function findHeaderEnd(srcPtr: usize, s: i32, e: i32): i32 {
  let i: i32 = s;
  while (i < e) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (c == 123 || c == 59) return i;
    i += 1;
  }
  return e;
}

struct SemTokVec {
  starts: ptr<i32>;
  ends: ptr<i32>;
  types: ptr<i32>;
  mods: ptr<i32>;
  cnt: i32;
  cap: i32;
}

@unsafe
function pushSemTok(v: SemTokVec, s: i32, e: i32, tType: i32, tMod: i32): void {
  if (e <= s) return;
  if (v.cnt >= v.cap) {
    let nc: i32 = v.cap * 2;
    let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let ne: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nm: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let k: i32 = 0; k < v.cnt; k += 1) {
      ns[k] = v.starts[k];
      ne[k] = v.ends[k];
      nt[k] = v.types[k];
      nm[k] = v.mods[k];
    }
    v.starts = ns;
    v.ends = ne;
    v.types = nt;
    v.mods = nm;
    v.cap = nc;
  }
  let idx: i32 = v.cnt;
  v.starts[idx] = s;
  v.ends[idx] = e;
  v.types[idx] = tType;
  v.mods[idx] = tMod;
  v.cnt = idx + 1;
}

@unsafe
function pushSemTokMultiLine(v: SemTokVec, srcPtr: usize, s: i32, e: i32, tType: i32, tMod: i32): void {
  let segS: i32 = s;
  while (segS < e) {
    let segE: i32 = segS;
    while (segE < e && (load<u8>(srcPtr + (segE as usize)) as i32) != 10) segE += 1;
    let trimE: i32 = segE;
    if (trimE > segS && (load<u8>(srcPtr + ((trimE - 1) as usize)) as i32) == 13) trimE -= 1;
    pushSemTok(v, segS, trimE, tType, tMod);
    segS = segE + 1;
  }
}

@unsafe
export fn sysmlLspSemanticTokens(srcPtr: usize, srcLen: i32, out: ptr<Buf>): i32 {
  if ((out as usize) == 0) return -1;
  let b: usize = out as usize;
  if (srcPtr == 0 || srcLen <= 0) {
    stdBufStr(b, "[]" as ptr<u8>);
    return 0;
  }

  let vPtr: usize = stdAlloc(sizeof(SemTokVec));
  let v: SemTokVec = changetype<SemTokVec>(vPtr);
  v.cap = 256;
  v.cnt = 0;
  v.starts = stdAlloc(v.cap * 4) as ptr<i32>;
  v.ends = stdAlloc(v.cap * 4) as ptr<i32>;
  v.types = stdAlloc(v.cap * 4) as ptr<i32>;
  v.mods = stdAlloc(v.cap * 4) as ptr<i32>;

  let lineCountBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let lineStarts: ptr<i32> = buildLineStarts(srcPtr, srcLen, lineCountBox);
  let lineCount: i32 = lineCountBox[0];

  // 1. Single-pass non-overlapping lexical scan (comments, strings, numbers, keywords, idents)
  let i: i32 = 0;
  while (i < srcLen) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) {
      i += 1;
      continue;
    }

    // SysML v2 `//* ... */` note block comment, `// ...` line comment, or `/* ... */` block comment
    if (c == 47 && i + 1 < srcLen) {
      let c1: i32 = load<u8>(srcPtr + ((i + 1) as usize)) as i32;
      if (c1 == 47 && i + 2 < srcLen && (load<u8>(srcPtr + ((i + 2) as usize)) as i32) == 42) {
        let s: i32 = i;
        i += 3;
        while (i + 1 < srcLen) {
          if ((load<u8>(srcPtr + (i as usize)) as i32) == 42 && (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 47) {
            i += 2;
            break;
          }
          i += 1;
        }
        if (i == srcLen - 1) i = srcLen;
        pushSemTokMultiLine(v, srcPtr, s, i, 9, 0);
        continue;
      }
      if (c1 == 47) {
        let s: i32 = i;
        i += 2;
        while (i < srcLen && (load<u8>(srcPtr + (i as usize)) as i32) != 10 && (load<u8>(srcPtr + (i as usize)) as i32) != 13) i += 1;
        pushSemTok(v, s, i, 9, 0);
        continue;
      }
      if (c1 == 42) {
        let s: i32 = i;
        i += 2;
        while (i + 1 < srcLen) {
          if ((load<u8>(srcPtr + (i as usize)) as i32) == 42 && (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 47) {
            i += 2;
            break;
          }
          i += 1;
        }
        if (i == srcLen - 1) i = srcLen;
        pushSemTokMultiLine(v, srcPtr, s, i, 9, 0);
        continue;
      }
    }

    // String literal "..."
    if (c == 34) {
      let s: i32 = i;
      i += 1;
      while (i < srcLen) {
        let ch: i32 = load<u8>(srcPtr + (i as usize)) as i32;
        if (ch == 92 && i + 1 < srcLen) { i += 2; continue; }
        if (ch == 34) { i += 1; break; }
        i += 1;
      }
      pushSemTokMultiLine(v, srcPtr, s, i, 8, 0);
      continue;
    }

    // Unrestricted single-quoted identifier '...'
    if (c == 39) {
      let s: i32 = i;
      i += 1;
      while (i < srcLen) {
        let ch: i32 = load<u8>(srcPtr + (i as usize)) as i32;
        if (ch == 92 && i + 1 < srcLen) { i += 2; continue; }
        if (ch == 39) { i += 1; break; }
        if (ch == 10 || ch == 13) break;
        i += 1;
      }
      pushSemTok(v, s, i, 4, 0);
      continue;
    }

    // Number literal
    if (isDigitByte(c) || (c == 46 && i + 1 < srcLen && isDigitByte(load<u8>(srcPtr + ((i + 1) as usize)) as i32))) {
      let s: i32 = i;
      if (c == 48 && i + 1 < srcLen && ((load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 120 || (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 88)) {
        i += 2;
        while (i < srcLen && isHexByte(load<u8>(srcPtr + (i as usize)) as i32)) i += 1;
      } else {
        if (c == 46) i += 1;
        while (i < srcLen && isDigitByte(load<u8>(srcPtr + (i as usize)) as i32)) i += 1;
        if (c != 46 && i + 1 < srcLen && (load<u8>(srcPtr + (i as usize)) as i32) == 46 && isDigitByte(load<u8>(srcPtr + ((i + 1) as usize)) as i32)) {
          i += 1;
          while (i < srcLen && isDigitByte(load<u8>(srcPtr + (i as usize)) as i32)) i += 1;
        }
        if (i < srcLen && ((load<u8>(srcPtr + (i as usize)) as i32) == 101 || (load<u8>(srcPtr + (i as usize)) as i32) == 69)) {
          let ePos: i32 = i + 1;
          if (ePos < srcLen && ((load<u8>(srcPtr + (ePos as usize)) as i32) == 43 || (load<u8>(srcPtr + (ePos as usize)) as i32) == 45)) ePos += 1;
          if (ePos < srcLen && isDigitByte(load<u8>(srcPtr + (ePos as usize)) as i32)) {
            i = ePos;
            while (i < srcLen && isDigitByte(load<u8>(srcPtr + (i as usize)) as i32)) i += 1;
          }
        }
      }
      pushSemTok(v, s, i, 7, 0);
      continue;
    }

    // Identifier / Keyword
    if (isIdentStartChar(c)) {
      let s: i32 = i;
      i += 1;
      while (i < srcLen && isIdentChar(load<u8>(srcPtr + (i as usize)) as i32)) i += 1;
      let tType: i32 = isSysmlKeywordSlice(srcPtr + (s as usize), i - s) ? 6 : 4;
      pushSemTok(v, s, i, tType, 0);
      continue;
    }

    i += 1;
  }

  // 2. Semantic enrichment from parsed SymbolTable (upgrade declarations & type refs in-place)
  let tp: usize = getOrParseSession(srcPtr, srcLen);
  if (tp != 0 && v.cnt > 0) {
    let tbl: SysmlTable = changetype<SysmlTable>(tp);
    let ownedSrc: usize = changetype<CstArena>(tbl.arenaPtr).srcPtr;
    let segLenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

    for (let si: i32 = 0; si < tbl.symCount; si += 1) {
      let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, si));
      let hdrEnd: i32 = findHeaderEnd(ownedSrc, se.startByte, se.endByte);
      let dMin: i32 = se.startByte + (se.elemKwId >= 0 ? sysmlStrLen(tp, se.elemKwId) : 0);

      if (se.nameId >= 0) {
        let np: usize = sysmlStrPtr(tp, se.nameId);
        let nl: i32 = sysmlStrLen(tp, se.nameId);
        let declOff: i32 = findWordInRange(ownedSrc, srcLen, se.startByte, hdrEnd, dMin, np, nl);
        if (declOff < 0) declOff = findWordInRange(ownedSrc, srcLen, se.startByte, hdrEnd, se.startByte, np, nl);
        if (declOff >= 0) {
          let ti: i32 = findTokByStart(v.starts, v.cnt, declOff);
          if (ti < 0 && declOff > 0 && (load<u8>(ownedSrc + ((declOff - 1) as usize)) as i32) == 39) {
            ti = findTokByStart(v.starts, v.cnt, declOff - 1);
          }
          if (ti >= 0 && (v.types[ti] == 4 || v.types[ti] == 6)) {
            let sMod: i32 = (se.kind == SYM_PACKAGE || se.kind == SYM_DEF) ? 2 : 1;
            if ((se.flags & SYF_READONLY) != 0) sMod = sMod | 4;
            if ((se.flags & SYF_ABSTRACT) != 0) sMod = sMod | 8;
            v.types[ti] = semTokTypeForSym(tp, se);
            v.mods[ti] = sMod;
          }
        }
      }

      let searchMin: i32 = se.nameId >= 0 ? (se.startByte + sysmlStrLen(tp, se.nameId) + 1) : se.startByte;
      if (se.typeNameId >= 0) {
        let sp: usize = nameLastSegment(tp, se.typeNameId, segLenBox);
        let tOff: i32 = findWordInRange(ownedSrc, srcLen, se.startByte, hdrEnd, searchMin, sp, segLenBox[0]);
        if (tOff >= 0) {
          let ti2: i32 = findTokByStart(v.starts, v.cnt, tOff);
          if (ti2 >= 0 && v.types[ti2] == 4) {
            let tSym: i32 = sysmlQueryResolve(tp, se.parentId, se.typeNameId);
            v.types[ti2] = (tSym >= 0 && changetype<SysmlSymEntry>(sysmlSymPtr(tp, tSym)).kind == SYM_PACKAGE) ? 0 : 1;
            if (tSym >= 0 && (changetype<SysmlSymEntry>(sysmlSymPtr(tp, tSym)).flags & SYF_ABSTRACT) != 0) {
              v.mods[ti2] = v.mods[ti2] | 8;
            }
          }
        }
      }
      if (se.superNameId >= 0) {
        let sp2: usize = nameLastSegment(tp, se.superNameId, segLenBox);
        let sOff: i32 = findWordInRange(ownedSrc, srcLen, se.startByte, hdrEnd, searchMin, sp2, segLenBox[0]);
        if (sOff >= 0) {
          let ti3: i32 = findTokByStart(v.starts, v.cnt, sOff);
          if (ti3 >= 0 && v.types[ti3] == 4) {
            let sSym: i32 = sysmlQueryResolve(tp, se.parentId, se.superNameId);
            v.types[ti3] = (sSym >= 0 && changetype<SysmlSymEntry>(sysmlSymPtr(tp, sSym)).kind == SYM_PACKAGE) ? 0 : 1;
            if (sSym >= 0 && (changetype<SysmlSymEntry>(sysmlSymPtr(tp, sSym)).flags & SYF_ABSTRACT) != 0) {
              v.mods[ti3] = v.mods[ti3] | 8;
            }
          }
        }
      }
    }
  }

  // 3. Emit LSP delta-encoded flat JSON integer array
  stdBufByte(b, 91);
  let prevLine: i32 = 0;
  let prevChar: i32 = 0;
  let emittedToks: i32 = 0;

  for (let ti: i32 = 0; ti < v.cnt; ti += 1) {
    let s: i32 = v.starts[ti];
    let e: i32 = v.ends[ti];
    let line: i32 = lineForByteOffset(lineStarts, lineCount, s);
    let col: i32 = utf16SpanLen(srcPtr, lineStarts[line], s);
    let tLen: i32 = utf16SpanLen(srcPtr, s, e);
    if (tLen <= 0) continue;
    let dLine: i32 = line - prevLine;
    let dChar: i32 = dLine == 0 ? (col - prevChar) : col;
    if (dLine < 0 || dChar < 0) continue;
    if (emittedToks > 0) stdBufByte(b, 44);
    stdBufI32(b, dLine);
    stdBufByte(b, 44);
    stdBufI32(b, dChar);
    stdBufByte(b, 44);
    stdBufI32(b, tLen);
    stdBufByte(b, 44);
    stdBufI32(b, v.types[ti]);
    stdBufByte(b, 44);
    stdBufI32(b, v.mods[ti]);
    prevLine = line;
    prevChar = col;
    emittedToks += 1;
  }

  stdBufByte(b, 93);
  return emittedToks;
}
