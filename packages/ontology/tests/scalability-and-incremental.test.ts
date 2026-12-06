// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  getBfoIofCoreAxioms,
  getDefaultEngineeringShaclShapes,
  getDefaultEngineeringSwrlRules,
  IOF,
  PHYSICAL_DOMAINS,
  RELATIONS,
  WasmOntologyReasoner,
  WasmOntologyStore,
  type OWL2Axiom,
} from "../src/index.js";

test("WasmOntologyStore skips unchanged partitions via fingerprint and maintains O(1) declared sets", () => {
  const store = new WasmOntologyStore();
  const partA: OWL2Axiom[] = [
    { type: "ClassDeclaration", iri: "modelica:Motor" },
    { type: "IndividualDeclaration", iri: "modelica:motor1" },
  ];
  const partB: OWL2Axiom[] = [
    { type: "ClassDeclaration", iri: "sysml2:Drive" },
    { type: "ClassDeclaration", iri: "modelica:Motor" },
  ];

  const d1 = store.setAxioms("file://a.mo", partA);
  assert.equal(d1.assertions.length, 2);
  assert.equal(store.size, 2);
  const revAfterFirst = store.revision;

  // Identical re-projection must be an instant no-op
  const dNoop = store.setAxioms("file://a.mo", [
    { type: "ClassDeclaration", iri: "modelica:Motor" },
    { type: "IndividualDeclaration", iri: "modelica:motor1" },
  ]);
  assert.equal(dNoop.assertions.length, 0);
  assert.equal(dNoop.retractions.length, 0);
  assert.equal(store.revision, revAfterFirst);

  store.setAxioms("file://b.sysml", partB);
  assert.equal(store.size, 4);
  assert.equal(store.declaredClasses.has("modelica:Motor"), true);
  assert.equal(store.declaredClasses.has("sysml2:Drive"), true);
  assert.equal(store.declaredIndividuals.has("modelica:motor1"), true);

  // Removing file A keeps modelica:Motor because file B also declares it
  store.clearAxioms("file://a.mo");
  assert.equal(store.size, 2);
  assert.equal(store.declaredClasses.has("modelica:Motor"), true);
  assert.equal(store.declaredIndividuals.has("modelica:motor1"), false);

  // Lazy axioms getter materializes accurately on demand
  assert.equal(store.axioms.length, 2);
});

test("WasmOntologyReasoner stays incremental (isClassified === true) with BFO DisjointClasses + SWRL active", () => {
  const reasoner = new WasmOntologyReasoner();
  const base: OWL2Axiom[] = [
    ...getBfoIofCoreAxioms(),
    ...getDefaultEngineeringSwrlRules(),
    { type: "ClassDeclaration", iri: "modelica:Sensor" },
    { type: "SubClassOf", subClassIri: "modelica:Sensor", superClassIri: PHYSICAL_DOMAINS.PhysicalPort },
  ];
  reasoner.loadOntology(base);
  reasoner.classify();
  assert.equal(reasoner.isClassified, true);

  // Additive delta containing port-domain connection should stay incremental & trigger targeted SWRL rule
  reasoner.applyDelta({
    assertions: [
      { type: "IndividualDeclaration", iri: "modelica:p1" },
      { type: "IndividualDeclaration", iri: "sysml2:p2" },
      { type: "ClassAssertion", individualIri: "modelica:p1", classIri: PHYSICAL_DOMAINS.ElectricalPort },
      {
        type: "ObjectPropertyAssertion",
        propertyIri: RELATIONS.connected_to,
        subjectIri: "modelica:p1",
        objectIri: "sysml2:p2",
      },
    ],
    retractions: [],
  });

  assert.equal(
    reasoner.isClassified,
    true,
    "additive delta with static BFO DisjointClasses + SWRL must stay incremental",
  );
  const p2Types = reasoner.query({ type: "instances", iri: PHYSICAL_DOMAINS.ElectricalPort });
  assert.ok(p2Types.bindings.includes("sysml2:p2"), "incremental targeted SWRL should propagate ElectricalPort");
});

