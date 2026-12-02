// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/spice — Formal DSL Grammar Specification.
 *
 * Declarative SPICE netlist grammar defined via @modelscript/dsl's language combinators,
 * enabling compilation into native WebAssembly GLR parse tables and linear-memory CST.
 */

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";

export const spiceNetlistGrammar = language({
  name: "SpiceNetlist",
  word: ($) => $.Identifier,
  lsp: {
    folding: ["SubcktDef", { rule: "CommentLine", kind: "comment", defaultCollapsed: true }],
    outline: ["SubcktDef", "Component", "Directive"],
  },
  rules: {
    Circuit: ($) => repeat(choice($.Component, $.Directive, $.CommentLine)),

    Component: ($) =>
      choice($.TwoTerminalComponent, $.SourceComponent, $.BjtComponent, $.MosfetComponent, $.SubcircuitCall),

    TwoTerminalComponent: ($) =>
      seq(
        field("name", $.TwoTerminalId),
        field("positiveNode", $.Node),
        field("negativeNode", $.Node),
        field("value", choice($.Value, $.BraceExpr, $.AnyName)),
        repeat($.ParamAssignment),
      ),

    SourceComponent: ($) =>
      seq(
        field("name", $.SourceId),
        field("positiveNode", $.Node),
        field("negativeNode", $.Node),
        repeat(choice($.SourceDcSpec, $.SourceAcSpec, $.SourceWaveform, $.Value, $.BraceExpr, $.ParamAssignment)),
      ),

    SourceDcSpec: ($) => seq(semanticToken("function", /[dD][cC]/), choice($.Value, $.BraceExpr)),

    SourceAcSpec: ($) =>
      seq(semanticToken("function", /[aA][cC]/), choice($.Value, $.BraceExpr), optional(choice($.Value, $.BraceExpr))),

    SourceWaveform: ($) =>
      seq(
        semanticToken("function", /[sS][iI][nN][eE]?|[pP][uU][lL][sS][eE]|[eE][xX][pP]|[pP][wW][lL]|[sS][fF][fF][mM]/),
        "(",
        repeat(seq(choice($.Value, $.BraceExpr), optional(","))),
        ")",
      ),

    BjtComponent: ($) =>
      seq(
        field("name", $.BjtId),
        field("collectorNode", $.Node),
        field("baseNode", $.Node),
        field("emitterNode", $.Node),
        semanticToken("type", field("model", $.AnyName)),
        repeat($.ParamAssignment),
      ),

    MosfetComponent: ($) =>
      seq(
        field("name", $.MosfetId),
        field("drainNode", $.Node),
        field("gateNode", $.Node),
        field("sourceNode", $.Node),
        field("substrateNode", $.Node),
        semanticToken("type", field("model", $.AnyName)),
        repeat($.ParamAssignment),
      ),

    SubcircuitCall: ($) => seq(field("name", $.SubcktCallId), repeat1(field("arg", choice($.Node, $.ParamAssignment)))),

    Directive: ($) =>
      choice(
        $.TranDirective,
        $.AcDirective,
        $.DcDirective,
        $.OpDirective,
        $.ModelDirective,
        $.ParamDirective,
        $.SubcktDef,
        $.IncludeDirective,
        $.EndDirective,
      ),

    TranDirective: ($) =>
      seq(
        semanticToken("function", /\.[tT][rR][aA][nN]/),
        field("step", choice($.Value, $.BraceExpr)),
        field("stop", choice($.Value, $.BraceExpr)),
        optional(choice($.Value, $.BraceExpr, $.AnyName)),
        optional(choice($.Value, $.BraceExpr, $.AnyName)),
      ),

    AcDirective: ($) =>
      seq(
        semanticToken("function", /\.[aA][cC]/),
        field("sweepType", semanticToken("keyword", /[dD][eE][cC]|[oO][cC][tT]|[lL][iI][nN]/)),
        field("points", $.Number),
        field("startFreq", choice($.Value, $.BraceExpr)),
        field("stopFreq", choice($.Value, $.BraceExpr)),
      ),

    DcDirective: ($) =>
      seq(
        semanticToken("function", /\.[dD][cC]/),
        field("source", $.AnyName),
        field("start", choice($.Value, $.BraceExpr)),
        field("stop", choice($.Value, $.BraceExpr)),
        field("step", choice($.Value, $.BraceExpr)),
      ),

    OpDirective: () => semanticToken("function", /\.[oO][pP]/),

    EndDirective: () => semanticToken("keyword", /\.[eE][nN][dD]/),

    IncludeDirective: ($) =>
      seq(
        semanticToken("keyword", /\.[iI][nN][cC][lL][uU][dD][eE]|\.[lL][iI][bB]/),
        choice($.StringLiteral, $.FilePath, $.AnyName),
      ),

    ModelDirective: ($) =>
      seq(
        semanticToken("keyword", /\.[mM][oO][dD][eE][lL]/),
        semanticToken("class", field("name", $.AnyName), ["declaration"]),
        semanticToken("type", field("kind", $.AnyName)),
        optional(seq("(", repeat($.ParamAssignment), ")")),
      ),

    ParamAssignment: ($) =>
      seq(
        semanticToken("parameter", field("param", $.AnyName)),
        semanticToken("operator", "="),
        field("val", choice($.Value, $.BraceExpr, $.AnyName)),
      ),

    ParamDirective: ($) =>
      seq(
        semanticToken("keyword", /\.[pP][aA][rR][aA][mM]/),
        repeat1(
          seq(
            semanticToken("parameter", field("param", $.AnyName), ["declaration"]),
            semanticToken("operator", "="),
            field("expr", choice($.Value, $.BraceExpr, $.AnyName)),
          ),
        ),
      ),

    SubcktDef: ($) =>
      seq(
        semanticToken("keyword", /\.[sS][uU][bB][cC][kK][tT]/),
        semanticToken("class", field("name", $.AnyName), ["declaration"]),
        repeat(semanticToken("parameter", field("port", $.Node), ["declaration"])),
        repeat(choice($.Component, $.Directive, $.CommentLine)),
        semanticToken("keyword", /\.[eE][nN][dD][sS]/),
        optional(semanticToken("class", field("endName", $.AnyName))),
      ),

    AnyName: ($) => choice($.Identifier, $.TwoTerminalId, $.SourceId, $.BjtId, $.MosfetId, $.SubcktCallId),

    BraceExpr: () => semanticToken("variable", /\{[^}\n]*\}/),

    Node: ($) => choice($.Number, $.AnyName),

    Value: ($) => choice($.EngineeringNumber, $.Number),

    TwoTerminalId: () => semanticToken("variable", /[rRcCldDL][a-zA-Z0-9_]*/),
    SourceId: () => semanticToken("variable", /[vViI][a-zA-Z0-9_]*/),
    BjtId: () => semanticToken("variable", /[qQ][a-zA-Z0-9_]*/),
    MosfetId: () => semanticToken("variable", /[mM][a-zA-Z0-9_]*/),
    SubcktCallId: () => semanticToken("variable", /[xX][a-zA-Z0-9_]*/),

    EngineeringNumber: () =>
      semanticToken("number", /[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?[a-zA-Z]+/),
    Number: () => semanticToken("number", /[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\n]*"|'[^'\n]*'/),
    FilePath: () => semanticToken("string", /[a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9_]+/),
    Identifier: () => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_]*/),
    CommentLine: () => semanticToken("comment", choice(/\*[^\n]*/, /;[^\n]*/)),
  },
  extras: () => [/[ \t\r\n]+/],
});
