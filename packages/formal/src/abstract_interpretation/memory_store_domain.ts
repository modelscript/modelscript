// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Field-Sensitive Points-To, Nullability & Allocation Typestate Domain.
 *
 * Implements a Cousot-style abstract domain for reasoning about pointers, multi-level
 * indirection (`**p`, `&l->head`, `&(*p)->next`), struct fields, heap/stack allocation
 * liveness (`alive | freed | maybe_freed | escaped | unallocated`), and aliasing.
 *
 * Designed to compose inside `ReducedProductState` for C, Fortran (`ALLOCATABLE`/`POINTER`),
 * and cross-language FFI verification.
 */

import type { AbstractDomain } from "@modelscript/runtime";
import { NumericalInterval } from "@modelscript/runtime";

export type AllocLiveness = "unallocated" | "alive" | "freed" | "maybe_freed" | "escaped";

export type AbstractLocationKind = "stack" | "param" | "heap" | "global" | "summary";

export interface AbstractLocation {
  readonly id: string;
  readonly kind: AbstractLocationKind;
  /** Summary locations represent >= 1 concrete objects and require weak updates. */
  readonly isSummary: boolean;
  /** Optional element/byte capacity coupled with interval checks. */
  readonly size?: NumericalInterval | undefined;
  readonly liveness: AllocLiveness;
}

export interface PointerTarget {
  readonly locId: string;
  readonly field?: string | undefined;
  readonly offset: NumericalInterval;
}

export interface AbstractPtrValue {
  /** Map keyed by `slotKey(locId, field)`. */
  readonly targets: Map<string, PointerTarget>;
  readonly canBeNull: boolean;
  readonly canBeUninit: boolean;
}

export interface DerefCheckReport {
  readonly value: AbstractPtrValue;
  readonly mayBeNull: boolean;
  readonly definiteNull: boolean;
  readonly mayBeUninit: boolean;
  readonly definiteUninit: boolean;
  readonly mayBeFreed: boolean;
  readonly definiteFreed: boolean;
  readonly mayBeUnallocated: boolean;
}

export interface FreeCheckReport {
  readonly state: MemoryStoreState;
  readonly doubleFree: boolean;
  readonly maybeDoubleFree: boolean;
  readonly invalidFree: boolean;
}

export function slotKey(locId: string, field?: string): string {
  return field ? `${locId}.${field}` : locId;
}

export function clonePtrValue(v: AbstractPtrValue): AbstractPtrValue {
  const targets = new Map<string, PointerTarget>();
  for (const [k, t] of v.targets) {
    targets.set(k, {
      locId: t.locId,
      ...(t.field !== undefined ? { field: t.field } : {}),
      offset: new NumericalInterval(t.offset.low, t.offset.high),
    });
  }
  return {
    targets,
    canBeNull: v.canBeNull,
    canBeUninit: v.canBeUninit,
  };
}

export function ptrNull(): AbstractPtrValue {
  return { targets: new Map(), canBeNull: true, canBeUninit: false };
}

export function ptrUninit(): AbstractPtrValue {
  return { targets: new Map(), canBeNull: false, canBeUninit: true };
}

export function ptrTo(
  locId: string,
  field?: string,
  offset: NumericalInterval = NumericalInterval.ZERO,
  canBeNull = false,
): AbstractPtrValue {
  const targets = new Map<string, PointerTarget>();
  const key = slotKey(locId, field);
  targets.set(key, {
    locId,
    ...(field !== undefined ? { field } : {}),
    offset,
  });
  return { targets, canBeNull, canBeUninit: false };
}

export function isDefiniteNullPtr(v: AbstractPtrValue): boolean {
  return v.targets.size === 0 && v.canBeNull && !v.canBeUninit;
}

export function isDefiniteNonNullPtr(v: AbstractPtrValue): boolean {
  return v.targets.size > 0 && !v.canBeNull && !v.canBeUninit;
}

