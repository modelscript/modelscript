// SPDX-License-Identifier: AGPL-3.0-or-later
// Semantic History, Temporal Bridge, & Binary MSOS Warm-Start Snapshot (re-exported by std/knowledge/ontology-ext.ms).

// Extended Ontology, Manufacturing SHACL, Dense Integer SWRL, Policy Store,
// Cryptographic Semantic Attestation, Federated Dossier, Semantic History,
// Allen Interval Temporal Bridge, and Binary Warm-Start Snapshot Store.
// Ported from packages/ontology/src/{bfo_vocabulary,manufacturing_shacl,
//   swrl_int_engine,policy_store,semantic_attestation,federated_dossier,
//   semantic_history,temporal_bridge,warm_start_snapshot}.ts.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import {
  StdBuf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufPatch32,
  stdBufReset,
  stdBufSlice,
  stdBufStr,
  stdBufU32,
} from "../text/buf";
import {
  StringInterner,
  stringInternerIntern,
  stringInternerLen,
  stringInternerNew,
  stringInternerPtr,
} from "../text/interner";
import { Octagon, octAddDiff, octAddLower, octAddUpper, octClose, octGet, octNew, octUpperBound } from "../verify/octagon";
import {
  OntologyModel,
  ontoAddClass,
  ontoAddDisjoint,
  ontoAddDomain,
  ontoAddFact,
  ontoAddRange,
  ontoAddSubClass,
  ontoAddSymmetric,
  ontoAddTransitive,
  ontoDynamicNew,
  ontoIntern,
  ontoIsSubtype,
} from "./ontology";
import { DatalogEngine, DlFact } from "../verify/datalog";
import { TypeReasoner } from "./reasoner";
import { taxComputeIntervals } from "./taxonomy";
import {
  ShaclConstraint,
  ShaclDatatype,
  ShaclSeverity,
  ShaclValidator,
  ShapeId,
  TermId,
  ValidationReport,
} from "./shacl";
export * from "./ontology-ext-core";
export * from "./policy-attestation";

// ============================================================================
// 6. Semantic History & Temporal Bridge (semantic_history.ts & temporal_bridge.ts)
// ============================================================================

export enum VerdictStatus {
  Unknown = 0,
  Verified = 1,
  Violated = 2,
}

export struct MarginRegressionBlame {
  found: bool;
  entityId: i32;
  regressedAtSnapshot: SnapshotId;
  commitPtr: usize;
  commitLen: i32;
  timestampPtr: usize;
  timestampLen: i32;
  hasPreviousMargin: bool;
  previousMargin: f64;
  hasNewMargin: bool;
  newMargin: f64;
  newStatus: VerdictStatus;
  suspectFileStart: i32;
  suspectFileCount: i32;
}

export struct SemanticHistory {
  interner: ptr<StringInterner>;
  snapCount: i32;
  snapCap: i32;
  commitPtrs: ptr<usize>;
  commitLens: ptr<i32>;
  tsPtrs: ptr<usize>;
  tsLens: ptr<i32>;
  trigPtrs: ptr<usize>;
  trigLens: ptr<i32>;
  fileStarts: ptr<i32>;
  fileCounts: ptr<i32>;
  verdictStarts: ptr<i32>;
  verdictCounts: ptr<i32>;

  filePtrs: ptr<usize>;
  fileLens: ptr<i32>;
  filePoolLen: i32;
  filePoolCap: i32;

  vEntities: ptr<i32>;
  vStatuses: ptr<i32>;
  vMargins: ptr<f64>;
  vHasMargins: ptr<u8>;
  verdictPoolLen: i32;
  verdictPoolCap: i32;

  create(initCap: i32): ptr<SemanticHistory> {
    let sc: i32 = initCap if initCap > 8 else 32;
    let sh: ptr<SemanticHistory> = stdAlloc(sizeof(SemanticHistory) as i32) as ptr<SemanticHistory>;
    sh.interner = stringInternerNew(0, 128, 4096) as ptr<StringInterner>;
    sh.snapCap = sc;
    sh.snapCount = 0;
    sh.commitPtrs = stdAlloc(sc * 8) as ptr<usize>;
    sh.commitLens = stdAlloc(sc * 4) as ptr<i32>;
    sh.tsPtrs = stdAlloc(sc * 8) as ptr<usize>;
    sh.tsLens = stdAlloc(sc * 4) as ptr<i32>;
    sh.trigPtrs = stdAlloc(sc * 8) as ptr<usize>;
    sh.trigLens = stdAlloc(sc * 4) as ptr<i32>;
    sh.fileStarts = stdAlloc(sc * 4) as ptr<i32>;
    sh.fileCounts = stdAlloc(sc * 4) as ptr<i32>;
    sh.verdictStarts = stdAlloc(sc * 4) as ptr<i32>;
    sh.verdictCounts = stdAlloc(sc * 4) as ptr<i32>;

    sh.filePoolCap = sc * 4;
    sh.filePoolLen = 0;
    sh.filePtrs = stdAlloc(sh.filePoolCap * 8) as ptr<usize>;
    sh.fileLens = stdAlloc(sh.filePoolCap * 4) as ptr<i32>;

    sh.verdictPoolCap = sc * 8;
    sh.verdictPoolLen = 0;
    sh.vEntities = stdAlloc(sh.verdictPoolCap * 4) as ptr<i32>;
    sh.vStatuses = stdAlloc(sh.verdictPoolCap * 4) as ptr<i32>;
    sh.vMargins = stdAlloc(sh.verdictPoolCap * 8) as ptr<f64>;
    sh.vHasMargins = stdAlloc(sh.verdictPoolCap) as ptr<u8>;
    return sh;
  }

  internEntity(namePtr: usize, nameLen: i32): i32 {
    let raw: i32 = stringInternerIntern(this.interner as usize, namePtr, nameLen);
    return raw + 1 if raw >= 0 else 0;
  }

