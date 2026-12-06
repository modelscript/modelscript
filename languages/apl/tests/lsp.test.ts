// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { aplIndexing, getAplCompletions, getAplDocumentSymbols, getAplHover, validateApl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATS_SRC = fs.readFileSync(path.resolve(__dirname, "../examples/01-mean-variance/stats.apl"), "utf-8");
const DECAY_SRC = fs.readFileSync(path.resolve(__dirname, "../examples/02-euler-decay/decay.aplf"), "utf-8");

describe("@modelscript/apl — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates diagnostics via validateApl", () => {
    const cleanDiags = validateApl(DECAY_SRC, "decay.aplf");
    assert.equal(cleanDiags.filter((d) => d.severity === 1).length, 0);

    const errDiags = validateApl("A ← NO_SUCH_VAR + 1\n", "bad.apl");
    assert.ok(errDiags.some((d) => d.code === "APL2001"));
  });

  it("extracts hierarchical document symbols via getAplDocumentSymbols", () => {
    const statsSymbols = getAplDocumentSymbols(STATS_SRC, "stats.apl");
    assert.equal(statsSymbols.length, 1);
    const root = statsSymbols[0]!;
    assert.equal(root.name, "APL Vector Statistics");
    const names = (root.children ?? []).map((c) => c.name);
    assert.ok(names.includes("X"));
    assert.ok(names.includes("MEAN"));
    assert.ok(names.includes("VAR"));

    const decaySymbols = getAplDocumentSymbols(DECAY_SRC, "decay.aplf");
    const decayChildNames = (decaySymbols[0]?.children ?? []).map((c) => c.name);
    assert.ok(decayChildNames.includes("DECAY"));
  });

  it("provides hover documentation for APL glyphs and user symbols", () => {
    // Line 2 (0-indexed): "N ← ⍴X" -> character 4 is '⍴'
    const rhoHover = getAplHover(STATS_SRC, { line: 2, character: 4 });
    assert.ok(rhoHover);
    assert.ok(rhoHover.contents.value.includes("Rho"));

    // Line 3 (0-indexed): "MEAN ← (+/X) ÷ N" -> character 1 is "MEAN"
    const meanHover = getAplHover(STATS_SRC, { line: 3, character: 1 });
    assert.ok(meanHover);
    assert.ok(meanHover.contents.value.includes("MEAN"));
  });

  it("provides APL glyph, system variable, and symbol completions via getAplCompletions", () => {
    const allItems = getAplCompletions(STATS_SRC, { line: 6, character: 0 });
    const labels = new Set(allItems.map((i) => i.label));
    assert.ok(labels.has("⍴"));
    assert.ok(labels.has("+/"));
    assert.ok(labels.has("⎕IO"));
    assert.ok(labels.has("MEAN"));

    const filtered = getAplCompletions(STATS_SRC + "\nME", { line: 7, character: 2 });
    assert.ok(filtered.some((i) => i.label === "MEAN"));
  });

  it("supports UnifiedWorkspace indexing and negative collision checks via aplIndexing.canIndex", () => {
    assert.equal(aplIndexing.canIndex("stats.apl", ""), true);
    assert.equal(aplIndexing.canIndex("decay.aplf", ""), true);
    assert.equal(aplIndexing.canIndex("lib.dyalog", ""), true);
    assert.equal(aplIndexing.canIndex("snippet.txt", "MEAN ← (+/X) ÷ ⍴X"), true);

    // Negative collision checks
    assert.equal(aplIndexing.canIndex("model.mo", "model Pendulum Real x; equation der(x) = 1; end Pendulum;"), false);
    assert.equal(aplIndexing.canIndex("app.ts", "export const x = 1 + 2;"), false);
    assert.equal(aplIndexing.canIndex("notes.txt", "plain English prose without APL glyphs"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const mockCtx: DslIndexFileContext = {
      uri: "stats.apl",
      text: STATS_SRC,
      extension: ".apl",
      language: "apl",
      emitSymbol: () => added.length + 1,
      addSymbol(name: string) {
        added.push(name);
        return added.length;
      },
      getFileIndex: () => ({}),
      setParsedModel<T>(model: T) {
        parsedModel = model;
      },
      getParsedModel: () => undefined,
      getDocumentText: () => undefined,
      listDocumentUris: () => [],
      findCompanionUri: () => undefined,
    };

    aplIndexing.indexFile?.(mockCtx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("APL Vector Statistics"));
    assert.ok(added.includes("X"));
    assert.ok(added.includes("MEAN"));
  });
});
