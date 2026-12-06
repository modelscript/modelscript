// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getRisCompletions, getRisDocumentSymbols, getRisHover, validateRis } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");
const RIS_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-journal-and-book.ris"), "utf-8");

describe("@modelscript/ris — LSP Services", () => {
  it("validates RIS documents via validateRis", () => {
    const clean = validateRis(RIS_SOURCE, "01-journal-and-book.ris");
    assert.equal(clean.length, 0);

    const bad = validateRis("TY  - JOUR\nPY  - badyear\n", "bad.ris");
    assert.ok(bad.some((d) => d.code === "RIS3003"));
    assert.ok(bad.some((d) => d.code === "RIS3002"));
  });

  it("extracts record document symbols via getRisDocumentSymbols", () => {
    const symbols = getRisDocumentSymbols(RIS_SOURCE, "01-journal-and-book.ris");
    assert.equal(symbols.length, 2);
    assert.equal(symbols[0]?.name, "TY - JOUR");
    assert.ok(symbols[0]?.detail?.includes("Analytical Engine"));
    assert.equal(symbols[1]?.name, "TY - BOOK");
    assert.ok(symbols[1]?.children?.some((c) => c.name === "PB"));
  });

  it("provides markdown hover documentation via getRisHover", () => {
    const tyHover = getRisHover(RIS_SOURCE, { line: 0, character: 1 });
    assert.ok(tyHover);
    assert.ok(tyHover.contents.value.includes("TY"));

    const jourHover = getRisHover(RIS_SOURCE, { line: 0, character: 7 });
    assert.ok(jourHover);
    assert.ok(jourHover.contents.value.includes("Journal Article"));
  });

  it("provides RIS tag and TY type completions via getRisCompletions", () => {
    const tagItems = getRisCompletions("P", { line: 0, character: 1 });
    assert.ok(tagItems.some((i) => i.label === "PY"));
    assert.ok(tagItems.some((i) => i.label === "PB"));

    const typeItems = getRisCompletions("TY  - JO", { line: 0, character: 8 });
    assert.ok(typeItems.some((i) => i.label === "JOUR"));
    assert.ok(!typeItems.some((i) => i.label === "BOOK"));
  });
});