export function joinLiveness(a: AllocLiveness, b: AllocLiveness): AllocLiveness {
  if (a === b) return a;
  if (a === "escaped" || b === "escaped") return "escaped";
  if (a === "maybe_freed" || b === "maybe_freed") return "maybe_freed";
  if ((a === "alive" && b === "freed") || (a === "freed" && b === "alive")) return "maybe_freed";
  if (a === "freed" || b === "freed") return "maybe_freed";
  return "alive";
}

export function isLeqLiveness(a: AllocLiveness, b: AllocLiveness): boolean {
  if (a === b) return true;
  if (b === "escaped") return true;
  if (b === "maybe_freed" && (a === "alive" || a === "freed" || a === "unallocated")) return true;
  if (b === "alive" && a === "unallocated") return true;
  return false;
}

export function joinPtrValues(a: AbstractPtrValue, b: AbstractPtrValue): AbstractPtrValue {
  const targets = new Map<string, PointerTarget>();
  for (const [k, t] of a.targets) {
    targets.set(k, {
      locId: t.locId,
      ...(t.field !== undefined ? { field: t.field } : {}),
      offset: new NumericalInterval(t.offset.low, t.offset.high),
    });
  }
  for (const [k, t] of b.targets) {
    const existing = targets.get(k);
    if (existing) {
      targets.set(k, {
        locId: t.locId,
        ...(t.field !== undefined ? { field: t.field } : {}),
        offset: existing.offset.join(t.offset),
      });
    } else {
      targets.set(k, {
        locId: t.locId,
        ...(t.field !== undefined ? { field: t.field } : {}),
        offset: new NumericalInterval(t.offset.low, t.offset.high),
      });
    }
  }
  return {
    targets,
    canBeNull: a.canBeNull || b.canBeNull,
    canBeUninit: a.canBeUninit || b.canBeUninit,
  };
}

export function widenPtrValues(a: AbstractPtrValue, b: AbstractPtrValue, thresholds?: number[]): AbstractPtrValue {
  const targets = new Map<string, PointerTarget>();
  for (const [k, t] of a.targets) {
    targets.set(k, {
      locId: t.locId,
      ...(t.field !== undefined ? { field: t.field } : {}),
      offset: new NumericalInterval(t.offset.low, t.offset.high),
    });
  }
  for (const [k, t] of b.targets) {
    const existing = targets.get(k);
    if (existing) {
      targets.set(k, {
        locId: t.locId,
        ...(t.field !== undefined ? { field: t.field } : {}),
        offset: existing.offset.widen(t.offset, thresholds),
      });
    } else {
      targets.set(k, {
        locId: t.locId,
        ...(t.field !== undefined ? { field: t.field } : {}),
        offset: new NumericalInterval(t.offset.low, t.offset.high),
      });
    }
  }
  return {
    targets,
    canBeNull: a.canBeNull || b.canBeNull,
    canBeUninit: a.canBeUninit || b.canBeUninit,
  };
}

export function meetPtrValues(a: AbstractPtrValue, b: AbstractPtrValue): AbstractPtrValue {
  const targets = new Map<string, PointerTarget>();
  for (const [k, ta] of a.targets) {
    const tb = b.targets.get(k);
    if (tb) {
      const m = ta.offset.meet(tb.offset);
      if (!m.isBottom()) {
        targets.set(k, {
          locId: ta.locId,
          ...(ta.field !== undefined ? { field: ta.field } : {}),
          offset: m,
        });
      }
    }
  }
  return {
    targets,
    canBeNull: a.canBeNull && b.canBeNull,
    canBeUninit: a.canBeUninit && b.canBeUninit,
  };
}

export function isLeqPtrValue(a: AbstractPtrValue, b: AbstractPtrValue): boolean {
  if (a.canBeNull && !b.canBeNull) return false;
  if (a.canBeUninit && !b.canBeUninit) return false;
  for (const [k, ta] of a.targets) {
    const tb = b.targets.get(k);
    if (!tb) return false;
    if (!ta.offset.isLeq(tb.offset)) return false;
  }
  return true;
}

export function equalsPtrValue(a: AbstractPtrValue, b: AbstractPtrValue): boolean {
  if (a.canBeNull !== b.canBeNull || a.canBeUninit !== b.canBeUninit) return false;
  if (a.targets.size !== b.targets.size) return false;
  for (const [k, ta] of a.targets) {
    const tb = b.targets.get(k);
    if (!tb || !ta.offset.equals(tb.offset)) return false;
  }
  return true;
}

