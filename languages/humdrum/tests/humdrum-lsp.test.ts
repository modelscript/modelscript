// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getHumdrumCompletions, getHumdrumDocumentSymbols, getHumdrumHover, validateHumdrum } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.resolve(__dirname, "../examples/chorale-sample.krn"), "utf-8");

describe("@modelscript/humdrum LSP", () => {
  it("validateHumdrum returns zero diagnostics on valid chorale sample", () => {
    const diags = validateHumdrum(SAMPLE);
    assert.deepEqual(diags, []);
  });

  it("getHumdrumDocumentSymbols extracts reference records, spines, and measure symbols", () => {
    const symbols = getHumdrumDocumentSymbols(SAMPLE);
    assert.ok(symbols.some((s) => s.name.includes("COM: Bach")));
    const spineStream = symbols.find((s) => s.name.includes("**kern"));
    assert.ok(spineStream);
    assert.ok(spineStream.children && spineStream.children.some((c) => c.name === "Measure 1"));
  });

  it("getHumdrumHover provides pitch/MIDI and interpretation details", () => {
    // Line 7 (0-indexed: 7) is "4C\t4e", line 8 is "4D\t4f#"
    const hoverPitch = getHumdrumHover(SAMPLE, { line: 8, character: 4 });
    assert.ok(hoverPitch);
    assert.match(hoverPitch.contents.value, /F#4/);
    assert.match(hoverPitch.contents.value, /MIDI 66/);

    // Line 5 is "*M4/4\t*M4/4"
    const hoverMeter = getHumdrumHover(SAMPLE, { line: 5, character: 2 });
    assert.ok(hoverMeter);
    assert.match(hoverMeter.contents.value, /Time Signature/);
    assert.match(hoverMeter.contents.value, /4\/4/);
  });

  it("getHumdrumCompletions returns Humdrum interpretations and note tokens", () => {
    const all = getHumdrumCompletions(SAMPLE, { line: 4, character: 0 });
    assert.ok(all.some((c) => c.label === "**kern"));
    assert.ok(all.some((c) => c.label === "*M4/4"));
    assert.ok(all.some((c) => c.label === "*-"));

    const filtered = getHumdrumCompletions("*M", { line: 0, character: 2 });
    assert.ok(filtered.some((c) => c.label === "*M4/4"));
    assert.ok(!filtered.some((c) => c.label === "**kern"));
  });
});
