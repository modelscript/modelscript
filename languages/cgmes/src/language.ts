// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript ENTSO-E CGMES (IEC 61970 CIM) Language Definition.
 */

import { field, language, repeat, semanticToken, seq, xmlRules } from "@modelscript/dsl";
import { formatPowerFlowReport, solvePowerFlow } from "@modelscript/psse";
import { lintCgmesModel } from "./lints/index.js";
import { parseCgmesRdf } from "./parser/cgmes-rdf-parser.js";
import { cgmesToModelica } from "./projections/cgmes-to-modelica.js";
import { cgmesToPsse } from "./projections/cgmes-to-psse.js";
import { cgmesPolyglotConfig } from "./tgg/index.js";

export const cgmesLanguage = language({
  polyglot: cgmesPolyglotConfig,
  name: "cgmes",
  fileExtensions: [".cgmes", ".xml", ".rdf"],
  maturity: "beta",
  lsp: {
    fileExtensions: [".cgmes"],
  },

  ui: {
    toolbarButtons: [
      {
        id: "cgmesSolvePowerflow",
        label: "Solve AC Power Flow (CGMES)",
        shortLabel: "Solve AC",
        tooltip: "Solve AC Power Flow (CGMES)",
        icon: "zap",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        actionId: "cgmes_solve_powerflow",
      },
      {
        id: "cgmesToModelica",
        label: "Project CGMES to OpenIPSL Modelica",
        shortLabel: "Project CGMES",
        tooltip: "Project CGMES to OpenIPSL Modelica",
        icon: "export",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        actionId: "cgmes_to_modelica",
      },
      {
        id: "cgmesLint",
        label: "Lint CGMES Profile",
        shortLabel: "Lint CGMES",
        tooltip: "Lint CGMES Profile",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "cgmes_lint",
      },
    ],
  },
  actions: [
    {
      id: "cgmes_lint",
      title: "Lint CGMES Profile",
      description: "Validates ENTSO-E CGMES RDF/XML equipment, topology, and state variable constraints.",
      category: "verify",
      execute: async (ctx: { documentText?: string | undefined }, params?: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const model = parseCgmesRdf(text);
        return lintCgmesModel(model);
      },
    },
    {
      id: "cgmes_solve_powerflow",
      title: "Solve AC Power Flow (CGMES)",
      description: "Processes node-breaker topology and solves steady-state AC Newton-Raphson power flow.",
      category: "simulate",
      execute: async (ctx: { documentText?: string | undefined }, params?: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const model = parseCgmesRdf(text);
        const { psseCase } = cgmesToPsse(model);
        const sol = solvePowerFlow(psseCase);
        return {
          ...sol,
          reportText: formatPowerFlowReport(sol, "CGMES Grid Model"),
        };
      },
    },
    {
      id: "cgmes_to_modelica",
      title: "Project CGMES to OpenIPSL Modelica",
      description: "Synthesizes an OpenIPSL / Modelica transmission network model from CGMES RDF/XML.",
      category: "export",
      execute: async (ctx: { documentText?: string | undefined }, params?: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return "";
        const model = parseCgmesRdf(text);
        return cgmesToModelica(model);
      },
    },
  ],
  extras: ($) => [/[ \t\r\n]+/, $["COMMENT"]!, $["PROCESSING_INSTRUCTION"]!],
  rules: {
    ...xmlRules,
    TagHead: ($) =>
      seq("<", semanticToken("keyword", field("name", $["XmlName"]!)), repeat(field("attr", $["Attribute"]!))),
    CloseTag: ($) => seq("</", semanticToken("keyword", field("name", $["XmlName"]!)), ">"),
    Attribute: ($) =>
      seq(semanticToken("parameter", field("name", $["XmlName"]!)), "=", field("value", $["AttrValue"]!)),
    AttrValue: () => semanticToken("string", /"[^"<]*"|'[^'<]*'/),
    CData: () => semanticToken("string", /<!\[CDATA\[([^\]]|\][^\]]|\]\][^>])*\]\]>/),
    COMMENT: () => semanticToken("comment", /<!--([^-]|-[^-])*-->/),
    PROCESSING_INSTRUCTION: () => semanticToken("macro", /<\?([a-zA-Z_:][a-zA-Z0-9_.:-]*|\s)([^?]|\?[^>])*\?>/),
  },
});

export default cgmesLanguage;
