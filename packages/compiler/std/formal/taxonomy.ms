// SPDX-License-Identifier: AGPL-3.0-or-later
// Pre-Order Interval Taxonomy Encoding for O(1) Polymorphic Subtyping.
import { stdAlloc } from "../alloc/arena";

export newtype TaxClassId = i32;

export enum TaxonomyRelation {
  Unrelated = 0,
  Subtype = 1,
  Supertype = 2,
  Equal = 3,
}

export struct TaxonomyIndex {
  maxClasses: i32;
  edgeCap: i32;
  edgeCount: i32;
  edgeParents: usize;
  edgeChildren: usize;
  hasParentPtr: usize;
  definedPtr: usize;
  lowPtr: usize;
  highPtr: usize;
  visitedPtr: usize;

  fn create(maxClasses: i32): ptr<TaxonomyIndex> {
    return taxNew(maxClasses) as ptr<TaxonomyIndex>;
  }

  fn addSubtype(self: ptr<TaxonomyIndex>, parentId: i32, childId: i32): bool {
    return taxAddSubtype(self as usize, parentId, childId);
  }

  fn computeIntervals(self: ptr<TaxonomyIndex>): void {
    taxComputeIntervals(self as usize);
  }

  fn isSubtype(self: ptr<TaxonomyIndex>, childId: i32, parentId: i32): bool {
    return taxIsSubtype(self as usize, childId, parentId);
  }

  fn relation(self: ptr<TaxonomyIndex>, a: i32, b: i32): TaxonomyRelation {
    if (a == b && a >= 0) return 3 as TaxonomyRelation;
    let sub: bool = taxIsSubtype(self as usize, a, b);
    let sup: bool = taxIsSubtype(self as usize, b, a);
    if (sub && sup) return 3 as TaxonomyRelation;
    if (sub) return 1 as TaxonomyRelation;
    if (sup) return 2 as TaxonomyRelation;
    return 0 as TaxonomyRelation;
  }
}

export struct Taxonomy {
  maxClasses: i32;
  edgeCap: i32;
  edgeCount: i32;
  edgeParents: usize;
  edgeChildren: usize;
  hasParentPtr: usize;
  definedPtr: usize;
  lowPtr: usize;
  highPtr: usize;
  visitedPtr: usize;

  fn create(maxClasses: i32): ptr<Taxonomy> {
    return taxNew(maxClasses) as ptr<Taxonomy>;
  }

  fn asIndex(self: ptr<Taxonomy>): ptr<TaxonomyIndex> {
    return self as ptr<TaxonomyIndex>;
  }

  fn addSubtype(self: ptr<Taxonomy>, parentId: i32, childId: i32): bool {
    return taxAddSubtype(self as usize, parentId, childId);
  }

  fn computeIntervals(self: ptr<Taxonomy>): void {
    taxComputeIntervals(self as usize);
  }

  fn isSubtype(self: ptr<Taxonomy>, childId: i32, parentId: i32): bool {
    return taxIsSubtype(self as usize, childId, parentId);
  }

  fn relation(self: ptr<Taxonomy>, a: i32, b: i32): TaxonomyRelation {
    return (self as ptr<TaxonomyIndex>).relation(a, b);
  }
}

export function taxNew(maxClasses: i32): usize {
  let mc: i32 = maxClasses > 0 ? maxClasses : 64;
  let ec: i32 = mc * 4;
  let tp: usize = stdAlloc(sizeof(TaxonomyIndex));
  let t: TaxonomyIndex = changetype<TaxonomyIndex>(tp);
  t.maxClasses = mc;
  t.edgeCap = ec;
  t.edgeCount = 0;
  t.edgeParents = stdAlloc(ec * 4);
  t.edgeChildren = stdAlloc(ec * 4);
  t.hasParentPtr = stdAlloc(mc * 4);
  t.definedPtr = stdAlloc(mc * 4);
  t.lowPtr = stdAlloc(mc * 4);
  t.highPtr = stdAlloc(mc * 4);
  t.visitedPtr = stdAlloc(mc * 4);
  return tp;
}

