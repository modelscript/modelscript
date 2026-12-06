// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";
import { AplErrorCode } from "./errors.js";
import { aplIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for **APL** (1962/1966, Iverson).
 */
export const aplLanguage = language({
  name: "apl",
  displayName: "APL",
  fileExtensions: [".apl", ".aplf", ".dyalog"],
  maturity: "experimental",
  indexing: aplIndexing,
  lsp: {
    fileExtensions: [".apl", ".aplf", ".dyalog"],
    folding: ["TradfnBlock", "DfnExpr"],
    outline: ["TradfnBlock", "AssignStmt"],
  },
  errorCodes: AplErrorCode,

  extras: () => [/[ \t]+/, semanticToken("comment", /⍝[^\r\n]*/)],

  word: ($) => $["Identifier"]!,

  rules: {
    Program: ($) => seq(repeat($["LineBreak"]!), optional($["TopLevelBody"]!)),

    TopLevelBody: ($) => seq($["TopLevelItem"]!, optional(seq(repeat1($["LineBreak"]!), optional($["TopLevelBody"]!)))),

    TopLevelItem: ($) => choice($["TradfnBlock"]!, $["Statement"]!),

    TradfnBlock: ($) =>
      seq(
        semanticToken("keyword", "∇"),
        field("header", $["TradfnHeader"]!),
        repeat1($["LineBreak"]!),
        optional($["TradfnBody"]!),
        semanticToken("keyword", "∇"),
      ),

    TradfnBody: ($) => seq($["Statement"]!, optional(seq(repeat1($["LineBreak"]!), optional($["TradfnBody"]!)))),

    TradfnHeader: ($) =>
      seq(
        $["Identifier"]!,
        choice(seq(semanticToken("operator", "←"), repeat1($["Identifier"]!)), repeat($["Identifier"]!)),
        repeat(seq(";", $["Identifier"]!)),
      ),

    Statement: ($) => choice($["QuadAssignStmt"]!, $["AssignStmt"]!, $["ExprStmt"]!),

    QuadAssignStmt: ($) =>
      seq(field("target", $["QuadVar"]!), semanticToken("operator", "←"), field("expr", $["Expr"]!)),

    AssignStmt: ($) =>
      seq(field("target", $["Identifier"]!), semanticToken("operator", "←"), field("expr", $["Expr"]!)),

    ExprStmt: ($) => $["Expr"]!,

    Expr: ($) => repeat1($["ExprAtom"]!),

    ExprAtom: ($) =>
      choice(
        $["ParenExpr"]!,
        $["IndexExpr"]!,
        $["DfnExpr"]!,
        $["DerivedOp"]!,
        $["AplOp"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        $["QuadVar"]!,
        $["Identifier"]!,
      ),

    ParenExpr: ($) => seq("(", optional($["Expr"]!), ")"),

    IndexExpr: ($) => seq("[", optional($["Expr"]!), repeat(seq(";", optional($["Expr"]!))), "]"),

    DfnExpr: ($) => seq("{", repeat($["LineBreak"]!), optional($["DfnBody"]!), "}"),

    DfnBody: ($) => seq($["Statement"]!, optional(seq(repeat1($["LineBreak"]!), optional($["DfnBody"]!)))),

    DerivedOp: ($) =>
      choice(
        seq($["AplOp"]!, choice("/", "\\", "⌿", "⍀")),
        seq("∘", ".", $["AplOp"]!),
        seq($["AplOp"]!, ".", $["AplOp"]!),
      ),

    AplOp: () => semanticToken("operator", /[+\-×÷⋆⍟○⍴⍳⌈⌊⌽⊖⍉∼~|!?=≠<≤>≥∧∨⍲⍱,⍪↑↓∈⍸⊥⊤⌹⊂⊃∩∪]/),
    Identifier: () => semanticToken("variable", /[A-Za-z_∆⍙⍺⍵][A-Za-z0-9_∆⍙⍺⍵]*/),
    QuadVar: () => semanticToken("macro", /⎕[A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /¯?(?:\d+\.?\d*|\.\d+)(?:[eE]¯?[+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /'(?:[^'\r\n]|'')*'/),
    LineBreak: () => /(?:\r?\n|⋄)+/,
  },
});

export default aplLanguage;
