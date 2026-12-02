// SPDX-License-Identifier: AGPL-3.0-or-later

import { cardDeckRules, language, semanticToken, type ActionExecutionContext } from "@modelscript/dsl";
import { lowerPypsaToDae } from "./dae/pypsa-to-dae.js";
import { canIndexPypsa, indexPypsaDocument } from "./indexing.js";
import { lintPypsaNetwork } from "./lints/index.js";
import { parsePypsa } from "./parser/pypsa-parser.js";
import { projectPypsaToAmpl } from "./projections/pypsa-to-ampl.js";
import { pypsaPolyglotConfig } from "./tgg/index.js";

export const pypsaLanguage = language({
  polyglot: pypsaPolyglotConfig,
  name: "pypsa",
  fileExtensions: [".pypsa", ".pypsa.json"],
  maturity: "experimental",
  indexing: {
    indexFile: indexPypsaDocument,
    canIndex: canIndexPypsa,
  },
  lsp: {
    fileExtensions: [".pypsa", ".pypsa.json"],
  },
  ui: {
    toolbarButtons: [
      {
        id: "lowerPypsaDae",
        label: "Lower PyPSA Network to DAE",
        shortLabel: "Lower PyPSA",
        tooltip: "Lower PyPSA Network to DAE",
        icon: "stack",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 10,
        actionId: "lower_pypsa_dae",
      },
      {
        id: "pypsaToAmpl",
        label: "Export PyPSA Network to AMPL",
        shortLabel: "Export PyPSA",
        tooltip: "Export PyPSA Network to AMPL",
        icon: "export",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        actionId: "pypsa_to_ampl",
      },
      {
        id: "lintPypsa",
        label: "Lint PyPSA Network",
        shortLabel: "Lint PyPSA",
        tooltip: "Lint PyPSA Network",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "lint_pypsa",
      },
    ],
  },
  actions: [
    {
      id: "lint_pypsa",
      title: "Lint PyPSA Network",
      description: "Checks bus references, nominal voltages, impedances, and storage efficiencies.",
      category: "verify",
      execute: async (ctx: ActionExecutionContext, params?: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        return lintPypsaNetwork(parsePypsa(text));
      },
    },
    {
      id: "lower_pypsa_dae",
      title: "Lower PyPSA Network to DAE",
      description: "Compiles PyPSA buses, lines, links, and storage ODEs into DAEBuilder linear memory.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params?: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return { variableCount: 0, equationCount: 0 };
        const dae = lowerPypsaToDae(parsePypsa(text));
        return { variableCount: dae.varCount, equationCount: dae.eqCount };
      },
    },
    {
      id: "pypsa_to_ampl",
      title: "Export PyPSA Network to AMPL",
      description: "Generates an AMPL capacity expansion and DC-OPF optimization model from PyPSA.",
      category: "export",
      execute: async (ctx: ActionExecutionContext, params?: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return "";
        return projectPypsaToAmpl(parsePypsa(text));
      },
    },
  ],
  extras: () => [/[ \t\r\n]+/],
  rules: {
    ...cardDeckRules,
    DeckNumber: () => semanticToken("number", /[-+]?[0-9]*\.?[0-9]+([eEdD][-+]?[0-9]+)?/),
    DeckString: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    DeckIdentifier: () => semanticToken("variable", /[A-Za-z_@!$][A-Za-z0-9_@!$.-]*/),
    DeckPunct: () => semanticToken("operator", /[,:;()[\]{}=+*<>~#%&$^|\\/?-]+/),
  },
});

export default pypsaLanguage;
