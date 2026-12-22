// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";
import { CstArena, CstNode, TextEdit } from "../../../packages/compiler/src/parse/cst";
import { glrLastIncrementalReused } from "../../../packages/compiler/src/parse/glr";
import {
  aotGlrLastArena,
  parseWithAot,
  parseWithAotIncremental,
} from "../../../packages/compiler/src/parse/driver";

function findSubstr(src: String, needle: String): i32 {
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
      unsafe {
        diff = sp[i + j] != np[j];
      }
      if (diff) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

function replaceRange(src: String, start: i32, oldEnd: i32, repl: String): String {
  let sLen = src.len as i32;
  let rLen = repl.len as i32;
  let tailLen = sLen - oldEnd;
  let total = start + rLen + tailLen;
  let buf = alloc(total as usize);
  if (start > 0) copyBytes(buf, src.data as usize, start as usize);
  if (rLen > 0) copyBytes(buf + (start as usize), repl.data as usize, rLen as usize);
  if (tailLen > 0) copyBytes(buf + ((start + rLen) as usize), (src.data as usize) + (oldEnd as usize), tailLen as usize);
  return String.new(buf, total as isize);
}

function cstEqual(a1: CstArena, id1: i32, a2: CstArena, id2: i32): bool {
  if (id1 < 0 && id2 < 0) return true;
  if (id1 < 0 || id2 < 0) return false;
  unsafe {
    let n1 = a1.nodePtr(id1) as CstNode;
    let n2 = a2.nodePtr(id2) as CstNode;
    if (n1.kind != n2.kind) return false;
    if (n1.padLen != n2.padLen) return false;
    if (n1.byteLen != n2.byteLen) return false;
    if (a1.fieldOf(id1) != a2.fieldOf(id2)) return false;

    let c1 = n1.firstChild;
    let c2 = n2.firstChild;
    while (c1 >= 0 && c2 >= 0) {
      if (!cstEqual(a1, c1, a2, c2)) return false;
      c1 = (a1.nodePtr(c1) as CstNode).nextSibling;
      c2 = (a2.nodePtr(c2) as CstNode).nextSibling;
    }
    return c1 < 0 && c2 < 0;
  }
}

function verifyEdit(oldSrc: String, needle: String, repl: String, expectReuse: bool): i32 {
  let pos = findSubstr(oldSrc, needle);
  if (pos < 0) return 10;
  let oldEnd = pos + (needle.len as i32);
  let newEnd = pos + (repl.len as i32);
  let newSrc = replaceRange(oldSrc, pos, oldEnd, repl);

  let prevRoot = parseWithAot(oldSrc);
  if (prevRoot < 0) return 11;
  let prevArena = aotGlrLastArena();

  let edit = TextEdit {
    startByte: pos,
    oldEndByte: oldEnd,
    newEndByte: newEnd,
  };
  let incRoot = parseWithAotIncremental(oldSrc, newSrc, edit, prevArena, prevRoot);
  if (incRoot < 0) return 12;
  let incArena = aotGlrLastArena();
  let reused = glrLastIncrementalReused();

  let fullRoot = parseWithAot(newSrc);
  if (fullRoot < 0) return 13;
  let fullArena = aotGlrLastArena();

  if (!cstEqual(incArena, incRoot, fullArena, fullRoot)) return 14;
  if (expectReuse && !reused) return 15;
  if (!expectReuse && reused) return 16;
  return 0;
}

function largeSample(): String {
  return "function f0(a: i32): i32 { return a + 0; }\n" +
    "function f1(a: i32): i32 { return a + 1; }\n" +
    "function f2(a: i32): i32 { return a + 2; }\n" +
    "function f3(a: i32): i32 { return a + 3; }\n" +
    "function f4(a: i32): i32 { return a + 4; }\n" +
    "function f5(a: i32): i32 { return a + 5; }\n" +
    "function f6(a: i32): i32 { return a + 6; }\n" +
    "function f7(a: i32): i32 { return a + 7; }\n" +
    "function f8(a: i32): i32 { return a + 8; }\n" +
    "function f9(a: i32): i32 { return a + 9; }\n" +
    "function f10(a: i32): i32 { return a + 10; }\n" +
    "function f11(a: i32): i32 { return a + 11; }\n" +
    "function target(x: i32): i32 {\n" +
    "  let y = x + 1;\n" +
    "  // old comment\n" +
    "  return y;\n" +
    "}\n" +
    "function tail0(a: i32): i32 { return a * 2; }\n" +
    "function tail1(a: i32): i32 { return a * 3; }\n" +
    "function tail2(a: i32): i32 { return a * 4; }\n";
}

export function test_single_fn_body_insertion(): i32 {
  let src = largeSample();
  let rc = verifyEdit(src, "let y = x + 1;", "let y = x + 1;\n  let z = y * 2;", true);
  return assertEqual(rc, 0);
}

export function test_single_fn_body_deletion(): i32 {
  let src = largeSample();
  let rc = verifyEdit(src, "  let y = x + 1;\n  // old comment\n  return y;", "  return x;", true);
  return assertEqual(rc, 0);
}

export function test_comment_edits(): i32 {
  let src = largeSample();
  let rc1 = verifyEdit(src, "// old comment", "// updated longer comment text", true);
  if (rc1 != 0) return rc1;
  let rc2 = verifyEdit(src, "}\nfunction tail0", "}\n// between functions\nfunction tail0", true);
  return assertEqual(rc2, 0);
}

export function test_structural_edit_fallback(): i32 {
  let src = largeSample();
  let rc1 = verifyEdit(
    src,
    "function target(",
    "function extra(): i32 { return 7; }\nfunction target(",
    false
  );
  if (rc1 != 0) return rc1;
  // Unbalanced brace edit spanning out of target
  let rc2 = verifyEdit(src, "return y;\n}", "return y;", false);
  return assertEqual(rc2, 0);
}

export function test_syntax_error_recovery_edit(): i32 {
  let src = largeSample();
  let rc = verifyEdit(src, "let y = x + 1;", "let y = ;", false);
  return assertEqual(rc, 0);
}

export function test_chained_edits_and_compact(): i32 {
  let src0 = largeSample();
  let r0 = parseWithAot(src0);
  if (assertTrue(r0 >= 0) != 0) return 1;
  let arena = aotGlrLastArena();

  let n1 = "let y = x + 1;";
  let rep1 = "let y = x + 42;";
  let p1 = findSubstr(src0, n1);
  if (assertTrue(p1 >= 0) != 0) return 2;
  let e1 = TextEdit { startByte: p1, oldEndByte: p1 + (n1.len as i32), newEndByte: p1 + (rep1.len as i32) };
  let src1 = replaceRange(src0, p1, p1 + (n1.len as i32), rep1);
  let r1 = parseWithAotIncremental(src0, src1, e1, arena, r0);
  if (assertTrue(r1 >= 0 && glrLastIncrementalReused()) != 0) return 3;

  let n2 = "return y;";
  let rep2 = "let w = y + 3;\n  return w;";
  let p2 = findSubstr(src1, n2);
  if (assertTrue(p2 >= 0) != 0) return 4;
  let e2 = TextEdit { startByte: p2, oldEndByte: p2 + (n2.len as i32), newEndByte: p2 + (rep2.len as i32) };
  let src2 = replaceRange(src1, p2, p2 + (n2.len as i32), rep2);
  let r2 = parseWithAotIncremental(src1, src2, e2, arena, r1);
  if (assertTrue(r2 >= 0 && glrLastIncrementalReused()) != 0) return 5;

  let fullRoot = parseWithAot(src2);
  let fullArena = aotGlrLastArena();
  if (assertTrue(cstEqual(arena, r2, fullArena, fullRoot)) != 0) return 6;

  let beforeCompact = arena.nodeCount;
  let compactedRoot = arena.compact(r2);
  let afterCompact = arena.nodeCount;
  if (assertTrue(afterCompact > 0 && afterCompact < beforeCompact) != 0) return 7;
  if (assertTrue(cstEqual(arena, compactedRoot, fullArena, fullRoot)) != 0) return 8;
  return 0;
}

export function test_apply_edit_spans_and_dirty(): i32 {
  let src = "function a(): i32 { return 1; }\nfunction b(): i32 { return 2; }\n";
  let root = parseWithAot(src);
  if (assertTrue(root >= 0) != 0) return 1;
  let arena = aotGlrLastArena();
  let fnBPos = findSubstr(src, "function b()");
  let onePos = findSubstr(src, "1;");
  if (assertTrue(fnBPos > onePos && onePos > 0) != 0) return 2;

  unsafe {
    let rootNodeBefore = arena.nodePtr(root) as CstNode;
    let fnBNode = rootNodeBefore.firstChild;
    if (fnBNode >= 0) {
      fnBNode = (arena.nodePtr(fnBNode) as CstNode).nextSibling;
    }
    let fnAId = rootNodeBefore.firstChild;
    let spanBuf = alloc(8) as i32*;
    if (assertTrue(arena.computeNodeAbsSpan(root, fnBNode, spanBuf, (spanBuf as usize + 4) as i32*)) != 0) return 2;
    let oldBStart = spanBuf[0];
    let oldBEnd = spanBuf[1];
    let oldBPad = (arena.nodePtr(fnBNode) as CstNode).padLen;
    let oldBLen = (arena.nodePtr(fnBNode) as CstNode).byteLen;

    let edit = TextEdit { startByte: onePos, oldEndByte: onePos + 1, newEndByte: onePos + 4 };
    let mutations = arena.applyEditAt(root, edit);

    if (assertTrue(mutations > 0) != 0) return 3;
    if (assertTrue(arena.isDirty(root)) != 0) return 4;
    if (assertTrue(arena.isDirty(fnAId)) != 0) return 5;
    if (assertTrue(!arena.isDirty(fnBNode)) != 0) return 6;
    // Relative `(padLen, byteLen)` of unaffected sibling `fnB` MUST be untouched (0 suffix shift!).
    if (assertEqual((arena.nodePtr(fnBNode) as CstNode).padLen, oldBPad) != 0) return 7;
    if (assertEqual((arena.nodePtr(fnBNode) as CstNode).byteLen, oldBLen) != 0) return 8;
    // Reconstructed absolute span of `fnB` MUST shift by exact delta (+3).
    if (assertTrue(arena.computeNodeAbsSpan(root, fnBNode, spanBuf, (spanBuf as usize + 4) as i32*)) != 0) return 9;
    if (assertEqual(spanBuf[0], oldBStart + 3) != 0) return 10;
    if (assertEqual(spanBuf[1], oldBEnd + 3) != 0) return 11;
  }
  return 0;
}
