// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { SpiceKernelsErrorCode } from "./errors.js";
import { spiceKernelsIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * NASA JPL SPICE Text Kernels (1980s, JPL/NAIF).
 */
export const spiceKernelsLanguage = language({
  name: "spice-kernels",
  fileExtensions: [".tf", ".tpc", ".tls", ".tm", ".ti", ".tsc"],
  maturity: "experimental",
  indexing: spiceKernelsIndexing,
  lsp: {
    fileExtensions: [".tf", ".tpc", ".tls", ".tm", ".ti", ".tsc"],
  },
  errorCodes: SpiceKernelsErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["KplHeader"]!,
          $["SectionMarker"]!,
          $["Assignment"]!,
          $["VectorValue"]!,
          $["EpochLiteral"]!,
          $["StringLiteral"]!,
          $["NumberLiteral"]!,
          $["Identifier"]!,
          $["Punct"]!,
        ),
      ),

    KplHeader: () =>
      semanticToken(
        "keyword",
        choice("KPL/FK", "KPL/PCK", "KPL/LSK", "KPL/MK", "KPL/IK", "KPL/SCLK", "KPL/EK", "KPL/SPK", "KPL/CK"),
      ),

    SectionMarker: () => semanticToken("keyword", choice("\\begindata", "\\begintext")),

    Assignment: ($) =>
      seq(
        field("key", semanticToken("property", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", choice("+=", "=")),
        field("value", $["Value"]!),
      ),

    Value: ($) => choice($["VectorValue"]!, $["ScalarValue"]!),

    VectorValue: ($) => seq("(", repeat(seq($["ScalarValue"]!, optional(","))), ")"),

    ScalarValue: ($) => choice($["NumberLiteral"]!, $["StringLiteral"]!, $["EpochLiteral"]!, $["Identifier"]!),

    EpochLiteral: () => semanticToken("string", /@[A-Za-z0-9:._-]+/),
    StringLiteral: () => semanticToken("string", /'(?:[^']|'')*'/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.:/-]*/),
    Punct: () => semanticToken("operator", /[.:;[\]{}*<>~#%&$^|\\/?-]+/),
  },
});

export default spiceKernelsLanguage;
