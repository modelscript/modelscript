// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "./arena";

// Token kinds
export const TK_EOF: i32 = 0;
export const TK_IDENT: i32 = 1;
export const TK_INT: i32 = 2;
export const TK_STR: i32 = 3;
export const TK_FLOAT: i32 = 4;

// Keywords
export const TK_FN: i32 = 10;       // fn | function
export const TK_STRUCT: i32 = 11;   // struct | class
export const TK_LET: i32 = 12;      // let | const
export const TK_IF: i32 = 13;
export const TK_ELSE: i32 = 14;
export const TK_WHILE: i32 = 15;
export const TK_RETURN: i32 = 16;
export const TK_TRUE: i32 = 17;
export const TK_FALSE: i32 = 18;
export const TK_AS: i32 = 19;
export const TK_EXPORT: i32 = 20;
export const TK_IMPORT: i32 = 21;
export const TK_FROM: i32 = 22;
export const TK_DECLARE: i32 = 23;
export const TK_BREAK: i32 = 24;
export const TK_CONTINUE: i32 = 25;
export const TK_METACLASS: i32 = 26;
export const TK_ENTITY: i32 = 27;

// Punctuation
export const TK_LPAREN: i32 = 30;
export const TK_RPAREN: i32 = 31;
export const TK_LBRACE: i32 = 32;
export const TK_RBRACE: i32 = 33;
export const TK_LBRACKET: i32 = 34;
export const TK_RBRACKET: i32 = 35;
export const TK_COMMA: i32 = 36;
export const TK_COLON: i32 = 37;
export const TK_SEMI: i32 = 38;
export const TK_DOT: i32 = 39;
export const TK_AT: i32 = 40;
export const TK_QUESTION: i32 = 41;

// Operators
export const TK_PLUS: i32 = 50;
export const TK_MINUS: i32 = 51;
export const TK_STAR: i32 = 52;
export const TK_SLASH: i32 = 53;
export const TK_PERCENT: i32 = 54;
export const TK_EQ: i32 = 55;        // =
export const TK_EQEQ: i32 = 56;      // ==
export const TK_NEQ: i32 = 57;       // !=
export const TK_LT: i32 = 58;        // <
export const TK_LTE: i32 = 59;       // <=
export const TK_GT: i32 = 60;        // >
export const TK_GTE: i32 = 61;       // >=
export const TK_ANDAND: i32 = 62;    // &&
export const TK_OROR: i32 = 63;      // ||
export const TK_AMP: i32 = 64;       // &
export const TK_PIPE: i32 = 65;      // |
export const TK_SHL: i32 = 66;       // <<
export const TK_SHR: i32 = 67;       // >>
export const TK_TILDE: i32 = 68;     // ~
export const TK_BANG: i32 = 69;      // !
export const TK_PLUSEQ: i32 = 70;    // +=
export const TK_MINUSEQ: i32 = 71;   // -=

export const TOK_SIZE: i32 = 32;

@unmanaged
export class Token {
  kind: i32;
  ptr: usize;
  len: i32;
  intVal: i32;
  floatVal: f64;
  line: i32;
  col: i32;
}

@unmanaged
export class TokenStream {
  tokensPtr: usize;
  count: i32;
  pos: i32;
}

