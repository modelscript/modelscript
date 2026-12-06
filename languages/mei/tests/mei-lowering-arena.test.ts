// SPDX-License-Identifier: AGPL-3.0-or-later

import { MusicTheoryOracle, StandoffGraphArena } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileMeiDocument, parseMeiDuration } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("MEI StandoffGraphArena Lowering & MusicTheoryOracle (@modelscript/mei)", () => {
  it("lowers MEI score measures, staves, and notes into StandoffGraphArena with parent-child edges", () => {
    const mei = fs.readFileSync(path.resolve(__dirname, "../examples/01-chorale-excerpt/example.mei"), "utf-8");
    const compiled = compileMeiDocument(mei);
    assert.deepEqual(compiled.diagnostics, []);

    const arena = new StandoffGraphArena();
    arena.setText(mei);
    const scoreLayer = arena.internLayer("mei-structure");
    const eventLayer = arena.internLayer("mei-events");
    const measureKind = arena.internKind("measure");
    const noteKind = arena.internKind("note");
    const containsEdge = arena.internKind("contains");

    const mIdx = mei.indexOf("<measure");
    const mEnd = mei.indexOf("</measure>") + "</measure>".length;
    const measureSpanId = arena.addSpan(scoreLayer, measureKind, mIdx, mEnd);

    const noteRe = /<note\b[^>]*>/g;
    let match: RegExpExecArray | null;
    while ((match = noteRe.exec(mei)) !== null) {
      const noteSpanId = arena.addSpan(eventLayer, noteKind, match.index, match.index + match[0].length, measureSpanId);
      arena.addEdge(containsEdge, measureSpanId, noteSpanId, "event");
    }

    const stats = arena.stats();
    assert.equal(stats.spanCount, 1 + compiled.noteCount);
    assert.equal(stats.edgeCount, compiled.noteCount);
    assert.equal(arena.queryContainedSpans(mIdx, mEnd, eventLayer).length, compiled.noteCount);
  });

  it("verifies exact rational measure durations and counterpoint rules in MusicTheoryOracle", () => {
    const oracle = new MusicTheoryOracle();
    const d1 = parseMeiDuration("4", "1")!; // 3/8
    const d2 = parseMeiDuration("8")!; // 1/8
    const d3 = parseMeiDuration("8")!; // 1/8
    const d4 = parseMeiDuration("8")!; // 1/8
    const d5 = parseMeiDuration("4")!; // 1/4

    oracle.assertLiteral({
      id: 1,
      predicate: "measureDuration",
      args: [
        "m1",
        4,
        4,
        [
          [d1.num, d1.den],
          [d2.num, d2.den],
          [d3.num, d3.den],
          [d4.num, d4.den],
          [d5.num, d5.den],
        ],
      ],
    });
    // Contrary motion: soprano C5->B4 (72->71), bass C3->D3 (48->50)
    oracle.assertLiteral({
      id: 2,
      predicate: "voiceStep",
      args: ["m1", "soprano", "bass", 72, 48, 71, 50],
    });
    assert.equal(oracle.checkSat().isSat, true);

    // Speculative parallel fifths (C4->D4 & G4->A4) must yield UNSAT and recover via popLevel
    oracle.pushLevel();
    oracle.assertLiteral({
      id: 3,
      predicate: "voiceStep",
      args: ["m2", "soprano", "bass", 67, 60, 69, 62],
    });
    const parallelRes = oracle.checkSat();
    assert.equal(parallelRes.isSat, false);
    assert.ok(parallelRes.conflict?.explanation.includes("parallel fifths"));
    oracle.popLevel();
    assert.equal(oracle.checkSat().isSat, true);

    // Speculative measure duration mismatch must yield UNSAT and recover via retractLiteral
    oracle.assertLiteral({
      id: 4,
      predicate: "measureDuration",
      args: [
        "m3-bad",
        3,
        4,
        [
          [1, 2],
          [1, 8],
        ],
      ],
    });
    const durRes = oracle.checkSat();
    assert.equal(durRes.isSat, false);
    assert.ok(durRes.conflict?.explanation.includes("Measure Duration Mismatch"));
    oracle.retractLiteral(4);
    assert.equal(oracle.checkSat().isSat, true);
  });
});
