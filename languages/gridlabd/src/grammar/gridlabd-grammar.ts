// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gridlabd — Formal DSL Grammar Specification.
 *
 * Declarative GridLAB-D (.glm) grammar defined via @modelscript/dsl combinators,
 * compiled into native WebAssembly GLR parse tables and linear-memory CST.
 */

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";

export const gridlabdGrammar = language({
  name: "GridlabdModel",
  word: ($) => $.Identifier,
  extras: ($) => [/\s+/, $.LineComment, $.BlockComment],
  lsp: {
    folding: ["ClockBlock", "ModuleBlock", "ClassBlock", "ScheduleBlock", "ObjectBlock"],
    outline: ["ClockBlock", "ModuleBlock", "ClassBlock", "ScheduleBlock", "ObjectBlock"],
  },
  rules: {
    GlmFile: ($) => repeat($.TopLevelItem),

    TopLevelItem: ($) =>
      choice(
        $.PreprocessorDirective,
        $.GlobalDirective,
        $.ClockBlock,
        $.ModuleBlock,
        $.ClassBlock,
        $.ScheduleBlock,
        $.ObjectBlock,
      ),

    GlobalDirective: ($) =>
      seq(
        semanticToken("macro", "global"),
        semanticToken("variable", field("name", $.Identifier), ["declaration"]),
        optional(seq(semanticToken("operator", "="), field("value", $.DirectiveValue))),
        ";",
      ),

    PreprocessorDirective: ($) =>
      choice(
        seq(
          semanticToken("macro", "#set"),
          semanticToken("variable", field("name", $.Identifier), ["declaration"]),
          semanticToken("operator", "="),
          field("value", $.DirectiveValue),
        ),
        seq(
          semanticToken("macro", "#define"),
          semanticToken("variable", field("name", $.Identifier), ["declaration"]),
          optional(seq(semanticToken("operator", "="), field("value", $.DirectiveValue))),
        ),
        seq(semanticToken("macro", "#include"), field("path", choice($.StringLiteral, $.Identifier))),
      ),

    DirectiveValue: ($) => choice($.StringLiteral, $.ComplexLiteral, $.NumberLiteral, $.Identifier),

    ClockBlock: ($) => seq(semanticToken("keyword", "clock"), "{", repeat($.PropertyAssignment), "}", optional(";")),

    ModuleBlock: ($) =>
      seq(
        semanticToken("keyword", "module"),
        semanticToken("namespace", field("name", $.Identifier), ["declaration"]),
        optional(seq("{", repeat($.PropertyAssignment), "}")),
        optional(";"),
      ),

    ClassBlock: ($) =>
      seq(
        semanticToken("keyword", "class"),
        semanticToken("class", field("name", $.Identifier), ["declaration"]),
        "{",
        repeat($.ClassFieldDecl),
        "}",
        optional(";"),
      ),

    ClassFieldDecl: ($) =>
      seq(
        semanticToken("type", field("fieldType", $.Identifier)),
        semanticToken("property", field("fieldName", $.Identifier), ["declaration"]),
        optional(seq("[", semanticToken("type", field("unit", $.Identifier)), "]")),
        ";",
      ),

    ScheduleBlock: ($) =>
      seq(
        semanticToken("keyword", "schedule"),
        semanticToken("function", field("name", $.Identifier), ["declaration"]),
        "{",
        repeat($.ScheduleEntry),
        "}",
        optional(";"),
      ),

    ScheduleEntry: ($) =>
      seq(repeat(choice($.NumberLiteral, $.Identifier, semanticToken("operator", choice("*", "-", "/")), ",")), ";"),

    ObjectBlock: ($) =>
      seq(
        semanticToken("keyword", "object"),
        semanticToken("type", field("className", $.Identifier)),
        optional(
          seq(":", semanticToken("class", field("objectId", choice($.Identifier, $.NumberLiteral)), ["declaration"])),
        ),
        "{",
        repeat(choice($.PropertyAssignment, $.ObjectBlock)),
        "}",
        optional(";"),
      ),

    PropertyAssignment: ($) =>
      seq(semanticToken("property", field("key", $.Identifier)), field("value", $.PropertyValue), ";"),

    PropertyValue: ($) => repeat1(choice($.StringLiteral, $.ComplexLiteral, $.NumberLiteral, $.Identifier)),

    ComplexLiteral: () =>
      semanticToken("number", /[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[+-]\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[ij]/),
    NumberLiteral: () => semanticToken("number", /[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/),
    Identifier: () => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_.:-]*/),

    LineComment: () => semanticToken("comment", /\/\/[^\n]*/),
    BlockComment: () => semanticToken("comment", /\/\*([^*]|\*+[^*/])*\*+\//),
  },
});
