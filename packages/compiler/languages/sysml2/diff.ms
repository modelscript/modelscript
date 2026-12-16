// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Semantic Model Diff & TGG Bidirectional Correspondence Synchronization.
// Pure GC-free linear-memory ModelScript composing std/graph/tgg.ms & std/text/buf.ms.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { StdBuf as Buf, stdBufByte, stdBufI32, stdBufSlice, stdBufStr } from "../../std/text/buf";
import { tggAddRule, tggBackward, tggCheckLossless, tggForward, tggNew } from "../../std/graph/tgg";
import { floorF64 } from "../../std/math/ad-dual-unboxed";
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
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymPtr,
} from "./indexer";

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
    let n: i64 = intPartI64(intP);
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
function intPartI64(v: i64): i64 {
  return v;
}

@inline
function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

@unsafe
function strIdsEq(tpA: usize, idA: i32, tpB: usize, idB: i32): bool {
  if (idA < 0 && idB < 0) return true;
  if (idA < 0 || idB < 0) return false;
  return stdSliceEq(sysmlStrPtr(tpA, idA), sysmlStrLen(tpA, idA), sysmlStrPtr(tpB, idB), sysmlStrLen(tpB, idB));
}

@unsafe
function fnv1aSlice(p: usize, len: i32): u32 {
  let h: u32 = 2166136261 as u32;
  if (p == 0 || len <= 0) return h;
  for (let i: i32 = 0; i < len; i += 1) {
    h = h ^ (load<u8>(p + (i as usize)) as u32);
    h = h * (16777619 as u32);
  }
  return h;
}

@unsafe
function emitMultStr(out: usize, hasMult: i32, lo: i32, hi: i32): void {
  emitQuote(out);
  if (hasMult == 0) {
    stdBufStr(out, "[1]" as ptr<u8>);
  } else {
    stdBufByte(out, 91);
    if (lo < 0) stdBufByte(out, 42);
    else stdBufI32(out, lo);
    if (hi != lo) {
      stdBufStr(out, ".." as ptr<u8>);
      if (hi < 0) stdBufByte(out, 42);
      else stdBufI32(out, hi);
    }
    stdBufByte(out, 93);
  }
  emitQuote(out);
}

@unsafe
function isMultNarrowed(loA: i32, hiA: i32, loB: i32, hiB: i32): bool {
  if (loB > loA) return true;
  if (hiA < 0 && hiB >= 0) return true;
  if (hiA >= 0 && hiB >= 0 && hiB < hiA) return true;
  return false;
}

function relKindLabel(kind: i32): ptr<u8> {
  match (kind) {
    1 => { return "specializes" as ptr<u8>; },
    2 => { return "typedBy" as ptr<u8>; },
    3 => { return "redefines" as ptr<u8>; },
    4 => { return "satisfies" as ptr<u8>; },
    5 => { return "verifies" as ptr<u8>; },
    6 => { return "allocates" as ptr<u8>; },
    7 => { return "connects" as ptr<u8>; },
    8 => { return "transitions" as ptr<u8>; },
    9 => { return "import" as ptr<u8>; },
    10 => { return "disjoint" as ptr<u8>; },
    _ => { return "rel" as ptr<u8>; }
  }
}

@unsafe
function symOwnerQNameId(tp: usize, ownerSymId: i32): i32 {
  if (ownerSymId < 0) return -1;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  if (ownerSymId >= tbl.symCount) return -1;
  return changetype<SysmlSymEntry>(sysmlSymPtr(tp, ownerSymId)).qNameId;
}

@unsafe
function emitRelJsonObj(out: usize, tp: usize, r: SysmlRelEdge): void {
  stdBufByte(out, 123);
  emitJsonKey(out, "kind" as ptr<u8>);
  emitJsonStrLit(out, relKindLabel(r.kind));
  stdBufByte(out, 44);
  emitJsonKey(out, "owner" as ptr<u8>);
  let oq: i32 = symOwnerQNameId(tp, r.ownerSymId);
  if (oq >= 0) emitJsonStrSlice(out, sysmlStrPtr(tp, oq), sysmlStrLen(tp, oq));
  else emitJsonStrLit(out, "<root>" as ptr<u8>);
  stdBufByte(out, 44);
  emitJsonKey(out, "src" as ptr<u8>);
  if (r.srcNameId >= 0) emitJsonStrSlice(out, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId));
  else emitJsonStrLit(out, "" as ptr<u8>);
  stdBufByte(out, 44);
  emitJsonKey(out, "tgt" as ptr<u8>);
  if (r.tgtNameId >= 0) emitJsonStrSlice(out, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
  else emitJsonStrLit(out, "" as ptr<u8>);
  stdBufByte(out, 125);
}

