// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/easy5 — Formal DSL Grammar Specification.
 *
 * Declarative EASY5 model deck grammar defined via @modelscript/dsl language combinators,
 * enabling compilation into native WebAssembly GLR parse tables and linear memory CST.
 */

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";

export const easy5DeckGrammar = language({
  name: "Easy5Deck",
  word: ($) => $.Identifier,
  extras: ($) => [/\s+/, $.CommentLine],
  lsp: {
    folding: ["ComponentsSection", "ConnectionsSection", "TablesSection"],
    outline: ["ModelHeader", "ComponentDef", "ConnectionDef"],
  },
  rules: {
    Deck: ($) =>
      seq(
        $.ModelHeader,
        optional($.TitleHeader),
        repeat(choice($.ComponentsSection, $.ConnectionsSection, $.TablesSection)),
      ),

    ModelHeader: ($) =>
      seq(semanticToken("keyword", "MODEL:"), field("name", semanticToken("class", $.Identifier, ["declaration"]))),

    TitleHeader: ($) => seq(semanticToken("keyword", "TITLE:"), field("title", $.StringLiteral)),

    ComponentsSection: ($) => seq(semanticToken("keyword", "COMPONENTS:"), repeat($.ComponentDef)),

    ComponentDef: ($) =>
      seq(
        field("id", semanticToken("variable", $.Identifier, ["declaration"])),
        semanticToken("keyword", "TYPE="),
        field("type", semanticToken("type", $.TypeIdentifier)),
        optional(seq(semanticToken("property", "TITLE="), field("title", $.StringLiteral))),
        optional(seq(semanticToken("property", "X="), field("x", $.NumberLiteral))),
        optional(seq(semanticToken("property", "Y="), field("y", $.NumberLiteral))),
        repeat(choice($.ParamBlock, $.StateBlock)),
      ),

    ParamBlock: ($) => seq(semanticToken("property", "XP:"), field("bindings", repeat($.ParamBinding))),

    StateBlock: ($) => seq(semanticToken("property", "S0:"), field("states", repeat($.ParamBinding))),

    ParamBinding: ($) =>
      seq(
        field("param", semanticToken("parameter", $.Identifier, ["declaration"])),
        semanticToken("operator", "="),
        field("value", choice($.NumberLiteral, $.Identifier, $.StringLiteral)),
        optional(","),
      ),

    ConnectionsSection: ($) => seq(semanticToken("keyword", "CONNECTIONS:"), repeat($.ConnectionDef)),

    ConnectionDef: ($) =>
      seq(
        field("fromComp", $.Identifier),
        ".",
        field("fromPort", semanticToken("property", $.Identifier)),
        semanticToken("operator", choice("->", "TO")),
        field("toComp", $.Identifier),
        ".",
        field("toPort", semanticToken("property", $.Identifier)),
      ),

    TablesSection: ($) => seq(semanticToken("keyword", "TABLES:"), repeat($.TableDef)),

    TableDef: ($) =>
      seq(
        semanticToken("keyword", "TABLE"),
        field("id", semanticToken("class", $.Identifier, ["declaration"])),
        repeat($.NumberLiteral),
        semanticToken("keyword", "END TABLE"),
      ),

    TypeIdentifier: ($) =>
      seq(semanticToken("namespace", $.Identifier), optional(seq("/", semanticToken("type", $.Identifier)))),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[-+]?(?:[0-9]*\.[0-9]+|[0-9]+)(?:[eE][-+]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\r\n]*"|'[^'\r\n]*'/),
    CommentLine: () => semanticToken("comment", /[*#][^\r\n]*/),
  },
});
