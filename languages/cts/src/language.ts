// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { CtsErrorCode } from "./errors.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * CITE/CTS Exchange `.cex` corpora (`#!ctsdata`, `#!ctscatalog`, `#!citecollections`, `#!citerelationset`).
 */
export const ctsLanguage = language({
  name: "cts",
  displayName: "CITE/CTS Exchange (.cex)",
  fileExtensions: [".cex"],
  maturity: "experimental",
  errorCodes: CtsErrorCode,
  lsp: {
    fileExtensions: [".cex"],
    outline: ["BlockHeader", "Record"],
  },

  extras: () => [/[ \t]+/],

  rules: {
    Document: ($) =>
      seq(repeat($["Newline"]!), optional(seq($["LineItem"]!, repeat(seq($["Newline"]!, optional($["LineItem"]!)))))),

    LineItem: ($) => choice($["BlockHeader"]!, $["Comment"]!, $["Record"]!),

    BlockHeader: () => semanticToken("namespace", /#![A-Za-z0-9_-]+/, ["declaration"]),

    Comment: () => semanticToken("comment", /\/\/[^\r\n]*/),

    Record: ($) => seq(field("first", $["FieldText"]!), repeat(seq("#", optional(field("field", $["FieldText"]!))))),

    FieldText: () => semanticToken("string", /([^#\r\n/\s]|\/[^/\r\n])[^#\r\n]*/),

    Newline: () => /\r?\n/,
  },
});

export default ctsLanguage;
