// SPDX-License-Identifier: AGPL-3.0-or-later
// GC-Free Linear-Memory Incremental Query Engine (Salsa-style demand-driven memoization).
// Features O(1) hash lookup + dense revision table, 3-tier durability, exact byte-verified early-cutoff
// backdating, reverse-dependency dirty BFS, cycle detection & fixed-point iteration, dead-memo revision
// sweep, interned ingredients, tracked-struct per-field backdating, LRU eviction, volatile flush,
// domain/name deps, accumulators, cooperative cancellation, 1-pass slab compaction, & binary QDB1
// snapshot save/hydrate/parallel merge.
import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";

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

export struct QueryInput {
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

export struct QueryMemo {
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

export struct QueryDep {
  depKind: i32;
  depIdx: i32;
}

struct QueryRevEdge {
  memoIdx: i32;
  nextEdge: i32;
}

struct QueryAccum {
  memoIdx: i32;
  accKind: i32;
  valOff: i32;
  valLen: i32;
  next: i32;
}

struct QueryIntern {
  used: i32;
  domain: i32;
  valOff: i32;
  valLen: i32;
  hashLo: i32;
  hashHi: i32;
  touchedAt: i32;
}

struct QueryEntity {
  used: i32;
  parentMemo: i32;
  disambig: i32;
  entityId: i32;
  touchedPass: i32;
}

struct QueryFrame {
  memoIdx: i32;
  durability: i32;
  depCount: i32;
  depCap: i32;
  depKinds: usize; // ptr<i32>[depCap]
  depIdxs: usize;  // ptr<i32>[depCap]
  isVolatile: i32;
}

export struct QueryDb {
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
    h = h ^ (load<u8>(dataPtr + (i as usize)) as i32);
    h = h * 16777619;
  }
  return h;
}

@unsafe
export function queryHashHi(dataPtr: usize, len: i32): i32 {
  let h: i32 = 971321453;
  for (let i: i32 = 0; i < len; i++) {
    let b: i32 = load<u8>(dataPtr + (i as usize)) as i32;
    h = (h ^ (b + i)) * 2246822519;
  }
  return h ^ (len * 2654435761);
}

function align8(n: i32): i32 {
  let a: i32 = (n + 7) & ~7;
  return a < 8 ? 8 : a;
}

@unsafe
function copyBytes(dst: usize, src: usize, len: i32): void {
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
  }
}

@unsafe
function bytesEqual(a: usize, b: usize, len: i32): bool {
  if (len <= 0) return true;
  if (a == 0 || b == 0) return false;
  if (a == b) return true;
  for (let i: i32 = 0; i < len; i++) {
    if (load<u8>(a + (i as usize)) != load<u8>(b + (i as usize))) return false;
  }
  return true;
}

function zeroI32Array(p: usize, count: i32, val: i32): void {
  let arr: ptr<i32> = p as ptr<i32>;
  for (let i: i32 = 0; i < count; i++) arr[i] = val;
}

function inputAt(db: QueryDb, idx: i32): QueryInput {
  return changetype<QueryInput>(db.inputsPtr + ((idx * sizeof(QueryInput)) as usize));
}

function memoAt(db: QueryDb, idx: i32): QueryMemo {
  return changetype<QueryMemo>(db.memosPtr + ((idx * sizeof(QueryMemo)) as usize));
}

function depAt(db: QueryDb, idx: i32): QueryDep {
  return changetype<QueryDep>(db.depsPtr + ((idx * sizeof(QueryDep)) as usize));
}

function revEdgeAt(db: QueryDb, idx: i32): QueryRevEdge {
  return changetype<QueryRevEdge>(db.revEdgesPtr + ((idx * sizeof(QueryRevEdge)) as usize));
}

function accumAt(db: QueryDb, idx: i32): QueryAccum {
  return changetype<QueryAccum>(db.accumPtr + ((idx * sizeof(QueryAccum)) as usize));
}

function internAt(db: QueryDb, idx: i32): QueryIntern {
  return changetype<QueryIntern>(db.internsPtr + ((idx * sizeof(QueryIntern)) as usize));
}

function entityAt(db: QueryDb, idx: i32): QueryEntity {
  return changetype<QueryEntity>(db.entitiesPtr + ((idx * sizeof(QueryEntity)) as usize));
}

function frameAt(db: QueryDb, idx: i32): QueryFrame {
  return changetype<QueryFrame>(db.stackPtr + ((idx * sizeof(QueryFrame)) as usize));
}

function findInputIdx(db: QueryDb, keyId: i32): i32 {
  let cap: i32 = db.inputHashCap;
  let mask: i32 = cap - 1;
  let tbl: ptr<i32> = db.inputHashPtr as ptr<i32>;
  let slot: i32 = (keyId * 2654435761) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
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
  let tbl: ptr<i32> = db.inputHashPtr as ptr<i32>;
  let slot: i32 = (keyId * 2654435761) & mask;
  let firstTomb: i32 = -1;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
    if (e == 0) {
      let dst: i32 = firstTomb >= 0 ? firstTomb : slot;
      tbl[dst] = idx + 1;
      return;
    }
    if (e < 0) {
      if (firstTomb < 0) firstTomb = slot;
    } else if (e - 1 == idx) {
      return;
    } else {
      let curInp: QueryInput = inputAt(db, e - 1);
      if (curInp.used != 0 && curInp.keyId == keyId) {
        tbl[slot] = idx + 1;
        return;
      }
    }
    slot = (slot + 1) & mask;
  }
  if (firstTomb >= 0) tbl[firstTomb] = idx + 1;
}

