// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, extendLanguage, language, semanticToken, type ActionExecutionContext } from "@modelscript/dsl";
import { eclipseLanguage } from "@modelscript/eclipse/language";
import { lowerTNavigatorToDae } from "./dae/tnavigator-to-dae.js";
import { canIndexTNavigator, indexTNavigatorDocument } from "./indexing.js";
import { lintTNavigator } from "./lints/index.js";
import { parseTNavigator } from "./parser/tnavigator-parser.js";
import { tnavigatorToModelica } from "./projections/tnavigator-to-modelica.js";
import { runTNavigatorUncertaintyEnsemble, type TNavigatorUqOptions } from "./solvers/uq-runner.js";
import { tnavigatorPolyglotConfig } from "./tgg/index.js";

/**
 * ModelScript RFD tNavigator Reservoir Simulation & UQ/HM (.tnav, .data, .dat, .inc) Language Definition.
 */
const tnavigatorExtended = extendLanguage(eclipseLanguage, {
  name: "tnavigator",
  fileExtensions: [".tnav", ".data", ".dat", ".inc"],
  maturity: "experimental",
  indexing: {
    indexFile: indexTNavigatorDocument,
    canIndex: canIndexTNavigator,
  },
  lsp: {
    fileExtensions: [".tnav", ".data", ".dat", ".inc"],
  },
  ui: {
    toolbarButtons: [
      {
        id: "tnavigatorUqSolve",
        label: "Run tNavigator UQ Ensemble",
        shortLabel: "Run UQ",
        tooltip: "Run Latin Hypercube Uncertainty Quantification & History Matching Ensemble",
        icon: "play",
        views: ["diagram", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        actionId: "tnavigator_uq_solve",
      },
      {
        id: "tnavigatorToDae",
        label: "Lower tNavigator to DAE",
        shortLabel: "Lower tNavigator",
        tooltip: "Lower tNavigator Deck & UQ/HM Extensions to DAE",
        icon: "stack",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "tnavigator_to_dae",
      },
      {
        id: "tnavigatorToModelica",
        label: "Project tNavigator to Modelica",
        shortLabel: "Project tNavigator",
        tooltip: "Project tNavigator Reservoir & UQ/HM Model to Modelica",
        icon: "export",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "tnavigator_to_modelica",
      },
      {
        id: "lintTNavigator",
        label: "Lint tNavigator Deck",
        shortLabel: "Lint tNavigator",
        tooltip: "Lint tNavigator Reservoir & UQ/HM Deck",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 50,
        actionId: "lint_tnavigator",
      },
    ],
  },
  rules: {
    DeckKeyword: () =>
      semanticToken(
        "keyword",
        choice(
          "RUNSPEC",
          "TITLE",
          "DIMENS",
          "GRID",
          "EDIT",
          "PROPS",
          "REGIONS",
          "SOLUTION",
          "SUMMARY",
          "SCHEDULE",
          "END",
          "OIL",
          "WATER",
          "GAS",
          "DISGAS",
          "VAPOIL",
          "METRIC",
          "FIELD",
          "LAB",
          "DX",
          "DY",
          "DZ",
          "TOPS",
          "PORO",
          "PERMX",
          "PERMY",
          "PERMZ",
          "EQUIL",
          "WELSPECS",
          "COMPDAT",
          "WCONPROD",
          "WCONINJE",
          "TSTEP",
          "DATES",
          "ARITHMETIC",
          "USER_FUNCTION",
          "UNCERTAINTY",
          "HM_PARAMETER",
          "HM_OBJECTIVE",
          "PYTHON_SCRIPT",
          "END_PYTHON_SCRIPT",
          "UNIFORM",
          "NORMAL",
          "LOGNORMAL",
          "TRIANGULAR",
        ),
      ),
  },
});

export const tnavigatorLanguage = language({
  ...tnavigatorExtended,
  polyglot: tnavigatorPolyglotConfig,
  actions: [
    {
      id: "lint_tnavigator",
      title: "Lint tNavigator Reservoir Deck",
      description: "Validates ECLIPSE reservoir physics and tNavigator UQ/HM/arithmetic extensions.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        return lintTNavigator(parseTNavigator(text));
      },
    },
    {
      id: "tnavigator_uq_solve",
      title: "Run tNavigator UQ Ensemble",
      description: "Runs deterministic LHS ensemble over UQ parameters and computes P10/P50/P90 & HM RMSE.",
      category: "simulate",
      execute: async (
        ctx: ActionExecutionContext,
        params: { documentText?: string | undefined; options?: TNavigatorUqOptions | undefined },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        return runTNavigatorUncertaintyEnsemble(parseTNavigator(text), params?.options);
      },
    },
    {
      id: "tnavigator_to_dae",
      title: "Lower tNavigator to DAE",
      description: "Compiles reservoir dynamics, UQ parameters, and HM objective residuals into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const parsed = parseTNavigator(text);
        const dae = lowerTNavigatorToDae(parsed);
        return {
          modelName: parsed.eclipse.title || "TNavigatorReservoir",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
    {
      id: "tnavigator_to_modelica",
      title: "Project tNavigator to Modelica",
      description: "Synthesizes Modelica 3.x reservoir simulation model with UQ parameters and HM residuals.",
      category: "export",
      execute: async (
        ctx: ActionExecutionContext,
        params: { documentText?: string | undefined; modelName?: string },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return "";
        return tnavigatorToModelica(parseTNavigator(text), params?.modelName);
      },
    },
  ],
  sourceUrl: import.meta.url,
});

export default tnavigatorLanguage;
