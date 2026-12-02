// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/opendss — Formal DSL Grammar Specification.
 *
 * Declarative OpenDSS distribution grid grammar defined via @modelscript/dsl language combinators,
 * enabling compilation into native WebAssembly GLR parse tables and linear-memory CST.
 */

import { choice, field, language, repeat, semanticToken, seq } from "@modelscript/dsl";

export const openDssGrammar = language({
  name: "OpenDssDeck",
  word: ($) => $.Identifier,
  extras: ($) => [/\s+/, $.CommentLine],
  lsp: {
    folding: ["CircuitDef", "ElementDef"],
    outline: ["CircuitDef", "ElementDef", "CommandDirective"],
  },
  rules: {
    Deck: ($) => repeat(choice($.Statement, $.CommentLine)),

    Statement: ($) =>
      choice($.CircuitDef, $.ElementDef, $.EditDirective, $.SetDirective, $.ContinuationStatement, $.CommandDirective),

    ContinuationStatement: ($) => seq(semanticToken("operator", "~"), repeat($.PropertyAssignment)),

    CircuitDef: ($) =>
      seq(
        semanticToken("keyword", choice("New", "new")),
        semanticToken("type", choice("Circuit", "circuit")),
        semanticToken("operator", "."),
        semanticToken("class", field("name", $.Identifier), ["declaration"]),
        repeat($.PropertyAssignment),
      ),

    ElementDef: ($) =>
      seq(
        semanticToken("keyword", choice("New", "new")),
        field("elementClass", $.ElementClass),
        semanticToken("operator", "."),
        semanticToken("class", field("name", $.Identifier), ["declaration"]),
        repeat($.PropertyAssignment),
      ),

    EditDirective: ($) =>
      seq(
        semanticToken("keyword", choice("Edit", "edit")),
        field("elementClass", $.ElementClass),
        semanticToken("operator", "."),
        semanticToken("class", field("name", $.Identifier)),
        repeat($.PropertyAssignment),
      ),

    ElementClass: () =>
      semanticToken(
        "type",
        choice(
          "Line",
          "line",
          "LineCode",
          "linecode",
          "Transformer",
          "transformer",
          "Load",
          "load",
          "LoadShape",
          "loadshape",
          "Capacitor",
          "capacitor",
          "Generator",
          "generator",
          "PVSystem",
          "pvsystem",
          "Storage",
          "storage",
          "Reactor",
          "reactor",
          "Monitor",
          "monitor",
          "EnergyMeter",
          "energymeter",
          "Relay",
          "relay",
          "Recloser",
          "recloser",
          "Fuse",
          "fuse",
        ),
      ),

    PropertyAssignment: ($) =>
      seq(
        semanticToken("property", field("key", $.Identifier)),
        semanticToken("operator", "="),
        field("value", choice($.MatrixLiteral, $.ArrayLiteral, $.NumberLiteral, $.StringLiteral, $.Identifier)),
      ),

    ArrayLiteral: ($) =>
      choice(
        seq("[", repeat(field("item", choice($.NumberLiteral, $.StringLiteral, $.Identifier))), "]"),
        seq("(", repeat(field("item", choice($.NumberLiteral, $.StringLiteral, $.Identifier))), ")"),
      ),

    MatrixLiteral: ($) =>
      seq(
        semanticToken("operator", "|"),
        repeat(choice($.NumberLiteral, semanticToken("operator", "|"))),
        semanticToken("operator", "|"),
      ),

    SetDirective: ($) =>
      seq(
        semanticToken("keyword", choice("Set", "set")),
        semanticToken("property", field("key", $.Identifier)),
        semanticToken("operator", "="),
        field("value", choice($.NumberLiteral, $.StringLiteral, $.Identifier)),
      ),

    CommandDirective: ($) =>
      choice(
        seq(semanticToken("keyword", choice("Solve", "solve"))),
        seq(semanticToken("keyword", choice("Clear", "clear"))),
        seq(semanticToken("keyword", choice("CalcVoltageBases", "calcvoltagebases"))),
        seq(
          semanticToken("keyword", choice("Redirect", "redirect")),
          field("path", choice($.StringLiteral, $.Identifier)),
        ),
        seq(
          semanticToken("keyword", choice("Compile", "compile")),
          field("path", choice($.StringLiteral, $.Identifier)),
        ),
        seq(
          semanticToken("keyword", choice("BusCoords", "buscoords")),
          field("path", choice($.StringLiteral, $.Identifier)),
        ),
      ),

    CommentLine: () => semanticToken("comment", /([!].*|\/\/.*)/),
    Identifier: () => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[-+]?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/),
  },
});
