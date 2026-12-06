// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { AvlErrorCode } from "./errors.js";
import { avlIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * **Athena Vortex Lattice (AVL) & XFOIL** (1986–1988, Mark Drela, MIT).
 */
export const avlLanguage = language({
  name: "avl",
  fileExtensions: [".avl", ".mass", ".run", ".airfoil"],
  maturity: "experimental",
  indexing: avlIndexing,
  lsp: {
    fileExtensions: [".avl", ".mass", ".run", ".airfoil"],
  },
  errorCodes: AvlErrorCode,

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  rules: {
    Program: ($) => repeat($["Item"]!),

    Item: ($) =>
      choice(
        $["SurfaceDirective"]!,
        $["SectionDirective"]!,
        $["YDuplicateDirective"]!,
        $["NacaDirective"]!,
        $["AfileDirective"]!,
        $["ControlDirective"]!,
        $["CdclDirective"]!,
        $["ClafDirective"]!,
        $["AngleDirective"]!,
        $["ScaleDirective"]!,
        $["TranslateDirective"]!,
        $["FlagDirective"]!,
        $["IdentifierEntry"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        $["PunctToken"]!,
      ),

    SurfaceDirective: () => semanticToken("keyword", "SURFACE"),

    SectionDirective: ($) =>
      seq(
        semanticToken("keyword", "SECTION"),
        field("xle", $["NumberLiteral"]!),
        field("yle", $["NumberLiteral"]!),
        field("zle", $["NumberLiteral"]!),
        field("chord", $["NumberLiteral"]!),
        field("ainc", $["NumberLiteral"]!),
      ),

    YDuplicateDirective: ($) => seq(semanticToken("keyword", "YDUPLICATE"), field("ydupl", $["NumberLiteral"]!)),

    NacaDirective: ($) => seq(semanticToken("keyword", "NACA"), field("designation", $["NumberLiteral"]!)),

    AfileDirective: ($) =>
      seq(
        semanticToken("keyword", choice("AFILE", "AFIL", "BFILE")),
        field("file", choice($["StringLiteral"]!, $["Identifier"]!)),
      ),

    ControlDirective: ($) =>
      seq(
        semanticToken("keyword", "CONTROL"),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        field("gain", $["NumberLiteral"]!),
        field("xhinge", $["NumberLiteral"]!),
        field("hx", $["NumberLiteral"]!),
        field("hy", $["NumberLiteral"]!),
        field("hz", $["NumberLiteral"]!),
        field("sgndup", $["NumberLiteral"]!),
      ),

    CdclDirective: ($) =>
      seq(
        semanticToken("keyword", "CDCL"),
        $["NumberLiteral"]!,
        $["NumberLiteral"]!,
        $["NumberLiteral"]!,
        $["NumberLiteral"]!,
        $["NumberLiteral"]!,
        $["NumberLiteral"]!,
      ),

    ClafDirective: ($) => seq(semanticToken("keyword", "CLAF"), field("claf", $["NumberLiteral"]!)),

    AngleDirective: ($) => seq(semanticToken("keyword", "ANGLE"), field("angle", $["NumberLiteral"]!)),

    ScaleDirective: ($) =>
      seq(semanticToken("keyword", "SCALE"), $["NumberLiteral"]!, $["NumberLiteral"]!, $["NumberLiteral"]!),

    TranslateDirective: ($) =>
      seq(semanticToken("keyword", "TRANSLATE"), $["NumberLiteral"]!, $["NumberLiteral"]!, $["NumberLiteral"]!),

    FlagDirective: () =>
      semanticToken("keyword", choice("NOWAKE", "NOALBE", "NOLOAD", "AIRFOIL", "BODY", "DESIGN", "COMPONENT", "INDEX")),

    IdentifierEntry: ($) =>
      seq(
        $["Identifier"]!,
        optional(
          choice(
            seq(semanticToken("operator", "="), $["NumberLiteral"]!),
            seq(semanticToken("operator", "->"), $["Identifier"]!, semanticToken("operator", "="), $["NumberLiteral"]!),
          ),
        ),
      ),

    PunctToken: () => choice(":", ","),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),

    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?/),

    StringLiteral: () => semanticToken("string", /"[^"\r\n]*"|'[^'\r\n]*'/),

    Comment: () => semanticToken("comment", /[!#][^\r\n]*/),
  },
});
