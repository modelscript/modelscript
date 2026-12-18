// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 / KerML Language Server WASM Entrypoint (compiles to dist/sysml2_lsp.wasm).

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../../std/alloc/arena";
import { StdBuf as Buf, stdBufDataPtr, stdBufLen, stdBufNew } from "../../std/text/buf";
import { unitInitTable } from "../../std/units/units";
import { sysmlGlrParseArena } from "./glr-tables";
import {
  sysmlLspCodeLenses,
  sysmlLspCompletions,
  sysmlLspDefinitionOffset,
  sysmlLspDiagnostics,
  sysmlLspFormat,
  sysmlLspHover,
  sysmlLspInlayHints,
  sysmlLspReferences,
  sysmlLspRename,
  sysmlLspResetCache,
  sysmlLspSemanticTokens,
  sysmlLspSessionMatches,
  sysmlLspWarmSession,
  sysmlLspWsAddDoc,
  sysmlLspWsDefinition,
  sysmlLspWsFinalize,
  sysmlLspWsReferences,
  sysmlLspWsRename,
  sysmlLspWsReset,
  sysmlLspWsSymbols,
} from "./lsp-service";

let gInited: i32 = 0;
let gInBuf: usize = 0;
let gInCap: i32 = 0;
let gInCursor: i32 = 0;
let gResBuf: usize = 0;
let gResCap: i32 = 0;
let gResPtr: usize = 0;
let gResLen: i32 = 0;
let gSessionBaseMark: usize = 0;
let gWsEndMark: usize = 0;

function ensureLspInit(): void {
  if (gInited != 0) return;
  gInited = 1;
  stdArenaInit(64);
  // Warm up cached GLR parse tables & SI unit table once before taking arena reset marks
  unitInitTable();
  let dummy: ptr<u8> = "package _W {}" as ptr<u8>;
  let _a: usize = sysmlGlrParseArena(dummy as usize, 13);
  gInCap = 1048576;
  gInBuf = stdAlloc(gInCap);
  gInCursor = 0;
  gResCap = 1048576;
  gResBuf = stdAlloc(gResCap);
  gResPtr = gResBuf;
  gResLen = 0;
  gSessionBaseMark = stdArenaMark();
  gWsEndMark = gSessionBaseMark;
}

@unsafe
function prepareSessionAndMark(srcPtr: usize, srcLen: i32): usize {
  if (srcPtr != 0 && srcLen > 0 && sysmlLspSessionMatches(srcPtr, srcLen) == 0) {
    sysmlLspResetCache();
    let resetMark: usize = gWsEndMark if gWsEndMark != 0 else gSessionBaseMark;
    stdArenaReset(resetMark);
    sysmlLspWarmSession(srcPtr, srcLen);
  }
  return stdArenaMark();
}

@unsafe
function commitBuf(b: usize, mark: usize): i32 {
  let len: i32 = stdBufLen(b);
  let src: usize = stdBufDataPtr(b);
  if (len <= 0 || src == 0) {
    gResPtr = gResBuf;
    gResLen = 0;
    stdArenaReset(mark);
    return 0;
  }
  if (len <= gResCap) {
    for (let i: i32 = 0; i < len; i += 1) {
      store<u8>(gResBuf + (i as usize), load<u8>(src + (i as usize)));
    }
    gResPtr = gResBuf;
    gResLen = len;
    stdArenaReset(mark);
    return len;
  }
  gResPtr = src;
  gResLen = len;
  return len;
}

export function lsp_alloc(size: i32): i32 {
  ensureLspInit();
  let sz: i32 = (size + 7) & ~7;
  if (sz < 8) sz = 8;
  if (sz > gInCap) {
    return stdAlloc(sz) as i32;
  }
  if (gInCursor + sz > gInCap) {
    gInCursor = 0;
  }
  let p: usize = gInBuf + (gInCursor as usize);
  gInCursor += sz;
  return p as i32;
}

export function lsp_res_ptr(): i32 {
  return gResPtr as i32;
}

export function lsp_res_len(): i32 {
  return gResLen;
}

export function lsp_diagnostics(srcPtr: i32, srcLen: i32): i32 {
  ensureLspInit();
  let mark: usize = prepareSessionAndMark(srcPtr as usize, srcLen);
  let b: usize = sysmlLspDiagnostics(srcPtr as usize, srcLen);
  return commitBuf(b, mark);
}

export function lsp_hover(srcPtr: i32, srcLen: i32, offset: i32): i32 {
  ensureLspInit();
  let mark: usize = prepareSessionAndMark(srcPtr as usize, srcLen);
  let b: usize = sysmlLspHover(srcPtr as usize, srcLen, offset);
  return commitBuf(b, mark);
}

export function lsp_definition(srcPtr: i32, srcLen: i32, offset: i32): i32 {
  ensureLspInit();
  let mark: usize = prepareSessionAndMark(srcPtr as usize, srcLen);
  let off: i32 = sysmlLspDefinitionOffset(srcPtr as usize, srcLen, offset);
  stdArenaReset(mark);
  return off;
}

