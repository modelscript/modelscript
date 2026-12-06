// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileConlluDocument } from "../src/compiler.js";
import { lintConlluDocument, lowerConlluToStandoffSpans, type ConlluSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

function buildSyntheticTreebank(sentenceCount: number): string {
  const blocks: string[] = [];
  for (let i = 1; i <= sentenceCount; i++) {
    blocks.push(
      [
        `# sent_id = bench-${i}`,
        `# text = The scholar read book_${i}.`,
        `1\tThe\tthe\tDET\tDT\tDefinite=Def\t2\tdet\t_\t_`,
        `2\tscholar\tscholar\tNOUN\tNN\tNumber=Sing\t3\tnsubj\t_\t_`,
        `3\tread\tread\tVERB\tVBD\tMood=Ind\t0\troot\t_\t_`,
        `4\tbook_${i}\tbook_${i}\tNOUN\tNN\tNumber=Sing\t3\tobj\t_\tSpaceAfter=No`,
        `5\t.\t.\tPUNCT\t.\t_\t3\tpunct\t_\t_`,
      ].join("\n"),
    );
  }
  return blocks.join("\n\n") + "\n";
}

describe("CoNLL-U Throughput Benchmark & Standoff Offset Tolerance (@modelscript/conllu)", () => {
  it("parses, lints, and compiles a 30-sentence UD treebank within throughput budget", () => {
    const corpus = buildSyntheticTreebank(30);
    const iterations = 15;
    const t0 = performance.now();

    for (let i = 0; i < iterations; i++) {
      const tree = parser.parse(corpus);
      const diags = lintConlluDocument(tree.rootNode as unknown as ConlluSyntaxNode, corpus);
      assert.equal(diags.length, 0);
      const compiled = compileConlluDocument(corpus);
      assert.equal(compiled.sentenceCount, 30);
    }

    const perRunMs = (performance.now() - t0) / iterations;
    assert.ok(perRunMs < 250, `Expected <= 250ms per 30-sentence treebank, got ${perRunMs.toFixed(2)}ms`);
  });

  it("maintains exact token surface-slice alignment and coverage ratio within zero residual tolerance", () => {
    const corpus = buildSyntheticTreebank(20);
    const standoff = lowerConlluToStandoffSpans(corpus);
    assert.equal(standoff.sentences.length, 20);

    let maxCharError = 0;
    let coveredChars = 0;
    const covered = new Uint8Array(standoff.text.length);

    for (const tok of standoff.tokens) {
      const sliced = standoff.text.slice(tok.start, tok.end);
      assert.equal(sliced, tok.form);
      const charErr = Math.abs(sliced.length - tok.form.length);
      if (charErr > maxCharError) maxCharError = charErr;
      for (let k = tok.start; k < tok.end; k++) covered[k] = 1;
    }

    for (let i = 0; i < covered.length; i++) {
      if (covered[i] === 1) coveredChars++;
    }

    const absErr = Math.abs(maxCharError - 0);
    const tolerance = 1e-9;
    assert.ok(absErr <= tolerance, `Token surface residual ${absErr} exceeded tolerance ${tolerance}`);

    const coverageRatio = coveredChars / standoff.text.length;
    assert.ok(coverageRatio >= 0.75, `Expected token coverage ratio >= 0.75, got ${coverageRatio}`);
  });
});
