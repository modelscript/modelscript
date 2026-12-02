// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInLustreLibrarySync } from "./catalog/library-package-adapter.js";
import { LustreErrorCode } from "./errors.js";
import { lustreIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` language specification for Lustre (.lus, .ec)
 * compiled to WebAssembly GLR parser (`dist/parser.wasm`).
 */
export const lustreLanguage = language({
  name: "lustre",
  fileExtensions: [".lus", ".ec"],
  maturity: "beta",
  indexing: lustreIndexing,
  lsp: {
    fileExtensions: [".lus", ".ec"],
  },
  errorCodes: LustreErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) => repeat(choice($["ConstSection"]!, $["TypeSection"]!, $["NodeDecl"]!, $["Comment"]!)),

    ConstSection: ($) => seq(semanticToken("keyword", "const"), repeat($["ConstDecl"]!)),

    ConstDecl: ($) =>
      seq(
        semanticToken("variable", field("name", $["Identifier"]!), ["declaration", "readonly"]),
        optional(seq(":", field("type", $["TypeExpr"]!))),
        optional(seq(semanticToken("operator", "="), field("value", $["Expr"]!))),
        ";",
      ),

    TypeSection: ($) => seq(semanticToken("keyword", "type"), repeat($["TypeDecl"]!)),

    TypeDecl: ($) =>
      seq(
        semanticToken("type", field("name", $["Identifier"]!), ["declaration"]),
        optional(seq(semanticToken("operator", "="), field("alias", $["TypeExpr"]!))),
        ";",
      ),

    NodeDecl: ($) =>
      seq(
        field("kind", semanticToken("keyword", choice("node", "function"))),
        semanticToken("function", field("name", $["Identifier"]!), ["declaration"]),
        "(",
        optional($["VarDeclList"]!),
        ")",
        semanticToken("keyword", "returns"),
        "(",
        optional($["VarDeclList"]!),
        ")",
        optional(";"),
        optional($["VarSection"]!),
        semanticToken("keyword", "let"),
        repeat(choice($["Equation"]!, $["AssertStmt"]!, $["Comment"]!)),
        semanticToken("keyword", "tel"),
        optional(choice(";", ".")),
      ),

    VarSection: ($) => seq(semanticToken("keyword", "var"), repeat(seq($["VarDecl"]!, ";"))),

    VarDeclList: ($) => seq($["VarDecl"]!, repeat(seq(";", $["VarDecl"]!)), optional(";")),

    VarDecl: ($) =>
      seq(
        semanticToken("variable", field("name", $["Identifier"]!), ["declaration"]),
        repeat(seq(",", semanticToken("variable", $["Identifier"]!, ["declaration"]))),
        ":",
        field("type", $["TypeExpr"]!),
        optional($["ClockExpr"]!),
      ),

    ClockExpr: ($) =>
      seq(
        semanticToken("keyword", "when"),
        optional(semanticToken("keyword", "not")),
        field("clock", $["Identifier"]!),
      ),

    TypeExpr: ($) =>
      seq(
        choice(semanticToken("type", choice("bool", "int", "real")), semanticToken("type", $["Identifier"]!)),
        optional(seq(semanticToken("operator", "^"), $["IntLiteral"]!)),
      ),

    AssertStmt: ($) => seq(semanticToken("keyword", "assert"), field("condition", $["Expr"]!), ";"),

    Equation: ($) => seq(field("lhs", $["Lhs"]!), semanticToken("operator", "="), field("rhs", $["Expr"]!), ";"),

    Lhs: ($) =>
      choice(
        seq($["Identifier"]!, repeat(seq(",", $["Identifier"]!))),
        seq("(", $["Identifier"]!, repeat(seq(",", $["Identifier"]!)), ")"),
      ),

    Expr: ($) =>
      choice(
        $["IfExpr"]!,
        $["MergeExpr"]!,
        seq($["SimpleExpr"]!, optional(seq(semanticToken("operator", "->"), $["Expr"]!))),
      ),

    IfExpr: ($) =>
      seq(
        semanticToken("keyword", "if"),
        field("cond", $["Expr"]!),
        semanticToken("keyword", "then"),
        field("thenBranch", $["Expr"]!),
        semanticToken("keyword", "else"),
        field("elseBranch", $["Expr"]!),
      ),

    MergeExpr: ($) =>
      seq(
        semanticToken("keyword", "merge"),
        field("clock", $["Identifier"]!),
        "(",
        $["Expr"]!,
        ")",
        "(",
        $["Expr"]!,
        ")",
      ),

    SimpleExpr: ($) => seq($["UnaryExpr"]!, repeat(seq($["BinaryOp"]!, $["UnaryExpr"]!))),

    UnaryExpr: ($) =>
      choice(
        seq(
          choice(semanticToken("keyword", choice("pre", "current", "not")), semanticToken("operator", "-")),
          $["UnaryExpr"]!,
        ),
        $["PrimaryExpr"]!,
      ),

    PrimaryExpr: ($) =>
      choice(
        semanticToken("keyword", choice("true", "false")),
        $["RealLiteral"]!,
        $["IntLiteral"]!,
        $["CallExpr"]!,
        $["Identifier"]!,
        seq("(", $["Expr"]!, repeat(seq(",", $["Expr"]!)), ")"),
      ),

    CallExpr: ($) =>
      seq(
        field(
          "callee",
          choice(semanticToken("function", $["Identifier"]!), semanticToken("type", choice("int", "real"))),
        ),
        "(",
        optional(seq($["Expr"]!, repeat(seq(",", $["Expr"]!)))),
        ")",
      ),

    BinaryOp: () =>
      choice(
        semanticToken("operator", choice("=>", "=", "<>", "<=", ">=", "<", ">", "+", "-", "*", "/")),
        semanticToken("keyword", choice("or", "xor", "and", "when", "div", "mod")),
      ),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    RealLiteral: () => semanticToken("number", /\d+\.\d+(?:[eE][+-]?\d+)?/),
    IntLiteral: () => semanticToken("number", /\d+/),
    Comment: () => semanticToken("comment", /(?:--[^\n]*|\/\*([^*]|\*+[^*/])*\*+\/|\(\*([^*]|\*+[^*)])*\*+\))/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInLustreLibrarySync();
