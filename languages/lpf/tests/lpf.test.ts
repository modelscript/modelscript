// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintLpfDocument, lintLpfSource, LpfErrorCode, lpfLanguage, type LpfSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("@modelscript/lpf", () => {
  it("compiles lpfLanguage with 0 unresolved GLR conflicts", () => {
    const built = buildParser(lpfLanguage, {
      sourcePath: path.resolve(__dirname, "../src/language.ts"),
      emitTablesBlob: true,
      tablesOnly: true,
    });
    assert.ok(built.tablesBlob && built.tablesBlob.length > 0);
    assert.equal(built.conflicts?.length ?? 0, 0);
  });

  it("parses and lints a valid LPF GeoJSON-T FeatureCollection cleanly", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../examples/mediterranean-places.lpf.json"), "utf-8");
    const tree = parser.parse(src);
    const diags = lintLpfDocument(tree.rootNode as unknown as LpfSyntaxNode, src);
    assert.deepEqual(diags, []);
  });

  it("detects missing FeatureCollection type/features (L2001) and missing @id/properties.title (L2002)", () => {
    const missingRoot = JSON.stringify({ type: "Feature", name: "Not a collection" });
    const tree1 = parser.parse(missingRoot);
    const d1 = lintLpfDocument(tree1.rootNode as unknown as LpfSyntaxNode, missingRoot);
    assert.equal(d1.filter((d) => d.code === LpfErrorCode.MISSING_FEATURE_COLLECTION.code).length, 2);

    const missingIdentity = JSON.stringify({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { ccodes: ["GR"] },
        },
      ],
    });
    const tree2 = parser.parse(missingIdentity);
    const d2 = lintLpfDocument(tree2.rootNode as unknown as LpfSyntaxNode, missingIdentity);
    assert.equal(d2.filter((d) => d.code === LpfErrorCode.MISSING_FEATURE_IDENTITY.code).length, 2);
  });

  it("detects inverted when.timespans (L3001) and out-of-range coordinates (L3002)", () => {
    const invalidGeoTime = JSON.stringify({
      type: "FeatureCollection",
      features: [
        {
          "@id": "https://example.org/place/1",
          type: "Feature",
          properties: { title: "Anachronistic Island" },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [185.5, 45.0],
                [12.0, -95.0],
              ],
            ],
          },
          when: {
            timespans: [
              {
                start: { in: "1900" },
                end: { in: "1453" },
              },
            ],
          },
        },
      ],
    });

    const tree = parser.parse(invalidGeoTime);
    const diags = lintLpfDocument(tree.rootNode as unknown as LpfSyntaxNode, invalidGeoTime);
    assert.ok(diags.some((d) => d.code === LpfErrorCode.INVERTED_TIMESPAN.code));
    assert.equal(diags.filter((d) => d.code === LpfErrorCode.COORDINATE_OUT_OF_RANGE.code).length, 2);

    const pure = lintLpfSource(invalidGeoTime);
    assert.equal(pure.length, diags.length);
  });

  it("emits parse error (L1001) on malformed JSON", () => {
    const bad = `{ "type": "FeatureCollection", "features": [ `;
    const tree = parser.parse(bad);
    const diags = lintLpfDocument(tree.rootNode as unknown as LpfSyntaxNode, bad);
    assert.ok(diags.some((d) => d.code === LpfErrorCode.PARSE_ERROR.code));
  });
});
