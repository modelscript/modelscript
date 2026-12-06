// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq, token } from "@modelscript/dsl";
import { TextGridErrorCode } from "./errors.js";

/**
 * Praat TextGrid (`ooTextFile`) language definition (`.textgrid`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const textgridLanguage = language({
  name: "textgrid",
  displayName: "Praat TextGrid",
  fileExtensions: [".textgrid"],
  maturity: "experimental",
  errorCodes: TextGridErrorCode,
  lsp: {
    fileExtensions: [".textgrid"],
    folding: ["TierItem", "IntervalEntry", "PointEntry"],
    outline: ["TierItem", "IntervalEntry", "PointEntry"],
  },

  extras: ($) => [/[ \t\r\n]+/, $.Comment],

  rules: {
    Document: ($) =>
      seq(
        field("fileType", $["FileTypeHeader"]!),
        field("objectClass", $["ObjectClassHeader"]!),
        repeat($["GlobalHeaderField"]!),
        optional($["ItemListHeader"]!),
        repeat($["TierItem"]!),
      ),

    FileTypeHeader: ($) =>
      seq(semanticToken("keyword", "File"), semanticToken("keyword", "type"), "=", field("value", $["StringLiteral"]!)),

    ObjectClassHeader: ($) =>
      seq(
        semanticToken("keyword", "Object"),
        semanticToken("keyword", "class"),
        "=",
        field("value", $["StringLiteral"]!),
      ),

    GlobalHeaderField: ($) =>
      choice(
        seq(semanticToken("property", "xmin"), "=", field("value", $["NumberLiteral"]!)),
        seq(semanticToken("property", "xmax"), "=", field("value", $["NumberLiteral"]!)),
        seq(semanticToken("property", "tiers?"), field("exists", $["TiersPresence"]!)),
        seq(semanticToken("property", "size"), "=", field("value", $["NumberLiteral"]!)),
      ),

    TiersPresence: () => semanticToken("type", choice("<exists>", "<absent>")),

    ItemListHeader: () => semanticToken("keyword", /item[ \t]*\[[ \t]*\][ \t]*:/),

    TierItem: ($) =>
      seq(
        semanticToken("keyword", "item"),
        "[",
        field("index", $["NumberLiteral"]!),
        "]",
        ":",
        repeat1($["TierHeaderField"]!),
        repeat($["TierEntry"]!),
      ),

    TierHeaderField: ($) =>
      choice(
        seq(semanticToken("property", "class"), "=", field("value", $["StringLiteral"]!)),
        seq(semanticToken("property", "name"), "=", field("value", $["StringLiteral"]!)),
        seq(semanticToken("property", "xmin"), "=", field("value", $["NumberLiteral"]!)),
        seq(semanticToken("property", "xmax"), "=", field("value", $["NumberLiteral"]!)),
        seq(
          optional($["CollectionSizePrefix"]!),
          semanticToken("property", "size"),
          "=",
          field("value", $["NumberLiteral"]!),
        ),
      ),

    CollectionSizePrefix: () => semanticToken("keyword", /(?:intervals|points)[ \t]*:/),

    TierEntry: ($) => choice($["IntervalEntry"]!, $["PointEntry"]!),

    IntervalEntry: ($) =>
      seq(
        semanticToken("keyword", "intervals"),
        "[",
        field("index", $["NumberLiteral"]!),
        "]",
        ":",
        repeat1($["IntervalField"]!),
      ),

    IntervalField: ($) =>
      choice(
        seq(semanticToken("property", "xmin"), "=", field("value", $["NumberLiteral"]!)),
        seq(semanticToken("property", "xmax"), "=", field("value", $["NumberLiteral"]!)),
        seq(semanticToken("property", "text"), "=", field("value", $["StringLiteral"]!)),
      ),

    PointEntry: ($) =>
      seq(
        semanticToken("keyword", "points"),
        "[",
        field("index", $["NumberLiteral"]!),
        "]",
        ":",
        repeat1($["PointField"]!),
      ),

    PointField: ($) =>
      choice(
        seq(semanticToken("property", "number"), "=", field("value", $["NumberLiteral"]!)),
        seq(semanticToken("property", "time"), "=", field("value", $["NumberLiteral"]!)),
        seq(semanticToken("property", "mark"), "=", field("value", $["StringLiteral"]!)),
      ),

    StringLiteral: () => semanticToken("string", /"(?:""|\\.|[^"\\])*"/),

    NumberLiteral: () => semanticToken("number", /-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/),

    Comment: () => semanticToken("comment", token(choice(/#[^\r\n]*/, /\/\/[^\r\n]*/))),
  },
});

export default textgridLanguage;
