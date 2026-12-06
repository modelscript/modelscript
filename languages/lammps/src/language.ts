// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  choice,
  field,
  language,
  optional,
  repeat,
  semanticToken,
  seq,
  type ActionExecutionContext,
} from "@modelscript/dsl";
import { lowerLammpsToDae } from "./dae/lammps-to-dae.js";
import { lammpsIndexing } from "./indexing.js";
import { lintLammps } from "./lints/index.js";
import { parseLammps } from "./parser/lammps-parser.js";

/**
 * ModelScript LAMMPS Molecular Dynamics Input Script (.in, .lmp, .lammps) Language Definition.
 */
export const lammpsLanguage = language({
  name: "lammps",
  fileExtensions: [".in", ".lmp", ".lammps"],
  maturity: "experimental",
  indexing: lammpsIndexing,
  lsp: {
    fileExtensions: [".in", ".lmp", ".lammps"],
    outline: [
      "UnitsCommand",
      "AtomStyleCommand",
      "PairStyleCommand",
      "PairCoeffCommand",
      "FixCommand",
      "TimestepCommand",
      "ThermoCommand",
      "RunCommand",
    ],
  },
  writeback: {
    operators: ["="],
  },
  actions: [
    {
      id: "lint_lammps",
      title: "Lint LAMMPS Script",
      description: "Validates pair_coeff definitions, time integrator fixes, and timestep stability bounds.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        return lintLammps(parseLammps(text));
      },
    },
    {
      id: "lammps_to_dae",
      title: "Lower LAMMPS Observables to DAE",
      description: "Compiles MD ensemble temperature, pressure, and energy observables into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const parsed = parseLammps(text);
        const dae = lowerLammpsToDae(parsed);
        return {
          modelName: parsed.sourceFile || "LammpsMdEnsemble",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
  ],
  word: ($) => $["Identifier"]!,
  extras: ($) => [/[ \t]+/, $["LineContinuation"]!, $["Comment"]!],
  rules: {
    Script: ($) =>
      seq(
        optional($["Newline"]!),
        optional(seq($["Statement"]!, repeat(seq($["Newline"]!, optional($["Statement"]!))))),
      ),

    Statement: ($) =>
      choice(
        $["UnitsCommand"]!,
        $["AtomStyleCommand"]!,
        $["PairStyleCommand"]!,
        $["PairCoeffCommand"]!,
        $["FixCommand"]!,
        $["TimestepCommand"]!,
        $["RunCommand"]!,
        $["ThermoCommand"]!,
        $["GenericCommand"]!,
      ),

    UnitsCommand: ($) => seq(semanticToken("keyword", "units"), field("style", $["ArgToken"]!), repeat($["ArgToken"]!)),

    AtomStyleCommand: ($) =>
      seq(semanticToken("keyword", "atom_style"), field("style", $["ArgToken"]!), repeat($["ArgToken"]!)),

    PairStyleCommand: ($) =>
      seq(semanticToken("keyword", "pair_style"), field("style", $["ArgToken"]!), repeat($["ArgToken"]!)),

    PairCoeffCommand: ($) =>
      seq(
        semanticToken("keyword", "pair_coeff"),
        field("typeI", $["ArgToken"]!),
        field("typeJ", $["ArgToken"]!),
        repeat($["ArgToken"]!),
      ),

    FixCommand: ($) =>
      seq(
        semanticToken("keyword", "fix"),
        field("fixId", $["ArgToken"]!),
        field("group", $["ArgToken"]!),
        field("style", $["ArgToken"]!),
        repeat($["ArgToken"]!),
      ),

    TimestepCommand: ($) =>
      seq(semanticToken("keyword", "timestep"), field("dt", $["ArgToken"]!), repeat($["ArgToken"]!)),

    RunCommand: ($) => seq(semanticToken("keyword", "run"), field("steps", $["ArgToken"]!), repeat($["ArgToken"]!)),

    ThermoCommand: ($) =>
      seq(semanticToken("keyword", "thermo"), field("every", $["ArgToken"]!), repeat($["ArgToken"]!)),

    GenericCommand: ($) => seq(field("command", $["Identifier"]!), repeat($["ArgToken"]!)),

    ArgToken: ($) =>
      choice(
        $["Identifier"]!,
        $["NumberLiteral"]!,
        $["VariableRef"]!,
        $["StringLiteral"]!,
        $["Punct"]!,
        $["CommandKeyword"]!,
      ),

    CommandKeyword: () =>
      semanticToken(
        "keyword",
        choice("units", "atom_style", "pair_style", "pair_coeff", "fix", "timestep", "run", "thermo"),
      ),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_./-]*/),
    NumberLiteral: () => semanticToken("number", /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    VariableRef: () => semanticToken("parameter", /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*/),
    StringLiteral: () => semanticToken("string", /"[^"\\\r\n]*(?:\\.[^"\\\r\n]*)*"|'[^'\\\r\n]*(?:\\.[^'\\\r\n]*)*'/),
    Punct: () => semanticToken("operator", /[*=<>+\-(),:;@[\]{}!~|&^%]+/),
    LineContinuation: () => /&[ \t]*\r?\n/,
    Newline: () => /[\r\n]+/,
    Comment: () => semanticToken("comment", /#[^\r\n]*/),
  },
});

export default lammpsLanguage;