@unsafe
function relMatches(tpA: usize, rA: SysmlRelEdge, tpB: usize, rB: SysmlRelEdge): bool {
  if (rA.kind != rB.kind) return false;
  if (!strIdsEq(tpA, symOwnerQNameId(tpA, rA.ownerSymId), tpB, symOwnerQNameId(tpB, rB.ownerSymId))) return false;
  if (!strIdsEq(tpA, rA.srcNameId, tpB, rB.srcNameId)) return false;
  if (!strIdsEq(tpA, rA.tgtNameId, tpB, rB.tgtNameId)) return false;
  return true;
}

// Compute semantic diff between two SysML v2 models by qualified name, type, multiplicity, & relationships.
@unsafe
export fn sysmlSemanticDiff(tpA: ptr<SysmlTable>, tpB: ptr<SysmlTable>, out: ptr<Buf>): i32 {
  let aAddr: usize = tpA as usize;
  let bAddr: usize = tpB as usize;
  let outAddr: usize = out as usize;
  if (aAddr == 0 || bAddr == 0 || outAddr == 0) return -1;

  let tblA: SysmlTable = changetype<SysmlTable>(aAddr);
  let tblB: SysmlTable = changetype<SysmlTable>(bAddr);
  let nA: i32 = tblA.symCount;
  let nB: i32 = tblB.symCount;

  let qHashA: ptr<u32> = stdAlloc((nA > 0 ? nA : 1) * 4) as ptr<u32>;
  let qHashB: ptr<u32> = stdAlloc((nB > 0 ? nB : 1) * 4) as ptr<u32>;
  let matchBForA: ptr<i32> = stdAlloc((nA > 0 ? nA : 1) * 4) as ptr<i32>;
  let matchedB: ptr<u8> = stdAlloc(nB > 0 ? nB : 1) as ptr<u8>;

  for (let i: i32 = 0; i < nA; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(aAddr, i));
    qHashA[i] = se.qNameId >= 0 ? fnv1aSlice(sysmlStrPtr(aAddr, se.qNameId), sysmlStrLen(aAddr, se.qNameId)) : 0;
    matchBForA[i] = -1;
  }
  for (let j: i32 = 0; j < nB; j += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(bAddr, j));
    qHashB[j] = se.qNameId >= 0 ? fnv1aSlice(sysmlStrPtr(bAddr, se.qNameId), sysmlStrLen(bAddr, se.qNameId)) : 0;
    matchedB[j] = 0;
  }

  for (let i: i32 = 0; i < nA; i += 1) {
    let seA: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(aAddr, i));
    if (seA.qNameId < 0) continue;
    let hA: u32 = qHashA[i];
    for (let j: i32 = 0; j < nB; j += 1) {
      if (matchedB[j] != 0 || qHashB[j] != hA) continue;
      let seB: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(bAddr, j));
      if (strIdsEq(aAddr, seA.qNameId, bAddr, seB.qNameId)) {
        matchBForA[i] = j;
        matchedB[j] = 1;
        break;
      }
    }
  }

  let addedCount: i32 = 0;
  let removedCount: i32 = 0;
  let typeChangedCount: i32 = 0;
  let multChangedCount: i32 = 0;
  let relAddedCount: i32 = 0;
  let relRemovedCount: i32 = 0;
  let breakingCount: i32 = 0;

  stdBufByte(outAddr, 123);

  // added
  emitJsonKey(outAddr, "added" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let j: i32 = 0; j < nB; j += 1) {
    if (matchedB[j] != 0) continue;
    let seB: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(bAddr, j));
    if (seB.qNameId < 0) continue;
    if (addedCount > 0) stdBufByte(outAddr, 44);
    emitJsonStrSlice(outAddr, sysmlStrPtr(bAddr, seB.qNameId), sysmlStrLen(bAddr, seB.qNameId));
    addedCount += 1;
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  // removed
  emitJsonKey(outAddr, "removed" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let i: i32 = 0; i < nA; i += 1) {
    if (matchBForA[i] >= 0) continue;
    let seA: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(aAddr, i));
    if (seA.qNameId < 0) continue;
    if (removedCount > 0) stdBufByte(outAddr, 44);
    emitJsonStrSlice(outAddr, sysmlStrPtr(aAddr, seA.qNameId), sysmlStrLen(aAddr, seA.qNameId));
    removedCount += 1;
    breakingCount += 1;
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  // typeChanged
  emitJsonKey(outAddr, "typeChanged" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let i: i32 = 0; i < nA; i += 1) {
    let j: i32 = matchBForA[i];
    if (j < 0) continue;
    let seA: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(aAddr, i));
    let seB: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(bAddr, j));
    if (!strIdsEq(aAddr, seA.typeNameId, bAddr, seB.typeNameId)) {
      if (typeChangedCount > 0) stdBufByte(outAddr, 44);
      stdBufByte(outAddr, 123);
      emitJsonKey(outAddr, "qname" as ptr<u8>);
      emitJsonStrSlice(outAddr, sysmlStrPtr(aAddr, seA.qNameId), sysmlStrLen(aAddr, seA.qNameId));
      stdBufByte(outAddr, 44);
      emitJsonKey(outAddr, "oldType" as ptr<u8>);
      if (seA.typeNameId >= 0) emitJsonStrSlice(outAddr, sysmlStrPtr(aAddr, seA.typeNameId), sysmlStrLen(aAddr, seA.typeNameId));
      else emitJsonStrLit(outAddr, "" as ptr<u8>);
      stdBufByte(outAddr, 44);
      emitJsonKey(outAddr, "newType" as ptr<u8>);
      if (seB.typeNameId >= 0) emitJsonStrSlice(outAddr, sysmlStrPtr(bAddr, seB.typeNameId), sysmlStrLen(bAddr, seB.typeNameId));
      else emitJsonStrLit(outAddr, "" as ptr<u8>);
      stdBufByte(outAddr, 125);
      typeChangedCount += 1;
      breakingCount += 1;
    }
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  // multChanged
  emitJsonKey(outAddr, "multChanged" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let i: i32 = 0; i < nA; i += 1) {
    let j: i32 = matchBForA[i];
    if (j < 0) continue;
    let seA: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(aAddr, i));
    let seB: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(bAddr, j));
    if (seA.multLow != seB.multLow || seA.multHigh != seB.multHigh) {
      let narrowed: bool = isMultNarrowed(seA.multLow, seA.multHigh, seB.multLow, seB.multHigh);
      if (multChangedCount > 0) stdBufByte(outAddr, 44);
      stdBufByte(outAddr, 123);
      emitJsonKey(outAddr, "qname" as ptr<u8>);
      emitJsonStrSlice(outAddr, sysmlStrPtr(aAddr, seA.qNameId), sysmlStrLen(aAddr, seA.qNameId));
      stdBufByte(outAddr, 44);
      emitJsonKey(outAddr, "oldMult" as ptr<u8>);
      emitMultStr(outAddr, seA.hasMult, seA.multLow, seA.multHigh);
      stdBufByte(outAddr, 44);
      emitJsonKey(outAddr, "newMult" as ptr<u8>);
      emitMultStr(outAddr, seB.hasMult, seB.multLow, seB.multHigh);
      stdBufByte(outAddr, 44);
      emitJsonKey(outAddr, "narrowed" as ptr<u8>);
      stdBufStr(outAddr, narrowed ? ("true" as ptr<u8>) : ("false" as ptr<u8>));
      stdBufByte(outAddr, 125);
      multChangedCount += 1;
      if (narrowed) breakingCount += 1;
    }
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  // Relationship diffs
  let rA: i32 = tblA.relCount;
  let rB: i32 = tblB.relCount;
  let relMatchA: ptr<u8> = stdAlloc(rA > 0 ? rA : 1) as ptr<u8>;
  let relMatchB: ptr<u8> = stdAlloc(rB > 0 ? rB : 1) as ptr<u8>;
  for (let i: i32 = 0; i < rA; i += 1) relMatchA[i] = 0;
  for (let j: i32 = 0; j < rB; j += 1) relMatchB[j] = 0;

  for (let i: i32 = 0; i < rA; i += 1) {
    let ea: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(aAddr, i));
    for (let j: i32 = 0; j < rB; j += 1) {
      if (relMatchB[j] != 0) continue;
      let eb: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(bAddr, j));
      if (relMatches(aAddr, ea, bAddr, eb)) {
        relMatchA[i] = 1;
        relMatchB[j] = 1;
        break;
      }
    }
  }

  emitJsonKey(outAddr, "relAdded" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let j: i32 = 0; j < rB; j += 1) {
    if (relMatchB[j] != 0) continue;
    if (relAddedCount > 0) stdBufByte(outAddr, 44);
    emitRelJsonObj(outAddr, bAddr, changetype<SysmlRelEdge>(sysmlRelPtr(bAddr, j)));
    relAddedCount += 1;
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "relRemoved" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let i: i32 = 0; i < rA; i += 1) {
    if (relMatchA[i] != 0) continue;
    if (relRemovedCount > 0) stdBufByte(outAddr, 44);
    emitRelJsonObj(outAddr, aAddr, changetype<SysmlRelEdge>(sysmlRelPtr(aAddr, i)));
    relRemovedCount += 1;
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "breakingCount" as ptr<u8>);
  stdBufI32(outAddr, breakingCount);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "counts" as ptr<u8>);
  stdBufByte(outAddr, 123);
  emitJsonKey(outAddr, "added" as ptr<u8>);
  stdBufI32(outAddr, addedCount);
  stdBufByte(outAddr, 44);
  emitJsonKey(outAddr, "removed" as ptr<u8>);
  stdBufI32(outAddr, removedCount);
  stdBufByte(outAddr, 44);
  emitJsonKey(outAddr, "typeChanged" as ptr<u8>);
  stdBufI32(outAddr, typeChangedCount);
  stdBufByte(outAddr, 44);
  emitJsonKey(outAddr, "multChanged" as ptr<u8>);
  stdBufI32(outAddr, multChangedCount);
  stdBufByte(outAddr, 44);
  emitJsonKey(outAddr, "relAdded" as ptr<u8>);
  stdBufI32(outAddr, relAddedCount);
  stdBufByte(outAddr, 44);
  emitJsonKey(outAddr, "relRemoved" as ptr<u8>);
  stdBufI32(outAddr, relRemovedCount);
  stdBufByte(outAddr, 125);

  stdBufByte(outAddr, 125);
  return addedCount + removedCount + typeChangedCount + multChangedCount;
}

