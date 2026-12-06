// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  ChronologyTheoryOracle,
  StandoffGraphArena,
  createHumanitiesTheoryCoordinator,
  verifyCidocChronologyCrossTheory,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileCidocCrmDocument } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("CIDOC-CRM StandoffGraphArena Lowering & ChronologyTheoryOracle (@modelscript/cidoc-crm)", () => {
  it("lowers CIDOC-CRM entity, timespan, and triple spans into StandoffGraphArena", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../examples/leonardo-mona-lisa.crm"), "utf-8");
    const compiled = compileCidocCrmDocument(src);
    assert.deepEqual(compiled.diagnostics, []);

    const arena = new StandoffGraphArena();
    arena.setText(src);
    const entityLayer = arena.internLayer("crm-entities");
    const timespanLayer = arena.internLayer("crm-timespans");
    const tripleLayer = arena.internLayer("crm-triples");
    const tripleEdgeKind = arena.internKind("crm-triple");

    const spanIdByEntity = new Map<string, number>();
    for (const ts of compiled.document.timespans) {
      const k = arena.internKind("E52_Time-Span");
      const id = arena.addSpan(timespanLayer, k, ts.span.startOffset, ts.span.endOffset);
      spanIdByEntity.set(ts.id, id);
    }
    for (const ent of compiled.document.entities) {
      const k = arena.internKind(ent.className);
      const id = arena.addSpan(entityLayer, k, ent.span.startOffset, ent.span.endOffset);
      spanIdByEntity.set(ent.id, id);
    }
    for (const tr of compiled.document.triples) {
      const k = arena.internKind(tr.predicate);
      arena.addSpan(tripleLayer, k, tr.span.startOffset, tr.span.endOffset);
      const sId = spanIdByEntity.get(tr.subject);
      const oId = spanIdByEntity.get(tr.object);
      if (sId !== undefined && oId !== undefined) {
        arena.addEdge(tripleEdgeKind, sId, oId, tr.predicate);
      }
    }

    const stats = arena.stats();
    assert.equal(
      stats.spanCount,
      compiled.document.timespans.length + compiled.document.entities.length + compiled.document.triples.length,
    );
    assert.equal(stats.edgeCount, compiled.document.triples.length);

    const prodSpan = spanIdByEntity.get("prod_mona_lisa")!;
    const outEdges = arena.getEdgesFrom(prodSpan);
    assert.equal(outEdges.length, 3);
    assert.ok(outEdges.some((e) => e.label === "P14_carried_out_by"));
  });

  it("verifies EDTF lifespans and event ordering through ChronologyTheoryOracle and coordinator bridge", () => {
    const oracle = new ChronologyTheoryOracle();
    oracle.assertLiteral({ id: 1, predicate: "edtfSpan", args: ["leonardo", "1452/1519"] });
    oracle.assertLiteral({ id: 2, predicate: "edtfSpan", args: ["birth_leonardo", "1452-04-15"] });
    oracle.assertLiteral({ id: 3, predicate: "edtfSpan", args: ["prod_mona_lisa", "1503/1519"] });
    oracle.assertLiteral({ id: 4, predicate: "withinLifespan", args: ["leonardo", "prod_mona_lisa"] });
    oracle.assertLiteral({ id: 5, predicate: "before", args: ["birth_leonardo", "prod_mona_lisa"] });
    assert.equal(oracle.checkSat().isSat, true);

    // Speculative anachronistic assertion must yield UNSAT and recover cleanly after popLevel
    oracle.pushLevel();
    oracle.assertLiteral({ id: 6, predicate: "edtfSpan", args: ["posthumous_work", "1550/1560"] });
    oracle.assertLiteral({ id: 7, predicate: "withinLifespan", args: ["leonardo", "posthumous_work"] });
    const conflict = oracle.checkSat();
    assert.equal(conflict.isSat, false);
    assert.ok(conflict.conflict);
    oracle.popLevel();
    assert.equal(oracle.checkSat().isSat, true);
  });

  it("solves joint ontology + chronology consistency via verifyCidocChronologyCrossTheory", () => {
    const satResult = verifyCidocChronologyCrossTheory(
      {
        subClasses: [
          ["E21_Person", "E39_Actor"],
          ["E12_Production", "E7_Activity"],
        ],
        disjointClasses: [["E21_Person", "E53_Place"]],
        entities: [{ id: "leonardo", className: "E21_Person" }],
        lifespans: [{ entityId: "leonardo", edtf: "1452/1519" }],
        events: [{ id: "mona_prod", className: "E12_Production", edtf: "1503/1516", actorId: "leonardo" }],
      },
      createHumanitiesTheoryCoordinator(),
    );
    assert.equal(satResult.isSat, true);

    const unsatResult = verifyCidocChronologyCrossTheory(
      {
        disjointClasses: [["E21_Person", "E53_Place"]],
        entities: [
          { id: "florence", className: "E21_Person" },
          { id: "florence", className: "E53_Place" },
        ],
      },
      createHumanitiesTheoryCoordinator(),
    );
    assert.equal(unsatResult.isSat, false);
  });
});
