// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lefDefIndexing } from "../src/indexing.js";
import { getLefDefCompletions, getLefDefDocumentSymbols, getLefDefHover, validateLefDef } from "../src/lsp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/lef-def — LSP Services & Workspace Indexing", () => {
  it("validates LEF and DEF examples and extracts hierarchical document symbols", () => {
    const lefSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-inv-cell", "inv.lef"), "utf8");
    const defSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-top-floorplan", "chip.def"), "utf8");

    assert.strictEqual(validateLefDef(lefSrc, "inv.lef").length, 0);
    assert.strictEqual(validateLefDef(defSrc, "chip.def").length, 0);

    const lefSymbols = getLefDefDocumentSymbols(lefSrc, "inv.lef");
    assert.ok(lefSymbols.some((s) => s.name === "metal1"));
    const invSym = lefSymbols.find((s) => s.name === "INVX1");
    assert.ok(invSym);
    assert.ok(invSym.children?.some((c) => c.name === "A"));
    assert.ok(invSym.children?.some((c) => c.name === "Y"));

    const defSymbols = getLefDefDocumentSymbols(defSrc, "chip.def");
    const designSym = defSymbols.find((s) => s.name === "mini_alu");
    assert.ok(designSym);
    assert.ok(designSym.children?.some((c) => c.name === "u0"));
    assert.ok(designSym.children?.some((c) => c.name === "n_mid"));
  });

  it("provides hover documentation and keyword/symbol completions", () => {
    const lefSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-inv-cell", "inv.lef"), "utf8");
    const defSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-top-floorplan", "chip.def"), "utf8");

    // Hover on MACRO keyword (line 10, col 1)
    const hoverMacroKw = getLefDefHover(lefSrc, { line: 10, character: 1 }, "inv.lef");
    assert.ok(hoverMacroKw !== null);
    assert.ok(hoverMacroKw.contents.value.includes("MACRO"));

    // Hover on INVX1 symbol (line 10, col 7)
    const hoverInvx1 = getLefDefHover(lefSrc, { line: 10, character: 7 }, "inv.lef");
    assert.ok(hoverInvx1 !== null);
    assert.ok(hoverInvx1.contents.value.includes("INVX1"));

    // Hover on DIEAREA keyword in DEF (line 3, col 2)
    const hoverDieArea = getLefDefHover(defSrc, { line: 3, character: 2 }, "chip.def");
    assert.ok(hoverDieArea !== null);
    assert.ok(hoverDieArea.contents.value.includes("DIEAREA"));

    const kwCompletions = getLefDefCompletions("COM", { line: 0, character: 3 }, "chip.def");
    assert.ok(kwCompletions.some((c) => c.label === "COMPONENTS"));

    const symCompletions = getLefDefCompletions(lefSrc, { line: 0, character: 0 }, "inv.lef");
    assert.ok(symCompletions.some((c) => c.label === "metal1"));
    assert.ok(symCompletions.some((c) => c.label === "INVX1"));
  });

  it("sniffs LEF/DEF content accurately and rejects unrelated files in canIndex", () => {
    const lefSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-inv-cell", "inv.lef"), "utf8");
    const defSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-top-floorplan", "chip.def"), "utf8");

    assert.strictEqual(lefDefIndexing.canIndex?.("cells.lef", ""), true);
    assert.strictEqual(lefDefIndexing.canIndex?.("top.def", ""), true);
    assert.strictEqual(lefDefIndexing.canIndex?.("untitled.txt", lefSrc), true);
    assert.strictEqual(lefDefIndexing.canIndex?.("untitled.txt", defSrc), true);

    assert.strictEqual(lefDefIndexing.canIndex?.("model.mo", "model Pendulum\n  Real x;\nend Pendulum;"), false);
    assert.strictEqual(lefDefIndexing.canIndex?.("main.c", "int main(void) { return 0; }"), false);
    assert.strictEqual(lefDefIndexing.canIndex?.("notes.txt", "VERSION 5.8 ;\n# nothing else"), false);
  });
});
