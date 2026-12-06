// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { extractIiifCanvasZones, type GenericSyntaxNode, lintIiifDocument } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("@modelscript/iiif", () => {
  it("parses and validates a conformant IIIF Presentation 3.0 manifest cleanly", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../examples/folios-manifest.iiif.json"), "utf-8");
    const tree = parser.parse(src);
    const diags = lintIiifDocument(tree.rootNode as unknown as GenericSyntaxNode, src);
    assert.deepEqual(diags, []);
  });

  it("reports missing required @context, id, type, and items (IIIF2001-IIIF2004)", () => {
    const src = JSON.stringify({
      label: { en: ["Incomplete Manifest"] },
    });
    const tree = parser.parse(src);
    const diags = lintIiifDocument(tree.rootNode as unknown as GenericSyntaxNode, src);
    assert.ok(
      diags.some((d) => d.code === "IIIF2001"),
      "Expected IIIF2001 missing @context",
    );
    assert.ok(
      diags.some((d) => d.code === "IIIF2002"),
      "Expected IIIF2002 missing id",
    );
    assert.ok(
      diags.some((d) => d.code === "IIIF2003"),
      "Expected IIIF2003 missing type",
    );
    assert.ok(
      diags.some((d) => d.code === "IIIF2004"),
      "Expected IIIF2004 missing items",
    );
  });

  it("detects invalid xywh media fragments and out-of-bounds canvas regions (IIIF3001)", () => {
    const src = JSON.stringify({
      "@context": "http://iiif.io/api/presentation/3/context.json",
      id: "https://example.org/manifest",
      type: "Manifest",
      items: [
        {
          id: "https://example.org/canvas/1",
          type: "Canvas",
          width: 1000,
          height: 800,
          items: [
            {
              id: "https://example.org/page/1",
              type: "AnnotationPage",
              items: [
                {
                  id: "https://example.org/ann/exceeds-width",
                  type: "Annotation",
                  target: "https://example.org/canvas/1#xywh=900,100,200,100",
                },
                {
                  id: "https://example.org/ann/zero-height",
                  type: "Annotation",
                  target: "https://example.org/canvas/1#xywh=10,10,100,0",
                },
                {
                  id: "https://example.org/ann/negative-origin",
                  type: "Annotation",
                  target: "https://example.org/canvas/1#xywh=-5,10,50,50",
                },
                {
                  id: "https://example.org/ann/specific-resource-oob",
                  type: "Annotation",
                  target: {
                    type: "SpecificResource",
                    source: "https://example.org/canvas/1",
                    selector: {
                      type: "FragmentSelector",
                      value: "xywh=100,750,100,100",
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    const tree = parser.parse(src);
    const diags = lintIiifDocument(tree.rootNode as unknown as GenericSyntaxNode, src);
    const fragErrs = diags.filter((d) => d.code === "IIIF3001");
    assert.equal(fragErrs.length, 4, "Expected 4 media fragment errors");
  });

  it("detects broken canvas target references (IIIF3002)", () => {
    const src = JSON.stringify({
      "@context": "http://iiif.io/api/presentation/3/context.json",
      id: "https://example.org/manifest",
      type: "Manifest",
      items: [
        {
          id: "https://example.org/canvas/1",
          type: "Canvas",
          width: 500,
          height: 500,
          items: [
            {
              id: "https://example.org/page/1",
              type: "AnnotationPage",
              items: [
                {
                  id: "https://example.org/ann/1",
                  type: "Annotation",
                  target: "https://example.org/canvas/does-not-exist#xywh=0,0,50,50",
                },
              ],
            },
          ],
        },
      ],
    });
    const tree = parser.parse(src);
    const diags = lintIiifDocument(tree.rootNode as unknown as GenericSyntaxNode, src);
    assert.ok(
      diags.some((d) => d.code === "IIIF3002"),
      "Expected IIIF3002 broken canvas target",
    );
  });

  it("emits parse error (IIIF1001) on malformed JSON syntax", () => {
    const bad = `{ "@context": "http://iiif.io/api/presentation/3/context.json", "items": [ `;
    const tree = parser.parse(bad);
    const diags = lintIiifDocument(tree.rootNode as unknown as GenericSyntaxNode, bad);
    assert.ok(
      diags.some((d) => d.code === "IIIF1001"),
      "Expected IIIF1001 parse error",
    );
  });

  it("extracts canvas IDs, dimensions, and xywh zones via extractIiifCanvasZones", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../examples/folios-manifest.iiif.json"), "utf-8");
    const canvases = extractIiifCanvasZones(src);
    assert.equal(canvases.length, 1);
    const f1r = canvases[0]!;
    assert.equal(f1r.canvasId, "https://example.org/iiif/manuscript-codex-1/canvas/f1r");
    assert.equal(f1r.label, "Folio 1r");
    assert.equal(f1r.width, 1200);
    assert.equal(f1r.height, 1800);
    assert.equal(f1r.zones.length, 2);
    assert.deepEqual(f1r.zones[0]!.xywh, {
      x: 120,
      y: 140,
      w: 800,
      h: 90,
      unit: "pixel",
      raw: "xywh=120,140,800,90",
    });
    assert.equal(f1r.zones[0]!.bodyText, "Incipit liber primus");
    assert.deepEqual(f1r.zones[1]!.xywh, {
      x: 950,
      y: 300,
      w: 200,
      h: 150,
      unit: "pixel",
      raw: "xywh=950,300,200,150",
    });
    assert.equal(f1r.zones[1]!.bodyText, "Nota bene");
  });
});
