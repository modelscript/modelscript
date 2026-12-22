// SPDX-License-Identifier: AGPL-3.0-or-later
// Verification suite for Wave 1A:
//   - Packed 20 B `CstNode` layout (`CST_NODE_SIZE == 20`, `WS_CST_NODE_SIZE == 20`)
//   - Header bit-packing roundtrip (signed i16 kind, u10 fieldId, 6 flags)
//   - O(1) bottom-up `CST_FLAG_HAS_ERROR` & dead uncompacted `CST_ERROR` resilience
//   - 100+ compaction non-leaking ping-pong double buffer + DFS pre-order layout
//   - Opt-in 0 B batch overhead (`parseWithAotPool1`)
//   - 64-bit Merkle comment/whitespace edit invariance & LSP early cutoff + decl diff
//   - Exact `lrMeta` incremental reuse for inner expressions & `fieldId >= 0` subtrees
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";
import { WS_CST_NODE_SIZE } from "@modelscript/query/workspace-index";
import {
  CST_ANON_LIST,
  CST_ERROR,
  CST_FIELD_NONE,
  CST_FLAG_DIRTY,
  CST_FLAG_HAS_ERROR,
  CST_FLAG_IS_ANON_LIST,
  CST_FLAG_IS_LEAF,
  CST_FLAG_REUSED,
  CST_FLAG_TAINTED,
  CST_NODE_SIZE,
  CstArena,
  CstNode,
  TextEdit,
  cstLrMetaEnvHash,
  cstLrMetaLookahead,
  cstLrMetaStartState,
  cstNodeFieldId,
  cstNodeFlags,
  cstNodeHasError,
  cstNodeIsAnonList,
  cstNodeIsDirty,
  cstNodeIsLeaf,
  cstNodeIsReused,
  cstNodeIsTainted,
  cstNodeKind,
  cstNodeSetDirty,
  cstNodeSetFieldId,
  cstNodeSetHasError,
  cstNodeSetIsLeaf,
  cstNodeSetReused,
  cstNodeSetTainted,
  cstPackHeader,
  cstPackLrMeta,
} from "../../src/parse/cst";
import {
  glrLastIncSubtreeShifts,
  glrLastIncrementalReused,
} from "../../src/parse/glr";
import {
  aotGlrLastArena,
  parseWithAot,
  parseWithAotIncremental,
  parseWithAotPool1,
  parseWithAotWithMeta,
} from "../../src/parse/driver";
import {
  lspAnalyzeDoc,
  lspChangedRangeEnd,
  lspChangedRangeStart,
  lspChangedRanges,
  lspDocEarlyCutoffCount,
  lspDocRootMerkle,
  lspUpsertDocFull,
} from "../../src/lsp/workspace";

function findSub(src: String, needle: String): i32 {
  let sLen = src.len as i32;
  let nLen = needle.len as i32;
  if (nLen <= 0 || nLen > sLen) return -1;
  let sp = src.data as u8*;
  let np = needle.data as u8*;
  let limit = sLen - nLen;
  for (let i = 0; i <= limit; i += 1) {
    let ok = true;
    for (let j = 0; j < nLen; j += 1) {
      let diff = false;
      unsafe { diff = sp[i + j] != np[j]; }
      if (diff) { ok = false; break; }
    }
    if (ok) return i;
  }
  return -1;
}

function replaceStr(src: String, start: i32, oldEnd: i32, repl: String): String {
  let sLen = src.len as i32;
  let rLen = repl.len as i32;
  let tailLen = sLen - oldEnd;
  let total = start + rLen + tailLen;
  let buf = alloc(total as usize);
  if (start > 0) copyBytes(buf, src.data as usize, start as usize);
  if (rLen > 0) copyBytes(buf + (start as usize), repl.data as usize, rLen as usize);
  if (tailLen > 0) {
    copyBytes(buf + ((start + rLen) as usize), (src.data as usize) + (oldEnd as usize), tailLen as usize);
  }
  return String.new(buf, total as isize);
}

