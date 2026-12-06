// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */

/**
 * @fileoverview Generic Table-Driven DFA Lexer Engine for `modelscript-core.wasm`
 *
 * Reads serialized lexer tables from linear memory (`initLexerTablesFromBlob`)
 * with 1:1 parity to the per-language AOT code generator (`codegen/parser/lexer.ts`).
 */

import { atomicChunkAlloc, getInputBuffer } from "../arena";
import { expected_tokens, MAX_TERMINAL_ID } from "../parser";

@inline
function tblLen(ptr: usize): i32 {
  return ptr >= 4 ? load<i32>(ptr - 4) : 0;
}

@inline
function tblI32(ptr: usize, idx: i32): i32 {
  if (ptr < 4) return 0;
  let len = load<i32>(ptr - 4);
  if (idx < 0 || idx >= len) return 0;
  return load<i32>(ptr + ((idx as usize) << 2));
}

@inline
function tblU16(ptr: usize, idx: i32): i32 {
  if (ptr < 4) return 0;
  let len = load<i32>(ptr - 4);
  if (idx < 0 || idx >= len) return 0;
  return load<u16>(ptr + ((idx as usize) << 1)) as i32;
}

@inline
function tblU8(ptr: usize, idx: i32): i32 {
  if (ptr < 4) return 0;
  let len = load<i32>(ptr - 4);
  if (idx < 0 || idx >= len) return 0;
  return load<u8>(ptr + (idx as usize)) as i32;
}

// ----------------------------------------------------------------------------
// Scalar Lexer Configuration (populated by `initLexerTables`)
// ----------------------------------------------------------------------------

export let lexEofTokenId: i32 = 1023;
export let lexErrorTokenId: i32 = 0;
export let lexWsSkipMask: u32 = 0; // bit 0: space+BOM, bit 1: tab, bit 2: LF, bit 3: CR
export let lexHasImmediate: bool = false;
export let lexHasDfa: bool = false;
export let lexHasWordKeywords: bool = false;
export let lexHasReservedKeywords: bool = false;
export let lexDfaNumClasses: i32 = 0;
export let lexDfaNumStates: i32 = 0;

export let lexLineCommentCp0: i32 = 0;
export let lexLineCommentCp1: i32 = 0;
export let lexNestedOpen0: i32 = 0;
export let lexNestedOpen1: i32 = 0;
export let lexNestedClose0: i32 = 0;
export let lexNestedClose1: i32 = 0;

export let lexHasLayout: bool = false;
export let lexLayoutIndentId: i32 = 0;
export let lexLayoutDedentId: i32 = 0;

export let lexEscapedIdentQuote: i32 = 0;
export let lexEscapedIdentEscape: i32 = -1;
export let lexEscapedIdentTokenId: i32 = 0;

export let lexStrLitDelim: i32 = 0;
export let lexStrLitTokenId: i32 = 0;
export let p_lexStrLitEscapes: usize = 0;

export let p_lexExtraTokenIds: usize = 0;
export let p_lexWordExtraCps: usize = 0;

export let lexLitNonAsciiStart: i32 = 0;
export let p_lexLitAsciiStart: usize = 0;
export let p_lexLitAsciiCount: usize = 0;
export let p_lexLitFirstCp: usize = 0;
export let p_lexLitCpOffset: usize = 0;
export let p_lexLitCpLen: usize = 0;
export let p_lexLitTokenId: usize = 0;
export let p_lexLitFlags: usize = 0;
export let p_lexLitCodePoints: usize = 0;

export let p_lexDfaAsciiClass: usize = 0;
export let p_lexDfaClassRangesS: usize = 0;
export let p_lexDfaClassRangesE: usize = 0;
export let p_lexDfaClassRangesC: usize = 0;
export let p_lexDfaTable: usize = 0;
export let p_lexDfaAcceptOffsets: usize = 0;
export let p_lexDfaAcceptData: usize = 0;

export let p_lexKwLenStart: usize = 0;
export let p_lexKwLenEnd: usize = 0;
export let p_lexKwTokenId: usize = 0;
export let p_lexKwCpOffset: usize = 0;
export let p_lexKwCpLen: usize = 0;
export let p_lexKwCodePoints: usize = 0;

export let p_lexRkLenStart: usize = 0;
export let p_lexRkLenEnd: usize = 0;
export let p_lexRkTokenId: usize = 0;
export let p_lexRkIsGlobal: usize = 0;
export let p_lexRkCpOffset: usize = 0;
export let p_lexRkCpLen: usize = 0;
export let p_lexRkCodePoints: usize = 0;

export let p_lexMwkData: usize = 0;
export let p_lexMwkCodePoints: usize = 0;

// ----------------------------------------------------------------------------
// Runtime Lexer Cursors & State
// ----------------------------------------------------------------------------

export let is_extra_token: usize = 0;
let is_extra_token_cap: u32 = 0;

let p_dfaSelfLoopWord: usize = 0;
let dfaSelfLoopWordCap: i32 = 0;
let dfaTableValidated: bool = false;

