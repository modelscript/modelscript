// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInGtSuiteLibrarySync } from "./catalog/library-package-adapter.js";
import { GtSuiteErrorCode } from "./lints/index.js";
import { parseGtmModel } from "./parser/gtm-parser.js";
import { gtsuitePolyglotConfig } from "./tgg/index.js";

/**
 * DSL language specification for Gamma Technologies GT-SUITE (.gtm, .gtd, .gtx, .gt).
 */
export const gtsuiteLanguage = language({
  polyglot: gtsuitePolyglotConfig,
  name: "gtsuite",
  fileExtensions: [".gtm", ".gtd", ".gtx", ".gt"],
  maturity: "beta",
  lsp: {
    fileExtensions: [".gtm", ".gtd", ".gtx", ".gt"],
  },
  ui: {
    panels: [
      {
        id: "gtsuiteEditor",
        viewType: "modelscript.gtsuiteEditor",
        title: "GT-SUITE Powertrain & Thermal Studio",
        shortTitle: "GT-SUITE",
        selector: ["*.gtm", "*.gtp"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/GtSuitePanel.tsx",
        artifactViewTypes: ["gtsuite", "gtm"],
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
  indexing: {
    indexFile(ctx) {
      const model = parseGtmModel(ctx.text);
      ctx.setParsedModel(model);

      const modelRootId = ctx.addSymbol(model.name, "Package", null, 0, ctx.text.length, undefined, {
        ruleName: "component",
        namePath: "name",
      });

      for (const comp of model.components) {
        const label = `${comp.id} [${comp.kind}]`;
        ctx.addSymbol(
          label,
          "Class",
          modelRootId,
          0,
          0,
          { id: comp.id, kind: comp.kind },
          {
            ruleName: "component",
            namePath: "name",
            aliases: [comp.id],
          },
        );
      }
    },
  },

  errorCodes: GtSuiteErrorCode,

  extras: ($) => [/\s+/, $["Comment"]!],

  rules: {
    Model: ($) =>
      seq(
        optional($["ModelHeader"]!),
        repeat(choice($["ComponentsSection"]!, $["ConnectionsSection"]!, $["MapSection"]!, $["SimulationSection"]!)),
      ),

    ModelHeader: ($) =>
      choice(
        seq(
          semanticToken("keyword", choice("MODEL", "NAME")),
          ":",
          field("name", semanticToken("namespace", $["Identifier"]!, ["declaration"])),
        ),
        seq(semanticToken("keyword", "SPEED"), ":", field("speed", $["NumberLiteral"]!)),
        seq(semanticToken("keyword", "LAMBDA"), ":", field("lambda", $["NumberLiteral"]!)),
      ),

    ComponentsSection: ($) =>
      seq(semanticToken("keyword", choice("COMPONENTS:", "COMPONENTS")), repeat($["ComponentDeclaration"]!)),

    ComponentDeclaration: ($) =>
      seq(
        field("id", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("kind", semanticToken("type", $["Identifier"]!)),
        optional(seq("(", repeat(choice($["AttributeAssignment"]!, ",")), ")")),
      ),

    AttributeAssignment: ($) =>
      seq(
        field("key", semanticToken("property", $["Identifier"]!)),
        semanticToken("operator", "="),
        field("value", choice($["NumberLiteral"]!, $["StringLiteral"]!, $["Identifier"]!)),
      ),

    ConnectionsSection: ($) =>
      seq(semanticToken("keyword", choice("CONNECTIONS:", "CONNECTIONS")), repeat($["ConnectionStatement"]!)),

    ConnectionStatement: ($) =>
      seq(
        field("fromComponent", $["Identifier"]!),
        ".",
        field("fromPort", semanticToken("property", $["Identifier"]!)),
        semanticToken("operator", choice("->", "=>", "TO")),
        field("toComponent", $["Identifier"]!),
        ".",
        field("toPort", semanticToken("property", $["Identifier"]!)),
      ),

    MapSection: ($) =>
      seq(
        semanticToken("keyword", choice("MAP:", "TABLE:")),
        field("mapId", semanticToken("function", $["Identifier"]!, ["declaration"])),
        repeat(choice($["NumberLiteral"]!, $["Identifier"]!)),
        semanticToken("keyword", choice("ENDMAP", "END")),
      ),

    SimulationSection: ($) =>
      seq(semanticToken("keyword", choice("SIMULATION:", "SETTINGS:")), repeat($["AttributeAssignment"]!)),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    Comment: () => semanticToken("comment", /(?:\/\/.*|\/\*([^*]|\*+[^*/])*\*+\/|#.*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInGtSuiteLibrarySync();
