// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  citygmlLanguage,
  lintCityGmlDocument,
  lintCityGmlSource,
  projectCityGmlToCadSummary,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/citygml — Grammar, XML AST, Lints & CAD Projection", () => {
  it("compiles citygmlLanguage (xmlRules) into WASM GLR tables with zero unresolved conflicts", async () => {
    const buildResult = buildParser(citygmlLanguage, { emitTablesBlob: true, tablesOnly: true });
    assert.equal(
      buildResult.conflicts?.length ?? 0,
      0,
      `Expected 0 unresolved conflicts, got: ${JSON.stringify(buildResult.conflicts)}`,
    );
    assert.ok(buildResult.tablesBlob && buildResult.tablesBlob.byteLength > 0, "Expected MSTB tablesBlob");

    const { parser } = await createWasmParser(buildResult.tablesBlob, {
      syntaxNames: buildResult.javascriptWrapper.syntaxNames,
    });

    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "historic-rotunda.citygml"), "utf-8");
    const tree = parser.parse(source);
    const hasError =
      typeof (tree.rootNode as { hasError?: unknown }).hasError === "function"
        ? (tree.rootNode as { hasError: () => boolean }).hasError()
        : Boolean((tree.rootNode as { hasError?: unknown }).hasError);
    assert.equal(hasError, false, "Expected error-free WASM parse for historic-rotunda.citygml");

    const cstDiags = lintCityGmlDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
    const srcDiags = lintCityGmlSource(source);
    assert.deepEqual(cstDiags, [], "Expected 0 CST lint diagnostics for historic-rotunda.citygml");
    assert.deepEqual(srcDiags, [], "Expected 0 source lint diagnostics for historic-rotunda.citygml");
  });

  it("emits CGM3001 invalid-lod-tag, CGM3002 negative-measured-height, CGM4001 unclosed-linear-ring, CGM4002 invalid-poslist-3d, and CGM1002 mismatched-tag", () => {
    const brokenCityGml = `<?xml version="1.0" encoding="UTF-8"?>
<CityModel>
  <cityObjectMember>
    <Building gml:id="BLDG_BROKEN">
      <measuredHeight uom="m">-12.5</measuredHeight>
      <lod5Solid>
        <Solid>
          <exterior>
            <CompositeSurface>
              <surfaceMember>
                <Polygon>
                  <exterior>
                    <LinearRing>
                      <posList>0 0 0 10 0 0 10 10 0 1 1 0</posList>
                    </LinearRing>
                  </exterior>
                </Polygon>
              </surfaceMember>
              <surfaceMember>
                <Polygon>
                  <exterior>
                    <LinearRing>
                      <posList>0 0 0 10 0 0 10 10</posList>
                    </LinearRing>
                  </exterior>
                </Polygon>
              </surfaceMember>
            </CompositeSurface>
          </exterior>
        </Solid>
      </lod5Solid>
    </WrongBuilding>
  </cityObjectMember>
</CityModel>`;

    const diags = lintCityGmlSource(brokenCityGml);
    assert.ok(
      diags.some((d) => d.id === "CGM3001"),
      "Expected CGM3001 invalid-lod-tag",
    );
    assert.ok(
      diags.some((d) => d.id === "CGM3002"),
      "Expected CGM3002 negative-measured-height",
    );
    assert.ok(
      diags.some((d) => d.id === "CGM4001"),
      "Expected CGM4001 unclosed-linear-ring",
    );
    assert.ok(
      diags.some((d) => d.id === "CGM4002"),
      "Expected CGM4002 invalid-poslist-3d",
    );
    assert.ok(
      diags.some((d) => d.id === "CGM1002"),
      "Expected CGM1002 mismatched-tag",
    );
  });

  it("rejects lod0Solid as invalid LoD solid tag and posList with fewer than 12 values", () => {
    const src = `<CityModel>
  <cityObjectMember>
    <Building gml:id="B1">
      <lod0Solid>
        <Polygon><exterior><LinearRing><posList>0 0 0 1 0 0 0 0 0</posList></LinearRing></exterior></Polygon>
      </lod0Solid>
    </Building>
  </cityObjectMember>
</CityModel>`;
    const diags = lintCityGmlSource(src);
    assert.ok(
      diags.some((d) => d.id === "CGM3001"),
      "Expected CGM3001 for <lod0Solid>",
    );
    assert.ok(
      diags.some((d) => d.id === "CGM4002"),
      "Expected CGM4002 for 9-value posList (< 12)",
    );
  });

  it("projects historic-rotunda.citygml into CAD summary metrics via projectCityGmlToCadSummary", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "historic-rotunda.citygml"), "utf-8");
    const summary = projectCityGmlToCadSummary(source);

    assert.equal(summary.totalBuildingCount, 1);
    assert.equal(summary.totalPolygonCount, 3);
    assert.ok(summary.globalBoundingBox !== null);
    assert.deepEqual(summary.globalBoundingBox.min, [0, 0, 0]);
    assert.deepEqual(summary.globalBoundingBox.max, [20, 20, 43.3]);
    assert.deepEqual(summary.globalBoundingBox.size, [20, 20, 43.3]);

    const rotunda = summary.buildings[0];
    assert.ok(rotunda);
    assert.equal(rotunda.id, "BLDG_ROTUNDA_01");
    assert.equal(rotunda.name, "Classical Rotunda");
    assert.equal(rotunda.measuredHeight, 43.3);
    assert.deepEqual(rotunda.lodLevels, [2]);
    assert.equal(rotunda.polygonCount, 3);
    assert.ok(Math.abs(rotunda.footprintArea - 400) < 1e-6);
    assert.ok(Math.abs(rotunda.estimatedVolume - 400 * 43.3) < 1e-6);
  });
});
