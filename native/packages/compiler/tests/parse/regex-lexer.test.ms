// SPDX-License-Identifier: AGPL-3.0-or-later
// Unit tests for upgraded regex DFA engine, AOT LDFA codec, modal template lexer,
// mode snapshots/resume, and optional trivia recording.
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  DfaTable,
  LDFA_MAGIC,
  compileRegexToDfa,
  decodeLextDfa,
  dfaMatch,
  encodeLextDfa,
  lextDfaMatch,
} from "../../src/parse/regex";
import {
  DslLexer,
  LEX_EOF,
  LEX_IDENT,
  LEX_INT,
  LEX_MODE_BLOCK_COMMENT,
  LEX_MODE_NORMAL,
  LEX_MODE_TMPL_EXPR,
  LEX_PUNCT_BASE,
  LEX_TEMPLATE,
  TRIVIA_BLOCK_COMMENT,
  TRIVIA_LINE_COMMENT,
  TRIVIA_NEWLINE,
  TRIVIA_WHITESPACE,
  Token,
  TriviaSpan,
} from "../../src/parse/lexer";
import {
  TOK_TMPL_HEAD,
  TOK_TMPL_MID,
  TOK_TMPL_NO_SUB,
  TOK_TMPL_TAIL,
} from "../../src/parse/tokens";

function expectMatch(pat: String, tokKind: i32, input: String, start: isize, expectedEnd: isize): bool {
  let dfa = compileRegexToDfa(pat, tokKind);
  let got = dfaMatch(dfa, input, start);
  return got == expectedEnd;
}

export function test_regex_escapes(): i32 {
  arenaInit(16);
  if (!expectMatch("a\\nb\\tc\\rd", 1, "a\nb\tc\rd!", 0, 7)) return 1;
  if (!expectMatch("\\d+", 2, "12345abc", 0, 5)) return 2;
  if (expectMatch("\\d+", 2, "abc", 0, -1) == false) return 3;
  if (!expectMatch("\\D+", 3, "ab_!12", 0, 4)) return 4;
  if (!expectMatch("\\w+", 4, "foo_Bar9!", 0, 8)) return 5;
  if (!expectMatch("\\W+", 5, " !?abc", 0, 3)) return 6;
  if (!expectMatch("\\s+", 6, " \t\r\nX", 0, 4)) return 7;
  if (!expectMatch("\\S+", 7, "abc def", 0, 3)) return 8;
  // Escaped literals: \., \\, \", \'
  if (!expectMatch("a\\.b", 8, "a.b", 0, 3)) return 9;
  if (!expectMatch("a\\.b", 8, "axb", 0, -1)) return 10;
  if (!expectMatch("a\\\\b", 9, "a\\b", 0, 3)) return 11;
  if (!expectMatch("\\\"hi\\\"", 10, "\"hi\"!", 0, 4)) return 12;
  if (!expectMatch("\\'hi\\'", 11, "'hi'!", 0, 4)) return 13;
  // Hex escape \xHH
  if (!expectMatch("\\x41\\x62\\x39", 12, "Ab9!", 0, 3)) return 14;
  if (!expectMatch("\\x41", 12, "B", 0, -1)) return 15;
  return 0;
}

export function test_regex_char_classes(): i32 {
  arenaInit(16);
  // Multi-range identifier class
  if (!expectMatch("[a-zA-Z_][a-zA-Z0-9_]*", 1, "_fooBar123-x", 0, 10)) return 1;
  if (!expectMatch("[a-zA-Z_][a-zA-Z0-9_]*", 1, "9abc", 0, -1)) return 2;
  // Negated multi-range class
  if (!expectMatch("[^a-z0-9_]+", 2, "!@#abc", 0, 3)) return 3;
  if (!expectMatch("[^a-z0-9_]+", 2, "a!@#", 0, -1)) return 4;
  // Negated string body
  if (!expectMatch("\"[^\"\\n]*\"", 3, "\"hello 123\"\n", 0, 11)) return 5;
  if (!expectMatch("\"[^\"\\n]*\"", 3, "\"hello\n\"", 0, -1)) return 6;
  // Shorthand inside class
  if (!expectMatch("[\\d_]+", 4, "42_09x", 0, 5)) return 7;
  if (!expectMatch("[\\d_]+", 4, "x42", 0, -1)) return 8;
  // Literal leading/trailing '-' in class
  if (!expectMatch("[-a]+", 5, "-a-a!", 0, 4)) return 9;
  if (!expectMatch("[a-]+", 6, "a-a-!", 0, 4)) return 10;
  // Escaped characters in class
  if (!expectMatch("[\\n\\t]+", 7, "\n\t\n!", 0, 3)) return 11;
  return 0;
}

