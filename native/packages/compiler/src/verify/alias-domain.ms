// SPDX-License-Identifier: AGPL-3.0-or-later
// Steensgaard / Andersen Points-To & Alias Lattice Domain.
// Supports:
//   - Steensgaard union-find equivalence classes (O(alpha(N)) unification)
//   - Andersen inclusion-based points-to sets (64-bit / 2x32-bit bitsets up to 64 sites,
//     expandable via word-array bitsets for arbitrary site counts)
//   - Must-alias / May-alias / No-alias query lattice
//   - Allocation-site metadata (stack/heap/global/param, size bounds, summary/singleton,
//     alive/freed/moved/escaped flags)
//   - Variable nullability & escape propagation
// Zero generics; Stage-0 bootstrap compatible.
import { alloc } from "@modelscript/std/mem/arena";

export const ALIAS_NO: i32 = 0;
export const ALIAS_MAY: i32 = 1;
export const ALIAS_MUST: i32 = 2;

export const ALLOC_STACK: i32 = 0;
export const ALLOC_HEAP: i32 = 1;
export const ALLOC_GLOBAL: i32 = 2;
export const ALLOC_PARAM: i32 = 3;

export const SITE_ALIVE: i32 = 0;
export const SITE_FREED: i32 = 1;
export const SITE_MOVED: i32 = 2;
export const SITE_UNKNOWN: i32 = 3;

export const NULL_UNKNOWN: i32 = 0;
export const NULL_NONNULL: i32 = 1;
export const NULL_MAYBE: i32 = 2;
export const NULL_MUST: i32 = 3;

const ALIAS_MAX_ITERS: i32 = 1024;
const ALIAS_DEFAULT_VARS: i32 = 64;
const ALIAS_DEFAULT_SITES: i32 = 64;
const ALIAS_DEFAULT_CONSTR: i32 = 128;

// Steensgaard flow-insensitive union-find alias equivalence classes.
export class AliasSteensgaard {
  parents: i32*;
  ranks: i32*;
  capacity: i32;

  constructor(maxVars: i32) {
    let cap = maxVars if maxVars > 0 else ALIAS_DEFAULT_VARS;
    this.capacity = cap;
    unsafe {
      this.parents = alloc((cap as usize) * 4) as i32*;
      this.ranks = alloc((cap as usize) * 4) as i32*;
      for (let i = 0; i < cap; i += 1) {
        this.parents[i] = i;
        this.ranks[i] = 0;
      }
    }
  }

  reset(): void {
    unsafe {
      for (let i = 0; i < this.capacity; i += 1) {
        this.parents[i] = i;
        this.ranks[i] = 0;
      }
    }
  }

  findRoot(varId: i32): i32 {
    if (varId < 0 || varId >= this.capacity) return varId;
    let cur = varId;
    unsafe {
      while (this.parents[cur] != cur) {
        let p = this.parents[cur];
        this.parents[cur] = this.parents[p];
        cur = p;
      }
    }
    return cur;
  }

  unify(v1: i32, v2: i32): void {
    if (v1 < 0 || v1 >= this.capacity || v2 < 0 || v2 >= this.capacity) return;
    let r1 = this.findRoot(v1);
    let r2 = this.findRoot(v2);
    if (r1 == r2) return;
    unsafe {
      let rk1 = this.ranks[r1];
      let rk2 = this.ranks[r2];
      if (rk1 < rk2) {
        this.parents[r1] = r2;
      } else if (rk1 > rk2) {
        this.parents[r2] = r1;
      } else {
        this.parents[r2] = r1;
        this.ranks[r1] = rk1 + 1;
      }
    }
  }

  areUnified(v1: i32, v2: i32): bool {
    if (v1 < 0 || v1 >= this.capacity || v2 < 0 || v2 >= this.capacity) return false;
    return this.findRoot(v1) == this.findRoot(v2);
  }
}

// Allocation-site metadata stored in SoA arrays inside AliasSolver.
export class AllocSiteInfo {
  siteId: i32;
  kind: i32;
  sizeLo: i64;
  sizeHi: i64;
  state: i32;
  escaped: bool;
  isSummary: bool;
  line: i32;

