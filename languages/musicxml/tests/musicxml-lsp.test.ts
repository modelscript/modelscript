// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  MusicXmlErrorCode,
  getMusicXmlCompletions,
  getMusicXmlDocumentSymbols,
  getMusicXmlHover,
  validateMusicXml,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.resolve(__dirname, "../examples/simple-chorale.musicxml"), "utf-8");

describe("@modelscript/musicxml LSP", () => {
  it("validateMusicXml returns zero diagnostics on valid score and reports semantic errors", () => {
    assert.deepEqual(validateMusicXml(SAMPLE), []);

    const bad = SAMPLE.replace('<part id="P1">', '<part id="P99">');
    const diags = validateMusicXml(bad);
    assert.ok(diags.some((d) => d.code === MusicXmlErrorCode.UNDECLARED_PART.code));
  });

  it("getMusicXmlDocumentSymbols extracts score-partwise, part, measure, attributes, and notes", () => {
    const syms = getMusicXmlDocumentSymbols(SAMPLE);
    assert.equal(syms.length, 1);
    assert.equal(syms[0]!.name, "score-partwise");
    const serialized = JSON.stringify(syms);
    assert.ok(serialized.includes("score-part P1"));
    assert.ok(serialized.includes("measure 1"));
    assert.ok(serialized.includes("note C4"));
    assert.deepEqual(getMusicXmlDocumentSymbols(""), []);
  });

  it("getMusicXmlHover provides MIDI pitch, duration, and time signature info", () => {
    const lines = SAMPLE.split("\n");
    const noteLine = lines.findIndex((l) => l.includes("<note>"));
    const noteCol = lines[noteLine]!.indexOf("<note>") + 2;
    const noteHover = getMusicXmlHover(SAMPLE, { line: noteLine, character: noteCol });
    assert.ok(noteHover);
    assert.equal(noteHover.contents.kind, "markdown");
    assert.ok(noteHover.contents.value.includes("MIDI `60`"));

    const timeLine = lines.findIndex((l) => l.includes("<time>"));
    const timeCol = lines[timeLine]!.indexOf("<time>") + 2;
    const timeHover = getMusicXmlHover(SAMPLE, { line: timeLine, character: timeCol });
    assert.ok(timeHover);
    assert.ok(timeHover.contents.value.includes("4/4"));
  });

  it("getMusicXmlCompletions provides step, octave, and MusicXML element completions", () => {
    const stepPrefix = "<step>";
    const stepItems = getMusicXmlCompletions(stepPrefix, { line: 0, character: stepPrefix.length });
    assert.equal(stepItems.length, 7);
    assert.ok(stepItems.some((i) => i.label === "C"));

    const octPrefix = "<octave>";
    const octItems = getMusicXmlCompletions(octPrefix, { line: 0, character: octPrefix.length });
    assert.ok(octItems.some((i) => i.label === "4"));

    const general = getMusicXmlCompletions(SAMPLE, { line: 0, character: 0 });
    assert.ok(general.some((i) => i.label === "score-partwise"));
    assert.ok(general.some((i) => i.label === "measure"));
  });
});
