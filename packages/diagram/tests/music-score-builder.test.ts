// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildMusicScoreSvg,
  parseHumdrumToScoreInput,
  parseMeiToScoreInput,
  type MusicScoreInput,
} from "../src/music-score-builder.js";

describe("Music Score SVG Builder & MEI / Humdrum Parsers", () => {
  it("renders 5-line treble staff SVG with clef, time signature, barlines, ledger lines, accidentals, and themes", () => {
    const score: MusicScoreInput = {
      title: "Counterpoint Exercise <Test>",
      composer: "J.S. Bach",
      clef: "treble",
      timeSignature: "4/4",
      measures: [
        {
          number: 1,
          notes: [
            { id: "n1", pitch: "C4", duration: "quarter" }, // ledger line below treble
            { id: "n2", pitch: "F#4", duration: "half" }, // hollow notehead + sharp
            { id: "n3", pitch: "A5", duration: "eighth" }, // ledger line above treble + flag
          ],
        },
        {
          number: 2,
          notes: [
            { id: "n4", pitch: "Bb4", duration: "quarter" },
            { id: "n5", pname: "b", oct: 4, accidental: "n", duration: "quarter" },
            { rest: true, duration: "quarter" },
            { id: "n6", pitch: "C5", duration: "whole" },
          ],
        },
      ],
    };

    const lightSvg = buildMusicScoreSvg(score, { theme: "light" });
    assert.ok(lightSvg.includes('data-diagram="music-score"'));
    assert.ok(lightSvg.includes('data-theme="light"'));
    assert.ok(lightSvg.includes('data-clef="treble"'));
    assert.ok(lightSvg.includes('data-meter="4/4"'));
    assert.ok(lightSvg.includes('data-measure-number="1"'));
    assert.ok(lightSvg.includes('data-measure-number="2"'));
    assert.ok(lightSvg.includes('data-barline="measure"'));
    assert.ok(lightSvg.includes('data-barline="final"'));
    assert.ok(lightSvg.includes('data-ledger-line="below"'), "Expected ledger line for C4");
    assert.ok(lightSvg.includes('data-ledger-line="above"'), "Expected ledger line for A5");
    assert.ok(lightSvg.includes('data-accidental="#"'), "Expected sharp accidental");
    assert.ok(lightSvg.includes('data-accidental="b"'), "Expected flat accidental");
    assert.ok(lightSvg.includes('data-accidental="n"'), "Expected natural accidental");
    assert.ok(lightSvg.includes('data-duration="half"'), "Expected hollow half notehead");
    assert.ok(lightSvg.includes('data-duration="whole"'), "Expected hollow whole notehead");
    assert.ok(lightSvg.includes('data-flag="1"'), "Expected eighth-note flag");
    assert.ok(lightSvg.includes('data-rest="quarter"'), "Expected quarter rest");
    assert.ok(lightSvg.includes("Counterpoint Exercise &lt;Test&gt;"), "Must escape title XML");

    const darkSvg = buildMusicScoreSvg(score, { theme: "dark" });
    assert.ok(darkSvg.includes('data-theme="dark"'));
    assert.ok(darkSvg.includes("#0f172a"), "Dark theme must use dark background");
  });

  it("highlights explicit and auto-detected counterpoint violations in red", () => {
    const scoreWithParallelFifths: MusicScoreInput = {
      title: "Parallel Fifths Demo",
      timeSignature: "2/4",
      measures: [
        {
          number: 1,
          staves: [
            {
              staffNumber: 1,
              clef: "treble",
              notes: [
                { id: "s1", pitch: "G4", duration: "quarter" },
                { id: "s2", pitch: "A4", duration: "quarter" },
              ],
            },
            {
              staffNumber: 2,
              clef: "bass",
              notes: [
                { id: "b1", pitch: "C3", duration: "quarter" },
                { id: "b2", pitch: "D3", duration: "quarter" },
              ],
            },
          ],
          notes: [],
        },
      ],
      violations: [
        {
          kind: "parallel-fifths",
          measure: 1,
          noteIds: ["s1", "s2", "b1", "b2"],
          message: "Parallel fifths C3-G4 -> D3-A4",
        },
      ],
    };

    const svg = buildMusicScoreSvg(scoreWithParallelFifths, { theme: "light" });
    assert.ok(svg.includes('data-clef="bass"'), "Must render bass clef for second staff");
    assert.ok(svg.includes('data-violation-measure="1"'));
    assert.ok(svg.includes('data-violation-highlight="true"'));
    assert.ok(svg.includes("Parallel fifths C3-G4 -&gt; D3-A4"));
    assert.ok(svg.includes("#e11d48"), "Violations must be highlighted in red");

    // Auto-detection without explicit violations
    const autoSvg = buildMusicScoreSvg(
      { ...scoreWithParallelFifths, violations: undefined },
      { detectCounterpoint: true },
    );
    assert.ok(autoSvg.includes("Parallel fifths in m.1"));
  });

  it("parses MEI XML into MusicScoreInput across multi-staff measures and chords", () => {
    const meiXml = `<?xml version="1.0" encoding="UTF-8"?>
<mei>
  <meiHead>
    <fileDesc><titleStmt><title>MEI Chorale Excerpt</title></titleStmt></fileDesc>
  </meiHead>
  <music>
    <body>
      <mdiv>
        <score>
          <scoreDef meter.count="3" meter.unit="4" key.sig="1s">
            <staffGrp>
              <staffDef n="1" lines="5" clef.shape="G" clef.line="2"/>
              <staffDef n="2" lines="5" clef.shape="F" clef.line="4"/>
            </staffGrp>
          </scoreDef>
          <section>
            <measure n="1">
              <staff n="1">
                <layer n="1">
                  <note xml:id="n1" pname="c" oct="5" dur="4" dots="1"/>
                  <note xml:id="n2" pname="b" oct="4" dur="8" accid="f"/>
                  <rest dur="4"/>
                </layer>
              </staff>
              <staff n="2">
                <layer n="1">
                  <chord dur="2">
                    <note pname="c" oct="3"/>
                    <note pname="g" oct="3"/>
                  </chord>
                  <note pname="f" oct="3" dur="4"><accid accid="s"/></note>
                </layer>
              </staff>
            </measure>
          </section>
        </score>
      </mdiv>
    </body>
  </music>
</mei>`;

    const parsed = parseMeiToScoreInput(meiXml);
    assert.equal(parsed.title, "MEI Chorale Excerpt");
    assert.equal(parsed.timeSignature, "3/4");
    assert.equal(parsed.keySignature, "1s");
    assert.equal(parsed.measures.length, 1);
    const m1 = parsed.measures[0]!;
    assert.equal(m1.number, 1);
    assert.equal(m1.staves?.length, 2);
    assert.equal(m1.staves?.[0]?.clef, "treble");
    assert.equal(m1.staves?.[0]?.notes.length, 3);
    assert.equal(m1.staves?.[0]?.notes[0]?.dots, 1);
    assert.equal(m1.staves?.[0]?.notes[1]?.accidental, "b");
    assert.equal(m1.staves?.[0]?.notes[2]?.rest, true);
    assert.equal(m1.staves?.[1]?.clef, "bass");
    assert.equal(m1.staves?.[1]?.notes[0]?.chordNotes?.length, 1);
    assert.equal(m1.staves?.[1]?.notes[1]?.accidental, "#");

    const svg = buildMusicScoreSvg(parsed);
    assert.ok(svg.includes("MEI Chorale Excerpt"));
    assert.ok(svg.includes('data-meter="3/4"'));
  });

  it("parses Humdrum **kern multi-spine excerpts into MusicScoreInput", () => {
    const krn = [
      "!! COM: Bach, Johann Sebastian",
      "!! OTL: Chorale Fragment in C Major",
      "**kern\t**kern",
      "*clefF4\t*clefG2",
      "*k[]\t*k[]",
      "*M4/4\t*M4/4",
      "=1\t=1",
      "4C\t4e",
      "4D\t4f#",
      "4E\t4g-",
      "4r\t8.ccn",
      "=2\t=2",
      "1G\t1b",
      "==\t==",
      "*-\t*-",
    ].join("\n");

    const parsed = parseHumdrumToScoreInput(krn);
    assert.equal(parsed.title, "Chorale Fragment in C Major");
    assert.equal(parsed.composer, "Bach, Johann Sebastian");
    assert.equal(parsed.timeSignature, "4/4");
    assert.equal(parsed.measures.length, 2);

    const m1 = parsed.measures[0]!;
    assert.equal(m1.number, 1);
    assert.equal(m1.staves?.length, 2);
    // Treble staff ordered first above bass staff
    assert.equal(m1.staves?.[0]?.clef, "treble");
    assert.equal(m1.staves?.[1]?.clef, "bass");
    assert.equal(m1.staves?.[0]?.notes[1]?.accidental, "#");
    assert.equal(m1.staves?.[0]?.notes[2]?.accidental, "b");
    assert.equal(m1.staves?.[0]?.notes[3]?.oct, 5);
    assert.equal(m1.staves?.[0]?.notes[3]?.accidental, "n");
    assert.equal(m1.staves?.[0]?.notes[3]?.dots, 1);
    assert.equal(m1.staves?.[1]?.notes[0]?.oct, 3);
    assert.equal(m1.staves?.[1]?.notes[3]?.rest, true);

    const svg = buildMusicScoreSvg(parsed);
    assert.ok(svg.includes("Chorale Fragment in C Major"));
    assert.ok(svg.includes("Bach, Johann Sebastian"));
    assert.ok(svg.includes('data-duration="whole"'));
  });
});
