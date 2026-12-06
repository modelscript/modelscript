// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules } from "@modelscript/dsl";

/** Canonical Music Encoding Initiative (MEI) structural and notation elements. */
export const MEI_CORE_ELEMENTS = [
  "mei",
  "meiHead",
  "music",
  "body",
  "mdiv",
  "score",
  "scoreDef",
  "staffGrp",
  "staffDef",
  "section",
  "measure",
  "staff",
  "layer",
  "note",
  "rest",
  "chord",
  "beam",
  "app",
  "lem",
  "rdg",
] as const;

export type MeiCoreElement = (typeof MEI_CORE_ELEMENTS)[number];

/**
 * Music Encoding Initiative (MEI XML) language definition (`.mei`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const meiLanguage = language({
  name: "mei",
  displayName: "Music Encoding Initiative (MEI)",
  fileExtensions: [".mei"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".mei"],
    folding: ["Element", { rule: "COMMENT", kind: "comment", defaultCollapsed: true }],
    outline: ["Element"],
  },

  extras: ($) => {
    const comment = $["COMMENT"];
    const pi = $["PROCESSING_INSTRUCTION"];
    return comment && pi
      ? [/[ \t\r\n]+/, semanticToken("comment", comment), semanticToken("macro", pi)]
      : [/[ \t\r\n]+/];
  },

  rules: xmlRules,
});

export default meiLanguage;
