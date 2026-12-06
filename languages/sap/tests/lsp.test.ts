// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { sapIndexing } from "../src/indexing.js";
import { getSapCompletions, getSapDocumentSymbols, getSapHover, validateSap } from "../src/lsp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/sap — LSP Services & Workspace Indexing", () => {
  it("sniffs .s2k, .sap, .sap4 extensions and SAP2000 table markers without false positives", () => {
    assert.strictEqual(sapIndexing.canIndex?.("bridge.s2k", ""), true);
    assert.strictEqual(sapIndexing.canIndex?.("truss.sap", ""), true);
    assert.strictEqual(sapIndexing.canIndex?.("tower.sap4", ""), true);
    assert.strictEqual(
      sapIndexing.canIndex?.("input.txt", 'TABLE:  "JOINT COORDINATES"\n   Joint=1   XorR=0   Y=0   Z=0'),
      true,
    );
    assert.strictEqual(sapIndexing.canIndex?.("input.txt", "END TABLE DATA\n"), true);
    assert.strictEqual(sapIndexing.canIndex?.("model.mo", "model M Real x; equation der(x) = -x; end M;"), false);
  });

  it("provides diagnostics, document symbols, hover, and completions", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-cantilever-beam", "cantilever.s2k"), "utf8");

    const diags = validateSap(src, "cantilever.s2k");
    assert.strictEqual(diags.length, 0);

    const symbols = getSapDocumentSymbols(src, "cantilever.s2k");
    assert.strictEqual(symbols.length, 4);
    assert.strictEqual(symbols[1]?.name, "JOINT COORDINATES");
    assert.strictEqual(symbols[1]?.children?.length, 2);

    // Line 11 is TABLE: "MATERIAL PROPERTIES 02 - BASIC MECHANICAL PROPERTIES"
    const tableHover = getSapHover(src, { line: 11, character: 10 }, "cantilever.s2k");
    assert.ok(tableHover, "Expected hover info on MATERIAL PROPERTIES table header");
    assert.ok(tableHover.contents.value.includes("Material Properties"));

    // Line 12 has Material=STEEL   E1=2.0E8   U12=0.3
    const hover = getSapHover(src, { line: 12, character: 20 }, "cantilever.s2k");
    assert.ok(hover, "Expected hover info on E1");
    assert.ok(hover.contents.value.includes("Elastic Modulus"));

    const completions = getSapCompletions(src, { line: 0, character: 0 }, "cantilever.s2k");
    assert.ok(completions.some((c) => c.label.includes("JOINT COORDINATES")));
    assert.ok(completions.some((c) => c.label === "STEEL"));
  });
});
