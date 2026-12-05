// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Ownership, Borrow & Aliasing Abstract Domain / Analyzer.
 *
 * Tracks affine ownership lifecycles (`owned`, `borrowed_mut`, `borrowed_shared`,
 * `moved`, `freed`), exclusive mutable vs. shared borrow sets, stack/local borrow
 * escape, use-after-move / use-after-free, and unescaped heap allocation leaks.
 *
 * Designed to compose with `MemoryStoreState` (points-to & allocation liveness)
 * and `SymbolicHeap` (`checkDerefSafety` / `biAbducePrecondition`) across C,
 * Fortran (`ALLOCATABLE` / `MOVE_ALLOC` / `POINTER` / `INTENT(INOUT)`), and FFI.
 */

import type { MemoryStoreState } from "./memory_store_domain.js";
import { biAbducePrecondition, checkDerefSafety, type SymbolicHeap } from "./shape_domain.js";

export type OwnershipRole = "owned" | "mut_borrow" | "shared_borrow" | "escaped" | "unknown";

export type PointerOwnershipState = "owned" | "borrowed_mut" | "borrowed_shared" | "moved" | "freed";

export type OwnershipViolationCode =
  "OWNERSHIP_USE_AFTER_MOVE" | "OWNERSHIP_MUT_ALIAS" | "OWNERSHIP_DANGLING_BORROW" | "OWNERSHIP_LEAK";

export interface OwnershipViolation {
  readonly code: OwnershipViolationCode;
  readonly variable: string;
  readonly line: number;
  readonly message: string;
  readonly severity: "error" | "warning";
}

export interface OwnershipSummary {
  readonly functionName: string;
  readonly paramRoles: Map<string, OwnershipRole>;
  readonly returnRole: OwnershipRole;
  readonly freedParams: Set<string>;
  readonly mutatedParams: Set<string>;
}

export type OwnershipOrigin = "heap" | "stack" | "param" | "global";

export type OwnershipEvent =
  | {
      readonly kind: "alloc";
      readonly variable: string;
      readonly line: number;
      readonly origin?: OwnershipOrigin | undefined;
      readonly target?: string | undefined;
    }
  | {
      readonly kind: "move";
      readonly from: string;
      readonly to?: string | undefined;
      readonly line: number;
    }
  | {
      readonly kind: "free";
      readonly variable: string;
      readonly line: number;
    }
  | {
      readonly kind: "mut_borrow";
      readonly borrower: string;
      readonly target: string;
      readonly line: number;
    }
  | {
      readonly kind: "shared_borrow";
      readonly borrower: string;
      readonly target: string;
      readonly line: number;
    }
  | {
      readonly kind: "end_borrow";
      readonly borrower: string;
      readonly target?: string | undefined;
      readonly line: number;
    }
  | {
      readonly kind: "deref_read";
      readonly variable: string;
      readonly field?: string | undefined;
      readonly line: number;
    }
  | {
      readonly kind: "deref_write";
      readonly variable: string;
      readonly field?: string | undefined;
      readonly line: number;
    }
  | {
      readonly kind: "escape";
      readonly variable: string;
      readonly destination?: "return" | "global" | "out_param" | undefined;
      readonly line: number;
    }
  | {
      readonly kind: "return_ref";
      readonly variable: string;
      readonly line: number;
    }
  | {
      readonly kind: "alias_call";
      readonly callee: string;
      readonly args: readonly { readonly variable: string; readonly mutable: boolean }[];
      readonly line: number;
    }
  | {
      readonly kind: "function_exit";
      readonly line: number;
    };

export interface OwnershipParamSpec {
  readonly name: string;
  readonly origin?: OwnershipOrigin | undefined;
}

export interface OwnershipRecord {
  variable: string;
  state: PointerOwnershipState;
  origin: OwnershipOrigin;
  allocationId?: string | undefined;
  borrowTarget?: string | undefined;
  borrowKind?: "mut" | "shared" | undefined;
  activeMutBorrower?: string | undefined;
  activeSharedBorrowers: Set<string>;
  escaped: boolean;
  mutated: boolean;
  read: boolean;
  mayBeMovedOrFreed: boolean;
  allocLine: number;
}

interface HeapAllocationEntry {
  readonly id: string;
  readonly ownerVar: string;
  readonly line: number;
}

export interface OwnershipAnalysisResult {
  readonly summary: OwnershipSummary;
  readonly violations: OwnershipViolation[];
}

function cloneRecord(rec: OwnershipRecord): OwnershipRecord {
  return {
    variable: rec.variable,
    state: rec.state,
    origin: rec.origin,
    ...(rec.allocationId !== undefined ? { allocationId: rec.allocationId } : {}),
    ...(rec.borrowTarget !== undefined ? { borrowTarget: rec.borrowTarget } : {}),
    ...(rec.borrowKind !== undefined ? { borrowKind: rec.borrowKind } : {}),
    ...(rec.activeMutBorrower !== undefined ? { activeMutBorrower: rec.activeMutBorrower } : {}),
    activeSharedBorrowers: new Set(rec.activeSharedBorrowers),
    escaped: rec.escaped,
    mutated: rec.mutated,
    read: rec.read,
    mayBeMovedOrFreed: rec.mayBeMovedOrFreed,
    allocLine: rec.allocLine,
  };
}

