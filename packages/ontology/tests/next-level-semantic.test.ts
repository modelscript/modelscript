// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  BFO,
  computeSemanticBlastRadius,
  getBfoIofCoreAxioms,
  getQudtQuantityKindPack,
  getSafetyCompliancePack,
  getSupplyChainLcaPack,
  IncrementalPolyglotOntologyEngine,
  IOF,
  IOF_SAFETY,
  IOF_SUPPLY_CHAIN,
  PHYSICAL_DOMAINS,
  projectVerificationVerdictsToAxioms,
  queryVerificationKnowledgeGraph,
  RELATIONS,
  serializeAxiomsToJsonLd,
  serializeAxiomsToTriG,
  serializeAxiomsToTurtle,
  synthesizeSemanticRepairs,
  TableauReasoner,
  type OntologySymbolEntry,
  type OntologySymbolIndex,
} from "../src/index.js";

function makeEntry(overrides: Partial<OntologySymbolEntry> & { id: number; name: string }): OntologySymbolEntry {
  return {
    kind: "Component",
    ruleName: "component_declaration",
    namePath: "name",
    startOffset: 0,
    endOffset: 10,
    parentId: null,
    exports: [],
    inherits: [],
    metadata: {},
    fieldName: null,
    ...overrides,
  };
}

function makeIndex(entries: OntologySymbolEntry[]): OntologySymbolIndex {
  return {
    symbols: new Map(entries.map((e) => [e.id, e])),
    byName: new Map(entries.map((e) => [e.name, [e.id]])),
    childrenOf: new Map([[null, entries.map((e) => e.id)]]),
  };
}

test("verification feedback projects verdicts and answers BGP queries by safety margin", () => {
  const verdicts = projectVerificationVerdictsToAxioms([
    {
      entityIri: "modelica:Inverter",
      status: "verified",
      oracleName: "SafetyTheoryOracle",
      safetyMargin: 0.05,
      commitSha: "abc1234",
      requirementIri: "sysml2:ReqThermal",
    },
    {
      entityIri: "modelica:Motor",
      status: "verified",
      oracleName: "SafetyTheoryOracle",
      safetyMargin: 0.45,
      commitSha: "abc1234",
    },
    {
      entityIri: "spice:Driver",
      status: "violated",
      oracleName: "ConstraintTheoryOracle",
      safetyMargin: -0.1,
    },
  ]);

  const reasoner = new TableauReasoner();
  reasoner.loadOntology([...getBfoIofCoreAxioms(), ...verdicts]);
  reasoner.classify();
  assert.equal(reasoner.checkConsistency().isConsistent, true);

  const lowMargin = queryVerificationKnowledgeGraph(reasoner, { status: "verified", maxSafetyMargin: 0.1 });
  assert.equal(lowMargin.length, 1);
  assert.equal(lowMargin[0]?.entityIri, "modelica:Inverter");
  assert.equal(lowMargin[0]?.requirementIri, "sysml2:ReqThermal");

  const violated = queryVerificationKnowledgeGraph(reasoner, { status: "violated" });
  assert.equal(violated.length, 1);
  assert.equal(violated[0]?.entityIri, "spice:Driver");
});

test("domain packs enforce SafetyGoal SHACL, LCA negative carbon SHACL, and QUDT disjointness", () => {
  const safety = getSafetyCompliancePack();
  const lca = getSupplyChainLcaPack();
  const qudt = getQudtQuantityKindPack();

  const reasoner = new TableauReasoner();
  reasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...safety.axioms,
    ...lca.axioms,
    ...qudt.axioms,
    { type: "IndividualDeclaration", iri: "sysml2:SG1", sourceLang: "sysml2" },
    { type: "ClassAssertion", classIri: IOF_SAFETY.SafetyGoal, individualIri: "sysml2:SG1", sourceLang: "sysml2" },
    { type: "IndividualDeclaration", iri: "bom:PartX", sourceLang: "bom" },
    { type: "ClassAssertion", classIri: IOF_SUPPLY_CHAIN.SupplierPart, individualIri: "bom:PartX", sourceLang: "bom" },
    {
      type: "DataPropertyAssertion",
      propertyIri: IOF_SUPPLY_CHAIN.embodiedCarbonKgCo2e,
      subjectIri: "bom:PartX",
      value: "-5",
      datatype: "xsd:double",
      sourceLang: "bom",
    },
  ]);
  reasoner.classify();

  const safetyViolations = reasoner.validateShacl(safety.shaclShapes);
  assert.equal(safetyViolations.length, 2, "Unmitigated & unverified SafetyGoal must trigger 2 SHACL violations");

  const lcaViolations = reasoner.validateShacl(lca.shaclShapes);
  assert.equal(
    lcaViolations.length,
    2,
    "SupplierPart missing supplier and negative carbon must trigger 2 SHACL violations",
  );
});

