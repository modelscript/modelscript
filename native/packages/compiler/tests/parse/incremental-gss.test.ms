// SPDX-License-Identifier: AGPL-3.0-or-later
// Differential tests for Phase 5b:
//   - GSS + RNGLR integration & comb table direct lookup in `parse/glr.ms`
//   - Snapshot-aware incremental relexing (`LexerModeSnapshot`) in `parse/driver.ms`
//   - Cursor-breakdown O(1) subtree-reuse incremental GLR inside function bodies
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";
import { CstArena, CstNode, TextEdit, cstNodeFieldId } from "../../src/parse/cst";
import { DslLexer, Token } from "../../src/parse/lexer";
import {
  glrLastCombLookups,
  glrLastGssUsed,
  glrLastIncSubtreeShifts,
  glrLastIncrementalReused,
} from "../../src/parse/glr";
import {
  aotGlrCombTable,
  aotGlrLastArena,
  parseWithAot,
  parseWithAotIncremental,
  relexLexerIncrementalWithSnapshots,
} from "../../src/parse/driver";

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
  if (tailLen > 0) {
    copyBytes(
      buf + ((start + rLen) as usize),
      (src.data as usize) + (oldEnd as usize),
      tailLen as usize
    );
  }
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
    if (cstNodeFieldId(n1) != cstNodeFieldId(n2)) return false;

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

function verifyIncremental(
  oldSrc: String,
  needle: String,
  repl: String,
  expectReuse: bool,
  minShifts: i32
): i32 {
  let pos = findSubstr(oldSrc, needle);
  if (pos < 0) return 10;
  let oldEnd = pos + (needle.len as i32);
  let newEnd = pos + (repl.len as i32);
  let newSrc = replaceRange(oldSrc, pos, oldEnd, repl);

  let prevRoot = parseWithAot(oldSrc);
  if (prevRoot < 0) return 11;
  if (aotGlrCombTable() == 0) return 12;
  if (glrLastCombLookups() <= 0) return 13;
  let prevArena = aotGlrLastArena();

  let edit = TextEdit {
    startByte: pos,
    oldEndByte: oldEnd,
    newEndByte: newEnd,
  };
  let incRoot = parseWithAotIncremental(oldSrc, newSrc, edit, prevArena, prevRoot);
  if (incRoot < 0) return 14;
  let incArena = aotGlrLastArena();
  let reused = glrLastIncrementalReused();
  let shifts = glrLastIncSubtreeShifts();
  let incLookups = glrLastCombLookups();

  let fullRoot = parseWithAot(newSrc);
  if (fullRoot < 0) return 15;
  let fullArena = aotGlrLastArena();

  if (!cstEqual(incArena, incRoot, fullArena, fullRoot)) return 16;
  if (expectReuse && !reused) return 17;
  if (expectReuse && shifts < minShifts) return 100 + shifts;
  if (!expectReuse && reused) return 19;
  if (incLookups <= 0) return 20;
  return 0;
}

function tokensEqual(l1: DslLexer, l2: DslLexer): bool {
  if (l1.tokCount != l2.tokCount) return false;
  let tokSz = sizeof(Token) as usize;
  for (let i = 0; i < l1.tokCount; i += 1) {
    unsafe {
      let t1 = (l1.toksPtr + ((i as usize) * tokSz)) as Token;
      let t2 = (l2.toksPtr + ((i as usize) * tokSz)) as Token;
      if (t1.kind != t2.kind || t1.start != t2.start || t1.end != t2.end) return false;
    }
  }
  return true;
}

// 1. 1-line edit inside a single large function body must reuse sibling statements inside the body.
export function test_one_line_edit_inside_fn_body(): i32 {
  let src =
    "function compute(x: i32): i32 {\n" +
    "  let a = x + 1;\n" +
    "  let b = a * 2;\n" +
    "  let c = b + 3;\n" +
    "  let d = c * 4;\n" +
    "  let e = d + 5;\n" +
    "  let f = e * 6;\n" +
    "  let g = f + 7;\n" +
    "  let h = g * 8;\n" +
    "  return h;\n" +
    "}\n";
  // Editing line 5 must reuse statements before AND after it inside `compute`.
  let rc = verifyIncremental(src, "let e = d + 5;", "let e = d + 555;", true, 7);
  if (rc != 0) return rc;
  return 0;
}

