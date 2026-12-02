// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInEslLibrarySync } from "./catalog/library-package-adapter.js";
import { EslErrorCode } from "./errors.js";
import { eslIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` specification for ESA ESL (European Space Agency
 * Simulation Language, 1980s) — `.esl`.
 *
 * Compiles to a native WebAssembly GLR parser (`dist/parser.wasm`) and JS/TS bindings
 * (`src-gen/bindings.{js,d.ts}`) via `scripts/build/build-language-parser.js`.
 */
export const eslLanguage = language({
  name: "esl",
  fileExtensions: [".esl"],
  maturity: "beta",
  indexing: eslIndexing,
  lsp: {
    fileExtensions: [".esl"],
  },
  errorCodes: EslErrorCode,

  conflicts: ($) => [[$["StudyBlock"]!, $["Identifier"]!], [$["BlockEnd"]!], [$["BlockEnd"]!, $["Identifier"]!]],

  extras: () => [/\s+/],

  rules: {
    Program: ($) => repeat(choice($["TopBlock"]!, $["Comment"]!)),

    TopBlock: ($) =>
      choice($["StudyBlock"]!, $["ModelBlock"]!, $["SubmodelBlock"]!, $["SegmentBlock"]!, $["PackageBlock"]!),

    StudyBlock: ($) =>
      seq(
        semanticToken("keyword", "STUDY"),
        optional(field("name", semanticToken("namespace", $["Identifier"]!, ["declaration"]))),
        optional(";"),
        repeat(choice($["TopBlock"]!, $["Declaration"]!, $["Section"]!, $["Statement"]!, $["Comment"]!)),
        $["BlockEnd"]!,
      ),

    ModelBlock: ($) =>
      seq(
        semanticToken("keyword", "MODEL"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        optional($["ParamList"]!),
        optional(";"),
        repeat(choice($["SubmodelBlock"]!, $["Declaration"]!, $["Section"]!, $["Statement"]!, $["Comment"]!)),
        $["BlockEnd"]!,
      ),

    SubmodelBlock: ($) =>
      seq(
        semanticToken("keyword", "SUBMODEL"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        optional($["ParamList"]!),
        optional(";"),
        repeat(choice($["Declaration"]!, $["Section"]!, $["Statement"]!, $["Comment"]!)),
        $["BlockEnd"]!,
      ),

    SegmentBlock: ($) =>
      seq(
        semanticToken("keyword", "SEGMENT"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        optional($["ParamList"]!),
        optional(";"),
        repeat(choice($["Declaration"]!, $["Section"]!, $["Statement"]!, $["Comment"]!)),
        $["BlockEnd"]!,
      ),

    PackageBlock: ($) =>
      seq(
        semanticToken("keyword", "PACKAGE"),
        field("name", semanticToken("namespace", $["Identifier"]!, ["declaration"])),
        optional(";"),
        repeat(choice($["SubmodelBlock"]!, $["Declaration"]!, $["Comment"]!)),
        $["BlockEnd"]!,
      ),

    BlockEnd: ($) =>
      seq(
        semanticToken(
          "keyword",
          choice(
            seq("END", optional(choice("STUDY", "MODEL", "SUBMODEL", "SEGMENT", "PACKAGE"))),
            "END_STUDY",
            "END_MODEL",
            "END_SUBMODEL",
            "END_SEGMENT",
            "END_PACKAGE",
          ),
        ),
        optional(field("endName", $["Identifier"]!)),
        optional(";"),
      ),

    ParamList: ($) => seq("(", optional(seq($["ParamDecl"]!, repeat(seq(choice(",", ";"), $["ParamDecl"]!)))), ")"),

    ParamDecl: ($) =>
      seq(
        optional(semanticToken("keyword", choice("IN", "OUT", "INOUT"))),
        optional($["TypeKeyword"]!),
        optional(":"),
        field("name", semanticToken("parameter", $["Identifier"]!, ["declaration"])),
      ),

    TypeKeyword: () => semanticToken("type", choice("REAL", "INTEGER", "LOGICAL", "CONSTANT")),

    Declaration: ($) =>
      seq(
        $["TypeKeyword"]!,
        optional($["TypeKeyword"]!),
        optional(":"),
        $["DeclItem"]!,
        repeat(seq(",", $["DeclItem"]!)),
        optional(";"),
      ),

    DeclItem: ($) =>
      seq(
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        optional(seq(semanticToken("operator", choice("=", ":=")), field("init", $["Expr"]!))),
      ),

    Section: () =>
      seq(field("kind", semanticToken("keyword", choice("INITIAL", "DYNAMIC", "STEP", "TERMINAL"))), optional(":")),

    Statement: ($) =>
      choice(
        $["DerivativeEquation"]!,
        $["AssignmentStmt"]!,
        $["WhenStmt"]!,
        $["IfStmt"]!,
        $["SubmodelCallStmt"]!,
        $["TerminateStmt"]!,
      ),

    DerivativeEquation: ($) =>
      seq(
        field("target", $["Identifier"]!),
        $["Prime"]!,
        semanticToken("operator", choice("=", ":=")),
        field("rhs", $["Expr"]!),
        optional(";"),
      ),

    AssignmentStmt: ($) =>
      seq(
        field("target", $["Identifier"]!),
        semanticToken("operator", choice("=", ":=")),
        field("rhs", $["Expr"]!),
        optional(";"),
      ),

    WhenStmt: ($) =>
      seq(
        semanticToken("keyword", "WHEN"),
        field("condition", $["Expr"]!),
        semanticToken("keyword", "THEN"),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        optional(seq(semanticToken("keyword", "ELSE"), repeat(choice($["Statement"]!, $["Comment"]!)))),
        semanticToken("keyword", choice("END_WHEN", seq("END", "WHEN"))),
        optional(";"),
      ),

    IfStmt: ($) =>
      seq(
        semanticToken("keyword", "IF"),
        field("condition", $["Expr"]!),
        semanticToken("keyword", "THEN"),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        optional(seq(semanticToken("keyword", "ELSE"), repeat(choice($["Statement"]!, $["Comment"]!)))),
        semanticToken("keyword", choice("END_IF", seq("END", "IF"))),
        optional(";"),
      ),

    SubmodelCallStmt: ($) =>
      seq(
        field("callee", semanticToken("function", $["Identifier"]!)),
        "(",
        optional(seq($["Expr"]!, repeat(seq(",", $["Expr"]!)))),
        ")",
        optional(";"),
      ),

    TerminateStmt: ($) => seq(semanticToken("keyword", "TERMINATE"), field("condition", $["Expr"]!), optional(";")),

    Expr: ($) =>
      seq(
        $["UnaryExpr"]!,
        repeat(
          seq(
            semanticToken(
              "operator",
              choice("+", "-", "*", "/", "**", "^", "=", "==", "/=", "<>", "!=", "<", "<=", ">", ">=", "AND", "OR"),
            ),
            $["UnaryExpr"]!,
          ),
        ),
      ),

    UnaryExpr: ($) =>
      choice(seq(semanticToken("operator", choice("-", "+", "NOT")), $["PrimaryExpr"]!), $["PrimaryExpr"]!),

    PrimaryExpr: ($) =>
      choice(
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        semanticToken("keyword", "TRUE"),
        semanticToken("keyword", "FALSE"),
        seq("(", $["Expr"]!, ")"),
        seq(
          field("callee", semanticToken("function", $["Identifier"]!)),
          "(",
          optional(seq($["Expr"]!, repeat(seq(",", $["Expr"]!)))),
          ")",
        ),
        seq(field("target", $["Identifier"]!), $["Prime"]!),
        $["Identifier"]!,
      ),

    Prime: () => semanticToken("operator", /'+/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"/),
    Comment: () => semanticToken("comment", /--[^\n]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInEslLibrarySync();
