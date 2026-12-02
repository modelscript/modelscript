// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript Alternative Transients Program (ATP-EMTP) Language Definition.
 */

import { cardDeckRules, language, semanticToken } from "@modelscript/dsl";
import { simulateAtpCase } from "./analysis/transient-solver.js";
import { registerBuiltInAtpLibrarySync } from "./catalog/library-package-adapter.js";
import { lowerAtpToDae } from "./dae/atp-to-dae.js";
import { canIndexAtp, indexAtpDocument } from "./indexing.js";
import { lintAtpCase } from "./lints/index.js";
import { parseAtp } from "./parser/atp-parser.js";
import { writeAtp } from "./parser/atp-writer.js";
import { atpPolyglotConfig } from "./tgg/index.js";

export const atpLanguage = language({
  polyglot: atpPolyglotConfig,
  name: "atp",
  fileExtensions: [".atp", ".dat"],
  maturity: "beta",
  indexing: {
    indexFile: indexAtpDocument,
    canIndex: canIndexAtp,
  },
  lsp: {
    fileExtensions: [".atp", ".dat"],
  },

  ui: {
    toolbarButtons: [
      {
        id: "simulateAtpTransient",
        label: "Simulate Electromagnetic Transient (ATP)",
        shortLabel: "Simulate",
        tooltip: "Simulate Electromagnetic Transient (ATP)",
        icon: "pulse",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        actionId: "simulate_atp_transient",
      },
      {
        id: "lowerAtpDae",
        label: "Lower ATP Case to DAE Arena",
        shortLabel: "Lower ATP",
        tooltip: "Lower ATP Case to DAE Arena",
        icon: "stack",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 20,
        actionId: "lower_atp_dae",
      },
      {
        id: "exportAtpDeck",
        label: "Export ATP Card Deck",
        shortLabel: "Export ATP",
        tooltip: "Export ATP Card Deck",
        icon: "download",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 30,
        actionId: "export_atp_deck",
      },
      {
        id: "lintAtpDeck",
        label: "Lint ATP Card Deck",
        shortLabel: "Lint ATP",
        tooltip: "Lint ATP Card Deck",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "lint_atp_deck",
      },
    ],
  },
  actions: [
    {
      id: "simulate_atp_transient",
      title: "Simulate Electromagnetic Transient (ATP)",
      description: "Applies Dommel's companion-matrix trapezoidal integration to compute nodal voltage waveforms.",
      category: "simulate",
      ui: {
        editorTitle: {
          icon: "$(pulse)",
          group: "navigation@0",
        },
        languageModelTool: {
          name: "atp_simulate_transient",
          displayName: "Simulate ATP-EMTP Transient Response",
          modelDescription:
            "Runs Dommel trapezoidal integration on high-voltage electrical network deck, tracking residuals and convergence.",
        },
      },
      execute: async (ctx, params?: { documentText?: string | undefined; maxSteps?: number }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const atpCase = parseAtp(text);
        return simulateAtpCase(atpCase, { maxSteps: params?.maxSteps });
      },
    },
    {
      id: "lower_atp_dae",
      title: "Lower ATP Case to DAE Arena",
      description: "Compiles RLC network, switches, and sources into zero-GC linear memory DAEBuilder arena.",
      category: "transform",
      execute: async (ctx, params?: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return { variableCount: 0, equationCount: 0 };
        const atpCase = parseAtp(text);
        const dae = lowerAtpToDae(atpCase);
        return {
          variableCount: dae.varCount,
          equationCount: dae.eqCount,
        };
      },
    },
    {
      id: "lint_atp_deck",
      title: "Lint ATP Card Deck",
      description: "Validates simulation control parameters, branch non-negativity, and switch timing.",
      category: "verify",
      execute: async (ctx, params?: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const atpCase = parseAtp(text);
        return lintAtpCase(atpCase);
      },
    },
    {
      id: "export_atp_deck",
      title: "Export ATP Card Deck",
      description: "Serializes AtpCase into standard 80-column card deck format.",
      category: "transform",
      execute: async (ctx, params?: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const atpCase = parseAtp(text);
        return writeAtp(atpCase);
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

export default atpLanguage;

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInAtpLibrarySync();
