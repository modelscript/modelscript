// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Constraint Type Reasoner connecting SAT, Octagon, & Interval Taxonomy.
import { stdAlloc } from "../alloc/arena";
import { octAddDiff, octAddLower, octAddUpper, octClose, octNew, octUpperBound } from "./octagon";
import { satAddClause, satNew, satSolve } from "./sat";
import { taxAddSubtype, taxComputeIntervals, taxIsSubtype, taxNew } from "./taxonomy";

export struct TypeReasoner {
  satPtr: usize;
  octPtr: usize;
  taxPtr: usize;
}

export function reasonerNew(numBools: i32, numInts: i32, maxClasses: i32): usize {
  let rp: usize = stdAlloc(sizeof(TypeReasoner));
  let r: TypeReasoner = changetype<TypeReasoner>(rp);
  r.satPtr = satNew(numBools);
  r.octPtr = octNew(numInts);
  r.taxPtr = taxNew(maxClasses);
  return rp;
}

export function reasonerAddBoolClause(rPtr: usize, litsPtr: ptr<i32>, len: i32): bool {
  if (rPtr == 0) return false;
  return satAddClause(changetype<TypeReasoner>(rPtr).satPtr, litsPtr, len);
}

export function reasonerAddUpper(rPtr: usize, v: i32, c: i32): void {
  if (rPtr == 0) return;
  octAddUpper(changetype<TypeReasoner>(rPtr).octPtr, v, c);
}

export function reasonerAddLower(rPtr: usize, v: i32, c: i32): void {
  if (rPtr == 0) return;
  octAddLower(changetype<TypeReasoner>(rPtr).octPtr, v, c);
}

export function reasonerAddDiff(rPtr: usize, v: i32, u: i32, c: i32): void {
  if (rPtr == 0) return;
  octAddDiff(changetype<TypeReasoner>(rPtr).octPtr, v, u, c);
}

export function reasonerAddSubtype(rPtr: usize, parentId: i32, childId: i32): bool {
  if (rPtr == 0) return false;
  return taxAddSubtype(changetype<TypeReasoner>(rPtr).taxPtr, parentId, childId);
}

export function reasonerCheckConsistent(rPtr: usize): bool {
  if (rPtr == 0) return false;
  let r: TypeReasoner = changetype<TypeReasoner>(rPtr);
  taxComputeIntervals(r.taxPtr);
  if (!octClose(r.octPtr)) return false;
  if (satSolve(r.satPtr) != 1) return false;
  return true;
}

export function reasonerCheckSubtype(rPtr: usize, childId: i32, parentId: i32): bool {
  if (rPtr == 0) return false;
  return taxIsSubtype(changetype<TypeReasoner>(rPtr).taxPtr, childId, parentId);
}

export function reasonerUpperBound(rPtr: usize, v: i32): i32 {
  if (rPtr == 0) return 1000000000;
  return octUpperBound(changetype<TypeReasoner>(rPtr).octPtr, v);
}
