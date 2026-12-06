// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, jsonRules, language, type ActionExecutionContext } from "@modelscript/dsl";
import { lowerAutoprotocolToDae } from "./dae/autoprotocol-to-dae.js";
import { autoprotocolIndexing } from "./indexing.js";
import { lintAutoprotocol } from "./lints/index.js";
import { parseAutoprotocol } from "./parser/autoprotocol-parser.js";

/**
 * ModelScript Autoprotocol Laboratory Protocol (.ap.json, .autoprotocol.json, .json) Language Definition.
 */
export const autoprotocolLanguage = language<keyof typeof jsonRules | "AutoprotocolDocument">({
  name: "autoprotocol",
  fileExtensions: [".ap.json", ".autoprotocol.json", ".json"],
  maturity: "experimental",
  indexing: autoprotocolIndexing,
  lsp: {
    fileExtensions: [".ap.json", ".autoprotocol.json"],
    folding: ["JsonObject", "JsonArray"],
    outline: ["JsonPair"],
  },
  actions: [
    {
      id: "lint_autoprotocol",
      title: "Lint Autoprotocol Document",
      description:
        "Validates container refs, liquid transfer volumes, instruction durations, and thermal setpoint bounds.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        return lintAutoprotocol(parseAutoprotocol(text));
      },
    },
    {
      id: "autoprotocol_to_dae",
      title: "Lower Autoprotocol to DAE",
      description: "Compiles container liquid volume and thermal state ODEs into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const parsed = parseAutoprotocol(text);
        const dae = lowerAutoprotocolToDae(parsed);
        return {
          modelName: parsed.sourceFile || "AutoprotocolProcess",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
  ],
  extras: () => [/[ \t\r\n]+/],
  rules: {
    ...jsonRules,
    Document: ($) =>
      choice(
        $["AutoprotocolDocument"]!,
        $["JsonArray"]!,
        $["JsonString"]!,
        $["JsonNumber"]!,
        $["JsonBoolean"]!,
        $["JsonNull"]!,
      ),
    AutoprotocolDocument: ($) => $["JsonObject"]!,
  },
});

export default autoprotocolLanguage;
