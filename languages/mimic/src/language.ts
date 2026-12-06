// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { MimicErrorCode } from "./errors.js";
import { mimicIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * MIMIC / MIDAS (1963–1965, Wright-Patterson AFB).
 */
export const mimicLanguage = language({
  name: "mimic",
  fileExtensions: [".mim", ".mimic", ".midas"],
  maturity: "experimental",
  indexing: mimicIndexing,
  lsp: {
    fileExtensions: [".mim", ".mimic", ".midas"],
  },
  errorCodes: MimicErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["ConDecl"]!,
          $["ParDecl"]!,
          $["FinStmt"]!,
          $["HdrStmt"]!,
          $["OutStmt"]!,
          $["EndStmt"]!,
          $["AssignmentStmt"]!,
          $["BlockStmt"]!,
          $["Comment"]!,
        ),
      ),

    ConDecl: ($) => seq(semanticToken("keyword", "CON"), "(", optional($["DeclPairList"]!), ")"),

    ParDecl: ($) => seq(semanticToken("keyword", "PAR"), "(", optional($["DeclPairList"]!), ")"),

    DeclPairList: ($) => seq($["DeclPair"]!, repeat(seq(",", $["DeclPair"]!))),

    DeclPair: ($) =>
      seq(
        field("name", semanticToken("parameter", $["Identifier"]!, ["declaration"])),
        ",",
        field("value", $["SignedNumber"]!),
      ),

    FinStmt: ($) =>
      seq(
        semanticToken("keyword", "FIN"),
        "(",
        field("variable", $["Identifier"]!),
        ",",
        field("limit", $["SignedNumber"]!),
        ")",
      ),

    HdrStmt: ($) => seq(semanticToken("keyword", "HDR"), "(", optional($["IdentifierList"]!), ")"),

    OutStmt: ($) => seq(semanticToken("keyword", "OUT"), "(", optional($["IdentifierList"]!), ")"),

    EndStmt: () => semanticToken("keyword", "END"),

    IdentifierList: ($) => seq($["Identifier"]!, repeat(seq(",", $["Identifier"]!))),

    AssignmentStmt: ($) =>
      seq(
        field("target", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("expr", $["Expr"]!),
      ),

    BlockStmt: ($) =>
      seq(
        field("target", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        field("opcode", semanticToken("function", $["Identifier"]!)),
        $["Expr"]!,
        repeat(seq(",", $["Expr"]!)),
      ),

    Expr: ($) => seq($["Term"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["Term"]!))),

    Term: ($) => seq($["Factor"]!, repeat(seq(semanticToken("operator", choice("*", "/")), $["Factor"]!))),

    Factor: ($) => choice(seq(semanticToken("operator", choice("+", "-")), $["Factor"]!), $["Primary"]!),

    Primary: ($) => choice($["CallExpr"]!, $["NumberLiteral"]!, $["Identifier"]!, seq("(", $["Expr"]!, ")")),

    CallExpr: ($) =>
      seq(
        field("callee", semanticToken("function", $["Identifier"]!)),
        "(",
        optional(seq($["Expr"]!, repeat(seq(",", $["Expr"]!)))),
        ")",
      ),

    SignedNumber: ($) => seq(optional(choice("+", "-")), $["NumberLiteral"]!),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    Comment: () => semanticToken("comment", /\*[^\r\n]*/),
  },
});
