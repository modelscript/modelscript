// SPDX-License-Identifier: AGPL-3.0-or-later
// N-Ary Digital Thread Alignment Hypergraph & Polyglot Multi-Language Arena
// Ported from packages/dsl/src/codegen/runtime/polyglot/{thread_hypergraph,polyglot_arena}.ts
import { alloc } from "../stage0/arena";

export const MAX_THREAD_DOMAINS: i32 = 18;
export const THREAD_HEADER_WORDS: i32 = 6;
export const THREAD_STRIDE: i32 = 24; // THREAD_HEADER_WORDS + MAX_THREAD_DOMAINS

export const THREAD_FIELD_ID: i32 = 0;
export const THREAD_FIELD_MASK: i32 = 1;
export const THREAD_FIELD_STATUS: i32 = 2;
export const THREAD_FIELD_REVISION: i32 = 3;
export const THREAD_FIELD_RELATION: i32 = 4;
export const THREAD_FIELD_BRANCH: i32 = 5;

export const THREAD_STATUS_SYNCED: u32 = 1;
export const THREAD_STATUS_STALE: u32 = 2;
export const THREAD_STATUS_CONFLICT: u32 = 4;
export const THREAD_STATUS_REMOVED: u32 = 8;

// ---------------------------------------------------------------------------
// Open-addressed u64 -> u32 linear-memory hash map (key == 0 means empty)
// ---------------------------------------------------------------------------

struct U64Map {
  keysPtr: ptr<u64>;
  valsPtr: ptr<u32>;
  cap: i32;
  len: i32;
}

function u64MapNew(initCapPow2: i32): usize {
  let cap: i32 = initCapPow2 >= 16 ? initCapPow2 : 64;
  let mp: usize = alloc(sizeof(U64Map));
  let m: U64Map = changetype<U64Map>(mp);
  m.keysPtr = alloc(cap * 8) as ptr<u64>;
  m.valsPtr = alloc(cap * 4) as ptr<u32>;
  m.cap = cap;
  m.len = 0;
  for (let i: i32 = 0; i < cap; i++) {
    m.keysPtr[i] = 0;
    m.valsPtr[i] = 0;
  }
  return mp;
}

function hashU64(k: u64): i32 {
  let x: u64 = k ^ (k >> 33);
  x = x * (0xff51afd7ed558ccd as u64);
  x = x ^ (x >> 33);
  return (x as i32) & 0x7fffffff;
}

function u64MapRehash(m: U64Map, newCap: i32): void {
  let oldCap: i32 = m.cap;
  let oldKeys: ptr<u64> = m.keysPtr;
  let oldVals: ptr<u32> = m.valsPtr;
  let nk: ptr<u64> = alloc(newCap * 8) as ptr<u64>;
  let nv: ptr<u32> = alloc(newCap * 4) as ptr<u32>;
  for (let i: i32 = 0; i < newCap; i++) {
    nk[i] = 0;
    nv[i] = 0;
  }
  let mask: i32 = newCap - 1;
  for (let i: i32 = 0; i < oldCap; i++) {
    let k: u64 = oldKeys[i];
    if (k != 0) {
      let slot: i32 = hashU64(k) & mask;
      while (nk[slot] != 0) {
        slot = (slot + 1) & mask;
      }
      nk[slot] = k;
      nv[slot] = oldVals[i];
    }
  }
  m.keysPtr = nk;
  m.valsPtr = nv;
  m.cap = newCap;
}

function u64MapGet(mp: usize, key: u64): u32 {
  if (mp == 0 || key == 0) return 0;
  let m: U64Map = changetype<U64Map>(mp);
  let mask: i32 = m.cap - 1;
  let slot: i32 = hashU64(key) & mask;
  let probes: i32 = 0;
  while (probes < m.cap) {
    let k: u64 = m.keysPtr[slot];
    if (k == 0) return 0;
    if (k == key) return m.valsPtr[slot];
    slot = (slot + 1) & mask;
    probes += 1;
  }
  return 0;
}

