// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { lowerUsdToDae } from "./dae/usd-to-dae.js";
import { indexUsdFile } from "./indexing.js";
import { lintUsdStage } from "./lints/index.js";
import { parseUsd } from "./parser/index.js";
import { usdPolyglotConfig } from "./tgg/index.js";

/**
 * DSL language specification for OpenUSD (.usd, .usda, .usdc, .usdz) scene description.
 */
export const usdLanguage = language({
  polyglot: usdPolyglotConfig,
  name: "usd",
  fileExtensions: [".usd", ".usda", ".usdc", ".usdz"],
  maturity: "beta",
  indexing: {
    indexFile: indexUsdFile,
  },
  lsp: {
    fileExtensions: [".usd", ".usda", ".usdc", ".usdz"],
  },
  ui: {
    panels: [
      {
        id: "usdEditor",
        viewType: "modelscript.usdEditor",
        title: "OpenUSD Stage & UsdPhysics Inspector",
        shortTitle: "OpenUSD",
        selector: ["*.usd", "*.usda", "*.usdc", "*.usdz"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/UsdPanel.tsx",
        artifactViewTypes: ["usd", "usda", "usd-scene"],
      },
    ],
    toolbarButtons: [
      {
        id: "usdToDae",
        label: "Lower UsdPhysics Stage to DAE",
        shortLabel: "Lower UsdPhysics",
        tooltip: "Lower UsdPhysics Stage to DAE",
        icon: "stack",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 10,
        actionId: "usd_to_dae",
      },
      {
        id: "usdLint",
        label: "Lint OpenUSD Stage",
        shortLabel: "Lint OpenUSD",
        tooltip: "Lint OpenUSD Stage",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 20,
        actionId: "usd_lint",
      },
    ],
  },

  actions: [
    {
      id: "usd_lint",
      title: "Lint OpenUSD Stage",
      description: "Validates OpenUSD UsdPhysics rigid bodies, joints, mass tensors, and scene hierarchy.",
      category: "verify",
      execute: async (ctx: { documentText?: string | undefined }, params?: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const stage = parseUsd(text);
        return lintUsdStage(stage);
      },
    },
    {
      id: "usd_to_dae",
      title: "Lower UsdPhysics Stage to DAE",
      description:
        "Lowers OpenUSD UsdPhysics rigid bodies and joints into ModelScript's linear-memory DAEBuilder arena.",
      category: "transform",
      execute: async (ctx: { documentText?: string | undefined }, params?: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const stage = parseUsd(text);
        const dae = lowerUsdToDae(stage);
        return {
          modelName: stage.metadata.defaultPrim || "UsdPhysicsStage",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
  ],

  extras: () => [/\s+/],

  rules: {
    Stage: ($) =>
      seq(
        optional($["Header"]!),
        optional(seq("(", repeat(choice($["MetadataItem"]!, $["Comment"]!)), ")")),
        repeat(choice($["PrimDef"]!, $["Comment"]!, $["MetadataAssignment"]!)),
      ),

    Header: () => semanticToken("macro", /#usda\s+[0-9]+\.[0-9]+/),

    MetadataAssignment: ($) =>
      seq(
        semanticToken("property", $["Identifier"]!),
        semanticToken("operator", "="),
        choice($["StringLiteral"]!, $["NumberLiteral"]!, $["Identifier"]!),
      ),

    PrimDef: ($) =>
      seq(
        semanticToken("keyword", choice("def", "over", "class")),
        semanticToken("type", $["Identifier"]!),
        semanticToken("class", $["StringLiteral"]!, ["declaration"]),
        optional(seq("(", repeat(choice($["MetadataItem"]!, $["Comment"]!)), ")")),
        "{",
        repeat(choice($["PrimDef"]!, $["AttributeDef"]!, $["RelationshipDef"]!, $["Comment"]!)),
        "}",
      ),

    AttributeDef: ($) =>
      seq(
        optional(semanticToken("keyword", "uniform")),
        choice($["TypeIdentifier"]!, semanticToken("type", $["Identifier"]!)),
        semanticToken("property", $["Identifier"]!, ["declaration"]),
        optional(
          choice(
            seq(semanticToken("operator", "="), $["Value"]!),
            seq(
              semanticToken("property", ".timeSamples"),
              semanticToken("operator", "="),
              "{",
              repeat($["TimeSample"]!),
              "}",
            ),
            seq(semanticToken("property", ".connect"), semanticToken("operator", "="), $["PathReference"]!),
          ),
        ),
      ),

    RelationshipDef: ($) =>
      seq(
        semanticToken("keyword", "rel"),
        semanticToken("property", $["Identifier"]!, ["declaration"]),
        semanticToken("operator", "="),
        choice($["PathReference"]!, seq("[", repeat($["PathReference"]!), "]")),
      ),

    MetadataItem: ($) =>
      seq(
        optional(choice(semanticToken("keyword", "prepend"), semanticToken("keyword", "append"))),
        semanticToken("parameter", $["Identifier"]!),
        semanticToken("operator", "="),
        $["Value"]!,
      ),

    TimeSample: ($) => seq($["NumberLiteral"]!, semanticToken("operator", ":"), $["Value"]!, optional(",")),

    Value: ($) =>
      choice(
        $["StringLiteral"]!,
        $["NumberLiteral"]!,
        $["BooleanLiteral"]!,
        $["PathReference"]!,
        $["TupleValue"]!,
        $["ArrayValue"]!,
        $["Identifier"]!,
      ),

    TupleValue: ($) => seq("(", repeat(choice($["NumberLiteral"]!, $["StringLiteral"]!, $["Identifier"]!, ",")), ")"),
    ArrayValue: ($) => seq("[", repeat(choice($["Value"]!, ",")), "]"),

    PathReference: () => semanticToken("namespace", /<[^>]+>/),
    TypeIdentifier: () => semanticToken("type", /[A-Za-z_][A-Za-z0-9_:]*\[\]/),
    Identifier: () => semanticToken("variable", /[A-Za-z_:][A-Za-z0-9_:-]*/),
    StringLiteral: () => semanticToken("string", /"[^"]*"|'[^']*'/),
    NumberLiteral: () => semanticToken("number", /[-+]?[0-9]*\.?[0-9]+([eE][-+]?[0-9]+)?/),
    BooleanLiteral: () => semanticToken("keyword", choice("true", "false")),
    Comment: () => semanticToken("comment", /#[^\n]*/),
  },
});

export default usdLanguage;
