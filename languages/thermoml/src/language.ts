// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules, type ActionExecutionContext, type Rule } from "@modelscript/dsl";
import { thermomlIndexing } from "./indexing.js";

function rule($: Record<string, Rule<string>>, name: string): Rule<string> {
  const r = $[name];
  if (!r) throw new Error(`Missing grammar rule: ${name}`);
  return r;
}

/**
 * ModelScript IUPAC ThermoML XML (.thermoml, .tml.xml, .xml) Language Definition.
 */
export const thermomlLanguage = language({
  name: "thermoml",
  displayName: "IUPAC ThermoML",
  fileExtensions: [".thermoml", ".tml.xml", ".xml"],
  maturity: "experimental",
  indexing: thermomlIndexing,
  lsp: {
    fileExtensions: [".thermoml", ".tml.xml", ".xml"],
    folding: ["Element", { rule: "COMMENT", kind: "comment", defaultCollapsed: true }],
    outline: ["Element"],
  },
  actions: [
    {
      id: "lint_thermoml",
      title: "Lint ThermoML Dataset",
      description: "Validates compound references, non-negative T/P, and mixture mole fraction sums.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const [{ parseThermoML }, { lintThermoML }] = await Promise.all([
          import("./parser/thermoml-parser.js"),
          import("./lints/index.js"),
        ]);
        const parsed = parseThermoML(text);
        return lintThermoML(parsed);
      },
    },
    {
      id: "thermoml_to_dae",
      title: "Lower ThermoML Observables to DAE",
      description: "Compiles thermophysical property observables and uncertainty bounds into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const [{ parseThermoML }, { lowerThermoMLToDae }] = await Promise.all([
          import("./parser/thermoml-parser.js"),
          import("./dae/thermoml-to-dae.js"),
        ]);
        const parsed = parseThermoML(text);
        const dae = lowerThermoMLToDae(parsed);
        return {
          modelName: parsed.report.citation.title || "ThermoMLDataReport",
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

export default thermomlLanguage;
