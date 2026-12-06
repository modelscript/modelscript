// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { autoplaceExistingLayout, autoplacePcbLayout, type AutoplaceInput } from "../src/ecad/engine/autoplacer.js";
import type { BoardOutline, BomEntry, KeepoutRegion, PCBLayout, PadDefinition } from "../src/ecad/gerber.js";
import type { Net, NetlistComponent, NetlistGraph } from "../src/ecad/netlist.js";

function makeRectOutline(w: number, h: number): BoardOutline {
  return {
    vertices: [
      [0, 0],
      [w, 0],
      [w, h],
      [0, h],
    ],
  };
}

function buildNetlist(
  specs: Array<{ name: string; pins: string[]; placement?: NetlistComponent["placement"] }>,
  netSpecs: Array<{ id: string; conns: Array<[string, string]> }>,
): NetlistGraph {
  const components: NetlistComponent[] = specs.map((s) => ({
    name: s.name,
    pins: s.pins,
    placement: s.placement ?? null,
  }));
  const nets: Net[] = netSpecs.map((n) => ({
    id: n.id,
    pins: n.conns.map(([comp, pin]) => ({
      name: `${comp}.${pin}`,
      component: comp,
      localName: pin,
    })),
  }));
  const totalPins = components.reduce((acc, c) => acc + c.pins.length, 0);
  const totalConnections = nets.reduce((acc, n) => acc + Math.max(0, n.pins.length - 1), 0);
  return { nets, components, totalPins, totalConnections };
}

function makeMcuBoardInput(): AutoplaceInput {
  const netlist = buildNetlist(
    [
      { name: "U1", pins: ["1", "2", "3", "4", "5", "6", "7", "8"] },
      { name: "J1", pins: ["1", "2", "3", "4"] },
      { name: "R1", pins: ["1", "2"] },
      { name: "R2", pins: ["1", "2"] },
      { name: "C1", pins: ["1", "2"] },
      { name: "C2", pins: ["1", "2"] },
      { name: "D1", pins: ["1", "2"] },
      { name: "Y1", pins: ["1", "2", "3", "4"] },
    ],
    [
      {
        id: "VCC",
        conns: [
          ["J1", "1"],
          ["U1", "1"],
          ["C1", "1"],
          ["C2", "1"],
          ["R1", "1"],
        ],
      },
      {
        id: "GND",
        conns: [
          ["J1", "2"],
          ["U1", "2"],
          ["C1", "2"],
          ["C2", "2"],
          ["D1", "2"],
          ["Y1", "2"],
        ],
      },
      {
        id: "USB_DP",
        conns: [
          ["J1", "3"],
          ["R2", "1"],
        ],
      },
      {
        id: "MCU_DP",
        conns: [
          ["R2", "2"],
          ["U1", "3"],
        ],
      },
      {
        id: "LED_DRV",
        conns: [
          ["U1", "4"],
          ["R1", "2"],
          ["D1", "1"],
        ],
      },
      {
        id: "XTAL_IN",
        conns: [
          ["U1", "5"],
          ["Y1", "1"],
        ],
      },
      {
        id: "XTAL_OUT",
        conns: [
          ["U1", "6"],
          ["Y1", "3"],
        ],
      },
    ],
  );

  const bom: Record<string, BomEntry> = {
    U1: { refDes: "U1", footprint: "Package_QFP:LQFP-48", bodySizeMm: [7, 7] },
    J1: { refDes: "J1", footprint: "Connector_USB:USB-C", bodySizeMm: [8, 6] },
    R1: { refDes: "R1", footprint: "Resistor_SMD:R_0805" },
    R2: { refDes: "R2", footprint: "Resistor_SMD:R_0805" },
    C1: { refDes: "C1", footprint: "Capacitor_SMD:C_0603" },
    C2: { refDes: "C2", footprint: "Capacitor_SMD:C_0603" },
    D1: { refDes: "D1", footprint: "LED_SMD:LED_0805", bodySizeMm: [2.0, 1.25] },
    Y1: { refDes: "Y1", footprint: "Crystal:Crystal_3225", bodySizeMm: [3.2, 2.5] },
  };

  return {
    netlist,
    outline: makeRectOutline(60, 45),
    bom,
  };
}

