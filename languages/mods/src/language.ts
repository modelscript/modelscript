// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules } from "@modelscript/dsl";
import { ModsErrorCode } from "./errors.js";

/**
 * Library of Congress MODS XML language specification (`.mods`, `.mods.xml`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const modsLanguage = language({
  name: "mods",
  displayName: "MODS XML (Metadata Object Description Schema)",
  fileExtensions: [".mods", ".mods.xml"],
  maturity: "experimental",
  errorCodes: ModsErrorCode,
  lsp: {
    fileExtensions: [".mods", ".mods.xml"],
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

export default modsLanguage;
