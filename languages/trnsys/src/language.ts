// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInTrnsysLibrarySync } from "./catalog/library-package-adapter.js";
import { TrnsysErrorCode } from "./errors.js";
import { trnsysIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for TRNSYS (`.dck` Deck, 1975).
 *
 * Compiles to a native WebAssembly GLR parser (`dist/parser.wasm` + `src-gen/bindings.{js,d.ts}`).
 */
export const trnsysLanguage = language({
  name: "trnsys",
  fileExtensions: [".dck", ".trd"],
  maturity: "beta",
  indexing: trnsysIndexing,
  lsp: {
    fileExtensions: [".dck", ".trd"],
  },
  errorCodes: TrnsysErrorCode,

  extras: () => [/\s+/],

  rules: {
    Deck: ($) =>
      repeat(
        choice(
          $["VersionCard"]!,
          $["SimulationCard"]!,
          $["TolerancesCard"]!,
          $["LimitsCard"]!,
          $["DfqCard"]!,
          $["WidthCard"]!,
          $["ListCard"]!,
          $["MapCard"]!,
          $["ConstantsCard"]!,
          $["EquationsCard"]!,
          $["UnitCard"]!,
          $["ParametersCard"]!,
          $["InputsCard"]!,
          $["DerivativesCard"]!,
          $["AssignCard"]!,
          $["EndCard"]!,
          $["Comment"]!,
        ),
      ),

    VersionCard: ($) => seq(semanticToken("keyword", "VERSION"), field("version", $["NumberLiteral"]!)),

    SimulationCard: ($) =>
      seq(
        semanticToken("keyword", "SIMULATION"),
        field("tStart", $["ValueToken"]!),
        field("tStop", $["ValueToken"]!),
        field("dt", $["ValueToken"]!),
      ),

    TolerancesCard: ($) =>
      seq(
        semanticToken("keyword", "TOLERANCES"),
        field("integration", $["NumberLiteral"]!),
        field("convergence", $["NumberLiteral"]!),
      ),

    LimitsCard: ($) =>
      seq(
        semanticToken("keyword", "LIMITS"),
        field("maxIterations", $["NumberLiteral"]!),
        field("maxWarnings", $["NumberLiteral"]!),
        optional(field("traceLimit", $["NumberLiteral"]!)),
      ),

    DfqCard: ($) => seq(semanticToken("keyword", "DFQ"), field("method", $["NumberLiteral"]!)),

    WidthCard: ($) => seq(semanticToken("keyword", "WIDTH"), field("columns", $["NumberLiteral"]!)),

    ListCard: () => semanticToken("keyword", choice("LIST", "NOLIST")),

    MapCard: () => semanticToken("keyword", "MAP"),

    ConstantsCard: ($) =>
      seq(semanticToken("keyword", "CONSTANTS"), field("count", $["NumberLiteral"]!), repeat($["Assignment"]!)),

    EquationsCard: ($) =>
      seq(semanticToken("keyword", "EQUATIONS"), field("count", $["NumberLiteral"]!), repeat($["Assignment"]!)),

    Assignment: ($) =>
      seq(
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("expression", $["Expression"]!),
      ),

    Expression: ($) =>
      seq($["ExprAtom"]!, repeat(seq(semanticToken("operator", choice("+", "-", "*", "/", "^")), $["ExprAtom"]!))),

    ExprAtom: ($) =>
      choice(
        seq("(", $["Expression"]!, ")"),
        seq(
          semanticToken("function", $["Identifier"]!),
          "(",
          optional(seq($["Expression"]!, repeat(seq(",", $["Expression"]!)))),
          ")",
        ),
        $["NumberLiteral"]!,
        $["Identifier"]!,
      ),

    UnitCard: ($) =>
      seq(
        semanticToken("keyword", "UNIT"),
        field("unitNumber", $["NumberLiteral"]!),
        semanticToken("keyword", "TYPE"),
        field("typeNumber", $["NumberLiteral"]!),
        optional(field("label", semanticToken("class", $["Identifier"]!, ["declaration"]))),
      ),

    ParametersCard: ($) =>
      seq(semanticToken("keyword", "PARAMETERS"), field("count", $["NumberLiteral"]!), repeat($["ValueToken"]!)),

    InputsCard: ($) =>
      seq(
        semanticToken("keyword", "INPUTS"),
        field("count", $["NumberLiteral"]!),
        repeat(choice($["InputConnection"]!, $["ValueToken"]!)),
      ),

    InputConnection: ($) =>
      seq(field("sourceUnit", $["NumberLiteral"]!), ",", field("outputIndex", $["NumberLiteral"]!)),

    DerivativesCard: ($) =>
      seq(semanticToken("keyword", "DERIVATIVES"), field("count", $["NumberLiteral"]!), repeat($["ValueToken"]!)),

    AssignCard: ($) =>
      seq(
        semanticToken("keyword", "ASSIGN"),
        field("filename", choice($["StringLiteral"]!, $["Identifier"]!)),
        field("logicalUnit", $["NumberLiteral"]!),
      ),

    EndCard: () => semanticToken("keyword", "END"),

    ValueToken: ($) => choice($["NumberLiteral"]!, $["Identifier"]!),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    Comment: () => semanticToken("comment", /(?:![^\r\n]*|\*[^\r\n]*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInTrnsysLibrarySync();
