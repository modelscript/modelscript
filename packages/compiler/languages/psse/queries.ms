// SPDX-License-Identifier: AGPL-3.0-or-later
// PSS/E Semantic Queries.

import { ScratchPool } from "../../std/alloc/scratch-pool";
import { PsseRawCase, psseParseRaw } from "./raw-parser";

export function psseQueryBusCount(pool: ptr<ScratchPool>, srcPtr: usize, srcLen: i32): i32 {
  let raw: ptr<PsseRawCase> = psseParseRaw(pool, srcPtr, srcLen);
  return raw.nBuses;
}

export function psseQueryHasSlack(pool: ptr<ScratchPool>, srcPtr: usize, srcLen: i32): bool {
  let raw: ptr<PsseRawCase> = psseParseRaw(pool, srcPtr, srcLen);
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    if (raw.busTypes[i] == 0) return true;
  }
  return false;
}
