// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 1D Strided Integer Intervals (`SBGInterval`) and Multi-Dimensional Intervals (`MultiInterval` / `MDI`),
 * plus WASM Int32Array packing/unpacking helpers.
 */

import { wasmSbgIntervalIntersect } from "../wasm_kernels_bridge.js";
import { gcd, getSbgCoreWasm, isSafeSbgI32, lcm } from "./wasm_bridge.js";

/**
 * 1D strided integer interval $[lo, step, hi] = \{ x \in \mathbb{Z} \mid lo \le x \le hi \land (x - lo) \equiv 0 \pmod{step} \}$.
 * Normalizes `hi` so that `hi = lo + k * step` for some integer $k \ge 0$ whenever non-empty.
 */
export class SBGInterval {
  public readonly lo: number;
  public readonly step: number;
  public readonly hi: number;

  constructor(lo: number, step = 1, hi?: number) {
    const s = step <= 0 ? 1 : Math.trunc(step);
    const l = Math.trunc(lo);
    const hRaw = hi === undefined ? l : Math.trunc(hi);
    if (hRaw < l) {
      this.lo = 1;
      this.step = 1;
      this.hi = 0; // canonical empty interval
    } else {
      const rem = (hRaw - l) % s;
      this.lo = l;
      this.step = s;
      this.hi = hRaw - rem;
    }
  }

  /** Creates a canonical empty 1D interval. */
  static empty(): SBGInterval {
    return new SBGInterval(1, 1, 0);
  }

  /** True when the interval contains no integer elements (`hi < lo`). */
  isEmpty(): boolean {
    return this.hi < this.lo;
  }

  /** Cardinality (number of integer points) in this interval. */
  size(): number {
    if (this.isEmpty()) return 0;
    return Math.floor((this.hi - this.lo) / this.step) + 1;
  }

  /** Checks whether integer `x` belongs to $[lo, step, hi]$. */
  isIn(x: number): boolean {
    if (this.isEmpty()) return false;
    if (!Number.isInteger(x) || x < this.lo || x > this.hi) return false;
    return (x - this.lo) % this.step === 0;
  }

  /** Checks structural equality of two 1D strided intervals. */
  equals(other: SBGInterval): boolean {
    if (this.isEmpty() && other.isEmpty()) return true;
    if (this.isEmpty() || other.isEmpty()) return false;
    if (this.size() === 1 && other.size() === 1) return this.lo === other.lo;
    return this.lo === other.lo && this.step === other.step && this.hi === other.hi;
  }

  /** Checks whether `this` is a subset of `other` ($I_1 \subseteq I_2$). */
  subseteq(other: SBGInterval): boolean {
    if (this.isEmpty()) return true;
    if (other.isEmpty()) return false;
    return this.cap(other).equals(this);
  }

  /**
   * Exact intersection of two strided intervals $[lo_1, s_1, hi_1] \cap [lo_2, s_2, hi_2]$.
   * Uses modular arithmetic and $\text{lcm}(s_1, s_2)$ as in `IntervalImp1::cap`.
   */
  cap(other: SBGInterval): SBGInterval {
    if (this.isEmpty() || other.isEmpty()) return SBGInterval.empty();
    const maxLo = Math.max(this.lo, other.lo);
    const minHi = Math.min(this.hi, other.hi);
    if (maxLo > minHi) return SBGInterval.empty();

    if (this.step > 1 && other.step > 1) {
      const wRes = wasmSbgIntervalIntersect(this.lo, this.step, this.hi, other.lo, other.step, other.hi);
      if (wRes === null) return SBGInterval.empty();
      if (wRes !== undefined) return new SBGInterval(wRes[0], wRes[1], wRes[2]);
    }

    const g = gcd(this.step, other.step);
    if ((this.lo - other.lo) % g !== 0) {
      return SBGInterval.empty();
    }

    const newStep = lcm(this.step, other.step);
    // Align starting from maxLo along `this`'s grid
    const rem1 = (maxLo - this.lo) % this.step;
    let candidate = rem1 === 0 ? maxLo : maxLo + (this.step - rem1);
    const maxSteps = Math.trunc(other.step / g);
    let found = false;
    for (let k = 0; k < maxSteps && candidate <= minHi; k++) {
      if ((candidate - other.lo) % other.step === 0) {
        found = true;
        break;
      }
      candidate += this.step;
    }
    if (!found || candidate > minHi) return SBGInterval.empty();
    return new SBGInterval(candidate, newStep, minHi);
  }

