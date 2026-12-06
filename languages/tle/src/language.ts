// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { TleErrorCode } from "./errors.js";
import { tleIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * NORAD TLE (Two-Line Element Set, 1960s–1970s).
 */
export const tleLanguage = language({
  name: "tle",
  fileExtensions: [".tle", ".3le"],
  maturity: "experimental",
  indexing: tleIndexing,
  lsp: {
    fileExtensions: [".tle", ".3le"],
  },
  errorCodes: TleErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) => repeat(choice($["TleRecord"]!, $["Comment"]!)),

    TleRecord: ($) =>
      seq(
        optional(field("name", $["SatelliteName"]!)),
        field("line1", $["ElementLine1"]!),
        field("line2", $["ElementLine2"]!),
      ),

    SatelliteName: () => semanticToken("class", /(?:0[ \t]+[^\r\n]*|[A-Za-z][^\r\n]*)/, ["declaration"]),

    ElementLine1: () => semanticToken("string", /1[ \t]+\d{5}[A-Za-z ][^\r\n]*/),

    ElementLine2: () => semanticToken("number", /2[ \t]+\d{5}[ \t]+[^\r\n]*/),

    Comment: () => semanticToken("comment", /#[^\r\n]*/),
  },
});
