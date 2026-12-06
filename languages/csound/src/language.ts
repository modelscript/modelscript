// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { CsoundErrorCode } from "./errors.js";
import { csoundIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * Csound / MUSIC-N (1957–1985, MIT).
 */
export const csoundLanguage = language({
  name: "csound",
  fileExtensions: [".orc", ".sco", ".csd"],
  maturity: "experimental",
  indexing: csoundIndexing,
  lsp: {
    fileExtensions: [".orc", ".sco", ".csd"],
  },
  errorCodes: CsoundErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["CsdTag"]!,
          $["InstrBlock"]!,
          $["HeaderAssignment"]!,
          $["AssignmentStmt"]!,
          $["OpcodeStmt"]!,
          $["ScoreStmt"]!,
          $["Comment"]!,
        ),
      ),

    CsdTag: () => semanticToken("keyword", /<\/?Cs[A-Za-z]+>/),

    InstrBlock: ($) =>
      seq(
        semanticToken("keyword", "instr"),
        field("id", choice($["NumberLiteral"]!, $["Identifier"]!)),
        repeat(choice($["AssignmentStmt"]!, $["OpcodeStmt"]!, $["Comment"]!)),
        semanticToken("keyword", "endin"),
      ),

    HeaderAssignment: ($) =>
      seq(
        field("target", semanticToken("parameter", choice("sr", "kr", "ksmps", "nchnls", "0dbfs"), ["declaration"])),
        semanticToken("operator", "="),
        field("expr", $["Expr"]!),
      ),

    AssignmentStmt: ($) =>
      seq(
        field("target", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("expr", $["Expr"]!),
      ),

    OpcodeStmt: ($) =>
      choice(
        seq(
          field("target", semanticToken("variable", $["Identifier"]!, ["declaration"])),
          field("opcode", semanticToken("function", $["Identifier"]!)),
          $["ArgList"]!,
        ),
        seq(
          field("opcode", semanticToken("function", choice("out", "outs", "outq", "print", "prints", "display"))),
          $["ArgList"]!,
        ),
      ),

    ScoreStmt: ($) =>
      choice(
        seq(
          field("opcode", semanticToken("keyword", choice("f", "i", "t", "s", "a"))),
          $["SignedNumber"]!,
          repeat($["SignedNumber"]!),
        ),
        semanticToken("keyword", "e"),
      ),

    ArgList: ($) => seq($["Expr"]!, repeat(seq(",", $["Expr"]!))),

    Expr: ($) => seq($["Term"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["Term"]!))),

    Term: ($) => seq($["Factor"]!, repeat(seq(semanticToken("operator", choice("*", "/", "%")), $["Factor"]!))),

    Factor: ($) =>
      choice(
        seq(semanticToken("operator", choice("+", "-")), $["Factor"]!),
        seq($["Primary"]!, optional(seq(semanticToken("operator", "^"), $["Factor"]!))),
      ),

    Primary: ($) => choice($["CallExpr"]!, $["NumberLiteral"]!, $["Identifier"]!, seq("(", $["Expr"]!, ")")),

    CallExpr: ($) =>
      seq(field("callee", semanticToken("function", $["Identifier"]!)), "(", optional($["ArgList"]!), ")"),

    SignedNumber: ($) => seq(optional(choice("+", "-")), $["NumberLiteral"]!),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    Comment: () => semanticToken("comment", /;[^\r\n]*/),
  },
});
