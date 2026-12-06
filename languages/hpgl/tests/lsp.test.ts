// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getHpglCompletions, getHpglDocumentSymbols, getHpglHover, hpglIndexing, validateHpgl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

const BOX_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-plotter-box", "box.hpgl"), "utf-8");
const BODE_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "02-bode-grid", "bode.plt"), "utf-8");

type IndexContext = Parameters<NonNullable<typeof hpglIndexing.indexFile>>[0];

describe("@modelscript/hpgl — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates HP-GL diagnostics via validateHpgl", () => {
    const cleanDiags = validateHpgl(BOX_SOURCE, "box.hpgl");
    assert.equal(cleanDiags.length, 0);

    const badDiags = validateHpgl("IN;ZZ10;SP0;", "bad.hpgl");
    assert.ok(badDiags.some((d) => d.code === "HPGL2001" && d.severity === 1));
  });

  it("extracts hierarchical document symbols via getHpglDocumentSymbols", () => {
    const boxSymbols = getHpglDocumentSymbols(BOX_SOURCE, "box.hpgl");
    assert.equal(boxSymbols.length, 1);
    const root = boxSymbols[0];
    assert.ok(root);
    assert.equal(root.name, "box");
    const cmdNames = (root.children ?? []).map((c) => c.name);
    assert.ok(cmdNames.includes("IN"));
    assert.ok(cmdNames.includes("SP"));
    assert.ok(cmdNames.includes("PD"));
    assert.ok(cmdNames.includes("CI"));

    const bodeSymbols = getHpglDocumentSymbols(BODE_SOURCE, "bode.plt");
    const bodeRoot = bodeSymbols[0];
    assert.ok(bodeRoot);
    assert.ok((bodeRoot.children ?? []).some((c) => c.name === "SC"));
    assert.ok((bodeRoot.children ?? []).some((c) => c.name === "LB"));
  });

  it("provides markdown hover documentation via getHpglHover", () => {
    // Hover over `SP` in `IN;SP1;` on line 0
    const spHover = getHpglHover(BOX_SOURCE, { line: 0, character: 3 }, "box.hpgl");
    assert.ok(spHover);
    assert.ok(spHover.contents.value.includes("Select Pen"));

    // Hover over `CI` in `CI250;` on line 4
    const ciHover = getHpglHover(BOX_SOURCE, { line: 4, character: 1 }, "box.hpgl");
    assert.ok(ciHover);
    assert.ok(ciHover.contents.value.includes("Circle"));
  });

  it("provides HP-GL command completions via getHpglCompletions", () => {
    const allItems = getHpglCompletions(BOX_SOURCE.trimEnd() + "\n", { line: 6, character: 0 }, "box.hpgl");
    const labels = new Set(allItems.map((i) => i.label));
    assert.ok(labels.has("IN"));
    assert.ok(labels.has("PU"));
    assert.ok(labels.has("PD"));
    assert.ok(labels.has("CI"));

    const filtered = getHpglCompletions(BOX_SOURCE.trimEnd() + "\nP", { line: 6, character: 1 }, "box.hpgl");
    assert.ok(filtered.some((i) => i.label === "PU"));
    assert.ok(filtered.some((i) => i.label === "PD"));
    assert.ok(!filtered.some((i) => i.label === "IN"));
  });

  it("supports UnifiedWorkspace indexing and negative collision checks via hpglIndexing", () => {
    assert.equal(hpglIndexing.canIndex("box.hpgl", ""), true);
    assert.equal(hpglIndexing.canIndex("bode.plt", ""), true);
    assert.equal(hpglIndexing.canIndex("drawing.hpg", ""), true);
    assert.equal(hpglIndexing.canIndex("snippet.txt", "IN;SP1;"), true);
    assert.equal(hpglIndexing.canIndex("snippet.txt", "SP1;PU0,0;"), true);
    assert.equal(hpglIndexing.canIndex("snippet.txt", "PU0,0;PD100,100;"), true);
    assert.equal(hpglIndexing.canIndex("snippet.txt", "PD100,100;"), true);
    assert.equal(hpglIndexing.canIndex("snippet.txt", "PA0,0;"), true);

    // Negative collision checks
    assert.equal(hpglIndexing.canIndex("notes.txt", "hello world"), false);
    assert.equal(
      hpglIndexing.canIndex("pendulum.mo", "model Pendulum Real x; equation der(x) = -x; end Pendulum;"),
      false,
    );
    assert.equal(hpglIndexing.canIndex("deck.csmp", "TITLE TEST\nPARAM K=1\nDYNAMIC\nY=INTGRL(0,K)\nEND"), false);
    assert.equal(hpglIndexing.canIndex("prog.alg", "begin real x; x := 1.0; end"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const mockCtx = {
      uri: "bode.plt",
      text: BODE_SOURCE,
      setParsedModel(model: unknown) {
        parsedModel = model;
      },
      addSymbol(name: string) {
        added.push(name);
        return added.length;
      },
    } as unknown as IndexContext;

    hpglIndexing.indexFile?.(mockCtx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("bode"));
    assert.ok(added.includes("input_window"));
    assert.ok(added.includes("scaling_window"));
    assert.ok(added.includes("pen_2"));
    assert.ok(added.includes("GAIN (dB)"));
  });
});
