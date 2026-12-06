// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getMimicCompletions,
  getMimicDocumentSymbols,
  getMimicHover,
  mimicIndexing,
  validateMimic,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/mimic — LSP Services & UnifiedWorkspace Indexing", () => {
  const springSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-damped-spring", "spring.mimic"), "utf8");

  it("validates diagnostics via validateMimic", () => {
    const clean = validateMimic(springSrc, "spring.mimic");
    assert.equal(clean.filter((d) => d.severity === 1).length, 0);

    const broken = validateMimic("Y = INT(UNKNOWN_VAR, 0.0)\n", "broken.mim");
    assert.ok(broken.some((d) => d.code === "MIMIC2002"));
    assert.ok(broken.some((d) => d.code === "MIMIC4001"));
  });

  it("extracts hierarchical document symbols via getMimicDocumentSymbols", () => {
    const symbols = getMimicDocumentSymbols(springSrc, "spring.mimic");
    assert.equal(symbols.length, 1);
    const root = symbols[0]!;
    assert.equal(root.name, "MIMIC DAMPED SPRING MASS");
    assert.ok(root.children && root.children.length >= 8);
    const childNames = new Set(root.children.map((c) => c.name));
    assert.ok(childNames.has("M"));
    assert.ok(childNames.has("K"));
    assert.ok(childNames.has("C"));
    assert.ok(childNames.has("XDD"));
    assert.ok(childNames.has("V"));
    assert.ok(childNames.has("X"));
  });

  it("provides hover documentation for MIMIC keywords and declared symbols", () => {
    // Line 4 (0-indexed): "  V = INT(XDD, V0)"
    const intHover = getMimicHover(springSrc, { line: 4, character: 7 });
    assert.ok(intHover);
    assert.ok(intHover.contents.value.includes("INT"));

    // Line 1 (0-indexed): "  CON(M, 2.0, K, 8.0, C, 0.4)"
    const mHover = getMimicHover(springSrc, { line: 1, character: 6 });
    assert.ok(mHover);
    assert.ok(mHover.contents.value.includes("CON `M`"));
  });

  it("provides prefix-filtered completions via getMimicCompletions", () => {
    const allItems = getMimicCompletions(springSrc, { line: 10, character: 0 });
    const labels = new Set(allItems.map((i) => i.label));
    assert.ok(labels.has("INT"));
    assert.ok(labels.has("CON"));
    assert.ok(labels.has("PAR"));
    assert.ok(labels.has("FIN"));
    assert.ok(labels.has("XDD"));

    const filtered = getMimicCompletions(springSrc + "IN", { line: 10, character: 2 });
    assert.ok(filtered.some((i) => i.label === "INT"));
    assert.ok(!filtered.some((i) => i.label === "CON"));
  });

  it("supports extension matching and content sniffing via mimicIndexing.canIndex", () => {
    const canIndex = mimicIndexing.canIndex!;
    assert.equal(canIndex("oscillator.mim", ""), true);
    assert.equal(canIndex("spring.mimic", ""), true);
    assert.equal(canIndex("legacy.midas", ""), true);
    assert.equal(canIndex("untitled.txt", "CON(K, 1.0)\nY = INT(K, 0.0)\nFIN(T, 5.0)\n"), true);

    // Negative collision checks
    assert.equal(canIndex("model.mo", "model Foo Real x; equation der(x) = -x; end Foo;"), false);
    assert.equal(canIndex("deck.csmp", "PARAM K=1.0\nDYNAMIC\nY=INTGRL(0.0, -K*Y)\nTIMER FINTIM=5.0\nEND"), false);
    assert.equal(canIndex("plain.txt", ""), false);
  });
});