  beginSnapshot(
    commitPtr: usize,
    commitLen: i32,
    tsPtr: usize,
    tsLen: i32,
    trigPtr: usize,
    trigLen: i32
  ): SnapshotId {
    if (this.snapCount >= this.snapCap) {
      let nc: i32 = this.snapCap * 2;
      let nCp: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
      let nCl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nTp: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
      let nTl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nGp: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
      let nGl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nFs: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nFc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nVs: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nVc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.snapCount; i += 1) {
        nCp[i] = this.commitPtrs[i];
        nCl[i] = this.commitLens[i];
        nTp[i] = this.tsPtrs[i];
        nTl[i] = this.tsLens[i];
        nGp[i] = this.trigPtrs[i];
        nGl[i] = this.trigLens[i];
        nFs[i] = this.fileStarts[i];
        nFc[i] = this.fileCounts[i];
        nVs[i] = this.verdictStarts[i];
        nVc[i] = this.verdictCounts[i];
      }
      this.commitPtrs = nCp;
      this.commitLens = nCl;
      this.tsPtrs = nTp;
      this.tsLens = nTl;
      this.trigPtrs = nGp;
      this.trigLens = nGl;
      this.fileStarts = nFs;
      this.fileCounts = nFc;
      this.verdictStarts = nVs;
      this.verdictCounts = nVc;
      this.snapCap = nc;
    }
    let idx: i32 = this.snapCount;
    this.commitPtrs[idx] = commitPtr;
    this.commitLens[idx] = commitLen;
    this.tsPtrs[idx] = tsPtr;
    this.tsLens[idx] = tsLen;
    this.trigPtrs[idx] = trigPtr;
    this.trigLens[idx] = trigLen;
    this.fileStarts[idx] = this.filePoolLen;
    this.fileCounts[idx] = 0;
    this.verdictStarts[idx] = this.verdictPoolLen;
    this.verdictCounts[idx] = 0;
    this.snapCount = idx + 1;
    return idx as SnapshotId;
  }

  addChangedFile(snapId: SnapshotId, pathPtr: usize, pathLen: i32): void {
    let sid: i32 = snapId as i32;
    if (sid != this.snapCount - 1) return;
    if (this.filePoolLen >= this.filePoolCap) {
      let nc: i32 = this.filePoolCap * 2;
      let np: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
      let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.filePoolLen; i += 1) { np[i] = this.filePtrs[i]; nl[i] = this.fileLens[i]; }
      this.filePtrs = np;
      this.fileLens = nl;
      this.filePoolCap = nc;
    }
    this.filePtrs[this.filePoolLen] = pathPtr;
    this.fileLens[this.filePoolLen] = pathLen;
    this.filePoolLen += 1;
    this.fileCounts[sid] += 1;
  }

  addVerdict(
    snapId: SnapshotId,
    entityId: i32,
    status: VerdictStatus,
    safetyMargin: f64,
    hasMargin: bool
  ): void {
    let sid: i32 = snapId as i32;
    if (sid != this.snapCount - 1) return;
    if (this.verdictPoolLen >= this.verdictPoolCap) {
      let nc: i32 = this.verdictPoolCap * 2;
      let nE: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nS: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nM: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nH: ptr<u8> = stdAlloc(nc) as ptr<u8>;
      for (let i: i32 = 0; i < this.verdictPoolLen; i += 1) {
        nE[i] = this.vEntities[i];
        nS[i] = this.vStatuses[i];
        nM[i] = this.vMargins[i];
        nH[i] = this.vHasMargins[i];
      }
      this.vEntities = nE;
      this.vStatuses = nS;
      this.vMargins = nM;
      this.vHasMargins = nH;
      this.verdictPoolCap = nc;
    }
    let idx: i32 = this.verdictPoolLen;
    this.vEntities[idx] = entityId;
    this.vStatuses[idx] = status as i32;
    this.vMargins[idx] = safetyMargin;
    this.vHasMargins[idx] = (1 if hasMargin else 0) as u8;
    this.verdictPoolLen = idx + 1;
    this.verdictCounts[sid] += 1;
  }

  blameMarginRegression(entityId: i32, minMarginThreshold: f64): ptr<MarginRegressionBlame> {
    let blame: ptr<MarginRegressionBlame> = stdAlloc(sizeof(MarginRegressionBlame) as i32) as ptr<MarginRegressionBlame>;
    blame.found = false;
    blame.entityId = entityId;
    blame.regressedAtSnapshot = (-1) as SnapshotId;
    blame.commitPtr = 0;
    blame.commitLen = 0;
    blame.timestampPtr = 0;
    blame.timestampLen = 0;
    blame.hasPreviousMargin = false;
    blame.previousMargin = 0.0;
    blame.hasNewMargin = false;
    blame.newMargin = 0.0;
    blame.newStatus = VerdictStatus.Unknown;
    blame.suspectFileStart = 0;
    blame.suspectFileCount = 0;

    let prevMargin: f64 = 0.0;
    let hasPrev: bool = false;
    let wasHealthy: bool = true;

    for (let s: i32 = 0; s < this.snapCount; s += 1) {
      let vStart: i32 = this.verdictStarts[s];
      let vCount: i32 = this.verdictCounts[s];
      let vIdx: i32 = -1;
      for (let k: i32 = 0; k < vCount; k += 1) {
        if (this.vEntities[vStart + k] == entityId) {
          vIdx = vStart + k;
          break;
        }
      }
      if (vIdx < 0) continue;

      let hasM: bool = this.vHasMargins[vIdx] != (0u8);
      let m: f64 = this.vMargins[vIdx];
      let st: VerdictStatus = this.vStatuses[vIdx] as VerdictStatus;
      let marginBreached: bool = hasM && m < minMarginThreshold;
      let statusViolated: bool = st == VerdictStatus.Violated;

      if ((marginBreached || statusViolated) && wasHealthy) {
        blame.found = true;
        blame.regressedAtSnapshot = s as SnapshotId;
        blame.commitPtr = this.commitPtrs[s];
        blame.commitLen = this.commitLens[s];
        blame.timestampPtr = this.tsPtrs[s];
        blame.timestampLen = this.tsLens[s];
        blame.hasPreviousMargin = hasPrev;
        blame.previousMargin = prevMargin;
        blame.hasNewMargin = hasM;
        blame.newMargin = m;
        blame.newStatus = st;
        blame.suspectFileStart = this.fileStarts[s];
        blame.suspectFileCount = this.fileCounts[s];
        return blame;
      }

      if (hasM) {
        prevMargin = m;
        hasPrev = true;
      }
      wasHealthy = !marginBreached && !statusViolated;
    }
    return blame;
  }

  serializeJsonl(buf: ptr<StdBuf>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    for (let s: i32 = 0; s < this.snapCount; s += 1) {
      if (s > 0) stdBufByte(bPtr, 10);
      stdBufStr(bPtr, "{\"commitSha\":\"" as ptr<u8>);
      if (this.commitPtrs[s] != 0 && this.commitLens[s] > 0) stdBufSlice(bPtr, this.commitPtrs[s], this.commitLens[s]);
      stdBufStr(bPtr, "\",\"timestampIso\":\"" as ptr<u8>);
      if (this.tsPtrs[s] != 0 && this.tsLens[s] > 0) stdBufSlice(bPtr, this.tsPtrs[s], this.tsLens[s]);
      stdBufStr(bPtr, "\",\"verdictCount\":" as ptr<u8>);
      stdBufI32(bPtr, this.verdictCounts[s]);
      stdBufByte(bPtr, 125);
    }
    return stdBufLen(bPtr) - startLen;
  }
}

