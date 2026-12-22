// SPDX-License-Identifier: AGPL-3.0-or-later
// GC-Free Linear-Memory Incremental Query Engine (Salsa-style demand-driven memoization).
// Features O(1) hash lookup + dense revision table, 3-tier durability, exact byte-verified early-cutoff
// backdating, reverse-dependency dirty BFS, cycle detection & fixed-point iteration, dead-memo revision
// sweep, interned ingredients, tracked-struct per-field backdating, LRU eviction, volatile flush,
// domain/name deps, accumulators, cooperative cancellation, 1-pass slab compaction, & binary QDB1
// snapshot save/hydrate/parallel merge.
import { copyBytes } from "@modelscript/std/mem/bytes";
import { alloc, arenaMark, arenaReset } from "@modelscript/std/mem/arena";

export const QUERY_DUR_LOW: i32 = 0;
export const QUERY_DUR_MED: i32 = 1;
export const QUERY_DUR_HIGH: i32 = 2;

export const QUERY_DEP_INPUT: i32 = 1;
export const QUERY_DEP_MEMO: i32 = 2;
export const QUERY_DEP_DOMAIN: i32 = 3;
export const QUERY_DEP_NAME: i32 = 4;

export const QUERY_CANCELLED: i32 = -3;
export const QUERY_SNAP_MAGIC: i32 = 826426449; // "QDB1" little-endian (0x31424451)
export const QUERY_CYCLE_CONVERGED: i32 = 0;
export const QUERY_CYCLE_CONTINUE: i32 = 1;
export const QUERY_STATUS_HIT: i32 = 0;
export const QUERY_STATUS_MISS: i32 = -1;
export const QUERY_STATUS_PROVISIONAL: i32 = 2;

export const QUERY_CLAIM_CLAIMED: i32 = 1;
export const QUERY_CLAIM_HIT: i32 = 2;
export const QUERY_CLAIM_WAIT: i32 = 3;
export const QUERY_CLAIM_CYCLE: i32 = -2;

const INIT_INPUTS: i32 = 128;
const INIT_MEMOS: i32 = 512;
const INIT_DEPS: i32 = 4096;
const INIT_REV_EDGES: i32 = 4096;
const INIT_ACCUM: i32 = 1024;
const INIT_INTERN: i32 = 256;
const INIT_ENTITIES: i32 = 128;
const MAX_STACK: i32 = 64;
const MAX_FRAME_DEPS: i32 = 64;
const MAX_DOMAINS: i32 = 32;
const NAME_REV_CAP: i32 = 1024;
const NAME_REV_MASK: i32 = 1023;

const INIT_INPUT_HASH: i32 = 512;
const INIT_MEMO_HASH: i32 = 2048;
const DENSE_REV_CAP: i32 = 512;
const TRACKED_FIELD_KEY_BASE: i32 = 262144;

export class QueryInput {
  used: i32;
  keyId: i32;
  valOff: i32;
  valLen: i32;
  valCap: i32;
  hashLo: i32;
  hashHi: i32;
  changedAt: i32;
  durability: i32;
}

export class QueryMemo {
  used: i32;
  queryKind: i32;
  keyId: i32;
  argsHash: i32;
  valOff: i32;
  valLen: i32;
  valCap: i32;
  hashLo: i32;
  hashHi: i32;
  verifiedAt: i32;
  changedAt: i32;
  durability: i32;
  depsStart: i32;
  depsLen: i32;
  depsCap: i32;
  inProgress: i32;
  recomputeCount: i32;
  backdateCount: i32;
  lastUsedTick: i32;
  isVolatile: i32;
  cycleIter: i32;
  cycleStable: i32;
  claimOwner: i32;
  pinned: i32;
}

export class QueryDep {
  depKind: i32;
  depIdx: i32;
}

class QueryRevEdge {
  memoIdx: i32;
  nextEdge: i32;
}

class QueryAccum {
  memoIdx: i32;
  accKind: i32;
  valOff: i32;
  valLen: i32;
  next: i32;
}

class QueryIntern {
  used: i32;
  domain: i32;
  valOff: i32;
  valLen: i32;
  hashLo: i32;
  hashHi: i32;
  touchedAt: i32;
}

class QueryEntity {
  used: i32;
  parentMemo: i32;
  disambig: i32;
  entityId: i32;
  touchedPass: i32;
}

class QueryFrame {
  memoIdx: i32;
  durability: i32;
  depCount: i32;
  depCap: i32;
  depKinds: usize; // i32*[depCap]
  depIdxs: usize;  // i32*[depCap]
  isVolatile: i32;
}

export class QueryDb {
  revision: i32;
  lastChangedLow: i32;
  lastChangedMed: i32;
  lastChangedHigh: i32;
  inputsPtr: usize;
  inputCount: i32;
  inputCap: i32;
  memosPtr: usize;
  memoCount: i32;
  memoCap: i32;
  depsPtr: usize;
  depCount: i32;
  depCap: i32;
  stackPtr: usize;
  stackDepth: i32;
  valSlabPtr: usize;
  valSlabOff: i32;
  valSlabCap: i32;
  compactCount: i32;
  cycleCount: i32;
  inputHashPtr: usize;
  memoHashPtr: usize;
  denseInputRevPtr: usize;
  revEdgesPtr: usize;
  revEdgeCount: i32;
  revEdgeCap: i32;
  inputRevHead: usize;
  memoRevHead: usize;
  domainRevHead: usize;
  nameRevHead: usize;
  dirtyFlags: usize;
  cancelToken: i32;
  cancelledCount: i32;
  lruTick: i32;
  memoLimit: i32;
  liveMemoCount: i32;
  domainRevPtr: usize;
  domainDurPtr: usize;
  nameRevHashPtr: usize;
  nameRevValPtr: usize;
  hits: i32;
  misses: i32;
  durabilitySkips: i32;
  deepVerifies: i32;
  evictions: i32;
  inputHashCap: i32;
  memoHashCap: i32;
  cycleFixedPointCount: i32;
  accumPtr: usize;
  accumCount: i32;
  accumCap: i32;
  accumHead: usize;
  internsPtr: usize;
  internCount: i32;
  internCap: i32;
  entitiesPtr: usize;
  entityCount: i32;
  entityCap: i32;
  deadEntitiesReclaimed: i32;
  slabBudget: i32;
  structureRevision: i32;
  freeMemoHead: i32;
  freeInputHead: i32;
  liveMemoBytes: i32;
  batchDepth: i32;
  batchDirty: i32;
}

@unsafe
export function queryHashLo(dataPtr: usize, len: i32): i32 {
  let h: i32 = -2128831035; // 0x811c9dc5
  for (let i: i32 = 0; i < len; i++) {
    unsafe { h = h ^ (load<u8>(dataPtr + (i as usize)) as i32); }
    h = h * 16777619;
  }
  return h;
}

@unsafe
export function queryHashHi(dataPtr: usize, len: i32): i32 {
  let h: i32 = 971321453;
  for (let i: i32 = 0; i < len; i++) {
    let b: i32;
    unsafe { b = load<u8>(dataPtr + (i as usize)) as i32; }
    h = (h ^ (b + i)) * 2246822519;
  }
  return h ^ (len * 2654435761);
}

function align8(n: i32): i32 {
  let a: i32 = (n + 7) & ~7;
  return 8 if a < 8 else a;
}

@unsafe
function bytesEqual(a: usize, b: usize, len: i32): bool {
  if (len <= 0) return true;
  if (a == 0 || b == 0) return false;
  if (a == b) return true;
  for (let i: i32 = 0; i < len; i++) {
    unsafe { if (load<u8>(a + (i as usize)) != load<u8>(b + (i as usize))) return false; }
  }
  return true;
}

function zeroI32Array(p: usize, count: i32, val: i32): void {
  let arr: i32*;
  unsafe { arr = p as i32*; }
  unsafe { for (let i: i32 = 0; i < count; i++) arr[i] = val; }
}

function inputAt(db: QueryDb, idx: i32): QueryInput {
  unsafe { return (db.inputsPtr + ((idx * sizeof(QueryInput)) as usize)) as QueryInput; }
}

function memoAt(db: QueryDb, idx: i32): QueryMemo {
  unsafe { return (db.memosPtr + ((idx * sizeof(QueryMemo)) as usize)) as QueryMemo; }
}

function depAt(db: QueryDb, idx: i32): QueryDep {
  unsafe { return (db.depsPtr + ((idx * sizeof(QueryDep)) as usize)) as QueryDep; }
}

function revEdgeAt(db: QueryDb, idx: i32): QueryRevEdge {
  unsafe { return (db.revEdgesPtr + ((idx * sizeof(QueryRevEdge)) as usize)) as QueryRevEdge; }
}

function accumAt(db: QueryDb, idx: i32): QueryAccum {
  unsafe { return (db.accumPtr + ((idx * sizeof(QueryAccum)) as usize)) as QueryAccum; }
}

function internAt(db: QueryDb, idx: i32): QueryIntern {
  unsafe { return (db.internsPtr + ((idx * sizeof(QueryIntern)) as usize)) as QueryIntern; }
}

function entityAt(db: QueryDb, idx: i32): QueryEntity {
  unsafe { return (db.entitiesPtr + ((idx * sizeof(QueryEntity)) as usize)) as QueryEntity; }
}

function frameAt(db: QueryDb, idx: i32): QueryFrame {
  unsafe { return (db.stackPtr + ((idx * sizeof(QueryFrame)) as usize)) as QueryFrame; }
}

function findInputIdx(db: QueryDb, keyId: i32): i32 {
  let cap: i32 = db.inputHashCap;
  let mask: i32 = cap - 1;
  let tbl: i32*;
  unsafe { tbl = db.inputHashPtr as i32*; }
  let slot: i32 = (keyId * 2654435761) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32;
    unsafe { e = tbl[slot]; }
    if (e == 0) return -1;
    if (e > 0) {
      let idx: i32 = e - 1;
      let inp: QueryInput = inputAt(db, idx);
      if (inp.used != 0 && inp.keyId == keyId) return idx;
    }
    slot = (slot + 1) & mask;
  }
  return -1;
}

function hashInsertInput(db: QueryDb, keyId: i32, idx: i32): void {
  let cap: i32 = db.inputHashCap;
  let mask: i32 = cap - 1;
  let tbl: i32*;
  unsafe { tbl = db.inputHashPtr as i32*; }
  let slot: i32 = (keyId * 2654435761) & mask;
  let firstTomb: i32 = -1;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32;
    unsafe { e = tbl[slot]; }
    if (e == 0) {
      let dst: i32 = firstTomb if firstTomb >= 0 else slot;
      unsafe { tbl[dst] = idx + 1; }
      return;
    }
    if (e < 0) {
      if (firstTomb < 0) firstTomb = slot;
    } else if (e - 1 == idx) {
      return;
    } else {
      let curInp: QueryInput = inputAt(db, e - 1);
      if (curInp.used != 0 && curInp.keyId == keyId) {
        unsafe { tbl[slot] = idx + 1; }
        return;
      }
    }
    slot = (slot + 1) & mask;
  }
  unsafe { if (firstTomb >= 0) tbl[firstTomb] = idx + 1; }
}

function hashDeleteInput(db: QueryDb, keyId: i32): void {
  let cap: i32 = db.inputHashCap;
  let mask: i32 = cap - 1;
  let tbl: i32*;
  unsafe { tbl = db.inputHashPtr as i32*; }
  let slot: i32 = (keyId * 2654435761) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32;
    unsafe { e = tbl[slot]; }
    if (e == 0) return;
    if (e > 0) {
      let inp: QueryInput = inputAt(db, e - 1);
      if (inp.keyId == keyId) {
        unsafe { tbl[slot] = -1; }
        return;
      }
    }
    slot = (slot + 1) & mask;
  }
}

function memoHashSlot(queryKind: i32, keyId: i32, argsHash: i32, mask: i32): i32 {
  return ((queryKind * 16777619) ^ (keyId * 2654435761) ^ (argsHash * -2048144789)) & mask;
}

function findMemoIdxWith(db: QueryDb, queryKind: i32, keyId: i32, argsHash: i32): i32 {
  let cap: i32 = db.memoHashCap;
  let mask: i32 = cap - 1;
  let tbl: i32*;
  unsafe { tbl = db.memoHashPtr as i32*; }
  let slot: i32 = memoHashSlot(queryKind, keyId, argsHash, mask);
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32;
    unsafe { e = tbl[slot]; }
    if (e == 0) return -1;
    if (e > 0) {
      let idx: i32 = e - 1;
      let m: QueryMemo = memoAt(db, idx);
      if (m.used != 0 && m.queryKind == queryKind && m.keyId == keyId && m.argsHash == argsHash) return idx;
    }
    slot = (slot + 1) & mask;
  }
  return -1;
}

function findMemoIdx(db: QueryDb, queryKind: i32, keyId: i32): i32 {
  return findMemoIdxWith(db, queryKind, keyId, 0);
}

function hashInsertMemoWith(db: QueryDb, queryKind: i32, keyId: i32, argsHash: i32, idx: i32): void {
  let cap: i32 = db.memoHashCap;
  let mask: i32 = cap - 1;
  let tbl: i32*;
  unsafe { tbl = db.memoHashPtr as i32*; }
  let slot: i32 = memoHashSlot(queryKind, keyId, argsHash, mask);
  let firstTomb: i32 = -1;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32;
    unsafe { e = tbl[slot]; }
    if (e == 0) {
      let dst: i32 = firstTomb if firstTomb >= 0 else slot;
      unsafe { tbl[dst] = idx + 1; }
      return;
    }
    if (e < 0) {
      if (firstTomb < 0) firstTomb = slot;
    } else if (e - 1 == idx) {
      return;
    } else {
      let curM: QueryMemo = memoAt(db, e - 1);
      if (curM.used != 0 && curM.queryKind == queryKind && curM.keyId == keyId && curM.argsHash == argsHash) {
        unsafe { tbl[slot] = idx + 1; }
        return;
      }
    }
    slot = (slot + 1) & mask;
  }
  unsafe { if (firstTomb >= 0) tbl[firstTomb] = idx + 1; }
}

function hashInsertMemo(db: QueryDb, queryKind: i32, keyId: i32, idx: i32): void {
  hashInsertMemoWith(db, queryKind, keyId, 0, idx);
}

function hashDeleteMemoWith(db: QueryDb, queryKind: i32, keyId: i32, argsHash: i32): void {
  let cap: i32 = db.memoHashCap;
  let mask: i32 = cap - 1;
  let tbl: i32*;
  unsafe { tbl = db.memoHashPtr as i32*; }
  let slot: i32 = memoHashSlot(queryKind, keyId, argsHash, mask);
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32;
    unsafe { e = tbl[slot]; }
    if (e == 0) return;
    if (e > 0) {
      let m: QueryMemo = memoAt(db, e - 1);
      if (m.queryKind == queryKind && m.keyId == keyId && m.argsHash == argsHash) {
        unsafe { tbl[slot] = -1; }
        return;
      }
    }
    slot = (slot + 1) & mask;
  }
}

function hashDeleteMemo(db: QueryDb, queryKind: i32, keyId: i32): void {
  hashDeleteMemoWith(db, queryKind, keyId, 0);
}

