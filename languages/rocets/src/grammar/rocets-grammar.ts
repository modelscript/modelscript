// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/rocets — Formal DSL Grammar Specification.
 *
 * Declarative NASA ROCETS rocket propulsion deck grammar defined via @modelscript/dsl,
 * enabling compilation into native WebAssembly GLR parse tables and linear memory CST.
 */

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";

export const rocetsDeckGrammar = language({
  name: "RocetsDeck",
  word: ($) => $.Identifier,
  extras: ($) => [/\s+/, semanticToken("comment", $.CommentLine)],
  lsp: {
    folding: ["SubroutineBlock", "UserCodeBlock"],
    outline: ["SubroutineHeader", "ModuleDef", "LinkDef"],
  },
  rules: {
    Deck: ($) => repeat(choice($.SubroutineBlock, $.UserCodeBlock)),

    SubroutineBlock: ($) =>
      seq(
        $.SubroutineHeader,
        optional($.TitleDirective),
        repeat(choice($.ModuleDef, $.LinkDef, $.ParamDirective)),
        semanticToken("keyword", choice("END SUBROUTINE", "END")),
      ),

    SubroutineHeader: ($) =>
      seq(
        semanticToken("keyword", "SUBROUTINE"),
        field("name", semanticToken("function", $.Identifier, ["declaration"])),
      ),

    TitleDirective: ($) =>
      seq(semanticToken("macro", "TITLE"), semanticToken("operator", "="), field("title", $.StringLiteral)),

    ModuleDef: ($) =>
      seq(
        field("id", semanticToken("variable", $.Identifier, ["declaration"])),
        ",",
        field("type", semanticToken("type", $.Identifier)),
        optional(seq(",", optional(field("title", $.StringLiteral)))),
        optional(seq(",", repeat($.ParamAssignment))),
      ),

    LinkDef: ($) =>
      seq(
        field("fromModule", semanticToken("variable", $.Identifier)),
        ".",
        field("fromPort", semanticToken("property", $.Identifier)),
        semanticToken("operator", choice("->", "TO")),
        field("toModule", semanticToken("variable", $.Identifier)),
        ".",
        field("toPort", semanticToken("property", $.Identifier)),
      ),

    ParamDirective: ($) =>
      seq(field("module", semanticToken("variable", $.Identifier)), ":", repeat($.ParamAssignment)),

    ParamAssignment: ($) =>
      seq(
        field("param", semanticToken("parameter", $.Identifier, ["declaration"])),
        semanticToken("operator", "="),
        field("value", choice($.NumberLiteral, $.Identifier, $.StringLiteral)),
        optional(","),
      ),

    UserCodeBlock: ($) =>
      seq(
        semanticToken("keyword", "USER_CODE"),
        field("name", optional(semanticToken("function", $.Identifier, ["declaration"]))),
        field("code", repeat(choice($.Identifier, $.NumberLiteral, $.Operator))),
        semanticToken("keyword", "END_USER_CODE"),
      ),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[-+]?(?:[0-9]*\.[0-9]+|[0-9]+)(?:[eE][-+]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\r\n]*"|'[^'\r\n]*'/),
    CommentLine: () => semanticToken("comment", /[*#C!][^\r\n]*/),
    Operator: () => semanticToken("operator", /[=+\-*/()><,:]+/),
  },
});
