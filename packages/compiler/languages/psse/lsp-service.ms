// SPDX-License-Identifier: AGPL-3.0-or-later
// PSS/E Language Server Diagnostics & Hover Helpers.

import { ScratchPool, scratchPoolNew } from "../../std/alloc/scratch-pool";
import { diagBufEmit, diagBufNew, stdBufI32, stdBufNew, stdBufStr } from "../../std/text/buf";
import { PsseRawCase, psseParseRaw } from "./raw-parser";

export function psseLspDiagnostics(srcPtr: usize, srcLen: i32): usize {
  let pool: ptr<ScratchPool> = scratchPoolNew(1024 * 1024);
  let raw: ptr<PsseRawCase> = psseParseRaw(pool, srcPtr, srcLen);
  let dbuf: usize = diagBufNew(0, 16);
  if (raw.nBuses == 0) {
    diagBufEmit(dbuf, 1001, 0, srcLen, "PSS/E .raw file contains no buses" as ptr<u8> as usize, 33);
  } else {
    let hasSlack: bool = false;
    for (let i: i32 = 0; i < raw.nBuses; i += 1) {
      if (raw.busTypes[i] == 0) { hasSlack = true; break; }
    }
    if (!hasSlack) {
      diagBufEmit(dbuf, 2001, 0, 1, "PSS/E .raw case has no Slack (Type 3) bus" as ptr<u8> as usize, 41);
    }
  }
  return dbuf;
}

export function psseLspHover(srcPtr: usize, srcLen: i32): usize {
  let pool: ptr<ScratchPool> = scratchPoolNew(1024 * 1024);
  let raw: ptr<PsseRawCase> = psseParseRaw(pool, srcPtr, srcLen);
  let buf: usize = stdBufNew(64);
  stdBufStr(buf, "PSS/E Case: buses=" as ptr<u8>);
  stdBufI32(buf, raw.nBuses);
  stdBufStr(buf, " branches=" as ptr<u8>);
  stdBufI32(buf, raw.nBranches);
  return buf;
}
