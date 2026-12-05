// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  autoPlaceNetlist,
  autoRouteLayout,
  buildGerber3dScene,
  buildPcb3dScene,
  runPcbTapeout,
  type NetlistGraph,
} from "../src/ecad/index.js";
import { IDENTITY_QUAT, PcbBucket, getPcbWasmArena, quatFromYaw } from "../src/ecad/pcb-wasm.js";

describe("PCB 3D Scene, CameraTour & Auto-Layout Tapeout", () => {
  it("auto-places, auto-routes, verifies DRC/LVS, and generates Gerber/IPC-2581/ODB++/CPL + 3D tour from a netlist", () => {
    const netlist: NetlistGraph = {
      components: [
        { name: "U1", pins: ["1", "2", "3", "4", "5", "6", "7", "8", "14", "28"], placement: null },
        { name: "VR1", pins: ["1", "2", "3"], placement: null },
        { name: "C1", pins: ["1", "2"], placement: null },
        { name: "R1", pins: ["1", "2"], placement: null },
        { name: "J1", pins: ["1", "2", "3", "4"], placement: null },
      ],
      nets: [
        {
          id: "+5V",
          pins: [
            { name: "VR1.3", component: "VR1", localName: "3" },
            { name: "U1.28", component: "U1", localName: "28" },
            { name: "C1.1", component: "C1", localName: "1" },
            { name: "J1.1", component: "J1", localName: "1" },
          ],
        },
        {
          id: "GND",
          pins: [
            { name: "VR1.2", component: "VR1", localName: "2" },
            { name: "U1.14", component: "U1", localName: "14" },
            { name: "C1.2", component: "C1", localName: "2" },
            { name: "R1.2", component: "R1", localName: "2" },
            { name: "J1.2", component: "J1", localName: "2" },
          ],
        },
        {
          id: "AUDIO_OUT",
          pins: [
            { name: "U1.1", component: "U1", localName: "1" },
            { name: "R1.1", component: "R1", localName: "1" },
            { name: "J1.3", component: "J1", localName: "3" },
          ],
        },
      ],
      totalPins: 12,
      totalConnections: 12,
    };

    const bom = {
      U1: { refDes: "U1", value: "SID_6581", footprint: "Package_DIP:DIP-28_W15.24mm" },
      VR1: { refDes: "VR1", value: "LM7805", footprint: "Package_TO_SOT_THT:TO-220-3_Heatsink" },
      C1: { refDes: "C1", value: "2200uF", footprint: "Capacitor_THT:CP_Radial_D12.5mm_P5.00mm" },
      R1: { refDes: "R1", value: "1k", footprint: "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal" },
      J1: { refDes: "J1", value: "AV_HDR", footprint: "Connector_PinHeader:PinHeader_1x04_P2.54mm" },
    };

    const tapeout = runPcbTapeout(
      { netlist, bom },
      { boardName: "Retro64_Subsystem", sourceFormat: "atopile", solderMaskColor: "purple" },
    );

    assert.equal(tapeout.metrics.autoPlaced, true);
    assert.ok(tapeout.metrics.autoRoutedConnections >= 6, "Expected auto-routed connections");
    assert.ok(tapeout.layout.traces.length > 0, "Expected routed copper traces");
    assert.ok(tapeout.gerberFiles.length >= 4, "Expected Gerber & Excellon manufacturing files");
    assert.ok(tapeout.ipc2581Xml.includes("<IPC-2581"), "Expected valid IPC-2581 XML");
    assert.ok(tapeout.odbArchive.files.size > 0, "Expected ODB++ archive files");
    assert.ok(
      tapeout.jlcpcbCplCsv.includes('"Designator","Mid X","Mid Y","Layer","Rotation"'),
      "Expected JLCPCB CPL header",
    );
    assert.equal(tapeout.metrics.lvsPassed, true, "Expected LVS isomorphism pass");
    assert.ok(tapeout.scene3d.callouts.length >= 2, "Expected 3D callout pins");

    // 3D PCBA scene & CameraTour checks
    assert.ok(tapeout.scene3d.components.length >= 6, "Expected multi-material 3D PCBA meshes");
    assert.ok(tapeout.scene3d.tour !== null, "Expected CameraTour flythrough");
    assert.ok(tapeout.scene3d.tour.stops.length >= 3, "Expected multiple CameraTour stops");
    for (const comp of tapeout.scene3d.components) {
      assert.ok(comp.proceduralMesh.vertices.length > 0);
      assert.equal(comp.proceduralMesh.vertices.length, comp.proceduralMesh.normals.length);
      assert.ok(comp.proceduralMesh.indices.length > 0);
    }
  });

  it("builds a 3D copper stackup & CameraTour from Gerber artwork", () => {
    const scene = buildGerber3dScene({
      strokes: [
        { start: { x: 10, y: 10 }, end: { x: 60, y: 10 }, widthMm: 0.4 },
        { start: { x: 60, y: 10 }, end: { x: 60, y: 30 }, widthMm: 0.4 },
      ],
      flashes: [
        { center: { x: 10, y: 10 }, widthMm: 1.6, heightMm: 1.6, shape: "C" },
        { center: { x: 60, y: 30 }, widthMm: 1.7, heightMm: 6.0, shape: "R" },
      ],
      regions: [],
      bbox: { minX: 10, minY: 10, maxX: 60, maxY: 30 },
    });

    assert.ok(scene.components.length >= 4);
    assert.ok(scene.tour && scene.tour.stops.length >= 3);
    assert.equal(scene.stats.traceCount, 2);
    assert.equal(scene.stats.padCount, 2);
  });

  it("preserves manually routed traces when autoRouteLayout runs", () => {
    const base = autoPlaceNetlist({
      components: [
        { name: "R1", pins: ["1", "2"], placement: null },
        { name: "R2", pins: ["1", "2"], placement: null },
      ],
      nets: [
        {
          id: "N1",
          pins: [
            { name: "R1.1", component: "R1", localName: "1" },
            { name: "R2.1", component: "R2", localName: "1" },
          ],
        },
      ],
      totalPins: 2,
      totalConnections: 2,
    });
    const manual = {
      ...base,
      traces: [
        {
          start: [10, 10] as [number, number],
          end: [20, 10] as [number, number],
          width: 0.3,
          layer: "TopCopper",
          net: "N1",
        },
      ],
    };
    const res = autoRouteLayout(manual);
    assert.equal(res.routedConnections, 0);
    assert.equal(res.layout.traces.length, 1);
    const scene = buildPcb3dScene(res.layout);
    assert.ok(scene.components.length > 0);
  });

  it("synthesizes generic double-sided F.Cu + B.Cu multi-package PCBs in WebAssembly with monotonic detail scaling", () => {
    const layout = {
      outline: {
        vertices: [
          [0, 0] as [number, number],
          [50, 0] as [number, number],
          [50, 35] as [number, number],
          [0, 35] as [number, number],
        ],
      },
      zones: [
        {
          net: "GND",
          layer: "TopCopper",
          vertices: [
            [1, 1] as [number, number],
            [49, 1] as [number, number],
            [49, 34] as [number, number],
            [1, 34] as [number, number],
          ],
          filledPolygons: [
            [
              [2, 2] as [number, number],
              [48, 2] as [number, number],
              [48, 33] as [number, number],
              [2, 33] as [number, number],
            ],
          ],
        },
      ],
      traces: [
        {
          start: [12, 12] as [number, number],
          end: [25, 12] as [number, number],
          width: 0.25,
          layer: "TopCopper",
          net: "SIG",
        },
        {
          start: [20, 20] as [number, number],
          end: [32, 24] as [number, number],
          width: 0.25,
          layer: "BottomCopper",
          net: "BOT_SIG",
        },
      ],
      arcs: [
        {
          start: [25, 12] as [number, number],
          mid: [28, 14] as [number, number],
          end: [30, 17] as [number, number],
          width: 0.25,
          layer: "TopCopper",
          net: "SIG",
        },
      ],
      vias: [
        {
          center: [25, 12] as [number, number],
          drill: 0.3,
          annularRing: 0.15,
          fromLayer: "TopCopper",
          toLayer: "BottomCopper",
          net: "SIG",
        },
      ],
      pads: [
        {
          center: [20, 16] as [number, number],
          shape: "rect" as const,
          width: 0.3,
          height: 0.9,
          drill: 0,
          layer: "TopCopper",
          net: "GND",
          component: "U1",
          rotation: 45,
        },
        {
          center: [28, 16] as [number, number],
          shape: "rect" as const,
          width: 0.3,
          height: 0.9,
          drill: 0,
          layer: "TopCopper",
          net: "SIG",
          component: "U1",
          rotation: 45,
        },
        {
          center: [10, 24] as [number, number],
          shape: "rect" as const,
          width: 1.0,
          height: 1.2,
          drill: 0,
          layer: "BottomCopper",
          net: "GND",
          component: "C9",
          rotation: 0,
        },
        {
          center: [12, 24] as [number, number],
          shape: "rect" as const,
          width: 1.0,
          height: 1.2,
          drill: 0,
          layer: "BottomCopper",
          net: "BOT_SIG",
          component: "C9",
          rotation: 0,
        },
        {
          center: [42, 18] as [number, number],
          shape: "oval" as const,
          width: 2.2,
          height: 1.4,
          drill: 0.9,
          layer: "TopCopper",
          net: "USB_DM",
          component: "J1",
          rotation: 90,
        },
        {
          center: [42, 22] as [number, number],
          shape: "oval" as const,
          width: 2.2,
          height: 1.4,
          drill: 0.9,
          layer: "TopCopper",
          net: "USB_DP",
          component: "J1",
          rotation: 90,
        },
      ],
      bom: {
        U1: {
          refDes: "U1",
          value: "STM32F411",
          footprint: "Package_QFP:LQFP-48_7x7mm_P0.5mm",
          bodySizeMm: [7, 7] as [number, number],
        },
        C9: { refDes: "C9", value: "100nF", footprint: "Capacitor_SMD:C_0805_2012Metric" },
        J1: { refDes: "J1", value: "USB_C", footprint: "Connector_USB:USB_C_Receptacle_HRO" },
      },
      netlist: {
        components: [
          {
            name: "U1",
            pins: ["1", "2"],
            placement: { x: 24, y: 16, angle: 45, layer: "TopCopper", footprint: "Package_QFP:LQFP-48_7x7mm_P0.5mm" },
          },
          {
            name: "C9",
            pins: ["1", "2"],
            placement: { x: 11, y: 24, angle: 0, layer: "BottomCopper", footprint: "Capacitor_SMD:C_0805_2012Metric" },
          },
          {
            name: "J1",
            pins: ["1", "2"],
            placement: { x: 42, y: 20, angle: 90, layer: "TopCopper", footprint: "Connector_USB:USB_C_Receptacle_HRO" },
          },
        ],
        nets: [],
        totalPins: 6,
        totalConnections: 2,
      },
    };

    const sceneLow = buildPcb3dScene(layout, { detailLevel: "low", solderMaskColor: "blue" });
    const sceneHigh = buildPcb3dScene(layout, { detailLevel: "high", solderMaskColor: "blue" });

    const subHigh = sceneHigh.components.find((c) => c.name === "PCB_Substrate_FR4");
    assert.ok(subHigh?.proceduralMesh.vertices instanceof Float32Array);
    assert.ok(subHigh?.proceduralMesh.indices instanceof Uint32Array);

    const triCount = (s: typeof sceneHigh) =>
      s.components.reduce((acc, c) => acc + c.proceduralMesh.indices.length / 3, 0);
    assert.ok(triCount(sceneHigh) > triCount(sceneLow));
    assert.ok(sceneHigh.tour && sceneHigh.tour.stops.length >= 3);
    assert.ok(sceneHigh.components.some((c) => c.name === "Copper_Traces_Bottom"));

    let minY = Infinity;
    for (const comp of sceneHigh.components) {
      const v = comp.proceduralMesh.vertices;
      for (let i = 1; i < v.length; i += 3) {
        if (v[i]! < minY) minY = v[i]!;
      }
    }
    const boardHalfH = (1.6 * sceneHigh.stats.scale) / 2;
    assert.ok(
      minY < -boardHalfH * 1.4,
      `Expected B.Cu components below board bottom (-${boardHalfH}), got minY=${minY}`,
    );
  });

  it("emits exact bounding vertices for addOrientedBox without bottom-corner spikes", () => {
    const arena = getPcbWasmArena();
    arena.reset();
    // Axis-aligned box at (1, 0.5, 2) with size (0.4, 0.2, 3.0) => y must stay strictly in [0.4, 0.6]
    arena.addOrientedBox(PcbBucket.IcBody, [1, 0.5, 2], [0.4, 0.2, 3.0], IDENTITY_QUAT);
    // Yaw-rotated box at (-2, 0.5, -1) with size (0.4, 0.2, 3.0) => y must also stay strictly in [0.4, 0.6]
    arena.addOrientedBox(PcbBucket.IcBody, [-2, 0.5, -1], [0.4, 0.2, 3.0], quatFromYaw(Math.PI / 3));

    const comp = arena.toComponent(PcbBucket.IcBody, "TestBoxes", [0.1, 0.1, 0.1, 1]);
    assert.ok(comp !== null);
    const verts = comp.proceduralMesh.vertices;
    assert.ok(verts.length > 0);
    for (let i = 1; i < verts.length; i += 3) {
      const y = verts[i]!;
      assert.ok(y >= 0.4 - 1e-4 && y <= 0.6 + 1e-4, `Expected box vertex Y in [0.4, 0.6], got ${y}`);
    }
  });

  it("triangulates multi-hole polygons with shared bridge anchors and collinear hole edges without missing triangles", () => {
    const arena = getPcbWasmArena();
    arena.reset();
    // 20x12 outer rectangle with 3 vertically aligned rectangular holes sharing x=18 (forces shared anchor + collinear edges)
    const outer: [number, number][] = [
      [0, 0],
      [20, 0],
      [20, 12],
      [0, 12],
    ];
    const holes: [number, number][][] = [
      [
        [16, 1],
        [18, 1],
        [18, 3],
        [16, 3],
      ],
      [
        [16, 5],
        [18, 5],
        [18, 7],
        [16, 7],
      ],
      [
        [16, 9],
        [18, 9],
        [18, 11],
        [16, 11],
      ],
    ];
    arena.extrudePolygon3d(PcbBucket.Substrate, outer, holes, [0, 0, 0], 1, IDENTITY_QUAT, {
      walls: false,
      top: true,
      bottom: true,
    });
    const comp = arena.toComponent(PcbBucket.Substrate, "MultiHoleTest", [0.2, 0.1, 0.4, 1]);
    assert.ok(comp !== null);
    const verts = comp.proceduralMesh.vertices;
    const idxs = comp.proceduralMesh.indices;
    const norms = comp.proceduralMesh.normals;
    let topArea = 0;
    let botArea = 0;
    let topTris = 0;
    let botTris = 0;
    for (let i = 0; i < idxs.length; i += 3) {
      const i0 = idxs[i]!;
      const i1 = idxs[i + 1]!;
      const i2 = idxs[i + 2]!;
      const ny = norms[i0 * 3 + 1]!;
      const ax = verts[i0 * 3]!;
      const az = verts[i0 * 3 + 2]!;
      const bx = verts[i1 * 3]!;
      const bz = verts[i1 * 3 + 2]!;
      const cx = verts[i2 * 3]!;
      const cz = verts[i2 * 3 + 2]!;
      const triArea = Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax)) * 0.5;
      if (ny > 0.5) {
        topArea += triArea;
        topTris++;
      } else if (ny < -0.5) {
        botArea += triArea;
        botTris++;
      }
    }
    const expectedArea = 20 * 12 - 3 * (2 * 2); // 240 - 12 = 228
    assert.equal(topTris, 20, `Expected 20 top triangles for 4 outer + 3*4 hole vertices, got ${topTris}`);
    assert.equal(botTris, 20, `Expected 20 bottom triangles, got ${botTris}`);
    assert.ok(Math.abs(topArea - expectedArea) < 1e-2, `Expected top area ${expectedArea}, got ${topArea}`);
    assert.ok(Math.abs(botArea - expectedArea) < 1e-2, `Expected bottom area ${expectedArea}, got ${botArea}`);
  });
});
