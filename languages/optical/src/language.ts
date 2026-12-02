// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript Optical DWDM / OpenROADM & OTDR (Telcordia SR-4731 .sor) Language Definition.
 */

import { cardDeckRules, choice, language, semanticToken } from "@modelscript/dsl";
import { lowerOpticalEdfaToDae } from "./dae/optical-to-dae.js";
import { indexOpticalFile } from "./indexing.js";
import { lintOpticalTopology } from "./lints/optical-linter.js";
import { parseOpenRoadmTopology } from "./parser/openroadm-parser.js";
import { opticalPolyglotConfig } from "./tgg/index.js";

export const opticalLanguage = language({
  polyglot: opticalPolyglotConfig,
  name: "optical",
  fileExtensions: [".sor", ".openroadm.json", ".json"],
  maturity: "experimental",
  indexing: {
    indexFile: indexOpticalFile,
    canIndex: (uri, text) => {
      const lower = uri.toLowerCase();
      if (lower.endsWith(".sor") || lower.endsWith(".openroadm.json")) return true;
      return Boolean(
        text &&
        (text.includes("network-name") ||
          text.includes("network_name") ||
          text.includes("openroadm") ||
          text.includes("node-type") ||
          text.includes("attenuation-db-per-km") ||
          (text.includes('"elements"') && text.includes('"connections"'))),
      );
    },
  },
  lsp: {
    fileExtensions: [".sor", ".openroadm.json"],
  },
  ui: {
    panels: [
      {
        id: "opticalEditor",
        viewType: "modelscript.opticalEditor",
        title: "Optical DWDM / OpenROADM Studio",
        shortTitle: "Optical",
        selector: ["*.openroadm.json", "*.sor"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/OpticalPanel.tsx",
        artifactViewTypes: ["openroadm"],
      },
    ],
    toolbarButtons: [
      {
        id: "opticalToDae",
        label: "Lower Optical EDFA to DAE",
        shortLabel: "Lower Optical",
        tooltip: "Lower Optical EDFA to DAE",
        icon: "stack",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 10,
        actionId: "optical_to_dae",
      },
      {
        id: "opticalLint",
        label: "Lint OpenROADM Optical Topology",
        shortLabel: "Lint OpenROADM",
        tooltip: "Lint OpenROADM Optical Topology",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 20,
        actionId: "optical_lint",
      },
    ],
  },

  actions: [
    {
      id: "optical_lint",
      title: "Lint OpenROADM Optical Topology",
      description: "Validates OpenROADM / GNPy DWDM optical spans, EDFA amplifiers, and channel OSNR margins.",
      category: "verify",
      execute: async (ctx: { documentText?: string | undefined }, params?: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const topo = parseOpenRoadmTopology(text);
        return lintOpticalTopology(topo);
      },
    },
    {
      id: "optical_to_dae",
      title: "Lower Optical EDFA to DAE",
      description:
        "Compiles dynamic Erbium-Doped Fiber Amplifier (EDFA) gain saturation differential equations into DAEBuilder.",
      category: "transform",
      execute: async () => {
        const dae = lowerOpticalEdfaToDae();
        return {
          modelName: "OpticalEdfaDynamic",
          variableCount: dae.getVarCount(),
          equationCount: dae.getEqCount(),
        };
      },
    },
  ],
  extras: () => [/[ \t\r\n]+/],
  rules: {
    ...cardDeckRules,
    DeckToken: ($) =>
      choice($["DeckNumber"]!, $["DeckString"]!, $["DeckKeyword"]!, $["DeckIdentifier"]!, $["DeckPunct"]!),
    DeckKeyword: () => semanticToken("keyword", choice("true", "false", "null")),
    DeckNumber: () => semanticToken("number", /[-+]?[0-9]*\.?[0-9]+([eEdD][-+]?[0-9]+)?/),
    DeckString: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    DeckIdentifier: () => semanticToken("variable", /[A-Za-z_@!$][A-Za-z0-9_@!$.-]*/),
    DeckPunct: () => semanticToken("operator", /[,:;()[\]{}=+*<>~#%&$^|\\/?-]+/),
  },
});

export default opticalLanguage;