  /**
   * Set difference $I_1 \setminus I_2$ decomposed into mutually disjoint strided intervals,
   * matching `IntervalImp1::diff` in `SBGraphs_graph_definition.h`.
   */
  diff(other: SBGInterval): SBGInterval[] {
    if (this.isEmpty()) return [];
    const inter = this.cap(other);
    if (inter.isEmpty()) return [this];

    const result: SBGInterval[] = [];
    // Elements strictly before `inter.lo`
    if (this.lo < inter.lo) {
      const left = new SBGInterval(this.lo, this.step, inter.lo - this.step);
      if (!left.isEmpty()) result.push(left);
    }
    // Elements strictly after `inter.hi`
    if (this.hi > inter.hi) {
      const right = new SBGInterval(inter.hi + this.step, this.step, this.hi);
      if (!right.isEmpty()) result.push(right);
    }
    // Interleaved residue classes within [inter.lo, inter.hi] when inter.step > this.step
    if (inter.step > this.step) {
      const ratio = Math.trunc(inter.step / this.step);
      for (let r = 1; r < ratio; r++) {
        const resInt = new SBGInterval(inter.lo + r * this.step, inter.step, inter.hi);
        if (!resInt.isEmpty()) result.push(resInt);
      }
    }
    return result;
  }

  /** Shifts the interval by `+off`: $[lo + off, step, hi + off]$. */
  offset(off: number): SBGInterval {
    if (this.isEmpty()) return this;
    return new SBGInterval(this.lo + off, this.step, this.hi + off);
  }

  /** Scales the interval by a positive integer factor $g > 0$: $[g \cdot lo, g \cdot step, g \cdot hi]$. */
  scale(gain: number): SBGInterval {
    if (this.isEmpty()) return this;
    if (gain === 0) return new SBGInterval(0, 1, 0);
    const g = Math.trunc(gain);
    if (g > 0) {
      return new SBGInterval(this.lo * g, this.step * g, this.hi * g);
    }
    const a = this.hi * g;
    const b = this.lo * g;
    return new SBGInterval(a, Math.abs(g) * this.step, b);
  }

  /** Checks if two intervals can be compacted into a single contiguous strided interval. */
  canCompact(other: SBGInterval): boolean {
    if (this.isEmpty() || other.isEmpty()) return false;
    if (this.size() > 1 && other.size() > 1 && this.step !== other.step) return false;
    const s = this.size() > 1 ? this.step : other.size() > 1 ? other.step : Math.abs(other.lo - this.lo) || 1;
    if (
      this.hi + s === other.lo &&
      (this.size() === 1 || this.step === s) &&
      (other.size() === 1 || other.step === s)
    ) {
      return true;
    }
    if (
      other.hi + s === this.lo &&
      (this.size() === 1 || this.step === s) &&
      (other.size() === 1 || other.step === s)
    ) {
      return true;
    }
    return false;
  }

  /** Compacts two adjacent strided intervals into a single `SBGInterval`. */
  compact(other: SBGInterval): SBGInterval {
    const lo = Math.min(this.lo, other.lo);
    const hi = Math.max(this.hi, other.hi);
    const s = this.size() > 1 ? this.step : other.size() > 1 ? other.step : Math.max(1, Math.abs(other.lo - this.lo));
    return new SBGInterval(lo, s, hi);
  }

  toString(): string {
    if (this.isEmpty()) return "∅";
    return this.step === 1 ? `[${this.lo}:${this.hi}]` : `[${this.lo}:${this.step}:${this.hi}]`;
  }
}

export function packMdiInto(mdi: MultiInterval, dims: number, dst: Int32Array, offset: number): boolean {
  if (mdi.intervals.length !== dims) return false;
  let k = offset;
  for (let d = 0; d < dims; d++) {
    const iv = mdi.intervals[d]!;
    if (!isSafeSbgI32(iv.lo) || !isSafeSbgI32(iv.step) || !isSafeSbgI32(iv.hi)) return false;
    dst[k++] = iv.lo;
    dst[k++] = iv.step;
    dst[k++] = iv.hi;
  }
  return true;
}

export function packMdisInto(atoms: readonly MultiInterval[], dims: number, dst: Int32Array): boolean {
  const stride = dims * 3;
  for (let i = 0; i < atoms.length; i++) {
    if (!packMdiInto(atoms[i]!, dims, dst, i * stride)) return false;
  }
  return true;
}

export function unpackMdisFrom(src: Int32Array, count: number, dims: number): MultiInterval[] {
  const out: MultiInterval[] = new Array(count);
  let k = 0;
  for (let i = 0; i < count; i++) {
    const ivs: SBGInterval[] = new Array(dims);
    for (let d = 0; d < dims; d++) {
      const lo = src[k++]!;
      const step = src[k++]!;
      const hi = src[k++]!;
      ivs[d] = new SBGInterval(lo, step, hi);
    }
    out[i] = new MultiInterval(ivs);
  }
  return out;
}

