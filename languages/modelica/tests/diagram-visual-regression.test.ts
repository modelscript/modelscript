// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderDiagramSvgString, renderIconSvgString } from "../src/diagram/svg.js";
import {
  EllipseClosure,
  FillPattern,
  LinePattern,
  Smooth,
  type ModelicaClassInstance,
  type ModelicaComponentInstance,
} from "../src/diagram/types.js";
import {
  computeSvgVisualSimilarity,
  parseSvgAttributes,
  rasterizeSvgToGrid,
  type RasterCanvas,
} from "../src/diagram/visual-similarity.js";
import { ModelicaClassKind } from "../src/types.js";

function reorderSvgTagAttributes(svg: string): string {
  return svg.replace(
    /<([a-zA-Z_:][\w:.-]*)(\s+[^>]*?)(\/?)>/g,
    (_full, tag: string, attrStr: string, slash: string) => {
      const attrs = parseSvgAttributes(attrStr);
      const keys = Object.keys(attrs).reverse();
      if (keys.length <= 1) return `<${tag}${attrStr}${slash}>`;
      const rebuilt = keys.map((k) => `${k}="${attrs[k]}"`).join(" ");
      return `<${tag} ${rebuilt}${slash}>`;
    },
  );
}

// ── Test Fixture Builders ────────────────────────────────────────────────────

