// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  RATIONAL_ZERO,
  addRational,
  compileMeiDocument,
  lintMeiDocument,
  mulRational,
  parseMeiDuration,
  rational,
  type MeiSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

function buildPolyphonicScore(measureCount: number): string {
  const measures = Array.from({ length: measureCount }, (_, i) => {
    const n = i + 1;
    const pA = i % 2 === 0 ? "e" : "c";
    const pB = i % 2 === 0 ? "c" : "e";
    return `<measure n="${n}">
      <staff n="1"><layer n="1"><note pname="${pA}" oct="5" dur="4" dots="1"/><note pname="d" oct="5" dur="8"/><note pname="c" oct="5" dur="2"/></layer></staff>
      <staff n="2"><layer n="1"><note pname="${pB}" oct="3" dur="2"/><note pname="g" oct="3" dur="2"/></layer></staff>
    </measure>`;
  }).join("\n");

  return `<mei><meiHead><fileDesc><titleStmt><title>Benchmark Score</title></titleStmt></fileDesc></meiHead>
<music><body><mdiv><score>
  <scoreDef meter.count="4" meter.unit="4"><staffGrp><staffDef n="1"/><staffDef n="2"/></staffGrp></scoreDef>
  <section>${measures}</section>
</score></mdiv></body></music></mei>`;
}

describe("MEI Throughput Benchmark & Exact Rational Residual Verification (@modelscript/mei)", () => {
  it("parses, lints, and compiles 24-measure polyphonic scores within throughput budget", () => {
    const score = buildPolyphonicScore(24);
    const iterations = 15;
    const t0 = performance.now();

    for (let i = 0; i < iterations; i++) {
      const tree = parser.parse(score);
      const diags = lintMeiDocument(tree.rootNode as unknown as MeiSyntaxNode, score);
      assert.equal(diags.length, 0);
      const compiled = compileMeiDocument(score);
      assert.equal(compiled.measureCount, 24);
    }

    const perScoreMs = (performance.now() - t0) / iterations;
    assert.ok(perScoreMs < 250, `Expected <= 250ms per 24-measure score, got ${perScoreMs.toFixed(2)}ms`);
  });

  it("achieves exact rational residual === 0 across dotted, tuplet, and compound-meter decompositions", () => {
    // Compare exact BigInt/GCD rational arithmetic vs naive IEEE-754 float drift on triplets
    const tripletEighth = mulRational(parseMeiDuration("8")!, rational(2, 3)); // 1/12
    let sum = RATIONAL_ZERO;
    for (let i = 0; i < 12; i++) {
      sum = addRational(sum, tripletEighth);
    }
    const target = rational(1, 1);
    const rationalResidual = Math.abs(sum.num * target.den - target.num * sum.den);
    const tolerance = 0;
    assert.ok(rationalResidual <= tolerance, `Expected exact rational residual === 0, got ${rationalResidual}`);

    // Verify complex 7/8 measure decomposition: 4.. (3/8 + 1/16? wait: 4. = 3/8, 8. = 3/16, 16 = 1/16, 4 = 1/4 => 14/16 = 7/8)
    const parts = [
      parseMeiDuration("4", "1")!, // 3/8 = 6/16
      parseMeiDuration("8", "1")!, // 3/16
      parseMeiDuration("16")!, // 1/16
      parseMeiDuration("4")!, // 1/4 = 4/16
    ];
    const total = parts.reduce(addRational, RATIONAL_ZERO);
    const expected = rational(7, 8);
    const absErr = Math.abs(total.num / total.den - expected.num / expected.den);
    assert.equal(total.num, 7);
    assert.equal(total.den, 8);
    assert.ok(absErr <= 0, `Expected zero residual, got ${absErr}`);
  });
});
