// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  BFO,
  getBfoIofCoreAxioms,
  getDefaultEngineeringShaclShapes,
  getDefaultEngineeringSwrlRules,
  IOF,
  PHYSICAL_DOMAINS,
  projectHypergraphThreadsToAxioms,
  RELATIONS,
  SemanticAxiomProjector,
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

test("BFO/IOF vocabulary includes physical port domains and property domain/range axioms", () => {
  const axioms = getBfoIofCoreAxioms();
  const hasDomainDisjoint = axioms.some(
    (a) =>
      a.type === "DisjointClasses" &&
      a.classIris.includes(PHYSICAL_DOMAINS.ElectricalPort) &&
      a.classIris.includes(PHYSICAL_DOMAINS.HydraulicPort),
  );
  assert.ok(hasDomainDisjoint, "Physical port domains must be mutually disjoint");

  const hasParticipantDomain = axioms.some(
    (a) =>
      a.type === "ObjectPropertyDomain" && a.propertyIri === RELATIONS.has_participant && a.domainIri === BFO.Process,
  );
  assert.ok(hasParticipantDomain, "ro:has_participant must declare BFO.Process domain");
});

test("SWRL rules + physical port disjointness catch incompatible cross-domain port connections", () => {
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...getDefaultEngineeringSwrlRules(),
    { type: "IndividualDeclaration", iri: "modelica:Motor.p", sourceLang: "modelica" },
    {
      type: "ClassAssertion",
      classIri: PHYSICAL_DOMAINS.ElectricalPort,
      individualIri: "modelica:Motor.p",
      sourceLang: "modelica",
    },
    { type: "IndividualDeclaration", iri: "sysml2:Pump.fluidOut", sourceLang: "sysml2" },
    {
      type: "ClassAssertion",
      classIri: PHYSICAL_DOMAINS.HydraulicPort,
      individualIri: "sysml2:Pump.fluidOut",
      sourceLang: "sysml2",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: RELATIONS.connected_to,
      subjectIri: "modelica:Motor.p",
      objectIri: "sysml2:Pump.fluidOut",
      sourceLang: "digital-thread",
    },
  ]);

  reasoner.classify();
  const res = reasoner.checkConsistency();
  assert.equal(res.isConsistent, false, "Connecting ElectricalPort to HydraulicPort must be inconsistent");
});

test("SemanticAxiomProjector supports declarative adapters, 4D timeslices/snapshots, and topology", () => {
  SemanticAxiomProjector.clearAdapters();
  SemanticAxiomProjector.registerAdapter({
    langId: "custom-dsl",
    classifySymbol: (entry) =>
      entry.kind === "Valve" ? { superClassIri: IOF.Component, isIndividual: false } : undefined,
  });

  const idx: OntologySymbolIndex = {
    symbols: new Map([
      [
        1,
        makeEntry({
          id: 1,
          name: "Actuate",
          kind: "Action",
          ruleName: "action_definition",
          metadata: { defKind: "action" },
        }),
      ],
      [2, makeEntry({ id: 2, name: "startup", kind: "Timeslice", ruleName: "timeslice_usage", parentId: 1 })],
      [3, makeEntry({ id: 3, name: "t0", kind: "Snapshot", ruleName: "snapshot_usage", parentId: 1 })],
      [4, makeEntry({ id: 4, name: "Motor", kind: "Class", ruleName: "class_definition" })],
      [
        5,
        makeEntry({
          id: 5,
          name: "R",
          kind: "Parameter",
          ruleName: "parameter_decl",
          parentId: 4,
          metadata: { unit: "Ohm", value: 10 },
        }),
      ],
      [6, makeEntry({ id: 6, name: "MainValve", kind: "Valve", ruleName: "valve_def" })],
    ]),
    byName: new Map(),
    childrenOf: new Map(),
  };

  const sysmlAxioms = SemanticAxiomProjector.projectSymbolIndex(idx, { sourceLang: "sysml2" });
  assert.ok(
    sysmlAxioms.some(
      (a) =>
        a.type === "ClassAssertion" &&
        a.individualIri === "sysml2:Actuate.startup" &&
        a.classIri === BFO.TemporalRegion,
    ),
    "Timeslice should project to BFO.TemporalRegion",
  );
  assert.ok(
    sysmlAxioms.some(
      (a) =>
        a.type === "ClassAssertion" && a.individualIri === "sysml2:Actuate.t0" && a.classIri === BFO.ProcessBoundary,
    ),
    "Snapshot should project to BFO.ProcessBoundary",
  );
  assert.ok(
    sysmlAxioms.some(
      (a) =>
        a.type === "ObjectPropertyAssertion" &&
        a.propertyIri === RELATIONS.occupies_temporal_region &&
        a.subjectIri === "sysml2:Actuate",
    ),
    "Timeslice/Snapshot inside action should emit occupies_temporal_region",
  );
  assert.ok(
    sysmlAxioms.some(
      (a) => a.type === "SubClassOf" && a.subClassIri === "sysml2:Motor.R" && a.superClassIri === BFO.Quality,
    ),
    "Parameter should subsume under BFO.Quality",
  );
  assert.ok(
    sysmlAxioms.some(
      (a) => a.type === "DataPropertyAssertion" && a.propertyIri === RELATIONS.has_unit && a.value === "Ohm",
    ),
    "Unit metadata should emit qudt:unit",
  );

  const customAxioms = SemanticAxiomProjector.projectSymbolIndex(idx, { sourceLang: "custom-dsl" });
  assert.ok(
    customAxioms.some(
      (a) => a.type === "SubClassOf" && a.subClassIri === "custom-dsl:MainValve" && a.superClassIri === IOF.Component,
    ),
    "Registered SemanticProjectionAdapter must take precedence",
  );
  SemanticAxiomProjector.clearAdapters();
});

