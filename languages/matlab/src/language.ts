// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { MatlabErrorCode } from "./errors.js";
import { matlabIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * Classic MATLAB M-Files (1984).
 */
export const matlabLanguage = language({
  name: "matlab",
  fileExtensions: [".m"],
  maturity: "experimental",
  indexing: matlabIndexing,
  lsp: {
    fileExtensions: [".m"],
  },
  errorCodes: MatlabErrorCode,

  conflicts: ($) => [
    [$["Primary"]!, $["CallExpr"]!],
    [$["Primary"]!, $["OutputList"]!],
    [$["AddExpr"]!],
    [$["FunctionDef"]!],
    [$["GlobalStmt"]!, $["Identifier"]!],
  ],

  extras: () => [/\s+/],

  rules: {
    Program: ($) => seq(repeat(choice($["Statement"]!, $["Comment"]!)), repeat($["FunctionDef"]!)),

    FunctionDef: ($) =>
      seq(
        semanticToken("keyword", "function"),
        choice(
          seq(
            "[",
            $["OutputList"]!,
            "]",
            semanticToken("operator", "="),
            field("name", semanticToken("function", $["Identifier"]!, ["declaration"])),
          ),
          seq(
            $["Identifier"]!,
            optional(
              seq(
                semanticToken("operator", "="),
                field("name", semanticToken("function", $["Identifier"]!, ["declaration"])),
              ),
            ),
          ),
        ),
        optional(seq("(", optional($["ParamList"]!), ")")),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        optional(semanticToken("keyword", "end")),
      ),

    OutputList: ($) => seq($["Identifier"]!, repeat(seq(",", $["Identifier"]!))),

    ParamList: ($) => seq($["Identifier"]!, repeat(seq(",", $["Identifier"]!))),

    Statement: ($) =>
      choice(
        $["ForStmt"]!,
        $["WhileStmt"]!,
        $["IfStmt"]!,
        $["ReturnStmt"]!,
        $["BreakStmt"]!,
        $["GlobalStmt"]!,
        $["MultiAssignStmt"]!,
        $["AssignStmt"]!,
        $["ExprStmt"]!,
      ),

    ForStmt: ($) =>
      seq(
        semanticToken("keyword", "for"),
        field("iterator", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("range", $["Expr"]!),
        optional(choice(";", ",")),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "end"),
      ),

    WhileStmt: ($) =>
      seq(
        semanticToken("keyword", "while"),
        field("condition", $["Expr"]!),
        optional(choice(";", ",")),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "end"),
      ),

    IfStmt: ($) =>
      seq(
        semanticToken("keyword", "if"),
        field("condition", $["Expr"]!),
        optional(choice(";", ",")),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        repeat($["ElseIfClause"]!),
        optional($["ElseClause"]!),
        semanticToken("keyword", "end"),
      ),

    ElseIfClause: ($) =>
      seq(
        semanticToken("keyword", "elseif"),
        field("condition", $["Expr"]!),
        optional(choice(";", ",")),
        repeat(choice($["Statement"]!, $["Comment"]!)),
      ),

    ElseClause: ($) =>
      seq(semanticToken("keyword", "else"), optional(choice(";", ",")), repeat(choice($["Statement"]!, $["Comment"]!))),

    ReturnStmt: () => seq(semanticToken("keyword", "return"), optional(";")),

    BreakStmt: () => seq(semanticToken("keyword", "break"), optional(";")),

    GlobalStmt: ($) =>
      seq(semanticToken("keyword", "global"), $["Identifier"]!, repeat($["Identifier"]!), optional(";")),

    MultiAssignStmt: ($) =>
      seq(
        "[",
        $["OutputList"]!,
        "]",
        semanticToken("operator", "="),
        field("expr", $["Expr"]!),
        optional(choice(";", ",")),
      ),

    AssignStmt: ($) =>
      seq(
        field("target", choice($["CallExpr"]!, semanticToken("variable", $["Identifier"]!, ["declaration"]))),
        semanticToken("operator", "="),
        field("expr", $["Expr"]!),
        optional(choice(";", ",")),
      ),

    ExprStmt: ($) => seq(field("expr", $["Expr"]!), optional(choice(";", ","))),

    Expr: ($) => $["OrExpr"]!,

    OrExpr: ($) => seq($["AndExpr"]!, repeat(seq(semanticToken("operator", choice("||", "|")), $["AndExpr"]!))),

    AndExpr: ($) => seq($["RelExpr"]!, repeat(seq(semanticToken("operator", choice("&&", "&")), $["RelExpr"]!))),

    RelExpr: ($) =>
      seq(
        $["ColonExpr"]!,
        repeat(seq(semanticToken("operator", choice("==", "~=", "<", "<=", ">", ">=")), $["ColonExpr"]!)),
      ),

    ColonExpr: ($) => seq($["AddExpr"]!, repeat(seq(semanticToken("operator", ":"), $["AddExpr"]!))),

    AddExpr: ($) => seq($["MulExpr"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["MulExpr"]!))),

    MulExpr: ($) =>
      seq(
        $["UnaryExpr"]!,
        repeat(seq(semanticToken("operator", choice("*", "/", "\\", ".*", "./", ".\\")), $["UnaryExpr"]!)),
      ),

    UnaryExpr: ($) => choice(seq(semanticToken("operator", choice("+", "-", "~")), $["UnaryExpr"]!), $["PowerExpr"]!),

    PowerExpr: ($) =>
      seq($["PostfixExpr"]!, optional(seq(semanticToken("operator", choice("^", ".^")), $["UnaryExpr"]!))),

    PostfixExpr: ($) => seq($["Primary"]!, repeat(semanticToken("operator", choice(".'", "'")))),

    Primary: ($) =>
      choice(
        $["CallExpr"]!,
        $["MatrixLiteral"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        $["Identifier"]!,
        seq("(", $["Expr"]!, ")"),
      ),

    MatrixLiteral: ($) => seq("[", optional(seq($["MatrixRow"]!, repeat(seq(";", optional($["MatrixRow"]!))))), "]"),

    MatrixRow: ($) => seq($["Expr"]!, repeat(seq(optional(","), $["Expr"]!))),

    CallExpr: ($) =>
      seq(field("callee", semanticToken("function", $["Identifier"]!)), "(", optional($["ArgList"]!), ")"),

    ArgList: ($) => seq($["Expr"]!, repeat(seq(",", $["Expr"]!))),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /'[^'\r\n]*'/),
    Comment: () => semanticToken("comment", /%[^\r\n]*/),
  },
});
