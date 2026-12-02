// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/lps — Language Definition for PipelineStudio (TGNET & TLNET).
 *
 * Provides language registration, LSP quick-actions (linter, steady hydraulics,
 * transient Euler simulation, line pack analysis, and SysML v2 projection).
 */

import { cardDeckRules, language, semanticToken } from "@modelscript/dsl";
import { registerBuiltInLpsLibrarySync } from "./catalog/library-package-adapter.js";
import { lintLpsModel } from "./lints/index.js";
import { parseLps } from "./parser/index.js";
import { lpsToSysml2 } from "./projections/lps-to-sysml2.js";
import { LinePackEngine } from "./solver/line-pack/line-pack-engine.js";
import { SteadyNetworkSolver } from "./solver/steady/steady-network-solver.js";
import { GasEulerDaeSolver } from "./solver/transient/gas-euler-dae.js";
import { lpsPolyglotConfig } from "./tgg/index.js";
import { PipelineVerifier } from "./verification/pipeline-verifier.js";

interface LpsActionContext {
  documentText?: string | undefined;
}

export const lpsLanguage = language({
  polyglot: lpsPolyglotConfig,
  name: "lps",
  fileExtensions: [".lps", ".tgx", ".tlx", ".tgn", ".tln", ".psg", ".psl"],
  maturity: "beta",
  lsp: {
    fileExtensions: [".lps", ".tgx", ".tlx", ".tgn", ".tln", ".psg", ".psl"],
    icons: {
      light: "./assets/lps/icon-light.png",
      dark: "./assets/lps/icon-dark.png",
    },
  },
  ui: {
    panels: [
      {
        id: "lpsEditor",
        viewType: "modelscript.lpsEditor",
        title: "LPS Pipeline Hydraulic Studio",
        shortTitle: "LPS Hydraulics",
        selector: ["*.lps", "*.lpsx"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/LpsPanel.tsx",
        artifactViewTypes: ["lps", "pipelinestudio"],
      },
    ],
    toolbarButtons: [
      {
        id: "autoLayout",
        label: "Auto-Layout Diagram",
        shortLabel: "Layout",
        tooltip: "Re-run automatic schematic layout on the current diagram",
        icon: "flowchart",
        views: ["diagram"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        command: "editor:autoLayout",
      },
      {
        id: "solveLpsSteady",
        label: "Solve Steady-State Hydraulics",
        shortLabel: "Solve",
        tooltip: "Solve Steady-State Hydraulics",
        icon: "play",
        views: ["diagram", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        actionId: "solve_lps_steady",
      },
      {
        id: "simulateLpsTransient",
        label: "Simulate Transient Dynamics (WASM)",
        shortLabel: "Simulate",
        tooltip: "Simulate Transient Dynamics (WASM)",
        icon: "graph",
        views: ["diagram", "simulation"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "simulate_lps_transient",
      },
      {
        id: "projectLpsSysml2",
        label: "Project to SysML v2 Architecture",
        shortLabel: "Project to",
        tooltip: "Project to SysML v2 Architecture",
        icon: "export",
        views: ["diagram", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "project_lps_sysml2",
      },
      {
        id: "lintLpsNetwork",
        label: "Lint PipelineStudio Network",
        shortLabel: "Lint",
        tooltip: "Lint PipelineStudio Network",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 50,
        actionId: "lint_lps_network",
      },
    ],
  },
  indexing: {
    indexFile(ctx) {
      const parsedModel = parseLps(ctx.text, ctx.uri);
      ctx.setParsedModel(parsedModel);

      const studyName = parsedModel.title || parsedModel.id || "PipelineStudy";
      const rootId = ctx.addSymbol(
        studyName,
        "Class",
        null,
        0,
        ctx.text.length,
        {
          type: parsedModel.type,
          nPipes: parsedModel.pipes.length,
          nNodes: parsedModel.nodes.length,
          nCompressors: parsedModel.compressors.length,
          nPumps: parsedModel.pumps.length,
        },
        {
          ruleName: "lps_study",
          namePath: studyName,
        },
      );

      for (const node of parsedModel.nodes) {
        ctx.addSymbol(
          node.name,
          "Field",
          rootId,
          0,
          0,
          { type: node.type, elevation: node.elevation, pressure: node.pressure },
          { ruleName: "lps_component", namePath: `${studyName}.${node.name}` },
        );
      }
      for (const pipe of parsedModel.pipes) {
        ctx.addSymbol(
          pipe.name,
          "Variable",
          rootId,
          0,
          0,
          { length: pipe.length, diameter: pipe.diameter, maop: pipe.maop },
          { ruleName: "lps_component", namePath: `${studyName}.${pipe.name}` },
        );
      }
      for (const comp of parsedModel.compressors) {
        ctx.addSymbol(
          comp.name,
          "Method",
          rootId,
          0,
          0,
          { type: comp.type, maxPower: comp.maxPower },
          { ruleName: "lps_component", namePath: `${studyName}.${comp.name}` },
        );
      }
      for (const pump of parsedModel.pumps) {
        ctx.addSymbol(
          pump.name,
          "Method",
          rootId,
          0,
          0,
          { maxPower: pump.maxPower },
          { ruleName: "lps_component", namePath: `${studyName}.${pump.name}` },
        );
      }
    },
  },

  actions: [
    {
      id: "lint_lps_network",
      title: "Lint PipelineStudio Network",
      description:
        "Checks MAOP integrity, compressor operating limits, delivery reachability, and hydrogen blending rules.",
      category: "query",
      ui: {
        editorTitle: {
          icon: "$(check)",
          group: "navigation@0",
        },
        explorerContextMenu: {
          group: "modelscript_run@0",
        },
        languageModelTool: {
          name: "lps_lint",
          displayName: "Lint PipelineStudio Network",
          modelDescription:
            "Lints a PipelineStudio .lps/.tgx model for MAOP violations, compressor surge, and delivery pressure deficits.",
        },
      },
      execute: async (ctx: LpsActionContext | undefined, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const model = parseLps(text);
        return lintLpsModel(model);
      },
    },
    {
      id: "solve_lps_steady",
      title: "Solve Steady-State Hydraulics",
      description: "Computes nodal pressures, branch flows, friction losses, and line pack.",
      category: "simulate",
      ui: {
        editorTitle: {
          icon: "$(play)",
          group: "navigation@1",
        },
        explorerContextMenu: {
          group: "modelscript_run@1",
        },
        languageModelTool: {
          name: "lps_solve_steady",
          displayName: "Solve Steady Hydraulics",
          modelDescription: "Solves steady-state pressures, mass flows, velocities, and line pack.",
        },
      },
      execute: async (ctx: LpsActionContext | undefined, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const model = parseLps(text);
        const steady = SteadyNetworkSolver.solve(model);
        const analysis = LinePackEngine.analyze(model, steady);
        const verification = PipelineVerifier.verifySteady(model, steady);
        return { steady, analysis, verification };
      },
    },
    {
      id: "simulate_lps_transient",
      title: "Simulate Transient Dynamics (WASM)",
      description: "Simulates 1D transient gas Euler dynamics and line pack pressure waves.",
      category: "simulate",
      ui: {
        editorTitle: {
          icon: "$(graph)",
          group: "navigation@2",
        },
        explorerContextMenu: {
          group: "modelscript_run@2",
        },
        languageModelTool: {
          name: "lps_simulate_transient",
          displayName: "Simulate Transient Dynamics",
          modelDescription: "Simulates transient gas dynamics across the pipeline network over time.",
        },
      },
      execute: async (
        ctx: LpsActionContext | undefined,
        params: { documentText?: string | undefined; duration?: number | undefined },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const model = parseLps(text);
        return GasEulerDaeSolver.simulate(model, { durationSeconds: params?.duration });
      },
    },
    {
      id: "project_lps_sysml2",
      title: "Project to SysML v2 Architecture",
      description: "Generates formal SysML v2 parts, ports, safety requirements, and operational state machines.",
      category: "query",
      ui: {
        editorTitle: {
          icon: "$(references)",
          group: "navigation@3",
        },
        explorerContextMenu: {
          group: "modelscript_run@3",
        },
        languageModelTool: {
          name: "lps_to_sysml2",
          displayName: "Project to SysML v2",
          modelDescription: "Translates PipelineStudio models into formal SysML v2 textual architecture.",
        },
      },
      execute: async (ctx: LpsActionContext | undefined, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return "";
        const model = parseLps(text);
        return lpsToSysml2(model);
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

export default lpsLanguage;

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInLpsLibrarySync();
