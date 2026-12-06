// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  bondgraphIndexing,
  getBondgraphCompletions,
  getBondgraphDocumentSymbols,
  getBondgraphHover,
  validateBondgraph,
} from "../src/index.js";

const SAMPLE_BG = `SYSTEM SeriesRLC
SE Vin = 10.0
R R1 = 2.0
I L1 = 0.05
C C1 = 0.001
JUNCTION 1 J1
BOND Vin -> J1
BOND J1 -> R1
BOND J1 -> L1
BOND J1 -> C1
END
`;

describe("@modelscript/bondgraph — LSP Services & Indexing", () => {
  it("validates models via validateBondgraph", () => {
    const clean = validateBondgraph(SAMPLE_BG, "rlc.bg");
    assert.equal(clean.filter((d) => d.severity === 1).length, 0);

    const bad = validateBondgraph("SYSTEM Bad\nSE V1 = 5.0\nBOND V1 -> Missing\n");
    assert.ok(bad.some((d) => d.code === "BG2002"));
    assert.ok(bad.some((d) => d.code === "BG4001"));
  });

  it("extracts hierarchical document symbols via getBondgraphDocumentSymbols", () => {
    const symbols = getBondgraphDocumentSymbols(SAMPLE_BG);
    assert.equal(symbols.length, 1);
    const root = symbols[0]!;
    assert.equal(root.name, "SeriesRLC");
    assert.ok(root.children && root.children.length >= 9);

    const names = root.children.map((c) => c.name);
    assert.ok(names.includes("Vin"));
    assert.ok(names.includes("L1"));
    assert.ok(names.includes("C1"));
    assert.ok(names.includes("J1"));
    assert.ok(names.includes("b1"));
  });

  it("provides markdown hover documentation for keywords and declared nodes", () => {
    // Line 3: "I L1 = 0.05"
    const iHover = getBondgraphHover(SAMPLE_BG, { line: 3, character: 0 });
    assert.ok(iHover);
    assert.ok(iHover.contents.value.includes("Inertance"));

    // Hover on node "Vin" on line 1: "SE Vin = 10.0"
    const vinHover = getBondgraphHover(SAMPLE_BG, { line: 1, character: 4 });
    assert.ok(vinHover);
    assert.ok(vinHover.contents.value.includes("Vin"));
    assert.ok(vinHover.contents.value.includes("Vin -> J1"));
  });

  it("provides completions for bond graph keywords and declared nodes", () => {
    const all = getBondgraphCompletions(SAMPLE_BG + "\n", { line: 11, character: 0 });
    const labels = new Set(all.map((i) => i.label));
    assert.ok(labels.has("JUNCTION"));
    assert.ok(labels.has("GY"));
    assert.ok(labels.has("TF"));
    assert.ok(labels.has("Vin"));
    assert.ok(labels.has("J1"));

    const filtered = getBondgraphCompletions(SAMPLE_BG + "\nJU", { line: 11, character: 2 });
    assert.ok(filtered.some((i) => i.label === "JUNCTION"));
  });

  it("supports extension and content sniffing in bondgraphIndexing with negative collision checks", () => {
    assert.equal(bondgraphIndexing.canIndex("rlc.bg", ""), true);
    assert.equal(bondgraphIndexing.canIndex("motor.enp", ""), true);
    assert.equal(bondgraphIndexing.canIndex("drive.enport", ""), true);
    assert.equal(bondgraphIndexing.canIndex("untitled.txt", SAMPLE_BG), true);

    // Negative collision checks (must not falsely match C/C++ or plain prose)
    assert.equal(bondgraphIndexing.canIndex("driver.c", "struct node *p; p->next = 0; p->val = 1;"), false);
    assert.equal(bondgraphIndexing.canIndex("notes.txt", "hello world"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const ctx: DslIndexFileContext = {
      uri: "rlc.bg",
      text: SAMPLE_BG,
      extension: ".bg",
      language: "bondgraph",
      emitSymbol: () => added.length,
      addSymbol: (name) => {
        added.push(name);
        return added.length;
      },
      getFileIndex: () => ({}),
      setParsedModel: (model) => {
        parsedModel = model;
      },
      getParsedModel: () => undefined,
      getDocumentText: () => undefined,
      listDocumentUris: () => [],
      findCompanionUri: () => undefined,
    };

    bondgraphIndexing.indexFile(ctx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("SeriesRLC"));
    assert.ok(added.includes("Vin"));
    assert.ok(added.includes("J1"));
    assert.ok(added.includes("b1"));
  });
});
