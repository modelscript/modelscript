// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable @typescript-eslint/no-non-null-assertion */

import { choice, field, language, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInAdamsLibrarySync } from "./catalog/library-package-adapter.js";
import { indexAdamsDocument } from "./indexing.js";
import { adamsPolyglotConfig } from "./tgg/index.js";

/**
 * DSL language specification for MSC Adams multibody models (.adm, .cmd, .acf).
 */
export const adamsLanguage = language({
  polyglot: adamsPolyglotConfig,
  name: "adams",
  fileExtensions: [".adm", ".cmd", ".acf"],
  maturity: "beta",
  word: ($) => $["Identifier"]!,
  extras: ($) => [/[ \t\r\n]+/, semanticToken("macro", "&"), $["Comment"]!],
  indexing: {
    indexFile: indexAdamsDocument,
  },
  lsp: {
    fileExtensions: [".adm", ".cmd", ".acf"],
  },
  diagram: {
    placement: {
      persistence: "sidecar",
    },
    mutations: {
      createNode: (_className: string, name: string) => `PART/${name}, MASS = 1.0, IP = 0.1, 0.1, 0.1`,
      createEdge: (source: string, target: string) =>
        `JOINT/${source}_to_${target}, REVOLUTE, I = ${source}, J = ${target}`,
    },
  },
  ui: {
    panels: [
      {
        id: "adamsEditor",
        viewType: "modelscript.adamsEditor",
        title: "MSC Adams Multibody Dynamics Studio",
        shortTitle: "Adams",
        selector: ["*.adm", "*.cmd", "*.acf"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/AdamsPanel.tsx",
        artifactViewTypes: ["adams", "adm"],
      },
    ],
    stencils: [
      { label: "Part", snippet: "PART/99, MASS = 12.5, CM = 9901, IP = 1.2, 1.2, 0.8\n" },
      { label: "Joint", snippet: "JOINT/99, REVOLUTE, I = 101, J = 201\n" },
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

  rules: {
    Deck: ($) => repeat($["CardStatement"]!),

    CardStatement: ($) =>
      choice(
        $["PartCard"]!,
        $["MarkerCard"]!,
        $["JointCard"]!,
        $["ForceCard"]!,
        $["MotionCard"]!,
        $["SimulateCard"]!,
        $["GenericCard"]!,
        $["EndCard"]!,
      ),

    PartCard: ($) =>
      seq(
        $["PartHeader"]!,
        field("id", choice($["NumberLiteral"]!, semanticToken("class", $["Identifier"]!, ["declaration"]))),
        repeat($["CardArg"]!),
      ),

    MarkerCard: ($) =>
      seq(
        $["MarkerHeader"]!,
        field("id", choice($["NumberLiteral"]!, semanticToken("property", $["Identifier"]!, ["declaration"]))),
        repeat($["CardArg"]!),
      ),

    JointCard: ($) =>
      seq(
        $["JointHeader"]!,
        field("id", choice($["NumberLiteral"]!, semanticToken("variable", $["Identifier"]!, ["declaration"]))),
        repeat($["CardArg"]!),
      ),

    ForceCard: ($) =>
      seq(
        $["ForceHeader"]!,
        field("id", choice($["NumberLiteral"]!, semanticToken("variable", $["Identifier"]!, ["declaration"]))),
        repeat($["CardArg"]!),
      ),

    MotionCard: ($) =>
      seq(
        $["MotionHeader"]!,
        field("id", choice($["NumberLiteral"]!, semanticToken("variable", $["Identifier"]!, ["declaration"]))),
        repeat($["CardArg"]!),
      ),

    SimulateCard: ($) =>
      seq($["SimulateHeader"]!, field("type", semanticToken("keyword", $["Identifier"]!)), repeat($["CardArg"]!)),

    GenericCard: ($) => seq($["GenericHeader"]!, repeat($["CardArg"]!)),

    EndCard: () => semanticToken("keyword", choice("END", "end")),

    CardArg: ($) =>
      choice(
        ",",
        semanticToken("operator", choice("=", "+", "-", "*", "/", "^")),
        seq(semanticToken("keyword", choice("END", "end")), semanticToken("operator", "=")),
        $["ParenExpr"]!,
        $["Identifier"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
      ),

    ParenExpr: ($) => seq("(", repeat($["CardArg"]!), ")"),

    PartHeader: () => semanticToken("keyword", /(?:PART|part)\//),
    MarkerHeader: () => semanticToken("keyword", /(?:MARKER|marker)\//),
    JointHeader: () => semanticToken("keyword", /(?:JOINT|joint)\//),
    ForceHeader: () =>
      semanticToken(
        "keyword",
        /(?:SPRINGDAMPER|springdamper|SFORCE|sforce|VFORCE|vforce|GFORCE|gforce|BUSHING|bushing)\//,
      ),
    MotionHeader: () => semanticToken("keyword", /(?:MOTION|motion)\//),
    SimulateHeader: () => semanticToken("keyword", /(?:SIMULATE|simulate)\//),
    GenericHeader: () => semanticToken("keyword", /[A-Za-z_][A-Za-z0-9_.:]*\//),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.:]*/),
    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[dD]?/),
    StringLiteral: () => semanticToken("string", /"[^"\\\r\n]*(?:\\.[^"\\\r\n]*)*"|'[^'\\\r\n]*(?:\\.[^'\\\r\n]*)*'/),
    Comment: () => semanticToken("comment", /(?:!|\$|\/\/)[^\r\n]*/),
  },
});

export default adamsLanguage;

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInAdamsLibrarySync();