function u64MapSet(mp: usize, key: u64, val: u32): void {
  if (mp == 0 || key == 0) return;
  let m: U64Map = changetype<U64Map>(mp);
  if ((m.len + 1) * 10 >= m.cap * 7) {
    u64MapRehash(m, m.cap * 2);
  }
  let mask: i32 = m.cap - 1;
  let slot: i32 = hashU64(key) & mask;
  while (true) {
    let k: u64 = m.keysPtr[slot];
    if (k == 0) {
      m.keysPtr[slot] = key;
      m.valsPtr[slot] = val;
      m.len += 1;
      return;
    }
    if (k == key) {
      m.valsPtr[slot] = val;
      return;
    }
    slot = (slot + 1) & mask;
  }
}

function u64MapClear(mp: usize): void {
  if (mp == 0) return;
  let m: U64Map = changetype<U64Map>(mp);
  for (let i: i32 = 0; i < m.cap; i++) {
    m.keysPtr[i] = 0;
    m.valsPtr[i] = 0;
  }
  m.len = 0;
}

// ---------------------------------------------------------------------------
// ThreadHypergraph
// ---------------------------------------------------------------------------

export struct ThreadHypergraph {
  dataPtr: ptr<u32>;
  count: i32;
  cap: i32;
  threadIdToSlot: usize;
  nodeToThreadSlot: usize;
  overflowDomainNodes: usize;
}

export function threadHypergraphNew(initialCapacity: i32): usize {
  let cap: i32 = initialCapacity > 16 ? initialCapacity : 128;
  let ptr: usize = alloc(sizeof(ThreadHypergraph));
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(ptr);
  hg.dataPtr = alloc(cap * THREAD_STRIDE * 4) as ptr<u32>;
  hg.count = 0;
  hg.cap = cap;
  hg.threadIdToSlot = u64MapNew(cap * 2);
  hg.nodeToThreadSlot = u64MapNew(cap * 4);
  hg.overflowDomainNodes = u64MapNew(64);
  return ptr;
}

function threadEnsureCap(hg: ThreadHypergraph, needed: i32): void {
  if (needed <= hg.cap) return;
  let newCap: i32 = hg.cap * 2;
  while (newCap < needed) newCap *= 2;
  let newData: ptr<u32> = alloc(newCap * THREAD_STRIDE * 4) as ptr<u32>;
  let words: i32 = hg.count * THREAD_STRIDE;
  for (let i: i32 = 0; i < words; i++) {
    newData[i] = hg.dataPtr[i];
  }
  hg.dataPtr = newData;
  hg.cap = newCap;
}

export function threadCreate(hgPtr: usize, threadId: u32, revision: u32): i32 {
  if (hgPtr == 0) return -1;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  let tidKey: u64 = (threadId as u64) + 1;
  let existingPlusOne: u32 = u64MapGet(hg.threadIdToSlot, tidKey);
  if (existingPlusOne != 0) {
    let existingSlot: i32 = (existingPlusOne - 1) as i32;
    let base: i32 = existingSlot * THREAD_STRIDE;
    let status: u32 = hg.dataPtr[base + THREAD_FIELD_STATUS];
    if ((status & THREAD_STATUS_REMOVED) != 0) {
      hg.dataPtr[base + THREAD_FIELD_MASK] = 0;
      hg.dataPtr[base + THREAD_FIELD_STATUS] = THREAD_STATUS_SYNCED;
      hg.dataPtr[base + THREAD_FIELD_REVISION] = revision;
      for (let d: i32 = 0; d < MAX_THREAD_DOMAINS; d++) {
        hg.dataPtr[base + THREAD_HEADER_WORDS + d] = 0;
      }
    }
    return existingSlot;
  }

  let slot: i32 = hg.count;
  threadEnsureCap(hg, slot + 1);
  hg.count = slot + 1;
  let base: i32 = slot * THREAD_STRIDE;
  hg.dataPtr[base + THREAD_FIELD_ID] = threadId;
  hg.dataPtr[base + THREAD_FIELD_MASK] = 0;
  hg.dataPtr[base + THREAD_FIELD_STATUS] = THREAD_STATUS_SYNCED;
  hg.dataPtr[base + THREAD_FIELD_REVISION] = revision;
  hg.dataPtr[base + THREAD_FIELD_RELATION] = 0;
  hg.dataPtr[base + THREAD_FIELD_BRANCH] = 0;
  for (let d: i32 = 0; d < MAX_THREAD_DOMAINS; d++) {
    hg.dataPtr[base + THREAD_HEADER_WORDS + d] = 0;
  }
  u64MapSet(hg.threadIdToSlot, tidKey, (slot + 1) as u32);
  return slot;
}

