// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChronologyTheoryOracle, parseEdtfInterval } from "../src/formal/oracles/chronology_oracle.js";
import { MusicTheoryOracle } from "../src/formal/oracles/music_theory_oracle.js";
import {
  computeHarrisTransitiveReduction,
  StratigraphyTheoryOracle,
} from "../src/formal/oracles/stratigraphy_oracle.js";
import {
  detectContamination,
  TextualCriticismOracle,
  TextualCriticismTheoryOracle,
} from "../src/formal/oracles/textual_criticism_oracle.js";
import { StandoffGraphArena } from "../src/humanities/standoff_graph_arena.js";

describe("StandoffGraphArena", () => {
  it("supports multi-layer overlapping hierarchies (TEI / CoNLL-U / IIIF)", () => {
    const arena = new StandoffGraphArena(4, 4);
    const sampleText = "Arma virumque cano, Troiae qui primus ab oris";
    arena.setText(sampleText);
    assert.equal(arena.getText(), sampleText);

    const teiLayer = arena.internLayer("tei-structure");
    const conlluLayer = arena.internLayer("conllu-syntax");
    const iiifLayer = arena.internLayer("iiif-region");
    assert.equal(arena.internLayer("tei-structure"), teiLayer);

    const lineKind = arena.internKind("l");
    const enjambKind = arena.internKind("clause");
    const tokenKind = arena.internKind("w");
    const depKind = arena.internKind("nsubj");
    assert.equal(arena.internKind("l"), lineKind);

    // Overlapping spans across distinct layers
    const lineSpan = arena.addSpan(teiLayer, lineKind, 0, 18); // "Arma virumque cano"
    const clauseSpan = arena.addSpan(conlluLayer, enjambKind, 5, 30); // overlaps line boundary!
    const w1 = arena.addSpan(conlluLayer, tokenKind, 0, 4, clauseSpan); // "Arma"
    const w2 = arena.addSpan(conlluLayer, tokenKind, 5, 13, clauseSpan); // "virumque"
    const w3 = arena.addSpan(conlluLayer, tokenKind, 14, 18, clauseSpan); // "cano"
    const regionSpan = arena.addSpan(iiifLayer, lineKind, 0, 44);

    assert.equal(arena.getSpan(w1)?.parentSpanId, clauseSpan);
    assert.equal(arena.getSpan(999), null);

    // Edge linking across tokens
    const edgeId = arena.addEdge(depKind, w3, w1, "obj");
    arena.addEdge(depKind, w3, w2, "conj");
    assert.equal(edgeId, 0);

    const edgesFromW3 = arena.getEdgesFrom(w3);
    assert.equal(edgesFromW3.length, 2);
    assert.equal(edgesFromW3[0]?.targetSpanId, w1);
    assert.equal(edgesFromW3[0]?.label, "obj");
    assert.equal(edgesFromW3[1]?.targetSpanId, w2);
    assert.equal(edgesFromW3[1]?.label, "conj");
    assert.equal(arena.getEdgesFrom(w1).length, 0);

    // Overlap query across all layers vs filtered layer
    const overlapsAll = arena.queryOverlappingSpans(10, 20);
    assert.equal(overlapsAll.length, 5); // lineSpan, clauseSpan, w2, w3, regionSpan

    const overlapsTei = arena.queryOverlappingSpans(10, 20, teiLayer);
    assert.deepEqual(
      overlapsTei.map((s) => s.id),
      [lineSpan],
    );

    // Contained query
    const containedConllu = arena.queryContainedSpans(0, 18, conlluLayer);
    assert.deepEqual(
      containedConllu.map((s) => s.id),
      [w1, w2, w3],
    );
  });

  it("grows typed arrays dynamically, validates offsets, and resets cleanly", () => {
    const arena = new StandoffGraphArena(2, 2);
    const layer = arena.internLayer("default");
    const kind = arena.internKind("span");

    const ids: number[] = [];
    for (let i = 0; i < 10; i++) {
      ids.push(arena.addSpan(layer, kind, i * 2, i * 2 + 1));
    }
    for (let i = 0; i < 9; i++) {
      arena.addEdge(kind, ids[i]!, ids[i + 1]!, `e${i}`);
    }

    const st = arena.stats();
    assert.equal(st.spanCount, 10);
    assert.equal(st.edgeCount, 9);
    assert.ok(st.spanCapacity >= 10);
    assert.ok(st.edgeCapacity >= 9);
    assert.ok(st.byteLength > 0);

    assert.throws(() => arena.addSpan(layer, kind, -1, 5), RangeError);
    assert.throws(() => arena.addSpan(layer, kind, 10, 5), RangeError);
    assert.throws(() => arena.addEdge(kind, 0, 999), RangeError);

    arena.reset();
    const afterReset = arena.stats();
    assert.equal(afterReset.spanCount, 0);
    assert.equal(afterReset.edgeCount, 0);
    assert.equal(afterReset.layerCount, 0);
    assert.equal(afterReset.kindCount, 0);
    assert.equal(afterReset.textLength, 0);
    assert.equal(arena.getSpan(0), null);
  });
});

describe("ChronologyTheoryOracle & parseEdtfInterval", () => {
  it("parses ISO 8601-2 EDTF expressions including BCE, masks, qualifiers, and open bounds", () => {
    assert.deepEqual(parseEdtfInterval("1452"), {
      minYear: 1452,
      maxYear: 1452,
      uncertain: false,
      approximate: false,
    });
    assert.deepEqual(parseEdtfInterval("1452~"), {
      minYear: 1452,
      maxYear: 1452,
      uncertain: false,
      approximate: true,
    });
    assert.deepEqual(parseEdtfInterval("1452?"), {
      minYear: 1452,
      maxYear: 1452,
      uncertain: true,
      approximate: false,
    });
    assert.deepEqual(parseEdtfInterval("1452%?"), {
      minYear: 1452,
      maxYear: 1452,
      uncertain: true,
      approximate: true,
    });
    assert.deepEqual(parseEdtfInterval("1480/1492"), {
      minYear: 1480,
      maxYear: 1492,
      uncertain: false,
      approximate: false,
    });
    assert.deepEqual(parseEdtfInterval("15XX"), {
      minYear: 1500,
      maxYear: 1599,
      uncertain: false,
      approximate: false,
    });
    assert.deepEqual(parseEdtfInterval("158X"), {
      minYear: 1580,
      maxYear: 1589,
      uncertain: false,
      approximate: false,
    });
    assert.deepEqual(parseEdtfInterval("-0499"), {
      minYear: -499,
      maxYear: -499,
      uncertain: false,
      approximate: false,
    });
    assert.deepEqual(parseEdtfInterval("-04XX"), {
      minYear: -499,
      maxYear: -400,
      uncertain: false,
      approximate: false,
    });
    assert.deepEqual(parseEdtfInterval("..1500"), {
      minYear: -Infinity,
      maxYear: 1500,
      uncertain: false,
      approximate: false,
    });
    assert.deepEqual(parseEdtfInterval("1400.."), {
      minYear: 1400,
      maxYear: Infinity,
      uncertain: false,
      approximate: false,
    });
    assert.deepEqual(parseEdtfInterval("1452-04-15"), {
      minYear: 1452,
      maxYear: 1452,
      uncertain: false,
      approximate: false,
    });
    assert.equal(parseEdtfInterval("1492/1480"), null);
    assert.equal(parseEdtfInterval("invalid-date"), null);
    assert.equal(parseEdtfInterval("1452-13-01"), null);
  });

  it("validates consistent chronology, detects anachronisms, and supports push/pop and retraction", () => {
    const oracle = new ChronologyTheoryOracle();
    assert.equal(oracle.hasAssertions(), false);

    oracle.assertLiteral({ id: 1, predicate: "edtfSpan", args: ["davinci", "1452/1519"] });
    oracle.assertLiteral({ id: 2, predicate: "edtfSpan", args: ["mona_lisa", "1503/1517~"] });
    oracle.assertLiteral({ id: 3, predicate: "withinLifespan", args: ["davinci", "mona_lisa"] });
    oracle.assertLiteral({ id: 4, predicate: "before", args: ["davinci", "mona_lisa"] });
    assert.equal(oracle.hasAssertions(), true);
    assert.deepEqual(oracle.checkSat(), { isSat: true });

    // Push level and assert an anachronistic event
    oracle.pushLevel();
    oracle.assertLiteral({ id: 5, predicate: "entitySpan", args: ["moon_landing", 1969, 1969] });
    oracle.assertLiteral({ id: 6, predicate: "withinLifespan", args: ["davinci", "moon_landing"] });
    const anachronism = oracle.checkSat();
    assert.equal(anachronism.isSat, false);
    assert.equal(anachronism.conflict?.theoryName, "ChronologyTheoryOracle");
    assert.ok(anachronism.conflict?.culpritEntities.includes("davinci"));
    assert.ok(anachronism.conflict?.culpritEntities.includes("moon_landing"));
    assert.ok(anachronism.conflict?.literals.some((l) => l.id === 6));

    // Pop level restores SAT
    oracle.popLevel();
    assert.equal(oracle.checkSat().isSat, true);

    // Transitive `before` conflict + `retractLiteral`
    oracle.assertLiteral({ id: 7, predicate: "entitySpan", args: ["eventA", 1600, 1650] });
    oracle.assertLiteral({ id: 8, predicate: "entitySpan", args: ["eventB", 1550, 1700] });
    oracle.assertLiteral({ id: 9, predicate: "entitySpan", args: ["eventC", 1400, 1450] });
    oracle.assertLiteral({ id: 10, predicate: "before", args: ["eventA", "eventB"] });
    oracle.assertLiteral({ id: 11, predicate: "before", args: ["eventB", "eventC"] });
    const orderConflict = oracle.checkSat();
    assert.equal(orderConflict.isSat, false);

    oracle.retractLiteral(11);
    assert.equal(oracle.checkSat().isSat, true);

    // `during` constraint check
    oracle.assertLiteral({ id: 12, predicate: "entitySpan", args: ["battle", 1300, 1310] });
    oracle.assertLiteral({ id: 13, predicate: "during", args: ["battle", "davinci"] });
    assert.equal(oracle.checkSat().isSat, false);
    oracle.retractLiteral(13);
    assert.equal(oracle.checkSat().isSat, true);

    // Shared equality propagation between exact year entities
    oracle.assertLiteral({ id: 14, predicate: "entitySpan", args: ["x1", 1500, 1500] });
    oracle.assertLiteral({ id: 15, predicate: "entitySpan", args: ["x2", 1500, 1500] });
    const eqs = oracle.propagateEqualities();
    assert.equal(eqs.length, 1);
    assert.deepEqual(eqs[0]?.bounds, [1500, 1500]);
  });
});