test("synthesizeSemanticRepairs produces transducer and split-twin repairs from MUS", () => {
  const portRepairs = synthesizeSemanticRepairs({
    minimalConflictCore: [
      { type: "ClassAssertion", classIri: PHYSICAL_DOMAINS.ElectricalPort, individualIri: "mo:p1" },
      { type: "ClassAssertion", classIri: PHYSICAL_DOMAINS.MechanicalRotationalPort, individualIri: "mo:p2" },
      { type: "ObjectPropertyAssertion", propertyIri: RELATIONS.connected_to, subjectIri: "mo:p1", objectIri: "mo:p2" },
    ],
    currentLang: "modelica",
  });
  assert.ok(portRepairs.some((r) => r.kind === "insert-transducer" && r.suggestedSnippet.includes("EMF")));

  const twinRepairs = synthesizeSemanticRepairs({
    minimalConflictCore: [
      { type: "SubClassOf", subClassIri: "sysml2:Act", superClassIri: BFO.Process },
      { type: "SubClassOf", subClassIri: "modelica:Act", superClassIri: IOF.Component },
      { type: "DisjointClasses", classIris: [BFO.Continuant, BFO.Occurrent] },
    ],
    authoritativeLang: "sysml2",
    currentLang: "modelica",
  });
  assert.ok(twinRepairs.some((r) => r.kind === "split-twin" && r.isPreferred));
});

test("computeSemanticBlastRadius detects impacted cross-language requirements and port domain changes", () => {
  const moBase = `model Drive\n  Modelica.Electrical.Analog.Interfaces.Pin p1;\nend Drive;`;
  const moHead = `model Drive\n  Modelica.Fluid.Interfaces.FluidPort p1;\nend Drive;`;
  const sysmlText = `package P {\n  requirement ReqDrive;\n  part Drive;\n  satisfy ReqDrive by Drive;\n}`;

  const moIdx = makeIndex([
    makeEntry({ id: 1, name: "Drive", kind: "Class", ruleName: "class_definition", metadata: { classKind: "model" } }),
    makeEntry({ id: 2, name: "p1", kind: "Component", ruleName: "component_clause", parentId: 1 }),
  ]);
  const sysmlIdx = makeIndex([
    makeEntry({
      id: 10,
      name: "ReqDrive",
      kind: "Requirement",
      ruleName: "requirement_usage",
      metadata: { defKind: "requirement" },
    }),
    makeEntry({ id: 11, name: "Drive", kind: "Part", ruleName: "part_usage", metadata: { defKind: "part" } }),
  ]);

  const blast = computeSemanticBlastRadius({
    baseSources: [
      { langId: "modelica", uri: "file:///drive.mo", sourceText: moBase, symbolIndex: moIdx },
      { langId: "sysml2", uri: "file:///sys.sysml", sourceText: sysmlText, symbolIndex: sysmlIdx },
    ],
    headSources: [
      { langId: "modelica", uri: "file:///drive.mo", sourceText: moHead, symbolIndex: moIdx },
      { langId: "sysml2", uri: "file:///sys.sysml", sourceText: sysmlText, symbolIndex: sysmlIdx },
    ],
    changedUris: ["file:///drive.mo"],
  });

  assert.equal(blast.portDomainChanges.length, 1);
  assert.equal(blast.portDomainChanges[0]?.before, PHYSICAL_DOMAINS.ElectricalPort);
  assert.equal(blast.portDomainChanges[0]?.after, PHYSICAL_DOMAINS.HydraulicPort);
  assert.ok(blast.impactedRequirements.includes("sysml2:ReqDrive"));
  assert.ok(blast.selectiveVerificationTargets.includes("file:///sys.sysml"));
});

test("IncrementalPolyglotOntologyEngine caches unchanged files and accepts custom ShaclAccelerator", () => {
  const engine = new IncrementalPolyglotOntologyEngine();
  const idx = makeIndex([
    makeEntry({
      id: 1,
      name: "Req1",
      kind: "Requirement",
      ruleName: "requirement_usage",
      metadata: { defKind: "requirement" },
    }),
  ]);

  assert.equal(
    engine.updateSource({
      langId: "sysml2",
      uri: "file:///a.sysml",
      sourceText: "requirement Req1;",
      symbolIndex: idx,
    }),
    true,
  );
  assert.equal(
    engine.updateSource({
      langId: "sysml2",
      uri: "file:///a.sysml",
      sourceText: "requirement Req1;",
      symbolIndex: idx,
    }),
    false,
  );

  let accelCalled = false;
  const res = engine.audit({
    accelerator: {
      validate: () => {
        accelCalled = true;
        return [];
      },
    },
  });
  assert.equal(accelCalled, true);
  assert.equal(res.metrics.cacheHits, 1);
  assert.equal(res.metrics.cacheMisses, 1);
  assert.equal(res.isConsistent, true);
});

test("RDF serializers export valid TriG, JSON-LD, and Turtle", () => {
  const axioms = [
    { type: "ClassDeclaration" as const, iri: "modelica:Motor" },
    { type: "SubClassOf" as const, subClassIri: "modelica:Motor", superClassIri: IOF.Component },
  ];
  const trig = serializeAxiomsToTriG({ modelica: axioms });
  assert.ok(trig.includes("@prefix iof:"));
  assert.ok(trig.includes("<urn:modelscript:graph:modelica> {"));

  const turtle = serializeAxiomsToTurtle(axioms);
  assert.ok(turtle.includes("rdfs:subClassOf iof:Component"));

  const jsonld = serializeAxiomsToJsonLd(axioms, "urn:modelscript:test");
  assert.equal(jsonld["@id"], "urn:modelscript:test");
  assert.ok(Array.isArray(jsonld["@graph"]) && jsonld["@graph"].length === 1);
});
