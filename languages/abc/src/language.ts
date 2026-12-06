// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";

/**
 * ABC Music Notation language definition (`.abc`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const abcLanguage = language({
  name: "abc",
  displayName: "ABC Music Notation",
  fileExtensions: [".abc"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".abc"],
    folding: ["HeaderLine", "MusicLine"],
    outline: ["HeaderLine"],
  },

  extras: () => [],

  rules: {
    Document: ($) => seq(repeat($["BlankLine"]!), optional($["LinesFromHere"]!)),

    LinesFromHere: ($) =>
      seq($["Line"]!, optional(seq($["NEWLINE"]!, repeat($["BlankLine"]!), optional($["LinesFromHere"]!)))),

    BlankLine: ($) => choice($["NEWLINE"]!, $["BLANK_SPACE_NEWLINE"]!),

    Line: ($) => choice($["IndentedLine"]!, $["LineCore"]!),

    IndentedLine: ($) => seq($["SPACE"]!, $["LineCore"]!),

    LineCore: ($) => choice($["CommentLine"]!, $["HeaderLine"]!, $["MusicLine"]!),

    CommentLine: ($) => semanticToken("comment", field("text", $["COMMENT"]!)),

    HeaderLine: ($) =>
      seq(
        choice(
          semanticToken("number", field("field", $["FIELD_X"]!)),
          semanticToken("string", field("field", $["FIELD_T"]!)),
          semanticToken("type", field("field", $["FIELD_M"]!)),
          semanticToken("type", field("field", $["FIELD_L"]!)),
          semanticToken("number", field("field", $["FIELD_Q"]!)),
          semanticToken("keyword", field("field", $["FIELD_K"]!)),
          semanticToken("property", field("field", $["FIELD_OTHER"]!)),
        ),
        optional(semanticToken("comment", $["COMMENT"]!)),
      ),

    MusicLine: ($) =>
      seq(
        $["MusicItem"]!,
        repeat(choice($["MusicItem"]!, $["SPACE"]!)),
        optional(semanticToken("comment", $["COMMENT"]!)),
      ),

    MusicItem: ($) =>
      choice(
        $["Barline"]!,
        $["InlineField"]!,
        $["Chord"]!,
        $["Note"]!,
        $["Rest"]!,
        $["TupletPrefix"]!,
        $["BrokenRhythm"]!,
        $["ChordSymbol"]!,
        $["GraceGroup"]!,
        $["Decoration"]!,
        $["SLUR_OPEN"]!,
        $["SLUR_CLOSE"]!,
        $["TIE"]!,
        $["LINE_CONT"]!,
      ),

    Barline: ($) => semanticToken("label", $["BARLINE"]!),
    InlineField: ($) => semanticToken("keyword", $["INLINE_FIELD"]!),
    Chord: ($) => seq($["CHORD_OPEN"]!, repeat1(choice($["Note"]!, $["SPACE"]!)), $["CHORD_CLOSE"]!),
    Note: ($) => semanticToken("variable", $["NOTE_TOKEN"]!),
    Rest: ($) => semanticToken("constant", $["REST_TOKEN"]!),
    TupletPrefix: ($) => semanticToken("number", $["TUPLET_PREFIX"]!),
    BrokenRhythm: ($) => semanticToken("operator", $["BROKEN_RHYTHM"]!),
    ChordSymbol: ($) => semanticToken("string", $["CHORD_SYMBOL"]!),
    GraceGroup: ($) => semanticToken("macro", $["GRACE_GROUP"]!),
    Decoration: ($) => semanticToken("macro", $["DECORATION"]!),

    NEWLINE: () => /\r?\n/,
    BLANK_SPACE_NEWLINE: () => /[ \t]+\r?\n/,
    SPACE: () => /[ \t]+/,
    COMMENT: () => /%[^\r\n]*/,
    FIELD_X: () => /X:[^\r\n%]*/,
    FIELD_T: () => /T:[^\r\n%]*/,
    FIELD_M: () => /M:[^\r\n%]*/,
    FIELD_L: () => /L:[^\r\n%]*/,
    FIELD_Q: () => /Q:[^\r\n%]*/,
    FIELD_K: () => /K:[^\r\n%]*/,
    FIELD_OTHER: () => /[A-JNOPRSUVWYZa-z]:[^\r\n%]*/,
    INLINE_FIELD: () => /\[[A-Za-z]:[^\]\r\n]*\]/,
    BARLINE: () => /\|\||\|\]|\[\||\|:|:\||::|\|(?:[1-9])?|\[[1-9]/,
    CHORD_OPEN: () => "[",
    CHORD_CLOSE: () => /\](?:\d+(?:\/\d*)?|\/+\d*)?/,
    NOTE_TOKEN: () => /(?:\^{1,2}|_{1,2}|=)?[A-Ga-g][',]*(?:\d+(?:\/\d*)?|\/+\d*)?/,
    REST_TOKEN: () => /[xXzZ](?:\d+(?:\/\d*)?|\/+\d*)?/,
    TUPLET_PREFIX: () => /\([2-9](?::\d*(?::\d*)?)?/,
    SLUR_OPEN: () => "(",
    SLUR_CLOSE: () => ")",
    BROKEN_RHYTHM: () => />+|</,
    CHORD_SYMBOL: () => /"[^"\r\n]*"/,
    GRACE_GROUP: () => /\{[^}\r\n]*\}/,
    DECORATION: () => /![^!\r\n]+!|\+[A-Za-z0-9<>]+\+|[.~HLMOPSTuv]/,
    TIE: () => "-",
    LINE_CONT: () => "\\",
  },
});

export default abcLanguage;
