// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildPcbSpatialIndex, PcbSpatialIndex, type SpatialBounds } from "../src/ecad/engine/spatial-index.js";
import type { PadDefinition, PCBLayout, TraceSegment, ViaDefinition } from "../src/ecad/gerber.js";
import type { NetlistComponent } from "../src/ecad/netlist.js";

function makeEmptyLayout(): PCBLayout {
  return {
    traces: [],
    pads: [],
    vias: [],
    outline: null,
    netlist: {
      nets: [],
      components: [],
      totalPins: 0,
      totalConnections: 0,
    },
  };
}

function makeRetro64ScaleLayout(): PCBLayout {
  const boardW = 160;
  const boardH = 100;
  const pads: PadDefinition[] = [];
  const traces: TraceSegment[] = [];
  const vias: ViaDefinition[] = [];
  const components: NetlistComponent[] = [];

  // 250 4-pin components = 1,000 pads distributed across 160x100 mm
  const cols = 25;
  const rows = 10;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const compName = `U${r * cols + c + 1}`;
      const cx = 4 + c * 6.2;
      const cy = 4 + r * 9.5;
      components.push({
        name: compName,
        pins: ["1", "2", "3", "4"],
        placement: { footprint: "SOIC-4", layer: "TopCopper", x: cx, y: cy, angle: 0 },
      });
      for (let p = 0; p < 4; p++) {
        const px = cx + (p < 2 ? -0.8 : 0.8);
        const py = cy + (p % 2 === 0 ? -0.6 : 0.6);
        pads.push({
          center: [px, py],
          shape: "rect",
          width: 0.6,
          height: 0.4,
          drill: 0,
          layer: "TopCopper",
          net: `NET_${(r * cols + c + p) % 64}`,
          component: compName,
        });
      }
    }
  }

  // 6,200 trace segments spread evenly across the 160x100 mm board
  for (let i = 0; i < 6200; i++) {
    const x1 = ((i * 73) % 1540) / 10 + 2;
    const y1 = ((i * 47) % 940) / 10 + 2;
    const horiz = i % 2 === 0;
    const x2 = horiz ? x1 + 2.5 : x1 + 1.2;
    const y2 = horiz ? y1 : y1 + 2.0;
    traces.push({
      start: [x1, y1],
      end: [x2, y2],
      width: 0.2,
      layer: i % 3 === 0 ? "BottomCopper" : "TopCopper",
      net: `NET_${i % 64}`,
    });
  }

  // 600 vias distributed across the board
  for (let i = 0; i < 600; i++) {
    const vx = ((i * 53) % 1520) / 10 + 3;
    const vy = ((i * 37) % 920) / 10 + 3;
    vias.push({
      center: [vx, vy],
      drill: 0.3,
      annularRing: 0.15,
      net: `NET_${i % 64}`,
    });
  }

  return {
    traces,
    pads,
    vias,
    outline: {
      vertices: [
        [0, 0],
        [boardW, 0],
        [boardW, boardH],
        [0, boardH],
      ],
    },
    netlist: {
      nets: [],
      components,
      totalPins: pads.length,
      totalConnections: 0,
    },
  };
}

