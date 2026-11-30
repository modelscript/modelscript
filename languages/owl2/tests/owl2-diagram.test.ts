// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildOWL2DiagramData, getShortLabel } from "../src/diagram/data.js";
import {
  computeOWL2ConnectionDelete,
  computeOWL2ConnectionInsert,
  computeOWL2ElementDelete,
  computeOWL2ElementInsert,
  computeOWL2NameEdit,
} from "../src/diagram/edits.js";

describe("OWL2 Diagram Data Generator", () => {
  it("computes short labels from IRIs correctly", () => {
    assert.strictEqual(getShortLabel("http://example.org/ontology#Person"), "Person");
    assert.strictEqual(getShortLabel("http://example.org/ontology/Car"), "Car");
    assert.strictEqual(getShortLabel(":Engine"), "Engine");
    assert.strictEqual(getShortLabel("SimpleName"), "SimpleName");
  });

  it("builds AntV X6 DiagramData from varied OWL2 axioms", () => {
    const axioms = [
      { type: "ClassDeclaration", iri: "http://example.org/ont#Vehicle" },
      { type: "ClassDeclaration", iri: "http://example.org/ont#Car" },
      { type: "ClassDeclaration", iri: "http://example.org/ont#Truck" },
      { type: "ObjectPropertyDeclaration", iri: "http://example.org/ont#hasEngine" },
      { type: "DataPropertyDeclaration", iri: "http://example.org/ont#vinNumber" },
      { type: "IndividualDeclaration", iri: "http://example.org/ont#myCar" },
      {
        type: "SubClassOf",
        subClassIri: "http://example.org/ont#Car",
        superClassIri: "http://example.org/ont#Vehicle",
      },
      {
        type: "EquivalentClasses",
        classIris: ["http://example.org/ont#Car", "http://example.org/ont#Automobile"],
      },
      {
        type: "DisjointClasses",
        classIris: ["http://example.org/ont#Car", "http://example.org/ont#Truck"],
      },
      {
        type: "UniversalRestriction",
        propertyIri: "http://example.org/ont#hasEngine",
        targetClassIri: "http://example.org/ont#Vehicle",
      },
    ];

    const layout = {
      elements: {
        "http://example.org/ont#Vehicle": { x: 100, y: 50, width: 140, height: 40 },
      },
    };

    // "All" diagram type
    const dataAll = buildOWL2DiagramData(axioms, layout, "All");
    assert.ok(dataAll.nodes.length >= 4);
    assert.ok(dataAll.edges.length >= 2);

    const vehicleNode = dataAll.nodes.find((n) => n.id === "http://example.org/ont#Vehicle");
    assert.ok(vehicleNode);
    assert.strictEqual(vehicleNode?.x, 100);
    assert.strictEqual(vehicleNode?.y, 50);
    assert.strictEqual(vehicleNode?.attrs?.body?.stroke, "#ca8a04", "Classes should use Graffoo golden yellow border");

    const carNode = dataAll.nodes.find((n) => n.id === "http://example.org/ont#Car");
    assert.ok(carNode);
    assert.ok(carNode?.attrs?.innerBorder, "Defined classes in EquivalentClasses should feature Graffoo double border");
    assert.strictEqual(carNode?.attrs?.body?.stroke, "#eab308");

    // "ClassTaxonomy" diagram type
    const dataTaxonomy = buildOWL2DiagramData(axioms, undefined, "ClassTaxonomy");
    assert.ok(dataTaxonomy.nodes.length > 0);
  });

  it("renders inferred DL subsumptions and domain/range edges across views", () => {
    const axioms = [
      { type: "ClassDeclaration", iri: ":Transport" },
      { type: "ClassDeclaration", iri: ":Vehicle" },
      { type: "ClassDeclaration", iri: ":Sedan" },
      { type: "ClassDeclaration", iri: ":Engine" },
      { type: "ObjectPropertyDeclaration", iri: ":hasPowertrain" },
      { type: "SubClassOf", subClassIri: ":Vehicle", superClassIri: ":Transport" },
      { type: "SubClassOf", subClassIri: ":Sedan", superClassIri: ":Vehicle" },
      { type: "ObjectPropertyDomain", propertyIri: ":hasPowertrain", domainIri: ":Vehicle" },
      { type: "ObjectPropertyRange", propertyIri: ":hasPowertrain", rangeIri: ":Engine" },
    ];

    const data = buildOWL2DiagramData(axioms, undefined, "All", {
      inferredSubClassOf: [
        { subClassIri: ":Vehicle", superClassIri: ":Transport" }, // duplicate of explicit — should be skipped
        { subClassIri: ":Sedan", superClassIri: ":Transport" }, // inferred transitive subsumption
      ],
    });

    assert.strictEqual(data.availableViews?.length, 3);
    const inferredEdge = data.edges.find((e) => (e as any).style?.type === "inferredSubClassOf");
    assert.ok(inferredEdge, "Expected inferred SubClassOf edge for :Sedan -> :Transport");
    assert.strictEqual(inferredEdge?.source.cell, ":Sedan");
    assert.strictEqual(inferredEdge?.target.cell, ":Transport");

    const objPropEdge = data.edges.find(
      (e) => (e as any).style?.type === "objectProperty" && e.source.cell === ":Vehicle" && e.target.cell === ":Engine",
    );
    assert.ok(objPropEdge, "Expected folded direct objectProperty edge :Vehicle -> :Engine in All view");

    const propsView = buildOWL2DiagramData(axioms, undefined, "Properties");
    assert.ok(propsView.edges.every((e) => (e as any).style?.type !== "subClassOf"));
    const domEdge = propsView.edges.find(
      (e) => (e as any).style?.type === "domain" && e.source.cell === ":hasPowertrain" && e.target.cell === ":Vehicle",
    );
    const rngEdge = propsView.edges.find(
      (e) => (e as any).style?.type === "range" && e.source.cell === ":hasPowertrain" && e.target.cell === ":Engine",
    );
    assert.ok(domEdge && rngEdge, "Expected explicit domain and range edges for :hasPowertrain in Properties view");
  });

  it("uses selector-based markup, multi-compartment cards, datatype nodes, upward hierarchy ports, and null coordinateSystem", () => {
    const axioms = [
      { type: "ClassDeclaration", iri: ":CyberPhysicalAsset" },
      { type: "ClassDeclaration", iri: ":IndustrialRobot" },
      { type: "DataPropertyDeclaration", iri: ":payloadCapacityKg" },
      { type: "IndividualDeclaration", iri: ":robot_arm_01" },
      { type: "SubClassOf", subClassIri: ":IndustrialRobot", superClassIri: ":CyberPhysicalAsset" },
      { type: "DataPropertyDomain", propertyIri: ":payloadCapacityKg", domainIri: ":IndustrialRobot" },
      { type: "DataPropertyRange", propertyIri: ":payloadCapacityKg", rangeIri: "xsd:double" },
      { type: "ClassAssertion", classIri: ":IndustrialRobot", individualIri: ":robot_arm_01" },
    ];

    const data = buildOWL2DiagramData(axioms, undefined, "All");
    assert.strictEqual(data.coordinateSystem, null);

    const robotClassNode = data.nodes.find((n) => n.id === ":IndustrialRobot");
    assert.ok(robotClassNode, "Expected :IndustrialRobot node");
    assert.strictEqual(
      robotClassNode?.attrs?.entry_0?.text,
      "payloadCapacityKg : xsd:double",
      "Expected DataProperty folded into class compartment in All view",
    );

    const robotIndNode = data.nodes.find((n) => n.id === ":robot_arm_01");
    assert.ok(robotIndNode, "Expected :robot_arm_01 individual node");
    assert.strictEqual(robotIndNode?.attrs?.subtitle?.text, ": IndustrialRobot");

    const propsData = buildOWL2DiagramData(axioms, undefined, "Properties");
    const datatypeNode = propsData.nodes.find((n) => n.id === "xsd:double");
    assert.ok(datatypeNode, "Expected xsd:double node in Properties view");
    assert.strictEqual(datatypeNode?.data?.type, "datatype");
    assert.strictEqual(datatypeNode?.attrs?.header?.text, "«rdfs:Datatype»");
    assert.strictEqual(datatypeNode?.attrs?.label?.text, "xsd:double");

    const assetNode = data.nodes.find((n) => n.id === ":CyberPhysicalAsset");
    assert.ok(assetNode);
    assert.ok((assetNode?.width ?? 0) >= 176);
    assert.strictEqual(assetNode?.height, 52);
    assert.ok((robotClassNode?.height ?? 0) > 52);
    assert.ok(Array.isArray(assetNode?.markup) && assetNode.markup.every((m: any) => m.tagName !== "g"));
    assert.strictEqual((assetNode?.ports as any)?.groups?.top?.attrs?.circle?.r, 0);

    const subEdge = data.edges.find((e) => (e as any).data?.type === "subClassOf");
    assert.strictEqual(subEdge?.source.port, "top");
    assert.strictEqual(subEdge?.target.port, "bottom");

    const instEdge = data.edges.find((e) => (e as any).data?.type === "classAssertion");
    assert.strictEqual(instEdge?.source.port, "top");
    assert.strictEqual(instEdge?.target.port, "bottom");
  });
});

