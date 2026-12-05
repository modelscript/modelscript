// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Separation-Logic / 3-Valued Shape Analysis Domain.
 *
 * Implements a symbolic-heap separation logic abstract domain with inductive
 * list segment (`lseg`) and doubly-linked list segment (`dlseg`) predicates,
 * materialization (unfolding), canonicalization/widening (folding), dereference
 * safety checking, bi-abduction, acyclicity/reachability queries, and
 * doubly-linked pointer symmetry verification.
 *
 * Academic Citations:
 *   - Reynolds, J. C. (2002). "Separation logic: A logic for shared mutable data
 *     structures." LICS 2002, pp. 55–74.
 *   - Berdine, J., Calcagno, C., & O'Hearn, P. W. (2005). "Symbolic execution
 *     with separation logic." APLAS 2005, LNCS 3780, pp. 52–68.
 *   - Calcagno, C., Distefano, D., O'Hearn, P. W., & Yang, H. (2011).
 *     "Compositional shape analysis by means of bi-abduction." JACM 58(6).
 *   - Sagiv, M., Reps, T., & Wilhelm, R. (2002). "Parametric shape analysis via
 *     3-valued logic." ACM TOPLAS 24(3), pp. 217–298.
 */

import type { AbstractDomain } from "@modelscript/runtime";

export const NULL_PTR = "NULL";
const MAX_WIDEN_DISJUNCTS = 8;

/** Pure (stack/aliasing/nullity) constraint in a symbolic heap. */
export type PureConstraint =
  | { readonly kind: "eq"; readonly lhs: string; readonly rhs: string }
  | { readonly kind: "neq"; readonly lhs: string; readonly rhs: string }
  | { readonly kind: "nonNull"; readonly varName: string }
  | { readonly kind: "isNull"; readonly varName: string };

/** Spatial atom in a symbolic heap (combined via separating conjunction `*`). */
export type SpatialAtom =
  | {
      readonly kind: "pts";
      readonly varName: string;
      readonly fields: Record<string, string>;
    }
  | {
      readonly kind: "lseg";
      readonly head: string;
      readonly tail: string;
      readonly nextField: string;
      readonly minLength: number;
    }
  | {
      readonly kind: "dlseg";
      readonly head: string;
      readonly tail: string;
      readonly next: string;
      readonly prev: string;
      readonly nextField: string;
      readonly prevField: string;
      readonly minLength: number;
    };

/** Conjunction of pure constraints and separating-conjunction spatial atoms. */
export interface SymbolicHeap {
  pure: PureConstraint[];
  spatial: SpatialAtom[];
}

/** Disjunctive shape-analysis abstract state. */
export class ShapeState {
  public readonly disjuncts: SymbolicHeap[];
  public readonly isBottomState: boolean;
  public readonly isTopState: boolean;

  constructor(disjuncts: SymbolicHeap[] = [], isBottomState = false, isTopState = false) {
    if (isBottomState) {
      this.disjuncts = [];
      this.isBottomState = true;
      this.isTopState = false;
      return;
    }
    if (isTopState) {
      this.disjuncts = [];
      this.isBottomState = false;
      this.isTopState = true;
      return;
    }

    const consistent: SymbolicHeap[] = [];
    for (const heap of disjuncts) {
      const canon = canonicalizeHeap(heap);
      if (canon !== null) {
        consistent.push(canon);
      }
    }

    if (consistent.length === 0) {
      this.disjuncts = [];
      this.isBottomState = true;
      this.isTopState = false;
    } else {
      this.disjuncts = consistent;
      this.isBottomState = false;
      this.isTopState = false;
    }
  }

  /** Creates the bottom (⊥ / unreachable) state. */
  static bottom(): ShapeState {
    return new ShapeState([], true, false);
  }

  /** Creates the top (⊤ / unconstrained) state. */
  static top(): ShapeState {
    return new ShapeState([], false, true);
  }

  /** Creates the empty-heap (`emp`) state. */
  static empty(): ShapeState {
    return new ShapeState([{ pure: [], spatial: [] }], false, false);
  }

  /** Creates a ShapeState from one or more symbolic heaps, pruning inconsistent ones. */
  static fromHeaps(heaps: readonly SymbolicHeap[]): ShapeState {
    return new ShapeState(heaps.map(cloneHeap), false, false);
  }

  isBottom(): boolean {
    return this.isBottomState || (!this.isTopState && this.disjuncts.length === 0);
  }

  isTop(): boolean {
    return !this.isBottomState && this.isTopState;
  }

  clone(): ShapeState {
    if (this.isBottomState) return ShapeState.bottom();
    if (this.isTopState) return ShapeState.top();
    return new ShapeState(this.disjuncts.map(cloneHeap), false, false);
  }
}

export interface DerefSafetyResult {
  readonly safe: boolean;
  readonly mayBeNull: boolean;
  readonly definiteNull: boolean;
  readonly mayBeDanglingOrMissing: boolean;
  readonly missingField: boolean;
  readonly reason: string;
}

export interface BiAbductionResult {
  readonly entailed: boolean;
  readonly nullDerefRisk: boolean;
  readonly feasible: boolean;
  readonly antiFrame: SymbolicHeap;
  readonly precondition: SymbolicHeap;
  readonly freshVars: readonly string[];
  readonly reason: string;
}

export interface DoublyLinkedViolation {
  readonly kind:
    | "missing-backlink"
    | "mismatched-backlink"
    | "mismatched-forward-link"
    | "dlseg-boundary-mismatch"
    | "null-link-conflict";
  readonly node: string;
  readonly expected: string;
  readonly actual: string | undefined;
  readonly message: string;
}

export interface DoublyLinkedSymmetryReport {
  readonly symmetric: boolean;
  readonly violations: readonly DoublyLinkedViolation[];
}

// ---------------------------------------------------------------------------
// Internal helpers: cloning, pure equivalence closure, consistency
// ---------------------------------------------------------------------------

function normalizeVarName(name: string): string {
  return name === "null" || name === "NULL" ? NULL_PTR : name;
}

function clonePureConstraint(c: PureConstraint): PureConstraint {
  switch (c.kind) {
    case "eq":
      return { kind: "eq", lhs: normalizeVarName(c.lhs), rhs: normalizeVarName(c.rhs) };
    case "neq":
      return { kind: "neq", lhs: normalizeVarName(c.lhs), rhs: normalizeVarName(c.rhs) };
    case "nonNull":
      return { kind: "nonNull", varName: normalizeVarName(c.varName) };
    case "isNull":
      return { kind: "isNull", varName: normalizeVarName(c.varName) };
  }
}

function cloneSpatialAtom(atom: SpatialAtom): SpatialAtom {
  switch (atom.kind) {
    case "pts": {
      const fields: Record<string, string> = {};
      for (const [k, v] of Object.entries(atom.fields)) {
        fields[k] = normalizeVarName(v);
      }
      return {
        kind: "pts",
        varName: normalizeVarName(atom.varName),
        fields,
      };
    }
    case "lseg":
      return {
        kind: "lseg",
        head: normalizeVarName(atom.head),
        tail: normalizeVarName(atom.tail),
        nextField: atom.nextField,
        minLength: Math.max(0, atom.minLength),
      };
    case "dlseg":
      return {
        kind: "dlseg",
        head: normalizeVarName(atom.head),
        tail: normalizeVarName(atom.tail),
        next: normalizeVarName(atom.next),
        prev: normalizeVarName(atom.prev),
        nextField: atom.nextField,
        prevField: atom.prevField,
        minLength: Math.max(0, atom.minLength),
      };
  }
}

export function cloneHeap(heap: SymbolicHeap): SymbolicHeap {
  return {
    pure: heap.pure.map(clonePureConstraint),
    spatial: heap.spatial.map(cloneSpatialAtom),
  };
}

