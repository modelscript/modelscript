// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInNetcdfLibrarySync } from "./catalog/library-package-adapter.js";
import { NetcdfErrorCode } from "./errors.js";
import { netcdfIndexing } from "./indexing.js";

/**
 * DSL language specification for Unidata NetCDF Classic v1/v2 & CDL (.cdl, .nc, .cdf).
 */
export const netcdfLanguage = language({
  name: "netcdf",
  fileExtensions: [".cdl", ".nc", ".cdf"],
  maturity: "beta",
  indexing: netcdfIndexing,
  lsp: {
    fileExtensions: [".cdl", ".nc", ".cdf"],
  },
  ui: {
    panels: [
      {
        id: "netcdfViewer",
        viewType: "modelscript.netcdfViewer",
        title: "NetCDF Classic & CDL Heatmap Inspector",
        shortTitle: "NetCDF",
        selector: ["*.cdl", "*.nc", "*.cdf"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/NetcdfPanel.tsx",
        artifactViewTypes: ["netcdf", "cdl"],
      },
    ],
  },

  errorCodes: NetcdfErrorCode,

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  conflicts: ($) => [[$["VariablesSection"]!, $["GlobalAttribute"]!]],

  rules: {
    NetcdfDocument: ($) =>
      seq(
        semanticToken("keyword", "netcdf"),
        semanticToken("namespace", field("name", $["Identifier"]!), ["declaration"]),
        "{",
        repeat(choice($["DimensionsSection"]!, $["VariablesSection"]!, $["DataSection"]!, $["GlobalAttribute"]!)),
        "}",
      ),

    DimensionsSection: ($) => seq(semanticToken("keyword", "dimensions:"), repeat($["DimensionDecl"]!)),

    DimensionDecl: ($) =>
      seq(
        semanticToken("property", field("name", $["Identifier"]!), ["declaration"]),
        semanticToken("operator", "="),
        field("size", choice(semanticToken("keyword", "UNLIMITED"), $["NumberLiteral"]!)),
        ";",
      ),

    VariablesSection: ($) =>
      seq(
        semanticToken("keyword", "variables:"),
        repeat(choice($["VariableDecl"]!, $["VariableAttribute"]!, $["GlobalAttribute"]!)),
      ),

    VariableDecl: ($) =>
      seq(
        field("type", $["DataType"]!),
        semanticToken("variable", field("name", $["Identifier"]!), ["declaration"]),
        optional($["DimensionList"]!),
        ";",
      ),

    DimensionList: ($) => seq("(", $["Identifier"]!, repeat(seq(",", $["Identifier"]!)), ")"),

    VariableAttribute: ($) =>
      seq(
        field("variable", $["Identifier"]!),
        ":",
        semanticToken("property", field("attribute", $["Identifier"]!)),
        semanticToken("operator", "="),
        $["ValueList"]!,
        ";",
      ),

    GlobalAttribute: ($) =>
      seq(
        ":",
        semanticToken("property", field("attribute", $["Identifier"]!)),
        semanticToken("operator", "="),
        $["ValueList"]!,
        ";",
      ),

    DataSection: ($) => seq(semanticToken("keyword", "data:"), repeat($["DataAssignment"]!)),

    DataAssignment: ($) =>
      seq(field("variable", $["Identifier"]!), semanticToken("operator", "="), $["ValueList"]!, ";"),

    ValueList: ($) => seq($["ValueAtom"]!, repeat(seq(",", $["ValueAtom"]!))),

    ValueAtom: ($) =>
      choice($["NumberLiteral"]!, $["StringLiteral"]!, semanticToken("keyword", choice("_", "NaN", "Inf"))),

    DataType: () => semanticToken("type", choice("byte", "char", "short", "int", "long", "float", "double")),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[bBsSlLfFdD]?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    Comment: () => semanticToken("comment", /(?:\/\/[^\n]*|\/\*([^*]|\*+[^*/])*\*+\/)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInNetcdfLibrarySync();