function mergeOwnershipState(a: PointerOwnershipState, b: PointerOwnershipState): PointerOwnershipState {
  if (a === b) return a;
  if (a === "freed" || b === "freed") return "freed";
  if (a === "moved" || b === "moved") return "moved";
  if (a === "borrowed_mut" || b === "borrowed_mut") return "borrowed_mut";
  if (a === "borrowed_shared" || b === "borrowed_shared") return "borrowed_shared";
  return "owned";
}

function violationKey(v: OwnershipViolation): string {
  return `${v.code}:${v.variable}:${v.line}:${v.message}`;
}

/**
 * Ownership & Borrow Analyzer tracking per-pointer ownership state, exclusive
 * mutable borrows vs. shared borrows, stack-escape dangling borrows, use-after-move/free,
 * and unescaped heap allocation leaks.
 */
export class OwnershipBorrowAnalyzer {
  private records = new Map<string, OwnershipRecord>();
  private heapAllocs = new Map<string, HeapAllocationEntry>();
  private freedAllocs = new Set<string>();
  private escapedAllocs = new Set<string>();
  private movedOutAllocs = new Set<string>();
  private violations: OwnershipViolation[] = [];
  private seenViolations = new Set<string>();
  private nextAllocId = 1;
  private returnRole: OwnershipRole = "unknown";
  private exitChecked = false;
  private freedParams = new Set<string>();
  private mutatedParams = new Set<string>();
  private paramNames = new Set<string>();

  constructor(params: readonly (string | OwnershipParamSpec)[] = []) {
    for (const p of params) {
      const name = typeof p === "string" ? p : p.name;
      const origin: OwnershipOrigin = typeof p === "string" ? "param" : (p.origin ?? "param");
      this.paramNames.add(name);
      this.ensureRecord(name, origin, 0);
    }
  }

  /** Creates a deep copy of this analyzer state for control-flow branching. */
  clone(): OwnershipBorrowAnalyzer {
    const copy = new OwnershipBorrowAnalyzer([]);
    copy.nextAllocId = this.nextAllocId;
    copy.returnRole = this.returnRole;
    copy.exitChecked = this.exitChecked;
    copy.freedParams = new Set(this.freedParams);
    copy.mutatedParams = new Set(this.mutatedParams);
    copy.paramNames = new Set(this.paramNames);
    copy.freedAllocs = new Set(this.freedAllocs);
    copy.escapedAllocs = new Set(this.escapedAllocs);
    copy.movedOutAllocs = new Set(this.movedOutAllocs);
    copy.violations = [...this.violations];
    copy.seenViolations = new Set(this.seenViolations);
    for (const [k, rec] of this.records) {
      copy.records.set(k, cloneRecord(rec));
    }
    for (const [k, entry] of this.heapAllocs) {
      copy.heapAllocs.set(k, { ...entry });
    }
    return copy;
  }

  /** Copies only recorded violations from another analyzer (e.g. from a returning branch). */
  mergeViolationsFrom(other: OwnershipBorrowAnalyzer): void {
    for (const v of other.violations) {
      this.addViolation(v);
    }
  }

  /** Replaces this analyzer's state in-place with a deep copy of `other`. */
  copyStateFrom(other: OwnershipBorrowAnalyzer): void {
    this.nextAllocId = other.nextAllocId;
    this.returnRole = other.returnRole;
    this.exitChecked = other.exitChecked;
    this.freedParams = new Set(other.freedParams);
    this.mutatedParams = new Set(other.mutatedParams);
    this.paramNames = new Set(other.paramNames);
    this.freedAllocs = new Set(other.freedAllocs);
    this.escapedAllocs = new Set(other.escapedAllocs);
    this.movedOutAllocs = new Set(other.movedOutAllocs);
    this.violations = [...other.violations];
    this.seenViolations = new Set(other.seenViolations);
    this.records = new Map();
    for (const [k, rec] of other.records) {
      this.records.set(k, cloneRecord(rec));
    }
    this.heapAllocs = new Map();
    for (const [k, entry] of other.heapAllocs) {
      this.heapAllocs.set(k, { ...entry });
    }
  }

