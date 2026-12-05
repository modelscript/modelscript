// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  computeRcc8Relation,
  getBfoIofCoreAxioms,
  OntologyBuilder,
  SemanticAxiomProjector,
  TableauReasoner,
  WasmOntologyStore,
  type OntologySymbolEntry,
  type OntologySymbolIndex,
} from "../src/index.js";

test("WasmOntologyStore and OntologyBuilder add axioms and compute deltas", () => {
  const store = new WasmOntologyStore();
  store.registerSourceLanguage("modelica");
  const reasoner = new TableauReasoner();
  const builder = new OntologyBuilder(reasoner, store);
  assert.ok(builder);

  const delta = store.addAxioms("modelica", [
    { type: "ClassDeclaration", iri: "mo:Resistor", sourceLang: "modelica" },
    { type: "SubClassOf", subClassIri: "mo:Resistor", superClassIri: "mo:Component", sourceLang: "modelica" },
  ]);
  assert.equal(delta.assertions.length, 2);
  assert.equal(delta.retractions.length, 0);
  assert.equal(store.size, 2);
  assert.equal(store.getSuperClasses("mo:Resistor").length, 1);
});

test("SemanticAxiomProjector and BFO/IOF core axioms project SymbolIndex entries", () => {
  const bfoAxioms = getBfoIofCoreAxioms();
  assert.ok(bfoAxioms.length > 0);

  const entry: OntologySymbolEntry = {
    id: 1,
    kind: "Class",
    name: "Resistor",
    ruleName: "class_definition",
    namePath: "name",
    startOffset: 0,
    endOffset: 10,
    parentId: null,
    exports: [],
    inherits: [],
    metadata: { classKind: "model" },
    fieldName: null,
  };
  const idx: OntologySymbolIndex = {
    symbols: new Map([[1, entry]]),
    byName: new Map([["Resistor", [1]]]),
    childrenOf: new Map([[null, [1]]]),
  };
  const projected = SemanticAxiomProjector.projectSymbolIndex(idx, { sourceLang: "modelica" });
  assert.ok(Array.isArray(projected));
});

test("computeRcc8Relation classifies disconnected vs overlapping 3D bounding boxes", () => {
  const relDisjoint = computeRcc8Relation(
    { id: "a", min: [0, 0, 0], max: [1, 1, 1] },
    { id: "b", min: [5, 5, 5], max: [6, 6, 6] },
  );
  assert.equal(relDisjoint, "rcc:DC");

  const relOverlap = computeRcc8Relation(
    { id: "c", min: [0, 0, 0], max: [2, 2, 2] },
    { id: "d", min: [1, 1, 1], max: [3, 3, 3] },
  );
  assert.equal(relOverlap, "rcc:PO");
});
