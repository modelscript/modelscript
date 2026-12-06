// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileCidocCrmDocument, projectCidocToOwl2Functional } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("CIDOC-CRM OWL 2 & SPARQL 1.1 Interop Projections (@modelscript/cidoc-crm)", () => {
  it("projects LRMoo + CIDOC-CRM hierarchies into valid OWL 2 Functional-Style Syntax", async () => {
    const src = `
prefix crm: <http://www.cidoc-crm.org/cidoc-crm/>;
prefix lrmoo: <http://iflastandards.info/ns/lrm/lrmoo/>;
timespan ts_pub edtf "1472";
entity dante : E21_Person { label: "Dante Alighieri"; }
entity work : F1_Work { label: "Commedia"; }
entity manif : F3_Manifestation { label: "Foligno 1472"; timespan: ts_pub; }
entity prod : E12_Production { timespan: "1308/1321"; }
triple prod P14_carried_out_by dante;
triple manif P90_has_value 1472;
triple dante P3_has_note "Florentine poet";
`;
    const owl2 = projectCidocToOwl2Functional(src, "https://example.org/dante-ontology");
    assert.ok(owl2.includes("Ontology(<https://example.org/dante-ontology>"));
    assert.ok(owl2.includes("SubClassOf(lrmoo:F1_Work crm:E89_Propositional_Object)"));
    assert.ok(owl2.includes("SubClassOf(crm:E12_Production crm:E11_Modification)"));
    assert.ok(owl2.includes('DataPropertyAssertion(crm:P90_has_value :manif "1472"^^xsd:decimal)'));
    assert.ok(owl2.includes('DataPropertyAssertion(crm:P3_has_note :dante "Florentine poet"^^xsd:string)'));

    const owl2WasmPath = path.resolve(__dirname, "../../owl2/dist/parser.wasm");
    if (fs.existsSync(owl2WasmPath)) {
      const { parser: owlParser } = await createWasmParser(owl2WasmPath);
      const tree = owlParser.parse(owl2);
      const hasErr =
        typeof tree.rootNode.hasError === "function" ? tree.rootNode.hasError() : Boolean(tree.rootNode.hasError);
      assert.equal(hasErr, false);
    }
  });

  it("projects inline literal timespans and multi-triple blocks into valid SPARQL 1.1 INSERT DATA", async () => {
    const src = `
entity socrates : E21_Person { label: "Socrates"; timespan: "-0470/-0399"; note: "Athenian philosopher"; }
entity athens : E53_Place { label: "Athens"; }
entity trial : E7_Activity { timespan: "-0399"; }
triple trial P14_carried_out_by socrates;
triple trial P7_took_place_at athens;
`;
    const compiled = compileCidocCrmDocument(src);
    assert.deepEqual(compiled.diagnostics, []);

    const sparql = compiled.sparqlInsert;
    assert.ok(sparql.includes(":socrates_timespan a crm:E52_Time-Span"));
    assert.ok(sparql.includes('crm:P3_has_note "Athenian philosopher"'));
    assert.ok(sparql.includes(":trial crm:P7_took_place_at :athens ."));

    const sparqlWasmPath = path.resolve(__dirname, "../../sparql/dist/parser.wasm");
    if (fs.existsSync(sparqlWasmPath)) {
      const { parser: sparqlParser } = await createWasmParser(sparqlWasmPath);
      const tree = sparqlParser.parse(sparql);
      const hasErr =
        typeof tree.rootNode.hasError === "function" ? tree.rootNode.hasError() : Boolean(tree.rootNode.hasError);
      assert.equal(hasErr, false);
    }
  });
});