describe("OWL2 Diagram Edits Synthesizer", () => {
  const sampleDoc = `Prefix(: = <http://example.org/test#>)
Ontology(
  Declaration(Class(:Vehicle))
  Declaration(Class(:Car))
  SubClassOf(:Car :Vehicle)
)`;

  it("computes element insertions for classes, properties, and individuals", () => {
    const editsClass = computeOWL2ElementInsert(sampleDoc, "Class", "Truck");
    assert.strictEqual(editsClass.length, 1);
    assert.ok(editsClass[0]!.newText.includes("Declaration(Class(:Truck))"));

    const editsObjProp = computeOWL2ElementInsert(sampleDoc, "ObjectProperty", ":hasWheel");
    assert.strictEqual(editsObjProp.length, 1);
    assert.ok(editsObjProp[0]!.newText.includes("Declaration(ObjectProperty(:hasWheel))"));

    const editsDataProp = computeOWL2ElementInsert(sampleDoc, "DataProperty", "weight");
    assert.strictEqual(editsDataProp.length, 1);
    assert.ok(editsDataProp[0]!.newText.includes("Declaration(DataProperty(:weight))"));

    const editsInd = computeOWL2ElementInsert(sampleDoc, "NamedIndividual", "chassis01");
    assert.strictEqual(editsInd.length, 1);
    assert.ok(editsInd[0]!.newText.includes("Declaration(NamedIndividual(:chassis01))"));
  });

  it("computes connection insertions for relationships", () => {
    const editSub = computeOWL2ConnectionInsert(sampleDoc, ":Truck", ":Vehicle", "subClassOf");
    assert.strictEqual(editSub.length, 1);
    assert.ok(editSub[0]!.newText.includes("SubClassOf(:Truck :Vehicle)"));

    const editEq = computeOWL2ConnectionInsert(sampleDoc, ":Car", ":Auto", "equivalentTo");
    assert.strictEqual(editEq.length, 1);
    assert.ok(editEq[0]!.newText.includes("EquivalentClasses(:Car :Auto)"));

    const editDisj = computeOWL2ConnectionInsert(sampleDoc, ":Car", ":Bicycle", "disjointWith");
    assert.strictEqual(editDisj.length, 1);
    assert.ok(editDisj[0]!.newText.includes("DisjointClasses(:Car :Bicycle)"));

    const editRel = computeOWL2ConnectionInsert(sampleDoc, ":Car", ":Part", "objectProperty");
    assert.strictEqual(editRel.length, 1);
    assert.ok(editRel[0]!.newText.includes("ObjectSomeValuesFrom"));

    const editDelConn = computeOWL2ConnectionDelete(sampleDoc, ":Car", ":Vehicle");
    assert.ok(editDelConn.length >= 1);
  });

  it("computes deletion edits with multi-line axiom precision", () => {
    const multiLineDoc = `Ontology(
  Declaration(Class(:Vehicle))
  Declaration(Class(:Car))
  SubClassOf(
    :Car
    :Vehicle
  )
)`;
    const delEdits = computeOWL2ElementDelete(multiLineDoc, [":Car"]);
    assert.strictEqual(delEdits.length, 2); // Deletes Declaration(Class(:Car)) and multi-line SubClassOf

    const delConnEdits = computeOWL2ConnectionDelete(multiLineDoc, ":Car", ":Vehicle");
    assert.strictEqual(delConnEdits.length, 1);
    assert.strictEqual(delConnEdits[0]!.range.start.line, 3);
    assert.strictEqual(delConnEdits[0]!.range.end.line, 7);
  });

  it("deletes axioms accurately using CST tree navigation when cstRoot is provided", () => {
    const doc = `Ontology(
  Declaration(Class(:A))
  Declaration(Class(:B))
  SubClassOf(:B :A)
)`;
    // Synthetic CST tree
    const cstRoot = {
      type: "OntologyDocument",
      startIndex: 0,
      endIndex: doc.length,
      children: [
        {
          type: "DeclarationAxiom",
          startIndex: doc.indexOf("Declaration(Class(:A))"),
          endIndex: doc.indexOf("Declaration(Class(:A))") + "Declaration(Class(:A))".length,
        },
        {
          type: "DeclarationAxiom",
          startIndex: doc.indexOf("Declaration(Class(:B))"),
          endIndex: doc.indexOf("Declaration(Class(:B))") + "Declaration(Class(:B))".length,
        },
        {
          type: "SubClassOfAxiom",
          startIndex: doc.indexOf("SubClassOf(:B :A)"),
          endIndex: doc.indexOf("SubClassOf(:B :A)") + "SubClassOf(:B :A)".length,
        },
      ],
    };

    const delEdits = computeOWL2ElementDelete(doc, [":B"], cstRoot);
    assert.strictEqual(delEdits.length, 2);

    const delConn = computeOWL2ConnectionDelete(doc, ":B", ":A", cstRoot);
    assert.strictEqual(delConn.length, 1);
    assert.strictEqual(delConn[0]!.range.start.line, 3);
  });

  it("supports Turtle format insertions", () => {
    const turtleDoc = `@prefix : <http://example.org/> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .

:Parent a owl:Class .
`;
    const insertElem = computeOWL2ElementInsert(turtleDoc, "Class", ":Child");
    assert.strictEqual(insertElem.length, 1);
    assert.ok(insertElem[0]!.newText.includes(":Child a owl:Class ."));

    const insertConn = computeOWL2ConnectionInsert(turtleDoc, ":Child", ":Parent", "subClassOf");
    assert.strictEqual(insertConn.length, 1);
    assert.ok(insertConn[0]!.newText.includes(":Child rdfs:subClassOf :Parent ."));
  });

  it("computes rename edits across document", () => {
    const renameEdits = computeOWL2NameEdit(sampleDoc, ":Vehicle", ":AutomotiveUnit");
    assert.ok(renameEdits.length >= 1);
  });

  it("supports OWL/XML insertions, connections, deletions, renames and refuses RDF/XML", () => {
    const owxDoc = `<?xml version="1.0"?>
<Ontology xmlns="http://www.w3.org/2002/07/owl#" ontologyIRI="http://example.org/ont">
  <Declaration>
    <Class IRI="#Vehicle"/>
  </Declaration>
</Ontology>
`;
    const ins = computeOWL2ElementInsert(owxDoc, "Class", "#Car");
    assert.strictEqual(ins.length, 1);
    assert.ok(ins[0]!.newText.includes("<Declaration>"));
    assert.ok(ins[0]!.newText.includes('<Class IRI="#Car"/>'));

    const connIns = computeOWL2ConnectionInsert(owxDoc, "#Car", "#Vehicle", "subClassOf");
    assert.strictEqual(connIns.length, 1);
    assert.ok(connIns[0]!.newText.includes("<SubClassOf>"));
    assert.ok(connIns[0]!.newText.includes('<Class IRI="#Car"/>'));
    assert.ok(connIns[0]!.newText.includes('<Class IRI="#Vehicle"/>'));

    const owxWithEdge = `<?xml version="1.0"?>
<Ontology xmlns="http://www.w3.org/2002/07/owl#" ontologyIRI="http://example.org/ont">
  <Declaration>
    <Class IRI="#Vehicle"/>
  </Declaration>
  <Declaration>
    <Class IRI="#Car"/>
  </Declaration>
  <SubClassOf>
    <Class IRI="#Car"/>
    <Class IRI="#Vehicle"/>
  </SubClassOf>
</Ontology>
`;
    const connDel = computeOWL2ConnectionDelete(owxWithEdge, "#Car", "#Vehicle");
    assert.strictEqual(connDel.length, 1);
    assert.ok(!connDel[0]!.newText.includes("<SubClassOf>"));

    const elemDel = computeOWL2ElementDelete(owxWithEdge, ["#Car"]);
    assert.strictEqual(elemDel.length, 2);

    const renEdits = computeOWL2NameEdit(owxWithEdge, "#Vehicle", "#Transport");
    assert.strictEqual(renEdits.length, 2);
    assert.ok(renEdits.every((e) => e.newText === "#Transport"));

    const rdfXmlDoc = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#">
  <owl:Class rdf:about="#Vehicle"/>
</rdf:RDF>
`;
    assert.deepStrictEqual(computeOWL2ElementInsert(rdfXmlDoc, "Class", "#Car"), []);
    assert.deepStrictEqual(computeOWL2ConnectionInsert(rdfXmlDoc, "#Car", "#Vehicle", "subClassOf"), []);
    assert.deepStrictEqual(computeOWL2ElementDelete(rdfXmlDoc, ["#Vehicle"]), []);
    assert.deepStrictEqual(computeOWL2NameEdit(rdfXmlDoc, "#Vehicle", "#Transport"), []);

    // Shared-line axioms and ERROR CST nodes must preserve line breaks and siblings
    const sharedOwl = "Ontology(<http://example.org/ont>\n  Declaration(Class(:Keep)) Declaration(Class(:Drop))\n)\n";
    const mockOwlRoot = {
      type: "OntologyDocument",
      children: [
        { type: "ERROR", startIndex: 0, endIndex: sharedOwl.length, children: [] },
        {
          type: "Declaration",
          startIndex: sharedOwl.indexOf("Declaration(Class(:Keep))"),
          endIndex: sharedOwl.indexOf("Declaration(Class(:Keep))") + "Declaration(Class(:Keep))".length,
          children: [],
        },
        {
          type: "Declaration",
          startIndex: sharedOwl.indexOf("Declaration(Class(:Drop))"),
          endIndex: sharedOwl.indexOf("Declaration(Class(:Drop))") + "Declaration(Class(:Drop))".length,
          children: [],
        },
      ],
    };
    const sharedDel = computeOWL2ElementDelete(sharedOwl, [":Drop"], mockOwlRoot as never);
    assert.strictEqual(sharedDel.length, 1);
    assert.strictEqual(sharedDel[0]!.range.start.line, 1);
    assert.strictEqual(sharedDel[0]!.range.end.line, 1, "must not swallow trailing newline onto next line");
  });
});