function makeIconClass(graphics: unknown[], name = "FixtureIcon"): ModelicaClassInstance {
  return {
    name,
    classKind: ModelicaClassKind.MODEL,
    annotation: (key?: string) => {
      if (key === "Icon") {
        return {
          "@type": "Icon",
          coordinateSystem: {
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

function buildRichElectricalIconGraphics(opts?: {
  rectOffsetX?: number;
  omitCircle?: boolean;
  fillColor?: [number, number, number];
}) {
  const dx = opts?.rectOffsetX ?? 0;
  const fc = opts?.fillColor ?? [220, 235, 255];
  const items: unknown[] = [
    {
      "@type": "Rectangle",
      extent: [
        [-60 + dx, -30],
        [60 + dx, 30],
      ],
      fillPattern: FillPattern.SOLID,
      fillColor: fc,
      lineColor: [0, 0, 255],
      lineThickness: 0.5,
    },
    {
      "@type": "Line",
      points: [
        [-100, 0],
        [-60 + dx, 0],
      ],
      color: [0, 0, 255],
      thickness: 0.5,
    },
    {
      "@type": "Line",
      points: [
        [60 + dx, 0],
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
        [-35, -80],
        [35, -45],
      ],
      startAngle: 0,
      endAngle: 180,
      closure: EllipseClosure.NONE,
      lineColor: [0, 128, 0],
      thickness: 0.5,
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
  ];

  if (!opts?.omitCircle) {
    items.push({
      "@type": "Ellipse",
      extent: [
        [-18, -18],
        [18, 18],
      ],
      fillPattern: FillPattern.SOLID,
      fillColor: [0, 160, 200],
      lineColor: [0, 80, 120],
    });
  }
  return items;
}

function buildCircuitDiagramClass(opts?: {
  shiftResistorY?: number;
  omitGround?: boolean;
  wireColor?: [number, number, number];
}): ModelicaClassInstance {
  const pinPosClass = makeIconClass(
    [
      {
        "@type": "Rectangle",
        extent: [
          [-100, -100],
          [100, 100],
        ],
        fillPattern: FillPattern.SOLID,
        fillColor: [0, 0, 255],
        lineColor: [0, 0, 255],
      },
    ],
    "Pin",
  );
  (pinPosClass as unknown as Record<string, unknown>)["classKind"] = ModelicaClassKind.CONNECTOR;

  const resistorClass: ModelicaClassInstance = {
    name: "Resistor",
    classKind: ModelicaClassKind.MODEL,
    components: [
      {
        name: "p",
        classKind: ModelicaClassKind.CONNECTOR,
        classInstance: pinPosClass,
        annotation: (k?: string) =>
          k === "Placement"
            ? {
                "@type": "Placement",
                transformation: {
                  extent: [
                    [-110, -10],
                    [-90, 10],
                  ],
                },
              }
            : null,
      },
      {
        name: "n",
        classKind: ModelicaClassKind.CONNECTOR,
        classInstance: pinPosClass,
        annotation: (k?: string) =>
          k === "Placement"
            ? {
                "@type": "Placement",
                transformation: {
                  extent: [
                    [90, -10],
                    [110, 10],
                  ],
                },
              }
            : null,
      },
    ],
    annotation: (key?: string) => {
      if (key === "Icon") {
        return {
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
                [-70, -30],
                [70, 30],
              ],
              fillPattern: FillPattern.SOLID,
              fillColor: [255, 255, 255],
              lineColor: [0, 0, 255],
            },
            {
              "@type": "Line",
              points: [
                [-100, 0],
                [-70, 0],
              ],
              color: [0, 0, 255],
            },
            {
              "@type": "Line",
              points: [
                [70, 0],
                [100, 0],
              ],
              color: [0, 0, 255],
            },
          ],
        };
      }
      return null;
    },
  };

  const groundClass = makeIconClass(
    [
      {
        "@type": "Line",
        points: [
          [0, 100],
          [0, 20],
        ],
        color: [0, 0, 255],
      },
      {
        "@type": "Line",
        points: [
          [-60, 20],
          [60, 20],
        ],
        color: [0, 0, 255],
      },
      {
        "@type": "Line",
        points: [
          [-35, -10],
          [35, -10],
        ],
        color: [0, 0, 255],
      },
    ],
    "Ground",
  );

  const rShiftY = opts?.shiftResistorY ?? 0;
  const components: ModelicaComponentInstance[] = [
    {
      name: "R1",
      classInstance: resistorClass,
      annotation: (k?: string) =>
        k === "Placement"
          ? {
              "@type": "Placement",
              transformation: {
                extent: [
                  [-30, 20 + rShiftY],
                  [30, 80 + rShiftY],
                ],
              },
            }
          : null,
    },
  ];

  if (!opts?.omitGround) {
    components.push({
      name: "G1",
      classInstance: groundClass,
      annotation: (k?: string) =>
        k === "Placement"
          ? {
              "@type": "Placement",
              transformation: {
                extent: [
                  [20, -70],
                  [60, -30],
                ],
              },
            }
          : null,
    });
  }

  const wc = opts?.wireColor ?? [0, 0, 255];
  const connectEquations = [
    {
      lhs: "R1.n",
      rhs: "G1.p",
      annotation: (k: string) =>
        k === "Line"
          ? {
              "@type": "Line",
              points: [
                [30, 50 + rShiftY],
                [40, 50 + rShiftY],
                [40, -30],
              ],
              color: wc,
              pattern: LinePattern.SOLID,
            }
          : null,
    },
  ];

  return {
    name: "SimpleCircuit",
    classKind: ModelicaClassKind.MODEL,
    components,
    connectEquations,
    annotation: (k?: string) =>
      k === "Diagram"
        ? {
            "@type": "Diagram",
            coordinateSystem: {
              "@type": "CoordinateSystem",
              extent: [
                [-100, -100],
                [100, 100],
              ],
            },
          }
        : null,
  } as ModelicaClassInstance;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("Modelica 2D SVG Visual/Structural Regression Suite", () => {
  it("rasterizes all SVG primitives (<rect>, <circle>, <ellipse>, <line>, <polyline>, <polygon>, <path>) and scores identical SVGs 1.0", () => {
    const iconSvg = renderIconSvgString(makeIconClass(buildRichElectricalIconGraphics()))!;
    assert.ok(iconSvg.includes("<rect"));
    assert.ok(iconSvg.includes("<ellipse"));
    assert.ok(iconSvg.includes("<polyline"));
    assert.ok(iconSvg.includes("<polygon"));
    assert.ok(iconSvg.includes("<path"));

    const primitiveRichSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-100 -100 200 200">' +
      '<rect x="-70" y="-40" width="50" height="30" fill="rgb(20,120,220)" stroke="rgb(0,0,0)" stroke-width="1"/>' +
      '<circle cx="40" cy="-30" r="20" fill="rgb(230,80,40)" stroke="rgb(0,0,0)" stroke-width="1"/>' +
      '<ellipse cx="-40" cy="40" rx="25" ry="15" fill="rgb(60,180,75)" stroke="rgb(0,0,0)" stroke-width="1"/>' +
      '<line x1="-80" y1="80" x2="80" y2="80" stroke="rgb(0,0,0)" stroke-width="2"/>' +
      '<polyline points="-80,0 -40,-20 0,20 40,0" fill="none" stroke="rgb(128,0,128)" stroke-width="2"/>' +
      '<polygon points="20,20 70,20 45,65" fill="rgb(255,200,0)" stroke="rgb(0,0,0)" stroke-width="1"/>' +
      '<path d="M -10 -70 C 10 -90, 50 -90, 70 -70 L 70 -55 Z" fill="rgb(0,180,180)" stroke="rgb(0,0,0)" stroke-width="1"/>' +
      "</svg>";

    const raster: RasterCanvas = rasterizeSvgToGrid(primitiveRichSvg);
    assert.ok(raster.density.some((v) => v > 0));
    assert.equal(computeSvgVisualSimilarity(iconSvg, iconSvg), 1.0);
    assert.equal(computeSvgVisualSimilarity(primitiveRichSvg, primitiveRichSvg), 1.0);

    const diagramSvg = renderDiagramSvgString(buildCircuitDiagramClass())!;
    assert.equal(computeSvgVisualSimilarity(diagramSvg, diagramSvg), 1.0);
  });

  it("scores attribute-reordered SVGs >= 0.99", () => {
    const iconSvg = renderIconSvgString(makeIconClass(buildRichElectricalIconGraphics()))!;
    const reorderedIcon = reorderSvgTagAttributes(iconSvg);
    assert.notEqual(iconSvg, reorderedIcon);
    const iconScore = computeSvgVisualSimilarity(iconSvg, reorderedIcon);
    assert.ok(iconScore >= 0.99, `Expected attribute-reordered icon score >= 0.99, got ${iconScore}`);

    const diagramSvg = renderDiagramSvgString(buildCircuitDiagramClass())!;
    const reorderedDiagram = reorderSvgTagAttributes(diagramSvg);
    assert.notEqual(diagramSvg, reorderedDiagram);
    const diagramScore = computeSvgVisualSimilarity(diagramSvg, reorderedDiagram);
    assert.ok(diagramScore >= 0.99, `Expected attribute-reordered diagram score >= 0.99, got ${diagramScore}`);
  });

  it("drops below 0.90 when Icon primitives are shifted, omitted, or recolored", () => {
    const baseSvg = renderIconSvgString(makeIconClass(buildRichElectricalIconGraphics()))!;
    const shiftedSvg = renderIconSvgString(makeIconClass(buildRichElectricalIconGraphics({ rectOffsetX: 30 })))!;
    const missingSvg = renderIconSvgString(makeIconClass(buildRichElectricalIconGraphics({ omitCircle: true })))!;
    const recoloredSvg = renderIconSvgString(
      makeIconClass(buildRichElectricalIconGraphics({ fillColor: [220, 30, 30] })),
    )!;

    const shiftScore = computeSvgVisualSimilarity(baseSvg, shiftedSvg);
    const missingScore = computeSvgVisualSimilarity(baseSvg, missingSvg);
    const recolorScore = computeSvgVisualSimilarity(baseSvg, recoloredSvg);

    assert.ok(shiftScore < 0.9, `Expected shifted icon score < 0.90, got ${shiftScore}`);
    assert.ok(missingScore < 0.9, `Expected missing primitive icon score < 0.90, got ${missingScore}`);
    assert.ok(recolorScore < 0.9, `Expected recolored icon score < 0.90, got ${recolorScore}`);
  });

  it("drops below 0.90 when Diagram components or wires are shifted, omitted, or recolored", () => {
    const baseDiagram = renderDiagramSvgString(buildCircuitDiagramClass())!;
    const shiftedDiagram = renderDiagramSvgString(buildCircuitDiagramClass({ shiftResistorY: -45 }))!;
    const missingDiagram = renderDiagramSvgString(buildCircuitDiagramClass({ omitGround: true }))!;
    const recoloredDiagram = renderDiagramSvgString(buildCircuitDiagramClass({ wireColor: [220, 20, 20] }))!;

    const shiftScore = computeSvgVisualSimilarity(baseDiagram, shiftedDiagram);
    const missingScore = computeSvgVisualSimilarity(baseDiagram, missingDiagram);
    const recolorScore = computeSvgVisualSimilarity(baseDiagram, recoloredDiagram);

    assert.ok(shiftScore < 0.9, `Expected shifted diagram score < 0.90, got ${shiftScore}`);
    assert.ok(missingScore < 0.9, `Expected missing component diagram score < 0.90, got ${missingScore}`);
    assert.ok(recolorScore < 0.9, `Expected recolored wire diagram score < 0.90, got ${recolorScore}`);
  });
});