  constructor(
    siteId: i32,
    kind: i32,
    sizeLo: i64,
    sizeHi: i64,
    state: i32,
    escaped: bool,
    isSummary: bool,
    line: i32
  ) {
    this.siteId = siteId;
    this.kind = kind;
    this.sizeLo = sizeLo;
    this.sizeHi = sizeHi;
    this.state = state;
    this.escaped = escaped;
    this.isSummary = isSummary;
    this.line = line;
  }
}

// Helper: join two nullability lattice states (NonNull < Maybe, Must < Maybe).
export function aliasNullJoin(a: i32, b: i32): i32 {
  if (a == NULL_UNKNOWN) return b;
  if (b == NULL_UNKNOWN) return a;
  if (a == b) return a;
  return NULL_MAYBE;
}

// Andersen inclusion-based points-to solver with Steensgaard fallback,
// allocation-site metadata, nullability, and escape propagation.
export class AliasSolver {
  varCap: i32;
  siteCap: i32;
  wordCount: i32; // number of u64 words per points-to bitset
  siteCount: i32;

  // Variable points-to bitsets: varCap * wordCount u64 words
  varPts: u64*;
  // Heap/site points-to bitsets: siteCap * wordCount u64 words
  sitePts: u64*;

  // Per-variable flags
  varEscaped: u8*;
  varNullState: i32*;
  varDefEq: i32*; // union-find rep for definite equality (must-alias tracking)

  // Allocation site metadata (SoA)
  siteKind: i32*;
  siteSizeLo: i64*;
  siteSizeHi: i64*;
  siteState: i32*;
  siteEscaped: u8*;
  siteSummary: u8*;
  siteLine: i32*;

  // Inclusion constraints (SoA)
  copyDst: i32*;
  copySrc: i32*;
  copyCount: i32;
  copyCap: i32;

  storePtr: i32*;
  storeVal: i32*;
  storeCount: i32;
  storeCap: i32;

  loadDst: i32*;
  loadPtr: i32*;
  loadCount: i32;
  loadCap: i32;

  // Companion Steensgaard union-find for fast coarse unification
  uf: AliasSteensgaard;

  constructor(maxVars: i32, maxSites: i32, maxConstraints: i32) {
    let vc = maxVars if maxVars > 0 else ALIAS_DEFAULT_VARS;
    let sc = maxSites if maxSites > 0 else ALIAS_DEFAULT_SITES;
    let cc = maxConstraints if maxConstraints > 0 else ALIAS_DEFAULT_CONSTR;
    let wc = (sc + 63) / 64;
    if (wc < 1) wc = 1;

    this.varCap = vc;
    this.siteCap = sc;
    this.wordCount = wc;
    this.siteCount = 0;

    this.copyCap = cc;
    this.copyCount = 0;
    this.storeCap = cc;
    this.storeCount = 0;
    this.loadCap = cc;
    this.loadCount = 0;

    this.uf = new AliasSteensgaard(vc);

    unsafe {
      this.varPts = alloc((vc as usize) * (wc as usize) * 8) as u64*;
      this.sitePts = alloc((sc as usize) * (wc as usize) * 8) as u64*;
      this.varEscaped = alloc(vc as usize) as u8*;
      this.varNullState = alloc((vc as usize) * 4) as i32*;
      this.varDefEq = alloc((vc as usize) * 4) as i32*;

      this.siteKind = alloc((sc as usize) * 4) as i32*;
      this.siteSizeLo = alloc((sc as usize) * 8) as i64*;
      this.siteSizeHi = alloc((sc as usize) * 8) as i64*;
      this.siteState = alloc((sc as usize) * 4) as i32*;
      this.siteEscaped = alloc(sc as usize) as u8*;
      this.siteSummary = alloc(sc as usize) as u8*;
      this.siteLine = alloc((sc as usize) * 4) as i32*;

      this.copyDst = alloc((cc as usize) * 4) as i32*;
      this.copySrc = alloc((cc as usize) * 4) as i32*;
      this.storePtr = alloc((cc as usize) * 4) as i32*;
      this.storeVal = alloc((cc as usize) * 4) as i32*;
      this.loadDst = alloc((cc as usize) * 4) as i32*;
      this.loadPtr = alloc((cc as usize) * 4) as i32*;

      for (let i = 0; i < vc * wc; i += 1) this.varPts[i] = 0 as u64;
      for (let i = 0; i < sc * wc; i += 1) this.sitePts[i] = 0 as u64;
      for (let i = 0; i < vc; i += 1) {
        this.varEscaped[i] = 0 as u8;
        this.varNullState[i] = NULL_UNKNOWN;
        this.varDefEq[i] = i;
      }
      for (let i = 0; i < sc; i += 1) {
        this.siteKind[i] = ALLOC_HEAP;
        this.siteSizeLo[i] = 0 as i64;
        this.siteSizeHi[i] = 0 as i64;
        this.siteState[i] = SITE_UNKNOWN;
        this.siteEscaped[i] = 0 as u8;
        this.siteSummary[i] = 0 as u8;
        this.siteLine[i] = 0;
      }
    }
  }

