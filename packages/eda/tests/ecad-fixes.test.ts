// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import {
  DEFAULT_DESIGN_RULES,
  DEFAULT_ROUTING_RULES,
  PCBRenderer,
  PCBRouter,
  generateManufacturingFiles,
  runDRC,
} from "../src/ecad/index.js";

describe("ECAD Comprehensive Fixes", () => {
  it("handles ECAD Gerber vias/roundrect/silkscreen, DRC segment/via/rect clearances, obstacle routing, and pin ratsnest", () => {
    // 1. Gerber generation with vias, roundrect solder mask, and silkscreen outline
    const mfgFiles = generateManufacturingFiles({
      traces: [{ start: [10, 10], end: [20, 20], width: 0.25, layer: "TopCopper", net: "VCC" }],
      pads: [
        {
          center: [18, 20],
          width: 1.5,
          height: 0.6,
          drill: 0,
          shape: "roundrect",
          layer: "TopCopper",
          net: "VCC",
          component: "U1",
        },
      ],
      vias: [{ center: [25, 25], drill: 0.4, annularRing: 0.2, net: "VCC" }],
      outline: {
        vertices: [
          [0, 0],
          [50, 0],
          [50, 40],
          [0, 40],
        ],
      },
      netlist: {
        components: [
          {
            name: "U1",
            type: "IC",
            pins: ["1"],
            parameters: {},
            placement: { x: 20, y: 20, rotation: 0, layer: "top" },
          },
        ],
        nets: [],
      },
    });
    const topCopper = mfgFiles.find((f) => f.layer === "TopCopper")!.content;
    assert(topCopper.includes("X25000000Y25000000D03*"), "Via must be flashed on copper layer");
    const topMask = mfgFiles.find((f) => f.layer === "TopSolderMask")!.content;
    assert(topMask.includes("%AMROUNDRECT*"), "Roundrect pad must define %AMROUNDRECT* macro in solder mask");
    const topSilk = mfgFiles.find((f) => f.layer === "TopSilkscreen")!.content;
    assert(topSilk.includes("D01*"), "Silkscreen must draw component outline segments");

    // 2. DRC crossing traces & via clearance
    const drcRes = runDRC({
      pads: [],
      traces: [
        {
          points: [
            { x: 0, y: 0 },
            { x: 10, y: 10 },
          ],
          width: 0.25,
          layer: "F.Cu",
          netId: "N1",
          selected: false,
        },
        {
          points: [
            { x: 0, y: 10 },
            { x: 10, y: 0 },
          ],
          width: 0.25,
          layer: "F.Cu",
          netId: "N2",
          selected: false,
        },
      ],
      vias: [{ center: { x: 5, y: 0.1 }, outerRadius: 0.4, drillRadius: 0.2, netId: "N3", selected: false }],
      boardOutline: [],
      expectedNets: new Map(),
      rules: DEFAULT_DESIGN_RULES,
    });
    assert(drcRes.violations.length > 0);
    assert(
      drcRes.violations.some(
        (v) => v.rule === "copper-clearance" && v.affectedObjects.includes("N1") && v.affectedObjects.includes("N2"),
      ),
    );

    // 3. Obstacle-aware routing
    const router = new PCBRouter(
      [
        {
          center: { x: 5, y: 0 },
          width: 2,
          height: 2,
          shape: "rect",
          layer: "F.Cu",
          netId: "BLOCK",
          component: "U1",
          pinName: "1",
          selected: false,
        },
      ],
      [],
      DEFAULT_ROUTING_RULES,
    );
    router.startRoute("F.Cu", { x: 0, y: 0 });
    const preview = router.updateRoute({ x: 10, y: 0 });
    assert(preview.length >= 3, "Router must detour around obstacle pad with intermediate waypoints");

    // 4. Renderer ratsnest from pad positions
    const renderer = new PCBRenderer();
    renderer.setPads([
      {
        center: { x: 12, y: 15 },
        width: 1,
        height: 1,
        shape: "rect",
        layer: "F.Cu",
        netId: "N1",
        component: "R1",
        pinName: "p",
        selected: false,
      },
      {
        center: { x: 28, y: 35 },
        width: 1,
        height: 1,
        shape: "rect",
        layer: "F.Cu",
        netId: "N1",
        component: "R2",
        pinName: "n",
        selected: false,
      },
    ]);
    renderer.loadNetlist({
      components: [
        {
          name: "R1",
          type: "Resistor",
          pins: ["p"],
          parameters: {},
          placement: { x: 10, y: 10, rotation: 0, layer: "top" },
        },
        {
          name: "R2",
          type: "Resistor",
          pins: ["n"],
          parameters: {},
          placement: { x: 30, y: 30, rotation: 0, layer: "top" },
        },
      ],
      nets: [
        {
          name: "N1",
          pins: [
            { component: "R1", localName: "p", name: "R1.p" },
            { component: "R2", localName: "n", name: "R2.n" },
          ],
        },
      ],
    });
    const ratsnest = (renderer as { ratsnest: Array<{ from: { x: number; y: number }; to: { x: number; y: number } }> })
      .ratsnest;
    assert.strictEqual(ratsnest.length, 1);
    assert.deepStrictEqual(ratsnest[0]!.from, { x: 12, y: 15 });
    assert.deepStrictEqual(ratsnest[0]!.to, { x: 28, y: 35 });
  });
});
