// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";
import { OrigenErrorCode } from "./errors.js";
import { origenIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * ORNL ORIGEN / ORIGEN2 (1973, Oak Ridge National Laboratory).
 */
export const origenLanguage = language({
  name: "origen",
  fileExtensions: [".ori", ".origen", ".o2"],
  maturity: "experimental",
  indexing: origenIndexing,
  lsp: {
    fileExtensions: [".ori", ".origen", ".o2"],
  },
  errorCodes: OrigenErrorCode,

  extras: () => [/[ \t]+/],

  rules: {
    Program: ($) => seq(repeat($["LineBreak"]!), optional($["DeckBody"]!)),

    DeckBody: ($) => seq($["DeckCard"]!, optional(seq(repeat1($["LineBreak"]!), optional($["DeckBody"]!)))),

    DeckCard: ($) =>
      choice(
        $["TitleCard"]!,
        $["BasisCard"]!,
        $["LibCard"]!,
        $["PhoCard"]!,
        $["InpCard"]!,
        $["IrpCard"]!,
        $["DecCard"]!,
        $["OutCard"]!,
        $["OptlCard"]!,
        $["EndCard"]!,
        $["NuclideCard"]!,
        $["Comment"]!,
      ),

    TitleCard: () => seq(semanticToken("keyword", "TIT"), optional(field("text", semanticToken("string", /[^\r\n]+/)))),

    BasisCard: () => seq(semanticToken("keyword", "BAS"), optional(field("text", semanticToken("string", /[^\r\n]+/)))),

    LibCard: ($) => seq(semanticToken("keyword", "LIB"), repeat($["NumberLiteral"]!)),

    PhoCard: ($) => seq(semanticToken("keyword", "PHO"), repeat($["NumberLiteral"]!)),

    InpCard: ($) => seq(semanticToken("keyword", "INP"), repeat($["NumberLiteral"]!)),

    IrpCard: ($) => seq(semanticToken("keyword", "IRP"), repeat($["NumberLiteral"]!)),

    DecCard: ($) => seq(semanticToken("keyword", "DEC"), repeat($["NumberLiteral"]!)),

    OutCard: ($) => seq(semanticToken("keyword", "OUT"), repeat($["NumberLiteral"]!)),

    OptlCard: ($) => seq(semanticToken("keyword", "OPTL"), repeat($["NumberLiteral"]!)),

    EndCard: ($) => seq(semanticToken("keyword", "END"), repeat($["NumberLiteral"]!)),

    NuclideCard: ($) =>
      seq(
        field("zai", semanticToken("variable", $["NumberLiteral"]!, ["declaration"])),
        optional(seq(field("amount", $["NumberLiteral"]!), repeat($["NumberLiteral"]!))),
      ),

    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),

    Comment: () => semanticToken("comment", /(?:[*!#][^\r\n]*|\/\/[^\r\n]*)/),

    LineBreak: () => /\r?\n/,
  },
});