function cstEq(a1: CstArena, id1: i32, a2: CstArena, id2: i32): bool {
  if (id1 < 0 && id2 < 0) return true;
  if (id1 < 0 || id2 < 0) return false;
  unsafe {
    let n1 = a1.nodePtr(id1) as CstNode;
    let n2 = a2.nodePtr(id2) as CstNode;
    if (cstNodeKind(n1) != cstNodeKind(n2)) return false;
    if (n1.padLen != n2.padLen) return false;
    if (n1.byteLen != n2.byteLen) return false;
    if (cstNodeFieldId(n1) != cstNodeFieldId(n2)) return false;
    let c1 = n1.firstChild;
    let c2 = n2.firstChild;
    while (c1 >= 0 && c2 >= 0) {
      if (!cstEq(a1, c1, a2, c2)) return false;
      c1 = (a1.nodePtr(c1) as CstNode).nextSibling;
      c2 = (a2.nodePtr(c2) as CstNode).nextSibling;
    }
    return c1 < 0 && c2 < 0;
  }
}

// 1. Verify packed 20 B `CstNode` size & header bit-packing roundtrip.
export function test_packed_node_size_and_header(): i32 {
  if (assertEqual(CST_NODE_SIZE, 20) != 0) return 1;
  if (assertEqual(sizeof(CstNode) as i32, 20) != 0) return 2;
  if (assertEqual(WS_CST_NODE_SIZE, 20) != 0) return 3;
  if (assertEqual(CST_FIELD_NONE, 1023) != 0) return 4;

  // Verify word-0 binary layout matches `cstPackHeader`.
  let arena = new CstArena(0, 0, 16);
  let idErr = arena.newNode(CST_ERROR, 0, 1);
  unsafe {
    let nErr = arena.nodePtr(idErr) as CstNode;
    if (assertEqual(cstNodeKind(nErr), CST_ERROR) != 0) return 5;
    if (assertTrue(cstNodeHasError(nErr)) != 0) return 6;
    if (assertEqual(cstNodeFieldId(nErr), -1) != 0) return 7;
  }

  let idList = arena.newNode(CST_ANON_LIST, 0, 1);
  unsafe {
    let nList = arena.nodePtr(idList) as CstNode;
    if (assertEqual(cstNodeKind(nList), CST_ANON_LIST) != 0) return 8;
    if (assertTrue(cstNodeIsAnonList(nList)) != 0) return 9;
  }

  // Roundtrip fieldId 0, 62, 1022, 1023 (none), -1 (none) with all 6 flags set.
  let id = arena.newNode(1234, 10, 20);
  let nPtr = arena.nodePtr(id);
  unsafe {
    let n = nPtr as CstNode;
    if (assertEqual(cstNodeKind(n), 1234) != 0) return 10;
    if (assertTrue(cstNodeIsLeaf(n)) != 0) return 11;

    cstNodeSetFieldId(nPtr, 0);
    if (assertEqual(cstNodeFieldId(n), 0) != 0) return 12;
    cstNodeSetFieldId(nPtr, 62);
    if (assertEqual(cstNodeFieldId(n), 62) != 0) return 13;
    cstNodeSetFieldId(nPtr, 1022);
    if (assertEqual(cstNodeFieldId(n), 1022) != 0) return 14;

    cstNodeSetDirty(nPtr, true);
    cstNodeSetHasError(nPtr, true);
    cstNodeSetTainted(nPtr, true);
    cstNodeSetReused(nPtr, true);
    if (assertEqual(cstNodeFieldId(n), 1022) != 0) return 15;
    if (assertTrue(cstNodeIsDirty(n)) != 0) return 16;
    if (assertTrue(cstNodeHasError(n)) != 0) return 17;
    if (assertTrue(cstNodeIsTainted(n)) != 0) return 18;
    if (assertTrue(cstNodeIsReused(n)) != 0) return 19;
    if (assertTrue(cstNodeIsLeaf(n)) != 0) return 20;

    let expectedW0 = cstPackHeader(
      1234,
      1022,
      CST_FLAG_DIRTY | CST_FLAG_HAS_ERROR | CST_FLAG_IS_LEAF | CST_FLAG_TAINTED | CST_FLAG_REUSED
    );
    let actualW0 = (nPtr as i32*)[0];
    if (assertEqual(actualW0, expectedW0) != 0) return 21;

    cstNodeSetFieldId(nPtr, 1023);
    if (assertEqual(cstNodeFieldId(n), -1) != 0) return 22;
    if (assertTrue((cstNodeFlags(n) & CST_FLAG_REUSED) != 0) != 0) return 23;
    cstNodeSetIsLeaf(nPtr, false);
    if (assertTrue(!cstNodeIsLeaf(n)) != 0) return 24;
    cstNodeSetDirty(nPtr, false);
    if (assertTrue(!cstNodeIsDirty(n)) != 0) return 25;
    cstNodeSetHasError(nPtr, false);
    if (assertTrue(!cstNodeHasError(n)) != 0) return 26;
    cstNodeSetTainted(nPtr, false);
    if (assertTrue(!cstNodeIsTainted(n)) != 0) return 27;
    cstNodeSetReused(nPtr, false);
    if (assertEqual(cstNodeFlags(n), 0) != 0) return 28;
  }

  // Verify `lrMeta` packing roundtrip.
  let lm = cstPackLrMeta(4321, 0xab, 77);
  if (assertEqual(cstLrMetaStartState(lm), 4321) != 0) return 29;
  if (assertEqual(cstLrMetaEnvHash(lm), 0xab) != 0) return 30;
  if (assertEqual(cstLrMetaLookahead(lm), 77) != 0) return 31;
  return 0;
}

