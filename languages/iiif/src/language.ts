// SPDX-License-Identifier: AGPL-3.0-or-later

import { createJsonLanguage } from "@modelscript/dsl";

/**
 * IIIF Presentation API 3.0 manifest language definition (`.iiif.json`, `.iiif`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const iiifLanguage = createJsonLanguage("iiif", {
  displayName: "IIIF Presentation API 3.0",
  fileExtensions: [".iiif.json", ".iiif"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".iiif.json", ".iiif"],
    folding: ["JsonObject", "JsonArray"],
    outline: ["JsonPair"],
  },
});

export default iiifLanguage;