/**
 * Abstract state tracking addressable locations, their allocation liveness/typestate,
 * and field-sensitive points-to sets.
 */
export class MemoryStoreState {
  constructor(
    public readonly locations: Map<string, AbstractLocation> = new Map(),
    public readonly store: Map<string, AbstractPtrValue> = new Map(),
    public readonly isBottomState: boolean = false,
  ) {}

  static top(): MemoryStoreState {
    return new MemoryStoreState(new Map(), new Map(), false);
  }

  static bottom(): MemoryStoreState {
    return new MemoryStoreState(new Map(), new Map(), true);
  }

  isBottom(): boolean {
    return this.isBottomState;
  }

  isTop(): boolean {
    return !this.isBottomState && this.locations.size === 0 && this.store.size === 0;
  }

  clone(): MemoryStoreState {
    if (this.isBottomState) return MemoryStoreState.bottom();
    const locs = new Map<string, AbstractLocation>();
    for (const [k, loc] of this.locations) {
      locs.set(k, {
        ...loc,
        ...(loc.size ? { size: new NumericalInterval(loc.size.low, loc.size.high) } : {}),
      });
    }
    const st = new Map<string, AbstractPtrValue>();
    for (const [k, v] of this.store) {
      st.set(k, clonePtrValue(v));
    }
    return new MemoryStoreState(locs, st, false);
  }

  /** Registers or updates an abstract memory location (stack, param, heap, global, or summary). */
  allocLocation(
    id: string,
    kind: AbstractLocationKind,
    options?: { isSummary?: boolean; size?: NumericalInterval; liveness?: AllocLiveness },
  ): MemoryStoreState {
    if (this.isBottomState) return this;
    const next = this.clone();
    next.locations.set(id, {
      id,
      kind,
      isSummary: options?.isSummary ?? kind === "summary",
      ...(options?.size ? { size: options.size } : {}),
      liveness: options?.liveness ?? "alive",
    });
    return next;
  }

  /** Reads the abstract pointer stored in a slot. Lazily models unknown struct fields as nullable summary pointers. */
  readSlot(key: string): AbstractPtrValue {
    const existing = this.store.get(key);
    if (existing) return clonePtrValue(existing);
    // If reading a struct field (e.g. "param:l.head" or "summary:node.next") not yet explicitly initialized,
    // soundly model it as pointing to a nullable summary heap object.
    const dotIdx = key.indexOf(".");
    if (dotIdx > 0) {
      const fieldName = key.slice(dotIdx + 1);
      return ptrTo(`summary:${fieldName}`, undefined, NumericalInterval.ZERO, true);
    }
    return ptrUninit();
  }

  /** Writes an abstract pointer into a slot (strong update for non-summary, weak update for summary). */
  writeSlot(key: string, value: AbstractPtrValue, forceWeak = false): MemoryStoreState {
    if (this.isBottomState) return this;
    const next = this.clone();
    const dotIdx = key.indexOf(".");
    const baseLocId = dotIdx > 0 ? key.slice(0, dotIdx) : key;
    const loc = next.locations.get(baseLocId);
    const isWeak = forceWeak || (loc?.isSummary ?? false);
    if (isWeak && next.store.has(key)) {
      next.store.set(key, joinPtrValues(next.store.get(key)!, value));
    } else {
      next.store.set(key, clonePtrValue(value));
    }
    return next;
  }

  /** Returns a guaranteed non-null pointer to `locId` (or `locId.field`). */
  addressOf(locId: string, field?: string, offset: NumericalInterval = NumericalInterval.ZERO): AbstractPtrValue {
    return ptrTo(locId, field, offset, false);
  }

