// SPDX-License-Identifier: AGPL-3.0-or-later
// Structural CST diff over two linear-memory CstArenas in ModelScript.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_print,
  host_read_file,
} from "../stage0/arena";
import { Buf, bufByte, bufI32, bufLen, bufNew, bufStr } from "../src/buf";
import { dslNewLexer, dslTokAt, dslTokenize, DslTok, LEX_EOF } from "./automata";
import { cstAddChild, CstArena, cstNewArena, cstNewNode, CstNode, cstNodePtr } from "./linear-cst";

function leafTextEq(arenaA: usize, na: CstNode, arenaB: usize, nb: CstNode): i32 {
  let lenA: i32 = na.end - na.start;
  let lenB: i32 = nb.end - nb.start;
  if (lenA != lenB) return 0;
  let srcA: usize = changetype<CstArena>(arenaA).srcPtr;
  let srcB: usize = changetype<CstArena>(arenaB).srcPtr;
  for (let i: i32 = 0; i < lenA; i++) {
    if (load<u8>(srcA + ((na.start + i) as usize)) != load<u8>(srcB + ((nb.start + i) as usize))) return 0;
  }
  return 1;
}

export fn cstDiff(
  arenaA: usize,
  idA: i32,
  arenaB: usize,
  idB: i32,
  counts: ptr<i32>,
  depth: i32
): void {
  if (depth > 64) return;
  if (idA < 0 && idB < 0) return;
  if (idA < 0) { counts[0] += 1; return; }
  if (idB < 0) { counts[1] += 1; return; }

  let na: CstNode = changetype<CstNode>(cstNodePtr(arenaA, idA));
  let nb: CstNode = changetype<CstNode>(cstNodePtr(arenaB, idB));
  if (na.kind != nb.kind) {
    counts[2] += 1;
    return;
  }

  if (na.firstChild < 0 && nb.firstChild < 0) {
    if (leafTextEq(arenaA, na, arenaB, nb) == 0) counts[2] += 1;
    return;
  }

  let ca: i32 = na.firstChild;
  let cb: i32 = nb.firstChild;
  while (ca >= 0 && cb >= 0) {
    cstDiff(arenaA, ca, arenaB, cb, counts, depth + 1);
    ca = changetype<CstNode>(cstNodePtr(arenaA, ca)).nextSibling;
    cb = changetype<CstNode>(cstNodePtr(arenaB, cb)).nextSibling;
  }
  while (cb >= 0) {
    counts[0] += 1;
    cb = changetype<CstNode>(cstNodePtr(arenaB, cb)).nextSibling;
  }
  while (ca >= 0) {
    counts[1] += 1;
    ca = changetype<CstNode>(cstNodePtr(arenaA, ca)).nextSibling;
  }
}

function buildStructuredCst(srcPtr: usize, srcLen: i32, outRoot: ptr<i32>): usize {
  let lexPtr: usize = dslNewLexer(srcPtr, srcLen);
  dslTokenize(lexPtr);
  let arenaPtr: usize = cstNewArena(srcPtr, srcLen, 1024);
  let rootId: i32 = cstNewNode(arenaPtr, 1, 0, srcLen);
  outRoot[0] = rootId;

  let stack: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let stmtStack: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  for (let i: i32 = 0; i < 64; i++) stmtStack[i] = -1;
  let sp: i32 = 0;
  stack[0] = rootId;

  let ti: i32 = 0;
  while (ti < 4096) {
    let tok: DslTok = changetype<DslTok>(dslTokAt(lexPtr, ti));
    if (tok.kind == LEX_EOF) break;
    let tokLen: i32 = tok.end - tok.start;
    let ch0: i32 = tokLen == 1 ? (load<u8>(srcPtr + (tok.start as usize)) as i32) : 0;

    if (ch0 == 125 && sp > 0) { // '}'
      if (stmtStack[sp] >= 0) {
        cstAddChild(arenaPtr, stack[sp], stmtStack[sp]);
        stmtStack[sp] = -1;
      }
      let blkLeaf: i32 = cstNewNode(arenaPtr, tok.kind, tok.start, tok.end);
      cstAddChild(arenaPtr, stack[sp], blkLeaf);
      sp -= 1;
      if (stmtStack[sp] >= 0) {
        cstAddChild(arenaPtr, stack[sp], stmtStack[sp]);
        stmtStack[sp] = -1;
      }
      ti += 1;
      continue;
    }

    if (stmtStack[sp] < 0) {
      stmtStack[sp] = cstNewNode(arenaPtr, 2, tok.start, tok.end);
    }
    let leaf: i32 = cstNewNode(arenaPtr, tok.kind, tok.start, tok.end);
    cstAddChild(arenaPtr, stmtStack[sp], leaf);

    if (ch0 == 123 && sp < 62) { // '{'
      let blk: i32 = cstNewNode(arenaPtr, 3, tok.start, tok.end);
      cstAddChild(arenaPtr, stmtStack[sp], blk);
      sp += 1;
      stack[sp] = blk;
      stmtStack[sp] = -1;
    } else if (ch0 == 59) { // ';'
      cstAddChild(arenaPtr, stack[sp], stmtStack[sp]);
      stmtStack[sp] = -1;
    }
    ti += 1;
  }

  if (stmtStack[0] >= 0) cstAddChild(arenaPtr, stack[0], stmtStack[0]);
  return arenaPtr;
}

export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 2) return 1;

  let pathA: usize = alloc(512);
  let lenA: i32 = host_arg_get(0, pathA, 512);
  let pathB: usize = alloc(512);
  let lenB: i32 = host_arg_get(1, pathB, 512);
  if (lenA <= 0 || lenB <= 0) return 1;

  let srcA: usize = alloc(262144);
  let srcLenA: i32 = host_read_file(pathA, lenA, srcA, 262144);
  let srcB: usize = alloc(262144);
  let srcLenB: i32 = host_read_file(pathB, lenB, srcB, 262144);
  if (srcLenA < 0 || srcLenB < 0) return 1;

  let rootsAddr: usize = alloc(8);
  let roots: ptr<i32> = rootsAddr as ptr<i32>;
  let arenaA: usize = buildStructuredCst(srcA, srcLenA, roots);
  let arenaB: usize = buildStructuredCst(srcB, srcLenB, (rootsAddr + 4) as ptr<i32>);

  let counts: ptr<i32> = alloc(12) as ptr<i32>;
  counts[0] = 0; counts[1] = 0; counts[2] = 0;
  cstDiff(arenaA, roots[0], arenaB, roots[1], counts, 0);

  let eq: i32 = (counts[0] == 0 && counts[1] == 0 && counts[2] == 0) ? 1 : 0;
  let out: usize = bufNew(256);
  bufStr(out, "{\"equal\":");
  bufStr(out, eq != 0 ? "true" : "false");
  bufStr(out, ",\"added\":"); bufI32(out, counts[0]);
  bufStr(out, ",\"removed\":"); bufI32(out, counts[1]);
  bufStr(out, ",\"modified\":"); bufI32(out, counts[2]);
  bufStr(out, "}\n");
  host_print(changetype<Buf>(out).data as usize, bufLen(out));
  return 0;
}