function hashDeleteInput(db: QueryDb, keyId: i32): void {
  let cap: i32 = db.inputHashCap;
  let mask: i32 = cap - 1;
  let tbl: ptr<i32> = db.inputHashPtr as ptr<i32>;
  let slot: i32 = (keyId * 2654435761) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
    if (e == 0) return;
    if (e > 0) {
      let inp: QueryInput = inputAt(db, e - 1);
      if (inp.keyId == keyId) {
        tbl[slot] = -1;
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
  let tbl: ptr<i32> = db.memoHashPtr as ptr<i32>;
  let slot: i32 = memoHashSlot(queryKind, keyId, argsHash, mask);
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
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
  let tbl: ptr<i32> = db.memoHashPtr as ptr<i32>;
  let slot: i32 = memoHashSlot(queryKind, keyId, argsHash, mask);
  let firstTomb: i32 = -1;
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
    if (e == 0) {
      let dst: i32 = firstTomb >= 0 ? firstTomb : slot;
      tbl[dst] = idx + 1;
      return;
    }
    if (e < 0) {
      if (firstTomb < 0) firstTomb = slot;
    } else if (e - 1 == idx) {
      return;
    } else {
      let curM: QueryMemo = memoAt(db, e - 1);
      if (curM.used != 0 && curM.queryKind == queryKind && curM.keyId == keyId && curM.argsHash == argsHash) {
        tbl[slot] = idx + 1;
        return;
      }
    }
    slot = (slot + 1) & mask;
  }
  if (firstTomb >= 0) tbl[firstTomb] = idx + 1;
}

function hashInsertMemo(db: QueryDb, queryKind: i32, keyId: i32, idx: i32): void {
  hashInsertMemoWith(db, queryKind, keyId, 0, idx);
}

function hashDeleteMemoWith(db: QueryDb, queryKind: i32, keyId: i32, argsHash: i32): void {
  let cap: i32 = db.memoHashCap;
  let mask: i32 = cap - 1;
  let tbl: ptr<i32> = db.memoHashPtr as ptr<i32>;
  let slot: i32 = memoHashSlot(queryKind, keyId, argsHash, mask);
  for (let p: i32 = 0; p < cap; p++) {
    let e: i32 = tbl[slot];
    if (e == 0) return;
    if (e > 0) {
      let m: QueryMemo = memoAt(db, e - 1);
      if (m.queryKind == queryKind && m.keyId == keyId && m.argsHash == argsHash) {
        tbl[slot] = -1;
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
  let headPtr: ptr<i32> = 0 as ptr<i32>;
  let maxDep: i32 = 0;
  if (depKind == QUERY_DEP_INPUT) {
    headPtr = db.inputRevHead as ptr<i32>;
    maxDep = db.inputCap;
  } else if (depKind == QUERY_DEP_MEMO) {
    headPtr = db.memoRevHead as ptr<i32>;
    maxDep = db.memoCap;
  } else if (depKind == QUERY_DEP_DOMAIN) {
    headPtr = db.domainRevHead as ptr<i32>;
    maxDep = MAX_DOMAINS;
  } else if (depKind == QUERY_DEP_NAME) {
    headPtr = db.nameRevHead as ptr<i32>;
    maxDep = NAME_REV_CAP;
  } else {
    return;
  }
  if (depIdx >= maxDep) return;

  let cur: i32 = headPtr[depIdx];
  while (cur >= 0) {
    let re: QueryRevEdge = revEdgeAt(db, cur);
    if (re.memoIdx == memoIdx) return;
    cur = re.nextEdge;
  }
  if (db.revEdgeCount >= db.revEdgeCap) {
    let newCap: i32 = db.revEdgeCap * 2;
    let newBuf: usize = stdAlloc(newCap * sizeof(QueryRevEdge));
    copyBytes(newBuf, db.revEdgesPtr, db.revEdgeCap * sizeof(QueryRevEdge));
    db.revEdgesPtr = newBuf;
    db.revEdgeCap = newCap;
  }
  let eIdx: i32 = db.revEdgeCount;
  db.revEdgeCount += 1;
  let newRe: QueryRevEdge = revEdgeAt(db, eIdx);
  newRe.memoIdx = memoIdx;
  newRe.nextEdge = headPtr[depIdx];
  headPtr[depIdx] = eIdx;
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

  let denseRev: ptr<i32> = db.denseInputRevPtr as ptr<i32>;
  for (let i: i32 = 0; i < db.inputCount; i++) {
    let inp: QueryInput = inputAt(db, i);
    if (inp.used != 0) {
      hashInsertInput(db, inp.keyId, i);
      if (inp.keyId >= 0 && inp.keyId < DENSE_REV_CAP) {
        denseRev[inp.keyId] = inp.changedAt;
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
  let dirty: ptr<u8> = db.dirtyFlags as ptr<u8>;
  let accHeads: ptr<i32> = db.accumHead as ptr<i32>;
  for (let i: i32 = 0; i < db.memoCap; i++) accHeads[i] = -1;
  for (let i: i32 = 0; i < db.memoCount; i++) {
    dirty[i] = 0;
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
      acc.next = accHeads[acc.memoIdx];
      accHeads[acc.memoIdx] = a;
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

  let newInputs: usize = stdAlloc(newCap * sizeof(QueryInput));
  copyBytes(newInputs, db.inputsPtr, db.inputCount * sizeof(QueryInput));
  db.inputsPtr = newInputs;
  db.inputCap = newCap;

  db.inputHashPtr = stdAlloc(newHashCap * 4);
  db.inputHashCap = newHashCap;
  db.inputRevHead = stdAlloc(newCap * 4);
  rebuildIndexesAndRevDeps(db);
}

function growMemos(db: QueryDb, minCap: i32): void {
  let newCap: i32 = db.memoCap;
  while (newCap < minCap) newCap *= 2;
  let newHashCap: i32 = db.memoHashCap;
  while (newHashCap < newCap * 4) newHashCap *= 2;

  let newMemos: usize = stdAlloc(newCap * sizeof(QueryMemo));
  copyBytes(newMemos, db.memosPtr, db.memoCount * sizeof(QueryMemo));
  db.memosPtr = newMemos;
  db.memoCap = newCap;

  db.memoHashPtr = stdAlloc(newHashCap * 4);
  db.memoHashCap = newHashCap;
  db.memoRevHead = stdAlloc(newCap * 4);
  db.dirtyFlags = stdAlloc(newCap);
  db.accumHead = stdAlloc(newCap * 4);
  rebuildIndexesAndRevDeps(db);
}

function growDeps(db: QueryDb, minCap: i32): void {
  let newCap: i32 = db.depCap;
  while (newCap < minCap) newCap *= 2;
  let newDeps: usize = stdAlloc(newCap * sizeof(QueryDep));
  copyBytes(newDeps, db.depsPtr, db.depCount * sizeof(QueryDep));
  db.depsPtr = newDeps;
  db.depCap = newCap;
}

function growInterns(db: QueryDb, minCap: i32): void {
  let newCap: i32 = db.internCap;
  while (newCap < minCap) newCap *= 2;
  let newBuf: usize = stdAlloc(newCap * sizeof(QueryIntern));
  copyBytes(newBuf, db.internsPtr, db.internCount * sizeof(QueryIntern));
  db.internsPtr = newBuf;
  db.internCap = newCap;
}

function growEntities(db: QueryDb, minCap: i32): void {
  let newCap: i32 = db.entityCap;
  while (newCap < minCap) newCap *= 2;
  let newBuf: usize = stdAlloc(newCap * sizeof(QueryEntity));
  copyBytes(newBuf, db.entitiesPtr, db.entityCount * sizeof(QueryEntity));
  db.entitiesPtr = newBuf;
  db.entityCap = newCap;
}

export function queryNew(valSlabBytes: i32): usize {
  let cap: i32 = valSlabBytes >= 4096 ? valSlabBytes : 4096;
  let dbPtr: usize = stdAlloc(sizeof(QueryDb));
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  db.revision = 1;
  db.lastChangedLow = 1;
  db.lastChangedMed = 1;
  db.lastChangedHigh = 1;
  db.inputCap = INIT_INPUTS;
  db.inputsPtr = stdAlloc(INIT_INPUTS * sizeof(QueryInput));
  db.memoCap = INIT_MEMOS;
  db.memosPtr = stdAlloc(INIT_MEMOS * sizeof(QueryMemo));
  db.depCap = INIT_DEPS;
  db.depsPtr = stdAlloc(INIT_DEPS * sizeof(QueryDep));
  db.stackPtr = stdAlloc(MAX_STACK * sizeof(QueryFrame));
  for (let i: i32 = 0; i < MAX_STACK; i++) {
    let fr: QueryFrame = frameAt(db, i);
    fr.depCap = MAX_FRAME_DEPS;
    fr.depKinds = stdAlloc(MAX_FRAME_DEPS * 4);
    fr.depIdxs = stdAlloc(MAX_FRAME_DEPS * 4);
  }
  db.valSlabCap = align8(cap);
  db.valSlabPtr = stdAlloc(db.valSlabCap);
  db.valSlabOff = 0;

  db.inputHashCap = INIT_INPUT_HASH;
  db.inputHashPtr = stdAlloc(INIT_INPUT_HASH * 4);
  db.memoHashCap = INIT_MEMO_HASH;
  db.memoHashPtr = stdAlloc(INIT_MEMO_HASH * 4);
  db.denseInputRevPtr = stdAlloc(DENSE_REV_CAP * 4);
  db.revEdgeCap = INIT_REV_EDGES;
  db.revEdgesPtr = stdAlloc(INIT_REV_EDGES * sizeof(QueryRevEdge));
  db.revEdgeCount = 0;
  db.inputRevHead = stdAlloc(INIT_INPUTS * 4);
  db.memoRevHead = stdAlloc(INIT_MEMOS * 4);
  db.domainRevHead = stdAlloc(MAX_DOMAINS * 4);
  db.nameRevHead = stdAlloc(NAME_REV_CAP * 4);
  zeroI32Array(db.inputRevHead, INIT_INPUTS, -1);
  zeroI32Array(db.memoRevHead, INIT_MEMOS, -1);
  zeroI32Array(db.domainRevHead, MAX_DOMAINS, -1);
  zeroI32Array(db.nameRevHead, NAME_REV_CAP, -1);
  db.dirtyFlags = stdAlloc(INIT_MEMOS);

  db.memoLimit = 0; // 0 = auto-grow unbounded; >0 enables bounded LRU eviction
  db.domainRevPtr = stdAlloc(MAX_DOMAINS * 4);
  zeroI32Array(db.domainRevPtr, MAX_DOMAINS, 1);
  db.domainDurPtr = stdAlloc(MAX_DOMAINS * 4);
  zeroI32Array(db.domainDurPtr, MAX_DOMAINS, QUERY_DUR_LOW);
  db.nameRevHashPtr = stdAlloc(NAME_REV_CAP * 4);
  db.nameRevValPtr = stdAlloc(NAME_REV_CAP * 4);
  zeroI32Array(db.nameRevValPtr, NAME_REV_CAP, 1);

  db.accumCap = INIT_ACCUM;
  db.accumPtr = stdAlloc(INIT_ACCUM * sizeof(QueryAccum));
  db.accumCount = 0;
  db.accumHead = stdAlloc(INIT_MEMOS * 4);
  zeroI32Array(db.accumHead, INIT_MEMOS, -1);

  db.internCap = INIT_INTERN;
  db.internsPtr = stdAlloc(INIT_INTERN * sizeof(QueryIntern));
  db.internCount = 0;

  db.entityCap = INIT_ENTITIES;
  db.entitiesPtr = stdAlloc(INIT_ENTITIES * sizeof(QueryEntity));
  db.entityCount = 0;
  db.deadEntitiesReclaimed = 0;
  db.slabBudget = 0;
  db.structureRevision = 1;
  db.freeMemoHead = -1;
  db.freeInputHead = -1;
  db.liveMemoBytes = 0;
  db.batchDepth = 0;
  db.batchDirty = 0;
  return dbPtr;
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
export function queryCompact(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (db.stackDepth == 0 && db.revEdgeCount > db.memoCount * 4 + 256) {
    compactRevEdges(db);
  }
  let mark: usize = stdArenaMark();
  let tmpPtr: usize = stdAlloc(db.valSlabCap);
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
  stdArenaReset(mark);
  return newOff;
}

function allocSlabSlot(dbPtr: usize, dataLen: i32): i32 {
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let need: i32 = align8(dataLen);
  if (db.valSlabOff + need > db.valSlabCap) {
    queryCompact(dbPtr);
  }
  if (db.valSlabOff + need > db.valSlabCap) {
    let newCap: i32 = db.valSlabCap * 2;
    if (newCap < db.valSlabOff + need) newCap = align8(db.valSlabOff + need + 4096);
    let newSlab: usize = stdAlloc(newCap);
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
  let kinds: ptr<i32> = fr.depKinds as ptr<i32>;
  let idxs: ptr<i32> = fr.depIdxs as ptr<i32>;
  for (let i: i32 = 0; i < fr.depCount; i++) {
    if (kinds[i] == depKind && idxs[i] == depIdx) return;
  }
  if (fr.depCount >= fr.depCap) {
    let newCap: i32 = fr.depCap * 2;
    let newKinds: usize = stdAlloc(newCap * 4);
    let newIdxs: usize = stdAlloc(newCap * 4);
    copyBytes(newKinds, fr.depKinds, fr.depCap * 4);
    copyBytes(newIdxs, fr.depIdxs, fr.depCap * 4);
    fr.depKinds = newKinds;
    fr.depIdxs = newIdxs;
    fr.depCap = newCap;
    kinds = newKinds as ptr<i32>;
    idxs = newIdxs as ptr<i32>;
  }
  kinds[fr.depCount] = depKind;
  idxs[fr.depCount] = depIdx;
  fr.depCount += 1;
}

@unsafe
export function querySetInput(
  dbPtr: usize,
  keyId: i32,
  dataPtr: usize,
  dataLen: i32,
  durability: i32
): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let len: i32 = dataLen >= 0 ? dataLen : 0;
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
    inp.valOff = allocSlabSlot(dbPtr, len);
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
    let denseRev: ptr<i32> = db.denseInputRevPtr as ptr<i32>;
    denseRev[keyId] = db.revision;
  }

  db.lastChangedLow = db.revision;
  if (dur >= QUERY_DUR_MED) db.lastChangedMed = db.revision;
  if (dur >= QUERY_DUR_HIGH) db.lastChangedHigh = db.revision;
  return 1;
}

export function queryInputRevision(dbPtr: usize, keyId: i32): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (keyId >= 0 && keyId < DENSE_REV_CAP) {
    return (db.denseInputRevPtr as ptr<i32>)[keyId];
  }
  let idx: i32 = findInputIdx(db, keyId);
  return idx >= 0 ? inputAt(db, idx).changedAt : 0;
}

@unsafe
export function queryGetInputPtr(dbPtr: usize, keyId: i32): usize {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let idx: i32 = findInputIdx(db, keyId);
  if (idx < 0) return 0;
  let inp: QueryInput = inputAt(db, idx);
  recordDepOnTopFrame(db, QUERY_DEP_INPUT, idx, inp.durability);
  return db.valSlabPtr + (inp.valOff as usize);
}

export function queryGetInputLen(dbPtr: usize, keyId: i32): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let idx: i32 = findInputIdx(db, keyId);
  if (idx < 0) return 0;
  return inputAt(db, idx).valLen;
}

function trackedFieldKey(entityId: i32, fieldIdx: i32): i32 {
  return TRACKED_FIELD_KEY_BASE + (((entityId * 64) + (fieldIdx & 63)) & 262143);
}

export function querySetField(
  dbPtr: usize,
  entityId: i32,
  fieldIdx: i32,
  dataPtr: usize,
  dataLen: i32,
  durability: i32
): i32 {
  return querySetInput(dbPtr, trackedFieldKey(entityId, fieldIdx), dataPtr, dataLen, durability);
}

export function queryGetFieldPtr(dbPtr: usize, entityId: i32, fieldIdx: i32): usize {
  return queryGetInputPtr(dbPtr, trackedFieldKey(entityId, fieldIdx));
}

export function queryGetFieldLen(dbPtr: usize, entityId: i32, fieldIdx: i32): i32 {
  return queryGetInputLen(dbPtr, trackedFieldKey(entityId, fieldIdx));
}

export function queryFieldChangedAt(dbPtr: usize, entityId: i32, fieldIdx: i32): i32 {
  return queryInputRevision(dbPtr, trackedFieldKey(entityId, fieldIdx));
}

export function queryTrackEntity(dbPtr: usize, disambig: i32): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let parentMemo: i32 = db.stackDepth > 0 ? frameAt(db, db.stackDepth - 1).memoIdx : -1;
  let curPass: i32 = parentMemo >= 0 ? memoAt(db, parentMemo).recomputeCount + 1 : 1;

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
  dbPtr: usize,
  contentPtr: usize,
  contentLen: i32,
  occurrence: i32
): i32 {
  let d: i32 = queryMerkleCombine(queryContentKey(contentPtr, contentLen), occurrence + 1);
  return queryTrackEntity(dbPtr, d);
}

function sweepDeadChildEntities(dbPtr: usize, parentMemo: i32, livePass: i32): void {
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let denseRev: ptr<i32> = db.denseInputRevPtr as ptr<i32>;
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
          if (inp.keyId < DENSE_REV_CAP) denseRev[inp.keyId] = 0;
        }
      }
      e.used = 0;
      db.deadEntitiesReclaimed += 1;
    }
  }
}

export function queryDbDeadEntitiesReclaimed(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).deadEntitiesReclaimed;
}

