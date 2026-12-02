// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInDxfLibrarySync } from "./catalog/library-package-adapter.js";
import { DxfErrorCode } from "./errors.js";
import { dxfIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` language specification for AutoCAD DXF (.dxf).
 *
 * Compiles to a native WebAssembly GLR parser (`dist/parser.wasm`) supporting
 * DXF group-code/value pairs across `HEADER`, `TABLES` (`LAYER`), `BLOCKS`
 * (`BLOCK`/`ENDBLK`), `ENTITIES` (`LINE`, `ARC`, `CIRCLE`, `LWPOLYLINE`,
 * `POLYLINE`/`VERTEX`/`SEQEND`, `SPLINE`, `ELLIPSE`, `3DFACE`, `POINT`, `TEXT`,
 * `INSERT`), `OBJECTS`, and `EOF`.
 */
export const dxfLanguage = language({
  name: "dxf",
  fileExtensions: [".dxf"],
  maturity: "beta",
  indexing: dxfIndexing,
  lsp: {
    fileExtensions: [".dxf"],
  },
  errorCodes: DxfErrorCode,

  extras: () => [/\s+/],

  conflicts: ($) => [
    [$["EntityRecord"]!, $["GroupCode"]!, $["NonZeroCode"]!],
    [$["LayerRecord"]!, $["GroupCode"]!, $["NonZeroCode"]!],
    [$["BlockDef"]!, $["GroupCode"]!, $["NonZeroCode"]!],
    [$["PolylineSequence"]!, $["GroupCode"]!, $["NonZeroCode"]!],
  ],

  rules: {
    Document: ($) => seq(repeat($["Section"]!), optional($["EofMarker"]!)),

    EofMarker: () => seq(semanticToken("property", "0"), semanticToken("keyword", "EOF")),

    Section: ($) =>
      seq(
        semanticToken("property", "0"),
        semanticToken("keyword", "SECTION"),
        semanticToken("property", "2"),
        field("name", $["SectionName"]!),
        repeat($["SectionItem"]!),
        semanticToken("property", "0"),
        semanticToken("keyword", "ENDSEC"),
      ),

    SectionName: () =>
      semanticToken(
        "namespace",
        choice("HEADER", "CLASSES", "TABLES", "BLOCKS", "ENTITIES", "OBJECTS", "THUMBNAILIMAGE"),
      ),

    SectionItem: ($) =>
      choice($["TableBlock"]!, $["BlockDef"]!, $["PolylineSequence"]!, $["EntityRecord"]!, $["GroupPair"]!),

    TableBlock: ($) =>
      seq(
        semanticToken("property", "0"),
        semanticToken("keyword", "TABLE"),
        repeat(choice($["LayerRecord"]!, $["GroupPair"]!)),
        semanticToken("property", "0"),
        semanticToken("keyword", "ENDTAB"),
      ),

    LayerRecord: ($) => seq(semanticToken("property", "0"), semanticToken("class", "LAYER"), repeat($["GroupPair"]!)),

    BlockDef: ($) =>
      seq(
        semanticToken("property", "0"),
        semanticToken("keyword", "BLOCK"),
        repeat($["GroupPair"]!),
        repeat(choice($["PolylineSequence"]!, $["EntityRecord"]!)),
        semanticToken("property", "0"),
        semanticToken("keyword", "ENDBLK"),
        repeat($["GroupPair"]!),
      ),

    PolylineSequence: ($) =>
      seq(
        semanticToken("property", "0"),
        semanticToken("class", "POLYLINE"),
        repeat($["GroupPair"]!),
        repeat($["VertexRecord"]!),
        semanticToken("property", "0"),
        semanticToken("keyword", "SEQEND"),
        repeat($["GroupPair"]!),
      ),

    VertexRecord: ($) => seq(semanticToken("property", "0"), semanticToken("class", "VERTEX"), repeat($["GroupPair"]!)),

    EntityRecord: ($) =>
      seq(semanticToken("property", "0"), field("entityType", $["EntityType"]!), repeat($["GroupPair"]!)),

    EntityType: () =>
      semanticToken(
        "type",
        choice(
          "LINE",
          "ARC",
          "CIRCLE",
          "LWPOLYLINE",
          "SPLINE",
          "ELLIPSE",
          "3DFACE",
          "POINT",
          "TEXT",
          "MTEXT",
          "INSERT",
        ),
      ),

    GroupPair: ($) => seq(field("code", $["GroupCode"]!), field("value", $["GroupValue"]!)),

    GroupCode: ($) => semanticToken("property", choice("2", $["NonZeroCode"]!)),

    GroupValue: ($) =>
      choice(
        semanticToken("number", "0"),
        semanticToken("number", "2"),
        $["NonZeroCode"]!,
        $["FloatLiteral"]!,
        $["HeaderVarName"]!,
        $["SectionName"]!,
        $["EntityType"]!,
        semanticToken("class", "LAYER"),
        $["Identifier"]!,
      ),

    NonZeroCode: () => semanticToken("number", /-?[1-9][0-9]*/),
    FloatLiteral: () => semanticToken("number", /[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?|[+-]?\d+[eE][+-]?\d+/),
    HeaderVarName: () => semanticToken("macro", /\$[A-Za-z_][A-Za-z0-9_]*/),
    Identifier: () => semanticToken("variable", /[A-Za-z_*][A-Za-z0-9_.\-/]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInDxfLibrarySync();
