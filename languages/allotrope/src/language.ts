// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, jsonRules, language, semanticToken, seq, type ActionExecutionContext } from "@modelscript/dsl";
import { allotropeIndexing } from "./indexing.js";

/**
 * ModelScript Allotrope Simple Model (ASM) JSON (.asm.json, .allotrope.json) Language Definition.
 */
export const allotropeLanguage = language({
  name: "allotrope",
  displayName: "Allotrope Simple Model (ASM)",
  fileExtensions: [".asm.json", ".allotrope.json"],
  maturity: "experimental",
  indexing: allotropeIndexing,
  lsp: {
    fileExtensions: [".asm.json", ".allotrope.json"],
    folding: ["JsonObject", "JsonArray"],
    outline: ["JsonPair"],
  },
  actions: [
    {
      id: "lint_allotrope",
      title: "Lint Allotrope ASM Document",
      description: "Validates $asm.manifest, measurement units, and chromatography peak values.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const [{ parseAllotrope }, { lintAllotrope }] = await Promise.all([
          import("./parser/allotrope-parser.js"),
          import("./lints/index.js"),
        ]);
        return lintAllotrope(parseAllotrope(text));
      },
    },
    {
      id: "allotrope_to_dae",
      title: "Lower Allotrope ASM to DAE",
      description: "Compiles instrument measurement channels and peaks into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const [{ parseAllotrope }, { lowerAllotropeToDae }] = await Promise.all([
          import("./parser/allotrope-parser.js"),
          import("./dae/allotrope-to-dae.js"),
        ]);
        const parsed = parseAllotrope(text);
        const dae = lowerAllotropeToDae(parsed);
        return {
          modelName: parsed.techniqueKey || "AllotropeAsmModel",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
  ],
  extras: () => [/[ \t\r\n]+/],
  rules: {
    ...jsonRules,
    JsonPair: ($) =>
      seq(semanticToken("property", field("key", $["JsonString"]!)), ":", field("value", $["JsonValue"]!)),
    JsonString: () => semanticToken("string", /"([^"\\]|\\.)*"/),
    JsonNumber: () => semanticToken("number", /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/),
    JsonBoolean: () => semanticToken("keyword", choice("true", "false")),
    JsonNull: () => semanticToken("keyword", "null"),
  },
});

export default allotropeLanguage;
