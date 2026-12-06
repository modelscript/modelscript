// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/formal — Information-Flow Taint Abstract Domain.
 *
 * Implements a Cousot-style lattice for tracking untrusted/tainted data flow:
 *   Bottom ⊑ Clean ⊑ Tainted(sources) ⊑ Top
 * Supports source propagation across expressions, sanitization, join/meet/widen/narrow,
 * and taint environment operations for C/Fortran security and safety verification.
 */

import type { AbstractDomain } from "@modelscript/runtime";

export type TaintKind = "bottom" | "clean" | "tainted" | "top";

/**
 * Lattice element for a single variable/expression's taint status.
 */
export class TaintValue {
  private constructor(
    public readonly kind: TaintKind,
    public readonly sources: ReadonlySet<string>,
  ) {}

  static readonly BOTTOM: TaintValue = new TaintValue("bottom", new Set());
  static readonly CLEAN: TaintValue = new TaintValue("clean", new Set());
  static readonly TOP: TaintValue = new TaintValue("top", new Set(["<unknown>"]));

  static tainted(source: string | Iterable<string>): TaintValue {
    const set = typeof source === "string" ? new Set([source]) : new Set(source);
    if (set.size === 0) return TaintValue.CLEAN;
    return new TaintValue("tainted", set);
  }

  isBottom(): boolean {
    return this.kind === "bottom";
  }

  isClean(): boolean {
    return this.kind === "clean";
  }

  isTainted(): boolean {
    return this.kind === "tainted" || this.kind === "top";
  }

  isTop(): boolean {
    return this.kind === "top";
  }

  equals(other: TaintValue): boolean {
    if (this.kind !== other.kind) return false;
    if (this.kind !== "tainted") return true;
    if (this.sources.size !== other.sources.size) return false;
    for (const s of this.sources) {
      if (!other.sources.has(s)) return false;
    }
    return true;
  }

  isLeq(other: TaintValue): boolean {
    if (this.kind === "bottom" || other.kind === "top") return true;
    if (other.kind === "bottom" || this.kind === "top") return false;
    if (this.kind === "clean") return true;
    if (other.kind === "clean") return false;
    for (const s of this.sources) {
      if (!other.sources.has(s)) return false;
    }
    return true;
  }

  join(other: TaintValue): TaintValue {
    if (this.kind === "bottom") return other;
    if (other.kind === "bottom") return this;
    if (this.kind === "top" || other.kind === "top") return TaintValue.TOP;
    if (this.kind === "clean") return other;
    if (other.kind === "clean") return this;
    const merged = new Set<string>(this.sources);
    for (const s of other.sources) merged.add(s);
    return new TaintValue("tainted", merged);
  }

  meet(other: TaintValue): TaintValue {
    if (this.kind === "bottom" || other.kind === "bottom") return TaintValue.BOTTOM;
    if (this.kind === "top") return other;
    if (other.kind === "top") return this;
    if (this.kind === "clean" || other.kind === "clean") return TaintValue.CLEAN;
    const inter = new Set<string>();
    for (const s of this.sources) {
      if (other.sources.has(s)) inter.add(s);
    }
    return inter.size === 0 ? TaintValue.CLEAN : new TaintValue("tainted", inter);
  }
}

/**
 * Environment mapping variable names to `TaintValue`.
 * Unmapped variables default to `Clean` (unless `isTopState` is true, in which case `Top`).
 */
export class TaintEnv {
  constructor(
    public readonly vars: ReadonlyMap<string, TaintValue> = new Map(),
    public readonly isBottomState: boolean = false,
    public readonly isTopState: boolean = false,
  ) {}

  static top(): TaintEnv {
    return new TaintEnv(new Map(), false, true);
  }

  static empty(): TaintEnv {
    return new TaintEnv(new Map(), false, false);
  }

  static bottom(): TaintEnv {
    return new TaintEnv(new Map(), true, false);
  }

  get(varName: string): TaintValue {
    if (this.isBottomState) return TaintValue.BOTTOM;
    if (this.isTopState) return TaintValue.TOP;
    return this.vars.get(varName) ?? TaintValue.CLEAN;
  }

  set(varName: string, value: TaintValue): TaintEnv {
    if (this.isBottomState || value.isBottom()) return TaintEnv.bottom();
    const next = new Map(this.vars);
    if (value.isClean() && !this.isTopState) {
      next.delete(varName);
    } else {
      next.set(varName, value);
    }
    return new TaintEnv(next, false, this.isTopState);
  }

  isTainted(varName: string): boolean {
    return this.get(varName).isTainted();
  }