function linkRevEdgeDirect(db: QueryDb, depKind: i32, depIdx: i32, memoIdx: i32): void {
  if (depIdx < 0) return;
  let headPtr: i32* = 0 as i32*;
  let maxDep: i32 = 0;
  if (depKind == QUERY_DEP_INPUT) {
    unsafe { headPtr = db.inputRevHead as i32*; }
    maxDep = db.inputCap;
  } else if (depKind == QUERY_DEP_MEMO) {
    unsafe { headPtr = db.memoRevHead as i32*; }
    maxDep = db.memoCap;
  } else if (depKind == QUERY_DEP_DOMAIN) {
    unsafe { headPtr = db.domainRevHead as i32*; }
    maxDep = MAX_DOMAINS;
  } else if (depKind == QUERY_DEP_NAME) {
    unsafe { headPtr = db.nameRevHead as i32*; }
    maxDep = NAME_REV_CAP;
  } else {
    return;
  }
  if (depIdx >= maxDep) return;

  let cur: i32;
  unsafe { cur = headPtr[depIdx]; }
  while (cur >= 0) {
    let re: QueryRevEdge = revEdgeAt(db, cur);
    if (re.memoIdx == memoIdx) return;
    cur = re.nextEdge;
  }
  if (db.revEdgeCount >= db.revEdgeCap) {
    let newCap: i32 = db.revEdgeCap * 2;
    let newBuf: usize = alloc(newCap * sizeof(QueryRevEdge));
    copyBytes(newBuf, db.revEdgesPtr, db.revEdgeCap * sizeof(QueryRevEdge));
    db.revEdgesPtr = newBuf;
    db.revEdgeCap = newCap;
  }
  let eIdx: i32 = db.revEdgeCount;
  db.revEdgeCount += 1;
  let newRe: QueryRevEdge = revEdgeAt(db, eIdx);
  newRe.memoIdx = memoIdx;
  unsafe {
    newRe.nextEdge = headPtr[depIdx];
    headPtr[depIdx] = eIdx;
  }
}

function rebuildIndexesAndRevDeps(db: QueryDb): void {
  zeroI32Array(db.inputHashPtr, db.inputHashCap, 0);
  zeroI32Array(db.memoHashPtr, db.memoHashCap, 0);
  zeroI32Array(db.denseInputRevPtr, DENSE_REV_CAP, 0);
  zeroI32Array(db.inputRevHead, db.inputCap, -1);
  zeroI32Array(db.memoRevHead, db.memoCap, -1);
  zeroI32Array(db.domainRevHead, MAX_DOMAINS, -1);
  zeroI32Array(db.nameRevHead, NAME_REV_CAP, -1);
  db.revEdgeCount = 0;

  let denseRev: i32*;
  unsafe { denseRev = db.denseInputRevPtr as i32*; }
  for (let i: i32 = 0; i < db.inputCount; i++) {
    let inp: QueryInput = inputAt(db, i);
    if (inp.used != 0) {
      hashInsertInput(db, inp.keyId, i);
      if (inp.keyId >= 0 && inp.keyId < DENSE_REV_CAP) {
        unsafe { denseRev[inp.keyId] = inp.changedAt; }
      }
    }
  }

  let liveCnt: i32 = 0;
  let liveBytes: i32 = 0;
  let freeInp: i32 = -1;
  for (let i: i32 = db.inputCount - 1; i >= 0; i--) {
    let inp: QueryInput = inputAt(db, i);
    if (inp.used == 0) {
      inp.valOff = freeInp;
      freeInp = i;
    }
  }
  db.freeInputHead = freeInp;

  let freeM: i32 = -1;
  let dirty: u8*;
  unsafe { dirty = db.dirtyFlags as u8*; }
  let accHeads: i32*;
  unsafe { accHeads = db.accumHead as i32*; }
  unsafe { for (let i: i32 = 0; i < db.memoCap; i++) accHeads[i] = -1; }
  for (let i: i32 = 0; i < db.memoCount; i++) {
    unsafe { dirty[i] = 0; }
    let m: QueryMemo = memoAt(db, i);
    if (m.used != 0) {
      liveCnt += 1;
      liveBytes += m.valLen;
      hashInsertMemoWith(db, m.queryKind, m.keyId, m.argsHash, i);
      for (let d: i32 = 0; d < m.depsLen; d++) {
        let dep: QueryDep = depAt(db, m.depsStart + d);
        linkRevEdgeDirect(db, dep.depKind, dep.depIdx, i);
      }
    } else {
      m.depsStart = freeM;
      freeM = i;
    }
  }
  db.freeMemoHead = freeM;
  db.liveMemoBytes = liveBytes;
  for (let a: i32 = 0; a < db.accumCount; a++) {
    let acc: QueryAccum = accumAt(db, a);
    if (acc.memoIdx >= 0 && acc.memoIdx < db.memoCount && memoAt(db, acc.memoIdx).used != 0) {
      unsafe {
        acc.next = accHeads[acc.memoIdx];
        accHeads[acc.memoIdx] = a;
      }
    } else {
      acc.memoIdx = -1;
      acc.next = -1;
    }
  }
  db.liveMemoCount = liveCnt;
}

function growInputs(db: QueryDb, minCap: i32): void {
  let newCap: i32 = db.inputCap;
  while (newCap < minCap) newCap *= 2;
  let newHashCap: i32 = db.inputHashCap;
  while (newHashCap < newCap * 4) newHashCap *= 2;

  let newInputs: usize = alloc(newCap * sizeof(QueryInput));
  copyBytes(newInputs, db.inputsPtr, db.inputCount * sizeof(QueryInput));
  db.inputsPtr = newInputs;
  db.inputCap = newCap;

  db.inputHashPtr = alloc(newHashCap * 4);
  db.inputHashCap = newHashCap;
  db.inputRevHead = alloc(newCap * 4);
  rebuildIndexesAndRevDeps(db);
}

function growMemos(db: QueryDb, minCap: i32): void {
  let newCap: i32 = db.memoCap;
  while (newCap < minCap) newCap *= 2;
  let newHashCap: i32 = db.memoHashCap;
  while (newHashCap < newCap * 4) newHashCap *= 2;

  let newMemos: usize = alloc(newCap * sizeof(QueryMemo));
  copyBytes(newMemos, db.memosPtr, db.memoCount * sizeof(QueryMemo));
  db.memosPtr = newMemos;
  db.memoCap = newCap;

  db.memoHashPtr = alloc(newHashCap * 4);
  db.memoHashCap = newHashCap;
  db.memoRevHead = alloc(newCap * 4);
  db.dirtyFlags = alloc(newCap);
  db.accumHead = alloc(newCap * 4);
  rebuildIndexesAndRevDeps(db);
}

function growDeps(db: QueryDb, minCap: i32): void {
  let newCap: i32 = db.depCap;
  while (newCap < minCap) newCap *= 2;
  let newDeps: usize = alloc(newCap * sizeof(QueryDep));
  copyBytes(newDeps, db.depsPtr, db.depCount * sizeof(QueryDep));
  db.depsPtr = newDeps;
  db.depCap = newCap;
}

function growInterns(db: QueryDb, minCap: i32): void {
  let newCap: i32 = db.internCap;
  while (newCap < minCap) newCap *= 2;
  let newBuf: usize = alloc(newCap * sizeof(QueryIntern));
  copyBytes(newBuf, db.internsPtr, db.internCount * sizeof(QueryIntern));
  db.internsPtr = newBuf;
  db.internCap = newCap;
}

function growEntities(db: QueryDb, minCap: i32): void {
  let newCap: i32 = db.entityCap;
  while (newCap < minCap) newCap *= 2;
  let newBuf: usize = alloc(newCap * sizeof(QueryEntity));
  copyBytes(newBuf, db.entitiesPtr, db.entityCount * sizeof(QueryEntity));
  db.entitiesPtr = newBuf;
  db.entityCap = newCap;
}

export function queryNew(valSlabBytes: i32): QueryDb {
  let cap: i32 = valSlabBytes if valSlabBytes >= 4096 else 4096;
  let db: QueryDb;
  unsafe { db = alloc(sizeof(QueryDb)) as QueryDb; }
  db.revision = 1;
  db.lastChangedLow = 1;
  db.lastChangedMed = 1;
  db.lastChangedHigh = 1;
  db.inputCap = INIT_INPUTS;
  db.inputsPtr = alloc(INIT_INPUTS * sizeof(QueryInput));
  db.memoCap = INIT_MEMOS;
  db.memosPtr = alloc(INIT_MEMOS * sizeof(QueryMemo));
  db.depCap = INIT_DEPS;
  db.depsPtr = alloc(INIT_DEPS * sizeof(QueryDep));
  db.stackPtr = alloc(MAX_STACK * sizeof(QueryFrame));
  for (let i: i32 = 0; i < MAX_STACK; i++) {
    let fr: QueryFrame = frameAt(db, i);
    fr.depCap = MAX_FRAME_DEPS;
    fr.depKinds = alloc(MAX_FRAME_DEPS * 4);
    fr.depIdxs = alloc(MAX_FRAME_DEPS * 4);
  }
  db.valSlabCap = align8(cap);
  db.valSlabPtr = alloc(db.valSlabCap);
  db.valSlabOff = 0;

  db.inputHashCap = INIT_INPUT_HASH;
  db.inputHashPtr = alloc(INIT_INPUT_HASH * 4);
  db.memoHashCap = INIT_MEMO_HASH;
  db.memoHashPtr = alloc(INIT_MEMO_HASH * 4);
  db.denseInputRevPtr = alloc(DENSE_REV_CAP * 4);
  db.revEdgeCap = INIT_REV_EDGES;
  db.revEdgesPtr = alloc(INIT_REV_EDGES * sizeof(QueryRevEdge));
  db.revEdgeCount = 0;
  db.inputRevHead = alloc(INIT_INPUTS * 4);
  db.memoRevHead = alloc(INIT_MEMOS * 4);
  db.domainRevHead = alloc(MAX_DOMAINS * 4);
  db.nameRevHead = alloc(NAME_REV_CAP * 4);
  zeroI32Array(db.inputRevHead, INIT_INPUTS, -1);
  zeroI32Array(db.memoRevHead, INIT_MEMOS, -1);
  zeroI32Array(db.domainRevHead, MAX_DOMAINS, -1);
  zeroI32Array(db.nameRevHead, NAME_REV_CAP, -1);
  db.dirtyFlags = alloc(INIT_MEMOS);

  db.memoLimit = 0; // 0 = auto-grow unbounded; >0 enables bounded LRU eviction
  db.domainRevPtr = alloc(MAX_DOMAINS * 4);
  zeroI32Array(db.domainRevPtr, MAX_DOMAINS, 1);
  db.domainDurPtr = alloc(MAX_DOMAINS * 4);
  zeroI32Array(db.domainDurPtr, MAX_DOMAINS, QUERY_DUR_LOW);
  db.nameRevHashPtr = alloc(NAME_REV_CAP * 4);
  db.nameRevValPtr = alloc(NAME_REV_CAP * 4);
  zeroI32Array(db.nameRevValPtr, NAME_REV_CAP, 1);

  db.accumCap = INIT_ACCUM;
  db.accumPtr = alloc(INIT_ACCUM * sizeof(QueryAccum));
  db.accumCount = 0;
  db.accumHead = alloc(INIT_MEMOS * 4);
  zeroI32Array(db.accumHead, INIT_MEMOS, -1);

  db.internCap = INIT_INTERN;
  db.internsPtr = alloc(INIT_INTERN * sizeof(QueryIntern));
  db.internCount = 0;

  db.entityCap = INIT_ENTITIES;
  db.entitiesPtr = alloc(INIT_ENTITIES * sizeof(QueryEntity));
  db.entityCount = 0;
  db.deadEntitiesReclaimed = 0;
  db.slabBudget = 0;
  db.structureRevision = 1;
  db.freeMemoHead = -1;
  db.freeInputHead = -1;
  db.liveMemoBytes = 0;
  db.batchDepth = 0;
  db.batchDirty = 0;
  return db;
}

function compactRevEdges(db: QueryDb): void {
  zeroI32Array(db.inputRevHead, db.inputCap, -1);
  zeroI32Array(db.memoRevHead, db.memoCap, -1);
  zeroI32Array(db.domainRevHead, MAX_DOMAINS, -1);
  zeroI32Array(db.nameRevHead, NAME_REV_CAP, -1);
  db.revEdgeCount = 0;
  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used != 0) {
      for (let d: i32 = 0; d < m.depsLen; d++) {
        let dep: QueryDep = depAt(db, m.depsStart + d);
        linkRevEdgeDirect(db, dep.depKind, dep.depIdx, i);
      }
    }
  }
}

@unsafe
export function queryCompact(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  if (db.stackDepth == 0 && db.revEdgeCount > db.memoCount * 4 + 256) {
    compactRevEdges(db);
  }
  let mark: usize = arenaMark();
  let tmpPtr: usize = alloc(db.valSlabCap);
  let newOff: i32 = 0;

  for (let i: i32 = 0; i < db.inputCount; i++) {
    let inp: QueryInput = inputAt(db, i);
    if (inp.used != 0 && inp.valLen > 0) {
      let c: i32 = align8(inp.valLen);
      if (newOff + c <= db.valSlabCap) {
        copyBytes(tmpPtr + (newOff as usize), db.valSlabPtr + (inp.valOff as usize), inp.valLen);
        inp.valOff = newOff;
        inp.valCap = c;
        newOff += c;
      }
    } else if (inp.used != 0) {
      inp.valOff = 0;
      inp.valCap = 0;
    }
  }

  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used != 0 && m.valLen > 0) {
      let c: i32 = align8(m.valLen);
      if (newOff + c <= db.valSlabCap) {
        copyBytes(tmpPtr + (newOff as usize), db.valSlabPtr + (m.valOff as usize), m.valLen);
        m.valOff = newOff;
        m.valCap = c;
        newOff += c;
      }
    } else if (m.used != 0) {
      m.valOff = 0;
      m.valCap = 0;
    }
  }

  for (let a: i32 = 0; a < db.accumCount; a++) {
    let acc: QueryAccum = accumAt(db, a);
    if (acc.memoIdx >= 0 && acc.memoIdx < db.memoCount && memoAt(db, acc.memoIdx).used != 0 && acc.valLen > 0) {
      let c: i32 = align8(acc.valLen);
      if (newOff + c <= db.valSlabCap) {
        copyBytes(tmpPtr + (newOff as usize), db.valSlabPtr + (acc.valOff as usize), acc.valLen);
        acc.valOff = newOff;
        newOff += c;
      }
    } else {
      acc.memoIdx = -1;
      acc.valOff = 0;
      acc.valLen = 0;
    }
  }

  for (let it: i32 = 0; it < db.internCount; it++) {
    let ent: QueryIntern = internAt(db, it);
    if (ent.used != 0 && ent.valLen > 0) {
      let c: i32 = align8(ent.valLen);
      if (newOff + c <= db.valSlabCap) {
        copyBytes(tmpPtr + (newOff as usize), db.valSlabPtr + (ent.valOff as usize), ent.valLen);
        ent.valOff = newOff;
        newOff += c;
      }
    } else if (ent.used != 0) {
      ent.valOff = 0;
    }
  }

  copyBytes(db.valSlabPtr, tmpPtr, newOff);
  db.valSlabOff = newOff;
  db.compactCount += 1;
  arenaReset(mark);
  return newOff;
}

function allocSlabSlot(db: QueryDb, dataLen: i32): i32 {
  let need: i32 = align8(dataLen);
  if (db.valSlabOff + need > db.valSlabCap) {
    queryCompact(db);
  }
  if (db.valSlabOff + need > db.valSlabCap) {
    let newCap: i32 = db.valSlabCap * 2;
    if (newCap < db.valSlabOff + need) newCap = align8(db.valSlabOff + need + 4096);
    let newSlab: usize = alloc(newCap);
    copyBytes(newSlab, db.valSlabPtr, db.valSlabOff);
    db.valSlabPtr = newSlab;
    db.valSlabCap = newCap;
  }
  let off: i32 = db.valSlabOff;
  db.valSlabOff += need;
  return off;
}

