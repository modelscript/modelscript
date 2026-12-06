// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AbcErrorCode, getAbcCompletions, getAbcDocumentSymbols, getAbcHover, validateAbc } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.resolve(__dirname, "../examples/cooleys-reel.abc"), "utf-8");

describe("@modelscript/abc LSP", () => {
  it("validateAbc returns zero diagnostics on valid sample and flags missing headers", () => {
    assert.deepEqual(validateAbc(SAMPLE), []);

    const missingK = "X:1\nT:No Key\nM:4/4\nC D E F |\n";
    const diags = validateAbc(missingK);
    assert.ok(diags.some((d) => d.code === AbcErrorCode.MISSING_REQUIRED_HEADER.code));
  });

  it("getAbcDocumentSymbols extracts tune and information field headers", () => {
    const syms = getAbcDocumentSymbols(SAMPLE);
    assert.equal(syms.length, 1);
    assert.equal(syms[0]!.name, "Tune 1");
    assert.equal(syms[0]!.detail, "Cooley's Reel");
    assert.ok(syms[0]!.children?.some((c) => c.name === "K: Edor"));
  });

  it("getAbcHover provides header docs and note pitch/MIDI/duration details", () => {
    const headerHover = getAbcHover(SAMPLE, { line: 3, character: 1 });
    assert.ok(headerHover);
    assert.match(headerHover.contents.value, /M:/);

    const musicTest = "X:1\nT:Test\nM:4/4\nL:1/8\nK:C\n^f'2 z2\n";
    const noteHover = getAbcHover(musicTest, { line: 5, character: 1 });
    assert.ok(noteHover);
    assert.match(noteHover.contents.value, /F#6/);
    assert.match(noteHover.contents.value, /MIDI 90/);
    assert.match(noteHover.contents.value, /1\/4/);
  });

  it("getAbcCompletions returns ABC headers, barlines, and chords", () => {
    const all = getAbcCompletions(SAMPLE, { line: 0, character: 0 });
    assert.ok(all.some((c) => c.label === "X:1"));
    assert.ok(all.some((c) => c.label === "M:4/4"));
    assert.ok(all.some((c) => c.label === "|:"));

    const filtered = getAbcCompletions("M:", { line: 0, character: 2 });
    assert.ok(filtered.some((c) => c.label === "M:4/4"));
    assert.ok(!filtered.some((c) => c.label === "X:1"));
  });
});