export function initExtras(): void {
  let extraCap: u32 = ((MAX_TERMINAL_ID as u32) + 1) > 2048 ? ((MAX_TERMINAL_ID as u32) + 1) : 2048;
  if (is_extra_token == 0 || extraCap > is_extra_token_cap) {
    is_extra_token = atomicChunkAlloc(extraCap);
    is_extra_token_cap = extraCap;
  }
  memory.fill(is_extra_token, 0, is_extra_token_cap);
  let count = tblLen(p_lexExtraTokenIds);
  for (let i = 0; i < count; i++) {
    let tid = tblU16(p_lexExtraTokenIds, i) as u32;
    if (tid < is_extra_token_cap) {
      store<u8>(is_extra_token + tid, 1);
    }
  }

  dfaTableValidated = false;
  if (lexHasDfa && lexDfaNumStates > 0 && lexDfaNumClasses > 0) {
    let dfaTableLen = tblLen(p_lexDfaTable);
    let asciiLen = tblLen(p_lexDfaAsciiClass);
    let accOffLen = tblLen(p_lexDfaAcceptOffsets);
    if (
      dfaTableLen >= lexDfaNumStates * lexDfaNumClasses &&
      asciiLen >= 128 &&
      accOffLen >= lexDfaNumStates
    ) {
      dfaTableValidated = true;
      if (p_dfaSelfLoopWord == 0 || lexDfaNumStates > dfaSelfLoopWordCap) {
        let cap: u32 = <u32>lexDfaNumStates < 256 ? 256 : <u32>lexDfaNumStates;
        p_dfaSelfLoopWord = atomicChunkAlloc(cap);
        dfaSelfLoopWordCap = <i32>cap;
      }
      memory.fill(p_dfaSelfLoopWord, 0, <usize>lexDfaNumStates);
      let accDataLen = tblLen(p_lexDfaAcceptData);
      for (let s = 0; s < lexDfaNumStates; s++) {
        let accOff = load<i32>(p_lexDfaAcceptOffsets + ((s as usize) << 2));
        if (accOff < 0 || accOff >= accDataLen) continue;
        let rowBase = p_lexDfaTable + (((s * lexDfaNumClasses) as usize) << 2);
        let selfLoop = true;
        // Check '_' (95), '0'..'9' (48..57), 'A'..'Z' (65..90), 'a'..'z' (97..122)
        let cls95 = load<u16>(p_lexDfaAsciiClass + (95 << 1)) as i32;
        if (cls95 >= lexDfaNumClasses || load<i32>(rowBase + ((cls95 as usize) << 2)) != s) {
          selfLoop = false;
        }
        if (selfLoop) {
          for (let ch = 48; ch <= 57; ch++) {
            let cls = load<u16>(p_lexDfaAsciiClass + ((ch as usize) << 1)) as i32;
            if (cls >= lexDfaNumClasses || load<i32>(rowBase + ((cls as usize) << 2)) != s) {
              selfLoop = false;
              break;
            }
          }
        }
        if (selfLoop) {
          for (let ch = 65; ch <= 90; ch++) {
            let cls = load<u16>(p_lexDfaAsciiClass + ((ch as usize) << 1)) as i32;
            if (cls >= lexDfaNumClasses || load<i32>(rowBase + ((cls as usize) << 2)) != s) {
              selfLoop = false;
              break;
            }
          }
        }
        if (selfLoop) {
          for (let ch = 97; ch <= 122; ch++) {
            let cls = load<u16>(p_lexDfaAsciiClass + ((ch as usize) << 1)) as i32;
            if (cls >= lexDfaNumClasses || load<i32>(rowBase + ((cls as usize) << 2)) != s) {
              selfLoop = false;
              break;
            }
          }
        }
        if (selfLoop) {
          let stateFlags = load<u16>(p_lexDfaAcceptData + ((accOff as usize) << 1)) as i32;
          let tag: u8 = 1 | ((stateFlags & 1) != 0 ? 2 : 0);
          store<u8>(p_dfaSelfLoopWord + <usize>s, tag);
        }
      }
    }
  }
}

export let inputEncoding: u8 = 1;
export function setInputEncoding(enc: u8): void {
  inputEncoding = enc == 2 ? 2 : 1;
}

@inline
export function peekChar(pos: u32): i32 {
  if (pos >= inputLength) return 0;
  let buf: usize = getInputBuffer() + ((pos as usize) << 1);
  let b0: u32 = load<u16>(buf);
  if (b0 >= 0xD800 && b0 <= 0xDBFF && pos + 1 < inputLength) {
    let b1: u32 = load<u16>(buf + 2);
    if (b1 >= 0xDC00 && b1 <= 0xDFFF) {
      return ((b0 - 0xD800) << 10) + (b1 - 0xDC00) + 0x10000;
    }
  }
  return b0;
}

@inline
export function peekCharLen(pos: u32): u32 {
  if (pos >= inputLength) return 0;
  let buf: usize = getInputBuffer() + ((pos as usize) << 1);
  let b0: u32 = load<u16>(buf);
  if (b0 >= 0xD800 && b0 <= 0xDBFF && pos + 1 < inputLength) {
    let b1: u32 = load<u16>(buf + 2);
    if (b1 >= 0xDC00 && b1 <= 0xDFFF) return 2;
  }
  return 1;
}

@inline
export function peekPrevChar(pos: u32): i32 {
  if (pos == 0 || pos > inputLength) return 0;
  let buf: usize = getInputBuffer();
  let b0: u32 = load<u16>(buf + (((pos - 1) as usize) << 1));
  if (b0 >= 0xDC00 && b0 <= 0xDFFF && pos >= 2) {
    let b1: u32 = load<u16>(buf + (((pos - 2) as usize) << 1));
    if (b1 >= 0xD800 && b1 <= 0xDBFF) {
      return ((b1 - 0xD800) << 10) + (b0 - 0xDC00) + 0x10000;
    }
  }
  return b0;
}

@inline
export function peekPrevCharLen(pos: u32): u32 {
  if (pos == 0 || pos > inputLength) return 0;
  let buf: usize = getInputBuffer();
  let b0: u32 = load<u16>(buf + (((pos - 1) as usize) << 1));
  if (b0 >= 0xDC00 && b0 <= 0xDFFF && pos >= 2) {
    let b1: u32 = load<u16>(buf + (((pos - 2) as usize) << 1));
    if (b1 >= 0xD800 && b1 <= 0xDBFF) return 2;
  }
  return 1;
}

export let inputLength: u32 = 0;
export function setInputLength(len: u32): void { inputLength = len; }

export let lexLen: u32 = 0;
export function setLexLen(val: u32): void { lexLen = val; }
export function getLexLen(): u32 { return lexLen; }

export let lexPos: u32 = 0;
export function setLexPos(val: u32): void { lexPos = val; }

export let srcLexLen: u32 = 0;
export let srcLexPos: u32 = 0;
export function setSrcLexPos(val: u32): void { srcLexPos = val; }

export let currentScannerState: u32 = 0;
export function setCurrentScannerState(val: u32): void { currentScannerState = val; }

const layoutIndentStack: StaticArray<u32> = new StaticArray<u32>(64);
export let layoutIndentTop: i32 = 0;
export let layoutPendingDedents: i32 = 0;
export let layoutAtLineStart: bool = true;

export function resetLayoutScanner(): void {
  layoutIndentTop = 0;
  layoutPendingDedents = 0;
  layoutAtLineStart = true;
  unchecked(layoutIndentStack[0] = 0);
}

@inline
export function saveLexerAuxState(): u64 {
  if (!lexHasLayout) return 0;
  return (
    ((<u64>(layoutIndentTop & 0xff)) << 8) |
    ((<u64>(layoutPendingDedents & 0xff)) << 16) |
    (layoutAtLineStart ? (<u64>1 << 24) : 0)
  );
}

@inline
export function restoreLexerAuxState(saved: u64): void {
  if (!lexHasLayout) return;
  layoutIndentTop = <i32>((saved >> 8) & 0xff);
  layoutPendingDedents = <i32>((saved >> 16) & 0xff);
  layoutAtLineStart = ((saved >> 24) & 1) != 0;
}

@inline
function isBasicWordChar(ch: i32): bool {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch == 95;
}

@inline
function isWordContChar(ch: i32): bool {
  if (isBasicWordChar(ch)) return true;
  let extraLen = tblLen(p_lexWordExtraCps);
  for (let i = 0; i < extraLen; i++) {
    if (ch == tblI32(p_lexWordExtraCps, i)) return true;
  }
  return false;
}