export function test_regex_dynamic_growth(): i32 {
  arenaInit(32);
  // 1) Exceed old 128-state NFA cap: chain of 80 literal chars (~160 NFA states).
  let patBuf = new ByteBuffer(256);
  let inpBuf = new ByteBuffer(256);
  for (let i = 0; i < 80; i++) {
    let ch = 'a' + (i % 26);
    patBuf.writeByte(ch);
    inpBuf.writeByte(ch);
  }
  inpBuf.writeByte('!');
  let dfaNfa = compileRegexToDfa(patBuf.toView(), 77);
  if (dfaNfa.stateCount < 81) return 1;
  let m1 = dfaMatch(dfaNfa, inpBuf.toView(), 0);
  if (m1 != 80) return 2;

  // 2) Exceed old 64-state DFA cap: (a|b)*a(a|b)(a|b)(a|b)(a|b)(a|b) has 2^6 = 64
  //    Using depth 6 -> (a|b)*a(a|b)^6 produces >= 65 DFA states (128 states for depth 7?
  //    Wait: (a|b)*a(a|b)^6 actually produces 128 DFA states!).
  let dfaBig = compileRegexToDfa("(a|b)*a(a|b)(a|b)(a|b)(a|b)(a|b)(a|b)", 88);
  if (dfaBig.stateCount <= 64) return 3;
  // Matches where 7th-from-last char is 'a'
  if (dfaMatch(dfaBig, "bbabbbbbb", 0) != 9) return 4;
  // Does not match when there is no 'a' before 6 trailing a/b chars
  if (dfaMatch(dfaBig, "bbbbbbbb", 0) != -1) return 5;
  // Prefix match inside longer string: "abbabbbb" -> end at 7 ("abbabbb") or 8 ("abbabbbb")
  // "abbbbbb" (len 7): 7th-from-last is 'a' -> matches 7; "x" stops it.
  if (dfaMatch(dfaBig, "bbbabbbbbbx", 0) != 10) return 6;
  return 0;
}

function checkCodecCase(
  pat: String,
  tokKind: i32,
  hitInput: String,
  missInput: String,
  outKind: i32*,
  outConsumed: i32*,
  baseErr: i32
): i32 {
  let orig = compileRegexToDfa(pat, tokKind);
  let buf = new ByteBuffer(256);
  let written = encodeLextDfa(orig, tokKind, buf);
  if (written <= 20) return baseErr + 1;
  let bPtr = buf.data as usize;
  let bLen = buf.len as i32;

  unsafe {
    let magic = (buf.data[0] as i32) |
      ((buf.data[1] as i32) << 8) |
      ((buf.data[2] as i32) << 16) |
      ((buf.data[3] as i32) << 24);
    if (magic != LDFA_MAGIC) return baseErr + 2;

    outConsumed[0] = 0;
    let decPtr = decodeLextDfa(bPtr, bLen, outConsumed);
    if (decPtr == 0) return baseErr + 3;
    if (outConsumed[0] != written) return baseErr + 4;
    let dec = decPtr as DfaTable;
    if (dec.stateCount != orig.stateCount) return baseErr + 5;

    let e1 = dfaMatch(orig, hitInput, 0);
    let e2 = dfaMatch(dec, hitInput, 0);
    outKind[0] = 0;
    let e3 = lextDfaMatch(bPtr, bLen, hitInput, 0, outKind);
    if (e1 != e2 || e1 != e3) return baseErr + 6;
    if (e3 >= 0 && outKind[0] != tokKind) return baseErr + 7;

    let m1 = dfaMatch(orig, missInput, 0);
    let m2 = dfaMatch(dec, missInput, 0);
    outKind[0] = -99;
    let m3 = lextDfaMatch(bPtr, bLen, missInput, 0, outKind);
    if (m1 != m2 || m1 != m3) return baseErr + 8;
    if (m3 < 0 && outKind[0] != -99) return baseErr + 9;
  }
  return 0;
}

