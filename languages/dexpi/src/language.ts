// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules, type ActionExecutionContext, type Rule } from "@modelscript/dsl";
import { dexpiIndexing } from "./indexing.js";

function rule($: Record<string, Rule<string>>, name: string): Rule<string> {
  const r = $[name];
  if (!r) throw new Error(`Missing grammar rule: ${name}`);
  return r;
}

/**
 * ModelScript DEXPI / Proteus XML P&ID (.dexpi, .pid.xml) Language Definition.
 */
export const dexpiLanguage = language({
  name: "dexpi",
  displayName: "DEXPI / Proteus P&ID",
  fileExtensions: [".dexpi", ".pid.xml"],
  maturity: "experimental",
  indexing: dexpiIndexing,
  lsp: {
    fileExtensions: [".dexpi", ".pid.xml"],
    folding: ["Element", { rule: "COMMENT", kind: "comment", defaultCollapsed: true }],
    outline: ["Element"],
  },
  actions: [
    {
      id: "lint_dexpi",
      title: "Lint DEXPI P&ID Model",
      description: "Validates equipment classes, duplicate tags, and piping connection topology.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const [{ parseDexpi }, { lintDexpi }] = await Promise.all([
          import("./parser/dexpi-parser.js"),
          import("./lints/index.js"),
        ]);
        const parsed = parseDexpi(text);
        return lintDexpi(parsed);
      },
    },
    {
      id: "dexpi_to_dae",
      title: "Lower DEXPI P&ID to DAE",
      description: "Compiles equipment pressure nodes and piping segment flows into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const [{ parseDexpi }, { lowerDexpiToDae }] = await Promise.all([
          import("./parser/dexpi-parser.js"),
          import("./dae/dexpi-to-dae.js"),
        ]);
        const parsed = parseDexpi(text);
        const dae = lowerDexpiToDae(parsed);
        return {
          modelName: parsed.model.name || parsed.model.id || "DexpiPlantModel",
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

export default dexpiLanguage;
