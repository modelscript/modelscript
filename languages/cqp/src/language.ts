// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq, token } from "@modelscript/dsl";
import { CqpErrorCode } from "./errors.js";

/**
 * Corpus Query Processor (CQP) query DSL language definition (`.cqp`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const cqpLanguage = language({
  name: "cqp",
  displayName: "Corpus Query Processor (CQP)",
  fileExtensions: [".cqp"],
  maturity: "experimental",
  errorCodes: CqpErrorCode,
  lsp: {
    fileExtensions: [".cqp"],
    folding: ["GroupPattern", "TokenPattern"],
    outline: ["QueryStatement", "NamedCapture"],
  },

  extras: ($) => [/[ \t\r\n]+/, $.Comment],

  word: ($) => $["Identifier"]!,

  rules: {
    Document: ($) => optional($["StatementList"]!),

    StatementList: ($) => choice($["QueryStatement"]!, seq($["QueryStatement"]!, ";", optional($["StatementList"]!))),

    QueryStatement: ($) => seq(field("body", $["QueryBody"]!), optional(field("within", $["WithinClause"]!))),

    WithinClause: ($) =>
      seq(
        semanticToken("keyword", "within"),
        optional(field("count", $["IntLiteral"]!)),
        semanticToken("type", field("tag", $["Identifier"]!)),
      ),

    QueryBody: ($) => seq($["QuerySequence"]!, repeat(seq("|", $["QuerySequence"]!))),

    QuerySequence: ($) => repeat1($["QuantifiedItem"]!),

    QuantifiedItem: ($) => seq(field("atom", $["QueryAtom"]!), optional(field("quantifier", $["Quantifier"]!))),

    QueryAtom: ($) =>
      choice(
        field("capture", $["NamedCapture"]!),
        field("token", $["TokenPattern"]!),
        field("group", $["GroupPattern"]!),
        field("word", $["StringLiteral"]!),
      ),

    NamedCapture: ($) =>
      seq(
        semanticToken("variable", field("label", $["Identifier"]!), ["declaration"]),
        ":",
        field("target", choice($["TokenPattern"]!, $["GroupPattern"]!, $["StringLiteral"]!)),
      ),

    GroupPattern: ($) => seq("(", field("body", $["QueryBody"]!), ")"),

    TokenPattern: ($) => seq("[", optional(field("expr", $["BoolExpr"]!)), "]"),

    BoolExpr: ($) => $["OrExpr"]!,

    OrExpr: ($) => seq($["AndExpr"]!, repeat(seq(semanticToken("operator", "|"), $["AndExpr"]!))),

    AndExpr: ($) => seq($["NotExpr"]!, repeat(seq(semanticToken("operator", "&"), $["NotExpr"]!))),

    NotExpr: ($) => choice(seq(semanticToken("operator", "!"), $["NotExpr"]!), $["PrimaryExpr"]!),

    PrimaryExpr: ($) => choice($["AttrConstraint"]!, seq("(", $["BoolExpr"]!, ")")),

    AttrConstraint: ($) =>
      seq(
        semanticToken("property", field("attr", $["Identifier"]!)),
        semanticToken("operator", field("op", choice("=", "!="))),
        field("value", $["StringLiteral"]!),
        optional(field("flags", $["MatchFlags"]!)),
      ),

    Quantifier: ($) =>
      choice(
        semanticToken("operator", "+"),
        semanticToken("operator", "*"),
        semanticToken("operator", "?"),
        $["BraceQuantifier"]!,
      ),

    BraceQuantifier: ($) =>
      seq(
        "{",
        choice(
          seq(field("min", $["IntLiteral"]!), optional(seq(",", optional(field("max", $["IntLiteral"]!))))),
          seq(",", field("max", $["IntLiteral"]!)),
        ),
        "}",
      ),

    MatchFlags: () => semanticToken("macro", /%[cdl]+/),

    StringLiteral: () => semanticToken("string", /"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/),

    IntLiteral: () => semanticToken("number", /[0-9]+/),

    Identifier: () => /[A-Za-z_][A-Za-z0-9_-]*/,

    Comment: () => semanticToken("comment", token(choice(/#[^\r\n]*/, /\/\/[^\r\n]*/))),
  },
});

export default cqpLanguage;