const TGG_DEF: i32 = 1;
const TGG_PART: i32 = 2;
const TGG_PORT: i32 = 3;
const TGG_REQ: i32 = 4;
const TGG_ATTR: i32 = 5;
const TGG_ACTION: i32 = 6;
const TGG_PKG: i32 = 7;
const TGG_OTHER: i32 = 8;

@unsafe
function classifyTggKind(tp: usize, se: SysmlSymEntry): i32 {
  if (se.kind == SYM_PACKAGE) return TGG_PKG;
  if (kwIs(tp, se.elemKwId, "requirement" as ptr<u8>, 11)) return TGG_REQ;
  if (se.kind == SYM_DEF) return TGG_DEF;
  if (kwIs(tp, se.elemKwId, "part" as ptr<u8>, 4)) return TGG_PART;
  if (kwIs(tp, se.elemKwId, "port" as ptr<u8>, 4)) return TGG_PORT;
  if (kwIs(tp, se.elemKwId, "attribute" as ptr<u8>, 9)) return TGG_ATTR;
  if (kwIs(tp, se.elemKwId, "action" as ptr<u8>, 6) || kwIs(tp, se.elemKwId, "state" as ptr<u8>, 5)) return TGG_ACTION;
  return TGG_OTHER;
}

function tggRuleLabel(corrKind: i32): ptr<u8> {
  match (corrKind) {
    101 => { return "def->def" as ptr<u8>; },
    102 => { return "part->part" as ptr<u8>; },
    103 => { return "port->port" as ptr<u8>; },
    104 => { return "req->req" as ptr<u8>; },
    105 => { return "attr->attr" as ptr<u8>; },
    106 => { return "action->action" as ptr<u8>; },
    107 => { return "pkg->pkg" as ptr<u8>; },
    _ => { return "elem->elem" as ptr<u8>; }
  }
}