export function threadFindSlot(hgPtr: usize, threadId: u32): i32 {
  if (hgPtr == 0) return -1;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  let slotPlusOne: u32 = u64MapGet(hg.threadIdToSlot, (threadId as u64) + 1);
  if (slotPlusOne == 0) return -1;
  return (slotPlusOne - 1) as i32;
}

export function threadBindDomainNode(hgPtr: usize, slot: i32, domainIdx: u32, nodeId: u32): void {
  if (hgPtr == 0 || slot < 0) return;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  if (slot >= hg.count) return;

  let prevNodeId: u32 = 0;
  let hadPrev: i32 = 0;
  let domI32: i32 = domainIdx as i32;

  if (domI32 < MAX_THREAD_DOMAINS) {
    let base: i32 = slot * THREAD_STRIDE;
    let mask: u32 = hg.dataPtr[base + THREAD_FIELD_MASK];
    prevNodeId = hg.dataPtr[base + THREAD_HEADER_WORDS + domI32];
    hadPrev = (mask & ((1 as u32) << domainIdx)) != 0 ? 1 : 0;
    mask = mask | ((1 as u32) << domainIdx);
    hg.dataPtr[base + THREAD_FIELD_MASK] = mask;
    hg.dataPtr[base + THREAD_HEADER_WORDS + domI32] = nodeId;
  } else {
    let ovKey: u64 = (((slot as u64) << 32) | (domainIdx as u64)) + 1;
    prevNodeId = u64MapGet(hg.overflowDomainNodes, ovKey);
    hadPrev = prevNodeId != 0 ? 1 : 0;
    u64MapSet(hg.overflowDomainNodes, ovKey, nodeId);
  }

  if (hadPrev != 0 && prevNodeId != 0 && prevNodeId != nodeId) {
    let oldKey: u64 = (((domainIdx as u64) << 32) | (prevNodeId as u64)) + 1;
    if (u64MapGet(hg.nodeToThreadSlot, oldKey) == ((slot + 1) as u32)) {
      u64MapSet(hg.nodeToThreadSlot, oldKey, 0);
    }
  }

  let key: u64 = (((domainIdx as u64) << 32) | (nodeId as u64)) + 1;
  u64MapSet(hg.nodeToThreadSlot, key, (slot + 1) as u32);
}

export function threadGetDomainNode(hgPtr: usize, slot: i32, domainIdx: u32): u32 {
  if (hgPtr == 0 || slot < 0) return 0;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  if (slot >= hg.count) return 0;
  let domI32: i32 = domainIdx as i32;
  if (domI32 < MAX_THREAD_DOMAINS) {
    return hg.dataPtr[slot * THREAD_STRIDE + THREAD_HEADER_WORDS + domI32];
  }
  let ovKey: u64 = (((slot as u64) << 32) | (domainIdx as u64)) + 1;
  return u64MapGet(hg.overflowDomainNodes, ovKey);
}

export function threadFindByDomainNode(hgPtr: usize, domainIdx: u32, nodeId: u32): u32 {
  if (hgPtr == 0) return 0;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  let key: u64 = (((domainIdx as u64) << 32) | (nodeId as u64)) + 1;
  let slotPlusOne: u32 = u64MapGet(hg.nodeToThreadSlot, key);
  if (slotPlusOne == 0) return 0;
  let slot: i32 = (slotPlusOne - 1) as i32;
  let base: i32 = slot * THREAD_STRIDE;
  let status: u32 = hg.dataPtr[base + THREAD_FIELD_STATUS];
  if ((status & THREAD_STATUS_REMOVED) != 0) return 0;
  return hg.dataPtr[base + THREAD_FIELD_ID];
}

