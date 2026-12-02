// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/doe2 — Formal DSL Grammar Specification for DOE-2.1E / DOE-2.2 BDL.
 *
 * Declarative Building Description Language (BDL) grammar defined via @modelscript/dsl,
 * compiled into native WebAssembly GLR parse tables and linear-memory CST.
 */

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";

export const doe2Grammar = language({
  name: "Doe2Bdl",
  word: ($) => $.Identifier,
  extras: ($) => [/\s+/, $.CommentLine],
  lsp: {
    folding: ["NamedCommand", "SectionCommand", "EnvelopeCommand", "ScheduleCommand"],
    outline: [
      "SectionCommand",
      "MaterialCommand",
      "LayersCommand",
      "ConstructionCommand",
      "GlassTypeCommand",
      "ScheduleCommand",
      "SpaceCommand",
      "EnvelopeCommand",
      "ZoneCommand",
      "SystemCommand",
      "PlantCommand",
      "NamedCommand",
    ],
  },
  conflicts: ($) => [[$.ScheduleClause, $.TupleValue]],
  rules: {
    Document: ($) => repeat(choice($.Statement, $.CommentLine)),

    Statement: ($) =>
      choice(
        $.SectionCommand,
        $.ControlCommand,
        $.MaterialCommand,
        $.LayersCommand,
        $.ConstructionCommand,
        $.GlassTypeCommand,
        $.ScheduleCommand,
        $.SpaceCommand,
        $.EnvelopeCommand,
        $.ZoneCommand,
        $.SystemCommand,
        $.PlantCommand,
        $.NamedCommand,
        $.UnnamedCommand,
      ),

    SectionCommand: ($) =>
      seq(
        semanticToken("keyword", choice("INPUT", "input")),
        field(
          "section",
          semanticToken(
            "type",
            choice("LOADS", "loads", "SYSTEMS", "systems", "PLANT", "plant", "ECONOMICS", "economics"),
          ),
        ),
        repeat($.ParamItem),
        "..",
      ),

    ControlCommand: ($) =>
      seq(
        semanticToken(
          "keyword",
          choice(
            "TITLE",
            "title",
            "RUN-PERIOD",
            "run-period",
            "BUILDING-LOCATION",
            "building-location",
            "COMPUTE",
            "compute",
            "STOP",
            "stop",
            "END",
            "end",
          ),
        ),
        repeat($.ParamItem),
        "..",
      ),

    MaterialCommand: ($) =>
      seq(
        semanticToken("class", field("name", $.ObjectName), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken("keyword", choice("MATERIAL", "material")),
        repeat($.ParamItem),
        "..",
      ),

    LayersCommand: ($) =>
      seq(
        semanticToken("class", field("name", $.ObjectName), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken("keyword", choice("LAYERS", "layers")),
        repeat($.ParamItem),
        "..",
      ),

    ConstructionCommand: ($) =>
      seq(
        semanticToken("class", field("name", $.ObjectName), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken("keyword", choice("CONSTRUCTION", "construction")),
        repeat($.ParamItem),
        "..",
      ),

    GlassTypeCommand: ($) =>
      seq(
        semanticToken("class", field("name", $.ObjectName), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken("keyword", choice("GLASS-TYPE", "glass-type")),
        repeat($.ParamItem),
        "..",
      ),

    ScheduleCommand: ($) =>
      seq(
        semanticToken("class", field("name", $.ObjectName), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken(
          "keyword",
          choice(
            "DAY-SCHEDULE",
            "day-schedule",
            "DAY-SCHEDULE-PD",
            "day-schedule-pd",
            "WEEK-SCHEDULE",
            "week-schedule",
            "WEEK-SCHEDULE-PD",
            "week-schedule-pd",
            "SCHEDULE",
            "schedule",
            "SCHEDULE-PD",
            "schedule-pd",
          ),
        ),
        repeat($.ParamItem),
        "..",
      ),

    SpaceCommand: ($) =>
      seq(
        semanticToken("class", field("name", $.ObjectName), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken("keyword", choice("SPACE", "space")),
        repeat($.ParamItem),
        "..",
      ),

    EnvelopeCommand: ($) =>
      seq(
        semanticToken("class", field("name", $.ObjectName), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken(
          "keyword",
          choice(
            "EXTERIOR-WALL",
            "exterior-wall",
            "ROOF",
            "roof",
            "UNDERGROUND-WALL",
            "underground-wall",
            "WINDOW",
            "window",
            "DOOR",
            "door",
          ),
        ),
        repeat($.ParamItem),
        "..",
      ),

    ZoneCommand: ($) =>
      seq(
        semanticToken("class", field("name", $.ObjectName), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken("keyword", choice("ZONE", "zone")),
        repeat($.ParamItem),
        "..",
      ),

    SystemCommand: ($) =>
      seq(
        semanticToken("class", field("name", $.ObjectName), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken("keyword", choice("SYSTEM", "system")),
        repeat($.ParamItem),
        "..",
      ),

    PlantCommand: ($) =>
      seq(
        semanticToken("class", field("name", $.ObjectName), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken("keyword", choice("PLANT-EQUIPMENT", "plant-equipment")),
        repeat($.ParamItem),
        "..",
      ),

    NamedCommand: ($) =>
      seq(
        semanticToken("class", field("name", $.ObjectName), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken("keyword", field("command", $.Identifier)),
        repeat($.ParamItem),
        "..",
      ),

    UnnamedCommand: ($) => seq(semanticToken("keyword", field("command", $.Identifier)), repeat($.ParamItem), ".."),

    ParamItem: ($) => choice($.KeywordAssign, $.ScheduleClause, $.Value),

    KeywordAssign: ($) =>
      seq(
        semanticToken("property", field("key", $.Identifier)),
        semanticToken("operator", "="),
        field("value", $.Value),
        optional(","),
      ),

    ScheduleClause: ($) =>
      seq("(", field("start", $.Value), ",", field("end", $.Value), ")", field("value", $.Value), optional(",")),

    Value: ($) => choice($.TupleValue, $.NumberLiteral, $.StringLiteral, $.Identifier),

    TupleValue: ($) => seq("(", optional(seq($.Value, repeat(seq(optional(","), $.Value)))), ")"),

    ObjectName: ($) => choice($.StringLiteral, $.Identifier),

    CommentLine: () => semanticToken("comment", /\$.*/),
    Identifier: () => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_/-]*/),
    NumberLiteral: () => semanticToken("number", /[-+]?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/),
  },
});
