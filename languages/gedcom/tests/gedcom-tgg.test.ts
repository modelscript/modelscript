// SPDX-License-Identifier: AGPL-3.0-or-later

import { PolyglotTransformer } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createGedcomTggTransformer, gedcomPolyglotConfig, gedcomTggPlan, gedcomTggRules } from "../src/index.js";

describe("GEDCOM Bidirectional TGG Synchronizers (@modelscript/gedcom)", () => {
  it("compiles all 4 GEDCOM <-> CIDOC-CRM rules cleanly without CPA conflicts or information loss", () => {
    assert.equal(gedcomTggRules.length, 4);
    assert.equal(gedcomTggPlan.rules.length, 4);
    assert.deepEqual(gedcomPolyglotConfig.languages, ["cidoc-crm"]);

    const expectedNames = [
      "GedcomIndiToCrmPerson",
      "GedcomBirthToCrmBirth",
      "GedcomDeathToCrmDeath",
      "GedcomFamilyToCrmGroup",
    ];
    assert.deepEqual(
      gedcomTggPlan.rules.map((r) => r.ruleName),
      expectedNames,
    );

    assert.equal(gedcomTggPlan.cpaReport.hasConflicts, false);
    assert.equal(gedcomTggPlan.losslessnessReport.isFullyLossless, true);
    assert.equal(gedcomTggPlan.losslessnessReport.leakedRuleCount, 0);
  });

  it("carries accurate forward and backward direction metadata and node types", () => {
    const byName = new Map(gedcomTggPlan.rules.map((r) => [r.ruleName, r]));

    for (const name of [
      "GedcomIndiToCrmPerson",
      "GedcomBirthToCrmBirth",
      "GedcomDeathToCrmDeath",
      "GedcomFamilyToCrmGroup",
    ]) {
      const rule = byName.get(name);
      assert.ok(rule, `Missing compiled rule ${name}`);
      assert.equal(rule.sourceLang, "gedcom");
      assert.equal(rule.targetLang, "cidoc-crm");
      assert.equal(rule.relation, "aligned");
      assert.ok(rule.identityKeys.length >= 1, `Expected identityKeys on ${name}`);
    }

    assert.equal(byName.get("GedcomIndiToCrmPerson")?.sourceNodeType, "GedcomIndi");
    assert.equal(byName.get("GedcomIndiToCrmPerson")?.targetNodeType, "CrmE21Person");
    assert.equal(byName.get("GedcomBirthToCrmBirth")?.sourceNodeType, "GedcomBirth");
    assert.equal(byName.get("GedcomBirthToCrmBirth")?.targetNodeType, "CrmE67Birth");
    assert.equal(byName.get("GedcomDeathToCrmDeath")?.sourceNodeType, "GedcomDeath");
    assert.equal(byName.get("GedcomDeathToCrmDeath")?.targetNodeType, "CrmE69Death");
    assert.equal(byName.get("GedcomFamilyToCrmGroup")?.sourceNodeType, "GedcomFamily");
    assert.equal(byName.get("GedcomFamilyToCrmGroup")?.targetNodeType, "CrmE74Group");
  });

  it("evaluates GEDCOM <-> CIDOC-CRM person, birth, death, and family round-trips with shadow complements", () => {
    const transformer = createGedcomTggTransformer();
    assert.ok(transformer instanceof PolyglotTransformer);
    assert.equal(transformer.compiledPlan?.rules.length, 4);

    // 1. INDI <-> E21_Person
    const fwdIndi = transformer.evaluateRuleForward(
      {
        name: "@I1@",
        kind: "GedcomIndi",
        properties: {
          xref: "@I1@",
          fullName: "Arthur /Pendelton/",
          sex: "M",
          fams: "@F1@",
        },
      },
      "cidoc-crm",
      "indi:@I1@",
    );
    assert.ok(fwdIndi, "Expected forward match for GedcomIndi");
    assert.equal(fwdIndi.matchedRule.rule.name, "GedcomIndiToCrmPerson");
    assert.equal(fwdIndi.targetNode.kind, "CrmE21Person");
    assert.equal(fwdIndi.targetNode["id"], "urn:gedcom:person/@I1@");
    assert.equal(fwdIndi.targetNode["className"], "E21_Person");
    assert.equal(fwdIndi.targetNode["label"], "Arthur /Pendelton/");
    assert.equal(fwdIndi.targetNode["gender"], "M");

    const bwdIndi = transformer.evaluateRuleBackward(
      {
        name: "urn:gedcom:person/@I1@",
        kind: "CrmE21Person",
        properties: {
          id: "urn:gedcom:person/@I1@",
          className: "E21_Person",
          label: "Arthur /Pendelton/",
          gender: "M",
        },
      },
      "gedcom",
      { threadId: "indi:@I1@" },
    );
    assert.ok(bwdIndi, "Expected backward match for CrmE21Person");
    assert.equal(bwdIndi.matchedRule.rule.name, "GedcomIndiToCrmPerson");
    assert.equal(bwdIndi.sourceNode.kind, "GedcomIndi");
    assert.equal(bwdIndi.sourceNode["xref"], "@I1@");
    assert.equal(bwdIndi.sourceNode["fullName"], "Arthur /Pendelton/");
    assert.equal(bwdIndi.complement["fams"], "@F1@");

    // 2. BIRT <-> E67_Birth
    const fwdBirth = transformer.evaluateRuleForward(
      {
        name: "birt-@I1@",
        kind: "GedcomBirth",
        properties: {
          id: "birt-@I1@",
          indiXref: "@I1@",
          date: "14 MAY 1920",
          place: "Manchester, England",
          sour: "@S1@",
        },
      },
      "cidoc-crm",
      "birth:@I1@",
    );
    assert.ok(fwdBirth, "Expected forward match for GedcomBirth");
    assert.equal(fwdBirth.matchedRule.rule.name, "GedcomBirthToCrmBirth");
    assert.equal(fwdBirth.targetNode.kind, "CrmE67Birth");
    assert.equal(fwdBirth.targetNode["id"], "urn:gedcom:birth/birt-@I1@");
    assert.equal(fwdBirth.targetNode["className"], "E67_Birth");
    assert.equal(fwdBirth.targetNode["timeSpan"], "14 MAY 1920");

    const bwdBirth = transformer.evaluateRuleBackward(
      {
        name: "urn:gedcom:birth/birt-@I1@",
        kind: "CrmE67Birth",
        properties: {
          id: "urn:gedcom:birth/birt-@I1@",
          className: "E67_Birth",
          broughtIntoLife: "@I1@",
          timeSpan: "14 MAY 1920",
          place: "Manchester, England",
        },
      },
      "gedcom",
      { threadId: "birth:@I1@" },
    );
    assert.ok(bwdBirth, "Expected backward match for CrmE67Birth");
    assert.equal(bwdBirth.sourceNode["date"], "14 MAY 1920");
    assert.equal(bwdBirth.complement["sour"], "@S1@");

    // 3. DEAT <-> E69_Death
    const fwdDeath = transformer.evaluateRuleForward(
      {
        name: "deat-@I1@",
        kind: "GedcomDeath",
        properties: {
          id: "deat-@I1@",
          indiXref: "@I1@",
          date: "20 NOV 1998",
          place: "London, England",
          age: "78y",
        },
      },
      "cidoc-crm",
      "death:@I1@",
    );
    assert.ok(fwdDeath, "Expected forward match for GedcomDeath");
    assert.equal(fwdDeath.matchedRule.rule.name, "GedcomDeathToCrmDeath");
    assert.equal(fwdDeath.targetNode.kind, "CrmE69Death");
    assert.equal(fwdDeath.targetNode["id"], "urn:gedcom:death/deat-@I1@");
    assert.equal(fwdDeath.targetNode["className"], "E69_Death");

    const bwdDeath = transformer.evaluateRuleBackward(
      {
        name: "urn:gedcom:death/deat-@I1@",
        kind: "CrmE69Death",
        properties: {
          id: "urn:gedcom:death/deat-@I1@",
          className: "E69_Death",
          wasDeathOf: "@I1@",
          timeSpan: "20 NOV 1998",
          place: "London, England",
        },
      },
      "gedcom",
      { threadId: "death:@I1@" },
    );
    assert.ok(bwdDeath, "Expected backward match for CrmE69Death");
    assert.equal(bwdDeath.sourceNode["date"], "20 NOV 1998");
    assert.equal(bwdDeath.complement["age"], "78y");

    // 4. FAM <-> E74_Group
    const fwdFam = transformer.evaluateRuleForward(
      {
        name: "@F1@",
        kind: "GedcomFamily",
        properties: {
          xref: "@F1@",
          husb: "@I1@",
          wife: "@I2@",
          children: ["@I3@"],
          marrDate: "10 JUN 1948",
        },
      },
      "cidoc-crm",
      "fam:@F1@",
    );
    assert.ok(fwdFam, "Expected forward match for GedcomFamily");
    assert.equal(fwdFam.matchedRule.rule.name, "GedcomFamilyToCrmGroup");
    assert.equal(fwdFam.targetNode.kind, "CrmE74Group");
    assert.equal(fwdFam.targetNode["id"], "urn:gedcom:family/@F1@");
    assert.equal(fwdFam.targetNode["className"], "E74_Group");
    assert.deepEqual(fwdFam.targetNode["members"], ["@I3@"]);

    const bwdFam = transformer.evaluateRuleBackward(
      {
        name: "urn:gedcom:family/@F1@",
        kind: "CrmE74Group",
        properties: {
          id: "urn:gedcom:family/@F1@",
          className: "E74_Group",
          husband: "@I1@",
          wife: "@I2@",
          members: ["@I3@"],
        },
      },
      "gedcom",
      { threadId: "fam:@F1@" },
    );
    assert.ok(bwdFam, "Expected backward match for CrmE74Group");
    assert.equal(bwdFam.sourceNode["xref"], "@F1@");
    assert.deepEqual(bwdFam.sourceNode["children"], ["@I3@"]);
    assert.equal(bwdFam.complement["marrDate"], "10 JUN 1948");
  });
});