export enum AllenRelation {
  Before = 0,
  Meets = 1,
  Overlaps = 2,
  Starts = 3,
  During = 4,
  Finishes = 5,
  Equals = 6,
  WithinDeadline = 7,
}

export struct TimeInterval {
  start: i32;
  end: i32;
}

@no_gc
export function allenSatisfies(a: TimeInterval, rel: AllenRelation, b: TimeInterval): bool {
  if (a.start > a.end || b.start > b.end) return false;
  let ok: bool = false;
  switch (rel) {
    Before => { ok = a.end < b.start; },
    Meets => { ok = a.end == b.start; },
    Overlaps => { ok = a.start < b.start && a.end > b.start && a.end < b.end; },
    Starts => { ok = a.start == b.start && a.end < b.end; },
    During => { ok = a.start > b.start && a.end < b.end; },
    Finishes => { ok = a.start > b.start && a.end == b.end; },
    Equals => { ok = a.start == b.start && a.end == b.end; },
    WithinDeadline => { ok = a.start <= b.start && a.end <= b.end; },
  }
  return ok;
}

export struct TemporalBridge {
  oct: ptr<Octagon>;
  maxIntervals: i32;
  regionCount: i32;
  regionSyms: ptr<i32>;

  // SoA temporal constraint log
  cCount: i32;
  cCap: i32;
  cSrc: ptr<i32>;
  cTgt: ptr<i32>;
  cRel: ptr<i32>;
  cMinDelay: ptr<i32>;
  cMaxDelay: ptr<i32>;

  create(maxIntervals: i32): ptr<TemporalBridge> {
    let mi: i32 = maxIntervals if maxIntervals > 8 else 32;
    let tb: ptr<TemporalBridge> = stdAlloc(sizeof(TemporalBridge) as i32) as ptr<TemporalBridge>;
    tb.maxIntervals = mi;
    tb.oct = octNew(mi * 2) as ptr<Octagon>;
    tb.regionCount = 0;
    tb.regionSyms = stdAlloc(mi * 4) as ptr<i32>;
    tb.cCap = mi * 4;
    tb.cCount = 0;
    tb.cSrc = stdAlloc(tb.cCap * 4) as ptr<i32>;
    tb.cTgt = stdAlloc(tb.cCap * 4) as ptr<i32>;
    tb.cRel = stdAlloc(tb.cCap * 4) as ptr<i32>;
    tb.cMinDelay = stdAlloc(tb.cCap * 4) as ptr<i32>;
    tb.cMaxDelay = stdAlloc(tb.cCap * 4) as ptr<i32>;
    return tb;
  }

  internRegion(symId: i32): i32 {
    for (let i: i32 = 0; i < this.regionCount; i += 1) {
      if (this.regionSyms[i] == symId) return i;
    }
    if (this.regionCount >= this.maxIntervals) return -1;
    let idx: i32 = this.regionCount;
    this.regionSyms[idx] = symId;
    this.regionCount = idx + 1;
    let vStart: i32 = idx * 2;
    let vEnd: i32 = vStart + 1;
    // Invariant: start <= end  <==>  start - end <= 0
    octAddDiff(this.oct as usize, vStart, vEnd, 0);
    return idx;
  }

  setBounds(symId: i32, startMin: i32, startMax: i32, endMin: i32, endMax: i32): bool {
    let idx: i32 = this.internRegion(symId);
    if (idx < 0) return false;
    let oPtr: usize = this.oct as usize;
    let vStart: i32 = idx * 2;
    let vEnd: i32 = vStart + 1;
    octAddLower(oPtr, vStart, startMin);
    octAddUpper(oPtr, vStart, startMax);
    octAddLower(oPtr, vEnd, endMin);
    octAddUpper(oPtr, vEnd, endMax);
    return true;
  }

