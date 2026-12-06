// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { Gasp4ErrorCode } from "./errors.js";
import { gasp4Indexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * GASP IV (Pritsker, 1974) combined continuous/discrete simulation decks.
 */
export const gasp4Language = language({
  name: "gasp4",
  fileExtensions: [".gasp", ".g4"],
  maturity: "experimental",
  indexing: gasp4Indexing,
  lsp: {
    fileExtensions: [".gasp", ".g4"],
  },
  errorCodes: Gasp4ErrorCode,

  conflicts: ($) => [[$["Identifier"]!, $["CallExpr"]!]],

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["SubroutineStmt"]!,
          $["ReturnStmt"]!,
          $["EndStmt"]!,
          $["FinStmt"]!,
          $["ParamStmt"]!,
          $["GenStmt"]!,
          $["StatStmt"]!,
          $["HistStmt"]!,
          $["TimstStmt"]!,
          $["IfStmt"]!,
          $["CallStmt"]!,
          $["AssignmentStmt"]!,
          $["Comment"]!,
        ),
      ),

    SubroutineStmt: ($) =>
      seq(
        semanticToken("keyword", "SUBROUTINE"),
        field("name", semanticToken("function", $["Identifier"]!, ["declaration"])),
        optional(seq("(", optional($["IdentifierList"]!), ")")),
      ),

    ReturnStmt: () => semanticToken("keyword", "RETURN"),

    EndStmt: () => semanticToken("keyword", "END"),

    FinStmt: () => semanticToken("keyword", "FIN"),

    ParamStmt: ($) => seq(semanticToken("keyword", "PARAM"), $["ParamItem"]!, repeat(seq(",", $["ParamItem"]!))),

    ParamItem: ($) =>
      seq(
        field("name", semanticToken("parameter", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", $["SignedNumber"]!),
      ),

    SignedNumber: ($) => seq(optional(semanticToken("operator", choice("+", "-"))), $["NumberLiteral"]!),

    GenStmt: ($) => seq(semanticToken("keyword", "GEN"), optional(seq(",", $["ArgList"]!))),

    StatStmt: ($) => seq(semanticToken("keyword", "STAT"), optional(","), $["ArgList"]!),

    HistStmt: ($) => seq(semanticToken("keyword", "HIST"), optional(","), $["ArgList"]!),

    TimstStmt: ($) => seq(semanticToken("keyword", "TIMST"), optional(","), $["ArgList"]!),

    IfStmt: ($) =>
      seq(
        semanticToken("keyword", "IF"),
        "(",
        field("condition", $["RelExpr"]!),
        ")",
        choice($["CallStmt"]!, $["AssignmentStmt"]!),
      ),

    CallStmt: ($) =>
      seq(
        semanticToken("keyword", "CALL"),
        field("callee", semanticToken("function", $["Identifier"]!)),
        optional(seq("(", optional($["ArgList"]!), ")")),
      ),

    AssignmentStmt: ($) =>
      seq(
        field("target", choice($["StateRef"]!, $["Identifier"]!)),
        semanticToken("operator", "="),
        field("expr", $["Expr"]!),
      ),

    StateRef: ($) =>
      seq(semanticToken("type", choice("SS", "DD", "ATRIB", "SSL", "DDL")), "(", $["NumberLiteral"]!, ")"),

    RelExpr: ($) => seq($["Expr"]!, optional(seq($["RelOp"]!, $["Expr"]!))),

    RelOp: () => semanticToken("operator", choice(".EQ.", ".NE.", ".LT.", ".LE.", ".GT.", ".GE.", ".AND.", ".OR.")),

    Expr: ($) => seq($["Term"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["Term"]!))),

    Term: ($) => seq($["Factor"]!, repeat(seq(semanticToken("operator", choice("*", "/")), $["Factor"]!))),

    Factor: ($) =>
      choice(
        seq(semanticToken("operator", choice("+", "-")), $["Factor"]!),
        seq($["Primary"]!, optional(seq(semanticToken("operator", "**"), $["Factor"]!))),
      ),

    Primary: ($) =>
      choice($["StateRef"]!, $["CallExpr"]!, $["NumberLiteral"]!, $["Identifier"]!, seq("(", $["Expr"]!, ")")),

    CallExpr: ($) =>
      seq(field("callee", semanticToken("function", $["Identifier"]!)), "(", optional($["ArgList"]!), ")"),

    ArgList: ($) => seq($["Expr"]!, repeat(seq(",", $["Expr"]!))),

    IdentifierList: ($) => seq($["Identifier"]!, repeat(seq(",", $["Identifier"]!))),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),

    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),

    Comment: () => semanticToken("comment", /(?:![^\r\n]*|\*[^\r\n]*)/),
  },
});
