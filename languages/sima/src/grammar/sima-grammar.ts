// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sima — Formal DSL Grammar Specification.
 *
 * Declarative SIMO/RIFLEX card deck grammar defined via @modelscript/dsl,
 * enabling compilation into native WebAssembly GLR parse tables and linear memory CST.
 */

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";

export const simaCardGrammar = language({
  name: "SimaCardDeck",
  word: ($) => $.Identifier,
  extras: ($) => [/\s+/, semanticToken("comment", $.CommentLine)],
  lsp: {
    folding: ["VesselBlock", "MooringLineBlock"],
    outline: ["SysCard", "BodyCard", "LineCard"],
  },
  rules: {
    Deck: ($) => repeat(choice($.CardRecord, $.VesselBlock, $.MooringLineBlock)),

    VesselBlock: ($) => seq($.BodyCard, repeat(choice($.MassCard, $.DampCard, $.PositionCard))),

    MooringLineBlock: ($) => seq($.LineCard, repeat(choice($.SegmentCard, $.FairleadCard, $.AnchorCard))),

    CardRecord: ($) => choice($.SysCard, $.WaveCard, $.WindCard, $.CurrentCard, $.EnvironmentCard, $.SimuCard),

    SysCard: ($) =>
      seq(
        semanticToken("keyword", choice("SYS", "SYSTEM")),
        field("name", semanticToken("namespace", $.Identifier, ["declaration"])),
        optional(field("title", $.StringLiteral)),
      ),

    BodyCard: ($) =>
      seq(
        semanticToken("keyword", choice("BODY", "VESSEL")),
        field("name", semanticToken("class", $.Identifier, ["declaration"])),
        optional(field("type", semanticToken("type", $.Identifier))),
      ),

    MassCard: ($) =>
      seq(
        semanticToken("keyword", "MASS"),
        field("mass", $.NumberLiteral),
        optional(field("ixx", $.NumberLiteral)),
        optional(field("iyy", $.NumberLiteral)),
        optional(field("izz", $.NumberLiteral)),
      ),

    DampCard: ($) => seq(semanticToken("keyword", "DAMP"), repeat($.NumberLiteral)),

    PositionCard: ($) =>
      seq(
        semanticToken("keyword", choice("POS", "POSITION")),
        field("x", $.NumberLiteral),
        field("y", $.NumberLiteral),
        field("z", $.NumberLiteral),
        optional(field("heading", $.NumberLiteral)),
      ),

    LineCard: ($) =>
      seq(
        semanticToken("keyword", choice("LINE", "MOORING")),
        field("name", semanticToken("variable", $.Identifier, ["declaration"])),
        optional(field("type", semanticToken("type", $.Identifier))),
      ),

    SegmentCard: ($) =>
      seq(
        semanticToken("keyword", choice("SEGM", "SEGMENT")),
        field("name", semanticToken("property", $.Identifier, ["declaration"])),
        field("length", $.NumberLiteral),
        field("diameter", $.NumberLiteral),
        field("mass", $.NumberLiteral),
        optional(field("stiffness", $.NumberLiteral)),
      ),

    FairleadCard: ($) =>
      seq(
        semanticToken("keyword", "FAIRLEAD"),
        field("x", $.NumberLiteral),
        field("y", $.NumberLiteral),
        field("z", $.NumberLiteral),
        optional(field("vessel", semanticToken("class", $.Identifier))),
      ),

    AnchorCard: ($) =>
      seq(
        semanticToken("keyword", "ANCHOR"),
        field("x", $.NumberLiteral),
        field("y", $.NumberLiteral),
        field("z", $.NumberLiteral),
      ),

    WaveCard: ($) =>
      seq(
        semanticToken("keyword", "WAVE"),
        field("spectrum", semanticToken("enumMember", choice("JONSWAP", "PIERSON_MOSKOWITZ", "jonswap", "pm"))),
        field("hs", $.NumberLiteral),
        field("tp", $.NumberLiteral),
        optional(field("gamma", $.NumberLiteral)),
        optional(field("direction", $.NumberLiteral)),
      ),

    WindCard: ($) =>
      seq(
        semanticToken("keyword", "WIND"),
        field("speed", $.NumberLiteral),
        optional(field("direction", $.NumberLiteral)),
      ),

    CurrentCard: ($) =>
      seq(
        semanticToken("keyword", choice("CURR", "CURRENT")),
        field("speed", $.NumberLiteral),
        optional(field("direction", $.NumberLiteral)),
      ),

    EnvironmentCard: ($) =>
      seq(
        semanticToken("keyword", choice("ENV", "ENVIRONMENT")),
        field("depth", $.NumberLiteral),
        optional(field("density", $.NumberLiteral)),
      ),

    SimuCard: ($) =>
      seq(
        semanticToken("keyword", choice("SIMU", "SIMULATION")),
        field("timeStep", $.NumberLiteral),
        field("duration", $.NumberLiteral),
        optional(field("solver", semanticToken("enumMember", $.Identifier))),
      ),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[-+]?(?:[0-9]*\.[0-9]+|[0-9]+)(?:[eE][-+]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\r\n]*"|'[^'\r\n]*'/),
    CommentLine: () => semanticToken("comment", /[*#!][^\r\n]*/),
  },
});
