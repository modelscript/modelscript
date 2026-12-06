// SPDX-License-Identifier: AGPL-3.0-or-later

import { PolyglotTransformer } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { conlluPolyglotConfig, conlluTggPlan, conlluTggRules, createConlluTggTransformer } from "../src/index.js";

describe("CoNLL-U Bidirectional TGG Synchronizers (@modelscript/conllu)", () => {
  it("compiles all 3 TEI <-> CoNLL-U rules cleanly without CPA conflicts or information loss", () => {
    assert.equal(conlluTggRules.length, 3);
    assert.equal(conlluTggPlan.rules.length, 3);
    assert.deepEqual(conlluPolyglotConfig.languages, ["tei", "conllu"]);

    const expectedNames = ["TeiSentenceToConlluSentence", "TeiWordToConlluToken", "TeiNamedEntityToConlluMisc"];
    assert.deepEqual(
      conlluTggPlan.rules.map((r) => r.ruleName),
      expectedNames,
    );

    assert.equal(conlluTggPlan.cpaReport.hasConflicts, false);
    assert.equal(conlluTggPlan.losslessnessReport.isFullyLossless, true);
    assert.equal(conlluTggPlan.losslessnessReport.leakedRuleCount, 0);
  });

  it("carries accurate forward and backward direction metadata and node types", () => {
    const byName = new Map(conlluTggPlan.rules.map((r) => [r.ruleName, r]));

    for (const name of ["TeiSentenceToConlluSentence", "TeiWordToConlluToken", "TeiNamedEntityToConlluMisc"]) {
      const rule = byName.get(name);
      assert.ok(rule, `Missing compiled rule ${name}`);
      assert.equal(rule.sourceLang, "tei");
      assert.equal(rule.targetLang, "conllu");
      assert.equal(rule.relation, "aligned");
      assert.ok(rule.identityKeys.length >= 1, `Expected identityKeys on ${name}`);
    }

    assert.equal(byName.get("TeiSentenceToConlluSentence")?.sourceNodeType, "TeiS");
    assert.equal(byName.get("TeiSentenceToConlluSentence")?.targetNodeType, "ConlluSentence");
    assert.equal(byName.get("TeiWordToConlluToken")?.sourceNodeType, "TeiW");
    assert.equal(byName.get("TeiWordToConlluToken")?.targetNodeType, "ConlluToken");
    assert.equal(byName.get("TeiNamedEntityToConlluMisc")?.sourceNodeType, "TeiName");
    assert.equal(byName.get("TeiNamedEntityToConlluMisc")?.targetNodeType, "ConlluMisc");
  });

  it("evaluates TEI <-> CoNLL-U sentence, token, and named-entity round-trips with shadow complements", () => {
    const transformer = createConlluTggTransformer();
    assert.ok(transformer instanceof PolyglotTransformer);
    assert.equal(transformer.compiledPlan?.rules.length, 3);

    // 1. Forward & Backward: TEI <s> <-> CoNLL-U Sentence
    const fwdSent = transformer.evaluateRuleForward(
      {
        name: "s1",
        kind: "TeiS",
        properties: {
          xmlId: "s1",
          text: "They can't buy books.",
          n: 1,
          lang: "en",
        },
      },
      "conllu",
      "sent:s1",
    );
    assert.ok(fwdSent, "Expected forward match for TeiS");
    assert.equal(fwdSent.matchedRule.rule.name, "TeiSentenceToConlluSentence");
    assert.equal(fwdSent.targetNode.kind, "ConlluSentence");
    assert.equal(fwdSent.targetNode["sentId"], "s1");
    assert.equal(fwdSent.targetNode["text"], "They can't buy books.");
    assert.equal(fwdSent.targetNode["sentenceIndex"], 1);

    const bwdSent = transformer.evaluateRuleBackward(
      {
        name: "s1",
        kind: "ConlluSentence",
        properties: {
          sentId: "s1",
          text: "They can't buy books.",
          sentenceIndex: 1,
        },
      },
      "tei",
      { threadId: "sent:s1" },
    );
    assert.ok(bwdSent, "Expected backward match for ConlluSentence");
    assert.equal(bwdSent.matchedRule.rule.name, "TeiSentenceToConlluSentence");
    assert.equal(bwdSent.sourceNode.kind, "TeiS");
    assert.equal(bwdSent.sourceNode["xmlId"], "s1");
    assert.equal(bwdSent.sourceNode["text"], "They can't buy books.");
    assert.equal(bwdSent.complement["lang"], "en");

    // 2. Forward & Backward: TEI <w> <-> CoNLL-U Token
    const fwdWord = transformer.evaluateRuleForward(
      {
        name: "w4",
        kind: "TeiW",
        properties: {
          xmlId: "4",
          form: "buy",
          lemma: "buy",
          pos: "VERB",
          msd: "VerbForm=Inf",
          norm: "buy",
        },
      },
      "conllu",
      "word:w4",
    );
    assert.ok(fwdWord, "Expected forward match for TeiW");
    assert.equal(fwdWord.matchedRule.rule.name, "TeiWordToConlluToken");
    assert.equal(fwdWord.targetNode.kind, "ConlluToken");
    assert.equal(fwdWord.targetNode["id"], "4");
    assert.equal(fwdWord.targetNode["form"], "buy");
    assert.equal(fwdWord.targetNode["lemma"], "buy");
    assert.equal(fwdWord.targetNode["upos"], "VERB");
    assert.equal(fwdWord.targetNode["feats"], "VerbForm=Inf");
    assert.equal(fwdWord.targetNode["deprel"], "dep");

    const bwdWord = transformer.evaluateRuleBackward(
      {
        name: "4",
        kind: "ConlluToken",
        properties: {
          id: "4",
          form: "buy",
          lemma: "buy",
          upos: "VERB",
          feats: "VerbForm=Inf",
          deprel: "root",
        },
      },
      "tei",
      { threadId: "word:w4" },
    );
    assert.ok(bwdWord, "Expected backward match for ConlluToken");
    assert.equal(bwdWord.matchedRule.rule.name, "TeiWordToConlluToken");
    assert.equal(bwdWord.sourceNode.kind, "TeiW");
    assert.equal(bwdWord.sourceNode["xmlId"], "4");
    assert.equal(bwdWord.sourceNode["pos"], "VERB");
    assert.equal(bwdWord.complement["norm"], "buy");

    // 3. Forward & Backward: TEI <name> <-> CoNLL-U Misc
    const fwdEntity = transformer.evaluateRuleForward(
      {
        name: "ne1",
        kind: "TeiName",
        properties: {
          xmlId: "ne1",
          type: "PER",
          ref: "#davinci",
          label: "Leonardo da Vinci",
          cert: "high",
        },
      },
      "conllu",
      "entity:ne1",
    );
    assert.ok(fwdEntity, "Expected forward match for TeiName");
    assert.equal(fwdEntity.matchedRule.rule.name, "TeiNamedEntityToConlluMisc");
    assert.equal(fwdEntity.targetNode.kind, "ConlluMisc");
    assert.equal(fwdEntity.targetNode["tokenId"], "ne1");
    assert.equal(fwdEntity.targetNode["ner"], "PER");
    assert.equal(fwdEntity.targetNode["miscKey"], "Entity");

    const bwdEntity = transformer.evaluateRuleBackward(
      {
        name: "ne1",
        kind: "ConlluMisc",
        properties: {
          tokenId: "ne1",
          ner: "PER",
          entityRef: "#davinci",
          label: "Leonardo da Vinci",
          miscKey: "Entity",
        },
      },
      "tei",
      { threadId: "entity:ne1" },
    );
    assert.ok(bwdEntity, "Expected backward match for ConlluMisc");
    assert.equal(bwdEntity.matchedRule.rule.name, "TeiNamedEntityToConlluMisc");
    assert.equal(bwdEntity.sourceNode.kind, "TeiName");
    assert.equal(bwdEntity.sourceNode["type"], "PER");
    assert.equal(bwdEntity.complement["cert"], "high");
  });
});
