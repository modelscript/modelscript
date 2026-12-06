// SPDX-License-Identifier: AGPL-3.0-or-later

import { PolyglotTransformer } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTeiTggTransformer, teiPolyglotConfig, teiTggPlan, teiTggRules } from "../src/tgg/index.js";

describe("TEI Bidirectional TGG Synchronizers (@modelscript/tei)", () => {
  it("compiles all 6 TEI <-> CIDOC-CRM and TEI <-> IIIF rules cleanly", () => {
    assert.equal(teiTggRules.length, 6);
    assert.equal(teiTggPlan.rules.length, 6);
    assert.deepEqual(teiPolyglotConfig.languages, ["cidoc-crm", "iiif"]);

    const expectedNames = [
      "TeiPersonToCrmPerson",
      "TeiPlaceToCrmPlace",
      "TeiDateToCrmTimeSpan",
      "TeiWitnessToCrmObject",
      "TeiPageBreakToIiifCanvas",
      "TeiZoneToIiifAnnotation",
    ];
    assert.deepEqual(
      teiTggPlan.rules.map((r) => r.ruleName),
      expectedNames,
    );

    assert.equal(teiTggPlan.cpaReport.hasConflicts, false);
    assert.equal(teiTggPlan.losslessnessReport.isFullyLossless, true);
    assert.equal(teiTggPlan.losslessnessReport.leakedRuleCount, 0);
  });

  it("carries accurate forward and backward direction metadata for CIDOC-CRM and IIIF targets", () => {
    const byName = new Map(teiTggPlan.rules.map((r) => [r.ruleName, r]));

    const crmRuleNames = [
      "TeiPersonToCrmPerson",
      "TeiPlaceToCrmPlace",
      "TeiDateToCrmTimeSpan",
      "TeiWitnessToCrmObject",
    ];
    for (const name of crmRuleNames) {
      const rule = byName.get(name);
      assert.ok(rule, `Missing compiled rule ${name}`);
      assert.equal(rule.sourceLang, "tei");
      assert.equal(rule.targetLang, "cidoc-crm");
      assert.equal(rule.relation, "aligned");
      assert.ok(rule.identityKeys.length >= 1, `Expected identityKeys on ${name}`);
    }

    for (const name of ["TeiPageBreakToIiifCanvas", "TeiZoneToIiifAnnotation"]) {
      const rule = byName.get(name);
      assert.ok(rule, `Missing compiled rule ${name}`);
      assert.equal(rule.sourceLang, "tei");
      assert.equal(rule.targetLang, "iiif");
      assert.equal(rule.relation, "aligned");
      assert.ok(rule.identityKeys.length >= 1, `Expected identityKeys on ${name}`);
    }

    assert.equal(byName.get("TeiPersonToCrmPerson")?.sourceNodeType, "TeiPersName");
    assert.equal(byName.get("TeiPersonToCrmPerson")?.targetNodeType, "CrmE21Person");
    assert.equal(byName.get("TeiPlaceToCrmPlace")?.sourceNodeType, "TeiPlaceName");
    assert.equal(byName.get("TeiPlaceToCrmPlace")?.targetNodeType, "CrmE53Place");
    assert.equal(byName.get("TeiDateToCrmTimeSpan")?.sourceNodeType, "TeiDate");
    assert.equal(byName.get("TeiDateToCrmTimeSpan")?.targetNodeType, "CrmE52TimeSpan");
    assert.equal(byName.get("TeiWitnessToCrmObject")?.sourceNodeType, "TeiWitness");
    assert.equal(byName.get("TeiWitnessToCrmObject")?.targetNodeType, "CrmE22Object");
    assert.equal(byName.get("TeiPageBreakToIiifCanvas")?.sourceNodeType, "TeiPb");
    assert.equal(byName.get("TeiPageBreakToIiifCanvas")?.targetNodeType, "IiifCanvas");
    assert.equal(byName.get("TeiZoneToIiifAnnotation")?.sourceNodeType, "TeiZone");
    assert.equal(byName.get("TeiZoneToIiifAnnotation")?.targetNodeType, "IiifAnnotation");
  });

  it("instantiates PolyglotTransformer and evaluates TEI <-> CIDOC-CRM and TEI <-> IIIF round-trips", () => {
    const transformer = createTeiTggTransformer();
    assert.ok(transformer instanceof PolyglotTransformer);
    assert.equal(transformer.compiledPlan?.rules.length, 6);

    // Forward: TEI <persName> -> CIDOC-CRM E21_Person
    const fwdPerson = transformer.evaluateRuleForward(
      {
        name: "davinci",
        kind: "TeiPersName",
        properties: {
          id: "davinci",
          label: "Leonardo da Vinci",
          ref: "#davinci",
          role: "artist",
        },
      },
      "cidoc-crm",
      "person:davinci",
    );
    assert.ok(fwdPerson, "Expected forward match for TeiPersName");
    assert.equal(fwdPerson.matchedRule.rule.name, "TeiPersonToCrmPerson");
    assert.equal(fwdPerson.targetNode.kind, "CrmE21Person");
    assert.equal(fwdPerson.targetNode["className"], "E21_Person");
    assert.equal(fwdPerson.targetNode["id"], "urn:tei:person/davinci");
    assert.equal(fwdPerson.targetNode["label"], "Leonardo da Vinci");

    // Backward: CIDOC-CRM E21_Person -> TEI <persName> (with shadow complement restoration)
    const bwdPerson = transformer.evaluateRuleBackward(
      {
        name: "urn:tei:person/davinci",
        kind: "CrmE21Person",
        properties: {
          id: "urn:tei:person/davinci",
          className: "E21_Person",
          label: "Leonardo da Vinci",
        },
      },
      "tei",
      { threadId: "person:davinci" },
    );
    assert.ok(bwdPerson, "Expected backward match for CrmE21Person");
    assert.equal(bwdPerson.matchedRule.rule.name, "TeiPersonToCrmPerson");
    assert.equal(bwdPerson.sourceNode.kind, "TeiPersName");
    assert.equal(bwdPerson.sourceNode["id"], "davinci");
    assert.equal(bwdPerson.sourceNode["label"], "Leonardo da Vinci");
    assert.equal(bwdPerson.complement["role"], "artist");

    // Forward & Backward: TEI <pb> <-> IIIF Canvas
    const fwdCanvas = transformer.evaluateRuleForward(
      {
        name: "pb-1r",
        kind: "TeiPb",
        properties: {
          n: "1r",
          facs: "https://example.org/iiif/canvas/1r",
          xmlId: "pb-1r",
          width: 1200,
        },
      },
      "iiif",
      "pb:1r",
    );
    assert.ok(fwdCanvas, "Expected forward match for TeiPb");
    assert.equal(fwdCanvas.matchedRule.rule.name, "TeiPageBreakToIiifCanvas");
    assert.equal(fwdCanvas.targetNode.kind, "IiifCanvas");
    assert.equal(fwdCanvas.targetNode["id"], "https://example.org/iiif/canvas/1r");
    assert.equal(fwdCanvas.targetNode["label"], "1r");

    const bwdPb = transformer.evaluateRuleBackward(
      {
        name: "https://example.org/iiif/canvas/1r",
        kind: "IiifCanvas",
        properties: {
          id: "https://example.org/iiif/canvas/1r",
          label: "1r",
        },
      },
      "tei",
      { threadId: "pb:1r" },
    );
    assert.ok(bwdPb, "Expected backward match for IiifCanvas");
    assert.equal(bwdPb.matchedRule.rule.name, "TeiPageBreakToIiifCanvas");
    assert.equal(bwdPb.sourceNode.kind, "TeiPb");
    assert.equal(bwdPb.sourceNode["n"], "1r");
    assert.equal(bwdPb.sourceNode["facs"], "https://example.org/iiif/canvas/1r");
  });
});