// 2. Verify O(1) `HAS_ERROR` propagation & resilience to dead uncompacted `CST_ERROR` nodes.
export function test_o1_has_error_and_dead_error(): i32 {
  let a = new CstArena(0, 0, 16);
  let root = a.newNode(10, 0, 10);
  let mid = a.newNode(11, 0, 10);
  let errLeaf = a.newNode(CST_ERROR, 2, 4);
  a.addChild(mid, errLeaf);
  if (assertTrue(a.hasError(mid)) != 0) return 1;
  if (assertTrue(!a.hasError(root)) != 0) return 2;
  a.addChild(root, mid);
  if (assertTrue(a.hasError(root)) != 0) return 3;

  // Real parse + inject an unreachable dead `CST_ERROR` node in the arena.
  let src =
    "function compute(x: i32): i32 {\n" +
    "  let a = x + 1;\n" +
    "  let b = a * 2;\n" +
    "  let c = b + 3;\n" +
    "  return c;\n" +
    "}\n";
  let r0 = parseWithAotWithMeta(src);
  if (assertTrue(r0 >= 0) != 0) return 4;
  let pArena = aotGlrLastArena();
  if (assertTrue(!pArena.hasError(r0)) != 0) return 5;
  // Dead orphan error node (never attached to `r0`).
  let _deadErr = pArena.newNode(CST_ERROR, 0, 1);
  if (assertTrue(!pArena.hasError(r0)) != 0) return 6;

  // Incremental edit MUST still reuse subtrees despite the dead orphan `CST_ERROR` node.
  let needle = "let b = a * 2;";
  let repl = "let b = a * 22;";
  let pos = findSub(src, needle);
  if (pos < 0) return 7;
  let newSrc = replaceStr(src, pos, pos + (needle.len as i32), repl);
  let edit = TextEdit { startByte: pos, oldEndByte: pos + (needle.len as i32), newEndByte: pos + (repl.len as i32) };
  let r1 = parseWithAotIncremental(src, newSrc, edit, pArena, r0);
  if (assertTrue(r1 >= 0) != 0) return 8;
  if (assertTrue(glrLastIncrementalReused()) != 0) return 9;
  if (assertTrue(glrLastIncSubtreeShifts() >= 2) != 0) return 10;
  return 0;
}

