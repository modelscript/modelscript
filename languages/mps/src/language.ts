// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { MpsErrorCode } from "./errors.js";
import { mpsIndexing } from "./indexing.js";

/**
 * Declarative @modelscript/dsl grammar for IBM MPS (Mathematical Programming System) format.
 *
 * Covers both fixed-column (80-col) and free-format MPS:
 * NAME, OBJSENSE (MIN/MAX), ROWS (N/L/G/E), COLUMNS (+ 'MARKER' 'INTORG'/'INTEND'),
 * RHS, RANGES, BOUNDS (LO/UP/FX/FR/MI/PL/BV/LI/UI), QUADOBJ/QMATRIX, ENDATA, and * comments.
 */
export const mpsLanguage = language({
  name: "mps",
  fileExtensions: [".mps", ".qps"],
  maturity: "beta",
  indexing: mpsIndexing,
  lsp: {
    fileExtensions: [".mps", ".qps"],
  },
  errorCodes: MpsErrorCode,

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  conflicts: ($) => [[$["_OptSecondPair"]!, $["Identifier"]!]],

  rules: {
    MpsDeck: ($) =>
      seq(
        optional($["NameCard"]!),
        repeat(
          choice(
            $["ObjSenseSection"]!,
            $["RowsSection"]!,
            $["ColumnsSection"]!,
            $["RhsSection"]!,
            $["RangesSection"]!,
            $["BoundsSection"]!,
            $["QuadObjSection"]!,
          ),
        ),
        optional($["EndataCard"]!),
      ),

    NameCard: ($) =>
      seq(
        semanticToken("keyword", "NAME"),
        optional(semanticToken("class", field("name", $["Identifier"]!), ["declaration"])),
      ),

    ObjSenseSection: () =>
      seq(
        semanticToken("keyword", "OBJSENSE"),
        field("sense", semanticToken("keyword", choice("MIN", "MAX", "MINIMIZE", "MAXIMIZE"))),
      ),

    RowsSection: ($) => seq(semanticToken("keyword", "ROWS"), repeat($["RowCard"]!)),

    RowCard: ($) =>
      seq(
        field("rowType", semanticToken("type", choice("N", "L", "G", "E"))),
        semanticToken("variable", field("name", $["Identifier"]!), ["declaration"]),
      ),

    ColumnsSection: ($) => seq(semanticToken("keyword", "COLUMNS"), repeat(choice($["MarkerCard"]!, $["ColumnCard"]!))),

    MarkerCard: ($) =>
      seq(
        semanticToken("variable", field("markerName", $["Identifier"]!)),
        semanticToken("macro", "'MARKER'"),
        field("markerType", semanticToken("keyword", choice("'INTORG'", "'INTEND'"))),
      ),

    _OptSecondPair: ($) => optional(seq(field("row2", $["Identifier"]!), field("value2", $["NumberLiteral"]!))),

    ColumnCard: ($) =>
      seq(
        field("column", $["Identifier"]!),
        field("row1", $["Identifier"]!),
        field("value1", $["NumberLiteral"]!),
        $["_OptSecondPair"]!,
      ),

    RhsSection: ($) => seq(semanticToken("keyword", "RHS"), repeat($["RhsCard"]!)),

    RhsCard: ($) =>
      seq(
        field("rhsName", $["Identifier"]!),
        field("row1", $["Identifier"]!),
        field("value1", $["NumberLiteral"]!),
        $["_OptSecondPair"]!,
      ),

    RangesSection: ($) => seq(semanticToken("keyword", "RANGES"), repeat($["RangeCard"]!)),

    RangeCard: ($) =>
      seq(
        field("rangeName", $["Identifier"]!),
        field("row1", $["Identifier"]!),
        field("value1", $["NumberLiteral"]!),
        $["_OptSecondPair"]!,
      ),

    BoundsSection: ($) => seq(semanticToken("keyword", "BOUNDS"), repeat($["BoundCard"]!)),

    BoundCard: ($) =>
      seq(
        field("boundType", semanticToken("type", choice("LO", "UP", "FX", "FR", "MI", "PL", "BV", "LI", "UI"))),
        field("boundName", $["Identifier"]!),
        field("column", $["Identifier"]!),
        optional(field("value", $["NumberLiteral"]!)),
      ),

    QuadObjSection: ($) => seq(semanticToken("keyword", choice("QUADOBJ", "QMATRIX")), repeat($["QuadCard"]!)),

    QuadCard: ($) =>
      seq(field("col1", $["Identifier"]!), field("col2", $["Identifier"]!), field("value", $["NumberLiteral"]!)),

    EndataCard: () => semanticToken("keyword", "ENDATA"),

    Identifier: () => semanticToken("variable", /[A-Za-z_$.@#][A-Za-z0-9_$.@#()[\]:/-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    Comment: () => semanticToken("comment", /\*[^\r\n]*/),
  },
});
