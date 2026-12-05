// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fanoutBgaPackages } from "../src/ecad/engine/bga-fanout.js";
import { CM_ADVANCED_HDI_RULES, DEFAULT_DESIGN_RULES, runDRC, type DesignRules } from "../src/ecad/engine/drc.js";
import type { PCBLayout, PadDefinition } from "../src/ecad/gerber.js";
import type { Net, NetlistGraph, NetlistPin } from "../src/ecad/netlist.js";

function runLayoutDrc(layout: PCBLayout, rules: DesignRules) {
  return runDRC({
    traces: layout.traces.map((t) => ({
      points: [
        { x: t.start[0], y: t.start[1] },
        { x: t.end[0], y: t.end[1] },
      ],
      width: t.width,
      layer: t.layer,
      netId: t.net,
      selected: false,
    })),
    pads: layout.pads.map((p, idx) => ({
      center: { x: p.center[0], y: p.center[1] },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      ...(p.layers ? { layers: p.layers } : {}),
      ...(p.plated !== undefined ? { plated: p.plated } : {}),
      netId: p.net,
      component: p.component,
      pinName: `${p.component}.${idx + 1}`,
      selected: false,
    })),
    vias: layout.vias.map((v) => ({
      center: { x: v.center[0], y: v.center[1] },
      outerRadius: v.drill * 0.5 + v.annularRing,
      drillRadius: v.drill * 0.5,
      netId: v.net,
      selected: false,
    })),
    boardOutline: (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y })),
    rules,
    expectedNets: new Map(),
  });
}

function makeBgaLayout(opts: {
  refdes: string;
  rows: number;
  cols: number;
  pitchMm: number;
  padSizeMm: number;
  center?: [number, number];
  layer?: string;
  unconnectedCoords?: Set<string>;
  stackupLayers?: string[];
}): PCBLayout {
  const [cx, cy] = opts.center ?? [25, 25];
  const layer = opts.layer ?? "TopCopper";
  const rowLetters = "ABCDEFGHJKLMNPRTUVWY";

  const pads: PadDefinition[] = [];
  const pinNames: string[] = [];
  const nets: Net[] = [];

  for (let r = 0; r < opts.rows; r++) {
    for (let c = 0; c < opts.cols; c++) {
      const ballName = `${rowLetters[r]!}${c + 1}`;
      const px = cx + (c - (opts.cols - 1) * 0.5) * opts.pitchMm;
      const py = cy + (r - (opts.rows - 1) * 0.5) * opts.pitchMm;
      const isUnconnected = opts.unconnectedCoords?.has(`${r}:${c}`) ?? false;
      const netName = isUnconnected ? "" : `${opts.refdes}_${ballName}`;

      pads.push({
        center: [px, py],
        shape: "circle",
        width: opts.padSizeMm,
        height: opts.padSizeMm,
        drill: 0,
        layer,
        net: netName,
        component: opts.refdes,
      });

      pinNames.push(ballName);
      if (!isUnconnected) {
        const pin: NetlistPin = {
          name: `${opts.refdes}.${ballName}`,
          component: opts.refdes,
          localName: ballName,
        };
        nets.push({ id: netName, pins: [pin] });
      }
    }
  }

  const netlist: NetlistGraph = {
    components: [
      {
        name: opts.refdes,
        pins: pinNames,
        placement: { footprint: `BGA-${opts.rows * opts.cols}`, layer, x: cx, y: cy, angle: 0 },
      },
    ],
    nets,
    totalPins: pinNames.length,
    totalConnections: nets.length,
  };

  const stackup = opts.stackupLayers?.map((name, idx) => ({
    name,
    type: "CONDUCTOR" as const,
    sequence: idx + 1,
  }));

  return {
    traces: [],
    pads,
    vias: [],
    outline: {
      vertices: [
        [0, 0],
        [50, 0],
        [50, 50],
        [0, 50],
      ],
    },
    netlist,
    ...(stackup ? { stackup } : {}),
  };
}