  defEqFind(v: i32): i32 {
    if (v < 0 || v >= this.varCap) return v;
    let cur = v;
    unsafe {
      while (this.varDefEq[cur] != cur) {
        let p = this.varDefEq[cur];
        this.varDefEq[cur] = this.varDefEq[p];
        cur = p;
      }
    }
    return cur;
  }

  defEqUnion(a: i32, b: i32): void {
    if (a < 0 || a >= this.varCap || b < 0 || b >= this.varCap) return;
    let ra = this.defEqFind(a);
    let rb = this.defEqFind(b);
    if (ra == rb) return;
    unsafe {
      if (ra < rb) this.varDefEq[rb] = ra;
      else this.varDefEq[ra] = rb;
    }
  }

  registerAllocSite(kind: i32, sizeLo: i64, sizeHi: i64, isSummary: bool, line: i32): i32 {
    if (this.siteCount >= this.siteCap) return -1;
    let id = this.siteCount;
    this.siteCount = id + 1;
    unsafe {
      this.siteKind[id] = kind;
      this.siteSizeLo[id] = sizeLo;
      this.siteSizeHi[id] = sizeHi;
      this.siteState[id] = SITE_ALIVE;
      this.siteEscaped[id] = (1 if kind == ALLOC_GLOBAL || kind == ALLOC_PARAM else 0) as u8;
      this.siteSummary[id] = (1 if isSummary else 0) as u8;
      this.siteLine[id] = line;
    }
    return id;
  }

  getSiteInfo(siteId: i32): AllocSiteInfo? {
    if (siteId < 0 || siteId >= this.siteCount) return null;
    unsafe {
      return new AllocSiteInfo(
        siteId,
        this.siteKind[siteId],
        this.siteSizeLo[siteId],
        this.siteSizeHi[siteId],
        this.siteState[siteId],
        this.siteEscaped[siteId] != (0 as u8),
        this.siteSummary[siteId] != (0 as u8),
        this.siteLine[siteId]
      );
    }
  }

  setSiteState(siteId: i32, state: i32): void {
    if (siteId < 0 || siteId >= this.siteCount) return;
    unsafe { this.siteState[siteId] = state; }
  }

  setSiteEscaped(siteId: i32, escaped: bool): void {
    if (siteId < 0 || siteId >= this.siteCount) return;
    unsafe { this.siteEscaped[siteId] = (1 if escaped else 0) as u8; }
  }

  addAddrOf(ptrVar: i32, siteId: i32): void {
    if (ptrVar < 0 || ptrVar >= this.varCap || siteId < 0 || siteId >= this.siteCap) return;
    if (siteId >= this.siteCount) {
      // Auto-initialize ad-hoc site id for callers passing explicit numeric IDs.
      this.siteCount = siteId + 1;
      unsafe { this.siteState[siteId] = SITE_ALIVE; }
    }
    let w = siteId / 64;
    let b = siteId & 63;
    unsafe {
      let idx = ptrVar * this.wordCount + w;
      this.varPts[idx] = this.varPts[idx] | ((1 as u64) << (b as u64));
      this.varNullState[ptrVar] = aliasNullJoin(this.varNullState[ptrVar], NULL_NONNULL);
    }
  }

