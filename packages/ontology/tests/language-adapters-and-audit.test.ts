// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  BFO,
  BUILT_IN_SEMANTIC_ADAPTERS,
  IOF,
  PHYSICAL_DOMAINS,
  registerBuiltInSemanticAdapters,
  registerLanguageOntology,
  runPolyglotOntologyAudit,
  SemanticAxiomProjector,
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
    byName: new Map(),
    childrenOf: new Map(),
  };
}

test("built-in semantic adapters cover all 8 priority languages accurately", () => {
  SemanticAxiomProjector.clearAdapters();
  registerBuiltInSemanticAdapters();
  assert.equal(BUILT_IN_SEMANTIC_ADAPTERS.length, 8);

  const modelicaAx = SemanticAxiomProjector.projectSymbolIndex(
    makeIndex([
      makeEntry({
        id: 1,
        name: "p",
        kind: "Connector",
        ruleName: "connector_def",
        metadata: { classKind: "connector", typeName: "Pin" },
      }),
    ]),
    { sourceLang: "modelica" },
  );
  assert.ok(modelicaAx.some((a) => a.type === "SubClassOf" && a.superClassIri === PHYSICAL_DOMAINS.ElectricalPort));

  const sysmlAx = SemanticAxiomProjector.projectSymbolIndex(
    makeIndex([makeEntry({ id: 1, name: "slice1", kind: "Timeslice", ruleName: "timeslice_usage" })]),
    { sourceLang: "sysml2" },
  );
  assert.ok(sysmlAx.some((a) => a.type === "ClassAssertion" && a.classIri === BFO.TemporalRegion));

  const spiceAx = SemanticAxiomProjector.projectSymbolIndex(
    makeIndex([makeEntry({ id: 1, name: "n1", kind: "Node", ruleName: "spice_node" })]),
    { sourceLang: "spice" },
  );
  assert.ok(spiceAx.some((a) => a.type === "ClassAssertion" && a.classIri === PHYSICAL_DOMAINS.ElectricalPort));

  const urdfAx = SemanticAxiomProjector.projectSymbolIndex(
    makeIndex([
      makeEntry({
        id: 1,
        name: "arm_joint",
        kind: "Joint",
        ruleName: "urdf_joint",
        metadata: { jointType: "prismatic" },
      }),
    ]),
    { sourceLang: "urdf" },
  );
  assert.ok(
    urdfAx.some((a) => a.type === "ClassAssertion" && a.classIri === PHYSICAL_DOMAINS.MechanicalTranslationalPort),
  );

  const stepAx = SemanticAxiomProjector.projectSymbolIndex(
    makeIndex([makeEntry({ id: 1, name: "GearboxAsm", kind: "Assembly", ruleName: "assembly_def" })]),
    { sourceLang: "step" },
  );
  assert.ok(stepAx.some((a) => a.type === "SubClassOf" && a.superClassIri === IOF.Assembly));

  const sbmlAx = SemanticAxiomProjector.projectSymbolIndex(
    makeIndex([makeEntry({ id: 1, name: "ATP", kind: "Species", ruleName: "species_def" })]),
    { sourceLang: "sbml" },
  );
  assert.ok(sbmlAx.some((a) => a.type === "ClassAssertion" && a.classIri === BFO.MaterialEntity));

  const pscadAx = SemanticAxiomProjector.projectSymbolIndex(
    makeIndex([makeEntry({ id: 1, name: "Bus1", kind: "Bus", ruleName: "bus_node" })]),
    { sourceLang: "pscad" },
  );
  assert.ok(pscadAx.some((a) => a.type === "ClassAssertion" && a.classIri === PHYSICAL_DOMAINS.ElectricalPort));

  const ifcAx = SemanticAxiomProjector.projectSymbolIndex(
    makeIndex([makeEntry({ id: 1, name: "Level1", kind: "IfcBuildingStorey", ruleName: "ifc_entity" })]),
    { sourceLang: "ifc" },
  );
  assert.ok(ifcAx.some((a) => a.type === "ClassAssertion" && a.classIri === BFO.Site));

  SemanticAxiomProjector.clearAdapters();
});

test("runPolyglotOntologyAudit detects cross-language conflicts and SHACL completeness issues", () => {
  const sysmlIdx = makeIndex([
    makeEntry({
      id: 1,
      name: "Actuate",
      kind: "Action",
      ruleName: "action_definition",
      metadata: { defKind: "action" },
    }),
    makeEntry({
      id: 2,
      name: "ReqMaxPower",
      kind: "Requirement",
      ruleName: "requirement_usage",
      metadata: { defKind: "requirement" },
    }),
  ]);
  const modelicaIdx = makeIndex([
    makeEntry({
      id: 10,
      name: "Actuate",
      kind: "Class",
      ruleName: "class_definition",
      metadata: { classKind: "model" },
    }),
  ]);

  const report = runPolyglotOntologyAudit({
    sources: [
      { langId: "sysml2", uri: "file:///sys.sysml", symbolIndex: sysmlIdx },
      { langId: "modelica", uri: "file:///sys.mo", symbolIndex: modelicaIdx },
    ],
    threads: [
      {
        threadId: 7,
        relation: "aligned",
        elements: [
          { langId: "sysml2", qualifiedName: "Actuate", isClassOrDef: true },
          { langId: "modelica", qualifiedName: "Actuate", isClassOrDef: true },
        ],
      },
    ],
    shaclProfile: "advisory",
  });

  assert.equal(report.isConsistent, false);
  assert.ok(report.minimalConflictCore.length > 0);
  assert.equal(report.shaclViolations.length, 1);
  assert.equal(report.shaclViolations[0]!.focusNode, "sysml2:ReqMaxPower");
  SemanticAxiomProjector.clearAdapters();
});

test("registerLanguageOntology projects qualities, continuants, ports, and explicit individuals from DSL mapping", () => {
  SemanticAxiomProjector.clearAdapters();
  const registered = registerLanguageOntology({
    name: "wireviz-test",
    ontology: {
      classes: { Connector: IOF.Component },
      ports: { Cavity: { portClass: IOF.Pin, physicalDomain: PHYSICAL_DOMAINS.ElectricalPort } },
      qualities: ["DbcAttribute"],
      continuants: ["DbcSignal"],
      individuals: ["Cavity", "Connector"],
    },
  });
  assert.ok(registered);

  const axioms = SemanticAxiomProjector.projectSymbolIndex(
    makeIndex([
      makeEntry({ id: 1, name: "J1", kind: "Connector", ruleName: "connector_def" }),
      makeEntry({ id: 2, name: "Pin3", kind: "Cavity", ruleName: "cavity_pin" }),
      makeEntry({ id: 3, name: "BMS_CellTemp", kind: "DbcSignal", ruleName: "dbc_signal" }),
      makeEntry({ id: 4, name: "Baudrate", kind: "DbcAttribute", ruleName: "dbc_attr" }),
    ]),
    { sourceLang: "wireviz-test" },
  );

  assert.ok(axioms.some((a) => a.type === "ClassAssertion" && a.classIri === IOF.Component));
  assert.ok(axioms.some((a) => a.type === "ClassAssertion" && a.classIri === PHYSICAL_DOMAINS.ElectricalPort));
  assert.ok(axioms.some((a) => a.type === "ClassAssertion" && a.classIri === BFO.GenericallyDependentContinuant));
  assert.ok(axioms.some((a) => a.type === "ClassAssertion" && a.classIri === BFO.Quality));
  SemanticAxiomProjector.clearAdapters();
});
