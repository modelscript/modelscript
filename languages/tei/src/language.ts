// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules } from "@modelscript/dsl";
import { TeiErrorCode } from "./errors.js";

/**
 * TEI P5 & EpiDoc XML language specification (`.tei`, `.epidoc.xml`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const teiLanguage = language({
  name: "tei",
  displayName: "TEI P5 / EpiDoc XML",
  fileExtensions: [".tei", ".epidoc.xml"],
  maturity: "experimental",
  errorCodes: TeiErrorCode,
  lsp: {
    fileExtensions: [".tei", ".epidoc.xml"],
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

export default teiLanguage;
