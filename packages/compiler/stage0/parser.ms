// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, host_eprint, host_exit, printI32 } from "./arena";
import {
  AstNode,
  isSymBlockName,
  NK_ANNOTATION,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CALL,
  NK_CAST,
  NK_CLASS,
  NK_COALESCE,
  NK_COMP,
  NK_COMPTIME_IF,
  NK_CONTINUE,
  NK_DEFER,
  NK_ENTITY,
  NK_ENUM,
  NK_EXPR_STMT,
  NK_FIELD,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_FOR_IN,
  NK_FSTR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_IMPL,
  NK_IMPORT,
  NK_INDEX,
  NK_INT,
  NK_JUMP,
  NK_LABEL,
  NK_LAMBDA,
  NK_LET,
  NK_MACRO_FN,
  NK_MATCH,
  NK_MEMBER,
  NK_METACLASS,
  NK_NEWTYPE,
  NK_OPT_MEMBER,
  NK_PARAM,
  NK_PROGRAM,
  NK_PROP,
  NK_QUERY,
  NK_RANGE,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_SLICE,
  NK_SPREAD,
  NK_STR,
  NK_STRUCT,
  NK_SYM_BLOCK,
  NK_TERNARY,
  NK_TRAIT,
  NK_WITH,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
  appendChild,
  newNode,
} from "./ast";
import {
  TK_AMP,
  TK_AMPEQ,
  TK_ANDAND,
  TK_ARROW,
  TK_AS,
  TK_AT,
  TK_BANG,
  TK_BREAK,
  TK_CARET,
  TK_CARETEQ,
  TK_CASE,
  TK_COLON,
  TK_COMMA,
  TK_CONTINUE,
  TK_DECLARE,
  TK_DEFAULT,
  TK_DOT,
  TK_DOTDOT,
  TK_DOTDOTDOT,
  TK_ELSE,
  TK_ENTITY,
  TK_EOF,
  TK_EQ,
  TK_EQEQ,
  TK_EXPORT,
  TK_FALSE,
  TK_FLOAT,
  TK_FN,
  TK_FOR,
  TK_FROM,
  TK_GT,
  TK_GTE,
  TK_IDENT,
  TK_IF,
  TK_IMPORT,
  TK_IN,
  TK_INT,
  TK_IR,
  TK_JUMP,
  TK_LBRACE,
  TK_LBRACKET,
  TK_LET,
  TK_LPAREN,
  TK_LT,
  TK_LTE,
  TK_METACLASS,
  TK_MINUS,
  TK_MINUSEQ,
  TK_MINUSMINUS,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PERCENTEQ,
  TK_PIPE,
  TK_PIPEEQ,
  TK_PLUS,
  TK_PLUSEQ,
  TK_PLUSPLUS,
  TK_QMARK_DOT,
  TK_QMARK_QMARK,
  TK_QUESTION,
  TK_RBRACE,
  TK_RBRACKET,
  TK_RETURN,
  TK_RPAREN,
  TK_SEMI,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_SLASHEQ,
  TK_STAR,
  TK_STAREQ,
  TK_STR,
  TK_STRUCT,
  TK_SWITCH,
  TK_TILDE,
  TK_TRUE,
  TK_WHILE,
  Token,
  TokenStream,
  TOK_SIZE,
} from "./lexer";

function tokAt(streamPtr: usize, offset: i32): Token {
  let stream = changetype<TokenStream>(streamPtr);
  let idx = stream.pos + offset;
  if (idx >= stream.count) idx = stream.count - 1;
  if (idx < 0) idx = 0;
  return changetype<Token>(stream.tokensPtr + ((idx * TOK_SIZE) as usize));
}

function peek(streamPtr: usize): i32 {
  return tokAt(streamPtr, 0).kind;
}

function advance(streamPtr: usize): Token {
  let tok = tokAt(streamPtr, 0);
  let stream = changetype<TokenStream>(streamPtr);
  if (stream.pos + 1 < stream.count) {
    stream.pos += 1;
  }
  return tok;
}

function matchTok(streamPtr: usize, kind: i32): bool {
  if (peek(streamPtr) == kind) {
    advance(streamPtr);
    return true;
  }
  return false;
}

let parserRecoverMode: i32 = 0;
let lastErrLine: i32 = -1;
let lastErrCol: i32 = -1;

@unsafe
export function setParserRecoverMode(mode: i32): void {
  parserRecoverMode = mode;
  lastErrLine = -1;
  lastErrCol = -1;
}

@unsafe
function appendEprintInt(buf: usize, pos: i32, v: i32): i32 {
  if (v == 0) {
    store<u8>(buf + pos, 48);
    return pos + 1;
  }
  let tmp = alloc(16);
  let n = 0;
  let val = v;
  if (val < 0) val = -val;
  while (val > 0) {
    store<u8>(tmp + n, (48 + (val % 10)) as u8);
    val = val / 10;
    n += 1;
  }
  while (n > 0) {
    n -= 1;
    store<u8>(buf + pos, load<u8>(tmp + n));
    pos += 1;
  }
  return pos;
}

@unsafe
function syntaxError(tok: Token): void {
  if (parserRecoverMode != 0) {
    let ln = tok.line if tok.line > 0 else 1;
    let cl = tok.col if tok.col > 0 else 1;
    if (ln == lastErrLine && cl == lastErrCol) return;
    lastErrLine = ln;
    lastErrCol = cl;
    let eb = alloc(256);
    let ep = 0;
    let tokSpan = tok.len if tok.len > 0 else 1;
    ep = appendEprintInt(eb, ep, ln);
    store<u8>(eb + ep, 58); ep += 1; // ':'
    ep = appendEprintInt(eb, ep, cl);
    store<u8>(eb + ep, 45); ep += 1; // '-'
    ep = appendEprintInt(eb, ep, ln);
    store<u8>(eb + ep, 58); ep += 1; // ':'
    ep = appendEprintInt(eb, ep, cl + tokSpan);
    // ": error: Unexpected '" = 21 bytes
    store<u8>(eb + ep + 0, 58); store<u8>(eb + ep + 1, 32);
    store<u8>(eb + ep + 2, 101); store<u8>(eb + ep + 3, 114); store<u8>(eb + ep + 4, 114); store<u8>(eb + ep + 5, 111); store<u8>(eb + ep + 6, 114);
    store<u8>(eb + ep + 7, 58); store<u8>(eb + ep + 8, 32);
    store<u8>(eb + ep + 9, 85); store<u8>(eb + ep + 10, 110); store<u8>(eb + ep + 11, 101); store<u8>(eb + ep + 12, 120);
    store<u8>(eb + ep + 13, 112); store<u8>(eb + ep + 14, 101); store<u8>(eb + ep + 15, 99); store<u8>(eb + ep + 16, 116);
    store<u8>(eb + ep + 17, 101); store<u8>(eb + ep + 18, 100); store<u8>(eb + ep + 19, 32); store<u8>(eb + ep + 20, 39);
    ep += 21;
    let tlen = tok.len if tok.len < 32 else 32;
    let ti = 0;
    while (ti < tlen) {
      store<u8>(eb + ep, load<u8>(tok.ptr + ti));
      ep += 1;
      ti += 1;
    }
    store<u8>(eb + ep, 39); ep += 1;
    store<u8>(eb + ep, 10); ep += 1;
    host_eprint(eb, ep);
    return;
  }
  // Print "ERR line:col\n"
  printI32(tok.line);
  let colon = 58;
  // Minimal error report via host_eprint on token slice if available
  if (tok.ptr != 0 && tok.len > 0) {
    host_eprint(tok.ptr, tok.len);
  }
  let _c = colon;
  host_exit(1);
}

function expect(streamPtr: usize, kind: i32): Token {
  let tok = tokAt(streamPtr, 0);
  if (tok.kind != kind) {
    syntaxError(tok);
    if (parserRecoverMode != 0) {
      if (tokAt(streamPtr, 1).kind == kind) {
        advance(streamPtr);
        return advance(streamPtr);
      }
      let k = tok.kind;
      if (
        k == TK_RBRACE || k == TK_LBRACE || k == TK_SEMI || k == TK_RPAREN || k == TK_EOF ||
        k == TK_FN || k == TK_EXPORT || k == TK_STRUCT || k == TK_METACLASS ||
        k == TK_LET || k == TK_RETURN || k == TK_IF || k == TK_WHILE || k == TK_FOR
      ) {
        return tok;
      }
      return advance(streamPtr);
    }
  }
  return advance(streamPtr);
}

function parseType(streamPtr: usize): usize {
  let tok = expect(streamPtr, TK_IDENT);
  let nodePtr = newNode(NK_TYPE_NAMED, tok.line, tok.col);
  let node = changetype<AstNode>(nodePtr);
  node.namePtr = tok.ptr;
  node.nameLen = tok.len;
  if (matchTok(streamPtr, TK_LT)) {
    let arg = parseType(streamPtr);
    appendChild(nodePtr, arg);
    if (peek(streamPtr) == TK_SHR) {
      let shrTok = tokAt(streamPtr, 0);
      shrTok.kind = TK_GT;
      shrTok.len = 1;
    } else {
      expect(streamPtr, TK_GT);
    }
  }
  return nodePtr;
}

let lastExtPtr: usize = 0;
let lastExtLen: i32 = 0;
let lastAnnPtr: usize = 0;

