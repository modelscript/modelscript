// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/nmodl — Formal DSL Grammar Specification.
 *
 * Declarative NEURON NMODL electrophysiology grammar defined via @modelscript/dsl,
 * enabling compilation into native WebAssembly GLR parse tables and linear-memory CST.
 */

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";

export const nmodlGrammar = language({
  name: "Nmodl",
  word: ($) => $.Identifier,
  extras: ($) => [/[ \t\r\n]+/, $.CommentLine],
  lsp: {
    folding: [
      "NeuronBlock",
      "UnitsBlock",
      "ParameterBlock",
      "StateBlock",
      "AssignedBlock",
      "BreakpointBlock",
      "DerivativeBlock",
      "ProcedureBlock",
      "FunctionBlock",
    ],
    outline: [
      "TitleBlock",
      "NeuronBlock",
      "ParameterBlock",
      "StateBlock",
      "BreakpointBlock",
      "DerivativeBlock",
      "ProcedureBlock",
      "FunctionBlock",
    ],
  },
  rules: {
    Document: ($) => repeat(choice($.Block, $.CommentLine)),

    Block: ($) =>
      choice(
        $.TitleBlock,
        $.NeuronBlock,
        $.UnitsBlock,
        $.ParameterBlock,
        $.StateBlock,
        $.AssignedBlock,
        $.BreakpointBlock,
        $.DerivativeBlock,
        $.InitialBlock,
        $.ProcedureBlock,
        $.FunctionBlock,
      ),

    TitleBlock: ($) => seq(semanticToken("keyword", choice("TITLE", "title")), field("title", repeat($.Identifier))),

    NeuronBlock: ($) => seq(semanticToken("keyword", choice("NEURON", "neuron")), "{", repeat($.NeuronStatement), "}"),

    NeuronStatement: ($) =>
      choice(
        seq(
          semanticToken("keyword", choice("SUFFIX", "suffix")),
          semanticToken("namespace", field("suffix", $.Identifier)),
        ),
        seq(
          semanticToken("keyword", choice("NONSPECIFIC_CURRENT", "nonspecific_current")),
          repeat(choice($.Identifier, ",")),
        ),
        seq(
          semanticToken("keyword", choice("USEION", "useion")),
          semanticToken("type", field("ion", $.Identifier)),
          repeat(
            choice(
              seq(semanticToken("keyword", choice("READ", "read")), repeat(choice($.Identifier, ","))),
              seq(semanticToken("keyword", choice("WRITE", "write")), repeat(choice($.Identifier, ","))),
              seq(semanticToken("keyword", choice("VALENCE", "valence")), choice($.NumberLiteral, $.Identifier)),
            ),
          ),
        ),
        seq(semanticToken("keyword", choice("RANGE", "range")), repeat(choice($.Identifier, ","))),
        seq(semanticToken("keyword", choice("GLOBAL", "global")), repeat(choice($.Identifier, ","))),
      ),

    UnitsBlock: ($) =>
      seq(semanticToken("keyword", choice("UNITS", "units")), "{", repeat(choice($.UnitsDef, $.CommentLine)), "}"),

    UnitsDef: ($) =>
      seq(
        "(",
        semanticToken("type", field("unit", $.Identifier)),
        ")",
        semanticToken("operator", "="),
        "(",
        field("target", choice($.NumberLiteral, $.Identifier)),
        ")",
      ),

    ParameterBlock: ($) =>
      seq(
        semanticToken("keyword", choice("PARAMETER", "parameter")),
        "{",
        repeat(choice($.ParameterDecl, $.CommentLine)),
        "}",
      ),

    ParameterDecl: ($) =>
      seq(
        semanticToken("parameter", field("name", $.Identifier), ["declaration"]),
        optional(seq(semanticToken("operator", "="), field("value", choice($.NumberLiteral, $.Identifier)))),
        optional(
          seq(
            "(",
            semanticToken("type", field("unit", seq($.Identifier, repeat(seq(choice("/", "*"), $.Identifier))))),
            ")",
          ),
        ),
        optional(
          seq(
            semanticToken("operator", "<"),
            choice($.NumberLiteral, $.Identifier),
            ",",
            choice($.NumberLiteral, $.Identifier),
            semanticToken("operator", ">"),
          ),
        ),
      ),

    StateBlock: ($) =>
      seq(semanticToken("keyword", choice("STATE", "state")), "{", repeat(choice($.StateDecl, $.CommentLine)), "}"),

    StateDecl: ($) =>
      seq(
        semanticToken("property", field("name", $.Identifier), ["declaration"]),
        optional(seq("(", semanticToken("type", field("unit", $.Identifier)), ")")),
      ),

    AssignedBlock: ($) =>
      seq(
        semanticToken("keyword", choice("ASSIGNED", "assigned")),
        "{",
        repeat(choice($.StateDecl, $.CommentLine)),
        "}",
      ),

    BreakpointBlock: ($) =>
      seq(
        semanticToken("keyword", choice("BREAKPOINT", "breakpoint")),
        "{",
        repeat(choice($.Statement, $.CommentLine)),
        "}",
      ),

    DerivativeBlock: ($) =>
      seq(
        semanticToken("keyword", choice("DERIVATIVE", "derivative")),
        semanticToken("function", field("blockName", $.Identifier), ["declaration"]),
        "{",
        repeat(choice($.Statement, $.CommentLine)),
        "}",
      ),

    InitialBlock: ($) =>
      seq(semanticToken("keyword", choice("INITIAL", "initial")), "{", repeat(choice($.Statement, $.CommentLine)), "}"),

    ProcedureBlock: ($) =>
      seq(
        semanticToken("keyword", choice("PROCEDURE", "procedure")),
        semanticToken("function", field("name", $.Identifier), ["declaration"]),
        "(",
        optional(seq($.ProcedureArg, repeat(seq(",", $.ProcedureArg)))),
        ")",
        "{",
        repeat(choice($.Statement, $.CommentLine)),
        "}",
      ),

    ProcedureArg: ($) =>
      seq(
        semanticToken("parameter", field("name", $.Identifier), ["declaration"]),
        optional(seq("(", semanticToken("type", field("unit", $.Identifier)), ")")),
      ),

    FunctionBlock: ($) =>
      seq(
        semanticToken("keyword", choice("FUNCTION", "function")),
        semanticToken("function", field("name", $.Identifier), ["declaration"]),
        "(",
        optional(seq($.ProcedureArg, repeat(seq(",", $.ProcedureArg)))),
        ")",
        optional(seq("(", semanticToken("type", field("unit", $.Identifier)), ")")),
        "{",
        repeat(choice($.Statement, $.CommentLine)),
        "}",
      ),

    Statement: ($) =>
      choice($.SolveStatement, $.DerivativeEquation, $.AssignmentEquation, $.CallStatement, $.IfStatement),

    SolveStatement: ($) =>
      seq(
        semanticToken("keyword", choice("SOLVE", "solve")),
        field("target", $.Identifier),
        optional(seq(semanticToken("keyword", choice("METHOD", "method")), field("method", $.Identifier))),
      ),

    DerivativeEquation: ($) =>
      seq(
        field("lhs", seq($.Identifier, semanticToken("operator", "'"))),
        semanticToken("operator", "="),
        field("rhs", $.Expression),
      ),

    AssignmentEquation: ($) =>
      seq(field("lhs", $.Identifier), semanticToken("operator", "="), field("rhs", $.Expression)),

    CallStatement: ($) =>
      seq(
        semanticToken("function", field("func", $.Identifier)),
        "(",
        optional(seq($.Expression, repeat(seq(",", $.Expression)))),
        ")",
      ),

    IfStatement: ($) =>
      seq(
        semanticToken("keyword", choice("IF", "if")),
        "(",
        field("cond", $.Expression),
        ")",
        "{",
        repeat($.Statement),
        "}",
        optional(seq(semanticToken("keyword", choice("ELSE", "else")), "{", repeat($.Statement), "}")),
      ),

    Expression: ($) => choice($.BinaryExpr, $.UnaryExpr, $.CallExpr, $.PrimaryExpr),

    BinaryExpr: ($) =>
      seq(
        $.PrimaryExpr,
        semanticToken("operator", choice("+", "-", "*", "/", "^", "<", ">", "<=", ">=", "==")),
        choice($.BinaryExpr, $.PrimaryExpr),
      ),

    UnaryExpr: ($) => seq(semanticToken("operator", choice("-", "+")), $.PrimaryExpr),

    CallExpr: ($) =>
      seq(
        semanticToken("function", field("func", $.Identifier)),
        "(",
        optional(seq($.Expression, repeat(seq(",", $.Expression)))),
        ")",
      ),

    PrimaryExpr: ($) => choice($.NumberLiteral, $.Identifier, seq("(", $.Expression, ")")),

    CommentLine: () => semanticToken("comment", /:[^\n]*|\?[^\n]*/),
    Identifier: () => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[-+]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][-+]?[0-9]+)?/),
  },
});
