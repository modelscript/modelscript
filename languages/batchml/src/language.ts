// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules, type ActionExecutionContext, type Rule } from "@modelscript/dsl";
import { batchmlIndexing } from "./indexing.js";

function rule($: Record<string, Rule<string>>, name: string): Rule<string> {
  const r = $[name];
  if (!r) throw new Error(`Missing grammar rule: ${name}`);
  return r;
}

/**
 * ModelScript ANSI/ISA-88 BatchML Master Recipe (.batchml, .b2mml.xml) Language Definition.
 */
export const batchmlLanguage = language({
  name: "batchml",
  displayName: "ISA-88 BatchML",
  fileExtensions: [".batchml", ".b2mml.xml"],
  maturity: "experimental",
  indexing: batchmlIndexing,
  lsp: {
    fileExtensions: [".batchml", ".b2mml.xml"],
    folding: ["Element", { rule: "COMMENT", kind: "comment", defaultCollapsed: true }],
    outline: ["Element"],
  },
  actions: [
    {
      id: "lint_batchml",
      title: "Lint ISA-88 BatchML Recipe",
      description: "Validates master recipe step reachability, duplicate IDs, and equipment requirements.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const [{ parseBatchml }, { lintBatchml }] = await Promise.all([
          import("./parser/batchml-parser.js"),
          import("./lints/index.js"),
        ]);
        const parsed = parseBatchml(text);
        return lintBatchml(parsed);
      },
    },
    {
      id: "batchml_to_dae",
      title: "Lower BatchML Master Recipe to DAE",
      description: "Compiles ISA-88 phases and transitions into DAEBuilder discrete state-machine variables.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const [{ parseBatchml }, { lowerBatchmlToDae }] = await Promise.all([
          import("./parser/batchml-parser.js"),
          import("./dae/batchml-to-dae.js"),
        ]);
        const parsed = parseBatchml(text);
        const dae = lowerBatchmlToDae(parsed);
        return {
          modelName: parsed.recipes[0]?.id || "BatchmlMasterRecipe",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
          stateMachineCount: dae.getStateMachines().length,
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

export default batchmlLanguage;
