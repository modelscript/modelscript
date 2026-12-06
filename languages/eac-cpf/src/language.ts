// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules } from "@modelscript/dsl";
import { EacCpfErrorCode } from "./errors.js";

/**
 * Encoded Archival Context (EAC-CPF) XML language specification (`.eac`, `.eac-cpf.xml`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const eacCpfLanguage = language({
  name: "eac-cpf",
  displayName: "EAC-CPF XML (Encoded Archival Context)",
  fileExtensions: [".eac", ".eac-cpf.xml"],
  maturity: "experimental",
  errorCodes: EacCpfErrorCode,
  lsp: {
    fileExtensions: [".eac", ".eac-cpf.xml"],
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

export default eacCpfLanguage;
