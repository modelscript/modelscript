// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type GenericSyntaxNode,
  isCrmSubclassOf,
  lintCidocCrmDocument,
  parseEdtfInterval,
  projectCidocToOwl2Functional,
  projectCidocToSparqlInsert,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("@modelscript/cidoc-crm", () => {
  it("parses and validates the Leonardo / Mona Lisa example cleanly", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../examples/leonardo-mona-lisa.crm"), "utf-8");
    const tree = parser.parse(src);
    const diags = lintCidocCrmDocument(tree.rootNode as unknown as GenericSyntaxNode, src);
    assert.deepEqual(diags, []);
  });

  it("supports LRMoo classes and properties with transitive subclass inheritance", () => {
    assert.equal(isCrmSubclassOf("E12_Production", "E7_Activity"), true);
    assert.equal(isCrmSubclassOf("E21_Person", "E39_Actor"), true);
    assert.equal(isCrmSubclassOf("F28_Expression_Creation", "E7_Activity"), true);
    assert.equal(isCrmSubclassOf("F5_Item", "E18_Physical_Thing"), true);

    const src = `
prefix lrmoo: <http://iflastandards.info/ns/lrm/lrmoo/>;
entity work_divina : F1_Work { label: "Divina Commedia"; }
entity expr_it : F2_Expression { label: "Italian Text"; }
entity manif_1472 : F3_Manifestation { label: "Foligno Edition 1472"; }
entity item_bl : F5_Item { label: "British Library Copy"; }
entity dante : E21_Person { label: "Dante Alighieri"; timespan: "1265/1321"; }
entity creation_expr : F28_Expression_Creation { timespan: "1308/1320"; }

triple work_divina R3_is_realised_in expr_it;
triple manif_1472 R4_embodies expr_it;
triple item_bl R7_exemplifies manif_1472;
triple creation_expr P14_carried_out_by dante;
`;
    const tree = parser.parse(src);
    const diags = lintCidocCrmDocument(tree.rootNode as unknown as GenericSyntaxNode, src);
    assert.deepEqual(diags, []);
  });

  it("detects unknown CRM classes (CRM2001), unknown properties (CRM2002), and undefined entities (CRM2003)", () => {
    const src = `
entity x : E999_Not_A_Class { label: "Unknown"; }
entity y : E21_Person { label: "Valid Person"; }
triple y P999_fake_prop missing_entity;
`;
    const tree = parser.parse(src);
    const diags = lintCidocCrmDocument(tree.rootNode as unknown as GenericSyntaxNode, src);
    assert.ok(
      diags.some((d) => d.code === "CRM2001"),
      "Expected CRM2001 unknown class",
    );
    assert.ok(
      diags.some((d) => d.code === "CRM2002"),
      "Expected CRM2002 unknown property",
    );
    assert.ok(
      diags.some((d) => d.code === "CRM2003"),
      "Expected CRM2003 undefined entity",
    );
  });

  it("detects domain mismatch (CRM3001) and range mismatch (CRM3002)", () => {
    const src = `
entity person : E21_Person { label: "Person"; }
entity painting : E22_Human-Made_Object { label: "Painting"; }
entity place : E53_Place { label: "Paris"; }

triple person P14_carried_out_by painting;
triple painting P7_took_place_at place;
`;
    const tree = parser.parse(src);
    const diags = lintCidocCrmDocument(tree.rootNode as unknown as GenericSyntaxNode, src);
    const domainErrs = diags.filter((d) => d.code === "CRM3001");
    const rangeErrs = diags.filter((d) => d.code === "CRM3002");
    assert.equal(domainErrs.length, 2, "Both triples violate domain");
    assert.equal(rangeErrs.length, 1, "First triple violates range (E22_Human-Made_Object is not E39_Actor)");
  });

  it("detects temporal anachronisms outside Birth-Death lifespan (CRM4001) and invalid EDTF (CRM4002)", () => {
    const src = `
timespan ts_birth edtf "1452-04-15";
timespan ts_death edtf "1519-05-02";
timespan ts_anachronistic edtf "1555/1560";
timespan ts_bad edtf "not-a-date";

entity leonardo : E21_Person { label: "Leonardo da Vinci"; }
entity birth_l : E67_Birth { timespan: ts_birth; }
entity death_l : E69_Death { timespan: ts_death; }
entity late_work : E12_Production { timespan: ts_anachronistic; }
entity uncertain_work : E12_Production { timespan: "15XX"; }

triple birth_l P98_brought_into_life leonardo;
triple death_l P100_was_death_of leonardo;
triple late_work P14_carried_out_by leonardo;
triple uncertain_work P14_carried_out_by leonardo;
`;
    const tree = parser.parse(src);
    const diags = lintCidocCrmDocument(tree.rootNode as unknown as GenericSyntaxNode, src);
    const anachronisms = diags.filter((d) => d.code === "CRM4001");
    assert.equal(anachronisms.length, 1, "Only 1555/1560 is anachronistic; 15XX overlaps lifespan");
    assert.ok(anachronisms[0]!.message.includes("late_work"));
    assert.ok(
      diags.some((d) => d.code === "CRM4002"),
      "Expected CRM4002 for invalid EDTF",
    );
  });

  it("parses EDTF dates, BCE years, and intervals accurately", () => {
    const bce = parseEdtfInterval("-0450/-0400");
    assert.ok(bce !== null && bce.startKey < bce.endKey);
    const day = parseEdtfInterval("1452-04-15");
    assert.deepEqual(day, { startKey: 14520415, endKey: 14520415, raw: "1452-04-15" });
    assert.equal(parseEdtfInterval("2020-13-01"), null);
  });

  it("emits parse error diagnostic (CRM1001) on malformed syntax", () => {
    const bad = `entity broken : E21_Person { label: "unclosed"`;
    const tree = parser.parse(bad);
    const diags = lintCidocCrmDocument(tree.rootNode as unknown as GenericSyntaxNode, bad);
    assert.ok(
      diags.some((d) => d.code === "CRM1001"),
      "Expected CRM1001 syntax error",
    );
  });

  it("projects CIDOC-CRM to valid OWL 2 Functional-Style Syntax and SPARQL 1.1 INSERT DATA", async () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../examples/leonardo-mona-lisa.crm"), "utf-8");
    const owl2 = projectCidocToOwl2Functional(src);
    assert.ok(owl2.includes("Prefix(crm:=<http://www.cidoc-crm.org/cidoc-crm/>)"));
    assert.ok(owl2.includes("Ontology(<http://example.org/cidoc-crm/ontology>"));
    assert.ok(owl2.includes("ClassAssertion(crm:E21_Person :leonardo)"));
    assert.ok(owl2.includes("ObjectPropertyAssertion(crm:P14_carried_out_by :prod_mona_lisa :leonardo)"));

    const owl2WasmPath = path.resolve(__dirname, "../../owl2/dist/parser.wasm");
    if (fs.existsSync(owl2WasmPath)) {
      const { parser: owlParser } = await createWasmParser(owl2WasmPath);
      const owlTree = owlParser.parse(owl2);
      const hasErr =
        typeof owlTree.rootNode.hasError === "function"
          ? owlTree.rootNode.hasError()
          : Boolean(owlTree.rootNode.hasError);
      assert.equal(hasErr, false, "Projected OWL 2 Functional-Style Syntax must parse without errors");
    }

    const sparql = projectCidocToSparqlInsert(src);
    assert.ok(sparql.includes("PREFIX crm: <http://www.cidoc-crm.org/cidoc-crm/>"));
    assert.ok(sparql.includes("INSERT DATA {"));
    assert.ok(sparql.includes(":leonardo a crm:E21_Person"));
    assert.ok(sparql.includes(":prod_mona_lisa crm:P14_carried_out_by :leonardo ."));

    const sparqlWasmPath = path.resolve(__dirname, "../../sparql/dist/parser.wasm");
    if (fs.existsSync(sparqlWasmPath)) {
      const { parser: sparqlParser } = await createWasmParser(sparqlWasmPath);
      const sqTree = sparqlParser.parse(sparql);
      const hasErr =
        typeof sqTree.rootNode.hasError === "function" ? sqTree.rootNode.hasError() : Boolean(sqTree.rootNode.hasError);
      assert.equal(hasErr, false, "Projected SPARQL 1.1 INSERT DATA must parse without errors");
    }
  });
});
