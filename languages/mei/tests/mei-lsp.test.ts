// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getMeiCompletions, getMeiDocumentSymbols, getMeiHover } from "../src/index.js";

const SAMPLE_MEI = `<?xml version="1.0"?>
<mei>
  <meiHead><fileDesc><titleStmt><title>Chorale</title></titleStmt></fileDesc></meiHead>
  <music>
    <body>
      <mdiv>
        <score>
          <scoreDef meter.count="4" meter.unit="4">
            <staffGrp><staffDef n="1" lines="5" clef.shape="G" clef.line="2"/></staffGrp>
          </scoreDef>
          <section>
            <measure n="1">
              <staff n="1">
                <layer n="1">
                  <note pname="c" oct="5" dur="4" dots="1"/>
                  <rest dur="8"/>
                  <note pname="b" oct="4" dur="2"/>
                </layer>
              </staff>
            </measure>
          </section>
        </score>
      </mdiv>
    </body>
  </music>
</mei>`;

describe("MEI LSP Services (@modelscript/mei)", () => {
  it("extracts hierarchical document symbols for MEI score, measures, staves, and notes", () => {
    const syms = getMeiDocumentSymbols(SAMPLE_MEI);
    assert.equal(syms.length, 1);
    assert.equal(syms[0]!.name, "mei");
    const serialized = JSON.stringify(syms);
    assert.ok(serialized.includes("measure 1"));
    assert.ok(serialized.includes("note c5"));
    assert.ok(serialized.includes("3/8 whole"));
    assert.deepEqual(getMeiDocumentSymbols(""), []);
  });

  it("provides hover with MIDI pitch, rational duration, and meter information", () => {
    const lines = SAMPLE_MEI.split("\n");
    const noteLine = lines.findIndex((l) => l.includes('pname="c" oct="5"'));
    const noteCol = lines[noteLine]!.indexOf("<note") + 2;
    const noteHover = getMeiHover(SAMPLE_MEI, { line: noteLine, character: noteCol });
    assert.ok(noteHover);
    assert.equal(noteHover.contents.kind, "markdown");
    assert.ok(noteHover.contents.value.includes("MIDI `72`"));
    assert.ok(noteHover.contents.value.includes("3/8"));

    const scoreDefLine = lines.findIndex((l) => l.includes("<scoreDef"));
    const sdCol = lines[scoreDefLine]!.indexOf("<scoreDef") + 2;
    const sdHover = getMeiHover(SAMPLE_MEI, { line: scoreDefLine, character: sdCol });
    assert.ok(sdHover);
    assert.ok(sdHover.contents.value.includes("4/4"));
  });

  it("provides context-aware completions for @dur, @pname, @accid, and MEI elements", () => {
    const durLine = '  <note pname="c" oct="4" dur="';
    const durItems = getMeiCompletions(durLine, { line: 0, character: durLine.length });
    assert.ok(durItems.some((i) => i.label === "breve"));
    assert.ok(durItems.some((i) => i.label === "16"));

    const pnameLine = '  <note pname="';
    const pnameItems = getMeiCompletions(pnameLine, { line: 0, character: pnameLine.length });
    assert.equal(pnameItems.length, 7);

    const generalItems = getMeiCompletions(SAMPLE_MEI, { line: 0, character: 0 });
    assert.ok(generalItems.some((i) => i.label === "measure"));
    assert.ok(generalItems.some((i) => i.label === "note"));
  });
});
