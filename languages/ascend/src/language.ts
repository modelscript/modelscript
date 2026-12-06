// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";
import { AscendErrorCode } from "./errors.js";
import { ascendIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * **ASCEND** (Carnegie Mellon University, 1980s).
 */
export const ascendLanguage = language({
  name: "ascend",
  fileExtensions: [".a4c", ".a4l", ".asc"],
  maturity: "experimental",
  indexing: ascendIndexing,
  lsp: {
    fileExtensions: [".a4c", ".a4l", ".asc"],
  },
  errorCodes: AscendErrorCode,

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  rules: {
    Program: ($) => repeat(choice($["RequireStmt"]!, $["ModelDef"]!, $["AtomDef"]!)),

    RequireStmt: ($) => seq(semanticToken("keyword", "REQUIRE"), field("path", $["StringLiteral"]!), ";"),

    ModelDef: ($) =>
      seq(
        semanticToken("keyword", "MODEL"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        optional(seq(semanticToken("keyword", "REFINES"), field("base", semanticToken("type", $["Identifier"]!)))),
        ";",
        repeat($["ModelItem"]!),
        optional($["MethodsSection"]!),
        semanticToken("keyword", "END"),
        optional(field("endName", $["Identifier"]!)),
        ";",
      ),

    AtomDef: ($) =>
      seq(
        semanticToken("keyword", "ATOM"),
        field("name", semanticToken("type", $["Identifier"]!, ["declaration"])),
        optional(seq(semanticToken("keyword", "REFINES"), field("base", semanticToken("type", $["Identifier"]!)))),
        optional(seq(semanticToken("keyword", "DEFAULT"), $["Expr"]!)),
        ";",
        repeat($["AtomItem"]!),
        semanticToken("keyword", "END"),
        optional(field("endName", $["Identifier"]!)),
        ";",
      ),

    AtomItem: ($) => choice($["DeclStmt"]!, $["EquationStmt"]!),

    ModelItem: ($) => choice($["DeclStmt"]!, $["AliasStmt"]!, $["ConstantStmt"]!, $["EquationStmt"]!),

    DeclStmt: ($) =>
      seq(
        $["IdentList"]!,
        semanticToken("keyword", choice("IS_A", "WILL_BE")),
        field("type", semanticToken("type", $["Identifier"]!)),
        optional(seq(semanticToken("keyword", "DEFAULT"), $["Expr"]!)),
        ";",
      ),

    ConstantStmt: ($) =>
      seq(
        semanticToken("keyword", "CONSTANT"),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("keyword", "IS_A"),
        field("type", semanticToken("type", $["Identifier"]!)),
        optional(seq(":=", $["Expr"]!)),
        ";",
      ),

    AliasStmt: ($) =>
      seq(
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("keyword", "ALIASES"),
        field("target", $["QualifiedIdent"]!),
        ";",
      ),

    EquationStmt: ($) =>
      choice(
        seq(
          field("label", semanticToken("property", $["Identifier"]!)),
          ":",
          field("lhs", $["Expr"]!),
          semanticToken("operator", choice("=", "<=", ">=")),
          field("rhs", $["Expr"]!),
          ";",
        ),
        seq(
          field("lhs", $["Expr"]!),
          semanticToken("operator", choice("=", "<=", ">=")),
          field("rhs", $["Expr"]!),
          ";",
        ),
      ),

    MethodsSection: ($) => seq(semanticToken("keyword", "METHODS"), repeat($["MethodDef"]!)),

    MethodDef: ($) =>
      seq(
        semanticToken("keyword", "METHOD"),
        field("name", semanticToken("method", $["Identifier"]!, ["declaration"])),
        ";",
        repeat($["MethodStmt"]!),
        semanticToken("keyword", "END"),
        optional(field("endName", $["Identifier"]!)),
        ";",
      ),

    MethodStmt: ($) => choice($["FixStmt"]!, $["FreeStmt"]!, $["SolveStmt"]!, $["RunStmt"]!, $["AssignStmt"]!),

    FixStmt: ($) => seq(semanticToken("keyword", "FIX"), $["QualifiedIdentList"]!, ";"),

    FreeStmt: ($) => seq(semanticToken("keyword", "FREE"), $["QualifiedIdentList"]!, ";"),

    SolveStmt: ($) => seq(semanticToken("keyword", "SOLVE"), optional($["QualifiedIdent"]!), ";"),

    RunStmt: ($) => seq(semanticToken("keyword", "RUN"), $["QualifiedIdent"]!, ";"),

    AssignStmt: ($) =>
      seq(field("target", $["QualifiedIdent"]!), semanticToken("operator", ":="), field("value", $["Expr"]!), ";"),

    IdentList: ($) => seq($["IdentItem"]!, repeat(seq(",", $["IdentItem"]!))),

    IdentItem: ($) =>
      choice(
        seq(semanticToken("variable", $["Identifier"]!, ["declaration"]), $["Subscript"]!),
        semanticToken("variable", $["Identifier"]!, ["declaration"]),
      ),

    QualifiedIdentList: ($) => seq($["QualifiedIdent"]!, repeat(seq(",", $["QualifiedIdent"]!))),

    QualifiedIdent: ($) =>
      choice($["Identifier"]!, seq($["Identifier"]!, repeat1(choice(seq(".", $["Identifier"]!), $["Subscript"]!)))),

    Subscript: ($) => seq("[", $["Expr"]!, repeat(seq(",", $["Expr"]!)), "]"),

    Expr: ($) => seq($["Term"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["Term"]!))),

    Term: ($) => seq($["Power"]!, repeat(seq(semanticToken("operator", choice("*", "/")), $["Power"]!))),

    Power: ($) => seq($["Unary"]!, optional(seq(semanticToken("operator", choice("^", "**")), $["Power"]!))),

    Unary: ($) => choice(seq(semanticToken("operator", choice("+", "-")), $["Unary"]!), $["Primary"]!),

    Primary: ($) =>
      choice(
        $["CallExpr"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        $["BooleanLiteral"]!,
        $["QualifiedIdent"]!,
        seq("(", $["Expr"]!, ")"),
      ),

    CallExpr: ($) =>
      seq(
        field("callee", semanticToken("function", $["Identifier"]!)),
        "(",
        optional(seq($["Expr"]!, repeat(seq(",", $["Expr"]!)))),
        ")",
      ),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /(?:\d+(?:\.\d+)?|\.\d+)(?:[eEdD][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /'[^'\r\n]*'|"[^"\r\n]*"/),
    BooleanLiteral: () => semanticToken("keyword", choice("TRUE", "FALSE")),
    Comment: () => semanticToken("comment", /\(\*([^*]|\*+[^*)])*\*+\)/),
  },
});