// Synchronize and verify bidirectional TGG correspondence between two SysML v2 models.
@unsafe
export fn sysmlTggSync(tpA: ptr<SysmlTable>, tpB: ptr<SysmlTable>, out: ptr<Buf>): i32 {
  let aAddr: usize = tpA as usize;
  let bAddr: usize = tpB as usize;
  let outAddr: usize = out as usize;
  if (aAddr == 0 || bAddr == 0 || outAddr == 0) return -1;

  let tgg: usize = tggNew(16);
  tggAddRule(tgg, TGG_DEF, 101, TGG_DEF);
  tggAddRule(tgg, TGG_PART, 102, TGG_PART);
  tggAddRule(tgg, TGG_PORT, 103, TGG_PORT);
  tggAddRule(tgg, TGG_REQ, 104, TGG_REQ);
  tggAddRule(tgg, TGG_ATTR, 105, TGG_ATTR);
  tggAddRule(tgg, TGG_ACTION, 106, TGG_ACTION);
  tggAddRule(tgg, TGG_PKG, 107, TGG_PKG);
  tggAddRule(tgg, TGG_OTHER, 108, TGG_OTHER);

  let tblA: SysmlTable = changetype<SysmlTable>(aAddr);
  let tblB: SysmlTable = changetype<SysmlTable>(bAddr);
  let nA: i32 = tblA.symCount;
  let nB: i32 = tblB.symCount;

  let kindA: ptr<i32> = stdAlloc((nA > 0 ? nA : 1) * 4) as ptr<i32>;
  let kindB: ptr<i32> = stdAlloc((nB > 0 ? nB : 1) * 4) as ptr<i32>;
  let qHashA: ptr<u32> = stdAlloc((nA > 0 ? nA : 1) * 4) as ptr<u32>;
  let qHashB: ptr<u32> = stdAlloc((nB > 0 ? nB : 1) * 4) as ptr<u32>;
  let matchedA: ptr<i32> = stdAlloc((nA > 0 ? nA : 1) * 4) as ptr<i32>;
  let matchedB: ptr<u8> = stdAlloc(nB > 0 ? nB : 1) as ptr<u8>;

  for (let i: i32 = 0; i < nA; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(aAddr, i));
    kindA[i] = classifyTggKind(aAddr, se);
    qHashA[i] = se.qNameId >= 0 ? fnv1aSlice(sysmlStrPtr(aAddr, se.qNameId), sysmlStrLen(aAddr, se.qNameId)) : 0;
    matchedA[i] = -1;
  }
  for (let j: i32 = 0; j < nB; j += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(bAddr, j));
    kindB[j] = classifyTggKind(bAddr, se);
    qHashB[j] = se.qNameId >= 0 ? fnv1aSlice(sysmlStrPtr(bAddr, se.qNameId), sysmlStrLen(bAddr, se.qNameId)) : 0;
    matchedB[j] = 0;
  }

  let maxCorr: i32 = nA < nB ? (nA > 0 ? nA : 1) : (nB > 0 ? nB : 1);
  let srcKinds: ptr<i32> = stdAlloc(maxCorr * 4) as ptr<i32>;
  let srcIds: ptr<i32> = stdAlloc(maxCorr * 4) as ptr<i32>;
  let tgtIds: ptr<i32> = stdAlloc(maxCorr * 4) as ptr<i32>;
  let corrCount: i32 = 0;

  for (let i: i32 = 0; i < nA; i += 1) {
    let seA: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(aAddr, i));
    if (seA.qNameId < 0) continue;
    let hA: u32 = qHashA[i];
    for (let j: i32 = 0; j < nB; j += 1) {
      if (matchedB[j] != 0 || qHashB[j] != hA || kindA[i] != kindB[j]) continue;
      let seB: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(bAddr, j));
      if (strIdsEq(aAddr, seA.qNameId, bAddr, seB.qNameId)) {
        matchedA[i] = j;
        matchedB[j] = 1;
        srcKinds[corrCount] = kindA[i];
        srcIds[corrCount] = i;
        tgtIds[corrCount] = j;
        corrCount += 1;
        break;
      }
    }
  }

  let outTgtKinds: ptr<i32> = stdAlloc((corrCount > 0 ? corrCount : 1) * 4) as ptr<i32>;
  let outTgtIds: ptr<i32> = stdAlloc((corrCount > 0 ? corrCount : 1) * 4) as ptr<i32>;
  let outCorrKinds: ptr<i32> = stdAlloc((corrCount > 0 ? corrCount : 1) * 4) as ptr<i32>;
  let outBackKinds: ptr<i32> = stdAlloc((corrCount > 0 ? corrCount : 1) * 4) as ptr<i32>;
  let outBackIds: ptr<i32> = stdAlloc((corrCount > 0 ? corrCount : 1) * 4) as ptr<i32>;

  let fwdOk: i32 = tggForward(tgg, srcKinds, srcIds, corrCount, outTgtKinds, outTgtIds, outCorrKinds);
  let bwdOk: i32 = fwdOk == corrCount ? tggBackward(tgg, outTgtKinds, outTgtIds, corrCount, outBackKinds, outBackIds) : -1;
  let lossless: bool = (fwdOk == corrCount && bwdOk == corrCount) && tggCheckLossless(tgg, srcKinds, srcIds, corrCount);

  stdBufByte(outAddr, 123);

  emitJsonKey(outAddr, "correspondences" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let k: i32 = 0; k < corrCount; k += 1) {
    let sId: i32 = srcIds[k];
    let tId: i32 = tgtIds[k];
    let seA: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(aAddr, sId));
    let seB: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(bAddr, tId));
    if (k > 0) stdBufByte(outAddr, 44);
    stdBufByte(outAddr, 123);
    emitJsonKey(outAddr, "rule" as ptr<u8>);
    emitJsonStrLit(outAddr, tggRuleLabel(outCorrKinds[k]));
    stdBufByte(outAddr, 44);
    emitJsonKey(outAddr, "left" as ptr<u8>);
    emitJsonStrSlice(outAddr, sysmlStrPtr(aAddr, seA.qNameId), sysmlStrLen(aAddr, seA.qNameId));
    stdBufByte(outAddr, 44);
    emitJsonKey(outAddr, "right" as ptr<u8>);
    emitJsonStrSlice(outAddr, sysmlStrPtr(bAddr, seB.qNameId), sysmlStrLen(bAddr, seB.qNameId));
    stdBufByte(outAddr, 44);
    emitJsonKey(outAddr, "leftId" as ptr<u8>);
    stdBufI32(outAddr, sId);
    stdBufByte(outAddr, 44);
    emitJsonKey(outAddr, "rightId" as ptr<u8>);
    stdBufI32(outAddr, tId);
    stdBufByte(outAddr, 125);
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  let leftOnlyCount: i32 = 0;
  emitJsonKey(outAddr, "leftOnly" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let i: i32 = 0; i < nA; i += 1) {
    if (matchedA[i] >= 0) continue;
    let seA: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(aAddr, i));
    if (seA.qNameId < 0) continue;
    if (leftOnlyCount > 0) stdBufByte(outAddr, 44);
    emitJsonStrSlice(outAddr, sysmlStrPtr(aAddr, seA.qNameId), sysmlStrLen(aAddr, seA.qNameId));
    leftOnlyCount += 1;
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  let rightOnlyCount: i32 = 0;
  emitJsonKey(outAddr, "rightOnly" as ptr<u8>);
  stdBufByte(outAddr, 91);
  for (let j: i32 = 0; j < nB; j += 1) {
    if (matchedB[j] != 0) continue;
    let seB: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(bAddr, j));
    if (seB.qNameId < 0) continue;
    if (rightOnlyCount > 0) stdBufByte(outAddr, 44);
    emitJsonStrSlice(outAddr, sysmlStrPtr(bAddr, seB.qNameId), sysmlStrLen(bAddr, seB.qNameId));
    rightOnlyCount += 1;
  }
  stdBufByte(outAddr, 93);
  stdBufByte(outAddr, 44);

  let totalUnion: i32 = corrCount + leftOnlyCount + rightOnlyCount;
  let syncRatio: f64 = totalUnion > 0 ? ((corrCount as f64) / (totalUnion as f64)) : 1.0;

  emitJsonKey(outAddr, "syncRatio" as ptr<u8>);
  emitF64(outAddr, syncRatio);
  stdBufByte(outAddr, 44);

  emitJsonKey(outAddr, "lossless" as ptr<u8>);
  stdBufStr(outAddr, lossless ? ("true" as ptr<u8>) : ("false" as ptr<u8>));
  stdBufByte(outAddr, 125);

  return corrCount;
}