export function threadMarkStale(hgPtr: usize, slot: i32): void {
  if (hgPtr == 0 || slot < 0) return;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  if (slot >= hg.count) return;
  let idx: i32 = slot * THREAD_STRIDE + THREAD_FIELD_STATUS;
  hg.dataPtr[idx] = hg.dataPtr[idx] | THREAD_STATUS_STALE;
}

export function threadClearStale(hgPtr: usize, slot: i32): void {
  if (hgPtr == 0 || slot < 0) return;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  if (slot >= hg.count) return;
  let idx: i32 = slot * THREAD_STRIDE + THREAD_FIELD_STATUS;
  hg.dataPtr[idx] = hg.dataPtr[idx] & ~THREAD_STATUS_STALE;
}

export function threadIsStale(hgPtr: usize, slot: i32): i32 {
  if (hgPtr == 0 || slot < 0) return 0;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  if (slot >= hg.count) return 0;
  return (hg.dataPtr[slot * THREAD_STRIDE + THREAD_FIELD_STATUS] & THREAD_STATUS_STALE) != 0 ? 1 : 0;
}

export function threadMarkConflict(hgPtr: usize, slot: i32): void {
  if (hgPtr == 0 || slot < 0) return;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  if (slot >= hg.count) return;
  let idx: i32 = slot * THREAD_STRIDE + THREAD_FIELD_STATUS;
  hg.dataPtr[idx] = hg.dataPtr[idx] | THREAD_STATUS_CONFLICT;
}

export function threadClearConflict(hgPtr: usize, slot: i32): void {
  if (hgPtr == 0 || slot < 0) return;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  if (slot >= hg.count) return;
  let idx: i32 = slot * THREAD_STRIDE + THREAD_FIELD_STATUS;
  hg.dataPtr[idx] = hg.dataPtr[idx] & ~THREAD_STATUS_CONFLICT;
}

export function threadMarkRemoved(hgPtr: usize, slot: i32): void {
  if (hgPtr == 0 || slot < 0) return;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  if (slot >= hg.count) return;
  let idx: i32 = slot * THREAD_STRIDE + THREAD_FIELD_STATUS;
  hg.dataPtr[idx] = hg.dataPtr[idx] | THREAD_STATUS_REMOVED;
}

export function threadIsRemoved(hgPtr: usize, slot: i32): i32 {
  if (hgPtr == 0 || slot < 0) return 0;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  if (slot >= hg.count) return 0;
  return (hg.dataPtr[slot * THREAD_STRIDE + THREAD_FIELD_STATUS] & THREAD_STATUS_REMOVED) != 0 ? 1 : 0;
}

export function threadHypergraphReset(hgPtr: usize): void {
  if (hgPtr == 0) return;
  let hg: ThreadHypergraph = changetype<ThreadHypergraph>(hgPtr);
  hg.count = 0;
  u64MapClear(hg.threadIdToSlot);
  u64MapClear(hg.nodeToThreadSlot);
  u64MapClear(hg.overflowDomainNodes);
}

// ---------------------------------------------------------------------------
// PolyglotArena (multi-language AST roots, version vectors, cross-lang extends, string pool)
// ---------------------------------------------------------------------------

export const EXTENDS_STRIDE: i32 = 3;
export const EXTENDS_CHILD: i32 = 0;
export const EXTENDS_PARENT: i32 = 1;
export const EXTENDS_LANGS: i32 = 2;

struct InternPool {
  bytesPtr: ptr<u8>;
  bytesLen: i32;
  bytesCap: i32;
  offPtr: ptr<i32>;
  lenPtr: ptr<i32>;
  count: i32;
  cap: i32;
  bucketPtr: ptr<i32>; // 1-based string ID; 0 = empty
  bucketCap: i32;
}

