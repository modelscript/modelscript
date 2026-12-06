// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getHarrisMatrixCompletions,
  getHarrisMatrixDefinition,
  getHarrisMatrixDocumentSymbols,
  getHarrisMatrixHover,
} from "../src/index.js";

const SAMPLE_HM = `matrix Trench_A {
  unit 101 {
    type: deposit;
    period: "Modern";
    edtf: "1920";
    above: 102;
  }
  unit 102 {
    type: cut;
    period: "Medieval";
    edtf: "1350/1400";
  }
}`;

describe("Harris Matrix LSP Services (@modelscript/harris-matrix)", () => {
  it("extracts document symbols enriched with stratigraphic layers", () => {
    const syms = getHarrisMatrixDocumentSymbols(SAMPLE_HM);
    assert.equal(syms.length, 1);
    assert.equal(syms[0]!.name, "Trench_A");
    assert.equal(syms[0]!.children?.length, 2);
    assert.equal(syms[0]!.children![0]!.name, "unit 101");
    assert.ok(syms[0]!.children![0]!.detail?.includes("layer 0"));
    assert.ok(syms[0]!.children![1]!.detail?.includes("layer 1"));
    assert.deepEqual(getHarrisMatrixDocumentSymbols(""), []);
  });

  it("provides hover for stratigraphic units, EDTF bounds, and keywords", () => {
    const lines = SAMPLE_HM.split("\n");
    const aboveLine = lines.findIndex((l) => l.includes("above: 102"));
    const refCol = lines[aboveLine]!.indexOf("102") + 1;
    const unitHover = getHarrisMatrixHover(SAMPLE_HM, { line: aboveLine, character: refCol });
    assert.ok(unitHover);
    assert.equal(unitHover.contents.kind, "markdown");
    assert.ok(unitHover.contents.value.includes("Unit `102`"));
    assert.ok(unitHover.contents.value.includes("1350 .. 1400"));

    const kwHover = getHarrisMatrixHover(SAMPLE_HM, { line: 2, character: 11 }); // deposit
    assert.ok(kwHover);
    assert.ok(kwHover.contents.value.includes("deposit"));
  });

  it("provides context-aware completions for unit types, stratigraphic targets, and keywords", () => {
    const typeLine = "  type: ";
    const typeItems = getHarrisMatrixCompletions(typeLine, { line: 0, character: typeLine.length });
    assert.equal(typeItems.length, 5);
    assert.ok(typeItems.some((i) => i.label === "deposit"));
    assert.ok(typeItems.some((i) => i.label === "cut"));

    const lines = SAMPLE_HM.split("\n");
    const aboveLine = lines.findIndex((l) => l.includes("above: 102"));
    const aboveCol = lines[aboveLine]!.indexOf("above:") + 7;
    const targetItems = getHarrisMatrixCompletions(SAMPLE_HM, { line: aboveLine, character: aboveCol });
    assert.ok(targetItems.some((i) => i.label === "101"));
    assert.ok(targetItems.some((i) => i.label === "102"));

    const general = getHarrisMatrixCompletions(SAMPLE_HM, { line: 0, character: 0 });
    assert.ok(general.some((i) => i.label === "matrix"));
    assert.ok(general.some((i) => i.label === "unit"));
  });

  it("resolves go-to-definition from stratigraphic references to unit declaration", () => {
    const lines = SAMPLE_HM.split("\n");
    const aboveLine = lines.findIndex((l) => l.includes("above: 102"));
    const refCol = lines[aboveLine]!.indexOf("102") + 1;
    const loc = getHarrisMatrixDefinition(SAMPLE_HM, { line: aboveLine, character: refCol });
    assert.ok(loc);
    const declLine = lines.findIndex((l) => l.includes("unit 102"));
    assert.equal(loc.range.start.line, declLine);
  });
});
