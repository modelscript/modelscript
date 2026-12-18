// SPDX-License-Identifier: AGPL-3.0-or-later
// Extended Ontology, Manufacturing SHACL, Dense Integer SWRL, Policy Store,
// Cryptographic Semantic Attestation, Federated Dossier, Semantic History,
// Allen Interval Temporal Bridge, and Binary Warm-Start Snapshot Store.
// Ported from packages/ontology/src/{bfo_vocabulary,manufacturing_shacl,
//   swrl_int_engine,policy_store,semantic_attestation,federated_dossier,
//   semantic_history,temporal_bridge,warm_start_snapshot}.ts.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import {
  StdBuf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufPatch32,
  stdBufReset,
  stdBufSlice,
  stdBufStr,
  stdBufU32,
} from "../text/buf";
import {
  StringInterner,
  stringInternerIntern,
  stringInternerLen,
  stringInternerNew,
  stringInternerPtr,
} from "../text/interner";
import { Octagon, octAddDiff, octAddLower, octAddUpper, octClose, octGet, octNew, octUpperBound } from "../verify/octagon";
import {
  OntologyModel,
  ontoAddClass,
  ontoAddDisjoint,
  ontoAddDomain,
  ontoAddFact,
  ontoAddRange,
  ontoAddSubClass,
  ontoAddSymmetric,
  ontoAddTransitive,
  ontoDynamicNew,
  ontoIntern,
  ontoIsSubtype,
} from "./ontology";
import { DatalogEngine, DlFact } from "../verify/datalog";
import { TypeReasoner } from "./reasoner";
import { taxComputeIntervals } from "./taxonomy";
import {
  ShaclConstraint,
  ShaclDatatype,
  ShaclSeverity,
  ShaclValidator,
  ShapeId,
  TermId,
  ValidationReport,
} from "./shacl";

export newtype BfoTermId = i32;
export newtype SwrlTermId = i32;
export newtype PolicyId = i32;
export newtype SnapshotId = i32;
export newtype DossierAxiomId = i32;

@no_gc
export function extStrLen(s: ptr<u8>): i32 {
  if ((s as usize) == 0) return 0;
  let n: i32 = 0;
  while (s[n] != (0u8)) n += 1;
  return n;
}

@no_gc
export function extBytesEq(a: usize, aLen: i32, b: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  if (aLen <= 0) return true;
  if (a == 0 || b == 0) return false;
  for (let i: i32 = 0; i < aLen; i += 1) {
    if (load<u8>(a + (i as usize)) != load<u8>(b + (i as usize))) return false;
  }
  return true;
}

@no_gc
export function extStartsWith(sPtr: usize, sLen: i32, pfxPtr: usize, pfxLen: i32): bool {
  if (sLen < pfxLen || sPtr == 0 || pfxPtr == 0) return false;
  for (let i: i32 = 0; i < pfxLen; i += 1) {
    if (load<u8>(sPtr + (i as usize)) != load<u8>(pfxPtr + (i as usize))) return false;
  }
  return true;
}

@no_gc
export function extHash1(a: i32): i32 {
  return (a * 73856093) & 0x7fffffff;
}

@no_gc
export function extHash2(a: i32, b: i32): i32 {
  return ((a * 73856093) ^ (b * 19349663)) & 0x7fffffff;
}

@no_gc
export function extHash3(a: i32, b: i32, c: i32): i32 {
  return ((a * 73856093) ^ (b * 19349663) ^ (c * 83492791)) & 0x7fffffff;
}

@no_gc
export function extNextPow2(v: i32): i32 {
  let p: i32 = 64;
  while (p < v && p < 1048576) p = p * 2;
  return p;
}

export function internLit(onto: ptr<OntologyModel>, s: ptr<u8>): i32 {
  return ontoIntern(onto as usize, s as usize, extStrLen(s));
}

export function bufWriteF64(bPtr: usize, val: f64): void {
  if (val < 0.0) {
    stdBufByte(bPtr, 45);
    val = -val;
  }
  let scaled: i64 = (val * 10000.0 + 0.5) as i64;
  let ip: i64 = scaled / 10000;
  let fp: i64 = scaled % 10000;
  stdBufI32(bPtr, ip as i32);
  if (fp > 0) {
    stdBufByte(bPtr, 46);
    if (fp < 1000) stdBufByte(bPtr, 48);
    if (fp < 100) stdBufByte(bPtr, 48);
    if (fp < 10) stdBufByte(bPtr, 48);
    stdBufI32(bPtr, fp as i32);
  }
}

