// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInGamsLibrarySync } from "./catalog/library-package-adapter.js";
import { GamsErrorCode } from "./errors.js";
import { gamsIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for GAMS
 * (General Algebraic Modeling System, `.gms`, `.gams`, `.inc`).
 *
 * Compiles to a native WebAssembly GLR parser (`dist/parser.wasm`) via
 * `node ../../scripts/build/build-language-parser.js`.
 */
export const gamsLanguage = language({
  name: "gams",
  fileExtensions: [".gms", ".gams", ".inc"],
  maturity: "beta",
  indexing: gamsIndexing,
  lsp: {
    fileExtensions: [".gms", ".gams", ".inc"],
  },
  errorCodes: GamsErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["SetSection"]!,
          $["AliasStatement"]!,
          $["ParameterSection"]!,
          $["ScalarSection"]!,
          $["TableSection"]!,
          $["VariableSection"]!,
          $["EquationSection"]!,
          $["ModelStatement"]!,
          $["SolveStatement"]!,
          $["DisplayStatement"]!,
          $["EquationDefinition"]!,
          $["AssignmentStatement"]!,
          $["BlockComment"]!,
          $["LineComment"]!,
        ),
      ),

    SetSection: ($) =>
      seq(
        semanticToken("keyword", choice("Sets", "Set", "SETS", "SET", "sets", "set")),
        repeat(seq($["SetDeclaration"]!, optional(","))),
        ";",
      ),

    SetDeclaration: ($) =>
      seq(
        field("name", semanticToken("type", $["Identifier"]!, ["declaration"])),
        optional($["DomainSpec"]!),
        optional($["SlashData"]!),
      ),

    AliasStatement: ($) =>
      seq(
        semanticToken("keyword", choice("Alias", "ALIAS", "alias")),
        "(",
        field("first", semanticToken("type", $["Identifier"]!)),
        repeat(seq(",", field("alias", semanticToken("type", $["Identifier"]!, ["declaration"])))),
        ")",
        optional(";"),
      ),

    ParameterSection: ($) =>
      seq(
        semanticToken(
          "keyword",
          choice("Parameters", "Parameter", "PARAMETERS", "PARAMETER", "parameters", "parameter"),
        ),
        repeat(seq($["ParameterDeclaration"]!, optional(","))),
        ";",
      ),

    ScalarSection: ($) =>
      seq(
        semanticToken("keyword", choice("Scalars", "Scalar", "SCALARS", "SCALAR", "scalars", "scalar")),
        repeat(seq($["ParameterDeclaration"]!, optional(","))),
        ";",
      ),

    ParameterDeclaration: ($) =>
      seq(
        field("name", semanticToken("parameter", $["Identifier"]!, ["declaration"])),
        optional($["DomainSpec"]!),
        optional($["SlashData"]!),
      ),

    TableSection: ($) =>
      seq(
        semanticToken("keyword", choice("Tables", "Table", "TABLES", "TABLE", "tables", "table")),
        field("name", semanticToken("parameter", $["Identifier"]!, ["declaration"])),
        optional($["DomainSpec"]!),
        repeat(choice($["Identifier"]!, $["NumberLiteral"]!, $["StringLiteral"]!)),
        ";",
      ),

    VariableSection: ($) =>
      seq(
        optional(
          semanticToken(
            "keyword",
            choice(
              "Positive",
              "POSITIVE",
              "positive",
              "Negative",
              "NEGATIVE",
              "negative",
              "Free",
              "FREE",
              "free",
              "Binary",
              "BINARY",
              "binary",
              "Integer",
              "INTEGER",
              "integer",
            ),
          ),
        ),
        semanticToken("keyword", choice("Variables", "Variable", "VARIABLES", "VARIABLE", "variables", "variable")),
        repeat(seq($["VariableDeclaration"]!, optional(","))),
        ";",
      ),

    VariableDeclaration: ($) =>
      seq(field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])), optional($["DomainSpec"]!)),

    EquationSection: ($) =>
      seq(
        semanticToken("keyword", choice("Equations", "Equation", "EQUATIONS", "EQUATION", "equations", "equation")),
        repeat(seq($["EquationDeclaration"]!, optional(","))),
        ";",
      ),

    EquationDeclaration: ($) =>
      seq(field("name", semanticToken("function", $["Identifier"]!, ["declaration"])), optional($["DomainSpec"]!)),

    EquationDefinition: ($) =>
      seq(
        field("name", semanticToken("function", $["Identifier"]!)),
        $["OptIndexList"]!,
        $["OptDollarCondition"]!,
        semanticToken("operator", ".."),
        field("lhs", $["Expr"]!),
        field("relation", $["RelOp"]!),
        field("rhs", $["Expr"]!),
        ";",
      ),

    AssignmentStatement: ($) =>
      choice(
        seq(
          field("target", $["Identifier"]!),
          ".",
          field("suffix", semanticToken("property", $["Identifier"]!)),
          $["OptIndexList"]!,
          $["OptDollarCondition"]!,
          semanticToken("operator", "="),
          field("value", $["Expr"]!),
          ";",
        ),
        seq(
          field("target", $["Identifier"]!),
          $["OptIndexList"]!,
          $["OptDollarCondition"]!,
          semanticToken("operator", "="),
          field("value", $["Expr"]!),
          ";",
        ),
      ),

    ModelStatement: ($) =>
      seq(
        semanticToken("keyword", choice("Model", "Models", "MODEL", "MODELS", "model", "models")),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        optional($["SlashData"]!),
        optional(";"),
      ),

    SolveStatement: ($) =>
      seq(
        semanticToken("keyword", choice("Solve", "SOLVE", "solve")),
        field("model", semanticToken("class", $["Identifier"]!)),
        semanticToken("keyword", choice("using", "USING", "Using")),
        field(
          "solver",
          semanticToken(
            "enumMember",
            choice("lp", "mip", "nlp", "rmip", "qcp", "minlp", "LP", "MIP", "NLP", "RMIP", "QCP", "MINLP"),
          ),
        ),
        field(
          "sense",
          semanticToken("keyword", choice("minimizing", "maximizing", "MINIMIZING", "MAXIMIZING", "min", "max")),
        ),
        field("objective", $["Identifier"]!),
        optional(";"),
      ),

    DisplayStatement: ($) =>
      seq(
        semanticToken("keyword", choice("Display", "DISPLAY", "display")),
        repeat(seq($["Identifier"]!, optional(seq(".", semanticToken("property", $["Identifier"]!))), optional(","))),
        ";",
      ),

    DomainSpec: ($) => seq("(", $["Identifier"]!, repeat(seq(",", $["Identifier"]!)), ")"),

    IndexList: ($) => seq("(", $["Expr"]!, repeat(seq(",", $["Expr"]!)), ")"),

    OptIndexList: ($) => optional($["IndexList"]!),

    OptDollarCondition: ($) => optional(seq(semanticToken("operator", "$"), $["DollarCondition"]!)),

    SlashData: ($) =>
      seq(
        semanticToken("operator", "/"),
        repeat(choice($["Identifier"]!, $["NumberLiteral"]!, $["StringLiteral"]!, ",", ".")),
        semanticToken("operator", "/"),
      ),

    DollarCondition: ($) => choice(seq("(", $["Expr"]!, ")"), $["Identifier"]!),

    Expr: ($) => seq($["Term"]!, repeat(seq(semanticToken("operator", choice("+", "-", "$")), $["Term"]!))),

    Term: ($) => seq($["Factor"]!, repeat(seq(semanticToken("operator", choice("*", "/", "**", "^")), $["Factor"]!))),

    Factor: ($) =>
      choice(
        $["IndexedOpExpr"]!,
        seq(semanticToken("operator", "-"), $["Factor"]!),
        seq(semanticToken("operator", "+"), $["Factor"]!),
        seq("(", $["Expr"]!, ")"),
        seq(
          $["Identifier"]!,
          optional(seq(".", semanticToken("property", $["Identifier"]!))),
          optional($["IndexList"]!),
        ),
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
      ),

    IndexedOpExpr: ($) =>
      seq(
        semanticToken("function", choice("sum", "SUM", "prod", "PROD", "smin", "SMIN", "smax", "SMAX")),
        "(",
        choice($["DomainSpec"]!, $["Identifier"]!),
        optional(seq(semanticToken("operator", "$"), $["DollarCondition"]!)),
        ",",
        $["Expr"]!,
        ")",
      ),

    RelOp: () => semanticToken("operator", /=[eElLgGnN]=/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    BlockComment: () => semanticToken("comment", /\$[oO][nN][tT][eE][xX][tT][^$]*\$[oO][fF][fF][tT][eE][xX][tT]/),
    LineComment: () => semanticToken("comment", /\*[^\n]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInGamsLibrarySync();
