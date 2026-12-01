// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { lintSbol, parseSbol, SbolErrorCode } from "../src/index.js";

test("SBOL Linter: detects invalid nucleotide sequence (M9501)", () => {
  const xml = `
  <rdf:RDF xmlns:sbol="http://sbols.org/v3#">
    <sbol:Sequence displayId="seq_invalid" encoding="IUPAC_DNA">
      <sbol:elements>ATGCX99</sbol:elements>
    </sbol:Sequence>
  </rdf:RDF>`;
  const diags = lintSbol(parseSbol(xml));
  assert.ok(diags.some((d) => d.code === SbolErrorCode.INVALID_NUCLEOTIDE_SEQUENCE.code));
});

test("SBOL Linter: detects unresolved subcomponent reference (M9504)", () => {
  const xml = `
  <rdf:RDF xmlns:sbol="http://sbols.org/v3#">
    <sbol:Component displayId="tu1" role="SO:0000804">
      <sbol:SubComponent displayId="sub1" instanceOf="missing_part"/>
    </sbol:Component>
  </rdf:RDF>`;
  const diags = lintSbol(parseSbol(xml));
  assert.ok(diags.some((d) => d.code === SbolErrorCode.UNRESOLVED_SUBCOMPONENT_REFERENCE.code));
});

test("SBOL Linter: detects dangling interaction participant (M9506)", () => {
  const xml = `
  <rdf:RDF xmlns:sbol="http://sbols.org/v3#">
    <sbol:Component displayId="c1" role="SO:0000316"/>
    <sbol:Interaction displayId="int1" type="inhibition">
      <sbol:Participation participant="c1"/>
      <sbol:Participation participant="missing_species"/>
    </sbol:Interaction>
  </rdf:RDF>`;
  const diags = lintSbol(parseSbol(xml));
  assert.ok(diags.some((d) => d.code === SbolErrorCode.DANGLING_INTERACTION_PARTICIPANT.code));
});

test("SBOL Linter: detects circular component hierarchy (M9508)", () => {
  const xml = `
  <rdf:RDF xmlns:sbol="http://sbols.org/v3#">
    <sbol:Component displayId="CompA" role="SO:0000804">
      <sbol:SubComponent displayId="sub_b" instanceOf="CompB"/>
    </sbol:Component>
    <sbol:Component displayId="CompB" role="SO:0000804">
      <sbol:SubComponent displayId="sub_a" instanceOf="CompA"/>
    </sbol:Component>
  </rdf:RDF>`;
  const diags = lintSbol(parseSbol(xml));
  assert.ok(diags.some((d) => d.code === SbolErrorCode.CIRCULAR_COMPONENT_HIERARCHY.code));
});

test("SBOL Linter: scopes M9509 duplicate-display-id check to parent Component for component-owned interactions", () => {
  const validScopedXml = `<?xml version="1.0" encoding="UTF-8"?>
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:sbol="http://sbols.org/v3#" xml:base="https://sbolstandard.org/examples/">
    <sbol:Component rdf:about="pA">
      <sbol:displayId>pA</sbol:displayId>
      <sbol:role rdf:resource="https://identifiers.org/SO:0000316"/>
    </sbol:Component>
    <sbol:Component rdf:about="pB">
      <sbol:displayId>pB</sbol:displayId>
      <sbol:role rdf:resource="https://identifiers.org/SO:0000316"/>
    </sbol:Component>
    <sbol:Component rdf:about="CompA">
      <sbol:displayId>CompA</sbol:displayId>
      <sbol:hasFeature>
        <sbol:SubComponent rdf:about="CompA/Sub1">
          <sbol:displayId>Sub1</sbol:displayId>
          <sbol:instanceOf><sbol:Component rdf:about="pA"/></sbol:instanceOf>
        </sbol:SubComponent>
      </sbol:hasFeature>
      <sbol:hasInteraction>
        <sbol:Interaction rdf:about="CompA/Interaction1">
          <sbol:displayId>Interaction1</sbol:displayId>
          <sbol:type rdf:resource="https://identifiers.org/SBO:0000589"/>
          <sbol:hasParticipation>
            <sbol:Participation rdf:about="CompA/Interaction1/P1">
              <sbol:displayId>P1</sbol:displayId>
              <sbol:role rdf:resource="https://identifiers.org/SBO:0000011"/>
              <sbol:participant rdf:resource="CompA/Sub1"/>
            </sbol:Participation>
          </sbol:hasParticipation>
        </sbol:Interaction>
      </sbol:hasInteraction>
    </sbol:Component>
    <sbol:Component rdf:about="CompB">
      <sbol:displayId>CompB</sbol:displayId>
      <sbol:hasFeature>
        <sbol:SubComponent rdf:about="CompB/Sub1">
          <sbol:displayId>Sub1</sbol:displayId>
          <sbol:instanceOf><sbol:Component rdf:about="pB"/></sbol:instanceOf>
        </sbol:SubComponent>
      </sbol:hasFeature>
      <sbol:hasInteraction>
        <sbol:Interaction rdf:about="CompB/Interaction1">
          <sbol:displayId>Interaction1</sbol:displayId>
          <sbol:type rdf:resource="https://identifiers.org/SBO:0000589"/>
          <sbol:hasParticipation>
            <sbol:Participation rdf:about="CompB/Interaction1/P1">
              <sbol:displayId>P1</sbol:displayId>
              <sbol:role rdf:resource="https://identifiers.org/SBO:0000011"/>
              <sbol:participant rdf:resource="CompB/Sub1"/>
            </sbol:Participation>
          </sbol:hasParticipation>
        </sbol:Interaction>
      </sbol:hasInteraction>
    </sbol:Component>
  </rdf:RDF>`;

  const validDiags = lintSbol(parseSbol(validScopedXml));
  assert.equal(validDiags.filter((d) => d.severity === "error").length, 0, JSON.stringify(validDiags));

  // Duplicate displayId within the SAME component scope must still trigger M9509
  const duplicateWithinCompXml = `<?xml version="1.0" encoding="UTF-8"?>
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:sbol="http://sbols.org/v3#" xml:base="https://sbolstandard.org/examples/">
    <sbol:Component rdf:about="CompA">
      <sbol:displayId>CompA</sbol:displayId>
      <sbol:hasInteraction>
        <sbol:Interaction rdf:about="CompA/Interaction1">
          <sbol:displayId>Interaction1</sbol:displayId>
          <sbol:type rdf:resource="https://identifiers.org/SBO:0000589"/>
        </sbol:Interaction>
      </sbol:hasInteraction>
      <sbol:hasInteraction>
        <sbol:Interaction rdf:about="CompA/Interaction1_dup">
          <sbol:displayId>Interaction1</sbol:displayId>
          <sbol:type rdf:resource="https://identifiers.org/SBO:0000169"/>
        </sbol:Interaction>
      </sbol:hasInteraction>
    </sbol:Component>
  </rdf:RDF>`;

  const dupDiags = lintSbol(parseSbol(duplicateWithinCompXml));
  const m9509 = dupDiags.find((d) => d.code === SbolErrorCode.DUPLICATE_DISPLAY_ID.code);
  assert.ok(m9509);
  assert.ok(m9509.message.includes("'Interaction1'"));
  assert.ok(m9509.message.includes("CompA"));
});