@inline
function isWsSkipChar(c: i32): bool {
  if (lexWsSkipMask == 0) return false;
  if ((lexWsSkipMask & 1) != 0 && (c == 32 || c == 0xFEFF)) return true;
  if ((lexWsSkipMask & 2) != 0 && c == 9) return true;
  if ((lexWsSkipMask & 4) != 0 && c == 10) return true;
  if ((lexWsSkipMask & 8) != 0 && c == 13) return true;
  return false;
}

@inline
function skipWsSimd(pos: u32, bufBase: usize, len: u32, wsMask: u32): u32 {
  let p = pos;
  if (wsMask == 15) {
    const vSpace = i16x8.splat(32);
    const vTab = i16x8.splat(9);
    const vLf = i16x8.splat(10);
    const vCr = i16x8.splat(13);
    while (p + 8 <= len) {
      let vec = v128.load(bufBase + ((p as usize) << 1));
      let m = v128.or(
        v128.or(i16x8.eq(vec, vSpace), i16x8.eq(vec, vTab)),
        v128.or(i16x8.eq(vec, vLf), i16x8.eq(vec, vCr)),
      );
      let bits = i16x8.bitmask(m);
      if (bits != 0xFF) {
        return p + <u32>ctz<i32>((~bits) & 0xFF);
      }
      p += 8;
    }
    return p;
  }
  const vSpace = i16x8.splat(32);
  const vTab = i16x8.splat(9);
  const vLf = i16x8.splat(10);
  const vCr = i16x8.splat(13);
  while (p + 8 <= len) {
    let vec = v128.load(bufBase + ((p as usize) << 1));
    let m = (wsMask & 1) != 0 ? i16x8.eq(vec, vSpace) : i16x8.splat(0);
    if ((wsMask & 2) != 0) m = v128.or(m, i16x8.eq(vec, vTab));
    if ((wsMask & 4) != 0) m = v128.or(m, i16x8.eq(vec, vLf));
    if ((wsMask & 8) != 0) m = v128.or(m, i16x8.eq(vec, vCr));
    let bits = i16x8.bitmask(m);
    if (bits != 0xFF) {
      return p + <u32>ctz<i32>((~bits) & 0xFF);
    }
    p += 8;
  }
  return p;
}

@inline
function skipToLfSimd(pos: u32, bufBase: usize, len: u32): u32 {
  const vLf = i16x8.splat(10);
  let p = pos;
  while (p + 8 <= len) {
    let vec = v128.load(bufBase + ((p as usize) << 1));
    let bits = i16x8.bitmask(i16x8.eq(vec, vLf));
    if (bits != 0) {
      return p + <u32>ctz<i32>(bits);
    }
    p += 8;
  }
  while (p < len && load<u16>(bufBase + ((p as usize) << 1)) != 10) {
    p++;
  }
  return p;
}

@inline
function skipToLfOrCrSimd(pos: u32, bufBase: usize, len: u32): u32 {
  const vLf = i16x8.splat(10);
  const vCr = i16x8.splat(13);
  let p = pos;
  while (p + 8 <= len) {
    let vec = v128.load(bufBase + ((p as usize) << 1));
    let bits = i16x8.bitmask(v128.or(i16x8.eq(vec, vLf), i16x8.eq(vec, vCr)));
    if (bits != 0) {
      return p + <u32>ctz<i32>(bits);
    }
    p += 8;
  }
  while (p < len) {
    let u = load<u16>(bufBase + ((p as usize) << 1));
    if (u == 10 || u == 13) break;
    p++;
  }
  return p;
}

@inline
function skipToCharSimd(pos: u32, bufBase: usize, len: u32, cp: i16): u32 {
  const vTarget = i16x8.splat(cp);
  let p = pos;
  while (p + 8 <= len) {
    let vec = v128.load(bufBase + ((p as usize) << 1));
    let bits = i16x8.bitmask(i16x8.eq(vec, vTarget));
    if (bits != 0) {
      return p + <u32>ctz<i32>(bits);
    }
    p += 8;
  }
  return p;
}

@inline
function skipToCharPairSimd(pos: u32, bufBase: usize, len: u32, cpA: i16, cpB: i16): u32 {
  const vA = i16x8.splat(cpA);
  const vB = i16x8.splat(cpB);
  let p = pos;
  while (p + 8 <= len) {
    let vec = v128.load(bufBase + ((p as usize) << 1));
    let bits = i16x8.bitmask(v128.or(i16x8.eq(vec, vA), i16x8.eq(vec, vB)));
    if (bits != 0) {
      return p + <u32>ctz<i32>(bits);
    }
    p += 8;
  }
  return p;
}

@inline
function scanBasicWordSimd(pos: u32, bufBase: usize, len: u32): u32 {
  const vLowerMask = i16x8.splat(0x20);
  const vAlphaOff = i16x8.splat(97);
  const vAlphaMax = i16x8.splat(25);
  const vDigitOff = i16x8.splat(48);
  const vDigitMax = i16x8.splat(9);
  const vUnder = i16x8.splat(95);
  let p = pos;
  while (p + 8 <= len) {
    let vec = v128.load(bufBase + ((p as usize) << 1));
    let alpha = i16x8.le_u(i16x8.sub(v128.or(vec, vLowerMask), vAlphaOff), vAlphaMax);
    let digit = i16x8.le_u(i16x8.sub(vec, vDigitOff), vDigitMax);
    let under = i16x8.eq(vec, vUnder);
    let bits = i16x8.bitmask(v128.or(v128.or(alpha, digit), under));
    if (bits != 0xFF) {
      return p + <u32>ctz<i32>((~bits) & 0xFF);
    }
    p += 8;
  }
  return p;
}

