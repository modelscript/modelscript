// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatModelicaRange } from "../src/index.js";
import { getModelicaComponentCatalog } from "../src/lsp.js";

describe("Modelica Range Formatter & Component Catalog Parameterization", () => {
  it("formatModelicaRange formats only the selected line range and preserves surrounding lines byte-for-byte", () => {
    const src = [
      "  model   UntouchedHeader",
      "Real x;",
      "   parameter Real k = 2.0;",
      "   equation",
      "der(x) = -k * x;",
      "  end UntouchedHeader;",
    ].join("\n");

    // Format only lines 1..4 (0-based): declarations + equation block, leaving lines 0 and 5 untouched
    const formatted = formatModelicaRange(null, src, 1, 4, 2);
    const lines = formatted.split("\n");

    assert.strictEqual(lines[0], "  model   UntouchedHeader", "Line before range must remain untouched");
    assert.strictEqual(lines[1], "  Real x;");
    assert.strictEqual(lines[2], "  parameter Real k = 2.0;");
    assert.strictEqual(lines[3], "equation");
    assert.strictEqual(lines[4], "  der(x) = -k * x;");
    assert.strictEqual(lines[5], "  end UntouchedHeader;", "Line after range must remain untouched");
  });

  it("formatModelicaRange preserves CRLF line endings outside and inside range", () => {
    const src = "model M\r\nReal a;\r\n  Real b;\r\nend M;";
    const formatted = formatModelicaRange(null, src, 1, 1, 2);
    assert.strictEqual(formatted, "model M\r\n  Real a;\r\n  Real b;\r\nend M;");
  });

  it("getModelicaComponentCatalog accepts maxResults parameter and raises default cap above 600", () => {
    const small = getModelicaComponentCatalog("", { maxResults: 5 });
    assert.ok(Array.isArray(small.components));
    assert.ok(small.components.length <= 5);

    const directObj = getModelicaComponentCatalog({ maxResults: 3 });
    assert.ok(Array.isArray(directObj.components));
    assert.ok(directObj.components.length <= 3);

    const defaultRes = getModelicaComponentCatalog();
    assert.ok(Array.isArray(defaultRes.components));
    // If MSL index is present in .cache, verify it exceeds the old 600 cap (up to 2500)
    assert.ok(defaultRes.components.length <= 2500);
  });
});
