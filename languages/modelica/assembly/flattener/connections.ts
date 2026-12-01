// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { atomicChunkAlloc } from "../arena";
import { ChunkedUint32Array, createChunkedUint32Array } from "../array";
import { CONN_PAIR_SLOTS, CONN_PAIR_MASK } from "./constants";
import { nextConnPairIdx, getConnPairBuf, setConnPairBuf } from "./state";

/**
 * Zero-cost unmanaged view over a connection pair 4-tuple: [var1, var2, isFlow, isBoundary].
 */
@unmanaged
export class ConnectionPairView {
  /** Underlying flat `ChunkedUint32Array` storing stride-4 connection records. */
  private _data: ChunkedUint32Array;
  /** Element offset (`pairIndex * 4`) into `_data`. */
  private _offset: u32;

  /** Allocates or reuses a ring-buffer `ConnectionPairView` slot pointing to `pairIndex` in `data`. */
  @inline static at(data: ChunkedUint32Array, pairIndex: u32): ConnectionPairView {
    if (getConnPairBuf() == 0) {
      setConnPairBuf(atomicChunkAlloc(CONN_PAIR_SLOTS * (sizeof<usize>() * 2)));
    }
    let slot = (nextConnPairIdx()) & CONN_PAIR_MASK;
    let a = changetype<ConnectionPairView>(getConnPairBuf() + slot * (sizeof<usize>() * 2));
    a._data = data;
    a._offset = pairIndex * 4;
    return a;
  }

  /** First connected variable ID (`VarId`) at word `+0`. */
  @inline get var1(): u32 { return this._data.get(this._offset + 0); }
  @inline set var1(val: u32) { this._data.set(this._offset + 0, val); }

  /** Second connected variable ID (`VarId`) at word `+1`. */
  @inline get var2(): u32 { return this._data.get(this._offset + 1); }
  @inline set var2(val: u32) { this._data.set(this._offset + 1, val); }

  /** `true` if this pair connects `flow` variables (sum-to-zero equation), `false` for potential variables (equality equation), stored at word `+2`. */
  @inline get isFlow(): bool { return this._data.get(this._offset + 2) != 0; }
  @inline set isFlow(val: bool) { this._data.set(this._offset + 2, val ? 1 : 0); }

  /** `true` if one endpoint is an outside/boundary connector (`connect(outside, inside)`), stored at word `+3`. */
  @inline get isBoundary(): bool { return this._data.get(this._offset + 3) != 0; }
  @inline set isBoundary(val: bool) { this._data.set(this._offset + 3, val ? 1 : 0); }

  /** Writes all four fields (`var1`, `var2`, `isFlow`, `isBoundary`) of the stride-4 connection record. */
  @inline set(var1: u32, var2: u32, isFlow: bool, isBoundary: bool): void {
    this._data.set(this._offset + 0, var1);
    this._data.set(this._offset + 1, var2);
    this._data.set(this._offset + 2, isFlow ? 1 : 0);
    this._data.set(this._offset + 3, isBoundary ? 1 : 0);
  }
}

/**
 * Encapsulated Union-Find Disjoint Set across connected components with connector cardinality tracking.
 */
@unmanaged
export class DisjointSet {
  /** Union-Find parent pointer array indexed by `VarId`. */
  parent: ChunkedUint32Array;
  /** Union-Find subtree rank upper bound indexed by `VarId`. */
  rank: ChunkedUint32Array;
  /** Number of `connect(...)` clauses referencing each connector variable (`cardinality(c)`). */
  cardinality: ChunkedUint32Array;
  /** Current initialized variable capacity across `parent`, `rank`, and `cardinality`. */
  capacity: u32;

  /** Allocates and initializes a new `DisjointSet` in linear memory. */
  @inline static create(initialCapacity: u32 = 256): DisjointSet {
    let ptr = atomicChunkAlloc(offsetof<DisjointSet>());
    let ds = changetype<DisjointSet>(ptr);
    ds.init(initialCapacity);
    return ds;
  }

  /** Allocates the backing chunked arrays and initializes `0..initialCapacity` as singleton sets. */
  init(initialCapacity: u32 = 256): void {
    this.capacity = initialCapacity;
    this.parent = createChunkedUint32Array(initialCapacity);
    this.rank = createChunkedUint32Array(initialCapacity);
    this.cardinality = createChunkedUint32Array(initialCapacity);
    for (let i: u32 = 0; i < initialCapacity; i++) {
      this.parent.set(i, i);
      this.rank.set(i, 0);
      this.cardinality.set(i, 0);
    }
  }

  /** Resets all sets in `0..initialCapacity` to singletons with zero cardinality without reallocating. */
  reset(initialCapacity: u32 = 256): void {
    this.capacity = initialCapacity;
    for (let i: u32 = 0; i < initialCapacity; i++) {
      this.parent.set(i, i);
      this.rank.set(i, 0);
      this.cardinality.set(i, 0);
    }
  }

  /** Dynamically grows the initialized singleton range to cover `varId`. */
  ensureCapacity(varId: u32): void {
    if (varId >= this.capacity) {
      let newCap = (varId + 1) * 2;
      for (let i = this.capacity; i < newCap; i++) {
        this.parent.set(i, i);
        this.rank.set(i, 0);
        this.cardinality.set(i, 0);
      }
      this.capacity = newCap;
    }
  }

  /** Returns the canonical representative `VarId` for the connected component containing `v` (with iterative path compression). */
  find(v: u32): u32 {
    this.ensureCapacity(v);
    let root = v;
    let p = this.parent.get(root);
    while (p != root) {
      this.ensureCapacity(p);
      root = p;
      p = this.parent.get(root);
    }
    let curr = v;
    while (curr != root) {
      let next = this.parent.get(curr);
      this.parent.set(curr, root);
      curr = next;
    }
    return root;
  }

  /** Merges the connected component sets containing `v1` and `v2` using union-by-rank. */
  union(v1: u32, v2: u32): void {
    let r1 = this.find(v1);
    let r2 = this.find(v2);
    if (r1 == r2) return;
    let rk1 = this.rank.get(r1);
    let rk2 = this.rank.get(r2);
    if (rk1 < rk2) {
      this.parent.set(r1, r2);
    } else if (rk1 > rk2) {
      this.parent.set(r2, r1);
    } else {
      this.parent.set(r2, r1);
      this.rank.set(r1, rk1 + 1);
    }
  }

  /** Returns the number of `connect(...)` equations referencing `v`. */
  getCardinality(v: u32): u32 {
    this.ensureCapacity(v);
    return this.cardinality.get(v);
  }

  /** Increments the connection cardinality counter for `v` by `1`. */
  incrementCardinality(v: u32): void {
    this.ensureCapacity(v);
    this.cardinality.set(v, this.cardinality.get(v) + 1);
  }
}