function recordDepOnTopFrame(db: QueryDb, depKind: i32, depIdx: i32, dur: i32): void {
  if (db.stackDepth <= 0) return;
  let fr: QueryFrame = frameAt(db, db.stackDepth - 1);
  if (dur < fr.durability) fr.durability = dur;
  let kinds: i32*;
  unsafe { kinds = fr.depKinds as i32*; }
  let idxs: i32*;
  unsafe { idxs = fr.depIdxs as i32*; }
  for (let i: i32 = 0; i < fr.depCount; i++) {
    unsafe { if (kinds[i] == depKind && idxs[i] == depIdx) return; }
  }
  if (fr.depCount >= fr.depCap) {
    let newCap: i32 = fr.depCap * 2;
    let newKinds: usize = alloc(newCap * 4);
    let newIdxs: usize = alloc(newCap * 4);
    copyBytes(newKinds, fr.depKinds, fr.depCap * 4);
    copyBytes(newIdxs, fr.depIdxs, fr.depCap * 4);
    fr.depKinds = newKinds;
    fr.depIdxs = newIdxs;
    fr.depCap = newCap;
    unsafe {
      kinds = newKinds as i32*;
      idxs = newIdxs as i32*;
    }
  }
  unsafe {
    kinds[fr.depCount] = depKind;
    idxs[fr.depCount] = depIdx;
  }
  fr.depCount += 1;
}

@unsafe
export function querySetInput(
  db: QueryDb,
  keyId: i32,
  dataPtr: usize,
  dataLen: i32,
  durability: i32
): i32 {
  if ((db as usize) == 0) return 0;
  let len: i32 = dataLen if dataLen >= 0 else 0;
  let hLo: i32 = queryHashLo(dataPtr, len);
  let hHi: i32 = queryHashHi(dataPtr, len);
  let idx: i32 = findInputIdx(db, keyId);
  if (idx >= 0) {
    let existing: QueryInput = inputAt(db, idx);
    if (
      existing.valLen == len &&
      existing.hashLo == hLo &&
      existing.hashHi == hHi &&
      existing.durability == durability &&
      bytesEqual(db.valSlabPtr + (existing.valOff as usize), dataPtr, len)
    ) {
      return 0;
    }
  } else {
    if (db.freeInputHead >= 0) {
      idx = db.freeInputHead;
      let fInp: QueryInput = inputAt(db, idx);
      db.freeInputHead = fInp.valOff;
      fInp.valOff = 0;
    } else {
      if (db.inputCount >= db.inputCap) growInputs(db, db.inputCap * 2);
      idx = db.inputCount;
      db.inputCount += 1;
    }
  }

  let inp: QueryInput = inputAt(db, idx);
  inp.used = 1;
  inp.keyId = keyId;
  hashInsertInput(db, keyId, idx);
  if (len > inp.valCap) {
    inp.valOff = allocSlabSlot(db, len);
    inp.valCap = align8(len);
  }
  if (len > 0 && dataPtr != 0) {
    copyBytes(db.valSlabPtr + (inp.valOff as usize), dataPtr, len);
  }
  inp.valLen = len;
  inp.hashLo = hLo;
  inp.hashHi = hHi;

  if (db.batchDepth > 0) {
    if (db.batchDirty == 0) {
      db.revision += 1;
      db.batchDirty = 1;
    }
  } else {
    db.revision += 1;
  }
  let dur: i32 = durability;
  if (dur < QUERY_DUR_LOW) dur = QUERY_DUR_LOW;
  if (dur > QUERY_DUR_HIGH) dur = QUERY_DUR_HIGH;
  inp.durability = dur;
  inp.changedAt = db.revision;
  if (keyId >= 0 && keyId < DENSE_REV_CAP) {
    let denseRev: i32*;
    unsafe { denseRev = db.denseInputRevPtr as i32*; }
    unsafe { denseRev[keyId] = db.revision; }
  }

  db.lastChangedLow = db.revision;
  if (dur >= QUERY_DUR_MED) db.lastChangedMed = db.revision;
  if (dur >= QUERY_DUR_HIGH) db.lastChangedHigh = db.revision;
  return 1;
}

export function queryInputRevision(db: QueryDb, keyId: i32): i32 {
  if ((db as usize) == 0) return 0;
  if (keyId >= 0 && keyId < DENSE_REV_CAP) {
    unsafe { return (db.denseInputRevPtr as i32*)[keyId]; }
  }
  let idx: i32 = findInputIdx(db, keyId);
  return inputAt(db, idx).changedAt if idx >= 0 else 0;
}

@unsafe
export function queryGetInputPtr(db: QueryDb, keyId: i32): usize {
  if ((db as usize) == 0) return 0;
  let idx: i32 = findInputIdx(db, keyId);
  if (idx < 0) return 0;
  let inp: QueryInput = inputAt(db, idx);
  recordDepOnTopFrame(db, QUERY_DEP_INPUT, idx, inp.durability);
  return db.valSlabPtr + (inp.valOff as usize);
}

export function queryGetInputLen(db: QueryDb, keyId: i32): i32 {
  if ((db as usize) == 0) return 0;
  let idx: i32 = findInputIdx(db, keyId);
  if (idx < 0) return 0;
  return inputAt(db, idx).valLen;
}

function trackedFieldKey(entityId: i32, fieldIdx: i32): i32 {
  return TRACKED_FIELD_KEY_BASE + (((entityId * 64) + (fieldIdx & 63)) & 262143);
}

export function querySetField(
  db: QueryDb,
  entityId: i32,
  fieldIdx: i32,
  dataPtr: usize,
  dataLen: i32,
  durability: i32
): i32 {
  return querySetInput(db, trackedFieldKey(entityId, fieldIdx), dataPtr, dataLen, durability);
}

export function queryGetFieldPtr(db: QueryDb, entityId: i32, fieldIdx: i32): usize {
  return queryGetInputPtr(db, trackedFieldKey(entityId, fieldIdx));
}

export function queryGetFieldLen(db: QueryDb, entityId: i32, fieldIdx: i32): i32 {
  return queryGetInputLen(db, trackedFieldKey(entityId, fieldIdx));
}

export function queryFieldChangedAt(db: QueryDb, entityId: i32, fieldIdx: i32): i32 {
  return queryInputRevision(db, trackedFieldKey(entityId, fieldIdx));
}

export function queryTrackEntity(db: QueryDb, disambig: i32): i32 {
  if ((db as usize) == 0) return 0;
  let parentMemo: i32 = frameAt(db, db.stackDepth - 1).memoIdx if db.stackDepth > 0 else -1;
  let curPass: i32 = memoAt(db, parentMemo).recomputeCount + 1 if parentMemo >= 0 else 1;

  let freeSlot: i32 = -1;
  for (let i: i32 = 0; i < db.entityCount; i++) {
    let e: QueryEntity = entityAt(db, i);
    if (e.used != 0 && e.parentMemo == parentMemo && e.disambig == disambig) {
      e.touchedPass = curPass;
      return e.entityId;
    }
    if (e.used == 0 && freeSlot < 0) freeSlot = i;
  }
  let idx: i32 = freeSlot;
  if (idx < 0) {
    if (db.entityCount >= db.entityCap) growEntities(db, db.entityCap * 2);
    idx = db.entityCount;
    db.entityCount += 1;
  }
  let ent: QueryEntity = entityAt(db, idx);
  ent.used = 1;
  ent.parentMemo = parentMemo;
  ent.disambig = disambig;
  ent.entityId = idx + 1;
  ent.touchedPass = curPass;
  return ent.entityId;
}

export function queryTrackEntityByHash(
  db: QueryDb,
  contentPtr: usize,
  contentLen: i32,
  occurrence: i32
): i32 {
  let d: i32 = queryMerkleCombine(queryContentKey(contentPtr, contentLen), occurrence + 1);
  return queryTrackEntity(db, d);
}

function sweepDeadChildEntities(db: QueryDb, parentMemo: i32, livePass: i32): void {
  let denseRev: i32*;
  unsafe { denseRev = db.denseInputRevPtr as i32*; }
  for (let i: i32 = 0; i < db.entityCount; i++) {
    let e: QueryEntity = entityAt(db, i);
    if (e.used != 0 && e.parentMemo == parentMemo && e.touchedPass != livePass) {
      let baseKey: i32 = trackedFieldKey(e.entityId, 0);
      let endKey: i32 = baseKey + 64;
      for (let k: i32 = 0; k < db.inputCount; k++) {
        let inp: QueryInput = inputAt(db, k);
        if (inp.used != 0 && inp.keyId >= baseKey && inp.keyId < endKey) {
          hashDeleteInput(db, inp.keyId);
          inp.used = 0;
          inp.valOff = 0;
          inp.valLen = 0;
          inp.valCap = 0;
          unsafe { if (inp.keyId < DENSE_REV_CAP) denseRev[inp.keyId] = 0; }
        }
      }
      e.used = 0;
      db.deadEntitiesReclaimed += 1;
    }
  }
}

export function queryDbDeadEntitiesReclaimed(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.deadEntitiesReclaimed;
}

export function queryLiveEntityCount(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < db.entityCount; i++) {
    if (entityAt(db, i).used != 0) cnt += 1;
  }
  return cnt;
}

function lastChangedForDur(db: QueryDb, dur: i32): i32 {
  if (dur >= QUERY_DUR_HIGH) return db.lastChangedHigh;
  if (dur == QUERY_DUR_MED) return db.lastChangedMed;
  return db.lastChangedLow;
}

@unsafe
function deepVerifyMemo(db: QueryDb, startIdx: i32, _depth: i32): i32 {
  if (startIdx < 0 || startIdx >= db.memoCount) return 0;
  let m0: QueryMemo = memoAt(db, startIdx);
  if (m0.used == 0 || m0.isVolatile != 0) return 0;
  let isDirty0: bool;
  unsafe { isDirty0 = (load<u8>(db.dirtyFlags + (startIdx as usize)) as i32) != 0; }
  if (!isDirty0) {
    if (m0.verifiedAt == db.revision) return 1;
    if (m0.verifiedAt >= lastChangedForDur(db, m0.durability)) {
      db.durabilitySkips += 1;
      m0.verifiedAt = db.revision;
      return 1;
    }
  }

  let maxStk: i32 = db.memoCount + 16;
  let mark: usize = arenaMark();
  let stkMemo: i32*;
  unsafe { stkMemo = alloc(maxStk * 4) as i32*; }
  let stkDep: i32*;
  unsafe { stkDep = alloc(maxStk * 4) as i32*; }
  let inStk: u8*;
  unsafe { inStk = alloc(db.memoCap) as u8*; }
  unsafe { for (let zi: i32 = 0; zi < db.memoCap; zi++) inStk[zi] = 0; }
  let top: i32 = 1;
  unsafe {
    stkMemo[0] = startIdx;
    stkDep[0] = 0;
    inStk[startIdx] = 1;
  }
  db.deepVerifies += 1;

  let denseRev: i32*;
  unsafe { denseRev = db.denseInputRevPtr as i32*; }
  let domRev: i32*;
  unsafe { domRev = db.domainRevPtr as i32*; }
  let nameRev: i32*;
  unsafe { nameRev = db.nameRevValPtr as i32*; }
  let ok: i32 = 1;

  while (top > 0) {
    let f: i32 = top - 1;
    let idx: i32;
    unsafe { idx = stkMemo[f]; }
    let di: i32;
    unsafe { di = stkDep[f]; }
    let m: QueryMemo = memoAt(db, idx);
    if (di >= m.depsLen) {
      unsafe {
        if ((load<u8>(db.dirtyFlags + (idx as usize)) as i32) != 0) {
          store<u8>(db.dirtyFlags + (idx as usize), 0);
        }
      }
      m.verifiedAt = db.revision;
      unsafe { inStk[idx] = 0; }
      top -= 1;
      continue;
    }
    unsafe { stkDep[f] = di + 1; }
    let dep: QueryDep = depAt(db, m.depsStart + di);
    if (dep.depKind == QUERY_DEP_INPUT) {
      let inp: QueryInput = inputAt(db, dep.depIdx);
      if (inp.used == 0) { ok = 0; break; }
      let rev: i32;
      unsafe { rev = denseRev[inp.keyId] if (inp.keyId >= 0 && inp.keyId < DENSE_REV_CAP) else inp.changedAt; }
      if (rev > m.verifiedAt) { ok = 0; break; }
    } else if (dep.depKind == QUERY_DEP_DOMAIN) {
      unsafe {
        if (dep.depIdx >= 0 && dep.depIdx < MAX_DOMAINS && domRev[dep.depIdx] > m.verifiedAt) { ok = 0; break; }
      }
    } else if (dep.depKind == QUERY_DEP_NAME) {
      unsafe {
        if (dep.depIdx >= 0 && dep.depIdx < NAME_REV_CAP && nameRev[dep.depIdx] > m.verifiedAt) { ok = 0; break; }
      }
    } else if (dep.depKind == QUERY_DEP_MEMO) {
      let cIdx: i32 = dep.depIdx;
      if (cIdx < 0 || cIdx >= db.memoCount) { ok = 0; break; }
      let dm: QueryMemo = memoAt(db, cIdx);
      if (dm.used == 0 || dm.isVolatile != 0 || dm.inProgress != 0) { ok = 0; break; }
      unsafe { if (inStk[cIdx] != 0) { ok = 0; break; } }
      let cDirty: bool;
      unsafe { cDirty = (load<u8>(db.dirtyFlags + (cIdx as usize)) as i32) != 0; }
      let cNeedsCheck: bool = true;
      if (!cDirty) {
        if (dm.verifiedAt == db.revision) {
          cNeedsCheck = false;
        } else if (dm.verifiedAt >= lastChangedForDur(db, dm.durability)) {
          db.durabilitySkips += 1;
          dm.verifiedAt = db.revision;
          cNeedsCheck = false;
        }
      }
      if (!cNeedsCheck) {
        if (dm.changedAt > m.verifiedAt) { ok = 0; break; }
      } else {
        if (top >= maxStk) { ok = 0; break; }
        // Push child; when child pops, we'll check dm.changedAt > m.verifiedAt?
        // Actually dm.changedAt is only updated on recompute, not on deepVerify!
        // So if dm.changedAt > m.verifiedAt already, fail immediately before recursing:
        if (dm.changedAt > m.verifiedAt) { ok = 0; break; }
        db.deepVerifies += 1;
        unsafe {
          stkMemo[top] = cIdx;
          stkDep[top] = 0;
          inStk[cIdx] = 1;
        }
        top += 1;
      }
    }
  }

  arenaReset(mark);
  return ok;
}

@unsafe
function findStaleMemoDepRec(
  db: QueryDb,
  memoIdx: i32,
  depth: i32,
  outKindPtr: usize,
  outKeyPtr: usize
): i32 {
  if (depth > 64 || memoIdx < 0 || memoIdx >= db.memoCount) return 0;
  let m: QueryMemo = memoAt(db, memoIdx);
  if (m.used == 0) return 0;
  for (let i: i32 = 0; i < m.depsLen; i++) {
    let dep: QueryDep = depAt(db, m.depsStart + i);
    if (dep.depKind == QUERY_DEP_MEMO && dep.depIdx >= 0 && dep.depIdx < db.memoCount) {
      let dm: QueryMemo = memoAt(db, dep.depIdx);
      if (dm.used == 0 || dm.inProgress != 0) continue;
      if (deepVerifyMemo(db, dep.depIdx, 0) == 0) {
        if (findStaleMemoDepRec(db, dep.depIdx, depth + 1, outKindPtr, outKeyPtr) != 0) {
          return 1;
        }
        unsafe {
          store<i32>(outKindPtr, dm.queryKind);
          store<i32>(outKeyPtr, dm.keyId);
        }
        return 1;
      }
    }
  }
  return 0;
}

