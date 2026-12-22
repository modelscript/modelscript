// SPDX-License-Identifier: AGPL-3.0-or-later
// Cross-language habit detectors (TS/Rust/Python -> ModelScript) with structured fix-it descriptors.
// Kept dependency-free of `parse/` and `ir/` so both `parse/recovery.ms` and `check/exprs.ms` can import it cleanly.
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { printError } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { DIAG_FORMAT_TEXT, diagGetFormat } from "../diag";

export const HABIT_CODE_TERNARY_PARSE: u8* = "MSP0101" as u8*;
export const HABIT_CODE_TERNARY_CHECK: u8* = "MSE0101" as u8*;
export const HABIT_CODE_STRICT_EQ: u8* = "MSP0102" as u8*;
export const HABIT_CODE_FOREIGN_FN: u8* = "MSP0103" as u8*;
export const HABIT_CODE_CONSOLE_LOG: u8* = "MSE0102" as u8*;
export const HABIT_CODE_MISSING_IMPORT: u8* = "MSE0103" as u8*;
export const HABIT_CODE_UNHANDLED_THROWS: u8* = "MSE0104" as u8*;
export const HABIT_CODE_NULLABLE_OP: u8* = "MSE0105" as u8*;
export const HABIT_CODE_UNSAFE_OP: u8* = "MSE0106" as u8*;

export class HabitSuggestion {
  public code: String;
  public message: String;
  public help: String;
  public replaceStartCol: i32;
  public replaceEndCol: i32;
  public replacementText: String;

  constructor(
    code: String,
    message: String,
    help: String,
    replaceStartCol: i32,
    replaceEndCol: i32,
    replacementText: String
  ) {
    this.code = code;
    this.message = message;
    this.help = help;
    this.replaceStartCol = replaceStartCol;
    this.replaceEndCol = replaceEndCol;
    this.replacementText = replacementText;
  }
}

class HabitSpanRecord {
  public errStart: i32;
  public errEnd: i32;
  public suggestion: HabitSuggestion;
  public next: HabitSpanRecord?;

  constructor(errStart: i32, errEnd: i32, suggestion: HabitSuggestion) {
    this.errStart = errStart;
    this.errEnd = errEnd;
    this.suggestion = suggestion;
    this.next = null;
  }
}

let gHabitRecordsHead: HabitSpanRecord? = null;
let gHabitRecordsCount: i32 = 0;

export function habitClearRecords(): void {
  gHabitRecordsHead = null;
  gHabitRecordsCount = 0;
}

export function habitRecordAtSpan(errStart: i32, errEnd: i32, suggestion: HabitSuggestion): void {
  let cur = gHabitRecordsHead;
  while (cur != null) {
    if (cur.errStart == errStart && cur.errEnd == errEnd) {
      cur.suggestion = suggestion;
      return;
    }
    cur = cur.next;
  }
  if (gHabitRecordsCount >= 256) return;
  let rec = new HabitSpanRecord(errStart, errEnd, suggestion);
  rec.next = gHabitRecordsHead;
  gHabitRecordsHead = rec;
  gHabitRecordsCount += 1;
}

export function habitFindBySpan(errStart: i32, errEnd: i32): HabitSuggestion? {
  let cur = gHabitRecordsHead;
  while (cur != null) {
    if (cur.errStart == errStart && cur.errEnd == errEnd) return cur.suggestion;
    cur = cur.next;
  }
  // Fallback: match overlapping span when recovery widened or shifted by a token.
  cur = gHabitRecordsHead;
  while (cur != null) {
    if (errStart >= cur.errStart && errStart <= cur.errEnd) return cur.suggestion;
    cur = cur.next;
  }
  return null;
}

export function habitRecordCount(): i32 {
  return gHabitRecordsCount;
}

export function emitHabitHelp(s: HabitSuggestion): void {
  if (diagGetFormat() != DIAG_FORMAT_TEXT) return;
  let b = new ByteBuffer(128);
  b.writeString("  help [" as u8*);
  b.writeView(s.code);
  b.writeString("]: " as u8*);
  b.writeView(s.help);
  b.writeByte(10); // '\n'
  if (s.replacementText.isValid() && s.replacementText.len > 0) {
    b.writeString("  fix: " as u8*);
    b.writeView(s.replacementText);
    b.writeByte(10); // '\n'
  }
  let out = b.toView();
  printError(out.data as usize, out.len);
}

@inline
function hdIsSpace(ch: i32): bool {
  return ch == 32 || ch == 9;
}

