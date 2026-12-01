// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { parseSbol, serializeSbol } from "../src/index.js";

const SIMPLE_SBOL_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:sbol="http://sbols.org/v3#" xml:base="http://example.org/circuit#">
  <sbol:Sequence displayId="seq_cds" encoding="IUPAC_DNA">
    <sbol:elements>ATGAAAGCAATTTTCGTACTGAAAGGTTGGTGGCGGTAA</sbol:elements>
  </sbol:Sequence>
  <sbol:Component displayId="prom1" name="Constitutive Promoter" role="SO:0000167"/>
  <sbol:Component displayId="gfp" name="GFP Reporter" role="SO:0000316" hasSequence="seq_cds" initialConcentration="1.0"/>
  <sbol:Interaction displayId="prod_gfp" type="SBO:0000589">
    <sbol:Participation participant="gfp" role="SBO:0000011"/>
  </sbol:Interaction>
</rdf:RDF>
`;

test("SBOL Parser: parses components, sequences, and interactions", () => {
  const doc = parseSbol(SIMPLE_SBOL_XML, "simple.sbol.xml");

  assert.equal(doc.namespace, "http://example.org/circuit#");
  assert.equal(doc.sequences.length, 1);
  assert.equal(doc.sequences[0]?.displayId, "seq_cds");
  assert.equal(doc.components.length, 2);

  const gfp = doc.components.find((c) => c.displayId === "gfp")!;
  assert.ok(gfp);
  assert.equal(gfp.name, "GFP Reporter");
  assert.equal(gfp.initialConcentration, 1.0);

  assert.equal(doc.interactions.length, 1);
});

test("SBOL Serializer: serializes document to RDF/XML and roundtrips", () => {
  const doc = parseSbol(SIMPLE_SBOL_XML);
  const xml = serializeSbol(doc, "xml");

  assert.ok(xml.includes("<rdf:RDF"));
  assert.ok(xml.includes('displayId="seq_cds"'));
  assert.ok(xml.includes('displayId="gfp"'));

  const reparsed = parseSbol(xml);
  assert.equal(reparsed.sequences.length, 1);
  assert.equal(reparsed.components.length, 2);
  assert.equal(reparsed.interactions.length, 1);
});

test("SBOL3 Parser: unwraps nested RDF/XML instanceOf, participant, and resource-referenced SubComponents", () => {
  const rdfXml = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:sbol="http://sbols.org/v3#" xml:base="https://sbolstandard.org/examples/">
  <sbol:Component rdf:about="pLacI">
    <sbol:displayId>pLacI</sbol:displayId>
    <sbol:role rdf:resource="https://identifiers.org/SO:0000167"/>
  </sbol:Component>
  <sbol:Component rdf:about="tetR">
    <sbol:displayId>tetR</sbol:displayId>
    <sbol:role rdf:resource="https://identifiers.org/SO:0000316"/>
  </sbol:Component>
  <sbol:Component rdf:about="TetR_protein">
    <sbol:displayId>TetR_protein</sbol:displayId>
    <sbol:type rdf:resource="https://identifiers.org/SBO:0000252"/>
  </sbol:Component>
  <sbol:Component rdf:about="TetR_producer">
    <sbol:displayId>TetR_producer</sbol:displayId>
    <sbol:hasFeature rdf:resource="TetR_producer/SubComponent1"/>
    <sbol:hasFeature>
      <sbol:SubComponent rdf:about="TetR_producer/SubComponent2">
        <sbol:displayId>SubComponent2</sbol:displayId>
        <sbol:instanceOf>
          <sbol:Component rdf:about="TetR_protein"/>
        </sbol:instanceOf>
      </sbol:SubComponent>
    </sbol:hasFeature>
    <sbol:hasInteraction>
      <sbol:Interaction rdf:about="TetR_producer/Interaction1">
        <sbol:displayId>Interaction1</sbol:displayId>
        <sbol:type rdf:resource="https://identifiers.org/SBO:0000589"/>
        <sbol:hasParticipation>
          <sbol:Participation rdf:about="TetR_producer/Interaction1/Participation1">
            <sbol:displayId>Participation1</sbol:displayId>
            <sbol:role rdf:resource="https://identifiers.org/SBO:0000645"/>
            <sbol:participant>
              <sbol:SubComponent rdf:about="TetR_producer/SubComponent1">
                <sbol:displayId>SubComponent1</sbol:displayId>
                <sbol:instanceOf>
                  <sbol:Component rdf:about="tetR"/>
                </sbol:instanceOf>
              </sbol:SubComponent>
            </sbol:participant>
          </sbol:Participation>
        </sbol:hasParticipation>
        <sbol:hasParticipation>
          <sbol:Participation rdf:about="TetR_producer/Interaction1/Participation2">
            <sbol:displayId>Participation2</sbol:displayId>
            <sbol:role rdf:resource="https://identifiers.org/SBO:0000011"/>
            <sbol:participant rdf:resource="TetR_producer/SubComponent2"/>
          </sbol:Participation>
        </sbol:hasParticipation>
      </sbol:Interaction>
    </sbol:hasInteraction>
  </sbol:Component>
</rdf:RDF>`;

  const doc = parseSbol(rdfXml, "nested.rdf");
  assert.equal(doc.components.length, 4);
  assert.equal(doc.interactions.length, 1);

  const producer = doc.components.find((c) => c.displayId === "TetR_producer")!;
  assert.ok(producer);
  assert.equal(producer.subComponents.length, 2);

  const sub1 = producer.subComponents.find((s) => s.displayId === "SubComponent1");
  const sub2 = producer.subComponents.find((s) => s.displayId === "SubComponent2");
  assert.equal(sub1?.instanceOf, "tetR");
  assert.equal(sub2?.instanceOf, "TetR_protein");

  const inter = producer.interactions[0]!;
  assert.equal(inter.participants.length, 2);
  assert.equal(inter.participants[0]?.participant, "SubComponent1");
  assert.equal(inter.participants[1]?.participant, "SubComponent2");
});