export function test_lext_dfa_codec_roundtrip(): i32 {
  arenaInit(16);
  let outKindBuf = new ByteBuffer(8);
  let outConsumedBuf = new ByteBuffer(8);
  unsafe {
    let outKind = outKindBuf.data as i32*;
    let outConsumed = outConsumedBuf.data as i32*;

    let rc = 0;
    rc = checkCodecCase("[a-zA-Z_][a-zA-Z0-9_]*", 101, "hello_42!", "9nope", outKind, outConsumed, 10);
    if (rc != 0) return rc;
    rc = checkCodecCase("\\d+(\\.\\d+)?", 102, "123.456x", "abc", outKind, outConsumed, 20);
    if (rc != 0) return rc;
    rc = checkCodecCase("\"[^\"\\n]*\"", 103, "\"quoted text\"\n", "\"unterminated\n", outKind, outConsumed, 30);
    if (rc != 0) return rc;
    rc = checkCodecCase("a*", 104, "bbb", "aaa", outKind, outConsumed, 40);
    if (rc != 0) return rc;
    rc = checkCodecCase("(a|b)*a(a|b)(a|b)(a|b)(a|b)(a|b)(a|b)", 105, "bbabbbbbbx", "abbbbbbb", outKind, outConsumed, 50);
    if (rc != 0) return rc;

    // Reject truncated & corrupt blobs
    let bad = new ByteBuffer(8);
    bad.writeU32(0x12345678);
    bad.writeU32(1);
    if (decodeLextDfa(bad.data as usize, 8, outConsumed) != 0) return 96;
    if (lextDfaMatch(bad.data as usize, 8, "abc", 0, outKind) != -1) return 97;
  }

  return 0;
}

function tokAt(lex: DslLexer, idx: i32): Token {
  unsafe { return lex.tokenAt(idx) as Token; }
}

