// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInIgesLibrarySync } from "./catalog/library-package-adapter.js";
import { IgesErrorCode } from "./errors.js";
import { igesIndexing } from "./indexing.js";

/**
 * Declarative @modelscript/dsl grammar for IGES 5.3 (Initial Graphics Exchange Specification).
 *
 * Covers the five canonical 80-column IGES sections:
 *   - Start (S)
 *   - Global (G) with Hollerith strings `nH...`
 *   - Directory Entry (D) 2-line records with entity types 100..186
 *   - Parameter Data (P) comma-delimited parameter lists terminated by `;`
 *   - Terminate (T) section count summary `S<n>G<n>D<n>P<n>`
 */
export const igesLanguage = language({
  name: "iges",
  fileExtensions: [".igs", ".iges"],
  maturity: "beta",
  indexing: igesIndexing,
  lsp: {
    fileExtensions: [".igs", ".iges"],
  },
  errorCodes: IgesErrorCode,

  conflicts: ($) => [
    [$["_ParamFields"]!, $["_DirFields"]!],
    [$["_OptParamValue"]!, $["NumberLiteral"]!],
  ],

  extras: () => [/\s+/],

  rules: {
    IgesFile: ($) =>
      repeat(
        choice(
          $["TerminateRecord"]!,
          $["ParameterRecord"]!,
          $["DirectoryRecord"]!,
          $["GlobalRecord"]!,
          $["StartRecord"]!,
        ),
      ),

    StartRecord: ($) =>
      choice(
        $["StartCard"]!,
        seq(field("marker", semanticToken("keyword", $["StartMarker"]!)), field("seq", $["SequenceNumber"]!)),
      ),

    StartCard: () => semanticToken("comment", /[^\r\n]*S {4,6}\d+/),

    GlobalRecord: ($) =>
      seq(
        repeat(seq($["GlobalField"]!, optional(semanticToken("operator", ",")))),
        optional(semanticToken("operator", ";")),
        field("marker", semanticToken("keyword", $["GlobalMarker"]!)),
        field("seq", $["SequenceNumber"]!),
      ),

    GlobalField: ($) => choice($["HollerithString"]!, $["NumberLiteral"]!, $["Identifier"]!),

    DirectoryRecord: ($) =>
      seq(
        field("entityType", $["EntityTypeCode"]!),
        $["_DirFields"]!,
        field("marker", semanticToken("keyword", $["DirectoryMarker"]!)),
        field("seq", $["SequenceNumber"]!),
      ),

    _DirFields: ($) => repeat(choice($["NumberLiteral"]!, $["Identifier"]!)),

    ParameterRecord: ($) =>
      seq(
        field("entityType", $["EntityTypeCode"]!),
        $["_ParamFields"]!,
        optional(semanticToken("operator", ";")),
        optional(field("dePointer", $["NumberLiteral"]!)),
        field("marker", semanticToken("keyword", $["ParameterMarker"]!)),
        field("seq", $["SequenceNumber"]!),
      ),

    _ParamFields: ($) => repeat(seq(semanticToken("operator", ","), $["_OptParamValue"]!)),
    _OptParamValue: ($) => optional($["ParamValue"]!),

    ParamValue: ($) => choice($["HollerithString"]!, $["NumberLiteral"]!, $["Identifier"]!),

    TerminateRecord: ($) =>
      seq(
        field("summary", $["TerminateSummary"]!),
        field("marker", semanticToken("keyword", $["TerminateMarker"]!)),
        field("seq", $["SequenceNumber"]!),
      ),

    EntityTypeCode: () =>
      semanticToken(
        "type",
        choice(
          "100",
          "102",
          "104",
          "106",
          "108",
          "110",
          "116",
          "120",
          "122",
          "124",
          "126",
          "128",
          "142",
          "144",
          "186",
          "502",
          "504",
          "508",
          "510",
          "514",
        ),
      ),

    TerminateSummary: () => semanticToken("macro", /S\d{1,7}G\d{1,7}D\d{1,7}P\d{1,7}/),
    HollerithString: () => semanticToken("string", choice("1H,", "1H;", /\d+H[^,;\r\n]*/)),
    StartMarker: () => semanticToken("keyword", "S"),
    GlobalMarker: () => semanticToken("keyword", "G"),
    DirectoryMarker: () => semanticToken("keyword", "D"),
    ParameterMarker: () => semanticToken("keyword", "P"),
    TerminateMarker: () => semanticToken("keyword", "T"),
    SequenceNumber: () => semanticToken("number", /\d+/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInIgesLibrarySync();
