// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/obj — Declarative WASM GLR Grammar & Language Registration.
 *
 * Covers both Wavefront OBJ (`.obj`) geometry directives (`v`, `vt`, `vn`, `vp`, `f`,
 * `l`, `p`, `o`, `g`, `s`, `mtllib`, `usemtl`, `#` comments) and companion Wavefront
 * MTL (`.mtl`) material directives (`newmtl`, `Ka`, `Kd`, `Ks`, `Ke`, `Ns`, `d`, `Tr`,
 * `Ni`, `illum`).
 */

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInObjLibrarySync } from "./catalog/library-package-adapter.js";
import { ObjErrorCode } from "./errors.js";
import { objIndexing } from "./indexing.js";

export const objLanguage = language({
  name: "obj",
  fileExtensions: [".obj", ".mtl"],
  maturity: "beta",
  indexing: objIndexing,
  lsp: {
    fileExtensions: [".obj", ".mtl"],
  },
  ui: {
    panels: [
      {
        id: "objEditor",
        viewType: "modelscript.objEditor",
        title: "Wavefront OBJ/MTL 3D Mesh & Material Viewer",
        shortTitle: "OBJ 3D",
        selector: ["*.obj", "*.mtl"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/ObjPanel.tsx",
        artifactViewTypes: ["obj", "mtl"],
      },
    ],
  },
  errorCodes: ObjErrorCode,
  extras: () => [/\s+/],

  rules: {
    ObjFile: ($) =>
      repeat(
        choice(
          $["VertexStatement"]!,
          $["TexCoordStatement"]!,
          $["NormalStatement"]!,
          $["ParamVertexStatement"]!,
          $["FaceStatement"]!,
          $["LineStatement"]!,
          $["PointStatement"]!,
          $["ObjectStatement"]!,
          $["GroupStatement"]!,
          $["SmoothingStatement"]!,
          $["MtlLibStatement"]!,
          $["UseMtlStatement"]!,
          $["NewMtlStatement"]!,
          $["MtlColorStatement"]!,
          $["MtlScalarStatement"]!,
          $["Comment"]!,
        ),
      ),

    // ── Wavefront OBJ Geometry Statements ────────────────────────────────
    VertexStatement: ($) =>
      seq(
        semanticToken("keyword", "v"),
        field("x", $["NumberLiteral"]!),
        field("y", $["NumberLiteral"]!),
        field("z", $["NumberLiteral"]!),
        optional(field("w", $["NumberLiteral"]!)),
      ),

    TexCoordStatement: ($) =>
      seq(
        semanticToken("keyword", "vt"),
        field("u", $["NumberLiteral"]!),
        optional(seq(field("v", $["NumberLiteral"]!), optional(field("w", $["NumberLiteral"]!)))),
      ),

    NormalStatement: ($) =>
      seq(
        semanticToken("keyword", "vn"),
        field("nx", $["NumberLiteral"]!),
        field("ny", $["NumberLiteral"]!),
        field("nz", $["NumberLiteral"]!),
      ),

    ParamVertexStatement: ($) =>
      seq(
        semanticToken("keyword", "vp"),
        field("u", $["NumberLiteral"]!),
        optional(seq(field("v", $["NumberLiteral"]!), optional(field("w", $["NumberLiteral"]!)))),
      ),

    FaceStatement: ($) =>
      seq(
        semanticToken("keyword", "f"),
        $["FaceVertexRef"]!,
        $["FaceVertexRef"]!,
        $["FaceVertexRef"]!,
        repeat($["FaceVertexRef"]!),
      ),

    FaceVertexRef: ($) => choice($["FaceSlashRef"]!, $["IntegerLiteral"]!),

    LineStatement: ($) =>
      seq(semanticToken("keyword", "l"), $["FaceVertexRef"]!, $["FaceVertexRef"]!, repeat($["FaceVertexRef"]!)),

    PointStatement: ($) => seq(semanticToken("keyword", "p"), $["IntegerLiteral"]!, repeat($["IntegerLiteral"]!)),

    ObjectStatement: ($) =>
      seq(semanticToken("keyword", "o"), field("name", semanticToken("class", $["Identifier"]!, ["declaration"]))),

    GroupStatement: ($) =>
      seq(
        semanticToken("keyword", "g"),
        field("name", semanticToken("namespace", $["Identifier"]!, ["declaration"])),
        repeat(semanticToken("namespace", $["Identifier"]!)),
      ),

    SmoothingStatement: ($) =>
      seq(semanticToken("keyword", "s"), field("group", choice(semanticToken("keyword", "off"), $["IntegerLiteral"]!))),

    MtlLibStatement: ($) =>
      seq(
        semanticToken("keyword", "mtllib"),
        field("file", semanticToken("string", $["Identifier"]!)),
        repeat(semanticToken("string", $["Identifier"]!)),
      ),

    UseMtlStatement: ($) =>
      seq(semanticToken("keyword", "usemtl"), field("material", semanticToken("type", $["Identifier"]!))),

    // ── Wavefront MTL Material Statements ────────────────────────────────
    NewMtlStatement: ($) =>
      seq(semanticToken("keyword", "newmtl"), field("name", semanticToken("class", $["Identifier"]!, ["declaration"]))),

    MtlColorStatement: ($) =>
      seq(
        field("property", semanticToken("property", choice("Ka", "Kd", "Ks", "Ke"))),
        field("r", $["NumberLiteral"]!),
        optional(seq(field("g", $["NumberLiteral"]!), field("b", $["NumberLiteral"]!))),
      ),

    MtlScalarStatement: ($) =>
      seq(
        field("property", semanticToken("property", choice("Ns", "d", "Tr", "Ni", "illum"))),
        field("value", $["NumberLiteral"]!),
      ),

    // ── Lexical Primitives ───────────────────────────────────────────────
    NumberLiteral: ($) => choice($["FloatLiteral"]!, $["IntegerLiteral"]!),
    FaceSlashRef: () => semanticToken("number", /[+-]?\d+\/(?:[+-]?\d+)?(?:\/[+-]?\d+)?/),
    FloatLiteral: () => semanticToken("number", /[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?|[+-]?\d+[eE][+-]?\d+/),
    IntegerLiteral: () => semanticToken("number", /[+-]?\d+/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_./-]*/),
    Comment: () => semanticToken("comment", /#[^\r\n]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInObjLibrarySync();
