// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript ASAM Open Simulation Interface (OSI 3.x) Language Definition.
 */

import { cardDeckRules, language, semanticToken } from "@modelscript/dsl";
import { printArenaDAE } from "@modelscript/runtime";
import { lowerOsiToDae } from "./dae/osi-to-dae.js";
import { canIndexOsi, indexOsiDocument, stringToOsiInput } from "./indexing.js";
import { lintOsi } from "./lints/osi-linter.js";
import { parseOsi } from "./parser/osi-parser.js";
import { osiTraceToOpenScenario } from "./projections/osi-openscenario.js";
import { osiPolyglotConfig } from "./tgg/index.js";

export const asamOsiLanguage = language({
  polyglot: osiPolyglotConfig,
  name: "asam-osi",
  fileExtensions: [".osi", ".osi.json"],
  maturity: "beta",
  indexing: {
    indexFile: indexOsiDocument,
    canIndex: canIndexOsi,
  },
  lsp: {
    fileExtensions: [".osi", ".osi.json"],
  },
  ui: {
    toolbarButtons: [
      {
        id: "lintAsamOsiTrace",
        label: "Lint ASAM OSI Trace",
        shortLabel: "Lint OSI",
        tooltip: "Validate OSI 3.x frames, ISO 8855 orientations, bounding boxes, and lane refs (M9751-M9760)",
        icon: "shield-check",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        actionId: "lint_asam_osi_trace",
      },
      {
        id: "lowerAsamOsiDae",
        label: "Lower ASAM OSI to DAE Arena",
        shortLabel: "Lower DAE",
        tooltip: "Lower OSI GroundTruth moving objects into linear-memory DAEBuilder",
        icon: "stack",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 20,
        actionId: "lower_asam_osi_dae",
      },
      {
        id: "projectAsamOsiOpenScenario",
        label: "Project ASAM OSI to OpenSCENARIO",
        shortLabel: "To OpenSCENARIO",
        tooltip: "Project OSI GroundTruth trace to ASAM OpenSCENARIO (.xosc)",
        icon: "car",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "project_asam_osi_openscenario",
      },
    ],
  },
  actions: [
    {
      id: "lint_asam_osi_trace",
      title: "Lint ASAM OSI Trace",
      description: "Validates ASAM OSI 3.x protobuf/JSON traces against ISO 8855/8859 rules M9751-M9760.",
      category: "verify",
      execute: async (ctx, params?: { documentText?: string | undefined; buffer?: Uint8Array | undefined }) => {
        const input =
          params?.buffer ??
          (params?.documentText
            ? stringToOsiInput(params.documentText)
            : ctx?.documentText
              ? stringToOsiInput(ctx.documentText)
              : null);
        if (!input) return [];
        const doc = parseOsi(input);
        return lintOsi(doc);
      },
    },
    {
      id: "lower_asam_osi_dae",
      title: "Lower ASAM OSI to DAE Arena",
      description: "Lowers ASAM OSI GroundTruth moving objects into zero-GC linear-memory DAEBuilder.",
      category: "transform",
      execute: async (ctx, params?: { documentText?: string | undefined; buffer?: Uint8Array | undefined }) => {
        const input =
          params?.buffer ??
          (params?.documentText
            ? stringToOsiInput(params.documentText)
            : ctx?.documentText
              ? stringToOsiInput(ctx.documentText)
              : null);
        if (!input) return { variableCount: 0, equationCount: 0, daeText: "" };
        const doc = parseOsi(input);
        const dae = lowerOsiToDae(doc);
        return {
          variableCount: dae.varCount,
          equationCount: dae.eqCount,
          daeText: printArenaDAE(dae),
        };
      },
    },
    {
      id: "project_asam_osi_openscenario",
      title: "Project ASAM OSI to OpenSCENARIO",
      description: "Projects ASAM OSI GroundTruth trace to ASAM OpenSCENARIO (.xosc).",
      category: "transform",
      execute: async (ctx, params?: { documentText?: string | undefined; buffer?: Uint8Array | undefined }) => {
        const input =
          params?.buffer ??
          (params?.documentText
            ? stringToOsiInput(params.documentText)
            : ctx?.documentText
              ? stringToOsiInput(ctx.documentText)
              : null);
        if (!input) return null;
        const doc = parseOsi(input);
        return { xosc: osiTraceToOpenScenario(doc) };
      },
    },
  ],
  extras: () => [/[ \t\r\n]+/],
  rules: {
    ...cardDeckRules,
    DeckNumber: () => semanticToken("number", /[-+]?[0-9]*\.?[0-9]+([eEdD][-+]?[0-9]+)?/),
    DeckString: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    DeckIdentifier: () => semanticToken("variable", /[A-Za-z_@!$][A-Za-z0-9_@!$.-]*/),
    DeckPunct: () => semanticToken("operator", /[,:;()[\]{}=+*<>~#%&$^|\\/?-]+/),
  },
});

export default asamOsiLanguage;