test("5,000-triple scalability: incremental applyDelta + focus-node-scoped SHACL stay fast", () => {
  const reasoner = new WasmOntologyReasoner();
  const bulk: OWL2Axiom[] = [...getBfoIofCoreAxioms(), ...getDefaultEngineeringSwrlRules()];

  const N = 1250; // 4 axioms each = 5,000 triples
  for (let i = 0; i < N; i++) {
    const ind = `modelica:comp_${i}`;
    const port = `modelica:port_${i}`;
    bulk.push(
      { type: "IndividualDeclaration", iri: ind },
      { type: "ClassAssertion", individualIri: ind, classIri: PHYSICAL_DOMAINS.ElectricalPort },
      { type: "ObjectPropertyAssertion", propertyIri: RELATIONS.connected_to, subjectIri: ind, objectIri: port },
      { type: "DataPropertyAssertion", propertyIri: "iof:hasMass", subjectIri: ind, value: String(i + 1) },
    );
  }
  // Unsatisfied requirement outside the edited file's focus set
  bulk.push(
    { type: "IndividualDeclaration", iri: "sysml2:OtherReq" },
    { type: "ClassAssertion", individualIri: "sysml2:OtherReq", classIri: IOF.RequirementSpecification },
  );

  reasoner.loadOntology(bulk);
  reasoner.classify();

  const t0 = performance.now();
  reasoner.applyDelta({
    assertions: [
      { type: "IndividualDeclaration", iri: "sysml2:EditedReq" },
      { type: "ClassAssertion", individualIri: "sysml2:EditedReq", classIri: IOF.RequirementSpecification },
      { type: "IndividualDeclaration", iri: "modelica:editedPort" },
      { type: "ClassAssertion", individualIri: "modelica:editedPort", classIri: PHYSICAL_DOMAINS.ThermalPort },
    ],
    retractions: [],
  });
  const deltaMs = performance.now() - t0;

  assert.equal(reasoner.isClassified, true);
  assert.ok(deltaMs < 250, `Expected fast incremental applyDelta on 5,000 triples, took ${deltaMs.toFixed(1)}ms`);

  const shapes = getDefaultEngineeringShaclShapes("advisory");
  const shaclStart = performance.now();
  const scopedViolations = reasoner.validateShaclForNodes(shapes, new Set(["sysml2:EditedReq"]));
  const shaclMs = performance.now() - shaclStart;

  assert.ok(shaclMs < 150, `Expected fast focus-node SHACL on 5,000 triples, took ${shaclMs.toFixed(1)}ms`);
  assert.ok(scopedViolations.some((v) => v.focusNode === "sysml2:EditedReq"));
  assert.equal(
    scopedViolations.some((v) => v.focusNode === "sysml2:OtherReq"),
    false,
    "focus-node SHACL must not inspect/report unrelated workspace nodes",
  );
});

test("Bot-locality module scoping isolates 3-axiom contradiction inside 1,000+ axioms", () => {
  const reasoner = new WasmOntologyReasoner();
  const axioms: OWL2Axiom[] = [];

  for (let i = 0; i < 400; i++) {
    axioms.push(
      { type: "ClassDeclaration", iri: `ns:NoiseClass_${i}` },
      { type: "SubClassOf", subClassIri: `ns:NoiseClass_${i}`, superClassIri: "ns:NoiseRoot" },
      { type: "ClassAssertion", individualIri: `ns:noiseInd_${i}`, classIri: `ns:NoiseClass_${i}` },
    );
  }
  axioms.push(
    { type: "DisjointClasses", classIris: ["ns:Hot", "ns:Cold"] },
    { type: "ClassAssertion", individualIri: "ns:probe", classIri: "ns:Hot" },
    { type: "ClassAssertion", individualIri: "ns:probe", classIri: "ns:Cold" },
  );

  reasoner.loadOntology(axioms);
  reasoner.classify();

  const res = reasoner.checkConsistency();
  assert.equal(res.isConsistent, false);
  const core = reasoner.quickXplain([]);
  assert.ok(core.length <= 3, `Expected minimal conflict core of size <= 3, got ${core.length}`);
  assert.ok(core.some((a) => a.type === "DisjointClasses"));
});
