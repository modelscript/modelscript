// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { RisErrorCode } from "./errors.js";

/**
 * Line-oriented RIS tagged bibliographic format language specification (`.ris`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const risLanguage = language({
  name: "ris",
  displayName: "RIS (Research Information Systems)",
  fileExtensions: [".ris"],
  maturity: "experimental",
  errorCodes: RisErrorCode,
  lsp: {
    fileExtensions: [".ris"],
    folding: ["TagLine"],
    outline: ["TagLine"],
  },

  extras: () => [],

  rules: {
    Document: ($) => seq(repeat($["BlankLine"]!), optional($["LinesFromHere"]!)),

    LinesFromHere: ($) =>
      seq($["TagLine"]!, optional(seq($["NEWLINE"]!, repeat($["BlankLine"]!), optional($["LinesFromHere"]!)))),

    BlankLine: ($) => choice($["NEWLINE"]!, seq($["SPACE"]!, $["NEWLINE"]!)),

    TagLine: ($) => seq(semanticToken("keyword", field("tag", $["TAG_HEAD"]!)), field("value", $["LineValue"]!)),

    LineValue: ($) => repeat($["ValueAtom"]!),

    ValueAtom: ($) => choice($["SPACE"]!, $["WORD"]!, $["TAG_HEAD"]!),

    TAG_HEAD: () => /[A-Z0-9]{2} {2}-/,
    NEWLINE: () => /\r?\n/,
    SPACE: () => /[ \t]+/,
    WORD: () => /[^\r\n \t]+/,
  },
});

export default risLanguage;
