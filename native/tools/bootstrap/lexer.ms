// SPDX-License-Identifier: AGPL-3.0-or-later
import { s0Alloc } from "./arena";
import { classifyGeneratedKeyword } from "../../packages/compiler/gen/stage0-grammar";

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
export const TK_FOR: i32 = 28;
export const TK_IR: i32 = 29;
export const TK_JUMP: i32 = 43;
export const TK_SWITCH: i32 = 44;
export const TK_CASE: i32 = 45;
export const TK_DEFAULT: i32 = 46;
export const TK_IN: i32 = 47;
export const TK_IS: i32 = 48;
export const TK_NULL: i32 = 49;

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
export const TK_CARET: i32 = 72;     // ^
export const TK_STAREQ: i32 = 73;    // *=
export const TK_SLASHEQ: i32 = 74;   // /=
export const TK_PERCENTEQ: i32 = 75; // %=
export const TK_AMPEQ: i32 = 76;     // &=
export const TK_PIPEEQ: i32 = 77;    // |=
export const TK_CARETEQ: i32 = 78;   // ^=
export const TK_PLUSPLUS: i32 = 79;  // ++
export const TK_MINUSMINUS: i32 = 80;// --
export const TK_DOTDOT: i32 = 81;    // ..
export const TK_QMARK_DOT: i32 = 82; // ?.
export const TK_QMARK_QMARK: i32 = 83;// ??
export const TK_DOTDOTDOT: i32 = 84; // ...
export const TK_ARROW: i32 = 85;     // =>
export const TK_DOTDOT_EQ: i32 = 86; // ..=
export const TK_TMPL_HEAD: i32 = 87; // `...${
export const TK_TMPL_MID: i32 = 88;  // }...${
export const TK_TMPL_TAIL: i32 = 89; // }...`

export const TOK_SIZE: i32 = 48;

@reference
export struct Token {
  kind: i32;
  ptr: usize;
  len: i32;
  intVal: i32;
  floatVal: f64;
  line: i32;
  col: i32;
  intVal64: i64;
}

