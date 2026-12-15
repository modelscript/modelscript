// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared Conflict-Free Reusable Grammar Rule Suites (JSON, XML, INI/Sectioned, Card Decks).
import {
  dslAddBlockComment,
  dslAddKeyword,
  dslAddLineComment,
  dslAddOp,
  dslSetCaseInsensitive,
  dslSetDefaultComments,
  LEX_EOF,
  LEX_FLOAT,
  LEX_IDENT,
  LEX_INT,
  LEX_KW_BASE,
  LEX_OP_BASE,
  LEX_STR,
} from "./automata";
import {
  defRule,
  newGrammar,
  rAlt,
  rBlank,
  rMany,
  rNode,
  rOpt,
  rRef,
  rSeq,
  rTok,
} from "./grammar";

// JSON rule & CST node kind constants
export const SG_JSON_DOC: i32 = 0;
export const SG_JSON_VAL: i32 = 1;
export const SG_JSON_OBJ: i32 = 2;
export const SG_JSON_PAIR: i32 = 3;
export const SG_JSON_ARR: i32 = 4;

// XML rule & CST node kind constants
export const SG_XML_DOC: i32 = 0;
export const SG_XML_ELEM: i32 = 1;
export const SG_XML_ATTR: i32 = 2;
export const SG_XML_CONTENT: i32 = 3;
export const XML_OP_CLOSE_TAG: i32 = 510;   // "</" (LEX_OP_BASE + 10)
export const XML_OP_SELF_CLOSE: i32 = 511;  // "/>" (LEX_OP_BASE + 11)

// INI rule & CST node kind constants
export const SG_INI_DOC: i32 = 0;
export const SG_INI_ITEM: i32 = 1;
export const SG_INI_SECTION: i32 = 2;
export const SG_INI_PAIR: i32 = 3;

// Engineering Card-Deck (SPICE/NASTRAN-style) rule & CST node kind constants
export const SG_CARD_DOC: i32 = 0;
export const SG_CARD_ITEM: i32 = 1;
export const SG_CARD_DIRECTIVE: i32 = 2;
export const SG_CARD_ELEM: i32 = 3;

export function buildJsonGrammar(lexPtr: usize): usize {
  if (lexPtr != 0) {
    dslSetDefaultComments(lexPtr, 0);
    dslAddKeyword(lexPtr, "true" as usize, 4, LEX_KW_BASE + 20);
    dslAddKeyword(lexPtr, "false" as usize, 5, LEX_KW_BASE + 21);
    dslAddKeyword(lexPtr, "null" as usize, 4, LEX_KW_BASE + 22);
  }
  let g: usize = newGrammar(16);
  let numLit: usize = rAlt(
    rAlt(rTok(LEX_INT), rTok(LEX_FLOAT)),
    rSeq(rTok(1045), rAlt(rTok(LEX_INT), rTok(LEX_FLOAT)))
  );
  let prim: usize = rAlt(
    rAlt(rTok(LEX_STR), numLit),
    rAlt(rTok(LEX_KW_BASE + 20), rAlt(rTok(LEX_KW_BASE + 21), rTok(LEX_KW_BASE + 22)))
  );
  defRule(g, SG_JSON_PAIR, rNode(203, rSeq(rTok(LEX_STR), rSeq(rTok(1058), rRef(SG_JSON_VAL)))));
  defRule(g, SG_JSON_OBJ, rNode(202, rSeq(
    rTok(1123),
    rSeq(rOpt(rSeq(rRef(SG_JSON_PAIR), rMany(rSeq(rTok(1044), rRef(SG_JSON_PAIR))))), rTok(1125))
  )));
  defRule(g, SG_JSON_ARR, rNode(204, rSeq(
    rTok(1091),
    rSeq(rOpt(rSeq(rRef(SG_JSON_VAL), rMany(rSeq(rTok(1044), rRef(SG_JSON_VAL))))), rTok(1093))
  )));
  defRule(g, SG_JSON_VAL, rAlt(rRef(SG_JSON_OBJ), rAlt(rRef(SG_JSON_ARR), prim)));
  defRule(g, SG_JSON_DOC, rNode(200, rSeq(rRef(SG_JSON_VAL), rTok(LEX_EOF))));
  return g;
}

