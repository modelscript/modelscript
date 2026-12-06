// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";

/**
 * Universal Dependencies CoNLL-U language definition (`.conllu`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const conlluLanguage = language({
  name: "conllu",
  displayName: "Universal Dependencies CoNLL-U",
  fileExtensions: [".conllu"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".conllu"],
  },

  extras: () => [],

  rules: {
    Document: ($) => seq(repeat($["BlankLine"]!), optional($["Sentence"]!)),

    Sentence: ($) => seq($["Line"]!, optional($["SentenceAfterLine"]!)),

    SentenceAfterLine: ($) => seq($["NEWLINE"]!, optional(choice($["SentenceMoreLines"]!, $["SentenceBreak"]!))),

    SentenceMoreLines: ($) => seq($["Line"]!, optional($["SentenceAfterLine"]!)),

    SentenceBreak: ($) => seq(repeat1($["BlankLine"]!), optional($["Sentence"]!)),

    Line: ($) => choice($["CommentLine"]!, $["TokenLine"]!),

    BlankLine: ($) => choice($["NEWLINE"]!, seq($["SPACE"]!, $["NEWLINE"]!)),

    CommentLine: ($) => choice($["MetadataComment"]!, $["FreeComment"]!),

    MetadataComment: ($) =>
      seq(
        semanticToken("comment", $["HASH"]!),
        optional($["SPACE"]!),
        semanticToken("property", field("key", $["IDENT"]!)),
        optional($["SPACE"]!),
        semanticToken("operator", $["EQ"]!),
        optional($["SPACE"]!),
        optional(semanticToken("string", field("value", $["CommentRest"]!))),
      ),

    FreeComment: ($) =>
      seq(
        semanticToken("comment", $["HASH"]!),
        optional($["SPACE"]!),
        optional(
          choice(
            seq($["NonIdentAtom"]!, repeat($["AnyLineAtom"]!)),
            seq($["IDENT"]!, optional($["SPACE"]!), optional(seq($["NonEqAtom"]!, repeat($["AnyLineAtom"]!)))),
          ),
        ),
      ),

    CommentRest: ($) => seq($["NonSpaceLineAtom"]!, repeat($["AnyLineAtom"]!)),

    NonSpaceLineAtom: ($) => choice($["TOKEN_ID"]!, $["IDENT"]!, $["SYM_ATOM"]!, $["HASH"]!, $["EQ"]!, $["TAB"]!),

    NonIdentAtom: ($) => choice($["TOKEN_ID"]!, $["SYM_ATOM"]!, $["HASH"]!, $["EQ"]!, $["TAB"]!),

    NonEqAtom: ($) => choice($["TOKEN_ID"]!, $["IDENT"]!, $["SYM_ATOM"]!, $["HASH"]!, $["TAB"]!),

    AnyLineAtom: ($) =>
      choice($["TOKEN_ID"]!, $["IDENT"]!, $["SYM_ATOM"]!, $["SPACE"]!, $["HASH"]!, $["EQ"]!, $["TAB"]!),

    TokenLine: ($) =>
      seq(
        semanticToken("number", field("id", $["TOKEN_ID"]!)),
        repeat(seq($["TAB"]!, optional(field("col", $["Cell"]!)))),
      ),

    Cell: ($) => repeat1($["CellAtom"]!),

    CellAtom: ($) => choice($["TOKEN_ID"]!, $["IDENT"]!, $["SYM_ATOM"]!, $["SPACE"]!, $["HASH"]!, $["EQ"]!),

    TAB: () => "\t",
    NEWLINE: () => /\r?\n/,
    SPACE: () => / +/,
    HASH: () => "#",
    EQ: () => "=",
    TOKEN_ID: () => semanticToken("number", /[0-9]+(?:-[0-9]+|\.[0-9]+)?/),
    IDENT: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),
    SYM_ATOM: () => /[^ \t\r\n#=A-Za-z0-9_]+/,
  },
});

export default conlluLanguage;
