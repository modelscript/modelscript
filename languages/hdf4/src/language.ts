// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInHdf4LibrarySync } from "./catalog/library-package-adapter.js";
import { Hdf4ErrorCode } from "./errors.js";
import { hdf4Indexing } from "./indexing.js";

/**
 * DSL language specification for NCSA HDF4 (.hdf, .h4, .hdf4, .eos).
 */
export const hdf4Language = language({
  name: "hdf4",
  fileExtensions: [".hdf", ".h4", ".hdf4", ".eos"],
  maturity: "beta",
  indexing: hdf4Indexing,
  lsp: {
    fileExtensions: [".hdf", ".h4", ".hdf4", ".eos"],
  },
  ui: {
    panels: [
      {
        id: "hdf4Viewer",
        viewType: "modelscript.hdf4Viewer",
        title: "HDF4 Hierarchy & SDS Heatmap Viewer",
        shortTitle: "HDF4",
        selector: ["*.hdf", "*.h4", "*.hdf4", "*.eos"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/Hdf4Panel.tsx",
        artifactViewTypes: ["hdf4", "hdf", "h4"],
      },
    ],
  },

  errorCodes: Hdf4ErrorCode,

  extras: ($) => [/\s+/, semanticToken("comment", $["Comment"]!)],

  rules: {
    Hdf4File: ($) =>
      seq(
        repeat(
          choice(
            $["Hdf4Header"]!,
            $["SdsBlock"]!,
            $["VgroupBlock"]!,
            $["VdataBlock"]!,
            $["Raster8Block"]!,
            $["PaletteBlock"]!,
            $["AttrStatement"]!,
          ),
        ),
        optional(semanticToken("keyword", "END")),
      ),

    Hdf4Header: ($) =>
      seq(
        semanticToken("keyword", "HDF4"),
        field("name", semanticToken("class", choice($["Identifier"]!, $["StringLiteral"]!), ["declaration"])),
        repeat($["KeyValue"]!),
      ),

    SdsBlock: ($) =>
      seq(
        semanticToken("keyword", "SDS"),
        field("name", semanticToken("class", choice($["Identifier"]!, $["StringLiteral"]!), ["declaration"])),
        repeat($["KeyValue"]!),
        repeat(choice($["DimStatement"]!, $["AttrStatement"]!, $["DataStatement"]!)),
        semanticToken("keyword", "END"),
      ),

    VgroupBlock: ($) =>
      seq(
        semanticToken("keyword", "VGROUP"),
        field("name", semanticToken("namespace", choice($["Identifier"]!, $["StringLiteral"]!), ["declaration"])),
        repeat($["KeyValue"]!),
        repeat(choice($["MemberStatement"]!, $["AttrStatement"]!)),
        semanticToken("keyword", "END"),
      ),

    VdataBlock: ($) =>
      seq(
        semanticToken("keyword", "VDATA"),
        field("name", semanticToken("class", choice($["Identifier"]!, $["StringLiteral"]!), ["declaration"])),
        repeat($["KeyValue"]!),
        repeat(choice($["FieldStatement"]!, $["AttrStatement"]!, $["DataStatement"]!)),
        semanticToken("keyword", "END"),
      ),

    Raster8Block: ($) =>
      seq(
        semanticToken("keyword", "RASTER8"),
        field("name", semanticToken("class", choice($["Identifier"]!, $["StringLiteral"]!), ["declaration"])),
        repeat($["KeyValue"]!),
        repeat(choice($["AttrStatement"]!, $["DataStatement"]!)),
        semanticToken("keyword", "END"),
      ),

    PaletteBlock: ($) =>
      seq(
        semanticToken("keyword", "PALETTE"),
        field("name", semanticToken("class", choice($["Identifier"]!, $["StringLiteral"]!), ["declaration"])),
        repeat($["KeyValue"]!),
        repeat($["DataStatement"]!),
        semanticToken("keyword", "END"),
      ),

    DimStatement: ($) =>
      seq(
        semanticToken("keyword", "DIM"),
        field("name", semanticToken("parameter", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("size", $["NumberLiteral"]!),
        repeat($["KeyValue"]!),
      ),

    FieldStatement: ($) =>
      seq(
        semanticToken("keyword", "FIELD"),
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", ":"),
        field("dataType", semanticToken("type", $["Identifier"]!)),
        optional(seq("[", $["NumberLiteral"]!, "]")),
      ),

    AttrStatement: ($) =>
      seq(
        semanticToken("keyword", "ATTR"),
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["ArrayLiteral"]!, $["Identifier"]!)),
      ),

    MemberStatement: ($) =>
      seq(
        semanticToken("keyword", "MEMBER"),
        field("kind", semanticToken("type", choice("SDS", "VGROUP", "VDATA", "RASTER8", "PALETTE", "TAGREF"))),
        field("name", choice($["Identifier"]!, $["StringLiteral"]!)),
        repeat($["KeyValue"]!),
      ),

    DataStatement: ($) =>
      seq(
        semanticToken("keyword", "DATA"),
        optional(semanticToken("operator", "=")),
        field("values", $["ArrayLiteral"]!),
      ),

    KeyValue: ($) =>
      seq(
        field("key", semanticToken("property", $["Identifier"]!)),
        semanticToken("operator", "="),
        field("value", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["ArrayLiteral"]!, $["Identifier"]!)),
      ),

    ArrayLiteral: ($) =>
      seq("[", repeat(seq(choice($["NumberLiteral"]!, $["StringLiteral"]!, $["Identifier"]!), optional(","))), "]"),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    Comment: () => semanticToken("comment", /#[^\r\n]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInHdf4LibrarySync();
