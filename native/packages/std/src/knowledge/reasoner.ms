// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Constraint Type Reasoner connecting SAT, Octagon, & Interval Taxonomy.
// Stage-0 compatible (no generics, class records, strictly unsafe-audited).
import { octAddDiff, octAddLower, octAddUpper, octClose, octNew, octUpperBound } from "./verify-lite";
import { satAddClause, satNew, satSolve } from "./verify-lite";
import { taxAddSubtype, taxComputeIntervals, taxIsSubtype, taxNew } from "./taxonomy";

export class TypeReasoner {
  satPtr: usize;
  octPtr: usize;
  taxPtr: usize;

  addBoolClause(litsPtr: i32*, len: i32): bool {
    unsafe {
      return reasonerAddBoolClause(this as usize, litsPtr, len);
    }
  }

  addUpper(v: i32, c: i32): void {
    unsafe {
      reasonerAddUpper(this as usize, v, c);
    }
  }

  addLower(v: i32, c: i32): void {
    unsafe {
      reasonerAddLower(this as usize, v, c);
    }
  }

  addDiff(v: i32, u: i32, c: i32): void {
    unsafe {
      reasonerAddDiff(this as usize, v, u, c);
    }
  }

  addSubtype(parentId: i32, childId: i32): bool {
    unsafe {
      return reasonerAddSubtype(this as usize, parentId, childId);
    }
  }

  checkConsistent(): bool {
    unsafe {
      return reasonerCheckConsistent(this as usize);
    }
  }

  checkSubtype(childId: i32, parentId: i32): bool {
    unsafe {
      return reasonerCheckSubtype(this as usize, childId, parentId);
    }
  }

  upperBound(v: i32): i32 {
    unsafe {
      return reasonerUpperBound(this as usize, v);
    }
  }
}

export function reasonerNew(numBools: i32, numInts: i32, maxClasses: i32): usize {
  let r = new TypeReasoner();
  r.satPtr = satNew(numBools);
  r.octPtr = octNew(numInts);
  r.taxPtr = taxNew(maxClasses);
  unsafe {
    return r as usize;
  }
}

export function reasonerAddBoolClause(rPtr: usize, litsPtr: i32*, len: i32): bool {
  if (rPtr == 0) return false;
  unsafe {
    return satAddClause((rPtr as TypeReasoner).satPtr, litsPtr, len);
  }
}

export function reasonerAddUpper(rPtr: usize, v: i32, c: i32): void {
  if (rPtr == 0) return;
  unsafe {
    octAddUpper((rPtr as TypeReasoner).octPtr, v, c);
  }
}

export function reasonerAddLower(rPtr: usize, v: i32, c: i32): void {
  if (rPtr == 0) return;
  unsafe {
    octAddLower((rPtr as TypeReasoner).octPtr, v, c);
  }
}

export function reasonerAddDiff(rPtr: usize, v: i32, u: i32, c: i32): void {
  if (rPtr == 0) return;
  unsafe {
    octAddDiff((rPtr as TypeReasoner).octPtr, v, u, c);
  }
}

export function reasonerAddSubtype(rPtr: usize, parentId: i32, childId: i32): bool {
  if (rPtr == 0) return false;
  unsafe {
    return taxAddSubtype((rPtr as TypeReasoner).taxPtr, parentId, childId);
  }
}

export function reasonerCheckConsistent(rPtr: usize): bool {
  if (rPtr == 0) return false;
  unsafe {
    let r = rPtr as TypeReasoner;
    taxComputeIntervals(r.taxPtr);
    if (!octClose(r.octPtr)) return false;
    if (satSolve(r.satPtr) != 1) return false;
    return true;
  }
}

export function reasonerCheckSubtype(rPtr: usize, childId: i32, parentId: i32): bool {
  if (rPtr == 0) return false;
  unsafe {
    return taxIsSubtype((rPtr as TypeReasoner).taxPtr, childId, parentId);
  }
}

export function reasonerUpperBound(rPtr: usize, v: i32): i32 {
  if (rPtr == 0) return 1000000000;
  unsafe {
    return octUpperBound((rPtr as TypeReasoner).octPtr, v);
  }
}