export function queryLiveEntityCount(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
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
  let isDirty0: bool = (load<u8>(db.dirtyFlags + (startIdx as usize)) as i32) != 0;
  if (!isDirty0) {
    if (m0.verifiedAt == db.revision) return 1;
    if (m0.verifiedAt >= lastChangedForDur(db, m0.durability)) {
      db.durabilitySkips += 1;
      m0.verifiedAt = db.revision;
      return 1;
    }
  }

  let maxStk: i32 = db.memoCount + 16;
  let mark: usize = stdArenaMark();
  let stkMemo: ptr<i32> = stdAlloc(maxStk * 4) as ptr<i32>;
  let stkDep: ptr<i32> = stdAlloc(maxStk * 4) as ptr<i32>;
  let inStk: ptr<u8> = stdAlloc(db.memoCap) as ptr<u8>;
  for (let zi: i32 = 0; zi < db.memoCap; zi++) inStk[zi] = 0;
  let top: i32 = 1;
  stkMemo[0] = startIdx;
  stkDep[0] = 0;
  inStk[startIdx] = 1;
  db.deepVerifies += 1;

  let denseRev: ptr<i32> = db.denseInputRevPtr as ptr<i32>;
  let domRev: ptr<i32> = db.domainRevPtr as ptr<i32>;
  let nameRev: ptr<i32> = db.nameRevValPtr as ptr<i32>;
  let ok: i32 = 1;

  while (top > 0) {
    let f: i32 = top - 1;
    let idx: i32 = stkMemo[f];
    let di: i32 = stkDep[f];
    let m: QueryMemo = memoAt(db, idx);
    if (di >= m.depsLen) {
      if ((load<u8>(db.dirtyFlags + (idx as usize)) as i32) != 0) {
        store<u8>(db.dirtyFlags + (idx as usize), 0);
      }
      m.verifiedAt = db.revision;
      inStk[idx] = 0;
      top -= 1;
      continue;
    }
    stkDep[f] = di + 1;
    let dep: QueryDep = depAt(db, m.depsStart + di);
    if (dep.depKind == QUERY_DEP_INPUT) {
      let inp: QueryInput = inputAt(db, dep.depIdx);
      if (inp.used == 0) { ok = 0; break; }
      let rev: i32 = (inp.keyId >= 0 && inp.keyId < DENSE_REV_CAP) ? denseRev[inp.keyId] : inp.changedAt;
      if (rev > m.verifiedAt) { ok = 0; break; }
    } else if (dep.depKind == QUERY_DEP_DOMAIN) {
      if (dep.depIdx >= 0 && dep.depIdx < MAX_DOMAINS && domRev[dep.depIdx] > m.verifiedAt) { ok = 0; break; }
    } else if (dep.depKind == QUERY_DEP_NAME) {
      if (dep.depIdx >= 0 && dep.depIdx < NAME_REV_CAP && nameRev[dep.depIdx] > m.verifiedAt) { ok = 0; break; }
    } else if (dep.depKind == QUERY_DEP_MEMO) {
      let cIdx: i32 = dep.depIdx;
      if (cIdx < 0 || cIdx >= db.memoCount) { ok = 0; break; }
      let dm: QueryMemo = memoAt(db, cIdx);
      if (dm.used == 0 || dm.isVolatile != 0) { ok = 0; break; }
      if (inStk[cIdx] != 0) { ok = 0; break; }
      let cDirty: bool = (load<u8>(db.dirtyFlags + (cIdx as usize)) as i32) != 0;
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
        stkMemo[top] = cIdx;
        stkDep[top] = 0;
        inStk[cIdx] = 1;
        top += 1;
      }
    }
  }

  stdArenaReset(mark);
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
        store<i32>(outKindPtr, dm.queryKind);
        store<i32>(outKeyPtr, dm.keyId);
        return 1;
      }
    }
  }
  return 0;
}

