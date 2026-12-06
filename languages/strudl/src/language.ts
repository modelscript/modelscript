// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, repeat, semanticToken, seq } from "@modelscript/dsl";
import { StrudlErrorCode } from "./errors.js";
import { strudlIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * MIT ICES STRUDL / GT STRUDL (1965, MIT Civil Engineering Systems Laboratory).
 */
export const strudlLanguage = language({
  name: "strudl",
  fileExtensions: [".strudl", ".gti"],
  maturity: "experimental",
  indexing: strudlIndexing,
  lsp: {
    fileExtensions: [".strudl", ".gti"],
  },
  errorCodes: StrudlErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["StrudlStmt"]!,
          $["UnitsStmt"]!,
          $["TypeStmt"]!,
          $["JointSectionHeader"]!,
          $["MemberSectionHeader"]!,
          $["ConstantsHeader"]!,
          $["LoadingStmt"]!,
          $["StiffnessStmt"]!,
          $["ListStmt"]!,
          $["FinishStmt"]!,
          $["Comment"]!,
          $["DataToken"]!,
        ),
      ),

    StrudlStmt: ($) => seq(semanticToken("keyword", "STRUDL"), field("id", $["QuotedString"]!)),

    UnitsStmt: () => semanticToken("keyword", "UNITS"),

    TypeStmt: () =>
      seq(
        semanticToken("keyword", "TYPE"),
        field("space", semanticToken("keyword", choice("PLANE", "SPACE"))),
        field("kind", semanticToken("type", choice("FRAME", "TRUSS", "GRID", "STRESS", "STRAIN"))),
      ),

    JointSectionHeader: () =>
      seq(semanticToken("keyword", "JOINT"), semanticToken("keyword", choice("COORDINATES", "RELEASES", "LOADS"))),

    MemberSectionHeader: () =>
      seq(semanticToken("keyword", "MEMBER"), semanticToken("keyword", choice("INCIDENCES", "PROPERTIES", "LOADS"))),

    ConstantsHeader: () => semanticToken("keyword", "CONSTANTS"),

    LoadingStmt: ($) =>
      seq(semanticToken("keyword", "LOADING"), field("id", choice($["NumberLiteral"]!, $["QuotedString"]!))),

    StiffnessStmt: () => seq(semanticToken("keyword", "STIFFNESS"), semanticToken("keyword", "ANALYSIS")),

    ListStmt: () => semanticToken("keyword", choice("LIST", "PRINT")),

    FinishStmt: () => semanticToken("keyword", "FINISH"),

    DataToken: ($) => choice($["QuotedString"]!, $["NumberLiteral"]!, $["Identifier"]!),

    QuotedString: () => semanticToken("string", /'[^'\r\n]*'/),

    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),

    Comment: () => semanticToken("comment", /\$[^\r\n]*/),
  },
});