/**
 * Multi-Dimensional Interval (`MDI` / `MultiInterImp1`): Cartesian product
 * $I_1 \times I_2 \times \dots \times I_d$ of 1D strided integer intervals.
 */
export class MultiInterval {
  public readonly intervals: readonly SBGInterval[];

  constructor(intervals: readonly SBGInterval[]) {
    this.intervals = intervals;
  }

  /** Convenience constructor from `[lo, hi]` or `[lo, step, hi]` tuples. */
  static fromBounds(bounds: readonly (readonly [number, number] | readonly [number, number, number])[]): MultiInterval {
    return new MultiInterval(
      bounds.map((b) => (b.length === 2 ? new SBGInterval(b[0], 1, b[1]) : new SBGInterval(b[0], b[1], b[2]))),
    );
  }

  /** Number of dimensions $d$. */
  arity(): number {
    return this.intervals.length;
  }

  /** True if any dimension is empty. */
  isEmpty(): boolean {
    if (this.intervals.length === 0) return true;
    return this.intervals.some((iv) => iv.isEmpty());
  }

  /** Total number of integer lattice points in the multi-interval. */
  size(): number {
    if (this.isEmpty()) return 0;
    let prod = 1;
    for (const iv of this.intervals) {
      prod *= iv.size();
    }
    return prod;
  }

  /** Checks whether lattice point `pt` belongs to this multi-interval. */
  isIn(pt: readonly number[]): boolean {
    if (pt.length !== this.intervals.length || this.isEmpty()) return false;
    for (let d = 0; d < pt.length; d++) {
      if (!this.intervals[d]!.isIn(pt[d]!)) return false;
    }
    return true;
  }

  /** Lexicographically smallest lattice point in this multi-interval. */
  minElem(): number[] | null {
    if (this.isEmpty()) return null;
    return this.intervals.map((iv) => iv.lo);
  }

  /** Lexicographically largest lattice point in this multi-interval. */
  maxElem(): number[] | null {
    if (this.isEmpty()) return null;
    return this.intervals.map((iv) => iv.hi);
  }

  /** Structural equality check. */
  equals(other: MultiInterval): boolean {
    if (this.isEmpty() && other.isEmpty()) return true;
    if (this.arity() !== other.arity()) return false;
    for (let d = 0; d < this.intervals.length; d++) {
      if (!this.intervals[d]!.equals(other.intervals[d]!)) return false;
    }
    return true;
  }

  /** Subset check $M_1 \subseteq M_2$. */
  subseteq(other: MultiInterval): boolean {
    if (this.isEmpty()) return true;
    if (other.isEmpty() || this.arity() !== other.arity()) return false;
    for (let d = 0; d < this.intervals.length; d++) {
      if (!this.intervals[d]!.subseteq(other.intervals[d]!)) return false;
    }
    return true;
  }

  /** Component-wise intersection $M_1 \cap M_2$. */
  cap(other: MultiInterval): MultiInterval {
    if (this.arity() !== other.arity()) return new MultiInterval([SBGInterval.empty()]);
    const dims = this.intervals.length;
    if (dims >= 2 && !this.isEmpty() && !other.isEmpty()) {
      const w = getSbgCoreWasm();
      if (w && typeof w.sbg_mdiIntersect === "function") {
        const strideBytes = dims * 12;
        const aPtr = w.alloc!(strideBytes);
        const bPtr = w.alloc!(strideBytes);
        const outPtr = w.alloc!(strideBytes);
        try {
          const i32Len = dims * 3;
          const aView = new Int32Array(w.memory.buffer, aPtr, i32Len);
          const bView = new Int32Array(w.memory.buffer, bPtr, i32Len);
          if (packMdiInto(this, dims, aView, 0) && packMdiInto(other, dims, bView, 0)) {
            const ok = w.sbg_mdiIntersect(aPtr, bPtr, dims, outPtr);
            if (ok === 0) return new MultiInterval(this.intervals.map(() => SBGInterval.empty()));
            const outView = new Int32Array(w.memory.buffer, outPtr, i32Len);
            return unpackMdisFrom(outView, 1, dims)[0]!;
          }
        } finally {
          w.free!(aPtr);
          w.free!(bPtr);
          w.free!(outPtr);
        }
      }
    }
    const out: SBGInterval[] = [];
    for (let d = 0; d < dims; d++) {
      const c = this.intervals[d]!.cap(other.intervals[d]!);
      if (c.isEmpty()) return new MultiInterval(this.intervals.map(() => SBGInterval.empty()));
      out.push(c);
    }
    return new MultiInterval(out);
  }

