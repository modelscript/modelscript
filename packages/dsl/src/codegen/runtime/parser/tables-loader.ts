// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */

/**
 * @fileoverview `"MSTB"` Binary Table Loader for `modelscript-core.wasm`
 *
 * Parses an in-memory `.tables.bin` image copied via `allocTablesBlob` and binds
 * parser, LSP, lexer, and TGG bytecode pointers in O(sectionCount) with zero copies.
 */

import { atomicChunkAlloc, atomicChunkFree } from "../arena";
import { setActiveLanguageHooks, setLspTablePtr, setParserScalars } from "../parser";
import { tgg_init_bytecode } from "../polyglot/tgg_bytecode_vm";
import { bindParserTable, initElidableWrappers, markTablesLoadedFromBlob } from "./engine";
import { initExtras, setLexerTablePtr } from "./lexer-engine";

const MSTB_MAGIC: u32 = 0x4254534d; // "MSTB"
const MSTB_VERSION: u32 = 1;
const MSTB_HEADER_BYTES: u32 = 48;
const MSTB_DIR_ENTRY_BYTES: u32 = 16;

let g_activeTablesBlobPtr: usize = 0;

/**
 * Allocates an 8/16-byte aligned buffer in linear memory for copying a `.tables.bin` payload.
 * Frees any previously allocated tables blob if replaced on the same instance.
 */
export function allocTablesBlob(byteLen: u32): usize {
  if (g_activeTablesBlobPtr != 0) {
    atomicChunkFree(g_activeTablesBlobPtr);
    g_activeTablesBlobPtr = 0;
  }
  if (byteLen == 0) return 0;
  g_activeTablesBlobPtr = atomicChunkAlloc(byteLen) as usize;
  return g_activeTablesBlobPtr;
}

/**
 * Validates and binds all parser, LSP, lexer, and TGG sections from an `"MSTB"` blob in linear memory.
 * Returns `0` on success or a negative error code on malformed input.
 */
export function initTablesFromBlob(blobPtr: usize, blobLen: u32): i32 {
  if (blobPtr == 0 || blobLen < MSTB_HEADER_BYTES) return -1;
  let magic = load<u32>(blobPtr);
  let version = load<u32>(blobPtr + 4);
  if (magic != MSTB_MAGIC) return -2;
  if (version != MSTB_VERSION) return -3;

  let sectionCount = load<u32>(blobPtr + 12);
  let dirEnd = MSTB_HEADER_BYTES + sectionCount * MSTB_DIR_ENTRY_BYTES;
  if (dirEnd > blobLen) return -4;

  let maxTerminalId = load<u32>(blobPtr + 16) as i32;
  let maxSymbolId = load<u32>(blobPtr + 20) as i32;
  let startSymbolId = load<u32>(blobPtr + 24) as i32;
  let maxFieldCursorDepth = load<u32>(blobPtr + 28) as i32;
  let languageHookId = load<u32>(blobPtr + 44);

  markTablesLoadedFromBlob();
  setParserScalars(maxTerminalId, maxSymbolId, startSymbolId, maxFieldCursorDepth);
  setActiveLanguageHooks(languageHookId);

  // Clear TGG bytecode first in case an earlier blob had TGG and the new one does not
  tgg_init_bytecode(0, 0);

  for (let i: u32 = 0; i < sectionCount; i++) {
    let entryPtr = blobPtr + (MSTB_HEADER_BYTES as usize) + (i as usize) * (MSTB_DIR_ENTRY_BYTES as usize);
    let secId = load<u32>(entryPtr);
    let dataOffset = load<u32>(entryPtr + 4);
    let elemCount = load<u32>(entryPtr + 8);
    let elemWidth = load<u32>(entryPtr + 12);
    let byteSize = elemCount * elemWidth;
    if (dataOffset < MSTB_HEADER_BYTES || dataOffset + byteSize > blobLen) return -5;

    let secPtr = blobPtr + (dataOffset as usize);
    if (secId >= 1 && secId < 50) {
      bindParserTable(secId, secPtr);
    } else if (secId >= 50 && secId < 100) {
      setLspTablePtr(secId, secPtr);
    } else if (secId >= 100 && secId < 200) {
      setLexerTablePtr(secId, secPtr);
    } else if (secId == 200) {
      let rc = tgg_init_bytecode(secPtr, byteSize);
      if (rc != 0) return -6;
    }
  }

  initExtras();
  initElidableWrappers();
  return 0;
}