  addConstraint(
    rel: AllenRelation,
    srcSymId: i32,
    tgtSymId: i32,
    minDelay: i32,
    maxDelay: i32
  ): bool {
    let ia: i32 = this.internRegion(srcSymId);
    let ib: i32 = this.internRegion(tgtSymId);
    if (ia < 0 || ib < 0) return false;
    let oPtr: usize = this.oct as usize;
    let aS: i32 = ia * 2;
    let aE: i32 = aS + 1;
    let bS: i32 = ib * 2;
    let bE: i32 = bS + 1;

    switch (rel) {
      Before => {
        // minDelay <= bS - aE <= maxDelay  ==>  aE - bS <= -minDelay && bS - aE <= maxDelay
        octAddDiff(oPtr, aE, bS, -minDelay);
        octAddDiff(oPtr, bS, aE, maxDelay);
      },
      Meets => {
        // aE == bS
        octAddDiff(oPtr, aE, bS, 0);
        octAddDiff(oPtr, bS, aE, 0);
      },
      Overlaps => {
        // aS + 1 <= bS, bS + 1 <= aE, aE + 1 <= bE
        octAddDiff(oPtr, aS, bS, -1);
        octAddDiff(oPtr, bS, aE, -1);
        octAddDiff(oPtr, aE, bE, -1);
      },
      Starts => {
        // aS == bS && aE <= bE - 1
        octAddDiff(oPtr, aS, bS, 0);
        octAddDiff(oPtr, bS, aS, 0);
        octAddDiff(oPtr, aE, bE, -1);
      },
      During => {
        // bS <= aS && aE <= bE && (bE - aS <= maxDelay)
        octAddDiff(oPtr, bS, aS, 0);
        octAddDiff(oPtr, aE, bE, 0);
        if (maxDelay < 100000000) octAddDiff(oPtr, bE, aS, maxDelay);
      },
      Finishes => {
        // bS + 1 <= aS && aE == bE
        octAddDiff(oPtr, bS, aS, -1);
        octAddDiff(oPtr, aE, bE, 0);
        octAddDiff(oPtr, bE, aE, 0);
      },
      Equals => {
        octAddDiff(oPtr, aS, bS, 0);
        octAddDiff(oPtr, bS, aS, 0);
        octAddDiff(oPtr, aE, bE, 0);
        octAddDiff(oPtr, bE, aE, 0);
      },
      WithinDeadline => {
        // minDelay <= bE - aS <= maxDelay
        octAddDiff(oPtr, aS, bE, -minDelay);
        octAddDiff(oPtr, bE, aS, maxDelay);
      },
    }

    if (this.cCount < this.cCap) {
      let ci: i32 = this.cCount;
      this.cSrc[ci] = srcSymId;
      this.cTgt[ci] = tgtSymId;
      this.cRel[ci] = rel as i32;
      this.cMinDelay[ci] = minDelay;
      this.cMaxDelay[ci] = maxDelay;
      this.cCount = ci + 1;
    }
    return true;
  }

  checkConsistent(): bool {
    return octClose(this.oct as usize);
  }

  projectFromOntology(onto: ptr<OntologyModel>, occupiesRelId: i32): i32 {
    if ((onto as usize) == 0 || occupiesRelId <= 0) return 0;
    let dl: DatalogEngine = (onto.dlPtr as DatalogEngine);
    let projected: i32 = 0;
    for (let i: i32 = 0; i < dl.factCount; i += 1) {
      let f: DlFact = ((dl.factsPtr + ((i * 32) as usize)) as DlFact);
      if (f.pred == occupiesRelId && f.arg1 > 0 && f.arg2 > 0) {
        if (this.addConstraint(AllenRelation.Equals, f.arg1, f.arg2, 0, 0)) {
          projected += 1;
        }
      }
    }
    return projected;
  }

  getMaxEnd(symId: i32): i32 {
    let idx: i32 = this.internRegion(symId);
    if (idx < 0) return 0;
    return octUpperBound(this.oct as usize, idx * 2 + 1);
  }

  getMinStart(symId: i32): i32 {
    let idx: i32 = this.internRegion(symId);
    if (idx < 0) return 0;
    let oPtr: usize = this.oct as usize;
    let vStart: i32 = idx * 2;
    let raw: i32 = octGet(oPtr, vStart * 2, vStart * 2 + 1);
    return -(raw / 2) if raw >= 0 else -((raw - 1) / 2);
  }
}

// ============================================================================
// 7. Packed SoA Axiom Store & Binary MSOS Warm-Start Snapshot
//    (warm_start_snapshot.ts)
// ============================================================================

export enum WarmStartAxiomTag {
  ClassDecl = 1,
  IndDecl = 2,
  ObjPropDecl = 3,
  DataPropDecl = 4,
  SubClassOf = 5,
  ClassAssert = 6,
  ObjPropAssert = 7,
  DataPropAssert = 8,
}

const MSOS_HEADER_BYTES: i32 = 16;
const MSOS_VERSION_V2: i32 = 2;

@no_gc
export function fnv1a32Bytes(dataPtr: usize, len: i32): u32 {
  let h: u32 = 0x811c9dc5 as u32;
  for (let i: i32 = 0; i < len; i += 1) {
    h = h ^ (load<u8>(dataPtr + (i as usize)) as u32);
    h = h * (0x01000193 as u32);
  }
  return h;
}

@no_gc
function readU32LE(p: usize): u32 {
  let b0: u32 = load<u8>(p) as u32;
  let b1: u32 = load<u8>(p + 1) as u32;
  let b2: u32 = load<u8>(p + 2) as u32;
  let b3: u32 = load<u8>(p + 3) as u32;
  return b0 | (b1 << (8u32)) | (b2 << (16u32)) | (b3 << (24u32));
}

@no_gc
export function verifyWarmStartSnapshotBytes(dataPtr: usize, dataLen: i32): bool {
  if (dataPtr == 0 || dataLen < MSOS_HEADER_BYTES) return false;
  if (load<u8>(dataPtr) != (0x4d as u8) ||
      load<u8>(dataPtr + 1) != (0x53 as u8) ||
      load<u8>(dataPtr + 2) != (0x4f as u8) ||
      load<u8>(dataPtr + 3) != (0x53 as u8)) {
    return false;
  }
  let ver: i32 = readU32LE(dataPtr + 4) as i32;
  if (ver != MSOS_VERSION_V2) return false;
  let payloadLen: i32 = readU32LE(dataPtr + 8) as i32;
  if (payloadLen < 0 || dataLen - MSOS_HEADER_BYTES != payloadLen) return false;
  let expectedCsum: u32 = readU32LE(dataPtr + 12);
  let actualCsum: u32 = fnv1a32Bytes(dataPtr + (MSOS_HEADER_BYTES as usize), payloadLen);
  return actualCsum == expectedCsum;
}

