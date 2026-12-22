// SPDX-License-Identifier: AGPL-3.0-or-later
// Reusable Shared Grammar Fragments (identifiers, numbers, strings, comments, expressions, blocks)
// and Complete DSL Rule Suites (JSON, XML, INI, Engineering Card Decks).
import { String } from "@modelscript/std/text/string";
import {
  DslLexer,
  LEX_EOF,
  LEX_FLOAT,
  LEX_IDENT,
  LEX_INT,
  LEX_KW_BASE,
  LEX_OP_BASE,
  LEX_STR,
} from "../parse/lexer";
import {
  WB_ASSOC_LEFT,
  WB_ASSOC_RIGHT,
  WbGrammarDef,
  wbAddBlockComment,
  wbAddKeyword,
  wbAddLineComment,
  wbAddOp,
  wbAddPrec,
  wbAlt,
  wbBlank,
  wbDefNamedRule,
  wbField,
  wbMany,
  wbNewGrammar,
  wbNode,
  wbOpt,
  wbPrec,
  wbRef,
  wbSeq,
  wbTok,
} from "./compose";

// Reusable comment styles for `wbFragComments`
export const WB_COMMENT_CLKE: i32 = 0;  // // and /* */
export const WB_COMMENT_HASH: i32 = 1;  // # and ;
export const WB_COMMENT_XML: i32 = 2;   // <!-- -->
export const WB_COMMENT_SPICE: i32 = 3; // * (col0) and ;

// Core fragment CST node kinds
export const WB_SG_IDENT: i32 = 100;
export const WB_SG_NUMBER: i32 = 101;
export const WB_SG_STRING: i32 = 102;
export const WB_SG_PRIM: i32 = 103;
export const WB_SG_EXPR: i32 = 110;
export const WB_SG_BIN_EXPR: i32 = 111;
export const WB_SG_CALL_EXPR: i32 = 112;
export const WB_SG_BLOCK: i32 = 120;
export const WB_SG_STMT: i32 = 121;
export const WB_SG_VAR_DECL: i32 = 122;

// JSON rule & CST node kind constants
export const WB_SG_JSON_DOC: i32 = 0;
export const WB_SG_JSON_VAL: i32 = 1;
export const WB_SG_JSON_OBJ: i32 = 2;
export const WB_SG_JSON_PAIR: i32 = 3;
export const WB_SG_JSON_ARR: i32 = 4;

// XML rule & CST node kind constants
export const WB_SG_XML_DOC: i32 = 0;
export const WB_SG_XML_ELEM: i32 = 1;
export const WB_SG_XML_ATTR: i32 = 2;
export const WB_SG_XML_CONTENT: i32 = 3;
export const WB_XML_OP_CLOSE_TAG: i32 = 510;  // "</" (LEX_OP_BASE + 10)
export const WB_XML_OP_SELF_CLOSE: i32 = 511; // "/>" (LEX_OP_BASE + 11)

// INI rule & CST node kind constants
export const WB_SG_INI_DOC: i32 = 0;
export const WB_SG_INI_ITEM: i32 = 1;
export const WB_SG_INI_SECTION: i32 = 2;
export const WB_SG_INI_PAIR: i32 = 3;

// Engineering Card-Deck (SPICE/NASTRAN-style) rule & CST node kind constants
export const WB_SG_CARD_DOC: i32 = 0;
export const WB_SG_CARD_ITEM: i32 = 1;
export const WB_SG_CARD_DIRECTIVE: i32 = 2;
export const WB_SG_CARD_ELEM: i32 = 3;

// ============================================================================
// Shared Lexer Token Registration Helpers
// ============================================================================

export function wbAddSharedCLikeTokens(lex: DslLexer): void {
  if ((lex as usize) == 0) return;
  lex.addKeywordView("if", LEX_KW_BASE + 0);
  lex.addKeywordView("else", LEX_KW_BASE + 1);
  lex.addKeywordView("while", LEX_KW_BASE + 2);
  lex.addKeywordView("for", LEX_KW_BASE + 3);
  lex.addKeywordView("return", LEX_KW_BASE + 4);
  lex.addKeywordView("fn", LEX_KW_BASE + 5);
  lex.addKeywordView("let", LEX_KW_BASE + 6);
  lex.addKeywordView("const", LEX_KW_BASE + 7);
  lex.addKeywordView("struct", LEX_KW_BASE + 8);
  lex.addKeywordView("enum", LEX_KW_BASE + 9);
  lex.addKeywordView("true", LEX_KW_BASE + 10);
  lex.addKeywordView("false", LEX_KW_BASE + 11);

  lex.addOpView("==", LEX_OP_BASE + 0);
  lex.addOpView("!=", LEX_OP_BASE + 1);
  lex.addOpView("<=", LEX_OP_BASE + 2);
  lex.addOpView(">=", LEX_OP_BASE + 3);
  lex.addOpView("&&", LEX_OP_BASE + 4);
  lex.addOpView("||", LEX_OP_BASE + 5);
  lex.addOpView("->", LEX_OP_BASE + 6);
  lex.addOpView("::", LEX_OP_BASE + 7);
}