  /**
   * Multi-dimensional difference $M_1 \setminus M_2$ decomposed into mutually disjoint
   * `MultiInterval` boxes (`MultiInterImp1::diff` / `MDI::Minus`).
   */
  diff(other: MultiInterval): MultiInterval[] {
    if (this.isEmpty()) return [];
    const dims = this.intervals.length;
    if (dims >= 2 && dims === other.intervals.length && !other.isEmpty()) {
      const w = getSbgCoreWasm();
      if (w && typeof w.sbg_mdiDiff === "function") {
        const maxOut = Math.max(dims * 4, 16);
        const strideBytes = dims * 12;
        const aPtr = w.alloc!(strideBytes);
        const bPtr = w.alloc!(strideBytes);
        const interPtr = w.alloc!(strideBytes);
        const outPtr = w.alloc!(maxOut * strideBytes);
        try {
          const i32Len = dims * 3;
          const aView = new Int32Array(w.memory.buffer, aPtr, i32Len);
          const bView = new Int32Array(w.memory.buffer, bPtr, i32Len);
          if (packMdiInto(this, dims, aView, 0) && packMdiInto(other, dims, bView, 0)) {
            const count = w.sbg_mdiDiff(aPtr, bPtr, dims, outPtr, maxOut, interPtr);
            if (count >= 0) {
              if (count === 0) return [];
              const outView = new Int32Array(w.memory.buffer, outPtr, count * i32Len);
              return unpackMdisFrom(outView, count, dims);
            }
          }
        } finally {
          w.free!(aPtr);
          w.free!(bPtr);
          w.free!(interPtr);
          w.free!(outPtr);
        }
      }
    }
    const inter = this.cap(other);
    if (inter.isEmpty()) return [this];

    const result: MultiInterval[] = [];
    for (let d = 0; d < dims; d++) {
      const dimDiffs = this.intervals[d]!.diff(inter.intervals[d]!);
      for (const piece of dimDiffs) {
        if (piece.isEmpty()) continue;
        const box: SBGInterval[] = [];
        for (let k = 0; k < dims; k++) {
          if (k < d) {
            // Restrict prior dimensions to the intersection so pieces across dimensions are disjoint
            box.push(inter.intervals[k]!);
          } else if (k === d) {
            box.push(piece);
          } else {
            box.push(this.intervals[k]!);
          }
        }
        result.push(new MultiInterval(box));
      }
    }
    return result;
  }

  /** Cartesian product $M_1 \times M_2$. */
  crossProd(other: MultiInterval): MultiInterval {
    return new MultiInterval([...this.intervals, ...other.intervals]);
  }

  /**
   * Checks if two `MultiInterval`s agree on all dimensions except at most one dimension
   * where their 1D intervals can be compacted (`MDI::Compatibles`).
   */
  canCompact(other: MultiInterval): boolean {
    if (this.isEmpty() || other.isEmpty() || this.arity() !== other.arity()) return false;
    let diffDim = -1;
    for (let d = 0; d < this.intervals.length; d++) {
      if (!this.intervals[d]!.equals(other.intervals[d]!)) {
        if (diffDim !== -1) return false;
        diffDim = d;
      }
    }
    if (diffDim === -1) return true;
    return this.intervals[diffDim]!.canCompact(other.intervals[diffDim]!);
  }

  /** Compacts two compatible `MultiInterval`s into a single `MultiInterval`. */
  compact(other: MultiInterval): MultiInterval {
    if (this.equals(other)) return this;
    const out: SBGInterval[] = [];
    for (let d = 0; d < this.intervals.length; d++) {
      if (this.intervals[d]!.equals(other.intervals[d]!)) {
        out.push(this.intervals[d]!);
      } else {
        out.push(this.intervals[d]!.compact(other.intervals[d]!));
      }
    }
    return new MultiInterval(out);
  }

  /** Applies an affine offset `gain * x + offset` per dimension. */
  applyOffset(gain: readonly number[], offset: readonly number[]): MultiInterval {
    if (this.isEmpty()) return this;
    const out: SBGInterval[] = [];
    for (let d = 0; d < this.intervals.length; d++) {
      const g = gain[d] ?? 1;
      const o = offset[d] ?? 0;
      out.push(this.intervals[d]!.scale(g).offset(o));
    }
    return new MultiInterval(out);
  }

  toString(): string {
    if (this.isEmpty()) return "∅";
    return this.intervals.map((iv) => iv.toString()).join("×");
  }
}

/** Alias matching `CIFASIS/modelicacc`'s `MDI` class name. */
export { MultiInterval as MDI };
