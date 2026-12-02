// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInGerberLibrarySync } from "./catalog/library-package-adapter.js";
import { GerberErrorCode } from "./errors.js";
import { gerberIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for Gerber RS-274-D & RS-274X
 * PCB photoplotter files (.gbr, .gtl, .gbl, .gts, .gbs, .gto, .gbo, .gko, .pho, .art).
 */
export const gerberLanguage = language({
  name: "gerber",
  fileExtensions: [".gbr", ".ger", ".gtl", ".gbl", ".gts", ".gbs", ".gto", ".gbo", ".gko", ".pho", ".art"],
  maturity: "beta",
  indexing: gerberIndexing,
  lsp: {
    fileExtensions: [".gbr", ".ger", ".gtl", ".gbl", ".gts", ".gbs", ".gto", ".gbo", ".gko", ".pho", ".art"],
  },
  errorCodes: GerberErrorCode,

  extras: () => [/\s+/],

  rules: {
    GerberFile: ($) =>
      repeat(
        choice(
          $["ExtendedParam"]!,
          $["CommentCommand"]!,
          $["RegionCommand"]!,
          $["UnitLegacyCommand"]!,
          $["QuadrantCommand"]!,
          $["CoordModeCommand"]!,
          $["EofCommand"]!,
          $["ApertureSelectCommand"]!,
          $["OperationCommand"]!,
        ),
      ),

    ExtendedParam: ($) =>
      choice(
        $["FormatSpecParam"]!,
        $["UnitModeParam"]!,
        $["ApertureDefParam"]!,
        $["ApertureMacroParam"]!,
        $["PolarityParam"]!,
        $["StepRepeatParam"]!,
        $["AttributeParam"]!,
      ),

    FormatSpecParam: ($) => field("spec", $["FormatSpecToken"]!),
    UnitModeParam: ($) => field("unit", $["UnitModeToken"]!),
    ApertureDefParam: ($) => field("aperture", $["ApertureDefToken"]!),
    ApertureMacroParam: ($) => field("macro", $["ApertureMacroToken"]!),
    PolarityParam: ($) => field("polarity", $["PolarityToken"]!),
    StepRepeatParam: ($) => field("stepRepeat", $["StepRepeatToken"]!),
    AttributeParam: ($) => field("attribute", $["AttributeToken"]!),

    CommentCommand: ($) => field("comment", $["G04CommentToken"]!),
    RegionCommand: () => seq(field("code", semanticToken("keyword", choice("G36", "G37"))), "*"),
    UnitLegacyCommand: () => seq(field("code", semanticToken("keyword", choice("G70", "G71"))), "*"),
    QuadrantCommand: () => seq(field("code", semanticToken("keyword", choice("G74", "G75"))), "*"),
    CoordModeCommand: () => seq(field("code", semanticToken("keyword", choice("G90", "G91"))), "*"),
    EofCommand: () => seq(field("code", semanticToken("keyword", choice("M02", "M00", "M01"))), "*"),

    ApertureSelectCommand: ($) =>
      seq(optional(semanticToken("keyword", "G54")), field("aperture", $["ApertureSelectToken"]!), "*"),

    OperationCommand: ($) =>
      seq(
        optional(field("mode", semanticToken("keyword", choice("G01", "G02", "G03")))),
        optional(field("x", $["XCoordToken"]!)),
        optional(field("y", $["YCoordToken"]!)),
        optional(field("i", $["ICoordToken"]!)),
        optional(field("j", $["JCoordToken"]!)),
        optional(field("op", semanticToken("function", choice("D01", "D02", "D03")))),
        "*",
      ),

    FormatSpecToken: () => semanticToken("macro", /%FS[LT][AI]X\d\dY\d\d\*%/),
    UnitModeToken: () => semanticToken("macro", /%MO(?:IN|MM)\*%/),
    ApertureDefToken: () => semanticToken("type", /%ADD\d+[A-Za-z_][A-Za-z0-9_.$]*(?:,[^*%]*)?\*%/, ["declaration"]),
    ApertureMacroToken: () => semanticToken("macro", /%AM[^%]*\*%/, ["declaration"]),
    PolarityToken: () => semanticToken("macro", /%LP[DC]\*%/),
    StepRepeatToken: () => semanticToken("macro", /%SR[^%]*\*%/),
    AttributeToken: () => semanticToken("property", /%T[FAD][^*%]*\*%/),
    G04CommentToken: () => semanticToken("comment", /G04[^*]*\*/),
    ApertureSelectToken: () => semanticToken("type", /D(?:[1-9]\d+)/),
    XCoordToken: () => semanticToken("number", /X[+-]?\d+/),
    YCoordToken: () => semanticToken("number", /Y[+-]?\d+/),
    ICoordToken: () => semanticToken("number", /I[+-]?\d+/),
    JCoordToken: () => semanticToken("number", /J[+-]?\d+/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInGerberLibrarySync();
