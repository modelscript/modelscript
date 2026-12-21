// SPDX-License-Identifier: AGPL-3.0-or-later
import { s0Alloc, host_eprint, host_exit, printI32 } from "./arena";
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
  NK_NEW_EXPR,
  NK_DELETE_STMT,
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
  NK_THROW,
  NK_TRY,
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
  TK_DOTDOT_EQ,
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
  TK_NULL,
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
  TK_TMPL_HEAD,
  TK_TMPL_MID,
  TK_TMPL_TAIL,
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

function appendEprintInt(buf: usize, pos: i32, v: i32): i32 {
  if (v == 0) {
    store<u8>(buf + pos, 48);
    return pos + 1;
  }
  let tmp = s0Alloc(16);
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

function syntaxError(tok: Token): void {
  if (parserRecoverMode != 0) {
    let ln = (tok.line if tok.line > 0 else 1);
    let cl = (tok.col if tok.col > 0 else 1);
    if (ln == lastErrLine && cl == lastErrCol) return;
    lastErrLine = ln;
    lastErrCol = cl;
    let eb = s0Alloc(256);
    let ep = 0;
    let tokSpan = (tok.len if tok.len > 0 else 1);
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
    let tlen = (tok.len if tok.len < 32 else 32);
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
  let nodePtr: usize = 0;
  let tok = tokAt(streamPtr, 0);
  if (matchTok(streamPtr, TK_LPAREN)) {
    // Function type `(T1, T2) => R` or parenthesized type `(T)`
    let innerTy: usize = 0;
    let sawComma = false;
    if (peek(streamPtr) != TK_RPAREN) {
      innerTy = parseType(streamPtr);
      while (matchTok(streamPtr, TK_COMMA)) {
        sawComma = true;
        if (peek(streamPtr) != TK_RPAREN) parseType(streamPtr);
      }
    }
    expect(streamPtr, TK_RPAREN);
    if (matchTok(streamPtr, TK_ARROW)) {
      parseType(streamPtr);
      nodePtr = newNode(NK_TYPE_NAMED, tok.line, tok.col);
      let fnName = s0Alloc(3);
      store<u8>(fnName, 70); store<u8>(fnName + 1, 110); store<u8>(fnName + 2, 0); // "Fn"
      changetype<AstNode>(nodePtr).namePtr = fnName;
      changetype<AstNode>(nodePtr).nameLen = 2;
    } else if (innerTy != 0 && !sawComma) {
      nodePtr = innerTy;
    } else {
      nodePtr = newNode(NK_TYPE_NAMED, tok.line, tok.col);
      let fnName = s0Alloc(3);
      store<u8>(fnName, 70); store<u8>(fnName + 1, 110); store<u8>(fnName + 2, 0);
      changetype<AstNode>(nodePtr).namePtr = fnName;
      changetype<AstNode>(nodePtr).nameLen = 2;
    }
  } else {
    tok = expect(streamPtr, TK_IDENT);
    nodePtr = newNode(NK_TYPE_NAMED, tok.line, tok.col);
    let node = changetype<AstNode>(nodePtr);
    node.namePtr = tok.ptr;
    node.nameLen = tok.len;
    if (matchTok(streamPtr, TK_LT)) {
      appendChild(nodePtr, parseType(streamPtr));
      while (matchTok(streamPtr, TK_COMMA)) {
        appendChild(nodePtr, parseType(streamPtr));
      }
      if (peek(streamPtr) == TK_SHR) {
        let shrTok = tokAt(streamPtr, 0);
        shrTok.kind = TK_GT;
        shrTok.len = 1;
      } else {
        expect(streamPtr, TK_GT);
      }
    }
  }
  while (peek(streamPtr) == TK_STAR || peek(streamPtr) == TK_QUESTION || (peek(streamPtr) == TK_LBRACKET && tokAt(streamPtr, 1).kind == TK_RBRACKET)) {
    if (peek(streamPtr) == TK_STAR) {
      let ak = tokAt(streamPtr, 1).kind;
      if (ak == TK_INT || ak == TK_FLOAT || ak == TK_IDENT || ak == TK_LPAREN) break;
    }
    if (matchTok(streamPtr, TK_QUESTION)) continue;
    if (matchTok(streamPtr, TK_LBRACKET)) {
      expect(streamPtr, TK_RBRACKET);
      let slNode = newNode(NK_TYPE_NAMED, tok.line, tok.col);
      let sName = s0Alloc(6);
      store<u8>(sName, 83); store<u8>(sName + 1, 108); store<u8>(sName + 2, 105);
      store<u8>(sName + 3, 99); store<u8>(sName + 4, 101); store<u8>(sName + 5, 0); // "Slice"
      changetype<AstNode>(slNode).namePtr = sName;
      changetype<AstNode>(slNode).nameLen = 5;
      appendChild(slNode, nodePtr);
      nodePtr = slNode;
      continue;
    }
    advance(streamPtr);
    let ptrNode = newNode(NK_TYPE_NAMED, tok.line, tok.col);
    let pn = changetype<AstNode>(ptrNode);
    let pName = s0Alloc(4);
    store<u8>(pName, 112); store<u8>(pName + 1, 116); store<u8>(pName + 2, 114); store<u8>(pName + 3, 0); // "ptr"
    changetype<AstNode>(ptrNode).namePtr = pName;
    pn.nameLen = 3;
    appendChild(ptrNode, nodePtr);
    nodePtr = ptrNode;
  }
  return nodePtr;
}

let lastExtPtr: usize = 0;
let lastExtLen: i32 = 0;
let lastAnnPtr: usize = 0;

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
            // First string literal in @external("mod", "name") is module on ann.extPtr; last is import name
            lastExtPtr = tok.ptr;
            lastExtLen = tok.len;
            if (ann.extLen == 0) {
              ann.extPtr = tok.ptr;
              ann.extLen = tok.len;
            }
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

function tokHasPrefix6(tok: Token, a: u8, b: u8, c: u8, d: u8, e: u8, f: u8): bool {
  if (tok.len < 6) return false;
  return load<u8>(tok.ptr) == a && load<u8>(tok.ptr + 1) == b && load<u8>(tok.ptr + 2) == c &&
    load<u8>(tok.ptr + 3) == d && load<u8>(tok.ptr + 4) == e && load<u8>(tok.ptr + 5) == f;
}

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

let s0CoalesceCounter: i32 = 0;

function makeTempIdentName(p0: u8, p1: u8, outLenPtr: usize): usize {
  let n: i32 = s0CoalesceCounter;
  s0CoalesceCounter += 1;
  let buf = s0Alloc(20);
  store<u8>(buf, 95);       // '_'
  store<u8>(buf + 1, 95);   // '_'
  store<u8>(buf + 2, 115);  // 's'
  store<u8>(buf + 3, 48);   // '0'
  store<u8>(buf + 4, p0);
  store<u8>(buf + 5, p1);
  let pos: i32 = 6;
  if (n == 0) {
    store<u8>(buf + 6, 48);
    pos = 7;
  } else {
    let tmp = s0Alloc(12);
    let k: i32 = 0;
    while (n > 0) {
      store<u8>(tmp + (k as usize), (48 + (n % 10)) as u8);
      n = n / 10;
      k += 1;
    }
    while (k > 0) {
      k -= 1;
      store<u8>(buf + (pos as usize), load<u8>(tmp + (k as usize)));
      pos += 1;
    }
  }
  store<u8>(buf + (pos as usize), 0);
  store<i32>(outLenPtr, pos);
  return buf;
}

function makeNullNode(line: i32, col: i32): usize {
  let nPtr = newNode(NK_INT, line, col);
  let n = changetype<AstNode>(nPtr);
  n.intVal = 0;
  n.intVal64 = 0 as i64;
  n.op = 1;
  return nPtr;
}

function cloneIdentNode(srcPtr: usize): usize {
  let src = changetype<AstNode>(srcPtr);
  let dstPtr = newNode(NK_IDENT, src.line, src.col);
  let dst = changetype<AstNode>(dstPtr);
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  return dstPtr;
}

function lowerNullCoalesce(left: usize, right: usize, line: i32, col: i32): usize {
  let isIdent = changetype<AstNode>(left).kind == NK_IDENT;
  let base1: usize = 0;
  let base2: usize = 0;
  let letPtr: usize = 0;
  if (isIdent) {
    base1 = cloneIdentNode(left);
    base2 = cloneIdentNode(left);
  } else {
    let lenOut = s0Alloc(4);
    let tmpPtr = makeTempIdentName(110, 99, lenOut); // "__s0ncN"
    let tmpLen = load<i32>(lenOut);
    letPtr = newNode(NK_LET, line, col);
    let ln = changetype<AstNode>(letPtr);
    ln.namePtr = tmpPtr;
    ln.nameLen = tmpLen;
    ln.right = left;
    base1 = newNode(NK_IDENT, line, col);
    changetype<AstNode>(base1).namePtr = tmpPtr;
    changetype<AstNode>(base1).nameLen = tmpLen;
    base2 = newNode(NK_IDENT, line, col);
    changetype<AstNode>(base2).namePtr = tmpPtr;
    changetype<AstNode>(base2).nameLen = tmpLen;
  }
  let zeroPtr = newNode(NK_INT, line, col);
  let cmpPtr = newNode(NK_BINARY, line, col);
  let cmp = changetype<AstNode>(cmpPtr);
  cmp.op = TK_NEQ;
  cmp.left = base1;
  cmp.right = zeroPtr;
  let ternPtr = newNode(NK_TERNARY, line, col);
  let tern = changetype<AstNode>(ternPtr);
  tern.left = cmpPtr;
  tern.right = base2;
  tern.extra = right;
  if (isIdent) return ternPtr;
  let blkPtr = newNode(NK_BLOCK, line, col);
  appendChild(blkPtr, letPtr);
  appendChild(blkPtr, ternPtr);
  return blkPtr;
}

function isMatchAhead(streamPtr: usize): bool {
  let tok0 = tokAt(streamPtr, 0);
  let isSw = tok0.kind == TK_SWITCH;
  let isM = tok0.kind == TK_IDENT && tokIsWord(tok0, 109, 97, 116, 99, 104, 0, 5);
  if (!isSw && !isM) return false;
  if (tokAt(streamPtr, 1).kind != TK_LPAREN) return false;
  let off = 2;
  let depth = 1;
  while (depth > 0 && off < 128) {
    let k = tokAt(streamPtr, off).kind;
    if (k == TK_EOF) return false;
    if (k == TK_LPAREN) depth += 1;
    else if (k == TK_RPAREN) depth -= 1;
    off += 1;
  }
  if (depth != 0 || tokAt(streamPtr, off).kind != TK_LBRACE) return false;
  if (isSw) {
    let firstArmKind = tokAt(streamPtr, off + 1).kind;
    return firstArmKind != TK_CASE && firstArmKind != TK_DEFAULT && firstArmKind != TK_RBRACE;
  }
  return true;
}

function makeTempIdent(p0: u8, p1: u8, line: i32, col: i32, outLenPtr: usize): usize {
  let ptr = makeTempIdentName(p0, p1, outLenPtr);
  let id = newNode(NK_IDENT, line, col);
  changetype<AstNode>(id).namePtr = ptr;
  changetype<AstNode>(id).nameLen = load<i32>(outLenPtr);
  return id;
}

function parseMatchPatCond(streamPtr: usize, swPtr: usize, swLen: i32, line: i32, col: i32): usize {
  let cond: usize = 0;
  while (true) {
    let pt = tokAt(streamPtr, 0);
    if (pt.kind == TK_IDENT && pt.len == 1 && load<u8>(pt.ptr) == 95) {
      advance(streamPtr);
      return 0; // wildcard `_`
    }
    let patVal = parseBinary(streamPtr, 5); // stops before `|` (prec 4) and `=>` (prec 0)
    let idNode = newNode(NK_IDENT, pt.line, pt.col);
    changetype<AstNode>(idNode).namePtr = swPtr;
    changetype<AstNode>(idNode).nameLen = swLen;
    let eqNode = newNode(NK_BINARY, pt.line, pt.col);
    let eqn = changetype<AstNode>(eqNode);
    eqn.op = TK_EQEQ;
    eqn.left = idNode;
    eqn.right = patVal;
    if (cond == 0) {
      cond = eqNode;
    } else {
      let orNode = newNode(NK_BINARY, pt.line, pt.col);
      let orn = changetype<AstNode>(orNode);
      orn.op = TK_OROR;
      orn.left = cond;
      orn.right = eqNode;
      cond = orNode;
    }
    if (!matchTok(streamPtr, TK_PIPE)) break;
  }
  let _l = line; let _c = col;
  return cond;
}

@reference
struct S0MatchArm {
  cond: usize;
  body: usize;
  line: i32;
  col: i32;
  next: usize;
}

function parseMatch(streamPtr: usize, isExpr: bool): usize {
  let kwTok = advance(streamPtr); // `match`
  expect(streamPtr, TK_LPAREN);
  let scrutinee = parseExpr(streamPtr);
  expect(streamPtr, TK_RPAREN);
  expect(streamPtr, TK_LBRACE);

  let lenOut = s0Alloc(4);
  let swPtr = makeTempIdentName(109, 116, lenOut); // "__s0mtN"
  let swLen = load<i32>(lenOut);

  let blk = newNode(NK_BLOCK, kwTok.line, kwTok.col);
  let letSw = newNode(NK_LET, kwTok.line, kwTok.col);
  let lsw = changetype<AstNode>(letSw);
  lsw.namePtr = swPtr;
  lsw.nameLen = swLen;
  lsw.right = scrutinee;
  appendChild(blk, letSw);

  let armHead: usize = 0;
  let armTail: usize = 0;
  let defBody: usize = 0;

  while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
    let at = tokAt(streamPtr, 0);
    let cond = parseMatchPatCond(streamPtr, swPtr, swLen, at.line, at.col);
    expect(streamPtr, TK_ARROW);
    let body: usize = 0;
    if (isExpr) {
      body = (parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseExpr(streamPtr));
    } else {
      body = (parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr));
    }
    if (cond == 0) {
      defBody = body;
    } else {
      let aPtr = s0Alloc(sizeof(S0MatchArm));
      let a = changetype<S0MatchArm>(aPtr);
      a.cond = cond;
      a.body = body;
      a.line = at.line;
      a.col = at.col;
      a.next = 0;
      if (armTail == 0) armHead = aPtr;
      else changetype<S0MatchArm>(armTail).next = aPtr;
      armTail = aPtr;
    }
    if (!matchTok(streamPtr, TK_COMMA)) matchTok(streamPtr, TK_SEMI);
  }
  expect(streamPtr, TK_RBRACE);

  if (isExpr) {
    let curExpr: usize = (defBody if defBody != 0 else newNode(NK_INT, kwTok.line, kwTok.col));
    // Fold arms right-to-left via reverse list
    let rev: usize = 0;
    let ac = armHead;
    while (ac != 0) {
      let an = changetype<S0MatchArm>(ac);
      let nxt = an.next;
      an.next = rev;
      rev = ac;
      ac = nxt;
    }
    ac = rev;
    while (ac != 0) {
      let an = changetype<S0MatchArm>(ac);
      let tern = newNode(NK_TERNARY, an.line, an.col);
      let tn = changetype<AstNode>(tern);
      tn.left = an.cond;
      tn.right = an.body;
      tn.extra = curExpr;
      curExpr = tern;
      ac = an.next;
    }
    appendChild(blk, curExpr);
  } else {
    let rootIf: usize = 0;
    let lastIf: usize = 0;
    let ac = armHead;
    while (ac != 0) {
      let an = changetype<S0MatchArm>(ac);
      let ifPtr = newNode(NK_IF, an.line, an.col);
      let ifN = changetype<AstNode>(ifPtr);
      ifN.left = an.cond;
      ifN.right = an.body;
      if (rootIf == 0) rootIf = ifPtr;
      else changetype<AstNode>(lastIf).extra = ifPtr;
      lastIf = ifPtr;
      ac = an.next;
    }
    if (lastIf != 0 && defBody != 0) changetype<AstNode>(lastIf).extra = defBody;
    if (rootIf != 0) appendChild(blk, rootIf);
    else if (defBody != 0) appendChild(blk, defBody);
  }
  return blk;
}

function parsePrimary(streamPtr: usize): usize {
  let tok = tokAt(streamPtr, 0);
  if (isMatchAhead(streamPtr)) {
    return parseMatch(streamPtr, true);
  }
  if (tok.kind == TK_TMPL_HEAD) {
    let headTok = advance(streamPtr);
    let fPtr = newNode(NK_FSTR, headTok.line, headTok.col);
    if (headTok.len > 0) {
      let s0 = newNode(NK_STR, headTok.line, headTok.col);
      changetype<AstNode>(s0).namePtr = headTok.ptr;
      changetype<AstNode>(s0).nameLen = headTok.len;
      appendChild(fPtr, s0);
    }
    appendChild(fPtr, parseExpr(streamPtr));
    while (peek(streamPtr) == TK_TMPL_MID) {
      let mTok = advance(streamPtr);
      if (mTok.len > 0) {
        let sm = newNode(NK_STR, mTok.line, mTok.col);
        changetype<AstNode>(sm).namePtr = mTok.ptr;
        changetype<AstNode>(sm).nameLen = mTok.len;
        appendChild(fPtr, sm);
      }
      appendChild(fPtr, parseExpr(streamPtr));
    }
    let tailTok = expect(streamPtr, TK_TMPL_TAIL);
    if (tailTok.len > 0) {
      let st = newNode(NK_STR, tailTok.line, tailTok.col);
      changetype<AstNode>(st).namePtr = tailTok.ptr;
      changetype<AstNode>(st).nameLen = tailTok.len;
      appendChild(fPtr, st);
    }
    return fPtr;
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
  if (tok.kind == TK_NULL) {
    advance(streamPtr);
    return makeNullNode(tok.line, tok.col);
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
    if (
      tok.len == 3 &&
      load<u8>(tok.ptr) == 110 &&
      load<u8>(tok.ptr + 1) == 101 &&
      load<u8>(tok.ptr + 2) == 119 &&
      (tokAt(streamPtr, 1).kind == TK_IDENT || tokAt(streamPtr, 1).kind == TK_LT)
    ) {
      advance(streamPtr); // `new`
      let np = newNode(NK_NEW_EXPR, tok.line, tok.col);
      let nn = changetype<AstNode>(np);
      if (matchTok(streamPtr, TK_LT)) {
        nn.extra = parseType(streamPtr);
        expect(streamPtr, TK_GT);
      }
      nn.typeNode = parseType(streamPtr);
      expect(streamPtr, TK_LPAREN);
      while (peek(streamPtr) != TK_RPAREN && peek(streamPtr) != TK_EOF) {
        appendChild(np, parseExpr(streamPtr));
        if (!matchTok(streamPtr, TK_COMMA)) break;
      }
      expect(streamPtr, TK_RPAREN);
      return np;
    }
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

// Detect `ident<Type, ...>(...)` or `ident<Type, ...> { ... }` without backtracking ambiguity
function isGenericCallAhead(streamPtr: usize): bool {
  if (tokAt(streamPtr, 0).kind != TK_LT) return false;
  if (tokAt(streamPtr, 1).kind != TK_IDENT) return false;
  let off = 1;
  let depth = 1;
  while (depth > 0 && off < 64) {
    let k = tokAt(streamPtr, off).kind;
    if (k == TK_LT) depth += 1;
    else if (k == TK_GT) depth -= 1;
    else if (k == TK_SHR) depth -= 2;
    else if (k != TK_IDENT && k != TK_COMMA && k != TK_STAR && k != TK_QUESTION) return false;
    off += 1;
  }
  if (depth != 0) return false;
  let after = tokAt(streamPtr, off).kind;
  return after == TK_LPAREN || after == TK_LBRACE || after == TK_DOT;
}

// Detect `sizeof(Ident<Type, ...>[*|?]*)` so generic type args inside `sizeof(...)` parse as types.
function isGenericTypeInSizeofAhead(streamPtr: usize): bool {
  if (tokAt(streamPtr, 0).kind != TK_IDENT) return false;
  if (tokAt(streamPtr, 1).kind != TK_LT) return false;
  let off = 2;
  let depth = 1;
  while (depth > 0 && off < 64) {
    let k = tokAt(streamPtr, off).kind;
    if (k == TK_LT) depth += 1;
    else if (k == TK_GT) depth -= 1;
    else if (k == TK_SHR) depth -= 2;
    else if (k != TK_IDENT && k != TK_COMMA && k != TK_STAR && k != TK_QUESTION) return false;
    off += 1;
  }
  if (depth != 0) return false;
  while (off < 64) {
    let k = tokAt(streamPtr, off).kind;
    if (k == TK_STAR || k == TK_QUESTION) off += 1;
    else break;
  }
  return tokAt(streamPtr, off).kind == TK_RPAREN;
}

function isSizeofIdentNode(exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  let n = changetype<AstNode>(exprPtr);
  if (n.kind != NK_IDENT || n.nameLen != 6 || n.namePtr == 0) return false;
  return load<u8>(n.namePtr) == 115 && // s
    load<u8>(n.namePtr + 1) == 105 && // i
    load<u8>(n.namePtr + 2) == 122 && // z
    load<u8>(n.namePtr + 3) == 101 && // e
    load<u8>(n.namePtr + 4) == 111 && // o
    load<u8>(n.namePtr + 5) == 102; // f
}

function isContractKw(tok: Token): bool {
  if (tok.kind != TK_IDENT || tok.ptr == 0) return false;
  if (tok.len == 6) {
    return load<u8>(tok.ptr) == 101 && // e
      load<u8>(tok.ptr + 1) == 110 && // n
      load<u8>(tok.ptr + 2) == 115 && // s
      load<u8>(tok.ptr + 3) == 117 && // u
      load<u8>(tok.ptr + 4) == 114 && // r
      load<u8>(tok.ptr + 5) == 101; // e
  }
  if (tok.len == 7) {
    return load<u8>(tok.ptr) == 114 && // r
      load<u8>(tok.ptr + 1) == 101 && // e
      load<u8>(tok.ptr + 2) == 113 && // q
      load<u8>(tok.ptr + 3) == 117 && // u
      load<u8>(tok.ptr + 4) == 105 && // i
      load<u8>(tok.ptr + 5) == 114 && // r
      load<u8>(tok.ptr + 6) == 101; // e
  }
  return false;
}

function parsePostfix(streamPtr: usize): usize {
  let expr = parsePrimary(streamPtr);
  while (true) {
    let tok = tokAt(streamPtr, 0);
    if (isGenericCallAhead(streamPtr)) {
      advance(streamPtr); // '<'
      let typeArg = parseType(streamPtr);
      let taTail = typeArg;
      while (matchTok(streamPtr, TK_COMMA)) {
        let nextTa = parseType(streamPtr);
        changetype<AstNode>(taTail).next = nextTa;
        taTail = nextTa;
      }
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
      if (matchTok(streamPtr, TK_DOT)) {
        let memberTok = expect(streamPtr, TK_IDENT);
        let memPtr = newNode(NK_MEMBER, memberTok.line, memberTok.col);
        let mem = changetype<AstNode>(memPtr);
        mem.left = expr;
        mem.namePtr = memberTok.ptr;
        mem.nameLen = memberTok.len;
        mem.extra = typeArg;
        expr = memPtr;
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
      if (isSizeofIdentNode(expr) && isGenericTypeInSizeofAhead(streamPtr)) {
        appendChild(callPtr, parseType(streamPtr));
        expect(streamPtr, TK_RPAREN);
        expr = callPtr;
        continue;
      }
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
      let isIdent = changetype<AstNode>(expr).kind == NK_IDENT;
      let base1: usize = 0;
      let base2: usize = 0;
      let letPtr: usize = 0;
      if (isIdent) {
        base1 = cloneIdentNode(expr);
        base2 = cloneIdentNode(expr);
      } else {
        let lenOut = s0Alloc(4);
        let tmpPtr = makeTempIdentName(111, 99, lenOut); // "__s0ocN"
        let tmpLen = load<i32>(lenOut);
        letPtr = newNode(NK_LET, memberTok.line, memberTok.col);
        let ln = changetype<AstNode>(letPtr);
        ln.namePtr = tmpPtr;
        ln.nameLen = tmpLen;
        ln.right = expr;
        base1 = newNode(NK_IDENT, memberTok.line, memberTok.col);
        changetype<AstNode>(base1).namePtr = tmpPtr;
        changetype<AstNode>(base1).nameLen = tmpLen;
        base2 = newNode(NK_IDENT, memberTok.line, memberTok.col);
        changetype<AstNode>(base2).namePtr = tmpPtr;
        changetype<AstNode>(base2).nameLen = tmpLen;
      }
      let zeroPtr = newNode(NK_INT, memberTok.line, memberTok.col);
      let cmpPtr = newNode(NK_BINARY, memberTok.line, memberTok.col);
      let cmp = changetype<AstNode>(cmpPtr);
      cmp.op = TK_NEQ;
      cmp.left = base1;
      cmp.right = zeroPtr;

      let memPtr = newNode(NK_MEMBER, memberTok.line, memberTok.col);
      let mem = changetype<AstNode>(memPtr);
      mem.left = base2;
      mem.namePtr = memberTok.ptr;
      mem.nameLen = memberTok.len;

      let thenExpr: usize = memPtr;
      if (isGenericCallAhead(streamPtr)) {
        advance(streamPtr); // '<'
        let typeArg = parseType(streamPtr);
        let taTail = typeArg;
        while (matchTok(streamPtr, TK_COMMA)) {
          let nextTa = parseType(streamPtr);
          changetype<AstNode>(taTail).next = nextTa;
          taTail = nextTa;
        }
        if (peek(streamPtr) == TK_SHR) {
          let shrTok = tokAt(streamPtr, 0);
          shrTok.kind = TK_GT;
          shrTok.len = 1;
        } else {
          expect(streamPtr, TK_GT);
        }
        expect(streamPtr, TK_LPAREN);
        let callPtr = newNode(NK_CALL, memberTok.line, memberTok.col);
        changetype<AstNode>(callPtr).left = memPtr;
        changetype<AstNode>(callPtr).extra = typeArg;
        if (peek(streamPtr) != TK_RPAREN) {
          appendChild(callPtr, parseExpr(streamPtr));
          while (matchTok(streamPtr, TK_COMMA)) {
            appendChild(callPtr, parseExpr(streamPtr));
          }
        }
        expect(streamPtr, TK_RPAREN);
        thenExpr = callPtr;
      } else if (matchTok(streamPtr, TK_LPAREN)) {
        let callPtr = newNode(NK_CALL, memberTok.line, memberTok.col);
        changetype<AstNode>(callPtr).left = memPtr;
        if (peek(streamPtr) != TK_RPAREN) {
          let firstArg = parseExpr(streamPtr);
          appendChild(callPtr, firstArg);
          while (matchTok(streamPtr, TK_COMMA)) {
            appendChild(callPtr, parseExpr(streamPtr));
          }
        }
        expect(streamPtr, TK_RPAREN);
        thenExpr = callPtr;
      }

      let ternPtr = newNode(NK_TERNARY, memberTok.line, memberTok.col);
      let tern = changetype<AstNode>(ternPtr);
      tern.op = 1;
      tern.left = cmpPtr;
      tern.right = thenExpr;
      tern.extra = makeNullNode(memberTok.line, memberTok.col);

      if (isIdent) {
        expr = ternPtr;
      } else {
        let blkPtr = newNode(NK_BLOCK, memberTok.line, memberTok.col);
        appendChild(blkPtr, letPtr);
        appendChild(blkPtr, ternPtr);
        expr = blkPtr;
      }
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
        let hiExpr: usize = (parseExpr(streamPtr) if peek(streamPtr) != TK_RBRACKET else 0);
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
        let hiExpr: usize = (parseExpr(streamPtr) if peek(streamPtr) != TK_RBRACKET else 0);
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
      a.op = (TK_PLUSEQ if tok.kind == TK_PLUSPLUS else TK_MINUSEQ);
      a.left = expr;
      a.right = onePtr;
      expr = assignPtr;
      continue;
    }
    break;
  }
  return expr;
}


function isIdentWord(tok: Token, c0: i32, c1: i32, c2: i32, c3: i32, c4: i32, c5: i32, len: i32): bool {
  if (tok.kind != TK_IDENT || tok.len != len) return false;
  if (len > 0 && (load<u8>(tok.ptr) as i32) != c0) return false;
  if (len > 1 && (load<u8>(tok.ptr + 1) as i32) != c1) return false;
  if (len > 2 && (load<u8>(tok.ptr + 2) as i32) != c2) return false;
  if (len > 3 && (load<u8>(tok.ptr + 3) as i32) != c3) return false;
  if (len > 4 && (load<u8>(tok.ptr + 4) as i32) != c4) return false;
  if (len > 5 && (load<u8>(tok.ptr + 5) as i32) != c5) return false;
  return true;
}

function parseUnary(streamPtr: usize): usize {
  let tok = tokAt(streamPtr, 0);
  if (isIdentWord(tok, 116, 114, 121, 0, 0, 0, 3)) { // "try"
    advance(streamPtr);
    let tPtr = newNode(NK_TRY, tok.line, tok.col);
    let tn = changetype<AstNode>(tPtr);
    tn.left = parseUnary(streamPtr);
    let nxt = tokAt(streamPtr, 0);
    if (isIdentWord(nxt, 99, 97, 116, 99, 104, 0, 5)) { // "catch"
      advance(streamPtr);
      if (matchTok(streamPtr, TK_LPAREN)) {
        let errTok = expect(streamPtr, TK_IDENT);
        expect(streamPtr, TK_RPAREN);
        tn.op = 1;
        tn.namePtr = errTok.ptr;
        tn.nameLen = errTok.len;
        tn.right = parseBlock(streamPtr);
      } else {
        tn.op = 2;
        tn.right = parseUnary(streamPtr);
      }
    }
    return tPtr;
  }
  if (tok.kind == TK_MINUS || tok.kind == TK_BANG || tok.kind == TK_TILDE || tok.kind == TK_STAR || tok.kind == TK_AMP) {
    advance(streamPtr);
    let operand = parseUnary(streamPtr);
    if (tok.kind == TK_MINUS && operand != 0 && changetype<AstNode>(operand).kind == NK_INT && changetype<AstNode>(operand).op == 0) {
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
  if (kind == TK_DOTDOT || kind == TK_DOTDOT_EQ) return 10;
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
    if (tok.kind == TK_QMARK_QMARK) {
      left = lowerNullCoalesce(left, right, tok.line, tok.col);
      continue;
    }
    let binPtr = newNode(
      (NK_RANGE if (tok.kind == TK_DOTDOT || tok.kind == TK_DOTDOT_EQ) else NK_BINARY),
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
  let nextK = tokAt(streamPtr, off).kind;
  if (nextK == TK_ARROW) return true;
  if (nextK != TK_COLON) return false;
  off += 1;
  let angleDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (true) {
    let k = tokAt(streamPtr, off).kind;
    if (k == TK_EOF) return false;
    let atTop = (angleDepth == 0 && parenDepth == 0 && bracketDepth == 0);
    if (atTop && k == TK_ARROW) return true;
    if (atTop && (k == TK_SEMI || k == TK_LBRACE || k == TK_RBRACE || k == TK_EQ || k == TK_COMMA)) return false;
    if (k == TK_LT) angleDepth += 1;
    else if (k == TK_GT && angleDepth > 0) angleDepth -= 1;
    else if (k == TK_SHR && angleDepth >= 2) angleDepth -= 2;
    else if (k == TK_LPAREN) parenDepth += 1;
    else if (k == TK_RPAREN && parenDepth > 0) parenDepth -= 1;
    else if (k == TK_LBRACKET) bracketDepth += 1;
    else if (k == TK_RBRACKET && bracketDepth > 0) bracketDepth -= 1;
    off += 1;
  }
}

function cloneAstExpr(srcPtr: usize): usize {
  if (srcPtr == 0) return 0;
  let src = changetype<AstNode>(srcPtr);
  let dstPtr = newNode(src.kind, src.line, src.col);
  let dst = changetype<AstNode>(dstPtr);
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.typeNode = cloneAstExpr(src.typeNode);
  dst.left = cloneAstExpr(src.left);
  dst.right = cloneAstExpr(src.right);
  dst.extra = cloneAstExpr(src.extra);
  let child = src.firstChild;
  while (child != 0) {
    appendChild(dstPtr, cloneAstExpr(child));
    child = changetype<AstNode>(child).next;
  }
  dst.resolvedType = src.resolvedType;
  dst.resolvedIdx = src.resolvedIdx;
  dst.extPtr = src.extPtr;
  dst.extLen = src.extLen;
  dst.endLine = src.endLine;
  dst.endCol = src.endCol;
  dst.intVal64 = src.intVal64;
  dst.throwsType = cloneAstExpr(src.throwsType);
  return dstPtr;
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
    changetype<AstNode>(lamPtr).right = (parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseExpr(streamPtr));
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
    if (matchTok(streamPtr, TK_COLON)) {
      changetype<AstNode>(lamPtr).typeNode = parseType(streamPtr);
    }
    expect(streamPtr, TK_ARROW);
    changetype<AstNode>(lamPtr).right = (parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseExpr(streamPtr));
    return lamPtr;
  }
  let left = parseTernary(streamPtr);
  let tok = tokAt(streamPtr, 0);
  if (isIdentWord(tok, 99, 97, 116, 99, 104, 0, 5)) { // postfix `expr catch ...`
    advance(streamPtr);
    let tPtr = newNode(NK_TRY, tok.line, tok.col);
    let tn = changetype<AstNode>(tPtr);
    tn.left = left;
    if (matchTok(streamPtr, TK_LPAREN)) {
      let errTok = expect(streamPtr, TK_IDENT);
      expect(streamPtr, TK_RPAREN);
      tn.op = 1;
      tn.namePtr = errTok.ptr;
      tn.nameLen = errTok.len;
      tn.right = parseBlock(streamPtr);
    } else {
      tn.op = 2;
      tn.right = parseUnary(streamPtr);
    }
    return tPtr;
  }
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
    bin.left = cloneAstExpr(left);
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

function swHasBreak(stmtPtr: usize, depth: i32): bool {
  if (stmtPtr == 0 || depth > 96) return false;
  let n = changetype<AstNode>(stmtPtr);
  if (n.kind == NK_BREAK) return true;
  if (n.kind == NK_WHILE || n.kind == NK_FOR || n.kind == NK_FOR_IN) return false;
  if (n.kind == NK_IF) return swHasBreak(n.right, depth + 1) || swHasBreak(n.extra, depth + 1);
  if (n.kind == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) {
      if (swHasBreak(c, depth + 1)) return true;
      c = changetype<AstNode>(c).next;
    }
  }
  return false;
}

function swEndsWithExit(stmtPtr: usize, depth: i32): bool {
  if (stmtPtr == 0 || depth > 96) return false;
  let n = changetype<AstNode>(stmtPtr);
  if (n.kind == NK_BREAK || n.kind == NK_RETURN || n.kind == NK_CONTINUE || n.kind == NK_THROW) return true;
  if (n.kind == NK_IF) return n.right != 0 && n.extra != 0 && swEndsWithExit(n.right, depth + 1) && swEndsWithExit(n.extra, depth + 1);
  if (n.kind == NK_BLOCK) {
    let last: usize = 0;
    let c = n.firstChild;
    while (c != 0) { last = c; c = changetype<AstNode>(c).next; }
    return swEndsWithExit(last, depth + 1);
  }
  return false;
}

function swMakeSetBool(namePtr: usize, nameLen: i32, val: i32, line: i32, col: i32): usize {
  let id = newNode(NK_IDENT, line, col);
  changetype<AstNode>(id).namePtr = namePtr;
  changetype<AstNode>(id).nameLen = nameLen;
  let bNode = newNode(NK_BOOL, line, col);
  changetype<AstNode>(bNode).intVal = val;
  let asg = newNode(NK_ASSIGN, line, col);
  let an = changetype<AstNode>(asg);
  an.op = TK_EQ;
  an.left = id;
  an.right = bNode;
  let es = newNode(NK_EXPR_STMT, line, col);
  changetype<AstNode>(es).left = asg;
  return es;
}

function swMakeNotIdent(namePtr: usize, nameLen: i32, line: i32, col: i32): usize {
  let id = newNode(NK_IDENT, line, col);
  changetype<AstNode>(id).namePtr = namePtr;
  changetype<AstNode>(id).nameLen = nameLen;
  let un = newNode(NK_UNARY, line, col);
  changetype<AstNode>(un).op = TK_BANG;
  changetype<AstNode>(un).left = id;
  return un;
}

function swRewriteBreaks(stmtPtr: usize, donePtr: usize, doneLen: i32, depth: i32): usize {
  if (stmtPtr == 0 || depth > 96) return stmtPtr;
  let n = changetype<AstNode>(stmtPtr);
  if (n.kind == NK_BREAK) {
    return swMakeSetBool(donePtr, doneLen, 1, n.line, n.col);
  }
  if (n.kind == NK_WHILE || n.kind == NK_FOR || n.kind == NK_FOR_IN) return stmtPtr;
  if (n.kind == NK_IF) {
    if (n.right != 0) n.right = swRewriteBreaks(n.right, donePtr, doneLen, depth + 1);
    if (n.extra != 0) n.extra = swRewriteBreaks(n.extra, donePtr, doneLen, depth + 1);
    return stmtPtr;
  }
  if (n.kind == NK_BLOCK) {
    let head: usize = 0;
    let tail: usize = 0;
    let c = n.firstChild;
    while (c != 0) {
      let cn = changetype<AstNode>(c);
      let nxt = cn.next;
      cn.next = 0;
      if (cn.kind == NK_BREAK) {
        let sb = swMakeSetBool(donePtr, doneLen, 1, cn.line, cn.col);
        if (tail == 0) head = sb; else changetype<AstNode>(tail).next = sb;
        tail = sb;
        break; // remaining statements in this block are dead
      }
      let mayBreak = swHasBreak(c, 0);
      let repl = swRewriteBreaks(c, donePtr, doneLen, depth + 1);
      changetype<AstNode>(repl).next = 0;
      if (tail == 0) head = repl; else changetype<AstNode>(tail).next = repl;
      tail = repl;
      if (mayBreak && nxt != 0) {
        let restBlk = newNode(NK_BLOCK, cn.line, cn.col);
        changetype<AstNode>(restBlk).firstChild = nxt;
        let guardedBody = swRewriteBreaks(restBlk, donePtr, doneLen, depth + 1);
        let ifG = newNode(NK_IF, cn.line, cn.col);
        changetype<AstNode>(ifG).left = swMakeNotIdent(donePtr, doneLen, cn.line, cn.col);
        changetype<AstNode>(ifG).right = guardedBody;
        changetype<AstNode>(tail).next = ifG;
        tail = ifG;
        break;
      }
      c = nxt;
    }
    n.firstChild = head;
  }
  return stmtPtr;
}

@reference
struct S0SwitchArm {
  cond: usize;
  body: usize;
  isDefault: i32;
  hasBreak: i32;
  endsWithExit: i32;
  line: i32;
  col: i32;
  next: usize;
}

function parseStmt(streamPtr: usize): usize {
  let tok = tokAt(streamPtr, 0);
  if (tok.kind == TK_LBRACE) {
    return parseBlock(streamPtr);
  }
  if (tok.kind == TK_IDENT && tokIsWord(tok, 117, 110, 115, 97, 102, 101, 6) && tokAt(streamPtr, 1).kind == TK_LBRACE) {
    advance(streamPtr);
    return parseBlock(streamPtr);
  }
  if (isMatchAhead(streamPtr)) {
    return parseMatch(streamPtr, false);
  }
  if (tok.kind == TK_IDENT && tokIsWord(tok, 100, 101, 108, 101, 116, 101, 6)) {
    advance(streamPtr);
    let dPtr = newNode(NK_DELETE_STMT, tok.line, tok.col);
    if (matchTok(streamPtr, TK_LT)) {
      changetype<AstNode>(dPtr).extra = parseType(streamPtr);
      expect(streamPtr, TK_GT);
    }
    changetype<AstNode>(dPtr).left = parseExpr(streamPtr);
    matchTok(streamPtr, TK_SEMI);
    return dPtr;
  }
  if (isContractKw(tok)) {
    let nk = tokAt(streamPtr, 1).kind;
    if (
      nk != TK_EQ && nk != TK_PLUSEQ && nk != TK_MINUSEQ && nk != TK_STAREQ &&
      nk != TK_SLASHEQ && nk != TK_PERCENTEQ && nk != TK_AMPEQ && nk != TK_PIPEEQ &&
      nk != TK_CARETEQ && nk != TK_DOT && nk != TK_QMARK_DOT && nk != TK_LBRACKET &&
      nk != TK_COLON && nk != TK_SEMI && nk != TK_RBRACE
    ) {
      advance(streamPtr);
      let braceDepth = 0;
      let parenDepth = 0;
      let bracketDepth = 0;
      while (peek(streamPtr) != TK_EOF) {
        let k = peek(streamPtr);
        if (k == TK_LBRACE) braceDepth += 1;
        else if (k == TK_RBRACE) {
          if (braceDepth == 0) break;
          braceDepth -= 1;
        } else if (k == TK_LPAREN) parenDepth += 1;
        else if (k == TK_RPAREN) {
          if (parenDepth > 0) parenDepth -= 1;
        } else if (k == TK_LBRACKET) bracketDepth += 1;
        else if (k == TK_RBRACKET) {
          if (bracketDepth > 0) bracketDepth -= 1;
        } else if (k == TK_SEMI && braceDepth == 0 && parenDepth == 0 && bracketDepth == 0) {
          advance(streamPtr);
          break;
        }
        advance(streamPtr);
      }
      return newNode(NK_BLOCK, tok.line, tok.col);
    }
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
  if (isIdentWord(tok, 116, 114, 121, 0, 0, 0, 3) && tokAt(streamPtr, 1).kind == TK_LBRACE) { // `try { ... } [catch [(e)] { ... }] [finally { ... }]`
    advance(streamPtr);
    let tryBlk = parseBlock(streamPtr);
    let innerPtr: usize = tryBlk;
    let nxt = tokAt(streamPtr, 0);
    if (isIdentWord(nxt, 99, 97, 116, 99, 104, 0, 5)) { // "catch"
      advance(streamPtr);
      let tPtr = newNode(NK_TRY, tok.line, tok.col);
      let tn = changetype<AstNode>(tPtr);
      tn.op = 3; // block try
      tn.left = tryBlk;
      if (matchTok(streamPtr, TK_LPAREN)) {
        let errTok = expect(streamPtr, TK_IDENT);
        expect(streamPtr, TK_RPAREN);
        tn.namePtr = errTok.ptr;
        tn.nameLen = errTok.len;
      }
      tn.right = parseBlock(streamPtr);
      innerPtr = tPtr;
    }
    let finTok = tokAt(streamPtr, 0);
    if (
      finTok.kind == TK_IDENT &&
      finTok.len == 7 &&
      load<u8>(finTok.ptr) == 102 && // f
      load<u8>(finTok.ptr + 1) == 105 && // i
      load<u8>(finTok.ptr + 2) == 110 && // n
      load<u8>(finTok.ptr + 3) == 97 && // a
      load<u8>(finTok.ptr + 4) == 108 && // l
      load<u8>(finTok.ptr + 5) == 108 && // l
      load<u8>(finTok.ptr + 6) == 121 // y
    ) {
      advance(streamPtr);
      let finallyBlk = parseBlock(streamPtr);
      let outerPtr = newNode(NK_BLOCK, tok.line, tok.col);
      let dPtr = newNode(NK_DEFER, finTok.line, finTok.col);
      changetype<AstNode>(dPtr).left = finallyBlk;
      appendChild(outerPtr, dPtr);
      appendChild(outerPtr, innerPtr);
      return outerPtr;
    }
    return innerPtr;
  }
  if (isIdentWord(tok, 116, 104, 114, 111, 119, 0, 5)) { // "throw"
    advance(streamPtr);
    let thPtr = newNode(NK_THROW, tok.line, tok.col);
    changetype<AstNode>(thPtr).left = parseExpr(streamPtr);
    matchTok(streamPtr, TK_SEMI);
    return thPtr;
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
    let ifPtr = newNode( (NK_COMPTIME_IF if isComptime else NK_IF), tok.line, tok.col);
    let node = changetype<AstNode>(ifPtr);
    expect(streamPtr, TK_LPAREN);
    node.left = parseExpr(streamPtr);
    expect(streamPtr, TK_RPAREN);
    node.right = (parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr));
    if (matchTok(streamPtr, TK_ELSE)) {
      node.extra = (parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr));
    }
    return ifPtr;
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
    changetype<AstNode>(dPtr).left = (parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr));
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
    changetype<AstNode>(dPtr).left = (parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr));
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
    node.right = (parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr));
    return whilePtr;
  }
  if (matchTok(streamPtr, TK_SWITCH)) {
    let swBlk = newNode(NK_BLOCK, tok.line, tok.col);
    expect(streamPtr, TK_LPAREN);
    let scrutinee = parseExpr(streamPtr);
    expect(streamPtr, TK_RPAREN);
    expect(streamPtr, TK_LBRACE);

    let lenOut = s0Alloc(4);
    let swNamePtr = makeTempIdentName(115, 119, lenOut); // "__s0swN"
    let swNameLen = load<i32>(lenOut);
    let letSw = newNode(NK_LET, tok.line, tok.col);
    let lsw = changetype<AstNode>(letSw);
    lsw.namePtr = swNamePtr;
    lsw.nameLen = swNameLen;
    lsw.right = scrutinee;
    appendChild(swBlk, letSw);

    let armHead: usize = 0;
    let armTail: usize = 0;
    let allCasesCond: usize = 0;
    let anyFallthrough = false;
    let anyCondBreak = false;

    while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
      let armTok = tokAt(streamPtr, 0);
      let cond: usize = 0;
      let isDef = 0;
      let sawCase = false;
      while (peek(streamPtr) == TK_CASE || peek(streamPtr) == TK_DEFAULT) {
        let ct = advance(streamPtr);
        if (ct.kind == TK_CASE) {
          sawCase = true;
          let caseVal = parseExpr(streamPtr);
          expect(streamPtr, TK_COLON);
          let idSw = newNode(NK_IDENT, ct.line, ct.col);
          changetype<AstNode>(idSw).namePtr = swNamePtr;
          changetype<AstNode>(idSw).nameLen = swNameLen;
          let cmp = newNode(NK_BINARY, ct.line, ct.col);
          let cmpN = changetype<AstNode>(cmp);
          cmpN.op = TK_EQEQ;
          cmpN.left = idSw;
          cmpN.right = caseVal;
          if (cond == 0) cond = cmp;
          else {
            let orN = newNode(NK_BINARY, ct.line, ct.col);
            changetype<AstNode>(orN).op = TK_OROR;
            changetype<AstNode>(orN).left = cond;
            changetype<AstNode>(orN).right = cmp;
            cond = orN;
          }
          // Track combined case condition for default-in-middle fallthrough
          let cmpCopy = cloneAstExpr(cmp);
          if (allCasesCond == 0) allCasesCond = cmpCopy;
          else {
            let orA = newNode(NK_BINARY, ct.line, ct.col);
            changetype<AstNode>(orA).op = TK_OROR;
            changetype<AstNode>(orA).left = allCasesCond;
            changetype<AstNode>(orA).right = cmpCopy;
            allCasesCond = orA;
          }
        } else {
          isDef = 1;
          expect(streamPtr, TK_COLON);
        }
        // Only continue grouping if immediately followed by another `case`/`default`
        if (peek(streamPtr) != TK_CASE && peek(streamPtr) != TK_DEFAULT) break;
      }
      if (!sawCase && isDef == 0) {
        syntaxError(armTok);
        break;
      }
      let bodyBlk = newNode(NK_BLOCK, armTok.line, armTok.col);
      while (
        peek(streamPtr) != TK_CASE &&
        peek(streamPtr) != TK_DEFAULT &&
        peek(streamPtr) != TK_RBRACE &&
        peek(streamPtr) != TK_EOF
      ) {
        appendChild(bodyBlk, parseStmt(streamPtr));
      }
      let hBrk = swHasBreak(bodyBlk, 0);
      let eExit = swEndsWithExit(bodyBlk, 0);
      if (hBrk && !eExit) anyCondBreak = true;
      // Check if non-empty body contains a non-top-level break
      if (hBrk) {
        let lastChild: usize = 0;
        let cc = changetype<AstNode>(bodyBlk).firstChild;
        while (cc != 0) {
          if (changetype<AstNode>(cc).kind != NK_BREAK && swHasBreak(cc, 0)) anyCondBreak = true;
          lastChild = cc;
          cc = changetype<AstNode>(cc).next;
        }
        let _lc = lastChild;
      }
      let aPtr = s0Alloc(sizeof(S0SwitchArm));
      let a = changetype<S0SwitchArm>(aPtr);
      a.cond = cond;
      a.body = bodyBlk;
      a.isDefault = isDef;
      a.hasBreak = (1 if hBrk else 0);
      a.endsWithExit = (1 if eExit else 0);
      a.line = armTok.line;
      a.col = armTok.col;
      a.next = 0;
      if (armTail == 0) armHead = aPtr;
      else changetype<S0SwitchArm>(armTail).next = aPtr;
      armTail = aPtr;
    }
    expect(streamPtr, TK_RBRACE);

    // Detect real fallthrough between arms (any non-last arm that doesn't end with an exit)
    let ac = armHead;
    while (ac != 0) {
      let a = changetype<S0SwitchArm>(ac);
      if (a.next != 0 && a.endsWithExit == 0) {
        anyFallthrough = true;
        break;
      }
      ac = a.next;
    }

    let needDone = anyFallthrough || anyCondBreak;
    let donePtr: usize = 0;
    let doneLen: i32 = 0;
    if (needDone) {
      donePtr = makeTempIdentName(115, 100, lenOut); // "__s0sdN"
      doneLen = load<i32>(lenOut);
      let letDone = newNode(NK_LET, tok.line, tok.col);
      let ldn = changetype<AstNode>(letDone);
      ldn.namePtr = donePtr;
      ldn.nameLen = doneLen;
      let fb = newNode(NK_BOOL, tok.line, tok.col);
      changetype<AstNode>(fb).intVal = 0;
      ldn.right = fb;
      appendChild(swBlk, letDone);
    } else {
      // Dummy buffer unused, just strip top-level NK_BREAKs cleanly
      donePtr = makeTempIdentName(115, 100, lenOut);
      doneLen = load<i32>(lenOut);
    }

    if (!anyFallthrough) {
      let rootIf: usize = 0;
      let lastIf: usize = 0;
      let defBlk: usize = 0;
      ac = armHead;
      while (ac != 0) {
        let a = changetype<S0SwitchArm>(ac);
        let rewritten = ((swRewriteBreaks(a.body, donePtr, doneLen, 0) if needDone else a.body) if a.hasBreak != 0 else a.body);
        if (a.hasBreak != 0 && !needDone) {
          // Strip unconditional trailing NK_BREAK only
          let bHead: usize = 0;
          let bTail: usize = 0;
          let sc = changetype<AstNode>(a.body).firstChild;
          while (sc != 0) {
            let sn = changetype<AstNode>(sc).next;
            changetype<AstNode>(sc).next = 0;
            if (changetype<AstNode>(sc).kind == NK_BREAK) break;
            if (bTail == 0) bHead = sc; else changetype<AstNode>(bTail).next = sc;
            bTail = sc;
            sc = sn;
          }
          changetype<AstNode>(a.body).firstChild = bHead;
        }
        if (a.isDefault != 0) {
          defBlk = rewritten;
        } else {
          let ifPtr = newNode(NK_IF, a.line, a.col);
          let ifN = changetype<AstNode>(ifPtr);
          ifN.left = a.cond;
          ifN.right = rewritten;
          if (rootIf == 0) rootIf = ifPtr;
          else changetype<AstNode>(lastIf).extra = ifPtr;
          lastIf = ifPtr;
        }
        ac = a.next;
      }
      if (lastIf != 0 && defBlk != 0) changetype<AstNode>(lastIf).extra = defBlk;
      if (rootIf != 0) appendChild(swBlk, rootIf);
      else if (defBlk != 0) appendChild(swBlk, defBlk);
    } else {
      let fallPtr = makeTempIdentName(115, 102, lenOut); // "__s0sfN"
      let fallLen = load<i32>(lenOut);
      let letFall = newNode(NK_LET, tok.line, tok.col);
      let lfn = changetype<AstNode>(letFall);
      lfn.namePtr = fallPtr;
      lfn.nameLen = fallLen;
      let fb2 = newNode(NK_BOOL, tok.line, tok.col);
      changetype<AstNode>(fb2).intVal = 0;
      lfn.right = fb2;
      appendChild(swBlk, letFall);

      ac = armHead;
      while (ac != 0) {
        let a = changetype<S0SwitchArm>(ac);
        let rewritten = (swRewriteBreaks(a.body, donePtr, doneLen, 0) if a.hasBreak != 0 else a.body);
        // Prepend `__s0sfN = true;` inside arm
        let setFall = swMakeSetBool(fallPtr, fallLen, 1, a.line, a.col);
        changetype<AstNode>(setFall).next = changetype<AstNode>(rewritten).firstChild;
        changetype<AstNode>(rewritten).firstChild = setFall;

        let matchCond: usize = 0;
        let fallId = newNode(NK_IDENT, a.line, a.col);
        changetype<AstNode>(fallId).namePtr = fallPtr;
        changetype<AstNode>(fallId).nameLen = fallLen;
        if (a.isDefault != 0) {
          if (a.next == 0) {
            // Default at end: executes if !__s0sdN (either fell through or nothing matched)
            matchCond = 0;
          } else if (allCasesCond != 0) {
            let notAll = newNode(NK_UNARY, a.line, a.col);
            changetype<AstNode>(notAll).op = TK_BANG;
            changetype<AstNode>(notAll).left = cloneAstExpr(allCasesCond);
            let orD = newNode(NK_BINARY, a.line, a.col);
            changetype<AstNode>(orD).op = TK_OROR;
            changetype<AstNode>(orD).left = fallId;
            changetype<AstNode>(orD).right = notAll;
            matchCond = orD;
          }
        } else {
          let orC = newNode(NK_BINARY, a.line, a.col);
          changetype<AstNode>(orC).op = TK_OROR;
          changetype<AstNode>(orC).left = fallId;
          changetype<AstNode>(orC).right = a.cond;
          matchCond = orC;
        }
        let notDone = swMakeNotIdent(donePtr, doneLen, a.line, a.col);
        let guard: usize = notDone;
        if (matchCond != 0) {
          let andG = newNode(NK_BINARY, a.line, a.col);
          changetype<AstNode>(andG).op = TK_ANDAND;
          changetype<AstNode>(andG).left = notDone;
          changetype<AstNode>(andG).right = matchCond;
          guard = andG;
        }
        let ifPtr = newNode(NK_IF, a.line, a.col);
        changetype<AstNode>(ifPtr).left = guard;
        changetype<AstNode>(ifPtr).right = rewritten;
        appendChild(swBlk, ifPtr);
        ac = a.next;
      }
    }
    return swBlk;
  }
  if (matchTok(streamPtr, TK_FOR)) {
    expect(streamPtr, TK_LPAREN);
    if (tokAt(streamPtr, 0).kind == TK_IDENT && tokAt(streamPtr, 1).kind == TK_IN) {
      let varTok = advance(streamPtr);
      advance(streamPtr); // 'in'
      let iterExpr = parseExpr(streamPtr);
      expect(streamPtr, TK_RPAREN);
      let bodyStmt = (parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr));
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
    node.firstChild = (parseBlock(streamPtr) if peek(streamPtr) == TK_LBRACE else parseStmt(streamPtr));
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
      if (matchTok(streamPtr, TK_EQ)) {
        pNode.right = parseExpr(streamPtr);
      }
      appendChild(fnPtr, pPtr);
      if (!matchTok(streamPtr, TK_COMMA)) break;
    }
  }
  expect(streamPtr, TK_RPAREN);
  if (matchTok(streamPtr, TK_COLON)) {
    fnNode.extra = parseType(streamPtr);
  }
  if (isIdentWord(tokAt(streamPtr, 0), 116, 104, 114, 111, 119, 115, 6)) { // "throws"
    advance(streamPtr);
    fnNode.throwsType = parseType(streamPtr);
  } else if (
    tokAt(streamPtr, 0).kind == TK_IDENT &&
    tokAt(streamPtr, 0).len == 8 &&
    tokHasPrefix6(tokAt(streamPtr, 0), 114, 101, 116, 104, 114, 111) &&
    load<u8>(tokAt(streamPtr, 0).ptr + 6) == 119 &&
    load<u8>(tokAt(streamPtr, 0).ptr + 7) == 115
  ) {
    advance(streamPtr); // "rethrows"
  }
  if (isDeclare != 0 || peek(streamPtr) == TK_SEMI) {
    matchTok(streamPtr, TK_SEMI);
  } else {
    fnNode.right = parseBlock(streamPtr);
  }
  return fnPtr;
}

