// SPDX-License-Identifier: AGPL-3.0-or-later
// Standard Semantic CST Node Tags (32-bit bitmask table indexed by CST kindId)
// Ported from packages/dsl/src/dsl/semantic-tags.ts
import { alloc } from "../stage0/arena";

export const SEM_TAG_NONE: u32 = 0;

// Structural tags (bits 0..7)
export const SEM_TAG_ROOT: u32 = 0x00000001;
export const SEM_TAG_DECLARATION: u32 = 0x00000002;
export const SEM_TAG_COMPONENT: u32 = 0x00000004;
export const SEM_TAG_IMPORT: u32 = 0x00000008;
export const SEM_TAG_INHERITANCE: u32 = 0x00000010;
export const SEM_TAG_SCOPE: u32 = 0x00000020;
export const SEM_TAG_BLOCK: u32 = 0x00000040;
export const SEM_TAG_COMMENT: u32 = 0x00000080;

// Interface & wiring tags (bits 8..13)
export const SEM_TAG_PORT: u32 = 0x00000100;
export const SEM_TAG_CONNECTION: u32 = 0x00000200;
export const SEM_TAG_PARAMETER: u32 = 0x00000400;
export const SEM_TAG_MODIFIER: u32 = 0x00000800;
export const SEM_TAG_TYPE_REF: u32 = 0x00001000;
export const SEM_TAG_IDENTIFIER: u32 = 0x00002000;

// Behavioral & equation tags (bits 14..21)
export const SEM_TAG_EQUATION: u32 = 0x00004000;
export const SEM_TAG_STATEMENT: u32 = 0x00008000;
export const SEM_TAG_EXPRESSION: u32 = 0x00010000;
export const SEM_TAG_CALL: u32 = 0x00020000;
export const SEM_TAG_STATE: u32 = 0x00040000;
export const SEM_TAG_TRANSITION: u32 = 0x00080000;
export const SEM_TAG_FUNCTION: u32 = 0x00100000;
export const SEM_TAG_ALGORITHM: u32 = 0x00200000;

// Engineering & domain tags (bits 22..27)
export const SEM_TAG_REQUIREMENT: u32 = 0x00400000;
export const SEM_TAG_ANNOTATION: u32 = 0x00800000;
export const SEM_TAG_UNIT: u32 = 0x01000000;
export const SEM_TAG_GEOMETRY: u32 = 0x02000000;
export const SEM_TAG_CONSTRAINT: u32 = 0x04000000;
export const SEM_TAG_LITERAL: u32 = 0x08000000;

export struct SemanticTagTable {
  byKindIdPtr: ptr<u32>;
  cap: i32;
}

export function semTagTableNew(maxKindId: i32): usize {
  let cap: i32 = maxKindId > 16 ? maxKindId : 256;
  let ptr: usize = alloc(sizeof(SemanticTagTable));
  let t: SemanticTagTable = changetype<SemanticTagTable>(ptr);
  t.byKindIdPtr = alloc(cap * 4) as ptr<u32>;
  t.cap = cap;
  for (let i: i32 = 0; i < cap; i++) {
    t.byKindIdPtr[i] = 0;
  }
  return ptr;
}

export function semTagSet(tablePtr: usize, kindId: i32, tags: u32): void {
  if (tablePtr == 0 || kindId < 0) return;
  let t: SemanticTagTable = changetype<SemanticTagTable>(tablePtr);
  if (kindId >= t.cap) {
    let nc: i32 = t.cap * 2;
    while (nc <= kindId) nc *= 2;
    let np: ptr<u32> = alloc(nc * 4) as ptr<u32>;
    for (let i: i32 = 0; i < t.cap; i++) np[i] = t.byKindIdPtr[i];
    for (let i: i32 = t.cap; i < nc; i++) np[i] = 0;
    t.byKindIdPtr = np;
    t.cap = nc;
  }
  t.byKindIdPtr[kindId] = t.byKindIdPtr[kindId] | tags;
}

export function semTagGet(tablePtr: usize, kindId: i32): u32 {
  if (tablePtr == 0 || kindId < 0) return 0;
  let t: SemanticTagTable = changetype<SemanticTagTable>(tablePtr);
  if (kindId >= t.cap) return 0;
  return t.byKindIdPtr[kindId];
}

export function semTagHas(tablePtr: usize, kindId: i32, mask: u32): i32 {
  return (semTagGet(tablePtr, kindId) & mask) != 0 ? 1 : 0;
}

export function semTagMatchesAll(tablePtr: usize, kindId: i32, mask: u32): i32 {
  return (semTagGet(tablePtr, kindId) & mask) == mask ? 1 : 0;
}
