// SPDX-License-Identifier: AGPL-3.0-or-later
// Pre-Order Interval Taxonomy Encoding for O(1) Polymorphic Subtyping.
// Stage-0 compatible (no generics, class records, strictly unsafe-audited).
import { knAllocI32 } from "./support";

export newtype TaxClassId = i32;

export enum TaxonomyRelation {
  Unrelated = 0,
  Subtype = 1,
  Supertype = 2,
  Equal = 3,
}

export class TaxonomyIndex {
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

  addSubtype(parentId: i32, childId: i32): bool {
    unsafe {
      return taxAddSubtype(this as usize, parentId, childId);
    }
  }

  computeIntervals(): void {
    unsafe {
      taxComputeIntervals(this as usize);
    }
  }

  isSubtype(childId: i32, parentId: i32): bool {
    unsafe {
      return taxIsSubtype(this as usize, childId, parentId);
    }
  }

  relation(a: i32, b: i32): TaxonomyRelation {
    if (a == b && a >= 0) return 3 as TaxonomyRelation;
    let sub: bool = false;
    let sup: bool = false;
    unsafe {
      sub = taxIsSubtype(this as usize, a, b);
      sup = taxIsSubtype(this as usize, b, a);
    }
    if (sub && sup) return 3 as TaxonomyRelation;
    if (sub) return 1 as TaxonomyRelation;
    if (sup) return 2 as TaxonomyRelation;
    return 0 as TaxonomyRelation;
  }
}

export class Taxonomy {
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

  asIndex(): TaxonomyIndex {
    unsafe {
      return this as TaxonomyIndex;
    }
  }

  addSubtype(parentId: i32, childId: i32): bool {
    unsafe {
      return taxAddSubtype(this as usize, parentId, childId);
    }
  }

  computeIntervals(): void {
    unsafe {
      taxComputeIntervals(this as usize);
    }
  }

  isSubtype(childId: i32, parentId: i32): bool {
    unsafe {
      return taxIsSubtype(this as usize, childId, parentId);
    }
  }

  relation(a: i32, b: i32): TaxonomyRelation {
    unsafe {
      return (this as TaxonomyIndex).relation(a, b);
    }
  }
}

export function taxNew(maxClasses: i32): usize {
  let mc: i32 = maxClasses if maxClasses > 0 else 64;
  let ec: i32 = mc * 4;
  let t = new TaxonomyIndex();
  t.maxClasses = mc;
  t.edgeCap = ec;
  t.edgeCount = 0;
  unsafe {
    t.edgeParents = knAllocI32(ec) as usize;
    t.edgeChildren = knAllocI32(ec) as usize;
    t.hasParentPtr = knAllocI32(mc) as usize;
    t.definedPtr = knAllocI32(mc) as usize;
    t.lowPtr = knAllocI32(mc) as usize;
    t.highPtr = knAllocI32(mc) as usize;
    t.visitedPtr = knAllocI32(mc) as usize;
    return t as usize;
  }
}

export function taxAddSubtype(taxPtr: usize, parentId: i32, childId: i32): bool {
  if (taxPtr == 0) return false;
  unsafe {
    let t = taxPtr as TaxonomyIndex;
    if (parentId < 0 || childId < 0 || parentId >= t.maxClasses || childId >= t.maxClasses) return false;
    let def = t.definedPtr as i32*;
    let hp = t.hasParentPtr as i32*;
    def[parentId] = 1;
    def[childId] = 1;
    hp[childId] = 1;

    let ep = t.edgeParents as i32*;
    let ec = t.edgeChildren as i32*;
    for (let i: i32 = 0; i < t.edgeCount; i += 1) {
      if (ep[i] == parentId && ec[i] == childId) return true;
    }
    if (t.edgeCount >= t.edgeCap) return false;
    ep[t.edgeCount] = parentId;
    ec[t.edgeCount] = childId;
    t.edgeCount += 1;
    return true;
  }
}

function taxDfs(t: TaxonomyIndex, clsId: i32, counterPtr: i32*): void {
  unsafe {
    let vis = t.visitedPtr as i32*;
    if (vis[clsId] != 0) return;
    vis[clsId] = 1;

    let lo = t.lowPtr as i32*;
    let hi = t.highPtr as i32*;
    let c0: i32 = counterPtr[0];
    lo[clsId] = c0;
    counterPtr[0] = c0 + 1;

    let ep = t.edgeParents as i32*;
    let ec = t.edgeChildren as i32*;
    for (let i: i32 = 0; i < t.edgeCount; i += 1) {
      if (ep[i] == clsId) {
        taxDfs(t, ec[i], counterPtr);
      }
    }

    let c1: i32 = counterPtr[0];
    hi[clsId] = c1;
    counterPtr[0] = c1 + 1;
  }
}

export function taxComputeIntervals(taxPtr: usize): void {
  if (taxPtr == 0) return;
  unsafe {
    let t = taxPtr as TaxonomyIndex;
    let vis = t.visitedPtr as i32*;
    let lo = t.lowPtr as i32*;
    let hi = t.highPtr as i32*;
    let def = t.definedPtr as i32*;
    let hp = t.hasParentPtr as i32*;

    for (let i: i32 = 0; i < t.maxClasses; i += 1) {
      vis[i] = 0;
      lo[i] = 0;
      hi[i] = 0;
    }

    let counterPtr: i32* = knAllocI32(2);
    counterPtr[0] = 1;

    for (let i: i32 = 0; i < t.maxClasses; i += 1) {
      if (def[i] != 0 && hp[i] == 0) {
        taxDfs(t, i, counterPtr);
      }
    }
    for (let i: i32 = 0; i < t.maxClasses; i += 1) {
      if (def[i] != 0 && vis[i] == 0) {
        taxDfs(t, i, counterPtr);
      }
    }
  }
}

export function taxIsSubtype(taxPtr: usize, childId: i32, parentId: i32): bool {
  if (taxPtr == 0) return false;
  unsafe {
    let t = taxPtr as TaxonomyIndex;
    if (childId < 0 || parentId < 0 || childId >= t.maxClasses || parentId >= t.maxClasses) return false;
    let lo = t.lowPtr as i32*;
    let hi = t.highPtr as i32*;
    if (lo[parentId] <= 0 || lo[childId] <= 0) return false;
    return lo[parentId] <= lo[childId] && hi[childId] <= hi[parentId];
  }
}