@unsafe
function skipAnnotations(streamPtr: usize): i32 {
  let flags = 0;
  lastExtPtr = 0;
  lastExtLen = 0;
  lastAnnPtr = 0;
  while (matchTok(streamPtr, TK_AT)) {
    let nameTok = expect(streamPtr, TK_IDENT);
    let annPtr = newNode(NK_ANNOTATION, nameTok.line, nameTok.col);
    let ann = changetype<AstNode>(annPtr);
    ann.namePtr = nameTok.ptr;
    ann.nameLen = nameTok.len;
    if (matchTok(streamPtr, TK_LPAREN)) {
      let depth = 1;
      let hasInt = false;
      let attrKeyPtr: usize = 0;
      let attrKeyLen: i32 = 0;
      let sawEq = false;
      while (depth > 0 && peek(streamPtr) != TK_EOF) {
        let tok = advance(streamPtr);
        if (tok.kind == TK_LPAREN) depth += 1;
        else if (tok.kind == TK_RPAREN) depth -= 1;
        else if (tok.kind == TK_IDENT && depth == 1 && !sawEq) {
          attrKeyPtr = tok.ptr;
          attrKeyLen = tok.len;
        } else if (tok.kind == TK_EQ && depth == 1 && attrKeyPtr != 0) {
          sawEq = true;
        } else if (tok.kind == TK_STR) {
          if (sawEq && attrKeyPtr != 0) {
            let ap = newNode(NK_PROP, tok.line, tok.col);
            let aNode = changetype<AstNode>(ap);
            aNode.namePtr = attrKeyPtr;
            aNode.nameLen = attrKeyLen;
            aNode.extPtr = tok.ptr;
            aNode.extLen = tok.len;
            appendChild(annPtr, ap);
            attrKeyPtr = 0; attrKeyLen = 0; sawEq = false;
          } else {
            // Last string literal in @external("env", "name") is the import name
            lastExtPtr = tok.ptr;
            lastExtLen = tok.len;
            ann.extPtr = tok.ptr;
            ann.extLen = tok.len;
          }
        } else if (tok.kind == TK_INT && !hasInt) {
          ann.intVal = tok.intVal;
          hasInt = true;
        } else if (tok.kind == TK_COMMA) {
          attrKeyPtr = 0; attrKeyLen = 0; sawEq = false;
        }
      }
    }
    ann.next = lastAnnPtr;
    lastAnnPtr = annPtr;
    flags = flags | 1;
  }
  return flags;
}

@unsafe
function tokIsWord(tok: Token, a: u8, b: u8, c: u8, d: u8, e: u8, f: u8, n: i32): bool {
  if (tok.len != n) return false;
  if (n >= 1 && load<u8>(tok.ptr) != a) return false;
  if (n >= 2 && load<u8>(tok.ptr + 1) != b) return false;
  if (n >= 3 && load<u8>(tok.ptr + 2) != c) return false;
  if (n >= 4 && load<u8>(tok.ptr + 3) != d) return false;
  if (n >= 5 && load<u8>(tok.ptr + 4) != e) return false;
  if (n >= 6 && load<u8>(tok.ptr + 5) != f) return false;
  return true;
}

function parseFromQuery(streamPtr: usize): usize {
  let tok = advance(streamPtr); // 'from'
  let vTok = expect(streamPtr, TK_IDENT);
  expect(streamPtr, TK_IN);
  let srcExpr = parseExpr(streamPtr);
  let qPtr = newNode(NK_QUERY, tok.line, tok.col);
  let q = changetype<AstNode>(qPtr);
  q.namePtr = vTok.ptr;
  q.nameLen = vTok.len;
  q.left = srcExpr;

  while (peek(streamPtr) != TK_EOF) {
    let ct = tokAt(streamPtr, 0);
    if (ct.kind != TK_IDENT) break;
    // select
    if (tokIsWord(ct, 115, 101, 108, 101, 99, 116, 6)) {
      advance(streamPtr);
      q.right = parseExpr(streamPtr);
      break;
    }
    // where
    if (tokIsWord(ct, 119, 104, 101, 114, 101, 0, 5)) {
      advance(streamPtr);
      let cl = newNode(NK_PROP, ct.line, ct.col);
      let cn = changetype<AstNode>(cl);
      cn.op = 1;
      cn.left = parseExpr(streamPtr);
      appendChild(qPtr, cl);
      continue;
    }
    // join <ident> in <expr> on <expr>
    if (tokIsWord(ct, 106, 111, 105, 110, 0, 0, 4)) {
      advance(streamPtr);
      let jVar = expect(streamPtr, TK_IDENT);
      expect(streamPtr, TK_IN);
      let jSrc = parseExpr(streamPtr);
      let onTok = expect(streamPtr, TK_IDENT);
      let jCond = parseExpr(streamPtr);
      let cl = newNode(NK_PROP, ct.line, ct.col);
      let cn = changetype<AstNode>(cl);
      cn.op = 2;
      cn.namePtr = jVar.ptr;
      cn.nameLen = jVar.len;
      cn.left = jSrc;
      cn.right = jCond;
      appendChild(qPtr, cl);
      continue;
    }
    // group by <expr> (into <ident>)?
    if (tokIsWord(ct, 103, 114, 111, 117, 112, 0, 5)) {
      advance(streamPtr);
      expect(streamPtr, TK_IDENT); // by
      let kExpr = parseExpr(streamPtr);
      let cl = newNode(NK_PROP, ct.line, ct.col);
      let cn = changetype<AstNode>(cl);
      cn.op = 3;
      cn.left = kExpr;
      if (tokAt(streamPtr, 0).kind == TK_IDENT && tokIsWord(tokAt(streamPtr, 0), 105, 110, 116, 111, 0, 0, 4)) {
        advance(streamPtr);
        let gTok = expect(streamPtr, TK_IDENT);
        cn.namePtr = gTok.ptr;
        cn.nameLen = gTok.len;
      }
      appendChild(qPtr, cl);
      continue;
    }
    // order by <expr> (asc|desc)?
    if (tokIsWord(ct, 111, 114, 100, 101, 114, 0, 5)) {
      advance(streamPtr);
      expect(streamPtr, TK_IDENT); // by
      let oExpr = parseExpr(streamPtr);
      let cl = newNode(NK_PROP, ct.line, ct.col);
      let cn = changetype<AstNode>(cl);
      cn.op = 4;
      cn.left = oExpr;
      if (tokAt(streamPtr, 0).kind == TK_IDENT && tokIsWord(tokAt(streamPtr, 0), 100, 101, 115, 99, 0, 0, 4)) {
        advance(streamPtr);
        cn.intVal = 1;
      } else if (tokAt(streamPtr, 0).kind == TK_IDENT && tokIsWord(tokAt(streamPtr, 0), 97, 115, 99, 0, 0, 0, 3)) {
        advance(streamPtr);
      }
      appendChild(qPtr, cl);
      continue;
    }
    // limit <expr>
    if (tokIsWord(ct, 108, 105, 109, 105, 116, 0, 5)) {
      advance(streamPtr);
      let cl = newNode(NK_PROP, ct.line, ct.col);
      let cn = changetype<AstNode>(cl);
      cn.op = 5;
      cn.left = parseExpr(streamPtr);
      appendChild(qPtr, cl);
      continue;
    }
    break;
  }
  return qPtr;
}

@unsafe
function isStage0PrimSuffix(t: Token): bool {
  if (t.kind != TK_IDENT) return false;
  let p = t.ptr;
  let l = t.len;
  if (l == 2) {
    let a = load<u8>(p);
    let b = load<u8>(p + 1);
    return (a == 105 || a == 117) && (b == 56);
  }
  if (l == 3) {
    let a = load<u8>(p);
    let b = load<u8>(p + 1);
    let c = load<u8>(p + 2);
    if (a == 102 && ((b == 51 && c == 50) || (b == 54 && c == 52))) return true;
    if ((a == 105 || a == 117) && ((b == 49 && c == 54) || (b == 51 && c == 50) || (b == 54 && c == 52))) return true;
  }
  if (l == 5 && load<u8>(p + 1) == 115 && load<u8>(p + 2) == 105 && load<u8>(p + 3) == 122 && load<u8>(p + 4) == 101) {
    let a = load<u8>(p);
    return a == 117 || a == 105;
  }
  return false;
}

@unsafe
function maybeWrapLitSuffix(streamPtr: usize, litTok: Token, litNode: usize): usize {
  let nxt = tokAt(streamPtr, 0);
  if (nxt.ptr == litTok.ptr + (litTok.len as usize) && isStage0PrimSuffix(nxt)) {
    advance(streamPtr);
    let ty = newNode(NK_IDENT, nxt.line, nxt.col);
    changetype<AstNode>(ty).namePtr = nxt.ptr;
    changetype<AstNode>(ty).nameLen = nxt.len;
    let cp = newNode(NK_CAST, litTok.line, litTok.col);
    changetype<AstNode>(cp).left = litNode;
    changetype<AstNode>(cp).typeNode = ty;
    return cp;
  }
  return litNode;
}

@unsafe
function parsePrimary(streamPtr: usize): usize {
  let tok = tokAt(streamPtr, 0);
  if (tok.kind == TK_FROM) {
    return parseFromQuery(streamPtr);
  }
  if (tok.kind == TK_IDENT && tok.len == 1 && load<u8>(tok.ptr) == 102 && tokAt(streamPtr, 1).kind == TK_STR) {
    advance(streamPtr);
    let sTok = advance(streamPtr);
    let n = newNode(NK_FSTR, tok.line, tok.col);
    let node = changetype<AstNode>(n);
    node.namePtr = sTok.ptr;
    node.nameLen = sTok.len;
    return n;
  }
  if (tok.kind == TK_IDENT && tokIsWord(tok, 113, 117, 101, 114, 121, 0, 5) && tokAt(streamPtr, 1).kind == TK_LBRACE) {
    advance(streamPtr);
    advance(streamPtr); // '{'
    let qPtr = newNode(NK_QUERY, tok.line, tok.col);
    changetype<AstNode>(qPtr).intVal = 1;
    while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
      let ct = tokAt(streamPtr, 0);
      if (ct.kind == TK_IDENT && tokIsWord(ct, 119, 104, 101, 114, 101, 0, 5)) {
        advance(streamPtr);
        let cl = newNode(NK_PROP, ct.line, ct.col);
        changetype<AstNode>(cl).op = 1;
        changetype<AstNode>(cl).left = parseExpr(streamPtr);
        appendChild(qPtr, cl);
      } else if (ct.kind == TK_IDENT && tokIsWord(ct, 115, 101, 108, 101, 99, 116, 6)) {
        advance(streamPtr);
        changetype<AstNode>(qPtr).right = parseExpr(streamPtr);
      } else {
        let e = parseExpr(streamPtr);
        let cl = newNode(NK_PROP, ct.line, ct.col);
        changetype<AstNode>(cl).op = 6;
        changetype<AstNode>(cl).left = e;
        appendChild(qPtr, cl);
      }
      matchTok(streamPtr, TK_SEMI);
    }
    expect(streamPtr, TK_RBRACE);
    return qPtr;
  }
  if (tok.kind == TK_INT) {
    advance(streamPtr);
    let n = newNode(NK_INT, tok.line, tok.col);
    let node = changetype<AstNode>(n);
    node.intVal = tok.intVal;
    node.intVal64 = tok.intVal64;
    return maybeWrapLitSuffix(streamPtr, tok, n);
  }
  if (tok.kind == TK_FLOAT) {
    advance(streamPtr);
    let n = newNode(NK_FLOAT, tok.line, tok.col);
    changetype<AstNode>(n).floatVal = tok.floatVal;
    return maybeWrapLitSuffix(streamPtr, tok, n);
  }
  if (tok.kind == TK_TRUE) {
    advance(streamPtr);
    let n = newNode(NK_BOOL, tok.line, tok.col);
    changetype<AstNode>(n).intVal = 1;
    return n;
  }
  if (tok.kind == TK_FALSE) {
    advance(streamPtr);
    let n = newNode(NK_BOOL, tok.line, tok.col);
    changetype<AstNode>(n).intVal = 0;
    return n;
  }
  if (tok.kind == TK_STR) {
    advance(streamPtr);
    let n = newNode(NK_STR, tok.line, tok.col);
    let node = changetype<AstNode>(n);
    node.namePtr = tok.ptr;
    node.nameLen = tok.len;
    return n;
  }
  if (tok.kind == TK_IDENT) {
    advance(streamPtr);
    let n = newNode(NK_IDENT, tok.line, tok.col);
    let node = changetype<AstNode>(n);
    node.namePtr = tok.ptr;
    node.nameLen = tok.len;
    return n;
  }
  if (matchTok(streamPtr, TK_LPAREN)) {
    let inner = parseExpr(streamPtr);
    expect(streamPtr, TK_RPAREN);
    return inner;
  }
  if (tok.kind == TK_LBRACE) {
    return parseRecordLit(streamPtr, 0);
  }
  if (tok.kind == TK_LBRACKET) {
    return parseArrayLit(streamPtr);
  }
  syntaxError(tok);
  if (parserRecoverMode != 0 && tok.kind != TK_EOF) {
    advance(streamPtr);
  }
  return 0;
}

