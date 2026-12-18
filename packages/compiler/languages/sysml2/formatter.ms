// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 / KerML Source Formatter (GC-free, dslTokenize-backed, comment & literal preserving).

import { stdAlloc } from "../../std/alloc/arena";
import { stdBufByte, stdBufLen, stdBufNew, stdBufSlice } from "../../std/text/buf";
import {
  DslTok,
  LEX_EOF,
  LEX_FLOAT,
  LEX_IDENT,
  LEX_INT,
  LEX_STR,
  dslAddOp,
  dslNewLexer,
  dslSetDefaultComments,
  dslSetSingleQuoteIdent,
  dslTokAt,
  dslTokenize,
} from "../../dsl/automata";

const OP_COLON_COLON: i32 = 500;
const OP_ASSIGN: i32 = 501;
const OP_AT_AT: i32 = 502;
const OP_GLOB_DEEP: i32 = 503;
const OP_GLOB: i32 = 504;
const OP_DOT_DOT: i32 = 505;
const OP_SUBSETS: i32 = 506;
const OP_REDEF: i32 = 507;
const OP_SPEC: i32 = 508;
const OP_FAT_ARROW: i32 = 509;
const OP_ARROW: i32 = 510;
const OP_POW: i32 = 511;
const OP_LE: i32 = 512;
const OP_GE: i32 = 513;
const OP_EQ: i32 = 514;
const OP_NE: i32 = 515;
const OP_STRICT_EQ: i32 = 516;
const OP_STRICT_NE: i32 = 517;
const OP_COALESCE: i32 = 518;

const PUNC_LPAREN: i32 = 1040;
const PUNC_RPAREN: i32 = 1041;
const PUNC_COMMA: i32 = 1044;
const PUNC_DOT: i32 = 1046;
const PUNC_COLON: i32 = 1058;
const PUNC_SEMI: i32 = 1059;
const PUNC_EQ: i32 = 1061;
const PUNC_AT: i32 = 1064;
const PUNC_HASH: i32 = 1035;
const PUNC_LBRACK: i32 = 1091;
const PUNC_RBRACK: i32 = 1093;
const PUNC_LBRACE: i32 = 1123;
const PUNC_RBRACE: i32 = 1125;
const PUNC_TILDE: i32 = 1126;

struct SysmlFmtState {
  out: usize;
  srcPtr: usize;
  srcLen: i32;
  indentWidth: i32;
  depth: i32;
  atLineStart: i32;
  hasContent: i32;
  prevKind: i32;
  prevEnd: i32;
  prevWasInlineComment: i32;
}

function emitIndent(st: SysmlFmtState): void {
  let n: i32 = st.depth * st.indentWidth;
  for (let i: i32 = 0; i < n; i += 1) {
    stdBufByte(st.out, 32);
  }
  st.atLineStart = 0;
}

function emitNewline(st: SysmlFmtState): void {
  stdBufByte(st.out, 10);
  st.atLineStart = 1;
  st.prevWasInlineComment = 0;
}

function isWsByte(c: i32): bool {
  return c == 32 || c == 9 || c == 10 || c == 13;
}

function isSpacedOp(k: i32): bool {
  return (
    k == PUNC_COLON ||
    k == PUNC_EQ ||
    k == OP_SUBSETS ||
    k == OP_REDEF ||
    k == OP_SPEC ||
    k == OP_ASSIGN ||
    k == OP_FAT_ARROW ||
    k == OP_ARROW ||
    k == OP_LE ||
    k == OP_GE ||
    k == OP_EQ ||
    k == OP_NE ||
    k == OP_STRICT_EQ ||
    k == OP_STRICT_NE ||
    k == OP_COALESCE
  );
}

function sliceEqWord(srcPtr: usize, s: i32, e: i32, w: ptr<u8>, wLen: i32): bool {
  if (e - s != wLen) return false;
  for (let i: i32 = 0; i < wLen; i += 1) {
    if (load<u8>(srcPtr + ((s + i) as usize)) != load<u8>((w as usize) + (i as usize))) return false;
  }
  return true;
}

