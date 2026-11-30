// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectBase64ImageMime, renderDiagramSvgString, renderIconSvgString } from "../src/diagram/svg.js";
import { BorderPattern, TextAlignment, type ModelicaClassInstance } from "../src/diagram/types.js";
import { ModelicaClassKind } from "../src/types.js";

function makeIconClass(graphics: unknown[], coordSys?: Record<string, unknown>): ModelicaClassInstance {
  return {
    name: "TestIcon",
    classKind: ModelicaClassKind.MODEL,
    annotation: (key?: string) => {
      if (key === "Icon") {
        return {
          "@type": "Icon",
          coordinateSystem: coordSys ?? {
            "@type": "CoordinateSystem",
            extent: [
              [-100, -100],
              [100, 100],
            ],
          },
          graphics,
        };
      }
      return null;
    },
  };
}

describe("Modelica Diagram SVG Spec Polish", () => {
  it("emits <tspan> elements for multi-line Text and keeps single-line Text unchanged", () => {
    const singleCls = makeIconClass([
      {
        "@type": "Text",
        extent: [
          [-80, -20],
          [80, 20],
        ],
        textString: "SingleLine",
        horizontalAlignment: TextAlignment.CENTER,
      },
    ]);
    const singleSvg = renderIconSvgString(singleCls)!;
    assert.ok(!singleSvg.includes("<tspan"), "Single-line text should not emit <tspan>");
    assert.ok(singleSvg.includes(">SingleLine</text>"));

    const multiCls = makeIconClass([
      {
        "@type": "Text",
        extent: [
          [-80, -40],
          [80, 40],
        ],
        textString: "Line One\r\nLine Two\nLine Three",
        horizontalAlignment: TextAlignment.LEFT,
      },
    ]);
    const multiSvg = renderIconSvgString(multiCls)!;
    assert.ok(
      multiSvg.includes('<tspan x="-80" dy="-1.2em">Line One</tspan>'),
      `Expected first tspan with dy="-1.2em", got: ${multiSvg}`,
    );
    assert.ok(multiSvg.includes('<tspan x="-80" dy="1.2em">Line Two</tspan>'));
    assert.ok(multiSvg.includes('<tspan x="-80" dy="1.2em">Line Three</tspan>'));
  });

  it("detects MIME types for Bitmap.imageSource base64 payloads and preserves data: URIs", () => {
    assert.strictEqual(detectBase64ImageMime("iVBORw0KGgo="), "image/png");
    assert.strictEqual(detectBase64ImageMime("  /9j/4AAQSkZJRg=="), "image/jpeg");
    assert.strictEqual(detectBase64ImageMime("R0lGODlhAQAB"), "image/gif");
    assert.strictEqual(detectBase64ImageMime("Qk06AAAAAAAA"), "image/bmp");
    assert.strictEqual(detectBase64ImageMime("PHN2ZyB4bWxucz0="), "image/svg+xml");
    assert.strictEqual(detectBase64ImageMime("PD94bWwgdmVyc2lvbj0="), "image/svg+xml");
    assert.strictEqual(detectBase64ImageMime("UklGRgAAAABXRUJQ"), "image/webp");
    assert.strictEqual(detectBase64ImageMime("AAAAUnknown"), "image/png");

    const jpegCls = makeIconClass([
      {
        "@type": "Bitmap",
        extent: [
          [-50, -50],
          [50, 50],
        ],
        imageSource: "/9j/4AAQSkZJRgABAQ==",
      },
    ]);
    const jpegSvg = renderIconSvgString(jpegCls)!;
    assert.ok(jpegSvg.includes('href="data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ=="'));

    const svgCls = makeIconClass([
      {
        "@type": "Bitmap",
        extent: [
          [-50, -50],
          [50, 50],
        ],
        imageSource: "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=",
      },
    ]);
    const svgBmpSvg = renderIconSvgString(svgCls)!;
    assert.ok(
      svgBmpSvg.includes('href="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4="'),
    );

    const dataUriCls = makeIconClass([
      {
        "@type": "Bitmap",
        extent: [
          [-50, -50],
          [50, 50],
        ],
        imageSource: "data:image/webp;base64,UklGRh4=",
      },
    ]);
    const dataUriSvg = renderIconSvgString(dataUriCls)!;
    assert.ok(dataUriSvg.includes('href="data:image/webp;base64,UklGRh4="'));
  });

  it("renders crisp inner bevel <polyline> strokes for BorderPattern RAISED, SUNKEN, and ENGRAVED", () => {
    const noneCls = makeIconClass([
      {
        "@type": "Rectangle",
        extent: [
          [-50, -50],
          [50, 50],
        ],
        borderPattern: BorderPattern.NONE,
      },
    ]);
    const noneSvg = renderIconSvgString(noneCls)!;
    assert.ok(!noneSvg.includes("<polyline"), "BorderPattern.NONE must not emit bevel polylines");

    const raisedCls = makeIconClass([
      {
        "@type": "Rectangle",
        extent: [
          [-50, -50],
          [50, 50],
        ],
        borderPattern: BorderPattern.RAISED,
      },
    ]);
    const raisedSvg = renderIconSvgString(raisedCls)!;
    assert.ok(raisedSvg.includes("<polyline"), "BorderPattern.RAISED must emit bevel polylines");
    assert.ok(raisedSvg.includes('stroke="rgb(255,255,255)"'));
    assert.ok(raisedSvg.includes('stroke="rgb(100,100,100)"'));
    assert.strictEqual((raisedSvg.match(/<polyline/g) ?? []).length, 2);

    const sunkenCls = makeIconClass([
      {
        "@type": "Rectangle",
        extent: [
          [-50, -50],
          [50, 50],
        ],
        borderPattern: BorderPattern.SUNKEN,
      },
    ]);
    const sunkenSvg = renderIconSvgString(sunkenCls)!;
    assert.strictEqual((sunkenSvg.match(/<polyline/g) ?? []).length, 2);
    // Sunken reverses top-left / bottom-right colors compared to Raised
    assert.notStrictEqual(sunkenSvg, raisedSvg);

    const engravedCls = makeIconClass([
      {
        "@type": "Rectangle",
        extent: [
          [-50, -50],
          [50, 50],
        ],
        borderPattern: BorderPattern.ENGRAVED,
      },
    ]);
    const engravedSvg = renderIconSvgString(engravedCls)!;
    assert.strictEqual(
      (engravedSvg.match(/<polyline/g) ?? []).length,
      4,
      "BorderPattern.ENGRAVED must emit dual etched bevel polylines",
    );
  });

  it('emits preserveAspectRatio="none" on root <svg> only when preserveAspectRatio is false', () => {
    const defaultIcon = makeIconClass([], {
      "@type": "CoordinateSystem",
      extent: [
        [-100, -100],
        [100, 100],
      ],
    });
    assert.ok(!renderIconSvgString(defaultIcon)!.includes("preserveAspectRatio"));

    const trueIcon = makeIconClass([], {
      "@type": "CoordinateSystem",
      extent: [
        [-100, -100],
        [100, 100],
      ],
      preserveAspectRatio: true,
    });
    assert.ok(!renderIconSvgString(trueIcon)!.includes("preserveAspectRatio"));

    const falseIcon = makeIconClass([], {
      "@type": "CoordinateSystem",
      extent: [
        [-100, -100],
        [100, 100],
      ],
      preserveAspectRatio: false,
    });
    assert.ok(
      renderIconSvgString(falseIcon)!.includes(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-100 -100 200 200" preserveAspectRatio="none">',
      ),
    );

    const diagramCls: ModelicaClassInstance = {
      name: "TestDiagram",
      classKind: ModelicaClassKind.MODEL,
      annotation: (key?: string) => {
        if (key === "Diagram") {
          return {
            "@type": "Diagram",
            coordinateSystem: {
              "@type": "CoordinateSystem",
              extent: [
                [-100, -100],
                [100, 100],
              ],
              preserveAspectRatio: false,
            },
          };
        }
        return null;
      },
    };
    const diagramSvg = renderDiagramSvgString(diagramCls)!;
    assert.ok(diagramSvg.includes('preserveAspectRatio="none"'));
  });
});