function parseCompTail(streamPtr: usize, bodyExpr: usize, line: i32, col: i32): usize {
  expect(streamPtr, TK_FOR);
  let varTok = expect(streamPtr, TK_IDENT);
  expect(streamPtr, TK_IN);
  let iterExpr = parseExpr(streamPtr);
  let condExpr: usize = 0;
  if (matchTok(streamPtr, TK_IF)) {
    condExpr = parseExpr(streamPtr);
  }
  let cp = newNode(NK_COMP, line, col);
  let cn = changetype<AstNode>(cp);
  cn.left = bodyExpr;
  cn.namePtr = varTok.ptr;
  cn.nameLen = varTok.len;
  cn.right = iterExpr;
  cn.extra = condExpr;
  return cp;
}

function parseArrayElem(streamPtr: usize): usize {
  let tok = tokAt(streamPtr, 0);
  if (matchTok(streamPtr, TK_DOTDOTDOT)) {
    let sp = newNode(NK_SPREAD, tok.line, tok.col);
    changetype<AstNode>(sp).left = parseExpr(streamPtr);
    return sp;
  }
  return parseExpr(streamPtr);
}

function parseArrayLit(streamPtr: usize): usize {
  let tok = expect(streamPtr, TK_LBRACKET);
  if (peek(streamPtr) != TK_RBRACKET && peek(streamPtr) != TK_EOF) {
    let firstExpr = parseArrayElem(streamPtr);
    if (peek(streamPtr) == TK_FOR && changetype<AstNode>(firstExpr).kind != NK_SPREAD) {
      let cp = parseCompTail(streamPtr, firstExpr, tok.line, tok.col);
      expect(streamPtr, TK_RBRACKET);
      return cp;
    }
    let arrPtr = newNode(NK_ARRAY_LIT, tok.line, tok.col);
    appendChild(arrPtr, firstExpr);
    while (matchTok(streamPtr, TK_COMMA) && peek(streamPtr) != TK_RBRACKET && peek(streamPtr) != TK_EOF) {
      appendChild(arrPtr, parseArrayElem(streamPtr));
    }
    expect(streamPtr, TK_RBRACKET);
    return arrPtr;
  }
  let emptyArr = newNode(NK_ARRAY_LIT, tok.line, tok.col);
  expect(streamPtr, TK_RBRACKET);
  return emptyArr;
}

function isTypeDeclAfterColon(streamPtr: usize): bool {
  if (tokAt(streamPtr, 0).kind != TK_IDENT) return false;
  let k1 = tokAt(streamPtr, 1).kind;
  if (k1 == TK_SEMI || k1 == TK_COMMA || k1 == TK_EQ || k1 == TK_RBRACE || k1 == TK_LBRACE) return true;
  if (k1 == TK_LT && tokAt(streamPtr, 2).kind == TK_IDENT && tokAt(streamPtr, 3).kind == TK_GT) return true;
  return false;
}

function isSymbolicBlockName(ptr: usize, len: i32): bool {
  return isSymBlockName(ptr, len);
}

function parseSymBlock(streamPtr: usize, nameTok: Token): usize {
  let blkPtr = newNode(NK_SYM_BLOCK, nameTok.line, nameTok.col);
  let blk = changetype<AstNode>(blkPtr);
  blk.namePtr = nameTok.ptr;
  blk.nameLen = nameTok.len;
  expect(streamPtr, TK_LBRACE);
  while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
    if (matchTok(streamPtr, TK_SEMI)) continue;
    if (peek(streamPtr) == TK_IF) {
      appendChild(blkPtr, parseStmt(streamPtr));
      continue;
    }
    appendChild(blkPtr, parseExpr(streamPtr));
    matchTok(streamPtr, TK_SEMI);
  }
  expect(streamPtr, TK_RBRACE);
  return blkPtr;
}

function parseRecordBodyInto(streamPtr: usize, targetPtr: usize): void {
  expect(streamPtr, TK_LBRACE);
  while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
    let hasSymAnn = false;
    if (peek(streamPtr) == TK_AT) {
      skipAnnotations(streamPtr);
      hasSymAnn = true;
    }
    if (
      peek(streamPtr) == TK_EXPORT &&
      (
        tokAt(streamPtr, 1).kind == TK_FN ||
        (tokAt(streamPtr, 1).kind == TK_IDENT && (tokAt(streamPtr, 2).kind == TK_LPAREN || tokAt(streamPtr, 2).kind == TK_LT))
      )
    ) {
      advance(streamPtr);
      let mFn = parseFnDecl(streamPtr, 1, 0);
      if (hasSymAnn) changetype<AstNode>(mFn).typeNode = lastAnnPtr;
      appendChild(targetPtr, mFn);
      continue;
    }
    if (
      peek(streamPtr) == TK_FN ||
      (peek(streamPtr) == TK_IDENT && (tokAt(streamPtr, 1).kind == TK_LPAREN || tokAt(streamPtr, 1).kind == TK_LT))
    ) {
      let mFn = parseFnDecl(streamPtr, 0, 0);
      if (hasSymAnn) changetype<AstNode>(mFn).typeNode = lastAnnPtr;
      appendChild(targetPtr, mFn);
      continue;
    }
    if (changetype<AstNode>(targetPtr).kind == NK_RECORD_LIT && matchTok(streamPtr, TK_DOTDOTDOT)) {
      let spTok = tokAt(streamPtr, 0);
      let sp = newNode(NK_SPREAD, spTok.line, spTok.col);
      changetype<AstNode>(sp).left = parseExpr(streamPtr);
      appendChild(targetPtr, sp);
      if (!matchTok(streamPtr, TK_COMMA)) {
        matchTok(streamPtr, TK_SEMI);
      }
      continue;
    }
    let keyTok = tokAt(streamPtr, 0);
    if (keyTok.kind != TK_IDENT && keyTok.kind != TK_STR) {
      syntaxError(keyTok);
    }
    advance(streamPtr);

    if (peek(streamPtr) == TK_LBRACE && (hasSymAnn || isSymbolicBlockName(keyTok.ptr, keyTok.len))) {
      appendChild(targetPtr, parseSymBlock(streamPtr, keyTok));
      continue;
    }

    let propPtr = newNode(NK_PROP, keyTok.line, keyTok.col);
    let prop = changetype<AstNode>(propPtr);
    prop.namePtr = keyTok.ptr;
    prop.nameLen = keyTok.len;
    if (hasSymAnn) prop.extra = lastAnnPtr;

    if (peek(streamPtr) == TK_LBRACE) {
      // Nested refinement: `r1 { R: 200.0 }`
      prop.right = parseRecordLit(streamPtr, 0);
    } else if (matchTok(streamPtr, TK_COLON)) {
      if (changetype<AstNode>(targetPtr).kind != NK_RECORD_LIT && isTypeDeclAfterColon(streamPtr)) {
        prop.typeNode = parseType(streamPtr);
        if (matchTok(streamPtr, TK_EQ)) {
          prop.right = parseExpr(streamPtr);
        } else if (peek(streamPtr) == TK_LBRACE) {
          prop.right = parseRecordLit(streamPtr, 0);
        }
      } else {
        prop.right = parseExpr(streamPtr);
      }
    } else if (matchTok(streamPtr, TK_EQ)) {
      prop.right = parseExpr(streamPtr);
    } else {
      syntaxError(tokAt(streamPtr, 0));
    }
    appendChild(targetPtr, propPtr);
    if (!matchTok(streamPtr, TK_COMMA)) {
      matchTok(streamPtr, TK_SEMI);
    }
  }
  expect(streamPtr, TK_RBRACE);
}

function parseRecordLit(streamPtr: usize, typeExpr: usize): usize {
  let tok = tokAt(streamPtr, 0);
  let recPtr = newNode(NK_RECORD_LIT, tok.line, tok.col);
  changetype<AstNode>(recPtr).left = typeExpr;
  parseRecordBodyInto(streamPtr, recPtr);
  return recPtr;
}

// Detect `ident<Type>(...)` or `ident<Type> { ... }` without backtracking ambiguity
function isGenericCallAhead(streamPtr: usize): bool {
  if (tokAt(streamPtr, 0).kind != TK_LT) return false;
  if (tokAt(streamPtr, 1).kind != TK_IDENT) return false;
  let k2 = tokAt(streamPtr, 2).kind;
  let k3 = tokAt(streamPtr, 3).kind;
  if (k2 == TK_GT && (k3 == TK_LPAREN || k3 == TK_LBRACE)) {
    return true;
  }
  // e.g. ptr<u8>
  if (
    k2 == TK_LT &&
    tokAt(streamPtr, 3).kind == TK_IDENT &&
    tokAt(streamPtr, 4).kind == TK_GT &&
    tokAt(streamPtr, 5).kind == TK_GT &&
    (tokAt(streamPtr, 6).kind == TK_LPAREN || tokAt(streamPtr, 6).kind == TK_LBRACE)
  ) {
    return true;
  }
  return false;
}

