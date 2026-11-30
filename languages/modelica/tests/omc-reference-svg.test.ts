// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildOmcReferenceSvgFromAnnotation,
  getOmcReferenceSvgCachePath,
  readCachedOmcReferenceSvg,
  writeCachedOmcReferenceSvg,
} from "../src/diagram/omc-reference-svg.js";
import { renderIconSvgString } from "../src/diagram/svg.js";
import { EllipseClosure, FillPattern, Smooth, type ModelicaClassInstance } from "../src/diagram/types.js";
import { computeSvgVisualSimilarity, rasterizeSvgToGrid } from "../src/diagram/visual-similarity.js";
import { ModelicaClassKind } from "../src/types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe("OMC Reference SVG Builder & Cache", () => {
  it("returns null for empty, false, or graphics-less OMC annotation strings", () => {
    assert.equal(buildOmcReferenceSvgFromAnnotation("", "icon"), null);
    assert.equal(buildOmcReferenceSvgFromAnnotation("false", "icon"), null);
    assert.equal(buildOmcReferenceSvgFromAnnotation("{}", "icon"), null);
    assert.equal(buildOmcReferenceSvgFromAnnotation("{-250.0,-200.0,250.0,200.0,true,-,-,}", "diagram"), null);
    assert.equal(buildOmcReferenceSvgFromAnnotation("{-100.0,-100.0,100.0,100.0,true,-,-,,{}}", "icon"), null);
  });

  it("parses OMC getIconAnnotation tuple with Rectangle, Ellipse, Line, Polygon, and Text in Y-down coordinates", () => {
    const omcIconTuple =
      "true\n" +
      "{-100.0,-100.0,100.0,100.0,true,-,-,,{" +
      "Rectangle(true, {0.0, 0.0}, 0.0, {0, 0, 255}, {220, 235, 255}, LinePattern.Solid, FillPattern.Solid, 0.5, BorderPattern.None, {{-60.0, -30.0}, {60.0, 30.0}}, 0.0), " +
      "Ellipse(true, {0.0, 0.0}, 0.0, {0, 80, 120}, {0, 160, 200}, LinePattern.Solid, FillPattern.Solid, 0.25, {{-18.0, -18.0}, {18.0, 18.0}}, 0.0, 360.0, EllipseClosure.Chord), " +
      "Ellipse(true, {0.0, 0.0}, 0.0, {0, 128, 0}, {0, 0, 0}, LinePattern.Solid, FillPattern.None, 0.5, {{-35.0, -80.0}, {35.0, -45.0}}, 0.0, 180.0, EllipseClosure.None), " +
      "Line(true, {0.0, 0.0}, 0.0, {{-100.0, 0.0}, {-60.0, 0.0}}, {0, 0, 255}, LinePattern.Solid, 0.5, {Arrow.None, Arrow.None}, 3.0, Smooth.None), " +
      "Line(true, {0.0, 0.0}, 0.0, {{-40.0, -15.0}, {-15.0, 20.0}, {15.0, -20.0}, {40.0, 15.0}}, {180, 0, 80}, LinePattern.Solid, 0.5, {Arrow.None, Arrow.None}, 3.0, Smooth.Bezier), " +
      "Polygon(true, {0.0, 0.0}, 0.0, {120, 60, 0}, {255, 180, 0}, LinePattern.Solid, FillPattern.Solid, 0.25, {{-20.0, 45.0}, {20.0, 45.0}, {0.0, 80.0}}, Smooth.None), " +
      'Text(true, {0.0, 0.0}, 0.0, {0, 0, 0}, {0, 0, 0}, LinePattern.Solid, FillPattern.None, 0.25, {{-150.0, -40.0}, {150.0, -80.0}}, "R=%R, (Ohm)", 0.0, {-1, -1, -1}, "Arial", {TextStyle.Bold}, TextAlignment.Center), ' +
      "Line(false, {0.0, 0.0}, 0.0, {{0.0, -100.0}, {0.0, -30.0}}, {127, 0, 0}, LinePattern.Dot, 0.25, {Arrow.None, Arrow.None}, 3.0, Smooth.None)" +
      "}}";

    const svg = buildOmcReferenceSvgFromAnnotation(omcIconTuple, "icon", "Modelica.Electrical.Analog.Basic.Resistor");
    assert.ok(svg, "Expected non-null SVG");
    assert.ok(svg.startsWith("<svg "));
    assert.ok(svg.endsWith("</svg>"));
    assert.ok(!svg.includes("NaN"));
    assert.ok(svg.includes('viewBox="-100 -100 200 200"'));
    // Rectangle y = -maxY = -30, width = 120, height = 60
    assert.ok(svg.includes('<rect width="120" height="60" x="-60" y="-30"'));
    // Full ellipse
    assert.ok(
      svg.includes('<ellipse rx="18" ry="18" cx="0" cy="-0"') || svg.includes('<ellipse rx="18" ry="18" cx="0" cy="0"'),
    );
    // Partial arc & smooth bezier path
    assert.ok(svg.includes("<path d="));
    // Straight polyline
    assert.ok(svg.includes('<polyline points="-100,0 -60,0"'));
    // Polygon with Y-flipped points (y=45 -> -45, y=80 -> -80)
    assert.ok(svg.includes('<polygon points="-20,-45 20,-45 0,-80"'));
    // Text preserves commas/parens inside quotes and escapes XML
    assert.ok(svg.includes(">R=%R, (Ohm)</text>"));
    assert.ok(svg.includes('font-weight="bold"'));
    // Hidden line uses visibility="hidden"
    assert.ok(svg.includes('visibility="hidden"'));

    const raster = rasterizeSvgToGrid(svg);
    assert.ok(raster.density.some((v) => v > 0));
  });

  it("parses OMC getDiagramAnnotation tuple with arrows, DynamicSelect, and default extents", () => {
    const omcDiagTuple =
      "{-,-,-,-,-,-,-,,{" +
      "Rectangle(true, {0.0, 0.0}, 0.0, {255, 0, 0}, DynamicSelect({0, 0, 0}, {0, 255, 0}), LinePattern.Solid, FillPattern.None, 0.25, BorderPattern.None, {{-99.0, 48.0}, {-32.0, 8.0}}, 0.0), " +
      "Line(true, {0.0, 0.0}, 0.0, {{-76.0, -44.0}, {-57.0, -23.0}}, {255, 0, 0}, LinePattern.Solid, 0.25, {Arrow.None, Arrow.Filled}, 3.0, Smooth.None), " +
      'Text(true, {0.0, 0.0}, 0.0, {0, 0, 0}, {0, 0, 0}, LinePattern.Solid, FillPattern.None, 0.25, {{-98.0, -46.0}, {-60.0, -52.0}}, "PI controller", 0.0, {255, 0, 0}, "", {}, TextAlignment.Center)' +
      "}}";

    const svg = buildOmcReferenceSvgFromAnnotation(omcDiagTuple, "diagram", "Modelica.Blocks.Examples.PID_Controller");
    assert.ok(svg);
    assert.ok(svg.includes('viewBox="-100 -100 200 200"'));
    assert.ok(svg.includes('data-omc-kind="diagram"'));
    assert.ok(svg.includes("<marker "));
    assert.ok(svg.includes('marker-end="url(#'));
    assert.ok(svg.includes("PI controller"));
  });

  it("round-trips cached OMC reference SVG files in workspace temp directory", () => {
    const tempCacheDir = path.join(__dirname, ".tmp-omc-svg-test");
    fs.rmSync(tempCacheDir, { recursive: true, force: true });
    try {
      const fqn = "Modelica.Electrical.Analog.Basic.Resistor";
      const expectedPath = path.join(tempCacheDir, "omc", "4.0.0", "icon", `${fqn}.svg`);
      assert.equal(getOmcReferenceSvgCachePath(tempCacheDir, "4.0.0", "icon", fqn), expectedPath);
      assert.equal(readCachedOmcReferenceSvg(tempCacheDir, "4.0.0", "icon", fqn), undefined);

      const sampleSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-100 -100 200 200"><rect x="-70" y="-30" width="140" height="60"/></svg>';
      const writtenPath = writeCachedOmcReferenceSvg(tempCacheDir, "4.0.0", "icon", fqn, sampleSvg);
      assert.equal(writtenPath, expectedPath);
      assert.equal(readCachedOmcReferenceSvg(tempCacheDir, "4.0.0", "icon", fqn), sampleSvg);
    } finally {
      fs.rmSync(tempCacheDir, { recursive: true, force: true });
    }
  });

  it("scores generated Modelica icon SVG high against matching OMC-converted reference SVG", () => {
    const cls: ModelicaClassInstance = {
      name: "TestComponent",
      classKind: ModelicaClassKind.MODEL,
      annotation: (key?: string) =>
        key === "Icon"
          ? {
              "@type": "Icon",
              coordinateSystem: {
                "@type": "CoordinateSystem",
                extent: [
                  [-100, -100],
                  [100, 100],
                ],
              },
              graphics: [
                {
                  "@type": "Rectangle",
                  extent: [
                    [-60, -30],
                    [60, 30],
                  ],
                  fillPattern: FillPattern.SOLID,
                  fillColor: [220, 235, 255],
                  lineColor: [0, 0, 255],
                  lineThickness: 0.5,
                },
                {
                  "@type": "Line",
                  points: [
                    [-100, 0],
                    [-60, 0],
                  ],
                  color: [0, 0, 255],
                  thickness: 0.5,
                },
                {
                  "@type": "Line",
                  points: [
                    [60, 0],
                    [100, 0],
                  ],
                  color: [0, 0, 255],
                  thickness: 0.5,
                },
                {
                  "@type": "Polygon",
                  points: [
                    [-20, 45],
                    [20, 45],
                    [0, 80],
                  ],
                  fillPattern: FillPattern.SOLID,
                  fillColor: [255, 180, 0],
                  lineColor: [120, 60, 0],
                },
                {
                  "@type": "Ellipse",
                  extent: [
                    [-18, -18],
                    [18, 18],
                  ],
                  fillPattern: FillPattern.SOLID,
                  fillColor: [0, 160, 200],
                  lineColor: [0, 80, 120],
                },
                {
                  "@type": "Line",
                  points: [
                    [-40, -15],
                    [-15, 20],
                    [15, -20],
                    [40, 15],
                  ],
                  smooth: Smooth.BEZIER,
                  color: [180, 0, 80],
                  thickness: 0.5,
                },
                {
                  "@type": "Ellipse",
                  extent: [
                    [-35, -80],
                    [35, -45],
                  ],
                  startAngle: 0,
                  endAngle: 180,
                  closure: EllipseClosure.NONE,
                  lineColor: [0, 128, 0],
                  thickness: 0.5,
                },
              ],
            }
          : null,
    };

    const msSvg = renderIconSvgString(cls)!;
    assert.ok(msSvg);

    const matchingOmcAnnot =
      "{-100.0,-100.0,100.0,100.0,true,-,-,,{" +
      "Rectangle(true, {0.0, 0.0}, 0.0, {0, 0, 255}, {220, 235, 255}, LinePattern.Solid, FillPattern.Solid, 0.5, BorderPattern.None, {{-60.0, -30.0}, {60.0, 30.0}}, 0.0), " +
      "Line(true, {0.0, 0.0}, 0.0, {{-100.0, 0.0}, {-60.0, 0.0}}, {0, 0, 255}, LinePattern.Solid, 0.5, {Arrow.None, Arrow.None}, 3.0, Smooth.None), " +
      "Line(true, {0.0, 0.0}, 0.0, {{60.0, 0.0}, {100.0, 0.0}}, {0, 0, 255}, LinePattern.Solid, 0.5, {Arrow.None, Arrow.None}, 3.0, Smooth.None), " +
      "Polygon(true, {0.0, 0.0}, 0.0, {120, 60, 0}, {255, 180, 0}, LinePattern.Solid, FillPattern.Solid, 0.25, {{-20.0, 45.0}, {20.0, 45.0}, {0.0, 80.0}}, Smooth.None), " +
      "Ellipse(true, {0.0, 0.0}, 0.0, {0, 80, 120}, {0, 160, 200}, LinePattern.Solid, FillPattern.Solid, 0.25, {{-18.0, -18.0}, {18.0, 18.0}}, 0.0, 360.0, EllipseClosure.Chord), " +
      "Line(true, {0.0, 0.0}, 0.0, {{-40.0, -15.0}, {-15.0, 20.0}, {15.0, -20.0}, {40.0, 15.0}}, {180, 0, 80}, LinePattern.Solid, 0.5, {Arrow.None, Arrow.None}, 3.0, Smooth.Bezier), " +
      "Ellipse(true, {0.0, 0.0}, 0.0, {0, 128, 0}, {0, 0, 0}, LinePattern.Solid, FillPattern.None, 0.5, {{-35.0, -80.0}, {35.0, -45.0}}, 0.0, 180.0, EllipseClosure.None)" +
      "}}";

    const omcRefSvg = buildOmcReferenceSvgFromAnnotation(matchingOmcAnnot, "icon", "TestComponent")!;
    assert.ok(omcRefSvg);
    const matchScore = computeSvgVisualSimilarity(msSvg, omcRefSvg);
    assert.ok(matchScore >= 0.99, `Expected matching OMC reference SVG score >= 0.99, got ${matchScore}`);

    const shiftedOmcAnnot =
      "{-100.0,-100.0,100.0,100.0,true,-,-,,{" +
      "Rectangle(true, {0.0, 0.0}, 0.0, {0, 0, 255}, {220, 30, 30}, LinePattern.Solid, FillPattern.Solid, 0.5, BorderPattern.None, {{-30.0, -30.0}, {90.0, 30.0}}, 0.0), " +
      "Line(true, {0.0, 0.0}, 0.0, {{-100.0, 0.0}, {-30.0, 0.0}}, {0, 0, 255}, LinePattern.Solid, 0.5, {Arrow.None, Arrow.None}, 3.0, Smooth.None)" +
      "}}";
    const shiftedOmcSvg = buildOmcReferenceSvgFromAnnotation(shiftedOmcAnnot, "icon", "TestComponent")!;
    const mismatchScore = computeSvgVisualSimilarity(msSvg, shiftedOmcSvg);
    assert.ok(mismatchScore < 0.85, `Expected mismatched OMC reference SVG score < 0.85, got ${mismatchScore}`);
  });
});
