// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getCtsCompletions, getCtsDocumentSymbols, getCtsHover, validateCts } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");
const ILIAD_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-iliad-corpus.cex"), "utf-8");

describe("@modelscript/cts — LSP Services", () => {
  it("validates CEX documents via validateCts", () => {
    const clean = validateCts(ILIAD_SOURCE, "01-iliad-corpus.cex");
    assert.equal(clean.length, 0);

    const invalid = validateCts("#!unknown\n#!ctsdata\nurn:cts:bad#text\n", "bad.cex");
    assert.ok(invalid.some((d) => d.code === "CTS2001"));
    assert.ok(invalid.some((d) => d.code === "CTS3001"));
  });

  it("extracts hierarchical block and passage symbols via getCtsDocumentSymbols", () => {
    const symbols = getCtsDocumentSymbols(ILIAD_SOURCE, "01-iliad-corpus.cex");
    const names = symbols.map((s) => s.name);
    assert.ok(names.includes("#!cexversion"));
    assert.ok(names.includes("#!citelibrary"));
    assert.ok(names.includes("#!ctscatalog"));
    assert.ok(names.includes("#!ctsdata"));

    const ctsData = symbols.find((s) => s.name === "#!ctsdata");
    assert.ok(ctsData?.children?.some((c) => c.name === "urn:cts:greekLit:tlg0012.tlg001.msA:1.1"));
  });

  it("provides markdown hover documentation via getCtsHover", () => {
    // Line 12: `#!ctsdata`
    const lines = ILIAD_SOURCE.split(/\r?\n/);
    const ctsLine = lines.findIndex((l) => l.trim() === "#!ctsdata");
    assert.ok(ctsLine >= 0);

    const blockHover = getCtsHover(ILIAD_SOURCE, { line: ctsLine, character: 2 });
    assert.ok(blockHover);
    assert.ok(blockHover.contents.value.includes("#!ctsdata"));

    const passageLine = ctsLine + 1;
    const urnHover = getCtsHover(ILIAD_SOURCE, { line: passageLine, character: 10 });
    assert.ok(urnHover);
    assert.ok(urnHover.contents.value.includes("greekLit"));
    assert.ok(urnHover.contents.value.includes("tlg0012.tlg001.msA"));
  });

  it("provides block header and CTS URN completions via getCtsCompletions", () => {
    const headerItems = getCtsCompletions("#!cts", { line: 0, character: 5 });
    assert.ok(headerItems.some((i) => i.label === "#!ctsdata"));
    assert.ok(headerItems.some((i) => i.label === "#!ctscatalog"));

    const urnItems = getCtsCompletions(ILIAD_SOURCE + "\nurn:cts:", { line: 16, character: 8 });
    assert.ok(urnItems.some((i) => i.label === "urn:cts:greekLit:tlg0012.tlg001.msA:1.1"));
  });
});
