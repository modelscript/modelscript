// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { autoroutePcbLayout } from "../src/ecad/engine/autorouter.js";
import { DEFAULT_DESIGN_RULES, runDRC, type DRCInput } from "../src/ecad/engine/drc.js";
import type { PCBLayout, PadDefinition } from "../src/ecad/gerber.js";
import type { NetlistGraph } from "../src/ecad/netlist.js";

function buildNetlistFromPads(pads: readonly PadDefinition[]): NetlistGraph {
  const byNet = new Map<string, { name: string; component: string; localName: string }[]>();
  const byComp = new Map<string, string[]>();
  pads.forEach((p, idx) => {
    const pinNum = String(idx + 1);
    const compPins = byComp.get(p.component) ?? [];
    compPins.push(pinNum);
    byComp.set(p.component, compPins);
    if (p.net) {
      const arr = byNet.get(p.net) ?? [];
      arr.push({ name: `${p.component}.${pinNum}`, component: p.component, localName: pinNum });
      byNet.set(p.net, arr);
    }
  });
  const nets = [...byNet.entries()].map(([id, pins]) => ({ id, pins }));
  const components = [...byComp.entries()].map(([name, pins]) => ({ name, pins, placement: null }));
  return {
    nets,
    components,
    totalPins: pads.length,
    totalConnections: nets.reduce((acc, n) => acc + Math.max(0, n.pins.length - 1), 0),
  };
}

function layoutToDrcInput(layout: PCBLayout, clearanceMm = 0.2): DRCInput {
  const expectedNets = new Map<string, string[]>();
  for (const n of layout.netlist.nets) {
    expectedNets.set(
      n.id,
      n.pins.map((p) => p.name),
    );
  }
  return {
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
      netId: p.net,
      component: p.component,
      pinName: String(idx + 1),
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
    rules: {
      ...DEFAULT_DESIGN_RULES,
      minClearance: clearanceMm,
      minTraceWidth: 0.2,
      minViaDrill: 0.25,
      minAnnularRing: 0.1,
      boardEdgeClearance: 0.2,
    },
    expectedNets,
    ...(layout.keepouts ? { keepoutZones: layout.keepouts } : {}),
  };
}