export function buildXmlGrammar(lexPtr: usize): usize {
  if (lexPtr != 0) {
    dslSetDefaultComments(lexPtr, 0);
    dslAddBlockComment(lexPtr, "<!--" as usize, 4, "-->" as usize, 3);
    dslAddOp(lexPtr, "</" as usize, 2, XML_OP_CLOSE_TAG);
    dslAddOp(lexPtr, "/>" as usize, 2, XML_OP_SELF_CLOSE);
  }
  let g: usize = newGrammar(16);
  defRule(g, SG_XML_ATTR, rNode(302, rSeq(rTok(LEX_IDENT), rSeq(rTok(1061), rTok(LEX_STR)))));
  let tagTail: usize = rAlt(
    rTok(XML_OP_SELF_CLOSE),
    rSeq(
      rTok(1062),
      rSeq(
        rMany(rRef(SG_XML_CONTENT)),
        rSeq(rTok(XML_OP_CLOSE_TAG), rSeq(rTok(LEX_IDENT), rTok(1062)))
      )
    )
  );
  defRule(g, SG_XML_ELEM, rNode(301, rSeq(rTok(1060), rSeq(rTok(LEX_IDENT), rSeq(rMany(rRef(SG_XML_ATTR)), tagTail)))));
  defRule(g, SG_XML_CONTENT, rAlt(rRef(SG_XML_ELEM), rAlt(rTok(LEX_IDENT), rAlt(rTok(LEX_INT), rTok(LEX_STR)))));
  defRule(g, SG_XML_DOC, rNode(300, rSeq(rMany(rRef(SG_XML_ELEM)), rTok(LEX_EOF))));
  return g;
}

export function buildIniGrammar(lexPtr: usize): usize {
  if (lexPtr != 0) {
    dslSetDefaultComments(lexPtr, 0);
    dslAddLineComment(lexPtr, "#" as usize, 1, 0);
    dslAddLineComment(lexPtr, ";" as usize, 1, 0);
  }
  let g: usize = newGrammar(16);
  let iniVal: usize = rAlt(rTok(LEX_STR), rAlt(rTok(LEX_FLOAT), rAlt(rTok(LEX_INT), rTok(LEX_IDENT))));
  defRule(g, SG_INI_SECTION, rNode(402, rSeq(rTok(1091), rSeq(rTok(LEX_IDENT), rTok(1093)))));
  defRule(g, SG_INI_PAIR, rNode(403, rSeq(rTok(LEX_IDENT), rSeq(rTok(1061), iniVal))));
  defRule(g, SG_INI_ITEM, rAlt(rRef(SG_INI_SECTION), rRef(SG_INI_PAIR)));
  defRule(g, SG_INI_DOC, rNode(400, rSeq(rMany(rRef(SG_INI_ITEM)), rTok(LEX_EOF))));
  return g;
}

export function buildCardDeckGrammar(lexPtr: usize): usize {
  if (lexPtr != 0) {
    dslSetDefaultComments(lexPtr, 0);
    dslSetCaseInsensitive(lexPtr, 1);
    dslAddLineComment(lexPtr, "*" as usize, 1, 1); // SPICE column-0 comment card
    dslAddLineComment(lexPtr, ";" as usize, 1, 0);
  }
  let g: usize = newGrammar(16);
  let cardArg: usize = rAlt(rTok(LEX_FLOAT), rAlt(rTok(LEX_INT), rAlt(rTok(LEX_STR), rTok(LEX_IDENT))));
  let kvOrArg: usize = rAlt(rSeq(rTok(LEX_IDENT), rSeq(rTok(1061), cardArg)), cardArg);
  defRule(g, SG_CARD_DIRECTIVE, rNode(502, rSeq(rTok(1046), rSeq(rTok(LEX_IDENT), rMany(kvOrArg)))));
  defRule(g, SG_CARD_ELEM, rNode(503, rSeq(rTok(LEX_IDENT), rMany(kvOrArg))));
  defRule(g, SG_CARD_ITEM, rAlt(rRef(SG_CARD_DIRECTIVE), rAlt(rRef(SG_CARD_ELEM), rBlank())));
  defRule(g, SG_CARD_DOC, rNode(500, rSeq(rMany(rRef(SG_CARD_ITEM)), rTok(LEX_EOF))));
  return g;
}
