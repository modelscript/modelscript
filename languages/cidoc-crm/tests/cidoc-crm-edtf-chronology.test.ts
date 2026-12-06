// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isCrmSubclassOf,
  lookupCrmClass,
  lookupCrmProperty,
  normalizeCrmIdentifier,
  parseEdtfInterval,
} from "../src/index.js";

describe("CIDOC-CRM Registry Hierarchy & EDTF Interval Algebra (@modelscript/cidoc-crm)", () => {
  it("normalizes prefixed and unprefixed CIDOC-CRM / LRMoo identifiers", () => {
    assert.equal(normalizeCrmIdentifier("crm:E21_Person"), "E21_Person");
    assert.equal(normalizeCrmIdentifier("lrmoo:F1_Work"), "F1_Work");
    assert.equal(
      normalizeCrmIdentifier("<http://www.cidoc-crm.org/cidoc-crm/P14_carried_out_by>"),
      "P14_carried_out_by",
    );
    assert.ok(lookupCrmClass("crm:E12_Production"));
    assert.ok(lookupCrmProperty("lrmoo:R3_is_realised_in"));
  });

  it("evaluates reflexive and transitive subclass inheritance across CIDOC-CRM and LRMoo", () => {
    assert.equal(isCrmSubclassOf("E21_Person", "E21_Person"), true);
    assert.equal(isCrmSubclassOf("E21_Person", "E1_CRM_Entity"), true);
    assert.equal(isCrmSubclassOf("E12_Production", "E5_Event"), true);
    assert.equal(isCrmSubclassOf("F28_Expression_Creation", "E65_Creation"), true);
    assert.equal(isCrmSubclassOf("F28_Expression_Creation", "E7_Activity"), true);
    assert.equal(isCrmSubclassOf("E53_Place", "E39_Actor"), false);
  });

  it("parses open-ended, qualified, BCE, and leap-year EDTF expressions", () => {
    const openLeft = parseEdtfInterval("../1519");
    assert.ok(openLeft && openLeft.startKey < 0 && openLeft.endKey === 15191231);

    const openRight = parseEdtfInterval("1452/..");
    assert.ok(openRight && openRight.startKey === 14520101 && openRight.endKey > 99990000);

    const qualified = parseEdtfInterval("1480?/1492~");
    assert.deepEqual(qualified, { startKey: 14800101, endKey: 14921231, raw: "1480?/1492~" });

    const bceDay = parseEdtfInterval("-0044-03-15");
    assert.ok(bceDay && bceDay.startKey === bceDay.endKey);

    const leap2000 = parseEdtfInterval("2000-02-29");
    assert.deepEqual(leap2000, { startKey: 20000229, endKey: 20000229, raw: "2000-02-29" });
  });
});
