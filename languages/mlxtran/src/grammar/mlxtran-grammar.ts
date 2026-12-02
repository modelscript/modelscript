// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/mlxtran — Formal DSL Grammar Specification.
 *
 * Declarative Monolix MLXTRAN pharmacometrics grammar defined via @modelscript/dsl,
 * enabling compilation into native WebAssembly GLR parse tables and linear-memory CST.
 */

import { choice, field, language, optional, prec, repeat, semanticToken, seq } from "@modelscript/dsl";

export const mlxtranGrammar = language({
  name: "Mlxtran",
  word: ($) => $.Identifier,
  extras: ($) => [/[ \t\r\n]+/, $.CommentLine],
  lsp: {
    folding: ["Section", "InputDeclaration", "MacroCall"],
    outline: ["Section", "InputDeclaration", "DerivativeEquation", "AssignmentEquation", "MacroCall"],
  },
  rules: {
    Model: ($) => repeat(choice($.Section, $.Statement, $.CommentLine)),

    Section: ($) =>
      seq(
        "[",
        semanticToken(
          "namespace",
          field("sectionName", choice("LONGITUDINAL", "INDIVIDUAL", "POPULATION", "COVARIATE", "FIT", $.Identifier)),
          ["declaration"],
        ),
        "]",
      ),

    Statement: ($) =>
      choice(
        $.InputDeclaration,
        $.EquationHeader,
        $.PkHeader,
        $.OutputHeader,
        $.DerivativeEquation,
        $.AssignmentEquation,
        $.MacroCall,
      ),

    InputDeclaration: ($) =>
      seq(
        semanticToken("keyword", "input"),
        semanticToken("operator", "="),
        "{",
        optional(seq(field("param", $.InputItem), repeat(seq(",", field("param", $.InputItem))))),
        "}",
      ),

    InputItem: ($) =>
      seq(
        semanticToken("parameter", field("name", $.Identifier), ["declaration"]),
        optional(
          seq(
            semanticToken("operator", "="),
            choice(
              $.NumberLiteral,
              seq("{", optional(seq(field("prop", $.InputProp), repeat(seq(",", field("prop", $.InputProp))))), "}"),
            ),
          ),
        ),
      ),

    InputProp: ($) =>
      seq(
        semanticToken("property", field("key", $.Identifier)),
        semanticToken("operator", "="),
        field("value", choice($.NumberLiteral, $.Identifier)),
      ),

    EquationHeader: () => semanticToken("keyword", choice("EQUATION:", "equation:")),

    PkHeader: () => semanticToken("keyword", choice("PK:", "pk:")),

    OutputHeader: ($) =>
      seq(
        semanticToken("keyword", choice("output", "OUTPUT:", "output:")),
        optional(semanticToken("operator", "=")),
        "{",
        optional(seq($.Identifier, repeat(seq(",", $.Identifier)))),
        "}",
      ),

    DerivativeEquation: ($) =>
      seq(
        field("lhs", seq(semanticToken("keyword", "ddt_"), $.Identifier)),
        semanticToken("operator", "="),
        field("rhs", $.Expression),
      ),

    AssignmentEquation: ($) =>
      seq(field("lhs", $.Identifier), semanticToken("operator", "="), field("rhs", $.Expression)),

    MacroCall: ($) =>
      seq(
        semanticToken(
          "macro",
          field("macroName", choice("compartment", "iv", "oral", "transfer", "elimination", $.Identifier)),
        ),
        "(",
        optional(seq(field("arg", $.MacroArg), repeat(seq(",", field("arg", $.MacroArg))))),
        ")",
      ),

    MacroArg: ($) =>
      seq(
        semanticToken("parameter", field("argName", $.Identifier)),
        semanticToken("operator", "="),
        field("argValue", choice($.NumberLiteral, $.Identifier)),
      ),

    Expression: ($) => choice($.BinaryExpr, $.UnaryExpr, $.PrimaryExpr),

    BinaryExpr: ($) =>
      choice(
        prec.left(1, seq($.Expression, semanticToken("operator", choice("+", "-")), $.Expression)),
        prec.left(2, seq($.Expression, semanticToken("operator", choice("*", "/")), $.Expression)),
        prec.right(3, seq($.Expression, semanticToken("operator", "^"), $.Expression)),
      ),

    UnaryExpr: ($) => prec.right(4, seq(semanticToken("operator", choice("-", "+")), $.Expression)),

    CallExpr: ($) =>
      seq(
        semanticToken("function", field("func", $.Identifier)),
        "(",
        optional(seq($.Expression, repeat(seq(",", $.Expression)))),
        ")",
      ),

    PrimaryExpr: ($) => choice($.NumberLiteral, $.CallExpr, $.Identifier, seq("(", $.Expression, ")")),

    CommentLine: () => semanticToken("comment", /;[^\n]*|#[^\n]*/),
    Identifier: () => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[-+]?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?/),
  },
});
