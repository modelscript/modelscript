// SPDX-License-Identifier: AGPL-3.0-or-later
// Binary linear-memory symbol/local/field/method index for zero-parse LSP queries.
import { alloc } from "../stage0/arena";

export const SYM_KIND_FN: i32 = 1;
export const SYM_KIND_STRUCT: i32 = 2;
export const SYM_KIND_ENTITY: i32 = 3;
export const SYM_KIND_META: i32 = 4;
export const SYM_KIND_LET: i32 = 5;

export struct LspField {
  namePtr: usize;
  nameLen: i32;
  typePtr: usize;
  typeLen: i32;
  line: i32;
  col: i32;
}

export struct LspMethod {
  namePtr: usize;
  nameLen: i32;
  retPtr: usize;
  retLen: i32;
  sigPtr: usize;
  sigLen: i32;
  line: i32;
  col: i32;
}

export struct LspSym {
  namePtr: usize;
  nameLen: i32;
  kind: i32;
  line: i32;
  col: i32;
  detailPtr: usize;
  detailLen: i32;
  sigPtr: usize;
  sigLen: i32;
  retPtr: usize;
  retLen: i32;
  tpPtrs: usize; // ptr<usize>
  tpLens: usize; // ptr<i32>
  tpCount: i32;
  fieldsPtr: usize; // array of LspField
  fieldCount: i32;
  methodsPtr: usize; // array of LspMethod
  methodCount: i32;
}

export struct LspLocal {
  namePtr: usize;
  nameLen: i32;
  typePtr: usize;
  typeLen: i32;
  kind: i32; // 1 = param, 2 = local
  startLine: i32;
  endLine: i32;
  line: i32;
  col: i32;
}

export struct LspFileIndex {
  symsPtr: usize;
  symCount: i32;
  symCap: i32;
  localsPtr: usize;
  localCount: i32;
  localCap: i32;
}

export function lspPersistBytes(srcPtr: usize, len: i32): usize {
  if (srcPtr == 0 || len <= 0) return 0;
  let dst: usize = alloc(len + 1);
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), load<u8>(srcPtr + (i as usize)));
  }
  store<u8>(dst + (len as usize), 0);
  return dst;
}

export function lspIndexNew(symCap: i32, localCap: i32): usize {
  let idxPtr: usize = alloc(sizeof(LspFileIndex));
  let idx: LspFileIndex = changetype<LspFileIndex>(idxPtr);
  idx.symCap = symCap > 0 ? symCap : 32;
  idx.symCount = 0;
  idx.symsPtr = alloc(idx.symCap * sizeof(LspSym));
  idx.localCap = localCap > 0 ? localCap : 64;
  idx.localCount = 0;
  idx.localsPtr = alloc(idx.localCap * sizeof(LspLocal));
  return idxPtr;
}

export function lspIndexSymAt(idxPtr: usize, i: i32): LspSym {
  let idx: LspFileIndex = changetype<LspFileIndex>(idxPtr);
  return changetype<LspSym>(idx.symsPtr + ((i * sizeof(LspSym)) as usize));
}

export function lspIndexLocalAt(idxPtr: usize, i: i32): LspLocal {
  let idx: LspFileIndex = changetype<LspFileIndex>(idxPtr);
  return changetype<LspLocal>(idx.localsPtr + ((i * sizeof(LspLocal)) as usize));
}
