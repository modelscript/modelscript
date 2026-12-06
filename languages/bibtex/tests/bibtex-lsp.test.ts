// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getBibtexCompletions, getBibtexDefinition, getBibtexDocumentSymbols, getBibtexHover } from "../src/index.js";

const SAMPLE_BIB = `@string{ jrs = "Journal of Roman Studies" }

@article{west1973,
  author = {West, Martin L.},
  title = {Textual Criticism and Editorial Technique},
  journal = jrs,
  month = jan,
  year = {1973}
}

@book{reynolds1991,
  author = {Reynolds, L. D. and Wilson, N. G.},
  title = {Scribes and Scholars},
  publisher = {Oxford University Press},
  crossref = {west1973},
  year = {1991}
}`;

describe("BibTeX LSP Services (@modelscript/bibtex)", () => {
  it("extracts document symbols for @string macros, entries, and fields", () => {
    const syms = getBibtexDocumentSymbols(SAMPLE_BIB);
    assert.equal(syms.length, 3);
    assert.equal(syms[0]!.name, "@string{jrs}");
    assert.equal(syms[0]!.detail, "Journal of Roman Studies");
    assert.equal(syms[1]!.name, "west1973");
    assert.ok(syms[1]!.children && syms[1]!.children.length >= 5);
    assert.equal(syms[2]!.name, "reynolds1991");
    assert.deepEqual(getBibtexDocumentSymbols(""), []);
  });

  it("provides hover with @string macro expansion, month macros, and entry summaries", () => {
    const lines = SAMPLE_BIB.split("\n");
    const journalLine = lines.findIndex((l) => l.includes("journal = jrs"));
    const jrsCol = lines[journalLine]!.indexOf("jrs") + 1;
    const macroHover = getBibtexHover(SAMPLE_BIB, { line: journalLine, character: jrsCol });
    assert.ok(macroHover);
    assert.equal(macroHover.contents.kind, "markdown");
    assert.ok(macroHover.contents.value.includes("Journal of Roman Studies"));

    const monthLine = lines.findIndex((l) => l.includes("month = jan"));
    const janCol = lines[monthLine]!.indexOf("jan") + 1;
    const janHover = getBibtexHover(SAMPLE_BIB, { line: monthLine, character: janCol });
    assert.ok(janHover);
    assert.ok(janHover.contents.value.includes("January"));

    const entryHover = getBibtexHover(SAMPLE_BIB, { line: 2, character: 2 });
    assert.ok(entryHover);
    assert.ok(entryHover.contents.value.includes("west1973"));
  });

  it("provides completions for @ entry types, fields, macros, and keys", () => {
    const afterAt = "@art";
    const typeItems = getBibtexCompletions(afterAt, { line: 0, character: afterAt.length });
    assert.ok(typeItems.some((i) => i.label === "article"));
    assert.ok(typeItems.some((i) => i.label === "manuscript"));

    const fieldItems = getBibtexCompletions(SAMPLE_BIB, { line: 4, character: 2 });
    assert.ok(fieldItems.some((i) => i.label === "author"));
    assert.ok(fieldItems.some((i) => i.label === "jan"));
    assert.ok(fieldItems.some((i) => i.label === "jrs"));
    assert.ok(fieldItems.some((i) => i.label === "west1973"));
  });

  it("resolves go-to-definition for @string macros and crossref keys", () => {
    const lines = SAMPLE_BIB.split("\n");
    const journalLine = lines.findIndex((l) => l.includes("journal = jrs"));
    const jrsCol = lines[journalLine]!.indexOf("jrs") + 1;
    const macroLoc = getBibtexDefinition(SAMPLE_BIB, { line: journalLine, character: jrsCol });
    assert.ok(macroLoc);
    assert.equal(macroLoc.range.start.line, 0);

    const crossrefLine = lines.findIndex((l) => l.includes("crossref = {west1973}"));
    const crossrefCol = lines[crossrefLine]!.indexOf("west1973") + 2;
    const entryLoc = getBibtexDefinition(SAMPLE_BIB, { line: crossrefLine, character: crossrefCol });
    assert.ok(entryLoc);
    assert.equal(entryLoc.range.start.line, 2);
  });
});