  /**
   * Joins another branch's analyzer state into this analyzer (for `if`/`else` convergence).
   * Soundness:
   *  - A variable freed/moved on either branch is marked `mayBeMovedOrFreed`.
   *  - A heap allocation is considered freed/escaped only if freed/escaped on BOTH branches.
   */
  joinFrom(other: OwnershipBorrowAnalyzer): void {
    const allVars = new Set<string>([...this.records.keys(), ...other.records.keys()]);
    for (const v of allVars) {
      const a = this.records.get(v);
      const b = other.records.get(v);
      if (a && b) {
        const mergedActiveShared = new Set<string>([...a.activeSharedBorrowers, ...b.activeSharedBorrowers]);
        this.records.set(v, {
          variable: v,
          state: mergeOwnershipState(a.state, b.state),
          origin: a.origin,
          ...(a.allocationId !== undefined
            ? { allocationId: a.allocationId }
            : b.allocationId !== undefined
              ? { allocationId: b.allocationId }
              : {}),
          ...(a.borrowTarget !== undefined
            ? { borrowTarget: a.borrowTarget }
            : b.borrowTarget !== undefined
              ? { borrowTarget: b.borrowTarget }
              : {}),
          ...(a.borrowKind !== undefined
            ? { borrowKind: a.borrowKind }
            : b.borrowKind !== undefined
              ? { borrowKind: b.borrowKind }
              : {}),
          ...(a.activeMutBorrower !== undefined
            ? { activeMutBorrower: a.activeMutBorrower }
            : b.activeMutBorrower !== undefined
              ? { activeMutBorrower: b.activeMutBorrower }
              : {}),
          activeSharedBorrowers: mergedActiveShared,
          escaped: a.escaped && b.escaped,
          mutated: a.mutated || b.mutated,
          read: a.read || b.read,
          mayBeMovedOrFreed:
            a.mayBeMovedOrFreed ||
            b.mayBeMovedOrFreed ||
            a.state === "freed" ||
            a.state === "moved" ||
            b.state === "freed" ||
            b.state === "moved",
          allocLine: Math.min(a.allocLine, b.allocLine),
        });
      } else if (b) {
        this.records.set(v, cloneRecord(b));
      }
    }

    for (const [id, entry] of other.heapAllocs) {
      if (!this.heapAllocs.has(id)) {
        this.heapAllocs.set(id, { ...entry });
      }
    }

    const bothFreed = new Set<string>();
    for (const id of this.freedAllocs) {
      if (other.freedAllocs.has(id)) bothFreed.add(id);
    }
    this.freedAllocs = bothFreed;

    const bothEscaped = new Set<string>();
    for (const id of this.escapedAllocs) {
      if (other.escapedAllocs.has(id)) bothEscaped.add(id);
    }
    this.escapedAllocs = bothEscaped;

    const bothMoved = new Set<string>();
    for (const id of this.movedOutAllocs) {
      if (other.movedOutAllocs.has(id)) bothMoved.add(id);
    }
    this.movedOutAllocs = bothMoved;

    for (const p of other.freedParams) this.freedParams.add(p);
    for (const p of other.mutatedParams) this.mutatedParams.add(p);
    if (this.returnRole === "unknown" && other.returnRole !== "unknown") {
      this.returnRole = other.returnRole;
    }
    for (const v of other.violations) {
      this.addViolation(v);
    }
  }

  private addViolation(v: OwnershipViolation): void {
    const key = violationKey(v);
    if (!this.seenViolations.has(key)) {
      this.seenViolations.add(key);
      this.violations.push(v);
    }
  }

  private ensureRecord(variable: string, defaultOrigin: OwnershipOrigin = "stack", line = 0): OwnershipRecord {
    const existing = this.records.get(variable);
    if (existing) return existing;
    const rec: OwnershipRecord = {
      variable,
      state: "owned",
      origin: this.paramNames.has(variable) ? "param" : defaultOrigin,
      activeSharedBorrowers: new Set<string>(),
      escaped: false,
      mutated: false,
      read: false,
      mayBeMovedOrFreed: false,
      allocLine: line,
    };
    this.records.set(variable, rec);
    return rec;
  }

  /** Resolves borrow chains `r2 -> r1 -> x` to the root target variable name. */
  private resolveCanonicalTarget(variable: string): string {
    let cur = variable;
    const seen = new Set<string>();
    while (!seen.has(cur)) {
      seen.add(cur);
      const rec = this.records.get(cur);
      if (!rec?.borrowTarget) break;
      cur = rec.borrowTarget;
    }
    return cur;
  }

  private isAllocationFreed(rec: OwnershipRecord | undefined): boolean {
    if (!rec) return false;
    if (rec.state === "freed" || rec.state === "moved" || rec.mayBeMovedOrFreed) return true;
    if (rec.allocationId && this.freedAllocs.has(rec.allocationId)) return true;
    return false;
  }

  private markRootParamMutated(variable: string): void {
    const root = this.resolveCanonicalTarget(variable);
    const rootRec = this.records.get(root);
    if (rootRec) {
      rootRec.mutated = true;
    }
    if (this.paramNames.has(variable)) {
      this.mutatedParams.add(variable);
    }
    if (this.paramNames.has(root)) {
      this.mutatedParams.add(root);
    }
  }

  private releaseBorrowBy(borrower: string, explicitTarget?: string): void {
    const bRec = this.records.get(borrower);
    const targetName = explicitTarget ?? bRec?.borrowTarget;
    if (!targetName) return;

    const canonicalTarget = this.resolveCanonicalTarget(targetName);
    const targetsToClean = targetName === canonicalTarget ? [targetName] : [targetName, canonicalTarget];

    for (const tName of targetsToClean) {
      const tRec = this.records.get(tName);
      if (!tRec) continue;
      if (tRec.activeMutBorrower === borrower) {
        delete tRec.activeMutBorrower;
      }
      tRec.activeSharedBorrowers.delete(borrower);
      if (tRec.state === "borrowed_mut" || tRec.state === "borrowed_shared") {
        if (tRec.activeMutBorrower !== undefined) {
          tRec.state = "borrowed_mut";
        } else if (tRec.activeSharedBorrowers.size > 0) {
          tRec.state = "borrowed_shared";
        } else {
          tRec.state = "owned";
        }
      }
    }

    if (bRec && (!explicitTarget || bRec.borrowTarget === explicitTarget)) {
      delete bRec.borrowTarget;
      delete bRec.borrowKind;
    }
  }

