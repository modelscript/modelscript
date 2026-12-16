// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 1: Table-driven Lexer / Automata Runtime in ModelScript (.ms)
import { alloc } from "../stage0/arena";
import { compileRegexToDfa, dfaMatch } from "./dfa-gen";
import { SCAN_DEDENT, SCAN_INDENT, SCAN_NEWLINE } from "./scanner";

export const LEX_EOF: i32 = 0;
export const LEX_IDENT: i32 = 1;
export const LEX_INT: i32 = 2;
export const LEX_STR: i32 = 3;
export const LEX_PUNCT: i32 = 4;
export const LEX_FLOAT: i32 = 5;
export const LEX_KW_BASE: i32 = 100;
export const LEX_OP_BASE: i32 = 500;

export const LANG_EN: i32 = 1;
export const LANG_AR: i32 = 2;
export const LANG_ES: i32 = 4;
export const LANG_FR: i32 = 8;
export const LANG_DE: i32 = 16;
export const LANG_JA: i32 = 32;
export const LANG_ZH: i32 = 64;
export const LANG_RU: i32 = 128;
export const LANG_ALL: i32 = -1;

export struct DslTok {
  kind: i32;
  start: i32;
  end: i32;
}

export struct KwEntry {
  ptr: usize;
  len: i32;
  kind: i32;
  langMask: i32;
  next: usize;
}

export struct LineCommentRule {
  ptr: usize;
  len: i32;
  col0Only: i32;
  next: usize;
}

export struct BlockCommentRule {
  openPtr: usize;
  openLen: i32;
  closePtr: usize;
  closeLen: i32;
  next: usize;
}

export struct RegexTokRule {
  dfaPtr: usize;
  kind: i32;
  next: usize;
}

export struct DslLexer {
  srcPtr: usize;
  srcLen: i32;
  pos: i32;
  firstKw: usize;
  firstOp: usize;
  toksPtr: usize;
  tokCount: i32;
  tokCap: i32;
  caseInsensitive: i32;
  defaultComments: i32;
  firstLineComment: usize;
  firstBlockComment: usize;
  firstRegexTok: usize;
  indentEnabled: i32;
  activeLangMask: i32;
  singleQuoteIdent: i32;
}

export function dslNewLexer(srcPtr: usize, srcLen: i32): usize {
  let lPtr: usize = alloc(sizeof(DslLexer));
  let l: DslLexer = changetype<DslLexer>(lPtr);
  l.srcPtr = srcPtr;
  l.srcLen = srcLen;
  l.pos = 0;
  l.firstKw = 0;
  l.firstOp = 0;
  l.tokCap = 512;
  l.toksPtr = alloc(512 * 12);
  l.tokCount = 0;
  l.caseInsensitive = 0;
  l.defaultComments = 1;
  l.firstLineComment = 0;
  l.firstBlockComment = 0;
  l.firstRegexTok = 0;
  l.indentEnabled = 0;
  l.activeLangMask = LANG_EN | LANG_AR;
  l.singleQuoteIdent = 0;
  return lPtr;
}

export function dslSetLangMask(lexPtr: usize, mask: i32): void {
  if (lexPtr == 0) return;
  changetype<DslLexer>(lexPtr).activeLangMask = mask;
}

export function dslLangTagToMask(ptr: usize, len: i32): i32 {
  if (len == 2) {
    let a: i32 = load<u8>(ptr) as i32;
    let b: i32 = load<u8>(ptr + 1) as i32;
    if (a == 101 && b == 110) return LANG_EN; // en
    if (a == 97 && b == 114) return LANG_AR;  // ar
    if (a == 101 && b == 115) return LANG_ES; // es
    if (a == 102 && b == 114) return LANG_FR; // fr
    if (a == 100 && b == 101) return LANG_DE; // de
    if (a == 106 && b == 97) return LANG_JA;  // ja
    if (a == 122 && b == 104) return LANG_ZH; // zh
    if (a == 114 && b == 117) return LANG_RU; // ru
  } else if (len == 3 && (load<u8>(ptr) as i32) == 97 && (load<u8>(ptr + 1) as i32) == 108 && (load<u8>(ptr + 2) as i32) == 108) {
    return LANG_ALL;
  }
  return LANG_ALL;
}

