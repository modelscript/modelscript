// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { blifIndexing } from "../src/indexing.js";
import { getBlifCompletions, getBlifDocumentSymbols, getBlifHover, validateBlif } from "../src/lsp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/blif — LSP Services & Workspace Indexing", () => {
  it("validates BLIF files and extracts hierarchical document symbols", () => {
    const adderSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-full-adder", "full_adder.blif"), "utf8");
    const diags = validateBlif(adderSrc, "full_adder.blif");
    assert.strictEqual(diags.length, 0);

    const symbols = getBlifDocumentSymbols(adderSrc, "full_adder.blif");
    assert.strictEqual(symbols.length, 1);
    const modelSym = symbols[0];
    assert.ok(modelSym);
    assert.strictEqual(modelSym.name, "full_adder");
    assert.ok(modelSym.children?.some((c) => c.name === "a"));
    assert.ok(modelSym.children?.some((c) => c.name === "sum"));
    assert.ok(modelSym.children?.some((c) => c.name === "cout"));
  });

  it("provides hover documentation and directive/signal completions", () => {
    const toggleSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-toggle-latch", "toggle.blif"), "utf8");

    // Hover on ".latch" (line 4, col 2)
    const hoverLatch = getBlifHover(toggleSrc, { line: 4, character: 2 }, "toggle.blif");
    assert.ok(hoverLatch !== null);
    assert.ok(hoverLatch.contents.value.includes(".latch"));

    // Hover on "re" latch mode (line 4, col 11)
    const hoverMode = getBlifHover(toggleSrc, { line: 4, character: 11 }, "toggle.blif");
    assert.ok(hoverMode !== null);
    assert.ok(hoverMode.contents.value.includes("Rising-edge"));

    // Hover on signal "q" (line 2, col 9)
    const hoverSignal = getBlifHover(toggleSrc, { line: 2, character: 9 }, "toggle.blif");
    assert.ok(hoverSignal !== null);
    assert.ok(hoverSignal.contents.value.includes("q"));

    const directiveCompletions = getBlifCompletions(".na", { line: 0, character: 3 }, "toggle.blif");
    assert.ok(directiveCompletions.some((c) => c.label === ".names"));

    const allCompletions = getBlifCompletions(toggleSrc, { line: 5, character: 0 }, "toggle.blif");
    assert.ok(allCompletions.some((c) => c.label === "clk"));
    assert.ok(allCompletions.some((c) => c.label === ".latch"));
  });

  it("sniffs BLIF content accurately and rejects unrelated languages in canIndex", () => {
    const adderSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-full-adder", "full_adder.blif"), "utf8");
    const toggleSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-toggle-latch", "toggle.blif"), "utf8");

    assert.strictEqual(blifIndexing.canIndex?.("full_adder.blif", ""), true);
    assert.strictEqual(blifIndexing.canIndex?.("fsm.mv", ""), true);
    assert.strictEqual(blifIndexing.canIndex?.("untitled.txt", adderSrc), true);
    assert.strictEqual(blifIndexing.canIndex?.("untitled.txt", toggleSrc), true);

    assert.strictEqual(blifIndexing.canIndex?.("model.mo", "model Pendulum\n  Real x;\nend Pendulum;"), false);
    assert.strictEqual(blifIndexing.canIndex?.("main.c", "int main(void) { return 0; }"), false);
    assert.strictEqual(blifIndexing.canIndex?.("readme.md", "# Berkeley BLIF\n"), false);
  });
});
