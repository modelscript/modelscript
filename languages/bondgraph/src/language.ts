// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { BondgraphErrorCode } from "./errors.js";
import { bondgraphIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR grammar specification for
 * ENPORT / Bond Graph physical system modeling (1960s-1970s, Paynter & Rosenberg).
 */
export const bondgraphLanguage = language({
  name: "bondgraph",
  fileExtensions: [".bg", ".enp", ".enport"],
  maturity: "experimental",
  indexing: bondgraphIndexing,
  lsp: {
    fileExtensions: [".bg", ".enp", ".enport"],
  },
  errorCodes: BondgraphErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["SystemStmt"]!,
          $["ElementDecl"]!,
          $["NodeElementDecl"]!,
          $["JunctionDecl"]!,
          $["ParamDecl"]!,
          $["InconDecl"]!,
          $["BondStmt"]!,
          $["DirectBondStmt"]!,
          $["ControlKeyword"]!,
          $["Comment"]!,
        ),
      ),

    SystemStmt: ($) =>
      seq(
        semanticToken("keyword", "SYSTEM"),
        field("name", semanticToken("namespace", $["Identifier"]!, ["declaration"])),
      ),

    ElementType: () => semanticToken("type", choice("SE", "SF", "I", "C", "R", "TF", "GY")),

    ElementDecl: ($) =>
      seq(
        field("kind", $["ElementType"]!),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        optional(seq(semanticToken("operator", "="), field("value", choice($["NumberLiteral"]!, $["Identifier"]!)))),
      ),

    NodeElementDecl: ($) =>
      seq(
        semanticToken("keyword", choice("NODE", "ELEMENT")),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        field("kind", choice($["ElementType"]!, $["NumberLiteral"]!)),
        optional(seq(semanticToken("operator", "="), field("value", choice($["NumberLiteral"]!, $["Identifier"]!)))),
      ),

    JunctionDecl: ($) =>
      seq(
        semanticToken("keyword", "JUNCTION"),
        field("kind", $["NumberLiteral"]!),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
      ),

    ParamDecl: ($) =>
      seq(semanticToken("keyword", choice("PARAM", "PARAMETER")), $["ParamItem"]!, repeat(seq(",", $["ParamItem"]!))),

    InconDecl: ($) =>
      seq(semanticToken("keyword", choice("INCON", "IC")), $["ParamItem"]!, repeat(seq(",", $["ParamItem"]!))),

    ParamItem: ($) =>
      seq(
        field("name", semanticToken("parameter", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", $["NumberLiteral"]!),
      ),

    BondStmt: ($) =>
      seq(
        semanticToken("keyword", "BOND"),
        field("source", $["Endpoint"]!),
        semanticToken("operator", "->"),
        field("target", $["Endpoint"]!),
      ),

    DirectBondStmt: ($) =>
      seq(field("source", $["Endpoint"]!), semanticToken("operator", "->"), field("target", $["Endpoint"]!)),

    Endpoint: ($) => choice($["Identifier"]!, $["NumberLiteral"]!),

    ControlKeyword: () => semanticToken("keyword", choice("END", "STOP")),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),

    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),

    Comment: () => semanticToken("comment", /(?:#[^\r\n]*|\*[^\r\n]*)/),
  },
});