@unsafe
function parsePostfix(streamPtr: usize): usize {
  let expr = parsePrimary(streamPtr);
  while (true) {
    let tok = tokAt(streamPtr, 0);
    if (isGenericCallAhead(streamPtr)) {
      advance(streamPtr); // '<'
      let typeArg = parseType(streamPtr);
      if (peek(streamPtr) == TK_SHR) {
        let shrTok = tokAt(streamPtr, 0);
        shrTok.kind = TK_GT;
        shrTok.len = 1;
      } else {
        expect(streamPtr, TK_GT);
      }
      if (peek(streamPtr) == TK_LBRACE && changetype<AstNode>(expr).kind == NK_IDENT) {
        let recPtr = parseRecordLit(streamPtr, expr);
        changetype<AstNode>(recPtr).extra = typeArg;
        expr = recPtr;
        continue;
      }
      expect(streamPtr, TK_LPAREN);
      let callPtr = newNode(NK_CALL, tok.line, tok.col);
      let call = changetype<AstNode>(callPtr);
      call.left = expr;
      call.extra = typeArg;
      if (peek(streamPtr) != TK_RPAREN) {
        while (true) {
          appendChild(callPtr, parseExpr(streamPtr));
          if (!matchTok(streamPtr, TK_COMMA)) break;
        }
      }
      expect(streamPtr, TK_RPAREN);
      expr = callPtr;
      continue;
    }
    if (matchTok(streamPtr, TK_LPAREN)) {
      let callPtr = newNode(NK_CALL, tok.line, tok.col);
      changetype<AstNode>(callPtr).left = expr;
      if (peek(streamPtr) != TK_RPAREN) {
        let firstArg = parseExpr(streamPtr);
        if (peek(streamPtr) == TK_FOR) {
          let cp = parseCompTail(streamPtr, firstArg, tok.line, tok.col);
          changetype<AstNode>(cp).intVal = 1;
          appendChild(callPtr, cp);
        } else {
          appendChild(callPtr, firstArg);
          while (matchTok(streamPtr, TK_COMMA)) {
            appendChild(callPtr, parseExpr(streamPtr));
          }
        }
      }
      expect(streamPtr, TK_RPAREN);
      expr = callPtr;
      continue;
    }
    if (matchTok(streamPtr, TK_QMARK_DOT)) {
      let memberTok = expect(streamPtr, TK_IDENT);
      let memPtr = newNode(NK_OPT_MEMBER, memberTok.line, memberTok.col);
      let mem = changetype<AstNode>(memPtr);
      mem.left = expr;
      mem.namePtr = memberTok.ptr;
      mem.nameLen = memberTok.len;
      expr = memPtr;
      continue;
    }
    if (matchTok(streamPtr, TK_DOT)) {
      let memberTok = expect(streamPtr, TK_IDENT);
      let memPtr = newNode(NK_MEMBER, memberTok.line, memberTok.col);
      let mem = changetype<AstNode>(memPtr);
      mem.left = expr;
      mem.namePtr = memberTok.ptr;
      mem.nameLen = memberTok.len;
      expr = memPtr;
      continue;
    }
    if (matchTok(streamPtr, TK_LBRACKET)) {
      if (matchTok(streamPtr, TK_COLON)) {
        let hiExpr: usize = parseExpr(streamPtr) if peek(streamPtr) != TK_RBRACKET else 0;
        expect(streamPtr, TK_RBRACKET);
        let slPtr = newNode(NK_SLICE, tok.line, tok.col);
        let sl = changetype<AstNode>(slPtr);
        sl.left = expr;
        sl.right = 0;
        sl.extra = hiExpr;
        expr = slPtr;
        continue;
      }
      let idxExpr = parseExpr(streamPtr);
      if (matchTok(streamPtr, TK_COLON)) {
        let hiExpr: usize = parseExpr(streamPtr) if peek(streamPtr) != TK_RBRACKET else 0;
        expect(streamPtr, TK_RBRACKET);
        let slPtr = newNode(NK_SLICE, tok.line, tok.col);
        let sl = changetype<AstNode>(slPtr);
        sl.left = expr;
        sl.right = idxExpr;
        sl.extra = hiExpr;
        expr = slPtr;
        continue;
      }
      expect(streamPtr, TK_RBRACKET);
      let idxPtr = newNode(NK_INDEX, tok.line, tok.col);
      let idxNode = changetype<AstNode>(idxPtr);
      idxNode.left = expr;
      idxNode.right = idxExpr;
      expr = idxPtr;
      continue;
    }
    if (matchTok(streamPtr, TK_AS)) {
      let ty = parseType(streamPtr);
      let castPtr = newNode(NK_CAST, tok.line, tok.col);
      let castNode = changetype<AstNode>(castPtr);
      castNode.left = expr;
      castNode.typeNode = ty;
      expr = castPtr;
      continue;
    }
    if (tok.kind == TK_LBRACE && changetype<AstNode>(expr).kind == NK_IDENT) {
      expr = parseRecordLit(streamPtr, expr);
      continue;
    }
    if (matchTok(streamPtr, TK_PLUSPLUS) || matchTok(streamPtr, TK_MINUSMINUS)) {
      let onePtr = newNode(NK_INT, tok.line, tok.col);
      let oneNode = changetype<AstNode>(onePtr);
      oneNode.intVal = 1;
      oneNode.intVal64 = 1 as i64;
      let assignPtr = newNode(NK_ASSIGN, tok.line, tok.col);
      let a = changetype<AstNode>(assignPtr);
      a.op = TK_PLUSEQ if tok.kind == TK_PLUSPLUS else TK_MINUSEQ;
      a.left = expr;
      a.right = onePtr;
      expr = assignPtr;
      continue;
    }
    break;
  }
  return expr;
}

function parseUnary(streamPtr: usize): usize {
  let tok = tokAt(streamPtr, 0);
  if (tok.kind == TK_MINUS || tok.kind == TK_BANG || tok.kind == TK_TILDE || tok.kind == TK_STAR || tok.kind == TK_AMP) {
    advance(streamPtr);
    let operand = parseUnary(streamPtr);
    if (tok.kind == TK_MINUS && operand != 0 && changetype<AstNode>(operand).kind == NK_INT) {
      let lit = changetype<AstNode>(operand);
      lit.intVal = 0 - lit.intVal;
      lit.intVal64 = (0 as i64) - lit.intVal64;
      lit.line = tok.line;
      lit.col = tok.col;
      return operand;
    }
    let n = newNode(NK_UNARY, tok.line, tok.col);
    let node = changetype<AstNode>(n);
    node.op = tok.kind;
    node.left = operand;
    return n;
  }
  return parsePostfix(streamPtr);
}

function getPrecedence(kind: i32): i32 {
  if (kind == TK_QMARK_QMARK) return 1;
  if (kind == TK_OROR) return 2;
  if (kind == TK_ANDAND) return 3;
  if (kind == TK_PIPE) return 4;
  if (kind == TK_CARET) return 5;
  if (kind == TK_AMP) return 6;
  if (kind == TK_EQEQ || kind == TK_NEQ) return 7;
  if (kind == TK_LT || kind == TK_LTE || kind == TK_GT || kind == TK_GTE || kind == TK_IN) return 8;
  if (kind == TK_SHL || kind == TK_SHR) return 9;
  if (kind == TK_DOTDOT) return 10;
  if (kind == TK_PLUS || kind == TK_MINUS) return 11;
  if (kind == TK_STAR || kind == TK_SLASH || kind == TK_PERCENT) return 12;
  return 0;
}

function parseBinary(streamPtr: usize, minPrec: i32): usize {
  let left = parseUnary(streamPtr);
  while (true) {
    let tok = tokAt(streamPtr, 0);
    let prec = getPrecedence(tok.kind);
    if (prec < minPrec || prec == 0) break;
    if (prec == 8 && tok.kind != TK_IN) {
      let chainAcc: usize = 0;
      let prevRhs: usize = left;
      while (true) {
        let rTok = tokAt(streamPtr, 0);
        if (getPrecedence(rTok.kind) != 8 || rTok.kind == TK_IN) break;
        advance(streamPtr);
        let rhs = parseBinary(streamPtr, 9);
        let cmpPtr = newNode(NK_BINARY, rTok.line, rTok.col);
        let cmp = changetype<AstNode>(cmpPtr);
        cmp.op = rTok.kind;
        cmp.left = prevRhs;
        cmp.right = rhs;
        if (chainAcc == 0) {
          chainAcc = cmpPtr;
        } else {
          let andPtr = newNode(NK_BINARY, rTok.line, rTok.col);
          let andN = changetype<AstNode>(andPtr);
          andN.op = TK_ANDAND;
          andN.left = chainAcc;
          andN.right = cmpPtr;
          chainAcc = andPtr;
        }
        prevRhs = rhs;
      }
      left = chainAcc;
      continue;
    }
    advance(streamPtr);
    let right = parseBinary(streamPtr, prec + 1);
    let binPtr = newNode(
NK_COALESCE if tok.kind == TK_QMARK_QMARK else ( NK_RANGE if tok.kind == TK_DOTDOT else NK_BINARY),
      tok.line,
      tok.col
    );
    let bin = changetype<AstNode>(binPtr);
    bin.op = tok.kind;
    bin.left = left;
    bin.right = right;
    left = binPtr;
  }
  return left;
}

function parseTernary(streamPtr: usize): usize {
  let thenExpr = parseBinary(streamPtr, 1);
  let tok = tokAt(streamPtr, 0);
  if (matchTok(streamPtr, TK_IF)) {
    let cond = parseBinary(streamPtr, 1);
    expect(streamPtr, TK_ELSE);
    let elseExpr = parseTernary(streamPtr);
    let tPtr = newNode(NK_TERNARY, tok.line, tok.col);
    let tNode = changetype<AstNode>(tPtr);
    tNode.left = cond;
    tNode.right = thenExpr;
    tNode.extra = elseExpr;
    return tPtr;
  }
  if (matchTok(streamPtr, TK_QUESTION)) {
    let tExpr = parseExpr(streamPtr);
    expect(streamPtr, TK_COLON);
    let elseExpr = parseTernary(streamPtr);
    let tPtr = newNode(NK_TERNARY, tok.line, tok.col);
    let tNode = changetype<AstNode>(tPtr);
    tNode.left = thenExpr;
    tNode.right = tExpr;
    tNode.extra = elseExpr;
    return tPtr;
  }
  return thenExpr;
}