export struct PackedSoAAxiomStore {
  interner: ptr<StringInterner>;
  cap: i32;
  count: i32;
  liveCount: i32;
  typeCodes: ptr<i32>;
  subjectIds: ptr<i32>;
  predicateIds: ptr<i32>;
  objectIds: ptr<i32>;
  flagsArr: ptr<i32>;
  extraArr: ptr<i32>;
  partitions: ptr<i32>;
  tombstones: ptr<u8>;

  create(initCap: i32): ptr<PackedSoAAxiomStore> {
    let c: i32 = initCap if initCap > 16 else 64;
    let s: ptr<PackedSoAAxiomStore> = stdAlloc(sizeof(PackedSoAAxiomStore) as i32) as ptr<PackedSoAAxiomStore>;
    s.interner = stringInternerNew(0, 128, 4096) as ptr<StringInterner>;
    s.cap = c;
    s.count = 0;
    s.liveCount = 0;
    s.typeCodes = stdAlloc(c * 4) as ptr<i32>;
    s.subjectIds = stdAlloc(c * 4) as ptr<i32>;
    s.predicateIds = stdAlloc(c * 4) as ptr<i32>;
    s.objectIds = stdAlloc(c * 4) as ptr<i32>;
    s.flagsArr = stdAlloc(c * 4) as ptr<i32>;
    s.extraArr = stdAlloc(c * 4) as ptr<i32>;
    s.partitions = stdAlloc(c * 4) as ptr<i32>;
    s.tombstones = stdAlloc(c) as ptr<u8>;
    return s;
  }

  intern(p: usize, len: i32): i32 {
    if (p == 0 || len <= 0) return 0;
    let raw: i32 = stringInternerIntern(this.interner as usize, p, len);
    return raw + 1 if raw >= 0 else 0;
  }

  termPtr(id: i32): usize {
    return stringInternerPtr(this.interner as usize, id - 1) if id > 0 else 0;
  }

  termLen(id: i32): i32 {
    return stringInternerLen(this.interner as usize, id - 1) if id > 0 else 0;
  }

  ensureCap(): void {
    if (this.count < this.cap) return;
    let nc: i32 = this.cap * 2;
    let nTc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nS: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nP: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nF: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nE: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nPa: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nT: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    for (let i: i32 = 0; i < this.count; i += 1) {
      nTc[i] = this.typeCodes[i];
      nS[i] = this.subjectIds[i];
      nP[i] = this.predicateIds[i];
      nO[i] = this.objectIds[i];
      nF[i] = this.flagsArr[i];
      nE[i] = this.extraArr[i];
      nPa[i] = this.partitions[i];
      nT[i] = this.tombstones[i];
    }
    this.typeCodes = nTc;
    this.subjectIds = nS;
    this.predicateIds = nP;
    this.objectIds = nO;
    this.flagsArr = nF;
    this.extraArr = nE;
    this.partitions = nPa;
    this.tombstones = nT;
    this.cap = nc;
  }

  insertRowIds(
    typeCode: i32,
    sId: i32,
    pId: i32,
    oId: i32,
    flags: i32,
    extra: i32,
    partitionId: i32
  ): i32 {
    this.ensureCap();
    let idx: i32 = this.count;
    this.typeCodes[idx] = typeCode;
    this.subjectIds[idx] = sId;
    this.predicateIds[idx] = pId;
    this.objectIds[idx] = oId;
    this.flagsArr[idx] = flags;
    this.extraArr[idx] = extra;
    this.partitions[idx] = partitionId;
    this.tombstones[idx] = 0u8;
    this.count = idx + 1;
    this.liveCount += 1;
    return idx;
  }

  retractPartition(partitionId: i32): i32 {
    let retracted: i32 = 0;
    for (let i: i32 = 0; i < this.count; i += 1) {
      if (this.tombstones[i] == (0u8) && this.partitions[i] == partitionId) {
        this.tombstones[i] = 1u8;
        this.liveCount -= 1;
        retracted += 1;
      }
    }
    return retracted;
  }

  compact(): i32 {
    let dead: i32 = this.count - this.liveCount;
    if (dead <= 0) return 0;
    let w: i32 = 0;
    for (let r: i32 = 0; r < this.count; r += 1) {
      if (this.tombstones[r] != (0u8)) continue;
      this.typeCodes[w] = this.typeCodes[r];
      this.subjectIds[w] = this.subjectIds[r];
      this.predicateIds[w] = this.predicateIds[r];
      this.objectIds[w] = this.objectIds[r];
      this.flagsArr[w] = this.flagsArr[r];
      this.extraArr[w] = this.extraArr[r];
      this.partitions[w] = this.partitions[r];
      this.tombstones[w] = 0u8;
      w += 1;
    }
    this.count = w;
    this.liveCount = w;
    return dead;
  }

  queryBySubject(sId: i32, outRows: ptr<i32>, maxOut: i32): i32 {
    let n: i32 = 0;
    for (let i: i32 = 0; i < this.count && n < maxOut; i += 1) {
      if (this.tombstones[i] == (0u8) && this.subjectIds[i] == sId) {
        outRows[n] = i;
        n += 1;
      }
    }
    return n;
  }

  memoryBytes(): i32 {
    return this.cap * 24;
  }
}

