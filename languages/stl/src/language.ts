// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInStlLibrarySync } from "./catalog/library-package-adapter.js";
import { StlErrorCode } from "./errors.js";
import { stlIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` language specification for 3D Systems ASCII STL (`.stl`).
 */
export const stlLanguage = language({
  name: "stl",
  fileExtensions: [".stl"],
  maturity: "beta",
  indexing: stlIndexing,
  lsp: {
    fileExtensions: [".stl"],
  },
  ui: {
    panels: [
      {
        id: "stlViewer",
        viewType: "modelscript.stlViewer",
        title: "STL 3D Mesh Viewer & Manifold Inspector",
        shortTitle: "STL 3D",
        selector: ["*.stl"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/StlPanel.tsx",
        artifactViewTypes: ["stl", "mesh"],
      },
    ],
  },

  errorCodes: StlErrorCode,

  extras: () => [/\s+/],

  rules: {
    StlFile: ($) => repeat($["SolidBlock"]!),

    SolidBlock: ($) =>
      seq(
        semanticToken("keyword", "solid"),
        optional(field("name", semanticToken("class", $["Identifier"]!, ["declaration"]))),
        repeat($["FacetBlock"]!),
        semanticToken("keyword", "endsolid"),
        optional(field("endName", semanticToken("class", $["Identifier"]!))),
      ),

    FacetBlock: ($) =>
      seq(
        semanticToken("keyword", "facet"),
        semanticToken("keyword", "normal"),
        field("nx", $["NumberLiteral"]!),
        field("ny", $["NumberLiteral"]!),
        field("nz", $["NumberLiteral"]!),
        $["OuterLoop"]!,
        semanticToken("keyword", "endfacet"),
      ),

    OuterLoop: ($) =>
      seq(
        semanticToken("keyword", "outer"),
        semanticToken("keyword", "loop"),
        field("v0", $["VertexLine"]!),
        field("v1", $["VertexLine"]!),
        field("v2", $["VertexLine"]!),
        semanticToken("keyword", "endloop"),
      ),

    VertexLine: ($) =>
      seq(
        semanticToken("keyword", "vertex"),
        field("x", $["NumberLiteral"]!),
        field("y", $["NumberLiteral"]!),
        field("z", $["NumberLiteral"]!),
      ),

    NumberLiteral: () => semanticToken("number", /[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),
    Whitespace: () => choice(/[ \t\r\n]+/, semanticToken("comment", /#[^\r\n]*/)),
  },
});

registerBuiltInStlLibrarySync();
