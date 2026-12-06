// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getTextGridCompletions,
  getTextGridDocumentSymbols,
  getTextGridHover,
  validateTextGrid,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_TG = fs.readFileSync(path.resolve(__dirname, "../examples/utterance.textgrid"), "utf-8");

describe("TextGrid LSP (@modelscript/textgrid)", () => {
  it("validateTextGrid returns zero diagnostics on valid file", () => {
    assert.deepEqual(validateTextGrid(SAMPLE_TG), []);
  });

  it("getTextGridDocumentSymbols returns hierarchical tiers, intervals, and points", () => {
    const symbols = getTextGridDocumentSymbols(SAMPLE_TG);
    assert.equal(symbols.length, 2);
    assert.equal(symbols[0]?.name, "words (item [1])");
    assert.equal(symbols[0]?.children?.length, 3);
    assert.equal(symbols[1]?.name, "events (item [2])");
    assert.equal(symbols[1]?.children?.length, 2);
  });

  it("getTextGridHover resolves interval and point details", () => {
    const lines = SAMPLE_TG.split(/\r?\n/);
    const helloLine = lines.findIndex((l) => l.includes('"hello"'));
    assert.ok(helloLine >= 0);
    const hoverIv = getTextGridHover(SAMPLE_TG, { line: helloLine, character: 15 });
    assert.ok(hoverIv);
    assert.match(hoverIv.contents.value, /hello/);
    assert.match(hoverIv.contents.value, /words/);

    const stressLine = lines.findIndex((l) => l.includes('"stress"'));
    assert.ok(stressLine >= 0);
    const hoverPt = getTextGridHover(SAMPLE_TG, { line: stressLine, character: 15 });
    assert.ok(hoverPt);
    assert.match(hoverPt.contents.value, /stress/);
    assert.match(hoverPt.contents.value, /events/);
  });

  it("getTextGridCompletions returns TextGrid tier and entry snippets", () => {
    const completions = getTextGridCompletions(SAMPLE_TG);
    assert.ok(completions.some((c) => c.label === "IntervalTier"));
    assert.ok(completions.some((c) => c.label === "TextTier"));
    assert.ok(completions.some((c) => c.label === "intervals [1]:"));
  });
});
