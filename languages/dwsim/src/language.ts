// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules, type ActionExecutionContext, type Rule } from "@modelscript/dsl";
import { dwsimIndexing } from "./indexing.js";

function rule($: Record<string, Rule<string>>, name: string): Rule<string> {
  const r = $[name];
  if (!r) throw new Error(`Missing grammar rule: ${name}`);
  return r;
}

/**
 * ModelScript DWSIM XML Chemical Process Flowsheet (.dwxmz, .dwsim.xml, .xml) Language Definition.
 */
export const dwsimLanguage = language({
  name: "dwsim",
  displayName: "DWSIM Chemical Flowsheet",
  fileExtensions: [".dwxmz", ".dwsim.xml", ".xml"],
  maturity: "experimental",
  indexing: dwsimIndexing,
  lsp: {
    fileExtensions: [".dwxmz", ".dwsim.xml", ".xml"],
    folding: ["Element", { rule: "COMMENT", kind: "comment", defaultCollapsed: true }],
    outline: ["Element"],
  },
  actions: [
    {
      id: "lint_dwsim",
      title: "Lint DWSIM Flowsheet",
      description: "Validates property packages, stream thermodynamic conditions, and connection topology.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const [{ parseDwsim }, { lintDwsim }] = await Promise.all([
          import("./parser/dwsim-parser.js"),
          import("./lints/index.js"),
        ]);
        const parsed = parseDwsim(text);
        return lintDwsim(parsed);
      },
    },
    {
      id: "dwsim_to_dae",
      title: "Lower DWSIM Flowsheet to DAE",
      description: "Compiles stream T/P/flow and unit operation energy/mass balances into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const [{ parseDwsim }, { lowerDwsimToDae }] = await Promise.all([
          import("./parser/dwsim-parser.js"),
          import("./dae/dwsim-to-dae.js"),
        ]);
        const parsed = parseDwsim(text);
        const dae = lowerDwsimToDae(parsed);
        return {
          modelName: parsed.model.name || parsed.model.id || "DwsimFlowsheet",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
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

export default dwsimLanguage;
