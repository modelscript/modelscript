// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/zener — Formal Zener (`.zen` Starlark) DSL Grammar Specification.
 *
 * Compiled into native WebAssembly GLR parse tables by `@modelscript/dsl`.
 */

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";

export const zenerGrammar = language({
  name: "Zener",
  word: ($) => $.Identifier,
  extras: ($) => [/\s+/, $.Comment],
  lsp: {
    folding: ["DefStmt", "ForStmt", "IfStmt"],
    outline: ["LoadStmt", "DefStmt", "AssignStmt"],
  },
  conflicts: ($) => [
    [$.AssignStmt, $.ExprStmt],
    [$.LoadStmt, $._Token],
  ],
  rules: {
    File: ($) => repeat($.Statement),

    Statement: ($) =>
      choice(
        $.LoadStmt,
        $.DefStmt,
        $.ForStmt,
        $.IfStmt,
        $.ElifStmt,
        $.ElseStmt,
        $.ReturnStmt,
        $.PassStmt,
        $.AssignStmt,
        $.ExprStmt,
      ),

    LoadStmt: ($) =>
      seq(
        semanticToken("keyword", "load"),
        "(",
        field("path", $.StringLiteral),
        repeat(seq(",", field("binding", choice($.StringLiteral, seq($.Identifier, "=", $.StringLiteral))))),
        optional(","),
        ")",
      ),

    DefStmt: ($) =>
      seq(
        semanticToken("keyword", "def"),
        semanticToken("function", field("name", $.Identifier), ["declaration"]),
        "(",
        repeat($._Token),
        ")",
        ":",
      ),

    ForStmt: ($) =>
      seq(semanticToken("keyword", "for"), repeat($._Token), semanticToken("keyword", "in"), repeat($._Token), ":"),

    IfStmt: ($) => seq(semanticToken("keyword", "if"), repeat($._Token), ":"),

    ElifStmt: ($) => seq(semanticToken("keyword", "elif"), repeat($._Token), ":"),

    ElseStmt: () => seq(semanticToken("keyword", "else"), ":"),

    ReturnStmt: ($) => seq(semanticToken("keyword", "return"), repeat($._Token)),

    PassStmt: () => semanticToken("keyword", "pass"),

    AssignStmt: ($) =>
      seq(
        field("target", $.Identifier),
        repeat(choice(".", "[", "]", $.Identifier, $.NumberLiteral, $.StringLiteral)),
        semanticToken("operator", choice("=", "+=", "-=", "*=")),
        repeat($._Token),
      ),

    ExprStmt: ($) => seq($._Token, repeat($._Token)),

    _Token: ($) => choice($.Keyword, $.StringLiteral, $.NumberLiteral, $.Identifier, $.Operator, $.Punctuation),

    Keyword: () =>
      semanticToken("keyword", choice("and", "or", "not", "in", "if", "else", "for", "True", "False", "None")),

    Operator: () =>
      semanticToken(
        "operator",
        choice("==", "!=", "<=", ">=", "//", "+=", "-=", "*=", "+", "-", "*", "/", "%", "<", ">", "="),
      ),

    Punctuation: () => choice("(", ")", "[", "]", "{", "}", ",", ":", "."),

    StringLiteral: () => semanticToken("string", /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/),

    NumberLiteral: () => semanticToken("number", /0[xX][0-9a-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),

    Comment: () => semanticToken("comment", /#[^\n]*/),
  },
});