@unsafe
export function queryFindStaleDepWith(
  dbPtr: usize,
  queryKind: i32,
  keyId: i32,
  argsHash: i32,
  outKindPtr: usize,
  outKeyPtr: usize
): i32 {
  if (dbPtr == 0 || outKindPtr == 0 || outKeyPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let idx: i32 = findMemoIdxWith(db, queryKind, keyId, argsHash);
  if (idx < 0) return 0;
  if (findStaleMemoDepRec(db, idx, 0, outKindPtr, outKeyPtr) != 0) {
    return 1;
  }
  let m: QueryMemo = memoAt(db, idx);
  if ((load<u8>(db.dirtyFlags + (idx as usize)) as i32) != 0 && m.isVolatile == 0) {
    let allClean: bool = true;
    let denseRev: ptr<i32> = db.denseInputRevPtr as ptr<i32>;
    let domRev: ptr<i32> = db.domainRevPtr as ptr<i32>;
    let nameRev: ptr<i32> = db.nameRevValPtr as ptr<i32>;
    for (let i: i32 = 0; i < m.depsLen; i++) {
      let dep: QueryDep = depAt(db, m.depsStart + i);
      if (dep.depKind == QUERY_DEP_INPUT) {
        let inp: QueryInput = inputAt(db, dep.depIdx);
        let rev: i32 = (inp.keyId >= 0 && inp.keyId < DENSE_REV_CAP) ? denseRev[inp.keyId] : inp.changedAt;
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
  return 0;
}

@unsafe
export function queryFindStaleDep(
  dbPtr: usize,
  queryKind: i32,
  keyId: i32,
  outKindPtr: usize,
  outKeyPtr: usize
): i32 {
  return queryFindStaleDepWith(dbPtr, queryKind, keyId, 0, outKindPtr, outKeyPtr);
}

export function querySetMemoLimit(dbPtr: usize, limit: i32): void {
  if (dbPtr == 0) return;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (limit <= 0) {
    db.memoLimit = 0;
    return;
  }
  db.memoLimit = limit < 2 ? 2 : limit;
}

export function queryPinMemoWith(dbPtr: usize, queryKind: i32, keyId: i32, argsHash: i32, pinned: i32): i32 {
  if (dbPtr == 0) return -1;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let idx: i32 = findMemoIdxWith(db, queryKind, keyId, argsHash);
  if (idx < 0) return -1;
  memoAt(db, idx).pinned = pinned != 0 ? 1 : 0;
  return idx;
}

export function queryPinMemo(dbPtr: usize, queryKind: i32, keyId: i32, pinned: i32): i32 {
  return queryPinMemoWith(dbPtr, queryKind, keyId, 0, pinned);
}

export function querySetSlabBudget(dbPtr: usize, maxBytes: i32): void {
  if (dbPtr == 0) return;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  db.slabBudget = maxBytes > 0 ? maxBytes : 0;
}

export function queryLiveMemoBytes(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  return changetype<QueryDb>(dbPtr).liveMemoBytes;
}

function enforceSlabBudget(dbPtr: usize, excludeIdx: i32): void {
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (db.slabBudget <= 0) return;
  while (queryLiveMemoBytes(dbPtr) > db.slabBudget) {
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
    queryEvictMemo(dbPtr, bestIdx);
  }
}

export function queryEvictLru(dbPtr: usize): i32 {
  if (dbPtr == 0) return -1;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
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
    queryEvictMemo(dbPtr, bestIdx);
    return bestIdx;
  }
  return -1;
}

export function querySweepStale(dbPtr: usize, maxAgeRevs: i32): i32 {
  if (dbPtr == 0 || maxAgeRevs < 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let cutoff: i32 = db.revision - maxAgeRevs;
  let swept: i32 = 0;
  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used != 0 && m.inProgress == 0 && m.pinned == 0 && m.verifiedAt < cutoff) {
      swept += queryEvictMemo(dbPtr, i);
    }
  }
  if (swept > 0) rebuildIndexesAndRevDeps(db);
  return swept;
}

@unsafe
export function queryIntern(dbPtr: usize, domain: i32, dataPtr: usize, dataLen: i32): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let len: i32 = dataLen >= 0 ? dataLen : 0;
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
  let vOff: i32 = len > 0 ? allocSlabSlot(dbPtr, len) : 0;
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

export function queryTouchIntern(dbPtr: usize, internId: i32): void {
  if (dbPtr == 0 || internId <= 0) return;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let idx: i32 = internId - 1;
  if (idx >= db.internCount) return;
  let ent: QueryIntern = internAt(db, idx);
  if (ent.used != 0) ent.touchedAt = db.revision;
}

export function querySweepInterns(dbPtr: usize, maxAgeRevs: i32): i32 {
  if (dbPtr == 0 || maxAgeRevs < 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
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
export function queryInternPtr(dbPtr: usize, internId: i32): usize {
  if (dbPtr == 0 || internId <= 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let idx: i32 = internId - 1;
  if (idx >= db.internCount) return 0;
  let ent: QueryIntern = internAt(db, idx);
  if (ent.used == 0) return 0;
  return db.valSlabPtr + (ent.valOff as usize);
}

export function queryInternLen(dbPtr: usize, internId: i32): i32 {
  if (dbPtr == 0 || internId <= 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let idx: i32 = internId - 1;
  if (idx >= db.internCount) return 0;
  let ent: QueryIntern = internAt(db, idx);
  return ent.used != 0 ? ent.valLen : 0;
}

export function queryInternCount(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < db.internCount; i++) {
    if (internAt(db, i).used != 0) cnt += 1;
  }
  return cnt;
}

export function queryMarkVolatile(dbPtr: usize, memoIdx: i32): void {
  if (dbPtr == 0 || memoIdx < 0) return;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (memoIdx >= db.memoCount) return;
  let m: QueryMemo = memoAt(db, memoIdx);
  m.isVolatile = 1;
  m.durability = QUERY_DUR_LOW;
}

export function queryMarkCurrentVolatile(dbPtr: usize): void {
  if (dbPtr == 0) return;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (db.stackDepth <= 0) return;
  let fr: QueryFrame = frameAt(db, db.stackDepth - 1);
  fr.isVolatile = 1;
  fr.durability = QUERY_DUR_LOW;
}

export function querySetDomainDurability(dbPtr: usize, domainId: i32, durability: i32): void {
  if (dbPtr == 0 || domainId < 0 || domainId >= MAX_DOMAINS) return;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let d: i32 = durability < QUERY_DUR_LOW ? QUERY_DUR_LOW : (durability > QUERY_DUR_HIGH ? QUERY_DUR_HIGH : durability);
  (db.domainDurPtr as ptr<i32>)[domainId] = d;
}

export function queryGetDomainDurability(dbPtr: usize, domainId: i32): i32 {
  if (dbPtr == 0 || domainId < 0 || domainId >= MAX_DOMAINS) return QUERY_DUR_LOW;
  return (changetype<QueryDb>(dbPtr).domainDurPtr as ptr<i32>)[domainId];
}

export function queryGetDomainRevision(dbPtr: usize, domainId: i32): i32 {
  if (dbPtr == 0 || domainId < 0 || domainId >= MAX_DOMAINS) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let dur: i32 = (db.domainDurPtr as ptr<i32>)[domainId];
  recordDepOnTopFrame(db, QUERY_DEP_DOMAIN, domainId, dur);
  return (db.domainRevPtr as ptr<i32>)[domainId];
}

export function queryInvalidateDomain(dbPtr: usize, domainId: i32): i32 {
  if (dbPtr == 0 || domainId < 0 || domainId >= MAX_DOMAINS) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let dur: i32 = (db.domainDurPtr as ptr<i32>)[domainId];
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
  let domRev: ptr<i32> = db.domainRevPtr as ptr<i32>;
  domRev[domainId] = db.revision;
  return db.revision;
}

function findOrAllocNameSlot(db: QueryDb, namePtr: usize, nameLen: i32): i32 {
  let nh: i32 = queryHashLo(namePtr, nameLen) ^ queryHashHi(namePtr, nameLen);
  if (nh == 0) nh = 1;
  let tbl: ptr<i32> = db.nameRevHashPtr as ptr<i32>;
  let slot: i32 = nh & NAME_REV_MASK;
  for (let p: i32 = 0; p < NAME_REV_CAP; p++) {
    let cur: i32 = tbl[slot];
    if (cur == 0) {
      tbl[slot] = nh;
      (db.nameRevValPtr as ptr<i32>)[slot] = 1;
      return slot;
    }
    if (cur == nh) return slot;
    slot = (slot + 1) & NAME_REV_MASK;
  }
  return nh & NAME_REV_MASK;
}

export function queryDependOnName(dbPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (dbPtr == 0 || nameLen <= 0) return -1;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let slot: i32 = findOrAllocNameSlot(db, namePtr, nameLen);
  recordDepOnTopFrame(db, QUERY_DEP_NAME, slot, QUERY_DUR_LOW);
  return slot;
}

export function queryInvalidateByName(dbPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (dbPtr == 0 || nameLen <= 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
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
  (db.nameRevValPtr as ptr<i32>)[slot] = db.revision;
  return db.revision;
}

export function queryCancel(dbPtr: usize): void {
  if (dbPtr == 0) return;
  changetype<QueryDb>(dbPtr).cancelToken = 1;
}

export function queryResetCancel(dbPtr: usize): void {
  if (dbPtr == 0) return;
  changetype<QueryDb>(dbPtr).cancelToken = 0;
}

export function queryIsCancelled(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  return changetype<QueryDb>(dbPtr).cancelToken != 0 ? 1 : 0;
}

export function queryDbCancelledCount(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).cancelledCount;
}

export function queryCheckMemoWith(dbPtr: usize, queryKind: i32, keyId: i32, argsHash: i32): i32 {
  if (dbPtr == 0) return -1;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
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
    db.misses += 1;
    return -1;
  }
  db.hits += 1;
  db.lruTick += 1;
  m.lastUsedTick = db.lruTick;
  recordDepOnTopFrame(db, QUERY_DEP_MEMO, idx, m.durability);
  return idx;
}

export function queryCheckMemo(dbPtr: usize, queryKind: i32, keyId: i32): i32 {
  return queryCheckMemoWith(dbPtr, queryKind, keyId, 0);
}

export function queryCheckMemoOrProvisionalWith(
  dbPtr: usize,
  queryKind: i32,
  keyId: i32,
  argsHash: i32,
  outStatusPtr: ptr<i32>
): i32 {
  if (dbPtr == 0) {
    if (outStatusPtr != 0) outStatusPtr[0] = QUERY_STATUS_MISS;
    return -1;
  }
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (db.cancelToken != 0) {
    db.cancelledCount += 1;
    if (outStatusPtr != 0) outStatusPtr[0] = QUERY_CANCELLED;
    return QUERY_CANCELLED;
  }
  let idx: i32 = findMemoIdxWith(db, queryKind, keyId, argsHash);
  if (idx >= 0 && memoAt(db, idx).inProgress != 0) {
    db.cycleCount += 1;
    recordDepOnTopFrame(db, QUERY_DEP_MEMO, idx, QUERY_DUR_LOW);
    if (outStatusPtr != 0) outStatusPtr[0] = QUERY_STATUS_PROVISIONAL;
    return idx;
  }
  let res: i32 = queryCheckMemoWith(dbPtr, queryKind, keyId, argsHash);
  if (outStatusPtr != 0) {
    outStatusPtr[0] = res >= 0 ? QUERY_STATUS_HIT : QUERY_STATUS_MISS;
  }
  return res;
}

export function queryCheckMemoOrProvisional(
  dbPtr: usize,
  queryKind: i32,
  keyId: i32,
  outStatusPtr: ptr<i32>
): i32 {
  return queryCheckMemoOrProvisionalWith(dbPtr, queryKind, keyId, 0, outStatusPtr);
}

export function queryTryClaim(
  dbPtr: usize,
  queryKind: i32,
  keyId: i32,
  ownerId: i32,
  outMemoPtr: ptr<i32>
): i32 {
  if (dbPtr == 0) {
    if (outMemoPtr != 0) outMemoPtr[0] = -1;
    return -1;
  }
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (db.cancelToken != 0) {
    db.cancelledCount += 1;
    if (outMemoPtr != 0) outMemoPtr[0] = -1;
    return QUERY_CANCELLED;
  }
  let existing: i32 = findMemoIdx(db, queryKind, keyId);
  if (existing >= 0) {
    let em: QueryMemo = memoAt(db, existing);
    if (em.inProgress != 0) {
      if (outMemoPtr != 0) outMemoPtr[0] = existing;
      if (em.claimOwner == ownerId) {
        db.cycleCount += 1;
        return QUERY_CLAIM_CYCLE;
      }
      return QUERY_CLAIM_WAIT;
    }
  }
  let hit: i32 = queryCheckMemo(dbPtr, queryKind, keyId);
  if (hit >= 0) {
    if (outMemoPtr != 0) outMemoPtr[0] = hit;
    return QUERY_CLAIM_HIT;
  }
  let idx: i32 = queryBeginCompute(dbPtr, queryKind, keyId);
  if (idx < 0) {
    if (outMemoPtr != 0) outMemoPtr[0] = idx;
    return idx;
  }
  memoAt(db, idx).claimOwner = ownerId;
  if (outMemoPtr != 0) outMemoPtr[0] = idx;
  return QUERY_CLAIM_CLAIMED;
}

export function queryPublishClaim(
  dbPtr: usize,
  memoIdx: i32,
  dataPtr: usize,
  dataLen: i32
): i32 {
  if (dbPtr != 0 && memoIdx >= 0) {
    let db: QueryDb = changetype<QueryDb>(dbPtr);
    if (memoIdx < db.memoCap) memoAt(db, memoIdx).claimOwner = 0;
  }
  return queryEndCompute(dbPtr, memoIdx, dataPtr, dataLen);
}

function clearMemoAccum(db: QueryDb, memoIdx: i32): void {
  if (memoIdx < 0 || memoIdx >= db.memoCap) return;
  let accHeads: ptr<i32> = db.accumHead as ptr<i32>;
  let cur: i32 = accHeads[memoIdx];
  while (cur >= 0) {
    let acc: QueryAccum = accumAt(db, cur);
    let nxt: i32 = acc.next;
    acc.memoIdx = -1;
    acc.valOff = 0;
    acc.valLen = 0;
    acc.next = -1;
    cur = nxt;
  }
  accHeads[memoIdx] = -1;
}

export function queryBeginComputeWith(dbPtr: usize, queryKind: i32, keyId: i32, argsHash: i32): i32 {
  if (dbPtr == 0) return -1;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let idx: i32 = findMemoIdxWith(db, queryKind, keyId, argsHash);
  if (idx < 0) {
    if (db.memoLimit > 0 && db.liveMemoCount >= db.memoLimit) {
      queryEvictLru(dbPtr);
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

export function queryBeginCompute(dbPtr: usize, queryKind: i32, keyId: i32): i32 {
  return queryBeginComputeWith(dbPtr, queryKind, keyId, 0);
}

function compactMemoDeps(db: QueryDb): void {
  let mark: usize = stdArenaMark();
  let total: i32 = 0;
  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used != 0 && m.depsLen > 0) total += m.depsLen;
  }
  let tmp: usize = stdAlloc((total > 0 ? total : 1) * sizeof(QueryDep));
  let dstOff: i32 = 0;
  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used != 0 && m.depsLen > 0) {
      let n: i32 = m.depsLen;
      for (let k: i32 = 0; k < n; k++) {
        let sDep: QueryDep = depAt(db, m.depsStart + k);
        let dDep: QueryDep = changetype<QueryDep>(tmp + (((dstOff + k) * sizeof(QueryDep)) as usize));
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
    let sDep: QueryDep = changetype<QueryDep>(tmp + ((i * sizeof(QueryDep)) as usize));
    dDep.depKind = sDep.depKind;
    dDep.depIdx = sDep.depIdx;
  }
  db.depCount = dstOff;
  stdArenaReset(mark);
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
  let kinds: ptr<i32> = fr.depKinds as ptr<i32>;
  let idxs: ptr<i32> = fr.depIdxs as ptr<i32>;
  if (db.revEdgeCount + dc > db.revEdgeCap) {
    rebuildIndexesAndRevDeps(db);
  }
  for (let i: i32 = 0; i < dc; i++) {
    let dep: QueryDep = depAt(db, m.depsStart + i);
    dep.depKind = kinds[i];
    dep.depIdx = idxs[i];
    linkRevEdgeDirect(db, kinds[i], idxs[i], memoIdx);
  }
}

@unsafe
export function queryEndCompute(
  dbPtr: usize,
  memoIdx: i32,
  dataPtr: usize,
  dataLen: i32
): i32 {
  if (dbPtr == 0 || memoIdx < 0) return -1;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let m: QueryMemo = memoAt(db, memoIdx);
  let len: i32 = dataLen >= 0 ? dataLen : 0;
  let newLo: i32 = queryHashLo(dataPtr, len);
  let newHi: i32 = queryHashHi(dataPtr, len);

  let isBackdated: bool =
    m.recomputeCount > 0 &&
    m.valLen == len &&
    m.hashLo == newLo &&
    m.hashHi == newHi &&
    bytesEqual(db.valSlabPtr + (m.valOff as usize), dataPtr, len);

  if (len > m.valCap) {
    m.valOff = allocSlabSlot(dbPtr, len);
    m.valCap = align8(len);
  }
  if (len > 0 && dataPtr != 0) {
    copyBytes(db.valSlabPtr + (m.valOff as usize), dataPtr, len);
  }
  let livePass: i32 = m.recomputeCount + 1;
  sweepDeadChildEntities(dbPtr, memoIdx, livePass);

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

  store<u8>(db.dirtyFlags + (memoIdx as usize), 0);
  m.inProgress = 0;
  recordDepOnTopFrame(db, QUERY_DEP_MEMO, memoIdx, m.durability);
  enforceSlabBudget(dbPtr, memoIdx);
  return memoIdx;
}

@unsafe
export function queryBeginCycleWith(
  dbPtr: usize,
  queryKind: i32,
  keyId: i32,
  argsHash: i32,
  initValPtr: usize,
  initValLen: i32
): i32 {
  let idx: i32 = queryBeginComputeWith(dbPtr, queryKind, keyId, argsHash);
  if (idx < 0) return idx;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let m: QueryMemo = memoAt(db, idx);
  let len: i32 = initValLen >= 0 ? initValLen : 0;
  if (len > m.valCap) {
    m.valOff = allocSlabSlot(dbPtr, len);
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
  dbPtr: usize,
  queryKind: i32,
  keyId: i32,
  initValPtr: usize,
  initValLen: i32
): i32 {
  return queryBeginCycleWith(dbPtr, queryKind, keyId, 0, initValPtr, initValLen);
}

@unsafe
export function queryStepCycle(
  dbPtr: usize,
  memoIdx: i32,
  newValPtr: usize,
  newValLen: i32,
  maxIters: i32
): i32 {
  if (dbPtr == 0 || memoIdx < 0) return QUERY_CYCLE_CONVERGED;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let m: QueryMemo = memoAt(db, memoIdx);
  let len: i32 = newValLen >= 0 ? newValLen : 0;
  let newLo: i32 = queryHashLo(newValPtr, len);
  let newHi: i32 = queryHashHi(newValPtr, len);
  let converged: bool =
    (m.valLen == len &&
      m.hashLo == newLo &&
      m.hashHi == newHi &&
      bytesEqual(db.valSlabPtr + (m.valOff as usize), newValPtr, len)) ||
    (m.cycleIter + 1 >= maxIters);

  if (len > m.valCap) {
    m.valOff = allocSlabSlot(dbPtr, len);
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
  store<u8>(db.dirtyFlags + (memoIdx as usize), 0);
  m.inProgress = 0;
  recordDepOnTopFrame(db, QUERY_DEP_MEMO, memoIdx, m.durability);
  return QUERY_CYCLE_CONVERGED;
}

export function queryCycleProvisionalPtr(dbPtr: usize, memoIdx: i32): usize {
  return queryMemoValPtr(dbPtr, memoIdx);
}

export function queryCycleProvisionalLen(dbPtr: usize, memoIdx: i32): i32 {
  return queryMemoValLen(dbPtr, memoIdx);
}

@unsafe
export function queryResolveMutualCycle(
  dbPtr: usize,
  headMemoIdx: i32,
  newValPtr: usize,
  newValLen: i32,
  maxIters: i32
): i32 {
  let step: i32 = queryStepCycle(dbPtr, headMemoIdx, newValPtr, newValLen, maxIters);
  if (step == QUERY_CYCLE_CONTINUE && dbPtr != 0 && headMemoIdx >= 0) {
    markMemoDependentsDirty(changetype<QueryDb>(dbPtr), headMemoIdx);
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
  outMemoIdxs: ptr<i32>,
  maxOut: i32
): i32 {
  let mCap: i32 = db.memoCap;
  let mark: usize = stdArenaMark();
  let seen: ptr<u8> = stdAlloc(mCap) as ptr<u8>;
  for (let si: i32 = 0; si < mCap; si++) seen[si] = 0;
  let queue: ptr<i32> = stdAlloc(mCap * 4) as ptr<i32>;
  let qHead: i32 = 0;
  let qTail: i32 = 0;
  let outCnt: i32 = 0;
  let dirty: ptr<u8> = db.dirtyFlags as ptr<u8>;

  let e: i32 = firstEdge;
  while (e >= 0) {
    let re: QueryRevEdge = revEdgeAt(db, e);
    let mIdx: i32 = re.memoIdx;
    if (mIdx >= 0 && mIdx < mCap && seen[mIdx] == 0 && memoDependsOn(db, mIdx, depKind, depIdx)) {
      seen[mIdx] = 1;
      dirty[mIdx] = 1;
      if (qTail < mCap) { queue[qTail] = mIdx; qTail += 1; }
      if (outCnt < maxOut && outMemoIdxs != 0) { outMemoIdxs[outCnt] = mIdx; outCnt += 1; }
    }
    e = re.nextEdge;
  }

  let mHeadPtr: ptr<i32> = db.memoRevHead as ptr<i32>;
  while (qHead < qTail) {
    let curM: i32 = queue[qHead];
    qHead += 1;
    let me: i32 = mHeadPtr[curM];
    while (me >= 0) {
      let mre: QueryRevEdge = revEdgeAt(db, me);
      let nextM: i32 = mre.memoIdx;
      if (nextM >= 0 && nextM < mCap && seen[nextM] == 0 && memoDependsOn(db, nextM, QUERY_DEP_MEMO, curM)) {
        seen[nextM] = 1;
        dirty[nextM] = 1;
        if (qTail < mCap) { queue[qTail] = nextM; qTail += 1; }
        if (outCnt < maxOut && outMemoIdxs != 0) { outMemoIdxs[outCnt] = nextM; outCnt += 1; }
      }
      me = mre.nextEdge;
    }
  }

  stdArenaReset(mark);
  return outCnt;
}

export function queryCollectDirty(
  dbPtr: usize,
  inputKeyId: i32,
  outMemoIdxs: ptr<i32>,
  maxOut: i32
): i32 {
  if (dbPtr == 0 || maxOut <= 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let inpIdx: i32 = findInputIdx(db, inputKeyId);
  if (inpIdx < 0) return 0;
  let iHeadPtr: ptr<i32> = db.inputRevHead as ptr<i32>;
  return collectDirtyFromHead(db, QUERY_DEP_INPUT, inpIdx, iHeadPtr[inpIdx], outMemoIdxs, maxOut);
}

export function queryCollectDirtyDomain(
  dbPtr: usize,
  domainId: i32,
  outMemoIdxs: ptr<i32>,
  maxOut: i32
): i32 {
  if (dbPtr == 0 || maxOut <= 0 || domainId < 0 || domainId >= MAX_DOMAINS) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let dHeadPtr: ptr<i32> = db.domainRevHead as ptr<i32>;
  return collectDirtyFromHead(db, QUERY_DEP_DOMAIN, domainId, dHeadPtr[domainId], outMemoIdxs, maxOut);
}

export function queryCollectDirtyByName(
  dbPtr: usize,
  namePtr: usize,
  nameLen: i32,
  outMemoIdxs: ptr<i32>,
  maxOut: i32
): i32 {
  if (dbPtr == 0 || maxOut <= 0 || namePtr == 0 || nameLen <= 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let slot: i32 = findOrAllocNameSlot(db, namePtr, nameLen);
  let nHeadPtr: ptr<i32> = db.nameRevHead as ptr<i32>;
  return collectDirtyFromHead(db, QUERY_DEP_NAME, slot, nHeadPtr[slot], outMemoIdxs, maxOut);
}

@unsafe
export function queryIsMemoDirty(dbPtr: usize, memoIdx: i32): i32 {
  if (dbPtr == 0 || memoIdx < 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (memoIdx >= db.memoCap) return 0;
  return load<u8>(db.dirtyFlags + (memoIdx as usize)) as i32;
}

@unsafe
export function queryClearDirty(dbPtr: usize, memoIdx: i32): void {
  if (dbPtr == 0 || memoIdx < 0) return;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (memoIdx >= db.memoCap) return;
  store<u8>(db.dirtyFlags + (memoIdx as usize), 0);
}

function markMemoDependentsDirty(db: QueryDb, startMemoIdx: i32): void {
  let mCap: i32 = db.memoCap;
  let mark: usize = stdArenaMark();
  let seen: ptr<u8> = stdAlloc(mCap) as ptr<u8>;
  for (let si: i32 = 0; si < mCap; si++) seen[si] = 0;
  let queue: ptr<i32> = stdAlloc(mCap * 4) as ptr<i32>;
  let qHead: i32 = 0;
  let qTail: i32 = 1;
  queue[0] = startMemoIdx;
  seen[startMemoIdx] = 1;
  let mHeadPtr: ptr<i32> = db.memoRevHead as ptr<i32>;
  let dirty: ptr<u8> = db.dirtyFlags as ptr<u8>;
  while (qHead < qTail) {
    let curM: i32 = queue[qHead];
    qHead += 1;
    let me: i32 = mHeadPtr[curM];
    while (me >= 0) {
      let mre: QueryRevEdge = revEdgeAt(db, me);
      let nextM: i32 = mre.memoIdx;
      if (nextM >= 0 && nextM < mCap && seen[nextM] == 0 && memoDependsOn(db, nextM, QUERY_DEP_MEMO, curM)) {
        seen[nextM] = 1;
        dirty[nextM] = 1;
        if (qTail < mCap) { queue[qTail] = nextM; qTail += 1; }
      }
      me = mre.nextEdge;
    }
  }
  stdArenaReset(mark);
}

@unsafe
export function queryEvictMemo(dbPtr: usize, memoIdx: i32): i32 {
  if (dbPtr == 0 || memoIdx < 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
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
  store<u8>(db.dirtyFlags + (memoIdx as usize), 0);
  return 1;
}

export function queryFlushVolatile(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let flushed: i32 = 0;
  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used != 0 && m.isVolatile != 0) {
      markMemoDependentsDirty(db, i);
      flushed += queryEvictMemo(dbPtr, i);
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

export function queryRemoveInput(dbPtr: usize, keyId: i32): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let idx: i32 = findInputIdx(db, keyId);
  if (idx < 0) return 0;

  let mark: usize = stdArenaMark();
  let mCap: i32 = db.memoCap;
  let dirtyBuf: ptr<i32> = stdAlloc(mCap * 4) as ptr<i32>;
  let nDirty: i32 = queryCollectDirty(dbPtr, keyId, dirtyBuf, mCap);
  let evicted: i32 = 0;
  for (let i: i32 = 0; i < nDirty; i++) {
    evicted += queryEvictMemo(dbPtr, dirtyBuf[i]);
  }
  stdArenaReset(mark);

  let inp: QueryInput = inputAt(db, idx);
  let dur: i32 = inp.durability;
  hashDeleteInput(db, keyId);
  inp.used = 0;
  inp.valOff = db.freeInputHead;
  db.freeInputHead = idx;
  inp.valLen = 0;
  inp.valCap = 0;
  if (keyId >= 0 && keyId < DENSE_REV_CAP) {
    let denseRev: ptr<i32> = db.denseInputRevPtr as ptr<i32>;
    denseRev[keyId] = 0;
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
  let newBuf: usize = stdAlloc(newCap * sizeof(QueryAccum));
  copyBytes(newBuf, db.accumPtr, db.accumCount * sizeof(QueryAccum));
  db.accumPtr = newBuf;
  db.accumCap = newCap;
}

@unsafe
export function queryAccumulate(dbPtr: usize, accKind: i32, dataPtr: usize, dataLen: i32): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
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

  let len: i32 = dataLen >= 0 ? dataLen : 0;
  let vOff: i32 = len > 0 ? allocSlabSlot(dbPtr, len) : 0;
  if (len > 0 && dataPtr != 0) {
    copyBytes(db.valSlabPtr + (vOff as usize), dataPtr, len);
  }
  let acc: QueryAccum = accumAt(db, aIdx);
  acc.memoIdx = memoIdx;
  acc.accKind = accKind;
  acc.valOff = vOff;
  acc.valLen = len;
  let accHeads: ptr<i32> = db.accumHead as ptr<i32>;
  acc.next = accHeads[memoIdx];
  accHeads[memoIdx] = aIdx;
  return 1;
}

@unsafe
export function queryCollectAccumulated(
  dbPtr: usize,
  rootMemoIdx: i32,
  accKind: i32,
  outPtrs: ptr<usize>,
  outLens: ptr<i32>,
  maxOut: i32
): i32 {
  if (dbPtr == 0 || rootMemoIdx < 0 || maxOut <= 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (rootMemoIdx >= db.memoCount) return 0;

  let mCap: i32 = db.memoCap;
  let mark: usize = stdArenaMark();
  let seen: ptr<u8> = stdAlloc(mCap) as ptr<u8>;
  for (let si: i32 = 0; si < mCap; si++) seen[si] = 0;
  let queue: ptr<i32> = stdAlloc(mCap * 4) as ptr<i32>;
  let qHead: i32 = 0;
  let qTail: i32 = 1;
  queue[0] = rootMemoIdx;
  seen[rootMemoIdx] = 1;

  let found: i32 = 0;
  let accHeads: ptr<i32> = db.accumHead as ptr<i32>;
  while (qHead < qTail && found < maxOut) {
    let curM: i32 = queue[qHead];
    qHead += 1;
    let m: QueryMemo = memoAt(db, curM);
    if (m.used == 0) continue;

    let aIdx: i32 = accHeads[curM];
    while (aIdx >= 0 && found < maxOut) {
      let acc: QueryAccum = accumAt(db, aIdx);
      if (acc.memoIdx == curM && acc.accKind == accKind) {
        if (outPtrs != 0) outPtrs[found] = db.valSlabPtr + (acc.valOff as usize);
        if (outLens != 0) outLens[found] = acc.valLen;
        found += 1;
      }
      aIdx = acc.next;
    }

    for (let d: i32 = 0; d < m.depsLen; d++) {
      let dep: QueryDep = depAt(db, m.depsStart + d);
      if (dep.depKind == QUERY_DEP_MEMO) {
        let subM: i32 = dep.depIdx;
        if (subM >= 0 && subM < mCap && seen[subM] == 0) {
          seen[subM] = 1;
          if (qTail < mCap) { queue[qTail] = subM; qTail += 1; }
        }
      }
    }
  }

  stdArenaReset(mark);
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
export function querySaveSnapshot(dbPtr: usize, outPtr: usize, maxCap: i32): i32 {
  if (dbPtr == 0 || outPtr == 0 || maxCap < 40) return -1;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (db.stackDepth == 0) compactMemoDeps(db);
  compactAccum(db);
  queryCompact(dbPtr);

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

  let hdr: ptr<i32> = outPtr as ptr<i32>;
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
  store<i32>(outPtr + (off as usize), db.accumCount);
  off += 4;
  if (accBytes > 0) {
    copyBytes(outPtr + (off as usize), db.accumPtr, accBytes);
    off += accBytes;
  }
  store<i32>(outPtr + (off as usize), db.internCount);
  off += 4;
  if (intBytes > 0) {
    copyBytes(outPtr + (off as usize), db.internsPtr, intBytes);
    off += intBytes;
  }
  store<i32>(outPtr + (off as usize), db.entityCount);
  off += 4;
  if (entBytes > 0) {
    copyBytes(outPtr + (off as usize), db.entitiesPtr, entBytes);
    off += entBytes;
  }
  store<i32>(outPtr + (off as usize), db.structureRevision);
  off += 4;
  copyBytes(outPtr + (off as usize), db.domainRevPtr, domBytes);
  off += domBytes;
  copyBytes(outPtr + (off as usize), db.domainDurPtr, domBytes);
  off += domBytes;
  store<i32>(outPtr + (off as usize), NAME_REV_CAP);
  off += 4;
  copyBytes(outPtr + (off as usize), db.nameRevHashPtr, nameBytes);
  off += nameBytes;
  copyBytes(outPtr + (off as usize), db.nameRevValPtr, nameBytes);
  return totalBytes;
}

@unsafe
export function queryLoadSnapshot(dbPtr: usize, inPtr: usize, inLen: i32): i32 {
  if (dbPtr == 0 || inPtr == 0 || inLen < 40) return -1;
  let hdr: ptr<i32> = inPtr as ptr<i32>;
  if (hdr[0] != QUERY_SNAP_MAGIC || hdr[1] != 1) return -2;

  let inpCnt: i32 = hdr[6];
  let memoCnt: i32 = hdr[7];
  let depCnt: i32 = hdr[8];
  let slabBytes: i32 = hdr[9];
  if (inpCnt < 0 || memoCnt < 0 || depCnt < 0 || slabBytes < 0) {
    return -3;
  }
  let inpBytes: i32 = inpCnt * sizeof(QueryInput);
  let memoBytes: i32 = memoCnt * sizeof(QueryMemo);
  let depBytes: i32 = depCnt * sizeof(QueryDep);
  let need: i32 = 40 + inpBytes + memoBytes + depBytes + slabBytes;
  if (need > inLen) return -4;

  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (inpCnt > db.inputCap) growInputs(db, inpCnt);
  if (memoCnt > db.memoCap) growMemos(db, memoCnt);
  if (depCnt > db.depCap) growDeps(db, depCnt);
  db.revision = hdr[2];
  db.lastChangedLow = hdr[3];
  db.lastChangedMed = hdr[4];
  db.lastChangedHigh = hdr[5];
  db.inputCount = inpCnt;
  db.memoCount = memoCnt;
  db.depCount = depCnt;
  if (slabBytes > db.valSlabCap) {
    let newCap: i32 = align8(slabBytes + 4096);
    db.valSlabPtr = stdAlloc(newCap);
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
    let accCnt: i32 = load<i32>(inPtr + (off as usize));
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
    let intCnt: i32 = load<i32>(inPtr + (off as usize));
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
    let entCnt: i32 = load<i32>(inPtr + (off as usize));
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
    db.structureRevision = load<i32>(inPtr + (off as usize));
    off += 4;
    copyBytes(db.domainRevPtr, inPtr + (off as usize), domBytes);
    off += domBytes;
    copyBytes(db.domainDurPtr, inPtr + (off as usize), domBytes);
    off += domBytes;
  }
  if (off + 4 <= inLen) {
    let savedNameCap: i32 = load<i32>(inPtr + (off as usize));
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
export function queryMergeSnapshot(dstDbPtr: usize, srcSnapPtr: usize, srcSnapLen: i32): i32 {
  if (dstDbPtr == 0 || srcSnapPtr == 0 || srcSnapLen < 40) return -1;
  let hdr: ptr<i32> = srcSnapPtr as ptr<i32>;
  if (hdr[0] != QUERY_SNAP_MAGIC || hdr[1] != 1) return -2;

  let srcRev: i32 = hdr[2];
  let db: QueryDb = changetype<QueryDb>(dstDbPtr);
  if (srcRev < db.revision) return QUERY_CANCELLED;

  let inpCnt: i32 = hdr[6];
  let memoCnt: i32 = hdr[7];
  let depCnt: i32 = hdr[8];
  let slabBytes: i32 = hdr[9];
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
    srcAccCnt = load<i32>(srcSnapPtr + (metaOff as usize));
    metaOff += 4;
    srcAccBase = srcSnapPtr + (metaOff as usize);
    if (srcAccCnt >= 0 && metaOff + srcAccCnt * sizeof(QueryAccum) <= srcSnapLen) {
      metaOff += srcAccCnt * sizeof(QueryAccum);
    } else {
      srcAccCnt = 0;
    }
  }
  if (metaOff + 4 <= srcSnapLen) {
    let srcIntCnt: i32 = load<i32>(srcSnapPtr + (metaOff as usize));
    metaOff += 4;
    if (srcIntCnt >= 0 && metaOff + srcIntCnt * sizeof(QueryIntern) <= srcSnapLen) {
      metaOff += srcIntCnt * sizeof(QueryIntern);
    }
  }
  if (metaOff + 4 <= srcSnapLen) {
    let srcEntCnt: i32 = load<i32>(srcSnapPtr + (metaOff as usize));
    metaOff += 4;
    if (srcEntCnt >= 0 && metaOff + srcEntCnt * sizeof(QueryEntity) <= srcSnapLen) {
      metaOff += srcEntCnt * sizeof(QueryEntity);
    }
  }
  let domBytes: i32 = MAX_DOMAINS * 4;
  if (metaOff + 4 + domBytes + domBytes <= srcSnapLen) {
    let srcStructRev: i32 = load<i32>(srcSnapPtr + (metaOff as usize));
    if (srcStructRev > db.structureRevision) db.structureRevision = srcStructRev;
    metaOff += 4;
    let dRev: ptr<i32> = db.domainRevPtr as ptr<i32>;
    let sRevPtr: ptr<i32> = (srcSnapPtr + (metaOff as usize)) as ptr<i32>;
    for (let di: i32 = 0; di < MAX_DOMAINS; di++) {
      if (sRevPtr[di] > dRev[di]) dRev[di] = sRevPtr[di];
    }
    metaOff += domBytes;
    let dDur: ptr<i32> = db.domainDurPtr as ptr<i32>;
    let sDurPtr: ptr<i32> = (srcSnapPtr + (metaOff as usize)) as ptr<i32>;
    for (let di: i32 = 0; di < MAX_DOMAINS; di++) {
      if (sDurPtr[di] > dDur[di]) dDur[di] = sDurPtr[di];
    }
  }

  if (srcRev > db.revision) db.revision = srcRev;
  if (hdr[3] > db.lastChangedLow) db.lastChangedLow = hdr[3];
  if (hdr[4] > db.lastChangedMed) db.lastChangedMed = hdr[4];
  if (hdr[5] > db.lastChangedHigh) db.lastChangedHigh = hdr[5];

  let mark: usize = stdArenaMark();
  let inpMap: ptr<i32> = stdAlloc((inpCnt > 0 ? inpCnt : 1) * 4) as ptr<i32>;
  let memoMap: ptr<i32> = stdAlloc((memoCnt > 0 ? memoCnt : 1) * 4) as ptr<i32>;
  let memoUpdated: ptr<u8> = stdAlloc(memoCnt > 0 ? memoCnt : 1) as ptr<u8>;
  let denseRev: ptr<i32> = db.denseInputRevPtr as ptr<i32>;

  for (let i: i32 = 0; i < inpCnt; i++) {
    let sInp: QueryInput = changetype<QueryInput>(inpBase + ((i * sizeof(QueryInput)) as usize));
    if (sInp.used == 0) { inpMap[i] = -1; continue; }
    let dIdx: i32 = allocOrFindInputSlotDirect(db, sInp.keyId);
    inpMap[i] = dIdx;
    let dInp: QueryInput = inputAt(db, dIdx);
    if (dInp.used == 0 || sInp.changedAt > dInp.changedAt) {
      dInp.used = 1;
      dInp.keyId = sInp.keyId;
      if (sInp.valLen > dInp.valCap) {
        dInp.valOff = allocSlabSlot(dstDbPtr, sInp.valLen);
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
      if (dInp.keyId >= 0 && dInp.keyId < DENSE_REV_CAP) denseRev[dInp.keyId] = dInp.changedAt;
    }
  }

  let merged: i32 = 0;
  for (let j: i32 = 0; j < memoCnt; j++) {
    let sM: QueryMemo = changetype<QueryMemo>(memoBase + ((j * sizeof(QueryMemo)) as usize));
    if (sM.used == 0) { memoMap[j] = -1; continue; }
    let dIdx: i32 = allocOrFindMemoSlotDirect(db, sM.queryKind, sM.keyId, sM.argsHash);
    memoMap[j] = dIdx;
    let dM: QueryMemo = memoAt(db, dIdx);
    if (dM.used == 0 || sM.verifiedAt > dM.verifiedAt) {
      dM.used = 1;
      dM.queryKind = sM.queryKind;
      dM.keyId = sM.keyId;
      dM.argsHash = sM.argsHash;
      if (sM.valLen > dM.valCap) {
        dM.valOff = allocSlabSlot(dstDbPtr, sM.valLen);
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
      memoUpdated[j] = 1;
      merged += 1;
    }
  }

  for (let j: i32 = 0; j < memoCnt; j++) {
    if (memoUpdated[j] == 0) continue;
    let sM: QueryMemo = changetype<QueryMemo>(memoBase + ((j * sizeof(QueryMemo)) as usize));
    let dIdx: i32 = memoMap[j];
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
      let sDep: QueryDep = changetype<QueryDep>(depBase + (((sM.depsStart + k) * sizeof(QueryDep)) as usize));
      let dDep: QueryDep = depAt(db, dM.depsStart + k);
      dDep.depKind = sDep.depKind;
      if (sDep.depKind == QUERY_DEP_INPUT && sDep.depIdx >= 0 && sDep.depIdx < inpCnt) {
        dDep.depIdx = inpMap[sDep.depIdx];
      } else if (sDep.depKind == QUERY_DEP_MEMO && sDep.depIdx >= 0 && sDep.depIdx < memoCnt) {
        dDep.depIdx = memoMap[sDep.depIdx];
      } else {
        dDep.depIdx = sDep.depIdx;
      }
    }
    clearMemoAccum(db, dIdx);
  }

  for (let a: i32 = 0; a < srcAccCnt; a++) {
    let sAcc: QueryAccum = changetype<QueryAccum>(srcAccBase + ((a * sizeof(QueryAccum)) as usize));
    if (sAcc.memoIdx >= 0 && sAcc.memoIdx < memoCnt && memoUpdated[sAcc.memoIdx] != 0) {
      let dIdx: i32 = memoMap[sAcc.memoIdx];
      if (db.accumCount >= db.accumCap) growAccum(db, db.accumCap * 2);
      let aIdx: i32 = db.accumCount;
      db.accumCount += 1;
      let vOff: i32 = sAcc.valLen > 0 ? allocSlabSlot(dstDbPtr, sAcc.valLen) : 0;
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

  stdArenaReset(mark);
  if (merged > 0) rebuildIndexesAndRevDeps(db);
  return merged;
}

@unsafe
export function queryMemoValPtr(dbPtr: usize, memoIdx: i32): usize {
  if (dbPtr == 0 || memoIdx < 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let m: QueryMemo = memoAt(db, memoIdx);
  return db.valSlabPtr + (m.valOff as usize);
}

@unsafe
export function queryMemoValLen(dbPtr: usize, memoIdx: i32): i32 {
  if (dbPtr == 0 || memoIdx < 0) return 0;
  return memoAt(changetype<QueryDb>(dbPtr), memoIdx).valLen;
}

@unsafe
export function queryMemoChangedAt(dbPtr: usize, memoIdx: i32): i32 {
  if (dbPtr == 0 || memoIdx < 0) return 0;
  return memoAt(changetype<QueryDb>(dbPtr), memoIdx).changedAt;
}

@unsafe
export function queryMemoRecomputes(dbPtr: usize, memoIdx: i32): i32 {
  if (dbPtr == 0 || memoIdx < 0) return 0;
  return memoAt(changetype<QueryDb>(dbPtr), memoIdx).recomputeCount;
}

@unsafe
export function queryMemoBackdates(dbPtr: usize, memoIdx: i32): i32 {
  if (dbPtr == 0 || memoIdx < 0) return 0;
  return memoAt(changetype<QueryDb>(dbPtr), memoIdx).backdateCount;
}

@unsafe
export function queryMemoKeyId(dbPtr: usize, memoIdx: i32): i32 {
  if (dbPtr == 0 || memoIdx < 0) return -1;
  return memoAt(changetype<QueryDb>(dbPtr), memoIdx).keyId;
}

@unsafe
export function queryMemoKind(dbPtr: usize, memoIdx: i32): i32 {
  if (dbPtr == 0 || memoIdx < 0) return -1;
  return memoAt(changetype<QueryDb>(dbPtr), memoIdx).queryKind;
}

@unsafe
export function queryMemoArgsHash(dbPtr: usize, memoIdx: i32): i32 {
  if (dbPtr == 0 || memoIdx < 0) return 0;
  return memoAt(changetype<QueryDb>(dbPtr), memoIdx).argsHash;
}

export function queryDbStructureRevision(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).structureRevision;
}

export function queryBumpStructureRevision(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  db.structureRevision += 1;
  return db.structureRevision;
}

export function queryDbRevision(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).revision;
}

export function queryDbCompactions(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).compactCount;
}

export function queryDbCycles(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).cycleCount;
}

export function queryDbSlabUsed(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).valSlabOff;
}

export function queryDbHits(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).hits;
}

export function queryDbMisses(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).misses;
}

export function queryDbDurabilitySkips(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).durabilitySkips;
}

export function queryDbDeepVerifies(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).deepVerifies;
}

export function queryDbEvictions(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).evictions;
}

export function queryDbLiveMemos(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).liveMemoCount;
}

export function queryDbCycleFixedPoints(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).cycleFixedPointCount;
}

export function queryDbInputCap(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).inputCap;
}

export function queryDbMemoCap(dbPtr: usize): i32 {
  return dbPtr == 0 ? 0 : changetype<QueryDb>(dbPtr).memoCap;
}

export function queryResetStats(dbPtr: usize): void {
  if (dbPtr == 0) return;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  db.hits = 0;
  db.misses = 0;
  db.durabilitySkips = 0;
  db.deepVerifies = 0;
  db.evictions = 0;
}

@unsafe
function dotAppendStr(outPtr: usize, pos: i32, maxCap: i32, sPtr: ptr<u8>): i32 {
  let i: i32 = 0;
  while (sPtr[i] != 0) {
    if (pos < maxCap) store<u8>(outPtr + (pos as usize), sPtr[i]);
    pos += 1;
    i += 1;
  }
  return pos;
}

@unsafe
function dotAppendI32(outPtr: usize, pos: i32, maxCap: i32, val: i32): i32 {
  if (val == 0) {
    if (pos < maxCap) store<u8>(outPtr + (pos as usize), 48);
    return pos + 1;
  }
  let v: i32 = val;
  if (v < 0) {
    if (pos < maxCap) store<u8>(outPtr + (pos as usize), 45);
    pos += 1;
    v = -v;
  }
  let digs: ptr<u8> = stdAlloc(16) as ptr<u8>;
  let n: i32 = 0;
  while (v > 0 && n < 16) {
    digs[n] = (48 + (v % 10)) as u8;
    v = v / 10;
    n += 1;
  }
  for (let i: i32 = n - 1; i >= 0; i--) {
    if (pos < maxCap) store<u8>(outPtr + (pos as usize), digs[i]);
    pos += 1;
  }
  return pos;
}

export function queryExportDot(dbPtr: usize, outPtr: usize, maxCap: i32): i32 {
  if (dbPtr == 0 || outPtr == 0 || maxCap <= 0) return 0;
  let mark: usize = stdArenaMark();
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let pos: i32 = dotAppendStr(outPtr, 0, maxCap, "digraph QueryDb {\n" as ptr<u8>);
  for (let i: i32 = 0; i < db.memoCount; i++) {
    let m: QueryMemo = memoAt(db, i);
    if (m.used == 0) continue;
    for (let d: i32 = 0; d < m.depsLen; d++) {
      let dep: QueryDep = depAt(db, m.depsStart + d);
      if (dep.depKind == QUERY_DEP_INPUT && dep.depIdx >= 0 && dep.depIdx < db.inputCount) {
        let inp: QueryInput = inputAt(db, dep.depIdx);
        pos = dotAppendStr(outPtr, pos, maxCap, "  \"I" as ptr<u8>);
        pos = dotAppendI32(outPtr, pos, maxCap, inp.keyId);
        pos = dotAppendStr(outPtr, pos, maxCap, "\" -> \"M" as ptr<u8>);
        pos = dotAppendI32(outPtr, pos, maxCap, m.queryKind);
        pos = dotAppendStr(outPtr, pos, maxCap, ":" as ptr<u8>);
        pos = dotAppendI32(outPtr, pos, maxCap, m.keyId);
        pos = dotAppendStr(outPtr, pos, maxCap, "\";\n" as ptr<u8>);
      } else if (dep.depKind == QUERY_DEP_MEMO && dep.depIdx >= 0 && dep.depIdx < db.memoCount) {
        let dm: QueryMemo = memoAt(db, dep.depIdx);
        pos = dotAppendStr(outPtr, pos, maxCap, "  \"M" as ptr<u8>);
        pos = dotAppendI32(outPtr, pos, maxCap, dm.queryKind);
        pos = dotAppendStr(outPtr, pos, maxCap, ":" as ptr<u8>);
        pos = dotAppendI32(outPtr, pos, maxCap, dm.keyId);
        pos = dotAppendStr(outPtr, pos, maxCap, "\" -> \"M" as ptr<u8>);
        pos = dotAppendI32(outPtr, pos, maxCap, m.queryKind);
        pos = dotAppendStr(outPtr, pos, maxCap, ":" as ptr<u8>);
        pos = dotAppendI32(outPtr, pos, maxCap, m.keyId);
        pos = dotAppendStr(outPtr, pos, maxCap, "\";\n" as ptr<u8>);
      }
    }
  }
  pos = dotAppendStr(outPtr, pos, maxCap, "}\n" as ptr<u8>);
  stdArenaReset(mark);
  return pos > maxCap ? maxCap : pos;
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
  return m == 0 ? 1 : m;
}

@unsafe
export function querySpecifyWith(
  dbPtr: usize,
  queryKind: i32,
  keyId: i32,
  argsHash: i32,
  valPtr: usize,
  valLen: i32
): i32 {
  if (dbPtr == 0) return -1;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  let idx: i32 = findMemoIdxWith(db, queryKind, keyId, argsHash);
  if (idx < 0) {
    if (db.memoLimit > 0 && db.liveMemoCount >= db.memoLimit) {
      queryEvictLru(dbPtr);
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
  let len: i32 = valLen >= 0 ? valLen : 0;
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
    m.valOff = allocSlabSlot(dbPtr, len);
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
  store<u8>(db.dirtyFlags + (idx as usize), 0);
  hashInsertMemoWith(db, queryKind, keyId, argsHash, idx);
  recordDepOnTopFrame(db, QUERY_DEP_MEMO, idx, m.durability);
  enforceSlabBudget(dbPtr, idx);
  return idx;
}

@unsafe
export function querySpecify(
  dbPtr: usize,
  queryKind: i32,
  keyId: i32,
  valPtr: usize,
  valLen: i32
): i32 {
  return querySpecifyWith(dbPtr, queryKind, keyId, 0, valPtr, valLen);
}

// ---------------------------------------------------------------------------
// Abort/Rollback & Batch Input Transactions
// ---------------------------------------------------------------------------

export function queryAbortCompute(dbPtr: usize, memoIdx: i32): i32 {
  if (dbPtr == 0 || memoIdx < 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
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

export function queryBeginBatch(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  db.batchDepth += 1;
  return db.batchDepth;
}

export function queryEndBatch(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  let db: QueryDb = changetype<QueryDb>(dbPtr);
  if (db.batchDepth > 0) db.batchDepth -= 1;
  if (db.batchDepth == 0) db.batchDirty = 0;
  return db.revision;
}
