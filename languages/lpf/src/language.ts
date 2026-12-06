// SPDX-License-Identifier: AGPL-3.0-or-later

import { createJsonLanguage } from "@modelscript/dsl";

/**
 * Linked Places Format (LPF / GeoJSON-T) language definition (`.lpf.json`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const lpfLanguage = createJsonLanguage("lpf", {
  displayName: "Linked Places Format (GeoJSON-T)",
  fileExtensions: [".lpf.json"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".lpf.json"],
    folding: ["JsonObject", "JsonArray"],
    outline: ["JsonPair"],
  },
});

export default lpfLanguage;
