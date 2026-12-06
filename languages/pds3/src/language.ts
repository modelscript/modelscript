// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { Pds3ErrorCode } from "./errors.js";
import { pds3Indexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * NASA PDS3 ODL (Planetary Data System Object Description Language, 1990, NASA JPL).
 */
export const pds3Language = language({
  name: "pds3",
  fileExtensions: [".lbl", ".pds", ".odl"],
  maturity: "experimental",
  indexing: pds3Indexing,
  lsp: {
    fileExtensions: [".lbl", ".pds", ".odl"],
  },
  errorCodes: Pds3ErrorCode,

  extras: ($) => [/\s+/, $["Comment"]!],

  rules: {
    Program: ($) => seq(repeat($["Statement"]!), optional($["EndStmt"]!)),

    Statement: ($) => choice($["ObjectBlock"]!, $["GroupBlock"]!, $["PointerAssignment"]!, $["AttributeAssignment"]!),

    ObjectBlock: ($) =>
      seq(
        semanticToken("keyword", "OBJECT"),
        semanticToken("operator", "="),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        repeat($["Statement"]!),
        semanticToken("keyword", "END_OBJECT"),
        optional(seq(semanticToken("operator", "="), $["Identifier"]!)),
      ),

    GroupBlock: ($) =>
      seq(
        semanticToken("keyword", "GROUP"),
        semanticToken("operator", "="),
        field("name", semanticToken("namespace", $["Identifier"]!, ["declaration"])),
        repeat($["Statement"]!),
        semanticToken("keyword", "END_GROUP"),
        optional(seq(semanticToken("operator", "="), $["Identifier"]!)),
      ),

    PointerAssignment: ($) =>
      seq(
        "^",
        field("key", semanticToken("property", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", $["Value"]!),
      ),

    AttributeAssignment: ($) =>
      seq(
        field("key", semanticToken("property", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", $["Value"]!),
      ),

    Value: ($) => choice(seq($["ScalarValue"]!, optional($["UnitAnnotation"]!)), $["SequenceValue"]!, $["SetValue"]!),

    ScalarValue: ($) =>
      choice($["DateTimeLiteral"]!, $["NumberLiteral"]!, $["StringLiteral"]!, $["SymbolLiteral"]!, $["Identifier"]!),

    SequenceValue: ($) => seq("(", optional(seq($["Value"]!, repeat(seq(",", $["Value"]!)))), ")"),

    SetValue: ($) => seq("{", optional(seq($["Value"]!, repeat(seq(",", $["Value"]!)))), "}"),

    UnitAnnotation: () => semanticToken("type", /<[^>\r\n]+>/),
    EndStmt: () => semanticToken("keyword", "END"),
    DateTimeLiteral: () => semanticToken("string", /\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"]*"/),
    SymbolLiteral: () => semanticToken("string", /'[^']*'/),
    Identifier: () => semanticToken("variable", /[A-Za-z][A-Za-z0-9_.:-]*/),
    Comment: () => semanticToken("comment", /\/\*([^*]|\*+[^*/])*\*+\//),
  },
});
