// SPDX-License-Identifier: AGPL-3.0-or-later
// PSCAD Semantic Queries.

import { ScratchPool } from "../../std/alloc/scratch-pool";
import { PscadCircuit, pscadParsePscx } from "./pscx-parser";

export function pscadQueryNodeCount(pool: ptr<ScratchPool>, srcPtr: usize, srcLen: i32): i32 {
  let circ: ptr<PscadCircuit> = pscadParsePscx(pool, srcPtr, srcLen);
  return circ.nNodes;
}

export function pscadQueryBranchCount(pool: ptr<ScratchPool>, srcPtr: usize, srcLen: i32): i32 {
  let circ: ptr<PscadCircuit> = pscadParsePscx(pool, srcPtr, srcLen);
  return circ.nBranches;
}