describe("@modelscript/cad — Multi-Layer PathFinder Autorouter", () => {
  it("routes single-layer traces around pad obstacles cleanly without DRC shorts", () => {
    const pads: PadDefinition[] = [
      // Target net SIG_A from left (5, 10) to right (25, 10)
      {
        center: [5, 10],
        shape: "circle",
        width: 1.4,
        height: 1.4,
        drill: 0,
        layer: "F.Cu",
        net: "SIG_A",
        component: "J1",
      },
      {
        center: [25, 10],
        shape: "circle",
        width: 1.4,
        height: 1.4,
        drill: 0,
        layer: "F.Cu",
        net: "SIG_A",
        component: "J2",
      },
      // Blocking wall of other-net pads right across x = 15, y = 7..13
      {
        center: [15, 7.5],
        shape: "rect",
        width: 1.8,
        height: 1.8,
        drill: 0,
        layer: "F.Cu",
        net: "OBS",
        component: "U1",
      },
      {
        center: [15, 10],
        shape: "rect",
        width: 1.8,
        height: 1.8,
        drill: 0,
        layer: "F.Cu",
        net: "OBS",
        component: "U1",
      },
      {
        center: [15, 12.5],
        shape: "rect",
        width: 1.8,
        height: 1.8,
        drill: 0,
        layer: "F.Cu",
        net: "OBS",
        component: "U1",
      },
    ];
    const layout: PCBLayout = {
      traces: [],
      pads,
      vias: [],
      outline: {
        vertices: [
          [0, 0],
          [30, 0],
          [30, 20],
          [0, 20],
        ],
      },
      netlist: buildNetlistFromPads(pads),
    };

    const result = autoroutePcbLayout(layout, {
      layers: ["F.Cu"],
      gridStepMm: 0.25,
      trackWidthMm: 0.25,
      clearanceMm: 0.2,
      netFilter: ["SIG_A"],
    });

    assert.equal(result.report.converged, true);
    assert.deepEqual(result.report.routedNets, ["SIG_A"]);
    assert.equal(result.report.unroutedNets.length, 0);
    assert.equal(result.report.totalVias, 0);
    assert.ok(result.layout.traces.length >= 2, "Expected multi-segment detour around pad wall");

    // Total length must be strictly longer than straight-line distance (20mm) because of the obstacle
    const len = result.report.netLengthsMm["SIG_A"] ?? 0;
    assert.ok(len > 20.5, `Expected detoured length > 20.5mm, got ${len}`);

    // Verify 0 DRC clearance / short violations
    const drc = runDRC(layoutToDrcInput(result.layout, 0.2));
    const clearanceErrors = drc.violations.filter((v) => v.severity === "error");
    assert.equal(clearanceErrors.length, 0, `Unexpected DRC errors: ${JSON.stringify(clearanceErrors)}`);
  });

  it("routes 2-layer crossing nets with PathFinder rip-up/reroute and via transitions with 0 DRC violations", () => {
    // Two crossing nets on SMD F.Cu pads inside a 2-layer board:
    // NET_H: (5, 10) <-> (25, 10)
    // NET_V: (15, 4) <-> (15, 16)
    // Plus a third parallel net NET_P: (5, 10.25? no, 5, 11.5) <-> (25, 11.5) to force congestion negotiation
    const pads: PadDefinition[] = [
      {
        center: [5, 10],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "NET_H",
        component: "P1",
      },
      {
        center: [25, 10],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "NET_H",
        component: "P2",
      },
      {
        center: [15, 4],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "NET_V",
        component: "P3",
      },
      {
        center: [15, 16],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "NET_V",
        component: "P4",
      },
      // Add blocking F.Cu keepout bar around x=15 so NET_H or NET_V cannot both stay on F.Cu without detours/vias,
      // actually keepout on F.Cu across y=6..14 at x=12..18? No, NET_V pads are at (15,4) and (15,16) on F.Cu!
      // Instead, surround (15, 10) on F.Cu with pads of NET_BOX except a narrow B.Cu corridor, OR use a guard ring!
      {
        center: [5, 12],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "NET_H2",
        component: "P5",
      },
      {
        center: [25, 12],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "NET_H2",
        component: "P6",
      },
    ];
    const layout: PCBLayout = {
      traces: [],
      pads,
      vias: [],
      outline: {
        vertices: [
          [0, 0],
          [30, 0],
          [30, 20],
          [0, 20],
        ],
      },
      // Keepout on F.Cu along x=13..17, y=7..14 forces crossing traces onto B.Cu via vias!
      keepouts: [
        {
          layer: "F.Cu",
          vertices: [
            [13, 7],
            [17, 7],
            [17, 14],
            [13, 14],
          ],
          noTracks: true,
          noVias: false,
        },
      ],
      netlist: buildNetlistFromPads(pads),
    };

    const result = autoroutePcbLayout(layout, {
      layers: ["F.Cu", "B.Cu"],
      gridStepMm: 0.25,
      trackWidthMm: 0.25,
      viaDiameterMm: 0.6,
      viaDrillMm: 0.3,
      clearanceMm: 0.2,
      maxIterations: 16,
    });

    assert.equal(result.report.converged, true);
    assert.equal(result.report.unroutedConnections, 0);
    assert.equal(result.report.unroutedNets.length, 0);
    assert.ok(result.report.totalVias >= 2, `Expected layer-transition vias, got ${result.report.totalVias}`);
    assert.ok(
      result.layout.traces.some((t) => t.layer === "B.Cu"),
      "Expected traces routed on B.Cu",
    );
    assert.ok(
      result.layout.traces.some((t) => t.layer === "F.Cu"),
      "Expected traces routed on F.Cu",
    );

    const drc = runDRC(layoutToDrcInput(result.layout, 0.2));
    const errors = drc.violations.filter((v) => v.severity === "error");
    assert.equal(errors.length, 0, `Unexpected DRC errors: ${JSON.stringify(errors)}`);
    const unconnected = drc.violations.filter((v) => v.rule === "unconnected-net");
    assert.equal(unconnected.length, 0, `Unexpected unconnected nets: ${JSON.stringify(unconnected)}`);
  });

  it("forces PathFinder negotiated rip-up & reroute across congested single-corridor nets", () => {
    // 3 nets crossing a narrow 2-layer corridor with no keepout:
    // NET_1: (4, 10) -> (26, 10)
    // NET_2: (15, 3) -> (15, 17)
    // NET_3: (4, 4) -> (26, 16) (diagonal crossing (15, 10))
    const pads: PadDefinition[] = [
      {
        center: [4, 10],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "NET_1",
        component: "A1",
      },
      {
        center: [26, 10],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "NET_1",
        component: "A2",
      },
      {
        center: [15, 3],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "NET_2",
        component: "B1",
      },
      {
        center: [15, 17],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "NET_2",
        component: "B2",
      },
      {
        center: [4, 4],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "NET_3",
        component: "C1",
      },
      {
        center: [26, 16],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "NET_3",
        component: "C2",
      },
    ];
    const layout: PCBLayout = {
      traces: [],
      pads,
      vias: [],
      outline: {
        vertices: [
          [0, 0],
          [30, 0],
          [30, 20],
          [0, 20],
        ],
      },
      netlist: buildNetlistFromPads(pads),
    };

    const result = autoroutePcbLayout(layout, {
      layers: ["F.Cu", "B.Cu"],
      gridStepMm: 0.25,
      trackWidthMm: 0.25,
      clearanceMm: 0.2,
      maxIterations: 16,
    });

    assert.equal(result.report.converged, true);
    assert.equal(result.report.routedNets.length, 3);
    assert.ok(result.report.iterations >= 1);

    const drc = runDRC(layoutToDrcInput(result.layout, 0.2));
    const errors = drc.violations.filter((v) => v.severity === "error");
    assert.equal(errors.length, 0, `Expected 0 DRC errors, got: ${JSON.stringify(errors)}`);
  });

  it("decomposes 3+ pin nets via Prim's MST and respects netFilter and length-matching meanders", () => {
    const pads: PadDefinition[] = [
      // 4-pin star/tree net BUS_CLK
      {
        center: [4, 4],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "BUS_CLK",
        component: "U1",
      },
      {
        center: [10, 4],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "BUS_CLK",
        component: "U2",
      },
      {
        center: [10, 10],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "BUS_CLK",
        component: "U3",
      },
      {
        center: [18, 10],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "BUS_CLK",
        component: "U4",
      },
      // Diff pair DP / DN with unequal straight distances so meander tuning kicks in
      {
        center: [4, 15],
        shape: "circle",
        width: 1.0,
        height: 1.0,
        drill: 0,
        layer: "F.Cu",
        net: "USB_DP",
        component: "J1",
      },
      {
        center: [24, 15],
        shape: "circle",
        width: 1.0,
        height: 1.0,
        drill: 0,
        layer: "F.Cu",
        net: "USB_DP",
        component: "J2",
      },
      {
        center: [6, 17],
        shape: "circle",
        width: 1.0,
        height: 1.0,
        drill: 0,
        layer: "F.Cu",
        net: "USB_DN",
        component: "J1",
      },
      {
        center: [20, 17],
        shape: "circle",
        width: 1.0,
        height: 1.0,
        drill: 0,
        layer: "F.Cu",
        net: "USB_DN",
        component: "J2",
      },
      // Excluded net IGNORED
      {
        center: [26, 4],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "IGNORED",
        component: "R9",
      },
      {
        center: [26, 8],
        shape: "circle",
        width: 1.2,
        height: 1.2,
        drill: 0,
        layer: "F.Cu",
        net: "IGNORED",
        component: "R10",
      },
    ];

    const layout: PCBLayout = {
      traces: [],
      pads,
      vias: [],
      outline: {
        vertices: [
          [0, 0],
          [30, 0],
          [30, 22],
          [0, 22],
        ],
      },
      netlist: buildNetlistFromPads(pads),
    };

    const result = autoroutePcbLayout(layout, {
      layers: ["F.Cu", "B.Cu"],
      gridStepMm: 0.25,
      trackWidthMm: 0.25,
      clearanceMm: 0.2,
      netFilter: ["BUS_CLK", "USB_DP", "USB_DN"],
      diffPairs: [{ posNet: "USB_DP", negNet: "USB_DN", gapMm: 0.2 }],
      maxLengthMatchDeltaMm: 0.5,
    });

    assert.equal(result.report.converged, true);
    assert.deepEqual(result.report.routedNets.sort(), ["BUS_CLK", "USB_DN", "USB_DP"]);
    assert.equal(
      result.layout.traces.some((t) => t.net === "IGNORED"),
      false,
    );

    const busStats = result.report.netStats["BUS_CLK"];
    assert.ok(busStats !== undefined);
    assert.equal(busStats.pinCount, 4);
    assert.equal(busStats.subnetCount, 3);
    assert.equal(busStats.routedSubnets, 3);

    const lenP = result.report.netLengthsMm["USB_DP"] ?? 0;
    const lenN = result.report.netLengthsMm["USB_DN"] ?? 0;
    assert.ok(Math.abs(lenP - lenN) <= 0.55, `Expected diff pair length skew <= 0.55mm, got |${lenP} - ${lenN}|`);

    const drc = runDRC(layoutToDrcInput(result.layout, 0.2));
    const errors = drc.violations.filter((v) => v.severity === "error");
    assert.equal(errors.length, 0, `Unexpected DRC errors: ${JSON.stringify(errors)}`);
  });
});
