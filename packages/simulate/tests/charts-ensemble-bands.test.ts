// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderDatasetCanvas, type Canvas2DContextLike, type IndexedDataset } from "../src/charts/index.js";

function createMockCanvasContext() {
  const calls: string[] = [];
  const ctx: Canvas2DContextLike = {
    fillStyle: "#000",
    strokeStyle: "#000",
    lineWidth: 1,
    font: "11px sans-serif",
    textAlign: "left",
    textBaseline: "top",
    globalAlpha: 1,
    save: () => calls.push("save"),
    restore: () => calls.push("restore"),
    scale: () => calls.push("scale"),
    clearRect: () => calls.push("clearRect"),
    fillRect: () => calls.push("fillRect"),
    strokeRect: () => calls.push("strokeRect"),
    beginPath: () => calls.push("beginPath"),
    closePath: () => calls.push("closePath"),
    rect: () => calls.push("rect"),
    clip: () => calls.push("clip"),
    moveTo: () => calls.push("moveTo"),
    lineTo: () => calls.push("lineTo"),
    arc: () => calls.push("arc"),
    fill: () => calls.push("fill"),
    stroke: () => calls.push("stroke"),
    setLineDash: () => calls.push("setLineDash"),
    fillText: (_txt: string) => calls.push("fillText"),
  };
  return { ctx, calls };
}

describe("Charts Canvas2D Ensemble Shaded Bands & Density Rendering", () => {
  it("renders quantile bands, guaranteed hatched bands, density grid, verification limits, and cursor marginal strip", () => {
    const dataset: IndexedDataset = {
      indexAxis: { name: "time", label: "Time", unit: "s" },
      indexValues: [0, 0.25, 0.5, 0.75, 1.0],
      series: [{ name: "x", values: [1.0, 0.8, 0.4, -0.1, -0.3] }],
    };

    const { ctx, calls } = createMockCanvasContext();
    const res = renderDatasetCanvas(ctx, dataset, {
      width: 640,
      height: 360,
      mode: "overlay",
      isDark: true,
      cursors: { c1: 0.5 },
      overlay: {
        ensembleDisplayMode: "density",
        cursorTime: 0.25,
        bands: {
          x: [
            {
              id: "x:guaranteed",
              label: "Zonotope",
              semantics: "guaranteed",
              lo: [0.9, 0.6, 0.1, -0.4, -0.6],
              hi: [1.1, 1.0, 0.9, 0.5, 0.2],
              opacity: 0.2,
              strokeStyle: "solid",
              hatch: true,
            },
          ],
        },
        densityGrids: {
          x: {
            width: 4,
            height: 4,
            yMin: -1,
            yMax: 2,
            counts: [0, 2, 0, 0, 1, 5, 3, 0, 0, 4, 8, 2, 0, 0, 1, 3],
          },
        },
        verificationLimits: [
          {
            variable: "x",
            value: 0.85,
            label: "max: 0.85",
            violated: true,
            direction: "max",
          },
        ],
        marginalSamplesAtCursor: {
          x: [0.1, 0.2, 0.35, 0.4, 0.42, 0.45, 0.5, 0.7],
        },
      },
    });

    assert.equal(res.mode, "overlay");
    assert.ok(res.plotRect.width > 100);
    assert.ok(calls.includes("fill"));
    assert.ok(calls.includes("fillRect"));
    assert.ok(calls.includes("stroke"));
    assert.ok(calls.includes("clip"));
  });
});
