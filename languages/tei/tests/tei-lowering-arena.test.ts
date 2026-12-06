// SPDX-License-Identifier: AGPL-3.0-or-later

import { StandoffGraphArena, TextualCriticismOracle, detectContamination } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileTeiDocument, lowerTeiToStandoffSpans } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("TEI StandoffGraphArena Lowering & TextualCriticismOracle (@modelscript/tei)", () => {
  it("lowers TEI critical apparatus into StandoffGraphArena with overlapping layer queries and edges", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/02-critical-apparatus.tei"), "utf-8");
    const compiled = compileTeiDocument(sample);

    assert.deepEqual(compiled.diagnostics, []);
    const stats = compiled.arena.stats();
    assert.ok(stats.spanCount >= 10, `Expected >= 10 spans in arena, got ${stats.spanCount}`);
    assert.ok(stats.edgeCount >= 1, `Expected >= 1 ref/wit edge in arena, got ${stats.edgeCount}`);
    assert.equal(compiled.arena.getText(), compiled.standoff.text);

    const editorialLayerId = compiled.arena.internLayer("editorial");
    const structureLayerId = compiled.arena.internLayer("structure");
    const firstWordEnd = Math.min(10, compiled.standoff.text.length);

    const overlappingEditorial = compiled.arena.queryOverlappingSpans(0, firstWordEnd, editorialLayerId);
    const overlappingStructure = compiled.arena.queryOverlappingSpans(0, firstWordEnd, structureLayerId);
    assert.ok(overlappingEditorial.length >= 1, "Expected editorial spans overlapping opening reading");
    assert.ok(overlappingStructure.length >= 1, "Expected structure spans overlapping opening reading");

    const allContained = compiled.arena.queryContainedSpans(0, compiled.standoff.text.length);
    assert.equal(allContained.length, stats.spanCount);
  });

  it("populates a caller-supplied StandoffGraphArena and verifies overlapping hierarchy annotations", () => {
    const xml = `<TEI>
  <teiHeader><fileDesc><titleStmt><title>Overlap</title></titleStmt></fileDesc></teiHeader>
  <text><body><lg><l n="1"><persName xml:id="p1" ref="#p1">Achilles</persName> sang</l></lg></body></text>
</TEI>`;
    const arena = new StandoffGraphArena(16, 16);
    const compiled = compileTeiDocument(xml, { arena });
    assert.equal(compiled.arena, arena);

    const namedLayer = arena.internLayer("named-entities");
    const entities = arena.queryContainedSpans(0, arena.getText().length, namedLayer);
    assert.equal(entities.length, 1);

    const edges = arena.getEdgesFrom(entities[0]!.id);
    assert.equal(edges.length, 1);
    assert.equal(edges[0]!.targetSpanId, entities[0]!.id);
    assert.equal(edges[0]!.label, "#p1");
  });

  it("verifies stemma acyclicity, witness declarations, and apparatus bounds in TextualCriticismOracle", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/02-critical-apparatus.tei"), "utf-8");
    const standoff = lowerTeiToStandoffSpans(sample);
    const oracle = new TextualCriticismOracle();

    let nextId = 1;
    for (const wit of ["M", "P", "R"]) {
      oracle.assertLiteral({ id: nextId++, predicate: "witness", args: [wit] });
    }
    oracle.assertLiteral({ id: nextId++, predicate: "stemmaEdge", args: ["M", "P"] });
    oracle.assertLiteral({ id: nextId++, predicate: "stemmaEdge", args: ["M", "R"] });

    const lemSpan = standoff.layers.editorial.find((s) => s.tag === "lem");
    assert.ok(lemSpan);
    oracle.assertLiteral({
      id: nextId++,
      predicate: "apparatusRef",
      args: ["app-1", "M", lemSpan.start, lemSpan.end, standoff.text.length],
    });

    assert.equal(oracle.checkSat().isSat, true);

    // Push a speculative contaminated/cyclic edge and verify conflict detection + popLevel recovery
    oracle.pushLevel();
    oracle.assertLiteral({ id: nextId++, predicate: "stemmaEdge", args: ["P", "M"] });
    const cycleRes = oracle.checkSat();
    assert.equal(cycleRes.isSat, false);
    assert.ok(cycleRes.conflict?.explanation.includes("Stemma Cycle Conflict"));

    oracle.popLevel();
    assert.equal(oracle.checkSat().isSat, true);

    // Verify out-of-bounds apparatusRef conflict
    const badAppId = nextId++;
    oracle.assertLiteral({
      id: badAppId,
      predicate: "apparatusRef",
      args: ["app-oob", "M", 0, standoff.text.length + 50, standoff.text.length],
    });
    const oobRes = oracle.checkSat();
    assert.equal(oobRes.isSat, false);
    assert.ok(oobRes.conflict?.explanation.includes("Apparatus Span Out-of-Bounds"));

    oracle.retractLiteral(badAppId);
    assert.equal(oracle.checkSat().isSat, true);

    const contaminated = detectContamination([
      { parent: "M", child: "X" },
      { parent: "P", child: "X" },
      { parent: "M", child: "R" },
    ]);
    assert.deepEqual(contaminated, ["X"]);
  });
});