describe("StratigraphyTheoryOracle & computeHarrisTransitiveReduction", () => {
  it("computes Harris Matrix transitive reduction accurately", () => {
    const units = ["U1", "U2", "U3", "U4"];
    const edges = [
      { upper: "U1", lower: "U2" },
      { upper: "U2", lower: "U3" },
      { upper: "U1", lower: "U3" }, // redundant via U1 -> U2 -> U3
      { upper: "U3", lower: "U4" },
      { upper: "U1", lower: "U4" }, // redundant via U1 -> U2 -> U3 -> U4
    ];
    const reduced = computeHarrisTransitiveReduction(units, edges);
    assert.deepEqual(reduced, [
      { upper: "U1", lower: "U2" },
      { upper: "U2", lower: "U3" },
      { upper: "U3", lower: "U4" },
    ]);
  });

  it("detects stratigraphic cycles, equalContext-collapsed cycles, and chronological inversions", () => {
    const oracle = new StratigraphyTheoryOracle();
    oracle.assertLiteral({ id: 1, predicate: "stratUnit", args: ["L1"] });
    oracle.assertLiteral({ id: 2, predicate: "stratUnit", args: ["L2"] });
    oracle.assertLiteral({ id: 3, predicate: "stratUnit", args: ["L3"] });
    oracle.assertLiteral({ id: 4, predicate: "above", args: ["L1", "L2"] });
    oracle.assertLiteral({ id: 5, predicate: "cuts", args: ["L2", "L3"] });
    oracle.assertLiteral({ id: 6, predicate: "unitDate", args: ["L1", 300, 400] });
    oracle.assertLiteral({ id: 7, predicate: "unitDate", args: ["L3", 100, 200] });
    assert.equal(oracle.checkSat().isSat, true);

    // Cycle via push/pop
    oracle.pushLevel();
    oracle.assertLiteral({ id: 8, predicate: "above", args: ["L3", "L1"] });
    const cycleRes = oracle.checkSat();
    assert.equal(cycleRes.isSat, false);
    assert.equal(cycleRes.conflict?.theoryName, "StratigraphyTheoryOracle");
    oracle.popLevel();
    assert.equal(oracle.checkSat().isSat, true);

    // Equivalence-collapsed cycle via equalContext
    oracle.pushLevel();
    oracle.assertLiteral({ id: 9, predicate: "equalContext", args: ["L1", "L2"] });
    const eqCycleRes = oracle.checkSat();
    assert.equal(eqCycleRes.isSat, false);
    assert.ok(eqCycleRes.conflict?.literals.some((l) => l.id === 9));
    oracle.popLevel();

    // Chronological inversion: upper L1 strictly older than lower L3
    oracle.assertLiteral({ id: 10, predicate: "stratUnit", args: ["L0"] });
    oracle.assertLiteral({ id: 11, predicate: "above", args: ["L0", "L1"] });
    oracle.assertLiteral({ id: 12, predicate: "unitDate", args: ["L0", 50, 150] });
    const invRes = oracle.checkSat();
    assert.equal(invRes.isSat, false);
    assert.ok(invRes.conflict?.culpritEntities.includes("L0"));

    oracle.retractLiteral(12);
    assert.equal(oracle.checkSat().isSat, true);
  });
});

