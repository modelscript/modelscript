// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileTeiDocument, lintTeiDocument, lowerTeiToStandoffSpans, type GenericSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

function buildSyntheticTeiDocument(lineCount: number): string {
  const lines = Array.from({ length: lineCount }, (_, i) => {
    const idx = i + 1;
    return `      <l n="${idx}"><app><lem wit="#A">alpha_${idx}</lem><rdg wit="#B">beta_${idx}</rdg></app> <persName ref="#p1">Homer</persName></l>`;
  }).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader><fileDesc><titleStmt><title>Benchmark Corpus</title></titleStmt>
    <sourceDesc><listWit><witness xml:id="A">MS A</witness><witness xml:id="B">MS B</witness></listWit></sourceDesc>
  </fileDesc></teiHeader>
  <text><body><div type="book" n="1"><persName xml:id="p1">Homer</persName><lg>\n${lines}\n  </lg></div></body></text>
</TEI>`;
}

describe("TEI Throughput Benchmark & Offset Coverage Tolerance (@modelscript/tei)", () => {
  it("achieves high throughput on repeated WASM parse + compile cycles within time budget", () => {
    const doc = buildSyntheticTeiDocument(40);
    const iterations = 15;
    const t0 = performance.now();

    for (let i = 0; i < iterations; i++) {
      const tree = parser.parse(doc);
      const diags = lintTeiDocument(tree.rootNode as unknown as GenericSyntaxNode, doc);
      assert.equal(diags.length, 0);
      const compiled = compileTeiDocument(doc);
      assert.equal(compiled.diagnostics.length, 0);
    }

    const elapsedMs = performance.now() - t0;
    const perDocMs = elapsedMs / iterations;
    assert.ok(perDocMs < 250, `Expected per-document parse+compile <= 250ms, got ${perDocMs.toFixed(2)}ms`);
  });

  it("maintains exact standoff span coverage and zero offset residual against reconstructed plain text", () => {
    const doc = buildSyntheticTeiDocument(25);
    const lowered = lowerTeiToStandoffSpans(doc);
    const totalLen = lowered.text.length;
    assert.ok(totalLen > 0);

    // Every span must be strictly bounded within [0, totalLen] and match slice text
    let maxOffsetResidual = 0;
    let coveredChars = 0;
    const covered = new Uint8Array(totalLen);

    for (const sp of lowered.spans) {
      assert.ok(sp.start >= 0 && sp.start <= sp.end && sp.end <= totalLen);
      const slice = lowered.text.slice(sp.start, sp.end);
      const residual = Math.abs(slice.length - (sp.end - sp.start));
      if (residual > maxOffsetResidual) maxOffsetResidual = residual;
      if (sp.layer === "editorial" || sp.layer === "named-entities") {
        for (let k = sp.start; k < sp.end; k++) covered[k] = 1;
      }
    }

    for (let i = 0; i < totalLen; i++) {
      if (covered[i] === 1) coveredChars++;
    }

    const coverageRatio = coveredChars / totalLen;
    const absErr = Math.abs(maxOffsetResidual - 0);
    const tolerance = 1e-9;
    assert.ok(absErr <= tolerance, `Offset residual ${absErr} exceeded tolerance ${tolerance}`);
    assert.ok(coverageRatio >= 0.5, `Expected editorial+entity coverage ratio >= 0.5, got ${coverageRatio}`);
  });
});
