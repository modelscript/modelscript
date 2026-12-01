// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array, createChunkedUint32Array } from "../core/array";
import { atomicChunkAlloc } from "../arena";
import { RoaringBitmap } from "../core/roaring";
import { AxiomAccessor } from "./axiom_accessor";
import { OntologyStore } from "./ontology_store";
import {
  ensureOntologyStore,
  flushQueryBufferToFlat,
  t_ontologyQueryBuffer,
  t_ontologyStore,
} from "./ontology_state";

const BGP_VAR_TAG: u32 = 0x80000000;
const BGP_VAR_MASK: u32 = 0x7fffffff;
const BGP_MAX_VARS: u32 = 32;
const BGP_MAX_PATTERNS: u32 = 32;

let g_bgpCandBuf: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);
let g_bgpScratchMem: usize = 0;
let g_bgpRowCount: u32 = 0;

function ensureBgpScratch(): void {
  if (changetype<usize>(g_bgpCandBuf) == 0) {
    g_bgpCandBuf = createChunkedUint32Array(4096);
  }
  if (g_bgpScratchMem == 0) {
    g_bgpScratchMem = atomicChunkAlloc(256 * sizeof<u32>());
  }
}

@inline function bgpWordGet(idx: u32): u32 {
  return load<u32>(g_bgpScratchMem + ((idx as usize) << 2));
}

@inline function bgpWordSet(idx: u32, val: u32): void {
  store<u32>(g_bgpScratchMem + ((idx as usize) << 2), val);
}

/** In-place iterative introsort/quicksort + insertion sort over `buf[lo..hi)` (exclusive hi). */
function bgpSortRange(buf: ChunkedUint32Array, lo: u32, hi: u32): void {
  if (hi <= lo + 1) return;
  let len = hi - lo;
  if (len <= 24) {
    for (let i: u32 = lo + 1; i < hi; i++) {
      let key = buf.get(i);
      let j: i64 = (i as i64) - 1;
      while (j >= (lo as i64) && buf.get(j as u32) > key) {
        buf.set((j + 1) as u32, buf.get(j as u32));
        j--;
      }
      buf.set((j + 1) as u32, key);
    }
    return;
  }

  let mid = lo + (len >> 1);
  let a = buf.get(lo);
  let b = buf.get(mid);
  let c = buf.get(hi - 1);
  let pivot = a < b ? (b < c ? b : (a < c ? c : a)) : (a < c ? a : (b < c ? c : b));

  let i = lo;
  let j = hi - 1;
  while (i <= j) {
    while (buf.get(i) < pivot) i++;
    while (buf.get(j) > pivot) {
      if (j == lo) break;
      j--;
    }
    if (i <= j) {
      let tmp = buf.get(i);
      buf.set(i, buf.get(j));
      buf.set(j, tmp);
      i++;
      if (j == 0) break;
      j--;
    }
  }
  if (lo < j + 1) bgpSortRange(buf, lo, j + 1);
  if (i < hi) bgpSortRange(buf, i, hi);
}

/** Deduplicates a sorted slice `buf[lo..hi)` in place and returns the new exclusive end offset. */
function bgpDedupSorted(buf: ChunkedUint32Array, lo: u32, hi: u32): u32 {
  if (hi <= lo + 1) return hi;
  let write = lo + 1;
  let prev = buf.get(lo);
  for (let r = lo + 1; r < hi; r++) {
    let val = buf.get(r);
    if (val != prev) {
      buf.set(write++, val);
      prev = val;
    }
  }
  return write;
}

/** Binary-search lower_bound in sorted `buf[lo..hi)` for `target`. */
@inline function bgpSeek(buf: ChunkedUint32Array, loStart: u32, hi: u32, target: u32): u32 {
  let lo = loStart;
  let h = hi;
  while (lo < h) {
    let mid = (lo + h) >>> 1;
    if (buf.get(mid) < target) lo = mid + 1;
    else h = mid;
  }
  return lo;
}

