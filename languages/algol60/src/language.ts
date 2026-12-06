// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { Algol60ErrorCode } from "./errors.js";
import { algol60Indexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for ALGOL 60 (1960).
 */
export const algol60Language = language({
  name: "algol60",
  fileExtensions: [".alg", ".a60", ".algol"],
  maturity: "experimental",
  indexing: algol60Indexing,
  lsp: {
    fileExtensions: [".alg", ".a60", ".algol"],
  },
  errorCodes: Algol60ErrorCode,

  extras: () => [/\s+/],

  conflicts: ($) => [[$["EmptyLabelStmt"]!, $["Identifier"]!]],

  rules: {
    Program: ($) => repeat($["BlockElement"]!),

    Block: ($) =>
      prec.right(
        1,
        seq(semanticToken("keyword", "begin"), repeat($["BlockElement"]!), semanticToken("keyword", "end")),
      ),

    BlockElement: ($) => choice($["Declaration"]!, $["Statement"]!, $["Comment"]!, ";"),

    Declaration: ($) => choice($["OwnDecl"]!, $["TypeLeadDecl"]!, $["ArrayDeclBody"]!, $["ProcedureDeclBody"]!),

    OwnDecl: ($) => seq(semanticToken("keyword", "own"), choice($["TypeLeadDecl"]!, $["ArrayDeclBody"]!)),

    TypeLeadDecl: ($) =>
      seq($["TypeKeyword"]!, choice($["ArrayDeclBody"]!, $["ProcedureDeclBody"]!, seq($["IdentifierList"]!, ";"))),

    ArrayDeclBody: ($) =>
      seq(semanticToken("keyword", "array"), $["ArraySegment"]!, repeat(seq(",", $["ArraySegment"]!)), ";"),

    ArraySegment: ($) =>
      seq(
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        repeat(seq(",", field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])))),
        "[",
        $["BoundPair"]!,
        repeat(seq(",", $["BoundPair"]!)),
        "]",
      ),

    BoundPair: ($) => seq($["Expr"]!, ":", $["Expr"]!),

    ProcedureDeclBody: ($) =>
      seq(
        semanticToken("keyword", "procedure"),
        field("name", semanticToken("function", $["Identifier"]!, ["declaration"])),
        optional($["FormalParamList"]!),
        ";",
        repeat($["ProcSpec"]!),
        $["Statement"]!,
      ),

    FormalParamList: ($) => seq("(", optional($["IdentifierList"]!), ")"),

    ProcSpec: ($) =>
      choice(
        seq(semanticToken("keyword", "value"), $["IdentifierList"]!, ";"),
        seq(
          $["TypeKeyword"]!,
          optional(semanticToken("keyword", choice("array", "procedure"))),
          $["IdentifierList"]!,
          ";",
        ),
        seq(
          semanticToken("keyword", choice("array", "procedure", "label", "string", "switch")),
          $["IdentifierList"]!,
          ";",
        ),
      ),

    Statement: ($) =>
      choice($["Block"]!, $["ForStmt"]!, $["IfStmt"]!, $["GotoStmt"]!, $["IdentStmt"]!, $["EmptyLabelStmt"]!),

    ForStmt: ($) =>
      prec.right(
        1,
        seq(
          semanticToken("keyword", "for"),
          field("variable", semanticToken("variable", $["Identifier"]!)),
          semanticToken("operator", ":="),
          $["ForListItem"]!,
          repeat(seq(",", $["ForListItem"]!)),
          semanticToken("keyword", "do"),
          field("body", $["Statement"]!),
        ),
      ),

    ForListItem: ($) =>
      seq(
        $["Expr"]!,
        optional(
          choice(
            seq(semanticToken("keyword", "step"), $["Expr"]!, semanticToken("keyword", "until"), $["Expr"]!),
            seq(semanticToken("keyword", "until"), $["Expr"]!),
            seq(semanticToken("keyword", "while"), $["Expr"]!),
          ),
        ),
      ),

    IfStmt: ($) =>
      choice(
        prec.right(
          1,
          seq(
            semanticToken("keyword", "if"),
            field("condition", $["Expr"]!),
            semanticToken("keyword", "then"),
            field("thenBranch", $["Statement"]!),
          ),
        ),
        prec.right(
          2,
          seq(
            semanticToken("keyword", "if"),
            field("condition", $["Expr"]!),
            semanticToken("keyword", "then"),
            field("thenBranch", $["Statement"]!),
            semanticToken("keyword", "else"),
            field("elseBranch", $["Statement"]!),
          ),
        ),
      ),

    GotoStmt: ($) =>
      prec.right(
        1,
        seq(
          choice(semanticToken("keyword", "goto"), seq(semanticToken("keyword", "go"), semanticToken("keyword", "to"))),
          field("label", choice($["Identifier"]!, $["NumberLiteral"]!)),
        ),
      ),

    IdentStmt: ($) =>
      choice(
        prec.right(
          1,
          seq(
            field("target", semanticToken("variable", $["Identifier"]!)),
            optional(seq("[", $["ArgList"]!, "]")),
            semanticToken("operator", ":="),
            field("expr", $["Expr"]!),
          ),
        ),
        prec.right(
          1,
          seq(
            field("target", semanticToken("variable", $["Identifier"]!)),
            optional(seq("(", optional($["ArgList"]!), ")")),
          ),
        ),
        prec.right(1, seq(field("target", semanticToken("variable", $["Identifier"]!)), ":", $["Statement"]!)),
      ),

    EmptyLabelStmt: ($) => prec(-1, seq(field("target", semanticToken("variable", $["Identifier"]!)), ":")),

    IdentifierList: ($) =>
      seq(
        semanticToken("variable", $["Identifier"]!, ["declaration"]),
        repeat(seq(",", semanticToken("variable", $["Identifier"]!, ["declaration"]))),
      ),

    ArgList: ($) => seq($["Expr"]!, repeat(seq(",", $["Expr"]!))),

    Expr: ($) => choice($["IfExpr"]!, $["BoolExpr"]!),

    BoolExpr: ($) => seq($["RelExpr"]!, repeat(seq(semanticToken("operator", choice("and", "or")), $["RelExpr"]!))),

    RelExpr: ($) =>
      seq(
        $["AddExpr"]!,
        optional(seq(semanticToken("operator", choice("<=", ">=", "<>", "!=", "=", "<", ">")), $["AddExpr"]!)),
      ),

    AddExpr: ($) => seq($["MulExpr"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["MulExpr"]!))),

    MulExpr: ($) =>
      seq($["PowExpr"]!, repeat(seq(semanticToken("operator", choice("*", "/", "//", "div")), $["PowExpr"]!))),

    PowExpr: ($) => seq($["UnaryExpr"]!, optional(seq(semanticToken("operator", choice("^", "**")), $["PowExpr"]!))),

    UnaryExpr: ($) => choice(seq(semanticToken("operator", choice("+", "-", "not")), $["UnaryExpr"]!), $["Primary"]!),

    Primary: ($) =>
      choice(
        $["NumberLiteral"]!,
        $["BooleanLiteral"]!,
        $["StringLiteral"]!,
        seq($["Identifier"]!, optional(choice(seq("(", optional($["ArgList"]!), ")"), seq("[", $["ArgList"]!, "]")))),
        seq("(", $["Expr"]!, ")"),
      ),

    IfExpr: ($) =>
      prec.right(
        1,
        seq(
          semanticToken("keyword", "if"),
          $["Expr"]!,
          semanticToken("keyword", "then"),
          $["Expr"]!,
          semanticToken("keyword", "else"),
          $["Expr"]!,
        ),
      ),

    TypeKeyword: () => semanticToken("type", choice("real", "integer", "Boolean", "boolean")),
    BooleanLiteral: () => semanticToken("keyword", choice("true", "false")),
    Identifier: () => semanticToken("variable", /[A-Za-z][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    Comment: () => semanticToken("comment", /comment\b[^;]*;/),
  },
});