  /**
   * Evaluates a pointer dereference `*ptrVal`, returning both the joined pointee value
   * and a complete safety report (null, uninitialized, freed, unallocated).
   */
  derefRead(ptrVal: AbstractPtrValue): DerefCheckReport {
    const mayBeNull = ptrVal.canBeNull;
    const definiteNull = isDefiniteNullPtr(ptrVal);
    const mayBeUninit = ptrVal.canBeUninit;
    const definiteUninit = ptrVal.targets.size === 0 && ptrVal.canBeUninit && !ptrVal.canBeNull;

    let mayBeFreed = false;
    let allFreed = ptrVal.targets.size > 0;
    let mayBeUnallocated = false;

    let joinedValue: AbstractPtrValue | undefined;

    for (const target of ptrVal.targets.values()) {
      const loc = this.locations.get(target.locId);
      if (loc) {
        if (loc.liveness === "freed") {
          mayBeFreed = true;
        } else if (loc.liveness === "maybe_freed") {
          mayBeFreed = true;
          allFreed = false;
        } else {
          allFreed = false;
          if (loc.liveness === "unallocated") {
            mayBeUnallocated = true;
          }
        }
      } else {
        allFreed = false;
      }

      const key = slotKey(target.locId, target.field);
      const slotVal = this.readSlot(key);
      joinedValue = joinedValue ? joinPtrValues(joinedValue, slotVal) : slotVal;
    }

    return {
      value: joinedValue ?? ptrNull(),
      mayBeNull,
      definiteNull,
      mayBeUninit,
      definiteUninit,
      mayBeFreed,
      definiteFreed: allFreed && !mayBeNull && !mayBeUninit,
      mayBeUnallocated,
    };
  }

  /**
   * Evaluates `&basePtrVal->field`: dereferences `basePtrVal` (checking null/UAF/uninit)
   * and returns a non-null pointer to the `.field` slot of every target of `basePtrVal`.
   */
  fieldAddressOf(basePtrVal: AbstractPtrValue, field: string): { ptr: AbstractPtrValue; check: DerefCheckReport } {
    const check = this.derefRead(basePtrVal);
    const targets = new Map<string, PointerTarget>();
    for (const target of basePtrVal.targets.values()) {
      // For `(*p)->next`, if `basePtrVal` points to `summary:head`, its `.next` field lives at `summary:head.next`.
      const targetLocId = target.field ? `summary:${target.field}` : target.locId;
      const key = slotKey(targetLocId, field);
      targets.set(key, {
        locId: targetLocId,
        field,
        offset: NumericalInterval.ZERO,
      });
    }
    return {
      ptr: { targets, canBeNull: false, canBeUninit: false },
      check,
    };
  }

  /**
   * Evaluates `basePtrVal->field` (reading the value stored in `.field` of the pointee).
   */
  fieldRead(basePtrVal: AbstractPtrValue, field: string): DerefCheckReport {
    const { ptr: fieldAddr, check: baseCheck } = this.fieldAddressOf(basePtrVal, field);
    let joinedVal: AbstractPtrValue | undefined;
    for (const target of fieldAddr.targets.values()) {
      const key = slotKey(target.locId, target.field);
      const v = this.readSlot(key);
      joinedVal = joinedVal ? joinPtrValues(joinedVal, v) : v;
    }
    return {
      ...baseCheck,
      value: joinedVal ?? ptrTo(`summary:${field}`, undefined, NumericalInterval.ZERO, true),
    };
  }

  /**
   * Performs `*ptrVal = rhsVal`, returning the updated state and safety report on `ptrVal`.
   */
  derefWrite(ptrVal: AbstractPtrValue, rhsVal: AbstractPtrValue): { state: MemoryStoreState; check: DerefCheckReport } {
    const check = this.derefRead(ptrVal);
    if (this.isBottomState || ptrVal.targets.size === 0) {
      return { state: this, check };
    }
    let next = this.clone();
    const isMultiTarget = ptrVal.targets.size > 1;
    for (const target of ptrVal.targets.values()) {
      const key = slotKey(target.locId, target.field);
      next = next.writeSlot(key, rhsVal, isMultiTarget);
    }
    return { state: next, check };
  }

