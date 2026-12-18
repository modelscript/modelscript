// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-hosted ModelScript WASM Language Server (AOT GLR backend).
// Supports both one-shot CLI JSON and persistent GC-free incremental query analysis (`lspAnalyzeFile`).
import {
  alloc,
  arenaInit,
  arenaMark,
  arenaReset,
  host_arg_count,
  host_arg_get,
  host_print,
  host_read_file,
  sliceEq,
} from "../stage0/arena";
import {
  QUERY_CANCELLED,
} from "../std/query/query";
import { aotGlrLastArena, parseWithAotGlr } from "./generated-glr-table";
import {
  lspCoreAnalyze,
  lspCoreAnalyzeToBuf,
  lspCoreBuildReparseBuf,
  lspCoreCancel,
  lspCoreCommitFile,
  lspCoreDisposeFile,
  lspCoreInputPtr,
  lspCoreLoadSnapshot,
  lspCoreMergeSnapshot,
  lspCorePrepareInput,
  lspCoreSaveSnapshot,
  lspCoreSetSafeMemory,
} from "./lsp-core";
import {
  lspCoreBuildDotProbeBuf,
  lspCoreCodeAction,
  lspCoreComplete,
  lspCoreDefinition,
  lspCoreDocumentHighlight,
  lspCoreDocumentSymbols,
  lspCoreFindIdentRefs,
  lspCoreFoldingRanges,
  lspCoreHover,
  lspCoreInlayHints,
  lspCoreProbeBufPtr,
  lspCoreReferences,
  lspCoreSemanticTokens,
  lspCoreSignatureHelp,
} from "./lsp-queries";

let gInputBuf: usize = 0;
let gWarmedUp: i32 = 0;

export function lspAlloc(bytes: i32): usize {
  arenaInit(32);
  if (bytes <= 262144) {
    if (gInputBuf == 0) gInputBuf = alloc(262144);
    return gInputBuf;
  }
  return alloc(bytes);
}

export function lspDisposeFile(fileId: i32): i32 {
  return lspCoreDisposeFile(fileId);
}

export function lspCancel(flag: i32): void {
  lspCoreCancel(flag);
}

export function lspSetSafeMemory(flag: i32): void {
  lspCoreSetSafeMemory(flag);
}

export function lspSaveSnapshot(outPtr: usize, maxCap: i32): i32 {
  return lspCoreSaveSnapshot(outPtr, maxCap);
}

export function lspLoadSnapshot(inPtr: usize, inLen: i32): i32 {
  arenaInit(32);
  return lspCoreLoadSnapshot(inPtr, inLen);
}

export function lspMergeSnapshot(inPtr: usize, inLen: i32): i32 {
  arenaInit(32);
  return lspCoreMergeSnapshot(inPtr, inLen);
}

export function lspAnalyzeBuf(srcPtr: usize, srcLen: i32): i32 {
  let root: i32 = parseWithAotGlr(srcPtr, srcLen);
  let arena: usize = aotGlrLastArena();
  return lspCoreAnalyze(arena, root, srcPtr, srcLen);
}

export function lspAnalyzeFile(fileId: i32, srcPtr: usize, srcLen: i32, durability: i32): i32 {
  arenaInit(32);
  let prep: i32 = lspCorePrepareInput(fileId, srcPtr, srcLen, durability);
  if (prep == QUERY_CANCELLED) return QUERY_CANCELLED;
  if (prep != 0) return 0;
  let storedPtr: usize = lspCoreInputPtr(fileId);
  let mark: usize = arenaMark() if gWarmedUp != 0 else 0;
  let parsePtr: usize = lspCoreBuildReparseBuf(fileId, storedPtr, srcLen);
  let root: i32 = parseWithAotGlr(parsePtr, srcLen);
  let arena: usize = aotGlrLastArena();
  let rc: i32 = lspCoreCommitFile(fileId, arena, root, storedPtr, srcLen);
  if (mark != 0) arenaReset(mark);
  gWarmedUp = 1;
  return rc;
}

export function lspComplete(fileId: i32, srcPtr: usize, srcLen: i32, line1: i32, col0: i32): i32 {
  arenaInit(32);
  let mark: usize = arenaMark();
  let probePtr: usize = 0;
  let probeLen: i32 = 0;
  if (lspCoreBuildDotProbeBuf(srcPtr, srcLen, line1, col0) != 0) {
    let pSrc: usize = lspCoreProbeBufPtr();
    let pRoot: i32 = parseWithAotGlr(pSrc, srcLen);
    let pArena: usize = aotGlrLastArena();
    let slot: usize = alloc(16);
    lspCoreAnalyzeToBuf(pArena, pRoot, pSrc, srcLen, slot, slot + 8);
    probePtr = load<usize>(slot);
    probeLen = load<i32>(slot + 8);
  }
  let rc: i32 = lspCoreComplete(fileId, srcPtr, srcLen, line1, col0, probePtr, probeLen);
  arenaReset(mark);
  return rc;
}

