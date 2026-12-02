// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInRinexLibrarySync } from "./catalog/library-package-adapter.js";
import { RinexErrorCode } from "./errors.js";
import { rinexIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for RINEX v2
 * (Receiver Independent Exchange Format for GNSS/GPS OBS & NAV files, 1989).
 */
export const rinexLanguage = language({
  name: "rinex",
  fileExtensions: [".obs", ".nav", ".rnx", ".24o", ".24n", ".25o", ".25n", ".o", ".n"],
  maturity: "beta",
  indexing: rinexIndexing,
  lsp: {
    fileExtensions: [".obs", ".nav", ".rnx", ".24o", ".24n", ".25o", ".25n", ".o", ".n"],
  },
  ui: {
    panels: [
      {
        id: "rinexEditor",
        viewType: "modelscript.rinexEditor",
        title: "RINEX v2 GNSS Skyplot & Position Fix Viewer",
        shortTitle: "RINEX",
        selector: ["*.obs", "*.nav", "*.rnx", "*.24o", "*.24n"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/RinexPanel.tsx",
        artifactViewTypes: ["rinex", "obs", "nav"],
      },
    ],
  },

  errorCodes: RinexErrorCode,

  conflicts: ($) => [
    [$["BodySection"]!, $["ObsEpochRecord"]!, $["NavEphemerisRecord"]!],
    [$["ObsEpochRecord"]!, $["NumberLiteral"]!],
    [$["NavEphemerisRecord"]!, $["NumberLiteral"]!],
    [$["HeaderToken"]!, $["_HeaderTokens"]!, $["_ObsTypes"]!],
    [
      $["HeaderSection"]!,
      $["HeaderToken"]!,
      $["NumberLiteral"]!,
      $["SatPrn"]!,
      $["ObsTypeCode"]!,
      $["Identifier"]!,
      $["PunctToken"]!,
    ],
  ],

  extras: () => [/\s+/],

  rules: {
    RinexFile: ($) => seq(field("header", $["HeaderSection"]!), field("body", $["BodySection"]!)),

    HeaderSection: ($) => seq(repeat($["HeaderRecord"]!), $["EndOfHeaderRecord"]!),

    HeaderRecord: ($) =>
      choice(
        $["VersionTypeHeader"]!,
        $["PgmRunByDateHeader"]!,
        $["MarkerNameHeader"]!,
        $["ApproxPositionHeader"]!,
        $["AntennaDeltaHeader"]!,
        $["ObsTypesHeader"]!,
        $["TimeOfFirstObsHeader"]!,
        $["IonAlphaHeader"]!,
        $["IonBetaHeader"]!,
        $["GenericHeader"]!,
      ),

    _HeaderTokens: ($) => repeat($["HeaderToken"]!),
    _ObsTypes: ($) => repeat(field("obsType", $["ObsTypeCode"]!)),

    VersionTypeHeader: ($) =>
      seq(field("version", $["NumberLiteral"]!), $["_HeaderTokens"]!, semanticToken("keyword", "RINEX VERSION / TYPE")),

    PgmRunByDateHeader: ($) => seq($["_HeaderTokens"]!, semanticToken("keyword", "PGM / RUN BY / DATE")),

    MarkerNameHeader: ($) =>
      seq(field("marker", $["HeaderToken"]!), $["_HeaderTokens"]!, semanticToken("keyword", "MARKER NAME")),

    ApproxPositionHeader: ($) =>
      seq(
        field("x", $["NumberLiteral"]!),
        field("y", $["NumberLiteral"]!),
        field("z", $["NumberLiteral"]!),
        semanticToken("keyword", "APPROX POSITION XYZ"),
      ),

    AntennaDeltaHeader: ($) =>
      seq(
        field("h", $["NumberLiteral"]!),
        field("e", $["NumberLiteral"]!),
        field("n", $["NumberLiteral"]!),
        semanticToken("keyword", "ANTENNA: DELTA H/E/N"),
      ),

    ObsTypesHeader: ($) =>
      seq(field("count", $["NumberLiteral"]!), $["_ObsTypes"]!, semanticToken("keyword", "# / TYPES OF OBSERV")),

    TimeOfFirstObsHeader: ($) =>
      seq(
        field("year", $["NumberLiteral"]!),
        field("month", $["NumberLiteral"]!),
        field("day", $["NumberLiteral"]!),
        field("hour", $["NumberLiteral"]!),
        field("minute", $["NumberLiteral"]!),
        field("second", $["NumberLiteral"]!),
        optional(semanticToken("enumMember", $["Identifier"]!)),
        semanticToken("keyword", "TIME OF FIRST OBS"),
      ),

    IonAlphaHeader: ($) =>
      seq(
        $["NumberLiteral"]!,
        $["NumberLiteral"]!,
        $["NumberLiteral"]!,
        $["NumberLiteral"]!,
        semanticToken("keyword", "ION ALPHA"),
      ),

    IonBetaHeader: ($) =>
      seq(
        $["NumberLiteral"]!,
        $["NumberLiteral"]!,
        $["NumberLiteral"]!,
        $["NumberLiteral"]!,
        semanticToken("keyword", "ION BETA"),
      ),

    GenericHeader: ($) =>
      seq(
        $["_HeaderTokens"]!,
        semanticToken(
          "keyword",
          choice(
            "MARKER NUMBER",
            "OBSERVER / AGENCY",
            "REC # / TYPE / VERS",
            "ANT # / TYPE",
            "WAVELENGTH FACT L1/2",
            "INTERVAL",
            "TIME OF LAST OBS",
            "LEAP SECONDS",
            "DELTA-UTC: A0,A1,T,W",
            "COMMENT",
          ),
        ),
      ),

    EndOfHeaderRecord: () => semanticToken("keyword", "END OF HEADER"),

    BodySection: ($) => repeat(choice($["ObsEpochRecord"]!, $["NavEphemerisRecord"]!)),

    ObsEpochRecord: ($) =>
      seq(
        field("year", $["NumberLiteral"]!),
        field("month", $["NumberLiteral"]!),
        field("day", $["NumberLiteral"]!),
        field("hour", $["NumberLiteral"]!),
        field("minute", $["NumberLiteral"]!),
        field("second", $["NumberLiteral"]!),
        field("flag", $["NumberLiteral"]!),
        field("numSats", $["NumberLiteral"]!),
        repeat($["SatPrn"]!),
        repeat($["NumberLiteral"]!),
      ),

    NavEphemerisRecord: ($) =>
      seq(
        field("prn", $["NumberLiteral"]!),
        field("year", $["NumberLiteral"]!),
        field("month", $["NumberLiteral"]!),
        field("day", $["NumberLiteral"]!),
        field("hour", $["NumberLiteral"]!),
        field("minute", $["NumberLiteral"]!),
        field("second", $["NumberLiteral"]!),
        repeat($["NumberLiteral"]!),
      ),

    HeaderToken: ($) =>
      choice($["SatPrn"]!, $["ObsTypeCode"]!, $["NumberLiteral"]!, $["Identifier"]!, $["PunctToken"]!),
    SatPrn: () => semanticToken("enumMember", /[GRESCJ][0-9]{2}/),
    ObsTypeCode: () => semanticToken("type", /(?:C1|P1|P2|L1|L2|D1|D2|S1|S2|C2|C5|L5)/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.\-/]*/),
    PunctToken: () => semanticToken("operator", /[:#/,+()-]/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInRinexLibrarySync();
