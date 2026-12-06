// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { BibtexErrorCode } from "./errors.js";

/**
 * BibTeX & BibLaTeX bibliography language specification (`.bib`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const bibtexLanguage = language({
  name: "bibtex",
  displayName: "BibTeX / BibLaTeX",
  fileExtensions: [".bib"],
  maturity: "experimental",
  errorCodes: BibtexErrorCode,
  lsp: {
    fileExtensions: [".bib"],
    folding: ["Entry", "BracedValue"],
    outline: ["Entry"],
  },

  extras: () => [/\s+/, semanticToken("comment", /%[^\r\n]*/)],

  word: ($) => $["Identifier"]!,

  rules: {
    Document: ($) => repeat($["Entry"]!),

    Entry: ($) => choice($["StringEntry"]!, $["PreambleEntry"]!, $["CommentEntry"]!, $["BibEntry"]!),

    StringEntry: ($) =>
      seq(
        "@",
        semanticToken("keyword", $["KW_STRING"]!),
        choice(
          seq("{", field("field", $["Field"]!), optional(","), "}"),
          seq("(", field("field", $["Field"]!), optional(","), ")"),
        ),
      ),

    PreambleEntry: ($) =>
      seq(
        "@",
        semanticToken("keyword", $["KW_PREAMBLE"]!),
        choice(seq("{", field("value", $["Value"]!), "}"), seq("(", field("value", $["Value"]!), ")")),
      ),

    CommentEntry: ($) =>
      seq(
        "@",
        semanticToken("comment", $["KW_COMMENT"]!),
        choice($["BracedValue"]!, seq("(", repeat($["ParenAtom"]!), ")")),
      ),

    BibEntry: ($) =>
      seq(
        "@",
        semanticToken("keyword", field("entryType", $["Identifier"]!)),
        choice(
          seq("{", field("key", $["CitationKey"]!), optional(seq(",", optional($["FieldList"]!))), "}"),
          seq("(", field("key", $["CitationKey"]!), optional(seq(",", optional($["FieldList"]!))), ")"),
        ),
      ),

    FieldList: ($) => seq($["Field"]!, repeat(seq(",", optional($["Field"]!)))),

    Field: ($) =>
      seq(
        semanticToken("property", field("name", $["FieldName"]!)),
        semanticToken("operator", "="),
        field("value", $["Value"]!),
      ),

    FieldName: ($) => choice($["Identifier"]!, $["KW_STRING"]!, $["KW_PREAMBLE"]!, $["KW_COMMENT"]!),

    CitationKey: ($) =>
      choice($["Identifier"]!, $["Number"]!, $["DigitKey"]!, $["KW_STRING"]!, $["KW_PREAMBLE"]!, $["KW_COMMENT"]!),

    Value: ($) => seq($["ValueAtom"]!, repeat(seq(semanticToken("operator", "#"), $["ValueAtom"]!))),

    ValueAtom: ($) => choice($["BracedValue"]!, $["QuotedString"]!, $["Number"]!, $["MacroRef"]!),

    MacroRef: ($) => choice($["Identifier"]!, $["KW_STRING"]!, $["KW_PREAMBLE"]!, $["KW_COMMENT"]!),

    BracedValue: ($) => seq("{", repeat($["BracedAtom"]!), "}"),

    BracedAtom: ($) =>
      choice(
        $["BracedValue"]!,
        $["QuotedString"]!,
        $["Identifier"]!,
        $["Number"]!,
        $["DigitKey"]!,
        $["KW_STRING"]!,
        $["KW_PREAMBLE"]!,
        $["KW_COMMENT"]!,
        $["BracedPunct"]!,
        ",",
        "=",
        "#",
        "(",
        ")",
        "@",
      ),

    ParenAtom: ($) =>
      choice(
        $["BracedValue"]!,
        $["QuotedString"]!,
        $["Identifier"]!,
        $["Number"]!,
        $["DigitKey"]!,
        $["KW_STRING"]!,
        $["KW_PREAMBLE"]!,
        $["KW_COMMENT"]!,
        $["BracedPunct"]!,
        ",",
        "=",
        "#",
        "@",
      ),

    KW_STRING: () => /[sS][tT][rR][iI][nN][gG]/,
    KW_PREAMBLE: () => /[pP][rR][eE][aA][mM][bB][lL][eE]/,
    KW_COMMENT: () => /[cC][oO][mM][mM][eE][nN][tT]/,
    QuotedString: () => semanticToken("string", /"(?:[^"\\]|\\.)*"/),
    Number: () => semanticToken("number", /\d+/),
    DigitKey: () => semanticToken("variable", /\d+[a-zA-Z_.:+\-/][a-zA-Z0-9_.:+\-/]*/),
    Identifier: () => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_.:+\-/]*/),
    BracedPunct: () => /[^\s{}()=,#"@a-zA-Z0-9]+/,
  },
});

export default bibtexLanguage;
