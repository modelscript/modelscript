// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getPalasmCompletions,
  getPalasmDocumentSymbols,
  getPalasmHover,
  palasmIndexing,
  validatePalasm,
} from "../src/index.js";

const DECODER_PAL = `; PALASM2 Address Decoder for PAL16L8
CHIP DECODER PAL16L8
PIN 1 A15
PIN 2 A14
PIN 3 A13
PIN 19 /CS_RAM
PIN 18 /CS_ROM
EQUATIONS
/CS_RAM = A15 * /A14
/CS_ROM = /A15 * /A14 * /A13
`;

describe("@modelscript/palasm — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates diagnostics via validatePalasm", () => {
    const cleanDiags = validatePalasm(DECODER_PAL, "decoder.pal");
    assert.equal(cleanDiags.length, 0);

    const badDiags = validatePalasm("CHIP BAD PAL16L8\nPIN 1 A\nEQUATIONS\nY = A * UNKNOWN\n", "bad.pal");
    assert.ok(badDiags.some((d) => d.code === "PAL2002"));
  });

  it("extracts hierarchical document symbols via getPalasmDocumentSymbols", () => {
    const symbols = getPalasmDocumentSymbols(DECODER_PAL, "decoder.pal");
    assert.equal(symbols.length, 1);
    const root = symbols[0]!;
    assert.equal(root.name, "DECODER");
    assert.ok(root.children && root.children.length >= 7);
    const childNames = root.children.map((c) => c.name);
    assert.ok(childNames.includes("A15"));
    assert.ok(childNames.includes("CS_RAM"));
  });

  it("provides hover documentation for keywords, devices, and declared signals", () => {
    const chipHover = getPalasmHover(DECODER_PAL, { line: 1, character: 14 }, "decoder.pal");
    assert.ok(chipHover);
    assert.ok(chipHover.contents.value.includes("PAL16L8"));

    const sigHover = getPalasmHover(DECODER_PAL, { line: 5, character: 10 }, "decoder.pal");
    assert.ok(sigHover);
    assert.ok(sigHover.contents.value.includes("CS_RAM"));
  });

  it("provides keyword, device, and signal completions via getPalasmCompletions", () => {
    const allItems = getPalasmCompletions(DECODER_PAL + "\n", { line: 10, character: 0 }, "decoder.pal");
    const labels = new Set(allItems.map((item) => item.label));
    assert.ok(labels.has("EQUATIONS"));
    assert.ok(labels.has("PAL16L8"));
    assert.ok(labels.has("CS_RAM"));

    const filtered = getPalasmCompletions(DECODER_PAL + "CS_", { line: 10, character: 3 }, "decoder.pal");
    assert.ok(filtered.some((item) => item.label === "CS_RAM"));
    assert.ok(filtered.some((item) => item.label === "CS_ROM"));
  });

  it("supports UnifiedWorkspace indexing and content sniffing via palasmIndexing", () => {
    assert.equal(palasmIndexing.canIndex("decoder.pal", ""), true);
    assert.equal(palasmIndexing.canIndex("counter.abl", ""), true);
    assert.equal(palasmIndexing.canIndex("logic.pld", ""), true);
    assert.equal(palasmIndexing.canIndex("glue.cupl", ""), true);
    assert.equal(palasmIndexing.canIndex("unknown.txt", DECODER_PAL), true);
    assert.equal(palasmIndexing.canIndex("notes.txt", "TITLE Hello\nA = 1\n"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const ctx: DslIndexFileContext = {
      uri: "decoder.pal",
      text: DECODER_PAL,
      extension: ".pal",
      language: "palasm",
      emitSymbol(sym) {
        added.push(sym.name);
        return added.length;
      },
      addSymbol(name) {
        added.push(name);
        return added.length;
      },
      getFileIndex() {
        return null;
      },
      setParsedModel(model) {
        parsedModel = model;
      },
      getParsedModel() {
        return undefined;
      },
    };

    palasmIndexing.indexFile(ctx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("DECODER"));
    assert.ok(added.includes("A15"));
    assert.ok(added.includes("CS_RAM"));
  });
});
