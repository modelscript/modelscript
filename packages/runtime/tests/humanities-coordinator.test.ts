// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createHumanitiesTheoryCoordinator,
  verifyCidocChronologyCrossTheory,
} from "../src/humanities/coordinator_bridge.js";

describe("Humanities Nelson-Oppen Coordinator Bridge", () => {
  it("registers all five humanities and ontology oracles in createHumanitiesTheoryCoordinator", () => {
    const coordinator = createHumanitiesTheoryCoordinator();
    const names = coordinator.getRegisteredOracles().map((o) => o.name);
    assert.deepEqual(names, [
      "OntologyTheoryOracle",
      "ChronologyTheoryOracle",
      "StratigraphyTheoryOracle",
      "TextualCriticismOracle",
      "MusicTheoryOracle",
    ]);
  });

  it("returns SAT for consistent CIDOC-CRM entities, lifespans, and event relations", () => {
    const res = verifyCidocChronologyCrossTheory({
      subClasses: [["E21_Person", "E39_Actor"]],
      disjointClasses: [["E21_Person", "E53_Place"]],
      entities: [
        { id: "davinci", className: "E21_Person", edtf: "1452/1519" },
        { id: "florence", className: "E53_Place" },
      ],
      events: [
        {
          id: "painting_mona_lisa",
          className: "E12_Production",
          edtf: "1503/1517~",
          actorId: "davinci",
        },
      ],
      relations: [{ kind: "during", inner: "painting_mona_lisa", outer: "davinci" }],
    });

    assert.equal(res.status, "SAT");
    assert.equal(res.isSat, true);
    assert.equal(res.conflict, undefined);
    const chronModel = res.models["ChronologyTheoryOracle"] as Record<string, [number, number]> | undefined;
    assert.ok(chronModel, "Expected ChronologyTheoryOracle model");
    assert.deepEqual(chronModel["davinci"], [1452, 1519]);
    assert.deepEqual(chronModel["painting_mona_lisa"], [1503, 1517]);
  });

  it("detects chronological anachronism UNSAT when an event falls outside an actor's lifespan", () => {
    const res = verifyCidocChronologyCrossTheory({
      entities: [{ id: "davinci", className: "E21_Person", edtf: "1452/1519" }],
      events: [
        {
          id: "moon_landing",
          className: "E5_Event",
          span: [1969, 1969],
          actorId: "davinci",
        },
      ],
    });

    assert.equal(res.status, "UNSAT");
    assert.equal(res.isSat, false);
    assert.equal(res.conflict?.theoryName, "ChronologyTheoryOracle");
    assert.ok(res.conflict?.explanation.includes("Anachronism Detected"));
    assert.ok(res.conflict?.culpritEntities.includes("davinci"));
    assert.ok(res.conflict?.culpritEntities.includes("moon_landing"));
  });

  it("detects ontological disjointness UNSAT in CIDOC-CRM TBox/ABox", () => {
    const res = verifyCidocChronologyCrossTheory({
      subClasses: [["E21_Person", "E39_Actor"]],
      disjointClasses: [["E39_Actor", "E53_Place"]],
      entities: [{ id: "florence_entity", className: "E21_Person" }],
      relations: [{ kind: "instanceOf", entityId: "florence_entity", className: "E53_Place" }],
    });

    assert.equal(res.status, "UNSAT");
    assert.equal(res.isSat, false);
    assert.equal(res.conflict?.theoryName, "OntologyTheoryOracle");
    assert.ok(res.conflict?.culpritEntities.includes("florence_entity"));
  });

  it("propagates sameIndividual equalities across OntologyTheoryOracle and ChronologyTheoryOracle to detect cross-theory anachronisms", () => {
    const res = verifyCidocChronologyCrossTheory({
      entities: [
        { id: "davinci", className: "E21_Person", edtf: "1452/1519" },
        { id: "leonardo_alias", className: "E21_Person" },
      ],
      events: [
        {
          id: "treaty_of_westphalia",
          className: "E5_Event",
          edtf: "1648",
        },
      ],
      relations: [
        { kind: "sameIndividual", entityA: "davinci", entityB: "leonardo_alias" },
        { kind: "withinLifespan", personId: "leonardo_alias", eventId: "treaty_of_westphalia" },
      ],
    });

    assert.equal(res.status, "UNSAT");
    assert.equal(res.isSat, false);
    assert.equal(res.conflict?.theoryName, "ChronologyTheoryOracle");
    assert.ok(
      res.sharedEqualities.some(
        (eq) =>
          (eq.varA === "davinci" && eq.varB === "leonardo_alias") ||
          (eq.varA === "leonardo_alias" && eq.varB === "davinci"),
      ),
      "Expected Nelson-Oppen shared equality between davinci and leonardo_alias",
    );
  });

  it("detects cross-theory UNSAT when sameIndividual merges incompatible temporal spans", () => {
    const res = verifyCidocChronologyCrossTheory({
      entities: [
        { id: "author_a", className: "E21_Person", span: [1200, 1260] },
        { id: "author_b", className: "E21_Person", span: [1450, 1510] },
      ],
      sameIndividuals: [["author_a", "author_b"]],
    });

    assert.equal(res.status, "UNSAT");
    assert.equal(res.isSat, false);
    assert.equal(res.conflict?.theoryName, "ChronologyTheoryOracle");
    assert.ok(res.sharedEqualities.length >= 1);
  });
});
