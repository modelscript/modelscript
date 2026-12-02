// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/topas — Formal DSL Grammar Specification.
 *
 * Declarative TOPAS & GATE Monte Carlo particle therapy deck grammar defined via @modelscript/dsl,
 * enabling compilation into native WebAssembly GLR parse tables and linear-memory CST.
 */

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";

export const topasDeckGrammar = language({
  name: "TopasDeck",
  word: ($) => $.Identifier,
  extras: ($) => [/\s+/, $.CommentLine],
  lsp: {
    folding: ["ParameterAssignment", "GateCommand"],
    outline: ["ParameterAssignment", "IncludeDirective", "GateCommand"],
  },
  rules: {
    Deck: ($) => repeat(choice($.Statement, $.CommentLine)),

    Statement: ($) => choice($.ParameterAssignment, $.VectorAssignment, $.IncludeDirective, $.GateCommand),

    ParameterAssignment: ($) =>
      seq(
        field("typePrefix", $.ScalarPrefix),
        semanticToken("operator", ":"),
        field("path", $.ParamPath),
        semanticToken("operator", "="),
        field("value", choice($.NumberLiteral, $.StringLiteral, $.Identifier)),
        optional(semanticToken("type", field("unit", $.Identifier))),
      ),

    VectorAssignment: ($) =>
      seq(
        field("typePrefix", $.VectorPrefix),
        semanticToken("operator", ":"),
        field("path", $.ParamPath),
        semanticToken("operator", "="),
        field("count", choice($.NumberLiteral, $.Identifier)),
        repeat(field("item", choice($.NumberLiteral, $.StringLiteral, $.Identifier))),
      ),

    IncludeDirective: ($) =>
      seq(
        semanticToken("keyword", "includeFile"),
        semanticToken("operator", "="),
        field("path", choice($.StringLiteral, $.Identifier)),
      ),

    GateCommand: ($) =>
      seq(field("command", $.GatePath), repeat(field("arg", choice($.NumberLiteral, $.StringLiteral, $.Identifier)))),

    ScalarPrefix: () => semanticToken("type", choice("d", "i", "b", "s", "u")),
    VectorPrefix: () => semanticToken("type", choice("dv", "iv", "bv", "sv", "uv")),

    ParamPath: () => semanticToken("property", /[a-zA-Z_][a-zA-Z0-9_.-]*\/[a-zA-Z0-9_/.-]*/),
    GatePath: () => semanticToken("function", /\/gate\/[a-zA-Z0-9_/.-]*/),

    CommentLine: () => semanticToken("comment", /([#].*)/),
    Identifier: () => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_.]*/),
    NumberLiteral: () => semanticToken("number", /[-+]?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/),
  },
});