test("SBOL3 Parser: preserves hierarchical Turtle URIs without flattening collisions", () => {
  const ttl = `
@prefix sbol: <http://sbols.org/v3#> .
@prefix SBO: <https://identifiers.org/SBO:> .
@base <https://sbolstandard.org/examples/> .

<pLacI> a sbol:Component ; sbol:displayId "pLacI" .
<pTetR> a sbol:Component ; sbol:displayId "pTetR" .

<TetR_producer> a sbol:Component ;
  sbol:displayId "TetR_producer" ;
  sbol:hasFeature <TetR_producer/SubComponent1> ;
  sbol:hasInteraction <TetR_producer/Interaction1> .

<TetR_producer/SubComponent1> a sbol:SubComponent ;
  sbol:displayId "SubComponent1" ;
  sbol:instanceOf <pLacI> .

<TetR_producer/Interaction1> a sbol:Interaction ;
  sbol:displayId "Interaction1" ;
  sbol:type SBO:0000169 .

<LacI_producer> a sbol:Component ;
  sbol:displayId "LacI_producer" ;
  sbol:hasFeature <LacI_producer/SubComponent1> ;
  sbol:hasInteraction <LacI_producer/Interaction1> .

<LacI_producer/SubComponent1> a sbol:SubComponent ;
  sbol:displayId "SubComponent1" ;
  sbol:instanceOf <pTetR> .

<LacI_producer/Interaction1> a sbol:Interaction ;
  sbol:displayId "Interaction1" ;
  sbol:type SBO:0000589 .
`;

  const doc = parseSbol(ttl, "hierarchical.ttl");
  assert.equal(doc.interactions.length, 2);

  const tetRProd = doc.components.find((c) => c.displayId === "TetR_producer")!;
  const lacIProd = doc.components.find((c) => c.displayId === "LacI_producer")!;
  assert.equal(tetRProd.subComponents[0]?.instanceOf, "pLacI");
  assert.equal(lacIProd.subComponents[0]?.instanceOf, "pTetR");
  assert.equal(tetRProd.interactions[0]?.type, "inhibition");
  assert.equal(lacIProd.interactions[0]?.type, "genetic_production");
});
