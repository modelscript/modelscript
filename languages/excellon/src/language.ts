// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { ExcellonErrorCode } from "./errors.js";
import { excellonIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * Excellon NC Drill (1970s–1980s).
 */
export const excellonLanguage = language({
  name: "excellon",
  fileExtensions: [".drl", ".xln", ".exc"],
  maturity: "experimental",
  indexing: excellonIndexing,
  lsp: {
    fileExtensions: [".drl", ".xln", ".exc"],
  },
  errorCodes: ExcellonErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["HeaderStartStmt"]!,
          $["UnitStmt"]!,
          $["FmatStmt"]!,
          $["HeaderEndStmt"]!,
          $["ToolStmt"]!,
          $["ModeStmt"]!,
          $["CoordStmt"]!,
          $["ProgramEndStmt"]!,
          $["Comment"]!,
        ),
      ),

    HeaderStartStmt: () => semanticToken("keyword", "M48"),

    UnitStmt: () =>
      seq(
        field("unit", semanticToken("keyword", choice("INCH", "METRIC"))),
        optional(seq(",", field("zeroSuppression", semanticToken("enumMember", choice("TZ", "LZ"))))),
      ),

    FmatStmt: () => seq(semanticToken("keyword", "FMAT"), ",", field("version", semanticToken("number", /\d+/))),

    HeaderEndStmt: () => semanticToken("keyword", choice("%", "M95")),

    ToolStmt: ($) =>
      seq(
        field("tool", $["ToolCodeToken"]!),
        optional(
          seq(repeat($["FeedSpeedToken"]!), field("diameter", $["ToolDiameterToken"]!), repeat($["FeedSpeedToken"]!)),
        ),
      ),

    ModeStmt: () =>
      field(
        "code",
        semanticToken("keyword", choice("G90", "G91", "G05", "G00", "G01", "G02", "G03", "G84", "M71", "M72")),
      ),

    CoordStmt: ($) =>
      seq(
        field("start", $["CoordPair"]!),
        optional(seq(field("op", semanticToken("function", "G85")), field("end", $["CoordPair"]!))),
      ),

    CoordPair: ($) =>
      choice(
        seq(field("x", $["XCoordToken"]!), field("y", $["YCoordToken"]!)),
        prec(0, field("x", $["XCoordToken"]!)),
        field("y", $["YCoordToken"]!),
      ),

    ProgramEndStmt: () => field("code", semanticToken("keyword", choice("M30", "M02", "M01", "M00"))),

    ToolCodeToken: () => semanticToken("type", /T\d+/),
    ToolDiameterToken: () => semanticToken("number", /C\d+(?:\.\d+)?/),
    FeedSpeedToken: () => semanticToken("parameter", /[FS]\d+(?:\.\d+)?/),
    XCoordToken: () => semanticToken("number", /X[+-]?\d+(?:\.\d+)?/),
    YCoordToken: () => prec(1, semanticToken("number", /Y[+-]?\d+(?:\.\d+)?/)),
    Comment: () => semanticToken("comment", /;[^\r\n]*/),
  },
});