  /**
   * Models `free(ptrVal)` or Fortran `DEALLOCATE(ptrVal)`.
   */
  freePointer(ptrVal: AbstractPtrValue): FreeCheckReport {
    if (this.isBottomState) {
      return { state: this, doubleFree: false, maybeDoubleFree: false, invalidFree: false };
    }
    const next = this.clone();
    let doubleFree = false;
    let maybeDoubleFree = false;
    let invalidFree = false;

    const isMulti = ptrVal.targets.size > 1;
    for (const target of ptrVal.targets.values()) {
      const loc = next.locations.get(target.locId);
      if (!loc) continue;
      if (loc.kind === "stack" || loc.kind === "global") {
        invalidFree = true;
        continue;
      }
      if (loc.liveness === "freed") {
        doubleFree = true;
      } else if (loc.liveness === "maybe_freed") {
        maybeDoubleFree = true;
      }
      const newLiveness: AllocLiveness = isMulti || loc.isSummary ? "maybe_freed" : "freed";
      next.locations.set(target.locId, { ...loc, liveness: newLiveness });
    }
    return { state: next, doubleFree, maybeDoubleFree, invalidFree };
  }

  /** Refines a pointer slot to non-null on a `p != NULL` branch. */
  refineNonNull(key: string): MemoryStoreState {
    if (this.isBottomState) return this;
    const cur = this.store.get(key);
    if (!cur) return this;
    if (isDefiniteNullPtr(cur)) return MemoryStoreState.bottom();
    const next = this.clone();
    next.store.set(key, { ...clonePtrValue(cur), canBeNull: false });
    return next;
  }

  /** Refines a pointer slot to definite NULL on a `p == NULL` branch. */
  refineNull(key: string): MemoryStoreState {
    if (this.isBottomState) return this;
    const cur = this.store.get(key);
    if (cur && !cur.canBeNull && !cur.canBeUninit) return MemoryStoreState.bottom();
    const next = this.clone();
    next.store.set(key, ptrNull());
    return next;
  }

  /** Returns any stack-allocated location IDs reachable from `ptrVal` (detects returning local stack addresses). */
  findEscapingStackLocations(ptrVal: AbstractPtrValue): string[] {
    const escaped: string[] = [];
    for (const target of ptrVal.targets.values()) {
      const loc = this.locations.get(target.locId);
      if (loc?.kind === "stack") {
        escaped.push(target.locId);
      }
    }
    return escaped;
  }

  /** Returns overlapping location IDs between two pointer values (e.g., for Fortran `INTENT(INOUT)` alias checking). */
  findAliasOverlap(a: AbstractPtrValue, b: AbstractPtrValue): string[] {
    const overlap: string[] = [];
    const seen = new Set<string>();
    for (const ta of a.targets.values()) {
      for (const tb of b.targets.values()) {
        if (ta.locId === tb.locId && !seen.has(ta.locId)) {
          seen.add(ta.locId);
          overlap.push(ta.locId);
        }
      }
    }
    return overlap;
  }
}

export class MemoryStoreDomain implements AbstractDomain<MemoryStoreState> {
  public readonly name = "MemoryStoreDomain";

  top(): MemoryStoreState {
    return MemoryStoreState.top();
  }

  bottom(): MemoryStoreState {
    return MemoryStoreState.bottom();
  }

  isBottom(state: MemoryStoreState): boolean {
    return state.isBottom();
  }

  isTop(state: MemoryStoreState): boolean {
    return state.isTop();
  }

  isLeq(a: MemoryStoreState, b: MemoryStoreState): boolean {
    if (a.isBottom()) return true;
    if (b.isBottom()) return false;

    for (const [id, locA] of a.locations) {
      const locB = b.locations.get(id);
      if (!locB) return false;
      if (!isLeqLiveness(locA.liveness, locB.liveness)) return false;
    }

    for (const [k, valA] of a.store) {
      const valB = b.store.get(k);
      if (!valB) return false;
      if (!isLeqPtrValue(valA, valB)) return false;
    }
    return true;
  }