@inline
function hdIsIdentStart(ch: i32): bool {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch == 95;
}

@inline
function hdIsIdentChar(ch: i32): bool {
  return hdIsIdentStart(ch) || (ch >= 48 && ch <= 57);
}

@inline
function hdByteAt(src: String, idx: i32): i32 {
  unsafe { return src.data[idx as isize] as i32; }
}

function hdLineStart(src: String, offset: i32): i32 {
  let i = offset;
  let n = src.len as i32;
  if (i < 0) i = 0;
  if (i > n) i = n;
  while (i > 0 && hdByteAt(src, i - 1) != 10) {
    i -= 1;
  }
  return i;
}

function hdLineEnd(src: String, offset: i32): i32 {
  let i = offset;
  let n = src.len as i32;
  if (i < 0) i = 0;
  if (i > n) i = n;
  while (i < n && hdByteAt(src, i) != 10 && hdByteAt(src, i) != 13) {
    i += 1;
  }
  return i;
}

function hdTrimLeft(src: String, start: i32, end: i32): i32 {
  let i = start;
  while (i < end && hdIsSpace(hdByteAt(src, i))) i += 1;
  return i;
}

function hdTrimRight(src: String, start: i32, end: i32): i32 {
  let i = end;
  while (i > start && hdIsSpace(hdByteAt(src, i - 1))) i -= 1;
  return i;
}

function hdSliceEq(src: String, start: i32, len: i32, lit: u8*, litLen: i32): bool {
  if (len != litLen || start < 0 || start + len > (src.len as i32)) return false;
  return bytesSliceEqual((src.data as usize) + (start as usize), len, lit as usize, litLen);
}

