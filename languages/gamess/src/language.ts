// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { GamessErrorCode } from "./errors.js";
import { gamessIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * GAMESS (1970s–1980s) and MOPAC (1983) quantum chemistry input decks.
 */
export const gamessLanguage = language({
  name: "gamess",
  fileExtensions: [".gms", ".mop", ".zmat"],
  maturity: "experimental",
  indexing: gamessIndexing,
  lsp: {
    fileExtensions: [".gms", ".mop", ".zmat"],
  },
  errorCodes: GamessErrorCode,

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  rules: {
    Program: ($) => repeat(choice($["NamelistGroup"]!, $["MopacKeyword"]!, $["IdentCard"]!, $["NumberLiteral"]!)),

    NamelistGroup: ($) =>
      seq(
        field("header", $["GroupHeader"]!),
        repeat(choice($["MopacKeyword"]!, $["IdentCard"]!, $["NumberLiteral"]!)),
        field("end", $["GroupEnd"]!),
      ),

    GroupHeader: () =>
      semanticToken(
        "keyword",
        choice(
          "$CONTRL",
          "$SYSTEM",
          "$BASIS",
          "$DATA",
          "$SCF",
          "$STATPT",
          "$GUESS",
          "$ZMAT",
          "$DFT",
          "$MP2",
          "$FORCE",
          "$HESS",
          "$VEC",
          "$PCM",
          "$EFP",
          "$MCSCF",
        ),
      ),

    GroupEnd: () => semanticToken("keyword", "$END"),

    MopacKeyword: () =>
      semanticToken(
        "keyword",
        choice(
          "AM1",
          "PM3",
          "MNDO",
          "MINDO3",
          "PM6",
          "RM1",
          "EF",
          "PRECISE",
          "RHF",
          "UHF",
          "CI",
          "SINGLET",
          "DOUBLET",
          "TRIPLET",
          "QUARTET",
          "XYZ",
          "NOINTER",
          "FORCE",
          "THERMO",
          "TS",
          "SADDLE",
          "IRC",
          "DRC",
          "MMOK",
        ),
      ),

    IdentCard: ($) =>
      choice(
        seq(field("name", semanticToken("variable", $["Identifier"]!)), $["ParamSuffix"]!),
        seq(field("name", semanticToken("variable", $["Identifier"]!)), $["AtomCoords"]!),
        prec(0, field("name", semanticToken("variable", $["Identifier"]!))),
      ),

    ParamSuffix: ($) =>
      seq(
        semanticToken("operator", "="),
        field("value", choice($["NumberLiteral"]!, $["BooleanLiteral"]!, $["Identifier"]!)),
      ),

    AtomCoords: ($) => prec.right(1, choice(seq($["NumberLiteral"]!, $["AtomCoords"]!), $["NumberLiteral"]!)),

    BooleanLiteral: () => semanticToken("keyword", choice(".TRUE.", ".FALSE.", "TRUE", "FALSE")),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => prec.right(1, semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/)),
    Comment: () => semanticToken("comment", /(?:![^\r\n]*|\*[^\r\n]*)/),
  },
});