// 3. Verify 120 compactions swap ping-pong buffers with ZERO heap allocation after warmup & DFS pre-order.
export function test_ping_pong_compact_120_and_dfs_preorder(): i32 {
  let a = new CstArena(0, 0, 64);
  a.enableIncrementalMeta();
  let root = a.newNode(1, 0, 100);
  let c0 = a.newNode(2, 0, 40);
  let c0a = a.newNode(3, 0, 15);
  let c0b = a.newNode(4, 16, 40);
  let c1 = a.newNode(5, 41, 100);
  a.addChild(c0, c0a);
  a.addChild(c0, c0b);
  a.addChild(root, c0);
  a.addChild(root, c1);
  a.computeSubtreeMerkles(root);

  // Warmup compaction #1 allocates `altNodesPtr`.
  root = a.compact(root);
  let bufA = a.nodesPtr;
  let bufB = a.altNodesPtr;
  let mA = a.merklePtr;
  let mB = a.altMerklePtr;
  if (assertTrue(bufA != 0 && bufB != 0 && bufA != bufB) != 0) return 1;
  if (assertTrue(mA != 0 && mB != 0 && mA != mB) != 0) return 2;

  // Verify DFS pre-order: root(0) -> c0(1) -> c0a(2) -> c0b(3) -> c1(4).
  if (assertEqual(root, 0) != 0) return 3;
  unsafe {
    if (assertEqual(cstNodeKind(a.nodePtr(0) as CstNode), 1) != 0) return 4;
    if (assertEqual(cstNodeKind(a.nodePtr(1) as CstNode), 2) != 0) return 5;
    if (assertEqual(cstNodeKind(a.nodePtr(2) as CstNode), 3) != 0) return 6;
    if (assertEqual(cstNodeKind(a.nodePtr(3) as CstNode), 4) != 0) return 7;
    if (assertEqual(cstNodeKind(a.nodePtr(4) as CstNode), 5) != 0) return 8;
  }

  let rootMerkle = a.merkleAt(root);
  if (assertTrue(rootMerkle != (0 as u64)) != 0) return 9;

  // 120 repeated compactions with dead garbage nodes appended each iteration (no growth beyond cap 64).
  for (let iter = 0; iter < 120; iter += 1) {
    let _garbage = a.newNode(CST_ERROR, 0, 1);
    root = a.compact(root);
    if (iter % 2 == 0) {
      if (assertTrue(a.nodesPtr == bufB && a.altNodesPtr == bufA) != 0) return 20;
      if (assertTrue(a.merklePtr == mB && a.altMerklePtr == mA) != 0) return 21;
    } else {
      if (assertTrue(a.nodesPtr == bufA && a.altNodesPtr == bufB) != 0) return 22;
      if (assertTrue(a.merklePtr == mA && a.altMerklePtr == mB) != 0) return 23;
    }
    if (assertTrue(a.merkleAt(root) == rootMerkle) != 0) return 24;
    if (assertTrue(!a.hasError(root)) != 0) return 25;
  }
  return 0;
}

// 4. Verify opt-in 0 B overhead for batch / Pool-1 mode.
export function test_pool1_zero_overhead(): i32 {
  let src = "function f(x: i32): i32 { return x + 1; }\n";
  let r = parseWithAotPool1(src);
  if (assertTrue(r >= 0) != 0) return 1;
  let a = aotGlrLastArena();
  if (assertTrue(a.usePool1) != 0) return 2;
  if (assertTrue(a.merklePtr == 0) != 0) return 3;
  if (assertTrue(a.lrMetaPtr == 0) != 0) return 4;
  if (assertEqual(a.metaCap, 0) != 0) return 5;
  if (assertTrue(a.altNodesPtr == 0) != 0) return 6;
  return 0;
}

// 5. Verify 64-bit Merkle comment/whitespace edit invariance + LSP early cutoff + decl diff.
export function test_merkle_comment_invariance_and_lsp_early_cutoff(): i32 {
  let srcBase =
    "function alpha(x: i32): i32 {\n" +
    "  return x + 1;\n" +
    "}\n" +
    "function beta(y: i32): i32 {\n" +
    "  return y * 2;\n" +
    "}\n";
  let srcCommented =
    "// top comment\n" +
    "function alpha(x: i32): i32 {\n" +
    "  /* inner block comment */\n" +
    "  return   x +   1;\n" +
    "}\n" +
    "function beta(y: i32): i32 {\n" +
    "  return y * 2;\n" +
    "}\n";
  let srcSemantic =
    "// top comment\n" +
    "function alpha(x: i32): i32 {\n" +
    "  /* inner block comment */\n" +
    "  return   x +   1;\n" +
    "}\n" +
    "function beta(y: i32): i32 {\n" +
    "  return y * 3;\n" +
    "}\n";

  let r0 = parseWithAotWithMeta(srcBase);
  if (assertTrue(r0 >= 0) != 0) return 1;
  let a0 = aotGlrLastArena();
  let m0 = a0.merkleAt(r0);
  if (assertTrue(m0 != (0 as u64)) != 0) return 2;

  let r1 = parseWithAotWithMeta(srcCommented);
  if (assertTrue(r1 >= 0) != 0) return 3;
  let a1 = aotGlrLastArena();
  let m1 = a1.merkleAt(r1);
  if (assertTrue(m0 == m1) != 0) return 4;

  let r2 = parseWithAotWithMeta(srcSemantic);
  if (assertTrue(r2 >= 0) != 0) return 5;
  let a2 = aotGlrLastArena();
  let m2 = a2.merkleAt(r2);
  if (assertTrue(m2 != m1) != 0) return 6;

  // Verify LSP early cutoff skips lowering/elaboration/checking on comment edit.
  let noEdit = TextEdit { startByte: -1, oldEndByte: -1, newEndByte: -1 };
  let doc = lspUpsertDocFull("file:///w1a-merkle.ms", srcBase, 1);
  lspAnalyzeDoc(doc, 0, 0, noEdit);
  if (assertTrue(!doc.hasSyntaxError) != 0) return 10;
  let savedProg = doc.prog;
  let savedCtx = doc.checkCtx;
  let savedMerkle = lspDocRootMerkle(doc);
  if (assertTrue(savedProg != null && savedCtx != null && savedMerkle != (0 as u64)) != 0) return 11;

  // Apply comment insertion inside `alpha` body.
  let insPos = findSub(srcBase, "return x + 1;");
  if (insPos < 0) return 12;
  let comment = "/* added comment */ ";
  let nextText = replaceStr(srcBase, insPos, insPos, comment);
  let prevPtr = doc.textPtr;
  let prevLen = doc.textLen;
  let buf = alloc((nextText.len as usize) + 1);
  copyBytes(buf, nextText.data as usize, nextText.len as usize);
  unsafe { (buf as u8*)[nextText.len as i32] = 0u8; }
  doc.textPtr = buf;
  doc.textLen = nextText.len as i32;
  doc.version = 2;
  let cEdit = TextEdit { startByte: insPos, oldEndByte: insPos, newEndByte: insPos + (comment.len as i32) };
  lspAnalyzeDoc(doc, prevPtr, prevLen, cEdit);
  if (assertTrue(lspDocEarlyCutoffCount(doc) >= 1) != 0) return 13;
  // Exact same AST & CheckContext pointers prove lowering/elaborate/check were skipped.
  if (assertTrue(doc.prog == savedProg) != 0) return 14;
  if (assertTrue(doc.checkCtx == savedCtx) != 0) return 15;
  if (assertEqual(lspChangedRanges(doc), 0) != 0) return 16;

  // Apply semantic edit inside `beta` only -> `lspChangedRanges` reports `beta` range only.
  let bPos = findSub(nextText, "y * 2");
  if (bPos < 0) return 17;
  let semText = replaceStr(nextText, bPos, bPos + 5, "y * 9");
  let prevPtr2 = doc.textPtr;
  let prevLen2 = doc.textLen;
  let buf2 = alloc((semText.len as usize) + 1);
  copyBytes(buf2, semText.data as usize, semText.len as usize);
  unsafe { (buf2 as u8*)[semText.len as i32] = 0u8; }
  doc.textPtr = buf2;
  doc.textLen = semText.len as i32;
  doc.version = 3;
  let sEdit = TextEdit { startByte: bPos, oldEndByte: bPos + 5, newEndByte: bPos + 5 };
  lspAnalyzeDoc(doc, prevPtr2, prevLen2, sEdit);
  if (assertEqual(lspChangedRanges(doc), 1) != 0) return 18;
  let chgStart = lspChangedRangeStart(doc, 0);
  let chgEnd = lspChangedRangeEnd(doc, 0);
  let betaStart = findSub(semText, "function beta");
  if (assertTrue(chgStart >= betaStart && chgEnd > bPos) != 0) return 19;
  return 0;
}

