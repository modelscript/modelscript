// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractElanStructure,
  lintElanDocument,
  lintElanSource,
  parseElanXml,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("ELAN Annotation Format (@modelscript/elan)", () => {
  it("parses valid sample-dialogue.eaf with zero diagnostics", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../examples/sample-dialogue.eaf"), "utf-8");
    const tree = parser.parse(source);
    const diags = lintElanDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
    assert.deepEqual(diags, [], `Expected zero diagnostics, got: ${JSON.stringify(diags)}`);

    const { timeSlots, tiers } = extractElanStructure(parseElanXml(source));
    assert.equal(timeSlots.size, 4);
    assert.equal(tiers.length, 2);
    assert.equal(tiers[0]?.annotations.length, 2);
  });

  it("detects undefined time slots, inverted time intervals, missing parent tier, and duplicate IDs", () => {
    const brokenEaf = `<?xml version="1.0" encoding="UTF-8"?>
<ANNOTATION_DOCUMENT FORMAT="3.0" VERSION="3.0">
  <HEADER TIME_UNITS="milliseconds"/>
  <TIME_ORDER>
    <TIME_SLOT TIME_SLOT_ID="ts1" TIME_VALUE="2000"/>
    <TIME_SLOT TIME_SLOT_ID="ts2" TIME_VALUE="500"/>
    <TIME_SLOT TIME_SLOT_ID="ts2" TIME_VALUE="900"/>
  </TIME_ORDER>
  <TIER LINGUISTIC_TYPE_REF="default" TIER_ID="T1">
    <ANNOTATION>
      <ALIGNABLE_ANNOTATION ANNOTATION_ID="a1" TIME_SLOT_REF1="ts1" TIME_SLOT_REF2="ts2">
        <ANNOTATION_VALUE>Inverted interval</ANNOTATION_VALUE>
      </ALIGNABLE_ANNOTATION>
    </ANNOTATION>
    <ANNOTATION>
      <ALIGNABLE_ANNOTATION ANNOTATION_ID="a1" TIME_SLOT_REF1="ts1" TIME_SLOT_REF2="ts_missing">
        <ANNOTATION_VALUE>Undefined slot and duplicate annotation ID</ANNOTATION_VALUE>
      </ALIGNABLE_ANNOTATION>
    </ANNOTATION>
  </TIER>
  <TIER LINGUISTIC_TYPE_REF="gloss" PARENT_REF="NonExistentParent" TIER_ID="T2">
    <ANNOTATION>
      <REF_ANNOTATION ANNOTATION_ID="a3" ANNOTATION_REF="a_missing">
        <ANNOTATION_VALUE>Orphan ref</ANNOTATION_VALUE>
      </REF_ANNOTATION>
    </ANNOTATION>
  </TIER>
</ANNOTATION_DOCUMENT>`;

    const tree = parser.parse(brokenEaf);
    const cstDiags = lintElanDocument(tree.rootNode as unknown as GenericSyntaxNode, brokenEaf);
    const srcDiags = lintElanSource(brokenEaf);

    for (const diags of [cstDiags, srcDiags]) {
      assert.ok(
        diags.some((d) => d.code === "ELAN4001"),
        "Expected duplicate TIME_SLOT_ID (ELAN4001)",
      );
      assert.ok(
        diags.some((d) => d.code === "ELAN4002"),
        "Expected duplicate ANNOTATION_ID (ELAN4002)",
      );
      assert.ok(
        diags.some((d) => d.code === "ELAN3001"),
        "Expected inverted time interval (ELAN3001)",
      );
      assert.ok(
        diags.some((d) => d.code === "ELAN2001"),
        "Expected undefined time slot (ELAN2001)",
      );
      assert.ok(
        diags.some((d) => d.code === "ELAN2002"),
        "Expected missing PARENT_REF tier (ELAN2002)",
      );
      assert.ok(
        diags.some((d) => d.code === "ELAN2003"),
        "Expected undefined ANNOTATION_REF (ELAN2003)",
      );
    }
  });
});
