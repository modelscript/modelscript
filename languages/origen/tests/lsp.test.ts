// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getOrigenCompletions,
  getOrigenDocumentSymbols,
  getOrigenHover,
  origenIndexing,
  validateOrigen,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/origen — LSP Services & UnifiedWorkspace Indexing", () => {
  const u235Src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-u235-burnup", "u235.ori"), "utf8");
  const co60Src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-co60-decay", "co60.o2"), "utf8");

  it("validates diagnostics via validateOrigen", () => {
    const clean = validateOrigen(u235Src, "u235.ori");
    assert.equal(clean.filter((d) => d.severity === 1).length, 0);

    const broken = validateOrigen("IRP  -5.0 10.0\n", "broken.ori");
    assert.ok(broken.some((d) => d.code === "ORI2002"));
    assert.ok(broken.some((d) => d.code === "ORI3003"));
    assert.ok(broken.some((d) => d.code === "ORI4001"));
  });

  it("extracts hierarchical document symbols via getOrigenDocumentSymbols", () => {
    const symbols = getOrigenDocumentSymbols(u235Src, "u235.ori");
    assert.equal(symbols.length, 1);
    const root = symbols[0]!;
    assert.equal(root.name, "U-235 PWR Burnup and 10-Year Decay");
    assert.ok(root.children && root.children.length >= 4);
    const childNames = new Set(root.children.map((c) => c.name));
    assert.ok(childNames.has("N_922350"));
    assert.ok(childNames.has("N_922380"));
    assert.ok(childNames.has("IRP_1"));
    assert.ok(childNames.has("DEC_1"));
  });

  it("provides hover documentation for ORIGEN cards and ZAI nuclides", () => {
    // Line 6 (0-indexed) in u235.ori: "IRP  300.0 37.5 1 2 4 2"
    const irpHover = getOrigenHover(u235Src, { line: 6, character: 1 }, "u235.ori");
    assert.ok(irpHover);
    assert.ok(irpHover.contents.value.includes("IRP"));

    // Line 2 (0-indexed) in co60.o2: "270600 100.0"
    const coHover = getOrigenHover(co60Src, { line: 2, character: 2 }, "co60.o2");
    assert.ok(coHover);
    assert.ok(coHover.contents.value.includes("Co-60"));
    assert.ok(coHover.contents.value.includes("270600"));
  });

  it("provides prefix-filtered completions via getOrigenCompletions", () => {
    const allItems = getOrigenCompletions(u235Src, { line: 9, character: 0 });
    const labels = new Set(allItems.map((i) => i.label));
    assert.ok(labels.has("TIT"));
    assert.ok(labels.has("LIB"));
    assert.ok(labels.has("IRP"));
    assert.ok(labels.has("DEC"));
    assert.ok(labels.has("922350"));

    const filtered = getOrigenCompletions(u235Src + "\nIR", { line: 11, character: 2 });
    assert.ok(filtered.some((i) => i.label === "IRP"));
    assert.ok(!filtered.some((i) => i.label === "DEC"));
  });

  it("supports extension matching and content sniffing via origenIndexing.canIndex", () => {
    const canIndex = origenIndexing.canIndex!;
    assert.equal(canIndex("burnup.ori", ""), true);
    assert.equal(canIndex("fuel.origen", ""), true);
    assert.equal(canIndex("decay.o2", ""), true);
    assert.equal(canIndex("untitled.txt", "TIT  Test\nDEC  1925.0 1 2 4 0\n270600 100.0\nEND\n"), true);
    assert.equal(canIndex("untitled.txt", "LIB  0 1 2 3\nIRP  300.0 37.5\nEND\n"), true);

    // Negative collision checks
    assert.equal(canIndex("model.mo", "model Foo Real x; equation der(x) = -x; end Foo;"), false);
    assert.equal(canIndex("deck.csmp", "PARAM K=1.0\nDYNAMIC\nY=INTGRL(0.0, -K*Y)\nTIMER FINTIM=5.0\nEND"), false);
    assert.equal(canIndex("deck.mim", "CON(K, 1.0)\nY = INT(K, 0.0)\nFIN(T, 5.0)\nEND"), false);
    assert.equal(canIndex("plain.txt", ""), false);
  });
});
