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
import { gromacsIndexing } from "./indexing.js";

/**
 * ModelScript GROMACS Molecular Dynamics Parameter (.mdp) & Topology (.top, .itp) Language Definition.
 */
export const gromacsLanguage = language({
  name: "gromacs",
  fileExtensions: [".mdp", ".top", ".itp"],
  maturity: "experimental",
  indexing: gromacsIndexing,
  lsp: {
    fileExtensions: [".mdp", ".top", ".itp"],
    outline: [
      "IntegratorParam",
      "DtParam",
      "NstepsParam",
      "TcouplParam",
      "PcouplParam",
      "RefTParam",
      "RefPParam",
      "CoulombtypeParam",
      "MoleculetypeSection",
      "AtomsSection",
      "SystemSection",
      "GenericSection",
    ],
  },
  writeback: {
    operators: ["="],
  },
  actions: [
    {
      id: "lint_gromacs",
      title: "Lint GROMACS Configuration",
      description:
        "Validates timestep stability bounds, nsteps, thermostat/barostat parameters, and topology sections.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const [{ parseGromacs }, { lintGromacs }] = await Promise.all([
          import("./parser/gromacs-parser.js"),
          import("./lints/index.js"),
        ]);
        return lintGromacs(parseGromacs(text));
      },
    },
    {
      id: "gromacs_to_dae",
      title: "Lower GROMACS Observables to DAE",
      description: "Compiles MD ensemble temperature, pressure, and energy observables into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const [{ parseGromacs }, { lowerGromacsToDae }] = await Promise.all([
          import("./parser/gromacs-parser.js"),
          import("./dae/gromacs-to-dae.js"),
        ]);
        const parsed = parseGromacs(text);
        const dae = lowerGromacsToDae(parsed);
        return {
          modelName: parsed.sourceFile || parsed.systemName || "GromacsMdEnsemble",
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
        $["PreprocessorDirective"]!,
        $["MoleculetypeSection"]!,
        $["AtomsSection"]!,
        $["SystemSection"]!,
        $["GenericSection"]!,
        $["IntegratorParam"]!,
        $["DtParam"]!,
        $["NstepsParam"]!,
        $["TcouplParam"]!,
        $["PcouplParam"]!,
        $["RefTParam"]!,
        $["RefPParam"]!,
        $["CoulombtypeParam"]!,
        $["GenericParam"]!,
        $["TopologyRecord"]!,
      ),

    PreprocessorDirective: ($) => seq(field("directive", $["PreprocessorKeyword"]!), repeat($["ValueToken"]!)),

    MoleculetypeSection: () => seq("[", semanticToken("keyword", "moleculetype"), "]"),
    AtomsSection: () => seq("[", semanticToken("keyword", "atoms"), "]"),
    SystemSection: () => seq("[", semanticToken("keyword", "system"), "]"),
    GenericSection: ($) => seq("[", field("name", $["Identifier"]!), "]"),

    IntegratorParam: ($) => seq(semanticToken("keyword", "integrator"), "=", repeat($["ValueToken"]!)),
    DtParam: ($) => seq(semanticToken("keyword", "dt"), "=", repeat($["ValueToken"]!)),
    NstepsParam: ($) => seq(semanticToken("keyword", "nsteps"), "=", repeat($["ValueToken"]!)),
    TcouplParam: ($) => seq(semanticToken("keyword", "tcoupl"), "=", repeat($["ValueToken"]!)),
    PcouplParam: ($) => seq(semanticToken("keyword", "pcoupl"), "=", repeat($["ValueToken"]!)),
    RefTParam: ($) => seq(semanticToken("keyword", choice("ref_t", "ref-t")), "=", repeat($["ValueToken"]!)),
    RefPParam: ($) => seq(semanticToken("keyword", choice("ref_p", "ref-p")), "=", repeat($["ValueToken"]!)),
    CoulombtypeParam: ($) =>
      seq(semanticToken("keyword", choice("coulombtype", "coulomb-type")), "=", repeat($["ValueToken"]!)),

    GenericParam: ($) => seq(field("key", $["Identifier"]!), "=", repeat($["ValueToken"]!)),

    TopologyRecord: ($) => repeat1($["ValueToken"]!),

    ValueToken: ($) =>
      choice(
        $["Identifier"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        $["AnglePath"]!,
        $["OptionFlag"]!,
        $["MdpKeyword"]!,
      ),

    MdpKeyword: () =>
      semanticToken(
        "keyword",
        choice(
          "integrator",
          "dt",
          "nsteps",
          "tcoupl",
          "pcoupl",
          "ref_t",
          "ref-t",
          "ref_p",
          "ref-p",
          "coulombtype",
          "coulomb-type",
          "moleculetype",
          "atoms",
          "system",
        ),
      ),

    PreprocessorKeyword: () => semanticToken("macro", /#[A-Za-z_][A-Za-z0-9_]*/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),
    NumberLiteral: () => semanticToken("number", /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\\r\n]*(?:\\.[^"\\\r\n]*)*"|'[^'\\\r\n]*(?:\\.[^'\\\r\n]*)*'/),
    AnglePath: () => semanticToken("string", /<[^>\r\n]+>/),
    OptionFlag: () => semanticToken("macro", /-[A-Za-z_][A-Za-z0-9_.-]*/),
    LineContinuation: () => /\\[ \t]*\r?\n/,
    Newline: () => /[\r\n]+/,
    Comment: () => semanticToken("comment", /;[^\r\n]*/),
  },
});

export default gromacsLanguage;