function compoundBinOp(tokKind: i32): i32 {
  if (tokKind == TK_STAREQ) return TK_STAR;
  if (tokKind == TK_SLASHEQ) return TK_SLASH;
  if (tokKind == TK_PERCENTEQ) return TK_PERCENT;
  if (tokKind == TK_AMPEQ) return TK_AMP;
  if (tokKind == TK_PIPEEQ) return TK_PIPE;
  if (tokKind == TK_CARETEQ) return TK_CARET;
  return 0;
}

function isLambdaParenAhead(streamPtr: usize): bool {
  if (tokAt(streamPtr, 0).kind != TK_LPAREN) return false;
  let off = 1;
  let depth = 1;
  while (depth > 0) {
    let k = tokAt(streamPtr, off).kind;
    if (k == TK_EOF) return false;
    if (k == TK_LPAREN) depth += 1;
    else if (k == TK_RPAREN) depth -= 1;
    off += 1;
  }
  return tokAt(streamPtr, off).kind == TK_ARROW;
}

function parseExpr(streamPtr: usize): usize {
  let tok0 = tokAt(streamPtr, 0);
  if (tok0.kind == TK_IF) {
    advance(streamPtr);
    expect(streamPtr, TK_LPAREN);
    let cond = parseExpr(streamPtr);
    expect(streamPtr, TK_RPAREN);
    let thenExpr = parseExpr(streamPtr);
    expect(streamPtr, TK_ELSE);
    let elseExpr = parseExpr(streamPtr);
    let tPtr = newNode(NK_TERNARY, tok0.line, tok0.col);
    let tNode = changetype<AstNode>(tPtr);
    tNode.left = cond;
    tNode.right = thenExpr;
    tNode.extra = elseExpr;
    return tPtr;
  }
  if (tok0.kind == TK_IDENT && tokAt(streamPtr, 1).kind == TK_ARROW) {
    let pTok = advance(streamPtr);
    advance(streamPtr); // '=>'
    let lamPtr = newNode(NK_LAMBDA, tok0.line, tok0.col);
    let pPtr = newNode(NK_PARAM, pTok.line, pTok.col);
    let pNode = changetype<AstNode>(pPtr);
    pNode.namePtr = pTok.ptr;
    pNode.nameLen = pTok.len;
    appendChild(lamPtr, pPtr);
    changetype<AstNode>(lamPtr).right = parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseExpr(streamPtr);
    return lamPtr;
  }
  if (isLambdaParenAhead(streamPtr)) {
    advance(streamPtr); // '('
    let lamPtr = newNode(NK_LAMBDA, tok0.line, tok0.col);
    if (peek(streamPtr) != TK_RPAREN) {
      while (true) {
        let pTok = expect(streamPtr, TK_IDENT);
        let pPtr = newNode(NK_PARAM, pTok.line, pTok.col);
        let pNode = changetype<AstNode>(pPtr);
        pNode.namePtr = pTok.ptr;
        pNode.nameLen = pTok.len;
        if (matchTok(streamPtr, TK_COLON)) {
          pNode.typeNode = parseType(streamPtr);
        }
        appendChild(lamPtr, pPtr);
        if (!matchTok(streamPtr, TK_COMMA)) break;
      }
    }
    expect(streamPtr, TK_RPAREN);
    expect(streamPtr, TK_ARROW);
    changetype<AstNode>(lamPtr).right = parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseExpr(streamPtr);
    return lamPtr;
  }
  let left = parseTernary(streamPtr);
  let tok = tokAt(streamPtr, 0);
  if (tok.kind == TK_EQ || tok.kind == TK_PLUSEQ || tok.kind == TK_MINUSEQ) {
    advance(streamPtr);
    let right = parseExpr(streamPtr);
    let assignPtr = newNode(NK_ASSIGN, tok.line, tok.col);
    let assign = changetype<AstNode>(assignPtr);
    assign.op = tok.kind;
    assign.left = left;
    assign.right = right;
    return assignPtr;
  }
  let binOp = compoundBinOp(tok.kind);
  if (binOp != 0) {
    advance(streamPtr);
    let right = parseExpr(streamPtr);
    let binPtr = newNode(NK_BINARY, tok.line, tok.col);
    let bin = changetype<AstNode>(binPtr);
    bin.op = binOp;
    bin.left = left;
    bin.right = right;
    let assignPtr = newNode(NK_ASSIGN, tok.line, tok.col);
    let assign = changetype<AstNode>(assignPtr);
    assign.op = TK_EQ;
    assign.left = left;
    assign.right = binPtr;
    return assignPtr;
  }
  return left;
}

function parseBlock(streamPtr: usize): usize {
  let tok = expect(streamPtr, TK_LBRACE);
  let blkPtr = newNode(NK_BLOCK, tok.line, tok.col);
  while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
    let beforePos = changetype<TokenStream>(streamPtr).pos;
    appendChild(blkPtr, parseStmt(streamPtr));
    if (changetype<TokenStream>(streamPtr).pos == beforePos && peek(streamPtr) != TK_EOF) {
      advance(streamPtr);
    }
  }
  expect(streamPtr, TK_RBRACE);
  return blkPtr;
}

@unsafe
function parseStmt(streamPtr: usize): usize {
  let tok = tokAt(streamPtr, 0);
  if (tok.kind == TK_LBRACE) {
    return parseBlock(streamPtr);
  }
  if (matchTok(streamPtr, TK_LET)) {
    let nameTok = expect(streamPtr, TK_IDENT);
    let letPtr = newNode(NK_LET, nameTok.line, nameTok.col);
    let node = changetype<AstNode>(letPtr);
    node.namePtr = nameTok.ptr;
    node.nameLen = nameTok.len;
    if (matchTok(streamPtr, TK_COLON)) {
      node.typeNode = parseType(streamPtr);
    }
    if (matchTok(streamPtr, TK_EQ)) {
      node.right = parseExpr(streamPtr);
    }
    matchTok(streamPtr, TK_SEMI);
    return letPtr;
  }
  if (matchTok(streamPtr, TK_RETURN)) {
    let retPtr = newNode(NK_RETURN, tok.line, tok.col);
    if (peek(streamPtr) != TK_SEMI && peek(streamPtr) != TK_RBRACE) {
      changetype<AstNode>(retPtr).left = parseExpr(streamPtr);
    }
    matchTok(streamPtr, TK_SEMI);
    return retPtr;
  }
  if (matchTok(streamPtr, TK_IF)) {
    let ctTok = tokAt(streamPtr, 0);
    let isComptime = (
      ctTok.kind == TK_IDENT &&
      ctTok.len == 8 &&
      load<u8>(ctTok.ptr) == 99 &&
      load<u8>(ctTok.ptr + 1) == 111 &&
      load<u8>(ctTok.ptr + 2) == 109 &&
      load<u8>(ctTok.ptr + 3) == 112 &&
      load<u8>(ctTok.ptr + 4) == 116 &&
      load<u8>(ctTok.ptr + 5) == 105 &&
      load<u8>(ctTok.ptr + 6) == 109 &&
      load<u8>(ctTok.ptr + 7) == 101
    );
    if (isComptime) advance(streamPtr);
    let ifPtr = newNode( NK_COMPTIME_IF if isComptime else NK_IF, tok.line, tok.col);
    let node = changetype<AstNode>(ifPtr);
    expect(streamPtr, TK_LPAREN);
    node.left = parseExpr(streamPtr);
    expect(streamPtr, TK_RPAREN);
    node.right = parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr);
    if (matchTok(streamPtr, TK_ELSE)) {
      node.extra = parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr);
    }
    return ifPtr;
  }
  if (
    tok.kind == TK_IDENT &&
    tok.len == 5 &&
    load<u8>(tok.ptr) == 109 &&
    load<u8>(tok.ptr + 1) == 97 &&
    load<u8>(tok.ptr + 2) == 116 &&
    load<u8>(tok.ptr + 3) == 99 &&
    load<u8>(tok.ptr + 4) == 104 &&
    tokAt(streamPtr, 1).kind == TK_LPAREN
  ) {
    advance(streamPtr); // consume `match`
    let mPtr = newNode(NK_MATCH, tok.line, tok.col);
    expect(streamPtr, TK_LPAREN);
    changetype<AstNode>(mPtr).left = parseExpr(streamPtr);
    expect(streamPtr, TK_RPAREN);
    expect(streamPtr, TK_LBRACE);
    while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
      let armTok = tokAt(streamPtr, 0);
      let armPtr = newNode(NK_PROP, armTok.line, armTok.col);
      let arm = changetype<AstNode>(armPtr);
      if (armTok.kind == TK_INT) {
        advance(streamPtr);
        arm.intVal = armTok.intVal;
        arm.op = 1;
      } else {
        let pTok = expect(streamPtr, TK_IDENT);
        arm.namePtr = pTok.ptr;
        arm.nameLen = pTok.len;
        if (pTok.len == 1 && load<u8>(pTok.ptr) == 95) {
          arm.op = 2; // wildcard `_`
        } else if (matchTok(streamPtr, TK_LPAREN)) {
          let bTok = expect(streamPtr, TK_IDENT);
          arm.extPtr = bTok.ptr;
          arm.extLen = bTok.len;
          expect(streamPtr, TK_RPAREN);
        }
      }
      expect(streamPtr, TK_EQ);
      expect(streamPtr, TK_GT);
      arm.right = parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr);
      appendChild(mPtr, armPtr);
      matchTok(streamPtr, TK_COMMA);
    }
    expect(streamPtr, TK_RBRACE);
    return mPtr;
  }
  if (
    tok.kind == TK_IDENT &&
    tok.len == 4 &&
    load<u8>(tok.ptr) == 119 &&
    load<u8>(tok.ptr + 1) == 105 &&
    load<u8>(tok.ptr + 2) == 116 &&
    load<u8>(tok.ptr + 3) == 104 &&
    tokAt(streamPtr, 1).kind == TK_LPAREN
  ) {
    advance(streamPtr); // consume `with`
    let wPtr = newNode(NK_WITH, tok.line, tok.col);
    expect(streamPtr, TK_LPAREN);
    changetype<AstNode>(wPtr).left = parseExpr(streamPtr);
    expect(streamPtr, TK_RPAREN);
    changetype<AstNode>(wPtr).right = parseBlock(streamPtr);
    return wPtr;
  }
  if (matchTok(streamPtr, TK_BREAK)) {
    matchTok(streamPtr, TK_SEMI);
    return newNode(NK_BREAK, tok.line, tok.col);
  }
  if (matchTok(streamPtr, TK_CONTINUE)) {
    matchTok(streamPtr, TK_SEMI);
    return newNode(NK_CONTINUE, tok.line, tok.col);
  }
  if (
    tok.kind == TK_IDENT &&
    tok.len == 5 &&
    load<u8>(tok.ptr) == 100 &&
    load<u8>(tok.ptr + 1) == 101 &&
    load<u8>(tok.ptr + 2) == 102 &&
    load<u8>(tok.ptr + 3) == 101 &&
    load<u8>(tok.ptr + 4) == 114
  ) {
    advance(streamPtr);
    let dPtr = newNode(NK_DEFER, tok.line, tok.col);
    changetype<AstNode>(dPtr).left = parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr);
    return dPtr;
  }
  if (
    tok.kind == TK_IDENT &&
    tok.len == 8 &&
    load<u8>(tok.ptr) == 101 &&
    load<u8>(tok.ptr + 1) == 114 &&
    load<u8>(tok.ptr + 2) == 114 &&
    load<u8>(tok.ptr + 3) == 100 &&
    load<u8>(tok.ptr + 4) == 101 &&
    load<u8>(tok.ptr + 5) == 102 &&
    load<u8>(tok.ptr + 6) == 101 &&
    load<u8>(tok.ptr + 7) == 114
  ) {
    advance(streamPtr);
    let dPtr = newNode(NK_DEFER, tok.line, tok.col);
    changetype<AstNode>(dPtr).op = 1;
    changetype<AstNode>(dPtr).left = parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr);
    return dPtr;
  }
  if (matchTok(streamPtr, TK_JUMP)) {
    let targetTok = expect(streamPtr, TK_IDENT);
    let jPtr = newNode(NK_JUMP, tok.line, tok.col);
    let jNode = changetype<AstNode>(jPtr);
    jNode.namePtr = targetTok.ptr;
    jNode.nameLen = targetTok.len;
    if (matchTok(streamPtr, TK_LPAREN)) {
      if (peek(streamPtr) != TK_RPAREN) {
        while (true) {
          appendChild(jPtr, parseExpr(streamPtr));
          if (!matchTok(streamPtr, TK_COMMA)) break;
        }
      }
      expect(streamPtr, TK_RPAREN);
    }
    if (matchTok(streamPtr, TK_IF)) {
      jNode.left = parseExpr(streamPtr);
      expect(streamPtr, TK_ELSE);
      let elseTok = expect(streamPtr, TK_IDENT);
      jNode.extPtr = elseTok.ptr;
      jNode.extLen = elseTok.len;
      if (matchTok(streamPtr, TK_LPAREN)) {
        let elseBlk = newNode(NK_BLOCK, elseTok.line, elseTok.col);
        if (peek(streamPtr) != TK_RPAREN) {
          while (true) {
            appendChild(elseBlk, parseExpr(streamPtr));
            if (!matchTok(streamPtr, TK_COMMA)) break;
          }
        }
        expect(streamPtr, TK_RPAREN);
        jNode.right = elseBlk;
      }
    }
    matchTok(streamPtr, TK_SEMI);
    return jPtr;
  }
  if (
    tok.kind == TK_IDENT &&
    (tokAt(streamPtr, 1).kind == TK_COLON ||
      (tokAt(streamPtr, 1).kind == TK_LPAREN && isBlockParamLabelAhead(streamPtr)))
  ) {
    let lblTok = advance(streamPtr);
    let lPtr = newNode(NK_LABEL, lblTok.line, lblTok.col);
    let lNode = changetype<AstNode>(lPtr);
    lNode.namePtr = lblTok.ptr;
    lNode.nameLen = lblTok.len;
    if (matchTok(streamPtr, TK_LPAREN)) {
      if (peek(streamPtr) != TK_RPAREN) {
        while (true) {
          let pTok = expect(streamPtr, TK_IDENT);
          expect(streamPtr, TK_COLON);
          let pTy = parseType(streamPtr);
          let pPtr = newNode(NK_PARAM, pTok.line, pTok.col);
          let pNode = changetype<AstNode>(pPtr);
          pNode.namePtr = pTok.ptr;
          pNode.nameLen = pTok.len;
          pNode.typeNode = pTy;
          appendChild(lPtr, pPtr);
          if (!matchTok(streamPtr, TK_COMMA)) break;
        }
      }
      expect(streamPtr, TK_RPAREN);
    }
    expect(streamPtr, TK_COLON);
    return lPtr;
  }
  if (matchTok(streamPtr, TK_WHILE)) {
    let whilePtr = newNode(NK_WHILE, tok.line, tok.col);
    let node = changetype<AstNode>(whilePtr);
    expect(streamPtr, TK_LPAREN);
    node.left = parseExpr(streamPtr);
    expect(streamPtr, TK_RPAREN);
    node.right = parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr);
    return whilePtr;
  }
  if (matchTok(streamPtr, TK_SWITCH)) {
    let swBlk = newNode(NK_BLOCK, tok.line, tok.col);
    expect(streamPtr, TK_LPAREN);
    let scrutinee = parseExpr(streamPtr);
    expect(streamPtr, TK_RPAREN);
    expect(streamPtr, TK_LBRACE);

    // `let _sw = scrutinee;`
    let swNamePtr = alloc(4);
    store<u8>(swNamePtr, 95); store<u8>(swNamePtr + 1, 115); store<u8>(swNamePtr + 2, 119); // "_sw"
    let letSw = newNode(NK_LET, tok.line, tok.col);
    let lsw = changetype<AstNode>(letSw);
    lsw.namePtr = swNamePtr;
    lsw.nameLen = 3;
    lsw.right = scrutinee;
    appendChild(swBlk, letSw);

    let rootIf: usize = 0;
    let lastIf: usize = 0;
    let defaultBlk: usize = 0;

    while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
      let armTok = tokAt(streamPtr, 0);
      if (matchTok(streamPtr, TK_CASE)) {
        let caseVal = parseExpr(streamPtr);
        expect(streamPtr, TK_COLON);
        let armBlk = newNode(NK_BLOCK, armTok.line, armTok.col);
        while (
          peek(streamPtr) != TK_CASE &&
          peek(streamPtr) != TK_DEFAULT &&
          peek(streamPtr) != TK_RBRACE &&
          peek(streamPtr) != TK_EOF
        ) {
          let st = parseStmt(streamPtr);
          if (changetype<AstNode>(st).kind != NK_BREAK) {
            appendChild(armBlk, st);
          }
        }
        let idSw = newNode(NK_IDENT, armTok.line, armTok.col);
        changetype<AstNode>(idSw).namePtr = swNamePtr;
        changetype<AstNode>(idSw).nameLen = 3;
        let cmp = newNode(NK_BINARY, armTok.line, armTok.col);
        let cmpN = changetype<AstNode>(cmp);
        cmpN.op = TK_EQEQ;
        cmpN.left = idSw;
        cmpN.right = caseVal;

        let ifPtr = newNode(NK_IF, armTok.line, armTok.col);
        let ifN = changetype<AstNode>(ifPtr);
        ifN.left = cmp;
        ifN.right = armBlk;
        if (rootIf == 0) rootIf = ifPtr;
        else changetype<AstNode>(lastIf).extra = ifPtr;
        lastIf = ifPtr;
      } else if (matchTok(streamPtr, TK_DEFAULT)) {
        expect(streamPtr, TK_COLON);
        defaultBlk = newNode(NK_BLOCK, armTok.line, armTok.col);
        while (
          peek(streamPtr) != TK_CASE &&
          peek(streamPtr) != TK_DEFAULT &&
          peek(streamPtr) != TK_RBRACE &&
          peek(streamPtr) != TK_EOF
        ) {
          let st = parseStmt(streamPtr);
          if (changetype<AstNode>(st).kind != NK_BREAK) {
            appendChild(defaultBlk, st);
          }
        }
      } else {
        syntaxError(armTok);
      }
    }
    expect(streamPtr, TK_RBRACE);

    if (lastIf != 0 && defaultBlk != 0) {
      changetype<AstNode>(lastIf).extra = defaultBlk;
    }
    if (rootIf != 0) appendChild(swBlk, rootIf);
    else if (defaultBlk != 0) appendChild(swBlk, defaultBlk);
    return swBlk;
  }
  if (matchTok(streamPtr, TK_FOR)) {
    expect(streamPtr, TK_LPAREN);
    if (tokAt(streamPtr, 0).kind == TK_IDENT && tokAt(streamPtr, 1).kind == TK_IN) {
      let varTok = advance(streamPtr);
      advance(streamPtr); // 'in'
      let iterExpr = parseExpr(streamPtr);
      expect(streamPtr, TK_RPAREN);
      let bodyStmt = parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr);
      let fiPtr = newNode(NK_FOR_IN, tok.line, tok.col);
      let fi = changetype<AstNode>(fiPtr);
      fi.namePtr = varTok.ptr;
      fi.nameLen = varTok.len;
      fi.left = iterExpr;
      fi.right = bodyStmt;
      return fiPtr;
    }
    let forPtr = newNode(NK_FOR, tok.line, tok.col);
    let node = changetype<AstNode>(forPtr);
    if (peek(streamPtr) != TK_SEMI) {
      node.extra = parseStmt(streamPtr);
    } else {
      advance(streamPtr);
    }
    if (peek(streamPtr) != TK_SEMI) {
      node.left = parseExpr(streamPtr);
    }
    expect(streamPtr, TK_SEMI);
    if (peek(streamPtr) != TK_RPAREN) {
      node.right = parseExpr(streamPtr);
    }
    expect(streamPtr, TK_RPAREN);
    node.firstChild = parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr);
    return forPtr;
  }
  // Empty semicolon
  if (matchTok(streamPtr, TK_SEMI)) {
    return newNode(NK_EXPR_STMT, tok.line, tok.col);
  }
  let expr = parseExpr(streamPtr);
  matchTok(streamPtr, TK_SEMI);
  let stmtPtr = newNode(NK_EXPR_STMT, tok.line, tok.col);
  changetype<AstNode>(stmtPtr).left = expr;
  return stmtPtr;
}

function isBlockParamLabelAhead(streamPtr: usize): bool {
  // Scan past `ident (...)` and check if followed by `:`
  let off = 2;
  let depth = 1;
  while (depth > 0) {
    let k = tokAt(streamPtr, off).kind;
    if (k == TK_EOF) return false;
    if (k == TK_LPAREN) depth += 1;
    else if (k == TK_RPAREN) depth -= 1;
    off += 1;
  }
  return tokAt(streamPtr, off).kind == TK_COLON;
}