function internPoolNew(): usize {
  let p: usize = alloc(sizeof(InternPool));
  let pool: InternPool = changetype<InternPool>(p);
  pool.bytesCap = 4096;
  pool.bytesPtr = alloc(pool.bytesCap) as ptr<u8>;
  pool.bytesLen = 0;
  pool.cap = 128;
  pool.offPtr = alloc(pool.cap * 4) as ptr<i32>;
  pool.lenPtr = alloc(pool.cap * 4) as ptr<i32>;
  pool.count = 0;
  pool.bucketCap = 256;
  pool.bucketPtr = alloc(pool.bucketCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < pool.bucketCap; i++) pool.bucketPtr[i] = 0;
  return p;
}

function fnv1aBytes(p: ptr<u8>, len: i32): u32 {
  let h: u32 = 2166136261;
  for (let i: i32 = 0; i < len; i++) {
    h = h ^ (p[i] as u32);
    h = h * 16777619;
  }
  return h;
}

function internPoolMatch(pool: InternPool, id0: i32, src: ptr<u8>, len: i32): i32 {
  if (pool.lenPtr[id0] != len) return 0;
  let off: i32 = pool.offPtr[id0];
  for (let i: i32 = 0; i < len; i++) {
    if (pool.bytesPtr[off + i] != src[i]) return 0;
  }
  return 1;
}

function internPoolRehash(pool: InternPool, newCap: i32): void {
  let nb: ptr<i32> = alloc(newCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < newCap; i++) nb[i] = 0;
  let mask: i32 = newCap - 1;
  for (let i: i32 = 0; i < pool.count; i++) {
    let p: ptr<u8> = (pool.bytesPtr as usize + (pool.offPtr[i] as usize)) as ptr<u8>;
    let slot: i32 = (fnv1aBytes(p, pool.lenPtr[i]) as i32) & mask;
    while (nb[slot] != 0) slot = (slot + 1) & mask;
    nb[slot] = i + 1;
  }
  pool.bucketPtr = nb;
  pool.bucketCap = newCap;
}

function internPoolIntern(poolPtr: usize, strPtr: usize, len: i32): u32 {
  if (poolPtr == 0 || strPtr == 0 || len < 0) return 0;
  let pool: InternPool = changetype<InternPool>(poolPtr);
  let src: ptr<u8> = strPtr as ptr<u8>;
  if ((pool.count + 1) * 10 >= pool.bucketCap * 7) {
    internPoolRehash(pool, pool.bucketCap * 2);
  }
  let mask: i32 = pool.bucketCap - 1;
  let h: u32 = fnv1aBytes(src, len);
  let slot: i32 = (h as i32) & mask;
  while (true) {
    let entry: i32 = pool.bucketPtr[slot];
    if (entry == 0) break;
    if (internPoolMatch(pool, entry - 1, src, len) != 0) {
      return entry as u32;
    }
    slot = (slot + 1) & mask;
  }

  // Ensure byte capacity
  if (pool.bytesLen + len > pool.bytesCap) {
    let nbc: i32 = pool.bytesCap * 2;
    while (nbc < pool.bytesLen + len) nbc *= 2;
    let nbp: ptr<u8> = alloc(nbc) as ptr<u8>;
    for (let i: i32 = 0; i < pool.bytesLen; i++) nbp[i] = pool.bytesPtr[i];
    pool.bytesPtr = nbp;
    pool.bytesCap = nbc;
  }
  if (pool.count >= pool.cap) {
    let nc: i32 = pool.cap * 2;
    let no: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    let nl: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < pool.count; i++) {
      no[i] = pool.offPtr[i];
      nl[i] = pool.lenPtr[i];
    }
    pool.offPtr = no;
    pool.lenPtr = nl;
    pool.cap = nc;
  }

  let id0: i32 = pool.count;
  let off: i32 = pool.bytesLen;
  for (let i: i32 = 0; i < len; i++) {
    pool.bytesPtr[off + i] = src[i];
  }
  pool.bytesLen = off + len;
  pool.offPtr[id0] = off;
  pool.lenPtr[id0] = len;
  pool.count = id0 + 1;
  let id1: i32 = id0 + 1;
  pool.bucketPtr[slot] = id1;
  return id1 as u32;
}