/** Checks if at least one active axiom matches exact `(s, p, o)` using RoaringBitmap intersection. */
function bgpHasExactTriple(store: OntologyStore, s: u32, p: u32, o: u32): bool {
  let sBm = store.getRoaring(store.spoBitmaps, s as u64);
  if (changetype<usize>(sBm) == 0 || sBm.isEmpty()) return false;
  let pBm = store.getRoaring(store.posBitmaps, p as u64);
  if (changetype<usize>(pBm) == 0 || pBm.isEmpty()) return false;
  let oBm = store.getRoaring(store.ospBitmaps, o as u64);
  if (changetype<usize>(oBm) == 0 || oBm.isEmpty()) return false;

  sBm.and(pBm, store.tempJoinBitmap);
  if (store.tempJoinBitmap.isEmpty()) return false;
  store.tempAxiomIdBuf.clear();
  store.tempJoinBitmap.andToArray(oBm, store.tempAxiomIdBuf);
  for (let i: u32 = 0; i < store.tempAxiomIdBuf.length; i++) {
    let axId = store.tempAxiomIdBuf.get(i);
    if (axId != 0 && axId < store.axiomCount && store.axiomActive.get(axId) != 0) {
      return true;
    }
  }
  return false;
}

/** Populates `store.tempAxiomIdBuf` with matching axiom IDs for `(s, p, o)` (`0` = unbound). */
function bgpCollectMatchingAxiomIds(store: OntologyStore, s: u32, p: u32, o: u32): bool {
  store.tempAxiomIdBuf.clear();
  if (s == 0 && p == 0 && o == 0) {
    for (let i: u32 = 1; i < store.axiomCount; i++) {
      if (store.axiomActive.get(i) != 0) store.tempAxiomIdBuf.push(i);
    }
    return store.tempAxiomIdBuf.length > 0;
  }

  let sBm = s != 0 ? store.getRoaring(store.spoBitmaps, s as u64) : changetype<RoaringBitmap>(0);
  let pBm = p != 0 ? store.getRoaring(store.posBitmaps, p as u64) : changetype<RoaringBitmap>(0);
  let oBm = o != 0 ? store.getRoaring(store.ospBitmaps, o as u64) : changetype<RoaringBitmap>(0);

  if (s != 0 && (changetype<usize>(sBm) == 0 || sBm.isEmpty())) return false;
  if (p != 0 && (changetype<usize>(pBm) == 0 || pBm.isEmpty())) return false;
  if (o != 0 && (changetype<usize>(oBm) == 0 || oBm.isEmpty())) return false;

  if (s != 0 && p != 0 && o != 0) {
    sBm.and(pBm, store.tempJoinBitmap);
    if (store.tempJoinBitmap.isEmpty()) return false;
    store.tempJoinBitmap.andToArray(oBm, store.tempAxiomIdBuf);
  } else if (s != 0 && p != 0) {
    sBm.andToArray(pBm, store.tempAxiomIdBuf);
  } else if (s != 0 && o != 0) {
    sBm.andToArray(oBm, store.tempAxiomIdBuf);
  } else if (p != 0 && o != 0) {
    pBm.andToArray(oBm, store.tempAxiomIdBuf);
  } else if (s != 0) {
    sBm.toArray(store.tempAxiomIdBuf);
  } else if (p != 0) {
    pBm.toArray(store.tempAxiomIdBuf);
  } else {
    oBm.toArray(store.tempAxiomIdBuf);
  }
  return store.tempAxiomIdBuf.length > 0;
}

@inline function bgpResolveTerm(term: u32): u32 {
  if ((term & BGP_VAR_TAG) != 0) {
    return bgpWordGet(64 + (term & BGP_VAR_MASK));
  }
  return term;
}

