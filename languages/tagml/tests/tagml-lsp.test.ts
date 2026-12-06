// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getTagmlCompletions, getTagmlDocumentSymbols, getTagmlHover, validateTagml } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");
const SONNET_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-overlapping-sonnet.tagml"), "utf-8");

describe("@modelscript/tagml — LSP Services", () => {
  it("validates TAGML documents via validateTagml", () => {
    const clean = validateTagml(SONNET_SOURCE, "01-overlapping-sonnet.tagml");
    assert.equal(clean.length, 0);

    const invalid = validateTagml("[p+base>Hello<p+rev]", "bad.tagml");
    assert.ok(invalid.some((d) => d.code === "TML2003" && d.severity === 1));
  });

  it("extracts layer-grouped document symbols via getTagmlDocumentSymbols", () => {
    const symbols = getTagmlDocumentSymbols(SONNET_SOURCE, "01-overlapping-sonnet.tagml");
    const names = symbols.map((s) => s.name);
    assert.ok(names.includes("+doc"));
    assert.ok(names.includes("+verse"));
    assert.ok(names.includes("+syntax"));
    assert.ok(names.includes("+speech"));

    const verseLayer = symbols.find((s) => s.name === "+verse");
    assert.ok(verseLayer?.children?.some((c) => c.name === "[lg>"));
    assert.ok(verseLayer?.children?.some((c) => c.name === "[l>"));
  });

  it("provides markdown hover documentation via getTagmlHover", () => {
    // Line 1: `[text+doc @id="doc-1">`
    const tagHover = getTagmlHover(SONNET_SOURCE, { line: 1, character: 2 });
    assert.ok(tagHover);
    assert.ok(tagHover.contents.value.includes("text"));
    assert.ok(tagHover.contents.value.includes("+doc"));

    // Hover on `+doc` layer
    const layerHover = getTagmlHover(SONNET_SOURCE, { line: 1, character: 7 });
    assert.ok(layerHover);
    assert.ok(layerHover.contents.value.includes("doc"));
  });

  it("provides tag, milestone, and layer completions via getTagmlCompletions", () => {
    const tagItems = getTagmlCompletions(SONNET_SOURCE + "\n[", { line: 10, character: 1 });
    const labels = new Set(tagItems.map((i) => i.label));
    assert.ok(labels.has("lg"));
    assert.ok(labels.has("lb"));
    assert.ok(labels.has("@id"));

    const layerItems = getTagmlCompletions("[p+", { line: 0, character: 3 });
    assert.ok(layerItems.some((i) => i.label === "verse"));
    assert.ok(layerItems.some((i) => i.label === "revision"));
  });
});