export function wbAddSharedJsonKeywords(lex: DslLexer): void {
  if ((lex as usize) == 0) return;
  lex.addKeywordView("true", LEX_KW_BASE + 20);
  lex.addKeywordView("false", LEX_KW_BASE + 21);
  lex.addKeywordView("null", LEX_KW_BASE + 22);
}

// ============================================================================
// Reusable Core Grammar Fragments
// ============================================================================

export function wbFragIdent(fieldId: i32): usize {
  let tok = wbTok(LEX_IDENT);
  if (fieldId >= 0) return wbField(fieldId, tok);
  return tok;
}

export function wbFragNumber(): usize {
  let mag = wbAlt(wbTok(LEX_INT), wbTok(LEX_FLOAT));
  return wbAlt(mag, wbSeq(wbTok(1045), mag)); // optional leading '-'
}

export function wbFragString(): usize {
  return wbTok(LEX_STR);
}

export function wbFragComments(g: WbGrammarDef, style: i32): i32 {
  if ((g as usize) == 0) return 0;
  if (style == WB_COMMENT_CLKE) {
    g.defaultComments = 1;
    wbAddLineComment(g, "//", 0);
    wbAddBlockComment(g, "/*", "*/");
    return 2;
  }
  if (style == WB_COMMENT_HASH) {
    g.defaultComments = 0;
    wbAddLineComment(g, "#", 0);
    wbAddLineComment(g, ";", 0);
    return 2;
  }
  if (style == WB_COMMENT_XML) {
    g.defaultComments = 0;
    wbAddBlockComment(g, "<!--", "-->");
    return 1;
  }
  if (style == WB_COMMENT_SPICE) {
    g.defaultComments = 0;
    wbAddLineComment(g, "*", 1);
    wbAddLineComment(g, ";", 0);
    return 2;
  }
  return 0;
}

// Registers reusable expression rules (`prim`, `call`, `expr`) with precedence metadata.
// Returns the next free rule ID after the allocated fragment rules.
export function wbFragExpr(g: WbGrammarDef, baseRuleId: i32, cstKindBase: i32): i32 {
  wbAddOp(g, "==", LEX_OP_BASE + 0);
  wbAddOp(g, "!=", LEX_OP_BASE + 1);
  wbAddOp(g, "<=", LEX_OP_BASE + 2);
  wbAddOp(g, ">=", LEX_OP_BASE + 3);
  wbAddOp(g, "&&", LEX_OP_BASE + 4);
  wbAddOp(g, "||", LEX_OP_BASE + 5);

  let primRule = baseRuleId;
  let callRule = baseRuleId + 1;
  let binRule = baseRuleId + 2;
  let exprRule = baseRuleId + 3;

  let primExpr = wbAlt(
    wbAlt(wbFragString(), wbFragNumber()),
    wbAlt(wbFragIdent(-1), wbSeq(wbTok(1040), wbSeq(wbRef(exprRule), wbTok(1041)))) // '(' expr ')'
  );
  wbDefNamedRule(g, primRule, "prim", wbNode(cstKindBase, primExpr), cstKindBase);

  let argList = wbOpt(wbSeq(wbRef(exprRule), wbMany(wbSeq(wbTok(1044), wbRef(exprRule)))));
  let callExpr = wbSeq(wbFragIdent(1), wbSeq(wbTok(1040), wbSeq(argList, wbTok(1041))));
  wbDefNamedRule(g, callRule, "call", wbNode(cstKindBase + 2, callExpr), cstKindBase + 2);

  let addOp = wbAlt(wbTok(1043), wbTok(1045)); // '+' | '-'
  let mulOp = wbAlt(wbTok(1042), wbTok(1047)); // '*' | '/'
  let cmpOp = wbAlt(
    wbAlt(wbTok(LEX_OP_BASE + 0), wbTok(LEX_OP_BASE + 1)),
    wbAlt(wbTok(LEX_OP_BASE + 2), wbTok(LEX_OP_BASE + 3))
  );
  let binAdd = wbPrec(20, WB_ASSOC_LEFT, wbSeq(wbRef(exprRule), wbSeq(addOp, wbRef(exprRule))));
  let binMul = wbPrec(30, WB_ASSOC_LEFT, wbSeq(wbRef(exprRule), wbSeq(mulOp, wbRef(exprRule))));
  let binCmp = wbPrec(10, WB_ASSOC_LEFT, wbSeq(wbRef(exprRule), wbSeq(cmpOp, wbRef(exprRule))));
  let binPow = wbPrec(40, WB_ASSOC_RIGHT, wbSeq(wbRef(exprRule), wbSeq(wbTok(1094), wbRef(exprRule)))); // '^'
  let binBody = wbAlt(wbAlt(binCmp, binAdd), wbAlt(binMul, binPow));
  wbDefNamedRule(g, binRule, "bin_expr", wbNode(cstKindBase + 1, binBody), cstKindBase + 1);
  wbAddPrec(g, binRule, 20, WB_ASSOC_LEFT, 0);

  wbDefNamedRule(
    g,
    exprRule,
    "expr",
    wbAlt(wbRef(binRule), wbAlt(wbRef(callRule), wbRef(primRule))),
    0
  );
  return baseRuleId + 4;
}

