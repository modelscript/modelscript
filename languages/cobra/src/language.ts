// SPDX-License-Identifier: AGPL-3.0-or-later

import { createJsonLanguage, type ActionExecutionContext } from "@modelscript/dsl";
import { lowerCobraToDae } from "./dae/cobra-to-dae.js";
import { cobraIndexing } from "./indexing.js";
import { lintCobra } from "./lints/index.js";

/**
 * ModelScript COBRA JSON / Escher Genome-Scale Metabolic Model (.cobra.json, .escher.json) Language Definition.
 */
export const cobraLanguage = createJsonLanguage("cobra", {
  displayName: "COBRA / Escher Metabolic Model (JSON)",
  fileExtensions: [".cobra.json", ".escher.json", ".cobra", ".escher"],
  maturity: "experimental",
  indexing: cobraIndexing,
  lsp: {
    fileExtensions: [".cobra.json", ".escher.json", ".cobra", ".escher"],
    folding: ["JsonObject", "JsonArray"],
    outline: ["JsonPair"],
  },
  actions: [
    {
      id: "lint_cobra",
      title: "Lint COBRA Metabolic Model",
      description:
        "Validates metabolite references, flux bounds (lb <= ub), compartments, genes, and objective coefficients.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const { parseCobra } = await import("./parser/cobra-parser.js");
        return lintCobra(parseCobra(text));
      },
    },
    {
      id: "cobra_to_dae",
      title: "Lower COBRA Stoichiometry to DAE",
      description: "Compiles stoichiometric differential balance ODEs d[m]/dt = S*v into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const { parseCobra } = await import("./parser/cobra-parser.js");
        const parsed = parseCobra(text);
        const dae = lowerCobraToDae(parsed);
        return {
          modelName: parsed.id || "CobraMetabolicModel",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
  ],
});

export default cobraLanguage;
