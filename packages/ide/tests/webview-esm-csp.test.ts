// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ideSrcDir = path.resolve(__dirname, "../src");

describe("Webview ESM & CSP Integrity", () => {
  const checkedFiles = [
    "diagram-editor-provider.ts",
    "simulation-panel.ts",
    "chat-panel.ts",
    "analysis-panel.ts",
    "cosim-panel.ts",
    "tabular-plot-editor-provider.ts",
    "webview/training-studio-panel.ts",
    "webview/base-custom-editor-provider.ts",
    "webview/base-panel.ts",
  ];

  for (const relPath of checkedFiles) {
    it(`${relPath} loads ESM webview bundles with type="module" and cspSource in script-src`, () => {
      const source = fs.readFileSync(path.join(ideSrcDir, relPath), "utf8");
      assert.match(source, /type="module"/, `${relPath} must load split ESM webviews with type="module"`);
      assert.match(
        source,
        /script-src[^;\n]*(?:cspSource|\$\{[^}]*(?:cspSource|scriptSrc)[^}]*\})/,
        `${relPath} must allow webview cspSource in script-src for ESM chunks`,
      );
    });
  }
});
