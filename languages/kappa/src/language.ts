// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  choice,
  field,
  language,
  optional,
  repeat,
  repeat1,
  semanticToken,
  seq,
  type ActionExecutionContext,
} from "@modelscript/dsl";
import { lowerKappaToDae } from "./dae/kappa-to-dae.js";
import { kappaIndexing } from "./indexing.js";
import { lintKappa } from "./lints/index.js";
import { parseKappa } from "./parser/kappa-parser.js";

/**
 * ModelScript Kappa Rule-Based Site-Graph Modeling Language (.ka) Definition.
 */
export const kappaLanguage = language({
  name: "kappa",
  fileExtensions: [".ka"],
  maturity: "experimental",
  indexing: kappaIndexing,
  lsp: {
    fileExtensions: [".ka"],
    outline: ["AgentDirective", "InitDirective", "VarDirective", "ObsDirective", "RuleStatement"],
  },
  actions: [
    {
      id: "lint_kappa",
      title: "Lint Kappa Model",
      description: "Validates agent/site declarations, rate constants, and site-graph bond indices.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        return lintKappa(parseKappa(text));
      },
    },
    {
      id: "kappa_to_dae",
      title: "Lower Kappa Site-Graph to DAE",
      description: "Compiles site-graph observables and mass-action reaction ODEs into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const parsed = parseKappa(text);
        const dae = lowerKappaToDae(parsed);
        return {
          modelName: parsed.sourceFile || "KappaSiteGraphModel",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
  ],
  word: ($) => $["Identifier"]!,
  extras: ($) => [/[ \t]+/, $["LineContinuation"]!, $["BlockComment"]!, $["LineComment"]!],
  rules: {
    KappaDocument: ($) =>
      seq(
        optional($["Newline"]!),
        optional(seq($["Statement"]!, repeat(seq($["Newline"]!, optional($["Statement"]!))))),
      ),

    Statement: ($) =>
      choice(
        $["AgentDirective"]!,
        $["InitDirective"]!,
        $["VarDirective"]!,
        $["ObsDirective"]!,
        $["PlotDirective"]!,
        $["RuleStatement"]!,
      ),

    AgentDirective: ($) =>
      seq(
        semanticToken("keyword", "%agent:"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        $["ParenGroup"]!,
      ),

    InitDirective: ($) =>
      seq(semanticToken("keyword", "%init:"), field("count", $["ExprToken"]!), repeat($["ExprToken"]!)),

    VarDirective: ($) =>
      seq(
        semanticToken("keyword", "%var:"),
        field("name", choice($["StringLiteral"]!, $["Identifier"]!)),
        repeat1($["ExprToken"]!),
      ),

    ObsDirective: ($) =>
      seq(
        semanticToken("keyword", "%obs:"),
        field("name", choice($["StringLiteral"]!, $["Identifier"]!)),
        repeat1($["ExprToken"]!),
      ),

    PlotDirective: ($) => seq(semanticToken("keyword", "%plot:"), repeat1($["ExprToken"]!)),

    RuleStatement: ($) =>
      seq(
        optional(field("name", $["StringLiteral"]!)),
        repeat1($["RuleToken"]!),
        $["RuleArrow"]!,
        repeat1($["RuleToken"]!),
        $["RateAt"]!,
        repeat1($["ExprToken"]!),
      ),

    RuleToken: ($) =>
      choice(
        $["Identifier"]!,
        $["NumberLiteral"]!,
        $["ParenGroup"]!,
        $["BracketGroup"]!,
        $["BraceGroup"]!,
        $["OperatorPunct"]!,
      ),

    ExprToken: ($) =>
      choice(
        $["Identifier"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        $["ParenGroup"]!,
        $["BracketGroup"]!,
        $["BraceGroup"]!,
        $["OperatorPunct"]!,
      ),

    GroupToken: ($) =>
      choice(
        $["Identifier"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        $["ParenGroup"]!,
        $["BracketGroup"]!,
        $["BraceGroup"]!,
        $["OperatorPunct"]!,
      ),

    ParenGroup: ($) => seq("(", repeat($["GroupToken"]!), ")"),
    BracketGroup: ($) => seq("[", repeat($["GroupToken"]!), "]"),
    BraceGroup: ($) => seq("{", repeat($["GroupToken"]!), "}"),

    RuleArrow: () => semanticToken("operator", /<->|->/),
    RateAt: () => semanticToken("operator", "@"),
    OperatorPunct: () => semanticToken("operator", /[~!.?:,=+\-*/^<>|_#]/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /'[^'\\\r\n]*(?:\\.[^'\\\r\n]*)*'|"[^"\\\r\n]*(?:\\.[^"\\\r\n]*)*"/),
    LineContinuation: () => /\\[ \t]*\r?\n/,
    Newline: () => /[\r\n]+/,
    LineComment: () => semanticToken("comment", /(?:\/\/|#)[^\r\n]*/),
    BlockComment: () => semanticToken("comment", /\/\*([^*]|\*+[^*/])*\*+\//),
  },
});

export default kappaLanguage;
