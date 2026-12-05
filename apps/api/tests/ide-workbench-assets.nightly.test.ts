// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { resolveIdeServerDistFallbackAsset } from "../src/services/ide-workbench-service.js";

describe("resolveIdeServerDistFallbackAsset", () => {
  it("resolves ModelicaStandardLibrary_v4.1.0.zip from scripts/", () => {
    const resolved = resolveIdeServerDistFallbackAsset("ModelicaStandardLibrary_v4.1.0.zip");
    assert.ok(resolved, "Expected MSL zip asset to resolve");
    assert.strictEqual(resolved.contentType, "application/zip");
    assert.ok(
      resolved.filePath.endsWith(path.join("scripts", "ModelicaStandardLibrary_v4.1.0.zip")),
      `Unexpected path: ${resolved.filePath}`,
    );
  });

  it("resolves msl-icons.json.gz from packages/lsp", () => {
    const resolved = resolveIdeServerDistFallbackAsset("msl-icons.json.gz");
    assert.ok(resolved, "Expected msl-icons.json.gz to resolve");
    assert.strictEqual(resolved.contentType, "application/gzip");
  });

  it("rejects path traversal and unknown extensions", () => {
    assert.strictEqual(resolveIdeServerDistFallbackAsset("../package.json"), null);
    assert.strictEqual(resolveIdeServerDistFallbackAsset("..\\package.json"), null);
    assert.strictEqual(resolveIdeServerDistFallbackAsset("secret.txt"), null);
    assert.strictEqual(resolveIdeServerDistFallbackAsset(""), null);
  });
});
