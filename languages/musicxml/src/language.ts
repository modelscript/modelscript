// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules } from "@modelscript/dsl";

/** Canonical MusicXML 4.0 partwise structural and notation elements. */
export const MUSICXML_CORE_ELEMENTS = [
  "score-partwise",
  "part-list",
  "score-part",
  "part-name",
  "part",
  "measure",
  "attributes",
  "divisions",
  "time",
  "beats",
  "beat-type",
  "clef",
  "note",
  "pitch",
  "step",
  "alter",
  "octave",
  "duration",
  "rest",
  "chord",
] as const;

export type MusicXmlCoreElement = (typeof MUSICXML_CORE_ELEMENTS)[number];

/**
 * MusicXML score notation language definition (`.musicxml`, `.mxl.xml`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const musicxmlLanguage = language({
  name: "musicxml",
  displayName: "MusicXML",
  fileExtensions: [".musicxml", ".mxl.xml"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".musicxml", ".mxl.xml"],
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

export default musicxmlLanguage;
