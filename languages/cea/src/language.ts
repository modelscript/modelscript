// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cea — Declarative @modelscript/dsl Language & WASM GLR Grammar Specification
 * for NASA CEA (Chemical Equilibrium with Applications) problem decks.
 */

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInCeaLibrarySync } from "./catalog/library-package-adapter.js";
import { CeaErrorCode } from "./errors.js";
import { ceaIndexing } from "./indexing.js";

export const ceaLanguage = language({
  name: "cea",
  fileExtensions: [".cea", ".inp"],
  maturity: "beta",
  indexing: ceaIndexing,
  lsp: {
    fileExtensions: [".cea", ".inp"],
  },
  errorCodes: CeaErrorCode,

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  rules: {
    Deck: ($) =>
      repeat(
        choice(
          $["ProblemSection"]!,
          $["ReactantsSection"]!,
          $["OnlySection"]!,
          $["OmitSection"]!,
          $["InsertSection"]!,
          $["OutputSection"]!,
          $["EndStatement"]!,
        ),
      ),

    ProblemSection: ($) =>
      seq(semanticToken("keyword", choice("problem", "prob", "PROBLEM", "PROB")), repeat($["ProblemItem"]!)),

    ProblemItem: ($) => choice($["ProblemType"]!, $["ProblemMode"]!, $["ProblemAssignment"]!),

    ProblemType: () =>
      semanticToken(
        "enumMember",
        choice(
          "hp",
          "tp",
          "uv",
          "tv",
          "sp",
          "sv",
          "rocket",
          "rkt",
          "deton",
          "det",
          "shock",
          "HP",
          "TP",
          "UV",
          "TV",
          "SP",
          "SV",
          "ROCKET",
          "DETON",
          "SHOCK",
        ),
      ),

    ProblemMode: () =>
      semanticToken("keyword", choice("equilibrium", "eq", "frozen", "fz", "iac", "fac", "EQUILIBRIUM", "FROZEN")),

    ProblemAssignment: ($) =>
      choice(
        seq(field("key", $["ProblemKey"]!), semanticToken("operator", "="), field("value", $["NumberList"]!)),
        seq(
          semanticToken("keyword", choice("case", "CASE")),
          semanticToken("operator", "="),
          field("name", semanticToken("class", choice($["Identifier"]!, $["StringLiteral"]!), ["declaration"])),
        ),
      ),

    ProblemKey: () =>
      semanticToken(
        "property",
        choice(
          "p,bar",
          "p,atm",
          "p,psia",
          "p,mmhg",
          "p,pa",
          "p",
          "t,k",
          "t,c",
          "t,r",
          "t,f",
          "t",
          "o/f",
          "phi",
          "r,eq",
          "pi/pe",
          "pip",
          "supar",
          "subar",
          "mach",
          "u1",
          "tcest,k",
          "nfz",
        ),
      ),

    ReactantsSection: ($) =>
      seq(semanticToken("keyword", choice("reactants", "reac", "REACTANTS", "REAC")), repeat($["ReactantEntry"]!)),

    ReactantEntry: ($) =>
      seq(
        field("role", semanticToken("keyword", choice("fuel", "oxid", "name", "FUEL", "OXID", "NAME"))),
        semanticToken("operator", "="),
        field("species", $["SpeciesToken"]!),
        repeat($["ReactantAttribute"]!),
      ),

    ReactantAttribute: ($) =>
      choice(
        seq(
          field(
            "attr",
            semanticToken(
              "property",
              choice("wt%", "wt", "moles", "m", "t(k)", "t,k", "t", "h,kj/mol", "h,cal/mol", "rho"),
            ),
          ),
          semanticToken("operator", "="),
          field("value", $["NumberLiteral"]!),
        ),
        seq(field("element", $["ElementSymbol"]!), field("count", $["NumberLiteral"]!)),
      ),

    OnlySection: ($) => seq(semanticToken("keyword", choice("only", "ONLY")), repeat(choice($["SpeciesToken"]!, ","))),

    OmitSection: ($) => seq(semanticToken("keyword", choice("omit", "OMIT")), repeat(choice($["SpeciesToken"]!, ","))),

    InsertSection: ($) =>
      seq(semanticToken("keyword", choice("insert", "INSERT")), repeat(choice($["SpeciesToken"]!, ","))),

    OutputSection: ($) =>
      seq(semanticToken("keyword", choice("output", "outp", "OUTPUT", "OUTP")), repeat($["OutputOption"]!)),

    OutputOption: ($) =>
      choice(
        semanticToken("keyword", "siunits"),
        semanticToken("keyword", "calories"),
        semanticToken("keyword", "short"),
        semanticToken("keyword", "massf"),
        semanticToken("keyword", "molef"),
        semanticToken("keyword", "transport"),
        semanticToken("keyword", "plot"),
        seq(semanticToken("keyword", "trace"), semanticToken("operator", "="), field("threshold", $["NumberLiteral"]!)),
      ),

    EndStatement: () => semanticToken("keyword", choice("end", "END")),

    NumberList: ($) => seq($["NumberLiteral"]!, repeat(seq(optional(","), $["NumberLiteral"]!))),
    SpeciesToken: () => semanticToken("class", /[A-Za-z][A-Za-z0-9-]*(?:\([A-Za-z]\))?/),
    ElementSymbol: () => semanticToken("type", /[A-Z][a-z]?/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    Comment: () => semanticToken("comment", /(?:#[^\r\n]*|![^\r\n]*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInCeaLibrarySync();
