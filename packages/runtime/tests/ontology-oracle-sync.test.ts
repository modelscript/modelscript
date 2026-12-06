// SPDX-License-Identifier: AGPL-3.0-or-later

import { BFO, IOF, PHYSICAL_DOMAINS, RELATIONS, type OWL2Axiom } from "@modelscript/ontology";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConstraintTheoryOracle, OntologyTheoryOracle, SemanticTheoryCoordinator } from "../src/index.js";

describe("OntologyTheoryOracle BFO/IOF Sync & Nelson-Oppen Integration", () => {
  it("seeds BFO/IOF core axioms and detects cross-language Continuant vs Occurrent conflict", () => {
    const coordinator = new SemanticTheoryCoordinator();
    const ontology = new OntologyTheoryOracle();
    coordinator.registerOracle(ontology);

    const bfoIds = ontology.seedBfoIofCore(1);
    assert.ok(bfoIds.length > 20, "Should assert BFO/IOF core axioms as theory literals");

    const syncedIds = ontology.syncAxioms([
      { type: "IndividualDeclaration", iri: "sysml2:valveActuate", sourceLang: "sysml2" },
      { type: "ClassAssertion", classIri: BFO.Process, individualIri: "sysml2:valveActuate", sourceLang: "sysml2" },
      { type: "IndividualDeclaration", iri: "modelica:valveComp", sourceLang: "modelica" },
      { type: "ClassAssertion", classIri: IOF.Component, individualIri: "modelica:valveComp", sourceLang: "modelica" },
      {
        type: "SameIndividual",
        individualIris: ["sysml2:valveActuate", "modelica:valveComp"],
        sourceLang: "digital-thread",
      },
    ]);

    const res = coordinator.checkSat();
    assert.equal(res.isSat, false, "Equating a Process with an IOF Component must be UNSAT");
    assert.ok(
      res.conflict?.explanation.includes("disjoint"),
      `Expected disjointness explanation, got: ${res.conflict?.explanation}`,
    );

    // Retracting the conflicting synced axioms restores SAT
    ontology.retractSyncedAxioms(syncedIds);
    const resAfter = coordinator.checkSat();
    assert.equal(resAfter.isSat, true, "Retracting synced axioms must restore SAT");
  });

  it("propagates shared equalities from ConstraintTheoryOracle into synced OntologyTheoryOracle", () => {
    const coordinator = new SemanticTheoryCoordinator();
    const ontology = new OntologyTheoryOracle();
    const constraints = new ConstraintTheoryOracle();
    coordinator.registerOracle(ontology);
    coordinator.registerOracle(constraints);

    ontology.seedBfoIofCore(1, coordinator);
    ontology.syncAxioms(
      [
        { type: "ClassAssertion", classIri: PHYSICAL_DOMAINS.ElectricalPort, individualIri: "p1", sourceLang: "spice" },
        {
          type: "ClassAssertion",
          classIri: PHYSICAL_DOMAINS.HydraulicPort,
          individualIri: "p2",
          sourceLang: "modelica",
        },
      ],
      undefined,
      coordinator,
    );

    // Arithmetic/constraint theory forces p1 in [5, 5] and p2 in [5, 5] => p1 == p2
    coordinator.assertLiteral({ id: 5001, predicate: "interval", args: ["p1", 5, 5], domain: "constraint" });
    coordinator.assertLiteral({ id: 5002, predicate: "interval", args: ["p2", 5, 5], domain: "constraint" });

    const res = coordinator.checkSat();
    assert.equal(
      res.isSat,
      false,
      "p1 == p2 via ConstraintTheoryOracle must trigger ElectricalPort vs HydraulicPort conflict",
    );
  });

  it("enforces ObjectPropertyDomain and ObjectPropertyRange during syncAxioms", () => {
    const ontology = new OntologyTheoryOracle();
    ontology.seedBfoIofCore(1);
    ontology.syncAxioms([
      { type: "ClassAssertion", classIri: IOF.Component, individualIri: "modelica:Pump", sourceLang: "modelica" },
      {
        type: "ObjectPropertyAssertion",
        propertyIri: RELATIONS.has_participant,
        subjectIri: "modelica:Pump",
        objectIri: "modelica:Fluid",
        sourceLang: "modelica",
      },
    ]);

    // ro:has_participant has domain BFO.Process; modelica:Pump is IOF.Component (MaterialEntity) => UNSAT
    const res = ontology.checkSat();
    assert.equal(res.isSat, false, "ObjectPropertyDomain on ro:has_participant must catch Component used as Process");
  });

  it("incrementally asserts, skips duplicates, and retracts via applyAxiomDelta (direct & coordinator sink)", () => {
    const axProcess: OWL2Axiom = {
      type: "ClassAssertion",
      classIri: BFO.Process,
      individualIri: "sysml2:act1",
      sourceLang: "sysml2",
    };
    const axComponent: OWL2Axiom = {
      type: "ClassAssertion",
      classIri: IOF.Component,
      individualIri: "modelica:comp1",
      sourceLang: "modelica",
    };
    const axSame: OWL2Axiom = {
      type: "SameIndividual",
      individualIris: ["sysml2:act1", "modelica:comp1"],
      sourceLang: "digital-thread",
    };
    const axDisjointTriple: OWL2Axiom = {
      type: "DisjointClasses",
      classIris: ["ex:ModeA", "ex:ModeB", "ex:ModeC"],
      sourceLang: "sysml2",
    };

    // 1. Direct oracle path
    const direct = new OntologyTheoryOracle();
    direct.seedBfoIofCore(1);

    const d1 = direct.applyAxiomDelta({ assertions: [axProcess, axComponent], retractions: [] });
    assert.equal(d1.assertedIds.length, 2);
    assert.equal(d1.retractedIds.length, 0);
    assert.equal(direct.checkSat().isSat, true);

    // Skips already-synced axProcess and asserts only axSame + axDisjointTriple (1 + 3 = 4 literals)
    const d2 = direct.applyAxiomDelta({ assertions: [axProcess, axSame, axDisjointTriple], retractions: [] });
    assert.equal(d2.assertedIds.length, 4);
    assert.equal(d2.retractedIds.length, 0);
    assert.equal(direct.checkSat().isSat, false);

    // Retracting only axSame restores SAT while keeping axProcess and axComponent intact
    const d3 = direct.applyAxiomDelta({ assertions: [], retractions: [axSame] });
    assert.equal(d3.retractedIds.length, 1);
    assert.equal(d3.assertedIds.length, 0);
    assert.equal(direct.checkSat().isSat, true);

    // axProcess and axComponent must still be tracked (skipped), while axSame is re-asserted
    const d4 = direct.applyAxiomDelta({ assertions: [axProcess, axComponent, axSame], retractions: [] });
    assert.equal(d4.assertedIds.length, 1);
    assert.equal(direct.checkSat().isSat, false);

    // Retracting multi-literal axiom retracts all 3 of its literals
    const d5 = direct.applyAxiomDelta({ assertions: [], retractions: [axDisjointTriple, axSame] });
    assert.equal(d5.retractedIds.length, 4);
    assert.equal(direct.checkSat().isSat, true);

    // reset() clears tracked axiom keys
    direct.reset();
    const dAfterReset = direct.applyAxiomDelta({ assertions: [axProcess], retractions: [] });
    assert.equal(dAfterReset.assertedIds.length, 1);

    // 2. Coordinator sink path
    const coordinator = new SemanticTheoryCoordinator();
    const oracle = new OntologyTheoryOracle();
    coordinator.registerOracle(oracle);
    oracle.seedBfoIofCore(1, coordinator);

    const c1 = oracle.applyAxiomDelta({ assertions: [axProcess, axComponent, axSame], retractions: [] }, coordinator);
    assert.equal(c1.assertedIds.length, 3);
    assert.equal(coordinator.checkSat().isSat, false);

    // Retract axSame while passing already-synced axProcess in assertions
    const c2 = oracle.applyAxiomDelta({ assertions: [axProcess], retractions: [axSame] }, coordinator);
    assert.equal(c2.assertedIds.length, 0);
    assert.equal(c2.retractedIds.length, 1);
    assert.equal(coordinator.checkSat().isSat, true);

    // Re-asserting [axProcess, axComponent, axSame] skips axProcess & axComponent and only asserts axSame
    const c3 = oracle.applyAxiomDelta({ assertions: [axProcess, axComponent, axSame], retractions: [] }, coordinator);
    assert.equal(c3.assertedIds.length, 1);
    assert.equal(coordinator.checkSat().isSat, false);
  });
});
