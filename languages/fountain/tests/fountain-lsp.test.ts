// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getFountainCompletions,
  getFountainDocumentSymbols,
  getFountainHover,
  validateFountain,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.resolve(__dirname, "../examples/observatory.fountain"), "utf-8");

describe("@modelscript/fountain LSP", () => {
  it("validateFountain returns zero diagnostics on valid screenplay", () => {
    assert.deepEqual(validateFountain(SAMPLE), []);
  });

  it("getFountainDocumentSymbols extracts sections, scenes, and characters", () => {
    const symbols = getFountainDocumentSymbols(SAMPLE);
    assert.equal(symbols.length, 1);
    assert.equal(symbols[0]?.name, "Act I");
    const scenes = symbols[0]?.children ?? [];
    assert.equal(scenes.length, 2);
    assert.equal(scenes[0]?.name, "INT. OBSERVATORY DOME - NIGHT");
    assert.ok(scenes[0]?.children?.some((c) => c.name === "ELENA"));
    assert.ok(scenes[0]?.children?.some((c) => c.name === "MARCUS"));
  });

  it("getFountainHover returns speaker network stats for character cues and scene headings", () => {
    // Line 11 (0-indexed: 11) is "ELENA"
    const charHover = getFountainHover(SAMPLE, { line: 11, character: 2 });
    assert.ok(charHover);
    assert.match(charHover.contents.value, /Character Cue.*ELENA/);
    assert.match(charHover.contents.value, /Speaking turns: 2/);

    // Line 7 (0-indexed: 7) is "INT. OBSERVATORY DOME - NIGHT"
    const sceneHover = getFountainHover(SAMPLE, { line: 7, character: 5 });
    assert.ok(sceneHover);
    assert.match(sceneHover.contents.value, /Scene Heading/);
    assert.match(sceneHover.contents.value, /ELENA/);
  });

  it("getFountainCompletions suggests scene prefixes, transitions, and script characters", () => {
    const all = getFountainCompletions(SAMPLE, { line: 9, character: 0 });
    assert.ok(all.some((c) => c.label === "INT. "));
    assert.ok(all.some((c) => c.label === "CUT TO:"));
    assert.ok(all.some((c) => c.label === "ELENA"));

    const filtered = getFountainCompletions(SAMPLE + "\nEL", { line: SAMPLE.split("\n").length, character: 2 });
    assert.ok(filtered.some((c) => c.label === "ELENA"));
  });
});