// 2. Edit inside a block comment (`/* ... */`) must reuse surrounding subtrees without full reparse.
export function test_edit_inside_block_comment(): i32 {
  let src =
    "function commented(x: i32): i32 {\n" +
    "  let a = x + 1;\n" +
    "  /* old multi\n" +
    "     line comment */\n" +
    "  let b = a * 2;\n" +
    "  let c = b + 3;\n" +
    "  return c;\n" +
    "}\n";
  let rc1 = verifyIncremental(
    src,
    "old multi\n     line comment",
    "updated much longer block comment\n     with extra lines",
    true,
    2
  );
  if (rc1 != 0) return rc1;
  let rc2 = verifyIncremental(src, "old multi\n     line comment", "short", true, 2);
  return assertEqual(rc2, 0);
}

// 3. Edit inside a nested template literal (both ModelScript parse and modal lexer snapshot relex).
export function test_edit_inside_nested_template_literal(): i32 {
  let src =
    "function greet(name: String, count: i32): String {\n" +
    "  let prefix = \"hi\";\n" +
    "  let msg = `outer ${`${prefix} ${name}`} #${count}`;\n" +
    "  let suffix = \"!\";\n" +
    "  return msg + suffix;\n" +
    "}\n";
  let rc1 = verifyIncremental(src, "${prefix} ${name}", "${prefix}! ${name}", true, 2);
  if (rc1 != 0) return rc1;
  let rc2 = verifyIncremental(src, "#${count}", "total=${count + 1}", true, 2);
  if (rc2 != 0) return rc2;

  // Directly verify modal template mode-snapshot incremental relexing (`enableModalTemplates = true`).
  let oldT = "function t(a: i32, b: i32): String { let s = `L0 ${/* c */ `L1 ${a + b} e1`} e0`; return s; }\n";
  let needle = "a + b";
  let repl = "a * 10 + b";
  let pos = findSubstr(oldT, needle);
  if (assertTrue(pos >= 0) != 0) return 30;
  let oldEnd = pos + (needle.len as i32);
  let newEnd = pos + (repl.len as i32);
  let newT = replaceRange(oldT, pos, oldEnd, repl);

  let incLex = new DslLexer(oldT.data as usize, oldT.len as i32);
  incLex.enableModalTemplates = true;
  incLex.setRecordModeSnapshots(true);
  incLex.tokenize();

  let edit = TextEdit { startByte: pos, oldEndByte: oldEnd, newEndByte: newEnd };
  let didIncr = relexLexerIncrementalWithSnapshots(incLex, oldT, newT, edit);
  if (assertTrue(didIncr) != 0) return 31;

  let fullLex = new DslLexer(newT.data as usize, newT.len as i32);
  fullLex.enableModalTemplates = true;
  fullLex.setRecordModeSnapshots(true);
  fullLex.tokenize();

  if (assertTrue(tokensEqual(incLex, fullLex)) != 0) return 32;
  return 0;
}

// 4. Small file (< 512B) edit must still reuse unaffected subtrees.
export function test_small_file_under_512b_edit(): i32 {
  let src =
    "function s(x: i32): i32 {\n" +
    "  let a = x + 1;\n" +
    "  let b = a + 2;\n" +
    "  return b;\n" +
    "}\n";
  if (assertTrue((src.len as i32) < 512) != 0) return 99;
  let rc = verifyIncremental(src, "let b = a + 2;", "let b = a + 99;", true, 1);
  return rc;
}