export function lsp_completions(srcPtr: i32, srcLen: i32, offset: i32): i32 {
  ensureLspInit();
  let mark: usize = prepareSessionAndMark(srcPtr as usize, srcLen);
  let b: usize = sysmlLspCompletions(srcPtr as usize, srcLen, offset);
  if (sysmlLspSessionMatches(srcPtr as usize, srcLen) == 0) {
    sysmlLspResetCache();
  }
  return commitBuf(b, mark);
}

export function lsp_references(srcPtr: i32, srcLen: i32, offset: i32): i32 {
  ensureLspInit();
  let mark: usize = prepareSessionAndMark(srcPtr as usize, srcLen);
  let b: usize = sysmlLspReferences(srcPtr as usize, srcLen, offset);
  return commitBuf(b, mark);
}

export function lsp_rename(srcPtr: i32, srcLen: i32, offset: i32, newNamePtr: i32, newNameLen: i32): i32 {
  ensureLspInit();
  let mark: usize = prepareSessionAndMark(srcPtr as usize, srcLen);
  let b: usize = sysmlLspRename(srcPtr as usize, srcLen, offset, newNamePtr as usize, newNameLen);
  return commitBuf(b, mark);
}

export function lsp_code_lenses(srcPtr: i32, srcLen: i32): i32 {
  ensureLspInit();
  let mark: usize = prepareSessionAndMark(srcPtr as usize, srcLen);
  let b: usize = sysmlLspCodeLenses(srcPtr as usize, srcLen);
  return commitBuf(b, mark);
}

export function lsp_inlay_hints(srcPtr: i32, srcLen: i32): i32 {
  ensureLspInit();
  if (srcPtr == 0 || srcLen <= 0) {
    gResPtr = gResBuf;
    gResLen = 0;
    return 0;
  }
  let mark: usize = prepareSessionAndMark(srcPtr as usize, srcLen);
  let b: StdBuf = stdBufNew(512);
  sysmlLspInlayHints(srcPtr as ptr<u8>, srcLen, b as ptr<Buf>);
  return commitBuf(b, mark);
}

export function lsp_format(srcPtr: i32, srcLen: i32): i32 {
  ensureLspInit();
  if (srcPtr == 0 || srcLen <= 0) {
    gResPtr = gResBuf;
    gResLen = 0;
    return 0;
  }
  let mark: usize = stdArenaMark();
  let b: usize = sysmlLspFormat(srcPtr as usize, srcLen);
  return commitBuf(b, mark);
}

export function lsp_ws_reset(): void {
  ensureLspInit();
  sysmlLspResetCache();
  stdArenaReset(gSessionBaseMark);
  sysmlLspWsReset();
  gWsEndMark = stdArenaMark();
}

export function lsp_ws_add_doc(uriPtr: i32, uriLen: i32, srcPtr: i32, srcLen: i32): i32 {
  ensureLspInit();
  sysmlLspResetCache();
  let idx: i32 = sysmlLspWsAddDoc(uriPtr as usize, uriLen, srcPtr as usize, srcLen);
  gWsEndMark = stdArenaMark();
  return idx;
}

export function lsp_ws_finalize(): i32 {
  ensureLspInit();
  sysmlLspResetCache();
  let cnt: i32 = sysmlLspWsFinalize();
  gWsEndMark = stdArenaMark();
  return cnt;
}

export function lsp_ws_symbols(queryPtr: i32, queryLen: i32): i32 {
  ensureLspInit();
  let mark: usize = stdArenaMark();
  let b: StdBuf = stdBufNew(1024);
  sysmlLspWsSymbols(queryPtr as usize, queryLen, b as ptr<Buf>);
  return commitBuf(b, mark);
}

export function lsp_ws_definition(docIdx: i32, offset: i32): i32 {
  ensureLspInit();
  let mark: usize = stdArenaMark();
  let b: StdBuf = stdBufNew(128);
  let ok: i32 = sysmlLspWsDefinition(docIdx, offset, b as ptr<Buf>);
  if (ok <= 0) {
    gResPtr = gResBuf;
    gResLen = 0;
    stdArenaReset(mark);
    return 0;
  }
  return commitBuf(b, mark);
}

export function lsp_ws_references(docIdx: i32, offset: i32): i32 {
  ensureLspInit();
  let mark: usize = stdArenaMark();
  let b: StdBuf = stdBufNew(1024);
  sysmlLspWsReferences(docIdx, offset, b as ptr<Buf>);
  return commitBuf(b, mark);
}

export function lsp_ws_rename(docIdx: i32, offset: i32, newNamePtr: i32, newNameLen: i32): i32 {
  ensureLspInit();
  let mark: usize = stdArenaMark();
  let b: StdBuf = stdBufNew(1024);
  sysmlLspWsRename(docIdx, offset, newNamePtr as usize, newNameLen, b as ptr<Buf>);
  return commitBuf(b, mark);
}

export function lsp_semantic_tokens(srcPtr: i32, srcLen: i32): i32 {
  ensureLspInit();
  if (srcPtr == 0 || srcLen <= 0) {
    gResPtr = gResBuf;
    gResLen = 0;
    return 0;
  }
  let mark: usize = prepareSessionAndMark(srcPtr as usize, srcLen);
  let b: StdBuf = stdBufNew(1024);
  sysmlLspSemanticTokens(srcPtr as usize, srcLen, b as ptr<Buf>);
  return commitBuf(b, mark);
}

export function main(): i32 {
  ensureLspInit();
  return 0;
}
