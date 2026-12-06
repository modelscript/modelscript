// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";
import { OmolaErrorCode } from "./errors.js";
import { omolaIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * OMOLA (Object-Oriented Modeling Language, 1989, Lund University).
 */
export const omolaLanguage = language({
  name: "omola",
  fileExtensions: [".om", ".omola"],
  maturity: "experimental",
  indexing: omolaIndexing,
  lsp: {
    fileExtensions: [".om", ".omola"],
  },
  errorCodes: OmolaErrorCode,

  conflicts: ($) => [[$["_OptionalEndName"]!, $["Identifier"]!]],

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["ClassDecl"]!,
          $["ParameterDecl"]!,
          $["VariableDecl"]!,
          $["TerminalDecl"]!,
          $["EquationSection"]!,
          $["EventDecl"]!,
          $["EquationStmt"]!,
        ),
      ),

    ClassDecl: ($) =>
      seq(
        choice(
          seq(
            semanticToken("keyword", "CLASS"),
            field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
          ),
          field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        ),
        semanticToken("keyword", "ISA"),
        field("base", semanticToken("type", $["Identifier"]!)),
        optional(";"),
        repeat($["ClassBodyItem"]!),
        semanticToken("keyword", "END"),
        field("endName", $["_OptionalEndName"]!),
        optional(";"),
      ),

    _OptionalEndName: ($) => optional(semanticToken("class", $["Identifier"]!)),

    ClassBodyItem: ($) =>
      choice(
        $["ParameterDecl"]!,
        $["VariableDecl"]!,
        $["TerminalDecl"]!,
        $["ComponentDecl"]!,
        $["EquationSection"]!,
        $["EventDecl"]!,
        $["EquationStmt"]!,
      ),

    ParameterDecl: ($) =>
      seq(semanticToken("keyword", "PARAMETER"), $["DeclItem"]!, repeat(seq(",", $["DeclItem"]!)), ";"),

    VariableDecl: ($) =>
      seq(
        optional(semanticToken("keyword", "DISCRETE")),
        semanticToken("keyword", "VARIABLE"),
        $["DeclItem"]!,
        repeat(seq(",", $["DeclItem"]!)),
        ";",
      ),

    TerminalDecl: ($) =>
      seq(semanticToken("keyword", "TERMINAL"), $["DeclItem"]!, repeat(seq(",", $["DeclItem"]!)), ";"),

    DeclItem: ($) =>
      seq(
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        optional(seq(semanticToken("keyword", "ISA"), field("type", semanticToken("type", $["Identifier"]!)))),
        optional(seq(semanticToken("operator", "="), field("value", $["Expr"]!))),
      ),

    ComponentDecl: ($) =>
      seq(
        choice(
          seq(
            semanticToken("keyword", choice("COMPONENT", "SUBMODEL")),
            field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
          ),
          field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        ),
        semanticToken("keyword", "ISA"),
        field("type", semanticToken("type", $["Identifier"]!)),
        ";",
      ),

    EquationSection: () => semanticToken("keyword", "EQUATION"),

    EquationStmt: ($) => seq(field("lhs", $["Expr"]!), semanticToken("operator", "="), field("rhs", $["Expr"]!), ";"),

    EventDecl: ($) =>
      choice(
        seq(
          semanticToken("keyword", "EVENT"),
          optional(field("name", semanticToken("function", $["Identifier"]!, ["declaration"]))),
          semanticToken("keyword", "AT"),
          field("condition", $["Expr"]!),
          optional(semanticToken("keyword", "DO")),
          repeat($["EventAssignment"]!),
          semanticToken("keyword", "END"),
          optional(";"),
        ),
        seq(
          semanticToken("keyword", "AT"),
          field("condition", $["Expr"]!),
          choice(
            seq(
              semanticToken("keyword", "DO"),
              repeat($["EventAssignment"]!),
              semanticToken("keyword", "END"),
              optional(";"),
            ),
            seq(":", $["EventAssignment"]!),
          ),
        ),
      ),

    EventAssignment: ($) =>
      seq(
        field("target", semanticToken("variable", $["Identifier"]!)),
        semanticToken("operator", choice(":=", "=")),
        field("value", $["Expr"]!),
        ";",
      ),

    Expr: ($) => $["OrExpr"]!,

    OrExpr: ($) => seq($["AndExpr"]!, repeat(seq(semanticToken("operator", "OR"), $["AndExpr"]!))),

    AndExpr: ($) => seq($["RelExpr"]!, repeat(seq(semanticToken("operator", "AND"), $["RelExpr"]!))),

    RelExpr: ($) =>
      seq($["AddExpr"]!, optional(seq(semanticToken("operator", choice("<>", "<=", ">=", "<", ">")), $["AddExpr"]!))),

    AddExpr: ($) => seq($["MulExpr"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["MulExpr"]!))),

    MulExpr: ($) => seq($["UnaryExpr"]!, repeat(seq(semanticToken("operator", choice("*", "/")), $["UnaryExpr"]!))),

    UnaryExpr: ($) => choice(seq(semanticToken("operator", choice("+", "-", "NOT")), $["UnaryExpr"]!), $["PowExpr"]!),

    PowExpr: ($) => seq($["PostfixExpr"]!, optional(seq(semanticToken("operator", "^"), $["UnaryExpr"]!))),

    PostfixExpr: ($) =>
      seq(
        $["Primary"]!,
        optional(
          choice(
            seq("(", optional(seq($["Expr"]!, repeat(seq(",", $["Expr"]!)))), ")"),
            repeat1(semanticToken("operator", "'")),
            seq(".", semanticToken("property", $["Identifier"]!)),
          ),
        ),
      ),

    Primary: ($) =>
      choice(
        $["NumberLiteral"]!,
        $["BooleanLiteral"]!,
        $["StringLiteral"]!,
        $["Identifier"]!,
        seq("(", $["Expr"]!, ")"),
      ),

    BooleanLiteral: () => semanticToken("keyword", choice("TRUE", "FALSE")),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\\r\n]*(?:\\.[^"\\\r\n]*)*"/),
    Comment: () => semanticToken("comment", /%[^\r\n]*/),
  },
});