  addNullAssign(ptrVar: i32): void {
    if (ptrVar < 0 || ptrVar >= this.varCap) return;
    unsafe {
      this.varNullState[ptrVar] = aliasNullJoin(this.varNullState[ptrVar], NULL_MUST);
    }
  }

  setNullState(ptrVar: i32, state: i32): void {
    if (ptrVar < 0 || ptrVar >= this.varCap) return;
    unsafe { this.varNullState[ptrVar] = state; }
  }

  getNullState(ptrVar: i32): i32 {
    if (ptrVar < 0 || ptrVar >= this.varCap) return NULL_UNKNOWN;
    unsafe { return this.varNullState[ptrVar]; }
  }

  markVarEscaped(ptrVar: i32): void {
    if (ptrVar < 0 || ptrVar >= this.varCap) return;
    unsafe { this.varEscaped[ptrVar] = 1 as u8; }
  }

  isVarEscaped(ptrVar: i32): bool {
    if (ptrVar < 0 || ptrVar >= this.varCap) return false;
    unsafe { return this.varEscaped[ptrVar] != (0 as u8); }
  }

  isSiteEscaped(siteId: i32): bool {
    if (siteId < 0 || siteId >= this.siteCount) return false;
    unsafe { return this.siteEscaped[siteId] != (0 as u8); }
  }

  addCopy(dstVar: i32, srcVar: i32): void {
    if (dstVar < 0 || dstVar >= this.varCap || srcVar < 0 || srcVar >= this.varCap) return;
    if (this.copyCount >= this.copyCap) return;
    let i = this.copyCount;
    unsafe {
      this.copyDst[i] = dstVar;
      this.copySrc[i] = srcVar;
    }
    this.copyCount = i + 1;
    this.uf.unify(dstVar, srcVar);
  }

  addMustCopy(dstVar: i32, srcVar: i32): void {
    this.addCopy(dstVar, srcVar);
    this.defEqUnion(dstVar, srcVar);
  }

  addStore(dstPtrVar: i32, srcValVar: i32): void {
    if (dstPtrVar < 0 || dstPtrVar >= this.varCap || srcValVar < 0 || srcValVar >= this.varCap) return;
    if (this.storeCount >= this.storeCap) return;
    let i = this.storeCount;
    unsafe {
      this.storePtr[i] = dstPtrVar;
      this.storeVal[i] = srcValVar;
    }
    this.storeCount = i + 1;
  }

  addLoad(dstValVar: i32, srcPtrVar: i32): void {
    if (dstValVar < 0 || dstValVar >= this.varCap || srcPtrVar < 0 || srcPtrVar >= this.varCap) return;
    if (this.loadCount >= this.loadCap) return;
    let i = this.loadCount;
    unsafe {
      this.loadDst[i] = dstValVar;
      this.loadPtr[i] = srcPtrVar;
    }
    this.loadCount = i + 1;
  }

  orVarIntoVar(dstVar: i32, srcVar: i32): bool {
    let changed = false;
    let wc = this.wordCount;
    let dBase = dstVar * wc;
    let sBase = srcVar * wc;
    unsafe {
      for (let w = 0; w < wc; w += 1) {
        let oldV = this.varPts[dBase + w];
        let nextV = oldV | this.varPts[sBase + w];
        if (nextV != oldV) {
          this.varPts[dBase + w] = nextV;
          changed = true;
        }
      }
    }
    return changed;
  }

  orVarIntoSite(siteId: i32, srcVar: i32): bool {
    let changed = false;
    let wc = this.wordCount;
    let hBase = siteId * wc;
    let sBase = srcVar * wc;
    unsafe {
      for (let w = 0; w < wc; w += 1) {
        let oldV = this.sitePts[hBase + w];
        let nextV = oldV | this.varPts[sBase + w];
        if (nextV != oldV) {
          this.sitePts[hBase + w] = nextV;
          changed = true;
        }
      }
    }
    return changed;
  }

