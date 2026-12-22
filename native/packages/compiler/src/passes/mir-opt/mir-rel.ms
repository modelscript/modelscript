// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 7.1: First-Class `REG_REL` Compiled Relational / DL / Standoff Engine.
// Zero generics; Stage-0 compatible; zero external dependencies; no Class* pointer arrays.
// Provides:
//   - WcojTrie + wcojBinaryJoin + wcojTriangleJoin (Leapfrog Triejoin)
//   - RelProgram: stratified semi-naive Datalog + lattice fixpoint + HornCert / verifyHornCert
//   - RelEGraph: Egglog-style Union-Find congruence closure with e-node rebuild
//   - ElppTBox + TaxonomyTable: polynomial EL++ CR1-CR6 classification & O(1) bitset taxonomy
//   - StandoffIndex: span<DocId> interval index with overlap/containedIn/contains/meets queries
//   - RelDredEngine: 3-phase Delete-and-Rederive (DRed) incremental maintenance engine
//   - 5 compiled MIR REG_REL kernel lowerers (WASM-MIR & C23-MIR parity):
//       * mirLowerTaxonomySubsumes
//       * mirLowerRelWcojJoin2
//       * mirLowerRelTriangleWcoj
//       * mirLowerStandoffOverlap
//       * mirLowerRelShortestPathFixpoint
import { alloc } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { computeFuncCanonicalHash, MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  AS_STACK,
  CAST_ZEXT,
  CC_DEFAULT,
  EFF_MEM_READ,
  EFF_MEM_WRITE,
  LINK_EXPORT,
  MIR_CC_EQ,
  MIR_CC_SGE,
  MIR_CC_SGT,
  MIR_CC_SLE,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_CAST,
  MIR_OP_CONST_INT,
  MIR_OP_FIELD_ADDR,
  MIR_OP_INDEX_ADDR,
  MIR_OP_ICMP,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_STR_ADDR,
  REG_PAR_FOR,
  REG_REL,
  TY_MIR_BOOL,
  TY_MIR_I32,
  TY_MIR_PTR_U8,
  TY_MIR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../../ir/mir-types";
import { CERT_HORN } from "../../verify/cert";

// ─── Constants ───────────────────────────────────────────────────────────────

export const LATTICE_NONE: i32 = 0;
export const LATTICE_MIN: i32 = 1;
export const LATTICE_MAX: i32 = 2;
export const LATTICE_SUM: i32 = 3;
export const LATTICE_BITOR: i32 = 4;

export const COMB_LEFT: i32 = 0;
export const COMB_RIGHT: i32 = 1;
export const COMB_ADD: i32 = 2;
export const COMB_MIN: i32 = 3;
export const COMB_MAX: i32 = 4;
export const COMB_BITOR: i32 = 5;

export const REL_RULE_PROJ: i32 = 0;
export const REL_RULE_JOIN2: i32 = 1;
export const REL_RULE_NEG: i32 = 2;
export const REL_RULE_TRIANGLE: i32 = 3;

export const CLASS_BOT: i32 = 0;
export const CLASS_TOP: i32 = 1;

export const DRED_ABSENT: i32 = 0;
export const DRED_ASSERTED: i32 = 1;
export const DRED_DERIVED: i32 = 2;
export const DRED_OVER_DELETED: i32 = 3;

export const REL_INF: i32 = 1000000000;

// ─── Low-level SoA Buffer Helpers ────────────────────────────────────────────

function relAllocI32(n: i32, initVal: i32): i32* {
  let sz = n if n > 0 else 1;
  unsafe { let p = alloc((sz as usize) * 4) as i32*;
  for (let i = 0; i < sz; i += 1) p[i] = initVal;
  return p; }
}

function relGrowI32(old: i32*, count: i32, newCap: i32, initVal: i32): i32* {
  unsafe { let p = alloc((newCap as usize) * 4) as i32*;
  for (let i = 0; i < count; i += 1) p[i] = old[i];
  for (let i = count; i < newCap; i += 1) p[i] = initVal;
  return p; }
}

function relAllocU8(n: i32, initVal: i32): u8* {
  let sz = n if n > 0 else 1;
  unsafe { let p = alloc(sz as usize) as u8*;
  for (let i = 0; i < sz; i += 1) p[i] = initVal as u8;
  return p; }
}

function relGrowU8(old: u8*, count: i32, newCap: i32, initVal: i32): u8* {
  unsafe { let p = alloc(newCap as usize) as u8*;
  for (let i = 0; i < count; i += 1) p[i] = old[i];
  for (let i = count; i < newCap; i += 1) p[i] = initVal as u8;
  return p; }
}

function relNextPow2(v: i32): i32 {
  let p = 64;
  while (p < v && p < 4194304) p = p * 2;
  return p;
}

function relHash4(a: i32, b: i32, c: i32, d: i32): i32 {
  let h = (a * 73856093) ^ (b * 19349663) ^ (c * 83492791) ^ (d * 297121507);
  return h & 0x7fffffff;
}

function relHash3(a: i32, b: i32, c: i32): i32 {
  let h = (a * 73856093) ^ (b * 19349663) ^ (c * 83492791);
  return h & 0x7fffffff;
}

function latticeMerge(kind: i32, oldVal: i32, newVal: i32): i32 {
  if (kind == LATTICE_MIN) return newVal if newVal < oldVal else oldVal;
  if (kind == LATTICE_MAX) return newVal if newVal > oldVal else oldVal;
  if (kind == LATTICE_SUM) return oldVal + newVal;
  if (kind == LATTICE_BITOR) return oldVal | newVal;
  return oldVal;
}

function latticeChanged(kind: i32, oldVal: i32, merged: i32): bool {
  if (kind == LATTICE_NONE) return false;
  return merged != oldVal;
}

function combineVal(combOp: i32, v1: i32, v2: i32): i32 {
  if (combOp == COMB_RIGHT) return v2;
  if (combOp == COMB_ADD) return v1 + v2;
  if (combOp == COMB_MIN) return v1 if v1 < v2 else v2;
  if (combOp == COMB_MAX) return v1 if v1 > v2 else v2;
  if (combOp == COMB_BITOR) return v1 | v2;
  return v1;
}

function relColVal(k0: i32, k1: i32, k2: i32, col: i32): i32 {
  if (col == 1) return k1;
  if (col == 2) return k2;
  return k0;
}

function relProjSrc(
  src: i32,
  b1k0: i32, b1k1: i32, b1k2: i32,
  b2k0: i32, b2k1: i32, b2k2: i32
): i32 {
  if (src == 1) return b1k0;
  if (src == 2) return b1k1;
  if (src == 3) return b1k2;
  if (src == 4) return b2k0;
  if (src == 5) return b2k1;
  if (src == 6) return b2k2;
  return 0;
}

// ─── 1. WcojTrie & Leapfrog Triejoin ─────────────────────────────────────────

export class WcojTrie {
  arity: i32;
  latticeKind: i32;
  count: i32;
  cap: i32;
  sorted: i32;
  k0: i32*;
  k1: i32*;
  k2: i32*;
  val: i32*;

  constructor(arity: i32, latticeKind: i32, initCap: i32) {
    let a = 1 if arity < 1 else (3 if arity > 3 else arity);
    let c = initCap if initCap > 16 else 64;
    this.arity = a;
    this.latticeKind = latticeKind;
    this.count = 0;
    this.cap = c;
    this.sorted = 1;
    this.k0 = relAllocI32(c, 0);
    this.k1 = relAllocI32(c, 0);
    this.k2 = relAllocI32(c, 0);
    this.val = relAllocI32(c, 0);
  }

  private ensureCap(need: i32): void {
    if (need <= this.cap) return;
    let nc = this.cap * 2;
    while (nc < need) nc = nc * 2;
    this.k0 = relGrowI32(this.k0, this.count, nc, 0);
    this.k1 = relGrowI32(this.k1, this.count, nc, 0);
    this.k2 = relGrowI32(this.k2, this.count, nc, 0);
    this.val = relGrowI32(this.val, this.count, nc, 0);
    this.cap = nc;
  }

  addTuple(c0: i32, c1: i32, c2: i32, v: i32): i32 {
    let idx = this.count;
    this.ensureCap(idx + 1);
    unsafe { this.k0[idx] = c0; }
    unsafe { this.k1[idx] = c1 if this.arity >= 2 else 0; }
    unsafe { this.k2[idx] = c2 if this.arity >= 3 else 0; }
    unsafe { this.val[idx] = v; }
    this.count = idx + 1;
    this.sorted = 0;
    return idx;
  }

  private cmpIdx(i: i32, j: i32): i32 {
    unsafe { let a0 = this.k0[i]; let b0 = this.k0[j];
    if (a0 != b0) return -1 if a0 < b0 else 1; }
    if (this.arity >= 2) {
      unsafe { let a1 = this.k1[i]; let b1 = this.k1[j];
      if (a1 != b1) return -1 if a1 < b1 else 1; }
    }
    if (this.arity >= 3) {
      unsafe { let a2 = this.k2[i]; let b2 = this.k2[j];
      if (a2 != b2) return -1 if a2 < b2 else 1; }
    }
    return 0;
  }

  private cmpKey(i: i32, p0: i32, p1: i32, p2: i32): i32 {
    unsafe { let a0 = this.k0[i];
    if (a0 != p0) return -1 if a0 < p0 else 1; }
    if (this.arity >= 2) {
      unsafe { let a1 = this.k1[i];
      if (a1 != p1) return -1 if a1 < p1 else 1; }
    }
    if (this.arity >= 3) {
      unsafe { let a2 = this.k2[i];
      if (a2 != p2) return -1 if a2 < p2 else 1; }
    }
    return 0;
  }

  private swapIdx(i: i32, j: i32): void {
    if (i == j) return;
    unsafe { let t0 = this.k0[i]; this.k0[i] = this.k0[j]; this.k0[j] = t0; }
    unsafe { let t1 = this.k1[i]; this.k1[i] = this.k1[j]; this.k1[j] = t1; }
    unsafe { let t2 = this.k2[i]; this.k2[i] = this.k2[j]; this.k2[j] = t2; }
    unsafe { let tv = this.val[i]; this.val[i] = this.val[j]; this.val[j] = tv; }
  }

  private qsort(lo: i32, hi: i32): void {
    if (lo >= hi) return;
    let mid = lo + ((hi - lo) >> 1);
    this.swapIdx(mid, hi);
    let i = lo;
    for (let j = lo; j < hi; j += 1) {
      if (this.cmpIdx(j, hi) <= 0) {
        this.swapIdx(i, j);
        i += 1;
      }
    }
    this.swapIdx(i, hi);
    if (i - 1 > lo) this.qsort(lo, i - 1);
    if (i + 1 < hi) this.qsort(i + 1, hi);
  }

  sortAndDedup(): void {
    if (this.sorted != 0) return;
    if (this.count <= 1) {
      this.sorted = 1;
      return;
    }
    this.qsort(0, this.count - 1);
    let out = 0;
    for (let i = 0; i < this.count; i += 1) {
      if (out > 0 && this.cmpIdx(i, out - 1) == 0) {
        unsafe { this.val[out - 1] = latticeMerge(this.latticeKind, this.val[out - 1], this.val[i]); }
      } else {
        if (out != i) {
          unsafe { this.k0[out] = this.k0[i]; }
          unsafe { this.k1[out] = this.k1[i]; }
          unsafe { this.k2[out] = this.k2[i]; }
          unsafe { this.val[out] = this.val[i]; }
        }
        out += 1;
      }
    }
    this.count = out;
    this.sorted = 1;
  }

  seekCol(lo: i32, hi: i32, col: i32, key: i32): i32 {
    let l = lo;
    let h = hi;
    let arr = this.k0;
    if (col == 1) arr = this.k1;
    else if (col == 2) arr = this.k2;
    while (l < h) {
      let m = l + ((h - l) >> 1);
      unsafe { if (arr[m] < key) l = m + 1;
      else h = m; }
    }
    return l;
  }

  upperBoundCol(lo: i32, hi: i32, col: i32, key: i32): i32 {
    let l = lo;
    let h = hi;
    let arr = this.k0;
    if (col == 1) arr = this.k1;
    else if (col == 2) arr = this.k2;
    while (l < h) {
      let m = l + ((h - l) >> 1);
      unsafe { if (arr[m] <= key) l = m + 1;
      else h = m; }
    }
    return l;
  }

  lookupVal(c0: i32, c1: i32, c2: i32, foundOut: i32*): i32 {
    this.sortAndDedup();
    let p1 = c1 if this.arity >= 2 else 0;
    let p2 = c2 if this.arity >= 3 else 0;
    let l = 0;
    let h = this.count;
    while (l < h) {
      let m = l + ((h - l) >> 1);
      let c = this.cmpKey(m, c0, p1, p2);
      if (c == 0) {
        unsafe { foundOut[0] = 1; }
        unsafe { return this.val[m]; }
      }
      if (c < 0) l = m + 1;
      else h = m;
    }
    unsafe { foundOut[0] = 0; }
    return 0;
  }

  contains(c0: i32, c1: i32, c2: i32): bool {
    unsafe { let found = alloc(4) as i32*;
    found[0] = 0;
    let _v = this.lookupVal(c0, c1, c2, found);
    return found[0] != 0; }
  }
}

export function wcojBinaryJoin(a: WcojTrie, b: WcojTrie, out: WcojTrie, combOp: i32): i32 {
  a.sortAndDedup();
  b.sortAndDedup();
  if (a.count == 0 || b.count == 0) return 0;
  let ia = 0;
  let ib = 0;
  let emitted = 0;
  while (ia < a.count && ib < b.count) {
    unsafe { let ka = a.k0[ia];
    let kb = b.k0[ib];
    if (ka < kb) {
      ia = a.seekCol(ia + 1, a.count, 0, kb);
    } else if (kb < ka) {
      ib = b.seekCol(ib + 1, b.count, 0, ka);
    } else {
      let endA = a.upperBoundCol(ia, a.count, 0, ka);
      let endB = b.upperBoundCol(ib, b.count, 0, kb);
      for (let pa = ia; pa < endA; pa += 1) {
        let a1 = a.k1[pa];
        let av = a.val[pa];
        for (let pb = ib; pb < endB; pb += 1) {
          let b1 = b.k1[pb];
          let bv = b.val[pb];
          out.addTuple(ka, a1, b1, combineVal(combOp, av, bv));
          emitted += 1;
        }
      }
      ia = endA;
      ib = endB;
    } }
  }
  out.sortAndDedup();
  return emitted;
}

// 3-way Worst-Case Optimal Leapfrog Triejoin solving R(x,y) /\ S(y,z) /\ T(x,z).
export function wcojTriangleJoin(r: WcojTrie, s: WcojTrie, t: WcojTrie, out: WcojTrie?): i32 {
  r.sortAndDedup();
  s.sortAndDedup();
  t.sortAndDedup();
  if (r.count == 0 || s.count == 0 || t.count == 0) return 0;

  let tris = 0;
  let ir = 0;
  let it = 0;
  while (ir < r.count && it < t.count) {
    unsafe { let xr = r.k0[ir];
    let xt = t.k0[it];
    if (xr < xt) {
      ir = r.seekCol(ir + 1, r.count, 0, xt);
    } else if (xt < xr) {
      it = t.seekCol(it + 1, t.count, 0, xr);
    } else {
      let x = xr;
      let rEnd = r.upperBoundCol(ir, r.count, 0, x);
      let tEnd = t.upperBoundCol(it, t.count, 0, x);

      // Intersect y across r[ir..rEnd].k1 and s[0..s.count].k0
      let py = ir;
      let idxS = 0;
      while (py < rEnd && idxS < s.count) {
        let yr = r.k1[py];
        let ys = s.k0[idxS];
        if (yr < ys) {
          py = r.seekCol(py + 1, rEnd, 1, ys);
        } else if (ys < yr) {
          idxS = s.seekCol(idxS + 1, s.count, 0, yr);
        } else {
          let y = yr;
          let pyEnd = r.upperBoundCol(py, rEnd, 1, y);
          let sEnd = s.upperBoundCol(idxS, s.count, 0, y);

          // Intersect z across s[idxS..sEnd].k1 and t[it..tEnd].k1
          let pzS = idxS;
          let pzT = it;
          while (pzS < sEnd && pzT < tEnd) {
            let zs = s.k1[pzS];
            let zt = t.k1[pzT];
            if (zs < zt) {
              pzS = s.seekCol(pzS + 1, sEnd, 1, zt);
            } else if (zt < zs) {
              pzT = t.seekCol(pzT + 1, tEnd, 1, zs);
            } else {
              let z = zs;
              if (out != null) {
                let o = out;
                o.addTuple(x, y, z, 0);
              }
              tris += 1;
              pzS = s.upperBoundCol(pzS, sEnd, 1, z);
              pzT = t.upperBoundCol(pzT, tEnd, 1, z);
            }
          }
          py = pyEnd;
          idxS = sEnd;
        }
      }
      ir = rEnd;
      it = tEnd;
    } }
  }
  if (out != null) {
    let o = out;
    o.sortAndDedup();
  }
  return tris;
}

// ─── 2. RelProgram (Stratified Semi-Naive + Lattice + Horn Certificates) ─────

export class HornCert {
  valid: i32;
  targetFactId: i32;
  stepCount: i32;
  stepCap: i32;
  stepFactId: i32*;
  stepRel: i32*;
  stepK0: i32*;
  stepK1: i32*;
  stepK2: i32*;
  stepVal: i32*;
  stepIsEdb: i32*;
  stepRuleId: i32*;
  stepP1Idx: i32*;
  stepP2Idx: i32*;

  constructor(initCap: i32) {
    let c = initCap if initCap > 8 else 32;
    this.valid = 0;
    this.targetFactId = -1;
    this.stepCount = 0;
    this.stepCap = c;
    this.stepFactId = relAllocI32(c, -1);
    this.stepRel = relAllocI32(c, -1);
    this.stepK0 = relAllocI32(c, 0);
    this.stepK1 = relAllocI32(c, 0);
    this.stepK2 = relAllocI32(c, 0);
    this.stepVal = relAllocI32(c, 0);
    this.stepIsEdb = relAllocI32(c, 0);
    this.stepRuleId = relAllocI32(c, -1);
    this.stepP1Idx = relAllocI32(c, -1);
    this.stepP2Idx = relAllocI32(c, -1);
  }

  private ensureCap(need: i32): void {
    if (need <= this.stepCap) return;
    let nc = this.stepCap * 2;
    while (nc < need) nc = nc * 2;
    this.stepFactId = relGrowI32(this.stepFactId, this.stepCount, nc, -1);
    this.stepRel = relGrowI32(this.stepRel, this.stepCount, nc, -1);
    this.stepK0 = relGrowI32(this.stepK0, this.stepCount, nc, 0);
    this.stepK1 = relGrowI32(this.stepK1, this.stepCount, nc, 0);
    this.stepK2 = relGrowI32(this.stepK2, this.stepCount, nc, 0);
    this.stepVal = relGrowI32(this.stepVal, this.stepCount, nc, 0);
    this.stepIsEdb = relGrowI32(this.stepIsEdb, this.stepCount, nc, 0);
    this.stepRuleId = relGrowI32(this.stepRuleId, this.stepCount, nc, -1);
    this.stepP1Idx = relGrowI32(this.stepP1Idx, this.stepCount, nc, -1);
    this.stepP2Idx = relGrowI32(this.stepP2Idx, this.stepCount, nc, -1);
    this.stepCap = nc;
  }

  pushStep(
    factId: i32, rel: i32, k0: i32, k1: i32, k2: i32, val: i32,
    isEdb: i32, ruleId: i32, p1Idx: i32, p2Idx: i32
  ): i32 {
    let idx = this.stepCount;
    this.ensureCap(idx + 1);
    unsafe { this.stepFactId[idx] = factId; }
    unsafe { this.stepRel[idx] = rel; }
    unsafe { this.stepK0[idx] = k0; }
    unsafe { this.stepK1[idx] = k1; }
    unsafe { this.stepK2[idx] = k2; }
    unsafe { this.stepVal[idx] = val; }
    unsafe { this.stepIsEdb[idx] = isEdb; }
    unsafe { this.stepRuleId[idx] = ruleId; }
    unsafe { this.stepP1Idx[idx] = p1Idx; }
    unsafe { this.stepP2Idx[idx] = p2Idx; }
    this.stepCount = idx + 1;
    return idx;
  }
}

export class RelProgram {
  relCount: i32;
  relCap: i32;
  relArity: i32*;
  relLattice: i32*;

  factCount: i32;
  factCap: i32;
  factRel: i32*;
  factK0: i32*;
  factK1: i32*;
  factK2: i32*;
  factVal: i32*;
  factGenIter: i32*;
  factAsserted: i32*;
  factProvRule: i32*;
  factProvP1: i32*;
  factProvP2: i32*;
  factProvMask: i32*;

  hashCap: i32;
  hashBuckets: i32*; // 0 = empty, >0 = factId + 1

  ruleCount: i32;
  ruleCap: i32;
  ruleKind: i32*;
  ruleStratum: i32*;
  ruleHead: i32*;
  ruleB1: i32*;
  ruleB2: i32*;
  ruleB3: i32*;
  ruleJ1: i32*;
  ruleJ2: i32*;
  ruleH0Src: i32*;
  ruleH1Src: i32*;
  ruleH2Src: i32*;
  ruleCombOp: i32*;

  maxStratum: i32;
  curIter: i32;

  constructor() {
    let rc = 32;
    this.relCount = 0;
    this.relCap = rc;
    this.relArity = relAllocI32(rc, 0);
    this.relLattice = relAllocI32(rc, LATTICE_NONE);

    let fc = 256;
    this.factCount = 0;
    this.factCap = fc;
    this.factRel = relAllocI32(fc, -1);
    this.factK0 = relAllocI32(fc, 0);
    this.factK1 = relAllocI32(fc, 0);
    this.factK2 = relAllocI32(fc, 0);
    this.factVal = relAllocI32(fc, 0);
    this.factGenIter = relAllocI32(fc, 0);
    this.factAsserted = relAllocI32(fc, 0);
    this.factProvRule = relAllocI32(fc, -1);
    this.factProvP1 = relAllocI32(fc, -1);
    this.factProvP2 = relAllocI32(fc, -1);
    this.factProvMask = relAllocI32(fc, 0);

    let hc = relNextPow2(fc * 2);
    this.hashCap = hc;
    this.hashBuckets = relAllocI32(hc, 0);

    let ruc = 64;
    this.ruleCount = 0;
    this.ruleCap = ruc;
    this.ruleKind = relAllocI32(ruc, 0);
    this.ruleStratum = relAllocI32(ruc, 0);
    this.ruleHead = relAllocI32(ruc, -1);
    this.ruleB1 = relAllocI32(ruc, -1);
    this.ruleB2 = relAllocI32(ruc, -1);
    this.ruleB3 = relAllocI32(ruc, -1);
    this.ruleJ1 = relAllocI32(ruc, 0);
    this.ruleJ2 = relAllocI32(ruc, 0);
    this.ruleH0Src = relAllocI32(ruc, 0);
    this.ruleH1Src = relAllocI32(ruc, 0);
    this.ruleH2Src = relAllocI32(ruc, 0);
    this.ruleCombOp = relAllocI32(ruc, COMB_LEFT);

    this.maxStratum = 0;
    this.curIter = 0;
  }

  addRelation(arity: i32, latticeKind: i32): i32 {
    let id = this.relCount;
    if (id + 1 > this.relCap) {
      let nc = this.relCap * 2;
      this.relArity = relGrowI32(this.relArity, this.relCount, nc, 0);
      this.relLattice = relGrowI32(this.relLattice, this.relCount, nc, LATTICE_NONE);
      this.relCap = nc;
    }
    unsafe { this.relArity[id] = 1 if arity < 1 else (3 if arity > 3 else arity); }
    unsafe { this.relLattice[id] = latticeKind; }
    this.relCount = id + 1;
    return id;
  }

  private rehashFacts(newCap: i32): void {
    let nb = relAllocI32(newCap, 0);
    let mask = newCap - 1;
    for (let i = 0; i < this.factCount; i += 1) {
      unsafe { let h = relHash4(this.factRel[i], this.factK0[i], this.factK1[i], this.factK2[i]) & mask;
      while (nb[h] != 0) h = (h + 1) & mask;
      nb[h] = i + 1; }
    }
    this.hashBuckets = nb;
    this.hashCap = newCap;
  }

  private ensureFactCap(need: i32): void {
    if (need <= this.factCap) return;
    let nc = this.factCap * 2;
    while (nc < need) nc = nc * 2;
    this.factRel = relGrowI32(this.factRel, this.factCount, nc, -1);
    this.factK0 = relGrowI32(this.factK0, this.factCount, nc, 0);
    this.factK1 = relGrowI32(this.factK1, this.factCount, nc, 0);
    this.factK2 = relGrowI32(this.factK2, this.factCount, nc, 0);
    this.factVal = relGrowI32(this.factVal, this.factCount, nc, 0);
    this.factGenIter = relGrowI32(this.factGenIter, this.factCount, nc, 0);
    this.factAsserted = relGrowI32(this.factAsserted, this.factCount, nc, 0);
    this.factProvRule = relGrowI32(this.factProvRule, this.factCount, nc, -1);
    this.factProvP1 = relGrowI32(this.factProvP1, this.factCount, nc, -1);
    this.factProvP2 = relGrowI32(this.factProvP2, this.factCount, nc, -1);
    this.factProvMask = relGrowI32(this.factProvMask, this.factCount, nc, 0);
    this.factCap = nc;
  }

  findFact(relId: i32, k0: i32, k1: i32, k2: i32): i32 {
    if (relId < 0 || relId >= this.relCount) return -1;
    unsafe { let ar = this.relArity[relId];
    let p1 = k1 if ar >= 2 else 0;
    let p2 = k2 if ar >= 3 else 0;
    let mask = this.hashCap - 1;
    let h = relHash4(relId, k0, p1, p2) & mask;
    while (true) {
      let slot = this.hashBuckets[h];
      if (slot == 0) return -1;
      let fid = slot - 1;
      if (
        this.factRel[fid] == relId &&
        this.factK0[fid] == k0 &&
        this.factK1[fid] == p1 &&
        this.factK2[fid] == p2
      ) {
        return fid;
      }
      h = (h + 1) & mask;
    } }
  }

  getFactVal(fid: i32): i32 {
    if (fid < 0 || fid >= this.factCount) return 0;
    unsafe { return this.factVal[fid]; }
  }

  countRelFacts(relId: i32): i32 {
    let n = 0;
    for (let i = 0; i < this.factCount; i += 1) {
      unsafe { if (this.factRel[i] == relId) n += 1; }
    }
    return n;
  }

  private upsertFact(
    relId: i32, k0: i32, k1: i32, k2: i32, val: i32,
    isAsserted: i32, provRule: i32, provP1: i32, provP2: i32, provMask: i32,
    iterStamp: i32, changedOut: i32*
  ): i32 {
    unsafe { let ar = this.relArity[relId];
    let p1 = k1 if ar >= 2 else 0;
    let p2 = k2 if ar >= 3 else 0;
    let lat = this.relLattice[relId];
    let existing = this.findFact(relId, k0, p1, p2);
    if (existing >= 0) {
      let oldVal = this.factVal[existing];
      let merged = latticeMerge(lat, oldVal, val);
      this.factProvMask[existing] = this.factProvMask[existing] | provMask;
      if (isAsserted != 0) this.factAsserted[existing] = 1;
      if (latticeChanged(lat, oldVal, merged)) {
        this.factVal[existing] = merged;
        this.factGenIter[existing] = iterStamp;
        if (isAsserted == 0) {
          this.factProvRule[existing] = provRule;
          this.factProvP1[existing] = provP1;
          this.factProvP2[existing] = provP2;
        }
        changedOut[0] = 1;
      } else {
        changedOut[0] = 0;
      }
      return existing;
    }
    if ((this.factCount + 1) * 2 >= this.hashCap) {
      this.rehashFacts(this.hashCap * 2);
    }
    let fid = this.factCount;
    this.ensureFactCap(fid + 1);
    this.factRel[fid] = relId;
    this.factK0[fid] = k0;
    this.factK1[fid] = p1;
    this.factK2[fid] = p2;
    this.factVal[fid] = val;
    this.factGenIter[fid] = iterStamp;
    this.factAsserted[fid] = isAsserted;
    this.factProvRule[fid] = provRule;
    this.factProvP1[fid] = provP1;
    this.factProvP2[fid] = provP2;
    this.factProvMask[fid] = provMask;
    this.factCount = fid + 1;

    let mask = this.hashCap - 1;
    let h = relHash4(relId, k0, p1, p2) & mask;
    while (this.hashBuckets[h] != 0) h = (h + 1) & mask;
    this.hashBuckets[h] = fid + 1;
    changedOut[0] = 1;
    return fid; }
  }

  addFact(relId: i32, k0: i32, k1: i32, k2: i32, val: i32, provMask: i32): i32 {
    if (relId < 0 || relId >= this.relCount) return -1;
    unsafe { let ch = alloc(4) as i32*;
    return this.upsertFact(relId, k0, k1, k2, val, 1, -1, -1, -1, provMask, 0, ch); }
  }

  private pushRule(
    kind: i32, stratum: i32, headRel: i32, b1: i32, b2: i32, b3: i32,
    j1: i32, j2: i32, h0: i32, h1: i32, h2: i32, combOp: i32
  ): i32 {
    let id = this.ruleCount;
    if (id + 1 > this.ruleCap) {
      let nc = this.ruleCap * 2;
      this.ruleKind = relGrowI32(this.ruleKind, this.ruleCount, nc, 0);
      this.ruleStratum = relGrowI32(this.ruleStratum, this.ruleCount, nc, 0);
      this.ruleHead = relGrowI32(this.ruleHead, this.ruleCount, nc, -1);
      this.ruleB1 = relGrowI32(this.ruleB1, this.ruleCount, nc, -1);
      this.ruleB2 = relGrowI32(this.ruleB2, this.ruleCount, nc, -1);
      this.ruleB3 = relGrowI32(this.ruleB3, this.ruleCount, nc, -1);
      this.ruleJ1 = relGrowI32(this.ruleJ1, this.ruleCount, nc, 0);
      this.ruleJ2 = relGrowI32(this.ruleJ2, this.ruleCount, nc, 0);
      this.ruleH0Src = relGrowI32(this.ruleH0Src, this.ruleCount, nc, 0);
      this.ruleH1Src = relGrowI32(this.ruleH1Src, this.ruleCount, nc, 0);
      this.ruleH2Src = relGrowI32(this.ruleH2Src, this.ruleCount, nc, 0);
      this.ruleCombOp = relGrowI32(this.ruleCombOp, this.ruleCount, nc, COMB_LEFT);
      this.ruleCap = nc;
    }
    let s = stratum if stratum >= 0 else 0;
    unsafe { this.ruleKind[id] = kind; }
    unsafe { this.ruleStratum[id] = s; }
    unsafe { this.ruleHead[id] = headRel; }
    unsafe { this.ruleB1[id] = b1; }
    unsafe { this.ruleB2[id] = b2; }
    unsafe { this.ruleB3[id] = b3; }
    unsafe { this.ruleJ1[id] = j1; }
    unsafe { this.ruleJ2[id] = j2; }
    unsafe { this.ruleH0Src[id] = h0; }
    unsafe { this.ruleH1Src[id] = h1; }
    unsafe { this.ruleH2Src[id] = h2; }
    unsafe { this.ruleCombOp[id] = combOp; }
    this.ruleCount = id + 1;
    if (s > this.maxStratum) this.maxStratum = s;
    return id;
  }

  addProjRule(stratum: i32, headRel: i32, bodyRel: i32, h0Src: i32, h1Src: i32, h2Src: i32): i32 {
    return this.pushRule(REL_RULE_PROJ, stratum, headRel, bodyRel, -1, -1, 0, 0, h0Src, h1Src, h2Src, COMB_LEFT);
  }

  addJoinRule(
    stratum: i32, headRel: i32, b1Rel: i32, b2Rel: i32,
    b1JoinCol: i32, b2JoinCol: i32,
    h0Src: i32, h1Src: i32, h2Src: i32, combOp: i32
  ): i32 {
    return this.pushRule(REL_RULE_JOIN2, stratum, headRel, b1Rel, b2Rel, -1, b1JoinCol, b2JoinCol, h0Src, h1Src, h2Src, combOp);
  }

  addNegRule(
    stratum: i32, headRel: i32, posRel: i32, negRel: i32,
    posCol: i32, negCol: i32,
    h0Src: i32, h1Src: i32, h2Src: i32
  ): i32 {
    return this.pushRule(REL_RULE_NEG, stratum, headRel, posRel, negRel, -1, posCol, negCol, h0Src, h1Src, h2Src, COMB_LEFT);
  }

  addTriangleRule(stratum: i32, headRel: i32, rRel: i32, sRel: i32, tRel: i32): i32 {
    return this.pushRule(REL_RULE_TRIANGLE, stratum, headRel, rRel, sRel, tRel, 0, 0, 0, 0, 0, COMB_LEFT);
  }

  // Returns false if there is a negative cycle or a negation edge within the same/lower stratum.
  validateStratification(): bool {
    let n = this.relCount;
    if (n <= 0) return true;
    // Direct dependency matrix: 0 = none, 1 = positive, 2 = negative
    let mat = relAllocI32(n * n, 0);
    for (let ri = 0; ri < this.ruleCount; ri += 1) {
      unsafe { let head = this.ruleHead[ri];
      let rs = this.ruleStratum[ri];
      let rk = this.ruleKind[ri];
      let b1 = this.ruleB1[ri];
      let b2 = this.ruleB2[ri];
      let b3 = this.ruleB3[ri];
      if (head < 0 || head >= n) return false;
      if (b1 >= 0 && b1 < n) {
        if (mat[b1 * n + head] == 0) mat[b1 * n + head] = 1;
      }
      if (rk == REL_RULE_NEG && b2 >= 0 && b2 < n) {
        mat[b2 * n + head] = 2;
        // Ensure no rule defining b2 sits at stratum >= rs
        for (let rj = 0; rj < this.ruleCount; rj += 1) {
          if (this.ruleHead[rj] == b2 && this.ruleStratum[rj] >= rs) return false;
        }
      } else if (b2 >= 0 && b2 < n) {
        if (mat[b2 * n + head] == 0) mat[b2 * n + head] = 1;
      }
      if (b3 >= 0 && b3 < n) {
        if (mat[b3 * n + head] == 0) mat[b3 * n + head] = 1;
      } }
    }
    // Floyd-Warshall tracking whether a path contains a negative edge (value 2)
    for (let k = 0; k < n; k += 1) {
      for (let i = 0; i < n; i += 1) {
        unsafe { let aik = mat[i * n + k];
        if (aik == 0) continue;
        for (let j = 0; j < n; j += 1) {
          let akj = mat[k * n + j];
          if (akj == 0) continue;
          let nv = 2 if (aik == 2 || akj == 2) else 1;
          if (nv > mat[i * n + j]) mat[i * n + j] = nv;
        } }
      }
    }
    for (let i = 0; i < n; i += 1) {
      unsafe { if (mat[i * n + i] == 2) return false; }
    }
    return true;
  }

  private buildTrieForRel(relId: i32): WcojTrie {
    unsafe { let tr = new WcojTrie(this.relArity[relId], this.relLattice[relId], 32);
    for (let i = 0; i < this.factCount; i += 1) {
      if (this.factRel[i] == relId) {
        tr.addTuple(this.factK0[i], this.factK1[i], this.factK2[i], this.factVal[i]);
      }
    }
    tr.sortAndDedup();
    return tr; }
  }

  evalFixpoint(): i32 {
    if (!this.validateStratification()) return -1;
    let totalDerived = 0;
    unsafe { let ch = alloc(4) as i32*;
    let iter = 1;
    for (let stratum = 0; stratum <= this.maxStratum; stratum += 1) {
      let hasRules = false;
      for (let ri = 0; ri < this.ruleCount; ri += 1) {
        if (this.ruleStratum[ri] == stratum) { hasRules = true; break; }
      }
      if (!hasRules) continue;

      let firstRound = true;
      let rounds = 0;
      while (rounds < 1024) {
        let roundChanged = 0;
        let snapshotCount = this.factCount;
        let prevIter = iter - 1;

        for (let ri = 0; ri < this.ruleCount; ri += 1) {
          if (this.ruleStratum[ri] != stratum) continue;
          let rk = this.ruleKind[ri];
          let headRel = this.ruleHead[ri];
          let b1Rel = this.ruleB1[ri];
          let b2Rel = this.ruleB2[ri];
          let h0s = this.ruleH0Src[ri];
          let h1s = this.ruleH1Src[ri];
          let h2s = this.ruleH2Src[ri];

          if (rk == REL_RULE_PROJ) {
            for (let i = 0; i < snapshotCount; i += 1) {
              if (this.factRel[i] != b1Rel) continue;
              if (!firstRound && this.factGenIter[i] != prevIter) continue;
              let hk0 = relProjSrc(h0s, this.factK0[i], this.factK1[i], this.factK2[i], 0, 0, 0);
              let hk1 = relProjSrc(h1s, this.factK0[i], this.factK1[i], this.factK2[i], 0, 0, 0);
              let hk2 = relProjSrc(h2s, this.factK0[i], this.factK1[i], this.factK2[i], 0, 0, 0);
              ch[0] = 0;
              this.upsertFact(headRel, hk0, hk1, hk2, this.factVal[i], 0, ri, i, -1, this.factProvMask[i], iter, ch);
              if (ch[0] != 0) { roundChanged += 1; totalDerived += 1; }
            }
          } else if (rk == REL_RULE_JOIN2) {
            let j1 = this.ruleJ1[ri];
            let j2 = this.ruleJ2[ri];
            let combOp = this.ruleCombOp[ri];
            for (let i = 0; i < snapshotCount; i += 1) {
              if (this.factRel[i] != b1Rel) continue;
              let iFresh = firstRound || (this.factGenIter[i] == prevIter);
              let k1v = relColVal(this.factK0[i], this.factK1[i], this.factK2[i], j1);
              for (let j = 0; j < snapshotCount; j += 1) {
                if (this.factRel[j] != b2Rel) continue;
                let jFresh = firstRound || (this.factGenIter[j] == prevIter);
                if (!iFresh && !jFresh) continue;
                let k2v = relColVal(this.factK0[j], this.factK1[j], this.factK2[j], j2);
                if (k1v != k2v) continue;
                let hk0 = relProjSrc(h0s, this.factK0[i], this.factK1[i], this.factK2[i], this.factK0[j], this.factK1[j], this.factK2[j]);
                let hk1 = relProjSrc(h1s, this.factK0[i], this.factK1[i], this.factK2[i], this.factK0[j], this.factK1[j], this.factK2[j]);
                let hk2 = relProjSrc(h2s, this.factK0[i], this.factK1[i], this.factK2[i], this.factK0[j], this.factK1[j], this.factK2[j]);
                let hv = combineVal(combOp, this.factVal[i], this.factVal[j]);
                let pm = this.factProvMask[i] | this.factProvMask[j];
                ch[0] = 0;
                this.upsertFact(headRel, hk0, hk1, hk2, hv, 0, ri, i, j, pm, iter, ch);
                if (ch[0] != 0) { roundChanged += 1; totalDerived += 1; }
              }
            }
          } else if (rk == REL_RULE_NEG) {
            if (!firstRound) continue;
            let posCol = this.ruleJ1[ri];
            let negCol = this.ruleJ2[ri];
            for (let i = 0; i < snapshotCount; i += 1) {
              if (this.factRel[i] != b1Rel) continue;
              let kv = relColVal(this.factK0[i], this.factK1[i], this.factK2[i], posCol);
              let blocked = false;
              for (let j = 0; j < snapshotCount; j += 1) {
                if (this.factRel[j] != b2Rel) continue;
                if (relColVal(this.factK0[j], this.factK1[j], this.factK2[j], negCol) == kv) {
                  blocked = true;
                  break;
                }
              }
              if (!blocked) {
                let hk0 = relProjSrc(h0s, this.factK0[i], this.factK1[i], this.factK2[i], 0, 0, 0);
                let hk1 = relProjSrc(h1s, this.factK0[i], this.factK1[i], this.factK2[i], 0, 0, 0);
                let hk2 = relProjSrc(h2s, this.factK0[i], this.factK1[i], this.factK2[i], 0, 0, 0);
                ch[0] = 0;
                this.upsertFact(headRel, hk0, hk1, hk2, this.factVal[i], 0, ri, i, -1, this.factProvMask[i], iter, ch);
                if (ch[0] != 0) { roundChanged += 1; totalDerived += 1; }
              }
            }
          } else if (rk == REL_RULE_TRIANGLE) {
            if (!firstRound) continue;
            let trR = this.buildTrieForRel(b1Rel);
            let trS = this.buildTrieForRel(b2Rel);
            let trT = this.buildTrieForRel(this.ruleB3[ri]);
            let trOut = new WcojTrie(3, LATTICE_NONE, 32);
            let _tc = wcojTriangleJoin(trR, trS, trT, trOut);
            for (let ti = 0; ti < trOut.count; ti += 1) {
              ch[0] = 0;
              this.upsertFact(headRel, trOut.k0[ti], trOut.k1[ti], trOut.k2[ti], 0, 0, ri, -1, -1, 0, iter, ch);
              if (ch[0] != 0) { roundChanged += 1; totalDerived += 1; }
            }
          }
        }

        firstRound = false;
        iter += 1;
        rounds += 1;
        if (roundChanged == 0) break;
      }
    }
    this.curIter = iter; }
    return totalDerived;
  }

  private extractDfs(fid: i32, cert: HornCert, state: i32*, factToStep: i32*): i32 {
    if (fid < 0 || fid >= this.factCount) return -1;
    unsafe { if (state[fid] == 2) return factToStep[fid]; }
    unsafe { if (state[fid] == 1) return -1; } // cycle guard
    unsafe { state[fid] = 1; }
    unsafe { let isEdb = this.factAsserted[fid];
    let p1Idx = -1;
    let p2Idx = -1;
    let ruleId = this.factProvRule[fid];
    if (isEdb == 0 && ruleId >= 0) {
      let p1 = this.factProvP1[fid];
      let p2 = this.factProvP2[fid];
      if (p1 >= 0) {
        p1Idx = this.extractDfs(p1, cert, state, factToStep);
        if (p1Idx < 0) return -1;
      }
      if (p2 >= 0) {
        p2Idx = this.extractDfs(p2, cert, state, factToStep);
        if (p2Idx < 0) return -1;
      }
    } else {
      isEdb = 1;
      ruleId = -1;
    }
    let idx = cert.pushStep(
      fid,
      this.factRel[fid],
      this.factK0[fid],
      this.factK1[fid],
      this.factK2[fid],
      this.factVal[fid],
      isEdb,
      ruleId,
      p1Idx,
      p2Idx
    );
    state[fid] = 2;
    factToStep[fid] = idx;
    return idx; }
  }

  extractHornCert(factId: i32): HornCert {
    let cert = new HornCert(16);
    if (factId < 0 || factId >= this.factCount) return cert;
    let state = relAllocI32(this.factCount, 0);
    let factToStep = relAllocI32(this.factCount, -1);
    let rootIdx = this.extractDfs(factId, cert, state, factToStep);
    if (rootIdx >= 0) {
      cert.valid = 1;
      cert.targetFactId = factId;
    }
    return cert;
  }
}

// Independent TCB verifier for Horn derivation certificates.
export function verifyHornCert(prog: RelProgram, cert: HornCert): bool {
  if (cert.valid == 0 || cert.stepCount <= 0) return false;
  for (let i = 0; i < cert.stepCount; i += 1) {
    unsafe { let fid = cert.stepFactId[i];
    let rel = cert.stepRel[i];
    let k0 = cert.stepK0[i];
    let k1 = cert.stepK1[i];
    let k2 = cert.stepK2[i];
    let v = cert.stepVal[i];
    if (rel < 0 || rel >= prog.relCount) return false;
    if (cert.stepIsEdb[i] != 0) {
      if (fid < 0 || fid >= prog.factCount) return false;
      if (prog.factAsserted[fid] == 0) return false;
      if (
        prog.factRel[fid] != rel ||
        prog.factK0[fid] != k0 ||
        prog.factK1[fid] != k1 ||
        prog.factK2[fid] != k2 ||
        prog.factVal[fid] != v
      ) return false;
    } else {
      let ri = cert.stepRuleId[i];
      if (ri < 0 || ri >= prog.ruleCount) return false;
      if (prog.ruleHead[ri] != rel) return false;
      let rk = prog.ruleKind[ri];
      let p1Idx = cert.stepP1Idx[i];
      let p2Idx = cert.stepP2Idx[i];
      if (p1Idx < 0 || p1Idx >= i) return false;
      if (cert.stepRel[p1Idx] != prog.ruleB1[ri]) return false;
      let b1k0 = cert.stepK0[p1Idx];
      let b1k1 = cert.stepK1[p1Idx];
      let b1k2 = cert.stepK2[p1Idx];
      let b1v = cert.stepVal[p1Idx];
      let b2k0 = 0; let b2k1 = 0; let b2k2 = 0; let b2v = 0;
      if (rk == REL_RULE_JOIN2) {
        if (p2Idx < 0 || p2Idx >= i) return false;
        if (cert.stepRel[p2Idx] != prog.ruleB2[ri]) return false;
        b2k0 = cert.stepK0[p2Idx];
        b2k1 = cert.stepK1[p2Idx];
        b2k2 = cert.stepK2[p2Idx];
        b2v = cert.stepVal[p2Idx];
        let j1v = relColVal(b1k0, b1k1, b1k2, prog.ruleJ1[ri]);
        let j2v = relColVal(b2k0, b2k1, b2k2, prog.ruleJ2[ri]);
        if (j1v != j2v) return false;
      } else if (rk == REL_RULE_PROJ || rk == REL_RULE_NEG) {
        if (p2Idx >= 0) return false;
      } else {
        return false;
      }
      let ek0 = relProjSrc(prog.ruleH0Src[ri], b1k0, b1k1, b1k2, b2k0, b2k1, b2k2);
      let ek1 = relProjSrc(prog.ruleH1Src[ri], b1k0, b1k1, b1k2, b2k0, b2k1, b2k2);
      let ek2 = relProjSrc(prog.ruleH2Src[ri], b1k0, b1k1, b1k2, b2k0, b2k1, b2k2);
      let ar = prog.relArity[rel];
      if (ar < 2) ek1 = 0;
      if (ar < 3) ek2 = 0;
      if (ek0 != k0 || ek1 != k1 || ek2 != k2) return false;
      let ev = b1v if rk != REL_RULE_JOIN2 else combineVal(prog.ruleCombOp[ri], b1v, b2v);
      let lat = prog.relLattice[rel];
      if (lat == LATTICE_MIN) {
        if (ev < v) return false;
      } else if (lat == LATTICE_MAX) {
        if (ev > v) return false;
      } else if (lat == LATTICE_NONE) {
        if (ev != v) return false;
      }
    } }
  }
  unsafe { return cert.stepFactId[cert.stepCount - 1] == cert.targetFactId; }
}

export function recordHornMirCert(mod: MirModule, prog: RelProgram, cert: HornCert, locId: i32): i32 {
  let ok = verifyHornCert(prog, cert);
  return mod.addCert(CERT_HORN, 1 if ok else 0, locId);
}

// ─── 3. Egglog-Style Union-Find Congruence Closure (RelEGraph) ───────────────

export class RelEGraph {
  ufCount: i32;
  ufCap: i32;
  ufParent: i32*;
  ufRank: i32*;

  enCount: i32;
  enCap: i32;
  enOp: i32*;
  enArg0: i32*;
  enArg1: i32*;
  enClass: i32*;

  hashCap: i32;
  hashBuckets: i32*; // 0 = empty, >0 = enodeIdx + 1

  constructor(initCap: i32) {
    let c = initCap if initCap > 16 else 64;
    this.ufCount = 0;
    this.ufCap = c;
    this.ufParent = relAllocI32(c, 0);
    this.ufRank = relAllocI32(c, 0);

    this.enCount = 0;
    this.enCap = c;
    this.enOp = relAllocI32(c, 0);
    this.enArg0 = relAllocI32(c, -1);
    this.enArg1 = relAllocI32(c, -1);
    this.enClass = relAllocI32(c, 0);

    let hc = relNextPow2(c * 2);
    this.hashCap = hc;
    this.hashBuckets = relAllocI32(hc, 0);
  }

  makeClass(): i32 {
    let id = this.ufCount;
    if (id + 1 > this.ufCap) {
      let nc = this.ufCap * 2;
      this.ufParent = relGrowI32(this.ufParent, this.ufCount, nc, 0);
      this.ufRank = relGrowI32(this.ufRank, this.ufCount, nc, 0);
      this.ufCap = nc;
    }
    unsafe { this.ufParent[id] = id; }
    unsafe { this.ufRank[id] = 0; }
    this.ufCount = id + 1;
    return id;
  }

  find(x: i32): i32 {
    if (x < 0 || x >= this.ufCount) return x;
    let r = x;
    unsafe { while (this.ufParent[r] != r) r = this.ufParent[r]; }
    let cur = x;
    unsafe { while (this.ufParent[cur] != r) {
      let nxt = this.ufParent[cur];
      this.ufParent[cur] = r;
      cur = nxt;
    } }
    return r;
  }

  unionClasses(a: i32, b: i32): i32 {
    let ra = this.find(a);
    let rb = this.find(b);
    if (ra == rb) return ra;
    unsafe { if (this.ufRank[ra] < this.ufRank[rb]) {
      this.ufParent[ra] = rb;
      return rb;
    } }
    unsafe { if (this.ufRank[ra] > this.ufRank[rb]) {
      this.ufParent[rb] = ra;
      return ra;
    } }
    unsafe { this.ufParent[rb] = ra; }
    unsafe { this.ufRank[ra] = this.ufRank[ra] + 1; }
    return ra;
  }

  equiv(a: i32, b: i32): bool {
    return this.find(a) == this.find(b);
  }

  private rehashNodes(newCap: i32): void {
    let nb = relAllocI32(newCap, 0);
    let mask = newCap - 1;
    for (let i = 0; i < this.enCount; i += 1) {
      unsafe { let h = relHash3(this.enOp[i], this.enArg0[i], this.enArg1[i]) & mask;
      while (nb[h] != 0) h = (h + 1) & mask;
      nb[h] = i + 1; }
    }
    this.hashBuckets = nb;
    this.hashCap = newCap;
  }

  private lookupCanonical(op: i32, c0: i32, c1: i32): i32 {
    let mask = this.hashCap - 1;
    let h = relHash3(op, c0, c1) & mask;
    while (true) {
      unsafe { let s = this.hashBuckets[h];
      if (s == 0) return -1;
      let idx = s - 1;
      if (this.enOp[idx] == op && this.enArg0[idx] == c0 && this.enArg1[idx] == c1) return idx; }
      h = (h + 1) & mask;
    }
  }

  addNode(op: i32, arg0: i32, arg1: i32): i32 {
    let c0 = this.find(arg0) if arg0 >= 0 else -1;
    let c1 = this.find(arg1) if arg1 >= 0 else -1;
    let existing = this.lookupCanonical(op, c0, c1);
    if (existing >= 0) unsafe { return this.find(this.enClass[existing]); }

    if ((this.enCount + 1) * 2 >= this.hashCap) this.rehashNodes(this.hashCap * 2);
    let idx = this.enCount;
    if (idx + 1 > this.enCap) {
      let nc = this.enCap * 2;
      this.enOp = relGrowI32(this.enOp, this.enCount, nc, 0);
      this.enArg0 = relGrowI32(this.enArg0, this.enCount, nc, -1);
      this.enArg1 = relGrowI32(this.enArg1, this.enCount, nc, -1);
      this.enClass = relGrowI32(this.enClass, this.enCount, nc, 0);
      this.enCap = nc;
    }
    let cid = this.makeClass();
    unsafe { this.enOp[idx] = op; }
    unsafe { this.enArg0[idx] = c0; }
    unsafe { this.enArg1[idx] = c1; }
    unsafe { this.enClass[idx] = cid; }
    this.enCount = idx + 1;

    let mask = this.hashCap - 1;
    let h = relHash3(op, c0, c1) & mask;
    unsafe { while (this.hashBuckets[h] != 0) h = (h + 1) & mask; }
    unsafe { this.hashBuckets[h] = idx + 1; }
    return cid;
  }

  rebuild(): i32 {
    let totalMerges = 0;
    let iters = 0;
    while (iters < 256) {
      let roundMerges = 0;
      let nb = relAllocI32(this.hashCap, 0);
      let mask = this.hashCap - 1;
      for (let i = 0; i < this.enCount; i += 1) {
        unsafe { let op = this.enOp[i];
        let c0 = this.find(this.enArg0[i]) if this.enArg0[i] >= 0 else -1;
        let c1 = this.find(this.enArg1[i]) if this.enArg1[i] >= 0 else -1;
        let cid = this.find(this.enClass[i]);
        this.enArg0[i] = c0;
        this.enArg1[i] = c1;
        this.enClass[i] = cid;

        let h = relHash3(op, c0, c1) & mask;
        let merged = false;
        while (nb[h] != 0) {
          let j = nb[h] - 1;
          if (this.enOp[j] == op && this.enArg0[j] == c0 && this.enArg1[j] == c1) {
            let cj = this.find(this.enClass[j]);
            if (cid != cj) {
              let root = this.unionClasses(cid, cj);
              this.enClass[j] = root;
              this.enClass[i] = root;
              roundMerges += 1;
              totalMerges += 1;
            }
            merged = true;
            break;
          }
          h = (h + 1) & mask;
        }
        if (!merged) nb[h] = i + 1; }
      }
      this.hashBuckets = nb;
      iters += 1;
      if (roundMerges == 0) break;
    }
    return totalMerges;
  }
}

// ─── 4. EL++ / OWL-RL Classifier & O(1) Bitset Taxonomy ──────────────────────

export class TaxonomyTable {
  numClasses: i32;
  rowBytes: i32;
  bits: u8*;
  inconsistentCount: i32;

  constructor(numClasses: i32) {
    let n = numClasses if numClasses >= 2 else 2;
    let rb = (n + 7) >> 3;
    this.numClasses = n;
    this.rowBytes = rb;
    this.bits = relAllocU8(n * rb, 0);
    this.inconsistentCount = 0;
  }

  setSubClass(subId: i32, supId: i32): bool {
    if (subId < 0 || subId >= this.numClasses || supId < 0 || supId >= this.numClasses) return false;
    let byteIdx = subId * this.rowBytes + (supId >> 3);
    let mask = 1 << (supId & 7);
    unsafe { let old = this.bits[byteIdx] as i32;
    if ((old & mask) != 0) return false;
    this.bits[byteIdx] = (old | mask) as u8; }
    return true;
  }

  isSubClass(subId: i32, supId: i32): bool {
    if (subId < 0 || subId >= this.numClasses || supId < 0 || supId >= this.numClasses) return false;
    let byteIdx = subId * this.rowBytes + (supId >> 3);
    unsafe { return ((this.bits[byteIdx] as i32) & (1 << (supId & 7))) != 0; }
  }

  isUnsatisfiable(c: i32): bool {
    return this.isSubClass(c, CLASS_BOT);
  }
}

export class ElppTBox {
  numClasses: i32;
  numRoles: i32;

  // CR1: a <= b
  scCount: i32; scCap: i32; scA: i32*; scB: i32*;
  // CR2: a1 /\ a2 <= b
  cjCount: i32; cjCap: i32; cjA1: i32*; cjA2: i32*; cjB: i32*;
  // CR3: a <= exists r.b
  erCount: i32; erCap: i32; erA: i32*; erR: i32*; erB: i32*;
  // CR4: exists r.a <= b
  elCount: i32; elCap: i32; elR: i32*; elA: i32*; elB: i32*;
  // CR6a: r <= s
  rsCount: i32; rsCap: i32; rsR: i32*; rsS: i32*;
  // CR6b: r1 o r2 <= s
  rcCount: i32; rcCap: i32; rcR1: i32*; rcR2: i32*; rcS: i32*;

  constructor(numClasses: i32, numRoles: i32) {
    this.numClasses = numClasses if numClasses >= 2 else 2;
    this.numRoles = numRoles if numRoles >= 1 else 1;
    let c = 64;
    this.scCount = 0; this.scCap = c; this.scA = relAllocI32(c, 0); this.scB = relAllocI32(c, 0);
    this.cjCount = 0; this.cjCap = c; this.cjA1 = relAllocI32(c, 0); this.cjA2 = relAllocI32(c, 0); this.cjB = relAllocI32(c, 0);
    this.erCount = 0; this.erCap = c; this.erA = relAllocI32(c, 0); this.erR = relAllocI32(c, 0); this.erB = relAllocI32(c, 0);
    this.elCount = 0; this.elCap = c; this.elR = relAllocI32(c, 0); this.elA = relAllocI32(c, 0); this.elB = relAllocI32(c, 0);
    this.rsCount = 0; this.rsCap = c; this.rsR = relAllocI32(c, 0); this.rsS = relAllocI32(c, 0);
    this.rcCount = 0; this.rcCap = c; this.rcR1 = relAllocI32(c, 0); this.rcR2 = relAllocI32(c, 0); this.rcS = relAllocI32(c, 0);
  }

  addSubClass(a: i32, b: i32): void {
    if (this.scCount + 1 > this.scCap) {
      let nc = this.scCap * 2;
      this.scA = relGrowI32(this.scA, this.scCount, nc, 0);
      this.scB = relGrowI32(this.scB, this.scCount, nc, 0);
      this.scCap = nc;
    }
    unsafe { this.scA[this.scCount] = a; }
    unsafe { this.scB[this.scCount] = b; }
    this.scCount += 1;
  }

  addConjSubClass(a1: i32, a2: i32, b: i32): void {
    if (this.cjCount + 1 > this.cjCap) {
      let nc = this.cjCap * 2;
      this.cjA1 = relGrowI32(this.cjA1, this.cjCount, nc, 0);
      this.cjA2 = relGrowI32(this.cjA2, this.cjCount, nc, 0);
      this.cjB = relGrowI32(this.cjB, this.cjCount, nc, 0);
      this.cjCap = nc;
    }
    unsafe { this.cjA1[this.cjCount] = a1; }
    unsafe { this.cjA2[this.cjCount] = a2; }
    unsafe { this.cjB[this.cjCount] = b; }
    this.cjCount += 1;
  }

  addDisjoint(a: i32, b: i32): void {
    this.addConjSubClass(a, b, CLASS_BOT);
  }

  addExistsRhs(a: i32, r: i32, b: i32): void {
    if (this.erCount + 1 > this.erCap) {
      let nc = this.erCap * 2;
      this.erA = relGrowI32(this.erA, this.erCount, nc, 0);
      this.erR = relGrowI32(this.erR, this.erCount, nc, 0);
      this.erB = relGrowI32(this.erB, this.erCount, nc, 0);
      this.erCap = nc;
    }
    unsafe { this.erA[this.erCount] = a; }
    unsafe { this.erR[this.erCount] = r; }
    unsafe { this.erB[this.erCount] = b; }
    this.erCount += 1;
  }

  addExistsLhs(r: i32, a: i32, b: i32): void {
    if (this.elCount + 1 > this.elCap) {
      let nc = this.elCap * 2;
      this.elR = relGrowI32(this.elR, this.elCount, nc, 0);
      this.elA = relGrowI32(this.elA, this.elCount, nc, 0);
      this.elB = relGrowI32(this.elB, this.elCount, nc, 0);
      this.elCap = nc;
    }
    unsafe { this.elR[this.elCount] = r; }
    unsafe { this.elA[this.elCount] = a; }
    unsafe { this.elB[this.elCount] = b; }
    this.elCount += 1;
  }

  addRoleSub(r: i32, s: i32): void {
    if (this.rsCount + 1 > this.rsCap) {
      let nc = this.rsCap * 2;
      this.rsR = relGrowI32(this.rsR, this.rsCount, nc, 0);
      this.rsS = relGrowI32(this.rsS, this.rsCount, nc, 0);
      this.rsCap = nc;
    }
    unsafe { this.rsR[this.rsCount] = r; }
    unsafe { this.rsS[this.rsCount] = s; }
    this.rsCount += 1;
  }

  addRoleChain(r1: i32, r2: i32, s: i32): void {
    if (this.rcCount + 1 > this.rcCap) {
      let nc = this.rcCap * 2;
      this.rcR1 = relGrowI32(this.rcR1, this.rcCount, nc, 0);
      this.rcR2 = relGrowI32(this.rcR2, this.rcCount, nc, 0);
      this.rcS = relGrowI32(this.rcS, this.rcCount, nc, 0);
      this.rcCap = nc;
    }
    unsafe { this.rcR1[this.rcCount] = r1; }
    unsafe { this.rcR2[this.rcCount] = r2; }
    unsafe { this.rcS[this.rcCount] = s; }
    this.rcCount += 1;
  }

  // Polynomial-time EL++ completion (CR1-CR6) producing an O(1) bitset taxonomy.
  classify(): TaxonomyTable {
    let n = this.numClasses;
    let nr = this.numRoles;
    let tax = new TaxonomyTable(n);
    for (let x = 0; x < n; x += 1) {
      tax.setSubClass(x, x);
      tax.setSubClass(x, CLASS_TOP);
    }
    // Role relation matrix R[r][x][y] packed as bitset: r * n * rb + x * rb + (y >> 3)
    let rb = tax.rowBytes;
    let rStride = n * rb;
    let rBits = relAllocU8(nr * rStride, 0);

    let changed = true;
    let iters = 0;
    while (changed && iters < 512) {
      changed = false;
      iters += 1;

      // CR1: A in S(X) /\ A <= B => B in S(X)
      for (let i = 0; i < this.scCount; i += 1) {
        unsafe { let a = this.scA[i];
        let b = this.scB[i];
        for (let x = 0; x < n; x += 1) {
          if (tax.isSubClass(x, a)) {
            if (tax.setSubClass(x, b)) changed = true;
          }
        } }
      }

      // CR2 (+ Disjoint): A1, A2 in S(X) /\ A1 /\ A2 <= B => B in S(X)
      for (let i = 0; i < this.cjCount; i += 1) {
        unsafe { let a1 = this.cjA1[i];
        let a2 = this.cjA2[i];
        let b = this.cjB[i];
        for (let x = 0; x < n; x += 1) {
          if (tax.isSubClass(x, a1) && tax.isSubClass(x, a2)) {
            if (tax.setSubClass(x, b)) changed = true;
          }
        } }
      }

      // CR3: A in S(X) /\ A <= exists r.B => (X, B) in R(r)
      for (let i = 0; i < this.erCount; i += 1) {
        unsafe { let a = this.erA[i];
        let r = this.erR[i];
        let b = this.erB[i];
        if (r < 0 || r >= nr || b < 0 || b >= n) continue;
        let bByte = b >> 3;
        let bMask = 1 << (b & 7);
        for (let x = 0; x < n; x += 1) {
          if (tax.isSubClass(x, a)) {
            let idx = r * rStride + x * rb + bByte;
            let old = rBits[idx] as i32;
            if ((old & bMask) == 0) {
              rBits[idx] = (old | bMask) as u8;
              changed = true;
            }
          }
        } }
      }

      // CR4: (X, Y) in R(r) /\ A in S(Y) /\ exists r.A <= B => B in S(X)
      for (let i = 0; i < this.elCount; i += 1) {
        unsafe { let r = this.elR[i];
        let a = this.elA[i];
        let b = this.elB[i];
        if (r < 0 || r >= nr) continue;
        for (let x = 0; x < n; x += 1) {
          let rowOff = r * rStride + x * rb;
          for (let y = 0; y < n; y += 1) {
            if (((rBits[rowOff + (y >> 3)] as i32) & (1 << (y & 7))) != 0) {
              if (tax.isSubClass(y, a)) {
                if (tax.setSubClass(x, b)) changed = true;
              }
            }
          }
        } }
      }

      // CR5: (X, Y) in R(r) /\ BOT in S(Y) => BOT in S(X)
      for (let r = 0; r < nr; r += 1) {
        for (let x = 0; x < n; x += 1) {
          let rowOff = r * rStride + x * rb;
          for (let y = 0; y < n; y += 1) {
            unsafe { if (((rBits[rowOff + (y >> 3)] as i32) & (1 << (y & 7))) != 0) {
              if (tax.isSubClass(y, CLASS_BOT)) {
                if (tax.setSubClass(x, CLASS_BOT)) changed = true;
              }
            } }
          }
        }
      }

      // CR6a: (X, Y) in R(r) /\ r <= s => (X, Y) in R(s)
      for (let i = 0; i < this.rsCount; i += 1) {
        unsafe { let r = this.rsR[i];
        let s = this.rsS[i];
        if (r < 0 || r >= nr || s < 0 || s >= nr) continue;
        let rOff = r * rStride;
        let sOff = s * rStride;
        for (let k = 0; k < rStride; k += 1) {
          let ov = rBits[sOff + k] as i32;
          let nv = ov | (rBits[rOff + k] as i32);
          if (nv != ov) {
            rBits[sOff + k] = nv as u8;
            changed = true;
          }
        } }
      }

      // CR6b: (X, Y) in R(r1) /\ (Y, Z) in R(r2) /\ r1 o r2 <= s => (X, Z) in R(s)
      for (let i = 0; i < this.rcCount; i += 1) {
        unsafe { let r1 = this.rcR1[i];
        let r2 = this.rcR2[i];
        let s = this.rcS[i];
        if (r1 < 0 || r1 >= nr || r2 < 0 || r2 >= nr || s < 0 || s >= nr) continue;
        for (let x = 0; x < n; x += 1) {
          let r1Row = r1 * rStride + x * rb;
          let sRow = s * rStride + x * rb;
          for (let y = 0; y < n; y += 1) {
            if (((rBits[r1Row + (y >> 3)] as i32) & (1 << (y & 7))) != 0) {
              let r2Row = r2 * rStride + y * rb;
              for (let k = 0; k < rb; k += 1) {
                let ov = rBits[sRow + k] as i32;
                let nv = ov | (rBits[r2Row + k] as i32);
                if (nv != ov) {
                  rBits[sRow + k] = nv as u8;
                  changed = true;
                }
              }
            }
          }
        } }
      }
    }

    let unsat = 0;
    for (let x = 0; x < n; x += 1) {
      if (x != CLASS_BOT && tax.isSubClass(x, CLASS_BOT)) unsat += 1;
    }
    tax.inconsistentCount = unsat;
    return tax;
  }
}

// ─── 5. span<DocId> Standoff Interval Index ──────────────────────────────────

export class StandoffIndex {
  count: i32;
  cap: i32;
  built: i32;
  docId: i32*;
  start: i32*;
  end: i32*;
  tagId: i32*;
  origId: i32*;
  maxEnd: i32*;

  constructor(initCap: i32) {
    let c = initCap if initCap > 16 else 64;
    this.count = 0;
    this.cap = c;
    this.built = 1;
    this.docId = relAllocI32(c, 0);
    this.start = relAllocI32(c, 0);
    this.end = relAllocI32(c, 0);
    this.tagId = relAllocI32(c, 0);
    this.origId = relAllocI32(c, 0);
    this.maxEnd = relAllocI32(c, 0);
  }

  addSpan(doc: i32, s: i32, e: i32, tag: i32): i32 {
    let id = this.count;
    if (id + 1 > this.cap) {
      let nc = this.cap * 2;
      this.docId = relGrowI32(this.docId, this.count, nc, 0);
      this.start = relGrowI32(this.start, this.count, nc, 0);
      this.end = relGrowI32(this.end, this.count, nc, 0);
      this.tagId = relGrowI32(this.tagId, this.count, nc, 0);
      this.origId = relGrowI32(this.origId, this.count, nc, 0);
      this.maxEnd = relGrowI32(this.maxEnd, this.count, nc, 0);
      this.cap = nc;
    }
    unsafe { this.docId[id] = doc; }
    unsafe { this.start[id] = s; }
    unsafe { this.end[id] = e; }
    unsafe { this.tagId[id] = tag; }
    unsafe { this.origId[id] = id; }
    unsafe { this.maxEnd[id] = e; }
    this.count = id + 1;
    this.built = 0;
    return id;
  }

  private cmpIdx(i: i32, j: i32): i32 {
    unsafe { if (this.docId[i] != this.docId[j]) return -1 if this.docId[i] < this.docId[j] else 1; }
    unsafe { if (this.start[i] != this.start[j]) return -1 if this.start[i] < this.start[j] else 1; }
    unsafe { if (this.end[i] != this.end[j]) return -1 if this.end[i] < this.end[j] else 1; }
    unsafe { return -1 if this.origId[i] < this.origId[j] else (1 if this.origId[i] > this.origId[j] else 0); }
  }

  private swapIdx(i: i32, j: i32): void {
    if (i == j) return;
    unsafe { let td = this.docId[i]; this.docId[i] = this.docId[j]; this.docId[j] = td; }
    unsafe { let ts = this.start[i]; this.start[i] = this.start[j]; this.start[j] = ts; }
    unsafe { let te = this.end[i]; this.end[i] = this.end[j]; this.end[j] = te; }
    unsafe { let tt = this.tagId[i]; this.tagId[i] = this.tagId[j]; this.tagId[j] = tt; }
    unsafe { let to = this.origId[i]; this.origId[i] = this.origId[j]; this.origId[j] = to; }
  }

  private qsort(lo: i32, hi: i32): void {
    if (lo >= hi) return;
    let mid = lo + ((hi - lo) >> 1);
    this.swapIdx(mid, hi);
    let i = lo;
    for (let j = lo; j < hi; j += 1) {
      if (this.cmpIdx(j, hi) <= 0) {
        this.swapIdx(i, j);
        i += 1;
      }
    }
    this.swapIdx(i, hi);
    if (i - 1 > lo) this.qsort(lo, i - 1);
    if (i + 1 < hi) this.qsort(i + 1, hi);
  }

  build(): void {
    if (this.built != 0) return;
    if (this.count > 1) this.qsort(0, this.count - 1);
    let curDoc = -1;
    let runningMax = 0;
    for (let i = 0; i < this.count; i += 1) {
      unsafe { if (i == 0 || this.docId[i] != curDoc) {
        curDoc = this.docId[i];
        runningMax = this.end[i];
      } else if (this.end[i] > runningMax) {
        runningMax = this.end[i];
      } }
      unsafe { this.maxEnd[i] = runningMax; }
    }
    this.built = 1;
  }

  private docLower(doc: i32): i32 {
    let l = 0; let h = this.count;
    while (l < h) {
      let m = l + ((h - l) >> 1);
      unsafe { if (this.docId[m] < doc) l = m + 1;
      else h = m; }
    }
    return l;
  }

  private docUpper(lo: i32, doc: i32): i32 {
    let l = lo; let h = this.count;
    while (l < h) {
      let m = l + ((h - l) >> 1);
      unsafe { if (this.docId[m] <= doc) l = m + 1;
      else h = m; }
    }
    return l;
  }

  queryOverlap(doc: i32, qStart: i32, qEnd: i32, outIds: i32*, maxOut: i32): i32 {
    this.build();
    let lo = this.docLower(doc);
    let hi = this.docUpper(lo, doc);
    let found = 0;
    for (let i = lo; i < hi; i += 1) {
      unsafe { let s = this.start[i];
      if (s >= qEnd) break; }
      unsafe { if (this.maxEnd[i] <= qStart) continue; }
      unsafe { if (this.end[i] > qStart) {
        if (found < maxOut) outIds[found] = this.origId[i];
        found += 1;
      } }
    }
    return found;
  }

  queryContainedIn(doc: i32, qStart: i32, qEnd: i32, outIds: i32*, maxOut: i32): i32 {
    this.build();
    let lo = this.docLower(doc);
    let hi = this.docUpper(lo, doc);
    let found = 0;
    for (let i = lo; i < hi; i += 1) {
      unsafe { let s = this.start[i];
      if (s > qEnd) break;
      if (s >= qStart && this.end[i] <= qEnd) {
        if (found < maxOut) outIds[found] = this.origId[i];
        found += 1;
      } }
    }
    return found;
  }

  queryContains(doc: i32, qStart: i32, qEnd: i32, outIds: i32*, maxOut: i32): i32 {
    this.build();
    let lo = this.docLower(doc);
    let hi = this.docUpper(lo, doc);
    let found = 0;
    for (let i = lo; i < hi; i += 1) {
      unsafe { let s = this.start[i];
      if (s > qStart) break; }
      unsafe { if (this.maxEnd[i] < qEnd) continue; }
      unsafe { if (this.end[i] >= qEnd) {
        if (found < maxOut) outIds[found] = this.origId[i];
        found += 1;
      } }
    }
    return found;
  }

  queryMeets(doc: i32, pos: i32, outIds: i32*, maxOut: i32): i32 {
    this.build();
    let lo = this.docLower(doc);
    let hi = this.docUpper(lo, doc);
    let found = 0;
    for (let i = lo; i < hi; i += 1) {
      unsafe { let s = this.start[i];
      if (s > pos) break;
      if (this.end[i] == pos || s == pos) {
        if (found < maxOut) outIds[found] = this.origId[i];
        found += 1;
      } }
    }
    return found;
  }
}

// ─── 6. @incremental DRed (Delete-and-Rederive) Maintenance Engine ───────────

export class RelDredEngine {
  factCount: i32;
  factCap: i32;
  factS: i32*;
  factP: i32*;
  factO: i32*;
  factState: i32*;
  assertCount: i32*;
  supHeadOcc: i32*;

  hashCap: i32;
  hashBuckets: i32*;

  edgeCount: i32;
  edgeCap: i32;
  edgeDerived: i32*;
  edgeSup1: i32*;
  edgeSup2: i32*;
  edgeActive: u8*;

  occCount: i32;
  occCap: i32;
  occEdge: i32*;
  occNext: i32*;

  ruleCount: i32;
  ruleCap: i32;
  ruleHead: i32*;
  ruleB1: i32*;
  ruleB2: i32*;
  ruleJ1: i32*;
  ruleJ2: i32*;
  ruleH1: i32*;
  ruleH2: i32*;
  ruleH3: i32*;

  retractQ: i32*;
  retractCount: i32;
  retractCap: i32;

  constructor(initFacts: i32, initEdges: i32) {
    let fc = initFacts if initFacts > 32 else 256;
    let ec = initEdges if initEdges > 32 else 256;
    this.factCount = 0;
    this.factCap = fc;
    this.factS = relAllocI32(fc, 0);
    this.factP = relAllocI32(fc, 0);
    this.factO = relAllocI32(fc, 0);
    this.factState = relAllocI32(fc, DRED_ABSENT);
    this.assertCount = relAllocI32(fc, 0);
    this.supHeadOcc = relAllocI32(fc, -1);

    let hc = relNextPow2(fc * 2);
    this.hashCap = hc;
    this.hashBuckets = relAllocI32(hc, 0);

    this.edgeCount = 0;
    this.edgeCap = ec;
    this.edgeDerived = relAllocI32(ec, -1);
    this.edgeSup1 = relAllocI32(ec, -1);
    this.edgeSup2 = relAllocI32(ec, -1);
    this.edgeActive = relAllocU8(ec, 0);

    this.occCount = 0;
    this.occCap = ec * 2;
    this.occEdge = relAllocI32(this.occCap, -1);
    this.occNext = relAllocI32(this.occCap, -1);

    let rc = 64;
    this.ruleCount = 0;
    this.ruleCap = rc;
    this.ruleHead = relAllocI32(rc, 0);
    this.ruleB1 = relAllocI32(rc, 0);
    this.ruleB2 = relAllocI32(rc, -1);
    this.ruleJ1 = relAllocI32(rc, 0);
    this.ruleJ2 = relAllocI32(rc, 0);
    this.ruleH1 = relAllocI32(rc, 0);
    this.ruleH2 = relAllocI32(rc, 0);
    this.ruleH3 = relAllocI32(rc, 0);

    this.retractCap = 256;
    this.retractCount = 0;
    this.retractQ = relAllocI32(256, 0);
  }

  private rehashFacts(newCap: i32): void {
    let nb = relAllocI32(newCap, 0);
    let mask = newCap - 1;
    for (let i = 0; i < this.factCount; i += 1) {
      unsafe { let h = relHash3(this.factS[i], this.factP[i], this.factO[i]) & mask;
      while (nb[h] != 0) h = (h + 1) & mask;
      nb[h] = i + 1; }
    }
    this.hashBuckets = nb;
    this.hashCap = newCap;
  }

  private findFactId(s: i32, p: i32, o: i32): i32 {
    let mask = this.hashCap - 1;
    let h = relHash3(s, p, o) & mask;
    while (true) {
      unsafe { let sl = this.hashBuckets[h];
      if (sl == 0) return -1;
      let id = sl - 1;
      if (this.factS[id] == s && this.factP[id] == p && this.factO[id] == o) return id; }
      h = (h + 1) & mask;
    }
  }

  private internFact(s: i32, p: i32, o: i32): i32 {
    let ex = this.findFactId(s, p, o);
    if (ex >= 0) return ex;
    if ((this.factCount + 1) * 2 >= this.hashCap) this.rehashFacts(this.hashCap * 2);
    let id = this.factCount;
    if (id + 1 > this.factCap) {
      let nc = this.factCap * 2;
      this.factS = relGrowI32(this.factS, this.factCount, nc, 0);
      this.factP = relGrowI32(this.factP, this.factCount, nc, 0);
      this.factO = relGrowI32(this.factO, this.factCount, nc, 0);
      this.factState = relGrowI32(this.factState, this.factCount, nc, DRED_ABSENT);
      this.assertCount = relGrowI32(this.assertCount, this.factCount, nc, 0);
      this.supHeadOcc = relGrowI32(this.supHeadOcc, this.factCount, nc, -1);
      this.factCap = nc;
    }
    unsafe { this.factS[id] = s; }
    unsafe { this.factP[id] = p; }
    unsafe { this.factO[id] = o; }
    unsafe { this.factState[id] = DRED_ABSENT; }
    unsafe { this.assertCount[id] = 0; }
    unsafe { this.supHeadOcc[id] = -1; }
    this.factCount = id + 1;

    let mask = this.hashCap - 1;
    let h = relHash3(s, p, o) & mask;
    unsafe { while (this.hashBuckets[h] != 0) h = (h + 1) & mask; }
    unsafe { this.hashBuckets[h] = id + 1; }
    return id;
  }

  private addOcc(supFact: i32, edgeId: i32): void {
    let oid = this.occCount;
    if (oid + 1 > this.occCap) {
      let nc = this.occCap * 2;
      this.occEdge = relGrowI32(this.occEdge, this.occCount, nc, -1);
      this.occNext = relGrowI32(this.occNext, this.occCount, nc, -1);
      this.occCap = nc;
    }
    unsafe { this.occEdge[oid] = edgeId; }
    unsafe { this.occNext[oid] = this.supHeadOcc[supFact]; }
    unsafe { this.supHeadOcc[supFact] = oid; }
    this.occCount = oid + 1;
  }

  private addHyperedge(derived: i32, sup1: i32, sup2: i32): void {
    // Avoid duplicating an identical active hyperedge
    unsafe { let cur = this.supHeadOcc[sup1];
    while (cur >= 0) {
      let eid = this.occEdge[cur];
      if (this.edgeActive[eid] != 0u8 && this.edgeDerived[eid] == derived && this.edgeSup1[eid] == sup1 && this.edgeSup2[eid] == sup2) {
        return;
      }
      cur = this.occNext[cur];
    } }
    let eid = this.edgeCount;
    if (eid + 1 > this.edgeCap) {
      let nc = this.edgeCap * 2;
      this.edgeDerived = relGrowI32(this.edgeDerived, this.edgeCount, nc, -1);
      this.edgeSup1 = relGrowI32(this.edgeSup1, this.edgeCount, nc, -1);
      this.edgeSup2 = relGrowI32(this.edgeSup2, this.edgeCount, nc, -1);
      this.edgeActive = relGrowU8(this.edgeActive, this.edgeCount, nc, 0);
      this.edgeCap = nc;
    }
    unsafe { this.edgeDerived[eid] = derived; }
    unsafe { this.edgeSup1[eid] = sup1; }
    unsafe { this.edgeSup2[eid] = sup2; }
    unsafe { this.edgeActive[eid] = 1u8; }
    this.edgeCount = eid + 1;
    if (sup1 >= 0) this.addOcc(sup1, eid);
    if (sup2 >= 0 && sup2 != sup1) this.addOcc(sup2, eid);
  }

  addRule(headP: i32, b1P: i32, b2P: i32, j1: i32, j2: i32, h1Src: i32, h2Src: i32, h3Src: i32): i32 {
    let id = this.ruleCount;
    if (id + 1 > this.ruleCap) {
      let nc = this.ruleCap * 2;
      this.ruleHead = relGrowI32(this.ruleHead, this.ruleCount, nc, 0);
      this.ruleB1 = relGrowI32(this.ruleB1, this.ruleCount, nc, 0);
      this.ruleB2 = relGrowI32(this.ruleB2, this.ruleCount, nc, -1);
      this.ruleJ1 = relGrowI32(this.ruleJ1, this.ruleCount, nc, 0);
      this.ruleJ2 = relGrowI32(this.ruleJ2, this.ruleCount, nc, 0);
      this.ruleH1 = relGrowI32(this.ruleH1, this.ruleCount, nc, 0);
      this.ruleH2 = relGrowI32(this.ruleH2, this.ruleCount, nc, 0);
      this.ruleH3 = relGrowI32(this.ruleH3, this.ruleCount, nc, 0);
      this.ruleCap = nc;
    }
    unsafe { this.ruleHead[id] = headP; }
    unsafe { this.ruleB1[id] = b1P; }
    unsafe { this.ruleB2[id] = b2P; }
    unsafe { this.ruleJ1[id] = j1; }
    unsafe { this.ruleJ2[id] = j2; }
    unsafe { this.ruleH1[id] = h1Src; }
    unsafe { this.ruleH2[id] = h2Src; }
    unsafe { this.ruleH3[id] = h3Src; }
    this.ruleCount = id + 1;
    return id;
  }

  private slotVal(fid: i32, slot: i32): i32 {
    if (slot == 1) unsafe { return this.factS[fid]; }
    if (slot == 2) unsafe { return this.factP[fid]; }
    if (slot == 3) unsafe { return this.factO[fid]; }
    return 0;
  }

  private isActiveFact(fid: i32): bool {
    unsafe { let st = this.factState[fid];
    return st == DRED_ASSERTED || st == DRED_DERIVED; }
  }

  assertFact(s: i32, p: i32, o: i32): i32 {
    let fid = this.internFact(s, p, o);
    unsafe { this.assertCount[fid] = this.assertCount[fid] + 1; }
    unsafe { this.factState[fid] = DRED_ASSERTED; }
    return fid;
  }

  retractFact(s: i32, p: i32, o: i32): bool {
    let fid = this.findFactId(s, p, o);
    unsafe { if (fid < 0 || this.assertCount[fid] <= 0) return false; }
    unsafe { this.assertCount[fid] = this.assertCount[fid] - 1; }
    unsafe { if (this.assertCount[fid] == 0) {
      this.factState[fid] = DRED_OVER_DELETED;
      if (this.retractCount + 1 > this.retractCap) {
        let nc = this.retractCap * 2;
        this.retractQ = relGrowI32(this.retractQ, this.retractCount, nc, 0);
        this.retractCap = nc;
      }
      this.retractQ[this.retractCount] = fid;
      this.retractCount += 1;
    } }
    return true;
  }

  isPresent(s: i32, p: i32, o: i32): bool {
    let fid = this.findFactId(s, p, o);
    if (fid < 0) return false;
    return this.isActiveFact(fid);
  }

  presentCount(): i32 {
    let n = 0;
    for (let i = 0; i < this.factCount; i += 1) {
      if (this.isActiveFact(i)) n += 1;
    }
    return n;
  }

  private hasOneStepSupport(fid: i32): bool {
    unsafe { if (this.assertCount[fid] > 0) return true; }
    unsafe { let fs = this.factS[fid];
    let fp = this.factP[fid];
    let fo = this.factO[fid];
    for (let ri = 0; ri < this.ruleCount; ri += 1) {
      if (this.ruleHead[ri] != fp) continue;
      let b1p = this.ruleB1[ri];
      let b2p = this.ruleB2[ri];
      let j1 = this.ruleJ1[ri];
      let j2 = this.ruleJ2[ri];
      let h1 = this.ruleH1[ri];
      let h2 = this.ruleH2[ri];
      let h3 = this.ruleH3[ri];
      if (b2p < 0) {
        for (let i = 0; i < this.factCount; i += 1) {
          if (i == fid || !this.isActiveFact(i) || this.factP[i] != b1p) continue;
          let ns = relProjSrc(h1, this.factS[i], this.factP[i], this.factO[i], 0, 0, 0);
          let np = fp if h2 == 0 else relProjSrc(h2, this.factS[i], this.factP[i], this.factO[i], 0, 0, 0);
          let no = relProjSrc(h3, this.factS[i], this.factP[i], this.factO[i], 0, 0, 0);
          if (ns == fs && np == fp && no == fo) return true;
        }
      } else {
        for (let i = 0; i < this.factCount; i += 1) {
          if (i == fid || !this.isActiveFact(i) || this.factP[i] != b1p) continue;
          let jv1 = this.slotVal(i, j1);
          for (let j = 0; j < this.factCount; j += 1) {
            if (j == fid || !this.isActiveFact(j) || this.factP[j] != b2p) continue;
            if (this.slotVal(j, j2) != jv1) continue;
            let ns = relProjSrc(h1, this.factS[i], this.factP[i], this.factO[i], this.factS[j], this.factP[j], this.factO[j]);
            let np = fp if h2 == 0 else relProjSrc(h2, this.factS[i], this.factP[i], this.factO[i], this.factS[j], this.factP[j], this.factO[j]);
            let no = relProjSrc(h3, this.factS[i], this.factP[i], this.factO[i], this.factS[j], this.factP[j], this.factO[j]);
            if (ns == fs && np == fp && no == fo) return true;
          }
        }
      }
    } }
    return false;
  }

  recompute(): i32 {
    let overDeleted = relAllocI32(this.factCount + 16, 0);
    let odCount = 0;

    // Phase 1: Over-delete transitive consequences of retracted facts
    let head = 0;
    while (head < this.retractCount) {
      unsafe { let cur = this.retractQ[head];
      head += 1;
      if (odCount >= this.factCount + 16) {
        overDeleted = relGrowI32(overDeleted, odCount, odCount * 2 + 16, 0);
      }
      overDeleted[odCount] = cur;
      odCount += 1;

      let oid = this.supHeadOcc[cur];
      while (oid >= 0) {
        let eid = this.occEdge[oid];
        if (this.edgeActive[eid] != 0u8) {
          this.edgeActive[eid] = 0u8;
          let df = this.edgeDerived[eid];
          if (df >= 0 && this.factState[df] == DRED_DERIVED) {
            this.factState[df] = DRED_OVER_DELETED;
            if (this.retractCount + 1 > this.retractCap) {
              let nc = this.retractCap * 2;
              this.retractQ = relGrowI32(this.retractQ, this.retractCount, nc, 0);
              this.retractCap = nc;
            }
            this.retractQ[this.retractCount] = df;
            this.retractCount += 1;
          }
        }
        oid = this.occNext[oid];
      } }
    }
    this.retractCount = 0;

    // Phase 2: Rederive facts that still have valid alternative support (fixpoint)
    let rdChanged = true;
    while (rdChanged) {
      rdChanged = false;
      for (let i = 0; i < odCount; i += 1) {
        unsafe { let fid = overDeleted[i];
        if (this.factState[fid] != DRED_OVER_DELETED) continue;
        if (this.assertCount[fid] > 0) {
          this.factState[fid] = DRED_ASSERTED;
          rdChanged = true;
        } else if (this.hasOneStepSupport(fid)) {
          this.factState[fid] = DRED_DERIVED;
          rdChanged = true;
        } }
      }
    }

    // Finalize deletions
    for (let i = 0; i < odCount; i += 1) {
      unsafe { let fid = overDeleted[i];
      if (this.factState[fid] == DRED_OVER_DELETED) {
        this.factState[fid] = DRED_ABSENT;
      } }
    }

    // Phase 3: Forward rule closure & hyperedge recording
    let changes = odCount;
    let fwdChanged = true;
    let rounds = 0;
    while (fwdChanged && rounds < 256) {
      fwdChanged = false;
      rounds += 1;
      let snap = this.factCount;
      for (let ri = 0; ri < this.ruleCount; ri += 1) {
        unsafe { let hp = this.ruleHead[ri];
        let b1p = this.ruleB1[ri];
        let b2p = this.ruleB2[ri];
        let j1 = this.ruleJ1[ri];
        let j2 = this.ruleJ2[ri];
        let h1 = this.ruleH1[ri];
        let h2 = this.ruleH2[ri];
        let h3 = this.ruleH3[ri];
        if (b2p < 0) {
          for (let i = 0; i < snap; i += 1) {
            if (!this.isActiveFact(i) || this.factP[i] != b1p) continue;
            let ns = relProjSrc(h1, this.factS[i], this.factP[i], this.factO[i], 0, 0, 0);
            let np = hp if h2 == 0 else relProjSrc(h2, this.factS[i], this.factP[i], this.factO[i], 0, 0, 0);
            let no = relProjSrc(h3, this.factS[i], this.factP[i], this.factO[i], 0, 0, 0);
            let df = this.internFact(ns, np, no);
            if (!this.isActiveFact(df)) {
              this.factState[df] = DRED_DERIVED;
              fwdChanged = true;
              changes += 1;
            }
            this.addHyperedge(df, i, -1);
          }
        } else {
          for (let i = 0; i < snap; i += 1) {
            if (!this.isActiveFact(i) || this.factP[i] != b1p) continue;
            let jv1 = this.slotVal(i, j1);
            for (let j = 0; j < snap; j += 1) {
              if (!this.isActiveFact(j) || this.factP[j] != b2p) continue;
              if (this.slotVal(j, j2) != jv1) continue;
              let ns = relProjSrc(h1, this.factS[i], this.factP[i], this.factO[i], this.factS[j], this.factP[j], this.factO[j]);
              let np = hp if h2 == 0 else relProjSrc(h2, this.factS[i], this.factP[i], this.factO[i], this.factS[j], this.factP[j], this.factO[j]);
              let no = relProjSrc(h3, this.factS[i], this.factP[i], this.factO[i], this.factS[j], this.factP[j], this.factO[j]);
              let df = this.internFact(ns, np, no);
              if (!this.isActiveFact(df)) {
                this.factState[df] = DRED_DERIVED;
                fwdChanged = true;
                changes += 1;
              }
              this.addHyperedge(df, i, j);
            }
          }
        } }
      }
    }
    return changes;
  }
}

// ─── 7. Compiled MIR REG_REL Kernel Lowerers ─────────────────────────────────

function relConstI32(bld: MirBuilder, v: i32): i32 {
  return bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, v as i64, 0);
}