  join(a: MemoryStoreState, b: MemoryStoreState): MemoryStoreState {
    if (a.isBottom()) return b.clone();
    if (b.isBottom()) return a.clone();

    const locs = new Map<string, AbstractLocation>();
    const allLocIds = new Set([...a.locations.keys(), ...b.locations.keys()]);
    for (const id of allLocIds) {
      const la = a.locations.get(id);
      const lb = b.locations.get(id);
      if (la && lb) {
        const joinedSize = la.size && lb.size ? la.size.join(lb.size) : (la.size ?? lb.size);
        locs.set(id, {
          id,
          kind: la.kind,
          isSummary: la.isSummary || lb.isSummary,
          ...(joinedSize ? { size: joinedSize } : {}),
          liveness: joinLiveness(la.liveness, lb.liveness),
        });
      } else {
        const single = (la ?? lb)!;
        locs.set(id, {
          ...single,
          ...(single.size ? { size: new NumericalInterval(single.size.low, single.size.high) } : {}),
        });
      }
    }

    const store = new Map<string, AbstractPtrValue>();
    const allKeys = new Set([...a.store.keys(), ...b.store.keys()]);
    for (const k of allKeys) {
      const va = a.store.get(k);
      const vb = b.store.get(k);
      if (va && vb) {
        store.set(k, joinPtrValues(va, vb));
      } else {
        store.set(k, clonePtrValue((va ?? vb)!));
      }
    }

    return new MemoryStoreState(locs, store, false);
  }

  meet(a: MemoryStoreState, b: MemoryStoreState): MemoryStoreState {
    if (a.isBottom() || b.isBottom()) return this.bottom();

    const locs = new Map<string, AbstractLocation>();
    const allLocIds = new Set([...a.locations.keys(), ...b.locations.keys()]);
    for (const id of allLocIds) {
      const la = a.locations.get(id);
      const lb = b.locations.get(id);
      if (la && lb) {
        const metSize = la.size && lb.size ? la.size.meet(lb.size) : (la.size ?? lb.size);
        locs.set(id, {
          id,
          kind: la.kind,
          isSummary: la.isSummary && lb.isSummary,
          ...(metSize && !metSize.isBottom() ? { size: metSize } : {}),
          liveness: la.liveness === lb.liveness ? la.liveness : "alive",
        });
      } else {
        const single = (la ?? lb)!;
        locs.set(id, { ...single });
      }
    }

    const store = new Map<string, AbstractPtrValue>();
    const allKeys = new Set([...a.store.keys(), ...b.store.keys()]);
    for (const k of allKeys) {
      const va = a.store.get(k);
      const vb = b.store.get(k);
      if (va && vb) {
        store.set(k, meetPtrValues(va, vb));
      } else {
        store.set(k, clonePtrValue((va ?? vb)!));
      }
    }

    return new MemoryStoreState(locs, store, false);
  }

  widen(a: MemoryStoreState, b: MemoryStoreState, thresholds?: number[]): MemoryStoreState {
    if (a.isBottom()) return b.clone();
    if (b.isBottom()) return a.clone();

    const joined = this.join(a, b);
    const widenedStore = new Map<string, AbstractPtrValue>();
    for (const [k, v] of joined.store) {
      const va = a.store.get(k);
      const vb = b.store.get(k);
      if (va && vb) {
        widenedStore.set(k, widenPtrValues(va, vb, thresholds));
      } else {
        widenedStore.set(k, v);
      }
    }
    return new MemoryStoreState(joined.locations, widenedStore, false);
  }

  narrow(a: MemoryStoreState, b: MemoryStoreState): MemoryStoreState {
    if (a.isBottom() || b.isBottom()) return this.bottom();
    return this.meet(a, b);
  }

  clone(state: MemoryStoreState): MemoryStoreState {
    return state.clone();
  }

  equals(a: MemoryStoreState, b: MemoryStoreState): boolean {
    if (a.isBottom() && b.isBottom()) return true;
    if (a.isBottom() !== b.isBottom()) return false;
    if (a.locations.size !== b.locations.size) return false;
    for (const [id, la] of a.locations) {
      const lb = b.locations.get(id);
      if (!lb || la.liveness !== lb.liveness || la.isSummary !== lb.isSummary) return false;
    }
    if (a.store.size !== b.store.size) return false;
    for (const [k, va] of a.store) {
      const vb = b.store.get(k);
      if (!vb || !equalsPtrValue(va, vb)) return false;
    }
    return true;
  }
}
