// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, repeat, semanticToken, seq } from "@modelscript/dsl";
import { LmnlErrorCode } from "./errors.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * LMNL (Layered Markup and Annotation Language, `.lmnl`).
 */
export const lmnlLanguage = language({
  name: "lmnl",
  displayName: "LMNL (Layered Markup and Annotation Language)",
  fileExtensions: [".lmnl"],
  maturity: "experimental",
  errorCodes: LmnlErrorCode,
  lsp: {
    fileExtensions: [".lmnl"],
    folding: [{ rule: "Comment", kind: "comment", defaultCollapsed: true }],
    outline: ["OpenTag", "MilestoneTag"],
  },

  extras: ($) => {
    const comment = $["Comment"];
    return comment ? [/[ \t\r\n]+/, semanticToken("comment", comment)] : [/[ \t\r\n]+/];
  },

  rules: {
    Document: ($) => repeat(choice($["OpenTag"]!, $["MilestoneTag"]!, $["CloseTag"]!, $["Text"]!)),

    TagHead: ($) =>
      seq(semanticToken("keyword", field("name", $["TagName"]!)), repeat(field("annotation", $["Annotation"]!))),

    OpenTag: ($) => seq("[", $["TagHead"]!, "}"),

    MilestoneTag: ($) => seq("[", $["TagHead"]!, "]"),

    CloseTag: ($) =>
      seq(
        "{",
        semanticToken("keyword", field("name", $["TagName"]!)),
        repeat(field("annotation", $["Annotation"]!)),
        "]",
      ),

    Annotation: ($) =>
      seq(
        "[",
        semanticToken("parameter", field("name", $["TagName"]!)),
        repeat(field("annotation", $["Annotation"]!)),
        "}",
        repeat(choice($["Annotation"]!, $["AnnAtom"]!)),
        "{",
        semanticToken("parameter", field("closeName", $["TagName"]!)),
        repeat(field("closeAnnotation", $["Annotation"]!)),
        "]",
      ),

    AnnAtom: ($) => choice($["TextChunk"]!, $["TagName"]!, $["EscapedChar"]!),

    TagName: () => /[A-Za-z_:][A-Za-z0-9_.:-]*/,

    EscapedChar: () => /\\./,

    TextChunk: () => /[^[\]{}\s\\]+/,

    Text: ($) => choice($["TextChunk"]!, $["TagName"]!, $["EscapedChar"]!),

    Comment: () => semanticToken("comment", /\[!--(?:[^-]|-[^-]|--[^\]])*--\]/),
  },
});

export default lmnlLanguage;
