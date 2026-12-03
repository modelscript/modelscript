// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/atopile — Formal `.ato` DSL Grammar Specification.
 *
 * Compiled into native WebAssembly GLR parse tables by `@modelscript/dsl`.
 */

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";

export const atopileGrammar = language({
  name: "Atopile",
  word: ($) => $.Identifier,
  extras: ($) => [/\s+/, $.Comment],
  lsp: {
    folding: ["BlockDef"],
    outline: ["BlockDef", "ImportStmt", "InstanceStmt"],
  },
  conflicts: ($) => [
    [$.InstanceStmt, $.QualifiedRef],
    [$._OptionalUnit, $.Identifier],
  ],
  rules: {
    File: ($) => repeat(choice($.ImportStmt, $.BlockDef, $.Statement)),

    ImportStmt: ($) =>
      choice(
        seq(
          semanticToken("keyword", "from"),
          field("source", $.StringLiteral),
          semanticToken("keyword", "import"),
          semanticToken("class", field("target", $.Identifier)),
          repeat(seq(",", semanticToken("class", $.Identifier))),
        ),
        seq(
          semanticToken("keyword", "import"),
          semanticToken("class", field("target", $.Identifier)),
          repeat(seq(",", semanticToken("class", $.Identifier))),
        ),
      ),

    BlockDef: ($) =>
      seq(
        field(
          "kind",
          choice(
            semanticToken("keyword", "module"),
            semanticToken("keyword", "component"),
            semanticToken("keyword", "interface"),
          ),
        ),
        semanticToken("class", field("name", $.Identifier), ["declaration"]),
        optional(seq(semanticToken("keyword", "from"), semanticToken("type", field("base", $.Identifier)))),
        ":",
      ),

    Statement: ($) =>
      choice(
        semanticToken("keyword", "pass"),
        $.SignalStmt,
        $.PinStmt,
        $.InstanceStmt,
        $.ConnectStmt,
        $.AssignStmt,
        $.AssertStmt,
      ),

    SignalStmt: ($) =>
      seq(semanticToken("keyword", "signal"), semanticToken("property", field("name", $.Identifier), ["declaration"])),

    PinStmt: ($) => seq(semanticToken("keyword", "pin"), field("number", choice($.NumberLiteral, $.Identifier))),

    InstanceStmt: ($) =>
      seq(
        semanticToken("property", field("name", $.Identifier), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken("keyword", "new"),
        semanticToken("type", field("type", $.Identifier)),
        optional(seq("[", $.NumberLiteral, "]")),
      ),

    ConnectStmt: ($) =>
      seq(
        field("lhs", $.QualifiedRef),
        repeat1(seq(semanticToken("operator", choice("~", "~>")), field("rhs", $.QualifiedRef))),
      ),

    AssignStmt: ($) =>
      seq(
        field("lhs", $.QualifiedRef),
        semanticToken("operator", "="),
        field("rhs", choice($.PhysicalValue, $.StringLiteral, $.QualifiedRef)),
      ),

    AssertStmt: ($) =>
      seq(
        semanticToken("keyword", "assert"),
        field("lhs", $.QualifiedRef),
        field(
          "op",
          choice(semanticToken("keyword", "within"), semanticToken("operator", choice("<=", ">=", "<", ">", "=="))),
        ),
        field("rhs", $.PhysicalValue),
      ),

    QualifiedRef: ($) => seq($.Identifier, repeat(seq(".", choice($.Identifier, $.NumberLiteral)))),

    _OptionalUnit: ($) => optional(semanticToken("type", $.Identifier)),

    PhysicalValue: ($) =>
      seq(
        $.NumberLiteral,
        $._OptionalUnit,
        optional(
          choice(
            seq(semanticToken("operator", "+/-"), $.NumberLiteral, optional(semanticToken("operator", "%"))),
            seq(semanticToken("keyword", "to"), $.NumberLiteral, $._OptionalUnit),
          ),
        ),
      ),

    StringLiteral: () => semanticToken("string", /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/),

    NumberLiteral: () => semanticToken("number", /-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),

    Comment: () => semanticToken("comment", /#[^\n]*/),
  },
});
