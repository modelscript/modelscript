// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript ASAM MDF4 (.mf4, .mdf) Language Definition.
 */

import { cardDeckRules, language, semanticToken } from "@modelscript/dsl";
import { printArenaDAE } from "@modelscript/runtime";
import { lowerMdf4ToDae } from "./dae/mdf4-to-dae.js";
import { canIndexMdf4, indexMdf4Document, stringToMdf4Buffer } from "./indexing.js";
import { lintMdf4 } from "./lints/mdf4-linter.js";
import { extractTrajectoryTrace, parseMdf4 } from "./parser/mdf4-parser.js";
import { mdf4PolyglotConfig } from "./tgg/index.js";

export const mdf4Language = language({
  polyglot: mdf4PolyglotConfig,
  name: "mdf4",
  fileExtensions: [".mf4", ".mdf"],
  maturity: "beta",
  indexing: {
    indexFile: indexMdf4Document,
    canIndex: canIndexMdf4,
  },
  lsp: {
    fileExtensions: [".mf4", ".mdf"],
  },
  ui: {
    toolbarButtons: [
      {
        id: "lintMdf4Recording",
        label: "Lint MDF4 Measurement File",
        shortLabel: "Lint MDF4",
        tooltip: "Validate MDF4 header, links, monotonicity, and conversions (M9651-M9660)",
        icon: "shield-check",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        actionId: "lint_mdf4_recording",
      },
      {
        id: "lowerMdf4Dae",
        label: "Lower MDF4 to DAE Arena",
        shortLabel: "Lower DAE",
        tooltip: "Lower MDF4 channels into linear-memory DAEBuilder",
        icon: "stack",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 20,
        actionId: "lower_mdf4_dae",
      },
      {
        id: "extractMdf4Trajectory",
        label: "Extract MDF4 TrajectoryTrace",
        shortLabel: "Trajectory",
        tooltip: "Extract MDF4 channels as TrajectoryTrace for STL verification",
        icon: "pulse",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "extract_mdf4_trajectory",
      },
    ],
  },
  actions: [
    {
      id: "lint_mdf4_recording",
      title: "Lint MDF4 Measurement File",
      description: "Validates ASAM MDF4 structure, master time monotonicity, conversions, and sample finiteness.",
      category: "verify",
      execute: async (ctx, params?: { documentText?: string | undefined; buffer?: Uint8Array | undefined }) => {
        const buf =
          params?.buffer ??
          (params?.documentText
            ? stringToMdf4Buffer(params.documentText)
            : ctx?.documentText
              ? stringToMdf4Buffer(ctx.documentText)
              : null);
        if (!buf) return [];
        const doc = parseMdf4(buf);
        return lintMdf4(doc);
      },
    },
    {
      id: "lower_mdf4_dae",
      title: "Lower MDF4 to DAE Arena",
      description: "Lowers MDF4 measurement channels into zero-GC linear-memory DAEBuilder.",
      category: "transform",
      execute: async (ctx, params?: { documentText?: string | undefined; buffer?: Uint8Array | undefined }) => {
        const buf =
          params?.buffer ??
          (params?.documentText
            ? stringToMdf4Buffer(params.documentText)
            : ctx?.documentText
              ? stringToMdf4Buffer(ctx.documentText)
              : null);
        if (!buf) return { variableCount: 0, equationCount: 0, daeText: "" };
        const doc = parseMdf4(buf);
        const dae = lowerMdf4ToDae(doc);
        return {
          variableCount: dae.varCount,
          equationCount: dae.eqCount,
          daeText: printArenaDAE(dae),
        };
      },
    },
    {
      id: "extract_mdf4_trajectory",
      title: "Extract MDF4 TrajectoryTrace",
      description: "Extracts time-series signals from MDF4 channel groups as TrajectoryTrace.",
      category: "simulate",
      execute: async (
        ctx,
        params?: {
          documentText?: string | undefined;
          buffer?: Uint8Array | undefined;
          channelNames?: string[] | undefined;
        },
      ) => {
        const buf =
          params?.buffer ??
          (params?.documentText
            ? stringToMdf4Buffer(params.documentText)
            : ctx?.documentText
              ? stringToMdf4Buffer(ctx.documentText)
              : null);
        if (!buf) return null;
        const doc = parseMdf4(buf);
        const trace = extractTrajectoryTrace(doc, params?.channelNames);
        return {
          sampleCount: trace.time.length,
          signalNames: Object.keys(trace.signals),
        };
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

export default mdf4Language;
