// SPDX-License-Identifier: AGPL-3.0-or-later
// OWL2 Description Logic Combinators over @modelscript/std/knowledge/ontology.
// Stage-0 compatible (no generics, class records, strictly unsafe-audited).
import { ontoAddSubClass, ontoIntern } from "./ontology";

export function dlSubClassOf(ontoPtr: usize, subPtr: usize, subLen: i32, supPtr: usize, supLen: i32): void {
  let sId: i32 = ontoIntern(ontoPtr, subPtr, subLen);
  let pId: i32 = ontoIntern(ontoPtr, supPtr, supLen);
  ontoAddSubClass(ontoPtr, sId, pId);
}

export function dlUnionOf(
  ontoPtr: usize,
  unionPtr: usize,
  unionLen: i32,
  aPtr: usize,
  aLen: i32,
  bPtr: usize,
  bLen: i32
): i32 {
  let uId: i32 = ontoIntern(ontoPtr, unionPtr, unionLen);
  let aId: i32 = ontoIntern(ontoPtr, aPtr, aLen);
  let bId: i32 = ontoIntern(ontoPtr, bPtr, bLen);
  ontoAddSubClass(ontoPtr, aId, uId);
  ontoAddSubClass(ontoPtr, bId, uId);
  return uId;
}

export function dlIntersectionOf(
  ontoPtr: usize,
  interPtr: usize,
  interLen: i32,
  aPtr: usize,
  aLen: i32,
  bPtr: usize,
  bLen: i32
): i32 {
  let iId: i32 = ontoIntern(ontoPtr, interPtr, interLen);
  let aId: i32 = ontoIntern(ontoPtr, aPtr, aLen);
  let bId: i32 = ontoIntern(ontoPtr, bPtr, bLen);
  ontoAddSubClass(ontoPtr, iId, aId);
  ontoAddSubClass(ontoPtr, iId, bId);
  return iId;
}