  orSiteIntoVar(dstVar: i32, siteId: i32): bool {
    let changed = false;
    let wc = this.wordCount;
    let dBase = dstVar * wc;
    let hBase = siteId * wc;
    unsafe {
      for (let w = 0; w < wc; w += 1) {
        let oldV = this.varPts[dBase + w];
        let nextV = oldV | this.sitePts[hBase + w];
        if (nextV != oldV) {
          this.varPts[dBase + w] = nextV;
          changed = true;
        }
      }
    }
    return changed;
  }

  // Runs Andersen inclusion-based fixpoint + nullability + transitive escape propagation.
  solve(): i32 {
    let wc = this.wordCount;
    let iters = 0;
    while (iters < ALIAS_MAX_ITERS) {
      let changed = false;
      iters += 1;

      // Copy constraints: src ⊆ dst
      for (let i = 0; i < this.copyCount; i += 1) {
        unsafe {
          let dst = this.copyDst[i];
          let src = this.copySrc[i];
          if (this.orVarIntoVar(dst, src)) changed = true;
          let oldN = this.varNullState[dst];
          let nextN = aliasNullJoin(oldN, this.varNullState[src]);
          if (nextN != oldN) {
            this.varNullState[dst] = nextN;
            changed = true;
          }
          if (this.varEscaped[dst] != (0 as u8) && this.varEscaped[src] == (0 as u8)) {
            this.varEscaped[src] = 1 as u8;
            changed = true;
          }
        }
      }

      // Store constraints: *dstPtr = srcVal  =>  for o in pts(dstPtr): pts(srcVal) ⊆ pts(o)
      for (let i = 0; i < this.storeCount; i += 1) {
        unsafe {
          let p = this.storePtr[i];
          let valV = this.storeVal[i];
          let pBase = p * wc;
          for (let w = 0; w < wc; w += 1) {
            let bits = this.varPts[pBase + w];
            if (bits == (0 as u64)) continue;
            for (let b = 0; b < 64; b += 1) {
              let site = w * 64 + b;
              if (site >= this.siteCap) break;
              if ((bits & ((1 as u64) << (b as u64))) != (0 as u64)) {
                if (this.orVarIntoSite(site, valV)) changed = true;
                if (this.siteEscaped[site] != (0 as u8) && this.varEscaped[valV] == (0 as u8)) {
                  this.varEscaped[valV] = 1 as u8;
                  changed = true;
                }
              }
            }
          }
        }
      }

      // Load constraints: dstVal = *srcPtr  =>  for o in pts(srcPtr): pts(o) ⊆ pts(dstVal)
      for (let i = 0; i < this.loadCount; i += 1) {
        unsafe {
          let dstV = this.loadDst[i];
          let p = this.loadPtr[i];
          let pBase = p * wc;
          for (let w = 0; w < wc; w += 1) {
            let bits = this.varPts[pBase + w];
            if (bits == (0 as u64)) continue;
            for (let b = 0; b < 64; b += 1) {
              let site = w * 64 + b;
              if (site >= this.siteCap) break;
              if ((bits & ((1 as u64) << (b as u64))) != (0 as u64)) {
                if (this.orSiteIntoVar(dstV, site)) changed = true;
              }
            }
          }
        }
      }

      // Propagate escape flags from escaped variables to all their target allocation sites,
      // and from escaped sites to any nested sites stored inside them.
      for (let v = 0; v < this.varCap; v += 1) {
        unsafe {
          if (this.varEscaped[v] == (0 as u8)) continue;
          let vBase = v * wc;
          for (let w = 0; w < wc; w += 1) {
            let bits = this.varPts[vBase + w];
            if (bits == (0 as u64)) continue;
            for (let b = 0; b < 64; b += 1) {
              let site = w * 64 + b;
              if (site >= this.siteCap) break;
              if ((bits & ((1 as u64) << (b as u64))) != (0 as u64)) {
                if (this.siteEscaped[site] == (0 as u8)) {
                  this.siteEscaped[site] = 1 as u8;
                  changed = true;
                }
              }
            }
          }
        }
      }

      for (let s = 0; s < this.siteCount; s += 1) {
        unsafe {
          if (this.siteEscaped[s] == (0 as u8)) continue;
          let sBase = s * wc;
          for (let w = 0; w < wc; w += 1) {
            let bits = this.sitePts[sBase + w];
            if (bits == (0 as u64)) continue;
            for (let b = 0; b < 64; b += 1) {
              let target = w * 64 + b;
              if (target >= this.siteCap) break;
              if ((bits & ((1 as u64) << (b as u64))) != (0 as u64)) {
                if (this.siteEscaped[target] == (0 as u8)) {
                  this.siteEscaped[target] = 1 as u8;
                  changed = true;
                }
              }
            }
          }
        }
      }

      if (!changed) break;
    }
    return iters;
  }

