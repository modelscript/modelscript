// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInHec1LibrarySync } from "./catalog/library-package-adapter.js";
import { Hec1ErrorCode } from "./errors.js";
import { hec1Indexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for USACE HEC-1
 * (Flood Hydrograph Package Card Deck, 1968).
 *
 * Compiles to a native WebAssembly GLR parser (`dist/parser.wasm`) supporting
 * all standard 2-character HEC-1 card codes (`ID`, `IT`, `IN`, `IO`, `KK`, `KM`,
 * `KO`, `BA`, `PB`, `PI`, `PC`, `LU`, `LS`, `LE`, `UC`, `UD`, `US`, `BF`, `RM`,
 * `RS`, `RD`, `HC`, `ZW`, `ZZ`) and `*` comment cards.
 */
export const hec1Language = language({
  name: "hec1",
  fileExtensions: [".hec1", ".h1", ".ihc"],
  maturity: "beta",
  indexing: hec1Indexing,
  lsp: {
    fileExtensions: [".hec1", ".h1", ".ihc"],
  },
  errorCodes: Hec1ErrorCode,

  extras: () => [/\s+/],

  rules: {
    Deck: ($) =>
      repeat(
        choice(
          $["IdCard"]!,
          $["ItCard"]!,
          $["InCard"]!,
          $["IoCard"]!,
          $["KkCard"]!,
          $["KmCard"]!,
          $["KoCard"]!,
          $["BaCard"]!,
          $["PbCard"]!,
          $["PiCard"]!,
          $["PcCard"]!,
          $["LuCard"]!,
          $["LsCard"]!,
          $["LeCard"]!,
          $["UcCard"]!,
          $["UdCard"]!,
          $["UsCard"]!,
          $["BfCard"]!,
          $["RmCard"]!,
          $["RsCard"]!,
          $["RdCard"]!,
          $["HcCard"]!,
          $["ZwCard"]!,
          $["ZzCard"]!,
          $["CommentCard"]!,
        ),
      ),

    FieldValue: ($) => choice($["NumberLiteral"]!, $["Identifier"]!, $["PathToken"]!),
    FieldEntry: ($) => seq(optional(semanticToken("operator", ",")), $["FieldValue"]!),
    FieldList: ($) => repeat($["FieldEntry"]!),

    // Job control cards
    IdCard: ($) => seq(semanticToken("keyword", "ID"), $["FieldList"]!),
    ItCard: ($) => seq(semanticToken("keyword", "IT"), $["FieldList"]!),
    InCard: ($) => seq(semanticToken("keyword", "IN"), $["FieldList"]!),
    IoCard: ($) => seq(semanticToken("keyword", "IO"), $["FieldList"]!),

    // Station header & comment cards
    KkCard: ($) =>
      seq(
        semanticToken("keyword", "KK"),
        field("stationId", semanticToken("class", $["FieldValue"]!, ["declaration"])),
        $["FieldList"]!,
      ),
    KmCard: ($) => seq(semanticToken("keyword", "KM"), $["FieldList"]!),
    KoCard: ($) => seq(semanticToken("keyword", "KO"), $["FieldList"]!),

    // Subbasin area & precipitation cards
    BaCard: ($) =>
      seq(
        semanticToken("keyword", "BA"),
        field("area", semanticToken("parameter", $["NumberLiteral"]!)),
        $["FieldList"]!,
      ),
    PbCard: ($) =>
      seq(
        semanticToken("keyword", "PB"),
        field("totalPrecip", semanticToken("parameter", $["NumberLiteral"]!)),
        $["FieldList"]!,
      ),
    PiCard: ($) => seq(semanticToken("keyword", "PI"), $["FieldList"]!),
    PcCard: ($) => seq(semanticToken("keyword", "PC"), $["FieldList"]!),

    // Loss rate cards (Uniform, SCS Curve Number, Exponential)
    LuCard: ($) => seq(semanticToken("keyword", "LU"), $["FieldList"]!),
    LsCard: ($) => seq(semanticToken("keyword", "LS"), $["FieldList"]!),
    LeCard: ($) => seq(semanticToken("keyword", "LE"), $["FieldList"]!),

    // Unit hydrograph & baseflow cards (Clark, SCS, Snyder, Baseflow)
    UcCard: ($) => seq(semanticToken("keyword", "UC"), $["FieldList"]!),
    UdCard: ($) => seq(semanticToken("keyword", "UD"), $["FieldList"]!),
    UsCard: ($) => seq(semanticToken("keyword", "US"), $["FieldList"]!),
    BfCard: ($) => seq(semanticToken("keyword", "BF"), $["FieldList"]!),

    // Routing & combine cards (Muskingum, Storage, Routing Data, Combine)
    RmCard: ($) => seq(semanticToken("keyword", "RM"), $["FieldList"]!),
    RsCard: ($) => seq(semanticToken("keyword", "RS"), $["FieldList"]!),
    RdCard: ($) => seq(semanticToken("keyword", "RD"), $["FieldList"]!),
    HcCard: ($) =>
      seq(
        semanticToken("keyword", "HC"),
        field("combineCount", semanticToken("parameter", $["NumberLiteral"]!)),
        $["FieldList"]!,
      ),

    // DSS write & job terminator
    ZwCard: ($) => seq(semanticToken("keyword", "ZW"), $["FieldList"]!),
    ZzCard: () => semanticToken("keyword", "ZZ"),

    // Lexical tokens
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),
    PathToken: () => semanticToken("string", /\/[^\s,]*/),
    CommentCard: () => semanticToken("comment", /\*[^\r\n]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInHec1LibrarySync();