@unsafe
export function queryFindStaleDepWith(
  db: QueryDb,
  queryKind: i32,
  keyId: i32,
  argsHash: i32,
  outKindPtr: usize,
  outKeyPtr: usize
): i32 {
  if ((db as usize) == 0 || outKindPtr == 0 || outKeyPtr == 0) return 0;
  let idx: i32 = findMemoIdxWith(db, queryKind, keyId, argsHash);
  if (idx < 0) return 0;
  if (findStaleMemoDepRec(db, idx, 0, outKindPtr, outKeyPtr) != 0) {
    return 1;
  }
  let m: QueryMemo = memoAt(db, idx);
  unsafe {
    if ((load<u8>(db.dirtyFlags + (idx as usize)) as i32) != 0 && m.isVolatile == 0) {
      let allClean: bool = true;
      let denseRev: i32* = db.denseInputRevPtr as i32*;
      let domRev: i32* = db.domainRevPtr as i32*;
      let nameRev: i32* = db.nameRevValPtr as i32*;
      for (let i: i32 = 0; i < m.depsLen; i++) {
        let dep: QueryDep = depAt(db, m.depsStart + i);
        if (dep.depKind == QUERY_DEP_INPUT) {
          let inp: QueryInput = inputAt(db, dep.depIdx);
          let rev: i32 = denseRev[inp.keyId] if (inp.keyId >= 0 && inp.keyId < DENSE_REV_CAP) else inp.changedAt;
          if (inp.used == 0 || rev > m.verifiedAt) { allClean = false; break; }
        } else if (dep.depKind == QUERY_DEP_MEMO) {
          let dm: QueryMemo = memoAt(db, dep.depIdx);
          if (dm.used == 0 || dm.changedAt > m.verifiedAt) { allClean = false; break; }
        } else if (dep.depKind == QUERY_DEP_DOMAIN) {
          if (dep.depIdx >= 0 && dep.depIdx < MAX_DOMAINS && domRev[dep.depIdx] > m.verifiedAt) { allClean = false; break; }
        } else if (dep.depKind == QUERY_DEP_NAME) {
          if (dep.depIdx >= 0 && dep.depIdx < NAME_REV_CAP && nameRev[dep.depIdx] > m.verifiedAt) { allClean = false; break; }
        }
      }
      if (allClean) {
        store<u8>(db.dirtyFlags + (idx as usize), 0);
        m.verifiedAt = db.revision;
      }
    }
  }
  return 0;
}

@unsafe
export function queryFindStaleDep(
  db: QueryDb,
  queryKind: i32,
  keyId: i32,
  outKindPtr: usize,
  outKeyPtr: usize
): i32 {
  return queryFindStaleDepWith(db, queryKind, keyId, 0, outKindPtr, outKeyPtr);
}

export function querySetMemoLimit(db: QueryDb, limit: i32): void {
  if ((db as usize) == 0) return;
  if (limit <= 0) {
    db.memoLimit = 0;
    return;
  }
  db.memoLimit = 2 if limit < 2 else limit;
}

export function queryPinMemoWith(db: QueryDb, queryKind: i32, keyId: i32, argsHash: i32, pinned: i32): i32 {
  if ((db as usize) == 0) return -1;
  let idx: i32 = findMemoIdxWith(db, queryKind, keyId, argsHash);
  if (idx < 0) return -1;
  memoAt(db, idx).pinned = 1 if pinned != 0 else 0;
  return idx;
}

export function queryPinMemo(db: QueryDb, queryKind: i32, keyId: i32, pinned: i32): i32 {
  return queryPinMemoWith(db, queryKind, keyId, 0, pinned);
}

export function querySetSlabBudget(db: QueryDb, maxBytes: i32): void {
  if ((db as usize) == 0) return;
  db.slabBudget = maxBytes if maxBytes > 0 else 0;
}

export function queryLiveMemoBytes(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db as QueryDb.liveMemoBytes;
}

function enforceSlabBudget(db: QueryDb, excludeIdx: i32): void {
  if (db.slabBudget <= 0) return;
  while (queryLiveMemoBytes(db) > db.slabBudget) {
    let bestIdx: i32 = -1;
    let bestTick: i32 = 2147483647;
    for (let i: i32 = 0; i < db.memoCount; i++) {
      let m: QueryMemo = memoAt(db, i);
      if (i != excludeIdx && m.used != 0 && m.inProgress == 0 && m.pinned == 0 && m.lastUsedTick < bestTick) {
        bestTick = m.lastUsedTick;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    queryEvictMemo(db, bestIdx);
  }
}

export function queryEvictLru(db: QueryDb): i32 {
  if ((db as usize) == 0) return -1;
  let bestIdx: i32 = -1;
  let bestTick: i32 = 2147483647;
  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used != 0 && m.inProgress == 0 && m.pinned == 0 && m.lastUsedTick < bestTick) {
      bestTick = m.lastUsedTick;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0) {
    queryEvictMemo(db, bestIdx);
    return bestIdx;
  }
  return -1;
}

export function querySweepStale(db: QueryDb, maxAgeRevs: i32): i32 {
  if ((db as usize) == 0 || maxAgeRevs < 0) return 0;
  let cutoff: i32 = db.revision - maxAgeRevs;
  let swept: i32 = 0;
  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used != 0 && m.inProgress == 0 && m.pinned == 0 && m.verifiedAt < cutoff) {
      swept += queryEvictMemo(db, i);
    }
  }
  if (swept > 0) rebuildIndexesAndRevDeps(db);
  return swept;
}

@unsafe
export function queryIntern(db: QueryDb, domain: i32, dataPtr: usize, dataLen: i32): i32 {
  if ((db as usize) == 0) return 0;
  let len: i32 = dataLen if dataLen >= 0 else 0;
  let hLo: i32 = queryHashLo(dataPtr, len);
  let hHi: i32 = queryHashHi(dataPtr, len);
  let freeSlot: i32 = -1;
  for (let i: i32 = 0; i < db.internCount; i++) {
    let ent: QueryIntern = internAt(db, i);
    if (ent.used == 0) {
      if (freeSlot < 0) freeSlot = i;
      continue;
    }
    if (
      ent.domain == domain &&
      ent.valLen == len &&
      ent.hashLo == hLo &&
      ent.hashHi == hHi &&
      bytesEqual(db.valSlabPtr + (ent.valOff as usize), dataPtr, len)
    ) {
      ent.touchedAt = db.revision;
      return i + 1;
    }
  }
  let idx: i32 = freeSlot;
  if (idx < 0) {
    if (db.internCount >= db.internCap) growInterns(db, db.internCap * 2);
    idx = db.internCount;
    db.internCount += 1;
  }
  let ent: QueryIntern = internAt(db, idx);
  let vOff: i32 = allocSlabSlot(db, len) if len > 0 else 0;
  if (len > 0 && dataPtr != 0) {
    copyBytes(db.valSlabPtr + (vOff as usize), dataPtr, len);
  }
  ent.used = 1;
  ent.domain = domain;
  ent.valOff = vOff;
  ent.valLen = len;
  ent.hashLo = hLo;
  ent.hashHi = hHi;
  ent.touchedAt = db.revision;
  return idx + 1;
}

export function queryTouchIntern(db: QueryDb, internId: i32): void {
  if ((db as usize) == 0 || internId <= 0) return;
  let idx: i32 = internId - 1;
  if (idx >= db.internCount) return;
  let ent: QueryIntern = internAt(db, idx);
  if (ent.used != 0) ent.touchedAt = db.revision;
}

export function querySweepInterns(db: QueryDb, maxAgeRevs: i32): i32 {
  if ((db as usize) == 0 || maxAgeRevs < 0) return 0;
  let cutoff: i32 = db.revision - maxAgeRevs;
  let swept: i32 = 0;
  for (let i: i32 = 0; i < db.internCount; i++) {
    let ent: QueryIntern = internAt(db, i);
    if (ent.used != 0 && ent.touchedAt < cutoff) {
      ent.used = 0;
      ent.valOff = 0;
      ent.valLen = 0;
      swept += 1;
    }
  }
  return swept;
}

@unsafe
export function queryInternPtr(db: QueryDb, internId: i32): usize {
  if ((db as usize) == 0 || internId <= 0) return 0;
  let idx: i32 = internId - 1;
  if (idx >= db.internCount) return 0;
  let ent: QueryIntern = internAt(db, idx);
  if (ent.used == 0) return 0;
  return db.valSlabPtr + (ent.valOff as usize);
}

export function queryInternLen(db: QueryDb, internId: i32): i32 {
  if ((db as usize) == 0 || internId <= 0) return 0;
  let idx: i32 = internId - 1;
  if (idx >= db.internCount) return 0;
  let ent: QueryIntern = internAt(db, idx);
  return ent.valLen if ent.used != 0 else 0;
}

export function queryInternCount(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < db.internCount; i++) {
    if (internAt(db, i).used != 0) cnt += 1;
  }
  return cnt;
}

export function queryMarkVolatile(db: QueryDb, memoIdx: i32): void {
  if ((db as usize) == 0 || memoIdx < 0) return;
  if (memoIdx >= db.memoCount) return;
  let m: QueryMemo = memoAt(db, memoIdx);
  m.isVolatile = 1;
  m.durability = QUERY_DUR_LOW;
}

export function queryMarkCurrentVolatile(db: QueryDb): void {
  if ((db as usize) == 0) return;
  if (db.stackDepth <= 0) return;
  let fr: QueryFrame = frameAt(db, db.stackDepth - 1);
  fr.isVolatile = 1;
  fr.durability = QUERY_DUR_LOW;
}

export function querySetDomainDurability(db: QueryDb, domainId: i32, durability: i32): void {
  if ((db as usize) == 0 || domainId < 0 || domainId >= MAX_DOMAINS) return;
  let d: i32 = QUERY_DUR_LOW if durability < QUERY_DUR_LOW else (QUERY_DUR_HIGH if durability > QUERY_DUR_HIGH else durability);
  unsafe { (db.domainDurPtr as i32*)[domainId] = d; }
}

export function queryGetDomainDurability(db: QueryDb, domainId: i32): i32 {
  if ((db as usize) == 0 || domainId < 0 || domainId >= MAX_DOMAINS) return QUERY_DUR_LOW;
  unsafe { return (db as QueryDb.domainDurPtr as i32*)[domainId]; }
}

export function queryGetDomainRevision(db: QueryDb, domainId: i32): i32 {
  if ((db as usize) == 0 || domainId < 0 || domainId >= MAX_DOMAINS) return 0;
  let dur: i32;
  unsafe { dur = (db.domainDurPtr as i32*)[domainId]; }
  recordDepOnTopFrame(db, QUERY_DEP_DOMAIN, domainId, dur);
  unsafe { return (db.domainRevPtr as i32*)[domainId]; }
}

export function queryInvalidateDomain(db: QueryDb, domainId: i32): i32 {
  if ((db as usize) == 0 || domainId < 0 || domainId >= MAX_DOMAINS) return 0;
  let dur: i32;
  unsafe { dur = (db.domainDurPtr as i32*)[domainId]; }
  if (db.batchDepth > 0) {
    if (db.batchDirty == 0) {
      db.revision += 1;
      db.batchDirty = 1;
    }
  } else {
    db.revision += 1;
  }
  db.lastChangedLow = db.revision;
  if (dur >= QUERY_DUR_MED) db.lastChangedMed = db.revision;
  if (dur >= QUERY_DUR_HIGH) db.lastChangedHigh = db.revision;
  let domRev: i32*;
  unsafe { domRev = db.domainRevPtr as i32*; }
  unsafe { domRev[domainId] = db.revision; }
  return db.revision;
}

function findOrAllocNameSlot(db: QueryDb, namePtr: usize, nameLen: i32): i32 {
  let nh: i32 = queryHashLo(namePtr, nameLen) ^ queryHashHi(namePtr, nameLen);
  if (nh == 0) nh = 1;
  let tbl: i32*;
  unsafe { tbl = db.nameRevHashPtr as i32*; }
  let slot: i32 = nh & NAME_REV_MASK;
  for (let p: i32 = 0; p < NAME_REV_CAP; p++) {
    let cur: i32;
    unsafe { cur = tbl[slot]; }
    if (cur == 0) {
      unsafe {
        tbl[slot] = nh;
        (db.nameRevValPtr as i32*)[slot] = 1;
      }
      return slot;
    }
    if (cur == nh) return slot;
    slot = (slot + 1) & NAME_REV_MASK;
  }
  return nh & NAME_REV_MASK;
}

export function queryDependOnName(db: QueryDb, namePtr: usize, nameLen: i32): i32 {
  if ((db as usize) == 0 || nameLen <= 0) return -1;
  let slot: i32 = findOrAllocNameSlot(db, namePtr, nameLen);
  recordDepOnTopFrame(db, QUERY_DEP_NAME, slot, QUERY_DUR_LOW);
  return slot;
}

export function queryInvalidateByName(db: QueryDb, namePtr: usize, nameLen: i32): i32 {
  if ((db as usize) == 0 || nameLen <= 0) return 0;
  let slot: i32 = findOrAllocNameSlot(db, namePtr, nameLen);
  if (db.batchDepth > 0) {
    if (db.batchDirty == 0) {
      db.revision += 1;
      db.batchDirty = 1;
    }
  } else {
    db.revision += 1;
  }
  db.lastChangedLow = db.revision;
  unsafe { (db.nameRevValPtr as i32*)[slot] = db.revision; }
  return db.revision;
}

export function queryCancel(db: QueryDb): void {
  if ((db as usize) == 0) return;
  db as QueryDb.cancelToken = 1;
}

export function queryResetCancel(db: QueryDb): void {
  if ((db as usize) == 0) return;
  db as QueryDb.cancelToken = 0;
}

export function queryIsCancelled(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return 1 if db.cancelToken != 0 else 0;
}

export function queryDbCancelledCount(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.cancelledCount;
}

export function queryCheckMemoWith(db: QueryDb, queryKind: i32, keyId: i32, argsHash: i32): i32 {
  if ((db as usize) == 0) return -1;
  if (db.cancelToken != 0) {
    db.cancelledCount += 1;
    return QUERY_CANCELLED;
  }
  let idx: i32 = findMemoIdxWith(db, queryKind, keyId, argsHash);
  if (idx < 0) {
    db.misses += 1;
    return -1;
  }
  let m: QueryMemo = memoAt(db, idx);
  if (m.inProgress != 0) {
    db.cycleCount += 1;
    return -2;
  }
  if (deepVerifyMemo(db, idx, 0) == 0) {
    if (m.isVolatile != 0) recordDepOnTopFrame(db, QUERY_DEP_MEMO, idx, m.durability);
    db.misses += 1;
    return -1;
  }
  db.hits += 1;
  db.lruTick += 1;
  m.lastUsedTick = db.lruTick;
  recordDepOnTopFrame(db, QUERY_DEP_MEMO, idx, m.durability);
  return idx;
}

export function queryCheckMemo(db: QueryDb, queryKind: i32, keyId: i32): i32 {
  return queryCheckMemoWith(db, queryKind, keyId, 0);
}

export function queryCheckMemoOrProvisionalWith(
  db: QueryDb,
  queryKind: i32,
  keyId: i32,
  argsHash: i32,
  outStatusPtr: i32*
): i32 {
  if ((db as usize) == 0) {
    unsafe { if (outStatusPtr != 0) outStatusPtr[0] = QUERY_STATUS_MISS; }
    return -1;
  }
  if (db.cancelToken != 0) {
    db.cancelledCount += 1;
    unsafe { if (outStatusPtr != 0) outStatusPtr[0] = QUERY_CANCELLED; }
    return QUERY_CANCELLED;
  }
  let idx: i32 = findMemoIdxWith(db, queryKind, keyId, argsHash);
  if (idx >= 0 && memoAt(db, idx).inProgress != 0) {
    db.cycleCount += 1;
    recordDepOnTopFrame(db, QUERY_DEP_MEMO, idx, QUERY_DUR_LOW);
    unsafe { if (outStatusPtr != 0) outStatusPtr[0] = QUERY_STATUS_PROVISIONAL; }
    return idx;
  }
  let res: i32 = queryCheckMemoWith(db, queryKind, keyId, argsHash);
  if (outStatusPtr != 0) {
    unsafe { outStatusPtr[0] = QUERY_STATUS_HIT if res >= 0 else QUERY_STATUS_MISS; }
  }
  return res;
}