export struct PolyglotArena {
  rootsPtr: ptr<u32>;
  versionsPtr: ptr<u32>;
  langCount: i32;
  maxLangs: i32;
  extendsPtr: ptr<u32>;
  extendsCount: i32;
  extendsCap: i32;
  stringPoolPtr: usize;
}

export function polyglotArenaNew(maxLanguages: i32, initialExtends: i32): usize {
  let ml: i32 = maxLanguages > 16 ? maxLanguages : 128;
  let ie: i32 = initialExtends > 16 ? initialExtends : 512;
  let ptr: usize = alloc(sizeof(PolyglotArena));
  let a: PolyglotArena = changetype<PolyglotArena>(ptr);
  a.rootsPtr = alloc(ml * 4) as ptr<u32>;
  a.versionsPtr = alloc(ml * 4) as ptr<u32>;
  for (let i: i32 = 0; i < ml; i++) {
    a.rootsPtr[i] = 0;
    a.versionsPtr[i] = 0;
  }
  a.langCount = 0;
  a.maxLangs = ml;
  a.extendsPtr = alloc(ie * EXTENDS_STRIDE * 4) as ptr<u32>;
  a.extendsCount = 0;
  a.extendsCap = ie;
  a.stringPoolPtr = internPoolNew();
  return ptr;
}

function polyglotEnsureLangs(a: PolyglotArena, needed: i32): void {
  if (needed <= a.maxLangs) return;
  let nm: i32 = a.maxLangs * 2;
  while (nm < needed) nm *= 2;
  let nr: ptr<u32> = alloc(nm * 4) as ptr<u32>;
  let nv: ptr<u32> = alloc(nm * 4) as ptr<u32>;
  for (let i: i32 = 0; i < a.maxLangs; i++) {
    nr[i] = a.rootsPtr[i];
    nv[i] = a.versionsPtr[i];
  }
  for (let i: i32 = a.maxLangs; i < nm; i++) {
    nr[i] = 0;
    nv[i] = 0;
  }
  a.rootsPtr = nr;
  a.versionsPtr = nv;
  a.maxLangs = nm;
}

export function polyglotRegisterLangRoot(arenaPtr: usize, languageId: i32, rootNodePtr: u32): void {
  if (arenaPtr == 0 || languageId < 0) return;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  polyglotEnsureLangs(a, languageId + 1);
  if (languageId + 1 > a.langCount) a.langCount = languageId + 1;
  a.rootsPtr[languageId] = rootNodePtr;
}

export function polyglotGetLangRoot(arenaPtr: usize, languageId: i32): u32 {
  if (arenaPtr == 0 || languageId < 0) return 0;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  if (languageId >= a.langCount) return 0;
  return a.rootsPtr[languageId];
}

export function polyglotAddExtends(
  arenaPtr: usize,
  childSymbolId: u32,
  parentSymbolId: u32,
  childLangId: i32,
  parentLangId: i32
): i32 {
  if (arenaPtr == 0) return -1;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  if (a.extendsCount >= a.extendsCap) {
    let nc: i32 = a.extendsCap * 2;
    let ne: ptr<u32> = alloc(nc * EXTENDS_STRIDE * 4) as ptr<u32>;
    let words: i32 = a.extendsCount * EXTENDS_STRIDE;
    for (let i: i32 = 0; i < words; i++) ne[i] = a.extendsPtr[i];
    a.extendsPtr = ne;
    a.extendsCap = nc;
  }
  let idx: i32 = a.extendsCount;
  let off: i32 = idx * EXTENDS_STRIDE;
  a.extendsPtr[off + EXTENDS_CHILD] = childSymbolId;
  a.extendsPtr[off + EXTENDS_PARENT] = parentSymbolId;
  a.extendsPtr[off + EXTENDS_LANGS] = (((childLangId & 0xffff) as u32) << 16) | ((parentLangId & 0xffff) as u32);
  a.extendsCount = idx + 1;
  return idx;
}

export function polyglotGetExtendsCount(arenaPtr: usize): i32 {
  if (arenaPtr == 0) return 0;
  return changetype<PolyglotArena>(arenaPtr).extendsCount;
}

