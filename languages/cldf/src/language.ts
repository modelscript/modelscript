// SPDX-License-Identifier: AGPL-3.0-or-later

import { createJsonLanguage } from "@modelscript/dsl";
import { CldfErrorCode } from "./errors.js";

/**
 * CLDF (Cross-Linguistic Data Format) Frictionless Table Schema JSON language definition
 * (`.cldf.json`), compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const cldfLanguage = createJsonLanguage("cldf", {
  displayName: "CLDF Table Schema (JSON)",
  fileExtensions: [".cldf.json"],
  maturity: "experimental",
  errorCodes: CldfErrorCode,
  lsp: {
    fileExtensions: [".cldf.json"],
    folding: ["JsonObject", "JsonArray"],
    outline: ["JsonPair"],
  },
});

export default cldfLanguage;