function needSpaceBefore(
  st: SysmlFmtState,
  curKind: i32,
  curStart: i32,
  curEnd: i32,
  prevStart: i32
): bool {
  if (st.atLineStart != 0) return false;
  if (st.prevWasInlineComment != 0) {
    if (curKind == PUNC_SEMI || curKind == PUNC_COMMA || curKind == PUNC_RPAREN || curKind == PUNC_RBRACK) return false;
    return true;
  }
  let pk: i32 = st.prevKind;
  if (pk < 0) return false;

  if (curKind == PUNC_SEMI || curKind == PUNC_COMMA || curKind == PUNC_RPAREN || curKind == PUNC_RBRACK) return false;
  if (curKind == OP_COLON_COLON || curKind == OP_GLOB || curKind == OP_GLOB_DEEP || curKind == PUNC_DOT || curKind == OP_DOT_DOT) return false;
  if (pk == OP_COLON_COLON || pk == PUNC_DOT || pk == OP_DOT_DOT) return false;
  if (pk == PUNC_LPAREN || pk == PUNC_LBRACK) return false;
  if (pk == PUNC_AT || pk == OP_AT_AT || pk == PUNC_HASH || pk == PUNC_TILDE) return false;

  if (curKind == PUNC_LBRACE) return true;
  if (isSpacedOp(curKind) || isSpacedOp(pk)) return true;

  if (curKind == PUNC_LPAREN) {
    if (pk == LEX_IDENT) {
      if (
        sliceEqWord(st.srcPtr, prevStart, st.prevEnd, "if" as ptr<u8>, 2) ||
        sliceEqWord(st.srcPtr, prevStart, st.prevEnd, "while" as ptr<u8>, 5) ||
        sliceEqWord(st.srcPtr, prevStart, st.prevEnd, "until" as ptr<u8>, 5) ||
        sliceEqWord(st.srcPtr, prevStart, st.prevEnd, "and" as ptr<u8>, 3) ||
        sliceEqWord(st.srcPtr, prevStart, st.prevEnd, "or" as ptr<u8>, 2) ||
        sliceEqWord(st.srcPtr, prevStart, st.prevEnd, "xor" as ptr<u8>, 3) ||
        sliceEqWord(st.srcPtr, prevStart, st.prevEnd, "implies" as ptr<u8>, 7) ||
        sliceEqWord(st.srcPtr, prevStart, st.prevEnd, "not" as ptr<u8>, 3)
      ) {
        return true;
      }
      return false;
    }
    if (pk == PUNC_RPAREN || pk == PUNC_RBRACK) return false;
    return curStart > st.prevEnd;
  }

  if (curKind == PUNC_LBRACK) {
    if (pk == LEX_INT || pk == LEX_FLOAT) return true;
    if (pk == PUNC_RBRACK) return false;
    return curStart > st.prevEnd;
  }

  if (pk == PUNC_COMMA) return true;

  // Keep `<shortName>` compact when written without spaces, otherwise preserve spacing for `<` / `>` / unary `-`
  if (curKind == 1060 || curKind == 1062 || pk == 1060 || pk == 1062) {
    return curStart > st.prevEnd;
  }
  if (pk == 1043 || pk == 1045) { // '+' / '-'
    return curStart > st.prevEnd;
  }
  if (curKind == 1043 || curKind == 1045) {
    return curStart > st.prevEnd;
  }

  return true;
}