  clone(): TaintEnv {
    return new TaintEnv(new Map(this.vars), this.isBottomState, this.isTopState);
  }
}

/**
 * Cousot-style `AbstractDomain<TaintEnv>` for information-flow taint analysis.
 */
export class TaintDomain implements AbstractDomain<TaintEnv> {
  readonly name: string = "TaintDomain";

  top(): TaintEnv {
    return TaintEnv.top();
  }

  bottom(): TaintEnv {
    return TaintEnv.bottom();
  }

  isBottom(state: TaintEnv): boolean {
    return state.isBottomState;
  }

  isTop(state: TaintEnv): boolean {
    return !state.isBottomState && state.isTopState && state.vars.size === 0;
  }

  isLeq(a: TaintEnv, b: TaintEnv): boolean {
    if (a.isBottomState || this.isTop(b)) return true;
    if (b.isBottomState || this.isTop(a)) return false;
    if (a.isTopState && !b.isTopState) return false;
    const keys = new Set<string>([...a.vars.keys(), ...b.vars.keys()]);
    for (const k of keys) {
      if (!a.get(k).isLeq(b.get(k))) return false;
    }
    return true;
  }

  join(a: TaintEnv, b: TaintEnv): TaintEnv {
    if (a.isBottomState) return b.clone();
    if (b.isBottomState) return a.clone();
    if (this.isTop(a) || this.isTop(b)) return TaintEnv.top();
    const next = new Map<string, TaintValue>();
    const isTop = a.isTopState || b.isTopState;
    const keys = new Set<string>([...a.vars.keys(), ...b.vars.keys()]);
    for (const k of keys) {
      const joined = a.get(k).join(b.get(k));
      if (!joined.isClean() || isTop) {
        next.set(k, joined);
      }
    }
    return new TaintEnv(next, false, isTop);
  }

  meet(a: TaintEnv, b: TaintEnv): TaintEnv {
    if (a.isBottomState || b.isBottomState) return TaintEnv.bottom();
    const next = new Map<string, TaintValue>();
    const isTop = a.isTopState && b.isTopState;
    const keys = new Set<string>([...a.vars.keys(), ...b.vars.keys()]);
    for (const k of keys) {
      const m = a.get(k).meet(b.get(k));
      if (m.isBottom()) return TaintEnv.bottom();
      if (!m.isClean() || isTop) {
        next.set(k, m);
      }
    }
    return new TaintEnv(next, false, isTop);
  }

  widen(a: TaintEnv, b: TaintEnv): TaintEnv {
    const joined = this.join(a, b);
    if (joined.isBottomState || joined.isTopState) return joined;
    const next = new Map<string, TaintValue>();
    for (const [k, v] of joined.vars) {
      if (v.kind === "tainted" && v.sources.size > 8) {
        next.set(k, TaintValue.TOP);
      } else {
        next.set(k, v);
      }
    }
    return new TaintEnv(next, false, false);
  }

  narrow(a: TaintEnv, b: TaintEnv): TaintEnv {
    return this.meet(a, b);
  }

  clone(state: TaintEnv): TaintEnv {
    return state.clone();
  }

  equals(a: TaintEnv, b: TaintEnv): boolean {
    if (a.isBottomState !== b.isBottomState) return false;
    if (a.isBottomState) return true;
    if (a.isTopState !== b.isTopState) return false;
    const keys = new Set<string>([...a.vars.keys(), ...b.vars.keys()]);
    for (const k of keys) {
      if (!a.get(k).equals(b.get(k))) return false;
    }
    return true;
  }

  /**
   * Combines taint from multiple expression/argument inputs.
   */
  propagate(args: readonly TaintValue[]): TaintValue {
    let acc = TaintValue.CLEAN;
    for (const arg of args) {
      acc = acc.join(arg);
    }
    return acc;
  }

  /**
   * Marks `varName` as sanitized (`Clean`).
   */
  sanitize(state: TaintEnv, varName: string): TaintEnv {
    if (state.isBottomState) return state;
    const next = new Map(state.vars);
    if (state.isTopState) {
      next.set(varName, TaintValue.CLEAN);
    } else {
      next.delete(varName);
    }
    return new TaintEnv(next, false, state.isTopState);
  }

  /**
   * Marks `varName` as tainted from `source`.
   */
  taint(state: TaintEnv, varName: string, source: string): TaintEnv {
    return state.set(varName, TaintValue.tainted(source));
  }

  isTainted(state: TaintEnv, varName: string): boolean {
    return state.isTainted(varName);
  }
}
