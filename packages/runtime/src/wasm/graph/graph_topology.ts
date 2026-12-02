// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { ChunkedUint32Array, createChunkedUint32Array, ChunkedInt32Array } from "../array";

/**
 * Unmanaged undirected/directed topology graph stored in chunked arena arrays for connected-component analysis.
 */
@unmanaged
export class ArenaTopologyGraph {
  nodeCount: u32;
  edgeCount: u32;
  edgesSrc: ChunkedUint32Array;
  edgesDst: ChunkedUint32Array;
  edgeFlags: ChunkedUint32Array;

  /** Initializes empty node and edge storage in linear memory. */
  init(): void {
    this.nodeCount = 0;
    this.edgeCount = 0;
    this.edgesSrc = createChunkedUint32Array(1024);
    this.edgesDst = createChunkedUint32Array(1024);
    this.edgeFlags = createChunkedUint32Array(1024);
  }

  /** Appends a directed/undirected edge `(src, dst)` with bit `flags` and updates `nodeCount`. */
  addEdge(src: u32, dst: u32, flags: u32 = 0): void {
    let idx = this.edgeCount++;
    this.edgesSrc.set(idx, src);
    this.edgesDst.set(idx, dst);
    this.edgeFlags.set(idx, flags);
    if (src >= this.nodeCount) this.nodeCount = src + 1;
    if (dst >= this.nodeCount) this.nodeCount = dst + 1;
  }

  /** ORs `flag` into the flag word of edge `edgeIdx`. */
  setEdgeFlag(edgeIdx: u32, flag: u32): void {
    let curr = this.edgeFlags.get(edgeIdx);
    this.edgeFlags.set(edgeIdx, curr | flag);
  }

  /** Returns `true` if `flag` is set on edge `edgeIdx`. */
  hasEdgeFlag(edgeIdx: u32, flag: u32): boolean {
    return (this.edgeFlags.get(edgeIdx) & flag) != 0;
  }

  /** Partitions all nodes into undirected connected components, writing cluster IDs into `componentMap` and returning the cluster count. */
  getConnectedComponents(componentMap: ChunkedInt32Array): u32 {
    let n = this.nodeCount;
    for (let i: u32 = 0; i < n; i++) {
      componentMap.set(i, -1);
    }
    let clusterCount: u32 = 0;

    for (let i: u32 = 0; i < n; i++) {
      if (componentMap.get(i) != -1) continue;
      let clusterId = clusterCount++;
      componentMap.set(i, clusterId);

      let changed = true;
      while (changed) {
        changed = false;
        for (let e: u32 = 0; e < this.edgeCount; e++) {
          let u = this.edgesSrc.get(e);
          let v = this.edgesDst.get(e);
          if (componentMap.get(u) == clusterId && componentMap.get(v) == -1) {
            componentMap.set(v, clusterId);
            changed = true;
          } else if (componentMap.get(v) == clusterId && componentMap.get(u) == -1) {
            componentMap.set(u, clusterId);
            changed = true;
          }
        }
      }
    }
    return clusterCount;
  }
}
