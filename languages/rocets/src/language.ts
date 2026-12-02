// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable @typescript-eslint/no-non-null-assertion */

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInRocetsLibrarySync } from "./catalog/library-package-adapter.js";
import { rocetsIndexing } from "./indexing.js";
import { RocetsErrorCode } from "./lints/index.js";
import { rocetsPolyglotConfig } from "./tgg/index.js";

/**
 * DSL language specification for NASA ROCETS (.roc, .rct, .inp, .dat, .deck).
 */
export const rocetsLanguage = language({
  polyglot: rocetsPolyglotConfig,
  name: "rocets",
  fileExtensions: [".roc", ".rct", ".inp", ".dat", ".deck"],
  maturity: "beta",
  indexing: rocetsIndexing,
  lsp: {
    fileExtensions: [".roc", ".rct", ".inp", ".dat", ".deck"],
  },
  ui: {
    panels: [
      {
        id: "rocetsEditor",
        viewType: "modelscript.rocetsEditor",
        title: "ROCETS Propulsion Schematic & Balance Editor",
        shortTitle: "ROCETS",
        selector: ["*.roc", "*.deck"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/RocetsPanel.tsx",
        artifactViewTypes: ["rocets", "roc"],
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

  errorCodes: RocetsErrorCode,

  extras: ($) => [/[ \t\r\n]+/, semanticToken("comment", $["Comment"]!)],

  conflicts: ($) => [[$["Attribute"]!, $["Identifier"]!], [$["_OptPortFluid"]!]],

  rules: {
    Model: ($) =>
      seq(
        optional($["ModelHeader"]!),
        repeat(choice($["ComponentsSection"]!, $["ConnectionsSection"]!, $["PropsSection"]!, $["BalanceSection"]!)),
      ),

    ModelHeader: ($) =>
      choice(
        seq(
          semanticToken("keyword", choice("MODEL", "TITLE")),
          semanticToken("operator", ":"),
          field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        ),
        seq(
          semanticToken("keyword", "ENGINE"),
          semanticToken("operator", ":"),
          field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        ),
      ),

    ComponentsSection: ($) =>
      seq(
        semanticToken("keyword", choice("COMPONENTS:", "COMPONENTS", "MODULES:", "MODULES")),
        repeat($["ComponentDeclaration"]!),
      ),

    ComponentDeclaration: ($) =>
      seq(
        field("id", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        optional(seq(semanticToken("keyword", choice("TYPE", "MODULE")), semanticToken("operator", "="))),
        field("type", semanticToken("type", choice($["Identifier"]!, $["QualifiedType"]!))),
        repeat($["Attribute"]!),
      ),

    Attribute: ($) =>
      choice(
        seq(semanticToken("property", "TITLE"), semanticToken("operator", "="), $["StringLiteral"]!),
        seq(
          semanticToken("property", "FLUID"),
          semanticToken("operator", "="),
          semanticToken("enumMember", $["Identifier"]!),
        ),
        seq(semanticToken("property", "X"), semanticToken("operator", "="), $["NumberLiteral"]!),
        seq(semanticToken("property", "Y"), semanticToken("operator", "="), $["NumberLiteral"]!),
        seq(semanticToken("keyword", "PARAMS"), semanticToken("operator", ":"), repeat($["ParameterAssignment"]!)),
        seq(semanticToken("keyword", "XP"), semanticToken("operator", ":"), repeat($["ParameterAssignment"]!)),
        seq(semanticToken("keyword", "S0"), semanticToken("operator", ":"), repeat($["StateAssignment"]!)),
        seq(semanticToken("keyword", "PORTS"), semanticToken("operator", ":"), repeat($["PortDeclaration"]!)),
      ),

    ParameterAssignment: ($) =>
      seq(
        field("key", semanticToken("parameter", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", choice($["NumberLiteral"]!, $["StringLiteral"]!, $["ArrayLiteral"]!)),
      ),

    StateAssignment: ($) =>
      seq(
        field("state", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", $["NumberLiteral"]!),
      ),

    PortDeclaration: ($) =>
      seq(
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        optional(seq("(", semanticToken("keyword", choice("IN", "OUT", "BI")), ")")),
        $["_OptPortFluid"]!,
      ),

    _OptPortFluid: ($) =>
      optional(
        seq(
          semanticToken("property", "FLUID"),
          semanticToken("operator", "="),
          field("fluid", semanticToken("enumMember", $["Identifier"]!)),
        ),
      ),

    ConnectionsSection: ($) =>
      seq(
        semanticToken("keyword", choice("CONNECTIONS:", "CONNECTIONS", "STREAMS:", "STREAMS")),
        repeat($["ConnectionStatement"]!),
      ),

    ConnectionStatement: ($) =>
      seq(
        field("fromComponent", semanticToken("variable", $["Identifier"]!)),
        ".",
        field("fromPort", semanticToken("property", $["Identifier"]!)),
        semanticToken("operator", choice("->", "TO", "=>")),
        field("toComponent", semanticToken("variable", $["Identifier"]!)),
        ".",
        field("toPort", semanticToken("property", $["Identifier"]!)),
        optional(
          seq(
            semanticToken("property", "FLUID"),
            semanticToken("operator", "="),
            field("fluid", semanticToken("enumMember", $["Identifier"]!)),
          ),
        ),
      ),

    PropsSection: ($) =>
      seq(semanticToken("keyword", choice("PROPELLANTS:", "PROPS:", "FLUIDS:")), repeat($["PropellantDeclaration"]!)),

    PropellantDeclaration: ($) =>
      seq(
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken(
          "enumMember",
          choice("LOX", "LH2", "LCH4", "RP1", "GH2", "GOX", "COMBUSTION_GAS", "HELIUM", "NITROGEN"),
        ),
      ),

    BalanceSection: ($) =>
      seq(semanticToken("keyword", choice("BALANCE:", "CONTROL:", "DESIGN:")), repeat($["ParameterAssignment"]!)),

    QualifiedType: ($) =>
      seq(semanticToken("namespace", $["Identifier"]!), "/", semanticToken("type", $["Identifier"]!)),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    ArrayLiteral: ($) => seq("[", repeat(seq($["NumberLiteral"]!, optional(","))), "]"),
    Comment: () => semanticToken("comment", /(?:\/\/.*|\/\*([^*]|\*+[^*/])*\*+\/|#.*|\*.*|\$.*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInRocetsLibrarySync();