function parseOptTypeParams(streamPtr: usize): usize {
  if (!matchTok(streamPtr, TK_LT)) return 0;
  let head: usize = 0;
  let tail: usize = 0;
  while (peek(streamPtr) != TK_GT && peek(streamPtr) != TK_EOF) {
    let tTok = expect(streamPtr, TK_IDENT);
    let pPtr = newNode(NK_TYPE_NAMED, tTok.line, tTok.col);
    let pn = changetype<AstNode>(pPtr);
    pn.namePtr = tTok.ptr;
    pn.nameLen = tTok.len;
    if (head == 0) head = pPtr;
    else changetype<AstNode>(tail).next = pPtr;
    tail = pPtr;
    if (!matchTok(streamPtr, TK_COMMA)) break;
  }
  expect(streamPtr, TK_GT);
  return head;
}

@unsafe
function applyStructAnnFlags(stNode: AstNode, annPtr: usize): void {
  let aCur = annPtr;
  while (aCur != 0) {
    let an = changetype<AstNode>(aCur);
    // "packed" (6)
    if (
      an.nameLen == 6 &&
      load<u8>(an.namePtr) == 112 && load<u8>(an.namePtr + 1) == 97 &&
      load<u8>(an.namePtr + 2) == 99 && load<u8>(an.namePtr + 3) == 107 &&
      load<u8>(an.namePtr + 4) == 101 && load<u8>(an.namePtr + 5) == 100
    ) {
      stNode.intVal = stNode.intVal | 1;
    }
    // "align" (5)
    if (
      an.nameLen == 5 &&
      load<u8>(an.namePtr) == 97 && load<u8>(an.namePtr + 1) == 108 &&
      load<u8>(an.namePtr + 2) == 105 && load<u8>(an.namePtr + 3) == 103 &&
      load<u8>(an.namePtr + 4) == 110 && an.intVal > 0
    ) {
      stNode.intVal = (stNode.intVal & 255) | ((an.intVal & 255) << 8);
    }
    aCur = an.next;
  }
}

@unsafe
function parseFnDecl(streamPtr: usize, isExport: i32, isDeclare: i32): usize {
  let irFlag = 0;
  let ssaFlag = 0;
  if (peek(streamPtr) == TK_FN || peek(streamPtr) == TK_IR) {
    let kw = advance(streamPtr); // fn | function | ir
    if (kw.kind == TK_IR) {
      irFlag = 4;
      if (matchTok(streamPtr, TK_LPAREN)) {
        let modeTok = expect(streamPtr, TK_IDENT);
        if (
          modeTok.len == 3 &&
          load<u8>(modeTok.ptr) == 115 &&
          load<u8>(modeTok.ptr + 1) == 115 &&
          load<u8>(modeTok.ptr + 2) == 97
        ) {
          ssaFlag = 8;
        } else {
          syntaxError(modeTok);
        }
        expect(streamPtr, TK_RPAREN);
      }
    }
  }
  let nameTok = expect(streamPtr, TK_IDENT);
  let fnPtr = newNode(NK_FN, nameTok.line, nameTok.col);
  let fnNode = changetype<AstNode>(fnPtr);
  fnNode.namePtr = nameTok.ptr;
  fnNode.nameLen = nameTok.len;
  fnNode.op = isExport | (isDeclare << 1) | irFlag | ssaFlag;
  fnNode.extPtr = lastExtPtr;
  fnNode.extLen = lastExtLen;
  fnNode.left = parseOptTypeParams(streamPtr);
  expect(streamPtr, TK_LPAREN);
  if (peek(streamPtr) != TK_RPAREN) {
    while (true) {
      let pTok = expect(streamPtr, TK_IDENT);
      expect(streamPtr, TK_COLON);
      let pTy = parseType(streamPtr);
      let pPtr = newNode(NK_PARAM, pTok.line, pTok.col);
      let pNode = changetype<AstNode>(pPtr);
      pNode.namePtr = pTok.ptr;
      pNode.nameLen = pTok.len;
      pNode.typeNode = pTy;
      appendChild(fnPtr, pPtr);
      if (!matchTok(streamPtr, TK_COMMA)) break;
    }
  }
  expect(streamPtr, TK_RPAREN);
  if (matchTok(streamPtr, TK_COLON)) {
    fnNode.extra = parseType(streamPtr);
  }
  if (isDeclare != 0 || peek(streamPtr) == TK_SEMI) {
    matchTok(streamPtr, TK_SEMI);
  } else {
    fnNode.right = parseBlock(streamPtr);
  }
  return fnPtr;
}