function isAlpha(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

function isDigit(c: i32): bool {
  return c >= 48 && c <= 57;
}

function isHexDigit(c: i32): bool {
  return isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function hexVal(c: i32): i32 {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return 10 + (c - 65);
  return 10 + (c - 97);
}

function lexMatchLit(ptr: usize, len: i32, c0: i32, c1: i32, c2: i32, c3: i32, c4: i32, c5: i32, c6: i32, c7: i32, targetLen: i32): bool {
  if (len != targetLen) return false;
  if (targetLen > 0 && load<u8>(ptr) != (c0 as u8)) return false;
  if (targetLen > 1 && load<u8>(ptr + 1) != (c1 as u8)) return false;
  if (targetLen > 2 && load<u8>(ptr + 2) != (c2 as u8)) return false;
  if (targetLen > 3 && load<u8>(ptr + 3) != (c3 as u8)) return false;
  if (targetLen > 4 && load<u8>(ptr + 4) != (c4 as u8)) return false;
  if (targetLen > 5 && load<u8>(ptr + 5) != (c5 as u8)) return false;
  if (targetLen > 6 && load<u8>(ptr + 6) != (c6 as u8)) return false;
  if (targetLen > 7 && load<u8>(ptr + 7) != (c7 as u8)) return false;
  return true;
}

function classifyIdent(ptr: usize, len: i32): i32 {
  // fn, if, as
  if (lexMatchLit(ptr, len, 102, 110, 0, 0, 0, 0, 0, 0, 2)) return TK_FN;
  if (lexMatchLit(ptr, len, 105, 102, 0, 0, 0, 0, 0, 0, 2)) return TK_IF;
  if (lexMatchLit(ptr, len, 97, 115, 0, 0, 0, 0, 0, 0, 2)) return TK_AS;
  // let
  if (lexMatchLit(ptr, len, 108, 101, 116, 0, 0, 0, 0, 0, 3)) return TK_LET;
  // else, true, from
  if (lexMatchLit(ptr, len, 101, 108, 115, 101, 0, 0, 0, 0, 4)) return TK_ELSE;
  if (lexMatchLit(ptr, len, 116, 114, 117, 101, 0, 0, 0, 0, 4)) return TK_TRUE;
  if (lexMatchLit(ptr, len, 102, 114, 111, 109, 0, 0, 0, 0, 4)) return TK_FROM;
  // const, class, while, false, break
  if (lexMatchLit(ptr, len, 99, 111, 110, 115, 116, 0, 0, 0, 5)) return TK_LET;
  if (lexMatchLit(ptr, len, 99, 108, 97, 115, 115, 0, 0, 0, 5)) return TK_STRUCT;
  if (lexMatchLit(ptr, len, 119, 104, 105, 108, 101, 0, 0, 0, 5)) return TK_WHILE;
  if (lexMatchLit(ptr, len, 102, 97, 108, 115, 101, 0, 0, 0, 5)) return TK_FALSE;
  if (lexMatchLit(ptr, len, 98, 114, 101, 97, 107, 0, 0, 0, 5)) return TK_BREAK;
  // struct, return, export, import, entity
  if (lexMatchLit(ptr, len, 115, 116, 114, 117, 99, 116, 0, 0, 6)) return TK_STRUCT;
  if (lexMatchLit(ptr, len, 114, 101, 116, 117, 114, 110, 0, 0, 6)) return TK_RETURN;
  if (lexMatchLit(ptr, len, 101, 120, 112, 111, 114, 116, 0, 0, 6)) return TK_EXPORT;
  if (lexMatchLit(ptr, len, 105, 109, 112, 111, 114, 116, 0, 0, 6)) return TK_IMPORT;
  if (lexMatchLit(ptr, len, 101, 110, 116, 105, 116, 121, 0, 0, 6)) return TK_ENTITY;
  // declare
  if (lexMatchLit(ptr, len, 100, 101, 99, 108, 97, 114, 101, 0, 7)) return TK_DECLARE;
  // function, continue
  if (lexMatchLit(ptr, len, 102, 117, 110, 99, 116, 105, 111, 110, 8)) return TK_FN;
  if (lexMatchLit(ptr, len, 99, 111, 110, 116, 105, 110, 117, 101, 8)) return TK_CONTINUE;
  // metaclass (9 chars)
  if (
    len == 9 &&
    load<u8>(ptr) == 109 &&
    load<u8>(ptr + 1) == 101 &&
    load<u8>(ptr + 2) == 116 &&
    load<u8>(ptr + 3) == 97 &&
    load<u8>(ptr + 4) == 99 &&
    load<u8>(ptr + 5) == 108 &&
    load<u8>(ptr + 6) == 97 &&
    load<u8>(ptr + 7) == 115 &&
    load<u8>(ptr + 8) == 115
  ) {
    return TK_METACLASS;
  }
  return TK_IDENT;
}

export function tokenize(srcPtr: usize, srcLen: i32): usize {
  let maxTokens = (srcLen + 2);
  let tokensPtr = alloc(maxTokens * TOK_SIZE);
  let count = 0;

  let i = 0;
  let line = 1;
  let col = 1;

  while (i < srcLen) {
    let c = load<u8>(srcPtr + (i as usize)) as i32;

    // Whitespace
    if (c == 32 || c == 9 || c == 13) {
      i += 1;
      col += 1;
      continue;
    }
    if (c == 10) {
      i += 1;
      line += 1;
      col = 1;
      continue;
    }

    // Line comment //
    if (c == 47 && i + 1 < srcLen && (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 47) {
      i += 2;
      while (i < srcLen && (load<u8>(srcPtr + (i as usize)) as i32) != 10) {
        i += 1;
      }
      continue;
    }

    // Block comment /* ... */
    if (c == 47 && i + 1 < srcLen && (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 42) {
      i += 2;
      col += 2;
      while (i + 1 < srcLen) {
        let cur = load<u8>(srcPtr + (i as usize)) as i32;
        let nxt = load<u8>(srcPtr + ((i + 1) as usize)) as i32;
        if (cur == 42 && nxt == 47) {
          i += 2;
          col += 2;
          break;
        }
        if (cur == 10) {
          line += 1;
          col = 1;
        } else {
          col += 1;
        }
        i += 1;
      }
      continue;
    }

    let tokPtr = tokensPtr + ((count * TOK_SIZE) as usize);
    let tok = changetype<Token>(tokPtr);
    tok.line = line;
    tok.col = col;

    // Identifier / keyword
    if (isAlpha(c)) {
      let start = i;
      while (i < srcLen) {
        let ch = load<u8>(srcPtr + (i as usize)) as i32;
        if (!isAlpha(ch) && !isDigit(ch)) break;
        i += 1;
      }
      let len = i - start;
      tok.ptr = srcPtr + (start as usize);
      tok.len = len;
      tok.kind = classifyIdent(tok.ptr, len);
      col += len;
      count += 1;
      continue;
    }

    // Integer or Float literal (decimal, float, or 0x hex)
    if (isDigit(c)) {
      let start = i;
      let val = 0;
      let isFloat = false;
      let fval: f64 = 0.0;
      if (c == 48 && i + 1 < srcLen && ((load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 120 || (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 88)) {
        i += 2;
        while (i < srcLen && isHexDigit(load<u8>(srcPtr + (i as usize)) as i32)) {
          val = (val << 4) | hexVal(load<u8>(srcPtr + (i as usize)) as i32);
          i += 1;
        }
      } else {
        while (i < srcLen && isDigit(load<u8>(srcPtr + (i as usize)) as i32)) {
          let d = (load<u8>(srcPtr + (i as usize)) as i32) - 48;
          val = val * 10 + d;
          fval = fval * 10.0 + (d as f64);
          i += 1;
        }
        // Fractional part `.digits`
        if (i + 1 < srcLen && (load<u8>(srcPtr + (i as usize)) as i32) == 46 && isDigit(load<u8>(srcPtr + ((i + 1) as usize)) as i32)) {
          isFloat = true;
          i += 1;
          let scale: f64 = 0.1;
          while (i < srcLen && isDigit(load<u8>(srcPtr + (i as usize)) as i32)) {
            let d = (load<u8>(srcPtr + (i as usize)) as i32) - 48;
            fval = fval + (d as f64) * scale;
            scale = scale * 0.1;
            i += 1;
          }
        }
        // Exponent part `e[+-]?digits`
        if (i < srcLen) {
          let ec = load<u8>(srcPtr + (i as usize)) as i32;
          if (ec == 101 || ec == 69) {
            isFloat = true;
            i += 1;
            let expNeg = false;
            if (i < srcLen) {
              let sc = load<u8>(srcPtr + (i as usize)) as i32;
              if (sc == 45) { expNeg = true; i += 1; }
              else if (sc == 43) { i += 1; }
            }
            let expVal = 0;
            while (i < srcLen && isDigit(load<u8>(srcPtr + (i as usize)) as i32)) {
              expVal = expVal * 10 + ((load<u8>(srcPtr + (i as usize)) as i32) - 48);
              i += 1;
            }
            let k = 0;
            while (k < expVal) {
              fval = expNeg ? (fval * 0.1) : (fval * 10.0);
              k += 1;
            }
          }
        }
      }
      let len = i - start;
      tok.ptr = srcPtr + (start as usize);
      tok.len = len;
      if (isFloat) {
        tok.kind = TK_FLOAT;
        tok.floatVal = fval;
      } else {
        tok.kind = TK_INT;
        tok.intVal = val;
      }
      col += len;
      count += 1;
      continue;
    }

    // String literal "..."
    if (c == 34) {
      i += 1;
      col += 1;
      let start = i;
      while (i < srcLen) {
        let ch = load<u8>(srcPtr + (i as usize)) as i32;
        if (ch == 92 && i + 1 < srcLen) {
          i += 2;
          col += 2;
          continue;
        }
        if (ch == 34) break;
        i += 1;
        col += 1;
      }
      tok.kind = TK_STR;
      tok.ptr = srcPtr + (start as usize);
      tok.len = i - start;
      if (i < srcLen) {
        i += 1;
        col += 1;
      }
      count += 1;
      continue;
    }

    // Multi-char and single-char operators / punctuation
    let c2 = i + 1 < srcLen ? (load<u8>(srcPtr + ((i + 1) as usize)) as i32) : 0;
    tok.ptr = srcPtr + (i as usize);
    tok.len = 1;

    if (c == 61 && c2 == 61) { tok.kind = TK_EQEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 33 && c2 == 61) { tok.kind = TK_NEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 60 && c2 == 61) { tok.kind = TK_LTE; tok.len = 2; i += 2; col += 2; }
    else if (c == 62 && c2 == 61) { tok.kind = TK_GTE; tok.len = 2; i += 2; col += 2; }
    else if (c == 60 && c2 == 60) { tok.kind = TK_SHL; tok.len = 2; i += 2; col += 2; }
    else if (c == 62 && c2 == 62) { tok.kind = TK_SHR; tok.len = 2; i += 2; col += 2; }
    else if (c == 38 && c2 == 38) { tok.kind = TK_ANDAND; tok.len = 2; i += 2; col += 2; }
    else if (c == 124 && c2 == 124) { tok.kind = TK_OROR; tok.len = 2; i += 2; col += 2; }
    else if (c == 43 && c2 == 61) { tok.kind = TK_PLUSEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 45 && c2 == 61) { tok.kind = TK_MINUSEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 40) { tok.kind = TK_LPAREN; i += 1; col += 1; }
    else if (c == 41) { tok.kind = TK_RPAREN; i += 1; col += 1; }
    else if (c == 123) { tok.kind = TK_LBRACE; i += 1; col += 1; }
    else if (c == 125) { tok.kind = TK_RBRACE; i += 1; col += 1; }
    else if (c == 91) { tok.kind = TK_LBRACKET; i += 1; col += 1; }
    else if (c == 93) { tok.kind = TK_RBRACKET; i += 1; col += 1; }
    else if (c == 44) { tok.kind = TK_COMMA; i += 1; col += 1; }
    else if (c == 58) { tok.kind = TK_COLON; i += 1; col += 1; }
    else if (c == 59) { tok.kind = TK_SEMI; i += 1; col += 1; }
    else if (c == 46) { tok.kind = TK_DOT; i += 1; col += 1; }
    else if (c == 64) { tok.kind = TK_AT; i += 1; col += 1; }
    else if (c == 63) { tok.kind = TK_QUESTION; i += 1; col += 1; }
    else if (c == 43) { tok.kind = TK_PLUS; i += 1; col += 1; }
    else if (c == 45) { tok.kind = TK_MINUS; i += 1; col += 1; }
    else if (c == 42) { tok.kind = TK_STAR; i += 1; col += 1; }
    else if (c == 47) { tok.kind = TK_SLASH; i += 1; col += 1; }
    else if (c == 37) { tok.kind = TK_PERCENT; i += 1; col += 1; }
    else if (c == 61) { tok.kind = TK_EQ; i += 1; col += 1; }
    else if (c == 60) { tok.kind = TK_LT; i += 1; col += 1; }
    else if (c == 62) { tok.kind = TK_GT; i += 1; col += 1; }
    else if (c == 38) { tok.kind = TK_AMP; i += 1; col += 1; }
    else if (c == 124) { tok.kind = TK_PIPE; i += 1; col += 1; }
    else if (c == 126) { tok.kind = TK_TILDE; i += 1; col += 1; }
    else if (c == 33) { tok.kind = TK_BANG; i += 1; col += 1; }
    else {
      // Skip unknown byte gracefully
      i += 1;
      col += 1;
      continue;
    }
    count += 1;
  }

  // EOF token
  let eofTok = changetype<Token>(tokensPtr + ((count * TOK_SIZE) as usize));
  eofTok.kind = TK_EOF;
  eofTok.line = line;
  eofTok.col = col;
  count += 1;

  let streamPtr = alloc(16);
  let stream = changetype<TokenStream>(streamPtr);
  stream.tokensPtr = tokensPtr;
  stream.count = count;
  stream.pos = 0;
  return streamPtr;
}