// Checks whether byte `target` on line `[lineStart, lineEnd)` lies inside a string literal
// or comment (`//` or single-line `/* ... */`).
function hdIsInStringOrComment(src: String, lineStart: i32, lineEnd: i32, target: i32): bool {
  let i = lineStart;
  let inQuote: i32 = 0;
  let inBlockComment = false;
  while (i < lineEnd && i <= target) {
    let ch = hdByteAt(src, i);
    let next = hdByteAt(src, i + 1) if (i + 1 < lineEnd) else 0;
    if (inBlockComment) {
      if (i == target) return true;
      if (ch == 42 && next == 47) { // "*/"
        if (i + 1 == target) return true;
        inBlockComment = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (inQuote != 0) {
      if (i == target) return true;
      if (ch == 92 && i + 1 < lineEnd) { // '\\'
        if (i + 1 == target) return true;
        i += 2;
        continue;
      }
      if (ch == inQuote) {
        inQuote = 0;
      }
      i += 1;
      continue;
    }
    if (ch == 47 && next == 47) return true; // "//"
    if (ch == 47 && next == 42) { // "/*"
      if (i == target) return true;
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch == 34 || ch == 39 || ch == 96) { // '"', '\'', '`'
      if (i == target) return true;
      inQuote = ch;
      i += 1;
      continue;
    }
    i += 1;
  }
  return false;
}

function hdIsDeclModifier(src: String, start: i32, len: i32): bool {
  if (hdSliceEq(src, start, len, "export" as u8*, 6)) return true;
  if (hdSliceEq(src, start, len, "public" as u8*, 6)) return true;
  if (hdSliceEq(src, start, len, "private" as u8*, 7)) return true;
  if (hdSliceEq(src, start, len, "protected" as u8*, 9)) return true;
  if (hdSliceEq(src, start, len, "async" as u8*, 5)) return true;
  if (hdSliceEq(src, start, len, "unsafe" as u8*, 6)) return true;
  if (hdSliceEq(src, start, len, "static" as u8*, 6)) return true;
  if (hdSliceEq(src, start, len, "inline" as u8*, 6)) return true;
  if (hdSliceEq(src, start, len, "extern" as u8*, 6)) return true;
  if (hdSliceEq(src, start, len, "declare" as u8*, 7)) return true;
  if (hdSliceEq(src, start, len, "override" as u8*, 8)) return true;
  return false;
}

function hdIsExprLeadingKeyword(src: String, start: i32, len: i32): bool {
  if (hdSliceEq(src, start, len, "return" as u8*, 6)) return true;
  if (hdSliceEq(src, start, len, "let" as u8*, 3)) return true;
  if (hdSliceEq(src, start, len, "const" as u8*, 5)) return true;
  if (hdSliceEq(src, start, len, "var" as u8*, 3)) return true;
  if (hdSliceEq(src, start, len, "if" as u8*, 2)) return true;
  if (hdSliceEq(src, start, len, "else" as u8*, 4)) return true;
  if (hdSliceEq(src, start, len, "while" as u8*, 5)) return true;
  if (hdSliceEq(src, start, len, "throw" as u8*, 5)) return true;
  if (hdSliceEq(src, start, len, "case" as u8*, 4)) return true;
  if (hdSliceEq(src, start, len, "in" as u8*, 2)) return true;
  return false;
}

// ============================================================================
// 1. Strict equality detector: `===` / `!==` -> `==` / `!=` (MSP0102)
// ============================================================================
function hdCheckStrictEqAtStart(src: String, lineStart: i32, lineEnd: i32, start: i32): HabitSuggestion? {
  if (start < lineStart || start + 3 > lineEnd) return null;
  if (hdIsInStringOrComment(src, lineStart, lineEnd, start)) return null;
  let b0 = hdByteAt(src, start);
  let b1 = hdByteAt(src, start + 1);
  let b2 = hdByteAt(src, start + 2);
  let after = hdByteAt(src, start + 3) if (start + 3 < lineEnd) else 0;
  let before = hdByteAt(src, start - 1) if (start > lineStart) else 0;
  // Avoid matching inside `====` or `!==!` or `!===`
  if (after == 61) return null; // '='
  if (b0 == 61 && b1 == 61 && b2 == 61) { // "==="
    if (before == 61 || before == 33 || before == 60 || before == 62) return null;
    let col = (start - lineStart) + 1;
    return new HabitSuggestion(
      String.fromCString(HABIT_CODE_STRICT_EQ as usize),
      String.fromCString("strict equality '===' is not used in ModelScript" as usize),
      String.fromCString("use '==' instead (ModelScript uses value equality for 'String' and 'struct's)" as usize),
      col,
      col + 3,
      String.fromCString("==" as usize)
    );
  }
  if (b0 == 33 && b1 == 61 && b2 == 61) { // "!=="
    let col = (start - lineStart) + 1;
    return new HabitSuggestion(
      String.fromCString(HABIT_CODE_STRICT_EQ as usize),
      String.fromCString("strict inequality '!==' is not used in ModelScript" as usize),
      String.fromCString("use '!=' instead (ModelScript uses value equality for 'String' and 'struct's)" as usize),
      col,
      col + 3,
      String.fromCString("!=" as usize)
    );
  }
  return null;
}

export function detectStrictEqualityHabitAt(src: String, tokStart: i32, tokEnd: i32): HabitSuggestion? {
  if (!src.isValid() || src.len <= 0) return null;
  let n = src.len as i32;
  let pos = tokStart;
  if (pos < 0) pos = 0;
  if (pos >= n) pos = n - 1;
  let ls = hdLineStart(src, pos);
  let le = hdLineEnd(src, pos);
  // Check starting directly at tokStart, or 1-2 bytes earlier (lexer emits `==`/`!=` then `=`).
  let s0 = hdCheckStrictEqAtStart(src, ls, le, pos);
  if (s0 != null) return s0;
  let s1 = hdCheckStrictEqAtStart(src, ls, le, pos - 1);
  if (s1 != null) return s1;
  let s2 = hdCheckStrictEqAtStart(src, ls, le, pos - 2);
  if (s2 != null) return s2;
  // Also tolerate recovery pointing at the token right after `===`/`!==` when tokEnd > pos.
  if (tokEnd > pos && tokEnd <= le) {
    let s3 = hdCheckStrictEqAtStart(src, ls, le, tokEnd - 3);
    if (s3 != null) return s3;
  }
  return null;
}

// ============================================================================
// 2. Foreign function keyword detector: `fn foo` / `def foo` -> `function foo` (MSP0103)
// ============================================================================
function hdCheckForeignFnAtWord(src: String, lineStart: i32, lineEnd: i32, wStart: i32, wEnd: i32): HabitSuggestion? {
  let wLen = wEnd - wStart;
  let isFn = hdSliceEq(src, wStart, wLen, "fn" as u8*, 2);
  let isDef = hdSliceEq(src, wStart, wLen, "def" as u8*, 3);
  if (!isFn && !isDef) return null;
  if (hdIsInStringOrComment(src, lineStart, lineEnd, wStart)) return null;
  // Ensure `fn`/`def` is a standalone word.
  if (wStart > lineStart && hdIsIdentChar(hdByteAt(src, wStart - 1))) return null;
  if (wEnd < lineEnd && hdIsIdentChar(hdByteAt(src, wEnd))) return null;
  // Must be followed by whitespace and a function name identifier.
  let afterWs = hdTrimLeft(src, wEnd, lineEnd);
  if (afterWs <= wEnd || afterWs >= lineEnd) return null;
  if (!hdIsIdentStart(hdByteAt(src, afterWs))) return null;
  // Preceded on the same line only by whitespace or declaration modifiers (`export`, `async`, etc.).
  let cur = wStart;
  while (true) {
    cur = hdTrimRight(src, lineStart, cur);
    if (cur <= lineStart) break;
    // Scan the preceding word backwards.
    let pEnd = cur;
    let pStart = cur;
    while (pStart > lineStart && hdIsIdentChar(hdByteAt(src, pStart - 1))) {
      pStart -= 1;
    }
    if (pStart == pEnd) return null; // punctuation like '.', ':', '=', '(', 'let', etc.
    if (!hdIsDeclModifier(src, pStart, pEnd - pStart)) return null;
    cur = pStart;
  }
  let col = (wStart - lineStart) + 1;
  let msg: String = "use 'function' instead of 'fn' in ModelScript";
  if (!isFn) msg = "use 'function' instead of 'def' in ModelScript";
  let kwText: String = "fn";
  if (!isFn) kwText = "def";
  let helpBuf = new ByteBuffer(80);
  helpBuf.writeString("replace '" as u8*);
  helpBuf.writeView(kwText);
  helpBuf.writeString("' with 'function'" as u8*);
  return new HabitSuggestion(
    String.fromCString(HABIT_CODE_FOREIGN_FN as usize),
    msg,
    helpBuf.toView(),
    col,
    col + wLen,
    String.fromCString("function" as usize)
  );
}

export function detectForeignFnKeywordHabitAt(src: String, tokStart: i32, tokEnd: i32): HabitSuggestion? {
  if (!src.isValid() || src.len <= 0) return null;
  let n = src.len as i32;
  let pos = tokStart;
  if (pos < 0) pos = 0;
  if (pos >= n) pos = n - 1;
  let ls = hdLineStart(src, pos);
  let le = hdLineEnd(src, pos);
  // Check the word directly at tokStart.
  let wEnd = tokEnd if (tokEnd > pos && tokEnd <= le) else pos;
  if (wEnd == pos) {
    while (wEnd < le && hdIsIdentChar(hdByteAt(src, wEnd))) wEnd += 1;
  }
  let direct = hdCheckForeignFnAtWord(src, ls, le, pos, wEnd);
  if (direct != null) return direct;
  // Also check the immediately preceding identifier (in case GLR failed on the function name `foo`).
  let pEnd = hdTrimRight(src, ls, pos);
  let pStart = pEnd;
  while (pStart > ls && hdIsIdentChar(hdByteAt(src, pStart - 1))) pStart -= 1;
  if (pEnd > pStart) {
    return hdCheckForeignFnAtWord(src, ls, le, pStart, pEnd);
  }
  return null;
}

// ============================================================================
// 3. Ternary conditional detector: `cond ? a : b` -> `a if cond else b` (MSP0101 / MSE0101)
// ============================================================================
function hdFindCondStart(src: String, lineStart: i32, qPos: i32): i32 {
  let i = qPos - 1;
  let pDepth = 0;
  let bDepth = 0;
  let cDepth = 0;
  while (i >= lineStart) {
    let ch = hdByteAt(src, i);
    if (ch == 41) { pDepth += 1; i -= 1; continue; } // ')'
    if (ch == 93) { bDepth += 1; i -= 1; continue; } // ']'
    if (ch == 125) { cDepth += 1; i -= 1; continue; } // '}'
    if (ch == 40) { // '('
      if (pDepth == 0) return i + 1;
      pDepth -= 1;
      i -= 1;
      continue;
    }
    if (ch == 91) { // '['
      if (bDepth == 0) return i + 1;
      bDepth -= 1;
      i -= 1;
      continue;
    }
    if (ch == 123) { // '{'
      if (cDepth == 0) return i + 1;
      cDepth -= 1;
      i -= 1;
      continue;
    }
    if (pDepth == 0 && bDepth == 0 && cDepth == 0) {
      if (ch == 59 || ch == 44 || ch == 58) return i + 1; // ';', ',', ':'
      if (ch == 61) { // '='
        let prev = hdByteAt(src, i - 1) if i > lineStart else 0;
        let next = hdByteAt(src, i + 1) if i + 1 < qPos else 0;
        if (next == 61) { i -= 1; continue; } // part of ==
        if (prev == 61 || prev == 33 || prev == 60 || prev == 62) { // ==, !=, <=, >=
          i -= 2;
          continue;
        }
        // Single `=`, compound assignment `+=`, or `=>` arrow.
        return i + 1;
      }
      if (ch == 62 && i > lineStart && hdByteAt(src, i - 1) == 61) { // "=>"
        return i + 1;
      }
      if (hdIsIdentChar(ch)) {
        let wEnd = i + 1;
        let wStart = i;
        while (wStart > lineStart && hdIsIdentChar(hdByteAt(src, wStart - 1))) wStart -= 1;
        if (hdIsExprLeadingKeyword(src, wStart, wEnd - wStart)) {
          return wEnd;
        }
        i = wStart - 1;
        continue;
      }
    }
    i -= 1;
  }
  return lineStart;
}

function hdMatchTernaryAtQ(src: String, lineStart: i32, lineEnd: i32, qPos: i32, code: u8*): HabitSuggestion? {
  if (qPos < lineStart || qPos >= lineEnd) return null;
  if (hdByteAt(src, qPos) != 63) return null; // '?'
  if (hdIsInStringOrComment(src, lineStart, lineEnd, qPos)) return null;
  // Reject `?.`, `??`, `??=`, and `as?`.
  let nextCh = hdByteAt(src, qPos + 1) if (qPos + 1 < lineEnd) else 0;
  let prevCh = hdByteAt(src, qPos - 1) if (qPos > lineStart) else 0;
  if (nextCh == 46 || nextCh == 63 || prevCh == 63) return null;
  if (qPos >= lineStart + 2 && hdSliceEq(src, qPos - 2, 2, "as" as u8*, 2)) {
    if (qPos == lineStart + 2 || !hdIsIdentChar(hdByteAt(src, qPos - 3))) return null;
  }
  // Scan forward from `?` for matching `:` at depth 0 (outside strings/comments).
  let i = qPos + 1;
  let pDepth = 0;
  let bDepth = 0;
  let cDepth = 0;
  let inQuote = 0;
  let colonPos = -1;
  while (i < lineEnd) {
    let ch = hdByteAt(src, i);
    if (inQuote != 0) {
      if (ch == 92 && i + 1 < lineEnd) { i += 2; continue; }
      if (ch == inQuote) inQuote = 0;
      i += 1;
      continue;
    }
    if (ch == 34 || ch == 39 || ch == 96) { inQuote = ch; i += 1; continue; }
    if (ch == 47 && i + 1 < lineEnd && hdByteAt(src, i + 1) == 47) break; // "//"
    if (ch == 40) { pDepth += 1; i += 1; continue; }
    if (ch == 91) { bDepth += 1; i += 1; continue; }
    if (ch == 123) { cDepth += 1; i += 1; continue; }
    if (ch == 41) {
      if (pDepth == 0) break;
      pDepth -= 1;
      i += 1;
      continue;
    }
    if (ch == 93) {
      if (bDepth == 0) break;
      bDepth -= 1;
      i += 1;
      continue;
    }
    if (ch == 125) {
      if (cDepth == 0) break;
      cDepth -= 1;
      i += 1;
      continue;
    }
    if (pDepth == 0 && bDepth == 0 && cDepth == 0) {
      if (ch == 59 || ch == 44) break; // ';' or ',' before ':' -> nullable type, not ternary
      if (ch == 61) { // assignment '=' between '?' and ':' -> nullable type annotation (e.g. `x: T? = ...`)
        let p = hdByteAt(src, i - 1) if i > lineStart else 0;
        let nx = hdByteAt(src, i + 1) if i + 1 < lineEnd else 0;
        if (p != 61 && p != 33 && p != 60 && p != 62 && nx != 61) break;
      }
      if (ch == 58) { // ':'
        colonPos = i;
        break;
      }
    }
    i += 1;
  }
  if (colonPos < 0) return null;

  // Scan false branch from colonPos + 1 to expression boundary.
  let fEnd = lineEnd;
  i = colonPos + 1;
  pDepth = 0;
  bDepth = 0;
  cDepth = 0;
  inQuote = 0;
  while (i < lineEnd) {
    let ch = hdByteAt(src, i);
    if (inQuote != 0) {
      if (ch == 92 && i + 1 < lineEnd) { i += 2; continue; }
      if (ch == inQuote) inQuote = 0;
      i += 1;
      continue;
    }
    if (ch == 34 || ch == 39 || ch == 96) { inQuote = ch; i += 1; continue; }
    if (ch == 47 && i + 1 < lineEnd && hdByteAt(src, i + 1) == 47) { fEnd = i; break; }
    if (ch == 40) { pDepth += 1; i += 1; continue; }
    if (ch == 91) { bDepth += 1; i += 1; continue; }
    if (ch == 123) { cDepth += 1; i += 1; continue; }
    if (ch == 41 || ch == 93 || ch == 125) {
      if (ch == 41 && pDepth > 0) { pDepth -= 1; i += 1; continue; }
      if (ch == 93 && bDepth > 0) { bDepth -= 1; i += 1; continue; }
      if (ch == 125 && cDepth > 0) { cDepth -= 1; i += 1; continue; }
      fEnd = i;
      break;
    }
    if (pDepth == 0 && bDepth == 0 && cDepth == 0) {
      if (ch == 59 || ch == 44) { fEnd = i; break; }
    }
    i += 1;
  }

  let condRawStart = hdFindCondStart(src, lineStart, qPos);
  let cStart = hdTrimLeft(src, condRawStart, qPos);
  let cEnd = hdTrimRight(src, cStart, qPos);
  let tStart = hdTrimLeft(src, qPos + 1, colonPos);
  let tEnd = hdTrimRight(src, tStart, colonPos);
  let flStart = hdTrimLeft(src, colonPos + 1, fEnd);
  let flEnd = hdTrimRight(src, flStart, fEnd);

  if (cEnd <= cStart || tEnd <= tStart || flEnd <= flStart) return null;

  let condStr = src.slice(cStart as isize, cEnd as isize);
  let trueStr = src.slice(tStart as isize, tEnd as isize);
  let falseStr = src.slice(flStart as isize, flEnd as isize);

  let fixBuf = new ByteBuffer((cEnd - cStart) + (tEnd - tStart) + (flEnd - flStart) + 16);
  fixBuf.writeView(trueStr);
  fixBuf.writeString(" if " as u8*);
  fixBuf.writeView(condStr);
  fixBuf.writeString(" else " as u8*);
  fixBuf.writeView(falseStr);

  let fixStr = fixBuf.toView();
  let helpBuf = new ByteBuffer(fixStr.len + 48);
  helpBuf.writeString("use ModelScript's conditional expression: '" as u8*);
  helpBuf.writeView(fixStr);
  helpBuf.writeByte(39); // '\''

  return new HabitSuggestion(
    String.fromCString(code as usize),
    String.fromCString("C-style ternary '? :' is not used in ModelScript" as usize),
    helpBuf.toView(),
    (cStart - lineStart) + 1,
    (flEnd - lineStart) + 1,
    fixStr
  );
}

export function detectTernaryHabitAtWithCode(src: String, offset: i32, code: u8*): HabitSuggestion? {
  if (!src.isValid() || src.len <= 0) return null;
  let n = src.len as i32;
  let pos = offset;
  if (pos < 0) pos = 0;
  if (pos >= n) pos = n - 1;
  let ls = hdLineStart(src, pos);
  let le = hdLineEnd(src, pos);
  // First try exact offset if it points to '?'.
  if (hdByteAt(src, pos) == 63) {
    let direct = hdMatchTernaryAtQ(src, ls, le, pos, code);
    if (direct != null) return direct;
  }
  // Otherwise scan the line for a ternary '?' (GLR often triggers recovery on ':' or the false branch).
  let i = ls;
  while (i < le) {
    if (hdByteAt(src, i) == 63) {
      let s = hdMatchTernaryAtQ(src, ls, le, i, code);
      if (s != null) return s;
    }
    i += 1;
  }
  return null;
}

export function detectTernaryHabitAt(src: String, offset: i32): HabitSuggestion? {
  return detectTernaryHabitAtWithCode(src, offset, HABIT_CODE_TERNARY_PARSE);
}

export function detectTernaryHabitCheckerAt(src: String, offset: i32): HabitSuggestion? {
  return detectTernaryHabitAtWithCode(src, offset, HABIT_CODE_TERNARY_CHECK);
}

// Unified parser-level habit detector called from `parse/recovery.ms`.
export function detectParserHabitAt(src: String, tokStart: i32, tokEnd: i32): HabitSuggestion? {
  if (!src.isValid() || src.len <= 0) return null;
  let eq = detectStrictEqualityHabitAt(src, tokStart, tokEnd);
  if (eq != null) return eq;
  let fnKw = detectForeignFnKeywordHabitAt(src, tokStart, tokEnd);
  if (fnKw != null) return fnKw;
  let tern = detectTernaryHabitAt(src, tokStart);
  if (tern != null) return tern;
  return null;
}

// ============================================================================
// 4. `console.log(...)` -> `println(...)` detector (MSE0102)
// ============================================================================
export function detectConsoleLogHabit(objName: String, memberName: String, startCol: i32): HabitSuggestion? {
  if (!objName.isValid() || !memberName.isValid()) return null;
  if (!objName.equals("console")) return null;
  let isLog = memberName.equals("log");
  let isInfo = memberName.equals("info");
  let isDebug = memberName.equals("debug");
  let isWarn = memberName.equals("warn");
  let isErr = memberName.equals("error");
  if (!isLog && !isInfo && !isDebug && !isWarn && !isErr) return null;

  let repl: String = "println";
  if (isErr) repl = "printError";
  let msgBuf = new ByteBuffer(64);
  msgBuf.writeString("'console." as u8*);
  msgBuf.writeView(memberName);
  msgBuf.writeString("(...)' is not available in ModelScript" as u8*);

  let helpBuf = new ByteBuffer(64);
  helpBuf.writeString("use '" as u8*);
  helpBuf.writeView(repl);
  helpBuf.writeString("(...)' instead" as u8*);

  let endCol = startCol + (objName.len as i32) + 1 + (memberName.len as i32);
  return new HabitSuggestion(
    String.fromCString(HABIT_CODE_CONSOLE_LOG as usize),
    msgBuf.toView(),
    helpBuf.toView(),
    startCol,
    endCol,
    repl
  );
}

// ============================================================================
// 5. Missing `@modelscript/std/*` import detector (MSE0103)
// ============================================================================
export function lookupStdImportPath(symbolName: String): String {
  if (!symbolName.isValid() || symbolName.len <= 0) return String.new(0, 0);
  if (symbolName.equals("HashMap")) return "@modelscript/std/coll/hash-map";
  if (symbolName.equals("HashSet")) return "@modelscript/std/coll/hash-set";
  if (symbolName.equals("Vector")) return "@modelscript/std/coll/vector";
  if (symbolName.equals("Deque")) return "@modelscript/std/coll/deque";
  if (symbolName.equals("BTreeMap")) return "@modelscript/std/coll/btree-map";
  if (symbolName.equals("ByteBuffer")) return "@modelscript/std/text/byte-buffer";
  if (symbolName.equals("String")) return "@modelscript/std/text/string";
  if (symbolName.equals("Path")) return "@modelscript/std/fs/path";
  if (symbolName.equals("File")) return "@modelscript/std/fs/file";
  if (symbolName.equals("Mutex")) return "@modelscript/std/sync/mutex";
  if (symbolName.equals("Atomic")) return "@modelscript/std/sync/atomic";
  if (symbolName.equals("RwLock")) return "@modelscript/std/sync/rwlock";
  if (symbolName.equals("Semaphore")) return "@modelscript/std/sync/semaphore";
  if (symbolName.equals("Channel")) return "@modelscript/std/sync/channel";
  if (symbolName.equals("Condvar")) return "@modelscript/std/sync/condvar";
  if (symbolName.equals("Thread")) return "@modelscript/std/sync/pool";
  if (symbolName.equals("JsonValue")) return "@modelscript/std/json/value";
  if (symbolName.equals("Regex")) return "@modelscript/std/regex/nfa";
  if (symbolName.equals("Rng")) return "@modelscript/std/math/random";
  if (symbolName.equals("Complex")) return "@modelscript/std/math/complex";
  if (symbolName.equals("BigInt")) return "@modelscript/std/core/bigint";
  if (symbolName.equals("Uuid")) return "@modelscript/std/crypto/uuid";
  if (symbolName.equals("Duration")) return "@modelscript/std/time/duration";
  if (symbolName.equals("DateTime")) return "@modelscript/std/time/datetime";
  if (symbolName.equals("Instant")) return "@modelscript/std/sys/time";
  if (symbolName.equals("Arena")) return "@modelscript/std/mem/arena";
  if (symbolName.equals("TcpStream")) return "@modelscript/std/net/tcp";
  if (symbolName.equals("HttpClient")) return "@modelscript/std/http/client";
  if (symbolName.equals("Logger")) return "@modelscript/std/log/logger";
  return String.new(0, 0);
}

export function detectMissingStdImport(symbolName: String, col: i32): HabitSuggestion? {
  let modPath = lookupStdImportPath(symbolName);
  if (!modPath.isValid() || modPath.len <= 0) return null;

  let impBuf = new ByteBuffer((symbolName.len as isize) + (modPath.len as isize) + 32);
  impBuf.writeString("import { " as u8*);
  impBuf.writeView(symbolName);
  impBuf.writeString(" } from \"" as u8*);
  impBuf.writeView(modPath);
  impBuf.writeString("\";" as u8*);
  let impStr = impBuf.toView();

  let msgBuf = new ByteBuffer((symbolName.len as isize) + 48);
  msgBuf.writeByte(39);
  msgBuf.writeView(symbolName);
  msgBuf.writeString("' is not imported in this scope" as u8*);

  let helpBuf = new ByteBuffer(impStr.len + 48);
  helpBuf.writeString("add '" as u8*);
  helpBuf.writeView(impStr);
  helpBuf.writeString("' at the top of the file" as u8*);

  let _unused = col;
  return new HabitSuggestion(
    String.fromCString(HABIT_CODE_MISSING_IMPORT as usize),
    msgBuf.toView(),
    helpBuf.toView(),
    1,
    1,
    impStr
  );
}

// ============================================================================
// 6. Unhandled `throws` / nullable `T?` / `unsafe` detectors (MSE0104-MSE0106)
// ============================================================================
export function detectUnhandledThrowsHabit(calleeName: String, startCol: i32, endCol: i32): HabitSuggestion {
  let fixBuf = new ByteBuffer((calleeName.len as isize) + 64);
  if (calleeName.isValid() && calleeName.len > 0) {
    fixBuf.writeString("try { " as u8*);
    fixBuf.writeView(calleeName);
    fixBuf.writeString("(...) } catch (err) { /* handle error */ }" as u8*);
  } else {
    fixBuf.writeString("try { ... } catch (err) { /* handle error */ }" as u8*);
  }
  return new HabitSuggestion(
    String.fromCString(HABIT_CODE_UNHANDLED_THROWS as usize),
    String.fromCString("unhandled call to a 'throws' function" as usize),
    String.fromCString("handle with 'catch', wrap in 'try { ... } catch (err) { ... }', or mark the enclosing function 'throws'" as usize),
    startCol,
    endCol,
    fixBuf.toView()
  );
}

export function detectNullableHabit(
  exprText: String,
  memberName: String,
  isCast: bool,
  isCall: bool,
  startCol: i32,
  endCol: i32
): HabitSuggestion {
  let fallbackTarget: String = "value";
  let target: String = exprText if (exprText.isValid() && exprText.len > 0) else fallbackTarget;
  if (isCast) {
    let fixBuf = new ByteBuffer((target.len as isize) + 32);
    fixBuf.writeByte(40); // '('
    fixBuf.writeView(target);
    fixBuf.writeString(" ?? defaultValue)" as u8*);
    return new HabitSuggestion(
      String.fromCString(HABIT_CODE_NULLABLE_OP as usize),
      String.fromCString("nullable value cannot be cast directly with 'as'" as usize),
      String.fromCString("provide a fallback with '??' or narrow with 'if (x != null)'" as usize),
      startCol,
      endCol,
      fixBuf.toView()
    );
  }
  let fixBuf = new ByteBuffer((target.len as isize) + (memberName.len as isize) + 16);
  fixBuf.writeView(target);
  fixBuf.writeString("?." as u8*);
  if (memberName.isValid() && memberName.len > 0) {
    fixBuf.writeView(memberName);
  } else {
    fixBuf.writeString("member" as u8*);
  }
  if (isCall) fixBuf.writeString("()" as u8*);
  return new HabitSuggestion(
    String.fromCString(HABIT_CODE_NULLABLE_OP as usize),
    String.fromCString("cannot access member on nullable type 'T?'" as usize),
    String.fromCString("use optional chaining '?.', provide a default with '??', or narrow with 'if (x != null)'" as usize),
    startCol,
    endCol,
    fixBuf.toView()
  );
}

export function detectUnsafeHabit(targetName: String, startCol: i32, endCol: i32): HabitSuggestion {
  let fixBuf = new ByteBuffer((targetName.len as isize) + 32);
  fixBuf.writeString("unsafe { " as u8*);
  if (targetName.isValid() && targetName.len > 0) {
    fixBuf.writeView(targetName);
  } else {
    fixBuf.writeString("..." as u8*);
  }
  fixBuf.writeString(" }" as u8*);
  return new HabitSuggestion(
    String.fromCString(HABIT_CODE_UNSAFE_OP as usize),
    String.fromCString("operation requires an 'unsafe' block" as usize),
    String.fromCString("wrap this operation in 'unsafe { ... }' or mark the enclosing function 'unsafe function'" as usize),
    startCol,
    endCol,
    fixBuf.toView()
  );
}
