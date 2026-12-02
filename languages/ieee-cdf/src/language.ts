// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInIeeeCdfLibrarySync } from "./catalog/library-package-adapter.js";
import { IeeeCdfErrorCode } from "./errors.js";
import { ieeeCdfIndexing } from "./indexing.js";

/**
 * DSL language specification for IEEE Common Data Format (1973) & BPA IPF (1970s) power-flow decks.
 */
export const ieeeCdfLanguage = language({
  name: "ieee-cdf",
  fileExtensions: [".cdf", ".ieee", ".bpa", ".ipf"],
  maturity: "beta",
  indexing: ieeeCdfIndexing,
  lsp: {
    fileExtensions: [".cdf", ".ieee", ".bpa", ".ipf"],
  },
  errorCodes: IeeeCdfErrorCode,

  extras: () => [/\s+/],

  rules: {
    Document: ($) =>
      repeat(
        choice(
          $["BusDataSection"]!,
          $["BranchDataSection"]!,
          $["LossZonesSection"]!,
          $["InterchangeSection"]!,
          $["TieLinesSection"]!,
          $["EndOfData"]!,
          $["BpaCard"]!,
          $["DataToken"]!,
        ),
      ),

    BusDataSection: ($) =>
      seq(
        field("header", semanticToken("keyword", seq("BUS", "DATA", "FOLLOWS"))),
        repeat($["DataToken"]!),
        field("terminator", semanticToken("keyword", "-999")),
      ),

    BranchDataSection: ($) =>
      seq(
        field("header", semanticToken("keyword", seq("BRANCH", "DATA", "FOLLOWS"))),
        repeat($["DataToken"]!),
        field("terminator", semanticToken("keyword", "-999")),
      ),

    LossZonesSection: ($) =>
      seq(
        field("header", semanticToken("keyword", seq("LOSS", "ZONES", "FOLLOWS"))),
        repeat($["DataToken"]!),
        field("terminator", semanticToken("keyword", choice("-99", "-999"))),
      ),

    InterchangeSection: ($) =>
      seq(
        field("header", semanticToken("keyword", seq("INTERCHANGE", "DATA", "FOLLOWS"))),
        repeat($["DataToken"]!),
        field("terminator", semanticToken("keyword", choice("-9", "-999"))),
      ),

    TieLinesSection: ($) =>
      seq(
        field("header", semanticToken("keyword", seq("TIE", "LINES", "FOLLOWS"))),
        repeat($["DataToken"]!),
        field("terminator", semanticToken("keyword", "-999")),
      ),

    EndOfData: () => semanticToken("keyword", seq("END", "OF", "DATA")),

    BpaCard: ($) =>
      prec.right(
        1,
        choice(
          seq(field("cardType", semanticToken("keyword", choice("BS", "BQ", "BE"))), repeat($["BpaField"]!)),
          seq(field("cardType", semanticToken("keyword", choice("B", "L", "T", "E", "R"))), repeat($["BpaField"]!)),
          $["BpaComment"]!,
        ),
      ),

    BpaField: ($) =>
      choice(
        seq(
          field("key", semanticToken("property", $["Identifier"]!)),
          semanticToken("operator", "="),
          field("value", choice($["NumberLiteral"]!, $["Identifier"]!)),
        ),
        $["NumberLiteral"]!,
        $["Identifier"]!,
      ),

    DataToken: ($) =>
      choice(
        $["NumberLiteral"]!,
        $["DateLiteral"]!,
        $["StringLiteral"]!,
        $["Identifier"]!,
        seq(semanticToken("operator", "("), optional($["Identifier"]!), semanticToken("operator", ")")),
      ),

    DateLiteral: () => semanticToken("string", /\d{2}\/\d{2}\/\d{2,4}/),
    NumberLiteral: () => prec.right(1, semanticToken("number", /[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?/)),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    Identifier: () => prec.right(1, semanticToken("variable", /[A-Za-z_][A-Za-z0-9_/-]*/)),
    BpaComment: () => semanticToken("comment", /(?:C[ \t].*|\/\/.*|#.*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInIeeeCdfLibrarySync();
