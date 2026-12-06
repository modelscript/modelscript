// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";

/**
 * Humdrum `**kern` spine-based music representation language definition (`.krn`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const humdrumLanguage = language({
  name: "humdrum",
  displayName: "Humdrum **kern",
  fileExtensions: [".krn"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".krn"],
    folding: ["ExclusiveInterpLine", "BarlineLine"],
    outline: ["ExclusiveInterpLine", "BarlineLine"],
  },

  extras: () => [],

  rules: {
    Document: ($) => seq(repeat($["BlankLine"]!), optional($["LinesFromHere"]!)),

    LinesFromHere: ($) =>
      seq($["Line"]!, optional(seq($["NEWLINE"]!, repeat($["BlankLine"]!), optional($["LinesFromHere"]!)))),

    BlankLine: ($) => choice($["NEWLINE"]!, seq($["SPACE"]!, $["NEWLINE"]!)),

    Line: ($) =>
      choice(
        $["GlobalCommentLine"]!,
        $["LocalCommentLine"]!,
        $["ExclusiveInterpLine"]!,
        $["SpineTerminatorLine"]!,
        $["TandemInterpLine"]!,
        $["BarlineLine"]!,
        $["DataLine"]!,
      ),

    GlobalCommentLine: ($) => semanticToken("comment", field("text", $["GLOBAL_COMMENT"]!)),

    LocalCommentLine: ($) =>
      seq(
        semanticToken("comment", field("cell", $["LOCAL_COMMENT_CELL"]!)),
        repeat(
          seq(
            $["TAB"]!,
            optional(semanticToken("comment", field("cell", choice($["LOCAL_COMMENT_CELL"]!, $["GLOBAL_COMMENT"]!)))),
          ),
        ),
      ),

    InterpCell: ($) =>
      choice(
        semanticToken("keyword", $["EXCL_INTERP_CELL"]!),
        semanticToken("operator", $["SPINE_TERM_CELL"]!),
        semanticToken("type", $["TANDEM_INTERP_CELL"]!),
      ),

    ExclusiveInterpLine: ($) =>
      seq(
        field("cell", semanticToken("keyword", $["EXCL_INTERP_CELL"]!)),
        repeat(seq($["TAB"]!, optional(field("cell", $["InterpCell"]!)))),
      ),

    SpineTerminatorLine: ($) =>
      seq(
        field("cell", semanticToken("operator", $["SPINE_TERM_CELL"]!)),
        repeat(seq($["TAB"]!, optional(field("cell", $["InterpCell"]!)))),
      ),

    TandemInterpLine: ($) =>
      seq(
        field("cell", semanticToken("type", $["TANDEM_INTERP_CELL"]!)),
        repeat(seq($["TAB"]!, optional(field("cell", $["InterpCell"]!)))),
      ),

    BarlineLine: ($) =>
      seq(
        semanticToken("label", field("cell", $["BARLINE_CELL"]!)),
        repeat(seq($["TAB"]!, optional(semanticToken("label", field("cell", $["BARLINE_CELL"]!))))),
      ),

    DataLine: ($) =>
      seq(field("cell", $["DataCell"]!), repeat(seq($["TAB"]!, optional(field("cell", $["DataCell"]!))))),

    DataCell: ($) =>
      seq(
        semanticToken("variable", $["DATA_TOKEN"]!),
        repeat(seq($["SPACE"]!, semanticToken("variable", $["DATA_TOKEN"]!))),
      ),

    TAB: () => "\t",
    NEWLINE: () => /\r?\n/,
    SPACE: () => / +/,
    GLOBAL_COMMENT: () => /!![^\r\n]*/,
    LOCAL_COMMENT_CELL: () => /!(?:[^!\t\r\n][^\t\r\n]*)?/,
    EXCL_INTERP_CELL: () => /\*\*[^\t\r\n]*/,
    SPINE_TERM_CELL: () => /\*-[^\t\r\n]*/,
    TANDEM_INTERP_CELL: () => /\*(?:[^*\-\t\r\n][^\t\r\n]*)?/,
    BARLINE_CELL: () => /=[^\t\r\n]*/,
    DATA_TOKEN: () => /[^\t \r\n!*=][^\t \r\n]*/,
  },
});

export default humdrumLanguage;
