// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInSimulinkLibrarySync } from "./catalog/library-package-adapter.js";
import { lowerSimulinkToDae } from "./dae/simulink-to-dae.js";
import { indexSimulinkFile } from "./indexing.js";
import { lintSimulinkModel } from "./lints/simulink-linters.js";
import { parseMdl } from "./parser/mdl-parser.js";
import { parseSlx } from "./parser/slx-parser.js";
import { simulinkToModelica } from "./projections/modelica.js";
import { simulinkPolyglotConfig } from "./tgg/simulink-rules.js";
import { synchronizeModelicaToSimulink } from "./tgg/simulink-sync.js";

/**
 * DSL language specification for MATLAB Simulink models (.slx, .mdl).
 */
export const simulinkLanguage = language({
  name: "simulink",
  fileExtensions: [".slx", ".mdl"],
  maturity: "beta",
  indexing: {
    indexFile: indexSimulinkFile,
  },
  lsp: {
    fileExtensions: [".slx", ".mdl"],
  },
  ui: {
    stencils: [
      { label: "Gain", snippet: 'Block { BlockType Gain Name "Gain_New" Gain "2.0" }\n' },
      { label: "Integrator", snippet: 'Block { BlockType Integrator Name "Integ_New" InitialCondition "0" }\n' },
      { label: "Sum", snippet: 'Block { BlockType Sum Name "Sum_New" Inputs "+-" }\n' },
      { label: "Step", snippet: 'Block { BlockType Step Name "Step_New" After "1.0" }\n' },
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
        id: "simulinkToModelica",
        label: "Project to Modelica 3.x",
        shortLabel: "Project to",
        tooltip: "Project to Modelica 3.x",
        icon: "export",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        actionId: "simulink_to_modelica",
      },
      {
        id: "simulinkToDae",
        label: "Lower to DAE Arena",
        shortLabel: "Lower to",
        tooltip: "Lower to DAE Arena",
        icon: "stack",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "simulink_to_dae",
      },
      {
        id: "simulinkSyncFromModelica",
        label: "Synchronize from Modelica 3.x",
        shortLabel: "Synchronize from",
        tooltip: "Synchronize from Modelica 3.x",
        icon: "sync",
        views: ["diagram", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "simulink_sync_from_modelica",
      },
      {
        id: "simulinkLint",
        label: "Lint Simulink Model",
        shortLabel: "Lint Simulink",
        tooltip: "Lint Simulink Model",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 50,
        actionId: "simulink_lint",
      },
    ],
  },

  extras: ($) => [/[ \t\r\n]+/, semanticToken("comment", $["Comment"]!)],

  rules: {
    Model: ($) =>
      repeat(choice($["ModelStatement"]!, $["BlockStatement"]!, $["LineStatement"]!, $["SystemStatement"]!)),

    ModelStatement: ($) =>
      seq(
        semanticToken("keyword", choice("Model", "model")),
        "{",
        repeat(choice($["SystemStatement"]!, $["BlockStatement"]!, $["LineStatement"]!, $["PropertyAssign"]!)),
        "}",
      ),

    SystemStatement: ($) =>
      seq(
        semanticToken("keyword", choice("System", "system")),
        "{",
        repeat(choice($["BlockStatement"]!, $["LineStatement"]!, $["PropertyAssign"]!)),
        "}",
      ),

    BlockStatement: ($) =>
      seq(
        semanticToken("keyword", choice("Block", "block")),
        "{",
        repeat(choice($["PropertyAssign"]!, $["BlockStatement"]!, $["LineStatement"]!)),
        "}",
      ),

    LineStatement: ($) =>
      seq(
        semanticToken("keyword", choice("Line", "line")),
        "{",
        repeat(choice($["PropertyAssign"]!, $["BranchStatement"]!)),
        "}",
      ),

    BranchStatement: ($) =>
      seq(semanticToken("keyword", choice("Branch", "branch")), "{", repeat($["PropertyAssign"]!), "}"),

    PropertyAssign: ($) =>
      seq(
        field("key", semanticToken("property", $["Identifier"]!)),
        field("value", choice($["StringLiteral"]!, $["NumberLiteral"]!, $["ArrayLiteral"]!, $["Identifier"]!)),
      ),

    ArrayLiteral: ($) =>
      seq("[", optional(seq($["NumberLiteral"]!, repeat(seq(optional(","), $["NumberLiteral"]!)))), "]"),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"/),
    NumberLiteral: () => semanticToken("number", /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/),
    Comment: () => semanticToken("comment", choice(/\/\/[^\n]*/, /#[^\n]*/)),
  },

  actions: [
    {
      id: "simulink_lint",
      title: "Lint Simulink Model",
      description: "Runs pre-flight control checks (algebraic loops, unconnected ports, missing initial conditions).",
      category: "verify",
      execute: async (context: { documentText?: string | undefined }) => {
        const text = context.documentText || "";
        const model = text.startsWith("PK") ? parseSlx(Buffer.from(text, "binary")) : parseMdl(text);
        const diagnostics = lintSimulinkModel(model);
        return { diagnosticsCount: diagnostics.length, diagnostics };
      },
    },
    {
      id: "simulink_to_modelica",
      title: "Project to Modelica 3.x",
      description: "Projects Simulink block diagram to Modelica.Blocks continuous and math library.",
      category: "export",
      execute: async (context: { documentText?: string | undefined }) => {
        const text = context.documentText || "";
        const model = text.startsWith("PK") ? parseSlx(Buffer.from(text, "binary")) : parseMdl(text);
        return simulinkToModelica(model);
      },
    },
    {
      id: "simulink_to_dae",
      title: "Lower to DAE Arena",
      description: "Lowers continuous control blocks and transfer functions directly to linear-memory DAEBuilder.",
      category: "transform",
      execute: async (context: { documentText?: string | undefined }) => {
        const text = context.documentText || "";
        const model = text.startsWith("PK") ? parseSlx(Buffer.from(text, "binary")) : parseMdl(text);
        const dae = lowerSimulinkToDae(model);
        return { varCount: dae.varCount, eqCount: dae.eqCount };
      },
    },
    {
      id: "simulink_sync_from_modelica",
      title: "Synchronize from Modelica 3.x",
      description: "Reconciles tuned parameters and topological changes from Modelica back into Simulink .mdl.",
      category: "transform",
      execute: async (context: {
        documentText?: string | undefined;
        modelicaText?: string | undefined;
        options?: Parameters<typeof synchronizeModelicaToSimulink>[2] | undefined;
      }) => {
        const originalText = context.documentText || "";
        const modifiedModelica = context.modelicaText || "";
        const options = context.options || {};
        return synchronizeModelicaToSimulink(originalText, modifiedModelica, options);
      },
    },
  ],

  polyglot: simulinkPolyglotConfig,
});

export default simulinkLanguage;

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInSimulinkLibrarySync();