// Registers a reusable `{ stmt* }` block rule referencing `stmtRuleId`.
// Returns the next free rule ID after the block rule.
export function wbFragBlock(g: WbGrammarDef, blockRuleId: i32, stmtRuleId: i32, cstKind: i32): i32 {
  let body = wbSeq(wbTok(1123), wbSeq(wbMany(wbRef(stmtRuleId)), wbTok(1125))); // '{' stmt* '}'
  wbDefNamedRule(g, blockRuleId, "block", wbNode(cstKind, body), cstKind);
  return blockRuleId + 1;
}

// ============================================================================
// Complete Shared Reusable DSL Grammars
// ============================================================================

export function wbBuildExprBlockGrammar(): WbGrammarDef {
  let g = wbNewGrammar("exprblock", 32);
  wbFragComments(g, WB_COMMENT_CLKE);
  wbAddKeyword(g, "let", LEX_KW_BASE + 6);
  wbAddKeyword(g, "return", LEX_KW_BASE + 4);

  let nextRule = wbFragExpr(g, 0, WB_SG_PRIM);
  let exprRule = 3;
  let stmtRule = nextRule;
  let blockRule = nextRule + 1;

  let letStmt = wbNode(
    WB_SG_VAR_DECL,
    wbSeq(wbTok(LEX_KW_BASE + 6), wbSeq(wbFragIdent(1), wbSeq(wbTok(1061), wbSeq(wbRef(exprRule), wbTok(1059)))))
  );
  let retStmt = wbSeq(wbTok(LEX_KW_BASE + 4), wbSeq(wbRef(exprRule), wbTok(1059)));
  let exprStmt = wbSeq(wbRef(exprRule), wbTok(1059));
  wbDefNamedRule(
    g,
    stmtRule,
    "stmt",
    wbNode(WB_SG_STMT, wbAlt(letStmt, wbAlt(retStmt, exprStmt))),
    WB_SG_STMT
  );
  wbFragBlock(g, blockRule, stmtRule, WB_SG_BLOCK);
  return g;
}

export function wbBuildJsonGrammar(): WbGrammarDef {
  let g = wbNewGrammar("json", 16);
  g.defaultComments = 0;
  wbAddKeyword(g, "true", LEX_KW_BASE + 20);
  wbAddKeyword(g, "false", LEX_KW_BASE + 21);
  wbAddKeyword(g, "null", LEX_KW_BASE + 22);

  let prim = wbAlt(
    wbAlt(wbFragString(), wbFragNumber()),
    wbAlt(wbTok(LEX_KW_BASE + 20), wbAlt(wbTok(LEX_KW_BASE + 21), wbTok(LEX_KW_BASE + 22)))
  );
  wbDefNamedRule(
    g,
    WB_SG_JSON_PAIR,
    "pair",
    wbNode(203, wbSeq(wbField(1, wbTok(LEX_STR)), wbSeq(wbTok(1058), wbRef(WB_SG_JSON_VAL)))),
    203
  );
  wbDefNamedRule(
    g,
    WB_SG_JSON_OBJ,
    "object",
    wbNode(202, wbSeq(
      wbTok(1123),
      wbSeq(wbOpt(wbSeq(wbRef(WB_SG_JSON_PAIR), wbMany(wbSeq(wbTok(1044), wbRef(WB_SG_JSON_PAIR))))), wbTok(1125))
    )),
    202
  );
  wbDefNamedRule(
    g,
    WB_SG_JSON_ARR,
    "array",
    wbNode(204, wbSeq(
      wbTok(1091),
      wbSeq(wbOpt(wbSeq(wbRef(WB_SG_JSON_VAL), wbMany(wbSeq(wbTok(1044), wbRef(WB_SG_JSON_VAL))))), wbTok(1093))
    )),
    204
  );
  wbDefNamedRule(
    g,
    WB_SG_JSON_VAL,
    "value",
    wbAlt(wbRef(WB_SG_JSON_OBJ), wbAlt(wbRef(WB_SG_JSON_ARR), prim)),
    0
  );
  wbDefNamedRule(g, WB_SG_JSON_DOC, "doc", wbNode(200, wbSeq(wbRef(WB_SG_JSON_VAL), wbTok(LEX_EOF))), 200);
  return g;
}