function relI32Slot(mod: MirModule, bld: MirBuilder): i32 {
  let ptrTy = mod.internPtrType(TY_MIR_I32, AS_STACK);
  return bld.appendInst0(MIR_OP_STACK_SLOT, ptrTy, 0, 4, 0 as i64, 0);
}

function relStSlot(bld: MirBuilder, slot: i32, val: i32): void {
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, slot, val);
}

function relLdSlot(bld: MirBuilder, slot: i32): i32 {
  return bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, slot);
}

function relLdI32At(bld: MirBuilder, basePtr: i32, idx: i32, strideBytes: i32, fieldByteOff: i32): i32 {
  let addr = bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, strideBytes, 0 as i64, 0, basePtr, idx);
  if (fieldByteOff != 0) {
    addr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, fieldByteOff, 0 as i64, 0, addr);
  }
  return bld.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, addr);
}

function relStI32At(bld: MirBuilder, basePtr: i32, idx: i32, strideBytes: i32, fieldByteOff: i32, val: i32): void {
  let addr = bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, strideBytes, 0 as i64, 0, basePtr, idx);
  if (fieldByteOff != 0) {
    addr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, fieldByteOff, 0 as i64, 0, addr);
  }
  bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, addr, val);
}

function relMakeSig(mod: MirModule, params: i32*, count: i32, retTy: i32, eff: i32): i32 {
  let s = mod.tyExtraUsed;
  for (let i = 0; i < count; i += 1) unsafe { mod.pushTypeExtra(params[i]); }
  return mod.internFnType(retTy, s, count, CC_DEFAULT, eff);
}