function parseImportPathSpec(streamPtr: usize, impPtr: usize, isBareImport: bool): void {
  let imp = changetype<AstNode>(impPtr);
  if (peek(streamPtr) == TK_STR) {
    let pathTok = advance(streamPtr);
    imp.namePtr = pathTok.ptr;
    imp.nameLen = pathTok.len;
    return;
  }
  let firstTok = expect(streamPtr, TK_IDENT);
  if (matchTok(streamPtr, TK_COLON)) {
    let pkgTok = expect(streamPtr, TK_IDENT);
    let total = firstTok.len + 1 + pkgTok.len;
    let buf = s0Alloc(total + 1);
    for (let i: i32 = 0; i < firstTok.len; i++) {
      store<u8>(buf + (i as usize), load<u8>(firstTok.ptr + (i as usize)));
    }
    store<u8>(buf + (firstTok.len as usize), 58); // ':'
    for (let i: i32 = 0; i < pkgTok.len; i++) {
      store<u8>(buf + ((firstTok.len + 1 + i) as usize), load<u8>(pkgTok.ptr + (i as usize)));
    }
    store<u8>(buf + (total as usize), 0);
    imp.namePtr = buf;
    imp.nameLen = total;
    if (isBareImport) {
      imp.intVal = 2;
      imp.extPtr = pkgTok.ptr;
      imp.extLen = pkgTok.len;
      if (matchTok(streamPtr, TK_AS)) {
        let aliasTok = expect(streamPtr, TK_IDENT);
        imp.extPtr = aliasTok.ptr;
        imp.extLen = aliasTok.len;
      }
    }
    return;
  }
  imp.namePtr = firstTok.ptr;
  imp.nameLen = firstTok.len;
  if (isBareImport) {
    imp.intVal = 2;
    imp.extPtr = firstTok.ptr;
    imp.extLen = firstTok.len;
    if (matchTok(streamPtr, TK_AS)) {
      let aliasTok = expect(streamPtr, TK_IDENT);
      imp.extPtr = aliasTok.ptr;
      imp.extLen = aliasTok.len;
    }
  }
}