function matchWordKeyword(kwPos: u32, kwLen: u32, wordSym: i32, bufBase: usize, len: u32): i32 {
  if (kwLen == 0) return 0;
  let maxLen = tblLen(p_lexKwLenStart) - 1;
  if ((kwLen as i32) > maxLen) return 0;
  let startIdx = tblI32(p_lexKwLenStart, kwLen as i32);
  if (startIdx < 0) return 0;
  let endIdx = tblI32(p_lexKwLenEnd, kwLen as i32);
  let rawFirst: i32 = kwPos < len ? (load<u16>(bufBase + ((kwPos as usize) << 1)) as i32) : 0;
  let firstCp: i32 = (rawFirst >= 0xD800 && rawFirst <= 0xDBFF) ? peekChar(kwPos) : rawFirst;
  let firstLen: u32 = (rawFirst >= 0xD800 && rawFirst <= 0xDBFF) ? peekCharLen(kwPos) : 1;
  let kwCpBase = p_lexKwCodePoints;
  let kwCpTableLen = tblLen(kwCpBase);
  for (let idx = startIdx; idx < endIdx; idx++) {
    let cpOff = tblI32(p_lexKwCpOffset, idx);
    if (cpOff < 0 || cpOff >= kwCpTableLen) continue;
    let expectedFirst = load<i32>(kwCpBase + ((cpOff as usize) << 2));
    if (expectedFirst != firstCp) {
      if (expectedFirst > firstCp) break;
      continue;
    }
    let cpLen = tblU16(p_lexKwCpLen, idx);
    if (cpOff + cpLen > kwCpTableLen) continue;
    let cPos: u32 = kwPos + firstLen;
    let kwMatch = true;
    for (let i = 1; i < cpLen; i++) {
      if (cPos >= len) {
        kwMatch = false;
        break;
      }
      let exp = load<i32>(kwCpBase + (((cpOff + i) as usize) << 2));
      let raw: i32 = load<u16>(bufBase + ((cPos as usize) << 1)) as i32;
      if (raw < 0xD800 || raw > 0xDBFF) {
        if (raw == exp) {
          cPos++;
        } else {
          kwMatch = false;
          break;
        }
      } else {
        if (peekChar(cPos) == exp) {
          cPos += peekCharLen(cPos);
        } else {
          kwMatch = false;
          break;
        }
      }
    }
    if (kwMatch && cPos - kwPos == kwLen) {
      let tokId = tblU16(p_lexKwTokenId, idx);
      if (expected_tokens != 0) {
        if (load<u8>(expected_tokens + <u32>tokId) == 1) return tokId;
        if (load<u8>(expected_tokens + <u32>wordSym) == 0) return tokId;
      } else {
        return tokId;
      }
    }
  }
  return 0;
}

function matchReservedKeyword(kwPos: u32, kwLen: u32): i32 {
  if (kwLen == 0) return 0;
  let maxLen = tblLen(p_lexRkLenStart) - 1;
  if ((kwLen as i32) > maxLen) return 0;
  let startIdx = tblI32(p_lexRkLenStart, kwLen as i32);
  if (startIdx < 0) return 0;
  let endIdx = tblI32(p_lexRkLenEnd, kwLen as i32);
  let firstCp = peekChar(kwPos);
  let firstLen = peekCharLen(kwPos);
  for (let idx = startIdx; idx < endIdx; idx++) {
    let cpOff = tblI32(p_lexRkCpOffset, idx);
    let expectedFirst = tblI32(p_lexRkCodePoints, cpOff);
    if (expectedFirst != firstCp) {
      if (expectedFirst > firstCp) break;
      continue;
    }
    let cpLen = tblU16(p_lexRkCpLen, idx);
    let cPos: u32 = kwPos + firstLen;
    let kwMatch = true;
    for (let i = 1; i < cpLen; i++) {
      if (cPos < inputLength && peekChar(cPos) == tblI32(p_lexRkCodePoints, cpOff + i)) {
        cPos += peekCharLen(cPos);
      } else {
        kwMatch = false;
        break;
      }
    }
    if (kwMatch && cPos - kwPos == kwLen) {
      let tokId = tblU16(p_lexRkTokenId, idx);
      let isGlobal = tblU8(p_lexRkIsGlobal, idx) != 0;
      if (isGlobal || expected_tokens == 0 || load<u8>(expected_tokens + <u32>tokId) == 1) {
        return tokId;
      }
    }
  }
  return 0;
}

function checkMultiWordKeyword(startPos: u32, identLen: u32): i32 {
  let recLen = tblLen(p_lexMwkData);
  if (recLen == 0) return 0;
  let afterIdent = startPos + identLen;
  let wsPos = afterIdent;
  while (wsPos < inputLength) {
    let ch = peekChar(wsPos);
    if (ch == 32 || ch == 9) {
      wsPos += peekCharLen(wsPos);
    } else {
      break;
    }
  }
  if (wsPos == afterIdent) return 0;

  for (let off = 0; off + 5 < recLen; off += 6) {
    let firstUtf16Len = tblI32(p_lexMwkData, off) as u32;
    if (identLen != firstUtf16Len) continue;
    let firstCpOff = tblI32(p_lexMwkData, off + 1);
    let firstCpLen = tblI32(p_lexMwkData, off + 2);
    let restCpOff = tblI32(p_lexMwkData, off + 3);
    let restCpLen = tblI32(p_lexMwkData, off + 4);
    let tokId = tblI32(p_lexMwkData, off + 5);

    let mPos = startPos;
    let mMatch = true;
    for (let i = 0; i < firstCpLen; i++) {
      if (mPos < inputLength && peekChar(mPos) == tblI32(p_lexMwkCodePoints, firstCpOff + i)) {
        mPos += peekCharLen(mPos);
      } else {
        mMatch = false;
        break;
      }
    }
    if (mMatch && mPos - startPos == identLen) {
      let rPos = wsPos;
      for (let i = 0; i < restCpLen; i++) {
        if (rPos < inputLength && peekChar(rPos) == tblI32(p_lexMwkCodePoints, restCpOff + i)) {
          rPos += peekCharLen(rPos);
        } else {
          mMatch = false;
          break;
        }
      }
      if (mMatch && rPos <= inputLength) {
        let afterCh = rPos < inputLength ? peekChar(rPos) : 0;
        if (afterCh == 0 || !isWordContChar(afterCh)) {
          lexLen = <u32>(rPos - startPos);
          srcLexLen = lexLen;
          return tokId;
        }
      }
    }
  }
  return 0;
}

