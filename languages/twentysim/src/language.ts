// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { TwentySimErrorCode } from "./errors.js";
import { twentySimIndexing } from "./indexing.js";

/**
 * DSL language specification for 20-sim SIDOPS / SIDOPS+ and `.emx` models.
 */
export const twentySimLanguage = language({
  name: "twentysim",
  fileExtensions: [".emx", ".emxz", ".sid"],
  maturity: "beta",
  indexing: twentySimIndexing,
  lsp: {
    fileExtensions: [".emx", ".emxz", ".sid"],
  },
  errorCodes: TwentySimErrorCode,

  extras: ($) => [/[ \t\r\n]+/, semanticToken("comment", $["Comment"]!)],

  rules: {
    Model: ($) =>
      seq(
        optional(
          seq(
            semanticToken("keyword", choice("model", "submodel")),
            field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
            optional(";"),
          ),
        ),
        repeat($["Section"]!),
        optional(
          seq(semanticToken("keyword", "end"), optional(semanticToken("class", $["Identifier"]!)), optional(";")),
        ),
      ),

    Section: ($) =>
      choice(
        $["ParametersSection"]!,
        $["ConstantsSection"]!,
        $["VariablesSection"]!,
        $["PortsSection"]!,
        $["SubmodelsSection"]!,
        $["ConnectionsSection"]!,
        $["InitialEquationsSection"]!,
        $["EquationsSection"]!,
        $["CodeSection"]!,
      ),

    ParametersSection: ($) => seq(semanticToken("keyword", "parameters"), repeat($["ParamDecl"]!)),
    ConstantsSection: ($) => seq(semanticToken("keyword", "constants"), repeat($["ParamDecl"]!)),
    VariablesSection: ($) => seq(semanticToken("keyword", "variables"), repeat($["VarDecl"]!)),
    PortsSection: ($) => seq(semanticToken("keyword", choice("ports", "interface")), repeat($["PortDecl"]!)),
    SubmodelsSection: ($) => seq(semanticToken("keyword", "submodels"), repeat($["SubmodelDecl"]!)),
    ConnectionsSection: ($) => seq(semanticToken("keyword", "connections"), repeat($["ConnectionStmt"]!)),
    InitialEquationsSection: ($) => seq(semanticToken("keyword", "initialequations"), repeat($["EquationStmt"]!)),
    EquationsSection: ($) => seq(semanticToken("keyword", "equations"), repeat($["EquationStmt"]!)),
    CodeSection: ($) => seq(semanticToken("keyword", "code"), repeat($["EquationStmt"]!)),

    TypeSpec: () => semanticToken("type", choice("real", "integer", "boolean", "string")),
    VarQualifier: () => semanticToken("keyword", choice("global", "hidden", "interesting")),

    ParamDecl: ($) =>
      seq(
        optional($["TypeSpec"]!),
        field("name", semanticToken("parameter", $["Identifier"]!, ["declaration"])),
        optional(seq(semanticToken("operator", choice("=", ":=")), $["Expr"]!)),
        optional($["UnitAnnotation"]!),
        ";",
      ),

    VarDecl: ($) =>
      seq(
        optional($["TypeSpec"]!),
        optional($["VarQualifier"]!),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        optional(seq(semanticToken("operator", choice("=", ":=")), $["Expr"]!)),
        optional($["UnitAnnotation"]!),
        ";",
      ),

    PortDecl: ($) =>
      seq(
        semanticToken("type", choice("power", "bond", "port", "signal", seq("real", choice("in", "out")))),
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        optional($["UnitAnnotation"]!),
        ";",
      ),

    SubmodelDecl: ($) =>
      seq(
        field("type", semanticToken("type", $["Identifier"]!)),
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        optional(seq("(", optional($["ArgList"]!), ")")),
        ";",
      ),

    ConnectionStmt: ($) =>
      seq($["QualifiedRef"]!, semanticToken("operator", choice("=>", "->")), $["QualifiedRef"]!, ";"),

    QualifiedRef: ($) => seq($["Identifier"]!, optional(seq(".", semanticToken("property", $["Identifier"]!)))),

    EquationStmt: ($) => seq($["Expr"]!, semanticToken("operator", choice("=", ":=")), $["Expr"]!, ";"),

    UnitAnnotation: ($) =>
      seq(
        "{",
        repeat(
          choice(
            semanticToken("type", $["Identifier"]!),
            $["Number"]!,
            semanticToken("operator", choice("/", "*", "-", "^")),
          ),
        ),
        "}",
      ),

    ArgList: ($) => seq($["Arg"]!, repeat(seq(",", $["Arg"]!))),
    Arg: ($) =>
      choice(seq(semanticToken("parameter", $["Identifier"]!), semanticToken("operator", "="), $["Expr"]!), $["Expr"]!),

    Expr: ($) =>
      choice(
        $["IfExpr"]!,
        $["BinaryExpr"]!,
        $["UnaryExpr"]!,
        $["CallExpr"]!,
        $["MemberExpr"]!,
        $["ParenExpr"]!,
        $["Number"]!,
        $["StringLiteral"]!,
        $["Identifier"]!,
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

    BinaryExpr: ($) =>
      choice(
        prec.left(2, seq($["Expr"]!, semanticToken("operator", "or"), $["Expr"]!)),
        prec.left(3, seq($["Expr"]!, semanticToken("operator", "and"), $["Expr"]!)),
        prec.left(4, seq($["Expr"]!, semanticToken("operator", choice("==", "<>", "<", "<=", ">", ">=")), $["Expr"]!)),
        prec.left(5, seq($["Expr"]!, semanticToken("operator", choice("+", "-")), $["Expr"]!)),
        prec.left(6, seq($["Expr"]!, semanticToken("operator", choice("*", "/")), $["Expr"]!)),
        prec.right(7, seq($["Expr"]!, semanticToken("operator", "^"), $["Expr"]!)),
      ),

    UnaryExpr: ($) => prec(8, seq(semanticToken("operator", choice("+", "-", "not")), $["Expr"]!)),

    CallExpr: ($) => prec(9, seq(semanticToken("function", $["Identifier"]!), "(", optional($["ArgList"]!), ")")),
    MemberExpr: ($) => prec(9, seq($["Identifier"]!, ".", semanticToken("property", $["Identifier"]!))),
    ParenExpr: ($) => seq("(", $["Expr"]!, ")"),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    Number: () => semanticToken("number", /[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    Comment: () => semanticToken("comment", /\/\/[^\n]*|\/\*([^*]|\*+[^*/])*\*+\//),
  },
});