export function wbBuildXmlGrammar(): WbGrammarDef {
  let g = wbNewGrammar("xml", 16);
  wbFragComments(g, WB_COMMENT_XML);
  wbAddOp(g, "</", WB_XML_OP_CLOSE_TAG);
  wbAddOp(g, "/>", WB_XML_OP_SELF_CLOSE);

  wbDefNamedRule(
    g,
    WB_SG_XML_ATTR,
    "attr",
    wbNode(302, wbSeq(wbFragIdent(1), wbSeq(wbTok(1061), wbTok(LEX_STR)))),
    302
  );
  let tagTail = wbAlt(
    wbTok(WB_XML_OP_SELF_CLOSE),
    wbSeq(
      wbTok(1062),
      wbSeq(
        wbMany(wbRef(WB_SG_XML_CONTENT)),
        wbSeq(wbTok(WB_XML_OP_CLOSE_TAG), wbSeq(wbTok(LEX_IDENT), wbTok(1062)))
      )
    )
  );
  wbDefNamedRule(
    g,
    WB_SG_XML_ELEM,
    "element",
    wbNode(301, wbSeq(wbTok(1060), wbSeq(wbFragIdent(1), wbSeq(wbMany(wbRef(WB_SG_XML_ATTR)), tagTail)))),
    301
  );
  wbDefNamedRule(
    g,
    WB_SG_XML_CONTENT,
    "content",
    wbAlt(wbRef(WB_SG_XML_ELEM), wbAlt(wbTok(LEX_IDENT), wbAlt(wbTok(LEX_INT), wbTok(LEX_STR)))),
    0
  );
  wbDefNamedRule(g, WB_SG_XML_DOC, "doc", wbNode(300, wbSeq(wbMany(wbRef(WB_SG_XML_ELEM)), wbTok(LEX_EOF))), 300);
  return g;
}

export function wbBuildIniGrammar(): WbGrammarDef {
  let g = wbNewGrammar("ini", 16);
  wbFragComments(g, WB_COMMENT_HASH);

  let iniVal = wbAlt(wbFragString(), wbAlt(wbFragNumber(), wbTok(LEX_IDENT)));
  wbDefNamedRule(
    g,
    WB_SG_INI_SECTION,
    "section",
    wbNode(402, wbSeq(wbTok(1091), wbSeq(wbFragIdent(1), wbTok(1093)))),
    402
  );
  wbDefNamedRule(
    g,
    WB_SG_INI_PAIR,
    "pair",
    wbNode(403, wbSeq(wbFragIdent(1), wbSeq(wbTok(1061), iniVal))),
    403
  );
  wbDefNamedRule(g, WB_SG_INI_ITEM, "item", wbAlt(wbRef(WB_SG_INI_SECTION), wbRef(WB_SG_INI_PAIR)), 0);
  wbDefNamedRule(g, WB_SG_INI_DOC, "doc", wbNode(400, wbSeq(wbMany(wbRef(WB_SG_INI_ITEM)), wbTok(LEX_EOF))), 400);
  return g;
}

export function wbBuildCardDeckGrammar(): WbGrammarDef {
  let g = wbNewGrammar("carddeck", 16);
  g.caseInsensitive = 1;
  wbFragComments(g, WB_COMMENT_SPICE);

  let cardArg = wbAlt(wbFragNumber(), wbAlt(wbFragString(), wbTok(LEX_IDENT)));
  let kvOrArg = wbAlt(wbSeq(wbTok(LEX_IDENT), wbSeq(wbTok(1061), cardArg)), cardArg);
  wbDefNamedRule(
    g,
    WB_SG_CARD_DIRECTIVE,
    "directive",
    wbNode(502, wbSeq(wbTok(1046), wbSeq(wbFragIdent(1), wbMany(kvOrArg)))),
    502
  );
  wbDefNamedRule(
    g,
    WB_SG_CARD_ELEM,
    "element",
    wbNode(503, wbSeq(wbFragIdent(1), wbMany(kvOrArg))),
    503
  );
  wbDefNamedRule(
    g,
    WB_SG_CARD_ITEM,
    "item",
    wbAlt(wbRef(WB_SG_CARD_DIRECTIVE), wbAlt(wbRef(WB_SG_CARD_ELEM), wbBlank())),
    0
  );
  wbDefNamedRule(
    g,
    WB_SG_CARD_DOC,
    "doc",
    wbNode(500, wbSeq(wbMany(wbRef(WB_SG_CARD_ITEM)), wbTok(LEX_EOF))),
    500
  );
  return g;
}
