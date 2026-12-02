// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInSimaLibrarySync } from "./catalog/library-package-adapter.js";
import { simaIndexing } from "./indexing.js";
import { SimaErrorCode } from "./lints/error-codes.js";
import { simaPolyglotConfig } from "./tgg/index.js";

/**
 * DSL language specification for SINTEF Ocean SIMO / RIFLEX and SIMA (.inp, .sima, .sys, .hyd).
 */
export const simaLanguage = language({
  polyglot: simaPolyglotConfig,
  name: "sima",
  fileExtensions: [".inp", ".sima", ".sys", ".hyd"],
  maturity: "experimental",
  indexing: simaIndexing,
  lsp: {
    fileExtensions: [".inp", ".sima", ".sys", ".hyd"],
  },
  ui: {
    panels: [
      {
        id: "simaEditor",
        viewType: "modelscript.simaEditor",
        title: "SIMA Offshore Marine Operations Studio",
        shortTitle: "SIMA",
        selector: ["*.sima", "*.stask"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/SimaPanel.tsx",
        artifactViewTypes: ["sima"],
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

  errorCodes: SimaErrorCode,

  conflicts: ($) => [[$["GenericCard"]!, $["Identifier"]!]],

  extras: () => [/\s+/],

  rules: {
    Deck: ($) => repeat(choice($["CardStatement"]!, $["Comment"]!)),

    CardStatement: ($) =>
      choice(
        $["SysCard"]!,
        $["BodyCard"]!,
        $["FairleadCard"]!,
        $["LineCard"]!,
        $["SegmentCard"]!,
        $["WaveCard"]!,
        $["WindCard"]!,
        $["CurrentCard"]!,
        $["TimeCard"]!,
        $["GenericCard"]!,
      ),

    SysCard: ($) =>
      seq(
        semanticToken("keyword", choice("SYS", "SYSTEM")),
        field("depth", $["NumberLiteral"]!),
        optional(seq(field("density", $["NumberLiteral"]!), optional(field("gravity", $["NumberLiteral"]!)))),
      ),

    BodyCard: ($) =>
      seq(
        semanticToken("keyword", choice("BODY", "VESSEL")),
        field("id", semanticToken("class", $["Identifier"]!, ["declaration"])),
        field("name", semanticToken("variable", $["Identifier"]!)),
        repeat($["NumberLiteral"]!),
      ),

    FairleadCard: ($) =>
      seq(
        semanticToken("keyword", choice("FAIRLEAD", "ATTACH")),
        field("id", semanticToken("property", $["Identifier"]!, ["declaration"])),
        field("vessel", semanticToken("class", $["Identifier"]!)),
        field("x", $["NumberLiteral"]!),
        field("y", $["NumberLiteral"]!),
        field("z", $["NumberLiteral"]!),
      ),

    LineCard: ($) =>
      seq(
        semanticToken("keyword", choice("LINE", "MOORING")),
        field("id", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        field("type", semanticToken("type", $["Identifier"]!)),
        field("fairlead", semanticToken("property", $["Identifier"]!)),
        field("anchorX", $["NumberLiteral"]!),
        field("anchorY", $["NumberLiteral"]!),
        field("anchorZ", $["NumberLiteral"]!),
      ),

    SegmentCard: ($) =>
      seq(
        semanticToken("keyword", choice("SEGM", "SEGMENT", "CRS")),
        field("typeRef", semanticToken("type", $["Identifier"]!)),
        repeat($["NumberLiteral"]!),
      ),

    WaveCard: ($) =>
      seq(
        semanticToken("keyword", "WAVE"),
        field("spectrum", semanticToken("enumMember", $["Identifier"]!)),
        field("hs", $["NumberLiteral"]!),
        field("tp", $["NumberLiteral"]!),
        repeat($["NumberLiteral"]!),
      ),

    WindCard: ($) =>
      seq(
        semanticToken("keyword", "WIND"),
        field("speed", $["NumberLiteral"]!),
        field("direction", $["NumberLiteral"]!),
      ),

    CurrentCard: ($) =>
      seq(
        semanticToken("keyword", choice("CURR", "CURRENT")),
        field("speed", $["NumberLiteral"]!),
        field("direction", $["NumberLiteral"]!),
      ),

    TimeCard: ($) =>
      seq(
        semanticToken("keyword", choice("TIME", "DYNMOD")),
        field("dt", $["NumberLiteral"]!),
        field("duration", $["NumberLiteral"]!),
      ),

    GenericCard: ($) =>
      seq($["Identifier"]!, repeat(choice($["NumberLiteral"]!, $["Identifier"]!, $["StringLiteral"]!))),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_:-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    Comment: () => semanticToken("comment", /(?:!.*|\*.*|#.*|\/\/.*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInSimaLibrarySync();