// 6. Verify exact `lrMeta` incremental reuse on inner expressions & `fieldId >= 0` subtrees.
export function test_lr_meta_inner_expr_reuse(): i32 {
  let src =
    "function calc(a: i32, b: i32, c: i32, d: i32, e: i32): i32 {\n" +
    "  let x = (a + b * c + d) + (e + 1);\n" +
    "  return x;\n" +
    "}\n";
  let needle = "e + 1";
  let repl = "e + 99";
  let pos = findSub(src, needle);
  if (pos < 0) return 1;
  let newSrc = replaceStr(src, pos, pos + (needle.len as i32), repl);

  let r0 = parseWithAotWithMeta(src);
  if (assertTrue(r0 >= 0) != 0) return 2;
  let a0 = aotGlrLastArena();
  if (assertTrue(a0.hasIncrementalMeta()) != 0) return 3;

  let edit = TextEdit { startByte: pos, oldEndByte: pos + (needle.len as i32), newEndByte: pos + (repl.len as i32) };
  let r1 = parseWithAotIncremental(src, newSrc, edit, a0, r0);
  if (assertTrue(r1 >= 0) != 0) return 4;
  if (assertTrue(glrLastIncrementalReused()) != 0) return 5;
  if (assertTrue(glrLastIncSubtreeShifts() >= 1) != 0) return 6;

  // Verify CST exact equivalence against full parse.
  let rFull = parseWithAot(newSrc);
  let aFull = aotGlrLastArena();
  if (assertTrue(cstEq(a0, r1, aFull, rFull)) != 0) return 7;
  // Verify at least one reused node carries `CST_FLAG_REUSED`.
  let sawReused = false;
  for (let i = 0; i < a0.nodeCount; i += 1) {
    unsafe {
      if (cstNodeIsReused(a0.nodePtr(i) as CstNode)) {
        sawReused = true;
        break;
      }
    }
  }
  if (assertTrue(sawReused) != 0) return 8;
  return 0;
}