export function lex(pos: u32): i32 {
  lexLen = 0;
  lexPos = pos;
  srcLexPos = pos;
  srcLexLen = 0;
  let inLen: u32 = inputLength;
  if (lexPos >= inLen && !lexHasLayout) {
    return lexEofTokenId;
  }
  let bufBase: usize = getInputBuffer();

  // Indentation Layout Primitive (INDENT / DEDENT)
  if (lexHasLayout) {
    if (pos == 0) resetLayoutScanner();
    if (layoutPendingDedents > 0) {
      layoutPendingDedents--;
      lexLen = 0;
      srcLexLen = 0;
      return lexLayoutDedentId;
    }
    if (lexPos >= inLen) {
      if (layoutIndentTop > 0) {
        layoutIndentTop--;
        lexLen = 0;
        srcLexLen = 0;
        return lexLayoutDedentId;
      }
      return lexEofTokenId;
    }
    if (pos > 0 && peekPrevChar(pos) == 10) {
      layoutAtLineStart = true;
    }
    if (layoutAtLineStart) {
      let scanP = lexPos;
      let col: u32 = 0;
      while (scanP < inLen) {
        let ch = peekChar(scanP);
        if (ch == 32) {
          col++;
          scanP += peekCharLen(scanP);
        } else if (ch == 9) {
          col += 4;
          scanP += peekCharLen(scanP);
        } else if (ch == 10 || ch == 13) {
          col = 0;
          scanP += peekCharLen(scanP);
        } else {
          break;
        }
      }
      if (scanP < inLen) {
        let curIndent = unchecked(layoutIndentStack[layoutIndentTop]);
        layoutAtLineStart = false;
        if (col > curIndent && layoutIndentTop < 63) {
          layoutIndentTop++;
          unchecked(layoutIndentStack[layoutIndentTop] = col);
          lexPos = scanP;
          srcLexPos = scanP;
          lexLen = 0;
          srcLexLen = 0;
          return lexLayoutIndentId;
        } else if (col < curIndent) {
          let popped: i32 = 0;
          while (layoutIndentTop > 0 && unchecked(layoutIndentStack[layoutIndentTop]) > col) {
            layoutIndentTop--;
            popped++;
          }
          if (popped > 0) {
            layoutPendingDedents = popped - 1;
            lexPos = scanP;
            srcLexPos = scanP;
            lexLen = 0;
            srcLexLen = 0;
            return lexLayoutDedentId;
          }
        }
      }
    }
  }

  // Skip whitespace and comments (SIMD128 i16x8 fast paths)
  if (lexWsSkipMask != 0 || lexLineCommentCp0 != 0 || lexNestedOpen0 != 0) {
    let canSimdNested: bool = lexNestedOpen0 > 0 && lexNestedOpen0 < 0xD800 && lexNestedClose0 > 0 && lexNestedClose0 < 0xD800;
    while (lexPos < inLen) {
      if (lexWsSkipMask != 0) {
        lexPos = skipWsSimd(lexPos, bufBase, inLen, lexWsSkipMask);
        if (lexPos >= inLen) break;
      }
      let raw0: u32 = load<u16>(bufBase + ((lexPos as usize) << 1));
      let c: i32;
      let charLen: u32;
      if (raw0 < 0xD800 || raw0 > 0xDBFF) {
        c = <i32>raw0;
        charLen = 1;
      } else {
        c = peekChar(lexPos);
        charLen = peekCharLen(lexPos);
      }
      if (isWsSkipChar(c)) {
        lexPos += charLen;
        continue;
      }
      if (lexLineCommentCp0 != 0 && c == lexLineCommentCp0) {
        if (lexLineCommentCp1 == 0) {
          lexPos = skipToLfSimd(lexPos + charLen, bufBase, inLen);
          if (lexPos < inLen) lexPos += peekCharLen(lexPos);
          continue;
        } else {
          let c2_lc = lexPos + charLen < inLen ? peekChar(lexPos + charLen) : 0;
          if (c2_lc == lexLineCommentCp1) {
            lexPos = skipToLfSimd(lexPos + charLen + peekCharLen(lexPos + charLen), bufBase, inLen);
            if (lexPos < inLen) lexPos += peekCharLen(lexPos);
            continue;
          }
        }
      }
      if (lexNestedOpen0 != 0 && c == lexNestedOpen0) {
        let c2_nc = lexPos + charLen < inLen ? peekChar(lexPos + charLen) : 0;
        if (lexNestedOpen1 == 0 || c2_nc == lexNestedOpen1) {
          lexPos += charLen + (lexNestedOpen1 != 0 ? peekCharLen(lexPos + charLen) : 0);
          let commentDepth: u32 = 1;
          while (lexPos < inLen && commentDepth > 0) {
            if (canSimdNested) {
              lexPos = skipToCharPairSimd(lexPos, bufBase, inLen, <i16>lexNestedOpen0, <i16>lexNestedClose0);
              if (lexPos >= inLen) break;
            }
            let cc = peekChar(lexPos);
            let ccLen = peekCharLen(lexPos);
            let cn = lexPos + ccLen < inLen ? peekChar(lexPos + ccLen) : 0;
            let cnLen = lexPos + ccLen < inLen ? peekCharLen(lexPos + ccLen) : 0;
            if (cc == lexNestedOpen0 && (lexNestedOpen1 == 0 || cn == lexNestedOpen1)) {
              commentDepth++;
              lexPos += ccLen + (lexNestedOpen1 != 0 ? cnLen : 0);
            } else if (cc == lexNestedClose0 && (lexNestedClose1 == 0 || cn == lexNestedClose1)) {
              commentDepth--;
              lexPos += ccLen + (lexNestedClose1 != 0 ? cnLen : 0);
            } else {
              lexPos += ccLen;
            }
          }
          continue;
        }
      }
      break;
    }
  }

  srcLexPos = lexPos;
  let skippedExtras: bool = lexPos != pos;
  if (lexPos >= inLen) return lexEofTokenId;

  let rawChar0: u32 = load<u16>(bufBase + ((lexPos as usize) << 1));
  let char0: i32;
  let char0Len: u32;
  if (rawChar0 < 0xD800 || rawChar0 > 0xDBFF) {
    char0 = <i32>rawChar0;
    char0Len = 1;
  } else {
    char0 = peekChar(lexPos);
    char0Len = peekCharLen(lexPos);
  }

  // Escaped identifier primitive
  if (lexEscapedIdentQuote != 0 && char0 == lexEscapedIdentQuote) {
    let peek = lexPos + char0Len;
    let hasClosingQuote: bool = false;
    while (peek < inLen) {
      let ch = peekChar(peek);
      let chLen = peekCharLen(peek);
      if (ch == 10 || ch == 13) break;
      if (lexEscapedIdentEscape >= 0 && ch == lexEscapedIdentEscape && peek + chLen < inLen) {
        peek += chLen + peekCharLen(peek + chLen);
        continue;
      }
      if (ch == lexEscapedIdentQuote) {
        peek += chLen;
        hasClosingQuote = true;
        break;
      }
      peek += chLen;
    }
    if (hasClosingQuote) {
      lexLen = peek - lexPos;
      srcLexLen = lexLen;
      return lexEscapedIdentTokenId;
    }
  }

  // String literal with escapes primitive
  if (lexStrLitDelim != 0 && char0 == lexStrLitDelim) {
    let peek = lexPos + char0Len;
    let escCount = tblLen(p_lexStrLitEscapes);
    let canSimdStrSingleEsc = escCount == 1 && lexStrLitDelim > 0 && lexStrLitDelim < 0xD800;
    let esc0: i32 = canSimdStrSingleEsc ? tblI32(p_lexStrLitEscapes, 0) : -1;
    let usePairSimd = canSimdStrSingleEsc && esc0 > 0 && esc0 < 0xD800;
    let useSingleSimd = escCount == 0 && lexStrLitDelim > 0 && lexStrLitDelim < 0xD800;
    while (peek < inLen) {
      if (usePairSimd) {
        peek = skipToCharPairSimd(peek, bufBase, inLen, <i16>lexStrLitDelim, <i16>esc0);
        if (peek >= inLen) break;
      } else if (useSingleSimd) {
        peek = skipToCharSimd(peek, bufBase, inLen, <i16>lexStrLitDelim);
        if (peek >= inLen) break;
      }
      let ch = peekChar(peek);
      let chLen = peekCharLen(peek);
      let isEsc = false;
      for (let ei = 0; ei < escCount; ei++) {
        if (ch == tblI32(p_lexStrLitEscapes, ei)) {
          isEsc = true;
          break;
        }
      }
      if (isEsc && peek + chLen < inLen) {
        peek += chLen + peekCharLen(peek + chLen);
        continue;
      }
      if (ch == lexStrLitDelim) {
        peek += chLen;
        break;
      }
      peek += chLen;
    }
    lexLen = peek - lexPos;
    srcLexLen = lexLen;
    return lexStrLitTokenId;
  }

  // --- 1. String Literals ---
  let literalToken: i32 = 0;
  let literalLen: u32 = 0;
  let litStart: i32 = -1;
  let litCount: i32 = 0;
  let isAsciiLit = char0 >= 0 && char0 < 128;
  if (isAsciiLit) {
    litStart = tblI32(p_lexLitAsciiStart, char0);
    litCount = tblU16(p_lexLitAsciiCount, char0);
  } else {
    litStart = lexLitNonAsciiStart;
    litCount = tblLen(p_lexLitFirstCp) - lexLitNonAsciiStart;
  }

  if (litStart >= 0 && litCount > 0) {
    let litEnd = litStart + litCount;
    for (let li = litStart; li < litEnd; li++) {
      if (!isAsciiLit && tblI32(p_lexLitFirstCp, li) != char0) continue;
      let flags = tblU8(p_lexLitFlags, li);
      if ((flags & 1) != 0 && skippedExtras) continue;
      let cpOff = tblI32(p_lexLitCpOffset, li);
      let cpLen = tblU16(p_lexLitCpLen, li);
      let cPos: u32 = lexPos + char0Len;
      let sMatch = true;
      for (let i = 1; i < cpLen; i++) {
        let expectedCp = tblI32(p_lexLitCodePoints, cpOff + i);
        if (
          (flags & 4) != 0 &&
          expectedCp == 32 &&
          i + 1 < cpLen &&
          isBasicWordChar(tblI32(p_lexLitCodePoints, cpOff + i - 1)) &&
          isBasicWordChar(tblI32(p_lexLitCodePoints, cpOff + i + 1))
        ) {
          if (cPos < inputLength && (peekChar(cPos) == 32 || peekChar(cPos) == 9)) {
            while (cPos < inputLength && (peekChar(cPos) == 32 || peekChar(cPos) == 9)) {
              cPos += peekCharLen(cPos);
            }
          } else {
            sMatch = false;
            break;
          }
        } else {
          if (cPos < inputLength && peekChar(cPos) == expectedCp) {
            cPos += peekCharLen(cPos);
          } else {
            sMatch = false;
            break;
          }
        }
      }
      if (!sMatch) continue;
      if ((flags & 2) != 0 && cPos < inputLength) {
        if (isWordContChar(peekChar(cPos))) continue;
      }
      let tokId = tblU16(p_lexLitTokenId, li);
      let matchLen: u32 = <u32>(cPos - lexPos);
      if (expected_tokens == 0 || load<u8>(expected_tokens + <u32>tokId) == 1) {
        literalToken = tokId;
        literalLen = matchLen;
        break;
      } else if (literalToken == 0) {
        literalToken = tokId;
        literalLen = matchLen;
      }
    }
  }

  // --- 2. Regex DFA Fallback ---
  if (lexHasDfa) {
    let dfaState = 0;
    let dfaLexLen: u32 = 0;
    let lastAcceptingState = -1;
    let lastAcceptingLen: u32 = 0;
    let rangeCount = tblLen(p_lexDfaClassRangesS);
    let fastDfa: bool = dfaTableValidated;
    let dfaAsciiBase: usize = p_lexDfaAsciiClass;
    let dfaTableBase: usize = p_lexDfaTable;
    let dfaAccOffBase: usize = p_lexDfaAcceptOffsets;
    let dfaAccDataBase: usize = p_lexDfaAcceptData;
    let dfaNumCols: i32 = lexDfaNumClasses;
    let dfaNumSt: i32 = lexDfaNumStates;
    let slWordBase: usize = p_dfaSelfLoopWord;

    while (lexPos + dfaLexLen < inLen) {
      if (fastDfa && slWordBase != 0 && dfaState >= 0 && dfaState < dfaNumSt) {
        let slFlags = load<u8>(slWordBase + <usize>dfaState);
        if ((slFlags & 1) != 0) {
          let runStart = lexPos + dfaLexLen;
          let runEnd = scanBasicWordSimd(runStart, bufBase, inLen);
          if (runEnd > runStart) {
            dfaLexLen += runEnd - runStart;
            if ((slFlags & 2) == 0 || !skippedExtras) {
              lastAcceptingState = dfaState;
              lastAcceptingLen = dfaLexLen;
            }
            if (runEnd >= inLen) break;
          }
        }
      }
      let curPos = lexPos + dfaLexLen;
      let raw: u32 = load<u16>(bufBase + ((curPos as usize) << 1));
      let c: i32;
      let charLen: u32;
      if (raw < 0xD800 || raw > 0xDBFF) {
        c = <i32>raw;
        charLen = 1;
      } else {
        c = peekChar(curPos);
        charLen = peekCharLen(curPos);
      }
      let cls = 0;
      if (c >= 0 && c < 128) {
        cls = fastDfa ? (load<u16>(dfaAsciiBase + ((c as usize) << 1)) as i32) : tblU16(dfaAsciiBase, c);
      } else {
        cls = -1;
        let l = 0;
        let r = rangeCount - 1;
        while (l <= r) {
          let m = (l + r) >> 1;
          let rs = tblI32(p_lexDfaClassRangesS, m);
          if (c < rs) {
            r = m - 1;
          } else if (c > tblI32(p_lexDfaClassRangesE, m)) {
            l = m + 1;
          } else {
            cls = tblI32(p_lexDfaClassRangesC, m);
            break;
          }
        }
        if (cls == -1) cls = 0;
      }
      let nextState = fastDfa && dfaState >= 0 && dfaState < dfaNumSt && cls >= 0 && cls < dfaNumCols
        ? load<i32>(dfaTableBase + (((dfaState * dfaNumCols + cls) as usize) << 2))
        : tblI32(dfaTableBase, dfaState * dfaNumCols + cls);
      if (nextState == -1) break;
      dfaState = nextState;
      dfaLexLen += charLen;

      let accOff = fastDfa && dfaState >= 0 && dfaState < dfaNumSt
        ? load<i32>(dfaAccOffBase + ((dfaState as usize) << 2))
        : tblI32(dfaAccOffBase, dfaState);
      if (accOff != -1) {
        let stateFlags = tblU16(dfaAccDataBase, accOff);
        if ((stateFlags & 1) == 0 || !skippedExtras) {
          lastAcceptingState = dfaState;
          lastAcceptingLen = dfaLexLen;
        }
      }
    }

    // Decision: String Literal vs Regex DFA Maximal Munch
    if (literalLen > 0 && literalLen >= lastAcceptingLen) {
      let preferRegex = false;
      if (
        literalLen == lastAcceptingLen &&
        expected_tokens != 0 &&
        load<u8>(expected_tokens + <u32>literalToken) == 0 &&
        lastAcceptingState != -1
      ) {
        let accOff = tblI32(dfaAccOffBase, lastAcceptingState);
        if (accOff != -1) {
          let accCount = tblU16(dfaAccDataBase, accOff + 1);
          for (let ti = 0; ti < accCount; ti++) {
            let symId = tblU16(dfaAccDataBase, accOff + 3 + ti * 2);
            let symFlags = tblU16(dfaAccDataBase, accOff + 4 + ti * 2);
            let isImm = (symFlags & 1) != 0;
            if ((!isImm || !skippedExtras) && load<u8>(expected_tokens + <u32>symId) == 1) {
              preferRegex = true;
              break;
            }
          }
        }
      }
      if (!preferRegex) {
        lexLen = literalLen;
        srcLexLen = lexLen;
        return literalToken;
      }
    }

    if (lastAcceptingState != -1) {
      lexLen = lastAcceptingLen;
      srcLexLen = lexLen;
      let accOff = tblI32(dfaAccOffBase, lastAcceptingState);
      if (accOff != -1) {
        let accCount = tblU16(dfaAccDataBase, accOff + 1);
        let fallbackNonImm = tblU16(dfaAccDataBase, accOff + 2);
        let sym0 = tblU16(dfaAccDataBase, accOff + 3);
        let flags0 = tblU16(dfaAccDataBase, accOff + 4);
        let isWordToken = (flags0 & 2) != 0;

        if (isWordToken) {
          if (tblLen(p_lexMwkData) > 0) {
            let mwkToken = checkMultiWordKeyword(lexPos, lexLen);
            if (mwkToken != 0) return mwkToken;
          }
          if (lexHasWordKeywords) {
            let kwToken = matchWordKeyword(lexPos, lexLen, sym0, bufBase, inLen);
            if (kwToken != 0) return kwToken;
          }
        }

        if (accCount > 1 && expected_tokens != 0) {
          for (let ti = 0; ti < accCount; ti++) {
            let sId = tblU16(dfaAccDataBase, accOff + 3 + ti * 2);
            let sFlags = tblU16(dfaAccDataBase, accOff + 4 + ti * 2);
            let isImm = (sFlags & 1) != 0;
            if ((!isImm || !skippedExtras) && load<u8>(expected_tokens + <u32>sId) == 1) {
              return sId;
            }
          }
        }

        if (isWordToken && lexHasReservedKeywords) {
          let rtToken = matchReservedKeyword(lexPos, lexLen);
          if (rtToken != 0) return rtToken;
        }

        if ((flags0 & 1) != 0 && skippedExtras && fallbackNonImm != 0) {
          return fallbackNonImm;
        }
        return sym0;
      }
    }
  }

  if (literalLen > 0) {
    lexLen = literalLen;
    srcLexLen = lexLen;
    return literalToken;
  }

  lexLen = peekCharLen(lexPos);
  if (lexLen == 0) lexLen = 1;
  srcLexLen = lexLen;
  return lexErrorTokenId;
}

