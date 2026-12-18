// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSCAD V4 .psc Importer, T-Line Bergeron Calculator, & Binary .psout Writer.

import {
  BC_LE,
  BinaryCodecSchema,
  bcAddF64,
  bcAddMagic,
  bcAddU32,
  bcSchemaNew,
} from "../../dsl/binary-codec";
import { CstNode, cstNodePtr } from "../../dsl/linear-cst";
import { ScratchPool } from "../../std/alloc/scratch-pool";
import { sqrtF64 } from "../../std/math/elementary";
import { EmtSolver } from "../../std/domain/power/power-systems";
import { stdBufByte, stdBufI32 } from "../../std/text/buf";
import {
  CST_R_BRACKET_SECTION,
  CST_R_COMP_DECL,
  CST_R_SECTION_BLOCK,
  pscadGlrLastArena,
  pscadParseWithAotGlrFormat,
} from "./generated-glr-table";

export struct PscadTlineParams {
  zcOhm: f64;
  tauSec: f64;
  rTotalOhm: f64;
}

// Compute Bergeron surge impedance Zc = sqrt(L'/C') and travel time tau = length * sqrt(L'*C').
export function pscadComputeTlineParams(
  pool: ptr<ScratchPool>,
  lengthKm: f64,
  rPerKm: f64,
  lPerKm: f64,
  cPerKm: f64
): ptr<PscadTlineParams> {
  let p: ptr<PscadTlineParams> = pool.allocBytes(sizeof(PscadTlineParams) as i32) as ptr<PscadTlineParams>;
  let lSafe: f64 = lPerKm if lPerKm > 1.0e-12 else 1.0e-3;
  let cSafe: f64 = cPerKm if cPerKm > 1.0e-12 else 1.0e-8;
  p.zcOhm = sqrtF64(lSafe / cSafe);
  p.tauSec = lengthKm * sqrtF64(lSafe * cSafe);
  p.rTotalOhm = lengthKm * rPerKm;
  return p;
}

export struct PscadV4Summary {
  nSections: i32;
  nComponents: i32;
}

function countV4CstNodes(arenaPtr: usize, nid: i32, s: ptr<PscadV4Summary>): void {
  if (nid < 0) return;
  let n: CstNode = ((cstNodePtr(arenaPtr, nid)) as CstNode);
  if (n.kind == CST_R_SECTION_BLOCK || n.kind == CST_R_BRACKET_SECTION) s.nSections += 1;
  else if (n.kind == CST_R_COMP_DECL) s.nComponents += 1;
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    countV4CstNodes(arenaPtr, ch, s);
    ch = ((cstNodePtr(arenaPtr, ch)) as CstNode).nextSibling;
  }
}

// Count SECTION / bracket-section / component blocks via pscad.grammar.ms AOT GLR CST.
export function pscadParseV4Summary(pool: ptr<ScratchPool>, srcPtr: usize, srcLen: i32): ptr<PscadV4Summary> {
  let s: ptr<PscadV4Summary> = pool.allocBytes(sizeof(PscadV4Summary) as i32) as ptr<PscadV4Summary>;
  s.nSections = 0;
  s.nComponents = 0;
  let rootId: i32 = pscadParseWithAotGlrFormat("psc" as ptr<u8> as usize, 3, srcPtr, srcLen);
  let arenaPtr: usize = pscadGlrLastArena();
  if (rootId >= 0 && arenaPtr != 0) countV4CstNodes(arenaPtr, rootId, s);
  return s;
}

// Emit binary .psout-style header ("PSO1" magic + nChannels + stepCount) into a byte buffer.
export function pscadWritePsoutHeader(buf: usize, emt: ptr<EmtSolver>): void {
  stdBufByte(buf, 80); // 'P'
  stdBufByte(buf, 83); // 'S'
  stdBufByte(buf, 79); // 'O'
  stdBufByte(buf, 49); // '1'
  stdBufI32(buf, emt.nNodes);
  stdBufI32(buf, emt.stepCount);
}

// Declarative Binary-to-SoA schema for PSCAD v5+ binary .psout header.
export function pscadPsoutCodecSchema(pool: ptr<ScratchPool>): ptr<BinaryCodecSchema> {
  let s: ptr<BinaryCodecSchema> = bcSchemaNew(pool, 6, BC_LE);
  bcAddMagic(s, "PSOU" as ptr<u8> as usize, 4); // 0: magic
  bcAddU32(s);                                   // 1: version
  bcAddU32(s);                                   // 2: nChannels
  bcAddF64(s);                                   // 3: dtSec
  return s;
}
