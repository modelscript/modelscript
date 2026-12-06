// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, repeat, semanticToken, seq } from "@modelscript/dsl";
import { SapErrorCode } from "./errors.js";
import { sapIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * UC Berkeley SAP IV / SAP2000 structural finite-element models (`.s2k`, `.sap`, `.sap4`).
 */
export const sapLanguage = language({
  name: "sap",
  fileExtensions: [".s2k", ".sap", ".sap4"],
  maturity: "experimental",
  indexing: sapIndexing,
  lsp: {
    fileExtensions: [".s2k", ".sap", ".sap4"],
  },
  errorCodes: SapErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["TableHeader"]!,
          $["EndTableData"]!,
          $["ClassicHeader"]!,
          $["FieldAssignment"]!,
          $["LineContinuation"]!,
          $["Comment"]!,
        ),
      ),

    TableHeader: ($) =>
      seq(semanticToken("keyword", "TABLE:"), field("name", semanticToken("string", $["StringLiteral"]!))),

    EndTableData: () => semanticToken("keyword", /END[ \t]+TABLE[ \t]+DATA/),

    ClassicHeader: () => semanticToken("keyword", choice("HEADING", "MASTER", "JOINTS", "TRUSS", "LOADS", "STOP")),

    FieldAssignment: ($) =>
      seq(
        field("key", semanticToken("property", $["Identifier"]!)),
        semanticToken("operator", "="),
        field("value", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["Identifier"]!)),
      ),

    LineContinuation: () => semanticToken("operator", "_"),

    Comment: () => semanticToken("comment", /\$[^\r\n]*/),

    Identifier: () => /[A-Za-z][A-Za-z0-9_.-]*/,

    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[EeDd][+-]?\d+)?/),

    StringLiteral: () => semanticToken("string", /"(?:[^"\\]|\\.)*"/),
  },
});