export function queryCheckMemoOrProvisional(
  db: QueryDb,
  queryKind: i32,
  keyId: i32,
  outStatusPtr: i32*
): i32 {
  return queryCheckMemoOrProvisionalWith(db, queryKind, keyId, 0, outStatusPtr);
}

export function queryTryClaim(
  db: QueryDb,
  queryKind: i32,
  keyId: i32,
  ownerId: i32,
  outMemoPtr: i32*
): i32 {
  if ((db as usize) == 0) {
    unsafe { if (outMemoPtr != 0) outMemoPtr[0] = -1; }
    return -1;
  }
  if (db.cancelToken != 0) {
    db.cancelledCount += 1;
    unsafe { if (outMemoPtr != 0) outMemoPtr[0] = -1; }
    return QUERY_CANCELLED;
  }
  let existing: i32 = findMemoIdx(db, queryKind, keyId);
  if (existing >= 0) {
    let em: QueryMemo = memoAt(db, existing);
    if (em.inProgress != 0) {
      unsafe { if (outMemoPtr != 0) outMemoPtr[0] = existing; }
      if (em.claimOwner == ownerId) {
        db.cycleCount += 1;
        return QUERY_CLAIM_CYCLE;
      }
      return QUERY_CLAIM_WAIT;
    }
  }
  let hit: i32 = queryCheckMemo(db, queryKind, keyId);
  if (hit >= 0) {
    unsafe { if (outMemoPtr != 0) outMemoPtr[0] = hit; }
    return QUERY_CLAIM_HIT;
  }
  let idx: i32 = queryBeginCompute(db, queryKind, keyId);
  if (idx < 0) {
    unsafe { if (outMemoPtr != 0) outMemoPtr[0] = idx; }
    return idx;
  }
  memoAt(db, idx).claimOwner = ownerId;
  unsafe { if (outMemoPtr != 0) outMemoPtr[0] = idx; }
  return QUERY_CLAIM_CLAIMED;
}

export function queryPublishClaim(
  db: QueryDb,
  memoIdx: i32,
  dataPtr: usize,
  dataLen: i32
): i32 {
  if ((db as usize) != 0 && memoIdx >= 0) {
    if (memoIdx < db.memoCap) memoAt(db, memoIdx).claimOwner = 0;
  }
  return queryEndCompute(db, memoIdx, dataPtr, dataLen);
}

function clearMemoAccum(db: QueryDb, memoIdx: i32): void {
  if (memoIdx < 0 || memoIdx >= db.memoCap) return;
  let accHeads: i32*;
  unsafe { accHeads = db.accumHead as i32*; }
  let cur: i32;
  unsafe { cur = accHeads[memoIdx]; }
  while (cur >= 0) {
    let acc: QueryAccum = accumAt(db, cur);
    let nxt: i32 = acc.next;
    acc.memoIdx = -1;
    acc.valOff = 0;
    acc.valLen = 0;
    acc.next = -1;
    cur = nxt;
  }
  unsafe { accHeads[memoIdx] = -1; }
}

export function queryBeginComputeWith(db: QueryDb, queryKind: i32, keyId: i32, argsHash: i32): i32 {
  if ((db as usize) == 0) return -1;
  let idx: i32 = findMemoIdxWith(db, queryKind, keyId, argsHash);
  if (idx < 0) {
    if (db.memoLimit > 0 && db.liveMemoCount >= db.memoLimit) {
      queryEvictLru(db);
    }
    if (db.freeMemoHead >= 0) {
      idx = db.freeMemoHead;
      let fm: QueryMemo = memoAt(db, idx);
      db.freeMemoHead = fm.depsStart;
      fm.depsStart = 0;
      fm.valLen = 0;
    } else {
      if (db.memoCount >= db.memoCap) growMemos(db, db.memoCap * 2);
      idx = db.memoCount;
      db.memoCount += 1;
    }
    db.liveMemoCount += 1;
  }
  let m: QueryMemo = memoAt(db, idx);
  if (m.inProgress != 0) {
    db.cycleCount += 1;
    return -2;
  }
  clearMemoAccum(db, idx);
  m.used = 1;
  m.queryKind = queryKind;
  m.keyId = keyId;
  m.argsHash = argsHash;
  m.inProgress = 1;
  m.isVolatile = 0;
  m.cycleIter = 0;
  m.cycleStable = 0;
  db.lruTick += 1;
  m.lastUsedTick = db.lruTick;
  hashInsertMemoWith(db, queryKind, keyId, argsHash, idx);

  if (db.stackDepth < MAX_STACK) {
    let fr: QueryFrame = frameAt(db, db.stackDepth);
    fr.memoIdx = idx;
    fr.durability = QUERY_DUR_HIGH;
    fr.depCount = 0;
    fr.isVolatile = 0;
    db.stackDepth += 1;
  }
  return idx;
}

export function queryBeginCompute(db: QueryDb, queryKind: i32, keyId: i32): i32 {
  return queryBeginComputeWith(db, queryKind, keyId, 0);
}

function compactMemoDeps(db: QueryDb): void {
  let mark: usize = arenaMark();
  let total: i32 = 0;
  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used != 0 && m.depsLen > 0) total += m.depsLen;
  }
  let tmp: usize = alloc((total if total > 0 else 1) * sizeof(QueryDep));
  let dstOff: i32 = 0;
  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used != 0 && m.depsLen > 0) {
      let n: i32 = m.depsLen;
      for (let k: i32 = 0; k < n; k++) {
        let sDep: QueryDep = depAt(db, m.depsStart + k);
        let dDep: QueryDep;
        unsafe { dDep = (tmp + (((dstOff + k) * sizeof(QueryDep)) as usize)) as QueryDep; }
        dDep.depKind = sDep.depKind;
        dDep.depIdx = sDep.depIdx;
      }
      m.depsStart = dstOff;
      m.depsCap = n;
      dstOff += n;
    } else {
      m.depsStart = 0;
      m.depsCap = 0;
    }
  }
  for (let i: i32 = 0; i < dstOff; i++) {
    let dDep: QueryDep = depAt(db, i);
    let sDep: QueryDep;
    unsafe { sDep = (tmp + ((i * sizeof(QueryDep)) as usize)) as QueryDep; }
    dDep.depKind = sDep.depKind;
    dDep.depIdx = sDep.depIdx;
  }
  db.depCount = dstOff;
  arenaReset(mark);
}

function finalizeTopFrameDeps(db: QueryDb, memoIdx: i32): void {
  if (db.stackDepth <= 0 || frameAt(db, db.stackDepth - 1).memoIdx != memoIdx) return;
  let m: QueryMemo = memoAt(db, memoIdx);
  db.stackDepth -= 1;
  let fr: QueryFrame = frameAt(db, db.stackDepth);
  m.durability = fr.durability;
  if (fr.isVolatile != 0) {
    m.isVolatile = 1;
    m.durability = QUERY_DUR_LOW;
  }
  let dc: i32 = fr.depCount;
  if (dc > m.depsCap) {
    if (db.depCount + dc > db.depCap) compactMemoDeps(db);
    if (db.depCount + dc > db.depCap) growDeps(db, db.depCount + dc + 1024);
    m.depsStart = db.depCount;
    m.depsCap = dc;
    db.depCount += dc;
  }
  m.depsLen = dc;
  let kinds: i32*;
  unsafe { kinds = fr.depKinds as i32*; }
  let idxs: i32*;
  unsafe { idxs = fr.depIdxs as i32*; }
  if (db.revEdgeCount + dc > db.revEdgeCap) {
    rebuildIndexesAndRevDeps(db);
  }
  for (let i: i32 = 0; i < dc; i++) {
    let dep: QueryDep = depAt(db, m.depsStart + i);
    unsafe {
      dep.depKind = kinds[i];
      dep.depIdx = idxs[i];
      linkRevEdgeDirect(db, kinds[i], idxs[i], memoIdx);
    }
  }
}

@unsafe
export function queryEndCompute(
  db: QueryDb,
  memoIdx: i32,
  dataPtr: usize,
  dataLen: i32
): i32 {
  if ((db as usize) == 0 || memoIdx < 0) return -1;
  let m: QueryMemo = memoAt(db, memoIdx);
  let len: i32 = dataLen if dataLen >= 0 else 0;
  let newLo: i32 = queryHashLo(dataPtr, len);
  let newHi: i32 = queryHashHi(dataPtr, len);

  let isBackdated: bool =
    m.recomputeCount > 0 &&
    m.valLen == len &&
    m.hashLo == newLo &&
    m.hashHi == newHi &&
    bytesEqual(db.valSlabPtr + (m.valOff as usize), dataPtr, len);

  if (len > m.valCap) {
    m.valOff = allocSlabSlot(db, len);
    m.valCap = align8(len);
  }
  if (len > 0 && dataPtr != 0) {
    copyBytes(db.valSlabPtr + (m.valOff as usize), dataPtr, len);
  }
  let livePass: i32 = m.recomputeCount + 1;
  sweepDeadChildEntities(db, memoIdx, livePass);

  let oldLen: i32 = m.valLen;
  m.valLen = len;
  db.liveMemoBytes += (len - oldLen);
  m.verifiedAt = db.revision;
  m.recomputeCount += 1;
  if (isBackdated) {
    m.backdateCount += 1;
  } else {
    m.changedAt = db.revision;
    m.hashLo = newLo;
    m.hashHi = newHi;
  }

  finalizeTopFrameDeps(db, memoIdx);

  unsafe { store<u8>(db.dirtyFlags + (memoIdx as usize), 0); }
  m.inProgress = 0;
  recordDepOnTopFrame(db, QUERY_DEP_MEMO, memoIdx, m.durability);
  enforceSlabBudget(db, memoIdx);
  return memoIdx;
}

@unsafe
export function queryBeginCycleWith(
  db: QueryDb,
  queryKind: i32,
  keyId: i32,
  argsHash: i32,
  initValPtr: usize,
  initValLen: i32
): i32 {
  let idx: i32 = queryBeginComputeWith(db, queryKind, keyId, argsHash);
  if (idx < 0) return idx;
  let m: QueryMemo = memoAt(db, idx);
  let len: i32 = initValLen if initValLen >= 0 else 0;
  if (len > m.valCap) {
    m.valOff = allocSlabSlot(db, len);
    m.valCap = align8(len);
  }
  if (len > 0 && initValPtr != 0) {
    copyBytes(db.valSlabPtr + (m.valOff as usize), initValPtr, len);
  }
  m.valLen = len;
  m.hashLo = queryHashLo(initValPtr, len);
  m.hashHi = queryHashHi(initValPtr, len);
  m.cycleIter = 0;
  m.cycleStable = 0;
  return idx;
}

@unsafe
export function queryBeginCycle(
  db: QueryDb,
  queryKind: i32,
  keyId: i32,
  initValPtr: usize,
  initValLen: i32
): i32 {
  return queryBeginCycleWith(db, queryKind, keyId, 0, initValPtr, initValLen);
}

@unsafe
export function queryStepCycle(
  db: QueryDb,
  memoIdx: i32,
  newValPtr: usize,
  newValLen: i32,
  maxIters: i32
): i32 {
  if ((db as usize) == 0 || memoIdx < 0) return QUERY_CYCLE_CONVERGED;
  let m: QueryMemo = memoAt(db, memoIdx);
  let len: i32 = newValLen if newValLen >= 0 else 0;
  let newLo: i32 = queryHashLo(newValPtr, len);
  let newHi: i32 = queryHashHi(newValPtr, len);
  let converged: bool =
    (m.valLen == len &&
      m.hashLo == newLo &&
      m.hashHi == newHi &&
      bytesEqual(db.valSlabPtr + (m.valOff as usize), newValPtr, len)) ||
    (m.cycleIter + 1 >= maxIters);

  if (len > m.valCap) {
    m.valOff = allocSlabSlot(db, len);
    m.valCap = align8(len);
  }
  if (len > 0 && newValPtr != 0) {
    copyBytes(db.valSlabPtr + (m.valOff as usize), newValPtr, len);
  }
  m.valLen = len;
  m.hashLo = newLo;
  m.hashHi = newHi;

  if (!converged) {
    m.cycleIter += 1;
    if (db.stackDepth > 0 && frameAt(db, db.stackDepth - 1).memoIdx == memoIdx) {
      let fr: QueryFrame = frameAt(db, db.stackDepth - 1);
      fr.depCount = 0;
      fr.durability = QUERY_DUR_HIGH;
    }
    return QUERY_CYCLE_CONTINUE;
  }

  m.verifiedAt = db.revision;
  m.changedAt = db.revision;
  m.recomputeCount += 1;
  m.cycleStable = 1;
  db.cycleFixedPointCount += 1;
  finalizeTopFrameDeps(db, memoIdx);
  unsafe { store<u8>(db.dirtyFlags + (memoIdx as usize), 0); }
  m.inProgress = 0;
  recordDepOnTopFrame(db, QUERY_DEP_MEMO, memoIdx, m.durability);
  return QUERY_CYCLE_CONVERGED;
}

export function queryCycleProvisionalPtr(db: QueryDb, memoIdx: i32): usize {
  return queryMemoValPtr(db, memoIdx);
}

export function queryCycleProvisionalLen(db: QueryDb, memoIdx: i32): i32 {
  return queryMemoValLen(db, memoIdx);
}

@unsafe
export function queryResolveMutualCycle(
  db: QueryDb,
  headMemoIdx: i32,
  newValPtr: usize,
  newValLen: i32,
  maxIters: i32
): i32 {
  let step: i32 = queryStepCycle(db, headMemoIdx, newValPtr, newValLen, maxIters);
  if (step == QUERY_CYCLE_CONTINUE && (db as usize) != 0 && headMemoIdx >= 0) {
    markMemoDependentsDirty(db as QueryDb, headMemoIdx);
  }
  return step;
}

function memoDependsOn(db: QueryDb, memoIdx: i32, depKind: i32, depIdx: i32): bool {
  let m: QueryMemo = memoAt(db, memoIdx);
  if (m.used == 0) return false;
  for (let i: i32 = 0; i < m.depsLen; i++) {
    let d: QueryDep = depAt(db, m.depsStart + i);
    if (d.depKind == depKind && d.depIdx == depIdx) return true;
  }
  return false;
}

function collectDirtyFromHead(
  db: QueryDb,
  depKind: i32,
  depIdx: i32,
  firstEdge: i32,
  outMemoIdxs: i32*,
  maxOut: i32
): i32 {
  let mCap: i32 = db.memoCap;
  let mark: usize = arenaMark();
  let seen: u8*;
  unsafe { seen = alloc(mCap) as u8*; }
  unsafe { for (let si: i32 = 0; si < mCap; si++) seen[si] = 0; }
  let queue: i32*;
  unsafe { queue = alloc(mCap * 4) as i32*; }
  let qHead: i32 = 0;
  let qTail: i32 = 0;
  let outCnt: i32 = 0;
  let dirty: u8*;
  unsafe { dirty = db.dirtyFlags as u8*; }

  let e: i32 = firstEdge;
  while (e >= 0) {
    let re: QueryRevEdge = revEdgeAt(db, e);
    let mIdx: i32 = re.memoIdx;
    unsafe {
      if (mIdx >= 0 && mIdx < mCap && seen[mIdx] == 0 && memoDependsOn(db, mIdx, depKind, depIdx)) {
        seen[mIdx] = 1;
        dirty[mIdx] = 1;
        if (qTail < mCap) { queue[qTail] = mIdx; qTail += 1; }
        if (outCnt < maxOut && outMemoIdxs != 0) { outMemoIdxs[outCnt] = mIdx; outCnt += 1; }
      }
    }
    e = re.nextEdge;
  }

  let mHeadPtr: i32*;
  unsafe { mHeadPtr = db.memoRevHead as i32*; }
  while (qHead < qTail) {
    let curM: i32;
    unsafe { curM = queue[qHead]; }
    qHead += 1;
    let me: i32;
    unsafe { me = mHeadPtr[curM]; }
    while (me >= 0) {
      let mre: QueryRevEdge = revEdgeAt(db, me);
      let nextM: i32 = mre.memoIdx;
      unsafe {
        if (nextM >= 0 && nextM < mCap && seen[nextM] == 0 && memoDependsOn(db, nextM, QUERY_DEP_MEMO, curM)) {
          seen[nextM] = 1;
          dirty[nextM] = 1;
          if (qTail < mCap) { queue[qTail] = nextM; qTail += 1; }
          if (outCnt < maxOut && outMemoIdxs != 0) { outMemoIdxs[outCnt] = nextM; outCnt += 1; }
        }
      }
      me = mre.nextEdge;
    }
  }

  arenaReset(mark);
  return outCnt;
}

