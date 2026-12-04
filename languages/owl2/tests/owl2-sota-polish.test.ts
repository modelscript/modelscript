// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createWasmParser } from "../src-gen/bindings.js";
import {
  formatOwl2Document,
  getOwl2CodeActions,
  getOwl2FoldingRanges,
  getOwl2InlayHints,
  getOwl2References,
  getOwl2RenameEdits,
  lowerCstToAxioms,
  Owl2DiagramBackend,
  Owl2TableauReasoner,
  reasonOwl2Ontology,
  type Owl2TextEdit,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(__dirname, "../dist/parser.wasm");

function applyTextEdits(text: string, edits: Owl2TextEdit[]): string {
  const lines = text.split("\n");
  const toOffset = (pos: { line: number; character: number }) =>
    lines.slice(0, pos.line).reduce((acc, l) => acc + l.length + 1, 0) + pos.character;
  let out = text;
  const sorted = [...edits].sort((a, b) => toOffset(b.range.start) - toOffset(a.range.start));
  for (const e of sorted) {
    out = out.slice(0, toOffset(e.range.start)) + e.newText + out.slice(toOffset(e.range.end));
  }
  return out;
}

describe("OWL 2 LSP Providers (Format, CodeActions, References, Rename, Folding)", () => {
  it("formats Functional-Style Syntax cleanly and idempotently, leaving .ttl/.owx/.rdf unchanged", () => {
    const messy = `Prefix(:=<http://example.org/ont#>) Prefix(owl:=<http://www.w3.org/2002/07/owl#>)
Ontology(<http://example.org/ont>
Declaration(Class(:Vehicle))
SubClassOf(:Car :Vehicle)
EquivalentClasses(:SportsCar ObjectIntersectionOf(:Car ObjectSomeValuesFrom(:hasEngine :TurboEngine) ObjectSomeValuesFrom(:hasBodyStyle :CoupeBodyStyle)))
)`;
    const formatted = formatOwl2Document(messy, "file:///test.ofn");
    assert.ok(
      formatted.includes(
        "Prefix(:=<http://example.org/ont#>)\nPrefix(owl:=<http://www.w3.org/2002/07/owl#>)\n\nOntology(<http://example.org/ont>\n",
      ),
    );
    assert.ok(formatted.includes("  Declaration(Class(:Vehicle))\n"));
    assert.ok(formatted.includes("  SubClassOf(:Car :Vehicle)\n"));
    // Long EquivalentClasses wraps across multiple lines
    assert.ok(formatted.includes("  EquivalentClasses(\n"));
    // Idempotent
    assert.strictEqual(formatOwl2Document(formatted, "file:///test.ofn"), formatted);

    const ttl = `@prefix : <http://example.org/#> .\n:Car a owl:Class .\n`;
    assert.strictEqual(formatOwl2Document(ttl, "file:///test.ttl"), ttl);
    assert.strictEqual(formatOwl2Document(ttl), ttl);

    const owx = `<?xml version="1.0"?><Ontology><Declaration><Class IRI="#Car"/></Declaration></Ontology>`;
    assert.strictEqual(formatOwl2Document(owx, "file:///test.owx"), owx);
    assert.strictEqual(formatOwl2Document(owx, "file:///test.rdf"), owx);
  });

  it("provides 1-click O2001 quick-fix code actions inserting Declaration(...) inside Ontology(...)", () => {
    const doc = [
      "Prefix(:=<http://example.org/ont#>)",
      "Ontology(<http://example.org/ont>",
      "  SubClassOf(:ElectricCar :Vehicle)",
      "  ObjectPropertyAssertion(:hasBattery :myEV :pack1)",
      ")",
    ].join("\n");

    const uri = "file:///ev.ofn";
    const actions = getOwl2CodeActions(
      doc,
      [
        {
          code: "O2001",
          message: "Entity ':ElectricCar' is used as a Class without an explicit Declaration axiom.",
        },
        {
          code: 2001,
          message: "Entity ':hasBattery' is used as a ObjectProperty without an explicit Declaration axiom.",
        },
        {
          code: "O2001",
          message: "Entity ':myEV' is used as a NamedIndividual without an explicit Declaration axiom.",
        },
        {
          code: "O3001",
          message: "Illegal punning",
        },
      ],
      uri,
    );

    assert.strictEqual(actions.length, 3);
    assert.strictEqual(actions[0]!.kind, "quickfix");
    assert.ok(actions[0]!.edit.changes[uri]![0]!.newText.includes("Declaration(Class(:ElectricCar))"));
    assert.ok(actions[1]!.edit.changes[uri]![0]!.newText.includes("Declaration(ObjectProperty(:hasBattery))"));
    assert.ok(actions[2]!.edit.changes[uri]![0]!.newText.includes("Declaration(NamedIndividual(:myEV))"));

    const updated = applyTextEdits(doc, actions[0]!.edit.changes[uri]!);
    assert.ok(updated.includes("Ontology(<http://example.org/ont>\n  Declaration(Class(:ElectricCar))\n  SubClassOf("));
  });

  it("finds references and computes rename edits across prefixed and full IRIs", () => {
    const doc = [
      "Prefix(:=<http://example.org/ont#>)",
      "Ontology(<http://example.org/ont>",
      "  # Comment mentioning :Car should be ignored",
      "  Declaration(Class(:Car))",
      "  SubClassOf(:Car :Vehicle)",
      "  ClassAssertion(<http://example.org/ont#Car> :myCar)",
      ")",
    ].join("\n");

    const uri = "file:///cars.ofn";
    const offset = doc.indexOf("Declaration(Class(:Car))") + "Declaration(Class(".length + 1;
    const refs = getOwl2References(doc, offset, uri);
    assert.strictEqual(refs.length, 3);
    assert.ok(refs.every((r) => r.uri === uri));

    const renameEdit = getOwl2RenameEdits(doc, offset, "Automobile", uri);
    assert.ok(renameEdit !== null);
    const edits = renameEdit!.changes[uri]!;
    assert.strictEqual(edits.length, 3);

    const renamed = applyTextEdits(doc, edits);
    assert.ok(renamed.includes("Declaration(Class(:Automobile))"));
    assert.ok(renamed.includes("SubClassOf(:Automobile :Vehicle)"));
    assert.ok(renamed.includes("ClassAssertion(<http://example.org/ont#Automobile> :myCar)"));
    // Comment untouched
    assert.ok(renamed.includes("# Comment mentioning :Car should be ignored"));
  });

  it("computes folding ranges for Prefix blocks, Ontology(...), multi-line axioms, and comments", () => {
    const doc = [
      "Prefix(:=<http://example.org/ont#>)",
      "Prefix(owl:=<http://www.w3.org/2002/07/owl#>)",
      "Prefix(xsd:=<http://www.w3.org/2001/XMLSchema#>)",
      "",
      "# Header comment line 1",
      "# Header comment line 2",
      "Ontology(<http://example.org/ont>",
      "  Declaration(Class(:A))",
      "  EquivalentClasses(",
      "    :A",
      "    ObjectIntersectionOf(:B :C)",
      "  )",
      ")",
    ].join("\n");

    const folds = getOwl2FoldingRanges(doc);
    assert.ok(folds.some((f) => f.startLine === 0 && f.endLine === 2 && f.kind === "imports"));
    assert.ok(folds.some((f) => f.startLine === 4 && f.endLine === 5 && f.kind === "comment"));
    assert.ok(folds.some((f) => f.startLine === 6 && f.endLine === 12 && f.kind === "region"));
    assert.ok(folds.some((f) => f.startLine === 8 && f.endLine === 11 && f.kind === "region"));
  });
});

describe("OWL 2 Diagram Backend drillDown", () => {
  it("returns targetUri, targetClassName, breadcrumbs, and focused neighborhood diagram data", () => {
    const axioms = [
      { type: "ClassDeclaration", iri: ":Vehicle" },
      { type: "ClassDeclaration", iri: ":Car" },
      { type: "ClassDeclaration", iri: ":Boat" },
      { type: "SubClassOf", subClassIri: ":Car", superClassIri: ":Vehicle" },
      { type: "SubClassOf", subClassIri: ":Boat", superClassIri: ":Vehicle" },
    ];
    const backend = new Owl2DiagramBackend({
      getDocumentText: () => "",
      getAxioms: () => axioms,
    });

    const result = backend.drillDown({
      uri: "file:///vehicles.ofn",
      componentName: ":Car",
      nodeId: "node_car",
    });

    assert.ok(result !== null);
    assert.strictEqual(result!.targetUri, "file:///vehicles.ofn");
    assert.strictEqual(result!.targetClassName, ":Car");
    assert.strictEqual(result!.breadcrumbs.length, 2);
    assert.strictEqual(result!.breadcrumbs[1]!.label, "Car");
    assert.ok(result!.data !== null);
    assert.ok(result!.data!.nodes.some((n) => n.id === ":Car"));
    assert.ok(result!.data!.nodes.some((n) => n.id === ":Vehicle"));
    assert.ok(!result!.data!.nodes.some((n) => n.id === ":Boat"));
  });
});

describe("OWL 2 Reasoner Enhancements (HasKey, DataComplementOf, String Facets, Configurable Bounds)", () => {
  it("lowers HasKey and DataComplementOf from native WASM CST", async () => {
    const tablesPath = wasmPath.replace(/\.wasm$/, ".tables.bin");
    const artifactPath = fs.existsSync(tablesPath) ? tablesPath : wasmPath;
    assert.ok(fs.existsSync(artifactPath), "parser.tables.bin or parser.wasm should exist");
    const { parser } = await createWasmParser(artifactPath);
    const source = `
      Prefix(:=<http://example.org/ont#>)
      Prefix(xsd:=<http://www.w3.org/2001/XMLSchema#>)
      Ontology(<http://example.org/ont>
        Declaration(Class(:Person))
        Declaration(DataProperty(:hasSSN))
        Declaration(DataProperty(:hasCode))
        HasKey(:Person () (:hasSSN))
        DataPropertyRange(:hasCode DataComplementOf(DatatypeRestriction(xsd:string xsd:maxLength "2"^^xsd:integer)))
      )
    `;
    const tree = parser.parse(source);
    assert.ok(tree !== null);
    const axioms = lowerCstToAxioms(tree!.rootNode as never, source) as Array<Record<string, unknown>>;
    const hasKey = axioms.find((a) => a["type"] === "HasKey");
    assert.ok(hasKey, "HasKey axiom should be lowered from CST");
    assert.strictEqual(hasKey!["classIri"], ":Person");
    assert.deepStrictEqual(hasKey!["dataPropertyIris"], [":hasSSN"]);

    const rangeAx = axioms.find((a) => a["type"] === "DataPropertyRange" && a["propertyIri"] === ":hasCode");
    assert.ok(rangeAx, "DataPropertyRange with DataComplementOf should be lowered");
    assert.strictEqual(rangeAx!["negated"], true);
    assert.ok(Array.isArray(rangeAx!["facets"]) && (rangeAx!["facets"] as unknown[]).length === 1);
  });

  it("enforces HasKey identity merging and clashes on DifferentIndividuals", () => {
    const consistentOnt = `
      Prefix(:=<http://example.org/ont#>)
      Ontology(<http://example.org/ont>
        Declaration(Class(:Person))
        Declaration(DataProperty(:hasSSN))
        HasKey(:Person () (:hasSSN))
        ClassAssertion(:Person :alice)
        ClassAssertion(:Person :aliceAlias)
        DataPropertyAssertion(:hasSSN :alice "123-45-6789")
        DataPropertyAssertion(:hasSSN :aliceAlias "123-45-6789")
      )
    `;
    const res1 = reasonOwl2Ontology(consistentOnt);
    assert.strictEqual(res1.consistent, true);
    assert.ok(res1.sameIndividuals.get(":alice")?.has(":aliceAlias"));

    const inconsistentOnt = `
      Prefix(:=<http://example.org/ont#>)
      Ontology(<http://example.org/ont>
        Declaration(Class(:Person))
        Declaration(DataProperty(:hasSSN))
        HasKey(:Person () (:hasSSN))
        ClassAssertion(:Person :alice)
        ClassAssertion(:Person :bob)
        DifferentIndividuals(:alice :bob)
        DataPropertyAssertion(:hasSSN :alice "123-45-6789")
        DataPropertyAssertion(:hasSSN :bob "123-45-6789")
      )
    `;
    const res2 = reasonOwl2Ontology(inconsistentOnt);
    assert.strictEqual(res2.consistent, false);
    assert.ok(res2.clashes.some((c) => c.includes("HasKey")));
  });

  it("validates string facets (minLength, maxLength, length, pattern) and DataComplementOf", () => {
    const validPatternOnt = `
      Prefix(:=<http://example.org/ont#>)
      Prefix(xsd:=<http://www.w3.org/2001/XMLSchema#>)
      Ontology(<http://example.org/ont>
        Declaration(Class(:Part))
        Declaration(DataProperty(:sku))
        DataPropertyRange(:sku DatatypeRestriction(xsd:string xsd:minLength "4"^^xsd:integer xsd:maxLength "8"^^xsd:integer xsd:pattern "[A-Z]{2}-[0-9]{3}"))
        ClassAssertion(:Part :p1)
        DataPropertyAssertion(:sku :p1 "AB-123")
      )
    `;
    assert.strictEqual(reasonOwl2Ontology(validPatternOnt).consistent, true);

    const badPatternOnt = `
      Prefix(:=<http://example.org/ont#>)
      Prefix(xsd:=<http://www.w3.org/2001/XMLSchema#>)
      Ontology(<http://example.org/ont>
        Declaration(Class(:Part))
        Declaration(DataProperty(:sku))
        DataPropertyRange(:sku DatatypeRestriction(xsd:string xsd:pattern "[A-Z]{2}-[0-9]{3}"))
        ClassAssertion(:Part :p1)
        DataPropertyAssertion(:sku :p1 "invalid-sku")
      )
    `;
    assert.strictEqual(reasonOwl2Ontology(badPatternOnt).consistent, false);

    const badLengthOnt = `
      Prefix(:=<http://example.org/ont#>)
      Prefix(xsd:=<http://www.w3.org/2001/XMLSchema#>)
      Ontology(<http://example.org/ont>
        Declaration(Class(:User))
        Declaration(DataProperty(:pin))
        DataPropertyRange(:pin DatatypeRestriction(xsd:string xsd:length "4"^^xsd:integer))
        ClassAssertion(:User :u1)
        DataPropertyAssertion(:pin :u1 "12345")
      )
    `;
    assert.strictEqual(reasonOwl2Ontology(badLengthOnt).consistent, false);

    const unsatRangeOnt = `
      Prefix(:=<http://example.org/ont#>)
      Prefix(xsd:=<http://www.w3.org/2001/XMLSchema#>)
      Ontology(<http://example.org/ont>
        Declaration(Class(:Impossible))
        Declaration(DataProperty(:code))
        SubClassOf(:Impossible DataSomeValuesFrom(:code DatatypeRestriction(xsd:string xsd:minLength "10"^^xsd:integer xsd:maxLength "5"^^xsd:integer)))
      )
    `;
    const rUnsat = new Owl2TableauReasoner(unsatRangeOnt);
    assert.strictEqual(rUnsat.isClassSatisfiable(":Impossible"), false);

    const compOntViolated = `
      Prefix(:=<http://example.org/ont#>)
      Prefix(xsd:=<http://www.w3.org/2001/XMLSchema#>)
      Ontology(<http://example.org/ont>
        Declaration(DataProperty(:temp))
        DataPropertyRange(:temp DataComplementOf(DatatypeRestriction(xsd:integer xsd:minInclusive "0"^^xsd:integer xsd:maxInclusive "10"^^xsd:integer)))
        DataPropertyAssertion(:temp :sensor1 "5")
      )
    `;
    assert.strictEqual(reasonOwl2Ontology(compOntViolated).consistent, false);

    const compOntValid = `
      Prefix(:=<http://example.org/ont#>)
      Prefix(xsd:=<http://www.w3.org/2001/XMLSchema#>)
      Ontology(<http://example.org/ont>
        Declaration(DataProperty(:temp))
        DataPropertyRange(:temp DataComplementOf(DatatypeRestriction(xsd:integer xsd:minInclusive "0"^^xsd:integer xsd:maxInclusive "10"^^xsd:integer)))
        DataPropertyAssertion(:temp :sensor1 "25")
      )
    `;
    assert.strictEqual(reasonOwl2Ontology(compOntValid).consistent, true);
  });

  it("supports configurable maxIterations and maxWitnesses options", () => {
    const chainOnt = `
      Prefix(:=<http://example.org/ont#>)
      Ontology(<http://example.org/ont>
        SubClassOf(:A :B)
        SubClassOf(:B :C)
        SubClassOf(:C :D)
        SubClassOf(:D :E)
        ClassAssertion(:A :x)
      )
    `;
    const tight = reasonOwl2Ontology(chainOnt, { maxIterations: 1, maxWitnesses: 4 });
    assert.strictEqual(tight.truncated, true);

    const generous = reasonOwl2Ontology(chainOnt, { maxIterations: 500, maxWitnesses: 512 });
    assert.strictEqual(generous.consistent, true);
    assert.ok(!generous.truncated);
    assert.ok(generous.inferredTypes.get(":x")?.has(":E"));
  });

  it("computes semantic inlay hints on Declaration(Class(...)) with superclasses, disjoints, axiom counts, and range filtering", () => {
    const doc = [
      "Prefix(:=<http://example.org/ont#>)",
      "Ontology(<http://example.org/ont>",
      "  Declaration(Class(:Vehicle))",
      "  Declaration(Class(:Car))",
      "  Declaration(Class(<http://example.org/ont#SportsCar>))",
      "  Declaration(Class(:Truck))",
      "  Declaration(Class(:HybridImpossible))",
      "  SubClassOf(:Car :Vehicle)",
      "  SubClassOf(:SportsCar :Car)",
      "  DisjointClasses(:Car :Truck)",
      "  SubClassOf(:HybridImpossible :Car)",
      "  SubClassOf(:HybridImpossible :Truck)",
      ")",
    ].join("\n");

    const allHints = getOwl2InlayHints(doc);
    assert.strictEqual(allHints.length, 5);

    const vehicleHint = allHints.find((h) => h.position.line === 2)!;
    assert.ok(vehicleHint);
    assert.strictEqual(vehicleHint.kind, 1);
    assert.strictEqual(vehicleHint.paddingLeft, true);
    assert.ok(vehicleHint.label.includes("1 axiom"), `Expected '1 axiom' in '${vehicleHint.label}'`);

    const carHint = allHints.find((h) => h.position.line === 3)!;
    assert.ok(carHint.label.includes(":Vehicle"), `Expected ':Vehicle' in '${carHint.label}'`);
    assert.ok(carHint.label.includes("disjoint: :Truck"), `Expected 'disjoint: :Truck' in '${carHint.label}'`);
    assert.ok(carHint.label.includes("4 axioms"), `Expected '4 axioms' in '${carHint.label}'`);

    const sportsCarHint = allHints.find((h) => h.position.line === 4)!;
    assert.ok(sportsCarHint.label.includes(":Car"), `Expected ':Car' in '${sportsCarHint.label}'`);
    assert.ok(sportsCarHint.label.includes(":Vehicle"), `Expected ':Vehicle' in '${sportsCarHint.label}'`);
    assert.ok(
      sportsCarHint.label.includes("disjoint: :Truck"),
      `Expected inherited disjoint ':Truck' in '${sportsCarHint.label}'`,
    );
    assert.ok(sportsCarHint.label.includes("1 axiom"), `Expected '1 axiom' in '${sportsCarHint.label}'`);

    const impossibleHint = allHints.find((h) => h.position.line === 6)!;
    assert.ok(impossibleHint.label.includes("unsatisfiable"), `Expected 'unsatisfiable' in '${impossibleHint.label}'`);

    // Range filter returns only declarations within requested lines
    const ranged = getOwl2InlayHints(doc, { start: { line: 3 }, end: { line: 4 } });
    assert.strictEqual(ranged.length, 2);
    assert.ok(ranged.every((h) => h.position.line === 3 || h.position.line === 4));

    // Non-FSS returns empty
    assert.deepStrictEqual(getOwl2InlayHints("@prefix : <http://example.org/#> .\n:Car a owl:Class ."), []);
  });
});
