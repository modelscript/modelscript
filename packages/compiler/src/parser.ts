// SPDX-License-Identifier: AGPL-3.0-or-later
import { host_eprint, host_exit, printI32 } from "./arena";
import {
  AstNode,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CALL,
  NK_CAST,
  NK_CONTINUE,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FIELD,
  NK_FLOAT,
  NK_FN,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_IMPORT,
  NK_INDEX,
  NK_INT,
  NK_LET,
  NK_MEMBER,
  NK_METACLASS,
  NK_PARAM,
  NK_PROGRAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STR,
  NK_STRUCT,
  NK_SYM_BLOCK,
  NK_TERNARY,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
  appendChild,
  newNode,
} from "./ast";
import {
  TK_AMP,
  TK_ANDAND,
  TK_AS,
  TK_AT,
  TK_BANG,
  TK_BREAK,
  TK_COLON,
  TK_COMMA,
  TK_CONTINUE,
  TK_DECLARE,
  TK_DOT,
  TK_ELSE,
  TK_ENTITY,
  TK_EOF,
  TK_EQ,
  TK_EQEQ,
  TK_EXPORT,
  TK_FALSE,
  TK_FLOAT,
  TK_FN,
  TK_FROM,
  TK_GT,
  TK_GTE,
  TK_IDENT,
  TK_IF,
  TK_IMPORT,
  TK_INT,
  TK_LBRACE,
  TK_LBRACKET,
  TK_LET,
  TK_LPAREN,
  TK_LT,
  TK_LTE,
  TK_METACLASS,
  TK_MINUS,
  TK_MINUSEQ,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PIPE,
  TK_PLUS,
  TK_PLUSEQ,
  TK_QUESTION,
  TK_RBRACE,
  TK_RBRACKET,
  TK_RETURN,
  TK_RPAREN,
  TK_SEMI,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_STR,
  TK_STRUCT,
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

function syntaxError(tok: Token): void {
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
    expect(streamPtr, TK_GT);
  }
  return nodePtr;
}

let lastExtPtr: usize = 0;
let lastExtLen: i32 = 0;

function skipAnnotations(streamPtr: usize): i32 {
  let flags = 0;
  lastExtPtr = 0;
  lastExtLen = 0;
  while (matchTok(streamPtr, TK_AT)) {
    let nameTok = expect(streamPtr, TK_IDENT);
    if (matchTok(streamPtr, TK_LPAREN)) {
      let depth = 1;
      while (depth > 0 && peek(streamPtr) != TK_EOF) {
        let tok = advance(streamPtr);
        if (tok.kind == TK_LPAREN) depth += 1;
        else if (tok.kind == TK_RPAREN) depth -= 1;
        else if (tok.kind == TK_STR) {
          // Last string literal in @external("env", "name") is the import name
          lastExtPtr = tok.ptr;
          lastExtLen = tok.len;
        }
      }
    }
    let _n = nameTok;
    flags = flags | 1;
  }
  return flags;
}

