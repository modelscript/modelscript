// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { AdaErrorCode } from "./errors.js";
import { adaIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for Ada 83 / Ada 95
 * (MIL-STD-1815A / ISO/IEC 8652:1995, U.S. Department of Defense).
 */
export const adaLanguage = language({
  name: "ada",
  fileExtensions: [".adb", ".ads", ".ada"],
  maturity: "experimental",
  indexing: adaIndexing,
  lsp: {
    fileExtensions: [".adb", ".ads", ".ada"],
  },
  errorCodes: AdaErrorCode,

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["WithClause"]!,
          $["UseClause"]!,
          $["PackageDecl"]!,
          $["SubprogramDecl"]!,
          $["TaskDecl"]!,
          $["ProtectedDecl"]!,
          $["TypeDecl"]!,
          $["SubtypeDecl"]!,
          $["ObjectDecl"]!,
          $["AssignmentStmt"]!,
          $["IfStmt"]!,
          $["LoopStmt"]!,
          $["ReturnStmt"]!,
          $["NullStmt"]!,
        ),
      ),

    WithClause: ($) => seq(semanticToken("keyword", "with"), $["UnitNameList"]!, ";"),

    UseClause: ($) =>
      seq(semanticToken("keyword", "use"), optional(semanticToken("keyword", "type")), $["UnitNameList"]!, ";"),

    UnitNameList: ($) => seq($["QualifiedName"]!, repeat(seq(",", $["QualifiedName"]!))),

    PackageDecl: ($) =>
      seq(
        semanticToken("keyword", "package"),
        optional(semanticToken("keyword", "body")),
        field("name", semanticToken("namespace", $["QualifiedName"]!, ["declaration"])),
        semanticToken("keyword", "is"),
        repeat($["DeclItem"]!),
        optional(seq(semanticToken("keyword", "begin"), repeat($["Statement"]!))),
        semanticToken("keyword", "end"),
        optional($["QualifiedName"]!),
        ";",
      ),

    DeclItem: ($) =>
      choice(
        $["UseClause"]!,
        $["TypeDecl"]!,
        $["SubtypeDecl"]!,
        $["ObjectDecl"]!,
        $["SubprogramDecl"]!,
        $["TaskDecl"]!,
        $["ProtectedDecl"]!,
        semanticToken("keyword", "private"),
      ),

    SubprogramDecl: ($) =>
      seq(
        semanticToken("keyword", choice("procedure", "function")),
        field("name", semanticToken("function", $["Identifier"]!, ["declaration"])),
        optional($["ParamList"]!),
        optional(seq(semanticToken("keyword", "return"), $["TypeRef"]!)),
        choice(
          ";",
          seq(
            semanticToken("keyword", "is"),
            repeat($["DeclItem"]!),
            semanticToken("keyword", "begin"),
            repeat($["Statement"]!),
            semanticToken("keyword", "end"),
            optional($["Identifier"]!),
            ";",
          ),
        ),
      ),

    ParamList: ($) => seq("(", $["ParamDecl"]!, repeat(seq(";", $["ParamDecl"]!)), ")"),

    ParamDecl: ($) =>
      seq(
        field("name", $["IdentList"]!),
        ":",
        optional($["ParamMode"]!),
        field("type", $["TypeRef"]!),
        optional(seq(":=", $["Expr"]!)),
      ),

    ParamMode: () => semanticToken("keyword", choice(seq("in", optional("out")), "out")),

    TaskDecl: ($) =>
      seq(
        semanticToken("keyword", "task"),
        optional(semanticToken("keyword", choice("type", "body"))),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        choice(
          ";",
          seq(
            semanticToken("keyword", "is"),
            repeat($["DeclItem"]!),
            optional(seq(semanticToken("keyword", "begin"), repeat($["Statement"]!))),
            semanticToken("keyword", "end"),
            optional($["Identifier"]!),
            ";",
          ),
        ),
      ),

    ProtectedDecl: ($) =>
      seq(
        semanticToken("keyword", "protected"),
        optional(semanticToken("keyword", choice("type", "body"))),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        choice(
          ";",
          seq(
            semanticToken("keyword", "is"),
            repeat($["DeclItem"]!),
            semanticToken("keyword", "end"),
            optional($["Identifier"]!),
            ";",
          ),
        ),
      ),

    TypeDecl: ($) =>
      seq(
        semanticToken("keyword", "type"),
        field("name", semanticToken("type", $["Identifier"]!, ["declaration"])),
        semanticToken("keyword", "is"),
        $["TypeSpec"]!,
        ";",
      ),

    SubtypeDecl: ($) =>
      seq(
        semanticToken("keyword", "subtype"),
        field("name", semanticToken("type", $["Identifier"]!, ["declaration"])),
        semanticToken("keyword", "is"),
        $["TypeRef"]!,
        optional($["RangeConstraint"]!),
        ";",
      ),

    TypeSpec: ($) =>
      choice($["DigitsSpec"]!, $["DeltaSpec"]!, $["RangeConstraint"]!, $["EnumTypeSpec"]!, $["TypeRef"]!),

    DigitsSpec: ($) => seq(semanticToken("keyword", "digits"), $["NumberLiteral"]!, optional($["RangeConstraint"]!)),

    DeltaSpec: ($) => seq(semanticToken("keyword", "delta"), $["NumberLiteral"]!, optional($["RangeConstraint"]!)),

    RangeConstraint: ($) => seq(semanticToken("keyword", "range"), $["AddExpr"]!, "..", $["AddExpr"]!),

    EnumTypeSpec: ($) => seq("(", $["Identifier"]!, repeat(seq(",", $["Identifier"]!)), ")"),

    ObjectDecl: ($) =>
      seq(
        field("name", $["IdentList"]!),
        ":",
        optional(semanticToken("keyword", "constant")),
        field("type", $["TypeRef"]!),
        optional($["RangeConstraint"]!),
        optional(seq(":=", $["Expr"]!)),
        ";",
      ),

    IdentList: ($) =>
      seq(
        semanticToken("variable", $["Identifier"]!, ["declaration"]),
        repeat(seq(",", semanticToken("variable", $["Identifier"]!, ["declaration"]))),
      ),

    TypeRef: ($) => semanticToken("type", $["QualifiedName"]!),

    Statement: ($) =>
      choice($["AssignmentStmt"]!, $["CallStmt"]!, $["IfStmt"]!, $["LoopStmt"]!, $["ReturnStmt"]!, $["NullStmt"]!),

    AssignmentStmt: ($) =>
      seq(
        field("target", semanticToken("variable", $["QualifiedName"]!)),
        semanticToken("operator", ":="),
        field("expr", $["Expr"]!),
        ";",
      ),

    CallStmt: ($) =>
      seq(
        field("callee", semanticToken("function", $["QualifiedName"]!)),
        optional(seq("(", optional(seq($["Expr"]!, repeat(seq(",", $["Expr"]!)))), ")")),
        ";",
      ),

    ReturnStmt: ($) => seq(semanticToken("keyword", "return"), optional($["Expr"]!), ";"),

    NullStmt: () => seq(semanticToken("keyword", "null"), ";"),

    IfStmt: ($) =>
      seq(
        semanticToken("keyword", "if"),
        $["Expr"]!,
        semanticToken("keyword", "then"),
        repeat($["Statement"]!),
        repeat(
          seq(semanticToken("keyword", "elsif"), $["Expr"]!, semanticToken("keyword", "then"), repeat($["Statement"]!)),
        ),
        optional(seq(semanticToken("keyword", "else"), repeat($["Statement"]!))),
        semanticToken("keyword", "end"),
        semanticToken("keyword", "if"),
        ";",
      ),

    LoopStmt: ($) =>
      seq(
        optional(
          choice(
            seq(
              semanticToken("keyword", "for"),
              $["Identifier"]!,
              semanticToken("keyword", "in"),
              optional(semanticToken("keyword", "reverse")),
              $["AddExpr"]!,
              optional(seq("..", $["AddExpr"]!)),
            ),
            seq(semanticToken("keyword", "while"), $["Expr"]!),
          ),
        ),
        semanticToken("keyword", "loop"),
        repeat($["Statement"]!),
        semanticToken("keyword", "end"),
        semanticToken("keyword", "loop"),
        ";",
      ),

    Expr: ($) => seq($["RelExpr"]!, repeat(seq(semanticToken("keyword", choice("and", "or", "xor")), $["RelExpr"]!))),

    RelExpr: ($) =>
      seq(
        $["AddExpr"]!,
        optional(seq(semanticToken("operator", choice("=", "/=", "<", "<=", ">", ">=")), $["AddExpr"]!)),
      ),

    AddExpr: ($) =>
      seq(
        optional(semanticToken("operator", choice("+", "-"))),
        $["MulExpr"]!,
        repeat(seq(semanticToken("operator", choice("+", "-", "&")), $["MulExpr"]!)),
      ),

    MulExpr: ($) =>
      seq($["Factor"]!, repeat(seq(semanticToken("operator", choice("*", "/", "mod", "rem")), $["Factor"]!))),

    Factor: ($) =>
      choice(
        seq(semanticToken("operator", choice("not", "abs")), $["Primary"]!),
        seq($["Primary"]!, optional(seq(semanticToken("operator", "**"), $["Primary"]!))),
      ),

    Primary: ($) =>
      choice(
        $["NameOrCall"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        $["CharLiteral"]!,
        $["BoolLiteral"]!,
        seq("(", $["Expr"]!, ")"),
      ),

    NameOrCall: ($) =>
      seq(
        $["QualifiedName"]!,
        optional(seq("(", optional(seq($["Expr"]!, repeat(seq(",", $["Expr"]!)))), ")")),
        optional($["AttributeSuffix"]!),
      ),

    QualifiedName: ($) => seq($["Identifier"]!, repeat(seq(".", $["Identifier"]!))),

    AttributeSuffix: () => semanticToken("property", /'[A-Za-z][A-Za-z0-9_]*/),
    Identifier: () => semanticToken("variable", /[A-Za-z][A-Za-z0-9_]*/),
    NumberLiteral: () =>
      semanticToken(
        "number",
        /[0-9][0-9_]*(?:#[0-9a-fA-F_]+(?:\.[0-9a-fA-F_]+)?#|(?:\.[0-9][0-9_]*)?)(?:[eE][+-]?[0-9][0-9_]*)?/,
      ),
    StringLiteral: () => semanticToken("string", /"(?:""|[^"\r\n])*"/),
    CharLiteral: () => semanticToken("string", /'[^'\r\n]'/),
    BoolLiteral: () => semanticToken("keyword", choice("true", "false")),
    Comment: () => semanticToken("comment", /--[^\r\n]*/),
  },
});
