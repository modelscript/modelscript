// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { getInputBuffer, inputEncoding } from "../arena";

/** Active multi-file source buffer pointer (`0` = fall back to parser's `getInputBuffer()`). */
let g_activeSourceBufPtr: usize = 0;
/** Encoding for `g_activeSourceBufPtr` (`0xffffffff` = inherit parser's `inputEncoding`). */
let g_activeSourceEncoding: u32 = 0xffffffff;
/** Reusable linear-memory buffer for concatenated multi-file source texts. */
let g_multiFileBufPtr: usize = 0;
let g_multiFileBufCap: u32 = 0;
let g_classByPtrCachePtr: usize = 0;
let g_enclosingClassCachePtr: usize = 0;
let g_classDefByNameCachePtr: usize = 0;

/** Monotonically incrementing ring-buffer slot index for `CstNodeView.at`. */
let g_cstNodeViewIdx: u32 = 0;
/** Linear memory base address of the `CstNodeView` ring buffer. */
let g_cstNodeViewBuf: usize = 0;

/** Scratch output register storing the 3rd array dimension (`dim3`) parsed by `parseArraySubscripts`. */
export var g_lastParsedDim3: u32 = 0;
/** Scratch output register storing the 4th array dimension (`dim4`) parsed by `parseArraySubscripts`. */
export var g_lastParsedDim4: u32 = 0;
/** Scratch output register storing the total rank (`nDims`) parsed by `parseArraySubscripts`. */
export var g_lastParsedNDims: u32 = 0;
/** `true` if the most recently parsed array subscript clause contained an explicit zero dimension (`[0]`). */
export var g_hasExplicitZeroDim: boolean = false;
/** `true` when running in OpenModelica `newInst` compatibility mode for empty-array and modifier rules. */
export var g_isOmcNewInst: boolean = false;
/** `true` when `--useLocalDirection` is enabled to preserve inner component `input`/`output` causality. */
export var g_useLocalDirection: boolean = false;
/** Active `ModelicaFlattener` pointer during `flattener_flatten` for enum/type dimension lookup. */
export var g_activeFlattenerPtr: usize = 0;

let g_findSubCounter: u32 = 0;

/** Monotonically incrementing ring-buffer slot index for `ModEntryView.at`. */
let g_modEntryIdx: u32 = 0;
/** Linear memory base address of the `ModEntryView` ring buffer. */
let g_modEntryBuf: usize = 0;

/** Monotonically incrementing ring-buffer slot index for `ConnectionPairView.at`. */
let g_connPairIdx: u32 = 0;
/** Linear memory base address of the `ConnectionPairView` ring buffer. */
let g_connPairBuf: usize = 0;

@inline
export function isActiveUtf16(): boolean {
  let enc = g_activeSourceEncoding != 0xffffffff ? g_activeSourceEncoding : inputEncoding;
  return enc == 1 || enc == 2;
}

@inline
export function getActiveSourceBuffer(): usize {
  return g_activeSourceBufPtr != 0 ? g_activeSourceBufPtr : getInputBuffer();
}

@inline export function getActiveSourceBufPtr(): usize { return g_activeSourceBufPtr; }
@inline export function setActiveSourceBufPtr(v: usize): void { g_activeSourceBufPtr = v; }
@inline export function getActiveSourceEncoding(): u32 { return g_activeSourceEncoding; }
@inline export function setActiveSourceEncoding(v: u32): void { g_activeSourceEncoding = v; }

@inline export function getMultiFileBufPtr(): usize { return g_multiFileBufPtr; }
@inline export function setMultiFileBufPtr(v: usize): void { g_multiFileBufPtr = v; }
@inline export function getMultiFileBufCap(): u32 { return g_multiFileBufCap; }
@inline export function setMultiFileBufCap(v: u32): void { g_multiFileBufCap = v; }

@inline export function getClassByPtrCachePtr(): usize { return g_classByPtrCachePtr; }
@inline export function setClassByPtrCachePtr(v: usize): void { g_classByPtrCachePtr = v; }
@inline export function getEnclosingClassCachePtr(): usize { return g_enclosingClassCachePtr; }
@inline export function setEnclosingClassCachePtr(v: usize): void { g_enclosingClassCachePtr = v; }
@inline export function getClassDefByNameCachePtr(): usize { return g_classDefByNameCachePtr; }
@inline export function setClassDefByNameCachePtr(v: usize): void { g_classDefByNameCachePtr = v; }

@inline export function nextCstNodeViewIdx(): u32 { return g_cstNodeViewIdx++; }
@inline export function getCstNodeViewBuf(): usize { return g_cstNodeViewBuf; }
@inline export function setCstNodeViewBuf(v: usize): void { g_cstNodeViewBuf = v; }

@inline export function getLastParsedDim3(): u32 { return g_lastParsedDim3; }
@inline export function setLastParsedDim3(v: u32): void { g_lastParsedDim3 = v; }
@inline export function getLastParsedDim4(): u32 { return g_lastParsedDim4; }
@inline export function setLastParsedDim4(v: u32): void { g_lastParsedDim4 = v; }
@inline export function getLastParsedNDims(): u32 { return g_lastParsedNDims; }
@inline export function setLastParsedNDims(v: u32): void { g_lastParsedNDims = v; }
@inline export function getHasExplicitZeroDim(): boolean { return g_hasExplicitZeroDim; }
@inline export function setHasExplicitZeroDim(v: boolean): void { g_hasExplicitZeroDim = v; }

@inline export function isOmcNewInst(): boolean { return g_isOmcNewInst; }
@inline export function setOmcNewInst(v: boolean): void { g_isOmcNewInst = v; }
@inline export function isUseLocalDirection(): boolean { return g_useLocalDirection; }
@inline export function setUseLocalDirection(v: boolean): void { g_useLocalDirection = v; }
@inline export function getActiveFlattenerPtr(): usize { return g_activeFlattenerPtr; }
@inline export function setActiveFlattenerPtr(v: usize): void { g_activeFlattenerPtr = v; }

@inline export function getFindSubCounter(): u32 { return g_findSubCounter; }
@inline export function setFindSubCounter(v: u32): void { g_findSubCounter = v; }
@inline export function incFindSubCounter(): u32 { return g_findSubCounter++; }

@inline export function nextModEntryIdx(): u32 { return g_modEntryIdx++; }
@inline export function getModEntryBuf(): usize { return g_modEntryBuf; }
@inline export function setModEntryBuf(v: usize): void { g_modEntryBuf = v; }

@inline export function nextConnPairIdx(): u32 { return g_connPairIdx++; }
@inline export function getConnPairBuf(): usize { return g_connPairBuf; }
@inline export function setConnPairBuf(v: usize): void { g_connPairBuf = v; }