describe("PcbSpatialIndex", () => {
  it("builds a Retro64-scale index fast and culls small viewports effectively", () => {
    const layout = makeRetro64ScaleLayout();
    assert.equal(layout.pads.length, 1000);
    assert.equal(layout.traces.length, 6200);
    assert.equal(layout.vias.length, 600);

    const t0 = performance.now();
    const index = buildPcbSpatialIndex(layout);
    const buildMs = performance.now() - t0;

    assert.ok(buildMs < 250, `Expected buildMs < 250ms, got ${buildMs.toFixed(2)}ms`);
    assert.ok(index.cellSizeMm >= 2 && index.cellSizeMm <= 10);

    const viewport: SpatialBounds = { minX: 20, minY: 20, maxX: 35, maxY: 35 };
    const result = index.queryRect(viewport);

    assert.ok(result.traceIndices.length > 0, "Expected traces inside viewport");
    assert.ok(
      result.traceIndices.length < 500,
      `Expected small subset of 6200 traces, got ${result.traceIndices.length}`,
    );
    assert.ok(result.padIndices.length > 0, "Expected pads inside viewport");
    assert.ok(result.padIndices.length < 100);
    assert.ok(result.viaIndices.length > 0, "Expected vias inside viewport");
    assert.ok(result.viaIndices.length < 100);
    assert.ok(result.components.length > 0, "Expected components inside viewport");

    // Verify all returned trace indices actually overlap the query bounds
    for (const idx of result.traceIndices) {
      const t = layout.traces[idx]!;
      const hw = t.width * 0.5;
      const minX = Math.min(t.start[0], t.end[0]) - hw;
      const maxX = Math.max(t.start[0], t.end[0]) + hw;
      const minY = Math.min(t.start[1], t.end[1]) - hw;
      const maxY = Math.max(t.start[1], t.end[1]) + hw;
      assert.ok(maxX >= viewport.minX && minX <= viewport.maxX && maxY >= viewport.minY && minY <= viewport.maxY);
    }
  });

  it("enforces hitTestPoint priority: pad > via > trace > component, then distanceMm", () => {
    const layout = makeEmptyLayout();
    layout.netlist.components.push({
      name: "U1",
      pins: ["1", "2"],
      placement: { footprint: "SOIC-8", layer: "TopCopper", x: 10, y: 10, angle: 0 },
    });
    layout.pads.push(
      {
        center: [10, 10],
        shape: "circle",
        width: 1.0,
        height: 1.0,
        drill: 0,
        layer: "TopCopper",
        net: "VCC",
        component: "U1",
      },
      {
        center: [14, 10],
        shape: "circle",
        width: 1.0,
        height: 1.0,
        drill: 0,
        layer: "TopCopper",
        net: "GND",
        component: "U1",
      },
    );
    layout.vias.push({
      center: [10, 10],
      drill: 0.4,
      annularRing: 0.2,
      net: "VCC",
    });
    layout.traces.push({
      start: [9, 10],
      end: [11, 10],
      width: 0.25,
      layer: "TopCopper",
      net: "VCC",
    });

    const index = new PcbSpatialIndex(layout);
    const hits = index.hitTestPoint(10, 10, 0.25);

    assert.equal(hits.length, 4);
    assert.deepEqual(
      hits.map((h) => h.kind),
      ["pad", "via", "trace", "component"],
    );
    assert.equal(hits[0]!.index, 0);
    assert.equal(hits[0]!.component, "U1");
    assert.equal(hits[0]!.net, "VCC");
    assert.equal(hits[0]!.distanceMm, 0);
    assert.equal(hits[1]!.net, "VCC");
    assert.equal(hits[2]!.net, "VCC");
    assert.equal(hits[3]!.component, "U1");
    assert.equal(hits[3]!.index, 0);
  });

  it("evaluates exact rotated rectangular, circular, oval, and roundrect pad hits", () => {
    const layout = makeEmptyLayout();
    // Index 0: 45-degree rotated rect pad (4mm x 1mm) centered at (20, 20)
    layout.pads.push({
      center: [20, 20],
      shape: "rect",
      width: 4,
      height: 1,
      rotation: 45,
      drill: 0,
      layer: "TopCopper",
      net: "SIG_ROT",
      component: "J1",
    });
    // Index 1: circular pad (diameter 2mm -> radius 1mm) centered at (40, 20)
    layout.pads.push({
      center: [40, 20],
      shape: "circle",
      width: 2,
      height: 2,
      drill: 0,
      layer: "TopCopper",
      net: "SIG_CIRC",
      component: "J2",
    });
    // Index 2: oval (obround) pad (3mm x 1mm) centered at (60, 20)
    layout.pads.push({
      center: [60, 20],
      shape: "oval",
      width: 3,
      height: 1,
      drill: 0,
      layer: "TopCopper",
      net: "SIG_OVAL",
      component: "J3",
    });
    // Index 3: roundrect pad (2mm x 2mm, chamferRatio 0.25) centered at (80, 20)
    layout.pads.push({
      center: [80, 20],
      shape: "roundrect",
      width: 2,
      height: 2,
      chamferRatio: 0.25,
      drill: 0,
      layer: "TopCopper",
      net: "SIG_RR",
      component: "J4",
    });

    const index = new PcbSpatialIndex(layout, 4);

    // Along the 45° major axis at distance 1.5mm from center (inside half-width 2.0mm)
    const s = Math.SQRT1_2;
    const insideRot = index.hitTestPoint(20 + 1.5 * s, 20 + 1.5 * s, 0.05);
    assert.equal(insideRot[0]?.kind, "pad");
    assert.equal(insideRot[0]?.index, 0);
    assert.equal(insideRot[0]?.distanceMm, 0);

    // Point at (21.5, 20): inside unrotated 4x1 rect, but outside 45° rotated 4x1 rect
    // Local coords: lx = 1.5 * s = 1.0607 (<= 2), ly = -1.5 * s = -1.0607 (> 0.5), dist = 0.5607mm
    const outsideRot = index.hitTestPoint(21.5, 20, 0.25);
    assert.equal(
      outsideRot.some((h) => h.kind === "pad"),
      false,
    );
    const withinLargerTol = index.hitTestPoint(21.5, 20, 0.6);
    const padHit = withinLargerTol.find((h) => h.kind === "pad");
    assert.ok(padHit !== undefined);
    assert.ok(Math.abs(padHit.distanceMm - (1.5 * s - 0.5)) < 1e-9);

    // Circular pad: radius 1.0mm; point at (41.1, 20) is 0.1mm from perimeter
    const circHit = index.hitTestPoint(41.1, 20, 0.25).find((h) => h.kind === "pad");
    assert.ok(circHit !== undefined);
    assert.equal(circHit.index, 1);
    assert.ok(Math.abs(circHit.distanceMm - 0.1) < 1e-9);

    // Circular pad: corner of bounding box (40.95, 20.95) is sqrt(0.95^2 + 0.95^2) = 1.3435mm -> 0.3435mm away
    const circCornerMiss = index.hitTestPoint(40.95, 20.95, 0.25).find((h) => h.kind === "pad");
    assert.equal(circCornerMiss, undefined);

    // Oval pad: 3x1 -> r=0.5, segment [-1, 1]; point (61.2, 20.3) -> dx=0.2, dy=0.3, hypot=0.36055 <= 0.5 (inside!)
    const ovalHit = index.hitTestPoint(61.2, 20.3, 0.01).find((h) => h.kind === "pad");
    assert.ok(ovalHit !== undefined);
    assert.equal(ovalHit.index, 2);
    assert.equal(ovalHit.distanceMm, 0);

    // Roundrect pad: 2x2 with chamferRatio 0.25 -> cornerR = 0.5, inner box [-0.5, 0.5]
    // At corner (80.9, 20.9): qx=0.4, qy=0.4, dist = hypot(0.4, 0.4) - 0.5 = 0.06568mm
    const rrCorner = index.hitTestPoint(80.9, 20.9, 0.1).find((h) => h.kind === "pad");
    assert.ok(rrCorner !== undefined);
    assert.equal(rrCorner.index, 3);
    assert.ok(Math.abs(rrCorner.distanceMm - (Math.hypot(0.4, 0.4) - 0.5)) < 1e-9);
  });

  it("recalls diagonal traces, vias, and sorts same-kind hits by ascending distance", () => {
    const layout = makeEmptyLayout();
    layout.traces.push(
      { start: [0, 0], end: [20, 20], width: 0.4, layer: "TopCopper", net: "DIAG" },
      { start: [0, 0.6], end: [20, 0.6], width: 0.2, layer: "TopCopper", net: "NEAR" },
      { start: [0, 0.8], end: [20, 0.8], width: 0.2, layer: "TopCopper", net: "FAR" },
    );
    layout.vias.push({
      center: [30, 30],
      drill: 0.4,
      annularRing: 0.2, // outer radius = 0.4
      net: "VIA_NET",
    });

    const index = new PcbSpatialIndex(layout, 2);

    // Diagonal trace at (10, 10)
    const diagHits = index.hitTestPoint(10, 10, 0.1);
    assert.equal(diagHits.length, 1);
    assert.equal(diagHits[0]!.kind, "trace");
    assert.equal(diagHits[0]!.index, 0);
    assert.equal(diagHits[0]!.distanceMm, 0);

    // Far from diagonal in its AABB (e.g. (18, 2)) should NOT hit or show up in queryRect
    assert.equal(index.hitTestPoint(18, 2, 0.5).length, 0);
    const offDiagRect = index.queryRect({ minX: 17, minY: 1, maxX: 19, maxY: 3 });
    assert.equal(offDiagRect.traceIndices.includes(0), false);

    // Same-kind distance sorting between NEAR (y=0.6, hw=0.1 -> dist to y=0.45 is 0.05) and FAR (y=0.8, hw=0.1 -> dist is 0.25)
    const multiTraceHits = index.hitTestPoint(10, 0.45, 0.3);
    assert.deepEqual(
      multiTraceHits.map((h) => h.net),
      ["NEAR", "FAR"],
    );
    assert.ok(multiTraceHits[0]!.distanceMm < multiTraceHits[1]!.distanceMm);

    // Via outer radius = 0.4; at (30.5, 30) distance is 0.1mm
    const viaHits = index.hitTestPoint(30.5, 30, 0.2);
    assert.equal(viaHits.length, 1);
    assert.equal(viaHits[0]!.kind, "via");
    assert.equal(viaHits[0]!.net, "VIA_NET");
    assert.ok(Math.abs(viaHits[0]!.distanceMm - 0.1) < 1e-9);
  });

  it("deduplicates multi-cell primitives in queryRect and indexes padless netlist components", () => {
    const layout = makeEmptyLayout();
    layout.netlist.components.push(
      {
        name: "U_LARGE",
        pins: ["1", "2"],
        placement: { footprint: "DIP-8", layer: "TopCopper", x: 5, y: 5, angle: 0 },
      },
      {
        name: "M_HOLE",
        pins: [],
        placement: { footprint: "MountingHole", layer: "TopCopper", x: 15, y: 15, angle: 0 },
      },
    );
    layout.pads.push(
      {
        center: [0, 0],
        shape: "rect",
        width: 1,
        height: 1,
        drill: 0,
        layer: "TopCopper",
        net: "A",
        component: "U_LARGE",
      },
      {
        center: [10, 10],
        shape: "rect",
        width: 1,
        height: 1,
        drill: 0,
        layer: "TopCopper",
        net: "B",
        component: "U_LARGE",
      },
    );
    layout.traces.push({
      start: [0, 0],
      end: [10, 0],
      width: 0.2,
      layer: "TopCopper",
      net: "A",
    });

    // Small cellSizeMm forces U_LARGE and trace 0 across 5+ grid cells
    const index = new PcbSpatialIndex(layout, 2);
    const res = index.queryRect({ minX: -1, minY: -1, maxX: 16, maxY: 16 });

    assert.deepEqual(res.padIndices, [0, 1]);
    assert.deepEqual(res.traceIndices, [0]);
    assert.deepEqual(res.components, ["U_LARGE", "M_HOLE"]);

    // Empty / inverted rect returns empty results
    assert.deepEqual(index.queryRect({ minX: 10, minY: 10, maxX: 5, maxY: 5 }), {
      padIndices: [],
      traceIndices: [],
      viaIndices: [],
      components: [],
    });
  });
});
