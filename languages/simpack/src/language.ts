// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInSimpackLibrarySync } from "./catalog/library-package-adapter.js";
import { simpackIndexing } from "./indexing.js";
import { simpackPolyglotConfig } from "./tgg/index.js";

/**
 * DSL language specification for SIMPACK multibody models (.spck, .sim, .mbs).
 */
export const simpackLanguage = language({
  polyglot: simpackPolyglotConfig,
  name: "simpack",
  fileExtensions: [".spck", ".sim", ".mbs"],
  maturity: "beta",
  indexing: simpackIndexing,
  lsp: {
    fileExtensions: [".spck", ".sim", ".mbs"],
  },
  ui: {
    panels: [
      {
        id: "simpackEditor",
        viewType: "modelscript.simpackEditor",
        title: "SIMPACK Multibody Dynamics Studio",
        shortTitle: "SIMPACK",
        selector: ["*.spck", "*.sim", "*.mbs"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/SimpackPanel.tsx",
        artifactViewTypes: ["simpack", "spck", "simpack-mbs"],
      },
    ],
    stencils: [
      {
        label: "Body ($B)",
        snippet:
          "body.id            = '$B_NewBody'\nbody.mass          = 1200.0\nbody.inertia       = [450.0, 1800.0, 1850.0]\n",
      },
      {
        label: "Force Element ($F)",
        snippet:
          "force.id           = '$F_PrimarySpring'\nforce.type         = 43\nforce.stiffness    = 1.2e6\nforce.damping      = 1.5e4\n",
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
    ],
  },
  diagram: {
    placement: {
      persistence: "sidecar",
    },
    mutations: {
      createNode: (_className: string, name: string) => `body ${name} ${name} 1.0 0.1 0.1 0.1`,
      createEdge: (source: string, target: string) => `joint ${source}_to_${target} revolute ${source} ${target}`,
    },
  },

  conflicts: ($) => [[$["GenericCard"]!, $["Identifier"]!]],

  extras: () => [/\s+/],

  rules: {
    Deck: ($) => repeat(choice($["CardStatement"]!, $["Comment"]!)),

    CardStatement: ($) => choice($["BodyCard"]!, $["MarkerCard"]!, $["JointCard"]!, $["GenericCard"]!),

    BodyCard: ($) =>
      seq(
        semanticToken("keyword", choice("body", "$body", "BODY", "$BODY")),
        field("id", semanticToken("class", $["Identifier"]!, ["declaration"])),
        field("name", semanticToken("variable", $["Identifier"]!)),
        field("mass", $["NumberLiteral"]!),
        repeat($["NumberLiteral"]!),
      ),

    MarkerCard: ($) =>
      seq(
        semanticToken("keyword", choice("marker", "$marker", "MARKER", "$MARKER")),
        field("id", semanticToken("property", $["Identifier"]!, ["declaration"])),
        field("body", semanticToken("class", $["Identifier"]!)),
        repeat($["NumberLiteral"]!),
      ),

    JointCard: ($) =>
      seq(
        semanticToken("keyword", choice("joint", "$joint", "JOINT", "$JOINT")),
        field("id", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        field("type", semanticToken("type", $["Identifier"]!)),
        field("from", semanticToken("property", $["Identifier"]!)),
        field("to", semanticToken("property", $["Identifier"]!)),
      ),

    GenericCard: ($) =>
      seq($["Identifier"]!, repeat(choice($["NumberLiteral"]!, $["Identifier"]!, $["StringLiteral"]!))),

    Identifier: () => semanticToken("variable", /[A-Za-z_$][A-Za-z0-9_:-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    Comment: () => semanticToken("comment", /(?:\$#.*|#.*|!.*|\/\/.*)/),
  },
});

export default simpackLanguage;

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInSimpackLibrarySync();