export function queryCollectDirty(
  db: QueryDb,
  inputKeyId: i32,
  outMemoIdxs: i32*,
  maxOut: i32
): i32 {
  if ((db as usize) == 0 || maxOut <= 0) return 0;
  let inpIdx: i32 = findInputIdx(db, inputKeyId);
  if (inpIdx < 0) return 0;
  let iHeadPtr: i32*;
  unsafe { iHeadPtr = db.inputRevHead as i32*; }
  unsafe { return collectDirtyFromHead(db, QUERY_DEP_INPUT, inpIdx, iHeadPtr[inpIdx], outMemoIdxs, maxOut); }
}

export function queryCollectDirtyDomain(
  db: QueryDb,
  domainId: i32,
  outMemoIdxs: i32*,
  maxOut: i32
): i32 {
  if ((db as usize) == 0 || maxOut <= 0 || domainId < 0 || domainId >= MAX_DOMAINS) return 0;
  let dHeadPtr: i32*;
  unsafe { dHeadPtr = db.domainRevHead as i32*; }
  unsafe {
    return collectDirtyFromHead(db, QUERY_DEP_DOMAIN, domainId, dHeadPtr[domainId], outMemoIdxs, maxOut);
  }
}

export function queryCollectDirtyByName(
  db: QueryDb,
  namePtr: usize,
  nameLen: i32,
  outMemoIdxs: i32*,
  maxOut: i32
): i32 {
  if ((db as usize) == 0 || maxOut <= 0 || namePtr == 0 || nameLen <= 0) return 0;
  let slot: i32 = findOrAllocNameSlot(db, namePtr, nameLen);
  let nHeadPtr: i32*;
  unsafe { nHeadPtr = db.nameRevHead as i32*; }
  unsafe { return collectDirtyFromHead(db, QUERY_DEP_NAME, slot, nHeadPtr[slot], outMemoIdxs, maxOut); }
}

@unsafe
export function queryIsMemoDirty(db: QueryDb, memoIdx: i32): i32 {
  if ((db as usize) == 0 || memoIdx < 0) return 0;
  if (memoIdx >= db.memoCap) return 0;
  unsafe { return load<u8>(db.dirtyFlags + (memoIdx as usize)) as i32; }
}

@unsafe
export function queryClearDirty(db: QueryDb, memoIdx: i32): void {
  if ((db as usize) == 0 || memoIdx < 0) return;
  if (memoIdx >= db.memoCap) return;
  unsafe { store<u8>(db.dirtyFlags + (memoIdx as usize), 0); }
}

function markMemoDependentsDirty(db: QueryDb, startMemoIdx: i32): void {
  let mCap: i32 = db.memoCap;
  let mark: usize = arenaMark();
  let seen: u8*;
  unsafe { seen = alloc(mCap) as u8*; }
  unsafe { for (let si: i32 = 0; si < mCap; si++) seen[si] = 0; }
  let queue: i32*;
  unsafe { queue = alloc(mCap * 4) as i32*; }
  let qHead: i32 = 0;
  let qTail: i32 = 1;
  unsafe {
    queue[0] = startMemoIdx;
    seen[startMemoIdx] = 1;
  }
  let mHeadPtr: i32*;
  unsafe { mHeadPtr = db.memoRevHead as i32*; }
  let dirty: u8*;
  unsafe { dirty = db.dirtyFlags as u8*; }
  while (qHead < qTail) {
    let curM: i32;
    unsafe { curM = queue[qHead]; }
    qHead += 1;
    let me: i32;
    unsafe { me = mHeadPtr[curM]; }
    while (me >= 0) {
      let mre: QueryRevEdge = revEdgeAt(db, me);
      let nextM: i32 = mre.memoIdx;
      unsafe {
        if (nextM >= 0 && nextM < mCap && seen[nextM] == 0 && memoDependsOn(db, nextM, QUERY_DEP_MEMO, curM)) {
          seen[nextM] = 1;
          dirty[nextM] = 1;
          if (qTail < mCap) { queue[qTail] = nextM; qTail += 1; }
        }
      }
      me = mre.nextEdge;
    }
  }
  arenaReset(mark);
}

@unsafe
export function queryEvictMemo(db: QueryDb, memoIdx: i32): i32 {
  if ((db as usize) == 0 || memoIdx < 0) return 0;
  if (memoIdx >= db.memoCount) return 0;
  let m: QueryMemo = memoAt(db, memoIdx);
  if (m.used == 0) return 0;
  hashDeleteMemoWith(db, m.queryKind, m.keyId, m.argsHash);
  clearMemoAccum(db, memoIdx);
  if (db.liveMemoBytes >= m.valLen) db.liveMemoBytes -= m.valLen;
  else db.liveMemoBytes = 0;
  m.used = 0;
  m.valOff = 0;
  m.valLen = 0;
  m.valCap = 0;
  m.depsStart = db.freeMemoHead;
  db.freeMemoHead = memoIdx;
  m.depsLen = 0;
  m.depsCap = 0;
  m.inProgress = 0;
  m.recomputeCount = 0;
  m.backdateCount = 0;
  m.lastUsedTick = 0;
  m.isVolatile = 0;
  if (db.liveMemoCount > 0) db.liveMemoCount -= 1;
  db.evictions += 1;
  unsafe { store<u8>(db.dirtyFlags + (memoIdx as usize), 0); }
  return 1;
}

export function queryFlushVolatile(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  let flushed: i32 = 0;
  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used != 0 && m.isVolatile != 0) {
      markMemoDependentsDirty(db, i);
      flushed += queryEvictMemo(db, i);
    }
  }
  if (flushed > 0) {
    if (db.batchDepth > 0) {
    if (db.batchDirty == 0) {
      db.revision += 1;
      db.batchDirty = 1;
    }
  } else {
    db.revision += 1;
  }
    db.lastChangedLow = db.revision;
  }
  return flushed;
}

export function queryRemoveInput(db: QueryDb, keyId: i32): i32 {
  if ((db as usize) == 0) return 0;
  let idx: i32 = findInputIdx(db, keyId);
  if (idx < 0) return 0;

  let mark: usize = arenaMark();
  let mCap: i32 = db.memoCap;
  let dirtyBuf: i32*;
  unsafe { dirtyBuf = alloc(mCap * 4) as i32*; }
  let nDirty: i32 = queryCollectDirty(db, keyId, dirtyBuf, mCap);
  let evicted: i32 = 0;
  for (let i: i32 = 0; i < nDirty; i++) {
    unsafe { evicted += queryEvictMemo(db, dirtyBuf[i]); }
  }
  arenaReset(mark);

  let inp: QueryInput = inputAt(db, idx);
  let dur: i32 = inp.durability;
  hashDeleteInput(db, keyId);
  inp.used = 0;
  inp.valOff = db.freeInputHead;
  db.freeInputHead = idx;
  inp.valLen = 0;
  inp.valCap = 0;
  if (keyId >= 0 && keyId < DENSE_REV_CAP) {
    let denseRev: i32*;
    unsafe { denseRev = db.denseInputRevPtr as i32*; }
    unsafe { denseRev[keyId] = 0; }
  }

  if (db.batchDepth > 0) {
    if (db.batchDirty == 0) {
      db.revision += 1;
      db.batchDirty = 1;
    }
  } else {
    db.revision += 1;
  }
  db.lastChangedLow = db.revision;
  if (dur >= QUERY_DUR_MED) db.lastChangedMed = db.revision;
  if (dur >= QUERY_DUR_HIGH) db.lastChangedHigh = db.revision;
  return evicted;
}

function growAccum(db: QueryDb, minCap: i32): void {
  let newCap: i32 = db.accumCap;
  while (newCap < minCap) newCap *= 2;
  let newBuf: usize = alloc(newCap * sizeof(QueryAccum));
  copyBytes(newBuf, db.accumPtr, db.accumCount * sizeof(QueryAccum));
  db.accumPtr = newBuf;
  db.accumCap = newCap;
}

@unsafe
export function queryAccumulate(db: QueryDb, accKind: i32, dataPtr: usize, dataLen: i32): i32 {
  if ((db as usize) == 0) return 0;
  if (db.stackDepth <= 0) return 0;
  let memoIdx: i32 = frameAt(db, db.stackDepth - 1).memoIdx;
  if (memoIdx < 0 || memoIdx >= db.memoCap) return 0;

  let aIdx: i32 = -1;
  for (let s: i32 = 0; s < db.accumCount; s++) {
    if (accumAt(db, s).memoIdx < 0) { aIdx = s; break; }
  }
  if (aIdx < 0) {
    if (db.accumCount >= db.accumCap) growAccum(db, db.accumCap * 2);
    aIdx = db.accumCount;
    db.accumCount += 1;
  }

  let len: i32 = dataLen if dataLen >= 0 else 0;
  let vOff: i32 = allocSlabSlot(db, len) if len > 0 else 0;
  if (len > 0 && dataPtr != 0) {
    copyBytes(db.valSlabPtr + (vOff as usize), dataPtr, len);
  }
  let acc: QueryAccum = accumAt(db, aIdx);
  acc.memoIdx = memoIdx;
  acc.accKind = accKind;
  acc.valOff = vOff;
  acc.valLen = len;
  let accHeads: i32*;
  unsafe { accHeads = db.accumHead as i32*; }
  unsafe {
    acc.next = accHeads[memoIdx];
    accHeads[memoIdx] = aIdx;
  }
  return 1;
}

@unsafe
export function queryCollectAccumulated(
  db: QueryDb,
  rootMemoIdx: i32,
  accKind: i32,
  outPtrs: usize*,
  outLens: i32*,
  maxOut: i32
): i32 {
  if ((db as usize) == 0 || rootMemoIdx < 0 || maxOut <= 0) return 0;
  if (rootMemoIdx >= db.memoCount) return 0;

  let mCap: i32 = db.memoCap;
  let mark: usize = arenaMark();
  let seen: u8*;
  unsafe { seen = alloc(mCap) as u8*; }
  unsafe { for (let si: i32 = 0; si < mCap; si++) seen[si] = 0; }
  let queue: i32*;
  unsafe { queue = alloc(mCap * 4) as i32*; }
  let qHead: i32 = 0;
  let qTail: i32 = 1;
  unsafe {
    queue[0] = rootMemoIdx;
    seen[rootMemoIdx] = 1;
  }

  let found: i32 = 0;
  let accHeads: i32*;
  unsafe { accHeads = db.accumHead as i32*; }
  while (qHead < qTail && found < maxOut) {
    let curM: i32;
    unsafe { curM = queue[qHead]; }
    qHead += 1;
    let m: QueryMemo = memoAt(db, curM);
    if (m.used == 0) continue;

    let aIdx: i32;
    unsafe { aIdx = accHeads[curM]; }
    while (aIdx >= 0 && found < maxOut) {
      let acc: QueryAccum = accumAt(db, aIdx);
      if (acc.memoIdx == curM && acc.accKind == accKind) {
        unsafe {
          if (outPtrs != 0) outPtrs[found] = db.valSlabPtr + (acc.valOff as usize);
          if (outLens != 0) outLens[found] = acc.valLen;
        }
        found += 1;
      }
      aIdx = acc.next;
    }

    for (let d: i32 = 0; d < m.depsLen; d++) {
      let dep: QueryDep = depAt(db, m.depsStart + d);
      if (dep.depKind == QUERY_DEP_MEMO) {
        let subM: i32 = dep.depIdx;
        unsafe {
          if (subM >= 0 && subM < mCap && seen[subM] == 0) {
            seen[subM] = 1;
            if (qTail < mCap) { queue[qTail] = subM; qTail += 1; }
          }
        }
      }
    }
  }

  arenaReset(mark);
  return found;
}

function compactAccum(db: QueryDb): void {
  let w: i32 = 0;
  for (let r: i32 = 0; r < db.accumCount; r++) {
    let srcAcc: QueryAccum = accumAt(db, r);
    if (srcAcc.memoIdx >= 0 && srcAcc.memoIdx < db.memoCount && memoAt(db, srcAcc.memoIdx).used != 0) {
      if (w != r) {
        let dstAcc: QueryAccum = accumAt(db, w);
        dstAcc.memoIdx = srcAcc.memoIdx;
        dstAcc.accKind = srcAcc.accKind;
        dstAcc.valOff = srcAcc.valOff;
        dstAcc.valLen = srcAcc.valLen;
        dstAcc.next = -1;
      }
      w += 1;
    }
  }
  db.accumCount = w;
}

@unsafe
export function querySaveSnapshot(db: QueryDb, outPtr: usize, maxCap: i32): i32 {
  if ((db as usize) == 0 || outPtr == 0 || maxCap < 40) return -1;
  if (db.stackDepth == 0) compactMemoDeps(db);
  compactAccum(db);
  queryCompact(db);

  let inpBytes: i32 = db.inputCount * sizeof(QueryInput);
  let memoBytes: i32 = db.memoCount * sizeof(QueryMemo);
  let depBytes: i32 = db.depCount * sizeof(QueryDep);
  let slabBytes: i32 = db.valSlabOff;
  let accBytes: i32 = db.accumCount * sizeof(QueryAccum);
  let intBytes: i32 = db.internCount * sizeof(QueryIntern);
  let entBytes: i32 = db.entityCount * sizeof(QueryEntity);
  let domBytes: i32 = MAX_DOMAINS * 4;
  let nameBytes: i32 = NAME_REV_CAP * 4;
  let metaBytes: i32 = 4 + domBytes + domBytes + 4 + nameBytes + nameBytes;
  let totalBytes: i32 = 40 + inpBytes + memoBytes + depBytes + slabBytes + 4 + accBytes + 4 + intBytes + 4 + entBytes + metaBytes;
  if (totalBytes > maxCap) return -1;

  let hdr: i32*;
  unsafe { hdr = outPtr as i32*; }
  unsafe {
    hdr[0] = QUERY_SNAP_MAGIC;
    hdr[1] = 1;
    hdr[2] = db.revision;
    hdr[3] = db.lastChangedLow;
    hdr[4] = db.lastChangedMed;
    hdr[5] = db.lastChangedHigh;
    hdr[6] = db.inputCount;
    hdr[7] = db.memoCount;
    hdr[8] = db.depCount;
    hdr[9] = slabBytes;
  }

  let off: i32 = 40;
  if (inpBytes > 0) {
    copyBytes(outPtr + (off as usize), db.inputsPtr, inpBytes);
    off += inpBytes;
  }
  if (memoBytes > 0) {
    copyBytes(outPtr + (off as usize), db.memosPtr, memoBytes);
    off += memoBytes;
  }
  if (depBytes > 0) {
    copyBytes(outPtr + (off as usize), db.depsPtr, depBytes);
    off += depBytes;
  }
  if (slabBytes > 0) {
    copyBytes(outPtr + (off as usize), db.valSlabPtr, slabBytes);
    off += slabBytes;
  }
  unsafe { store<i32>(outPtr + (off as usize), db.accumCount); }
  off += 4;
  if (accBytes > 0) {
    copyBytes(outPtr + (off as usize), db.accumPtr, accBytes);
    off += accBytes;
  }
  unsafe { store<i32>(outPtr + (off as usize), db.internCount); }
  off += 4;
  if (intBytes > 0) {
    copyBytes(outPtr + (off as usize), db.internsPtr, intBytes);
    off += intBytes;
  }
  unsafe { store<i32>(outPtr + (off as usize), db.entityCount); }
  off += 4;
  if (entBytes > 0) {
    copyBytes(outPtr + (off as usize), db.entitiesPtr, entBytes);
    off += entBytes;
  }
  unsafe { store<i32>(outPtr + (off as usize), db.structureRevision); }
  off += 4;
  copyBytes(outPtr + (off as usize), db.domainRevPtr, domBytes);
  off += domBytes;
  copyBytes(outPtr + (off as usize), db.domainDurPtr, domBytes);
  off += domBytes;
  unsafe { store<i32>(outPtr + (off as usize), NAME_REV_CAP); }
  off += 4;
  copyBytes(outPtr + (off as usize), db.nameRevHashPtr, nameBytes);
  off += nameBytes;
  copyBytes(outPtr + (off as usize), db.nameRevValPtr, nameBytes);
  return totalBytes;
}