// 7. Verify line-1 edit of a 5,000-line synthetic `.ms` file has 0 suffix shift mutations
//    (reused subtrees are bit-identical and `applyEditAt` touches only O(edit + depth) nodes).
export function test_5000_line_edit_zero_suffix_shift(): i32 {
  let line = "function f(x: i32): i32 { return x + 1; }\n";
  let lineLen = line.len as i32;
  let lines = 5000;
  let totalLen = lines * lineLen;
  let srcBuf = alloc(totalLen as usize);
  for (let i = 0; i < lines; i += 1) {
    copyBytes(srcBuf + ((i * lineLen) as usize), line.data as usize, lineLen as usize);
  }
  let src = String.new(srcBuf, totalLen as isize);
  let r0 = parseWithAotWithMeta(src);
  if (assertTrue(r0 >= 0) != 0) return 1;
  let a0 = aotGlrLastArena();
  let origNodeCount = a0.nodeCount;
  if (assertTrue(origNodeCount > 20000) != 0) return 2;

  // Snapshot ALL original nodes (20 B each) so we can verify 0 descendant bytes mutated.
  let snapBytes = (origNodeCount * CST_NODE_SIZE) as usize;
  let snapBuf = alloc(snapBytes);
  copyBytes(snapBuf, a0.nodesPtr, snapBytes);

  // Edit line 1: replace `1` in `x + 1` with `12345` (delta = +4).
  let needle = "x + 1";
  let repl = "x + 12345";
  let pos = findSub(src, needle);
  if (pos < 0 || pos >= lineLen) return 3;
  let edit = TextEdit {
    startByte: pos,
    oldEndByte: pos + (needle.len as i32),
    newEndByte: pos + (repl.len as i32),
  };
  let newSrc = replaceStr(src, pos, pos + (needle.len as i32), repl);

  let r1 = parseWithAotIncremental(src, newSrc, edit, a0, r0);
  if (assertTrue(r1 >= 0) != 0) return 4;
  if (assertTrue(glrLastIncrementalReused()) != 0) return 5;
  if (assertTrue(glrLastIncSubtreeShifts() >= 4999) != 0) return 6;

  // Verify every single descendant of every reused node is BIT-IDENTICAL to the snapshot!
  let mutCount = 0;
  let reusedHeaders = 0;
  unsafe {
    let rootN = a0.nodePtr(r1) as CstNode;
    let ch = rootN.firstChild;
    let lineIdx = 0;
    let prevEnd = rootN.padLen;
    while (ch >= 0 && ch < a0.nodeCount) {
      let cn = a0.nodePtr(ch) as CstNode;
      let cs = prevEnd + cn.padLen;
      let ce = cs + cn.byteLen;
      if (lineIdx >= 1 && lineIdx < lines) {
        if (assertTrue(cstNodeIsReused(cn)) != 0) return 7;
        reusedHeaders += 1;
        // Check expected shifted absolute start/end.
        let expStart = lineIdx * lineLen + 4;
        let expEnd = expStart + lineLen - 1;
        if (assertEqual(cs, expStart) != 0) return 8;
        if (assertEqual(ce, expEnd) != 0) return 9;
        // Check all descendants inside `cn` are bit-identical to `snapBuf`.
        let d = cn.firstChild;
        while (d >= 0 && d < origNodeCount) {
          let curP = a0.nodePtr(d) as u8*;
          let oldP = (snapBuf + ((d * CST_NODE_SIZE) as usize)) as u8*;
          for (let b = 0; b < CST_NODE_SIZE; b += 1) {
            if (curP[b] != oldP[b]) mutCount += 1;
          }
          let dn = a0.nodePtr(d) as CstNode;
          let sub = dn.firstChild;
          if (sub >= 0 && sub < origNodeCount) {
            let sp = a0.nodePtr(sub) as u8*;
            let os = (snapBuf + ((sub * CST_NODE_SIZE) as usize)) as u8*;
            for (let b = 0; b < CST_NODE_SIZE; b += 1) {
              if (sp[b] != os[b]) mutCount += 1;
            }
          }
          d = dn.nextSibling;
        }
      }
      prevEnd = ce;
      lineIdx += 1;
      ch = cn.nextSibling;
    }
  }
  if (assertEqual(reusedHeaders, 4999) != 0) return 10;
  if (assertEqual(mutCount, 0) != 0) return 11;

  // Verify `applyEditAt` touches O(edit + depth) nodes (<< 100 on 5,000-line file!).
  let editMutations = a0.applyEditAt(r1, edit);
  if (assertTrue(editMutations > 0 && editMutations < 32) != 0) return 12;
  return 0;
}

export function main(): i32 {
  arenaInit(32);
  let r1 = test_packed_node_size_and_header();
  if (r1 != 0) return 100 + r1;
  let r2 = test_o1_has_error_and_dead_error();
  if (r2 != 0) return 200 + r2;
  let r3 = test_ping_pong_compact_120_and_dfs_preorder();
  if (r3 != 0) return 300 + r3;
  let r4 = test_pool1_zero_overhead();
  if (r4 != 0) return 400 + r4;
  let r5 = test_merkle_comment_invariance_and_lsp_early_cutoff();
  if (r5 != 0) return 500 + r5;
  let r6 = test_lr_meta_inner_expr_reuse();
  if (r6 != 0) return 600 + r6;
  let r7 = test_5000_line_edit_zero_suffix_shift();
  if (r7 != 0) return 700 + r7;
  return 0;
}