function parseTopDecl(streamPtr: usize): usize {
  skipAnnotations(streamPtr);
  let isExport = (1 if matchTok(streamPtr, TK_EXPORT) else 0);
  let isDeclare = (1 if matchTok(streamPtr, TK_DECLARE) else 0);

  let tok = tokAt(streamPtr, 0);

  if (isExport != 0 && (tok.kind == TK_LBRACE || tok.kind == TK_STAR)) {
    let impPtr = newNode(NK_IMPORT, tok.line, tok.col);
    let imp = changetype<AstNode>(impPtr);
    if (matchTok(streamPtr, TK_STAR)) {
      imp.intVal = 5; // `export * from "..."`
      expect(streamPtr, TK_FROM);
      parseImportPathSpec(streamPtr, impPtr, false);
    } else {
      expect(streamPtr, TK_LBRACE);
      while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
        let origTok = advance(streamPtr);
        let ap = newNode(NK_PROP, origTok.line, origTok.col);
        let an = changetype<AstNode>(ap);
        an.extPtr = origTok.ptr;
        an.extLen = origTok.len;
        if (matchTok(streamPtr, TK_AS)) {
          let aliasTok = expect(streamPtr, TK_IDENT);
          an.namePtr = aliasTok.ptr;
          an.nameLen = aliasTok.len;
        } else {
          an.namePtr = origTok.ptr;
          an.nameLen = origTok.len;
        }
        appendChild(impPtr, ap);
        matchTok(streamPtr, TK_COMMA);
      }
      expect(streamPtr, TK_RBRACE);
      if (matchTok(streamPtr, TK_FROM)) {
        imp.intVal = 4; // `export { ... } from "..."`
        parseImportPathSpec(streamPtr, impPtr, false);
      } else {
        imp.intVal = 3; // local `export { ... };`
      }
    }
    matchTok(streamPtr, TK_SEMI);
    return impPtr;
  }

  if (tok.kind == TK_LBRACE) {
    return parseRecordLit(streamPtr, 0);
  }
  if (tok.kind == TK_LBRACKET) {
    return parseArrayLit(streamPtr);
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

  if (matchTok(streamPtr, TK_IMPORT)) {
    let impPtr = newNode(NK_IMPORT, tok.line, tok.col);
    let imp = changetype<AstNode>(impPtr);
    let isBare = true;
    if (matchTok(streamPtr, TK_STAR)) {
      expect(streamPtr, TK_AS);
      let nsTok = expect(streamPtr, TK_IDENT);
      imp.intVal = 2;
      imp.extPtr = nsTok.ptr;
      imp.extLen = nsTok.len;
      expect(streamPtr, TK_FROM);
      isBare = false;
    } else if (matchTok(streamPtr, TK_LBRACE)) {
      while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
        let origTok = advance(streamPtr);
        let ap = newNode(NK_PROP, origTok.line, origTok.col);
        let an = changetype<AstNode>(ap);
        an.extPtr = origTok.ptr;
        an.extLen = origTok.len;
        if (matchTok(streamPtr, TK_AS)) {
          let aliasTok = expect(streamPtr, TK_IDENT);
          an.namePtr = aliasTok.ptr;
          an.nameLen = aliasTok.len;
        } else {
          an.namePtr = origTok.ptr;
          an.nameLen = origTok.len;
        }
        appendChild(impPtr, ap);
        matchTok(streamPtr, TK_COMMA);
      }
      expect(streamPtr, TK_RBRACE);
      expect(streamPtr, TK_FROM);
      isBare = false;
    }
    parseImportPathSpec(streamPtr, impPtr, isBare);
    matchTok(streamPtr, TK_SEMI);
    return impPtr;
  }

  if (matchTok(streamPtr, TK_STRUCT)) {
    let isClass = tok.len == 5 && load<u8>(tok.ptr) == 99;
    let nameTok = expect(streamPtr, TK_IDENT);
    let stPtr = newNode( (NK_CLASS if isClass else NK_STRUCT), nameTok.line, nameTok.col);
    let st = changetype<AstNode>(stPtr);
    st.namePtr = nameTok.ptr;
    st.nameLen = nameTok.len;
    st.op = isExport;
    st.left = parseOptTypeParams(streamPtr);
    if (
      peek(streamPtr) == TK_IDENT &&
      tokAt(streamPtr, 0).len == 7 &&
      tokHasPrefix6(tokAt(streamPtr, 0), 101, 120, 116, 101, 110, 100) &&
      load<u8>(tokAt(streamPtr, 0).ptr + 6) == 115
    ) {
      advance(streamPtr);
      st.typeNode = parseType(streamPtr);
      while (matchTok(streamPtr, TK_COMMA)) {
        parseType(streamPtr);
      }
    }
    if (
      peek(streamPtr) == TK_IDENT &&
      tokAt(streamPtr, 0).len == 10 &&
      tokHasPrefix6(tokAt(streamPtr, 0), 105, 109, 112, 108, 101, 109) &&
      load<u8>(tokAt(streamPtr, 0).ptr + 6) == 101 &&
      load<u8>(tokAt(streamPtr, 0).ptr + 7) == 110 &&
      load<u8>(tokAt(streamPtr, 0).ptr + 8) == 116 &&
      load<u8>(tokAt(streamPtr, 0).ptr + 9) == 115
    ) {
      advance(streamPtr);
      parseType(streamPtr);
      while (matchTok(streamPtr, TK_COMMA)) {
        parseType(streamPtr);
      }
    }
    applyStructAnnFlags(st, lastAnnPtr);
    if (lastAnnPtr != 0) st.extra = lastAnnPtr;
    expect(streamPtr, TK_LBRACE);
    while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
      if (peek(streamPtr) == TK_AT) {
        skipAnnotations(streamPtr);
      }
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
      // Skip optional visibility modifier: public | private | protected
      if (
        peek(streamPtr) == TK_IDENT &&
        (
          (tokAt(streamPtr, 0).len == 6 && tokIsWord(tokAt(streamPtr, 0), 112, 117, 98, 108, 105, 99, 6)) ||
          (tokAt(streamPtr, 0).len == 7 && tokHasPrefix6(tokAt(streamPtr, 0), 112, 114, 105, 118, 97, 116) && load<u8>(tokAt(streamPtr, 0).ptr + 6) == 101) ||
          (tokAt(streamPtr, 0).len == 9 && tokHasPrefix6(tokAt(streamPtr, 0), 112, 114, 111, 116, 101, 99) && load<u8>(tokAt(streamPtr, 0).ptr + 6) == 116 && load<u8>(tokAt(streamPtr, 0).ptr + 7) == 101 && load<u8>(tokAt(streamPtr, 0).ptr + 8) == 100)
        )
      ) {
        advance(streamPtr);
      }
      if (
        peek(streamPtr) == TK_IDENT &&
        tokAt(streamPtr, 0).len == 6 &&
        load<u8>(tokAt(streamPtr, 0).ptr) == 115 &&
        load<u8>(tokAt(streamPtr, 0).ptr + 1) == 116 &&
        load<u8>(tokAt(streamPtr, 0).ptr + 2) == 97 &&
        load<u8>(tokAt(streamPtr, 0).ptr + 3) == 116 &&
        load<u8>(tokAt(streamPtr, 0).ptr + 4) == 105 &&
        load<u8>(tokAt(streamPtr, 0).ptr + 5) == 99 &&
        tokAt(streamPtr, 1).kind == TK_IDENT &&
        (tokAt(streamPtr, 2).kind == TK_LPAREN || tokAt(streamPtr, 2).kind == TK_LT)
      ) {
        advance(streamPtr);
        let sm = parseFnDecl(streamPtr, 0, 0);
        changetype<AstNode>(sm).op = changetype<AstNode>(sm).op | 16;
        appendChild(stPtr, sm);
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

  // `extend Type { methods... }`
  if (tok.kind == TK_IDENT && tokIsWord(tok, 101, 120, 116, 101, 110, 100, 6)) {
    advance(streamPtr); // `extend`
    let targetTy = parseType(streamPtr);
    let imPtr = newNode(NK_IMPL, tok.line, tok.col);
    changetype<AstNode>(imPtr).typeNode = targetTy;
    changetype<AstNode>(imPtr).op = isExport;
    expect(streamPtr, TK_LBRACE);
    while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
      if (peek(streamPtr) == TK_AT) {
        skipAnnotations(streamPtr);
      }
      if (
        peek(streamPtr) == TK_IDENT &&
        (
          (tokAt(streamPtr, 0).len == 6 && tokIsWord(tokAt(streamPtr, 0), 112, 117, 98, 108, 105, 99, 6)) ||
          (tokAt(streamPtr, 0).len == 7 && tokHasPrefix6(tokAt(streamPtr, 0), 112, 114, 105, 118, 97, 116) && load<u8>(tokAt(streamPtr, 0).ptr + 6) == 101) ||
          (tokAt(streamPtr, 0).len == 9 && tokHasPrefix6(tokAt(streamPtr, 0), 112, 114, 111, 116, 101, 99) && load<u8>(tokAt(streamPtr, 0).ptr + 6) == 116 && load<u8>(tokAt(streamPtr, 0).ptr + 7) == 101 && load<u8>(tokAt(streamPtr, 0).ptr + 8) == 100)
        )
      ) {
        advance(streamPtr);
      }
      let isSt = false;
      if (peek(streamPtr) == TK_IDENT && tokIsWord(tokAt(streamPtr, 0), 115, 116, 97, 116, 105, 99, 6)) {
        advance(streamPtr);
        isSt = true;
      }
      let fnP = parseFnDecl(streamPtr, isExport, 0);
      if (isSt) changetype<AstNode>(fnP).op = changetype<AstNode>(fnP).op | 16;
      appendChild(imPtr, fnP);
    }
    expect(streamPtr, TK_RBRACE);
    return imPtr;
  }

  // Parse top-level `interface Name<...> [extends ...] { ... }` as a stub `@reference` class
  // so stage0 can typecheck std modules that declare interfaces (`Allocator`, `InputStream`, `OutputStream`, ...).
  if (
    tok.kind == TK_IDENT &&
    tok.len == 9 &&
    tokHasPrefix6(tok, 105, 110, 116, 101, 114, 102) &&
    load<u8>(tok.ptr + 6) == 97 &&
    load<u8>(tok.ptr + 7) == 99 &&
    load<u8>(tok.ptr + 8) == 101
  ) {
    advance(streamPtr); // `interface`
    let nameTok = expect(streamPtr, TK_IDENT);
    let stPtr = newNode(NK_CLASS, nameTok.line, nameTok.col);
    let st = changetype<AstNode>(stPtr);
    st.namePtr = nameTok.ptr;
    st.nameLen = nameTok.len;
    st.op = isExport;
    st.left = parseOptTypeParams(streamPtr);
    while (peek(streamPtr) != TK_LBRACE && peek(streamPtr) != TK_EOF) advance(streamPtr);
    let dfPtr = newNode(NK_FIELD, nameTok.line, nameTok.col);
    let df = changetype<AstNode>(dfPtr);
    let dfName = s0Alloc(9);
    store<u8>(dfName, 95); store<u8>(dfName + 1, 115); store<u8>(dfName + 2, 48);
    store<u8>(dfName + 3, 105); store<u8>(dfName + 4, 102); store<u8>(dfName + 5, 97);
    store<u8>(dfName + 6, 99); store<u8>(dfName + 7, 101); store<u8>(dfName + 8, 0);
    df.namePtr = dfName;
    df.nameLen = 8;
    let dfTy = newNode(NK_TYPE_NAMED, nameTok.line, nameTok.col);
    let i32Name = s0Alloc(4);
    store<u8>(i32Name, 105); store<u8>(i32Name + 1, 51); store<u8>(i32Name + 2, 50); store<u8>(i32Name + 3, 0);
    changetype<AstNode>(dfTy).namePtr = i32Name;
    changetype<AstNode>(dfTy).nameLen = 3;
    df.typeNode = dfTy;
    appendChild(stPtr, dfPtr);
    expect(streamPtr, TK_LBRACE);
    while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
      if (peek(streamPtr) == TK_AT) skipAnnotations(streamPtr);
      if (
        peek(streamPtr) == TK_IDENT &&
        (
          (tokAt(streamPtr, 0).len == 6 && tokIsWord(tokAt(streamPtr, 0), 112, 117, 98, 108, 105, 99, 6)) ||
          (tokAt(streamPtr, 0).len == 7 && tokHasPrefix6(tokAt(streamPtr, 0), 112, 114, 105, 118, 97, 116) && load<u8>(tokAt(streamPtr, 0).ptr + 6) == 101) ||
          (tokAt(streamPtr, 0).len == 9 && tokHasPrefix6(tokAt(streamPtr, 0), 112, 114, 111, 116, 101, 99) && load<u8>(tokAt(streamPtr, 0).ptr + 6) == 116 && load<u8>(tokAt(streamPtr, 0).ptr + 7) == 101 && load<u8>(tokAt(streamPtr, 0).ptr + 8) == 100)
        )
      ) {
        advance(streamPtr);
      }
      if (
        peek(streamPtr) == TK_FN ||
        (peek(streamPtr) == TK_IDENT && (tokAt(streamPtr, 1).kind == TK_LPAREN || tokAt(streamPtr, 1).kind == TK_LT))
      ) {
        let mPtr = parseFnDecl(streamPtr, 0, 0);
        let mn = changetype<AstNode>(mPtr);
        if (mn.right == 0) {
          mn.op = mn.op | 32;
          mn.right = newNode(NK_BLOCK, mn.line, mn.col);
        }
        appendChild(stPtr, mPtr);
        continue;
      }
      if (peek(streamPtr) == TK_IDENT && tokAt(streamPtr, 1).kind == TK_COLON) {
        let fTok = advance(streamPtr);
        advance(streamPtr);
        let fTy = parseType(streamPtr);
        let fPtr = newNode(NK_FIELD, fTok.line, fTok.col);
        let fNode = changetype<AstNode>(fPtr);
        fNode.namePtr = fTok.ptr;
        fNode.nameLen = fTok.len;
        fNode.typeNode = fTy;
        appendChild(stPtr, fPtr);
        matchTok(streamPtr, TK_SEMI);
        continue;
      }
      advance(streamPtr);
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
