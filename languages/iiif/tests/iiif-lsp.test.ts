// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getIiifCompletions, getIiifDefinition, getIiifDocumentSymbols, getIiifHover } from "../src/index.js";

const SAMPLE_IIIF = JSON.stringify(
  {
    "@context": "http://iiif.io/api/presentation/3/context.json",
    id: "https://example.org/manifest",
    type: "Manifest",
    label: { en: ["Sample Codex"] },
    items: [
      {
        id: "https://example.org/canvas/f1r",
        type: "Canvas",
        label: { en: ["Folio 1r"] },
        width: 1200,
        height: 1800,
        annotations: [
          {
            id: "https://example.org/page/1",
            type: "AnnotationPage",
            items: [
              {
                id: "https://example.org/ann/1",
                type: "Annotation",
                motivation: "commenting",
                target: "https://example.org/canvas/f1r#xywh=100,200,400,150",
              },
            ],
          },
        ],
      },
    ],
  },
  null,
  2,
);

describe("IIIF LSP Services (@modelscript/iiif)", () => {
  it("extracts hierarchical document symbols for Manifest, Canvas, AnnotationPage, and Annotation", () => {
    const syms = getIiifDocumentSymbols(SAMPLE_IIIF);
    assert.equal(syms.length, 1);
    assert.equal(syms[0]!.name, "Manifest: Sample Codex");
    assert.equal(syms[0]!.children?.length, 1);
    const canvasSym = syms[0]!.children![0]!;
    assert.equal(canvasSym.name, "Canvas: Folio 1r");
    assert.equal(canvasSym.detail, "1200x1800");
    assert.deepEqual(getIiifDocumentSymbols(""), []);
  });

  it("provides hover for #xywh media fragments, IIIF properties, and Canvas objects", () => {
    const lines = SAMPLE_IIIF.split("\n");
    const targetLine = lines.findIndex((l) => l.includes("#xywh=100,200,400,150"));
    const fragCol = lines[targetLine]!.indexOf("xywh=") + 2;
    const fragHover = getIiifHover(SAMPLE_IIIF, { line: targetLine, character: fragCol });
    assert.ok(fragHover);
    assert.equal(fragHover.contents.kind, "markdown");
    assert.ok(fragHover.contents.value.includes("x=100, y=200, w=400, h=150"));
    assert.ok(fragHover.contents.value.includes("within bounds"));

    const widthLine = lines.findIndex((l) => l.includes('"width"'));
    const widthCol = lines[widthLine]!.indexOf("width") + 1;
    const propHover = getIiifHover(SAMPLE_IIIF, { line: widthLine, character: widthCol });
    assert.ok(propHover);
    assert.ok(propHover.contents.value.includes("IIIF Property"));
  });

  it("provides IIIF Presentation 3.0 completions including Canvas URIs", () => {
    const items = getIiifCompletions(SAMPLE_IIIF, { line: 0, character: 0 });
    assert.ok(items.some((i) => i.label === "Manifest"));
    assert.ok(items.some((i) => i.label === "Canvas"));
    assert.ok(items.some((i) => i.label === "#xywh=x,y,w,h"));
    assert.ok(items.some((i) => i.label === "https://example.org/canvas/f1r"));
  });

  it("resolves go-to-definition from #xywh target URI to Canvas declaration", () => {
    const lines = SAMPLE_IIIF.split("\n");
    const targetLine = lines.findIndex((l) => l.includes("#xywh=100,200,400,150"));
    const fragCol = lines[targetLine]!.indexOf("https://example.org/canvas/f1r") + 5;
    const loc = getIiifDefinition(SAMPLE_IIIF, { line: targetLine, character: fragCol });
    assert.ok(loc);
    const canvasIdLine = lines.findIndex((l) => l.includes('"id": "https://example.org/canvas/f1r"'));
    assert.equal(loc.range.start.line, canvasIdLine);
  });
});
