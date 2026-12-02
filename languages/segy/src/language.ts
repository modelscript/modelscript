// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInSegyLibrarySync } from "./catalog/library-package-adapter.js";
import { SegyErrorCode } from "./errors.js";
import { segyIndexing } from "./indexing.js";

/**
 * DSL language specification for SEG-Y Rev 0 / Rev 1 40-card 80-byte textual reel headers
 * (.sgy, .segy, .sgyhdr).
 */
export const segyLanguage = language({
  name: "segy",
  fileExtensions: [".sgy", ".segy", ".sgyhdr"],
  maturity: "beta",
  indexing: segyIndexing,
  lsp: {
    fileExtensions: [".sgy", ".segy", ".sgyhdr"],
  },
  errorCodes: SegyErrorCode,

  extras: () => [/\s+/],

  rules: {
    TextualHeader: ($) => repeat($["Card"]!),

    Card: ($) =>
      seq(
        field("prefix", $["CardPrefix"]!),
        optional(
          choice(
            $["EndTextualHeaderCard"]!,
            $["ClientCard"]!,
            $["LineCard"]!,
            $["AreaCard"]!,
            $["SampleIntervalCard"]!,
            $["TraceLengthCard"]!,
            $["FormatCard"]!,
            $["RevisionCard"]!,
            $["FreeText"]!,
          ),
        ),
      ),

    EndTextualHeaderCard: () =>
      seq(semanticToken("keyword", "END"), semanticToken("keyword", "TEXTUAL"), semanticToken("keyword", "HEADER")),

    ClientCard: ($) =>
      seq(
        semanticToken("keyword", "CLIENT"),
        optional(semanticToken("operator", choice(":", "="))),
        field("value", $["CardValue"]!),
      ),

    LineCard: ($) =>
      seq(
        semanticToken("keyword", "LINE"),
        optional(semanticToken("operator", choice(":", "="))),
        field("value", $["CardValue"]!),
      ),

    AreaCard: ($) =>
      seq(
        semanticToken("keyword", "AREA"),
        optional(semanticToken("operator", choice(":", "="))),
        field("value", $["CardValue"]!),
      ),

    SampleIntervalCard: ($) =>
      seq(
        semanticToken("keyword", "SAMPLE"),
        semanticToken("keyword", "INTERVAL"),
        optional(semanticToken("operator", choice(":", "="))),
        field("interval", $["NumberLiteral"]!),
        optional(semanticToken("type", choice("US", "USEC", "MS", "MSEC"))),
      ),

    TraceLengthCard: ($) =>
      seq(
        semanticToken("keyword", "TRACE"),
        semanticToken("keyword", "LENGTH"),
        optional(semanticToken("operator", choice(":", "="))),
        field("length", $["NumberLiteral"]!),
        optional(semanticToken("type", choice("MS", "MSEC", "S", "SEC"))),
      ),

    FormatCard: ($) =>
      seq(
        semanticToken("keyword", "FORMAT"),
        optional(semanticToken("operator", choice(":", "="))),
        field("value", $["CardValue"]!),
      ),

    RevisionCard: ($) =>
      seq(
        optional(seq(semanticToken("keyword", "SEG"), semanticToken("keyword", "Y"))),
        semanticToken("keyword", choice("REV", "REVISION")),
        optional(semanticToken("operator", choice(":", "="))),
        field("revision", $["NumberLiteral"]!),
      ),

    CardValue: ($) => repeat1(choice($["Identifier"]!, $["NumberLiteral"]!, $["Punct"]!)),
    FreeText: ($) => repeat1(choice($["Identifier"]!, $["NumberLiteral"]!, $["Punct"]!)),

    CardPrefix: () => semanticToken("macro", /C[ ]?[0-4]?[0-9]/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_/-]*/),
    Punct: () => semanticToken("operator", /[:=,().]/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInSegyLibrarySync();
