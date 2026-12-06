// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getCityGmlCompletions, getCityGmlDocumentSymbols, getCityGmlHover, validateCityGml } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");
const ROTUNDA_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "historic-rotunda.citygml"), "utf-8");

describe("@modelscript/citygml — LSP Services", () => {
  it("validates CityGML documents via validateCityGml", () => {
    const clean = validateCityGml(ROTUNDA_SOURCE, "historic-rotunda.citygml");
    assert.equal(clean.length, 0);

    const bad = validateCityGml(
      `<CityModel><Building><measuredHeight>-2</measuredHeight><lod9Solid><LinearRing><posList>0 0 0 1 1</posList></LinearRing></lod9Solid></Building></CityModel>`,
      "bad.citygml",
    );
    assert.ok(bad.some((d) => d.code === "CGM3002"));
    assert.ok(bad.some((d) => d.code === "CGM3001"));
    assert.ok(bad.some((d) => d.code === "CGM4002"));
  });

  it("extracts hierarchical HBIM document symbols via getCityGmlDocumentSymbols", () => {
    const symbols = getCityGmlDocumentSymbols(ROTUNDA_SOURCE, "historic-rotunda.citygml");
    assert.equal(symbols.length, 1);
    const root = symbols[0];
    assert.ok(root);
    assert.equal(root.name, "<CityModel>");

    const member = root.children?.find((c) => c.name === "<cityObjectMember>");
    assert.ok(member);
    const building = member.children?.find((c) => c.name === "<bldg:Building>");
    assert.ok(building);
    assert.ok(building.detail?.includes("#BLDG_ROTUNDA_01"));
    assert.ok(building.detail?.includes("Classical Rotunda"));
    assert.ok(building.detail?.includes("h=43.3m"));
  });

  it("provides markdown hover documentation via getCityGmlHover", () => {
    const lines = ROTUNDA_SOURCE.split(/\r?\n/);
    const bldgLine = lines.findIndex((l) => l.includes("<bldg:Building"));
    assert.ok(bldgLine >= 0);

    const lineText = lines[bldgLine] ?? "";
    const tagCol = lineText.indexOf("Building") + 2;
    const hover = getCityGmlHover(ROTUNDA_SOURCE, { line: bldgLine, character: tagCol });
    assert.ok(hover);
    assert.ok(hover.contents.value.includes("<Building>"));

    const posLine = lines.findIndex((l) => l.includes("<gml:posList"));
    assert.ok(posLine >= 0);
    const posCol = (lines[posLine] ?? "").indexOf("posList") + 2;
    const posHover = getCityGmlHover(ROTUNDA_SOURCE, { line: posLine, character: posCol });
    assert.ok(posHover);
    assert.ok(posHover.contents.value.includes("<posList>"));
  });

  it("provides CityGML element completions via getCityGmlCompletions", () => {
    const lodItems = getCityGmlCompletions("<Building><lod", { line: 0, character: 14 });
    assert.ok(lodItems.some((i) => i.label === "lod1Solid"));
    assert.ok(lodItems.some((i) => i.label === "lod2Solid"));
    assert.ok(lodItems.some((i) => i.label === "lod3Solid"));
    assert.ok(lodItems.some((i) => i.label === "lod4Solid"));
    assert.ok(!lodItems.some((i) => i.label === "Polygon"));

    const ringItems = getCityGmlCompletions("<exterior><Linear", { line: 0, character: 17 });
    assert.ok(ringItems.some((i) => i.label === "LinearRing"));
  });
});