@unsafe
export function queryLoadSnapshot(db: QueryDb, inPtr: usize, inLen: i32): i32 {
  if ((db as usize) == 0 || inPtr == 0 || inLen < 40) return -1;
  let hdr: i32*;
  unsafe { hdr = inPtr as i32*; }
  unsafe { if (hdr[0] != QUERY_SNAP_MAGIC || hdr[1] != 1) return -2; }

  let inpCnt: i32;
  unsafe { inpCnt = hdr[6]; }
  let memoCnt: i32;
  unsafe { memoCnt = hdr[7]; }
  let depCnt: i32;
  unsafe { depCnt = hdr[8]; }
  let slabBytes: i32;
  unsafe { slabBytes = hdr[9]; }
  if (inpCnt < 0 || memoCnt < 0 || depCnt < 0 || slabBytes < 0) {
    return -3;
  }
  let inpBytes: i32 = inpCnt * sizeof(QueryInput);
  let memoBytes: i32 = memoCnt * sizeof(QueryMemo);
  let depBytes: i32 = depCnt * sizeof(QueryDep);
  let need: i32 = 40 + inpBytes + memoBytes + depBytes + slabBytes;
  if (need > inLen) return -4;

  if (inpCnt > db.inputCap) growInputs(db, inpCnt);
  if (memoCnt > db.memoCap) growMemos(db, memoCnt);
  if (depCnt > db.depCap) growDeps(db, depCnt);
  unsafe {
    db.revision = hdr[2];
    db.lastChangedLow = hdr[3];
    db.lastChangedMed = hdr[4];
    db.lastChangedHigh = hdr[5];
  }
  db.inputCount = inpCnt;
  db.memoCount = memoCnt;
  db.depCount = depCnt;
  if (slabBytes > db.valSlabCap) {
    let newCap: i32 = align8(slabBytes + 4096);
    db.valSlabPtr = alloc(newCap);
    db.valSlabCap = newCap;
  }
  db.valSlabOff = slabBytes;
  db.stackDepth = 0;
  db.cancelToken = 0;

  let off: i32 = 40;
  if (inpBytes > 0) {
    copyBytes(db.inputsPtr, inPtr + (off as usize), inpBytes);
    off += inpBytes;
  }
  if (memoBytes > 0) {
    copyBytes(db.memosPtr, inPtr + (off as usize), memoBytes);
    off += memoBytes;
  }
  if (depBytes > 0) {
    copyBytes(db.depsPtr, inPtr + (off as usize), depBytes);
    off += depBytes;
  }
  if (slabBytes > 0) {
    copyBytes(db.valSlabPtr, inPtr + (off as usize), slabBytes);
    off += slabBytes;
  }
  db.accumCount = 0;
  if (off + 4 <= inLen) {
    let accCnt: i32;
    unsafe { accCnt = load<i32>(inPtr + (off as usize)); }
    off += 4;
    if (accCnt >= 0 && off + accCnt * sizeof(QueryAccum) <= inLen) {
      if (accCnt > db.accumCap) growAccum(db, accCnt);
      if (accCnt > 0) {
        copyBytes(db.accumPtr, inPtr + (off as usize), accCnt * sizeof(QueryAccum));
        off += accCnt * sizeof(QueryAccum);
      }
      db.accumCount = accCnt;
    }
  }
  db.internCount = 0;
  if (off + 4 <= inLen) {
    let intCnt: i32;
    unsafe { intCnt = load<i32>(inPtr + (off as usize)); }
    off += 4;
    if (intCnt >= 0 && off + intCnt * sizeof(QueryIntern) <= inLen) {
      if (intCnt > db.internCap) growInterns(db, intCnt);
      if (intCnt > 0) {
        copyBytes(db.internsPtr, inPtr + (off as usize), intCnt * sizeof(QueryIntern));
        off += intCnt * sizeof(QueryIntern);
      }
      db.internCount = intCnt;
    }
  }
  db.entityCount = 0;
  if (off + 4 <= inLen) {
    let entCnt: i32;
    unsafe { entCnt = load<i32>(inPtr + (off as usize)); }
    off += 4;
    if (entCnt > 0 && off + entCnt * sizeof(QueryEntity) <= inLen) {
      if (entCnt > db.entityCap) growEntities(db, entCnt);
      copyBytes(db.entitiesPtr, inPtr + (off as usize), entCnt * sizeof(QueryEntity));
      db.entityCount = entCnt;
      off += entCnt * sizeof(QueryEntity);
    }
  }
  zeroI32Array(db.domainRevPtr, MAX_DOMAINS, 1);
  zeroI32Array(db.domainDurPtr, MAX_DOMAINS, QUERY_DUR_LOW);
  zeroI32Array(db.nameRevHashPtr, NAME_REV_CAP, 0);
  zeroI32Array(db.nameRevValPtr, NAME_REV_CAP, 1);
  let domBytes: i32 = MAX_DOMAINS * 4;
  if (off + 4 + domBytes + domBytes <= inLen) {
    unsafe { db.structureRevision = load<i32>(inPtr + (off as usize)); }
    off += 4;
    copyBytes(db.domainRevPtr, inPtr + (off as usize), domBytes);
    off += domBytes;
    copyBytes(db.domainDurPtr, inPtr + (off as usize), domBytes);
    off += domBytes;
  }
  if (off + 4 <= inLen) {
    let savedNameCap: i32;
    unsafe { savedNameCap = load<i32>(inPtr + (off as usize)); }
    off += 4;
    if (savedNameCap == NAME_REV_CAP && off + NAME_REV_CAP * 8 <= inLen) {
      copyBytes(db.nameRevHashPtr, inPtr + (off as usize), NAME_REV_CAP * 4);
      off += NAME_REV_CAP * 4;
      copyBytes(db.nameRevValPtr, inPtr + (off as usize), NAME_REV_CAP * 4);
    }
  }

  rebuildIndexesAndRevDeps(db);
  return 1;
}

function allocOrFindInputSlotDirect(db: QueryDb, keyId: i32): i32 {
  let idx: i32 = findInputIdx(db, keyId);
  if (idx >= 0) return idx;
  for (let s: i32 = 0; s < db.inputCount; s++) {
    if (inputAt(db, s).used == 0) return s;
  }
  if (db.inputCount >= db.inputCap) growInputs(db, db.inputCap * 2);
  let res: i32 = db.inputCount;
  db.inputCount += 1;
  return res;
}

function allocOrFindMemoSlotDirect(db: QueryDb, queryKind: i32, keyId: i32, argsHash: i32): i32 {
  let idx: i32 = findMemoIdxWith(db, queryKind, keyId, argsHash);
  if (idx >= 0) return idx;
  for (let s: i32 = 0; s < db.memoCount; s++) {
    if (memoAt(db, s).used == 0) return s;
  }
  if (db.memoCount >= db.memoCap) growMemos(db, db.memoCap * 2);
  let res: i32 = db.memoCount;
  db.memoCount += 1;
  return res;
}

@unsafe
export function queryMergeSnapshot(dstDb: QueryDb, srcSnapPtr: usize, srcSnapLen: i32): i32 {
  if ((dstDb as usize) == 0 || srcSnapPtr == 0 || srcSnapLen < 40) return -1;
  let hdr: i32*;
  unsafe { hdr = srcSnapPtr as i32*; }
  unsafe { if (hdr[0] != QUERY_SNAP_MAGIC || hdr[1] != 1) return -2; }

  let srcRev: i32;
  unsafe { srcRev = hdr[2]; }
  let db: QueryDb = dstDb;
  if (srcRev < db.revision) return QUERY_CANCELLED;

  let inpCnt: i32;
  unsafe { inpCnt = hdr[6]; }
  let memoCnt: i32;
  unsafe { memoCnt = hdr[7]; }
  let depCnt: i32;
  unsafe { depCnt = hdr[8]; }
  let slabBytes: i32;
  unsafe { slabBytes = hdr[9]; }
  if (inpCnt < 0 || memoCnt < 0 || depCnt < 0 || slabBytes < 0) return -3;
  let inpBase: usize = srcSnapPtr + 40;
  let memoBase: usize = inpBase + ((inpCnt * sizeof(QueryInput)) as usize);
  let depBase: usize = memoBase + ((memoCnt * sizeof(QueryMemo)) as usize);
  let slabBase: usize = depBase + ((depCnt * sizeof(QueryDep)) as usize);
  let endNeed: i32 = 40 + inpCnt * sizeof(QueryInput) + memoCnt * sizeof(QueryMemo) + depCnt * sizeof(QueryDep) + slabBytes;
  if (endNeed > srcSnapLen) return -4;

  let srcAccCnt: i32 = 0;
  let srcAccBase: usize = 0;
  let metaOff: i32 = endNeed;
  if (metaOff + 4 <= srcSnapLen) {
    unsafe { srcAccCnt = load<i32>(srcSnapPtr + (metaOff as usize)); }
    metaOff += 4;
    srcAccBase = srcSnapPtr + (metaOff as usize);
    if (srcAccCnt >= 0 && metaOff + srcAccCnt * sizeof(QueryAccum) <= srcSnapLen) {
      metaOff += srcAccCnt * sizeof(QueryAccum);
    } else {
      srcAccCnt = 0;
    }
  }
  if (metaOff + 4 <= srcSnapLen) {
    let srcIntCnt: i32;
    unsafe { srcIntCnt = load<i32>(srcSnapPtr + (metaOff as usize)); }
    metaOff += 4;
    if (srcIntCnt >= 0 && metaOff + srcIntCnt * sizeof(QueryIntern) <= srcSnapLen) {
      metaOff += srcIntCnt * sizeof(QueryIntern);
    }
  }
  if (metaOff + 4 <= srcSnapLen) {
    let srcEntCnt: i32;
    unsafe { srcEntCnt = load<i32>(srcSnapPtr + (metaOff as usize)); }
    metaOff += 4;
    if (srcEntCnt >= 0 && metaOff + srcEntCnt * sizeof(QueryEntity) <= srcSnapLen) {
      metaOff += srcEntCnt * sizeof(QueryEntity);
    }
  }
  let domBytes: i32 = MAX_DOMAINS * 4;
  if (metaOff + 4 + domBytes + domBytes <= srcSnapLen) {
    let srcStructRev: i32;
    unsafe { srcStructRev = load<i32>(srcSnapPtr + (metaOff as usize)); }
    if (srcStructRev > db.structureRevision) db.structureRevision = srcStructRev;
    metaOff += 4;
    let dRev: i32*;
    unsafe { dRev = db.domainRevPtr as i32*; }
    let sRevPtr: i32*;
    unsafe { sRevPtr = (srcSnapPtr + (metaOff as usize)) as i32*; }
    for (let di: i32 = 0; di < MAX_DOMAINS; di++) {
      unsafe { if (sRevPtr[di] > dRev[di]) dRev[di] = sRevPtr[di]; }
    }
    metaOff += domBytes;
    let dDur: i32*;
    unsafe { dDur = db.domainDurPtr as i32*; }
    let sDurPtr: i32*;
    unsafe { sDurPtr = (srcSnapPtr + (metaOff as usize)) as i32*; }
    for (let di: i32 = 0; di < MAX_DOMAINS; di++) {
      unsafe { if (sDurPtr[di] > dDur[di]) dDur[di] = sDurPtr[di]; }
    }
  }

  if (srcRev > db.revision) db.revision = srcRev;
  unsafe {
    if (hdr[3] > db.lastChangedLow) db.lastChangedLow = hdr[3];
    if (hdr[4] > db.lastChangedMed) db.lastChangedMed = hdr[4];
    if (hdr[5] > db.lastChangedHigh) db.lastChangedHigh = hdr[5];
  }

  let mark: usize = arenaMark();
  let inpMap: i32*;
  unsafe { inpMap = alloc((inpCnt if inpCnt > 0 else 1) * 4) as i32*; }
  let memoMap: i32*;
  unsafe { memoMap = alloc((memoCnt if memoCnt > 0 else 1) * 4) as i32*; }
  let memoUpdated: u8*;
  unsafe { memoUpdated = alloc(memoCnt if memoCnt > 0 else 1) as u8*; }
  let denseRev: i32*;
  unsafe { denseRev = db.denseInputRevPtr as i32*; }

  for (let i: i32 = 0; i < inpCnt; i++) {
    let sInp: QueryInput;
    unsafe { sInp = (inpBase + ((i * sizeof(QueryInput)) as usize)) as QueryInput; }
    unsafe { if (sInp.used == 0) { inpMap[i] = -1; continue; } }
    let dIdx: i32 = allocOrFindInputSlotDirect(db, sInp.keyId);
    unsafe { inpMap[i] = dIdx; }
    let dInp: QueryInput = inputAt(db, dIdx);
    if (dInp.used == 0 || sInp.changedAt > dInp.changedAt) {
      dInp.used = 1;
      dInp.keyId = sInp.keyId;
      if (sInp.valLen > dInp.valCap) {
        dInp.valOff = allocSlabSlot(dstDb, sInp.valLen);
        dInp.valCap = align8(sInp.valLen);
      }
      if (sInp.valLen > 0) {
        copyBytes(db.valSlabPtr + (dInp.valOff as usize), slabBase + (sInp.valOff as usize), sInp.valLen);
      }
      dInp.valLen = sInp.valLen;
      dInp.hashLo = sInp.hashLo;
      dInp.hashHi = sInp.hashHi;
      dInp.changedAt = sInp.changedAt;
      dInp.durability = sInp.durability;
      hashInsertInput(db, dInp.keyId, dIdx);
      unsafe { if (dInp.keyId >= 0 && dInp.keyId < DENSE_REV_CAP) denseRev[dInp.keyId] = dInp.changedAt; }
    }
  }

  let merged: i32 = 0;
  for (let j: i32 = 0; j < memoCnt; j++) {
    let sM: QueryMemo;
    unsafe { sM = (memoBase + ((j * sizeof(QueryMemo)) as usize)) as QueryMemo; }
    unsafe { if (sM.used == 0) { memoMap[j] = -1; continue; } }
    let dIdx: i32 = allocOrFindMemoSlotDirect(db, sM.queryKind, sM.keyId, sM.argsHash);
    unsafe { memoMap[j] = dIdx; }
    let dM: QueryMemo = memoAt(db, dIdx);
    if (dM.used == 0 || sM.verifiedAt > dM.verifiedAt) {
      dM.used = 1;
      dM.queryKind = sM.queryKind;
      dM.keyId = sM.keyId;
      dM.argsHash = sM.argsHash;
      if (sM.valLen > dM.valCap) {
        dM.valOff = allocSlabSlot(dstDb, sM.valLen);
        dM.valCap = align8(sM.valLen);
      }
      if (sM.valLen > 0) {
        copyBytes(db.valSlabPtr + (dM.valOff as usize), slabBase + (sM.valOff as usize), sM.valLen);
      }
      dM.valLen = sM.valLen;
      dM.hashLo = sM.hashLo;
      dM.hashHi = sM.hashHi;
      dM.verifiedAt = sM.verifiedAt;
      dM.changedAt = sM.changedAt;
      dM.durability = sM.durability;
      dM.inProgress = 0;
      if (sM.recomputeCount > dM.recomputeCount) dM.recomputeCount = sM.recomputeCount;
      dM.backdateCount = sM.backdateCount;
      dM.isVolatile = sM.isVolatile;
      dM.cycleIter = sM.cycleIter;
      dM.cycleStable = sM.cycleStable;
      db.lruTick += 1;
      dM.lastUsedTick = db.lruTick;
      hashInsertMemoWith(db, dM.queryKind, dM.keyId, dM.argsHash, dIdx);
      unsafe { memoUpdated[j] = 1; }
      merged += 1;
    }
  }

  for (let j: i32 = 0; j < memoCnt; j++) {
    unsafe { if (memoUpdated[j] == 0) continue; }
    let sM: QueryMemo;
    unsafe { sM = (memoBase + ((j * sizeof(QueryMemo)) as usize)) as QueryMemo; }
    let dIdx: i32;
    unsafe { dIdx = memoMap[j]; }
    let dM: QueryMemo = memoAt(db, dIdx);
    let dc: i32 = sM.depsLen;
    if (dc > dM.depsCap) {
      if (db.depCount + dc > db.depCap) growDeps(db, db.depCount + dc + 1024);
      dM.depsStart = db.depCount;
      dM.depsCap = dc;
      db.depCount += dc;
    }
    dM.depsLen = dc;
    for (let k: i32 = 0; k < dc; k++) {
      let sDep: QueryDep;
      unsafe { sDep = (depBase + (((sM.depsStart + k) * sizeof(QueryDep)) as usize)) as QueryDep; }
      let dDep: QueryDep = depAt(db, dM.depsStart + k);
      dDep.depKind = sDep.depKind;
      if (sDep.depKind == QUERY_DEP_INPUT && sDep.depIdx >= 0 && sDep.depIdx < inpCnt) {
        unsafe { dDep.depIdx = inpMap[sDep.depIdx]; }
      } else if (sDep.depKind == QUERY_DEP_MEMO && sDep.depIdx >= 0 && sDep.depIdx < memoCnt) {
        unsafe { dDep.depIdx = memoMap[sDep.depIdx]; }
      } else {
        dDep.depIdx = sDep.depIdx;
      }
    }
    clearMemoAccum(db, dIdx);
  }

  for (let a: i32 = 0; a < srcAccCnt; a++) {
    let sAcc: QueryAccum;
    unsafe { sAcc = (srcAccBase + ((a * sizeof(QueryAccum)) as usize)) as QueryAccum; }
    unsafe {
      if (sAcc.memoIdx >= 0 && sAcc.memoIdx < memoCnt && memoUpdated[sAcc.memoIdx] != 0) {
        let dIdx: i32 = memoMap[sAcc.memoIdx];
        if (db.accumCount >= db.accumCap) growAccum(db, db.accumCap * 2);
        let aIdx: i32 = db.accumCount;
        db.accumCount += 1;
        let vOff: i32 = allocSlabSlot(dstDb, sAcc.valLen) if sAcc.valLen > 0 else 0;
        if (sAcc.valLen > 0) {
          copyBytes(db.valSlabPtr + (vOff as usize), slabBase + (sAcc.valOff as usize), sAcc.valLen);
        }
        let dAcc: QueryAccum = accumAt(db, aIdx);
        dAcc.memoIdx = dIdx;
        dAcc.accKind = sAcc.accKind;
        dAcc.valOff = vOff;
        dAcc.valLen = sAcc.valLen;
        dAcc.next = -1;
      }
    }
  }

  arenaReset(mark);
  if (merged > 0) rebuildIndexesAndRevDeps(db);
  return merged;
}