describe("TextualCriticismOracle & detectContamination", () => {
  it("exports alias and detects stemma contamination (in-degree > 1)", () => {
    assert.equal(TextualCriticismTheoryOracle, TextualCriticismOracle);
    const contaminated = detectContamination([
      { parent: "alpha", child: "A" },
      { parent: "alpha", child: "B" },
      { parent: "A", child: "C" },
      { parent: "B", child: "C" },
      { parent: "B", child: "D" },
    ]);
    assert.deepEqual(contaminated, ["C"]);
  });

  it("enforces stemma DAG acyclicity, declared witnesses, and apparatus bounds", () => {
    const oracle = new TextualCriticismOracle();
    oracle.assertLiteral({ id: 1, predicate: "witness", args: ["omega"] });
    oracle.assertLiteral({ id: 2, predicate: "witness", args: ["A"] });
    oracle.assertLiteral({ id: 3, predicate: "witness", args: ["B"] });
    oracle.assertLiteral({ id: 4, predicate: "stemmaEdge", args: ["omega", "A"] });
    oracle.assertLiteral({ id: 5, predicate: "stemmaEdge", args: ["omega", "B"] });
    oracle.assertLiteral({ id: 6, predicate: "apparatusRef", args: ["app1", "A", 4, 10, 50] });
    assert.equal(oracle.checkSat().isSat, true);

    // Undeclared witness
    oracle.pushLevel();
    oracle.assertLiteral({ id: 7, predicate: "stemmaEdge", args: ["B", "Z"] });
    const undeclRes = oracle.checkSat();
    assert.equal(undeclRes.isSat, false);
    assert.ok(undeclRes.conflict?.culpritEntities.includes("Z"));
    oracle.popLevel();

    // Out-of-bounds apparatus span
    oracle.pushLevel();
    oracle.assertLiteral({ id: 8, predicate: "apparatusRef", args: ["app2", "B", 10, 60, 50] });
    const oobRes = oracle.checkSat();
    assert.equal(oobRes.isSat, false);
    assert.ok(oobRes.conflict?.culpritEntities.includes("app2"));
    oracle.popLevel();

    // Cycle in stemma
    oracle.assertLiteral({ id: 9, predicate: "stemmaEdge", args: ["A", "omega"] });
    const cycleRes = oracle.checkSat();
    assert.equal(cycleRes.isSat, false);
    assert.ok(cycleRes.conflict?.literals.some((l) => l.id === 9));

    oracle.retractLiteral(9);
    assert.equal(oracle.checkSat().isSat, true);
  });
});

describe("MusicTheoryOracle", () => {
  it("validates exact rational measure durations and detects parallel fifths/octaves", () => {
    const oracle = new MusicTheoryOracle();
    // 3/4 time: 1/3 + 1/6 + 1/4 = 3/4 (exact rational sum!)
    oracle.assertLiteral({
      id: 1,
      predicate: "measureDuration",
      args: [
        "m1",
        3,
        4,
        [
          [1, 3],
          [1, 6],
          [1, 4],
        ],
      ],
    });
    // Contrary motion from P5 (60, 67) to P8 (62, 62) -> SAT
    oracle.assertLiteral({
      id: 2,
      predicate: "voiceStep",
      args: ["m1", "bass", "soprano", 60, 67, 62, 62],
    });
    assert.equal(oracle.checkSat().isSat, true);

    // Measure duration mismatch
    oracle.pushLevel();
    oracle.assertLiteral({
      id: 3,
      predicate: "measureDuration",
      args: [
        "m2",
        4,
        4,
        [
          [1, 4],
          [1, 4],
          [1, 8],
        ],
      ],
    });
    const durConflict = oracle.checkSat();
    assert.equal(durConflict.isSat, false);
    assert.ok(durConflict.conflict?.culpritEntities.includes("m2"));
    oracle.popLevel();

    // Parallel fifths: C4/G4 (60, 67) -> D4/A4 (62, 69)
    oracle.pushLevel();
    oracle.assertLiteral({
      id: 4,
      predicate: "voiceStep",
      args: ["m3", "tenor", "alto", 60, 67, 62, 69],
    });
    const p5Conflict = oracle.checkSat();
    assert.equal(p5Conflict.isSat, false);
    assert.ok(p5Conflict.conflict?.explanation.includes("parallel fifths"));
    oracle.popLevel();

    // Parallel octaves: C4/C5 (60, 72) -> D4/D5 (62, 74)
    oracle.assertLiteral({
      id: 5,
      predicate: "voiceStep",
      args: ["m4", "bass", "soprano", 60, 72, 62, 74],
    });
    const p8Conflict = oracle.checkSat();
    assert.equal(p8Conflict.isSat, false);
    assert.ok(p8Conflict.conflict?.explanation.includes("parallel octaves"));

    oracle.retractLiteral(5);
    assert.equal(oracle.checkSat().isSat, true);
  });
});