// 5. Multi-hunk chained edits across different sections of a file.
export function test_multi_hunk_chained_edits(): i32 {
  let src0 =
    "function first(x: i32): i32 {\n" +
    "  let a = x + 1;\n" +
    "  let b = a + 2;\n" +
    "  return b;\n" +
    "}\n" +
    "function mid(y: i32): i32 {\n" +
    "  /* note here */\n" +
    "  let m = y * 3;\n" +
    "  return m;\n" +
    "}\n" +
    "function last(z: i32): i32 {\n" +
    "  let p = z - 1;\n" +
    "  let q = p + 10;\n" +
    "  return q;\n" +
    "}\n";

  let r0 = parseWithAot(src0);
  if (assertTrue(r0 >= 0) != 0) return 1;
  let arena = aotGlrLastArena();

  // Hunk 1: edit inside `first`
  let n1 = "let a = x + 1;";
  let rep1 = "let a = x + 111;";
  let p1 = findSubstr(src0, n1);
  if (assertTrue(p1 >= 0) != 0) return 2;
  let src1 = replaceRange(src0, p1, p1 + (n1.len as i32), rep1);
  let e1 = TextEdit { startByte: p1, oldEndByte: p1 + (n1.len as i32), newEndByte: p1 + (rep1.len as i32) };
  let r1 = parseWithAotIncremental(src0, src1, e1, arena, r0);
  if (assertTrue(r1 >= 0 && glrLastIncrementalReused()) != 0) return 3;

  // Hunk 2: edit inside block comment in `mid`
  let n2 = "note here";
  let rep2 = "updated multi-hunk comment";
  let p2 = findSubstr(src1, n2);
  if (assertTrue(p2 >= 0) != 0) return 4;
  let src2 = replaceRange(src1, p2, p2 + (n2.len as i32), rep2);
  let e2 = TextEdit { startByte: p2, oldEndByte: p2 + (n2.len as i32), newEndByte: p2 + (rep2.len as i32) };
  let r2 = parseWithAotIncremental(src1, src2, e2, arena, r1);
  if (assertTrue(r2 >= 0 && glrLastIncrementalReused()) != 0) return 5;

  // Hunk 3: edit inside `last`
  let n3 = "let q = p + 10;";
  let rep3 = "let q = p + 20;\n  let r = q * 2;";
  let p3 = findSubstr(src2, n3);
  if (assertTrue(p3 >= 0) != 0) return 6;
  let src3 = replaceRange(src2, p3, p3 + (n3.len as i32), rep3);
  let e3 = TextEdit { startByte: p3, oldEndByte: p3 + (n3.len as i32), newEndByte: p3 + (rep3.len as i32) };
  let r3 = parseWithAotIncremental(src2, src3, e3, arena, r2);
  if (assertTrue(r3 >= 0 && glrLastIncrementalReused()) != 0) return 7;

  let fullRoot = parseWithAot(src3);
  let fullArena = aotGlrLastArena();
  if (assertTrue(cstEqual(arena, r3, fullArena, fullRoot)) != 0) return 8;
  return 0;
}

// 6. Ambiguous generic calls (`f<T>(x)`), nested `>>` generics, and diamond expression edit.
export function test_ambiguous_generic_and_diamond_expr_edit(): i32 {
  let src =
    "function id<T>(x: T): T { return x; }\n" +
    "function ambig(a: i32, b: i32, c: i32): i32 {\n" +
    "  let v = id<i32>(a);\n" +
    "  let cmp = (a < b) && (b > c);\n" +
    "  let nest: Vec<Vec<i32>> = [];\n" +
    "  let d = a + b + c + a + b + c;\n" +
    "  let signal = d + 1;\n" +
    "  return signal + v;\n" +
    "}\n";

  // Verify full parse engages GSS (contextual keyword `signal` and/or generic split `f<T>(x)` / `>>`).
  let root = parseWithAot(src);
  if (assertTrue(root >= 0) != 0) return 1;
  if (assertTrue(glrLastCombLookups() > 0) != 0) return 2;
  if (assertTrue(glrLastGssUsed()) != 0) return 3;
  let pArena = aotGlrLastArena();
  for (let i = 0; i < pArena.nodeCount; i += 1) {
    unsafe {
      let nd = pArena.nodePtr(i) as CstNode;
      if (nd.kind == -99) return 1000 + nd.padLen;
    }
  }

  // Edit generic call argument and verify exact CST equivalence with fresh full parse.
  let rc1 = verifyIncremental(src, "id<i32>(a)", "id<i32>(a + 1)", true, 2);
  if (rc1 != 0) return 30 + rc1;

  // Edit diamond expression chain and verify exact CST equivalence with fresh full parse.
  let rc2 = verifyIncremental(src, "a + b + c + a + b + c", "a + b + c + a + b + c + 7", true, 2);
  if (rc2 != 0) return 60 + rc2;

  // Edit nested generic `>>` type annotation.
  let rc3 = verifyIncremental(src, "Vec<Vec<i32>>", "Vec<Vec<i64>>", true, 2);
  if (rc3 != 0) return 90 + rc3;
  return 0;
}

export function main(): i32 {
  arenaInit(32);
  let r1 = test_one_line_edit_inside_fn_body();
  if (r1 != 0) return 100 + r1;
  let r2 = test_edit_inside_block_comment();
  if (r2 != 0) return 200 + r2;
  let r3 = test_edit_inside_nested_template_literal();
  if (r3 != 0) return 300 + r3;
  let r4 = test_small_file_under_512b_edit();
  if (r4 != 0) return 400 + r4;
  let r5 = test_multi_hunk_chained_edits();
  if (r5 != 0) return 500 + r5;
  let r6 = test_ambiguous_generic_and_diamond_expr_edit();
  if (r6 != 0) return 600 + r6;
  return 0;
}