@unsafe
export function queryMemoValPtr(db: QueryDb, memoIdx: i32): usize {
  if ((db as usize) == 0 || memoIdx < 0) return 0;
  let m: QueryMemo = memoAt(db, memoIdx);
  return db.valSlabPtr + (m.valOff as usize);
}

@unsafe
export function queryMemoValLen(db: QueryDb, memoIdx: i32): i32 {
  if ((db as usize) == 0 || memoIdx < 0) return 0;
  return memoAt(db as QueryDb, memoIdx).valLen;
}

@unsafe
export function queryMemoChangedAt(db: QueryDb, memoIdx: i32): i32 {
  if ((db as usize) == 0 || memoIdx < 0) return 0;
  return memoAt(db as QueryDb, memoIdx).changedAt;
}

@unsafe
export function queryMemoRecomputes(db: QueryDb, memoIdx: i32): i32 {
  if ((db as usize) == 0 || memoIdx < 0) return 0;
  return memoAt(db as QueryDb, memoIdx).recomputeCount;
}

@unsafe
export function queryMemoBackdates(db: QueryDb, memoIdx: i32): i32 {
  if ((db as usize) == 0 || memoIdx < 0) return 0;
  return memoAt(db as QueryDb, memoIdx).backdateCount;
}

@unsafe
export function queryMemoKeyId(db: QueryDb, memoIdx: i32): i32 {
  if ((db as usize) == 0 || memoIdx < 0) return -1;
  return memoAt(db as QueryDb, memoIdx).keyId;
}

@unsafe
export function queryMemoKind(db: QueryDb, memoIdx: i32): i32 {
  if ((db as usize) == 0 || memoIdx < 0) return -1;
  return memoAt(db as QueryDb, memoIdx).queryKind;
}

@unsafe
export function queryMemoArgsHash(db: QueryDb, memoIdx: i32): i32 {
  if ((db as usize) == 0 || memoIdx < 0) return 0;
  return memoAt(db as QueryDb, memoIdx).argsHash;
}

export function queryDbStructureRevision(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.structureRevision;
}

export function queryBumpStructureRevision(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  db.structureRevision += 1;
  return db.structureRevision;
}

export function queryDbRevision(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.revision;
}

export function queryDbCompactions(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.compactCount;
}

export function queryDbCycles(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.cycleCount;
}

export function queryDbSlabUsed(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.valSlabOff;
}

export function queryDbHits(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.hits;
}

export function queryDbMisses(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.misses;
}

export function queryDbDurabilitySkips(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.durabilitySkips;
}

export function queryDbDeepVerifies(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.deepVerifies;
}

export function queryDbEvictions(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.evictions;
}

export function queryDbLiveMemos(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.liveMemoCount;
}

export function queryDbCycleFixedPoints(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.cycleFixedPointCount;
}

export function queryDbInputCap(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.inputCap;
}

export function queryDbMemoCap(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  return db.memoCap;
}

export function queryResetStats(db: QueryDb): void {
  if ((db as usize) == 0) return;
  db.hits = 0;
  db.misses = 0;
  db.durabilitySkips = 0;
  db.deepVerifies = 0;
  db.evictions = 0;
}

@unsafe
function dotAppendStr(outPtr: usize, pos: i32, maxCap: i32, sPtr: u8*): i32 {
  let i: i32 = 0;
  unsafe {
    while (sPtr[i] != 0) {
      if (pos < maxCap) store<u8>(outPtr + (pos as usize), sPtr[i]);
      pos += 1;
      i += 1;
    }
  }
  return pos;
}

@unsafe
function dotAppendI32(outPtr: usize, pos: i32, maxCap: i32, val: i32): i32 {
  if (val == 0) {
    unsafe { if (pos < maxCap) store<u8>(outPtr + (pos as usize), 48); }
    return pos + 1;
  }
  let v: i32 = val;
  if (v < 0) {
    unsafe { if (pos < maxCap) store<u8>(outPtr + (pos as usize), 45); }
    pos += 1;
    v = -v;
  }
  let digs: u8*;
  unsafe { digs = alloc(16) as u8*; }
  let n: i32 = 0;
  while (v > 0 && n < 16) {
    unsafe { digs[n] = (48 + (v % 10)) as u8; }
    v = v / 10;
    n += 1;
  }
  for (let i: i32 = n - 1; i >= 0; i--) {
    unsafe { if (pos < maxCap) store<u8>(outPtr + (pos as usize), digs[i]); }
    pos += 1;
  }
  return pos;
}

export function queryExportDot(db: QueryDb, outPtr: usize, maxCap: i32): i32 {
  if ((db as usize) == 0 || outPtr == 0 || maxCap <= 0) return 0;
  let mark: usize = arenaMark();
  let pos: i32 = dotAppendStr(outPtr, 0, maxCap, "digraph QueryDb {\n" as u8*);
  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used == 0) continue;
    for (let d: i32 = 0; d < m.depsLen; d++) {
      let dep: QueryDep = depAt(db, m.depsStart + d);
      if (dep.depKind == QUERY_DEP_INPUT && dep.depIdx >= 0 && dep.depIdx < db.inputCount) {
        let inp: QueryInput = inputAt(db, dep.depIdx);
        pos = dotAppendStr(outPtr, pos, maxCap, "  \"I" as u8*);
        pos = dotAppendI32(outPtr, pos, maxCap, inp.keyId);
        pos = dotAppendStr(outPtr, pos, maxCap, "\" -> \"M" as u8*);
        pos = dotAppendI32(outPtr, pos, maxCap, m.queryKind);
        pos = dotAppendStr(outPtr, pos, maxCap, ":" as u8*);
        pos = dotAppendI32(outPtr, pos, maxCap, m.keyId);
        pos = dotAppendStr(outPtr, pos, maxCap, "\";\n" as u8*);
      } else if (dep.depKind == QUERY_DEP_MEMO && dep.depIdx >= 0 && dep.depIdx < db.memoCount) {
        let dm: QueryMemo = memoAt(db, dep.depIdx);
        pos = dotAppendStr(outPtr, pos, maxCap, "  \"M" as u8*);
        pos = dotAppendI32(outPtr, pos, maxCap, dm.queryKind);
        pos = dotAppendStr(outPtr, pos, maxCap, ":" as u8*);
        pos = dotAppendI32(outPtr, pos, maxCap, dm.keyId);
        pos = dotAppendStr(outPtr, pos, maxCap, "\" -> \"M" as u8*);
        pos = dotAppendI32(outPtr, pos, maxCap, m.queryKind);
        pos = dotAppendStr(outPtr, pos, maxCap, ":" as u8*);
        pos = dotAppendI32(outPtr, pos, maxCap, m.keyId);
        pos = dotAppendStr(outPtr, pos, maxCap, "\";\n" as u8*);
      }
    }
  }
  pos = dotAppendStr(outPtr, pos, maxCap, "}\n" as u8*);
  arenaReset(mark);
  return maxCap if pos > maxCap else pos;
}

// ---------------------------------------------------------------------------
// Content-addressed Merkle helpers (trackable across directories / machines)
// ---------------------------------------------------------------------------

export function queryContentKey(ptr: usize, len: i32): i32 {
  let lo: i32 = queryHashLo(ptr, len);
  let k: i32 = ((lo ^ (len * 16777619)) & 2147483647) | 1048576;
  return k;
}

export function queryMerkleCombine(h1: i32, h2: i32): i32 {
  let m: i32 = (((h1 * 16777619) ^ h2) * 2246822519) & 2147483647;
  return 1 if m == 0 else m;
}

@unsafe
export function querySpecifyWith(
  db: QueryDb,
  queryKind: i32,
  keyId: i32,
  argsHash: i32,
  valPtr: usize,
  valLen: i32
): i32 {
  if ((db as usize) == 0) return -1;
  let idx: i32 = findMemoIdxWith(db, queryKind, keyId, argsHash);
  if (idx < 0) {
    if (db.memoLimit > 0 && db.liveMemoCount >= db.memoLimit) {
      queryEvictLru(db);
    }
    if (db.freeMemoHead >= 0) {
      idx = db.freeMemoHead;
      let fm: QueryMemo = memoAt(db, idx);
      db.freeMemoHead = fm.depsStart;
      fm.depsStart = 0;
      fm.valLen = 0;
    } else {
      if (db.memoCount >= db.memoCap) growMemos(db, db.memoCap * 2);
      idx = db.memoCount;
      db.memoCount += 1;
    }
    db.liveMemoCount += 1;
  }
  let m: QueryMemo = memoAt(db, idx);
  clearMemoAccum(db, idx);
  let len: i32 = valLen if valLen >= 0 else 0;
  let newLo: i32 = queryHashLo(valPtr, len);
  let newHi: i32 = queryHashHi(valPtr, len);
  let isBackdated: bool =
    m.used != 0 &&
    m.recomputeCount > 0 &&
    m.valLen == len &&
    m.hashLo == newLo &&
    m.hashHi == newHi &&
    bytesEqual(db.valSlabPtr + (m.valOff as usize), valPtr, len);

  if (len > m.valCap) {
    m.valOff = allocSlabSlot(db, len);
    m.valCap = align8(len);
  }
  if (len > 0 && valPtr != 0) {
    copyBytes(db.valSlabPtr + (m.valOff as usize), valPtr, len);
  }
  m.used = 1;
  m.queryKind = queryKind;
  m.keyId = keyId;
  m.argsHash = argsHash;
  let oldLen: i32 = m.valLen;
  m.valLen = len;
  db.liveMemoBytes += (len - oldLen);
  m.durability = QUERY_DUR_HIGH;
  m.verifiedAt = db.revision;
  m.depsStart = 0;
  m.depsLen = 0;
  m.inProgress = 0;
  m.isVolatile = 0;
  m.cycleIter = 0;
  m.cycleStable = 0;
  m.recomputeCount += 1;
  if (isBackdated) {
    m.backdateCount += 1;
  } else {
    m.changedAt = db.revision;
    m.hashLo = newLo;
    m.hashHi = newHi;
  }
  db.lruTick += 1;
  m.lastUsedTick = db.lruTick;
  unsafe { store<u8>(db.dirtyFlags + (idx as usize), 0); }
  hashInsertMemoWith(db, queryKind, keyId, argsHash, idx);
  recordDepOnTopFrame(db, QUERY_DEP_MEMO, idx, m.durability);
  enforceSlabBudget(db, idx);
  return idx;
}

@unsafe
export function querySpecify(
  db: QueryDb,
  queryKind: i32,
  keyId: i32,
  valPtr: usize,
  valLen: i32
): i32 {
  return querySpecifyWith(db, queryKind, keyId, 0, valPtr, valLen);
}

// ---------------------------------------------------------------------------
// Abort/Rollback & Batch Input Transactions
// ---------------------------------------------------------------------------

export function queryAbortCompute(db: QueryDb, memoIdx: i32): i32 {
  if ((db as usize) == 0 || memoIdx < 0) return 0;
  if (memoIdx >= db.memoCount) return 0;
  let m: QueryMemo = memoAt(db, memoIdx);
  if (db.stackDepth > 0) {
    let top: QueryFrame = frameAt(db, db.stackDepth - 1);
    if (top.memoIdx == memoIdx) {
      top.depCount = 0;
      db.stackDepth -= 1;
    }
  }
  clearMemoAccum(db, memoIdx);
  m.inProgress = 0;
  if (m.recomputeCount == 0 && m.used != 0) {
    hashDeleteMemoWith(db, m.queryKind, m.keyId, m.argsHash);
    if (db.liveMemoBytes >= m.valLen) db.liveMemoBytes -= m.valLen;
    else db.liveMemoBytes = 0;
    m.used = 0;
    m.valOff = 0;
    m.valLen = 0;
    m.valCap = 0;
    m.depsStart = db.freeMemoHead;
    db.freeMemoHead = memoIdx;
    if (db.liveMemoCount > 0) db.liveMemoCount -= 1;
  }
  return 1;
}

export function queryBeginBatch(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  db.batchDepth += 1;
  return db.batchDepth;
}

export function queryEndBatch(db: QueryDb): i32 {
  if ((db as usize) == 0) return 0;
  if (db.batchDepth > 0) db.batchDepth -= 1;
  if (db.batchDepth == 0) db.batchDirty = 0;
  return db.revision;
}
