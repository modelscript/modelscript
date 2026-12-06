// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { HpglErrorCode } from "./errors.js";
import { hpglIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * HP-GL / HP-GL/2 (Hewlett-Packard Graphics Language, 1977).
 */
export const hpglLanguage = language({
  name: "hpgl",
  fileExtensions: [".hpgl", ".plt", ".hpg"],
  maturity: "experimental",
  indexing: hpglIndexing,
  lsp: {
    fileExtensions: [".hpgl", ".plt", ".hpg"],
  },
  errorCodes: HpglErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) => repeat($["Statement"]!),

    Statement: ($) => choice($["LabelStmt"]!, $["CommentStmt"]!, $["CommandStmt"]!, ";"),

    CommandStmt: ($) => seq(field("mnemonic", semanticToken("keyword", $["Mnemonic"]!)), optional($["ArgList"]!)),

    ArgList: ($) => seq($["ArgValue"]!, repeat(seq(optional(","), $["ArgValue"]!))),

    ArgValue: ($) => choice($["NumberLiteral"]!, $["StringLiteral"]!),

    // eslint-disable-next-line no-control-regex
    LabelStmt: () => semanticToken("string", /(?:LB|lb)[^\x03;\r\n]+/),

    CommentStmt: () => semanticToken("comment", /(?:CO|co)\s*"[^"]*"|\/\/[^\r\n]*|#[^\r\n]*/),

    Mnemonic: () => /[A-Za-z]{2}/,

    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)/),

    StringLiteral: () => semanticToken("string", /"[^"]*"/),
  },
});