function relJmp(bld: MirBuilder, fromBlk: i32, targetBlk: i32): void {
  bld.setTermJmp(fromBlk, targetBlk, 0, 0);
}

function relBr(bld: MirBuilder, fromBlk: i32, cond: i32, thenBlk: i32, elseBlk: i32): void {
  bld.setTermBr(fromBlk, cond, thenBlk, 0, 0, elseBlk, 0, 0);
}

// 7.1: O(1) compiled EL++ Taxonomy subsumption check: (subId: i32, supId: i32) -> i32
export function mirLowerTaxonomySubsumes(
  mod: MirModule, tax: TaxonomyTable, namePtr: usize, nameLen: i32
): MirFunc {
  let byteLen = tax.numClasses * tax.rowBytes;
  let baseOff = mod.dataLen if mod.dataLen >= 1024 else 1024;
  let alignedOff = (baseOff + 7) & -8;
  mod.addStringWithOffset(tax.bits as usize, byteLen, alignedOff);

  let pt = relAllocI32(2, TY_MIR_I32);
  let eff = EFF_MEM_READ;
  let sig = relMakeSig(mod, pt, 2, TY_MIR_I32, eff);
  let fn = new MirFunc(-1, namePtr, nameLen, sig, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, eff);
  let bld = new MirBuilder(mod, fn);
  let reg = bld.addRegion(REG_REL, -1, eff, UNIF_WORKGROUP, 0);

  let bbEntry = bld.addBlock(reg);
  let subId = bld.addFuncParam(TY_MIR_I32);
  let supId = bld.addFuncParam(TY_MIR_I32);
  let bbCheckSubHi = bld.addBlock(reg);
  let bbCheckSupLo = bld.addBlock(reg);
  let bbCheckSupHi = bld.addBlock(reg);
  let bbLookup = bld.addBlock(reg);
  let bbZero = bld.addBlock(reg);

  bld.positionAtBlock(bbEntry);
  let c0 = relConstI32(bld, 0);
  let subOkLo = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGE, 0 as i64, 0, subId, c0);
  relBr(bld, bbEntry, subOkLo, bbCheckSubHi, bbZero);

  bld.positionAtBlock(bbCheckSubHi);
  let subOkHi = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, subId, relConstI32(bld, tax.numClasses));
  relBr(bld, bbCheckSubHi, subOkHi, bbCheckSupLo, bbZero);

  bld.positionAtBlock(bbCheckSupLo);
  let supOkLo = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGE, 0 as i64, 0, supId, relConstI32(bld, 0));
  relBr(bld, bbCheckSupLo, supOkLo, bbCheckSupHi, bbZero);

  bld.positionAtBlock(bbCheckSupHi);
  let supOkHi = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, supId, relConstI32(bld, tax.numClasses));
  relBr(bld, bbCheckSupHi, supOkHi, bbLookup, bbZero);

  bld.positionAtBlock(bbLookup);
  let rowOff = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, subId, relConstI32(bld, tax.rowBytes));
  let supByte = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, supId, relConstI32(bld, 3));
  let byteIdx = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, rowOff, supByte);
  let tblBase = bld.appendInst0(MIR_OP_STR_ADDR, TY_MIR_PTR_U8, 0, 0, alignedOff as i64, 0);
  let byteAddr = bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 1, 0 as i64, 0, tblBase, byteIdx);
  let rawByte = bld.appendInst1(MIR_OP_LOAD, TY_MIR_U8, 0, 0, 0 as i64, 0, byteAddr);
  let byteI32 = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_ZEXT, 0 as i64, 0, rawByte);
  let bitPos = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, supId, relConstI32(bld, 7));
  let shifted = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, byteI32, bitPos);
  let res = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, shifted, relConstI32(bld, 1));
  bld.setTermRet(bbLookup, res);

  bld.positionAtBlock(bbZero);
  bld.setTermRet(bbZero, relConstI32(bld, 0));

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// 7.2: Compiled Leapfrog 2-way merge-join over sorted (k0, k1) pairs (stride 8 B)
// Emits (k0, a.k1, b.k1) triples (stride 12 B) into outPtr; returns total match count.
export function mirLowerRelWcojJoin2(mod: MirModule, namePtr: usize, nameLen: i32): MirFunc {
  let pt = relAllocI32(6, TY_MIR_I32);
  unsafe { pt[0] = TY_MIR_PTR_U8; } unsafe { pt[2] = TY_MIR_PTR_U8; } unsafe { pt[4] = TY_MIR_PTR_U8; }
  let eff = EFF_MEM_READ | EFF_MEM_WRITE;
  let sig = relMakeSig(mod, pt, 6, TY_MIR_I32, eff);
  let fn = new MirFunc(-1, namePtr, nameLen, sig, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, eff);
  let bld = new MirBuilder(mod, fn);
  let reg = bld.addRegion(REG_REL, -1, eff, UNIF_WORKGROUP, 0);

  let bbEntry = bld.addBlock(reg);
  let aPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let aCount = bld.addFuncParam(TY_MIR_I32);
  let bPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let bCount = bld.addFuncParam(TY_MIR_I32);
  let outPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let maxOut = bld.addFuncParam(TY_MIR_I32);

  let iaSlot = relI32Slot(mod, bld);
  let ibSlot = relI32Slot(mod, bld);
  let mSlot = relI32Slot(mod, bld);
  let endASlot = relI32Slot(mod, bld);
  let endBSlot = relI32Slot(mod, bld);
  let paSlot = relI32Slot(mod, bld);
  let pbSlot = relI32Slot(mod, bld);
  let kaSlot = relI32Slot(mod, bld);

  relStSlot(bld, iaSlot, relConstI32(bld, 0));
  relStSlot(bld, ibSlot, relConstI32(bld, 0));
  relStSlot(bld, mSlot, relConstI32(bld, 0));

  let bbCond = bld.addBlock(reg);
  let bbCondB = bld.addBlock(reg);
  let bbCmp = bld.addBlock(reg);
  let bbAdvA = bld.addBlock(reg);
  let bbCmpGt = bld.addBlock(reg);
  let bbAdvB = bld.addBlock(reg);
  let bbMatch = bld.addBlock(reg);
  let bbFindA = bld.addBlock(reg);
  let bbFindACmp = bld.addBlock(reg);
  let bbFindAInc = bld.addBlock(reg);
  let bbFindB = bld.addBlock(reg);
  let bbFindBCmp = bld.addBlock(reg);
  let bbFindBInc = bld.addBlock(reg);
  let bbOuterInit = bld.addBlock(reg);
  let bbOuterCond = bld.addBlock(reg);
  let bbOuterBody = bld.addBlock(reg);
  let bbInnerCond = bld.addBlock(reg);
  let bbInnerBody = bld.addBlock(reg);
  let bbEmit = bld.addBlock(reg);
  let bbInnerNext = bld.addBlock(reg);
  let bbOuterNext = bld.addBlock(reg);
  let bbAdvance = bld.addBlock(reg);
  let bbExit = bld.addBlock(reg);

  bld.positionAtBlock(bbEntry);
  relJmp(bld, bbEntry, bbCond);

  bld.positionAtBlock(bbCond);
  let cA = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, iaSlot), aCount);
  relBr(bld, bbCond, cA, bbCondB, bbExit);

  bld.positionAtBlock(bbCondB);
  let cB = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, ibSlot), bCount);
  relBr(bld, bbCondB, cB, bbCmp, bbExit);

  bld.positionAtBlock(bbCmp);
  let ka = relLdI32At(bld, aPtr, relLdSlot(bld, iaSlot), 8, 0);
  let kb = relLdI32At(bld, bPtr, relLdSlot(bld, ibSlot), 8, 0);
  relStSlot(bld, kaSlot, ka);
  let lt = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, ka, kb);
  relBr(bld, bbCmp, lt, bbAdvA, bbCmpGt);

  bld.positionAtBlock(bbAdvA);
  relStSlot(bld, iaSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, iaSlot), relConstI32(bld, 1)));
  relJmp(bld, bbAdvA, bbCond);

  bld.positionAtBlock(bbCmpGt);
  let ka2 = relLdI32At(bld, aPtr, relLdSlot(bld, iaSlot), 8, 0);
  let kb2 = relLdI32At(bld, bPtr, relLdSlot(bld, ibSlot), 8, 0);
  let gt = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGT, 0 as i64, 0, ka2, kb2);
  relBr(bld, bbCmpGt, gt, bbAdvB, bbMatch);

  bld.positionAtBlock(bbAdvB);
  relStSlot(bld, ibSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, ibSlot), relConstI32(bld, 1)));
  relJmp(bld, bbAdvB, bbCond);

  bld.positionAtBlock(bbMatch);
  relStSlot(bld, endASlot, relLdSlot(bld, iaSlot));
  relStSlot(bld, endBSlot, relLdSlot(bld, ibSlot));
  relJmp(bld, bbMatch, bbFindA);

  bld.positionAtBlock(bbFindA);
  let eaOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, endASlot), aCount);
  relBr(bld, bbFindA, eaOk, bbFindACmp, bbFindB);

  bld.positionAtBlock(bbFindACmp);
  let akEnd = relLdI32At(bld, aPtr, relLdSlot(bld, endASlot), 8, 0);
  let eaEq = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, akEnd, relLdSlot(bld, kaSlot));
  relBr(bld, bbFindACmp, eaEq, bbFindAInc, bbFindB);

  bld.positionAtBlock(bbFindAInc);
  relStSlot(bld, endASlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, endASlot), relConstI32(bld, 1)));
  relJmp(bld, bbFindAInc, bbFindA);

  bld.positionAtBlock(bbFindB);
  let ebOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, endBSlot), bCount);
  relBr(bld, bbFindB, ebOk, bbFindBCmp, bbOuterInit);

  bld.positionAtBlock(bbFindBCmp);
  let bkEnd = relLdI32At(bld, bPtr, relLdSlot(bld, endBSlot), 8, 0);
  let ebEq = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, bkEnd, relLdSlot(bld, kaSlot));
  relBr(bld, bbFindBCmp, ebEq, bbFindBInc, bbOuterInit);

  bld.positionAtBlock(bbFindBInc);
  relStSlot(bld, endBSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, endBSlot), relConstI32(bld, 1)));
  relJmp(bld, bbFindBInc, bbFindB);

  bld.positionAtBlock(bbOuterInit);
  relStSlot(bld, paSlot, relLdSlot(bld, iaSlot));
  relJmp(bld, bbOuterInit, bbOuterCond);

  bld.positionAtBlock(bbOuterCond);
  let paOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, paSlot), relLdSlot(bld, endASlot));
  relBr(bld, bbOuterCond, paOk, bbOuterBody, bbAdvance);

  bld.positionAtBlock(bbOuterBody);
  relStSlot(bld, pbSlot, relLdSlot(bld, ibSlot));
  relJmp(bld, bbOuterBody, bbInnerCond);

  bld.positionAtBlock(bbInnerCond);
  let pbOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, pbSlot), relLdSlot(bld, endBSlot));
  relBr(bld, bbInnerCond, pbOk, bbInnerBody, bbOuterNext);

  bld.positionAtBlock(bbInnerBody);
  let mCur = relLdSlot(bld, mSlot);
  let canEmit = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, mCur, maxOut);
  relBr(bld, bbInnerBody, canEmit, bbEmit, bbInnerNext);

  bld.positionAtBlock(bbEmit);
  let mIdx = relLdSlot(bld, mSlot);
  let a1Val = relLdI32At(bld, aPtr, relLdSlot(bld, paSlot), 8, 4);
  let b1Val = relLdI32At(bld, bPtr, relLdSlot(bld, pbSlot), 8, 4);
  relStI32At(bld, outPtr, mIdx, 12, 0, relLdSlot(bld, kaSlot));
  relStI32At(bld, outPtr, mIdx, 12, 4, a1Val);
  relStI32At(bld, outPtr, mIdx, 12, 8, b1Val);
  relJmp(bld, bbEmit, bbInnerNext);

  bld.positionAtBlock(bbInnerNext);
  relStSlot(bld, mSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, mSlot), relConstI32(bld, 1)));
  relStSlot(bld, pbSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, pbSlot), relConstI32(bld, 1)));
  relJmp(bld, bbInnerNext, bbInnerCond);

  bld.positionAtBlock(bbOuterNext);
  relStSlot(bld, paSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, paSlot), relConstI32(bld, 1)));
  relJmp(bld, bbOuterNext, bbOuterCond);

  bld.positionAtBlock(bbAdvance);
  relStSlot(bld, iaSlot, relLdSlot(bld, endASlot));
  relStSlot(bld, ibSlot, relLdSlot(bld, endBSlot));
  relJmp(bld, bbAdvance, bbCond);

  bld.positionAtBlock(bbExit);
  bld.setTermRet(bbExit, relLdSlot(bld, mSlot));

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// 7.3: Compiled WCOJ directed triangle counter over sorted (u, v) edges (stride 8 B)
// Uses nested REG_PAR_FOR region over outer edges.
export function mirLowerRelTriangleWcoj(mod: MirModule, namePtr: usize, nameLen: i32): MirFunc {
  let pt = relAllocI32(2, TY_MIR_I32);
  unsafe { pt[0] = TY_MIR_PTR_U8; }
  let eff = EFF_MEM_READ | EFF_MEM_WRITE;
  let sig = relMakeSig(mod, pt, 2, TY_MIR_I32, eff);
  let fn = new MirFunc(-1, namePtr, nameLen, sig, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, eff);
  let bld = new MirBuilder(mod, fn);
  let reg = bld.addRegion(REG_REL, -1, eff, UNIF_WORKGROUP, 0);

  let bbEntry = bld.addBlock(reg);
  let ePtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let eCount = bld.addFuncParam(TY_MIR_I32);

  let iSlot = relI32Slot(mod, bld);
  let triSlot = relI32Slot(mod, bld);
  let xSlot = relI32Slot(mod, bld);
  let ySlot = relI32Slot(mod, bld);
  let loSlot = relI32Slot(mod, bld);
  let hiSlot = relI32Slot(mod, bld);
  let pySlot = relI32Slot(mod, bld);
  let pxSlot = relI32Slot(mod, bld);

  relStSlot(bld, iSlot, relConstI32(bld, 0));
  relStSlot(bld, triSlot, relConstI32(bld, 0));

  let parReg = bld.addRegion(REG_PAR_FOR, reg, eff, UNIF_WORKGROUP, 0);
  let bbOuterCond = bld.addBlock(parReg);
  let bbOuterBody = bld.addBlock(parReg);
  // Binary search first edge with u >= y
  let bbBsYCond = bld.addBlock(parReg);
  let bbBsYBody = bld.addBlock(parReg);
  let bbBsYUp = bld.addBlock(parReg);
  let bbBsYDown = bld.addBlock(parReg);
  let bbBsXInit = bld.addBlock(parReg);
  // Binary search first edge with u >= x
  let bbBsXCond = bld.addBlock(parReg);
  let bbBsXBody = bld.addBlock(parReg);
  let bbBsXUp = bld.addBlock(parReg);
  let bbBsXDown = bld.addBlock(parReg);
  // Two-pointer leapfrog intersection on v of y-edges and x-edges
  let bbIntCond = bld.addBlock(parReg);
  let bbIntCondX = bld.addBlock(parReg);
  let bbIntCheckY = bld.addBlock(parReg);
  let bbIntCheckX = bld.addBlock(parReg);
  let bbIntCmp = bld.addBlock(parReg);
  let bbIntIncY = bld.addBlock(parReg);
  let bbIntCmpGt = bld.addBlock(parReg);
  let bbIntIncX = bld.addBlock(parReg);
  let bbIntHit = bld.addBlock(parReg);
  let bbOuterNext = bld.addBlock(parReg);
  let bbExit = bld.addBlock(reg);

  bld.positionAtBlock(bbEntry);
  relJmp(bld, bbEntry, bbOuterCond);

  bld.positionAtBlock(bbOuterCond);
  let iOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, iSlot), eCount);
  relBr(bld, bbOuterCond, iOk, bbOuterBody, bbExit);

  bld.positionAtBlock(bbOuterBody);
  let ei = relLdSlot(bld, iSlot);
  relStSlot(bld, xSlot, relLdI32At(bld, ePtr, ei, 8, 0));
  relStSlot(bld, ySlot, relLdI32At(bld, ePtr, ei, 8, 4));
  relStSlot(bld, loSlot, relConstI32(bld, 0));
  relStSlot(bld, hiSlot, eCount);
  relJmp(bld, bbOuterBody, bbBsYCond);

  bld.positionAtBlock(bbBsYCond);
  let yBsOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, loSlot), relLdSlot(bld, hiSlot));
  relBr(bld, bbBsYCond, yBsOk, bbBsYBody, bbBsXInit);

  bld.positionAtBlock(bbBsYBody);
  let loY = relLdSlot(bld, loSlot);
  let hiY = relLdSlot(bld, hiSlot);
  let midY = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, loY, hiY), relConstI32(bld, 1));
  let uMidY = relLdI32At(bld, ePtr, midY, 8, 0);
  let yLt = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, uMidY, relLdSlot(bld, ySlot));
  relBr(bld, bbBsYBody, yLt, bbBsYUp, bbBsYDown);

  bld.positionAtBlock(bbBsYUp);
  let midY2 = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, loSlot), relLdSlot(bld, hiSlot)), relConstI32(bld, 1));
  relStSlot(bld, loSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, midY2, relConstI32(bld, 1)));
  relJmp(bld, bbBsYUp, bbBsYCond);

  bld.positionAtBlock(bbBsYDown);
  let midY3 = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, loSlot), relLdSlot(bld, hiSlot)), relConstI32(bld, 1));
  relStSlot(bld, hiSlot, midY3);
  relJmp(bld, bbBsYDown, bbBsYCond);

  bld.positionAtBlock(bbBsXInit);
  relStSlot(bld, pySlot, relLdSlot(bld, loSlot));
  relStSlot(bld, loSlot, relConstI32(bld, 0));
  relStSlot(bld, hiSlot, eCount);
  relJmp(bld, bbBsXInit, bbBsXCond);

  bld.positionAtBlock(bbBsXCond);
  let xBsOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, loSlot), relLdSlot(bld, hiSlot));
  relBr(bld, bbBsXCond, xBsOk, bbBsXBody, bbIntCond);

  bld.positionAtBlock(bbBsXBody);
  let midX = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, loSlot), relLdSlot(bld, hiSlot)), relConstI32(bld, 1));
  let uMidX = relLdI32At(bld, ePtr, midX, 8, 0);
  let xLt = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, uMidX, relLdSlot(bld, xSlot));
  relBr(bld, bbBsXBody, xLt, bbBsXUp, bbBsXDown);

  bld.positionAtBlock(bbBsXUp);
  let midX2 = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, loSlot), relLdSlot(bld, hiSlot)), relConstI32(bld, 1));
  relStSlot(bld, loSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, midX2, relConstI32(bld, 1)));
  relJmp(bld, bbBsXUp, bbBsXCond);

  bld.positionAtBlock(bbBsXDown);
  let midX3 = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, loSlot), relLdSlot(bld, hiSlot)), relConstI32(bld, 1));
  relStSlot(bld, hiSlot, midX3);
  relJmp(bld, bbBsXDown, bbBsXCond);

  bld.positionAtBlock(bbIntCond);
  relStSlot(bld, pxSlot, relLdSlot(bld, loSlot));
  relJmp(bld, bbIntCond, bbIntCondX);

  bld.positionAtBlock(bbIntCondX);
  let pyIn = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, pySlot), eCount);
  relBr(bld, bbIntCondX, pyIn, bbIntCheckY, bbOuterNext);

  bld.positionAtBlock(bbIntCheckY);
  let pyU = relLdI32At(bld, ePtr, relLdSlot(bld, pySlot), 8, 0);
  let pyEq = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, pyU, relLdSlot(bld, ySlot));
  relBr(bld, bbIntCheckY, pyEq, bbIntCheckX, bbOuterNext);

  bld.positionAtBlock(bbIntCheckX);
  let pxIn = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, pxSlot), eCount);
  relBr(bld, bbIntCheckX, pxIn, bbIntCmp, bbOuterNext);

  bld.positionAtBlock(bbIntCmp);
  let pxU = relLdI32At(bld, ePtr, relLdSlot(bld, pxSlot), 8, 0);
  let pxEq = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, pxU, relLdSlot(bld, xSlot));
  relBr(bld, bbIntCmp, pxEq, bbIntCmpGt, bbOuterNext);

  bld.positionAtBlock(bbIntCmpGt);
  let zy = relLdI32At(bld, ePtr, relLdSlot(bld, pySlot), 8, 4);
  let zx = relLdI32At(bld, ePtr, relLdSlot(bld, pxSlot), 8, 4);
  let zLt = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, zy, zx);
  relBr(bld, bbIntCmpGt, zLt, bbIntIncY, bbIntIncX);

  bld.positionAtBlock(bbIntIncY);
  relStSlot(bld, pySlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, pySlot), relConstI32(bld, 1)));
  relJmp(bld, bbIntIncY, bbIntCondX);

  bld.positionAtBlock(bbIntIncX);
  let zy2 = relLdI32At(bld, ePtr, relLdSlot(bld, pySlot), 8, 4);
  let zx2 = relLdI32At(bld, ePtr, relLdSlot(bld, pxSlot), 8, 4);
  let zEq = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, zy2, zx2);
  let nextPx = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, pxSlot), relConstI32(bld, 1));
  relStSlot(bld, pxSlot, nextPx);
  relBr(bld, bbIntIncX, zEq, bbIntHit, bbIntCondX);

  bld.positionAtBlock(bbIntHit);
  relStSlot(bld, triSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, triSlot), relConstI32(bld, 1)));
  relStSlot(bld, pySlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, pySlot), relConstI32(bld, 1)));
  relJmp(bld, bbIntHit, bbIntCondX);

  bld.positionAtBlock(bbOuterNext);
  relStSlot(bld, iSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, iSlot), relConstI32(bld, 1)));
  relJmp(bld, bbOuterNext, bbOuterCond);

  bld.positionAtBlock(bbExit);
  bld.setTermRet(bbExit, relLdSlot(bld, triSlot));

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// 7.4: Compiled standoff overlap query over sorted (docId, start, end, id) spans (stride 16 B)
export function mirLowerStandoffOverlap(mod: MirModule, namePtr: usize, nameLen: i32): MirFunc {
  let pt = relAllocI32(7, TY_MIR_I32);
  unsafe { pt[0] = TY_MIR_PTR_U8; } unsafe { pt[5] = TY_MIR_PTR_U8; }
  let eff = EFF_MEM_READ | EFF_MEM_WRITE;
  let sig = relMakeSig(mod, pt, 7, TY_MIR_I32, eff);
  let fn = new MirFunc(-1, namePtr, nameLen, sig, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, eff);
  let bld = new MirBuilder(mod, fn);
  let reg = bld.addRegion(REG_REL, -1, eff, UNIF_WORKGROUP, 0);

  let bbEntry = bld.addBlock(reg);
  let spansPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let count = bld.addFuncParam(TY_MIR_I32);
  let docId = bld.addFuncParam(TY_MIR_I32);
  let qStart = bld.addFuncParam(TY_MIR_I32);
  let qEnd = bld.addFuncParam(TY_MIR_I32);
  let outIds = bld.addFuncParam(TY_MIR_PTR_U8);
  let maxOut = bld.addFuncParam(TY_MIR_I32);

  let loSlot = relI32Slot(mod, bld);
  let hiSlot = relI32Slot(mod, bld);
  let idxSlot = relI32Slot(mod, bld);
  let foundSlot = relI32Slot(mod, bld);

  relStSlot(bld, loSlot, relConstI32(bld, 0));
  relStSlot(bld, hiSlot, count);
  relStSlot(bld, foundSlot, relConstI32(bld, 0));

  let bbBsCond = bld.addBlock(reg);
  let bbBsBody = bld.addBlock(reg);
  let bbBsUp = bld.addBlock(reg);
  let bbBsDown = bld.addBlock(reg);
  let bbScanInit = bld.addBlock(reg);
  let bbScanCond = bld.addBlock(reg);
  let bbCheckDoc = bld.addBlock(reg);
  let bbCheckStart = bld.addBlock(reg);
  let bbCheckEnd = bld.addBlock(reg);
  let bbCheckMax = bld.addBlock(reg);
  let bbEmit = bld.addBlock(reg);
  let bbIncFound = bld.addBlock(reg);
  let bbScanNext = bld.addBlock(reg);
  let bbExit = bld.addBlock(reg);

  bld.positionAtBlock(bbEntry);
  relJmp(bld, bbEntry, bbBsCond);

  bld.positionAtBlock(bbBsCond);
  let bsOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, loSlot), relLdSlot(bld, hiSlot));
  relBr(bld, bbBsCond, bsOk, bbBsBody, bbScanInit);

  bld.positionAtBlock(bbBsBody);
  let mid = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, loSlot), relLdSlot(bld, hiSlot)), relConstI32(bld, 1));
  let mDoc = relLdI32At(bld, spansPtr, mid, 16, 0);
  let lt = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, mDoc, docId);
  relBr(bld, bbBsBody, lt, bbBsUp, bbBsDown);

  bld.positionAtBlock(bbBsUp);
  let mid2 = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, loSlot), relLdSlot(bld, hiSlot)), relConstI32(bld, 1));
  relStSlot(bld, loSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, mid2, relConstI32(bld, 1)));
  relJmp(bld, bbBsUp, bbBsCond);

  bld.positionAtBlock(bbBsDown);
  let mid3 = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, loSlot), relLdSlot(bld, hiSlot)), relConstI32(bld, 1));
  relStSlot(bld, hiSlot, mid3);
  relJmp(bld, bbBsDown, bbBsCond);

  bld.positionAtBlock(bbScanInit);
  relStSlot(bld, idxSlot, relLdSlot(bld, loSlot));
  relJmp(bld, bbScanInit, bbScanCond);

  bld.positionAtBlock(bbScanCond);
  let inRange = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, idxSlot), count);
  relBr(bld, bbScanCond, inRange, bbCheckDoc, bbExit);

  bld.positionAtBlock(bbCheckDoc);
  let sDoc = relLdI32At(bld, spansPtr, relLdSlot(bld, idxSlot), 16, 0);
  let docEq = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, sDoc, docId);
  relBr(bld, bbCheckDoc, docEq, bbCheckStart, bbExit);

  bld.positionAtBlock(bbCheckStart);
  let spS = relLdI32At(bld, spansPtr, relLdSlot(bld, idxSlot), 16, 4);
  let stOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, spS, qEnd);
  relBr(bld, bbCheckStart, stOk, bbCheckEnd, bbExit);

  bld.positionAtBlock(bbCheckEnd);
  let spE = relLdI32At(bld, spansPtr, relLdSlot(bld, idxSlot), 16, 8);
  let enOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGT, 0 as i64, 0, spE, qStart);
  relBr(bld, bbCheckEnd, enOk, bbCheckMax, bbScanNext);

  bld.positionAtBlock(bbCheckMax);
  let canW = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, foundSlot), maxOut);
  relBr(bld, bbCheckMax, canW, bbEmit, bbIncFound);

  bld.positionAtBlock(bbEmit);
  let spId = relLdI32At(bld, spansPtr, relLdSlot(bld, idxSlot), 16, 12);
  relStI32At(bld, outIds, relLdSlot(bld, foundSlot), 4, 0, spId);
  relJmp(bld, bbEmit, bbIncFound);

  bld.positionAtBlock(bbIncFound);
  relStSlot(bld, foundSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, foundSlot), relConstI32(bld, 1)));
  relJmp(bld, bbIncFound, bbScanNext);

  bld.positionAtBlock(bbScanNext);
  relStSlot(bld, idxSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, idxSlot), relConstI32(bld, 1)));
  relJmp(bld, bbScanNext, bbScanCond);

  bld.positionAtBlock(bbExit);
  bld.setTermRet(bbExit, relLdSlot(bld, foundSlot));

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// 7.5: Compiled monotone min-plus shortest-path fixpoint over nNodes x nNodes i32 matrix.
// Returns number of fixpoint iterations until convergence.
export function mirLowerRelShortestPathFixpoint(mod: MirModule, namePtr: usize, nameLen: i32): MirFunc {
  let pt = relAllocI32(2, TY_MIR_I32);
  unsafe { pt[1] = TY_MIR_PTR_U8; }
  let eff = EFF_MEM_READ | EFF_MEM_WRITE;
  let sig = relMakeSig(mod, pt, 2, TY_MIR_I32, eff);
  let fn = new MirFunc(-1, namePtr, nameLen, sig, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, eff);
  let bld = new MirBuilder(mod, fn);
  let reg = bld.addRegion(REG_REL, -1, eff, UNIF_WORKGROUP, 0);

  let bbEntry = bld.addBlock(reg);
  let nNodes = bld.addFuncParam(TY_MIR_I32);
  let distPtr = bld.addFuncParam(TY_MIR_PTR_U8);

  let changedSlot = relI32Slot(mod, bld);
  let iterSlot = relI32Slot(mod, bld);
  let iSlot = relI32Slot(mod, bld);
  let kSlot = relI32Slot(mod, bld);
  let jSlot = relI32Slot(mod, bld);
  let dikSlot = relI32Slot(mod, bld);

  relStSlot(bld, changedSlot, relConstI32(bld, 1));
  relStSlot(bld, iterSlot, relConstI32(bld, 0));

  let bbLoopCond = bld.addBlock(reg);
  let bbLoopBody = bld.addBlock(reg);
  let bbICond = bld.addBlock(reg);
  let bbIBody = bld.addBlock(reg);
  let bbKCond = bld.addBlock(reg);
  let bbKBody = bld.addBlock(reg);
  let bbJInit = bld.addBlock(reg);
  let bbJCond = bld.addBlock(reg);
  let bbJBody = bld.addBlock(reg);
  let bbRelax = bld.addBlock(reg);
  let bbUpdate = bld.addBlock(reg);
  let bbJNext = bld.addBlock(reg);
  let bbKNext = bld.addBlock(reg);
  let bbINext = bld.addBlock(reg);
  let bbExit = bld.addBlock(reg);

  bld.positionAtBlock(bbEntry);
  relJmp(bld, bbEntry, bbLoopCond);

  bld.positionAtBlock(bbLoopCond);
  let keep = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGT, 0 as i64, 0, relLdSlot(bld, changedSlot), relConstI32(bld, 0));
  relBr(bld, bbLoopCond, keep, bbLoopBody, bbExit);

  bld.positionAtBlock(bbLoopBody);
  relStSlot(bld, changedSlot, relConstI32(bld, 0));
  relStSlot(bld, iterSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, iterSlot), relConstI32(bld, 1)));
  relStSlot(bld, iSlot, relConstI32(bld, 0));
  relJmp(bld, bbLoopBody, bbICond);

  bld.positionAtBlock(bbICond);
  let iOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, iSlot), nNodes);
  relBr(bld, bbICond, iOk, bbIBody, bbLoopCond);

  bld.positionAtBlock(bbIBody);
  relStSlot(bld, kSlot, relConstI32(bld, 0));
  relJmp(bld, bbIBody, bbKCond);

  bld.positionAtBlock(bbKCond);
  let kOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, kSlot), nNodes);
  relBr(bld, bbKCond, kOk, bbKBody, bbINext);

  bld.positionAtBlock(bbKBody);
  let rowI = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, iSlot), nNodes);
  let idxIK = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, rowI, relLdSlot(bld, kSlot));
  let dik = relLdI32At(bld, distPtr, idxIK, 4, 0);
  relStSlot(bld, dikSlot, dik);
  let dikFin = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, dik, relConstI32(bld, REL_INF));
  relBr(bld, bbKBody, dikFin, bbJInit, bbKNext);

  bld.positionAtBlock(bbJInit);
  relStSlot(bld, jSlot, relConstI32(bld, 0));
  relJmp(bld, bbJInit, bbJCond);

  bld.positionAtBlock(bbJCond);
  let jOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, relLdSlot(bld, jSlot), nNodes);
  relBr(bld, bbJCond, jOk, bbJBody, bbKNext);

  bld.positionAtBlock(bbJBody);
  let rowK = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, kSlot), nNodes);
  let idxKJ = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, rowK, relLdSlot(bld, jSlot));
  let dkj = relLdI32At(bld, distPtr, idxKJ, 4, 0);
  let dkjFin = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, dkj, relConstI32(bld, REL_INF));
  relBr(bld, bbJBody, dkjFin, bbRelax, bbJNext);

  bld.positionAtBlock(bbRelax);
  let rowI2 = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, iSlot), nNodes);
  let idxIJ = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, rowI2, relLdSlot(bld, jSlot));
  let rowK2 = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, kSlot), nNodes);
  let idxKJ2 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, rowK2, relLdSlot(bld, jSlot));
  let curIJ = relLdI32At(bld, distPtr, idxIJ, 4, 0);
  let cand = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, dikSlot), relLdI32At(bld, distPtr, idxKJ2, 4, 0));
  let better = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, cand, curIJ);
  relBr(bld, bbRelax, better, bbUpdate, bbJNext);

  bld.positionAtBlock(bbUpdate);
  let rowI3 = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, iSlot), nNodes);
  let idxIJ2 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, rowI3, relLdSlot(bld, jSlot));
  let rowK3 = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, kSlot), nNodes);
  let idxKJ3 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, rowK3, relLdSlot(bld, jSlot));
  let cand2 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, dikSlot), relLdI32At(bld, distPtr, idxKJ3, 4, 0));
  relStI32At(bld, distPtr, idxIJ2, 4, 0, cand2);
  relStSlot(bld, changedSlot, relConstI32(bld, 1));
  relJmp(bld, bbUpdate, bbJNext);

  bld.positionAtBlock(bbJNext);
  relStSlot(bld, jSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, jSlot), relConstI32(bld, 1)));
  relJmp(bld, bbJNext, bbJCond);

  bld.positionAtBlock(bbKNext);
  relStSlot(bld, kSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, kSlot), relConstI32(bld, 1)));
  relJmp(bld, bbKNext, bbKCond);

  bld.positionAtBlock(bbINext);
  relStSlot(bld, iSlot, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, relLdSlot(bld, iSlot), relConstI32(bld, 1)));
  relJmp(bld, bbINext, bbICond);

  bld.positionAtBlock(bbExit);
  bld.setTermRet(bbExit, relLdSlot(bld, iterSlot));

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}