  pointsToCount(ptrVar: i32): i32 {
    if (ptrVar < 0 || ptrVar >= this.varCap) return 0;
    let cnt = 0;
    let wc = this.wordCount;
    let base = ptrVar * wc;
    unsafe {
      for (let w = 0; w < wc; w += 1) {
        let bits = this.varPts[base + w];
        while (bits != (0 as u64)) {
          bits = bits & (bits - (1 as u64));
          cnt += 1;
        }
      }
    }
    return cnt;
  }

  singletonSite(ptrVar: i32): i32 {
    if (ptrVar < 0 || ptrVar >= this.varCap) return -1;
    let found = -1;
    let wc = this.wordCount;
    let base = ptrVar * wc;
    unsafe {
      for (let w = 0; w < wc; w += 1) {
        let bits = this.varPts[base + w];
        if (bits == (0 as u64)) continue;
        for (let b = 0; b < 64; b += 1) {
          if ((bits & ((1 as u64) << (b as u64))) != (0 as u64)) {
            if (found >= 0) return -1;
            found = w * 64 + b;
          }
        }
      }
    }
    return found;
  }

  mayPointToSite(ptrVar: i32, siteId: i32): bool {
    if (ptrVar < 0 || ptrVar >= this.varCap || siteId < 0 || siteId >= this.siteCap) return false;
    let w = siteId / 64;
    let b = siteId & 63;
    unsafe {
      return (this.varPts[ptrVar * this.wordCount + w] & ((1 as u64) << (b as u64))) != (0 as u64);
    }
  }

  ptsWord(ptrVar: i32, wordIdx: i32): u64 {
    if (ptrVar < 0 || ptrVar >= this.varCap || wordIdx < 0 || wordIdx >= this.wordCount) return 0 as u64;
    unsafe { return this.varPts[ptrVar * this.wordCount + wordIdx]; }
  }

  // Exact three-valued alias query: ALIAS_NO, ALIAS_MAY, or ALIAS_MUST.
  queryAlias(v1: i32, v2: i32): i32 {
    if (v1 < 0 || v1 >= this.varCap || v2 < 0 || v2 >= this.varCap) return ALIAS_NO;
    if (v1 == v2) return ALIAS_MUST;
    if (this.defEqFind(v1) == this.defEqFind(v2)) return ALIAS_MUST;

    let wc = this.wordCount;
    let b1 = v1 * wc;
    let b2 = v2 * wc;
    let overlaps = false;
    unsafe {
      for (let w = 0; w < wc; w += 1) {
        if ((this.varPts[b1 + w] & this.varPts[b2 + w]) != (0 as u64)) {
          overlaps = true;
          break;
        }
      }
    }
    if (!overlaps) {
      return ALIAS_NO;
    }

    // Must-alias if both are guaranteed non-null and share the exact same singleton non-summary site.
    let s1 = this.singletonSite(v1);
    let s2 = this.singletonSite(v2);
    if (s1 >= 0 && s1 == s2) {
      unsafe {
        let notNull1 = this.varNullState[v1] == NULL_NONNULL;
        let notNull2 = this.varNullState[v2] == NULL_NONNULL;
        if (notNull1 && notNull2 && this.siteSummary[s1] == (0 as u8)) {
          return ALIAS_MUST;
        }
      }
    }
    return ALIAS_MAY;
  }

  mayAlias(v1: i32, v2: i32): bool {
    return this.queryAlias(v1, v2) != ALIAS_NO;
  }

  mustAlias(v1: i32, v2: i32): bool {
    return this.queryAlias(v1, v2) == ALIAS_MUST;
  }

  noAlias(v1: i32, v2: i32): bool {
    return this.queryAlias(v1, v2) == ALIAS_NO;
  }
}
