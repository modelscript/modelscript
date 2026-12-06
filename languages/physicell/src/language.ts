// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules, type ActionExecutionContext, type Rule } from "@modelscript/dsl";
import { physicellIndexing } from "./indexing.js";

function rule($: Record<string, Rule<string>>, name: string): Rule<string> {
  const r = $[name];
  if (!r) throw new Error(`Missing grammar rule: ${name}`);
  return r;
}

/**
 * ModelScript PhysiCell / MultiCellDS XML (.physicell.xml, .multicellds.xml, .xml) Language Definition.
 */
export const physicellLanguage = language({
  name: "physicell",
  displayName: "PhysiCell / MultiCellDS",
  fileExtensions: [".physicell.xml", ".multicellds.xml", ".xml"],
  maturity: "experimental",
  indexing: physicellIndexing,
  lsp: {
    fileExtensions: [".physicell.xml", ".multicellds.xml", ".xml"],
    folding: ["Element", { rule: "COMMENT", kind: "comment", defaultCollapsed: true }],
    outline: ["Element"],
  },
  actions: [
    {
      id: "lint_physicell",
      title: "Lint PhysiCell Configuration",
      description: "Validates microenvironment diffusion/decay rates, domain bounds, and time steps.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const [{ parsePhysicell }, { lintPhysicell }] = await Promise.all([
          import("./parser/physicell-parser.js"),
          import("./lints/index.js"),
        ]);
        return lintPhysicell(parsePhysicell(text));
      },
    },
    {
      id: "physicell_to_dae",
      title: "Lower PhysiCell to DAE",
      description: "Compiles microenvironment diffusion/decay and cell population ODEs into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const [{ parsePhysicell }, { lowerPhysicellToDae }] = await Promise.all([
          import("./parser/physicell-parser.js"),
          import("./dae/physicell-to-dae.js"),
        ]);
        const parsed = parsePhysicell(text);
        const dae = lowerPhysicellToDae(parsed);
        return {
          modelName: parsed.rootTagName || "PhysiCellModel",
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

export default physicellLanguage;