export struct WarmStartSnapshot {
  version: i32;
  workspaceHashPtr: usize;
  workspaceHashLen: i32;
  checksum: u32;
  store: ptr<PackedSoAAxiomStore>;
  entities: ptr<i32>;
  entityCount: i32;
  entityCap: i32;

  // Closure tables: classSuperClosure & individualTypes in SoA pools
  closureKeys: ptr<i32>;
  closureStarts: ptr<i32>;
  closureCounts: ptr<i32>;
  closureLen: i32;
  closureCap: i32;
  closurePool: ptr<i32>;
  closurePoolLen: i32;
  closurePoolCap: i32;

  indKeys: ptr<i32>;
  indStarts: ptr<i32>;
  indCounts: ptr<i32>;
  indLen: i32;
  indCap: i32;
  indPool: ptr<i32>;
  indPoolLen: i32;
  indPoolCap: i32;

  create(wsHashPtr: usize, wsHashLen: i32): ptr<WarmStartSnapshot> {
    let ws: ptr<WarmStartSnapshot> = stdAlloc(sizeof(WarmStartSnapshot) as i32) as ptr<WarmStartSnapshot>;
    ws.version = MSOS_VERSION_V2;
    ws.workspaceHashPtr = wsHashPtr;
    ws.workspaceHashLen = wsHashLen;
    ws.checksum = 0u32;
    ws.store = PackedSoAAxiomStore.create(64);
    ws.entityCap = 128;
    ws.entityCount = 0;
    ws.entities = stdAlloc(ws.entityCap * 4) as ptr<i32>;

    ws.closureCap = 64;
    ws.closureLen = 0;
    ws.closureKeys = stdAlloc(ws.closureCap * 4) as ptr<i32>;
    ws.closureStarts = stdAlloc(ws.closureCap * 4) as ptr<i32>;
    ws.closureCounts = stdAlloc(ws.closureCap * 4) as ptr<i32>;
    ws.closurePoolCap = 256;
    ws.closurePoolLen = 0;
    ws.closurePool = stdAlloc(ws.closurePoolCap * 4) as ptr<i32>;

    ws.indCap = 64;
    ws.indLen = 0;
    ws.indKeys = stdAlloc(ws.indCap * 4) as ptr<i32>;
    ws.indStarts = stdAlloc(ws.indCap * 4) as ptr<i32>;
    ws.indCounts = stdAlloc(ws.indCap * 4) as ptr<i32>;
    ws.indPoolCap = 256;
    ws.indPoolLen = 0;
    ws.indPool = stdAlloc(ws.indPoolCap * 4) as ptr<i32>;
    return ws;
  }

  intern(p: usize, len: i32): i32 {
    return this.store.intern(p, len);
  }

