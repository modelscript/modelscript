// SPDX-License-Identifier: AGPL-3.0-or-later
// PSCAD Language Server Diagnostics & Hover Helpers.

import { ScratchPool, scratchPoolNew } from "../../std/alloc/scratch-pool";
import { diagBufEmit, diagBufNew, stdBufI32, stdBufNew, stdBufStr } from "../../std/text/buf";
import { PscadCircuit, pscadParsePscx } from "./pscx-parser";

export function pscadLspDiagnostics(srcPtr: usize, srcLen: i32): usize {
  let pool: ptr<ScratchPool> = scratchPoolNew(1024 * 1024);
  let circ: ptr<PscadCircuit> = pscadParsePscx(pool, srcPtr, srcLen);
  let dbuf: usize = diagBufNew(0, 16);
  if (circ.nBranches == 0 && circ.nSources == 0) {
    diagBufEmit(dbuf, 1001, 0, srcLen, "PSCAD .pscx schematic contains no EMT components" as ptr<u8> as usize, 48);
  }
  return dbuf;
}

export function pscadLspHover(srcPtr: usize, srcLen: i32): usize {
  let pool: ptr<ScratchPool> = scratchPoolNew(1024 * 1024);
  let circ: ptr<PscadCircuit> = pscadParsePscx(pool, srcPtr, srcLen);
  let buf: usize = stdBufNew(64);
  stdBufStr(buf, "PSCAD EMT: nodes=" as ptr<u8>);
  stdBufI32(buf, circ.nNodes);
  stdBufStr(buf, " branches=" as ptr<u8>);
  stdBufI32(buf, circ.nBranches);
  return buf;
}
