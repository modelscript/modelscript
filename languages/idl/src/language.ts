// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { IdlErrorCode } from "./errors.js";
import { idlIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * **IDL (Interactive Data Language)** (1977, LASP / NASA / ESA).
 */
export const idlLanguage = language({
  name: "idl",
  displayName: "IDL (Interactive Data Language)",
  fileExtensions: [".pro", ".idl"],
  maturity: "experimental",
  indexing: idlIndexing,
  lsp: {
    fileExtensions: [".pro", ".idl"],
    folding: ["ProDef", "FunctionDef", "ForStmt", "WhileStmt", "IfStmt"],
    outline: ["ProDef", "FunctionDef", "CommonStmt", "AssignStmt"],
  },
  errorCodes: IdlErrorCode,

  extras: () => [/\s+/],

  word: ($) => $["Identifier"]!,

  rules: {
    Program: ($) => repeat($["TopLevelItem"]!),

    TopLevelItem: ($) => choice($["Comment"]!, $["ProDef"]!, $["FunctionDef"]!, $["Statement"]!),

    ProDef: ($) =>
      seq(
        semanticToken("keyword", /[Pp][Rr][Oo]/),
        field("name", semanticToken("function", $["Identifier"]!, ["declaration"])),
        optional(seq(",", $["ParamList"]!)),
        repeat(choice($["Comment"]!, $["Statement"]!)),
        semanticToken("keyword", /[Ee][Nn][Dd]/),
      ),

    FunctionDef: ($) =>
      seq(
        semanticToken("keyword", /[Ff][Uu][Nn][Cc][Tt][Ii][Oo][Nn]/),
        field("name", semanticToken("function", $["Identifier"]!, ["declaration"])),
        optional(seq(",", $["ParamList"]!)),
        repeat(choice($["Comment"]!, $["Statement"]!)),
        semanticToken("keyword", /[Ee][Nn][Dd]/),
      ),

    ParamList: ($) => seq($["ParamItem"]!, repeat(seq(",", $["ParamItem"]!))),

    ParamItem: ($) =>
      seq(
        semanticToken("parameter", $["Identifier"]!, ["declaration"]),
        optional(seq(semanticToken("operator", "="), $["Identifier"]!)),
      ),

    Statement: ($) =>
      choice(
        $["CommonStmt"]!,
        $["ForStmt"]!,
        $["WhileStmt"]!,
        $["IfStmt"]!,
        $["ReturnStmt"]!,
        $["AssignStmt"]!,
        $["ProcCallStmt"]!,
      ),

    CommonStmt: ($) =>
      seq(
        semanticToken("keyword", /[Cc][Oo][Mm][Mm][Oo][Nn]/),
        field("blockName", semanticToken("namespace", $["Identifier"]!, ["declaration"])),
        repeat(seq(",", semanticToken("variable", $["Identifier"]!, ["declaration"]))),
      ),

    ForStmt: ($) =>
      seq(
        semanticToken("keyword", /[Ff][Oo][Rr]/),
        field("variable", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        $["Expr"]!,
        ",",
        $["Expr"]!,
        optional(seq(",", $["Expr"]!)),
        semanticToken("keyword", /[Dd][Oo]/),
        choice(
          seq(
            semanticToken("keyword", /[Bb][Ee][Gg][Ii][Nn]/),
            repeat(choice($["Comment"]!, $["Statement"]!)),
            semanticToken("keyword", choice(/[Ee][Nn][Dd][Ff][Oo][Rr]/, /[Ee][Nn][Dd]/)),
          ),
          $["Statement"]!,
        ),
      ),

    WhileStmt: ($) =>
      seq(
        semanticToken("keyword", /[Ww][Hh][Ii][Ll][Ee]/),
        field("condition", $["Expr"]!),
        semanticToken("keyword", /[Dd][Oo]/),
        choice(
          seq(
            semanticToken("keyword", /[Bb][Ee][Gg][Ii][Nn]/),
            repeat(choice($["Comment"]!, $["Statement"]!)),
            semanticToken("keyword", choice(/[Ee][Nn][Dd][Ww][Hh][Ii][Ll][Ee]/, /[Ee][Nn][Dd]/)),
          ),
          $["Statement"]!,
        ),
      ),

    IfStmt: ($) =>
      choice(
        prec.right(
          1,
          seq(
            semanticToken("keyword", /[Ii][Ff]/),
            field("condition", $["Expr"]!),
            semanticToken("keyword", /[Tt][Hh][Ee][Nn]/),
            $["_IfThenBody"]!,
            semanticToken("keyword", /[Ee][Ll][Ss][Ee]/),
            $["_IfElseBody"]!,
          ),
        ),
        prec.right(
          1,
          seq(
            semanticToken("keyword", /[Ii][Ff]/),
            field("condition", $["Expr"]!),
            semanticToken("keyword", /[Tt][Hh][Ee][Nn]/),
            $["_IfThenBody"]!,
          ),
        ),
      ),

    _IfThenBody: ($) =>
      choice(
        seq(
          semanticToken("keyword", /[Bb][Ee][Gg][Ii][Nn]/),
          repeat(choice($["Comment"]!, $["Statement"]!)),
          semanticToken("keyword", choice(/[Ee][Nn][Dd][Ii][Ff]/, /[Ee][Nn][Dd]/)),
        ),
        $["Statement"]!,
      ),

    _IfElseBody: ($) =>
      choice(
        seq(
          semanticToken("keyword", /[Bb][Ee][Gg][Ii][Nn]/),
          repeat(choice($["Comment"]!, $["Statement"]!)),
          semanticToken("keyword", choice(/[Ee][Nn][Dd][Ee][Ll][Ss][Ee]/, /[Ee][Nn][Dd][Ii][Ff]/, /[Ee][Nn][Dd]/)),
        ),
        $["Statement"]!,
      ),

    ReturnStmt: ($) =>
      seq(semanticToken("keyword", /[Rr][Ee][Tt][Uu][Rr][Nn]/), optional(seq(",", field("value", $["Expr"]!)))),

    AssignStmt: ($) =>
      seq(
        field("target", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        optional(seq("[", $["IndexList"]!, "]")),
        semanticToken("operator", "="),
        field("expr", $["Expr"]!),
      ),

    ProcCallStmt: ($) => seq(field("callee", semanticToken("function", $["Identifier"]!)), ",", $["ArgList"]!),

    ArgList: ($) => seq($["ArgItem"]!, repeat(seq(",", $["ArgItem"]!))),

    ArgItem: ($) =>
      choice(
        seq("/", semanticToken("parameter", $["Identifier"]!)),
        seq(semanticToken("parameter", $["Identifier"]!), semanticToken("operator", "="), $["Expr"]!),
        $["Expr"]!,
      ),

    IndexList: ($) => seq($["IndexItem"]!, repeat(seq(",", $["IndexItem"]!))),

    IndexItem: ($) => choice(semanticToken("operator", "*"), $["Expr"]!),

    Expr: ($) =>
      seq(
        $["RelExpr"]!,
        repeat(seq(semanticToken("operator", choice(/[Aa][Nn][Dd]/, /[Oo][Rr]/, /[Xx][Oo][Rr]/)), $["RelExpr"]!)),
      ),

    RelExpr: ($) =>
      seq(
        $["AddExpr"]!,
        repeat(
          seq(
            semanticToken("operator", choice(/[Ee][Qq]/, /[Nn][Ee]/, /[Ll][Tt]/, /[Ll][Ee]/, /[Gg][Tt]/, /[Gg][Ee]/)),
            $["AddExpr"]!,
          ),
        ),
      ),

    AddExpr: ($) =>
      seq($["MulExpr"]!, repeat(seq(semanticToken("operator", choice("+", "-", "<", ">")), $["MulExpr"]!))),

    MulExpr: ($) =>
      seq(
        $["UnaryExpr"]!,
        repeat(seq(semanticToken("operator", choice("*", "/", "#", "##", /[Mm][Oo][Dd]/)), $["UnaryExpr"]!)),
      ),

    UnaryExpr: ($) =>
      choice(seq(semanticToken("operator", choice("+", "-", "~", /[Nn][Oo][Tt]/)), $["UnaryExpr"]!), $["PowExpr"]!),

    PowExpr: ($) => seq($["Primary"]!, optional(seq(semanticToken("operator", "^"), $["UnaryExpr"]!))),

    Primary: ($) =>
      choice(
        $["ArrayExpr"]!,
        $["CallExpr"]!,
        $["IndexExpr"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        $["Identifier"]!,
        seq("(", $["Expr"]!, ")"),
      ),

    CallExpr: ($) =>
      seq(field("callee", semanticToken("function", $["Identifier"]!)), "(", optional($["ArgList"]!), ")"),

    IndexExpr: ($) => seq(field("target", $["Identifier"]!), "[", $["IndexList"]!, "]"),

    ArrayExpr: ($) => seq("[", optional(seq($["Expr"]!, repeat(seq(",", $["Expr"]!)))), "]"),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),

    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),

    StringLiteral: () => semanticToken("string", choice(/'(?:[^'\r\n]|'')*'/, /"(?:[^"\r\n]|"")*"/)),

    Comment: () => semanticToken("comment", /;[^\r\n]*/),
  },
});
