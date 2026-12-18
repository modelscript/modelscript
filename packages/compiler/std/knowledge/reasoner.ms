// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Constraint Type Reasoner connecting SAT, Octagon, & Interval Taxonomy.
import { stdAlloc } from "../alloc/arena";
import { octAddDiff, octAddLower, octAddUpper, octClose, octNew, octUpperBound } from "../verify/octagon";
import { satAddClause, satNew, satSolve } from "../verify/sat";
import { taxAddSubtype, taxComputeIntervals, taxIsSubtype, taxNew } from "./taxonomy";

export struct TypeReasoner {
  satPtr: usize;
  octPtr: usize;
  taxPtr: usize;

  create(numBools: i32, numInts: i32, maxClasses: i32): ptr<TypeReasoner> {
    return reasonerNew(numBools, numInts, maxClasses) as ptr<TypeReasoner>;
  }

  addBoolClause(litsPtr: ptr<i32>, len: i32): bool {
    return reasonerAddBoolClause(this as usize, litsPtr, len);
  }

  addUpper(v: i32, c: i32): void {
    reasonerAddUpper(this as usize, v, c);
  }

  addLower(v: i32, c: i32): void {
    reasonerAddLower(this as usize, v, c);
  }

  addDiff(v: i32, u: i32, c: i32): void {
    reasonerAddDiff(this as usize, v, u, c);
  }

  addSubtype(parentId: i32, childId: i32): bool {
    return reasonerAddSubtype(this as usize, parentId, childId);
  }

  checkConsistent(): bool {
    return reasonerCheckConsistent(this as usize);
  }

  checkSubtype(childId: i32, parentId: i32): bool {
    return reasonerCheckSubtype(this as usize, childId, parentId);
  }

  upperBound(v: i32): i32 {
    return reasonerUpperBound(this as usize, v);
  }
}

export function reasonerNew(numBools: i32, numInts: i32, maxClasses: i32): usize {
  let rp: usize = stdAlloc(sizeof(TypeReasoner));
  let r: TypeReasoner = (rp as TypeReasoner);
  r.satPtr = satNew(numBools);
  r.octPtr = octNew(numInts);
  r.taxPtr = taxNew(maxClasses);
  return rp;
}

export function reasonerAddBoolClause(rPtr: usize, litsPtr: ptr<i32>, len: i32): bool {
  if (rPtr == 0) return false;
  return satAddClause((rPtr as TypeReasoner).satPtr, litsPtr, len);
}

export function reasonerAddUpper(rPtr: usize, v: i32, c: i32): void {
  if (rPtr == 0) return;
  octAddUpper((rPtr as TypeReasoner).octPtr, v, c);
}

export function reasonerAddLower(rPtr: usize, v: i32, c: i32): void {
  if (rPtr == 0) return;
  octAddLower((rPtr as TypeReasoner).octPtr, v, c);
}

export function reasonerAddDiff(rPtr: usize, v: i32, u: i32, c: i32): void {
  if (rPtr == 0) return;
  octAddDiff((rPtr as TypeReasoner).octPtr, v, u, c);
}

export function reasonerAddSubtype(rPtr: usize, parentId: i32, childId: i32): bool {
  if (rPtr == 0) return false;
  return taxAddSubtype((rPtr as TypeReasoner).taxPtr, parentId, childId);
}

export function reasonerCheckConsistent(rPtr: usize): bool {
  if (rPtr == 0) return false;
  let r: TypeReasoner = (rPtr as TypeReasoner);
  taxComputeIntervals(r.taxPtr);
  if (!octClose(r.octPtr)) return false;
  if (satSolve(r.satPtr) != 1) return false;
  return true;
}

export function reasonerCheckSubtype(rPtr: usize, childId: i32, parentId: i32): bool {
  if (rPtr == 0) return false;
  return taxIsSubtype((rPtr as TypeReasoner).taxPtr, childId, parentId);
}

export function reasonerUpperBound(rPtr: usize, v: i32): i32 {
  if (rPtr == 0) return 1000000000;
  return octUpperBound((rPtr as TypeReasoner).octPtr, v);
}
