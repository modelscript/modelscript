// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  choice,
  field,
  language,
  optional,
  repeat,
  semanticToken,
  seq,
  type ActionExecutionContext,
} from "@modelscript/dsl";
import { lowerInchiToDae } from "./dae/inchi-to-dae.js";
import { inchiIndexing } from "./indexing.js";
import { lintInchi } from "./lints/index.js";

/**
 * ModelScript IUPAC InChI, SMARTS, and Reaction SMIRKS (.inchi, .smarts, .smirks) Language Definition.
 */
export const inchiLanguage = language({
  name: "inchi",
  fileExtensions: [".inchi", ".smarts", ".smirks"],
  maturity: "experimental",
  indexing: inchiIndexing,
  lsp: {
    fileExtensions: [".inchi", ".smarts", ".smirks"],
    outline: ["InchiEntry", "InchiKeyEntry", "SmartsOrSmirks"],
  },
  actions: [
    {
      id: "lint_inchi",
      title: "Lint InChI / SMARTS / SMIRKS",
      description: "Validates InChI version prefixes, formula layers, SMARTS brackets/rings, and SMIRKS balance.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const { parseInchi } = await import("./parser/inchi-parser.js");
        return lintInchi(parseInchi(text));
      },
    },
    {
      id: "inchi_to_dae",
      title: "Lower InChI Formula & Charge to DAE",
      description: "Compiles elemental atom counts, formal charge, and molar mass into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const { parseInchi } = await import("./parser/inchi-parser.js");
        const parsed = parseInchi(text);
        const dae = lowerInchiToDae(parsed);
        return {
          modelName: parsed.sourceFile || "InchiStoichiometry",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
  ],
  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],
  rules: {
    Document: ($) => repeat($["Entry"]!),

    Entry: ($) => choice($["InchiEntry"]!, $["InchiKeyEntry"]!, $["AuxInfoEntry"]!, $["SmartsOrSmirks"]!),

    InchiEntry: ($) =>
      seq(
        semanticToken("keyword", "InChI="),
        field("version", $["ChemToken"]!),
        repeat(seq("/", field("layer", $["ChemToken"]!))),
      ),

    InchiKeyEntry: () => semanticToken("constant", /InChIKey=[A-Za-z0-9-]+/),

    AuxInfoEntry: () => semanticToken("comment", /AuxInfo=[^\r\n]*/),

    SmartsOrSmirks: ($) =>
      seq(
        field("pattern", $["SmartsExpr"]!),
        optional(
          choice(
            seq(semanticToken("operator", ">>"), field("products", $["SmartsExpr"]!)),
            seq(
              semanticToken("operator", ">"),
              field("agents", $["SmartsExpr"]!),
              semanticToken("operator", ">"),
              field("products", $["SmartsExpr"]!),
            ),
          ),
        ),
      ),

    SmartsExpr: ($) => seq($["ChemToken"]!, repeat(seq(choice("=", "/", "\\"), $["ChemToken"]!))),

    ChemToken: () => semanticToken("type", /[A-Za-z0-9@+\-[\]()#.:%*,~&!$^?;]+/),
    Comment: () => semanticToken("comment", /\/\/[^\r\n]*|# [^\r\n]*/),
  },
});

export default inchiLanguage;
