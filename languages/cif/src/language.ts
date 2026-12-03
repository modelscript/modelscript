// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInCifLibrarySync } from "./catalog/library-package-adapter.js";
import { CifErrorCode } from "./errors.js";
import { cifIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for Caltech Intermediate Form 2.0 (CIF, 1979).
 */
export const cifLanguage = language({
  name: "cif",
  fileExtensions: [".cif"],
  maturity: "beta",
  indexing: cifIndexing,
  lsp: {
    fileExtensions: [".cif"],
  },
  errorCodes: CifErrorCode,

  extras: () => [/\s+/],

  rules: {
    Document: ($) => repeat($["Command"]!),

    Command: ($) =>
      choice(
        $["DefStartCommand"]!,
        $["DefFinishCommand"]!,
        $["DefDeleteCommand"]!,
        $["CallCommand"]!,
        $["LayerCommand"]!,
        $["BoxCommand"]!,
        $["PolygonCommand"]!,
        $["RoundflashCommand"]!,
        $["WireCommand"]!,
        $["UserExtensionCommand"]!,
        $["EndCommand"]!,
        $["CommentCommand"]!,
      ),

    DefStartCommand: ($) =>
      seq(
        semanticToken("keyword", "DS"),
        field("symbolId", semanticToken("function", $["SignedInt"]!, ["declaration"])),
        optional(
          seq(field("a", $["SignedInt"]!), optional(semanticToken("operator", "/")), field("b", $["SignedInt"]!)),
        ),
        ";",
      ),

    DefFinishCommand: () => seq(semanticToken("keyword", "DF"), ";"),

    DefDeleteCommand: ($) =>
      seq(semanticToken("keyword", "DD"), field("symbolId", semanticToken("function", $["SignedInt"]!)), ";"),

    CallCommand: ($) =>
      seq(
        semanticToken("keyword", "C"),
        field("symbolId", semanticToken("function", $["SignedInt"]!)),
        repeat($["Transform"]!),
        ";",
      ),

    Transform: ($) =>
      choice(
        seq(semanticToken("keyword", "T"), field("tx", $["SignedInt"]!), optional(","), field("ty", $["SignedInt"]!)),
        semanticToken("keyword", "MX"),
        semanticToken("keyword", "MY"),
        seq(semanticToken("keyword", "R"), field("rx", $["SignedInt"]!), optional(","), field("ry", $["SignedInt"]!)),
      ),

    LayerCommand: ($) =>
      seq(semanticToken("keyword", "L"), field("layer", semanticToken("type", $["Identifier"]!)), ";"),

    BoxCommand: ($) =>
      seq(
        semanticToken("keyword", "B"),
        field("length", $["SignedInt"]!),
        optional(","),
        field("width", $["SignedInt"]!),
        optional(","),
        field("cx", $["SignedInt"]!),
        optional(","),
        field("cy", $["SignedInt"]!),
        optional(seq(optional(","), field("dx", $["SignedInt"]!), optional(","), field("dy", $["SignedInt"]!))),
        ";",
      ),

    PolygonCommand: ($) => seq(semanticToken("keyword", "P"), repeat($["Point"]!), ";"),

    RoundflashCommand: ($) =>
      seq(
        semanticToken("keyword", "R"),
        field("diameter", $["SignedInt"]!),
        optional(","),
        field("cx", $["SignedInt"]!),
        optional(","),
        field("cy", $["SignedInt"]!),
        ";",
      ),

    WireCommand: ($) => seq(semanticToken("keyword", "W"), field("width", $["SignedInt"]!), repeat($["Point"]!), ";"),

    UserExtensionCommand: ($) =>
      seq(field("digit", $["SignedInt"]!), repeat(choice($["Identifier"]!, $["SignedInt"]!, ",")), ";"),

    EndCommand: () => seq(semanticToken("keyword", "E"), optional(";")),

    CommentCommand: ($) => seq($["Comment"]!, optional(";")),

    Point: ($) => seq(optional(","), field("x", $["SignedInt"]!), optional(","), field("y", $["SignedInt"]!)),

    SignedInt: () => semanticToken("number", /[+-]?\d+/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    Comment: () => semanticToken("comment", /\((?:[^()]|\([^()]*\))*\)/),
  },
});

// Auto-register cleanroom MOSIS SCMOS & Mead-Conway standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInCifLibrarySync();
