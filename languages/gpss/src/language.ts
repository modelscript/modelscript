// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInGpssLibrarySync } from "./catalog/library-package-adapter.js";
import { GpssErrorCode } from "./errors.js";
import { gpssIndexing } from "./indexing.js";

/**
 * DSL language specification for GPSS — General Purpose Simulation System (1961)
 * supporting `.gps`, `.gpss`, and `.sim` discrete-event simulation decks.
 */
export const gpssLanguage = language({
  name: "gpss",
  fileExtensions: [".gps", ".gpss", ".sim"],
  maturity: "beta",
  indexing: gpssIndexing,
  lsp: {
    fileExtensions: [".gps", ".gpss", ".sim"],
  },
  errorCodes: GpssErrorCode,
  extras: ($) => [/[ \t]+/, $["Comment"]!],

  rules: {
    Program: ($) =>
      seq(
        repeat(choice(seq(choice($["Statement"]!, $["FunctionDataLine"]!), $["Newline"]!), $["Newline"]!)),
        optional(choice($["Statement"]!, $["FunctionDataLine"]!)),
      ),

    Statement: ($) =>
      seq(
        optional(field("label", semanticToken("class", $["Identifier"]!, ["declaration"]))),
        field("opcode", $["Opcode"]!),
        optional(field("aux", $["AuxOperator"]!)),
        optional(field("operands", $["OperandList"]!)),
      ),

    Opcode: () =>
      semanticToken(
        "keyword",
        choice(
          "GENERATE",
          "SEIZE",
          "RELEASE",
          "ADVANCE",
          "QUEUE",
          "DEPART",
          "ENTER",
          "LEAVE",
          "TRANSFER",
          "SPLIT",
          "ASSEMBLE",
          "ASSIGN",
          "TEST",
          "GATE",
          "TABULATE",
          "TERMINATE",
          "STORAGE",
          "TABLE",
          "FUNCTION",
          "EQU",
          "START",
          "RESET",
          "CLEAR",
          "END",
          "SIMULATE",
          "RMULT",
        ),
      ),

    AuxOperator: () =>
      semanticToken("enumMember", choice("E", "NE", "G", "GE", "L", "LE", "NU", "U", "SNF", "SF", "SE", "SNE")),

    OperandList: ($) =>
      seq(choice($["Operand"]!, seq(",", $["Operand"]!)), repeat(seq(choice(",", "/"), optional($["Operand"]!)))),

    Operand: ($) => choice($["SnaRef"]!, $["NumberLiteral"]!, $["Identifier"]!),

    FunctionDataLine: ($) =>
      seq(
        $["NumberLiteral"]!,
        ",",
        $["NumberLiteral"]!,
        repeat(seq("/", $["NumberLiteral"]!, ",", $["NumberLiteral"]!)),
      ),

    SnaRef: () => semanticToken("property", /(?:FR|SR|FN|Q|F|S|R|P)\$[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    Newline: () => /\r?\n/,
    Comment: () => semanticToken("comment", /(?:;[^\r\n]*|\*[^\r\n]*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInGpssLibrarySync();
