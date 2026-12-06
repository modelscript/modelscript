// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compileCidocCrmDocument,
  lintCidocCrmDocument,
  parseEdtfInterval,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

function buildLargeProvenanceGraph(count: number): string {
  const parts: string[] = [
    'entity master : E21_Person { label: "Master Artisan"; timespan: "1480/1550"; }',
    'entity workshop : E53_Place { label: "Florence"; }',
  ];
  for (let i = 0; i < count; i++) {
    parts.push(`entity art_${i} : E22_Human-Made_Object { label: "Work ${i}"; }`);
    parts.push(`entity make_${i} : E12_Production { timespan: "${1500 + (i % 40)}"; }`);
    parts.push(`triple make_${i} P108_has_produced art_${i};`);
    parts.push(`triple make_${i} P14_carried_out_by master;`);
    parts.push(`triple make_${i} P7_took_place_at workshop;`);
  }
  return parts.join("\n");
}

describe("CIDOC-CRM Throughput Benchmark & EDTF Interval Tolerances (@modelscript/cidoc-crm)", () => {
  it("parses, lints, and compiles large CIDOC-CRM provenance graphs within throughput budget", () => {
    const src = buildLargeProvenanceGraph(40);
    const iterations = 15;
    const t0 = performance.now();

    for (let i = 0; i < iterations; i++) {
      const tree = parser.parse(src);
      const diags = lintCidocCrmDocument(tree.rootNode as unknown as GenericSyntaxNode, src);
      assert.equal(diags.length, 0);
      const compiled = compileCidocCrmDocument(src);
      assert.equal(compiled.diagnostics.length, 0);
      assert.equal(compiled.document.triples.length, 120);
    }

    const perRunMs = (performance.now() - t0) / iterations;
    assert.ok(perRunMs < 250, `Expected <= 250ms per graph compilation, got ${perRunMs.toFixed(2)}ms`);
  });

  it("verifies EDTF interval bounds with exact year/day residuals within zero tolerance", () => {
    const cases: ReadonlyArray<{ edtf: string; expectedStart: number; expectedEnd: number }> = [
      { edtf: "1452-04-15", expectedStart: 14520415, expectedEnd: 14520415 },
      { edtf: "1503/1519", expectedStart: 15030101, expectedEnd: 15191231 },
      { edtf: "15XX", expectedStart: 15000101, expectedEnd: 15991231 },
      { edtf: "-0499/-0400", expectedStart: -499 * 10000 + 101, expectedEnd: -400 * 10000 + 1231 },
      { edtf: "1600-02", expectedStart: 16000201, expectedEnd: 16000229 },
      { edtf: "1900-02", expectedStart: 19000201, expectedEnd: 19000228 },
    ];

    const tolerance = 1e-12;
    for (const c of cases) {
      const iv = parseEdtfInterval(c.edtf);
      assert.ok(iv !== null, `Failed to parse EDTF '${c.edtf}'`);
      const startErr = Math.abs(iv.startKey - c.expectedStart);
      const endErr = Math.abs(iv.endKey - c.expectedEnd);
      const residual = startErr + endErr;
      assert.ok(residual <= tolerance, `EDTF '${c.edtf}' residual ${residual} exceeded tolerance ${tolerance}`);
    }
  });
});