function bgpLeapfrogSearch(
  store: OntologyStore,
  patternsPtr: usize,
  patternCount: u32,
  varCount: u32,
  depth: u32,
  outBuffer: ChunkedUint32Array,
  maxResults: u32
): void {
  if (g_bgpRowCount >= maxResults) return;

  for (let pi: u32 = 0; pi < patternCount; pi++) {
    let base = patternsPtr + (((pi * 3) as usize) << 2);
    let s = bgpResolveTerm(load<u32>(base));
    let p = bgpResolveTerm(load<u32>(base + 4));
    let o = bgpResolveTerm(load<u32>(base + 8));
    if (s != 0 && p != 0 && o != 0) {
      if (!bgpHasExactTriple(store, s, p, o)) return;
    }
  }

  if (depth >= varCount) {
    for (let v: u32 = 0; v < varCount; v++) {
      outBuffer.push(bgpWordGet(64 + v));
    }
    g_bgpRowCount++;
    return;
  }

  let vIdx = bgpWordGet(32 + depth);
  let vTag = BGP_VAR_TAG | vIdx;
  let baseOffset = g_bgpCandBuf.length;

  let listCount: u32 = 0;
  let sliceDescBase = baseOffset;
  for (let i: u32 = 0; i < patternCount * 2; i++) {
    g_bgpCandBuf.push(0);
  }

  for (let pi: u32 = 0; pi < patternCount; pi++) {
    let base = patternsPtr + (((pi * 3) as usize) << 2);
    let sRaw = load<u32>(base);
    let pRaw = load<u32>(base + 4);
    let oRaw = load<u32>(base + 8);
    let inS = sRaw == vTag;
    let inP = pRaw == vTag;
    let inO = oRaw == vTag;
    if (!inS && !inP && !inO) continue;

    let sBound = inS ? 0 : bgpResolveTerm(sRaw);
    let pBound = inP ? 0 : bgpResolveTerm(pRaw);
    let oBound = inO ? 0 : bgpResolveTerm(oRaw);

    if (!bgpCollectMatchingAxiomIds(store, sBound, pBound, oBound)) {
      g_bgpCandBuf.length = baseOffset;
      return;
    }

    let listStart = g_bgpCandBuf.length;
    for (let i: u32 = 0; i < store.tempAxiomIdBuf.length; i++) {
      let axId = store.tempAxiomIdBuf.get(i);
      if (axId == 0 || axId >= store.axiomCount || store.axiomActive.get(axId) == 0) continue;
      let ax = AxiomAccessor.at(store.axiomTable, axId);
      let sVal = ax.subject;
      let pVal = ax.predicate;
      let oVal = ax.object;
      if (inS && inO && sVal != oVal) continue;
      if (inS && inP && sVal != pVal) continue;
      if (inP && inO && pVal != oVal) continue;
      let cand = inS ? sVal : (inP ? pVal : oVal);
      if (cand != 0) g_bgpCandBuf.push(cand);
    }
    let listEnd = g_bgpCandBuf.length;
    if (listEnd == listStart) {
      g_bgpCandBuf.length = baseOffset;
      return;
    }

    bgpSortRange(g_bgpCandBuf, listStart, listEnd);
    let dedupEnd = bgpDedupSorted(g_bgpCandBuf, listStart, listEnd);
    g_bgpCandBuf.length = dedupEnd;

    g_bgpCandBuf.set(sliceDescBase + listCount * 2, listStart);
    g_bgpCandBuf.set(sliceDescBase + listCount * 2 + 1, dedupEnd);
    listCount++;
  }

  if (listCount == 0) {
    g_bgpCandBuf.length = baseOffset;
    return;
  }

  let commonStart = g_bgpCandBuf.length;
  if (listCount == 1) {
    let s0 = g_bgpCandBuf.get(sliceDescBase);
    let e0 = g_bgpCandBuf.get(sliceDescBase + 1);
    for (let i = s0; i < e0; i++) {
      g_bgpCandBuf.push(g_bgpCandBuf.get(i));
    }
  } else {
    for (let i: u32 = 0; i < listCount; i++) {
      bgpWordSet(96 + i, g_bgpCandBuf.get(sliceDescBase + i * 2));
      bgpWordSet(128 + i, i);
    }
    for (let i: u32 = 1; i < listCount; i++) {
      let ordIdx = bgpWordGet(128 + i);
      let keyVal = g_bgpCandBuf.get(bgpWordGet(96 + ordIdx));
      let j: i32 = (i as i32) - 1;
      while (j >= 0) {
        let prevOrd = bgpWordGet(128 + (j as u32));
        let prevVal = g_bgpCandBuf.get(bgpWordGet(96 + prevOrd));
        if (prevVal <= keyVal) break;
        bgpWordSet(128 + ((j + 1) as u32), prevOrd);
        j--;
      }
      bgpWordSet(128 + ((j + 1) as u32), ordIdx);
    }

    let pCur: u32 = 0;
    let lastOrd = bgpWordGet(128 + listCount - 1);
    let maxKey = g_bgpCandBuf.get(bgpWordGet(96 + lastOrd));

    while (true) {
      let li = bgpWordGet(128 + pCur);
      let pos = bgpWordGet(96 + li);
      let end = g_bgpCandBuf.get(sliceDescBase + li * 2 + 1);
      let curKey = g_bgpCandBuf.get(pos);
      if (curKey == maxKey) {
        g_bgpCandBuf.push(curKey);
        pos++;
        if (pos >= end) break;
        bgpWordSet(96 + li, pos);
        maxKey = g_bgpCandBuf.get(pos);
        pCur = (pCur + 1) % listCount;
      } else {
        let nextPos = bgpSeek(g_bgpCandBuf, pos, end, maxKey);
        if (nextPos >= end) break;
        bgpWordSet(96 + li, nextPos);
        maxKey = g_bgpCandBuf.get(nextPos);
        pCur = (pCur + 1) % listCount;
      }
    }
  }
  let commonEnd = g_bgpCandBuf.length;

  for (let i = commonStart; i < commonEnd; i++) {
    bgpWordSet(64 + vIdx, g_bgpCandBuf.get(i));
    bgpLeapfrogSearch(store, patternsPtr, patternCount, varCount, depth + 1, outBuffer, maxResults);
    if (g_bgpRowCount >= maxResults) break;
  }
  bgpWordSet(64 + vIdx, 0);
  g_bgpCandBuf.length = baseOffset;
}