@unsafe
function emitGap(st: SysmlFmtState, gapStart: i32, gapEnd: i32, nextIsEof: bool, nextIsRBrace: bool): void {
  if (gapEnd <= gapStart) return;
  let i: i32 = gapStart;
  let nlBefore: i32 = 0;

  while (i < gapEnd) {
    let c: i32 = load<u8>(st.srcPtr + (i as usize)) as i32;
    if (c == 10) {
      nlBefore += 1;
      i += 1;
      continue;
    }
    if (c == 13 || c == 32 || c == 9) {
      i += 1;
      continue;
    }

    // Line comment `//...`
    if (c == 47 && i + 1 < gapEnd && (load<u8>(st.srcPtr + ((i + 1) as usize)) as i32) == 47) {
      let cStart: i32 = i;
      i += 2;
      while (i < gapEnd && (load<u8>(st.srcPtr + (i as usize)) as i32) != 10) {
        i += 1;
      }
      let cEnd: i32 = i;
      while (cEnd > cStart && isWsByte(load<u8>(st.srcPtr + ((cEnd - 1) as usize)) as i32)) {
        cEnd -= 1;
      }

      if (nlBefore > 0) {
        if (st.atLineStart == 0) emitNewline(st);
        if (nlBefore >= 2 && st.hasContent != 0) stdBufByte(st.out, 10);
        emitIndent(st);
      } else if (st.atLineStart != 0) {
        emitIndent(st);
      } else {
        stdBufByte(st.out, 32);
      }
      stdBufSlice(st.out, st.srcPtr + (cStart as usize), cEnd - cStart);
      st.hasContent = 1;
      emitNewline(st);
      nlBefore = 0;
      if (i < gapEnd && (load<u8>(st.srcPtr + (i as usize)) as i32) == 10) i += 1;
      continue;
    }

    // Block comment `/* ... */`
    if (c == 47 && i + 1 < gapEnd && (load<u8>(st.srcPtr + ((i + 1) as usize)) as i32) == 42) {
      let cStart: i32 = i;
      i += 2;
      let hasInternalNl: bool = false;
      while (i < gapEnd) {
        let ch: i32 = load<u8>(st.srcPtr + (i as usize)) as i32;
        if (ch == 10) hasInternalNl = true;
        if (ch == 42 && i + 1 < gapEnd && (load<u8>(st.srcPtr + ((i + 1) as usize)) as i32) == 47) {
          i += 2;
          break;
        }
        i += 1;
      }
      let cEnd: i32 = i;

      if (nlBefore > 0) {
        if (st.atLineStart == 0) emitNewline(st);
        if (nlBefore >= 2 && st.hasContent != 0) stdBufByte(st.out, 10);
        emitIndent(st);
      } else if (st.atLineStart != 0) {
        emitIndent(st);
      } else {
        stdBufByte(st.out, 32);
      }

      if (!hasInternalNl) {
        stdBufSlice(st.out, st.srcPtr + (cStart as usize), cEnd - cStart);
      } else {
        // Preserve multi-line block comment text verbatim while stripping trailing spaces per line
        let k: i32 = cStart;
        while (k < cEnd) {
          let lineS: i32 = k;
          while (k < cEnd && (load<u8>(st.srcPtr + (k as usize)) as i32) != 10) k += 1;
          let lineE: i32 = k;
          while (lineE > lineS) {
            let bc: i32 = load<u8>(st.srcPtr + ((lineE - 1) as usize)) as i32;
            if (bc == 32 || bc == 9 || bc == 13) lineE -= 1;
            else break;
          }
          stdBufSlice(st.out, st.srcPtr + (lineS as usize), lineE - lineS);
          if (k < cEnd && (load<u8>(st.srcPtr + (k as usize)) as i32) == 10) {
            stdBufByte(st.out, 10);
            k += 1;
          }
        }
      }
      st.hasContent = 1;
      st.prevWasInlineComment = 1;

      // Check if a newline immediately follows this block comment before any other token/comment
      let peek: i32 = i;
      let sawNlAfter: bool = false;
      while (peek < gapEnd) {
        let pc: i32 = load<u8>(st.srcPtr + (peek as usize)) as i32;
        if (pc == 10) {
          sawNlAfter = true;
          break;
        }
        if (pc != 32 && pc != 9 && pc != 13) break;
        peek += 1;
      }
      if (sawNlAfter || hasInternalNl || nextIsEof) {
        emitNewline(st);
        nlBefore = 0;
        if (sawNlAfter) i = peek + 1;
      } else {
        nlBefore = 0;
      }
      continue;
    }

    i += 1;
  }

  if (nlBefore >= 2 && st.hasContent != 0 && !nextIsEof && !nextIsRBrace) {
    if (st.atLineStart == 0) emitNewline(st);
    stdBufByte(st.out, 10);
  } else if (nlBefore > 0 && st.atLineStart == 0 && st.prevKind != PUNC_LBRACE && !nextIsEof) {
    emitNewline(st);
  }
}

