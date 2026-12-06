// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getElanCompletions, getElanDocumentSymbols, getElanHover, validateElan } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_EAF = fs.readFileSync(path.resolve(__dirname, "../examples/sample-dialogue.eaf"), "utf-8");

describe("ELAN LSP (@modelscript/elan)", () => {
  it("validateElan returns zero diagnostics on valid sample EAF", () => {
    const diags = validateElan(SAMPLE_EAF);
    assert.deepEqual(diags, []);
  });

  it("getElanDocumentSymbols returns TIME_ORDER and TIER hierarchy", () => {
    const symbols = getElanDocumentSymbols(SAMPLE_EAF);
    assert.equal(symbols[0]?.name, "TIME_ORDER");
    assert.equal(symbols[0]?.children?.length, 4);
    const tier1 = symbols.find((s) => s.name === "A_Utterance");
    assert.ok(tier1);
    assert.equal(tier1.children?.length, 2);
    assert.equal(tier1.children?.[0]?.name, "a1");
  });

  it("getElanHover resolves TIME_SLOT_REF and TIER metadata", () => {
    const lines = SAMPLE_EAF.split(/\r?\n/);
    const annLine = lines.findIndex((l) => l.includes('TIME_SLOT_REF1="ts1"'));
    assert.ok(annLine >= 0);
    const refCol = (lines[annLine] ?? "").indexOf('TIME_SLOT_REF1="ts1"') + 2;
    const hoverSlot = getElanHover(SAMPLE_EAF, { line: annLine, character: refCol });
    assert.ok(hoverSlot);
    assert.match(hoverSlot.contents.value, /ts1/);
    assert.match(hoverSlot.contents.value, /0 ms/);

    const tierLine = lines.findIndex((l) => l.includes('TIER_ID="A_Gloss"'));
    assert.ok(tierLine >= 0);
    const hoverTier = getElanHover(SAMPLE_EAF, { line: tierLine, character: 6 });
    assert.ok(hoverTier);
    assert.match(hoverTier.contents.value, /A_Gloss/);
    assert.match(hoverTier.contents.value, /A_Utterance/);
  });

  it("getElanCompletions provides EAF tags and declared time slots/tiers", () => {
    const completions = getElanCompletions(SAMPLE_EAF);
    assert.ok(completions.some((c) => c.label === "ALIGNABLE_ANNOTATION"));
    assert.ok(completions.some((c) => c.label === "ts1"));
    assert.ok(completions.some((c) => c.label === "A_Utterance"));
  });
});
