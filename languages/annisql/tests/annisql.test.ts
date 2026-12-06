// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  executeAnnisQuery,
  lintAnnisqlDocument,
  lintAnnisqlSource,
  type AnnisSpanRecord,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("ANNIS Query Language (@modelscript/annisql)", () => {
  it("parses and validates syntax-relations.aql cleanly with zero diagnostics", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../examples/syntax-relations.aql"), "utf-8");
    const tree = parser.parse(source);
    const diags = lintAnnisqlDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
    assert.deepEqual(diags, [], `Expected zero diagnostics, got: ${JSON.stringify(diags)}`);
  });

  it("detects undefined #N node ref, invalid regex literal, and empty query", () => {
    const undefRef = 'tok="fox" & pos="NN" & #1 . #3';
    const uTree = parser.parse(undefRef);
    assert.ok(
      lintAnnisqlDocument(uTree.rootNode as unknown as GenericSyntaxNode, undefRef).some((d) => d.code === "AQL2001"),
      "Expected AQL2001 undefined node ref",
    );

    const badRegex = "pos=/[unclosed/";
    const rTree = parser.parse(badRegex);
    assert.ok(
      lintAnnisqlDocument(rTree.rootNode as unknown as GenericSyntaxNode, badRegex).some((d) => d.code === "AQL3001"),
      "Expected AQL3001 invalid regex",
    );

    const emptySrc = "  // comment only\n";
    const eTree = parser.parse(emptySrc);
    assert.ok(
      lintAnnisqlDocument(eTree.rootNode as unknown as GenericSyntaxNode, emptySrc).some((d) => d.code === "AQL2002"),
      "Expected AQL2002 empty query",
    );
    assert.ok(lintAnnisqlSource(emptySrc).some((d) => d.code === "AQL2002"));
  });

  it("executes AQL queries across precedence, dominance, overlap, inclusion, identity, and pointing edges", () => {
    const spans: AnnisSpanRecord[] = [
      { id: "np1", start: 0, end: 2, attrs: { cat: "NP" }, children: ["t1", "t2"] },
      { id: "t1", start: 0, end: 1, attrs: { tok: "the", pos: "DET" }, parentId: "np1" },
      {
        id: "t2",
        start: 1,
        end: 2,
        attrs: { tok: "fox", pos: "NN" },
        parentId: "np1",
        edges: [{ type: "dep", targetId: "t3", label: "nsubj" }],
      },
      { id: "lemma2", start: 1, end: 2, attrs: { lemma: "fox" } },
      { id: "chunk1", start: 0, end: 3, attrs: { chunk: "B-S" } },
      { id: "t3", start: 2, end: 3, attrs: { tok: "runs", pos: "VBZ" } },
    ];

    const domPrec = executeAnnisQuery(
      'cat="NP" & pos="DET" & tok="fox", pos=/N.*/ & #1 > #2 & #1 > #3 & #2 . #3',
      spans,
    );
    assert.equal(domPrec.length, 1);
    assert.equal(domPrec[0]?.bindings[1]?.id, "np1");
    assert.equal(domPrec[0]?.bindings[2]?.id, "t1");
    assert.equal(domPrec[0]?.bindings[3]?.id, "t2");

    const identical = executeAnnisQuery('tok="fox" & lemma="fox" & #1 _=_ #2', spans);
    assert.equal(identical.length, 1);
    assert.equal(identical[0]?.bindings[1]?.id, "t2");
    assert.equal(identical[0]?.bindings[2]?.id, "lemma2");

    const overlapInc = executeAnnisQuery('chunk="B-S" & cat="NP" & tok="runs" & #1 _i_ #2 & #1 _o_ #3', spans);
    assert.equal(overlapInc.length, 1);
    assert.equal(overlapInc[0]?.bindings[1]?.id, "chunk1");

    const pointing = executeAnnisQuery('pos="NN" & pos="VBZ" & #1 ->dep[label="nsubj"] #2', spans);
    assert.equal(pointing.length, 1);
    assert.equal(pointing[0]?.bindings[1]?.id, "t2");
    assert.equal(pointing[0]?.bindings[2]?.id, "t3");
  });
});
