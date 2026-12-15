// SPDX-License-Identifier: AGPL-3.0-or-later
// CodeGraph CST Query, Reference Finder, Folding Range, & Lint Engine
// Ported from packages/dsl/src/dsl/codegraph.ts & packages/dsl/src/codegen/runtime/parser/lsp-features.ts
import { alloc } from "../stage0/arena";
import { LEX_IDENT } from "./automata";
import {
  cursorEnd,
  cursorGotoFirstChild,
  cursorGotoNextSibling,
  cursorGotoParent,
  cursorKind,
  cursorNew,
  cursorNodeId,
  cursorStart,
} from "./cursor";
import { CstArena, CstNode, cstNodePtr } from "./linear-cst";
import { unparseSessionAdd, unparseSessionApply, unparseSessionNew } from "./unparser";

export struct CodeGraph {
  arenaPtr: usize;
  rootId: i32;
}

export function cgNew(arenaPtr: usize, rootId: i32): usize {
  let cgPtr: usize = alloc(sizeof(CodeGraph));
  let cg: CodeGraph = changetype<CodeGraph>(cgPtr);
  cg.arenaPtr = arenaPtr;
  cg.rootId = rootId;
  return cgPtr;
}

function cgLineOf(srcPtr: usize, offset: i32): i32 {
  let ln: i32 = 1;
  for (let i: i32 = 0; i < offset; i++) {
    if ((load<u8>(srcPtr + (i as usize)) as i32) == 10) ln += 1;
  }
  return ln;
}

function cgNextPreorder(cur: usize): bool {
  if (cursorGotoFirstChild(cur)) return true;
  while (true) {
    if (cursorGotoNextSibling(cur)) return true;
    if (!cursorGotoParent(cur)) return false;
  }
}

export function cgCountKind(cgPtr: usize, kind: i32): i32 {
  let cg: CodeGraph = changetype<CodeGraph>(cgPtr);
  if (cg.arenaPtr == 0 || cg.rootId < 0) return 0;
  let cur: usize = cursorNew(cg.arenaPtr, cg.rootId);
  let cnt: i32 = 0;
  while (true) {
    if (cursorKind(cur) == kind) cnt += 1;
    if (!cgNextPreorder(cur)) break;
  }
  return cnt;
}

export function cgFindIdentRefs(
  cgPtr: usize,
  namePtr: usize,
  nameLen: i32,
  outStarts: ptr<i32>,
  outEnds: ptr<i32>,
  maxRefs: i32
): i32 {
  let cg: CodeGraph = changetype<CodeGraph>(cgPtr);
  if (cg.arenaPtr == 0 || cg.rootId < 0 || nameLen <= 0) return 0;
  let a: CstArena = changetype<CstArena>(cg.arenaPtr);
  let cur: usize = cursorNew(cg.arenaPtr, cg.rootId);
  let found: i32 = 0;

  while (found < maxRefs) {
    let nid: i32 = cursorNodeId(cur);
    let n: CstNode = changetype<CstNode>(cstNodePtr(cg.arenaPtr, nid));
    if (n.firstChild < 0 && n.kind == LEX_IDENT && (n.end - n.start) == nameLen && n.end <= a.srcLen) {
      let eq: bool = true;
      for (let i: i32 = 0; i < nameLen; i++) {
        if (load<u8>(a.srcPtr + ((n.start + i) as usize)) != load<u8>(namePtr + (i as usize))) {
          eq = false;
          break;
        }
      }
      if (eq) {
        outStarts[found] = n.start;
        outEnds[found] = n.end;
        found += 1;
      }
    }
    if (!cgNextPreorder(cur)) break;
  }
  return found;
}

export function cgCollectFoldingRanges(
  cgPtr: usize,
  outStartLines: ptr<i32>,
  outEndLines: ptr<i32>,
  maxRanges: i32
): i32 {
  let cg: CodeGraph = changetype<CodeGraph>(cgPtr);
  if (cg.arenaPtr == 0 || cg.rootId < 0) return 0;
  let a: CstArena = changetype<CstArena>(cg.arenaPtr);
  let cur: usize = cursorNew(cg.arenaPtr, cg.rootId);
  let braceLines: ptr<i32> = alloc(256 * 4) as ptr<i32>;
  let braceSp: i32 = 0;
  let ranges: i32 = 0;

  while (ranges < maxRanges) {
    let nid: i32 = cursorNodeId(cur);
    let n: CstNode = changetype<CstNode>(cstNodePtr(cg.arenaPtr, nid));
    if (n.firstChild < 0 && n.end > n.start) {
      if (n.kind == 1123) { // '{'
        if (braceSp < 256) {
          braceLines[braceSp] = cgLineOf(a.srcPtr, n.start);
          braceSp += 1;
        }
      } else if (n.kind == 1125 && braceSp > 0) { // '}'
        braceSp -= 1;
        let sl: i32 = braceLines[braceSp];
        let el: i32 = cgLineOf(a.srcPtr, n.start);
        if (el > sl) {
          outStartLines[ranges] = sl;
          outEndLines[ranges] = el;
          ranges += 1;
        }
      }
    }
    if (!cgNextPreorder(cur)) break;
  }
  return ranges;
}

export function cgLintEmptyBlocks(cgPtr: usize, outOffsets: ptr<i32>, maxDiags: i32): i32 {
  let cg: CodeGraph = changetype<CodeGraph>(cgPtr);
  if (cg.arenaPtr == 0 || cg.rootId < 0) return 0;
  let cur: usize = cursorNew(cg.arenaPtr, cg.rootId);
  let prevKind: i32 = -1;
  let prevStart: i32 = -1;
  let diags: i32 = 0;

  while (diags < maxDiags) {
    let nid: i32 = cursorNodeId(cur);
    let n: CstNode = changetype<CstNode>(cstNodePtr(cg.arenaPtr, nid));
    if (n.firstChild < 0 && n.end > n.start) {
      if (prevKind == 1123 && n.kind == 1125) {
        outOffsets[diags] = prevStart;
        diags += 1;
      }
      prevKind = n.kind;
      prevStart = n.start;
    }
    if (!cgNextPreorder(cur)) break;
  }
  return diags;
}

// Rename all AST/CST identifier occurrences of `oldPtr[0..oldLen]` to `newPtr[0..newLen]`
// via EditSession, preserving trivia/comments and returning the new byte length in `outBuf`.
export function cgRenameSymbol(
  cgPtr: usize,
  oldPtr: usize,
  oldLen: i32,
  newPtr: usize,
  newLen: i32,
  outBuf: usize
): i32 {
  if (cgPtr == 0 || outBuf == 0) return 0;
  let cg: CodeGraph = changetype<CodeGraph>(cgPtr);
  if (cg.arenaPtr == 0 || cg.rootId < 0) return 0;
  let arena: CstArena = changetype<CstArena>(cg.arenaPtr);
  let maxRefs: i32 = 256;
  let starts: ptr<i32> = alloc(maxRefs * 4) as ptr<i32>;
  let ends: ptr<i32> = alloc(maxRefs * 4) as ptr<i32>;
  let cnt: i32 = cgFindIdentRefs(cgPtr, oldPtr, oldLen, starts, ends, maxRefs);
  let sess: usize = unparseSessionNew(arena.srcPtr, arena.srcLen);
  for (let i: i32 = 0; i < cnt; i++) {
    unparseSessionAdd(sess, starts[i], ends[i], newPtr, newLen);
  }
  return unparseSessionApply(sess, outBuf);
}
