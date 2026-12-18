// SPDX-License-Identifier: AGPL-3.0-or-later
// PSCAD Schematic Symbol Indexer.

import { ScratchPool } from "../../std/alloc/scratch-pool";
import { PscadCircuit, pscadParsePscx } from "./pscx-parser";

export struct PscadIndex {
  nNodes: i32;
  nBranches: i32;
  nSources: i32;
}

export function pscadIndexPscx(pool: ptr<ScratchPool>, srcPtr: usize, srcLen: i32): ptr<PscadIndex> {
  let circ: ptr<PscadCircuit> = pscadParsePscx(pool, srcPtr, srcLen);
  let idx: ptr<PscadIndex> = pool.allocBytes(sizeof(PscadIndex) as i32) as ptr<PscadIndex>;
  idx.nNodes = circ.nNodes;
  idx.nBranches = circ.nBranches;
  idx.nSources = circ.nSources;
  return idx;
}
