// SPDX-License-Identifier: AGPL-3.0-or-later
// PSS/E Symbol Indexer (Buses & Branches).

import { ScratchPool } from "../../std/alloc/scratch-pool";
import { PsseRawCase, psseParseRaw } from "./raw-parser";

export struct PsseIndex {
  nBuses: i32;
  nBranches: i32;
  busIds: ptr<i32>;
  busTypes: ptr<i32>;
}

export function psseIndexRaw(pool: ptr<ScratchPool>, srcPtr: usize, srcLen: i32): ptr<PsseIndex> {
  let raw: ptr<PsseRawCase> = psseParseRaw(pool, srcPtr, srcLen);
  let idx: ptr<PsseIndex> = pool.allocBytes(sizeof(PsseIndex) as i32) as ptr<PsseIndex>;
  idx.nBuses = raw.nBuses;
  idx.nBranches = raw.nBranches;
  idx.busIds = raw.busIds;
  idx.busTypes = raw.busTypes;
  return idx;
}

export function psseLookupBus(idx: ptr<PsseIndex>, busId: i32): i32 {
  for (let i: i32 = 0; i < idx.nBuses; i += 1) {
    if (idx.busIds[i] == busId) return i;
  }
  return -1;
}
