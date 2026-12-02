// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript MCAP / ROS 2 Bag (.mcap) Language Definition.
 */

import { cardDeckRules, language, semanticToken } from "@modelscript/dsl";
import { printArenaDAE } from "@modelscript/runtime";
import { lowerMcapToDae } from "./dae/mcap-to-dae.js";
import { canIndexMcap, indexMcapDocument, stringToMcapBuffer } from "./indexing.js";
import { lintMcap } from "./lints/mcap-linter.js";
import { extractScenarioFromMcap, extractTrajectoryTrace, parseMcap } from "./parser/mcap-parser.js";
import { mcapPolyglotConfig } from "./tgg/index.js";

export const mcapLanguage = language({
  polyglot: mcapPolyglotConfig,
  name: "mcap",
  fileExtensions: [".mcap"],
  maturity: "beta",
  indexing: {
    indexFile: indexMcapDocument,
    canIndex: canIndexMcap,
  },
  lsp: {
    fileExtensions: [".mcap"],
  },
  ui: {
    toolbarButtons: [
      {
        id: "lintMcapRecording",
        label: "Lint MCAP Recording",
        shortLabel: "Lint MCAP",
        tooltip: "Validate MCAP magic, chunks, schemas, monotonicity, and CDR payloads (M9701-M9710)",
        icon: "shield-check",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        actionId: "lint_mcap_recording",
      },
      {
        id: "lowerMcapDae",
        label: "Lower MCAP to DAE Arena",
        shortLabel: "Lower DAE",
        tooltip: "Lower decoded MCAP topics into linear-memory DAEBuilder",
        icon: "stack",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 20,
        actionId: "lower_mcap_dae",
      },
      {
        id: "extractMcapTrajectory",
        label: "Extract MCAP TrajectoryTrace",
        shortLabel: "Trajectory",
        tooltip: "Extract MCAP topics as TrajectoryTrace for STL verification",
        icon: "pulse",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "extract_mcap_trajectory",
      },
      {
        id: "extractMcapScenario",
        label: "Extract OpenSCENARIO from MCAP",
        shortLabel: "To OpenSCENARIO",
        tooltip: "Mine ego and actor trajectories into ASAM OpenSCENARIO (.xosc)",
        icon: "car",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "extract_mcap_scenario",
      },
    ],
  },
  actions: [
    {
      id: "lint_mcap_recording",
      title: "Lint MCAP Recording",
      description: "Validates MCAP structure, chunk compression, per-channel monotonicity, clock skew, and payloads.",
      category: "verify",
      execute: async (ctx, params?: { documentText?: string | undefined; buffer?: Uint8Array | undefined }) => {
        const buf =
          params?.buffer ??
          (params?.documentText
            ? stringToMcapBuffer(params.documentText)
            : ctx?.documentText
              ? stringToMcapBuffer(ctx.documentText)
              : null);
        if (!buf) return [];
        const doc = parseMcap(buf);
        return lintMcap(doc);
      },
    },
    {
      id: "lower_mcap_dae",
      title: "Lower MCAP to DAE Arena",
      description: "Lowers decoded MCAP numeric topics into zero-GC linear-memory DAEBuilder.",
      category: "transform",
      execute: async (ctx, params?: { documentText?: string | undefined; buffer?: Uint8Array | undefined }) => {
        const buf =
          params?.buffer ??
          (params?.documentText
            ? stringToMcapBuffer(params.documentText)
            : ctx?.documentText
              ? stringToMcapBuffer(ctx.documentText)
              : null);
        if (!buf) return { variableCount: 0, equationCount: 0, daeText: "" };
        const doc = parseMcap(buf);
        const dae = lowerMcapToDae(doc);
        return {
          variableCount: dae.varCount,
          equationCount: dae.eqCount,
          daeText: printArenaDAE(dae),
        };
      },
    },
    {
      id: "extract_mcap_trajectory",
      title: "Extract MCAP TrajectoryTrace",
      description: "Extracts time-series signals from MCAP topics as TrajectoryTrace.",
      category: "simulate",
      execute: async (ctx, params?: { documentText?: string | undefined; buffer?: Uint8Array | undefined }) => {
        const buf =
          params?.buffer ??
          (params?.documentText
            ? stringToMcapBuffer(params.documentText)
            : ctx?.documentText
              ? stringToMcapBuffer(ctx.documentText)
              : null);
        if (!buf) return null;
        const doc = parseMcap(buf);
        const trace = extractTrajectoryTrace(doc);
        return {
          sampleCount: trace.time.length,
          signalNames: Object.keys(trace.signals),
        };
      },
    },
    {
      id: "extract_mcap_scenario",
      title: "Extract OpenSCENARIO from MCAP",
      description: "Mines ego and surrounding actor trajectories into ASAM OpenSCENARIO (.xosc).",
      category: "transform",
      execute: async (ctx, params?: { documentText?: string | undefined; buffer?: Uint8Array | undefined }) => {
        const buf =
          params?.buffer ??
          (params?.documentText
            ? stringToMcapBuffer(params.documentText)
            : ctx?.documentText
              ? stringToMcapBuffer(ctx.documentText)
              : null);
        if (!buf) return null;
        const doc = parseMcap(buf);
        const res = extractScenarioFromMcap(doc);
        return {
          egoName: res.egoName,
          actorNames: res.actorNames,
          xosc: res.xosc,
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

export default mcapLanguage;