  /**
   * Seeds analyzer state from a `MemoryStoreState` snapshot (`stack`, `heap`, `param`,
   * `freed`/`escaped` liveness, and pointer target slots).
   */
  seedFromMemoryStore(mem: MemoryStoreState, line = 0): void {
    if (mem.isBottom()) return;
    for (const [locId, loc] of mem.locations) {
      const cleanName = locId.replace(/^(?:stack|param|heap|alloc|global):/, "");
      const origin: OwnershipOrigin =
        loc.kind === "heap" ? "heap" : loc.kind === "param" ? "param" : loc.kind === "global" ? "global" : "stack";
      if (origin === "param") {
        this.paramNames.add(cleanName);
      }
      const rec = this.ensureRecord(cleanName, origin, line);
      rec.origin = origin;
      if (origin === "heap") {
        const allocId = `mem:${locId}`;
        rec.allocationId = allocId;
        this.heapAllocs.set(allocId, { id: allocId, ownerVar: cleanName, line });
        if (loc.liveness === "freed") {
          rec.state = "freed";
          this.freedAllocs.add(allocId);
        } else if (loc.liveness === "maybe_freed") {
          rec.state = "freed";
          rec.mayBeMovedOrFreed = true;
        } else if (loc.liveness === "escaped") {
          rec.escaped = true;
          this.escapedAllocs.add(allocId);
        }
      } else if (loc.liveness === "freed") {
        rec.state = "freed";
      } else if (loc.liveness === "maybe_freed") {
        rec.mayBeMovedOrFreed = true;
      }
    }

    for (const [slot, ptrVal] of mem.store) {
      const varName = slot.replace(/^(?:stack|param):/, "");
      const firstTarget = ptrVal.targets.values().next().value;
      if (!firstTarget) continue;
      const targetName = firstTarget.locId.replace(/^(?:stack|param|heap|alloc|global):/, "");
      if (targetName && targetName !== varName && !firstTarget.locId.startsWith("summary:")) {
        const rec = this.ensureRecord(varName, "stack", line);
        const targetRec = this.records.get(targetName);
        if (targetRec?.origin === "heap" && targetRec.allocationId) {
          rec.allocationId = targetRec.allocationId;
          rec.origin = "heap";
        } else if (targetRec?.origin === "stack") {
          rec.borrowTarget = targetName;
          rec.borrowKind = "mut";
        }
      }
    }
  }

  /**
   * Composes with `ShapeDomain`'s `checkDerefSafety` and `biAbducePrecondition` to check
   * spatial separation and dereference safety on a `SymbolicHeap`.
   */
  verifyShapeSeparation(
    heap: SymbolicHeap,
    vars: readonly string[],
    nextField = "next",
    line = 0,
  ): OwnershipViolation[] {
    const found: OwnershipViolation[] = [];

    // 1. Check dereference safety & bi-abduction for each pointer variable
    for (const v of vars) {
      const safety = checkDerefSafety(heap, v, nextField);
      if (!safety.safe) {
        const abduced = biAbducePrecondition(heap, v, nextField);
        if (abduced.nullDerefRisk || !abduced.feasible || safety.mayBeDanglingOrMissing) {
          const violation: OwnershipViolation = {
            code: "OWNERSHIP_DANGLING_BORROW",
            variable: v,
            line,
            severity: safety.definiteNull ? "error" : "warning",
            message: `Separation-logic check failed for '${v}': ${safety.reason}`,
          };
          this.addViolation(violation);
          found.push(violation);
        }
      }
    }

    // 2. Check pure equality aliasing between variables carrying mutable borrows
    for (const c of heap.pure) {
      if (c.kind !== "eq") continue;
      const recA = this.records.get(c.lhs);
      const recB = this.records.get(c.rhs);
      const aIsMut =
        recA !== undefined && (recA.borrowKind === "mut" || recA.mutated || recA.activeMutBorrower !== undefined);
      const bIsMut =
        recB !== undefined && (recB.borrowKind === "mut" || recB.mutated || recB.activeMutBorrower !== undefined);
      if (aIsMut || bIsMut) {
        const violation: OwnershipViolation = {
          code: "OWNERSHIP_MUT_ALIAS",
          variable: c.lhs,
          line,
          severity: "error",
          message: `Mutable aliasing conflict: shape heap equates '${c.lhs}' and '${c.rhs}'.`,
        };
        this.addViolation(violation);
        found.push(violation);
      }
    }

    return found;
  }

