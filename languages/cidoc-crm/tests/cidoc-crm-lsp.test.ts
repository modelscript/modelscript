// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getCidocCrmCompletions,
  getCidocCrmDefinition,
  getCidocCrmDocumentSymbols,
  getCidocCrmHover,
} from "../src/index.js";

const SAMPLE_CRM = `prefix crm: <http://www.cidoc-crm.org/cidoc-crm/>;
timespan ts_creation edtf "1503/1519";

entity leonardo : E21_Person {
  label: "Leonardo da Vinci";
}

entity prod_mona : E12_Production {
  label: "Painting of Mona Lisa";
  timespan: ts_creation;
}

triple prod_mona P14_carried_out_by leonardo;`;

describe("CIDOC-CRM LSP Services (@modelscript/cidoc-crm)", () => {
  it("extracts document symbols for prefixes, timespans, entities, and triples", () => {
    const syms = getCidocCrmDocumentSymbols(SAMPLE_CRM);
    assert.equal(syms.length, 5);
    assert.equal(syms[0]!.name, "prefix crm");
    assert.equal(syms[1]!.name, "ts_creation");
    assert.equal(syms[2]!.name, "leonardo");
    assert.equal(syms[3]!.name, "prod_mona");
    assert.ok(syms[3]!.children && syms[3]!.children.length === 2);
    assert.deepEqual(getCidocCrmDocumentSymbols(""), []);
  });

  it("provides hover for CRM classes, CRM properties, entities, and timespans", () => {
    const lines = SAMPLE_CRM.split("\n");
    const classLine = lines.findIndex((l) => l.includes("E21_Person"));
    const classCol = lines[classLine]!.indexOf("E21_Person") + 2;
    const clsHover = getCidocCrmHover(SAMPLE_CRM, { line: classLine, character: classCol });
    assert.ok(clsHover);
    assert.equal(clsHover.contents.kind, "markdown");
    assert.ok(clsHover.contents.value.includes("Person"));
    assert.ok(clsHover.contents.value.includes("E39_Actor"));

    const tripleLine = lines.findIndex((l) => l.includes("P14_carried_out_by"));
    const propCol = lines[tripleLine]!.indexOf("P14_carried_out_by") + 4;
    const propHover = getCidocCrmHover(SAMPLE_CRM, { line: tripleLine, character: propCol });
    assert.ok(propHover);
    assert.ok(propHover.contents.value.includes("E7_Activity"));
    assert.ok(propHover.contents.value.includes("E39_Actor"));

    const leoCol = lines[tripleLine]!.indexOf("leonardo") + 2;
    const entHover = getCidocCrmHover(SAMPLE_CRM, { line: tripleLine, character: leoCol });
    assert.ok(entHover);
    assert.ok(entHover.contents.value.includes("Leonardo da Vinci"));
  });

  it("provides completions for CRM/LRMoo classes, properties, and declared entities", () => {
    const items = getCidocCrmCompletions(SAMPLE_CRM, { line: 0, character: 0 });
    assert.ok(items.some((i) => i.label === "E21_Person"));
    assert.ok(items.some((i) => i.label === "F1_Work"));
    assert.ok(items.some((i) => i.label === "P14_carried_out_by"));
    assert.ok(items.some((i) => i.label === "leonardo"));
    assert.ok(items.some((i) => i.label === "ts_creation"));
  });

  it("resolves go-to-definition for entities and timespans", () => {
    const lines = SAMPLE_CRM.split("\n");
    const tripleLine = lines.findIndex((l) => l.includes("P14_carried_out_by"));
    const leoCol = lines[tripleLine]!.indexOf("leonardo") + 2;
    const entLoc = getCidocCrmDefinition(SAMPLE_CRM, { line: tripleLine, character: leoCol });
    assert.ok(entLoc);
    assert.equal(
      entLoc.range.start.line,
      lines.findIndex((l) => l.includes("entity leonardo")),
    );

    const tsRefLine = lines.findIndex((l) => l.includes("timespan: ts_creation"));
    const tsCol = lines[tsRefLine]!.indexOf("ts_creation") + 2;
    const tsLoc = getCidocCrmDefinition(SAMPLE_CRM, { line: tsRefLine, character: tsCol });
    assert.ok(tsLoc);
    assert.equal(
      tsLoc.range.start.line,
      lines.findIndex((l) => l.includes("timespan ts_creation")),
    );
  });
});
