// SPDX-License-Identifier: AGPL-3.0-or-later
// Stateful External Indentation Scanner (Python/YAML-style INDENT / DEDENT / NEWLINE).
import { alloc } from "../stage0/arena";
import { LEX_IDENT, LEX_INT, LEX_PUNCT } from "./automata";

export const SCAN_INDENT: i32 = 900;
export const SCAN_DEDENT: i32 = 901;
export const SCAN_NEWLINE: i32 = 902;

export struct IndentScanner {
  stackPtr: usize;
  depth: i32;
  cap: i32;
}

export function indentScannerNew(): usize {
  let sp: usize = alloc(sizeof(IndentScanner));
  let sc: IndentScanner = changetype<IndentScanner>(sp);
  sc.cap = 128;
  sc.stackPtr = alloc(sc.cap * 4);
  let st: ptr<i32> = sc.stackPtr as ptr<i32>;
  st[0] = 0;
  sc.depth = 1;
  return sp;
}

function isIdentStartByte(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

function isIdentContByte(c: i32): bool {
  return isIdentStartByte(c) || (c >= 48 && c <= 57);
}

function isDigitByte(c: i32): bool {
  return c >= 48 && c <= 57;
}

function emitTok(
  outKinds: ptr<i32>,
  outStarts: ptr<i32>,
  outEnds: ptr<i32>,
  countPtr: ptr<i32>,
  maxToks: i32,
  kind: i32,
  s: i32,
  e: i32
): void {
  let idx: i32 = countPtr[0];
  if (idx >= maxToks) return;
  outKinds[idx] = kind;
  outStarts[idx] = s;
  outEnds[idx] = e;
  countPtr[0] = idx + 1;
}

// Tokenize `srcPtr[0..srcLen]` while tracking an indentation stack in `IndentScanner`.
// Emits SCAN_INDENT (900), SCAN_DEDENT (901), SCAN_NEWLINE (902), and line tokens.
// At EOF, emits balanced SCAN_DEDENT tokens for any remaining open indentation levels.
export function indentScanSource(
  srcPtr: usize,
  srcLen: i32,
  outKinds: ptr<i32>,
  outStarts: ptr<i32>,
  outEnds: ptr<i32>,
  maxToks: i32
): i32 {
  if (srcPtr == 0 || srcLen < 0 || maxToks <= 0) return 0;
  let scPtr: usize = indentScannerNew();
  let sc: IndentScanner = changetype<IndentScanner>(scPtr);
  let st: ptr<i32> = sc.stackPtr as ptr<i32>;
  let src: ptr<u8> = srcPtr as ptr<u8>;
  let countPtr: ptr<i32> = alloc(8) as ptr<i32>;
  countPtr[0] = 0;

  let pos: i32 = 0;
  while (pos < srcLen && countPtr[0] < maxToks) {
    let lineStart: i32 = pos;
    let indentCol: i32 = 0;
    while (pos < srcLen) {
      let ch: i32 = src[pos] as i32;
      if (ch == 32) {
        indentCol += 1;
        pos += 1;
      } else if (ch == 9) {
        indentCol += 4;
        pos += 1;
      } else {
        break;
      }
    }

    // Skip blank or `#`-comment-only lines without changing indentation level
    if (pos >= srcLen) break;
    let firstCh: i32 = src[pos] as i32;
    if (firstCh == 10 || firstCh == 13) {
      if (firstCh == 13 && pos + 1 < srcLen && (src[pos + 1] as i32) == 10) pos += 2;
      else pos += 1;
      continue;
    }
    if (firstCh == 35) {
      while (pos < srcLen && (src[pos] as i32) != 10) pos += 1;
      if (pos < srcLen) pos += 1;
      continue;
    }

    let topIndent: i32 = st[sc.depth - 1];
    if (indentCol > topIndent) {
      if (sc.depth < sc.cap) {
        st[sc.depth] = indentCol;
        sc.depth += 1;
      }
      emitTok(outKinds, outStarts, outEnds, countPtr, maxToks, SCAN_INDENT, lineStart, pos);
    } else if (indentCol < topIndent) {
      while (sc.depth > 1 && st[sc.depth - 1] > indentCol) {
        sc.depth -= 1;
        emitTok(outKinds, outStarts, outEnds, countPtr, maxToks, SCAN_DEDENT, lineStart, pos);
      }
    }

    // Scan tokens on the current logical line until newline or EOF
    while (pos < srcLen && countPtr[0] < maxToks) {
      let c: i32 = src[pos] as i32;
      if (c == 10 || c == 13) break;
      if (c == 32 || c == 9) {
        pos += 1;
        continue;
      }
      if (c == 35) {
        while (pos < srcLen && (src[pos] as i32) != 10 && (src[pos] as i32) != 13) pos += 1;
        break;
      }
      let ts: i32 = pos;
      if (isIdentStartByte(c)) {
        pos += 1;
        while (pos < srcLen && isIdentContByte(src[pos] as i32)) pos += 1;
        emitTok(outKinds, outStarts, outEnds, countPtr, maxToks, LEX_IDENT, ts, pos);
      } else if (isDigitByte(c)) {
        pos += 1;
        while (pos < srcLen && isDigitByte(src[pos] as i32)) pos += 1;
        emitTok(outKinds, outStarts, outEnds, countPtr, maxToks, LEX_INT, ts, pos);
      } else {
        pos += 1;
        emitTok(outKinds, outStarts, outEnds, countPtr, maxToks, LEX_PUNCT, ts, pos);
      }
    }

    let nlStart: i32 = pos;
    if (pos < srcLen) {
      if ((src[pos] as i32) == 13 && pos + 1 < srcLen && (src[pos + 1] as i32) == 10) pos += 2;
      else pos += 1;
    }
    emitTok(outKinds, outStarts, outEnds, countPtr, maxToks, SCAN_NEWLINE, nlStart, pos);
  }

  while (sc.depth > 1 && countPtr[0] < maxToks) {
    sc.depth -= 1;
    emitTok(outKinds, outStarts, outEnds, countPtr, maxToks, SCAN_DEDENT, srcLen, srcLen);
  }

  return countPtr[0];
}