export function lexExtraToken(pos: u32): i32 {
  let inLen: u32 = inputLength;
  let bufBase: usize = getInputBuffer();
  let scanP: u32 = pos;
  let wsMask: u32 = lexWsSkipMask != 0 ? lexWsSkipMask : 15;
  while (scanP < inLen) {
    scanP = skipWsSimd(scanP, bufBase, inLen, wsMask);
    if (scanP >= inLen) break;
    let raw: u32 = load<u16>(bufBase + ((scanP as usize) << 1));
    let c: i32;
    let cLen: u32;
    if (raw < 0xD800 || raw > 0xDBFF) {
      c = <i32>raw;
      cLen = 1;
    } else {
      c = peekChar(scanP);
      cLen = peekCharLen(scanP);
    }
    if (
      lexWsSkipMask != 0
        ? isWsSkipChar(c)
        : c == 32 || c == 0xFEFF || c == 9 || c == 10 || c == 13
    ) {
      scanP += cLen;
      continue;
    }
    break;
  }
  lexPos = scanP;
  srcLexPos = scanP;
  lexLen = 0;
  srcLexLen = 0;
  if (scanP >= inLen) return -1;

  if (lexLineCommentCp0 != 0) {
    let c0: i32 = peekChar(scanP);
    if (c0 == lexLineCommentCp0) {
      if (lexLineCommentCp1 == 0) {
        let end: u32 = skipToLfOrCrSimd(scanP + peekCharLen(scanP), bufBase, inLen);
        lexLen = end - scanP;
        srcLexLen = lexLen;
        lexPos = end;
        return -2;
      } else {
        let c0Len: u32 = peekCharLen(scanP);
        let c1: i32 = scanP + c0Len < inLen ? peekChar(scanP + c0Len) : 0;
        if (c1 == lexLineCommentCp1) {
          let end: u32 = skipToLfOrCrSimd(scanP + c0Len + peekCharLen(scanP + c0Len), bufBase, inLen);
          lexLen = end - scanP;
          srcLexLen = lexLen;
          lexPos = end;
          return -2;
        }
      }
    }
  }

  if (lexNestedOpen0 != 0) {
    let c0: i32 = peekChar(scanP);
    if (c0 == lexNestedOpen0) {
      let c0Len: u32 = peekCharLen(scanP);
      let c1: i32 = scanP + c0Len < inLen ? peekChar(scanP + c0Len) : 0;
      if (lexNestedOpen1 == 0 || c1 == lexNestedOpen1) {
        let end: u32 = scanP + c0Len + (lexNestedOpen1 != 0 ? peekCharLen(scanP + c0Len) : 0);
        let commentDepth: u32 = 1;
        let canSimdNested: bool = lexNestedOpen0 > 0 && lexNestedOpen0 < 0xD800 && lexNestedClose0 > 0 && lexNestedClose0 < 0xD800;
        while (end < inLen && commentDepth > 0) {
          if (canSimdNested) {
            end = skipToCharPairSimd(end, bufBase, inLen, <i16>lexNestedOpen0, <i16>lexNestedClose0);
            if (end >= inLen) break;
          }
          let cc = peekChar(end);
          let ccLen = peekCharLen(end);
          let cn = end + ccLen < inLen ? peekChar(end + ccLen) : 0;
          let cnLen = end + ccLen < inLen ? peekCharLen(end + ccLen) : 0;
          if (cc == lexNestedOpen0 && (lexNestedOpen1 == 0 || cn == lexNestedOpen1)) {
            commentDepth++;
            end += ccLen + (lexNestedOpen1 != 0 ? cnLen : 0);
          } else if (cc == lexNestedClose0 && (lexNestedClose1 == 0 || cn == lexNestedClose1)) {
            commentDepth--;
            end += ccLen + (lexNestedClose1 != 0 ? cnLen : 0);
          } else {
            end += ccLen;
          }
        }
        lexLen = end - scanP;
        srcLexLen = lexLen;
        lexPos = end;
        return -2;
      }
    }
  }

  return lex(scanP);
}

