// SPDX-License-Identifier: AGPL-3.0-or-later
// Fast-Boot Binary GLR Parser Table Loader (reads patched `TBLB` data segment from linear memory).
import { alloc, arenaInit } from "../stage0/arena";
import { dslNewLexer, dslTokenize } from "../dsl/automata";
import { CST_ERROR, CstNode, cstNewArena, cstNodePtr } from "../dsl/linear-cst";
import { glrParse, GlrTable } from "../dsl/glr-runtime";
import { glrLoadTablesBlob, glrLoadTablesBlobLexer } from "../dsl/tables-blob";

export const TBLB_LEN_ADDR: usize = 524284;
export const TBLB_DATA_ADDR: usize = 524288;

let lastArenaPtr: usize = 0;
let cachedBlobLen: i32 = 0;
let cachedTblPtr: usize = 0;
let cachedTermMapPtr: usize = 0;

export fn tblbGlrAlloc(bytes: i32): usize { return alloc(bytes); }
export fn tblbGlrLastArena(): usize { return lastArenaPtr; }

export fn tblbGlrCountErrors(nodeId: i32, depth: i32): i32 {
  if (lastArenaPtr == 0 || depth > 1024 || nodeId < 0) return 0;
  let n: CstNode = changetype<CstNode>(cstNodePtr(lastArenaPtr, nodeId));
  let cnt: i32 = n.kind == CST_ERROR ? 1 : 0;
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    cnt += tblbGlrCountErrors(ch, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(lastArenaPtr, ch)).nextSibling;
  }
  return cnt;
}

export fn parseWithTblbGlr(srcPtr: usize, srcLen: i32): i32 {
  arenaInit(32);
  let blobLen: i32 = load<i32>(TBLB_LEN_ADDR);
  if (blobLen <= 0) return -1;

  if (cachedTblPtr == 0 || cachedBlobLen != blobLen) {
    let tmOut: usize = alloc(8);
    cachedTblPtr = glrLoadTablesBlob(TBLB_DATA_ADDR, blobLen, tmOut);
    if (cachedTblPtr == 0) return -2;
    cachedTermMapPtr = load<usize>(tmOut);
    cachedBlobLen = blobLen;
  }
  let tbl: GlrTable = changetype<GlrTable>(cachedTblPtr);

  let lexPtr: usize = dslNewLexer(srcPtr, srcLen);
  glrLoadTablesBlobLexer(TBLB_DATA_ADDR, blobLen, lexPtr);

  dslTokenize(lexPtr);
  lastArenaPtr = cstNewArena(srcPtr, srcLen, 1024);
  return glrParse(cachedTblPtr, lexPtr, lastArenaPtr, cachedTermMapPtr, tbl.numTerms);
}
