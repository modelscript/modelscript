// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules, type ActionExecutionContext, type Rule } from "@modelscript/dsl";
import { lowerPharmmlToDae } from "./dae/pharmml-to-dae.js";
import { pharmmlIndexing } from "./indexing.js";
import { lintPharmml } from "./lints/index.js";
import { parsePharmml } from "./parser/pharmml-parser.js";

function rule($: Record<string, Rule<string>>, name: string): Rule<string> {
  const r = $[name];
  if (!r) throw new Error(`Missing grammar rule: ${name}`);
  return r;
}

/**
 * ModelScript DDMoRe PharmML (.pharmml, .xml) Language Definition.
 */
export const pharmmlLanguage = language({
  name: "pharmml",
  fileExtensions: [".pharmml", ".xml"],
  maturity: "experimental",
  indexing: pharmmlIndexing,
  lsp: {
    fileExtensions: [".pharmml", ".xml"],
  },
  writeback: {
    operators: ["="],
  },
  actions: [
    {
      id: "lint_pharmml",
      title: "Lint PharmML Model",
      description: "Validates structural parameters, variability levels, and PK parameter positivity.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        return lintPharmml(parsePharmml(text));
      },
    },
    {
      id: "pharmml_to_dae",
      title: "Lower PharmML to DAE",
      description: "Lowers PharmML PK/PD differential and algebraic equations into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const parsed = parsePharmml(text);
        const dae = lowerPharmmlToDae(parsed);
        return {
          modelName: parsed.modelDefinition.name || parsed.modelDefinition.id || "PharmmlModel",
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

export default pharmmlLanguage;
