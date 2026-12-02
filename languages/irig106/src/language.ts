// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInIrig106LibrarySync } from "./catalog/library-package-adapter.js";
import { Irig106ErrorCode } from "./errors.js";
import { irig106Indexing } from "./indexing.js";

/**
 * DSL language specification for IRIG 106 Chapter 9 TMATS (.tmats, .tmt, .tma).
 */
export const irig106Language = language({
  name: "irig106",
  fileExtensions: [".tmats", ".tmt", ".tma"],
  maturity: "beta",
  indexing: irig106Indexing,
  lsp: {
    fileExtensions: [".tmats", ".tmt", ".tma"],
  },
  ui: {
    panels: [
      {
        id: "irig106Editor",
        viewType: "modelscript.irig106Editor",
        title: "IRIG 106 TMATS PCM Commutator & Telemetry Viewer",
        shortTitle: "IRIG 106",
        selector: ["*.tmats", "*.tmt", "*.tma"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/Irig106Panel.tsx",
        artifactViewTypes: ["irig106", "tmats"],
      },
    ],
  },

  errorCodes: Irig106ErrorCode,

  extras: () => [/\s+/],

  rules: {
    TmatsFile: ($) =>
      repeat(choice($["GeneralAttribute"]!, $["GroupAttribute"]!, $["CommentAttribute"]!, $["LineComment"]!)),

    GeneralAttribute: ($) =>
      seq(
        semanticToken("namespace", "G\\"),
        field("subCode", semanticToken("property", $["SubCode"]!)),
        semanticToken("operator", ":"),
        field("value", $["ValueExpr"]!),
        semanticToken("operator", ";"),
      ),

    GroupAttribute: ($) =>
      seq(
        field("group", $["GroupPrefix"]!),
        field("subCode", semanticToken("property", $["SubCode"]!)),
        semanticToken("operator", ":"),
        field("value", $["ValueExpr"]!),
        semanticToken("operator", ";"),
      ),

    CommentAttribute: ($) =>
      seq(
        semanticToken("keyword", "COMMENT"),
        semanticToken("operator", ":"),
        field("text", semanticToken("string", $["ValueExpr"]!)),
        semanticToken("operator", ";"),
      ),

    SubCode: ($) => seq($["CodeAtom"]!, repeat(seq(semanticToken("operator", "\\"), $["CodeAtom"]!))),

    ValueExpr: ($) =>
      repeat(
        choice(
          $["CodeAtom"]!,
          semanticToken("keyword", "COMMENT"),
          semanticToken("operator", choice("/", "+", ",", "(", ")", "%", "=", "*", "\\")),
        ),
      ),

    GroupPrefix: () => semanticToken("namespace", /[TMPDCRBSVH]-\d+\\/),
    CodeAtom: () => semanticToken("variable", /[A-Za-z0-9_.-]+/),
    LineComment: () => semanticToken("comment", /(?:\/\/[^\r\n]*|#[^\r\n]*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInIrig106LibrarySync();
