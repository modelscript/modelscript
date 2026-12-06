// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { TagmlErrorCode } from "./errors.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * TAGML (Text-As-Graph Markup Language, `.tagml`).
 */
export const tagmlLanguage = language({
  name: "tagml",
  displayName: "TAGML (Text-As-Graph Markup Language)",
  fileExtensions: [".tagml"],
  maturity: "experimental",
  errorCodes: TagmlErrorCode,
  lsp: {
    fileExtensions: [".tagml"],
    folding: [{ rule: "Comment", kind: "comment", defaultCollapsed: true }],
    outline: ["OpenTag", "MilestoneTag"],
  },

  extras: ($) => {
    const comment = $["Comment"];
    return comment ? [/[ \t\r\n]+/, semanticToken("comment", comment)] : [/[ \t\r\n]+/];
  },

  rules: {
    Document: ($) => repeat(choice($["OpenTag"]!, $["CloseTag"]!, $["MilestoneTag"]!, $["Text"]!)),

    TagHead: ($) =>
      seq(
        semanticToken("keyword", field("name", $["TagName"]!)),
        optional(field("layers", $["LayerSpec"]!)),
        repeat(field("attr", $["Attribute"]!)),
      ),

    OpenTag: ($) => seq("[", $["TagHead"]!, ">"),

    MilestoneTag: ($) => seq("[", $["TagHead"]!, "|]"),

    CloseTag: ($) =>
      seq("<", semanticToken("keyword", field("name", $["TagName"]!)), optional(field("layers", $["LayerSpec"]!)), "]"),

    LayerSpec: ($) =>
      seq("+", semanticToken("namespace", $["TagName"]!), repeat(seq(",", semanticToken("namespace", $["TagName"]!)))),

    Attribute: ($) =>
      seq(
        optional("@"),
        semanticToken("parameter", field("name", $["TagName"]!)),
        "=",
        field("value", choice($["AttrValue"]!, $["NumberLiteral"]!, $["TagName"]!)),
      ),

    TagName: () => /[A-Za-z_:][A-Za-z0-9_.:-]*/,

    AttrValue: () => semanticToken("string", /"[^"<[\]]*"|'[^'<[\]]*'/),

    NumberLiteral: () => semanticToken("number", /-?\d+(?:\.\d+)?/),

    EscapedChar: () => /\\./,

    TextChunk: () => /[^[\]<>+="'|@,\s\\]+/,

    Text: ($) =>
      choice(
        $["TextChunk"]!,
        $["TagName"]!,
        $["AttrValue"]!,
        $["NumberLiteral"]!,
        $["EscapedChar"]!,
        "+",
        "=",
        ">",
        "]",
        "|]",
        "|",
        "@",
        ",",
        '"',
        "'",
      ),

    Comment: () => semanticToken("comment", /\[!(?:[^!]|![^\]])*!\]/),
  },
});

export default tagmlLanguage;
