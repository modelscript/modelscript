// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";

/**
 * Fountain plain-text screenplay/drama markup language definition (`.fountain`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const fountainLanguage = language({
  name: "fountain",
  displayName: "Fountain Screenplay",
  fileExtensions: [".fountain"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".fountain"],
    folding: ["SectionLine", "SceneHeadingLine", "ForcedSceneLine"],
    outline: ["SectionLine", "SceneHeadingLine", "ForcedSceneLine", "ForcedCharacterLine", "UpperLine"],
  },

  extras: () => [],

  rules: {
    Document: ($) => seq(repeat($["BlankLine"]!), optional($["LinesFromHere"]!)),

    LinesFromHere: ($) =>
      seq($["Line"]!, optional(seq($["NEWLINE"]!, repeat($["BlankLine"]!), optional($["LinesFromHere"]!)))),

    BlankLine: ($) => choice($["NEWLINE"]!, $["BLANK_SPACE_NEWLINE"]!),

    Line: ($) => choice($["IndentedLine"]!, $["LineCore"]!),

    IndentedLine: ($) => seq($["SPACE"]!, $["LineCore"]!),

    LineCore: ($) =>
      choice(
        $["SectionLine"]!,
        $["SynopsisLine"]!,
        $["ForcedSceneLine"]!,
        $["SceneHeadingLine"]!,
        $["ForcedTransitionLine"]!,
        $["ForcedCharacterLine"]!,
        $["ParentheticalLine"]!,
        $["UpperLine"]!,
        $["TextLine"]!,
      ),

    RestAtom: ($) =>
      choice(
        $["HASH"]!,
        $["EQ"]!,
        $["DOT"]!,
        $["GT"]!,
        $["AT"]!,
        $["COLON"]!,
        $["LPAREN"]!,
        $["RPAREN"]!,
        $["SCENE_PREFIX"]!,
        $["UPPER_IDENT"]!,
        $["WORD"]!,
        $["NUMBER"]!,
        $["PUNCT"]!,
      ),

    LineTail: ($) => repeat(choice($["SPACE"]!, $["RestAtom"]!)),

    SectionLine: ($) => seq(semanticToken("keyword", field("marker", $["HASH"]!)), field("title", $["LineTail"]!)),

    SynopsisLine: ($) => seq(semanticToken("comment", $["EQ"]!), field("text", $["LineTail"]!)),

    ForcedSceneLine: ($) => seq(semanticToken("keyword", $["DOT"]!), field("heading", $["LineTail"]!)),

    SceneHeadingLine: ($) =>
      seq(semanticToken("keyword", field("prefix", $["SCENE_PREFIX"]!)), field("location", $["LineTail"]!)),

    ForcedTransitionLine: ($) => seq(semanticToken("operator", $["GT"]!), field("text", $["LineTail"]!)),

    ForcedCharacterLine: ($) => seq(semanticToken("type", $["AT"]!), field("character", $["LineTail"]!)),

    ParentheticalLine: ($) => seq(semanticToken("comment", $["LPAREN"]!), field("content", $["LineTail"]!)),

    UpperLine: ($) => seq(semanticToken("type", field("head", $["UPPER_IDENT"]!)), $["LineTail"]!),

    TextLine: ($) => seq(choice($["WORD"]!, $["NUMBER"]!, $["COLON"]!, $["RPAREN"]!, $["PUNCT"]!), $["LineTail"]!),

    NEWLINE: () => /\r?\n/,
    BLANK_SPACE_NEWLINE: () => /[ \t]+\r?\n/,
    SPACE: () => /[ \t]+/,
    HASH: () => /#+/,
    EQ: () => "=",
    DOT: () => ".",
    GT: () => ">",
    AT: () => "@",
    COLON: () => ":",
    LPAREN: () => "(",
    RPAREN: () => ")",
    SCENE_PREFIX: () => /(?:INT\.\/EXT\.|INT\/EXT|INT\.|EXT\.|EST\.|I\/E)/,
    UPPER_IDENT: () => /[A-Z][A-Z0-9_'-]*/,
    WORD: () => /(?:[a-z_][A-Za-z0-9_'-]*|[A-Z][a-z_][A-Za-z0-9_'-]*)/,
    NUMBER: () => /[0-9]+/,
    PUNCT: () => /[^\r\n \tA-Za-z0-9_#=.>:@()]+/,
  },
});

export default fountainLanguage;
