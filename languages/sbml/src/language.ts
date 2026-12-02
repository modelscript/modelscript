// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules, type ActionExecutionContext, type Rule } from "@modelscript/dsl";
import { lowerSbmlToDae } from "./dae/sbml-to-dae.js";
import { sbmlIndexing } from "./indexing.js";
import { lintSbml } from "./lints/index.js";
import { parseSbml } from "./parser/sbml-parser.js";
import { sbmlToModelica } from "./projections/sbml-to-modelica.js";
import { solveReactions, type ReactionSolverOptions } from "./solvers/reaction-solver.js";
import { sbmlPolyglotConfig } from "./tgg/index.js";

/**
 * ModelScript Systems Biology Markup Language (.sbml, .xml) Language Definition.
 */
function rule($: Record<string, Rule<string>>, name: string): Rule<string> {
  const r = $[name];
  if (!r) throw new Error(`Missing grammar rule: ${name}`);
  return r;
}

export const sbmlLanguage = language({
  polyglot: sbmlPolyglotConfig,
  name: "sbml",
  fileExtensions: [".sbml", ".xml"],
  maturity: "experimental",
  indexing: sbmlIndexing,
  lsp: {
    fileExtensions: [".sbml", ".xml"],
    icons: {
      light: "./assets/sbml/icon-light.png",
      dark: "./assets/sbml/icon-dark.png",
    },
  },

  writeback: {
    operators: ["="],
  },

  ui: {
    toolbarButtons: [
      {
        id: "autoLayout",
        label: "Auto-Layout Diagram",
        shortLabel: "Layout",
        tooltip: "Re-run automatic schematic layout on the current diagram",
        icon: "flowchart",
        views: ["diagram"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        command: "editor:autoLayout",
      },
      {
        id: "sbmlSimulate",
        label: "Simulate Biochemical Network",
        shortLabel: "Simulate",
        tooltip: "Simulate Biochemical Network",
        icon: "play",
        views: ["diagram", "simulation"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        actionId: "sbml_simulate",
      },
      {
        id: "sbmlToDae",
        label: "Lower SBML to DAE",
        shortLabel: "Lower SBML",
        tooltip: "Lower SBML to DAE",
        icon: "stack",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "sbml_to_dae",
      },
      {
        id: "sbmlToModelica",
        label: "Project SBML to Modelica",
        shortLabel: "Project SBML",
        tooltip: "Project SBML to Modelica",
        icon: "export",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "sbml_to_modelica",
      },
      {
        id: "lintSbml",
        label: "Lint SBML Model",
        shortLabel: "Lint SBML",
        tooltip: "Lint SBML Model",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 50,
        actionId: "lint_sbml",
      },
    ],
  },
  actions: [
    {
      id: "lint_sbml",
      title: "Lint SBML Model",
      description: "Validates species, compartments, stoichiometry, and kinetic law consistency.",
      category: "query",
      ui: {
        editorTitle: {
          icon: "$(check)",
          group: "navigation@0",
        },
        explorerContextMenu: {
          group: "modelscript_run@0",
        },
        languageModelTool: {
          name: "sbml_lint",
          displayName: "Lint SBML Model",
          modelDescription: "Lints SBML file for missing compartments, undefined species, and empty reactions.",
        },
      },
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const parsed = parseSbml(text);
        return lintSbml(parsed);
      },
    },
    {
      id: "sbml_simulate",
      title: "Simulate Biochemical Network",
      description: "Solves chemical reaction kinetics ODEs using 4th-order Runge-Kutta numerical integration.",
      category: "simulate",
      execute: async (
        ctx: ActionExecutionContext,
        params: { documentText?: string | undefined; options?: ReactionSolverOptions | undefined },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const doc = parseSbml(text);
        return solveReactions(doc, params?.options);
      },
    },
    {
      id: "sbml_to_dae",
      title: "Lower SBML to DAE",
      description: "Compiles species concentrations, stoichiometry, and reaction fluxes into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const parsed = parseSbml(text);
        const dae = lowerSbmlToDae(parsed);
        return {
          modelName: parsed.model.id || "SbmlModel",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
    {
      id: "sbml_to_modelica",
      title: "Project SBML to Modelica",
      description: "Synthesizes standard Modelica 3.x biochemical reaction equations and flux variables.",
      category: "export",
      execute: async (
        ctx: ActionExecutionContext,
        params: { documentText?: string | undefined; modelName?: string },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return "";
        const parsed = parseSbml(text);
        return sbmlToModelica(parsed, params?.modelName);
      },
    },
  ],
  extras: ($) => [
    /[ \t\r\n]+/,
    semanticToken("comment", rule($, "COMMENT")),
    semanticToken("macro", rule($, "PROCESSING_INSTRUCTION")),
  ],
  rules: xmlRules,
});

export default sbmlLanguage;
