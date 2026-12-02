// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/olga — Language Definition for OLGA Multiphase Flow (.opi).
 *
 * Provides language registration, LSP quick-actions (linter, in-WASM drift-flux simulator,
 * SysML v2 projection, and flow assurance verification), and polyglot TGG rules.
 */

import {
  choice,
  def,
  language,
  optional,
  repeat,
  semanticToken,
  seq,
  type ActionExecutionContext,
  type QueryDB,
  type SymbolEntry,
  type SymbolId,
} from "@modelscript/dsl";
import { registerBuiltInOlgaLibrarySync } from "./catalog/library-package-adapter.js";
import { indexOlgaFile } from "./indexing.js";
import { lintOlgaModel } from "./lints/index.js";
import { parseOlga, serializeKeyDeck } from "./parser/index.js";
import { olgaToSysml2 } from "./projections/olga-to-sysml2.js";
import { simulateDriftFlux } from "./solver/drift-flux-dae.js";
import { olgaPolyglotConfig } from "./tgg/index.js";
import { verifyFlowAssuranceTrajectory } from "./verification/flow-assurance-verifier.js";

export const olgaLanguage = language({
  name: "olga",
  fileExtensions: [".opi", ".olga", ".key", ".genkey", ".inp"],
  maturity: "beta",
  indexing: {
    indexFile: indexOlgaFile,
    canIndex: (uri, text) => {
      const lower = uri.toLowerCase();
      if (lower.endsWith(".opi") || lower.endsWith(".olga") || lower.endsWith(".key") || lower.endsWith(".genkey")) {
        return true;
      }
      return Boolean(
        text &&
        (text.includes("<Flowpath") ||
          text.includes("FLOWPATH") ||
          text.includes("CASE TITLE") ||
          text.includes("FILES TABLE")),
      );
    },
  },
  lsp: {
    fileExtensions: [".opi", ".olga", ".key", ".genkey", ".inp"],
    icons: {
      light: "./assets/olga/icon-light.png",
      dark: "./assets/olga/icon-dark.png",
    },
  },
  ui: {
    panels: [
      {
        id: "olgaEditor",
        viewType: "modelscript.olgaEditor",
        title: "OLGA Multiphase Flow Assurance Editor",
        shortTitle: "Flow Assurance",
        selector: ["*.opi", "*.key", "*.genkey", "*.tpl", "*.ppl"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/OlgaPanel.tsx",
        artifactViewTypes: ["olga", "opi", "olga-flow"],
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
        id: "simulateDriftFlux",
        label: "Simulate 1D Drift-Flux (WASM)",
        shortLabel: "Simulate 1D",
        tooltip: "Simulate 1D Drift-Flux (WASM)",
        icon: "play",
        views: ["diagram", "simulation"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        actionId: "simulate_drift_flux",
      },
      {
        id: "verifyFlowAssurance",
        label: "Verify Flow Assurance Limits",
        shortLabel: "Verify Flow",
        tooltip: "Verify Flow Assurance Limits",
        icon: "shield-check",
        views: ["diagram", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "verify_flow_assurance",
      },
      {
        id: "projectToSysml2",
        label: "Project to SysML v2",
        shortLabel: "Project to",
        tooltip: "Project to SysML v2",
        icon: "file-code",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "project_to_sysml2",
      },
      {
        id: "exportOlgaKeyDeck",
        label: "Export OLGA Keyword Deck (.genkey)",
        shortLabel: "Export OLGA",
        tooltip: "Export OLGA Keyword Deck (.genkey)",
        icon: "download",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 50,
        actionId: "export_olga_key_deck",
      },
      {
        id: "lintOlgaCase",
        label: "Lint OLGA Multiphase Case",
        shortLabel: "Lint OLGA",
        tooltip: "Lint OLGA Multiphase Case",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 60,
        actionId: "lint_olga_case",
      },
    ],
  },

  actions: [
    {
      id: "lint_olga_case",
      title: "Lint OLGA Multiphase Case",
      description: "Checks CFL numerical stability, boundary completeness, and physical pipe bounds.",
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
          name: "olga_lint",
          displayName: "Lint OLGA Case",
          modelDescription: "Lints an OLGA .opi project for CFL violations, invalid geometry, and missing boundaries.",
        },
      },
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const model = parseOlga(text);
        return lintOlgaModel(model);
      },
    },
    {
      id: "simulate_drift_flux",
      title: "Simulate 1D Drift-Flux (WASM)",
      description:
        "Executes in-WASM transient multiphase simulation solving gas/liquid mass, mixture momentum, and energy.",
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
          name: "olga_simulate_drift_flux",
          displayName: "Simulate 1D Drift-Flux",
          modelDescription: "Runs in-WASM 1D Drift-Flux multiphase simulation on an OLGA case (.opi or .key).",
        },
      },
      execute: async (
        ctx: ActionExecutionContext,
        params: { documentText?: string | undefined; durationSeconds?: number },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const model = parseOlga(text);
        return simulateDriftFlux(model, { durationSeconds: params?.durationSeconds });
      },
    },
    {
      id: "project_to_sysml2",
      title: "Project to SysML v2",
      description: "Projects the OLGA pipeline into SysML v2 requirements, parts, and operational state machine.",
      category: "transform",
      ui: {
        editorTitle: {
          icon: "$(file-code)",
          group: "navigation@2",
        },
        languageModelTool: {
          name: "olga_project_sysml2",
          displayName: "Project OLGA to SysML v2",
          modelDescription:
            "Generates SysML v2 requirement contracts and state machine operating procedures from OLGA case.",
        },
      },
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return "";
        const model = parseOlga(text);
        return olgaToSysml2(model);
      },
    },
    {
      id: "verify_flow_assurance",
      title: "Verify Flow Assurance Limits",
      description: "Simulates the network and verifies hydrate subcooling, slug catcher surge volume, and MAOP limits.",
      category: "verify",
      ui: {
        editorTitle: {
          icon: "$(shield)",
          group: "navigation@3",
        },
        languageModelTool: {
          name: "olga_verify_flow_assurance",
          displayName: "Verify Flow Assurance Constraints",
          modelDescription: "Simulates OLGA case and checks against formal SysML v2 hydrate, surge, and MAOP limits.",
        },
      },
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const model = parseOlga(text);
        const trajectory = simulateDriftFlux(model);
        return verifyFlowAssuranceTrajectory(trajectory);
      },
    },
    {
      id: "export_olga_key_deck",
      title: "Export OLGA Keyword Deck (.genkey)",
      description: "Exports the OLGA model to a standard OLGA keyword deck (.key / .genkey).",
      category: "export",
      ui: {
        editorTitle: {
          icon: "$(output)",
          group: "navigation@4",
        },
        languageModelTool: {
          name: "olga_export_key_deck",
          displayName: "Export OLGA Keyword Deck",
          modelDescription: "Serializes the OLGA pipeline into standard OLGA keyword deck format (.genkey).",
        },
      },
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return "";
        const model = parseOlga(text);
        return serializeKeyDeck(model);
      },
    },
  ],

  polyglot: olgaPolyglotConfig,

  primitives: {
    lineComment: "<!--",
  },

  extras: ($) => [
    /[ \t\r\n]+/,
    semanticToken("comment", $["COMMENT"]!),
    semanticToken("comment", $["LINE_COMMENT"]!),
    semanticToken("macro", $["PROCESSING_INSTRUCTION"]!),
  ],

  rules: {
    SourceFile: ($) =>
      def({
        syntax: repeat(choice($["XmlElement"]!, $["KeyStatement"]!)),
        symbol: () => ({
          kind: "Class",
          name: "OlgaCase",
        }),
        queries: {
          instantiate: (db: QueryDB, self: SymbolEntry): SymbolId[] => {
            return db.childrenOf(self.id).map((c) => c.id);
          },
        },
      }),

    KeyStatement: ($) =>
      choice(
        seq(
          semanticToken("keyword", $["IDENT"]!),
          choice(
            seq($["STRING"]!, optional(seq(optional(","), $["KeyParam"]!, repeat(seq(",", $["KeyParam"]!))))),
            seq($["KeyParam"]!, repeat(seq(",", $["KeyParam"]!))),
          ),
        ),
        semanticToken("keyword", choice("END", "ENDCASE", "end", "endcase")),
      ),

    KeyParam: ($) => seq(semanticToken("parameter", $["IDENT"]!), semanticToken("operator", "="), $["KeyValue"]!),

    KeyValue: ($) =>
      choice(
        seq($["NUMBER"]!, optional($["UnitSpec"]!)),
        $["STRING"]!,
        $["IDENT"]!,
        seq("(", $["KeyTupleItem"]!, repeat(seq(",", $["KeyTupleItem"]!)), ")"),
      ),

    KeyTupleItem: ($) => choice(seq($["NUMBER"]!, optional($["UnitSpec"]!)), $["STRING"]!, $["IDENT"]!),

    UnitSpec: ($) =>
      choice(
        semanticToken("type", "%"),
        seq(
          semanticToken("type", $["IDENT"]!),
          optional(
            seq(
              semanticToken("operator", "/"),
              semanticToken("type", $["IDENT"]!),
              optional(seq(semanticToken("operator", "-"), semanticToken("type", $["IDENT"]!))),
            ),
          ),
        ),
      ),

    XmlElement: ($) =>
      choice(
        $["FlowpathElement"]!,
        $["ValveElement"]!,
        $["NodeElement"]!,
        seq(
          "<",
          semanticToken("keyword", $["IDENT"]!),
          repeat(seq(semanticToken("parameter", $["IDENT"]!), semanticToken("operator", "="), $["STRING"]!)),
          choice(
            "/>",
            seq(">", repeat(choice($["XmlElement"]!, $["XmlText"]!)), "</", semanticToken("keyword", $["IDENT"]!), ">"),
          ),
        ),
      ),

    FlowpathElement: ($) =>
      seq(
        "<",
        semanticToken("keyword", choice("Flowpath", "FLOWPATH")),
        repeat(seq(semanticToken("parameter", $["IDENT"]!), semanticToken("operator", "="), $["STRING"]!)),
        choice(
          "/>",
          seq(
            ">",
            repeat(choice($["XmlElement"]!, $["XmlText"]!)),
            "</",
            semanticToken("keyword", choice("Flowpath", "FLOWPATH")),
            ">",
          ),
        ),
      ),

    ValveElement: ($) =>
      seq(
        "<",
        semanticToken("keyword", choice("Valve", "VALVE")),
        repeat(seq(semanticToken("parameter", $["IDENT"]!), semanticToken("operator", "="), $["STRING"]!)),
        choice(
          "/>",
          seq(
            ">",
            repeat(choice($["XmlElement"]!, $["XmlText"]!)),
            "</",
            semanticToken("keyword", choice("Valve", "VALVE")),
            ">",
          ),
        ),
      ),

    NodeElement: ($) =>
      seq(
        "<",
        semanticToken("keyword", choice("Node", "NODE")),
        repeat(seq(semanticToken("parameter", $["IDENT"]!), semanticToken("operator", "="), $["STRING"]!)),
        choice(
          "/>",
          seq(
            ">",
            repeat(choice($["XmlElement"]!, $["XmlText"]!)),
            "</",
            semanticToken("keyword", choice("Node", "NODE")),
            ">",
          ),
        ),
      ),

    XmlText: ($) =>
      choice($["TEXT_CHUNK"]!, $["IDENT"]!, $["NUMBER"]!, $["STRING"]!, "=", ">", "/>", "/", ",", "(", ")", "%"),

    IDENT: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_:-]*/),
    NUMBER: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    STRING: () => semanticToken("string", /"[^"]*"|'[^']*'/),
    TEXT_CHUNK: () => /[^<>"'=/\s(),%]+/,
    LINE_COMMENT: () => semanticToken("comment", /![^\r\n]*/),
    COMMENT: () => semanticToken("comment", /<!--([^-]|-[^-]|--[^>])*-->/),
    PROCESSING_INSTRUCTION: () => semanticToken("macro", /<\?([^?]|\?[^>])*\?>/),
  },
});

export default olgaLanguage;

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInOlgaLibrarySync();
