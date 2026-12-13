// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript Vector CAN / CAN-FD (.dbc) Language Definition.
 */

import { cardDeckRules, IOF_IRIS, language, semanticToken } from "@modelscript/dsl";
import { printArenaDAE } from "@modelscript/runtime";
import { lowerDbcToDae } from "./dae/dbc-to-dae.js";
import { canIndexCanDbc, indexCanDbcDocument } from "./indexing.js";
import { lintDbc } from "./lints/dbc-linter.js";
import { parseDbc } from "./parser/dbc-parser.js";
import { dbcToAutosarArxml } from "./projections/dbc-to-autosar.js";
import { dbcToModelica } from "./projections/dbc-to-modelica.js";
import { canDbcPolyglotConfig } from "./tgg/index.js";

export const canDbcLanguage = language({
  polyglot: canDbcPolyglotConfig,
  ontology: {
    classes: {
      DbcNode: IOF_IRIS.Component,
      ECU: IOF_IRIS.Component,
    },
    continuants: ["DbcMessage", "DbcSignal", "Message", "Signal"],
    qualities: ["DbcAttribute"],
  },
  name: "can-dbc",
  fileExtensions: [".dbc"],
  maturity: "beta",
  indexing: {
    indexFile: indexCanDbcDocument,
    canIndex: canIndexCanDbc,
  },
  lsp: {
    fileExtensions: [".dbc"],
  },
  ui: {
    toolbarButtons: [
      {
        id: "lintCanDbc",
        label: "Lint CAN DBC Database",
        shortLabel: "Lint DBC",
        tooltip: "Run M9601-M9610 semantic & bit-layout checks",
        icon: "shield-check",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        actionId: "lint_can_dbc",
      },
      {
        id: "lowerCanDbcDae",
        label: "Lower DBC to DAE Arena",
        shortLabel: "Lower DAE",
        tooltip: "Compile CAN signals to linear-memory DAEBuilder arena",
        icon: "stack",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 20,
        actionId: "lower_can_dbc_dae",
      },
      {
        id: "exportCanDbcArxml",
        label: "Export AUTOSAR ARXML",
        shortLabel: "To ARXML",
        tooltip: "Export CAN DBC communication matrix to AUTOSAR ARXML",
        icon: "download",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "export_can_dbc_arxml",
      },
      {
        id: "exportCanDbcModelica",
        label: "Export Modelica Signal Bus",
        shortLabel: "To Modelica",
        tooltip: "Export CAN DBC signals to Modelica 3.x model",
        icon: "code",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "export_can_dbc_modelica",
      },
    ],
  },
  actions: [
    {
      id: "lint_can_dbc",
      title: "Lint CAN DBC Database",
      description: "Checks CAN/CAN-FD DBC messages and signals for bit overlaps, DLC overflow, and ECU references.",
      category: "verify",
      execute: async (ctx, params?: { documentText?: string | undefined; filename?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const doc = parseDbc(text, params?.filename);
        return lintDbc(doc);
      },
    },
    {
      id: "lower_can_dbc_dae",
      title: "Lower CAN DBC to DAE Arena",
      description: "Lowers CAN DBC signal scaling equations into linear-memory DAEBuilder.",
      category: "transform",
      execute: async (ctx, params?: { documentText?: string | undefined; filename?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return { variableCount: 0, equationCount: 0, daeText: "" };
        const doc = parseDbc(text, params?.filename);
        const dae = lowerDbcToDae(doc);
        return {
          variableCount: dae.varCount,
          equationCount: dae.eqCount,
          daeText: printArenaDAE(dae),
        };
      },
    },
    {
      id: "export_can_dbc_arxml",
      title: "Export CAN DBC to AUTOSAR ARXML",
      description: "Converts CAN DBC frames and signals to AUTOSAR I-SIGNAL-I-PDU / I-SIGNAL ARXML.",
      category: "transform",
      execute: async (ctx, params?: { documentText?: string | undefined; filename?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const doc = parseDbc(text, params?.filename);
        return dbcToAutosarArxml(doc);
      },
    },
    {
      id: "export_can_dbc_modelica",
      title: "Export CAN DBC to Modelica",
      description: "Converts CAN DBC signals into a Modelica 3.x signal-bus model.",
      category: "transform",
      execute: async (ctx, params?: { documentText?: string | undefined; filename?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const doc = parseDbc(text, params?.filename);
        return dbcToModelica(doc);
      },
    },
  ],
  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],
  rules: {
    ...cardDeckRules,
    DeckNumber: () => semanticToken("number", /[-+]?[0-9]*\.?[0-9]+([eEdD][-+]?[0-9]+)?/),
    DeckString: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    DeckIdentifier: () => semanticToken("variable", /[A-Za-z_@!$][A-Za-z0-9_@!$.-]*/),
    DeckPunct: () => semanticToken("operator", /[,:;()[\]{}=+*<>~#%&$^|\\/?-]+/),
    Comment: () => semanticToken("comment", /(?:\/\/[^\r\n]*|\/\*([^*]|\*+[^*/])*\*+\/)/),
  },
});

export default canDbcLanguage;