export function polyglotGetExtendsChild(arenaPtr: usize, index: i32): u32 {
  if (arenaPtr == 0 || index < 0) return 0;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  if (index >= a.extendsCount) return 0;
  return a.extendsPtr[index * EXTENDS_STRIDE + EXTENDS_CHILD];
}

export function polyglotGetExtendsParent(arenaPtr: usize, index: i32): u32 {
  if (arenaPtr == 0 || index < 0) return 0;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  if (index >= a.extendsCount) return 0;
  return a.extendsPtr[index * EXTENDS_STRIDE + EXTENDS_PARENT];
}

export function polyglotGetExtendsChildLang(arenaPtr: usize, index: i32): i32 {
  if (arenaPtr == 0 || index < 0) return 0;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  if (index >= a.extendsCount) return 0;
  return ((a.extendsPtr[index * EXTENDS_STRIDE + EXTENDS_LANGS] >> 16) & 0xffff) as i32;
}

export function polyglotGetExtendsParentLang(arenaPtr: usize, index: i32): i32 {
  if (arenaPtr == 0 || index < 0) return 0;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  if (index >= a.extendsCount) return 0;
  return (a.extendsPtr[index * EXTENDS_STRIDE + EXTENDS_LANGS] & 0xffff) as i32;
}

export function polyglotGetLangVersion(arenaPtr: usize, langId: i32): u32 {
  if (arenaPtr == 0 || langId < 0) return 0;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  if (langId >= a.maxLangs) return 0;
  return a.versionsPtr[langId];
}

export function polyglotIncrementLangVersion(arenaPtr: usize, langId: i32): u32 {
  if (arenaPtr == 0 || langId < 0) return 0;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  polyglotEnsureLangs(a, langId + 1);
  let next: u32 = a.versionsPtr[langId] + 1;
  a.versionsPtr[langId] = next;
  return next;
}

export function polyglotHasLangChanged(arenaPtr: usize, langId: i32, snapshotVersion: u32): i32 {
  return polyglotGetLangVersion(arenaPtr, langId) != snapshotVersion ? 1 : 0;
}

export function polyglotInternString(arenaPtr: usize, strPtr: usize, len: i32): u32 {
  if (arenaPtr == 0) return 0;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  return internPoolIntern(a.stringPoolPtr, strPtr, len);
}

export function polyglotGetStringOffset(arenaPtr: usize, id: u32): i32 {
  if (arenaPtr == 0 || id == 0) return 0;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  let pool: InternPool = changetype<InternPool>(a.stringPoolPtr);
  let idx: i32 = (id as i32) - 1;
  if (idx < 0 || idx >= pool.count) return 0;
  return pool.offPtr[idx];
}

export function polyglotGetStringLength(arenaPtr: usize, id: u32): i32 {
  if (arenaPtr == 0 || id == 0) return 0;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  let pool: InternPool = changetype<InternPool>(a.stringPoolPtr);
  let idx: i32 = (id as i32) - 1;
  if (idx < 0 || idx >= pool.count) return 0;
  return pool.lenPtr[idx];
}

export function polyglotGetStringPtr(arenaPtr: usize, id: u32): usize {
  if (arenaPtr == 0 || id == 0) return 0;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  let pool: InternPool = changetype<InternPool>(a.stringPoolPtr);
  let idx: i32 = (id as i32) - 1;
  if (idx < 0 || idx >= pool.count) return 0;
  return (pool.bytesPtr as usize) + (pool.offPtr[idx] as usize);
}

export function polyglotArenaReset(arenaPtr: usize): void {
  if (arenaPtr == 0) return;
  let a: PolyglotArena = changetype<PolyglotArena>(arenaPtr);
  for (let i: i32 = 0; i < a.langCount; i++) a.rootsPtr[i] = 0;
  for (let i: i32 = 0; i < a.maxLangs; i++) a.versionsPtr[i] = 0;
  a.langCount = 0;
  a.extendsCount = 0;
  let pool: InternPool = changetype<InternPool>(a.stringPoolPtr);
  pool.bytesLen = 0;
  pool.count = 0;
  for (let i: i32 = 0; i < pool.bucketCap; i++) pool.bucketPtr[i] = 0;
}
