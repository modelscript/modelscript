// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractTeiCidocTriples,
  lintTeiDocument,
  lintTeiSource,
  lowerTeiCstToStandoffSpans,
  lowerTeiToStandoffArena,
  lowerTeiToStandoffSpans,
  type GenericSyntaxNode,
  type StandoffArenaTarget,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("TEI P5 / EpiDoc XML Language (@modelscript/tei)", () => {
  it("parses valid EpiDoc inscription and critical apparatus examples with zero diagnostics", () => {
    for (const rel of ["../examples/01-epidoc-inscription.epidoc.xml", "../examples/02-critical-apparatus.tei"]) {
      const source = fs.readFileSync(path.resolve(__dirname, rel), "utf-8");
      const tree = parser.parse(source);
      const diags = lintTeiDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
      assert.deepEqual(diags, [], `Expected no diagnostics for ${rel}, got: ${JSON.stringify(diags)}`);
    }
  });

  it("emits T2001 undeclared witness, T2002 broken reference, T3001 missing header, T3002 empty app, and T4001 invalid gap", () => {
    const brokenTei = `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <text>
    <body>
      <listWit>
        <witness xml:id="A">Codex A</witness>
      </listWit>
      <div type="edition">
        <p>
          <persName ref="#missing-person">Socrates</persName>
          <app><lem wit="#A #B">logos</lem></app>
          <app></app>
          <gap reason="lost" quantity="-3" unit="character"/>
          <gap reason="lost" quantity="abc" unit="line"/>
        </p>
      </div>
    </body>
  </text>
</TEI>`;

    const tree = parser.parse(brokenTei);
    const cstDiags = lintTeiDocument(tree.rootNode as unknown as GenericSyntaxNode, brokenTei);
    const srcDiags = lintTeiSource(brokenTei);

    for (const diags of [cstDiags, srcDiags]) {
      assert.ok(
        diags.some((d) => d.code === 3001),
        "Expected T3001 missing-tei-header",
      );
      assert.ok(
        diags.some((d) => d.code === 2002),
        "Expected T2002 broken-reference",
      );
      assert.ok(
        diags.some((d) => d.code === 2001),
        "Expected T2001 undeclared-witness (#B)",
      );
      assert.ok(
        diags.some((d) => d.code === 3002),
        "Expected T3002 empty-app",
      );
      assert.equal(
        diags.filter((d) => d.code === 4001).length,
        2,
        "Expected two T4001 invalid-gap-attribute diagnostics",
      );
    }
  });

  it("lowers TEI critical apparatus and EpiDoc tags into overlapping standoff layers", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/02-critical-apparatus.tei"), "utf-8");
    const tree = parser.parse(sample);

    const fromSource = lowerTeiToStandoffSpans(sample);
    const fromCst = lowerTeiCstToStandoffSpans(tree.rootNode as unknown as GenericSyntaxNode, sample);

    for (const lowered of [fromSource, fromCst]) {
      assert.ok(lowered.text.includes("Arma virumque cano"), `Unexpected plain text: ${lowered.text}`);
      assert.ok(lowered.layers.structure.some((s) => s.tag === "lg"));
      assert.ok(lowered.layers.structure.some((s) => s.tag === "l"));
      assert.ok(lowered.layers.layout.some((s) => s.tag === "pb"));
      assert.ok(lowered.layers.editorial.some((s) => s.tag === "app"));
      assert.ok(lowered.layers.editorial.some((s) => s.tag === "lem" && s.text === "Arma"));
      assert.ok(lowered.layers.editorial.some((s) => s.tag === "rdg" && s.text === "Arva"));
      assert.ok(lowered.layers["named-entities"].some((s) => s.tag === "persName"));
      assert.ok(lowered.layers["named-entities"].some((s) => s.tag === "placeName"));
      assert.ok(lowered.layers["named-entities"].some((s) => s.tag === "date"));
    }

    const recordedLayers: string[] = [];
    const recordedSpans: Array<{ layer: string; tag: string; start: number; end: number }> = [];
    let recordedText = "";
    const mockArena: StandoffArenaTarget = {
      setText(t) {
        recordedText = t;
      },
      addLayer(name) {
        recordedLayers.push(name);
      },
      addSpan(sp) {
        recordedSpans.push({ layer: sp.layer, tag: sp.tag, start: sp.start, end: sp.end });
      },
    };
    lowerTeiToStandoffArena(sample, mockArena);
    assert.ok(recordedText.length > 0);
    assert.ok(recordedLayers.includes("editorial"));
    assert.ok(recordedSpans.length > 0);
  });

  it("extracts CIDOC-CRM triples for persons, places, dates, and manuscript witnesses", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/02-critical-apparatus.tei"), "utf-8");
    const triples = extractTeiCidocTriples(sample);

    assert.ok(
      triples.some((t) => t.predicate.endsWith("#type") && t.object.endsWith("/E21_Person")),
      "Expected E21_Person triple",
    );
    assert.ok(
      triples.some((t) => t.predicate.endsWith("#type") && t.object.endsWith("/E53_Place")),
      "Expected E53_Place triple",
    );
    assert.ok(
      triples.some((t) => t.predicate.endsWith("#type") && t.object.endsWith("/E52_Time-Span")),
      "Expected E52_Time-Span triple",
    );
    assert.ok(
      triples.some((t) => t.predicate.endsWith("#type") && t.object.endsWith("/E22_Human-Made_Object")),
      "Expected E22_Human-Made_Object witness triple",
    );
    assert.ok(
      triples.some((t) => t.predicate.endsWith("P82_at_some_time_within") && t.object === "-0019"),
      "Expected P82_at_some_time_within date triple",
    );
  });
});