export function peekToken(pos: u32): i32 {
  let savedLexPos = lexPos;
  let savedLexLen = lexLen;
  let savedSrcLexPos = srcLexPos;
  let savedSrcLexLen = srcLexLen;
  let savedScannerState = currentScannerState;
  let savedAux = saveLexerAuxState();

  let tok = lex(pos);

  lexPos = savedLexPos;
  lexLen = savedLexLen;
  srcLexPos = savedSrcLexPos;
  srcLexLen = savedSrcLexLen;
  currentScannerState = savedScannerState;
  restoreLexerAuxState(savedAux);
  return tok;
}

export function invokeLexer(pos: u32): i32 {
  return lex(pos);
}

export function initLexerScalars(
  eofTokenId: i32,
  errorTokenId: i32,
  wsSkipMask: u32,
  immediateCount: i32,
  hasDfa: i32,
  hasWordKeywords: i32,
  hasReservedKeywords: i32,
  dfaNumClasses: i32,
  dfaNumStates: i32,
  lineCommentCp0: i32,
  lineCommentCp1: i32,
  nestedOpen0: i32,
  nestedOpen1: i32,
  nestedClose0: i32,
  nestedClose1: i32,
  hasLayout: i32,
  layoutIndentId: i32,
  layoutDedentId: i32,
  escapedIdentQuote: i32,
  escapedIdentEscape: i32,
  escapedIdentTokenId: i32,
  strLitDelim: i32,
  strLitTokenId: i32,
  litNonAsciiStart: i32,
): void {
  lexEofTokenId = eofTokenId;
  lexErrorTokenId = errorTokenId;
  lexWsSkipMask = wsSkipMask;
  lexHasImmediate = immediateCount > 0;
  lexHasDfa = hasDfa != 0;
  lexHasWordKeywords = hasWordKeywords != 0;
  lexHasReservedKeywords = hasReservedKeywords != 0;
  lexDfaNumClasses = dfaNumClasses;
  lexDfaNumStates = dfaNumStates;
  lexLineCommentCp0 = lineCommentCp0;
  lexLineCommentCp1 = lineCommentCp1;
  lexNestedOpen0 = nestedOpen0;
  lexNestedOpen1 = nestedOpen1;
  lexNestedClose0 = nestedClose0;
  lexNestedClose1 = nestedClose1;
  lexHasLayout = hasLayout != 0;
  lexLayoutIndentId = layoutIndentId;
  lexLayoutDedentId = layoutDedentId;
  lexEscapedIdentQuote = escapedIdentQuote;
  lexEscapedIdentEscape = escapedIdentEscape;
  lexEscapedIdentTokenId = escapedIdentTokenId;
  lexStrLitDelim = strLitDelim;
  lexStrLitTokenId = strLitTokenId;
  lexLitNonAsciiStart = litNonAsciiStart;
}

