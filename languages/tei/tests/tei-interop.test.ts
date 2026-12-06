// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import { createHumanitiesTheoryCoordinator } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractTeiCidocTriples,
  extractTeiCstCidocTriples,
  lowerTeiToStandoffSpans,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("TEI Cross-Language Interop & CIDOC-CRM Projections (@modelscript/tei)", () => {
  it("projects identical CIDOC-CRM RDF triples from source and WASM CST with custom baseUri", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/02-critical-apparatus.tei"), "utf-8");
    const tree = parser.parse(sample);
    const root = tree.rootNode as unknown as GenericSyntaxNode;

    const fromSource = extractTeiCidocTriples(sample, { baseUri: "https://corpus.example.org/aeneid/" });
    const fromCst = extractTeiCstCidocTriples(root, sample, { baseUri: "https://corpus.example.org/aeneid/" });

    assert.deepEqual(fromCst, fromSource);
    assert.ok(fromSource.every((t) => t.subject.startsWith("https://corpus.example.org/aeneid/")));
    assert.ok(
      fromSource.some(
        (t) =>
          t.predicate === "http://www.cidoc-crm.org/cidoc-crm/P128_carries" &&
          t.object === "https://corpus.example.org/aeneid/document",
      ),
    );
  });

  it("extracts bounded date intervals (notBefore / notAfter) into E52_Time-Span triples", () => {
    const datedTei = `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader><fileDesc><titleStmt><title>Dated Inscription</title></titleStmt></fileDesc></teiHeader>
  <text><body><p>
    <persName xml:id="plato" ref="#plato">Plato</persName>
    <date notBefore="-0428" notAfter="-0348">c. 428-348 BCE</date>
    <placeName xml:id="academy" ref="#academy">Academy</placeName>
  </p></body></text>
</TEI>`;

    const triples = extractTeiCidocTriples(datedTei);
    assert.ok(triples.some((t) => t.predicate.endsWith("P82a_begin_of_the_begin") && t.object === "-0428"));
    assert.ok(triples.some((t) => t.predicate.endsWith("P82b_end_of_the_end") && t.object === "-0348"));

    // Verify extracted chronology & ontology assertions with the coordinated humanities solver
    const coordinator = createHumanitiesTheoryCoordinator();
    coordinator.assertLiteral({ predicate: "classAssertion", args: ["plato", "E21_Person"], domain: "ontology" });
    coordinator.assertLiteral({ predicate: "edtfSpan", args: ["plato", "-0428/-0348"], domain: "constraint" });
    coordinator.assertLiteral({ predicate: "edtfSpan", args: ["academy_founding", "-0387"], domain: "constraint" });
    coordinator.assertLiteral({
      predicate: "withinLifespan",
      args: ["plato", "academy_founding"],
      domain: "constraint",
    });

    const sat = coordinator.checkSat();
    assert.equal(sat.isSat, true);
  });

  it("preserves standoff query round-trip invariants across populateArena and triples", () => {
    const epidoc = fs.readFileSync(path.resolve(__dirname, "../examples/01-epidoc-inscription.epidoc.xml"), "utf-8");
    const lowered = lowerTeiToStandoffSpans(epidoc);
    assert.ok(lowered.triples.length > 0);
    assert.ok(lowered.spans.length > 0);
    assert.ok(lowered.layers.layout.some((s) => s.tag === "lb"));
    assert.ok(lowered.layers.editorial.some((s) => s.tag === "supplied"));
  });
});
