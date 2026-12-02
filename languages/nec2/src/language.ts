// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInNec2LibrarySync } from "./catalog/library-package-adapter.js";
import { Nec2ErrorCode } from "./errors.js";
import { nec2Indexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for LLNL NEC-2
 * Wire Antenna Decks (`.nec`, `.nec2`, `.ant`).
 */
export const nec2Language = language({
  name: "nec2",
  fileExtensions: [".nec", ".nec2", ".ant"],
  maturity: "beta",
  indexing: nec2Indexing,
  lsp: {
    fileExtensions: [".nec", ".nec2", ".ant"],
  },
  errorCodes: Nec2ErrorCode,

  extras: () => [/\s+/],

  rules: {
    Deck: ($) =>
      repeat(
        choice(
          $["CommentCard"]!,
          $["CommentEndCard"]!,
          $["SymbolicCard"]!,
          $["WireCard"]!,
          $["ArcCard"]!,
          $["HelixCard"]!,
          $["TransformCard"]!,
          $["SymmetryCard"]!,
          $["ScaleCard"]!,
          $["PatchCard"]!,
          $["MultiPatchCard"]!,
          $["GeometryEndCard"]!,
          $["FrequencyCard"]!,
          $["ExcitationCard"]!,
          $["LoadCard"]!,
          $["GroundCard"]!,
          $["NetworkCard"]!,
          $["TransmissionLineCard"]!,
          $["RadiationPatternCard"]!,
          $["ExecuteCard"]!,
          $["EndCard"]!,
          $["LineComment"]!,
        ),
      ),

    // Comment cards (CM / CE)
    CommentCard: () => semanticToken("comment", /CM[^\r\n]*/),
    CommentEndCard: () => semanticToken("comment", /CE[^\r\n]*/),

    // 4NEC2 Symbolic variable card (SY)
    SymbolicCard: ($) =>
      seq(
        semanticToken("keyword", "SY"),
        $["SymbolicAssignment"]!,
        repeat(seq(optional(","), $["SymbolicAssignment"]!)),
      ),

    SymbolicAssignment: ($) =>
      seq(
        semanticToken("variable", field("name", $["Identifier"]!), ["declaration"]),
        semanticToken("operator", "="),
        field("value", $["Expr"]!),
      ),

    // Geometry cards
    WireCard: ($) =>
      seq(
        semanticToken("keyword", "GW"),
        field("tag", $["CardField"]!),
        field("segments", $["CardField"]!),
        field("x1", $["CardField"]!),
        field("y1", $["CardField"]!),
        field("z1", $["CardField"]!),
        field("x2", $["CardField"]!),
        field("y2", $["CardField"]!),
        field("z2", $["CardField"]!),
        field("radius", $["CardField"]!),
      ),

    ArcCard: ($) =>
      seq(
        semanticToken("keyword", "GA"),
        field("tag", $["CardField"]!),
        field("segments", $["CardField"]!),
        field("arcRadius", $["CardField"]!),
        field("angle1", $["CardField"]!),
        field("angle2", $["CardField"]!),
        field("wireRadius", $["CardField"]!),
      ),

    HelixCard: ($) =>
      seq(
        semanticToken("keyword", "GH"),
        field("tag", $["CardField"]!),
        field("segments", $["CardField"]!),
        field("spacing", $["CardField"]!),
        field("length", $["CardField"]!),
        field("rx1", $["CardField"]!),
        field("ry1", $["CardField"]!),
        field("rx2", $["CardField"]!),
        field("ry2", $["CardField"]!),
        field("wireRadius", $["CardField"]!),
      ),

    TransformCard: ($) => seq(semanticToken("keyword", "GM"), repeat($["CardField"]!)),
    SymmetryCard: ($) =>
      seq(semanticToken("keyword", "GR"), field("tagInc", $["CardField"]!), field("copies", $["CardField"]!)),
    ScaleCard: ($) => seq(semanticToken("keyword", "GS"), repeat($["CardField"]!)),
    PatchCard: ($) => seq(semanticToken("keyword", "SP"), repeat($["CardField"]!)),
    MultiPatchCard: ($) => seq(semanticToken("keyword", "SM"), repeat($["CardField"]!)),
    GeometryEndCard: ($) => seq(semanticToken("keyword", "GE"), optional(field("gpflag", $["CardField"]!))),

    // Control & excitation cards
    FrequencyCard: ($) =>
      seq(
        semanticToken("keyword", "FR"),
        field("ifrq", $["CardField"]!),
        field("nfrq", $["CardField"]!),
        $["CardField"]!,
        $["CardField"]!,
        field("fmhz", $["CardField"]!),
        optional(field("delFreq", $["CardField"]!)),
      ),

    ExcitationCard: ($) =>
      seq(
        semanticToken("keyword", "EX"),
        field("type", $["CardField"]!),
        field("tag", $["CardField"]!),
        field("segment", $["CardField"]!),
        repeat($["CardField"]!),
      ),

    LoadCard: ($) => seq(semanticToken("keyword", "LD"), repeat($["CardField"]!)),
    GroundCard: ($) => seq(semanticToken("keyword", "GN"), repeat($["CardField"]!)),
    NetworkCard: ($) => seq(semanticToken("keyword", "NT"), repeat($["CardField"]!)),
    TransmissionLineCard: ($) => seq(semanticToken("keyword", "TL"), repeat($["CardField"]!)),
    RadiationPatternCard: ($) => seq(semanticToken("keyword", "RP"), repeat($["CardField"]!)),
    ExecuteCard: ($) => seq(semanticToken("keyword", "XQ"), optional($["CardField"]!)),
    EndCard: () => semanticToken("keyword", "EN"),

    // Card argument field (numeric literal, symbolic identifier, or parenthesized expression)
    CardField: ($) => seq(optional(","), $["Expr"]!),

    Expr: ($) =>
      choice(
        $["NumberLiteral"]!,
        $["Identifier"]!,
        seq("(", $["Expr"]!, ")"),
        prec.left(1, seq($["Expr"]!, semanticToken("operator", choice("+", "-", "*", "/", "^")), $["Expr"]!)),
      ),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    LineComment: () => semanticToken("comment", /(?:!|' )[^\r\n]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInNec2LibrarySync();