export function test_modal_templates(): i32 {
  arenaInit(16);

  // 0) Default mode (enableModalTemplates == false) preserves LEX_TEMPLATE
  let sDef = "`a ${ `b ${c}` } d`";
  let lDef = new DslLexer(sDef.data as usize, sDef.len as i32);
  let nDef = lDef.tokenize();
  if (nDef != 2) return 1;
  if (tokAt(lDef, 0).kind != LEX_TEMPLATE) return 2;
  if (tokAt(lDef, 1).kind != LEX_EOF) return 3;

  // 1) Plain template -> TOK_TMPL_NO_SUB
  let s1 = "`plain`";
  let l1 = new DslLexer(s1.data as usize, s1.len as i32);
  l1.setEnableModalTemplates(true);
  let n1 = l1.tokenize();
  if (n1 != 2) return 10;
  if (tokAt(l1, 0).kind != TOK_TMPL_NO_SUB) return 11;
  if (l1.tokenView(tokAt(l1, 0)) != "`plain`") return 12;

  // 2) Single interpolation -> HEAD, ident, TAIL
  let s2 = "`a ${x} b`";
  let l2 = new DslLexer(s2.data as usize, s2.len as i32);
  l2.enableModalTemplates = true;
  let n2 = l2.tokenize();
  if (n2 != 4) return 20;
  if (tokAt(l2, 0).kind != TOK_TMPL_HEAD || l2.tokenView(tokAt(l2, 0)) != "`a ${") return 21;
  if (tokAt(l2, 1).kind != LEX_IDENT || l2.tokenView(tokAt(l2, 1)) != "x") return 22;
  if (tokAt(l2, 2).kind != TOK_TMPL_TAIL || l2.tokenView(tokAt(l2, 2)) != "} b`") return 23;
  if (tokAt(l2, 3).kind != LEX_EOF) return 24;

  // 3) Multiple interpolations -> HEAD, x, MID, y, TAIL
  let s3 = "`a ${x} b ${y} c`";
  let l3 = new DslLexer(s3.data as usize, s3.len as i32);
  l3.enableModalTemplates = true;
  let n3 = l3.tokenize();
  if (n3 != 6) return 30;
  if (tokAt(l3, 0).kind != TOK_TMPL_HEAD) return 31;
  if (tokAt(l3, 1).kind != LEX_IDENT || l3.tokenView(tokAt(l3, 1)) != "x") return 32;
  if (tokAt(l3, 2).kind != TOK_TMPL_MID || l3.tokenView(tokAt(l3, 2)) != "} b ${") return 33;
  if (tokAt(l3, 3).kind != LEX_IDENT || l3.tokenView(tokAt(l3, 3)) != "y") return 34;
  if (tokAt(l3, 4).kind != TOK_TMPL_TAIL || l3.tokenView(tokAt(l3, 4)) != "} c`") return 35;

  // 4) Nested templates -> `a ${ `b ${c}` } d`
  let s4 = "`a ${ `b ${c}` } d`";
  let l4 = new DslLexer(s4.data as usize, s4.len as i32);
  l4.enableModalTemplates = true;
  let n4 = l4.tokenize();
  if (n4 != 6) return 40;
  if (tokAt(l4, 0).kind != TOK_TMPL_HEAD || l4.tokenView(tokAt(l4, 0)) != "`a ${") return 41;
  if (tokAt(l4, 1).kind != TOK_TMPL_HEAD || l4.tokenView(tokAt(l4, 1)) != "`b ${") return 42;
  if (tokAt(l4, 2).kind != LEX_IDENT || l4.tokenView(tokAt(l4, 2)) != "c") return 43;
  if (tokAt(l4, 3).kind != TOK_TMPL_TAIL || l4.tokenView(tokAt(l4, 3)) != "}`") return 44;
  if (tokAt(l4, 4).kind != TOK_TMPL_TAIL || l4.tokenView(tokAt(l4, 4)) != "} d`") return 45;
  if (tokAt(l4, 5).kind != LEX_EOF) return 46;

  // 5) Object literal inside interpolation -> `${ { k: 1 } }`
  let s5 = "`${ { k: 1 } }`";
  let l5 = new DslLexer(s5.data as usize, s5.len as i32);
  l5.enableModalTemplates = true;
  let n5 = l5.tokenize();
  if (n5 != 8) return 50;
  if (tokAt(l5, 0).kind != TOK_TMPL_HEAD || l5.tokenView(tokAt(l5, 0)) != "`${") return 51;
  if (tokAt(l5, 1).kind != LEX_PUNCT_BASE + '{') return 52;
  if (tokAt(l5, 2).kind != LEX_IDENT || l5.tokenView(tokAt(l5, 2)) != "k") return 53;
  if (tokAt(l5, 3).kind != LEX_PUNCT_BASE + ':') return 54;
  if (tokAt(l5, 4).kind != LEX_INT || l5.tokenView(tokAt(l5, 4)) != "1") return 55;
  if (tokAt(l5, 5).kind != LEX_PUNCT_BASE + '}') return 56;
  if (tokAt(l5, 6).kind != TOK_TMPL_TAIL || l5.tokenView(tokAt(l5, 6)) != "}`") return 57;
  if (tokAt(l5, 7).kind != LEX_EOF) return 58;

  // 6) Escaped backtick and escaped ${ inside template
  let s6 = "`a \\` \\${no} b`";
  let l6 = new DslLexer(s6.data as usize, s6.len as i32);
  l6.enableModalTemplates = true;
  let n6 = l6.tokenize();
  if (n6 != 2) return 60;
  if (tokAt(l6, 0).kind != TOK_TMPL_NO_SUB) return 61;

  return 0;
}