export function taxAddSubtype(taxPtr: usize, parentId: i32, childId: i32): bool {
  if (taxPtr == 0) return false;
  let t: TaxonomyIndex = changetype<TaxonomyIndex>(taxPtr);
  if (parentId < 0 || childId < 0 || parentId >= t.maxClasses || childId >= t.maxClasses) return false;
  let def: ptr<i32> = t.definedPtr as ptr<i32>;
  let hp: ptr<i32> = t.hasParentPtr as ptr<i32>;
  def[parentId] = 1;
  def[childId] = 1;
  hp[childId] = 1;

  let ep: ptr<i32> = t.edgeParents as ptr<i32>;
  let ec: ptr<i32> = t.edgeChildren as ptr<i32>;
  for (let i: i32 = 0; i < t.edgeCount; i++) {
    if (ep[i] == parentId && ec[i] == childId) return true;
  }
  if (t.edgeCount >= t.edgeCap) return false;
  ep[t.edgeCount] = parentId;
  ec[t.edgeCount] = childId;
  t.edgeCount += 1;
  return true;
}

function taxDfs(t: TaxonomyIndex, clsId: i32, counterPtr: ptr<i32>): void {
  let vis: ptr<i32> = t.visitedPtr as ptr<i32>;
  if (vis[clsId] != 0) return;
  vis[clsId] = 1;

  let lo: ptr<i32> = t.lowPtr as ptr<i32>;
  let hi: ptr<i32> = t.highPtr as ptr<i32>;
  let c0: i32 = counterPtr[0];
  lo[clsId] = c0;
  counterPtr[0] = c0 + 1;

  let ep: ptr<i32> = t.edgeParents as ptr<i32>;
  let ec: ptr<i32> = t.edgeChildren as ptr<i32>;
  for (let i: i32 = 0; i < t.edgeCount; i++) {
    if (ep[i] == clsId) {
      taxDfs(t, ec[i], counterPtr);
    }
  }

  let c1: i32 = counterPtr[0];
  hi[clsId] = c1;
  counterPtr[0] = c1 + 1;
}

export function taxComputeIntervals(taxPtr: usize): void {
  if (taxPtr == 0) return;
  let t: TaxonomyIndex = changetype<TaxonomyIndex>(taxPtr);
  let vis: ptr<i32> = t.visitedPtr as ptr<i32>;
  let lo: ptr<i32> = t.lowPtr as ptr<i32>;
  let hi: ptr<i32> = t.highPtr as ptr<i32>;
  let def: ptr<i32> = t.definedPtr as ptr<i32>;
  let hp: ptr<i32> = t.hasParentPtr as ptr<i32>;

  for (let i: i32 = 0; i < t.maxClasses; i++) {
    vis[i] = 0;
    lo[i] = 0;
    hi[i] = 0;
  }

  let counterPtr: ptr<i32> = stdAlloc(8) as ptr<i32>;
  counterPtr[0] = 1;

  for (let i: i32 = 0; i < t.maxClasses; i++) {
    if (def[i] != 0 && hp[i] == 0) {
      taxDfs(t, i, counterPtr);
    }
  }
  for (let i: i32 = 0; i < t.maxClasses; i++) {
    if (def[i] != 0 && vis[i] == 0) {
      taxDfs(t, i, counterPtr);
    }
  }
}

export function taxIsSubtype(taxPtr: usize, childId: i32, parentId: i32): bool {
  if (taxPtr == 0) return false;
  let t: TaxonomyIndex = changetype<TaxonomyIndex>(taxPtr);
  if (childId < 0 || parentId < 0 || childId >= t.maxClasses || parentId >= t.maxClasses) return false;
  let lo: ptr<i32> = t.lowPtr as ptr<i32>;
  let hi: ptr<i32> = t.highPtr as ptr<i32>;
  if (lo[parentId] <= 0 || lo[childId] <= 0) return false;
  return lo[parentId] <= lo[childId] && hi[childId] <= hi[parentId];
}