@unsafe
export function dslDetectSourceLangMask(srcPtr: usize, srcLen: i32): i32 {
  if (srcPtr == 0 || srcLen <= 0) return LANG_EN;
  let dirLimit: i32 = srcLen < 512 ? srcLen : 512;
  let i: i32 = 0;
  while (i + 6 < dirLimit) {
    if (
      (load<u8>(srcPtr + (i as usize)) as i32) == 64 &&
      (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 108 &&
      (load<u8>(srcPtr + ((i + 2) as usize)) as i32) == 97 &&
      (load<u8>(srcPtr + ((i + 3) as usize)) as i32) == 110 &&
      (load<u8>(srcPtr + ((i + 4) as usize)) as i32) == 103
    ) {
      let mask: i32 = 0;
      let j: i32 = i + 5;
      while (j < dirLimit) {
        let ch: i32 = load<u8>(srcPtr + (j as usize)) as i32;
        if (ch == 10 || ch == 41) break;
        if (ch >= 97 && ch <= 122) {
          let ts: i32 = j;
          while (j < dirLimit && (load<u8>(srcPtr + (j as usize)) as i32) >= 97 && (load<u8>(srcPtr + (j as usize)) as i32) <= 122) j += 1;
          mask = mask | dslLangTagToMask(srcPtr + (ts as usize), j - ts);
        } else {
          j += 1;
        }
      }
      if (mask != 0) return mask;
      break;
    }
    i += 1;
  }

  let limit: i32 = srcLen < 8192 ? srcLen : 8192;
  for (let k: i32 = 0; k + 1 < limit; k++) {
    let b0: i32 = load<u8>(srcPtr + (k as usize)) as i32;
    if (b0 < 0x80) continue;
    let b1: i32 = load<u8>(srcPtr + ((k + 1) as usize)) as i32;
    if (b1 < 0x80 || b1 > 0xBF) continue;
    if (b0 >= 0xD8 && b0 <= 0xDB) return LANG_AR; // Arabic (U+0600..U+06FF)
    if (b0 >= 0xD0 && b0 <= 0xD3) return LANG_RU; // Cyrillic (U+0400..U+04FF)
    if (k + 2 < limit) {
      let b2: i32 = load<u8>(srcPtr + ((k + 2) as usize)) as i32;
      if (b2 >= 0x80 && b2 <= 0xBF) {
        if (b0 == 0xE3 && b1 >= 0x81 && b1 <= 0x83) return LANG_JA; // Hiragana/Katakana
        if (b0 >= 0xE4 && b0 <= 0xE9) return LANG_ZH; // CJK Unified Ideographs
      }
    }
  }
  return LANG_EN;
}

export function dslSetCaseInsensitive(lexPtr: usize, enabled: i32): void {
  if (lexPtr == 0) return;
  changetype<DslLexer>(lexPtr).caseInsensitive = enabled != 0 ? 1 : 0;
}

export function dslSetDefaultComments(lexPtr: usize, enabled: i32): void {
  if (lexPtr == 0) return;
  changetype<DslLexer>(lexPtr).defaultComments = enabled != 0 ? 1 : 0;
}

export function dslEnableIndentScanner(lexPtr: usize, enabled: i32): void {
  if (lexPtr == 0) return;
  changetype<DslLexer>(lexPtr).indentEnabled = enabled != 0 ? 1 : 0;
}

export function dslSetSingleQuoteIdent(lexPtr: usize, enabled: i32): void {
  if (lexPtr == 0) return;
  changetype<DslLexer>(lexPtr).singleQuoteIdent = enabled != 0 ? 1 : 0;
}

export function dslAddLineComment(lexPtr: usize, prefixPtr: usize, prefixLen: i32, col0Only: i32): void {
  if (lexPtr == 0 || prefixPtr == 0 || prefixLen <= 0) return;
  let l: DslLexer = changetype<DslLexer>(lexPtr);
  let rPtr: usize = alloc(sizeof(LineCommentRule));
  let r: LineCommentRule = changetype<LineCommentRule>(rPtr);
  r.ptr = prefixPtr;
  r.len = prefixLen;
  r.col0Only = col0Only != 0 ? 1 : 0;
  r.next = l.firstLineComment;
  l.firstLineComment = rPtr;
}

export function dslAddBlockComment(
  lexPtr: usize,
  openPtr: usize,
  openLen: i32,
  closePtr: usize,
  closeLen: i32
): void {
  if (lexPtr == 0 || openPtr == 0 || openLen <= 0 || closePtr == 0 || closeLen <= 0) return;
  let l: DslLexer = changetype<DslLexer>(lexPtr);
  let rPtr: usize = alloc(sizeof(BlockCommentRule));
  let r: BlockCommentRule = changetype<BlockCommentRule>(rPtr);
  r.openPtr = openPtr;
  r.openLen = openLen;
  r.closePtr = closePtr;
  r.closeLen = closeLen;
  r.next = l.firstBlockComment;
  l.firstBlockComment = rPtr;
}

export function dslAddRegexToken(lexPtr: usize, patPtr: usize, patLen: i32, kind: i32): bool {
  if (lexPtr == 0 || patPtr == 0 || patLen <= 0) return false;
  let dfaPtr: usize = compileRegexToDfa(patPtr, patLen, kind);
  if (dfaPtr == 0) return false;
  let l: DslLexer = changetype<DslLexer>(lexPtr);
  let rPtr: usize = alloc(sizeof(RegexTokRule));
  let r: RegexTokRule = changetype<RegexTokRule>(rPtr);
  r.dfaPtr = dfaPtr;
  r.kind = kind;
  r.next = l.firstRegexTok;
  l.firstRegexTok = rPtr;
  return true;
}

export function dslAddKeywordLang(lexPtr: usize, kwPtr: usize, kwLen: i32, kind: i32, langMask: i32): void {
  if (lexPtr == 0 || kwPtr == 0 || kwLen <= 0) return;
  let l: DslLexer = changetype<DslLexer>(lexPtr);
  let kPtr: usize = alloc(sizeof(KwEntry));
  let k: KwEntry = changetype<KwEntry>(kPtr);
  k.ptr = kwPtr;
  k.len = kwLen;
  k.kind = kind;
  k.langMask = langMask;
  k.next = l.firstKw;
  l.firstKw = kPtr;
}

export function dslAddKeyword(lexPtr: usize, kwPtr: usize, kwLen: i32, kind: i32): void {
  dslAddKeywordLang(lexPtr, kwPtr, kwLen, kind, LANG_ALL);
}

export function dslAddOp(lexPtr: usize, opPtr: usize, opLen: i32, kind: i32): void {
  let l: DslLexer = changetype<DslLexer>(lexPtr);
  let oPtr: usize = alloc(sizeof(KwEntry));
  let o: KwEntry = changetype<KwEntry>(oPtr);
  o.ptr = opPtr;
  o.len = opLen;
  o.kind = kind;
  o.next = l.firstOp;
  l.firstOp = oPtr;
}

@unsafe
function dslPushTok(lexPtr: usize, kind: i32, start: i32, end: i32): void {
  let l: DslLexer = changetype<DslLexer>(lexPtr);
  if (l.tokCount >= l.tokCap) {
    let nc: i32 = l.tokCap * 2;
    let nb: usize = alloc(nc * 12);
    let i: i32 = 0;
    while (i < l.tokCount * 12) {
      store<u8>(nb + (i as usize), load<u8>(l.toksPtr + (i as usize)));
      i += 1;
    }
    l.toksPtr = nb;
    l.tokCap = nc;
  }
  let tp: usize = l.toksPtr + ((l.tokCount * 12) as usize);
  let t: DslTok = changetype<DslTok>(tp);
  t.kind = kind;
  t.start = start;
  t.end = end;
  l.tokCount += 1;
}

function isAlpha(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

function utf8SeqLen(b: i32): i32 {
  if (b < 0x80) return 1;
  if ((b & 0xE0) == 0xC0) return 2;
  if ((b & 0xF0) == 0xE0) return 3;
  if ((b & 0xF8) == 0xF0) return 4;
  return 1;
}

@unsafe
function decodeUtf8At(srcPtr: usize, srcLen: i32, pos: i32, outLenPtr: usize): i32 {
  let b0: i32 = load<u8>(srcPtr + (pos as usize)) as i32;
  if (b0 < 0x80) {
    store<i32>(outLenPtr, 1);
    return b0;
  }
  if ((b0 & 0xE0) == 0xC0 && pos + 1 < srcLen) {
    let b1: i32 = load<u8>(srcPtr + ((pos + 1) as usize)) as i32;
    if ((b1 & 0xC0) == 0x80) {
      let cp: i32 = ((b0 & 0x1F) << 6) | (b1 & 0x3F);
      if (cp >= 0x80) {
        store<i32>(outLenPtr, 2);
        return cp;
      }
    }
  } else if ((b0 & 0xF0) == 0xE0 && pos + 2 < srcLen) {
    let b1: i32 = load<u8>(srcPtr + ((pos + 1) as usize)) as i32;
    let b2: i32 = load<u8>(srcPtr + ((pos + 2) as usize)) as i32;
    if ((b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80) {
      let cp: i32 = ((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F);
      if (cp >= 0x800 && !(cp >= 0xD800 && cp <= 0xDFFF)) {
        store<i32>(outLenPtr, 3);
        return cp;
      }
    }
  } else if ((b0 & 0xF8) == 0xF0 && pos + 3 < srcLen) {
    let b1: i32 = load<u8>(srcPtr + ((pos + 1) as usize)) as i32;
    let b2: i32 = load<u8>(srcPtr + ((pos + 2) as usize)) as i32;
    let b3: i32 = load<u8>(srcPtr + ((pos + 3) as usize)) as i32;
    if ((b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80 && (b3 & 0xC0) == 0x80) {
      let cp: i32 = ((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F);
      if (cp >= 0x10000 && cp <= 0x10FFFF) {
        store<i32>(outLenPtr, 4);
        return cp;
      }
    }
  }
  store<i32>(outLenPtr, 1);
  return -1;
}

function isUnicodeIdentStart(cp: i32): bool {
  if (cp < 0x80) return isAlpha(cp);
  if (cp < 0xC0) return cp == 0xAA || cp == 0xB5 || cp == 0xBA;
  if (cp == 0xD7 || cp == 0xF7) return false;
  if (cp <= 0x05FF) return true; // Latin-Ext, Greek, Cyrillic, Armenian, Hebrew
  if (cp <= 0x08FF) {
    // Arabic, Syriac, Thaana, NKo, Samaritan, Mandaic: exclude punctuation, digits, and combining marks
    if (cp <= 0x061F) return false;
    if (cp >= 0x064B && cp <= 0x066D) return false;
    if (cp == 0x06D4) return false;
    if (cp >= 0x06D6 && cp <= 0x06ED) return false;
    if (cp >= 0x06F0 && cp <= 0x06F9) return false;
    return true;
  }
  if (cp <= 0x1FFF) return true; // Indic, Thai, Tibetan, Georgian, Ethiopic, Greek Ext
  if (cp <= 0x2BFF) return false; // Punctuation, spaces, arrows, math operators, symbols
  if (cp <= 0x2FEF) return true; // Glagolitic, Coptic, Tifinagh, CJK Radicals
  if (cp <= 0x303F) return false; // CJK Symbols and Punctuation (incl. U+3000 space)
  if (cp <= 0xD7AF) return true; // Hiragana, Katakana, Bopomofo, CJK Unified, Yi, Hangul
  if (cp >= 0xF900 && cp <= 0xFAFF) return true; // CJK Compatibility Ideographs
  if (cp >= 0xFB50 && cp <= 0xFDFF) return true; // Arabic Presentation Forms-A
  if (cp >= 0xFE70 && cp <= 0xFEFC) return true; // Arabic Presentation Forms-B
  if (cp >= 0xFF21 && cp <= 0xFF3A) return true; // Fullwidth A-Z
  if (cp >= 0xFF41 && cp <= 0xFF5A) return true; // Fullwidth a-z
  if (cp >= 0xFF66 && cp <= 0xFFDC) return true; // Halfwidth Katakana / Hangul
  if (cp >= 0x10000 && cp <= 0x1EFFF) return true; // Historic scripts, Adlam, Math Alphanum
  return false;
}

function isUnicodeIdentCont(cp: i32): bool {
  if (cp < 0x80) return isAlpha(cp) || isDigit(cp);
  if (isUnicodeIdentStart(cp)) return true;
  if (cp >= 0x0300 && cp <= 0x036F) return true; // Combining Diacritical Marks
  if (cp >= 0x064B && cp <= 0x065F) return true; // Arabic tashkeel / harakat
  if (cp >= 0x0660 && cp <= 0x0669) return true; // Arabic-Indic digits
  if (cp == 0x0670) return true; // Arabic superscript alef
  if (cp >= 0x06D6 && cp <= 0x06ED) return true; // Arabic Quranic/combining marks
  if (cp >= 0x06F0 && cp <= 0x06F9) return true; // Extended Arabic-Indic digits
  if (cp == 0x200C || cp == 0x200D) return true; // ZWNJ / ZWJ
  if (cp >= 0xFF10 && cp <= 0xFF19) return true; // Fullwidth digits
  return false;
}

function isDigit(c: i32): bool {
  return c >= 48 && c <= 57;
}

@unsafe
function digitStepVal(srcPtr: usize, srcLen: i32, pos: i32, outStepPtr: usize): i32 {
  if (pos >= srcLen) return -1;
  let b0: i32 = load<u8>(srcPtr + (pos as usize)) as i32;
  if (b0 >= 48 && b0 <= 57) {
    store<i32>(outStepPtr, 1);
    return b0 - 48;
  }
  if (pos + 1 < srcLen) {
    let b1: i32 = load<u8>(srcPtr + ((pos + 1) as usize)) as i32;
    if (b0 == 0xD9 && b1 >= 0xA0 && b1 <= 0xA9) {
      store<i32>(outStepPtr, 2);
      return b1 - 0xA0;
    }
    if (b0 == 0xDB && b1 >= 0xB0 && b1 <= 0xB9) {
      store<i32>(outStepPtr, 2);
      return b1 - 0xB0;
    }
  }
  return -1;
}

function isHexDigit(c: i32): bool {
  return isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function foldAsciiLower(b: i32): i32 {
  if (b >= 65 && b <= 90) return b + 32;
  return b;
}

@unsafe
function matchSliceAt(srcPtr: usize, srcLen: i32, pos: i32, patPtr: usize, patLen: i32): bool {
  if (pos + patLen > srcLen) return false;
  for (let i: i32 = 0; i < patLen; i++) {
    if (load<u8>(srcPtr + ((pos + i) as usize)) != load<u8>(patPtr + (i as usize))) return false;
  }
  return true;
}

@unsafe
function matchKw(lexPtr: usize, start: i32, end: i32): i32 {
  let l: DslLexer = changetype<DslLexer>(lexPtr);
  let len: i32 = end - start;
  let kPtr: usize = l.firstKw;
  while (kPtr != 0) {
    let k: KwEntry = changetype<KwEntry>(kPtr);
    if ((k.langMask & l.activeLangMask) != 0 && k.len == len) {
      let ok: bool = true;
      let i: i32 = 0;
      while (i < len) {
        let a: i32 = load<u8>(l.srcPtr + ((start + i) as usize)) as i32;
        let b: i32 = load<u8>(k.ptr + (i as usize)) as i32;
        if (l.caseInsensitive != 0) {
          a = foldAsciiLower(a);
          b = foldAsciiLower(b);
        }
        if (a != b) {
          ok = false;
          break;
        }
        i += 1;
      }
      if (ok) return k.kind;
    }
    kPtr = k.next;
  }
  return LEX_IDENT;
}

@unsafe
function matchBestRegex(l: DslLexer, pos: i32, outKindPtr: usize): i32 {
  let bestLen: i32 = 0;
  let bestKind: i32 = 0;
  let cur: usize = l.firstRegexTok;
  while (cur != 0) {
    let r: RegexTokRule = changetype<RegexTokRule>(cur);
    let m: i32 = dfaMatch(r.dfaPtr, l.srcPtr + (pos as usize), 0, l.srcLen - pos);
    if (m > bestLen) {
      bestLen = m;
      bestKind = r.kind;
    }
    cur = r.next;
  }
  store<i32>(outKindPtr, bestKind);
  return bestLen;
}

@unsafe
function dslScanLangDirective(l: DslLexer): void {
  // Scan first 512 bytes for `@lang("es,fr")` or `// @lang: es,fr` to activate scoped lexicons
  let limit: i32 = l.srcLen < 512 ? l.srcLen : 512;
  let i: i32 = 0;
  while (i + 6 < limit) {
    if (
      (load<u8>(l.srcPtr + (i as usize)) as i32) == 64 &&
      (load<u8>(l.srcPtr + ((i + 1) as usize)) as i32) == 108 &&
      (load<u8>(l.srcPtr + ((i + 2) as usize)) as i32) == 97 &&
      (load<u8>(l.srcPtr + ((i + 3) as usize)) as i32) == 110 &&
      (load<u8>(l.srcPtr + ((i + 4) as usize)) as i32) == 103
    ) {
      let j: i32 = i + 5;
      while (j < limit) {
        let ch: i32 = load<u8>(l.srcPtr + (j as usize)) as i32;
        if (ch == 10 || ch == 41) break;
        if (ch >= 97 && ch <= 122) {
          let ts: i32 = j;
          while (j < limit && (load<u8>(l.srcPtr + (j as usize)) as i32) >= 97 && (load<u8>(l.srcPtr + (j as usize)) as i32) <= 122) j += 1;
          l.activeLangMask = l.activeLangMask | dslLangTagToMask(l.srcPtr + (ts as usize), j - ts);
        } else {
          j += 1;
        }
      }
      return;
    }
    i += 1;
  }
}

@unsafe
export function dslTokenize(lexPtr: usize): i32 {
  let l: DslLexer = changetype<DslLexer>(lexPtr);
  dslScanLangDirective(l);
  let indStack: ptr<i32> = 0 as ptr<i32>;
  let indDepth: i32 = 1;
  if (l.indentEnabled != 0) {
    indStack = alloc(128 * 4) as ptr<i32>;
    indStack[0] = 0;
  }
  let rxKindBox: usize = alloc(4);
  let cpLenBox: usize = alloc(4);
  let atLineStart: bool = true;
  let i: i32 = 0;

  while (i < l.srcLen) {
    if (l.indentEnabled != 0 && atLineStart) {
      let lineStart: i32 = i;
      let col: i32 = 0;
      while (i < l.srcLen) {
        let wc: i32 = load<u8>(l.srcPtr + (i as usize)) as i32;
        if (wc == 32) { col += 1; i += 1; }
        else if (wc == 9) { col += 4; i += 1; }
        else break;
      }
      if (i >= l.srcLen) break;
      let nc: i32 = load<u8>(l.srcPtr + (i as usize)) as i32;
      if (nc == 13) { i += 1; if (i < l.srcLen && (load<u8>(l.srcPtr + (i as usize)) as i32) == 10) i += 1; continue; }
      if (nc == 10) { i += 1; continue; }

      // Check if line starts cleanly with a comment before emitting indent changes
      let isCommentLine: bool = false;
      if (l.defaultComments != 0 && nc == 47 && i + 1 < l.srcLen) {
        let nc2: i32 = load<u8>(l.srcPtr + ((i + 1) as usize)) as i32;
        if (nc2 == 47 || nc2 == 42) isCommentLine = true;
      }
      if (!isCommentLine) {
        let lcr: usize = l.firstLineComment;
        while (lcr != 0) {
          let lc: LineCommentRule = changetype<LineCommentRule>(lcr);
          if ((lc.col0Only == 0 || i == lineStart) && matchSliceAt(l.srcPtr, l.srcLen, i, lc.ptr, lc.len)) {
            isCommentLine = true;
            break;
          }
          lcr = lc.next;
        }
      }
      if (!isCommentLine) {
        let topCol: i32 = indStack[indDepth - 1];
        if (col > topCol && indDepth < 128) {
          indStack[indDepth] = col;
          indDepth += 1;
          dslPushTok(lexPtr, SCAN_INDENT, lineStart, i);
        } else {
          while (indDepth > 1 && col < indStack[indDepth - 1]) {
            indDepth -= 1;
            dslPushTok(lexPtr, SCAN_DEDENT, lineStart, lineStart);
          }
        }
        atLineStart = false;
      }
    }

    let c: i32 = load<u8>(l.srcPtr + (i as usize)) as i32;
    if (c == 10 || c == 13) {
      if (l.indentEnabled != 0 && !atLineStart) {
        dslPushTok(lexPtr, SCAN_NEWLINE, i, i + 1);
      }
      if (c == 13 && i + 1 < l.srcLen && (load<u8>(l.srcPtr + ((i + 1) as usize)) as i32) == 10) i += 2;
      else i += 1;
      atLineStart = true;
      continue;
    }
    if (c == 32 || c == 9) {
      i += 1;
      continue;
    }

    // Registered custom line comments
    let skippedComment: bool = false;
    let lcrPtr: usize = l.firstLineComment;
    while (lcrPtr != 0) {
      let lc: LineCommentRule = changetype<LineCommentRule>(lcrPtr);
      if ((lc.col0Only == 0 || atLineStart) && matchSliceAt(l.srcPtr, l.srcLen, i, lc.ptr, lc.len)) {
        i += lc.len;
        while (i < l.srcLen && (load<u8>(l.srcPtr + (i as usize)) as i32) != 10) i += 1;
        skippedComment = true;
        break;
      }
      lcrPtr = lc.next;
    }
    if (skippedComment) continue;

    // Registered custom block comments
    let bcrPtr: usize = l.firstBlockComment;
    while (bcrPtr != 0) {
      let bc: BlockCommentRule = changetype<BlockCommentRule>(bcrPtr);
      if (matchSliceAt(l.srcPtr, l.srcLen, i, bc.openPtr, bc.openLen)) {
        i += bc.openLen;
        while (i < l.srcLen) {
          if (matchSliceAt(l.srcPtr, l.srcLen, i, bc.closePtr, bc.closeLen)) {
            i += bc.closeLen;
            break;
          }
          i += 1;
        }
        skippedComment = true;
        break;
      }
      bcrPtr = bc.next;
    }
    if (skippedComment) continue;

    // Built-in // and /* */ comments when defaultComments is enabled
    if (l.defaultComments != 0) {
      if (c == 47 && i + 1 < l.srcLen && (load<u8>(l.srcPtr + ((i + 1) as usize)) as i32) == 47) {
        i += 2;
        while (i < l.srcLen && (load<u8>(l.srcPtr + (i as usize)) as i32) != 10) i += 1;
        continue;
      }
      if (c == 47 && i + 1 < l.srcLen && (load<u8>(l.srcPtr + ((i + 1) as usize)) as i32) == 42) {
        i += 2;
        while (i + 1 < l.srcLen) {
          if ((load<u8>(l.srcPtr + (i as usize)) as i32) == 42 && (load<u8>(l.srcPtr + ((i + 1) as usize)) as i32) == 47) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
    }

    atLineStart = false;
    let rxLen: i32 = 0;
    let rxKind: i32 = 0;
    if (l.firstRegexTok != 0) {
      rxLen = matchBestRegex(l, i, rxKindBox);
      rxKind = load<i32>(rxKindBox);
    }

    let firstStep: i32 = 1;
    let isIdentStart: bool = false;
    if (c < 0x80) {
      isIdentStart = isAlpha(c);
    } else {
      let cp: i32 = decodeUtf8At(l.srcPtr, l.srcLen, i, cpLenBox);
      firstStep = load<i32>(cpLenBox);
      if (cp >= 0) isIdentStart = isUnicodeIdentStart(cp);
    }

    if (isIdentStart) {
      let start: i32 = i;
      let j: i32 = i + firstStep;
      while (j < l.srcLen) {
        let ch: i32 = load<u8>(l.srcPtr + (j as usize)) as i32;
        if (ch < 0x80) {
          if (!isAlpha(ch) && !isDigit(ch)) break;
          j += 1;
        } else {
          let cp2: i32 = decodeUtf8At(l.srcPtr, l.srcLen, j, cpLenBox);
          if (cp2 < 0 || !isUnicodeIdentCont(cp2)) break;
          j += load<i32>(cpLenBox);
        }
      }
      let identLen: i32 = j - start;
      if (rxLen > identLen) {
        dslPushTok(lexPtr, rxKind, start, start + rxLen);
        i = start + rxLen;
        continue;
      }
      let kwKind: i32 = matchKw(lexPtr, start, j);
      if (kwKind == LEX_IDENT && rxLen == identLen && rxLen > 0) {
        dslPushTok(lexPtr, rxKind, start, start + rxLen);
        i = start + rxLen;
        continue;
      }
      i = j;
      dslPushTok(lexPtr, kwKind, start, i);
      continue;
    }
    if (c == 46 && i + 1 < l.srcLen && isDigit(load<u8>(l.srcPtr + ((i + 1) as usize)) as i32)) {
      let prevKind: i32 = l.tokCount > 0 ? changetype<DslTok>(l.toksPtr + (((l.tokCount - 1) * 12) as usize)).kind : -1;
      if (prevKind != LEX_IDENT && prevKind != LEX_INT && prevKind != LEX_FLOAT && prevKind != 1041 && prevKind != 1093) {
        let start: i32 = i;
        let j: i32 = i + 2;
        while (j < l.srcLen && digitStepVal(l.srcPtr, l.srcLen, j, cpLenBox) >= 0) j += load<i32>(cpLenBox);
        if (j < l.srcLen && ((load<u8>(l.srcPtr + (j as usize)) as i32) == 101 || (load<u8>(l.srcPtr + (j as usize)) as i32) == 69)) {
          j += 1;
          if (j < l.srcLen && ((load<u8>(l.srcPtr + (j as usize)) as i32) == 45 || (load<u8>(l.srcPtr + (j as usize)) as i32) == 43)) j += 1;
          while (j < l.srcLen && digitStepVal(l.srcPtr, l.srcLen, j, cpLenBox) >= 0) j += load<i32>(cpLenBox);
        }
        if (rxLen > j - start) {
          dslPushTok(lexPtr, rxKind, start, start + rxLen);
          i = start + rxLen;
        } else {
          i = j;
          dslPushTok(lexPtr, LEX_FLOAT, start, i);
        }
        continue;
      }
    }
    let firstDigStep: i32 = 1;
    let isNumStart: bool = isDigit(c);
    if (!isNumStart && c >= 0x80) {
      if (digitStepVal(l.srcPtr, l.srcLen, i, cpLenBox) >= 0) {
        isNumStart = true;
        firstDigStep = load<i32>(cpLenBox);
      }
    }
    if (isNumStart) {
      let start: i32 = i;
      let j: i32 = i;
      let isFlt: bool = false;
      if (c == 48 && j + 1 < l.srcLen && ((load<u8>(l.srcPtr + ((j + 1) as usize)) as i32) == 120 || (load<u8>(l.srcPtr + ((j + 1) as usize)) as i32) == 88)) {
        j += 2;
        while (j < l.srcLen && isHexDigit(load<u8>(l.srcPtr + (j as usize)) as i32)) j += 1;
        if (rxLen > j - start) {
          dslPushTok(lexPtr, rxKind, start, start + rxLen);
          i = start + rxLen;
        } else {
          i = j;
          dslPushTok(lexPtr, LEX_INT, start, i);
        }
        continue;
      }
      j += firstDigStep;
      while (j < l.srcLen && digitStepVal(l.srcPtr, l.srcLen, j, cpLenBox) >= 0) j += load<i32>(cpLenBox);
      if (
        j + 1 < l.srcLen &&
        (load<u8>(l.srcPtr + (j as usize)) as i32) == 46 &&
        digitStepVal(l.srcPtr, l.srcLen, j + 1, cpLenBox) >= 0
      ) {
        isFlt = true;
        j += 1;
        while (j < l.srcLen && digitStepVal(l.srcPtr, l.srcLen, j, cpLenBox) >= 0) j += load<i32>(cpLenBox);
      }
      if (j < l.srcLen && ((load<u8>(l.srcPtr + (j as usize)) as i32) == 101 || (load<u8>(l.srcPtr + (j as usize)) as i32) == 69)) {
        isFlt = true;
        j += 1;
        if (j < l.srcLen && ((load<u8>(l.srcPtr + (j as usize)) as i32) == 45 || (load<u8>(l.srcPtr + (j as usize)) as i32) == 43)) j += 1;
        while (j < l.srcLen && digitStepVal(l.srcPtr, l.srcLen, j, cpLenBox) >= 0) j += load<i32>(cpLenBox);
      }
      if (rxLen > j - start) {
        dslPushTok(lexPtr, rxKind, start, start + rxLen);
        i = start + rxLen;
      } else {
        i = j;
        dslPushTok(lexPtr, isFlt ? LEX_FLOAT : LEX_INT, start, i);
      }
      continue;
    }
    if (rxLen > 0) {
      let bestOpLen: i32 = 0;
      let opCheck: usize = l.firstOp;
      while (opCheck != 0) {
        let opc: KwEntry = changetype<KwEntry>(opCheck);
        if (opc.len > bestOpLen && matchSliceAt(l.srcPtr, l.srcLen, i, opc.ptr, opc.len)) {
          bestOpLen = opc.len;
        }
        opCheck = opc.next;
      }
      if (rxLen >= bestOpLen && c != 34) {
        dslPushTok(lexPtr, rxKind, i, i + rxLen);
        i += rxLen;
        continue;
      }
    }
    if (c == 34) {
      let start: i32 = i;
      i += 1;
      while (i < l.srcLen && (load<u8>(l.srcPtr + (i as usize)) as i32) != 34) {
        if ((load<u8>(l.srcPtr + (i as usize)) as i32) == 92 && i + 1 < l.srcLen) i += 2;
        else i += 1;
      }
      if (i < l.srcLen) i += 1;
      dslPushTok(lexPtr, LEX_STR, start, i);
      continue;
    }
    if (l.singleQuoteIdent != 0 && c == 39) {
      let start: i32 = i;
      i += 1;
      while (i < l.srcLen && (load<u8>(l.srcPtr + (i as usize)) as i32) != 39) {
        if ((load<u8>(l.srcPtr + (i as usize)) as i32) == 92 && i + 1 < l.srcLen) i += 2;
        else i += 1;
      }
      if (i < l.srcLen) i += 1;
      dslPushTok(lexPtr, LEX_IDENT, start, i);
      continue;
    }
    // Check registered multi-char operators (longest match)
    let bestLen: i32 = 0;
    let bestKind: i32 = 0;
    let opPtr: usize = l.firstOp;
    while (opPtr != 0) {
      let op: KwEntry = changetype<KwEntry>(opPtr);
      if (op.len > bestLen && i + op.len <= l.srcLen) {
        let ok: bool = true;
        let k: i32 = 0;
        while (k < op.len) {
          if (load<u8>(l.srcPtr + ((i + k) as usize)) != load<u8>(op.ptr + (k as usize))) {
            ok = false;
            break;
          }
          k += 1;
        }
        if (ok) {
          bestLen = op.len;
          bestKind = op.kind;
        }
      }
      opPtr = op.next;
    }
    if (bestLen > 0) {
      dslPushTok(lexPtr, bestKind, i, i + bestLen);
      i += bestLen;
      continue;
    }
    // Single-char / single-codepoint punctuation encoded as 1000 + first byte
    let step: i32 = c < 0x80 ? 1 : utf8SeqLen(c);
    if (i + step > l.srcLen) step = l.srcLen - i;
    dslPushTok(lexPtr, 1000 + c, i, i + step);
    i += step;
  }
  if (l.indentEnabled != 0) {
    while (indDepth > 1) {
      indDepth -= 1;
      dslPushTok(lexPtr, SCAN_DEDENT, l.srcLen, l.srcLen);
    }
  }
  dslPushTok(lexPtr, LEX_EOF, l.srcLen, l.srcLen);
  return l.tokCount;
}

@unsafe
export function dslLookupKwForLang(lexPtr: usize, kind: i32, langMask: i32, outLenPtr: usize): usize {
  if (lexPtr == 0) return 0;
  let l: DslLexer = changetype<DslLexer>(lexPtr);
  let kPtr: usize = l.firstKw;
  while (kPtr != 0) {
    let k: KwEntry = changetype<KwEntry>(kPtr);
    if (k.kind == kind && (k.langMask & langMask) != 0) {
      store<i32>(outLenPtr, k.len);
      return k.ptr;
    }
    kPtr = k.next;
  }
  return 0;
}

@unsafe
export function dslTokAt(lexPtr: usize, idx: i32): usize {
  let l: DslLexer = changetype<DslLexer>(lexPtr);
  let clamped: i32 = idx < l.tokCount ? idx : l.tokCount - 1;
  return l.toksPtr + ((clamped * 12) as usize);
}
