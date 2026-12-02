// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInChemkinLibrarySync } from "./catalog/library-package-adapter.js";
import { ChemkinErrorCode } from "./errors.js";
import { chemkinIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for Sandia CHEMKIN
 * gas-phase & surface chemical kinetics decks (`.inp`, `.ck`, `.therm`).
 */
export const chemkinLanguage = language({
  name: "chemkin",
  fileExtensions: [".inp", ".ck", ".therm"],
  maturity: "beta",
  indexing: chemkinIndexing,
  lsp: {
    fileExtensions: [".inp", ".ck", ".therm"],
  },
  errorCodes: ChemkinErrorCode,
  extras: ($) => [/\s+/, $["Comment"]!],

  rules: {
    Deck: ($) =>
      repeat(
        choice($["ElementsSection"]!, $["SpeciesSection"]!, $["ThermoSection"]!, $["ReactionsSection"]!, $["Comment"]!),
      ),

    ElementsSection: ($) =>
      seq(
        semanticToken("keyword", choice("ELEMENTS", "ELEM")),
        repeat(choice($["ElementEntry"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    ElementEntry: ($) =>
      seq(
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        optional(seq("/", field("weight", $["NumberLiteral"]!), "/")),
      ),

    SpeciesSection: ($) =>
      seq(
        semanticToken("keyword", choice("SPECIES", "SPEC")),
        repeat(choice($["SpeciesEntry"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    SpeciesEntry: ($) => field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),

    ThermoSection: ($) =>
      seq(
        semanticToken("keyword", choice("THERMO", "THER")),
        optional(semanticToken("keyword", "ALL")),
        repeat(choice($["ThermoToken"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    ThermoToken: ($) => choice($["NumberLiteral"]!, $["Identifier"]!, "/"),

    ReactionsSection: ($) =>
      seq(
        semanticToken("keyword", choice("REACTIONS", "REAC")),
        repeat($["UnitKeyword"]!),
        repeat(choice($["ReactionAuxClause"]!, $["ReactionEntry"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    UnitKeyword: () =>
      semanticToken(
        "type",
        choice("CAL/MOLE", "KCAL/MOLE", "JOULES/MOLE", "KJOULES/MOLE", "KELVINS", "EVOLTS", "MOLES", "MOLECULES"),
      ),

    ReactionEntry: ($) =>
      seq(
        field("lhs", $["ReactionSide"]!),
        field("arrow", semanticToken("operator", choice("<=>", "=>", "="))),
        field("rhs", $["ReactionSide"]!),
        field("A", $["NumberLiteral"]!),
        field("b", $["NumberLiteral"]!),
        field("Ea", $["NumberLiteral"]!),
      ),

    ReactionSide: ($) =>
      seq(
        $["ReactionTerm"]!,
        repeat(choice(seq(semanticToken("operator", "+"), $["ReactionTerm"]!), $["FalloffCollider"]!)),
      ),

    ReactionTerm: ($) => choice($["Identifier"]!, seq($["NumberLiteral"]!, $["Identifier"]!)),

    FalloffCollider: ($) => seq("(", semanticToken("operator", "+"), $["Identifier"]!, ")"),

    ReactionAuxClause: ($) =>
      choice(
        semanticToken("keyword", "DUPLICATE"),
        semanticToken("keyword", "DUP"),
        seq(
          field("keyword", semanticToken("keyword", choice("LOW", "TROE", "SRI", "REV", "PLOG"))),
          "/",
          repeat($["NumberLiteral"]!),
          "/",
        ),
        seq(field("species", $["Identifier"]!), "/", field("efficiency", $["NumberLiteral"]!), "/"),
      ),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_*,-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    Comment: () => semanticToken("comment", /![^\r\n]*/),
  },
});

// Auto-register cleanroom CHEMKIN standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInChemkinLibrarySync();
