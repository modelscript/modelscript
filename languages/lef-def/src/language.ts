// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { LefDefErrorCode } from "./errors.js";
import { lefDefIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for Cadence LEF / DEF
 * (Library Exchange Format & Design Exchange Format, 1990s, Cadence Design Systems).
 */
export const lefDefLanguage = language({
  name: "lef-def",
  fileExtensions: [".lef", ".def"],
  maturity: "experimental",
  indexing: lefDefIndexing,
  lsp: {
    fileExtensions: [".lef", ".def"],
  },
  errorCodes: LefDefErrorCode,

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  rules: {
    Program: ($) => repeat($["TopStatement"]!),

    TopStatement: ($) =>
      choice(
        $["VersionStmt"]!,
        $["DesignStmt"]!,
        $["UnitsStmt"]!,
        $["DieAreaStmt"]!,
        $["LayerBlock"]!,
        $["ViaBlock"]!,
        $["SiteBlock"]!,
        $["MacroBlock"]!,
        $["ComponentsBlock"]!,
        $["PinsBlock"]!,
        $["NetsBlock"]!,
        $["EndStmt"]!,
      ),

    VersionStmt: ($) => seq(semanticToken("keyword", "VERSION"), field("version", $["NumberLiteral"]!), ";"),

    DesignStmt: ($) =>
      seq(
        semanticToken("keyword", "DESIGN"),
        field("name", semanticToken("namespace", $["Identifier"]!, ["declaration"])),
        ";",
      ),

    UnitsStmt: ($) =>
      seq(
        semanticToken("keyword", "UNITS"),
        choice(
          seq(semanticToken("keyword", "DISTANCE"), semanticToken("keyword", "MICRONS"), $["NumberLiteral"]!, ";"),
          seq(repeat($["UnitEntry"]!), semanticToken("keyword", "END"), semanticToken("keyword", "UNITS")),
        ),
      ),

    UnitEntry: ($) =>
      seq(
        semanticToken(
          "keyword",
          choice("DATABASE", "TIME", "CAPACITANCE", "RESISTANCE", "POWER", "CURRENT", "VOLTAGE"),
        ),
        $["Identifier"]!,
        $["NumberLiteral"]!,
        ";",
      ),

    DieAreaStmt: ($) => seq(semanticToken("keyword", "DIEAREA"), $["Point"]!, repeat($["Point"]!), ";"),

    LayerBlock: ($) =>
      seq(
        semanticToken("keyword", "LAYER"),
        field("name", semanticToken("type", $["Identifier"]!, ["declaration"])),
        repeat($["LayerProperty"]!),
        semanticToken("keyword", "END"),
        $["Identifier"]!,
      ),

    LayerProperty: ($) =>
      choice(
        seq(semanticToken("keyword", "TYPE"), $["Identifier"]!, ";"),
        seq(semanticToken("keyword", "DIRECTION"), $["Identifier"]!, ";"),
        seq(semanticToken("keyword", "WIDTH"), $["NumberLiteral"]!, ";"),
        seq(semanticToken("keyword", "PITCH"), $["NumberLiteral"]!, ";"),
        seq(semanticToken("keyword", "SPACING"), $["NumberLiteral"]!, ";"),
        seq(semanticToken("keyword", "OFFSET"), $["NumberLiteral"]!, ";"),
      ),

    ViaBlock: ($) =>
      seq(
        semanticToken("keyword", "VIA"),
        field("name", semanticToken("type", $["Identifier"]!, ["declaration"])),
        optional(semanticToken("keyword", "DEFAULT")),
        repeat($["ViaEntry"]!),
        semanticToken("keyword", "END"),
        $["Identifier"]!,
      ),

    ViaEntry: ($) =>
      choice(
        seq(semanticToken("keyword", "LAYER"), $["Identifier"]!, ";"),
        seq(
          semanticToken("keyword", "RECT"),
          $["NumberLiteral"]!,
          $["NumberLiteral"]!,
          $["NumberLiteral"]!,
          $["NumberLiteral"]!,
          ";",
        ),
      ),

    SiteBlock: ($) =>
      seq(
        semanticToken("keyword", "SITE"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        repeat($["SiteProperty"]!),
        semanticToken("keyword", "END"),
        $["Identifier"]!,
      ),

    SiteProperty: ($) =>
      choice(
        seq(semanticToken("keyword", "CLASS"), $["Identifier"]!, ";"),
        seq(semanticToken("keyword", "SYMMETRY"), repeat($["Identifier"]!), ";"),
        seq(
          semanticToken("keyword", "SIZE"),
          $["NumberLiteral"]!,
          semanticToken("keyword", "BY"),
          $["NumberLiteral"]!,
          ";",
        ),
      ),

    MacroBlock: ($) =>
      seq(
        semanticToken("keyword", "MACRO"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        repeat($["MacroItem"]!),
        semanticToken("keyword", "END"),
        $["Identifier"]!,
      ),

    MacroItem: ($) =>
      choice(
        seq(semanticToken("keyword", "CLASS"), $["Identifier"]!, ";"),
        seq(semanticToken("keyword", "ORIGIN"), $["NumberLiteral"]!, $["NumberLiteral"]!, ";"),
        seq(
          semanticToken("keyword", "SIZE"),
          $["NumberLiteral"]!,
          semanticToken("keyword", "BY"),
          $["NumberLiteral"]!,
          ";",
        ),
        seq(semanticToken("keyword", "SYMMETRY"), repeat($["Identifier"]!), ";"),
        seq(semanticToken("keyword", "SITE"), $["Identifier"]!, ";"),
        $["MacroPinBlock"]!,
        $["MacroObsBlock"]!,
      ),

    MacroPinBlock: ($) =>
      seq(
        semanticToken("keyword", "PIN"),
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        repeat($["PinItem"]!),
        semanticToken("keyword", "END"),
        $["Identifier"]!,
      ),

    PinItem: ($) =>
      choice(
        seq(semanticToken("keyword", "DIRECTION"), $["Identifier"]!, ";"),
        seq(semanticToken("keyword", "USE"), $["Identifier"]!, ";"),
        seq(semanticToken("keyword", "SHAPE"), $["Identifier"]!, ";"),
        $["PortBlock"]!,
      ),

    PortBlock: ($) =>
      seq(semanticToken("keyword", "PORT"), repeat($["GeometryItem"]!), semanticToken("keyword", "END")),

    MacroObsBlock: ($) =>
      seq(semanticToken("keyword", "OBS"), repeat($["GeometryItem"]!), semanticToken("keyword", "END")),

    GeometryItem: ($) =>
      choice(
        seq(semanticToken("keyword", "LAYER"), $["Identifier"]!, ";"),
        seq(
          semanticToken("keyword", "RECT"),
          $["NumberLiteral"]!,
          $["NumberLiteral"]!,
          $["NumberLiteral"]!,
          $["NumberLiteral"]!,
          ";",
        ),
      ),

    ComponentsBlock: ($) =>
      seq(
        semanticToken("keyword", "COMPONENTS"),
        $["NumberLiteral"]!,
        ";",
        repeat($["ComponentItem"]!),
        semanticToken("keyword", "END"),
        semanticToken("keyword", "COMPONENTS"),
      ),

    ComponentItem: ($) =>
      seq(
        "-",
        field("instance", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        field("macro", semanticToken("class", $["Identifier"]!)),
        repeat($["ComponentModifier"]!),
        ";",
      ),

    ComponentModifier: ($) =>
      seq(
        "+",
        choice(
          seq(semanticToken("keyword", choice("PLACED", "FIXED", "COVER")), $["Point"]!, $["Identifier"]!),
          semanticToken("keyword", "UNPLACED"),
        ),
      ),

    PinsBlock: ($) =>
      seq(
        semanticToken("keyword", "PINS"),
        $["NumberLiteral"]!,
        ";",
        repeat($["DefPinItem"]!),
        semanticToken("keyword", "END"),
        semanticToken("keyword", "PINS"),
      ),

    DefPinItem: ($) =>
      seq(
        "-",
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        repeat($["DefPinModifier"]!),
        ";",
      ),

    DefPinModifier: ($) =>
      seq(
        "+",
        choice(
          seq(semanticToken("keyword", "NET"), $["Identifier"]!),
          seq(semanticToken("keyword", "DIRECTION"), $["Identifier"]!),
          seq(semanticToken("keyword", "USE"), $["Identifier"]!),
          seq(semanticToken("keyword", "LAYER"), $["Identifier"]!, $["Point"]!, $["Point"]!),
          seq(semanticToken("keyword", choice("PLACED", "FIXED", "COVER")), $["Point"]!, $["Identifier"]!),
        ),
      ),

    NetsBlock: ($) =>
      seq(
        semanticToken("keyword", "NETS"),
        $["NumberLiteral"]!,
        ";",
        repeat($["NetItem"]!),
        semanticToken("keyword", "END"),
        semanticToken("keyword", "NETS"),
      ),

    NetItem: ($) =>
      seq(
        "-",
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        repeat($["NetTerm"]!),
        optional(seq("+", semanticToken("keyword", "USE"), $["Identifier"]!)),
        ";",
      ),

    NetTerm: ($) => seq("(", $["Identifier"]!, $["Identifier"]!, ")"),

    EndStmt: () => seq(semanticToken("keyword", "END"), semanticToken("keyword", choice("LIBRARY", "DESIGN"))),

    Point: ($) => seq("(", $["NumberLiteral"]!, $["NumberLiteral"]!, ")"),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_/.$<>[\]]*/),

    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),

    Comment: () => semanticToken("comment", /#[^\r\n]*/),
  },
});
