// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";

/**
 * GNU LilyPond engraving language definition (`.ly`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const lilypondLanguage = language({
  name: "lilypond",
  displayName: "GNU LilyPond",
  fileExtensions: [".ly"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".ly"],
    folding: ["HeaderBlock", "ScoreBlock", "BraceBlock", "SimulBlock"],
    outline: ["VersionStmt", "HeaderBlock", "ScoreBlock", "NewContext", "RelativeExpr"],
  },

  extras: ($) => [
    /[ \t\r\n]+/,
    semanticToken("comment", $["BLOCK_COMMENT"]!),
    semanticToken("comment", $["LINE_COMMENT"]!),
  ],

  rules: {
    Document: ($) => repeat($["Statement"]!),

    Statement: ($) =>
      choice(
        $["VersionStmt"]!,
        $["HeaderBlock"]!,
        $["ScoreBlock"]!,
        $["LayoutBlock"]!,
        $["NewContext"]!,
        $["RelativeExpr"]!,
        $["KeyStmt"]!,
        $["TimeStmt"]!,
        $["ClefStmt"]!,
        $["PartialStmt"]!,
        $["TupletStmt"]!,
        $["BraceBlock"]!,
        $["SimulBlock"]!,
        $["ChordExpr"]!,
        $["BarCheck"]!,
        $["IdentOrNote"]!,
        $["CommandStmt"]!,
        $["StringAtom"]!,
        $["SchemeAtom"]!,
        $["PunctAtom"]!,
      ),

    VersionStmt: ($) =>
      seq(semanticToken("keyword", $["KW_VERSION"]!), semanticToken("string", field("version", $["STRING"]!))),

    HeaderBlock: ($) => seq(semanticToken("keyword", $["KW_HEADER"]!), $["BraceBlock"]!),

    ScoreBlock: ($) => seq(semanticToken("keyword", $["KW_SCORE"]!), $["BraceBlock"]!),

    LayoutBlock: ($) =>
      seq(semanticToken("keyword", choice($["KW_LAYOUT"]!, $["KW_MIDI"]!, $["KW_PAPER"]!)), $["BraceBlock"]!),

    NewContext: ($) =>
      seq(
        semanticToken("keyword", $["KW_NEW"]!),
        semanticToken("type", field("context", $["IDENT"]!)),
        optional(seq(semanticToken("keyword", $["KW_WITH"]!), $["BraceBlock"]!)),
        $["MusicContainer"]!,
      ),

    MusicContainer: ($) => choice($["BraceBlock"]!, $["SimulBlock"]!, $["RelativeExpr"]!, $["NewContext"]!),

    RelativeExpr: ($) =>
      seq(
        semanticToken("keyword", $["KW_RELATIVE"]!),
        optional(seq(semanticToken("variable", $["IDENT"]!), optional($["OCTAVE"]!))),
        choice($["BraceBlock"]!, $["SimulBlock"]!),
      ),

    KeyStmt: ($) =>
      seq(
        semanticToken("keyword", $["KW_KEY"]!),
        semanticToken("variable", field("tonic", $["IDENT"]!)),
        semanticToken("type", field("mode", $["BACKSLASH_CMD"]!)),
      ),

    TimeStmt: ($) =>
      seq(semanticToken("keyword", $["KW_TIME"]!), semanticToken("number", field("meter", $["FRACTION"]!))),

    ClefStmt: ($) =>
      seq(
        semanticToken("keyword", $["KW_CLEF"]!),
        choice(semanticToken("string", $["STRING"]!), semanticToken("type", $["IDENT"]!)),
      ),

    PartialStmt: ($) =>
      seq(semanticToken("keyword", $["KW_PARTIAL"]!), semanticToken("number", field("duration", $["DURATION"]!))),

    TupletStmt: ($) =>
      seq(
        semanticToken("keyword", choice($["KW_TUPLET"]!, $["KW_TIMES"]!)),
        semanticToken("number", field("ratio", $["FRACTION"]!)),
        $["BraceBlock"]!,
      ),

    BraceBlock: ($) => seq($["LBRACE"]!, repeat($["Statement"]!), $["RBRACE"]!),

    SimulBlock: ($) => seq($["SIMUL_OPEN"]!, repeat($["Statement"]!), $["SIMUL_CLOSE"]!),

    ChordPitch: ($) => seq(semanticToken("variable", $["IDENT"]!), optional($["OCTAVE"]!)),

    ChordExpr: ($) =>
      seq(
        $["CHORD_OPEN"]!,
        repeat1($["ChordPitch"]!),
        $["CHORD_CLOSE"]!,
        optional(semanticToken("number", $["DURATION"]!)),
      ),

    BarCheck: ($) => semanticToken("label", $["BAR_CHECK"]!),

    AssignValue: ($) =>
      choice(
        $["StringAtom"]!,
        $["SchemeAtom"]!,
        $["BraceBlock"]!,
        $["SimulBlock"]!,
        $["RelativeExpr"]!,
        $["FRACTION"]!,
        $["DURATION"]!,
        $["IdentOrNote"]!,
      ),

    IdentOrNote: ($) =>
      seq(
        semanticToken("variable", field("name", $["IDENT"]!)),
        choice(
          seq($["EQ"]!, field("value", $["AssignValue"]!)),
          seq(optional($["OCTAVE"]!), optional(semanticToken("number", $["DURATION"]!))),
        ),
      ),

    CommandStmt: ($) => semanticToken("macro", $["BACKSLASH_CMD"]!),
    StringAtom: ($) => semanticToken("string", $["STRING"]!),
    SchemeAtom: ($) => semanticToken("constant", $["SCHEME_ATOM"]!),
    PunctAtom: ($) =>
      choice(
        $["LPAREN"]!,
        $["RPAREN"]!,
        $["LBRACKET"]!,
        $["RBRACKET"]!,
        $["TILDE"]!,
        $["BACKSLASH_SEP"]!,
        $["ARTICULATION"]!,
      ),

    BLOCK_COMMENT: () => /%\{([^%]|%[^}])*%+\}/,
    LINE_COMMENT: () => /%(?:[^{][^\r\n]*)?/,
    KW_VERSION: () => "\\version",
    KW_HEADER: () => "\\header",
    KW_SCORE: () => "\\score",
    KW_LAYOUT: () => "\\layout",
    KW_MIDI: () => "\\midi",
    KW_PAPER: () => "\\paper",
    KW_NEW: () => "\\new",
    KW_WITH: () => "\\with",
    KW_RELATIVE: () => "\\relative",
    KW_KEY: () => "\\key",
    KW_TIME: () => "\\time",
    KW_CLEF: () => "\\clef",
    KW_PARTIAL: () => "\\partial",
    KW_TUPLET: () => "\\tuplet",
    KW_TIMES: () => "\\times",
    BACKSLASH_SEP: () => "\\\\",
    BACKSLASH_CMD: () => /\\[A-Za-z][A-Za-z0-9_-]*/,
    STRING: () => /"(?:[^"\\]|\\.)*"/,
    SCHEME_ATOM: () => /#(?:#[tfTF]|'?\([^()\r\n]*\)|[A-Za-z0-9_.+-]+)/,
    FRACTION: () => /\d+\/\d+/,
    DURATION: () => /\d+\.*/,
    OCTAVE: () => /'+|,+/,
    IDENT: () => /[A-Za-z_]+/,
    SIMUL_OPEN: () => "<<",
    SIMUL_CLOSE: () => ">>",
    CHORD_OPEN: () => "<",
    CHORD_CLOSE: () => ">",
    LBRACE: () => "{",
    RBRACE: () => "}",
    LPAREN: () => "(",
    RPAREN: () => ")",
    LBRACKET: () => "[",
    RBRACKET: () => "]",
    BAR_CHECK: () => "|",
    TILDE: () => "~",
    EQ: () => "=",
    ARTICULATION: () => /[-^_][-.>^_+!]|[-^_]/,
  },
});

export default lilypondLanguage;