export function setLexerTablePtr(sectionId: u32, ptr: usize): void {
  switch (sectionId) {
    case 100: {
      if (tblLen(ptr) >= 24) {
        initLexerScalars(
          tblI32(ptr, 0),
          tblI32(ptr, 1),
          tblI32(ptr, 2) as u32,
          tblI32(ptr, 3),
          tblI32(ptr, 4),
          tblI32(ptr, 5),
          tblI32(ptr, 6),
          tblI32(ptr, 7),
          tblI32(ptr, 8),
          tblI32(ptr, 9),
          tblI32(ptr, 10),
          tblI32(ptr, 11),
          tblI32(ptr, 12),
          tblI32(ptr, 13),
          tblI32(ptr, 14),
          tblI32(ptr, 15),
          tblI32(ptr, 16),
          tblI32(ptr, 17),
          tblI32(ptr, 18),
          tblI32(ptr, 19),
          tblI32(ptr, 20),
          tblI32(ptr, 21),
          tblI32(ptr, 22),
          tblI32(ptr, 23),
        );
      }
      break;
    }
    case 101: p_lexStrLitEscapes = ptr; break;
    case 102: p_lexExtraTokenIds = ptr; break;
    case 103: p_lexWordExtraCps = ptr; break;
    case 104: p_lexLitAsciiStart = ptr; break;
    case 105: p_lexLitAsciiCount = ptr; break;
    case 106: p_lexLitFirstCp = ptr; break;
    case 107: p_lexLitCpOffset = ptr; break;
    case 108: p_lexLitCpLen = ptr; break;
    case 109: p_lexLitTokenId = ptr; break;
    case 110: p_lexLitFlags = ptr; break;
    case 111: p_lexLitCodePoints = ptr; break;
    case 112: p_lexDfaAsciiClass = ptr; break;
    case 113: p_lexDfaClassRangesS = ptr; break;
    case 114: p_lexDfaClassRangesE = ptr; break;
    case 115: p_lexDfaClassRangesC = ptr; break;
    case 116: p_lexDfaTable = ptr; break;
    case 117: p_lexDfaAcceptOffsets = ptr; break;
    case 118: p_lexDfaAcceptData = ptr; break;
    case 119: p_lexKwLenStart = ptr; break;
    case 120: p_lexKwLenEnd = ptr; break;
    case 121: p_lexKwTokenId = ptr; break;
    case 122: p_lexKwCpOffset = ptr; break;
    case 123: p_lexKwCpLen = ptr; break;
    case 124: p_lexKwCodePoints = ptr; break;
    case 125: p_lexRkLenStart = ptr; break;
    case 126: p_lexRkLenEnd = ptr; break;
    case 127: p_lexRkTokenId = ptr; break;
    case 128: p_lexRkIsGlobal = ptr; break;
    case 129: p_lexRkCpOffset = ptr; break;
    case 130: p_lexRkCpLen = ptr; break;
    case 131: p_lexRkCodePoints = ptr; break;
    case 132: p_lexMwkData = ptr; break;
    case 133: p_lexMwkCodePoints = ptr; break;
    default: break;
  }
}

