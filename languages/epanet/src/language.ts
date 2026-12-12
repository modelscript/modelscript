// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Language Definition.
 *
 * Registers US EPA EPANET (.inp) hydraulic network file extensions,
 * pre-flight linter diagnostics, Todini GGM solver, DAE lowering, and Modelica export.
 */

import {
  buildSectionTabularConfigs,
  choice,
  iniSectionRules,
  language,
  semanticToken,
  token,
  type ActionExecutionContext,
} from "@modelscript/dsl";
import { lowerEpanetToDae } from "./dae/epanet-to-dae.js";
import { canIndexEpanet, indexEpanetDocument } from "./indexing.js";
import { lintEpanet } from "./lints/rules.js";
import { EPANET_SECTIONS, parseInp } from "./parser/index.js";
import { epanetToModelica } from "./projections/epanet-to-modelica.js";
import { solveExtendedPeriod } from "./solver/extended-period-solver.js";
import { solveHydraulics } from "./solver/todini-ggm.js";
import { epanetPolyglotConfig } from "./tgg/index.js";

export const epanetLanguage = language({
  polyglot: epanetPolyglotConfig,
  name: "epanet",
  fileExtensions: [".epanet", ".epanet.inp", ".inp", ".net"],
  maturity: "beta",
  sections: EPANET_SECTIONS,
  tabular: buildSectionTabularConfigs(EPANET_SECTIONS),
  properties: {
    entities: {
      IniRecord: {
        title: "EPANET Network Element",
        tabs: [
          {
            id: "general",
            label: "Parameters",
            groups: [
              {
                id: "attributes",
                label: "Attributes",
                fields: [
                  { key: "id", label: "ID", kind: "string", readOnly: true },
                  { key: "elevation", label: "Elevation", kind: "number", unit: "m" },
                  { key: "demand", label: "Base Demand", kind: "number" },
                  { key: "length", label: "Length", kind: "number", unit: "m" },
                  { key: "diameter", label: "Diameter", kind: "number", unit: "mm" },
                  { key: "roughness", label: "Roughness C", kind: "number" },
                  { key: "status", label: "Status", kind: "choice", choices: ["OPEN", "CLOSED", "CV"] },
                ],
              },
            ],
          },
        ],
      },
    },
  },
  extras: ($) => [/[ \t\r\n]+/, $["IniComment"]!],
  indexing: {
    indexFile: indexEpanetDocument,
    canIndex: canIndexEpanet,
  },
  lsp: {
    fileExtensions: [".epanet", ".epanet.inp", ".inp", ".net"],
    folding: ["IniSectionHeader"],
    outline: ["IniSectionHeader"],
  },
  ui: {
    panels: [
      {
        id: "epanetEditor",
        viewType: "modelscript.epanetEditor",
        title: "EPANET Water Network Studio",
        shortTitle: "EPANET",
        selector: ["*.epanet", "*.epanet.inp", "*.inp", "*.net"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/EpanetPanel.tsx",
        artifactViewTypes: ["epanet"],
      },
    ],
    simulationCards: [
      {
        id: "water-compliance",
        title: "Water Utility Compliance (AWIA / AWWA M36 / LCRI)",
        entry: "./src/ui/WaterComplianceCard.tsx",
      },
    ],
    toolbarButtons: [
      {
        id: "solveHydraulics",
        label: "Solve Hydraulic Network",
        shortLabel: "Solve",
        tooltip: "Run EPANET hydraulic and water-quality solver",
        icon: "pulse",
        views: ["diagram", "inspector"],
        targets: ["editor", "vscode"],
        placement: "primary",
        order: 10,
        actionId: "epanet_solve",
      },
      {
        id: "epanetLint",
        label: "Validate Water Network Topology",
        tooltip: "Check EPANET network for disconnected nodes and invalid curves",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor", "vscode"],
        placement: "overflow",
        order: 20,
        actionId: "epanet_lint",
      },
      {
        id: "epanetToModelica",
        label: "Export to Modelica Fluid Model",
        tooltip: "Project this EPANET network into a Modelica fluid system",
        icon: "file-code",
        views: ["code", "inspector"],
        targets: ["editor", "vscode"],
        placement: "overflow",
        order: 30,
        actionId: "epanet_to_modelica",
      },
      {
        id: "lowerDae",
        label: "Lower EPANET to DAE Arena",
        shortLabel: "DAE",
        tooltip: "Lower EPANET to DAE Arena",
        icon: "stack",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "epanet_to_dae",
      },
    ],
  },
  rules: {
    ...iniSectionRules,
    IniIdentifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_./:-]*/),
    IniNumber: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    IniString: () => semanticToken("string", choice(/"[^"\r\n]*"/, /'[^'\r\n]*'/)),
    IniSymbol: () => token(/[^\s[\]=;#]+/),
    IniComment: () => semanticToken("comment", token(/[;#][^\r\n]*/)),
  },

  actions: [
    {
      id: "epanet_lint",
      title: "Lint EPANET Hydraulic Network",
      description: "Runs pre-flight isolated node, pipe geometry, and pump curve monotonicity checks.",
      category: "verify",
      execute: async (context: ActionExecutionContext) => {
        const text = context.documentText || "";
        const net = parseInp(text);
        return lintEpanet(net);
      },
    },
    {
      id: "epanet_solve",
      title: "Solve Network Hydraulics (Todini GGM / EPS)",
      description:
        "Computes steady-state or extended-period (EPS) junction pressures, tank levels, and pipe flows via Todini Global Gradient Algorithm.",
      category: "simulate",
      execute: async (context: ActionExecutionContext) => {
        const text = context.documentText || "";
        const net = parseInp(text);
        const isEps =
          (net.options.durationHours ?? 0) > 0 ||
          net.patterns.length > 0 ||
          (net.controls?.length ?? 0) > 0 ||
          (net.rules?.length ?? 0) > 0;
        if (isEps) {
          const eps = solveExtendedPeriod(net);
          const time = eps.steps.map((s) => s.timeHours);
          const sumMap = (m: Map<string, number>) => {
            let sum = 0;
            for (const v of m.values()) sum += v;
            return sum;
          };
          const series: Record<string, number[]> = {
            TotalDelivery_Lps: eps.steps.map((s) => sumMap(s.nodeDemands)),
            PumpEnergy_kW: eps.steps.map((s) => sumMap(s.pumpPowersKw)),
          };
          for (const t of net.tanks) {
            series[`Tank_${t.id}_Level_m`] = eps.steps.map((s) => s.tankLevels.get(t.id) ?? t.initLevel);
          }
          const sortedJunc = [...net.junctions].sort((a, b) => a.elevation - b.elevation);
          const sampleJunc =
            sortedJunc.length <= 6
              ? sortedJunc
              : [
                  sortedJunc[0]!,
                  sortedJunc[Math.floor(sortedJunc.length * 0.25)]!,
                  sortedJunc[Math.floor(sortedJunc.length * 0.5)]!,
                  sortedJunc[Math.floor(sortedJunc.length * 0.75)]!,
                  sortedJunc[sortedJunc.length - 1]!,
                ];
          for (const j of sampleJunc) {
            series[`P_${j.id}_m`] = eps.steps.map((s) => s.nodePressures.get(j.id) ?? 0);
          }
          for (const pu of net.pumps.slice(0, 4)) {
            series[`Q_${pu.id}_Lps`] = eps.steps.map((s) => s.linkFlows.get(pu.id) ?? 0);
          }
          return {
            converged: true,
            time,
            series,
            stepCount: eps.steps.length,
            totalEnergyKwh: eps.totalEnergyKwh,
            minSystemPressure: eps.minSystemPressure,
            maxSystemPressure: eps.maxSystemPressure,
          };
        }
        const res = solveHydraulics(net);
        return {
          converged: res.converged,
          iterations: res.iterations,
          maxFlowChange: res.maxFlowChange,
          nodePressures: Object.fromEntries(res.nodePressures),
          linkFlows: Object.fromEntries(res.linkFlows),
        };
      },
    },
    {
      id: "epanet_to_dae",
      title: "Lower EPANET to DAE Arena",
      description: "Generates hydraulic pressure head and flow balance equations in ModelScript linear memory.",
      category: "transform",
      execute: async (context: ActionExecutionContext) => {
        const text = context.documentText || "";
        const net = parseInp(text);
        const arena = lowerEpanetToDae(net);
        return {
          variableCount: arena.getVarCount(),
          equationCount: arena.getEqCount(),
        };
      },
    },
    {
      id: "epanet_to_modelica",
      title: "Export to Modelica.Fluid Hydraulic Model",
      description: "Translates EPANET reservoirs, pipes, and demands into Modelica.Fluid network components.",
      category: "export",
      execute: async (context: ActionExecutionContext) => {
        const text = context.documentText || "";
        const net = parseInp(text);
        return epanetToModelica(net);
      },
    },
  ],
});
