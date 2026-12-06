// SPDX-License-Identifier: AGPL-3.0-or-later

import { StandoffGraphArena, TextualCriticismOracle } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileConlluDocument } from "../src/compiler.js";
import { lowerConlluToStandoffSpans } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("CoNLL-U StandoffGraphArena Lowering & Oracle Integration (@modelscript/conllu)", () => {
  it("lowers CoNLL-U sentences, tokens, multiwords, and dependency edges into StandoffGraphArena", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/01-ud-english-sample/example.conllu"), "utf-8");
    const compiled = compileConlluDocument(sample);
    assert.deepEqual(compiled.diagnostics, []);

    const { standoff } = compiled;
    const arena = new StandoffGraphArena();
    arena.setText(standoff.text);

    const sentLayer = arena.internLayer("sentence");
    const tokenLayer = arena.internLayer("token");
    const mwtLayer = arena.internLayer("multiword");

    const sentKind = arena.internKind("Sentence");
    const mwtKind = arena.internKind("MWT");
    const depEdgeKind = arena.internKind("dependency");

    const sentSpanIds: number[] = [];
    for (const s of standoff.sentences) {
      sentSpanIds.push(arena.addSpan(sentLayer, sentKind, s.start, s.end));
    }

    const tokenSpanByKey = new Map<string, number>();
    for (const tok of standoff.tokens) {
      const uposKind = arena.internKind(tok.upos);
      const parentSentId = sentSpanIds[tok.sentenceIndex] ?? -1;
      const spanId = arena.addSpan(tokenLayer, uposKind, tok.start, tok.end, parentSentId);
      if (tok.numericId !== null) {
        tokenSpanByKey.set(`${tok.sentenceIndex}:${tok.numericId}`, spanId);
      }
    }

    for (const mwt of standoff.multiwords) {
      const parentSentId = sentSpanIds[mwt.sentenceIndex] ?? -1;
      arena.addSpan(mwtLayer, mwtKind, mwt.start, mwt.end, parentSentId);
    }

    for (const edge of standoff.dependencyEdges) {
      const depId = tokenSpanByKey.get(`${edge.sentenceIndex}:${edge.dependent}`);
      if (depId === undefined) continue;
      const headId =
        edge.head === 0 ? sentSpanIds[edge.sentenceIndex] : tokenSpanByKey.get(`${edge.sentenceIndex}:${edge.head}`);
      if (headId !== undefined) {
        arena.addEdge(depEdgeKind, headId, depId, edge.deprel);
      }
    }

    const stats = arena.stats();
    assert.equal(stats.spanCount, standoff.sentences.length + standoff.tokens.length + standoff.multiwords.length);
    assert.equal(stats.edgeCount, standoff.dependencyEdges.length);

    // Query overlapping spans covering the MWT "can't"
    const mwt0 = standoff.multiwords[0]!;
    const overlapping = arena.queryOverlappingSpans(mwt0.start, mwt0.end);
    assert.ok(overlapping.length >= 4, "Expected sentence + MWT + split tokens 'can' and \"n't\" overlapping");

    // Check edges from root verb 'buy' (token 4 in sentence 0)
    const buySpanId = tokenSpanByKey.get("0:4")!;
    const outEdges = arena.getEdgesFrom(buySpanId);
    assert.ok(outEdges.some((e) => e.label === "nsubj"));
    assert.ok(outEdges.some((e) => e.label === "obj"));
  });

  it("validates token standoff span bounds in TextualCriticismOracle", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/01-ud-english-sample/example.conllu"), "utf-8");
    const doc = lowerConlluToStandoffSpans(sample);
    const oracle = new TextualCriticismOracle();
    oracle.assertLiteral({ id: 1, predicate: "witness", args: ["UD_EN"] });

    let nextId = 2;
    for (const tok of doc.tokens) {
      oracle.assertLiteral({
        id: nextId++,
        predicate: "apparatusRef",
        args: [`tok-${tok.sentenceIndex}-${tok.id}`, "UD_EN", tok.start, tok.end, doc.text.length],
      });
    }
    assert.equal(oracle.checkSat().isSat, true);
  });
});
