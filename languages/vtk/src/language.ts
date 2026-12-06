// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, repeat, semanticToken, seq } from "@modelscript/dsl";
import { VtkErrorCode } from "./errors.js";
import { vtkIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * Legacy ASCII VTK DataFiles (1993, Kitware).
 */
export const vtkLanguage = language({
  name: "vtk",
  fileExtensions: [".vtk"],
  maturity: "experimental",
  indexing: vtkIndexing,
  lsp: {
    fileExtensions: [".vtk"],
  },
  errorCodes: VtkErrorCode,

  extras: () => [/[ \t\r\n]+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["FormatStmt"]!,
          $["DatasetStmt"]!,
          $["DimensionsStmt"]!,
          $["OriginStmt"]!,
          $["SpacingStmt"]!,
          $["CoordsStmt"]!,
          $["PointsStmt"]!,
          $["TopologyStmt"]!,
          $["CellTypesStmt"]!,
          $["DataSectionStmt"]!,
          $["ScalarsStmt"]!,
          $["VectorsStmt"]!,
          $["LookupTableStmt"]!,
          $["NumberLiteral"]!,
          $["Identifier"]!,
          $["Comment"]!,
        ),
      ),

    FormatStmt: () => semanticToken("keyword", choice("ASCII", "BINARY")),

    DatasetStmt: ($) => seq(semanticToken("keyword", "DATASET"), field("datasetType", $["DatasetType"]!)),

    DatasetType: () =>
      semanticToken(
        "type",
        choice("STRUCTURED_POINTS", "STRUCTURED_GRID", "RECTILINEAR_GRID", "POLYDATA", "UNSTRUCTURED_GRID"),
      ),

    DimensionsStmt: ($) =>
      seq(
        semanticToken("keyword", "DIMENSIONS"),
        field("nx", $["NumberLiteral"]!),
        field("ny", $["NumberLiteral"]!),
        field("nz", $["NumberLiteral"]!),
      ),

    OriginStmt: ($) =>
      seq(
        semanticToken("keyword", "ORIGIN"),
        field("ox", $["NumberLiteral"]!),
        field("oy", $["NumberLiteral"]!),
        field("oz", $["NumberLiteral"]!),
      ),

    SpacingStmt: ($) =>
      seq(
        semanticToken("keyword", choice("SPACING", "ASPECT_RATIO")),
        field("sx", $["NumberLiteral"]!),
        field("sy", $["NumberLiteral"]!),
        field("sz", $["NumberLiteral"]!),
      ),

    CoordsStmt: ($) =>
      seq(
        semanticToken("keyword", choice("X_COORDINATES", "Y_COORDINATES", "Z_COORDINATES")),
        field("count", $["NumberLiteral"]!),
        field("dataType", $["DataType"]!),
      ),

    PointsStmt: ($) =>
      seq(semanticToken("keyword", "POINTS"), field("count", $["NumberLiteral"]!), field("dataType", $["DataType"]!)),

    TopologyStmt: ($) =>
      seq(
        semanticToken("keyword", choice("VERTICES", "LINES", "POLYGONS", "TRIANGLE_STRIPS", "CELLS")),
        field("count", $["NumberLiteral"]!),
        field("size", $["NumberLiteral"]!),
      ),

    CellTypesStmt: ($) => seq(semanticToken("keyword", "CELL_TYPES"), field("count", $["NumberLiteral"]!)),

    DataSectionStmt: ($) =>
      seq(semanticToken("keyword", choice("POINT_DATA", "CELL_DATA")), field("count", $["NumberLiteral"]!)),

    ScalarsStmt: ($) =>
      seq(
        semanticToken("keyword", "SCALARS"),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        field("dataType", $["DataType"]!),
      ),

    VectorsStmt: ($) =>
      seq(
        semanticToken("keyword", choice("VECTORS", "NORMALS")),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        field("dataType", $["DataType"]!),
      ),

    LookupTableStmt: ($) =>
      seq(semanticToken("keyword", "LOOKUP_TABLE"), field("tableName", semanticToken("variable", $["Identifier"]!))),

    DataType: () =>
      semanticToken(
        "type",
        choice(
          "float",
          "double",
          "int",
          "unsigned_int",
          "short",
          "unsigned_short",
          "char",
          "unsigned_char",
          "bit",
          "vtkIdType",
        ),
      ),

    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),
    Comment: () => semanticToken("comment", /#[^\r\n]*/),
  },
});