test("SHACL engineering shapes flag unsatisfied requirements and missing strict port units", () => {
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    { type: "IndividualDeclaration", iri: "sysml2:Req1", sourceLang: "sysml2" },
    {
      type: "ClassAssertion",
      classIri: IOF.RequirementSpecification,
      individualIri: "sysml2:Req1",
      sourceLang: "sysml2",
    },
    { type: "IndividualDeclaration", iri: "modelica:Pin1", sourceLang: "modelica" },
    {
      type: "ClassAssertion",
      classIri: PHYSICAL_DOMAINS.ElectricalPort,
      individualIri: "modelica:Pin1",
      sourceLang: "modelica",
    },
  ]);
  reasoner.classify();

  const advisoryViolations = reasoner.validateShacl(getDefaultEngineeringShaclShapes("advisory"));
  assert.equal(advisoryViolations.length, 1);
  assert.equal(advisoryViolations[0]!.focusNode, "sysml2:Req1");

  const strictViolations = reasoner.validateShacl(getDefaultEngineeringShaclShapes("strict"));
  assert.ok(strictViolations.some((v) => v.focusNode === "modelica:Pin1" && v.resultPath === RELATIONS.has_unit));
});

test("Hypergraph bridge detects cross-language BFO Continuant vs Occurrent contradiction", () => {
  const bridgeAxioms = projectHypergraphThreadsToAxioms([
    {
      threadId: 101,
      relation: "aligned",
      elements: [
        { langId: "sysml2", qualifiedName: "Actuate", isClassOrDef: true },
        { langId: "modelica", qualifiedName: "Actuate", isClassOrDef: true },
      ],
    },
  ]);

  const reasoner = new TableauReasoner();
  reasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    { type: "ClassDeclaration", iri: "sysml2:Actuate", sourceLang: "sysml2" },
    { type: "SubClassOf", subClassIri: "sysml2:Actuate", superClassIri: BFO.Process, sourceLang: "sysml2" },
    { type: "ClassDeclaration", iri: "modelica:Actuate", sourceLang: "modelica" },
    { type: "SubClassOf", subClassIri: "modelica:Actuate", superClassIri: IOF.Component, sourceLang: "modelica" },
    ...bridgeAxioms,
  ]);
  reasoner.classify();
  const res = reasoner.checkConsistency();
  assert.equal(res.isConsistent, false, "Aligned Process and Component must trigger BFO disjointness conflict");
});