describe("@modelscript/eda — Constraint-Aware PCB Auto-Placer", () => {
  it("produces bit-for-bit deterministic placements for the same seed", () => {
    const inputA = makeMcuBoardInput();
    const inputB = makeMcuBoardInput();

    const resA = autoplacePcbLayout(inputA, { seed: 777, maxIterations: 300 });
    const resB = autoplacePcbLayout(inputB, { seed: 777, maxIterations: 300 });

    assert.equal(resA.initialHpwlMm, resB.initialHpwlMm);
    assert.equal(resA.finalHpwlMm, resB.finalHpwlMm);
    assert.equal(resA.overlapCount, resB.overlapCount);
    assert.deepEqual(resA.placements, resB.placements);
    assert.deepEqual(resA.layout.pads, resB.layout.pads);
  });

  it("reduces HPWL with zero component overlaps on a multi-component MCU + passives + connector netlist", () => {
    const input = makeMcuBoardInput();
    const result = autoplacePcbLayout(input, { seed: 42, maxIterations: 400 });

    assert.equal(result.overlapCount, 0, "Expected zero component courtyard overlaps");
    assert.equal(result.outOfBoundsCount, 0, "Expected all components inside outline");
    assert.equal(result.keepoutViolations, 0);
    assert.ok(result.initialHpwlMm > 0, `Expected positive initial HPWL, got ${result.initialHpwlMm}`);
    assert.ok(
      result.finalHpwlMm < result.initialHpwlMm,
      `Expected final HPWL (${result.finalHpwlMm}) < initial HPWL (${result.initialHpwlMm})`,
    );
    assert.ok(result.hpwlReductionPct > 0, `Expected positive HPWL reduction %, got ${result.hpwlReductionPct}`);
    assert.equal(result.placements.length, input.netlist.components.length);
    assert.ok(result.layout.pads.length >= input.netlist.totalPins);

    // Every component should have a valid populated placement and aligned pads
    for (const comp of result.layout.netlist.components) {
      assert.ok(comp.placement !== null, `Component ${comp.name} must have placement`);
      const compPads = result.layout.pads.filter((p) => p.component === comp.name);
      assert.equal(compPads.length, comp.pins.length);
      const meanX = compPads.reduce((s, p) => s + p.center[0], 0) / compPads.length;
      const meanY = compPads.reduce((s, p) => s + p.center[1], 0) / compPads.length;
      assert.ok(
        Math.hypot(meanX - comp.placement!.x, meanY - comp.placement!.y) < 1.5,
        `Synthesized pads for ${comp.name} should center near placement`,
      );
    }
  });

  it("enforces outline containment and edge-margin compliance on rectangular and polygon outlines", () => {
    const edgeMarginMm = 3.0;
    const outline: BoardOutline = {
      vertices: [
        [0, 0],
        [70, 0],
        [70, 50],
        [40, 50],
        [40, 35],
        [0, 35],
      ],
    };

    const netlist = buildNetlist(
      [
        { name: "U1", pins: ["1", "2", "3", "4", "5", "6"] },
        { name: "R1", pins: ["1", "2"] },
        { name: "R2", pins: ["1", "2"] },
        { name: "C1", pins: ["1", "2"] },
      ],
      [
        {
          id: "N1",
          conns: [
            ["U1", "1"],
            ["R1", "1"],
          ],
        },
        {
          id: "N2",
          conns: [
            ["R1", "2"],
            ["R2", "1"],
          ],
        },
        {
          id: "N3",
          conns: [
            ["R2", "2"],
            ["C1", "1"],
            ["U1", "2"],
          ],
        },
      ],
    );

    const bom: Record<string, BomEntry> = {
      U1: { refDes: "U1", bodySizeMm: [8, 8] },
      R1: { refDes: "R1", bodySizeMm: [3, 2] },
      R2: { refDes: "R2", bodySizeMm: [3, 2] },
      C1: { refDes: "C1", bodySizeMm: [2.5, 2.0] },
    };

    const result = autoplacePcbLayout(
      { netlist, outline, bom },
      { edgeMarginMm, componentClearanceMm: 1.5, gridMm: 0.5, maxIterations: 400 },
    );

    assert.equal(result.outOfBoundsCount, 0);
    assert.equal(result.overlapCount, 0);

    // Check every placement respects edgeMarginMm from outer polygon edges and stays out of L-notch
    for (const p of result.placements) {
      const rad = (p.angle * Math.PI) / 180;
      const hw = 0.5 * (p.widthMm * Math.abs(Math.cos(rad)) + p.heightMm * Math.abs(Math.sin(rad)));
      const hh = 0.5 * (p.widthMm * Math.abs(Math.sin(rad)) + p.heightMm * Math.abs(Math.cos(rad)));
      assert.ok(p.x - hw >= edgeMarginMm - 1e-6, `${p.name} left edge violates margin`);
      assert.ok(p.x + hw <= 70 - edgeMarginMm + 1e-6, `${p.name} right edge violates margin`);
      assert.ok(p.y - hh >= edgeMarginMm - 1e-6, `${p.name} bottom edge violates margin`);
      assert.ok(p.y + hh <= 50 - edgeMarginMm + 1e-6, `${p.name} top edge violates margin`);
      if (p.x - hw < 40 + edgeMarginMm - 1e-6) {
        assert.ok(p.y + hh <= 35 - edgeMarginMm + 1e-6, `${p.name} entered L-shaped cutout notch (${p.x}, ${p.y})`);
      }
    }
  });

  it("anchors connectors to explicit and auto-detected board edges inset by edgeMarginMm", () => {
    const edgeMarginMm = 2.0;
    const netlist = buildNetlist(
      [
        { name: "J1", pins: ["1", "2", "3", "4"] },
        { name: "J2", pins: ["1", "2"] },
        { name: "U_USB", pins: ["1", "2", "3", "4"] },
        { name: "U1", pins: ["1", "2", "3", "4", "5", "6"] },
      ],
      [
        {
          id: "SIG1",
          conns: [
            ["J1", "1"],
            ["U1", "1"],
          ],
        },
        {
          id: "SIG2",
          conns: [
            ["J2", "1"],
            ["U1", "2"],
          ],
        },
        {
          id: "SIG3",
          conns: [
            ["U_USB", "1"],
            ["U1", "3"],
          ],
        },
      ],
    );
    const bom: Record<string, BomEntry> = {
      J1: { refDes: "J1", footprint: "Connector_PinHeader:PinHeader_1x04", bodySizeMm: [4, 10] },
      J2: { refDes: "J2", footprint: "Connector_BarrelJack:BarrelJack", bodySizeMm: [6, 8] },
      U_USB: { refDes: "U_USB", footprint: "Connector_USB:USB-C", bodySizeMm: [8, 6] },
      U1: { refDes: "U1", footprint: "QFN-32", bodySizeMm: [6, 6] },
    };

    const result = autoplacePcbLayout(
      { netlist, outline: makeRectOutline(80, 60), bom },
      {
        edgeMarginMm,
        gridMm: 0.5,
        edgeAnchors: { J1: "west", J2: "north" },
      },
    );

    assert.equal(result.overlapCount, 0);
    assert.equal(result.outOfBoundsCount, 0);

    const j1 = result.placements.find((p) => p.name === "J1")!;
    const j2 = result.placements.find((p) => p.name === "J2")!;
    const usb = result.placements.find((p) => p.name === "U_USB")!;

    assert.equal(j1.edgeAnchored, "west");
    const j1HalfW =
      0.5 *
      (j1.widthMm * Math.abs(Math.cos((j1.angle * Math.PI) / 180)) +
        j1.heightMm * Math.abs(Math.sin((j1.angle * Math.PI) / 180)));
    assert.ok(Math.abs(j1.x - (edgeMarginMm + j1HalfW)) <= 0.5 + 1e-6, `J1 should sit on west edge, x=${j1.x}`);

    assert.equal(j2.edgeAnchored, "north");
    const j2HalfH =
      0.5 *
      (j2.widthMm * Math.abs(Math.sin((j2.angle * Math.PI) / 180)) +
        j2.heightMm * Math.abs(Math.cos((j2.angle * Math.PI) / 180)));
    assert.ok(Math.abs(j2.y - (60 - edgeMarginMm - j2HalfH)) <= 0.5 + 1e-6, `J2 should sit on north edge, y=${j2.y}`);

    assert.ok(usb.edgeAnchored !== null, "Auto-detected USB connector should be edge-anchored");
  });

  it("preserves locked component positions, angles, and pad coordinates", () => {
    const netlist = buildNetlist(
      [
        {
          name: "U1",
          pins: ["1", "2", "3", "4", "5", "6"],
          placement: { footprint: "SOIC-8", layer: "TopCopper", x: 30, y: 25, angle: 90 },
        },
        {
          name: "R1",
          pins: ["1", "2"],
          placement: { footprint: "0805", layer: "TopCopper", x: 55, y: 40, angle: 0 },
        },
        {
          name: "R2",
          pins: ["1", "2"],
          placement: { footprint: "0805", layer: "TopCopper", x: 5, y: 5, angle: 0 },
        },
      ],
      [
        {
          id: "NET_A",
          conns: [
            ["U1", "1"],
            ["R1", "1"],
          ],
        },
        {
          id: "NET_B",
          conns: [
            ["U1", "2"],
            ["R2", "1"],
          ],
        },
      ],
    );

    const existingPads: PadDefinition[] = [
      {
        center: [30, 23],
        shape: "rect",
        width: 1,
        height: 1,
        drill: 0,
        layer: "TopCopper",
        net: "NET_A",
        component: "U1",
      },
      {
        center: [30, 27],
        shape: "rect",
        width: 1,
        height: 1,
        drill: 0,
        layer: "TopCopper",
        net: "NET_B",
        component: "U1",
      },
      {
        center: [54, 40],
        shape: "rect",
        width: 1,
        height: 1,
        drill: 0,
        layer: "TopCopper",
        net: "NET_A",
        component: "R1",
      },
      { center: [56, 40], shape: "rect", width: 1, height: 1, drill: 0, layer: "TopCopper", net: "", component: "R1" },
      {
        center: [4, 5],
        shape: "rect",
        width: 1,
        height: 1,
        drill: 0,
        layer: "TopCopper",
        net: "NET_B",
        component: "R2",
      },
      { center: [6, 5], shape: "rect", width: 1, height: 1, drill: 0, layer: "TopCopper", net: "", component: "R2" },
    ];

    const result = autoplacePcbLayout(
      { netlist, outline: makeRectOutline(60, 50), existingPads },
      { lockedComponents: ["U1"], seed: 11 },
    );

    const u1 = result.placements.find((p) => p.name === "U1")!;
    assert.equal(u1.locked, true);
    assert.equal(u1.x, 30);
    assert.equal(u1.y, 25);
    assert.equal(u1.angle, 90);

    const u1Pads = result.layout.pads.filter((p) => p.component === "U1");
    assert.deepEqual(u1Pads[0]!.center, [30, 23]);
    assert.deepEqual(u1Pads[1]!.center, [30, 27]);
    assert.equal(result.overlapCount, 0);
  });

  it("avoids noComponents keepout regions while ignoring routing-only keepouts", () => {
    const netlist = buildNetlist(
      [
        { name: "U1", pins: ["1", "2", "3", "4", "5", "6"] },
        { name: "R1", pins: ["1", "2"] },
        { name: "R2", pins: ["1", "2"] },
        { name: "C1", pins: ["1", "2"] },
      ],
      [
        {
          id: "N1",
          conns: [
            ["U1", "1"],
            ["R1", "1"],
            ["C1", "1"],
          ],
        },
        {
          id: "N2",
          conns: [
            ["U1", "2"],
            ["R2", "1"],
            ["C1", "2"],
          ],
        },
      ],
    );

    const keepouts: KeepoutRegion[] = [
      // Large central placement keepout zone
      {
        layer: "ALL",
        vertices: [
          [18, 15],
          [42, 15],
          [42, 35],
          [18, 35],
        ],
        noComponents: true,
        noTracks: true,
      },
      // Track-only keepout that explicitly allows components
      {
        layer: "TopCopper",
        vertices: [
          [2, 2],
          [58, 2],
          [58, 48],
          [2, 48],
        ],
        noTracks: true,
        noComponents: false,
      },
    ];

    const bom: Record<string, BomEntry> = {
      U1: { refDes: "U1", bodySizeMm: [6, 6] },
      R1: { refDes: "R1", bodySizeMm: [3, 2] },
      R2: { refDes: "R2", bodySizeMm: [3, 2] },
      C1: { refDes: "C1", bodySizeMm: [2, 2] },
    };

    const result = autoplacePcbLayout(
      { netlist, outline: makeRectOutline(60, 50), bom, keepouts },
      { seed: 7, maxIterations: 400 },
    );

    assert.equal(result.keepoutViolations, 0);
    assert.equal(result.overlapCount, 0);
    assert.equal(result.outOfBoundsCount, 0);

    for (const p of result.placements) {
      const rad = (p.angle * Math.PI) / 180;
      const hw = 0.5 * (p.widthMm * Math.abs(Math.cos(rad)) + p.heightMm * Math.abs(Math.sin(rad)));
      const hh = 0.5 * (p.widthMm * Math.abs(Math.sin(rad)) + p.heightMm * Math.abs(Math.cos(rad)));
      const separatedX = p.x + hw <= 18 + 1e-6 || p.x - hw >= 42 - 1e-6;
      const separatedY = p.y + hh <= 15 + 1e-6 || p.y - hh >= 35 - 1e-6;
      assert.ok(separatedX || separatedY, `${p.name} overlapped central keepout (${p.x}, ${p.y})`);
    }
  });

  it("pulls decoupling capacitors close to their connected IC even when power rails span to distant connectors", () => {
    const netlist = buildNetlist(
      [
        {
          name: "J1",
          pins: ["1", "2"],
          placement: { footprint: "PinHeader", layer: "TopCopper", x: 5, y: 25, angle: 0 },
        },
        {
          name: "U1",
          pins: ["1", "2", "3", "4", "5", "6"],
          placement: { footprint: "QFN-32", layer: "TopCopper", x: 65, y: 25, angle: 0 },
        },
        {
          name: "C1",
          pins: ["1", "2"],
          placement: { footprint: "0603", layer: "TopCopper", x: 15, y: 25, angle: 0 },
        },
        {
          name: "C2",
          pins: ["1", "2"],
          placement: { footprint: "0603", layer: "TopCopper", x: 20, y: 40, angle: 0 },
        },
      ],
      [
        {
          id: "VCC",
          conns: [
            ["J1", "1"],
            ["U1", "1"],
            ["C1", "1"],
            ["C2", "1"],
          ],
        },
        {
          id: "GND",
          conns: [
            ["J1", "2"],
            ["U1", "2"],
            ["C1", "2"],
            ["C2", "2"],
          ],
        },
      ],
    );

    const bom: Record<string, BomEntry> = {
      J1: { refDes: "J1", bodySizeMm: [4, 8] },
      U1: { refDes: "U1", bodySizeMm: [6, 6] },
      C1: { refDes: "C1", bodySizeMm: [2, 1.2] },
      C2: { refDes: "C2", bodySizeMm: [2, 1.2] },
    };

    const result = autoplacePcbLayout(
      { netlist, outline: makeRectOutline(80, 50), bom },
      {
        lockedComponents: ["J1", "U1"],
        decouplingProximityWeight: 5.0,
        maxIterations: 450,
        seed: 99,
      },
    );

    assert.equal(result.overlapCount, 0);
    const u1 = result.placements.find((p) => p.name === "U1")!;
    const j1 = result.placements.find((p) => p.name === "J1")!;
    const c1 = result.placements.find((p) => p.name === "C1")!;
    const c2 = result.placements.find((p) => p.name === "C2")!;

    const dC1U1 = Math.hypot(c1.x - u1.x, c1.y - u1.y);
    const dC1J1 = Math.hypot(c1.x - j1.x, c1.y - j1.y);
    const dC2U1 = Math.hypot(c2.x - u1.x, c2.y - u1.y);
    const dC2J1 = Math.hypot(c2.x - j1.x, c2.y - j1.y);

    assert.ok(dC1U1 < dC1J1 && dC1U1 < 12, `C1 should sit close to U1 (dU1=${dC1U1}, dJ1=${dC1J1})`);
    assert.ok(dC2U1 < dC2J1 && dC2U1 < 12, `C2 should sit close to U1 (dU1=${dC2U1}, dJ1=${dC2J1})`);
  });

  it("autoplaceExistingLayout preserves stackup/zones/bom, transforms pads, and clears stale traces", () => {
    const layout: PCBLayout = {
      traces: [{ start: [10, 10], end: [40, 10], width: 0.25, layer: "TopCopper", net: "SIG" }],
      vias: [{ center: [25, 10], drill: 0.3, annularRing: 0.15, net: "SIG" }],
      pads: [
        {
          center: [9, 10],
          shape: "rect",
          width: 1,
          height: 1,
          drill: 0,
          layer: "TopCopper",
          net: "SIG",
          component: "R1",
        },
        {
          center: [11, 10],
          shape: "rect",
          width: 1,
          height: 1,
          drill: 0,
          layer: "TopCopper",
          net: "",
          component: "R1",
        },
        {
          center: [49, 40],
          shape: "rect",
          width: 1,
          height: 1,
          drill: 0,
          layer: "TopCopper",
          net: "SIG",
          component: "R2",
        },
        {
          center: [51, 40],
          shape: "rect",
          width: 1,
          height: 1,
          drill: 0,
          layer: "TopCopper",
          net: "",
          component: "R2",
        },
      ],
      outline: makeRectOutline(60, 50),
      netlist: buildNetlist(
        [
          {
            name: "R1",
            pins: ["1", "2"],
            placement: { footprint: "0805", layer: "TopCopper", x: 10, y: 10, angle: 0 },
          },
          {
            name: "R2",
            pins: ["1", "2"],
            placement: { footprint: "0805", layer: "TopCopper", x: 50, y: 40, angle: 0 },
          },
        ],
        [
          {
            id: "SIG",
            conns: [
              ["R1", "1"],
              ["R2", "1"],
            ],
          },
        ],
      ),
      stackup: [{ name: "TopCopper", type: "CONDUCTOR", sequence: 1, side: "TOP", thicknessMm: 0.035 }],
      zones: [
        {
          net: "GND",
          layer: "BottomCopper",
          vertices: [
            [1, 1],
            [59, 1],
            [59, 49],
            [1, 49],
          ],
        },
      ],
      bom: {
        R1: { refDes: "R1", value: "10k", footprint: "0805" },
        R2: { refDes: "R2", value: "10k", footprint: "0805" },
      },
    };

    const res = autoplaceExistingLayout(layout, { seed: 42 });
    assert.equal(res.overlapCount, 0);
    assert.ok(res.finalHpwlMm <= res.initialHpwlMm);
    assert.equal(res.layout.traces.length, 0);
    assert.equal(res.layout.vias.length, 0);
    assert.equal(res.layout.stackup?.length, 1);
    assert.equal(res.layout.zones?.length, 1);
    assert.equal(res.layout.bom?.R1?.value, "10k");
  });
});
