// SPDX-License-Identifier: AGPL-3.0-or-later

import { PolyglotTransformer } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLpfTggTransformer, lpfPolyglotConfig, lpfTggPlan, lpfTggRules } from "../src/index.js";

describe("LPF Bidirectional TGG Synchronizers (@modelscript/lpf)", () => {
  it("compiles all 3 LPF <-> CIDOC-CRM rules cleanly without CPA conflicts or information loss", () => {
    assert.equal(lpfTggRules.length, 3);
    assert.equal(lpfTggPlan.rules.length, 3);
    assert.deepEqual(lpfPolyglotConfig.languages, ["cidoc-crm"]);

    const expectedNames = ["LpfFeatureToCrmPlace", "LpfTimespanToCrmTimeSpan", "LpfNameToCrmAppellation"];
    assert.deepEqual(
      lpfTggPlan.rules.map((r) => r.ruleName),
      expectedNames,
    );

    assert.equal(lpfTggPlan.cpaReport.hasConflicts, false);
    assert.equal(lpfTggPlan.losslessnessReport.isFullyLossless, true);
    assert.equal(lpfTggPlan.losslessnessReport.leakedRuleCount, 0);
  });

  it("carries accurate forward and backward direction metadata and node types", () => {
    const byName = new Map(lpfTggPlan.rules.map((r) => [r.ruleName, r]));

    for (const name of ["LpfFeatureToCrmPlace", "LpfTimespanToCrmTimeSpan", "LpfNameToCrmAppellation"]) {
      const rule = byName.get(name);
      assert.ok(rule, `Missing compiled rule ${name}`);
      assert.equal(rule.sourceLang, "lpf");
      assert.equal(rule.targetLang, "cidoc-crm");
      assert.equal(rule.relation, "aligned");
      assert.ok(rule.identityKeys.length >= 1, `Expected identityKeys on ${name}`);
    }

    assert.equal(byName.get("LpfFeatureToCrmPlace")?.sourceNodeType, "LpfFeature");
    assert.equal(byName.get("LpfFeatureToCrmPlace")?.targetNodeType, "CrmE53Place");
    assert.equal(byName.get("LpfTimespanToCrmTimeSpan")?.sourceNodeType, "LpfTimespan");
    assert.equal(byName.get("LpfTimespanToCrmTimeSpan")?.targetNodeType, "CrmE52TimeSpan");
    assert.equal(byName.get("LpfNameToCrmAppellation")?.sourceNodeType, "LpfName");
    assert.equal(byName.get("LpfNameToCrmAppellation")?.targetNodeType, "CrmE41Appellation");
  });

  it("evaluates LPF <-> CIDOC-CRM place, time-span, and appellation round-trips with shadow complements", () => {
    const transformer = createLpfTggTransformer();
    assert.ok(transformer instanceof PolyglotTransformer);
    assert.equal(transformer.compiledPlan?.rules.length, 3);

    // 1. LPF Feature <-> CIDOC-CRM E53_Place
    const fwdPlace = transformer.evaluateRuleForward(
      {
        name: "pleiades-520998",
        kind: "LpfFeature",
        properties: {
          id: "https://pleiades.stoa.org/places/520998",
          title: "Constantinople",
          geometry: "POINT(28.9784 41.0082)",
          ccodes: ["TR"],
        },
      },
      "cidoc-crm",
      "place:520998",
    );
    assert.ok(fwdPlace, "Expected forward match for LpfFeature");
    assert.equal(fwdPlace.matchedRule.rule.name, "LpfFeatureToCrmPlace");
    assert.equal(fwdPlace.targetNode.kind, "CrmE53Place");
    assert.equal(fwdPlace.targetNode["id"], "urn:lpf:place/https://pleiades.stoa.org/places/520998");
    assert.equal(fwdPlace.targetNode["className"], "E53_Place");
    assert.equal(fwdPlace.targetNode["label"], "Constantinople");

    const bwdPlace = transformer.evaluateRuleBackward(
      {
        name: "urn:lpf:place/https://pleiades.stoa.org/places/520998",
        kind: "CrmE53Place",
        properties: {
          id: "urn:lpf:place/https://pleiades.stoa.org/places/520998",
          className: "E53_Place",
          label: "Constantinople",
          geometry: "POINT(28.9784 41.0082)",
        },
      },
      "lpf",
      { threadId: "place:520998" },
    );
    assert.ok(bwdPlace, "Expected backward match for CrmE53Place");
    assert.equal(bwdPlace.matchedRule.rule.name, "LpfFeatureToCrmPlace");
    assert.equal(bwdPlace.sourceNode.kind, "LpfFeature");
    assert.equal(bwdPlace.sourceNode["id"], "https://pleiades.stoa.org/places/520998");
    assert.equal(bwdPlace.sourceNode["title"], "Constantinople");
    assert.deepEqual(bwdPlace.complement["ccodes"], ["TR"]);

    // 2. LPF Timespan <-> CIDOC-CRM E52_Time-Span
    const fwdSpan = transformer.evaluateRuleForward(
      {
        name: "ts-520998",
        kind: "LpfTimespan",
        properties: {
          id: "ts-520998",
          start: "-0657",
          end: "2026",
          label: "Byzantium to Istanbul",
          certainty: "certain",
        },
      },
      "cidoc-crm",
      "span:520998",
    );
    assert.ok(fwdSpan, "Expected forward match for LpfTimespan");
    assert.equal(fwdSpan.matchedRule.rule.name, "LpfTimespanToCrmTimeSpan");
    assert.equal(fwdSpan.targetNode.kind, "CrmE52TimeSpan");
    assert.equal(fwdSpan.targetNode["id"], "urn:lpf:timespan/ts-520998");
    assert.equal(fwdSpan.targetNode["className"], "E52_Time-Span");
    assert.equal(fwdSpan.targetNode["beginOfTheBegin"], "-0657");
    assert.equal(fwdSpan.targetNode["endOfTheEnd"], "2026");

    const bwdSpan = transformer.evaluateRuleBackward(
      {
        name: "urn:lpf:timespan/ts-520998",
        kind: "CrmE52TimeSpan",
        properties: {
          id: "urn:lpf:timespan/ts-520998",
          className: "E52_Time-Span",
          beginOfTheBegin: "-0657",
          endOfTheEnd: "2026",
          label: "Byzantium to Istanbul",
        },
      },
      "lpf",
      { threadId: "span:520998" },
    );
    assert.ok(bwdSpan, "Expected backward match for CrmE52TimeSpan");
    assert.equal(bwdSpan.sourceNode["start"], "-0657");
    assert.equal(bwdSpan.sourceNode["end"], "2026");
    assert.equal(bwdSpan.complement["certainty"], "certain");

    // 3. LPF Name <-> CIDOC-CRM E41_Appellation
    const fwdName = transformer.evaluateRuleForward(
      {
        name: "byzantium",
        kind: "LpfName",
        properties: {
          id: "name-byzantium",
          toponym: "Byzantium",
          lang: "grc",
          transliteration: "Byzántion",
        },
      },
      "cidoc-crm",
      "name:byzantium",
    );
    assert.ok(fwdName, "Expected forward match for LpfName");
    assert.equal(fwdName.matchedRule.rule.name, "LpfNameToCrmAppellation");
    assert.equal(fwdName.targetNode.kind, "CrmE41Appellation");
    assert.equal(fwdName.targetNode["id"], "urn:lpf:appellation/name-byzantium");
    assert.equal(fwdName.targetNode["className"], "E41_Appellation");
    assert.equal(fwdName.targetNode["label"], "Byzantium");
    assert.equal(fwdName.targetNode["language"], "grc");

    const bwdName = transformer.evaluateRuleBackward(
      {
        name: "urn:lpf:appellation/name-byzantium",
        kind: "CrmE41Appellation",
        properties: {
          id: "urn:lpf:appellation/name-byzantium",
          className: "E41_Appellation",
          label: "Byzantium",
          language: "grc",
        },
      },
      "lpf",
      { threadId: "name:byzantium" },
    );
    assert.ok(bwdName, "Expected backward match for CrmE41Appellation");
    assert.equal(bwdName.sourceNode["toponym"], "Byzantium");
    assert.equal(bwdName.sourceNode["lang"], "grc");
    assert.equal(bwdName.complement["transliteration"], "Byzántion");
  });
});
