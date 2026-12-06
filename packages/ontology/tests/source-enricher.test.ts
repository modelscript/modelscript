// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  BFO,
  discoverCrossLanguageThreads,
  enrichSymbolIndexFromSource,
  extractLightweightSymbolIndexFromSource,
  RELATIONS,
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
    byName: new Map(entries.map((e) => [e.name, [e.id]])),
    childrenOf: new Map([[null, entries.map((e) => e.id)]]),
  };
}

test("enrichSymbolIndexFromSource extracts Modelica connectors, units, and connect() edges", () => {
  const moSource = `
    model Drive
      parameter Real R(unit="Ohm") = 2.5;
      Modelica.Electrical.Analog.Interfaces.Pin pElec;
      Modelica.Thermal.HeatTransfer.Interfaces.HeatPort_a pTherm;
    equation
      connect(pElec, pTherm);
    end Drive;
  `;
  const idx = makeIndex([
    makeEntry({ id: 1, name: "Drive", kind: "Class", ruleName: "class_definition", metadata: { classKind: "model" } }),
    makeEntry({ id: 2, name: "R", kind: "Parameter", ruleName: "parameter_decl", parentId: 1 }),
    makeEntry({ id: 3, name: "pElec", kind: "Component", ruleName: "component_clause", parentId: 1 }),
    makeEntry({ id: 4, name: "pTherm", kind: "Component", ruleName: "component_clause", parentId: 1 }),
  ]);

  const enriched = enrichSymbolIndexFromSource(idx, moSource, "modelica");
  const rEntry = enriched.symbols.get(2)!;
  const pElec = enriched.symbols.get(3)!;
  assert.equal(rEntry.metadata["unit"], "Ohm");
  assert.equal(pElec.metadata["physicalDomain"], "electrical");
  assert.deepEqual(pElec.metadata["connectedTo"], ["Drive.pTherm"]);

  const report = runPolyglotOntologyAudit({
    sources: [{ langId: "modelica", symbolIndex: idx, sourceText: moSource }],
  });
  assert.equal(
    report.isConsistent,
    false,
    "Connecting Pin to HeatPort in raw Modelica must trigger SWRL + BFO conflict",
  );
  SemanticAxiomProjector.clearAdapters();
});

test("enrichSymbolIndexFromSource extracts SysML v2 satisfy, verify, timeslice/snapshot, and [unit]", () => {
  const sysmlSource = `
    package System {
      requirement reqMaxCurrent;
      part motor {
        attribute currentLimit : Real [A];
      }
      action driveOp {
        timeslice warmUp;
        snapshot t0;
      }
      satisfy reqMaxCurrent by motor;
    }
  `;
  const idx = makeIndex([
    makeEntry({
      id: 1,
      name: "reqMaxCurrent",
      kind: "Requirement",
      ruleName: "requirement_usage",
      metadata: { defKind: "requirement" },
    }),
    makeEntry({ id: 2, name: "motor", kind: "Part", ruleName: "part_usage", metadata: { defKind: "part" } }),
    makeEntry({ id: 3, name: "currentLimit", kind: "Attribute", ruleName: "attribute_usage", parentId: 2 }),
  ]);

  const enriched = enrichSymbolIndexFromSource(idx, sysmlSource, "sysml2");
  assert.equal(enriched.symbols.get(3)!.metadata["unit"], "A");
  assert.deepEqual(enriched.symbols.get(2)!.metadata["satisfies"], ["reqMaxCurrent"]);
  assert.ok(
    Array.from(enriched.symbols.values()).some(
      (e) => e.name === "warmUp" && e.metadata["occurrenceKind"] === "timeslice",
    ),
  );

  const axioms = SemanticAxiomProjector.projectSymbolIndex(enriched, { sourceLang: "sysml2" });
  assert.ok(axioms.some((a) => a.type === "ObjectPropertyAssertion" && a.propertyIri === RELATIONS.satisfies));
  assert.ok(axioms.some((a) => a.type === "ClassAssertion" && a.classIri === BFO.TemporalRegion));
});

test("extractLightweightSymbolIndexFromSource and discoverCrossLanguageThreads support SPICE/URDF/IFC/STEP/SBML", () => {
  const spiceIdx = extractLightweightSymbolIndexFromSource(
    "// @twin sysml2:PumpAction\n.subckt MotorDriver in out\nR1 in out 10\n",
    "spice",
  );
  assert.ok(Array.from(spiceIdx.symbols.values()).some((s) => s.name === "MotorDriver"));

  const urdfIdx = extractLightweightSymbolIndexFromSource(
    `<robot name="Bot"><link name="base_link"/><joint name="j1" type="prismatic"/></robot>`,
    "urdf",
  );
  assert.ok(
    Array.from(urdfIdx.symbols.values()).some((s) => s.name === "j1" && s.metadata["jointType"] === "prismatic"),
  );

  const ifcIdx = extractLightweightSymbolIndexFromSource(`#1=IFCWALL('guid',$,'ExteriorWall',$,$,$,$,$);`, "ifc");
  assert.ok(Array.from(ifcIdx.symbols.values()).some((s) => s.name === "ExteriorWall" && s.kind === "IFCWALL"));

  const sysmlIdx = makeIndex([
    makeEntry({
      id: 1,
      name: "MotorDriver",
      kind: "Action",
      ruleName: "action_definition",
      metadata: { defKind: "action" },
    }),
  ]);
  const threads = discoverCrossLanguageThreads([
    { langId: "spice", symbolIndex: spiceIdx, sourceText: "// @twin sysml2:PumpAction" },
    { langId: "sysml2", symbolIndex: sysmlIdx },
  ]);
  assert.ok(threads.some((t) => t.elements.some((e) => e.qualifiedName === "MotorDriver")));
});
