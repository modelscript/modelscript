// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gensys — Formal DSL Grammar Specification.
 *
 * Declarative GENSYS rail vehicle dynamics deck grammar defined via @modelscript/dsl language combinators,
 * enabling compilation into native WebAssembly GLR parse tables and linear-memory CST.
 */

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";

export const gensysDeckGrammar = language({
  name: "GensysDeck",
  word: ($) => $.Identifier,
  extras: ($) => [/\s+/, $.CommentLine],
  conflicts: ($) => [
    [$._OptConicity, $.Identifier],
    [$._OptProfile, $.Identifier],
  ],
  lsp: {
    folding: ["SubsystemDef", "BodyDef", "CouplingDef"],
    outline: ["SubsystemDef", "BodyDef", "WheelsetDef", "CouplingDef", "TrackDef"],
  },
  rules: {
    Deck: ($) => repeat(choice($.Statement, $.CommentLine)),

    Statement: ($) =>
      choice(
        $.ParameterDef,
        $.SubsystemDef,
        $.BodyDef,
        $.WheelsetDef,
        $.BogieDef,
        $.CouplingDef,
        $.TrackDef,
        $.SimulationDef,
      ),

    ParameterDef: ($) =>
      seq(
        optional(semanticToken("keyword", "set")),
        semanticToken("variable", field("name", $.Identifier), ["declaration"]),
        semanticToken("operator", "="),
        field("value", choice($.NumberLiteral, $.StringLiteral, $.Identifier)),
      ),

    SubsystemDef: ($) =>
      seq(
        semanticToken("keyword", choice("subsystem", "sub_system")),
        semanticToken("class", field("name", $.Identifier), ["declaration"]),
        optional(field("file", $.StringLiteral)),
      ),

    BodyDef: ($) =>
      seq(
        semanticToken("keyword", choice("sub_body", "body")),
        semanticToken("class", field("name", $.Identifier), ["declaration"]),
        field("mass", choice($.NumberLiteral, $.Identifier)),
        field("jx", choice($.NumberLiteral, $.Identifier)),
        field("jy", choice($.NumberLiteral, $.Identifier)),
        field("jz", choice($.NumberLiteral, $.Identifier)),
        field("x", choice($.NumberLiteral, $.Identifier)),
        field("y", choice($.NumberLiteral, $.Identifier)),
        field("z", choice($.NumberLiteral, $.Identifier)),
      ),

    WheelsetDef: ($) =>
      seq(
        semanticToken("keyword", choice("sub_wheelset", "wheelset")),
        semanticToken("class", field("name", $.Identifier), ["declaration"]),
        field("mass", choice($.NumberLiteral, $.Identifier)),
        field("jx", choice($.NumberLiteral, $.Identifier)),
        field("jy", choice($.NumberLiteral, $.Identifier)),
        field("jz", choice($.NumberLiteral, $.Identifier)),
        field("gauge", choice($.NumberLiteral, $.Identifier)),
        field("radius", choice($.NumberLiteral, $.Identifier)),
        field("conicity", $._OptConicity),
        field("profile", $._OptProfile),
      ),

    _OptConicity: ($) => optional(choice($.NumberLiteral, $.Identifier)),
    _OptProfile: ($) => optional(choice($.StringLiteral, $.Identifier)),

    BogieDef: ($) =>
      seq(
        semanticToken("keyword", choice("sub_bogie", "bogie")),
        semanticToken("class", field("name", $.Identifier), ["declaration"]),
        field("frameBody", $.Identifier),
        field("wheelset1", $.Identifier),
        field("wheelset2", $.Identifier),
      ),

    CouplingDef: ($) => choice($.SpringCoupling, $.DamperCoupling, $.GenericCoupling),

    SpringCoupling: ($) =>
      seq(
        semanticToken("keyword", choice("spring_k", "spring")),
        semanticToken("class", field("name", $.Identifier), ["declaration"]),
        field("body1", $.Identifier),
        field("body2", $.Identifier),
        field("kx", choice($.NumberLiteral, $.Identifier)),
        field("ky", choice($.NumberLiteral, $.Identifier)),
        field("kz", choice($.NumberLiteral, $.Identifier)),
      ),

    DamperCoupling: ($) =>
      seq(
        semanticToken("keyword", choice("damper_c", "damper")),
        semanticToken("class", field("name", $.Identifier), ["declaration"]),
        field("body1", $.Identifier),
        field("body2", $.Identifier),
        field("cx", choice($.NumberLiteral, $.Identifier)),
        field("cy", choice($.NumberLiteral, $.Identifier)),
        field("cz", choice($.NumberLiteral, $.Identifier)),
      ),

    GenericCoupling: ($) =>
      seq(
        semanticToken("keyword", choice("coupling", "coupl")),
        semanticToken("class", field("name", $.Identifier), ["declaration"]),
        semanticToken("keyword", field("type", choice("linear", "nonlinear", "series"))),
        field("body1", $.Identifier),
        field("body2", $.Identifier),
      ),

    TrackDef: ($) =>
      seq(
        semanticToken("keyword", "track"),
        semanticToken("class", field("name", $.Identifier), ["declaration"]),
        field("gauge", choice($.NumberLiteral, $.Identifier)),
        field("profile", $._OptProfile),
      ),

    SimulationDef: ($) =>
      choice(
        seq(semanticToken("keyword", "speed"), field("value", choice($.NumberLiteral, $.Identifier))),
        seq(
          semanticToken("keyword", "run"),
          field("tStart", choice($.NumberLiteral, $.Identifier)),
          field("tStop", choice($.NumberLiteral, $.Identifier)),
          field("dt", choice($.NumberLiteral, $.Identifier)),
        ),
      ),

    CommentLine: () => semanticToken("comment", /([#!%].*)/),
    Identifier: () => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_.]*/),
    NumberLiteral: () => semanticToken("number", /[-+]?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/),
  },
});
