// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInMcnpLibrarySync } from "./catalog/library-package-adapter.js";
import { McnpErrorCode } from "./errors.js";
import { mcnpIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` language specification for MCNP
 * (Los Alamos Monte Carlo N-Particle Transport Deck).
 */
export const mcnpLanguage = language({
  name: "mcnp",
  fileExtensions: [".mcnp", ".mcnp5", ".mcnp6", ".i", ".inp"],
  maturity: "beta",
  indexing: mcnpIndexing,
  lsp: {
    fileExtensions: [".mcnp", ".mcnp5", ".mcnp6", ".i", ".inp"],
  },
  errorCodes: McnpErrorCode,

  conflicts: ($) => [[$["SurfaceCard"]!, $["PositiveInt"]!]],

  extras: () => [/\s+/],

  rules: {
    Deck: ($) => repeat(choice($["CellCard"]!, $["SurfaceCard"]!, $["DataCard"]!, $["Comment"]!)),

    CellCard: ($) =>
      seq(
        field("id", semanticToken("number", $["PositiveInt"]!, ["declaration"])),
        field("material", $["NonNegInt"]!),
        optional(field("density", $["NumberLiteral"]!)),
        field("csg", $["CsgExpr"]!),
        repeat($["CellParam"]!),
      ),

    CsgExpr: ($) =>
      seq($["CsgTerm"]!, repeat(choice(seq(semanticToken("operator", ":"), $["CsgTerm"]!), $["CsgTerm"]!))),

    CsgTerm: ($) =>
      choice(
        seq(semanticToken("operator", "#"), $["PositiveInt"]!),
        seq(semanticToken("operator", "#"), "(", $["CsgExpr"]!, ")"),
        seq("(", $["CsgExpr"]!, ")"),
        $["SignedSurfaceId"]!,
      ),

    CellParam: ($) =>
      choice(
        seq(
          semanticToken("parameter", choice("IMP:N", "IMP:P", "IMP:E", "IMP:N,P", "imp:n", "imp:p")),
          optional(semanticToken("operator", "=")),
          $["NumberLiteral"]!,
        ),
        seq(
          semanticToken("parameter", choice("VOL", "vol")),
          optional(semanticToken("operator", "=")),
          $["NumberLiteral"]!,
        ),
        seq(semanticToken("parameter", choice("U", "u")), optional(semanticToken("operator", "=")), $["NonNegInt"]!),
        seq(
          semanticToken("parameter", choice("FILL", "fill")),
          optional(semanticToken("operator", "=")),
          $["NonNegInt"]!,
        ),
        seq(
          semanticToken("parameter", choice("TMP", "tmp")),
          optional(semanticToken("operator", "=")),
          $["NumberLiteral"]!,
        ),
        seq(
          semanticToken("parameter", choice("TRCL", "trcl")),
          optional(semanticToken("operator", "=")),
          $["NonNegInt"]!,
        ),
      ),

    SurfaceCard: ($) =>
      seq(
        optional(semanticToken("operator", choice("*", "+"))),
        field("id", semanticToken("number", $["PositiveInt"]!, ["declaration"])),
        field("mnemonic", $["SurfaceMnemonic"]!),
        repeat($["NumberLiteral"]!),
      ),

    SurfaceMnemonic: () =>
      semanticToken(
        "type",
        choice(
          "C/X",
          "C/Y",
          "C/Z",
          "K/X",
          "K/Y",
          "K/Z",
          "PX",
          "PY",
          "PZ",
          "SO",
          "SX",
          "SY",
          "SZ",
          "CX",
          "CY",
          "CZ",
          "KX",
          "KY",
          "KZ",
          "GQ",
          "RPP",
          "RCC",
          "SPH",
          "P",
          "S",
        ),
      ),

    DataCard: ($) =>
      choice(
        $["ModeCard"]!,
        $["MaterialCard"]!,
        $["ThermalCard"]!,
        $["SdefCard"]!,
        $["KcodeCard"]!,
        $["KsrcCard"]!,
        $["TallyCard"]!,
        $["NpsCard"]!,
        $["PhysCard"]!,
      ),

    ModeCard: () =>
      seq(
        semanticToken("keyword", choice("MODE", "mode")),
        repeat(semanticToken("enumMember", choice("N", "P", "E", "n", "p", "e"))),
      ),

    MaterialCard: ($) => seq(field("id", $["MaterialId"]!), repeat(seq($["Zaid"]!, $["NumberLiteral"]!))),

    ThermalCard: ($) => seq(field("id", $["ThermalId"]!), repeat($["Identifier"]!)),

    SdefCard: ($) => seq(semanticToken("keyword", choice("SDEF", "sdef")), repeat($["SdefParam"]!)),

    SdefParam: ($) =>
      seq(
        field("key", semanticToken("parameter", choice("POS", "VEC", "DIR", "ERG", "PAR", "RAD", "CEL"))),
        semanticToken("operator", "="),
        repeat(choice($["NumberLiteral"]!, $["Identifier"]!)),
      ),

    KcodeCard: ($) =>
      seq(
        semanticToken("keyword", choice("KCODE", "kcode")),
        field("nsrck", $["NumberLiteral"]!),
        field("rkk", $["NumberLiteral"]!),
        field("ikz", $["NumberLiteral"]!),
        field("kct", $["NumberLiteral"]!),
      ),

    KsrcCard: ($) => seq(semanticToken("keyword", choice("KSRC", "ksrc")), repeat($["NumberLiteral"]!)),

    TallyCard: ($) => seq(field("id", $["TallyId"]!), repeat($["NumberLiteral"]!)),

    NpsCard: ($) => seq(semanticToken("keyword", choice("NPS", "nps")), field("count", $["NumberLiteral"]!)),

    PhysCard: ($) =>
      seq(semanticToken("keyword", choice("PHYS:N", "PHYS:P", "PHYS:E", "PHYS")), repeat($["NumberLiteral"]!)),

    MaterialId: () => semanticToken("class", /[Mm]\d+/, ["declaration"]),
    ThermalId: () => semanticToken("class", /[Mm][Tt]\d+/, ["declaration"]),
    TallyId: () => semanticToken("function", /[Ff]\d+(?::[NnPpEe](?:,[NnPpEe])*)?/, ["declaration"]),
    Zaid: () => semanticToken("enumMember", /\d{4,6}(?:\.\d{2}[A-Za-z])?/),
    SignedSurfaceId: () => semanticToken("number", /[+-]?\d+/),
    PositiveInt: () => semanticToken("number", /[1-9]\d*/),
    NonNegInt: () => semanticToken("number", /\d+/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.]*/),
    Comment: () => semanticToken("comment", /(?:[cC][ \t][^\n]*|\$[^\n]*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInMcnpLibrarySync();
