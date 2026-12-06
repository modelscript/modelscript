// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { ScpiErrorCode } from "./errors.js";
import { scpiIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * SCPI / IEEE-488.2 GPIB instrument control sequences (`.scpi`, `.gpib`).
 */
export const scpiLanguage = language({
  name: "scpi",
  fileExtensions: [".scpi", ".gpib"],
  maturity: "experimental",
  indexing: scpiIndexing,
  lsp: {
    fileExtensions: [".scpi", ".gpib"],
  },
  errorCodes: ScpiErrorCode,

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  rules: {
    Program: ($) => repeat(choice($["CommandStmt"]!, ";")),

    CommandStmt: ($) =>
      seq(field("header", choice($["CommonCommand"]!, $["SubsystemHeader"]!)), optional($["ArgList"]!)),

    ArgList: ($) => seq($["Arg"]!, repeat(seq(",", $["Arg"]!))),

    Arg: ($) => choice($["NumberLiteral"]!, $["StringLiteral"]!, $["Identifier"]!),

    CommonCommand: () => semanticToken("keyword", /\*[A-Za-z][A-Za-z0-9_]*\??/),

    SubsystemHeader: () =>
      semanticToken(
        "function",
        /:[A-Za-z][A-Za-z0-9_]*(?::[A-Za-z][A-Za-z0-9_]*)*\??|[A-Za-z][A-Za-z0-9_]*(?::[A-Za-z][A-Za-z0-9_]*)+\??/,
      ),

    NumberLiteral: () => semanticToken("number", /-?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/),

    StringLiteral: () => semanticToken("string", /"[^"]*"|'[^']*'/),

    Identifier: () => semanticToken("variable", /[A-Za-z][A-Za-z0-9_]*/),

    Comment: () => semanticToken("comment", /#[^\r\n]*/),
  },
});