function parsePrimary(streamPtr: usize): usize {
  let tok = tokAt(streamPtr, 0);
  if (tok.kind == TK_INT) {
    advance(streamPtr);
    let n = newNode(NK_INT, tok.line, tok.col);
    changetype<AstNode>(n).intVal = tok.intVal;
    return n;
  }
  if (tok.kind == TK_FLOAT) {
    advance(streamPtr);
    let n = newNode(NK_FLOAT, tok.line, tok.col);
    changetype<AstNode>(n).floatVal = tok.floatVal;
    return n;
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
  return 0;
}

function parseArrayLit(streamPtr: usize): usize {
  let tok = expect(streamPtr, TK_LBRACKET);
  let arrPtr = newNode(NK_ARRAY_LIT, tok.line, tok.col);
  while (peek(streamPtr) != TK_RBRACKET && peek(streamPtr) != TK_EOF) {
    appendChild(arrPtr, parseExpr(streamPtr));
    if (!matchTok(streamPtr, TK_COMMA)) break;
  }
  expect(streamPtr, TK_RBRACKET);
  return arrPtr;
}

function isTypeDeclAfterColon(streamPtr: usize): bool {
  if (tokAt(streamPtr, 0).kind != TK_IDENT) return false;
  let k1 = tokAt(streamPtr, 1).kind;
  if (k1 == TK_SEMI || k1 == TK_COMMA || k1 == TK_EQ || k1 == TK_RBRACE) return true;
  if (k1 == TK_LT && tokAt(streamPtr, 2).kind == TK_IDENT && tokAt(streamPtr, 3).kind == TK_GT) return true;
  return false;
}

function isSymbolicBlockName(ptr: usize, len: i32): bool {
  // "equation" (8)
  if (
    len == 8 &&
    load<u8>(ptr) == 101 && load<u8>(ptr + 1) == 113 && load<u8>(ptr + 2) == 117 &&
    load<u8>(ptr + 3) == 97 && load<u8>(ptr + 4) == 116 && load<u8>(ptr + 5) == 105 &&
    load<u8>(ptr + 6) == 111 && load<u8>(ptr + 7) == 110
  ) return true;
  // "require" (7)
  if (
    len == 7 &&
    load<u8>(ptr) == 114 && load<u8>(ptr + 1) == 101 && load<u8>(ptr + 2) == 113 &&
    load<u8>(ptr + 3) == 117 && load<u8>(ptr + 4) == 105 && load<u8>(ptr + 5) == 114 &&
    load<u8>(ptr + 6) == 101
  ) return true;
  // "process" (7)
  if (
    len == 7 &&
    load<u8>(ptr) == 112 && load<u8>(ptr + 1) == 114 && load<u8>(ptr + 2) == 111 &&
    load<u8>(ptr + 3) == 99 && load<u8>(ptr + 4) == 101 && load<u8>(ptr + 5) == 115 &&
    load<u8>(ptr + 6) == 115
  ) return true;
  // "rule" (4)
  if (
    len == 4 &&
    load<u8>(ptr) == 114 && load<u8>(ptr + 1) == 117 && load<u8>(ptr + 2) == 108 &&
    load<u8>(ptr + 3) == 101
  ) return true;
  return false;
}

function parseSymBlock(streamPtr: usize, nameTok: Token): usize {
  let blkPtr = newNode(NK_SYM_BLOCK, nameTok.line, nameTok.col);
  let blk = changetype<AstNode>(blkPtr);
  blk.namePtr = nameTok.ptr;
  blk.nameLen = nameTok.len;
  expect(streamPtr, TK_LBRACE);
  while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
    if (matchTok(streamPtr, TK_SEMI)) continue;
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
    if (peek(streamPtr) == TK_FN) {
      appendChild(targetPtr, parseFnDecl(streamPtr, 0, 0));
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

    if (peek(streamPtr) == TK_LBRACE) {
      // Nested refinement: `r1 { R: 200.0 }`
      prop.right = parseRecordLit(streamPtr, 0);
    } else if (matchTok(streamPtr, TK_COLON)) {
      if (isTypeDeclAfterColon(streamPtr)) {
        prop.typeNode = parseType(streamPtr);
        if (matchTok(streamPtr, TK_EQ)) {
          prop.right = parseExpr(streamPtr);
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

// Detect `ident<Type>(...)` without backtracking ambiguity
function isGenericCallAhead(streamPtr: usize): bool {
  if (tokAt(streamPtr, 0).kind != TK_LT) return false;
  if (tokAt(streamPtr, 1).kind != TK_IDENT) return false;
  if (tokAt(streamPtr, 2).kind == TK_GT && tokAt(streamPtr, 3).kind == TK_LPAREN) {
    return true;
  }
  // e.g. ptr<u8>
  if (
    tokAt(streamPtr, 2).kind == TK_LT &&
    tokAt(streamPtr, 3).kind == TK_IDENT &&
    tokAt(streamPtr, 4).kind == TK_GT &&
    tokAt(streamPtr, 5).kind == TK_GT &&
    tokAt(streamPtr, 6).kind == TK_LPAREN
  ) {
    return true;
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
      expect(streamPtr, TK_GT);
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
        while (true) {
          appendChild(callPtr, parseExpr(streamPtr));
          if (!matchTok(streamPtr, TK_COMMA)) break;
        }
      }
      expect(streamPtr, TK_RPAREN);
      expr = callPtr;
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
      let idxExpr = parseExpr(streamPtr);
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
    break;
  }
  return expr;
}

function parseUnary(streamPtr: usize): usize {
  let tok = tokAt(streamPtr, 0);
  if (tok.kind == TK_MINUS || tok.kind == TK_BANG || tok.kind == TK_TILDE) {
    advance(streamPtr);
    let operand = parseUnary(streamPtr);
    let n = newNode(NK_UNARY, tok.line, tok.col);
    let node = changetype<AstNode>(n);
    node.op = tok.kind;
    node.left = operand;
    return n;
  }
  return parsePostfix(streamPtr);
}

function getPrecedence(kind: i32): i32 {
  if (kind == TK_OROR) return 1;
  if (kind == TK_ANDAND) return 2;
  if (kind == TK_PIPE) return 3;
  if (kind == TK_AMP) return 4;
  if (kind == TK_EQEQ || kind == TK_NEQ) return 5;
  if (kind == TK_LT || kind == TK_LTE || kind == TK_GT || kind == TK_GTE) return 6;
  if (kind == TK_SHL || kind == TK_SHR) return 7;
  if (kind == TK_PLUS || kind == TK_MINUS) return 8;
  if (kind == TK_STAR || kind == TK_SLASH || kind == TK_PERCENT) return 9;
  return 0;
}

function parseBinary(streamPtr: usize, minPrec: i32): usize {
  let left = parseUnary(streamPtr);
  while (true) {
    let tok = tokAt(streamPtr, 0);
    let prec = getPrecedence(tok.kind);
    if (prec < minPrec || prec == 0) break;
    advance(streamPtr);
    let right = parseBinary(streamPtr, prec + 1);
    let binPtr = newNode(NK_BINARY, tok.line, tok.col);
    let bin = changetype<AstNode>(binPtr);
    bin.op = tok.kind;
    bin.left = left;
    bin.right = right;
    left = binPtr;
  }
  return left;
}

function parseTernary(streamPtr: usize): usize {
  let cond = parseBinary(streamPtr, 1);
  let tok = tokAt(streamPtr, 0);
  if (matchTok(streamPtr, TK_QUESTION)) {
    let thenExpr = parseExpr(streamPtr);
    expect(streamPtr, TK_COLON);
    let elseExpr = parseTernary(streamPtr);
    let tPtr = newNode(NK_TERNARY, tok.line, tok.col);
    let tNode = changetype<AstNode>(tPtr);
    tNode.left = cond;
    tNode.right = thenExpr;
    tNode.extra = elseExpr;
    return tPtr;
  }
  return cond;
}

function parseExpr(streamPtr: usize): usize {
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
  return left;
}

function parseBlock(streamPtr: usize): usize {
  let tok = expect(streamPtr, TK_LBRACE);
  let blkPtr = newNode(NK_BLOCK, tok.line, tok.col);
  while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
    appendChild(blkPtr, parseStmt(streamPtr));
  }
  expect(streamPtr, TK_RBRACE);
  return blkPtr;
}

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
    let ifPtr = newNode(NK_IF, tok.line, tok.col);
    let node = changetype<AstNode>(ifPtr);
    expect(streamPtr, TK_LPAREN);
    node.left = parseExpr(streamPtr);
    expect(streamPtr, TK_RPAREN);
    node.right = peek(streamPtr) == TK_LBRACE ? parseBlock(streamPtr) : parseStmt(streamPtr);
    if (matchTok(streamPtr, TK_ELSE)) {
      node.extra = peek(streamPtr) == TK_LBRACE ? parseBlock(streamPtr) : parseStmt(streamPtr);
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
  if (matchTok(streamPtr, TK_WHILE)) {
    let whilePtr = newNode(NK_WHILE, tok.line, tok.col);
    let node = changetype<AstNode>(whilePtr);
    expect(streamPtr, TK_LPAREN);
    node.left = parseExpr(streamPtr);
    expect(streamPtr, TK_RPAREN);
    node.right = peek(streamPtr) == TK_LBRACE ? parseBlock(streamPtr) : parseStmt(streamPtr);
    return whilePtr;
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

function parseFnDecl(streamPtr: usize, isExport: i32, isDeclare: i32): usize {
  expect(streamPtr, TK_FN);
  let nameTok = expect(streamPtr, TK_IDENT);
  let fnPtr = newNode(NK_FN, nameTok.line, nameTok.col);
  let fnNode = changetype<AstNode>(fnPtr);
  fnNode.namePtr = nameTok.ptr;
  fnNode.nameLen = nameTok.len;
  fnNode.op = isExport | (isDeclare << 1);
  fnNode.extPtr = lastExtPtr;
  fnNode.extLen = lastExtLen;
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

function parseTopDecl(streamPtr: usize): usize {
  skipAnnotations(streamPtr);
  let isExport = matchTok(streamPtr, TK_EXPORT) ? 1 : 0;
  let isDeclare = matchTok(streamPtr, TK_DECLARE) ? 1 : 0;

  let tok = tokAt(streamPtr, 0);

  if (tok.kind == TK_LBRACE) {
    return parseRecordLit(streamPtr, 0);
  }
  if (tok.kind == TK_LBRACKET) {
    return parseArrayLit(streamPtr);
  }

  if (matchTok(streamPtr, TK_METACLASS)) {
    let nameTok = expect(streamPtr, TK_IDENT);
    let mcPtr = newNode(NK_METACLASS, nameTok.line, nameTok.col);
    let mc = changetype<AstNode>(mcPtr);
    mc.namePtr = nameTok.ptr;
    mc.nameLen = nameTok.len;
    if (matchTok(streamPtr, TK_COLON)) {
      mc.left = parseType(streamPtr);
    }
    parseRecordBodyInto(streamPtr, mcPtr);
    return mcPtr;
  }

  if (matchTok(streamPtr, TK_ENTITY)) {
    let nameTok = expect(streamPtr, TK_IDENT);
    let entPtr = newNode(NK_ENTITY, nameTok.line, nameTok.col);
    let ent = changetype<AstNode>(entPtr);
    ent.namePtr = nameTok.ptr;
    ent.nameLen = nameTok.len;
    if (matchTok(streamPtr, TK_COLON)) {
      ent.left = parseType(streamPtr);
    }
    parseRecordBodyInto(streamPtr, entPtr);
    return entPtr;
  }

  // `Metaclass Name (: Base)? { ... }`
  if (
    tok.kind == TK_IDENT &&
    tokAt(streamPtr, 1).kind == TK_IDENT &&
    (tokAt(streamPtr, 2).kind == TK_LBRACE || tokAt(streamPtr, 2).kind == TK_COLON)
  ) {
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
    let nameTok = expect(streamPtr, TK_IDENT);
    let stPtr = newNode(NK_STRUCT, nameTok.line, nameTok.col);
    let st = changetype<AstNode>(stPtr);
    st.namePtr = nameTok.ptr;
    st.nameLen = nameTok.len;
    st.op = isExport;
    expect(streamPtr, TK_LBRACE);
    while (peek(streamPtr) != TK_RBRACE && peek(streamPtr) != TK_EOF) {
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

  if (peek(streamPtr) == TK_FN) {
    return parseFnDecl(streamPtr, isExport, isDeclare);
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
  return 0;
}

export function parseProgram(streamPtr: usize): usize {
  let progPtr = newNode(NK_PROGRAM, 1, 1);
  while (peek(streamPtr) != TK_EOF) {
    let decl = parseTopDecl(streamPtr);
    appendChild(progPtr, decl);
  }
  return progPtr;
}