@unsafe
export function sysmlFormatSource(srcPtr: usize, srcLen: i32, indentWidth: i32): usize {
  let out: usize = stdBufNew(srcLen + 64 if srcLen > 64 else 64);
  if (srcPtr == 0 || srcLen <= 0) return out;

  let iw: i32 = indentWidth if indentWidth > 0 else 2;
  let lexPtr: usize = dslNewLexer(srcPtr, srcLen);
  dslAddOp(lexPtr, "::" as usize, 2, OP_COLON_COLON);
  dslAddOp(lexPtr, ":=" as usize, 2, OP_ASSIGN);
  dslAddOp(lexPtr, "@@" as usize, 2, OP_AT_AT);
  dslAddOp(lexPtr, "::**" as usize, 4, OP_GLOB_DEEP);
  dslAddOp(lexPtr, "::*" as usize, 3, OP_GLOB);
  dslAddOp(lexPtr, ".." as usize, 2, OP_DOT_DOT);
  dslAddOp(lexPtr, ":>" as usize, 2, OP_SUBSETS);
  dslAddOp(lexPtr, ":>>" as usize, 3, OP_REDEF);
  dslAddOp(lexPtr, "::>" as usize, 3, OP_SPEC);
  dslAddOp(lexPtr, "=>" as usize, 2, OP_FAT_ARROW);
  dslAddOp(lexPtr, "->" as usize, 2, OP_ARROW);
  dslAddOp(lexPtr, "**" as usize, 2, OP_POW);
  dslAddOp(lexPtr, "<=" as usize, 2, OP_LE);
  dslAddOp(lexPtr, ">=" as usize, 2, OP_GE);
  dslAddOp(lexPtr, "==" as usize, 2, OP_EQ);
  dslAddOp(lexPtr, "!=" as usize, 2, OP_NE);
  dslAddOp(lexPtr, "===" as usize, 3, OP_STRICT_EQ);
  dslAddOp(lexPtr, "!==" as usize, 3, OP_STRICT_NE);
  dslAddOp(lexPtr, "??" as usize, 2, OP_COALESCE);
  dslSetDefaultComments(lexPtr, 1);
  dslSetSingleQuoteIdent(lexPtr, 1);

  let tokCount: i32 = dslTokenize(lexPtr);
  let st: SysmlFmtState = ((stdAlloc(sizeof(SysmlFmtState))) as SysmlFmtState);
  st.out = out;
  st.srcPtr = srcPtr;
  st.srcLen = srcLen;
  st.indentWidth = iw;
  st.depth = 0;
  st.atLineStart = 1;
  st.hasContent = 0;
  st.prevKind = -1;
  st.prevEnd = 0;
  st.prevWasInlineComment = 0;

  let prevTokStart: i32 = 0;
  let ti: i32 = 0;
  while (ti < tokCount) {
    let tok: DslTok = ((dslTokAt(lexPtr, ti)) as DslTok);
    if (tok.kind == LEX_EOF) {
      emitGap(st, st.prevEnd, tok.start, true, false);
      break;
    }

    emitGap(st, st.prevEnd, tok.start, false, tok.kind == PUNC_RBRACE);

    if (tok.kind == PUNC_RBRACE) {
      if (st.prevKind == PUNC_LBRACE && st.atLineStart == 0) {
        if (st.depth > 0) st.depth -= 1;
        stdBufByte(st.out, 125);
        st.hasContent = 1;
        st.prevKind = PUNC_RBRACE;
        prevTokStart = tok.start;
        st.prevEnd = tok.end;
        st.prevWasInlineComment = 0;
        ti += 1;
        continue;
      }
      if (st.atLineStart == 0) emitNewline(st);
      if (st.depth > 0) st.depth -= 1;
      emitIndent(st);
      stdBufByte(st.out, 125);
      st.hasContent = 1;
      st.prevKind = PUNC_RBRACE;
      prevTokStart = tok.start;
      st.prevEnd = tok.end;
      st.prevWasInlineComment = 0;
      ti += 1;
      continue;
    }

    // Break line after `{`, `;`, or `}` before emitting normal tokens
    if (st.atLineStart == 0) {
      if (st.prevKind == PUNC_LBRACE || st.prevKind == PUNC_SEMI) {
        emitNewline(st);
      } else if (st.prevKind == PUNC_RBRACE) {
        let isContinuation: bool =
          tok.kind == PUNC_SEMI ||
          tok.kind == PUNC_COMMA ||
          tok.kind == PUNC_RPAREN ||
          sliceEqWord(srcPtr, tok.start, tok.end, "else" as ptr<u8>, 4) ||
          sliceEqWord(srcPtr, tok.start, tok.end, "until" as ptr<u8>, 5);
        if (!isContinuation) {
          emitNewline(st);
        }
      }
    }

    if (st.atLineStart != 0) {
      emitIndent(st);
    } else if (needSpaceBefore(st, tok.kind, tok.start, tok.end, prevTokStart)) {
      stdBufByte(st.out, 32);
    }

    stdBufSlice(st.out, srcPtr + (tok.start as usize), tok.end - tok.start);
    st.hasContent = 1;
    st.prevWasInlineComment = 0;
    if (tok.kind == PUNC_LBRACE) {
      st.depth += 1;
    }

    st.prevKind = tok.kind;
    prevTokStart = tok.start;
    st.prevEnd = tok.end;
    ti += 1;
  }

  let finalLen: i32 = stdBufLen(st.out);
  if (finalLen > 0 && st.atLineStart == 0) {
    stdBufByte(st.out, 10);
  }
  return st.out;
}