export function lspHover(fileId: i32, srcPtr: usize, srcLen: i32, line1: i32, col0: i32): i32 {
  arenaInit(32);
  return lspCoreHover(fileId, srcPtr, srcLen, line1, col0);
}

export function lspDefinition(fileId: i32, srcPtr: usize, srcLen: i32, line1: i32, col0: i32): i32 {
  arenaInit(32);
  return lspCoreDefinition(fileId, srcPtr, srcLen, line1, col0);
}

export function lspDocumentSymbols(fileId: i32): i32 {
  arenaInit(32);
  return lspCoreDocumentSymbols(fileId);
}

export function lspFoldingRanges(fileId: i32): i32 {
  arenaInit(32);
  return lspCoreFoldingRanges(fileId);
}

export function lspInlayHints(fileId: i32, startLine0: i32, endLine0: i32): i32 {
  arenaInit(32);
  return lspCoreInlayHints(fileId, startLine0, endLine0);
}

export function lspSignatureHelp(fileId: i32, srcPtr: usize, srcLen: i32, line1: i32, col0: i32): i32 {
  arenaInit(32);
  return lspCoreSignatureHelp(fileId, srcPtr, srcLen, line1, col0);
}

export function lspReferences(fileId: i32, srcPtr: usize, srcLen: i32, line1: i32, col0: i32): i32 {
  arenaInit(32);
  return lspCoreReferences(fileId, srcPtr, srcLen, line1, col0);
}

export function lspSemanticTokens(fileId: i32): i32 {
  arenaInit(32);
  return lspCoreSemanticTokens(fileId);
}

export function lspFindIdentRefs(srcPtr: usize, srcLen: i32, wordPtr: usize, wordLen: i32): i32 {
  arenaInit(32);
  let mark: usize = arenaMark();
  let root: i32 = parseWithAotGlr(srcPtr, srcLen);
  let arena: usize = aotGlrLastArena();
  let rc: i32 = lspCoreFindIdentRefs(arena, root, srcPtr, wordPtr, wordLen);
  arenaReset(mark);
  return rc;
}

export function lspDocumentHighlight(fileId: i32, srcPtr: usize, srcLen: i32, line1: i32, col0: i32): i32 {
  arenaInit(32);
  return lspCoreDocumentHighlight(fileId, srcPtr, srcLen, line1, col0);
}

export function lspCodeAction(fileId: i32, startLine1: i32, endLine1: i32): i32 {
  arenaInit(32);
  return lspCoreCodeAction(fileId, startLine1, endLine1);
}

export function main(): i32 {
  arenaInit(32);
  let argBuf: usize = alloc(512);
  let inPath: usize = alloc(512);
  let inLen: i32 = 0;
  let hasPath: i32 = 0;
  let argc: i32 = host_arg_count();
  for (let ai: i32 = 0; ai < argc; ai++) {
    let aLen: i32 = host_arg_get(ai, argBuf, 512);
    if (sliceEq(argBuf, aLen, ("--safe-memory" as ptr<u8>) as usize, 13)) {
      lspCoreSetSafeMemory(1);
    } else if (sliceEq(argBuf, aLen, ("--strict-memory=sound" as ptr<u8>) as usize, 21)) {
      lspCoreSetSafeMemory(1);
    } else if (
      hasPath == 0 &&
      aLen > 0 &&
      !(aLen >= 2 && (load<u8>(argBuf) as i32) == 45 && (load<u8>(argBuf + (1usize)) as i32) == 45)
    ) {
      let copyLen: i32 = aLen if aLen <= 512 else 512;
      for (let i: i32 = 0; i < copyLen; i++) {
        store<u8>(inPath + (i as usize), load<u8>(argBuf + (i as usize)));
      }
      inLen = copyLen;
      hasPath = 1;
    }
  }
  if (hasPath == 0) {
    let defPtr: ptr<u8> = "main.ms" as ptr<u8>;
    for (let i: i32 = 0; i < 7; i++) store<u8>(inPath + (i as usize), defPtr[i]);
    inLen = 7;
  }

  let srcBuf: usize = alloc(262144);
  let srcLen: i32 = host_read_file(inPath, inLen, srcBuf, 262144);
  if (srcLen < 0) {
    let errMsg: ptr<u8> = "{\"symbols\":[]}\n" as ptr<u8>;
    host_print(errMsg as usize, 15);
    return 1;
  }

  return lspAnalyzeBuf(srcBuf, srcLen);
}
