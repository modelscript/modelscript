// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Disjoint Multi-Interval Set (`SBGSet` / `SetImp1`).
 */

import { MultiInterval, packMdisInto, SBGInterval, unpackMdisFrom } from "./intervals.js";
import { comparePointsLex, getSbgCoreWasm } from "./wasm_bridge.js";

/**
 * Set of integer lattice points represented as a finite disjoint union of `MultiInterval`
 * atoms (`SetImp1` in `SBGraphs_graph_definition.h`).
 */
export class SBGSet {
  public readonly atoms: readonly MultiInterval[];

  constructor(atoms: readonly MultiInterval[] = []) {
    const disjoint: MultiInterval[] = [];
    for (const candidate of atoms) {
      if (candidate.isEmpty()) continue;
      let fragments: MultiInterval[] = [candidate];
      for (const existing of disjoint) {
        const nextFragments: MultiInterval[] = [];
        for (const frag of fragments) {
          nextFragments.push(...frag.diff(existing));
        }
        fragments = nextFragments;
        if (fragments.length === 0) break;
      }
      disjoint.push(...fragments);
    }
    this.atoms = SBGSet.compactAtoms(disjoint);
  }

  private static compactAtoms(atoms: MultiInterval[]): MultiInterval[] {
    const list = atoms.filter((a) => !a.isEmpty());
    if (list.length >= 2) {
      const dims = list[0]!.arity();
      if (dims > 0) {
        const w = getSbgCoreWasm();
        if (w && typeof w.sbg_compactMdis === "function") {
          const i32Count = list.length * dims * 3;
          const ptr = w.alloc!(i32Count * 4);
          try {
            const view = new Int32Array(w.memory.buffer, ptr, i32Count);
            if (packMdisInto(list, dims, view)) {
              const newCount = w.sbg_compactMdis(ptr, list.length, dims);
              const outView = new Int32Array(w.memory.buffer, ptr, newCount * dims * 3);
              return unpackMdisFrom(outView, newCount, dims);
            }
          } finally {
            w.free!(ptr);
          }
        }
      }
    }
    let changed = true;
    while (changed && list.length > 1) {
      changed = false;
      outer: for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          if (list[i]!.canCompact(list[j]!)) {
            list[i] = list[i]!.compact(list[j]!);
            list.splice(j, 1);
            changed = true;
            break outer;
          }
        }
      }
    }
    list.sort((a, b) => {
      const ma = a.minElem();
      const mb = b.minElem();
      if (!ma || !mb) return 0;
      return comparePointsLex(ma, mb);
    });
    return list;
  }

  static empty(): SBGSet {
    return new SBGSet([]);
  }

  static fromInterval(lo: number, step: number, hi: number): SBGSet {
    return new SBGSet([new MultiInterval([new SBGInterval(lo, step, hi)])]);
  }

  static fromMDI(mdi: MultiInterval): SBGSet {
    return new SBGSet([mdi]);
  }

  isEmpty(): boolean {
    return this.atoms.length === 0;
  }

  arity(): number {
    return this.atoms[0]?.arity() ?? 0;
  }

  size(): number {
    let total = 0;
    for (const a of this.atoms) total += a.size();
    return total;
  }

  isIn(pt: readonly number[]): boolean {
    return this.atoms.some((a) => a.isIn(pt));
  }

  minElem(): number[] | null {
    let best: number[] | null = null;
    for (const a of this.atoms) {
      const m = a.minElem();
      if (m && (!best || comparePointsLex(m, best) < 0)) {
        best = m;
      }
    }
    return best;
  }

  maxElem(): number[] | null {
    let best: number[] | null = null;
    for (const a of this.atoms) {
      const m = a.maxElem();
      if (m && (!best || comparePointsLex(m, best) > 0)) {
        best = m;
      }
    }
    return best;
  }

  /** Set intersection $S_1 \cap S_2$. */
  cap(other: SBGSet): SBGSet {
    if (this.isEmpty() || other.isEmpty()) return SBGSet.empty();
    const countA = this.atoms.length;
    const countB = other.atoms.length;
    const dims = this.arity();
    if (dims > 0 && dims === other.arity() && countA * countB >= 2) {
      const w = getSbgCoreWasm();
      if (w && typeof w.sbg_setCap === "function") {
        const strideI32 = dims * 3;
        const maxOut = countA * countB;
        const aPtr = w.alloc!(countA * strideI32 * 4);
        const bPtr = w.alloc!(countB * strideI32 * 4);
        const outPtr = w.alloc!(maxOut * strideI32 * 4);
        try {
          const aView = new Int32Array(w.memory.buffer, aPtr, countA * strideI32);
          const bView = new Int32Array(w.memory.buffer, bPtr, countB * strideI32);
          if (packMdisInto(this.atoms, dims, aView) && packMdisInto(other.atoms, dims, bView)) {
            const outCount = w.sbg_setCap(aPtr, countA, bPtr, countB, dims, outPtr, maxOut);
            if (outCount >= 0) {
              if (outCount === 0) return SBGSet.empty();
              const outView = new Int32Array(w.memory.buffer, outPtr, outCount * strideI32);
              return new SBGSet(unpackMdisFrom(outView, outCount, dims));
            }
          }
        } finally {
          w.free!(aPtr);
          w.free!(bPtr);
          w.free!(outPtr);
        }
      }
    }
    const out: MultiInterval[] = [];
    for (const a of this.atoms) {
      for (const b of other.atoms) {
        const c = a.cap(b);
        if (!c.isEmpty()) out.push(c);
      }
    }
    return new SBGSet(out);
  }

  /** Set union $S_1 \cup S_2$. */
  cup(other: SBGSet): SBGSet {
    if (this.isEmpty()) return other;
    if (other.isEmpty()) return this;
    return new SBGSet([...this.atoms, ...other.atoms]);
  }

  /** Set difference $S_1 \setminus S_2$. */
  diff(other: SBGSet): SBGSet {
    if (this.isEmpty() || other.isEmpty()) return this;
    let fragments: MultiInterval[] = [...this.atoms];
    for (const b of other.atoms) {
      const next: MultiInterval[] = [];
      for (const frag of fragments) {
        next.push(...frag.diff(b));
      }
      fragments = next;
      if (fragments.length === 0) break;
    }
    return new SBGSet(fragments);
  }

  /** Subset check $S_1 \subseteq S_2$. */
  subseteq(other: SBGSet): boolean {
    return this.diff(other).isEmpty();
  }

  /** Set equality $S_1 = S_2$. */
  equals(other: SBGSet): boolean {
    return this.subseteq(other) && other.subseteq(this);
  }

  /** Cartesian product $S_1 \times S_2$. */
  crossProd(other: SBGSet): SBGSet {
    if (this.isEmpty() || other.isEmpty()) return SBGSet.empty();
    const out: MultiInterval[] = [];
    for (const a of this.atoms) {
      for (const b of other.atoms) {
        out.push(a.crossProd(b));
      }
    }
    return new SBGSet(out);
  }

  toString(): string {
    if (this.isEmpty()) return "{}";
    return `{${this.atoms.map((a) => a.toString()).join(" ∪ ")}}`;
  }
}
