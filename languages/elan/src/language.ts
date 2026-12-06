// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules } from "@modelscript/dsl";
import { ElanErrorCode } from "./errors.js";

/**
 * ELAN Annotation Format (EAF) XML language specification (`.eaf`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const elanLanguage = language({
  name: "elan",
  displayName: "ELAN Annotation Format (EAF)",
  fileExtensions: [".eaf"],
  maturity: "experimental",
  errorCodes: ElanErrorCode,
  lsp: {
    fileExtensions: [".eaf"],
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

export default elanLanguage;
