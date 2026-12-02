// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInAcslLibrarySync } from "./catalog/library-package-adapter.js";
import { AcslErrorCode } from "./errors.js";
import { acslIndexing } from "./indexing.js";

/**
 * DSL language specification for ACSL (Advanced Continuous Simulation Language, 1975)
 * targeting `.csl` and `.acsl` files.
 */
export const acslLanguage = language({
  name: "acsl",
  fileExtensions: [".csl", ".acsl"],
  maturity: "beta",
  indexing: acslIndexing,
  lsp: {
    fileExtensions: [".csl", ".acsl"],
  },
  errorCodes: AcslErrorCode,

  conflicts: ($) => [[$["_OptionalBlockName"]!, $["Identifier"]!]],

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      seq(
        optional(seq(semanticToken("keyword", "PROGRAM"), field("name", $["_OptionalBlockName"]!))),
        repeat($["TopLevelItem"]!),
        optional(semanticToken("keyword", "END")),
      ),

    _OptionalBlockName: ($) => optional(semanticToken("class", $["Identifier"]!, ["declaration"])),

    TopLevelItem: ($) =>
      choice(
        $["InitialSection"]!,
        $["DynamicSection"]!,
        $["DerivativeSection"]!,
        $["DiscreteSection"]!,
        $["TerminalSection"]!,
        $["MacroSection"]!,
        $["Statement"]!,
        $["Comment"]!,
      ),

    InitialSection: ($) =>
      seq(
        semanticToken("keyword", "INITIAL"),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    DynamicSection: ($) =>
      seq(
        semanticToken("keyword", "DYNAMIC"),
        repeat(choice($["DerivativeSection"]!, $["DiscreteSection"]!, $["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    DerivativeSection: ($) =>
      seq(
        semanticToken("keyword", "DERIVATIVE"),
        field("name", $["_OptionalBlockName"]!),
        repeat(choice($["ProceduralBlock"]!, $["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    DiscreteSection: ($) =>
      seq(
        semanticToken("keyword", "DISCRETE"),
        field("name", $["_OptionalBlockName"]!),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    TerminalSection: ($) =>
      seq(
        semanticToken("keyword", "TERMINAL"),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    MacroSection: ($) =>
      seq(
        semanticToken("keyword", "MACRO"),
        field("name", semanticToken("macro", $["Identifier"]!, ["declaration"])),
        optional(seq("(", optional($["IdentList"]!), ")")),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "MACRO"),
        semanticToken("keyword", "END"),
      ),

    ProceduralBlock: ($) =>
      seq(
        semanticToken("keyword", "PROCEDURAL"),
        optional(
          seq(
            "(",
            optional($["IdentList"]!),
            optional(seq(semanticToken("operator", "="), optional($["IdentList"]!))),
            ")",
          ),
        ),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    Statement: ($) =>
      choice(
        $["ConstantDecl"]!,
        $["IntegerDecl"]!,
        $["LogicalDecl"]!,
        $["ArrayDecl"]!,
        $["TableDecl"]!,
        $["CintervalStmt"]!,
        $["MaxtervalStmt"]!,
        $["AlgorithmStmt"]!,
        $["DerivtStmt"]!,
        $["IntervalStmt"]!,
        $["TermtStmt"]!,
        $["ScheduleStmt"]!,
        $["AssignmentStmt"]!,
      ),

    ConstantDecl: ($) => seq(semanticToken("keyword", "CONSTANT"), $["DeclItem"]!, repeat(seq(",", $["DeclItem"]!))),
    IntegerDecl: ($) => seq(semanticToken("type", "INTEGER"), $["DeclItem"]!, repeat(seq(",", $["DeclItem"]!))),
    LogicalDecl: ($) => seq(semanticToken("type", "LOGICAL"), $["DeclItem"]!, repeat(seq(",", $["DeclItem"]!))),

    ArrayDecl: ($) =>
      seq(
        semanticToken("keyword", "ARRAY"),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        "(",
        $["NumberLiteral"]!,
        repeat(seq(",", $["NumberLiteral"]!)),
        ")",
        optional(seq(semanticToken("operator", "="), $["NumberLiteral"]!, repeat(seq(",", $["NumberLiteral"]!)))),
      ),

    TableDecl: ($) =>
      seq(
        semanticToken("keyword", "TABLE"),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        ",",
        $["NumberLiteral"]!,
        ",",
        $["NumberLiteral"]!,
        semanticToken("operator", "/"),
        $["NumberLiteral"]!,
        repeat(seq(",", $["NumberLiteral"]!)),
        semanticToken("operator", "/"),
      ),

    DeclItem: ($) =>
      seq(
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        optional(seq(semanticToken("operator", "="), field("value", $["Expression"]!))),
      ),

    CintervalStmt: ($) =>
      seq(
        semanticToken("keyword", "CINTERVAL"),
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", $["Expression"]!),
      ),
    MaxtervalStmt: ($) =>
      seq(
        semanticToken("keyword", "MAXTERVAL"),
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", $["Expression"]!),
      ),
    AlgorithmStmt: ($) =>
      seq(
        semanticToken("keyword", "ALGORITHM"),
        optional(
          seq(
            field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
            semanticToken("operator", "="),
          ),
        ),
        field("code", $["NumberLiteral"]!),
      ),
    DerivtStmt: ($) =>
      seq(
        semanticToken("keyword", "DERIVT"),
        optional(semanticToken("operator", "=")),
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
      ),
    IntervalStmt: ($) =>
      seq(
        semanticToken("keyword", "INTERVAL"),
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", $["Expression"]!),
      ),

    TermtStmt: ($) =>
      seq(
        semanticToken("keyword", "TERMT"),
        "(",
        field("condition", $["Expression"]!),
        optional(seq(",", field("message", $["StringLiteral"]!))),
        ")",
      ),

    ScheduleStmt: ($) =>
      seq(
        semanticToken("keyword", "SCHEDULE"),
        field("target", $["Identifier"]!),
        field("trigger", semanticToken("operator", choice(".AT.", ".XZ.", ".XP.", ".XN."))),
        field("expr", $["Expression"]!),
      ),

    AssignmentStmt: ($) =>
      seq(field("target", $["Identifier"]!), semanticToken("operator", "="), field("value", $["Expression"]!)),

    IdentList: ($) =>
      seq(
        semanticToken("parameter", $["Identifier"]!, ["declaration"]),
        repeat(seq(",", semanticToken("parameter", $["Identifier"]!, ["declaration"]))),
      ),

    Expression: ($) =>
      choice(
        $["BinaryExpr"]!,
        $["UnaryExpr"]!,
        $["CallExpr"]!,
        $["ParenExpr"]!,
        $["NumberLiteral"]!,
        $["BooleanLiteral"]!,
        $["StringLiteral"]!,
        $["Identifier"]!,
      ),

    BinaryExpr: ($) =>
      choice(
        prec.left(1, seq($["Expression"]!, semanticToken("operator", ".OR."), $["Expression"]!)),
        prec.left(2, seq($["Expression"]!, semanticToken("operator", ".AND."), $["Expression"]!)),
        prec.left(
          3,
          seq(
            $["Expression"]!,
            semanticToken(
              "operator",
              choice(".EQ.", ".NE.", ".LT.", ".LE.", ".GT.", ".GE.", "==", "/=", "<", "<=", ">", ">="),
            ),
            $["Expression"]!,
          ),
        ),
        prec.left(4, seq($["Expression"]!, semanticToken("operator", choice("+", "-")), $["Expression"]!)),
        prec.left(5, seq($["Expression"]!, semanticToken("operator", choice("*", "/")), $["Expression"]!)),
        prec.right(6, seq($["Expression"]!, semanticToken("operator", "**"), $["Expression"]!)),
      ),

    UnaryExpr: ($) => prec.right(7, seq(semanticToken("operator", choice("-", "+", ".NOT.")), $["Expression"]!)),

    CallExpr: ($) =>
      seq(
        field("callee", choice(semanticToken("function", "INTEG"), semanticToken("function", $["Identifier"]!))),
        "(",
        optional(seq($["Expression"]!, repeat(seq(",", $["Expression"]!)))),
        ")",
      ),

    ParenExpr: ($) => seq("(", $["Expression"]!, ")"),

    BooleanLiteral: () => semanticToken("keyword", choice(".TRUE.", ".FALSE.")),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    Comment: () => semanticToken("comment", /![^\r\n]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInAcslLibrarySync();
