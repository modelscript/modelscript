// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  choice,
  field,
  language,
  repeat,
  repeat1,
  semanticToken,
  seq,
  type ActionExecutionContext,
} from "@modelscript/dsl";
import { mmcifIndexing } from "./indexing.js";

/**
 * ModelScript PDBx/mmCIF Macromolecular Structure (.cif, .mmcif) Language Definition.
 */
export const mmcifLanguage = language({
  name: "mmcif",
  fileExtensions: [".cif", ".mmcif"],
  maturity: "experimental",
  indexing: mmcifIndexing,
  lsp: {
    fileExtensions: [".cif", ".mmcif"],
    outline: ["DataBlock", "LoopBlock", "DataItem"],
  },
  actions: [
    {
      id: "lint_mmcif",
      title: "Lint mmCIF Structure",
      description:
        "Validates data_ block headers, _atom_site Cartesian coordinates, and _entity/_chem_comp/chain references.",
      category: "query",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const [{ parseMmcif }, { lintMmcif }] = await Promise.all([
          import("./parser/mmcif-parser.js"),
          import("./lints/index.js"),
        ]);
        return lintMmcif(parseMmcif(text));
      },
    },
    {
      id: "mmcif_to_dae",
      title: "Lower mmCIF Observables to DAE",
      description: "Computes and lowers center-of-mass and radius-of-gyration structural observables into DAEBuilder.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const [{ parseMmcif }, { lowerMmcifToDae }] = await Promise.all([
          import("./parser/mmcif-parser.js"),
          import("./dae/mmcif-to-dae.js"),
        ]);
        const parsed = parseMmcif(text);
        const dae = lowerMmcifToDae(parsed);
        return {
          modelName: parsed.entryId || parsed.sourceFile || "MmcifStructure",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
  ],
  extras: ($) => [/\s+/, $["Comment"]!],
  rules: {
    Document: ($) => seq(repeat(choice($["LoopBlock"]!, $["DataItem"]!)), repeat($["DataBlock"]!)),

    DataBlock: ($) => seq(field("header", $["DataBlockHeader"]!), repeat(choice($["LoopBlock"]!, $["DataItem"]!))),

    DataItem: ($) => seq(field("tag", $["Tag"]!), field("value", $["Value"]!)),

    LoopBlock: ($) => seq($["LoopKeyword"]!, repeat1(field("tag", $["Tag"]!)), repeat1(field("value", $["Value"]!))),

    Tag: ($) => choice($["AtomSiteTag"]!, $["EntityTag"]!, $["ChemCompTag"]!, $["GenericTag"]!),

    Value: ($) =>
      choice(
        $["NumericWithSu"]!,
        $["SingleQuotedString"]!,
        $["DoubleQuotedString"]!,
        $["SemicolonTextBlock"]!,
        $["UnknownValue"]!,
        $["InapplicableValue"]!,
        $["UnquotedValue"]!,
      ),

    DataBlockHeader: () => semanticToken("namespace", /[dD][aA][tT][aA]_[A-Za-z0-9_.\-+]+/, ["declaration"]),
    LoopKeyword: () => semanticToken("keyword", /[lL][oO][oO][pP]_/),
    AtomSiteTag: () => semanticToken("property", /_atom_site\.[A-Za-z0-9_.\-[\]/]+/),
    EntityTag: () => semanticToken("property", /_entity\.[A-Za-z0-9_.\-[\]/]+/),
    ChemCompTag: () => semanticToken("property", /_chem_comp\.[A-Za-z0-9_.\-[\]/]+/),
    GenericTag: () => semanticToken("property", /_[A-Za-z0-9_.\-[\]/]+/),
    NumericWithSu: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?:\(\d+\))?/),
    SingleQuotedString: () => semanticToken("string", /'[^'\r\n]*'/),
    DoubleQuotedString: () => semanticToken("string", /"[^"\r\n]*"/),
    SemicolonTextBlock: () => semanticToken("string", /;([^\n]|\n[^;])*\n;/),
    UnknownValue: () => semanticToken("keyword", /\?/),
    InapplicableValue: () => semanticToken("keyword", /\./),
    UnquotedValue: () => semanticToken("variable", /[^\s'"#_;?.][^\s]*/),
    Comment: () => semanticToken("comment", /#[^\r\n]*/),
  },
});

export default mmcifLanguage;