  /** Applies a single `OwnershipEvent` and updates internal ownership & borrow state. */
  applyEvent(event: OwnershipEvent): void {
    switch (event.kind) {
      case "alloc": {
        const origin: OwnershipOrigin = event.origin ?? "heap";
        const existing = this.records.get(event.variable);

        // Overwriting an unfreed, unescaped local heap allocation leaks the previous buffer.
        if (
          existing &&
          existing.origin === "heap" &&
          existing.allocationId &&
          existing.state !== "freed" &&
          existing.state !== "moved" &&
          !existing.escaped &&
          !this.freedAllocs.has(existing.allocationId) &&
          !this.escapedAllocs.has(existing.allocationId) &&
          !this.movedOutAllocs.has(existing.allocationId)
        ) {
          // Only report overwrite leak if no other live variable holds the same allocationId.
          let hasOtherOwner = false;
          for (const [k, otherRec] of this.records) {
            if (
              k !== event.variable &&
              otherRec.allocationId === existing.allocationId &&
              otherRec.state !== "freed" &&
              otherRec.state !== "moved"
            ) {
              hasOtherOwner = true;
              break;
            }
          }
          if (!hasOtherOwner) {
            this.addViolation({
              code: "OWNERSHIP_LEAK",
              variable: event.variable,
              line: event.line,
              severity: "error",
              message: `Heap allocation owned by '${event.variable}' (allocated on line ${existing.allocLine}) is overwritten without being freed.`,
            });
          }
        }

        // Release any previous borrow held by this variable before reassigning it.
        this.releaseBorrowBy(event.variable);

        let allocationId: string | undefined;
        if (origin === "heap") {
          allocationId = `heap_${this.nextAllocId++}_${event.variable}`;
          this.heapAllocs.set(allocationId, {
            id: allocationId,
            ownerVar: event.variable,
            line: event.line,
          });
        }

        const nextRec: OwnershipRecord = {
          variable: event.variable,
          state: "owned",
          origin,
          ...(allocationId !== undefined ? { allocationId } : {}),
          ...(event.target !== undefined ? { borrowTarget: event.target } : {}),
          activeSharedBorrowers: new Set<string>(),
          escaped: false,
          mutated: false,
          read: false,
          mayBeMovedOrFreed: false,
          allocLine: event.line,
        };
        this.records.set(event.variable, nextRec);
        return;
      }

      case "move": {
        const fromRec = this.ensureRecord(event.from, "heap", event.line);
        if (fromRec.state === "moved" || fromRec.state === "freed" || fromRec.mayBeMovedOrFreed) {
          this.addViolation({
            code: "OWNERSHIP_USE_AFTER_MOVE",
            variable: event.from,
            line: event.line,
            severity: "error",
            message: `Use of ${fromRec.state === "freed" ? "freed" : "moved"} value '${event.from}' in move operation.`,
          });
          return;
        }
        if (fromRec.activeMutBorrower !== undefined || fromRec.activeSharedBorrowers.size > 0) {
          this.addViolation({
            code: "OWNERSHIP_MUT_ALIAS",
            variable: event.from,
            line: event.line,
            severity: "error",
            message: `Cannot move '${event.from}' while active borrows remain.`,
          });
        }

        const transferredAllocId = fromRec.allocationId;
        const transferredOrigin = fromRec.origin;
        fromRec.state = "moved";
        fromRec.mayBeMovedOrFreed = true;
        if (this.paramNames.has(event.from)) {
          this.freedParams.add(event.from);
        }

        if (event.to) {
          this.releaseBorrowBy(event.to);
          const toRec = this.ensureRecord(event.to, transferredOrigin, event.line);
          toRec.state = "owned";
          toRec.origin = transferredOrigin;
          toRec.mayBeMovedOrFreed = false;
          toRec.escaped = false;
          delete toRec.borrowTarget;
          delete toRec.borrowKind;
          if (transferredAllocId !== undefined) {
            toRec.allocationId = transferredAllocId;
            // If moving into a parameter or out-param, ownership escapes the local scope
            if (this.paramNames.has(event.to)) {
              toRec.escaped = true;
              this.escapedAllocs.add(transferredAllocId);
              this.mutatedParams.add(event.to);
            }
          } else {
            delete toRec.allocationId;
          }
        } else if (transferredAllocId !== undefined) {
          this.movedOutAllocs.add(transferredAllocId);
        }
        return;
      }

      case "free": {
        const rec = this.ensureRecord(event.variable, "heap", event.line);
        if (
          rec.state === "freed" ||
          rec.state === "moved" ||
          rec.mayBeMovedOrFreed ||
          (rec.allocationId !== undefined && this.freedAllocs.has(rec.allocationId))
        ) {
          this.addViolation({
            code: "OWNERSHIP_USE_AFTER_MOVE",
            variable: event.variable,
            line: event.line,
            severity: "error",
            message: `Double free / use-after-move on '${event.variable}' (already ${rec.state}).`,
          });
          return;
        }

        if (rec.activeMutBorrower !== undefined || rec.activeSharedBorrowers.size > 0) {
          this.addViolation({
            code: "OWNERSHIP_DANGLING_BORROW",
            variable: event.variable,
            line: event.line,
            severity: "warning",
            message: `Freeing '${event.variable}' while active borrows exist creates dangling references.`,
          });
        }

        rec.state = "freed";
        rec.mayBeMovedOrFreed = true;
        if (rec.allocationId !== undefined) {
          this.freedAllocs.add(rec.allocationId);
          // Mark any alias pointing to the same allocation as freed as well
          for (const other of this.records.values()) {
            if (other.allocationId === rec.allocationId) {
              other.state = "freed";
              other.mayBeMovedOrFreed = true;
            }
          }
        }
        if (this.paramNames.has(event.variable)) {
          this.freedParams.add(event.variable);
        }
        return;
      }

      case "mut_borrow": {
        this.releaseBorrowBy(event.borrower);
        const directTarget = this.ensureRecord(event.target, "stack", event.line);
        if (this.isAllocationFreed(directTarget)) {
          this.addViolation({
            code: "OWNERSHIP_USE_AFTER_MOVE",
            variable: event.target,
            line: event.line,
            severity: "error",
            message: `Cannot mutably borrow '${event.target}' after it was ${directTarget.state}.`,
          });
          return;
        }

        const canonicalName = this.resolveCanonicalTarget(event.target);
        const canonicalRec = this.ensureRecord(canonicalName, directTarget.origin, event.line);
        if (this.isAllocationFreed(canonicalRec)) {
          this.addViolation({
            code: "OWNERSHIP_USE_AFTER_MOVE",
            variable: canonicalName,
            line: event.line,
            severity: "error",
            message: `Cannot mutably borrow '${event.target}' after target '${canonicalName}' was ${canonicalRec.state}.`,
          });
          return;
        }

        if (canonicalRec.activeMutBorrower !== undefined && canonicalRec.activeMutBorrower !== event.borrower) {
          this.addViolation({
            code: "OWNERSHIP_MUT_ALIAS",
            variable: event.borrower,
            line: event.line,
            severity: "error",
            message: `Mutable aliasing violation: '${event.borrower}' mutably borrows '${event.target}' while '${canonicalRec.activeMutBorrower}' holds an active mutable borrow.`,
          });
        } else if (canonicalRec.activeSharedBorrowers.size > 0) {
          const sharedList = [...canonicalRec.activeSharedBorrowers].join(", ");
          this.addViolation({
            code: "OWNERSHIP_MUT_ALIAS",
            variable: event.borrower,
            line: event.line,
            severity: "error",
            message: `Mutable aliasing violation: '${event.borrower}' mutably borrows '${event.target}' while shared borrow(s) [${sharedList}] are active.`,
          });
        }

        canonicalRec.activeMutBorrower = event.borrower;
        canonicalRec.state = "borrowed_mut";

        const borrowerRec = this.ensureRecord(event.borrower, canonicalRec.origin, event.line);
        borrowerRec.state = "owned";
        borrowerRec.origin = canonicalRec.origin;
        borrowerRec.borrowTarget = canonicalName;
        borrowerRec.borrowKind = "mut";
        if (canonicalRec.allocationId !== undefined) {
          borrowerRec.allocationId = canonicalRec.allocationId;
        } else {
          delete borrowerRec.allocationId;
        }
        return;
      }

      case "shared_borrow": {
        this.releaseBorrowBy(event.borrower);
        const directTarget = this.ensureRecord(event.target, "stack", event.line);
        if (this.isAllocationFreed(directTarget)) {
          this.addViolation({
            code: "OWNERSHIP_USE_AFTER_MOVE",
            variable: event.target,
            line: event.line,
            severity: "error",
            message: `Cannot immutably borrow '${event.target}' after it was ${directTarget.state}.`,
          });
          return;
        }

        const canonicalName = this.resolveCanonicalTarget(event.target);
        const canonicalRec = this.ensureRecord(canonicalName, directTarget.origin, event.line);
        if (this.isAllocationFreed(canonicalRec)) {
          this.addViolation({
            code: "OWNERSHIP_USE_AFTER_MOVE",
            variable: canonicalName,
            line: event.line,
            severity: "error",
            message: `Cannot immutably borrow '${event.target}' after target '${canonicalName}' was ${canonicalRec.state}.`,
          });
          return;
        }

        if (canonicalRec.activeMutBorrower !== undefined && canonicalRec.activeMutBorrower !== event.borrower) {
          this.addViolation({
            code: "OWNERSHIP_MUT_ALIAS",
            variable: event.borrower,
            line: event.line,
            severity: "error",
            message: `Mutable aliasing violation: shared borrow '${event.borrower}' of '${event.target}' conflicts with active mutable borrow '${canonicalRec.activeMutBorrower}'.`,
          });
        }

        canonicalRec.activeSharedBorrowers.add(event.borrower);
        if (canonicalRec.state === "owned") {
          canonicalRec.state = "borrowed_shared";
        }

        const borrowerRec = this.ensureRecord(event.borrower, canonicalRec.origin, event.line);
        borrowerRec.state = "owned";
        borrowerRec.origin = canonicalRec.origin;
        borrowerRec.borrowTarget = canonicalName;
        borrowerRec.borrowKind = "shared";
        if (canonicalRec.allocationId !== undefined) {
          borrowerRec.allocationId = canonicalRec.allocationId;
        } else {
          delete borrowerRec.allocationId;
        }
        return;
      }

      case "end_borrow": {
        this.releaseBorrowBy(event.borrower, event.target);
        return;
      }

      case "deref_read": {
        const rec = this.ensureRecord(event.variable, "param", event.line);
        if (this.isAllocationFreed(rec)) {
          this.addViolation({
            code: "OWNERSHIP_USE_AFTER_MOVE",
            variable: event.variable,
            line: event.line,
            severity: "error",
            message: `Read through '${event.variable}' after it was ${rec.state}.`,
          });
          return;
        }
        if (rec.borrowTarget !== undefined) {
          const tRec = this.records.get(rec.borrowTarget);
          if (this.isAllocationFreed(tRec)) {
            this.addViolation({
              code: "OWNERSHIP_DANGLING_BORROW",
              variable: event.variable,
              line: event.line,
              severity: "error",
              message: `Dereference of dangling borrow '${event.variable}' whose target '${rec.borrowTarget}' was freed or moved.`,
            });
            return;
          }
        }
        if (rec.activeMutBorrower !== undefined) {
          this.addViolation({
            code: "OWNERSHIP_MUT_ALIAS",
            variable: event.variable,
            line: event.line,
            severity: "error",
            message: `Cannot read '${event.variable}' while mutable borrow '${rec.activeMutBorrower}' is active.`,
          });
        }
        rec.read = true;
        if (rec.borrowTarget !== undefined) {
          const tRec = this.records.get(rec.borrowTarget);
          if (tRec) tRec.read = true;
        }
        return;
      }

      case "deref_write": {
        const rec = this.ensureRecord(event.variable, "param", event.line);
        if (this.isAllocationFreed(rec)) {
          this.addViolation({
            code: "OWNERSHIP_USE_AFTER_MOVE",
            variable: event.variable,
            line: event.line,
            severity: "error",
            message: `Write through '${event.variable}' after it was ${rec.state}.`,
          });
          return;
        }
        if (rec.borrowKind === "shared") {
          this.addViolation({
            code: "OWNERSHIP_MUT_ALIAS",
            variable: event.variable,
            line: event.line,
            severity: "error",
            message: `Cannot write through shared/const borrow '${event.variable}'.`,
          });
        }
        if (rec.activeMutBorrower !== undefined || rec.activeSharedBorrowers.size > 0) {
          this.addViolation({
            code: "OWNERSHIP_MUT_ALIAS",
            variable: event.variable,
            line: event.line,
            severity: "error",
            message: `Cannot mutate '${event.variable}' while active borrows exist.`,
          });
        }
        if (rec.borrowTarget !== undefined) {
          const tRec = this.records.get(rec.borrowTarget);
          if (this.isAllocationFreed(tRec)) {
            this.addViolation({
              code: "OWNERSHIP_DANGLING_BORROW",
              variable: event.variable,
              line: event.line,
              severity: "error",
              message: `Write through dangling borrow '${event.variable}' whose target '${rec.borrowTarget}' was freed or moved.`,
            });
            return;
          }
          if (
            tRec &&
            ((tRec.activeMutBorrower !== undefined && tRec.activeMutBorrower !== event.variable) ||
              tRec.activeSharedBorrowers.size > 0)
          ) {
            this.addViolation({
              code: "OWNERSHIP_MUT_ALIAS",
              variable: event.variable,
              line: event.line,
              severity: "error",
              message: `Mutable aliasing violation writing through '${event.variable}': target '${rec.borrowTarget}' has conflicting active borrows.`,
            });
          }
        }
        rec.mutated = true;
        this.markRootParamMutated(event.variable);
        return;
      }

      case "alias_call": {
        const targetOccurrences = new Map<string, { variable: string; mutable: boolean }[]>();
        for (const arg of event.args) {
          const rec = this.records.get(arg.variable);
          if (this.isAllocationFreed(rec)) {
            this.addViolation({
              code: "OWNERSHIP_USE_AFTER_MOVE",
              variable: arg.variable,
              line: event.line,
              severity: "error",
              message: `Passing ${rec?.state ?? "moved"} variable '${arg.variable}' in call to '${event.callee}'.`,
            });
          }
          const canonical = this.resolveCanonicalTarget(arg.variable);
          const list = targetOccurrences.get(canonical);
          if (list) {
            list.push({ variable: arg.variable, mutable: arg.mutable });
          } else {
            targetOccurrences.set(canonical, [{ variable: arg.variable, mutable: arg.mutable }]);
          }
          if (arg.mutable) {
            const r = this.ensureRecord(arg.variable, "param", event.line);
            r.mutated = true;
            this.markRootParamMutated(arg.variable);
          } else if (rec) {
            rec.read = true;
          }
        }

        for (const [target, occs] of targetOccurrences) {
          if (occs.length >= 2 && occs.some((o) => o.mutable)) {
            this.addViolation({
              code: "OWNERSHIP_MUT_ALIAS",
              variable: target,
              line: event.line,
              severity: "error",
              message: `Mutable aliasing violation in call to '${event.callee}': '${target}' is aliased across multiple arguments with mutable access.`,
            });
          }
        }
        return;
      }

      case "return_ref":
      case "escape": {
        const destination = event.kind === "return_ref" ? "return" : (event.destination ?? "return");
        const rec = this.ensureRecord(event.variable, "stack", event.line);

        if (this.isAllocationFreed(rec)) {
          this.addViolation({
            code: "OWNERSHIP_USE_AFTER_MOVE",
            variable: event.variable,
            line: event.line,
            severity: "error",
            message: `Escaping '${event.variable}' after it was ${rec.state}.`,
          });
          return;
        }

        const canonicalName = this.resolveCanonicalTarget(event.variable);
        const canonicalRec = this.records.get(canonicalName);

        const pointsToStack = rec.origin === "stack" || (canonicalRec !== undefined && canonicalRec.origin === "stack");
        const targetFreed = canonicalRec !== undefined && this.isAllocationFreed(canonicalRec);

        if (pointsToStack || targetFreed) {
          const targetLabel = rec.borrowTarget ?? event.variable;
          this.addViolation({
            code: "OWNERSHIP_DANGLING_BORROW",
            variable: event.variable,
            line: event.line,
            severity: "error",
            message: targetFreed
              ? `Dangling borrow escape: '${event.variable}' references freed/moved '${targetLabel}'.`
              : `Dangling borrow escape: '${event.variable}' references local stack variable '${targetLabel}' which does not outlive the function.`,
          });
        }

        rec.escaped = true;
        if (rec.allocationId !== undefined) {
          this.escapedAllocs.add(rec.allocationId);
        }

        if (destination === "return") {
          if (rec.origin === "heap" && rec.borrowKind === undefined) {
            this.returnRole = "owned";
          } else if (rec.borrowKind === "mut") {
            this.returnRole = "mut_borrow";
          } else if (rec.borrowKind === "shared") {
            this.returnRole = "shared_borrow";
          } else {
            this.returnRole = "escaped";
          }
        }
        return;
      }

      case "function_exit": {
        this.checkLeaksAtExit(event.line);
        this.exitChecked = true;
        return;
      }
    }
  }

