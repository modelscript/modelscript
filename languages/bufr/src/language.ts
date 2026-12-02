// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInBufrLibrarySync } from "./catalog/library-package-adapter.js";
import { BufrErrorCode } from "./errors.js";
import { bufrIndexing } from "./indexing.js";

/**
 * DSL language specification for WMO BUFR (FM 94 BUFR — Binary Universal Form
 * for the Representation of Meteorological Data, 1988).
 */
export const bufrLanguage = language({
  name: "bufr",
  fileExtensions: [".bufr", ".bfr", ".bufr.txt"],
  maturity: "beta",
  indexing: bufrIndexing,
  lsp: {
    fileExtensions: [".bufr", ".bfr", ".bufr.txt"],
  },
  ui: {
    panels: [
      {
        id: "bufrSounding",
        viewType: "modelscript.bufrSounding",
        title: "WMO BUFR Sounding & Station Viewer",
        shortTitle: "BUFR",
        selector: ["*.bufr", "*.bfr", "*.bufr.txt"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/BufrPanel.tsx",
        artifactViewTypes: ["bufr", "bfr"],
      },
    ],
  },

  errorCodes: BufrErrorCode,

  rules: {
    BufrDocument: ($) =>
      repeat(
        choice(
          $["BufrHeader"]!,
          $["SectionHeader"]!,
          $["DescriptorsHeader"]!,
          $["TableBHeader"]!,
          $["TableDHeader"]!,
          $["TableDEntry"]!,
          $["SubsetHeader"]!,
          $["ObservationAssignment"]!,
          $["Assignment"]!,
          $["Descriptor"]!,
          $["EndMarker"]!,
        ),
      ),

    BufrHeader: ($) =>
      seq(
        semanticToken("keyword", "BUFR"),
        optional(seq(semanticToken("keyword", "EDITION"), field("edition", $["NumberLiteral"]!))),
        optional(
          seq(
            semanticToken("keyword", "NAME"),
            field("name", semanticToken("namespace", $["Identifier"]!, ["declaration"])),
          ),
        ),
      ),

    SectionHeader: ($) => seq(semanticToken("keyword", "SECTION"), field("number", $["NumberLiteral"]!)),

    DescriptorsHeader: () => seq(semanticToken("keyword", "DESCRIPTORS"), optional(":")),

    TableBHeader: () => semanticToken("keyword", "TABLE_B"),

    TableDHeader: () => semanticToken("keyword", "TABLE_D"),

    TableDEntry: ($) =>
      seq(
        field("descriptor", $["Descriptor"]!),
        semanticToken("operator", "="),
        "[",
        repeat(seq($["Descriptor"]!, optional(","))),
        "]",
        optional($["StringLiteral"]!),
      ),

    SubsetHeader: ($) =>
      seq(semanticToken("keyword", "SUBSET"), optional(field("index", $["NumberLiteral"]!)), optional(":")),

    ObservationAssignment: ($) =>
      seq(
        field("descriptor", $["Descriptor"]!),
        semanticToken("operator", "="),
        field("value", choice($["NumberLiteral"]!, $["StringLiteral"]!, $["Identifier"]!)),
      ),

    Assignment: ($) =>
      seq(
        field("key", semanticToken("property", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", choice($["NumberLiteral"]!, $["StringLiteral"]!, $["BooleanLiteral"]!, $["Identifier"]!)),
      ),

    EndMarker: () => semanticToken("keyword", "7777"),

    Descriptor: () => semanticToken("type", /[0-9]+-[0-9]+-[0-9]+/),
    BooleanLiteral: () => semanticToken("keyword", choice("true", "false", "TRUE", "FALSE")),
    NumberLiteral: () => semanticToken("number", /-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /"([^"\\]|\\.)*"/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),
    Comment: () => semanticToken("comment", /#[^\r\n]*/),
  },

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],
});

registerBuiltInBufrLibrarySync();