interface PureClosure {
  readonly parent: Map<string, string>;
  readonly nonNullReps: Set<string>;
  readonly neqPairs: Set<string>;
  readonly consistent: boolean;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function findRep(parent: Map<string, string>, x: string): string {
  const norm = normalizeVarName(x);
  if (!parent.has(norm)) {
    parent.set(norm, norm);
  }
  let cur = norm;
  while (true) {
    const p = parent.get(cur);
    if (p === undefined || p === cur) break;
    cur = p;
  }
  let walk = norm;
  while (walk !== cur) {
    const nxt = parent.get(walk);
    parent.set(walk, cur);
    if (nxt === undefined) break;
    walk = nxt;
  }
  return cur;
}

function unionReps(parent: Map<string, string>, a: string, b: string): void {
  const ra = findRep(parent, a);
  const rb = findRep(parent, b);
  if (ra === rb) return;
  if (ra === NULL_PTR) {
    parent.set(rb, ra);
  } else if (rb === NULL_PTR) {
    parent.set(ra, rb);
  } else if (ra < rb) {
    parent.set(rb, ra);
  } else {
    parent.set(ra, rb);
  }
}

function buildPureClosure(heap: SymbolicHeap): PureClosure {
  const parent = new Map<string, string>();
  parent.set(NULL_PTR, NULL_PTR);

  for (const c of heap.pure) {
    if (c.kind === "eq") {
      unionReps(parent, c.lhs, c.rhs);
    } else if (c.kind === "isNull") {
      unionReps(parent, c.varName, NULL_PTR);
    }
  }

  // Merge implied equalities from length-0 segments co-located with allocated heads.
  let changed = true;
  while (changed) {
    changed = false;
    const allocatedHeads = new Set<string>();
    for (const atom of heap.spatial) {
      if (atom.kind === "pts") {
        allocatedHeads.add(findRep(parent, atom.varName));
      } else if (atom.kind === "lseg" && atom.minLength >= 1) {
        allocatedHeads.add(findRep(parent, atom.head));
      } else if (atom.kind === "dlseg" && atom.minLength >= 1) {
        allocatedHeads.add(findRep(parent, atom.head));
      }
    }
    for (const atom of heap.spatial) {
      if (atom.kind === "lseg" && atom.minLength === 0) {
        const rh = findRep(parent, atom.head);
        const rt = findRep(parent, atom.tail);
        if (rh !== rt && allocatedHeads.has(rh)) {
          unionReps(parent, rh, rt);
          changed = true;
        }
      }
    }
  }

  const nonNullVars: string[] = [];
  const neqRaw: Array<[string, string]> = [];

  for (const c of heap.pure) {
    if (c.kind === "nonNull") {
      nonNullVars.push(c.varName);
    } else if (c.kind === "neq") {
      neqRaw.push([c.lhs, c.rhs]);
    }
  }

  // Spatial atoms imply nonNull and disjointness.
  const ownedCells: string[] = [];
  for (const atom of heap.spatial) {
    if (atom.kind === "pts") {
      const r = findRep(parent, atom.varName);
      nonNullVars.push(r);
      ownedCells.push(r);
    } else if (atom.kind === "lseg" && atom.minLength >= 1) {
      const rh = findRep(parent, atom.head);
      const rt = findRep(parent, atom.tail);
      if (rh === rt) {
        return { parent, nonNullReps: new Set(), neqPairs: new Set(), consistent: false };
      }
      nonNullVars.push(rh);
      neqRaw.push([rh, rt]);
      ownedCells.push(rh);
    } else if (atom.kind === "dlseg" && atom.minLength >= 1) {
      const rh = findRep(parent, atom.head);
      const rt = findRep(parent, atom.tail);
      const rn = findRep(parent, atom.next);
      const rp = findRep(parent, atom.prev);
      nonNullVars.push(rh, rt);
      neqRaw.push([rh, rn], [rt, rp]);
      ownedCells.push(rh);
      if (atom.minLength >= 2) {
        if (rh === rt) {
          return { parent, nonNullReps: new Set(), neqPairs: new Set(), consistent: false };
        }
        neqRaw.push([rh, rt]);
        ownedCells.push(rt);
      }
    }
  }

  // Separating conjunction forbids two owned cells at the same representative address.
  const seenOwned = new Set<string>();
  for (const cell of ownedCells) {
    const rep = findRep(parent, cell);
    if (seenOwned.has(rep)) {
      return { parent, nonNullReps: new Set(), neqPairs: new Set(), consistent: false };
    }
    seenOwned.add(rep);
  }

  const nullRep = findRep(parent, NULL_PTR);
  const nonNullReps = new Set<string>();
  for (const v of nonNullVars) {
    const rep = findRep(parent, v);
    if (rep === nullRep) {
      return { parent, nonNullReps: new Set(), neqPairs: new Set(), consistent: false };
    }
    nonNullReps.add(rep);
  }

  const neqPairs = new Set<string>();
  for (const [a, b] of neqRaw) {
    const ra = findRep(parent, a);
    const rb = findRep(parent, b);
    if (ra === rb) {
      return { parent, nonNullReps: new Set(), neqPairs: new Set(), consistent: false };
    }
    if (ra === nullRep) {
      nonNullReps.add(rb);
    } else if (rb === nullRep) {
      nonNullReps.add(ra);
    } else {
      neqPairs.add(pairKey(ra, rb));
    }
  }

  // Pairwise disjointness among owned cells.
  for (let i = 0; i < ownedCells.length; i += 1) {
    const a = ownedCells[i];
    if (a === undefined) continue;
    const ra = findRep(parent, a);
    for (let j = i + 1; j < ownedCells.length; j += 1) {
      const b = ownedCells[j];
      if (b === undefined) continue;
      const rb = findRep(parent, b);
      neqPairs.add(pairKey(ra, rb));
    }
  }

  return { parent, nonNullReps, neqPairs, consistent: true };
}

function closureAreEqual(closure: PureClosure, a: string, b: string): boolean {
  return findRep(closure.parent, a) === findRep(closure.parent, b);
}

function closureIsNull(closure: PureClosure, v: string): boolean {
  return findRep(closure.parent, v) === findRep(closure.parent, NULL_PTR);
}

function closureIsNonNull(closure: PureClosure, v: string): boolean {
  return closure.nonNullReps.has(findRep(closure.parent, v));
}

function closureAreNeq(closure: PureClosure, a: string, b: string): boolean {
  const ra = findRep(closure.parent, a);
  const rb = findRep(closure.parent, b);
  if (ra === rb) return false;
  const nullRep = findRep(closure.parent, NULL_PTR);
  if (ra === nullRep) return closure.nonNullReps.has(rb);
  if (rb === nullRep) return closure.nonNullReps.has(ra);
  return closure.neqPairs.has(pairKey(ra, rb));
}

function pureKey(c: PureConstraint): string {
  switch (c.kind) {
    case "eq":
      return c.lhs < c.rhs ? `eq:${c.lhs}:${c.rhs}` : `eq:${c.rhs}:${c.lhs}`;
    case "neq":
      return c.lhs < c.rhs ? `neq:${c.lhs}:${c.rhs}` : `neq:${c.rhs}:${c.lhs}`;
    case "nonNull":
      return `nonNull:${c.varName}`;
    case "isNull":
      return `isNull:${c.varName}`;
  }
}

function spatialKey(atom: SpatialAtom): string {
  switch (atom.kind) {
    case "pts": {
      const entries = Object.entries(atom.fields)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join(",");
      return `pts:${atom.varName}:{${entries}}`;
    }
    case "lseg":
      return `lseg:${atom.head}:${atom.tail}:${atom.nextField}:${atom.minLength}`;
    case "dlseg":
      return `dlseg:${atom.head}:${atom.tail}:${atom.next}:${atom.prev}:${atom.nextField}:${atom.prevField}:${atom.minLength}`;
  }
}

function canonicalizeHeap(heap: SymbolicHeap): SymbolicHeap | null {
  const cloned = cloneHeap(heap);
  const closure = buildPureClosure(cloned);
  if (!closure.consistent) {
    return null;
  }

  const pureMap = new Map<string, PureConstraint>();
  for (const c of cloned.pure) {
    if (c.kind === "eq") {
      const lhs = normalizeVarName(c.lhs);
      const rhs = normalizeVarName(c.rhs);
      if (lhs === rhs) continue;
      const ordered = lhs < rhs ? { kind: "eq" as const, lhs, rhs } : { kind: "eq" as const, lhs: rhs, rhs: lhs };
      pureMap.set(pureKey(ordered), ordered);
    } else if (c.kind === "neq") {
      const lhs = findRep(closure.parent, c.lhs);
      const rhs = findRep(closure.parent, c.rhs);
      if (lhs === NULL_PTR) {
        const nn: PureConstraint = { kind: "nonNull", varName: rhs };
        pureMap.set(pureKey(nn), nn);
      } else if (rhs === NULL_PTR) {
        const nn: PureConstraint = { kind: "nonNull", varName: lhs };
        pureMap.set(pureKey(nn), nn);
      } else {
        const ordered = lhs < rhs ? { kind: "neq" as const, lhs, rhs } : { kind: "neq" as const, lhs: rhs, rhs: lhs };
        pureMap.set(pureKey(ordered), ordered);
      }
    } else if (c.kind === "isNull") {
      const eq: PureConstraint = { kind: "isNull", varName: normalizeVarName(c.varName) };
      pureMap.set(pureKey(eq), eq);
    } else {
      const nn: PureConstraint = { kind: "nonNull", varName: findRep(closure.parent, c.varName) };
      pureMap.set(pureKey(nn), nn);
    }
  }

  const spatial: SpatialAtom[] = [];
  for (const atom of cloned.spatial) {
    if (atom.kind === "lseg") {
      if (atom.minLength === 0 && closureAreEqual(closure, atom.head, atom.tail)) {
        continue;
      }
      spatial.push(atom);
    } else if (atom.kind === "dlseg") {
      if (
        atom.minLength === 0 &&
        closureAreEqual(closure, atom.head, atom.next) &&
        closureAreEqual(closure, atom.tail, atom.prev)
      ) {
        continue;
      }
      spatial.push(atom);
    } else {
      spatial.push(atom);
    }
  }

  const pure = [...pureMap.values()].sort((a, b) => pureKey(a).localeCompare(pureKey(b)));
  spatial.sort((a, b) => spatialKey(a).localeCompare(spatialKey(b)));
  return { pure, spatial };
}

function collectHeapVars(heap: SymbolicHeap): Set<string> {
  const vars = new Set<string>();
  for (const c of heap.pure) {
    if (c.kind === "eq" || c.kind === "neq") {
      vars.add(normalizeVarName(c.lhs));
      vars.add(normalizeVarName(c.rhs));
    } else {
      vars.add(normalizeVarName(c.varName));
    }
  }
  for (const atom of heap.spatial) {
    if (atom.kind === "pts") {
      vars.add(normalizeVarName(atom.varName));
      for (const target of Object.values(atom.fields)) {
        vars.add(normalizeVarName(target));
      }
    } else if (atom.kind === "lseg") {
      vars.add(normalizeVarName(atom.head));
      vars.add(normalizeVarName(atom.tail));
    } else {
      vars.add(normalizeVarName(atom.head));
      vars.add(normalizeVarName(atom.tail));
      vars.add(normalizeVarName(atom.next));
      vars.add(normalizeVarName(atom.prev));
    }
  }
  return vars;
}

function allocateFreshVar(heap: SymbolicHeap, prefix = "_fresh"): string {
  const existing = collectHeapVars(heap);
  let idx = 0;
  while (existing.has(`${prefix}_${idx}`)) {
    idx += 1;
  }
  return `${prefix}_${idx}`;
}

function isVariableReferencedOutside(
  heap: SymbolicHeap,
  varName: string,
  ignoreIndices: Set<number>,
  closure: PureClosure,
): boolean {
  const targetRep = findRep(closure.parent, varName);
  for (let i = 0; i < heap.spatial.length; i += 1) {
    if (ignoreIndices.has(i)) continue;
    const atom = heap.spatial[i];
    if (atom === undefined) continue;
    if (atom.kind === "pts") {
      if (findRep(closure.parent, atom.varName) === targetRep) return true;
      for (const dst of Object.values(atom.fields)) {
        if (findRep(closure.parent, dst) === targetRep) return true;
      }
    } else if (atom.kind === "lseg") {
      if (findRep(closure.parent, atom.head) === targetRep || findRep(closure.parent, atom.tail) === targetRep) {
        return true;
      }
    } else {
      if (
        findRep(closure.parent, atom.head) === targetRep ||
        findRep(closure.parent, atom.tail) === targetRep ||
        findRep(closure.parent, atom.next) === targetRep ||
        findRep(closure.parent, atom.prev) === targetRep
      ) {
        return true;
      }
    }
  }

  // Check if another named variable is explicitly aliased to varName.
  for (const c of heap.pure) {
    if (c.kind === "eq") {
      const rl = findRep(closure.parent, c.lhs);
      const rr = findRep(closure.parent, c.rhs);
      if (rl === targetRep && rr === targetRep && normalizeVarName(c.lhs) !== normalizeVarName(c.rhs)) {
        return true;
      }
    }
  }
  return false;
}

function filterOrphanPureConstraints(heap: SymbolicHeap, eliminatedVar: string): PureConstraint[] {
  const stillUsed = collectHeapVars({ pure: [], spatial: heap.spatial });
  const elimNorm = normalizeVarName(eliminatedVar);
  return heap.pure.filter((c) => {
    if (c.kind === "eq" || c.kind === "neq") {
      const lhs = normalizeVarName(c.lhs);
      const rhs = normalizeVarName(c.rhs);
      if ((lhs === elimNorm || rhs === elimNorm) && !stillUsed.has(elimNorm)) {
        return false;
      }
      return true;
    }
    const vn = normalizeVarName(c.varName);
    if (vn === elimNorm && !stillUsed.has(elimNorm)) {
      return false;
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// Core Shape Analysis Operations
// ---------------------------------------------------------------------------

/**
 * Materializes `lseg(head, tail)` matching `headVar` into empty (`head == tail`)
 * and non-empty (`head -> next: fresh * lseg(fresh, tail)` with `head != NULL`)
 * consistent disjuncts.
 */
export function unfoldListSeg(heap: SymbolicHeap, headVar: string): SymbolicHeap[] {
  const closure = buildPureClosure(heap);
  if (!closure.consistent) return [];

  const targetRep = findRep(closure.parent, headVar);
  const segIndex = heap.spatial.findIndex(
    (atom) => atom.kind === "lseg" && findRep(closure.parent, atom.head) === targetRep,
  );
  if (segIndex === -1) {
    const canon = canonicalizeHeap(heap);
    return canon !== null ? [canon] : [];
  }

  const seg = heap.spatial[segIndex];
  if (seg === undefined || seg.kind !== "lseg") {
    const canon = canonicalizeHeap(heap);
    return canon !== null ? [canon] : [];
  }

  const restSpatial = heap.spatial.filter((_, idx) => idx !== segIndex);
  const results: SymbolicHeap[] = [];

  // 1. Empty branch: head == tail (valid only when minLength === 0).
  if (seg.minLength === 0) {
    const emptyHeap: SymbolicHeap = {
      pure: [...heap.pure.map(clonePureConstraint), { kind: "eq", lhs: seg.head, rhs: seg.tail }],
      spatial: restSpatial.map(cloneSpatialAtom),
    };
    const canonEmpty = canonicalizeHeap(emptyHeap);
    if (canonEmpty !== null) {
      results.push(canonEmpty);
    }
  }

  // 2. Non-empty branch: head -> next: fresh * lseg(fresh, tail) with head != NULL and head != tail.
  const fresh = allocateFreshVar(heap);
  const nonEmptyHeap: SymbolicHeap = {
    pure: [
      ...heap.pure.map(clonePureConstraint),
      { kind: "nonNull", varName: seg.head },
      { kind: "neq", lhs: seg.head, rhs: seg.tail },
    ],
    spatial: [
      ...restSpatial.map(cloneSpatialAtom),
      { kind: "pts", varName: seg.head, fields: { [seg.nextField]: fresh } },
      {
        kind: "lseg",
        head: fresh,
        tail: seg.tail,
        nextField: seg.nextField,
        minLength: Math.max(0, seg.minLength - 1),
      },
    ],
  };
  const canonNonEmpty = canonicalizeHeap(nonEmptyHeap);
  if (canonNonEmpty !== null) {
    results.push(canonNonEmpty);
  }

  return results;
}

/**
 * Canonicalizes and folds/widens chains `a -> next: b * lseg(b, c)` and
 * `a -> next: b * b -> next: c` into `lseg(a, c)` for finite loop convergence.
 */
export function foldSymbolicHeap(heap: SymbolicHeap): SymbolicHeap {
  let current = cloneHeap(heap);
  let changed = true;

  while (changed) {
    changed = false;
    const closure = buildPureClosure(current);
    if (!closure.consistent) break;

    // Pass 1: Fold `a -> [nextField]: b * lseg(b, c, nextField, m)` into `lseg(a, c, nextField, m + 1)`.
    let foldedStep = false;
    for (let i = 0; i < current.spatial.length && !foldedStep; i += 1) {
      const aAtom = current.spatial[i];
      if (aAtom === undefined || aAtom.kind !== "pts") continue;

      for (let j = 0; j < current.spatial.length && !foldedStep; j += 1) {
        if (i === j) continue;
        const segAtom = current.spatial[j];
        if (segAtom === undefined || segAtom.kind !== "lseg") continue;

        const nextVal = aAtom.fields[segAtom.nextField];
        if (nextVal === undefined) continue;
        if (!closureAreEqual(closure, nextVal, segAtom.head)) continue;
        // Preserve cycles (a == c) rather than collapsing into a self-segment.
        if (closureAreEqual(closure, aAtom.varName, segAtom.tail)) continue;
        // Ensure intermediate node b is not shared by other atoms or named aliases.
        if (isVariableReferencedOutside(current, segAtom.head, new Set([i, j]), closure)) continue;

        const nextSpatial = current.spatial.filter((_, idx) => idx !== i && idx !== j);
        nextSpatial.push({
          kind: "lseg",
          head: aAtom.varName,
          tail: segAtom.tail,
          nextField: segAtom.nextField,
          minLength: segAtom.minLength + 1,
        });
        const nextHeap: SymbolicHeap = {
          pure: [...current.pure, { kind: "nonNull", varName: aAtom.varName }],
          spatial: nextSpatial,
        };
        nextHeap.pure = filterOrphanPureConstraints(nextHeap, segAtom.head);
        current = nextHeap;
        changed = true;
        foldedStep = true;
      }
    }
    if (foldedStep) continue;

    // Pass 2: Fold `a -> [nextField]: b * b -> [nextField]: c` into `lseg(a, c, nextField, 2)`.
    // Iterate from right-most pair when possible so multi-node chains collapse cleanly.
    for (let i = current.spatial.length - 1; i >= 0 && !foldedStep; i -= 1) {
      const aAtom = current.spatial[i];
      if (aAtom === undefined || aAtom.kind !== "pts") continue;

      for (let j = current.spatial.length - 1; j >= 0 && !foldedStep; j -= 1) {
        if (i === j) continue;
        const bAtom = current.spatial[j];
        if (bAtom === undefined || bAtom.kind !== "pts") continue;

        for (const [fieldName, midVal] of Object.entries(aAtom.fields)) {
          const endVal = bAtom.fields[fieldName];
          if (endVal === undefined) continue;
          if (!closureAreEqual(closure, midVal, bAtom.varName)) continue;
          // Do not fold a cycle `a -> b -> a` into a self-segment.
          if (closureAreEqual(closure, aAtom.varName, endVal)) continue;
          if (isVariableReferencedOutside(current, bAtom.varName, new Set([i, j]), closure)) continue;

          // Only fold when no dlseg relies on a different prevField on these nodes.
          const hasMatchingDlseg = current.spatial.some(
            (s) => s.kind === "dlseg" && (s.nextField === fieldName || s.prevField === fieldName),
          );
          if (hasMatchingDlseg) continue;

          const nextSpatial = current.spatial.filter((_, idx) => idx !== i && idx !== j);
          nextSpatial.push({
            kind: "lseg",
            head: aAtom.varName,
            tail: endVal,
            nextField: fieldName,
            minLength: 2,
          });
          const nextHeap: SymbolicHeap = {
            pure: [...current.pure, { kind: "nonNull", varName: aAtom.varName }],
            spatial: nextSpatial,
          };
          nextHeap.pure = filterOrphanPureConstraints(nextHeap, bAtom.varName);
          current = nextHeap;
          changed = true;
          foldedStep = true;
          break;
        }
      }
    }
    if (foldedStep) continue;

    // Pass 3: Fold `lseg(a, mid, nf, m1) * lseg(mid, c, nf, m2)` when `mid` is internal (`_fresh*`).
    for (let i = 0; i < current.spatial.length && !foldedStep; i += 1) {
      const s1 = current.spatial[i];
      if (s1 === undefined || s1.kind !== "lseg") continue;
      for (let j = 0; j < current.spatial.length && !foldedStep; j += 1) {
        if (i === j) continue;
        const s2 = current.spatial[j];
        if (s2 === undefined || s2.kind !== "lseg" || s1.nextField !== s2.nextField) continue;
        if (!closureAreEqual(closure, s1.tail, s2.head)) continue;
        if (!s1.tail.startsWith("_fresh")) continue;
        if (closureAreEqual(closure, s1.head, s2.tail)) continue;
        if (isVariableReferencedOutside(current, s1.tail, new Set([i, j]), closure)) continue;

        const nextSpatial = current.spatial.filter((_, idx) => idx !== i && idx !== j);
        nextSpatial.push({
          kind: "lseg",
          head: s1.head,
          tail: s2.tail,
          nextField: s1.nextField,
          minLength: s1.minLength + s2.minLength,
        });
        const nextHeap: SymbolicHeap = {
          pure: [...current.pure],
          spatial: nextSpatial,
        };
        nextHeap.pure = filterOrphanPureConstraints(nextHeap, s1.tail);
        current = nextHeap;
        changed = true;
        foldedStep = true;
      }
    }
  }

  return canonicalizeHeap(current) ?? current;
}

/**
 * Checks whether dereferencing `varName->field` is provably safe in `heap`.
 */
export function checkDerefSafety(heap: SymbolicHeap, varName: string, field = "next"): DerefSafetyResult {
  const closure = buildPureClosure(heap);
  if (!closure.consistent) {
    return {
      safe: true,
      mayBeNull: false,
      definiteNull: false,
      mayBeDanglingOrMissing: false,
      missingField: false,
      reason: "Unreachable (inconsistent) symbolic heap.",
    };
  }

  const rep = findRep(closure.parent, varName);
  if (closureIsNull(closure, rep)) {
    return {
      safe: false,
      mayBeNull: true,
      definiteNull: true,
      mayBeDanglingOrMissing: true,
      missingField: false,
      reason: `Definite NULL pointer dereference on '${varName}->${field}'.`,
    };
  }

  const visited = new Set<string>();
  return checkDerefSafetyRec(heap, closure, rep, varName, field, visited);
}

function checkDerefSafetyRec(
  heap: SymbolicHeap,
  closure: PureClosure,
  rep: string,
  origName: string,
  field: string,
  visited: Set<string>,
): DerefSafetyResult {
  if (closureIsNull(closure, rep)) {
    return {
      safe: false,
      mayBeNull: true,
      definiteNull: true,
      mayBeDanglingOrMissing: true,
      missingField: false,
      reason: `Dereference of '${origName}->${field}' can reach NULL.`,
    };
  }

  if (visited.has(rep)) {
    return {
      safe: false,
      mayBeNull: !closureIsNonNull(closure, rep),
      definiteNull: false,
      mayBeDanglingOrMissing: true,
      missingField: false,
      reason: `Unable to prove allocation for '${origName}->${field}'.`,
    };
  }
  visited.add(rep);

  // 1. Direct points-to cell.
  for (const atom of heap.spatial) {
    if (atom.kind === "pts" && findRep(closure.parent, atom.varName) === rep) {
      if (Object.prototype.hasOwnProperty.call(atom.fields, field)) {
        return {
          safe: true,
          mayBeNull: false,
          definiteNull: false,
          mayBeDanglingOrMissing: false,
          missingField: false,
          reason: `Allocated points-to cell '${atom.varName}' entails '${origName}->${field}'.`,
        };
      }
      return {
        safe: false,
        mayBeNull: false,
        definiteNull: false,
        mayBeDanglingOrMissing: false,
        missingField: true,
        reason: `Allocated cell '${atom.varName}' does not define field '${field}'.`,
      };
    }
  }

  // 2. Head of a doubly-linked list segment.
  for (const atom of heap.spatial) {
    if (atom.kind === "dlseg" && findRep(closure.parent, atom.head) === rep) {
      if (field === atom.nextField || field === atom.prevField) {
        if (atom.minLength >= 1 || closureAreNeq(closure, atom.head, atom.next)) {
          return {
            safe: true,
            mayBeNull: false,
            definiteNull: false,
            mayBeDanglingOrMissing: false,
            missingField: false,
            reason: `Non-empty dlseg from '${atom.head}' entails '${origName}->${field}'.`,
          };
        }
        const tailCheck = checkDerefSafetyRec(
          heap,
          closure,
          findRep(closure.parent, atom.next),
          atom.next,
          field,
          visited,
        );
        if (tailCheck.safe) {
          return {
            safe: true,
            mayBeNull: false,
            definiteNull: false,
            mayBeDanglingOrMissing: false,
            missingField: false,
            reason: `Both non-empty and empty dlseg branches entail '${origName}->${field}'.`,
          };
        }
        return tailCheck;
      }
    }
  }

  // 3. Head of a singly-linked list segment `lseg(head, tail)`.
  for (const atom of heap.spatial) {
    if (atom.kind === "lseg" && findRep(closure.parent, atom.head) === rep && atom.nextField === field) {
      if (atom.minLength >= 1 || closureAreNeq(closure, atom.head, atom.tail)) {
        return {
          safe: true,
          mayBeNull: false,
          definiteNull: false,
          mayBeDanglingOrMissing: false,
          missingField: false,
          reason: `Non-empty lseg(${atom.head}, ${atom.tail}) guarantees '${origName}->${field}' is allocated.`,
        };
      }
      // Possibly empty: safe iff the tail itself is safe to dereference for `field`.
      const tailRep = findRep(closure.parent, atom.tail);
      const tailResult = checkDerefSafetyRec(heap, closure, tailRep, atom.tail, field, visited);
      if (tailResult.safe) {
        return {
          safe: true,
          mayBeNull: false,
          definiteNull: false,
          mayBeDanglingOrMissing: false,
          missingField: false,
          reason: `lseg(${atom.head}, ${atom.tail}) with safe tail '${atom.tail}' proves '${origName}->${field}' safe.`,
        };
      }
      return {
        safe: false,
        mayBeNull: tailResult.mayBeNull || tailRep === findRep(closure.parent, NULL_PTR),
        definiteNull: false,
        mayBeDanglingOrMissing: true,
        missingField: tailResult.missingField,
        reason: `Possibly-empty lseg(${atom.head}, ${atom.tail}) can reach unsafe tail '${atom.tail}' when dereferencing '${origName}->${field}'.`,
      };
    }
  }

  const nonNull = closureIsNonNull(closure, rep);
  return {
    safe: false,
    mayBeNull: !nonNull,
    definiteNull: false,
    mayBeDanglingOrMissing: true,
    missingField: false,
    reason: `Pointer '${origName}' is not backed by an allocated spatial atom for field '${field}'.`,
  };
}

/**
 * Bi-abduces a membership/allocation precondition for `targetVar` against `heap`.
 *
 * When `targetVar` is already allocated (e.g., `lseg(head, target) * target -> next: rest`),
 * reports `entailed: true` with empty anti-frame.
 * When `targetVar` is not guaranteed reachable in a NULL-terminated `lseg(head, NULL)`,
 * flags `nullDerefRisk: true` and abduces `lseg(head, target) * target -> next: fresh`.
 */
export function biAbducePrecondition(heap: SymbolicHeap, targetVar: string, nextField = "next"): BiAbductionResult {
  const closure = buildPureClosure(heap);
  const targetNorm = normalizeVarName(targetVar);

  if (!closure.consistent) {
    return {
      entailed: false,
      nullDerefRisk: true,
      feasible: false,
      antiFrame: { pure: [], spatial: [] },
      precondition: cloneHeap(heap),
      freshVars: [],
      reason: "Input heap is inconsistent.",
    };
  }

  if (closureIsNull(closure, targetNorm)) {
    return {
      entailed: false,
      nullDerefRisk: true,
      feasible: false,
      antiFrame: { pure: [], spatial: [] },
      precondition: cloneHeap(heap),
      freshVars: [],
      reason: `Target '${targetVar}' is constrained to NULL; cannot abduce valid dereference precondition.`,
    };
  }

  const targetRep = findRep(closure.parent, targetNorm);

  // Check if targetVar is already guaranteed allocated.
  const derefCheck = checkDerefSafety(heap, targetNorm, nextField);
  if (derefCheck.safe) {
    return {
      entailed: true,
      nullDerefRisk: false,
      feasible: true,
      antiFrame: { pure: [], spatial: [] },
      precondition: cloneHeap(heap),
      freshVars: [],
      reason: `Dereference of '${targetVar}->${nextField}' is already entailed by the heap.`,
    };
  }

  // Look for a NULL-terminated lseg(head, NULL) to split at targetVar.
  const nullSegIdx = heap.spatial.findIndex(
    (atom) => atom.kind === "lseg" && atom.nextField === nextField && closureIsNull(closure, atom.tail),
  );

  const fresh = allocateFreshVar(heap, "_fresh");
  const targetPts: SpatialAtom = {
    kind: "pts",
    varName: targetNorm,
    fields: { [nextField]: fresh },
  };
  const nonNullTarget: PureConstraint = { kind: "nonNull", varName: targetNorm };

  if (nullSegIdx !== -1) {
    const nullSeg = heap.spatial[nullSegIdx];
    if (nullSeg !== undefined && nullSeg.kind === "lseg") {
      const splitSeg: SpatialAtom = {
        kind: "lseg",
        head: nullSeg.head,
        tail: targetNorm,
        nextField: nullSeg.nextField,
        minLength: 0,
      };
      const otherSpatial = heap.spatial.filter((_, idx) => idx !== nullSegIdx).map(cloneSpatialAtom);
      const precondition: SymbolicHeap = {
        pure: [...heap.pure.map(clonePureConstraint), nonNullTarget],
        spatial: [...otherSpatial, splitSeg, targetPts],
      };
      const antiFrame: SymbolicHeap = {
        pure: [nonNullTarget],
        spatial: [splitSeg, targetPts],
      };
      return {
        entailed: false,
        nullDerefRisk: true,
        feasible: true,
        antiFrame,
        precondition,
        freshVars: [fresh],
        reason: `Target '${targetVar}' is not guaranteed reachable in lseg(${nullSeg.head}, ${nullSeg.tail}); risks NULL dereference. Abduced membership precondition lseg(${nullSeg.head}, ${targetVar}) * ${targetVar} -> ${nextField}: ${fresh}.`,
      };
    }
  }

  // General case: targetVar is unallocated (not in a lseg(_, NULL) either).
  const hasPtsAtTarget = heap.spatial.some((a) => a.kind === "pts" && findRep(closure.parent, a.varName) === targetRep);
  if (hasPtsAtTarget) {
    // Missing field on existing pts.
    const nextSpatial = heap.spatial.map((a) => {
      const cloned = cloneSpatialAtom(a);
      if (cloned.kind === "pts" && findRep(closure.parent, cloned.varName) === targetRep) {
        cloned.fields[nextField] = fresh;
      }
      return cloned;
    });
    return {
      entailed: false,
      nullDerefRisk: false,
      feasible: true,
      antiFrame: { pure: [], spatial: [targetPts] },
      precondition: { pure: heap.pure.map(clonePureConstraint), spatial: nextSpatial },
      freshVars: [fresh],
      reason: `Added missing field '${nextField}' on '${targetVar}'.`,
    };
  }

  const antiFrame: SymbolicHeap = {
    pure: [nonNullTarget],
    spatial: [targetPts],
  };
  const precondition: SymbolicHeap = {
    pure: [...heap.pure.map(clonePureConstraint), nonNullTarget],
    spatial: [...heap.spatial.map(cloneSpatialAtom), targetPts],
  };
  return {
    entailed: false,
    nullDerefRisk: !closureIsNonNull(closure, targetNorm),
    feasible: true,
    antiFrame,
    precondition,
    freshVars: [fresh],
    reason: `Target '${targetVar}' is not guaranteed allocated; abduced ${targetVar} -> ${nextField}: ${fresh}.`,
  };
}

/**
 * Checks whether all spatial paths reachable from `rootVar` are acyclic.
 */
export function isAcyclic(heap: SymbolicHeap, rootVar: string, nextField?: string): boolean {
  const closure = buildPureClosure(heap);
  if (!closure.consistent) return true;

  const dlsegPrevFields = new Set<string>();
  let hasNextOrLseg = false;
  for (const atom of heap.spatial) {
    if (atom.kind === "dlseg") {
      dlsegPrevFields.add(atom.prevField);
      hasNextOrLseg = true;
    } else if (atom.kind === "lseg") {
      hasNextOrLseg = true;
    } else if (atom.kind === "pts") {
      if (Object.prototype.hasOwnProperty.call(atom.fields, "next")) {
        hasNextOrLseg = true;
      }
    }
  }

  interface Edge {
    readonly to: string;
    readonly nonEmpty: boolean;
  }

  const adj = new Map<string, Edge[]>();
  const addEdge = (from: string, to: string, nonEmpty: boolean): void => {
    const rf = findRep(closure.parent, from);
    const rt = findRep(closure.parent, to);
    if (closureIsNull(closure, rf) || closureIsNull(closure, rt)) return;
    const list = adj.get(rf);
    if (list !== undefined) {
      list.push({ to: rt, nonEmpty });
    } else {
      adj.set(rf, [{ to: rt, nonEmpty }]);
    }
  };

  for (const atom of heap.spatial) {
    if (atom.kind === "pts") {
      for (const [k, dst] of Object.entries(atom.fields)) {
        if (nextField !== undefined) {
          if (k === nextField) addEdge(atom.varName, dst, true);
        } else {
          if (dlsegPrevFields.has(k) || (hasNextOrLseg && k === "prev")) continue;
          addEdge(atom.varName, dst, true);
        }
      }
    } else if (atom.kind === "lseg") {
      if (nextField !== undefined && atom.nextField !== nextField) continue;
      const nonEmpty = atom.minLength >= 1 || closureAreNeq(closure, atom.head, atom.tail);
      if (findRep(closure.parent, atom.head) !== findRep(closure.parent, atom.tail) || nonEmpty) {
        addEdge(atom.head, atom.tail, nonEmpty);
      }
    } else {
      if (nextField !== undefined && atom.nextField !== nextField) continue;
      const nonEmpty = atom.minLength >= 1 || closureAreNeq(closure, atom.head, atom.next);
      if (atom.minLength >= 1) {
        addEdge(atom.head, atom.tail, true);
        addEdge(atom.tail, atom.next, true);
      } else if (findRep(closure.parent, atom.head) !== findRep(closure.parent, atom.next) || nonEmpty) {
        addEdge(atom.head, atom.next, nonEmpty);
      }
    }
  }

  const rootRep = findRep(closure.parent, rootVar);
  if (closureIsNull(closure, rootRep)) return true;

  // 0 = unvisited, 1 = on stack, 2 = done
  const state = new Map<string, number>();
  const stackNonEmptyCounts: boolean[] = [];
  const stackNodes: string[] = [];

  const dfs = (u: string): boolean => {
    state.set(u, 1);
    stackNodes.push(u);
    const edges = adj.get(u) ?? [];
    for (const edge of edges) {
      const vState = state.get(edge.to) ?? 0;
      if (vState === 1) {
        // Check whether the closed cycle has at least one guaranteed non-empty step.
        const idx = stackNodes.indexOf(edge.to);
        let cycleHasStep = edge.nonEmpty;
        for (let k = idx; k < stackNonEmptyCounts.length && !cycleHasStep; k += 1) {
          if (stackNonEmptyCounts[k]) cycleHasStep = true;
        }
        if (cycleHasStep) return false;
      } else if (vState === 0) {
        stackNonEmptyCounts.push(edge.nonEmpty);
        if (!dfs(edge.to)) return false;
        stackNonEmptyCounts.pop();
      }
    }
    stackNodes.pop();
    state.set(u, 2);
    return true;
  };

  return dfs(rootRep);
}

/**
 * Checks whether `toVar` is guaranteed reachable from `fromVar` across all concrete
 * heaps satisfying `heap`.
 */
export function isGuaranteedReachable(heap: SymbolicHeap, fromVar: string, toVar: string): boolean {
  const closure = buildPureClosure(heap);
  if (!closure.consistent) return false;

  const startRep = findRep(closure.parent, fromVar);
  const goalRep = findRep(closure.parent, toVar);
  if (startRep === goalRep) return true;
  if (closureIsNull(closure, startRep)) return false;

  const dlsegPrevFields = new Set<string>();
  let hasNextOrLseg = false;
  for (const atom of heap.spatial) {
    if (atom.kind === "dlseg") {
      dlsegPrevFields.add(atom.prevField);
      hasNextOrLseg = true;
    } else if (atom.kind === "lseg") {
      hasNextOrLseg = true;
    } else if (atom.kind === "pts" && Object.prototype.hasOwnProperty.call(atom.fields, "next")) {
      hasNextOrLseg = true;
    }
  }

  const adj = new Map<string, string[]>();
  const addEdge = (from: string, to: string): void => {
    const rf = findRep(closure.parent, from);
    const rt = findRep(closure.parent, to);
    const list = adj.get(rf);
    if (list !== undefined) {
      list.push(rt);
    } else {
      adj.set(rf, [rt]);
    }
  };

  for (const atom of heap.spatial) {
    if (atom.kind === "pts") {
      for (const [k, dst] of Object.entries(atom.fields)) {
        if (dlsegPrevFields.has(k) || (hasNextOrLseg && k === "prev")) continue;
        addEdge(atom.varName, dst);
      }
    } else if (atom.kind === "lseg") {
      addEdge(atom.head, atom.tail);
    } else {
      if (atom.minLength >= 1) {
        addEdge(atom.head, atom.tail);
        addEdge(atom.tail, atom.next);
      } else {
        addEdge(atom.head, atom.next);
      }
    }
  }

  const visited = new Set<string>([startRep]);
  const queue: string[] = [startRep];
  let headIdx = 0;
  while (headIdx < queue.length) {
    const cur = queue[headIdx];
    headIdx += 1;
    if (cur === undefined) continue;
    if (closureIsNull(closure, cur)) continue;

    const neighbors = adj.get(cur) ?? [];
    for (const nxt of neighbors) {
      if (nxt === goalRep) return true;
      if (!visited.has(nxt) && !closureIsNull(closure, nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return false;
}

/**
 * Verifies forward/backward pointer symmetry for doubly-linked list segments (`dlseg`)
 * and concrete `pts` cells, reporting any asymmetric links.
 */
export function verifyDoublyLinkedSymmetry(
  heap: SymbolicHeap,
  nextField = "next",
  prevField = "prev",
): DoublyLinkedSymmetryReport {
  const closure = buildPureClosure(heap);
  const violations: DoublyLinkedViolation[] = [];

  if (!closure.consistent) {
    return { symmetric: true, violations };
  }

  // Determine active field names from dlseg if present, falling back to defaults.
  const dlsegs = heap.spatial.filter((a): a is Extract<SpatialAtom, { kind: "dlseg" }> => a.kind === "dlseg");
  const activeNext = dlsegs[0]?.nextField ?? nextField;
  const activePrev = dlsegs[0]?.prevField ?? prevField;

  const ptsByRep = new Map<string, Extract<SpatialAtom, { kind: "pts" }>>();
  for (const atom of heap.spatial) {
    if (atom.kind === "pts") {
      ptsByRep.set(findRep(closure.parent, atom.varName), atom);
    }
  }

  const dlsegByHeadRep = new Map<string, Extract<SpatialAtom, { kind: "dlseg" }>>();
  for (const seg of dlsegs) {
    dlsegByHeadRep.set(findRep(closure.parent, seg.head), seg);
  }

  // 1. Concrete pts <-> pts symmetry.
  for (const atom of heap.spatial) {
    if (atom.kind !== "pts") continue;
    const nodeRep = findRep(closure.parent, atom.varName);

    const fwd = atom.fields[activeNext];
    if (fwd !== undefined && !closureIsNull(closure, fwd)) {
      const fwdRep = findRep(closure.parent, fwd);
      const fwdPts = ptsByRep.get(fwdRep);
      if (fwdPts !== undefined) {
        const back = fwdPts.fields[activePrev];
        if (back === undefined) {
          violations.push({
            kind: "missing-backlink",
            node: fwdPts.varName,
            expected: atom.varName,
            actual: undefined,
            message: `Node '${fwdPts.varName}' is missing '${activePrev}' back-pointer to '${atom.varName}'.`,
          });
        } else if (findRep(closure.parent, back) !== nodeRep) {
          violations.push({
            kind: "mismatched-backlink",
            node: fwdPts.varName,
            expected: atom.varName,
            actual: back,
            message: `Asymmetric link: '${atom.varName}.${activeNext} == ${fwdPts.varName}', but '${fwdPts.varName}.${activePrev} == ${back}' instead of '${atom.varName}'.`,
          });
        }
      }
    }

    const back = atom.fields[activePrev];
    if (back !== undefined && !closureIsNull(closure, back)) {
      const backRep = findRep(closure.parent, back);
      const backPts = ptsByRep.get(backRep);
      if (backPts !== undefined) {
        const fwdOfBack = backPts.fields[activeNext];
        if (fwdOfBack === undefined) {
          violations.push({
            kind: "mismatched-forward-link",
            node: backPts.varName,
            expected: atom.varName,
            actual: undefined,
            message: `Node '${backPts.varName}' is missing '${activeNext}' forward-pointer to '${atom.varName}'.`,
          });
        } else if (findRep(closure.parent, fwdOfBack) !== nodeRep) {
          violations.push({
            kind: "mismatched-forward-link",
            node: backPts.varName,
            expected: atom.varName,
            actual: fwdOfBack,
            message: `Asymmetric link: '${atom.varName}.${activePrev} == ${backPts.varName}', but '${backPts.varName}.${activeNext} == ${fwdOfBack}' instead of '${atom.varName}'.`,
          });
        }
      }
    }
  }

  // 2. dlseg internal and boundary symmetry.
  for (const seg of dlsegs) {
    if (seg.nextField === seg.prevField) {
      violations.push({
        kind: "dlseg-boundary-mismatch",
        node: seg.head,
        expected: `distinct ${seg.nextField} and ${seg.prevField}`,
        actual: seg.prevField,
        message: `dlseg(${seg.head}, ${seg.tail}) uses the same field '${seg.nextField}' for next and prev.`,
      });
    }

    const headRep = findRep(closure.parent, seg.head);
    const tailRep = findRep(closure.parent, seg.tail);
    const nextRep = findRep(closure.parent, seg.next);
    const prevRep = findRep(closure.parent, seg.prev);

    if (seg.minLength >= 1 && (closureIsNull(closure, headRep) || closureIsNull(closure, tailRep))) {
      violations.push({
        kind: "null-link-conflict",
        node: seg.head,
        expected: "non-NULL head and tail",
        actual: NULL_PTR,
        message: `Non-empty dlseg(${seg.head}, ${seg.tail}) has NULL endpoint.`,
      });
    }

    // Check forward successor `seg.next` if it is a concrete pts or adjacent dlseg.
    if (!closureIsNull(closure, nextRep)) {
      const nextPts = ptsByRep.get(nextRep);
      if (nextPts !== undefined) {
        const back = nextPts.fields[seg.prevField];
        if (back === undefined) {
          violations.push({
            kind: "missing-backlink",
            node: nextPts.varName,
            expected: seg.tail,
            actual: undefined,
            message: `Successor '${nextPts.varName}' of dlseg(${seg.head}, ${seg.tail}) lacks '${seg.prevField}' backlink.`,
          });
        } else {
          const backRep = findRep(closure.parent, back);
          const matchesTail = backRep === tailRep;
          const matchesEmptyPrev = seg.minLength === 0 && backRep === prevRep;
          if (!matchesTail && !matchesEmptyPrev) {
            violations.push({
              kind: "dlseg-boundary-mismatch",
              node: nextPts.varName,
              expected: seg.tail,
              actual: back,
              message: `Asymmetric dlseg boundary: '${nextPts.varName}.${seg.prevField} == ${back}', expected '${seg.tail}'.`,
            });
          }
        }
      }

      const nextDlseg = dlsegByHeadRep.get(nextRep);
      if (nextDlseg !== undefined && nextDlseg !== seg) {
        const p2Rep = findRep(closure.parent, nextDlseg.prev);
        if (seg.minLength >= 1 && nextDlseg.minLength >= 1 && p2Rep !== tailRep) {
          violations.push({
            kind: "dlseg-boundary-mismatch",
            node: nextDlseg.head,
            expected: seg.tail,
            actual: nextDlseg.prev,
            message: `Adjacent dlsegs asymmetric: dlseg(${nextDlseg.head}, ${nextDlseg.tail}).prev is '${nextDlseg.prev}', expected '${seg.tail}'.`,
          });
        }
      }
    }

    // Check backward predecessor `seg.prev` if it is a concrete pts.
    if (!closureIsNull(closure, prevRep)) {
      const prevPts = ptsByRep.get(prevRep);
      if (prevPts !== undefined) {
        const fwd = prevPts.fields[seg.nextField];
        if (fwd === undefined) {
          violations.push({
            kind: "mismatched-forward-link",
            node: prevPts.varName,
            expected: seg.head,
            actual: undefined,
            message: `Predecessor '${prevPts.varName}' of dlseg(${seg.head}, ${seg.tail}) lacks '${seg.nextField}' link.`,
          });
        } else {
          const fwdRep = findRep(closure.parent, fwd);
          const matchesHead = fwdRep === headRep;
          const matchesEmptyNext = seg.minLength === 0 && fwdRep === nextRep;
          if (!matchesHead && !matchesEmptyNext) {
            violations.push({
              kind: "dlseg-boundary-mismatch",
              node: prevPts.varName,
              expected: seg.head,
              actual: fwd,
              message: `Asymmetric dlseg boundary: '${prevPts.varName}.${seg.nextField} == ${fwd}', expected '${seg.head}'.`,
            });
          }
        }
      }
    }

    // Check if any pts node points into seg.head via nextField or seg.tail via prevField.
    if (seg.minLength >= 1) {
      for (const atom of heap.spatial) {
        if (atom.kind !== "pts") continue;
        const ptsFwd = atom.fields[seg.nextField];
        if (ptsFwd !== undefined && findRep(closure.parent, ptsFwd) === headRep) {
          if (findRep(closure.parent, atom.varName) !== prevRep) {
            violations.push({
              kind: "dlseg-boundary-mismatch",
              node: seg.head,
              expected: atom.varName,
              actual: seg.prev,
              message: `Asymmetric dlseg entry: '${atom.varName}.${seg.nextField} == ${seg.head}', but dlseg.prev is '${seg.prev}'.`,
            });
          }
        }
        const ptsBack = atom.fields[seg.prevField];
        if (ptsBack !== undefined && findRep(closure.parent, ptsBack) === tailRep) {
          if (findRep(closure.parent, atom.varName) !== nextRep) {
            violations.push({
              kind: "dlseg-boundary-mismatch",
              node: seg.tail,
              expected: atom.varName,
              actual: seg.next,
              message: `Asymmetric dlseg exit: '${atom.varName}.${seg.prevField} == ${seg.tail}', but dlseg.next is '${seg.next}'.`,
            });
          }
        }
      }
    }
  }

  return {
    symmetric: violations.length === 0,
    violations,
  };
}

// ---------------------------------------------------------------------------
// Heap Entailment (h1 |- h2) and Meet Helpers
// ---------------------------------------------------------------------------

function pureEntailed(closure1: PureClosure, c: PureConstraint): boolean {
  switch (c.kind) {
    case "eq":
      return closureAreEqual(closure1, c.lhs, c.rhs);
    case "isNull":
      return closureIsNull(closure1, c.varName);
    case "nonNull":
      return closureIsNonNull(closure1, c.varName);
    case "neq":
      return closureAreNeq(closure1, c.lhs, c.rhs);
  }
}

function matchSpatialAtoms(
  spatial1: readonly SpatialAtom[],
  spatial2: readonly SpatialAtom[],
  used: boolean[],
  closure1: PureClosure,
  idx2: number,
): boolean {
  if (idx2 === spatial2.length) {
    // Remaining unused atoms in h1 must all be possibly-empty with equal endpoints.
    for (let i = 0; i < spatial1.length; i += 1) {
      if (used[i]) continue;
      const rem = spatial1[i];
      if (rem === undefined) continue;
      if (rem.kind === "pts") return false;
      if (rem.kind === "lseg") {
        if (rem.minLength >= 1 || !closureAreEqual(closure1, rem.head, rem.tail)) return false;
      }
      if (rem.kind === "dlseg") {
        if (
          rem.minLength >= 1 ||
          !closureAreEqual(closure1, rem.head, rem.next) ||
          !closureAreEqual(closure1, rem.tail, rem.prev)
        ) {
          return false;
        }
      }
    }
    return true;
  }

  const target = spatial2[idx2];
  if (target === undefined) return false;

  if (target.kind === "pts") {
    const targetRep = findRep(closure1.parent, target.varName);
    const targetKeys = Object.keys(target.fields);
    for (let i = 0; i < spatial1.length; i += 1) {
      if (used[i]) continue;
      const cand = spatial1[i];
      if (cand === undefined || cand.kind !== "pts") continue;
      if (findRep(closure1.parent, cand.varName) !== targetRep) continue;
      const candKeys = Object.keys(cand.fields);
      if (candKeys.length !== targetKeys.length) continue;

      let fieldsMatch = true;
      for (const k of targetKeys) {
        const tv = target.fields[k];
        const cv = cand.fields[k];
        if (tv === undefined || cv === undefined || !closureAreEqual(closure1, cv, tv)) {
          fieldsMatch = false;
          break;
        }
      }
      if (!fieldsMatch) continue;

      used[i] = true;
      if (matchSpatialAtoms(spatial1, spatial2, used, closure1, idx2 + 1)) return true;
      used[i] = false;
    }
    return false;
  }

  if (target.kind === "lseg") {
    const headRep = findRep(closure1.parent, target.head);
    const tailRep = findRep(closure1.parent, target.tail);

    if (target.minLength === 0 && headRep === tailRep) {
      if (matchSpatialAtoms(spatial1, spatial2, used, closure1, idx2 + 1)) return true;
    }

    // Try direct matching first, then chain consumption.
    for (let i = 0; i < spatial1.length; i += 1) {
      if (used[i]) continue;
      const cand = spatial1[i];
      if (
        cand !== undefined &&
        cand.kind === "lseg" &&
        cand.nextField === target.nextField &&
        findRep(closure1.parent, cand.head) === headRep &&
        findRep(closure1.parent, cand.tail) === tailRep &&
        cand.minLength >= target.minLength
      ) {
        used[i] = true;
        if (matchSpatialAtoms(spatial1, spatial2, used, closure1, idx2 + 1)) return true;
        used[i] = false;
      }
    }

    // Backtracking chain consumption from headRep to tailRep.
    return consumeChainAndContinue(
      spatial1,
      spatial2,
      used,
      closure1,
      headRep,
      tailRep,
      target.nextField,
      target.minLength,
      new Set(),
      idx2,
    );
  }

  // dlseg matching
  const headRep = findRep(closure1.parent, target.head);
  const tailRep = findRep(closure1.parent, target.tail);
  const nextRep = findRep(closure1.parent, target.next);
  const prevRep = findRep(closure1.parent, target.prev);

  if (target.minLength === 0 && headRep === nextRep && tailRep === prevRep) {
    if (matchSpatialAtoms(spatial1, spatial2, used, closure1, idx2 + 1)) return true;
  }

  for (let i = 0; i < spatial1.length; i += 1) {
    if (used[i]) continue;
    const cand = spatial1[i];
    if (cand === undefined) continue;
    if (
      cand.kind === "dlseg" &&
      cand.nextField === target.nextField &&
      cand.prevField === target.prevField &&
      findRep(closure1.parent, cand.head) === headRep &&
      findRep(closure1.parent, cand.tail) === tailRep &&
      findRep(closure1.parent, cand.next) === nextRep &&
      findRep(closure1.parent, cand.prev) === prevRep &&
      cand.minLength >= target.minLength
    ) {
      used[i] = true;
      if (matchSpatialAtoms(spatial1, spatial2, used, closure1, idx2 + 1)) return true;
      used[i] = false;
    } else if (
      cand.kind === "pts" &&
      target.minLength <= 1 &&
      findRep(closure1.parent, cand.varName) === headRep &&
      headRep === tailRep
    ) {
      const fNext = cand.fields[target.nextField];
      const fPrev = cand.fields[target.prevField];
      if (
        fNext !== undefined &&
        fPrev !== undefined &&
        findRep(closure1.parent, fNext) === nextRep &&
        findRep(closure1.parent, fPrev) === prevRep
      ) {
        used[i] = true;
        if (matchSpatialAtoms(spatial1, spatial2, used, closure1, idx2 + 1)) return true;
        used[i] = false;
      }
    }
  }

  return false;
}

function consumeChainAndContinue(
  spatial1: readonly SpatialAtom[],
  spatial2: readonly SpatialAtom[],
  used: boolean[],
  closure1: PureClosure,
  curRep: string,
  targetRep: string,
  nextField: string,
  remainingMinLen: number,
  depthVisited: Set<string>,
  idx2: number,
): boolean {
  if (curRep === targetRep && remainingMinLen <= 0) {
    if (matchSpatialAtoms(spatial1, spatial2, used, closure1, idx2 + 1)) return true;
  }
  if (depthVisited.has(curRep)) return false;

  for (let i = 0; i < spatial1.length; i += 1) {
    if (used[i]) continue;
    const atom = spatial1[i];
    if (atom === undefined) continue;

    if (atom.kind === "pts" && findRep(closure1.parent, atom.varName) === curRep) {
      const nextDst = atom.fields[nextField];
      if (nextDst === undefined) continue;
      used[i] = true;
      depthVisited.add(curRep);
      const ok = consumeChainAndContinue(
        spatial1,
        spatial2,
        used,
        closure1,
        findRep(closure1.parent, nextDst),
        targetRep,
        nextField,
        Math.max(0, remainingMinLen - 1),
        depthVisited,
        idx2,
      );
      depthVisited.delete(curRep);
      if (ok) return true;
      used[i] = false;
    } else if (atom.kind === "lseg" && atom.nextField === nextField && findRep(closure1.parent, atom.head) === curRep) {
      used[i] = true;
      depthVisited.add(curRep);
      const ok = consumeChainAndContinue(
        spatial1,
        spatial2,
        used,
        closure1,
        findRep(closure1.parent, atom.tail),
        targetRep,
        nextField,
        Math.max(0, remainingMinLen - atom.minLength),
        depthVisited,
        idx2,
      );
      depthVisited.delete(curRep);
      if (ok) return true;
      used[i] = false;
    }
  }
  return false;
}

function heapLeq(h1: SymbolicHeap, h2: SymbolicHeap): boolean {
  const closure1 = buildPureClosure(h1);
  if (!closure1.consistent) return true;
  const closure2 = buildPureClosure(h2);
  if (!closure2.consistent) return false;

  for (const c of h2.pure) {
    if (!pureEntailed(closure1, c)) return false;
  }
  // Spatial atoms of h2 also imply pure facts (nonNull, etc.)
  for (const atom of h2.spatial) {
    if (atom.kind === "pts") {
      if (!closureIsNonNull(closure1, atom.varName)) return false;
    } else if (atom.kind === "lseg" && atom.minLength >= 1) {
      if (!closureIsNonNull(closure1, atom.head) || !closureAreNeq(closure1, atom.head, atom.tail)) {
        return false;
      }
    } else if (atom.kind === "dlseg" && atom.minLength >= 1) {
      if (!closureIsNonNull(closure1, atom.head) || !closureIsNonNull(closure1, atom.tail)) {
        return false;
      }
    }
  }

  const used = new Array<boolean>(h1.spatial.length).fill(false);
  return matchSpatialAtoms(h1.spatial, h2.spatial, used, closure1, 0);
}

function pruneSubsumedDisjuncts(heaps: readonly SymbolicHeap[]): SymbolicHeap[] {
  const kept: SymbolicHeap[] = [];
  for (let i = 0; i < heaps.length; i += 1) {
    const hi = heaps[i];
    if (hi === undefined) continue;
    let subsumed = false;
    for (let j = 0; j < heaps.length; j += 1) {
      if (i === j) continue;
      const hj = heaps[j];
      if (hj === undefined) continue;
      if (heapLeq(hi, hj)) {
        // Break ties deterministically if mutually equal.
        if (!heapLeq(hj, hi) || i > j) {
          subsumed = true;
          break;
        }
      }
    }
    if (!subsumed) {
      kept.push(hi);
    }
  }
  return kept;
}

function meetHeaps(h1: SymbolicHeap, h2: SymbolicHeap): SymbolicHeap | null {
  const combinedPure = [...h1.pure.map(clonePureConstraint), ...h2.pure.map(clonePureConstraint)];
  const h1WithPure = canonicalizeHeap({ pure: combinedPure, spatial: h1.spatial.map(cloneSpatialAtom) });
  const h2WithPure = canonicalizeHeap({ pure: combinedPure, spatial: h2.spatial.map(cloneSpatialAtom) });

  if (h1WithPure === null || h2WithPure === null) {
    return null;
  }

  if (heapLeq(h1WithPure, h2WithPure)) {
    return h1WithPure;
  }
  if (heapLeq(h2WithPure, h1WithPure)) {
    return h2WithPure;
  }

  // Attempt pairwise refinement when both heaps describe the same segment structure
  // with differing minLength bounds.
  if (h1WithPure.spatial.length === h2WithPure.spatial.length) {
    const closure = buildPureClosure({ pure: combinedPure, spatial: [] });
    if (!closure.consistent) return null;

    const mergedSpatial: SpatialAtom[] = [];
    const used2 = new Array<boolean>(h2WithPure.spatial.length).fill(false);

    for (const a1 of h1WithPure.spatial) {
      let matched = false;
      for (let j = 0; j < h2WithPure.spatial.length; j += 1) {
        if (used2[j]) continue;
        const a2 = h2WithPure.spatial[j];
        if (a2 === undefined) continue;

        if (
          a1.kind === "lseg" &&
          a2.kind === "lseg" &&
          a1.nextField === a2.nextField &&
          closureAreEqual(closure, a1.head, a2.head) &&
          closureAreEqual(closure, a1.tail, a2.tail)
        ) {
          used2[j] = true;
          mergedSpatial.push({
            kind: "lseg",
            head: a1.head,
            tail: a1.tail,
            nextField: a1.nextField,
            minLength: Math.max(a1.minLength, a2.minLength),
          });
          matched = true;
          break;
        }
        if (
          a1.kind === "dlseg" &&
          a2.kind === "dlseg" &&
          a1.nextField === a2.nextField &&
          a1.prevField === a2.prevField &&
          closureAreEqual(closure, a1.head, a2.head) &&
          closureAreEqual(closure, a1.tail, a2.tail) &&
          closureAreEqual(closure, a1.next, a2.next) &&
          closureAreEqual(closure, a1.prev, a2.prev)
        ) {
          used2[j] = true;
          mergedSpatial.push({
            kind: "dlseg",
            head: a1.head,
            tail: a1.tail,
            next: a1.next,
            prev: a1.prev,
            nextField: a1.nextField,
            prevField: a1.prevField,
            minLength: Math.max(a1.minLength, a2.minLength),
          });
          matched = true;
          break;
        }
        if (a1.kind === "pts" && a2.kind === "pts" && closureAreEqual(closure, a1.varName, a2.varName)) {
          const mergedFields: Record<string, string> = { ...a1.fields };
          let conflict = false;
          for (const [k, v2] of Object.entries(a2.fields)) {
            const v1 = mergedFields[k];
            if (v1 !== undefined && !closureAreEqual(closure, v1, v2)) {
              conflict = true;
              break;
            }
            mergedFields[k] = v2;
          }
          if (!conflict) {
            used2[j] = true;
            mergedSpatial.push({ kind: "pts", varName: a1.varName, fields: mergedFields });
            matched = true;
            break;
          }
        }
      }
      if (!matched) {
        return null;
      }
    }

    const candidate = canonicalizeHeap({ pure: combinedPure, spatial: mergedSpatial });
    if (candidate !== null && heapLeq(candidate, h1) && heapLeq(candidate, h2)) {
      return candidate;
    }
  }

  return null;
}

function widenHeapMinLengths(heap: SymbolicHeap, prevLengths: Map<string, number>): SymbolicHeap {
  const closure = buildPureClosure(heap);
  const nextSpatial = heap.spatial.map((atom) => {
    if (atom.kind === "lseg") {
      const key = `lseg:${findRep(closure.parent, atom.head)}:${findRep(closure.parent, atom.tail)}:${atom.nextField}`;
      const prevLen = prevLengths.get(key);
      if (prevLen !== undefined && atom.minLength > prevLen) {
        return { ...atom, minLength: Math.min(prevLen, 1) };
      }
      return { ...atom, minLength: Math.min(atom.minLength, 1) };
    }
    if (atom.kind === "dlseg") {
      const key = `dlseg:${findRep(closure.parent, atom.head)}:${findRep(closure.parent, atom.tail)}:${atom.nextField}`;
      const prevLen = prevLengths.get(key);
      if (prevLen !== undefined && atom.minLength > prevLen) {
        return { ...atom, minLength: Math.min(prevLen, 1) };
      }
      return { ...atom, minLength: Math.min(atom.minLength, 1) };
    }
    return atom;
  });
  return canonicalizeHeap({ pure: heap.pure, spatial: nextSpatial }) ?? { pure: heap.pure, spatial: nextSpatial };
}

function collectSegmentMinLengths(state: ShapeState): Map<string, number> {
  const map = new Map<string, number>();
  for (const h of state.disjuncts) {
    const closure = buildPureClosure(h);
    for (const atom of h.spatial) {
      if (atom.kind === "lseg") {
        const key = `lseg:${findRep(closure.parent, atom.head)}:${findRep(closure.parent, atom.tail)}:${atom.nextField}`;
        const existing = map.get(key);
        map.set(key, existing === undefined ? atom.minLength : Math.min(existing, atom.minLength));
      } else if (atom.kind === "dlseg") {
        const key = `dlseg:${findRep(closure.parent, atom.head)}:${findRep(closure.parent, atom.tail)}:${atom.nextField}`;
        const existing = map.get(key);
        map.set(key, existing === undefined ? atom.minLength : Math.min(existing, atom.minLength));
      }
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// ShapeDomain (AbstractDomain<ShapeState>)
// ---------------------------------------------------------------------------

export class ShapeDomain implements AbstractDomain<ShapeState> {
  readonly name = "ShapeDomain";

  top(): ShapeState {
    return ShapeState.top();
  }

  bottom(): ShapeState {
    return ShapeState.bottom();
  }

  isBottom(state: ShapeState): boolean {
    return state.isBottom();
  }

  isTop(state: ShapeState): boolean {
    return state.isTop();
  }

  isLeq(a: ShapeState, b: ShapeState): boolean {
    if (a.isBottom()) return true;
    if (b.isTop()) return true;
    if (a.isTop()) return false;
    if (b.isBottom()) return false;

    for (const ha of a.disjuncts) {
      let entailed = false;
      for (const hb of b.disjuncts) {
        if (heapLeq(ha, hb)) {
          entailed = true;
          break;
        }
      }
      if (!entailed) return false;
    }
    return true;
  }

  join(a: ShapeState, b: ShapeState): ShapeState {
    if (a.isBottom()) return b.clone();
    if (b.isBottom()) return a.clone();
    if (a.isTop() || b.isTop()) return this.top();

    const combined = [...a.disjuncts.map(cloneHeap), ...b.disjuncts.map(cloneHeap)];
    const pruned = pruneSubsumedDisjuncts(combined);
    return new ShapeState(pruned, false, false);
  }

  meet(a: ShapeState, b: ShapeState): ShapeState {
    if (a.isBottom() || b.isBottom()) return this.bottom();
    if (a.isTop()) return b.clone();
    if (b.isTop()) return a.clone();

    if (this.isLeq(a, b)) return a.clone();
    if (this.isLeq(b, a)) return b.clone();

    const metHeaps: SymbolicHeap[] = [];
    for (const ha of a.disjuncts) {
      for (const hb of b.disjuncts) {
        const met = meetHeaps(ha, hb);
        if (met !== null) {
          metHeaps.push(met);
        }
      }
    }

    if (metHeaps.length === 0) return this.bottom();
    return new ShapeState(pruneSubsumedDisjuncts(metHeaps), false, false);
  }

  widen(a: ShapeState, b: ShapeState, _thresholds?: number[]): ShapeState {
    if (a.isBottom()) return b.clone();
    if (b.isBottom()) return a.clone();
    if (a.isTop() || b.isTop()) return this.top();

    const prevLengths = collectSegmentMinLengths(a);
    const widenedDisjuncts: SymbolicHeap[] = [];

    for (const ha of a.disjuncts) {
      const foldedA = foldSymbolicHeap(ha);
      widenedDisjuncts.push(widenHeapMinLengths(foldedA, prevLengths));
    }
    for (const hb of b.disjuncts) {
      const foldedB = foldSymbolicHeap(hb);
      widenedDisjuncts.push(widenHeapMinLengths(foldedB, prevLengths));
    }

    const pruned = pruneSubsumedDisjuncts(widenedDisjuncts);
    if (pruned.length > MAX_WIDEN_DISJUNCTS) {
      return this.top();
    }
    return new ShapeState(pruned, false, false);
  }

  narrow(a: ShapeState, b: ShapeState): ShapeState {
    if (a.isBottom() || b.isBottom()) return this.bottom();
    if (a.isTop()) return b.clone();
    if (b.isTop()) return a.clone();
    return this.meet(a, b);
  }

  clone(state: ShapeState): ShapeState {
    return state.clone();
  }

  equals(a: ShapeState, b: ShapeState): boolean {
    if (a.isBottom() && b.isBottom()) return true;
    if (a.isBottom() !== b.isBottom()) return false;
    if (a.isTop() && b.isTop()) return true;
    if (a.isTop() !== b.isTop()) return false;
    return this.isLeq(a, b) && this.isLeq(b, a);
  }
}