/**
 * C-ABI export: Evaluates an N-pattern BGP using zero-GC integer-ID Generalized Leapfrog Triejoin
 * directly over Roaring Bitmaps in WASM linear memory.
 */
export function ontology_evalBgpLeapfrog(
  patternCount: u32,
  patternsPtr: usize,
  varCount: u32,
  maxResults: u32
): u32 {
  ensureOntologyStore();
  ensureBgpScratch();
  t_ontologyQueryBuffer.clear();
  g_bgpCandBuf.clear();
  g_bgpRowCount = 0;

  if (patternCount == 0 || patternCount > BGP_MAX_PATTERNS || varCount > BGP_MAX_VARS) {
    return 0;
  }
  let limit = maxResults == 0 ? 50000 : maxResults;

  for (let v: u32 = 0; v < varCount; v++) {
    bgpWordSet(v, 0);
    bgpWordSet(32 + v, v);
    bgpWordSet(64 + v, 0);
  }

  for (let pi: u32 = 0; pi < patternCount; pi++) {
    let base = patternsPtr + (((pi * 3) as usize) << 2);
    for (let slot: u32 = 0; slot < 3; slot++) {
      let term = load<u32>(base + ((slot as usize) << 2));
      if ((term & BGP_VAR_TAG) != 0) {
        let vIdx = term & BGP_VAR_MASK;
        if (vIdx < varCount) {
          bgpWordSet(vIdx, bgpWordGet(vIdx) + 1);
        }
      }
    }
  }

  for (let i: u32 = 1; i < varCount; i++) {
    let v = bgpWordGet(32 + i);
    let deg = bgpWordGet(v);
    let j: i32 = (i as i32) - 1;
    while (j >= 0) {
      let prevV = bgpWordGet(32 + (j as u32));
      if (bgpWordGet(prevV) >= deg) break;
      bgpWordSet(32 + ((j + 1) as u32), prevV);
      j--;
    }
    bgpWordSet(32 + ((j + 1) as u32), v);
  }

  bgpLeapfrogSearch(t_ontologyStore, patternsPtr, patternCount, varCount, 0, t_ontologyQueryBuffer, limit);
  flushQueryBufferToFlat(t_ontologyQueryBuffer.length);
  return g_bgpRowCount;
}