export function test_mode_snapshot_restore(): i32 {
  arenaInit(16);

  // 1) Nested template resume parity
  let src = "`a ${ `b ${x + y}` } d` z";
  let full = new DslLexer(src.data as usize, src.len as i32);
  full.enableModalTemplates = true;
  full.recordModeSnapshots = true;
  let fullCount = full.tokenize();
  // Tokens: 0:`a ${, 1:`b ${, 2:x, 3:+, 4:y, 5:}`, 6:} d`, 7:z, 8:EOF
  if (fullCount != 9) return 1;
  let snap1 = full.tokenModeAt(1);
  if (snap1.mode != LEX_MODE_TMPL_EXPR || snap1.tmplDepth != 2) return 2;

  let res = new DslLexer(src.data as usize, src.len as i32);
  res.enableModalTemplates = true;
  res.restoreMode(snap1);
  let resumePos = tokAt(full, 1).end;
  let resCount = res.tokenizeFrom(resumePos);
  if (resCount != fullCount - 2) return 3;
  for (let k = 0; k < resCount; k++) {
    let ft = tokAt(full, k + 2);
    let rt = tokAt(res, k);
    if (rt.kind != ft.kind || rt.start != ft.start || rt.end != ft.end) return 10 + k;
  }

  // 2) Object literal inside interpolation resume parity (mid braceDepth == 2)
  let src2 = "`${ { k: 1, m: 2 } } z`";
  let full2 = new DslLexer(src2.data as usize, src2.len as i32);
  full2.enableModalTemplates = true;
  full2.recordModeSnapshots = true;
  let n2 = full2.tokenize();
  // Tokens: 0:`${, 1:{, 2:k, 3::, 4:1, 5:,, 6:m, 7::, 8:2, 9:}, 10:}`, 11:EOF ... wait z inside template text
  // Verify snapshot after '{' (idx 1) has tmplDepth == 1 and resumes identically.
  let snapObj = full2.tokenModeAt(1);
  if (snapObj.mode != LEX_MODE_TMPL_EXPR || snapObj.tmplDepth != 1) return 30;
  let res2 = new DslLexer(src2.data as usize, src2.len as i32);
  res2.enableModalTemplates = true;
  res2.restoreMode(snapObj);
  let rc2 = res2.tokenizeFrom(tokAt(full2, 1).end);
  if (rc2 != n2 - 2) return 31;
  for (let k = 0; k < rc2; k++) {
    let ft2 = tokAt(full2, k + 2);
    let rt2 = tokAt(res2, k);
    if (rt2.kind != ft2.kind || rt2.start != ft2.start || rt2.end != ft2.end) return 40 + k;
  }

  // 3) Snapshot inside an unclosed block comment & resume into closed continuation
  let prefix = "/* unclosed ";
  let lp = new DslLexer(prefix.data as usize, prefix.len as i32);
  lp.tokenize();
  let cSnap = lp.snapshotMode();
  if (cSnap.mode != LEX_MODE_BLOCK_COMMENT || cSnap.blockCommentIdx != 0) return 50;

  let whole = "/* unclosed end */ foo";
  let lRes = new DslLexer(whole.data as usize, whole.len as i32);
  lRes.restoreMode(cSnap);
  let rCnt = lRes.tokenizeFrom(prefix.len as i32);
  if (rCnt != 2) return 51;
  if (tokAt(lRes, 0).kind != LEX_IDENT || lRes.tokenView(tokAt(lRes, 0)) != "foo") return 52;
  if (lRes.snapshotMode().mode != LEX_MODE_NORMAL) return 53;

  return 0;
}

export function test_record_trivia(): i32 {
  arenaInit(16);
  let src = "  let a = 1; // line\n/* block\n   comment */ let b = 2;";

  // Default: recordTrivia == false leaves side buffer empty
  let lOff = new DslLexer(src.data as usize, src.len as i32);
  let nOff = lOff.tokenize();
  if (lOff.triviaCount != 0 || lOff.triviaPtr != 0) return 1;

  // Enabled: recordTrivia == true records identical tokens + full trivia spans
  let lOn = new DslLexer(src.data as usize, src.len as i32);
  lOn.setRecordTrivia(true);
  let nOn = lOn.tokenize();
  if (nOn != nOff) return 2;
  for (let k = 0; k < nOn; k++) {
    let a = tokAt(lOff, k);
    let b = tokAt(lOn, k);
    if (a.kind != b.kind || a.start != b.start || a.end != b.end) return 3;
  }

  let sawWs = false;
  let sawNl = false;
  let sawLine = false;
  let sawBlock = false;
  for (let ti = 0; ti < lOn.triviaCount; ti++) {
    unsafe {
      let tr = lOn.triviaAt(ti) as TriviaSpan;
      if (tr.kind == TRIVIA_WHITESPACE) {
        if (tr.start == 0 && tr.end == 2) sawWs = true; // coalesced leading "  "
      } else if (tr.kind == TRIVIA_NEWLINE) {
        sawNl = true;
      } else if (tr.kind == TRIVIA_LINE_COMMENT) {
        let txt = src.slice(tr.start as isize, tr.end as isize);
        if (txt == "// line") sawLine = true;
      } else if (tr.kind == TRIVIA_BLOCK_COMMENT) {
        let txt = src.slice(tr.start as isize, tr.end as isize);
        if (txt == "/* block\n   comment */") sawBlock = true;
      }
    }
  }
  if (!sawWs) return 10;
  if (!sawNl) return 11;
  if (!sawLine) return 12;
  if (!sawBlock) return 13;
  return 0;
}
