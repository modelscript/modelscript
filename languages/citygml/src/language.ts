// SPDX-License-Identifier: AGPL-3.0-or-later

import { language, semanticToken, xmlRules } from "@modelscript/dsl";
import { CityGmlErrorCode } from "./errors.js";

/**
 * OGC CityGML 2.0/3.0 Heritage 3D/HBIM XML language specification (`.gml`, `.citygml`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const citygmlLanguage = language({
  name: "citygml",
  displayName: "OGC CityGML 2.0/3.0 (Heritage BIM)",
  fileExtensions: [".gml", ".citygml"],
  maturity: "experimental",
  errorCodes: CityGmlErrorCode,
  lsp: {
    fileExtensions: [".gml", ".citygml"],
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

export default citygmlLanguage;
