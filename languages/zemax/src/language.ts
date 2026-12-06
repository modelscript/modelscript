// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { ZemaxErrorCode } from "./errors.js";
import { zemaxIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * **Optical Lens Prescription (Zemax / CODE V)** (1970s–1990s).
 */
export const zemaxLanguage = language({
  name: "zemax",
  fileExtensions: [".zmx", ".len", ".seq"],
  maturity: "experimental",
  indexing: zemaxIndexing,
  lsp: {
    fileExtensions: [".zmx", ".len", ".seq"],
  },
  errorCodes: ZemaxErrorCode,

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  rules: {
    Program: ($) => repeat($["Statement"]!),

    Statement: ($) =>
      choice(
        $["VersDirective"]!,
        $["NameDirective"]!,
        $["TitleDirective"]!,
        $["UnitDirective"]!,
        $["EnpdDirective"]!,
        $["WavmDirective"]!,
        $["WlDirective"]!,
        $["LenDirective"]!,
        $["SurfDirective"]!,
        $["TypeDirective"]!,
        $["CurvDirective"]!,
        $["RdyDirective"]!,
        $["DiszDirective"]!,
        $["ThiDirective"]!,
        $["GlasDirective"]!,
        $["DiamDirective"]!,
        $["ConiDirective"]!,
        $["ControlDirective"]!,
        $["Identifier"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        $["PunctToken"]!,
      ),

    VersDirective: ($) => seq(semanticToken("keyword", "VERS"), field("version", $["NumberLiteral"]!)),

    NameDirective: () => semanticToken("keyword", "NAME"),

    TitleDirective: ($) =>
      seq(
        semanticToken("keyword", choice("TITLE", "TIT")),
        field("title", choice($["StringLiteral"]!, $["Identifier"]!)),
      ),

    UnitDirective: () => semanticToken("keyword", choice("UNIT", "DIM")),

    EnpdDirective: ($) => seq(semanticToken("keyword", choice("ENPD", "EPD")), field("diameter", $["NumberLiteral"]!)),

    WavmDirective: ($) =>
      seq(
        semanticToken("keyword", "WAVM"),
        field("index", $["NumberLiteral"]!),
        field("wavelength", $["NumberLiteral"]!),
        field("weight", $["NumberLiteral"]!),
      ),

    WlDirective: ($) => seq(semanticToken("keyword", choice("WL", "WTW")), field("value", $["NumberLiteral"]!)),

    LenDirective: () => seq(semanticToken("keyword", "LEN"), optional(semanticToken("keyword", "NEW"))),

    SurfDirective: ($) =>
      seq(semanticToken("keyword", choice("SURF", "S", "SUR")), field("index", $["NumberLiteral"]!)),

    TypeDirective: ($) => seq(semanticToken("keyword", "TYPE"), field("surfaceType", $["Identifier"]!)),

    CurvDirective: ($) => seq(semanticToken("keyword", choice("CURV", "CUY")), field("curvature", $["NumberLiteral"]!)),

    RdyDirective: ($) =>
      seq(semanticToken("keyword", "RDY"), field("radius", choice($["NumberLiteral"]!, $["InfinityKeyword"]!))),

    DiszDirective: ($) =>
      seq(semanticToken("keyword", "DISZ"), field("thickness", choice($["NumberLiteral"]!, $["InfinityKeyword"]!))),

    ThiDirective: ($) =>
      seq(semanticToken("keyword", "THI"), field("thickness", choice($["NumberLiteral"]!, $["InfinityKeyword"]!))),

    GlasDirective: ($) => seq(semanticToken("keyword", choice("GLAS", "GLA")), field("glass", $["Identifier"]!)),

    DiamDirective: ($) =>
      seq(semanticToken("keyword", choice("DIAM", "CIR")), field("semiDiameter", $["NumberLiteral"]!)),

    ConiDirective: ($) =>
      seq(semanticToken("keyword", choice("CONI", "K", "CON")), field("conic", $["NumberLiteral"]!)),

    ControlDirective: () => semanticToken("keyword", choice("GO", "STOP", "STO", "SO", "SI", "COMM")),

    InfinityKeyword: () => semanticToken("constant", choice("INFINITY", "INF")),

    PunctToken: () => choice("=", ",", ":", ";", "(", ")", "/"),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),

    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?/),

    StringLiteral: () => semanticToken("string", /'[^'\r\n]*'|"[^"\r\n]*"/),

    Comment: () => semanticToken("comment", /![^\r\n]*/),
  },
});
