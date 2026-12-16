// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  buildSectionTabularConfigs,
  cardDeckRules,
  choice,
  language,
  semanticToken,
  type ActionExecutionContext,
  type RuleLike,
} from "@modelscript/dsl";
import { lowerNexusToDae } from "./dae/nexus-to-dae.js";
import { canIndexNexus, indexNexusDocument } from "./indexing.js";
import { lintNexus } from "./lints/index.js";
import { parseNexus } from "./parser/nexus-parser.js";
import { nexusToModelica } from "./projections/nexus-to-modelica.js";
import { NEXUS_SECTIONS } from "./sections.js";
import { solveCoupledNexus, type NexusSolverOptions } from "./solvers/coupled-network-solver.js";
import { nexusPolyglotConfig } from "./tgg/index.js";

function rule($: Record<string, RuleLike<string>>, name: string): RuleLike<string> {
  const r = $[name];
  if (!r) throw new Error(`Missing grammar rule: ${name}`);
  return r;
}

/**
 * ModelScript Halliburton Landmark Nexus (.fcs, .nex, .nexus, .dat) Language Definition.
 */
export const nexusLanguage = language({
  polyglot: nexusPolyglotConfig,
  name: "nexus",
  fileExtensions: [".fcs", ".nex", ".nexus", ".dat"],
  maturity: "experimental",
  sections: NEXUS_SECTIONS,
  tabular: buildSectionTabularConfigs(NEXUS_SECTIONS),
  indexing: {
    indexFile: indexNexusDocument,
    canIndex: canIndexNexus,
  },
  lsp: {
    fileExtensions: [".fcs", ".nex", ".nexus", ".dat"],
  },
  writeback: {
    operators: ["="],
  },
  actions: [
    {
      id: "lint_nexus",
      title: "Lint Nexus Coupled Deck",
      description: "Validates grid bounds, well completions, surface network topology, and time-step monotonicity.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        return lintNexus(parseNexus(text));
      },
    },
    {
      id: "nexus_coupled_solve",
      title: "Solve Coupled Reservoir-Network",
      description: "Solves subsurface depletion, Peaceman inflow, and surface gathering network nodal pressure drop.",
      category: "simulate",
      execute: async (
        ctx: ActionExecutionContext,
        params: { documentText?: string | undefined; options?: NexusSolverOptions | undefined },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        return solveCoupledNexus(parseNexus(text), params?.options);
      },
    },
    {
      id: "nexus_to_dae",
      title: "Lower Nexus to DAE",
      description: "Lowers coupled reservoir-network dynamics into DAEBuilder linear memory.",
      category: "transform",
      execute: async (
        ctx: ActionExecutionContext,
        params: { documentText?: string | undefined; modelName?: string },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const deck = parseNexus(text);
        const dae = lowerNexusToDae(deck, { modelName: params?.modelName });
        return {
          modelName: params?.modelName ?? (deck.title || "NexusCoupledField"),
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
    {
      id: "nexus_to_modelica",
      title: "Project Nexus to Modelica",
      description: "Synthesizes coupled subsurface reservoir and surface network Modelica 3.x model.",
      category: "export",
      execute: async (
        ctx: ActionExecutionContext,
        params: { documentText?: string | undefined; modelName?: string },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return "";
        return nexusToModelica(parseNexus(text), params?.modelName);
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
    DeckKeyword: () =>
      semanticToken(
        "keyword",
        choice(
          "TITLE",
          "ENGLISH",
          "METRIC",
          "LAB",
          "RUNCONTROL",
          "RUNCONTROL_FILE",
          "GRID",
          "GRID_FILE",
          "WELLS_FILE",
          "SURFACE_FILE",
          "RECURRENT_FILE",
          "NETWORK",
          "NX",
          "NY",
          "NZ",
          "DX",
          "DY",
          "DZ",
          "PORO",
          "KX",
          "KY",
          "KZ",
          "PERMX",
          "PERMY",
          "PERMZ",
          "PRESSURE",
          "PINIT",
          "SWAT",
          "WELLSPEC",
          "ENDWELLSPEC",
          "NODES",
          "ENDNODES",
          "CONNS",
          "ENDCONNS",
          "WELLHEAD",
          "ENDWELLHEAD",
          "CONSTRAINTS",
          "ENDCONSTRAINTS",
          "TIME",
          "CON",
          "VALUE",
          "END",
        ),
      ),
    DeckNumber: () => semanticToken("number", /[-+]?[0-9]*\.?[0-9]+([eEdD][-+]?[0-9]+)?/),
    DeckString: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    DeckIdentifier: () => semanticToken("variable", /[A-Za-z_@$][A-Za-z0-9_@$.-]*/),
    DeckPunct: () => semanticToken("operator", /[,:;()[\]{}=+*<>~#%&$^|\\/?-]+/),
    DeckComment: () => semanticToken("comment", /![^\r\n]*/),
  },
});

export default nexusLanguage;
