// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  executeCqpQuery,
  lintCqpDocument,
  lintCqpSource,
  type CqpToken,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("Corpus Query Processor (@modelscript/cqp)", () => {
  it("parses and validates noun-phrases.cqp cleanly with zero diagnostics", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../examples/noun-phrases.cqp"), "utf-8");
    const tree = parser.parse(source);
    const diags = lintCqpDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
    assert.deepEqual(diags, [], `Expected zero diagnostics, got: ${JSON.stringify(diags)}`);
  });

  it("detects invalid regex, invalid quantifier bounds, unknown within tag, and empty query", () => {
    const invalidRegex = '[word="[unclosed"] within s;';
    const regexTree = parser.parse(invalidRegex);
    assert.ok(
      lintCqpDocument(regexTree.rootNode as unknown as GenericSyntaxNode, invalidRegex).some(
        (d) => d.code === "CQP3001",
      ),
      "Expected CQP3001 invalid regex",
    );

    const invalidBounds = '[pos="NOUN"]{4,2};';
    const boundsTree = parser.parse(invalidBounds);
    assert.ok(
      lintCqpDocument(boundsTree.rootNode as unknown as GenericSyntaxNode, invalidBounds).some(
        (d) => d.code === "CQP3002",
      ),
      "Expected CQP3002 invalid quantifier bounds",
    );

    const unknownWithin = '[pos="VERB"] within bogus_region;';
    const withinTree = parser.parse(unknownWithin);
    assert.ok(
      lintCqpDocument(withinTree.rootNode as unknown as GenericSyntaxNode, unknownWithin).some(
        (d) => d.code === "CQP2001",
      ),
      "Expected CQP2001 unknown within tag",
    );

    const emptySrc = "   # only comment\n";
    const emptyTree = parser.parse(emptySrc);
    assert.ok(
      lintCqpDocument(emptyTree.rootNode as unknown as GenericSyntaxNode, emptySrc).some((d) => d.code === "CQP2002"),
      "Expected CQP2002 empty query",
    );
    assert.ok(lintCqpSource(emptySrc).some((d) => d.code === "CQP2002"));
  });

  it("executes CQP queries with boolean ops, quantifiers, captures, and within boundaries", () => {
    const corpus: CqpToken[] = [
      { word: "The", pos: "DET", lemma: "the", s: 1 },
      { word: "quick", pos: "ADJ", lemma: "quick", s: 1 },
      { word: "brown", pos: "ADJ", lemma: "brown", s: 1 },
      { word: "fox", pos: "NOUN", lemma: "fox", s: 1 },
      { word: "jumps", pos: "VERB", lemma: "jump", s: 1 },
      { word: "old", pos: "ADJ", lemma: "old", s: 1 },
      { word: "oak", pos: "NOUN", lemma: "oak", s: 2 },
    ];

    const npMatches = executeCqpQuery(
      'd:[pos="DET"]? a:[pos="ADJ"]{1,2} h:[word!="fox" & (pos="NOUN" | pos="PROPN")] within s;',
      corpus,
    );
    // Notice "old" is in s=1 while "oak" is in s=2, so `within s` prevents matching across the sentence boundary;
    // "fox" is excluded by !word="fox" or word!="fox".
    assert.equal(npMatches.length, 0);

    const validNpMatches = executeCqpQuery(
      'd:[pos="DET"]? a:[pos="ADJ"]+ h:[pos="NOUN" & !word="oak"] within s;',
      corpus,
    );
    assert.equal(validNpMatches.length, 1);
    assert.equal(validNpMatches[0]?.start, 0);
    assert.equal(validNpMatches[0]?.end, 4);
    assert.deepEqual(
      validNpMatches[0]?.captures["d"]?.map((t) => t.word),
      ["The"],
    );
    assert.deepEqual(
      validNpMatches[0]?.captures["a"]?.map((t) => t.word),
      ["quick", "brown"],
    );
    assert.deepEqual(
      validNpMatches[0]?.captures["h"]?.map((t) => t.word),
      ["fox"],
    );
  });
});
