// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules } from "@modelscript/dsl";
import { Ead3ErrorCode } from "./errors.js";

/**
 * Encoded Archival Description 3 (EAD3) XML language specification (`.ead`, `.ead3.xml`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const ead3Language = language({
  name: "ead3",
  displayName: "EAD3 XML (Encoded Archival Description)",
  fileExtensions: [".ead", ".ead3.xml"],
  maturity: "experimental",
  errorCodes: Ead3ErrorCode,
  lsp: {
    fileExtensions: [".ead", ".ead3.xml"],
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

export default ead3Language;
