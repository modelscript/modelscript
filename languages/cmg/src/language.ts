// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  cardDeckRules,
  choice,
  language,
  semanticToken,
  type ActionExecutionContext,
  type RuleLike,
} from "@modelscript/dsl";
import { lowerCmgToDae } from "./dae/cmg-to-dae.js";
import { canIndexCmg, indexCmgDocument } from "./indexing.js";
import { lintCmg } from "./lints/index.js";
import { parseCmg } from "./parser/cmg-parser.js";
import { cmgToModelica } from "./projections/cmg-to-modelica.js";
import { solveCmgReservoir, type CmgSolverOptions } from "./solvers/cmg-solver.js";
import { cmgPolyglotConfig } from "./tgg/index.js";

function rule($: Record<string, RuleLike<string>>, name: string): RuleLike<string> {
  const r = $[name];
  if (!r) throw new Error(`Missing grammar rule: ${name}`);
  return r;
}

/**
 * ModelScript CMG (IMEX / GEM / STARS) Reservoir Simulation Language Definition.
 */
export const cmgLanguage = language({
  sourceUrl: import.meta.url,
  polyglot: cmgPolyglotConfig,
  name: "cmg",
  fileExtensions: [".dat", ".cmg", ".imex", ".gem", ".stars"],
  maturity: "experimental",
  indexing: {
    indexFile: indexCmgDocument,
    canIndex: canIndexCmg,
  },
  lsp: {
    fileExtensions: [".dat", ".cmg", ".imex", ".gem", ".stars"],
  },
  writeback: {
    operators: ["="],
  },
  ui: {
    toolbarButtons: [
      {
        id: "cmgReservoirSolve",
        label: "Solve CMG Reservoir",
        shortLabel: "Solve CMG",
        tooltip: "Solve CMG IMEX / GEM / STARS reservoir simulation",
        icon: "play",
        views: ["diagram", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        actionId: "cmg_reservoir_solve",
      },
      {
        id: "cmgToDae",
        label: "Lower CMG to DAE",
        shortLabel: "Lower CMG",
        tooltip: "Lower CMG reservoir model into DAEBuilder linear memory",
        icon: "stack",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 20,
        actionId: "cmg_to_dae",
      },
      {
        id: "cmgToModelica",
        label: "Project CMG to Modelica",
        shortLabel: "Project CMG",
        tooltip: "Project CMG reservoir deck to Modelica 3.x",
        icon: "export",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "cmg_to_modelica",
      },
      {
        id: "lintCmg",
        label: "Lint CMG Reservoir Deck",
        shortLabel: "Lint CMG",
        tooltip: "Validate CMG IMEX / GEM / STARS reservoir deck",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "lint_cmg",
      },
    ],
  },
  actions: [
    {
      id: "lint_cmg",
      title: "Lint CMG Reservoir Deck",
      description: "Validates CMG IMEX/GEM/STARS grid, EOS, thermal conditions, dual-porosity spacing, and wells.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        return lintCmg(parseCmg(text));
      },
    },
    {
      id: "cmg_reservoir_solve",
      title: "Solve CMG Reservoir",
      description: "Solves CMG IMEX black-oil, GEM compositional EOS, or STARS thermal dual-porosity simulation.",
      category: "simulate",
      execute: async (
        ctx: ActionExecutionContext,
        params: { documentText?: string | undefined; options?: CmgSolverOptions | undefined },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        return solveCmgReservoir(parseCmg(text), params?.options);
      },
    },
    {
      id: "cmg_to_dae",
      title: "Lower CMG to DAE",
      description: "Compiles CMG reservoir dynamics into DAEBuilder linear memory.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const deck = parseCmg(text);
        const dae = lowerCmgToDae(deck);
        return {
          modelName: deck.title || "CmgReservoir",
          mode: deck.mode,
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
    {
      id: "cmg_to_modelica",
      title: "Project CMG to Modelica",
      description: "Synthesizes standard Modelica 3.x reservoir simulation model from CMG deck.",
      category: "export",
      execute: async (
        ctx: ActionExecutionContext,
        params: { documentText?: string | undefined; modelName?: string | undefined },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return "";
        return cmgToModelica(parseCmg(text), params?.modelName);
      },
    },
  ],
  extras: ($) => [/[ \t\r\n]+/, rule($, "DeckComment")],
  rules: {
    ...cardDeckRules,
    DeckToken: ($) =>
      choice(
        rule($, "DeckKeyword"),
        rule($, "DeckNumber"),
        rule($, "DeckString"),
        rule($, "DeckIdentifier"),
        rule($, "DeckPunct"),
      ),
    DeckKeyword: () => semanticToken("keyword", /\*[A-Za-z][A-Za-z0-9_-]*/),
    DeckNumber: () => semanticToken("number", /[-+]?[0-9]*\.?[0-9]+([eEdD][-+]?[0-9]+)?/),
    DeckString: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    DeckIdentifier: () => semanticToken("variable", /[A-Za-z_@!$][A-Za-z0-9_@!$.-]*/),
    DeckPunct: () => semanticToken("operator", /[,:;()[\]{}=+*<>~#%&$^|\\/?-]/),
    DeckComment: () => semanticToken("comment", /\*\*[^\r\n]*/),
  },
});

export default cmgLanguage;