@reference
export struct TokenStream {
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

function classifyIdent(ptr: usize, len: i32): i32 {
  if (len == 8 && load<u8>(ptr) == 102 && load<u8>(ptr + 1) == 117 && load<u8>(ptr + 2) == 110 && load<u8>(ptr + 3) == 99 && load<u8>(ptr + 4) == 116 && load<u8>(ptr + 5) == 105 && load<u8>(ptr + 6) == 111 && load<u8>(ptr + 7) == 110) return TK_FN;
  if (len == 4 && load<u8>(ptr) == 110 && load<u8>(ptr + 1) == 117 && load<u8>(ptr + 2) == 108 && load<u8>(ptr + 3) == 108) return TK_NULL;
  return classifyGeneratedKeyword(ptr, len);
}

export function tokenize(srcPtr: usize, srcLen: i32): usize {
  let maxTokens = (srcLen + 2);
  let tokensPtr = s0Alloc(maxTokens * TOK_SIZE);
  let count = 0;

  let i = 0;
  let line = 1;
  let col = 1;
  let tmplStack = s0Alloc(64); // up to 16 nested template strings
  let tmplTop: i32 = 0;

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
      let val64: i64 = 0 as i64;
      let isFloat = false;
      let fval: f64 = 0.0;
      if (c == 48 && i + 1 < srcLen && ((load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 120 || (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 88)) {
        i += 2;
        while (i < srcLen && isHexDigit(load<u8>(srcPtr + (i as usize)) as i32)) {
          val64 = (val64 << (4 as i64)) | (hexVal(load<u8>(srcPtr + (i as usize)) as i32) as i64);
          i += 1;
        }
      } else {
        while (i < srcLen && isDigit(load<u8>(srcPtr + (i as usize)) as i32)) {
          let d = (load<u8>(srcPtr + (i as usize)) as i32) - 48;
          val64 = val64 * (10 as i64) + (d as i64);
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
              fval = ((fval * 0.1) if expNeg else (fval * 10.0));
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
        tok.intVal = val64 as i32;
        tok.intVal64 = val64;
      }
      col += len;
      count += 1;
      continue;
    }

    // Char literal 'a', '\n', '\''
    if (c == 39) {
      let tokCol = col;
      let start = i;
      i += 1;
      col += 1;
      let chVal: i32 = 0;
      if (i < srcLen) {
        let b0 = load<u8>(srcPtr + (i as usize)) as i32;
        if (b0 == 92 && i + 1 < srcLen) {
          let esc = load<u8>(srcPtr + ((i + 1) as usize)) as i32;
          if (esc == 110) chVal = 10;
          else if (esc == 114) chVal = 13;
          else if (esc == 116) chVal = 9;
          else if (esc == 48) chVal = 0;
          else chVal = esc;
          i += 2;
          col += 2;
        } else {
          chVal = b0;
          i += 1;
          col += 1;
        }
      }
      if (i < srcLen && (load<u8>(srcPtr + (i as usize)) as i32) == 39) {
        i += 1;
        col += 1;
      }
      let tok = changetype<Token>(tokensPtr + ((count * TOK_SIZE) as usize));
      tok.kind = TK_INT;
      tok.ptr = srcPtr + (start as usize);
      tok.len = i - start;
      tok.intVal = chVal;
      tok.intVal64 = chVal as i64;
      tok.line = line;
      tok.col = tokCol;
      count += 1;
      continue;
    }

    // String literal "..."
    if (c == 34) {
      i += 1;
      col += 1;
      let start = i;
      let hasEsc = false;
      while (i < srcLen) {
        let ch = load<u8>(srcPtr + (i as usize)) as i32;
        if (ch == 92 && i + 1 < srcLen) {
          hasEsc = true;
          i += 2;
          col += 2;
          continue;
        }
        if (ch == 34) break;
        i += 1;
        col += 1;
      }
      tok.kind = TK_STR;
      let rawLen = i - start;
      if (hasEsc) {
        let decPtr = s0Alloc(rawLen + 1);
        let ri = 0;
        let wi = 0;
        while (ri < rawLen) {
          let ch = load<u8>(srcPtr + ((start + ri) as usize)) as i32;
          if (ch == 92 && ri + 1 < rawLen) {
            let esc = load<u8>(srcPtr + ((start + ri + 1) as usize)) as i32;
            let outCh = esc;
            if (esc == 110) outCh = 10;       // \n
            else if (esc == 116) outCh = 9;   // \t
            else if (esc == 114) outCh = 13;  // \r
            else if (esc == 34) outCh = 34;   // \"
            else if (esc == 92) outCh = 92;   // \\
            else if (esc == 48) outCh = 0;    // \0
            store<u8>(decPtr + (wi as usize), outCh as u8);
            wi += 1;
            ri += 2;
          } else {
            store<u8>(decPtr + (wi as usize), ch as u8);
            wi += 1;
            ri += 1;
          }
        }
        tok.ptr = decPtr;
        tok.len = wi;
      } else {
        tok.ptr = srcPtr + (start as usize);
        tok.len = rawLen;
      }
      if (i < srcLen) {
        i += 1;
        col += 1;
      }
      count += 1;
      continue;
    }

    // Template string literal `...` or `...${expr}...` (also continuation after `}` when inside template)
    let isTmplCont: bool = c == 125 && tmplTop > 0 && load<i32>(tmplStack + (((tmplTop - 1) * 4) as usize)) == 0;
    if (c == 96 || isTmplCont) {
      let isOpen = c == 96;
      let tokLine = line;
      let tokCol = col;
      i += 1;
      col += 1;
      let start = i;
      let hasEsc = false;
      let foundInterp = false;
      while (i < srcLen) {
        let ch = load<u8>(srcPtr + (i as usize)) as i32;
        if (ch == 92 && i + 1 < srcLen) {
          hasEsc = true;
          let nxt = load<u8>(srcPtr + ((i + 1) as usize)) as i32;
          if (nxt == 10) { line += 1; col = 1; } else { col += 2; }
          i += 2;
          continue;
        }
        if (ch == 96) break;
        if (ch == 36 && i + 1 < srcLen && (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 123) {
          foundInterp = true;
          break;
        }
        if (ch == 10) { line += 1; col = 1; } else { col += 1; }
        i += 1;
      }
      let rawLen = i - start;
      let outPtr = srcPtr + (start as usize);
      let outLen = rawLen;
      if (hasEsc) {
        let decPtr = s0Alloc(rawLen + 1);
        let ri = 0;
        let wi = 0;
        while (ri < rawLen) {
          let ch = load<u8>(srcPtr + ((start + ri) as usize)) as i32;
          if (ch == 92 && ri + 1 < rawLen) {
            let esc = load<u8>(srcPtr + ((start + ri + 1) as usize)) as i32;
            let outCh = esc;
            if (esc == 110) outCh = 10;
            else if (esc == 116) outCh = 9;
            else if (esc == 114) outCh = 13;
            else if (esc == 34) outCh = 34;
            else if (esc == 96) outCh = 96;
            else if (esc == 36) outCh = 36;
            else if (esc == 92) outCh = 92;
            else if (esc == 48) outCh = 0;
            store<u8>(decPtr + (wi as usize), outCh as u8);
            wi += 1;
            ri += 2;
          } else {
            store<u8>(decPtr + (wi as usize), ch as u8);
            wi += 1;
            ri += 1;
          }
        }
        outPtr = decPtr;
        outLen = wi;
      }
      let tTok = changetype<Token>(tokensPtr + ((count * TOK_SIZE) as usize));
      tTok.ptr = outPtr;
      tTok.len = outLen;
      tTok.line = tokLine;
      tTok.col = tokCol;
      if (foundInterp) {
        i += 2;
        col += 2;
        if (isOpen) {
          tTok.kind = TK_TMPL_HEAD;
          if (tmplTop < 16) {
            store<i32>(tmplStack + ((tmplTop * 4) as usize), 0);
            tmplTop += 1;
          }
        } else {
          tTok.kind = TK_TMPL_MID;
        }
      } else {
        if (i < srcLen) { i += 1; col += 1; }
        if (isOpen) {
          tTok.kind = TK_STR;
        } else {
          tTok.kind = TK_TMPL_TAIL;
          tmplTop -= 1;
        }
      }
      count += 1;
      continue;
    }

    // Multi-char and single-char operators / punctuation
    let c2 = ((load<u8>(srcPtr + ((i + 1) as usize)) as i32) if i + 1 < srcLen else 0);
    tok.ptr = srcPtr + (i as usize);
    tok.len = 1;

    if (c == 61 && c2 == 62) { tok.kind = TK_ARROW; tok.len = 2; i += 2; col += 2; }
    else if (c == 61 && c2 == 61) { tok.kind = TK_EQEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 33 && c2 == 61) { tok.kind = TK_NEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 60 && c2 == 61) { tok.kind = TK_LTE; tok.len = 2; i += 2; col += 2; }
    else if (c == 62 && c2 == 61) { tok.kind = TK_GTE; tok.len = 2; i += 2; col += 2; }
    else if (c == 60 && c2 == 60) { tok.kind = TK_SHL; tok.len = 2; i += 2; col += 2; }
    else if (c == 62 && c2 == 62) { tok.kind = TK_SHR; tok.len = 2; i += 2; col += 2; }
    else if (c == 38 && c2 == 38) { tok.kind = TK_ANDAND; tok.len = 2; i += 2; col += 2; }
    else if (c == 124 && c2 == 124) { tok.kind = TK_OROR; tok.len = 2; i += 2; col += 2; }
    else if (c == 43 && c2 == 61) { tok.kind = TK_PLUSEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 45 && c2 == 61) { tok.kind = TK_MINUSEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 43 && c2 == 43) { tok.kind = TK_PLUSPLUS; tok.len = 2; i += 2; col += 2; }
    else if (c == 45 && c2 == 45) { tok.kind = TK_MINUSMINUS; tok.len = 2; i += 2; col += 2; }
    else if (c == 42 && c2 == 61) { tok.kind = TK_STAREQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 47 && c2 == 61) { tok.kind = TK_SLASHEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 37 && c2 == 61) { tok.kind = TK_PERCENTEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 38 && c2 == 61) { tok.kind = TK_AMPEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 124 && c2 == 61) { tok.kind = TK_PIPEEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 94 && c2 == 61) { tok.kind = TK_CARETEQ; tok.len = 2; i += 2; col += 2; }
    else if (c == 46 && c2 == 46 && i + 2 < srcLen && load<u8>(srcPtr + ((i + 2) as usize)) == 46) { tok.kind = TK_DOTDOTDOT; tok.len = 3; i += 3; col += 3; }
    else if (c == 46 && c2 == 46 && i + 2 < srcLen && load<u8>(srcPtr + ((i + 2) as usize)) == 61) { tok.kind = TK_DOTDOT_EQ; tok.len = 3; i += 3; col += 3; }
    else if (c == 46 && c2 == 46) { tok.kind = TK_DOTDOT; tok.len = 2; i += 2; col += 2; }
    else if (c == 63 && c2 == 46) { tok.kind = TK_QMARK_DOT; tok.len = 2; i += 2; col += 2; }
    else if (c == 63 && c2 == 63) { tok.kind = TK_QMARK_QMARK; tok.len = 2; i += 2; col += 2; }
    else if (c == 40) { tok.kind = TK_LPAREN; i += 1; col += 1; }
    else if (c == 41) { tok.kind = TK_RPAREN; i += 1; col += 1; }
    else if (c == 123) {
      if (tmplTop > 0) {
        let dSlot = tmplStack + (((tmplTop - 1) * 4) as usize);
        store<i32>(dSlot, load<i32>(dSlot) + 1);
      }
      tok.kind = TK_LBRACE; i += 1; col += 1;
    }
    else if (c == 125) {
      if (tmplTop > 0) {
        let dSlot = tmplStack + (((tmplTop - 1) * 4) as usize);
        store<i32>(dSlot, load<i32>(dSlot) - 1);
      }
      tok.kind = TK_RBRACE; i += 1; col += 1;
    }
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
    else if (c == 94) { tok.kind = TK_CARET; i += 1; col += 1; }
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

  let streamPtr = s0Alloc(sizeof(TokenStream));
  let stream = changetype<TokenStream>(streamPtr);
  stream.tokensPtr = tokensPtr;
  stream.count = count;
  stream.pos = 0;
  return streamPtr;
}
