// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInDatcomLibrarySync } from "./catalog/library-package-adapter.js";
import { DatcomErrorCode } from "./errors.js";
import { datcomIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for USAF Stability and Control Digital DATCOM
 * (`.dcm`, `.datcom`, `.dat`, `.inp`).
 */
export const datcomLanguage = language({
  name: "datcom",
  fileExtensions: [".dcm", ".datcom", ".dat", ".inp"],
  maturity: "beta",
  indexing: datcomIndexing,
  lsp: {
    fileExtensions: [".dcm", ".datcom"],
  },
  errorCodes: DatcomErrorCode,

  conflicts: ($) => [[$["ValueList"]!]],

  extras: () => [/\s+/],

  rules: {
    Deck: ($) => repeat(choice($["NamelistBlock"]!, $["ControlCard"]!, $["Comment"]!)),

    NamelistBlock: ($) =>
      seq(
        field("group", $["NamelistHeader"]!),
        repeat($["NamelistEntry"]!),
        semanticToken("keyword", choice("$END", "$")),
      ),

    NamelistHeader: () =>
      semanticToken(
        "namespace",
        choice(
          "$FLTCON",
          "$OPTINS",
          "$SYNTHS",
          "$BODY",
          "$WGPLNF",
          "$HTPLNF",
          "$VTPLNF",
          "$VFPLNF",
          "$SYMFLP",
          "$ASYFLP",
          "$WGSCHR",
        ),
        ["declaration"],
      ),

    NamelistEntry: ($) =>
      seq(
        field("key", semanticToken("property", $["Identifier"]!)),
        optional(seq("(", field("index", $["IntegerLiteral"]!), ")")),
        semanticToken("operator", "="),
        field("value", $["ValueList"]!),
        optional(","),
      ),

    ValueList: ($) => seq($["ScalarValue"]!, repeat(seq(",", $["ScalarValue"]!))),

    ScalarValue: ($) => choice($["BooleanLiteral"]!, $["RepeatValue"]!, $["NumberLiteral"]!, $["StringLiteral"]!),

    RepeatValue: ($) => seq($["IntegerLiteral"]!, semanticToken("operator", "*"), $["NumberLiteral"]!),

    ControlCard: ($) =>
      choice($["CaseIdCard"]!, $["DimCard"]!, $["DerivCard"]!, $["NacaCard"]!, $["NextCaseCard"]!, $["FlagCard"]!),

    CaseIdCard: ($) =>
      seq(
        semanticToken("keyword", "CASEID"),
        field("title", repeat(choice(semanticToken("string", $["Identifier"]!), $["NumberLiteral"]!))),
      ),

    DimCard: () => seq(semanticToken("keyword", "DIM"), semanticToken("type", choice("FT", "IN", "M", "CM"))),

    DerivCard: () => seq(semanticToken("keyword", "DERIV"), semanticToken("enumMember", choice("DEG", "RAD"))),

    NacaCard: () => semanticToken("type", /NACA-[WHVF]-[456]-[A-Za-z0-9]+/),

    NextCaseCard: () => seq(semanticToken("keyword", "NEXT"), semanticToken("keyword", "CASE")),

    FlagCard: () => semanticToken("keyword", choice("DAMP", "BUILD", "PLOT", "SAVE", "PART", "TRIM")),

    BooleanLiteral: () => semanticToken("keyword", /\.(?:TRUE|FALSE|T|F)\./),
    IntegerLiteral: () => semanticToken("number", /\d+/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    Identifier: () => semanticToken("variable", /[A-Za-z][A-Za-z0-9_]*/),
    Comment: () => semanticToken("comment", /(?:\*.*|!.*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInDatcomLibrarySync();