@unsafe
function parseTopDecl(streamPtr: usize): usize {
  skipAnnotations(streamPtr);
  let isExport = 1 if matchTok(streamPtr, TK_EXPORT) else 0;
  let isDeclare = 1 if matchTok(streamPtr, TK_DECLARE) else 0;

  let tok = tokAt(streamPtr, 0);

  if (tok.kind == TK_LBRACE) {
    return parseRecordLit(streamPtr, 0);
  }
  if (tok.kind == TK_LBRACKET) {
    return parseArrayLit(streamPtr);
  }

  if (matchTok(streamPtr, TK_METACLASS)) {
    let annPtr = lastAnnPtr;
    let nameTok = expect(streamPtr, TK_IDENT);
    let mcPtr = newNode(NK_METACLASS, nameTok.line, nameTok.col);
    let mc = changetype<AstNode>(mcPtr);
    mc.namePtr = nameTok.ptr;
    mc.nameLen = nameTok.len;
    if (matchTok(streamPtr, TK_COLON)) {
      mc.left = parseType(streamPtr);
    }
    parseRecordBodyInto(streamPtr, mcPtr);
    if (annPtr != 0) mc.extra = annPtr;
    return mcPtr;
  }

  if (matchTok(streamPtr, TK_ENTITY)) {
    let annPtr = lastAnnPtr;
    let nameTok = expect(streamPtr, TK_IDENT);
    let entPtr = newNode(NK_ENTITY, nameTok.line, nameTok.col);
    let ent = changetype<AstNode>(entPtr);
    ent.namePtr = nameTok.ptr;
    ent.nameLen = nameTok.len;
    if (matchTok(streamPtr, TK_COLON)) {
      ent.left = parseType(streamPtr);
    }
    parseRecordBodyInto(streamPtr, entPtr);
    if (annPtr != 0) ent.extra = annPtr;
    return entPtr;
  }

  if (
    tok.kind == TK_IDENT &&
    tok.len == 9 &&
    load<u8>(tok.ptr) == 105 &&
    load<u8>(tok.ptr + 1) == 110 &&
    load<u8>(tok.ptr + 2) == 116 &&
    load<u8>(tok.ptr + 3) == 101 &&
    load<u8>(tok.ptr + 4) == 114 &&
    load<u8>(tok.ptr + 5) == 102 &&
    load<u8>(tok.ptr + 6) == 97 &&
    load<u8>(tok.ptr + 7) == 99 &&
    load<u8>(tok.ptr + 8) == 101
  ) {
    advance(streamPtr);
    let nameTok = expect(streamPtr, TK_IDENT);
    let trPtr = newNode(NK_TRAIT, nameTok.line, nameTok.col);
    let tr = changetype<AstNode>(trPtr);
    tr.namePtr = nameTok.ptr;
    tr.nameLen = nameTok.len;
    tr.op = isExport;
    while (peek(streamPtr) != TK_LBRACE && peek(streamPtr) != TK_EOF) {
      advance(streamPtr);
    }
    expect(streamPtr, TK_LBRACE);
    while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
      let mExp = 1 if matchTok(streamPtr, TK_EXPORT) else 0;
      if (
        peek(streamPtr) == TK_FN ||
        (peek(streamPtr) == TK_IDENT && (tokAt(streamPtr, 1).kind == TK_LPAREN || tokAt(streamPtr, 1).kind == TK_LT))
      ) {
        appendChild(trPtr, parseFnDecl(streamPtr, mExp, 0));
      } else {
        advance(streamPtr);
      }
    }
    expect(streamPtr, TK_RBRACE);
    return trPtr;
  }

  if (
    tok.kind == TK_IDENT &&
    tok.len == 6 &&
    load<u8>(tok.ptr) == 101 &&
    load<u8>(tok.ptr + 1) == 120 &&
    load<u8>(tok.ptr + 2) == 116 &&
    load<u8>(tok.ptr + 3) == 101 &&
    load<u8>(tok.ptr + 4) == 110 &&
    load<u8>(tok.ptr + 5) == 100
  ) {
    advance(streamPtr);
    let targetTy = parseType(streamPtr);
    let tyNode = changetype<AstNode>(targetTy);
    let imPtr = newNode(NK_IMPL, tyNode.line, tyNode.col);
    let im = changetype<AstNode>(imPtr);
    im.typeNode = targetTy;
    let nt = tokAt(streamPtr, 0);
    if (
      nt.kind == TK_IDENT &&
      nt.len == 10 &&
      load<u8>(nt.ptr) == 105 &&
      load<u8>(nt.ptr + 1) == 109 &&
      load<u8>(nt.ptr + 2) == 112 &&
      load<u8>(nt.ptr + 3) == 108 &&
      load<u8>(nt.ptr + 4) == 101 &&
      load<u8>(nt.ptr + 5) == 109 &&
      load<u8>(nt.ptr + 6) == 101 &&
      load<u8>(nt.ptr + 7) == 110 &&
      load<u8>(nt.ptr + 8) == 116 &&
      load<u8>(nt.ptr + 9) == 115
    ) {
      advance(streamPtr);
      let trTok = expect(streamPtr, TK_IDENT);
      im.namePtr = trTok.ptr;
      im.nameLen = trTok.len;
    }
    while (peek(streamPtr) != TK_LBRACE && peek(streamPtr) != TK_EOF) {
      advance(streamPtr);
    }
    expect(streamPtr, TK_LBRACE);
    while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
      let mExp = 1 if matchTok(streamPtr, TK_EXPORT) else 0;
      if (
        peek(streamPtr) == TK_FN ||
        (peek(streamPtr) == TK_IDENT && (tokAt(streamPtr, 1).kind == TK_LPAREN || tokAt(streamPtr, 1).kind == TK_LT))
      ) {
        appendChild(imPtr, parseFnDecl(streamPtr, mExp, 0));
      } else {
        advance(streamPtr);
      }
    }
    expect(streamPtr, TK_RBRACE);
    return imPtr;
  }

  // `Metaclass Name (: Base)? { ... }`
  if (
    tok.kind == TK_IDENT &&
    tokAt(streamPtr, 1).kind == TK_IDENT &&
    (tokAt(streamPtr, 2).kind == TK_LBRACE || tokAt(streamPtr, 2).kind == TK_COLON)
  ) {
    let annPtr = lastAnnPtr;
    let metaTy = parseType(streamPtr);
    let nameTok = expect(streamPtr, TK_IDENT);
    let entPtr = newNode(NK_ENTITY, nameTok.line, nameTok.col);
    let ent = changetype<AstNode>(entPtr);
    ent.typeNode = metaTy;
    ent.namePtr = nameTok.ptr;
    ent.nameLen = nameTok.len;
    if (matchTok(streamPtr, TK_COLON)) {
      ent.left = parseType(streamPtr);
    }
    parseRecordBodyInto(streamPtr, entPtr);
    if (annPtr != 0) ent.extra = annPtr;
    return entPtr;
  }

  if (matchTok(streamPtr, TK_IMPORT)) {
    let impPtr = newNode(NK_IMPORT, tok.line, tok.col);
    if (matchTok(streamPtr, TK_LBRACE)) {
      while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
        advance(streamPtr);
      }
      expect(streamPtr, TK_RBRACE);
      expect(streamPtr, TK_FROM);
    }
    let pathTok = expect(streamPtr, TK_STR);
    let imp = changetype<AstNode>(impPtr);
    imp.namePtr = pathTok.ptr;
    imp.nameLen = pathTok.len;
    matchTok(streamPtr, TK_SEMI);
    return impPtr;
  }

  if (matchTok(streamPtr, TK_STRUCT)) {
    let isClass = tok.len == 5 && load<u8>(tok.ptr) == 99;
    let nameTok = expect(streamPtr, TK_IDENT);
    let stPtr = newNode( NK_CLASS if isClass else NK_STRUCT, nameTok.line, nameTok.col);
    let st = changetype<AstNode>(stPtr);
    st.namePtr = nameTok.ptr;
    st.nameLen = nameTok.len;
    st.op = isExport;
    st.left = parseOptTypeParams(streamPtr);
    applyStructAnnFlags(st, lastAnnPtr);
    if (lastAnnPtr != 0) st.extra = lastAnnPtr;
    expect(streamPtr, TK_LBRACE);
    while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
      if (
        peek(streamPtr) == TK_EXPORT &&
        (
          tokAt(streamPtr, 1).kind == TK_FN ||
          (tokAt(streamPtr, 1).kind == TK_IDENT && (tokAt(streamPtr, 2).kind == TK_LPAREN || tokAt(streamPtr, 2).kind == TK_LT))
        )
      ) {
        advance(streamPtr);
        appendChild(stPtr, parseFnDecl(streamPtr, 1, 0));
        continue;
      }
      if (
        peek(streamPtr) == TK_FN ||
        (peek(streamPtr) == TK_IDENT && (tokAt(streamPtr, 1).kind == TK_LPAREN || tokAt(streamPtr, 1).kind == TK_LT))
      ) {
        appendChild(stPtr, parseFnDecl(streamPtr, 0, 0));
        continue;
      }
      let fTok = expect(streamPtr, TK_IDENT);
      expect(streamPtr, TK_COLON);
      let fTy = parseType(streamPtr);
      let fPtr = newNode(NK_FIELD, fTok.line, fTok.col);
      let fNode = changetype<AstNode>(fPtr);
      fNode.namePtr = fTok.ptr;
      fNode.nameLen = fTok.len;
      fNode.typeNode = fTy;
      appendChild(stPtr, fPtr);
      matchTok(streamPtr, TK_SEMI);
    }
    expect(streamPtr, TK_RBRACE);
    return stPtr;
  }

  if (
    tok.kind == TK_IDENT &&
    tok.len == 7 &&
    load<u8>(tok.ptr) == 110 &&
    load<u8>(tok.ptr + 1) == 101 &&
    load<u8>(tok.ptr + 2) == 119 &&
    load<u8>(tok.ptr + 3) == 116 &&
    load<u8>(tok.ptr + 4) == 121 &&
    load<u8>(tok.ptr + 5) == 112 &&
    load<u8>(tok.ptr + 6) == 101
  ) {
    advance(streamPtr); // `newtype`
    let nameTok = expect(streamPtr, TK_IDENT);
    expect(streamPtr, TK_EQ);
    let baseTy = parseType(streamPtr);
    matchTok(streamPtr, TK_SEMI);
    let ntPtr = newNode(NK_NEWTYPE, nameTok.line, nameTok.col);
    let nt = changetype<AstNode>(ntPtr);
    nt.namePtr = nameTok.ptr;
    nt.nameLen = nameTok.len;
    nt.typeNode = baseTy;
    nt.op = isExport;
    let aCur = lastAnnPtr;
    while (aCur != 0) {
      let an = changetype<AstNode>(aCur);
      if (
        an.nameLen == 4 &&
        load<u8>(an.namePtr) == 117 && load<u8>(an.namePtr + 1) == 110 &&
        load<u8>(an.namePtr + 2) == 105 && load<u8>(an.namePtr + 3) == 116
      ) {
        nt.extPtr = an.extPtr;
        nt.extLen = an.extLen;
      }
      aCur = an.next;
    }
    return ntPtr;
  }

  if (
    tok.kind == TK_IDENT &&
    tok.len == 4 &&
    load<u8>(tok.ptr) == 101 &&
    load<u8>(tok.ptr + 1) == 110 &&
    load<u8>(tok.ptr + 2) == 117 &&
    load<u8>(tok.ptr + 3) == 109
  ) {
    advance(streamPtr); // `enum`
    let nameTok = expect(streamPtr, TK_IDENT);
    let enPtr = newNode(NK_ENUM, nameTok.line, nameTok.col);
    let en = changetype<AstNode>(enPtr);
    en.namePtr = nameTok.ptr;
    en.nameLen = nameTok.len;
    en.op = isExport;
    expect(streamPtr, TK_LBRACE);
    while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
      let vTok = expect(streamPtr, TK_IDENT);
      let vPtr = newNode(NK_PROP, vTok.line, vTok.col);
      let vn = changetype<AstNode>(vPtr);
      vn.namePtr = vTok.ptr;
      vn.nameLen = vTok.len;
      if (matchTok(streamPtr, TK_EQ)) {
        vn.right = parseExpr(streamPtr);
      } else if (matchTok(streamPtr, TK_LPAREN)) {
        if (peek(streamPtr) != TK_RPAREN) {
          vn.typeNode = parseType(streamPtr);
        }
        expect(streamPtr, TK_RPAREN);
      }
      appendChild(enPtr, vPtr);
      if (!matchTok(streamPtr, TK_COMMA)) break;
    }
    expect(streamPtr, TK_RBRACE);
    return enPtr;
  }

  if (
    tok.kind == TK_IF &&
    tokAt(streamPtr, 1).kind == TK_IDENT &&
    tokAt(streamPtr, 1).len == 8 &&
    load<u8>(tokAt(streamPtr, 1).ptr) == 99 &&
    load<u8>(tokAt(streamPtr, 1).ptr + 1) == 111
  ) {
    return parseStmt(streamPtr);
  }

  if (
    tok.kind == TK_IDENT &&
    tok.len == 5 &&
    load<u8>(tok.ptr) == 109 &&
    load<u8>(tok.ptr + 1) == 97 &&
    load<u8>(tok.ptr + 2) == 99 &&
    load<u8>(tok.ptr + 3) == 114 &&
    load<u8>(tok.ptr + 4) == 111 &&
    tokAt(streamPtr, 1).kind == TK_FN
  ) {
    advance(streamPtr); // consume `macro`
    let mPtr = parseFnDecl(streamPtr, 0, 0);
    changetype<AstNode>(mPtr).kind = NK_MACRO_FN;
    return mPtr;
  }

  if (peek(streamPtr) == TK_FN || peek(streamPtr) == TK_IR) {
    let fnPtr = parseFnDecl(streamPtr, isExport, isDeclare);
    if (lastAnnPtr != 0) {
      let fnNode = changetype<AstNode>(fnPtr);
      fnNode.typeNode = lastAnnPtr;
      let aCur = lastAnnPtr;
      while (aCur != 0) {
        let an = changetype<AstNode>(aCur);
        let isNoGc = an.nameLen == 5 && load<u8>(an.namePtr) == 110 && load<u8>(an.namePtr + 1) == 111 && load<u8>(an.namePtr + 2) == 95 && load<u8>(an.namePtr + 3) == 103 && load<u8>(an.namePtr + 4) == 99;
        let isKernel = an.nameLen == 6 && load<u8>(an.namePtr) == 107 && load<u8>(an.namePtr + 1) == 101 && load<u8>(an.namePtr + 2) == 114 && load<u8>(an.namePtr + 3) == 110 && load<u8>(an.namePtr + 4) == 101 && load<u8>(an.namePtr + 5) == 108;
        if (isNoGc || isKernel) fnNode.op = fnNode.op | 16;
        aCur = an.next;
      }
    }
    return fnPtr;
  }

  if (matchTok(streamPtr, TK_LET)) {
    let nameTok = expect(streamPtr, TK_IDENT);
    let gPtr = newNode(NK_GLOBAL_LET, nameTok.line, nameTok.col);
    let gNode = changetype<AstNode>(gPtr);
    gNode.namePtr = nameTok.ptr;
    gNode.nameLen = nameTok.len;
    gNode.op = isExport;
    if (matchTok(streamPtr, TK_COLON)) {
      gNode.typeNode = parseType(streamPtr);
    }
    if (matchTok(streamPtr, TK_EQ)) {
      gNode.right = parseExpr(streamPtr);
    }
    matchTok(streamPtr, TK_SEMI);
    return gPtr;
  }

  syntaxError(tok);
  if (parserRecoverMode != 0 && tok.kind != TK_EOF) {
    advance(streamPtr);
  }
  return 0;
}

export function parseProgram(streamPtr: usize): usize {
  let progPtr = newNode(NK_PROGRAM, 1, 1);
  while (peek(streamPtr) != TK_EOF) {
    let beforePos = changetype<TokenStream>(streamPtr).pos;
    let decl = parseTopDecl(streamPtr);
    appendChild(progPtr, decl);
    if (changetype<TokenStream>(streamPtr).pos == beforePos && peek(streamPtr) != TK_EOF) {
      advance(streamPtr);
    }
  }
  return progPtr;
}