describe("Automated BGA Escape Fanout", () => {
  it("fans out a 6x6 0.8mm BGA in dogbone/auto mode with quadrant symmetry, layer progression, and zero DRC violations", () => {
    const input = makeBgaLayout({
      refdes: "U1",
      rows: 6,
      cols: 6,
      pitchMm: 0.8,
      padSizeMm: 0.4,
    });

    const result = fanoutBgaPackages(input, { style: "auto" });

    // Immutability check
    assert.equal(input.traces.length, 0);
    assert.equal(input.vias.length, 0);

    assert.equal(result.summaries.length, 1);
    const summary = result.summaries[0]!;
    assert.equal(summary.refdes, "U1");
    assert.equal(summary.rows, 6);
    assert.equal(summary.cols, 6);
    assert.equal(summary.pitchMm, 0.8);
    assert.equal(summary.totalBalls, 36);
    assert.equal(summary.fannedOutBalls, 36);
    assert.equal(summary.skippedUnconnected, 0);
    assert.equal(summary.styleUsed, "dogbone");
    assert.equal(summary.balls.length, 36);

    // Quadrant symmetry: 9 balls per quadrant
    const quadCounts = { NW: 0, NE: 0, SW: 0, SE: 0 };
    for (const ball of summary.balls) {
      quadCounts[ball.quadrant]++;
    }
    assert.deepEqual(quadCounts, { NW: 9, NE: 9, SW: 9, SE: 9 });

    // Ring distribution & layer assignment: ring 0 (20 outer-direct), ring 1 (12 InnerCopper1), ring 2 (4 InnerCopper2)
    const ring0 = summary.balls.filter((b) => b.ring === 0);
    const ring1 = summary.balls.filter((b) => b.ring === 1);
    const ring2 = summary.balls.filter((b) => b.ring === 2);
    assert.equal(ring0.length, 20);
    assert.equal(ring1.length, 12);
    assert.equal(ring2.length, 4);

    assert.ok(
      ring0.every((b) => b.strategy === "outer-direct" && b.escapeLayer === "TopCopper" && b.viaPosition === undefined),
    );
    assert.ok(
      ring1.every((b) => b.strategy === "dogbone" && b.escapeLayer === "InnerCopper1" && b.viaPosition !== undefined),
    );
    assert.ok(
      ring2.every((b) => b.strategy === "dogbone" && b.escapeLayer === "InnerCopper2" && b.viaPosition !== undefined),
    );

    // Verify 16 vias added for the 16 interior balls and 45-degree dogbone stubs on TopCopper
    assert.equal(result.viasAdded, 16);
    assert.equal(result.layout.vias.length, 16);
    for (const ball of [...ring1, ...ring2]) {
      const pad = input.pads.find((p) => p.net === ball.netName)!;
      const vx = ball.viaPosition!.x;
      const vy = ball.viaPosition!.y;
      assert.ok(Math.abs(Math.abs(vx - pad.center[0]) - 0.4) < 1e-3, "Expected dx = ±pitch/2");
      assert.ok(Math.abs(Math.abs(vy - pad.center[1]) - 0.4) < 1e-3, "Expected dy = ±pitch/2");

      const dogboneTrace = result.layout.traces.find(
        (t) =>
          t.layer === "TopCopper" &&
          t.net === ball.netName &&
          Math.hypot(t.start[0] - pad.center[0], t.start[1] - pad.center[1]) < 1e-3,
      );
      assert.ok(dogboneTrace, `Expected 45-degree dogbone trace for ${ball.padName}`);
      assert.ok(Math.hypot(dogboneTrace.end[0] - vx, dogboneTrace.end[1] - vy) < 1e-3);
    }

    // Full DRC check against standard 5-mil design rules
    const drc = runLayoutDrc(result.layout, DEFAULT_DESIGN_RULES);
    assert.equal(
      drc.violations.length,
      0,
      `Expected 0 DRC violations, got: ${drc.violations.map((v) => v.message).join("; ")}`,
    );
  });

  it("auto-selects via-in-pad for a fine-pitch 4x4 0.4mm BGA with vias centered on pads and zero DRC violations", () => {
    const input = makeBgaLayout({
      refdes: "U2",
      rows: 4,
      cols: 4,
      pitchMm: 0.4,
      padSizeMm: 0.22,
    });

    const autoResult = fanoutBgaPackages(input, { style: "auto" });
    assert.equal(autoResult.summaries.length, 1);
    const summary = autoResult.summaries[0]!;
    assert.equal(summary.rows, 4);
    assert.equal(summary.cols, 4);
    assert.equal(summary.pitchMm, 0.4);
    assert.equal(summary.styleUsed, "via-in-pad");

    const outerBalls = summary.balls.filter((b) => b.ring === 0);
    const innerBalls = summary.balls.filter((b) => b.ring === 1);
    assert.equal(outerBalls.length, 12);
    assert.equal(innerBalls.length, 4);

    // Every via-in-pad ball has via centered directly on its pad and an escape stub on InnerCopper1
    assert.equal(autoResult.viasAdded, 4);
    for (const ball of innerBalls) {
      assert.equal(ball.strategy, "via-in-pad");
      assert.equal(ball.escapeLayer, "InnerCopper1");
      const pad = input.pads.find((p) => p.net === ball.netName)!;
      assert.ok(ball.viaPosition !== undefined);
      assert.ok(Math.abs(ball.viaPosition.x - pad.center[0]) < 1e-6);
      assert.ok(Math.abs(ball.viaPosition.y - pad.center[1]) < 1e-6);

      // Zero dogbone stub on TopCopper for via-in-pad balls
      const topStub = autoResult.layout.traces.find((t) => t.layer === "TopCopper" && t.net === ball.netName);
      assert.equal(topStub, undefined);

      // Short escape stub present on InnerCopper1
      const innerStub = autoResult.layout.traces.find((t) => t.layer === "InnerCopper1" && t.net === ball.netName);
      assert.ok(innerStub, `Expected InnerCopper1 escape stub for ${ball.padName}`);
    }

    const hdiRules: DesignRules = { ...CM_ADVANCED_HDI_RULES, checkCopperBalance: false };
    const drc = runLayoutDrc(autoResult.layout, hdiRules);
    assert.equal(
      drc.violations.length,
      0,
      `Expected 0 HDI DRC violations, got: ${drc.violations.map((v) => v.message).join("; ")}`,
    );

    // Explicit via-in-pad override also works on coarser 0.8mm BGA
    const coarseBga = makeBgaLayout({
      refdes: "U3",
      rows: 4,
      cols: 4,
      pitchMm: 0.8,
      padSizeMm: 0.4,
    });
    const forcedViaInPad = fanoutBgaPackages(coarseBga, { style: "via-in-pad" });
    assert.equal(forcedViaInPad.summaries[0]!.styleUsed, "via-in-pad");
    assert.equal(forcedViaInPad.viasAdded, 4);
  });

  it("supports componentRefs filtering, ignores QFN/non-BGA parts, skips unconnected pads, and avoids duplicate vias", () => {
    const bga1 = makeBgaLayout({
      refdes: "U1",
      rows: 4,
      cols: 4,
      pitchMm: 0.8,
      padSizeMm: 0.4,
      center: [15, 25],
      unconnectedCoords: new Set(["1:1", "0:0"]),
    });
    const bga2 = makeBgaLayout({
      refdes: "U2",
      rows: 3,
      cols: 3,
      pitchMm: 0.65,
      padSizeMm: 0.32,
      center: [35, 25],
      layer: "F.Cu",
      stackupLayers: ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"],
    });

    // Add a 16-pin QFN (perimeter-only elongated pads) and a 2-pin resistor
    const qfnPads: PadDefinition[] = [];
    for (let i = 0; i < 4; i++) {
      const offset = (i - 1.5) * 0.5;
      qfnPads.push(
        {
          center: [25 + offset, 8],
          shape: "rect",
          width: 0.25,
          height: 0.7,
          drill: 0,
          layer: "TopCopper",
          net: `QFN_N${i}`,
          component: "U3",
        },
        {
          center: [25 + offset, 12],
          shape: "rect",
          width: 0.25,
          height: 0.7,
          drill: 0,
          layer: "TopCopper",
          net: `QFN_S${i}`,
          component: "U3",
        },
        {
          center: [23, 10 + offset],
          shape: "rect",
          width: 0.7,
          height: 0.25,
          drill: 0,
          layer: "TopCopper",
          net: `QFN_W${i}`,
          component: "U3",
        },
        {
          center: [27, 10 + offset],
          shape: "rect",
          width: 0.7,
          height: 0.25,
          drill: 0,
          layer: "TopCopper",
          net: `QFN_E${i}`,
          component: "U3",
        },
      );
    }
    const resPads: PadDefinition[] = [
      {
        center: [5, 5],
        shape: "rect",
        width: 0.9,
        height: 1.1,
        drill: 0,
        layer: "TopCopper",
        net: "VCC",
        component: "R1",
      },
      {
        center: [7, 5],
        shape: "rect",
        width: 0.9,
        height: 1.1,
        drill: 0,
        layer: "TopCopper",
        net: "GND",
        component: "R1",
      },
    ];

    const combined: PCBLayout = {
      traces: [],
      pads: [...bga1.pads, ...bga2.pads, ...qfnPads, ...resPads],
      vias: [],
      outline: bga1.outline,
      netlist: {
        components: [...bga1.netlist.components, ...bga2.netlist.components],
        nets: [...bga1.netlist.nets, ...bga2.netlist.nets],
        totalPins: bga1.netlist.totalPins + bga2.netlist.totalPins,
        totalConnections: bga1.netlist.totalConnections + bga2.netlist.totalConnections,
      },
    };

    // Filtered to U2 only -> ignores U1, QFN U3, and R1
    const filtered = fanoutBgaPackages(combined, { componentRefs: ["U2"] });
    assert.equal(filtered.summaries.length, 1);
    assert.equal(filtered.summaries[0]!.refdes, "U2");
    assert.equal(filtered.summaries[0]!.totalBalls, 9);
    assert.equal(filtered.summaries[0]!.fannedOutBalls, 9);
    const u2Inner = filtered.summaries[0]!.balls.filter((b) => b.ring === 1);
    assert.equal(u2Inner.length, 1);
    assert.equal(u2Inner[0]!.escapeLayer, "In1.Cu");

    // Auto-detect all BGAs -> detects U1 & U2, ignores QFN U3 and R1; skips 2 unconnected balls on U1
    const autoAll = fanoutBgaPackages(combined);
    assert.equal(autoAll.summaries.length, 2);
    const u1Summary = autoAll.summaries.find((s) => s.refdes === "U1")!;
    assert.equal(u1Summary.totalBalls, 16);
    assert.equal(u1Summary.skippedUnconnected, 2);
    assert.equal(u1Summary.fannedOutBalls, 14);
    assert.equal(
      autoAll.summaries.find((s) => s.refdes === "U3"),
      undefined,
    );
    assert.equal(
      autoAll.summaries.find((s) => s.refdes === "R1"),
      undefined,
    );

    // Idempotency: re-running does not duplicate existing vias or traces
    const rerun = fanoutBgaPackages(autoAll.layout);
    assert.equal(rerun.viasAdded, 0);
    assert.equal(rerun.tracksAdded, 0);
    assert.equal(rerun.layout.vias.length, autoAll.layout.vias.length);
  });

  it("handles empty and non-BGA layouts gracefully", () => {
    const emptyLayout: PCBLayout = {
      traces: [],
      pads: [
        {
          center: [10, 10],
          shape: "rect",
          width: 1.0,
          height: 1.2,
          drill: 0,
          layer: "TopCopper",
          net: "A",
          component: "R1",
        },
        {
          center: [12, 10],
          shape: "rect",
          width: 1.0,
          height: 1.2,
          drill: 0,
          layer: "TopCopper",
          net: "B",
          component: "R1",
        },
      ],
      vias: [],
      outline: null,
      netlist: { components: [], nets: [], totalPins: 0, totalConnections: 0 },
    };

    const result = fanoutBgaPackages(emptyLayout);
    assert.equal(result.summaries.length, 0);
    assert.equal(result.tracksAdded, 0);
    assert.equal(result.viasAdded, 0);
    assert.notEqual(result.layout, emptyLayout);
  });
});
