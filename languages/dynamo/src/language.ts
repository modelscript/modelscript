// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInDynamoLibrarySync } from "./catalog/library-package-adapter.js";
import { DynamoErrorCode } from "./errors.js";
import { dynamoIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` language specification for MIT DYNAMO (.dyn, .dynamo).
 *
 * Supports all classic DYNAMO equation types (L, R, A, N, C, T, S),
 * time subscripts (.K, .J, .JK, .KL), slash-separated table value lists,
 * NOTE comments, SPEC parameters, and PRINT/PLOT/RUN simulation directives.
 */
export const dynamoLanguage = language({
  name: "dynamo",
  fileExtensions: [".dyn", ".dynamo"],
  maturity: "beta",
  indexing: dynamoIndexing,
  lsp: {
    fileExtensions: [".dyn", ".dynamo"],
  },
  errorCodes: DynamoErrorCode,

  extras: () => [/\s+/],

  rules: {
    Model: ($) =>
      repeat(
        choice(
          $["LevelEquation"]!,
          $["RateEquation"]!,
          $["AuxiliaryEquation"]!,
          $["InitialEquation"]!,
          $["ConstantEquation"]!,
          $["TableEquation"]!,
          $["SupplementaryEquation"]!,
          $["SpecStatement"]!,
          $["PrintStatement"]!,
          $["PlotStatement"]!,
          $["RunStatement"]!,
          $["NoteStatement"]!,
        ),
      ),

    LevelEquation: ($) =>
      seq(
        semanticToken("keyword", "L"),
        field("lhs", $["SubscriptedIdentifier"]!),
        semanticToken("operator", "="),
        field("rhs", $["Expression"]!),
      ),

    RateEquation: ($) =>
      seq(
        semanticToken("keyword", "R"),
        field("lhs", $["SubscriptedIdentifier"]!),
        semanticToken("operator", "="),
        field("rhs", $["Expression"]!),
      ),

    AuxiliaryEquation: ($) =>
      seq(
        semanticToken("keyword", "A"),
        field("lhs", $["SubscriptedIdentifier"]!),
        semanticToken("operator", "="),
        field("rhs", $["Expression"]!),
      ),

    InitialEquation: ($) =>
      seq(
        semanticToken("keyword", "N"),
        field("lhs", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("rhs", $["Expression"]!),
      ),

    ConstantEquation: ($) =>
      seq(semanticToken("keyword", "C"), $["ConstantAssignment"]!, repeat(seq(",", $["ConstantAssignment"]!))),

    ConstantAssignment: ($) =>
      seq(
        field("name", semanticToken("parameter", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", $["Expression"]!),
      ),

    TableEquation: ($) =>
      seq(
        semanticToken("keyword", "T"),
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("values", $["TableValueList"]!),
      ),

    TableValueList: ($) => seq($["SignedNumber"]!, repeat(seq(semanticToken("operator", "/"), $["SignedNumber"]!))),

    SupplementaryEquation: ($) =>
      seq(
        semanticToken("keyword", "S"),
        field("lhs", $["SubscriptedIdentifier"]!),
        semanticToken("operator", "="),
        field("rhs", $["Expression"]!),
      ),

    SpecStatement: ($) =>
      seq(semanticToken("keyword", "SPEC"), $["SpecAssignment"]!, repeat(seq(choice("/", ","), $["SpecAssignment"]!))),

    SpecAssignment: ($) =>
      seq(
        field(
          "key",
          choice(
            semanticToken("property", "DT"),
            semanticToken("property", "LENGTH"),
            semanticToken("property", "PRTPER"),
            semanticToken("property", "PLTPER"),
            semanticToken("property", $["Identifier"]!),
          ),
        ),
        semanticToken("operator", "="),
        field("value", $["SignedNumber"]!),
      ),

    PrintStatement: ($) =>
      seq(semanticToken("keyword", "PRINT"), $["Identifier"]!, repeat(seq(choice(",", "/"), $["Identifier"]!))),

    PlotStatement: ($) =>
      seq(semanticToken("keyword", "PLOT"), $["PlotItem"]!, repeat(seq(choice("/", ","), $["PlotItem"]!))),

    PlotItem: ($) =>
      seq(
        field("variable", $["Identifier"]!),
        optional(seq(semanticToken("operator", "="), field("symbol", $["Identifier"]!))),
        optional(seq("(", $["SignedNumber"]!, ",", $["SignedNumber"]!, ")")),
      ),

    RunStatement: ($) =>
      seq(semanticToken("keyword", "RUN"), optional(field("label", semanticToken("string", $["Identifier"]!)))),

    NoteStatement: () => semanticToken("comment", /(?:NOTE[^\r\n]*|\*[^\r\n]*)/),

    Expression: ($) => seq($["Term"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["Term"]!))),

    Term: ($) => seq($["Factor"]!, repeat(seq(semanticToken("operator", choice("*", "/")), $["Factor"]!))),

    Factor: ($) =>
      choice(
        seq(semanticToken("operator", choice("+", "-")), $["Factor"]!),
        seq("(", $["Expression"]!, ")"),
        $["FunctionCall"]!,
        $["SubscriptedIdentifier"]!,
        $["NumberLiteral"]!,
      ),

    FunctionCall: ($) =>
      seq(
        field("callee", semanticToken("function", $["Identifier"]!)),
        "(",
        optional(seq($["Expression"]!, repeat(seq(",", $["Expression"]!)))),
        ")",
      ),

    SubscriptedIdentifier: ($) =>
      seq(field("name", $["Identifier"]!), optional(field("subscript", $["TimeSubscript"]!))),

    TimeSubscript: () => semanticToken("type", /\.(?:JK|KL|K|J)\b/),

    SignedNumber: ($) => seq(optional(semanticToken("operator", choice("+", "-"))), $["NumberLiteral"]!),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),

    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInDynamoLibrarySync();
