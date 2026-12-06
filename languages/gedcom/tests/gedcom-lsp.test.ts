// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getGedcomCompletions,
  getGedcomDefinition,
  getGedcomDocumentSymbols,
  getGedcomHover,
  validateGedcom,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.resolve(__dirname, "../examples/pendelton-family.ged"), "utf-8");

describe("@modelscript/gedcom LSP", () => {
  it("validateGedcom returns zero diagnostics on valid GEDCOM file", () => {
    assert.deepEqual(validateGedcom(SAMPLE), []);
  });

  it("getGedcomDocumentSymbols extracts HEAD, INDI, FAM, and TRLR records", () => {
    const symbols = getGedcomDocumentSymbols(SAMPLE);
    assert.ok(symbols.some((s) => s.name === "HEAD"));
    assert.ok(symbols.some((s) => s.name === "Arthur Pendelton (@I1@)"));
    assert.ok(symbols.some((s) => s.name.includes("@F1@ FAM")));
    assert.ok(symbols.some((s) => s.name === "TRLR"));
  });

  it("getGedcomHover returns record summaries on @XREF@ pointers and docs on GEDCOM tags", () => {
    const lines = SAMPLE.split("\n");
    const husbLine = lines.findIndex((l) => l.includes("1 HUSB @I1@"));
    const husbXrefChar = (lines[husbLine] ?? "").indexOf("@I1@") + 1;
    const xrefHover = getGedcomHover(SAMPLE, { line: husbLine, character: husbXrefChar });
    assert.ok(xrefHover);
    assert.match(xrefHover.contents.value, /Arthur \/Pendelton\//);
    assert.match(xrefHover.contents.value, /14 MAY 1920/);

    const tagHover = getGedcomHover(SAMPLE, { line: husbLine, character: 3 });
    assert.ok(tagHover);
    assert.match(tagHover.contents.value, /GEDCOM Tag `HUSB`/);
  });

  it("getGedcomDefinition resolves @XREF@ pointer usages to level-0 record definitions", () => {
    const lines = SAMPLE.split("\n");
    const chilLine = lines.findIndex((l) => l.includes("1 CHIL @I3@"));
    const chilChar = (lines[chilLine] ?? "").indexOf("@I3@") + 1;
    const defLoc = getGedcomDefinition(SAMPLE, { line: chilLine, character: chilChar });
    assert.ok(defLoc);
    const expectedLine = lines.findIndex((l) => l.startsWith("0 @I3@ INDI"));
    assert.equal(defLoc.range.start.line, expectedLine);
  });

  it("getGedcomCompletions suggests GEDCOM tags and existing @XREF@ records", () => {
    const all = getGedcomCompletions(SAMPLE, { line: 0, character: 0 });
    assert.ok(all.some((c) => c.label === "INDI"));
    assert.ok(all.some((c) => c.label === "@I1@"));
    assert.ok(all.some((c) => c.label === "@F1@"));

    const lines = SAMPLE.split("\n");
    const filtered = getGedcomCompletions(SAMPLE + "\n1 HUSB @I", {
      line: lines.length,
      character: 9,
    });
    assert.ok(filtered.some((c) => c.label === "@I1@"));
    assert.ok(!filtered.some((c) => c.label === "HEAD"));
  });
});
