// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInGdsiiLibrarySync } from "./catalog/library-package-adapter.js";
import { GdsiiErrorCode } from "./errors.js";
import { gdsiiIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for GDSII GDT / ASCII Stream Format.
 */
export const gdsiiLanguage = language({
  name: "gdsii",
  fileExtensions: [".gds", ".gds2", ".gdsii", ".gdt"],
  maturity: "beta",
  indexing: gdsiiIndexing,
  lsp: {
    fileExtensions: [".gds", ".gds2", ".gdsii", ".gdt"],
  },
  errorCodes: GdsiiErrorCode,
  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  rules: {
    Library: ($) =>
      seq(
        optional($["HeaderRecord"]!),
        optional($["BgnlibRecord"]!),
        optional($["LibnameRecord"]!),
        optional($["UnitsRecord"]!),
        repeat($["Structure"]!),
        optional(semanticToken("keyword", "ENDLIB")),
      ),

    HeaderRecord: ($) => seq(semanticToken("keyword", "HEADER"), field("version", $["NumberLiteral"]!)),

    BgnlibRecord: ($) => seq(semanticToken("keyword", "BGNLIB"), repeat($["NumberLiteral"]!)),

    LibnameRecord: ($) =>
      seq(
        semanticToken("keyword", "LIBNAME"),
        field("name", semanticToken("namespace", choice($["Identifier"]!, $["StringLiteral"]!), ["declaration"])),
      ),

    UnitsRecord: ($) =>
      seq(
        semanticToken("keyword", "UNITS"),
        field("dbUnitInUserUnits", $["NumberLiteral"]!),
        field("dbUnitInMeters", $["NumberLiteral"]!),
      ),

    Structure: ($) =>
      seq(
        semanticToken("keyword", "BGNSTR"),
        repeat($["NumberLiteral"]!),
        optional($["StrnameRecord"]!),
        repeat($["Element"]!),
        semanticToken("keyword", "ENDSTR"),
      ),

    StrnameRecord: ($) =>
      seq(
        semanticToken("keyword", "STRNAME"),
        field("name", semanticToken("class", choice($["Identifier"]!, $["StringLiteral"]!), ["declaration"])),
      ),

    Element: ($) =>
      choice($["BoundaryElement"]!, $["PathElement"]!, $["SrefElement"]!, $["ArefElement"]!, $["TextElement"]!),

    BoundaryElement: ($) =>
      seq(
        semanticToken("keyword", "BOUNDARY"),
        repeat(choice($["LayerRecord"]!, $["DatatypeRecord"]!, $["XyRecord"]!)),
        semanticToken("keyword", "ENDEL"),
      ),

    PathElement: ($) =>
      seq(
        semanticToken("keyword", "PATH"),
        repeat(
          choice($["LayerRecord"]!, $["DatatypeRecord"]!, $["PathtypeRecord"]!, $["WidthRecord"]!, $["XyRecord"]!),
        ),
        semanticToken("keyword", "ENDEL"),
      ),

    SrefElement: ($) =>
      seq(
        semanticToken("keyword", "SREF"),
        repeat(choice($["SnameRecord"]!, $["StransRecord"]!, $["MagRecord"]!, $["AngleRecord"]!, $["XyRecord"]!)),
        semanticToken("keyword", "ENDEL"),
      ),

    ArefElement: ($) =>
      seq(
        semanticToken("keyword", "AREF"),
        repeat(
          choice(
            $["SnameRecord"]!,
            $["StransRecord"]!,
            $["MagRecord"]!,
            $["AngleRecord"]!,
            $["ColrowRecord"]!,
            $["XyRecord"]!,
          ),
        ),
        semanticToken("keyword", "ENDEL"),
      ),

    TextElement: ($) =>
      seq(
        semanticToken("keyword", "TEXT"),
        repeat(
          choice(
            $["LayerRecord"]!,
            $["TexttypeRecord"]!,
            $["StransRecord"]!,
            $["MagRecord"]!,
            $["AngleRecord"]!,
            $["XyRecord"]!,
            $["StringRecord"]!,
          ),
        ),
        semanticToken("keyword", "ENDEL"),
      ),

    LayerRecord: ($) => seq(semanticToken("keyword", "LAYER"), field("layer", $["NumberLiteral"]!)),
    DatatypeRecord: ($) => seq(semanticToken("keyword", "DATATYPE"), field("datatype", $["NumberLiteral"]!)),
    TexttypeRecord: ($) => seq(semanticToken("keyword", "TEXTTYPE"), field("texttype", $["NumberLiteral"]!)),
    PathtypeRecord: ($) => seq(semanticToken("keyword", "PATHTYPE"), field("pathtype", $["NumberLiteral"]!)),
    WidthRecord: ($) => seq(semanticToken("keyword", "WIDTH"), field("width", $["NumberLiteral"]!)),
    SnameRecord: ($) =>
      seq(
        semanticToken("keyword", "SNAME"),
        field("sname", semanticToken("class", choice($["Identifier"]!, $["StringLiteral"]!))),
      ),
    StransRecord: ($) => seq(semanticToken("keyword", "STRANS"), field("flags", $["NumberLiteral"]!)),
    MagRecord: ($) => seq(semanticToken("keyword", "MAG"), field("mag", $["NumberLiteral"]!)),
    AngleRecord: ($) => seq(semanticToken("keyword", "ANGLE"), field("angle", $["NumberLiteral"]!)),
    ColrowRecord: ($) =>
      seq(
        semanticToken("keyword", "COLROW"),
        field("columns", $["NumberLiteral"]!),
        field("rows", $["NumberLiteral"]!),
      ),
    StringRecord: ($) =>
      seq(semanticToken("keyword", "STRING"), field("text", choice($["StringLiteral"]!, $["Identifier"]!))),
    XyRecord: ($) => seq(semanticToken("keyword", "XY"), repeat($["CoordPair"]!)),
    CoordPair: ($) =>
      seq($["NumberLiteral"]!, optional(semanticToken("operator", choice(":", ","))), $["NumberLiteral"]!),

    Identifier: () => semanticToken("variable", /[A-Za-z_$][A-Za-z0-9_$.-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    Comment: () => semanticToken("comment", /(?:#|\/\/)[^\r\n]*/),
  },
});

registerBuiltInGdsiiLibrarySync();