  private checkLeaksAtExit(exitLine: number): void {
    for (const [allocId, entry] of this.heapAllocs) {
      if (this.freedAllocs.has(allocId) || this.escapedAllocs.has(allocId) || this.movedOutAllocs.has(allocId)) {
        continue;
      }
      // Find current live owner (might have been moved locally to another var)
      let currentOwner = entry.ownerVar;
      let isEscapedOrDone = false;
      for (const rec of this.records.values()) {
        if (rec.allocationId !== allocId) continue;
        if (rec.escaped) {
          isEscapedOrDone = true;
          break;
        }
        if (rec.state !== "moved" && rec.state !== "freed") {
          currentOwner = rec.variable;
        }
      }
      if (isEscapedOrDone) continue;

      this.addViolation({
        code: "OWNERSHIP_LEAK",
        variable: currentOwner,
        line: exitLine > 0 ? exitLine : entry.line,
        severity: "error",
        message: `Memory/resource leak: owned heap allocation '${currentOwner}' (allocated on line ${entry.line}) is neither freed nor escaped before function exit.`,
      });
    }
  }

  /** Computes the `OwnershipSummary` and returns accumulated violations. */
  finalize(
    functionName: string,
    params: readonly (string | OwnershipParamSpec)[] = [],
    exitLine = 0,
  ): OwnershipAnalysisResult {
    if (!this.exitChecked) {
      this.checkLeaksAtExit(exitLine);
      this.exitChecked = true;
    }

    const paramRoles = new Map<string, OwnershipRole>();
    const allParams = new Set<string>(this.paramNames);
    for (const p of params) {
      allParams.add(typeof p === "string" ? p : p.name);
    }

    for (const p of allParams) {
      const rec = this.records.get(p);
      if (this.freedParams.has(p) || rec?.state === "freed" || rec?.state === "moved") {
        paramRoles.set(p, "owned");
      } else if (rec?.escaped) {
        paramRoles.set(p, "escaped");
      } else if (this.mutatedParams.has(p) || rec?.mutated || rec?.activeMutBorrower !== undefined) {
        paramRoles.set(p, "mut_borrow");
      } else if (rec?.read || (rec && rec.activeSharedBorrowers.size > 0)) {
        paramRoles.set(p, "shared_borrow");
      } else {
        paramRoles.set(p, "unknown");
      }
    }

    const summary: OwnershipSummary = {
      functionName,
      paramRoles,
      returnRole: this.returnRole,
      freedParams: new Set(this.freedParams),
      mutatedParams: new Set(this.mutatedParams),
    };

    return {
      summary,
      violations: [...this.violations],
    };
  }

  getViolations(): readonly OwnershipViolation[] {
    return this.violations;
  }

  getRecord(variable: string): OwnershipRecord | undefined {
    return this.records.get(variable);
  }

  /**
   * Infers function-level ownership roles and checks ownership/borrow safety
   * over a sequence of `OwnershipEvent`s.
   */
  inferFunctionOwnership(
    functionName: string,
    params: readonly (string | OwnershipParamSpec)[],
    events: readonly OwnershipEvent[],
  ): OwnershipAnalysisResult {
    const runner = new OwnershipBorrowAnalyzer(params);
    let lastLine = 0;
    for (const ev of events) {
      if (ev.line > lastLine) lastLine = ev.line;
      runner.applyEvent(ev);
    }
    return runner.finalize(functionName, params, lastLine);
  }
}