  addEntity(iriPtr: usize, iriLen: i32): i32 {
    let id: i32 = this.intern(iriPtr, iriLen);
    if (id <= 0) return 0;
    if (this.entityCount >= this.entityCap) {
      let nc: i32 = this.entityCap * 2;
      let ne: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.entityCount; i += 1) ne[i] = this.entities[i];
      this.entities = ne;
      this.entityCap = nc;
    }
    this.entities[this.entityCount] = id;
    this.entityCount += 1;
    return id;
  }

  addSimpleAxiom(
    tag: WarmStartAxiomTag,
    aPtr: usize,
    aLen: i32,
    bPtr: usize,
    bLen: i32,
    cPtr: usize,
    cLen: i32,
    srcPtr: usize,
    srcLen: i32
  ): i32 {
    let aId: i32 = this.intern(aPtr, aLen);
    let bId: i32 = this.intern(bPtr, bLen);
    let cId: i32 = this.intern(cPtr, cLen);
    let srcId: i32 = this.intern(srcPtr, srcLen);
    return this.store.insertRowIds(tag as i32, aId, bId, cId, 0, srcId, 0);
  }

  addSuperClosureEntry(clsId: i32, supers: ptr<i32>, supCount: i32): void {
    if (this.closureLen >= this.closureCap) return;
    if (this.closurePoolLen + supCount > this.closurePoolCap) return;
    let start: i32 = this.closurePoolLen;
    for (let i: i32 = 0; i < supCount; i += 1) this.closurePool[start + i] = supers[i];
    this.closurePoolLen = start + supCount;
    this.closureKeys[this.closureLen] = clsId;
    this.closureStarts[this.closureLen] = start;
    this.closureCounts[this.closureLen] = supCount;
    this.closureLen += 1;
  }

  addIndividualTypeEntry(indId: i32, types: ptr<i32>, typeCount: i32): void {
    if (this.indLen >= this.indCap) return;
    if (this.indPoolLen + typeCount > this.indPoolCap) return;
    let start: i32 = this.indPoolLen;
    for (let i: i32 = 0; i < typeCount; i += 1) this.indPool[start + i] = types[i];
    this.indPoolLen = start + typeCount;
    this.indKeys[this.indLen] = indId;
    this.indStarts[this.indLen] = start;
    this.indCounts[this.indLen] = typeCount;
    this.indLen += 1;
  }

  serializeToBuf(outBuf: ptr<StdBuf>): bool {
    let bPtr: usize = outBuf as usize;
    if (bPtr == 0) return false;
    let headerOff: i32 = stdBufLen(bPtr);

    // 16-byte MSOS header: magic + version(2) + payloadLen(patched) + checksum(patched)
    stdBufByte(bPtr, 0x4d); // 'M'
    stdBufByte(bPtr, 0x53); // 'S'
    stdBufByte(bPtr, 0x4f); // 'O'
    stdBufByte(bPtr, 0x53); // 'S'
    stdBufU32(bPtr, MSOS_VERSION_V2);
    stdBufU32(bPtr, 0);
    stdBufU32(bPtr, 0);

    let payloadStart: i32 = stdBufLen(bPtr);

    // 1. workspaceHash
    let wsLen: i32 = this.workspaceHashLen if this.workspaceHashLen > 0 else 0;
    stdBufU32(bPtr, wsLen);
    if (wsLen > 0 && this.workspaceHashPtr != 0) {
      stdBufSlice(bPtr, this.workspaceHashPtr, wsLen);
    }

    // 2. string table (1-based IDs 1..si.count)
    let si: ptr<StringInterner> = this.store.interner;
    let strCount: i32 = si.count;
    stdBufU32(bPtr, strCount);
    for (let id: i32 = 0; id < strCount; id += 1) {
      let sp: usize = stringInternerPtr(si as usize, id);
      let sl: i32 = stringInternerLen(si as usize, id);
      stdBufU32(bPtr, sl);
      if (sl > 0) stdBufSlice(bPtr, sp, sl);
    }

    // 3. entities
    stdBufU32(bPtr, this.entityCount);
    for (let i: i32 = 0; i < this.entityCount; i += 1) {
      stdBufU32(bPtr, this.entities[i]);
    }

    // 4. live simple axioms (tag, a, b, c, src)
    stdBufU32(bPtr, this.store.liveCount);
    for (let i: i32 = 0; i < this.store.count; i += 1) {
      if (this.store.tombstones[i] != (0u8)) continue;
      stdBufU32(bPtr, this.store.typeCodes[i]);
      stdBufU32(bPtr, this.store.subjectIds[i]);
      stdBufU32(bPtr, this.store.predicateIds[i]);
      stdBufU32(bPtr, this.store.objectIds[i]);
      stdBufU32(bPtr, this.store.extraArr[i]);
    }

    // 5. complexAxioms JSON tail (empty "[]")
    stdBufU32(bPtr, 2);
    stdBufByte(bPtr, 91);
    stdBufByte(bPtr, 93);

    // 6. classSuperClosure
    stdBufU32(bPtr, this.closureLen);
    for (let i: i32 = 0; i < this.closureLen; i += 1) {
      stdBufU32(bPtr, this.closureKeys[i]);
      let cnt: i32 = this.closureCounts[i];
      let st: i32 = this.closureStarts[i];
      stdBufU32(bPtr, cnt);
      for (let j: i32 = 0; j < cnt; j += 1) {
        stdBufU32(bPtr, this.closurePool[st + j]);
      }
    }

    // 7. individualTypes
    stdBufU32(bPtr, this.indLen);
    for (let i: i32 = 0; i < this.indLen; i += 1) {
      stdBufU32(bPtr, this.indKeys[i]);
      let cnt: i32 = this.indCounts[i];
      let st: i32 = this.indStarts[i];
      stdBufU32(bPtr, cnt);
      for (let j: i32 = 0; j < cnt; j += 1) {
        stdBufU32(bPtr, this.indPool[st + j]);
      }
    }

    let payloadLen: i32 = stdBufLen(bPtr) - payloadStart;
    let payloadPtr: usize = stdBufDataPtr(bPtr) + (payloadStart as usize);
    let csum: u32 = fnv1a32Bytes(payloadPtr, payloadLen);
    this.checksum = csum;
    stdBufPatch32(bPtr, headerOff + 8, payloadLen);
    stdBufPatch32(bPtr, headerOff + 12, csum as i32);
    return true;
  }

  verifyBytes(dataPtr: usize, dataLen: i32): bool {
    return verifyWarmStartSnapshotBytes(dataPtr, dataLen);
  }

  deserializeFromBytes(dataPtr: usize, dataLen: i32): ptr<WarmStartSnapshot> {
    if (!WarmStartSnapshot.verifyBytes(dataPtr, dataLen)) return 0 as ptr<WarmStartSnapshot>;
    let end: i32 = dataLen;
    let off: i32 = MSOS_HEADER_BYTES;

    if (off + 4 > end) return 0 as ptr<WarmStartSnapshot>;
    let wsLen: i32 = readU32LE(dataPtr + (off as usize)) as i32;
    off += 4;
    if (wsLen < 0 || off + wsLen > end) return 0 as ptr<WarmStartSnapshot>;
    let wsCopy: ptr<u8> = stdAlloc(wsLen + 1) as ptr<u8>;
    for (let i: i32 = 0; i < wsLen; i += 1) wsCopy[i] = load<u8>(dataPtr + ((off + i) as usize));
    wsCopy[wsLen] = 0u8;
    off += wsLen;

    let snap: ptr<WarmStartSnapshot> = WarmStartSnapshot.create(wsCopy as usize, wsLen);
    snap.checksum = readU32LE(dataPtr + 12);

    // 2. String table
    if (off + 4 > end) return 0 as ptr<WarmStartSnapshot>;
    let strCount: i32 = readU32LE(dataPtr + (off as usize)) as i32;
    off += 4;
    if (strCount < 0) return 0 as ptr<WarmStartSnapshot>;
    let idMap: ptr<i32> = stdAlloc((strCount + 2) * 4) as ptr<i32>;
    idMap[0] = 0;
    for (let i: i32 = 1; i <= strCount; i += 1) {
      if (off + 4 > end) return 0 as ptr<WarmStartSnapshot>;
      let sl: i32 = readU32LE(dataPtr + (off as usize)) as i32;
      off += 4;
      if (sl < 0 || off + sl > end) return 0 as ptr<WarmStartSnapshot>;
      idMap[i] = snap.intern(dataPtr + (off as usize), sl) if sl > 0 else 0;
      off += sl;
    }

    // 3. Entities
    if (off + 4 > end) return 0 as ptr<WarmStartSnapshot>;
    let entCount: i32 = readU32LE(dataPtr + (off as usize)) as i32;
    off += 4;
    if (entCount < 0 || off + entCount * 4 > end) return 0 as ptr<WarmStartSnapshot>;
    for (let i: i32 = 0; i < entCount; i += 1) {
      let rawId: i32 = readU32LE(dataPtr + (off as usize)) as i32;
      off += 4;
      let mapped: i32 = idMap[rawId] if (rawId > 0 && rawId <= strCount) else 0;
      if (mapped > 0) {
        let p: usize = snap.store.termPtr(mapped);
        let l: i32 = snap.store.termLen(mapped);
        snap.addEntity(p, l);
      }
    }

    // 4. Simple axioms
    if (off + 4 > end) return 0 as ptr<WarmStartSnapshot>;
    let axCount: i32 = readU32LE(dataPtr + (off as usize)) as i32;
    off += 4;
    if (axCount < 0 || off + axCount * 20 > end) return 0 as ptr<WarmStartSnapshot>;
    for (let i: i32 = 0; i < axCount; i += 1) {
      let tag: i32 = readU32LE(dataPtr + (off as usize)) as i32;
      let ra: i32 = readU32LE(dataPtr + ((off + 4) as usize)) as i32;
      let rb: i32 = readU32LE(dataPtr + ((off + 8) as usize)) as i32;
      let rc: i32 = readU32LE(dataPtr + ((off + 12) as usize)) as i32;
      let rsrc: i32 = readU32LE(dataPtr + ((off + 16) as usize)) as i32;
      off += 20;
      let ma: i32 = idMap[ra] if (ra > 0 && ra <= strCount) else 0;
      let mb: i32 = idMap[rb] if (rb > 0 && rb <= strCount) else 0;
      let mc: i32 = idMap[rc] if (rc > 0 && rc <= strCount) else 0;
      let msrc: i32 = idMap[rsrc] if (rsrc > 0 && rsrc <= strCount) else 0;
      snap.store.insertRowIds(tag, ma, mb, mc, 0, msrc, 0);
    }

    // 5. Skip complex tail
    if (off + 4 > end) return snap;
    let complexLen: i32 = readU32LE(dataPtr + (off as usize)) as i32;
    off += 4 + (complexLen if complexLen > 0 else 0);

    // 6. classSuperClosure
    if (off + 4 <= end) {
      let cLen: i32 = readU32LE(dataPtr + (off as usize)) as i32;
      off += 4;
      for (let i: i32 = 0; i < cLen && off + 8 <= end; i += 1) {
        let rawCls: i32 = readU32LE(dataPtr + (off as usize)) as i32;
        let sCnt: i32 = readU32LE(dataPtr + ((off + 4) as usize)) as i32;
        off += 8;
        if (sCnt < 0 || off + sCnt * 4 > end) break;
        let buf: ptr<i32> = stdAlloc((sCnt if sCnt > 0 else 1) * 4) as ptr<i32>;
        for (let j: i32 = 0; j < sCnt; j += 1) {
          let rs: i32 = readU32LE(dataPtr + (off as usize)) as i32;
          off += 4;
          buf[j] = idMap[rs] if (rs > 0 && rs <= strCount) else 0;
        }
        let mc: i32 = idMap[rawCls] if (rawCls > 0 && rawCls <= strCount) else 0;
        snap.addSuperClosureEntry(mc, buf, sCnt);
      }
    }

    // 7. individualTypes
    if (off + 4 <= end) {
      let iLen: i32 = readU32LE(dataPtr + (off as usize)) as i32;
      off += 4;
      for (let i: i32 = 0; i < iLen && off + 8 <= end; i += 1) {
        let rawInd: i32 = readU32LE(dataPtr + (off as usize)) as i32;
        let tCnt: i32 = readU32LE(dataPtr + ((off + 4) as usize)) as i32;
        off += 8;
        if (tCnt < 0 || off + tCnt * 4 > end) break;
        let buf: ptr<i32> = stdAlloc((tCnt if tCnt > 0 else 1) * 4) as ptr<i32>;
        for (let j: i32 = 0; j < tCnt; j += 1) {
          let rt: i32 = readU32LE(dataPtr + (off as usize)) as i32;
          off += 4;
          buf[j] = idMap[rt] if (rt > 0 && rt <= strCount) else 0;
        }
        let mi: i32 = idMap[rawInd] if (rawInd > 0 && rawInd <= strCount) else 0;
        snap.addIndividualTypeEntry(mi, buf, tCnt);
      }
    }

    return snap;
  }

  hydrateOntology(onto: ptr<OntologyModel>): i32 {
    if ((onto as usize) == 0) return 0;
    let op: usize = onto as usize;
    let isAId: i32 = onto.isAPredId;
    let hydrated: i32 = 0;
    for (let i: i32 = 0; i < this.store.count; i += 1) {
      if (this.store.tombstones[i] != (0u8)) continue;
      let tag: WarmStartAxiomTag = this.store.typeCodes[i] as WarmStartAxiomTag;
      let aId: i32 = this.store.subjectIds[i];
      let bId: i32 = this.store.predicateIds[i];
      let cId: i32 = this.store.objectIds[i];
      let oa: i32 = ontoIntern(op, this.store.termPtr(aId), this.store.termLen(aId)) if aId > 0 else 0;
      let ob: i32 = ontoIntern(op, this.store.termPtr(bId), this.store.termLen(bId)) if bId > 0 else 0;
      let oc: i32 = ontoIntern(op, this.store.termPtr(cId), this.store.termLen(cId)) if cId > 0 else 0;
      switch (tag) {
        ClassDecl => { hydrated += 1; },
        IndDecl => { hydrated += 1; },
        ObjPropDecl => { hydrated += 1; },
        DataPropDecl => { hydrated += 1; },
        SubClassOf => { ontoAddSubClass(op, oa, ob); hydrated += 1; },
        ClassAssert => { ontoAddFact(op, isAId, ob, oa, 0, 1); hydrated += 1; },
        ObjPropAssert => { ontoAddFact(op, oa, ob, oc, 0, 1); hydrated += 1; },
        DataPropAssert => { ontoAddFact(op, oa, ob, oc, 0, 1); hydrated += 1; },
      }
    }
    if (onto.reasonerPtr != 0) {
      taxComputeIntervals((onto.reasonerPtr as TypeReasoner).taxPtr);
    }
    return hydrated;
  }
}

